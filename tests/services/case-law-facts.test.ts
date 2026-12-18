/**
 * @fileoverview Tests for the case-law facts reader: the query it sends for a set of
 * resolved works and how it reads CELLAR's rows back into sorted per-work facts.
 * @module tests/services/case-law-facts.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CASE_LAW_FACTS, fetchCaseLawFacts } from '@/services/cellar-sparql/case-law-facts.js';
import { CellarSparqlService } from '@/services/cellar-sparql/cellar-sparql-service.js';

type Row = Record<string, { type: string; value: string }>;

const AUTHORITY = 'http://publications.europa.eu/resource/authority/';
const CELLAR = 'http://publications.europa.eu/resource/cellar/';
/** 62021CJ0340's canonical work. */
const C_340_21 = `${CELLAR}c340-main`;
const OTHER = `${CELLAR}other-main`;

/** One row as CELLAR returns it: a work, the fact its arm binds, the code, and a label. */
function row(work: string, fact: string, code: string, label?: string): Row {
  return {
    work: { type: 'uri', value: work },
    fact: { type: 'literal', value: fact },
    code: { type: 'uri', value: code },
    ...(label ? { label: { type: 'literal', value: label } } : {}),
  };
}

/** A fake service answering every query with `rows`, recording each query. */
function serviceAnswering(rows: Row[]) {
  const query = vi.fn(async (_sparql: string) => rows);
  return { svc: { query }, query };
}

/** CELLAR refuses a SPARQL POST body over 8,192 bytes with HTTP 403. */
const BODY_LIMIT_BYTES = 8_192;
/** A work URI as CELLAR mints it: its namespace and a UUID. */
const indexedWork = (i: number) =>
  `${CELLAR}${String(i).padStart(8, '0')}-8b3f-11e3-8c37-01aa75ed71a1`;

function realService(): CellarSparqlService {
  return new CellarSparqlService({} as never, {} as never, {
    cellarSparqlEndpoint: 'http://cellar.test/sparql',
    eurLexContentBaseUrl: 'http://content.test',
    sparqlQueryTimeoutMs: 5_000,
    maxSparqlResults: 100,
  });
}

/**
 * CELLAR answering each batched request with one row per work its `VALUES` list names,
 * recording each request's body size and works, and when it was sent and answered:
 * each answer waits a macrotask, so requests sent together overlap.
 */
function stubCellar(rowFor: (uri: string) => Row) {
  const requests: { bytes: number; works: string[] }[] = [];
  const events: string[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    const query = init.body;
    const named = /VALUES \?work \{([^}]*)\}/.exec(query)?.[1] ?? '';
    const works = [...named.matchAll(/<([^>]+)>/g)].map(([, uri]) => uri ?? '');
    requests.push({ bytes: Buffer.byteLength(query, 'utf8'), works });
    events.push('sent');
    await new Promise((resolve) => setTimeout(resolve, 0));
    events.push('answered');
    const bindings = works.map(rowFor);
    return new Response(JSON.stringify({ head: { vars: [] }, results: { bindings } }));
  });
  return { requests, events };
}

/** A recorded value of a fact: its authority code below {@link AUTHORITY} and its English label. */
type Recorded = [fact: string, code: string, label?: string];

/**
 * CELLAR answering each facts request from `recordedFor(uri)`: the rows of the works its
 * `VALUES` list names, for the facts whose arm it sends, each work's rows in the order
 * recorded (reversed with `reverse`). Records each request's body, size, works, and the
 * facts it reads, and when it was sent and answered.
 */
function stubFactsCellar(
  recordedFor: (uri: string) => Recorded[],
  options: { reverse?: boolean } = {},
) {
  const requests: { body: string; bytes: number; works: string[]; facts: string[] }[] = [];
  const events: string[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    const body = init.body;
    const named = /VALUES \?work \{([^}]*)\}/.exec(body)?.[1] ?? '';
    const works = [...named.matchAll(/<([^>]+)>/g)].map(([, uri]) => uri ?? '');
    const facts = [...body.matchAll(/BIND\("(\w+)" AS \?fact\)/g)].map(([, fact]) => fact ?? '');
    requests.push({ body, bytes: Buffer.byteLength(body, 'utf8'), works, facts });
    events.push('sent');
    await new Promise((resolve) => setTimeout(resolve, 0));
    events.push('answered');
    const bindings = works.flatMap((uri) => {
      const recorded = recordedFor(uri).filter(([fact]) => facts.includes(fact));
      return (options.reverse ? recorded.toReversed() : recorded).map(([fact, code, label]) =>
        row(uri, fact, `${AUTHORITY}${code}`, label),
      );
    });
    return new Response(JSON.stringify({ head: { vars: [] }, results: { bindings } }));
  });
  return { requests, events };
}

/** The index of an {@link indexedWork} URI. */
const workIndex = (uri: string) => Number(uri.slice(CELLAR.length, CELLAR.length + 8));

