/**
 * @fileoverview Literal search over the visible text of a served body, with raw UTF-16 addresses.
 * @module services/eurlex-content/find-in-body
 */
import { TextNode } from 'node-html-parser';
import { codePointBoundary } from '@/utils/code-point-boundary.js';
import { type DocumentStructure, overlappingDeletedActs, RANK } from './act-structure.js';
import { BLOCK_TAGS } from './block-tags.js';
import type { FetchContentResult } from './eurlex-content-service.js';

/** Whole-body count and the requested page of addressable occurrences. */
export interface MatchPage {
  has_more: boolean;
  matches: { offset: number; excerpt: string; section?: string }[];
  matches_total: number;
}

const CONTEXT = 150;
const XML_BLOCKS = new Set([
  'alinea',
  'parag',
  'no.parag',
  'ti',
  'sti',
  'ti.art',
  'sti.art',
  'article',
  'recital',
  'item',
  'np',
  'no.p',
  'txt',
  'row',
  'entry',
  'cell',
  'title',
  'annex',
  'p',
  'br',
]);

/** Pair link labels with balanced inline destinations once, even on malformed nested openers. */
function links(text: string) {
  const labels: number[] = [];
  const parens: number[] = [];
  const ends = new Map<number, number>();
  const syntax = new Map<number, number>();
  for (let i = 0; i < text.length; i++) {
    switch (text[i]) {
      case '\\':
        i++;
        break;
      case '[':
        labels.push(i);
        break;
      case ']': {
        const start = labels.pop();
        if (start !== undefined && text[i + 1] === '(') ends.set(i + 1, start);
        break;
      }
      case '(':
        parens.push(i);
        break;
      case ')': {
        const open = parens.pop();
        if (open === undefined) break;
        const start = ends.get(open);
        if (start !== undefined) {
          syntax.set(start, start + 1);
          syntax.set(open - 1, i + 1);
        }
        break;
      }
    }
  }
  return syntax;
}

/**
 * One source position per visible UTF-16 unit. A decoded reference starts at
 * its ampersand. Inline tags contribute no space, block edges contribute one.
 */
