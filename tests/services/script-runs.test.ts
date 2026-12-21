/**
 * @fileoverview Tests for superscripts and subscripts in converted Markdown (#254):
 * which runs are marked, how, and which stay flat, read back through a CommonMark
 * parse, and the cost of the DOM passes that write marks and image markers. The
 * markup is taken from live EUR-Lex bodies, named beside each case.
 * @module tests/services/script-runs.test
 */

import { parse } from 'node-html-parser';
import { describe, expect, it } from 'vitest';
import { markDataImages, withoutImageMarkers } from '@/services/eurlex-content/image-markers.js';
import { flattenScriptMarks, markScriptRuns } from '@/services/eurlex-content/script-runs.js';
import { readCommonMark } from '../helpers/commonmark.js';
import { htmlToMarkdown } from '../helpers/markdown.js';

/** The text a CommonMark client reads for a paragraph of `html`. */
const read = (html: string) => readCommonMark(htmlToMarkdown(`<p>${html}</p>`), 'commonmark');

const up = (run: string) => `<span class="oj-super">${run}</span>`;
const down = (run: string) => `<span class="oj-sub">${run}</span>`;

describe('superscripts and subscripts (#254)', () => {
  it.each([
    ['a power of ten (32016R1628)', `1\u00a0×\u00a010${up('12')}`, '1 × 10^12'],
    ['a power of ten with no spaces (32024R1257)', `6x10${up('11')}`, '6x10^11'],
    ['a subscript (32013R0575)', `shall be EL${down('BE')}, the`, 'shall be EL_BE, the'],
    ['a negative power (German 32016R1628)', `600 min${up('-1')}; oder`, '600 min^-1; oder'],
    ['a decimal power', `× CO${up('0,784')} ≤ 8,57`, '× CO^0,784 ≤ 8,57'],
    ['a list in a subscript (32019R0631)', `– M${down('0,2020')})]`, '– M_0,2020)]'],
    ['a letter after a digit', `10${up('x')}`, '10^x'],
    ['a bracket (German 32016R1628)', `bedingungen${up(']')} (298`, 'bedingungen^] (298'],
    ['a word (32013R0575)', `PCE${down('gross')} =`, 'PCE_gross ='],
    ['a raised symbol that ends no ordinal (32021R2139)', `x.aspx${up('o')}.`, 'x.aspx^o.'],
  ])('marks %s', (_name, html, expected) => {
    expect(read(html)).toBe(expected);
  });

  it.each([
    ['a letter after it (32021R2139)', `100\u00a0g CO${down('2')}e/kWh`, '100 g CO_{2}e/kWh'],
    ['a unit after it (32021R2139)', `1,0 W/m${up('2')}K`, '1,0 W/m^{2}K'],
    ['a digit after it', `x${down('i')}2`, 'x_{i}2'],
    ['a trailing comma in it (32024R1257)', `CO${down('2,')}emissions`, 'CO_{2,}emissions'],
    [
      'a space in it (32019R0631)',
      `WLTP${down('reference target')}\u00a0+`,
      'WLTP_{reference target} +',
    ],
    ['a degree sign written as a letter (32024R1257)', `23\u00a0${up('o')}C)`, '23 ^{o}C)'],
    ['a degree sign beside its number', `23${up('o')}C)`, '23^{o}C)'],
  ])('braces a run with %s', (_name, html, expected) => {
    expect(read(html)).toBe(expected);
  });

  it.each([
    ['consolidated texts', '10<span class="superscript">12</span>', '10^12'],
    ['consolidated texts, lowered', 'NO<span class="subscript">x</span>', 'NO_x'],
    ['case law', 'category M<span class="sub">1</span>,', 'category M_1,'],
    ['case law, raised', '10<span class="super">6</span>', '10^6'],
    ['recent case law', '10<span class="coj-super">6</span>', '10^6'],
    ['a class beside another', '10<span class="oj-super oj-bold">6</span>', '10^6'],
    ['sup and sub elements', '10<sup>6</sup> CO<SUB>2</SUB>', '10^6 CO_2'],
  ])('reads the markup of %s', (_name, html, expected) => {
    expect(read(html)).toBe(expected);
  });

  // The parentheses are the notation's own, not a footnote reference's.
  it('marks a run that holds its own parentheses, pretty-printed (02013R0575-20260101)', () => {
    const html = `ρ<span class="subscript">kl</span>
                                       <span class="superscript">(tenor)</span> · RW<span class="superscript">(basis)</span>
                                       shall`;
    expect(read(html)).toBe('ρ_kl ^(tenor) · RW^(basis) shall');
  });

  it('keeps the space a line break leaves after a run (02013R0575-20260101)', () => {
    expect(read(`EL${down('BE')}\n      shall`)).toBe('EL_BE shall');
    expect(read(`<a href="http://x.eu">10${up('6')}</a>\n   units`)).toContain('10^6⟨/a⟩ units');
  });

  it('reads adjacent and nested runs as the page sets them', () => {
    expect(read(`x${down('i')}${up('2')}`)).toBe('x_i^2');
    expect(read(`10${up('1')}${up('2')} m`)).toBe('10^12 m');
    expect(read(`10${up('1')}${up('2')}m`)).toBe('10^{12}m');
    expect(read(`x${down(`i${down('j')}`)}`)).toBe('x_{i_j}');
    expect(read(`x${down(`i${down('j')}`)}k`)).toBe('x_{i_j}k');
    expect(read(`2${up(`x${up(`y${down('z')}`)}`)}`)).toBe('2^{x^{y_z}}');
    expect(read(`10<sup>${up('6')}</sup>`)).toBe('10^6');
    expect(read(`10${up(' 6 ')}m`)).toBe('10 ^6 m');
  });

  it('keeps emphasis beside and inside a run', () => {
    expect(read(`x${up('<i>n</i>')} + 1`)).toBe('x^⟨em⟩n⟨/em⟩ + 1');
    expect(read(`<i>x</i>${down('i')}`)).toBe('⟨em⟩x⟨/em⟩_i');
    expect(read(`<b>CO${down('2')}</b>`)).toBe('⟨strong⟩CO_2⟨/strong⟩');
    expect(read(`x${up('*')}`)).toBe('x^*');
  });

  it('leaves an empty run and the text’s own ^, _, and braces alone', () => {
    expect(read(`a${up('')}b${down(' ')}c`)).toBe('ab c');
    expect(read('max{0; a^b_c}')).toBe('max{0; a^b_c}');
    expect(htmlToMarkdown(`<p>10${up('6')}</p>`)).not.toMatch(/[<>]/);
  });

  // A block edge parts a run from the text in the next cell or paragraph.
  it('decides on the text of the run’s own block', () => {
    const table = (cells: string) =>
      `<table class="oj-table"><tr><td>Limit</td><td>Unit</td></tr><tr>${cells}</tr></table>`;
    const md = htmlToMarkdown(table(`<td>10${up('12')}</td><td>kWh</td>`));
    expect(md).toMatch(/\|\s*10\^12\s*\|\s*kWh\s*\|/);
    expect(htmlToMarkdown(table(`<td>(</td><td>${up('1')}</td><td>)</td>`))).toContain('^1');
  });

  it('keeps a mark in a numbering table’s marker cell, which is read as plain text', () => {
    const row = `<tr><td><p>CO${down('2')}</p></td><td><p>means carbon dioxide</p></td></tr>`;
    const md = htmlToMarkdown(`<table><col width="4%"/><col width="96%"/>${row}</table>`);
    expect(md).toBe('CO\\_2 means carbon dioxide');
    expect(readCommonMark(md)).toBe('CO_2 means carbon dioxide');
  });

  it('keeps a mark in a consolidated point label', () => {
    const md = htmlToMarkdown(
      `<div class="grid-container grid-list"><div class="grid-list-column-1"><span>N${down('1')} </span></div><div class="grid-list-column-2"><p>vehicles</p></div></div>`,
    );
    expect(readCommonMark(md)).toBe('N_1 vehicles');
  });
});

