/** @fileoverview Notice-to-act actions and direct or joined judgments and orders (#310). */
import type { Context } from '@cyanheads/mcp-ts-core';
import { CellarSparqlService } from './cellar-sparql-service.js';
import { CASE_RESOURCE_NAMESPACE, joinedCaseTerms } from './joined-case.js';
import { celexPrefixTerms } from './keyword-match.js';
import { queryRequestChunks } from './request-chunks.js';
import type { WorkRelation } from './types.js';

/**
 * The predicates linking a notice to the act its case is about. CELLAR links about 3,870
 * notices up to early 2015 through the two `case-law_requests_*` predicates alone
 * (2026-12-29). A few rulings carry those too, so the edge also requires a notice.
 */
const actions = {
  preliminary_question: [
    'communication_case_new_submits_preliminary_question',
    'case-law_requests_interpretation',
  ],
  partial_annulment: ['communication_case_new_requests_partial_annulment_of'],
  failure_of_obligation: ['communication_case_new_requests_establishment_of_failure_of_obligation'],
  annulment: ['communication_case_new_requests_annulment_of', 'case-law_requests_annulment_of'],
  inapplicability: ['communication_case_new_requests_inapplicability'],
};
/** A request recorded on a notice, independent of its outcome. */
export type CaseAction = keyof typeof actions;
/** The action names exposed on a notice row. */
export const CASE_ACTIONS = Object.keys(actions) as CaseAction[];
/** Bind the same predicate on the edge and on its provision axiom. */
export const ACTION_VALUES = `VALUES (?actionPredicate ?action) { ${CASE_ACTIONS.flatMap((k) => actions[k].map((name) => `(cdm:${name}_resource_legal "${k}")`)).join(' ')} }`;

const noticeNumber = /^6(\d{4})([CTF])N(\d{4})/;
// The same prefix also names summaries (_SUM, _RES), notices (_INF) and corrigenda.
const rulingNumber = /^6(\d{4})([CTF])[JO](\d{4})(?:\(\d+\))?$/;
/**
 * Match direct CELEX prefixes (including numbered orders) and the case aliases used
 * by case search. Keep a reverse index because one ruling can join several notices
 * on this page. The joined work itself must be a judgment or order of that court.
 */
export async function readRulings(
  svc: Pick<CellarSparqlService, 'query'>,
  rows: readonly WorkRelation[],
  ctx: Context,
  timeoutMs: number,
) {
  const byAlias = new Map<string, Set<string>>();
  const notices = new Map<string, WorkRelation[]>();
  for (const row of rows) {
    const match = noticeNumber.exec(row.relatedCelexNumber ?? '');
    if (!match) continue;
    const [, year, court, number] = match;
    if (!year || !number || (court !== 'C' && court !== 'T' && court !== 'F')) continue;
    const key = year + court + number;
    notices.set(key, [...(notices.get(key) ?? []), row]);
    for (const term of joinedCaseTerms({ kind: 'case', court, number, year: Number(year) })) {
      const iri = CASE_RESOURCE_NAMESPACE + term.slice(5);
      const keys = byAlias.get(iri) ?? new Set();
      keys.add(key);
      byAlias.set(iri, keys);
    }
  }
  const build = (keys: readonly string[]) => {
    const aliases = [...byAlias]
      .filter(([, members]) => keys.some((k) => members.has(k)))
      .map(([iri]) => `case:${iri.slice(CASE_RESOURCE_NAMESPACE.length)}`);
    const terms = keys.flatMap((k) =>
      ['J', 'O'].map((letter) => `6${k.slice(0, 5)}${letter}${k.slice(5)}`),
    );
    return `PREFIX case: <${CASE_RESOURCE_NAMESPACE}>
SELECT DISTINCT ?ruling ?joinedCase WHERE {
  { ?decision cdm:resource_legal_id_celex ?ruling . ${celexPrefixTerms('?ruling', terms)} }
  UNION {
    VALUES ?joinedCase { ${aliases.join(' ')} }
    ?decision cdm:case-law_joins_case_court/<http://www.w3.org/2002/07/owl#sameAs>? ?joinedCase ;
      cdm:resource_legal_id_celex ?ruling .
  }
}`;
  };
  const found = new Map<string, Set<string>>();
  for (const b of await queryRequestChunks(svc, [...notices.keys()], build, ctx, { timeoutMs })) {
    const id = CellarSparqlService.bindingValue(b, 'ruling');
    const joined = CellarSparqlService.bindingValue(b, 'joinedCase');
    const m = id && rulingNumber.exec(id);
    if (!m || !id) continue;
    const keys = joined ? byAlias.get(joined) : [`${m[1]}${m[2]}${m[3]}`];
    for (const key of keys ?? []) {
      if (key[4] !== m[2]) continue;
      const list = found.get(key) ?? new Set();
      list.add(id);
      found.set(key, list);
    }
  }
  for (const [key, ids] of found)
    for (const row of notices.get(key) ?? []) row.rulings = [...ids].sort();
}
