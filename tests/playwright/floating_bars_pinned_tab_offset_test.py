#!/usr/bin/env python3
"""Playwright geometry regression tests for floating bars with pinned tabs.

Verifies that #inline-prompt-bar, #cli-filter-bar, and #find-replace-bar stay
completely to the right of #tab-index-left when body.tabs-pinned is active
across narrow and resized viewports (800x540, 640x480, 480x540), resized
--tab-pinned-w widths, and dual-strip layouts (#workspace[data-tabs="both"]).

Usage:
    python3 tests/playwright/floating_bars_pinned_tab_offset_test.py
    python3 tests/playwright/floating_bars_pinned_tab_offset_test.py --screenshots-dir /tmp/pinned_floating_bars_shots
"""

import argparse
import os
import pathlib
import subprocess
import time
from playwright.sync_api import sync_playwright

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]

SERVER_LAUNCHER_JS = r"""
import { startServer } from './tools/eval_server/server.mjs';
const srv = await startServer({ title: 'syki-pinned-floating-bars-test' });
console.log('PORT=' + srv.port);
process.on('SIGTERM', () => { srv.server.close(() => process.exit(0)); });
process.on('SIGINT', () => { srv.server.close(() => process.exit(0)); });
"""


def start_eval_server():
    proc = subprocess.Popen(
        ["node", "--input-type=module", "-e", SERVER_LAUNCHER_JS],
        cwd=str(REPO_ROOT),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    deadline = time.time() + 15.0
    port = None
    while time.time() < deadline:
        line = proc.stdout.readline()
        if not line:
            if proc.poll() is not None:
                stderr = proc.stderr.read()
                raise RuntimeError(f"eval_server exited early: {stderr}")
            time.sleep(0.05)
            continue
        if line.startswith("PORT="):
            port = int(line.strip().split("=", 1)[1])
            break
    if port is None:
        proc.terminate()
        raise RuntimeError("Timed out waiting for eval_server port")
    return proc, f"http://127.0.0.1:{port}"


def get_rect(page, selector):
    rect = page.evaluate(
        """(sel) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return {
                left: r.left,
                right: r.right,
                top: r.top,
                bottom: r.bottom,
                width: r.width,
                height: r.height,
            };
        }""",
        selector,
    )
    assert rect is not None and rect["width"] > 0 and rect["height"] > 0, (
        f"Expected visible rect for {selector}, got {rect}"
    )
    return rect


def ensure_tabs_pinned(page, pinned=True):
    is_pinned = page.evaluate("() => document.body.classList.contains('tabs-pinned')")
    if is_pinned != pinned:
        page.locator("#btn-pin-tabs").click(force=True)
        page.wait_for_function(
            "(want) => document.body.classList.contains('tabs-pinned') === want",
            arg=pinned,
            timeout=5000,
        )


def close_all_bars(page):
    page.keyboard.press("Escape")
    page.evaluate(
        """() => {
            for (const id of ['inline-prompt-bar', 'cli-filter-bar', 'find-replace-bar']) {
                const el = document.getElementById(id);
                if (el) {
                    el.classList.add('hidden');
                    el.classList.remove('has-scope-badge', 'is-preview-scope');
                }
            }
            const rep = document.getElementById('replace-row');
            if (rep) rep.classList.add('hidden');
            const badge = document.getElementById('find-scope-badge');
            if (badge) badge.classList.add('hidden');
        }"""
    )


def open_bar(page, bar_id, *, with_replace=False, with_scope_badge=False):
    close_all_bars(page)
    shortcut = {
        "inline-prompt-bar": "Control+l",
        "cli-filter-bar": "Control+e",
        "find-replace-bar": "Control+h" if with_replace else "Control+f",
    }[bar_id]
    page.keyboard.press(shortcut)
    page.wait_for_selector(f"#{bar_id}:not(.hidden)", state="visible", timeout=5000)
    if bar_id == "find-replace-bar":
        page.evaluate(
            """([withReplace, withScopeBadge]) => {
                const el = document.getElementById('find-replace-bar');
                const rep = document.getElementById('replace-row');
                if (rep) rep.classList.toggle('hidden', !withReplace);
                const badge = document.getElementById('find-scope-badge');
                if (badge) badge.classList.toggle('hidden', !withScopeBadge);
                if (el) el.classList.toggle('has-scope-badge', !!withScopeBadge);
            }""",
            [with_replace, with_scope_badge],
        )


def assert_no_left_overlap(page, bar_id, viewport_w, label):
    tab_rect = get_rect(page, "#tab-index-left")
    bar_rect = get_rect(page, f"#{bar_id}")
    overlap = tab_rect["right"] - bar_rect["left"]
    assert bar_rect["left"] >= tab_rect["right"] - 0.5, (
        f"[{label}] #{bar_id} overlaps #tab-index-left by {overlap:.1f}px "
        f"(tab.right={tab_rect['right']:.1f}, bar.left={bar_rect['left']:.1f}, bar.width={bar_rect['width']:.1f})"
    )
    assert bar_rect["right"] <= viewport_w + 0.5, (
        f"[{label}] #{bar_id} overflows right viewport edge "
        f"(bar.right={bar_rect['right']:.1f}, viewport_w={viewport_w})"
    )
    return tab_rect, bar_rect


def rects_overlap(a, b, tol=0.5):
    return (
        a["left"] < b["right"] - tol
        and a["right"] > b["left"] + tol
        and a["top"] < b["bottom"] - tol
        and a["bottom"] > b["top"] + tol
    )


def overlap_area(a, b):
    dx = max(0.0, min(a["right"], b["right"]) - max(a["left"], b["left"]))
    dy = max(0.0, min(a["bottom"], b["bottom"]) - max(a["top"], b["top"]))
    return dx * dy


def assert_zero_rail_overlap(page, selector, viewport_w, label, *, check_left=True, check_right=True):
    bar_rect = get_rect(page, selector)
    assert bar_rect["left"] >= -0.5, (
        f"[{label}] {selector} overflows left viewport edge (left={bar_rect['left']:.1f})"
    )
    assert bar_rect["right"] <= viewport_w + 0.5, (
        f"[{label}] {selector} overflows right viewport edge (right={bar_rect['right']:.1f}, vw={viewport_w})"
    )
    if check_left:
        left_rect = get_rect(page, "#tab-index-left")
        area_l = overlap_area(bar_rect, left_rect)
        assert area_l == 0.0, (
            f"[{label}] {selector} overlaps #tab-index-left by {area_l:.1f} px^2 "
            f"(bar={bar_rect}, left={left_rect})"
        )
    if check_right:
        right_rect = get_rect(page, "#tab-index-right")
        area_r = overlap_area(bar_rect, right_rect)
        assert area_r == 0.0, (
            f"[{label}] {selector} overlaps #tab-index-right by {area_r:.1f} px^2 "
            f"(bar={bar_rect}, right={right_rect})"
        )
    return bar_rect


def assert_no_pairwise_overlap(rects_by_id, label):
    items = list(rects_by_id.items())
    for i in range(len(items)):
        id_a, rect_a = items[i]
        for j in range(i + 1, len(items)):
            id_b, rect_b = items[j]
            assert not rects_overlap(rect_a, rect_b), (
                f"[{label}] #{id_a} overlaps #{id_b}: "
                f"{id_a}=({rect_a['left']:.1f},{rect_a['top']:.1f}..{rect_a['right']:.1f},{rect_a['bottom']:.1f}) vs "
                f"{id_b}=({rect_b['left']:.1f},{rect_b['top']:.1f}..{rect_b['right']:.1f},{rect_b['bottom']:.1f})"
            )


def ensure_voice_bars_hydrated(page):
    page.evaluate(
        """async () => {
            const ws = document.getElementById('workspace');
            if (!document.getElementById('voice-inline-banner')) {
                const html = await (await fetch('partials/voice-inline-banner.html')).text();
                const tmp = document.createElement('div');
                tmp.innerHTML = html;
                const node = tmp.firstElementChild;
                if (node && ws) ws.appendChild(node);
            }
            if (!document.getElementById('voice-recovery-bar')) {
                const html = await (await fetch('partials/voice-recovery-bar.html')).text();
                const tmp = document.createElement('div');
                tmp.innerHTML = html;
                const node = tmp.firstElementChild;
                if (node && ws) ws.appendChild(node);
            }
        }"""
    )


def set_voice_bars(page, *, banner=False, recovery=False, banner_text=None):
    ensure_voice_bars_hydrated(page)
    page.evaluate(
        """([showBanner, showRecovery, text]) => {
            const b = document.getElementById('voice-inline-banner');
            const bText = document.getElementById('voice-inline-banner-text');
            const bCheck = document.getElementById('btn-voice-banner-check-audio');
            const bInstall = document.getElementById('btn-voice-banner-install-local');
            if (b) {
                if (bText) bText.textContent = text || 'Microphone unavailable during meeting recording. Check audio devices or Voice Settings.';
                if (bCheck) bCheck.classList.toggle('hidden', !showBanner);
                if (bInstall) bInstall.classList.toggle('hidden', !showBanner);
                b.classList.toggle('hidden', !showBanner);
            }
            const r = document.getElementById('voice-recovery-bar');
            const rText = document.getElementById('voice-recovery-text');
            if (r) {
                if (rText) rText.textContent = '1 unprocessed voice recording available (2026-12-23 07:10, 1.4 MB)';
                r.classList.toggle('hidden', !showRecovery);
            }
            if (window.ChromeOverlay && window.ChromeOverlay.topLayout) {
                window.ChromeOverlay.topLayout.recalculate();
            }
        }""",
        [banner, recovery, banner_text],
    )
    page.wait_for_timeout(40)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--screenshots-dir", default=None)
    args = parser.parse_args()

    shots_dir = pathlib.Path(args.screenshots_dir) if args.screenshots_dir else None
    if shots_dir:
        shots_dir.mkdir(parents=True, exist_ok=True)

    proc, base_url = start_eval_server()
    try:
        chrome_path = "/usr/bin/google-chrome"
        launch_kwargs = {
            "headless": True,
            "args": ["--no-sandbox", "--disable-gpu"],
        }
        if os.path.exists(chrome_path):
            launch_kwargs["executable_path"] = chrome_path

        with sync_playwright() as p:
            browser = p.chromium.launch(**launch_kwargs)
            try:
                context = browser.new_context(viewport={"width": 800, "height": 540})
                page = context.new_page()
                page.goto(base_url, wait_until="domcontentloaded")
                page.wait_for_selector("#editor", state="visible", timeout=15000)
                page.wait_for_selector("#btn-pin-tabs", state="attached", timeout=10000)

                # Seed readable content in editor so screenshots are clear
                page.evaluate(
                    """() => {
                        const ed = document.getElementById('editor');
                        if (ed) {
                            ed.value = '# Pinned Tab Offset Check\\n\\nFloating bars must stay clear of the pinned left tab strip.\\n';
                            ed.dispatchEvent(new Event('input', { bubbles: true }));
                        }
                    }"""
                )

                # 1. Activate pinned tabs via #btn-pin-tabs
                ensure_tabs_pinned(page, True)

                # 2. Verify 800x540, 640x480, and 480x540 (<= 520px media query collapses pinned rail to overlay)
                for vw, vh in [(800, 540), (640, 480), (480, 540)]:
                    page.set_viewport_size({"width": vw, "height": vh})
                    page.wait_for_timeout(50)

                    for bar_id in ("inline-prompt-bar", "cli-filter-bar"):
                        open_bar(page, bar_id)
                        if vw <= 520:
                            bar_r = get_rect(page, f"#{bar_id}")
                            rail_pe = page.evaluate("() => getComputedStyle(document.getElementById('tab-index-left')).pointerEvents")
                            assert rail_pe == "none", f"[{vw}x{vh}] Expected collapsed #tab-index-left pointer-events: none, got {rail_pe!r}"
                            assert bar_r["left"] >= -0.5 and bar_r["right"] <= vw + 0.5, (
                                f"[{vw}x{vh}] #{bar_id} overflows viewport: left={bar_r['left']:.1f}, right={bar_r['right']:.1f}, vw={vw}"
                            )
                            print(
                                f"PASS [{vw}x{vh} <=520px collapsed rail] #{bar_id}: "
                                f"bar=({bar_r['left']:.1f}..{bar_r['right']:.1f}), rail pointer-events={rail_pe}"
                            )
                        else:
                            tab_r, bar_r = assert_no_left_overlap(page, bar_id, vw, f"{vw}x{vh}")
                            print(
                                f"PASS [{vw}x{vh}] #{bar_id}: "
                                f"tab.right={tab_r['right']:.1f} <= bar.left={bar_r['left']:.1f}, "
                                f"bar.right={bar_r['right']:.1f} <= {vw}"
                            )
                        if shots_dir and (vw, vh) in ((800, 540), (640, 480)) and bar_id == "inline-prompt-bar":
                            page.screenshot(path=str(shots_dir / f"pinned_inline_prompt_{vw}x{vh}.png"))

                    open_bar(page, "find-replace-bar", with_replace=True)
                    if vw <= 520:
                        bar_r = get_rect(page, "#find-replace-bar")
                        assert bar_r["left"] >= -0.5 and bar_r["right"] <= vw + 0.5, (
                            f"[{vw}x{vh} find+replace] #find-replace-bar overflows viewport: left={bar_r['left']:.1f}, right={bar_r['right']:.1f}, vw={vw}"
                        )
                        print(
                            f"PASS [{vw}x{vh} <=520px collapsed rail] #find-replace-bar (replace open): "
                            f"bar=({bar_r['left']:.1f}..{bar_r['right']:.1f})"
                        )
                    else:
                        tab_r, bar_r = assert_no_left_overlap(page, "find-replace-bar", vw, f"{vw}x{vh} find+replace")
                        print(
                            f"PASS [{vw}x{vh}] #find-replace-bar (replace open): "
                            f"tab.right={tab_r['right']:.1f} <= bar.left={bar_r['left']:.1f}, "
                            f"bar.right={bar_r['right']:.1f} <= {vw}"
                        )
                    if shots_dir and (vw, vh) in ((800, 540), (640, 480)):
                        page.screenshot(path=str(shots_dir / f"pinned_find_replace_{vw}x{vh}.png"))

                # 3. Verify resized --tab-pinned-w (240px) flows into --tab-open-w
                page.set_viewport_size({"width": 800, "height": 540})
                page.evaluate("() => document.documentElement.style.setProperty('--tab-pinned-w', '240px')")
                page.wait_for_timeout(50)
                for bar_id in ("inline-prompt-bar", "cli-filter-bar", "find-replace-bar"):
                    open_bar(page, bar_id, with_replace=(bar_id == "find-replace-bar"))
                    tab_r, bar_r = assert_no_left_overlap(page, bar_id, 800, "800x540 pinned-w=240")
                    assert tab_r["right"] >= 239.0, f"Expected resized tab strip >= 240px, got {tab_r['right']}"
                print("PASS [800x540 resized --tab-pinned-w=240px]: all 3 bars stay clear of #tab-index-left")
                page.evaluate("() => document.documentElement.style.removeProperty('--tab-pinned-w')")

                # 4. Verify dual-strip layout (#workspace[data-tabs="both"]) with .has-scope-badge
                page.set_viewport_size({"width": 640, "height": 480})
                page.evaluate("() => document.getElementById('workspace').setAttribute('data-tabs', 'both')")
                open_bar(page, "find-replace-bar", with_replace=True, with_scope_badge=True)
                tab_r, bar_r = assert_no_left_overlap(page, "find-replace-bar", 640, "640x480 dual-strip scope-badge")
                overflow_x = page.evaluate(
                    """() => {
                        const bar = document.getElementById('find-replace-bar');
                        return bar.scrollWidth - bar.clientWidth;
                    }"""
                )
                assert overflow_x <= 1, f"Expected #find-replace-bar with .has-scope-badge to wrap cleanly, got horizontal overflow {overflow_x}px"
                print(
                    f"PASS [640x480 dual-strip .has-scope-badge]: "
                    f"tab.right={tab_r['right']:.1f} <= bar.left={bar_r['left']:.1f}, overflow_x={overflow_x}px"
                )
                page.evaluate("() => document.getElementById('workspace').removeAttribute('data-tabs')")

                # 5. Verify preview-only mode (#workspace[data-tabs="none"]) keeps full-workspace centering
                page.set_viewport_size({"width": 800, "height": 540})
                page.evaluate("() => document.getElementById('workspace').setAttribute('data-tabs', 'none')")
                open_bar(page, "inline-prompt-bar")
                preview_bar = get_rect(page, "#inline-prompt-bar")
                expected_center = 400.0
                actual_center = (preview_bar["left"] + preview_bar["right"]) / 2.0
                assert abs(actual_center - expected_center) <= 2.0, (
                    f"Expected preview-only mode to keep full-workspace centering (~{expected_center}), got {actual_center:.1f}"
                )
                print(f"PASS [800x540 data-tabs=none]: #inline-prompt-bar centered at {actual_center:.1f}px")
                page.evaluate("() => document.getElementById('workspace').removeAttribute('data-tabs')")

                # 6. Verify unpinned mode keeps full-workspace centering
                ensure_tabs_pinned(page, False)
                open_bar(page, "inline-prompt-bar")
                unpinned_bar = get_rect(page, "#inline-prompt-bar")
                actual_center = (unpinned_bar["left"] + unpinned_bar["right"]) / 2.0
                assert abs(actual_center - expected_center) <= 2.0, (
                    f"Expected unpinned mode to keep full-workspace centering (~{expected_center}), got {actual_center:.1f}"
                )
                print(f"PASS [800x540 unpinned]: #inline-prompt-bar centered at {actual_center:.1f}px")

                # 7. Verify voice bars (#voice-inline-banner & #voice-recovery-bar) with pinned tabs and top overlays
                #    across 960x640, 800x500, and 640x480
                close_all_bars(page)
                page.mouse.move(400, 300)
                page.evaluate("() => { if (!document.body.classList.contains('tabs-pinned')) document.getElementById('btn-pin-tabs')?.click(); }")
                page.wait_for_function("() => document.body.classList.contains('tabs-pinned')", timeout=5000)

                # Capture baseline top positions with voice bars closed (force top-docked for #inline-prompt-bar)
                page.set_viewport_size({"width": 960, "height": 640})
                page.wait_for_timeout(40)
                set_voice_bars(page, banner=False, recovery=False)
                open_bar(page, "find-replace-bar")
                baseline_find_top = get_rect(page, "#find-replace-bar")["top"]
                open_bar(page, "inline-prompt-bar")
                page.evaluate("() => document.getElementById('inline-prompt-bar')?.classList.remove('panel-dock-bottom')")
                page.wait_for_timeout(180)
                baseline_prompt_top = get_rect(page, "#inline-prompt-bar")["top"]
                close_all_bars(page)

                for vw, vh in [(960, 640), (800, 500), (640, 480)]:
                    page.set_viewport_size({"width": vw, "height": vh})
                    page.wait_for_timeout(50)

                    # 7a. #voice-inline-banner alone + #find-replace-bar
                    set_voice_bars(page, banner=True, recovery=False)
                    open_bar(page, "find-replace-bar")
                    tab_r, banner_r = assert_no_left_overlap(page, "voice-inline-banner", vw, f"{vw}x{vh} voice-banner")
                    _, find_r = assert_no_left_overlap(page, "find-replace-bar", vw, f"{vw}x{vh} find+voice-banner")
                    assert_no_pairwise_overlap(
                        {"tab-index-left": tab_r, "voice-inline-banner": banner_r, "find-replace-bar": find_r},
                        f"{vw}x{vh} banner+find",
                    )
                    if shots_dir and (vw, vh) == (960, 640):
                        page.screenshot(path=str(shots_dir / "voice_banner_find_pinned_960x640.png"))

                    # 7b. #voice-recovery-bar alone + top-docked #inline-prompt-bar and #cli-filter-bar
                    set_voice_bars(page, banner=False, recovery=True)
                    tab_r, rec_r = assert_no_left_overlap(page, "voice-recovery-bar", vw, f"{vw}x{vh} voice-recovery")
                    expected_rec_center = (tab_r["right"] + vw) / 2.0
                    actual_rec_center = (rec_r["left"] + rec_r["right"]) / 2.0
                    assert abs(actual_rec_center - expected_rec_center) <= 2.5, (
                        f"[{vw}x{vh}] #voice-recovery-bar not centered in open workspace "
                        f"(expected ~{expected_rec_center:.1f}, got {actual_rec_center:.1f})"
                    )
                    for top_bar_id in ("inline-prompt-bar", "cli-filter-bar"):
                        open_bar(page, top_bar_id)
                        page.evaluate(
                            "(id) => document.getElementById(id)?.classList.remove('panel-dock-bottom')",
                            top_bar_id,
                        )
                        page.wait_for_timeout(180)
                        _, top_r = assert_no_left_overlap(page, top_bar_id, vw, f"{vw}x{vh} {top_bar_id}+recovery")
                        assert top_r["top"] >= rec_r["bottom"] - 0.5, (
                            f"[{vw}x{vh}] top-docked #{top_bar_id} overlaps #voice-recovery-bar vertically "
                            f"(recovery.bottom={rec_r['bottom']:.1f}, bar.top={top_r['top']:.1f})"
                        )
                        assert_no_pairwise_overlap(
                            {"tab-index-left": tab_r, "voice-recovery-bar": rec_r, top_bar_id: top_r},
                            f"{vw}x{vh} recovery+{top_bar_id}",
                        )

                    # 7c. Both voice bars open simultaneously + top-docked #inline-prompt-bar & #find-replace-bar
                    set_voice_bars(
                        page,
                        banner=True,
                        recovery=True,
                        banner_text="No microphone is active for meeting recording. Check your audio devices or open Voice Settings to configure a local model.",
                    )
                    tab_r, banner_r = assert_no_left_overlap(page, "voice-inline-banner", vw, f"{vw}x{vh} both:banner")
                    _, rec_r = assert_no_left_overlap(page, "voice-recovery-bar", vw, f"{vw}x{vh} both:recovery")
                    assert rec_r["top"] >= banner_r["bottom"] - 0.5, (
                        f"[{vw}x{vh}] #voice-recovery-bar overlaps #voice-inline-banner vertically "
                        f"(banner.bottom={banner_r['bottom']:.1f}, recovery.top={rec_r['top']:.1f})"
                    )
                    for top_bar_id in ("inline-prompt-bar", "find-replace-bar"):
                        open_bar(page, top_bar_id)
                        if top_bar_id == "inline-prompt-bar":
                            page.evaluate("() => document.getElementById('inline-prompt-bar')?.classList.remove('panel-dock-bottom')")
                            page.wait_for_timeout(180)
                        _, top_r = assert_no_left_overlap(page, top_bar_id, vw, f"{vw}x{vh} both+{top_bar_id}")
                        assert top_r["top"] >= rec_r["bottom"] - 0.5, (
                            f"[{vw}x{vh}] #{top_bar_id} overlaps #voice-recovery-bar vertically "
                            f"(recovery.bottom={rec_r['bottom']:.1f}, bar.top={top_r['top']:.1f})"
                        )
                        assert_no_pairwise_overlap(
                            {
                                "tab-index-left": tab_r,
                                "voice-inline-banner": banner_r,
                                "voice-recovery-bar": rec_r,
                                top_bar_id: top_r,
                            },
                            f"{vw}x{vh} both+{top_bar_id}",
                        )
                        if shots_dir and (vw, vh) == (800, 500) and top_bar_id == "inline-prompt-bar":
                            page.screenshot(path=str(shots_dir / "voice_both_prompt_pinned_800x500.png"))
                        if shots_dir and (vw, vh) == (640, 480) and top_bar_id == "find-replace-bar":
                            page.screenshot(path=str(shots_dir / "voice_both_find_pinned_640x480.png"))

                    if (vw, vh) == (640, 480):
                        banner_overflow = page.evaluate(
                            "() => { const el = document.getElementById('voice-inline-banner'); return el.scrollWidth - el.clientWidth; }"
                        )
                        assert banner_overflow <= 1, (
                            f"[640x480] #voice-inline-banner overflowed horizontally by {banner_overflow}px"
                        )
                    print(
                        f"PASS [{vw}x{vh}] voice bars + top overlays: "
                        f"tab.right={tab_r['right']:.1f}, banner=({banner_r['left']:.1f},{banner_r['top']:.1f}..{banner_r['bottom']:.1f}), "
                        f"recovery=({rec_r['left']:.1f},{rec_r['top']:.1f}..{rec_r['bottom']:.1f})"
                    )

                # 7d. Closing voice bars resets --ov-top-banner-h to 0px and restores baseline top positions
                page.set_viewport_size({"width": 960, "height": 640})
                set_voice_bars(page, banner=False, recovery=False)
                top_banner_h = page.evaluate(
                    "() => getComputedStyle(document.documentElement).getPropertyValue('--ov-top-banner-h').trim()"
                )
                assert top_banner_h == "0px", f"Expected --ov-top-banner-h to reset to 0px, got {top_banner_h!r}"
                open_bar(page, "find-replace-bar")
                restored_find_top = get_rect(page, "#find-replace-bar")["top"]
                assert abs(restored_find_top - baseline_find_top) <= 0.5, (
                    f"Expected #find-replace-bar top to restore to {baseline_find_top}, got {restored_find_top}"
                )
                open_bar(page, "inline-prompt-bar")
                page.evaluate("() => document.getElementById('inline-prompt-bar')?.classList.remove('panel-dock-bottom')")
                page.wait_for_timeout(180)
                restored_prompt_top = get_rect(page, "#inline-prompt-bar")["top"]
                assert abs(restored_prompt_top - baseline_prompt_top) <= 0.5, (
                    f"Expected #inline-prompt-bar top to restore to {baseline_prompt_top}, got {restored_prompt_top}"
                )
                print(
                    f"PASS [960x640 voice bars closed]: --ov-top-banner-h={top_banner_h}, "
                    f"find.top={restored_find_top:.1f}, prompt.top={restored_prompt_top:.1f}"
                )

                # 8. Top tab mode with saved vertical pin preference:
                #    Pin vertical tabs + save custom width, then enable tabBarTop via Settings.
                close_all_bars(page)
                page.mouse.move(400, 300)
                ensure_tabs_pinned(page, True)
                page.evaluate(
                    """() => {
                        localStorage.setItem('syki-tabs-pinned-w', '240');
                        document.documentElement.style.setProperty('--tab-pinned-w', '240px');
                    }"""
                )
                assert page.evaluate("() => localStorage.getItem('syki-tabs-pinned')") == "1"

                def set_tab_bar_top_via_settings(enable):
                    page.evaluate("() => document.getElementById('btn-settings').click()")
                    page.wait_for_selector("#settings-modal:not(.hidden)", state="visible", timeout=10000)
                    page.wait_for_selector("#cfg-tab-bar-top", state="attached", timeout=10000)
                    page.evaluate(
                        """(want) => {
                            const cb = document.getElementById('cfg-tab-bar-top');
                            if (cb) {
                                cb.checked = !!want;
                                cb.dispatchEvent(new Event('change', { bubbles: true }));
                            }
                            const saveBtn = document.getElementById('btn-save-settings');
                            if (saveBtn) saveBtn.click();
                        }""",
                        enable,
                    )
                    page.wait_for_function(
                        "(want) => document.body.classList.contains('tabs-top') === want",
                        arg=enable,
                        timeout=5000,
                    )

                def assert_top_tab_no_phantom_offsets(phase):
                    state = page.evaluate(
                        """() => {
                            const body = document.body;
                            const editorPane = document.getElementById('editor-pane');
                            const headerTitle = document.getElementById('header-title');
                            return {
                                hasTabsTop: body.classList.contains('tabs-top'),
                                hasTabsPinned: body.classList.contains('tabs-pinned'),
                                savedPinned: localStorage.getItem('syki-tabs-pinned'),
                                editorPadLeft: parseFloat(getComputedStyle(editorPane).paddingLeft) || 0,
                                headerMarginLeft: parseFloat(getComputedStyle(headerTitle).marginLeft) || 0,
                            };
                        }"""
                    )
                    assert state["hasTabsTop"] is True, f"[{phase}] Expected body.tabs-top to be active"
                    assert state["hasTabsPinned"] is False, f"[{phase}] Expected body.tabs-pinned to be suppressed in top tab mode"
                    assert state["savedPinned"] == "1", f"[{phase}] Expected localStorage syki-tabs-pinned to remain '1', got {state['savedPinned']}"
                    assert state["editorPadLeft"] == 0.0, f"[{phase}] Expected #editor-pane padding-left 0px, got {state['editorPadLeft']}px"
                    assert state["headerMarginLeft"] < 120.0, (
                        f"[{phase}] Expected #header-title margin-left without pinned --tab-open-w offset, got {state['headerMarginLeft']}px"
                    )

                    # Desktop 800x540: floating bars align to full workspace width
                    page.set_viewport_size({"width": 800, "height": 540})
                    page.wait_for_timeout(50)
                    open_bar(page, "inline-prompt-bar")
                    top_inline = get_rect(page, "#inline-prompt-bar")
                    inline_center = (top_inline["left"] + top_inline["right"]) / 2.0
                    assert abs(inline_center - 400.0) <= 2.0, (
                        f"[{phase}] Expected #inline-prompt-bar centered at ~400px in top tab mode, got {inline_center:.1f}px"
                    )
                    if shots_dir and phase == "after-reload":
                        page.screenshot(path=str(shots_dir / "top_tab_saved_pin_800x540.png"))

                    open_bar(page, "find-replace-bar", with_replace=True)
                    top_find_desktop = get_rect(page, "#find-replace-bar")
                    assert top_find_desktop["right"] <= 800.5, (
                        f"[{phase}] #find-replace-bar overflows 800px viewport: right={top_find_desktop['right']:.1f}"
                    )

                    # Narrow <= 520px (480x540): find-replace-bar aligns flush to full workspace width (left ~8px, not +200px)
                    page.set_viewport_size({"width": 480, "height": 540})
                    page.wait_for_timeout(50)
                    open_bar(page, "find-replace-bar", with_replace=True)
                    top_find_narrow = get_rect(page, "#find-replace-bar")
                    assert top_find_narrow["left"] <= 12.0, (
                        f"[{phase}] Expected #find-replace-bar left <= 12px at 480px in top tab mode, got {top_find_narrow['left']:.1f}px"
                    )
                    assert top_find_narrow["width"] >= 450.0, (
                        f"[{phase}] Expected #find-replace-bar full width >= 450px at 480px in top tab mode, got {top_find_narrow['width']:.1f}px"
                    )
                    if shots_dir and phase == "after-reload":
                        page.screenshot(path=str(shots_dir / "top_tab_find_replace_480x540.png"))

                    # Split-view (data-view="pair") .pane-header has no pinned right-rail offset
                    page.set_viewport_size({"width": 800, "height": 540})
                    close_all_bars(page)
                    pair_right = page.evaluate(
                        """() => {
                            const prev = document.body.getAttribute('data-view');
                            document.body.setAttribute('data-view', 'pair');
                            const ph = document.querySelector('.pane-header');
                            const r = ph ? (parseFloat(getComputedStyle(ph).right) || 0) : 0;
                            if (prev === null) document.body.removeAttribute('data-view');
                            else document.body.setAttribute('data-view', prev);
                            return r;
                        }"""
                    )
                    assert pair_right < 120.0, (
                        f"[{phase}] Expected split-view .pane-header right < 120px without pinned offset, got {pair_right:.1f}px"
                    )

                    # Agent view (data-view="agent") renders #tab-index-right unpinned with no 200px padding
                    agent_metrics = page.evaluate(
                        """() => {
                            const prev = document.body.getAttribute('data-view');
                            document.body.setAttribute('data-view', 'agent');
                            const rightStrip = document.getElementById('tab-index-right');
                            const stripW = rightStrip ? rightStrip.getBoundingClientRect().width : 0;
                            const probePane = document.createElement('div');
                            probePane.className = 'secondary-agent-pane';
                            const probeBar = document.createElement('div');
                            probeBar.className = 'agent-mermaid-bar';
                            probePane.appendChild(probeBar);
                            document.body.appendChild(probePane);
                            const panePadRight = parseFloat(getComputedStyle(probePane).paddingRight) || 0;
                            const barPadRight = parseFloat(getComputedStyle(probeBar).paddingRight) || 0;
                            probePane.remove();
                            if (prev === null) document.body.removeAttribute('data-view');
                            else document.body.setAttribute('data-view', prev);
                            return { stripW, panePadRight, barPadRight };
                        }"""
                    )
                    assert agent_metrics["stripW"] < 100.0, (
                        f"[{phase}] Expected unpinned #tab-index-right width < 100px in agent view, got {agent_metrics['stripW']:.1f}px"
                    )
                    assert agent_metrics["panePadRight"] < 100.0, (
                        f"[{phase}] Expected .secondary-agent-pane padding-right < 100px, got {agent_metrics['panePadRight']:.1f}px"
                    )
                    assert agent_metrics["barPadRight"] < 100.0, (
                        f"[{phase}] Expected .agent-mermaid-bar padding-right < 100px, got {agent_metrics['barPadRight']:.1f}px"
                    )
                    print(
                        f"PASS [{phase} top-tab + saved-pin]: tabs-pinned=False, "
                        f"editorPadLeft=0px, headerMarginLeft={state['headerMarginLeft']:.1f}px, "
                        f"inlineCenter={inline_center:.1f}px, narrowFindLeft={top_find_narrow['left']:.1f}px, "
                        f"pairRight={pair_right:.1f}px, agentStripW={agent_metrics['stripW']:.1f}px"
                    )

                set_tab_bar_top_via_settings(True)
                assert_top_tab_no_phantom_offsets("after-settings-save")

                # 9. Full page reload with both syki-tabs-pinned='1' and tabBarTop=true.
                #    Verify Settings persisted tabBarTop into localStorage, then preserve that
                #    storage across eval_server's mock_backend.js reset so initApp() boots with both.
                persisted = page.evaluate(
                    """() => ({
                        cfg: JSON.parse(localStorage.getItem('md_notepad_config_v3') || '{}'),
                        pinned: localStorage.getItem('syki-tabs-pinned'),
                        pinnedW: localStorage.getItem('syki-tabs-pinned-w'),
                    })"""
                )
                assert persisted["cfg"].get("general", {}).get("tabBarTop") is True, (
                    f"Expected Settings save to persist tabBarTop=true in localStorage, got {persisted['cfg'].get('general')}"
                )
                assert persisted["pinned"] == "1"
                assert persisted["pinnedW"] == "240"

                def inject_saved_boot_state(route):
                    resp = route.fetch()
                    html = resp.text()
                    seed_script = (
                        "<script>"
                        "if (window.__DOCSHOT_BOOT && window.__DOCSHOT_BOOT.config && window.__DOCSHOT_BOOT.config.general) {"
                        "  window.__DOCSHOT_BOOT.config.general.tabBarTop = true;"
                        "  localStorage.setItem('md_notepad_config_v3', JSON.stringify(window.__DOCSHOT_BOOT.config));"
                        "}"
                        "localStorage.setItem('syki-tabs-pinned', '1');"
                        "localStorage.setItem('syki-tabs-pinned-w', '240');"
                        "</script>"
                    )
                    html = html.replace("</head>", seed_script + "</head>", 1)
                    route.fulfill(response=resp, body=html)

                page.route(f"{base_url}/", inject_saved_boot_state)
                try:
                    page.reload(wait_until="domcontentloaded")
                    page.wait_for_selector("#editor", state="visible", timeout=15000)
                finally:
                    page.unroute(f"{base_url}/", inject_saved_boot_state)
                assert_top_tab_no_phantom_offsets("after-reload")

                # 10. Toggle tabBarTop off in Settings: restores body.tabs-pinned and saved --tab-pinned-w (240px)
                set_tab_bar_top_via_settings(False)
                page.set_viewport_size({"width": 800, "height": 540})
                page.wait_for_timeout(50)
                restored = page.evaluate(
                    """() => {
                        const editorPane = document.getElementById('editor-pane');
                        return {
                            hasTabsTop: document.body.classList.contains('tabs-top'),
                            hasTabsPinned: document.body.classList.contains('tabs-pinned'),
                            editorPadLeft: parseFloat(getComputedStyle(editorPane).paddingLeft) || 0,
                        };
                    }"""
                )
                assert restored["hasTabsTop"] is False, "Expected body.tabs-top to be removed"
                assert restored["hasTabsPinned"] is True, "Expected body.tabs-pinned to be automatically restored"
                assert restored["editorPadLeft"] >= 239.0, (
                    f"Expected restored #editor-pane padding-left >= 240px, got {restored['editorPadLeft']:.1f}px"
                )
                open_bar(page, "inline-prompt-bar")
                tab_r, bar_r = assert_no_left_overlap(page, "inline-prompt-bar", 800, "restored-vertical-pinned")
                assert tab_r["right"] >= 239.0, f"Expected restored pinned rail width >= 240px, got {tab_r['right']:.1f}px"
                if shots_dir:
                    page.screenshot(path=str(shots_dir / "restored_vertical_pinned_800x540.png"))
                print(
                    f"PASS [restored vertical pinned]: tabs-pinned=True, "
                    f"tab.right={tab_r['right']:.1f}px, editorPadLeft={restored['editorPadLeft']:.1f}px, "
                    f"bar.left={bar_r['left']:.1f}px"
                )

                # 11. Zen mode with active voice banners (#voice-inline-banner + #voice-recovery-bar)
                #     across 1280x720, narrow wrapped 520x720, split views (side/pair/agent),
                #     top header peek (--ov-live-top > 0), and banner dismissal restore.
                close_all_bars(page)
                ensure_tabs_pinned(page, False)
                page.set_viewport_size({"width": 1280, "height": 720})
                page.mouse.move(640, 400)
                page.wait_for_timeout(50)

                def close_zen_bars():
                    page.evaluate(
                        """() => {
                            for (const id of ['inline-prompt-bar', 'cli-filter-bar', 'find-replace-bar']) {
                                const el = document.getElementById(id);
                                if (el) {
                                    el.classList.add('hidden');
                                    el.classList.remove('has-scope-badge', 'is-preview-scope');
                                }
                            }
                            const rep = document.getElementById('replace-row');
                            if (rep) rep.classList.add('hidden');
                            const badge = document.getElementById('find-scope-badge');
                            if (badge) badge.classList.add('hidden');
                        }"""
                    )

                def set_zen_mode(enable):
                    is_zen = page.evaluate("() => document.body.classList.contains('zen-mode')")
                    if is_zen != enable:
                        page.keyboard.press("Shift+F11")
                        page.wait_for_function(
                            "(want) => document.body.classList.contains('zen-mode') === want",
                            arg=enable,
                            timeout=5000,
                        )
                    page.wait_for_timeout(260)

                def open_zen_top_bar(bar_id):
                    close_zen_bars()
                    shortcut = {
                        "inline-prompt-bar": "Control+l",
                        "cli-filter-bar": "Control+e",
                        "find-replace-bar": "Control+f",
                    }[bar_id]
                    page.keyboard.press(shortcut)
                    page.wait_for_selector(f"#{bar_id}:not(.hidden)", state="visible", timeout=5000)
                    if bar_id in ("inline-prompt-bar", "cli-filter-bar"):
                        page.evaluate(
                            "(id) => document.getElementById(id)?.classList.remove('panel-dock-bottom')",
                            bar_id,
                        )
                    page.wait_for_timeout(260)
                    assert page.evaluate("() => document.body.classList.contains('zen-mode')"), (
                        f"Expected body.zen-mode to stay active while #{bar_id} is open"
                    )
                    return get_rect(page, f"#{bar_id}")

                set_zen_mode(True)
                set_voice_bars(page, banner=False, recovery=False)
                page.wait_for_timeout(260)

                # Capture baseline Zen floating bar tops with voice banners closed
                zen_baseline_tops = {}
                for bar_id in ("find-replace-bar", "inline-prompt-bar", "cli-filter-bar"):
                    zen_baseline_tops[bar_id] = open_zen_top_bar(bar_id)["top"]
                close_zen_bars()

                wrapped_banner_text = (
                    "No microphone is active for meeting recording. Check your audio devices, "
                    "browser permissions, or open Voice Settings to configure a local model."
                )

                # 11a. Zen mode at 1280x720 with both voice banners active
                set_voice_bars(page, banner=True, recovery=True, banner_text=wrapped_banner_text)
                page.wait_for_timeout(260)
                zen_banner_r = get_rect(page, "#voice-inline-banner")
                zen_rec_r = get_rect(page, "#voice-recovery-bar")
                assert zen_banner_r["top"] <= 1.0, (
                    f"[Zen 1280x720] Expected #voice-inline-banner at top=0px in Zen mode, got {zen_banner_r['top']:.1f}px"
                )
                assert zen_rec_r["top"] >= zen_banner_r["bottom"] - 0.5, (
                    f"[Zen 1280x720] #voice-recovery-bar overlaps #voice-inline-banner "
                    f"(banner.bottom={zen_banner_r['bottom']:.1f}, recovery.top={zen_rec_r['top']:.1f})"
                )
                for bar_id in ("find-replace-bar", "inline-prompt-bar", "cli-filter-bar"):
                    bar_r = open_zen_top_bar(bar_id)
                    assert bar_r["top"] >= zen_rec_r["bottom"] - 0.5, (
                        f"[Zen 1280x720] #{bar_id} overlaps #voice-recovery-bar "
                        f"(recovery.bottom={zen_rec_r['bottom']:.1f}, bar.top={bar_r['top']:.1f})"
                    )
                    assert_no_pairwise_overlap(
                        {
                            "voice-inline-banner": zen_banner_r,
                            "voice-recovery-bar": zen_rec_r,
                            bar_id: bar_r,
                        },
                        f"Zen 1280x720 both+{bar_id}",
                    )
                    if shots_dir and bar_id == "inline-prompt-bar":
                        page.screenshot(path=str(shots_dir / "zen_voice_both_prompt_1280x720.png"))
                    if shots_dir and bar_id == "find-replace-bar":
                        page.screenshot(path=str(shots_dir / "zen_voice_both_find_1280x720.png"))
                print(
                    f"PASS [Zen 1280x720 voice banners]: banner=({zen_banner_r['top']:.1f}..{zen_banner_r['bottom']:.1f}), "
                    f"recovery=({zen_rec_r['top']:.1f}..{zen_rec_r['bottom']:.1f})"
                )

                # 11b. Zen mode at narrow 520x720 with wrapped #voice-inline-banner (>46px tall)
                close_zen_bars()
                page.set_viewport_size({"width": 520, "height": 720})
                set_voice_bars(page, banner=True, recovery=True, banner_text=wrapped_banner_text)
                page.wait_for_timeout(260)
                narrow_banner_r = get_rect(page, "#voice-inline-banner")
                narrow_rec_r = get_rect(page, "#voice-recovery-bar")
                assert narrow_banner_r["height"] > 46.0, (
                    f"[Zen 520x720] Expected wrapped #voice-inline-banner taller than 46px, got {narrow_banner_r['height']:.1f}px"
                )
                assert narrow_rec_r["top"] >= narrow_banner_r["bottom"] - 0.5, (
                    f"[Zen 520x720] #voice-recovery-bar overlaps wrapped #voice-inline-banner "
                    f"(banner.bottom={narrow_banner_r['bottom']:.1f}, recovery.top={narrow_rec_r['top']:.1f})"
                )
                assert_no_pairwise_overlap(
                    {"voice-inline-banner": narrow_banner_r, "voice-recovery-bar": narrow_rec_r},
                    "Zen 520x720 wrapped banner+recovery",
                )
                for bar_id in ("find-replace-bar", "inline-prompt-bar", "cli-filter-bar"):
                    bar_r = open_zen_top_bar(bar_id)
                    assert bar_r["top"] >= narrow_rec_r["bottom"] - 0.5, (
                        f"[Zen 520x720] #{bar_id} overlaps #voice-recovery-bar "
                        f"(recovery.bottom={narrow_rec_r['bottom']:.1f}, bar.top={bar_r['top']:.1f})"
                    )
                    assert_no_pairwise_overlap(
                        {
                            "voice-inline-banner": narrow_banner_r,
                            "voice-recovery-bar": narrow_rec_r,
                            bar_id: bar_r,
                        },
                        f"Zen 520x720 wrapped+{bar_id}",
                    )
                    if shots_dir and bar_id == "inline-prompt-bar":
                        page.screenshot(path=str(shots_dir / "zen_voice_wrapped_520x720.png"))
                print(
                    f"PASS [Zen 520x720 wrapped voice banners]: banner.h={narrow_banner_r['height']:.1f}px "
                    f"({narrow_banner_r['top']:.1f}..{narrow_banner_r['bottom']:.1f}), "
                    f"recovery=({narrow_rec_r['top']:.1f}..{narrow_rec_r['bottom']:.1f})"
                )

                # 11c. Zen split views (data-view="side", "pair", "agent") at 1280x720
                close_zen_bars()
                page.set_viewport_size({"width": 1280, "height": 720})
                set_voice_bars(page, banner=True, recovery=True, banner_text=wrapped_banner_text)
                page.wait_for_timeout(260)
                prev_view = page.evaluate("() => document.body.getAttribute('data-view')")
                try:
                    for view_mode in ("side", "pair", "agent"):
                        page.evaluate("(v) => document.body.setAttribute('data-view', v)", view_mode)
                        page.wait_for_timeout(80)
                        v_banner_r = get_rect(page, "#voice-inline-banner")
                        v_rec_r = get_rect(page, "#voice-recovery-bar")
                        for bar_id in ("inline-prompt-bar", "cli-filter-bar"):
                            bar_r = open_zen_top_bar(bar_id)
                            assert bar_r["top"] >= v_rec_r["bottom"] - 0.5, (
                                f"[Zen data-view={view_mode}] #{bar_id} overlaps #voice-recovery-bar "
                                f"(recovery.bottom={v_rec_r['bottom']:.1f}, bar.top={bar_r['top']:.1f})"
                            )
                            assert_no_pairwise_overlap(
                                {
                                    "voice-inline-banner": v_banner_r,
                                    "voice-recovery-bar": v_rec_r,
                                    bar_id: bar_r,
                                },
                                f"Zen data-view={view_mode} both+{bar_id}",
                            )
                finally:
                    page.evaluate(
                        """(prev) => {
                            if (prev === null) document.body.removeAttribute('data-view');
                            else document.body.setAttribute('data-view', prev);
                        }""",
                        prev_view,
                    )
                print("PASS [Zen split views side/pair/agent]: #inline-prompt-bar and #cli-filter-bar clear both voice banners")

                # 11d. Zen mode with top header peek (--ov-live-top > 0)
                close_zen_bars()
                page.mouse.move(640, 2)
                page.wait_for_function(
                    "() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ov-live-top')) > 0",
                    timeout=5000,
                )
                page.wait_for_timeout(260)
                live_top = page.evaluate(
                    "() => parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ov-live-top')) || 0"
                )
                assert live_top > 0, f"[Zen header peek] Expected --ov-live-top > 0, got {live_top}"
                peek_banner_r = get_rect(page, "#voice-inline-banner")
                peek_rec_r = get_rect(page, "#voice-recovery-bar")
                assert peek_banner_r["top"] >= live_top - 0.5, (
                    f"[Zen header peek] #voice-inline-banner should shift below --ov-live-top={live_top:.1f}, "
                    f"got top={peek_banner_r['top']:.1f}"
                )
                assert peek_rec_r["top"] >= peek_banner_r["bottom"] - 0.5, (
                    f"[Zen header peek] #voice-recovery-bar overlaps #voice-inline-banner "
                    f"(banner.bottom={peek_banner_r['bottom']:.1f}, recovery.top={peek_rec_r['top']:.1f})"
                )
                for bar_id in ("inline-prompt-bar", "cli-filter-bar", "find-replace-bar"):
                    bar_r = open_zen_top_bar(bar_id)
                    assert bar_r["top"] >= peek_rec_r["bottom"] - 0.5, (
                        f"[Zen header peek] #{bar_id} overlaps #voice-recovery-bar "
                        f"(recovery.bottom={peek_rec_r['bottom']:.1f}, bar.top={bar_r['top']:.1f})"
                    )
                    assert_no_pairwise_overlap(
                        {
                            "voice-inline-banner": peek_banner_r,
                            "voice-recovery-bar": peek_rec_r,
                            bar_id: bar_r,
                        },
                        f"Zen header peek both+{bar_id}",
                    )
                    if shots_dir and bar_id == "inline-prompt-bar":
                        page.screenshot(path=str(shots_dir / "zen_voice_header_peek_1280x720.png"))
                print(
                    f"PASS [Zen header peek]: --ov-live-top={live_top:.1f}px, "
                    f"banner.top={peek_banner_r['top']:.1f}, recovery.top={peek_rec_r['top']:.1f}"
                )

                # End header peek and close both voice banners -> verify custom properties reset and baselines restore
                close_zen_bars()
                page.mouse.move(640, 400)
                page.wait_for_function(
                    "() => (parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--ov-live-top')) || 0) === 0",
                    timeout=5000,
                )
                set_voice_bars(page, banner=False, recovery=False)
                page.wait_for_timeout(260)
                zen_props = page.evaluate(
                    """() => ({
                        topBannerH: getComputedStyle(document.documentElement).getPropertyValue('--ov-top-banner-h').trim(),
                        voiceBannerH: getComputedStyle(document.documentElement).getPropertyValue('--ov-voice-banner-h').trim(),
                    })"""
                )
                assert zen_props["topBannerH"] == "0px", (
                    f"[Zen voice closed] Expected --ov-top-banner-h='0px', got {zen_props['topBannerH']!r}"
                )
                assert zen_props["voiceBannerH"] == "0px", (
                    f"[Zen voice closed] Expected --ov-voice-banner-h='0px', got {zen_props['voiceBannerH']!r}"
                )
                for bar_id in ("find-replace-bar", "inline-prompt-bar", "cli-filter-bar"):
                    restored_top = open_zen_top_bar(bar_id)["top"]
                    assert abs(restored_top - zen_baseline_tops[bar_id]) <= 0.5, (
                        f"[Zen voice closed] Expected #{bar_id} top to restore to {zen_baseline_tops[bar_id]:.1f}, "
                        f"got {restored_top:.1f}"
                    )
                close_zen_bars()
                set_zen_mode(False)
                print(
                    f"PASS [Zen voice banners closed]: --ov-top-banner-h={zen_props['topBannerH']}, "
                    f"--ov-voice-banner-h={zen_props['voiceBannerH']}, baseline tops restored"
                )

                # 11. Verify .syki-plugin-panel-host stays below active voice banners and #find-replace-bar
                #     in normal mode (desktop & narrow) and Zen mode, and resets on close.
                close_all_bars(page)
                ensure_tabs_pinned(page, False)
                set_voice_bars(page, banner=False, recovery=False)
                page.set_viewport_size({"width": 960, "height": 640})
                page.wait_for_timeout(50)

                page.evaluate(
                    """() => {
                        let host = document.querySelector('.syki-plugin-panel-host[data-syki-plugin-panel="overlap-check"]');
                        if (!host) {
                            host = document.createElement('div');
                            host.className = 'syki-plugin-panel-host';
                            host.dataset.sykiPluginPanel = 'overlap-check';
                            host.dataset.sykiPluginSlot = 'floating';
                            host.innerHTML = '<div style="width:220px;padding:10px 12px;border-radius:8px;background:var(--bg-modal);border:1px solid var(--border-color);color:var(--text-main);font-size:12px;">Plugin Panel Host</div>';
                            document.body.appendChild(host);
                        }
                    }"""
                )
                host_sel = '.syki-plugin-panel-host[data-syki-plugin-panel="overlap-check"]'
                baseline_host_top = get_rect(page, host_sel)["top"]

                # 11a. Voice banners + #find-replace-bar (single row) -> plugin host clears both
                set_voice_bars(page, banner=True, recovery=True)
                open_bar(page, "find-replace-bar", with_replace=False)
                page.wait_for_timeout(60)
                banner_r = get_rect(page, "#voice-inline-banner")
                rec_r = get_rect(page, "#voice-recovery-bar")
                find_r = get_rect(page, "#find-replace-bar")
                host_r = get_rect(page, host_sel)
                assert host_r["top"] >= rec_r["bottom"] - 0.5, (
                    f"[960x640 voice+find] plugin host overlaps #voice-recovery-bar "
                    f"(recovery.bottom={rec_r['bottom']:.1f}, host.top={host_r['top']:.1f})"
                )
                assert host_r["top"] >= find_r["bottom"] - 0.5, (
                    f"[960x640 voice+find] plugin host overlaps #find-replace-bar "
                    f"(find.bottom={find_r['bottom']:.1f}, host.top={host_r['top']:.1f})"
                )
                assert_no_pairwise_overlap(
                    {
                        "voice-inline-banner": banner_r,
                        "voice-recovery-bar": rec_r,
                        "find-replace-bar": find_r,
                        "plugin-panel-host": host_r,
                    },
                    "960x640 voice+find+plugin-host",
                )
                if shots_dir:
                    page.screenshot(path=str(shots_dir / "plugin_host_voice_find_960x640.png"))

                # 11b. Toggle replace row open -> plugin host shifts further below expanded #find-replace-bar
                page.locator("#btn-toggle-replace").click()
                page.wait_for_selector("#replace-row:not(.hidden)", state="visible", timeout=5000)
                page.wait_for_timeout(60)
                find_rep_r = get_rect(page, "#find-replace-bar")
                host_rep_r = get_rect(page, host_sel)
                assert find_rep_r["bottom"] > find_r["bottom"] + 10.0, (
                    f"Expected replace row to increase #find-replace-bar bottom ({find_r['bottom']:.1f} -> {find_rep_r['bottom']:.1f})"
                )
                assert host_rep_r["top"] >= find_rep_r["bottom"] - 0.5, (
                    f"[960x640 voice+find+replace] plugin host overlaps expanded #find-replace-bar "
                    f"(find.bottom={find_rep_r['bottom']:.1f}, host.top={host_rep_r['top']:.1f})"
                )
                if shots_dir:
                    page.screenshot(path=str(shots_dir / "plugin_host_voice_find_replace_960x640.png"))

                # 11c. Narrow viewport (480x540) wrapping -> ResizeObserver recalculates --ov-find-bar-h
                set_voice_bars(page, banner=False, recovery=False)
                page.set_viewport_size({"width": 480, "height": 540})
                page.wait_for_timeout(80)
                find_narrow_r = get_rect(page, "#find-replace-bar")
                host_narrow_r = get_rect(page, host_sel)
                assert host_narrow_r["top"] >= find_narrow_r["bottom"] - 0.5, (
                    f"[480x540 narrow find+replace] plugin host overlaps wrapped #find-replace-bar "
                    f"(find.bottom={find_narrow_r['bottom']:.1f}, host.top={host_narrow_r['top']:.1f})"
                )
                if shots_dir:
                    page.screenshot(path=str(shots_dir / "plugin_host_find_narrow_480x540.png"))

                # 11d. Zen mode with #find-replace-bar open -> plugin host stays cleanly below #find-replace-bar
                page.set_viewport_size({"width": 960, "height": 640})
                page.evaluate("() => document.body.classList.add('zen-mode')")
                page.wait_for_timeout(250)
                page.evaluate("() => window.ChromeOverlay?.topLayout?.recalculate?.()")
                page.wait_for_timeout(250)
                find_zen_r = get_rect(page, "#find-replace-bar")
                host_zen_r = get_rect(page, host_sel)
                assert host_zen_r["top"] >= find_zen_r["bottom"] - 0.5, (
                    f"[960x640 zen find+replace] plugin host overlaps #find-replace-bar in Zen mode "
                    f"(find.bottom={find_zen_r['bottom']:.1f}, host.top={host_zen_r['top']:.1f})"
                )
                assert host_zen_r["top"] <= find_zen_r["bottom"] + 12.0, (
                    f"[960x640 zen find+replace] plugin host has excessive gap below #find-replace-bar in Zen mode "
                    f"(find.bottom={find_zen_r['bottom']:.1f}, host.top={host_zen_r['top']:.1f})"
                )
                if shots_dir:
                    page.screenshot(path=str(shots_dir / "plugin_host_zen_find_960x640.png"))
                page.evaluate("() => document.body.classList.remove('zen-mode')")
                page.wait_for_timeout(250)
                page.evaluate("() => window.ChromeOverlay?.topLayout?.recalculate?.()")
                page.wait_for_timeout(60)

                # 11e. Closing #find-replace-bar resets --ov-find-bar-h to 0px and restores baseline plugin host top
                page.locator("#btn-find-close").click()
                page.wait_for_selector("#find-replace-bar.hidden", state="attached", timeout=5000)
                page.wait_for_timeout(60)
                find_bar_h = page.evaluate(
                    "() => getComputedStyle(document.documentElement).getPropertyValue('--ov-find-bar-h').trim()"
                )
                assert find_bar_h == "0px", f"Expected --ov-find-bar-h to reset to 0px, got {find_bar_h!r}"
                restored_host_top = get_rect(page, host_sel)["top"]
                assert abs(restored_host_top - baseline_host_top) <= 0.5, (
                    f"Expected plugin host top to restore to {baseline_host_top:.1f}, got {restored_host_top:.1f}"
                )
                page.evaluate("(sel) => document.querySelector(sel)?.remove()", host_sel)
                print(
                    f"PASS [plugin-panel-host clearance]: baseline={baseline_host_top:.1f}, "
                    f"voice+find={host_r['top']:.1f} (>= {find_r['bottom']:.1f}), "
                    f"replace={host_rep_r['top']:.1f} (>= {find_rep_r['bottom']:.1f}), "
                    f"narrow={host_narrow_r['top']:.1f} (>= {find_narrow_r['bottom']:.1f}), "
                    f"zen={host_zen_r['top']:.1f} (>= {find_zen_r['bottom']:.1f}), "
                    f"restored={restored_host_top:.1f}"
                )

                # 11. Right-rail pinned inset tokens (--ov-inset-left / --ov-inset-right) across Split Pair & Agent views
                close_all_bars(page)
                page.evaluate("() => { localStorage.removeItem('syki-tabs-pinned-w'); document.documentElement.style.removeProperty('--tab-pinned-w'); }")
                ensure_tabs_pinned(page, True)

                # Ensure Split Pair mode is open so #secondary-pane and #tab-index-right are hydrated and visible
                is_split = page.evaluate("() => document.getElementById('workspace')?.classList.contains('split-mode')")
                if not is_split:
                    page.keyboard.press("Control+\\")
                    page.wait_for_function(
                        "() => document.getElementById('workspace')?.classList.contains('split-mode')",
                        timeout=5000,
                    )
                page.evaluate(
                    """() => {
                        const rightStrip = document.getElementById('tab-index-right');
                        if (rightStrip) rightStrip.hidden = false;
                        const ws = document.getElementById('workspace');
                        if (ws) ws.setAttribute('data-tabs', 'both');
                    }"""
                )

                def mount_voice_rescue_pill(page_obj):
                    page_obj.evaluate(
                        """() => {
                            let pill = document.getElementById('voice-rescue-pill');
                            if (!pill) {
                                pill = document.createElement('div');
                                pill.id = 'voice-rescue-pill';
                                pill.className = 'voice-rescue-pill';
                                pill.setAttribute('role', 'region');
                                pill.innerHTML = '<span class="voice-rescue-pill-label">Voice dictation failed — text preserved locally</span>'
                                    + '<div class="voice-rescue-pill-actions"><button type="button" class="btn-recovery-primary">Copy</button>'
                                    + '<button type="button" class="btn-recovery-close">Dismiss</button></div>';
                                document.body.appendChild(pill);
                            }
                            pill.classList.remove('hidden');
                        }"""
                    )

                def remove_voice_rescue_pill(page_obj):
                    page_obj.evaluate("() => document.getElementById('voice-rescue-pill')?.remove()")

                def mount_agent_rename_floating(page_obj):
                    page_obj.evaluate(
                        """() => {
                            const pane = document.getElementById('secondary-agent-pane');
                            if (!pane) return;
                            pane.classList.remove('hidden');
                            let box = pane.querySelector('.agent-rename-floating');
                            if (!box) {
                                box = document.createElement('div');
                                box.className = 'agent-rename-floating';
                                const input = document.createElement('input');
                                input.type = 'text';
                                input.className = 'agent-rename-input';
                                input.value = 'Agent 1';
                                box.appendChild(input);
                                pane.appendChild(box);
                            }
                        }"""
                    )

                def remove_agent_rename_floating(page_obj):
                    page_obj.evaluate("() => document.querySelectorAll('.agent-rename-floating').forEach(el => el.remove())")

                def enter_view_mode(page_obj, view_name):
                    page_obj.evaluate(
                        """(view) => {
                            document.body.setAttribute('data-view', view);
                            const rightStrip = document.getElementById('tab-index-right');
                            const agentPane = document.getElementById('secondary-agent-pane');
                            const secEditor = document.getElementById('secondary-editor-pane');
                            if (rightStrip) rightStrip.hidden = !(view === 'pair' || view === 'agent');
                            if (agentPane) agentPane.classList.toggle('hidden', view !== 'agent');
                            if (secEditor) secEditor.classList.toggle('hidden', view === 'agent');
                        }""",
                        view_name,
                    )

                for view_name in ("pair", "agent"):
                    enter_view_mode(page, view_name)
                    for vw, vh in [(1280, 800), (1024, 768), (900, 640)]:
                        page.set_viewport_size({"width": vw, "height": vh})
                        page.wait_for_timeout(50)

                        for bar_id in ("find-replace-bar", "inline-prompt-bar", "cli-filter-bar"):
                            open_bar(page, bar_id, with_replace=(bar_id == "find-replace-bar"))
                            assert_zero_rail_overlap(
                                page,
                                f"#{bar_id}",
                                vw,
                                f"{view_name} {vw}x{vh} #{bar_id}",
                            )
                        close_all_bars(page)

                        mount_voice_rescue_pill(page)
                        assert_zero_rail_overlap(
                            page,
                            "#voice-rescue-pill",
                            vw,
                            f"{view_name} {vw}x{vh} #voice-rescue-pill",
                        )

                        if view_name == "agent":
                            mount_agent_rename_floating(page)
                            assert_zero_rail_overlap(
                                page,
                                ".agent-rename-floating",
                                vw,
                                f"{view_name} {vw}x{vh} .agent-rename-floating",
                            )
                            if shots_dir and (vw, vh) in ((1280, 800), (900, 640)):
                                page.screenshot(path=str(shots_dir / f"pinned_agent_overlays_{vw}x{vh}.png"))
                            remove_agent_rename_floating(page)
                        elif shots_dir and (vw, vh) in ((1280, 800), (900, 640)):
                            open_bar(page, "inline-prompt-bar")
                            page.screenshot(path=str(shots_dir / f"pinned_pair_inline_{vw}x{vh}.png"))
                            open_bar(page, "find-replace-bar", with_replace=True)
                            page.screenshot(path=str(shots_dir / f"pinned_pair_find_{vw}x{vh}.png"))
                            close_all_bars(page)

                        remove_voice_rescue_pill(page)
                        print(f"PASS [{view_name} {vw}x{vh}]: 0 px^2 overlap on all floating surfaces vs #tab-index-left & #tab-index-right")

                # 11b. Drag #tab-index-resizer to widen --tab-pinned-w in Split Pair & Agent views
                page.set_viewport_size({"width": 1024, "height": 768})
                enter_view_mode(page, "agent")
                page.wait_for_timeout(50)
                resizer_rect = get_rect(page, "#tab-index-resizer")
                cx = resizer_rect["left"] + resizer_rect["width"] / 2.0
                cy = resizer_rect["top"] + resizer_rect["height"] / 2.0
                page.mouse.move(cx, cy)
                page.mouse.down()
                page.mouse.move(cx + 60.0, cy, steps=5)
                page.mouse.up()
                page.wait_for_timeout(60)
                dragged_left_w = get_rect(page, "#tab-index-left")["width"]
                dragged_right_w = get_rect(page, "#tab-index-right")["width"]
                assert dragged_left_w >= 250.0 and dragged_right_w >= 250.0, (
                    f"Expected #tab-index-resizer drag to widen both rails >= 250px, got left={dragged_left_w:.1f}, right={dragged_right_w:.1f}"
                )
                mount_voice_rescue_pill(page)
                mount_agent_rename_floating(page)
                for sel in ("#find-replace-bar", "#inline-prompt-bar", "#cli-filter-bar", "#voice-rescue-pill", ".agent-rename-floating"):
                    if sel in ("#find-replace-bar", "#inline-prompt-bar", "#cli-filter-bar"):
                        open_bar(page, sel[1:], with_replace=(sel == "#find-replace-bar"))
                    assert_zero_rail_overlap(page, sel, 1024, f"drag-resized {sel}")
                close_all_bars(page)
                remove_voice_rescue_pill(page)
                remove_agent_rename_floating(page)
                print(
                    f"PASS [resizer drag 1024x768 agent]: left={dragged_left_w:.1f}px, right={dragged_right_w:.1f}px, "
                    "0 px^2 overlap on all 5 surfaces"
                )
                page.evaluate("() => { localStorage.removeItem('syki-tabs-pinned-w'); document.documentElement.style.removeProperty('--tab-pinned-w'); }")

                # 11c. Non-right-rail views resolve --ov-inset-right to 0px
                for view_name in ("page", "side", "preview"):
                    enter_view_mode(page, view_name)
                    insets = page.evaluate(
                        """() => {
                            const cs = getComputedStyle(document.body);
                            return {
                                left: cs.getPropertyValue('--ov-inset-left').trim(),
                                right: cs.getPropertyValue('--ov-inset-right').trim(),
                            };
                        }"""
                    )
                    assert insets["right"] == "0px", (
                        f"Expected --ov-inset-right=0px in pinned data-view={view_name!r}, got {insets['right']!r}"
                    )
                    if view_name == "preview":
                        assert insets["left"] == "0px", (
                            f"Expected --ov-inset-left=0px in pinned data-view='preview', got {insets['left']!r}"
                        )
                print("PASS [non-right-rail pinned views]: --ov-inset-right resolves to 0px in page/side/preview")

                # 11d. Top-tab mode: non-Agent resolves --ov-inset-right to 0px; Agent reserves space for #tab-index-right with --ov-inset-left=0px
                set_tab_bar_top_via_settings(True)
                for view_name in ("page", "pair", "side", "preview"):
                    enter_view_mode(page, view_name)
                    insets = page.evaluate(
                        """() => {
                            const cs = getComputedStyle(document.body);
                            return {
                                left: cs.getPropertyValue('--ov-inset-left').trim(),
                                right: cs.getPropertyValue('--ov-inset-right').trim(),
                            };
                        }"""
                    )
                    assert insets["left"] == "0px" and insets["right"] == "0px", (
                        f"Expected 0px insets in tabs-top data-view={view_name!r}, got {insets}"
                    )

                enter_view_mode(page, "agent")
                page.set_viewport_size({"width": 1024, "height": 768})
                page.wait_for_timeout(50)
                top_agent_insets = page.evaluate(
                    """() => {
                        const cs = getComputedStyle(document.body);
                        const probe = document.createElement('div');
                        probe.style.width = 'var(--ov-inset-right)';
                        document.body.appendChild(probe);
                        const rightPx = probe.getBoundingClientRect().width;
                        probe.remove();
                        return {
                            left: cs.getPropertyValue('--ov-inset-left').trim(),
                            rightPx,
                        };
                    }"""
                )
                assert top_agent_insets["left"] == "0px", (
                    f"Expected --ov-inset-left=0px in body.tabs-top[data-view='agent'], got {top_agent_insets['left']!r}"
                )
                assert top_agent_insets["rightPx"] > 0.0, (
                    f"Expected --ov-inset-right > 0px in body.tabs-top[data-view='agent'], got {top_agent_insets['rightPx']}"
                )
                mount_voice_rescue_pill(page)
                mount_agent_rename_floating(page)
                for sel in ("#find-replace-bar", "#inline-prompt-bar", "#cli-filter-bar", "#voice-rescue-pill", ".agent-rename-floating"):
                    if sel in ("#find-replace-bar", "#inline-prompt-bar", "#cli-filter-bar"):
                        open_bar(page, sel[1:], with_replace=(sel == "#find-replace-bar"))
                    assert_zero_rail_overlap(page, sel, 1024, f"tabs-top agent {sel}", check_left=False, check_right=True)
                close_all_bars(page)
                remove_voice_rescue_pill(page)
                remove_agent_rename_floating(page)
                print(
                    f"PASS [body.tabs-top[data-view='agent']]: --ov-inset-left=0px, "
                    f"--ov-inset-right={top_agent_insets['rightPx']:.1f}px, 0 px^2 overlap on all 5 surfaces"
                )

                # 12. Agent pane overlays (.agent-launcher & .agent-mermaid-overlay) with pinned right tabs,
                #     compact <=520px reflow, top-tab mode, and unpinned side-tab mode.
                set_tab_bar_top_via_settings(False)
                ensure_tabs_pinned(page, True)
                page.set_viewport_size({"width": 1280, "height": 720})
                page.wait_for_timeout(50)

                # Open real Agent view via #btn-agent-side so .agent-launcher and Start button render
                if page.evaluate("() => document.body.getAttribute('data-view') !== 'agent' || !document.querySelector('.agent-launcher:not(.hidden)')"):
                    page.locator("#btn-agent-side").click(force=True)
                page.wait_for_selector(".agent-launcher:not(.hidden) .agent-launcher-card", state="visible", timeout=10000)
                page.wait_for_selector(".agent-launcher .agent-launcher-actions .agent-launcher-btn.primary", state="attached", timeout=5000)
                page.evaluate(
                    """() => {
                        const rightStrip = document.getElementById('tab-index-right');
                        if (rightStrip) rightStrip.hidden = false;
                    }"""
                )

                def mount_agent_mermaid_overlay(page_obj):
                    page_obj.evaluate(
                        """() => {
                            const pane = document.getElementById('secondary-agent-pane');
                            if (!pane) return;
                            pane.querySelectorAll('.agent-mermaid-overlay').forEach(el => el.remove());
                            const ov = document.createElement('div');
                            ov.className = 'agent-mermaid-overlay';
                            ov.setAttribute('role', 'dialog');
                            ov.setAttribute('aria-modal', 'true');
                            ov.innerHTML =
                                '<div class="agent-mermaid-bar">'
                                + '<span>Mermaid Preview</span>'
                                + '<div class="agent-mermaid-bar-actions">'
                                + '<button type="button" class="agent-launcher-btn primary">Insert to Note</button>'
                                + '<button type="button" class="agent-launcher-btn" aria-label="Close Mermaid preview">&times;</button>'
                                + '</div></div>'
                                + '<div class="agent-mermaid-body markdown-body">'
                                + '<svg width="520" height="220" viewBox="0 0 520 220" xmlns="http://www.w3.org/2000/svg">'
                                + '<rect x="10" y="20" width="140" height="60" rx="8" fill="none" stroke="currentColor" stroke-width="2"/>'
                                + '<text x="80" y="55" text-anchor="middle" fill="currentColor" font-size="14">Agent Pane</text>'
                                + '<line x1="150" y1="50" x2="230" y2="50" stroke="currentColor" stroke-width="2"/>'
                                + '<rect x="230" y="20" width="140" height="60" rx="8" fill="none" stroke="currentColor" stroke-width="2"/>'
                                + '<text x="300" y="55" text-anchor="middle" fill="currentColor" font-size="14">Mermaid Body</text>'
                                + '<line x1="370" y1="50" x2="430" y2="50" stroke="currentColor" stroke-width="2"/>'
                                + '<rect x="430" y="20" width="80" height="60" rx="8" fill="none" stroke="currentColor" stroke-width="2"/>'
                                + '<text x="470" y="55" text-anchor="middle" fill="currentColor" font-size="14">Note</text>'
                                + '</svg></div>';
                            pane.appendChild(ov);
                        }"""
                    )

                def remove_agent_mermaid_overlay(page_obj):
                    page_obj.evaluate("() => document.querySelectorAll('.agent-mermaid-overlay').forEach(el => el.remove())")

                def hit_test_point(page_obj, x, y):
                    return page_obj.evaluate(
                        """([px, py]) => {
                            const el = document.elementFromPoint(px, py);
                            if (!el) return { found: false };
                            return {
                                found: true,
                                tag: el.tagName,
                                id: el.id || '',
                                cls: typeof el.className === 'string' ? el.className : '',
                                inLauncher: !!el.closest('.agent-launcher'),
                                inStartBtn: !!el.closest('.agent-launcher .agent-launcher-actions .agent-launcher-btn.primary'),
                                inMermaid: !!el.closest('.agent-mermaid-overlay'),
                                inRightRail: !!el.closest('#tab-index-right'),
                            };
                        }""",
                        [x, y],
                    )

                start_btn_sel = ".agent-launcher .agent-launcher-actions .agent-launcher-btn.primary"

                for vw, vh in [(1280, 720), (1024, 720), (800, 600)]:
                    page.set_viewport_size({"width": vw, "height": vh})
                    page.wait_for_timeout(60)
                    # Scroll Start button into view if launcher scrolls vertically on shorter viewports
                    page.evaluate(
                        """(sel) => {
                            const btn = document.querySelector(sel);
                            if (btn) btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
                        }""",
                        start_btn_sel,
                    )
                    page.wait_for_timeout(40)

                    for sel in (".agent-launcher", ".agent-launcher-card", start_btn_sel):
                        assert_zero_rail_overlap(
                            page,
                            sel,
                            vw,
                            f"agent-pinned {vw}x{vh} {sel}",
                            check_left=True,
                            check_right=True,
                        )
                    start_r = get_rect(page, start_btn_sel)
                    start_hit = hit_test_point(
                        page,
                        (start_r["left"] + start_r["right"]) / 2.0,
                        (start_r["top"] + start_r["bottom"]) / 2.0,
                    )
                    assert start_hit["found"] and start_hit["inStartBtn"] and not start_hit["inRightRail"], (
                        f"[agent-pinned {vw}x{vh}] Start button center hit-test failed: {start_hit} (rect={start_r})"
                    )
                    if shots_dir:
                        page.screenshot(path=str(shots_dir / f"agent_launcher_pinned_{vw}x{vh}.png"))

                    # Mount Mermaid overlay and verify 0px overlap, 10px bar padding-right, and hit-test
                    mount_agent_mermaid_overlay(page)
                    page.wait_for_timeout(40)
                    for sel in (".agent-mermaid-overlay", ".agent-mermaid-body"):
                        assert_zero_rail_overlap(
                            page,
                            sel,
                            vw,
                            f"agent-pinned {vw}x{vh} {sel}",
                            check_left=True,
                            check_right=True,
                        )
                    bar_pad_right = page.evaluate(
                        "() => parseFloat(getComputedStyle(document.querySelector('.agent-mermaid-bar')).paddingRight) || 0"
                    )
                    assert abs(bar_pad_right - 10.0) <= 0.5, (
                        f"[agent-pinned {vw}x{vh}] Expected .agent-mermaid-bar padding-right=10px (no double-offset), got {bar_pad_right:.1f}px"
                    )
                    body_r = get_rect(page, ".agent-mermaid-body")
                    mermaid_hit = hit_test_point(
                        page,
                        body_r["right"] - 12.0,
                        (body_r["top"] + body_r["bottom"]) / 2.0,
                    )
                    assert mermaid_hit["found"] and mermaid_hit["inMermaid"] and not mermaid_hit["inRightRail"], (
                        f"[agent-pinned {vw}x{vh}] Mermaid body right-mid hit-test failed: {mermaid_hit} (rect={body_r})"
                    )
                    if shots_dir:
                        page.screenshot(path=str(shots_dir / f"agent_mermaid_pinned_{vw}x{vh}.png"))
                    remove_agent_mermaid_overlay(page)
                    print(
                        f"PASS [agent-pinned {vw}x{vh}]: 0px overlap on launcher/start/mermaid, "
                        f"mermaid-bar padRight={bar_pad_right:.1f}px, hit-tests pass"
                    )

                # 12b. Compact viewport (500x720) with pinned tabs enabled: --ov-inset-right resets to 0px,
                #      both overlays expand to full pane width and pass hit-testing without horizontal overflow.
                page.set_viewport_size({"width": 500, "height": 720})
                page.mouse.move(250, 360)
                page.wait_for_function(
                    "() => document.getElementById('tab-index-right').getBoundingClientRect().width <= 40",
                    timeout=3000,
                )
                page.wait_for_timeout(40)
                compact_inset = page.evaluate(
                    "() => getComputedStyle(document.body).getPropertyValue('--ov-inset-right').trim()"
                )
                assert compact_inset == "0px", f"[agent-pinned 500x720] Expected --ov-inset-right=0px, got {compact_inset!r}"

                pane_r = get_rect(page, "#secondary-agent-pane")
                launcher_r = get_rect(page, ".agent-launcher")
                assert abs(launcher_r["right"] - pane_r["right"]) <= 1.0, (
                    f"[agent-pinned 500x720] Expected .agent-launcher to expand to full pane width "
                    f"(launcher.right={launcher_r['right']:.1f}, pane.right={pane_r['right']:.1f})"
                )
                launcher_overflow_x = page.evaluate(
                    "() => { const el = document.querySelector('.agent-launcher'); return el.scrollWidth - el.clientWidth; }"
                )
                assert launcher_overflow_x <= 1, (
                    f"[agent-pinned 500x720] .agent-launcher overflowed horizontally by {launcher_overflow_x}px"
                )
                page.evaluate(
                    """(sel) => {
                        const btn = document.querySelector(sel);
                        if (btn) btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
                    }""",
                    start_btn_sel,
                )
                page.wait_for_timeout(40)
                compact_start_r = get_rect(page, start_btn_sel)
                compact_start_hit = hit_test_point(
                    page,
                    (compact_start_r["left"] + compact_start_r["right"]) / 2.0,
                    (compact_start_r["top"] + compact_start_r["bottom"]) / 2.0,
                )
                assert compact_start_hit["found"] and compact_start_hit["inStartBtn"] and not compact_start_hit["inRightRail"], (
                    f"[agent-pinned 500x720] Start button hit-test failed: {compact_start_hit}"
                )
                if shots_dir:
                    page.screenshot(path=str(shots_dir / "agent_launcher_pinned_500x720.png"))

                mount_agent_mermaid_overlay(page)
                page.wait_for_timeout(40)
                compact_mermaid_r = get_rect(page, ".agent-mermaid-overlay")
                assert abs(compact_mermaid_r["right"] - pane_r["right"]) <= 1.0, (
                    f"[agent-pinned 500x720] Expected .agent-mermaid-overlay to expand to full pane width "
                    f"(overlay.right={compact_mermaid_r['right']:.1f}, pane.right={pane_r['right']:.1f})"
                )
                compact_body_r = get_rect(page, ".agent-mermaid-body")
                compact_mermaid_hit = hit_test_point(
                    page,
                    compact_body_r["right"] - 12.0,
                    (compact_body_r["top"] + compact_body_r["bottom"]) / 2.0,
                )
                assert compact_mermaid_hit["found"] and compact_mermaid_hit["inMermaid"] and not compact_mermaid_hit["inRightRail"], (
                    f"[agent-pinned 500x720] Mermaid body hit-test failed: {compact_mermaid_hit}"
                )
                if shots_dir:
                    page.screenshot(path=str(shots_dir / "agent_mermaid_pinned_500x720.png"))
                remove_agent_mermaid_overlay(page)
                print("PASS [agent-pinned 500x720]: full pane width expansion, 0 horizontal overflow, hit-tests pass")

                # 12c. Top-tab mode (body.tabs-top[data-view="agent"]) and unpinned side-tab mode regressions
                page.set_viewport_size({"width": 1024, "height": 720})
                page.mouse.move(512, 360)
                set_tab_bar_top_via_settings(True)
                page.wait_for_function(
                    "() => document.getElementById('tab-index-right').getBoundingClientRect().width <= 40",
                    timeout=3000,
                )
                mount_agent_mermaid_overlay(page)
                page.wait_for_timeout(40)
                for sel in (".agent-launcher", ".agent-mermaid-overlay"):
                    assert_zero_rail_overlap(
                        page,
                        sel,
                        1024,
                        f"agent-tabs-top 1024x720 {sel}",
                        check_left=False,
                        check_right=True,
                    )
                top_bar_pad_right = page.evaluate(
                    "() => parseFloat(getComputedStyle(document.querySelector('.agent-mermaid-bar')).paddingRight) || 0"
                )
                assert abs(top_bar_pad_right - 10.0) <= 0.5, (
                    f"[agent-tabs-top 1024x720] Expected .agent-mermaid-bar padding-right=10px (no double-offset), got {top_bar_pad_right:.1f}px"
                )
                remove_agent_mermaid_overlay(page)

                set_tab_bar_top_via_settings(False)
                ensure_tabs_pinned(page, False)
                page.wait_for_timeout(50)
                mount_agent_mermaid_overlay(page)
                page.wait_for_timeout(40)
                unpinned_pad_right = page.evaluate(
                    "() => parseFloat(getComputedStyle(document.querySelector('.agent-mermaid-bar')).paddingRight) || 0"
                )
                assert unpinned_pad_right >= 35.0, (
                    f"[agent-unpinned 1024x720] Expected .agent-mermaid-bar padding-right >= 35px to clear unpinned rail, got {unpinned_pad_right:.1f}px"
                )
                remove_agent_mermaid_overlay(page)
                print(
                    f"PASS [agent top-tab & unpinned 1024x720]: top-tab barPadRight={top_bar_pad_right:.1f}px, "
                    f"unpinned barPadRight={unpinned_pad_right:.1f}px"
                )

                context.close()
            finally:
                browser.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            proc.kill()

    print("ALL PLAYWRIGHT PINNED-TAB FLOATING BAR TESTS PASSED!")


if __name__ == "__main__":
    main()