/**
 * What CELLAR records for indexed work `i`, each work's rows grouped by fact in the
 * order the query's arms run: a repeated country and the provisional placeholder,
 * multi-valued procedure types, subjects on even works, a language with no EUR-Lex code.
 */
function recordedFacts(i: number): Recorded[] {
  return [
    ...(i % 5 === 0
      ? []
      : ([
          ['countries', 'country/DEU'],
          ['countries', 'country/AUT'],
          ['countries', 'country/DEU'],
          ...(i % 7 === 0 ? [['countries', 'country/OP_DATPRO']] : []),
        ] as Recorded[])),
    ...((i % 3 === 0
      ? [
          ['procedure_types', 'fd_100/PVOI%3DRJ', 'Appeal - unfounded'],
          ['procedure_types', 'fd_100/ANNU', 'Action for annulment'],
        ]
      : [['procedure_types', 'fd_100/PREJ', 'Reference for a preliminary ruling']]) as Recorded[]),
    ...((i % 2 === 0
      ? [['subjects', 'case-law-subject-matter/PDON', 'Protection of personal data']]
      : []) as Recorded[]),
    ['procedure_languages', 'language/ENG'],
    ...((i % 4 === 0 ? [['procedure_languages', 'language/ISL']] : []) as Recorded[]),
  ];
}

/** The facts eurlex_get_cases and eurlex_get_document report for {@link recordedFacts}(i). */
function reportedFacts(i: number): Record<string, string[]> {
  return {
    ...(i % 5 === 0 ? {} : { countries: ['AUT', 'DEU'] }),
    procedure_types:
      i % 3 === 0
        ? ['Action for annulment', 'Appeal - unfounded']
        : ['Reference for a preliminary ruling'],
    ...(i % 2 === 0 ? { subjects: ['Protection of personal data'] } : {}),
    procedure_languages: i % 4 === 0 ? ['EN', 'ISL'] : ['EN'],
  };
}

/** The facts of 62021CJ0340 (C-340/21) as CELLAR records them on its canonical work. */
const C_340_21_ROWS = [
  row(C_340_21, 'countries', `${AUTHORITY}country/BGR`),
  row(C_340_21, 'procedure_types', `${AUTHORITY}fd_100/PREJ`, 'Reference for a preliminary ruling'),
  row(
    C_340_21,
    'subjects',
    `${AUTHORITY}case-law-subject-matter/PDON`,
    'Protection of personal data',
  ),
  row(C_340_21, 'subjects', `${AUTHORITY}case-law-subject-matter/PRIN`, 'Principles of Union law'),
  row(C_340_21, 'procedure_languages', `${AUTHORITY}language/BUL`),
];

/**
 * The all-facts read eurlex_get_cases and eurlex_get_document send, pinned on the reader
 * as it stood before facts were selectable (#243): its text, its request count for a
 * 100-row page, and every work's facts with their key order.
 */
describe('the all-facts read (characterization, #243)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends the four-arm query text for a fixed set of works', async () => {
    const { svc, query } = serviceAnswering([]);

    await fetchCaseLawFacts(
      svc,
      [C_340_21, OTHER],
      ['countries', 'procedure_types', 'subjects', 'procedure_languages'],
      createMockContext(),
    );

    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[0]).toBe(`
SELECT ?work ?fact ?code ?label WHERE {
  VALUES ?work { <${C_340_21}> <${OTHER}> }
  {
    ?work cdm:case-law_originates_in_country ?code .
    BIND("countries" AS ?fact)
  } UNION {
    ?work cdm:case-law_has_type_procedure_concept_type_procedure ?code .
    BIND("procedure_types" AS ?fact)
    OPTIONAL { ?code skos:prefLabel ?label . FILTER(LANG(?label) = "en") }
  } UNION {
    ?work cdm:case-law_is-about_case-law-subject-matter ?code .
    BIND("subjects" AS ?fact)
    OPTIONAL { ?code skos:prefLabel ?label . FILTER(LANG(?label) = "en") }
  } UNION {
    ?work cdm:case-law_uses_procedure_language ?code .
    BIND("procedure_languages" AS ?fact)
  }
}`);
  });

  it('reads a 100-row page in two requests, every work its facts in arm order', async () => {
    const { requests } = stubFactsCellar((uri) => recordedFacts(workIndex(uri)));
    const works = Array.from({ length: 100 }, (_, i) => indexedWork(i));

    const facts = await fetchCaseLawFacts(
      realService(),
      works,
      CASE_LAW_FACTS,
      createMockContext(),
    );

    expect(requests).toHaveLength(2);
    expect(JSON.stringify([...facts])).toBe(
      JSON.stringify(works.map((uri, i) => [uri, reportedFacts(i)])),
    );
  });
});

