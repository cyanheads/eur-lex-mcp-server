/**
 * @fileoverview Tests for the act citation facts (#169): the citation query (#173)
 * and the reader that turns its aggregates into the ELI, the Official Journal
 * reference, typed dates of effect, and transposition deadlines; and the query and
 * reader for the amending acts of a date-setting article (#188).
 * @module tests/services/act-citation.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  actAmendmentsQuery,
  actCitationQuery,
  dateAmendmentsQuery,
  fetchUnmergedAmendments,
  formatOjReference,
  isActCitationPartial,
  type OjFacts,
  readActCitation,
  readDateAmendments,
  readUnmergedAmendments,
} from '@/services/cellar-sparql/act-citation.js';
import { CellarSparqlService } from '@/services/cellar-sparql/cellar-sparql-service.js';
import { endNotice, futureEnd } from '@/services/cellar-sparql/end-dates.js';
import { encodedComment } from '../fixtures/cellar-consolidations.js';
import {
  bestCpuMs,
  CPU_TIMED_TEST_TIMEOUT_MS,
  expectLinearReads,
  SYNC_CPU_TEST_TIMEOUT_MS,
} from '../helpers/cpu-time.js';

const COLLECTION = 'http://publications.europa.eu/resource/authority/document-collection/';
const FD_335 = 'http://publications.europa.eu/resource/authority/fd_335/';
const SERVED = 'http://publications.europa.eu/resource/cellar/served';
const ACT = 'http://publications.europa.eu/resource/cellar/act';

const issue = (date: string, collection: string, number: string, issueClass = 'R') => ({
  date,
  collection: `${COLLECTION}${collection}`,
  number,
  class: issueClass,
});
const facts = (over: Partial<OjFacts>): OjFacts => ({
  englishPages: [],
  originalPages: [],
  ...over,
});
const literal = (value: string) => ({ type: 'literal', value });

describe('formatOjReference', () => {
  it.each<[string, OjFacts, string | undefined]>([
    [
      'an OJ L issue with an English page range',
      facts({ issue: issue('2016-05-04', 'OJ-L', '119'), englishPages: ['0001|0088'] }),
      'OJ L 119, 4.5.2016, p. 1–88',
    ],
    [
      'a single page',
      facts({ issue: issue('2018-05-23', 'OJ-L', '127'), englishPages: ['0006|0006'] }),
      'OJ L 127, 23.5.2018, p. 6',
    ],
    [
      'a page_first with no page_last',
      facts({ issue: issue('2018-05-23', 'OJ-L', '127'), englishPages: ['0006|'] }),
      'OJ L 127, 23.5.2018, p. 6',
    ],
    [
      'an issue class other than R after the number',
      facts({ issue: issue('2016-12-09', 'OJ-L', '336', 'I'), englishPages: ['0001|0010'] }),
      'OJ L 336I, 9.12.2016, p. 1–10',
    ],
    [
      'an OJ C issue',
      facts({ issue: issue('2012-10-26', 'OJ-C', '326'), englishPages: ['0047|0390'] }),
      'OJ C 326, 26.10.2012, p. 47–390',
    ],
    [
      'the pre-1968 journal (OJ-P) carries no series letter, and pages fall back before 1973',
      facts({ issue: issue('1962-02-21', 'OJ-P', '013'), originalPages: ['0204|0211'] }),
      'OJ 13, 21.2.1962, p. 204–211',
    ],
    [
      'the 1952–1958 journal (OJ-A) carries no series letter either',
      facts({ issue: issue('1957-03-01', 'OJ-A', '31'), originalPages: ['0010|0012'] }),
      'OJ 31, 1.3.1957, p. 10–12',
    ],
    [
      'English pages win over the original-language ones before 1973',
      facts({
        issue: issue('1972-03-27', 'OJ-L', '73'),
        englishPages: ['0003|0004'],
        originalPages: ['0009|0010'],
      }),
      'OJ L 73, 27.3.1972, p. 3–4',
    ],
    [
      'from 1973 the original-language pages are never cited',
      facts({ issue: issue('2018-05-23', 'OJ-L', '127'), originalPages: ['0009|0009'] }),
      'OJ L 127, 23.5.2018',
    ],
    [
      'the widest range over several manifestations, compared as numbers',
      facts({ issue: issue('2016-05-04', 'OJ-L', '119'), englishPages: ['0009|0010', '10|0100'] }),
      'OJ L 119, 4.5.2016, p. 9–100',
    ],
    [
      // CELLAR records the Treaty of Nice (12001C) on page `s1`; it is OJ C 80, p. 1.
      'a non-numeric page is no page, so the range is omitted',
      facts({ issue: issue('2001-03-10', 'OJ-C', '80'), englishPages: ['s1|s1'] }),
      'OJ C 80, 10.3.2001',
    ],
    [
      'only the numeric pages of several manifestations make the range',
      facts({
        issue: issue('1991-12-31', 'OJ-C', '337'),
        englishPages: ['0A01|', '0003|0004', '0005|s9'],
      }),
      'OJ C 337, 31.12.1991, p. 3–5',
    ],
    [
      'an act-by-act OJ L publication',
      facts({
        act: { collection: `${COLLECTION}OJ-L`, date: '2024-07-12', year: '2024', number: '1689' },
      }),
      'OJ L, 2024/1689, 12.7.2024',
    ],
    [
      'an act-by-act OJ C publication names the series in the number',
      facts({
        act: { collection: `${COLLECTION}OJ-C`, date: '2024-04-29', year: '2024', number: '2664' },
      }),
      'OJ C, C/2024/2664, 29.4.2024',
    ],
    ['no publication', facts({}), undefined],
  ])('%s', (_label, input, expected) => {
    expect(formatOjReference(input)).toBe(expected);
  });
});

describe('readActCitation', () => {
  describe('annotated ends (#333)', () => {
    const read = (...entries: string[]) =>
      readActCitation({ endDates: literal(entries.join(' ')) }).end_dates;
    const at = (day: string, comment: string) => `${day}||${encodedComment(comment)}`;
    it('preserves the mixed repeal and partial end of 32006R1901 and each affected clause of 32017R0587', () => {
      const ends = read(
        at('2028-12-23', '{A/PAR} 32026R2648'),
        at('2028-12-23', '{FIN/VAL/PART} {ART} 54 {AI/PAR} 32026L2649'),
        at('2027-01-01', '{FIN/VAL/PART} {ANN} III {V} {ART} 19 {ET} 32025R1246'),
        at('2027-01-01', '{FIN/VAL/PART} {ART} 17.5 {V} {ART} 19 {ET} 32025R1246'),
        at('2027-01-01', '{FIN/VAL/PART} {ART} 17.5 {V} {ART} 19 {ET} 32025R1246'),
        '1001-01-01||',
        '1002-02-02||',
        '9999-12-31||',
      );
      expect(ends).toEqual([
        { date: '2027-01-01', type: 'partial_end', act: '32025R1246', provision: 'Annex III' },
        { date: '2027-01-01', type: 'partial_end', act: '32025R1246', provision: 'Article 17.5' },
        { date: '2028-12-23', type: 'partial_end', act: '32026L2649', provision: 'Article 54' },
        { date: '2028-12-23', type: 'repealed', act: '32026R2648' },
      ]);
      expect(futureEnd(ends, true, '2026-12-31')).toEqual({
        date: '2028-12-23',
        type: 'repealed',
        act: '32026R2648',
      });
      expect(futureEnd(ends, true, '2028-12-23')).toBeUndefined();
      expect(futureEnd(ends, false, '2026-12-31')).toBeUndefined();
      expect(futureEnd(ends, undefined, '2026-12-31')).toBeUndefined();
    });
    it('distinguishes links sharing a day and multiple acts in one comment', () => {
      const day = '2027-01-31';
      const ends = read(
        at(day, '{L} 32017D2074'),
        at(day, '{L} 32011D0072'),
        at(day, '{L} 32021D0060 {ET} 32021D0061 {ET} 32021D0065'),
      );
      expect(ends?.map((e) => e.act)).toEqual([
        '32011D0072',
        '32017D2074',
        '32021D0060',
        '32021D0061',
        '32021D0065',
      ]);
      expect(endNotice({ date: day, type: 'linked', act: '32017D2074' })).toContain(
        'links the recorded end of validity (2027-01-31) to 32017D2074',
      );
    });
    it('leaves out a reference clause and a term of office from the summary', () => {
      const ends = read(
        at('2027-01-31', '{FIN/MANDAT} {V} {ART} 1'),
        at('2027-01-10', '{FIN/VAL/PART} {V} 32025R2196 {ART} 79.2(a)'),
      );
      expect(ends).toEqual([
        { date: '2027-01-10', type: 'partial_end', act: '32025R2196' },
        { date: '2027-01-31', type: 'end_of_term' },
      ]);
      expect(futureEnd(ends, true, '2026-12-31')).toBeUndefined();
      expect(read('1001-01-01||', '1002-02-02||', '9999-12-31||')).toBeUndefined();
    });
    it.each([
      ['{A/PAR} {32014R0540}', { type: 'repealed', act: '32014R0540' }],
      ['{AI/PAR} 32024R1157', { type: 'implicitly_repealed', act: '32024R1157' }],
      ['{R/PAR} 32026H1801', { type: 'replaced', act: '32026H1801' }],
      ['{P/PAR} 32026D04900', { type: 'extended', act: '32026D04900' }],
      ['{L} 22022A0707(01)', { type: 'linked', act: '22022A0707(01)' }],
      [
        '{FIN/VAL/PART} {ANN} III {PT} 8 {AI/PAR} 32023R1230',
        { type: 'partial_end', act: '32023R1230', provision: 'Annex III Point 8' },
      ],
      ['{FIN/CAMP} {V} {ART} 7', { type: 'end_of_validity' }],
      ['', { type: 'end_of_validity' }],
    ])('reads %j', (comment, expected) => {
      expect(read(at('2027-01-01', comment))).toEqual([{ date: '2027-01-01', ...expected }]);
    });
    it.each([
      ['long digits', (n: number) => `{L} 32024R${'1'.repeat(n)}(0`],
      ['unclosed tokens', (n: number) => '{A|'.repeat(n / 3)],
      ['one terminal break', (n: number) => `{FIN/VAL/PART} {ART} ${'§1 x'.repeat(n / 4)}\ny`],
      ['breaks throughout', (n: number) => `{FIN/VAL/PART} {ART} ${'  \r\n'.repeat(n / 4)}1`],
    ] as const)(
      'reads %s linearly',
      async (_label, make) => {
        await expectLinearReads((n) => {
          const item = `2027-01-01||${encodeURIComponent(make(n))}`;
          return () => read(item);
        });
      },
      SYNC_CPU_TEST_TIMEOUT_MS,
    );
  });
  it('reads every fact from the aggregates CELLAR returns', () => {
    expect(
      readActCitation({
        eli: literal('http://data.europa.eu/eli/dir/2019/1937/oj'),
        datesOfEffect: literal(
          `2019-12-16|{EV|${FD_335}EV}|${encodedComment('{DATPUB} +20 {V} {ART} 28')}`,
        ),
        transposition: literal('2023-12-17 2021-12-17'),
        ojIssue: literal(`2019-11-26|${COLLECTION}OJ-L|305|R`),
        ojAct: literal('|||'),
        ojEnglishPages: literal('0017|0056'),
      }),
    ).toEqual({
      eli: 'http://data.europa.eu/eli/dir/2019/1937/oj',
      oj_reference: 'OJ L 305, 26.11.2019, p. 17–56',
      dates_of_effect: [{ date: '2019-12-16', type: 'entry_into_force', provision: 'Article 28' }],
      transposition_deadlines: ['2021-12-17', '2023-12-17'],
    });
  });

  it('returns no fact for the empty composites of an act that records none', () => {
    expect(
      readActCitation({
        datesOfEffect: literal('||'),
        transposition: literal(''),
        ojIssue: literal('|||'),
        ojAct: literal('|||'),
        ojEnglishPages: literal('|'),
        ojOriginalPages: literal('|'),
      }),
    ).toEqual({});
    expect(readActCitation(undefined)).toEqual({});
  });

  it('maps every fd_335 type, sorts by date then type, and keeps an unmapped or missing type out', () => {
    const codes = ['EV', 'MA', 'MA/PART', 'MA/PROV', 'PE', 'PE/PART'];
    const items = [
      ...codes.map((c) => `2020-01-01|{${c}|${FD_335}${encodeURIComponent(c)}}|`),
      `2019-06-01|{V|${FD_335}V}|`,
      // A code named like an Object.prototype member is not a type either.
      `2017-01-01|{constructor|${FD_335}x}|`,
      '2021-03-01||',
      // The same date and type twice reads as one entry.
      `2018-01-01|{EV|${FD_335}EV}|`,
      `2018-01-01|{EV|${FD_335}EV}|`,
    ];
    expect(readActCitation({ datesOfEffect: literal(items.reverse().join(' ')) })).toEqual({
      dates_of_effect: [
        { date: '2017-01-01' },
        { date: '2018-01-01', type: 'entry_into_force' },
        { date: '2019-06-01' },
        { date: '2020-01-01', type: 'entry_into_force' },
        { date: '2020-01-01', type: 'application' },
        { date: '2020-01-01', type: 'partial_application' },
        { date: '2020-01-01', type: 'provisional_application' },
        { date: '2020-01-01', type: 'takes_effect' },
        { date: '2020-01-01', type: 'takes_partial_effect' },
        { date: '2021-03-01' },
      ],
    });
  });

  it.each(['1001-01-01', '1002-02-02'])(
    'drops a %s date of effect and transposition deadline, keeping the real ones in order (#187)',
    (placeholder) => {
      expect(
        readActCitation({
          datesOfEffect: literal(
            [
              `${placeholder}|{MA|${FD_335}MA}|${encodedComment('{MA/PART} {V} {ART} 123.3(d) {ET} 123.3(e)')}`,
              `2021-05-26|{MA|${FD_335}MA}|${encodedComment('{V} {ART} 123.2')}`,
              `2017-05-25|{EV|${FD_335}EV}|${encodedComment('{DATPUB} +20 {V} {ART} 123.1')}`,
              `${placeholder}|{EV|${FD_335}EV}|`,
              `${placeholder}||`,
            ].join(' '),
          ),
          transposition: literal(`2027-12-31 ${placeholder} 2025-12-31`),
        }),
      ).toEqual({
        dates_of_effect: [
          { date: '2017-05-25', type: 'entry_into_force', provision: 'Article 123.1' },
          { date: '2021-05-26', type: 'application', provision: 'Article 123.2' },
        ],
        transposition_deadlines: ['2025-12-31', '2027-12-31'],
      });
    },
  );

  it('reports no dates of effect or deadlines when every value is a placeholder (#187)', () => {
    expect(
      readActCitation({
        datesOfEffect: literal(`1002-02-02|{EV|${FD_335}EV}| 1001-01-01|{MA|${FD_335}MA}|`),
        transposition: literal('1001-01-01 1002-02-02'),
      }),
    ).toEqual({});
  });

  it('keeps each deadline and each recorded clause without guessing missing references (#314)', () => {
    const raw = [
      '9999-12-31||',
      '1001-01-01||',
      '1002-02-02||',
      '2030-12-31||',
      `2028-08-02||${encodedComment('{V} {ART} 112.2 {ET} 112.5 {ET} 112.6 {ET} 112.7')}`,
      `2028-08-02||${encodedComment('{V} {ART} 112.2')}`,
      `2058-12-31||${encodedComment('{AU+TARD} {V} {ART} 5.2 {ET} {ART} 6')}`,
      `2027-01-01||${encodedComment('{V} {ART} 19.3 {ET} {32026L2727}')}`,
      `2026-03-01||${encodedComment('{V} {TEXTE}')}`,
    ];
    expect(readActCitation({ deadlines: literal(raw.join(' ')) })).toEqual({
      deadlines: [
        { date: '2026-03-01' },
        { date: '2027-01-01', provision: 'Article 19.3' },
        { date: '2028-08-02', provision: 'Article 112.2' },
        { date: '2028-08-02', provision: 'Article 112.5' },
        { date: '2028-08-02', provision: 'Article 112.6' },
        { date: '2028-08-02', provision: 'Article 112.7' },
        { date: '2030-12-31' },
        { date: '2058-12-31', provision: 'Article 5.2' },
        { date: '2058-12-31', provision: 'Article 6' },
      ],
    });
    expect(readActCitation({ deadlines: literal('1001-01-01|| 9999-12-31||') })).toEqual({});
  });

  it('prefers the act-by-act publication over an issue', () => {
    expect(
      readActCitation({
        ojIssue: literal(`2024-07-12|${COLLECTION}OJ-L|999|R`),
        ojAct: literal(`2024-07-12|${COLLECTION}OJ-L|2024|1689`),
      }).oj_reference,
    ).toBe('OJ L, 2024/1689, 12.7.2024');
  });

  it('falls back eli to the resource/eli/ owl:sameAs alias normalized to http://data.europa.eu/eli/ (#295)', () => {
    expect(
      readActCitation({
        eliAlias: literal('http://publications.europa.eu/resource/eli/reg/2023/1542/2026-11-11'),
      }),
    ).toEqual({ eli: 'http://data.europa.eu/eli/reg/2023/1542/2026-11-11' });

    expect(
      readActCitation({
        eli: literal('http://data.europa.eu/eli/reg/2023/1542/2026-11-11'),
        eliAlias: literal('http://publications.europa.eu/resource/eli/other/path'),
      }),
    ).toEqual({ eli: 'http://data.europa.eu/eli/reg/2023/1542/2026-11-11' });

    expect(
      readActCitation({
        eliAlias: literal('http://publications.europa.eu/resource/celex/02023R1542-20261111'),
      }),
    ).toEqual({});
  });

  it('keeps readActCitation free of partial flags and detects actHasCelex === "0" via isActCitationPartial (#299)', () => {
    const partialBinding = {
      actHasCelex: {
        type: 'literal',
        datatype: 'http://www.w3.org/2001/XMLSchema#integer',
        value: '0',
      },
      datesOfEffect: literal(`2026-12-24|{EV|${FD_335}EV}|`),
      transposition: literal(''),
      ojIssue: literal('|||'),
      ojAct: literal('|||'),
      ojEnglishPages: literal('|'),
    };
    const parsed = readActCitation(partialBinding);
    expect(parsed).toEqual({
      dates_of_effect: [{ date: '2026-12-24', type: 'entry_into_force' }],
    });
    expect(parsed).not.toHaveProperty('partialMetadata');
    expect(parsed).not.toHaveProperty('actHasCelex');
    expect(isActCitationPartial(partialBinding)).toBe(true);
    expect(isActCitationPartial({ actHasCelex: literal('1') })).toBe(false);
    expect(isActCitationPartial({})).toBe(false);
    expect(isActCitationPartial(undefined)).toBe(false);
  });
});

/** One `date|type|comment` item of the `?datesOfEffect` aggregate, as CELLAR returns it. */
const effectItem = (date: string, code: string, comment?: string) =>
  `${date}|{${code}|${FD_335}${encodeURIComponent(code)}}|${comment === undefined ? '' : encodedComment(comment)}`;
