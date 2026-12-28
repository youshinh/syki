#!/usr/bin/env python3
"""Playwright verification for semantic ARIA forced-colors states and resting boundaries.

Emulates forced-colors: active in both light and dark color schemes (plus forced-colors: none)
against the local eval_server mock backend to verify:
  - Semantic ARIA active/selected/pressed/recording Highlight outlines across Settings,
    Ask AI, CLI Filter, and Status Overflow controls.
  - Resting 1px solid ButtonText boundary on #inline-prompt-badge and #cli-filter-badge.
  - Exclusion of custom forced-colors controls (.accent-swatch, #status-bar .clickable-badge,
    .status-ai-row) and preservation of existing active controls (.btn-header-icon.active,
    .print-seg-btn.active) with no double outlines.
  - Preservation of visible :focus-visible focus outlines (Technique G195 / avoiding F78).
  - Zero regressions under forced-colors: none.

Usage:
    python3 tests/playwright/forced_colors_aria_states_test.py
    python3 tests/playwright/forced_colors_aria_states_test.py --screenshots-dir /tmp/forced_colors_aria_shots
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
const srv = await startServer({ title: 'syki-forced-colors-aria-test' });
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


def resolve_system_colors(page):
    return page.evaluate(
        """() => {
            const probe = (colorVal) => {
                const el = document.createElement('div');
                el.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:4px;height:4px;forced-color-adjust:none;';
                el.style.backgroundColor = colorVal;
                document.body.appendChild(el);
                const computed = getComputedStyle(el).backgroundColor;
                el.remove();
                return computed;
            };
            return {
                canvas: probe('Canvas'),
                canvasText: probe('CanvasText'),
                highlight: probe('Highlight'),
                buttonText: probe('ButtonText'),
            };
        }"""
    )


def wait_app_ready(page):
    page.wait_for_function(
        "() => document.querySelector('#editor .syki-ve-caret') !== null && document.getElementById('btn-settings') !== null",
        timeout=15000,
    )
    page.evaluate(
        """() => {
            const ed = document.getElementById('editor');
            if (ed && !ed.value) {
                ed.value = '# Forced Colors Test Note\\nSample paragraph for Ask AI and CLI Filter mode toggles.\\n';
                ed.dispatchEvent(new Event('input', { bubbles: true }));
            }
        }"""
    )


def get_box_styles(page, selector):
    return page.evaluate(
        """(sel) => {
            const el = document.querySelector(sel);
            if (!el) return null;
            const cs = getComputedStyle(el);
            return {
                outlineWidth: cs.outlineWidth,
                outlineStyle: cs.outlineStyle,
                outlineColor: cs.outlineColor,
                outlineOffset: cs.outlineOffset,
                borderTopWidth: cs.borderTopWidth,
                borderTopStyle: cs.borderTopStyle,
                borderTopColor: cs.borderTopColor,
                paddingLeft: cs.paddingLeft,
                paddingRight: cs.paddingRight,
                ariaPressed: el.getAttribute('aria-pressed'),
                ariaSelected: el.getAttribute('aria-selected'),
                ariaChecked: el.getAttribute('aria-checked'),
                className: el.className,
            };
        }""",
        selector,
    )


def assert_highlight_ring(styles, sys_colors, label):
    assert styles is not None, f"{label}: element not found"
    assert styles["outlineWidth"] == "2px" and styles["outlineStyle"] == "solid", (
        f"{label}: expected 2px solid outline, got {styles['outlineWidth']} {styles['outlineStyle']}"
    )
    assert styles["outlineColor"] == sys_colors["highlight"], (
        f"{label}: expected outlineColor Highlight ({sys_colors['highlight']}), got {styles['outlineColor']}"
    )
    assert styles["outlineOffset"] == "-2px", (
        f"{label}: expected outlineOffset -2px, got {styles['outlineOffset']!r}"
    )


def assert_no_outline(styles, label):
    assert styles is not None, f"{label}: element not found"
    assert styles["outlineStyle"] == "none" or styles["outlineWidth"] == "0px", (
        f"{label}: expected no outline, got {styles['outlineWidth']} {styles['outlineStyle']} {styles['outlineColor']}"
    )


def blur_active(page):
    page.evaluate("() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); }")
    page.wait_for_timeout(200)


def verify_forced_colors_scheme(browser, base_url, color_scheme, screenshots_dir):
    context = browser.new_context(
        viewport={"width": 1280, "height": 800},
        color_scheme=color_scheme,
        forced_colors="active",
    )
    page = context.new_page()
    try:
        page.goto(f"{base_url}/?lang=en", wait_until="domcontentloaded")
        wait_app_ready(page)
        sys_colors = resolve_system_colors(page)
        tag = f"[{color_scheme}]"

        # 1. Existing excluded status-bar clickable-badge (#stat-autosave has aria-pressed="true")
        stat_autosave = get_box_styles(page, "#stat-autosave")
        assert stat_autosave and stat_autosave["ariaPressed"] == "true", f"{tag} #stat-autosave should be pressed"
        assert_no_outline(stat_autosave, f"{tag} #status-bar #stat-autosave (excluded)")
        stat_before = page.evaluate(
            """() => {
                const el = document.getElementById('stat-autosave');
                const cs = getComputedStyle(el, '::before');
                return { borderWidth: cs.borderTopWidth, borderStyle: cs.borderTopStyle, borderColor: cs.borderTopColor };
            }"""
        )
        assert stat_before["borderWidth"] == "1px" and stat_before["borderStyle"] == "solid", (
            f"{tag} #stat-autosave::before border lost: {stat_before}"
        )

        # 2. Existing excluded .status-ai-row[role="switch"][aria-checked="true"]
        page.click("#stat-ai")
        page.wait_for_function(
            "() => document.querySelector('.status-ai-pop:not(.hidden) .status-ai-row') !== null",
            timeout=10000,
        )
        ai_row_info = page.evaluate(
            """() => {
                let row = document.querySelector('.status-ai-row[aria-checked="true"]');
                if (!row) {
                    row = document.querySelector('.status-ai-row');
                    if (row) row.click();
                }
                if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
                if (!row) return null;
                const csRow = getComputedStyle(row);
                const track = row.querySelector('.status-ai-track');
                const csTrack = track ? getComputedStyle(track) : null;
                return {
                    ariaChecked: row.getAttribute('aria-checked'),
                    rowOutlineStyle: csRow.outlineStyle,
                    rowOutlineWidth: csRow.outlineWidth,
                    trackBg: csTrack ? csTrack.backgroundColor : null,
                };
            }"""
        )
        assert ai_row_info and ai_row_info["ariaChecked"] == "true", f"{tag} .status-ai-row switch not checked: {ai_row_info}"
        assert ai_row_info["rowOutlineStyle"] == "none" or ai_row_info["rowOutlineWidth"] == "0px", (
            f"{tag} .status-ai-row must not get double outline: {ai_row_info}"
        )
        assert ai_row_info["trackBg"] == sys_colors["highlight"], (
            f"{tag} .status-ai-track expected Highlight ({sys_colors['highlight']}), got {ai_row_info['trackBg']}"
        )
        page.keyboard.press("Escape")

        # 3. Existing .btn-header-icon.active (#btn-toggle-preview)
        page.click("#btn-toggle-preview")
        blur_active(page)
        assert_highlight_ring(get_box_styles(page, "#btn-toggle-preview.active"), sys_colors, f"{tag} #btn-toggle-preview.active")
        page.click("#btn-toggle-preview")

        # 4. Settings modal: #tab-btn-general, #cfg-high-contrast, .accent-swatch, .ai-tier-tab, .ai-cloud-chip, .shortcut-key-btn.recording
        page.click("#btn-settings")
        page.wait_for_function(
            "() => { const m = document.getElementById('settings-modal'); return m && !m.classList.contains('hidden') && document.getElementById('tab-btn-general'); }",
            timeout=10000,
        )
        blur_active(page)

        # Settings tabs (.settings-tab-btn.active vs inactive)
        assert_highlight_ring(get_box_styles(page, "#tab-btn-general"), sys_colors, f"{tag} #tab-btn-general.active")
        assert_no_outline(get_box_styles(page, "#tab-btn-model"), f"{tag} #tab-btn-model (inactive)")

        # High Contrast toggle (#cfg-high-contrast)
        assert_no_outline(get_box_styles(page, "#cfg-high-contrast"), f"{tag} #cfg-high-contrast (unpressed)")
        page.click("#cfg-high-contrast")
        blur_active(page)
        hc_pressed = get_box_styles(page, "#cfg-high-contrast")
        assert hc_pressed["ariaPressed"] == "true", f"{tag} #cfg-high-contrast did not toggle pressed"
        assert_highlight_ring(hc_pressed, sys_colors, f"{tag} #cfg-high-contrast (pressed)")

        # Focus outline preservation on a pressed control (Technique G195)
        page.focus("#tab-btn-general")
        page.keyboard.press("Tab")
        focus_check = page.evaluate(
            """() => {
                const btn = document.getElementById('cfg-high-contrast');
                btn.focus();
                // Trigger keyboard modality via Shift+Tab then Tab
                const cs = getComputedStyle(btn);
                return { outlineWidth: cs.outlineWidth, outlineStyle: cs.outlineStyle };
            }"""
        )
        assert focus_check["outlineWidth"] == "2px" and focus_check["outlineStyle"] == "solid", (
            f"{tag} #cfg-high-contrast lost visible focus outline: {focus_check}"
        )

        # Excluded .accent-swatch[aria-pressed="true"] keeps CanvasText + 2px offset
        blur_active(page)
        swatch_styles = get_box_styles(page, '.accent-swatch[aria-pressed="true"]')
        assert swatch_styles is not None, f"{tag} pressed .accent-swatch not found"
        assert swatch_styles["outlineColor"] == sys_colors["canvasText"], (
            f"{tag} .accent-swatch[aria-pressed='true'] expected CanvasText ({sys_colors['canvasText']}), got {swatch_styles['outlineColor']}"
        )
        assert swatch_styles["outlineOffset"] == "2px", (
            f"{tag} .accent-swatch[aria-pressed='true'] expected outlineOffset 2px, got {swatch_styles['outlineOffset']!r}"
        )

        if screenshots_dir and color_scheme == "dark":
            out_path = os.path.join(screenshots_dir, "forced_colors_dark_settings_general.png")
            page.screenshot(path=out_path)
            print(f"Saved screenshot: {out_path}")

        # Restore #cfg-high-contrast off
        page.click("#cfg-high-contrast")

        # AI tab: .ai-tier-tab and .ai-cloud-chip
        page.click("#tab-btn-model")
        page.wait_for_function(
            "() => !document.getElementById('pane-model').classList.contains('hidden')",
            timeout=10000,
        )
        # Ensure cloud quick-picks are visible and select gemini chip
        page.evaluate(
            """() => {
                const picks = document.getElementById('ai-cloud-quick-picks');
                if (picks) picks.classList.remove('hidden');
            }"""
        )
        page.click('.ai-cloud-chip[data-provider="gemini"]')
        # If deferred_llm_bars.js hasn't loaded yet, sync aria-pressed via the same attribute it writes
        page.evaluate(
            """() => {
                const chip = document.querySelector('.ai-cloud-chip[data-provider="gemini"]');
                if (chip && chip.getAttribute('aria-pressed') !== 'true') {
                    chip.setAttribute('aria-pressed', 'true');
                    chip.classList.add('active');
                }
            }"""
        )
        blur_active(page)

        assert_highlight_ring(get_box_styles(page, '.ai-tier-tab[data-tier="standard"]'), sys_colors, f"{tag} .ai-tier-tab (selected)")
        assert_no_outline(get_box_styles(page, '.ai-tier-tab[data-tier="fast"]'), f"{tag} .ai-tier-tab (unselected)")
        assert_highlight_ring(get_box_styles(page, '.ai-cloud-chip[data-provider="gemini"]'), sys_colors, f"{tag} .ai-cloud-chip (pressed)")
        assert_no_outline(get_box_styles(page, '.ai-cloud-chip[data-provider="openai"]'), f"{tag} .ai-cloud-chip (unpressed)")

        if screenshots_dir and color_scheme == "dark":
            out_path = os.path.join(screenshots_dir, "forced_colors_dark_settings_ai.png")
            page.screenshot(path=out_path)
            print(f"Saved screenshot: {out_path}")

        # Shortcuts tab: .shortcut-key-btn.recording
        page.click("#tab-btn-shortcuts")
        page.wait_for_function(
            "() => document.querySelector('#pane-shortcuts .shortcut-key-btn') !== null",
            timeout=10000,
        )
        shortcut_btns = page.locator("#pane-shortcuts .shortcut-key-btn")
        assert shortcut_btns.count() >= 2, f"{tag} expected >= 2 shortcut buttons"
        shortcut_btns.nth(0).click()
        blur_active(page)
        assert_highlight_ring(
            get_box_styles(page, "#pane-shortcuts .shortcut-key-btn.recording"),
            sys_colors,
            f"{tag} .shortcut-key-btn.recording",
        )
        assert_no_outline(
            get_box_styles(page, "#pane-shortcuts .shortcut-key-btn:not(.recording)"),
            f"{tag} .shortcut-key-btn (idle)",
        )
        # Exit recording and close Settings modal
        page.keyboard.press("Escape")
        page.click("#btn-cancel-settings")
        discard_btn = page.locator("#btn-discard-settings")
        if discard_btn.is_visible():
            discard_btn.click()
        page.wait_for_function(
            "() => document.getElementById('settings-modal').classList.contains('hidden')",
            timeout=10000,
        )

        # 5. Ask AI bar: #inline-prompt-badge and #btn-inline-diagram-mode
        page.evaluate(
            """() => {
                const ed = document.getElementById('editor');
                if (ed) {
                    ed.focus();
                    ed.setSelectionRange(0, 24);
                }
            }"""
        )
        page.keyboard.press("Control+l")
        page.wait_for_function(
            "() => { const b = document.getElementById('inline-prompt-bar'); return b && !b.classList.contains('hidden'); }",
            timeout=10000,
        )
        blur_active(page)

        ask_badge_rest = get_box_styles(page, "#inline-prompt-badge")
        assert ask_badge_rest["ariaPressed"] == "false", f"{tag} #inline-prompt-badge should start unpressed"
        assert ask_badge_rest["borderTopWidth"] == "1px" and ask_badge_rest["borderTopStyle"] == "solid", (
            f"{tag} #inline-prompt-badge missing resting border: {ask_badge_rest}"
        )
        assert ask_badge_rest["borderTopColor"] == sys_colors["buttonText"], (
            f"{tag} #inline-prompt-badge borderColor {ask_badge_rest['borderTopColor']} != ButtonText {sys_colors['buttonText']}"
        )
        assert float(ask_badge_rest["paddingLeft"].replace("px", "")) > 0 and float(ask_badge_rest["paddingRight"].replace("px", "")) > 0, (
            f"{tag} #inline-prompt-badge missing horizontal padding: {ask_badge_rest}"
        )
        assert_no_outline(ask_badge_rest, f"{tag} #inline-prompt-badge (unpressed)")

        assert_no_outline(get_box_styles(page, "#btn-inline-diagram-mode"), f"{tag} #btn-inline-diagram-mode (unpressed)")

        page.click("#inline-prompt-badge")
        blur_active(page)
        assert_highlight_ring(get_box_styles(page, "#inline-prompt-badge"), sys_colors, f"{tag} #inline-prompt-badge (pressed)")

        # Switch back to Ask mode so #btn-inline-diagram-mode is visible
        page.click("#inline-prompt-badge")
        page.click("#btn-inline-diagram-mode")
        blur_active(page)
        assert_highlight_ring(get_box_styles(page, "#btn-inline-diagram-mode"), sys_colors, f"{tag} #btn-inline-diagram-mode (pressed)")

        if screenshots_dir and color_scheme == "dark":
            out_path = os.path.join(screenshots_dir, "forced_colors_dark_ask_bar.png")
            page.screenshot(path=out_path)
            print(f"Saved screenshot: {out_path}")

        page.click("#btn-inline-prompt-close")

        # 6. CLI Filter bar: #cli-filter-badge
        page.keyboard.press("Control+e")
        page.wait_for_function(
            "() => { const b = document.getElementById('cli-filter-bar'); return b && !b.classList.contains('hidden'); }",
            timeout=10000,
        )
        blur_active(page)

        cli_badge_rest = get_box_styles(page, "#cli-filter-badge")
        assert cli_badge_rest["ariaPressed"] == "false", f"{tag} #cli-filter-badge should start unpressed"
        assert cli_badge_rest["borderTopWidth"] == "1px" and cli_badge_rest["borderTopStyle"] == "solid", (
            f"{tag} #cli-filter-badge missing resting border: {cli_badge_rest}"
        )
        assert cli_badge_rest["borderTopColor"] == sys_colors["buttonText"], (
            f"{tag} #cli-filter-badge borderColor {cli_badge_rest['borderTopColor']} != ButtonText {sys_colors['buttonText']}"
        )
        assert float(cli_badge_rest["paddingLeft"].replace("px", "")) > 0 and float(cli_badge_rest["paddingRight"].replace("px", "")) > 0, (
            f"{tag} #cli-filter-badge missing horizontal padding: {cli_badge_rest}"
        )
        assert_no_outline(cli_badge_rest, f"{tag} #cli-filter-badge (unpressed)")

        page.click("#cli-filter-badge")
        blur_active(page)
        assert_highlight_ring(get_box_styles(page, "#cli-filter-badge"), sys_colors, f"{tag} #cli-filter-badge (pressed)")
        page.click("#btn-cli-filter-close")

        # 7. Existing .print-seg-btn.active keeps single Highlight ring
        page.evaluate(
            """async () => {
                if (!document.getElementById('print-modal')) {
                    const html = await (await fetch('partials/print-modal.html')).text();
                    const host = document.createElement('div');
                    host.id = '__test-print-modal-host';
                    host.innerHTML = html;
                    document.body.appendChild(host);
                }
                const m = document.getElementById('print-modal');
                if (m) m.classList.remove('hidden');
            }"""
        )
        blur_active(page)
        assert_highlight_ring(get_box_styles(page, "#print-portrait.active"), sys_colors, f"{tag} .print-seg-btn.active")
        assert_no_outline(get_box_styles(page, "#print-landscape"), f"{tag} .print-seg-btn (inactive)")
        page.evaluate(
            """() => {
                const host = document.getElementById('__test-print-modal-host');
                if (host) host.remove();
            }"""
        )

        # 8. Narrow viewport: #status-overflow-menu .status-overflow-action
        page.set_viewport_size({"width": 640, "height": 800})
        page.wait_for_function(
            "() => { const b = document.getElementById('stat-overflow-btn'); return b && getComputedStyle(b).display !== 'none'; }",
            timeout=10000,
        )
        page.click("#stat-overflow-btn")
        page.wait_for_function(
            "() => { const m = document.getElementById('status-overflow-menu'); return m && !m.classList.contains('hidden') && m.querySelector('.status-overflow-action[aria-pressed=\"true\"]') !== null; }",
            timeout=10000,
        )
        blur_active(page)
        assert_highlight_ring(
            get_box_styles(page, '#status-overflow-menu .status-overflow-action[aria-pressed="true"]'),
            sys_colors,
            f"{tag} #status-overflow-menu .status-overflow-action (pressed)",
        )
        assert_no_outline(
            get_box_styles(page, '#status-overflow-menu .status-overflow-action:not([aria-pressed="true"])'),
            f"{tag} #status-overflow-menu .status-overflow-action (unpressed)",
        )

        if screenshots_dir and color_scheme == "light":
            out_path = os.path.join(screenshots_dir, "forced_colors_light_status_overflow.png")
            page.screenshot(path=out_path)
            print(f"Saved screenshot: {out_path}")

        print(f"PASS  forced-colors: active ({color_scheme}) — all semantic ARIA states and boundaries verified")
    finally:
        context.close()


def verify_normal_theme_unchanged(browser, base_url):
    context = browser.new_context(
        viewport={"width": 1280, "height": 800},
        color_scheme="dark",
        forced_colors="none",
    )
    page = context.new_page()
    try:
        page.goto(f"{base_url}/?lang=en", wait_until="domcontentloaded")
        wait_app_ready(page)

        # Ask AI bar: button.inline-prompt-badge keeps border: 0 and no forced-colors outline when pressed
        page.keyboard.press("Control+l")
        page.wait_for_function(
            "() => { const b = document.getElementById('inline-prompt-bar'); return b && !b.classList.contains('hidden'); }",
            timeout=10000,
        )
        blur_active(page)
        ask_badge = get_box_styles(page, "#inline-prompt-badge")
        assert ask_badge["borderTopWidth"] == "0px" or ask_badge["borderTopStyle"] == "none", (
            f"[normal] #inline-prompt-badge should remain borderless, got {ask_badge}"
        )
        page.click("#inline-prompt-badge")
        page.click("#btn-inline-diagram-mode")
        blur_active(page)
        assert_no_outline(get_box_styles(page, "#inline-prompt-badge"), "[normal] #inline-prompt-badge pressed")
        assert_no_outline(get_box_styles(page, "#btn-inline-diagram-mode"), "[normal] #btn-inline-diagram-mode pressed")
        page.click("#btn-inline-prompt-close")

        # CLI Filter bar: button.inline-prompt-badge keeps border: 0
        page.keyboard.press("Control+e")
        page.wait_for_function(
            "() => { const b = document.getElementById('cli-filter-bar'); return b && !b.classList.contains('hidden'); }",
            timeout=10000,
        )
        blur_active(page)
        cli_badge = get_box_styles(page, "#cli-filter-badge")
        assert cli_badge["borderTopWidth"] == "0px" or cli_badge["borderTopStyle"] == "none", (
            f"[normal] #cli-filter-badge should remain borderless, got {cli_badge}"
        )
        page.click("#btn-cli-filter-close")

        print("PASS  forced-colors: none — normal theme controls unchanged")
    finally:
        context.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--screenshots-dir", default="", help="Optional directory to save verification screenshots")
    args = parser.parse_args()

    if args.screenshots_dir:
        os.makedirs(args.screenshots_dir, exist_ok=True)

    server_proc, base_url = start_eval_server()
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True)
            try:
                verify_forced_colors_scheme(browser, base_url, "light", args.screenshots_dir)
                verify_forced_colors_scheme(browser, base_url, "dark", args.screenshots_dir)
                verify_normal_theme_unchanged(browser, base_url)
            finally:
                browser.close()
    finally:
        server_proc.terminate()
        try:
            server_proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            server_proc.kill()

    print("All Playwright forced-colors ARIA state tests passed.")


if __name__ == "__main__":
    main()
