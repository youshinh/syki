#!/usr/bin/env python3
"""Playwright viewport regression tests for the Agent Terminal launcher.

Verifies that:
  1. On compact viewports (640x480 empty, 640x400 empty, 800x600 populated),
     .agent-launcher scrolls vertically within its top/bottom insets,
     .agent-launcher-card does not overlap .pane-header or #status-bar,
     and scrolling reveals .agent-launcher-actions (Browse / Launch buttons).
  2. .agent-dir-empty-detail uses overflow-wrap: anywhere (not word-break: break-all)
     and wraps long unbroken directory paths without horizontal overflow.
  3. On a tall desktop viewport (1280x900), .agent-launcher-card stays vertically
     centered inside .agent-launcher.

Usage:
    python3 tests/playwright/agent_launcher_scroll_wrap_test.py
    python3 tests/playwright/agent_launcher_scroll_wrap_test.py --screenshots-dir /tmp/agent_launcher_shots
"""

import argparse
import pathlib
import subprocess
import time
from playwright.sync_api import sync_playwright

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]

SERVER_LAUNCHER_JS = r"""
import { startServer } from './tools/eval_server/server.mjs';
const srv = await startServer({ title: 'syki-agent-launcher-scroll-test' });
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


def open_agent_launcher(page, *, populated=False):
    page.goto(page._base_url, wait_until="domcontentloaded", timeout=15000)
    page.wait_for_selector("#btn-agent-side", state="attached", timeout=10000)
    if populated:
        page.evaluate(
            """() => {
                localStorage.setItem('syki.pty.recentDirs.v1', JSON.stringify([
                    'C:/Users/developer/workspace/syki-lite',
                    'C:/Users/developer/workspace/docs-portal',
                    'C:/Users/developer/workspace/api-service',
                    'C:/Users/developer/workspace/design-system',
                    'C:/Users/developer/workspace/infra-tools',
                ]));
                const api = window.backend;
                if (api) {
                    api.ptySuggestDirs = async () => JSON.stringify([
                        { path: 'C:/Users/developer/workspace/syki-lite', label: 'syki-lite', reason: 'note_dir' },
                        { path: 'C:/Users/developer/workspace/docs-portal', label: 'docs-portal', reason: 'git_root' },
                        { path: 'C:/Users/developer/workspace/api-service', label: 'api-service', reason: 'recent' },
                        { path: 'C:/Users/developer/workspace/design-system', label: 'design-system', reason: 'recent' },
                        { path: 'C:/Users/developer/workspace/infra-tools', label: 'infra-tools', reason: 'recent' },
                    ]);
                    api.ptyRecentSessions = async () => JSON.stringify([
                        { id: 'sess-1', preset: 'claude', cwd: 'C:/Users/developer/workspace/syki-lite', title: 'Claude · syki-lite', updatedAt: Date.now() - 60000 },
                        { id: 'sess-2', preset: 'codex', cwd: 'C:/Users/developer/workspace/docs-portal', title: 'Codex · docs-portal', updatedAt: Date.now() - 120000 },
                        { id: 'sess-3', preset: 'gemini', cwd: 'C:/Users/developer/workspace/api-service', title: 'Gemini · api-service', updatedAt: Date.now() - 180000 },
                    ]);
                }
            }"""
        )
    page.locator("#btn-agent-side").click(force=True)
    page.wait_for_selector(".agent-launcher:not(.hidden) .agent-launcher-card", state="visible", timeout=10000)
    page.wait_for_selector(".agent-launcher .agent-launcher-actions", state="attached", timeout=5000)
    if populated:
        page.wait_for_selector(".agent-launcher .agent-dir-option", state="attached", timeout=5000)
    else:
        page.wait_for_selector(".agent-launcher .agent-dir-empty-detail", state="attached", timeout=5000)


def measure_launcher(page):
    return page.evaluate(
        """() => {
            const launcher = document.querySelector('.agent-launcher');
            const card = document.querySelector('.agent-launcher-card');
            const actions = document.querySelector('.agent-launcher-actions');
            const header = document.querySelector('#secondary-pane .pane-header');
            const statusBar = document.querySelector('#status-bar');
            const emptyDetails = Array.from(document.querySelectorAll('.agent-dir-empty-detail'));
            const cs = getComputedStyle(launcher);
            const cardCs = getComputedStyle(card);
            const r = (el) => {
                if (!el) return null;
                const b = el.getBoundingClientRect();
                return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height };
            };
            return {
                launcher: r(launcher),
                card: r(card),
                actions: r(actions),
                header: r(header),
                statusBar: r(statusBar),
                scrollTop: launcher.scrollTop,
                scrollHeight: launcher.scrollHeight,
                clientHeight: launcher.clientHeight,
                scrollWidth: launcher.scrollWidth,
                clientWidth: launcher.clientWidth,
                cardScrollWidth: card.scrollWidth,
                cardClientWidth: card.clientWidth,
                overflowY: cs.overflowY,
                alignItems: cs.alignItems,
                overscrollBehaviorY: cs.overscrollBehaviorY || cs.overscrollBehavior,
                cardMarginTop: cardCs.marginTop,
                cardMarginBottom: cardCs.marginBottom,
                emptyDetails: emptyDetails.map((el) => {
                    const dcs = getComputedStyle(el);
                    return {
                        text: el.textContent,
                        overflowWrap: dcs.overflowWrap,
                        wordBreak: dcs.wordBreak,
                        scrollWidth: el.scrollWidth,
                        clientWidth: el.clientWidth,
                    };
                }),
            };
        }"""
    )


def assert_launcher_insets_and_scroll(page, label, *, expect_scroll=True, screenshots_dir=None):
    m = measure_launcher(page)
    assert m["overflowY"] == "auto", f"[{label}] expected overflow-y: auto, got {m['overflowY']!r}"
    assert m["alignItems"] in ("flex-start", "flow-start"), (
        f"[{label}] expected align-items: flex-start, got {m['alignItems']!r}"
    )

    launcher = m["launcher"]
    card = m["card"]
    header = m["header"]
    status = m["statusBar"]

    # .agent-launcher itself must sit cleanly between .pane-header and #status-bar
    if header and header["height"] > 0:
        assert launcher["top"] >= header["bottom"] - 1.0, (
            f"[{label}] .agent-launcher top ({launcher['top']:.1f}) overlaps .pane-header bottom ({header['bottom']:.1f})"
        )
    if status and status["height"] > 0:
        assert launcher["bottom"] <= status["top"] + 1.0, (
            f"[{label}] .agent-launcher bottom ({launcher['bottom']:.1f}) overlaps #status-bar top ({status['top']:.1f})"
        )

    # At scrollTop = 0, card top must not be clipped above .agent-launcher top (or behind .pane-header)
    assert card["top"] >= launcher["top"] - 0.5, (
        f"[{label}] .agent-launcher-card top ({card['top']:.1f}) overflows above .agent-launcher top ({launcher['top']:.1f})"
    )
    if header and header["height"] > 0:
        assert card["top"] >= header["bottom"] - 0.5, (
            f"[{label}] .agent-launcher-card top ({card['top']:.1f}) overlaps .pane-header bottom ({header['bottom']:.1f})"
        )

    if screenshots_dir is not None:
        page.screenshot(path=str(screenshots_dir / f"{label}_top.png"))

    if expect_scroll:
        assert m["scrollHeight"] > m["clientHeight"], (
            f"[{label}] expected .agent-launcher to be vertically scrollable "
            f"(scrollHeight={m['scrollHeight']}, clientHeight={m['clientHeight']})"
        )
        # Scroll to the bottom and verify .agent-launcher-actions are fully revealed inside .agent-launcher
        page.evaluate(
            """() => {
                const launcher = document.querySelector('.agent-launcher');
                launcher.scrollTop = launcher.scrollHeight;
            }"""
        )
        page.wait_for_timeout(50)
        m_bottom = measure_launcher(page)
        assert m_bottom["scrollTop"] > 0, f"[{label}] expected scrollTop > 0 after scrolling to bottom"
        actions = m_bottom["actions"]
        launcher_b = m_bottom["launcher"]
        assert actions["top"] >= launcher_b["top"] - 0.5, (
            f"[{label}] after scroll, .agent-launcher-actions top ({actions['top']:.1f}) is above .agent-launcher top ({launcher_b['top']:.1f})"
        )
        assert actions["bottom"] <= launcher_b["bottom"] + 0.5, (
            f"[{label}] after scroll, .agent-launcher-actions bottom ({actions['bottom']:.1f}) exceeds .agent-launcher bottom ({launcher_b['bottom']:.1f})"
        )
        if status and status["height"] > 0:
            assert actions["bottom"] <= status["top"] + 1.0, (
                f"[{label}] after scroll, .agent-launcher-actions bottom ({actions['bottom']:.1f}) overlaps #status-bar top ({status['top']:.1f})"
            )
        if screenshots_dir is not None:
            page.screenshot(path=str(screenshots_dir / f"{label}_scrolled.png"))
        return m, m_bottom
    else:
        # Tall viewport: card fits without vertical scroll and stays vertically centered
        assert m["scrollHeight"] <= m["clientHeight"] + 1, (
            f"[{label}] expected no vertical scroll on tall viewport "
            f"(scrollHeight={m['scrollHeight']}, clientHeight={m['clientHeight']})"
        )
        top_gap = card["top"] - launcher["top"]
        bottom_gap = launcher["bottom"] - card["bottom"]
        assert abs(top_gap - bottom_gap) <= 2.0, (
            f"[{label}] expected .agent-launcher-card to stay vertically centered "
            f"(top_gap={top_gap:.1f}, bottom_gap={bottom_gap:.1f})"
        )
        return m, None


def assert_empty_detail_wrapping(page, label):
    m = measure_launcher(page)
    assert len(m["emptyDetails"]) >= 2, f"[{label}] expected at least 2 .agent-dir-empty-detail elements"
    for item in m["emptyDetails"]:
        assert item["overflowWrap"] == "anywhere", (
            f"[{label}] expected overflow-wrap: anywhere, got {item['overflowWrap']!r}"
        )
        assert item["wordBreak"] != "break-all", (
            f"[{label}] .agent-dir-empty-detail must not use word-break: break-all"
        )
        assert item["scrollWidth"] <= item["clientWidth"] + 1, (
            f"[{label}] .agent-dir-empty-detail overflows horizontally ({item['scrollWidth']} > {item['clientWidth']})"
        )

    # Inject a very long unbroken path token to confirm overflow-wrap: anywhere breaks it without overflow
    overflow_check = page.evaluate(
        """() => {
            const detail = document.querySelector('.agent-dir-empty-detail');
            const orig = detail.textContent;
            detail.textContent = 'Default folder: C:/Users/developer/very_long_unbroken_repository_directory_name_without_spaces_1234567890_abcdefghijklmnopqrstuvwxyz';
            const sw = detail.scrollWidth;
            const cw = detail.clientWidth;
            const card = document.querySelector('.agent-launcher-card');
            const cardSw = card.scrollWidth;
            const cardCw = card.clientWidth;
            detail.textContent = orig;
            return { sw, cw, cardSw, cardCw };
        }"""
    )
    assert overflow_check["sw"] <= overflow_check["cw"] + 1, (
        f"[{label}] long unbroken path overflowed .agent-dir-empty-detail ({overflow_check['sw']} > {overflow_check['cw']})"
    )
    assert overflow_check["cardSw"] <= overflow_check["cardCw"] + 1, (
        f"[{label}] long unbroken path overflowed .agent-launcher-card ({overflow_check['cardSw']} > {overflow_check['cardCw']})"
    )


def run_tests(screenshots_dir=None):
    if screenshots_dir is not None:
        screenshots_dir.mkdir(parents=True, exist_ok=True)

    proc, base_url = start_eval_server()
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(
                headless=True,
                args=["--no-sandbox", "--disable-gpu"],
            )
            try:
                # 1. 640x480 empty launcher
                ctx = browser.new_context(viewport={"width": 640, "height": 480})
                page = ctx.new_page()
                page._base_url = base_url
                open_agent_launcher(page, populated=False)
                assert_empty_detail_wrapping(page, "640x480_empty")
                assert_launcher_insets_and_scroll(page, "640x480_empty", expect_scroll=True, screenshots_dir=screenshots_dir)
                ctx.close()
                print("PASS: 640x480 empty launcher stays within insets, scrolls to actions, and wraps empty detail cleanly")

                # 2. 640x400 empty launcher
                ctx = browser.new_context(viewport={"width": 640, "height": 400})
                page = ctx.new_page()
                page._base_url = base_url
                open_agent_launcher(page, populated=False)
                assert_empty_detail_wrapping(page, "640x400_empty")
                assert_launcher_insets_and_scroll(page, "640x400_empty", expect_scroll=True, screenshots_dir=screenshots_dir)
                ctx.close()
                print("PASS: 640x400 empty launcher stays within insets and scrolls to actions")

                # 3. 800x600 populated launcher
                ctx = browser.new_context(viewport={"width": 800, "height": 600})
                page = ctx.new_page()
                page._base_url = base_url
                open_agent_launcher(page, populated=True)
                assert_launcher_insets_and_scroll(page, "800x600_populated", expect_scroll=True, screenshots_dir=screenshots_dir)
                ctx.close()
                print("PASS: 800x600 populated launcher stays within insets and scrolls to actions")

                # 4. 1280x900 desktop tall viewport (centered, no vertical scroll)
                ctx = browser.new_context(viewport={"width": 1280, "height": 900})
                page = ctx.new_page()
                page._base_url = base_url
                open_agent_launcher(page, populated=False)
                assert_launcher_insets_and_scroll(page, "1280x900_desktop", expect_scroll=False, screenshots_dir=screenshots_dir)
                ctx.close()
                print("PASS: 1280x900 desktop launcher remains vertically centered without scroll")
            finally:
                browser.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()


def main():
    parser = argparse.ArgumentParser(description="Agent launcher scroll and word-wrap Playwright tests")
    parser.add_argument("--screenshots-dir", type=pathlib.Path, default=None)
    args = parser.parse_args()
    run_tests(screenshots_dir=args.screenshots_dir)


if __name__ == "__main__":
    main()
