/**
 * @fileoverview The corrigenda CELLAR links to three acts through
 * `cdm:resource_legal_corrects_resource_legal`, with their dates and expression
 * languages as read live on 2026-12-18, and the rows the corrigenda query returns for
 * them: one per corrigendum and language, as CELLAR answers the ungrouped query.
 * @module tests/fixtures/cellar-corrigenda
 */

type Row = Record<string, { type: string; value: string; datatype?: string }>;

/** One corrigendum: its CELEX, its `work_date_document`, and its expression languages. */
export interface FixtureCorrigendum {
  celex: string;
  date?: string;
  /** CELLAR language authority codes (`DEU`), in the order CELLAR returned them. */
  languages: string[];
}

const ALL_24 = [
  'BUL',
  'CES',
  'DAN',
  'DEU',
  'ELL',
  'ENG',
  'EST',
  'FIN',
  'FRA',
  'GLE',
  'HRV',
  'HUN',
  'ITA',
  'LAV',
  'LIT',
  'MLT',
  'NLD',
  'POL',
  'POR',
  'RON',
  'SLK',
  'SLV',
  'SPA',
  'SWE',
];

/** The corrigenda of each act, keyed by the act's CELEX. */
export const CORRIGENDA: Record<string, FixtureCorrigendum[]> = {
  /** GDPR: one corrigendum in English, three in German. */
  '32016R0679': [
    { celex: '32016R0679R(01)', date: '2016-11-22', languages: ['DEU', 'EST', 'HUN', 'ITA'] },
    { celex: '32016R0679R(02)', date: '2018-05-23', languages: ALL_24 },
    {
      celex: '32016R0679R(03)',
      date: '2021-03-04',
      languages: [
        'CES',
        'DEU',
        'ELL',
        'FIN',
        'GLE',
        'HRV',
        'HUN',
        'ITA',
        'LIT',
        'NLD',
        'POL',
        'POR',
        'SLK',
        'SPA',
        'SWE',
      ],
    },
  ],
  /** AI Act: four corrigenda, none in English. */
  '32024R1689': [
    {
      celex: '32024R1689R(01)',
      date: '2025-10-09',
      languages: ['DEU', 'FRA', 'GLE', 'HUN', 'LIT', 'SLK', 'SLV', 'SPA', 'SWE'],
    },
    { celex: '32024R1689R(02)', date: '2025-12-19', languages: ['NLD', 'SLV'] },
    { celex: '32024R1689R(03)', date: '2026-03-27', languages: ['CES'] },
    { celex: '32024R1689R(04)', date: '2026-05-04', languages: ['SPA', 'NLD'] },
  ],
  /** The CMO regulation: thirty corrigenda, the most CELLAR records on one work. */
  '32013R1308': [
    { celex: '32013R1308R(01)', date: '2014-02-28', languages: ['POR'] },
    {
      celex: '32013R1308R(02)',
      date: '2014-06-27',
      languages: ALL_24.filter((code) => code !== 'NLD'),
    },
    { celex: '32013R1308R(03)', date: '2014-08-05', languages: ['HUN'] },
    { celex: '32013R1308R(04)', date: '2014-11-18', languages: ['SLV'] },
    { celex: '32013R1308R(05)', date: '2015-05-05', languages: ['HRV'] },
    { celex: '32013R1308R(06)', date: '2016-05-19', languages: ALL_24 },
    { celex: '32013R1308R(07)', date: '2016-06-18', languages: ['BUL'] },
    { celex: '32013R1308R(08)', date: '2016-07-15', languages: ['POR'] },
    { celex: '32013R1308R(09)', date: '2016-08-24', languages: ['EST'] },
    { celex: '32013R1308R(10)', date: '2017-02-09', languages: ['DEU'] },
    { celex: '32013R1308R(11)', date: '2017-04-05', languages: ['POL'] },
    { celex: '32013R1308R(12)', date: '2017-10-12', languages: ['HUN'] },
    { celex: '32013R1308R(13)', date: '2018-01-11', languages: ['SWE'] },
    { celex: '32013R1308R(14)', date: '2018-05-04', languages: ['POL'] },
    { celex: '32013R1308R(15)', date: '2018-08-09', languages: ['ELL'] },
    { celex: '32013R1308R(16)', date: '2019-10-01', languages: ['FRA'] },
    {
      celex: '32013R1308R(17)',
      date: '2020-01-03',
      languages: ['CES', 'HRV', 'ITA', 'LAV', 'MLT', 'RON', 'SLK', 'SPA'],
    },
    { celex: '32013R1308R(18)', date: '2020-01-29', languages: ['POR'] },
    { celex: '32013R1308R(19)', date: '2020-04-06', languages: ['DEU'] },
    { celex: '32013R1308R(20)', date: '2021-01-07', languages: ['FRA'] },
    { celex: '32013R1308R(21)', date: '2021-10-28', languages: ['SLV'] },
    { celex: '32013R1308R(22)', date: '2022-01-06', languages: ['EST', 'LAV', 'SLV'] },
    {
      celex: '32013R1308R(23)',
      date: '2022-07-22',
      languages: ['BUL', 'ELL', 'ITA', 'LIT', 'MLT', 'NLD', 'SPA', 'SWE'],
    },
    { celex: '32013R1308R(24)', date: '2023-04-13', languages: ['EST'] },
    { celex: '32013R1308R(25)', date: '2023-08-10', languages: ['MLT'] },
    { celex: '32013R1308R(26)', date: '2024-10-09', languages: ['POL'] },
    { celex: '32013R1308R(27)', date: '2025-05-16', languages: ['SPA'] },
    { celex: '32013R1308R(28)', date: '2025-10-10', languages: ['MLT'] },
    { celex: '32013R1308R(29)', date: '2025-11-27', languages: ['NLD'] },
    { celex: '32013R1308R(30)', date: '2026-03-13', languages: ['ITA'] },
  ],
};

const LANGUAGE = 'http://publications.europa.eu/resource/authority/language/';

/**
 * The rows CELLAR returns the corrigenda query for `corrigenda`: one per corrigendum
 * and expression language, its CELEX and date repeated on each, the language unbound
 * for a corrigendum with none. Reversed, so a reader that relies on CELLAR's row order
 * for its own order fails.
 */
export function corrigendaRows(corrigenda: readonly FixtureCorrigendum[]): Row[] {
  return corrigenda
    .flatMap(({ celex, date, languages }) => {
      const base: Row = {
        celex: {
          type: 'literal',
          datatype: 'http://www.w3.org/2001/XMLSchema#string',
          value: celex,
        },
        ...(date
          ? {
              date: {
                type: 'literal',
                datatype: 'http://www.w3.org/2001/XMLSchema#date',
                value: date,
              },
            }
          : {}),
      };
      return languages.length === 0
        ? [base]
        : languages.map((code) => ({
            ...base,
            language: { type: 'uri', value: `${LANGUAGE}${code}` },
          }));
    })
    .reverse();
}

/**
 * True for eurlex_get_document's corrigenda query (#242), keyed on one work; the
 * `corrected_by` relation query reads the same edge into `?relatedWork`.
 */
export function isCorrigendaQuery(sparql: string): boolean {
  return sparql.includes('?corrigendum cdm:resource_legal_corrects_resource_legal <');
}
