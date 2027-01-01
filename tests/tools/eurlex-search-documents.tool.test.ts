/**
 * @fileoverview Tests for eurlex_search_documents tool.
 * @module tests/tools/eurlex-search-documents.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  McpError,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eurlex_search_documents } from '@/mcp-server/tools/definitions/eurlex-search-documents.tool.js';
import {
  CELLAR_REQUEST_LIMIT_BYTES,
  sparqlRequestBytes,
} from '@/services/cellar-sparql/sparql-request-body.js';
import {
  CASE_LAW_WORKS,
  CELLAR,
  canonicalWork,
  caseWorkRows,
  celexWorkRows,
  type FixtureCaseWork,
  fixtureWork,
  isResolutionQuery,
  requestedCelex,
} from '../fixtures/cellar-works.js';
import { cellarOnTheWire } from '../helpers/cellar-wire.js';
import { readCommonMark } from '../helpers/commonmark.js';
import { assertInSortWindow, pageSpan, pagingClauses } from '../helpers/sort-window.js';

const RESOURCE_TYPE_BASE = 'http://publications.europa.eu/resource/authority/resource-type/';

/** Each category's members: a CELLAR authority code, or `CODE@S` for one admitted only in CELEX sector S. */
const EXPECTED_DOCUMENT_TYPE_FAMILIES = {
  REG: ['REG', 'REG_ADOPT_INTERNATION', 'REG_DEL', 'REG_FINANC', 'REG_IMPL'],
  DIR: ['DIR', 'DIR_DEL', 'DIR_IMPL'],
  DEC: ['DEC', 'DEC_ADOPT_INTERNATION', 'DEC_DEL', 'DEC_ENTSCHEID', 'DEC_FRAMW', 'DEC_IMPL'],
  TREATY: ['TREATY', 'PROT@1', 'DECLAR@1'],
  JUDG: ['JUDG'],
  OPIN_AG: ['OPIN_AG', 'VIEW_AG'],
  PROP: [
    'AMEND_PROP',
    'AMEND_PROP_DEC',
    'AMEND_PROP_DIR',
    'AMEND_PROP_REG',
    'JOINT_PROP_DEC',
    'JOINT_PROP_REG',
    'PROP_ACT',
    'PROP_DEC',
    'PROP_DEC_IMPL',
    'PROP_DEC_NO_ADDRESSEE',
    'PROP_DIR',
    'PROP_DRAFT',
    'PROP_JOINT_ACTION',
    'PROP_OPIN',
    'PROP_RECO',
    'PROP_REG',
    'PROP_REG_IMPL',
    'PROP_RES',
  ],
  REC: ['RECO', 'RECO_ADOPT_INTERNATION', 'RECO_DEC', 'RECO_RECO', 'RECO_REG'],
  COMMUNIC: ['COMMUNIC', 'JOINT_COMMUNIC', 'COMMUNIC_POSIT'],
  REPORT: [
    'REPORT',
    'JOINT_REPORT',
    'REPORT_SPECIAL',
    'REPORT_ANNUAL',
    'REPORT_ANNUAL_SPECIF',
    'REPORT_ANNUAL_DAS',
    'REPORT_ANNUAL_BUDGET',
    'REPORT_ANNUAL_EDF',
  ],
  SWD: [
    'SWD',
    'JOINT_SWD',
    'IMPACT_ASSESS',
    'IMPACT_ASSESS_SUM',
    'JOINT_IMPACT_ASSESS',
    'JOINT_IMPACT_ASSESS_SUM',
    'EVL',
    'EVL_SUM_EXE',
    'FC',
    'FC_SUM_EXE',
    'SYNOPSIS_REPORT_CONSULT',
    'JOINT_SYNOPSIS_REPORT_CONSULT',
  ],
  AGREE: [
    'AGREE_INTERNATION',
    'AGREE_PROT',
    'AGREE_AMEND',
    'CONVENTION',
    'EXCH_LET',
    'ARRANG',
    'MEMORANDUM_UNDERST',
    'WITHD_AGREE',
    'PROT@2',
  ],
} as const;

/**
 * The members a query's family `VALUES` block admits, in `EXPECTED_DOCUMENT_TYPE_FAMILIES`
 * form: `VALUES ?selectedType { … }` lists codes, `VALUES (?selectedType ?selectedSector)
 * { … }` pairs each code with a sector literal or `UNDEF`. `vars` names the type and
 * sector variables: the work's match, whose codes are IRIs, or the resolved-work
 * guard's (`canonCode`, `canonSector`, #204), whose codes are literals.
 */
function familyMembers(
  sparql: string,
  [typeVar, sectorVar] = ['selectedType', 'selectedSector'],
): string[] {
  const code = String.raw`(?:<[^>]*resource-type\/([^>]+)>|"([^"]+)")`;
  const scoped = new RegExp(`VALUES \\(\\?${typeVar} \\?${sectorVar}\\) \\{([^}]*)\\}`).exec(
    sparql,
  )?.[1];
  if (scoped !== undefined) {
    return [...scoped.matchAll(new RegExp(`\\(${code} (?:UNDEF|"([^"]*)")\\)`, 'g'))].map(
      ([, iri, literal, sector]) =>
        sector === undefined ? `${iri ?? literal}` : `${iri ?? literal}@${sector}`,
    );
  }
  const plain = new RegExp(`VALUES \\?${typeVar} \\{([^}]*)\\}`).exec(sparql)?.[1] ?? '';
  return [...plain.matchAll(new RegExp(code, 'g'))].map(([, iri, literal]) => `${iri ?? literal}`);
}

/**
 * The resolved-work guard following an unscoped family's match where the page is
 * decided (#204): a work's match stands unless another work holding its CELEX carries
 * the CELEX alias and no type of the family, its codes listed as literals.
 */
function resolvedWorkGuard(codes: readonly string[]): string {
  return `FILTER NOT EXISTS {
    ?aliasRival cdm:resource_legal_id_celex ?celexNumber .
    ?aliasRival <http://www.w3.org/2002/07/owl#sameAs> ?rivalAlias .
    FILTER(?aliasRival != ?work && ?rivalAlias = IRI(CONCAT("http://publications.europa.eu/resource/celex/", ENCODE_FOR_URI(STR(?celexNumber)))))
    FILTER NOT EXISTS {
      VALUES ?canonCode { ${codes.map((code) => `"${code}"`).join(' ')} }
      ?aliasRival cdm:work_has_resource-type ?canonType .
      FILTER(?canonType = IRI(CONCAT("${RESOURCE_TYPE_BASE}", ?canonCode)))
    }
  }`;
}

/** Complete sources without legal bases in fixtures whose work URI ends in its CELEX. */
function noBases(q: string) {
  if (!q.includes('cdm:resource_legal_based_on_resource_legal')) return;
  return [...q.matchAll(/<(http:\/\/publications\.europa\.eu\/resource\/cellar\/([^>]+))>/g)].map(
    ([, work, celex]) => ({
      actWork: { type: 'uri', value: work },
      ownCelex: { type: 'literal', value: celex },
    }),
  );
}

// --- Service mock ---
const mockQuery = vi.fn();
const resolvedCreator = [
  { agent: { type: 'uri', value: 'http://publications.europa.eu/resource/cellar/creator' } },
];
const isAuthorLookup = (q: string) => q.includes('SELECT DISTINCT ?agent WHERE');
/** A page whose matching creators cannot all fit must retain its inline author pattern. */
const manyCreators = Array.from({ length: 180 }, (_, n) => ({
  agent: { type: 'uri', value: `http://publications.europa.eu/resource/cellar/creator-${n}` },
}));
let mockMaxResults = 100;
vi.mock('@/services/cellar-sparql/cellar-sparql-service.js', () => ({
  getCellarSparqlService: () => ({
    query: mockQuery,
    queryWithContinuation: mockQuery,
    maxResults: mockMaxResults,
  }),
  CellarSparqlService: {
    bindingValue: (binding: Record<string, { value?: string }> | undefined, field: string) =>
      binding?.[field]?.value,
    parseBoolean: (lexical: string | undefined) =>
      lexical === '1' || lexical === 'true'
        ? true
        : lexical === '0' || lexical === 'false'
          ? false
          : undefined,
  },
}));

/**
 * Build a minimal SPARQL binding for a document result. Field names mirror the
 * GROUP BY projection the handler reads: `celex`, `types` (space-separated
 * resource-type URIs from GROUP_CONCAT), `docDate`, `docTitle`. Pass `types` a
 * space-joined list to simulate a multi-resource-type work (e.g. a corrigendum).
 */
function makeDocBinding(
  celex: string,
  opts: {
    workUri?: string;
    titledWork?: string;
    types?: string;
    date?: string;
    title?: string;
  } = {},
): Record<string, { type: string; value: string }> {
  const b: Record<string, { type: string; value: string }> = {
    celex: { type: 'literal', value: celex },
    work: {
      type: 'uri',
      value: opts.workUri ?? `http://publications.europa.eu/resource/cellar/${celex}`,
    },
  };
  // Mirrors MAX(?titledWork): the work URI that carried an English title in the
  // CELEX group. Present only when the document had a titled work (issue #24).
  if (opts.titledWork) b.titledWork = { type: 'uri', value: opts.titledWork };
  if (opts.types) b.types = { type: 'literal', value: opts.types };
  if (opts.date) b.docDate = { type: 'literal', value: opts.date };
  if (opts.title) b.docTitle = { type: 'literal', value: opts.title };
  return b;
}

/** The exact page SELECT, without the independent diagnostic arm (#322). */
function pageSelect(query: string): string {
  const prefix = 'SELECT * WHERE {\n  {';
  if (!query.startsWith(prefix)) return query;
  const end = query.lastIndexOf('\n  } UNION {\n    SELECT (COUNT(DISTINCT ?candidate)');
  if (end < 0) throw new Error('Missing CELLAR loading check');
  return query.slice(prefix.length, end);
}

/** Every text block of a tool result's content[], joined. */
function contentText(result: { content: unknown[] }): string {
  return result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
}

const withNotice = z.object({ notice: z.string() });

function expectSharedNotice(result: Awaited<ReturnType<typeof runToolContract>>): string {
  const { notice } = withNotice.parse(result.structuredContent);
  expect(readCommonMark(contentText(result))).toContain(notice);
  return notice;
}

/** The grouped search queries issued, without the page's follow-up work resolution. */
function searchQueries(): string[] {
  return mockQuery.mock.calls
    .map((c) => c[0] as string)
    .filter((q) => q.includes('GROUP BY ?celexNumber'));
}

/** True for the count of narrower concepts sent beside an exact-concept search (#258). */
const isNarrowerCount = (q: string) => q.includes('skos:broader+');

/** The one row CELLAR answers that count with. */
const narrowerCountRow = (count: number) => [
  { narrowerCount: { type: 'literal', value: String(count) } },
];

/** CELLAR holding no match for any query, and no narrower concept under any concept. */
const answerNothing = async (q: string) => (isNarrowerCount(q) ? narrowerCountRow(0) : []);