describe('fetchCaseLawFacts', () => {
  it('sends no query for no works', async () => {
    const { svc, query } = serviceAnswering([]);

    expect(await fetchCaseLawFacts(svc, [], CASE_LAW_FACTS, createMockContext())).toEqual(
      new Map(),
    );
    expect(query).not.toHaveBeenCalled();
  });

  it('reads every fact of the works in one ungrouped query keyed by the distinct works', async () => {
    const { svc, query } = serviceAnswering([]);

    await fetchCaseLawFacts(svc, [C_340_21, OTHER, C_340_21], CASE_LAW_FACTS, createMockContext());

    expect(query).toHaveBeenCalledTimes(1);
    const sparql = query.mock.calls[0]?.[0] ?? '';
    expect(sparql).toContain(`VALUES ?work { <${C_340_21}> <${OTHER}> }`);
    // Labels are joined in English, inside the arms that report them and no other.
    const englishLabel =
      '\n    OPTIONAL { ?code skos:prefLabel ?label . FILTER(LANG(?label) = "en") }';
    for (const [predicate, fact, labelled] of [
      ['cdm:case-law_originates_in_country', 'countries', false],
      ['cdm:case-law_has_type_procedure_concept_type_procedure', 'procedure_types', true],
      ['cdm:case-law_is-about_case-law-subject-matter', 'subjects', true],
      ['cdm:case-law_uses_procedure_language', 'procedure_languages', false],
    ] as const) {
      expect(sparql).toContain(
        `?work ${predicate} ?code .\n    BIND("${fact}" AS ?fact)${labelled ? englishLabel : ''}\n  }`,
      );
    }
    expect(
      sparql.match(
        /OPTIONAL \{ \?code skos:prefLabel \?label \. FILTER\(LANG\(\?label\) = "en"\) \}/g,
      ),
    ).toHaveLength(2);
    // Seven arms (#237): the three after these four are pinned whole below.
    expect(sparql.match(/\} UNION \{/g)).toHaveLength(6);
    expect(sparql).not.toMatch(/GROUP BY|LIMIT|GROUP_CONCAT/);
  });

  it('reports 62021CJ0340 as CELLAR records it: BGR, a preliminary reference, two subjects, BG', async () => {
    const { svc } = serviceAnswering(C_340_21_ROWS);

    const facts = await fetchCaseLawFacts(svc, [C_340_21], CASE_LAW_FACTS, createMockContext());

    expect(facts.get(C_340_21)).toEqual({
      countries: ['BGR'],
      procedure_types: ['Reference for a preliminary ruling'],
      subjects: ['Principles of Union law', 'Protection of personal data'],
      procedure_languages: ['BG'],
    });
  });

  it('keeps each work its own facts, sorted and de-duplicated, every value of a multi-valued fact', async () => {
    const { svc } = serviceAnswering([
      row(OTHER, 'countries', `${AUTHORITY}country/NLD`),
      row(OTHER, 'countries', `${AUTHORITY}country/BEL`),
      row(OTHER, 'countries', `${AUTHORITY}country/GBR`),
      row(OTHER, 'countries', `${AUTHORITY}country/BEL`),
      row(OTHER, 'procedure_types', `${AUTHORITY}fd_100/PVOI%3DOB`, 'Appeal - successful'),
      row(OTHER, 'procedure_types', `${AUTHORITY}fd_100/ANNU`, 'Action for annulment'),
      row(OTHER, 'procedure_languages', `${AUTHORITY}language/ENG`),
      row(OTHER, 'procedure_languages', `${AUTHORITY}language/FRA`),
      ...C_340_21_ROWS,
    ]);

    const facts = await fetchCaseLawFacts(
      svc,
      [C_340_21, OTHER],
      CASE_LAW_FACTS,
      createMockContext(),
    );

    expect(facts.get(OTHER)).toEqual({
      countries: ['BEL', 'GBR', 'NLD'],
      procedure_types: ['Action for annulment', 'Appeal - successful'],
      procedure_languages: ['EN', 'FR'],
    });
    expect(facts.get(C_340_21)?.countries).toEqual(['BGR']);
  });

  it('leaves a fact CELLAR records nothing for absent, and a work with none out of the map', async () => {
    const { svc } = serviceAnswering([
      row(OTHER, 'procedure_types', `${AUTHORITY}fd_100/FONC%3DRF`, 'Staff cases - unfounded'),
    ]);

    const facts = await fetchCaseLawFacts(
      svc,
      [C_340_21, OTHER],
      CASE_LAW_FACTS,
      createMockContext(),
    );

    expect(facts.get(OTHER)).toEqual({ procedure_types: ['Staff cases - unfounded'] });
    expect(facts.get(OTHER)).not.toHaveProperty('countries');
    expect(facts.has(C_340_21)).toBe(false);
  });

  it('never reports the Provisional data placeholder in any fact', async () => {
    const { svc } = serviceAnswering([
      row(OTHER, 'countries', `${AUTHORITY}country/OP_DATPRO`),
      row(OTHER, 'countries', `${AUTHORITY}country/USA`),
      row(OTHER, 'procedure_types', `${AUTHORITY}fd_100/OP_DATPRO`, 'Provisional data'),
      row(OTHER, 'subjects', `${AUTHORITY}case-law-subject-matter/OP_DATPRO`, 'Provisional data'),
      row(OTHER, 'procedure_languages', `${AUTHORITY}language/OP_DATPRO`),
      row(
        C_340_21,
        'subjects',
        `${AUTHORITY}case-law-subject-matter/OP_DATPRO`,
        'Provisional data',
      ),
    ]);

    const facts = await fetchCaseLawFacts(
      svc,
      [C_340_21, OTHER],
      CASE_LAW_FACTS,
      createMockContext(),
    );

    // A third country is a recorded fact; the placeholder is not.
    expect(facts.get(OTHER)).toEqual({ countries: ['USA'] });
    expect(facts.has(C_340_21)).toBe(false);
  });

  it('reports the authority code of a value with no English label or no EUR-Lex language code', async () => {
    const { svc } = serviceAnswering([
      row(OTHER, 'procedure_types', `${AUTHORITY}fd_100/ANNU%3DXX`),
      row(OTHER, 'subjects', `${AUTHORITY}case-law-subject-matter/NEWCODE`),
      row(OTHER, 'procedure_languages', `${AUTHORITY}language/ISL`),
      row(OTHER, 'procedure_languages', `${AUTHORITY}language/GLE`),
    ]);

    const facts = await fetchCaseLawFacts(svc, [OTHER], CASE_LAW_FACTS, createMockContext());

    expect(facts.get(OTHER)).toEqual({
      procedure_types: ['ANNU%3DXX'],
      subjects: ['NEWCODE'],
      procedure_languages: ['GA', 'ISL'],
    });
  });

  it('maps every procedure language CELLAR records on case law to its EUR-Lex code', async () => {
    // The 24 values on primary records (live, 2026-11-03).
    const authorityCodes =
      'ENG FRA DEU ITA NLD SPA ELL POL POR BUL HUN RON DAN SWE CES FIN LIT LAV SLK SLV EST HRV MLT GLE';
    const { svc } = serviceAnswering(
      authorityCodes
        .split(' ')
        .map((code) => row(OTHER, 'procedure_languages', `${AUTHORITY}language/${code}`)),
    );

    const facts = await fetchCaseLawFacts(svc, [OTHER], CASE_LAW_FACTS, createMockContext());

    expect(facts.get(OTHER)?.procedure_languages).toEqual(
      'BG CS DA DE EL EN ES ET FI FR GA HR HU IT LT LV MT NL PL PT RO SK SL SV'.split(' '),
    );
  });

  // CELLAR refuses a SPARQL POST body over 8,192 bytes with HTTP 403.
  describe('the request size CELLAR accepts', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    const stubCountriesCellar = () =>
      stubCellar((uri) => row(uri, 'countries', `${AUTHORITY}country/AUT`));

    it('reads the facts of a full 100-row page in concurrent queries under the limit, every work once', async () => {
      const { requests, events } = stubCountriesCellar();
      const works = Array.from({ length: 100 }, (_, i) => indexedWork(i));

      const facts = await fetchCaseLawFacts(
        realService(),
        works,
        CASE_LAW_FACTS,
        createMockContext(),
      );

      expect(requests.length).toBeGreaterThan(1);
      for (const { bytes } of requests) expect(bytes).toBeLessThanOrEqual(BODY_LIMIT_BYTES);
      expect(requests.flatMap((r) => r.works).sort()).toEqual([...works].sort());
      // Every request is sent before any is answered.
      expect(events).toEqual([...requests.map(() => 'sent'), ...requests.map(() => 'answered')]);
      expect(facts.size).toBe(100);
      for (const uri of works) expect(facts.get(uri)).toEqual({ countries: ['AUT'] });
    });

    it('reads one work, as eurlex_get_document does, in one query', async () => {
      const { requests } = stubCountriesCellar();

      const facts = await fetchCaseLawFacts(
        realService(),
        [indexedWork(7)],
        CASE_LAW_FACTS,
        createMockContext(),
      );

      expect(requests).toEqual([{ bytes: expect.any(Number), works: [indexedWork(7)] }]);
      expect(facts.get(indexedWork(7))).toEqual({ countries: ['AUT'] });
    });
  });
});

