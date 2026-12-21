/**
 * @fileoverview Tests for the data tables of a Markdown body: merged cells written
 * into every row and column they cover (#253), bordered consolidated grids with a
 * narrow first column (#262), and the GFM the table translator writes. Each case
 * runs the whole HTML→Markdown conversion on CONVEX-shaped markup, no network.
 * @module tests/services/markdown-tables.test
 */

import { describe, expect, it } from 'vitest';
import { readCommonMark } from '../helpers/commonmark.js';
import { CPU_TIMED_TEST_TIMEOUT_MS, expectLinearScaling } from '../helpers/cpu-time.js';
import { htmlToMarkdown } from '../helpers/markdown.js';

/** A source cell: its text, or its inner HTML with the attributes of its `<td>`. */
type Cell = string | [html: string, attributes: string];

const cellHtml = (cell: Cell) => {
  const [html, attributes] = typeof cell === 'string' ? [cell, ''] : cell;
  return `<td valign="top" ${attributes}>\n<p class="oj-tbl-txt">${html}</p>\n</td>`;
};
const rowHtml = (cells: Cell[]) =>
  cells.length === 0 ? '<tr/>' : `<tr>\n${cells.map(cellHtml).join('\n')}\n</tr>`;
const rowsHtml = (rows: Cell[][]) => rows.map(rowHtml).join('\n');

/** An Official Journal data table, as CONVEX marks one. */
const ojTable = (rows: Cell[][]) =>
  `<table width="100%" border="0" class="oj-table"><tbody>${rowsHtml(rows)}</tbody></table>`;

/** A table of a consolidated text: no class, column widths, and its border as given. */
const consolidatedTable = (border: string, widths: string[], rows: Cell[][]) =>
  `<table width="480" border="${border}" cellpadding="2" cellspacing="0">${widths.map((width) => `<col width="${width}"/>`).join('')}<tbody>${rowsHtml(rows)}</tbody></table>`;

/** The Markdown of one source table, by line. */
const linesOf = (html: string) => htmlToMarkdown(html).split('\n');