describe('eurlex_search_documents', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockMaxResults = 100;
  });

  describe('recent legislation missing a CELEX (#322)', () => {
    const count = (n: number) => ({ incompleteActs: { type: 'literal', value: String(n) } });

    it('keeps a measured zero distinct from an unavailable loading check', async () => {
      mockQuery.mockResolvedValue([count(0)]);
      const result = await runToolContract(eurlex_search_documents, { in_force: false });
      const notice = expectSharedNotice(result);
      expect(notice).toBe(
        'No documents matched the search criteria (include_consolidated=false, include_corrigenda=false, include_narrower=false, in_force=false). Broaden the search by setting in_force to true.',
      );
    });

    it('keeps negative filters and enabled flags in a first-page warning', async () => {
      mockQuery.mockResolvedValue([count(2)]);
      const result = await runToolContract(eurlex_search_documents, {
        in_force: false,
        include_consolidated: true,
      });
      const notice = expectSharedNotice(result);
      expect(notice).toContain('No rows returned for include_consolidated=true, in_force=false.');
      expect(notice).toContain('setting in_force to true');
      expect(result.structuredContent).toMatchObject({
        query_echo: {
          in_force: false,
          include_consolidated: true,
          include_corrigenda: false,
          include_narrower: false,
        },
      });
    });

    it.each([
      { keyword: 'industrial emissions' },
      { date_from: '2026-11-27' },
      { published_from: '2026-11-27' },
    ])('keeps the sentinel last across long CELEX ties for %o', async (filters) => {
      // At offset 4 CELLAR returned 129, 128, 130, 127 for a bare outer key.
      const date = 'published_from' in filters ? '?publicationDate' : '?docDate';
      const rows = [
        makeDocBinding('72024L1785MLT_202609127', { date: '2026-11-27' }),
        makeDocBinding('72024L1785MLT_202609128', { date: '2026-11-27' }),
        makeDocBinding('72024L1785MLT_202609129', { date: '2026-11-27' }),
        makeDocBinding('72024L1785MLT_202609130', { date: '2026-11-27' }),
        count(19),
      ];
      mockQuery.mockImplementation(async (q: string) =>
        q.includes('?incompleteActs') ? rows : [],
      );
      const result = await runToolContract(eurlex_search_documents, {
        ...filters,
        include_consolidated: true,
        include_corrigenda: true,
        limit: 3,
        offset: 4,
      });
      expect(result.structuredContent).toMatchObject({
        documents: [
          { celex_number: '72024L1785MLT_202609127' },
          { celex_number: '72024L1785MLT_202609128' },
          { celex_number: '72024L1785MLT_202609129' },
        ],
        has_more: true,
        next_offset: 7,
      });
      const text = readCommonMark(contentText(result));
      expect(text).toContain('72024L1785MLT_202609127');
      expect(text).not.toContain('72024L1785MLT_202609130');
      expect(searchQueries()[0]).toContain('?celexNumber LIMIT 4 OFFSET 4');
      expect(searchQueries()[0]?.endsWith(`ORDER BY DESC(${date}) STR(?celex)`)).toBe(true);
    });

    it('keeps date ties and the continuation row on later publication pages', async () => {
      const rows = ['32026R2841', '32026R2849', '32026R2870'].map((id) => ({
        ...makeDocBinding(id),
        publicationDate: { type: 'literal', value: '2026-12-23' },
      }));
      mockQuery.mockImplementation(async (q: string) =>
        q.includes('GROUP BY ?celexNumber') ? rows : [],
      );
      const result = await runToolContract(eurlex_search_documents, {
        published_from: '2026-12-21',
        document_type: 'REG',
        limit: 2,
        offset: 2,
      });
      expect(result.structuredContent).toMatchObject({
        documents: [{ celex_number: '32026R2841' }, { celex_number: '32026R2849' }],
        total: 2,
        has_more: true,
        next_offset: 4,
      });
      expect(contentText(result)).not.toContain('32026R2870');
    });

    it('keeps filter guidance beside the loading warning on an empty first page (#329)', async () => {
      mockQuery.mockImplementation(async (q: string) =>
        q.includes('?incompleteActs') ? [count(42)] : [],
      );
      const result = await runToolContract(eurlex_search_documents, {
        published_from: '2026-12-21',
        document_type: 'REG',
      });
      expect(result.structuredContent).toMatchObject({
        documents: [],
        total: 0,
        has_more: false,
        notice: expect.stringContaining('42 recently modified'),
      });
      const notice = expectSharedNotice(result);
      expect(notice).toMatch(/^No rows returned for document_type=REG,/);
      expect(notice).toContain('expanding the publication date range or removing document_type');
      expect(notice).toContain('Repeat the search later.');
      expect(notice).not.toContain('No documents matched');
      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(searchQueries()[0]).toContain('cdm:legislation_secondary');
      expect(searchQueries()[0]).toContain('SELECT\n  (SAMPLE');
      expect(searchQueries()[0]).toMatch(/ORDER BY DESC\(\?publicationDate\) STR\(\?celex\)$/);
    });

    it.each([0, 500])(
      'distinguishes an empty page at offset %i from a loading gap',
      async (offset) => {
        mockQuery.mockImplementation(async (q: string) =>
          q.includes('?incompleteActs') ? [count(1)] : [],
        );
        const result = await runToolContract(eurlex_search_documents, {
          keyword: 'Copernicus',
          document_type: 'REG',
          offset,
        });
        expect(result.structuredContent).toMatchObject({
          documents: [],
          total: 0,
          has_more: false,
          offset,
        });
        expect(result.structuredContent).not.toHaveProperty('next_offset');
        const notice = expectSharedNotice(result);
        expect(notice).toContain('1 recently modified secondary legislation work without a CELEX');
        if (offset) {
          expect(notice).toMatch(/^No rows at offset 500\..*Retry with offset 0\./);
          expect(notice).not.toMatch(/Broaden|No documents matched/);
        } else {
          expect(notice).toMatch(/^No rows returned for keyword=Copernicus,/);
          expect(notice).toContain('trying a shorter keyword or removing document_type');
          expect(notice).toContain('retry with the accented spelling');
        }
      },
    );

    it.each([0, 2])('never counts a diagnostic as a document at offset %i', async (offset) => {
      mockQuery.mockImplementation(async (q: string) =>
        q.includes('GROUP BY ?celexNumber')
          ? [count(1), makeDocBinding('32016R0679'), makeDocBinding('32024R1689')]
          : [],
      );
      const result = await runToolContract(eurlex_search_documents, {
        keyword: 'data',
        offset,
        limit: 1,
      });
      expect(result.structuredContent).toMatchObject({
        total: 1,
        documents: [{ celex_number: '32016R0679' }],
        has_more: true,
        next_offset: offset + 1,
        notice: expect.stringContaining('1 recently modified'),
      });
      expect(contentText(result)).toContain('1 recently modified');
      expect(contentText(result)).toContain(`offset=${offset + 1}`);
    });

    it('checks the UTC cutoff in both date ranges and only the applicable act families', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date('2026-12-30T12:00:00Z'));
        mockQuery.mockResolvedValue([]);
        for (const [filters, checked] of [
          [{ date_to: '2026-11-30' }, true],
          [{ document_type: 'DIR', published_to: '2026-12-01' }, true],
          [{ document_type: 'DEC', date_from: '2020-01-01' }, true],
          [{ document_type: 'PROP' }, false],
          [{ document_type: 'JUDG' }, false],
          [{ published_to: '2026-11-29' }, false],
          [{ date_to: '2026-11-29', published_to: '2026-12-10' }, false],
        ] as const) {
          const result = await runToolContract(eurlex_search_documents, filters);
          expect(result.isError).toBeFalsy();
          expect(searchQueries().at(-1)?.includes('?incompleteActs')).toBe(checked);
          expect(contentText(result)).toContain('Broaden');
        }
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('keeps a near-limit request intact and discloses the skipped check', async () => {
    const { result, queries } = await cellarOnTheWire(
      mockQuery,
      () => runToolContract(eurlex_search_documents, { keyword: 'z'.repeat(6800) }),
      { rows: [] },
    );
    expect(result.isError).toBeFalsy();
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain('z'.repeat(6800));
    expect(queries[0]).not.toContain('?incompleteActs');
    expect(result.structuredContent).toMatchObject({
      total: 0,
      notice: expect.stringContaining('could not be checked'),
    });
    const notice = expectSharedNotice(result);
    expect(notice).toMatch(/^No rows returned for keyword=.*trying a shorter keyword/);
    expect(notice).toContain('Retry later for recent acts.');
    expect(notice).not.toContain('No documents matched');
  });

  it('keeps English when present and reads national metadata for the selected page (#335)', async () => {
    const celex = '82025DE0327(51)';
    const uri = 'http://publications.europa.eu/resource/cellar/german';
    const ecli = 'ECLI:DE:BGH:2025:270325UIZR186.17.0';
    const title = 'BGH; 2025-03-27; I ZR 186/17';
    mockQuery.mockImplementation(async (q: string) => {
      if (isAuthorLookup(q)) return resolvedCreator;
      if (q.includes('GROUP BY ?celex'))
        return [
          makeDocBinding(celex, { workUri: uri }),
          makeDocBinding('82003XX1212(01)', { title: 'EFTA Court' }),
          makeDocBinding('32016R0679'),
        ];
      if (!q.includes('cdm:work_title')) return [];
      const nationalWork = { type: 'uri', value: uri };
      return [
        {
          nationalWork,
          nationalTitle: { value: title },
          nationalCountry: {
            value: 'http://publications.europa.eu/resource/authority/country/DEU',
          },
          nationalEcli: { value: ecli },
        },
        {
          nationalWork: { value: 'http://publications.europa.eu/resource/cellar/82003XX1212(01)' },
          nationalTitle: { value: 'Other title' },
          nationalCountry: {
            value: 'http://publications.europa.eu/resource/authority/corporate-body/EFTA_SUC',
          },
        },
      ];
    });
    const result = await runToolContract(eurlex_search_documents, {
      author_institution: 'Bundesgerichtshof',
    });
    const { documents } = eurlex_search_documents.output.parse(result.structuredContent);
    expect(documents[0]).toMatchObject({ celex_number: celex, title, ecli, countries: ['DEU'] });
    expect(documents[1]?.title).toBe('EFTA Court');
    expect(documents[1]).not.toHaveProperty('countries');
    expect(documents[2]).not.toHaveProperty('title');
    const text = readCommonMark(contentText(result));
    for (const value of [title, ecli, 'DEU']) expect(text).toContain(value);
    const queries = mockQuery.mock.calls.filter(([q]) => q.includes('cdm:work_title'));
    expect(queries).toHaveLength(1);
    expect(queries[0]?.[0]).not.toContain('32016R0679');
  });

  // --- Happy paths ---

  it('returns matched documents on success', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([
      makeDocBinding('32016R0679', {
        date: '2016-04-27',
        title: 'General Data Protection Regulation',
        types: 'http://publications.europa.eu/resource/authority/resource-type/REG',
      }),
      makeDocBinding('32022R0868', { date: '2022-05-30' }),
    ]);

    const input = eurlex_search_documents.input.parse({ keyword: 'data', limit: 20 });
    const result = await eurlex_search_documents.handler(input, ctx);

    expect(result.total).toBe(2);
    expect(result.offset).toBe(0);
    expect(result.documents[0]?.celex_number).toBe('32016R0679');
    expect(result.documents[0]?.title).toBe('General Data Protection Regulation');
    expect(result.documents[0]?.date).toBe('2016-04-27');
    // resource_type should be resolved to a human-readable label
    expect(result.documents[0]?.resource_type).toBe('Regulation');
    // Sparse row: no type/date/title
    expect(result.documents[1]?.resource_type).toBeUndefined();
  });

  it('reads CELLAR’s undated placeholder as no date on both surfaces, keeping the row where it sorted (#184)', async () => {
    // Newest first as CELLAR sorts them: the placeholder after every real date, before
    // the works with no date at all, so moving the placeholder row shows.
    mockQuery.mockResolvedValue([
      makeDocBinding('31995L0046', { date: '1995-10-24' }),
      makeDocBinding('71995L0046BEL_101325', { date: '1001-01-01' }),
      makeDocBinding('71995L0046BEL_101326'),
    ]);

    const result = await runToolContract(eurlex_search_documents, { keyword: 'data' });

    expect(result.isError).toBeFalsy();
    const structured = eurlex_search_documents.output.parse(result.structuredContent);
    expect(structured.documents.map((d) => [d.celex_number, d.date])).toEqual([
      ['31995L0046', '1995-10-24'],
      ['71995L0046BEL_101325', undefined],
      ['71995L0046BEL_101326', undefined],
    ]);
    expect(structured.documents[1]).not.toHaveProperty('date');
    const text = contentText(result);
    expect(text).toContain('**Date:** 1995-10-24');
    expect(text).not.toContain('1001-01-01');
  });

  it('passes offset and limit to query', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

    const input = eurlex_search_documents.input.parse({
      keyword: 'regulation',
      offset: 20,
      limit: 10,
    });
    const result = await eurlex_search_documents.handler(input, ctx);

    expect(result.offset).toBe(20);
    // The public page stays at 10 while one additional row proves continuation.
    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    expect(sparql).toContain('LIMIT 11');
    expect(sparql).toContain('OFFSET 20');
  });

  it.each(Object.entries(EXPECTED_DOCUMENT_TYPE_FAMILIES))(
    'applies the verified %s authority-type family with exact VALUES membership',
    async (documentType, expectedMembers) => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });
      mockQuery.mockResolvedValue([makeDocBinding('32016L0680')]);

      const input = eurlex_search_documents.input.parse({ document_type: documentType });
      await eurlex_search_documents.handler(input, ctx);

      const sparql = mockQuery.mock.calls[0]?.[0] as string;
      expect(familyMembers(sparql)).toEqual(expectedMembers);
      // The resolved-work guard tests the same members (#204).
      expect(familyMembers(sparql, ['canonCode', 'canonSector'])).toEqual(expectedMembers);
    },
  );

  describe('a family with a sector-scoped member (#205)', () => {
    const TREATY_VALUES = `VALUES (?selectedType ?selectedSector) { (<${RESOURCE_TYPE_BASE}TREATY> UNDEF) (<${RESOURCE_TYPE_BASE}PROT> "1") (<${RESOURCE_TYPE_BASE}DECLAR> "1") }`;
    /**
     * The resolved-work guard (#204) of a family with a scoped member: the rival holds
     * the work's CELEX, so it is tested against the same sector as the work.
     */
    const TREATY_GUARD = `FILTER NOT EXISTS {
    ?aliasRival cdm:resource_legal_id_celex ?celexNumber .
    ?aliasRival <http://www.w3.org/2002/07/owl#sameAs> ?rivalAlias .
    FILTER(?aliasRival != ?work && ?rivalAlias = IRI(CONCAT("http://publications.europa.eu/resource/celex/", ENCODE_FOR_URI(STR(?celexNumber)))))
    FILTER NOT EXISTS {
      VALUES (?canonCode ?canonSector) { ("TREATY" UNDEF) ("PROT" "1") ("DECLAR" "1") }
      ?aliasRival cdm:work_has_resource-type ?canonType .
      FILTER(?canonType = IRI(CONCAT("${RESOURCE_TYPE_BASE}", ?canonCode)))
      FILTER(!BOUND(?canonSector) || STRSTARTS(STR(?celexNumber), ?canonSector))
    }
  }`;

    /**
     * The work's own CELEX is read through COALESCE: beside the resolved-work guard,
     * CELLAR drops every row a bare `STRSTARTS(STR(?celexNumber), …)` admits through a
     * sector-scoped member (TREATY with "subsidiarity": 3 rows of 14; live, 2026-11-17).
     */
    it('tests the work’s own CELEX after the type match', async () => {
      mockQuery.mockResolvedValue([makeDocBinding('12016E/PRO/02')]);

      await runToolContract(eurlex_search_documents, { document_type: 'TREATY' });

      const sparql = searchQueries()[0] ?? '';
      expect(sparql).toContain(`?work cdm:resource_legal_id_celex ?celexNumber .
  ${TREATY_VALUES}
  ?work cdm:work_has_resource-type ?selectedType .
  FILTER(!BOUND(?selectedSector) || STRSTARTS(STR(COALESCE(?celexNumber)), ?selectedSector))
  ${TREATY_GUARD}
  OPTIONAL { ?work cdm:work_has_resource-type ?type . }`);
      // No consolidated arm, so nothing binds a basic act's CELEX.
      expect(sparql).not.toContain('?basicCelex');
    });

    it('tests the work’s own CELEX the same way in the page subquery of a dated search', async () => {
      mockQuery.mockResolvedValue([makeDocBinding('12016E/PRO/02', { date: '2016-06-07' })]);

      await runToolContract(eurlex_search_documents, {
        document_type: 'TREATY',
        date_from: '2016-01-01',
      });

      const sparql = searchQueries()[0] ?? '';
      const clause = `${TREATY_VALUES}
  ?work cdm:work_has_resource-type ?selectedType .
  FILTER(!BOUND(?selectedSector) || STRSTARTS(STR(COALESCE(?celexNumber)), ?selectedSector))
  ${TREATY_GUARD}`;
      expect(sparql.split(clause)).toHaveLength(2);
      expect(sparql.indexOf(clause)).toBeLessThan(
        sparql.indexOf('GROUP BY ?celexNumber ORDER BY DESC(?pageDate)'),
      );
    });

    it('scopes the guard’s AGREE protocol to sector 2, as the work’s match is (#204)', async () => {
      mockQuery.mockResolvedValue([makeDocBinding('22016A1001(01)')]);

      await runToolContract(eurlex_search_documents, { document_type: 'AGREE' });

      const sparql = searchQueries()[0] ?? '';
      expect(familyMembers(sparql, ['canonCode', 'canonSector'])).toEqual(
        EXPECTED_DOCUMENT_TYPE_FAMILIES.AGREE,
      );
      const guardTail = `      FILTER(?canonType = IRI(CONCAT("${RESOURCE_TYPE_BASE}", ?canonCode)))
      FILTER(!BOUND(?canonSector) || STRSTARTS(STR(?celexNumber), ?canonSector))
    }
  }`;
      expect(sparql).toContain(guardTail);
    });

    it('tests a consolidated text on its basic act’s CELEX, outside every UNION arm, in the page subquery alone', async () => {
      mockQuery.mockResolvedValue([makeDocBinding('02016E/TXT-20160901', { date: '2016-09-01' })]);

      await runToolContract(eurlex_search_documents, {
        document_type: 'TREATY',
        include_consolidated: true,
        date_from: '2016-01-01',
        date_to: '2026-12-31',
      });

      const sparql = searchQueries()[0] ?? '';
      const clause = `${TREATY_VALUES}
  {
    ?work cdm:work_has_resource-type ?selectedType .
  } UNION {
    ?work cdm:work_has_resource-type <${RESOURCE_TYPE_BASE}CONS_TEXT> ;
      cdm:act_consolidated_based_on_resource_legal ?basicAct .
    ?basicAct cdm:work_has_resource-type ?selectedType .
    OPTIONAL { ?basicAct cdm:resource_legal_id_celex ?basicCelex . }
  }
  FILTER(!BOUND(?selectedSector) || STRSTARTS(STR(COALESCE(?basicCelex, ?celexNumber)), ?selectedSector))`;
      // Page-first form: the paging subquery carries the clause, closed by the
      // resolved-work guard (#204); the outer query matches no type.
      expect(sparql.split(clause)).toHaveLength(2);
      expect(sparql.split(`${clause}\n  ${TREATY_GUARD}`)).toHaveLength(2);
      expect(sparql.indexOf(clause)).toBeLessThan(
        sparql.indexOf('GROUP BY ?celexNumber ORDER BY DESC(?pageDate)'),
      );
      expect(sparql.match(/STRSTARTS\(STR\(COALESCE/g)).toHaveLength(1);
      // The guard's own sector test, once.
      expect(sparql.match(/STRSTARTS\(STR\(/g)).toHaveLength(2);
    });

    it('holds PROT in no family without a CELEX sector (#201)', async () => {
      for (const documentType of Object.keys(EXPECTED_DOCUMENT_TYPE_FAMILIES)) {
        mockQuery.mockReset();
        mockQuery.mockResolvedValue([makeDocBinding('22016A1001(01)')]);
        await eurlex_search_documents.handler(
          eurlex_search_documents.input.parse({ document_type: documentType }),
          createMockContext({ errors: eurlex_search_documents.errors }),
        );
        expect(familyMembers(mockQuery.mock.calls[0]?.[0] as string)).not.toContain('PROT');
      }
    });

    it('says in both document_type descriptions that TREATY takes the protocols and declarations annexed to the Treaties', () => {
      const { properties } = z.toJSONSchema(eurlex_search_documents.input, { io: 'input' });
      const descriptions = [
        ...JSON.stringify(properties?.document_type).matchAll(/"description":"((?:[^"\\]|\\.)*)"/g),
      ].map(([, text]) => text ?? '');
      const categoryDescriptions = descriptions.filter((text) => text.includes('REG='));
      expect(categoryDescriptions).toHaveLength(2);
      for (const text of categoryDescriptions) {
        expect(text).toMatch(/TREATY=Treat(?:y|ies) \([^)]*protocols and declarations[^)]*\)/);
      }
    });
  });

  describe.each([false, true])('with include_consolidated %s', (includeConsolidated) => {
    it.each(
      Object.entries(EXPECTED_DOCUMENT_TYPE_FAMILIES).filter(([, members]) =>
        members.every((member) => !member.includes('@')),
      ),
    )(
      'emits the %s family clause, which has no sector-scoped member, with no sector test (#205), closed by the resolved-work guard outside every UNION arm (#204)',
      async (documentType, codes) => {
        mockQuery.mockResolvedValue([makeDocBinding('32016L0680')]);

        await eurlex_search_documents.handler(
          eurlex_search_documents.input.parse({
            document_type: documentType,
            include_consolidated: includeConsolidated,
          }),
          createMockContext({ errors: eurlex_search_documents.errors }),
        );

        const sparql = mockQuery.mock.calls[0]?.[0] as string;
        const values = `VALUES ?selectedType { ${codes.map((code) => `<${RESOURCE_TYPE_BASE}${code}>`).join(' ')} }`;
        const typeMatch = includeConsolidated
          ? `{
    ?work cdm:work_has_resource-type ?selectedType .
  } UNION {
    ?work cdm:work_has_resource-type <${RESOURCE_TYPE_BASE}CONS_TEXT> ;
      cdm:act_consolidated_based_on_resource_legal ?basicAct .
    ?basicAct cdm:work_has_resource-type ?selectedType .
  }`
          : '?work cdm:work_has_resource-type ?selectedType .';
        // The lines on either side pin that nothing else is added before or after the clause.
        expect(sparql).toContain(`?work cdm:resource_legal_id_celex ?celexNumber .
  ${values}
  ${typeMatch}
  ${resolvedWorkGuard(codes)}
  OPTIONAL { ?work cdm:work_has_resource-type ?type . }`);
        expect(sparql).not.toContain('?selectedSector');
        expect(sparql).not.toContain('?canonSector');
        expect(sparql).not.toContain('?basicCelex');
      },
    );
  });

  describe('the resolved-work guard on a document_type match (#204)', () => {
    const REPORT_GUARD = resolvedWorkGuard(EXPECTED_DOCUMENT_TYPE_FAMILIES.REPORT);

    it.each([
      ['the flat query', {}, 'GROUP BY ?celexNumber ORDER BY DESC(?docDate)'],
      [
        'the page subquery alone, not the outer row pattern',
        { date_from: '1987-01-01' },
        'GROUP BY ?celexNumber ORDER BY DESC(?pageDate)',
      ],
    ])(
      'tests a work’s family match on the work its CELEX resolves to in %s',
      async (_, dates, decidingGroup) => {
        mockQuery.mockResolvedValue([makeDocBinding('51988DC0239')]);

        await runToolContract(eurlex_search_documents, { document_type: 'REPORT', ...dates });

        const sparql = searchQueries()[0] ?? '';
        // Once, inside the query that decides which CELEX make the page.
        expect(sparql.split(REPORT_GUARD)).toHaveLength(2);
        expect(sparql.match(/\?aliasRival cdm:resource_legal_id_celex/g)).toHaveLength(1);
        expect(sparql.indexOf(REPORT_GUARD)).toBeLessThan(sparql.indexOf(decidingGroup));
        // Required, never OPTIONAL: the alias triple must hold for a copy to be dropped.
        expect(sparql).not.toMatch(/OPTIONAL \{\s*\?aliasRival/);
      },
    );

    it('adds no guard to a search without document_type', async () => {
      mockQuery.mockResolvedValue([makeDocBinding('51988DC0239')]);

      await runToolContract(eurlex_search_documents, { date_from: '1987-01-01' });

      expect(searchQueries()[0]).not.toContain('?aliasRival');
    });

    /**
     * The guard lengthens every typed search, and CELLAR refuses a request over 8,192
     * bytes. A consolidated, keyword, date-bounded search carries the most beside the
     * guard; AGREE also has a sector-scoped member.
     */
    it('keeps a consolidated AGREE keyword search over a year within CELLAR’s request limit', async () => {
      mockQuery.mockImplementation(async (q: string) =>
        q.includes('GROUP BY ?celexNumber') ? [makeDocBinding('02002A0430(06)-20121022')] : [],
      );

      const result = await runToolContract(eurlex_search_documents, {
        document_type: 'AGREE',
        include_consolidated: true,
        keyword: 'government procurement',
        date_from: '2012-01-01',
        date_to: '2012-12-31',
      });

      expect(result.isError).toBeFalsy();
      expect(sparqlRequestBytes(searchQueries()[0] ?? '')).toBeLessThanOrEqual(
        CELLAR_REQUEST_LIMIT_BYTES,
      );
    });
  });

  it('keeps drafts and lookalike authority types outside finalized-act families', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('32026R1844')]);

    await eurlex_search_documents.handler(
      eurlex_search_documents.input.parse({ document_type: 'REG' }),
      ctx,
    );

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    expect(sparql).not.toContain(`<${RESOURCE_TYPE_BASE}REG_DRAFT>`);
    expect(sparql).not.toContain(`<${RESOURCE_TYPE_BASE}REG_IMPL_DRAFT>`);
    expect(sparql).not.toContain(`<${RESOURCE_TYPE_BASE}DIRECTORY>`);
  });

  it.each(['COMMUNIC', 'REPORT', 'SWD', 'AGREE'] as const)(
    'keeps intra-EU agreements, Parliament resolutions, and drafts out of %s (#201)',
    async (documentType) => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });
      mockQuery.mockResolvedValue([makeDocBinding('52020DC0301')]);

      await eurlex_search_documents.handler(
        eurlex_search_documents.input.parse({ document_type: documentType }),
        ctx,
      );

      const codes = familyMembers(mockQuery.mock.calls[0]?.[0] as string).map(
        (member) => member.split('@')[0],
      );
      expect(codes.length).toBeGreaterThan(0);
      for (const excluded of [
        'AGREE',
        'AGREE_EUMS',
        'AGREE_INTERINSTIT',
        'AGREE_INTERNAL',
        'INFO_COMMUNIC',
        'OWNINI_REPORT',
        'VERBATIM_REPORT',
        'WORK_DOC',
      ]) {
        expect(codes).not.toContain(excluded);
      }
      expect(codes.filter((code) => code?.endsWith('_DRAFT'))).toEqual([]);
    },
  );

  it('admits consolidated international agreements under AGREE through the basic act (#201)', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([
      makeDocBinding('02002A0430(06)-20121022', {
        types: `${RESOURCE_TYPE_BASE}CONS_TEXT`,
        title: 'Agreement on Government Procurement (consolidated)',
      }),
    ]);

    const result = await eurlex_search_documents.handler(
      eurlex_search_documents.input.parse({ document_type: 'AGREE', include_consolidated: true }),
      ctx,
    );

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    expect(sparql).toContain(`<${RESOURCE_TYPE_BASE}CONS_TEXT>`);
    expect(sparql).toContain('cdm:act_consolidated_based_on_resource_legal ?basicAct');
    expect(sparql).toContain('?basicAct cdm:work_has_resource-type ?selectedType');
    expect(sparql).toContain(`<${RESOURCE_TYPE_BASE}AGREE_INTERNATION>`);
    expect(result.documents[0]?.is_consolidated).toBe(true);
  });

  it.each([
    ['JOINT_SWD', 'SWD', 'Joint Staff Working Document'],
    [
      'COMMUNIC_POSIT',
      'COMMUNIC',
      'Communication of the Commission on Council’s Position at 1st Reading',
    ],
    ['WITHD_AGREE', 'AGREE', 'Withdrawal Agreement'],
    ['PROT', 'TREATY', 'Protocol'],
    ['DECLAR', 'TREATY', 'Declaration'],
    ['PROT', 'AGREE', 'Protocol'],
  ])(
    'labels a %s row admitted by %s on both surfaces (#201, #205)',
    async (code, documentType, label) => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });
      mockQuery.mockResolvedValue([
        makeDocBinding('52021SC0084', { types: `${RESOURCE_TYPE_BASE}${code}`, title: 'Example' }),
      ]);

      const result = await eurlex_search_documents.handler(
        eurlex_search_documents.input.parse({ document_type: documentType }),
        ctx,
      );

      expect(result.documents[0]?.resource_type).toBe(label);
      const text = (eurlex_search_documents.format!(result)[0] as { text: string }).text;
      expect(text).toContain(`**Type:** ${label}`);
    },
  );

  it('names every document category in both document_type descriptions (#201)', () => {
    const { properties } = z.toJSONSchema(eurlex_search_documents.input, { io: 'input' });
    const descriptions = [
      ...JSON.stringify(properties?.document_type).matchAll(/"description":"((?:[^"\\]|\\.)*)"/g),
    ].map(([, text]) => text ?? '');
    const categoryDescriptions = descriptions.filter((text) => text.includes('REG='));
    expect(categoryDescriptions).toHaveLength(2);
    for (const text of categoryDescriptions) {
      for (const family of Object.keys(EXPECTED_DOCUMENT_TYPE_FAMILIES)) {
        expect(text).toContain(`${family}=`);
      }
    }
  });

  it('targets live RECO types instead of the unbound REC_SOFT code', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('32026H1835')]);

    await eurlex_search_documents.handler(
      eurlex_search_documents.input.parse({ document_type: 'REC' }),
      ctx,
    );

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    expect(sparql).toContain(`<${RESOURCE_TYPE_BASE}RECO>`);
    expect(sparql).not.toContain(`<${RESOURCE_TYPE_BASE}REC_SOFT>`);
    expect(sparql).not.toContain(`<${RESOURCE_TYPE_BASE}RECO_DRAFT>`);
  });

  it('returns and renders a newly admitted sibling type with its human-readable label', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([
      makeDocBinding('32011L0042', {
        types: `${RESOURCE_TYPE_BASE}DIR_IMPL`,
        title: 'Implementing directive example',
      }),
    ]);

    const result = await eurlex_search_documents.handler(
      eurlex_search_documents.input.parse({ document_type: 'DIR' }),
      ctx,
    );

    expect(result.documents[0]?.resource_type).toBe('Implementing Directive');
    const text = (eurlex_search_documents.format!(result)[0] as { text: string }).text;
    expect(text).toContain('**Type:** Implementing Directive');
  });

  describe('Effective dates (#338)', () => {
    const transposition = {
      ...makeDocBinding('32025L0001', { date: '2025-01-01' }),
      publicationDate: { type: 'literal', value: '2025-01-02' },
      effectiveDates: { type: 'literal', value: '2027-01-30 2027-01-29 2027-01-30' },
    };
    it('pages once per CELEX by earliest matching date including inside the loading check', async () => {
      mockQuery
        .mockResolvedValueOnce([transposition, { incompleteActs: { type: 'literal', value: '2' } }])
        .mockResolvedValue([]);
      const filters = {
        effective_from: '2027-01-01',
        effective_to: '2027-06-30',
        effective_type: 'transposition',
        published_from: '2025-01-01',
        date_from: '2025-01-01',
        document_type: 'DIR',
      };
      const result = await runToolContract(eurlex_search_documents, filters);
      expect(result.structuredContent).toMatchObject({
        query_echo: filters,
        documents: [
          {
            celex_number: '32025L0001',
            date: '2025-01-01',
            publication_date: '2025-01-02',
            effective_dates: ['2027-01-29', '2027-01-30'],
          },
        ],
        notice: expect.stringContaining('recently modified'),
      });
      expect(contentText(result)).toContain('**Effective dates:** 2027-01-29, 2027-01-30');
      const [query] = searchQueries();
      expect(query).toContain('cdm:directive_date_transposition ?effective');
      expect(query).toContain('MIN(STR(?effective)) AS ?pageFirst');
      expect(query).toContain('ORDER BY ?pageFirst STR(?celexNumber) LIMIT 21 OFFSET 0');
      expect(query).toContain('ORDER BY ?firstEffective STR(?celex)');
      expect(query).toContain('FILTER(?effective <= "2027-06-30"^^xsd:date)');
    });

    it.each([{ effective_from: '2027-01-01' }, { effective_to: '2027-01-31' }])(
      'uses a single bound alone and suggests broadening an empty range %j',
      async (filters) => {
        mockQuery.mockResolvedValue([]);
        const result = await runToolContract(eurlex_search_documents, filters);
        expect(result.structuredContent).toMatchObject({
          query_echo: { ...filters, effective_type: 'effect' },
          documents: [],
          notice: expect.stringContaining('expanding the effective date range'),
        });
        expect(searchQueries()[0]).toContain('cdm:resource_legal_date_entry-into-force ?effective');
        expect(searchQueries()[0]).toContain('!STRSTARTS(STR(?celexNumber), "0")');
      },
    );

    it.each([
      [{ effective_type: 'deadline', keyword: 'oil' }, 'effective_type_without_range'],
      [{ effective_from: '2027-02-29' }, 'invalid_date_range'],
      [{ effective_from: '2027-01-04', effective_to: '2027-01-01' }, 'invalid_date_range'],
      [{ effective_from: '', effective_to: '', effective_type: '' }, 'no_filters'],
    ] as const)('rejects %j before querying', async (filters, reason) => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });
      await expect(
        eurlex_search_documents.handler(eurlex_search_documents.input.parse(filters), ctx),
      ).rejects.toMatchObject({ data: { reason } });
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('keeps the upper bound at the sort window and warns about repeated CELEX numbers', async () => {
      mockQuery.mockResolvedValueOnce([transposition]).mockResolvedValue([]);
      const result = await runToolContract(eurlex_search_documents, {
        offset: 9999,
        effective_to: '2027-06-30',
        effective_type: 'transposition',
      });
      expect(result.structuredContent).toMatchObject({
        has_more: false,
        notice: expect.stringContaining('effective_from=2027-01-29, effective_to=2027-06-30'),
      });
      expect(contentText(result)).toContain('CELEX numbers can repeat');
      expect(searchQueries()[0]).toContain('LIMIT 1 OFFSET 9999');
    });

    it('filters individual end axioms before paging and includes consolidations on request', async () => {
      mockQuery.mockResolvedValue([]);
      await runToolContract(eurlex_search_documents, {
        effective_type: 'ENDS',
        effective_from: '2027-01-01',
        include_consolidated: true,
      });
      const [q] = searchQueries();
      expect(q).toContain('annotatedTarget> ?effective');
      expect(q).toContain('FIN/VAL/PART');
      expect(q).toContain('FIN/MANDAT');
      expect(q).not.toContain('!STRSTARTS(STR(?celexNumber), "0")');
      for (const d of ['1001-01-01', '1002-02-02', '9999-12-31']) expect(q).toContain(d);
    });
  });

  describe('Official Journal publication dates (#308)', () => {
    it('pages by first publication, retaining the separate document date on both surfaces', async () => {
      mockQuery
        .mockResolvedValueOnce([
          {
            ...makeDocBinding('32016R0679', { date: '2016-04-27' }),
            publicationDate: { type: 'literal', value: '2016-05-04' },
          },
        ])
        .mockResolvedValue([]);
      const filters = {
        published_from: '2016-05-04',
        published_to: '2016-05-04',
        date_from: '2016-04-01',
        date_to: '2016-04-30',
        document_type: 'REG',
      };
      const result = await runToolContract(eurlex_search_documents, filters);
      expect(result.structuredContent).toMatchObject({
        query_echo: filters,
        documents: [
          { celex_number: '32016R0679', date: '2016-04-27', publication_date: '2016-05-04' },
        ],
      });
      const rendered = readCommonMark(contentText(result));
      for (const value of [
        '2016-04-27',
        '⟨strong⟩Published:⟨/strong⟩ 2016-05-04',
        'published_from',
        'published_to',
      ]) {
        expect(rendered).toContain(value);
      }
      const [query] = searchQueries();
      expect(query).toContain('cdm:official-journal-act_date_publication');
      expect(query).toContain('cdm:resource_legal_published_in_official-journal');
      expect(query).toContain('cdm:publication_general_date_publication');
      expect(query).toContain('FILTER(?earlier < ?published)');
      expect(query).toContain('FILTER(?date <= "2016-04-30"^^xsd:date)');
      expect(query).toContain('FILTER(?published >= "2016-05-04"^^xsd:date)');
      expect(query).toContain('FILTER(?published <= "2016-05-04"^^xsd:date)');
      expect(query).toContain('ORDER BY DESC(?pagePublication) ?celexNumber LIMIT 21 OFFSET 0');
      expect(query).toContain('ORDER BY DESC(?publicationDate) STR(?celexNumber)');
    });

    it.each([{ published_from: '2024-02-29' }, { published_to: '2024-02-29' }])(
      'accepts either bound alone %j',
      async (filters) => {
        mockQuery.mockResolvedValue([]);
        const result = await runToolContract(eurlex_search_documents, filters);
        expect(result.structuredContent).toMatchObject({
          query_echo: filters,
          documents: [],
          notice: expect.stringContaining('expanding the publication date range'),
        });
        expect(contentText(result)).toContain('2024-02-29');
        expect(searchQueries()).toHaveLength(1);
      },
    );

    it.each([
      { published_from: '2025-02-29' },
      { published_to: '2016-04-31' },
      { published_from: '2017-01-01', published_to: '2016-12-31' },
    ])('rejects an invalid range before querying %j', async (filters) => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });
      await expect(
        eurlex_search_documents.handler(eurlex_search_documents.input.parse(filters), ctx),
      ).rejects.toMatchObject({
        data: { reason: 'invalid_date_range' },
        message: expect.stringContaining('published_'),
      });
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('ignores blanks and preserves document ordering without a publication filter', async () => {
      mockQuery.mockResolvedValue([]);
      const result = await runToolContract(eurlex_search_documents, {
        published_to: '',
        published_from: '',
        date_from: '2005-01-01',
      });
      expect(result.structuredContent).toMatchObject({ query_echo: { date_from: '2005-01-01' } });
      expect(result.structuredContent).not.toHaveProperty('query_echo.published_from');
      expect(contentText(result)).not.toContain('published_');
      expect(searchQueries()[0]).not.toContain('official-journal');
      expect(searchQueries()[0]).toContain('ORDER BY DESC(?docDate) STR(?celexNumber)');
    });

    it('continues the exhausted sort window by publication day', async () => {
      mockQuery
        .mockResolvedValueOnce([
          {
            ...makeDocBinding('32005R0503', { date: '2005-03-31' }),
            publicationDate: { type: 'literal', value: '2005-04-01' },
          },
        ])
        .mockResolvedValue([]);
      const result = await runToolContract(eurlex_search_documents, {
        published_from: '2001-01-01',
        offset: 9999,
      });
      expect(result.structuredContent).toMatchObject({
        has_more: false,
        notice: expect.stringContaining('published_from=2001-01-01, published_to=2005-04-01'),
      });
      expect(contentText(result)).toContain('published_to=2005-04-01');
      expect(searchQueries()[0]).toContain('LIMIT 1 OFFSET 9999');
    });
  });

  it('applies date_from and date_to filters', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

    const input = eurlex_search_documents.input.parse({
      date_from: '2016-01-01',
      date_to: '2016-12-31',
    });
    await eurlex_search_documents.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    expect(sparql).toContain('"2016-01-01"^^xsd:date');
    expect(sparql).toContain('"2016-12-31"^^xsd:date');
  });

  // --- Error contract paths ---

  it('returns an empty first page with a broadening notice when query returns empty bindings', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([]);

    const input = eurlex_search_documents.input.parse({ keyword: 'nonexistent-term-xyz' });
    const result = await eurlex_search_documents.handler(input, ctx);

    expect(result).toMatchObject({ documents: [], total: 0, offset: 0, has_more: false });
    expect(result.next_offset).toBeUndefined();
    expect(getEnrichment(ctx).notice).toMatch(
      /\)\. Broaden the search by trying a shorter keyword\. An unaccented keyword misses names spelled with accents: retry with the accented spelling if there is one \(Société, not Societe\)\.$/,
    );
  });

  it('returns an empty successful page when an offset is past the end of the result set', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([]);

    const input = eurlex_search_documents.input.parse({ keyword: 'data', offset: 9_000 });
    const result = await eurlex_search_documents.handler(input, ctx);

    expect(result).toMatchObject({
      documents: [],
      total: 0,
      offset: 9_000,
      has_more: false,
      query_echo: { keyword: 'data', include_consolidated: false },
    });
    expect(result.next_offset).toBeUndefined();
    expect(getEnrichment(ctx).truncated).toBeUndefined();
    expect((eurlex_search_documents.format!(result)[0] as { text: string }).text).toContain(
      '**Has more:** false',
    );
    expect(mockQuery.mock.calls[0]?.[0]).toContain('OFFSET 9000');
  });

  it('distinguishes an empty later page from a known miss on both surfaces (#315)', async () => {
    mockQuery.mockResolvedValue([]);

    const result = await runToolContract(eurlex_search_documents, {
      keyword: 'data',
      offset: 9_000,
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      documents: [],
      total: 0,
      offset: 9_000,
      has_more: false,
      query_echo: { keyword: 'data' },
    });
    const notice =
      'No rows at offset 9000. The results may end before this page or nothing may match. Retry with offset 0.';
    expect(result.structuredContent).toHaveProperty('notice', notice);
    expect(result.structuredContent).not.toHaveProperty('next_offset');
    expect(contentText(result)).toContain(notice);
  });

  // --- #143: document_type case variants ---

  it.each([
    ['reg', 'REG'],
    ['Dir', 'DIR'],
    [' opin-ag ', 'OPIN_AG'],
    ['Opin_Ag', 'OPIN_AG'],
    ['communic', 'COMMUNIC'],
    [' Report ', 'REPORT'],
    ['swd', 'SWD'],
    ['agree', 'AGREE'],
  ])('serves document_type %j as %s and filters on it (#143)', async (value, member) => {
    mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);
    const result = await runToolContract(eurlex_search_documents, {
      keyword: 'privacy',
      document_type: value,
    });
    expect(result.isError).toBeFalsy();
    const structured = eurlex_search_documents.output.parse(result.structuredContent);
    expect(structured.query_echo.document_type).toBe(member);
    const firstCode =
      EXPECTED_DOCUMENT_TYPE_FAMILIES[member as keyof typeof EXPECTED_DOCUMENT_TYPE_FAMILIES][0];
    expect(mockQuery.mock.calls[0]?.[0] as string).toContain(`resource-type/${firstCode}>`);
  });

  it('still reads "" as unset and rejects a document_type naming no category (#143)', () => {
    expect(eurlex_search_documents.input.parse({ document_type: '' }).document_type).toBe('');
    expect(eurlex_search_documents.input.safeParse({ document_type: 'regulation' }).success).toBe(
      false,
    );
  });

  it('includes query_echo in the response', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

    const input = eurlex_search_documents.input.parse({
      keyword: 'privacy',
      document_type: 'REG',
      date_from: '2020-01-01',
    });
    const result = await eurlex_search_documents.handler(input, ctx);

    expect(result.query_echo.keyword).toBe('privacy');
    expect(result.query_echo.document_type).toBe('REG');
    expect(result.query_echo.date_from).toBe('2020-01-01');
    expect(result.query_echo.date_to).toBeUndefined();
  });

  it('SPARQL uses expression_belongs_to_work path for title', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

    const input = eurlex_search_documents.input.parse({ keyword: 'regulation' });
    await eurlex_search_documents.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    expect(sparql).toContain('cdm:expression_belongs_to_work');
    expect(sparql).toContain('cdm:expression_title');
    // Old broken path must not be present
    expect(sparql).not.toContain('cdm:work_title');
  });

  it('applies eurovoc_concept filter to SPARQL when provided', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

    const input = eurlex_search_documents.input.parse({
      eurovoc_concept: 'http://eurovoc.europa.eu/2828',
    });
    await eurlex_search_documents.handler(input, ctx);

    const [sparql] = searchQueries();
    expect(sparql).toContain('http://eurovoc.europa.eu/2828');
    expect(sparql).toContain('cdm:work_is_about_concept_eurovoc');
  });

  // --- Author institution filter (issue #6) ---

  it.each([{}, { date_from: '2003-11-11', date_to: '2003-11-11' }])(
    'matches national courts through a separate indexed UNION arm %j (#163 regression)',
    async (dates) => {
      mockQuery.mockResolvedValue([]);
      await runToolContract(eurlex_search_documents, {
        author_institution: 'Supremo Tribunal de Justiça',
        keyword: 'data protection',
        ...dates,
      });
      const query = mockQuery.mock.calls[0]?.[0] as string;
      expect(query).toContain('?agent cdm:court_national_name ?courtName .');
      expect(query).toContain(`?courtName bif:contains "'Supremo Tribunal de Justiça'"`);
      expect(query).toMatch(/\}\s*UNION\s*\{\s*\?agent cdm:court_national_name/);
      expect(query).toContain('?agent skos:prefLabel ?agentLabel .');
      expect(query).toContain('FILTER(LANG(?agentLabel) = "en")');
      expect(query.split('cdm:court_national_name').length - 1).toBe(1);
      expect(query).toContain('FILTER EXISTS { ?work cdm:work_created_by_agent ?agent . }');
      expect(searchQueries()).toEqual([]);
    },
  );

  it.each([{}, { date_from: '2003-11-11', date_to: '2003-11-11' }])(
    'keeps authority authors required and paged with date bounds %j (#163 characterization)',
    async (dates) => {
      mockQuery.mockResolvedValueOnce(resolvedCreator).mockResolvedValue([]);
      const result = await runToolContract(eurlex_search_documents, {
        author_institution: 'European Parliament',
        keyword: 'data protection',
        ...dates,
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ documents: [], total: 0, has_more: false });
      expect(contentText(result)).toContain('European Parliament');
      const query = mockQuery.mock.calls[0]?.[0] as string;
      expect(query).toContain('?agent skos:prefLabel ?agentLabel');
      expect(query).toContain('FILTER(LANG(?agentLabel) = "en")');
      const [page] = searchQueries();
      expect(page).toContain('GROUP BY ?celexNumber');
      expect(page).toContain('LIMIT 21 OFFSET 0');
      expect(page).toContain(
        'VALUES ?agent { <http://publications.europa.eu/resource/cellar/creator> }',
      );
      expect(page).not.toMatch(/OPTIONAL\s*\{[^}]*work_created_by_agent/);
    },
  );

  it('author_institution is a REQUIRED constraint, not an OPTIONAL binding', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

    const input = eurlex_search_documents.input.parse({
      author_institution: 'European Parliament',
    });
    await eurlex_search_documents.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    // Constrains selection via corporate-body prefLabel + the full-text index.
    expect(sparql).toContain('?work cdm:work_created_by_agent ?agent');
    expect(sparql).toContain('skos:prefLabel');
    expect(sparql).toContain(`bif:contains "'European Parliament'"`);
    // The bug was an OPTIONAL author block over a predicate CELLAR doesn't expose.
    expect(sparql).not.toMatch(/OPTIONAL\s*\{[^}]*work_created_by_agent/);
    expect(sparql).not.toContain('cdm:corporate-body_label');
  });

  it('sanitizes author_institution so it cannot break out of the full-text phrase', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

    const input = eurlex_search_documents.input.parse({
      author_institution: 'European "Parliament"; DROP',
    });
    await eurlex_search_documents.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    // Punctuation (quotes, semicolons) stripped, whitespace collapsed.
    expect(sparql).toContain(`bif:contains "'European Parliament DROP'"`);
    expect(sparql).not.toContain('"Parliament"');
  });

  it('throws invalid_author_institution for an author that sanitizes to empty (no queryable institution)', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });

    const input = eurlex_search_documents.input.parse({ author_institution: '!!!' });
    await expect(eurlex_search_documents.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_author_institution' },
    });
    // Degenerate author short-circuits before hitting CELLAR.
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('an impossible author yields an empty page when the constrained query returns no rows', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([]);

    const input = eurlex_search_documents.input.parse({
      author_institution: 'zzzxxy-no-such-eu-author',
    });
    const result = await eurlex_search_documents.handler(input, ctx);

    expect(result).toMatchObject({ documents: [], total: 0, has_more: false });
    expect(getEnrichment(ctx).notice).toContain('author_institution=zzzxxy-no-such-eu-author');
  });

  // --- Keyword full-text search (issue #17) ---

  it('matches the keyword against the title via the full-text index, not a scan (issue #17)', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

    const input = eurlex_search_documents.input.parse({ keyword: 'data protection' });
    await eurlex_search_documents.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    // A multi-word keyword is single-quoted as a phrase for the Virtuoso FT index.
    expect(sparql).toContain(`bif:contains "'data protection'"`);
    expect(sparql).toContain('cdm:expression_title ?kwTitle');
    // The old full-scan filter over every candidate title must be gone (#17).
    expect(sparql).not.toContain('CONTAINS(LCASE(COALESCE(STR(?title)');
  });

  it('matches a partial CELEX in a UNION arm on the CELEX full-text index (issues #17, #105, #123)', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    // The exact-CELEX lookup finds no work carrying the fragment whole.
    mockQuery.mockImplementation(async (q: string) =>
      q.includes('GROUP BY ?celexNumber') ? [makeDocBinding('32016R0679')] : [],
    );

    const input = eurlex_search_documents.input.parse({ keyword: '2016R0679' });
    await eurlex_search_documents.handler(input, ctx);

    const [sparql] = searchQueries();
    // The CELEX arm re-binds the celex inside the UNION branch — a bare FILTER on
    // the outer ?celexNumber would evaluate out of scope there and match nothing.
    expect(sparql).toContain('UNION');
    expect(sparql).toContain('cdm:resource_legal_id_celex ?kwCelex');
    expect(sparql).toContain(`?kwCelex bif:contains "'02016R0679*' OR '12016R0679*'`);
    expect(sparql).toContain('FILTER(CONTAINS(STR(?kwCelex), "2016R0679"))');
    expect(sparql).not.toContain('CONTAINS(LCASE(STR(?kwCelex))');
  });

  it('sanitizes the keyword so it cannot break out of the full-text phrase (issue #17)', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

    const input = eurlex_search_documents.input.parse({ keyword: 'data "protection"; DROP' });
    await eurlex_search_documents.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    // Punctuation stripped, whitespace collapsed in the full-text phrase.
    expect(sparql).toContain(`bif:contains "'data protection DROP'"`);
  });

  it('rejects a keyword that sanitizes to empty as invalid_keyword, sending nothing (issues #17, #105)', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

    const input = eurlex_search_documents.input.parse({ keyword: '()' });
    // An all-punctuation keyword has no full-text phrase and no digit a CELEX could
    // hold, so no document can match it: the input is at fault, not the corpus.
    await expect(eurlex_search_documents.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_keyword' },
    });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  // --- #62: a keyword's quote or backslash never reaches a SPARQL literal ---
  //
  // The former hand-rolled `keywordInput.toLowerCase().replace(/"/g, '\\"')` was a
  // quote-only pass with no backslash pass. A keyword ending in `\` then escaped
  // the closing quote of the CELEX arm's literal, the literal never terminated,
  // and Virtuoso's raw SP030 compiler error — carrying the internal query text and
  // PREFIX block — reached the client in place of this tool's own result. Since
  // #105 a keyword holding a character no CELEX contains builds no CELEX arm at
  // all, and the full-text arm strips punctuation, so no raw input survives. The
  // built query text is the discriminating assertion: a mocked query returns its
  // fixture whatever it is handed, so asserting on the result alone proves nothing.

  it('keeps a trailing backslash out of the query (#62)', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

    const keyword = 'data\\';
    const input = eurlex_search_documents.input.parse({ keyword });
    await eurlex_search_documents.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    expect(sparql).not.toContain('?kwCelex');
    expect(sparql).not.toContain('data\\');
    // The full-text arm strips the backslash, so a backslash keyword is a normal
    // title search, not an error and not necessarily an empty result.
    expect(sparql).toContain(`bif:contains "'data'"`);
  });

  it('keeps an embedded quote-and-backslash sequence out of the query (#62)', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

    const keyword = '2016\\" x';
    const input = eurlex_search_documents.input.parse({ keyword });
    await eurlex_search_documents.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    expect(sparql).not.toContain('?kwCelex');
    expect(sparql).not.toContain('2016\\"');
    expect(sparql).toContain(`bif:contains "'2016 x'"`);
  });

  // --- Dedup of multi-resource-type works (issue #14) ---

  it('collapses resource-types via GROUP_CONCAT rather than SELECT DISTINCT (issue #14)', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

    const input = eurlex_search_documents.input.parse({ keyword: 'data' });
    await eurlex_search_documents.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    expect(sparql).toContain('GROUP_CONCAT(DISTINCT STR(?type)');
    // The old shape — DISTINCT over a projected ?type — could not collapse a work
    // that differs only by resource-type. It must be gone.
    expect(sparql).not.toContain('SELECT DISTINCT ?work ?celexNumber ?type');
  });

  it('a multi-resource-type work yields one row listing all type labels', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    // A corrigendum carries several resource-types; GROUP_CONCAT delivers them
    // space-separated in a single binding (one row per work, not a cross-product).
    mockQuery.mockResolvedValue([
      makeDocBinding('32015B0367R(01)', {
        date: '2015-06-09',
        types:
          'http://publications.europa.eu/resource/authority/resource-type/BUDGET ' +
          'http://publications.europa.eu/resource/authority/resource-type/CORRIGENDUM',
      }),
    ]);

    const input = eurlex_search_documents.input.parse({ keyword: 'budget' });
    const result = await eurlex_search_documents.handler(input, ctx);

    expect(result.total).toBe(1);
    expect(result.documents).toHaveLength(1);
    // Both types resolve, de-duplicate, sort, and join — neither is silently dropped.
    // CORRIGENDUM (#86) and BUDGET (#192) both carry their authority labels.
    expect(result.documents[0]?.resource_type).toBe('Budget, Corrigendum');
  });

  it('the limit bounds distinct documents (cap applied after GROUP BY CELEX)', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    // Two multi-type works. Pre-fix these would cross-product into 4 rows and a
    // limit of 2 would return a partial page; grouped, each document is one row.
    mockQuery.mockResolvedValue([
      makeDocBinding('32025R2605R(01)', {
        types:
          'http://publications.europa.eu/resource/authority/resource-type/REG ' +
          'http://publications.europa.eu/resource/authority/resource-type/CORRIGENDUM',
      }),
      makeDocBinding('32025R2143R(01)', {
        types:
          'http://publications.europa.eu/resource/authority/resource-type/REG ' +
          'http://publications.europa.eu/resource/authority/resource-type/CORRIGENDUM',
      }),
    ]);

    const input = eurlex_search_documents.input.parse({ keyword: 'corrigendum', limit: 2 });
    const result = await eurlex_search_documents.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    // GROUP BY precedes LIMIT, so the cap bounds documents rather than raw rows.
    expect(sparql).toMatch(/GROUP BY \?celexNumber[\s\S]*LIMIT 3/);
    expect(result.total).toBe(2);
    const uris = result.documents.map((d) => d.work_uri);
    expect(new Set(uris).size).toBe(2);
  });

  it('orders the page by date, then CELEX, so documents sharing a date keep one order (#102)', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('32024R0900', { date: '2024-03-29' })]);

    await eurlex_search_documents.handler(
      eurlex_search_documents.input.parse({
        date_from: '2024-03-01',
        date_to: '2024-03-31',
        offset: 20,
      }),
      ctx,
    );

    const [sparql] = searchQueries();
    // The tiebreak is the GROUP BY key: Virtuoso does not sort on the projected
    // SAMPLE alias ?celex, so ordering by it leaves same-date rows unordered. The
    // date range pages first (#105), so the page keys and the rows share the order.
    expect(sparql).toMatch(
      /\} GROUP BY \?celexNumber ORDER BY DESC\(\?pageDate\) \?celexNumber LIMIT 21 OFFSET 20\n/,
    );
    expect(sparql).toMatch(
      /\} GROUP BY \?celexNumber ORDER BY DESC\(\?docDate\) STR\(\?celexNumber\)$/,
    );
    expect(sparql).not.toMatch(/ORDER BY[^\n]*\?celex\b/);
  });

  // --- Dedup of same-CELEX duplicate works (issue #24) ---

  it('groups by CELEX (not work) so N distinct documents fill a page of N (issue #24)', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('32016R0679', { title: 'GDPR' })]);

    const input = eurlex_search_documents.input.parse({ keyword: 'data' });
    await eurlex_search_documents.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    // Two distinct work URIs can share one CELEX (a titled work + a do_not_index
    // member, or parallel manifestations); grouping by ?work left both rows and
    // each wasted a limit slot. Grouping by CELEX collapses them.
    expect(sparql).toContain('GROUP BY ?celexNumber');
    expect(sparql).not.toContain('GROUP BY ?work');
    // MAX keeps a bound title across the group; ?titledWork binds inside the title
    // OPTIONAL so the titled work URI can be preferred.
    expect(sparql).toContain('MAX(?title)');
    expect(sparql).toContain('MAX(?titledWork)');
    expect(sparql).toContain('BIND(?work AS ?titledWork)');
    // ?docDate uses SAMPLE, not MAX: a MAX over the ORDER BY DESC(?docDate) column
    // lets Virtuoso pick a date-index TOP-k plan that bypasses the date-range
    // upper-bound FILTER on bare date/type searches (no selective graph pattern),
    // surfacing globally-latest documents instead of in-range ones.
    expect(sparql).toContain('SAMPLE(?date)');
    expect(sparql).not.toContain('MAX(?date)');
  });

  it('keeps the titled work_uri over a bare same-CELEX duplicate (issue #24)', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    // One CELEX, collapsed by GROUP BY: MAX(?titledWork) carries the titled work's
    // URI while SAMPLE(?work) may be the bare member. The handler must surface the
    // titled URI and the recovered title.
    mockQuery.mockResolvedValue([
      makeDocBinding('32016R0679', {
        workUri: 'http://publications.europa.eu/resource/cellar/bare-member',
        titledWork: 'http://publications.europa.eu/resource/cellar/titled-work',
        title: 'General Data Protection Regulation',
        types: 'http://publications.europa.eu/resource/authority/resource-type/REG',
      }),
    ]);

    const input = eurlex_search_documents.input.parse({ keyword: 'data protection' });
    const result = await eurlex_search_documents.handler(input, ctx);

    expect(result.total).toBe(1);
    expect(result.documents[0]?.work_uri).toBe(
      'http://publications.europa.eu/resource/cellar/titled-work',
    );
    expect(result.documents[0]?.title).toBe('General Data Protection Regulation');
  });

  it('falls back to the sampled work_uri when no titled duplicate exists (issue #24)', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    // An older work with no English title: MAX(?titledWork) is unbound (absent from
    // the binding), so the handler uses SAMPLE(?work).
    mockQuery.mockResolvedValue([
      makeDocBinding('31958R0001', {
        workUri: 'http://publications.europa.eu/resource/cellar/old-untitled-work',
      }),
    ]);

    const input = eurlex_search_documents.input.parse({ keyword: 'regulation' });
    const result = await eurlex_search_documents.handler(input, ctx);

    expect(result.documents[0]?.work_uri).toBe(
      'http://publications.europa.eu/resource/cellar/old-untitled-work',
    );
  });

  // --- Empty-string optional filters from form clients (issue #15) ---

  it('accepts "" for every constrained optional filter and runs unfiltered', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

    // The shape a form client sends when optional fields are left blank — must not
    // throw -32602.
    const input = eurlex_search_documents.input.parse({
      keyword: 'data protection',
      document_type: '',
      date_from: '',
      date_to: '',
      eurovoc_concept: '',
    });
    const result = await eurlex_search_documents.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    // Blank filters contribute no clauses.
    expect(sparql).not.toContain('FILTER(?type =');
    expect(sparql).not.toContain('xsd:date');
    expect(sparql).not.toContain('cdm:work_is_about_concept_eurovoc');
    // Blank filters are absent from the echo; the real keyword survives.
    expect(result.query_echo.document_type).toBeUndefined();
    expect(result.query_echo.date_from).toBeUndefined();
    expect(result.query_echo.date_to).toBeUndefined();
    expect(result.query_echo.eurovoc_concept).toBeUndefined();
    expect(result.query_echo.keyword).toBe('data protection');
  });

  it('a real eurovoc_concept and document_type still filter', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

    const input = eurlex_search_documents.input.parse({
      eurovoc_concept: 'http://eurovoc.europa.eu/2828',
      document_type: 'REG',
    });
    await eurlex_search_documents.handler(input, ctx);

    const [sparql] = searchQueries();
    expect(sparql).toContain('cdm:work_is_about_concept_eurovoc <http://eurovoc.europa.eu/2828>');
    expect(sparql).toContain('resource-type/REG');
  });

  it('keeps the format constraint for non-empty filter values', () => {
    // "" is accepted, but a non-empty value must still satisfy its constraint.
    expect(() => eurlex_search_documents.input.parse({ eurovoc_concept: 'not-a-uri' })).toThrow();
    expect(() => eurlex_search_documents.input.parse({ date_from: '2016' })).toThrow();
    expect(() => eurlex_search_documents.input.parse({ document_type: 'NOPE' })).toThrow();
    expect(() => eurlex_search_documents.input.parse({ keyword: 'data', limit: 10_001 })).toThrow();
    expect(() => eurlex_search_documents.input.parse({ keyword: 'data', offset: -1 })).toThrow();
  });

  // --- No-filter guard + whitespace-only keyword normalization (issue #25) ---

  it('rejects a whitespace-only keyword with no other filter (issue #25)', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });

    const input = eurlex_search_documents.input.parse({ keyword: '   ', limit: 3 });
    await expect(eurlex_search_documents.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'no_filters' },
    });
    // Fails fast — never issues the broad, unbounded query that timed out in the field report.
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects a fully-empty request with no_filters (issue #25)', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });

    const input = eurlex_search_documents.input.parse({});
    await expect(eurlex_search_documents.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'no_filters' },
    });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('does not count include_consolidated as an effective filter (issue #25)', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });

    // include_consolidated broadens rather than narrows — on its own it must not
    // unlock an unbounded scan.
    const input = eurlex_search_documents.input.parse({ include_consolidated: true });
    await expect(eurlex_search_documents.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'no_filters' },
    });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('a whitespace-only keyword with another filter runs but is omitted from the echo (issue #25)', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

    const input = eurlex_search_documents.input.parse({ keyword: '   ', document_type: 'REG' });
    const result = await eurlex_search_documents.handler(input, ctx);

    // document_type is a real filter, so the query runs; the blank keyword adds no
    // clause and is absent from the echo (previously it echoed the raw whitespace).
    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    expect(sparql).not.toContain('bif:contains');
    expect(result.query_echo.keyword).toBeUndefined();
    expect(result.query_echo.document_type).toBe('REG');
  });

  it('echoes the trimmed keyword, not the raw padded value (issue #25)', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

    const input = eurlex_search_documents.input.parse({ keyword: '  data protection  ' });
    const result = await eurlex_search_documents.handler(input, ctx);

    expect(result.query_echo.keyword).toBe('data protection');
  });

  // --- in_force filter (#82) ---

  describe('in_force filter (#82)', () => {
    it('in_force:true binds the in-force property and filters on it', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });
      mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

      const input = eurlex_search_documents.input.parse({
        document_type: 'REG',
        in_force: true,
      });
      const result = await eurlex_search_documents.handler(input, ctx);

      const sparql = mockQuery.mock.calls[0]?.[0] as string;
      // The property is OPTIONAL-bound, so a work that never carries it leaves
      // ?inForce unbound and the FILTER drops it — the positive filter's semantics.
      expect(sparql).toContain('OPTIONAL { ?work cdm:resource_legal_in-force ?inForce . }');
      expect(sparql).toContain('FILTER(?inForce = true)');
      expect(result.query_echo.in_force).toBe(true);
    });

    it('in_force:true alone is an effective filter and reaches CELLAR', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });
      mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

      const input = eurlex_search_documents.input.parse({ in_force: true });
      await eurlex_search_documents.handler(input, ctx);

      // The search itself, then the page's work resolution (#97).
      expect(searchQueries()).toHaveLength(1);
    });

    it('omitting in_force builds neither the binding nor the filter', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });
      mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

      const input = eurlex_search_documents.input.parse({ document_type: 'REG' });
      const result = await eurlex_search_documents.handler(input, ctx);

      const sparql = mockQuery.mock.calls[0]?.[0] as string;
      expect(sparql).not.toContain('cdm:resource_legal_in-force');
      expect(sparql).not.toContain('?inForce');
      expect(result.query_echo.in_force).toBeUndefined();
    });

    it('in_force:false applies the negative filter, mirroring the positive one', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });
      mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

      const input = eurlex_search_documents.input.parse({
        document_type: 'REG',
        in_force: false,
      });
      const result = await eurlex_search_documents.handler(input, ctx);

      const sparql = mockQuery.mock.calls[0]?.[0] as string;
      // CELLAR can express the negative — the bound value serialises as an
      // xsd:integer 0/1 and the comparison coerces — so `false` must build the
      // same binding-plus-FILTER pair `true` does, not an empty clause.
      expect(sparql).toContain('OPTIONAL { ?work cdm:resource_legal_in-force ?inForce . }');
      expect(sparql).toContain('FILTER(?inForce = false)');
      expect(result.query_echo.in_force).toBe(false);
    });

    /**
     * The discriminating assertion for #82. The echo alone proves nothing: it
     * copied any defined value whether or not the value shaped the query, so a
     * `query_echo.in_force === false` assertion passed against the unfixed code.
     * Comparing the two generated queries is what catches a filter that is
     * accepted, echoed, and then silently dropped — pre-fix the two strings are
     * byte-identical.
     */
    it('in_force:false builds a different query than omitting in_force (#82)', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });
      mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

      const base = { document_type: 'REG', date_from: '2024-06-01', date_to: '2024-12-31' };
      await eurlex_search_documents.handler(eurlex_search_documents.input.parse(base), ctx);
      await eurlex_search_documents.handler(
        eurlex_search_documents.input.parse({ ...base, in_force: false }),
        ctx,
      );

      const [withoutFlag, withFalse] = searchQueries();
      expect(withFalse).not.toBe(withoutFlag);
      expect(withoutFlag).not.toContain('?inForce');
      expect(withFalse).toContain('FILTER(?inForce = false)');
    });

    it('in_force:false alone is an effective filter, not a no_filters rejection (#82)', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });
      mockQuery.mockResolvedValue([makeDocBinding('31995L0046')]);

      const input = eurlex_search_documents.input.parse({ in_force: false });
      const result = await eurlex_search_documents.handler(input, ctx);

      // A standalone in-force filter is bounded — the property is carried by a
      // small slice of the corpus, not by all 2.7M works — so it narrows enough
      // to stand on its own, exactly as `in_force: true` already does.
      expect(searchQueries()).toHaveLength(1);
      expect(searchQueries()[0]).toContain('FILTER(?inForce = false)');
      expect(result.query_echo.in_force).toBe(false);
    });

    it('carries in_force:false onto content[] as well as structuredContent (#82)', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });
      mockQuery.mockResolvedValue([makeDocBinding('31995L0046', { date: '1995-10-24' })]);

      const input = eurlex_search_documents.input.parse({
        document_type: 'DIR',
        in_force: false,
      });
      const result = await eurlex_search_documents.handler(input, ctx);

      const text = (eurlex_search_documents.format!(result)[0] as { text: string }).text;
      expect(text).toContain('in_force=false');
    });

    /**
     * Widening the effective-filter gate from `=== true` to `!== undefined` is
     * exactly the change that can accidentally unlock the unbounded corpus scan,
     * because an omitted optional boolean is `undefined` rather than absent from
     * the parsed input. These pin the other side of the gate.
     */
    it('leaves the no-filter path closed after the gate is widened (#82)', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });

      const input = eurlex_search_documents.input.parse({});
      expect(input.in_force).toBeUndefined();
      await expect(eurlex_search_documents.handler(input, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'no_filters' },
      });
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('still rejects a broadening-flags-only request after the gate is widened (#82)', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });

      const input = eurlex_search_documents.input.parse({
        include_consolidated: true,
        include_corrigenda: true,
      });
      await expect(eurlex_search_documents.handler(input, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'no_filters' },
      });
      expect(mockQuery).not.toHaveBeenCalled();
    });
  });

  // --- Corrigenda excluded by default behind include_corrigenda (#83) ---

  describe('corrigenda exclusion (#83)', () => {
    const CORRIGENDUM_URI = `${RESOURCE_TYPE_BASE}CORRIGENDUM`;

    it('excludes CORRIGENDUM works from the default result set', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });
      mockQuery.mockResolvedValue([makeDocBinding('32024R1689')]);

      const input = eurlex_search_documents.input.parse({
        document_type: 'REG',
        date_from: '2024-06-01',
        date_to: '2024-12-31',
      });
      const result = await eurlex_search_documents.handler(input, ctx);

      const sparql = mockQuery.mock.calls[0]?.[0] as string;
      // A corrigendum is co-typed CORRIGENDUM plus a base type, so it satisfies
      // every document_type family and — carrying a recent work date — sorts
      // ahead of the acts it corrects. Without the exclusion it crowds primary
      // acts off the page.
      expect(sparql).toContain(
        `FILTER NOT EXISTS { ?work cdm:work_has_resource-type <${CORRIGENDUM_URI}> . }`,
      );
      expect(result.query_echo.include_corrigenda).toBe(false);
    });

    it('include_corrigenda:true drops the exclusion and re-admits the rows', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });
      mockQuery.mockResolvedValue([
        makeDocBinding('32024R2764R(01)', {
          date: '2025-11-19',
          types: `${RESOURCE_TYPE_BASE}REG_IMPL ${CORRIGENDUM_URI}`,
        }),
      ]);

      const input = eurlex_search_documents.input.parse({
        document_type: 'REG',
        include_corrigenda: true,
      });
      const result = await eurlex_search_documents.handler(input, ctx);

      const sparql = mockQuery.mock.calls[0]?.[0] as string;
      // No clause names the corrigendum type; the FILTER NOT EXISTS left is the
      // document_type family's resolved-work guard (#204).
      expect(sparql).not.toContain(CORRIGENDUM_URI);
      expect(result.documents[0]?.celex_number).toBe('32024R2764R(01)');
      expect(result.query_echo.include_corrigenda).toBe(true);
    });

    /**
     * Depth past the first level: a corrigendum is a genuinely co-typed work, so
     * the tag must come from membership in the GROUP_CONCAT type list rather than
     * from a single-valued type, and the row must still render every label it
     * carries (#86 governs which strings those are).
     */
    it('tags a co-typed corrigendum row is_corrigendum:true and keeps both labels', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });
      mockQuery.mockResolvedValue([
        makeDocBinding('32024R2764R(01)', {
          date: '2025-11-19',
          types: `${RESOURCE_TYPE_BASE}REG_IMPL ${CORRIGENDUM_URI}`,
        }),
      ]);

      const input = eurlex_search_documents.input.parse({
        document_type: 'REG',
        include_corrigenda: true,
      });
      const result = await eurlex_search_documents.handler(input, ctx);

      expect(result.documents[0]?.is_corrigendum).toBe(true);
      expect(result.documents[0]?.resource_type).toBe('Corrigendum, Implementing Regulation');
      const text = (eurlex_search_documents.format!(result)[0] as { text: string }).text;
      expect(text).toContain('**Corrigendum:** true');
      expect(text).toContain('**Type:** Corrigendum, Implementing Regulation');
    });

    it('keeps non-corrigendum R(nn) parts as is_corrigendum:false and defines corrigenda by CORRIGENDUM type in descriptions (#212)', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });
      mockQuery.mockResolvedValue([
        makeDocBinding('51987DC0290', {
          date: '1987-06-30',
          types: `${RESOURCE_TYPE_BASE}COMMUNIC ${RESOURCE_TYPE_BASE}PAP_GREEN`,
        }),
        makeDocBinding('51987DC0290R(01)', {
          date: '1987-06-30',
          types: `${RESOURCE_TYPE_BASE}COMMUNIC`,
        }),
      ]);

      const input = eurlex_search_documents.input.parse({ keyword: '51987DC0290' });
      const result = await eurlex_search_documents.handler(input, ctx);

      const part = result.documents.find((d) => d.celex_number === '51987DC0290R(01)');
      expect(part?.is_corrigendum).toBe(false);
      expect(part?.resource_type).toBe('Communication');
      const text = (eurlex_search_documents.format!(result)[0] as { text: string }).text;
      expect(text).toContain('51987DC0290R(01)');
      expect(text).toContain('**Corrigendum:** false');

      const keywordDesc = eurlex_search_documents.input.shape.keyword.description ?? '';
      const corrigendaDesc =
        eurlex_search_documents.input.shape.include_corrigenda.description ?? '';
      expect(keywordDesc).not.toContain('plus its corrigenda (…R(01) to …R(20)');
      expect(keywordDesc).toContain('CORRIGENDUM');
      expect(corrigendaDesc).not.toContain(
        'carrying a "…R(nn)" CELEX and usually no English title',
      );
      expect(corrigendaDesc).toContain('is_corrigendum: false');
    });

    it('tags a primary act is_corrigendum:false on both surfaces', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });
      mockQuery.mockResolvedValue([
        makeDocBinding('32016R0679', {
          date: '2016-04-27',
          types: `${RESOURCE_TYPE_BASE}REG`,
        }),
      ]);

      const input = eurlex_search_documents.input.parse({ document_type: 'REG' });
      const result = await eurlex_search_documents.handler(input, ctx);

      expect(result.documents[0]?.is_corrigendum).toBe(false);
      const text = (eurlex_search_documents.format!(result)[0] as { text: string }).text;
      expect(text).toContain('**Corrigendum:** false');
    });

    it('tags a row carrying no resource-type at all is_corrigendum:false', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });
      // Older works reach the projection with ?types unbound — the tag must be a
      // definite false, never undefined, so the boolean is always on the wire.
      mockQuery.mockResolvedValue([makeDocBinding('31958R0001')]);

      const input = eurlex_search_documents.input.parse({ document_type: 'REG' });
      const result = await eurlex_search_documents.handler(input, ctx);

      expect(result.documents[0]?.is_corrigendum).toBe(false);
      expect(result.documents[0]?.resource_type).toBeUndefined();
    });

    it('matches the corrigendum type exactly, not as a URI substring', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });
      // Guards the tag against a `String.includes` implementation: a longer code
      // that merely starts with the corrigendum code is a different type.
      mockQuery.mockResolvedValue([
        makeDocBinding('32024R1689', { types: `${CORRIGENDUM_URI}_UNRELATED` }),
      ]);

      const input = eurlex_search_documents.input.parse({ document_type: 'REG' });
      const result = await eurlex_search_documents.handler(input, ctx);

      expect(result.documents[0]?.is_corrigendum).toBe(false);
    });

    it('echoes include_corrigenda on content[] as well as structuredContent', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });
      mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

      const input = eurlex_search_documents.input.parse({ document_type: 'REG' });
      const result = await eurlex_search_documents.handler(input, ctx);

      const text = (eurlex_search_documents.format!(result)[0] as { text: string }).text;
      expect(text).toContain('include_corrigenda=false');
    });

    it('does not count include_corrigenda as an effective narrowing filter', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });

      const input = eurlex_search_documents.input.parse({ include_corrigenda: true });
      await expect(eurlex_search_documents.handler(input, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'no_filters' },
      });
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('keeps the exclusion on an empty page and an offset past the end', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });
      mockQuery.mockResolvedValue([]);

      const input = eurlex_search_documents.input.parse({
        document_type: 'REG',
        offset: 9_000,
      });
      const result = await eurlex_search_documents.handler(input, ctx);

      expect(result.documents).toEqual([]);
      expect(result.query_echo.include_corrigenda).toBe(false);
      expect(mockQuery.mock.calls[0]?.[0] as string).toContain('FILTER NOT EXISTS');
    });

    it('bounds the page by distinct documents when corrigenda are re-admitted', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });
      mockQuery.mockResolvedValue([
        makeDocBinding('32025R2605R(01)', { types: `${RESOURCE_TYPE_BASE}REG ${CORRIGENDUM_URI}` }),
        makeDocBinding('32025R2143R(01)', { types: `${RESOURCE_TYPE_BASE}REG ${CORRIGENDUM_URI}` }),
        makeDocBinding('32025R1900R(01)', { types: `${RESOURCE_TYPE_BASE}REG ${CORRIGENDUM_URI}` }),
      ]);

      const input = eurlex_search_documents.input.parse({
        document_type: 'REG',
        include_corrigenda: true,
        limit: 2,
      });
      const result = await eurlex_search_documents.handler(input, ctx);

      expect(result.documents).toHaveLength(2);
      expect(result.has_more).toBe(true);
      expect(result.documents.every((d) => d.is_corrigendum)).toBe(true);
      expect(getEnrichment(ctx)).toMatchObject({ truncated: true, shown: 2, cap: 2 });
    });
  });

  // --- Consolidated texts: include_consolidated filter + is_consolidated tag (issue #30) ---

  it('the default type-family join stays narrow and excludes CONS_TEXT (issues #30, #65)', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('32014R0833')]);

    const input = eurlex_search_documents.input.parse({
      keyword: 'restrictive measures',
      document_type: 'REG',
    });
    await eurlex_search_documents.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    expect(sparql).toContain('VALUES ?selectedType {');
    expect(sparql).toContain('?work cdm:work_has_resource-type ?selectedType');
    expect(sparql).not.toContain('resource-type/CONS_TEXT');
  });

  it('include_consolidated admits only CONS_TEXT whose basic act is in the selected family (#66)', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('02014R0833-20260424')]);

    const input = eurlex_search_documents.input.parse({
      keyword: 'restrictive measures',
      document_type: 'REG',
      include_consolidated: true,
    });
    const result = await eurlex_search_documents.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    expect(sparql).toContain('?work cdm:work_has_resource-type ?selectedType');
    expect(sparql).toContain(`?work cdm:work_has_resource-type <${RESOURCE_TYPE_BASE}CONS_TEXT>`);
    expect(sparql).toContain('cdm:act_consolidated_based_on_resource_legal ?basicAct');
    expect(sparql).toContain('?basicAct cdm:work_has_resource-type ?selectedType');
    // Live cross-family counterexample: 02007D0777-20150613 is based on the
    // DEC_ENTSCHEID work 32007D0777 but `consolidates` also reaches REG/REG_IMPL amendments.
    expect(sparql).not.toContain('cdm:act_consolidated_consolidates_resource_legal');
    // Live missing-duplicate counterexample: 02004R1356-20081127 has the correct
    // `based_on` edge to 32004R1356 without a matching `consolidates` edge.
    expect(sparql).not.toMatch(/based_on_resource_legal[\s\S]+consolidates_resource_legal/);

    expect(result.documents[0]).toMatchObject({
      celex_number: '02014R0833-20260424',
      is_consolidated: true,
    });
    const text = (eurlex_search_documents.format!(result)[0] as { text: string }).text;
    expect(text).toContain('### 02014R0833-20260424');
    expect(text).toContain('**Consolidated:** true');
  });

  it('include_consolidated adds no CONS_TEXT clause when document_type is omitted (issue #30)', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('02014R0833-20260424')]);

    const input = eurlex_search_documents.input.parse({
      keyword: 'restrictive measures',
      include_consolidated: true,
    });
    await eurlex_search_documents.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    // No type filter at all — all types already return, so include_consolidated only
    // affects the row tag, not the query.
    expect(sparql).not.toContain('FILTER(?type =');
    expect(sparql).not.toContain('resource-type/CONS_TEXT');
  });

  it('tags a consolidated CELEX is_consolidated:true and a base act false (issue #30)', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([
      makeDocBinding('02014R0833-20260424', { date: '2026-04-24' }),
      makeDocBinding('32014R0833', { date: '2014-07-31' }),
    ]);

    const input = eurlex_search_documents.input.parse({ keyword: '833/2014' });
    const result = await eurlex_search_documents.handler(input, ctx);

    expect(result.documents[0]?.celex_number).toBe('02014R0833-20260424');
    expect(result.documents[0]?.is_consolidated).toBe(true);
    expect(result.documents[1]?.celex_number).toBe('32014R0833');
    expect(result.documents[1]?.is_consolidated).toBe(false);
  });

  it('tags a consolidated CELEX outside the -YYYYMMDD act-number shape is_consolidated:true (#109)', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([
      makeDocBinding('02006A0901(01)-20090301', { date: '2009-03-01' }),
      makeDocBinding('02003T0000-20040501', { date: '2004-05-01' }),
      makeDocBinding('22006A0901(01)', { date: '2006-09-01' }),
    ]);

    const input = eurlex_search_documents.input.parse({ keyword: 'schengen' });
    const result = await eurlex_search_documents.handler(input, ctx);

    expect(result.documents.map((d) => [d.celex_number, d.is_consolidated])).toEqual([
      ['02006A0901(01)-20090301', true],
      ['02003T0000-20040501', true],
      ['22006A0901(01)', false],
    ]);
  });

  // --- #57: include_consolidated echoed in query_echo after the default is applied ---

  it('echoes the effective include_consolidated:false in query_echo and content[] on a default call (issue #57)', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

    const input = eurlex_search_documents.input.parse({ document_type: 'REG' });
    const result = await eurlex_search_documents.handler(input, ctx);

    // The false default still shapes which records can appear (consolidated texts
    // stay out), so it must be echoed even when the caller never supplied it —
    // pre-fix query_echo omits it entirely.
    expect(result.query_echo.include_consolidated).toBe(false);
    // structuredContent ↔ content[] parity: the flag surfaces in the filter summary.
    const text = (eurlex_search_documents.format!(result)[0] as { text: string }).text;
    expect(text).toContain('include_consolidated=false');
  });

  it('echoes include_consolidated:true in query_echo and content[] when the caller opts in (issue #57)', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('02014R0833-20260424')]);

    // Mirrors the live-HTTP repro from #57: pre-fix this echoed only document_type
    // and date_from, dropping the include_consolidated the caller set.
    const input = eurlex_search_documents.input.parse({
      document_type: 'REG',
      include_consolidated: true,
      date_from: '2026-01-01',
      limit: 1,
    });
    const result = await eurlex_search_documents.handler(input, ctx);

    expect(result.query_echo.include_consolidated).toBe(true);
    expect(result.query_echo.document_type).toBe('REG');
    expect(result.query_echo.date_from).toBe('2026-01-01');
    const text = (eurlex_search_documents.format!(result)[0] as { text: string }).text;
    expect(text).toContain('include_consolidated=true');
  });

  // --- #72: proven continuation ---

  it('does not disclose continuation for an exactly-full final page', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('32016R0679'), makeDocBinding('32022R0868')]);

    const input = eurlex_search_documents.input.parse({ keyword: 'data', limit: 2 });
    const result = await eurlex_search_documents.handler(input, ctx);

    expect(result.documents).toHaveLength(2);
    expect(result.has_more).toBe(false);
    expect(result.next_offset).toBeUndefined();
    expect(getEnrichment(ctx).truncated).toBeUndefined();
  });

  it('returns one-row continuation proof without exposing the sentinel row', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([
      makeDocBinding('32016R0679'),
      makeDocBinding('32022R0868'),
      makeDocBinding('32024R0001'),
    ]);

    const input = eurlex_search_documents.input.parse({ keyword: 'data', limit: 2 });
    const result = await eurlex_search_documents.handler(input, ctx);

    expect(result.documents).toHaveLength(2);
    expect(result.has_more).toBe(true);
    expect(result.next_offset).toBe(2);
    expect(mockQuery.mock.calls[0]?.[0]).toContain('LIMIT 3');
    expect(getEnrichment(ctx)).toMatchObject({ truncated: true, shown: 2, cap: 2 });
    const text = (eurlex_search_documents.format!(result)[0] as { text: string }).text;
    expect(text).toContain('**Has more:** true');
    expect(text).toContain('**Next offset:** 2');
  });

  it('uses the service ceiling as the effective page size when it is lower than limit', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockMaxResults = 2;
    mockQuery.mockResolvedValue([
      makeDocBinding('32016R0679'),
      makeDocBinding('32022R0868'),
      makeDocBinding('32024R0001'),
    ]);

    const input = eurlex_search_documents.input.parse({ keyword: 'data', limit: 100 });
    const result = await eurlex_search_documents.handler(input, ctx);

    expect(result.documents).toHaveLength(2);
    expect(result.has_more).toBe(true);
    expect(result.next_offset).toBe(2);
    expect(mockQuery.mock.calls[0]?.[0]).toContain('LIMIT 3');
    expect(getEnrichment(ctx)).toMatchObject({ truncated: true, shown: 2, cap: 2 });
  });

  it('does not disclose continuation when the page is short of the limit', async () => {
    const ctx = createMockContext({ errors: eurlex_search_documents.errors });
    mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

    const input = eurlex_search_documents.input.parse({ keyword: 'data', limit: 2 });
    const result = await eurlex_search_documents.handler(input, ctx);

    expect(result.has_more).toBe(false);
    expect(result.next_offset).toBeUndefined();
    expect(getEnrichment(ctx).truncated).toBeUndefined();
  });

  // --- Format ---

  it('format renders celex, date, type label, consolidated flag, and work_uri', () => {
    const output = {
      documents: [
        {
          work_uri: 'http://publications.europa.eu/resource/cellar/gdpr',
          celex_number: '32016R0679',
          is_consolidated: false,
          is_corrigendum: false,
          resource_type: 'Regulation',
          date: '2016-04-27',
          title: 'GDPR',
        },
      ],
      total: 1,
      offset: 0,
      has_more: false,
      query_echo: {
        keyword: 'gdpr',
        include_consolidated: false,
        include_corrigenda: false,
        include_narrower: false,
      },
    };
    const blocks = eurlex_search_documents.format!(output);
    expect(blocks[0]?.type).toBe('text');
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('32016R0679');
    expect(text).toContain('2016-04-27');
    expect(text).toContain('Regulation');
    // The boolean VALUE reaches the text channel (format-parity), not just a guarded marker.
    expect(text).toContain('**Consolidated:** false');
    expect(text).toContain('http://publications.europa.eu/resource/cellar/gdpr');
    expect(text).toContain('keyword="gdpr"');
    expect(text).toContain('**Has more:** false');
  });

  it('format renders is_consolidated:true for a consolidated row', () => {
    const output = {
      documents: [
        {
          work_uri: 'http://publications.europa.eu/resource/cellar/cons',
          celex_number: '02014R0833-20260424',
          is_consolidated: true,
          is_corrigendum: false,
          resource_type: 'Consolidated Text',
          date: '2026-04-24',
        },
      ],
      total: 1,
      offset: 0,
      has_more: false,
      query_echo: {
        include_consolidated: false,
        include_corrigenda: false,
        include_narrower: false,
      },
    };
    const blocks = eurlex_search_documents.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('**Consolidated:** true');
    expect(text).toContain('**Corrigendum:** false');
  });

  it('format handles sparse documents (no type, date, or title)', () => {
    const output = {
      documents: [
        {
          work_uri: 'http://publications.europa.eu/resource/cellar/sparse',
          celex_number: '12345ABC',
          is_consolidated: false,
          is_corrigendum: false,
        },
      ],
      total: 1,
      offset: 0,
      has_more: false,
      query_echo: {
        include_consolidated: false,
        include_corrigenda: false,
        include_narrower: false,
      },
    };
    const blocks = eurlex_search_documents.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('12345ABC');
  });

  // --- #60: control characters in eurovoc_concept must not reach the SPARQL IRI ---

  describe('control characters in eurovoc_concept (#60)', () => {
    const EUROVOC_URI = 'http://eurovoc.europa.eu/2828';

    /**
     * eurovoc_concept is interpolated into `<${…}> .` as a subject filter, so an
     * IRI-forbidden character builds a malformed IRI and leaks Virtuoso's compiler
     * error — with the internal query text attached — in place of the tool's own
     * error. Confirmed live for a newline and for `<`. The guard this replaced tested
     * only for `>`, `"` and a literal space; it omitted `<` entirely, so the opening
     * bracket that terminates the IRI early passed straight through.
     */
    it.each([
      ['a newline', `${EUROVOC_URI}\nX`],
      ['a tab', `${EUROVOC_URI}\tX`],
      ['a carriage return', `${EUROVOC_URI}\rX`],
      ['a space', `${EUROVOC_URI} X`],
      ['an opening angle bracket', `${EUROVOC_URI}<X`],
      ['a closing angle bracket', `${EUROVOC_URI}>X`],
      ['a double quote', `${EUROVOC_URI}"X`],
      // The rest of the IRIREF exclusion set, each confirmed live to leak SP030 (#140).
      ['a brace', `${EUROVOC_URI}{X}`],
      ['a pipe', `${EUROVOC_URI}|X`],
      ['U+0001', `${EUROVOC_URI}\x01X`],
      // Unicode whitespace outside U+0000–U+0020, which only the \s half of the guard catches.
      ['a no-break space', `${EUROVOC_URI} X`],
      ['a line separator', `${EUROVOC_URI} X`],
    ])(
      'rejects a eurovoc_concept containing %s at the schema, before any query',
      async (_label, uri) => {
        mockQuery.mockResolvedValue([]);
        const result = await runToolContract(eurlex_search_documents, { eurovoc_concept: uri });
        expect(result.isError).toBe(true);
        expect(contentText(result)).toContain('control characters');
        // content[] carries the message Markdown-escaped (`\|`); the raw set is on structuredContent.
        const { error } = result.structuredContent as { error: { message: string } };
        expect(error.message).toContain('{ } | ^');
        expect(mockQuery).not.toHaveBeenCalled();
      },
    );

    /**
     * `cdm:work_is_about_concept_eurovoc` binds only `http://eurovoc.europa.eu/`
     * concepts (#11), so a URI from any other namespace — another authority table,
     * an ELI, a CELLAR work, a lookalike host — can match no work, and neither can the
     * bare namespace. Each is rejected with a message naming the namespace rather than
     * answered with an empty page.
     */
    it.each([
      ['a lookalike host', 'http://eurovoc.europa.eu.evil/2828'],
      ['the host without a path', 'http://eurovoc.europa.eu'],
      ['the namespace without a concept', 'https://eurovoc.europa.eu/'],
      ['an ELI', 'http://data.europa.eu/eli/reg/2016/679/oj'],
      [
        'a CELLAR work URI',
        'http://publications.europa.eu/resource/cellar/3e485e15-11bd-11e6-ba9a-01aa75ed71a1',
      ],
      [
        'another authority concept',
        'http://publications.europa.eu/resource/authority/subject-matter/PRIV',
      ],
    ])('rejects %s as eurovoc_concept, naming the EuroVoc namespace', async (_label, uri) => {
      mockQuery.mockResolvedValue([]);
      const result = await runToolContract(eurlex_search_documents, { eurovoc_concept: uri });
      expect(result.isError).toBe(true);
      expect(contentText(result)).toContain('http://eurovoc.europa.eu/');
      expect(mockQuery).not.toHaveBeenCalled();
    });

    /**
     * Scheme and host are case-insensitive, and every EuroVoc object in CELLAR sits
     * under `http://eurovoc.europa.eu/`, so the https form and an upper-case host name
     * the same concept. Each is matched and echoed as the http form.
     */
    it.each([
      ['the https form', 'https://eurovoc.europa.eu/2828'],
      ['an upper-case host', 'http://EUROVOC.europa.eu/2828'],
      ['an upper-case https scheme and host', 'HTTPS://Eurovoc.Europa.EU/2828'],
    ])('reads %s as the canonical http EuroVoc URI', async (_label, uri) => {
      mockQuery.mockResolvedValue([]);
      const result = await runToolContract(eurlex_search_documents, { eurovoc_concept: uri });
      expect(result.isError).toBeFalsy();
      const queries = searchQueries();
      expect(queries.length).toBeGreaterThan(0);
      for (const q of queries) {
        expect(q).toContain(`cdm:work_is_about_concept_eurovoc <${EUROVOC_URI}> .`);
      }
      for (const [q] of mockQuery.mock.calls) expect(q).not.toContain(uri);
      const echo = (result.structuredContent as { query_echo?: { eurovoc_concept?: string } })
        .query_echo;
      expect(echo?.eurovoc_concept).toBe(EUROVOC_URI);
    });

    it('still accepts a legitimate eurovoc_concept, and "" for an omitted filter', () => {
      expect(() =>
        eurlex_search_documents.input.parse({ eurovoc_concept: EUROVOC_URI }),
      ).not.toThrow();
      expect(() => eurlex_search_documents.input.parse({ eurovoc_concept: '' })).not.toThrow();
    });
  });

  // --- #77: impossible calendar dates and inverted ranges ---

  describe('date-range validity (#77)', () => {
    it.each([
      ['an impossible month and day', '2026-99-99'],
      ['month 13', '2026-13-01'],
      ['day 00', '2026-01-00'],
      ['a leap day in a common year', '2023-02-29'],
    ])('rejects %s in date_from before any CELLAR request', async (_label, value) => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });

      const input = eurlex_search_documents.input.parse({ date_from: value, limit: 1 });
      const err = await Promise.resolve(eurlex_search_documents.handler(input, ctx)).catch(
        (e: unknown) => e,
      );

      expect(err).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_date_range' },
      });
      // The message names the offending field and value, not a generic complaint.
      expect((err as { message: string }).message).toContain('date_from');
      expect((err as { message: string }).message).toContain(value);
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('rejects an impossible date in date_to and names that field', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });

      const input = eurlex_search_documents.input.parse({ date_to: '2026-13-01', limit: 1 });
      const err = await Promise.resolve(eurlex_search_documents.handler(input, ctx)).catch(
        (e: unknown) => e,
      );

      expect(err).toMatchObject({ data: { reason: 'invalid_date_range' } });
      expect((err as { message: string }).message).toContain('date_to');
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('diagnoses a bad date as invalid_date_range, never as no_filters', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });

      // The date is the only filter supplied, so a check placed after the
      // no-filter gate would report the wrong cause: the caller did filter, the
      // filter was just invalid.
      const input = eurlex_search_documents.input.parse({ date_from: '2026-99-99' });
      const err = await Promise.resolve(eurlex_search_documents.handler(input, ctx)).catch(
        (e: unknown) => e,
      );

      expect((err as { data: { reason: string } }).data.reason).toBe('invalid_date_range');
      expect((err as { data: { reason: string } }).data.reason).not.toBe('no_filters');
    });

    it('accepts the leap day 2024-02-29 and builds its filter clause', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });
      mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

      const input = eurlex_search_documents.input.parse({ date_from: '2024-02-29', limit: 1 });
      await eurlex_search_documents.handler(input, ctx);

      expect(mockQuery.mock.calls[0]?.[0] as string).toContain('"2024-02-29"^^xsd:date');
    });

    it('names the expected date shape when the schema rejects a malformed date', () => {
      // The shape gate fires before the handler, so its own message is the only
      // guidance the caller gets — a bare "Invalid string" leaves them guessing.
      const parsed = eurlex_search_documents.input.safeParse({ date_from: '2016-5-4', limit: 1 });
      expect(parsed.success).toBe(false);
      expect(JSON.stringify(parsed.error?.issues)).toContain(
        'date_from must be a calendar date in YYYY-MM-DD form, zero-padded (e.g. 2016-05-04).',
      );
    });

    it('rejects an inverted range and says so', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });

      const input = eurlex_search_documents.input.parse({
        date_from: '2020-12-31',
        date_to: '2020-01-01',
        limit: 1,
      });
      const err = await Promise.resolve(eurlex_search_documents.handler(input, ctx)).catch(
        (e: unknown) => e,
      );

      expect(err).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_date_range' },
      });
      expect((err as { message: string }).message).toContain('inverted');
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('accepts equal endpoints as a valid single-day range', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });
      mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

      const input = eurlex_search_documents.input.parse({
        date_from: '2020-01-01',
        date_to: '2020-01-01',
        limit: 1,
      });
      await eurlex_search_documents.handler(input, ctx);

      const sparql = mockQuery.mock.calls[0]?.[0] as string;
      expect(sparql).toContain('FILTER(?date >= "2020-01-01"^^xsd:date)');
      expect(sparql).toContain('FILTER(?date <= "2020-01-01"^^xsd:date)');
    });

    it('leaves date_to alone as a valid single-bound filter', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });
      mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

      const input = eurlex_search_documents.input.parse({ date_to: '2020-01-01', limit: 1 });
      const result = await eurlex_search_documents.handler(input, ctx);

      const sparql = mockQuery.mock.calls[0]?.[0] as string;
      expect(sparql).toContain('FILTER(?date <= "2020-01-01"^^xsd:date)');
      // Its only lower bound is the floor under every stored date (#159), in the page subquery.
      expect(sparql.match(/FILTER\(\?date >= "([^"]+)"/g)).toEqual([
        'FILTER(?date >= "1000-01-01"',
      ]);
      expect(result.query_echo.date_to).toBe('2020-01-01');
      expect(result.query_echo.date_from).toBeUndefined();
    });

    it('runs no calendar check on blank date fields, which stay out of the echo', async () => {
      const ctx = createMockContext({ errors: eurlex_search_documents.errors });
      mockQuery.mockResolvedValue([makeDocBinding('32016R0679')]);

      const input = eurlex_search_documents.input.parse({
        keyword: 'data protection',
        date_from: '',
        date_to: '',
      });
      const result = await eurlex_search_documents.handler(input, ctx);

      expect(mockQuery.mock.calls[0]?.[0] as string).not.toContain('xsd:date');
      expect(result.query_echo.date_from).toBeUndefined();
      expect(result.query_echo.date_to).toBeUndefined();
    });

    it.each([
      ['a year alone', '2016'],
      ['a single-digit month and day', '2026-2-9'],
      ['a leading-whitespace value', ' 2026-01-01'],
      ['a trailing-whitespace value', '2026-01-01 '],
    ])('still rejects %s at the schema, not the handler', (_label, value) => {
      expect(() => eurlex_search_documents.input.parse({ date_from: value })).toThrow();
      expect(() => eurlex_search_documents.input.parse({ date_to: value })).toThrow();
    });

    /**
     * Both public surfaces must carry the diagnosis: Claude Code reads
     * structuredContent, Claude Desktop reads content[]. Driving the definition
     * through the real handler factory is what proves the pair, rather than
     * inspecting the thrown error alone.
     */
    it('reaches the caller on both content[] and structuredContent.error', async () => {
      const result = await runToolContract(eurlex_search_documents, {
        date_from: '2026-99-99',
        limit: 1,
      });

      expect(result.isError).toBe(true);
      const structured = result.structuredContent as {
        error?: {
          code?: number;
          message?: string;
          data?: { reason?: string; recovery?: { hint?: string } };
        };
      };
      expect(structured.error?.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(structured.error?.data?.reason).toBe('invalid_date_range');
      expect(structured.error?.data?.recovery?.hint).toContain('YYYY-MM-DD');

      const text = result.content
        .map((block) => (block as { text?: string }).text ?? '')
        .join('\n');
      expect(text).toContain('2026-99-99');
      expect(text).toContain(structured.error?.data?.recovery?.hint as string);
    });
  });

  // --- #97: a row's work_uri is its CELEX's canonical work ---

  describe('row work_uri for a CELEX held by several works (#97)', () => {
    const DC713_TWIN = fixtureWork('51988DC0713', 0);

    it('resolves the 51988DC0713 row to its canonical work through one VALUES query', async () => {
      mockQuery.mockImplementation(async (q: string) =>
        q.includes('GROUP BY ?celexNumber')
          ? [
              makeDocBinding('51988DC0713', { workUri: DC713_TWIN, titledWork: DC713_TWIN }),
              makeDocBinding('32016R0679'),
            ]
          : celexWorkRows(q),
      );

      const result = await runToolContract(eurlex_search_documents, {
        document_type: 'PROP',
        limit: 2,
      });

      const structured = eurlex_search_documents.output.parse(result.structuredContent);
      expect(structured.documents.map((d) => d.work_uri)).toEqual([
        canonicalWork('51988DC0713'),
        canonicalWork('32016R0679'),
      ]);
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain(`**Work URI:** ${canonicalWork('51988DC0713')}`);
      expect(text).not.toContain(DC713_TWIN);
      // The search query reads owl:sameAs too, in its resolved-work guard (#204).
      const resolution = mockQuery.mock.calls.map((c) => c[0] as string).filter(isResolutionQuery);
      expect(resolution).toHaveLength(1);
      expect(resolution[0]).toContain(
        'VALUES ?celexNumber { "51988DC0713"^^xsd:string "32016R0679"^^xsd:string }',
      );
    });

    it('resolves the page’s CELEX alone, never the row past it that proves has_more', async () => {
      mockQuery.mockImplementation(async (q: string) =>
        q.includes('GROUP BY ?celexNumber')
          ? [
              makeDocBinding('51988DC0713'),
              makeDocBinding('32016R0679'),
              makeDocBinding('32016R0680'),
            ]
          : celexWorkRows(q),
      );

      const result = await runToolContract(eurlex_search_documents, {
        document_type: 'PROP',
        limit: 2,
      });

      expect(result.structuredContent).toMatchObject({ has_more: true, next_offset: 2 });
      const resolution = mockQuery.mock.calls.map((c) => c[0] as string).filter(isResolutionQuery);
      expect(resolution).toHaveLength(1);
      expect(requestedCelex(resolution[0] ?? '')).toEqual(['51988DC0713', '32016R0679']);
    });

    it('sends no resolution query for an empty page past the end', async () => {
      mockQuery.mockResolvedValue([]);

      const input = eurlex_search_documents.input.parse({ keyword: 'data', offset: 500 });
      const result = await eurlex_search_documents.handler(
        input,
        createMockContext({ errors: eurlex_search_documents.errors }),
      );

      expect(result.documents).toEqual([]);
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });
  });

  // --- #204: a row reads the work its CELEX resolves to ---

  describe('rows read the work a CELEX held by several works resolves to (#204)', () => {
    const CORRIGENDUM_URI = `${RESOURCE_TYPE_BASE}CORRIGENDUM`;
    const RYANAIR_COPY_TITLE =
      '__[no-tr-for:arret-t-10-g]__ of 17 February 2021.#Ryanair DAC v European Commission.#State aid – Air transport market in Sweden.#Case T-238/20.';
    const RYANAIR_TITLE =
      'Judgment of the General Court (Tenth Chamber, Extended Composition) of 17 February 2021.#Ryanair DAC v European Commission.#State aid – Air transport market in Sweden.#Case T-238/20.';

    /**
     * Works holding each CELEX with their types and English titles, the copy first as
     * CELLAR may return it. 51987PC0204's works and types were read live on 2026-11-17;
     * the other multi-work entries are shaped on live cases (a copy's types or titles
     * differing from the canonical work's) around the fixture URIs.
     */
    const WORKS: Record<string, FixtureCaseWork[]> = {
      '32016R0679': [
        {
          uri: canonicalWork('32016R0679'),
          canonical: true,
          types: ['REG'],
          titles: ['Regulation (EU) 2016/679 (General Data Protection Regulation)'],
        },
      ],
      '51987PC0204': [
        {
          uri: `${CELLAR}5c86cbc8-1e0f-11e7-aeb3-01aa75ed71a1`,
          canonical: false,
          types: ['PROP_DEC'],
          titles: [],
        },
        {
          uri: `${CELLAR}bc270448-175e-437d-8cd6-954e5cf3b4fd`,
          canonical: true,
          types: ['PROP_DEC_NO_ADDRESSEE'],
          titles: [],
        },
      ],
      '62018TJ0207': CASE_LAW_WORKS['62018TJ0207'] ?? [],
      /** Only the copy carries CORRIGENDUM. */
      '62012CJ0131': [
        {
          uri: fixtureWork('62012CJ0131', 0),
          canonical: false,
          types: ['JUDG', 'CORRIGENDUM'],
          titles: [],
        },
        { uri: canonicalWork('62012CJ0131'), canonical: true, types: ['JUDG'], titles: [] },
      ],
      /** Only the canonical work carries CORRIGENDUM. */
      '51988DC0713': [
        { uri: fixtureWork('51988DC0713', 0), canonical: false, types: ['COMMUNIC'], titles: [] },
        {
          uri: canonicalWork('51988DC0713'),
          canonical: true,
          types: ['COMMUNIC', 'CORRIGENDUM'],
          titles: [],
        },
      ],
      /** The copy's untranslated title sorts above the canonical work's. */
      '62020TJ0238': [
        {
          uri: `${CELLAR}00000000-copy-62020TJ0238`,
          canonical: false,
          types: ['JUDG'],
          titles: [RYANAIR_COPY_TITLE],
        },
        {
          uri: `${CELLAR}15f64f3d-712e-11eb-9ac9-01aa75ed71a1`,
          canonical: true,
          types: ['JUDG'],
          titles: [RYANAIR_TITLE],
        },
      ],
      /** The canonical work has no English title; the copy has one. */
      '51990DC0001': [
        {
          uri: `${CELLAR}00000000-copy-51990DC0001`,
          canonical: false,
          types: ['COMMUNIC'],
          titles: ['Copy title'],
        },
        { uri: `${CELLAR}ffffffff-51990DC0001`, canonical: true, types: ['COMMUNIC'], titles: [] },
      ],
      /**
       * A copy, the canonical work, and an `_EXT` alias work; the canonical work
       * carries two types and two titles, so the follow-up returns four rows for it,
       * and the alias work's title sorts above both of its titles.
       */
      '62022TJ0181': [
        {
          uri: fixtureWork('62022TJ0181', 0),
          canonical: false,
          types: ['ORDER'],
          titles: ['C copy title'],
        },
        {
          uri: canonicalWork('62022TJ0181'),
          canonical: true,
          types: ['JUDG', 'JUDG_EXTRACT'],
          titles: ['A first title', 'B second title'],
        },
        {
          uri: fixtureWork('62022TJ0181', 2),
          canonical: false,
          types: ['JUDG'],
          titles: ['Z alias work title'],
        },
      ],
    };

    /** The grouped search row for `celex`: CELLAR's aggregates over every work holding it. */
    function groupRow(celex: string): ReturnType<typeof makeDocBinding> {
      const works = WORKS[celex];
      if (!works?.[0]) throw new Error(`No fixture works for ${celex}`);
      const title = works
        .flatMap((w) => w.titles)
        .sort()
        .at(-1);
      const titledWork = works
        .filter((w) => w.titles.length > 0)
        .map((w) => w.uri)
        .sort()
        .at(-1);
      return makeDocBinding(celex, {
        workUri: works[0].uri,
        types: [...new Set(works.flatMap((w) => w.types))]
          .map((code) => `${RESOURCE_TYPE_BASE}${code}`)
          .join(' '),
        ...(titledWork ? { titledWork } : {}),
        ...(title ? { title } : {}),
      });
    }

    /** Answer the search with the rows of `celexNumbers` and the page's resolution from WORKS. */
    function answer(celexNumbers: string[]): void {
      mockQuery.mockImplementation(async (q: string) => {
        if (q.includes('GROUP BY ?celexNumber')) return celexNumbers.map(groupRow);
        if (isResolutionQuery(q)) return caseWorkRows(q, WORKS);
        if (q.includes('procedure_code_interinstitutional_reference_procedure')) return [];
        if (q.includes('cdm:resource_legal_based_on_resource_legal')) return [];
        throw new Error(`Unexpected query: ${q}`);
      });
    }

    async function search(celexNumbers: string[], input: Record<string, unknown> = {}) {
      answer(celexNumbers);
      const result = await runToolContract(eurlex_search_documents, {
        date_from: '1987-01-01',
        ...input,
      });
      expect(result.isError).toBeFalsy();
      return {
        documents: eurlex_search_documents.output.parse(result.structuredContent).documents,
        text: readCommonMark(contentText(result)),
      };
    }

    it('reads a single-work row’s type and title in one search and one resolution query', async () => {
      const { documents, text } = await search(['32016R0679']);

      expect(documents).toEqual([
        {
          work_uri: canonicalWork('32016R0679'),
          celex_number: '32016R0679',
          is_consolidated: false,
          is_corrigendum: false,
          resource_type: 'Regulation',
          title: 'Regulation (EU) 2016/679 (General Data Protection Regulation)',
        },
      ]);
      expect(text).toContain('⟨strong⟩Type:⟨/strong⟩ Regulation');
      // Search + resolution + batched procedures and legal basis reads (#282, #326).
      expect(mockQuery).toHaveBeenCalledTimes(4);
    });

    it('reports only the resolved work’s types where a copy carries one it lacks, on both surfaces, with no added query', async () => {
      const { documents, text } = await search(['51987PC0204', '62018TJ0207', '62022TJ0181']);

      expect(documents.map((d) => [d.celex_number, d.resource_type])).toEqual([
        ['51987PC0204', 'Proposal for a Decision without Addressee'],
        ['62018TJ0207', 'Judgment'],
        ['62022TJ0181', 'Judgment, Judgment (Extracts)'],
      ]);
      for (const doc of documents) {
        expect(text).toContain(`⟨strong⟩Type:⟨/strong⟩ ${doc.resource_type}`);
      }
      expect(text).not.toContain('Proposal for a Decision,');
      expect(text).not.toContain('Order');
      // Search + 1 resolution + procedure and basis batches for non-sector-6 work 51987PC0204.
      expect(mockQuery).toHaveBeenCalledTimes(4);
      const [resolution] = mockQuery.mock.calls
        .map((c) => c[0] as string)
        .filter(isResolutionQuery);
      expect(resolution).toContain('OPTIONAL { ?work cdm:work_has_resource-type ?type . }');
      expect(resolution).toContain(
        '?expr cdm:expression_uses_language <http://publications.europa.eu/resource/authority/language/ENG> .',
      );
    });

    it('reads is_corrigendum from the resolved work’s types alone', async () => {
      const { documents, text } = await search(['62012CJ0131', '51988DC0713'], {
        include_corrigenda: true,
      });

      expect(documents.map((d) => [d.celex_number, d.is_corrigendum, d.resource_type])).toEqual([
        ['62012CJ0131', false, 'Judgment'],
        ['51988DC0713', true, 'Communication, Corrigendum'],
      ]);
      expect(text).toContain('⟨strong⟩Corrigendum:⟨/strong⟩ false');
      expect(text).toContain('⟨strong⟩Corrigendum:⟨/strong⟩ true');
      expect(groupRow('62012CJ0131').types?.value).toContain(CORRIGENDUM_URI);
    });

    it('takes the resolved work’s greatest English title, and another work’s only when it has none', async () => {
      const { documents, text } = await search(['62020TJ0238', '62022TJ0181', '51990DC0001']);

      expect(documents.map((d) => [d.celex_number, d.title])).toEqual([
        ['62020TJ0238', RYANAIR_TITLE],
        ['62022TJ0181', 'B second title'],
        ['51990DC0001', 'Copy title'],
      ]);
      expect(text).toContain(RYANAIR_TITLE);
      expect(text).not.toContain('no-tr-for');
      expect(text).not.toContain('Z alias work title');
    });

    it('leaves the type out when the resolved work carries none, though a copy does, and takes the copy’s title when the resolved work has none', async () => {
      const works: Record<string, FixtureCaseWork[]> = {
        '51990DC0002': [
          {
            uri: `${CELLAR}00000000-copy-51990DC0002`,
            canonical: false,
            types: ['REPORT'],
            titles: ['Report copy title'],
          },
          { uri: `${CELLAR}ffffffff-51990DC0002`, canonical: true, types: [], titles: [] },
        ],
      };
      mockQuery.mockImplementation(async (q: string) =>
        q.includes('GROUP BY ?celexNumber')
          ? [makeDocBinding('51990DC0002', { types: `${RESOURCE_TYPE_BASE}REPORT` })]
          : caseWorkRows(q, works),
      );

      const result = await runToolContract(eurlex_search_documents, { date_from: '1987-01-01' });

      const [doc] = eurlex_search_documents.output.parse(result.structuredContent).documents;
      expect(doc).toEqual({
        work_uri: `${CELLAR}ffffffff-51990DC0002`,
        celex_number: '51990DC0002',
        is_consolidated: false,
        is_corrigendum: false,
        title: 'Report copy title',
      });
      expect(contentText(result)).not.toContain('**Type:**');
      expect(contentText(result)).toContain('Report copy title');
    });

    it('reads a row the resolution misses from the search’s own aggregates', async () => {
      mockQuery.mockImplementation(async (q: string) =>
        q.includes('GROUP BY ?celexNumber') ? [groupRow('62018TJ0207')] : [],
      );

      const result = await runToolContract(eurlex_search_documents, { date_from: '1987-01-01' });

      const [doc] = eurlex_search_documents.output.parse(result.structuredContent).documents;
      // The titled work MAX(?titledWork) picks: here the copy, whose URI sorts higher.
      expect(doc?.work_uri).toBe(WORKS['62018TJ0207']?.[0]?.uri);
      expect(doc?.resource_type).toBe('Judgment, Judgment (Extracts)');
    });
  });

  // --- #259: each row carries the in-force flag of the work it resolves to ---

  describe('row in-force flag (#259)', () => {
    it('#333 keeps one search row with the base act’s latest future end and an independent matching date', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date('2026-12-31T12:00:00Z'));
        const celex = '02015L0849-20241230';
        mockQuery.mockImplementation(async (q: string) => {
          if (q.includes('GROUP BY ?celexNumber'))
            return [{ ...makeDocBinding(celex), effectiveDates: literal('2027-01-31') }];
          if (!isResolutionQuery(q)) return [];
          expect(q).toContain('?inForceBase cdm:resource_legal_date_end-of-validity ?baseEnd');
          return ['2027-07-09', '2027-01-31'].map((value) => ({
            celexNumber: literal(celex),
            work: iri(`${CELLAR}cons`),
            baseInForce: literal('1'),
            baseEnd: literal(value),
          }));
        });
        const result = await runToolContract(eurlex_search_documents, {
          effective_type: 'ends',
          effective_from: '2027-01-01',
          include_consolidated: true,
        });
        expect(result.structuredContent).toMatchObject({
          total: 1,
          documents: [
            {
              celex_number: celex,
              in_force: true,
              end_of_validity: '2027-07-09',
              effective_dates: ['2027-01-31'],
            },
          ],
        });
        expect(contentText(result)).toContain('**End of validity:** 2027-07-09');
      } finally {
        vi.useRealTimers();
      }
    });
    /** The works CELLAR holds under a CELEX, with the flags it records on each or on its base act. */
    interface FlaggedWork {
      baseInForce?: '0' | '1';
      canonical?: boolean;
      inForce?: '0' | '1';
      types?: string[];
      uri: string;
    }

    const literal = (value: string) => ({ type: 'literal', value });
    const iri = (value: string) => ({ type: 'uri', value });

    /** Flags read live on 2026-12-21, but for the two-work CELEX, which no live CELEX flags. */
    const WORKS: Record<string, FlaggedWork[]> = {
      '32016R0679': [{ uri: `${CELLAR}gdpr`, canonical: true, inForce: '1' }],
      '31995L0046': [
        { uri: `${CELLAR}dpd`, canonical: true, inForce: '0', types: ['DIR', 'DIR_IMPL'] },
      ],
      '02016R0679-20160504': [{ uri: `${CELLAR}gdpr-cons`, canonical: true, baseInForce: '1' }],
      '02003T0000-20040501': [{ uri: `${CELLAR}cons-unflagged`, canonical: true }],
      '52021DC0001': [{ uri: `${CELLAR}com`, canonical: true }],
      '32099D0001': [
        { uri: `${CELLAR}00000000-copy`, inForce: '1' },
        { uri: `${CELLAR}ffffffff-main`, canonical: true, inForce: '0' },
      ],
      '32099D0002': [
        { uri: `${CELLAR}00000000-copy2`, inForce: '1' },
        { uri: `${CELLAR}ffffffff-main2`, canonical: true },
      ],
    };

    /** CELLAR answering the page with `celexNumbers`, and its resolution with the columns the query reads. */
    function answer(celexNumbers: string[]): void {
      mockQuery.mockImplementation(async (q: string) => {
        if (q.includes('GROUP BY ?celexNumber')) {
          return celexNumbers.map((celex) => makeDocBinding(celex, { date: '2016-04-27' }));
        }
        if (!isResolutionQuery(q)) return [];
        const readsOwn = q.includes('?work cdm:resource_legal_in-force ?inForce .');
        const readsBase =
          q.includes('?work cdm:act_consolidated_based_on_resource_legal ?inForceBase .') &&
          q.includes('?inForceBase cdm:resource_legal_in-force ?baseInForce .');
        return requestedCelex(q).flatMap((celex) =>
          (WORKS[celex] ?? []).flatMap((work) =>
            (work.types ?? ['REG']).map((type) => ({
              celexNumber: literal(celex),
              work: iri(work.uri),
              type: iri(`${RESOURCE_TYPE_BASE}${type}`),
              ...(work.canonical ? { canonicalAlias: iri('alias') } : {}),
              ...(readsOwn && work.inForce ? { inForce: literal(work.inForce) } : {}),
              ...(readsBase && work.baseInForce ? { baseInForce: literal(work.baseInForce) } : {}),
            })),
          ),
        );
      });
    }

    async function search(celexNumbers: string[], input: Record<string, unknown> = {}) {
      answer(celexNumbers);
      const result = await runToolContract(eurlex_search_documents, {
        keyword: 'personal data',
        ...input,
      });
      expect(result.isError).toBeFalsy();
      return {
        structured: eurlex_search_documents.output.parse(result.structuredContent),
        text: contentText(result),
      };
    }

    /** The lines of a row's block in `content[]`, from its heading to the next one's. */
    const block = (text: string, celex: string) =>
      (text.split('\n### ').find((part) => part.startsWith(celex)) ?? '').split('\n');

    it.each([
      ['32016R0679', true],
      ['31995L0046', false],
      ['02016R0679-20160504', true],
    ])('reports %s as %s on both surfaces, beside its date', async (celex, inForce) => {
      const { structured, text } = await search([celex]);

      expect(structured.documents[0]).toMatchObject({ celex_number: celex, in_force: inForce });
      const lines = block(text, celex);
      expect(lines[lines.indexOf('**Date:** 2016-04-27') + 1]).toBe(`**In Force:** ${inForce}`);
    });

    it.each(['52021DC0001', '02003T0000-20040501'])(
      'leaves it out on both surfaces for %s, which CELLAR flags neither way',
      async (celex) => {
        const { structured, text } = await search([celex]);

        expect(structured.documents[0]).not.toHaveProperty('in_force');
        expect(text).not.toContain('In Force');
      },
    );

    it('reads the work the CELEX resolves to, never a copy’s flag', async () => {
      const { structured } = await search(['32099D0001', '32099D0002']);

      expect(structured.documents.map((d) => [d.work_uri, d.in_force])).toEqual([
        [`${CELLAR}ffffffff-main`, false],
        [`${CELLAR}ffffffff-main2`, undefined],
      ]);
    });

    it('leaves it out of a row the resolution misses', async () => {
      const { structured } = await search(['32099D0003']);
      expect(structured.documents).toHaveLength(1);
      expect(structured.documents[0]).not.toHaveProperty('in_force');
    });

    it('reads it in the page’s one resolution query, and sends the page query it always sent', async () => {
      const celex = ['32016R0679', '31995L0046', '52021DC0001'];
      const { structured } = await search(celex, { limit: 2 });

      expect(structured).toMatchObject({ total: 2, has_more: true, next_offset: 2 });
      expect(structured.documents.map((d) => d.celex_number)).toEqual(celex.slice(0, 2));
      // Search + 1 resolution (carrying in_force) + batched procedures and legal basis reads (#282, #326).
      expect(mockQuery).toHaveBeenCalledTimes(4);
      expect(searchQueries()[0]).not.toContain('in-force');
    });

    it('says that an absent flag does not mean false, and that the filter returns no consolidated text', () => {
      const { description } = eurlex_search_documents.output.shape.documents.element.shape.in_force;
      expect(description).toMatch(/absent.*does not mean false/i);
      expect(description).toMatch(/in_force filter.*no consolidated text/i);
    });
  });

  // --- #258: the concepts below eurovoc_concept, matched on request and counted otherwise ---

  describe('narrower EuroVoc concepts (#258)', () => {
    const POLLUTION = 'http://eurovoc.europa.eu/2524';
    const PATH = `?aboutConcept skos:broader* <${POLLUTION}> .`;
    const leftOut = (concepts: string, pronoun: string) =>
      `This search matched the exact EuroVoc concept alone, leaving out ${concepts}; set include_narrower to true to match ${pronoun} too.`;
    const POLLUTION_LEFT_OUT = leftOut('27 narrower concepts', 'them');
    const UNCHECKED =
      'This search matched the exact EuroVoc concept alone, and CELLAR did not say in time whether it has narrower concepts; set include_narrower to true to match any it has.';

    const rowsOf = (count: number) =>
      Array.from({ length: count }, (_, i) =>
        makeDocBinding(`32024R${String(1000 + i)}`, { date: '2024-04-24' }),
      );

    /** CELLAR answering the page with `rows` and the narrower-concept count with `count`. */
    function answer(
      rows: ReturnType<typeof makeDocBinding>[],
      count: (signal: AbortSignal) => unknown,
    ): void {
      mockQuery.mockImplementation(async (q: string, ctx: { signal: AbortSignal }) => {
        if (isNarrowerCount(q)) return count(ctx.signal);
        if (isAuthorLookup(q)) return resolvedCreator;
        return q.includes('GROUP BY ?celexNumber') ? rows : (noBases(q) ?? []);
      });
    }

    async function search(input: Record<string, unknown>) {
      const result = await runToolContract(eurlex_search_documents, input);
      expect(result.isError).toBeFalsy();
      return {
        structured: eurlex_search_documents.output.parse(result.structuredContent),
        notice: (result.structuredContent as { notice?: string }).notice,
        text: contentText(result),
      };
    }

    const countQueries = () =>
      mockQuery.mock.calls.map((c) => c[0] as string).filter(isNarrowerCount);

    it('counts the concepts below an exact concept and names include_narrower, on both surfaces', async () => {
      answer(rowsOf(1), () => narrowerCountRow(27));

      const { structured, notice, text } = await search({
        eurovoc_concept: POLLUTION,
        document_type: 'REG',
      });

      expect(structured.query_echo.include_narrower).toBe(false);
      expect(notice).toBe(POLLUTION_LEFT_OUT);
      expect(readCommonMark(text)).toContain(POLLUTION_LEFT_OUT);
      expect(countQueries()).toEqual([
        `\nSELECT (COUNT(DISTINCT ?narrower) AS ?narrowerCount) WHERE {\n  ?narrower skos:broader+ <${POLLUTION}> .\n}`,
      ]);
      const [page] = searchQueries();
      expect(page).toContain(`?work cdm:work_is_about_concept_eurovoc <${POLLUTION}> .`);
      expect(page).not.toContain('skos:broader');
    });

    it.each([
      [1, leftOut('1 narrower concept', 'it')],
      [0, undefined],
    ])('says so for %i narrower concepts, and nothing for none', async (count, expected) => {
      answer(rowsOf(1), () => narrowerCountRow(count));
      const { notice, text } = await search({ eurovoc_concept: POLLUTION });
      expect(notice).toBe(expected);
      if (expected === undefined) expect(text).not.toMatch(/^> /m);
    });

    it('adds the count after the guidance of a page with more rows, a page ending the window, and an empty first page', async () => {
      answer(rowsOf(3), () => narrowerCountRow(27));
      const more = await search({ eurovoc_concept: POLLUTION, limit: 2 });
      expect(more.structured.next_offset).toBe(2);
      expect(more.notice).toBe(
        `More documents match beyond this page; call again with offset=2. ${POLLUTION_LEFT_OUT}`,
      );

      answer(rowsOf(2), () => narrowerCountRow(27));
      const windowEnd = await search({ eurovoc_concept: POLLUTION, limit: 2, offset: 9_998 });
      expect(windowEnd.notice).toMatch(/^This page ends at row 10,000/);
      expect(windowEnd.notice?.endsWith(` ${POLLUTION_LEFT_OUT}`)).toBe(true);

      answer([], () => narrowerCountRow(27));
      const empty = await search({ eurovoc_concept: POLLUTION });
      expect(empty.notice).toMatch(/^No documents matched/);
      expect(empty.notice).toContain(
        `Broaden the search by trying a different eurovoc_concept. ${POLLUTION_LEFT_OUT}`,
      );
    });

    it('keeps the case-law guidance as written, the count after it, since EFTA Court judgments sit under narrower concepts too', async () => {
      answer([], () => narrowerCountRow(27));
      const { notice } = await search({ eurovoc_concept: POLLUTION, document_type: 'JUDG' });
      expect(notice).toMatch(
        /CELLAR indexes no judgment, order.*each naming the case number eurlex_get_cases takes\. This search/,
      );
      expect(notice?.endsWith(POLLUTION_LEFT_OUT)).toBe(true);
    });

    it('offers no widening of an Advocate General opinion search, which no concept can match', async () => {
      answer([], () => narrowerCountRow(27));
      const { notice } = await search({ eurovoc_concept: POLLUTION, document_type: 'OPIN_AG' });
      expect(notice).toMatch(/each naming the case number eurlex_get_cases takes\.$/);
    });

    it('omits the narrower count on a page past the end', async () => {
      answer([], () => narrowerCountRow(27));
      const { notice } = await search({ eurovoc_concept: POLLUTION, offset: 40 });
      expect(notice).toBe(
        'No rows at offset 40. The results may end before this page or nothing may match. Retry with offset 0.',
      );
    });

    it('sends no count without a concept, or with include_narrower', async () => {
      answer(rowsOf(1), () => narrowerCountRow(27));
      expect((await search({ keyword: 'pollution' })).notice).toBeUndefined();
      expect((await search({ keyword: 'pollution', eurovoc_concept: '' })).notice).toBeUndefined();
      expect(
        (await search({ eurovoc_concept: POLLUTION, include_narrower: true })).notice,
      ).toBeUndefined();
      expect(countQueries()).toEqual([]);
    });

    describe('a count CELLAR does not answer', () => {
      const outage = () => {
        throw serviceUnavailable('CELLAR SPARQL HTTP 503', { status: 503 });
      };

      it.each([
        ['fails', outage],
        ['answers with no row', () => []],
        ['answers with no number', () => [{ narrowerCount: { type: 'literal', value: '' } }]],
        ['never answers', () => new Promise(() => {})],
      ])(
        'that %s changes nothing in the answer but the notice, which claims no count',
        async (_label, count) => {
          answer(rowsOf(3), () => narrowerCountRow(0));
          const answered = await search({ eurovoc_concept: POLLUTION, limit: 2 });
          answer(rowsOf(3), count);
          const unanswered = await search({ eurovoc_concept: POLLUTION, limit: 2 });

          expect(unanswered.structured).toEqual(answered.structured);
          expect(unanswered.notice).toBe(`${answered.notice} ${UNCHECKED}`);
          expect(unanswered.text).toContain(UNCHECKED);
        },
      );

      it('is aborted once the answer is ready', async () => {
        let signal: AbortSignal | undefined;
        answer(rowsOf(1), (s) => {
          signal = s;
          expect(s.aborted).toBe(false);
          return new Promise(() => {});
        });
        await search({ eurovoc_concept: POLLUTION });
        expect(signal?.aborted).toBe(true);
      });

      it('is aborted when the search fails, whose own error the call reports', async () => {
        let signal: AbortSignal | undefined;
        mockQuery.mockImplementation(async (q: string, ctx: { signal: AbortSignal }) => {
          if (isNarrowerCount(q)) {
            signal = ctx.signal;
            return new Promise(() => {});
          }
          throw serviceUnavailable('page timed out', { reason: 'sparql_timeout', retryable: true });
        });

        const result = await runToolContract(eurlex_search_documents, {
          eurovoc_concept: POLLUTION,
        });

        expect(result.isError).toBe(true);
        expect(contentText(result)).toContain('page timed out');
        expect(signal?.aborted).toBe(true);
      });
    });

    it('propagates the caller’s cancellation, never an answer without the count', async () => {
      const controller = new AbortController();
      mockQuery.mockImplementation(
        (_q: string, ctx: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason));
          }),
      );
      const pending = eurlex_search_documents.handler(
        eurlex_search_documents.input.parse({ eurovoc_concept: POLLUTION }),
        createMockContext({ errors: eurlex_search_documents.errors, signal: controller.signal }),
      );
      controller.abort();
      await expect(pending).rejects.toBe(controller.signal.reason);
    });

    it.each([
      ['no date bound', {}],
      ['a date window', { date_from: '2010-01-01', date_to: '2020-12-31' }],
    ])(
      'matches the concept and everything below it in the page subquery alone, grouped by CELEX, with %s',
      async (_label, dates) => {
        answer(rowsOf(2), () => narrowerCountRow(27));

        const { structured, text } = await search({
          eurovoc_concept: POLLUTION,
          include_narrower: true,
          keyword: 'emission',
          document_type: 'REG',
          author_institution: 'Council',
          in_force: true,
          offset: 20,
          ...dates,
        });

        expect(structured.query_echo).toMatchObject({
          eurovoc_concept: POLLUTION,
          include_narrower: true,
        });
        expect(text).toContain('include_narrower=true');
        const [page = ''] = searchQueries();
        expect(page.split(PATH)).toHaveLength(2);
        expect(page).toContain('?work cdm:work_is_about_concept_eurovoc ?aboutConcept .');
        // The page is cut inside the subquery that groups the matches, one row per CELEX.
        const subquery = /\{\n {4}SELECT \?celexNumber[\s\S]*?LIMIT \d+ OFFSET \d+\n {2}\}/.exec(
          page,
        )?.[0];
        expect(subquery).toContain(PATH);
        expect(subquery).toMatch(
          /\} GROUP BY \?celexNumber ORDER BY DESC\(\?pageDate\) \?celexNumber LIMIT 21 OFFSET 20\n {2}\}$/,
        );
        for (const filter of ['VALUES ?agent', '?kwTitle', '?inForce = true', '?selectedType']) {
          expect(subquery, filter).toContain(filter);
        }
      },
    );

    it.each([
      [{ include_narrower: true }],
      [{ include_narrower: true, keyword: 'emission' }],
      [{ include_narrower: true, eurovoc_concept: '', document_type: 'REG' }],
    ])('rejects include_narrower without eurovoc_concept, naming it: %j', async (input) => {
      const result = await runToolContract(eurlex_search_documents, input);

      expect(result.isError).toBe(true);
      const { error } = result.structuredContent as {
        error: { code: number; data: { reason: string; recovery: { hint: string } } };
      };
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data.reason).toBe('narrower_without_concept');
      expect(error.data.recovery.hint).toMatch(/^Set eurovoc_concept to/);
      expect(contentText(result)).toContain(error.data.recovery.hint);
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('offers a timed-out or too-deep include_narrower search the exact or a narrower concept', async () => {
      const NARROWER_HINT =
        'Setting include_narrower to false, or eurovoc_concept to a narrower concept, also narrows it.';
      const hintOf = (result: { structuredContent?: unknown }) =>
        (result.structuredContent as { error: { data: { recovery: { hint: string } } } }).error.data
          .recovery.hint;
      mockQuery.mockRejectedValue(
        serviceUnavailable('timed out', { reason: 'sparql_timeout', retryable: true }),
      );

      const timedOut = await runToolContract(eurlex_search_documents, {
        eurovoc_concept: POLLUTION,
        include_narrower: true,
        document_type: 'REG',
      });
      expect(
        hintOf(timedOut).endsWith(` Setting author_institution also narrows it. ${NARROWER_HINT}`),
      ).toBe(true);

      const tooDeep = await runToolContract(eurlex_search_documents, {
        eurovoc_concept: POLLUTION,
        include_narrower: true,
        document_type: 'REG',
        author_institution: 'Council',
        offset: 10_000,
      });
      expect(hintOf(tooDeep).endsWith(`from offset 0. ${NARROWER_HINT}`)).toBe(true);
    });

    it('says in the descriptions that the filter matches the exact concept and what widens it', () => {
      const { eurovoc_concept, include_narrower } = eurlex_search_documents.input.shape;
      expect(eurovoc_concept.description).toContain('that exact concept');
      expect(eurovoc_concept.description).toContain('include_narrower');
      expect(include_narrower.description).toContain('Requires eurovoc_concept');
      expect(eurlex_search_documents.enrichment?.notice?.description).toContain(
        'narrower EuroVoc concepts',
      );
    });
  });

  // --- #112: an empty first page is an empty page, not an error ---

  describe('empty first page (#112)', () => {
    it('returns an empty page with a notice on both surfaces', async () => {
      mockQuery.mockResolvedValue([]);

      const result = await runToolContract(eurlex_search_documents, {
        keyword: 'zzqxunmatchablephrase',
      });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({
        documents: [],
        total: 0,
        offset: 0,
        has_more: false,
        query_echo: {
          keyword: 'zzqxunmatchablephrase',
          include_consolidated: false,
          include_corrigenda: false,
        },
      });
      expect(structured).not.toHaveProperty('next_offset');
      expect(structured).not.toHaveProperty('truncated');
      const notice = structured.notice as string;
      // It names the one filter the call set (#186).
      expect(notice).toBe(
        'No documents matched the search criteria (keyword=zzqxunmatchablephrase, include_consolidated=false, include_corrigenda=false, include_narrower=false). Broaden the search by trying a shorter keyword. An unaccented keyword misses names spelled with accents: retry with the accented spelling if there is one (Société, not Societe).',
      );

      const text = contentText(result);
      expect(text).toContain(`> ${notice}`);
      expect(text).toContain('**Has more:** false');
      expect(text).not.toContain('**Next offset:**');
    });

    it('rejects an author with no letters or digits as invalid_author_institution', async () => {
      const result = await runToolContract(eurlex_search_documents, { author_institution: '!!!' });

      expect(result.isError).toBe(true);
      const structured = result.structuredContent as {
        error?: { code?: number; data?: { reason?: string; recovery?: { hint?: string } } };
      };
      expect(structured.error?.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(structured.error?.data?.reason).toBe('invalid_author_institution');
      const hint = structured.error?.data?.recovery?.hint as string;
      expect(hint.length).toBeGreaterThan(0);
      expect(contentText(result)).toContain(hint);
      // Rejected before any CELLAR request.
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('returns an empty page for a well-formed author that matches no institution', async () => {
      mockQuery.mockResolvedValue([]);

      const result = await runToolContract(eurlex_search_documents, {
        author_institution: 'zzqx agency',
      });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({
        documents: [],
        total: 0,
        has_more: false,
        query_echo: { author_institution: 'zzqx agency' },
      });
      expect(structured.notice).toContain('author_institution=zzqx agency');
      expect(contentText(result)).toContain(`> ${structured.notice as string}`);
      expect(mockQuery.mock.calls[0]?.[0]).toContain(`bif:contains "'zzqx agency'"`);
      expect(searchQueries()).toEqual([]);
    });

    // --- #186: the broadening steps name only filters the call set ---

    it('names document_type and author_institution, and neither a keyword nor a date range, when those are what the call set', async () => {
      mockQuery.mockResolvedValue([]);

      const result = await runToolContract(eurlex_search_documents, {
        document_type: 'REG',
        author_institution: 'Supremo Tribunal de Justiça',
      });

      const notice = (result.structuredContent as { notice: string }).notice;
      expect(notice).toBe(
        'No documents matched the search criteria (document_type=REG, include_consolidated=false, include_corrigenda=false, include_narrower=false, author_institution=Supremo Tribunal de Justiça). Broaden the search by removing document_type or author_institution.',
      );
      expect(readCommonMark(contentText(result))).toContain(
        `⟨blockquote_open⟩\n\n${notice}\n\n⟨blockquote_close⟩`,
      );
    });

    it('lists every broadening step a call set in one sentence', async () => {
      mockQuery.mockImplementation(answerNothing);

      const result = await runToolContract(eurlex_search_documents, {
        keyword: 'zzqx',
        document_type: 'DIR',
        date_from: '2020-01-01',
        eurovoc_concept: 'http://eurovoc.europa.eu/2828',
        author_institution: 'Council',
        in_force: true,
      });

      expect((result.structuredContent as { notice: string }).notice).toMatch(
        /\)\. Broaden the search by trying a shorter keyword, expanding the date range, or removing document_type, eurovoc_concept, author_institution, or in_force\. An unaccented keyword or author_institution misses names spelled with accents: retry with the accented spelling if there is one \(Société, not Societe\)\.$/,
      );
    });

    // --- #186: a removal is named only when the call keeps a filter after it ---

    it.each([
      [
        { document_type: 'DIR' },
        'removing document_type or both eurovoc_concept and include_narrower',
      ],
      [{}, 'trying a different eurovoc_concept'],
    ] as const)('keeps include_narrower paired with its concept for %j', async (filters, step) => {
      mockQuery.mockResolvedValue([]);
      const result = await runToolContract(eurlex_search_documents, {
        ...filters,
        eurovoc_concept: 'http://eurovoc.europa.eu/2828',
        include_narrower: true,
      });
      const notice = expectSharedNotice(result);
      expect(notice).toContain(`Broaden the search by ${step}.`);
    });

    it.each([
      [
        'author_institution alone',
        { author_institution: 'Supremo Tribunal de Justiça' },
        'author_institution=Supremo Tribunal de Justiça',
        'trying a different author_institution',
      ],
      ['in_force alone', { in_force: true }, 'in_force=true', 'setting in_force to false'],
    ])(
      'points a search on %s at another value, never at removing its one filter',
      async (_label, args, echoed, step) => {
        mockQuery.mockResolvedValue([]);

        const result = await runToolContract(eurlex_search_documents, args);

        const notice = (result.structuredContent as { notice: string }).notice;
        expect(notice).toBe(
          `No documents matched the search criteria (include_consolidated=false, include_corrigenda=false, include_narrower=false, ${echoed}). Broaden the search by ${step}.`,
        );
        // Removing the one filter leaves a call the no_filters gate rejects.
        expect(notice).not.toContain('removing');
        expect(readCommonMark(contentText(result))).toContain(
          `⟨blockquote_open⟩\n\n${notice}\n\n⟨blockquote_close⟩`,
        );
      },
    );

    it('keeps naming each removal while the call has another filter to fall back on', async () => {
      mockQuery.mockResolvedValue([]);

      const result = await runToolContract(eurlex_search_documents, {
        author_institution: 'Supremo Tribunal de Justiça',
        in_force: false,
      });

      expect((result.structuredContent as { notice: string }).notice).toMatch(
        /\)\. Broaden the search by removing author_institution or in_force\.$/,
      );
    });

    it.each(['-', '()', '!!!', '/_-'])(
      'rejects the keyword %j, which holds no letters or digits, as invalid_keyword on both surfaces',
      async (keyword) => {
        const result = await runToolContract(eurlex_search_documents, {
          keyword,
          document_type: 'REG',
          date_from: '2024-01-01',
        });

        // The other filters are not silently answered with an empty page.
        expect(result.isError).toBe(true);
        const structured = result.structuredContent as {
          error?: { code?: number; data?: { reason?: string; recovery?: { hint?: string } } };
        };
        expect(structured.error?.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(structured.error?.data?.reason).toBe('invalid_keyword');
        const hint = structured.error?.data?.recovery?.hint as string;
        expect(hint).toContain('omit keyword');
        expect(contentText(result)).toContain(hint);
        expect(mockQuery).not.toHaveBeenCalled();
      },
    );

    it('bounds the keyword and author echoed in the notice of an empty first page', async () => {
      mockQuery.mockResolvedValue([]);
      const keyword = `zz${'q'.repeat(4998)}`;
      const author = `yy${'x'.repeat(4998)}`;

      const result = await runToolContract(eurlex_search_documents, {
        keyword,
        author_institution: author,
      });

      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      expect(notice).toContain(`keyword=${keyword.slice(0, 100)}…`);
      expect(notice).toContain(`author_institution=${author.slice(0, 100)}…`);
      expect(notice).not.toContain(keyword.slice(0, 101));
      expect(notice.length).toBeLessThan(600);
      expect(contentText(result)).toContain(`> ${notice}`);
      // query_echo still carries the whole value; only the prose is bounded.
      expect(result.structuredContent).toMatchObject({
        query_echo: { keyword, author_institution: author },
      });
    });

    it('bounds the keyword quoted in the invalid_keyword message', async () => {
      const result = await runToolContract(eurlex_search_documents, { keyword: '-'.repeat(5000) });

      expect(result.isError).toBe(true);
      const text = contentText(result);
      expect(text).toContain(`${'-'.repeat(100)}…`);
      expect(text).not.toContain('-'.repeat(101));
    });

    it('names the next offset in the notice of a page with more rows', async () => {
      mockQuery.mockResolvedValue([
        makeDocBinding('32016R0679'),
        makeDocBinding('32022R0868'),
        makeDocBinding('32024R0001'),
      ]);

      const result = await runToolContract(eurlex_search_documents, {
        keyword: 'data',
        offset: 4,
        limit: 2,
      });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({ has_more: true, next_offset: 6, truncated: true });
      expect(structured.notice).toContain('offset=6');
      expect(contentText(result)).toContain(`> ${structured.notice as string}`);
    });

    it('carries no notice on an exactly full final page', async () => {
      mockQuery.mockImplementation(
        async (q: string) =>
          noBases(q) ?? [makeDocBinding('32016R0679'), makeDocBinding('32022R0868')],
      );

      const result = await runToolContract(eurlex_search_documents, { keyword: 'data', limit: 2 });

      expect(result.structuredContent).toMatchObject({ total: 2, has_more: false });
      expect(result.structuredContent).not.toHaveProperty('notice');
      expect(contentText(result)).not.toMatch(/^> /m);
    });

    // --- #176: CELLAR indexes no CJEU or General Court ruling by EuroVoc concept ---

    describe('EuroVoc search for case law (#176)', () => {
      const CONCEPT = 'http://eurovoc.europa.eu/5595';
      const CASE_LAW_GUIDANCE =
        'CELLAR indexes no judgment, order, or Advocate General opinion of the Court of Justice or General Court by EuroVoc concept; only EFTA Court judgments carry one. Search case law by subject with eurlex_get_cases subject (e.g. "personal data"), or omit document_type and pass keyword "Case" to list the Judicial Information Notices that announce cases under this concept, each naming the case number eurlex_get_cases takes.';

      it.each(['JUDG', 'OPIN_AG'])(
        'points an empty first page of %s under a concept to eurlex_get_cases subject on both surfaces',
        async (documentType) => {
          mockQuery.mockImplementation(answerNothing);

          const result = await runToolContract(eurlex_search_documents, {
            eurovoc_concept: CONCEPT,
            document_type: documentType,
          });

          // The call still succeeds with an empty page; only the guidance changes.
          expect(result.isError).toBeFalsy();
          const structured = result.structuredContent as Record<string, unknown>;
          expect(structured).toMatchObject({
            documents: [],
            total: 0,
            offset: 0,
            has_more: false,
            query_echo: { document_type: documentType, eurovoc_concept: CONCEPT },
          });
          const notice = structured.notice as string;
          expect(notice).toBe(
            `No documents matched the search criteria (document_type=${documentType}, include_consolidated=false, include_corrigenda=false, include_narrower=false, eurovoc_concept=${CONCEPT}). ${CASE_LAW_GUIDANCE}`,
          );
          expect(notice).not.toContain('Broaden the search');

          // content[] carries the same notice: a CommonMark parse reads it back as written.
          expect(readCommonMark(contentText(result))).toBe(
            [
              '⟨heading_open⟩',
              'EU Documents (0 results, offset 0)',
              '⟨heading_close⟩',
              '⟨strong⟩Has more:⟨/strong⟩ false',
              `⟨em⟩Filters: document_type="${documentType}", include_consolidated=false, include_corrigenda=false, include_narrower=false, eurovoc_concept="${CONCEPT}"⟨/em⟩`,
              '⟨blockquote_open⟩',
              notice,
              '⟨blockquote_close⟩',
            ].join('\n\n'),
          );
        },
      );

      it('keeps the truncation guidance when a concept does tag judgments (EFTA Court)', async () => {
        mockQuery.mockImplementation(async (q: string) =>
          q.includes('GROUP BY ?celexNumber')
            ? [
                makeDocBinding('E2009J0003', { types: `${RESOURCE_TYPE_BASE}JUDG` }),
                makeDocBinding('E2008J0006', { types: `${RESOURCE_TYPE_BASE}JUDG` }),
                makeDocBinding('E2008J0002', { types: `${RESOURCE_TYPE_BASE}JUDG` }),
              ]
            : (noBases(q) ?? answerNothing(q)),
        );

        const result = await runToolContract(eurlex_search_documents, {
          eurovoc_concept: 'http://eurovoc.europa.eu/6101',
          document_type: 'JUDG',
          limit: 2,
        });

        const structured = result.structuredContent as Record<string, unknown>;
        expect(structured).toMatchObject({ total: 2, has_more: true, next_offset: 2 });
        expect(structured.notice).toBe(
          'More documents match beyond this page; call again with offset=2.',
        );
        expect(contentText(result)).not.toContain('EuroVoc concept');
      });

      it('gives only paging guidance past the end of a EuroVoc search for case law', async () => {
        mockQuery.mockResolvedValue([]);

        const result = await runToolContract(eurlex_search_documents, {
          eurovoc_concept: CONCEPT,
          document_type: 'JUDG',
          offset: 20,
        });

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({ documents: [], offset: 20 });
        expect(result.structuredContent).toHaveProperty(
          'notice',
          'No rows at offset 20. The results may end before this page or nothing may match. Retry with offset 0.',
        );
        expect(contentText(result)).toContain(
          'No rows at offset 20. The results may end before this page or nothing may match. Retry with offset 0.',
        );
      });

      // The generic steps name the filters each call set, a lone one by another value (#186).
      it.each([
        [
          'JUDG without a concept',
          { document_type: 'JUDG', date_from: '2026-11-02' },
          'expanding the date range or removing document_type',
        ],
        [
          'OPIN_AG without a concept',
          { document_type: 'OPIN_AG', keyword: 'zzqx' },
          // The unaccented keyword earns the accent sentence after the steps (#240).
          'trying a shorter keyword or removing document_type. An unaccented keyword misses names spelled with accents: retry with the accented spelling if there is one (Société, not Societe)',
        ],
        [
          'JUDG with a blank concept',
          { document_type: 'JUDG', eurovoc_concept: '' },
          'trying a different document_type',
        ],
        [
          'a concept with REG',
          { document_type: 'REG', eurovoc_concept: CONCEPT },
          'removing document_type or eurovoc_concept',
        ],
        [
          'a concept with no document_type',
          { eurovoc_concept: CONCEPT },
          'trying a different eurovoc_concept',
        ],
      ])('keeps the generic broadening notice for %s', async (_label, args, steps) => {
        mockQuery.mockImplementation(answerNothing);

        const result = await runToolContract(eurlex_search_documents, args);

        const notice = (result.structuredContent as { notice?: string }).notice ?? '';
        expect(notice).toMatch(/^No documents matched the search criteria \(.+\)\. /);
        expect(notice.endsWith(`). Broaden the search by ${steps}.`)).toBe(true);
        expect(notice).not.toContain('eurlex_get_cases');
      });

      it('names the case-law route in the eurovoc_concept and document_type descriptions, and empty results in notice', () => {
        const { document_type, eurovoc_concept } = eurlex_search_documents.input.shape;
        expect(eurovoc_concept.description).toContain('only EFTA Court judgments carry one');
        expect(eurovoc_concept.description).toContain('eurlex_get_cases subject');
        expect(document_type.description).toContain('eurlex_get_cases');
        expect(eurlex_search_documents.enrichment?.notice?.description).toContain('empty results');
      });
    });
  });

  // --- #105: behavior the page-first form and the keyword arm selection keep ---

  describe('characterization kept through #105', () => {
    /** Answer the grouped search with `rows`, and every other query (the exact-CELEX lookup, work resolution) with nothing. */
    function answerSearch(rows: Record<string, { type: string; value: string }>[]): void {
      mockQuery.mockImplementation(async (q: string) =>
        q.includes('GROUP BY ?celexNumber') ? rows : [],
      );
    }

    it('keeps the flat form, paged at the outer level, for a search with no date bound', async () => {
      answerSearch([makeDocBinding('32016R0679', { date: '2016-04-27' })]);

      await eurlex_search_documents.handler(
        eurlex_search_documents.input.parse({ document_type: 'REG', offset: 20 }),
        createMockContext({ errors: eurlex_search_documents.errors }),
      );

      const [sparql] = searchQueries();
      expect(sparql).not.toContain('?pageDate');
      expect(sparql).toContain('(SAMPLE(?date) AS ?docDate)');
      expect(pageSelect(sparql ?? '')).toMatch(
        /ORDER BY DESC\(\?docDate\) \?celexNumber LIMIT 21 OFFSET 20$/,
      );
    });

    it('matches a partial CELEX keyword through the CELEX full-text index alongside the title', async () => {
      answerSearch([makeDocBinding('02016R0679-20160504'), makeDocBinding('32016R0679')]);

      const result = await eurlex_search_documents.handler(
        eurlex_search_documents.input.parse({ keyword: '2016R0679' }),
        createMockContext({ errors: eurlex_search_documents.errors }),
      );

      const [sparql] = searchQueries();
      expect(sparql).toContain(`?kwTitle bif:contains "'2016R0679'"`);
      expect(sparql).toContain('?work cdm:resource_legal_id_celex ?kwCelex .');
      expect(sparql).toContain(`'E2016R0679*'" .`);
      expect(sparql).toContain('FILTER(CONTAINS(STR(?kwCelex), "2016R0679"))');
      expect(result.documents.map((d) => d.celex_number)).toEqual([
        '02016R0679-20160504',
        '32016R0679',
      ]);
    });
  });

  // --- #105: date-bounded searches page first; the CELEX arm follows the keyword ---

  describe('page-first date-bounded search (#105)', () => {
    const PAGE_SUBQUERY = '{\n    SELECT ?celexNumber (SAMPLE(?date) AS ?pageDate) WHERE {';

    /**
     * The outer query of every page-first search, with each line's trailing blanks cut
     * and the subquery cut out: the page's CELEX joined to all their works, and the
     * type and title columns a row reads when the resolution follow-up misses its CELEX
     * (#204). It holds no match pattern, so no input changes it.
     */
    const OUTER_QUERY = `
SELECT
  (SAMPLE(?celexNumber) AS ?celex)
  (MAX(?titledWork) AS ?titledWork)
  (SAMPLE(?work) AS ?work)
  (GROUP_CONCAT(DISTINCT STR(?type); SEPARATOR=" ") AS ?types)
  (SAMPLE(?pageDate) AS ?docDate)
  (MAX(?title) AS ?docTitle) WHERE {

  ?work cdm:resource_legal_id_celex ?celexNumber .
  OPTIONAL { ?work cdm:work_has_resource-type ?type . }
  OPTIONAL {
    ?expr cdm:expression_belongs_to_work ?work .
    ?expr cdm:expression_uses_language <http://publications.europa.eu/resource/authority/language/ENG> .
    ?expr cdm:expression_title ?title .
    BIND(?work AS ?titledWork)
  }
} GROUP BY ?celexNumber ORDER BY DESC(?docDate) STR(?celexNumber)`;

    it('keeps the historical sentinel behind long tied CELEX numbers after regrouping', async () => {
      const { bodies, result } = await cellarOnTheWire(
        mockQuery,
        () =>
          runToolContract(eurlex_search_documents, {
            date_from: '2026-11-27',
            date_to: '2026-11-27',
            keyword: 'industrial emissions',
            include_consolidated: true,
            include_corrigenda: true,
            limit: 2,
          }),
        {
          rows: [
            makeDocBinding('72024L1785MLT_202609124', { date: '2026-11-27' }),
            makeDocBinding('72024L1785MLT_202609125', { date: '2026-11-27' }),
            makeDocBinding('72024L1785MLT_202609127', { date: '2026-11-27' }),
          ],
        },
      );
      expect(bodies[0]).toContain('ORDER BY DESC(?pageDate) ?celexNumber LIMIT 3 OFFSET 0');
      expect(bodies[0]).toContain('ORDER BY DESC(?docDate) STR(?celexNumber)');
      expect(result.structuredContent).toMatchObject({
        documents: [
          { celex_number: '72024L1785MLT_202609124' },
          { celex_number: '72024L1785MLT_202609125' },
        ],
        next_offset: 2,
      });
      const text = readCommonMark(contentText(result));
      expect(text).toContain('72024L1785MLT_202609125');
      expect(text).not.toContain('72024L1785MLT_202609127');
    });

    it('still sends the historical request that occupied exactly 8192 bytes', async () => {
      const keyword = 'z'.repeat(6614);
      const { bodies, result } = await cellarOnTheWire(
        mockQuery,
        () => runToolContract(eurlex_search_documents, { keyword, date_to: '2024-01-01' }),
        { rows: [] },
      );
      expect(result.isError).toBeFalsy();
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toContain(keyword);
      expect(Buffer.byteLength(bodies[0] ?? '')).toBeLessThanOrEqual(8192);
    });

    /** `text` with each line's trailing blanks cut. */
    function lineTrimmed(text: string): string {
      return text.replace(/[ \t]+$/gm, '');
    }

    /** The author_institution pattern, as the flat query and the page subquery carry it. */
    const AUTHOR_PATTERN = (phrase: string) => `?work cdm:work_created_by_agent ?agent .
  {
    ?agent skos:prefLabel ?agentLabel .
    ?agentLabel bif:contains "'${phrase}'" .
    FILTER(LANG(?agentLabel) = "en")
  } UNION {
    ?agent cdm:court_national_name ?courtName .
    ?courtName bif:contains "'${phrase}'" .
  }`;

    /** The keyword's English-title arm, as the flat query and the page subquery carry it. */
    const TITLE_KEYWORD_PATTERN = (phrase: string) => `{
    ?kwExpr cdm:expression_title ?kwTitle .
    ?kwTitle bif:contains "'${phrase}'" .
    ?kwExpr cdm:expression_uses_language <http://publications.europa.eu/resource/authority/language/ENG> .
    ?kwExpr cdm:expression_belongs_to_work ?work .
  }`;

    /** Split a page-first query into its page subquery and the outer query around it. */
    function splitPageFirst(sparql: string): { inner: string; outer: string } {
      sparql = pageSelect(sparql);
      const start = sparql.indexOf(PAGE_SUBQUERY);
      if (start === -1) throw new Error('No page subquery in the generated query');
      const close = /LIMIT \d+ OFFSET \d+\n {2}\}/.exec(sparql.slice(start));
      if (!close) throw new Error('Unterminated page subquery');
      const end = start + close.index + close[0].length;
      return { inner: sparql.slice(start, end), outer: sparql.slice(0, start) + sparql.slice(end) };
    }

    async function searchQuery(input: Record<string, unknown>): Promise<string> {
      mockQuery.mockImplementation(async (q: string) =>
        isAuthorLookup(q)
          ? manyCreators
          : q.includes('GROUP BY ?celexNumber')
            ? [makeDocBinding('32024R0001', { date: '2024-03-15' })]
            : [],
      );
      await eurlex_search_documents.handler(
        eurlex_search_documents.input.parse(input),
        createMockContext({ errors: eurlex_search_documents.errors }),
      );
      const [sparql] = searchQueries();
      if (!sparql) throw new Error('No search query was sent');
      return sparql;
    }

    it.each([
      ['both bounds', { date_from: '2024-03-01', date_to: '2024-03-31' }],
      ['a single day', { date_from: '1988-12-09', date_to: '1988-12-09' }],
      ['date_from alone', { date_from: '2024-03-01' }],
      ['date_to alone', { date_to: '2019-06-30' }],
    ])('pages in a subquery and aggregates the page alone, with %s', async (_label, dates) => {
      const sparql = await searchQuery({ ...dates, offset: 20 });
      const { inner, outer } = splitPageFirst(sparql);

      expect(inner).toMatch(
        /\} GROUP BY \?celexNumber ORDER BY DESC\(\?pageDate\) \?celexNumber LIMIT 21 OFFSET 20\n {2}\}$/,
      );
      expect(outer).toMatch(
        /\} GROUP BY \?celexNumber ORDER BY DESC\(\?docDate\) STR\(\?celexNumber\)$/,
      );
      expect(outer).not.toMatch(/\bLIMIT\b|\bOFFSET\b/);
      expect(outer).toContain('(SAMPLE(?pageDate) AS ?docDate)');
      expect(sparql).not.toMatch(/MAX\(\?(?:date|pageDate)\)/);
    });

    // #159: CELLAR drops full-text matches under an open-below date range, so a
    // date_to-only search gains a lower bound below every stored date.
    const FLOOR = 'FILTER(?date >= "1000-01-01"^^xsd:date)';

    it('bounds a date_to-only search below in the page subquery, ahead of date_to (#159)', async () => {
      mockQuery.mockImplementation(async (q: string) =>
        isAuthorLookup(q)
          ? resolvedCreator
          : q.includes('GROUP BY ?celexNumber')
            ? [makeDocBinding('31997L0066', { date: '1997-12-15' })]
            : [],
      );
      const result = await runToolContract(eurlex_search_documents, {
        keyword: 'privacy',
        author_institution: 'Council',
        date_to: '2005-12-31',
      });
      const { inner, outer } = splitPageFirst(searchQueries()[0] ?? '');

      expect(inner.match(/FILTER\(\?date >= /g)).toHaveLength(1);
      expect(inner).toContain(FLOOR);
      expect(inner.indexOf(FLOOR)).toBeLessThan(
        inner.indexOf('FILTER(?date <= "2005-12-31"^^xsd:date)'),
      );
      // The outer query reads the page's dates from the subquery and filters nothing.
      expect(lineTrimmed(outer)).toBe(OUTER_QUERY);
      // The floor is the server's, not the caller's: query_echo reports date_to alone.
      const { query_echo } = eurlex_search_documents.output.parse(result.structuredContent);
      expect(query_echo).not.toHaveProperty('date_from');
      expect(query_echo.date_to).toBe('2005-12-31');
    });

    it.each([
      ['date_from alone', { date_from: '2015-01-01' }],
      ['a closed range', { date_from: '2004-01-01', date_to: '2005-12-31' }],
    ])('adds no floor with %s (#159)', async (_label, dates) => {
      const sparql = await searchQuery({ keyword: 'privacy', ...dates });

      expect(sparql).not.toContain('1000-01-01');
      expect(sparql).toContain(`FILTER(?date >= "${dates.date_from}"^^xsd:date)`);
    });

    it('gathers types and titles in the outer query only', async () => {
      const { inner, outer } = splitPageFirst(
        await searchQuery({ date_from: '2024-03-01', date_to: '2024-03-31' }),
      );

      for (const optional of [
        'OPTIONAL { ?work cdm:work_has_resource-type ?type . }',
        '?expr cdm:expression_title ?title .',
      ]) {
        expect(inner).not.toContain(optional);
        expect(outer).toContain(optional);
      }
      for (const aggregate of [
        '(MAX(?titledWork) AS ?titledWork)',
        '(SAMPLE(?work) AS ?work)',
        '(GROUP_CONCAT(DISTINCT STR(?type); SEPARATOR=" ") AS ?types)',
        '(MAX(?title) AS ?docTitle)',
      ]) {
        expect(outer).toContain(aggregate);
      }
    });

    /**
     * A dated search's rows come from the page subquery and the resolution follow-up
     * (#204), so every filter sits in the subquery alone: the outer query holds none of
     * them and no FILTER EXISTS, and the page stays equal to the flat form's (#105).
     */
    it('matches every filter in the page subquery and none in the outer query', async () => {
      const { inner, outer } = splitPageFirst(
        await searchQuery({
          keyword: 'privacy',
          document_type: 'REG',
          include_consolidated: true,
          eurovoc_concept: 'http://eurovoc.europa.eu/2828',
          author_institution: 'Council',
          in_force: true,
          date_from: '2024-01-01',
          date_to: '2024-12-31',
        }),
      );

      expect(inner).toContain(`VALUES ?selectedType { <${RESOURCE_TYPE_BASE}REG>`);
      expect(inner).toContain(`?work cdm:work_has_resource-type <${RESOURCE_TYPE_BASE}CONS_TEXT>`);
      expect(inner).toContain(
        '?work cdm:work_is_about_concept_eurovoc <http://eurovoc.europa.eu/2828> .',
      );
      expect(inner).toContain(
        `      ${AUTHOR_PATTERN('Council')}\n      ${TITLE_KEYWORD_PATTERN('privacy')}`,
      );
      expect(inner).toContain('OPTIONAL { ?work cdm:resource_legal_in-force ?inForce . }');
      expect(inner).toContain('FILTER(?inForce = true)');
      expect(inner).toContain('FILTER(?date >= "2024-01-01"^^xsd:date)');
      expect(inner).toContain('FILTER(?date <= "2024-12-31"^^xsd:date)');
      expect(inner).toContain(
        `FILTER NOT EXISTS { ?work cdm:work_has_resource-type <${RESOURCE_TYPE_BASE}CORRIGENDUM> . }`,
      );
      expect(inner).not.toContain('FILTER EXISTS');
      expect(lineTrimmed(outer)).toBe(OUTER_QUERY);
    });

    it.each([
      ['author_institution alone', { author_institution: 'Council' }, AUTHOR_PATTERN('Council')],
      ['keyword alone', { keyword: 'privacy' }, TITLE_KEYWORD_PATTERN('privacy')],
    ])('matches %s in the page subquery alone (#144)', async (_label, filter, pattern) => {
      const { inner, outer } = splitPageFirst(
        await searchQuery({ ...filter, date_from: '2015-01-01' }),
      );

      expect(inner).toContain(`      ${pattern}\n`);
      expect(inner).not.toContain('FILTER EXISTS');
      expect(lineTrimmed(outer)).toBe(OUTER_QUERY);
    });

    it('matches author and title keyword in the page subquery alone at offset 20 with document_type (#144)', async () => {
      const sparql = await searchQuery({
        keyword: 'data protection',
        author_institution: 'European Parliament',
        document_type: 'REG',
        date_from: '2015-01-01',
        date_to: '2020-12-31',
        offset: 20,
      });
      const { inner, outer } = splitPageFirst(sparql);

      expect(inner).toContain('LIMIT 21 OFFSET 20');
      expect(inner).toContain(
        `      ${AUTHOR_PATTERN('European Parliament')}\n      ${TITLE_KEYWORD_PATTERN('data protection')}`,
      );
      expect(lineTrimmed(outer)).toBe(OUTER_QUERY);
    });

    it('matches author and a whole-CELEX keyword in the page subquery alone (#144)', async () => {
      mockQuery.mockImplementation(async (q: string) => {
        if (isAuthorLookup(q)) return manyCreators;
        if (q.includes('GROUP BY ?celexNumber')) return [makeDocBinding('32016R0679')];
        return q.includes('VALUES ?kwCelex {')
          ? [{ kwCelex: { type: 'literal', value: '32016R0679' } }]
          : [];
      });
      await eurlex_search_documents.handler(
        eurlex_search_documents.input.parse({
          keyword: '32016R0679',
          author_institution: 'European Parliament',
          include_corrigenda: true,
          date_from: '2015-01-01',
        }),
        createMockContext({ errors: eurlex_search_documents.errors }),
      );
      const { inner, outer } = splitPageFirst(searchQueries()[0] ?? '');

      expect(inner).toContain(
        `      ${AUTHOR_PATTERN('European Parliament')}\n      ${TITLE_KEYWORD_PATTERN('32016R0679')} UNION {`,
      );
      expect(inner).toContain('?work cdm:resource_legal_id_celex ?kwCelex .');
      expect(lineTrimmed(outer)).toBe(OUTER_QUERY);
    });

    it('matches a whole-CELEX keyword in the page subquery alone', async () => {
      mockQuery.mockImplementation(async (q: string) => {
        if (q.includes('GROUP BY ?celexNumber')) return [makeDocBinding('32016R0679')];
        return q.includes('VALUES ?kwCelex {')
          ? [{ kwCelex: { type: 'literal', value: '32016R0679' } }]
          : [];
      });
      await eurlex_search_documents.handler(
        eurlex_search_documents.input.parse({ keyword: '32016R0679', date_from: '2016-01-01' }),
        createMockContext({ errors: eurlex_search_documents.errors }),
      );
      const { inner, outer } = splitPageFirst(searchQueries()[0] ?? '');

      expect(inner).toContain('?work cdm:resource_legal_id_celex ?kwCelex .');
      expect(inner).toContain('?work cdm:resource_legal_corrects_resource_legal ?kwBase .');
      expect(lineTrimmed(outer)).toBe(OUTER_QUERY);
    });

    it('matches a partial-CELEX keyword in the page subquery alone (#123)', async () => {
      const { inner, outer } = splitPageFirst(
        await searchQuery({ keyword: '2016R0679', date_from: '2016-01-01' }),
      );

      expect(inner).toContain(`?kwCelex bif:contains "'02016R0679*' OR '12016R0679*'`);
      expect(inner).toContain('FILTER(CONTAINS(STR(?kwCelex), "2016R0679"))');
      expect(inner).not.toContain('CONTAINS(LCASE(STR(?kwCelex))');
      expect(lineTrimmed(outer)).toBe(OUTER_QUERY);
    });

    it('proves continuation from the page subquery’s extra row, on both surfaces', async () => {
      mockQuery.mockImplementation(async (q: string) =>
        q.includes('GROUP BY ?celexNumber')
          ? [
              makeDocBinding('32024R0200', { date: '2024-03-20' }),
              makeDocBinding('32024R0100', { date: '2024-03-10' }),
              makeDocBinding('32024R0050', { date: '2024-03-05' }),
            ]
          : [],
      );

      const result = await runToolContract(eurlex_search_documents, {
        date_from: '2024-03-01',
        date_to: '2024-03-31',
        limit: 2,
        offset: 4,
      });

      expect(splitPageFirst(searchQueries()[0] ?? '').inner).toContain('LIMIT 3 OFFSET 4');
      const structured = eurlex_search_documents.output.parse(result.structuredContent);
      expect(structured.documents.map((d) => [d.celex_number, d.date])).toEqual([
        ['32024R0200', '2024-03-20'],
        ['32024R0100', '2024-03-10'],
      ]);
      expect(structured).toMatchObject({ total: 2, offset: 4, has_more: true, next_offset: 6 });
      const text = contentText(result);
      expect(text).toContain('**Has more:** true');
      expect(text).toContain('**Next offset:** 6');
      expect(text).not.toContain('32024R0050');
    });

    it('clamps the page subquery to the service ceiling', async () => {
      mockMaxResults = 2;
      const { inner, outer } = splitPageFirst(
        await searchQuery({ date_from: '2024-03-01', limit: 100 }),
      );

      expect(inner).toContain('LIMIT 3 OFFSET 0');
      expect(outer).not.toMatch(/\bLIMIT\b/);
    });

    /** Every year from `first` through `last`. */
    const yearSpan = (first: number, last: number) =>
      Array.from({ length: last - first + 1 }, (_, i) => first + i);

    /**
     * CELLAR's CELEX holding `C0001`, in the shape it answered the fragment lookups with
     * (2026-11-17): 115 of the fragment's 1,540 completions start a word of one (#208),
     * 50 `6…CC`, 32 `5…PC`, 13 `5…DC`, 11 `5…SC`, 6 `5…JC`, 2 `E…C`, and 1 `6…TC`. Each
     * CELEX here is the completion itself.
     */
    const C0001_HOLDERS = [
      ...yearSpan(1974, 2023).map((year) => `6${year}CC0001`),
      ...yearSpan(1965, 1996).map((year) => `5${year}PC0001`),
      ...yearSpan(1984, 1996).map((year) => `5${year}DC0001`),
      ...yearSpan(2015, 2025).map((year) => `5${year}SC0001`),
      ...yearSpan(2015, 2020).map((year) => `5${year}JC0001`),
      'E1994C0001',
      'E1995C0001',
      '62020TC0001',
    ];

    it('carries a narrowed partial-CELEX arm once, within CELLAR’s request limit (#208)', async () => {
      mockQuery.mockImplementation(async (q: string) => {
        if (q.includes('GROUP BY ?celexNumber')) {
          return [makeDocBinding('62019CC0001', { date: '2020-01-01' })];
        }
        // A fragment lookup answers the text before C0001 in each CELEX holding it.
        const headLookup = 'SELECT DISTINCT (STRBEFORE(STR(?kwCelex), "C0001") AS ?kwHead)';
        if (!q.includes(headLookup)) return [];
        const terms = [...q.matchAll(/'(\w+)\*'/g)].map(([, term]) => term);
        return C0001_HOLDERS.filter((celex) => terms.includes(celex)).map((celex) => ({
          kwHead: { type: 'literal', value: celex.slice(0, -'C0001'.length) },
        }));
      });

      const result = await runToolContract(eurlex_search_documents, {
        keyword: 'C0001',
        date_from: '2015-01-01',
      });

      expect(result.isError).toBeFalsy();
      const page = searchQueries()[0] ?? '';
      expect(C0001_HOLDERS).toHaveLength(115);
      expect([...page.matchAll(/'(\w+)\*'/g)].map(([, term]) => term).sort()).toEqual(
        [...C0001_HOLDERS].sort(),
      );
      expect(sparqlRequestBytes(page)).toBeLessThanOrEqual(CELLAR_REQUEST_LIMIT_BYTES);
    });

    it('carries a 500-character title keyword once on a consolidated PROP search with dates, within CELLAR’s request limit', async () => {
      const keyword = 'privacy and data protection '.repeat(18).slice(0, 500);

      const sparql = await searchQuery({
        document_type: 'PROP',
        include_consolidated: true,
        keyword,
        date_from: '2015-01-01',
        date_to: '2020-12-31',
      });

      expect(keyword).toHaveLength(500);
      expect(sparql.split(keyword)).toHaveLength(2);
      expect(sparqlRequestBytes(sparql)).toBeLessThanOrEqual(CELLAR_REQUEST_LIMIT_BYTES);
    });

    /**
     * Most bytes each family's dated page query may take with include_consolidated,
     * keyword "data protection", and dates 2015-01-01 to 2020-12-31: the size release
     * 0.20.3 sent for it. The resolved-work guard (#204) lengthens the page subquery,
     * and the outer query carries no part of the match, which more than pays for it.
     * TREATY is the exception: its three types, two of them scoped to sector 1 (#205),
     * take 3,965 bytes, 159 more than the 3,806 of 0.20.3.
     */
    const DATED_FAMILY_CEILING_BYTES = {
      REG: 4564,
      DIR: 4166,
      DEC: 4756,
      TREATY: 3965,
      JUDG: 3802,
      OPIN_AG: 3990,
      PROP: 7074,
      REC: 4568,
      COMMUNIC: 4202,
      REPORT: 5208,
      SWD: 5966,
      AGREE: 5152,
    } as const;

    it.each(Object.entries(DATED_FAMILY_CEILING_BYTES))(
      'sends the dated %s search in at most %i bytes',
      async (documentType, ceilingBytes) => {
        const sparql = await searchQuery({
          document_type: documentType,
          include_consolidated: true,
          keyword: 'data protection',
          date_from: '2015-01-01',
          date_to: '2020-12-31',
        });

        expect(sparqlRequestBytes(sparql)).toBeLessThanOrEqual(ceilingBytes);
      },
    );

    /**
     * The typed, undated search's size under raw UTF-8 application/sparql-query (#214):
     * 600-character (4,934 bytes) and 700-character (5,123 bytes) Greek keywords both
     * fit and send, while a 2,500-character keyword exceeds 8,192 bytes and is refused unsent.
     */
    it('sends an undated PROP search with include_consolidated for 600- and 700-character Greek keywords, and refuses 2,500 unsent', async () => {
      /** Ten title words, each Greek letter two bytes in raw UTF-8. */
      const words =
        'προστασία δεδομένων κανονισμός συμβούλιο ευρωπαϊκό κοινοβούλιο οδηγία τροποποίηση ενέργεια αγορά';
      const keywordOf = (length: number) =>
        `${words} `
          .repeat(Math.ceil(length / words.length))
          .slice(0, length)
          .trim();
      const search = (keyword: string) =>
        cellarOnTheWire(
          mockQuery,
          () =>
            runToolContract(eurlex_search_documents, {
              document_type: 'PROP',
              include_consolidated: true,
              keyword,
            }),
          { rows: [] },
        );

      const sent600 = await search(keywordOf(600));

      expect(keywordOf(600)).toHaveLength(600);
      expect(sent600.result.isError).toBeFalsy();
      expect(sent600.bodies.map((body) => Buffer.byteLength(body, 'utf8'))).toEqual([4934]);

      const sent700 = await search(keywordOf(700));

      expect(keywordOf(700)).toHaveLength(700);
      expect(sent700.result.isError).toBeFalsy();
      expect(sent700.bodies.map((body) => Buffer.byteLength(body, 'utf8'))).toEqual([5123]);

      const refused = await search(keywordOf(2500));

      expect(keywordOf(2500)).toHaveLength(2500);
      expect(refused.result.isError).toBe(true);
      const errData = (
        refused.result.structuredContent as {
          error: { data: { reason: string; requestBytes: number; limitBytes: number } };
        }
      ).error.data;
      expect(errData.reason).toBe('request_too_large');
      expect(errData.limitBytes).toBe(8_192);
      expect(errData.requestBytes).toBeGreaterThan(8_192);
      expect(refused.bodies).toEqual([]);
    });

    it('preserves the empty page shape for first and later date searches', async () => {
      mockQuery.mockResolvedValue([]);
      const dates = { date_from: '2024-03-01', date_to: '2024-03-31' };

      const first = await runToolContract(eurlex_search_documents, dates);
      expect(first.structuredContent).toMatchObject({ documents: [], total: 0, has_more: false });
      const notice = (first.structuredContent as { notice?: string }).notice ?? '';
      expect(notice).toContain('date_from=2024-03-01');
      expect(contentText(first)).toContain(`> ${notice}`);
      expect(mockQuery.mock.calls[0]?.[0]).toContain('?pageDate');

      const past = await runToolContract(eurlex_search_documents, { ...dates, offset: 400 });
      expect(past.structuredContent).toMatchObject({ documents: [], total: 0, has_more: false });
      expect(past.structuredContent).toHaveProperty(
        'notice',
        'No rows at offset 400. The results may end before this page or nothing may match. Retry with offset 0.',
      );
      expect(past.structuredContent).not.toHaveProperty('next_offset');
    });
  });

  describe('keyword CELEX arm by keyword shape (#105)', () => {
    /** Exclude the grouped search and follow-ups (resolution, procedures, legal bases). */
    function lookupQueries(): string[] {
      return mockQuery.mock.calls
        .map((c) => c[0] as string)
        .filter(
          (q) =>
            !q.includes('GROUP BY ?celexNumber') &&
            !q.includes('owl#sameAs') &&
            !q.includes('cdm:resource_legal_based_on_resource_legal') &&
            !q.includes('procedure_code_interinstitutional_reference_procedure'),
        );
    }

    /** Answer the family lookup with each CELEX in `carried` it asks about, the search with `rows`. */
    function answer(carried: string[], rows = [makeDocBinding('32016R0679')]): void {
      mockQuery.mockImplementation(async (q: string) => {
        if (q.includes('GROUP BY ?celexNumber')) return rows;
        if (q.includes('owl#sameAs')) return [];
        return carried
          .filter((c) => q.includes(`"${c}"^^xsd:string`))
          .map((c) => ({ kwCelex: { type: 'literal', value: c } }));
      });
    }

    async function run(input: Record<string, unknown>): Promise<string> {
      await eurlex_search_documents.handler(
        eurlex_search_documents.input.parse(input),
        createMockContext({ errors: eurlex_search_documents.errors }),
      );
      const [sparql] = searchQueries();
      if (!sparql) throw new Error('No search query was sent');
      return sparql;
    }

    it.each(['privacy', 'data protection', 'Regulation', 'FRA'])(
      'drops the CELEX arm for the digit-free keyword %j and sends no lookup',
      async (keyword) => {
        answer([]);
        const sparql = await run({ keyword });

        expect(sparql).not.toContain('?kwCelex');
        expect(sparql).not.toContain('CONTAINS(');
        expect(pageSelect(sparql)).not.toContain('UNION');
        expect(sparql).toContain('?kwTitle bif:contains');
        expect(lookupQueries()).toEqual([]);
      },
    );

    it.each(['GDPR 2016/679', '2016.679', 'Regulation (EU) 2016/679'])(
      'drops the CELEX arm for %j, which holds a character no CELEX contains',
      async (keyword) => {
        answer([]);
        const sparql = await run({ keyword });

        expect(sparql).not.toContain('?kwCelex');
        expect(sparql).not.toContain('resource_legal_id_celex "');
        expect(lookupQueries()).toEqual([]);
      },
    );

    it('matches a whole CELEX as the exact typed literal plus the works correcting it', async () => {
      answer(['32016R0679']);
      const sparql = await run({ keyword: '32016R0679' });

      expect(lookupQueries()).toEqual([
        expect.stringContaining('?kwWork cdm:resource_legal_id_celex ?kwCelex .'),
      ]);
      expect(sparql).toContain('VALUES ?kwCelex { "32016R0679"^^xsd:string }');
      expect(sparql).toContain('?work cdm:resource_legal_id_celex ?kwCelex . }');
      expect(sparql).toContain('?kwBase cdm:resource_legal_id_celex "32016R0679"^^xsd:string .');
      expect(sparql).toContain('?work cdm:resource_legal_corrects_resource_legal ?kwBase .');
      expect(sparql).toContain(`?kwTitle bif:contains "'32016R0679'"`);
      expect(sparql).not.toContain('CONTAINS(LCASE(STR(?kwCelex))');
      // Corrigenda stay excluded by default, however they entered the match.
      expect(sparql).toContain(
        `FILTER NOT EXISTS { ?work cdm:work_has_resource-type <${RESOURCE_TYPE_BASE}CORRIGENDUM> . }`,
      );
    });

    it('looks a lowercase whole CELEX up in the uppercase form CELLAR stores', async () => {
      answer(['32016R0679']);
      const sparql = await run({ keyword: '32016r0679', include_corrigenda: true });

      expect(lookupQueries()[0]).toContain('"32016R0679"^^xsd:string');
      expect(sparql).toContain('?work cdm:resource_legal_corrects_resource_legal ?kwBase .');
      expect(sparql).not.toContain('CORRIGENDUM');
    });

    it.each([
      ['02016R0679', `"'02016R0679*'"`],
      ['72014L0056', `"'72014L0056*'"`],
      ['2016R0679', `"'02016R0679*' OR '12016R0679*' OR`],
    ])(
      'takes the partial arm for %j, which no work carries whole (#123)',
      async (keyword, terms) => {
        answer([]);
        const sparql = await run({ keyword });

        expect(lookupQueries()).toHaveLength(1);
        expect(sparql).toContain(`?kwCelex bif:contains ${terms}`);
        expect(sparql).toContain(`FILTER(CONTAINS(STR(?kwCelex), "${keyword}"))`);
        expect(sparql).not.toContain('CONTAINS(LCASE(STR(?kwCelex))');
        expect(sparql).not.toContain('resource_legal_corrects_resource_legal');
      },
    );

    it('completes a type-first fragment with every sector, year, and type code, then keeps the completions a CELEX holding it starts (#123, #208)', async () => {
      mockQuery.mockImplementation(async (q: string) => {
        if (q.includes('GROUP BY ?celexNumber')) return [makeDocBinding('32016R0679')];
        if (q.includes('owl#sameAs')) return [];
        // The text before R0679 in each CELEX holding it, returned by the lookup carrying
        // its completion.
        return ['02016R0679-20160504', '32016R0679']
          .filter((c) => q.includes(`'${c.slice(0, 10)}*'`))
          .map((c) => ({ kwHead: { type: 'literal', value: c.slice(0, 5) } }));
      });
      const sparql = await run({ keyword: 'R0679' });

      const lookups = lookupQueries().join('\n');
      expect(lookups).toContain('SELECT DISTINCT (STRBEFORE(STR(?kwCelex), "R0679") AS ?kwHead)');
      expect(lookups).not.toContain('SELECT DISTINCT ?kwCelex');
      expect(lookups).toContain(`?kwCelex bif:contains "'01951R0679*' OR '01952R0679*'`);
      expect(lookups).toContain(`'32016R0679*'`);
      expect(sparql).toContain(`?kwCelex bif:contains "'02016R0679*' OR '32016R0679*'" .`);
      expect(sparql).toContain('FILTER(CONTAINS(STR(?kwCelex), "R0679"))');
      expect(sparql).not.toContain('CONTAINS(LCASE(STR(?kwCelex))');
    });

    it('matches titles only for a digit keyword that completes to no CELEX start (#123)', async () => {
      answer([]);
      const sparql = await run({ keyword: '0679' });

      expect(lookupQueries()).toEqual([]);
      expect(sparql).not.toContain('?kwCelex');
      expect(pageSelect(sparql)).not.toContain('UNION');
      expect(sparql).toContain(`?kwTitle bif:contains "'0679'"`);
    });

    it('answers a fragment whose digits are no year with the title matches, not an error (#123)', async () => {
      answer([], [makeDocBinding('32016R0679', { title: 'A title naming 9999R0679' })]);
      const result = await runToolContract(eurlex_search_documents, { keyword: '9999R0679' });

      expect(result.isError).toBeFalsy();
      const [sparql] = searchQueries();
      expect(sparql).not.toContain('?kwCelex');
      expect(sparql).toContain(`?kwTitle bif:contains "'9999R0679'"`);
      const structured = eurlex_search_documents.output.parse(result.structuredContent);
      expect(structured.documents.map((d) => d.celex_number)).toEqual(['32016R0679']);
    });

    it('runs the lookup after input validation, so a bad date sends nothing', async () => {
      answer(['32016R0679']);
      await expect(
        eurlex_search_documents.handler(
          eurlex_search_documents.input.parse({ keyword: '32016R0679', date_from: '2026-02-30' }),
          createMockContext({ errors: eurlex_search_documents.errors }),
        ),
      ).rejects.toMatchObject({ data: { reason: 'invalid_date_range' } });
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('propagates a cancelled lookup instead of searching without it', async () => {
      const abort = new DOMException('The operation was aborted.', 'AbortError');
      mockQuery.mockImplementation(async (q: string) => {
        if (q.includes('GROUP BY ?celexNumber')) return [makeDocBinding('32016R0679')];
        throw abort;
      });

      await expect(
        eurlex_search_documents.handler(
          eurlex_search_documents.input.parse({ keyword: '32016R0679' }),
          createMockContext({ errors: eurlex_search_documents.errors }),
        ),
      ).rejects.toBe(abort);
      expect(searchQueries()).toEqual([]);
    });

    it('reaches the numbered, corrigendum, and record siblings of a whole CELEX by exact literals', async () => {
      const family = ['32016R0679', '32016R0679R(01)', '32016R0679R(02)', '32016R0679R(03)'];
      answer(family, [
        makeDocBinding('32016R0679R(03)', {
          date: '2021-05-05',
          types: `${RESOURCE_TYPE_BASE}CORRIGENDUM ${RESOURCE_TYPE_BASE}REG`,
        }),
        makeDocBinding('32016R0679', { date: '2016-04-27', title: 'General Data Protection' }),
      ]);

      const result = await runToolContract(eurlex_search_documents, {
        keyword: '32016R0679',
        include_corrigenda: true,
      });

      // One lookup asks CELLAR which members of the bounded family exist.
      const [lookup] = lookupQueries();
      expect(lookupQueries()).toHaveLength(1);
      for (const member of [
        '32016R0679',
        '32016R0679(01)',
        '32016R0679(20)',
        '32016R0679R(01)',
        '32016R0679R(20)',
        '32016R0679_INF',
        '32016R0679_RES',
        '32016R0679_SUM',
        '32016R0679_EXT',
        '32016R0679(01)_INF',
        '32016R0679(20)_EXT',
      ]) {
        expect(lookup).toContain(`"${member}"^^xsd:string`);
      }
      expect(lookup?.match(/\^\^xsd:string/g)).toHaveLength(125);
      expect(lookup).not.toContain('(21)');
      // The search joins only the members CELLAR carries, and never scans.
      const [sparql] = searchQueries();
      expect(sparql).toContain(
        'VALUES ?kwCelex { "32016R0679"^^xsd:string "32016R0679R(01)"^^xsd:string "32016R0679R(02)"^^xsd:string "32016R0679R(03)"^^xsd:string }',
      );
      expect(sparql).not.toContain('"32016R0679(01)"');
      expect(sparql).not.toContain('CONTAINS(LCASE(STR(?kwCelex))');

      const structured = eurlex_search_documents.output.parse(result.structuredContent);
      expect(structured.documents.map((d) => [d.celex_number, d.is_corrigendum])).toEqual([
        ['32016R0679R(03)', true],
        ['32016R0679', false],
      ]);
      expect(contentText(result)).toContain('### 32016R0679R(03)');
    });

    it('takes the partial arm when CELLAR carries siblings of the keyword but not the keyword itself', async () => {
      answer(['52002XC0903(01)', '52002XC0903(02)']);
      const sparql = await run({ keyword: '52002XC0903' });

      expect(lookupQueries()).toHaveLength(1);
      expect(sparql).toContain(`?kwCelex bif:contains "'52002XC0903*'"`);
      expect(sparql).toContain('FILTER(CONTAINS(STR(?kwCelex), "52002XC0903"))');
      expect(sparql).not.toContain('VALUES ?kwCelex');
    });

    it.each(['C/2025/01697', '32016R0679R(01)', '62020TJ0259_RES', '02016R0679-20160504'])(
      'takes the exact arm for the whole CELEX %j, whose punctuation every CELEX may hold',
      async (keyword) => {
        answer([keyword]);
        const sparql = await run({ keyword });

        expect(lookupQueries()).toHaveLength(1);
        expect(sparql).toContain(`VALUES ?kwCelex { "${keyword}"^^xsd:string }`);
        expect(sparql).not.toContain('CONTAINS(LCASE(STR(?kwCelex))');
      },
    );

    it('states the whole-CELEX sibling and digit-free behavior in the keyword description', () => {
      const description = eurlex_search_documents.input.shape.keyword.description ?? '';
      expect(description).toContain('whole CELEX');
      expect(description).toContain('corrigenda');
      expect(description).toMatch(/\(01\)/);
      expect(description).toMatch(/no digit/i);
      expect(description).toMatch(/no letter or digit/i);
      // #123: a partial CELEX is completed from its start; a mid-number fragment is not.
      expect(description).toContain('partial CELEX');
      expect(description).toMatch(/016R0679[^.]*titles only/);
      // #137: an OJ C year/number fragment is indexed; one with a short number scans.
      expect(description).toMatch(/2024\/01469[^;]*matches every CELEX holding it/);
      expect(description).toMatch(/2017\/111[^;]*tests every CELEX/);
    });
  });

  // --- content[] reads back as structuredContent carries it (add-tool 2.35) ---

  describe('Markdown round-trip of content[]', () => {
    type Page = Parameters<NonNullable<typeof eurlex_search_documents.format>>[0];

    /** The first content[] block format() renders for one result page. */
    function formatPage(documents: Page['documents'], query_echo: Page['query_echo']): string {
      return (
        eurlex_search_documents.format!({
          documents,
          total: documents.length,
          offset: 0,
          has_more: false,
          query_echo,
        })[0] as { text: string }
      ).text;
    }

    it('reads hostile CELLAR titles and echoed filters back exactly', () => {
      const doc = {
        work_uri: 'http://publications.europa.eu/resource/cellar/a_b*c',
        celex_number: '72022L2555ROU_202405184',
        is_consolidated: false,
        is_corrigendum: false,
        resource_type: '<b>Regulation</b> | *x*',
        date: '2016-04-27',
        title:
          'Regulation (EU) 2016/679 on the *protection* of [natural persons](x) `GDPR` ~a~ \\ #',
      };
      const query_echo = {
        keyword: '*data* [x](y) <b>z</b> \\ "q"',
        include_consolidated: false,
        include_corrigenda: false,
        include_narrower: false,
        author_institution: '_European_ Parliament',
      };

      expect(readCommonMark(formatPage([doc], query_echo))).toBe(
        [
          '⟨heading_open⟩',
          'EU Documents (1 results, offset 0)',
          '⟨heading_close⟩',
          '⟨strong⟩Has more:⟨/strong⟩ false',
          `⟨em⟩Filters: keyword=${JSON.stringify(query_echo.keyword)}, include_consolidated=false, include_corrigenda=false, include_narrower=false, author_institution="_European_ Parliament"⟨/em⟩`,
          '⟨heading_open⟩',
          `${doc.celex_number} — ${doc.title}`,
          '⟨heading_close⟩',
          [
            `⟨strong⟩Date:⟨/strong⟩ ${doc.date}`,
            `⟨strong⟩Type:⟨/strong⟩ ${doc.resource_type}`,
            '⟨strong⟩Consolidated:⟨/strong⟩ false',
            '⟨strong⟩Corrigendum:⟨/strong⟩ false',
            `⟨strong⟩Work URI:⟨/strong⟩ ${doc.work_uri}`,
          ].join('\n'),
        ].join('\n\n'),
      );
    });

    it('keeps a multi-line title inside its heading and an underscored CELEX byte for byte', () => {
      const title = 'Directive (EU) 2022/2555\n# NIS 2 #';
      const text = formatPage(
        [
          {
            work_uri: 'http://publications.europa.eu/resource/cellar/w',
            celex_number: '72022L2555ROU_202405184',
            is_consolidated: false,
            is_corrigendum: false,
            title,
          },
        ],
        { include_consolidated: false, include_corrigenda: false, include_narrower: false },
      );

      expect(readCommonMark(text)).toContain(
        `⟨heading_open⟩\n\n72022L2555ROU_202405184 — ${title}\n\n⟨heading_close⟩`,
      );
      expect(text).toContain('### 72022L2555ROU_202405184 — ');
    });

    it('reads the empty-page notice back as structuredContent carries it', async () => {
      mockQuery.mockResolvedValue([]);
      const author = '*European* [Parliament](x) <b>v</b>\n- item';

      const result = await runToolContract(eurlex_search_documents, { author_institution: author });

      const notice = (result.structuredContent as { notice: string }).notice;
      expect(notice).toContain(`author_institution=${author}`);
      expect(readCommonMark(contentText(result))).toBe(
        [
          '⟨heading_open⟩',
          'EU Documents (0 results, offset 0)',
          '⟨heading_close⟩',
          '⟨strong⟩Has more:⟨/strong⟩ false',
          `⟨em⟩Filters: include_consolidated=false, include_corrigenda=false, include_narrower=false, author_institution=${JSON.stringify(author)}⟨/em⟩`,
          '⟨blockquote_open⟩',
          notice,
          '⟨blockquote_close⟩',
        ].join('\n\n'),
      );
    });
  });
});

