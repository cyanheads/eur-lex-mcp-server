/**
 * @fileoverview Tests for eurlex_get_relations tool.
 * @module tests/tools/eurlex-get-relations.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  McpError,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { validateDefinitions } from '@cyanheads/mcp-ts-core/linter';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eurlex_get_relations } from '@/mcp-server/tools/definitions/eurlex-get-relations.tool.js';
import {
  articleLocationPattern,
  parseArticle,
} from '@/services/cellar-sparql/article-designator.js';
import { BEST_EFFORT_READ_TIMEOUT_MS } from '@/services/cellar-sparql/cellar-read.js';
import { compactProvision, RELATION_TYPES } from '@/services/cellar-sparql/relation-traversal.js';
import {
  CELLAR,
  canonicalWork,
  celexWorkRows,
  isResolutionQuery,
  requestedCelex,
} from '../fixtures/cellar-works.js';
import { relationPage } from '../helpers/cellar-wire.js';
import { readCommonMark } from '../helpers/commonmark.js';
import { bestCpuMs, CPU_TIMED_TEST_TIMEOUT_MS, expectLinearScaling } from '../helpers/cpu-time.js';
import { assertInSortWindow, pageSpan, pagingClauses } from '../helpers/sort-window.js';

// --- Service mock ---
const mockQuery = vi.fn();
const mockFetchIdentifiersNotice = vi.fn(async () => ({ kind: 'not_found' as const }));
const mockFetchIdentifiersNoticeByWorkUri = vi.fn(async () => ({ kind: 'not_found' as const }));
let mockMaxResults = 100;
// maxResults mirrors the real service ceiling (MAX_SPARQL_RESULTS); the handler
// clamps the per-direction cap to it.
vi.mock('@/services/cellar-sparql/cellar-sparql-service.js', () => ({
  getCellarSparqlService: () => ({
    query: mockQuery,
    queryWithContinuation: mockQuery,
    maxResults: mockMaxResults,
  }),
  CellarSparqlService: {
    bindingValue: (binding: Record<string, { value?: string }> | undefined, field: string) =>
      binding?.[field]?.value,
  },
}));
vi.mock('@/services/eurlex-content/eurlex-content-service.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getEurLexContentService: () => ({
    fetchIdentifiersNotice: mockFetchIdentifiersNotice,
    fetchIdentifiersNoticeByWorkUri: mockFetchIdentifiersNoticeByWorkUri,
  }),
}));

const GDPR_WORK_URI =
  'http://publications.europa.eu/resource/cellar/3e485e15-d3d0-11e5-8cd4-01aa75ed71a1';
const DIRECTIVE_680_WORK_URI = 'http://publications.europa.eu/resource/cellar/directive-2016-680';
const CZECH_MEASURE_WORK_URI =
  'http://publications.europa.eu/resource/cellar/002d2e00-f978-11e4-a4c8-01aa75ed71a1';
const HUNGARIAN_MEASURE_WORK_URI =
  'http://publications.europa.eu/resource/cellar/7e87af3f-cf5d-4ac3-adc9-11e28cc1b196';

type Row = Record<string, { type: string; value: string }>;

function makeResolveBinding(workUri: string): Row {
  return { work: { type: 'uri', value: workUri } };
}

/** The resolve rows, each stamped with the CELEX the resolution query asked for. */
function resolveRowsFor(q: string, rows: Row[] = []): Row[] {
  const [celex = ''] = requestedCelex(q);
  return rows.map((row) => ({ celexNumber: { type: 'literal', value: celex }, ...row }));
}

function makeSourceCelexBinding(celex: string): Row {
  return {
    sourceCelex: { type: 'literal', value: celex },
    canonicalAlias: {
      type: 'uri',
      value: `http://publications.europa.eu/resource/celex/${encodeURIComponent(celex)}`,
    },
  };
}

/**
 * A relation row as the per-type query projects it: `?relatedWork
 * (SAMPLE(?relatedCelex) AS ?relatedCelexSample) ?direction (MAX(STR(?relatedDate)) AS
 * ?relatedDateMax)` — no `?relationType` (the type is known from which query ran).
 * The CELEX therefore arrives under the aggregate alias `?relatedCelexSample`, the
 * only key the traversal reads.
 */
function makeRelationBinding(opts: {
  relatedWork: string;
  direction: 'outgoing' | 'incoming';
  relatedCelex?: string;
}): Row {
  const b: Row = {
    relatedWork: { type: 'uri', value: opts.relatedWork },
    direction: { type: 'literal', value: opts.direction },
  };
  if (opts.relatedCelex) b.relatedCelexSample = { type: 'literal', value: opts.relatedCelex };
  return b;
}

/** The provisions follow-up: one ungrouped query per annotated type, keyed on a page's rows (#168). */
const isProvisionsQuery = (q: string) => q.includes('SELECT DISTINCT ?relatedWork ?location WHERE');

/** The consolidated base-act lookup (#277). */
const isConsolidatedBaseQuery = (q: string) => q.includes('SELECT ?baseCelex WHERE');

/** The unannotated interpreting rulings count (#281). */
const isUnannotatedCountQuery = (q: string) => q.includes('AS ?unannotated');

/** The case-law facts follow-up: one ungrouped query per page over sector-6 works (#220, #243). */
const isFactsFollowUp = (q: string) => q.includes('cdm:case-law_originates_in_country');

/** The facts a facts query reads: the `?fact` each of its arms binds, in arm order. */
const factsRead = (q: string) => [...q.matchAll(/BIND\("(\w+)" AS \?fact\)/g)].map(([, f]) => f);

/**
 * CELLAR answering a provisions follow-up: one `(relatedWork, location)` row per
 * recorded designator, for the works its `VALUES` block keys alone.
 */
function provisionRows(q: string, byWork: Record<string, string[]> = {}): Row[] {
  const values = /VALUES \?relatedWork \{ ([^}]*) \}/.exec(q)?.[1] ?? '';
  return [...values.matchAll(/<([^>]+)>/g)].flatMap(([, work = '']) =>
    (byWork[work] ?? []).map((location) => ({
      relatedWork: { type: 'uri', value: work },
      location: { type: 'literal', value: location },
    })),
  );
}

/**
 * CELLAR answering a case-law facts follow-up: one `(work, fact, code)` row per
 * recorded value, for the works its `VALUES` block keys and the facts whose arm it
 * sends (#220, #243). A country is a code or authority URI; a procedure type is its
 * English label, returned only through the label join the arm makes.
 */
function caseLawFactRows(
  q: string,
  recorded: { countries?: Record<string, string[]>; procedureTypes?: Record<string, string[]> },
): Row[] {
  const values = /VALUES \?work \{ ([^}]*) \}/.exec(q)?.[1] ?? '';
  const facts = factsRead(q);
  const authority = 'http://publications.europa.eu/resource/authority/';
  return [...values.matchAll(/<([^>]+)>/g)].flatMap(([, work = '']) => [
    ...(facts.includes('countries') ? (recorded.countries?.[work] ?? []) : []).map((code) => ({
      work: { type: 'uri', value: work },
      fact: { type: 'literal', value: 'countries' },
      code: { type: 'uri', value: code.includes('://') ? code : `${authority}country/${code}` },
    })),
    ...(facts.includes('procedure_types') ? (recorded.procedureTypes?.[work] ?? []) : []).map(
      (label, i) => ({
        work: { type: 'uri', value: work },
        fact: { type: 'literal', value: 'procedure_types' },
        code: { type: 'uri', value: `${authority}fd_100/P${i}` },
        ...(q.includes('skos:prefLabel') ? { label: { type: 'literal', value: label } } : {}),
      }),
    ),
  ]);
}

/**
 * Route a mocked `svc.query` call to the resolve step or a per-relation-type
 * query by inspecting the query text. `amends` and `amended_by` share a
 * predicate and differ only by direction, so distinguish them by which side of
 * the triple binds the source work.
 */
function routeQuery(handlers: {
  resolve?: Row[];
  sourceCelex?: Row[];
  cites?: Row[];
  amends?: Row[];
  amendedBy?: Row[];
  repeals?: Row[];
  repealedBy?: Row[];
  implicitlyRepeals?: Row[];
  implicitlyRepealedBy?: Row[];
  legalBasis?: Row[];
  basisFor?: Row[];
  interprets?: Row[];
  interpretedBy?: Row[];
  consolidated?: Row[];
  nationalTransposition?: Row[];
  adopts?: Row[];
  adoptedBy?: Row[];
  declaresVoid?: Row[];
  declaredVoidBy?: Row[];
  declaresInvalid?: Row[];
  declaredInvalidBy?: Row[];
  declaresValid?: Row[];
  declaredValidBy?: Row[];
  confirms?: Row[];
  confirmedBy?: Row[];
  corrects?: Row[];
  correctedBy?: Row[];
  /** Recorded designators by related work URI, served to the provisions follow-up. */
  provisions?: Record<string, string[]>;
  /** Recorded country codes or authority URIs by related work URI, served to the facts follow-up (#220). */
  countries?: Record<string, string[]>;
  /** Recorded procedure-type English labels by related work URI, served to the facts follow-up (#243). */
  procedureTypes?: Record<string, string[]>;
  /** Base-act CELEX returned for a consolidated work (#277). */
  baseAct?: string;
  /** Unannotated interpreting rulings count returned for an article-filtered work (#281). */
  unannotatedCount?: number;
}) {
  return async (q: string): Promise<Row[]> => {
    // Tolerate any unrecognized call shape (e.g. a stray no-arg call from the
    // test harness's async cleanup) — an unmatched query yields no rows.
    if (typeof q !== 'string') return [];
    if (isProvisionsQuery(q)) return provisionRows(q, handlers.provisions);
    if (isFactsFollowUp(q)) return caseLawFactRows(q, handlers);
    if (isConsolidatedBaseQuery(q)) {
      return handlers.baseAct ? [{ baseCelex: { type: 'literal', value: handlers.baseAct } }] : [];
    }
    if (isUnannotatedCountQuery(q)) {
      return handlers.unannotatedCount !== undefined
        ? [{ unannotated: { type: 'literal', value: String(handlers.unannotatedCount) } }]
        : [];
    }
    if (isResolutionQuery(q)) return resolveRowsFor(q, handlers.resolve);
    if (q.includes('SELECT ?sourceCelex WHERE')) return handlers.sourceCelex ?? [];
    // The case-law outcome pairs (#237) and the corrigendum pair (#242), each one
    // predicate read from either end.
    for (const [predicate, outgoing, incoming] of [
      ['cdm:case-law_declares_void_resource_legal', 'declaresVoid', 'declaredVoidBy'],
      [
        'cdm:case-law_declares_void_by_preliminary_ruling_resource_legal',
        'declaresInvalid',
        'declaredInvalidBy',
      ],
      ['cdm:case-law_declares_valid_resource_legal', 'declaresValid', 'declaredValidBy'],
      ['cdm:case-law_confirms_resource_legal', 'confirms', 'confirmedBy'],
      ['cdm:resource_legal_corrects_resource_legal', 'corrects', 'correctedBy'],
    ] as const) {
      if (q.includes(predicate)) {
        return (
          (q.includes(`?relatedWork ${predicate} <`) ? handlers[incoming] : handlers[outgoing]) ??
          []
        );
      }
    }
    if (q.includes('cdm:resource_legal_adopts_resource_legal')) {
      return q.includes('?relatedWork cdm:resource_legal_adopts_resource_legal <')
        ? (handlers.adoptedBy ?? [])
        : (handlers.adopts ?? []);
    }
    if (q.includes('cdm:work_cites_work')) return handlers.cites ?? [];
    if (q.includes('cdm:act_consolidated_based_on_resource_legal'))
      return handlers.consolidated ?? [];
    if (q.includes('cdm:measure_national_implementing_implements_resource_legal'))
      return handlers.nationalTransposition ?? [];
    // legal_basis/basis_for and interprets/interpreted_by share a predicate each and
    // differ by which side of the triple binds the source work.
    if (q.includes('cdm:resource_legal_based_on_resource_legal')) {
      return q.includes('?relatedWork cdm:resource_legal_based_on_resource_legal <')
        ? (handlers.basisFor ?? [])
        : (handlers.legalBasis ?? []);
    }
    if (q.includes('cdm:case-law_interpretes_resource_legal')) {
      return q.includes('?relatedWork cdm:case-law_interpretes_resource_legal <')
        ? (handlers.interpretedBy ?? [])
        : (handlers.interprets ?? []);
    }
    // Implicit repeal must be checked before explicit — same shared-predicate,
    // direction-by-triple-side pattern as amends/amended_by.
    if (q.includes('cdm:resource_legal_implicitly_repeals_resource_legal')) {
      return q.includes('?relatedWork cdm:resource_legal_implicitly_repeals_resource_legal <')
        ? (handlers.implicitlyRepealedBy ?? [])
        : (handlers.implicitlyRepeals ?? []);
    }
    if (q.includes('cdm:resource_legal_repeals_resource_legal')) {
      return q.includes('?relatedWork cdm:resource_legal_repeals_resource_legal <')
        ? (handlers.repealedBy ?? [])
        : (handlers.repeals ?? []);
    }
    if (q.includes('cdm:resource_legal_amends_resource_legal')) {
      return q.includes('?relatedWork cdm:resource_legal_amends_resource_legal <')
        ? (handlers.amendedBy ?? [])
        : (handlers.amends ?? []);
    }
    return [];
  };
}

/** A dated, titled relation row as the per-type query projects it. */
function datedRow(opts: {
  relatedWork: string;
  direction: 'outgoing' | 'incoming';
  relatedCelex?: string;
  date?: string;
  title?: string | undefined;
}): Row {
  return {
    ...makeRelationBinding(opts),
    ...(opts.date ? { relatedDateMax: { type: 'literal', value: opts.date } } : {}),
    ...(opts.title ? { relatedTitleMax: { type: 'literal', value: opts.title } } : {}),
  };
}

/** The per-member-state transposition count: one grouped query beside a first page (#182). */
const isSummaryQuery = (q: string) => q.includes('GROUP BY ?memberState');

/**
 * The relation page queries sent: no CELEX resolution, source lookup, provisions
 * follow-up, or transposition summary.
 */
const pageQueries = () =>
  mockQuery.mock.calls
    .map((c) => c[0] as string)
    .filter(
      (q) =>
        !isResolutionQuery(q) &&
        !q.includes('SELECT ?sourceCelex WHERE') &&
        !isProvisionsQuery(q) &&
        !isFactsFollowUp(q) &&
        !isSummaryQuery(q),
    );

/** Every text block of a tool result's content[], joined. */
function contentText(result: { content: unknown[] }): string {
  return result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
}

describe('eurlex_get_relations', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockMaxResults = 100;
  });

  it('rejects pagination values outside the public boundary', () => {
    expect(() =>
      eurlex_get_relations.input.parse({ celex_number: '32016R0679', limit: 10_001 }),
    ).toThrow();
    expect(() =>
      eurlex_get_relations.input.parse({ celex_number: '32016R0679', offset: -1 }),
    ).toThrow();
  });

  // --- Happy path ---

  // --- #183: limit is the only page boundary ---

  /** The continuation-only notice of a page with more rows. */
  const continueAt = (offset: number) =>
    `At least one relation type or direction has more related works; call again with offset=${offset}.`;

  it('serves 10 rows per type and direction by default and continues at offset 10 (#183)', async () => {
    const related = (type: string, direction: 'outgoing' | 'incoming') =>
      Array.from({ length: 30 }, (_, i) =>
        makeRelationBinding({ relatedWork: `${CELLAR}${type}-${direction}-${i}`, direction }),
      );
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        cites: [...related('cites', 'outgoing'), ...related('cites', 'incoming')],
        interpretedBy: related('ruling', 'incoming'),
      }),
    );
    expect(eurlex_get_relations.input.parse({ celex_number: '32016R0679' }).limit).toBe(10);

    const result = await runToolContract(eurlex_get_relations, { celex_number: '32016R0679' });

    const page = eurlex_get_relations.output.parse(result.structuredContent);
    const arm = (type: string, direction: string) =>
      page.relations.filter((r) => r.relation_type === type && r.direction === direction);
    expect(arm('cites', 'outgoing')).toHaveLength(10);
    expect(arm('cites', 'incoming')).toHaveLength(10);
    expect(arm('interpreted_by', 'incoming')).toHaveLength(10);
    expect(result.structuredContent).toMatchObject({
      total: 30,
      has_more: true,
      next_offset: 10,
      truncated: true,
      shown: 30,
      cap: 10,
      notice: continueAt(10),
    });
    // Each paged subquery asks for the page plus its sentinel row.
    const clauses = pageQueries().flatMap(pagingClauses);
    expect(clauses.length).toBeGreaterThan(0);
    for (const clause of clauses) expect(clause).toEqual({ limit: 11, offset: 0 });
    expect(contentText(result)).toContain('**Next offset:** 10');
  });

  it('returns every requested row whole, however long its title, with no response-size cut (#183)', async () => {
    const title = 'Whole ruling 😀 *quoted* [x](y)\\\n'.repeat(300);
    mockQuery.mockImplementation(
      routeQuery({
        cites: Array.from({ length: 101 }, (_, i) => ({
          ...makeRelationBinding({
            relatedWork: `http://example.test/long-${i}`,
            direction: 'incoming',
          }),
          relatedTitleMax: { type: 'literal', value: title },
        })),
      }),
    );

    const result = await runToolContract(eurlex_get_relations, {
      work_uri: GDPR_WORK_URI,
      relation_types: ['cites'],
      limit: 100,
    });

    const page = eurlex_get_relations.output.parse(result.structuredContent);
    expect(page).toMatchObject({ total: 100, has_more: true, next_offset: 100 });
    expect(page.relations.every((r) => r.related_title === title)).toBe(true);
    expect(result.structuredContent).toMatchObject({ cap: 100, notice: continueAt(100) });
    // Every title reads back whole from content[], though the page runs past 640,000 bytes.
    expect(readCommonMark(contentText(result)).split(title)).toHaveLength(101);
    expect(Buffer.byteLength(JSON.stringify(result.content), 'utf8')).toBeGreaterThan(640_000);
  });

  it('walks a multi-direction graph to exhaustion at the default limit without skips or repeats (#183)', async () => {
    const title = 'Whole ruling 😀 "quoted"\\\n'.repeat(300);
    const incoming = Array.from({ length: 47 }, (_, i) => ({
      ...makeRelationBinding({
        relatedWork: `http://example.test/shared-${i}`,
        direction: 'incoming',
      }),
      relatedTitleMax: { type: 'literal', value: title },
    }));
    const outgoing = incoming
      .slice(0, 3)
      .map((row) => ({ ...row, direction: { type: 'literal', value: 'outgoing' } }));
    mockQuery.mockImplementation(async (q: string) => {
      // An incoming arm reads the work's CELEX identity first (#199); it names none here.
      if (q.includes('SELECT ?sourceCelex WHERE')) return [];
      const clause = pagingClauses(q)[0];
      if (!clause) throw new Error('Expected relation paging clause');
      const { limit, offset } = clause;
      return q.includes('cdm:work_cites_work')
        ? [...incoming.slice(offset, offset + limit), ...outgoing.slice(offset, offset + limit)]
        : [];
    });
    const actual: string[] = [];
    let offset = 0;
    for (let calls = 0; calls < 50; calls++) {
      const result = await runToolContract(eurlex_get_relations, {
        work_uri: GDPR_WORK_URI,
        relation_types: ['cites', 'amends'],
        offset,
      });
      const page = result.structuredContent as {
        relations: { direction: string; related_work_uri: string }[];
        next_offset?: number;
        has_more: boolean;
        cap?: number;
      };
      expect(result.isError).not.toBe(true);
      actual.push(...page.relations.map((row) => `${row.direction}:${row.related_work_uri}`));
      if (!page.has_more) break;
      expect(page.cap).toBe(10);
      expect(page.next_offset).toBe(offset + 10);
      if (page.next_offset === undefined) throw new Error('Missing continuation offset');
      offset = page.next_offset;
      if (calls === 49) throw new Error('Traversal did not exhaust');
    }
    expect(offset).toBe(40);
    const expected = [
      ...Array.from({ length: 47 }, (_, i) => `incoming:http://example.test/shared-${i}`),
      ...Array.from({ length: 3 }, (_, i) => `outgoing:http://example.test/shared-${i}`),
    ];
    expect(actual.toSorted()).toEqual(expected.toSorted());
    expect(new Set(actual).size).toBe(50);
    const exhausted = await runToolContract(eurlex_get_relations, {
      work_uri: GDPR_WORK_URI,
      relation_types: ['cites', 'amends'],
      offset: 60,
    });
    expect(exhausted.structuredContent).toMatchObject({
      total: 0,
      has_more: false,
      empty_relation_types: ['cites', 'amends'],
    });
    expect(exhausted.structuredContent).toHaveProperty(
      'notice',
      'No rows at offset 60. The results may end before this page or nothing may match. Retry with offset 0.',
    );
  });

  it('returns a single row of any size whole, with no notice (#183)', async () => {
    const title = '😀'.repeat(20_000);
    mockQuery.mockImplementation(
      routeQuery({
        interpretedBy: [
          {
            ...makeRelationBinding({
              relatedWork: 'http://example.test/one',
              direction: 'incoming',
            }),
            relatedTitleMax: { type: 'literal', value: title },
          },
        ],
      }),
    );
    const result = await runToolContract(eurlex_get_relations, {
      work_uri: GDPR_WORK_URI,
      relation_types: ['interpreted_by'],
    });
    expect(result.structuredContent).toMatchObject({
      total: 1,
      has_more: false,
      relations: [{ related_title: title }],
    });
    expect(result.structuredContent).not.toHaveProperty('next_offset');
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(contentText(result)).toContain(title);
  });

  it('serves an over-maximum limit at 100 per type and direction with every heavy row (#183)', async () => {
    const title = 'é漢😀"\\\n'.repeat(150);
    const rows = Array.from({ length: 101 }, (_, i) => ({
      ...makeRelationBinding({ relatedWork: `http://example.test/${i}`, direction: 'incoming' }),
      relatedTitleMax: { type: 'literal', value: title },
    }));
    mockQuery.mockImplementation(
      routeQuery({
        cites: [
          ...rows,
          ...rows.map((row) => ({ ...row, direction: { type: 'literal', value: 'outgoing' } })),
        ],
      }),
    );
    const result = await runToolContract(eurlex_get_relations, {
      work_uri: GDPR_WORK_URI,
      relation_types: ['cites', 'amends'],
      limit: 1000,
    });
    expect(result.isError).not.toBe(true);
    const page = eurlex_get_relations.output.parse(result.structuredContent);
    expect(page).toMatchObject({ total: 200, has_more: true, next_offset: 100 });
    expect(page.relations.filter((row) => row.direction === 'incoming')).toHaveLength(100);
    expect(page.relations.every((row) => row.related_title === title)).toBe(true);
    expect(result.structuredContent).toMatchObject({
      cap: 100,
      limit_clamp: { requested: 1000, applied: 100 },
      notice: continueAt(100),
    });
    // Every title reads back whole from content[], its backslashes and breaks escaped.
    expect(readCommonMark(contentText(result)).split(title)).toHaveLength(201);
    expect(result.structuredContent).toHaveProperty('empty_relation_types', ['amends']);
    expect(contentText(result)).toContain('**Limit clamped:** 1000 → 100');
  });

  it('characterizes a fitting complete page with clamp and continuation trailers', async () => {
    mockQuery.mockImplementation(
      routeQuery({
        cites: Array.from({ length: 101 }, (_, i) =>
          makeRelationBinding({
            relatedWork: `http://example.test/${i}`,
            direction: 'incoming',
          }),
        ),
      }),
    );
    const result = await runToolContract(eurlex_get_relations, {
      work_uri: GDPR_WORK_URI,
      relation_types: ['cites'],
      limit: 101,
    });
    expect(result.structuredContent).toMatchObject({
      total: 100,
      next_offset: 100,
      truncated: true,
      shown: 100,
      cap: 100,
      limit_clamp: { requested: 101, applied: 100 },
      notice:
        'At least one relation type or direction has more related works; call again with offset=100.',
    });
    expect(result.content.at(-1)).toEqual({
      type: 'text',
      text: '\n\n**Limit clamped:** 101 → 100 (per-call maximum)\n**truncated:** true\n**shown:** 100\n**cap:** 100\n> At least one relation type or direction has more related works; call again with offset=100.',
    });
  });

  it('returns relations across requested types with correct type and direction', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        amendedBy: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/amend-work',
            direction: 'incoming',
            relatedCelex: '32022R0000',
          }),
        ],
        legalBasis: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/basis-work',
            direction: 'outgoing',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: ['amended_by', 'legal_basis'],
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result.celex_number).toBe('32016R0679');
    expect(result.work_uri).toBe(GDPR_WORK_URI);
    expect(result.total).toBe(2);

    const amendedBy = result.relations.find((r) => r.relation_type === 'amended_by');
    expect(amendedBy?.direction).toBe('incoming');
    expect(amendedBy?.related_celex_number).toBe('32022R0000');

    const legalBasis = result.relations.find((r) => r.relation_type === 'legal_basis');
    expect(legalBasis?.direction).toBe('outgoing');
  });

  // --- #19: amended_by is the INCOMING side of the amends predicate ---

  it('amended_by queries incoming cdm:resource_legal_amends_resource_legal, not the zero-triple predicate', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        amendedBy: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/amender',
            direction: 'incoming',
            relatedCelex: '32026R1165',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32012R0528',
      relation_types: ['amended_by'],
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result.total).toBe(1);
    expect(result.relations[0]?.relation_type).toBe('amended_by');
    expect(result.relations[0]?.direction).toBe('incoming');
    expect(result.relations[0]?.related_celex_number).toBe('32026R1165');

    // The relation query binds the amender on the incoming side of the *amends*
    // predicate — the dedicated amended_by predicate (zero triples) is gone.
    const relSparql = mockQuery.mock.calls
      .map((c) => c[0] as string)
      .find((q) => !isResolutionQuery(q))!;
    expect(relSparql).toContain(
      `?relatedWork cdm:resource_legal_amends_resource_legal <${GDPR_WORK_URI}>`,
    );
    expect(relSparql).not.toContain('cdm:resource_legal_amended_by_resource_legal');
  });

  it('amends is outgoing-only — incoming amenders no longer leak under the amends label', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        amends: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/amended-work',
            direction: 'outgoing',
            relatedCelex: '32007L0047',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32012R0528',
      relation_types: ['amends'],
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result.total).toBe(1);
    expect(result.relations.every((r) => r.direction === 'outgoing')).toBe(true);

    const relSparql = mockQuery.mock.calls
      .map((c) => c[0] as string)
      .find((q) => !isResolutionQuery(q))!;
    expect(relSparql).toContain(
      `<${GDPR_WORK_URI}> cdm:resource_legal_amends_resource_legal ?relatedWork`,
    );
    // Outgoing-only: no incoming UNION arm for amends.
    expect(relSparql).not.toContain(
      `?relatedWork cdm:resource_legal_amends_resource_legal <${GDPR_WORK_URI}>`,
    );
  });

  // --- #19/#109: consolidated_version is the INCOMING side of the based-on link ---

  it('consolidated_version queries incoming cdm:act_consolidated_based_on_resource_legal', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        consolidated: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/consolidated',
            direction: 'incoming',
            relatedCelex: '02012R0528-20240611',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32012R0528',
      relation_types: ['consolidated_version'],
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result.total).toBe(1);
    expect(result.relations[0]?.relation_type).toBe('consolidated_version');
    expect(result.relations[0]?.related_celex_number).toBe('02012R0528-20240611');

    const relSparql = mockQuery.mock.calls
      .map((c) => c[0] as string)
      .find((q) => !isResolutionQuery(q))!;
    expect(relSparql).toContain(
      `?relatedWork cdm:act_consolidated_based_on_resource_legal <${GDPR_WORK_URI}>`,
    );
    expect(relSparql).not.toContain('cdm:resource_legal_has_consolidated_version');
    expect(relSparql).not.toContain('act_consolidated_consolidates');
  });

  // --- #31: repeal relations (explicit + implicit, both directions) ---

  it('repeals is outgoing on cdm:resource_legal_repeals_resource_legal (GDPR → 31995L0046)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        repeals: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/dp-directive',
            direction: 'outgoing',
            relatedCelex: '31995L0046',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: ['repeals'],
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result.total).toBe(1);
    expect(result.relations[0]?.relation_type).toBe('repeals');
    expect(result.relations[0]?.direction).toBe('outgoing');
    expect(result.relations[0]?.related_celex_number).toBe('31995L0046');

    const relSparql = mockQuery.mock.calls
      .map((c) => c[0] as string)
      .find((q) => !isResolutionQuery(q))!;
    expect(relSparql).toContain(
      `<${GDPR_WORK_URI}> cdm:resource_legal_repeals_resource_legal ?relatedWork`,
    );
    expect(relSparql).not.toContain('cdm:resource_legal_implicitly_repeals_resource_legal');
  });

  it('repealed_by is the incoming side of cdm:resource_legal_repeals_resource_legal', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        repealedBy: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/repealer',
            direction: 'incoming',
            relatedCelex: '32030R9999',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '31995L0046',
      relation_types: ['repealed_by'],
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result.total).toBe(1);
    expect(result.relations[0]?.relation_type).toBe('repealed_by');
    expect(result.relations[0]?.direction).toBe('incoming');

    const relSparql = mockQuery.mock.calls
      .map((c) => c[0] as string)
      .find((q) => !isResolutionQuery(q))!;
    expect(relSparql).toContain(
      `?relatedWork cdm:resource_legal_repeals_resource_legal <${GDPR_WORK_URI}>`,
    );
  });

  it('implicitly_repeals is outgoing on the implicit predicate (GDPR → 32003R1882)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        implicitlyRepeals: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/implicit-target',
            direction: 'outgoing',
            relatedCelex: '32003R1882',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: ['implicitly_repeals'],
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result.total).toBe(1);
    expect(result.relations[0]?.relation_type).toBe('implicitly_repeals');
    expect(result.relations[0]?.direction).toBe('outgoing');
    expect(result.relations[0]?.related_celex_number).toBe('32003R1882');

    const relSparql = mockQuery.mock.calls
      .map((c) => c[0] as string)
      .find((q) => !isResolutionQuery(q))!;
    expect(relSparql).toContain(
      `<${GDPR_WORK_URI}> cdm:resource_legal_implicitly_repeals_resource_legal ?relatedWork`,
    );
  });

  it('implicitly_repealed_by is the incoming side of the implicit predicate', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        implicitlyRepealedBy: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/implicit-repealer',
            direction: 'incoming',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: ['implicitly_repealed_by'],
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result.total).toBe(1);
    expect(result.relations[0]?.relation_type).toBe('implicitly_repealed_by');
    expect(result.relations[0]?.direction).toBe('incoming');

    const relSparql = mockQuery.mock.calls
      .map((c) => c[0] as string)
      .find((q) => !isResolutionQuery(q))!;
    expect(relSparql).toContain(
      `?relatedWork cdm:resource_legal_implicitly_repeals_resource_legal <${GDPR_WORK_URI}>`,
    );
  });

  it('legal_basis is outgoing-only on cdm:resource_legal_based_on_resource_legal (GDPR → 12012E016)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        legalBasis: [
          makeRelationBinding({
            relatedWork: `${CELLAR}tfeu-16`,
            direction: 'outgoing',
            relatedCelex: '12012E016',
          }),
        ],
        // A work adopted under the GDPR: the incoming side, which legal_basis never reads.
        basisFor: [
          makeRelationBinding({
            relatedWork: `${CELLAR}adequacy`,
            direction: 'incoming',
            relatedCelex: '32023D1795',
          }),
        ],
      }),
    );

    const result = await eurlex_get_relations.handler(
      eurlex_get_relations.input.parse({
        celex_number: '32016R0679',
        relation_types: ['legal_basis'],
      }),
      ctx,
    );

    expect(result.relations).toEqual([
      {
        relation_type: 'legal_basis',
        direction: 'outgoing',
        related_work_uri: `${CELLAR}tfeu-16`,
        related_celex_number: '12012E016',
      },
    ]);
  });

  // --- #32: consolidated_version keeps only fetchable (CELEX-bearing) consolidations ---

  it('consolidated_version drops CELEX-less rows', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        // One consolidation and one CELEX-less CONS_TEXT member work.
        consolidated: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/genuine',
            direction: 'incoming',
            relatedCelex: '02016R0679-20160504',
          }),
          makeRelationBinding({
            relatedWork:
              'http://publications.europa.eu/resource/cellar/69c567aa-0ce3-4ba7-b13d-7142a9225a3c',
            direction: 'incoming',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: ['consolidated_version'],
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result.total).toBe(1);
    expect(result.relations[0]?.related_celex_number).toBe('02016R0679-20160504');
  });

  it('consolidated_version keeps every genuine same-act consolidation', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        consolidated: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/cons-1',
            direction: 'incoming',
            relatedCelex: '02016R0679-20160504',
          }),
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/cons-2',
            direction: 'incoming',
            relatedCelex: '02016R0679-20250101',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: ['consolidated_version'],
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result.total).toBe(2);
    expect(result.relations.map((r) => r.related_celex_number).sort()).toEqual([
      '02016R0679-20160504',
      '02016R0679-20250101',
    ]);
  });

  it('follows the based-on link on the work_uri path without filtering on source identity (#73, #109, #199)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        sourceCelex: [makeSourceCelexBinding('32016R0679')],
        consolidated: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/genuine',
            direction: 'incoming',
            relatedCelex: '02016R0679-20160504',
          }),
          makeRelationBinding({
            relatedWork:
              'http://publications.europa.eu/resource/cellar/69c567aa-0ce3-4ba7-b13d-7142a9225a3c',
            direction: 'incoming',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      work_uri: GDPR_WORK_URI,
      relation_types: ['consolidated_version'],
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result.total).toBe(1);
    expect(result.relations.map((r) => r.related_celex_number)).toEqual(['02016R0679-20160504']);

    const queries = mockQuery.mock.calls.map((call) => call[0] as string);
    // The link is specific to this act, so no CELEX identity is needed to filter it; the
    // identity an incoming arm reads names a treaty's versions alone (#199), and a
    // non-treaty CELEX resolves nothing more.
    expect(queries.filter((query) => query.includes('SELECT ?sourceCelex WHERE'))).toHaveLength(1);
    expect(queries.some(isResolutionQuery)).toBe(false);
    const traversalSparql = queries.find((query) =>
      query.includes('cdm:act_consolidated_based_on_resource_legal'),
    )!;
    expect(traversalSparql).toContain(
      `?relatedWork cdm:act_consolidated_based_on_resource_legal <${GDPR_WORK_URI}>`,
    );
    expect(traversalSparql).not.toContain('REGEX');
  });

  // --- #56: national transposition measures ---

  it('returns the directive-matching Czech national transposition in both output channels (#56)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(DIRECTIVE_680_WORK_URI)],
        nationalTransposition: [
          makeRelationBinding({
            relatedWork: CZECH_MEASURE_WORK_URI,
            direction: 'incoming',
            relatedCelex: '72016L0680CZE_225030',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016L0680',
      relation_types: ['national_transposition'],
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result.relations).toEqual([
      {
        relation_type: 'national_transposition',
        direction: 'incoming',
        related_work_uri: CZECH_MEASURE_WORK_URI,
        related_celex_number: '72016L0680CZE_225030',
        related_member_state: 'CZE',
      },
    ]);
    expect(result.requested_relation_types).toEqual(['national_transposition']);
    expect(result.empty_relation_types).toEqual([]);

    const sparql = mockQuery.mock.calls
      .map((call) => call[0] as string)
      .find((query) =>
        query.includes('cdm:measure_national_implementing_implements_resource_legal'),
      )!;
    expect(sparql).toContain(
      `?relatedWork cdm:measure_national_implementing_implements_resource_legal <${DIRECTIVE_680_WORK_URI}>`,
    );
    expect(sparql).toContain('?relatedWork cdm:resource_legal_id_celex ?relatedCelex .');
    expect(sparql).toContain('REGEX(STR(?relatedCelex), "^72016L0680[A-Z]{3}")');
    expect(sparql.indexOf('REGEX')).toBeLessThan(sparql.indexOf('LIMIT'));

    const text = (eurlex_get_relations.format!(result)[0] as { text: string }).text;
    expect(text).toContain('national_transposition (incoming)');
    expect(text).toContain('72016L0680CZE_225030');
    expect(text).toContain(CZECH_MEASURE_WORK_URI);
  });

  it('returns equivalent national transposition relations for CELEX and work_uri inputs (#56, #73)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(DIRECTIVE_680_WORK_URI)],
        sourceCelex: [makeSourceCelexBinding('32016L0680')],
        nationalTransposition: [
          makeRelationBinding({
            relatedWork: CZECH_MEASURE_WORK_URI,
            direction: 'incoming',
            relatedCelex: '72016L0680CZE_225030',
          }),
        ],
      }),
    );

    const byCelex = await eurlex_get_relations.handler(
      eurlex_get_relations.input.parse({
        celex_number: '32016L0680',
        relation_types: ['national_transposition'],
      }),
      ctx,
    );
    const byWorkUri = await eurlex_get_relations.handler(
      eurlex_get_relations.input.parse({
        work_uri: DIRECTIVE_680_WORK_URI,
        relation_types: ['national_transposition'],
      }),
      ctx,
    );

    expect(byWorkUri.relations).toEqual(byCelex.relations);
    expect(
      mockQuery.mock.calls.some((call) =>
        (call[0] as string).includes('SELECT ?sourceCelex WHERE'),
      ),
    ).toBe(true);
  });

  it('drops a non-matching CELEX row client-side and pages the grouped query (#56)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(DIRECTIVE_680_WORK_URI)],
        nationalTransposition: [
          makeRelationBinding({
            relatedWork: HUNGARIAN_MEASURE_WORK_URI,
            direction: 'incoming',
            relatedCelex: '72016L0666HUN_194829',
          }),
          makeRelationBinding({
            relatedWork: HUNGARIAN_MEASURE_WORK_URI,
            direction: 'incoming',
            relatedCelex: '72016L0680HUN_194829',
          }),
          makeRelationBinding({
            relatedWork: HUNGARIAN_MEASURE_WORK_URI,
            direction: 'incoming',
            relatedCelex: '72016L0680HUN_194829',
          }),
        ],
      }),
    );

    const result = await eurlex_get_relations.handler(
      eurlex_get_relations.input.parse({
        celex_number: '32016L0680',
        relation_types: ['national_transposition'],
        offset: 10,
        limit: 10,
      }),
      ctx,
    );

    expect(result.relations).toEqual([
      {
        relation_type: 'national_transposition',
        direction: 'incoming',
        related_work_uri: HUNGARIAN_MEASURE_WORK_URI,
        related_celex_number: '72016L0680HUN_194829',
        related_member_state: 'HUN',
      },
    ]);
    const sparql = mockQuery.mock.calls
      .map((call) => call[0] as string)
      .find((query) =>
        query.includes('cdm:measure_national_implementing_implements_resource_legal'),
      )!;
    expect(sparql).toContain('GROUP BY ?relatedWork ?direction');
    expect(sparql).toContain('LIMIT 11');
    expect(sparql).toContain('OFFSET 10');
  });

  it('proves national transposition continuation without exposing its sentinel row (#56)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(DIRECTIVE_680_WORK_URI)],
        nationalTransposition: Array.from({ length: 3 }, (_, index) =>
          makeRelationBinding({
            relatedWork: `http://publications.europa.eu/resource/cellar/measure-${index}`,
            direction: 'incoming',
            relatedCelex: `72016L0680CZE_${225030 + index}`,
          }),
        ),
      }),
    );

    const result = await eurlex_get_relations.handler(
      eurlex_get_relations.input.parse({
        celex_number: '32016L0680',
        relation_types: ['national_transposition'],
        limit: 2,
      }),
      ctx,
    );

    expect(result.relations).toHaveLength(2);
    expect(result.has_more).toBe(true);
    expect(result.next_offset).toBe(2);
    expect(result.relations.map((relation) => relation.related_work_uri)).not.toContain(
      'http://publications.europa.eu/resource/cellar/measure-2',
    );
    expect(getEnrichment(ctx)).toMatchObject({ truncated: true, shown: 2, cap: 2 });
  });

  it('returns an empty national transposition first page with a widening notice (#56, #112)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({ resolve: [makeResolveBinding(DIRECTIVE_680_WORK_URI)] }),
    );

    const result = await eurlex_get_relations.handler(
      eurlex_get_relations.input.parse({
        celex_number: '32016L0680',
        relation_types: ['national_transposition'],
      }),
      ctx,
    );

    expect(result).toMatchObject({
      relations: [],
      total: 0,
      offset: 0,
      has_more: false,
      empty_relation_types: ['national_transposition'],
    });
    expect(getEnrichment(ctx).notice).toContain(
      'Try other relation_types or omit the filter to fetch all available relation types.',
    );
  });

  it('returns an exhausted national transposition page with exact empty-type state (#56)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({ resolve: [makeResolveBinding(DIRECTIVE_680_WORK_URI)] }),
    );

    const result = await eurlex_get_relations.handler(
      eurlex_get_relations.input.parse({
        celex_number: '32016L0680',
        relation_types: ['national_transposition'],
        offset: 20,
        limit: 10,
      }),
      ctx,
    );

    expect(result.relations).toEqual([]);
    expect(result.has_more).toBe(false);
    expect(result.next_offset).toBeUndefined();
    expect(result.requested_relation_types).toEqual(['national_transposition']);
    expect(result.empty_relation_types).toEqual(['national_transposition']);
  });

  it('rejects invalid national transposition pagination at the schema boundary (#56)', () => {
    expect(() =>
      eurlex_get_relations.input.parse({
        celex_number: '32016L0680',
        relation_types: ['national_transposition'],
        limit: 0,
      }),
    ).toThrow();
  });

  it('the consolidated_version filter leaves other relation types untouched (CELEX-less amended_by survives)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        amendedBy: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/celex-less-amender',
            direction: 'incoming',
          }),
        ],
        consolidated: [
          makeRelationBinding({
            relatedWork:
              'http://publications.europa.eu/resource/cellar/69c567aa-0ce3-4ba7-b13d-7142a9225a3c',
            direction: 'incoming',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: ['amended_by', 'consolidated_version'],
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    // The CELEX-less consolidated row is dropped; the CELEX-less amended_by row is not.
    expect(result.relations.map((r) => r.relation_type)).toEqual(['amended_by']);
  });

  // --- #45: consolidated_version truncation reflects post-filter rows; filter pushed to SPARQL ---

  it('pushes the consolidated_version validity filter into SPARQL — required CELEX, no act-core REGEX (#45, #109)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        consolidated: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/genuine',
            direction: 'incoming',
            relatedCelex: '02016R0679-20160504',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: ['consolidated_version'],
    });
    await eurlex_get_relations.handler(input, ctx);

    const relSparql = mockQuery.mock.calls
      .map((c) => c[0] as string)
      .find((q) => q.includes('cdm:act_consolidated_based_on_resource_legal'))!;
    // The related CELEX is required via a two-arm UNION (direct CELEX or resource/celex/
    // owl:sameAs alias, #295), so CELEX-less artifacts never enter the page or truncation count.
    expect(relSparql).toContain('?relatedWork cdm:resource_legal_id_celex ?ownCelex .');
    expect(relSparql).toContain('http://publications.europa.eu/resource/celex/');
    expect(relSparql).not.toContain(
      'OPTIONAL { ?relatedWork cdm:resource_legal_id_celex ?relatedCelex . }',
    );
    // The based-on link reaches this act's consolidations alone, however numbered.
    expect(relSparql).not.toContain('REGEX');
  });

  it('requires the related CELEX with no act-core REGEX on the work_uri path (#45, #73, #109)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        sourceCelex: [makeSourceCelexBinding('32016R0679')],
        consolidated: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/genuine',
            direction: 'incoming',
            relatedCelex: '02016R0679-20160504',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      work_uri: GDPR_WORK_URI,
      relation_types: ['consolidated_version'],
    });
    await eurlex_get_relations.handler(input, ctx);

    const relSparql = mockQuery.mock.calls
      .map((call) => call[0] as string)
      .find((query) => query.includes('cdm:act_consolidated_based_on_resource_legal'))!;
    expect(relSparql).toContain('?relatedWork cdm:resource_legal_id_celex ?ownCelex .');
    expect(relSparql).toContain('http://publications.europa.eu/resource/celex/');
    expect(relSparql).not.toContain('REGEX');
  });

  it('leaves the CELEX OPTIONAL and adds no REGEX for non-consolidated relation types (issue #45)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        amendedBy: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/amender',
            direction: 'incoming',
            relatedCelex: '32026R1165',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: ['amended_by'],
    });
    await eurlex_get_relations.handler(input, ctx);

    const relSparql = mockQuery.mock.calls
      .map((c) => c[0] as string)
      .find((q) => !isResolutionQuery(q))!;
    expect(relSparql).toContain(
      'OPTIONAL { ?relatedWork cdm:resource_legal_id_celex ?relatedCelex . }',
    );
    expect(relSparql).not.toContain('REGEX');
  });

  it('does not set truncated when filtered consolidated_version artifacts fill the raw cap but valid rows are under it (issue #45)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    // One consolidation and one CELEX-less CONS_TEXT member at limit 2. The raw page
    // fills the cap of 2, but only the CELEX-bearing row survives the filter — so no
    // additional valid rows exist beyond this page.
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        consolidated: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/genuine',
            direction: 'incoming',
            relatedCelex: '02016R0679-20160504',
          }),
          makeRelationBinding({
            relatedWork:
              'http://publications.europa.eu/resource/cellar/69c567aa-0ce3-4ba7-b13d-7142a9225a3c',
            direction: 'incoming',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: ['consolidated_version'],
      limit: 2,
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result.total).toBe(1);
    expect(result.relations[0]?.related_celex_number).toBe('02016R0679-20160504');
    // The filtered-out artifact must not raise a false truncation hint.
    expect(getEnrichment(ctx).truncated).toBeUndefined();
  });

  it('does not infer continuation when valid consolidated_version rows exactly fill the cap', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    // Two genuine same-act consolidations at a cap of 2 with no sentinel row: this
    // is an exactly-full final page, not proof that another page exists.
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        consolidated: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/cons-1',
            direction: 'incoming',
            relatedCelex: '02016R0679-20160504',
          }),
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/cons-2',
            direction: 'incoming',
            relatedCelex: '02016R0679-20250101',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: ['consolidated_version'],
      limit: 2,
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result.has_more).toBe(false);
    expect(result.next_offset).toBeUndefined();
    expect(getEnrichment(ctx).truncated).toBeUndefined();
  });

  it('cites traverses both directions (citation graph is symmetric)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        cites: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/cited',
            direction: 'outgoing',
          }),
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/citer',
            direction: 'incoming',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: ['cites'],
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result.total).toBe(2);
    const directions = new Set(result.relations.map((r) => r.direction));
    expect(directions).toEqual(new Set(['outgoing', 'incoming']));

    const relSparql = mockQuery.mock.calls
      .map((c) => c[0] as string)
      .find((q) => !isResolutionQuery(q))!;
    expect(relSparql).toContain(`<${GDPR_WORK_URI}> cdm:work_cites_work ?relatedWork`);
    expect(relSparql).toContain(`?relatedWork cdm:work_cites_work <${GDPR_WORK_URI}>`);
  });

  // --- #39: incoming edges ordered newest-first, per-direction caps, paging, truncation ---

  it('orders each relation query by document date DESC and pages with LIMIT + OFFSET', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        amendedBy: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/amender',
            direction: 'incoming',
            relatedCelex: '32026R1165',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: ['amended_by'],
    });
    await eurlex_get_relations.handler(input, ctx);

    const relSparql = mockQuery.mock.calls
      .map((c) => c[0] as string)
      .find((q) => !isResolutionQuery(q))!;
    // Ordering fix: the newest related works land within the cap, not an arbitrary subset.
    expect(relSparql).toContain('ORDER BY DESC(?relatedDateMax)');
    expect(relSparql).toContain('cdm:work_date_document ?relatedDate');
    // The default page of 10 plus its private sentinel row (#183).
    expect(relSparql).toContain('LIMIT 11 OFFSET 0');
  });

  it('splits the per-direction cap for the symmetric cites relation (one LIMIT per direction)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        cites: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/cited',
            direction: 'outgoing',
          }),
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/citer',
            direction: 'incoming',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: ['cites'],
    });
    await eurlex_get_relations.handler(input, ctx);

    const citesSparql = mockQuery.mock.calls
      .map((c) => c[0] as string)
      .find((q) => q.includes('cdm:work_cites_work'))!;
    // Two independently-capped subqueries UNIONed — outgoing can't consume incoming's budget.
    expect(citesSparql).toContain('UNION');
    expect((citesSparql.match(/LIMIT /g) ?? []).length).toBe(2);
    expect((citesSparql.match(/OFFSET /g) ?? []).length).toBe(2);
  });

  it('orders the symmetric UNION so the sentinel row cannot displace a real relation', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        cites: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/cited',
            direction: 'outgoing',
          }),
        ],
      }),
    );

    await eurlex_get_relations.handler(
      eurlex_get_relations.input.parse({
        celex_number: '32016R0679',
        relation_types: ['cites'],
      }),
      ctx,
    );

    const citesSparql = mockQuery.mock.calls
      .map((c) => c[0] as string)
      .find((q) => q.includes('cdm:work_cites_work'))!;
    // The outer UNION projects ?relatedDateMax and orders on it, then on the work
    // URI (#100). Without that the union order is implementation-defined, and the
    // caller slices each direction to the cap after the fact — so an arbitrary
    // interleaving could keep the private continuation sentinel and drop a real
    // relation.
    expect(citesSparql).toContain(
      'SELECT ?relatedWork ?relatedCelexSample ?direction ?relatedDateMax (MAX(STR(?relatedTitle)) AS ?relatedTitleMax) WHERE {',
    );
    expect(
      citesSparql.trimEnd().endsWith('ORDER BY ?direction DESC(?relatedDateMax) ?relatedWork'),
    ).toBe(true);
  });

  it('passes offset through to the per-type queries and echoes it in the response', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        amendedBy: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/amender',
            direction: 'incoming',
            relatedCelex: '32026R1165',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: ['amended_by'],
      offset: 25,
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result.offset).toBe(25);
    const relSparql = mockQuery.mock.calls
      .map((c) => c[0] as string)
      .find((q) => !isResolutionQuery(q))!;
    expect(relSparql).toContain('OFFSET 25');
  });

  it('does not disclose continuation when a direction exactly fills its final page', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    // Two incoming amenders at a cap of 2 and no sentinel row: exact final page.
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        amendedBy: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/amender-1',
            direction: 'incoming',
            relatedCelex: '32026R1165',
          }),
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/amender-2',
            direction: 'incoming',
            relatedCelex: '32026R1166',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: ['amended_by'],
      limit: 2,
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result.relations).toHaveLength(2);
    expect(result.has_more).toBe(false);
    expect(result.next_offset).toBeUndefined();
    expect(getEnrichment(ctx).truncated).toBeUndefined();
  });

  it('proves continuation independently per direction without exposing sentinel rows', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        cites: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/outgoing-1',
            direction: 'outgoing',
          }),
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/outgoing-2',
            direction: 'outgoing',
          }),
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/incoming-1',
            direction: 'incoming',
          }),
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/incoming-2',
            direction: 'incoming',
          }),
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/incoming-sentinel',
            direction: 'incoming',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: ['cites'],
      limit: 2,
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result.relations.filter((relation) => relation.direction === 'outgoing')).toHaveLength(
      2,
    );
    expect(result.relations.filter((relation) => relation.direction === 'incoming')).toHaveLength(
      2,
    );
    expect(result.relations.map((relation) => relation.related_work_uri)).not.toContain(
      'http://publications.europa.eu/resource/cellar/incoming-sentinel',
    );
    expect(result.has_more).toBe(true);
    expect(result.next_offset).toBe(2);
    expect(getEnrichment(ctx)).toMatchObject({ truncated: true, shown: 4, cap: 2 });

    const citesSparql = mockQuery.mock.calls
      .map((call) => call[0] as string)
      .find((query) => query.includes('cdm:work_cites_work'))!;
    expect(citesSparql.match(/LIMIT 3/g)).toHaveLength(2);
    const text = (eurlex_get_relations.format!(result)[0] as { text: string }).text;
    expect(text).toContain('**Has more:** true');
    expect(text).toContain('**Next offset:** 2');
  });

  it('uses the service ceiling as the effective page size and continuation offset', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockMaxResults = 2;
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        amendedBy: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/amender-1',
            direction: 'incoming',
          }),
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/amender-2',
            direction: 'incoming',
          }),
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/amender-sentinel',
            direction: 'incoming',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: ['amended_by'],
      limit: 100,
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result.relations).toHaveLength(2);
    expect(result.has_more).toBe(true);
    expect(result.next_offset).toBe(2);
    expect(getEnrichment(ctx)).toMatchObject({ truncated: true, shown: 2, cap: 2 });
  });

  it('does not disclose continuation when every direction is short of the cap', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        amendedBy: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/amender',
            direction: 'incoming',
            relatedCelex: '32026R1165',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: ['amended_by'],
      limit: 2,
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result.has_more).toBe(false);
    expect(result.next_offset).toBeUndefined();
    expect(getEnrichment(ctx).truncated).toBeUndefined();
  });

  // --- #19: per-type queries so high-volume types don't starve rarer ones ---

  it('queries each requested type independently so a dense type cannot starve a sparse one', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    const manyCites = Array.from({ length: 100 }, (_, i) =>
      makeRelationBinding({
        relatedWork: `http://publications.europa.eu/resource/cellar/cited-${i}`,
        direction: 'incoming',
      }),
    );
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        cites: manyCites,
        legalBasis: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/tfeu-16',
            direction: 'outgoing',
            relatedCelex: '12016E016',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: ['cites', 'legal_basis'],
      limit: 100,
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    // The single legal_basis row survives alongside 100 cites — separate caps.
    expect(result.relations.some((r) => r.relation_type === 'legal_basis')).toBe(true);
    expect(result.relations.filter((r) => r.relation_type === 'cites')).toHaveLength(100);

    // Resolve + one query per requested type (no shared UNION).
    expect(mockQuery).toHaveBeenCalledTimes(3);
  });

  it('deduplicates identical relation rows within a type', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        amends: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/some-work',
            direction: 'outgoing',
          }),
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/some-work',
            direction: 'outgoing',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: ['amends'],
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result.total).toBe(1);
  });

  it('traverses and echoes a relation type named twice once', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        legalBasis: [
          makeRelationBinding({ relatedWork: `${CELLAR}lb-work`, direction: 'outgoing' }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: ['legal_basis', 'legal_basis'],
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    const relCalls = mockQuery.mock.calls
      .map((c) => c[0] as string)
      .filter((q) => !isResolutionQuery(q));
    expect(relCalls).toHaveLength(1);
    expect(result.requested_relation_types).toEqual(['legal_basis']);
    expect(result.relations).toHaveLength(1);
  });

  it('filters to requested relation_types only', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        legalBasis: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/lb-work',
            direction: 'outgoing',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: ['legal_basis'],
    });
    await eurlex_get_relations.handler(input, ctx);

    // Only the legal_basis predicate is queried — no cites, no amends.
    const relCalls = mockQuery.mock.calls
      .map((c) => c[0] as string)
      .filter((q) => !isResolutionQuery(q));
    expect(relCalls).toHaveLength(1);
    expect(relCalls[0]).toContain('cdm:resource_legal_based_on_resource_legal');
    expect(relCalls[0]).not.toContain('cdm:work_cites_work');
  });

  // --- #47: requested-but-empty relation types are made explicit ---

  it('echoes requested_relation_types and lists requested-but-empty types (issue #47)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    // GDPR shape: repeals, legal_basis, consolidated_version return edges; amends,
    // amended_by, repealed_by are empty this call.
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        repeals: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/dp-directive',
            direction: 'outgoing',
            relatedCelex: '31995L0046',
          }),
        ],
        legalBasis: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/tfeu-16',
            direction: 'outgoing',
            relatedCelex: '12016E016',
          }),
        ],
        consolidated: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/cons',
            direction: 'incoming',
            relatedCelex: '02016R0679-20160504',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: [
        'amends',
        'amended_by',
        'repeals',
        'repealed_by',
        'legal_basis',
        'consolidated_version',
      ],
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result.requested_relation_types).toEqual([
      'amends',
      'amended_by',
      'repeals',
      'repealed_by',
      'legal_basis',
      'consolidated_version',
    ]);
    // Exactly the three requested types with zero rows, in requested order.
    expect(result.empty_relation_types).toEqual(['amends', 'amended_by', 'repealed_by']);
  });

  it('reports no empty types when every requested type returns edges (issue #47)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        repeals: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/dp-directive',
            direction: 'outgoing',
            relatedCelex: '31995L0046',
          }),
        ],
        legalBasis: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/tfeu-16',
            direction: 'outgoing',
            relatedCelex: '12016E016',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: ['repeals', 'legal_basis'],
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result.requested_relation_types).toEqual(['repeals', 'legal_basis']);
    expect(result.empty_relation_types).toEqual([]);
  });

  it('echoes the full default type list in requested_relation_types when relation_types is omitted (issue #47)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    // Only legal_basis returns an edge; every other default type is empty this call.
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        legalBasis: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/tfeu-16',
            direction: 'outgoing',
            relatedCelex: '12016E016',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({ celex_number: '32016R0679' });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result.requested_relation_types).toEqual([...RELATION_TYPES]);
    expect(result.empty_relation_types).not.toContain('legal_basis');
    // Every default type except the one that returned an edge.
    expect(result.empty_relation_types).toHaveLength(RELATION_TYPES.length - 1);
  });

  // --- work_uri alternative (issue #8) ---

  it('reads the source identity on the work_uri path for an incoming type, and nothing more for an act (#199)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        sourceCelex: [makeSourceCelexBinding('32016R0679')],
        amendedBy: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/amend-work',
            direction: 'incoming',
            relatedCelex: '32022R0000',
          }),
        ],
      }),
    );

    const result = await eurlex_get_relations.handler(
      eurlex_get_relations.input.parse({ work_uri: GDPR_WORK_URI, relation_types: ['amended_by'] }),
      ctx,
    );

    // The identity names a treaty article's versions; an act's names none, so the
    // page reads the work alone, and the identity is echoed.
    expect(result.celex_number).toBe('32016R0679');
    expect(result.relations.map((r) => [r.relation_type, r.recorded_against])).toEqual([
      ['amended_by', undefined],
    ]);
    const sent = mockQuery.mock.calls.map((call) => call[0] as string);
    expect(sent.filter((q) => q.includes('SELECT ?sourceCelex WHERE'))).toHaveLength(1);
    expect(sent.some(isResolutionQuery)).toBe(false);
    expect(pageQueries()).toEqual([
      expect.stringContaining(
        `?relatedWork cdm:resource_legal_amends_resource_legal <${GDPR_WORK_URI}>`,
      ),
    ]);
  });

  describe('bare work copy check (#248)', () => {
    const args = { work_uri: GDPR_WORK_URI, relation_types: ['amends'] };
    const unavailable = serviceUnavailable('CELLAR unavailable', { reason: 'sparql_timeout' });
    const withoutAlias = { sourceCelex: { type: 'literal', value: '32016R0679' } };
    it.each(['identity', 'resolver'])(
      'keeps primary rows when the optional %s fails',
      async (stage) => {
        const route = routeQuery({
          amends: [
            makeRelationBinding({ relatedWork: 'http://example.test/act', direction: 'outgoing' }),
          ],
        });
        mockQuery.mockImplementation(async (q: string) => {
          if (q.includes('SELECT ?sourceCelex WHERE')) {
            if (stage === 'identity') throw unavailable;
            return [withoutAlias];
          }
          if (isResolutionQuery(q)) throw unavailable;
          return route(q);
        });
        const result = await runToolContract(eurlex_get_relations, args);
        expect(result.structuredContent).toMatchObject({
          work_uri: GDPR_WORK_URI,
          total: 1,
          notice: expect.stringContaining('Relations may be incomplete'),
        });
        expect(contentText(result)).toContain('Relations may be incomplete');
      },
    );

    it('reports a failed copy check without claiming a definitive empty result', async () => {
      mockQuery.mockImplementation(async (q: string) => {
        if (isResolutionQuery(q)) throw unavailable;
        return q.includes('SELECT ?sourceCelex WHERE') ? [withoutAlias] : [];
      });
      const result = await runToolContract(eurlex_get_relations, {
        ...args,
        relation_types: ['cites'],
      });
      expect(result.structuredContent).toMatchObject({
        total: 0,
        celex_number: '32016R0679',
        notice: expect.stringContaining('Relations may be incomplete'),
      });
      expect(contentText(result)).not.toContain('has no CDM relations');
    });

    it.each([[], [makeResolveBinding(GDPR_WORK_URI)]])(
      'stays on the supplied URI without a different target (%#)',
      async (...rows) => {
        mockQuery.mockImplementation(routeQuery({ sourceCelex: [withoutAlias], resolve: rows }));
        const result = await runToolContract(eurlex_get_relations, args);
        expect(result.structuredContent).toMatchObject({ work_uri: GDPR_WORK_URI });
        expect(contentText(result)).not.toContain('Traversed the work');
      },
    );

    it('propagates required identity failure, cancellation and programmer errors', async () => {
      const call = (types: string[], signal?: AbortSignal) =>
        eurlex_get_relations.handler(
          eurlex_get_relations.input.parse({ ...args, relation_types: types }),
          createMockContext({ errors: eurlex_get_relations.errors, ...(signal ? { signal } : {}) }),
        );
      mockQuery.mockRejectedValueOnce(unavailable);
      await expect(call(['cites'])).rejects.toBe(unavailable);
      const controller = new AbortController();
      mockQuery.mockResolvedValueOnce([withoutAlias]).mockImplementationOnce(async () => {
        controller.abort();
        throw unavailable;
      });
      await expect(call(['amends'], controller.signal)).rejects.toBe(unavailable);
      for (const error of [
        new McpError(JsonRpcErrorCode.RequestCancelled, 'cancelled'),
        new TypeError('invalid result'),
      ]) {
        mockQuery.mockRejectedValueOnce(error);
        await expect(call(['amends'])).rejects.toBe(error);
      }
    });
  });

  it('checks a bare work_uri for copies without echoing its CELEX for outgoing types', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        sourceCelex: [makeSourceCelexBinding('32016R0679')],
        amends: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/amend-work',
            direction: 'outgoing',
            relatedCelex: '32022R0000',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      work_uri: GDPR_WORK_URI,
      relation_types: ['amends'],
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result.work_uri).toBe(GDPR_WORK_URI);
    // Only incoming types consume and echo the bare source CELEX (#199).
    expect(result.celex_number).toBeUndefined();
    expect(result.total).toBe(1);
    expect(result.relations[0]?.relation_type).toBe('amends');

    expect(mockQuery).toHaveBeenCalledTimes(3);
    expect(isProvisionsQuery(mockQuery.mock.calls[2]?.[0] as string)).toBe(true);
    expect(mockQuery.mock.calls.map((call) => call[0] as string)).not.toContainEqual(
      expect.stringContaining('VALUES ?celexNumber'),
    );
    expect(mockQuery.mock.calls[0]?.[0]).toContain('SELECT ?sourceCelex WHERE');
    const relSparql = mockQuery.mock.calls[1]?.[0] as string;
    expect(relSparql).toContain(`<${GDPR_WORK_URI}>`);
  });

  it('resolves and echoes the source CELEX when a constrained type needs it (#73)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        sourceCelex: [makeSourceCelexBinding('32016L0680')],
        nationalTransposition: [
          makeRelationBinding({
            relatedWork: CZECH_MEASURE_WORK_URI,
            direction: 'incoming',
            relatedCelex: '72016L0680CZE_225030',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      work_uri: DIRECTIVE_680_WORK_URI,
      relation_types: ['national_transposition'],
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    // Source identity, traversal, and the first page's per-member-state count (#182);
    // no CELEX→work lookup is needed.
    expect(mockQuery).toHaveBeenCalledTimes(3);
    const sent = mockQuery.mock.calls.map((call) => call[0] as string);
    expect(sent.filter((q) => q.includes('SELECT ?sourceCelex WHERE'))).toHaveLength(1);
    expect(sent.filter(isSummaryQuery)).toHaveLength(1);
    expect(sent.some(isResolutionQuery)).toBe(false);
    // The third query is the national_transposition page itself.
    expect(pageQueries()).toEqual([
      expect.stringContaining('cdm:measure_national_implementing_implements_resource_legal'),
    ]);
    expect(result.relations.map((r) => r.related_celex_number)).toEqual(['72016L0680CZE_225030']);
    // The resolved identity reaches structuredContent…
    expect(result.celex_number).toBe('32016L0680');
    expect(result.work_uri).toBe(DIRECTIVE_680_WORK_URI);
    // …and the text channel, so both surfaces name the act the traversal matched.
    const text = (eurlex_get_relations.format!(result)[0] as { text: string }).text;
    expect(text).toContain('Relations for 32016L0680');
  });

  // --- Input guard: exactly one identifier (issue #8) ---

  it('throws ctx.fail("invalid_identifier_args") when neither celex_number nor work_uri is given', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    const input = eurlex_get_relations.input.parse({});
    await expect(eurlex_get_relations.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_identifier_args' },
    });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('throws ctx.fail("invalid_identifier_args") when both celex_number and work_uri are given', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      work_uri: GDPR_WORK_URI,
    });
    await expect(eurlex_get_relations.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_identifier_args' },
    });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('treats work_uri:"" as absent and routes to celex_number path (form-client regression)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        amendedBy: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/amend-work',
            direction: 'incoming',
            relatedCelex: '32022R0000',
          }),
        ],
      }),
    );

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      work_uri: '',
      relation_types: ['amended_by'],
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result.celex_number).toBe('32016R0679');
    expect(result.work_uri).toBe(GDPR_WORK_URI);
    expect(result.total).toBe(1);
    // CELEX resolve fired (call 0) + one relation query and its provisions follow-up —
    // work_uri:"" treated as absent.
    expect(mockQuery).toHaveBeenCalledTimes(3);
    expect(isResolutionQuery(mockQuery.mock.calls[0]?.[0] as string)).toBe(true);
  });

  // --- Error contract: not_found ---

  it('throws ctx.fail("not_found") when CELEX resolves to no work URI', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(routeQuery({ resolve: [] }));

    const input = eurlex_get_relations.input.parse({ celex_number: '99999X0000' });
    await expect(eurlex_get_relations.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'not_found' },
    });
  });

  it('bounds the CELEX the not_found message echoes (#135)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(routeQuery({ resolve: [] }));
    const celex = `32016R0679${'0'.repeat(50_000)}`;

    await expect(
      eurlex_get_relations.handler(eurlex_get_relations.input.parse({ celex_number: celex }), ctx),
    ).rejects.toMatchObject({
      data: { reason: 'not_found' },
      message: `No CELLAR work found for CELEX: ${celex.slice(0, 100)}…`,
    });
  });

  it('fails a CELEX longer than any CELLAR holds as not_found without a query (#199)', async () => {
    mockQuery.mockImplementation(routeQuery({ resolve: [] }));
    const longest = `32016R0679${'0'.repeat(90)}`;
    const fail = (celex_number: string) =>
      expect(
        eurlex_get_relations.handler(
          eurlex_get_relations.input.parse({ celex_number }),
          createMockContext({ errors: eurlex_get_relations.errors }),
        ),
      ).rejects.toMatchObject({ code: JsonRpcErrorCode.NotFound, data: { reason: 'not_found' } });

    await fail(longest);
    expect(mockQuery.mock.calls.some(([q]) => isResolutionQuery(q as string))).toBe(true);

    mockQuery.mockClear();
    await fail(`${longest}0`);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('traverses a work_uri longer than any CELLAR work URI as an empty page without a query (#199)', async () => {
    mockQuery.mockImplementation(routeQuery({}));
    const read = (length: number) =>
      eurlex_get_relations.handler(
        eurlex_get_relations.input.parse({
          work_uri: `${CELLAR}${'a'.repeat(length - CELLAR.length)}`,
        }),
        createMockContext({ errors: eurlex_get_relations.errors }),
      );

    await read(256);
    expect(mockQuery).toHaveBeenCalled();

    mockQuery.mockClear();
    const result = await read(257);
    expect(result.total).toBe(0);
    expect(result.relations).toEqual([]);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  describe('#196 a celex_number one numbering convention away from a held CELEX', () => {
    const literal = (value: string) => ({ type: 'literal', value });

    /**
     * CELLAR holding no work for the CELEX sent, answering the held-forms query with
     * the CELEX of `held` it lists and the base-act query with `bases`. Both are
     * routed ahead of routeQuery, which reads the base-act query's consolidation
     * predicate as a consolidated-relation page.
     */
    const routeMiss = ({ held = [], bases = [] }: { held?: string[]; bases?: Row[] }) => {
      const route = routeQuery({ resolve: [] });
      mockQuery.mockImplementation(async (q: string) => {
        if (q.includes('VALUES ?heldCelex')) {
          return held
            .filter((c) => q.includes(`"${c}"^^xsd:string`))
            .map((c) => ({ heldCelex: literal(c) }));
        }
        if (q.includes('VALUES ?baseCelex')) return bases;
        return route(q);
      });
    };

    const heldQueries = () =>
      mockQuery.mock.calls
        .map((c) => c[0] as string)
        .filter((q) => q.includes('VALUES ?heldCelex') || q.includes('VALUES ?baseCelex'));

    type ErrorEnvelope = {
      error: { data: { held_celex?: string[]; reason: string }; message: string };
    };
    const call = async (input: Record<string, unknown>) => {
      const response = await runToolContract(eurlex_get_relations, input);
      return { response, error: (response.structuredContent as ErrorEnvelope).error };
    };

    it('names each held CELEX in the message, data.held_celex, and content[] as code', async () => {
      routeMiss({
        bases: [
          {
            baseCelex: literal('32006R1907'),
            baseWorkUri: literal(`${CELLAR}32006R1907`),
            carriesCore: literal('1'),
            current: literal('2026-06-22|02006R1907-20260622'),
            inEffect: literal('2025-10-23|02006R1907-20251023'),
          },
        ],
      });
      const { response, error } = await call({ celex_number: '02006R1907-20260101' });
      expect(response.isError).toBe(true);
      expect(error.data.reason).toBe('not_found');
      expect(error.message).toBe(
        'No CELLAR work found for CELEX: 02006R1907-20260101. CELLAR holds 02006R1907-20251023, the consolidated version of 32006R1907 in effect on 2026-01-01, and 02006R1907-20260622, its current one.',
      );
      expect(error.data.held_celex).toEqual(['02006R1907-20251023', '02006R1907-20260622']);
      const read = readCommonMark(contentText(response));
      for (const celex of [
        '02006R1907-20260101',
        '02006R1907-20251023',
        '02006R1907-20260622',
        '32006R1907',
      ]) {
        expect(read).toContain(`⟨code_inline:${celex}⟩`);
      }
      expect(heldQueries()).toHaveLength(1);
      // The miss ends the call: no relation page is read.
      expect(pageQueries().filter((q) => !heldQueries().includes(q))).toEqual([]);
    });

    it('fails a CELEX whose forms CELLAR does not hold as before: same message, no held_celex', async () => {
      routeMiss({ held: ['52026AG0012(01)'] });
      const { error } = await call({ celex_number: '52026AG9999' });
      expect(error.data.reason).toBe('not_found');
      expect(error.message).toBe('No CELLAR work found for CELEX: 52026AG9999');
      expect(error.data).not.toHaveProperty('held_celex');
    });

    it('sends no held-CELEX query for the miss of a resource/celex alias work_uri', async () => {
      routeMiss({ held: ['52026AG0012(01)'] });
      const { error } = await call({
        work_uri: 'http://publications.europa.eu/resource/celex/52026AG0012',
      });
      expect(error.data.reason).toBe('not_found');
      expect(error.message).toBe('No CELLAR work found for CELEX: 52026AG0012');
      expect(error.data).not.toHaveProperty('held_celex');
      expect(heldQueries()).toEqual([]);
    });
  });

  // --- Empty pages ---

  it('returns an empty first page listing every type as empty when every relation query returns empty', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    // resolve succeeds; all per-type queries return [].
    mockQuery.mockImplementation(routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)] }));

    const input = eurlex_get_relations.input.parse({ celex_number: '32016R0679' });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result).toMatchObject({ relations: [], total: 0, offset: 0, has_more: false });
    expect(result.empty_relation_types).toEqual([...RELATION_TYPES]);
    expect(getEnrichment(ctx).notice).toContain('32016R0679');
  });

  it('returns an exhausted non-zero page with source and requested-type state intact', async () => {
    const ctx = createMockContext({ errors: eurlex_get_relations.errors });
    mockQuery.mockImplementation(routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)] }));

    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: ['amended_by', 'legal_basis'],
      offset: 50,
      limit: 25,
    });
    const result = await eurlex_get_relations.handler(input, ctx);

    expect(result).toEqual({
      celex_number: '32016R0679',
      work_uri: GDPR_WORK_URI,
      relations: [],
      total: 0,
      offset: 50,
      has_more: false,
      requested_relation_types: ['amended_by', 'legal_basis'],
      empty_relation_types: ['amended_by', 'legal_basis'],
    });
    expect(result.next_offset).toBeUndefined();
    expect(getEnrichment(ctx).truncated).toBeUndefined();
    const text = (eurlex_get_relations.format!(result)[0] as { text: string }).text;
    expect(text).toContain('32016R0679');
    expect(text).toContain('offset 50');
    expect(text).toContain('**Has more:** false');
  });

  it('distinguishes an empty later page from a known miss on both surfaces (#315)', async () => {
    mockQuery.mockImplementation(routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)] }));

    const result = await runToolContract(eurlex_get_relations, {
      celex_number: '32016R0679',
      relation_types: ['amended_by', 'legal_basis'],
      offset: 50,
      limit: 25,
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      celex_number: '32016R0679',
      work_uri: GDPR_WORK_URI,
      relations: [],
      total: 0,
      offset: 50,
      has_more: false,
      requested_relation_types: ['amended_by', 'legal_basis'],
      empty_relation_types: ['amended_by', 'legal_basis'],
      notice:
        'No rows at offset 50. The results may end before this page or nothing may match. Retry with offset 0.',
    });
    expect(contentText(result)).toContain(
      'No rows at offset 50. The results may end before this page or nothing may match. Retry with offset 0.',
    );
  });

  // --- Format ---

  it('format groups relations by type and direction, renders CELEX, work URI, and offset', () => {
    const output = {
      celex_number: '32016R0679',
      work_uri: GDPR_WORK_URI,
      relations: [
        {
          relation_type: 'amended_by',
          direction: 'incoming',
          related_work_uri: 'http://publications.europa.eu/resource/cellar/amend',
          related_celex_number: '32022R0000',
        },
        {
          relation_type: 'legal_basis',
          direction: 'outgoing',
          related_work_uri: 'http://publications.europa.eu/resource/cellar/basis',
        },
      ],
      total: 2,
      offset: 0,
      has_more: false,
      requested_relation_types: ['amended_by', 'legal_basis', 'repeals'],
      empty_relation_types: ['repeals'],
    };
    const blocks = eurlex_get_relations.format!(output);
    expect(blocks[0]?.type).toBe('text');
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('32016R0679');
    expect(text).toContain('32022R0000');
    expect(text).toContain('amended_by');
    expect(text).toContain('legal_basis');
    // The pagination offset reaches the text channel (format parity).
    expect(text).toContain('offset 0');
    // #47: requested + empty type coverage reaches the text channel too. 'repeals'
    // appears only in the requested/empty lists (not the relations), so its presence
    // proves both lists render.
    expect(text).toContain('**Requested types:**');
    expect(text).toContain('repeals');
    expect(text).toContain('**Empty types (this page):**');
    expect(text).toContain('**Has more:** false');
  });

  it('format renders "none" for empty_relation_types when every requested type returned edges (issue #47)', () => {
    const output = {
      celex_number: '32016R0679',
      work_uri: GDPR_WORK_URI,
      relations: [
        {
          relation_type: 'legal_basis',
          direction: 'outgoing',
          related_work_uri: 'http://publications.europa.eu/resource/cellar/basis',
        },
      ],
      total: 1,
      offset: 0,
      has_more: false,
      requested_relation_types: ['legal_basis'],
      empty_relation_types: [],
    };
    const text = (eurlex_get_relations.format!(output)[0] as { text: string }).text;
    expect(text).toContain('**Requested types:** legal_basis');
    expect(text).toContain('**Empty types (this page):** none');
  });

  // --- Upstream and caller text in content[] reads back as written (add-tool 2.35) ---

  describe('Markdown in content[]', () => {
    /** Real-shaped upstream values carrying everything CommonMark could parse as syntax. */
    const HOSTILE_TITLE =
      'Judgment *of* the _Court_ `x` [link](http://e.test) <b>bold</b> a|b \\ end\r\n# Case C-1/24\n- not a list\n1. not ordered\n> not a quote';
    const HOSTILE_CELEX = '62024CJ0312*_[1]';
    const HOSTILE_RELATED = 'http://publications.europa.eu/resource/cellar/r*1_[x]';
    const HOSTILE_SOURCE = 'http://publications.europa.eu/resource/cellar/s*1_[x](y)';

    it('reads every row value back as written, on a work_uri given with Markdown in it', async () => {
      mockQuery.mockImplementation(
        routeQuery({
          interpretedBy: [
            {
              ...makeRelationBinding({
                relatedWork: HOSTILE_RELATED,
                direction: 'incoming',
                relatedCelex: HOSTILE_CELEX,
              }),
              relatedDateMax: { type: 'literal', value: '2026-06-04' },
              relatedTitleMax: { type: 'literal', value: HOSTILE_TITLE },
            },
          ],
        }),
      );
      const result = await runToolContract(eurlex_get_relations, {
        work_uri: HOSTILE_SOURCE,
        relation_types: ['interpreted_by'],
      });
      // structuredContent keeps every value as upstream sent it.
      expect(result.structuredContent).toMatchObject({
        work_uri: HOSTILE_SOURCE,
        relations: [
          {
            related_work_uri: HOSTILE_RELATED,
            related_celex_number: HOSTILE_CELEX,
            related_title: HOSTILE_TITLE,
          },
        ],
      });
      const read = readCommonMark(contentText(result));
      expect(read).toContain(`Relations for ${HOSTILE_SOURCE} (1 in this page, offset 0)`);
      expect(read).toContain(`⟨strong⟩Work URI:⟨/strong⟩ ${HOSTILE_SOURCE}`);
      expect(read).toContain(
        `${HOSTILE_CELEX} (${HOSTILE_RELATED}) · 2026-06-04 · ${HOSTILE_TITLE}`,
      );
      // The title opened no heading, list, or quote of its own: one list item, one heading per group.
      expect(read.match(/⟨list_item_open⟩/g)).toHaveLength(1);
      expect(read.match(/⟨heading_open⟩/g)).toHaveLength(2);
      expect(read).not.toContain('⟨blockquote_open⟩');
    });

    it('reads a notice echoing the work_uri back as written', async () => {
      mockQuery.mockImplementation(routeQuery({}));
      const result = await runToolContract(eurlex_get_relations, {
        work_uri: HOSTILE_SOURCE,
        relation_types: ['cites'],
      });
      const notice = (result.structuredContent as { notice: string }).notice;
      expect(notice).toContain(`Work ${HOSTILE_SOURCE} has no CDM relations`);
      expect(readCommonMark(contentText(result))).toContain(
        `⟨blockquote_open⟩\n\n${notice}\n\n⟨blockquote_close⟩`,
      );
    });
  });

  // --- #60: control characters in work_uri must not reach the SPARQL IRI ---

  describe('control characters in work_uri (#60)', () => {
    /**
     * work_uri is interpolated straight into `<${workUri}>` when a relation arm is
     * built, so a value carrying an IRI-forbidden character produces a malformed IRI
     * and leaks Virtuoso's compiler error — with the internal query text attached —
     * in place of the tool's own error. Confirmed live for a tab and a newline. The
     * guard this replaced tested only for a literal space.
     */
    it.each([
      ['a newline', `${GDPR_WORK_URI}\nX`],
      ['a tab', `${GDPR_WORK_URI}\tX`],
      ['a carriage return', `${GDPR_WORK_URI}\rX`],
      ['a space', `${GDPR_WORK_URI} X`],
      ['an opening angle bracket', `${GDPR_WORK_URI}<X`],
      ['a closing angle bracket', `${GDPR_WORK_URI}>X`],
      ['a double quote', `${GDPR_WORK_URI}"X`],
      // The rest of the IRIREF exclusion set, each confirmed live to leak SP030 (#140).
      ['a brace', `${GDPR_WORK_URI}{X}`],
      ['a pipe', `${GDPR_WORK_URI}|X`],
      ['U+0001', `${GDPR_WORK_URI}\x01X`],
      // Unicode whitespace outside U+0000–U+0020, which only the \s half of the guard catches.
      ['a no-break space', `${GDPR_WORK_URI} X`],
      ['a line separator', `${GDPR_WORK_URI} X`],
    ])('rejects a work_uri containing %s at the schema, before any query', async (_label, uri) => {
      mockQuery.mockResolvedValue([]);
      const result = await runToolContract(eurlex_get_relations, { work_uri: uri });
      expect(result.isError).toBe(true);
      expect(contentText(result)).toContain('control characters');
      // content[] carries the message Markdown-escaped (`\|`); the raw set is on structuredContent.
      const { error } = result.structuredContent as { error: { message: string } };
      expect(error.message).toContain('{ } | ^');
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('still accepts a legitimate work_uri', () => {
      expect(() => eurlex_get_relations.input.parse({ work_uri: GDPR_WORK_URI })).not.toThrow();
    });
  });

  // --- #69: CELEX shape gate at the schema layer ---

  describe('CELEX shape validation (#69)', () => {
    it.each([
      ['a bare zero', '0'],
      ['a stray word', 'hello'],
      ['whitespace only', '   '],
    ])('rejects %s before any CELLAR request', (_label, value) => {
      expect(() => eurlex_get_relations.input.parse({ celex_number: value })).toThrow();
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it.each([
      ['sector 0, consolidated version', '02016R0679-20160504'],
      ['sector 1, treaty reference with slashes', '11957A/PRO/CJ/09'],
      ['sector 2, external relations', '22001D0815'],
      ['sector 3, regulation', '32016R0679'],
      ['sector 3, corrigendum marker', '32016R0679R(02)'],
      ['sector 4, complementary legislation', '42002D0234'],
      ['sector 5, preparatory act', '52016PC0001'],
      ['sector 6, case law', '62024CJ0629'],
      ['sector 7, national implementing measure', '72014L0056FIN_240353'],
      ['sector 8, national case law', '82003PT1111(51)'],
      ['sector 9, parliamentary question', '91980E001013'],
      ['sector C, OJ C series', 'C/2026/01104'],
      ['sector E, EFTA document', 'E2016C0186'],
    ])('accepts a real %s', (_label, celex) => {
      expect(() => eurlex_get_relations.input.parse({ celex_number: celex })).not.toThrow();
    });

    it('still routes celex_number "" to the handler and its identifier guard', async () => {
      const ctx = createMockContext({ errors: eurlex_get_relations.errors });

      // The blank-field convention survives the new pattern: "" is a union member,
      // so a form client's empty box reaches the handler's friendly guard rather
      // than a schema rejection.
      const input = eurlex_get_relations.input.parse({ celex_number: '' });
      await expect(eurlex_get_relations.handler(input, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_identifier_args' },
      });
      expect(mockQuery).not.toHaveBeenCalled();
    });
  });

  // --- CELEX input normalization ---

  describe('CELEX normalization', () => {
    it('trims surrounding whitespace before validating', () => {
      expect(eurlex_get_relations.input.parse({ celex_number: ' 32016R0679 ' }).celex_number).toBe(
        '32016R0679',
      );
    });

    it('uppercases a lowercase CELEX before validating', () => {
      expect(eurlex_get_relations.input.parse({ celex_number: '32016r0679' }).celex_number).toBe(
        '32016R0679',
      );
    });

    /**
     * A whitespace-only value is not the `''` union member, so it takes the regex
     * branch, trims to `''` there, and fails the six-character floor — a schema
     * rejection, not the handler's identifier guard.
     */
    it('still rejects a whitespace-only celex_number at the schema', () => {
      expect(() => eurlex_get_relations.input.parse({ celex_number: '   ' })).toThrow();
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('hands the handler the normalized CELEX', async () => {
      const ctx = createMockContext({ errors: eurlex_get_relations.errors });
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(GDPR_WORK_URI)],
          amendedBy: [
            makeRelationBinding({
              relatedWork: 'http://publications.europa.eu/resource/cellar/amender',
              direction: 'incoming',
              relatedCelex: '32022R0000',
            }),
          ],
        }),
      );

      const input = eurlex_get_relations.input.parse({
        celex_number: '   32016r0679   ',
        relation_types: ['amended_by'],
      });
      const result = await eurlex_get_relations.handler(input, ctx);

      expect(result.celex_number).toBe('32016R0679');
      expect(mockQuery.mock.calls[0]?.[0] as string).toContain(
        'VALUES ?celexNumber { "32016R0679"^^xsd:string }',
      );
    });
  });

  // --- #147: pasted identifier forms ---

  describe('pasted identifier forms (#147)', () => {
    const AMENDER = makeRelationBinding({
      relatedWork: `${CELLAR}amender`,
      direction: 'incoming',
      relatedCelex: '32022R0000',
    });

    const traverse = async (args: Record<string, unknown>) => {
      mockQuery.mockImplementation(
        routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)], amendedBy: [AMENDER] }),
      );
      const result = await runToolContract(eurlex_get_relations, {
        relation_types: ['amended_by'],
        ...args,
      });
      expect(result.isError).toBeFalsy();
      const structured = eurlex_get_relations.output.parse(result.structuredContent);
      const queries = mockQuery.mock.calls.map((c) => c[0] as string);
      return { structured, queries };
    };

    it.each([
      ['a CELEX: prefix', 'CELEX:32016R0679', '32016R0679'],
      ['an encoded prefix', 'CELEX%3A32016r0679', '32016R0679'],
      [
        'a legal-content URL',
        'https://eur-lex.europa.eu/legal-content/EN/ALL/?uri=CELEX:32016R0679',
        '32016R0679',
      ],
    ])('reads celex_number given as %s', async (_label, value, celex) => {
      const { structured, queries } = await traverse({ celex_number: value });

      expect(structured.celex_number).toBe(celex);
      expect(structured.work_uri).toBe(GDPR_WORK_URI);
      expect(structured.relations).toHaveLength(1);
      expect(queries[0]).toContain(`VALUES ?celexNumber { "${celex}"^^xsd:string }`);
    });

    it('still rejects a celex_number URL naming no CELEX at the schema', () => {
      expect(() =>
        eurlex_get_relations.input.parse({
          celex_number: 'https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=OJ:L:2016:119:TOC',
        }),
      ).toThrow(/celex_number must be a CELEX identifier/);
    });

    it('traverses an https work_uri as its http form', async () => {
      const { structured, queries } = await traverse({
        work_uri: GDPR_WORK_URI.replace('http:', 'https:'),
      });

      expect(structured.work_uri).toBe(GDPR_WORK_URI);
      expect(structured.relations).toHaveLength(1);
      expect(queries.some((q) => q.includes(`<${GDPR_WORK_URI}>`))).toBe(true);
      expect(queries.some((q) => q.includes('https://publications'))).toBe(false);
    });

    it.each([
      ['http', 'http://publications.europa.eu/resource/celex/32016R0679'],
      ['https', 'https://publications.europa.eu/resource/celex/32016R0679'],
    ])('traverses a resource/celex alias work_uri over %s as its CELEX', async (_label, uri) => {
      const { structured, queries } = await traverse({ work_uri: uri });

      expect(structured.celex_number).toBe('32016R0679');
      expect(structured.work_uri).toBe(GDPR_WORK_URI);
      expect(structured.relations).toHaveLength(1);
      expect(queries.some((q) => q.includes('/resource/celex/32016R0679>'))).toBe(false);
    });

    it('still refuses a celex_number and an alias work_uri together', async () => {
      const result = await runToolContract(eurlex_get_relations, {
        celex_number: '32016R0679',
        work_uri: 'http://publications.europa.eu/resource/celex/32016R0679',
      });
      expect(
        (result.structuredContent as { error: { data: { reason: string } } }).error.data.reason,
      ).toBe('invalid_identifier_args');
      expect(mockQuery).not.toHaveBeenCalled();
    });
  });

  // --- #143: relation_types case and separator variants, per item ---

  describe('relation_types variants (#143)', () => {
    it('serves each item of relation_types as its canonical member', () => {
      expect(
        eurlex_get_relations.input.parse({
          celex_number: '32016R0679',
          relation_types: ['Cites', 'AMENDED-BY', ' national_Transposition '],
        }).relation_types,
      ).toEqual(['cites', 'amended_by', 'national_transposition']);
    });

    it('traverses the canonical type a variant names', async () => {
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(GDPR_WORK_URI)],
          amendedBy: [
            makeRelationBinding({
              relatedWork: `${CELLAR}amender`,
              direction: 'incoming',
              relatedCelex: '32022R0000',
            }),
          ],
        }),
      );
      const result = await runToolContract(eurlex_get_relations, {
        celex_number: '32016R0679',
        relation_types: ['Amended_By'],
      });
      const structured = eurlex_get_relations.output.parse(result.structuredContent);
      expect(structured.requested_relation_types).toEqual(['amended_by']);
      expect(structured.relations.map((r) => r.relation_type)).toEqual(['amended_by']);
    });

    it('still rejects an item naming no relation type', () => {
      const result = eurlex_get_relations.input.safeParse({
        celex_number: '32016R0679',
        relation_types: ['Cites', 'quotes'],
      });
      expect(result.success).toBe(false);
      expect(result.error?.issues[0]?.path).toEqual(['relation_types', 1]);
    });
  });

  // --- #194: celex, the key callers guess for celex_number ---

  describe('input aliases (#194)', () => {
    const sentQueries = () => mockQuery.mock.calls.map((c) => c[0] as string);

    /** Call the tool with arguments as a client sends them, keys the schema omits included. */
    const callTool = (args: Record<string, unknown>) =>
      runToolContract(eurlex_get_relations, args as z.input<typeof eurlex_get_relations.input>);

    it('serves celex as celex_number, normalized: the same queries, page, and content[]', async () => {
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(GDPR_WORK_URI)],
          amendedBy: [
            makeRelationBinding({
              relatedWork: `${CELLAR}amender`,
              direction: 'incoming',
              relatedCelex: '32022R0000',
            }),
          ],
        }),
      );
      const viaTarget = await callTool({
        celex_number: 'celex:32016r0679',
        relation_types: ['amended_by'],
      });
      const targetQueries = sentQueries();
      mockQuery.mockClear();

      const viaAlias = await callTool({
        celex: 'celex:32016r0679',
        relation_types: ['amended_by'],
      });

      expect(viaAlias.isError).toBeFalsy();
      expect(viaAlias.structuredContent).toMatchObject({
        celex_number: '32016R0679',
        work_uri: GDPR_WORK_URI,
        relations: [{ relation_type: 'amended_by', related_celex_number: '32022R0000' }],
      });
      expect(viaAlias.structuredContent).toStrictEqual(viaTarget.structuredContent);
      expect(viaAlias.content).toStrictEqual(viaTarget.content);
      expect(sentQueries()).toStrictEqual(targetQueries);
      expect(targetQueries[0]).toContain('VALUES ?celexNumber { "32016R0679"^^xsd:string }');
    });

    it('rejects celex sent beside celex_number with the alias hint, before any CELLAR request', async () => {
      const hint = 'celex is an alias of celex_number; send one of them, not both.';

      const result = await callTool({ celex: '32016R0679', celex_number: '32016R0679' });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, data: { recovery: { hint } } },
      });
      expect(contentText(result)).toContain(hint);
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it.each(['identifier', 'id'])(
      'still rejects %s, which could name celex_number or work_uri',
      async (key) => {
        const hint = `Unknown key ${key}. This tool accepts: celex_number, work_uri, relation_types, member_states, article, include_citation_paragraphs, related_sectors, offset, limit.`;

        const result = await callTool({ [key]: '32016R0679' });

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { code: JsonRpcErrorCode.InvalidParams, data: { recovery: { hint } } },
        });
        expect(contentText(result)).toContain(hint);
        expect(mockQuery).not.toHaveBeenCalled();
      },
    );
  });

  // --- #73: ambiguous source identity on the work_uri path ---

  describe('multi-CELEX source work (#73)', () => {
    const MULTI_CELEX_MEASURE_WORK_URI = HUNGARIAN_MEASURE_WORK_URI;

    it('requests a second CELEX row so an ambiguous identity is detectable', async () => {
      const ctx = createMockContext({ errors: eurlex_get_relations.errors });
      mockQuery.mockImplementation(
        routeQuery({
          sourceCelex: [makeSourceCelexBinding('32016L0680')],
          nationalTransposition: [
            makeRelationBinding({
              relatedWork: CZECH_MEASURE_WORK_URI,
              direction: 'incoming',
              relatedCelex: '72016L0680CZE_225030',
            }),
          ],
        }),
      );

      const input = eurlex_get_relations.input.parse({
        work_uri: DIRECTIVE_680_WORK_URI,
        relation_types: ['national_transposition'],
      });
      await eurlex_get_relations.handler(input, ctx);

      const sourceIdentitySparql = mockQuery.mock.calls
        .map((call) => call[0] as string)
        .find((query) => query.includes('SELECT ?sourceCelex WHERE'))!;
      expect(sourceIdentitySparql).toContain('LIMIT 2');
    });

    it('follows consolidated_version for an ambiguous work without filtering on its identity (#109, #199)', async () => {
      const ctx = createMockContext({ errors: eurlex_get_relations.errors });
      // A national implementing measure carries one CELEX per directive it
      // transposes; there is no principled basis for picking one of them.
      mockQuery.mockImplementation(
        routeQuery({
          sourceCelex: [
            makeSourceCelexBinding('72016L0680HUN_194829'),
            makeSourceCelexBinding('72016L0681HUN_194830'),
          ],
          consolidated: [
            makeRelationBinding({
              relatedWork: 'http://publications.europa.eu/resource/cellar/cons-a',
              direction: 'incoming',
              relatedCelex: '02016R0679-20160504',
            }),
            makeRelationBinding({
              relatedWork: 'http://publications.europa.eu/resource/cellar/celex-less',
              direction: 'incoming',
            }),
          ],
        }),
      );

      const input = eurlex_get_relations.input.parse({
        work_uri: MULTI_CELEX_MEASURE_WORK_URI,
        relation_types: ['consolidated_version'],
      });
      const result = await eurlex_get_relations.handler(input, ctx);

      const queries = mockQuery.mock.calls.map((call) => call[0] as string);
      // The based-on link needs no act identity. An incoming arm reads it for a treaty's
      // versions (#199); the work's several CELEX values name no one identity, so no
      // other version is resolved or read.
      expect(queries.filter((query) => query.includes('SELECT ?sourceCelex WHERE'))).toHaveLength(
        1,
      );
      expect(queries.some(isResolutionQuery)).toBe(false);
      const traversalSparql = queries.find((query) =>
        query.includes('cdm:act_consolidated_based_on_resource_legal'),
      )!;
      expect(traversalSparql).not.toContain('REGEX(STR(?relatedCelex)');
      // The related CELEX stays required via the two-arm UNION (#295), so CELEX-less
      // consolidation artifacts are still dropped.
      expect(traversalSparql).toContain('?relatedWork cdm:resource_legal_id_celex ?ownCelex .');
      expect(traversalSparql).toContain('http://publications.europa.eu/resource/celex/');
      expect(result.relations.map((r) => r.related_celex_number)).toEqual(['02016R0679-20160504']);
    });

    it('returns no national_transposition rows for an ambiguous work', async () => {
      const ctx = createMockContext({ errors: eurlex_get_relations.errors });
      mockQuery.mockImplementation(
        routeQuery({
          sourceCelex: [
            makeSourceCelexBinding('72016L0680HUN_194829'),
            makeSourceCelexBinding('72016L0681HUN_194830'),
          ],
          nationalTransposition: [
            makeRelationBinding({
              relatedWork: CZECH_MEASURE_WORK_URI,
              direction: 'incoming',
              relatedCelex: '72016L0680CZE_225030',
            }),
          ],
        }),
      );

      const input = eurlex_get_relations.input.parse({
        work_uri: MULTI_CELEX_MEASURE_WORK_URI,
        relation_types: ['national_transposition'],
      });
      // Selecting measures with no determinate source act is exactly the
      // arbitrary binding the constraint exists to prevent, so the type is empty
      // and — being the only requested type — the page comes back empty.
      const result = await eurlex_get_relations.handler(input, ctx);
      expect(result).toMatchObject({
        relations: [],
        total: 0,
        empty_relation_types: ['national_transposition'],
      });
      expect(result).not.toHaveProperty('celex_number');

      // No pattern could select this act's measures, so no CELLAR round-trip is
      // spent on the type at all — previously a query filtered by "^$" was sent.
      expect(mockQuery.mock.calls.map((call) => call[0] as string)).not.toContainEqual(
        expect.stringContaining('cdm:measure_national_implementing_implements_resource_legal'),
      );
    });

    it('keeps a single-CELEX work unambiguous and still pushes its act core', async () => {
      const ctx = createMockContext({ errors: eurlex_get_relations.errors });
      // The same CELEX repeated across rows is one identity, not an ambiguity.
      mockQuery.mockImplementation(
        routeQuery({
          sourceCelex: [makeSourceCelexBinding('32016L0680'), makeSourceCelexBinding('32016L0680')],
          nationalTransposition: [
            makeRelationBinding({
              relatedWork: CZECH_MEASURE_WORK_URI,
              direction: 'incoming',
              relatedCelex: '72016L0680CZE_225030',
            }),
          ],
        }),
      );

      const input = eurlex_get_relations.input.parse({
        work_uri: DIRECTIVE_680_WORK_URI,
        relation_types: ['national_transposition'],
      });
      const result = await eurlex_get_relations.handler(input, ctx);

      const traversalSparql = mockQuery.mock.calls
        .map((call) => call[0] as string)
        .find((query) =>
          query.includes('cdm:measure_national_implementing_implements_resource_legal'),
        )!;
      expect(traversalSparql).toContain('REGEX(STR(?relatedCelex), "^72016L0680[A-Z]{3}")');
      expect(result.total).toBe(1);
    });
  });

  // --- #56: the same-act constraint is anchored past the act core ---

  describe('national transposition act-core anchoring (#56)', () => {
    it('anchors the sector-7 pattern on the member-state code', async () => {
      const ctx = createMockContext({ errors: eurlex_get_relations.errors });
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(DIRECTIVE_680_WORK_URI)],
          nationalTransposition: [
            makeRelationBinding({
              relatedWork: CZECH_MEASURE_WORK_URI,
              direction: 'incoming',
              relatedCelex: '72016L0680CZE_225030',
            }),
          ],
        }),
      );

      const input = eurlex_get_relations.input.parse({
        celex_number: '32016L0680',
        relation_types: ['national_transposition'],
      });
      await eurlex_get_relations.handler(input, ctx);

      const sparql = mockQuery.mock.calls
        .map((call) => call[0] as string)
        .find((query) =>
          query.includes('cdm:measure_national_implementing_implements_resource_legal'),
        )!;
      expect(sparql).toContain('REGEX(STR(?relatedCelex), "^72016L0680[A-Z]{3}")');
      // A left-anchored-only pattern is what the trailing [A-Z]{3} replaces.
      expect(sparql).not.toContain('REGEX(STR(?relatedCelex), "^72016L0680")');
    });

    it('drops a measure whose act number merely extends the source act core', async () => {
      const ctx = createMockContext({ errors: eurlex_get_relations.errors });
      // 32016L06801 is a different, longer act number that shares 32016L0680's
      // leading digits; its measures must not be reported as transposing 2016/680.
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(DIRECTIVE_680_WORK_URI)],
          nationalTransposition: [
            makeRelationBinding({
              relatedWork: CZECH_MEASURE_WORK_URI,
              direction: 'incoming',
              relatedCelex: '72016L0680CZE_225030',
            }),
            makeRelationBinding({
              relatedWork: 'http://publications.europa.eu/resource/cellar/other-act-measure',
              direction: 'incoming',
              relatedCelex: '72016L06801CZE_999999',
            }),
          ],
        }),
      );

      const input = eurlex_get_relations.input.parse({
        celex_number: '32016L0680',
        relation_types: ['national_transposition'],
      });
      const result = await eurlex_get_relations.handler(input, ctx);

      expect(result.relations.map((r) => r.related_celex_number)).toEqual(['72016L0680CZE_225030']);
      expect(result.relations.map((r) => r.related_work_uri)).not.toContain(
        'http://publications.europa.eu/resource/cellar/other-act-measure',
      );
    });
  });

  // --- #85: the member state of a national_transposition row ---

  describe('member state on national_transposition rows (#85)', () => {
    /** Measures of 2016/680 from several member states, as the traversal returns them. */
    const MEASURES = [
      { work: CZECH_MEASURE_WORK_URI, celex: '72016L0680CZE_202505539', state: 'CZE' },
      {
        work: 'http://publications.europa.eu/resource/cellar/fi-measure',
        celex: '72016L0680FIN_240353',
        state: 'FIN',
      },
      {
        work: 'http://publications.europa.eu/resource/cellar/uk-measure',
        celex: '72016L0680GBR_201812345',
        state: 'GBR',
      },
    ];
    const measureRows = MEASURES.map((m) =>
      makeRelationBinding({ relatedWork: m.work, direction: 'incoming', relatedCelex: m.celex }),
    );

    it('carries the alpha-3 segment after the act core on every row, in both channels', async () => {
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(DIRECTIVE_680_WORK_URI)],
          nationalTransposition: measureRows,
        }),
      );

      const result = await runToolContract(eurlex_get_relations, {
        celex_number: '32016L0680',
        relation_types: ['national_transposition'],
      });

      expect(result.isError).toBeFalsy();
      const structured = eurlex_get_relations.output.parse(result.structuredContent);
      expect(structured.relations).toEqual(
        MEASURES.map((m) => ({
          relation_type: 'national_transposition',
          direction: 'incoming',
          related_work_uri: m.work,
          related_celex_number: m.celex,
          related_member_state: m.state,
        })),
      );
      for (const r of structured.relations) {
        // The code is exactly the three letters after `2016L0680` in the row's CELEX.
        expect(r.related_member_state).toBe(r.related_celex_number?.slice(10, 13));
      }

      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      for (const m of MEASURES) {
        expect(text).toContain(`- ${m.celex} (${m.work}) — member state ${m.state}`);
      }
    });

    it('returns identical member states for the CELEX and work_uri inputs', async () => {
      const ctx = createMockContext({ errors: eurlex_get_relations.errors });
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(DIRECTIVE_680_WORK_URI)],
          sourceCelex: [makeSourceCelexBinding('32016L0680')],
          nationalTransposition: measureRows,
        }),
      );

      const byCelex = await eurlex_get_relations.handler(
        eurlex_get_relations.input.parse({
          celex_number: '32016L0680',
          relation_types: ['national_transposition'],
        }),
        ctx,
      );
      const byWorkUri = await eurlex_get_relations.handler(
        eurlex_get_relations.input.parse({
          work_uri: DIRECTIVE_680_WORK_URI,
          relation_types: ['national_transposition'],
        }),
        ctx,
      );

      expect(byWorkUri.relations.map((r) => r.related_member_state)).toEqual(['CZE', 'FIN', 'GBR']);
      expect(byWorkUri.relations).toEqual(byCelex.relations);
    });

    it('never attaches a member state to another relation type, even a sector-7 cites row', async () => {
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(DIRECTIVE_680_WORK_URI)],
          nationalTransposition: [measureRows[0]!],
          cites: [
            makeRelationBinding({
              relatedWork: 'http://publications.europa.eu/resource/cellar/citing-measure',
              direction: 'incoming',
              relatedCelex: '72016L0680DEU_000001',
            }),
          ],
          amendedBy: [
            makeRelationBinding({
              relatedWork: 'http://publications.europa.eu/resource/cellar/amender',
              direction: 'incoming',
              relatedCelex: '32022L0000',
            }),
          ],
        }),
      );

      const result = await runToolContract(eurlex_get_relations, {
        celex_number: '32016L0680',
        relation_types: ['national_transposition', 'cites', 'amended_by'],
      });
      const structured = eurlex_get_relations.output.parse(result.structuredContent);

      const others = structured.relations.filter(
        (r) => r.relation_type !== 'national_transposition',
      );
      expect(others.map((r) => r.relation_type).sort()).toEqual(['amended_by', 'cites']);
      for (const r of others) expect(r).not.toHaveProperty('related_member_state');

      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text.match(/member state/g)).toHaveLength(1);
      expect(text).toContain(
        '- 72016L0680DEU_000001 (http://publications.europa.eu/resource/cellar/citing-measure)\n',
      );
    });
  });

  // --- #92: typed exact CELEX triple ---

  describe('typed CELEX literal (#92)', () => {
    it('resolves the CELEX through a typed literal, not a STR() scan', async () => {
      const ctx = createMockContext({ errors: eurlex_get_relations.errors });
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(GDPR_WORK_URI)],
          consolidated: [
            makeRelationBinding({
              relatedWork: 'http://publications.europa.eu/resource/cellar/genuine',
              direction: 'incoming',
              relatedCelex: '02016R0679-20160504',
            }),
          ],
        }),
      );

      await eurlex_get_relations.handler(
        eurlex_get_relations.input.parse({
          celex_number: '32016R0679',
          relation_types: ['consolidated_version'],
        }),
        ctx,
      );

      const resolve = mockQuery.mock.calls.map((c) => c[0] as string).find(isResolutionQuery)!;
      expect(resolve).toContain('VALUES ?celexNumber { "32016R0679"^^xsd:string }');
      expect(resolve).toContain('?work cdm:resource_legal_id_celex ?celexNumber .');
      expect(mockQuery.mock.calls.map((c) => c[0] as string).join('\n')).not.toMatch(
        /STR\(\?\w+\)\s*=/,
      );
    });
  });

  // --- #97: a CELEX held by several works traverses its canonical work ---

  describe('CELEX held by several works (#97)', () => {
    const CITER = `${CELLAR}citer`;

    /** Resolve CELEX queries from the fixture works; only the canonical work is cited. */
    const fakeCellar = async (q: string): Promise<Row[]> => {
      if (typeof q !== 'string') return [];
      if (q.includes('cdm:work_cites_work')) {
        return q.includes(`<${canonicalWork('62022TJ0181')}>`)
          ? [makeRelationBinding({ relatedWork: CITER, direction: 'incoming' })]
          : [];
      }
      return celexWorkRows(q);
    };

    it('traverses the canonical work of 62022TJ0181 and reports it as work_uri', async () => {
      mockQuery.mockImplementation(fakeCellar);

      const result = await runToolContract(eurlex_get_relations, {
        celex_number: '62022TJ0181',
        relation_types: ['cites'],
      });

      expect(result.isError).toBeFalsy();
      const structured = eurlex_get_relations.output.parse(result.structuredContent);
      expect(structured.work_uri).toBe(canonicalWork('62022TJ0181'));
      expect(structured.relations.map((r) => r.related_work_uri)).toEqual([CITER]);
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain(`**Work URI:** ${canonicalWork('62022TJ0181')}`);
    });

    it('keeps not_found for a CELEX that no work holds', async () => {
      mockQuery.mockImplementation(fakeCellar);

      await expect(
        eurlex_get_relations.handler(
          eurlex_get_relations.input.parse({ celex_number: '32099R9999' }),
          createMockContext({ errors: eurlex_get_relations.errors }),
        ),
      ).rejects.toMatchObject({ code: JsonRpcErrorCode.NotFound, data: { reason: 'not_found' } });
    });
  });

  // --- #100: relation pages are newest-first and stable ---

  describe('relation page order (#100)', () => {
    /** The cites query issued for page two (offset 25) of a limit-25 read. */
    const citesQuery = async () => {
      mockQuery.mockImplementation(routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)] }));
      await eurlex_get_relations.handler(
        eurlex_get_relations.input.parse({
          celex_number: '32016R0679',
          relation_types: ['cites'],
          limit: 25,
          offset: 25,
        }),
        createMockContext({ errors: eurlex_get_relations.errors }),
      );
      return mockQuery.mock.calls
        .map((c) => c[0] as string)
        .find((q) => q.includes('cdm:work_cites_work')) as string;
    };

    it('aggregates the related date as a string in both direction subqueries', async () => {
      const sparql = await citesQuery();
      expect(sparql.match(/\(MAX\(STR\(\?relatedDate\)\) AS \?relatedDateMax\)/g)).toHaveLength(2);
      expect(sparql).not.toContain('(MAX(?relatedDate)');
    });

    it('orders each direction newest-first with the work URI as tiebreak before paging', async () => {
      const sparql = await citesQuery();
      expect(
        sparql.match(/ORDER BY DESC\(\?relatedDateMax\) \?relatedWork LIMIT 26 OFFSET 25/g),
      ).toHaveLength(2);
    });

    it('orders the outer UNION by direction, date, then work URI', async () => {
      const sparql = await citesQuery();
      expect(
        sparql.trimEnd().endsWith('ORDER BY ?direction DESC(?relatedDateMax) ?relatedWork'),
      ).toBe(true);
    });

    it('keeps a related work with no date, after the dated ones', async () => {
      const dated = `${CELLAR}dated`;
      const undated = `${CELLAR}undated`;
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(GDPR_WORK_URI)],
          amendedBy: [
            {
              ...makeRelationBinding({ relatedWork: dated, direction: 'incoming' }),
              relatedDateMax: { type: 'literal', value: '2026-09-15' },
            },
            makeRelationBinding({ relatedWork: undated, direction: 'incoming' }),
          ],
        }),
      );

      const result = await eurlex_get_relations.handler(
        eurlex_get_relations.input.parse({
          celex_number: '32016R0679',
          relation_types: ['amended_by'],
        }),
        createMockContext({ errors: eurlex_get_relations.errors }),
      );

      expect(result.relations.map((r) => r.related_work_uri)).toEqual([dated, undated]);
      const sparql = mockQuery.mock.calls
        .map((c) => c[0] as string)
        .find((q) => q.includes('cdm:resource_legal_amends_resource_legal')) as string;
      expect(sparql).toContain('OPTIONAL { ?relatedWork cdm:work_date_document ?relatedDate . }');
    });
  });

  // --- #119: each relation row carries the related work's date and English title ---

  describe('related date and title (#119)', () => {
    const ENG = 'http://publications.europa.eu/resource/authority/language/ENG';

    /** The query issued for one relation type, on a limit-25 page at offset 25. */
    const relationQuery = async (type: 'cites' | 'amended_by', marker: string) => {
      mockQuery.mockImplementation(routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)] }));
      await eurlex_get_relations.handler(
        eurlex_get_relations.input.parse({
          celex_number: '32016R0679',
          relation_types: [type],
          limit: 25,
          offset: 25,
        }),
        createMockContext({ errors: eurlex_get_relations.errors }),
      );
      return mockQuery.mock.calls
        .map((c) => c[0] as string)
        .find((q) => q.includes(marker)) as string;
    };

    /** The title join: everything after the last per-direction subquery closes. */
    const afterPage = (sparql: string) =>
      sparql.slice(sparql.lastIndexOf('LIMIT 26 OFFSET 25 }') + 'LIMIT 26 OFFSET 25 }'.length);

    it.each([
      ['cites', 'cdm:work_cites_work', 2],
      ['amended_by', 'cdm:resource_legal_amends_resource_legal', 1],
    ] as const)(
      'joins the English title after paging in the %s query',
      async (type, marker, arms) => {
        const sparql = relationPage(await relationQuery(type, marker));
        // The page is found first: each direction subquery is the unchanged paged form.
        expect(
          sparql.match(/ORDER BY DESC\(\?relatedDateMax\) \?relatedWork LIMIT 26 OFFSET 25 \}/g),
        ).toHaveLength(arms);
        // The title is joined once, outside the paged subqueries, so it touches the page's works alone.
        expect(sparql.match(/cdm:expression_title/g)).toHaveLength(1);
        const join = afterPage(sparql);
        expect(join).toContain('?relatedExpr cdm:expression_belongs_to_work ?relatedWork .');
        expect(join).toContain(`?relatedExpr cdm:expression_uses_language <${ENG}> .`);
        expect(join).toContain('?relatedExpr cdm:expression_title ?relatedTitle .');
        expect(sparql).toContain(
          'SELECT ?relatedWork ?relatedCelexSample ?direction ?relatedDateMax (MAX(STR(?relatedTitle)) AS ?relatedTitleMax) WHERE {',
        );
        expect(
          sparql
            .trimEnd()
            .endsWith(
              '} GROUP BY ?relatedWork ?relatedCelexSample ?direction ?relatedDateMax ORDER BY ?direction DESC(?relatedDateMax) ?relatedWork',
            ),
        ).toBe(true);
      },
    );

    it('returns each row’s date and English title in its ordered position, omitting either when absent', async () => {
      const titled = `${CELLAR}titled`;
      const untitled = `${CELLAR}untitled`;
      const undated = `${CELLAR}undated`;
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(GDPR_WORK_URI)],
          amendedBy: [
            {
              ...makeRelationBinding({
                relatedWork: titled,
                direction: 'incoming',
                relatedCelex: '32026R2099',
              }),
              relatedDateMax: { type: 'literal', value: '2026-09-21' },
              relatedTitleMax: {
                type: 'literal',
                value: 'Commission Implementing Regulation (EU) 2026/2099 of 21 September 2026',
              },
            },
            {
              ...makeRelationBinding({ relatedWork: untitled, direction: 'incoming' }),
              relatedDateMax: { type: 'literal', value: '2026-07-16' },
            },
            {
              ...makeRelationBinding({ relatedWork: undated, direction: 'incoming' }),
              relatedTitleMax: { type: 'literal', value: 'An undated act' },
            },
          ],
        }),
      );

      const result = await runToolContract(eurlex_get_relations, {
        celex_number: '32016R0679',
        relation_types: ['amended_by'],
      });

      const structured = eurlex_get_relations.output.parse(result.structuredContent);
      expect(structured.relations).toEqual([
        {
          relation_type: 'amended_by',
          direction: 'incoming',
          related_work_uri: titled,
          related_celex_number: '32026R2099',
          related_date: '2026-09-21',
          related_title: 'Commission Implementing Regulation (EU) 2026/2099 of 21 September 2026',
        },
        {
          relation_type: 'amended_by',
          direction: 'incoming',
          related_work_uri: untitled,
          related_date: '2026-07-16',
        },
        {
          relation_type: 'amended_by',
          direction: 'incoming',
          related_work_uri: undated,
          related_title: 'An undated act',
        },
      ]);

      const text = contentText(result);
      expect(text).toContain(
        `- 32026R2099 (${titled}) · 2026-09-21 · Commission Implementing Regulation (EU) 2026/2099 of 21 September 2026`,
      );
      expect(text).toContain(`- ${untitled} · 2026-07-16\n`);
      expect(text).toContain(`- ${undated} · An undated act\n`);
    });

    it('reads CELLAR’s undated placeholder as no date, keeping the row where it sorted, on both surfaces (#184)', async () => {
      const dated = `${CELLAR}dated-measure`;
      const placeholder = `${CELLAR}placeholder-measure`;
      const undated = `${CELLAR}undated-measure`;
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(DIRECTIVE_680_WORK_URI)],
          // Newest first as CELLAR sorts them: the placeholder after every real date,
          // before the works with no date at all.
          nationalTransposition: [
            datedRow({
              relatedWork: dated,
              direction: 'incoming',
              relatedCelex: '72016L0680BEL_100001',
              date: '2018-12-05',
            }),
            datedRow({
              relatedWork: placeholder,
              direction: 'incoming',
              relatedCelex: '72016L0680BEL_100002',
              date: '1001-01-01',
            }),
            datedRow({
              relatedWork: undated,
              direction: 'incoming',
              relatedCelex: '72016L0680BEL_100003',
            }),
          ],
        }),
      );

      const result = await runToolContract(eurlex_get_relations, {
        celex_number: '32016L0680',
        relation_types: ['national_transposition'],
      });

      const structured = eurlex_get_relations.output.parse(result.structuredContent);
      expect(structured.relations.map((r) => [r.related_work_uri, r.related_date])).toEqual([
        [dated, '2018-12-05'],
        [placeholder, undefined],
        [undated, undefined],
      ]);
      expect(structured.relations[1]).not.toHaveProperty('related_date');
      const text = contentText(result);
      expect(text).toContain(`- 72016L0680BEL_100001 (${dated}) — member state BEL · 2018-12-05\n`);
      expect(text).toContain(`- 72016L0680BEL_100002 (${placeholder}) — member state BEL\n`);
      expect(text).not.toContain('1001-01-01');
    });

    it('cuts a related date carrying a zone or time to its day, on both surfaces', async () => {
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(GDPR_WORK_URI)],
          amendedBy: [
            {
              ...makeRelationBinding({ relatedWork: `${CELLAR}zoned`, direction: 'incoming' }),
              relatedDateMax: { type: 'literal', value: '2026-09-21+02:00' },
            },
            {
              ...makeRelationBinding({ relatedWork: `${CELLAR}timed`, direction: 'incoming' }),
              relatedDateMax: { type: 'literal', value: '2026-07-16T00:00:00' },
            },
          ],
        }),
      );

      const result = await runToolContract(eurlex_get_relations, {
        celex_number: '32016R0679',
        relation_types: ['amended_by'],
      });

      const structured = eurlex_get_relations.output.parse(result.structuredContent);
      expect(structured.relations.map((r) => r.related_date)).toEqual(['2026-09-21', '2026-07-16']);
      const text = contentText(result);
      expect(text).toContain(`- ${CELLAR}zoned · 2026-09-21\n`);
      expect(text).not.toContain('+02:00');
      expect(text).not.toContain('T00:00:00');
    });

    it('carries the date after the member state on a national_transposition row', async () => {
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(DIRECTIVE_680_WORK_URI)],
          nationalTransposition: [
            {
              ...makeRelationBinding({
                relatedWork: CZECH_MEASURE_WORK_URI,
                direction: 'incoming',
                relatedCelex: '72016L0680CZE_225030',
              }),
              relatedDateMax: { type: 'literal', value: '2019-02-27' },
            },
          ],
        }),
      );

      const result = await runToolContract(eurlex_get_relations, {
        celex_number: '32016L0680',
        relation_types: ['national_transposition'],
      });

      const structured = eurlex_get_relations.output.parse(result.structuredContent);
      expect(structured.relations[0]).toMatchObject({
        related_member_state: 'CZE',
        related_date: '2019-02-27',
      });
      expect(structured.relations[0]).not.toHaveProperty('related_title');
      expect(contentText(result)).toContain(
        `- 72016L0680CZE_225030 (${CZECH_MEASURE_WORK_URI}) — member state CZE · 2019-02-27\n`,
      );
    });

    it('keeps the rows, order, has_more, and next_offset of a full page', async () => {
      const rows = [1, 2, 3].map((n) => ({
        ...makeRelationBinding({ relatedWork: `${CELLAR}amending-${n}`, direction: 'incoming' }),
        relatedDateMax: { type: 'literal', value: `2026-0${4 - n}-01` },
        relatedTitleMax: { type: 'literal', value: `Act ${n}` },
      }));
      mockQuery.mockImplementation(
        routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)], amendedBy: rows }),
      );

      const result = await eurlex_get_relations.handler(
        eurlex_get_relations.input.parse({
          celex_number: '32016R0679',
          relation_types: ['amended_by'],
          limit: 2,
        }),
        createMockContext({ errors: eurlex_get_relations.errors }),
      );

      expect(result.relations.map((r) => [r.related_work_uri, r.related_date])).toEqual([
        [`${CELLAR}amending-1`, '2026-03-01'],
        [`${CELLAR}amending-2`, '2026-02-01'],
      ]);
      expect(result).toMatchObject({ has_more: true, next_offset: 2 });
    });
  });

  // --- #112: an empty first page is an empty page, not an error ---

  describe('empty first page (#112)', () => {
    it('returns an empty page with a notice on both surfaces for a work with no edges of the requested types', async () => {
      mockQuery.mockImplementation(routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)] }));

      const result = await runToolContract(eurlex_get_relations, {
        celex_number: '32016R0679',
        relation_types: ['repeals', 'implicitly_repeals'],
      });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({
        celex_number: '32016R0679',
        work_uri: GDPR_WORK_URI,
        relations: [],
        total: 0,
        offset: 0,
        has_more: false,
        requested_relation_types: ['repeals', 'implicitly_repeals'],
        empty_relation_types: ['repeals', 'implicitly_repeals'],
      });
      expect(structured).not.toHaveProperty('next_offset');
      expect(structured).not.toHaveProperty('truncated');
      const notice = structured.notice as string;
      expect(notice).toContain('32016R0679');
      expect(notice).toContain(
        'Try other relation_types or omit the filter to fetch all available relation types.',
      );
      expect(notice).not.toContain('eurlex_get_document');

      const text = contentText(result);
      expect(text).toContain(`> ${notice}`);
      expect(text).toContain('**Has more:** false');
      expect(text).toContain('**Empty types (this page):** repeals, implicitly_repeals');
    });

    it.each([
      ['omitted', {}],
      ['listing every type', { relation_types: [...RELATION_TYPES] }],
    ])(
      'says the work has no relations of any type, naming no relation_types, with relation_types %s',
      async (_, types) => {
        mockQuery.mockImplementation(routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)] }));
        const workUri = `${CELLAR}00000000-0000-0000-0000-000000000000`;

        const byUri = await runToolContract(eurlex_get_relations, { work_uri: workUri, ...types });
        const uriNotice = (byUri.structuredContent as { notice?: string }).notice;
        expect(uriNotice).toBe(
          `Work ${workUri} has no CDM relations of any type. The work URI is not checked for existence; confirm it with eurlex_get_document (content_mode "metadata_only").`,
        );
        expect(contentText(byUri)).toContain(`> ${uriNotice}`);

        const byCelex = await runToolContract(eurlex_get_relations, {
          celex_number: '32016R0679',
          ...types,
        });
        const celexNotice = (byCelex.structuredContent as { notice?: string }).notice;
        expect(celexNotice).toBe('Work 32016R0679 has no CDM relations of any type.');
        expect(contentText(byCelex)).toContain(`> ${celexNotice}`);
        expect(byCelex.structuredContent).toMatchObject({
          relations: [],
          empty_relation_types: [...RELATION_TYPES],
        });
      },
    );

    it('points an unchecked work URI at eurlex_get_document in the notice', async () => {
      mockQuery.mockImplementation(routeQuery({}));

      const workUri = `${CELLAR}zzqx-no-such-work`;
      const result = await runToolContract(eurlex_get_relations, {
        work_uri: workUri,
        relation_types: ['cites'],
      });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({
        work_uri: workUri,
        relations: [],
        total: 0,
        has_more: false,
        empty_relation_types: ['cites'],
      });
      expect(structured.notice).toContain(workUri);
      expect(structured.notice).toContain('eurlex_get_document');
      expect(contentText(result)).toContain(`> ${structured.notice as string}`);
    });

    it('bounds an oversized work URI echoed in the notice', async () => {
      mockQuery.mockImplementation(routeQuery({}));

      const workUri = `${CELLAR}${'z'.repeat(5000)}`;
      const result = await runToolContract(eurlex_get_relations, {
        work_uri: workUri,
        relation_types: ['cites'],
      });

      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      expect(notice).toContain(`Work ${workUri.slice(0, 100)}… has no CDM relations`);
      expect(notice).not.toContain(workUri.slice(0, 101));
      expect(notice.length).toBeLessThan(500);
      expect(contentText(result)).toContain(`> ${notice}`);
    });

    it('names the next offset in the notice of a page with more rows', async () => {
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(GDPR_WORK_URI)],
          amendedBy: [1, 2, 3].map((n) =>
            makeRelationBinding({ relatedWork: `${CELLAR}amending-${n}`, direction: 'incoming' }),
          ),
        }),
      );

      const result = await runToolContract(eurlex_get_relations, {
        celex_number: '32016R0679',
        relation_types: ['amended_by'],
        limit: 2,
      });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({ has_more: true, next_offset: 2, truncated: true });
      expect(structured.notice).toContain('offset=2');
      expect(contentText(result)).toContain(`> ${structured.notice as string}`);
    });
  });

  // --- #109: consolidated_version follows the based-on link ---

  describe('consolidated_version via the based-on link (#109)', () => {
    it.each([
      ['22006A0901(01)', '02006A0901(01)-20090301'],
      // Numbered differently from its act: the based-on link is the only tie.
      ['32000O0007', '02000X0776-20110201'],
    ])('%s lists its consolidated version %s', async (celex, consolidated) => {
      const sourceWork = `${CELLAR}source-${celex}`;
      mockQuery.mockImplementation(async (q: string) => {
        if (isResolutionQuery(q)) return resolveRowsFor(q, [makeResolveBinding(sourceWork)]);
        if (
          q.includes(`?relatedWork cdm:act_consolidated_based_on_resource_legal <${sourceWork}>`)
        ) {
          return [
            makeRelationBinding({
              relatedWork: `${CELLAR}consolidation`,
              direction: 'incoming',
              relatedCelex: consolidated,
            }),
          ];
        }
        return [];
      });

      const result = await runToolContract(eurlex_get_relations, {
        celex_number: celex,
        relation_types: ['consolidated_version'],
      });

      const structured = result.structuredContent as {
        relations: { relation_type: string; related_celex_number?: string }[];
      };
      expect(structured.relations).toEqual([
        expect.objectContaining({
          relation_type: 'consolidated_version',
          related_celex_number: consolidated,
        }),
      ]);
      expect(contentText(result)).toContain(consolidated);
      const relSparql = mockQuery.mock.calls
        .map((c) => c[0] as string)
        .find((q) => q.includes('?relatedWork cdm:act_consolidated')) as string;
      expect(relSparql).not.toContain('act_consolidated_consolidates');
      expect(relSparql).not.toContain('REGEX');
    });
  });

  // --- #148: works adopted under an act, and the rulings interpreting it ---
  // --- #167: the proposal an act adopts, and the act that adopted a work ---

  /**
   * The rulings that annul an act or set a ruling aside, declare an act invalid on a
   * preliminary reference, or dismiss an action or appeal against a work, and the
   * other end of each (#237): one predicate per pair, outgoing from the ruling, every
   * row carrying the provisions its edge's location axioms record.
   */
  describe('case-law outcomes and their incoming sides (#237, #325)', () => {
    const DECLARES_VOID = 'cdm:case-law_declares_void_resource_legal';
    const DECLARES_INVALID = 'cdm:case-law_declares_void_by_preliminary_ruling_resource_legal';
    const DECLARES_VALID = 'cdm:case-law_declares_valid_resource_legal';
    const CONFIRMS = 'cdm:case-law_confirms_resource_legal';
    const OWL = 'http://www.w3.org/2002/07/owl#';
    const INTEL_GC = `${CELLAR}728bb8b5-f20e-11e3-831f-01aa75ed71a1`;
    const INTEL_APPEAL = `${CELLAR}4db11f96-93b0-11e7-b92d-01aa75ed71a1`;
    const INTEL_SECOND_APPEAL = `${CELLAR}4d06f251-91df-11ef-a130-01aa75ed71a1`;
    const DATA_RETENTION = `${CELLAR}data-retention-32006L0024`;
    const DIGITAL_RIGHTS = `${CELLAR}digital-rights-62012CJ0293`;
    const DECISION_2024_1224 = `${CELLAR}decision-32024D1224`;
    const T_383_24 = `${CELLAR}judgment-62024TJ0383`;

    it.each([
      {
        type: 'declared_void_by',
        handler: 'declaredVoidBy',
        predicate: DECLARES_VOID,
        direction: 'incoming',
        sourceWork: DECISION_2024_1224,
        sourceCelex: '32024D1224',
        relatedWork: T_383_24,
        relatedCelex: '62024TJ0383',
        provisions: ['A01', 'A02P1'],
      },
      {
        type: 'declares_void',
        handler: 'declaresVoid',
        predicate: DECLARES_VOID,
        direction: 'outgoing',
        sourceWork: INTEL_APPEAL,
        sourceCelex: '62014CJ0413',
        relatedWork: INTEL_GC,
        relatedCelex: '62009TJ0286',
        provisions: [],
      },
      {
        type: 'declared_invalid_by',
        handler: 'declaredInvalidBy',
        predicate: DECLARES_INVALID,
        direction: 'incoming',
        sourceWork: DATA_RETENTION,
        sourceCelex: '32006L0024',
        relatedWork: DIGITAL_RIGHTS,
        relatedCelex: '62012CJ0293',
        provisions: ['A20P1T2'],
      },
      {
        type: 'declares_invalid',
        handler: 'declaresInvalid',
        predicate: DECLARES_INVALID,
        direction: 'outgoing',
        sourceWork: DIGITAL_RIGHTS,
        sourceCelex: '62012CJ0293',
        relatedWork: DATA_RETENTION,
        relatedCelex: '32006L0024',
        provisions: ['A20P1T2'],
      },
      {
        type: 'declares_valid',
        handler: 'declaresValid',
        predicate: DECLARES_VALID,
        direction: 'outgoing',
        sourceWork: `${CELLAR}schrems`,
        sourceCelex: '62018CJ0311',
        relatedWork: `${CELLAR}clauses`,
        relatedCelex: '32010D0087',
        provisions: [],
      },
      {
        type: 'declared_valid_by',
        handler: 'declaredValidBy',
        predicate: DECLARES_VALID,
        direction: 'incoming',
        sourceWork: `${CELLAR}clauses`,
        sourceCelex: '32010D0087',
        relatedWork: `${CELLAR}schrems`,
        relatedCelex: '62018CJ0311',
        provisions: [],
      },
      {
        type: 'confirmed_by',
        handler: 'confirmedBy',
        predicate: CONFIRMS,
        direction: 'incoming',
        sourceWork: INTEL_GC,
        sourceCelex: '62009TJ0286',
        relatedWork: INTEL_SECOND_APPEAL,
        relatedCelex: '62022CJ0240',
        provisions: [],
      },
      {
        type: 'confirms',
        handler: 'confirms',
        predicate: CONFIRMS,
        direction: 'outgoing',
        sourceWork: INTEL_SECOND_APPEAL,
        sourceCelex: '62022CJ0240',
        relatedWork: INTEL_GC,
        relatedCelex: '62009TJ0286',
        provisions: ['A06P4'],
      },
    ] as const)(
      '$type on $sourceCelex follows $predicate $direction and lists $relatedCelex with its provisions on both surfaces',
      async ({
        type,
        handler,
        predicate,
        direction,
        sourceWork,
        sourceCelex,
        relatedWork,
        relatedCelex,
        provisions,
      }) => {
        mockQuery.mockImplementation(
          routeQuery({
            resolve: [makeResolveBinding(sourceWork)],
            [handler]: [datedRow({ relatedWork, direction, relatedCelex, date: '2024-06-12' })],
            provisions: { [relatedWork]: [...provisions] },
          }),
        );

        const result = await runToolContract(eurlex_get_relations, {
          celex_number: sourceCelex,
          relation_types: [type],
        });

        expect(result.isError).toBeFalsy();
        const structured = eurlex_get_relations.output.parse(result.structuredContent);
        expect(structured.relations).toEqual([
          {
            relation_type: type,
            direction,
            related_work_uri: relatedWork,
            related_celex_number: relatedCelex,
            related_date: '2024-06-12',
            ...(provisions.length > 0 ? { provisions: [...provisions] } : {}),
          },
        ]);
        expect(structured.empty_relation_types).toEqual([]);

        const [sparql, ...rest] = pageQueries();
        expect(rest).toEqual([]);
        const incomingEdge = `?relatedWork ${predicate} <${sourceWork}>`;
        const outgoingEdge = `<${sourceWork}> ${predicate} ?relatedWork`;
        expect(sparql).toContain(direction === 'incoming' ? incomingEdge : outgoingEdge);
        expect(sparql).not.toContain(direction === 'incoming' ? outgoingEdge : incomingEdge);
        expect(sparql).toContain(`BIND("${direction}" AS ?direction)`);
        // The type is annotated: one provisions follow-up reads its edge's location axioms.
        const followUps = mockQuery.mock.calls.map((c) => c[0] as string).filter(isProvisionsQuery);
        expect(followUps).toHaveLength(1);
        expect(followUps[0]).toContain(`<${OWL}annotatedProperty> ${predicate}`);
        const [source, target] =
          direction === 'incoming'
            ? ['?relatedWork', `<${sourceWork}>`]
            : [`<${sourceWork}>`, '?relatedWork'];
        expect(followUps[0]).toContain(
          `<${OWL}annotatedSource> ${source} ; <${OWL}annotatedProperty> ${predicate} ; <${OWL}annotatedTarget> ${target}`,
        );

        const text = contentText(result);
        expect(text).toContain(`### ${type} (${direction})`);
        expect(text).toContain(`- ${relatedCelex} (${relatedWork}) · 2024-06-12`);
        if (provisions.length > 0) {
          expect(text).toContain(`  - provisions: ${provisions.join(', ')}`);
        } else {
          expect(text).not.toContain('provisions:');
        }
      },
    );

    it.each([
      ['outgoing', '62003CJ0453', '32002L0002', 'declares_valid', 'declares_invalid'],
      ['incoming', '32002L0002', '62003CJ0453', 'declared_valid_by', 'declared_invalid_by'],
    ] as const)(
      'keeps %s validity and invalidity on separate provisions of the same act',
      async (direction, source, target, valid, invalid) => {
        const relatedWork = CELLAR + target;
        const rows = [makeRelationBinding({ relatedWork, direction, relatedCelex: target })];
        const answer = routeQuery({
          resolve: [makeResolveBinding(CELLAR + source)],
          ...(direction === 'outgoing'
            ? { declaresValid: rows, declaresInvalid: rows }
            : { declaredValidBy: rows, declaredInvalidBy: rows }),
        });
        mockQuery.mockImplementation((q: string) =>
          isProvisionsQuery(q)
            ? provisionRows(q, {
                [relatedWork]: [q.includes(DECLARES_VALID) ? 'A01PT4' : 'A01PT1LB'],
              })
            : answer(q),
        );
        const result = await runToolContract(eurlex_get_relations, { celex_number: source });
        const page = eurlex_get_relations.output.parse(result.structuredContent);
        expect(page.relations).toHaveLength(2);
        for (const [type, code] of [
          [valid, 'A01PT4'],
          [invalid, 'A01PT1LB'],
        ] as const) {
          expect(page.relations).toContainEqual(
            expect.objectContaining({
              direction,
              relation_type: type,
              related_celex_number: target,
              provisions: [code],
            }),
          );
          const block = contentText(result)
            .split(`### ${type} (${direction})`)[1]
            ?.split('### ')[0];
          expect(block).toContain(`- provisions: ${code}`);
        }
      },
    );

    it('checks the work_uri once for outgoing and incoming rulings alike', async () => {
      mockQuery.mockImplementation(
        routeQuery({ sourceCelex: [makeSourceCelexBinding('62014CJ0413')] }),
      );
      await runToolContract(eurlex_get_relations, {
        work_uri: INTEL_APPEAL,
        relation_types: ['declares_void', 'declares_invalid', 'confirms'],
      });
      const sent = () => mockQuery.mock.calls.map((c) => c[0] as string);
      expect(sent().filter((q) => q.includes('SELECT ?sourceCelex WHERE'))).toHaveLength(1);
      expect(pageQueries()).toHaveLength(3);

      for (const type of ['declared_void_by', 'declared_invalid_by', 'confirmed_by']) {
        mockQuery.mockReset();
        mockQuery.mockImplementation(
          routeQuery({ sourceCelex: [makeSourceCelexBinding('32006L0024')] }),
        );
        const result = await runToolContract(eurlex_get_relations, {
          work_uri: DATA_RETENTION,
          relation_types: [type],
        });
        expect(sent().filter((q) => q.includes('SELECT ?sourceCelex WHERE'))).toHaveLength(1);
        expect(eurlex_get_relations.output.parse(result.structuredContent).celex_number).toBe(
          '32006L0024',
        );
      }
    });

    it('lists a ruling set aside and confirmed under both incoming types, as CELLAR records the Intel judgment', async () => {
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(INTEL_GC)],
          declaredVoidBy: [
            datedRow({
              relatedWork: INTEL_APPEAL,
              direction: 'incoming',
              relatedCelex: '62014CJ0413',
              date: '2017-09-06',
            }),
          ],
          confirmedBy: [
            datedRow({
              relatedWork: INTEL_SECOND_APPEAL,
              direction: 'incoming',
              relatedCelex: '62022CJ0240',
              date: '2024-10-24',
            }),
          ],
        }),
      );

      const result = await runToolContract(eurlex_get_relations, { celex_number: '62009TJ0286' });

      const structured = eurlex_get_relations.output.parse(result.structuredContent);
      expect(
        structured.relations.map((r) => `${r.relation_type}:${r.related_celex_number}`),
      ).toEqual(['declared_void_by:62014CJ0413', 'confirmed_by:62022CJ0240']);
      expect(structured.empty_relation_types).toEqual(
        RELATION_TYPES.filter((type) => type !== 'declared_void_by' && type !== 'confirmed_by'),
      );
      const text = contentText(result);
      expect(text).toContain('### declared_void_by (incoming)\n- 62014CJ0413');
      expect(text).toContain('### confirmed_by (incoming)\n- 62022CJ0240');
    });
  });

  /**
   * The corrigenda of an act and the act a corrigendum corrects (#242): one predicate,
   * outgoing from the corrigendum. Not annotated: 78 of its 29,722 axioms record a
   * location, the corrigendum's own, so no provisions follow-up is read.
   */
  describe('corrects and corrected_by (#242)', () => {
    const CORRECTS = 'cdm:resource_legal_corrects_resource_legal';
    // The GDPR's corrigenda, read live on 2026-12-18.
    const GDPR_R01 = `${CELLAR}c0c14e1e-b043-11e6-aab7-01aa75ed71a1`;
    const GDPR_R02 = `${CELLAR}683d5816-5e52-11e8-ab9c-01aa75ed71a1`;
    const GDPR_R03 = `${CELLAR}1b20ec09-7c8c-11eb-9ac9-01aa75ed71a1`;

    it.each([
      {
        type: 'corrected_by',
        handler: 'correctedBy',
        direction: 'incoming',
        sourceWork: GDPR_WORK_URI,
        sourceCelex: '32016R0679',
        related: [
          { work: GDPR_R03, celex: '32016R0679R(03)', date: '2021-03-04' },
          { work: GDPR_R02, celex: '32016R0679R(02)', date: '2018-05-23' },
          { work: GDPR_R01, celex: '32016R0679R(01)', date: '2016-11-22' },
        ],
      },
      {
        type: 'corrects',
        handler: 'corrects',
        direction: 'outgoing',
        sourceWork: GDPR_R01,
        sourceCelex: '32016R0679R(01)',
        related: [{ work: GDPR_WORK_URI, celex: '32016R0679', date: '2016-04-27' }],
      },
    ] as const)(
      '$type on $sourceCelex follows the corrects edge $direction and lists the related works on both surfaces, with no provisions',
      async ({ type, handler, direction, sourceWork, sourceCelex, related }) => {
        mockQuery.mockImplementation(
          routeQuery({
            resolve: [makeResolveBinding(sourceWork)],
            [handler]: related.map((r) =>
              datedRow({ relatedWork: r.work, direction, relatedCelex: r.celex, date: r.date }),
            ),
            // A provisions follow-up, were one sent, would find these.
            provisions: Object.fromEntries(related.map((r) => [r.work, ['RCART.1 VERS.ES']])),
          }),
        );

        const result = await runToolContract(eurlex_get_relations, {
          celex_number: sourceCelex,
          relation_types: [type],
        });

        expect(result.isError).toBeFalsy();
        const structured = eurlex_get_relations.output.parse(result.structuredContent);
        expect(structured.relations).toEqual(
          related.map((r) => ({
            relation_type: type,
            direction,
            related_work_uri: r.work,
            related_celex_number: r.celex,
            related_date: r.date,
          })),
        );

        const [sparql, ...rest] = pageQueries();
        expect(rest).toEqual([]);
        const incomingEdge = `?relatedWork ${CORRECTS} <${sourceWork}>`;
        const outgoingEdge = `<${sourceWork}> ${CORRECTS} ?relatedWork`;
        expect(sparql).toContain(direction === 'incoming' ? incomingEdge : outgoingEdge);
        expect(sparql).not.toContain(direction === 'incoming' ? outgoingEdge : incomingEdge);
        expect(mockQuery.mock.calls.map((c) => c[0] as string).filter(isProvisionsQuery)).toEqual(
          [],
        );

        const text = contentText(result);
        expect(text).toContain(`### ${type} (${direction})`);
        for (const r of related) {
          expect(readCommonMark(text)).toContain(`${r.celex} (${r.work}) · ${r.date}`);
        }
        expect(text).not.toContain('provisions:');
      },
    );

    it('checks the work_uri once for corrects and corrected_by alike', async () => {
      mockQuery.mockImplementation(
        routeQuery({ sourceCelex: [makeSourceCelexBinding('32016R0679R(01)')] }),
      );
      await runToolContract(eurlex_get_relations, {
        work_uri: GDPR_R01,
        relation_types: ['corrects'],
      });
      const sent = () => mockQuery.mock.calls.map((c) => c[0] as string);
      expect(sent().filter((q) => q.includes('SELECT ?sourceCelex WHERE'))).toHaveLength(1);
      expect(pageQueries()).toHaveLength(1);

      mockQuery.mockReset();
      mockQuery.mockImplementation(
        routeQuery({ sourceCelex: [makeSourceCelexBinding('32016R0679')] }),
      );
      const result = await runToolContract(eurlex_get_relations, {
        work_uri: GDPR_WORK_URI,
        relation_types: ['corrected_by'],
      });
      expect(sent().filter((q) => q.includes('SELECT ?sourceCelex WHERE'))).toHaveLength(1);
      expect(eurlex_get_relations.output.parse(result.structuredContent).celex_number).toBe(
        '32016R0679',
      );
    });
  });

  describe('basis_for, interprets, interpreted_by, adopts, and adopted_by (#148, #167)', () => {
    const SCHREMS_WORK_URI = `${CELLAR}schrems-62014CJ0362`;
    const PROPOSAL_WORK_URI = `${CELLAR}7e878960-1254-4cff-951d-9c7b5a04bc0c`;
    /** A case-law title as CELLAR stores it: `#`-joined parts, about 1 KB, returned whole. */
    const RULING_TITLE =
      'Judgment of the Court (Fifth Chamber) of 4 June 2026.#CL v Prokuratura na Republika Bulgaria.#Request for a preliminary ruling from the Sofiyski rayonen sad.#Reference for a preliminary ruling – Protection of natural persons with regard to the processing of personal data in criminal matters – Regulation (EU) 2016/679 – Directive (EU) 2016/680 – Scope.#Case C-312/24.';
    const ADOPTS = 'cdm:resource_legal_adopts_resource_legal';

    it.each([
      {
        type: 'basis_for',
        handler: 'basisFor',
        predicate: 'cdm:resource_legal_based_on_resource_legal',
        direction: 'incoming',
        sourceWork: GDPR_WORK_URI,
        sourceCelex: '32016R0679',
        relatedCelex: '32026D1942',
        date: '2026-07-30',
        title:
          'Decision (EU) 2026/1942 of the European Central Bank of 30 July 2026 on the processing of personal data in the context of the prudential supervision of credit institutions (ECB/2026/18)',
      },
      {
        type: 'interpreted_by',
        handler: 'interpretedBy',
        predicate: 'cdm:case-law_interpretes_resource_legal',
        direction: 'incoming',
        sourceWork: GDPR_WORK_URI,
        sourceCelex: '32016R0679',
        relatedCelex: '62024CJ0312',
        date: '2026-06-04',
        title: RULING_TITLE,
      },
      {
        type: 'interprets',
        handler: 'interprets',
        predicate: 'cdm:case-law_interpretes_resource_legal',
        direction: 'outgoing',
        sourceWork: SCHREMS_WORK_URI,
        sourceCelex: '62014CJ0362',
        relatedCelex: '31995L0046',
        date: '1995-10-24',
        title:
          'Directive 95/46/EC of the European Parliament and of the Council of 24 October 1995 on the protection of individuals with regard to the processing of personal data and on the free movement of such data',
      },
      {
        type: 'adopts',
        handler: 'adopts',
        predicate: ADOPTS,
        direction: 'outgoing',
        sourceWork: GDPR_WORK_URI,
        sourceCelex: '32016R0679',
        relatedCelex: '52012PC0011',
        date: '2012-01-25',
        title:
          'Proposal for a REGULATION OF THE EUROPEAN PARLIAMENT AND OF THE COUNCIL on the protection of individuals with regard to the processing of personal data and on the free movement of such data (General Data Protection Regulation)',
      },
      {
        type: 'adopted_by',
        handler: 'adoptedBy',
        predicate: ADOPTS,
        direction: 'incoming',
        sourceWork: PROPOSAL_WORK_URI,
        sourceCelex: '52012PC0011',
        relatedCelex: '32016R0679',
        date: '2016-04-27',
        title:
          'Regulation (EU) 2016/679 of the European Parliament and of the Council of 27 April 2016 on the protection of natural persons with regard to the processing of personal data and on the free movement of such data, and repealing Directive 95/46/EC (General Data Protection Regulation)',
      },
      // Not a proposal: the agreement a concluding Council decision adopts, returned unfiltered.
      {
        type: 'adopts',
        handler: 'adopts',
        predicate: ADOPTS,
        direction: 'outgoing',
        sourceWork: `${CELLAR}decision-32007D0739`,
        sourceCelex: '32007D0739',
        relatedCelex: '22007A1117(01)',
        date: '2007-11-17',
        title: undefined,
      },
    ] as const)(
      '$type on $sourceCelex follows $predicate $direction and returns $relatedCelex on both surfaces',
      async ({
        type,
        handler,
        predicate,
        direction,
        sourceWork,
        sourceCelex,
        relatedCelex,
        date,
        title,
      }) => {
        const relatedWork = `${CELLAR}${type}-related`;
        mockQuery.mockImplementation(
          routeQuery({
            resolve: [makeResolveBinding(sourceWork)],
            [handler]: [datedRow({ relatedWork, direction, relatedCelex, date, title })],
          }),
        );

        const result = await runToolContract(eurlex_get_relations, {
          celex_number: sourceCelex,
          relation_types: [type],
        });

        expect(result.isError).toBeFalsy();
        const structured = eurlex_get_relations.output.parse(result.structuredContent);
        expect(structured.relations).toEqual([
          {
            relation_type: type,
            direction,
            related_work_uri: relatedWork,
            related_celex_number: relatedCelex,
            related_date: date,
            related_title: title,
            ...(type === 'interpreted_by'
              ? {
                  referring_court: 'Sofiyski rayonen sad',
                  case_reference: 'Case C-312/24.',
                }
              : {}),
          },
        ]);
        expect(structured.requested_relation_types).toEqual([type]);
        expect(structured.empty_relation_types).toEqual([]);

        const [sparql, ...rest] = pageQueries();
        expect(rest).toEqual([]);
        const incomingEdge = `?relatedWork ${predicate} <${sourceWork}>`;
        const outgoingEdge = `<${sourceWork}> ${predicate} ?relatedWork`;
        expect(sparql).toContain(direction === 'incoming' ? incomingEdge : outgoingEdge);
        expect(sparql).not.toContain(direction === 'incoming' ? outgoingEdge : incomingEdge);
        expect(sparql).toContain(`BIND("${direction}" AS ?direction)`);
        // Unfiltered: CELEX-less related works return, and no CELEX pattern applies.
        expect(sparql).toContain(
          'OPTIONAL { ?relatedWork cdm:resource_legal_id_celex ?relatedCelex . }',
        );
        expect(sparql).not.toContain('REGEX');

        const text = contentText(result);
        expect(text).toContain(`### ${type} (${direction})`);
        expect(text).toContain(
          `- ${relatedCelex} (${relatedWork}) · ${date}${title ? ` · ${title}` : ''}`,
        );
      },
    );

    it('returns an empty page listing a direction the work has none of (interpreted_by on a judgment, interprets on an act)', async () => {
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(SCHREMS_WORK_URI)],
          interprets: [
            datedRow({
              relatedWork: `${CELLAR}dp-directive`,
              direction: 'outgoing',
              relatedCelex: '31995L0046',
            }),
          ],
        }),
      );
      const judgment = await runToolContract(eurlex_get_relations, {
        celex_number: '62014CJ0362',
        relation_types: ['interprets', 'interpreted_by'],
      });
      const judgmentResult = eurlex_get_relations.output.parse(judgment.structuredContent);
      expect(judgmentResult.relations.map((r) => r.relation_type)).toEqual(['interprets']);
      expect(judgmentResult.empty_relation_types).toEqual(['interpreted_by']);
      expect(contentText(judgment)).toContain('**Empty types (this page):** interpreted_by');

      mockQuery.mockReset();
      mockQuery.mockImplementation(routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)] }));
      const act = await runToolContract(eurlex_get_relations, {
        celex_number: '32016R0679',
        relation_types: ['interprets'],
      });
      const actResult = eurlex_get_relations.output.parse(act.structuredContent);
      expect(actResult).toMatchObject({
        relations: [],
        has_more: false,
        empty_relation_types: ['interprets'],
      });
      expect(contentText(act)).toContain('**Empty types (this page):** interprets');
    });

    it('pages basis_for newest-first without overlap or gaps, behind the private sentinel row', async () => {
      // 150 works adopted under the act, newest first, as CELLAR orders them.
      const all = Array.from({ length: 150 }, (_, i) =>
        datedRow({
          relatedWork: `${CELLAR}based-${String(i).padStart(3, '0')}`,
          direction: 'incoming',
          relatedCelex: `52026M${String(9000 - i).padStart(4, '0')}`,
          date: `2026-${String(12 - Math.floor(i / 15)).padStart(2, '0')}-01`,
        }),
      );
      mockQuery.mockImplementation(async (q: string) => {
        if (isResolutionQuery(q)) return resolveRowsFor(q, [makeResolveBinding(GDPR_WORK_URI)]);
        if (
          !q.includes(`?relatedWork cdm:resource_legal_based_on_resource_legal <${GDPR_WORK_URI}>`)
        )
          return [];
        const limit = Number(/LIMIT (\d+)/.exec(q)?.[1]);
        const offset = Number(/OFFSET (\d+)/.exec(q)?.[1]);
        return all.slice(offset, offset + limit);
      });

      const first = await runToolContract(eurlex_get_relations, {
        celex_number: '32004R0139',
        relation_types: ['basis_for'],
        limit: 100,
      });
      const page1 = eurlex_get_relations.output.parse(first.structuredContent);
      expect(page1).toMatchObject({ total: 100, has_more: true, next_offset: 100 });
      expect(pageQueries()[0]).toContain('LIMIT 101 OFFSET 0');
      expect(contentText(first)).toContain('**Next offset:** 100');

      const second = await runToolContract(eurlex_get_relations, {
        celex_number: '32004R0139',
        relation_types: ['basis_for'],
        limit: 100,
        offset: page1.next_offset,
      });
      const page2 = eurlex_get_relations.output.parse(second.structuredContent);
      expect(page2).toMatchObject({ total: 50, has_more: false });
      expect(page2.next_offset).toBeUndefined();

      const uris = [...page1.relations, ...page2.relations].map((r) => r.related_work_uri);
      expect(uris).toEqual(all.map((row) => row.relatedWork?.value));
    });

    it.each([
      ['an act', '32016R0679', GDPR_WORK_URI, 'adopted_by'],
      ['a proposal', '52012PC0011', PROPOSAL_WORK_URI, 'adopts'],
    ] as const)(
      'lists the direction %s has none of as an empty type (%s, %s)',
      async (_, celex, work, type) => {
        mockQuery.mockImplementation(routeQuery({ resolve: [makeResolveBinding(work)] }));
        const result = await runToolContract(eurlex_get_relations, {
          celex_number: celex,
          relation_types: [type],
        });
        expect(result.structuredContent).toMatchObject({
          relations: [],
          has_more: false,
          empty_relation_types: [type],
        });
        expect(contentText(result)).toContain(`**Empty types (this page):** ${type}`);
      },
    );

    it('traverses all twenty-nine types when relation_types is omitted, the same as listing them', async () => {
      const ALL = [
        'cites',
        'amends',
        'amended_by',
        'repeals',
        'repealed_by',
        'implicitly_repeals',
        'implicitly_repealed_by',
        'legal_basis',
        'basis_for',
        'interprets',
        'interpreted_by',
        'consolidated_version',
        'national_transposition',
        'adopts',
        'adopted_by',
        'declares_void',
        'declared_void_by',
        'declares_invalid',
        'declared_invalid_by',
        'declares_valid',
        'declared_valid_by',
        'confirms',
        'confirmed_by',
        'corrects',
        'corrected_by',
        'lodged_case',
        'proposes_to_amend',
        'amendment_proposed_by',
        'procedure_documents',
      ];
      const cellar = routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        basisFor: [
          datedRow({
            relatedWork: `${CELLAR}adequacy`,
            direction: 'incoming',
            relatedCelex: '32023D1795',
          }),
        ],
        interpretedBy: [
          datedRow({
            relatedWork: `${CELLAR}ruling`,
            direction: 'incoming',
            relatedCelex: '62024CJ0312',
          }),
        ],
        adopts: [
          datedRow({
            relatedWork: PROPOSAL_WORK_URI,
            direction: 'outgoing',
            relatedCelex: '52012PC0011',
            date: '2012-01-25',
          }),
        ],
      });
      mockQuery.mockImplementation(cellar);
      const result = await runToolContract(eurlex_get_relations, { celex_number: '32016R0679' });
      const queries = pageQueries();

      mockQuery.mockReset();
      mockQuery.mockImplementation(cellar);
      const listed = await runToolContract(eurlex_get_relations, {
        celex_number: '32016R0679',
        relation_types: ALL,
      });
      expect(listed).toEqual(result);

      const structured = eurlex_get_relations.output.parse(result.structuredContent);
      expect(structured.requested_relation_types).toEqual(ALL);
      expect(
        structured.relations.map((r) => `${r.relation_type}:${r.related_celex_number}`).sort(),
      ).toEqual(['adopts:52012PC0011', 'basis_for:32023D1795', 'interpreted_by:62024CJ0312']);
      expect(structured.empty_relation_types).toEqual(
        expect.arrayContaining(['interprets', 'adopted_by']),
      );
      expect(structured.empty_relation_types).not.toContain('basis_for');
      expect(structured.empty_relation_types).not.toContain('adopts');

      // One query per type: the shared predicates each run once in either direction.
      expect(queries).toHaveLength(29);
      for (const predicate of [
        'cdm:resource_legal_based_on_resource_legal',
        'cdm:case-law_interpretes_resource_legal',
        ADOPTS,
        'cdm:case-law_declares_void_resource_legal',
        'cdm:case-law_declares_void_by_preliminary_ruling_resource_legal',
        'cdm:case-law_declares_valid_resource_legal',
        'cdm:case-law_confirms_resource_legal',
        'cdm:resource_legal_corrects_resource_legal',
      ]) {
        for (const edge of [
          `<${GDPR_WORK_URI}> ${predicate} ?relatedWork`,
          `?relatedWork ${predicate} <${GDPR_WORK_URI}>`,
        ]) {
          expect(queries.filter((q) => q.includes(edge))).toHaveLength(1);
        }
      }
      const text = contentText(result);
      expect(text).toContain('### basis_for (incoming)');
      expect(text).toContain('### interpreted_by (incoming)');
      expect(text).toContain('### adopts (outgoing)');
    });

    it.each([
      {
        types: ['basis_for', 'interprets', 'interpreted_by'],
        rows: {
          basisFor: [
            datedRow({
              relatedWork: `${CELLAR}adequacy`,
              direction: 'incoming',
              relatedCelex: '32023D1795',
            }),
          ],
          interpretedBy: [
            datedRow({
              relatedWork: `${CELLAR}ruling`,
              direction: 'incoming',
              relatedCelex: '62024CJ0312',
              title: RULING_TITLE,
            }),
          ],
        },
        // Each page with a row of an annotated type also draws its provisions follow-up (#168).
        followUps: 1,
      },
      {
        types: ['adopts', 'adopted_by'],
        rows: {
          adopts: [
            datedRow({
              relatedWork: PROPOSAL_WORK_URI,
              direction: 'outgoing',
              relatedCelex: '52012PC0011',
              date: '2012-01-25',
            }),
          ],
        },
        followUps: 1,
      },
    ])(
      'returns identical rows for celex_number and work_uri on $types, with no CELEX→work lookup',
      async ({ types, rows, followUps }) => {
        mockQuery.mockImplementation(
          routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)], ...rows }),
        );
        const byCelex = eurlex_get_relations.output.parse(
          (
            await runToolContract(eurlex_get_relations, {
              celex_number: '32016R0679',
              relation_types: types,
            })
          ).structuredContent,
        );

        mockQuery.mockReset();
        mockQuery.mockImplementation(
          routeQuery({ sourceCelex: [makeSourceCelexBinding('32016R0679')], ...rows }),
        );
        const byWorkUri = eurlex_get_relations.output.parse(
          (
            await runToolContract(eurlex_get_relations, {
              work_uri: GDPR_WORK_URI,
              relation_types: types,
            })
          ).structuredContent,
        );

        expect(byWorkUri.relations).toEqual(byCelex.relations);
        expect(byWorkUri.relations).toHaveLength(Object.values(rows).flat().length);
        const calls = mockQuery.mock.calls.map((c) => c[0] as string);
        // Each list holds an incoming type, which reads the source identity for a
        // treaty's versions (#199); an act's names none, so nothing more resolves.
        expect(calls.filter((q) => q.includes('SELECT ?sourceCelex WHERE'))).toHaveLength(1);
        expect(calls.some(isResolutionQuery)).toBe(false);
        expect(pageQueries()).toHaveLength(types.length);
        expect(calls.filter(isProvisionsQuery)).toHaveLength(followUps);
      },
    );
  });

  // --- #168: the provisions an annotated edge targets, and interpreted_by by article ---

  describe('provisions and article (#168)', () => {
    const FD = 'http://publications.europa.eu/resource/authority/fd_370';
    /** An authority token as CELLAR records it in a designator. */
    const tok = (code: string) => `{${code}|${FD}/${code}}`;
    const OWL = 'http://www.w3.org/2002/07/owl#';
    const AI_ACT_WORK_URI = `${CELLAR}ai-act-32024R1689`;
    const EASA_WORK_URI = `${CELLAR}easa-32018R1139`;
    const RULING = (celex: string) => `${CELLAR}ruling-${celex}`;

    const provisionQueries = () =>
      mockQuery.mock.calls.map((c) => c[0] as string).filter(isProvisionsQuery);
    const queryFor = (marker: string) =>
      mockQuery.mock.calls
        .map((c) => c[0] as string)
        .find(
          (q) => !isProvisionsQuery(q) && !isUnannotatedCountQuery(q) && q.includes(marker),
        ) as string;
    /** The related work URIs a provisions follow-up keys on. */
    const keyedWorks = (q: string) =>
      [...(/VALUES \?relatedWork \{ ([^}]*) \}/.exec(q)?.[1]?.matchAll(/<([^>]+)>/g) ?? [])].map(
        (m) => m[1],
      );

    // --- compaction, at its own seam ---

    it.each([
      ['A17P1LC', 'A17P1LC'],
      [`${tok('AR')} 43 ${tok('PA')} 4`, 'AR 43 PA 4'],
      [`${tok('AR')} 17.6 ${tok('ALN')} 2`, 'AR 17.6 ALN 2'],
      [`${tok('AN')} ENDNOTE (*)`, 'AN ENDNOTE (*)'],
      // A code that differs from its URI's last segment stays verbatim, as CELLAR records it.
      [`{TIRE |${FD}/TIRE} 2`, `{TIRE |${FD}/TIRE} 2`],
      [`{AR|${FD}/PA} 4`, `{AR|${FD}/PA} 4`],
      ['{not a token} 7', '{not a token} 7'],
      [`{AR|${FD}/AR 9`, `{AR|${FD}/AR 9`],
      [`{{AR|${FD}/AR}}`, '{AR}'],
    ])('compacts %j to %j', (value, compacted) => {
      expect(compactProvision(value)).toBe(compacted);
    });

    // --- the article grammar, at its own seam ---

    it.each([
      ['17', { number: '17' }],
      ['Article 17', { number: '17' }],
      ['art. 17', { number: '17' }],
      ['ART 17', { number: '17' }],
      ['Art.17', { number: '17' }],
      ['  6a  ', { number: '6', letter: 'a' }],
      ['28C', { number: '28', letter: 'c' }],
      ['017', { number: '17' }],
      ['0', { number: '0' }],
    ])('accepts %j as %j', (value, article) => {
      expect(
        eurlex_get_relations.input.parse({ celex_number: '32016R0679', article: value }).article,
      ).toBe(value);
      expect(parseArticle(value)).toEqual(article);
    });

    it.each([[''], ['   '], ['\t\n']])('reads the blank value %j as no article', (value) => {
      expect(
        eurlex_get_relations.input.safeParse({ celex_number: '32016R0679', article: value })
          .success,
      ).toBe(true);
      expect(parseArticle(value)).toBeUndefined();
    });

    it.each([['17(1)'], ['XVII'], ['17-18'], ['Article'], ['17aa'], ['12345'], ['§ 17'], ['17 a']])(
      'rejects %j at the schema, naming the accepted form',
      (value) => {
        const parsed = eurlex_get_relations.input.safeParse({
          celex_number: '32016R0679',
          article: value,
        });
        expect(parsed.success).toBe(false);
        expect(parsed.error?.issues.map((i) => i.message).join('\n')).toContain('"Article 17"');
      },
    );

    const AR = `{AR|${FD}/AR}`;
    it.each([
      [
        '17',
        [
          'A17',
          'A17P1LC',
          'A017P2',
          'A17L1LA',
          'A17T2',
          'A17SNT1',
          `${AR} 17`,
          `${AR} 17.6 L2`,
          `${AR} 17 .6`,
          `${AR} 017.1`,
        ],
        [
          'A170',
          'A17BIS',
          'A17TER',
          'A17QUATERP1',
          'A117',
          'A1',
          'P17',
          `${AR} 17a`,
          `${AR} 170`,
          `${AR} 17BI`,
          `{AN|${FD}/AN} 17`,
        ],
      ],
      ['67', ['A067SNT2', 'A67'], ['A670', 'A06']],
      [
        '28c',
        [
          'A28QUATER',
          'A28QUATERLALA',
          'A28C',
          'A28CP1',
          `${AR} 28c`,
          `${AR} 28C.1`,
          `${AR} 28QT`,
          `${AR} 28QUATER`,
        ],
        ['A28', 'A28P1', 'A28BIS', 'A28QUATERDECIESP2', `${AR} 28`, `${AR} 28.C`],
      ],
      [
        '6a',
        ['A06A', 'A06BIS', 'A6BISP1', `${AR} 6BI`, `${AR} 6a`, `${AR} 6BIS.2`],
        ['A06', 'A06B', 'A06TER', `${AR} 6TR`],
      ],
      // `L` opens a segment in a compact code, so 17l matches only its ordinal there.
      ['17l', ['A17TERDECIES', `${AR} 17l`, `${AR} 17L`], ['A17L1', 'A17LA', 'A17']],
      // Past `s`, a letter has no ordinal: only the token form carries it.
      ['17t', [`${AR} 17t`], ['A17T2', 'A17']],
    ] as const)(
      'Article %s matches its designators at any depth, and no other article',
      (value, hits, misses) => {
        const article = parseArticle(value);
        if (!article) throw new Error('Expected an article');
        const pattern = new RegExp(articleLocationPattern(article));
        for (const hit of hits) expect(pattern.test(hit), hit).toBe(true);
        for (const miss of misses) expect(pattern.test(miss), miss).toBe(false);
      },
    );

    // --- the follow-up query, through the tool ---

    it('reads interpreted_by provisions in one follow-up keyed on the page rows, distinct and sorted, on both surfaces', async () => {
      const annotated = RULING('62022CJ0026');
      const bare = RULING('62023CJ0655');
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(GDPR_WORK_URI)],
          interpretedBy: [
            datedRow({
              relatedWork: bare,
              direction: 'incoming',
              relatedCelex: '62023CJ0655',
              date: '2025-03-13',
            }),
            datedRow({
              relatedWork: annotated,
              direction: 'incoming',
              relatedCelex: '62022CJ0026',
              date: '2023-12-14',
            }),
          ],
          // CELLAR records some designators twice, as duplicate axioms.
          provisions: {
            [annotated]: ['A78P1', 'A17P1LD', 'A05P1LA', 'A17P1LC', 'A06P1LF', 'A17P1LC'],
          },
        }),
      );

      const result = await runToolContract(eurlex_get_relations, {
        celex_number: '32016R0679',
        relation_types: ['interpreted_by'],
      });

      const structured = eurlex_get_relations.output.parse(result.structuredContent);
      expect(structured.relations).toEqual([
        expect.objectContaining({ related_celex_number: '62023CJ0655' }),
        expect.objectContaining({
          related_celex_number: '62022CJ0026',
          provisions: ['A05P1LA', 'A06P1LF', 'A17P1LC', 'A17P1LD', 'A78P1'],
        }),
      ]);
      expect(structured.relations[0]).not.toHaveProperty('provisions');
      const [followUp, ...more] = provisionQueries();
      expect(more).toEqual([]);
      expect(keyedWorks(followUp ?? '')).toEqual([bare, annotated]);
      expect(followUp).toContain(
        `?axiom <${OWL}annotatedSource> ?relatedWork ; <${OWL}annotatedProperty> cdm:case-law_interpretes_resource_legal ; <${OWL}annotatedTarget> <${GDPR_WORK_URI}> ;`,
      );
      expect(followUp).toContain(
        '<http://publications.europa.eu/ontology/annotation#reference_to_modified_location> ?location',
      );
      expect(followUp).not.toMatch(/GROUP_CONCAT|GROUP BY|LIMIT/);

      const text = contentText(result);
      expect(text).toContain(
        `- 62022CJ0026 (${annotated}) · 2023-12-14\n  - provisions: A05P1LA, A06P1LF, A17P1LC, A17P1LD, A78P1\n`,
      );
      expect(text).toContain(`- 62023CJ0655 (${bare}) · 2025-03-13\n`);
      expect(text).not.toContain(`2025-03-13\n  - provisions`);
    });

    it('compacts authority tokens on an outgoing amends row, keyed with the source as the axiom subject', async () => {
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(AI_ACT_WORK_URI)],
          amends: [
            datedRow({
              relatedWork: EASA_WORK_URI,
              direction: 'outgoing',
              relatedCelex: '32018R1139',
            }),
          ],
          provisions: {
            [EASA_WORK_URI]: [
              `${tok('AR')} 43 ${tok('PA')} 4`,
              `{TIRE |${FD}/TIRE} 2`,
              `${tok('AN')} ENDNOTE (*)`,
              `${tok('AR')} 43 ${tok('PA')} 4`,
            ],
          },
        }),
      );

      const result = await runToolContract(eurlex_get_relations, {
        celex_number: '32024R1689',
        relation_types: ['amends'],
      });

      const provisions = ['AN ENDNOTE (*)', 'AR 43 PA 4', `{TIRE |${FD}/TIRE} 2`];
      const structured = eurlex_get_relations.output.parse(result.structuredContent);
      expect(structured.relations[0]?.provisions).toEqual(provisions);
      expect(provisionQueries()[0]).toContain(
        `?axiom <${OWL}annotatedSource> <${AI_ACT_WORK_URI}> ; <${OWL}annotatedProperty> cdm:resource_legal_amends_resource_legal ; <${OWL}annotatedTarget> ?relatedWork ;`,
      );
      // `*`, `|`, and `{` read back as written from content[].
      expect(readCommonMark(contentText(result))).toContain(`provisions: ${provisions.join(', ')}`);
    });

    it('keys the follow-up on the returned page alone, never the private sentinel row', async () => {
      const rows = [1, 2, 3].map((n) =>
        datedRow({
          relatedWork: `${CELLAR}amending-${n}`,
          direction: 'incoming',
          date: `2026-0${4 - n}-01`,
        }),
      );
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(GDPR_WORK_URI)],
          amendedBy: rows,
          provisions: { [`${CELLAR}amending-3`]: ['AR 1'], [`${CELLAR}amending-1`]: ['AR 2'] },
        }),
      );

      const result = await runToolContract(eurlex_get_relations, {
        celex_number: '32016R0679',
        relation_types: ['amended_by'],
        limit: 2,
      });

      expect(keyedWorks(provisionQueries()[0] ?? '')).toEqual([
        `${CELLAR}amending-1`,
        `${CELLAR}amending-2`,
      ]);
      expect(result.structuredContent).toMatchObject({
        has_more: true,
        next_offset: 2,
        relations: [
          { provisions: ['AR 2'] },
          expect.not.objectContaining({ provisions: expect.anything() }),
        ],
      });
    });

    it('sends no follow-up for a page holding no row of an annotated type', async () => {
      const row = (n: string, direction: 'outgoing' | 'incoming') =>
        datedRow({ relatedWork: `${CELLAR}${n}`, direction, relatedCelex: `3${n}` });
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(GDPR_WORK_URI)],
          cites: [row('2020R0001', 'incoming')],
          legalBasis: [row('2012E016', 'outgoing')],
          basisFor: [row('2023D1795', 'incoming')],
          provisions: { [`${CELLAR}2020R0001`]: ['A1'] },
        }),
      );

      const result = await runToolContract(eurlex_get_relations, {
        celex_number: '32016R0679',
        relation_types: ['cites', 'legal_basis', 'basis_for', 'amended_by', 'interpreted_by'],
      });

      expect(provisionQueries()).toEqual([]);
      const structured = eurlex_get_relations.output.parse(result.structuredContent);
      expect(structured.relations).toHaveLength(3);
      expect(structured.relations.some((r) => 'provisions' in r)).toBe(false);
    });

    it('returns the rows without provisions, and says so, when CELLAR fails the follow-up', async () => {
      const route = routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        interpretedBy: [
          datedRow({
            relatedWork: RULING('62024CJ0312'),
            direction: 'incoming',
            relatedCelex: '62024CJ0312',
          }),
        ],
      });
      mockQuery.mockImplementation(async (q: string) => {
        if (isProvisionsQuery(q)) {
          throw serviceUnavailable('CELLAR SPARQL query timed out on Virtuoso', {
            reason: 'sparql_timeout',
            retryable: false,
          });
        }
        return route(q);
      });

      const result = await runToolContract(eurlex_get_relations, {
        celex_number: '32016R0679',
        relation_types: ['interpreted_by'],
      });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as { relations: object[]; notice: string };
      expect(structured.relations).toEqual([
        expect.not.objectContaining({ provisions: expect.anything() }),
      ]);
      expect(structured.notice).toBe(
        'CELLAR did not return the provisions of interpreted_by; those rows are listed without them. Call again to retry.',
      );
      expect(contentText(result)).toContain(`> ${structured.notice}`);
    });

    it('ends the call on cancellation during the follow-up, and on a failure that is not CELLAR’s', async () => {
      const route = routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        interpretedBy: [datedRow({ relatedWork: RULING('62024CJ0312'), direction: 'incoming' })],
      });
      const controller = new AbortController();
      mockQuery.mockImplementation(async (q: string) => {
        if (!isProvisionsQuery(q)) return route(q);
        controller.abort();
        throw serviceUnavailable('CELLAR SPARQL request aborted', { reason: 'sparql_timeout' });
      });
      const input = eurlex_get_relations.input.parse({
        celex_number: '32016R0679',
        relation_types: ['interpreted_by'],
      });
      await expect(
        eurlex_get_relations.handler(
          input,
          createMockContext({ errors: eurlex_get_relations.errors, signal: controller.signal }),
        ),
      ).rejects.toThrow('aborted');

      mockQuery.mockImplementation(async (q: string) => {
        if (isProvisionsQuery(q)) throw new TypeError('bindings is not iterable');
        return route(q);
      });
      await expect(
        eurlex_get_relations.handler(
          input,
          createMockContext({ errors: eurlex_get_relations.errors }),
        ),
      ).rejects.toThrow(TypeError);
    });

    // --- every provision rides its row (#183) ---

    /** `n` distinct compact designators of about 16 bytes each. */
    const designators = (n: number, prefix = 'AR') =>
      Array.from({ length: n }, (_, i) => `${prefix} ${i} PA ${i}`);

    it('carries every provision of every row at the limit asked for, with no notice (#183)', async () => {
      const rows = Array.from({ length: 10 }, (_, i) =>
        datedRow({
          relatedWork: `${CELLAR}amender-${i}`,
          direction: 'incoming',
          relatedCelex: `3202${i}R0001`,
        }),
      );
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(GDPR_WORK_URI)],
          amendedBy: rows,
          // About 9 KB of provisions a row, some 90 KB on the page.
          provisions: Object.fromEntries(
            rows.map((_, i) => [`${CELLAR}amender-${i}`, designators(600, `R${i}`)]),
          ),
        }),
      );

      const result = await runToolContract(eurlex_get_relations, {
        celex_number: '32016R0679',
        relation_types: ['amended_by'],
      });

      const page = eurlex_get_relations.output.parse(result.structuredContent);
      expect(page).toMatchObject({ total: 10, has_more: false });
      expect(page.relations.every((r) => r.provisions?.length === 600)).toBe(true);
      expect(result.structuredContent).not.toHaveProperty('notice');
      expect(readCommonMark(contentText(result))).toContain(
        `provisions: ${designators(600, 'R9').sort().join(', ')}`,
      );
    });

    it('carries both rows’ provisions whole across two directions, however many (#183)', async () => {
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(EASA_WORK_URI)],
          amends: [
            datedRow({
              relatedWork: `${CELLAR}amended`,
              direction: 'outgoing',
              relatedCelex: '32013R0575',
            }),
          ],
          amendedBy: [
            datedRow({
              relatedWork: `${CELLAR}amender`,
              direction: 'incoming',
              relatedCelex: '32024R1623',
            }),
          ],
          provisions: {
            [`${CELLAR}amended`]: designators(1500, 'X'),
            [`${CELLAR}amender`]: designators(3000, 'Y'),
          },
        }),
      );

      const result = await runToolContract(eurlex_get_relations, {
        celex_number: '32018R1139',
        relation_types: ['amends', 'amended_by'],
      });

      const structured = eurlex_get_relations.output.parse(result.structuredContent);
      expect(structured.relations).toEqual([
        expect.objectContaining({
          relation_type: 'amends',
          provisions: designators(1500, 'X').sort(),
        }),
        expect.objectContaining({
          relation_type: 'amended_by',
          provisions: designators(3000, 'Y').sort(),
        }),
      ]);
      expect(structured).toMatchObject({ has_more: false, total: 2 });
      expect(result.structuredContent).not.toHaveProperty('notice');
      const text = readCommonMark(contentText(result));
      expect(text).toContain(`provisions: ${designators(1500, 'X').sort().join(', ')}`);
      expect(text).toContain(`provisions: ${designators(3000, 'Y').sort().join(', ')}`);
    });

    it('keeps the provisions of a lone row of any size, and no row field withholds them (#183)', async () => {
      const title = '😀'.repeat(20_000);
      mockQuery.mockImplementation(
        routeQuery({
          interpretedBy: [
            {
              ...datedRow({ relatedWork: RULING('1'), direction: 'incoming' }),
              relatedTitleMax: { type: 'literal', value: title },
            },
          ],
          provisions: { [RULING('1')]: ['A17P1LC', 'A17P1LD'] },
        }),
      );

      const result = await runToolContract(eurlex_get_relations, {
        work_uri: GDPR_WORK_URI,
        relation_types: ['interpreted_by'],
      });

      expect(result.structuredContent).toMatchObject({
        total: 1,
        relations: [{ related_title: title, provisions: ['A17P1LC', 'A17P1LD'] }],
      });
      expect(result.structuredContent).not.toHaveProperty('notice');
      expect(contentText(result)).toContain('  - provisions: A17P1LC, A17P1LD');
      // The row shape declares provisions alone: nothing advertises a withheld count.
      expect(Object.keys(eurlex_get_relations.output.shape.relations.element.shape)).toEqual([
        'relation_type',
        'direction',
        'related_work_uri',
        'case_actions',
        'rulings',
        'procedures',
        'adopted_by',
        'procedure_references',
        'resource_type',
        'related_celex_number',
        'related_member_state',
        'related_date',
        'publication_date',
        'notification_date',
        'related_title',
        'ecli',
        'countries',
        'procedure_types',
        'referring_court',
        'case_reference',
        'provisions',
        'citations',
        'recorded_against',
      ]);
    });

    // --- article ---

    const RULINGS = ['62024CJ0312', '62022CJ0026', '62022CJ0060'].map((celex) =>
      datedRow({ relatedWork: RULING(celex), direction: 'incoming', relatedCelex: celex }),
    );

    it('pushes article into interpreted_by and lodged_case before paging and echoes it on both surfaces', async () => {
      mockQuery.mockImplementation(
        routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)], interpretedBy: RULINGS }),
      );

      const result = await runToolContract(eurlex_get_relations, {
        celex_number: '32016R0679',
        article: 'Article 17',
      });

      const sparql = queryFor('?relatedWork cdm:case-law_interpretes_resource_legal <');
      const filter = `FILTER EXISTS { ?articleAxiom <${OWL}annotatedSource> ?relatedWork ; <${OWL}annotatedProperty> cdm:case-law_interpretes_resource_legal ; <${OWL}annotatedTarget> <${GDPR_WORK_URI}> ; <http://publications.europa.eu/ontology/annotation#reference_to_modified_location> ?articleLocation . FILTER(REGEX(STR(?articleLocation), "^(A0*17(P|L|T[0-9]|SNT|$)|\\\\{AR\\\\|[^}]*\\\\} 0*17([ .]|$))")) }`;
      expect(sparql).toContain(filter);
      // Inside the paged subquery, so LIMIT, OFFSET, and the sentinel count matching rulings.
      expect(sparql.indexOf(filter)).toBeLessThan(
        sparql.indexOf('} GROUP BY ?relatedWork ?direction ORDER BY'),
      );
      const others = mockQuery.mock.calls
        .map((c) => c[0] as string)
        .filter((q) => !q.includes('?relatedWork cdm:case-law_interpretes_resource_legal <'));
      expect(others.filter((q) => q.includes('?articleAxiom'))).toEqual([
        expect.stringContaining(
          'cdm:communication_case_new_submits_preliminary_question_resource_legal',
        ),
      ]);

      const structured = eurlex_get_relations.output.parse(result.structuredContent);
      expect(structured.article).toBe('17');
      expect(structured.requested_relation_types).toEqual([...RELATION_TYPES]);
      const notice = (result.structuredContent as { notice: string }).notice;
      expect(notice).toBe(
        'interpreted_by lists only the rulings with a recorded provision in Article 17; rulings CELLAR records no provision for are left out. No lodged_case notices with a recorded provision in Article 17 were found for 32016R0679. Drop article to include notices without provisions.',
      );
      const text = contentText(result);
      expect(text).toContain('**Article:** 17');
      expect(text).toContain(`> ${notice}`);
    });

    it('sends the same query and returns the same page for every spelling of one article', async () => {
      mockQuery.mockImplementation(
        routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)], interpretedBy: RULINGS }),
      );
      const run = async (article: string) => {
        mockQuery.mockClear();
        const result = await runToolContract(eurlex_get_relations, {
          celex_number: '32016R0679',
          relation_types: ['interpreted_by'],
          article,
        });
        return { result, sparql: queryFor('cdm:case-law_interpretes_resource_legal') };
      };
      const plain = await run('17');
      expect(plain.result.structuredContent).toMatchObject({ article: '17', total: 3 });
      for (const spelling of ['Article 17', 'art. 17', ' ART.017 ']) {
        expect(await run(spelling), spelling).toEqual(plain);
      }
    });

    it('treats a blank article as omitted', async () => {
      mockQuery.mockImplementation(
        routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)], interpretedBy: RULINGS }),
      );
      const plain = await runToolContract(eurlex_get_relations, {
        celex_number: '32016R0679',
        relation_types: ['interpreted_by'],
      });
      const blank = await runToolContract(eurlex_get_relations, {
        celex_number: '32016R0679',
        relation_types: ['interpreted_by'],
        article: '  ',
      });
      expect(blank).toEqual(plain);
      expect(blank.structuredContent).not.toHaveProperty('article');
      expect(mockQuery.mock.calls.some((c) => (c[0] as string).includes('?articleAxiom'))).toBe(
        false,
      );
    });

    it('fails with article_not_applicable when relation_types omits interpreted_by, sending no query', async () => {
      const recovery = eurlex_get_relations.errors?.find(
        (e) => e.reason === 'article_not_applicable',
      )?.recovery;
      const result = await runToolContract(eurlex_get_relations, {
        celex_number: '32016R0679',
        relation_types: ['interprets', 'amended_by'],
        article: '17',
      });
      expect(result.isError).toBe(true);
      expect((result.structuredContent as { error?: unknown }).error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'article_not_applicable', recovery: { hint: recovery } },
      });
      expect(recovery).toContain('interpreted_by');
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('advertises the case-insensitive article grammar to MCP clients', () => {
      // A JSON Schema pattern carries no flags, so the grammar spells its case classes.
      const schema = z.toJSONSchema(eurlex_get_relations.input, { io: 'input' });
      const articleSchema = schema.properties?.article as { pattern?: string };
      const advertised = new RegExp(articleSchema.pattern ?? '');

      for (const accepted of [
        '17',
        '6a',
        '6A',
        'Article 17',
        'ARTICLE 17',
        'Art. 17',
        'ART.17',
        '',
      ]) {
        expect(advertised.test(accepted), accepted).toBe(true);
      }
      for (const rejected of ['17(1)', '17-18', 'XVII', '17ab', 'Articles 17']) {
        expect(advertised.test(rejected), rejected).toBe(false);
      }
    });

    it('names the article only on the first page with no matching ruling', async () => {
      mockQuery.mockImplementation(routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)] }));
      const first = await runToolContract(eurlex_get_relations, {
        celex_number: '32016R0679',
        relation_types: ['interpreted_by'],
        article: '170',
      });
      expect(first.structuredContent).toMatchObject({
        relations: [],
        has_more: false,
        article: '170',
        empty_relation_types: ['interpreted_by'],
        notice:
          'No interpreted_by rulings with a recorded provision in Article 170 were found for 32016R0679; rulings CELLAR records no provision for are left out. Name another article, or drop article to list every interpreting ruling.',
      });

      const later = await runToolContract(eurlex_get_relations, {
        celex_number: '32016R0679',
        relation_types: ['interpreted_by'],
        article: '170',
        offset: 100,
      });
      expect(later.structuredContent).toHaveProperty(
        'notice',
        'No rows at offset 100. The results may end before this page or nothing may match. Retry with offset 0.',
      );
    });

    it('pages the filtered rulings and carries the filter into a window-end continuation', async () => {
      mockQuery.mockImplementation(async (q: string) => {
        if (isResolutionQuery(q)) return resolveRowsFor(q, [makeResolveBinding(GDPR_WORK_URI)]);
        if (isProvisionsQuery(q) || !q.includes('?articleAxiom')) return [];
        const [clause] = pagingClauses(q);
        return Array.from({ length: clause?.limit ?? 0 }, (_, i) =>
          datedRow({
            relatedWork: RULING(`${(clause?.offset ?? 0) + i}`),
            direction: 'incoming',
            date: '2020-01-01',
          }),
        );
      });

      const first = await runToolContract(eurlex_get_relations, {
        celex_number: '31977L0388',
        relation_types: ['interpreted_by'],
        article: '13',
        limit: 100,
      });
      expect(first.structuredContent).toMatchObject({
        total: 100,
        has_more: true,
        next_offset: 100,
      });

      const last = await runToolContract(eurlex_get_relations, {
        celex_number: '31977L0388',
        relation_types: ['interpreted_by'],
        article: '13',
        limit: 100,
        offset: 9_900,
      });
      const notice = (last.structuredContent as { notice: string }).notice;
      expect(notice).toContain('interpreted_by (incoming): SELECT ?work ?celex ?date WHERE {');
      expect(notice).toContain(
        `FILTER EXISTS { ?articleAxiom <${OWL}annotatedSource> ?work ; <${OWL}annotatedProperty> cdm:case-law_interpretes_resource_legal ; <${OWL}annotatedTarget> <${GDPR_WORK_URI}> ;`,
      );
      expect(notice).toContain('0*13([ .]|$)');
      expect(readCommonMark(contentText(last))).toContain(
        `⟨blockquote_open⟩\n\n${notice}\n\n⟨blockquote_close⟩`,
      );
    });

    // --- linear time over caller- and upstream-sized text ---

    /**
     * Asserts `run` over `build(n)` stays under 100 ms CPU from 5k to 320k characters
     * and grows less than 256× over that 64× range. These calls take microseconds, so
     * the first timing is floored at 0.01 ms before it divides.
     */
    const expectLinearOver = async (
      label: string,
      build: (n: number) => string,
      run: (value: string) => unknown,
    ) => {
      const timings: number[] = [];
      for (let size = 5_000; size <= 320_000; size *= 2) {
        const value = build(size);
        const cpu = await bestCpuMs(() => run(value));
        expect(cpu, `${label} at ${size}: ${cpu} ms CPU`).toBeLessThan(100);
        timings.push(cpu);
      }
      expect(
        timings.at(-1)! / Math.max(timings[0]!, 0.01),
        `${label}: ${JSON.stringify(timings)}`,
      ).toBeLessThan(256);
    };
    const fill =
      (fragment: string, suffix = '') =>
      (n: number) =>
        fragment.repeat(Math.ceil(n / fragment.length)) + suffix;

    it.each([
      ['an opener with a bar, no closer', fill('{AR|')],
      ['bare openers', fill('{')],
      ['a long code with no bar', (n: number) => `{${'A'.repeat(n)}`],
      ['a long URI with no closer', (n: number) => `{AR|${'x'.repeat(n)}`],
      ['nested openers', fill('{{|}')],
      ['tokens', fill(`${tok('AR')} 1 `)],
      ['one long line ending in a break', fill('§1 x', '\ny')],
      ['breaks throughout', fill('  \r\n')],
    ])(
      'compacts a designator of %s in time linear in its length',
      (label, build) => expectLinearOver(label, build, compactProvision),
      CPU_TIMED_TEST_TIMEOUT_MS,
    );

    it.each([
      ['whitespace before a stray character', (n: number) => `${' '.repeat(n)}x`],
      ['a prefix, whitespace, then a stray character', (n: number) => `art${' '.repeat(n)}x`],
      ['digits', fill('1')],
      ['a number then whitespace and a stray character', (n: number) => `17${' '.repeat(n)}x`],
      [
        'a valid number padded with whitespace',
        (n: number) => `${' '.repeat(n)}17a${' '.repeat(n)}`,
      ],
      ['repeated prefixes', fill('Article ')],
      ['one long line ending in a break', fill('§1 x', '\ny')],
      ['breaks throughout', fill('  \r\n')],
    ])(
      'parses an article value of %s in time linear in its length',
      (label, build) =>
        expectLinearOver(label, build, (article) => {
          const parsed = eurlex_get_relations.input.safeParse({
            celex_number: '32016R0679',
            article,
          });
          if (parsed.success && parsed.data.article !== undefined)
            parseArticle(parsed.data.article);
        }),
      CPU_TIMED_TEST_TIMEOUT_MS,
    );
  });

  // --- #149: national_transposition narrowed to named member states ---

  describe('member_states on national_transposition (#149)', () => {
    const NIS2_WORK_URI = `${CELLAR}nis2-32022L2555`;
    /** One measure per state and index, `7{core}{state}_{n}`, newest first in state order. */
    const measures = (core: string, counts: Record<string, number>) =>
      Object.entries(counts).flatMap(([state, n]) =>
        Array.from({ length: n }, (_, i) => ({
          work: `${CELLAR}${core}-${state}-${i}`,
          celex: `7${core}${state}_${100000 + i}`,
        })),
      );
    // The NIS2 Directive's measures by state, as CELLAR counts them (no ESP, no IRL).
    const NIS2 = measures('2022L2555', { CZE: 6, DEU: 20, EST: 28, FRA: 15 });
    const LED = measures('2016L0680', { CZE: 3, GBR: 2, GRC: 2 });

    /**
     * CELLAR stand-in for the two directives: applies the REGEX the tool pushes into
     * the national_transposition query, then its LIMIT and OFFSET, to the measures of
     * the addressed work — so the pattern the tool builds decides which rows return,
     * the way CELLAR's right-unanchored REGEX does.
     */
    function cellar(extra: { cites?: Row[] } = {}) {
      return async (q: string): Promise<Row[]> => {
        if (typeof q !== 'string') return [];
        if (isResolutionQuery(q)) {
          const [celex] = requestedCelex(q);
          return resolveRowsFor(q, [
            makeResolveBinding(celex === '32016L0680' ? DIRECTIVE_680_WORK_URI : NIS2_WORK_URI),
          ]);
        }
        const led = q.includes(`<${DIRECTIVE_680_WORK_URI}>`);
        if (q.includes('SELECT ?sourceCelex WHERE')) {
          return [makeSourceCelexBinding(led ? '32016L0680' : '32022L2555')];
        }
        if (q.includes('cdm:work_cites_work')) return extra.cites ?? [];
        if (!q.includes('cdm:measure_national_implementing_implements_resource_legal')) return [];
        const pattern = /REGEX\(STR\(\?relatedCelex\), "([^"]+)"\)/.exec(q)?.[1] ?? '(?!)';
        const limit = Number(/LIMIT (\d+)/.exec(q)?.[1]);
        const offset = Number(/OFFSET (\d+)/.exec(q)?.[1]);
        return (led ? LED : NIS2)
          .filter((m) => new RegExp(pattern).test(m.celex))
          .slice(offset, offset + limit)
          .map((m) =>
            makeRelationBinding({
              relatedWork: m.work,
              direction: 'incoming',
              relatedCelex: m.celex,
            }),
          );
      };
    }

    const transpositionQuery = () =>
      mockQuery.mock.calls
        .map((c) => c[0] as string)
        .find((q) => q.includes('cdm:measure_national_implementing_implements_resource_legal'));

    const call = async (args: Record<string, unknown>) => {
      const result = await runToolContract(eurlex_get_relations, args);
      expect(result.isError).toBeFalsy();
      return { result, structured: eurlex_get_relations.output.parse(result.structuredContent) };
    };

    // Every fixture state fits one page of 100 measures.
    const NIS2_ONLY = {
      celex_number: '32022L2555',
      relation_types: ['national_transposition'],
      limit: 100,
    };

    it('returns only the named state’s measures, pushed into the pattern, on both surfaces', async () => {
      mockQuery.mockImplementation(cellar());

      const { result, structured } = await call({ ...NIS2_ONLY, member_states: ['DEU'] });

      expect(structured.relations).toHaveLength(20);
      expect(new Set(structured.relations.map((r) => r.related_member_state))).toEqual(
        new Set(['DEU']),
      );
      expect(structured).toMatchObject({ has_more: false, member_states: ['DEU'] });
      expect(structured.next_offset).toBeUndefined();
      expect(transpositionQuery()).toContain('REGEX(STR(?relatedCelex), "^72022L2555(DEU)")');

      const text = contentText(result);
      expect(text).toContain('**Member states:** DEU');
      expect(text.match(/— member state DEU/g)).toHaveLength(20);
      expect(text).not.toContain('member state FRA');
    });

    it('pages the filtered rows: has_more and next_offset count matching measures only', async () => {
      mockQuery.mockImplementation(cellar());

      const first = await call({ ...NIS2_ONLY, member_states: ['DEU'], limit: 10 });
      expect(first.structured).toMatchObject({ total: 10, has_more: true, next_offset: 10 });
      expect(contentText(first.result)).toContain('**Next offset:** 10');
      const second = await call({ ...NIS2_ONLY, member_states: ['DEU'], limit: 10, offset: 10 });
      expect(second.structured).toMatchObject({ total: 10, has_more: false });
      expect(second.structured.next_offset).toBeUndefined();

      const uris = [...first.structured.relations, ...second.structured.relations].map(
        (r) => r.related_work_uri,
      );
      expect(uris).toEqual(NIS2.filter((m) => m.celex.includes('DEU')).map((m) => m.work));

      // A later page cannot establish whether there are any matching measures.
      mockQuery.mockClear();
      const past = await call({ ...NIS2_ONLY, member_states: ['DEU'], limit: 10, offset: 20 });
      expect(past.structured).toMatchObject({ relations: [], has_more: false });
      expect(past.result.structuredContent).toHaveProperty(
        'notice',
        'No rows at offset 20. The results may end before this page or nothing may match. Retry with offset 0.',
      );
    });

    it('combines states, de-duplicates, and reads any case and the two-letter codes alike', async () => {
      mockQuery.mockImplementation(cellar());

      const both = await call({ ...NIS2_ONLY, member_states: ['DEU', 'FRA'] });
      expect(both.structured.relations).toHaveLength(35);
      expect(
        both.structured.relations.every((r) => ['DEU', 'FRA'].includes(r.related_member_state!)),
      ).toBe(true);
      expect(transpositionQuery()).toContain('"^72022L2555(DEU|FRA)"');

      const deu = (await call({ ...NIS2_ONLY, member_states: ['DEU'] })).structured.relations;
      for (const states of [['deu'], ['DE'], [' de '], ['DEU', 'de', 'De']]) {
        mockQuery.mockClear();
        const { structured } = await call({ ...NIS2_ONLY, member_states: states });
        expect(structured.relations).toEqual(deu);
        expect(structured.member_states).toEqual(['DEU']);
        expect(transpositionQuery()).toContain('"^72022L2555(DEU)"');
      }
    });

    it('maps every two-letter code to its three-letter segment, EL/GR and UK/GB included', async () => {
      mockQuery.mockImplementation(cellar());
      // Two-letter code → the three-letter segment, in alphabetical order of the former.
      const ALPHA2 = Object.entries({
        AT: 'AUT',
        BE: 'BEL',
        BG: 'BGR',
        CY: 'CYP',
        CZ: 'CZE',
        DE: 'DEU',
        DK: 'DNK',
        EE: 'EST',
        EL: 'GRC',
        ES: 'ESP',
        FI: 'FIN',
        FR: 'FRA',
        GB: 'GBR',
        GR: 'GRC',
        HR: 'HRV',
        HU: 'HUN',
        IE: 'IRL',
        IT: 'ITA',
        LT: 'LTU',
        LU: 'LUX',
        LV: 'LVA',
        MT: 'MLT',
        NL: 'NLD',
        PL: 'POL',
        PT: 'PRT',
        RO: 'ROU',
        SE: 'SWE',
        SI: 'SVN',
        SK: 'SVK',
        UK: 'GBR',
      });
      const ALPHA3 = [...new Set(ALPHA2.map(([, alpha3]) => alpha3))];
      expect(ALPHA3).toHaveLength(28);

      const { structured } = await call({
        ...NIS2_ONLY,
        member_states: ALPHA2.map(([alpha2]) => alpha2.toLowerCase()),
      });
      expect(structured.member_states).toEqual(ALPHA3);
      expect(transpositionQuery()).toContain(`"^72022L2555(${ALPHA3.join('|')})"`);
      // Every one of the 28 three-letter codes is accepted as itself.
      expect(
        eurlex_get_relations.input.safeParse({ ...NIS2_ONLY, member_states: ALPHA3 }).success,
      ).toBe(true);
    });

    it('selects ESP for ES, never the Estonian measures a raw two-letter pattern would match', async () => {
      mockQuery.mockImplementation(cellar());

      const { result, structured } = await call({ ...NIS2_ONLY, member_states: ['ES'] });

      expect(structured.relations).toEqual([]);
      expect(structured.member_states).toEqual(['ESP']);
      const sparql = transpositionQuery()!;
      expect(sparql).toContain('"^72022L2555(ESP)"');
      expect(sparql).not.toContain('(ES)');
      expect(contentText(result)).not.toContain('member state EST');
    });

    it.each([
      [['EL'], 'GRC'],
      [['GR'], 'GRC'],
      [['UK'], 'GBR'],
      [['GB'], 'GBR'],
    ])('reads %j as %s on 32016L0680', async (states, segment) => {
      mockQuery.mockImplementation(cellar());

      const { structured } = await call({
        celex_number: '32016L0680',
        relation_types: ['national_transposition'],
        member_states: states,
      });

      expect(structured.relations.map((r) => r.related_celex_number)).toEqual(
        LED.filter((m) => m.celex.includes(segment)).map((m) => m.celex),
      );
      expect(structured.relations).toHaveLength(2);
      expect(structured.member_states).toEqual([segment]);
    });

    it.each([['XYZ'], ['NOR'], ['Germany'], ['DEU,FRA'], [''], ['D'], ['DEUT']])(
      'rejects %j at the schema, naming the accepted codes',
      (value) => {
        const parsed = eurlex_get_relations.input.safeParse({
          ...NIS2_ONLY,
          member_states: [value],
        });
        expect(parsed.success).toBe(false);
        const message = parsed.error?.issues.map((i) => i.message).join('\n') ?? '';
        expect(message).toContain('DEU');
        expect(message).toContain('GBR');
        expect(message).toContain('EL');
      },
    );

    it('fails with member_states_not_applicable when relation_types omits national_transposition', async () => {
      mockQuery.mockImplementation(cellar());
      const recovery = eurlex_get_relations.errors?.find(
        (e) => e.reason === 'member_states_not_applicable',
      )?.recovery;

      const result = await runToolContract(eurlex_get_relations, {
        celex_number: '32022L2555',
        relation_types: ['cites'],
        member_states: ['DEU'],
      });

      expect(result.isError).toBe(true);
      expect((result.structuredContent as { error?: unknown }).error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'member_states_not_applicable', recovery: { hint: recovery } },
      });
      expect(recovery).toContain('national_transposition');
      expect(contentText(result)).toContain(recovery ?? '<missing>');
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('treats an empty list as absent', async () => {
      mockQuery.mockImplementation(cellar());

      const { structured } = await call({ ...NIS2_ONLY, member_states: [] });
      expect(structured.relations).toHaveLength(NIS2.length);
      expect(structured).not.toHaveProperty('member_states');
      expect(transpositionQuery()).toContain('"^72022L2555[A-Z]{3}"');

      // An empty filter never trips the relation_types rule.
      const cites = await runToolContract(eurlex_get_relations, {
        celex_number: '32022L2555',
        relation_types: ['cites'],
        member_states: [],
      });
      expect(cites.isError).toBeFalsy();
    });

    it('names the codes in the notice of a first page with no matching measures', async () => {
      mockQuery.mockImplementation(cellar());

      const { result, structured } = await call({ ...NIS2_ONLY, member_states: ['IRL'] });

      expect(structured).toMatchObject({
        relations: [],
        has_more: false,
        member_states: ['IRL'],
        empty_relation_types: ['national_transposition'],
      });
      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      expect(notice).toContain('IRL');
      expect(notice).toContain('32022L2555');
      expect(notice).toContain('member_states');
      expect(notice).not.toContain('Try other relation_types');
      expect(contentText(result)).toContain(`> ${notice}`);
    });

    it('leaves every other type untouched when relation_types is omitted, and composes its notice with the next offset', async () => {
      const cites = Array.from({ length: 101 }, (_, i) =>
        makeRelationBinding({
          relatedWork: `${CELLAR}citing-${i}`,
          direction: 'incoming',
          relatedCelex: `52026PC${String(i).padStart(4, '0')}`,
        }),
      );
      mockQuery.mockImplementation(cellar({ cites }));
      const without = await call({ celex_number: '32022L2555', limit: 100 });
      const withoutQueries = mockQuery.mock.calls.map((c) => c[0] as string);

      mockQuery.mockClear();
      const filtered = await call({
        celex_number: '32022L2555',
        member_states: ['IRL'],
        limit: 100,
      });
      const filteredQueries = mockQuery.mock.calls.map((c) => c[0] as string);

      const others = (r: { relation_type: string }) => r.relation_type !== 'national_transposition';
      expect(filtered.structured.relations.filter(others)).toEqual(
        without.structured.relations.filter(others),
      );
      expect(filtered.structured.relations.filter((r) => !others(r))).toEqual([]);
      expect(without.structured.relations.filter((r) => !others(r))).toHaveLength(NIS2.length);
      const nonTransposition = (qs: string[]) =>
        qs.filter(
          (q) => !q.includes('cdm:measure_national_implementing_implements_resource_legal'),
        );
      expect(nonTransposition(filteredQueries)).toEqual(nonTransposition(withoutQueries));
      expect(filtered.structured.requested_relation_types).toEqual([...RELATION_TYPES]);

      expect(filtered.structured).toMatchObject({ has_more: true, next_offset: 100 });
      const notice = (filtered.result.structuredContent as { notice?: string }).notice ?? '';
      expect(notice).toContain('IRL');
      expect(notice).toContain('offset=100');
      expect(contentText(filtered.result)).toContain(`> ${notice}`);
    });

    it('returns identical rows for celex_number and work_uri', async () => {
      mockQuery.mockImplementation(cellar());

      const byCelex = await call({ ...NIS2_ONLY, member_states: ['DEU', 'FRA'] });
      const byWorkUri = await call({
        work_uri: NIS2_WORK_URI,
        relation_types: ['national_transposition'],
        member_states: ['DEU', 'FRA'],
        limit: 100,
      });

      expect(byWorkUri.structured.relations).toHaveLength(35);
      expect(byWorkUri.structured.relations).toEqual(byCelex.structured.relations);
      expect(byWorkUri.structured.member_states).toEqual(['DEU', 'FRA']);
    });

    it(
      're-checks a long upstream CELEX in time linear in its length',
      async () => {
        const input = eurlex_get_relations.input.parse({
          ...NIS2_ONLY,
          member_states: ['DEU', 'FRA'],
        });
        const ctx = createMockContext({ errors: eurlex_get_relations.errors });
        /**
         * A traversal whose upstream rows carry `n`-character CELEX values: one that
         * matches the pattern, beside one that repeats the act core's opener with no
         * member-state code to close it.
         */
        const traversal = (n: number) => {
          const cellar = routeQuery({
            resolve: [makeResolveBinding(NIS2_WORK_URI)],
            nationalTransposition: [
              makeRelationBinding({
                relatedWork: `${CELLAR}long-match`,
                direction: 'incoming',
                relatedCelex: `72022L2555DEU_${'1'.repeat(n)}`,
              }),
              makeRelationBinding({
                relatedWork: `${CELLAR}long-miss`,
                direction: 'incoming',
                relatedCelex: `72022L2555${'7'.repeat(n)}`,
              }),
            ],
          });
          return () => {
            mockQuery.mockImplementation(cellar);
            return eurlex_get_relations.handler(input, ctx);
          };
        };

        const result = await traversal(80_000)();
        expect(result.relations.map((r) => r.related_work_uri)).toEqual([`${CELLAR}long-match`]);
        // CPU time: the 80k/5k ratio under 64, and the 80k traversal under 100 ms.
        await expectLinearScaling(traversal, 100);
      },
      CPU_TIMED_TEST_TIMEOUT_MS,
    );
  });

  // --- #182: national transposition counted per member state ---

  describe('transposition_summary (#182)', () => {
    const MEASURE_PREDICATE = 'cdm:measure_national_implementing_implements_resource_legal';
    const NT = ['national_transposition'];
    /** Every code a sector-7 CELEX carries: the 27 member states and the United Kingdom. */
    const ALL_28 = [
      'AUT',
      'BEL',
      'BGR',
      'CYP',
      'CZE',
      'DEU',
      'DNK',
      'ESP',
      'EST',
      'FIN',
      'FRA',
      'GBR',
      'GRC',
      'HRV',
      'HUN',
      'IRL',
      'ITA',
      'LTU',
      'LUX',
      'LVA',
      'MLT',
      'NLD',
      'POL',
      'PRT',
      'ROU',
      'SVK',
      'SVN',
      'SWE',
    ];
    const CURRENT_27 = ALL_28.filter((code) => code !== 'GBR');

    interface Measure {
      celex: string;
      date?: string;
      work: string;
    }
    /**
     * One act and its measures, `counts[state]` of them, each state's newest first:
     * the state at position `s` dated `{2000+s}-02-28` and a day earlier per measure,
     * unless `dated` names its one date (`undefined` for none).
     */
    const act = (
      core: string,
      counts: Record<string, number>,
      dated: Record<string, string | undefined> = {},
    ) => ({
      work: `${CELLAR}act-${core}`,
      measures: Object.entries(counts).flatMap(([state, n], s): Measure[] =>
        Array.from({ length: n }, (_, i) => {
          const date =
            state in dated ? dated[state] : `${2000 + s}-02-${String(28 - i).padStart(2, '0')}`;
          return {
            work: `${CELLAR}${core}-${state}-${i}`,
            celex: `7${core}${state}_${100000 + i}`,
            ...(date ? { date } : {}),
          };
        }),
      ),
    });
    const per = (codes: string[], n: (code: string) => number) =>
      Object.fromEntries(codes.map((code) => [code, n(code)]));

    // NIS2: 25 member states, none for ESP or IRL; DEU has 20 measures.
    const NIS2 = act(
      '2022L2555',
      per(
        ALL_28.filter((code) => !['ESP', 'GBR', 'IRL'].includes(code)),
        (code) =>
          new Map([
            ['CZE', 27],
            ['DEU', 20],
            ['HUN', 4],
          ]).get(code) ?? 2,
      ),
    );
    // Directive 95/46/EC: 26 codes, the United Kingdom's among them, none for ITA or
    // MLT; BEL's one measure carries CELLAR's undated placeholder.
    const DPD = act(
      '1995L0046',
      per(
        ALL_28.filter((code) => !['ITA', 'MLT'].includes(code)),
        (code) => (code === 'BEL' ? 1 : 2),
      ),
      { BEL: '1001-01-01' },
    );
    // The Habitats Directive: one measure for every code.
    const HABITATS = act(
      '1992L0043',
      per(ALL_28, () => 1),
    );
    // The European Arrest Warrant framework decision; FRA's measures carry no date.
    const EAW = act('2002F0584', { DEU: 3, FRA: 2 }, { FRA: undefined });
    // Directive (EU) 2016/680, newest first as CELLAR sorts its measures: AUT's mix a
    // real date with the undated placeholder, BEL's carry the placeholder alone.
    const POLICE: ReturnType<typeof act> = {
      work: `${CELLAR}act-2016L0680`,
      measures: [
        ['AUT', '2018-05-06'],
        ['AUT', '1001-01-01'],
        ['BEL', '1001-01-01'],
        ['BEL', '1001-01-01'],
      ].map(([state, date], i) => ({
        work: `${CELLAR}2016L0680-${state}-${i}`,
        celex: `72016L0680${state}_${100000 + i}`,
        date: date as string,
      })),
    };
    const ACTS: Record<string, ReturnType<typeof act>> = {
      '32022L2555': NIS2,
      '31995L0046': DPD,
      '31992L0043': HABITATS,
      '32002F0584': EAW,
      '32016L0680': POLICE,
      // The GDPR: no national measures at all.
      '32016R0679': act('2016R0679', {}),
    };

    /**
     * CELLAR over these acts. A page query gets the measures its pushed REGEX
     * matches, then its LIMIT and OFFSET; a count query gets the measures its REGEX
     * matches grouped on the three letters after the act core its STRAFTER names,
     * each group keyed by the IRI prefix its CONCAT names, in reverse code order — so
     * the query the tool builds decides every count, and the tool decides the order.
     * `onCount` replaces the count query's answer.
     */
    function cellar(onCount?: () => Row[]) {
      return async (q: string): Promise<Row[]> => {
        if (typeof q !== 'string') return [];
        if (isResolutionQuery(q)) {
          const [celex = ''] = requestedCelex(q);
          const target = ACTS[celex];
          return target ? resolveRowsFor(q, [makeResolveBinding(target.work)]) : [];
        }
        const [celex = '', target] =
          Object.entries(ACTS).find(([, candidate]) => q.includes(`<${candidate.work}>`)) ?? [];
        if (!target) return [];
        if (q.includes('SELECT ?sourceCelex WHERE')) return [makeSourceCelexBinding(celex)];
        if (!q.includes(MEASURE_PREDICATE)) return [];
        const pattern = new RegExp(/REGEX\(STR\(\?\w+\), "([^"]+)"\)/.exec(q)?.[1] ?? '(?!)');
        const matching = target.measures.filter((m) => pattern.test(m.celex));
        if (isSummaryQuery(q)) {
          if (onCount) return onCount();
          const core = /STRAFTER\(STR\(\?celex\), "([^"]+)"\)/.exec(q)?.[1] ?? '';
          const prefix = /CONCAT\("([^"]+)"/.exec(q)?.[1] ?? '';
          const groups = new Map<string, Measure[]>();
          for (const m of matching) {
            const code = m.celex.slice(core.length, core.length + 3);
            groups.set(code, [...(groups.get(code) ?? []), m]);
          }
          return [...groups].reverse().map(([code, members]) => {
            const latest = members
              .flatMap((m) => m.date ?? [])
              .sort()
              .at(-1);
            return {
              memberState: { type: 'uri', value: `${prefix}${code}` },
              measures: { type: 'literal', value: String(members.length) },
              ...(latest ? { latestDate: { type: 'literal', value: latest } } : {}),
            };
          });
        }
        const [clause] = pagingClauses(q);
        const start = clause?.offset ?? 0;
        return matching.slice(start, start + (clause?.limit ?? 0)).map((m) =>
          datedRow({
            relatedWork: m.work,
            direction: 'incoming',
            relatedCelex: m.celex,
            ...(m.date ? { date: m.date } : {}),
          }),
        );
      };
    }

    const countQueries = () =>
      mockQuery.mock.calls.map((c) => c[0] as string).filter(isSummaryQuery);
    const call = async (args: Record<string, unknown>) => {
      const result = await runToolContract(eurlex_get_relations, args);
      expect(result.isError).toBeFalsy();
      return { result, structured: eurlex_get_relations.output.parse(result.structuredContent) };
    };
    const WITHOUT_LABEL =
      '**Member states without measures** (none recorded in CELLAR, which is not proof of non-transposition; the default 27 are listed whatever date each joined):';

    it('counts every measure per member state and names the states with none, on both surfaces', async () => {
      mockQuery.mockImplementation(cellar());

      const { result, structured } = await call({ celex_number: '32022L2555', relation_types: NT });

      const summary = structured.transposition_summary;
      expect(summary?.by_member_state.map((e) => e.member_state)).toEqual(
        ALL_28.filter((code) => !['ESP', 'GBR', 'IRL'].includes(code)),
      );
      expect(summary?.by_member_state.reduce((sum, e) => sum + e.measures, 0)).toBe(
        NIS2.measures.length,
      );
      // One entry per state, however its measures' CELEX numbers run.
      expect(summary?.by_member_state.filter((e) => e.member_state === 'CZE')).toEqual([
        { member_state: 'CZE', measures: 27, latest_date: '2004-02-28' },
      ]);
      expect(summary?.by_member_state.filter((e) => e.member_state === 'HUN')).toEqual([
        { member_state: 'HUN', measures: 4, latest_date: '2012-02-28' },
      ]);
      expect(summary?.member_states_without_measures).toEqual(['ESP', 'IRL']);
      // The page keeps its own limit, and its total leaves the count out.
      expect(structured).toMatchObject({ total: 10, has_more: true, next_offset: 10 });

      const text = contentText(result);
      expect(text).toContain(
        '### National transposition by member state\n- AUT: 2 measures, latest 2000-02-28\n',
      );
      expect(text).toContain('- CZE: 27 measures, latest 2004-02-28\n');
      expect(text.match(/^- [A-Z]{3}: \d+ measures?/gm)).toHaveLength(25);
      expect(text).toContain(`\n\n${WITHOUT_LABEL} ESP, IRL\n`);
      expect(text.indexOf('### National transposition by member state')).toBeLessThan(
        text.indexOf('### national_transposition (incoming)'),
      );
    });

    it('counts what member_states pages through: each entry’s measures and latest date match its rows', async () => {
      mockQuery.mockImplementation(cellar());
      const { structured: all } = await call({ celex_number: '32022L2555', relation_types: NT });
      expect(all.transposition_summary?.by_member_state).toContainEqual({
        member_state: 'DEU',
        measures: 20,
        latest_date: '2005-02-28',
      });

      for (const code of ['DEU', 'CZE', 'AUT']) {
        const entry = all.transposition_summary?.by_member_state.find(
          (e) => e.member_state === code,
        );
        const { structured } = await call({
          celex_number: '32022L2555',
          relation_types: NT,
          member_states: [code],
          limit: 100,
        });
        expect(structured.relations).toHaveLength(entry?.measures ?? -1);
        expect(structured.relations[0]?.related_date).toBe(entry?.latest_date);
        expect(structured.transposition_summary).toEqual({
          by_member_state: [entry],
          member_states_without_measures: [],
        });
      }
    });

    it.each([
      [['FRA'], '(FRA)', ['FRA'], []],
      [['de', 'IE', 'ESP', 'UK'], '(DEU|IRL|ESP|GBR)', ['DEU'], ['ESP', 'GBR', 'IRL']],
    ])('scopes the count to member_states %j', async (states, alternation, listed, without) => {
      mockQuery.mockImplementation(cellar());

      const { structured } = await call({
        celex_number: '32022L2555',
        relation_types: NT,
        member_states: states,
      });

      expect(structured.transposition_summary?.by_member_state.map((e) => e.member_state)).toEqual(
        listed,
      );
      expect(structured.transposition_summary?.member_states_without_measures).toEqual(without);
      expect(countQueries()[0]).toContain(`REGEX(STR(?celex), "^72022L2555${alternation}")`);
    });

    it.each([
      [
        '32022L2555',
        ['IE', 'AT'],
        ['IRL'],
        '**Member states without measures** among IRL, AUT (none recorded in CELLAR, which is not proof of non-transposition): IRL',
      ],
      [
        '31995L0046',
        ['GBR', 'HRV', 'DEU'],
        [],
        '**Member states without measures** among GBR, HRV, DEU (none recorded in CELLAR, which is not proof of non-transposition): none',
      ],
    ])(
      'names the member_states filter as the without-measures scope in content[] on %s %j (#189)',
      async (celex, states, without, line) => {
        mockQuery.mockImplementation(cellar());

        const { result, structured } = await call({
          celex_number: celex,
          relation_types: NT,
          member_states: states,
          limit: 1,
        });

        expect(structured.transposition_summary?.member_states_without_measures).toEqual(without);
        const text = contentText(result);
        const rendered = text.split('\n').find((l) => l.startsWith('**Member states without'));
        expect(rendered).toBe(line);
        expect(rendered).not.toContain('27');
        expect(text).not.toContain(WITHOUT_LABEL);
      },
    );

    it('gives the accession caveat for the states in scope, not for the 27 alone (#189)', () => {
      const description =
        eurlex_get_relations.output.shape.transposition_summary.unwrap().shape
          .member_states_without_measures.description;
      expect(description).toContain('else the 27 current member states');
      expect(description).toContain('the states in scope are listed whatever date each joined');
      expect(description).not.toContain('the 27 are listed');
    });

    it('sends neither the page query nor the count without sector 7 in related_sectors (#191)', async () => {
      mockQuery.mockImplementation(cellar());

      const { result, structured } = await call({
        celex_number: '32022L2555',
        relation_types: NT,
        related_sectors: ['3'],
      });

      expect(structured).toMatchObject({
        relations: [],
        has_more: false,
        related_sectors: ['3'],
        empty_relation_types: ['national_transposition'],
      });
      expect(structured).not.toHaveProperty('transposition_summary');
      // The CELEX resolution alone: no page query, no count.
      expect(
        mockQuery.mock.calls.map((c) => c[0] as string).filter((q) => !isResolutionQuery(q)),
      ).toEqual([]);
      expect(contentText(result)).not.toContain('National transposition by member state');
    });

    it('returns the same rows and count, from the same queries, with 7 among related_sectors (#191)', async () => {
      mockQuery.mockImplementation(cellar());
      const sent = () => mockQuery.mock.calls.map((c) => c[0] as string);

      const without = await call({ celex_number: '32022L2555', relation_types: NT, limit: 100 });
      const withoutQueries = sent();
      mockQuery.mockClear();
      const filtered = await call({
        celex_number: '32022L2555',
        relation_types: NT,
        limit: 100,
        related_sectors: ['3', '7'],
      });

      expect(sent()).toEqual(withoutQueries);
      expect(filtered.structured.relations).toEqual(without.structured.relations);
      expect(filtered.structured.relations).toHaveLength(NIS2.measures.length);
      expect(filtered.structured.transposition_summary).toEqual(
        without.structured.transposition_summary,
      );
      expect(filtered.structured.transposition_summary?.member_states_without_measures).toEqual([
        'ESP',
        'IRL',
      ]);
      expect(filtered.structured.related_sectors).toEqual(['3', '7']);
    });

    it('lists the United Kingdom where it has measures and never as missing, singular counts included', async () => {
      mockQuery.mockImplementation(cellar());

      const dpd = await call({ celex_number: '31995L0046', relation_types: NT });
      const dpdSummary = dpd.structured.transposition_summary;
      expect(dpdSummary?.by_member_state).toHaveLength(26);
      expect(dpdSummary?.by_member_state.map((e) => e.member_state)).toContain('GBR');
      expect(dpdSummary?.member_states_without_measures).toEqual(['ITA', 'MLT']);
      // BEL's one measure carries CELLAR's undated placeholder: it counts, with no latest date (#184).
      expect(dpdSummary?.by_member_state).toContainEqual({ member_state: 'BEL', measures: 1 });
      expect(contentText(dpd.result)).toContain('- BEL: 1 measure\n');
      expect(contentText(dpd.result)).not.toContain('1001-01-01');

      const habitats = await call({ celex_number: '31992L0043', relation_types: NT });
      expect(
        habitats.structured.transposition_summary?.by_member_state.map((e) => e.member_state),
      ).toEqual(ALL_28);
      expect(habitats.structured.transposition_summary?.member_states_without_measures).toEqual([]);
      expect(contentText(habitats.result)).toContain(`${WITHOUT_LABEL} none\n`);
    });

    it('counts a framework decision’s measures too, with no latest date for a state whose measures carry none', async () => {
      mockQuery.mockImplementation(cellar());

      const { result, structured } = await call({ celex_number: '32002F0584', relation_types: NT });

      expect(structured.transposition_summary).toEqual({
        by_member_state: [
          { member_state: 'DEU', measures: 3, latest_date: '2000-02-28' },
          { member_state: 'FRA', measures: 2 },
        ],
        member_states_without_measures: CURRENT_27.filter((code) => !['DEU', 'FRA'].includes(code)),
      });
      const text = contentText(result);
      expect(text).toContain('- DEU: 3 measures, latest 2000-02-28\n');
      expect(text).toContain('- FRA: 2 measures\n');
    });

    it('takes latest_date from real dates alone, beside a placeholder or omitted with only placeholders, as rows read them (#184)', async () => {
      mockQuery.mockImplementation(cellar());

      const { result, structured } = await call({ celex_number: '32016L0680', relation_types: NT });

      expect(structured.transposition_summary?.by_member_state).toEqual([
        { member_state: 'AUT', measures: 2, latest_date: '2018-05-06' },
        { member_state: 'BEL', measures: 2 },
      ]);
      const text = contentText(result);
      expect(text).toContain('- AUT: 2 measures, latest 2018-05-06\n');
      expect(text).toContain('- BEL: 2 measures\n');
      expect(text).not.toContain('1001-01-01');

      // Each entry's latest_date is the related_date of its first row under member_states.
      const aut = await call({
        celex_number: '32016L0680',
        relation_types: NT,
        member_states: ['AUT'],
      });
      expect(aut.structured.relations.map((r) => r.related_date)).toEqual([
        '2018-05-06',
        undefined,
      ]);
      const bel = await call({
        celex_number: '32016L0680',
        relation_types: NT,
        member_states: ['BEL'],
      });
      expect(bel.structured.relations.map((r) => r.related_date)).toEqual([undefined, undefined]);
      expect(bel.structured.transposition_summary?.by_member_state).toEqual([
        { member_state: 'BEL', measures: 2 },
      ]);
    });

    it('returns no count when no member state in scope has a measure, keeping the notice that names the filter', async () => {
      mockQuery.mockImplementation(cellar());

      const { result, structured } = await call({
        celex_number: '32022L2555',
        relation_types: NT,
        member_states: ['IRL'],
      });

      expect(countQueries()).toHaveLength(1);
      expect(structured).not.toHaveProperty('transposition_summary');
      expect((result.structuredContent as { notice?: string }).notice).toContain(
        'No national_transposition measures of IRL were found for 32022L2555.',
      );
      expect(contentText(result)).not.toContain('National transposition by member state');
    });

    it('returns no count for an act with no measures, whether relation_types is omitted or names national_transposition', async () => {
      mockQuery.mockImplementation(cellar());

      for (const args of [
        { celex_number: '32016R0679' },
        { celex_number: '32016R0679', relation_types: NT },
      ]) {
        mockQuery.mockClear();
        const { structured } = await call(args);
        expect(countQueries()).toHaveLength(1);
        expect(structured).not.toHaveProperty('transposition_summary');
      }
    });

    it.each([
      ['a later page', { celex_number: '32022L2555', relation_types: NT, offset: 10 }],
      [
        'relation_types without national_transposition',
        { celex_number: '32022L2555', relation_types: ['cites'] },
      ],
    ])('sends no count query and returns no count on %s', async (_, args) => {
      mockQuery.mockImplementation(cellar());

      const { structured } = await call(args);

      expect(countQueries()).toEqual([]);
      expect(structured).not.toHaveProperty('transposition_summary');
    });

    it('sends no count query for a work_uri whose work carries several CELEX numbers', async () => {
      mockQuery.mockImplementation(
        routeQuery({
          sourceCelex: [
            makeSourceCelexBinding('72016L0680DEU_100000'),
            makeSourceCelexBinding('72022L2555DEU_100000'),
          ],
        }),
      );

      const { structured } = await call({ work_uri: `${CELLAR}measure`, relation_types: NT });

      expect(countQueries()).toEqual([]);
      expect(structured).not.toHaveProperty('transposition_summary');
      expect(structured).not.toHaveProperty('celex_number');
    });

    it('keys each group on an IRI, never a computed string, and sends the count beside the page query', async () => {
      const route = cellar();
      let pagesInFlight = 0;
      let pagesInFlightAtCount: number | undefined;
      mockQuery.mockImplementation(async (q: string) => {
        if (isSummaryQuery(q)) pagesInFlightAtCount = pagesInFlight;
        if (!q.includes(MEASURE_PREDICATE) || isSummaryQuery(q)) return route(q);
        pagesInFlight++;
        await new Promise((resolve) => setImmediate(resolve));
        pagesInFlight--;
        return route(q);
      });

      await call({ celex_number: '32022L2555', relation_types: NT });

      // Sent while the page query was still open, not after it settled.
      expect(pagesInFlightAtCount).toBe(1);
      const [count = ''] = countQueries();
      expect(count).toContain(`?measure ${MEASURE_PREDICATE} <${NIS2.work}> .`);
      expect(count).toContain('FILTER(REGEX(STR(?celex), "^72022L2555[A-Z]{3}"))');
      expect(count).toContain(
        'BIND(IRI(CONCAT("urn:member-state:", SUBSTR(STRAFTER(STR(?celex), "72022L2555"), 1, 3))) AS ?memberState)',
      );
      expect(count).toContain(
        'SELECT ?memberState (COUNT(DISTINCT ?measure) AS ?measures) (MAX(STR(?date)) AS ?latestDate)',
      );
      expect(count).toMatch(/GROUP BY \?memberState$/);
      expect(count).not.toMatch(/LIMIT|OFFSET/);
    });

    it('serves the page without the count, and says so, when CELLAR fails the count query', async () => {
      mockQuery.mockImplementation(
        cellar(() => {
          throw serviceUnavailable('CELLAR SPARQL query timed out on Virtuoso', {
            reason: 'sparql_timeout',
            retryable: false,
          });
        }),
      );

      const { result, structured } = await call({ celex_number: '32022L2555', relation_types: NT });

      expect(structured).not.toHaveProperty('transposition_summary');
      expect(structured.relations).toHaveLength(10);
      const notice = (result.structuredContent as { notice?: string }).notice;
      expect(notice).toBe(
        'CELLAR did not return the per-member-state count of national_transposition measures, so this page carries no transposition_summary. Call again to retry. At least one relation type or direction has more related works; call again with offset=10.',
      );
      expect(contentText(result)).toContain(`> ${notice}`);
    });

    it('ends the call on cancellation during the count, and on a failure that is not CELLAR’s', async () => {
      const controller = new AbortController();
      mockQuery.mockImplementation(
        cellar(() => {
          controller.abort();
          throw serviceUnavailable('CELLAR SPARQL request aborted', { reason: 'sparql_timeout' });
        }),
      );
      const input = eurlex_get_relations.input.parse({
        celex_number: '32022L2555',
        relation_types: NT,
      });
      await expect(
        eurlex_get_relations.handler(
          input,
          createMockContext({ errors: eurlex_get_relations.errors, signal: controller.signal }),
        ),
      ).rejects.toThrow('aborted');

      mockQuery.mockImplementation(
        cellar(() => {
          throw new McpError(JsonRpcErrorCode.RequestCancelled, 'cancelled');
        }),
      );
      await expect(
        eurlex_get_relations.handler(
          input,
          createMockContext({ errors: eurlex_get_relations.errors }),
        ),
      ).rejects.toThrow('cancelled');

      mockQuery.mockImplementation(
        cellar(() => {
          throw new TypeError('bindings is not iterable');
        }),
      );
      await expect(
        eurlex_get_relations.handler(
          input,
          createMockContext({ errors: eurlex_get_relations.errors }),
        ),
      ).rejects.toThrow(TypeError);
    });
  });

  // --- #191: related works narrowed to CELEX sectors ---

  describe('related_sectors (#191)', () => {
    /** The title join every relation query closes with, after its paged subqueries. */
    const TITLE_JOIN = `
  OPTIONAL {
    ?relatedExpr cdm:expression_belongs_to_work ?relatedWork .
    ?relatedExpr cdm:expression_uses_language <http://publications.europa.eu/resource/authority/language/ENG> .
    ?relatedExpr cdm:expression_title ?relatedTitle .
  }
} GROUP BY ?relatedWork ?relatedCelexSample ?direction ?relatedDateMax ORDER BY ?direction DESC(?relatedDateMax) ?relatedWork`;
    const SELECT_PAGE =
      'SELECT ?relatedWork ?relatedCelexSample ?direction ?relatedDateMax (MAX(STR(?relatedTitle)) AS ?relatedTitleMax) WHERE {';
    const SELECT_ARM =
      '{ SELECT ?relatedWork (SAMPLE(?relatedCelex) AS ?relatedCelexSample) ?direction (MAX(STR(?relatedDate)) AS ?relatedDateMax) WHERE {';
    const PAGING =
      '} GROUP BY ?relatedWork ?direction ORDER BY DESC(?relatedDateMax) ?relatedWork LIMIT 11 OFFSET 0 }';
    /** Every arm's exclusion of a related work that is a copy of another's CELEX (#209). */
    const COPY_EXCLUSION =
      'FILTER NOT EXISTS { ?relatedWork cdm:resource_legal_id_celex ?ownCelex . ?aliasRival cdm:resource_legal_id_celex ?ownCelex . ?aliasRival <http://www.w3.org/2002/07/owl#sameAs> ?rivalAlias . FILTER(?aliasRival != ?relatedWork && ?rivalAlias = IRI(CONCAT("http://publications.europa.eu/resource/celex/", ENCODE_FOR_URI(STR(?ownCelex))))) }';

    it('sends every relation query unchanged without related_sectors', async () => {
      mockQuery.mockImplementation(routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)] }));

      await runToolContract(eurlex_get_relations, {
        celex_number: '32016R0679',
        relation_types: ['cites', 'consolidated_version', 'national_transposition'],
      });

      const queryOn = (predicate: string) =>
        pageQueries()
          .map(relationPage)
          .find((q) => q.includes(predicate));
      expect(queryOn('cdm:work_cites_work')).toBe(`${SELECT_PAGE}
  ${SELECT_ARM}
    <${GDPR_WORK_URI}> cdm:work_cites_work ?relatedWork .
    OPTIONAL { ?relatedWork cdm:resource_legal_id_celex ?relatedCelex . }
    ${COPY_EXCLUSION}
    OPTIONAL { ?relatedWork cdm:work_date_document ?relatedDate . }
    BIND("outgoing" AS ?direction)
  ${PAGING} UNION ${SELECT_ARM}
    { ?relatedWork cdm:work_cites_work <${GDPR_WORK_URI}> . } UNION { ?relatedWork cdm:case-law_national_based_on_resource_legal <${GDPR_WORK_URI}> . <${GDPR_WORK_URI}> cdm:resource_legal_id_celex ?basisId . } UNION { ?relatedWork cdm:case-law_national_act_reference_european ?ref . <${GDPR_WORK_URI}> cdm:resource_legal_id_celex ?refId . FILTER(STRBEFORE(CONCAT(STR(?ref), "-"), "-")=STR(?refId)) }
    OPTIONAL { ?relatedWork cdm:resource_legal_id_celex ?relatedCelex . }
    ${COPY_EXCLUSION}
    OPTIONAL { ?relatedWork cdm:work_date_document ?relatedDate . }
    BIND("incoming" AS ?direction)
  ${PAGING}${TITLE_JOIN}`);
      expect(queryOn('cdm:act_consolidated_based_on_resource_legal')).toBe(`${SELECT_PAGE}
  ${SELECT_ARM}
    ?relatedWork cdm:act_consolidated_based_on_resource_legal <${GDPR_WORK_URI}> .
    {
      ?relatedWork cdm:resource_legal_id_celex ?ownCelex .
      BIND(STR(?ownCelex) AS ?relatedCelex)
    }
    UNION
    {
      ?relatedWork <http://www.w3.org/2002/07/owl#sameAs> ?celexAlias .
      FILTER(STRSTARTS(STR(?celexAlias), "http://publications.europa.eu/resource/celex/"))
      BIND(STRAFTER(STR(?celexAlias), "http://publications.europa.eu/resource/celex/") AS ?relatedCelex)
    }
    OPTIONAL { ?relatedWork cdm:work_date_document ?docDate . }
    OPTIONAL { ?relatedWork cdm:act_consolidated_date ?consDate . }
    BIND(COALESCE(STR(?docDate), STR(?consDate)) AS ?relatedDate)
    BIND("incoming" AS ?direction)
  ${PAGING}${TITLE_JOIN}`);
      expect(
        queryOn('cdm:measure_national_implementing_implements_resource_legal'),
      ).toBe(`SELECT ?relatedWork ?relatedCelexSample ?direction ?relatedDateMax (MAX(STR(?relatedTitle)) AS ?relatedTitleMax) (MIN(STR(?publicationDate)) AS ?publicationDateMin) (MIN(STR(?notificationDate)) AS ?notificationDateMin) WHERE {
  ${SELECT_ARM}
    ?relatedWork cdm:measure_national_implementing_implements_resource_legal <${GDPR_WORK_URI}> .
    ?relatedWork cdm:resource_legal_id_celex ?relatedCelex .
    FILTER(REGEX(STR(?relatedCelex), "^72016R0679[A-Z]{3}"))
    ${COPY_EXCLUSION}
    OPTIONAL { ?relatedWork cdm:work_date_document ?relatedDate . }
    BIND("incoming" AS ?direction)
  ${PAGING}
  OPTIONAL {
    ?relatedExpr cdm:expression_belongs_to_work ?relatedWork .
    ?relatedExpr cdm:expression_uses_language <http://publications.europa.eu/resource/authority/language/ENG> .
    ?relatedExpr cdm:expression_title ?relatedTitle .
  }
  OPTIONAL {
    ?relatedWork cdm:measure_national_implementing_date_official_journal ?publicationDate .
    FILTER(STR(?publicationDate) NOT IN ("1001-01-01", "1002-02-02"))
  }
  OPTIONAL {
    ?relatedWork cdm:measure_national_implementing_date_notification ?notificationDate .
    FILTER(STR(?notificationDate) NOT IN ("1001-01-01", "1002-02-02"))
  }
} GROUP BY ?relatedWork ?relatedCelexSample ?direction ?relatedDateMax ORDER BY ?direction DESC(?relatedDateMax) ?relatedWork`);
    });

    interface Related {
      celex?: string;
      date: string;
      work: string;
    }
    /**
     * `n` related works of one arm, newest first, the `i`th CELEX opening with
     * `sectors[i % sectors.length]`; `-` marks a work with no CELEX.
     */
    const related = (arm: string, n: number, sectors: string[]): Related[] =>
      Array.from({ length: n }, (_, i) => {
        const sector = sectors[i % sectors.length] ?? '-';
        return {
          work: `${CELLAR}${arm}-${i}`,
          date: new Date(Date.UTC(2026, 0, 1) - i * 86_400_000).toISOString().slice(0, 10),
          ...(sector === '-' ? {} : { celex: `${sector}2020R${String(i).padStart(4, '0')}` }),
        };
      });
    /** Every sector a CELEX opens with, in the order the input advertises them. */
    const ALL_SECTORS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', 'E'];
    const CITES = 'cdm:work_cites_work';
    const INTERPRETS = 'cdm:case-law_interpretes_resource_legal';
    const BASED_ON = 'cdm:resource_legal_based_on_resource_legal';
    /** The GDPR's related works by predicate and direction: sectors mixed, some CELEX-less. */
    const RELATED: Record<string, Related[]> = {
      [`${CITES}|incoming`]: related('citing', 40, ['5', '3', '6', '5', '-', '3', 'C', '2']),
      [`${CITES}|outgoing`]: related('cited', 7, ['1', '3', '3', '-']),
      [`${INTERPRETS}|incoming`]: related('ruling', 3, ['6']),
      [`${BASED_ON}|incoming`]: related('based', 4, ['5', '3', '-', '3']),
    };
    const inSector = (key: string, sector: string) =>
      (RELATED[key] ?? []).filter((w) => w.celex?.startsWith(sector)).map((w) => w.work);

    /**
     * CELLAR over RELATED. Each paged subquery, split at its UNION, reads its arm's
     * works; it keeps only CELEX-bearing works when the arm requires the CELEX, only
     * the sectors its SUBSTR test lists, and none under an article filter; then it
     * applies its LIMIT and OFFSET. The query the tool builds decides every page.
     */
    function cellar() {
      return async (q: string): Promise<Row[]> => {
        if (typeof q !== 'string') return [];
        if (isResolutionQuery(q)) return resolveRowsFor(q, [makeResolveBinding(GDPR_WORK_URI)]);
        if (isProvisionsQuery(q) || isSummaryQuery(q)) return [];
        return q.split(' UNION { SELECT').flatMap((arm) => {
          const incoming = /\?relatedWork (cdm:[\w-]+) </.exec(arm)?.[1];
          const outgoing = /> (cdm:[\w-]+) \?relatedWork \./.exec(arm)?.[1];
          const direction = incoming ? 'incoming' : 'outgoing';
          const works = RELATED[`${incoming ?? outgoing}|${direction}`];
          const [clause] = pagingClauses(arm);
          if (!works || !clause || arm.includes('?articleAxiom')) return [];
          const optional = arm.includes(
            'OPTIONAL { ?relatedWork cdm:resource_legal_id_celex ?relatedCelex . }',
          );
          const sectors = /FILTER\(SUBSTR\(STR\(\?relatedCelex\), 1, 1\) IN \(([^)]*)\)\)/
            .exec(arm)?.[1]
            ?.split(', ')
            .map((s) => s.replaceAll('"', ''));
          return works
            .filter((w) => optional || w.celex)
            .filter((w) => !sectors || sectors.includes(w.celex?.[0] ?? ''))
            .slice(clause.offset, clause.offset + clause.limit)
            .map((w) =>
              datedRow({
                relatedWork: w.work,
                direction,
                date: w.date,
                ...(w.celex ? { relatedCelex: w.celex } : {}),
              }),
            );
        });
      };
    }
    const call = async (args: Record<string, unknown>) => {
      const result = await runToolContract(eurlex_get_relations, {
        celex_number: '32016R0679',
        ...args,
      });
      expect(result.isError).toBeFalsy();
      return { result, structured: eurlex_get_relations.output.parse(result.structuredContent) };
    };
    const noticeOf = (result: { structuredContent?: unknown }) =>
      (result.structuredContent as { notice?: string }).notice;

    it('tests the related CELEX’s first character inside each arm, before grouping, and echoes the sectors on both surfaces', async () => {
      mockQuery.mockImplementation(cellar());

      const { result, structured } = await call({
        relation_types: ['cites'],
        related_sectors: ['3'],
      });

      const [sparql = ''] = pageQueries();
      const test = 'FILTER(SUBSTR(STR(?relatedCelex), 1, 1) IN ("3"))';
      expect(sparql.split(test)).toHaveLength(3);
      for (const arm of relationPage(sparql).split(' UNION ')) {
        expect(arm.indexOf(test)).toBeGreaterThan(
          arm.indexOf('?relatedWork cdm:resource_legal_id_celex ?relatedCelex .'),
        );
        expect(arm.indexOf(test)).toBeLessThan(arm.indexOf('} GROUP BY ?relatedWork ?direction'));
      }
      // The CELEX is required, so a CELEX-less work never takes a page row.
      expect(sparql).not.toContain('OPTIONAL { ?relatedWork cdm:resource_legal_id_celex');
      expect(structured.related_sectors).toEqual(['3']);
      expect(structured.relations.every((r) => r.related_celex_number?.startsWith('3'))).toBe(true);
      const text = contentText(result);
      expect(text).toContain('**Related sectors:** 3\n');
      for (const r of structured.relations) expect(text).toContain(r.related_celex_number!);
    });

    it('applies to every requested type, and skips national_transposition and its count without 7', async () => {
      mockQuery.mockImplementation(cellar());

      await call({ related_sectors: ['0'] });

      const pages = pageQueries();
      // Fifteen types, national_transposition skipped.
      expect(pages).toHaveLength(RELATION_TYPES.length - 1);
      expect(
        pages.some((q) =>
          q.includes('cdm:measure_national_implementing_implements_resource_legal'),
        ),
      ).toBe(false);
      for (const q of pages) {
        const arms = q.includes(CITES) ? 2 : 1;
        expect(q.split('FILTER(SUBSTR(STR(?relatedCelex), 1, 1) IN ("0"))'), q).toHaveLength(
          arms + 1,
        );
        expect(q).not.toContain('OPTIONAL { ?relatedWork cdm:resource_legal_id_celex');
      }
      expect(mockQuery.mock.calls.some((c) => isSummaryQuery(c[0] as string))).toBe(false);
    });

    it('pages exactly the sector-3 works of each direction, to an empty page past the end', async () => {
      mockQuery.mockImplementation(cellar());
      const incoming: string[] = [];
      const outgoing: string[] = [];
      const hasMore: boolean[] = [];
      let offset: number | undefined = 0;
      while (offset !== undefined) {
        const { structured } = await call({
          relation_types: ['cites'],
          related_sectors: ['3'],
          limit: 3,
          offset,
        });
        for (const r of structured.relations) {
          expect(r.related_celex_number?.startsWith('3'), r.related_work_uri).toBe(true);
          (r.direction === 'incoming' ? incoming : outgoing).push(r.related_work_uri);
        }
        hasMore.push(structured.has_more);
        offset = structured.next_offset;
      }

      // 10 incoming and 4 outgoing at 3 a page: four pages, the last ending the walk.
      expect(incoming).toEqual(inSector(`${CITES}|incoming`, '3'));
      expect(incoming).toHaveLength(10);
      expect(outgoing).toEqual(inSector(`${CITES}|outgoing`, '3'));
      expect(outgoing).toHaveLength(4);
      expect(hasMore).toEqual([true, true, true, false]);

      const past = await call({
        relation_types: ['cites'],
        related_sectors: ['3'],
        limit: 3,
        offset: 12,
      });
      expect(past.structured).toMatchObject({ relations: [], total: 0, has_more: false });
      expect(past.structured).not.toHaveProperty('next_offset');
      expect(noticeOf(past.result)).toBe(
        'No rows at offset 12. The results may end before this page or nothing may match. Retry with offset 0.',
      );
    });

    it('leaves out related works with no CELEX, which the unfiltered page lists', async () => {
      mockQuery.mockImplementation(cellar());
      const all = await call({ relation_types: ['cites'], limit: 100 });
      const filtered = await call({
        relation_types: ['cites'],
        limit: 100,
        related_sectors: ALL_SECTORS,
      });

      const celexLess = all.structured.relations.filter((r) => !r.related_celex_number);
      expect(celexLess).toHaveLength(5 + 1);
      expect(filtered.structured.relations).toEqual(
        all.structured.relations.filter((r) => r.related_celex_number),
      );
      expect(filtered.structured.related_sectors).toEqual(ALL_SECTORS);
    });

    it('reads c and e as C and E, trims, and de-duplicates in the order given', async () => {
      mockQuery.mockImplementation(cellar());

      const cases: [given: string[], echoed: string[]][] = [
        [['c'], ['C']],
        [['e'], ['E']],
        [
          [' 5 ', '3', '5'],
          ['5', '3'],
        ],
      ];
      for (const [given, echoed] of cases) {
        mockQuery.mockClear();
        const { result, structured } = await call({
          relation_types: ['basis_for'],
          related_sectors: given,
        });
        expect(structured.related_sectors).toEqual(echoed);
        expect(pageQueries()[0]).toContain(
          `FILTER(SUBSTR(STR(?relatedCelex), 1, 1) IN (${echoed.map((s) => `"${s}"`).join(', ')}))`,
        );
        expect(contentText(result)).toContain(`**Related sectors:** ${echoed.join(', ')}\n`);
      }
    });

    it.each([['X'], ['A'], ['33'], [''], ['3,5'], [3], [null]])(
      'rejects %j at the schema',
      (value) => {
        const parsed = eurlex_get_relations.input.safeParse({
          celex_number: '32016R0679',
          related_sectors: [value],
        });
        expect(parsed.success).toBe(false);
        expect(parsed.error?.issues[0]?.path).toEqual(['related_sectors', 0]);
      },
    );

    it('advertises the twelve sectors as an enum to MCP clients', () => {
      const schema = z.toJSONSchema(eurlex_get_relations.input, { io: 'input' });
      const property = schema.properties?.related_sectors as { items?: { enum?: string[] } };
      expect(property.items?.enum).toEqual(ALL_SECTORS);
    });

    it('treats an empty list as absent', async () => {
      mockQuery.mockImplementation(cellar());

      const plain = await call({ relation_types: ['cites', 'basis_for'] });
      const plainQueries = mockQuery.mock.calls.map((c) => c[0] as string);
      mockQuery.mockClear();
      const empty = await call({ relation_types: ['cites', 'basis_for'], related_sectors: [] });

      expect(mockQuery.mock.calls.map((c) => c[0] as string)).toEqual(plainQueries);
      expect(empty.result).toEqual(plain.result);
      expect(empty.structured).not.toHaveProperty('related_sectors');
      // An empty list never trips the member_states or article rules.
      const filters = await runToolContract(eurlex_get_relations, {
        celex_number: '32022L2555',
        member_states: ['DEU'],
        article: '17',
        related_sectors: [],
      });
      expect(filters.isError).toBeFalsy();
    });

    it.each([
      [
        'member_states without 7',
        {
          celex_number: '32022L2555',
          relation_types: ['national_transposition'],
          member_states: ['DEU'],
          related_sectors: ['3'],
        },
        'member_states_not_applicable',
      ],
      [
        'article without 6',
        { celex_number: '32016R0679', article: '17', related_sectors: ['3'] },
        'article_not_applicable',
      ],
    ])('fails on %s before any CELLAR call', async (_, args, reason) => {
      mockQuery.mockImplementation(cellar());
      const recovery = eurlex_get_relations.errors?.find((e) => e.reason === reason)?.recovery;

      const result = await runToolContract(eurlex_get_relations, args);

      expect(result.isError).toBe(true);
      expect((result.structuredContent as { error?: unknown }).error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason, recovery: { hint: recovery } },
      });
      expect(recovery).toContain('related_sectors');
      const text = contentText(result);
      expect(text).toContain('related_sectors (3)');
      expect(text).toContain(recovery ?? '<missing>');
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('lets member_states run with 7 and article with 6 among related_sectors', async () => {
      mockQuery.mockImplementation(cellar());

      const states = await call({
        relation_types: ['national_transposition'],
        member_states: ['DEU'],
        related_sectors: ['7'],
      });
      expect(states.structured).toMatchObject({ member_states: ['DEU'], related_sectors: ['7'] });
      const article = await call({ article: '17', related_sectors: ['3', '6'] });
      expect(article.structured).toMatchObject({ article: '17', related_sectors: ['3', '6'] });
    });

    it('names the requested types that returned nothing, and the sectors, in place of the generic notice', async () => {
      mockQuery.mockImplementation(cellar());

      const first = await call({ relation_types: ['cites', 'basis_for'], related_sectors: ['9'] });

      expect(first.structured).toMatchObject({
        relations: [],
        has_more: false,
        empty_relation_types: ['cites', 'basis_for'],
      });
      const notice =
        'No related works in sector 9 were found for 32016R0679 in cites, basis_for; related works with no CELEX are left out. Name other sectors in related_sectors, or drop it to list every related work.';
      expect(noticeOf(first.result)).toBe(notice);
      expect(contentText(first.result)).toContain(`> ${notice}`);

      // A later page cannot say that no works matched the sector.
      const later = await call({
        relation_types: ['cites', 'basis_for'],
        related_sectors: ['9'],
        offset: 10,
      });
      expect(noticeOf(later.result)).toBe(
        'No rows at offset 10. The results may end before this page or nothing may match. Retry with offset 0.',
      );
    });

    it('names only the empty types another filter’s notice does not already explain', async () => {
      mockQuery.mockImplementation(cellar());

      const { result, structured } = await call({
        relation_types: ['cites', 'national_transposition', 'interpreted_by', 'basis_for'],
        member_states: ['IRL'],
        article: '170',
        related_sectors: ['1', '6', '7'],
      });

      expect(structured.relations.map((r) => r.related_work_uri).toSorted()).toEqual(
        [...inSector(`${CITES}|outgoing`, '1'), ...inSector(`${CITES}|incoming`, '6')].toSorted(),
      );
      expect(structured.empty_relation_types).toEqual([
        'national_transposition',
        'interpreted_by',
        'basis_for',
      ]);
      expect(noticeOf(result)).toBe(
        "No national_transposition measures of IRL were found for 32016R0679. Name other member states in member_states, or drop it to list every member state's measures. No interpreted_by rulings with a recorded provision in Article 170 were found for 32016R0679; rulings CELLAR records no provision for are left out. Name another article, or drop article to list every interpreting ruling. No related works in sectors 1, 6, 7 were found for 32016R0679 in basis_for; related works with no CELEX are left out. Name other sectors in related_sectors, or drop it to list every related work.",
      );
    });

    it('sends no national_transposition query on the work_uri path without 7', async () => {
      mockQuery.mockImplementation(cellar());

      const result = await runToolContract(eurlex_get_relations, {
        work_uri: GDPR_WORK_URI,
        relation_types: ['national_transposition', 'cites'],
        related_sectors: ['3'],
      });

      expect(result.isError).toBeFalsy();
      const sent = mockQuery.mock.calls.map((c) => c[0] as string);
      // cites reads the source identity for a treaty's versions (#199), which names none here.
      expect(sent.filter((q) => q.includes('SELECT ?sourceCelex WHERE'))).toHaveLength(1);
      expect(pageQueries()).toHaveLength(1);
      expect(pageQueries()[0]).toContain(CITES);
      expect(result.structuredContent).not.toHaveProperty('celex_number');
    });
  });
});

// --- #154: pages stop at CELLAR's 10,000-row sort window ---

describe('eurlex_get_relations CELLAR sort window (#154)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockMaxResults = 100;
  });

  /** The Merger Regulation: 14,567 works name it among their legal bases. */
  const MERGER_WORK_URI = `${CELLAR}merger-32004R0139`;

  /** A continuation's exclusion of a work that is a copy of another's CELEX (#209). */
  const COPY_EXCLUSION =
    'FILTER NOT EXISTS { ?work cdm:resource_legal_id_celex ?ownCelex . ?aliasRival cdm:resource_legal_id_celex ?ownCelex . ?aliasRival <http://www.w3.org/2002/07/owl#sameAs> ?rivalAlias . FILTER(?aliasRival != ?work && ?rivalAlias = IRI(CONCAT("http://publications.europa.eu/resource/celex/", ENCODE_FOR_URI(STR(?ownCelex))))) }';

  /** The related date at sorted position `i` of a direction: one per day, newest first. */
  const dateAt = (i: number) =>
    new Date(Date.UTC(2026, 0, 1) - i * 86_400_000).toISOString().slice(0, 10);

  /**
   * CELLAR over every relation type of one work, `totals[type][direction]` related
   * works per direction: refuses any subquery reading past row 10,000 with SR353, as
   * CELLAR does, and otherwise serves each subquery's slice newest first. A `both`
   * query's union lists the outgoing subquery first; a one-direction query names its
   * direction in its BIND. Rows from sorted position `undatedFrom` on carry no
   * date, as CELLAR sorts undated works last.
   */
  function windowedRelations(
    totals: Partial<Record<string, { outgoing?: number; incoming?: number }>>,
    undatedFrom = Number.POSITIVE_INFINITY,
  ) {
    return async (q: string): Promise<Row[]> => {
      if (typeof q !== 'string') return [];
      if (isResolutionQuery(q)) return resolveRowsFor(q, [makeResolveBinding(MERGER_WORK_URI)]);
      assertInSortWindow(q);
      const clauses = pagingClauses(q);
      const type = q.includes('cdm:work_cites_work')
        ? 'cites'
        : q.includes('?relatedWork cdm:resource_legal_based_on_resource_legal <')
          ? 'basis_for'
          : 'other';
      const directions: ('outgoing' | 'incoming')[] =
        clauses.length === 2
          ? ['outgoing', 'incoming']
          : [q.includes('BIND("incoming" AS ?direction)') ? 'incoming' : 'outgoing'];
      return clauses.flatMap((clause, k) => {
        const direction = directions[k] ?? 'outgoing';
        const { start, end } = pageSpan(clause, totals[type]?.[direction] ?? 0);
        return Array.from({ length: end - start }, (_, i) => ({
          ...makeRelationBinding({
            relatedWork: `${CELLAR}${type}-${direction}-${start + i}`,
            direction,
            relatedCelex: `3${String(start + i).padStart(9, '0')}`,
          }),
          ...(start + i < undatedFrom
            ? { relatedDateMax: { type: 'literal', value: dateAt(start + i) } }
            : {}),
        }));
      });
    };
  }

  /** The relation queries sent, without the CELEX resolution. */
  const relationQueries = () =>
    mockQuery.mock.calls.map((c) => c[0] as string).filter((q) => !isResolutionQuery(q));

  // A page of 100 meets the window's edge at offsets 9,900 and up.
  const call = (args: Record<string, unknown>) =>
    runToolContract(eurlex_get_relations, { celex_number: '32004R0139', limit: 100, ...args });

  it('keeps the sentinel while the page and its sentinel fit (offset 9,899)', async () => {
    mockQuery.mockImplementation(windowedRelations({ basis_for: { incoming: 14_567 } }));

    const result = await call({ relation_types: ['basis_for'], offset: 9_899 });

    expect(relationQueries()[0]).toContain('LIMIT 101 OFFSET 9899');
    expect(result.structuredContent).toMatchObject({
      total: 100,
      has_more: true,
      next_offset: 9_999,
    });
  });

  it.each([
    [9_900, 100],
    [9_949, 51],
    [9_950, 50],
    [9_999, 1],
  ])(
    'serves the rows left in the window at offset %i (LIMIT %i), with no next_offset past it',
    async (offset, limit) => {
      mockQuery.mockImplementation(windowedRelations({ basis_for: { incoming: 14_567 } }));

      const result = await call({ relation_types: ['basis_for'], offset });

      expect(result.isError).toBeFalsy();
      expect(relationQueries()[0]).toContain(`LIMIT ${limit} OFFSET ${offset}`);
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({ total: 10_000 - offset, offset, has_more: false });
      expect(structured).not.toHaveProperty('next_offset');
      expect(structured).not.toHaveProperty('truncated');
      const notice = structured.notice as string;
      expect(notice).toContain('basis_for (incoming)');
      expect(notice).toContain('row 10,000');
      expect(notice).toContain('eurlex_query_sparql');
      expect(notice).toContain(dateAt(9_999));
      const text = contentText(result);
      // The continuation queries' `<…>` IRIs and `[A-Z]` classes are escaped, so the
      // quoted notice reads back as written.
      expect(readCommonMark(text)).toContain(
        `⟨blockquote_open⟩\n\n${notice}\n\n⟨blockquote_close⟩`,
      );
      expect(text).not.toContain('**Next offset:**');
    },
  );

  it('caps both directions of a symmetric type and names only the direction that reached the window', async () => {
    mockQuery.mockImplementation(windowedRelations({ cites: { outgoing: 30, incoming: 14_567 } }));

    const result = await call({ relation_types: ['cites'], offset: 9_900 });

    expect(pagingClauses(relationQueries()[0] ?? '')).toEqual([
      { limit: 100, offset: 9_900 },
      { limit: 100, offset: 9_900 },
    ]);
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured).toMatchObject({ total: 100, has_more: false });
    const notice = structured.notice as string;
    expect(notice).toContain('cites (incoming)');
    expect(notice).not.toContain('cites (outgoing)');
    expect(notice).toContain(`?work cdm:work_cites_work <${MERGER_WORK_URI}> .`);
    expect(notice).not.toContain(`<${MERGER_WORK_URI}> cdm:work_cites_work ?work`);
  });

  it('gives a dated window end a ready-to-run, ungrouped continuation query, on both surfaces', async () => {
    mockQuery.mockImplementation(windowedRelations({ basis_for: { incoming: 14_567 } }));

    const result = await call({ relation_types: ['basis_for'], offset: 9_900 });

    const notice = (result.structuredContent as Record<string, unknown>).notice as string;
    const lastDate = dateAt(9_999);
    const continuation = `SELECT ?work ?celex ?date WHERE { ?work cdm:resource_legal_based_on_resource_legal <${MERGER_WORK_URI}> . ?work cdm:work_date_document ?date . OPTIONAL { ?work cdm:resource_legal_id_celex ?celex } ${COPY_EXCLUSION} FILTER(?date <= "${lastDate}"^^xsd:date) } ORDER BY DESC(?date) ?work`;
    expect(notice).toContain(`basis_for (incoming): ${continuation}`);
    // A grouped MAX over the date attaches other works' dates in CELLAR.
    expect(notice).not.toMatch(/GROUP BY|MAX\(/);
    // The query reads back whole from content[]: its `<…>` IRIs parse as no autolink.
    expect(readCommonMark(contentText(result))).toContain(continuation);
  });

  it('gives an all-undated window end a continuation over the undated works, with no date bound', async () => {
    mockQuery.mockImplementation(windowedRelations({ basis_for: { incoming: 14_567 } }, 9_000));

    const result = await call({ relation_types: ['basis_for'], offset: 9_900 });

    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured).toMatchObject({ total: 100, has_more: false });
    expect(
      (structured.relations as { related_date?: string }[]).every((r) => !r.related_date),
    ).toBe(true);
    const notice = structured.notice as string;
    expect(notice).toContain('basis_for (incoming)');
    expect(notice).not.toContain('last related_date');
    expect(notice).not.toContain('on or before');
    const continuation = `SELECT ?work ?celex WHERE { ?work cdm:resource_legal_based_on_resource_legal <${MERGER_WORK_URI}> . OPTIONAL { ?work cdm:resource_legal_id_celex ?celex } ${COPY_EXCLUSION} FILTER NOT EXISTS { ?work cdm:work_date_document ?date } } ORDER BY ?work`;
    expect(notice).toContain(`basis_for (incoming): ${continuation}`);
    expect(notice).not.toContain('xsd:date');
    expect(readCommonMark(contentText(result))).toContain(continuation);
  });

  it('carries related_sectors into the continuation query, as the page queried them (#191)', async () => {
    mockQuery.mockImplementation(windowedRelations({ basis_for: { incoming: 14_567 } }));

    const result = await call({
      relation_types: ['basis_for'],
      offset: 9_900,
      related_sectors: ['3', 'C'],
    });

    expect(relationQueries()[0]).toContain(
      'FILTER(SUBSTR(STR(?relatedCelex), 1, 1) IN ("3", "C"))',
    );
    const notice = (result.structuredContent as Record<string, unknown>).notice as string;
    const continuation = `SELECT ?work ?celex ?date WHERE { ?work cdm:resource_legal_based_on_resource_legal <${MERGER_WORK_URI}> . ?work cdm:work_date_document ?date . ?work cdm:resource_legal_id_celex ?celex . FILTER(SUBSTR(STR(?celex), 1, 1) IN ("3", "C")) ${COPY_EXCLUSION} FILTER(?date <= "${dateAt(9_999)}"^^xsd:date) } ORDER BY DESC(?date) ?work`;
    expect(notice).toContain(`basis_for (incoming): ${continuation}`);
    expect(readCommonMark(contentText(result))).toContain(continuation);
  });

  it('continues a window end among placeholder-dated works through them, reporting no date (#184)', async () => {
    const route = windowedRelations({ basis_for: { incoming: 14_567 } });
    mockQuery.mockImplementation(async (q: string) =>
      (await route(q)).map((row) =>
        row.relatedDateMax
          ? { ...row, relatedDateMax: { type: 'literal', value: '1001-01-01' } }
          : row,
      ),
    );

    const result = await call({ relation_types: ['basis_for'], offset: 9_900 });

    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured).toMatchObject({ total: 100, has_more: false });
    expect(
      (structured.relations as { related_date?: string }[]).every((r) => !r.related_date),
    ).toBe(true);
    const notice = structured.notice as string;
    expect(notice).toContain('basis_for (incoming), ending among works with no date');
    expect(notice).not.toContain('last related_date');
    // Bounded by the placeholder the page sorted on: the undated-works continuation
    // would skip every placeholder-dated work past row 10,000.
    const continuation = `SELECT ?work ?celex ?date WHERE { ?work cdm:resource_legal_based_on_resource_legal <${MERGER_WORK_URI}> . ?work cdm:work_date_document ?date . OPTIONAL { ?work cdm:resource_legal_id_celex ?celex } ${COPY_EXCLUSION} FILTER(?date <= "1001-01-01"^^xsd:date) } ORDER BY DESC(?date) ?work`;
    expect(notice).toContain(`basis_for (incoming): ${continuation}`);
    expect(readCommonMark(contentText(result))).toContain(continuation);
  });

  it('gives each direction of a symmetric type that reaches the window its own continuation', async () => {
    mockQuery.mockImplementation(
      windowedRelations({ cites: { outgoing: 12_000, incoming: 14_567 } }, 9_950),
    );

    const result = await call({ relation_types: ['cites'], offset: 9_900 });

    const notice = (result.structuredContent as Record<string, unknown>).notice as string;
    expect(notice).toContain(
      `cites (outgoing): SELECT ?work ?celex WHERE { <${MERGER_WORK_URI}> cdm:work_cites_work ?work .`,
    );
    expect(notice).toContain(
      `cites (incoming): SELECT DISTINCT ?work ?celex WHERE { { ?work cdm:work_cites_work <${MERGER_WORK_URI}> .`,
    );
    expect(notice).toContain(
      `?work cdm:case-law_national_based_on_resource_legal <${MERGER_WORK_URI}>`,
    );
    expect(notice).toContain('?work cdm:case-law_national_act_reference_european ?ref');
  });

  it('keeps every subquery of every relation type and direction inside the window', async () => {
    mockQuery.mockImplementation(windowedRelations({}));

    const result = await call({ offset: 9_950 });

    expect(result.isError).toBeFalsy();
    const clauses = relationQueries().flatMap(pagingClauses);
    // One subquery per one-direction type, two for cites.
    expect(clauses).toHaveLength(RELATION_TYPES.length + 1);
    for (const clause of clauses) expect(clause).toEqual({ limit: 50, offset: 9_950 });
  });

  it('walks next_offset to row 10,000 and promises nothing past it', async () => {
    mockQuery.mockImplementation(windowedRelations({ basis_for: { incoming: 14_567 } }));
    const offsets: number[] = [];
    let offset: number | undefined = 9_700;
    let last: Record<string, unknown> = {};
    while (offset !== undefined) {
      offsets.push(offset);
      const result = await call({ relation_types: ['basis_for'], offset });
      expect(result.isError).toBeFalsy();
      last = result.structuredContent as Record<string, unknown>;
      offset = last.next_offset as number | undefined;
    }

    expect(offsets).toEqual([9_700, 9_800, 9_900]);
    expect(last).toMatchObject({ total: 100, has_more: false });
    expect(last.notice).toContain('basis_for (incoming)');
  });

  it('reads a short direction inside the cut window as the end of its rows', async () => {
    mockQuery.mockImplementation(windowedRelations({ basis_for: { incoming: 9_920 } }));

    const result = await call({ relation_types: ['basis_for'], offset: 9_900 });

    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured).toMatchObject({ total: 20, has_more: false });
    expect(structured).not.toHaveProperty('notice');
  });

  it('rejects offset 10,000 with a typed error and sends no query', async () => {
    mockQuery.mockImplementation(windowedRelations({ cites: { incoming: 2_309 } }));
    const declared = eurlex_get_relations.errors?.find((e) => e.reason === 'offset_past_window');

    const result = await runToolContract(eurlex_get_relations, {
      celex_number: '32016R0679',
      relation_types: ['cites'],
      offset: 10_000,
    });

    expect(result.isError).toBe(true);
    const error = (
      result.structuredContent as {
        error?: { code?: number; data?: { reason?: string; recovery?: { hint?: string } } };
      }
    ).error;
    expect(error?.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error?.data?.reason).toBe('offset_past_window');
    expect(error?.data?.recovery?.hint).toBe(declared?.recovery);
    expect(declared?.recovery).toContain('eurlex_query_sparql');
    expect(contentText(result)).toContain('10,000');
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('states the bound in the offset and has_more descriptions', () => {
    expect(eurlex_get_relations.input.shape.offset.description).toContain('10,000');
    expect(eurlex_get_relations.output.shape.has_more.description).toContain('10,000');
  });

  it('discloses both the clamp and the window when they meet (offset 9,950, limit 150)', async () => {
    mockQuery.mockImplementation(windowedRelations({ basis_for: { incoming: 14_567 } }));

    const result = await call({ relation_types: ['basis_for'], limit: 150, offset: 9_950 });

    expect(relationQueries()[0]).toContain('LIMIT 50 OFFSET 9950');
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured).toMatchObject({
      total: 50,
      has_more: false,
      limit_clamp: { requested: 150, applied: 100 },
    });
    const notice = structured.notice as string;
    expect(notice).toContain('basis_for (incoming)');
    const text = contentText(result);
    expect(text).toContain('**Limit clamped:** 150 → 100 (per-call maximum)');
    expect(readCommonMark(text)).toContain(`⟨blockquote_open⟩\n\n${notice}\n\n⟨blockquote_close⟩`);
  });
});

// --- #151: an over-maximum limit is served at the maximum and disclosed ---

describe('eurlex_get_relations over-maximum limit (#151)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockMaxResults = 100;
  });

  /** Related works newest first: `n` rows of one direction. */
  const relatedRows = (n: number, direction: 'outgoing' | 'incoming') =>
    Array.from({ length: n }, (_, i) =>
      makeRelationBinding({ relatedWork: `${CELLAR}${direction}-${i}`, direction }),
    );

  it('serves limit 101 at 100 per type and direction and reports the clamp', async () => {
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        cites: [...relatedRows(101, 'outgoing'), ...relatedRows(101, 'incoming')],
      }),
    );

    const result = await runToolContract(eurlex_get_relations, {
      celex_number: '32016R0679',
      relation_types: ['cites'],
      limit: 101,
    });

    const citesQuery = mockQuery.mock.calls
      .map((c) => c[0] as string)
      .find((q) => q.includes('cdm:work_cites_work'));
    expect(pagingClauses(citesQuery ?? '')).toEqual([
      { limit: 101, offset: 0 },
      { limit: 101, offset: 0 },
    ]);
    expect(result.structuredContent).toMatchObject({
      total: 200,
      has_more: true,
      next_offset: 100,
      cap: 100,
      limit_clamp: { requested: 101, applied: 100 },
    });
    expect(contentText(result)).toContain('**Limit clamped:** 101 → 100 (per-call maximum)');
  });

  it('reports the operator ceiling as the applied value', async () => {
    mockMaxResults = 50;
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        amendedBy: relatedRows(10, 'incoming'),
      }),
    );

    const result = await runToolContract(eurlex_get_relations, {
      celex_number: '32016R0679',
      relation_types: ['amended_by'],
      limit: 80,
    });

    expect(result.structuredContent).toMatchObject({
      total: 10,
      has_more: false,
      limit_clamp: { requested: 80, applied: 50 },
    });
    expect(contentText(result)).toContain('**Limit clamped:** 80 → 50 (per-call maximum)');
  });

  it('adds no clamp at the default limit, and rejects limit 0 and 10,001', async () => {
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        amendedBy: relatedRows(3, 'incoming'),
      }),
    );

    const result = await runToolContract(eurlex_get_relations, {
      celex_number: '32016R0679',
      relation_types: ['amended_by'],
    });

    expect(result.structuredContent).not.toHaveProperty('limit_clamp');
    expect(contentText(result)).not.toContain('Limit clamped');
    expect(() =>
      eurlex_get_relations.input.parse({ celex_number: '32016R0679', limit: 0 }),
    ).toThrow();
    expect(() =>
      eurlex_get_relations.input.parse({ celex_number: '32016R0679', limit: 10_001 }),
    ).toThrow();
    expect(
      eurlex_get_relations.input.parse({ celex_number: '32016R0679', limit: 10_000 }).limit,
    ).toBe(10_000);
  });
});

// --- #221: national transposition notification_date & summary first/last notification ---

describe('eurlex_get_relations national transposition notification dates (#221)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockMaxResults = 100;
  });

  const MEASURE_PREDICATE = 'cdm:measure_national_implementing_implements_resource_legal';
  const NOTIF_PREDICATE = 'cdm:measure_national_implementing_date_notification';
  const NIS2_WORK_URI = `${CELLAR}directive-2022-2555`;
  const BIRDS_WORK_URI = `${CELLAR}directive-1979-0409`;

  it('characterizes pre-change query count and keeps non-transposition queries free of notification joins', async () => {
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(DIRECTIVE_680_WORK_URI)],
        nationalTransposition: [
          datedRow({
            relatedWork: CZECH_MEASURE_WORK_URI,
            direction: 'incoming',
            relatedCelex: '72016L0680CZE_225030',
            date: '2019-02-27',
          }),
        ],
        cites: [
          datedRow({
            relatedWork: `${CELLAR}citing-work`,
            direction: 'incoming',
            relatedCelex: '32020R0001',
            date: '2020-01-01',
          }),
        ],
      }),
    );

    const result = await runToolContract(eurlex_get_relations, {
      celex_number: '32016L0680',
      relation_types: ['national_transposition', 'cites'],
    });
    expect(result.isError).toBeFalsy();
    // 1 resolve + 2 relation page queries + 1 transposition_summary query = 4 total.
    expect(mockQuery).toHaveBeenCalledTimes(4);
    const citesQuery = pageQueries().find((q) => q.includes('cdm:work_cites_work'))!;
    expect(citesQuery).not.toContain(NOTIF_PREDICATE);
    const structured = eurlex_get_relations.output.parse(result.structuredContent);
    const citeRow = structured.relations.find((r) => r.relation_type === 'cites');
    expect(citeRow).toBeDefined();
    expect(citeRow).not.toHaveProperty('notification_date');
  });

  it('joins notification_date in the outer national_transposition query with placeholder filtering and zero extra queries', async () => {
    const fraWork = `${CELLAR}72022L2555FRA_202605675`;
    const undatedDocWork = `${CELLAR}72022L2555DEU_100001`;
    const placeholderNotifWork = `${CELLAR}72022L2555IRL_100002`;
    const secondPlaceholderWork = `${CELLAR}72022L2555BEL_100003`;
    const zonedNotifWork = `${CELLAR}72022L2555NLD_100004`;
    mockQuery.mockImplementation(async (q: string): Promise<Row[]> => {
      if (isResolutionQuery(q)) return resolveRowsFor(q, [makeResolveBinding(NIS2_WORK_URI)]);
      if (isSummaryQuery(q)) return [];
      if (q.includes(MEASURE_PREDICATE)) {
        return [
          {
            ...datedRow({
              relatedWork: fraWork,
              direction: 'incoming',
              relatedCelex: '72022L2555FRA_202605675',
              date: '2014-07-17',
            }),
            notificationDateMin: { type: 'literal', value: '2026-07-19' },
          },
          {
            ...datedRow({
              relatedWork: undatedDocWork,
              direction: 'incoming',
              relatedCelex: '72022L2555DEU_100001',
              date: '1001-01-01',
            }),
            notificationDateMin: { type: 'literal', value: '2025-11-03' },
          },
          {
            ...datedRow({
              relatedWork: placeholderNotifWork,
              direction: 'incoming',
              relatedCelex: '72022L2555IRL_100002',
              date: '2024-01-10',
            }),
            notificationDateMin: { type: 'literal', value: '1001-01-01' },
          },
          {
            ...datedRow({
              relatedWork: secondPlaceholderWork,
              direction: 'incoming',
              relatedCelex: '72022L2555BEL_100003',
              date: '2024-01-09',
            }),
            notificationDateMin: { type: 'literal', value: '1002-02-02+01:00' },
          },
          {
            ...datedRow({
              relatedWork: zonedNotifWork,
              direction: 'incoming',
              relatedCelex: '72022L2555NLD_100004',
              date: '2024-01-08',
            }),
            notificationDateMin: { type: 'literal', value: '2025-06-15+02:00' },
          },
        ];
      }
      // Simulate a stray binding on a non-transposition type to prove belt-and-suspenders omission.
      if (q.includes('cdm:work_cites_work')) {
        return [
          {
            ...datedRow({
              relatedWork: `${CELLAR}citing`,
              direction: 'incoming',
              relatedCelex: '32024R0001',
              date: '2024-02-01',
            }),
            notificationDateMin: { type: 'literal', value: '2025-01-01' },
          },
        ];
      }
      return [];
    });

    const result = await runToolContract(eurlex_get_relations, {
      celex_number: '32022L2555',
      relation_types: ['national_transposition', 'cites'],
      limit: 100,
    });
    expect(result.isError).toBeFalsy();
    // Zero extra queries: 1 resolve + 2 relation page queries + 1 summary = 4.
    expect(mockQuery).toHaveBeenCalledTimes(4);

    const ntQuery = pageQueries().find((q) => q.includes(MEASURE_PREDICATE))!;
    // Outer query joins notification date AFTER the paged subquery closes.
    const outerAfterPaging = ntQuery.slice(ntQuery.lastIndexOf('LIMIT 101 OFFSET 0 }'));
    expect(ntQuery).toContain('(MIN(STR(?notificationDate)) AS ?notificationDateMin)');
    expect(outerAfterPaging).toContain(`?relatedWork ${NOTIF_PREDICATE} ?notificationDate .`);
    expect(outerAfterPaging).toContain(
      'FILTER(STR(?notificationDate) NOT IN ("1001-01-01", "1002-02-02"))',
    );
    // Inner subquery keeps work_date_document unfiltered and has no notification predicate.
    const innerBeforePaging = ntQuery.slice(0, ntQuery.lastIndexOf('LIMIT 101 OFFSET 0 }'));
    expect(innerBeforePaging).not.toContain(NOTIF_PREDICATE);
    expect(innerBeforePaging).toContain(
      'OPTIONAL { ?relatedWork cdm:work_date_document ?relatedDate . }',
    );

    const structured = eurlex_get_relations.output.parse(result.structuredContent);
    const ntRows = structured.relations.filter((r) => r.relation_type === 'national_transposition');
    expect(ntRows).toEqual([
      expect.objectContaining({
        related_celex_number: '72022L2555FRA_202605675',
        related_member_state: 'FRA',
        related_date: '2014-07-17',
        notification_date: '2026-07-19',
      }),
      expect.objectContaining({
        related_celex_number: '72022L2555DEU_100001',
        related_member_state: 'DEU',
        notification_date: '2025-11-03',
      }),
      expect.objectContaining({
        related_celex_number: '72022L2555IRL_100002',
        related_member_state: 'IRL',
        related_date: '2024-01-10',
      }),
      expect.objectContaining({
        related_celex_number: '72022L2555BEL_100003',
        related_member_state: 'BEL',
        related_date: '2024-01-09',
      }),
      expect.objectContaining({
        related_celex_number: '72022L2555NLD_100004',
        related_member_state: 'NLD',
        related_date: '2024-01-08',
        notification_date: '2025-06-15',
      }),
    ]);
    expect(ntRows[1]).not.toHaveProperty('related_date');
    expect(ntRows[2]).not.toHaveProperty('notification_date');
    expect(ntRows[3]).not.toHaveProperty('notification_date');
    const citeRow = structured.relations.find((r) => r.relation_type === 'cites');
    expect(citeRow).not.toHaveProperty('notification_date');

    const text = contentText(result);
    expect(text).toContain(
      `- 72022L2555FRA_202605675 (${fraWork}) — member state FRA · 2014-07-17 · notified 2026-07-19\n`,
    );
    expect(text).toContain(
      `- 72022L2555DEU_100001 (${undatedDocWork}) — member state DEU · notified 2025-11-03\n`,
    );
    expect(text).toContain(
      `- 72022L2555IRL_100002 (${placeholderNotifWork}) — member state IRL · 2024-01-10\n`,
    );
    expect(text).not.toContain('1001-01-01');
    expect(text).not.toContain('1002-02-02');
    expect(text).not.toContain('+02:00');
    const parsed = readCommonMark(text);
    expect(parsed).toContain('notified 2026-07-19');
    expect(parsed).toContain('notified 2025-11-03');
    expect(parsed).toContain('notified 2025-06-15');
  });

  it('aggregates first_notification and last_notification in transposition_summary over real dates without altering measures or latest_date', async () => {
    // Mixed directive modeled on 31979L0409:
    // - DEU mixes a 1001-01-01 placeholder with real notification dates (plus a measure with 2 notification dates)
    // - FRA has multiple measures all notified on one date
    // - BEL mixes 1002-02-02 placeholder with one real notification date
    // - IRL has only 1001-01-01 placeholders on both document and notification dates
    // - NLD has real document dates and no notification triples at all
    interface SummaryMeasure {
      celex: string;
      docDate?: string;
      notifications: string[];
      work: string;
    }
    const measures: SummaryMeasure[] = [
      {
        work: `${CELLAR}deu-1`,
        celex: '71979L0409DEU_100001',
        docDate: '2002-04-30',
        notifications: ['2002-05-27', '2002-06-01'],
      },
      {
        work: `${CELLAR}deu-2`,
        celex: '71979L0409DEU_100002',
        docDate: '1976-09-01',
        notifications: ['1976-10-01'],
      },
      {
        work: `${CELLAR}deu-3`,
        celex: '71979L0409DEU_100003',
        docDate: '1980-01-01',
        notifications: ['1001-01-01'],
      },
      {
        work: `${CELLAR}fra-1`,
        celex: '71979L0409FRA_100001',
        docDate: '2014-07-17',
        notifications: ['2026-07-19'],
      },
      {
        work: `${CELLAR}fra-2`,
        celex: '71979L0409FRA_100002',
        docDate: '2023-08-03',
        notifications: ['2026-07-19'],
      },
      {
        work: `${CELLAR}bel-1`,
        celex: '71979L0409BEL_100001',
        docDate: '2007-10-08',
        notifications: ['1002-02-02', '2007-10-10'],
      },
      {
        work: `${CELLAR}irl-1`,
        celex: '71979L0409IRL_100001',
        docDate: '1001-01-01',
        notifications: ['1001-01-01'],
      },
      {
        work: `${CELLAR}irl-2`,
        celex: '71979L0409IRL_100002',
        docDate: '1001-01-01',
        notifications: ['1001-01-01'],
      },
      {
        work: `${CELLAR}nld-1`,
        celex: '71979L0409NLD_100001',
        docDate: '2007-11-22',
        notifications: [],
      },
    ];

    mockQuery.mockImplementation(async (q: string): Promise<Row[]> => {
      if (isResolutionQuery(q)) return resolveRowsFor(q, [makeResolveBinding(BIRDS_WORK_URI)]);
      if (isSummaryQuery(q)) {
        // Evaluate the SPARQL query's OPTIONAL + NOT IN filter faithfully so
        // omitting the filter inside OPTIONAL causes MIN() to return 1001-01-01.
        const hasNotifOptional = q.includes(NOTIF_PREDICATE);
        const notInMatch = /FILTER\(STR\(\?\w+\)\s+NOT\s+IN\s*\(([^)]+)\)\)/.exec(q);
        const excluded = new Set(
          notInMatch?.[1]?.match(/"([^"]+)"/g)?.map((s) => s.slice(1, -1)) ?? [],
        );
        const prefix = /CONCAT\("([^"]+)"/.exec(q)?.[1] ?? '';
        const byState = new Map<string, SummaryMeasure[]>();
        for (const m of measures) {
          const state = m.celex.slice('71979L0409'.length, '71979L0409'.length + 3);
          byState.set(state, [...(byState.get(state) ?? []), m]);
        }
        return [...byState].map(([code, group]) => {
          const latest = group
            .flatMap((m) => m.docDate ?? [])
            .sort()
            .at(-1);
          const notifs = hasNotifOptional
            ? group
                .flatMap((m) => m.notifications)
                .filter((d) => !excluded.has(d))
                .sort()
            : [];
          const firstNotif = notifs.at(0);
          const lastNotif = notifs.at(-1);
          return {
            memberState: { type: 'uri', value: `${prefix}${code}` },
            measures: { type: 'literal', value: String(new Set(group.map((m) => m.work)).size) },
            ...(latest ? { latestDate: { type: 'literal', value: latest } } : {}),
            ...(firstNotif ? { firstNotification: { type: 'literal', value: firstNotif } } : {}),
            ...(lastNotif ? { lastNotification: { type: 'literal', value: lastNotif } } : {}),
          };
        });
      }
      return [];
    });

    const result = await runToolContract(eurlex_get_relations, {
      celex_number: '31979L0409',
      relation_types: ['national_transposition'],
    });
    expect(result.isError).toBeFalsy();

    const summaryQuery = mockQuery.mock.calls.map((c) => c[0] as string).find(isSummaryQuery)!;
    expect(summaryQuery).toContain('(MIN(STR(?notificationDate)) AS ?firstNotification)');
    expect(summaryQuery).toContain('(MAX(STR(?notificationDate)) AS ?lastNotification)');
    expect(summaryQuery).toContain('OPTIONAL { ?measure cdm:work_date_document ?date . }');
    expect(summaryQuery).toContain(
      `OPTIONAL {\n    ?measure ${NOTIF_PREDICATE} ?notificationDate .\n    FILTER(STR(?notificationDate) NOT IN ("1001-01-01", "1002-02-02"))\n  }`,
    );

    const structured = eurlex_get_relations.output.parse(result.structuredContent);
    expect(structured.transposition_summary?.by_member_state).toEqual([
      {
        member_state: 'BEL',
        measures: 1,
        latest_date: '2007-10-08',
        first_notification: '2007-10-10',
        last_notification: '2007-10-10',
      },
      {
        member_state: 'DEU',
        measures: 3,
        latest_date: '2002-04-30',
        first_notification: '1976-10-01',
        last_notification: '2002-06-01',
      },
      {
        member_state: 'FRA',
        measures: 2,
        latest_date: '2023-08-03',
        first_notification: '2026-07-19',
        last_notification: '2026-07-19',
      },
      {
        member_state: 'IRL',
        measures: 2,
      },
      {
        member_state: 'NLD',
        measures: 1,
        latest_date: '2007-11-22',
      },
    ]);

    const text = contentText(result);
    expect(text).toContain('- BEL: 1 measure, latest 2007-10-08, notified 2007-10-10\n');
    expect(text).toContain(
      '- DEU: 3 measures, latest 2002-04-30, notified 1976-10-01 to 2002-06-01\n',
    );
    expect(text).toContain('- FRA: 2 measures, latest 2023-08-03, notified 2026-07-19\n');
    expect(text).toContain('- IRL: 2 measures\n');
    expect(text).toContain('- NLD: 1 measure, latest 2007-11-22\n');
    expect(text).not.toContain('1001-01-01');
    expect(text).not.toContain('1002-02-02');
    const parsed = readCommonMark(text);
    expect(parsed).toContain('notified 1976-10-01 to 2002-06-01');
    expect(parsed).toContain('notified 2026-07-19');
  });

  it('drops placeholder notification dates on read in transposition_summary and trims zoned values', async () => {
    mockQuery.mockImplementation(async (q: string): Promise<Row[]> => {
      if (isResolutionQuery(q)) return resolveRowsFor(q, [makeResolveBinding(BIRDS_WORK_URI)]);
      if (isSummaryQuery(q)) {
        return [
          {
            memberState: { type: 'uri', value: 'urn:member-state:IRL' },
            measures: { type: 'literal', value: '21' },
            latestDate: { type: 'literal', value: '1001-01-01' },
            firstNotification: { type: 'literal', value: '1001-01-01' },
            lastNotification: { type: 'literal', value: '1002-02-02' },
          },
          {
            memberState: { type: 'uri', value: 'urn:member-state:AUT' },
            measures: { type: 'literal', value: '2' },
            latestDate: { type: 'literal', value: '2015-01-13+01:00' },
            firstNotification: { type: 'literal', value: '1999-05-26T00:00:00' },
            lastNotification: { type: 'literal', value: '2015-04-28+02:00' },
          },
        ];
      }
      return [];
    });

    const result = await runToolContract(eurlex_get_relations, {
      celex_number: '31979L0409',
      relation_types: ['national_transposition'],
    });
    expect(result.isError).toBeFalsy();

    const structured = eurlex_get_relations.output.parse(result.structuredContent);
    expect(structured.transposition_summary?.by_member_state).toEqual([
      {
        member_state: 'AUT',
        measures: 2,
        latest_date: '2015-01-13',
        first_notification: '1999-05-26',
        last_notification: '2015-04-28',
      },
      {
        member_state: 'IRL',
        measures: 21,
      },
    ]);
    expect(contentText(result)).not.toContain('1001-01-01');
    expect(contentText(result)).not.toContain('1002-02-02');
  });

  it('renders every notification field in format() for parity, including single-sided entries, and documents document vs notification date', () => {
    const rendered = (
      eurlex_get_relations.format!({
        celex_number: '32022L2555',
        work_uri: NIS2_WORK_URI,
        relations: [
          {
            relation_type: 'national_transposition',
            direction: 'incoming',
            related_work_uri: `${CELLAR}m1`,
            related_celex_number: '72022L2555FRA_202605675',
            related_member_state: 'FRA',
            related_date: '2014-07-17',
            notification_date: '2026-07-19',
          },
        ],
        total: 1,
        offset: 0,
        has_more: false,
        requested_relation_types: ['national_transposition'],
        transposition_summary: {
          by_member_state: [
            {
              member_state: 'DEU',
              measures: 3,
              first_notification: '1976-10-01',
              last_notification: '2002-05-27',
            },
            {
              member_state: 'FRA',
              measures: 1,
              first_notification: '2026-07-19',
            },
            {
              member_state: 'ITA',
              measures: 1,
              last_notification: '2026-08-01',
            },
          ],
          member_states_without_measures: [],
        },
        empty_relation_types: [],
      })[0] as { text: string }
    ).text;

    expect(rendered).toContain('notified 2026-07-19');
    expect(rendered).toContain('- DEU: 3 measures, notified 1976-10-01 to 2002-05-27');
    expect(rendered).toContain('- FRA: 1 measure, first notified 2026-07-19');
    expect(rendered).toContain('- ITA: 1 measure, last notified 2026-08-01');

    const relationShape = eurlex_get_relations.output.shape.relations.element.shape;
    expect(relationShape.related_date.description).toContain('document date');
    expect(relationShape.related_date.description).toContain('notification_date');
    expect(relationShape.notification_date.description).toContain('notification');
    expect(relationShape.notification_date.description?.toLowerCase()).toContain('work-level');

    const summaryEntryShape =
      eurlex_get_relations.output.shape.transposition_summary.unwrap().shape.by_member_state.element
        .shape;
    expect(summaryEntryShape.first_notification.description).toContain('notification');
    expect(summaryEntryShape.last_notification.description).toContain('notification');
  });
});

describe('eurlex_get_relations national transposition publication dates (#260)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockMaxResults = 100;
  });

  const JOURNAL_PREDICATE = 'cdm:measure_national_implementing_date_official_journal';
  const NIS2_WORK_URI = `${CELLAR}directive-2022-2555`;

  /** The measures of 32022L2555 as CELLAR records their dates, no-date values included. */
  const MEASURES = [
    // No journal date: CELLAR's document date is the notification date.
    { code: 'HUN_202607957', doc: '2026-10-21', journal: '1001-01-01', notified: '2026-10-21' },
    { code: 'BEL_202402838', doc: '2024-05-17', journal: '2024-05-17', notified: '2024-05-29' },
    { code: 'ITA_202405823', doc: '2024-10-01', journal: '2024-10-01+02:00', notified: undefined },
    { code: 'IRL_100001', doc: '1001-01-01', journal: '1002-02-02', notified: '1001-01-01' },
    { code: 'NLD_100002', doc: '2023-02-01', journal: undefined, notified: undefined },
  ];

  /** CELLAR's page rows: each date only where the query asks for it, placeholders unfiltered. */
  const cellar = async (q: string): Promise<Row[]> => {
    if (isResolutionQuery(q)) return resolveRowsFor(q, [makeResolveBinding(NIS2_WORK_URI)]);
    if (isSummaryQuery(q)) return [];
    const row = (code: string, doc: string, journal?: string, notified?: string): Row => ({
      ...datedRow({
        relatedWork: `${CELLAR}${code}`,
        direction: 'incoming',
        relatedCelex: code,
        date: doc,
      }),
      ...(journal ? { publicationDateMin: { type: 'literal', value: journal } } : {}),
      ...(notified ? { notificationDateMin: { type: 'literal', value: notified } } : {}),
    });
    if (q.includes('cdm:measure_national_implementing_implements_resource_legal')) {
      return MEASURES.map((m) =>
        row(
          `72022L2555${m.code}`,
          m.doc,
          q.includes(JOURNAL_PREDICATE) ? m.journal : undefined,
          m.notified,
        ),
      );
    }
    // A stray binding on another type must not reach its row.
    return q.includes('cdm:work_cites_work') ? [row('32024R0001', '2024-02-01', '2024-02-02')] : [];
  };

  it('carries the national journal date as publication_date, absent for CELLAR’s no-date values, leaving the other dates as they were', async () => {
    mockQuery.mockImplementation(cellar);
    const result = await runToolContract(eurlex_get_relations, {
      celex_number: '32022L2555',
      relation_types: ['national_transposition', 'cites'],
    });
    expect(result.isError).toBeFalsy();
    // 1 resolve + 2 page queries + 1 summary: the date rides the page query.
    expect(mockQuery).toHaveBeenCalledTimes(4);

    const { relations } = eurlex_get_relations.output.parse(result.structuredContent);
    const dates = (celex: string) => {
      const found = relations.find((r) => r.related_celex_number === celex);
      return [found?.related_date, found?.publication_date, found?.notification_date];
    };
    expect(dates('72022L2555HUN_202607957')).toEqual(['2026-10-21', undefined, '2026-10-21']);
    expect(dates('72022L2555BEL_202402838')).toEqual(['2024-05-17', '2024-05-17', '2024-05-29']);
    expect(dates('72022L2555ITA_202405823')).toEqual(['2024-10-01', '2024-10-01', undefined]);
    expect(dates('72022L2555IRL_100001')).toEqual([undefined, undefined, undefined]);
    expect(dates('72022L2555NLD_100002')).toEqual(['2023-02-01', undefined, undefined]);
    expect(dates('32024R0001')).toEqual(['2024-02-01', undefined, undefined]);

    const text = contentText(result);
    expect(text).toContain(
      `(${CELLAR}72022L2555BEL_202402838) — member state BEL · 2024-05-17 · published 2024-05-17 · notified 2024-05-29\n`,
    );
    expect(text).toContain(
      `(${CELLAR}72022L2555HUN_202607957) — member state HUN · 2026-10-21 · notified 2026-10-21\n`,
    );
    expect(text.match(/published/g)).toHaveLength(2);
    expect(readCommonMark(text)).toContain('published 2024-10-01');
  });

  it('joins the journal date outside the paged subquery, filtering no-date values before MIN, on national_transposition alone', async () => {
    mockQuery.mockImplementation(cellar);
    await runToolContract(eurlex_get_relations, {
      celex_number: '32022L2555',
      relation_types: ['national_transposition', 'cites'],
    });
    const [measures = '', cites = ''] = ['measure_national_implementing_implements', 'cites_work']
      .map((marker) => pageQueries().find((q) => q.includes(marker)))
      .map((q) => q ?? '');
    const paged = measures.lastIndexOf('OFFSET 0 }');
    expect(paged).toBeGreaterThan(0);
    expect(measures.slice(0, paged)).not.toContain(JOURNAL_PREDICATE);
    expect(measures.slice(paged)).toContain(
      `OPTIONAL {\n    ?relatedWork ${JOURNAL_PREDICATE} ?publicationDate .\n    FILTER(STR(?publicationDate) NOT IN ("1001-01-01", "1002-02-02"))\n  }`,
    );
    expect(measures).toContain('(MIN(STR(?publicationDate)) AS ?publicationDateMin)');
    expect(cites).toContain('cdm:work_cites_work');
    expect(cites).not.toContain(JOURNAL_PREDICATE);
  });

  it('says when related_date and latest_date can be the notification date', () => {
    const { relations, transposition_summary } = eurlex_get_relations.output.shape;
    const row = relations.element.shape;
    const entry = transposition_summary.unwrap().shape.by_member_state.element.shape;
    expect(row.related_date.description).toContain('publication_date');
    expect(row.related_date.description).toMatch(/no journal date.*notification_date/);
    expect(entry.latest_date.description).toMatch(/no journal date.*notification date/);
    expect(row.publication_date.description).toContain('1001-01-01');
  });
});

// --- CELLAR failures carry this tool's own recovery ---

describe('eurlex_get_relations CELLAR failures', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockMaxResults = 100;
  });

  it.each([
    [
      'sparql_error',
      JsonRpcErrorCode.ValidationError,
      () =>
        validationError('CELLAR SPARQL error: Virtuoso 37000 Error SQ156: compiler error', {
          reason: 'sparql_error',
          retryable: false,
        }),
    ],
    [
      'sparql_timeout',
      JsonRpcErrorCode.ServiceUnavailable,
      () =>
        serviceUnavailable('CELLAR SPARQL query timed out on Virtuoso', {
          reason: 'sparql_timeout',
          retryable: false,
        }),
    ],
  ])('fails %s with recovery naming relation_types', async (reason, code, failure) => {
    mockQuery.mockRejectedValue(failure());

    const result = await runToolContract(eurlex_get_relations, { celex_number: '32016R0679' });

    expect(result.isError).toBe(true);
    const error = (
      result.structuredContent as {
        error: { code: number; data: { reason: string; recovery?: { hint?: string } } };
      }
    ).error;
    expect(error.code).toBe(code);
    expect(error.data.reason).toBe(reason);
    const hint = error.data.recovery?.hint ?? '';
    expect(hint).toContain('relation_types');
    expect(hint).toBe(eurlex_get_relations.errors?.find((e) => e.reason === reason)?.recovery);
    expect(contentText(result)).toContain(hint);
  });
});

// --- #220, #243: sector-6 case-law enrichment (countries, procedure_types, referring_court, case_reference) ---

describe('eurlex_get_relations case-law row enrichment (#220)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockMaxResults = 100;
  });

  const factsFollowUps = () =>
    mockQuery.mock.calls.map((c) => c[0] as string).filter(isFactsFollowUp);

  it('characterizes pre-change non-sector-6 behavior: zero countries queries and no case-law fields', async () => {
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        amends: [
          datedRow({
            relatedWork: `${CELLAR}act-32024R1689`,
            direction: 'outgoing',
            relatedCelex: '32024R1689',
            date: '2024-06-13',
            title:
              'Regulation (EU) 2024/1689#Not a case#Request for a preliminary ruling from Fake.#Case C-1/24.',
          }),
        ],
        cites: [
          datedRow({
            relatedWork: `${CELLAR}celex-less`,
            direction: 'incoming',
            date: '2025-01-01',
            title:
              'Judgment of the Court of 1 January 2025.#A v B.#Request for a preliminary ruling from Court.#Case C-2/25.',
          }),
        ],
        countries: {
          [`${CELLAR}act-32024R1689`]: ['DEU'],
          [`${CELLAR}celex-less`]: ['FRA'],
        },
      }),
    );

    const result = await runToolContract(eurlex_get_relations, {
      celex_number: '32016R0679',
      relation_types: ['amends', 'cites'],
    });

    expect(result.isError).toBeFalsy();
    expect(factsFollowUps()).toHaveLength(0);
    const structured = eurlex_get_relations.output.parse(result.structuredContent);
    expect(structured.relations).toHaveLength(2);
    for (const row of structured.relations) {
      expect(row).not.toHaveProperty('countries');
      expect(row).not.toHaveProperty('procedure_types');
      expect(row).not.toHaveProperty('referring_court');
      expect(row).not.toHaveProperty('case_reference');
    }
  });

  it('reads the countries and procedure_types of sector-6 rows in one follow-up of those two arms and one label join, on both surfaces (#243)', async () => {
    const ruling = `${CELLAR}62024CJ0312`;
    const appeal = `${CELLAR}62023CJ0001`;
    const act = `${CELLAR}32024R1689`;
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        interpretedBy: [
          datedRow({
            relatedWork: ruling,
            direction: 'incoming',
            relatedCelex: '62024CJ0312',
            date: '2025-12-04',
          }),
          datedRow({
            relatedWork: appeal,
            direction: 'incoming',
            relatedCelex: '62023CJ0001',
            date: '2024-01-11',
          }),
        ],
        cites: [
          datedRow({
            relatedWork: act,
            direction: 'incoming',
            relatedCelex: '32024R1689',
            date: '2024-06-13',
          }),
        ],
        countries: { [ruling]: ['BGR'], [act]: ['LUX'] },
        procedureTypes: {
          [ruling]: ['Reference for a preliminary ruling'],
          [appeal]: ['Appeal - unfounded', 'Action for annulment'],
          [act]: ['Action for annulment'],
        },
      }),
    );

    const result = await runToolContract(eurlex_get_relations, {
      celex_number: '32016R0679',
      relation_types: ['interpreted_by', 'cites'],
    });

    expect(result.isError).toBeFalsy();
    const [followUp = '', ...more] = factsFollowUps();
    expect(more).toEqual([]);
    expect(factsRead(followUp)).toEqual(['countries', 'procedure_types']);
    expect(followUp.match(/skos:prefLabel/g)).toHaveLength(1);
    expect(followUp).toContain(`VALUES ?work { <${ruling}> <${appeal}> }`);

    const rows = eurlex_get_relations.output.parse(result.structuredContent).relations;
    const byCelex = (celex: string) => rows.find((r) => r.related_celex_number === celex);
    expect(byCelex('62024CJ0312')).toMatchObject({
      countries: ['BGR'],
      procedure_types: ['Reference for a preliminary ruling'],
    });
    // An appeal lists the action appealed, sorted; with no country recorded, none is shown.
    expect(byCelex('62023CJ0001')).toMatchObject({
      procedure_types: ['Action for annulment', 'Appeal - unfounded'],
    });
    expect(byCelex('62023CJ0001')).not.toHaveProperty('countries');
    expect(byCelex('32024R1689')).not.toHaveProperty('procedure_types');

    const read = readCommonMark(contentText(result));
    expect(read).toContain('procedure types: Reference for a preliminary ruling');
    expect(read).toContain('procedure types: Action for annulment; Appeal - unfounded');
    expect(read.match(/procedure types:/g)).toHaveLength(2);
  });

  const POLISH_TITLE =
    'Judgment of the Court (Grand Chamber) of 24 March 2026.#MJ v AA.#Request for a preliminary ruling from the Sąd Rejonowy Poznań - Stare Miasto w Poznaniu.#Reference for a preliminary ruling – Rule of law.#Case C-521/21.';
  const DIRECT_ACTION_TITLE =
    'Judgment of the General Court (Third Chamber) of 12 February 2025.#Example Corp v European Commission.#Competition – State aid.#Case T-100/22.';

  it('enriches every sector-6 relation row across cites, interpreted_by, interprets, and legal_basis while keeping related_title and deduplicating country lookups', async () => {
    const polishWork = `${CELLAR}62021CJ0521`;
    const directWork = `${CELLAR}62022TJ0100`;
    const sparseWork = `${CELLAR}62015CJ0042`;
    const legalBasisCaseWork = `${CELLAR}62008CA0278`;
    const actWork = `${CELLAR}32016R0679`;
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(`${CELLAR}62019CJ0791`)],
        cites: [
          datedRow({
            relatedWork: polishWork,
            direction: 'incoming',
            relatedCelex: '62021CJ0521',
            date: '2026-03-24',
            title: POLISH_TITLE,
          }),
          datedRow({
            relatedWork: directWork,
            direction: 'outgoing',
            relatedCelex: '62022TJ0100',
            date: '2025-02-12',
            title: DIRECT_ACTION_TITLE,
          }),
          datedRow({
            relatedWork: actWork,
            direction: 'outgoing',
            relatedCelex: '32016R0679',
            date: '2016-04-27',
            title: 'Regulation (EU) 2016/679',
          }),
        ],
        interpretedBy: [
          // Same work URI appearing in a second relation type must be queried once.
          datedRow({
            relatedWork: polishWork,
            direction: 'incoming',
            relatedCelex: '62021CJ0521',
            date: '2026-03-24',
            title: POLISH_TITLE,
          }),
        ],
        interprets: [
          // Sector-6 row with no English title and only OP_DATPRO in countries.
          datedRow({
            relatedWork: sparseWork,
            direction: 'outgoing',
            relatedCelex: '62015CJ0042',
            date: '2016-05-01',
          }),
        ],
        legalBasis: [
          datedRow({
            relatedWork: legalBasisCaseWork,
            direction: 'outgoing',
            relatedCelex: '62008CA0278',
            date: '2008-09-01',
            title: 'Plain title without hash segments',
          }),
        ],
        countries: {
          [polishWork]: ['POL'],
          [directWork]: ['FRA', 'DEU'],
          [sparseWork]: ['OP_DATPRO'],
          [legalBasisCaseWork]: ['BEL', 'OP_DATPRO'],
          [actWork]: ['LUX'],
        },
      }),
    );

    const result = await runToolContract(eurlex_get_relations, {
      celex_number: '62019CJ0791',
      relation_types: ['cites', 'interpreted_by', 'interprets', 'legal_basis'],
      limit: 100,
    });

    expect(result.isError).toBeFalsy();
    // Exactly one batched countries query, containing the four distinct sector-6 URIs only.
    const cQueries = factsFollowUps();
    expect(cQueries).toHaveLength(1);
    const keyed = [...(cQueries[0] ?? '').matchAll(/<([^>]+)>/g)].map(([, uri]) => uri);
    expect(keyed).toEqual([polishWork, directWork, sparseWork, legalBasisCaseWork]);
    expect(cQueries[0]).not.toContain(actWork);

    const structured = eurlex_get_relations.output.parse(result.structuredContent);
    const byKey = (type: string, celex: string) =>
      structured.relations.find(
        (r) => r.relation_type === type && r.related_celex_number === celex,
      );

    expect(byKey('cites', '62021CJ0521')).toMatchObject({
      related_title: POLISH_TITLE,
      countries: ['POL'],
      referring_court: 'Sąd Rejonowy Poznań - Stare Miasto w Poznaniu',
      case_reference: 'Case C-521/21.',
    });
    expect(byKey('interpreted_by', '62021CJ0521')).toMatchObject({
      related_title: POLISH_TITLE,
      countries: ['POL'],
      referring_court: 'Sąd Rejonowy Poznań - Stare Miasto w Poznaniu',
      case_reference: 'Case C-521/21.',
    });
    // Direct action has countries + case_reference, no referring_court.
    const directRow = byKey('cites', '62022TJ0100');
    expect(directRow).toMatchObject({
      related_title: DIRECT_ACTION_TITLE,
      countries: ['DEU', 'FRA'],
      case_reference: 'Case T-100/22.',
    });
    expect(directRow).not.toHaveProperty('referring_court');

    // Sparse sector-6 row with only OP_DATPRO and no title omits all three fields.
    const sparseRow = byKey('interprets', '62015CJ0042');
    expect(sparseRow).toBeDefined();
    expect(sparseRow).not.toHaveProperty('countries');
    expect(sparseRow).not.toHaveProperty('referring_court');
    expect(sparseRow).not.toHaveProperty('case_reference');

    // legal_basis sector-6 row with plain title gets countries (OP_DATPRO dropped) and no parsed fields.
    const lbRow = byKey('legal_basis', '62008CA0278');
    expect(lbRow).toMatchObject({ countries: ['BEL'] });
    expect(lbRow).not.toHaveProperty('referring_court');
    expect(lbRow).not.toHaveProperty('case_reference');

    // Non-sector-6 row in same page gets none of the case-law fields.
    const actRow = byKey('cites', '32016R0679');
    expect(actRow).toBeDefined();
    expect(actRow).not.toHaveProperty('countries');
    expect(actRow).not.toHaveProperty('referring_court');
    expect(actRow).not.toHaveProperty('case_reference');

    // Format parity: all three fields appear in content[] and round-trip through CommonMark.
    const text = contentText(result);
    const parsedMd = readCommonMark(text);
    expect(parsedMd).toContain('countries: POL');
    expect(parsedMd).toContain('referring court: Sąd Rejonowy Poznań - Stare Miasto w Poznaniu');
    expect(parsedMd).toContain('case reference: Case C-521/21.');
    expect(parsedMd).toContain('countries: DEU, FRA');
    expect(parsedMd).toContain('case reference: Case T-100/22.');
    expect(parsedMd).toContain('countries: BEL');
  });

  it('degrades gracefully on CELLAR facts failure: keeps rows and parsed title fields, omits countries and procedure_types, and composes notice cleanly with provisions and pagination notices', async () => {
    const polishWork = `${CELLAR}62021CJ0521`;
    const sentinelWork = `${CELLAR}62020CJ0001`;
    const route = routeQuery({
      resolve: [makeResolveBinding(GDPR_WORK_URI)],
      interpretedBy: [
        datedRow({
          relatedWork: polishWork,
          direction: 'incoming',
          relatedCelex: '62021CJ0521',
          date: '2026-03-24',
          title: POLISH_TITLE,
        }),
        datedRow({
          relatedWork: sentinelWork,
          direction: 'incoming',
          relatedCelex: '62020CJ0001',
          date: '2020-01-01',
        }),
      ],
      countries: { [polishWork]: ['POL'] },
      procedureTypes: { [polishWork]: ['Reference for a preliminary ruling'] },
    });
    mockQuery.mockImplementation(async (q: string) => {
      if (isFactsFollowUp(q)) {
        throw serviceUnavailable('CELLAR SPARQL query timed out on Virtuoso', {
          reason: 'sparql_timeout',
          retryable: true,
        });
      }
      if (isProvisionsQuery(q)) {
        throw serviceUnavailable('CELLAR SPARQL query timed out on Virtuoso', {
          reason: 'sparql_timeout',
          retryable: false,
        });
      }
      return route(q);
    });

    const result = await runToolContract(eurlex_get_relations, {
      celex_number: '32016R0679',
      relation_types: ['interpreted_by'],
      limit: 1,
    });

    expect(result.isError).toBeFalsy();
    const structured = eurlex_get_relations.output.parse(result.structuredContent);
    expect(structured.has_more).toBe(true);
    expect(structured.relations).toHaveLength(1);
    expect(structured.relations[0]).toMatchObject({
      related_celex_number: '62021CJ0521',
      related_title: POLISH_TITLE,
      referring_court: 'Sąd Rejonowy Poznań - Stare Miasto w Poznaniu',
      case_reference: 'Case C-521/21.',
    });
    expect(structured.relations[0]).not.toHaveProperty('countries');
    expect(structured.relations[0]).not.toHaveProperty('procedure_types');
    // The facts query must be keyed only on the kept page row, never the sentinel row.
    expect(factsFollowUps()[0]).toContain(polishWork);
    expect(factsFollowUps()[0]).not.toContain(sentinelWork);

    const notice = (result.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).toContain('CELLAR did not return the provisions of interpreted_by');
    expect(notice).toContain(
      'CELLAR did not return the countries and procedure_types of case-law rows; those rows are listed without them.',
    );
    expect(notice).toContain('offset=1');
    expect(contentText(result)).toContain(notice);
  });

  it('serves the same page with both facts once the follow-up answers', async () => {
    const ruling = `${CELLAR}62024CJ0312`;
    const route = routeQuery({
      resolve: [makeResolveBinding(GDPR_WORK_URI)],
      interpretedBy: [
        datedRow({
          relatedWork: ruling,
          direction: 'incoming',
          relatedCelex: '62024CJ0312',
          date: '2025-12-04',
        }),
      ],
      countries: { [ruling]: ['BGR'] },
      procedureTypes: { [ruling]: ['Reference for a preliminary ruling'] },
    });
    mockQuery.mockImplementation(route);

    const result = await runToolContract(eurlex_get_relations, {
      celex_number: '32016R0679',
      relation_types: ['interpreted_by'],
    });

    const structured = eurlex_get_relations.output.parse(result.structuredContent);
    expect(structured.relations[0]).toMatchObject({
      countries: ['BGR'],
      procedure_types: ['Reference for a preliminary ruling'],
    });
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(contentText(result)).not.toContain('procedure_types of case-law rows');
  });

  it('rethrows caller abort, RequestCancelled McpError, and non-McpError failures from the facts follow-up', async () => {
    const route = routeQuery({
      resolve: [makeResolveBinding(GDPR_WORK_URI)],
      cites: [
        datedRow({
          relatedWork: `${CELLAR}62021CJ0521`,
          direction: 'incoming',
          relatedCelex: '62021CJ0521',
          date: '2026-03-24',
        }),
      ],
    });
    const input = eurlex_get_relations.input.parse({
      celex_number: '32016R0679',
      relation_types: ['cites'],
    });

    // 1. Caller AbortSignal aborted during the facts follow-up.
    const controller = new AbortController();
    mockQuery.mockImplementation(async (q: string) => {
      if (!isFactsFollowUp(q)) return route(q);
      controller.abort();
      throw serviceUnavailable('CELLAR SPARQL request aborted', { reason: 'sparql_timeout' });
    });
    await expect(
      eurlex_get_relations.handler(
        input,
        createMockContext({ errors: eurlex_get_relations.errors, signal: controller.signal }),
      ),
    ).rejects.toThrow('aborted');

    // 2. McpError with JsonRpcErrorCode.RequestCancelled even if signal wasn't flipped locally.
    mockQuery.mockImplementation(async (q: string) => {
      if (isFactsFollowUp(q)) {
        throw new McpError(JsonRpcErrorCode.RequestCancelled, 'Request cancelled by caller');
      }
      return route(q);
    });
    await expect(
      eurlex_get_relations.handler(
        input,
        createMockContext({ errors: eurlex_get_relations.errors }),
      ),
    ).rejects.toThrow('Request cancelled by caller');

    // 3. Non-McpError programmer failure.
    mockQuery.mockImplementation(async (q: string) => {
      if (isFactsFollowUp(q)) throw new TypeError('unexpected binding shape');
      return route(q);
    });
    await expect(
      eurlex_get_relations.handler(
        input,
        createMockContext({ errors: eurlex_get_relations.errors }),
      ),
    ).rejects.toThrow('unexpected binding shape');
  });

  it('escapes hostile Markdown in countries, procedure_types, referring_court, and case_reference in format() and passes format parity lint', () => {
    const hostileCourt = 'Sąd *Rejonowy* _Poznań_ [1](http://e.test) \\ `x`';
    const hostileRef = 'Case *C-521/21*_[1].';
    const hostileProcedure = 'Appeal - *unfounded* [x](http://e.test) `y`';
    const rendered = (
      eurlex_get_relations.format!({
        celex_number: '62019CJ0791',
        work_uri: `${CELLAR}62019CJ0791`,
        relations: [
          {
            relation_type: 'cites',
            direction: 'incoming',
            related_work_uri: `${CELLAR}62021CJ0521`,
            related_celex_number: '62021CJ0521',
            related_date: '2026-03-24',
            related_title: POLISH_TITLE,
            countries: ['POL', 'EFTA_SUC'],
            procedure_types: ['Action for annulment', hostileProcedure],
            referring_court: hostileCourt,
            case_reference: hostileRef,
          },
        ],
        total: 1,
        offset: 0,
        has_more: false,
        requested_relation_types: ['cites'],
        empty_relation_types: [],
      })[0] as { text: string }
    ).text;

    const read = readCommonMark(rendered);
    expect(read).toContain('countries: POL, EFTA_SUC');
    expect(read).toContain(`procedure types: Action for annulment; ${hostileProcedure}`);
    expect(read).toContain(`referring court: ${hostileCourt}`);
    expect(read).toContain(`case reference: ${hostileRef}`);

    const report = validateDefinitions({ tools: [eurlex_get_relations] });
    const parityDiagnostics = [...report.errors, ...report.warnings].filter((d) =>
      d.rule.startsWith('format-parity'),
    );
    expect(parityDiagnostics).toEqual([]);
  });
});

// --- #277: consolidated text empty-page base-act notice ---

describe('eurlex_get_relations consolidated base-act notice (#277)', () => {
  const CONS_GDPR_URI = `${CELLAR}5f2552c2-cc45-11e6-ad7c-01aa75ed71a1`;
  const CONS_TREATY_URI = `${CELLAR}66ce74de-866e-44e1-9b28-f32e1827bf8c`;
  const CONS_AGREEMENT_URI = `${CELLAR}7990e7a3-6885-11ea-b735-01aa75ed71a1`;

  beforeEach(() => {
    mockQuery.mockReset();
    mockMaxResults = 100;
  });

  const textOf = (result: { content: unknown[] }) =>
    result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

  it('names the base act via cdm:act_consolidated_based_on_resource_legal on filtered and unfiltered empty first pages, without widening advice', async () => {
    for (const extra of [{ relation_types: ['interpreted_by'] }, {}] as Array<{
      relation_types?: string[];
    }>) {
      mockQuery.mockReset();
      mockQuery.mockImplementation(
        routeQuery({ resolve: [makeResolveBinding(CONS_GDPR_URI)], baseAct: '32016R0679' }),
      );
      const result = await runToolContract(eurlex_get_relations, {
        celex_number: '02016R0679-20160504',
        ...extra,
      });
      expect(result.isError).not.toBe(true);
      const page = eurlex_get_relations.output.parse(result.structuredContent);
      expect(page.relations).toEqual([]);
      expect(page.total).toBe(0);
      const notice = (result.structuredContent as { notice?: string }).notice;
      expect(notice).toContain('02016R0679-20160504');
      expect(notice).toContain('consolidated text');
      expect(notice).toContain('32016R0679');
      expect(notice).not.toContain('Try other relation_types');
      expect(notice).not.toContain('has no CDM relations of any type');
      expect(readCommonMark(textOf(result))).toContain(notice);

      const baseCalls = mockQuery.mock.calls.filter((c) => isConsolidatedBaseQuery(c[0] as string));
      expect(baseCalls).toHaveLength(1);
      expect(baseCalls[0]?.[0]).toContain(
        `<${CONS_GDPR_URI}> cdm:act_consolidated_based_on_resource_legal ?baseWork .`,
      );
      expect(baseCalls[0]?.[2]).toEqual({ timeoutMs: BEST_EFFORT_READ_TIMEOUT_MS });
      // Filtered: 1 resolve + 1 traversal + 1 base-act = 3.
      // Unfiltered: 1 resolve + 23 relation types + 1 transposition summary + 1 base-act = 26.
      const expectedTotal = extra.relation_types ? 3 : 1 + RELATION_TYPES.length + 1 + 1;
      expect(mockQuery).toHaveBeenCalledTimes(expectedTotal);
    }
  });

  it('overrides article, member_states, and related_sectors filter notices on an empty first page for a consolidated text', async () => {
    const cases: Array<Record<string, unknown>> = [
      { relation_types: ['interpreted_by'], article: '82' },
      { relation_types: ['national_transposition'], member_states: ['DEU'] },
      { relation_types: ['interpreted_by'], related_sectors: ['6'] },
    ];
    for (const input of cases) {
      mockQuery.mockReset();
      mockQuery.mockImplementation(
        routeQuery({ resolve: [makeResolveBinding(CONS_GDPR_URI)], baseAct: '32016R0679' }),
      );
      const result = await runToolContract(eurlex_get_relations, {
        celex_number: '02016R0679-20160504',
        ...input,
      });
      const notice = (result.structuredContent as { notice?: string }).notice;
      expect(notice).toContain('32016R0679');
      expect(notice).toContain('consolidated text');
      expect(notice).not.toContain('Name another article');
      expect(notice).not.toContain('Name other member states');
      expect(notice).not.toContain('Name other sectors');
      expect(
        mockQuery.mock.calls.filter((c) => isUnannotatedCountQuery(c[0] as string)),
      ).toHaveLength(0);
    }
  });

  it('follows cdm:act_consolidated_based_on_resource_legal across sectors (never string-derived)', async () => {
    for (const [celex, workUri, baseAct] of [
      ['02003T0000-20040501', CONS_TREATY_URI, '12003T/TXT'],
      ['02006A0901(01)-20090301', CONS_AGREEMENT_URI, '22006A0901(01)'],
    ] as const) {
      mockQuery.mockReset();
      mockQuery.mockImplementation(routeQuery({ resolve: [makeResolveBinding(workUri)], baseAct }));
      const result = await runToolContract(eurlex_get_relations, {
        celex_number: celex,
        relation_types: ['interpreted_by'],
      });
      const notice = (result.structuredContent as { notice?: string }).notice;
      expect(notice).toContain(baseAct);
      expect(readCommonMark(textOf(result))).toContain(baseAct);
    }
  });

  it('resolves base act for consolidated work_uri inputs (alias, incoming bare URI, and outgoing-only bare URI)', async () => {
    // 1. resource/celex alias URI
    mockQuery.mockImplementation(
      routeQuery({ resolve: [makeResolveBinding(CONS_GDPR_URI)], baseAct: '32016R0679' }),
    );
    const aliasResult = await runToolContract(eurlex_get_relations, {
      work_uri: 'http://publications.europa.eu/resource/celex/02016R0679-20160504',
      relation_types: ['interpreted_by'],
    });
    expect((aliasResult.structuredContent as { notice?: string }).notice).toContain('32016R0679');

    // 2. Bare CELLAR work URI with incoming relation_types
    mockQuery.mockReset();
    mockQuery.mockImplementation(
      routeQuery({
        sourceCelex: [makeSourceCelexBinding('02016R0679-20160504')],
        baseAct: '32016R0679',
      }),
    );
    const bareIncoming = await runToolContract(eurlex_get_relations, {
      work_uri: CONS_GDPR_URI,
      relation_types: ['interpreted_by'],
    });
    const bareIncomingNotice = (bareIncoming.structuredContent as { notice?: string }).notice;
    expect(bareIncomingNotice).toContain('32016R0679');
    expect(bareIncomingNotice).not.toContain('not checked for existence');

    // 3. Bare CELLAR work URI with outgoing-only relation_types (celex_number stays omitted)
    mockQuery.mockReset();
    mockQuery.mockImplementation(
      routeQuery({
        sourceCelex: [makeSourceCelexBinding('02016R0679-20160504')],
        baseAct: '32016R0679',
      }),
    );
    const bareOutgoing = await runToolContract(eurlex_get_relations, {
      work_uri: CONS_GDPR_URI,
      relation_types: ['amends'],
    });
    expect(bareOutgoing.structuredContent).not.toHaveProperty('celex_number');
    const bareOutgoingNotice = (bareOutgoing.structuredContent as { notice?: string }).notice;
    expect(bareOutgoingNotice).toContain('32016R0679');
    expect(bareOutgoingNotice).not.toContain('not checked for existence');
  });

  it('degrades cleanly when base link is missing or lookup fails with a CELLAR error, and propagates abort/RequestCancelled/non-McpError', async () => {
    // 1. Missing base link / CELEX
    mockQuery.mockImplementation(routeQuery({ resolve: [makeResolveBinding(CONS_GDPR_URI)] }));
    const missing = await runToolContract(eurlex_get_relations, {
      celex_number: '02016R0679-20160504',
      relation_types: ['interpreted_by'],
    });
    expect(missing.isError).not.toBe(true);
    const missingNotice = (missing.structuredContent as { notice?: string }).notice;
    expect(missingNotice).toContain('consolidated text');
    expect(missingNotice).toContain('no base-act CELEX is recorded');
    expect(missingNotice).not.toContain('Try other relation_types');

    // 2. Best-effort CELLAR failure (never claims none is recorded)
    mockQuery.mockReset();
    const baseRoute = routeQuery({ resolve: [makeResolveBinding(CONS_GDPR_URI)] });
    mockQuery.mockImplementation(async (q: string) => {
      if (isConsolidatedBaseQuery(q)) throw serviceUnavailable('CELLAR timeout');
      return baseRoute(q);
    });
    const degraded = await runToolContract(eurlex_get_relations, {
      celex_number: '02016R0679-20160504',
      relation_types: ['interpreted_by'],
    });
    expect(degraded.isError).not.toBe(true);
    const degradedNotice = (degraded.structuredContent as { notice?: string }).notice;
    expect(degradedNotice).toContain('consolidated text');
    expect(degradedNotice).toContain('CELLAR did not return its base-act CELEX');
    expect(degradedNotice).not.toContain('no base-act CELEX is recorded');

    // 3. Caller abort propagates
    const controller = new AbortController();
    mockQuery.mockImplementation(async (q: string) => {
      if (isConsolidatedBaseQuery(q)) {
        controller.abort();
        throw serviceUnavailable('aborted');
      }
      return baseRoute(q);
    });
    await expect(
      eurlex_get_relations.handler(
        eurlex_get_relations.input.parse({
          celex_number: '02016R0679-20160504',
          relation_types: ['interpreted_by'],
        }),
        createMockContext({ errors: eurlex_get_relations.errors, signal: controller.signal }),
      ),
    ).rejects.toThrow('aborted');

    // 4. RequestCancelled propagates
    mockQuery.mockImplementation(async (q: string) => {
      if (isConsolidatedBaseQuery(q)) {
        throw new McpError(JsonRpcErrorCode.RequestCancelled, 'cancelled');
      }
      return baseRoute(q);
    });
    await expect(
      eurlex_get_relations.handler(
        eurlex_get_relations.input.parse({
          celex_number: '02016R0679-20160504',
          relation_types: ['interpreted_by'],
        }),
        createMockContext({ errors: eurlex_get_relations.errors }),
      ),
    ).rejects.toThrow('cancelled');

    // 5. Non-McpError propagates
    mockQuery.mockImplementation(async (q: string) => {
      if (isConsolidatedBaseQuery(q)) throw new TypeError('unexpected');
      return baseRoute(q);
    });
    await expect(
      eurlex_get_relations.handler(
        eurlex_get_relations.input.parse({
          celex_number: '02016R0679-20160504',
          relation_types: ['interpreted_by'],
        }),
        createMockContext({ errors: eurlex_get_relations.errors }),
      ),
    ).rejects.toThrow('unexpected');
  });

  it('sends zero base-act queries for non-consolidated works or consolidated offset > 0, and stays off non-empty consolidated pages', async () => {
    // Non-consolidated work
    mockQuery.mockImplementation(routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)] }));
    const nonCons = await runToolContract(eurlex_get_relations, {
      celex_number: '32016R0679',
      relation_types: ['interpreted_by'],
    });
    expect(mockQuery.mock.calls.filter((c) => isConsolidatedBaseQuery(c[0] as string))).toEqual([]);
    expect((nonCons.structuredContent as { notice?: string }).notice).toContain(
      'has no CDM relations of the requested types',
    );

    // Consolidated work at offset > 0
    mockQuery.mockReset();
    mockQuery.mockImplementation(
      routeQuery({ resolve: [makeResolveBinding(CONS_GDPR_URI)], baseAct: '32016R0679' }),
    );
    const later = await runToolContract(eurlex_get_relations, {
      celex_number: '02016R0679-20160504',
      relation_types: ['interpreted_by'],
      offset: 10,
    });
    expect(mockQuery.mock.calls.filter((c) => isConsolidatedBaseQuery(c[0] as string))).toEqual([]);
    expect(later.structuredContent).toHaveProperty(
      'notice',
      'No rows at offset 10. The results may end before this page or nothing may match. Retry with offset 0.',
    );

    // Hypothetical non-empty consolidated first page
    mockQuery.mockReset();
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(CONS_GDPR_URI)],
        baseAct: '32016R0679',
        cites: [
          makeRelationBinding({
            relatedWork: `${CELLAR}some-work`,
            direction: 'outgoing',
            relatedCelex: '32016R0679',
          }),
        ],
      }),
    );
    const nonEmpty = await runToolContract(eurlex_get_relations, {
      celex_number: '02016R0679-20160504',
      relation_types: ['cites'],
    });
    expect((nonEmpty.structuredContent as { total: number }).total).toBe(1);
    expect(nonEmpty.structuredContent).not.toHaveProperty('notice');
  });
});

// --- #281: unannotated interpreting rulings count under article filter ---

describe('eurlex_get_relations unannotated interpreting rulings count (#281)', () => {
  const RULINGS_82 = ['62024CJ0526', '62022CJ0590'].map((celex) =>
    makeRelationBinding({
      relatedWork: `${CELLAR}ruling-${celex}`,
      direction: 'incoming',
      relatedCelex: celex,
    }),
  );

  beforeEach(() => {
    mockQuery.mockReset();
    mockMaxResults = 100;
  });

  const textOf = (result: { content: unknown[] }) =>
    result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

  it('reports exact unannotated count and both recovery paths on non-empty and empty first pages, with singular grammar for 1', async () => {
    // Non-empty, count = 14
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        interpretedBy: RULINGS_82,
        unannotatedCount: 14,
      }),
    );
    const nonEmpty = await runToolContract(eurlex_get_relations, {
      celex_number: '32016R0679',
      relation_types: ['interpreted_by'],
      article: '82',
    });
    const notice = (nonEmpty.structuredContent as { notice?: string }).notice;
    expect(notice).toBe(
      'interpreted_by lists only the rulings with a recorded provision in Article 82; 14 interpreting rulings CELLAR records no provision for were left out. To list them, drop article with relation_types ["interpreted_by"], or query relation_types ["cites"] with include_citation_paragraphs true and article "82" to find rulings that cite the article.',
    );
    expect(readCommonMark(textOf(nonEmpty))).toContain(notice);

    const countCalls = mockQuery.mock.calls.filter((c) => isUnannotatedCountQuery(c[0] as string));
    expect(countCalls).toHaveLength(1);
    expect(countCalls[0]?.[0]).toContain(
      `?relatedWork cdm:case-law_interpretes_resource_legal <${GDPR_WORK_URI}> .`,
    );
    expect(countCalls[0]?.[0]).toContain(
      'FILTER NOT EXISTS { ?relatedWork cdm:resource_legal_id_celex ?ownCelex',
    );
    expect(countCalls[0]?.[0]).toContain('reference_to_modified_location');
    expect(countCalls[0]?.[2]).toEqual({ timeoutMs: BEST_EFFORT_READ_TIMEOUT_MS });

    // Non-empty, singular count = 1
    mockQuery.mockReset();
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        interpretedBy: RULINGS_82,
        unannotatedCount: 1,
      }),
    );
    const singular = await runToolContract(eurlex_get_relations, {
      celex_number: '32016R0679',
      relation_types: ['interpreted_by'],
      article: '82',
    });
    expect((singular.structuredContent as { notice?: string }).notice).toContain(
      '1 interpreting ruling CELLAR records no provision for was left out.',
    );

    // Empty first page, count = 14
    mockQuery.mockReset();
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        unannotatedCount: 14,
      }),
    );
    const empty = await runToolContract(eurlex_get_relations, {
      celex_number: '32016R0679',
      relation_types: ['interpreted_by'],
      article: '170',
    });
    expect((empty.structuredContent as { notice?: string }).notice).toBe(
      'No interpreted_by rulings with a recorded provision in Article 170 were found for 32016R0679; 14 interpreting rulings CELLAR records no provision for were left out. Name another article, drop article with relation_types ["interpreted_by"] to list every interpreting ruling, or query relation_types ["cites"] with include_citation_paragraphs true and article "170" to find rulings that cite the article.',
    );
  });

  it('omits the cites suggestion when cites with include_citation_paragraphs true is already requested', async () => {
    // Non-empty interpreted_by + cites with include_citation_paragraphs: true
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        interpretedBy: RULINGS_82,
        unannotatedCount: 14,
      }),
    );
    const nonEmpty = await runToolContract(eurlex_get_relations, {
      celex_number: '32016R0679',
      relation_types: ['interpreted_by', 'cites'],
      include_citation_paragraphs: true,
      article: '82',
    });
    const nonEmptyNotice = (nonEmpty.structuredContent as { notice?: string }).notice ?? '';
    expect(nonEmptyNotice).toContain(
      'interpreted_by lists only the rulings with a recorded provision in Article 82; 14 interpreting rulings CELLAR records no provision for were left out. To list them, drop article with relation_types ["interpreted_by"].',
    );
    expect(nonEmptyNotice).not.toContain('query relation_types ["cites"]');

    // Empty interpreted_by + cites with include_citation_paragraphs: true
    mockQuery.mockReset();
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        unannotatedCount: 14,
      }),
    );
    const empty = await runToolContract(eurlex_get_relations, {
      celex_number: '32016R0679',
      relation_types: ['interpreted_by', 'cites'],
      include_citation_paragraphs: true,
      article: '170',
    });
    const emptyNotice = (empty.structuredContent as { notice?: string }).notice ?? '';
    expect(emptyNotice).toContain(
      'No interpreted_by rulings with a recorded provision in Article 170 were found for 32016R0679; 14 interpreting rulings CELLAR records no provision for were left out. Name another article, or drop article with relation_types ["interpreted_by"] to list every interpreting ruling.',
    );
    expect(emptyNotice).not.toContain('query relation_types ["cites"]');
  });

  it('states no interpreting ruling was left out when unannotatedCount is 0 on both non-empty and empty first pages', async () => {
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        interpretedBy: RULINGS_82,
        unannotatedCount: 0,
      }),
    );
    const nonEmpty = await runToolContract(eurlex_get_relations, {
      celex_number: '32016R0679',
      relation_types: ['interpreted_by'],
      article: '82',
    });
    const nonEmptyNotice = (nonEmpty.structuredContent as { notice?: string }).notice;
    expect(nonEmptyNotice).toBe(
      'interpreted_by lists only the rulings with a recorded provision in Article 82; no interpreting ruling of this work was left out for lacking one.',
    );

    mockQuery.mockReset();
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        unannotatedCount: 0,
      }),
    );
    const empty = await runToolContract(eurlex_get_relations, {
      celex_number: '32016R0679',
      relation_types: ['interpreted_by'],
      article: '170',
    });
    const emptyNotice = (empty.structuredContent as { notice?: string }).notice;
    expect(emptyNotice).toBe(
      'No interpreted_by rulings with a recorded provision in Article 170 were found for 32016R0679; no interpreting ruling was left out for lacking a provision. Name another article, or drop article to list every interpreting ruling.',
    );
  });

  it('degrades to present notice wording on CELLAR error and propagates abort/RequestCancelled/non-McpError', async () => {
    const baseRoute = routeQuery({
      resolve: [makeResolveBinding(GDPR_WORK_URI)],
      interpretedBy: RULINGS_82,
    });
    mockQuery.mockImplementation(async (q: string) => {
      if (isUnannotatedCountQuery(q)) throw serviceUnavailable('CELLAR busy');
      return baseRoute(q);
    });
    const degraded = await runToolContract(eurlex_get_relations, {
      celex_number: '32016R0679',
      relation_types: ['interpreted_by'],
      article: '82',
    });
    expect(degraded.isError).not.toBe(true);
    expect((degraded.structuredContent as { notice?: string }).notice).toBe(
      'interpreted_by lists only the rulings with a recorded provision in Article 82; rulings CELLAR records no provision for are left out.',
    );

    // Caller abort propagates
    const controller = new AbortController();
    mockQuery.mockImplementation(async (q: string) => {
      if (isUnannotatedCountQuery(q)) {
        controller.abort();
        throw serviceUnavailable('aborted');
      }
      return baseRoute(q);
    });
    await expect(
      eurlex_get_relations.handler(
        eurlex_get_relations.input.parse({
          celex_number: '32016R0679',
          relation_types: ['interpreted_by'],
          article: '82',
        }),
        createMockContext({ errors: eurlex_get_relations.errors, signal: controller.signal }),
      ),
    ).rejects.toThrow('aborted');

    // RequestCancelled propagates
    mockQuery.mockImplementation(async (q: string) => {
      if (isUnannotatedCountQuery(q)) {
        throw new McpError(JsonRpcErrorCode.RequestCancelled, 'cancelled');
      }
      return baseRoute(q);
    });
    await expect(
      eurlex_get_relations.handler(
        eurlex_get_relations.input.parse({
          celex_number: '32016R0679',
          relation_types: ['interpreted_by'],
          article: '82',
        }),
        createMockContext({ errors: eurlex_get_relations.errors }),
      ),
    ).rejects.toThrow('cancelled');

    // Non-McpError propagates
    mockQuery.mockImplementation(async (q: string) => {
      if (isUnannotatedCountQuery(q)) throw new TypeError('bad row');
      return baseRoute(q);
    });
    await expect(
      eurlex_get_relations.handler(
        eurlex_get_relations.input.parse({
          celex_number: '32016R0679',
          relation_types: ['interpreted_by'],
          article: '82',
        }),
        createMockContext({ errors: eurlex_get_relations.errors }),
      ),
    ).rejects.toThrow('bad row');
  });

  it('sends zero count queries on offset > 0, Lisbon treaty CELEXes, cites-only calls, and when article is absent or sector 6 excluded', async () => {
    const cases: Array<{ label: string; input: Record<string, unknown>; resolveUri?: string }> = [
      {
        label: 'offset > 0',
        input: {
          celex_number: '32016R0679',
          relation_types: ['interpreted_by'],
          article: '82',
          offset: 10,
        },
      },
      {
        label: 'Lisbon treaty article 12016E102',
        input: { celex_number: '12016E102', relation_types: ['interpreted_by'], article: '102' },
        resolveUri: `${CELLAR}12016E102`,
      },
      {
        label: 'Lisbon treaty whole text 12016E/TXT',
        input: {
          celex_number: '12016E/TXT',
          relation_types: ['interpreted_by'],
          article: '102',
        },
        resolveUri: `${CELLAR}12016E-TXT`,
      },
      {
        label: 'cites-only with include_citation_paragraphs',
        input: {
          celex_number: '32016R0679',
          relation_types: ['cites'],
          include_citation_paragraphs: true,
          article: '82',
        },
      },
      {
        label: 'article absent',
        input: { celex_number: '32016R0679', relation_types: ['interpreted_by'] },
      },
      {
        label: 'related_sectors excludes 6',
        input: {
          celex_number: '32016R0679',
          relation_types: ['cites', 'interpreted_by'],
          include_citation_paragraphs: true,
          article: '82',
          related_sectors: ['8'],
        },
      },
    ];

    for (const { label, input, resolveUri } of cases) {
      mockQuery.mockReset();
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(resolveUri ?? GDPR_WORK_URI)],
          interpretedBy: RULINGS_82,
          unannotatedCount: 14,
        }),
      );
      const res = await runToolContract(eurlex_get_relations, input);
      expect(res.isError, label).not.toBe(true);
      expect(
        mockQuery.mock.calls.filter((c) => isUnannotatedCountQuery(c[0] as string)),
        label,
      ).toEqual([]);
    }
  });

  // --- #295: consolidated version partial SPARQL replicas ---

  describe('consolidated version partial SPARQL replicas (#295)', () => {
    const BATTERIES_WORK = `${CELLAR}d0065c31-2ce3-11ee-95a2-01aa75ed71a1`;
    const PARTIAL_WORK = `${CELLAR}25ae2154-fe55-11f1-b38b-01aa75ed71a1`;
    const ECB_PARTIAL_WORK = `${CELLAR}700327e1-8af4-437d-bea8-2c575008e4e0`;

    it('consolidated_version uses a two-arm UNION without copyExclusion, falls back related_date to act_consolidated_date, and decodes percent-encoded CELEXes', async () => {
      mockQuery.mockImplementation(async (q: string) => {
        if (isResolutionQuery(q)) return resolveRowsFor(q, [makeResolveBinding(BATTERIES_WORK)]);
        if (q.includes('cdm:act_consolidated_based_on_resource_legal')) {
          return [
            {
              ...makeRelationBinding({
                relatedWork: PARTIAL_WORK,
                direction: 'incoming',
                relatedCelex: '02023R1542-20261111',
              }),
              relatedDateMax: { type: 'literal', value: '2026-11-11' },
              relatedTitleMax: { type: 'literal', value: 'Batteries Regulation' },
            },
            {
              ...makeRelationBinding({
                relatedWork: ECB_PARTIAL_WORK,
                direction: 'incoming',
                relatedCelex: '02014D0029%2801%29-20170822',
              }),
              relatedDateMax: { type: 'literal', value: '2017-08-22' },
            },
          ];
        }
        return [];
      });

      const response = await runToolContract(eurlex_get_relations, {
        celex_number: '32023R1542',
        relation_types: ['consolidated_version'],
      });
      expect(response.isError).toBeFalsy();
      const output = eurlex_get_relations.output.parse(response.structuredContent);
      expect(output.relations).toEqual([
        {
          relation_type: 'consolidated_version',
          direction: 'incoming',
          related_work_uri: PARTIAL_WORK,
          related_celex_number: '02023R1542-20261111',
          related_date: '2026-11-11',
          related_title: 'Batteries Regulation',
        },
        {
          relation_type: 'consolidated_version',
          direction: 'incoming',
          related_work_uri: ECB_PARTIAL_WORK,
          related_celex_number: '02014D0029(01)-20170822',
          related_date: '2017-08-22',
        },
      ]);
      const text = response.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain('02023R1542-20261111');
      expect(text).toContain('02014D0029(01)-20170822');

      const consQuery = mockQuery.mock.calls
        .map((c) => c[0] as string)
        .find((q) => q.includes('cdm:act_consolidated_based_on_resource_legal'))!;
      // Two-arm UNION (direct CELEX or resource/celex/ owl:sameAs) WITHOUT copyExclusion.
      expect(consQuery).toContain('UNION');
      expect(consQuery).toContain('http://publications.europa.eu/resource/celex/');
      expect(consQuery).toContain('OPTIONAL { ?relatedWork cdm:work_date_document ?docDate . }');
      expect(consQuery).toContain(
        'OPTIONAL { ?relatedWork cdm:act_consolidated_date ?consDate . }',
      );
      expect(consQuery).toContain('BIND(COALESCE(STR(?docDate), STR(?consDate)) AS ?relatedDate)');
      expect(consQuery).not.toContain(
        'FILTER NOT EXISTS { ?relatedWork cdm:resource_legal_id_celex',
      );
    });

    it('resolves a partial consolidated CELEX and emits the #277 base-act notice on empty first page', async () => {
      mockQuery.mockImplementation(async (q: string) => {
        if (
          q.includes(
            '<http://www.w3.org/2002/07/owl#sameAs> <http://publications.europa.eu/resource/celex/02023R1542-20261111>',
          ) &&
          q.includes('cdm:act_consolidated_date')
        ) {
          return [
            {
              celexNumber: { type: 'literal', value: '02023R1542-20261111' },
              work: { type: 'uri', value: PARTIAL_WORK },
              canonicalAlias: {
                type: 'uri',
                value: 'http://publications.europa.eu/resource/celex/02023R1542-20261111',
              },
            },
          ];
        }
        if (q.includes('SELECT ?baseCelex WHERE')) {
          return [{ baseCelex: { type: 'literal', value: '32023R1542' } }];
        }
        return [];
      });

      const response = await runToolContract(eurlex_get_relations, {
        celex_number: '02023R1542-20261111',
        relation_types: ['amended_by'],
      });
      expect(response.isError).toBeFalsy();
      expect(response.structuredContent).toMatchObject({
        celex_number: '02023R1542-20261111',
        work_uri: PARTIAL_WORK,
        relations: [],
        notice: expect.stringContaining('base act 32023R1542'),
      });
    });
  });
});
