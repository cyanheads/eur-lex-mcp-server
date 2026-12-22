/**
 * @fileoverview Marks the embedded images Markdown cannot carry (#255). EUR-Lex
 * serves formulas and figures as `<img src="data:…">`, which node-html-markdown
 * drops without a trace, so each is replaced in the DOM by a text marker naming what
 * stood there: `[Formula: image not shown]`.
 * @module services/eurlex-content/image-markers
 */

import { HTMLElement, TextNode } from 'node-html-parser';

/** The images node-html-markdown drops: it keeps an image whose source is a URL. */
const DATA_SOURCE_RE = /^data:/i;

/**
 * Replace every `data:` image under `node` with its marker, in place, and return how
 * many there were. Runs once chrome is stripped, so a masthead image is not counted,
 * and ahead of the layout-table pass, which reads a marker cell as plain text. Linear
 * in the body.
 */
export function markDataImages(node: HTMLElement): number {
  let count = 0;
  node.childNodes.forEach((child, i) => {
    if (!(child instanceof HTMLElement)) return;
    if (child.rawTagName?.toLowerCase() !== 'img') {
      count += markDataImages(child);
      return;
    }
    if (!DATA_SOURCE_RE.test(child.getAttribute('src') ?? '')) return;
    const marker = new TextNode('', node);
    marker.textContent = imageMarker(child.getAttribute('alt') ?? '');
    node.childNodes[i] = marker;
    count++;
  });
  return count;
}

/**
 * An image's marker, led by its alt text where that says more than "image". Brackets
 * in the alt text become parentheses, so {@link MARKER_RE} ends at the marker's own.
 */
function imageMarker(alt: string): string {
  const text = alt.replace(/\s+/g, ' ').replaceAll('[', '(').replaceAll(']', ')').trim();
  return text === '' || text.toLowerCase() === 'image'
    ? '[image not shown]'
    : `[${text}: image not shown]`;
}

/** A marker in converted Markdown, its brackets escaped. */
const MARKER_RE = /\\\[[^[\]]*image not shown\\\]/g;

/** Converted Markdown without its image markers, which leaves the words of the act itself. */
export function withoutImageMarkers(markdown: string): string {
  return markdown.replace(MARKER_RE, '');
}