describe('merged cells of a data table (#253)', () => {
  it('repeats a rowspan cell on each row it covers', () => {
    // 32016R1628, Annex II, Table II-3.
    const rows: Cell[][] = [
      ['Emission stage', 'Engine sub-category', 'Power range', 'Ignition type', 'CO', 'HC + NOx'],
      ['&#160;', '&#160;', 'kW', '&#160;', 'g/kWh', 'g/kWh'],
      [
        'Stage V',
        'NRSh-v-1a',
        ['0 &lt; P &lt; 19', 'rowspan="2"'],
        ['SI', 'rowspan="2"'],
        '805',
        '50',
      ],
      ['Stage V', 'NRSh-v-1b', '603', '72'],
    ];
    expect(linesOf(ojTable(rows))).toEqual([
      '| Emission stage | Engine sub-category | Power range | Ignition type | CO | HC + NOx |',
      '| --- | --- | --- | --- | --- | --- |',
      '|  |  | kW |  | g/kWh | g/kWh |',
      '| Stage V | NRSh-v-1a | 0 < P < 19 | SI | 805 | 50 |',
      '| Stage V | NRSh-v-1b | 0 < P < 19 | SI | 603 | 72 |',
    ]);
  });

  it('writes a colspan cell once, then ← in each other column it covers', () => {
    // 32016R1628, Annex II: a combined HC + NOx limit over the HC and NOx columns.
    const rows: Cell[][] = [
      ['Sub-category', 'CO', 'HC', 'NOx', 'PM', 'PN'],
      ['NRE-v-1', '8,00', ['7,5', 'colspan="2"'], '0,40', '—'],
      ['NRE-v-5', '5,00', '0,19', '0,40', '0,015', '1'],
      [['No limit applies', 'colspan="6"']],
    ];
    expect(linesOf(ojTable(rows))).toEqual([
      '| Sub-category | CO | HC | NOx | PM | PN |',
      '| --- | --- | --- | --- | --- | --- |',
      '| NRE-v-1 | 8,00 | 7,5 | ← | 0,40 | — |',
      '| NRE-v-5 | 5,00 | 0,19 | 0,40 | 0,015 | 1 |',
      '| No limit applies | ← | ← | ← | ← | ← |',
    ]);
  });

  it('repeats the ← pattern on each row of a cell merged both ways', () => {
    const rows: Cell[][] = [
      ['a', 'b', 'c', 'd'],
      ['1', ['merged', 'rowspan="3" colspan="2"'], '2'],
      ['3', '4'],
      ['5', '6'],
      ['7', '8', '9', '10'],
    ];
    expect(linesOf(ojTable(rows))).toEqual([
      '| a | b | c | d |',
      '| --- | --- | --- | --- |',
      '| 1 | merged | ← | 2 |',
      '| 3 | merged | ← | 4 |',
      '| 5 | merged | ← | 6 |',
      '| 7 | 8 | 9 | 10 |',
    ]);
  });

  it('keeps every value of a table with a multi-row header under its column', () => {
    // 32024R1257, Annex I, Table 1, its first two pollutants.
    const rows: Cell[][] = [
      [
        ['&#160;', 'rowspan="2"'],
        ['&#160;', 'rowspan="2"'],
        ['MRO (kg)', 'rowspan="2"'],
        ['CO', 'colspan="2"'],
        ['THC', 'colspan="2"'],
      ],
      [
        ['L1 (mg/km)', 'colspan="2"'],
        ['L2 (mg/km)', 'colspan="2"'],
      ],
      ['Category', 'Class', '&#160;', 'PI', 'CI', 'PI', 'CI'],
      ['M1', '—', '&#160;', '1 000', '500', '100', '—'],
      [['N1', 'rowspan="3"'], 'I', 'MRO ≤ 1 280', '1 000', '500', '100', '—'],
      ['II', '1 280 &lt; MRO ≤ 1735', '1 810', '630', '130', '—'],
      ['III', '1 735 &lt; MRO', '2 270', '740', '160', '—'],
    ];
    expect(linesOf(ojTable(rows))).toEqual([
      '|  |  | MRO (kg) | CO | ← | THC | ← |',
      '| --- | --- | --- | --- | --- | --- | --- |',
      '|  |  | MRO (kg) | L1 (mg/km) | ← | L2 (mg/km) | ← |',
      '| Category | Class |  | PI | CI | PI | CI |',
      '| M1 | — |  | 1 000 | 500 | 100 | — |',
      '| N1 | I | MRO ≤ 1 280 | 1 000 | 500 | 100 | — |',
      '| N1 | II | 1 280 < MRO ≤ 1735 | 1 810 | 630 | 130 | — |',
      '| N1 | III | 1 735 < MRO | 2 270 | 740 | 160 | — |',
    ]);
  });

  it.each([
    ['running past the last row', 'rowspan="9"', ['| x | 1 |', '| x | 2 |', '| x | 3 |']],
    ['of 0, which runs to the end', 'rowspan="0"', ['| x | 1 |', '| x | 2 |', '| x | 3 |']],
    ['of 65534', 'rowspan="65534"', ['| x | 1 |', '| x | 2 |', '| x | 3 |']],
    ['with a unit after it', 'rowspan="2 rows"', ['| x | 1 |', '| x | 2 |', '| 3 |  |']],
    ['of 1', 'rowspan="1"', ['| x | 1 |', '| 2 |  |', '| 3 |  |']],
    ['that is negative', 'rowspan="-2"', ['| x | 1 |', '| 2 |  |', '| 3 |  |']],
    ['that is no number', 'rowspan="two"', ['| x | 1 |', '| 2 |  |', '| 3 |  |']],
    ['that is empty', 'rowspan=""', ['| x | 1 |', '| 2 |  |', '| 3 |  |']],
  ])('reads a rowspan %s as HTML does', (_name, attribute, body) => {
    const rows: Cell[][] = [['h', 'i'], [['x', attribute], '1'], ['2'], ['3']];
    expect(linesOf(ojTable(rows)).slice(2)).toEqual(body);
  });

  it.each([
    ['of 1000', 'colspan="1000"', '| x | ← | ← |'],
    ['past any bound', `colspan="${'9'.repeat(400)}"`, '| x | ← | ← |'],
    ['of 1', 'colspan="1"', '| x |  |  |'],
    ['of 0', 'colspan="0"', '| x |  |  |'],
    ['that is negative', 'colspan="-3"', '| x |  |  |'],
    ['that is no number', 'colspan="all"', '| x |  |  |'],
  ])('keeps the table to its real columns under a colspan %s', (_name, attribute, line) => {
    const table = ojTable([['a', 'b', 'c'], [['x', attribute]]]);
    expect(linesOf(table)).toEqual(['| a | b | c |', '| --- | --- | --- |', line]);
  });

  it('places the cells after an oversized colspan side by side', () => {
    const rows: Cell[][] = [
      [['x', 'colspan="1000"'], ['y', 'colspan="1000"'], 'z'],
      ['1', '2'],
    ];
    expect(linesOf(ojTable(rows))).toEqual([
      '| x | ← | y | z |',
      '| --- | --- | --- | --- |',
      '| 1 | 2 |  |  |',
    ]);
  });

  it('ends a rowspan at its own table section', () => {
    const [head, first, second] = [
      rowsHtml([[['H', 'rowspan="3"'], 'h']]),
      rowsHtml([['1', '2'], [['a', 'rowspan="0"'], '3'], ['4']]),
      rowsHtml([
        ['5', '6'],
        ['7', '8'],
      ]),
    ];
    expect(
      linesOf(
        `<table class="oj-table"><thead>${head}</thead><tbody>${first}</tbody><tbody>${second}</tbody></table>`,
      ),
    ).toEqual([
      '| H | h |',
      '| --- | --- |',
      '| 1 | 2 |',
      '| a | 3 |',
      '| a | 4 |',
      '| 5 | 6 |',
      '| 7 | 8 |',
    ]);
  });

  it('keeps source order where rows sit beside a section, and ends a rowspan at each', () => {
    const loose = rowsHtml([[['a', 'rowspan="5"'], '1'], ['2']]);
    const section = rowsHtml([['b', '3']]);
    const after = rowsHtml([['c', '4']]);
    expect(
      linesOf(`<table class="oj-table">${loose}<tbody>${section}</tbody>${after}</table>`),
    ).toEqual(['| a | 1 |', '| --- | --- |', '| a | 2 |', '| b | 3 |', '| c | 4 |']);
  });

  it('keeps each row of an overrunning header to the table’s columns', () => {
    // 02005R2073, Annex I, Table 2.2: a two-row header whose cells span three rows,
    // so the row holding the amendment marker starts under them.
    const rows: Cell[][] = [
      [
        ['Food category', 'rowspan="3"'],
        ['Sampling plan', 'colspan="2"'],
        ['Limits', 'colspan="2"'],
        ['Method', 'rowspan="3"'],
      ],
      ['n', 'c', 'm', 'M'],
      [['▼M2', 'colspan="6"']],
      ['Pasteurised milk', '5', '0', ['10 cfu/ml', 'colspan="2"'], 'EN ISO 21528-2'],
    ];
    expect(linesOf(ojTable(rows))).toEqual([
      '| Food category | Sampling plan | ← | Limits | ← | Method |',
      '| --- | --- | --- | --- | --- | --- |',
      '| Food category | n | c | m | M | Method |',
      '| Food category | ▼M2 | ← | ← | ← | Method |',
      '| Pasteurised milk | 5 | 0 | 10 cfu/ml | ← | EN ISO 21528-2 |',
    ]);
  });

  it('gives a row shorter than the table its missing cells at the end', () => {
    expect(linesOf(ojTable([['a'], ['b', 'c', 'd'], ['e', 'f']]))).toEqual([
      '| a |  |  |',
      '| --- | --- | --- |',
      '| b | c | d |',
      '| e | f |  |',
    ]);
  });

  it('leaves out a row without cells, which still counts as covered', () => {
    const rows: Cell[][] = [[], ['a', 'b'], [['x', 'rowspan="3"'], '1'], [], ['2'], ['y', '3']];
    expect(linesOf(ojTable(rows))).toEqual([
      '| a | b |',
      '| --- | --- |',
      '| x | 1 |',
      '| x | 2 |',
      '| y | 3 |',
    ]);
  });

  it('renders rowspan="1" and colspan="1" as if they were absent', () => {
    const plain: Cell[][] = [
      ['a', 'b'],
      ['c', 'd'],
    ];
    const spelled = plain.map((row) =>
      row.map((text): Cell => [text as string, 'rowspan="1" colspan="1"']),
    );
    expect(htmlToMarkdown(ojTable(spelled))).toBe(htmlToMarkdown(ojTable(plain)));
  });

  it('expands a table inside a merged cell from its own rows, and repeats it with the cell', () => {
    const inner = ojTable([
      [['PI', 'rowspan="2"'], 'positive'],
      ['ignition'],
      [['both', 'colspan="2"']],
    ]);
    const rows: Cell[][] = [['Note', 'Limit'], [[inner, 'rowspan="2"'], '1'], ['2']];
    expect(linesOf(ojTable(rows))).toEqual([
      '| Note | Limit |',
      '| --- | --- |',
      '| PI positive PI ignition both ← | 1 |',
      '| PI positive PI ignition both ← | 2 |',
    ]);
  });

  it('repeats a numbering layout and the markup inside a merged cell', () => {
    const point =
      '<table width="100%" border="0"><col width="4%"/><col width="96%"/><tbody><tr><td><p>(a)</p></td><td><p>point <b>one</b>; <a href="http://data.europa.eu/eli/reg/2016/1628/oj">the act</a></p></td></tr></tbody></table>';
    const rows: Cell[][] = [['Rule', 'n'], [[point, 'rowspan="2"'], '1'], ['2']];
    const cell = '(a) point **one**; [the act](http://data.europa.eu/eli/reg/2016/1628/oj)';
    expect(linesOf(ojTable(rows)).slice(2)).toEqual([`| ${cell} | 1 |`, `| ${cell} | 2 |`]);
  });

  it('expands a data table laid out inside a numbered point', () => {
    const table = ojTable([[['x', 'rowspan="2"'], '1'], ['2']]);
    const md = htmlToMarkdown(
      `<table border="0"><col width="4%"/><col width="96%"/><tbody><tr><td><p>7.</p></td><td><p>As follows:</p>${table}</td></tr></tbody></table>`,
    );
    expect(md).toBe('7\\. As follows:\n\n| x | 1 |\n| --- | --- |\n| x | 2 |');
  });

  it('writes a source ← as &larr;, which a merged column never is', () => {
    const rows: Cell[][] = [
      ['a', 'b', 'c'],
      ['←', ['x', 'colspan="2"']],
      [' ← ', 'to ←', '→'],
    ];
    const md = htmlToMarkdown(ojTable(rows));
    expect(md.split('\n').slice(2)).toEqual(['| &larr; | x | ← |', '| &larr; | to ← | → |']);
    // Both read as the arrow once rendered.
    expect(readCommonMark(md)).not.toContain('&larr;');
  });

  it('keeps a classless table a data table after a merged cell takes a row’s lead', () => {
    // No class, border, or widths: only the third row's first cell tells it from a numbering layout.
    const rows: Cell[][] = [
      ['1', 'x'],
      [['2', 'rowspan="2"'], 'y'],
      ['A long first cell', 'z'],
    ];
    expect(linesOf(`<table><tbody>${rowsHtml(rows)}</tbody></table>`)).toEqual([
      '| 1 | x |  |',
      '| --- | --- | --- |',
      '| 2 | y |  |',
      '| 2 | A long first cell | z |',
    ]);
  });
});