/** The dates of effect read from `items`. */
const datesOf = (...items: string[]) =>
  readActCitation({ datesOfEffect: literal(items.join(' ')) }).dates_of_effect;

describe('dates of effect: the provision and partial scope a comment names (#181)', () => {
  it.each<[string, string | undefined]>([
    ['{DATPUB} +20 {V} {ART} 113', 'Article 113'],
    ['{MA/PART} {V} {ART} 113(a)', 'Article 113(a)'],
    // CELLAR's numbering is kept: in an agreement 23.2 can be chapter 23, article 2.
    ['{DATPUB} +20 {V} {ART} 93.1', 'Article 93.1'],
    ['{V} {ART} 33.2(a)(ii)', 'Article 33.2(a)(ii)'],
    ['{V} {ART} 9.3.1', 'Article 9.3.1'],
    ['{V} {ART} 6a', 'Article 6a'],
    ['{V} {ART} 59(ga)', 'Article 59(ga)'],
    ['DEB/MANDAT {V} {ARTUNIQUE}', 'Sole article'],
    ['{V} {ANN}', 'Annex'],
    ['{V} {ANN} II', 'Annex II'],
    ['{DEB/CAMP} {V} {ANN} 2', 'Annex 2'],
    ['{DATPUB} + 1 {V} {PT} 3', 'Point 3'],
    ['{DATPUB}  +20  {V}   {ART}   113 ', 'Article 113'],
    // No single provision of the act: none is invented.
    ['{DATNOT}', undefined],
    ['{EXERC} 2012', undefined],
    ['{V} {TEXTE}', undefined],
    ['{V} {ART} 1 {ET} 2', undefined],
    ['{V} {ART} 1 {ET} {ANN}', undefined],
    ['{V} {373R1560}', undefined],
    [
      '{V} {ART} 4 {ET} {32005D1212(01)|http://publications.europa.eu/resource/celex/32005D1212%2801%29}',
      undefined,
    ],
    ['{V} {ART} 3 {JO} +2', undefined],
    ['{V} {ART} 9P1', undefined],
    ['{V} {ART} 2 {MA}', undefined],
    ['{V} {ART} 2 1', undefined],
    ['{V} {ART}', undefined],
    ['{V} {ART} II', undefined],
    ['{V} {ART} 1-2', undefined],
    ['{V} {ART} 16;', undefined],
    ['{V} {ART} 17.2.', undefined],
    ['{V} {ART} 1(abcde)', undefined],
    ['{V} {ART} 1(a', undefined],
    ['{V} {ART} 1(a)b', undefined],
    ['{V} {ART} 1()', undefined],
    ['{V} {ANN} 2x3', undefined],
    ['{V} {ARTUNIQUE} 2', undefined],
    ['{V} {CONSID}', undefined],
    ['{V} {ART} 33 {;} {V} {JO} {L} 189/98 {P} 44', undefined],
    ['{V} {V} 2.2', undefined],
    // Two see codes, each naming a whole clause: no single provision.
    ['{V} {ART} 2 {V} {ART} 3', undefined],
    // Codes are matched only as {CODE|uri} tokens, never as free text.
    ['V ART 2', undefined],
  ])('%s → %s', (comment, provision) => {
    expect(datesOf(effectItem('2020-01-01', 'EV', comment))).toEqual([
      { date: '2020-01-01', type: 'entry_into_force', ...(provision ? { provision } : {}) },
    ]);
  });

  it.each<[string, string, string]>([
    ['MA', '{MA/PART} {V} {ART} 113(a)', 'partial_application'],
    ['MA', '{V} {ART} 113', 'application'],
    // Only an application date turns partial; the comment never crosses categories.
    ['EV', '{MA/PART} {V} {ART} 2', 'entry_into_force'],
    ['MA/PROV', '{MA/PART} {V} {ART} 2', 'provisional_application'],
    ['PE', '{PE/PART} {V} {ART} 2', 'takes_effect'],
    ['MA', '{PE/PART} {V} {ART} 2', 'application'],
    ['MA/PART', '{V} {ART} 2', 'partial_application'],
    ['MA', 'MA/PART {V} {ART} 2', 'application'],
  ])('a %s date commented "%s" is %s', (code, comment, type) => {
    expect(datesOf(effectItem('2020-01-01', code, comment))?.[0]?.type).toBe(type);
  });

  it('decodes the comment, whose spaces and | the encoding hides from the item separators', () => {
    expect(datesOf(effectItem('2020-01-01', 'EV', 'DATς + 1 {V} {ART} 2'))).toEqual([
      { date: '2020-01-01', type: 'entry_into_force', provision: 'Article 2' },
    ]);
  });

  it('lists one entry per date, type, and provision', () => {
    expect(
      datesOf(
        effectItem('2020-01-01', 'MA', '{V} {ART} 10'),
        effectItem('2020-01-01', 'MA', '{V} {ART} 2'),
        // Another basis, the same provision: still one entry.
        effectItem('2020-01-01', 'MA', '{DATPUB} +3 {V} {ART} 2'),
        effectItem('2020-01-01', 'MA', '{V} {TEXTE}'),
        effectItem('2020-01-01', 'MA', '{MA/PART} {V} {ART} 2'),
        effectItem('2020-01-01', 'EV', '{DATPUB} +20 {V} {ART} 10'),
        '2020-01-01||',
      ),
    ).toEqual([
      { date: '2020-01-01', type: 'entry_into_force', provision: 'Article 10' },
      { date: '2020-01-01', type: 'application', provision: 'Article 2' },
      { date: '2020-01-01', type: 'application', provision: 'Article 10' },
      { date: '2020-01-01', type: 'application' },
      { date: '2020-01-01', type: 'partial_application', provision: 'Article 2' },
      { date: '2020-01-01' },
    ]);
  });

  it('32024R1689: the AI Act’s five dates, three of them partial', () => {
    expect(
      datesOf(
        effectItem('2027-08-02', 'MA', '{MA/PART} {V} {ART} 113(c)'),
        effectItem('2024-08-01', 'EV', '{DATPUB} +20 {V} {ART} 113'),
        effectItem('2025-08-02', 'MA', '{MA/PART} {V} {ART} 113(b)'),
        effectItem('2026-08-02', 'MA', '{V} {ART} 113'),
        effectItem('2025-02-02', 'MA', '{MA/PART} {V} {ART} 113(a)'),
      ),
    ).toEqual([
      { date: '2024-08-01', type: 'entry_into_force', provision: 'Article 113' },
      { date: '2025-02-02', type: 'partial_application', provision: 'Article 113(a)' },
      { date: '2025-08-02', type: 'partial_application', provision: 'Article 113(b)' },
      { date: '2026-08-02', type: 'application', provision: 'Article 113' },
      { date: '2027-08-02', type: 'partial_application', provision: 'Article 113(c)' },
    ]);
  });
});

