#!/usr/bin/env python3
"""Playwright verification for VirtualEditor caret and selection in Forced Colors Mode.

Emulates forced-colors: active in both light and dark color schemes (plus forced-colors: none)
for both #editor and #editor-secondary in split view against the local eval_server mock backend.

Usage:
    python3 tests/playwright/forced_colors_editor_test.py
    python3 tests/playwright/forced_colors_editor_test.py --screenshots-dir /tmp/forced_colors_shots
"""

import argparse
import os
import pathlib
import subprocess
import sys
import time
from playwright.sync_api import sync_playwright

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]

LEFT_NOTE = (
    "# Primary Editor Note\n"
    "Selecting text in Forced Colors Mode must keep every character legible.\n"
    "The insertion caret must remain clearly visible against Canvas.\n"
)

RIGHT_NOTE = (
    "# Secondary Split Note\n"
    "Split-view editing shares VirtualEditor caret and selection overlays.\n"
    "Multi-line selection wraps cleanly across lines in #editor-secondary.\n"
)

SERVER_LAUNCHER_JS = r"""
import { startServer } from './tools/eval_server/server.mjs';
const srv = await startServer({ title: 'syki-forced-colors-test' });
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
            };
        }"""
    )


def wait_editor_ready(page):
    page.wait_for_function(
        "() => document.querySelector('#editor .syki-ve-caret') !== null",
        timeout=15000,
    )


def setup_split_view(page):
    # Populate primary editor and open split view with Ctrl+\
    page.evaluate(
        """([leftText, rightText]) => {
            const ed1 = document.getElementById('editor');
            if (ed1) {
                ed1.value = leftText;
                ed1.dispatchEvent(new Event('input', { bubbles: true }));
            }
            window.__testRightText = rightText;
        }""",
        [LEFT_NOTE, RIGHT_NOTE],
    )
    page.keyboard.press("Control+Backslash")
    page.wait_for_function(
        """() => {
            const pane = document.getElementById('secondary-pane');
            const caret = document.querySelector('#editor-secondary .syki-ve-caret');
            return pane && !pane.classList.contains('hidden') && caret !== null;
        }""",
        timeout=15000,
    )
    page.evaluate(
        """(rightText) => {
            const ed2 = document.getElementById('editor-secondary');
            if (ed2) {
                ed2.value = rightText;
                ed2.dispatchEvent(new Event('input', { bubbles: true }));
            }
        }""",
        RIGHT_NOTE,
    )


def inspect_editor(page, editor_id):
    # 1. Focus and collapse selection to inspect caret
    caret_info = page.evaluate(
        """async (id) => {
            const ed = document.getElementById(id);
            ed.focus();
            ed.setSelectionRange(6, 6);
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            const caret = ed.querySelector('.syki-ve-caret');
            const lines = ed.querySelector('.syki-ve-lines');
            const selLayer = ed.querySelector('.syki-ve-selection');
            const csCaret = getComputedStyle(caret);
            const csLines = getComputedStyle(lines);
            const children = Array.from(ed.children);
            return {
                caretForcedColorAdjust: csCaret.forcedColorAdjust,
                caretBg: csCaret.backgroundColor,
                caretDisplay: csCaret.display,
                linesColor: csLines.color,
                selIdx: children.indexOf(selLayer),
                linesIdx: children.indexOf(lines),
                caretIdx: children.indexOf(caret),
            };
        }""",
        editor_id,
    )

    # 2. Select multi-line range to inspect .syki-ve-sel-rect
    sel_info = page.evaluate(
        """async (id) => {
            const ed = document.getElementById(id);
            ed.focus();
            ed.setSelectionRange(2, 68);
            await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
            const rects = Array.from(ed.querySelectorAll('.syki-ve-sel-rect'))
                .filter((r) => getComputedStyle(r).display !== 'none');
            if (!rects.length) return { count: 0 };
            const cs = getComputedStyle(rects[0]);
            return {
                count: rects.length,
                forcedColorAdjust: cs.forcedColorAdjust,
                bg: cs.backgroundColor,
                opacity: cs.opacity,
                outlineWidth: cs.outlineWidth,
                outlineStyle: cs.outlineStyle,
                outlineColor: cs.outlineColor,
                outlineOffset: cs.outlineOffset,
            };
        }""",
        editor_id,
    )
    return caret_info, sel_info


