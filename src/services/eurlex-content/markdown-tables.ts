/**
 * @fileoverview The data tables of a parsed EU act body, written as GFM tables.
 *
 * GFM has no merged cells and node-html-markdown reads neither `rowspan` nor
 * `colspan`, so {@link expandDataTable} first gives every row one cell per column
 * (#253): a cell merged down rows is repeated on each of them, and each further
 * column a cell is merged across holds `←`. Content is never repeated across
 * columns, where it would read as a value of each: a limit set on HC + NOx together
 * is not the limit of either.
 *
 * {@link createTableConverter} then writes the rows without alignment padding, which
 * would widen every cell of a column to its longest.
 * @module services/eurlex-content/markdown-tables
 */

import {
  NodeHtmlMarkdown,
  PostProcessResult,
  TranslatorCollection,
  type TranslatorConfigFactory,
} from 'node-html-markdown';
import { type HTMLElement, parse } from 'node-html-parser';
import { BLOCK_TAGS } from './block-tags.js';
import { directChildrenByTag, isTag } from './dom-elements.js';

/** What a column holds where a cell to its left is merged across it. */
const SAME_AS_LEFT = '←';

/** The largest `colspan` HTML reads; a larger one counts as this. */
const COLSPAN_MAX = 1000;

/** A cell on one row: the columns it covers there, and the rows left to it from there on. */
interface PlacedCell {
  cell: HTMLElement;
  column: number;
  rowsLeft: number;
  width: number;
}

/** A row's own cells, and every cell covering it, merged ones from above included, by column. */
interface PlacedRow {
  covering: PlacedCell[];
  own: PlacedCell[];
  row: HTMLElement;
}

/**
 * Rewrite a data table so each row holds one plain cell per column, in place. The
 * columns are those some cell starts in, so a span reaching past them adds none.
 * Tables nested in a cell must be expanded first, since the cell may be repeated.
 */
export function expandDataTable(table: HTMLElement): void {
  const rows = rowGroups(table).flatMap(placeCells);
  const columns = [...new Set(rows.flatMap(({ own }) => own.map(({ column }) => column)))];
  columns.sort((a, b) => a - b);
  for (const { row, own, covering } of rows) {
    // A row without a cell of its own repeats the rows above it at most.
    if (own.length > 0) fillRow(row, columns, covering, new Set(own));
  }
}

/**
 * Place the cells of one table section the way HTML does: each in the first column
 * no cell from above covers. A `rowspan` ends with its section, and a `colspan` at
 * the next cell from above, which keeps its column.
 */
function placeCells(rows: HTMLElement[]): PlacedRow[] {
  let fromAbove: PlacedCell[] = [];
  return rows.map((row) => {
    const own: PlacedCell[] = [];
    let column = 0;
    let next = 0;
    for (const cell of directCells(row)) {
      let taken = fromAbove[next];
      while (taken && taken.column <= column) {
        column = Math.max(column, taken.column + taken.width);
        taken = fromAbove[++next];
      }
      const colspan = Math.min(readSpan(cell, 'colspan') || 1, COLSPAN_MAX);
      own.push({
        cell,
        column,
        // A `rowspan` of 0 covers the rest of the section.
        rowsLeft: readSpan(cell, 'rowspan') || Number.POSITIVE_INFINITY,
        width: Math.min(colspan, (taken?.column ?? Number.POSITIVE_INFINITY) - column),
      });
      column += colspan;
    }
    const covering = [...fromAbove, ...own].sort((a, b) => a.column - b.column);
    fromAbove = covering
      .filter(({ rowsLeft }) => rowsLeft > 1)
      .map((placed) => ({ ...placed, rowsLeft: placed.rowsLeft - 1 }));
    return { row, own, covering };
  });
}

/** Read a span as HTML does: its leading digits, or 1 when it has none or is negative. */
function readSpan(cell: HTMLElement, attribute: 'colspan' | 'rowspan'): number {
  const span = Number.parseInt(cell.getAttribute(attribute) ?? '', 10);
  return span >= 0 ? span : 1;
}