// --- #194: `query`, the name callers guess for keyword ---

describe('eurlex_search_documents input aliases (#194)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockImplementation(async (q: string) =>
      q.includes('GROUP BY ?celexNumber')
        ? [
            makeDocBinding('32001L0083', {
              types: `${RESOURCE_TYPE_BASE}DIR`,
              date: '2001-11-06',
              title: 'Directive 2001/83/EC on the Community code relating to medicinal products',
            }),
          ]
        : [],
    );
  });

  /** The SPARQL text of every query the handler sent, in order. */
  function sentQueries(): string[] {
    return mockQuery.mock.calls.map((c) => c[0] as string);
  }

  /** Call the tool with arguments as a client sends them, keys the schema omits included. */
  function callTool(args: Record<string, unknown>) {
    return runToolContract(
      eurlex_search_documents,
      args as z.input<typeof eurlex_search_documents.input>,
    );
  }

  it('serves query as keyword: the same queries, page, and content[]', async () => {
    const viaKeyword = await callTool({ keyword: 'medicinal products', document_type: 'DIR' });
    const keywordQueries = sentQueries();
    mockQuery.mockClear();

    const viaQuery = await callTool({ query: 'medicinal products', document_type: 'DIR' });

    expect(viaQuery.isError).toBeFalsy();
    expect(viaQuery.structuredContent).toMatchObject({
      total: 1,
      documents: [{ celex_number: '32001L0083' }],
      query_echo: { keyword: 'medicinal products', document_type: 'DIR' },
    });
    expect(viaQuery.structuredContent).toStrictEqual(viaKeyword.structuredContent);
    expect(viaQuery.content).toStrictEqual(viaKeyword.content);
    expect(sentQueries()).toStrictEqual(keywordQueries);
    expect(keywordQueries.some((q) => q.includes("'medicinal products'"))).toBe(true);
  });

  it('rejects query sent beside keyword with the alias hint, before any CELLAR request', async () => {
    const result = await callTool({ keyword: 'medicinal products', query: 'medicinal products' });

    expect(result.isError).toBe(true);
    expect((result.structuredContent as { error: { code: number } }).error.code).toBe(
      JsonRpcErrorCode.InvalidParams,
    );
    expect(contentText(result)).toContain(
      'query is an alias of keyword; send one of them, not both.',
    );
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

// --- #145: CELLAR's typed failures reach the wire with this tool's own recovery ---

describe('eurlex_search_documents CELLAR failure contract (#145)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it.each(['sparql_error', 'request_too_large'])(
    'keeps a %s retry valid when dropping the concept',
    async (reason) => {
      mockQuery.mockRejectedValue(validationError('CELLAR rejected the query', { reason }));
      const result = await runToolContract(eurlex_search_documents, {
        keyword: 'water',
        eurovoc_concept: 'http://eurovoc.europa.eu/2828',
        include_narrower: true,
      });
      expect(result.isError).toBe(true);
      const guidance = 'If you drop eurovoc_concept, omit include_narrower too.';
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason, recovery: { hint: expect.stringContaining(guidance) } } },
      });
      expect(contentText(result)).toContain(guidance);
    },
  );

  /*
   * The service throws these without a recovery hint (its own test pins that), so
   * the hint on the wire is the one this tool's contract declares. A Virtuoso cost
   * refusal (SP031) of the page query adds the filters the call left unset (#186).
   */
  it.each([
    [
      'sparql_error',
      JsonRpcErrorCode.ValidationError,
      () =>
        validationError(
          'CELLAR SPARQL error: Virtuoso 37000 Error SQ156: Internal Optimized compiler error',
          {
            reason: 'sparql_error',
            retryable: false,
          },
        ),
      '',
    ],
    [
      'sparql_timeout',
      JsonRpcErrorCode.ServiceUnavailable,
      () =>
        serviceUnavailable('CELLAR SPARQL query timed out on Virtuoso', {
          reason: 'sparql_timeout',
          retryable: false,
        }),
      ' Setting document_type or eurovoc_concept also narrows it.',
    ],
  ] as const)(
    'reports %s with its declared code and the tool’s recovery',
    async (reason, code, error, unsetFilters) => {
      mockQuery.mockResolvedValueOnce(resolvedCreator).mockRejectedValue(error());
      const declared = eurlex_search_documents.errors?.find((e) => e.reason === reason);

      const result = await runToolContract(eurlex_search_documents, {
        keyword: 'data protection',
        author_institution: 'European Parliament',
        date_from: '2015-01-01',
      });

      expect(result.isError).toBe(true);
      const structured = result.structuredContent as {
        error?: {
          code?: number;
          data?: { reason?: string; retryable?: boolean; recovery?: { hint?: string } };
        };
      };
      expect(declared?.code).toBe(code);
      expect(structured.error?.code).toBe(code);
      expect(structured.error?.data?.reason).toBe(reason);
      expect(structured.error?.data?.retryable).toBe(false);
      const hint = `${declared?.recovery}${unsetFilters}`;
      expect(structured.error?.data?.recovery?.hint).toBe(hint);
      expect(contentText(result)).toContain(hint);
      // The hint names this tool's levers, never the raw-SPARQL tool's.
      expect(declared?.recovery).not.toMatch(/timeout_hint|cdm: prefix|SPARQL query syntax/);
    },
  );

  // --- #186: a timeout's recovery names only the filters the call left unset ---

  const LISTED_FILTERS = ['document_type', 'eurovoc_concept', 'author_institution'];
  const BUDGET_SPENT = 'CELLAR SPARQL queries for this request ran past the time budget they share';
  const recoveryOf = (reason: string) =>
    eurlex_search_documents.errors?.find((e) => e.reason === reason)?.recovery ?? '<missing>';
  /** Whether `text` names `filter` as a word of its own. */
  const names = (text: string, filter: string) => new RegExp(`\\b${filter}\\b`).test(text);
  const errorOf = (result: { structuredContent?: unknown }) =>
    (
      result.structuredContent as {
        error?: {
          code?: number;
          message?: string;
          data?: { reason?: string; retryable?: boolean; recovery?: { hint?: string } };
        };
      }
    ).error;

  it('names no listed filter in the sparql_timeout contract recovery', () => {
    for (const filter of LISTED_FILTERS) {
      expect(names(recoveryOf('sparql_timeout'), filter), filter).toBe(false);
    }
  });

  it('adds the filters a timed-out page query left unset, keeping the timeout as thrown, on both surfaces', async () => {
    mockQuery.mockRejectedValue(
      serviceUnavailable(BUDGET_SPENT, { reason: 'sparql_timeout', retryable: true }),
    );

    const result = await runToolContract(eurlex_search_documents, {
      document_type: 'REG',
      keyword: 'data protection',
    });

    const error = errorOf(result);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: BUDGET_SPENT,
      data: { reason: 'sparql_timeout', retryable: true },
    });
    const hint = error?.data?.recovery?.hint ?? '';
    expect(hint).toBe(
      `${recoveryOf('sparql_timeout')} Setting eurovoc_concept or author_institution also narrows it.`,
    );
    expect(names(hint, 'document_type')).toBe(false);
    expect(contentText(result)).toContain(hint);
    // The page query is the one that ran out of time.
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(searchQueries()).toHaveLength(1);
  });

  it('gives a timed-out page query of a call that set every listed filter the contract recovery alone', async () => {
    mockQuery.mockImplementation(async (q: string) => {
      if (isAuthorLookup(q)) return resolvedCreator;
      throw serviceUnavailable('CELLAR SPARQL query timed out on Virtuoso', {
        reason: 'sparql_timeout',
        retryable: false,
      });
    });

    const result = await runToolContract(eurlex_search_documents, {
      document_type: 'REG',
      eurovoc_concept: 'http://eurovoc.europa.eu/2828',
      author_institution: 'Council',
    });

    expect(searchQueries()).toHaveLength(1);
    expect(errorOf(result)?.data).toMatchObject({
      reason: 'sparql_timeout',
      retryable: false,
      recovery: { hint: recoveryOf('sparql_timeout') },
    });
    expect(contentText(result)).toContain(recoveryOf('sparql_timeout'));
  });

  it('keeps the contract recovery alone for a timeout at the exact-CELEX keyword lookup, before the page query', async () => {
    mockQuery.mockRejectedValue(
      serviceUnavailable(BUDGET_SPENT, { reason: 'sparql_timeout', retryable: true }),
    );

    const result = await runToolContract(eurlex_search_documents, { keyword: '32016R0679' });

    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(mockQuery.mock.calls[0]?.[0]).toContain('VALUES ?kwCelex');
    expect(searchQueries()).toEqual([]);
    expect(errorOf(result)?.data?.recovery?.hint).toBe(recoveryOf('sparql_timeout'));
  });

  /**
   * A two-character type-letter keyword's lookups can run out the budget (`R0`, live,
   * 2026-11-17), and a date range or another filter sends the same lookups again.
   */
  it('tells a type-letter keyword whose lookups timed out to give more of its number', async () => {
    mockQuery.mockRejectedValue(
      serviceUnavailable(BUDGET_SPENT, { reason: 'sparql_timeout', retryable: true }),
    );

    const result = await runToolContract(eurlex_search_documents, { keyword: 'R0' });

    // Its head lookups are what timed out: no page query was built.
    const sent = mockQuery.mock.calls.map((c) => c[0] as string);
    expect(sent).not.toEqual([]);
    for (const query of sent) {
      expect(query).toContain('SELECT DISTINCT (STRBEFORE(STR(?kwCelex), "R0") AS ?kwHead)');
    }
    expect(searchQueries()).toEqual([]);
    const hint = errorOf(result)?.data?.recovery?.hint ?? '';
    expect(hint).toContain('needs more of its number (R0679, not R0)');
    expect(contentText(result)).toContain(hint);
  });
});

