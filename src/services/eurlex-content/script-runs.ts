/**
 * @fileoverview Writes the superscripts and subscripts of a parsed EU act body as
 * plain text, so Markdown keeps them apart from the text beside them (#254): a
 * raised run as `^` plus the run, a lowered one as `_` plus the run (`1 × 10^12`,
 * `EL_BE`), in braces where the run holds a space or runs into a letter or digit
 * (`CO_{2}e`). A footnote reference and an ordinal ending already read correctly
 * flat ("the Council (1)", "1.o", "1er") and stay as they are.
 *
 * The marks go into the DOM ahead of the layout-table pass, so a run keeps them in a
 * marker cell read as plain text. What stands beside a run is decided on the text a
 * browser would lay out: whitespace collapsed across elements, block edges as breaks.
 * @module services/eurlex-content/script-runs
 */

import { HTMLElement, type Node, TextNode } from 'node-html-parser';
import { BLOCK_TAGS } from './block-tags.js';

/**
 * The class of a span set above or below the line: `oj-super`/`oj-sub` in Official
 * Journal acts, `superscript`/`subscript` in consolidated texts, and `coj-super` or
 * bare `super`/`sub` in case law.
 */
const SCRIPT_CLASS_RE = /^(?:c?oj-)?(super|sub)(?:script)?$/;

/** A block edge in the laid-out text: no text on one side is beside text on the other. */
const BREAK = '\0';

/**
 * A raised run that reads correctly flat, matched on up to two characters before it,
 * `^`, and the run: an ordinal ending after a digit or a period ("1er", "n.os"), the
 * `o` of a number sign ("n^o 167/2013"), the ending of a French title ("M^me"), and
 * an ordinal ending on a lone index letter ("the i^th obligor").
 */
const FLAT_RE =
  /(?:[\d.]\^(?:[oa]s?|[ºª]|(?:er|re|e|nde?|[eèi]?[eè]me|ère)s?|st|rd|th)|(?<!\p{L})(?:[nN]\^os?|M\^(?:e|me|lle)s?|\p{Ll}\^(?:th|i?[eè]me)))$/u;

/** Longest run {@link FLAT_RE} can match. */
const FLAT_MAX_CHARS = 5;

