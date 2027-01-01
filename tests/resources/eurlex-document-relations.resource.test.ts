/**
 * @fileoverview Tests for eurlex://document/{celexNumber}/relations resource.
 * @module tests/resources/eurlex-document-relations.resource.test
 */

import {
  JsonRpcErrorCode,
  McpError,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eurlex_document_relations_resource } from '@/mcp-server/resources/definitions/eurlex-document-relations.resource.js';
import { BEST_EFFORT_READ_TIMEOUT_MS } from '@/services/cellar-sparql/cellar-read.js';
import { escapeSparqlLiteral } from '@/services/cellar-sparql/eli-resolution.js';
import {
  CELLAR,
  canonicalWork,
  celexWorkRows,
  isResolutionQuery,
  requestedCelex,
  resolutionRows,
} from '../fixtures/cellar-works.js';
import { resourceReader } from '../helpers/resource-wire.js';
import { pagingClauses } from '../helpers/sort-window.js';

// --- Service mock ---
const mockQuery = vi.fn();
const mockFetchIdentifiersNotice = vi.fn();
let mockMaxResults = 100;
// maxResults mirrors the real service ceiling; the handler clamps the summary cap to it.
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
  }),
}));

const GDPR_WORK_URI =
  'http://publications.europa.eu/resource/cellar/3e485e15-d3d0-11e5-8cd4-01aa75ed71a1';
const DIRECTIVE_680_WORK_URI = 'http://publications.europa.eu/resource/cellar/directive-2016-680';
const CZECH_MEASURE_WORK_URI =
  'http://publications.europa.eu/resource/cellar/002d2e00-f978-11e4-a4c8-01aa75ed71a1';

type Row = Record<string, { type: string; value: string }>;

function makeResolveBinding(workUri: string): Row {
  return { work: { type: 'uri', value: workUri } };
}

/** The resolve rows, each stamped with the CELEX the resolution query asked for. */
function resolveRowsFor(q: string, rows: Row[] = []): Row[] {
  const [celex = ''] = requestedCelex(q);
  return rows.map((row) => ({ celexNumber: { type: 'literal', value: celex }, ...row }));
}