// --- #154: pages stop at CELLAR's 10,000-row sort window ---

describe('eurlex_search_documents CELLAR sort window (#154)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockMaxResults = 100;
  });

  /** The date of the document at sorted position `i`: one per day, newest first. */
  const dateAt = (i: number) =>
    new Date(Date.UTC(2026, 0, 1) - i * 86_400_000).toISOString().slice(0, 10);

  /**
   * CELLAR over `total` documents in the search's order: refuses a page past row
   * 10,000 with SR353, and answers the page's work resolution with no rows.
   */
  function windowedDocuments(total: number) {
    return async (q: string) => {
      assertInSortWindow(q);
      const [clause] = pagingClauses(q);
      if (!clause) return noBases(q) ?? [];
      const { start, end } = pageSpan(clause, total);
      return Array.from({ length: end - start }, (_, i) =>
        makeDocBinding(`3${String(start + i).padStart(9, '0')}`, { date: dateAt(start + i) }),
      );
    };
  }

  const FORMS = [
    ['flat', { document_type: 'REG' }],
    ['date-bounded page-first', { document_type: 'REG', date_from: '1990-01-01' }],
  ] as const;

  describe.each(FORMS)('%s form', (_form, filters) => {
    it('keeps the sentinel while the page and its sentinel fit (offset 9,899)', async () => {
      mockQuery.mockImplementation(windowedDocuments(14_567));

      const result = await runToolContract(eurlex_search_documents, {
        ...filters,
        limit: 100,
        offset: 9_899,
      });

      expect(searchQueries()[0]).toContain('LIMIT 101 OFFSET 9899');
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
        mockQuery.mockImplementation(windowedDocuments(14_567));

        const result = await runToolContract(eurlex_search_documents, {
          ...filters,
          limit: 100,
          offset,
        });

        expect(result.isError).toBeFalsy();
        expect(searchQueries()[0]).toContain(`LIMIT ${limit} OFFSET ${offset}`);
        const structured = result.structuredContent as Record<string, unknown>;
        expect(structured).toMatchObject({ total: 10_000 - offset, offset, has_more: false });
        expect(structured).not.toHaveProperty('next_offset');
        expect(structured).not.toHaveProperty('truncated');
        const lastDate = dateAt(9_999);
        const notice = structured.notice as string;
        expect(notice).toContain('row 10,000');
        expect(notice).toContain(`date_to=${lastDate}`);
        expect(notice).not.toContain('offset=');
        const text = contentText(result);
        expect(text).toContain(`> ${notice}`);
        expect(text).toContain('**Has more:** false');
        expect(text).not.toContain('**Next offset:**');
      },
    );

    it('continues past the window through a closed date window, on both surfaces', async () => {
      mockQuery.mockImplementation(windowedDocuments(14_567));

      const result = await runToolContract(eurlex_search_documents, {
        ...filters,
        limit: 100,
        offset: 9_900,
      });

      const lastDate = dateAt(9_999);
      const year = Number(lastDate.slice(0, 4));
      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      if ('date_from' in filters) {
        // The caller's own date_from closes the window; no earlier years to step through.
        expect(notice).toContain(`date_from=${filters.date_from}, date_to=${lastDate}`);
        expect(notice).not.toContain('calendar year');
      } else {
        expect(notice).toContain(`date_from=${year}-01-01, date_to=${lastDate}`);
        expect(notice).toContain(`date_from=${year - 1}-01-01, date_to=${year - 1}-12-31`);
      }
      expect(contentText(result)).toContain(`> ${notice}`);
    });

    it('reads a short page inside the cut window as the end of the matches', async () => {
      mockQuery.mockImplementation(windowedDocuments(9_920));

      const result = await runToolContract(eurlex_search_documents, {
        ...filters,
        limit: 100,
        offset: 9_900,
      });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({ total: 20, has_more: false });
      expect(structured).not.toHaveProperty('notice');
    });

    it('rejects offset 10,000 with a typed error and sends no query', async () => {
      mockQuery.mockImplementation(windowedDocuments(14_567));
      const declared = eurlex_search_documents.errors?.find(
        (e) => e.reason === 'offset_past_window',
      );

      const result = await runToolContract(eurlex_search_documents, {
        ...filters,
        limit: 100,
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
      // The contract recovery, then the filters the call left unset (#186).
      expect(error?.data?.recovery?.hint).toBe(
        `${declared?.recovery} Setting eurovoc_concept or author_institution also narrows it.`,
      );
      expect(declared?.recovery).toContain('date_to');
      expect(contentText(result)).toContain('10,000');
      expect(mockQuery).not.toHaveBeenCalled();
    });
  });

  // --- #186: an offset past the window is offered only the filters the call left unset ---

  const offsetRecovery = () =>
    eurlex_search_documents.errors?.find((e) => e.reason === 'offset_past_window')?.recovery ??
    '<missing>';
  const hintOf = (result: { structuredContent?: unknown }) =>
    (result.structuredContent as { error?: { data?: { recovery?: { hint?: string } } } }).error
      ?.data?.recovery?.hint ?? '';

  it('names no listed filter in the offset_past_window contract recovery', () => {
    for (const filter of ['document_type', 'eurovoc_concept', 'author_institution']) {
      expect(new RegExp(`\\b${filter}\\b`).test(offsetRecovery()), filter).toBe(false);
    }
  });

  it('offers an offset past the window the filters it left unset or blank, and not document_type', async () => {
    const result = await runToolContract(eurlex_search_documents, {
      document_type: 'REG',
      keyword: 'customs',
      author_institution: '   ',
      offset: 10_000,
    });

    const hint = hintOf(result);
    expect(hint).toBe(
      `${offsetRecovery()} Setting eurovoc_concept or author_institution also narrows it.`,
    );
    expect(hint).not.toMatch(/\bdocument_type\b/);
    expect(contentText(result)).toContain(hint);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('gives an offset past the window that set every listed filter the contract recovery alone', async () => {
    const result = await runToolContract(eurlex_search_documents, {
      document_type: 'DEC',
      eurovoc_concept: 'http://eurovoc.europa.eu/2828',
      author_institution: 'Council',
      offset: 10_500,
    });

    expect(hintOf(result)).toBe(offsetRecovery());
    expect(contentText(result)).toContain(offsetRecovery());
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('walks next_offset to row 10,000 and promises nothing past it', async () => {
    mockQuery.mockImplementation(windowedDocuments(14_567));
    const offsets: number[] = [];
    let offset: number | undefined = 9_700;
    let last: Record<string, unknown> = {};
    while (offset !== undefined) {
      offsets.push(offset);
      const result = await runToolContract(eurlex_search_documents, {
        document_type: 'REG',
        limit: 100,
        offset,
      });
      expect(result.isError).toBeFalsy();
      last = result.structuredContent as Record<string, unknown>;
      offset = last.next_offset as number | undefined;
    }

    expect(offsets).toEqual([9_700, 9_800, 9_900]);
    expect(last).toMatchObject({ total: 100, has_more: false });
    expect(last.notice).toContain('row 10,000');
  });

  it('states the bound in the offset and has_more descriptions', () => {
    expect(eurlex_search_documents.input.shape.offset.description).toContain('10,000');
    expect(eurlex_search_documents.output.shape.has_more.description).toContain('10,000');
    expect(
      eurlex_search_documents.input.parse({ document_type: 'REG', offset: 10_000 }).offset,
    ).toBe(10_000);
  });
});

// --- #151: an over-maximum limit is served at the maximum and disclosed ---

describe('eurlex_search_documents over-maximum limit (#151)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockMaxResults = 100;
  });

  /** CELLAR over `total` documents: serves each page's slice, inside the sort window. */
  function documentsOf(total: number) {
    return async (q: string) => {
      assertInSortWindow(q);
      const [clause] = pagingClauses(q);
      if (!clause) return [];
      const { start, end } = pageSpan(clause, total);
      return Array.from({ length: end - start }, (_, i) =>
        makeDocBinding(`3${String(start + i).padStart(9, '0')}`, { date: '2020-01-01' }),
      );
    };
  }

  const CLAMP_LINE = '**Limit clamped:** 150 → 100 (per-call maximum)';

  it('serves limit 150 at 100 and reports the clamp on both surfaces', async () => {
    mockQuery.mockImplementation(documentsOf(500));

    const result = await runToolContract(eurlex_search_documents, { keyword: 'data', limit: 150 });

    expect(result.isError).toBeFalsy();
    expect(searchQueries()[0]).toContain('LIMIT 101 OFFSET 0');
    expect(result.structuredContent).toMatchObject({
      total: 100,
      has_more: true,
      next_offset: 100,
      cap: 100,
      limit_clamp: { requested: 150, applied: 100 },
    });
    expect(contentText(result)).toContain(CLAMP_LINE);
  });

  it('reports the clamp on a short page and on an empty first page', async () => {
    mockQuery.mockImplementation(documentsOf(3));
    const short = await runToolContract(eurlex_search_documents, { keyword: 'data', limit: 150 });
    expect(short.structuredContent).toMatchObject({
      total: 3,
      has_more: false,
      limit_clamp: { requested: 150, applied: 100 },
    });
    expect(short.structuredContent).not.toHaveProperty('truncated');
    expect(contentText(short)).toContain(CLAMP_LINE);

    mockQuery.mockReset();
    mockQuery.mockImplementation(documentsOf(0));
    const empty = await runToolContract(eurlex_search_documents, { keyword: 'data', limit: 150 });
    const structured = empty.structuredContent as Record<string, unknown>;
    expect(structured).toMatchObject({ total: 0, limit_clamp: { requested: 150, applied: 100 } });
    expect(structured.notice).toContain('No documents matched');
    expect(contentText(empty)).toContain(CLAMP_LINE);
    expect(contentText(empty)).toContain(`> ${structured.notice as string}`);
  });

  it('reports the operator ceiling as the applied value', async () => {
    mockMaxResults = 50;
    mockQuery.mockImplementation(documentsOf(500));

    const result = await runToolContract(eurlex_search_documents, { keyword: 'data', limit: 80 });

    expect(searchQueries()[0]).toContain('LIMIT 51 OFFSET 0');
    expect(result.structuredContent).toMatchObject({
      total: 50,
      next_offset: 50,
      cap: 50,
      limit_clamp: { requested: 80, applied: 50 },
    });
    expect(contentText(result)).toContain('**Limit clamped:** 80 → 50 (per-call maximum)');
  });

  it.each([20, 100])('adds no clamp at limit %i, within the maximum', async (limit) => {
    mockQuery.mockImplementation(documentsOf(500));

    const result = await runToolContract(eurlex_search_documents, { keyword: 'data', limit });

    expect(result.structuredContent).toMatchObject({ total: limit, cap: limit });
    expect(result.structuredContent).not.toHaveProperty('limit_clamp');
    expect(contentText(result)).not.toContain('Limit clamped');
  });

  it('rejects limit 0 and 10,001 and accepts 10,000', () => {
    expect(() => eurlex_search_documents.input.parse({ keyword: 'data', limit: 0 })).toThrow();
    expect(() => eurlex_search_documents.input.parse({ keyword: 'data', limit: 10_001 })).toThrow();
    expect(eurlex_search_documents.input.parse({ keyword: 'data', limit: 10_000 }).limit).toBe(
      10_000,
    );
    expect(eurlex_search_documents.input.shape.limit.description).toContain(
      'served up to 100 per call',
    );
  });

  it('discloses both the clamp and the window when they meet (offset 9,950, limit 150)', async () => {
    mockQuery.mockImplementation(documentsOf(14_567));

    const result = await runToolContract(eurlex_search_documents, {
      document_type: 'REG',
      limit: 150,
      offset: 9_950,
    });

    expect(searchQueries()[0]).toContain('LIMIT 50 OFFSET 9950');
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured).toMatchObject({
      total: 50,
      has_more: false,
      limit_clamp: { requested: 150, applied: 100 },
    });
    expect(structured).not.toHaveProperty('next_offset');
    const notice = structured.notice as string;
    expect(notice).toContain('row 10,000');
    const text = contentText(result);
    expect(text).toContain(CLAMP_LINE);
    expect(text).toContain(`> ${notice}`);
  });
});