describe('raised runs that read correctly flat (#254)', () => {
  it.each([
    ['a footnote reference', `Council\u00a0(<a href="#n1">${up('1')}</a>),`, 'Council (1),'],
    ['a footnote reference of an amended act', `(${up('*1')})`, '(\\*1)'],
    [
      'a pretty-printed one (02016R1628-20220717)',
      'Council\u00a0(<a href="#E0001" id="src.E0001" >\n            <span class="superscript">1</span>\n         </a>);',
      'Council ( 1 );',
    ],
    [
      'a Portuguese article (32016R1628)',
      `artigo 34.${up('o')}, n.${up('o')} 5`,
      'artigo 34.o, n.o 5',
    ],
    ['a Portuguese plural', `nos n.${up('os')} 1 e 2`, 'nos n.os 1 e 2'],
    ['a number run onto it (Portuguese 32016R1628)', `n.${up('o')}5, ponto`, 'n.o5, ponto'],
    ['a Spanish number sign', `(UE) n.${up('o')} 167/2013`, '(UE) n.o 167/2013'],
    ['an Italian date', `1${up('o')} gennaio`, '1o gennaio'],
    ['a feminine ordinal', `1.${up('a')} e 2.${up('as')}`, '1.a e 2.as'],
    ['an ordinal character', `1${up('º')} e 2${up('ª')}`, '1º e 2ª'],
    ['a French date', `1${up('er')} janvier`, '1er janvier'],
    ['French ordinals (32004L0018)', `1${up('ère')}, 2${up('ème')}, 3${up('e')}`, '1ère, 2ème, 3e'],
    ['French plural ordinals', `les 3${up('èmes')} et 1${up('res')}`, 'les 3èmes et 1res'],
    ['a French number sign', `(UE) n${up('o')}\u00a0167/2013`, '(UE) no 167/2013'],
    ['a capital number sign', `N${up('os')} 1 et 2`, 'Nos 1 et 2'],
    [
      'a French title (62019CJ0311)',
      `par M${up('me')} T. et M${up('mes')} L.`,
      'par Mme T. et Mmes L.',
    ],
    ['a French index (32013R0575)', `la i${up('ème')} réévaluation`, 'la ième réévaluation'],
    [
      'English ordinals (32021R2139)',
      `the 11${up('th')}, 1${up('st')}, 2${up('nd')}`,
      'the 11th, 1st, 2nd',
    ],
    ['an English index (32013R0575)', `the i${up('th')} obligor`, 'the ith obligor'],
  ])('leaves %s as it was', (_name, html, expected) => {
    expect(htmlToMarkdown(`<p>${html}</p>`)).toBe(expected);
  });

  it.each([
    ['a lowered run in parentheses', `(${down('2')})`, '(_2)'],
    ['a raised run beside one parenthesis', `(10${up('12')})`, '(10^12)'],
    ['an ordinal’s letter after a word', `Ass${up('o')}`, 'Ass^o'],
    ['a number sign’s letter in a word', `cn${up('o')}`, 'cn^o'],
    ['an ordinal’s letters lowered', `1${down('er')}`, '1_er'],
  ])('still marks %s', (_name, html, expected) => {
    expect(read(html)).toBe(expected);
  });
});

