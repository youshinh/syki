// Unit tests for prune.html_pruned_ids and frontend.html_div_balance across frontend/index.html and frontend/partials/*.html.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkHtmlDivBalance,
  checkHtmlPrunedIds,
  runStaticChecks,
} from '../evals/checks/static_contract.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

// 1. Repository index.html and all frontend/partials/*.html pass both checks.
{
  const prunedRes = checkHtmlPrunedIds(REPO_ROOT);
  assert.equal(prunedRes.ok, true, `checkHtmlPrunedIds failed: ${prunedRes.detail}`);
  assert.equal(prunedRes.status, 'pass');

  const divRes = checkHtmlDivBalance(REPO_ROOT);
  assert.equal(divRes.ok, true, `checkHtmlDivBalance failed: ${divRes.detail}`);
  assert.equal(divRes.status, 'pass');

  const all = runStaticChecks(REPO_ROOT);
  assert.equal(all.checks['prune.html_pruned_ids'].ok, true);
  assert.equal(all.checks['frontend.html_div_balance'].ok, true);
}

// 2. Clean synthetic index.html + partials pass both checks.
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-html-partial-pass-'));
  try {
    const partialsDir = path.join(tmpRoot, 'frontend', 'partials');
    fs.mkdirSync(partialsDir, { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, 'frontend', 'index.html'), '<div id="app"><div>ok</div></div>\n');
    fs.writeFileSync(path.join(partialsDir, 'sample-modal.html'), '<div id="sample-modal"><div>body</div></div>\n');

    const prunedRes = checkHtmlPrunedIds(tmpRoot);
    assert.equal(prunedRes.ok, true, `clean partials should pass pruned IDs check: ${prunedRes.detail}`);
    assert.match(prunedRes.detail, /2 HTML file\(s\)/);

    const divRes = checkHtmlDivBalance(tmpRoot);
    assert.equal(divRes.ok, true, `clean partials should pass div balance check: ${divRes.detail}`);
    assert.match(divRes.detail, /2 HTML file\(s\)/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// 3. Injecting a pruned ID into frontend/partials/*.html fails checkHtmlPrunedIds.
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-html-partial-pruned-'));
  try {
    const partialsDir = path.join(tmpRoot, 'frontend', 'partials');
    fs.mkdirSync(partialsDir, { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, 'frontend', 'index.html'), '<div id="app"></div>\n');
    fs.writeFileSync(path.join(partialsDir, 'bad-modal.html'), '<div id="pack-modal"></div>\n');

    const res = checkHtmlPrunedIds(tmpRoot);
    assert.equal(res.ok, false, 'pruned ID in partial must fail checkHtmlPrunedIds');
    assert.equal(res.status, 'fail');
    assert.match(res.detail, /frontend\/partials\/bad-modal\.html/);
    assert.match(res.detail, /pack-modal/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// 4. Injecting an unbalanced <div> into frontend/partials/*.html fails checkHtmlDivBalance.
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'syki-html-partial-div-'));
  try {
    const partialsDir = path.join(tmpRoot, 'frontend', 'partials');
    fs.mkdirSync(partialsDir, { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, 'frontend', 'index.html'), '<div id="app"></div>\n');
    fs.writeFileSync(path.join(partialsDir, 'broken-modal.html'), '<div id="broken-modal"><div>missing close</div>\n');

    const res = checkHtmlDivBalance(tmpRoot);
    assert.equal(res.ok, false, 'unbalanced <div> in partial must fail checkHtmlDivBalance');
    assert.equal(res.status, 'fail');
    assert.match(res.detail, /frontend\/partials\/broken-modal\.html/);
    assert.match(res.detail, /finalDepth=1/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

console.log('PASS: html_partial_contract_test');
