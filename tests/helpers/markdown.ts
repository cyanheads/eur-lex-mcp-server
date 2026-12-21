/**
 * @fileoverview The Markdown text of a converted body, for tests that read nothing else
 * of what the conversion returns.
 * @module tests/helpers/markdown
 */

import { convertBody } from '@/services/eurlex-content/html-to-markdown.js';

export const htmlToMarkdown = (html: string): string => convertBody(html).markdown;