describe('flattenScriptMarks', () => {
  it.each([
    ['K\\_IRB and K\\_SA', 'KIRB and KSA'],
    ['10^12 m and W/m^{2}K', '1012 m and W/m2K'],
    ['x\\_{i\\_{jk}l}m {a} n', 'xijklm {a} n'],
    ['min\\_j{LHj, ^{a {b}}c}', 'minj{LHj, a {b}c}'],
    ['a ^ b, c^', 'a ^ b, c^'],
    ['\\_\\_\\_\\_', '\\_\\_\\_\\_'],
    ['} {', '} {'],
  ])('reads %j as %j', (markdown, flat) => {
    expect(flattenScriptMarks(markdown)).toBe(flat);
  });
});

/**
 * The two passes over an already parsed body, in CPU time: 64 times the text must
 * take under 256 times as long, where a linear pass takes 64 and a quadratic one
 * 4,096. An unclosed run reaches them from the parser as a nested one.
 */
describe('the cost of marking runs and images', () => {
  const fill = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length));
  const nested = (open: string, close: string, n: number) => {
    const depth = Math.min(Math.floor(n / (open.length + close.length)), 1_000);
    return fill(`${open.repeat(depth)}x${close.repeat(depth)}`, n);
  };
  /** CPU milliseconds the passes take on one body, averaged over `bodies` parses of it. */
  const passMs = (html: string, bodies: number) => {
    const parsed = Array.from({ length: bodies }, () => parse(html, { comment: false }));
    const start = process.threadCpuUsage();
    for (const body of parsed) {
      markDataImages(body);
      markScriptRuns(body);
    }
    const { user, system } = process.threadCpuUsage(start);
    return (user + system) / 1000 / bodies;
  };
  /** CPU milliseconds reading one text's marks and markers back out, averaged over `calls`. */
  const readMs = (text: string, calls: number) => {
    const start = process.threadCpuUsage();
    for (let call = 0; call < calls; call++) flattenScriptMarks(withoutImageMarkers(text));
    const { user, system } = process.threadCpuUsage(start);
    return (user + system) / 1000 / calls;
  };
  const least = (rounds: number, measure: () => number) =>
    Math.min(...Array.from({ length: rounds }, measure));

  /**
   * Asserts that `ms` stays under 500 on the text `build(n)` makes at each size, and grows
   * linearly from 5,000 characters, timed over `smallCalls` calls, to 320,000.
   */
  const expectLinear = (
    label: string,
    build: (n: number) => string,
    ms: (text: string, calls: number) => number,
    smallCalls: number,
  ) => {
    const small = build(5_000);
    for (let n = 10_000; n <= 320_000; n *= 2) {
      const large = build(n);
      const taken = least(3, () => ms(large, 1));
      expect(taken, `${label}: ${taken.toFixed(3)} ms at ${n}`).toBeLessThan(500);
    }
    // The two sizes are timed side by side, so a slower core slows both alike.
    const large = build(320_000);
    const growth = least(4, () => ms(large, 1) / least(5, () => ms(small, smallCalls)));
    expect(growth, `${label}: 320000 characters over 5000`).toBeLessThan(256);
  };

  it.each<[string, (n: number) => string]>([
    ['sibling runs', (n) => fill(`x${up('2')}`, n)],
    ['adjacent runs', (n) => fill(up('2'), n)],
    ['nested runs', (n) => nested('<sup>', '</sup>', n)],
    ['nested runs of both kinds', (n) => nested('<sup><sub>', '</sub></sup>', n)],
    ['runs in blocks', (n) => fill('</p><p><sup>x</sup>', n)],
    ['whitespace between runs', (n) => fill(`${up('2')}${' '.repeat(2_000)}`, n)],
    ['one long whitespace run in a run', (n) => up(`${' '.repeat(n)}x${' '.repeat(n)}`)],
    ['line breaks throughout', (n) => fill(`${up('2')}\n  \r\n`, n)],
    ['non-breaking space references', (n) => up(`${fill('&nbsp;', n)}x`)],
    ['parentheses', (n) => fill(`(${up('1')})`, n)],
    ['images in one block', (n) => fill('<img src="data:,"/>', n)],
    ['images in runs', (n) => fill('<sup><img alt="a" src="data:,"/></sup>', n)],
  ])(
    'is linear in the body: %s',
    (label, build) => expectLinear(label, (n) => `<body><p>${build(n)}</p></body>`, passMs, 20),
    0,
  );

  it.each<[string, (n: number) => string]>([
    ['marks', (n) => fill('10^12 EL\\_BE ', n)],
    ['mark characters with no run', (n) => fill('^\\_', n)],
    ['open braces', (n) => fill('^{a ', n)],
    ['closing braces', (n) => fill('}', n)],
    ['image markers', (n) => fill('\\[Formula: image not shown\\]', n)],
    ['open brackets', (n) => fill('\\[', n)],
    ['one unclosed bracket', (n) => `\\[${fill('image not shown', n)}`],
    ['a long line ending in a break', (n) => `${fill('\\[a^{', n)}\ny`],
    ['line breaks throughout', (n) => fill('^{a\r\n', n)],
  ])(
    'reads marks and markers back out in linear time: %s',
    (label, build) => expectLinear(label, build, readMs, 50),
    0,
  );
});
