#!/usr/bin/env python3
"""Playwright verification for important editor failure toasts.

Verifies against the local eval_server mock backend:
1. In Zen mode, pressing Ctrl+/ after an unclosed `<!--` displays #floating-toast
   as visible with `floating-toast-important` styling and sets `data-important`
   on #stat-message.
2. On desktop, pressing Ctrl+S while the Ctrl+/ refusal toast is active does not
   overwrite or dismiss the floating refusal message.

Usage:
    python3 tests/playwright/editor_failure_toasts_important_test.py
    python3 tests/playwright/editor_failure_toasts_important_test.py --screenshots-dir /tmp/editor_failure_toasts_shots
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
const srv = await startServer({ title: 'syki-editor-failure-toasts-test' });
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


def wait_editor_ready(page):
    page.wait_for_function(
        "() => document.querySelector('#editor .syki-ve-caret') !== null",
        timeout=15000,
    )


def prepare_unclosed_comment_note(page):
    note = "<!-- unclosed comment\nsecond line to toggle\n"
    line2_start = note.index("second")
    page.evaluate(
        """([text, pos]) => {
            const ed = document.getElementById('editor');
            if (!ed) throw new Error('#editor not found');
            ed.value = text;
            ed.dispatchEvent(new Event('input', { bubbles: true }));
            ed.focus();
            ed.setSelectionRange(pos, pos);
        }""",
        [note, line2_start],
    )


def get_toast_state(page):
    return page.evaluate(
        """() => {
            const ft = document.getElementById('floating-toast');
            const sm = document.getElementById('stat-message');
            const ftRect = ft ? ft.getBoundingClientRect() : null;
            const ftStyle = ft ? getComputedStyle(ft) : null;
            return {
                zenMode: document.body.classList.contains('zen-mode'),
                floatingHidden: ft ? ft.classList.contains('hidden') : true,
                floatingImportant: ft ? ft.classList.contains('floating-toast-important') : false,
                floatingText: ft ? ft.textContent.trim() : '',
                floatingOpacity: ftStyle ? parseFloat(ftStyle.opacity) : 0,
                floatingRect: ftRect
                    ? { width: ftRect.width, height: ftRect.height, top: ftRect.top, bottom: ftRect.bottom, left: ftRect.left, right: ftRect.right }
                    : null,
                statHasImportant: sm ? sm.hasAttribute('data-important') : false,
                statText: sm ? sm.textContent.trim() : '',
            };
        }"""
    )


def assert_refusal_toast_visible(state, label):
    assert not state["floatingHidden"], f"[{label}] #floating-toast must not have .hidden: {state}"
    assert state["floatingImportant"], f"[{label}] #floating-toast must have .floating-toast-important: {state}"
    assert state["floatingOpacity"] > 0.9, f"[{label}] #floating-toast must be opaque: {state}"
    assert state["floatingRect"] and state["floatingRect"]["width"] > 40 and state["floatingRect"]["height"] > 16, (
        f"[{label}] #floating-toast must have a visible bounding box: {state}"
    )
    assert "<!--" in state["floatingText"], f"[{label}] expected unclosed <!-- refusal text, got: {state['floatingText']!r}"
    assert state["statHasImportant"], f"[{label}] #stat-message must have data-important: {state}"


def run_tests(screenshots_dir=None):
    if screenshots_dir:
        os.makedirs(screenshots_dir, exist_ok=True)

    proc, base_url = start_eval_server()
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(
                headless=True,
                args=["--no-sandbox", "--disable-gpu"],
            )
            try:
                # 1. Zen mode: Ctrl+/ after unclosed <!-- must float with important styling
                context = browser.new_context(viewport={"width": 1280, "height": 800})
                page = context.new_page()
                page.goto(base_url, wait_until="domcontentloaded")
                wait_editor_ready(page)

                page.evaluate("() => document.body.classList.add('zen-mode')")
                prepare_unclosed_comment_note(page)
                page.keyboard.press("Control+Slash")
                page.wait_for_function(
                    """() => {
                        const ft = document.getElementById('floating-toast');
                        return ft && !ft.classList.contains('hidden') && ft.textContent.includes('<!--');
                    }""",
                    timeout=5000,
                )
                zen_state = get_toast_state(page)
                assert zen_state["zenMode"] is True, f"Expected Zen mode active: {zen_state}"
                assert_refusal_toast_visible(zen_state, "zen-mode-ctrl-slash")
                if screenshots_dir:
                    page.screenshot(path=os.path.join(screenshots_dir, "zen_ctrl_slash_refusal.png"))
                context.close()

                # 2. Desktop: Ctrl+S while refusal toast is active must not overwrite floating refusal message
                context = browser.new_context(viewport={"width": 1280, "height": 800})
                page = context.new_page()
                page.goto(base_url, wait_until="domcontentloaded")
                wait_editor_ready(page)

                prepare_unclosed_comment_note(page)
                page.keyboard.press("Control+Slash")
                page.wait_for_function(
                    """() => {
                        const ft = document.getElementById('floating-toast');
                        return ft && !ft.classList.contains('hidden') && ft.textContent.includes('<!--');
                    }""",
                    timeout=5000,
                )
                before_save = get_toast_state(page)
                assert before_save["zenMode"] is False, f"Expected desktop mode: {before_save}"
                assert_refusal_toast_visible(before_save, "desktop-ctrl-slash-before-save")

                # Trigger routine Ctrl+S while the refusal toast is active
                page.keyboard.press("Control+s")
                page.wait_for_timeout(350)

                after_save = get_toast_state(page)
                assert not after_save["floatingHidden"], f"[desktop-after-save] #floating-toast must stay visible: {after_save}"
                assert after_save["floatingImportant"], f"[desktop-after-save] #floating-toast must keep important styling: {after_save}"
                assert after_save["floatingText"] == before_save["floatingText"], (
                    f"[desktop-after-save] Ctrl+S overwrote refusal toast: "
                    f"before={before_save['floatingText']!r}, after={after_save['floatingText']!r}"
                )
                if screenshots_dir:
                    page.screenshot(path=os.path.join(screenshots_dir, "desktop_ctrl_slash_after_ctrl_s.png"))
                context.close()
            finally:
                browser.close()
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()

    print("PASS: editor_failure_toasts_important_test (Zen mode visibility + desktop Ctrl+S overwrite protection)")


def main():
    parser = argparse.ArgumentParser(description="Playwright test for important editor failure toasts")
    parser.add_argument("--screenshots-dir", default=None, help="Optional directory to save verification screenshots")
    args = parser.parse_args()
    run_tests(screenshots_dir=args.screenshots_dir)


if __name__ == "__main__":
    main()