/** Give a row one cell per column, of which its own cells are moved and the rest are new. */
function fillRow(
  row: HTMLElement,
  columns: readonly number[],
  covering: readonly PlacedCell[],
  own: ReadonlySet<PlacedCell>,
): void {
  const cells: HTMLElement[] = [];
  let next = 0;
  for (const column of columns) {
    let placed = covering[next];
    while (placed && placed.column + placed.width <= column) placed = covering[++next];
    if (!placed || placed.column > column) cells.push(newCell(''));
    else if (placed.column < column) cells.push(newCell(SAME_AS_LEFT));
    else if (own.has(placed)) cells.push(plainCell(placed.cell));
    else cells.push(placed.cell.clone() as HTMLElement);
  }
  const outside = row.childNodes.filter((node) => !(isTag(node, 'td') || isTag(node, 'th')));
  row.childNodes = [...outside, ...cells];
  for (const cell of cells) cell.parentNode = row;
}

function newCell(html: string): HTMLElement {
  return parse(`<td>${html}</td>`).firstChild as HTMLElement;
}

/**
 * A source cell without its spans, which are now written out. Text that is `←` alone
 * becomes the reference `&larr;`, so the arrow always marks a merged column.
 */
function plainCell(cell: HTMLElement): HTMLElement {
  for (const attribute of ['colspan', 'rowspan']) {
    if (cell.hasAttribute(attribute)) cell.removeAttribute(attribute);
  }
  if (cell.text.trim() === SAME_AS_LEFT) cell.set_content('&amp;larr;');
  return cell;
}

/** A table's own rows by section, those beside any section as sections of their own. */
function rowGroups(table: HTMLElement): HTMLElement[][] {
  const groups: HTMLElement[][] = [];
  let loose: HTMLElement[] | undefined;
  for (const child of directChildrenByTag(table, ['tbody', 'thead', 'tfoot', 'tr'])) {
    if (!isTag(child, 'tr')) {
      loose = undefined;
      groups.push(directChildrenByTag(child, ['tr']));
    } else if (loose) {
      loose.push(child);
    } else {
      loose = [child];
      groups.push(loose);
    }
  }
  return groups;
}

/** A table's own rows in source order, never a nested table's. */
export function directRows(table: HTMLElement): HTMLElement[] {
  return rowGroups(table).flat();
}

/** A row's own cells. */
export function directCells(row: HTMLElement): HTMLElement[] {
  return directChildrenByTag(row, ['td', 'th']);
}

/**
 * A node-html-markdown converter that writes a data table without padding, one line
 * per row. The blocks and line breaks inside a cell, a nested table's cells included,
 * read as spaces there.
 */
export function createTableConverter(): NodeHtmlMarkdown {
  const converter = new NodeHtmlMarkdown({}, { table: tableTranslator });
  converter.tableCellTranslators.set([...BLOCK_TAGS].join(','), { surroundingNewlines: 1 });
  converter.tableCellTranslators.set('br', { content: '\n', recurse: false });
  return converter;
}

/**
 * Writes one table from the text of its cells, each taken as it is translated rather
 * than split back out of a joined row, where a `|` of its own would end it.
 */
const tableTranslator: TranslatorConfigFactory = ({ visitor }) => {
  const rows: string[][] = [];
  let caption = '';
  const { tableCellTranslators } = visitor.instance;

  const cells = new TranslatorCollection();
  cells.set('td,th', {
    childTranslators: tableCellTranslators,
    postprocess: ({ content }) => {
      rows.at(-1)?.push(oneLine(content).replaceAll('|', '\\|'));
      return PostProcessResult.RemoveNode;
    },
  });
  const parts = new TranslatorCollection();
  parts.set('tr', () => {
    rows.push([]);
    return { childTranslators: cells };
  });
  parts.set('caption', {
    childTranslators: tableCellTranslators,
    postprocess: ({ content }) => {
      caption = oneLine(content);
      return PostProcessResult.RemoveNode;
    },
  });

  return {
    surroundingNewlines: 2,
    childTranslators: parts,
    postprocess: ({ content }) => {
      const [header, ...body] = rows.filter((row) => row.length > 0);
      // What the cells left behind is text the source puts outside any of them.
      const outside = oneLine(content);
      if (!header) return outside || PostProcessResult.RemoveNode;
      return [
        ...(outside ? [outside, ''] : []),
        ...(caption ? [`__${caption}__`] : []),
        rowLine(header),
        rowLine(header.map(() => '---')),
        ...body.map(rowLine),
      ].join('\n');
    },
  };
};

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function rowLine(cells: readonly string[]): string {
  return `| ${cells.join(' | ')} |`;
}