/**
 * The facts a caller selects (#243): each one `UNION` arm of the table, in the table's
 * order, the English label joined only for the facts reported by label. The table's
 * mechanism is tested here once; each tool's tests prove only which facts it asks for.
 */
describe('fetchCaseLawFacts: the facts a caller selects (#243)', () => {
  const englishLabel =
    '\n    OPTIONAL { ?code skos:prefLabel ?label . FILTER(LANG(?label) = "en") }';

  it('lists every fact in the order a work entry reports them', () => {
    expect(CASE_LAW_FACTS).toEqual([
      'countries',
      'procedure_types',
      'subjects',
      'procedure_languages',
      'appeals',
      'declared_void_by',
      'confirmed_by',
    ]);
  });

  it('sends only the arms of the requested facts, in the table order, one label join for procedure_types', async () => {
    const { svc, query } = serviceAnswering(C_340_21_ROWS);

    const facts = await fetchCaseLawFacts(
      svc,
      [C_340_21, OTHER],
      ['procedure_types', 'countries', 'procedure_types'],
      createMockContext(),
    );

    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[0]).toBe(`
SELECT ?work ?fact ?code ?label WHERE {
  VALUES ?work { <${C_340_21}> <${OTHER}> }
  {
    ?work cdm:case-law_originates_in_country ?code .
    BIND("countries" AS ?fact)
  } UNION {
    ?work cdm:case-law_has_type_procedure_concept_type_procedure ?code .
    BIND("procedure_types" AS ?fact)${englishLabel}
  }
}`);
    // A row of a fact not asked for is not reported, whatever CELLAR answers.
    expect(facts.get(C_340_21)).toEqual({
      countries: ['BGR'],
      procedure_types: ['Reference for a preliminary ruling'],
    });
  });

  it.each([
    ['countries', 'cdm:case-law_originates_in_country', false],
    ['procedure_types', 'cdm:case-law_has_type_procedure_concept_type_procedure', true],
    ['subjects', 'cdm:case-law_is-about_case-law-subject-matter', true],
    ['procedure_languages', 'cdm:case-law_uses_procedure_language', false],
  ] as const)('reads %s alone in one arm, with no UNION', async (fact, predicate, labelled) => {
    const { svc, query } = serviceAnswering(C_340_21_ROWS);

    const facts = await fetchCaseLawFacts(svc, [C_340_21], [fact], createMockContext());

    const sparql = query.mock.calls[0]?.[0] ?? '';
    expect(sparql).toContain(
      `  {\n    ?work ${predicate} ?code .\n    BIND("${fact}" AS ?fact)${labelled ? englishLabel : ''}\n  }\n}`,
    );
    expect(sparql).not.toContain('UNION');
    expect(sparql.match(/skos:prefLabel/g) ?? []).toHaveLength(labelled ? 1 : 0);
    expect(Object.keys(facts.get(C_340_21) ?? {})).toEqual([fact]);
  });

  it('asks CELLAR nothing for no facts', async () => {
    const { svc, query } = serviceAnswering(C_340_21_ROWS);

    expect(await fetchCaseLawFacts(svc, [C_340_21], [], createMockContext())).toEqual(new Map());
    expect(query).not.toHaveBeenCalled();
  });

  it('keys only the works isSafeSparqlIri accepts, and sends no query when none is', async () => {
    const { svc, query } = serviceAnswering([]);

    await fetchCaseLawFacts(
      svc,
      [C_340_21, 'http://example.test/bad uri', OTHER, 'http://example.test/bad<uri>'],
      ['countries'],
      createMockContext(),
    );
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[0]).toContain(`VALUES ?work { <${C_340_21}> <${OTHER}> }`);

    query.mockClear();
    expect(
      await fetchCaseLawFacts(
        svc,
        ['http://example.test/bad uri', 'http://example.test/bad<uri>'],
        CASE_LAW_FACTS,
        createMockContext(),
      ),
    ).toEqual(new Map());
    expect(query).not.toHaveBeenCalled();
  });

  describe('the order and size of what CELLAR is sent', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("lists each work's facts in the table order, whatever order CELLAR returns its rows in", async () => {
      stubFactsCellar((uri) => recordedFacts(workIndex(uri)), { reverse: true });
      const works = Array.from({ length: 12 }, (_, i) => indexedWork(i));

      const facts = await fetchCaseLawFacts(
        realService(),
        works,
        CASE_LAW_FACTS,
        createMockContext(),
      );

      expect(JSON.stringify([...facts])).toBe(
        JSON.stringify(works.map((uri, i) => [uri, reportedFacts(i)])),
      );
    });

    it('fills each request to the limit instead of 50 works, every work once', async () => {
      const { requests } = stubFactsCellar((uri) => recordedFacts(workIndex(uri)));
      const works = Array.from({ length: 100 }, (_, i) => indexedWork(i));

      await fetchCaseLawFacts(
        realService(),
        works,
        ['countries', 'procedure_types', 'subjects', 'procedure_languages'],
        createMockContext(),
      );

      // 87 works of 82-character URIs fill 8,192 bytes with the four original arms.
      expect(requests.map((r) => r.works.length)).toEqual([87, 13]);
      expect(requests[0]?.bytes).toBe(BODY_LIMIT_BYTES);
      expect(requests.flatMap((r) => r.works)).toEqual(works);
    });

    it('reads every fact of a 100-row page in two requests, the first as full as the limit allows (#237)', async () => {
      const { requests } = stubFactsCellar((uri) => recordedFacts(workIndex(uri)));
      const works = Array.from({ length: 100 }, (_, i) => indexedWork(i));

      await fetchCaseLawFacts(realService(), works, CASE_LAW_FACTS, createMockContext());

      // All seven arms: 80 works of 82-character URIs, each 85 bytes in the VALUES list.
      expect(requests.map((r) => r.works.length)).toEqual([80, 20]);
      expect(requests[0]?.bytes).toBeLessThanOrEqual(BODY_LIMIT_BYTES);
      expect((requests[0]?.bytes ?? 0) + 85).toBeGreaterThan(BODY_LIMIT_BYTES);
      expect(requests.every((r) => r.facts.length === 7)).toBe(true);
      expect(requests.flatMap((r) => r.works)).toEqual(works);
    });

    it('reads the countries and procedure types of 158 works, a relations page, in two requests', async () => {
      const { requests } = stubFactsCellar((uri) => recordedFacts(workIndex(uri)));
      const works = Array.from({ length: 158 }, (_, i) => indexedWork(i));

      const facts = await fetchCaseLawFacts(
        realService(),
        works,
        ['countries', 'procedure_types'],
        createMockContext(),
      );

      expect(requests.map((r) => r.works.length)).toEqual([90, 68]);
      for (const { bytes, facts: sent } of requests) {
        expect(bytes).toBeLessThanOrEqual(BODY_LIMIT_BYTES);
        expect(sent).toEqual(['countries', 'procedure_types']);
      }
      expect(facts.get(indexedWork(3))).toEqual({
        countries: ['AUT', 'DEU'],
        procedure_types: ['Action for annulment', 'Appeal - unfounded'],
      });
      expect(facts.get(indexedWork(5))).toEqual({
        procedure_types: ['Reference for a preliminary ruling'],
      });
    });

    it('sends six requests at a time past a first round, each answered before the next round starts', async () => {
      const { requests, events } = stubFactsCellar((uri) => recordedFacts(workIndex(uri)));
      const works = Array.from({ length: 600 }, (_, i) => indexedWork(i));

      const facts = await fetchCaseLawFacts(
        realService(),
        works,
        CASE_LAW_FACTS,
        createMockContext(),
      );

      // 600 works at 80 a request with all seven arms (#237): six requests, then two.
      expect(requests).toHaveLength(8);
      expect(events).toEqual([
        ...Array.from({ length: 6 }, () => 'sent'),
        ...Array.from({ length: 6 }, () => 'answered'),
        'sent',
        'sent',
        'answered',
        'answered',
      ]);
      for (const { bytes } of requests) expect(bytes).toBeLessThanOrEqual(BODY_LIMIT_BYTES);
      expect(requests.flatMap((r) => r.works)).toEqual(works);
      expect(facts.get(indexedWork(599))).toEqual(reportedFacts(599));
    });
  });
});