/**
 * The keyword's lookups and the page through the actual CELLAR service, so each
 * request is the body it posts: the shared splitter and the query builders are the
 * production ones, CELLAR a stubbed endpoint.
 */
describe('keyword requests within CELLAR’s 8,192-byte request limit (#208)', () => {
  const onTheWire = (
    input: Record<string, unknown>,
    cellar: { carried?: string[]; corpus?: string[]; rows: ReturnType<typeof makeDocBinding>[] },
  ) => cellarOnTheWire(mockQuery, () => runToolContract(eurlex_search_documents, input), cellar);

  it('splits a 42-character whole-CELEX family lookup in two and matches a sibling only the second carried (#208, #214)', async () => {
    const keyword = `32016R0679${'0'.repeat(32)}`;
    const sibling = `${keyword}(20)_EXT`;
    const { result, bodies, queries } = await onTheWire(
      { keyword },
      { carried: [keyword, sibling], rows: [makeDocBinding(sibling, { date: '2021-05-05' })] },
    );

    expect(result.isError).toBeFalsy();
    for (const body of bodies) expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(8192);
    const family = queries.filter((q) => q.includes('VALUES ?kwCelex') && !q.includes('GROUP BY'));
    expect(family).toHaveLength(2);
    expect(family[1]).toContain(`"${sibling}"^^xsd:string`);
    const page = queries.find((q) => q.includes('GROUP BY ?celexNumber')) ?? '';
    expect(page).toContain(`VALUES ?kwCelex { "${keyword}"^^xsd:string "${sibling}"^^xsd:string }`);
    const structured = eurlex_search_documents.output.parse(result.structuredContent);
    expect(structured.documents.map((d) => d.celex_number)).toEqual([sibling]);
    expect(readCommonMark(contentText(result))).toContain(sibling);
  });

  it('answers R0679 at limit 100 with every request within the limit, its page carrying the completions CELLAR holds', async () => {
    const { result, bodies, queries } = await onTheWire(
      { keyword: 'R0679', limit: 100 },
      {
        corpus: ['02016R0679-20160504', '31972R0679', '32016R0679', '32016R0680'],
        rows: [
          makeDocBinding('02016R0679-20160504', { date: '2016-05-04' }),
          makeDocBinding('32016R0679', { date: '2016-04-27' }),
        ],
      },
    );

    expect(result.isError).toBeFalsy();
    for (const body of bodies) expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(8192);
    const headLookup = 'SELECT DISTINCT (STRBEFORE(STR(?kwCelex), "R0679") AS ?kwHead)';
    expect(queries.filter((q) => q.includes(headLookup)).length).toBeGreaterThan(1);
    expect(queries.filter((q) => q.includes('SELECT DISTINCT ?kwCelex'))).toEqual([]);
    const page = queries.find((q) => q.includes('GROUP BY ?celexNumber')) ?? '';
    expect(page).toContain(
      `?kwCelex bif:contains "'02016R0679*' OR '31972R0679*' OR '32016R0679*'" .`,
    );
    const structured = eurlex_search_documents.output.parse(result.structuredContent);
    expect(structured.documents.map((d) => d.celex_number)).toEqual([
      '02016R0679-20160504',
      '32016R0679',
    ]);
    expect(readCommonMark(contentText(result))).toContain('02016R0679-20160504');
  });
});