function visible(source: string, format: FetchContentResult['format']) {
  const raw = new Uint32Array(source.length);
  const md = format === 'markdown';
  const syntax = md && source.includes('](') ? links(source) : undefined;
  // The legacy site writes a stray quote just before the closing > on some SVG icons.
  const tag = /<(\/?)([a-z][\w:.-]*(?=[\s/>])|[!?])(?:"[^"<]*"|'[^'<]*'|[^<>"'])*["']?>/iy;
  const tableDivider = /\|(?: --- \|)+(?=\n|$)/y;
  const entity = /&(?:#[xX][\da-fA-F]+|#\d+|[a-zA-Z][a-zA-Z\d]*);/y;
  const plain = /[^\s<&\\*_\x60~|#[\]!]+/uy;
  const spaces = /\s+/uy;
  let text = '';
  let spaceAt = 0;
  function space(i: number) {
    if (text.length !== spaceAt) {
      raw[text.length] = i;
      text += ' ';
      spaceAt = text.length;
    }
  }
  for (let i = 0; i < source.length; ) {
    const c = source.charAt(i);
    if (c === '<' && format !== 'text') {
      if (source.startsWith('<!--', i)) {
        const end = source.indexOf('-->', i + 4);
        if (end < 0) break;
        i = end + 3;
        continue;
      }
      tag.lastIndex = i;
      const token = tag.exec(source);
      if (token?.[2]) {
        const name = token[2].toLowerCase();
        if (
          format !== 'xml' &&
          !token[1] &&
          ['head', 'style', 'script', 'template'].includes(name)
        ) {
          const close = new RegExp(`</${name}\\s*>`, 'ig');
          close.lastIndex = tag.lastIndex;
          if (!close.test(source)) break;
          i = close.lastIndex;
          continue;
        }
        if (BLOCK_TAGS.has(name) || name === 'br' || (format === 'xml' && XML_BLOCKS.has(name)))
          space(i);
        i = tag.lastIndex;
        continue;
      }
    }
    if (md) {
      if (c === '|' && (i === 0 || source[i - 1] === '\n')) {
        tableDivider.lastIndex = i;
        if (tableDivider.test(source)) {
          i = tableDivider.lastIndex;
          continue;
        }
      }
      const skip = syntax?.get(i);
      if (skip !== undefined) {
        i = skip;
        continue;
      }
      if (c === '\\' && /[!-/:-@[-\x60{-~]/.test(source[i + 1] ?? '')) {
        raw[text.length] = i;
        text += source.charAt(i + 1);
        i += 2;
        continue;
      }
      if (
        c === '|' ||
        c === '*' ||
        c === '\x60' ||
        (c === '!' && syntax?.has(i + 1)) ||
        (c === '_' &&
          !(
            /[\p{L}\p{N}]/u.test(source[i - 1] ?? '') && /[\p{L}\p{N}]/u.test(source[i + 1] ?? '')
          )) ||
        (c === '#' && (i === 0 || source[i - 1] === '\n' || source[i - 1] === '#'))
      ) {
        if (c === '|') space(i);
        i++;
        continue;
      }
      if (source.startsWith('~~', i)) {
        i += 2;
        continue;
      }
    }
    if (c === '&' && format !== 'text') {
      entity.lastIndex = i;
      const match = entity.exec(source);
      if (match) {
        const decoded = new TextNode(match[0]).text;
        if (decoded !== match[0]) {
          if (/^\s+$/.test(decoded)) space(i);
          else {
            raw.fill(i, text.length, text.length + decoded.length);
            text += decoded;
          }
          i = entity.lastIndex;
          continue;
        }
      }
    }
    spaces.lastIndex = i;
    if (spaces.test(source)) {
      space(i);
      i = spaces.lastIndex;
      continue;
    }
    plain.lastIndex = i;
    const end = plain.test(source) ? plain.lastIndex : i + 1;
    const start = text.length;
    for (let p = i; p < end; p++) raw[start + (p - i)] = p;
    text += source.slice(i, end);
    i = end;
  }
  return { text, raw };
}

function fold(c: string) {
  if (c.length === 1 && c.charCodeAt(0) < 128) return c.toLowerCase();
  return c
    .normalize('NFD')
    .toLowerCase()
    .replace(/\p{M}/gu, '')
    .replace(/\p{Dash}/gu, '-')
    .replace(/[‘’‚‛ʼ‹›]/gu, "'")
    .replace(/[“”„‟«»]/gu, '"')
    .replace(/ς/g, 'σ');
}

/** All hits arrive in order. A rank stop can uncover an enclosing section. */
function sectionReader({ headings, boundaries, rankedBoundaries = [] }: DocumentStructure) {
  const active: { rank: number; label: string }[] = [];
  let h = 0,
    b = 0,
    r = 0;
  return (offset: number) => {
    while (true) {
      const heading = headings[h];
      const stop = rankedBoundaries[r];
      const end = boundaries[b] ?? Infinity;
      const at = Math.min(heading?.offset ?? Infinity, stop?.offset ?? Infinity, end);
      if (at > offset) return active.at(-1)?.label;
      if (at === end) {
        active.length = 0;
        b++;
        continue;
      }
      if (stop?.offset === at) {
        while ((active.at(-1)?.rank ?? -Infinity) >= stop.rank) active.pop();
        r++;
      } else if (heading) {
        const rank = heading.level ?? RANK[heading.kind];
        while ((active.at(-1)?.rank ?? -Infinity) >= rank) active.pop();
        active.push({ rank, label: heading.label });
        h++;
      }
    }
  };
}

/** Out-of-bounds means the matcher lost alignment with the visible text. */
function position(table: Uint32Array, index: number) {
  const value = table[index];
  if (value === undefined) throw new RangeError('Invalid search position.');
  return value;
}

/**
 * Count overlapping matches with a KMP prefix table. Only the last needle's
 * worth of visible positions and this page's excerpt ranges are needed.
 */
export function findInBody(
  source: string,
  format: FetchContentResult['format'],
  find: string,
  offset: number,
  limit: number,
  structure?: DocumentStructure,
) {
  const { text, raw } = visible(source, format);
  const needle = Array.from(find.replace(/\s+/gu, ' ').trim(), fold).join('');
  const prefix = new Uint32Array(needle.length);
  for (let i = 1, k = 0; i < needle.length; i++) {
    while (k && needle[k] !== needle[i]) k = position(prefix, k - 1);
    if (needle[k] === needle[i]) k++;
    prefix[i] = k;
  }
  const positions = new Uint32Array(needle.length);
  const page: MatchPage = { matches_total: 0, matches: [], has_more: false };
  const sectionAt = structure && sectionReader(structure);
  const ranges: { start: number; end: number }[] = [];
  let pos = 0,
    k = 0,
    last = -1,
    i = 0;
  for (const char of text) {
    const folded = fold(char);
    for (let j = 0; j < folded.length; j++) {
      positions[pos] = i;
      pos = (pos + 1) % needle.length;
      while (k && folded[j] !== needle[k]) k = position(prefix, k - 1);
      if (folded[j] !== needle[k]) continue;
      if (++k !== needle.length) continue;
      k = position(prefix, k - 1);
      const start = position(positions, pos);
      const at = position(raw, start);
      if (at === last) continue;
      last = at;
      page.matches_total++;
      if (at < offset) continue;
      if (page.matches.length === limit) {
        page.has_more = true;
        continue;
      }
      const left = codePointBoundary(text, Math.max(0, start - CONTEXT));
      const right = codePointBoundary(text, Math.min(text.length, i + char.length + CONTEXT));
      const section = sectionAt?.(at);
      page.matches.push({
        offset: at,
        excerpt: text.slice(left, right).trim(),
        ...(section ? { section } : {}),
      });
      if (structure?.deletedSpans)
        ranges.push({ start: position(raw, left), end: position(raw, right - 1) + 1 });
    }
    i += char.length;
  }
  const deletedActs =
    structure?.deletedSpans && overlappingDeletedActs(structure.deletedSpans, ranges);
  return { page, deletedActs };
}