/**
 * The appeals brought against a ruling and the rulings that declared it void or
 * confirmed it (#237): three more arms of the one facts query, each read back as a
 * sorted list. An appeal is the case its object names under CELLAR's case namespace;
 * an outcome is the ruling's CELEX.
 */
describe('fetchCaseLawFacts: appeals, declared_void_by, and confirmed_by (#237)', () => {
  const CASE = 'http://publications.europa.eu/resource/case/';
  /** 62009TJ0286 (T-286/09, Intel v Commission)'s canonical work. */
  const T_286_09 = `${CELLAR}728bb8b5-f20e-11e3-831f-01aa75ed71a1`;
  /** 61992TJ0009 (T-9/92)'s canonical work, appealed under two bare case URIs. */
  const T_9_92 = `${CELLAR}6f6bf24d-719f-41bc-84af-1c5a2d434977`;

  const APPEALS_ARM =
    '?work cdm:case-law_subject_to_appeal_in_case_court ?code .\n    BIND("appeals" AS ?fact)\n    OPTIONAL { ?code <http://www.w3.org/2002/07/owl#sameAs> ?label . FILTER(STRSTARTS(STR(?label), "http://publications.europa.eu/resource/case/")) }';
  const outcomeArm = (predicate: string, fact: string) =>
    `?code ${predicate} ?work .\n    BIND("${fact}" AS ?fact)\n    OPTIONAL { ?code cdm:resource_legal_id_celex ?label . }`;

  /** 62009TJ0286's appeal and outcome rows as CELLAR returned them live (2026-12-18). */
  const T_286_09_ROWS = [
    row(
      T_286_09,
      'procedure_types',
      `${AUTHORITY}fd_100/ANNU%3DRF`,
      'Action for annulment - unfounded',
    ),
    row(
      T_286_09,
      'appeals',
      `${CELLAR}bbebe89a-ab4d-11e6-aab7-01aa75ed71a1`,
      `${CASE}C-413%2F14%20P`,
    ),
    row(
      T_286_09,
      'declared_void_by',
      `${CELLAR}4db11f96-93b0-11e7-b92d-01aa75ed71a1`,
      '62014CJ0413',
    ),
    row(T_286_09, 'confirmed_by', `${CELLAR}4d06f251-91df-11ef-a130-01aa75ed71a1`, '62022CJ0240'),
  ];

  it('sends the seven-arm query text for every fact, the three new arms last', async () => {
    const { svc, query } = serviceAnswering([]);

    await fetchCaseLawFacts(svc, [T_286_09], CASE_LAW_FACTS, createMockContext());

    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[0]).toBe(`
SELECT ?work ?fact ?code ?label WHERE {
  VALUES ?work { <${T_286_09}> }
  {
    ?work cdm:case-law_originates_in_country ?code .
    BIND("countries" AS ?fact)
  } UNION {
    ?work cdm:case-law_has_type_procedure_concept_type_procedure ?code .
    BIND("procedure_types" AS ?fact)
    OPTIONAL { ?code skos:prefLabel ?label . FILTER(LANG(?label) = "en") }
  } UNION {
    ?work cdm:case-law_is-about_case-law-subject-matter ?code .
    BIND("subjects" AS ?fact)
    OPTIONAL { ?code skos:prefLabel ?label . FILTER(LANG(?label) = "en") }
  } UNION {
    ?work cdm:case-law_uses_procedure_language ?code .
    BIND("procedure_languages" AS ?fact)
  } UNION {
    ${APPEALS_ARM}
  } UNION {
    ${outcomeArm('cdm:case-law_declares_void_resource_legal', 'declared_void_by')}
  } UNION {
    ${outcomeArm('cdm:case-law_confirms_resource_legal', 'confirmed_by')}
  }
}`);
  });

  it.each([
    ['appeals', APPEALS_ARM],
    [
      'declared_void_by',
      outcomeArm('cdm:case-law_declares_void_resource_legal', 'declared_void_by'),
    ],
    ['confirmed_by', outcomeArm('cdm:case-law_confirms_resource_legal', 'confirmed_by')],
  ] as const)('reads %s alone in one arm, with no UNION', async (fact, arm) => {
    const { svc, query } = serviceAnswering(T_286_09_ROWS);

    const facts = await fetchCaseLawFacts(svc, [T_286_09], [fact], createMockContext());

    const sparql = query.mock.calls[0]?.[0] ?? '';
    expect(sparql).toContain(`  {\n    ${arm}\n  }\n}`);
    expect(sparql).not.toContain('UNION');
    expect(sparql).not.toContain('skos:prefLabel');
    expect(Object.keys(facts.get(T_286_09) ?? {})).toEqual([fact]);
  });

  it('reports 62009TJ0286 as CELLAR records it: appealed as C-413/14 P, set aside by 62014CJ0413, confirmed by 62022CJ0240', async () => {
    const { svc } = serviceAnswering(T_286_09_ROWS);

    const facts = await fetchCaseLawFacts(svc, [T_286_09], CASE_LAW_FACTS, createMockContext());

    // Every fact in the table order, the three new ones after the four before them.
    expect(JSON.stringify(facts.get(T_286_09))).toBe(
      JSON.stringify({
        procedure_types: ['Action for annulment - unfounded'],
        appeals: ['C-413/14 P'],
        declared_void_by: ['62014CJ0413'],
        confirmed_by: ['62022CJ0240'],
      }),
    );
  });

  it('decodes an appeal recorded as a bare case URI, with no alias: 61992TJ0009 is C-322/93 and C-322/93 P', async () => {
    const { svc } = serviceAnswering([
      row(T_9_92, 'appeals', `${CASE}C-322%2F93%20P`),
      row(T_9_92, 'appeals', `${CASE}C-322%2F93`),
      row(T_9_92, 'confirmed_by', `${CELLAR}a9066657-e4fc-4cfd-bfa0-03cc40420e38`, '61993CJ0322'),
    ]);

    const facts = await fetchCaseLawFacts(svc, [T_9_92], ['appeals'], createMockContext());

    expect(facts.get(T_9_92)).toEqual({ appeals: ['C-322/93', 'C-322/93 P'] });
  });

  /*
   * Every shape CELLAR's 4,075 appeal objects take (2026-12-18): a cdm:case_court dossier
   * with one alias in the case namespace (1,873), or a bare case URI there (2,202). Their
   * case numbers escape "/" as %2F, spaces as %20, and parentheses as %28 and %29; one
   * keeps a raw ".". The suffixes after P vary and are relayed as decoded.
   */
  it.each([
    ['a dossier through its case alias', `${CELLAR}dossier`, `${CASE}C-413%2F14%20P`, 'C-413/14 P'],
    ['a bare case URI', `${CASE}C-413%2F14%20P`, undefined, 'C-413/14 P'],
    [
      'interim proceedings, %28 and %29',
      `${CASE}C-542%2F22%20P%28R%29`,
      undefined,
      'C-542/22 P(R)',
    ],
    ['an appeal of the General Court', `${CELLAR}dossier`, `${CASE}T-557%2F15%20P`, 'T-557/15 P'],
    ['a review suffix with a raw dot', `${CASE}C-185%2F90%20P-REV.`, undefined, 'C-185/90 P-REV.'],
    ['a lower-case p as recorded', `${CASE}T-532%2F15%20p`, undefined, 'T-532/15 p'],
    ['a case number with no P', `${CASE}C-468%2F13`, undefined, 'C-468/13'],
    ['two suffixes', `${CELLAR}dossier`, `${CASE}T-646%2F16%20P%20RENV-RX`, 'T-646/16 P RENV-RX'],
  ])('decodes %s', async (_, code, alias, caseNumber) => {
    const { svc } = serviceAnswering([row(OTHER, 'appeals', code, alias)]);

    const facts = await fetchCaseLawFacts(svc, [OTHER], ['appeals'], createMockContext());

    expect(facts.get(OTHER)).toEqual({ appeals: [caseNumber] });
  });

  it('lists a case named by a dossier alias and by a bare case URI once, every appeal sorted', async () => {
    const { svc } = serviceAnswering([
      row(OTHER, 'appeals', `${CASE}C-99%2F25%20P`),
      row(OTHER, 'appeals', `${CELLAR}dossier-1`, `${CASE}C-100%2F25%20P`),
      row(OTHER, 'appeals', `${CASE}C-100%2F25%20P`),
      row(OTHER, 'appeals', `${CELLAR}dossier-2`, `${CASE}C-100%2F25%20P%28R%29`),
    ]);

    const facts = await fetchCaseLawFacts(svc, [OTHER], ['appeals'], createMockContext());

    expect(facts.get(OTHER)).toEqual({ appeals: ['C-100/25 P', 'C-100/25 P(R)', 'C-99/25 P'] });
  });

  it('reports an appeal it cannot decode as recorded, never dropped or guessed', async () => {
    const { svc } = serviceAnswering([
      // A malformed escape: the segment as stored.
      row(OTHER, 'appeals', `${CASE}C-1%2F25%20P%E0%A4`),
      // An object with no URI in the case namespace: the object's own URI.
      row(OTHER, 'appeals', `${CELLAR}dossier-without-case-alias`),
    ]);

    const facts = await fetchCaseLawFacts(svc, [OTHER], ['appeals'], createMockContext());

    expect(facts.get(OTHER)).toEqual({
      appeals: ['C-1%2F25%20P%E0%A4', `${CELLAR}dossier-without-case-alias`],
    });
  });

  it.each([['declared_void_by'], ['confirmed_by']] as const)(
    'reads %s as each ruling CELEX, sorted, a copy and its canonical work once',
    async (fact) => {
      const { svc } = serviceAnswering([
        row(OTHER, fact, `${CELLAR}ruling-b`, '62022CJ0240'),
        row(OTHER, fact, `${CELLAR}ruling-a`, '62014CJ0413'),
        // A do_not_index copy carries the CELEX of the work it copies.
        row(OTHER, fact, `${CELLAR}ruling-a-copy`, '62014CJ0413'),
      ]);

      const facts = await fetchCaseLawFacts(svc, [OTHER], [fact], createMockContext());

      expect(facts.get(OTHER)).toEqual({ [fact]: ['62014CJ0413', '62022CJ0240'] });
    },
  );

  it.each([['declared_void_by'], ['confirmed_by']] as const)(
    'lists a %s ruling CELLAR records no CELEX for by its work URI',
    async (fact) => {
      const { svc } = serviceAnswering([row(OTHER, fact, `${CELLAR}ruling-without-celex`)]);

      const facts = await fetchCaseLawFacts(svc, [OTHER], [fact], createMockContext());

      expect(facts.get(OTHER)).toEqual({ [fact]: [`${CELLAR}ruling-without-celex`] });
    },
  );

  it('carries none of the three for a ruling CELLAR records no appeal or outcome for', async () => {
    const { svc } = serviceAnswering([
      ...C_340_21_ROWS,
      row(T_286_09, 'appeals', `${CASE}C-413%2F14%20P`),
    ]);

    const facts = await fetchCaseLawFacts(
      svc,
      [C_340_21, T_286_09],
      CASE_LAW_FACTS,
      createMockContext(),
    );

    const entry = facts.get(C_340_21) ?? {};
    for (const fact of ['appeals', 'declared_void_by', 'confirmed_by']) {
      expect(entry).not.toHaveProperty(fact);
    }
    expect(entry.countries).toEqual(['BGR']);
    // The other work keeps only the fact it records.
    expect(facts.get(T_286_09)).toEqual({ appeals: ['C-413/14 P'] });
  });
});