// --- #223: query_echo and the empty-page notice carry author_institution trimmed ---

describe('eurlex_search_documents author_institution echo (#223)', () => {
  const sentQueries = () => mockQuery.mock.calls.map(([q]) => q as string);
  const search = (author_institution: string) =>
    runToolContract(eurlex_search_documents, {
      author_institution,
      date_from: '2026-11-01',
      limit: 1,
    });

  beforeEach(() => {
    mockQuery.mockReset();
    mockMaxResults = 100;
    mockQuery.mockResolvedValue([]);
  });

  it.each(['', '   '])(
    'accepts a blank author_institution %j as unset: no clause, no echo, no notice entry',
    async (blank) => {
      const result = await search(blank);
      const blankQueries = sentQueries();
      mockQuery.mockClear();
      await runToolContract(eurlex_search_documents, { date_from: '2026-11-01', limit: 1 });

      expect(result.isError).toBeFalsy();
      expect(blankQueries).toStrictEqual(sentQueries());
      const structured = result.structuredContent as {
        query_echo: Record<string, unknown>;
        notice: string;
      };
      expect(structured.query_echo).not.toHaveProperty('author_institution');
      expect(structured.notice).toBe(
        'No documents matched the search criteria (include_consolidated=false, include_corrigenda=false, include_narrower=false, date_from=2026-11-01). Broaden the search by expanding the date range.',
      );
      const text = contentText(result);
      expect(text).toContain(`> ${structured.notice}`);
      expect(text).not.toContain('author_institution');
    },
  );

  it('echoes a padded author_institution trimmed: the same queries, page, and content[]', async () => {
    const plain = await search('Council');
    const plainQueries = sentQueries();
    mockQuery.mockClear();

    const padded = await search(' Council ');

    expect(padded.isError).toBeFalsy();
    expect(sentQueries()).toStrictEqual(plainQueries);
    expect(plainQueries[0]).toContain(`bif:contains "'Council'"`);
    const structured = padded.structuredContent as {
      query_echo: Record<string, unknown>;
      notice: string;
    };
    expect(structured.query_echo.author_institution).toBe('Council');
    expect(structured.notice).toBe(
      'No documents matched the search criteria (include_consolidated=false, include_corrigenda=false, include_narrower=false, date_from=2026-11-01, author_institution=Council). Broaden the search by expanding the date range or removing author_institution. An unaccented author_institution misses names spelled with accents: retry with the accented spelling if there is one (Société, not Societe).',
    );
    expect(readCommonMark(contentText(padded))).toContain('author_institution="Council"');
    expect(padded.structuredContent).toStrictEqual(plain.structuredContent);
    expect(padded.content).toStrictEqual(plain.content);
  });
});