describe('bordered grids of a consolidated text (#262)', () => {
  const GRID: Cell[][] = [
    ['Bucket number', 'Credit quality', 'Sector', 'Risk weight'],
    ['1', 'All', 'Central government of Member States', '0,5 %'],
    ['2', ['Credit quality step 1 to 3', 'rowspan="2"'], 'Central government', '0,5 %'],
    ['3', 'Regional government or local authority', '1,0 %'],
  ];

  it('renders a bordered grid with a narrow first column as a table', () => {
    // 02013R0575-20260101, Article 383p, Table 1.
    expect(linesOf(consolidatedTable('1', ['5%', '16%', '76%', '3%'], GRID))).toEqual([
      '| Bucket number | Credit quality | Sector | Risk weight |',
      '| --- | --- | --- | --- |',
      '| 1 | All | Central government of Member States | 0,5 % |',
      '| 2 | Credit quality step 1 to 3 | Central government | 0,5 % |',
      '| 3 | Credit quality step 1 to 3 | Regional government or local authority | 1,0 % |',
    ]);
  });

  it('renders a bordered grid whose rows all lead with a marker, without widths', () => {
    const rows: Cell[][] = [
      ['1', 'one'],
      ['2', 'two'],
    ];
    expect(linesOf(consolidatedTable('1', [], rows))).toEqual([
      '| 1 | one |',
      '| --- | --- |',
      '| 2 | two |',
    ]);
  });

  it('flattens a borderless numbering layout, its merged cells included', () => {
    const rows: Cell[][] = [
      ['(a)', 'the first point;'],
      [['(b)', 'rowspan="2"'], 'the second point;'],
      ['its second line.'],
    ];
    expect(htmlToMarkdown(consolidatedTable('0', ['4%', '96%'], rows))).toBe(
      '(a) the first point;\n\n(b) the second point;\n\nits second line.',
    );
    expect(htmlToMarkdown(consolidatedTable('0', [], rows.slice(0, 2)))).toBe(
      '(a) the first point;\n\n(b) the second point;',
    );
  });

  it('flattens the borderless amendment history that opens a consolidated text', () => {
    const rows: Cell[][] = [
      [
        ['&#160;', 'rowspan="2"'],
        ['&#160;', 'rowspan="2"'],
        ['Official Journal', 'colspan="3"'],
      ],
      ['No', 'page', 'date'],
      ['►M1', 'COMMISSION REGULATION (EC) No 1441/2007', 'L 322', '12', '7.12.2007'],
    ];
    expect(htmlToMarkdown(consolidatedTable('0', ['5%', '67%', '9%', '6%', '11%'], rows))).toBe(
      'Official Journal\n\nNo page date\n\n►M1 COMMISSION REGULATION (EC) No 1441/2007 L 322 12 7.12.2007',
    );
  });

  it('flattens a layout’s rows in source order where they sit beside a section', () => {
    const md = htmlToMarkdown(
      `<table border="0"><col width="4%"/><col width="96%"/>${rowsHtml([['(a)', 'first;']])}<tbody>${rowsHtml([['(b)', 'second;']])}</tbody></table>`,
    );
    expect(md).toBe('(a) first;\n\n(b) second;');
  });
});