def verify_forced_colors_scheme(browser, base_url, color_scheme, screenshots_dir):
    context = browser.new_context(
        viewport={"width": 1280, "height": 800},
        color_scheme=color_scheme,
        forced_colors="active",
    )
    page = context.new_page()
    try:
        page.goto(f"{base_url}/?lang=en", wait_until="domcontentloaded")
        wait_editor_ready(page)
        setup_split_view(page)

        sys_colors = resolve_system_colors(page)
        assert sys_colors["canvasText"] != sys_colors["canvas"], (
            f"[{color_scheme}] expected CanvasText ({sys_colors['canvasText']}) != Canvas ({sys_colors['canvas']})"
        )
        assert sys_colors["highlight"] != sys_colors["canvas"], (
            f"[{color_scheme}] expected Highlight ({sys_colors['highlight']}) != Canvas ({sys_colors['canvas']})"
        )

        for editor_id in ("editor", "editor-secondary"):
            caret, sel = inspect_editor(page, editor_id)

            # DOM layer order: .syki-ve-selection < .syki-ve-lines < .syki-ve-caret
            assert 0 <= caret["selIdx"] < caret["linesIdx"] < caret["caretIdx"], (
                f"[{color_scheme}] #{editor_id} invalid layer order: {caret}"
            )
            assert caret["linesColor"] == sys_colors["canvasText"], (
                f"[{color_scheme}] #{editor_id} .syki-ve-lines color {caret['linesColor']} != CanvasText {sys_colors['canvasText']}"
            )

            # Caret assertions
            assert caret["caretForcedColorAdjust"] == "none", (
                f"[{color_scheme}] #{editor_id} .syki-ve-caret forced-color-adjust={caret['caretForcedColorAdjust']!r}"
            )
            assert caret["caretBg"] == sys_colors["canvasText"], (
                f"[{color_scheme}] #{editor_id} .syki-ve-caret background={caret['caretBg']} != CanvasText {sys_colors['canvasText']}"
            )
            assert caret["caretBg"] != sys_colors["canvas"], (
                f"[{color_scheme}] #{editor_id} .syki-ve-caret collapsed to Canvas {sys_colors['canvas']}"
            )

            # Selection rect assertions
            assert sel["count"] >= 2, (
                f"[{color_scheme}] #{editor_id} expected multi-line selection rects, got {sel['count']}"
            )
            assert sel["forcedColorAdjust"] == "none", (
                f"[{color_scheme}] #{editor_id} .syki-ve-sel-rect forced-color-adjust={sel['forcedColorAdjust']!r}"
            )
            assert sel["bg"] == sys_colors["highlight"], (
                f"[{color_scheme}] #{editor_id} .syki-ve-sel-rect background={sel['bg']} != Highlight {sys_colors['highlight']}"
            )
            assert abs(float(sel["opacity"]) - 0.35) < 0.01, (
                f"[{color_scheme}] #{editor_id} .syki-ve-sel-rect opacity={sel['opacity']!r} != 0.35"
            )
            assert sel["outlineWidth"] == "1px" and sel["outlineStyle"] == "solid", (
                f"[{color_scheme}] #{editor_id} .syki-ve-sel-rect outline={sel['outlineWidth']} {sel['outlineStyle']}"
            )
            assert sel["outlineColor"] == sys_colors["highlight"], (
                f"[{color_scheme}] #{editor_id} .syki-ve-sel-rect outlineColor={sel['outlineColor']} != Highlight {sys_colors['highlight']}"
            )
            assert sel["outlineOffset"] == "-1px", (
                f"[{color_scheme}] #{editor_id} .syki-ve-sel-rect outlineOffset={sel['outlineOffset']!r} != -1px"
            )

        if screenshots_dir:
            # Show multi-line selection in #editor and steady caret in #editor-secondary for visual inspection
            page.evaluate(
                """() => {
                    const ed1 = document.getElementById('editor');
                    const ed2 = document.getElementById('editor-secondary');
                    ed1.focus();
                    ed1.setSelectionRange(2, 68);
                    ed2.focus();
                    ed2.setSelectionRange(10, 10);
                    document.querySelectorAll('.syki-ve-caret').forEach((el) => {
                        el.style.animation = 'none';
                        el.style.opacity = '1';
                    });
                }"""
            )
            out_path = os.path.join(screenshots_dir, f"forced_colors_{color_scheme}.png")
            page.screenshot(path=out_path)
            print(f"Saved screenshot: {out_path}")

        print(f"PASS  forced-colors: active ({color_scheme}) — #editor and #editor-secondary verified")
    finally:
        context.close()


def verify_normal_theme_unchanged(browser, base_url, screenshots_dir):
    context = browser.new_context(
        viewport={"width": 1280, "height": 800},
        color_scheme="dark",
        forced_colors="none",
    )
    page = context.new_page()
    try:
        page.goto(f"{base_url}/?lang=en", wait_until="domcontentloaded")
        wait_editor_ready(page)
        setup_split_view(page)

        for editor_id in ("editor", "editor-secondary"):
            caret, sel = inspect_editor(page, editor_id)
            assert caret["caretForcedColorAdjust"] == "auto", (
                f"[normal] #{editor_id} .syki-ve-caret forced-color-adjust={caret['caretForcedColorAdjust']!r}"
            )
            assert sel["count"] >= 2
            assert sel["forcedColorAdjust"] == "auto", (
                f"[normal] #{editor_id} .syki-ve-sel-rect forced-color-adjust={sel['forcedColorAdjust']!r}"
            )
            assert abs(float(sel["opacity"]) - 1.0) < 0.01, (
                f"[normal] #{editor_id} .syki-ve-sel-rect opacity={sel['opacity']!r} != 1"
            )

        if screenshots_dir:
            page.evaluate(
                """() => {
                    const ed1 = document.getElementById('editor');
                    const ed2 = document.getElementById('editor-secondary');
                    ed1.focus();
                    ed1.setSelectionRange(2, 68);
                    ed2.focus();
                    ed2.setSelectionRange(10, 10);
                    document.querySelectorAll('.syki-ve-caret').forEach((el) => {
                        el.style.animation = 'none';
                        el.style.opacity = '1';
                    });
                }"""
            )
            out_path = os.path.join(screenshots_dir, "normal_theme_split.png")
            page.screenshot(path=out_path)
            print(f"Saved screenshot: {out_path}")

        print("PASS  forced-colors: none — normal theme caret and selection unchanged")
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
                verify_normal_theme_unchanged(browser, base_url, args.screenshots_dir)
            finally:
                browser.close()
    finally:
        server_proc.terminate()
        try:
            server_proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            server_proc.kill()

    print("All Playwright forced-colors editor tests passed.")


if __name__ == "__main__":
    main()