// --- #282, #326: page-level metadata lookups ---

describe('eurlex_search_documents row procedures and legal bases (#282, #326)', () => {
  const isProceduresBatchQuery = (sparql: string) =>
    sparql.includes('SELECT DISTINCT ?actWork ?procedure WHERE') &&
    sparql.includes('procedure_code_interinstitutional_reference_procedure');

  const literal = (value: string) => ({ type: 'literal', value });
  const iri = (value: string) => ({ type: 'uri', value });

  const WORK_GDPR = `${CELLAR}3e485e15-11bd-11e6-ba9a-01aa75ed71a1`;
  const WORK_GDPR_CONS = `${CELLAR}gdpr-cons-20160504`;
  const WORK_UNFLAGGED_BASE = `${CELLAR}unflagged-base-act`;
  const WORK_UNFLAGGED_CONS = `${CELLAR}unflagged-cons-20240101`;
  const WORK_EPRIVACY = `${CELLAR}b54bd5d0-d809-11e6-ad7c-01aa75ed71a1`;
  const WORK_MULTI = `${CELLAR}f846b904-104b-11ee-b12e-01aa75ed71a1`;
  const WORK_TREATY = `${CELLAR}ba3ad846-6e01-11e6-8829-01aa75ed71a1`;
  const WORK_CASELAW = `${CELLAR}cdf1b143-6c15-11e5-9317-01aa75ed71a1`;

  interface MockWorkMeta {
    baseInForce?: '0' | '1';
    baseWork?: string;
    inForce?: '0' | '1';
    type?: string;
    uri: string;
  }

  const WORK_META: Record<string, MockWorkMeta> = {
    '32024R1689': { uri: `${CELLAR}ai`, type: 'REG' },
    '02024R1689-20260727': { uri: `${CELLAR}ai-cons`, type: 'CONS_TEXT', baseWork: `${CELLAR}ai` },
    '52017PC0010': { uri: WORK_EPRIVACY, type: 'PROP_REG' },
    '52023PC0331': { uri: WORK_MULTI, type: 'PROP_DEC' },
    '32016R0679': { uri: WORK_GDPR, type: 'REG', inForce: '1' },
    '02016R0679-20160504': {
      uri: WORK_GDPR_CONS,
      type: 'CONS_TEXT',
      baseWork: WORK_GDPR,
      baseInForce: '1',
    },
    '02020R0999-20240101': {
      uri: WORK_UNFLAGGED_CONS,
      type: 'CONS_TEXT',
      baseWork: WORK_UNFLAGGED_BASE,
    },
    '12016E102': { uri: WORK_TREATY, type: 'TREATY' },
    '62014CJ0362': { uri: WORK_CASELAW, type: 'JUDG' },
  };

  interface MockProcRow {
    adopted?: string;
    notAdopted?: string;
    pending?: string;
    ref: string;
    withdrawn?: string;
  }

  const PROCEDURES_BY_WORK: Record<string, MockProcRow[]> = {
    [WORK_EPRIVACY]: [
      { ref: '2017/0003/COD', adopted: 'false', withdrawn: 'true', pending: 'false' },
    ],
    [WORK_MULTI]: [
      { ref: '2021/0430/CNS', adopted: 'false', withdrawn: 'true', pending: 'false' },
      { ref: '2018/0135/CNS', adopted: 'true', withdrawn: 'false', pending: 'false' },
    ],
    [WORK_GDPR]: [{ ref: '2012/0011/COD', adopted: 'true', withdrawn: 'false', pending: 'false' }],
    [WORK_UNFLAGGED_BASE]: [{ ref: '2020/0099/COD', adopted: 'true', withdrawn: 'true' }],
  };

  function setupMock(
    celexList: string[],
    opts: {
      narrowerCount?: number;
      proceduresError?: unknown;
      basisError?: unknown;
      basisRows?: unknown[];
    } = {},
  ) {
    mockQuery.mockReset();
    mockMaxResults = 100;
    mockQuery.mockImplementation(async (q: string) => {
      if (isNarrowerCount(q)) return narrowerCountRow(opts.narrowerCount ?? 0);
      if (q.includes('GROUP BY ?celexNumber')) {
        return celexList.map((celex) => makeDocBinding(celex, { date: '2024-01-15' }));
      }
      if (isResolutionQuery(q)) {
        const readsBaseWork = q.includes('cdm:act_consolidated_based_on_resource_legal ?baseWork');
        return requestedCelex(q).flatMap((celex) => {
          const meta = WORK_META[celex];
          if (!meta) return [];
          return [
            {
              celexNumber: literal(celex),
              work: iri(meta.uri),
              canonicalAlias: iri(`http://publications.europa.eu/resource/celex/${celex}`),
              ...(meta.type ? { type: iri(`${RESOURCE_TYPE_BASE}${meta.type}`) } : {}),
              ...(meta.inForce ? { inForce: literal(meta.inForce) } : {}),
              ...(meta.baseInForce ? { baseInForce: literal(meta.baseInForce) } : {}),
              ...(readsBaseWork && meta.baseWork ? { baseWork: iri(meta.baseWork) } : {}),
            },
          ];
        });
      }
      if (q.includes('cdm:resource_legal_based_on_resource_legal')) {
        if (opts.basisError) throw opts.basisError;
        return opts.basisRows ?? [];
      }
      if (isProceduresBatchQuery(q)) {
        if (opts.proceduresError) throw opts.proceduresError;
        const requested = [
          ...q.matchAll(/<(http:\/\/publications\.europa\.eu\/resource\/cellar\/[^>]+)>/g),
        ].map((m) => m[1] ?? '');
        return requested.flatMap((work) =>
          (PROCEDURES_BY_WORK[work] ?? []).map((p) => ({
            actWork: iri(work),
            procedureRef: literal(p.ref),
            ...(p.adopted ? { adopted: literal(p.adopted) } : {}),
            ...(p.withdrawn ? { withdrawn: literal(p.withdrawn) } : {}),
            ...(p.pending ? { pending: literal(p.pending) } : {}),
            ...(p.notAdopted ? { notAdopted: literal(p.notAdopted) } : {}),
          })),
        );
      }
      return [];
    });
  }

  it('reads legal bases once per act, names partial rows and keeps the page order and procedure status', async () => {
    const actWork = iri(`${CELLAR}ai`);
    const article = {
      actWork,
      ownCelex: literal('32024R1689'),
      legalBasis: iri(`${CELLAR}114`),
      basisCelex: literal('12016E114'),
    };
    const ids = ['02024R1689-20260727', '32024R1689', '52017PC0010', '12016E102', '52023PC0331'];
    setupMock(ids, {
      basisRows: [
        article,
        article,
        { ...article, legalBasis: iri(`${CELLAR}16`), basisCelex: literal('12016E016') },
        { actWork: iri(WORK_EPRIVACY), legalBasis: iri(`${CELLAR}target_no_celex`) },
        { actWork: iri(WORK_TREATY), ownCelex: literal('12016E102') },
      ],
    });
    const result = await runToolContract(eurlex_search_documents, {
      date_from: '2015-01-01',
      include_consolidated: true,
      limit: 4,
    });
    const page = eurlex_search_documents.output.parse(result.structuredContent);
    expect(page.documents.map((d) => d.celex_number)).toEqual(ids.slice(0, 4));
    expect(page.next_offset).toBe(4);
    for (const d of page.documents.slice(0, 2))
      expect(d.legal_basis).toEqual(['12016E016', '12016E114']);
    expect(page.documents[2]).toMatchObject({
      legal_basis: [`${CELLAR}target_no_celex`],
      procedures: [{ status: 'withdrawn' }],
    });
    expect(page.documents[3]).not.toHaveProperty('legal_basis');
    const text = readCommonMark(contentText(result));
    expect(text.split('12016E016, 12016E114')).toHaveLength(3);
    expect(text).toContain(`${CELLAR}target_no_celex`);
    const warning = 'incomplete legal basis metadata for 52017PC0010.';
    expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(warning) });
    expect(text).toContain(warning);
    const queries = mockQuery.mock.calls
      .map(([q]) => q as string)
      .filter((q) => q.includes('cdm:resource_legal_based_on_resource_legal'));
    expect(queries).toHaveLength(1);
    expect(queries[0]?.split(`<${CELLAR}ai>`)).toHaveLength(2);
    expect(queries[0]).not.toContain(`${CELLAR}ai-cons`);
    expect(queries[0]).not.toContain(WORK_MULTI);
  });

  it('keeps procedure data and pagination when the legal basis read fails', async () => {
    setupMock(['52017PC0010', '52023PC0331'], {
      basisError: serviceUnavailable('Unavailable', { reason: 'sparql_unavailable' }),
    });
    const result = await runToolContract(eurlex_search_documents, {
      document_type: 'PROP',
      limit: 1,
    });
    const page = eurlex_search_documents.output.parse(result.structuredContent);
    expect(page.documents[0]?.procedures).toEqual([
      { reference: '2017/0003(COD)', status: 'withdrawn' },
    ]);
    expect(page.documents[0]).not.toHaveProperty('legal_basis');
    for (const message of ['offset=1', 'Legal bases could not be read']) {
      expect(result.structuredContent).toMatchObject({ notice: expect.stringContaining(message) });
      expect(contentText(result)).toContain(message);
    }
  });

  it('attaches sorted procedures on matching rows, maps consolidated texts via ?baseWork even without in_force, omits on non-procedure rows, and skips sector 6', async () => {
    setupMock([
      '52017PC0010',
      '52023PC0331',
      '02016R0679-20160504',
      '02020R0999-20240101',
      '12016E102',
      '62014CJ0362',
    ]);

    const result = await runToolContract(eurlex_search_documents, {
      date_from: '2016-01-01',
      limit: 10,
    });

    expect(result.isError).toBeFalsy();
    const structured = eurlex_search_documents.output.parse(result.structuredContent);
    const byCelex = new Map(structured.documents.map((d) => [d.celex_number, d]));

    expect(byCelex.get('52017PC0010')?.procedures).toEqual([
      { reference: '2017/0003(COD)', status: 'withdrawn' },
    ]);
    expect(byCelex.get('52023PC0331')?.procedures).toEqual([
      { reference: '2018/0135(CNS)', status: 'adopted' },
      { reference: '2021/0430(CNS)', status: 'withdrawn' },
    ]);
    expect(byCelex.get('02016R0679-20160504')?.procedures).toEqual([
      { reference: '2012/0011(COD)', status: 'adopted' },
    ]);
    // Consolidated text whose base act lacks in_force still resolves ?baseWork and reports its procedure (conflicting flags -> status omitted).
    expect(byCelex.get('02020R0999-20240101')?.in_force).toBeUndefined();
    expect(byCelex.get('02020R0999-20240101')?.procedures).toEqual([
      { reference: '2020/0099(COD)' },
    ]);
    // Non-procedure rows omit procedures completely.
    expect(byCelex.get('12016E102')).not.toHaveProperty('procedures');
    expect(byCelex.get('62014CJ0362')).not.toHaveProperty('procedures');

    // Procedures query never includes the sector-6 case-law work URI.
    const procQueries = mockQuery.mock.calls
      .map(([q]) => q as string)
      .filter(isProceduresBatchQuery);
    expect(procQueries).toHaveLength(1);
    expect(procQueries[0]).not.toContain(WORK_CASELAW);
    expect(procQueries[0]).toContain(`<${WORK_GDPR}>`);
    expect(procQueries[0]).toContain(`<${WORK_UNFLAGGED_BASE}>`);

    // content[] mirrors structuredContent with matching reference and status lines.
    const text = contentText(result);
    expect(text).toContain('**Procedure:** 2017/0003(COD) — status: withdrawn');
    expect(text).toContain('**Procedure:** 2018/0135(CNS) — status: adopted');
    expect(text).toContain('**Procedure:** 2021/0430(CNS) — status: withdrawn');
    expect(text).toContain('**Procedure:** 2012/0011(COD) — status: adopted');
    expect(text).toContain('**Procedure:** 2020/0099(COD)\n');
  });

  it('sends zero procedure queries for case-law-only pages and empty pages', async () => {
    setupMock(['62014CJ0362']);
    const caseLawResult = await runToolContract(eurlex_search_documents, {
      document_type: 'JUDG',
      date_from: '2014-01-01',
    });
    expect(caseLawResult.isError).toBeFalsy();
    const caseLawProcQueries = mockQuery.mock.calls
      .map(([q]) => q as string)
      .filter(isProceduresBatchQuery);
    expect(caseLawProcQueries).toHaveLength(0);
    expect(mockQuery).toHaveBeenCalledTimes(2); // search + resolution only

    setupMock([]);
    const emptyResult = await runToolContract(eurlex_search_documents, {
      document_type: 'PROP',
      date_from: '2026-01-01',
    });
    expect(emptyResult.isError).toBeFalsy();
    expect(mockQuery).toHaveBeenCalledTimes(1); // search only
  });

  it('does not query procedures for the sentinel row beyond page limit', async () => {
    setupMock(['52017PC0010', '52023PC0331']);
    const result = await runToolContract(eurlex_search_documents, {
      document_type: 'PROP',
      limit: 1,
    });
    expect(result.isError).toBeFalsy();
    const procQueries = mockQuery.mock.calls
      .map(([q]) => q as string)
      .filter(isProceduresBatchQuery);
    expect(procQueries).toHaveLength(1);
    expect(procQueries[0]).toContain(WORK_EPRIVACY);
    expect(procQueries[0]).not.toContain(WORK_MULTI);
  });

  it('splits a 100-row page under CELLAR_REQUEST_LIMIT_BYTES and attaches procedures from every chunk', async () => {
    const celexes = Array.from(
      { length: 100 },
      (_, i) => `52024PC${String(i + 1).padStart(4, '0')}`,
    );
    const works = new Map(
      celexes.map((celex, i) => [
        celex,
        `${CELLAR}${String(i).padStart(8, '0')}-11bd-11e6-ba9a-01aa75ed71a1`,
      ]),
    );
    mockQuery.mockReset();
    mockMaxResults = 100;
    mockQuery.mockImplementation(async (q: string) => {
      if (q.includes('GROUP BY ?celexNumber')) {
        return celexes.map((celex) => makeDocBinding(celex, { date: '2024-06-01' }));
      }
      if (isResolutionQuery(q)) {
        return requestedCelex(q).map((celex) => ({
          celexNumber: literal(celex),
          work: iri(works.get(celex)!),
          canonicalAlias: iri(`http://publications.europa.eu/resource/celex/${celex}`),
        }));
      }
      if (isProceduresBatchQuery(q)) {
        expect(sparqlRequestBytes(q)).toBeLessThanOrEqual(CELLAR_REQUEST_LIMIT_BYTES);
        const requested = [
          ...q.matchAll(/<(http:\/\/publications\.europa\.eu\/resource\/cellar\/[^>]+)>/g),
        ].map((m) => m[1] ?? '');
        return requested.map((work) => {
          const idx = Number(work.slice(CELLAR.length, CELLAR.length + 8));
          return {
            actWork: iri(work),
            procedureRef: literal(`2024/${String(idx + 1).padStart(4, '0')}/COD`),
            pending: literal('true'),
          };
        });
      }
      return [];
    });

    const result = await runToolContract(eurlex_search_documents, {
      document_type: 'PROP',
      limit: 100,
    });

    expect(result.isError).toBeFalsy();
    const structured = eurlex_search_documents.output.parse(result.structuredContent);
    expect(structured.documents).toHaveLength(100);
    expect(structured.documents[0]?.procedures).toEqual([
      { reference: '2024/0001(COD)', status: 'pending' },
    ]);
    expect(structured.documents[99]?.procedures).toEqual([
      { reference: '2024/0100(COD)', status: 'pending' },
    ]);
    const procQueries = mockQuery.mock.calls
      .map(([q]) => q as string)
      .filter(isProceduresBatchQuery);
    expect(procQueries).toHaveLength(2);
  });

  it('degrades gracefully on procedures follow-up failure and composes notice with pagination and narrower-concept notices on both surfaces', async () => {
    setupMock(['52017PC0010', '52023PC0331'], {
      narrowerCount: 3,
      proceduresError: serviceUnavailable('CELLAR SPARQL query timed out', {
        reason: 'sparql_timeout',
      }),
    });

    const result = await runToolContract(eurlex_search_documents, {
      eurovoc_concept: 'http://eurovoc.europa.eu/3030',
      limit: 1,
    });

    expect(result.isError).toBeFalsy();
    const structured = eurlex_search_documents.output.parse(result.structuredContent);
    expect(structured.documents).toHaveLength(1);
    expect(structured.documents[0]).not.toHaveProperty('procedures');
    const notice = (result.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).toContain('offset=1');
    expect(notice).toContain('leaving out 3 narrower concepts');
    expect(notice).toMatch(/procedures/i);
    expect(contentText(result)).toContain(`> ${notice}`);
  });

  it('propagates caller abort and RequestCancelled from the procedures follow-up', async () => {
    const controller = new AbortController();
    setupMock(['52017PC0010'], {
      proceduresError: serviceUnavailable('aborted', { reason: 'sparql_timeout' }),
    });
    const ctx = createMockContext({
      errors: eurlex_search_documents.errors,
      signal: controller.signal,
    });
    mockQuery.mockImplementationOnce(async () => [
      makeDocBinding('52017PC0010', { date: '2017-01-10' }),
    ]);
    mockQuery.mockImplementationOnce(async () => [
      {
        celexNumber: literal('52017PC0010'),
        work: iri(WORK_EPRIVACY),
        canonicalAlias: iri('http://publications.europa.eu/resource/celex/52017PC0010'),
      },
    ]);
    mockQuery.mockImplementationOnce(async () => {
      controller.abort();
      throw serviceUnavailable('aborted', { reason: 'sparql_timeout' });
    });

    await expect(
      eurlex_search_documents.handler(
        eurlex_search_documents.input.parse({ document_type: 'PROP', limit: 1 }),
        ctx,
      ),
    ).rejects.toThrow('aborted');

    setupMock(['52017PC0010'], {
      proceduresError: new McpError(JsonRpcErrorCode.RequestCancelled, 'Request cancelled'),
    });
    const cancelled = await runToolContract(eurlex_search_documents, {
      document_type: 'PROP',
      limit: 1,
    });
    expect(cancelled.isError).toBe(true);
    expect((cancelled.structuredContent as { error: { code: number } }).error.code).toBe(
      JsonRpcErrorCode.RequestCancelled,
    );
  });

  it('escapes hostile procedure references in content[] so CommonMark reads them back intact', () => {
    const text = (
      eurlex_search_documents.format!({
        documents: [
          {
            work_uri: WORK_EPRIVACY,
            celex_number: '52017PC0010',
            is_consolidated: false,
            is_corrigendum: false,
            procedures: [
              { reference: '2017/0003(COD)', status: 'withdrawn' },
              { reference: '*2008/0073/*_[x](y)' },
            ],
          },
        ],
        total: 1,
        offset: 0,
        has_more: false,
        query_echo: {
          include_consolidated: false,
          include_corrigenda: false,
          include_narrower: false,
        },
      })[0] as { text: string }
    ).text;

    const rendered = readCommonMark(text);
    expect(rendered).toContain('⟨strong⟩Procedure:⟨/strong⟩ 2017/0003(COD) — status: withdrawn');
    expect(rendered).toContain('⟨strong⟩Procedure:⟨/strong⟩ *2008/0073/*_[x](y)');
  });

  it('degrades on sparql_error too and composes the omission notice with the 10,000-row window-end notice', async () => {
    setupMock(['52017PC0010'], {
      proceduresError: validationError('CELLAR SPARQL error', { reason: 'sparql_error' }),
    });

    const result = await runToolContract(eurlex_search_documents, {
      date_from: '2016-01-01',
      offset: 9999,
      limit: 1,
    });

    expect(result.isError).toBeFalsy();
    const notice = (result.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).toContain('row 10,000');
    expect(notice).toContain('Legislative procedures could not be read from CELLAR');
    expect(contentText(result)).toContain(`> ${notice}`);
  });

  it('falls back to a consolidated row’s own work_uri when ?baseWork is absent and describes procedures on the schema and tool', async () => {
    setupMock(['02020R0999-20240101']);
    // Resolution omits baseWork: falls back to the consolidated work URI, no crash, no procedures.
    mockQuery.mockImplementation(async (q: string) => {
      if (q.includes('GROUP BY ?celexNumber')) {
        return [makeDocBinding('02020R0999-20240101', { date: '2024-01-01' })];
      }
      if (isResolutionQuery(q)) {
        return [
          {
            celexNumber: literal('02020R0999-20240101'),
            work: iri(WORK_UNFLAGGED_CONS),
            canonicalAlias: iri('http://publications.europa.eu/resource/celex/02020R0999-20240101'),
          },
        ];
      }
      return [];
    });

    const result = await runToolContract(eurlex_search_documents, {
      date_from: '2024-01-01',
      limit: 1,
    });
    expect(result.isError).toBeFalsy();
    const structured = eurlex_search_documents.output.parse(result.structuredContent);
    expect(structured.documents[0]).not.toHaveProperty('procedures');
    const procQueries = mockQuery.mock.calls
      .map(([q]) => q as string)
      .filter(isProceduresBatchQuery);
    expect(procQueries).toHaveLength(1);
    expect(procQueries[0]).toContain(`<${WORK_UNFLAGGED_CONS}>`);

    expect(eurlex_search_documents.description).toMatch(/legislative procedures/i);
    expect(
      eurlex_search_documents.output.shape.documents.element.shape.procedures.description,
    ).toMatch(/eurlex_get_document.*withdrawal_date.*adopted_acts/i);
    expect(eurlex_search_documents.enrichment?.notice?.description).toMatch(
      /omitted follow-up data/i,
    );
  });
});