describe('the GFM a data table is written as', () => {
  it('escapes every pipe, so a value holding several stays in its cell', () => {
    const md = htmlToMarkdown(
      ojTable([
        ['a | b | c', 'd'],
        ['e\\|f', '|'],
      ]),
    );
    expect(md).toBe('| a \\| b \\| c | d |\n| --- | --- |\n| e\\\\\\|f | \\| |');
    expect(readCommonMark(md)).toContain('a | b | c');
    expect(readCommonMark(md)).toContain('e\\|f');
  });

  it('writes the blocks and line breaks inside a cell on one line, a space between', () => {
    const cell =
      'first<br/>second</p><p>third</p><ul><li>fourth</li><li>fifth</li></ul><p>sixth\n\n  seventh';
    expect(linesOf(ojTable([['h'], [[cell, '']]]))).toEqual([
      '| h |',
      '| --- |',
      '| first second third fourth fifth sixth seventh |',
    ]);
  });

  it('keeps a caption above its table and text left outside any cell before it', () => {
    const rows = rowsHtml([['a', 'b']]);
    expect(
      htmlToMarkdown(
        `<table class="oj-table"><caption>Limit\nvalues</caption><tbody>${rows}</tbody></table>`,
      ),
    ).toBe('__Limit values__\n| a | b |\n| --- | --- |');
    expect(htmlToMarkdown(`<table class="oj-table"><tbody>Loose text${rows}</tbody></table>`)).toBe(
      'Loose text\n\n| a | b |\n| --- | --- |',
    );
  });

  it('writes nothing for a data table without a cell', () => {
    expect(
      htmlToMarkdown('<p>Before.</p><table class="oj-table"><tbody><tr/></tbody></table>'),
    ).toBe('Before.');
  });

  it('keeps a row of empty cells', () => {
    expect(
      linesOf(
        ojTable([
          ['a', 'b'],
          ['&#160;', ''],
        ]),
      ),
    ).toEqual(['| a | b |', '| --- | --- |', '|  |  |']);
  });
});

