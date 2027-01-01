/**
 * @fileoverview Literal matching, projection to source positions, and search growth bounds.
 * @module tests/services/find-in-body.test
 */
import { expect, it } from 'vitest';
import { findInBody } from '@/services/eurlex-content/find-in-body.js';
import { convertBody } from '@/services/eurlex-content/html-to-markdown.js';
import { expectLinearReads, SYNC_CPU_TEST_TIMEOUT_MS } from '../helpers/cpu-time.js';

it.each([
  [
    'html',
    '<head><title>secret</title></head><script>secret</script><style>secret</style><!--secret--><p>🦉 <a title=">secret" href="secret">M&eacute;<i>ln</i>ichenko</a>&nbsp;&amp; &#x201C;Alfa&#x2011;Bank&#8221;</p>',
    'M&eacute;',
  ],
  [
    'xml',
    '<?xml version="1.0"?><ALINEA>🦉 M&#233;<HT TYPE="secret">ln</HT>ichenko</ALINEA><ALINEA>&amp; “Alfa‑Bank”</ALINEA>',
    'M&#233;',
  ],
  ['markdown', '# 🦉 [Mé**ln**ichenko](https://secret/path_(secret))  \n &amp; “Alfa‑Bank”', 'Mé'],
  ['text', '🦉 Mélnichenko \r\n & “Alfa‑Bank”', 'Mé'],
] as const)(
  'matches literal visible text across %s markup and whitespace',
  (format, source, first) => {
    const { page } = findInBody(source, format, 'MELNICHENKO   & "Alfá-Bank"', 0, 20);
    expect(page).toEqual({
      matches_total: 1,
      has_more: false,
      matches: [{ offset: source.indexOf(first), excerpt: '🦉 Mélnichenko & “Alfa‑Bank”' }],
    });
    expect(findInBody(source, format, 'secret', 0, 20).page.matches_total).toBe(0);
  },
);

it('decodes each entity once and preserves Markdown-escaped punctuation', () => {
  const md = '&amp;lt; &#x1F989; \\[a\\]\\(b\\) O’Nei\u0301ll &amp; Co.';
  expect(findInBody(md, 'markdown', "[a](b) O'Neill & Co.", 0, 10).page.matches).toEqual([
    { offset: md.indexOf('\\['), excerpt: '&lt; 🦉 [a](b) O’Nei\u0301ll & Co.' },
  ]);
  expect(findInBody(md, 'markdown', 'Neill', 0, 10).page.matches[0]?.offset).toBe(
    md.indexOf('Nei'),
  );
  expect(
    findInBody('A <B> &amp; \\[text\\]', 'text', '<B> &amp; \\[text\\]', 0, 10).page.matches_total,
  ).toBe(1);
});

it('finds phrases in converted links without searching the destination', () => {
  const { markdown } = convertBody(
    '<p>Read <a href="https://example.org/hidden">Article (1)</a> today.</p>',
  );
  expect(markdown).toContain('hidden');
  expect(findInBody(markdown, 'markdown', 'read Article (1) today.', 0, 1).page.matches).toEqual([
    { offset: 0, excerpt: 'Read Article (1) today.' },
  ]);
  expect(findInBody(markdown, 'markdown', 'hidden', 0, 1).page.matches_total).toBe(0);
});

it('hides the unmatched trailing attribute quote in the legacy EUR-Lex login icon', () => {
  const source = '<svg class="ecl-icon" role="img" "><title>Log in</title></svg>';
  expect(findInBody(source, 'html', 'ecl-icon', 0, 1).page.matches_total).toBe(0);
  expect(findInBody(source, 'html', 'Log in', 0, 1).page.matches).toEqual([
    { offset: source.indexOf('Log in'), excerpt: 'Log in' },
  ]);
});

it('crosses the generated GFM separator and keeps escaped punctuation', () => {
  const { markdown } = convertBody(
    '<table class="oj-table"><tr><th>Code</th><th>Name</th></tr><tr><td>10 * 10</td><td>A</td></tr></table>',
  );
  expect(findInBody(markdown, 'markdown', 'Name 10 * 10', 0, 1).page.matches).toEqual([
    { offset: markdown.indexOf('Name'), excerpt: 'Code Name 10 * 10 A' },
  ]);
});

it('reopens enclosing labels at ranked stops and discards them at global boundaries', () => {
  const source = 'x x x x x x x';
  const { page } = findInBody(source, 'markdown', 'x', 0, 20, {
    headings: [
      { kind: 'chapter', label: 'CHAPTER I', number: 'I', offset: 2 },
      { kind: 'section', label: 'Section 2', number: '2', offset: 4 },
      { kind: 'article', label: 'Article 3', number: '3', offset: 6 },
    ],
    rankedBoundaries: [
      { offset: 8, rank: 3 },
      { offset: 10, rank: 2 },
    ],
    boundaries: [12],
  });
  expect(page.matches.map((m) => m.section)).toEqual([
    undefined,
    'CHAPTER I',
    'Section 2',
    'Article 3',
    'Section 2',
    'CHAPTER I',
    undefined,
  ]);
});

it('retains the entire long match and keeps both edges of its context on code point boundaries', () => {
  const needle = '12345'.repeat(24000);
  const source = ['🦉', 'x'.repeat(149), needle, 'y'.repeat(149), '🦉'].join('');
  const { page } = findInBody(source, 'text', needle, 0, 1);
  expect(page.matches).toEqual([
    { offset: 151, excerpt: ['🦉', 'x'.repeat(149), needle, 'y'.repeat(149)].join('') },
  ]);
});

it.each([
  ['nested tags', (n: number) => '<a'.repeat(n / 2)],
  ['missing tag close', (n: number) => '<a'.padEnd(n, 'a')],
  ['unclosed quoted attribute', (n: number) => '<a title="'.padEnd(n, '>')],
  ['unclosed entity', (n: number) => '&#'.padEnd(n, '1')],
  ['broken links', (n: number) => '[a]('.repeat(n / 4)],
  ['broken table separators', (n: number) => `|${' --- |'.repeat(Math.floor(n / 6))}x`],
  ['long line', (n: number) => '§1 x'.repeat(n / 4).concat('\ny')],
  ['line breaks', (n: number) => '  \r\n'.repeat(n / 4)],
  ['overlapping prefixes', (n: number) => 'a'.repeat(n)],
] as const)(
  'search time stays linear on %s',
  async (_, make) => {
    await expectLinearReads((n) => {
      const text = make(n);
      const needle = text.startsWith('a') ? 'a'.repeat(n / 2).concat('b') : 'missing';
      return () => findInBody(text, 'markdown', needle, 0, 20);
    });
  },
  SYNC_CPU_TEST_TIMEOUT_MS,
);
