/**
 * @fileoverview The HTML tags that lay out as blocks in a converted act body.
 * @module services/eurlex-content/block-tags
 */

/**
 * Tags node-html-markdown lays out as blocks, each separated from its neighbours
 * by a blank line — its own `defaultBlockElements`, less those chrome stripping
 * or the ignore list already removes.
 */
export const BLOCK_TAGS: ReadonlySet<string> = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'center',
  'dd',
  'dir',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hgroup',
  'hr',
  'li',
  'main',
  'menu',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'ul',
]);