describe('conversion time of a data table', () => {
  const ROW = '<tr><td>1</td><td>2</td></tr>';
  const CELL = '<td colspan="1000" rowspan="65534">x</td>';
  const table = (rows: string) => `<table class="oj-table"><tbody>${rows}</tbody></table>`;

  it.each([
    ['plain rows', (n: number) => table(ROW.repeat(n / ROW.length))],
    [
      'rows under one merged cell',
      (n: number) =>
        table(`<tr><td rowspan="65534">x</td><td>1</td></tr>${ROW.repeat(n / ROW.length)}`),
    ],
    [
      'cells with the widest spans',
      (n: number) => table(`<tr>${CELL.repeat(n / CELL.length)}</tr>`),
    ],
    [
      'one line inside a cell',
      (n: number) => table(`<tr><td>${'§1 x'.repeat(n / 4)}\ny</td></tr>`),
    ],
    [
      'line breaks inside a cell',
      (n: number) => table(`<tr><td>${'a  \r\n'.repeat(n / 5)}</td></tr>`),
    ],
    ['spaces inside a cell', (n: number) => table(`<tr><td>a${' '.repeat(n)}b</td></tr>`)],
    ['pipes inside one cell', (n: number) => table(`<tr><td>${'| '.repeat(n / 2)}</td></tr>`)],
    [
      'nested tables',
      (n: number) => {
        const open = '<table class="oj-table"><tr><td rowspan="2">x';
        const close = '</td></tr></table>';
        const depth = Math.min(100, n / (open.length + close.length));
        const nest = open.repeat(depth) + close.repeat(depth);
        return `<div>${nest.repeat(Math.max(1, n / nest.length))}</div>`;
      },
    ],
  ])(
    'grows linearly: %s',
    (_name, build) =>
      expectLinearScaling((n) => {
        const html = build(n);
        return () => htmlToMarkdown(html);
      }, 200),
    CPU_TIMED_TEST_TIMEOUT_MS,
  );
});