describe('actCitationQuery', () => {
  /** The query's projection and its WHERE clause. */
  const parts = (query: string) => {
    const where = query.indexOf('WHERE {');
    return { select: query.slice(0, where), patterns: query.slice(where) };
  };

  it('types each entry-into-force date inside that date’s OPTIONAL, from the act', () => {
    expect(actCitationQuery(SERVED, ACT, '32016R0679')).toMatch(
      new RegExp(
        `OPTIONAL \\{\\s*<${ACT}> cdm:resource_legal_date_entry-into-force \\?entryIntoForceDate \\.\\s*OPTIONAL \\{[^{}]*annotatedTarget> \\?entryIntoForceDate ;[^{}]*type_of_date> \\?effectType \\.`,
      ),
    );
  });

  it('reads each typed date’s comment inside its axiom’s OPTIONAL and appends it encoded (#181)', () => {
    const query = actCitationQuery(SERVED, ACT, '32016R0679');
    expect(query).toMatch(
      /type_of_date> \?effectType \.\s*OPTIONAL \{ \?effectAxiom <http:\/\/publications\.europa\.eu\/ontology\/annotation#comment_on_date> \?effectComment \. \}\s*\}\s*\}/,
    );
    expect(query).toContain(
      'CONCAT(STR(?entryIntoForceDate), "|", COALESCE(STR(?effectType), ""), "|", COALESCE(ENCODE_FOR_URI(STR(?effectComment)), ""))',
    );
  });

  it('is one aggregate-only SELECT with no GROUP BY or LIMIT, so it returns one row (#173)', () => {
    const query = actCitationQuery(SERVED, ACT, '31962R0017');
    const { select, patterns } = parts(query);
    expect(query.trim().startsWith('SELECT')).toBe(true);
    expect(query.trim().endsWith('}')).toBe(true);
    expect(query).not.toContain('GROUP BY');
    expect(query).not.toContain('LIMIT');
    // Every projected column is an aggregate.
    expect(
      select
        .replace(/^\s*SELECT/, '')
        .replace(/\((?:MIN|GROUP_CONCAT)\(.*\) AS \?\w+\)/g, '')
        .trim(),
    ).toBe('');
    expect(select).toContain(
      `(MIN(IF(EXISTS { <${ACT}> cdm:resource_legal_id_celex ?_c . }, 1, 0)) AS ?actHasCelex)`,
    );
    expect(select).not.toContain(`<${SERVED}> cdm:resource_legal_id_celex`);
    // The ELI (literal and resource/eli/ alias) is the served work's; every other fact the act's.
    expect(patterns).toContain(`<${SERVED}> cdm:resource_legal_eli ?eliValue`);
    expect(patterns.split(`<${SERVED}>`)).toHaveLength(3);
  });

  it.each([
    ['31962R0017', true],
    ['11957E/TXT', true],
    ['31972R0001', true],
    [undefined, true],
    ['31973R0001', false],
    ['32016R0679', false],
  ])('%s joins the original-language pages: %s', (celex, joined) => {
    const { patterns, select } = parts(actCitationQuery(SERVED, ACT, celex));
    expect(patterns.includes('?ojOriginalFirst')).toBe(joined);
    // The projection never names a variable the patterns leave out.
    expect(select.includes('?ojOriginalFirst')).toBe(joined);
  });

  it('queries the served work’s resource/eli/ owl:sameAs alias beside cdm:resource_legal_eli (#295)', () => {
    const query = actCitationQuery(SERVED, ACT, '32023R1542');
    expect(query).toContain('(MIN(STR(?eliAliasValue)) AS ?eliAlias)');
    expect(query).toContain(`<${SERVED}> <http://www.w3.org/2002/07/owl#sameAs> ?eliAliasValue .`);
    expect(query).toContain(
      'FILTER(STRSTARTS(STR(?eliAliasValue), "http://publications.europa.eu/resource/eli/"))',
    );
  });
});

describe('amending acts of a date-setting article (#188)', () => {
  // Escaped for the pattern below, so a dot in a host or path matches only a dot.
  const OWL = RegExp.escape('http://www.w3.org/2002/07/owl#');
  const ANNOTATION = RegExp.escape('http://publications.europa.eu/ontology/annotation#');
  const AR = '{AR|http://publications.europa.eu/resource/authority/fd_370/AR} ';
  const query = dateAmendmentsQuery(ACT);

  it("reads the article locations of the act's amendment axioms, each with its amending act's CELEX", () => {
    expect(query).toMatch(
      new RegExp(
        `\\?(\\w+) <${OWL}annotatedTarget> <${RegExp.escape(ACT)}> ;\\s*<${OWL}annotatedProperty> cdm:resource_legal_amends_resource_legal ;\\s*<${OWL}annotatedSource> \\?amender ;\\s*<${ANNOTATION}reference_to_modified_location> \\?location \\.`,
      ),
    );
    expect(query).toContain(`FILTER(STRSTARTS(STR(?location), "${AR}"))`);
    expect(query).toContain('?amender cdm:resource_legal_id_celex ?amenderCelex .');
    expect(query).toMatch(/SELECT DISTINCT \?amenderCelex \?location\s+WHERE \{/);
    expect(query.split(`<${ACT}>`)).toHaveLength(2);
  });

  it('joins no date of effect and aggregates nothing, and carries no LIMIT for the service to cap', () => {
    // The form joining the dated comments to the amendments ran past 60 s on REACH and the AI Act.
    expect(query).not.toContain('resource_legal_date_entry-into-force');
    expect(query).not.toContain('comment_on_date');
    expect(query).not.toContain('GROUP');
    expect(query).not.toContain('OPTIONAL');
    expect(query).not.toContain('AS ?datesOfEffect)');
    // CellarSparqlService.query caps a top-level LIMIT at MAX_SPARQL_RESULTS (100);
    // the most article locations an act has is 1,404.
    expect(query).not.toMatch(/\bLIMIT\b/i);
  });

  /** A citation row whose `?datesOfEffect` aggregate carries `items`. */
  const citation = (...items: string[]) => ({ datesOfEffect: literal(items.join(' ')) });
  const row = (celex: string, location: string) => ({
    amenderCelex: literal(celex),
    location: literal(location),
  });

  it('matches a location equal to the article, or continuing with a space or a dot', () => {
    const dates = citation(
      effectItem('2099-02-01', 'EV', '{DATPUB} +20 {V} {ART} 5'),
      effectItem('2099-06-01', 'MA', '{MA/PART} {V} {ART} 5.2(a)'),
    );
    expect(
      readDateAmendments(
        [
          row('32099R0001', `${AR}5`),
          row('32099R0002', `${AR}5 PA 2`),
          row('32099R0003', `${AR}5.2 PTA (a)`),
          // A longer number, a lettered article, a zero-padded or compact number, another
          // article, and the token with no space before the number.
          row('32099R0009', `${AR}50`),
          row('32099R0009', `${AR}5a`),
          row('32099R0009', `${AR}05`),
          row('32099R0009', `${AR}05.2`),
          row('32099R0009', 'A5P2'),
          row('32099R0009', `${AR}15 PA 5`),
          row('32099R0009', `${AR.trimEnd()}5`),
        ],
        dates,
      ),
    ).toEqual([
      { celex: '32099R0001', articles: ['5'] },
      { celex: '32099R0002', articles: ['5'] },
      { celex: '32099R0003', articles: ['5'] },
    ]);
  });

  it('reads the article after the first {ART} code: its leading digits and an optional letter', () => {
    const dates = citation(
      effectItem('2024-08-01', 'EV', '{DATPUB} +20 {V} {ART} 113(c)'),
      effectItem('2021-05-26', 'MA', '{MA/PART} {V} {ART} 123.3(d) {ET} 123.3(e)'),
      // No {V} code: the comment still names the article.
      effectItem('2011-12-28', 'MA', '{MA/PART} {ART} 8P1'),
      effectItem('2020-01-01', 'MA', '{V} {ART} 6a'),
      effectItem('2020-02-01', 'MA', '{V} {ART} 7 {ET} {ART} 9'),
    );
    expect(
      readDateAmendments(
        [
          row('32099R0001', `${AR}113 PA 3 PTA (a)`),
          row('32099R0001', `${AR}123.3`),
          row('32099R0001', `${AR}8 PO 5 TXT`),
          row('32099R0001', `${AR}6a`),
          row('32099R0001', `${AR}7`),
          // Article 9 is the second {ART} of its comment; Article 6 is not 6a.
          row('32099R0002', `${AR}9`),
          row('32099R0002', `${AR}6 PA 1`),
        ],
        dates,
      ),
    ).toEqual([{ celex: '32099R0001', articles: ['6a', '7', '8', '113', '123'] }]);
  });

  it('keeps an article that opens with no digit whole, so only a location naming exactly it matches', () => {
    const dates = citation(
      effectItem('1995-01-01', 'EV', '{V} {ART} XV.1'),
      effectItem('1995-02-01', 'MA', '{V} {ART} II'),
    );
    expect(
      readDateAmendments(
        [
          row('31999R0001', `${AR}XV.1 PA 2`),
          row('31999R0001', `${AR}II.2`),
          row('31999R0002', `${AR}XV PA 1`),
          row('31999R0002', `${AR}III`),
        ],
        dates,
      ),
    ).toEqual([{ celex: '31999R0001', articles: ['II', 'XV.1'] }]);
  });

  it('takes no article from a placeholder-dated stage', () => {
    const dates = citation(
      effectItem('1001-01-01', 'MA', '{MA/PART} {ART} 8P1'),
      effectItem('1002-02-02', 'MA', '{V} {ART} 9'),
      effectItem('2011-12-28', 'EV', '{DATPUB} + 20 {V} {ART} 22'),
    );
    expect(
      readDateAmendments(
        [
          row('32024R1789', `${AR}8 PO 5 TXT`),
          row('32024R1789', `${AR}9`),
          row('32024R1106', `${AR}22 PA 1`),
        ],
        dates,
      ),
    ).toEqual([{ celex: '32024R1106', articles: ['22'] }]);
  });

  it('lists each amending act once in CELEX order, its articles distinct and in numeric order, and skips a row naming no CELEX or location', () => {
    const dates = citation(
      effectItem('2020-01-01', 'EV', '{V} {ART} 10'),
      effectItem('2020-02-01', 'MA', '{V} {ART} 2'),
      effectItem('2020-03-01', 'MA', '{V} {ART} 38'),
    );
    expect(
      readDateAmendments(
        [
          row('32025R2650', `${AR}38`),
          row('32020R0001', `${AR}10 PA 1`),
          row('32020R0001', `${AR}2`),
          row('32020R0001', `${AR}10.2`),
          row('32020R0001', `${AR}2`),
          row('32024R3234', `${AR}38 PA 2`),
          { location: literal(`${AR}38`) },
          { amenderCelex: literal('32021R0001') },
          { amenderCelex: literal('32021R0002'), location: literal('') },
        ],
        dates,
      ),
    ).toEqual([
      { celex: '32020R0001', articles: ['2', '10'] },
      { celex: '32024R3234', articles: ['38'] },
      { celex: '32025R2650', articles: ['38'] },
    ]);
  });

  it('is empty with no rows, no citation row, or no dates of effect', () => {
    const rows = [row('32020R0001', `${AR}2`)];
    expect(readDateAmendments([], citation(effectItem('2020-01-01', 'EV', '{V} {ART} 2')))).toEqual(
      [],
    );
    expect(readDateAmendments(rows, undefined)).toEqual([]);
    // CELLAR's aggregate for an act with no date of effect.
    expect(readDateAmendments(rows, citation('||'))).toEqual([]);
    expect(readDateAmendments(rows, citation(effectItem('2020-01-01', 'EV')))).toEqual([]);
  });
});

describe('unmerged amending acts on a current consolidated text (#217)', () => {
  const OWL = RegExp.escape('http://www.w3.org/2002/07/owl#');
  const ANNOTATION = RegExp.escape('http://publications.europa.eu/ontology/annotation#');
  const query = actAmendmentsQuery(ACT);

  const row = (
    celex: string,
    opts: { docDate?: string; eifDate?: string; effectCode?: string; rawType?: string } = {},
  ) => ({
    amendingCelex: literal(celex),
    ...(opts.docDate ? { docDate: literal(opts.docDate) } : {}),
    ...(opts.eifDate ? { eifDate: literal(opts.eifDate) } : {}),
    ...(opts.rawType
      ? { effectType: literal(opts.rawType) }
      : opts.effectCode
        ? { effectType: literal(`{${opts.effectCode}|${FD_335}${opts.effectCode}}`) }
        : {}),
  });

  it('queries incoming amends triples on the base act with optional dates and EV axiom, with no LIMIT', () => {
    expect(query).toMatch(
      /SELECT DISTINCT \?amendingCelex \?docDate \?eifDate \?effectType\s+WHERE \{/,
    );
    expect(query).toContain(`?amender cdm:resource_legal_amends_resource_legal <${ACT}> ;`);
    expect(query).toContain('cdm:resource_legal_id_celex ?amendingCelex .');
    expect(query).toContain('OPTIONAL { ?amender cdm:work_date_document ?docDate . }');
    expect(query).toMatch(
      new RegExp(
        `OPTIONAL \\{\\s*\\?amender cdm:resource_legal_date_entry-into-force \\?eifDate \\.\\s*OPTIONAL \\{\\s*\\?effectAxiom <${OWL}annotatedSource> \\?amender ;\\s*<${OWL}annotatedProperty> cdm:resource_legal_date_entry-into-force ;\\s*<${OWL}annotatedTarget> \\?eifDate ;\\s*<${ANNOTATION}type_of_date> \\?effectType \\.`,
      ),
    );
    expect(query).not.toMatch(/\bLIMIT\b/i);
    expect(query).not.toContain('GROUP BY');
    expect(query).not.toContain('?amenderCelex');
  });

  it('prefers earliest real EV over retroactive MA, later MA, untyped EIF, and work_date_document', () => {
    const rows = [
      // Retroactive MA (2025-01-01) before asOf, EV (2026-11-23) after asOf -> EV wins.
      row('32026R2382', { docDate: '2026-10-21', eifDate: '2025-01-01', effectCode: 'MA' }),
      row('32026R2382', { docDate: '2026-10-21', eifDate: '2026-11-23', effectCode: 'EV' }),
      // Merged staged act: EV equals asOf (2026-06-22), future MA (2028-06-22) must NOT trigger.
      row('32026R1168', { docDate: '2026-06-01', eifDate: '2026-06-22', effectCode: 'EV' }),
      row('32026R1168', { docDate: '2026-06-01', eifDate: '2028-06-22', effectCode: 'MA' }),
      // Multiple real EV dates -> earliest EV wins.
      row('32026R3000', { eifDate: '2026-12-20', effectCode: 'EV' }),
      row('32026R3000', { eifDate: '2026-11-01', effectCode: 'EV' }),
    ];
    expect(readUnmergedAmendments(rows, '2026-06-22', '2026-12-05')).toEqual([
      { celex: '32026R3000', date: '2026-11-01', status: 'in_force' },
      { celex: '32026R2382', date: '2026-11-23', status: 'in_force' },
    ]);
  });

  it('falls back from EV to earliest real entry-into-force, then to earliest real work_date_document', () => {
    const rows = [
      // Placeholder EV dropped -> falls back to earliest real EIF (MA).
      row('32026R0100', { docDate: '2026-07-01', eifDate: '1001-01-01', effectCode: 'EV' }),
      row('32026R0100', { docDate: '2026-07-01', eifDate: '2026-09-15', effectCode: 'MA' }),
      row('32026R0100', { docDate: '2026-07-01', eifDate: '2027-01-01', effectCode: 'MA' }),
      // Untyped EIF -> used ahead of work_date_document.
      row('32026R0200', { docDate: '2026-07-05', eifDate: '2026-08-10T00:00:00Z' }),
      // Only placeholder EIF -> falls back to work_date_document.
      row('32026R0300', { docDate: '2026-10-02', eifDate: '1002-02-02', effectCode: 'EV' }),
      // No EIF at all -> falls back to earliest real work_date_document.
      row('32026R0400', { docDate: '2026-12-10' }),
      row('32026R0400', { docDate: '2026-12-06' }),
    ];
    expect(readUnmergedAmendments(rows, '2026-06-22', '2026-12-05')).toEqual([
      { celex: '32026R0200', date: '2026-08-10', status: 'in_force' },
      { celex: '32026R0100', date: '2026-09-15', status: 'in_force' },
      { celex: '32026R0300', date: '2026-10-02', status: 'in_force' },
      { celex: '32026R0400', date: '2026-12-06', status: 'pending' },
    ]);
  });

  it('omits amending acts with only placeholder, malformed, or missing dates, and skips rows with no CELEX', () => {
    const rows = [
      row('32026R9001', { docDate: '1001-01-01', eifDate: '1002-02-02', effectCode: 'EV' }),
      row('32026R9002', { docDate: '1002-02-02', eifDate: '1001-01-01', effectCode: 'MA' }),
      row('32026R9003'),
      row('32026R9004', { docDate: 'not-a-date', eifDate: '' }),
      { eifDate: literal('2026-10-01'), effectType: literal(`{EV|${FD_335}EV}`) },
      row('32026R1221', { eifDate: '2026-09-12', effectCode: 'EV' }),
    ];
    expect(readUnmergedAmendments(rows, '2026-06-26', '2026-12-05')).toEqual([
      { celex: '32026R1221', date: '2026-09-12', status: 'in_force' },
    ]);
  });

  it('enforces strict > consolidatedAsOf, classifies <= today as in_force and > today as pending, and sorts by date then CELEX', () => {
    const rows = [
      row('32026R0001', { eifDate: '2026-06-22', effectCode: 'EV' }), // == asOf -> excluded
      row('32026R0000', { eifDate: '2026-06-21', effectCode: 'EV' }), // < asOf -> excluded
      row('32026R0005', { eifDate: '2026-12-05', effectCode: 'EV' }), // == today -> in_force
      row('32026R0003', { eifDate: '2026-12-05', effectCode: 'EV' }), // == today -> in_force, sorts before R0005
      row('32026R0006', { eifDate: '2026-12-06', effectCode: 'EV' }), // > today -> pending
      row('32026R0004', { eifDate: '2026-12-06', effectCode: 'EV' }), // > today -> pending, sorts before R0006
    ];
    expect(readUnmergedAmendments(rows, '2026-06-22', '2026-12-05')).toEqual([
      { celex: '32026R0003', date: '2026-12-05', status: 'in_force' },
      { celex: '32026R0005', date: '2026-12-05', status: 'in_force' },
      { celex: '32026R0004', date: '2026-12-06', status: 'pending' },
      { celex: '32026R0006', date: '2026-12-06', status: 'pending' },
    ]);
    expect(readUnmergedAmendments(rows, '', '2026-12-05')).toEqual([]);
    expect(readUnmergedAmendments([], '2026-06-22', '2026-12-05')).toEqual([]);
  });

  it('fetchUnmergedAmendments returns checked amendments on success and degrades to unchecked on CELLAR McpError', async () => {
    const ctx = createMockContext();
    const ok = await fetchUnmergedAmendments(
      {
        query: vi
          .fn()
          .mockResolvedValue([row('32026R1743', { eifDate: '2026-08-16', effectCode: 'EV' })]),
      },
      ACT,
      '2025-04-14',
      '2026-12-05',
      ctx,
    );
    expect(ok).toEqual({
      kind: 'checked',
      amendments: [{ celex: '32026R1743', date: '2026-08-16', status: 'in_force' }],
    });

    const degraded = await fetchUnmergedAmendments(
      {
        query: vi
          .fn()
          .mockRejectedValue(
            serviceUnavailable('CELLAR SPARQL query timed out', { reason: 'sparql_timeout' }),
          ),
      },
      ACT,
      '2025-04-14',
      '2026-12-05',
      ctx,
    );
    expect(degraded).toEqual({ kind: 'unchecked' });
  });

  it('fetchUnmergedAmendments rethrows AbortError, aborted ctx.signal, RequestCancelled, and programmer errors', async () => {
    const abortCtx = createMockContext();
    await expect(
      fetchUnmergedAmendments(
        {
          query: vi
            .fn()
            .mockRejectedValue(new DOMException('The operation was aborted.', 'AbortError')),
        },
        ACT,
        '2025-04-14',
        '2026-12-05',
        abortCtx,
      ),
    ).rejects.toThrow(/aborted/);

    const cancelledCtx = createMockContext();
    await expect(
      fetchUnmergedAmendments(
        {
          query: vi
            .fn()
            .mockRejectedValue(
              new McpError(JsonRpcErrorCode.RequestCancelled, 'Request cancelled'),
            ),
        },
        ACT,
        '2025-04-14',
        '2026-12-05',
        cancelledCtx,
      ),
    ).rejects.toThrow(/cancelled/);

    const controller = new AbortController();
    controller.abort();
    const signaledCtx = createMockContext({ signal: controller.signal });
    await expect(
      fetchUnmergedAmendments(
        {
          query: vi
            .fn()
            .mockRejectedValue(
              serviceUnavailable('aborted mid-flight', { reason: 'sparql_timeout' }),
            ),
        },
        ACT,
        '2025-04-14',
        '2026-12-05',
        signaledCtx,
      ),
    ).rejects.toThrow(/aborted mid-flight/);

    const bugCtx = createMockContext();
    await expect(
      fetchUnmergedAmendments(
        { query: vi.fn().mockRejectedValue(new TypeError('unexpected programmer error')) },
        ACT,
        '2025-04-14',
        '2026-12-05',
        bugCtx,
      ),
    ).rejects.toThrow(TypeError);
  });

  /**
   * Through the actual service at the default 55 s budget, posting to a stubbed
   * CELLAR: the check ends at its own 10 s deadline, every attempt and backoff
   * together, so a CELLAR that does not answer it holds the document no longer.
   */
  describe('fetchUnmergedAmendments’s own deadline', () => {
    const START = new Date('2026-12-05T12:00:00Z').getTime();
    const AMENDED = [row('32026R1743', { eifDate: '2026-08-16', effectCode: 'EV' })];

    /** How CELLAR answers each request: rows or a gateway status after `afterMs`, or never. */
    type Answer = 'stall' | { rowsAfterMs: number } | { gatewayAfterMs: number };

    function stubCellar(plan: readonly Answer[]) {
      const fetchMock = vi.fn(
        (_url: string, init: { signal: AbortSignal }) =>
          new Promise((resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(init.signal.reason), {
              once: true,
            });
            const answer = plan[fetchMock.mock.calls.length - 1] ?? 'stall';
            if (answer === 'stall') return;
            const [response, afterMs] =
              'rowsAfterMs' in answer
                ? [
                    new Response(
                      JSON.stringify({ head: { vars: [] }, results: { bindings: AMENDED } }),
                    ),
                    answer.rowsAfterMs,
                  ]
                : [new Response('', { status: 502 }), answer.gatewayAfterMs];
            setTimeout(() => resolve(response), afterMs);
          }),
      );
      vi.stubGlobal('fetch', fetchMock);
      return fetchMock;
    }

    /** `pending`'s outcome, readable while the faked clock is still being advanced. */
    function track(pending: Promise<unknown>) {
      const outcome: { settled: boolean; value?: unknown } = { settled: false };
      pending.then(
        (value) => Object.assign(outcome, { settled: true, value }),
        (error: unknown) => Object.assign(outcome, { settled: true, error }),
      );
      return outcome;
    }

    const check = () =>
      fetchUnmergedAmendments(
        new CellarSparqlService({} as AppConfig, {} as StorageService, {
          cellarSparqlEndpoint: 'http://cellar.test/sparql',
          eurLexContentBaseUrl: 'http://content.test',
          sparqlQueryTimeoutMs: 55_000,
          maxSparqlResults: 100,
        }),
        ACT,
        '2025-04-14',
        '2026-12-05',
        createMockContext(),
      );

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      vi.setSystemTime(START);
      // Pins the retry ladder's jitter: backoffs of 1.5 s, 3 s, and 6 s.
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    it.each([
      ['sends no response', ['stall'], 1],
      ['fails every attempt slowly', [{ gatewayAfterMs: 6_000 }, { gatewayAfterMs: 6_000 }], 2],
    ] as const)(
      'reports the check unchecked at 10 s when CELLAR %s',
      async (_label, plan, requests) => {
        const fetchMock = stubCellar(plan);
        const outcome = track(check());

        await vi.advanceTimersByTimeAsync(9_999);
        expect(outcome.settled).toBe(false);

        await vi.advanceTimersByTimeAsync(1);
        expect(outcome).toEqual({ settled: true, value: { kind: 'unchecked' } });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(fetchMock).toHaveBeenCalledTimes(requests);
      },
    );

    it.each([
      ['answered just inside its deadline', [{ rowsAfterMs: 9_999 }], 9_999],
      [
        'answered by a retry inside its deadline',
        [{ gatewayAfterMs: 6_000 }, { rowsAfterMs: 2_000 }],
        9_500,
      ],
    ] as const)('reads the amending acts %s', async (_label, plan, settlesAtMs) => {
      stubCellar(plan);
      const outcome = track(check());

      await vi.advanceTimersByTimeAsync(settlesAtMs);

      expect(outcome).toEqual({
        settled: true,
        value: {
          kind: 'checked',
          amendments: [{ celex: '32026R1743', date: '2026-08-16', status: 'in_force' }],
        },
      });
    });
  });
});

/**
 * Upstream-sized aggregates the readers scan: a GROUP_CONCAT of page pairs or dates
 * is bounded only by what CELLAR returns. Each shape grows by doubling from 5k to
 * 320k characters; each size is checked before the next runs, and the full span
 * must stay far below quadratic (64× input, ratio < 256).
 */
describe('the citation readers scale linearly', () => {
  type Binding = Record<string, { type: string; value: string }>;
  // #181: the comment is decoded, its tokens reduced, and its tail read as a provision.
  const commentShapes = (
    [
      [
        'a comment on one long line ending in a break',
        (n) => `{V} {ART} ${'§1 x'.repeat(n / 4)}\ny`,
      ],
      ['a comment of breaks throughout', (n) => `{V} {ART} ${'  \r\n'.repeat(n / 4)}`],
      ['a comment of token openers with no closer', (n) => '{V|'.repeat(n / 3)],
      [
        'a comment of one token opener with a long unclosed tail',
        (n) => `{a|${'b|'.repeat(n / 2)}`,
      ],
      ['a comment of repeated see codes', (n) => '{V} '.repeat(n / 4)],
      ['a provision number of dotted parts', (n) => `{V} {ART} ${'1.'.repeat(n / 2)}1`],
      ['a provision number of subdivisions', (n) => `{V} {ART} 1${'(a)'.repeat(n / 3)}`],
      ['a provision number of one long digit run', (n) => `{V} {ART} ${'1'.repeat(n)}`],
    ] as [string, (n: number) => string][]
  ).map(([label, comment]): [string, (n: number) => Binding] => [
    label,
    (n) => ({ datesOfEffect: literal(effectItem('2020-01-01', 'MA', comment(n))) }),
  ]);
  const shapes: [string, (n: number) => Binding][] = [
    [
      'page pairs on one long line ending in a break',
      (n) => ({
        ojIssue: literal(`2016-05-04|${COLLECTION}OJ-L|119|R`),
        ojEnglishPages: literal(`${'§1 x'.repeat(n / 4)}\ny`),
      }),
    ],
    [
      'page pairs of breaks throughout',
      (n) => ({
        ojIssue: literal(`2016-05-04|${COLLECTION}OJ-L|119|R`),
        ojEnglishPages: literal('  \r\n'.repeat(n / 4)),
      }),
    ],
    [
      'zero-padded numeric pages',
      (n) => ({
        ojIssue: literal(`2016-05-04|${COLLECTION}OJ-L|119|R`),
        ojEnglishPages: literal(`${'0'.repeat(n)}1|${'0'.repeat(n)}`),
      }),
    ],
    [
      'dates of effect on one long line ending in a break',
      (n) => ({ datesOfEffect: literal(`${'§1 x'.repeat(n / 4)}\ny`) }),
    ],
    [
      'dates of effect of repeated openers with no closer',
      (n) => ({ datesOfEffect: literal(`2020-01-01|{${'{'.repeat(n)}`) }),
    ],
    ...commentShapes,
  ];

  /** `read` timed over `build(n)` at each size, checked before the next size runs. */
  const expectLinear = async (
    build: (n: number) => Binding,
    read: (binding: Binding) => unknown,
  ) => {
    const sizes = [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000];
    const times: number[] = [];
    for (const n of sizes) {
      const binding = build(n);
      const t = await bestCpuMs(() => read(binding));
      expect(t, `${t.toFixed(3)} ms at ${n}`).toBeLessThan(250);
      times.push(t);
    }
    const ratio = (times.at(-1) as number) / Math.max(times[0] as number, 0.01);
    expect(ratio, times.map((t) => t.toFixed(3)).join(', ')).toBeLessThan(256);
  };

  it.each(shapes)(
    '%s',
    (_label, build) => expectLinear(build, readActCitation),
    CPU_TIMED_TEST_TIMEOUT_MS,
  );

  // #188: the articles setting the dates are read from the same comments.
  const amendment = [
    {
      amenderCelex: literal('32099R0001'),
      location: literal('{AR|http://publications.europa.eu/resource/authority/fd_370/AR} 1'),
    },
  ];
  it.each(commentShapes)(
    'the date-setting articles of %s',
    (_label, build) => expectLinear(build, (binding) => readDateAmendments(amendment, binding)),
    CPU_TIMED_TEST_TIMEOUT_MS,
  );
});
