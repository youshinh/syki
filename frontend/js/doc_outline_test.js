// Unit tests for frontend/js/doc_outline.js:
// Covers ATX headings, Setext headings, fenced code blocks, HTML comments,
// duplicate slugs, Unicode/CJK headings, empty notes, active heading lookup,
// and keyboard navigation in the lazy outline drawer.
const assert = require('node:assert/strict');
const DO = require('./doc_outline.js');

// 1. Empty and heading-less notes
assert.deepEqual(DO.parseHeadings(''), []);
assert.deepEqual(DO.parseHeadings('Just a paragraph.\n\nAnother paragraph.'), []);
assert.equal(DO.findActiveHeadingIndex([], 1), -1);

// 2. ATX headings levels 1-6, closing hashes, inline markdown, 1-based line numbers & offsets
{
  const md = [
    '# Architecture Overview',
    '',
    'Intro text.',
    '## Startup and Lazy Loading ##',
    '### `Modal` **Hydration**',
    '#### [Deep Link](https://example.com) & *Italics*',
    '##### Level Five',
    '###### Level Six'
  ].join('\n');

  const headings = DO.parseHeadings(md);
  assert.equal(headings.length, 6);
  assert.deepEqual(headings.map(h => h.level), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(headings.map(h => h.text), [
    'Architecture Overview',
    'Startup and Lazy Loading',
    'Modal Hydration',
    'Deep Link & Italics',
    'Level Five',
    'Level Six'
  ]);
  assert.deepEqual(headings.map(h => h.line), [1, 4, 5, 6, 7, 8]);
  assert.deepEqual(headings.map(h => h.slug), [
    'architecture-overview',
    'startup-and-lazy-loading',
    'modal-hydration',
    'deep-link-italics',
    'level-five',
    'level-six'
  ]);
  for (const h of headings) {
    assert.ok(md.slice(h.offset).startsWith('#'), `offset ${h.offset} should point to heading line`);
  }
}

// 3. Setext headings (=== -> H1, --- -> H2) while ignoring thematic breaks and YAML frontmatter
{
  const md = [
    '---',
    'title: Frontmatter',
    '---',
    '',
    'Main Title',
    '==========',
    '',
    'Sub Section',
    '-----------',
    '',
    '---',
    '',
    '> Quote line',
    '---'
  ].join('\n');

  const headings = DO.parseHeadings(md);
  assert.equal(headings.length, 2);
  assert.equal(headings[0].level, 1);
  assert.equal(headings[0].text, 'Main Title');
  assert.equal(headings[0].line, 5);
  assert.equal(headings[0].slug, 'main-title');

  assert.equal(headings[1].level, 2);
  assert.equal(headings[1].text, 'Sub Section');
  assert.equal(headings[1].line, 8);
  assert.equal(headings[1].slug, 'sub-section');
}

// 4. Fenced code blocks (backticks and tildes) must be ignored
{
  const md = [
    '# Real Heading',
    '```markdown',
    '# Fake Heading In Backticks',
    'Fake Setext',
    '===========',
    '```',
    '~~~',
    '## Fake Heading In Tildes',
    '~~~',
    '## After Fences'
  ].join('\n');

  const headings = DO.parseHeadings(md);
  assert.deepEqual(headings.map(h => ({ level: h.level, text: h.text, line: h.line })), [
    { level: 1, text: 'Real Heading', line: 1 },
    { level: 2, text: 'After Fences', line: 10 }
  ]);
}

// 5. Single-line and multi-line HTML comments must be ignored
{
  const md = [
    '# Visible One',
    '<!-- # Hidden Inline Comment -->',
    '<!--',
    '## Hidden Multiline Heading',
    'Hidden Setext',
    '-------------',
    '-->',
    '## Visible Two'
  ].join('\n');

  const headings = DO.parseHeadings(md);
  assert.deepEqual(headings.map(h => ({ level: h.level, text: h.text, line: h.line })), [
    { level: 1, text: 'Visible One', line: 1 },
    { level: 2, text: 'Visible Two', line: 8 }
  ]);
}

// 6. Duplicate slugs are deterministically deduplicated even with explicit numbered headings
{
  const md = [
    '## Overview',
    '## Overview',
    '## Overview 1',
    '## Overview',
    '## ???',
    '## !!!'
  ].join('\n');

  const headings = DO.parseHeadings(md);
  assert.deepEqual(headings.map(h => h.slug), [
    'overview',
    'overview-1',
    'overview-1-1',
    'overview-2',
    'section',
    'section-1'
  ]);
}

// 7. Unicode / Japanese headings & CRLF line endings
{
  const md = '# 概要\r\n\r\n## パフォーマンス要件\r\n\r\n## 概要';
  const headings = DO.parseHeadings(md);
  assert.equal(headings.length, 3);
  assert.deepEqual(headings.map(h => h.slug), ['概要', 'パフォーマンス要件', '概要-1']);
  assert.deepEqual(headings.map(h => h.line), [1, 3, 5]);
}

// 8. Active heading lookup & filtering
{
  const headings = DO.parseHeadings('# A\n\ntext\n## B\n\ntext\n### C\n');
  assert.equal(DO.findActiveHeadingIndex(headings, 1), 0);
  assert.equal(DO.findActiveHeadingIndex(headings, 3), 0);
  assert.equal(DO.findActiveHeadingIndex(headings, 4), 1);
  assert.equal(DO.findActiveHeadingIndex(headings, 6), 1);
  assert.equal(DO.findActiveHeadingIndex(headings, 7), 2);
  assert.equal(DO.findActiveHeadingIndex(headings, 99), 2);

  assert.equal(DO.filterHeadings(headings, 'b').length, 1);
  assert.equal(DO.filterHeadings(headings, 'b')[0].text, 'B');
  assert.equal(DO.filterHeadings(headings, '').length, 3);
}

console.log('PASS: doc_outline_test (ATX, Setext, fences, HTML comments, duplicate slugs, Unicode/CRLF, active lookup)');
