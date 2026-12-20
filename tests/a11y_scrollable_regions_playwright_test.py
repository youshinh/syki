#!/usr/bin/env python3
"""Playwright keyboard-scroll & accessibility tests for overlay scrollable regions.

Verifies WCAG 2.2 SC 2.1.1 (Keyboard) and SC 4.1.2 (Name, Role, Value) for:
  1. AI Activity Log modal (.ai-activity-modal-body)
  2. Agent Mermaid preview overlay (.agent-mermaid-body & .agent-mermaid-card-svg)
  3. Running Tasks panel (#tasks-panel-list) including 1s renderUI focus preservation

Run:
  python3 tests/a11y_scrollable_regions_playwright_test.py
"""
import json
import os
import subprocess
import sys
import time
from pathlib import Path

from playwright.sync_api import sync_playwright

REPO_ROOT = Path(__file__).resolve().parent.parent
CAPTURE_SCREENSHOTS = os.environ.get("SYKI_A11Y_SCREENSHOTS", "0") == "1"
SCREENSHOT_DIR = Path(os.environ.get("SYKI_A11Y_SCREENSHOT_DIR", "/tmp"))


def start_eval_server():
    script = (
        "import { startServer } from './tools/eval_server/server.mjs';"
        "const { server, port } = await startServer();"
        "console.log(JSON.stringify({ port }));"
        "process.on('SIGTERM', () => { server.close(); process.exit(0); });"
    )
    proc = subprocess.Popen(
        ["node", "--input-type=module", "-e", script],
        cwd=str(REPO_ROOT),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    line = proc.stdout.readline().strip()
    if not line:
        err = proc.stderr.read()
        proc.kill()
        raise RuntimeError(f"Failed to start eval_server: {err}")
    info = json.loads(line)
    return proc, info["port"]


def tab_until_selector(page, selector, max_tabs=40):
    for _ in range(max_tabs):
        page.keyboard.press("Tab")
        matched = page.evaluate(
            """(sel) => {
                const el = document.activeElement;
                return !!(el && el.matches && el.matches(sel));
            }""",
            selector,
        )
        if matched:
            return True
    active = page.evaluate(
        "() => document.activeElement ? (document.activeElement.tagName + '#' + document.activeElement.id + '.' + document.activeElement.className) : 'null'"
    )
    raise AssertionError(f"Could not Tab to {selector} within {max_tabs} presses (last activeElement: {active})")


def assert_region_semantics_and_focus_ring(page, selector, expected_label):
    info = page.evaluate(
        """(sel) => {
            const el = document.activeElement;
            if (!el || !el.matches(sel)) return { matched: false };
            const cs = getComputedStyle(el);
            return {
                matched: true,
                tabindex: el.getAttribute('tabindex'),
                role: el.getAttribute('role'),
                ariaLabel: el.getAttribute('aria-label'),
                dataAttr: el.getAttribute('data-a11y-scroll-region'),
                outlineStyle: cs.outlineStyle,
                outlineWidth: cs.outlineWidth,
                outlineOffset: cs.outlineOffset,
                scrollHeight: el.scrollHeight,
                clientHeight: el.clientHeight,
                scrollWidth: el.scrollWidth,
                clientWidth: el.clientWidth,
            };
        }""",
        selector,
    )
    assert info["matched"], f"Expected activeElement to match {selector}"
    assert info["tabindex"] == "0", f"{selector}: expected tabindex='0', got {info['tabindex']!r}"
    assert info["role"] == "region", f"{selector}: expected role='region', got {info['role']!r}"
    assert info["dataAttr"] == "1", f"{selector}: expected data-a11y-scroll-region='1', got {info['dataAttr']!r}"
    assert info["ariaLabel"] == expected_label, (
        f"{selector}: expected aria-label={expected_label!r}, got {info['ariaLabel']!r}"
    )
    assert info["outlineStyle"] == "solid", f"{selector}: expected solid focus ring, got {info['outlineStyle']!r}"
    assert info["outlineWidth"] == "2px", f"{selector}: expected 2px focus ring, got {info['outlineWidth']!r}"
    assert info["outlineOffset"] == "-2px", f"{selector}: expected -2px inset outline-offset, got {info['outlineOffset']!r}"
    return info


def wait_scroll_settled(page, selector, prop="scrollTop", timeout_ms=1000):
    deadline = time.time() + timeout_ms / 1000.0
    prev = page.evaluate(f"(sel) => document.querySelector(sel).{prop}", selector)
    stable = 0
    while time.time() < deadline:
        page.wait_for_timeout(50)
        cur = page.evaluate(f"(sel) => document.querySelector(sel).{prop}", selector)
        if cur == prev:
            stable += 1
            if stable >= 2:
                return cur
        else:
            stable = 0
            prev = cur
    return prev


def assert_vertical_keyboard_scroll(page, selector):
    before = page.evaluate("(sel) => document.querySelector(sel).scrollTop", selector)
    page.keyboard.press("ArrowDown")
    page.keyboard.press("ArrowDown")
    after_down = wait_scroll_settled(page, selector)
    assert after_down > before, f"{selector}: ArrowDown did not scroll (before={before}, after={after_down})"

    page.keyboard.press("PageDown")
    after_pgdn = wait_scroll_settled(page, selector)
    assert after_pgdn > after_down, f"{selector}: PageDown did not scroll further (before={after_down}, after={after_pgdn})"

    page.keyboard.press("ArrowUp")
    after_up = wait_scroll_settled(page, selector)
    assert after_up < after_pgdn, f"{selector}: ArrowUp did not scroll up (before={after_pgdn}, after={after_up})"

    page.keyboard.press("PageUp")
    after_pgup = wait_scroll_settled(page, selector)
    assert after_pgup < after_up, f"{selector}: PageUp did not scroll up (before={after_up}, after={after_pgup})"


def test_ai_activity_log_modal(page, lang, expected_label, take_shot=False):
    # Seed 30 log entries so .ai-activity-modal-body overflows vertically
    page.evaluate(
        """() => {
            const entries = [];
            for (let i = 1; i <= 30; i++) {
                entries.push({
                    ts: Date.now() - i * 60000,
                    kind: 'ask',
                    model: 'gpt-4o-mini',
                    security: 'Local',
                    ok: i % 5 !== 0,
                    detail: 'Log entry #' + i + ': keyboard scrollability verification payload with enough text to wrap across lines.'
                });
            }
            localStorage.setItem('syki_ai_activity_log_v1', JSON.stringify(entries));
        }"""
    )

    # Open AI popover from status bar and click the Activity & Errors button
    page.locator("#stat-ai").click()
    page.wait_for_selector("#btn-status-ai-history", state="visible", timeout=5000)
    page.locator("#btn-status-ai-history").click()
    page.wait_for_selector("#ai-activity-log-modal .ai-activity-modal-body", state="visible", timeout=5000)

    # Tab to .ai-activity-modal-body
    tab_until_selector(page, "#ai-activity-log-modal .ai-activity-modal-body", max_tabs=10)
    info = assert_region_semantics_and_focus_ring(page, "#ai-activity-log-modal .ai-activity-modal-body", expected_label)
    assert info["scrollHeight"] > info["clientHeight"], (
        f"Expected .ai-activity-modal-body to overflow (scrollHeight={info['scrollHeight']}, clientHeight={info['clientHeight']})"
    )
    if take_shot:
        page.screenshot(path=str(SCREENSHOT_DIR / "a11y_ai_activity_modal_focus.png"))

    assert_vertical_keyboard_scroll(page, "#ai-activity-log-modal .ai-activity-modal-body")

    # Close modal with Escape
    page.keyboard.press("Escape")
    page.wait_for_selector("#ai-activity-log-modal", state="detached", timeout=5000)
    print(f"PASS [{lang}]: AI Activity Log modal Tab focus, inset ring, ARIA region, and keyboard scroll")


def test_agent_mermaid_overlay(page, lang, expected_body_label, expected_card1_label, expected_card2_label, take_shot=False):
    # Provide a deterministic mermaid.render returning overflowing SVGs so we do not depend on CDN/external assets
    page.evaluate(
        """() => {
            window.mermaid = {
                initialize() {},
                async render(id, code) {
                    const isSecond = code.includes('DiagramTwo');
                    const h = isSecond ? 820 : 680;
                    const w = 1400;
                    return {
                        svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" style="min-width:${w}px;max-width:none;min-height:${h}px;display:block;background:#f8f9fa"><rect x="10" y="10" width="${w-20}" height="${h-20}" rx="8" fill="#ffffff" stroke="#556b2f" stroke-width="3"/><text x="40" y="60" font-size="24" fill="#222">${isSecond ? 'DiagramTwo' : 'DiagramOne'}</text><text x="40" y="${h-40}" font-size="24" fill="#222">Bottom of diagram</text></svg>`
                    };
                }
            };
        }"""
    )

    # Switch secondary pane to Agent view (TerminalPane.createController is wrapped via init script to supply 2 mermaid blocks)
    page.locator("#btn-agent-side").click()
    page.wait_for_selector("#secondary-agent-pane:not(.hidden)", timeout=5000)
    page.evaluate("() => { const b = document.getElementById('btn-pty-mermaid-preview'); if (b) b.classList.remove('hidden'); }")
    page.wait_for_selector("#btn-pty-mermaid-preview", state="visible", timeout=5000)
    page.locator("#btn-pty-mermaid-preview").click()

    page.wait_for_selector(".agent-mermaid-overlay .agent-mermaid-card-svg", state="visible", timeout=5000)

    # Verify initialFocus stays on insertBtn (first button in overlay header)
    initial_cls = page.evaluate("() => document.activeElement ? document.activeElement.className : ''")
    assert "agent-launcher-btn" in initial_cls, f"Expected initial focus on insertBtn, got {initial_cls!r}"

    # Tab to .agent-mermaid-body
    tab_until_selector(page, ".agent-mermaid-overlay .agent-mermaid-body", max_tabs=10)
    body_info = assert_region_semantics_and_focus_ring(page, ".agent-mermaid-overlay .agent-mermaid-body", expected_body_label)
    assert body_info["scrollHeight"] > body_info["clientHeight"], "Expected .agent-mermaid-body to overflow vertically"
    if take_shot:
        page.screenshot(path=str(SCREENSHOT_DIR / "a11y_agent_mermaid_overlay_focus.png"))
    assert_vertical_keyboard_scroll(page, ".agent-mermaid-overlay .agent-mermaid-body")

    # Tab to first .agent-mermaid-card-svg
    tab_until_selector(page, ".agent-mermaid-overlay .agent-mermaid-card:nth-of-type(1) .agent-mermaid-card-svg", max_tabs=10)
    card1_info = assert_region_semantics_and_focus_ring(
        page,
        ".agent-mermaid-overlay .agent-mermaid-card:nth-of-type(1) .agent-mermaid-card-svg",
        expected_card1_label,
    )
    if card1_info["scrollWidth"] > card1_info["clientWidth"]:
        card1_sel = ".agent-mermaid-overlay .agent-mermaid-card:nth-of-type(1) .agent-mermaid-card-svg"
        before_x = page.evaluate("(sel) => document.querySelector(sel).scrollLeft", card1_sel)
        page.keyboard.press("ArrowRight")
        page.keyboard.press("ArrowRight")
        after_x = wait_scroll_settled(page, card1_sel, prop="scrollLeft")
        assert after_x > before_x, f"Expected ArrowRight to scroll card #1 horizontally (before={before_x}, after={after_x})"

    # Tab to second .agent-mermaid-card-svg
    tab_until_selector(page, ".agent-mermaid-overlay .agent-mermaid-card:nth-of-type(2) .agent-mermaid-card-svg", max_tabs=10)
    assert_region_semantics_and_focus_ring(
        page,
        ".agent-mermaid-overlay .agent-mermaid-card:nth-of-type(2) .agent-mermaid-card-svg",
        expected_card2_label,
    )

    page.keyboard.press("Escape")
    page.wait_for_selector(".agent-mermaid-overlay", state="detached", timeout=5000)
    print(f"PASS [{lang}]: Agent Mermaid overlay Tab focus, inset ring, numbered ARIA regions, and keyboard scroll")


def test_running_tasks_panel(page, lang, expected_label, take_shot=False):
    # Populate 1 running task + 5 completed/failed history cards with long error details (no action buttons)
    page.evaluate(
        """() => {
            window.TaskManager.clearHistory();
            window.TaskManager.addTask({
                id: 'pw-active-1',
                type: 'llm',
                agent: 'LLM',
                instruction: 'Active background synthesis task for focus preservation check',
                onCancel: () => {}
            });
            for (let i = 1; i <= 5; i++) {
                const tid = 'pw-hist-' + i;
                window.TaskManager.addTask({
                    id: tid,
                    type: 'command',
                    agent: 'CLI',
                    instruction: 'Completed history task #' + i
                });
                window.TaskManager.updateTask(tid, {
                    status: 'failed',
                    error: 'Detailed diagnostic output #' + i + ': ' + 'line '.repeat(35)
                });
            }
            window.TaskManager.showPanel();
        }"""
    )

    page.wait_for_selector("#running-tasks-panel:not(.hidden)", timeout=5000)

    # Tab to #tasks-panel-list
    tab_until_selector(page, "#tasks-panel-list", max_tabs=15)
    info = assert_region_semantics_and_focus_ring(page, "#tasks-panel-list", expected_label)
    assert info["scrollHeight"] > info["clientHeight"], (
        f"Expected #tasks-panel-list to overflow (scrollHeight={info['scrollHeight']}, clientHeight={info['clientHeight']})"
    )
    if take_shot:
        page.screenshot(path=str(SCREENSHOT_DIR / "a11y_running_tasks_panel_focus.png"))

    assert_vertical_keyboard_scroll(page, "#tasks-panel-list")

    # Simulate 1-second background renderUI() refresh and confirm focus remains on #tasks-panel-list
    page.evaluate("() => window.TaskManager.renderUI()")
    active_id = page.evaluate("() => document.activeElement ? document.activeElement.id : null")
    assert active_id == "tasks-panel-list", (
        f"Expected 1s renderUI() to preserve focus on #tasks-panel-list, got {active_id!r}"
    )

    # Close panel with Escape and clean up
    page.keyboard.press("Escape")
    page.evaluate(
        """() => {
            window.TaskManager.cancelTask('pw-active-1');
            window.TaskManager.clearHistory();
        }"""
    )
    print(f"PASS [{lang}]: Running Tasks panel Tab focus, inset ring, ARIA region, keyboard scroll, and 1s focus preservation")


def main():
    proc, port = start_eval_server()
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
                cases = [
                    (
                        "en",
                        "AI activity log entries",
                        "Mermaid diagram preview",
                        "Mermaid diagram #1",
                        "Mermaid diagram #2",
                        "Running tasks and recent history",
                    ),
                    (
                        "ja",
                        "AI処理履歴一覧",
                        "Mermaid図プレビュー",
                        "Mermaid図 #1",
                        "Mermaid図 #2",
                        "実行中タスクと履歴一覧",
                    ),
                ]
                for idx, (lang, ai_lbl, mmd_body_lbl, mmd_c1_lbl, mmd_c2_lbl, tasks_lbl) in enumerate(cases):
                    context = browser.new_context(viewport={"width": 1280, "height": 800})
                    context.add_init_script(
                        """
                        (() => {
                            let _tp;
                            Object.defineProperty(window, 'TerminalPane', {
                                configurable: true,
                                enumerable: true,
                                get() { return _tp; },
                                set(val) {
                                    if (val && typeof val.createController === 'function' && !val.__pwWrapped) {
                                        const origCreate = val.createController.bind(val);
                                        val.createController = function (...args) {
                                            const ctrl = origCreate(...args);
                                            if (ctrl) {
                                                const blocks = ['graph TD\\n  DiagramOne --> B', 'graph TD\\n  DiagramTwo --> C'];
                                                ctrl.getLatestMermaids = () => blocks;
                                                ctrl.getLatestMermaid = () => blocks[blocks.length - 1];
                                            }
                                            return ctrl;
                                        };
                                        val.__pwWrapped = true;
                                    }
                                    _tp = val;
                                }
                            });
                        })();
                        """
                    )
                    page = context.new_page()
                    page.goto(f"http://127.0.0.1:{port}/?lang={lang}", wait_until="domcontentloaded")
                    page.wait_for_function("() => window.A11y && typeof window.A11y.makeScrollableRegion === 'function'", timeout=10000)
                    page.wait_for_function("() => window.TaskManager && typeof window.TaskManager.showPanel === 'function'", timeout=10000)
                    # Wait for locale dictionary to be ready
                    page.wait_for_function(
                        "(l) => window.I18N && window.I18N[l] && window.I18N[l].runningTasksListLabel",
                        arg=lang,
                        timeout=10000,
                    )
                    take_shot = CAPTURE_SCREENSHOTS and idx == 0

                    test_ai_activity_log_modal(page, lang, ai_lbl, take_shot=take_shot)
                    test_running_tasks_panel(page, lang, tasks_lbl, take_shot=take_shot)
                    test_agent_mermaid_overlay(
                        page,
                        lang,
                        mmd_body_lbl,
                        mmd_c1_lbl,
                        mmd_c2_lbl,
                        take_shot=take_shot,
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
    print("ALL PLAYWRIGHT SCROLLABLE REGION TESTS PASSED!")


if __name__ == "__main__":
    main()