/**
 * A relation row as the per-type query projects it — the CELEX arrives under the
 * aggregate alias `?relatedCelexSample`, the only key the traversal reads.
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

/** Route a mocked `svc.query` call to the resolve step or a per-type relation query. */
function routeQuery(handlers: {
  resolve?: Row[];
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
  declaredInvalidBy?: Row[];
  correctedBy?: Row[];
  baseAct?: string;
}) {
  return async (q: string): Promise<Row[]> => {
    // Tolerate any unrecognized call shape (e.g. a stray no-arg call from the
    // test harness's async cleanup) — an unmatched query yields no rows.
    if (typeof q !== 'string') return [];
    if (q.includes('SELECT ?baseCelex WHERE')) {
      return handlers.baseAct ? [{ baseCelex: { type: 'literal', value: handlers.baseAct } }] : [];
    }
    if (isResolutionQuery(q)) return resolveRowsFor(q, handlers.resolve);
    if (q.includes('?relatedWork cdm:resource_legal_corrects_resource_legal <')) {
      return handlers.correctedBy ?? [];
    }
    if (
      q.includes('?relatedWork cdm:case-law_declares_void_by_preliminary_ruling_resource_legal <')
    ) {
      return handlers.declaredInvalidBy ?? [];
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
    // Implicit repeal is checked before explicit — same shared-predicate,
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

const readOverWire = resourceReader(eurlex_document_relations_resource);

describe('eurlex_document_relations_resource', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockFetchIdentifiersNotice.mockReset();
    mockFetchIdentifiersNotice.mockResolvedValue({ kind: 'not_found' });
    mockMaxResults = 100;
  });

  // --- Happy path ---

  it('returns relation summary for a valid CELEX number', async () => {
    const ctx = createMockContext({
      tenantId: 'test-tenant',
      errors: eurlex_document_relations_resource.errors,
    });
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

    const params = eurlex_document_relations_resource.params!.parse({ celexNumber: '32016R0679' });
    const result = await eurlex_document_relations_resource.handler(params, ctx);

    expect((result as Record<string, unknown>).celex_number).toBe('32016R0679');
    expect((result as Record<string, unknown>).work_uri).toBe(GDPR_WORK_URI);
    const relations = (result as Record<string, unknown>).relations as Array<
      Record<string, unknown>
    >;
    expect(relations).toHaveLength(1);
    expect(relations[0]?.relation_type).toBe('amended_by');
    expect(relations[0]?.direction).toBe('incoming');
    expect(relations[0]?.related_celex_number).toBe('32022R0000');
    // #39: a lightly-related act does not fill the summary cap.
    expect((result as Record<string, unknown>).truncated).toBe(false);
    expect((result as Record<string, unknown>).continuation).toBeUndefined();
  });

  // --- #71: the summary exposes continuation only with exact proof ---

  it('does not disclose continuation for an exactly-full final summary page', async () => {
    const ctx = createMockContext({
      tenantId: 'test-tenant',
      errors: eurlex_document_relations_resource.errors,
    });
    // 25 incoming amenders = the public summary cap, with no 26th sentinel row.
    const manyAmenders = Array.from({ length: 25 }, (_, i) =>
      makeRelationBinding({
        relatedWork: `http://publications.europa.eu/resource/cellar/amender-${i}`,
        direction: 'incoming',
        relatedCelex: `3202${i % 10}R${1000 + i}`,
      }),
    );
    mockQuery.mockImplementation(
      routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)], amendedBy: manyAmenders }),
    );

    const params = eurlex_document_relations_resource.params!.parse({ celexNumber: '32016R0679' });
    const result = (await eurlex_document_relations_resource.handler(params, ctx)) as Record<
      string,
      unknown
    >;

    expect(result.truncated).toBe(false);
    expect(result.continuation).toBeUndefined();
    // Incoming edges are ordered newest-first so the summary keeps the most recent.
    const relSparql = mockQuery.mock.calls
      .map((c) => c[0] as string)
      .find((q) => !isResolutionQuery(q))!;
    expect(relSparql).toContain('ORDER BY DESC(?relatedDateMax)');
    expect(relSparql).toContain('LIMIT 26');
  });

  it('caps the summary and adds machine-readable expanded-traversal guidance when proven', async () => {
    const ctx = createMockContext({
      tenantId: 'test-tenant',
      errors: eurlex_document_relations_resource.errors,
    });
    const manyAmenders = Array.from({ length: 26 }, (_, i) =>
      makeRelationBinding({
        relatedWork: `http://publications.europa.eu/resource/cellar/amender-${i}`,
        direction: 'incoming',
        relatedCelex: `3202${i % 10}R${1000 + i}`,
      }),
    );
    mockQuery.mockImplementation(
      routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)], amendedBy: manyAmenders }),
    );

    const params = eurlex_document_relations_resource.params!.parse({ celexNumber: '32016R0679' });
    const result = (await eurlex_document_relations_resource.handler(params, ctx)) as Record<
      string,
      unknown
    >;

    expect(result.truncated).toBe(true);
    expect(result.relations).toHaveLength(25);
    // The tool's own default page is smaller, so the continuation starts past the 25
    // rows each arm already returned (#183).
    expect(result.continuation).toEqual({
      kind: 'expanded_traversal',
      tool: 'eurlex_get_relations',
      input: { celex_number: '32016R0679', offset: 25 },
    });
  });

  it('continues at the operator ceiling when it caps the summary below 25 rows (#183)', async () => {
    mockMaxResults = 20;
    const manyAmenders = Array.from({ length: 21 }, (_, i) =>
      makeRelationBinding({
        relatedWork: `http://publications.europa.eu/resource/cellar/amender-${i}`,
        direction: 'incoming',
        relatedCelex: `3202${i % 10}R${1000 + i}`,
      }),
    );
    mockQuery.mockImplementation(
      routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)], amendedBy: manyAmenders }),
    );

    const params = eurlex_document_relations_resource.params!.parse({ celexNumber: '32016R0679' });
    const result = (await eurlex_document_relations_resource.handler(
      params,
      createMockContext({ errors: eurlex_document_relations_resource.errors }),
    )) as Record<string, unknown>;

    expect(result.relations).toHaveLength(20);
    expect(result.continuation).toMatchObject({
      input: { celex_number: '32016R0679', offset: 20 },
    });
  });

  // --- #19: amendment + consolidation relations now surface on the resource ---

  it('surfaces amended_by and consolidated_version (previously zero-triple predicates)', async () => {
    const ctx = createMockContext({
      tenantId: 'test-tenant',
      errors: eurlex_document_relations_resource.errors,
    });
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
        consolidated: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/consolidated',
            direction: 'incoming',
            relatedCelex: '02012R0528-20240611',
          }),
        ],
      }),
    );

    const params = eurlex_document_relations_resource.params!.parse({ celexNumber: '32012R0528' });
    const result = await eurlex_document_relations_resource.handler(params, ctx);

    const relations = (result as Record<string, unknown>).relations as Array<
      Record<string, unknown>
    >;
    const types = relations.map((r) => r.relation_type);
    expect(types).toContain('amended_by');
    expect(types).toContain('consolidated_version');
  });

  it('surfaces the directive-matching national transposition measure (#56)', async () => {
    const ctx = createMockContext({
      tenantId: 'test-tenant',
      errors: eurlex_document_relations_resource.errors,
    });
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

    const params = eurlex_document_relations_resource.params!.parse({
      celexNumber: '32016L0680',
    });
    const result = (await eurlex_document_relations_resource.handler(params, ctx)) as Record<
      string,
      unknown
    >;

    expect(result.relations).toContainEqual({
      relation_type: 'national_transposition',
      direction: 'incoming',
      related_work_uri: CZECH_MEASURE_WORK_URI,
      related_celex_number: '72016L0680CZE_225030',
      related_member_state: 'CZE',
    });
    const sparql = mockQuery.mock.calls
      .map((call) => call[0] as string)
      .find((query) =>
        query.includes('cdm:measure_national_implementing_implements_resource_legal'),
      )!;
    expect(sparql).toContain('REGEX(STR(?relatedCelex), "^72016L0680[A-Z]{3}")');
  });

  it('includes national decision citations in the bounded summary without reading annotations (#334)', async () => {
    const ctx = createMockContext({ errors: eurlex_document_relations_resource.errors });
    const decision = `${CELLAR}decision`;
    const route = routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)] });
    mockQuery.mockImplementation(async (q: string) => {
      if (q.includes('cdm:work_title'))
        return [
          {
            nationalWork: { value: decision },
            nationalTitle: { value: 'BGH; 2025-03-27; I ZR 186/17' },
            nationalCountry: {
              value: 'http://publications.europa.eu/resource/authority/country/DEU',
            },
            nationalEcli: { value: 'ECLI:DE:BGH:2025:270325UIZR186.17.0' },
          },
        ];
      return q.includes('cdm:case-law_national_act_reference_european') &&
        q.includes('cdm:case-law_national_based_on_resource_legal')
        ? [
            makeRelationBinding({
              relatedWork: decision,
              direction: 'incoming',
              relatedCelex: '82025DE0327(51)',
            }),
          ]
        : route(q);
    });
    const result = await eurlex_document_relations_resource.handler(
      { celexNumber: '32016R0679' },
      ctx,
    );
    expect(result).toMatchObject({
      relations: [
        {
          relation_type: 'cites',
          direction: 'incoming',
          related_celex_number: '82025DE0327(51)',
          related_work_uri: decision,
          related_title: 'BGH; 2025-03-27; I ZR 186/17',
          countries: ['DEU'],
          ecli: 'ECLI:DE:BGH:2025:270325UIZR186.17.0',
        },
      ],
    });
    expect(mockQuery.mock.calls.some(([q]) => q.includes('?nationalFragment'))).toBe(false);
  });

  // --- #85: national_transposition rows carry the member state ---

  it('carries related_member_state on national_transposition rows and on no other type (#85)', async () => {
    const ctx = createMockContext({
      tenantId: 'test-tenant',
      errors: eurlex_document_relations_resource.errors,
    });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(DIRECTIVE_680_WORK_URI)],
        nationalTransposition: [
          makeRelationBinding({
            relatedWork: CZECH_MEASURE_WORK_URI,
            direction: 'incoming',
            relatedCelex: '72016L0680CZE_202505539',
          }),
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/uk-measure',
            direction: 'incoming',
            relatedCelex: '72016L0680GBR_201812345',
          }),
        ],
        // A citing work that is itself a sector-7 measure: still no member state.
        cites: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/citing-measure',
            direction: 'incoming',
            relatedCelex: '72016L0680DEU_000001',
          }),
        ],
      }),
    );

    const params = eurlex_document_relations_resource.params!.parse({ celexNumber: '32016L0680' });
    const result = (await eurlex_document_relations_resource.handler(params, ctx)) as Record<
      string,
      unknown
    >;
    const relations = result.relations as Array<Record<string, unknown>>;

    expect(relations).toContainEqual({
      relation_type: 'national_transposition',
      direction: 'incoming',
      related_work_uri: CZECH_MEASURE_WORK_URI,
      related_celex_number: '72016L0680CZE_202505539',
      related_member_state: 'CZE',
    });
    expect(
      relations.find((r) => r.related_celex_number === '72016L0680GBR_201812345')
        ?.related_member_state,
    ).toBe('GBR');
    const cite = relations.find((r) => r.relation_type === 'cites');
    expect(cite).toBeDefined();
    expect(cite).not.toHaveProperty('related_member_state');
  });

  // --- #92: typed exact CELEX triple ---

  it('resolves the CELEX through a typed literal, not a STR() scan (#92)', async () => {
    const ctx = createMockContext({
      tenantId: 'test-tenant',
      errors: eurlex_document_relations_resource.errors,
    });
    mockQuery.mockImplementation(routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)] }));

    const params = eurlex_document_relations_resource.params!.parse({ celexNumber: '32016R0679' });
    await eurlex_document_relations_resource.handler(params, ctx);

    const resolve = mockQuery.mock.calls
      .map((c) => c[0] as string)
      .filter((q) => q.includes('"32016R0679"'));
    expect(resolve).toHaveLength(1);
    expect(resolve[0]).toContain('VALUES ?celexNumber { "32016R0679"^^xsd:string }');
    expect(resolve[0]).toContain('?work cdm:resource_legal_id_celex ?celexNumber .');
    expect(resolve[0]).not.toMatch(/STR\(\?\w+\)\s*=/);
  });

  // --- #31: repeal relations surface through the resource's shared traversal ---

  it('surfaces repeals and implicitly_repeals (GDPR → 31995L0046, 32003R1882)', async () => {
    const ctx = createMockContext({
      tenantId: 'test-tenant',
      errors: eurlex_document_relations_resource.errors,
    });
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
        implicitlyRepeals: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/implicit-target',
            direction: 'outgoing',
            relatedCelex: '32003R1882',
          }),
        ],
      }),
    );

    const params = eurlex_document_relations_resource.params!.parse({ celexNumber: '32016R0679' });
    const result = await eurlex_document_relations_resource.handler(params, ctx);

    const relations = (result as Record<string, unknown>).relations as Array<
      Record<string, unknown>
    >;
    const repeals = relations.find((r) => r.relation_type === 'repeals');
    expect(repeals?.direction).toBe('outgoing');
    expect(repeals?.related_celex_number).toBe('31995L0046');
    const implicit = relations.find((r) => r.relation_type === 'implicitly_repeals');
    expect(implicit?.related_celex_number).toBe('32003R1882');
  });

  // --- #148: works adopted under the act, and the rulings interpreting it ---

  it('summarizes basis_for, interprets, and interpreted_by at the 25-row cap, beside legal_basis (#148)', async () => {
    const ctx = createMockContext({
      tenantId: 'test-tenant',
      errors: eurlex_document_relations_resource.errors,
    });
    const based = Array.from({ length: 40 }, (_, i) =>
      makeRelationBinding({
        relatedWork: `${CELLAR}based-${i}`,
        direction: 'incoming',
        relatedCelex: `5202${i % 10}IP${String(100 + i).padStart(4, '0')}`,
      }),
    );
    const route = routeQuery({
      resolve: [makeResolveBinding(GDPR_WORK_URI)],
      legalBasis: [
        makeRelationBinding({
          relatedWork: `${CELLAR}tfeu-16`,
          direction: 'outgoing',
          relatedCelex: '12012E016',
        }),
      ],
      basisFor: based,
      interprets: [
        makeRelationBinding({
          relatedWork: `${CELLAR}interpreted`,
          direction: 'outgoing',
          relatedCelex: '31995L0046',
        }),
      ],
      interpretedBy: [
        makeRelationBinding({
          relatedWork: `${CELLAR}ruling`,
          direction: 'incoming',
          relatedCelex: '62024CJ0312',
        }),
      ],
    });
    // CELLAR serves each relation query's LIMIT/OFFSET slice, so the rows past the
    // summary cap reach the resource only through the sentinel row it asks for.
    mockQuery.mockImplementation(async (q: string) => {
      const rows = await route(q);
      const [page] = pagingClauses(q);
      return page ? rows.slice(page.offset, page.offset + page.limit) : rows;
    });

    const params = eurlex_document_relations_resource.params!.parse({ celexNumber: '32016R0679' });
    const result = (await eurlex_document_relations_resource.handler(params, ctx)) as Record<
      string,
      unknown
    >;
    const relations = result.relations as Array<Record<string, unknown>>;

    const byType = (type: string) => relations.filter((r) => r.relation_type === type);
    expect(byType('legal_basis').map((r) => r.related_celex_number)).toEqual(['12012E016']);
    expect(byType('basis_for').map((r) => r.related_work_uri)).toEqual(
      based.slice(0, 25).map((row) => row.relatedWork?.value),
    );
    expect(byType('basis_for').every((r) => r.direction === 'incoming')).toBe(true);
    expect(byType('interprets')).toEqual([
      {
        relation_type: 'interprets',
        direction: 'outgoing',
        related_work_uri: `${CELLAR}interpreted`,
        related_celex_number: '31995L0046',
      },
    ]);
    expect(byType('interpreted_by')).toEqual([
      {
        relation_type: 'interpreted_by',
        direction: 'incoming',
        related_work_uri: `${CELLAR}ruling`,
        related_celex_number: '62024CJ0312',
      },
    ]);
    // The 26th based-on work is the private sentinel proving more exist.
    expect(result.truncated).toBe(true);
    expect(result.continuation).toMatchObject({ tool: 'eurlex_get_relations' });
  });

  it('reads a treaty article’s incoming edges in all four Lisbon versions, naming each row’s versions (#199)', async () => {
    const ctx = createMockContext({
      tenantId: 'test-tenant',
      errors: eurlex_document_relations_resource.errors,
    });
    const versions = ['12008E102', '12010E102', '12012E102', '12016E102'];
    const work = (celex: string) => `${CELLAR}${celex}`;
    const interpretedByArm = '?relatedWork cdm:case-law_interpretes_resource_legal ?versionWork';
    mockQuery.mockImplementation(async (q: string) => {
      if (isResolutionQuery(q)) return resolutionRows(q);
      if (!q.includes(interpretedByArm)) return [];
      return [
        {
          relatedWork: { type: 'uri', value: `${CELLAR}ruling` },
          direction: { type: 'literal', value: 'incoming' },
          relatedCelexSample: { type: 'literal', value: '62008CJ0052' },
          recordedAgainst: {
            type: 'literal',
            value: `${work('12010E102')} ${work('12008E102')}`,
          },
        },
      ];
    });

    const params = eurlex_document_relations_resource.params!.parse({ celexNumber: '12016E102' });
    const result = (await eurlex_document_relations_resource.handler(params, ctx)) as Record<
      string,
      unknown
    >;
    const calls = mockQuery.mock.calls.map(([q]) => q as string);

    // Every version resolves in the one resolution request.
    const resolutions = calls.filter(isResolutionQuery);
    expect(resolutions).toHaveLength(1);
    expect([...new Set(requestedCelex(resolutions[0] ?? ''))].sort()).toEqual(versions);
    // The incoming arm binds every version's work; the outgoing arm reads the article alone.
    const incoming = calls.find((q) => q.includes(interpretedByArm)) ?? '';
    for (const celex of versions) expect(incoming).toContain(`<${work(celex)}>`);
    const outgoing = calls.find((q) =>
      q.includes(`<${work('12016E102')}> cdm:case-law_interpretes_resource_legal ?relatedWork`),
    );
    expect(outgoing).toBeDefined();
    expect(outgoing).not.toContain('?versionWork');

    const relations = result.relations as Array<Record<string, unknown>>;
    expect(relations.filter((r) => r.relation_type === 'interpreted_by')).toEqual([
      {
        relation_type: 'interpreted_by',
        direction: 'incoming',
        related_work_uri: `${CELLAR}ruling`,
        related_celex_number: '62008CJ0052',
        recorded_against: ['12008E102', '12010E102'],
      },
    ]);
  });

  // --- #167: the proposal an act adopts ---

  it('summarizes adopts and adopted_by beside the other twenty-five types (#167)', async () => {
    const ctx = createMockContext({
      tenantId: 'test-tenant',
      errors: eurlex_document_relations_resource.errors,
    });
    const proposal = `${CELLAR}7e878960-1254-4cff-951d-9c7b5a04bc0c`;
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        adopts: [
          makeRelationBinding({
            relatedWork: proposal,
            direction: 'outgoing',
            relatedCelex: '52012PC0011',
          }),
        ],
      }),
    );

    const params = eurlex_document_relations_resource.params!.parse({ celexNumber: '32016R0679' });
    const result = (await eurlex_document_relations_resource.handler(params, ctx)) as Record<
      string,
      unknown
    >;

    expect(result.relations).toEqual([
      {
        relation_type: 'adopts',
        direction: 'outgoing',
        related_work_uri: proposal,
        related_celex_number: '52012PC0011',
      },
    ]);
    const queries = mockQuery.mock.calls
      .map((c) => c[0] as string)
      .filter((q) => q.includes('?relatedWork'));
    // Twenty-nine relation queries, the adopts predicate once in each direction.
    expect(queries).toHaveLength(29);
    for (const edge of [
      `<${GDPR_WORK_URI}> cdm:resource_legal_adopts_resource_legal ?relatedWork`,
      `?relatedWork cdm:resource_legal_adopts_resource_legal <${GDPR_WORK_URI}>`,
    ]) {
      expect(queries.filter((q) => q.includes(edge))).toHaveLength(1);
    }
  });

  // --- #237: the rulings that annul an act, declare it invalid, or confirm it ---

  it('summarizes the case-law outcome pairs, each predicate once in each direction (#237)', async () => {
    const ctx = createMockContext({
      tenantId: 'test-tenant',
      errors: eurlex_document_relations_resource.errors,
    });
    const dataRetention = `${CELLAR}data-retention-32006L0024`;
    const digitalRights = `${CELLAR}digital-rights-62012CJ0293`;
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(dataRetention)],
        declaredInvalidBy: [
          makeRelationBinding({
            relatedWork: digitalRights,
            direction: 'incoming',
            relatedCelex: '62012CJ0293',
          }),
        ],
      }),
    );

    const params = eurlex_document_relations_resource.params!.parse({ celexNumber: '32006L0024' });
    const result = (await eurlex_document_relations_resource.handler(params, ctx)) as Record<
      string,
      unknown
    >;

    // Listed without provisions, which stay with the tool (#168).
    expect(result.relations).toEqual([
      {
        relation_type: 'declared_invalid_by',
        direction: 'incoming',
        related_work_uri: digitalRights,
        related_celex_number: '62012CJ0293',
      },
    ]);
    const calls = mockQuery.mock.calls.map((c) => c[0] as string);
    expect(calls.some((q) => q.includes('reference_to_modified_location'))).toBe(false);
    const queries = calls.filter((q) => q.includes('?relatedWork'));
    for (const predicate of [
      'cdm:case-law_declares_void_resource_legal',
      'cdm:case-law_declares_void_by_preliminary_ruling_resource_legal',
      'cdm:case-law_declares_valid_resource_legal',
      'cdm:case-law_confirms_resource_legal',
    ]) {
      for (const edge of [
        `<${dataRetention}> ${predicate} ?relatedWork`,
        `?relatedWork ${predicate} <${dataRetention}>`,
      ]) {
        expect(queries.filter((q) => q.includes(edge))).toHaveLength(1);
      }
    }
  });

  it.each([
    ['62018CJ0311', '32010D0087', 'declares_valid', 'outgoing'],
    ['32010D0087', '62018CJ0311', 'declared_valid_by', 'incoming'],
  ] as const)(
    'summarizes validity on %s without a provisions lookup',
    async (source, target, type, direction) => {
      const other = routeQuery({ resolve: [makeResolveBinding(CELLAR + source)] });
      const predicate = 'cdm:case-law_declares_valid_resource_legal';
      const edge =
        direction === 'incoming'
          ? `?relatedWork ${predicate} <${CELLAR}${source}>`
          : `<${CELLAR}${source}> ${predicate} ?relatedWork`;
      mockQuery.mockImplementation((q: string) =>
        q.includes(edge)
          ? [makeRelationBinding({ relatedWork: CELLAR + target, direction, relatedCelex: target })]
          : other(q),
      );
      const { result, error } = await readOverWire(`eurlex://document/${source}/relations`);
      expect(error).toBeUndefined();
      expect(JSON.parse(result?.contents[0]?.text ?? '')).toMatchObject({
        total: 1,
        relations: [{ relation_type: type, direction, related_celex_number: target }],
      });
      expect(mockQuery.mock.calls.some(([q]) => q.includes('reference_to_modified_location'))).toBe(
        false,
      );
    },
  );

  it('sends no provisions follow-up and returns its rows unchanged, annotated types included (#168)', async () => {
    const ctx = createMockContext({
      tenantId: 'test-tenant',
      errors: eurlex_document_relations_resource.errors,
    });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        interpretedBy: [
          makeRelationBinding({
            relatedWork: `${CELLAR}ruling`,
            direction: 'incoming',
            relatedCelex: '62022CJ0026',
          }),
        ],
        amendedBy: [
          makeRelationBinding({
            relatedWork: `${CELLAR}amender`,
            direction: 'incoming',
            relatedCelex: '32024R1623',
          }),
        ],
      }),
    );

    const params = eurlex_document_relations_resource.params!.parse({ celexNumber: '32016R0679' });
    const result = (await eurlex_document_relations_resource.handler(params, ctx)) as {
      relations: Record<string, unknown>[];
    };

    expect(result.relations).toHaveLength(2);
    expect(result.relations.some((r) => 'provisions' in r)).toBe(false);
    const calls = mockQuery.mock.calls.map((c) => c[0] as string);
    expect(calls.some((q) => q.includes('reference_to_modified_location'))).toBe(false);
    // The resolution query plus one query per relation type.
    expect(calls).toHaveLength(30);
  });

  // --- #242: the corrigenda correcting an act ---

  it('summarizes the corrigenda correcting an act under corrected_by, the corrects predicate once in each direction (#242)', async () => {
    const ctx = createMockContext({
      tenantId: 'test-tenant',
      errors: eurlex_document_relations_resource.errors,
    });
    const corrigendum = `${CELLAR}683d5816-5e52-11e8-ab9c-01aa75ed71a1`;
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        correctedBy: [
          makeRelationBinding({
            relatedWork: corrigendum,
            direction: 'incoming',
            relatedCelex: '32016R0679R(02)',
          }),
        ],
      }),
    );

    const params = eurlex_document_relations_resource.params!.parse({ celexNumber: '32016R0679' });
    const result = (await eurlex_document_relations_resource.handler(params, ctx)) as Record<
      string,
      unknown
    >;

    expect(result.relations).toEqual([
      {
        relation_type: 'corrected_by',
        direction: 'incoming',
        related_work_uri: corrigendum,
        related_celex_number: '32016R0679R(02)',
      },
    ]);
    const queries = mockQuery.mock.calls
      .map((c) => c[0] as string)
      .filter((q) => q.includes('?relatedWork'));
    for (const edge of [
      `<${GDPR_WORK_URI}> cdm:resource_legal_corrects_resource_legal ?relatedWork`,
      `?relatedWork cdm:resource_legal_corrects_resource_legal <${GDPR_WORK_URI}>`,
    ]) {
      expect(queries.filter((q) => q.includes(edge))).toHaveLength(1);
    }
  });

  // --- #32/#109: the resource inherits the consolidated_version CELEX requirement ---

  it('keeps CELEX-bearing consolidated_version rows and drops CELEX-less ones', async () => {
    const ctx = createMockContext({
      tenantId: 'test-tenant',
      errors: eurlex_document_relations_resource.errors,
    });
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

    const params = eurlex_document_relations_resource.params!.parse({ celexNumber: '32016R0679' });
    const result = await eurlex_document_relations_resource.handler(params, ctx);

    const relations = (result as Record<string, unknown>).relations as Array<
      Record<string, unknown>
    >;
    const consolidated = relations.filter((r) => r.relation_type === 'consolidated_version');
    expect(consolidated).toHaveLength(1);
    expect(consolidated[0]?.related_celex_number).toBe('02016R0679-20160504');
  });

  // --- #45: filtered consolidated_version artifacts must not set the summary's truncated flag ---

  it('does not set truncated when filtered consolidated_version artifacts fill the summary cap but valid rows are under it (issue #45)', async () => {
    const ctx = createMockContext({
      tenantId: 'test-tenant',
      errors: eurlex_document_relations_resource.errors,
    });
    // 25 raw consolidated rows = the SUMMARY_PER_TYPE_LIMIT: one CELEX-bearing
    // consolidation plus 24 CELEX-less CONS_TEXT members. The raw page fills the cap,
    // but only the genuine row survives the filter — the resource must not flag truncation.
    const consolidatedRaw = [
      makeRelationBinding({
        relatedWork: 'http://publications.europa.eu/resource/cellar/genuine',
        direction: 'incoming',
        relatedCelex: '02016R0679-20160504',
      }),
      ...Array.from({ length: 24 }, (_, i) =>
        makeRelationBinding({
          relatedWork: `http://publications.europa.eu/resource/cellar/artifact-${i}`,
          direction: 'incoming',
        }),
      ),
    ];
    mockQuery.mockImplementation(
      routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)], consolidated: consolidatedRaw }),
    );

    const params = eurlex_document_relations_resource.params!.parse({ celexNumber: '32016R0679' });
    const result = (await eurlex_document_relations_resource.handler(params, ctx)) as Record<
      string,
      unknown
    >;

    const relations = result.relations as Array<Record<string, unknown>>;
    const consolidated = relations.filter((r) => r.relation_type === 'consolidated_version');
    expect(consolidated).toHaveLength(1);
    expect(consolidated[0]?.related_celex_number).toBe('02016R0679-20160504');
    // The 24 filtered-out artifacts must not raise the summary's truncation flag.
    expect(result.truncated).toBe(false);
  });

  it('deduplicates identical relation rows', async () => {
    const ctx = createMockContext({
      tenantId: 'test-tenant',
      errors: eurlex_document_relations_resource.errors,
    });
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        cites: [
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/cited',
            direction: 'outgoing',
          }),
          makeRelationBinding({
            relatedWork: 'http://publications.europa.eu/resource/cellar/cited',
            direction: 'outgoing',
          }),
        ],
      }),
    );

    const params = eurlex_document_relations_resource.params!.parse({ celexNumber: '32016R0679' });
    const result = await eurlex_document_relations_resource.handler(params, ctx);

    const relations = (result as Record<string, unknown>).relations as unknown[];
    expect(relations).toHaveLength(1);
  });

  it('returns empty relations array when every relation query returns no bindings', async () => {
    const ctx = createMockContext({
      tenantId: 'test-tenant',
      errors: eurlex_document_relations_resource.errors,
    });
    mockQuery.mockImplementation(routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)] }));

    const params = eurlex_document_relations_resource.params!.parse({ celexNumber: '32016R0679' });
    const result = await eurlex_document_relations_resource.handler(params, ctx);

    const relations = (result as Record<string, unknown>).relations as unknown[];
    expect(relations).toHaveLength(0);
    expect((result as Record<string, unknown>).total).toBe(0);
  });

  // --- Error path: not found ---

  it('throws notFound when CELEX resolves to no work URI', async () => {
    const ctx = createMockContext({
      tenantId: 'test-tenant',
      errors: eurlex_document_relations_resource.errors,
    });
    mockQuery.mockImplementation(routeQuery({ resolve: [] }));

    const params = eurlex_document_relations_resource.params!.parse({ celexNumber: '99999X0000' });
    await expect(eurlex_document_relations_resource.handler(params, ctx)).rejects.toThrow(
      'No CELLAR work',
    );
  });

  it('fails a missing CELEX as its declared not_found, with a recovery naming the lookup tool', async () => {
    mockQuery.mockImplementation(routeQuery({ resolve: [] }));

    const { error } = await readOverWire('eurlex://document/99999X0000/relations');

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'not_found', celexNumber: '99999X0000' },
    });
    expect(error?.data?.recovery?.hint).toContain('eurlex_lookup_celex');
  });

  describe('#196 a CELEX one numbering convention away from a held CELEX', () => {
    const literal = (value: string) => ({ type: 'literal', value });

    /**
     * CELLAR holding no work for the CELEX read, answering the base-act query with
     * `bases` ahead of routeQuery, which reads its consolidation predicate as a
     * consolidated-relation page.
     */
    const routeMiss = (bases: Row[]) => {
      const route = routeQuery({ resolve: [] });
      mockQuery.mockImplementation(async (q: string) =>
        q.includes('VALUES ?baseCelex') ? bases : route(q),
      );
    };

    const queries = () => mockQuery.mock.calls.map((c) => c[0] as string);

    type MissRead = {
      error?: {
        code: number;
        data?: { celexNumber?: string; held_celex?: string[]; reason?: string };
        message: string;
      };
    };

    it('names the held CELEX in the message and data.held_celex beside celexNumber', async () => {
      routeMiss([
        {
          baseCelex: literal('32014R0833'),
          baseWorkUri: literal(`${CELLAR}32014R0833`),
          carriesCore: literal('1'),
          current: literal('2026-07-24|02014R0833-20260724'),
        },
      ]);

      const { error } = (await readOverWire('eurlex://document/02014R0833/relations')) as MissRead;

      expect(error?.code).toBe(JsonRpcErrorCode.NotFound);
      expect(error?.data).toMatchObject({
        reason: 'not_found',
        celexNumber: '02014R0833',
        held_celex: ['02014R0833-20260724'],
      });
      expect(error?.message).toBe(
        'No CELLAR work found for CELEX: 02014R0833. CELLAR holds 02014R0833-20260724, the current consolidated version of 32014R0833.',
      );
      // The resolution, then the one held query; no relation is traversed.
      expect(queries()).toHaveLength(2);
      expect(isResolutionQuery(queries()[0] ?? '')).toBe(true);
      expect(queries()[1]).toContain('VALUES ?baseCelex');
    });

    it('keeps the not_found of a CELEX whose forms CELLAR does not hold', async () => {
      routeMiss([]);

      const { error } = (await readOverWire('eurlex://document/52026AG9999/relations')) as MissRead;

      expect(error?.message).toBe('No CELLAR work found for CELEX: 52026AG9999');
      expect(error?.data).toMatchObject({ reason: 'not_found', celexNumber: '52026AG9999' });
      expect(error?.data).not.toHaveProperty('held_celex');
    });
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
  ])(
    'fails a CELLAR %s with a recovery through eurlex_get_relations',
    async (reason, code, failure) => {
      mockQuery.mockRejectedValue(failure());

      const { error } = await readOverWire('eurlex://document/32016R0679/relations');

      expect(error).toMatchObject({ code, data: { reason } });
      const hint = error?.data?.recovery?.hint;
      expect(hint).toContain('eurlex_get_relations');
      expect(hint).toContain('relation_types');
    },
  );

  // --- #61: SPARQL literal escaping routes through the shared helper ---
  //
  // This resource built its resolve query the same hand-rolled, quote-only way
  // eurlex://document/{celexNumber} did: no backslash pass, so a CELEX ending in
  // `\` escaped the closing quote, the literal never terminated, and Virtuoso's
  // raw SP030 error — internal query text attached — replaced the not_found.

  it('escapes a trailing backslash in the resolve query so the literal terminates (#61)', async () => {
    const ctx = createMockContext({
      tenantId: 'test-tenant',
      errors: eurlex_document_relations_resource.errors,
    });
    mockQuery.mockImplementation(routeQuery({ resolve: [] }));

    const celexNumber = '32016R0679\\';
    // The CELEX shape gate refuses the backslash outright, so no query is built
    // from it; escaping below is the second line of defense behind that gate.
    expect(() => eurlex_document_relations_resource.params!.parse({ celexNumber })).toThrow();
    // The resource's own declared error, not a leaked backend compiler error.
    await expect(eurlex_document_relations_resource.handler({ celexNumber }, ctx)).rejects.toThrow(
      'No CELLAR work',
    );

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    expect(sparql).toContain(
      `VALUES ?celexNumber { "${escapeSparqlLiteral(celexNumber)}"^^xsd:string }`,
    );
    // The unterminated form the quote-only pass produced is gone.
    expect(sparql).not.toContain(String.raw`"32016R0679\"^^`);
  });

  it('leaves an ordinary CELEX byte-identical through the shared helper (#61)', async () => {
    const ctx = createMockContext({
      tenantId: 'test-tenant',
      errors: eurlex_document_relations_resource.errors,
    });
    mockQuery.mockImplementation(routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)] }));

    const params = eurlex_document_relations_resource.params!.parse({ celexNumber: '32016R0679' });
    await eurlex_document_relations_resource.handler(params, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    // No regression for the overwhelmingly common input: escaping is a no-op.
    expect(sparql).toContain('VALUES ?celexNumber { "32016R0679"^^xsd:string }');
  });

  // --- #69: CELEX shape gate on the path parameter ---

  describe('CELEX shape validation (#69)', () => {
    it.each([
      ['a bare zero', '0'],
      ['a stray word', 'hello'],
      ['whitespace only', '   '],
      ['an empty path segment', ''],
      ['a value with an embedded newline', '32016R0679\nGDPR'],
    ])('rejects %s before any CELLAR request', (_label, value) => {
      expect(() =>
        eurlex_document_relations_resource.params!.parse({ celexNumber: value }),
      ).toThrow();
      expect(mockQuery).not.toHaveBeenCalled();
    });

    /**
     * The schema checks the decoded value, so a slash-bearing CELEX passes it here;
     * on the wire it travels with each "/" as %2F, since the SDK expands
     * `{celexNumber}` to `([^/]+)` (the #210 reads below).
     */
    it.each([
      ['sector 0, consolidated version', '02016R0679-20160504'],
      ['sector 1, protocol', '11957A/PRO/CJ/09'],
      ['sector 3, regulation', '32016R0679'],
      ['sector 3, corrigendum marker', '32016R0679R(02)'],
      ['sector 6, case law', '62024CJ0629'],
      ['sector 7, national implementing measure', '72014L0056FIN_240353'],
      ['sector E, EFTA document', 'E2016C0186'],
    ])('accepts a real %s', (_label, celex) => {
      expect(() =>
        eurlex_document_relations_resource.params!.parse({ celexNumber: celex }),
      ).not.toThrow();
    });
  });

  // --- CELEX input normalization on the path parameter ---

  describe('CELEX normalization', () => {
    it('trims surrounding whitespace before validating', () => {
      expect(
        eurlex_document_relations_resource.params!.parse({ celexNumber: '   32016R0679   ' })
          .celexNumber,
      ).toBe('32016R0679');
    });

    it('uppercases a lowercase CELEX before validating', () => {
      expect(
        eurlex_document_relations_resource.params!.parse({ celexNumber: '32016r0679' }).celexNumber,
      ).toBe('32016R0679');
    });

    it.each(['CELEX:32016R0679', 'celex:32016r0679', 'CELEX%3A32016R0679'])(
      'reads eurlex://document/%s/relations as the CELEX it prefixes (#147)',
      async (celexNumber) => {
        mockQuery.mockImplementation(routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)] }));

        const { result, error } = await readOverWire(`eurlex://document/${celexNumber}/relations`);

        expect(error).toBeUndefined();
        expect(JSON.parse(result?.contents[0]?.text ?? '{}')).toMatchObject({
          celex_number: '32016R0679',
          work_uri: GDPR_WORK_URI,
        });
      },
    );

    it('still rejects a whitespace-only value, which trims to empty', () => {
      expect(() =>
        eurlex_document_relations_resource.params!.parse({ celexNumber: '   ' }),
      ).toThrow();
    });

    it('hands the handler the normalized CELEX', async () => {
      const ctx = createMockContext({
        tenantId: 'test-tenant',
        errors: eurlex_document_relations_resource.errors,
      });
      mockQuery.mockImplementation(routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)] }));

      const params = eurlex_document_relations_resource.params!.parse({
        celexNumber: ' 32016r0679 ',
      });
      const result = await eurlex_document_relations_resource.handler(params, ctx);

      expect(mockQuery.mock.calls[0]?.[0] as string).toContain(
        'VALUES ?celexNumber { "32016R0679"^^xsd:string }',
      );
      expect(result).toMatchObject({ celex_number: '32016R0679' });
    });
  });

  // --- #210: a percent-encoded celexNumber, decoded once before the CELEX check ---

  /**
   * A literal "/" ends the template variable, so a CELEX holding one travels with
   * each "/" as %2F. The served app sets createApp({ decodeResourceParams: true }),
   * as this harness's worker does; the full table of encoded forms sits with the
   * eurlex://document/{celexNumber} tests, and these prove the wiring here.
   */
  describe('percent-encoded celexNumber (#210)', () => {
    /** Read `eurlex://document/{path}/relations`, answering relation queries with `relations`. */
    const read = async (path: string, relations: (q: string) => Row[] = () => []) => {
      mockQuery.mockImplementation(async (q: string) => {
        if (typeof q !== 'string') return [];
        return isResolutionQuery(q) ? resolutionRows(q) : relations(q);
      });
      return readOverWire(`eurlex://document/${path}/relations`);
    };

    it.each([
      ['a plain CELEX', '32016R0679', '32016R0679'],
      ['a CELEX with literal parentheses', '62015TO0235(01)', '62015TO0235(01)'],
      ['an encoded "/" behind the CELEX%3A prefix', 'CELEX%3A12016P%2FTXT', '12016P/TXT'],
    ])('reads %s as before', async (_label, path, celex) => {
      const { result, error } = await read(path);

      expect(error).toBeUndefined();
      expect(JSON.parse(result?.contents[0]?.text ?? '{}')).toMatchObject({
        celex_number: celex,
        work_uri: `${CELLAR}${celex}`,
      });
      const resolution = (mockQuery.mock.calls[0]?.[0] as string | undefined) ?? '';
      expect(requestedCelex(resolution)).toContain(celex);
    });

    it('still matches no template when the CELEX carries a literal "/"', async () => {
      const { error, result } = await read('12016P/TXT');

      expect(result).toBeUndefined();
      expect(error?.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('reads 12016P%2FTXT as the Charter text across its four Lisbon versions, continuing under the decoded CELEX', async () => {
      const interpretedByArm = '?relatedWork cdm:case-law_interpretes_resource_legal ?versionWork';
      // One past the summary cap, every edge recorded against the 2007 version.
      const rulings = Array.from({ length: 26 }, (_, i) => ({
        relatedWork: { type: 'uri', value: `${CELLAR}ruling-${i}` },
        direction: { type: 'literal', value: 'incoming' },
        relatedCelexSample: { type: 'literal', value: `62019CJ0${100 + i}` },
        recordedAgainst: { type: 'literal', value: `${CELLAR}12007P/TXT` },
      }));
      const relations = (q: string) => (q.includes(interpretedByArm) ? rulings : []);

      const { result, error } = await read('12016P%2FTXT', relations);

      expect(error).toBeUndefined();
      const body = JSON.parse(result?.contents[0]?.text ?? '{}') as {
        celex_number: string;
        relations: { relation_type: string; recorded_against?: string[] }[];
        truncated: boolean;
        continuation?: { input: { celex_number: string; offset: number } };
      };
      expect(body.celex_number).toBe('12016P/TXT');
      const resolution = mockQuery.mock.calls.map(([q]) => q as string).find(isResolutionQuery);
      expect([...new Set(requestedCelex(resolution ?? ''))].sort()).toEqual([
        '12007P/TXT',
        '12010P/TXT',
        '12012P/TXT',
        '12016P/TXT',
      ]);
      const interpretedBy = body.relations.filter((r) => r.relation_type === 'interpreted_by');
      expect(interpretedBy).toHaveLength(25);
      for (const row of interpretedBy) expect(row.recorded_against).toEqual(['12007P/TXT']);
      expect(body.truncated).toBe(true);
      expect(body.continuation?.input).toEqual({ celex_number: '12016P/TXT', offset: 25 });
    });

    it('refuses a malformed escape as a params rejection naming celexNumber, before any CELLAR request', async () => {
      const { error, result } = await read('32016R0679%');

      expect(result).toBeUndefined();
      expect(error?.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error?.data?.issues).toEqual([
        expect.objectContaining({
          path: ['celexNumber'],
          message: expect.stringContaining('Invalid percent-encoding'),
        }),
      ]);
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it.each([
      ['a double-encoded "/"', '12016P%252FTXT'],
      ['an encoded "<"', '%3C32016R0679'],
    ])('fails %s on the CELEX check, before any CELLAR request', async (_label, path) => {
      const { error, result } = await read(path);

      expect(result).toBeUndefined();
      expect(error?.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error?.message).toContain('celexNumber must be a CELEX identifier');
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('names the %2F form in the template description and the celexNumber describe', () => {
      expect(eurlex_document_relations_resource.description).toContain(
        'eurlex://document/12016P%2FTXT/relations',
      );
      const celexDescribe =
        eurlex_document_relations_resource.params!.shape.celexNumber.description;
      expect(celexDescribe).toContain('%2F');
      expect(celexDescribe).not.toContain('cannot be addressed');
    });
  });

  // --- #97: a CELEX held by several works summarizes its canonical work ---

  it('summarizes the canonical work of 62022TJ0181 (#97)', async () => {
    const citer = `${CELLAR}citer`;
    mockQuery.mockImplementation(async (q: string) => {
      if (typeof q !== 'string') return [];
      if (q.includes('cdm:work_cites_work')) {
        return q.includes(`<${canonicalWork('62022TJ0181')}>`)
          ? [makeRelationBinding({ relatedWork: citer, direction: 'incoming' })]
          : [];
      }
      if (q.includes('cdm:resource_legal_id_celex "') || q.includes('owl#sameAs')) {
        return celexWorkRows(q);
      }
      return [];
    });

    const params = eurlex_document_relations_resource.params!.parse({ celexNumber: '62022TJ0181' });
    const result = (await eurlex_document_relations_resource.handler(
      params,
      createMockContext({
        tenantId: 'test-tenant',
        errors: eurlex_document_relations_resource.errors,
      }),
    )) as Record<string, unknown>;

    expect(result.work_uri).toBe(canonicalWork('62022TJ0181'));
    expect(result.relations).toEqual([
      { relation_type: 'cites', direction: 'incoming', related_work_uri: citer },
    ]);
  });

  // --- #119: rows carry the related work's date and English title ---

  it('carries related_date and related_title on each row, omitting either when absent (#119)', async () => {
    const titled = `${CELLAR}titled`;
    const bare = `${CELLAR}bare`;
    mockQuery.mockImplementation(
      routeQuery({
        resolve: [makeResolveBinding(GDPR_WORK_URI)],
        cites: [
          {
            ...makeRelationBinding({
              relatedWork: titled,
              direction: 'incoming',
              relatedCelex: '62024CJ0001',
            }),
            relatedDateMax: { type: 'literal', value: '2026-09-01' },
            relatedTitleMax: {
              type: 'literal',
              value: 'Judgment of the Court of 1 September 2026.',
            },
          },
          makeRelationBinding({ relatedWork: bare, direction: 'incoming' }),
        ],
      }),
    );

    const params = eurlex_document_relations_resource.params!.parse({ celexNumber: '32016R0679' });
    const result = (await eurlex_document_relations_resource.handler(
      params,
      createMockContext({
        tenantId: 'test-tenant',
        errors: eurlex_document_relations_resource.errors,
      }),
    )) as { relations: Record<string, string>[] };

    expect(result.relations).toEqual([
      {
        relation_type: 'cites',
        direction: 'incoming',
        related_work_uri: titled,
        related_celex_number: '62024CJ0001',
        related_date: '2026-09-01',
        related_title: 'Judgment of the Court of 1 September 2026.',
      },
      { relation_type: 'cites', direction: 'incoming', related_work_uri: bare },
    ]);
    const cites = mockQuery.mock.calls
      .map((c) => c[0] as string)
      .find((q) => q.includes('cdm:work_cites_work')) as string;
    expect(cites).toContain('(MAX(STR(?relatedTitle)) AS ?relatedTitleMax)');
  });

  it('reads CELLAR’s undated placeholder as no related_date, in the result and over the wire (#184)', async () => {
    const placeholder = `${CELLAR}placeholder-measure`;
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
          {
            ...makeRelationBinding({
              relatedWork: placeholder,
              direction: 'incoming',
              relatedCelex: '72016L0680BEL_100000',
            }),
            relatedDateMax: { type: 'literal', value: '1001-01-01' },
          },
        ],
      }),
    );
    const expected = [
      {
        relation_type: 'national_transposition',
        direction: 'incoming',
        related_work_uri: CZECH_MEASURE_WORK_URI,
        related_celex_number: '72016L0680CZE_225030',
        related_member_state: 'CZE',
        related_date: '2019-02-27',
      },
      {
        relation_type: 'national_transposition',
        direction: 'incoming',
        related_work_uri: placeholder,
        related_celex_number: '72016L0680BEL_100000',
        related_member_state: 'BEL',
      },
    ];

    const params = eurlex_document_relations_resource.params!.parse({ celexNumber: '32016L0680' });
    const result = (await eurlex_document_relations_resource.handler(
      params,
      createMockContext({
        tenantId: 'test-tenant',
        errors: eurlex_document_relations_resource.errors,
      }),
    )) as { relations: Record<string, string>[] };
    expect(result.relations).toEqual(expected);

    const { result: read, error } = await readOverWire('eurlex://document/32016L0680/relations');
    expect(error).toBeUndefined();
    const text = read?.contents[0]?.text ?? '';
    expect(JSON.parse(text).relations).toEqual(expected);
    expect(text).not.toContain('1001-01-01');
  });

  // --- #100: the summary is newest-first and identical on every read ---

  it('orders every summary query by string date, then work URI, at both levels (#100)', async () => {
    mockQuery.mockImplementation(routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)] }));

    const params = eurlex_document_relations_resource.params!.parse({ celexNumber: '32016R0679' });
    await eurlex_document_relations_resource.handler(
      params,
      createMockContext({
        tenantId: 'test-tenant',
        errors: eurlex_document_relations_resource.errors,
      }),
    );

    const relationQueries = mockQuery.mock.calls
      .map((c) => c[0] as string)
      .filter((q) => q.includes('?relatedWork'));
    expect(relationQueries.length).toBeGreaterThan(0);
    for (const q of relationQueries) {
      expect(q).toContain('(MAX(STR(?relatedDate)) AS ?relatedDateMax)');
      expect(q).toContain('ORDER BY DESC(?relatedDateMax) ?relatedWork LIMIT 26 OFFSET 0');
    }
    const cites = relationQueries.find((q) => q.includes('cdm:work_cites_work')) as string;
    expect(cites.trimEnd().endsWith('ORDER BY ?direction DESC(?relatedDateMax) ?relatedWork')).toBe(
      true,
    );
  });

  // --- #221: national_transposition rows carry notification_date with zero extra queries ---

  describe('notification_date on national_transposition rows (#221)', () => {
    const NOTIF_PREDICATE = 'cdm:measure_national_implementing_date_notification';

    it('characterizes the query count: 1 resolve + 29 relation-type queries', async () => {
      mockQuery.mockImplementation(
        routeQuery({ resolve: [makeResolveBinding(DIRECTIVE_680_WORK_URI)] }),
      );

      const params = eurlex_document_relations_resource.params!.parse({
        celexNumber: '32016L0680',
      });
      await eurlex_document_relations_resource.handler(
        params,
        createMockContext({
          tenantId: 'test-tenant',
          errors: eurlex_document_relations_resource.errors,
        }),
      );

      // 1 CELEX resolution + 29 relation types = 30 queries total.
      expect(mockQuery).toHaveBeenCalledTimes(30);
    });

    it('returns notification_date on national_transposition rows (omitting placeholders), keeps zero extra queries, and omits it on other types', async () => {
      const fraWork = `${CELLAR}72022L2555FRA_202605675`;
      const placeholderWork = `${CELLAR}72022L2555IRL_100001`;
      const zonedWork = `${CELLAR}72022L2555DEU_100002`;
      const citeWork = `${CELLAR}citing-work`;
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(DIRECTIVE_680_WORK_URI)],
          nationalTransposition: [
            {
              ...makeRelationBinding({
                relatedWork: fraWork,
                direction: 'incoming',
                relatedCelex: '72016L0680FRA_202605675',
              }),
              relatedDateMax: { type: 'literal', value: '2014-07-17' },
              notificationDateMin: { type: 'literal', value: '2026-07-19' },
            },
            {
              ...makeRelationBinding({
                relatedWork: placeholderWork,
                direction: 'incoming',
                relatedCelex: '72016L0680IRL_100001',
              }),
              relatedDateMax: { type: 'literal', value: '1001-01-01' },
              notificationDateMin: { type: 'literal', value: '1001-01-01' },
            },
            {
              ...makeRelationBinding({
                relatedWork: zonedWork,
                direction: 'incoming',
                relatedCelex: '72016L0680DEU_100002',
              }),
              relatedDateMax: { type: 'literal', value: '2019-05-01' },
              notificationDateMin: { type: 'literal', value: '2020-01-15+01:00' },
            },
          ],
          cites: [
            {
              ...makeRelationBinding({
                relatedWork: citeWork,
                direction: 'incoming',
                relatedCelex: '32020R0001',
              }),
              relatedDateMax: { type: 'literal', value: '2020-02-01' },
              notificationDateMin: { type: 'literal', value: '2020-03-01' },
            },
          ],
        }),
      );

      const params = eurlex_document_relations_resource.params!.parse({
        celexNumber: '32016L0680',
      });
      const result = (await eurlex_document_relations_resource.handler(
        params,
        createMockContext({
          tenantId: 'test-tenant',
          errors: eurlex_document_relations_resource.errors,
        }),
      )) as { relations: Array<Record<string, unknown>> };

      // Exact same query count (1 resolve + 29 relation types = 30); zero added queries.
      expect(mockQuery).toHaveBeenCalledTimes(30);
      const sent = mockQuery.mock.calls.map((c) => c[0] as string);
      const ntQuery = sent.find((q) =>
        q.includes('cdm:measure_national_implementing_implements_resource_legal'),
      )!;
      expect(ntQuery).toContain('(MIN(STR(?notificationDate)) AS ?notificationDateMin)');
      expect(ntQuery).toContain(NOTIF_PREDICATE);
      expect(ntQuery).toContain(
        'FILTER(STR(?notificationDate) NOT IN ("1001-01-01", "1002-02-02"))',
      );
      const otherQueries = sent.filter(
        (q) =>
          q.includes('?relatedWork') &&
          !q.includes('cdm:measure_national_implementing_implements_resource_legal'),
      );
      expect(otherQueries).toHaveLength(28);
      for (const q of otherQueries) {
        expect(q).not.toContain(NOTIF_PREDICATE);
      }

      const expectedNt = [
        {
          relation_type: 'national_transposition',
          direction: 'incoming',
          related_work_uri: fraWork,
          related_celex_number: '72016L0680FRA_202605675',
          related_member_state: 'FRA',
          related_date: '2014-07-17',
          notification_date: '2026-07-19',
        },
        {
          relation_type: 'national_transposition',
          direction: 'incoming',
          related_work_uri: placeholderWork,
          related_celex_number: '72016L0680IRL_100001',
          related_member_state: 'IRL',
        },
        {
          relation_type: 'national_transposition',
          direction: 'incoming',
          related_work_uri: zonedWork,
          related_celex_number: '72016L0680DEU_100002',
          related_member_state: 'DEU',
          related_date: '2019-05-01',
          notification_date: '2020-01-15',
        },
      ];
      expect(result.relations.filter((r) => r.relation_type === 'national_transposition')).toEqual(
        expectedNt,
      );
      const citeRow = result.relations.find((r) => r.relation_type === 'cites');
      expect(citeRow).toBeDefined();
      expect(citeRow).not.toHaveProperty('notification_date');

      const { result: read, error } = await readOverWire('eurlex://document/32016L0680/relations');
      expect(error).toBeUndefined();
      const text = read?.contents[0]?.text ?? '';
      const wireRelations = (JSON.parse(text).relations as Array<Record<string, unknown>>).filter(
        (r) => r.relation_type === 'national_transposition',
      );
      expect(wireRelations).toEqual(expectedNt);
      expect(text).not.toContain('1001-01-01');
    });

    it('returns publication_date on national_transposition rows, absent for the no-date value, over the wire too (#260)', async () => {
      const measure = (code: string, doc: string, journal: string) => ({
        ...makeRelationBinding({
          relatedWork: `${CELLAR}${code}`,
          direction: 'incoming',
          relatedCelex: `72022L2555${code}`,
        }),
        relatedDateMax: { type: 'literal', value: doc },
        publicationDateMin: { type: 'literal', value: journal },
        notificationDateMin: { type: 'literal', value: '2026-10-21' },
      });
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(DIRECTIVE_680_WORK_URI)],
          nationalTransposition: [
            measure('HUN_202607957', '2026-10-21', '1001-01-01'),
            measure('BEL_202402838', '2024-05-17', '2024-05-17'),
          ],
        }),
      );

      const { result: read, error } = await readOverWire('eurlex://document/32022L2555/relations');
      expect(error).toBeUndefined();
      const { relations } = JSON.parse(read?.contents[0]?.text ?? '') as {
        relations: Array<Record<string, unknown>>;
      };
      expect(
        relations.map((r) => [r.related_date, r.publication_date, r.notification_date]),
      ).toEqual([
        ['2026-10-21', undefined, '2026-10-21'],
        ['2024-05-17', '2024-05-17', '2026-10-21'],
      ]);
      expect(relations[0]).not.toHaveProperty('publication_date');
    });
  });

  // --- #277: consolidated text base_act_celex ---

  describe('consolidated base_act_celex (#277)', () => {
    const CONS_GDPR_URI = `${CELLAR}5f2552c2-cc45-11e6-ad7c-01aa75ed71a1`;
    const CONS_TREATY_URI = `${CELLAR}66ce74de-866e-44e1-9b28-f32e1827bf8c`;
    const CONS_AGREEMENT_URI = `${CELLAR}7990e7a3-6885-11ea-b735-01aa75ed71a1`;
    const isBaseQuery = (q: string) => q.includes('SELECT ?baseCelex WHERE');

    it('includes base_act_celex on consolidated texts across sectors (handler and over wire), using BEST_EFFORT_READ_TIMEOUT_MS', async () => {
      for (const [celex, workUri, baseAct] of [
        ['02016R0679-20160504', CONS_GDPR_URI, '32016R0679'],
        ['02003T0000-20040501', CONS_TREATY_URI, '12003T/TXT'],
        ['02006A0901(01)-20090301', CONS_AGREEMENT_URI, '22006A0901(01)'],
      ] as const) {
        mockQuery.mockReset();
        mockQuery.mockImplementation(
          routeQuery({ resolve: [makeResolveBinding(workUri)], baseAct }),
        );
        const params = eurlex_document_relations_resource.params!.parse({ celexNumber: celex });
        const result = (await eurlex_document_relations_resource.handler(
          params,
          createMockContext({ errors: eurlex_document_relations_resource.errors }),
        )) as Record<string, unknown>;

        expect(result.base_act_celex).toBe(baseAct);
        expect(result.relations).toEqual([]);
        // 1 resolve + 29 relation types + 1 base-act lookup = 31
        expect(mockQuery).toHaveBeenCalledTimes(31);
        const baseCall = mockQuery.mock.calls.find((c) => isBaseQuery(c[0] as string));
        expect(baseCall?.[0]).toContain(
          `<${workUri}> cdm:act_consolidated_based_on_resource_legal ?baseWork .`,
        );
        expect(baseCall?.[2]).toEqual({ timeoutMs: BEST_EFFORT_READ_TIMEOUT_MS });
      }

      // Wire check for GDPR consolidated text
      mockQuery.mockReset();
      mockQuery.mockImplementation(
        routeQuery({ resolve: [makeResolveBinding(CONS_GDPR_URI)], baseAct: '32016R0679' }),
      );
      const { result: read, error } = await readOverWire(
        'eurlex://document/02016R0679-20160504/relations',
      );
      expect(error).toBeUndefined();
      const wire = JSON.parse(read?.contents[0]?.text ?? '') as Record<string, unknown>;
      expect(wire.base_act_celex).toBe('32016R0679');
    });

    it('omits base_act_celex and sends zero extra queries for non-consolidated CELEXes', async () => {
      mockQuery.mockImplementation(routeQuery({ resolve: [makeResolveBinding(GDPR_WORK_URI)] }));
      const params = eurlex_document_relations_resource.params!.parse({
        celexNumber: '32016R0679',
      });
      const result = (await eurlex_document_relations_resource.handler(
        params,
        createMockContext({ errors: eurlex_document_relations_resource.errors }),
      )) as Record<string, unknown>;

      expect(result).not.toHaveProperty('base_act_celex');
      expect(mockQuery).toHaveBeenCalledTimes(30);
      expect(mockQuery.mock.calls.filter((c) => isBaseQuery(c[0] as string))).toEqual([]);
    });

    it('omits base_act_celex when missing or lookup degrades, and propagates abort/RequestCancelled/non-McpError', async () => {
      // Missing base link
      mockQuery.mockImplementation(routeQuery({ resolve: [makeResolveBinding(CONS_GDPR_URI)] }));
      const params = eurlex_document_relations_resource.params!.parse({
        celexNumber: '02016R0679-20160504',
      });
      const missing = (await eurlex_document_relations_resource.handler(
        params,
        createMockContext({ errors: eurlex_document_relations_resource.errors }),
      )) as Record<string, unknown>;
      expect(missing).not.toHaveProperty('base_act_celex');

      // CELLAR failure degrades
      const baseRoute = routeQuery({ resolve: [makeResolveBinding(CONS_GDPR_URI)] });
      mockQuery.mockImplementation(async (q: string) => {
        if (isBaseQuery(q)) throw serviceUnavailable('timeout');
        return baseRoute(q);
      });
      const degraded = (await eurlex_document_relations_resource.handler(
        params,
        createMockContext({ errors: eurlex_document_relations_resource.errors }),
      )) as Record<string, unknown>;
      expect(degraded).not.toHaveProperty('base_act_celex');

      // Caller abort propagates
      const controller = new AbortController();
      mockQuery.mockImplementation(async (q: string) => {
        if (isBaseQuery(q)) {
          controller.abort();
          throw serviceUnavailable('aborted');
        }
        return baseRoute(q);
      });
      await expect(
        eurlex_document_relations_resource.handler(
          params,
          createMockContext({
            errors: eurlex_document_relations_resource.errors,
            signal: controller.signal,
          }),
        ),
      ).rejects.toThrow('aborted');

      // RequestCancelled propagates
      mockQuery.mockImplementation(async (q: string) => {
        if (isBaseQuery(q)) {
          throw new McpError(JsonRpcErrorCode.RequestCancelled, 'cancelled');
        }
        return baseRoute(q);
      });
      await expect(
        eurlex_document_relations_resource.handler(
          params,
          createMockContext({ errors: eurlex_document_relations_resource.errors }),
        ),
      ).rejects.toThrow('cancelled');

      // Non-McpError propagates
      mockQuery.mockImplementation(async (q: string) => {
        if (isBaseQuery(q)) throw new TypeError('unexpected');
        return baseRoute(q);
      });
      await expect(
        eurlex_document_relations_resource.handler(
          params,
          createMockContext({ errors: eurlex_document_relations_resource.errors }),
        ),
      ).rejects.toThrow('unexpected');
    });

    it('resolves a partial consolidated CELEX and decodes percent-encoded consolidated_version aliases (#295)', async () => {
      const partialWork = `${CELLAR}25ae2154-fe55-11f1-b38b-01aa75ed71a1`;
      mockQuery.mockImplementation(async (q: string) => {
        if (isBaseQuery(q)) return [{ baseCelex: { type: 'literal', value: '32023R1542' } }];
        if (
          q.includes(
            '<http://www.w3.org/2002/07/owl#sameAs> <http://publications.europa.eu/resource/celex/02023R1542-20261111>',
          ) &&
          q.includes('cdm:act_consolidated_date')
        ) {
          return [
            {
              celexNumber: { type: 'literal', value: '02023R1542-20261111' },
              work: { type: 'uri', value: partialWork },
              canonicalAlias: {
                type: 'uri',
                value: 'http://publications.europa.eu/resource/celex/02023R1542-20261111',
              },
            },
          ];
        }
        return [];
      });

      const params = eurlex_document_relations_resource.params!.parse({
        celexNumber: '02023R1542-20261111',
      });
      const result = (await eurlex_document_relations_resource.handler(
        params,
        createMockContext({ errors: eurlex_document_relations_resource.errors }),
      )) as Record<string, unknown>;

      expect(result).toMatchObject({
        celex_number: '02023R1542-20261111',
        work_uri: partialWork,
        base_act_celex: '32023R1542',
      });

      // Base act returns percent-encoded consolidated_version alias decoded.
      mockQuery.mockReset();
      mockQuery.mockImplementation(
        routeQuery({
          resolve: [makeResolveBinding(`${CELLAR}ba8c0621-0f01-11e4-a7d0-01aa75ed71a1`)],
          consolidated: [
            {
              ...makeRelationBinding({
                relatedWork: `${CELLAR}700327e1-8af4-437d-bea8-2c575008e4e0`,
                direction: 'incoming',
                relatedCelex: '02014D0029%2801%29-20170822',
              }),
              relatedDateMax: { type: 'literal', value: '2017-08-22' },
            },
          ],
        }),
      );
      const baseParams = eurlex_document_relations_resource.params!.parse({
        celexNumber: '32014D0029(01)',
      });
      const baseResult = (await eurlex_document_relations_resource.handler(
        baseParams,
        createMockContext({ errors: eurlex_document_relations_resource.errors }),
      )) as { relations: Array<Record<string, unknown>> };
      expect(baseResult.relations).toEqual([
        {
          relation_type: 'consolidated_version',
          direction: 'incoming',
          related_work_uri: `${CELLAR}700327e1-8af4-437d-bea8-2c575008e4e0`,
          related_celex_number: '02014D0029(01)-20170822',
          related_date: '2017-08-22',
        },
      ]);
    });
  });
});