/** Whitespace opening a text node's source, as characters or references. Sticky. */
const LEADING_SPACE_RE = /(?:\s+|&nbsp;|&#160;|&#xa0;)*/iy;

/** A raised or lowered element, addressed by its extent in the laid-out text. */
interface ScriptRun {
  element: HTMLElement;
  /** End of the run in the laid-out text, its trailing space left out. */
  end: number;
  /** Position of the last space with text after it when the run closed. */
  lastInnerSpace: number;
  /** The first text after the run in its block. */
  next?: TextNode;
  /** The run enclosing this one. */
  parent: ScriptRun | undefined;
  raised: boolean;
  start: number;
}

/** Runs of one kind with nothing between them, which read as one. */
interface RunGroup {
  /** Whether a marked run sits inside, so the group needs braces to close. */
  holdsMark: boolean;
  runs: ScriptRun[];
}

/** Mark every raised and lowered run under `body`, in place. Linear in the body. */
export function markScriptRuns(body: HTMLElement): void {
  const { flow, runs } = layOut(body);
  const groups = groupRuns(runs);
  const groupOf = new Map(groups.flatMap((group) => group.runs.map((run) => [run, group])));
  /** Where a mark is written, so a run ending there is followed by it and not by a letter. */
  const markedAt = new Set<number>();
  // Last to first, so the runs inside and after a group are settled before it is.
  for (const group of groups.reverse()) {
    const first = group.runs[0] as ScriptRun;
    const last = group.runs.at(-1) as ScriptRun;
    const { start, parent, raised } = first;
    const { end } = last;
    const outer = parent && groupOf.get(parent);
    const repeatsParent = parent?.raised === raised && parent.start === start && parent.end === end;
    if (repeatsParent || (raised && readsFlat(flow, start, end))) {
      if (outer) outer.holdsMark ||= group.holdsMark;
      continue;
    }
    // A run ending with the one around it is followed by that one's closing brace.
    const closesOuter = outer?.runs.at(-1)?.end === end;
    const runsOn = !closesOuter && !markedAt.has(end) && /[\p{L}\p{N}]/u.test(flow.charAt(end));
    const braces = group.holdsMark || last.lastInnerSpace > start || runsOn;
    openRun(first.element, `${raised ? '^' : '_'}${braces ? '{' : ''}`);
    if (braces) closeRun(last.element);
    keepSpaceAfter(last);
    markedAt.add(start);
    if (outer) outer.holdsMark = true;
  }
}

/** A mark in converted Markdown, its opening brace in group 1, or a brace of the text's own. */
const MARK_RE = /(?:\^|\\_)(?!\\_|\s|$)(\{)?|[{}]/g;

/**
 * Converted Markdown with the marks of {@link markScriptRuns} taken out and each run
 * left flat ("K\_IRB" → "KIRB"), as a heading's title is reported. The act's own `^`
 * or `_` before a character reads as a mark too.
 */
export function flattenScriptMarks(markdown: string): string {
  /** Whether each brace still open belongs to a mark. */
  const open: boolean[] = [];
  return markdown.replace(MARK_RE, (token, brace: string | undefined) => {
    if (token === '}') return open.pop() ? '' : token;
    if (token === '{' || brace) open.push(token !== '{');
    return token === '{' ? token : '';
  });
}

/**
 * The text of `body` as a browser lays it out, whitespace collapsed and
 * {@link BREAK} at each block edge, with every run's extent in it, in document order.
 * An empty run and one holding a block are left out.
 */
function layOut(body: HTMLElement): { flow: string; runs: ScriptRun[] } {
  const pieces: string[] = [];
  const runs: ScriptRun[] = [];
  let length = 0;
  let lastChar = BREAK;
  let lastBreak = -1;
  let lastInnerSpace = -1;
  /** Runs closed since the last text. */
  let closed: ScriptRun[] = [];

  const write = (source: string) => {
    const collapsed = source.replace(/\s+/g, ' ');
    const text =
      collapsed.startsWith(' ') && (lastChar === ' ' || lastChar === BREAK)
        ? collapsed.slice(1)
        : collapsed;
    if (text === '') return;
    const space = text.trimEnd().lastIndexOf(' ');
    if (space !== -1) lastInnerSpace = length + space;
    else if (lastChar === ' ' && text !== ' ') lastInnerSpace = length - 1;
    pieces.push(text);
    length += text.length;
    lastChar = text.at(-1) as string;
  };
  const breakBlock = () => {
    pieces.push(BREAK);
    lastBreak = length++;
    lastChar = BREAK;
    closed = [];
  };
  const visit = (node: HTMLElement, parent: ScriptRun | undefined) => {
    for (const child of node.childNodes) {
      if (child instanceof TextNode) {
        for (const run of closed) run.next = child;
        if (closed.length > 0) closed = [];
        write(child.text);
      }
      if (!(child instanceof HTMLElement)) continue;
      const tag = child.rawTagName?.toLowerCase() ?? '';
      if (tag === 'br') write(' ');
      if (BLOCK_TAGS.has(tag)) {
        breakBlock();
        visit(child, parent);
        breakBlock();
        continue;
      }
      const raised = isRaised(child, tag);
      if (raised === undefined) {
        visit(child, parent);
        continue;
      }
      const run = { element: child, raised, parent, start: length, end: 0, lastInnerSpace: 0 };
      runs.push(run);
      visit(child, run);
      run.end = lastBreak >= run.start ? run.start : length - (lastChar === ' ' ? 1 : 0);
      run.lastInnerSpace = lastInnerSpace;
      closed.push(run);
    }
  };
  visit(body, undefined);

  const flow = pieces.join('');
  for (const run of runs) if (flow[run.start] === ' ') run.start++;
  return { flow, runs: runs.filter((run) => run.end > run.start) };
}

/** Whether an element raises its text, lowers it, or, undefined, does neither. */
function isRaised(element: HTMLElement, tag: string): boolean | undefined {
  if (tag === 'sup' || tag === 'sub') return tag === 'sup';
  if (tag !== 'span') return;
  for (const name of element.classList.value) {
    const script = SCRIPT_CLASS_RE.exec(name)?.[1];
    if (script) return script === 'super';
  }
  return;
}

/** Join each run to the one of its kind it directly follows in the same enclosing run. */
function groupRuns(runs: readonly ScriptRun[]): RunGroup[] {
  const groups: RunGroup[] = [];
  const latest = new Map<ScriptRun | undefined, RunGroup>();
  for (const run of runs) {
    const group = latest.get(run.parent);
    const previous = group?.runs.at(-1);
    if (group && previous?.raised === run.raised && previous.end === run.start) {
      group.runs.push(run);
      continue;
    }
    const opened = { runs: [run], holdsMark: false };
    latest.set(run.parent, opened);
    groups.push(opened);
  }
  return groups;
}

/**
 * Whether a raised run needs no mark: a footnote reference, which has parentheses
 * around it, or one of the endings of {@link FLAT_RE}. A letter straight after an
 * ending makes it something else: the `o` of `23^{o}C` is a degree sign.
 */
function readsFlat(flow: string, start: number, end: number): boolean {
  const before = flow.slice(Math.max(0, start - 2), start);
  const after = flow.slice(end, end + 2);
  if (before.trimEnd().endsWith('(') && after.trimStart().startsWith(')')) return true;
  if (end - start > FLAT_MAX_CHARS || /^\p{L}/u.test(after)) return false;
  return FLAT_RE.test(`${before}^${flow.slice(start, end)}`);
}

/** Write `mark` before the first visible content of a run. */
function openRun(element: HTMLElement, mark: string): void {
  const at = element.childNodes.findIndex((child) => !isBlank(child));
  const lead = element.childNodes[at];
  if (!(lead instanceof TextNode)) {
    element.childNodes.splice(at, 0, new TextNode(mark, element));
    return;
  }
  const { rawText } = lead;
  const from = leadingSpace(rawText);
  lead.rawText = `${rawText.slice(0, from)}${mark}${rawText.slice(from)}`;
}

/** Write the closing brace after the last visible content of a run. */
function closeRun(element: HTMLElement): void {
  const at = element.childNodes.findLastIndex((child) => !isBlank(child));
  const tail = element.childNodes[at];
  if (!(tail instanceof TextNode)) {
    element.childNodes.splice(at + 1, 0, new TextNode('}', element));
    return;
  }
  const { rawText } = tail;
  const to = rawText.trimEnd().length;
  tail.rawText = `${rawText.slice(0, to)}}${rawText.slice(to)}`;
}

/**
 * Keep the space between a marked run and text that opens with a line break, which
 * node-html-markdown drops: `^2` would otherwise run into the next word.
 */
function keepSpaceAfter(run: ScriptRun): void {
  if (run.next && /^[\r\n]/.test(run.next.rawText)) {
    run.next.rawText = ` ${run.next.rawText.trimStart()}`;
  }
}

/** Length of the whitespace opening a text node's source. */
function leadingSpace(rawText: string): number {
  LEADING_SPACE_RE.lastIndex = 0;
  LEADING_SPACE_RE.test(rawText);
  return LEADING_SPACE_RE.lastIndex;
}

function isBlank(node: Node): boolean {
  return node instanceof TextNode && leadingSpace(node.rawText) === node.rawText.length;
}
