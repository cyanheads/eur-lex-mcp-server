/** @fileoverview Case number aliases shared by case search and lodged-case rulings. */
import type { CaseCourtLetter, ParsedCaseNumber } from './eli-resolution.js';

type ParsedCase = Extract<ParsedCaseNumber, { kind: 'case' }>;

/** Primary records and derivative notices indexed by court. */
export const CASE_NUMBER_DOCUMENT_LETTERS = {
  C: { primary: 'JOCPSTD', notices: 'ABN' },
  T: { primary: 'JOCT', notices: 'ABN' },
  F: { primary: 'JO', notices: 'ABN' },
} as const satisfies Record<CaseCourtLetter, { primary: string; notices: string }>;

/** Namespace of CELLAR case-number resource IRIs referenced by `cdm:case-law_joins_case_court`. */
export const CASE_RESOURCE_NAMESPACE = 'http://publications.europa.eu/resource/case/';

/**
 * Procedural suffixes observed on `/resource/case/{court}-{num}%2F{yy}…` targets of
 * `cdm:case-law_joins_case_court` across CELLAR (live survey, 2026-12-05: 381 suffixed
 * triples out of 9,318, led by `%20P` at 323). Enumerating them in `VALUES ?joinedCase`
 * lets an unsuffixed lookup such as `C-735/23` reach joined appeals filed under `C-735/23 P`.
 */
const JOINED_CASE_SUFFIXES = [
  '',
  '%20P',
  '%20PPU',
  '%20RENV',
  '%20DEP',
  '%20RX-II',
  '%20RENV-REC',
  '%20RENV%20II',
  '%20REC',
  '%20',
] as const;

/**
 * Prefixed `case:` IRIs that `cdm:case-law_joins_case_court` (directly or through
 * `owl:sameAs` on a `cdm:case_court` node) uses to name a secondary joined case (#219):
 * `celex%3A{CELEX}` and bare `{CELEX}` across the court's primary document letters, plus
 * `{court}-{num}%2F{yy}` (and single-digit `{y}` for 2000–2009) with the observed
 * procedural suffixes. Built strictly from parsed digits and static tables — never caller text.
 */
export function joinedCaseTerms({ court, year, number }: ParsedCase): string[] {
  const letters = [...CASE_NUMBER_DOCUMENT_LETTERS[court].primary];
  const rawNum = String(Number(number));
  const yearMod = year % 100;
  const yy = String(yearMod).padStart(2, '0');
  return [
    ...letters.map((letter) => `case:celex%3A6${year}${court}${letter}${number}`),
    ...letters.map((letter) => `case:6${year}${court}${letter}${number}`),
    ...JOINED_CASE_SUFFIXES.map((suffix) => `case:${court}-${rawNum}%2F${yy}${suffix}`),
    ...(yearMod < 10 ? [`case:${court}-${rawNum}%2F${yearMod}`] : []),
  ];
}
