/**
 * @fileoverview Attribute Virtuoso phrase refusals to the generated search
 * predicates that actually reached CELLAR, after folding and size checks.
 * @module services/cellar-sparql/search-phrase
 */

import { validationError } from '@cyanheads/mcp-ts-core/errors';

/** The second author predicate (national court name) repeats the same phrase. */
export const AUTHOR_MATCH = '?agentLabel bif:contains';
/** English title predicate shared by documents and cases. */
export const TITLE_MATCH = '?kwTitle bif:contains';

/**
 * Only generated queries use these markers. CELEX wildcards, joined-case
 * numbers and optional EuroVoc lookups are independent of these inputs.
 * XM028 can identify the rejected expression. XP371 never does.
 */
export function searchPhraseError(text: string, query: string) {
  const tooLong = text.startsWith('Virtuoso 22023 Error XP371: Free text expression too long');
  if (!tooLong && !text.startsWith('Virtuoso 37000 Error XM028:')) return;
  const [diagnostic, heading, quoted] = text.split('\n', 3);
  if (!tooLong && !diagnostic?.includes('phrase consists of noise words exclusively')) return;

  const keyword = query.includes(`${TITLE_MATCH} "`);
  const author = query.includes(`${AUTHOR_MATCH} "`);
  if (!keyword && !author) return;

  let field = keyword ? 'keyword' : 'author_institution';
  if (keyword && author) {
    field = 'keyword or author_institution';
    const encoding = '[ __enc "UTF-8" ] ';
    if (!tooLong && heading === 'in the following expression:' && quoted?.startsWith(encoding)) {
      const expression = quoted.slice(encoding.length);
      const titleMatch = query.includes(`${TITLE_MATCH} "${expression}"`);
      const authorMatch = query.includes(`${AUTHOR_MATCH} "${expression}"`);
      if (titleMatch !== authorMatch) field = titleMatch ? 'keyword' : 'author_institution';
    }
  }
  return validationError(
    tooLong
      ? 'CELLAR rejected a full-text expression as too long.'
      : 'CELLAR found no searchable words in a full-text expression.',
    {
      reason: 'invalid_search_phrase',
      retryable: false,
      recovery: { hint: tooLong ? `Shorten ${field}.` : `Use searchable words in ${field}.` },
    },
  );
}
