/**
 * @fileoverview Tag, paragraph style and child lookups over a parsed act body.
 * @module services/eurlex-content/dom-elements
 */

import { HTMLElement, type Node } from 'node-html-parser';

/** Word proposal exports use several spellings of the French recital style. */
export function hasRecitalStyle(classes: readonly string[]): boolean {
  return classes.some(
    (name) => name === 'ManualConsidrant' || name === 'Considrant' || name === 'Considerant',
  );
}

export function isTag(node: Node, tag: string): node is HTMLElement {
  return node instanceof HTMLElement && node.rawTagName?.toLowerCase() === tag;
}

/** An element's own children with one of `tags` (lower case), in source order. */
export function directChildrenByTag(node: HTMLElement, tags: readonly string[]): HTMLElement[] {
  return node.childNodes.filter(
    (child): child is HTMLElement =>
      child instanceof HTMLElement && tags.includes(child.rawTagName?.toLowerCase()),
  );
}
