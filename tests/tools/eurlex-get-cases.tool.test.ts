/**
 * @fileoverview Tests for eurlex_get_cases tool.
 * @module tests/tools/eurlex-get-cases.tool.test
 */

import type { z } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eurlex_get_cases } from '@/mcp-server/tools/definitions/eurlex-get-cases.tool.js';
import { PROCEDURE_TYPES } from '@/services/cellar-sparql/cdm-labels.js';
import { escapeSparqlLiteral, isSafeSparqlIri } from '@/services/cellar-sparql/eli-resolution.js';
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
  isCaseLawFactsQuery,
  isResolutionQuery,
  requestedCelex,
} from '../fixtures/cellar-works.js';
import { cellarOnTheWire } from '../helpers/cellar-wire.js';
import { readCommonMark } from '../helpers/commonmark.js';
import { bestCpuMs, CPU_TIMED_TEST_TIMEOUT_MS } from '../helpers/cpu-time.js';
import { assertInSortWindow, pageSpan, pagingClauses } from '../helpers/sort-window.js';

type Binding = Record<string, { type: string; value: string }>;

// --- Service mock ---
// The search runs through queryWithContinuation and the page's work resolution
// through query; both record their calls on mockQuery. The resolution follow-up
// receives each case row in the per-work shape CELLAR returns (see makeCaseBinding).
const mockQuery = vi.fn();
let mockMaxResults = 100;
vi.mock('@/services/cellar-sparql/cellar-sparql-service.js', () => ({
  getCellarSparqlService: () => ({
    query: async (sparql: string, ctx: unknown) => {
      const rows: Binding[] = await mockQuery(sparql, ctx);
      return isResolutionQuery(sparql) ? rows.flatMap(caseRowAsWorkRows) : rows;
    },
    queryWithContinuation: mockQuery,
    maxResults: mockMaxResults,
  }),
  CellarSparqlService: {
    bindingValue: (binding: Record<string, { value?: string }> | undefined, field: string) =>
      binding?.[field]?.value,
  },
}));

/**
 * Describe one case-law record CELLAR holds under a single, canonical work. The
 * search page reads `celex` and `docDate`; `work`, `types` (space-separated
 * resource-type URIs), `docTitle`, and `ecli` are that work's own, which the mocked
 * service hands the resolution follow-up as per-work rows. Pass `types` a
 * space-joined list for a work carrying several (e.g. a corrigendum).
 */
function makeCaseBinding(
  celex: string,
  opts: {
    workUri?: string;
    types?: string;
    date?: string;
    title?: string;
    ecli?: string;
  } = {},
): Binding {
  const b: Binding = {
    celex: { type: 'literal', value: celex },
    work: {
      type: 'uri',
      value: opts.workUri ?? `http://publications.europa.eu/resource/cellar/${celex}`,
    },
  };
  if (opts.types) b.types = { type: 'literal', value: opts.types };
  if (opts.date) b.docDate = { type: 'literal', value: opts.date };
  if (opts.title) b.docTitle = { type: 'literal', value: opts.title };
  if (opts.ecli) b.ecli = { type: 'literal', value: opts.ecli };
  return b;
}

/**
 * The resolution rows of a {@link makeCaseBinding} case: one per type of its one
 * canonical work, carrying the work's ECLI and title. A row already in per-work
 * shape (it binds `?celexNumber`) passes through; any other row matches no CELEX.
 */
function caseRowAsWorkRows(row: Binding): Binding[] {
  if (row.celexNumber) return [row];
  const celex = row.celex?.value;
  const work = row.work;
  if (!celex || !work) return [];
  const types = row.types?.value.split(' ') ?? [undefined];
  return types.map((type) => ({
    celexNumber: { type: 'literal', value: celex },
    work,
    canonicalAlias: { type: 'uri', value: `http://publications.europa.eu/resource/celex/${celex}` },
    ...(type ? { type: { type: 'uri', value: type } } : {}),
    ...(row.ecli ? { ecli: row.ecli } : {}),
    ...(row.docTitle ? { title: row.docTitle } : {}),
  }));
}

/** Every text block of a tool result's content[], joined. */
function contentText(result: { content: unknown[] }): string {
  return result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
}

/** Evaluate one atom of a generated CELEX filter against a CELEX value. */
function evaluateCelexAtom(atom: string, celex: string): boolean {
  const startsWith = /^STRSTARTS\(STR\(\?celexNumber\), "([^"]*)"\)$/.exec(atom);
  if (startsWith) return celex.startsWith(startsWith[1] ?? '');
  const contains = /^CONTAINS\(STR\(\?celexNumber\), "([^"]*)"\)$/.exec(atom);
  if (contains) return celex.includes(contains[1] ?? '');
  const lcaseContains = /^CONTAINS\(LCASE\(STR\(\?celexNumber\)\), LCASE\("([^"]*)"\)\)$/.exec(
    atom,
  );
  if (lcaseContains) return celex.toLowerCase().includes((lcaseContains[1] ?? '').toLowerCase());
  const regex = /^REGEX\(STR\(\?celexNumber\), "([^"]*)"\)$/.exec(atom);
  if (regex) return new RegExp(regex[1] ?? '').test(celex);
  const substr = /^SUBSTR\(STR\(\?celexNumber\), (\d+), (\d+)\) = "([^"]*)"$/.exec(atom);
  if (substr) {
    const start = Number(substr[1]) - 1;
    return celex.slice(start, start + Number(substr[2])) === substr[3];
  }
  throw new Error(`Unrecognized CELEX filter atom: ${atom}`);
}

/**
 * Whether a generated query's CELEX-string filters — the sector-6 bound, the
 * case_number match, and the court filter — admit a real CELEX value. Tests assert
 * which records a query can reach rather than the text it contains; the atom shapes
 * are those the tool emits (and emitted before), and any other shape throws, so a
 * filter this helper cannot read never passes silently. Resource-type filtering
 * (case_type, the derivative exclusion) is server-side and outside its scope.
 */
function admits(sparql: string, celex: string): boolean {
  const filters = sparql
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('FILTER(') && line.includes('STR(?celexNumber)'));
  if (filters.length === 0) throw new Error('No CELEX filter in the generated query');
  return filters.every((line) =>
    line
      .slice('FILTER('.length, -1)
      .split(' || ')
      .some((atom) => evaluateCelexAtom(atom, celex)),
  );
}

/** Every `?celexNumber bif:contains "…"` expression in a query. */
function indexExpressions(sparql: string): string[] {
  return [...sparql.matchAll(/\?celexNumber bif:contains "([^"]*)"/g)].map((m) => m[1] ?? '');
}

/**
 * Whether a query's CELEX index terms and CELEX filters both admit a CELEX, the
 * index modelled as CELLAR's: a term `'X*'` hits a literal when a word of it starts
 * with X, words split at every character outside `[0-9A-Z]`.
 */
function reaches(sparql: string, celex: string): boolean {
  const words = celex.split(/[^0-9A-Z]+/);
  const indexed = indexExpressions(sparql).every((expression) =>
    [...expression.matchAll(/'([0-9A-Z]+)\*'/g)].some(([, term]) =>
      words.some((word) => word.startsWith(term ?? '')),
    ),
  );
  return indexed && admits(sparql, celex);
}

/** Every record CELLAR holds under C-97/23 and T-97/23 (live, 2026-09-25). */
const C_97_23_PRIMARY = [
  '62023CJ0097',
  '62023CC0097',
  '62023CO0097',
  '62023CO0097(01)',
  '62023CO0097(02)',
];
const C_97_23_DERIVATIVE = ['62023CJ0097_RES', '62023CA0097', '62023CN0097'];
const T_97_23_RECORDS = ['62023TJ0097', '62023TJ0097_INF', '62023TA0097', '62023TN0097'];

describe('eurlex_get_cases', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockMaxResults = 100;
  });

  // --- Happy paths ---

  it('returns matching case law records', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([
      makeCaseBinding('62013CJ0131', {
        date: '2014-05-13',
        title: 'Google Spain SL v AEPD',
        types: 'http://publications.europa.eu/resource/authority/resource-type/JUDG',
      }),
    ]);

    const input = eurlex_get_cases.input.parse({ keyword: 'google' });
    const result = await eurlex_get_cases.handler(input, ctx);

    expect(result.total).toBe(1);
    expect(result.cases[0]?.celex_number).toBe('62013CJ0131');
    expect(result.cases[0]?.title).toBe('Google Spain SL v AEPD');
    expect(result.cases[0]?.date).toBe('2014-05-13');
    // resource_type should be resolved to a human-readable label
    expect(result.cases[0]?.resource_type).toBe('Judgment');
  });

  it('reads CELLAR’s undated placeholder as no date on both surfaces, keeping the row where it sorted (#184)', async () => {
    mockQuery.mockResolvedValue([
      makeCaseBinding('62013CJ0131', { date: '2014-05-13' }),
      makeCaseBinding('61962CJ0026', { date: '1001-01-01' }),
    ]);

    const result = await runToolContract(eurlex_get_cases, { keyword: 'google' });

    expect(result.isError).toBeFalsy();
    const structured = eurlex_get_cases.output.parse(result.structuredContent);
    expect(structured.cases.map((c) => [c.celex_number, c.date])).toEqual([
      ['62013CJ0131', '2014-05-13'],
      ['61962CJ0026', undefined],
    ]);
    expect(structured.cases[1]).not.toHaveProperty('date');
    const text = contentText(result);
    expect(text).toContain('**Date:** 2014-05-13');
    expect(text).not.toContain('1001-01-01');
  });

  it('includes sector 6 filter in SPARQL for all case searches', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([makeCaseBinding('62013CJ0131')]);

    const input = eurlex_get_cases.input.parse({});
    await eurlex_get_cases.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    // All case law is in sector 6 — SPARQL must contain the sector filter
    expect(sparql).toContain('STRSTARTS(STR(?celexNumber), "6")');
  });

  it('applies court=CJEU filter', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([makeCaseBinding('62013CJ0131')]);

    const input = eurlex_get_cases.input.parse({ court: 'CJEU' });
    await eurlex_get_cases.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    expect(admits(sparql, '62013CJ0131')).toBe(true);
    expect(admits(sparql, '62020TJ0001')).toBe(false);
  });

  it('applies court=GC filter', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([makeCaseBinding('62020TJ0001')]);

    const input = eurlex_get_cases.input.parse({ court: 'GC' });
    await eurlex_get_cases.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    expect(admits(sparql, '62020TJ0001')).toBe(true);
    expect(admits(sparql, '62013CJ0131')).toBe(false);
  });

  // --- #143: court and case_type case variants ---

  it.each([
    ['C-129/14', '62014CP0129', 'VIEW_AG', 'AG View'],
    ['C-550/09', '62009CP0550', 'VIEW_AG', 'AG View'],
    ['C-97/23', '62023CC0097', 'OPIN_AG', 'AG Opinion'],
  ])(
    'selects the exact AG family and preserves %s as %s (#165 regression)',
    async (caseNumber, celex, code, label) => {
      mockQuery.mockResolvedValue([
        makeCaseBinding(celex, {
          types: `http://publications.europa.eu/resource/authority/resource-type/${code}`,
        }),
      ]);
      const result = await runToolContract(eurlex_get_cases, {
        case_number: caseNumber,
        case_type: 'ag_opinion',
        include_derivative: true,
      });
      const query = mockQuery.mock.calls[0]?.[0] as string;
      const values = /VALUES \?selectedCaseType \{([^}]+)\}/.exec(query)?.[1];
      expect(values?.match(/resource-type\/([A-Z_]+)>/g)).toEqual([
        'resource-type/OPIN_AG>',
        'resource-type/VIEW_AG>',
      ]);
      expect(query).toContain('?work cdm:work_has_resource-type ?selectedCaseType .');
      expect(admits(query, celex)).toBe(true);
      expect(result.structuredContent).toMatchObject({
        cases: [{ celex_number: celex, resource_type: label }],
      });
      expect(contentText(result)).toContain(celex);
      expect(contentText(result)).toContain(label);
    },
  );

  it('keeps an ordinary AG opinion labelled on both surfaces (#165 characterization)', async () => {
    mockQuery.mockResolvedValue([
      makeCaseBinding('62023CC0097', {
        types: 'http://publications.europa.eu/resource/authority/resource-type/OPIN_AG',
      }),
    ]);
    const result = await runToolContract(eurlex_get_cases, {
      case_number: 'C-97/23',
      case_type: 'ag_opinion',
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      cases: [{ celex_number: '62023CC0097', resource_type: 'AG Opinion' }],
    });
    expect(contentText(result)).toContain('62023CC0097');
    expect(contentText(result)).toContain('AG Opinion');
    expect(admits(mockQuery.mock.calls[0]?.[0] as string, '62023CC0097')).toBe(true);
  });

  it.each([
    ['empty first page', 0, 0, false],
    ['offset past the end', 5, 0, false],
    ['one result plus the continuation sentinel', 0, 2, true],
  ])('keeps AG family pagination on %s (#165)', async (_name, offset, rows, hasMore) => {
    mockQuery.mockResolvedValue(
      [
        makeCaseBinding('62014CP0129', {
          types: 'http://publications.europa.eu/resource/authority/resource-type/VIEW_AG',
        }),
        makeCaseBinding('62009CP0550', {
          types: 'http://publications.europa.eu/resource/authority/resource-type/VIEW_AG',
        }),
      ].slice(0, rows),
    );
    const result = await runToolContract(eurlex_get_cases, {
      case_type: 'ag_opinion',
      court: 'CJEU',
      date_from: '2009-01-01',
      date_to: '2014-12-31',
      limit: 1,
      offset,
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      total: rows === 0 ? 0 : 1,
      has_more: hasMore,
      offset,
    });
    const query = mockQuery.mock.calls[0]?.[0] as string;
    expect(query).toContain('?work cdm:work_has_resource-type ?selectedCaseType .');
    expect(query).toContain(`LIMIT 2 OFFSET ${offset}`);
    expect(query).toContain('FILTER(?date >= "2009-01-01"^^xsd:date)');
    expect(query).toContain('FILTER(?date <= "2014-12-31"^^xsd:date)');
    if (hasMore) {
      expect(contentText(result)).toContain('62014CP0129');
      expect(contentText(result)).not.toContain('62009CP0550');
    }
  });

  it.each([
    ['cjeu', 'CJEU', '62013CJ0131', '62020TJ0001'],
    [' Gc ', 'GC', '62020TJ0001', '62013CJ0131'],
  ])(
    'serves court %j as %s and filters on it (#143)',
    async (value, member, admitted, excluded) => {
      mockQuery.mockResolvedValue([makeCaseBinding(admitted)]);
      const result = await runToolContract(eurlex_get_cases, { court: value });
      expect(result.isError).toBeFalsy();
      expect(eurlex_get_cases.output.parse(result.structuredContent).query_echo.court).toBe(member);
      const sparql = mockQuery.mock.calls[0]?.[0] as string;
      expect(admits(sparql, admitted)).toBe(true);
      expect(admits(sparql, excluded)).toBe(false);
    },
  );

  it.each([
    ['Judgment', 'judgment', 'JUDG'],
    ['AG_Opinion', 'ag_opinion', 'OPIN_AG'],
    ['ag-opinion', 'ag_opinion', 'OPIN_AG'],
    ['ORDER', 'order', 'ORDER'],
  ])('serves case_type %j as %s (#143)', async (value, member, typeCode) => {
    mockQuery.mockResolvedValue([makeCaseBinding('62013CJ0131')]);
    const result = await runToolContract(eurlex_get_cases, { case_type: value });
    expect(result.isError).toBeFalsy();
    expect(eurlex_get_cases.output.parse(result.structuredContent).query_echo.case_type).toBe(
      member,
    );
    expect(mockQuery.mock.calls[0]?.[0] as string).toContain(`resource-type/${typeCode}>`);
  });

  it('still reads "" as unset and rejects a court or case_type naming no member (#143)', () => {
    const input = eurlex_get_cases.input.parse({ court: '', case_type: '' });
    expect([input.court, input.case_type]).toEqual(['', '']);
    expect(eurlex_get_cases.input.safeParse({ court: 'ECJ' }).success).toBe(false);
    expect(eurlex_get_cases.input.safeParse({ case_type: 'opinion' }).success).toBe(false);
  });

  // --- case_type filters by resource-type, not CELEX substring (issue #38) ---

  it('applies case_type=judgment as a required JUDG resource-type, not a CELEX substring (issue #38)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([
      makeCaseBinding('62013CJ0131', {
        types: 'http://publications.europa.eu/resource/authority/resource-type/JUDG',
      }),
    ]);

    const input = eurlex_get_cases.input.parse({ case_type: 'judgment' });
    await eurlex_get_cases.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    // The type filter is a required resource-type triple. Abstract (_RES → ABSTRACT_JUR)
    // and summary (_SUM → SUM_JUR) siblings carry the parent's "CJ" CELEX letters under a
    // distinct CELEX and slipped through the old CONTAINS(?celexNumber, "CJ") test.
    expect(sparql).toContain(
      '?work cdm:work_has_resource-type <http://publications.europa.eu/resource/authority/resource-type/JUDG> .',
    );
    // No court is set, so the CELEX-substring "CJ" test must be absent entirely.
    expect(sparql).not.toContain('CONTAINS(STR(?celexNumber), "CJ")');
  });

  it('applies case_type=order as a required ORDER resource-type (issue #38)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([
      makeCaseBinding('62025CO0850', {
        types: 'http://publications.europa.eu/resource/authority/resource-type/ORDER',
      }),
    ]);

    const input = eurlex_get_cases.input.parse({ case_type: 'order' });
    await eurlex_get_cases.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    expect(sparql).toContain(
      '?work cdm:work_has_resource-type <http://publications.europa.eu/resource/authority/resource-type/ORDER> .',
    );
    expect(sparql).not.toContain('CONTAINS(STR(?celexNumber), "CO")');
  });

  it('applies case_type=ag_opinion as a required AG resource-type family (#38, #165)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([
      makeCaseBinding('62025CC0300', {
        types: 'http://publications.europa.eu/resource/authority/resource-type/OPIN_AG',
      }),
    ]);

    const input = eurlex_get_cases.input.parse({ case_type: 'ag_opinion' });
    await eurlex_get_cases.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    expect(sparql).toContain('?work cdm:work_has_resource-type ?selectedCaseType .');
    expect(sparql).not.toContain('CONTAINS(STR(?celexNumber), "CC")');
  });

  it('combines a court CELEX filter with a case_type resource-type triple as orthogonal axes', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([
      makeCaseBinding('62013CJ0131', {
        types: 'http://publications.europa.eu/resource/authority/resource-type/JUDG',
      }),
    ]);

    const input = eurlex_get_cases.input.parse({ court: 'CJEU', case_type: 'judgment' });
    await eurlex_get_cases.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    // Court stays a CELEX-letter test (the court letter C); case_type is the resource-type triple.
    expect(admits(sparql, '62013CJ0131')).toBe(true);
    expect(admits(sparql, '62020TJ0022')).toBe(false);
    expect(sparql).toContain(
      '?work cdm:work_has_resource-type <http://publications.europa.eu/resource/authority/resource-type/JUDG> .',
    );
  });

  it('applies offset and limit', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([makeCaseBinding('62013CJ0131')]);

    const input = eurlex_get_cases.input.parse({ offset: 10, limit: 5 });
    const result = await eurlex_get_cases.handler(input, ctx);

    expect(result.offset).toBe(10);
    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    expect(sparql).toContain('LIMIT 6');
    expect(sparql).toContain('OFFSET 10');
  });

  // --- case_number conversion ---

  it('converts C-131/12 to a CELEX match reaching 62012CJ0131 (#2)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([makeCaseBinding('62012CJ0131')]);

    const input = eurlex_get_cases.input.parse({ case_number: 'C-131/12' });
    const result = await eurlex_get_cases.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    // Should search the CELEX layout (year first), not the raw case number
    expect(admits(sparql, '62012CJ0131')).toBe(true);
    expect(sparql).not.toContain('131/12');
    expect(result.query_echo.celex_fragment).toBe('2012C*0131');
    expect(result.query_echo.case_number).toBe('C-131/12');
  });

  it('converts T-22/20 to a CELEX match reaching 62020TJ0022 (#2)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([makeCaseBinding('62020TJ0022')]);

    const input = eurlex_get_cases.input.parse({ case_number: 'T-22/20' });
    await eurlex_get_cases.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    expect(admits(sparql, '62020TJ0022')).toBe(true);
    expect(admits(sparql, '62020CJ0022')).toBe(false);
  });

  it('converts C-25/62 to a CELEX match reaching 61962CJ0025 (#2)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([makeCaseBinding('61962CJ0025')]);

    const input = eurlex_get_cases.input.parse({ case_number: 'C-25/62' });
    await eurlex_get_cases.handler(input, ctx);

    expect(admits(mockQuery.mock.calls[0]?.[0] as string, '61962CJ0025')).toBe(true);
  });

  it('includes query_echo in the response', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([makeCaseBinding('62013CJ0131')]);

    const input = eurlex_get_cases.input.parse({ keyword: 'google', court: 'CJEU' });
    const result = await eurlex_get_cases.handler(input, ctx);

    expect(result.query_echo.keyword).toBe('google');
    expect(result.query_echo.court).toBe('CJEU');
  });

  it('SPARQL uses expression_belongs_to_work path for title', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([makeCaseBinding('62013CJ0131')]);

    const input = eurlex_get_cases.input.parse({ keyword: 'google' });
    await eurlex_get_cases.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    expect(sparql).toContain('cdm:expression_belongs_to_work');
    expect(sparql).toContain('cdm:expression_title');
    expect(sparql).not.toContain('cdm:work_title');
  });

  // --- Empty pages ---

  it('returns an empty first page with a broadening notice when query returns empty bindings', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([]);

    const input = eurlex_get_cases.input.parse({ keyword: 'nonexistent-case-xyz' });
    const result = await eurlex_get_cases.handler(input, ctx);

    expect(result).toMatchObject({ cases: [], total: 0, offset: 0, has_more: false });
    expect(result.next_offset).toBeUndefined();
    expect(getEnrichment(ctx).notice).toContain('keyword=nonexistent-case-xyz');
  });

  it('returns an empty successful page when a non-zero offset is exhausted', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([]);

    const input = eurlex_get_cases.input.parse({ keyword: 'google', offset: 200, limit: 20 });
    const result = await eurlex_get_cases.handler(input, ctx);

    expect(result).toMatchObject({
      cases: [],
      total: 0,
      offset: 200,
      has_more: false,
      query_echo: { keyword: 'google', include_derivative: false },
    });
    expect(result.next_offset).toBeUndefined();
    expect(getEnrichment(ctx).truncated).toBeUndefined();
    expect((eurlex_get_cases.format!(result)[0] as { text: string }).text).toContain(
      '**Has more:** false',
    );
  });

  it('distinguishes an empty later page from a known miss on both surfaces (#315)', async () => {
    mockQuery.mockResolvedValue([]);

    const result = await runToolContract(eurlex_get_cases, {
      keyword: 'google',
      offset: 200,
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      cases: [],
      total: 0,
      offset: 200,
      has_more: false,
      query_echo: { keyword: 'google', include_derivative: false },
    });
    const notice =
      'No rows at offset 200. The results may end before this page or nothing may match. Retry with offset 0.';
    expect(result.structuredContent).toHaveProperty('notice', notice);
    expect(result.structuredContent).not.toHaveProperty('next_offset');
    expect(contentText(result)).toContain(notice);
  });

  // --- Keyword full-text search (issue #17) ---

  it('matches the keyword against the title via the full-text index, not a scan (issue #17)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([
      makeCaseBinding('62013CJ0131', { title: 'Google Spain SL v AEPD' }),
    ]);

    const input = eurlex_get_cases.input.parse({ keyword: 'google spain' });
    await eurlex_get_cases.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    // Multi-word keyword single-quoted as a phrase for the Virtuoso FT index.
    expect(sparql).toContain(`bif:contains "'google spain'"`);
    expect(sparql).toContain('cdm:expression_title ?kwTitle');
    // The old full-scan filter over every candidate title must be gone (#17).
    expect(sparql).not.toContain('CONTAINS(LCASE(COALESCE(STR(?title)');
    // A digit-free keyword is in no CELEX, so no CELEX arm is built (#105).
    expect(sparql).not.toContain('?kwCelex');
  });

  // --- #62: case_number and keyword escaping route through the shared helper ---
  //
  // Both sites hand-rolled a quote-only `.replace(/"/g, '\\"')` with no backslash
  // pass. A value ending in `\` then escaped the closing quote, the literal never
  // terminated, and Virtuoso's raw SP030 compiler error — carrying the internal
  // query text and PREFIX block — reached the client in place of this tool's own
  // empty result. Asserting only on the returned page would pass against the
  // unescaped value too (a mocked query returns its fixture whatever it is
  // handed); the built query text is the discriminating part.

  /**
   * A backslash is not a CELEX character, so since #81 a trailing-backslash
   * case_number is rejected as invalid_case_number before any query is built —
   * no literal reaches CELLAR at all, which closes the #62 leak more tightly than
   * escaping did. The CELEX-character fallback that remains still routes its
   * literal through escapeSparqlLiteral (asserted in the #81 fallback tests).
   */
  it('rejects a trailing-backslash case_number before any CELLAR request (#62, #81)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });

    const input = eurlex_get_cases.input.parse({ case_number: 'ZZ\\' });
    await expect(eurlex_get_cases.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_case_number' },
    });
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('keeps a trailing backslash in the keyword out of the query (#62, #105)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([]);

    const keyword = 'data\\';
    const input = eurlex_get_cases.input.parse({ keyword });
    await expect(eurlex_get_cases.handler(input, ctx)).resolves.toMatchObject({ total: 0 });

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    // A backslash is in no CELEX, so no CELEX arm carries the raw value, and the
    // full-text arm strips it.
    expect(sparql).not.toContain('?kwCelex');
    expect(sparql).not.toContain('data\\');
    expect(sparql).toContain(`bif:contains "'data'"`);
  });

  /**
   * Escaping must stay the LAST step. Flipping it ahead of the `.trim()` is
   * observable: the escape turns a real trailing tab into the two non-whitespace
   * characters `\` + `t`, which a later trim can no longer strip, so a literal
   * `\t` would survive into the query where the trimmed value should be bare.
   * (The `.toLowerCase()` on the keyword arm above is order-inert by contrast —
   * the escape's output alphabet is case-invariant — so only trim can catch this.)
   */
  it('trims the case_number before escaping, not after (#62)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([]);

    // A CELEX-character value with a trailing tab still takes the substring
    // scan (#81, #134), so the trim-then-escape order stays observable there.
    const input = eurlex_get_cases.input.parse({ case_number: '0097\t' });
    await expect(eurlex_get_cases.handler(input, ctx)).resolves.toMatchObject({ total: 0 });

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    expect(sparql).toContain('LCASE("0097")');
    // Escaping first would leave an escaped tab the trim could not remove.
    expect(sparql).not.toContain(String.raw`0097\t`);
  });

  // --- Dedup of multi-resource-type works (issue #14) ---

  it('a multi-resource-type case yields one row listing all type labels', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    // A corrigendum to a judgment carries multiple resource-types; the follow-up
    // returns one row per type, which the row gathers into one label.
    mockQuery.mockResolvedValue([
      makeCaseBinding('62013CJ0131R(01)', {
        date: '2014-05-13',
        types:
          'http://publications.europa.eu/resource/authority/resource-type/JUDG ' +
          'http://publications.europa.eu/resource/authority/resource-type/CORRIGENDUM',
      }),
    ]);

    const input = eurlex_get_cases.input.parse({ keyword: 'google' });
    const result = await eurlex_get_cases.handler(input, ctx);

    expect(result.total).toBe(1);
    expect(result.cases).toHaveLength(1);
    // Both types resolve, de-duplicate, sort, and join: JUDG maps to "Judgment"
    // and CORRIGENDUM to "Corrigendum" (#86), which still sorts first.
    expect(result.cases[0]?.resource_type).toBe('Corrigendum, Judgment');
  });

  it('the limit bounds distinct cases (cap applied after GROUP BY CELEX)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([
      makeCaseBinding('62013CJ0131R(01)', {
        types:
          'http://publications.europa.eu/resource/authority/resource-type/JUDG ' +
          'http://publications.europa.eu/resource/authority/resource-type/CORRIGENDUM',
      }),
      makeCaseBinding('62020TJ0022R(01)', {
        types:
          'http://publications.europa.eu/resource/authority/resource-type/JUDG ' +
          'http://publications.europa.eu/resource/authority/resource-type/CORRIGENDUM',
      }),
    ]);

    const input = eurlex_get_cases.input.parse({ keyword: 'corrigendum', limit: 2 });
    const result = await eurlex_get_cases.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    expect(sparql).toMatch(/GROUP BY \?celexNumber[\s\S]*LIMIT 3/);
    expect(result.total).toBe(2);
    expect(new Set(result.cases.map((c) => c.work_uri)).size).toBe(2);
  });

  it('orders the page by date, then CELEX, so records sharing a date keep one order (#102)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([makeCaseBinding('62024TJ0459', { date: '2026-09-16' })]);

    await eurlex_get_cases.handler(eurlex_get_cases.input.parse({ court: 'GC', offset: 20 }), ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    // The tiebreak is the GROUP BY key: Virtuoso does not sort on the projected
    // SAMPLE alias ?celex, so ordering by it leaves same-date rows unordered.
    expect(sparql).toMatch(
      /\} GROUP BY \?celexNumber ORDER BY DESC\(\?docDate\) \?celexNumber LIMIT 21 OFFSET 20$/,
    );
    expect(sparql).not.toMatch(/ORDER BY[^\n]*\?celex\b/);
  });

  // --- Dedup of same-CELEX duplicate works (issue #21) ---

  it('groups by CELEX (not work) so N distinct cases fill a page of N (issue #21)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([makeCaseBinding('62012CJ0131', { title: 'Google Spain' })]);

    const input = eurlex_get_cases.input.parse({ case_number: 'C-131/12' });
    await eurlex_get_cases.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    // Two distinct work URIs can share one CELEX (a titled judgment + a
    // do_not_index member); grouping by ?work left both rows, so a page of N
    // surfaced fewer than N cases. Grouping by CELEX collapses them.
    expect(sparql).toContain('GROUP BY ?celexNumber');
    expect(sparql).not.toContain('GROUP BY ?work');
    // ?docDate uses SAMPLE, not MAX: a MAX over the ORDER BY DESC(?docDate) column
    // lets Virtuoso pick a date-index TOP-k plan that bypasses the date-range
    // upper-bound FILTER on bare date/court/type searches (no selective graph
    // pattern), surfacing globally-latest cases instead of in-range ones.
    expect(sparql).toContain('SAMPLE(?date)');
    expect(sparql).not.toContain('MAX(?date)');
  });

  it('keeps a titled copy’s title when the canonical work carries none (issue #21)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    const registry: Record<string, FixtureCaseWork[]> = {
      '62012CJ0131': [
        {
          uri: fixtureWork('62012CJ0131', 0),
          canonical: false,
          types: ['JUDG'],
          titles: ['Google Spain SL v AEPD'],
        },
        { uri: canonicalWork('62012CJ0131'), canonical: true, types: ['JUDG'], titles: [] },
      ],
    };
    mockQuery.mockImplementation(async (q: string) =>
      isResolutionQuery(q) ? caseWorkRows(q, registry) : [makeCaseBinding('62012CJ0131')],
    );

    const input = eurlex_get_cases.input.parse({ case_number: 'C-131/12' });
    const result = await eurlex_get_cases.handler(input, ctx);

    expect(result.total).toBe(1);
    expect(result.cases[0]?.work_uri).toBe(canonicalWork('62012CJ0131'));
    expect(result.cases[0]?.title).toBe('Google Spain SL v AEPD');
  });

  it('returns an untitled case with its work_uri and no title fields (issue #21)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([
      makeCaseBinding('61962CJ0025', {
        workUri: 'http://publications.europa.eu/resource/cellar/old-untitled-case',
      }),
    ]);

    const input = eurlex_get_cases.input.parse({ case_number: 'C-25/62' });
    const result = await eurlex_get_cases.handler(input, ctx);

    expect(result.cases[0]).toEqual({
      work_uri: 'http://publications.europa.eu/resource/cellar/old-untitled-case',
      celex_number: '61962CJ0025',
    });
  });

  // --- Empty-string optional filters from form clients (issue #15) ---

  it('accepts "" for every constrained optional filter and runs unfiltered', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([makeCaseBinding('62013CJ0131')]);

    const input = eurlex_get_cases.input.parse({
      keyword: 'google',
      court: '',
      case_type: '',
      date_from: '',
      date_to: '',
    });
    const result = await eurlex_get_cases.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    // No court/case_type/date clauses from blank filters (sector-6 filter remains).
    expect(sparql).not.toContain('"TJ"');
    expect(sparql).not.toContain('xsd:date');
    expect(result.query_echo.court).toBeUndefined();
    expect(result.query_echo.case_type).toBeUndefined();
    expect(result.query_echo.date_from).toBeUndefined();
    expect(result.query_echo.keyword).toBe('google');
  });

  it('keeps the format constraint for non-empty filter values', () => {
    expect(() => eurlex_get_cases.input.parse({ court: 'SUPREME' })).toThrow();
    expect(() => eurlex_get_cases.input.parse({ case_type: 'appeal' })).toThrow();
    expect(() => eurlex_get_cases.input.parse({ date_from: '2016' })).toThrow();
    expect(() => eurlex_get_cases.input.parse({ limit: 10_001 })).toThrow();
    expect(() => eurlex_get_cases.input.parse({ offset: -1 })).toThrow();
  });

  // --- Whitespace-only keyword normalization (issue #25) ---

  it('omits a whitespace-only keyword from the echo and browses on the sector-6 bound (issue #25)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([makeCaseBinding('62024TJ0591', { date: '2026-07-01' })]);

    const input = eurlex_get_cases.input.parse({ keyword: '   ', limit: 3 });
    const result = await eurlex_get_cases.handler(input, ctx);

    // get_cases always carries the sector-6 filter, so a bare browse of recent case
    // law is valid — no no-filter guard. The blank keyword adds no clause or echo key.
    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    expect(sparql).toContain('STRSTARTS(STR(?celexNumber), "6")');
    expect(sparql).not.toContain('bif:contains');
    expect(result.query_echo.keyword).toBeUndefined();
    expect(result.total).toBe(1);
  });

  it('echoes the trimmed keyword, not the raw padded value (issue #25)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([makeCaseBinding('62013CJ0131')]);

    const input = eurlex_get_cases.input.parse({ keyword: '  google  ' });
    const result = await eurlex_get_cases.handler(input, ctx);

    expect(result.query_echo.keyword).toBe('google');
  });

  // --- #72: proven continuation ---

  it('does not disclose continuation for an exactly-full final page', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([makeCaseBinding('62013CJ0131'), makeCaseBinding('62020TJ0022')]);

    const input = eurlex_get_cases.input.parse({ keyword: 'x', limit: 2 });
    const result = await eurlex_get_cases.handler(input, ctx);

    expect(result.cases).toHaveLength(2);
    expect(result.has_more).toBe(false);
    expect(result.next_offset).toBeUndefined();
    expect(getEnrichment(ctx).truncated).toBeUndefined();
  });

  it('returns one-row continuation proof without exposing the sentinel row', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([
      makeCaseBinding('62013CJ0131'),
      makeCaseBinding('62020TJ0022'),
      makeCaseBinding('62024CJ0001'),
    ]);

    const input = eurlex_get_cases.input.parse({ keyword: 'x', limit: 2 });
    const result = await eurlex_get_cases.handler(input, ctx);

    expect(result.cases).toHaveLength(2);
    expect(result.has_more).toBe(true);
    expect(result.next_offset).toBe(2);
    expect(mockQuery.mock.calls[0]?.[0]).toContain('LIMIT 3');
    expect(getEnrichment(ctx)).toMatchObject({ truncated: true, shown: 2, cap: 2 });
    const text = (eurlex_get_cases.format!(result)[0] as { text: string }).text;
    expect(text).toContain('**Has more:** true');
    expect(text).toContain('**Next offset:** 2');
  });

  it('uses the service ceiling as the effective page size when it is lower than limit', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockMaxResults = 2;
    mockQuery.mockResolvedValue([
      makeCaseBinding('62013CJ0131'),
      makeCaseBinding('62020TJ0022'),
      makeCaseBinding('62024CJ0001'),
    ]);

    const input = eurlex_get_cases.input.parse({ keyword: 'x', limit: 100 });
    const result = await eurlex_get_cases.handler(input, ctx);

    expect(result.cases).toHaveLength(2);
    expect(result.has_more).toBe(true);
    expect(result.next_offset).toBe(2);
    expect(mockQuery.mock.calls[0]?.[0]).toContain('LIMIT 3');
    expect(getEnrichment(ctx)).toMatchObject({ truncated: true, shown: 2, cap: 2 });
  });

  it('does not disclose continuation when the page is short of the limit', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([makeCaseBinding('62013CJ0131')]);

    const input = eurlex_get_cases.input.parse({ keyword: 'x', limit: 2 });
    const result = await eurlex_get_cases.handler(input, ctx);

    expect(result.has_more).toBe(false);
    expect(result.next_offset).toBeUndefined();
    expect(getEnrichment(ctx).truncated).toBeUndefined();
  });

  // --- #44: derivative sector-6 records excluded on the untyped/default path ---

  it('excludes derivative resource-types on the untyped/default path (issue #44)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([
      makeCaseBinding('62014CJ0362', {
        types: 'http://publications.europa.eu/resource/authority/resource-type/JUDG',
      }),
    ]);

    const input = eurlex_get_cases.input.parse({ keyword: 'schrems' });
    await eurlex_get_cases.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    // A single FILTER NOT EXISTS drops any work carrying a derivative case-law type,
    // so derivative notices/abstracts/summaries can't crowd primary cases off the page.
    expect(sparql).toContain('FILTER NOT EXISTS');
    expect(sparql).toContain('cdm:work_has_resource-type ?derivativeType');
    expect(sparql).toContain('resource-type/INFO_JUDICIAL');
    expect(sparql).toContain('resource-type/INFO_JUR>');
    expect(sparql).toContain('resource-type/ABSTRACT_JUR');
    expect(sparql).toContain('resource-type/SUM_JUR');
  });

  it('include_derivative:true re-admits derivative records with human-readable labels (issue #44)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([
      makeCaseBinding('62021CA0446', {
        types: 'http://publications.europa.eu/resource/authority/resource-type/INFO_JUDICIAL',
      }),
    ]);

    const input = eurlex_get_cases.input.parse({ keyword: 'schrems', include_derivative: true });
    const result = await eurlex_get_cases.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    // Opting in skips the exclusion entirely.
    expect(sparql).not.toContain('FILTER NOT EXISTS');
    // The re-admitted derivative row resolves its type to a label, not a raw code.
    expect(result.cases[0]?.celex_number).toBe('62021CA0446');
    expect(result.cases[0]?.resource_type).toBe('Judicial Information Notice');
  });

  it('a case_type filter needs no derivative exclusion — its resource-type triple already excludes them (issue #44)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([
      makeCaseBinding('62014CJ0362', {
        types: 'http://publications.europa.eu/resource/authority/resource-type/JUDG',
      }),
    ]);

    const input = eurlex_get_cases.input.parse({ keyword: 'schrems', case_type: 'judgment' });
    await eurlex_get_cases.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    expect(sparql).not.toContain('FILTER NOT EXISTS');
    expect(sparql).toContain(
      '?work cdm:work_has_resource-type <http://publications.europa.eu/resource/authority/resource-type/JUDG> .',
    );
  });

  it('keeps type-less older cases on the default path — the exclusion never drops them (issue #44)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    // An older case whose work carries no resource type (the follow-up binds no ?type).
    mockQuery.mockResolvedValue([makeCaseBinding('61962CJ0026', { date: '1963-02-05' })]);

    const input = eurlex_get_cases.input.parse({ keyword: 'van gend' });
    const result = await eurlex_get_cases.handler(input, ctx);

    // The exclusion is a server-side FILTER NOT EXISTS (a type-less work carries none
    // of the derivative types, so recall is preserved), and the handler never
    // client-side-drops a type-less row: the case still surfaces.
    expect(result.total).toBe(1);
    expect(result.cases[0]?.celex_number).toBe('61962CJ0026');
    expect(result.cases[0]?.resource_type).toBeUndefined();
  });

  // --- #55: standalone corrigenda excluded on the untyped/default path ---

  it('excludes standalone CORRIGENDUM works on the untyped/default path (issue #55)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([
      makeCaseBinding('62014CJ0362', {
        types: 'http://publications.europa.eu/resource/authority/resource-type/JUDG',
      }),
    ]);

    const input = eurlex_get_cases.input.parse({ keyword: 'corrigendum' });
    await eurlex_get_cases.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    // A standalone corrigendum (CELEX …R(nn)) is a derivative correction record, not a
    // primary case, so the default FILTER NOT EXISTS must drop the CORRIGENDUM type
    // alongside the notice/abstract/summary types — it is absent from the list pre-fix.
    expect(sparql).toContain('FILTER NOT EXISTS');
    expect(sparql).toContain('resource-type/CORRIGENDUM');
  });

  it('include_derivative:true re-admits a standalone corrigendum with resolved labels (issue #55)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    // A sector-6 corrigendum carries CORRIGENDUM alongside INFO_JUDICIAL (the live shape).
    mockQuery.mockResolvedValue([
      makeCaseBinding('62026TN0267R(01)', {
        date: '2026-07-13',
        types:
          'http://publications.europa.eu/resource/authority/resource-type/CORRIGENDUM ' +
          'http://publications.europa.eu/resource/authority/resource-type/INFO_JUDICIAL',
      }),
    ]);

    const input = eurlex_get_cases.input.parse({
      keyword: 'corrigendum',
      include_derivative: true,
    });
    const result = await eurlex_get_cases.handler(input, ctx);

    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    // Opting in skips the exclusion entirely, so the corrigendum is returned with both
    // type labels resolved — CORRIGENDUM among them since #86 (it still sorts first).
    expect(sparql).not.toContain('FILTER NOT EXISTS');
    expect(result.cases[0]?.celex_number).toBe('62026TN0267R(01)');
    expect(result.cases[0]?.resource_type).toBe('Corrigendum, Judicial Information Notice');
  });

  // --- #57: include_derivative echoed in query_echo after the default is applied ---

  it('echoes the effective include_derivative:false in query_echo and content[] on a default call (issue #57)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([makeCaseBinding('62013CJ0131')]);

    const input = eurlex_get_cases.input.parse({ keyword: 'google' });
    const result = await eurlex_get_cases.handler(input, ctx);

    // The false default still shapes which records can appear, so it must be echoed
    // even though the caller never supplied it — pre-fix query_echo omits it entirely.
    expect(result.query_echo.include_derivative).toBe(false);
    // structuredContent ↔ content[] parity: the flag surfaces in the filter summary.
    const text = (eurlex_get_cases.format!(result)[0] as { text: string }).text;
    expect(text).toContain('include_derivative=false');
  });

  it('echoes include_derivative:true in query_echo and content[] when the caller opts in (issue #57)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([makeCaseBinding('62026TN0267R(01)')]);

    // Mirrors the live-HTTP repro from #57: pre-fix this echoed only `keyword`.
    const input = eurlex_get_cases.input.parse({
      keyword: 'Corrigendum',
      include_derivative: true,
      limit: 1,
    });
    const result = await eurlex_get_cases.handler(input, ctx);

    expect(result.query_echo.include_derivative).toBe(true);
    expect(result.query_echo.keyword).toBe('Corrigendum');
    const text = (eurlex_get_cases.format!(result)[0] as { text: string }).text;
    expect(text).toContain('include_derivative=true');
  });

  // --- Format ---

  it('format renders celex, date, type label, and title', () => {
    const output = {
      cases: [
        {
          work_uri: 'http://publications.europa.eu/resource/cellar/google-spain',
          celex_number: '62013CJ0131',
          date: '2014-05-13',
          title: 'Google Spain SL v AEPD',
          resource_type: 'Judgment',
        },
      ],
      total: 1,
      offset: 0,
      has_more: false,
      query_echo: { keyword: 'google', include_derivative: false },
    };
    const blocks = eurlex_get_cases.format!(output);
    expect(blocks[0]?.type).toBe('text');
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('62013CJ0131');
    expect(text).toContain('Google Spain SL v AEPD');
    expect(text).toContain('2014-05-13');
    expect(text).toContain('Judgment');
    expect(text).toContain('keyword="google"');
    expect(text).toContain('**Has more:** false');
  });

  it('format handles sparse case (no title or type)', () => {
    const output = {
      cases: [
        {
          work_uri: 'http://publications.europa.eu/resource/cellar/sparse-case',
          celex_number: '62020TJ0001',
        },
      ],
      total: 1,
      offset: 0,
      has_more: false,
      query_echo: { include_derivative: false },
    };
    const blocks = eurlex_get_cases.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('62020TJ0001');
  });

  // --- #40: case title parsed into structured fields ---

  it('parses a #-delimited case title into structured fields, dropping the raw title on a complete parse', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    const rawTitle =
      'Judgment of the Court (Grand Chamber) of 10 February 2026.#WhatsApp Ireland Ltd v European Data Protection Board.#Appeal – Protection of natural persons – Regulation (EU) 2016/679.#Case C-97/23 P.';
    mockQuery.mockResolvedValue([
      makeCaseBinding('62023CJ0097', {
        date: '2026-02-10',
        title: rawTitle,
        types: 'http://publications.europa.eu/resource/authority/resource-type/JUDG',
      }),
    ]);

    const input = eurlex_get_cases.input.parse({ keyword: 'data protection' });
    const result = await eurlex_get_cases.handler(input, ctx);

    const c = result.cases[0];
    // Every segment landed in a field and the title is dated as the row is (#116).
    expect(c).not.toHaveProperty('title');
    expect(c?.formation).toBe('Grand Chamber');
    expect(c?.display_title).toBe('WhatsApp Ireland Ltd v European Data Protection Board.');
    expect(c?.parties).toBe('WhatsApp Ireland Ltd v European Data Protection Board.');
    expect(c?.case_reference).toBe('Case C-97/23 P.');
    expect(c?.subject_matter).toContain('Protection of natural persons');
  });

  it('leaves structured title fields unset for a sparse AG-opinion title', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    const rawTitle = 'Opinion of Advocate General Kokott delivered on 2 July 2026.###';
    mockQuery.mockResolvedValue([
      makeCaseBinding('62025CC0383', {
        date: '2026-07-02',
        title: rawTitle,
        types: 'http://publications.europa.eu/resource/authority/resource-type/OPIN_AG',
      }),
    ]);

    const input = eurlex_get_cases.input.parse({ case_type: 'ag_opinion' });
    const result = await eurlex_get_cases.handler(input, ctx);

    const c = result.cases[0];
    // The descriptor is the only segment, and it parses: the raw title adds nothing.
    expect(c).not.toHaveProperty('title');
    expect(c?.advocate_general).toBe('Kokott');
    // The parties/subject/reference segments are empty — none is fabricated.
    expect(c?.parties).toBeUndefined();
    expect(c?.subject_matter).toBeUndefined();
    expect(c?.case_reference).toBeUndefined();
    // The display title still resolves to the clean AG descriptor.
    expect(c?.display_title).toBe('Opinion of Advocate General Kokott delivered on 2 July 2026.');
  });

  it('keeps a plain (non-"#") title as-is with no structured fields', async () => {
    const ctx = createMockContext({ errors: eurlex_get_cases.errors });
    mockQuery.mockResolvedValue([
      makeCaseBinding('62013CJ0131', { title: 'Google Spain SL v AEPD' }),
    ]);

    const input = eurlex_get_cases.input.parse({ keyword: 'google' });
    const result = await eurlex_get_cases.handler(input, ctx);

    const c = result.cases[0];
    expect(c?.title).toBe('Google Spain SL v AEPD');
    expect(c?.display_title).toBeUndefined();
    expect(c?.parties).toBeUndefined();
    expect(c?.case_reference).toBeUndefined();
  });

  it('format renders the clean display title, subject matter, and case reference (issue #40)', () => {
    const output = {
      cases: [
        {
          work_uri: 'http://publications.europa.eu/resource/cellar/whatsapp',
          celex_number: '62023CJ0097',
          date: '2026-02-10',
          resource_type: 'Judgment',
          title:
            'Judgment of the Court of 10 February 2026.#WhatsApp Ireland Ltd v European Data Protection Board.#Appeal – Protection of natural persons.#Case C-97/23 P.',
          display_title: 'WhatsApp Ireland Ltd v European Data Protection Board.',
          parties: 'WhatsApp Ireland Ltd v European Data Protection Board.',
          subject_matter: 'Appeal – Protection of natural persons.',
          case_reference: 'Case C-97/23 P.',
        },
      ],
      total: 1,
      offset: 0,
      has_more: false,
      query_echo: { case_type: 'judgment', include_derivative: false },
    };
    const blocks = eurlex_get_cases.format!(output);
    const text = (blocks[0] as { text: string }).text;
    // Heading uses the clean display title, not the raw "#"-delimited string.
    expect(text).toContain('62023CJ0097 — WhatsApp Ireland Ltd v European Data Protection Board.');
    const headingLine = text.split('\n').find((l) => l.startsWith('### '));
    expect(headingLine).not.toContain('#Appeal');
    // The parties are the heading, so no Parties line repeats them (#116).
    expect(text).not.toContain('**Parties:**');
    expect(text).toContain('**Subject matter:** Appeal – Protection of natural persons.');
    expect(text).toContain('**Case reference:** Case C-97/23 P.');
    // The full raw title stays available as a labelled line (format parity).
    expect(text).toContain('**Full title:** Judgment of the Court of 10 February 2026.#WhatsApp');
  });

  // --- #116: formation, referring court, AG; raw title only when unparsed ---

  describe('parsed case fields and the complete-parse title rule (#116)', () => {
    const JUDG = 'http://publications.europa.eu/resource/authority/resource-type/JUDG';
    const OPIN_AG = 'http://publications.europa.eu/resource/authority/resource-type/OPIN_AG';
    const PARTIES =
      'Google Spain SL and Google Inc. v Agencia Española de Protección de Datos (AEPD) and Mario Costeja González.';
    const SUBJECT =
      'Personal data — Protection of individuals with regard to the processing of such data — Directive 95/46/EC — Articles 7 and 8.';
    const TAIL = `#${PARTIES}#Request for a preliminary ruling from the Audiencia Nacional.#${SUBJECT}#Case C‑131/12.`;
    const USDAW =
      'Advocate General’s Opinion - 5 February 2015#USDAW and Wilson#Case C-80/14#Advocate General: Wahl';
    const SPACENET =
      'Judgment of the Court (Grand Chamber) of 20 September 2022.#Bundesrepublik Deutschland v SpaceNet AG.#Requests for a preliminary ruling from the Bundesverwaltungsgericht.#Reference for a preliminary ruling – Processing of personal data.#Joined Cases C-793/19 and C-794/19.';
    const PLAIN = 'Opinion of Advocate General Cruz Villalón delivered on 8 September 2015.';
    const UNNAMED =
      'Opinion of Mr Advocate General delivered on 26 February 1985.#Murri Frères v Commission of the European Communities.#Case 33/82.';
    const EXTRACTS =
      'Judgment of the General Court (Eighth Chamber) of 15 September 2016 (Extracts).#Italian Republic v European Commission.#Rules on languages — Notices of open competition.#Cases T-353/14 and T-17/15.';

    /** The C-131/12 page as CELLAR returns it: the judgment and the AG opinion. */
    const googleSpainPage = () => [
      makeCaseBinding('62012CJ0131', {
        date: '2014-05-13',
        ecli: 'ECLI:EU:C:2014:317',
        types: JUDG,
        title: `Judgment of the Court (Grand Chamber), 13 May 2014.${TAIL}`,
      }),
      makeCaseBinding('62012CC0131', {
        date: '2013-06-25',
        ecli: 'ECLI:EU:C:2013:424',
        types: OPIN_AG,
        title: `Opinion of Advocate General Jääskinen delivered on 25 June 2013.${TAIL}`,
      }),
    ];

    it('returns the C-131/12 judgment row as parsed fields with no raw title, on both surfaces', async () => {
      mockQuery.mockResolvedValue(googleSpainPage());

      const result = await runToolContract(eurlex_get_cases, { case_number: 'C-131/12' });

      expect(result.isError).toBeFalsy();
      const structured = eurlex_get_cases.output.parse(result.structuredContent);
      const [judgment, opinion] = structured.cases;
      const { work_uri: _workUri, ...judgmentFields } = judgment ?? { work_uri: '' };
      expect(judgmentFields).toEqual({
        celex_number: '62012CJ0131',
        ecli: 'ECLI:EU:C:2014:317',
        resource_type: 'Judgment',
        date: '2014-05-13',
        formation: 'Grand Chamber',
        display_title: PARTIES,
        parties: PARTIES,
        referring_court: 'Audiencia Nacional',
        subject_matter: SUBJECT,
        case_reference: 'Case C‑131/12.',
      });
      expect(opinion).toMatchObject({
        advocate_general: 'Jääskinen',
        referring_court: 'Audiencia Nacional',
      });
      expect(opinion).not.toHaveProperty('title');
      expect(opinion).not.toHaveProperty('formation');

      const text = contentText(result);
      expect(text).toContain(`### 62012CJ0131 — ${PARTIES}`);
      expect(text).toContain('**Formation:** Grand Chamber');
      expect(text).toContain('**Advocate General:** Jääskinen');
      expect(text).toContain('**Referring court:** Audiencia Nacional');
      expect(text).toContain(`**Subject matter:** ${SUBJECT}`);
      expect(text).not.toContain('**Full title:**');
      expect(text).not.toContain('**Parties:**');
    });

    it.each([
      ['an opinion title naming no one', '61982CC0033(01)', '1985-02-26', UNNAMED],
      ['a leading date that differs from the row date', '62019CJ0793', '2022-10-27', SPACENET],
      ['a title with no "#"', '62014CC0489', '2015-09-08', PLAIN],
      ['a judgment published by extracts', '62014TJ0353', '2016-09-15', EXTRACTS],
    ])('keeps the raw title on both surfaces for %s', async (_label, celex, date, title) => {
      mockQuery.mockResolvedValue([makeCaseBinding(celex, { date, title })]);

      const result = await runToolContract(eurlex_get_cases, { keyword: 'test' });

      const structured = eurlex_get_cases.output.parse(result.structuredContent);
      expect(structured.cases[0]?.title).toBe(title);
      expect(contentText(result)).toContain(`**Full title:** ${title}`);
    });

    // #261: an AG View, and an opinion naming its Advocate General in the last segment.
    it.each([
      [
        '62012CP0370',
        '2012-10-26',
        'View of Advocate General Kokott delivered on 26\u00a0October 2012.#Thomas Pringle v Government of Ireland and Others.#Reference for a preliminary ruling from the Supreme Court.#Stability mechanism for the Member States whose currency is the euro.#Case C‑370/12.',
        'Kokott',
        'Thomas Pringle v Government of Ireland and Others.',
      ],
      ['62014CC0080', '2015-02-05', USDAW, 'Wahl', 'USDAW and Wilson'],
    ])(
      'names the Advocate General of %s and drops its raw title, on both surfaces',
      async (celex, date, title, advocateGeneral, parties) => {
        mockQuery.mockResolvedValue([makeCaseBinding(celex, { date, title })]);

        const result = await runToolContract(eurlex_get_cases, { keyword: 'test' });

        const [row] = eurlex_get_cases.output.parse(result.structuredContent).cases;
        expect(row).toMatchObject({ advocate_general: advocateGeneral, display_title: parties });
        expect(row).not.toHaveProperty('title');
        expect(contentText(result)).toContain(`### ${celex} — ${parties}`);
        expect(contentText(result)).toContain(`**Advocate General:** ${advocateGeneral}`);
        expect(contentText(result)).not.toContain('**Full title:**');
      },
    );

    it('names the Advocate General of a title with no "#", beside the raw title', async () => {
      mockQuery.mockResolvedValue([
        makeCaseBinding('62014CC0489', { date: '2015-09-08', title: PLAIN }),
      ]);

      const result = await runToolContract(eurlex_get_cases, { keyword: 'test' });

      const [row] = eurlex_get_cases.output.parse(result.structuredContent).cases;
      expect(row).toMatchObject({ advocate_general: 'Cruz Villalón', title: PLAIN });
      expect(contentText(result)).toContain('**Advocate General:** Cruz Villalón');
    });

    it('reads a joined-case reference and keeps the keyword segment as subject matter', async () => {
      mockQuery.mockResolvedValue([
        makeCaseBinding('62019CJ0793', { date: '2022-09-20', title: SPACENET, types: JUDG }),
      ]);

      const result = await eurlex_get_cases.handler(
        eurlex_get_cases.input.parse({ keyword: 'SpaceNet' }),
        createMockContext({ errors: eurlex_get_cases.errors }),
      );

      expect(result.cases[0]).toMatchObject({
        case_reference: 'Joined Cases C-793/19 and C-794/19.',
        referring_court: 'Bundesverwaltungsgericht',
        subject_matter: 'Reference for a preliminary ruling – Processing of personal data.',
      });
      expect(result.cases[0]).not.toHaveProperty('title');
    });

    it('keeps the Parties line when the heading is not the parties', () => {
      const blocks = eurlex_get_cases.format!({
        cases: [
          {
            work_uri: 'http://publications.europa.eu/resource/cellar/usdaw',
            celex_number: '62014CC0080',
            title: USDAW,
            parties: 'USDAW and Wilson',
          },
        ],
        total: 1,
        offset: 0,
        has_more: false,
        query_echo: { include_derivative: false },
      });
      const text = (blocks[0] as { text: string }).text;
      expect(text).toContain(`### 62014CC0080 — ${USDAW}`);
      expect(text).toContain('**Parties:** USDAW and Wilson');
    });

    it('carries exactly these row fields, the optional title facts and case-law facts included', () => {
      const row = eurlex_get_cases.output.shape.cases.element;
      expect(Object.keys(row.shape).sort()).toEqual(
        [
          'advocate_general',
          'case_reference',
          'celex_number',
          'date',
          'display_title',
          'ecli',
          'formation',
          'parties',
          'referring_court',
          'resource_type',
          'subject_matter',
          'title',
          'work_uri',
          // #178: CELLAR's case-law facts, read from the resolved work.
          'countries',
          'procedure_types',
          'subjects',
          'procedure_languages',
          // #237: the appeals against it and the rulings that declared it void or confirmed it.
          'appeals',
          'declared_void_by',
          'confirmed_by',
        ].sort(),
      );
      for (const field of [
        'formation',
        'referring_court',
        'advocate_general',
        'title',
        'countries',
        'procedure_types',
        'subjects',
        'procedure_languages',
        'appeals',
        'declared_void_by',
        'confirmed_by',
      ] as const) {
        expect(row.shape[field].safeParse(undefined).success).toBe(true);
      }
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
      const ctx = createMockContext({ errors: eurlex_get_cases.errors });

      const input = eurlex_get_cases.input.parse({ date_from: value, limit: 1 });
      const err = await Promise.resolve(eurlex_get_cases.handler(input, ctx)).catch(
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
      const ctx = createMockContext({ errors: eurlex_get_cases.errors });

      const input = eurlex_get_cases.input.parse({ date_to: '2026-13-01', limit: 1 });
      const err = await Promise.resolve(eurlex_get_cases.handler(input, ctx)).catch(
        (e: unknown) => e,
      );

      expect(err).toMatchObject({ data: { reason: 'invalid_date_range' } });
      expect((err as { message: string }).message).toContain('date_to');
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('accepts the leap day 2024-02-29 and builds its filter clause', async () => {
      const ctx = createMockContext({ errors: eurlex_get_cases.errors });
      mockQuery.mockResolvedValue([makeCaseBinding('62024CJ0629')]);

      const input = eurlex_get_cases.input.parse({ date_from: '2024-02-29', limit: 1 });
      await eurlex_get_cases.handler(input, ctx);

      expect(mockQuery.mock.calls[0]?.[0] as string).toContain('"2024-02-29"^^xsd:date');
    });

    it('names the expected date shape when the schema rejects a malformed date', () => {
      // The shape gate fires before the handler, so its own message is the only
      // guidance the caller gets — a bare "Invalid string" leaves them guessing.
      const parsed = eurlex_get_cases.input.safeParse({ date_to: '2016-5-4', limit: 1 });
      expect(parsed.success).toBe(false);
      expect(JSON.stringify(parsed.error?.issues)).toContain(
        'date_to must be a calendar date in YYYY-MM-DD form, zero-padded (e.g. 2016-05-04).',
      );
    });

    it('rejects an inverted range and says so', async () => {
      const ctx = createMockContext({ errors: eurlex_get_cases.errors });

      const input = eurlex_get_cases.input.parse({
        date_from: '2020-12-31',
        date_to: '2020-01-01',
        limit: 1,
      });
      const err = await Promise.resolve(eurlex_get_cases.handler(input, ctx)).catch(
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
      const ctx = createMockContext({ errors: eurlex_get_cases.errors });
      mockQuery.mockResolvedValue([makeCaseBinding('62024CJ0629')]);

      const input = eurlex_get_cases.input.parse({
        date_from: '2020-01-01',
        date_to: '2020-01-01',
        limit: 1,
      });
      await eurlex_get_cases.handler(input, ctx);

      const sparql = mockQuery.mock.calls[0]?.[0] as string;
      expect(sparql).toContain('FILTER(?date >= "2020-01-01"^^xsd:date)');
      expect(sparql).toContain('FILTER(?date <= "2020-01-01"^^xsd:date)');
    });

    it('leaves date_to alone as a valid single-bound filter', async () => {
      const ctx = createMockContext({ errors: eurlex_get_cases.errors });
      mockQuery.mockResolvedValue([makeCaseBinding('62024CJ0629')]);

      const input = eurlex_get_cases.input.parse({ date_to: '2020-01-01', limit: 1 });
      const result = await eurlex_get_cases.handler(input, ctx);

      const sparql = mockQuery.mock.calls[0]?.[0] as string;
      expect(sparql).toContain('FILTER(?date <= "2020-01-01"^^xsd:date)');
      // Its only lower bound is the floor under every stored date (#159).
      expect(sparql.match(/FILTER\(\?date >= "([^"]+)"/g)).toEqual([
        'FILTER(?date >= "1000-01-01"',
      ]);
      expect(result.query_echo.date_to).toBe('2020-01-01');
      expect(result.query_echo.date_from).toBeUndefined();
    });

    it('runs no calendar check on blank date fields, which stay out of the echo', async () => {
      const ctx = createMockContext({ errors: eurlex_get_cases.errors });
      mockQuery.mockResolvedValue([makeCaseBinding('62024CJ0629')]);

      const input = eurlex_get_cases.input.parse({
        keyword: 'competition',
        date_from: '',
        date_to: '',
      });
      const result = await eurlex_get_cases.handler(input, ctx);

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
      expect(() => eurlex_get_cases.input.parse({ date_from: value })).toThrow();
      expect(() => eurlex_get_cases.input.parse({ date_to: value })).toThrow();
    });

    /**
     * Both public surfaces must carry the diagnosis: Claude Code reads
     * structuredContent, Claude Desktop reads content[]. Driving the definition
     * through the real handler factory is what proves the pair, rather than
     * inspecting the thrown error alone.
     */
    it('reaches the caller on both content[] and structuredContent.error', async () => {
      const result = await runToolContract(eurlex_get_cases, { date_from: '2026-99-99', limit: 1 });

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

  // --- #81: case_number reaches every record the court files under that number ---

  describe('case_number matching (#81)', () => {
    async function queryFor(input: Record<string, unknown>): Promise<{
      sparql: string;
      result: Awaited<ReturnType<typeof eurlex_get_cases.handler>>;
    }> {
      const ctx = createMockContext({ errors: eurlex_get_cases.errors });
      mockQuery.mockResolvedValue([makeCaseBinding('62023CJ0097')]);
      const result = await eurlex_get_cases.handler(eurlex_get_cases.input.parse(input), ctx);
      return { sparql: mockQuery.mock.calls[0]?.[0] as string, result };
    }

    it('reaches the judgment, AG opinion, and every order filed under C-97/23', async () => {
      const { sparql, result } = await queryFor({ case_number: 'C-97/23' });

      for (const celex of C_97_23_PRIMARY) expect(admits(sparql, celex), celex).toBe(true);
      // The derivative exclusion stays on by default; notice letters are not even
      // admitted by the CELEX match unless include_derivative opens that path.
      expect(admits(sparql, '62023CA0097')).toBe(false);
      expect(admits(sparql, '62023CN0097')).toBe(false);
      expect(sparql).toContain('FILTER NOT EXISTS');
      for (const celex of T_97_23_RECORDS) expect(admits(sparql, celex), celex).toBe(false);
      expect(result.query_echo.celex_fragment).toBe('2023C*0097');
    });

    it('adds the notices and abstracts under include_derivative', async () => {
      const { sparql } = await queryFor({ case_number: 'C-97/23', include_derivative: true });

      for (const celex of [...C_97_23_PRIMARY, ...C_97_23_DERIVATIVE]) {
        expect(admits(sparql, celex), celex).toBe(true);
      }
      expect(sparql).not.toContain('FILTER NOT EXISTS');
      for (const celex of T_97_23_RECORDS) expect(admits(sparql, celex), celex).toBe(false);
    });

    it.each([
      ['order', 'ORDER'],
      ['ag_opinion', 'OPIN_AG'],
      ['judgment', 'JUDG'],
    ])(
      'keeps case_type %s narrowing by resource type alongside the widened match',
      async (caseType, typeCode) => {
        const { sparql } = await queryFor({ case_number: 'C-97/23', case_type: caseType });

        // The CELEX match no longer pins the judgment letters, so case_type can reach
        // the orders and opinions; the resource-type triple does the narrowing.
        for (const celex of C_97_23_PRIMARY) expect(admits(sparql, celex), celex).toBe(true);
        expect(sparql).toContain(`resource-type/${typeCode}>`);
        expect(sparql).toContain(
          caseType === 'ag_opinion'
            ? '?work cdm:work_has_resource-type ?selectedCaseType .'
            : `?work cdm:work_has_resource-type <http://publications.europa.eu/resource/authority/resource-type/${typeCode}> .`,
        );
      },
    );

    it.each([
      ['General Court', 'T-97/23', '2023T*0097', ['62023TJ0097', '62023TJ0097_INF']],
      ['Civil Service Tribunal', 'F-12/05', '2005F*0012', ['62005FJ0012', '62005FO0012']],
    ])('reaches %s records for %s', async (_label, caseNumber, fragment, reached) => {
      const { sparql, result } = await queryFor({ case_number: caseNumber });

      for (const celex of reached) expect(admits(sparql, celex), celex).toBe(true);
      expect(result.query_echo.celex_fragment).toBe(fragment);
    });

    it('keeps the General Court letter set to the types that court files', async () => {
      const { sparql } = await queryFor({ case_number: 'T-643/24' });

      expect(admits(sparql, '62024TC0643')).toBe(true);
      expect(admits(sparql, '62024TT0643')).toBe(true);
      // CP/CS/CD are Court of Justice letters; the General Court files none of them.
      expect(admits(sparql, '62024TP0643')).toBe(false);
      expect(admits(sparql, '62024CJ0643')).toBe(false);
    });

    it('does not reach numbered Opinions or Rulings whose CELEX collides with a case number', async () => {
      const { sparql } = await queryFor({ case_number: 'C-2/13' });

      expect(admits(sparql, '62013CJ0002')).toBe(true);
      // Opinion 2/13 is 62013CV0002 — a different proceeding, numbered "Opinion 2/13".
      for (const letter of ['V', 'U', 'G', 'X']) {
        expect(admits(sparql, `62013C${letter}0002`), letter).toBe(false);
      }
    });

    it.each([
      ['a trailing appeal suffix', 'C-97/23 P'],
      ['the full case_reference form', 'Case C-97/23 P.'],
      ['a lowercase prefix', 'c-97/23'],
      ['a four-digit year', 'C-97/2023'],
      ['a suffix with no space', 'C-97/23P'],
      ['a non-breaking hyphen (U+2011)', 'Case C‑97/23 P.'],
      ['a hyphen (U+2010)', 'C‐97/23'],
      ['a figure dash (U+2012)', 'C‒97/23'],
      ['an en dash (U+2013)', 'C–97/23'],
      ['an em dash (U+2014)', 'C—97/23'],
      ['a horizontal bar (U+2015)', 'C―97/23'],
      ['a minus sign (U+2212)', 'C−97/23'],
    ])('parses %s', async (_label, caseNumber) => {
      const { sparql, result } = await queryFor({ case_number: caseNumber });

      expect(result.query_echo.celex_fragment).toBe('2023C*0097');
      expect(result.query_echo.case_number).toBe(caseNumber);
      expect(admits(sparql, '62023CO0097(02)')).toBe(true);
    });

    it.each([
      'P',
      'R',
      'R II',
      'PPU',
      'RENV',
      'DEP',
      'P-DEP',
      'REC',
      'P-R',
      'AJ',
      'REV',
      'SA',
      'RX',
      'OP',
      'INT',
      'INTP',
      'TO',
    ])('accepts and ignores the procedural suffix %s', async (suffix) => {
      const { result } = await queryFor({ case_number: `T-125/03 ${suffix}` });
      expect(result.query_echo.celex_fragment).toBe('2003T*0125');
    });

    it.each(['P', 'R II', 'P-DEP', 'P-R', 'INTP'])(
      'accepts the procedural suffix %s followed by a trailing "."',
      async (suffix) => {
        const { result } = await queryFor({ case_number: `Case T-125/03 ${suffix}.` });
        expect(result.query_echo.celex_fragment).toBe('2003T*0125');
      },
    );

    it.each([
      ['Case 26/62.', '1962C*0026', '61962CJ0026'],
      ['Case 133-73.', '1973C*0133', '61973CJ0133'],
      ['26/1962', '1962C*0026', '61962CJ0026'],
      ['53/53', '1953C*0053', '61953CJ0053'],
      ['1/88', '1988C*0001', '61988CO0001'],
    ])(
      'reads the prefix-less %s as a Court of Justice case',
      async (caseNumber, fragment, celex) => {
        const { sparql, result } = await queryFor({ case_number: caseNumber });

        expect(result.query_echo.celex_fragment).toBe(fragment);
        expect(admits(sparql, celex)).toBe(true);
      },
    );

    it.each([
      ['a prefix-less number with a post-1988 year', '97/23'],
      ['a prefix-less number dated 1989', '1/89'],
      ['a prefix-less number dated 1952', '1/52'],
      ['a prefix-less four-digit year outside the range', 'Case 26/1989.'],
      ['a space in place of the prefix hyphen', 'C 97-23 x/y'],
      ['a plural joined-case reference', 'Cases T-683/22 to T-688/22'],
      ['two joined cases', 'C-131/12 and C-132/12'],
      ['a comma-separated pair', 'C-131/12, C-132/12'],
      ['a range under one prefix', 'T-683/22 to T-688/22'],
      ['a second number without its prefix', 'C-131/12 and 132/12'],
      ['two joined appeals', 'C-97/23 P and C-98/23 P'],
      ['a joined pre-1989 pair', 'Case 26/62 and 27/62.'],
      ['a joined pre-1989 pair written with hyphens', 'Case 133-73 and 134-73.'],
      ['a trailing backslash', 'ZZ\\'],
      ['a hyphenated non-case string', 'ZZ-1'],
      ['whitespace inside a CELEX-like string', '2023 CJ 0097'],
    ])(
      'rejects %s with invalid_case_number before any CELLAR request',
      async (_label, caseNumber) => {
        const ctx = createMockContext({ errors: eurlex_get_cases.errors });

        const input = eurlex_get_cases.input.parse({ case_number: caseNumber });
        const err = await Promise.resolve(eurlex_get_cases.handler(input, ctx)).catch(
          (e: unknown) => e,
        );

        expect(err).toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'invalid_case_number' },
        });
        expect((err as { message: string }).message).toContain(caseNumber);
        expect(mockQuery).not.toHaveBeenCalled();
      },
    );

    it('asks for the court prefix when an unprefixed year is outside 1953–1988', async () => {
      const ctx = createMockContext({ errors: eurlex_get_cases.errors });

      const input = eurlex_get_cases.input.parse({ case_number: '97/23' });
      const err = await Promise.resolve(eurlex_get_cases.handler(input, ctx)).catch(
        (e: unknown) => e,
      );

      expect((err as { message: string }).message).toMatch(/C-, T-, or F- prefix/);
    });

    it('says a joined-case value names more than one case, and to pass one per call', async () => {
      const result = await runToolContract(eurlex_get_cases, {
        case_number: 'C-131/12 and C-132/12',
      });

      expect(result.isError).toBe(true);
      const structured = result.structuredContent as {
        error?: { message?: string; data?: { reason?: string; recovery?: { hint?: string } } };
      };
      expect(structured.error?.data?.reason).toBe('invalid_case_number');
      expect(structured.error?.message).toMatch(/more than one case/);
      expect(structured.error?.data?.recovery?.hint).toMatch(/one case number per call/);
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('carries the accepted format to content[] and structuredContent.error', async () => {
      const result = await runToolContract(eurlex_get_cases, { case_number: '97/23' });

      expect(result.isError).toBe(true);
      const structured = result.structuredContent as {
        error?: { code?: number; data?: { reason?: string; recovery?: { hint?: string } } };
      };
      expect(structured.error?.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(structured.error?.data?.reason).toBe('invalid_case_number');
      const hint = structured.error?.data?.recovery?.hint ?? '';
      expect(hint).toContain('C-{number}/{year}');
      const text = result.content
        .map((block) => (block as { text?: string }).text ?? '')
        .join('\n');
      expect(text).toContain('97/23');
      expect(text).toContain(hint);
    });

    /**
     * Characterization: a value made only of CELEX characters whose opening could sit
     * anywhere in a sector-6 CELEX keeps the escaped, case-insensitive substring scan
     * of every CELEX literal (#134). The FILTER line is asserted whole so any drift in
     * the scan is caught; `C0097` is also the tail of `62023CC0097`, so a prefix term
     * `'C0097*'` would lose that record.
     */
    it.each([
      '12CJ0131',
      '013CJ0131',
      '0131',
      '2013C',
      'J0131',
      'C0097',
      'RES',
      'cj',
      '32016R0679',
      '(01)',
      '_RES',
    ])(
      'keeps the CELEX substring scan byte-identical for %s, whose opening could sit anywhere in a CELEX',
      async (caseNumber) => {
        const { sparql, result } = await queryFor({ case_number: caseNumber });

        expect(sparql).toContain(
          `FILTER(CONTAINS(LCASE(STR(?celexNumber)), LCASE("${escapeSparqlLiteral(caseNumber)}")))`,
        );
        expect(sparql).not.toContain('?celexNumber bif:contains');
        expect(result.query_echo.celex_fragment).toBeUndefined();
        expect(result.query_echo.case_number).toBe(caseNumber);
      },
    );

    it('keeps HEAD-parseable three-digit years reaching what they reached before', async () => {
      // "C-131/012" parsed before #81 and matched the CELEX substring "12CJ0131".
      const { sparql } = await queryFor({ case_number: 'C-131/012' });
      expect(admits(sparql, '62012CJ0131')).toBe(true);
    });

    /**
     * The parser runs over caller-sized text, so its cost must stay linear. Each
     * adversarial shape is timed at 80k characters (best of five, in CPU time, so
     * a loaded machine cannot fail it) against an absolute ceiling a linear parse
     * clears by orders of magnitude and a quadratic one (billions of steps at this
     * size) cannot.
     */
    describe('parser cost on adversarial input', { timeout: CPU_TIMED_TEST_TIMEOUT_MS }, () => {
      it.each([
        ['a repeated prefix', (n: number) => 'Case C-'.repeat(Math.ceil(n / 7)).slice(0, n)],
        ['digits with no year', (n: number) => `C-${'1'.repeat(n)}`],
        ['a prefix-less number with no year', (n: number) => '1'.repeat(n)],
        ['a long suffix', (n: number) => `C-97/23 ${'P'.repeat(n)}`],
        ['repeated hyphen-number pairs', (n: number) => '1-'.repeat(Math.ceil(n / 2)).slice(0, n)],
        ['a "Case" lead-in with a long run of spaces', (n: number) => `Case${' '.repeat(n)}x`],
        ['a digit run before a one-digit year', (n: number) => `${'1'.repeat(n)}/1`],
        ['a digit run after the year', (n: number) => `C-97/23 ${'1'.repeat(n)}`],
        [
          'alternating digits and spaces after the year',
          (n: number) => `C-97/23 ${'1 '.repeat(Math.ceil(n / 2))}`,
        ],
      ])('stays linear for %s', async (_label, build) => {
        mockQuery.mockResolvedValue([makeCaseBinding('62023CJ0097')]);
        const input = eurlex_get_cases.input.parse({ case_number: build(80_000) });
        const best = await bestCpuMs(() =>
          Promise.resolve(
            eurlex_get_cases.handler(input, createMockContext({ errors: eurlex_get_cases.errors })),
          ).catch(() => undefined),
        );
        expect(best).toBeLessThan(250);
      });
    });
  });

  // --- #91: the court filter keys on the CELEX court letter ---

  describe('court filter (#91)', () => {
    async function courtQuery(input: Record<string, unknown>): Promise<string> {
      const ctx = createMockContext({ errors: eurlex_get_cases.errors });
      mockQuery.mockResolvedValue([makeCaseBinding('62024TC0643')]);
      await eurlex_get_cases.handler(eurlex_get_cases.input.parse(input), ctx);
      // The grouped search, past a CELEX keyword's exact-match lookup (#105).
      return mockQuery.mock.calls
        .map((c) => c[0] as string)
        .find((q) => q.includes('GROUP BY ?celexNumber')) as string;
    }

    const COURT_OF_JUSTICE = [
      '62013CV0002',
      '62023CC0097',
      '62019CP0001',
      '62020CS0003',
      '62015CX0001',
      '62023CN0097',
    ];
    const GENERAL_COURT = [
      '62024TC0643',
      '62024TC0589',
      '62021TT0001',
      '62023TJ0097',
      '62023TA0097',
    ];
    const CIVIL_SERVICE_TRIBUNAL = ['62005FJ0012', '62010FO0001'];

    it('CJEU reaches every Court of Justice record and no General Court or Tribunal record', async () => {
      const sparql = await courtQuery({ court: 'CJEU' });

      for (const celex of COURT_OF_JUSTICE) expect(admits(sparql, celex), celex).toBe(true);
      for (const celex of [...GENERAL_COURT, ...CIVIL_SERVICE_TRIBUNAL]) {
        expect(admits(sparql, celex), celex).toBe(false);
      }
    });

    it('GC reaches every General Court record and no Court of Justice or Tribunal record', async () => {
      const sparql = await courtQuery({ court: 'GC' });

      for (const celex of GENERAL_COURT) expect(admits(sparql, celex), celex).toBe(true);
      for (const celex of [...COURT_OF_JUSTICE, ...CIVIL_SERVICE_TRIBUNAL]) {
        expect(admits(sparql, celex), celex).toBe(false);
      }
    });

    it('GC with case_type ag_opinion reaches the General Court AG opinions', async () => {
      const sparql = await courtQuery({ court: 'GC', case_type: 'ag_opinion' });

      expect(admits(sparql, '62024TC0643')).toBe(true);
      expect(sparql).toContain('?work cdm:work_has_resource-type ?selectedCaseType .');
    });

    it('CJEU with a CELEX keyword reaches Opinion 2/13', async () => {
      const sparql = await courtQuery({ court: 'CJEU', keyword: '62013CV0002' });
      expect(admits(sparql, '62013CV0002')).toBe(true);
    });

    it('a case number and a court compose: C-97/23 under GC reaches nothing', async () => {
      const sparql = await courtQuery({ court: 'GC', case_number: 'C-97/23' });
      for (const celex of [...C_97_23_PRIMARY, ...T_97_23_RECORDS]) {
        expect(admits(sparql, celex), celex).toBe(false);
      }
    });

    it('states the court letter each value selects', () => {
      const description = eurlex_get_cases.input.shape.court.description ?? '';
      expect(description).toContain('CJEU (C)');
      expect(description).toContain('GC (T)');
    });
  });

  // --- #84: each row carries its ECLI ---

  describe('ECLI per row (#84)', () => {
    it('reads the ECLI in the page’s work resolution, with no extra round trip', async () => {
      const ctx = createMockContext({ errors: eurlex_get_cases.errors });
      mockQuery.mockResolvedValue([makeCaseBinding('62023CJ0097', { ecli: 'ECLI:EU:C:2026:81' })]);

      const result = await eurlex_get_cases.handler(
        eurlex_get_cases.input.parse({ case_number: 'C-97/23' }),
        ctx,
      );

      // The search, then the page's work resolution (#97), which also reads the ECLI,
      // then the resolved works' case-law facts (#178).
      expect(mockQuery).toHaveBeenCalledTimes(3);
      expect(mockQuery.mock.calls[0]?.[0] as string).not.toContain('case-law_ecli');
      expect(mockQuery.mock.calls[1]?.[0] as string).toContain(
        'OPTIONAL { ?work cdm:case-law_ecli ?ecli . }',
      );
      expect(isCaseLawFactsQuery(mockQuery.mock.calls[2]?.[0] as string)).toBe(true);
      expect(result.cases[0]?.ecli).toBe('ECLI:EU:C:2026:81');
    });

    it('returns each primary record’s ECLI and omits it on a notice row, on both surfaces', async () => {
      mockQuery.mockResolvedValue([
        makeCaseBinding('62023CJ0097', {
          ecli: 'ECLI:EU:C:2026:81',
          types: 'http://publications.europa.eu/resource/authority/resource-type/JUDG',
        }),
        makeCaseBinding('62023CO0097(01)', {
          ecli: 'ECLI:EU:C:2023:609',
          types: 'http://publications.europa.eu/resource/authority/resource-type/ORDER',
        }),
        makeCaseBinding('62023CN0097', {
          types: 'http://publications.europa.eu/resource/authority/resource-type/INFO_JUDICIAL',
        }),
      ]);

      const result = await runToolContract(eurlex_get_cases, {
        case_number: 'C-97/23',
        include_derivative: true,
      });

      expect(result.isError).toBeFalsy();
      const structured = eurlex_get_cases.output.parse(result.structuredContent);
      expect(structured.cases.map((c) => [c.celex_number, c.ecli])).toEqual([
        ['62023CJ0097', 'ECLI:EU:C:2026:81'],
        ['62023CO0097(01)', 'ECLI:EU:C:2023:609'],
        ['62023CN0097', undefined],
      ]);
      expect('ecli' in (structured.cases[2] ?? {})).toBe(false);

      const text = result.content
        .map((block) => (block as { text?: string }).text ?? '')
        .join('\n');
      expect(text).toContain('**ECLI:** ECLI:EU:C:2026:81');
      expect(text).toContain('**ECLI:** ECLI:EU:C:2023:609');
      const noticeSection = text.slice(text.indexOf('### 62023CN0097'));
      expect(noticeSection).not.toContain('**ECLI:**');
    });
  });

  // --- #97: a row's work_uri is its CELEX's canonical work ---

  describe('row work_uri for a CELEX held by several works (#97)', () => {
    const T181_ALIAS = fixtureWork('62022TJ0181', 2);

    /** The grouped page as CELLAR returns it, then the fixture works on resolution. */
    const fakeCellar = (page: Binding[]) =>
      mockQuery.mockImplementation(async (q: string) =>
        q.includes('GROUP BY ?celexNumber') ? page : celexWorkRows(q),
      );

    it('resolves the T-181/22 row to the canonical work, not its copy or _EXT alias', async () => {
      fakeCellar([makeCaseBinding('62022TJ0181')]);

      const result = await runToolContract(eurlex_get_cases, { case_number: 'T-181/22' });

      const structured = eurlex_get_cases.output.parse(result.structuredContent);
      expect(structured.cases[0]?.work_uri).toBe(canonicalWork('62022TJ0181'));
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain(`**Work URI:** ${canonicalWork('62022TJ0181')}`);
      expect(text).not.toContain(T181_ALIAS);
    });

    it('resolves a whole page through one follow-up VALUES query', async () => {
      fakeCellar([makeCaseBinding('62022TJ0181'), makeCaseBinding('62012CJ0131')]);

      const input = eurlex_get_cases.input.parse({ keyword: 'test', limit: 2 });
      const result = await eurlex_get_cases.handler(
        input,
        createMockContext({ errors: eurlex_get_cases.errors }),
      );

      expect(result.cases.map((c) => c.work_uri)).toEqual([
        canonicalWork('62022TJ0181'),
        canonicalWork('62012CJ0131'),
      ]);
      // The facts query's appeals arm also follows owl:sameAs (#237), so the resolution
      // query is told by its VALUES ?celexNumber list.
      const resolution = mockQuery.mock.calls.map((c) => c[0] as string).filter(isResolutionQuery);
      expect(resolution).toHaveLength(1);
      expect(resolution[0]).toContain(
        'VALUES ?celexNumber { "62022TJ0181"^^xsd:string "62012CJ0131"^^xsd:string }',
      );
    });

    it('sends no resolution query for an empty page past the end', async () => {
      fakeCellar([]);

      const input = eurlex_get_cases.input.parse({ keyword: 'test', offset: 500 });
      const result = await eurlex_get_cases.handler(
        input,
        createMockContext({ errors: eurlex_get_cases.errors }),
      );

      expect(result.cases).toEqual([]);
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });
  });

  // --- #146: a row's title, types, and ECLI are its resolved work's ---

  describe('row fields from the resolved work (#146)', () => {
    const TYPE = 'http://publications.europa.eu/resource/authority/resource-type/';
    const ctx = () => createMockContext({ errors: eurlex_get_cases.errors });

    /** The canonical work of a {@link CASE_LAW_WORKS} CELEX, or its copy. */
    const caseWork = (celex: string, canonical: boolean): FixtureCaseWork => {
      const work = CASE_LAW_WORKS[celex]?.find((w) => w.canonical === canonical);
      if (!work) throw new Error(`No fixture work for ${celex}`);
      return work;
    };
    const canonical = (celex: string) => caseWork(celex, true);
    const copyTitle = (celex: string) => caseWork(celex, false).titles.join('');

    /**
     * The search page carrying, beside each CELEX and date, the title, types, and ECLI
     * the former grouped query aggregated across every work of the CELEX — a copy's
     * title, and the union of both works' types. None of them may reach a row.
     */
    const aggregatedPage = () => [
      makeCaseBinding('62018TJ0207', {
        date: '2020-12-16',
        types: `${TYPE}JUDG ${TYPE}JUDG_EXTRACT`,
        title: copyTitle('62018TJ0207'),
      }),
      makeCaseBinding('62019CC0470', {
        date: '2020-12-03',
        types: `${TYPE}OPIN_AG`,
        title: copyTitle('62019CC0470'),
      }),
      makeCaseBinding('62018CJ0311', {
        date: '2020-07-16',
        types: `${TYPE}JUDG`,
        title: copyTitle('62018CJ0311'),
      }),
    ];

    it('parses Schrems II, an AG opinion, and an extracts judgment from their canonical works, on both surfaces', async () => {
      mockQuery.mockImplementation(async (q: string) =>
        isResolutionQuery(q) ? caseWorkRows(q) : aggregatedPage(),
      );

      const result = await runToolContract(eurlex_get_cases, {
        date_from: '2020-01-01',
        date_to: '2020-12-31',
      });

      expect(result.isError).toBeFalsy();
      const { cases } = eurlex_get_cases.output.parse(result.structuredContent);
      const [plastics, opinion, schrems] = cases;
      expect(cases.map((c) => [c.celex_number, c.date, c.work_uri])).toEqual([
        ['62018TJ0207', '2020-12-16', canonical('62018TJ0207').uri],
        ['62019CC0470', '2020-12-03', canonical('62019CC0470').uri],
        ['62018CJ0311', '2020-07-16', canonical('62018CJ0311').uri],
      ]);
      expect(schrems).toMatchObject({
        referring_court: 'High Court (Ireland)',
        parties: 'Data Protection Commissioner v Facebook Ireland Limited and Maximillian Schrems.',
        case_reference: 'Case C-311/18.',
      });
      expect(opinion).toMatchObject({
        advocate_general: 'Bobek',
        parties:
          'Friends of the Irish Environment Ltd v Commissioner for Environmental Information.',
        referring_court: 'High Court (Irlande)',
        case_reference: 'Case C-470/19.',
        ecli: 'ECLI:EU:C:2020:986',
      });
      expect(opinion).not.toHaveProperty('title');
      expect(plastics?.resource_type).toBe('Judgment');

      const text = contentText(result);
      expect(text).toContain('**Referring court:** High Court (Ireland)');
      expect(text).toContain('**Advocate General:** Bobek');
      expect(text).not.toContain('**Full title:** Opinion of Advocate General Bobek');
      expect(text).not.toContain('Judgment (Extracts)');
    });

    /**
     * One page across the resolution rule's cases. Each CELEX lists a copy first;
     * the copies carry the lexically greatest title and the lowest ECLI, so a row that
     * read any copy would show it.
     */
    const RULES: Record<string, FixtureCaseWork[]> = {
      // Two titles on the canonical work: the lexically greatest.
      '62020CJ0001': [
        { uri: `${CELLAR}c1-copy`, canonical: false, types: ['JUDG'], titles: ['Zeta copy'] },
        {
          uri: `${CELLAR}c1-main`,
          canonical: true,
          types: ['JUDG'],
          titles: ['Alpha main', 'Beta main'],
        },
      ],
      // An untitled canonical work: another work's title (#21).
      '62020CJ0002': [
        { uri: `${CELLAR}c2-copy`, canonical: false, types: ['JUDG'], titles: ['Copy title'] },
        { uri: `${CELLAR}c2-main`, canonical: true, types: ['JUDG'], titles: [] },
      ],
      // No ECLI on the canonical work: the lowest any work of the CELEX carries.
      '62020CJ0003': [
        { uri: `${CELLAR}c3-a`, canonical: false, types: [], titles: [], ecli: 'ECLI:EU:C:2020:9' },
        {
          uri: `${CELLAR}c3-b`,
          canonical: false,
          types: [],
          titles: [],
          ecli: 'ECLI:EU:C:2020:10',
        },
        { uri: `${CELLAR}c3-main`, canonical: true, types: ['JUDG'], titles: [] },
      ],
      // The canonical work's own ECLI over a copy's lower one; its types alone.
      '62020CJ0004': [
        {
          uri: `${CELLAR}c4-copy`,
          canonical: false,
          types: ['JUDG_EXTRACT'],
          titles: [],
          ecli: 'ECLI:EU:C:2020:1',
        },
        {
          uri: `${CELLAR}c4-main`,
          canonical: true,
          types: ['JUDG', 'CORRIGENDUM'],
          titles: [],
          ecli: 'ECLI:EU:C:2020:5',
        },
      ],
      // No work carries the alias: the lowest work URI, and its fields alone.
      '62020CJ0005': [
        { uri: `${CELLAR}c5-b`, canonical: false, types: ['ORDER'], titles: ['Zeta b'] },
        { uri: `${CELLAR}c5-a`, canonical: false, types: ['JUDG'], titles: ['Alpha a'] },
      ],
    };

    it('takes each field from the resolved work, falling back only for a missing title or ECLI', async () => {
      const celexes = Object.keys(RULES);
      mockQuery.mockImplementation(async (q: string) =>
        isResolutionQuery(q)
          ? caseWorkRows(q, RULES)
          : celexes.map((celex) =>
              makeCaseBinding(celex, { date: '2020-05-05', title: 'Page title' }),
            ),
      );

      const result = await eurlex_get_cases.handler(eurlex_get_cases.input.parse({}), ctx());

      expect(
        result.cases.map((c) => ({
          celex: c.celex_number,
          work: c.work_uri,
          title: c.title,
          ecli: c.ecli,
          type: c.resource_type,
        })),
      ).toEqual([
        {
          celex: '62020CJ0001',
          work: `${CELLAR}c1-main`,
          title: 'Beta main',
          ecli: undefined,
          type: 'Judgment',
        },
        {
          celex: '62020CJ0002',
          work: `${CELLAR}c2-main`,
          title: 'Copy title',
          ecli: undefined,
          type: 'Judgment',
        },
        {
          celex: '62020CJ0003',
          work: `${CELLAR}c3-main`,
          title: undefined,
          ecli: 'ECLI:EU:C:2020:10',
          type: 'Judgment',
        },
        {
          celex: '62020CJ0004',
          work: `${CELLAR}c4-main`,
          title: undefined,
          ecli: 'ECLI:EU:C:2020:5',
          type: 'Corrigendum, Judgment',
        },
        {
          celex: '62020CJ0005',
          work: `${CELLAR}c5-a`,
          title: 'Alpha a',
          ecli: undefined,
          type: 'Judgment',
        },
      ]);
    });

    it.each([
      ['no filter', {}],
      ['a date range', { date_from: '2020-01-01', date_to: '2020-12-31' }],
      ['a keyword and a date bound', { keyword: 'data protection', date_from: '2020-01-01' }],
      ['a case type', { case_type: 'judgment' }],
    ])(
      'sends a search for CELEX and date alone, then one follow-up for the fields, with %s',
      async (_label, input) => {
        mockQuery.mockImplementation(async (q: string) =>
          isResolutionQuery(q) ? caseWorkRows(q) : aggregatedPage(),
        );

        await eurlex_get_cases.handler(eurlex_get_cases.input.parse(input), ctx());

        // The third query reads the resolved works' case-law facts (#178).
        expect(mockQuery).toHaveBeenCalledTimes(3);
        const [search, followUp, facts] = mockQuery.mock.calls.map((c) => c[0] as string);
        expect(isCaseLawFactsQuery(facts ?? '')).toBe(true);
        expect(search).toMatch(
          /^\nSELECT\n {2}\(SAMPLE\(\?celexNumber\) AS \?celex\)\n {2}\(SAMPLE\(\?date\) AS \?docDate\)\n {2}\(SAMPLE\(\?work\) AS \?pageWork\) WHERE \{/,
        );
        expect(search).toMatch(
          /\} GROUP BY \?celexNumber ORDER BY DESC\(\?docDate\) \?celexNumber LIMIT 21 OFFSET 0$/,
        );
        for (const absent of [
          '?type',
          '?title',
          'case-law_ecli',
          '?pageDate',
          'FILTER EXISTS',
          'MAX(',
        ]) {
          expect(search).not.toContain(absent);
        }
        expect(followUp).toMatch(
          /^\nSELECT \?celexNumber \?work \?canonicalAlias \?type \?ecli \?title \?doNotIndex WHERE \{/,
        );
        expect(followUp).toContain(
          'VALUES ?celexNumber { "62018TJ0207"^^xsd:string "62019CC0470"^^xsd:string "62018CJ0311"^^xsd:string }',
        );
        for (const pattern of [
          'OPTIONAL { ?work cdm:do_not_index ?doNotIndex . }',
          'OPTIONAL { ?work cdm:work_has_resource-type ?type . }',
          'OPTIONAL { ?work cdm:case-law_ecli ?ecli . }',
          `?expr cdm:expression_uses_language <http://publications.europa.eu/resource/authority/language/ENG> .\n    ?expr cdm:expression_title ?title .`,
        ]) {
          expect(followUp).toContain(pattern);
        }
        expect(followUp).not.toMatch(/GROUP BY|LIMIT/);
      },
    );

    it('serves a page CELEX the follow-up returns no work for under the work the search sampled, on both surfaces', async () => {
      const sampledWork = `${CELLAR}62020CJ0999-sampled`;
      mockQuery.mockImplementation(async (q: string) =>
        isResolutionQuery(q)
          ? caseWorkRows(q)
          : [
              ...aggregatedPage(),
              {
                celex: { type: 'literal', value: '62020CJ0999' },
                docDate: { type: 'literal', value: '2020-05-05' },
                pageWork: { type: 'uri', value: sampledWork },
              },
            ],
      );

      const result = await runToolContract(eurlex_get_cases, {});

      expect(result.isError).toBeFalsy();
      const { cases } = eurlex_get_cases.output.parse(result.structuredContent);
      expect(cases.map((c) => c.celex_number)).toEqual([
        '62018TJ0207',
        '62019CC0470',
        '62018CJ0311',
        '62020CJ0999',
      ]);
      expect(cases[3]).toEqual({
        work_uri: sampledWork,
        celex_number: '62020CJ0999',
        date: '2020-05-05',
      });
      expect(cases[2]?.work_uri).toBe(canonical('62018CJ0311').uri);
      const text = contentText(result);
      expect(text).toContain('### 62020CJ0999');
      expect(text).toContain(`**Work URI:** ${sampledWork}`);
    });
  });

  // --- #98, #146: the search pages CELEX keys alone, with or without a date bound ---

  describe('date-bounded search (#98, #146)', () => {
    async function searchQuery(input: Record<string, unknown>): Promise<string> {
      mockQuery.mockResolvedValue([makeCaseBinding('62023TJ0097', { date: '2024-03-15' })]);
      await eurlex_get_cases.handler(
        eurlex_get_cases.input.parse(input),
        createMockContext({ errors: eurlex_get_cases.errors }),
      );
      return mockQuery.mock.calls[0]?.[0] as string;
    }

    it.each([
      ['both bounds', { date_from: '2024-03-01', date_to: '2024-03-31' }],
      ['date_from alone', { date_from: '2024-03-01' }],
      ['date_to alone', { date_to: '2019-06-30' }],
    ])('pages one grouped query by CELEX and date, with %s', async (_label, dates) => {
      const sparql = await searchQuery({ ...dates, offset: 20 });

      // One level: the page keys carry the total order and the LIMIT, with no
      // subquery and nothing left to aggregate around it.
      expect(sparql.match(/\bSELECT\b/g)).toHaveLength(1);
      expect(sparql).toMatch(
        /\} GROUP BY \?celexNumber ORDER BY DESC\(\?docDate\) \?celexNumber LIMIT 21 OFFSET 20$/,
      );
      // No MAX over the ordered date (the Virtuoso TOP-k plan that drops the upper bound).
      expect(sparql).toContain('(SAMPLE(?date) AS ?docDate)');
      expect(sparql).not.toMatch(/MAX\(/);
      expect(sparql).not.toContain('?pageDate');
    });

    it('bounds a date_to-only search below, ahead of date_to (#159)', async () => {
      mockQuery.mockResolvedValue([makeCaseBinding('62008TJ0439', { date: '2010-12-01' })]);
      const result = await runToolContract(eurlex_get_cases, {
        keyword: 'privacy',
        date_to: '2010-12-31',
      });
      const sparql = mockQuery.mock.calls[0]?.[0] as string;
      const floor = 'FILTER(?date >= "1000-01-01"^^xsd:date)';

      // CELLAR drops full-text matches under an open-below date range; the floor
      // sits below every stored date.
      expect(sparql.match(/FILTER\(\?date >= /g)).toHaveLength(1);
      expect(sparql.indexOf(floor)).toBeGreaterThan(-1);
      expect(sparql.indexOf(floor)).toBeLessThan(
        sparql.indexOf('FILTER(?date <= "2010-12-31"^^xsd:date)'),
      );
      const { query_echo } = eurlex_get_cases.output.parse(result.structuredContent);
      expect(query_echo).not.toHaveProperty('date_from');
      expect(query_echo.date_to).toBe('2010-12-31');
    });

    it.each([
      ['date_from alone', { date_from: '2015-01-01' }],
      ['a closed range', { date_from: '2004-01-01', date_to: '2010-12-31' }],
    ])('adds no floor with %s (#159)', async (_label, dates) => {
      const sparql = await searchQuery({ keyword: 'privacy', ...dates });

      expect(sparql).not.toContain('1000-01-01');
      expect(sparql).toContain(`FILTER(?date >= "${dates.date_from}"^^xsd:date)`);
    });

    it('sends the same form for a search with no date bound', async () => {
      const bounded = await searchQuery({ court: 'GC', date_from: '2024-03-01', offset: 20 });
      mockQuery.mockReset();
      const unbounded = await searchQuery({ court: 'GC', offset: 20 });

      expect(unbounded).toBe(bounded.replace('\n  FILTER(?date >= "2024-03-01"^^xsd:date)', ''));
    });

    it('matches every filter in the one query, joining the keyword once', async () => {
      const sparql = await searchQuery({
        case_number: 'T-97/23',
        court: 'GC',
        case_type: 'judgment',
        keyword: 'Bayer',
        date_from: '2024-01-01',
        date_to: '2024-12-31',
      });

      expect(sparql).toContain(
        '?work cdm:work_has_resource-type <http://publications.europa.eu/resource/authority/resource-type/JUDG> .',
      );
      expect(sparql).toContain('FILTER(?date >= "2024-01-01"^^xsd:date)');
      expect(sparql).toContain('FILTER(?date <= "2024-12-31"^^xsd:date)');
      expect(sparql.match(/\?kwTitle bif:contains "'Bayer'"/g)).toHaveLength(1);
      expect(sparql).not.toContain('FILTER EXISTS');
      expect(admits(sparql, '62023TJ0097')).toBe(true);
      expect(admits(sparql, '62023CJ0097')).toBe(false);
    });

    it('keeps the derivative exclusion, and drops it under include_derivative', async () => {
      expect(await searchQuery({ date_from: '2026-09-01' })).toContain('FILTER NOT EXISTS');

      mockQuery.mockReset();
      expect(
        await searchQuery({ date_from: '2026-09-01', include_derivative: true }),
      ).not.toContain('FILTER NOT EXISTS');
    });

    it('proves continuation from the search’s extra row, on both surfaces', async () => {
      mockQuery.mockResolvedValue([
        makeCaseBinding('62024CJ0200', { date: '2024-03-20' }),
        makeCaseBinding('62024CJ0100', { date: '2024-03-10' }),
        makeCaseBinding('62024CJ0050', { date: '2024-03-05' }),
      ]);

      const result = await runToolContract(eurlex_get_cases, {
        date_from: '2024-03-01',
        date_to: '2024-03-31',
        limit: 2,
        offset: 4,
      });

      expect(mockQuery.mock.calls[0]?.[0] as string).toMatch(/LIMIT 3 OFFSET 4$/);
      const structured = eurlex_get_cases.output.parse(result.structuredContent);
      expect(structured.cases.map((c) => [c.celex_number, c.date])).toEqual([
        ['62024CJ0200', '2024-03-20'],
        ['62024CJ0100', '2024-03-10'],
      ]);
      expect(structured).toMatchObject({ total: 2, offset: 4, has_more: true, next_offset: 6 });
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain('**Has more:** true');
      expect(text).toContain('**Next offset:** 6');
      expect(text).not.toContain('62024CJ0050');
    });

    it('clamps the page to the service ceiling', async () => {
      mockMaxResults = 2;
      const sparql = await searchQuery({ date_from: '2024-03-01', limit: 100 });

      expect(sparql).toMatch(/LIMIT 3 OFFSET 0$/);
      expect(sparql.match(/\bLIMIT\b/g)).toHaveLength(1);
    });

    it('preserves the empty page shape for first and later date searches', async () => {
      mockQuery.mockResolvedValue([]);
      const dates = { date_from: '2024-03-01', date_to: '2024-03-31' };

      const firstCtx = createMockContext({ errors: eurlex_get_cases.errors });
      const first = await eurlex_get_cases.handler(eurlex_get_cases.input.parse(dates), firstCtx);
      expect(first).toMatchObject({ cases: [], total: 0, offset: 0, has_more: false });
      expect(first.next_offset).toBeUndefined();
      expect(getEnrichment(firstCtx).notice).toContain('date_from=2024-03-01');

      const past = await eurlex_get_cases.handler(
        eurlex_get_cases.input.parse({ ...dates, offset: 400 }),
        createMockContext({ errors: eurlex_get_cases.errors }),
      );
      expect(past).toMatchObject({ cases: [], total: 0, has_more: false });
      expect(past.next_offset).toBeUndefined();
    });
  });

  // --- #112: an empty first page is an empty page, not an error ---

  describe('empty first page (#112)', () => {
    it('returns an empty page with a notice on both surfaces', async () => {
      mockQuery.mockResolvedValue([]);

      const result = await runToolContract(eurlex_get_cases, { keyword: 'zzqxunmatchablephrase' });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({
        cases: [],
        total: 0,
        offset: 0,
        has_more: false,
        query_echo: { keyword: 'zzqxunmatchablephrase', include_derivative: false },
      });
      expect(structured).not.toHaveProperty('next_offset');
      expect(structured).not.toHaveProperty('truncated');
      const notice = structured.notice as string;
      // It names the one filter the call set (#186).
      expect(notice).toBe(
        'No case law records matched the search criteria (keyword=zzqxunmatchablephrase, include_derivative=false). Broaden the search by trying a different keyword. An unaccented keyword misses names spelled with accents: retry with the accented spelling if there is one (Österreichische Post, not Osterreichische Post).',
      );

      const text = contentText(result);
      expect(text).toContain(`> ${notice}`);
      expect(text).toContain('**Has more:** false');
      expect(text).not.toContain('**Next offset:**');
    });

    it('returns an empty page from a date-bounded search, with no follow-up', async () => {
      mockQuery.mockResolvedValue([]);

      const result = await runToolContract(eurlex_get_cases, {
        case_number: 'C-9999/24',
        date_from: '2024-03-01',
      });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({
        cases: [],
        total: 0,
        has_more: false,
        query_echo: { case_number: 'C-9999/24', celex_fragment: '2024C*9999' },
      });
      expect(structured.notice).toContain('celex_fragment=2024C*9999');
      // The fragment's `*` is data on both surfaces: it neither ends the filter
      // summary's emphasis nor opens any in the notice.
      const read = readCommonMark(contentText(result));
      expect(read).toContain(
        '⟨em⟩Filters: case_number="C-9999/24", celex_fragment="2024C*9999", include_derivative=false, date_from="2024-03-01"⟨/em⟩',
      );
      expect(read).toContain(
        `⟨blockquote_open⟩\n\n${structured.notice as string}\n\n⟨blockquote_close⟩`,
      );
      expect(mockQuery.mock.calls[0]?.[0]).toContain('FILTER(?date >= "2024-03-01"^^xsd:date)');
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });

    it('names the next offset in the notice of a page with more rows', async () => {
      mockQuery.mockResolvedValue([
        makeCaseBinding('62024CJ0001'),
        makeCaseBinding('62024CJ0002'),
        makeCaseBinding('62024CJ0003'),
      ]);

      const result = await runToolContract(eurlex_get_cases, { keyword: 'data', limit: 2 });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({ has_more: true, next_offset: 2, truncated: true });
      expect(structured.notice).toContain('offset=2');
      expect(contentText(result)).toContain(`> ${structured.notice as string}`);
    });

    it('bounds the keyword and case number echoed in the notice of an empty first page', async () => {
      mockQuery.mockResolvedValue([]);
      const keyword = `zz${'q'.repeat(4998)}`;
      const caseNumber = `ZZ${'Q'.repeat(4998)}`;

      const result = await runToolContract(eurlex_get_cases, {
        keyword,
        case_number: caseNumber,
      });

      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      expect(notice).toContain(`keyword=${keyword.slice(0, 100)}…`);
      expect(notice).toContain(`case_number=${caseNumber.slice(0, 100)}…`);
      expect(notice).not.toContain(keyword.slice(0, 101));
      expect(notice.length).toBeLessThan(600);
      expect(contentText(result)).toContain(`> ${notice}`);
      expect(result.structuredContent).toMatchObject({
        query_echo: { keyword, case_number: caseNumber },
      });
    });

    it('bounds the case number quoted in the invalid_case_number message', async () => {
      const result = await runToolContract(eurlex_get_cases, { case_number: '?'.repeat(5000) });

      expect(result.isError).toBe(true);
      const text = contentText(result);
      expect(text).toContain(`${'?'.repeat(100)}…`);
      expect(text).not.toContain('?'.repeat(101));
    });
  });

  // --- A keyword no title or CELEX can hold is an input error, not an empty page ---

  describe('invalid keyword', () => {
    it.each(['-', '()', '!!!', '/_-'])(
      'rejects the keyword %j, which holds no letters or digits, as invalid_keyword on both surfaces',
      async (keyword) => {
        const result = await runToolContract(eurlex_get_cases, { keyword, court: 'CJEU' });

        // The court filter is not silently answered with an empty page.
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

    it('bounds the keyword quoted in the invalid_keyword message', async () => {
      const result = await runToolContract(eurlex_get_cases, { keyword: '-'.repeat(5000) });

      expect(result.isError).toBe(true);
      const text = contentText(result);
      expect(text).toContain(`${'-'.repeat(100)}…`);
      expect(text).not.toContain('-'.repeat(101));
    });

    it('checks the keyword after the dates, so a bad date is named first', async () => {
      await expect(
        eurlex_get_cases.handler(
          eurlex_get_cases.input.parse({ keyword: '-', date_from: '2026-02-30' }),
          createMockContext({ errors: eurlex_get_cases.errors }),
        ),
      ).rejects.toMatchObject({ data: { reason: 'invalid_date_range' } });
    });
  });

  // --- #105: the CELEX arm of the keyword follows the keyword's shape ---

  describe('keyword CELEX arm by keyword shape (#105)', () => {
    /** The grouped search queries sent, without the lookup or work resolution. */
    function searchQueries(): string[] {
      return mockQuery.mock.calls
        .map((c) => c[0] as string)
        .filter((q) => q.includes('GROUP BY ?celexNumber'));
    }

    function lookupQueries(): string[] {
      return mockQuery.mock.calls
        .map((c) => c[0] as string)
        .filter(
          (q) =>
            !q.includes('GROUP BY ?celexNumber') &&
            !q.includes('owl#sameAs') &&
            !isCaseLawFactsQuery(q),
        );
    }

    /**
     * Answer the family lookup with each CELEX in `carried` it asks about, and the
     * search and its work resolution with `rows`.
     */
    function answer(carried: string[], rows = [makeCaseBinding('62013CJ0131')]): void {
      mockQuery.mockImplementation(async (q: string) => {
        if (q.includes('GROUP BY ?celexNumber') || isResolutionQuery(q)) return rows;
        return carried
          .filter((c) => q.includes(`"${c}"^^xsd:string`))
          .map((c) => ({ kwCelex: { type: 'literal', value: c } }));
      });
    }

    async function run(input: Record<string, unknown>): Promise<string> {
      await eurlex_get_cases.handler(
        eurlex_get_cases.input.parse(input),
        createMockContext({ errors: eurlex_get_cases.errors }),
      );
      const [sparql] = searchQueries();
      if (!sparql) throw new Error('No search query was sent');
      return sparql;
    }

    it('drops the CELEX arm for a digit-free keyword and sends no lookup', async () => {
      answer([]);
      const sparql = await run({ keyword: 'google spain' });

      expect(sparql).toContain(`?kwTitle bif:contains "'google spain'"`);
      expect(sparql).not.toContain('?kwCelex');
      expect(sparql).not.toContain('UNION');
      expect(lookupQueries()).toEqual([]);
    });

    it('matches a whole CELEX as the exact typed literal plus the works correcting it', async () => {
      answer(['62013CV0002']);
      const sparql = await run({ keyword: '62013CV0002', court: 'CJEU' });

      expect(lookupQueries()).toHaveLength(1);
      expect(sparql).toContain('VALUES ?kwCelex { "62013CV0002"^^xsd:string }');
      expect(sparql).toContain('?work cdm:resource_legal_id_celex ?kwCelex . }');
      expect(sparql).toContain('?work cdm:resource_legal_corrects_resource_legal ?kwBase .');
      expect(sparql).not.toContain('CONTAINS(LCASE(STR(?kwCelex))');
      expect(admits(sparql, '62013CV0002')).toBe(true);
    });

    it('reaches the numbered orders filed under a whole-CELEX order, on both surfaces', async () => {
      // Live CELLAR (2026-09-25): 62023CO0097 and its (01)/(02) siblings, all ORDER.
      answer(
        ['62023CO0097', '62023CO0097(01)', '62023CO0097(02)'],
        [
          makeCaseBinding('62023CO0097(02)', { date: '2024-03-12' }),
          makeCaseBinding('62023CO0097(01)', { date: '2023-11-07' }),
          makeCaseBinding('62023CO0097', { date: '2023-06-28' }),
        ],
      );

      const result = await runToolContract(eurlex_get_cases, { keyword: '62023CO0097' });

      const [lookup] = lookupQueries();
      for (const member of ['62023CO0097(01)', '62023CO0097(20)', '62023CO0097_RES']) {
        expect(lookup).toContain(`"${member}"^^xsd:string`);
      }
      const [sparql] = searchQueries();
      expect(sparql).toContain(
        'VALUES ?kwCelex { "62023CO0097"^^xsd:string "62023CO0097(01)"^^xsd:string "62023CO0097(02)"^^xsd:string }',
      );
      expect(sparql).not.toContain('CONTAINS(LCASE(STR(?kwCelex))');
      const structured = eurlex_get_cases.output.parse(result.structuredContent);
      expect(structured.cases.map((c) => c.celex_number)).toEqual([
        '62023CO0097(02)',
        '62023CO0097(01)',
        '62023CO0097',
      ]);
      expect(contentText(result)).toContain('### 62023CO0097(01)');
    });

    it('keeps derivative siblings out by default and admits them under include_derivative', async () => {
      const family = ['62023CJ0097', '62023CJ0097_RES', '62023CJ0097_SUM', '62023CJ0097_INF'];
      answer(family);
      const excluded = await run({ keyword: '62023CJ0097' });

      // The derivative record's CELEX reaches the search, and the derivative-type
      // exclusion that applies to every row drops it there.
      expect(excluded).toContain('"62023CJ0097_RES"^^xsd:string');
      expect(excluded).toMatch(
        /FILTER NOT EXISTS \{ \?work cdm:work_has_resource-type \?derivativeType \. VALUES \?derivativeType \{[^}]*ABSTRACT_JUR[^}]*SUM_JUR[^}]*\}/,
      );
      expect(excluded).toContain('resource-type/INFO_JUR>');

      mockQuery.mockReset();
      answer(family);
      const included = await run({ keyword: '62023CJ0097', include_derivative: true });
      expect(included).toContain('"62023CJ0097_RES"^^xsd:string');
      expect(included).not.toContain('FILTER NOT EXISTS');
    });

    it('takes the partial arm on the CELEX full-text index for a fragment no work carries whole (#123)', async () => {
      answer([]);
      const sparql = await run({ keyword: '2014CJ0362' });

      expect(lookupQueries()).toHaveLength(1);
      expect(sparql).toContain(
        `?kwCelex bif:contains "${['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', 'E'].map((s) => `'${s}2014CJ0362*'`).join(' OR ')}" .`,
      );
      expect(sparql).toContain('FILTER(CONTAINS(STR(?kwCelex), "2014CJ0362"))');
      expect(sparql).not.toContain('CONTAINS(LCASE(STR(?kwCelex))');
    });

    it('completes a court-letter fragment with every sector, year, and type code (#123)', async () => {
      answer([]);
      const sparql = await run({ keyword: 'CJ0362' });

      // CELEX-shaped, so CELLAR is asked first whether a work carries it whole.
      expect(lookupQueries()).toHaveLength(1);
      expect(sparql).toContain(`'62014CJ0362*'`);
      expect(sparql).toContain('FILTER(CONTAINS(STR(?kwCelex), "CJ0362"))');
      expect(sparql).not.toContain('CONTAINS(LCASE(STR(?kwCelex))');
    });

    it('matches titles only for a fragment opening mid-number (#123)', async () => {
      answer([]);
      const sparql = await run({ keyword: '0362' });

      expect(sparql).not.toContain('?kwCelex');
      expect(sparql).toContain(`?kwTitle bif:contains "'0362'"`);
    });

    it('joins the partial arm once in the date-bounded search (#123, #146)', async () => {
      answer([]);
      const sparql = await run({ keyword: '2014CJ0362', date_from: '2014-01-01' });

      expect(sparql.match(/\?kwCelex bif:contains "'02014CJ0362\*'/g)).toHaveLength(1);
      expect(sparql.match(/FILTER\(CONTAINS\(STR\(\?kwCelex\), "2014CJ0362"\)\)/g)).toHaveLength(1);
      expect(sparql).not.toContain('FILTER EXISTS');
      expect(sparql).not.toContain('CONTAINS(LCASE(STR(?kwCelex))');
    });

    it.each(['62020TJ0259_RES', '62017TN0161R(01)', '62025TO0653(01)'])(
      'takes the exact arm for the whole CELEX %j, whose punctuation every CELEX may hold',
      async (keyword) => {
        answer([keyword]);
        const sparql = await run({ keyword, include_derivative: true });

        expect(lookupQueries()).toHaveLength(1);
        expect(sparql).toContain(`VALUES ?kwCelex { "${keyword}"^^xsd:string }`);
        expect(sparql).not.toContain('CONTAINS(LCASE(STR(?kwCelex))');
      },
    );

    it('joins the exact arm once in the date-bounded search (#146)', async () => {
      answer(['62013CJ0131']);
      const sparql = await run({ keyword: '62013CJ0131', date_from: '2014-01-01' });

      expect(sparql.match(/VALUES \?kwCelex \{ "62013CJ0131"\^\^xsd:string \}/g)).toHaveLength(1);
      expect(sparql.match(/\?kwTitle bif:contains/g)).toHaveLength(1);
      expect(sparql).not.toContain('FILTER EXISTS');
    });

    it('states the whole-CELEX sibling and digit-free behavior in the keyword description', () => {
      const description = eurlex_get_cases.input.shape.keyword.description ?? '';
      expect(description).toContain('whole CELEX');
      expect(description).toMatch(/\(01\)/);
      expect(description).toContain('include_derivative');
      expect(description).toMatch(/no digit/i);
      expect(description).toMatch(/no letter or digit/i);
      expect(description).toContain('case_number');
      expect(description).toMatch(/013CJ0131[^.]*titles only/);
    });
  });

  // --- #134: a case_number that parses as no case number narrows through the CELEX index ---

  describe('case_number CELEX substring from the full-text index (#134)', () => {
    /** Years 1951 through next year, one sector-6 term each. */
    const YEARS_FROM_1951 = new Date().getUTCFullYear() + 1 - 1951 + 1;

    /** The grouped search the handler sends for `input`. */
    async function searchFor(input: Record<string, unknown>): Promise<string> {
      mockQuery.mockResolvedValue([makeCaseBinding('62013CJ0131')]);
      await eurlex_get_cases.handler(
        eurlex_get_cases.input.parse(input),
        createMockContext({ errors: eurlex_get_cases.errors }),
      );
      const search = mockQuery.mock.calls
        .map((c) => c[0] as string)
        .find((q) => q.includes('GROUP BY ?celexNumber'));
      if (!search) throw new Error('No search query was sent');
      return search;
    }

    /** Sector-6 CELEX from live CELLAR (2026-09-25), off-pattern ones included. */
    const SECTOR_6_CELEX = [
      '62013CJ0131',
      '62012CJ0131',
      '62012CC0131',
      '62024CJ0131_SUM',
      '62014CJ0362',
      '62021CO0121',
      '62021CO0121(01)',
      '62021CO0121(01)_SUM',
      '62021CO0121_1',
      '62021CO0121_SUM',
      '62022CO0121_INF',
      '61986CO0121(02)',
      '62023CO0097',
      '62023CC0097',
      '62023CJ0097_RES',
      '62017TN0161R(01)',
      '62014CN00016',
      '62011CN347',
      '62013CV0002',
      '61962CJ0026',
    ];

    it.each([
      '62014CJ0362',
      '2013CJ0131',
      'CJ0131',
      'CO0121',
      '62021co0121',
      '62021CO0121(01)',
      '2021CO0121_1',
      'CO0121(01)_SUM',
      '2023CJ0097_RES',
      '2017TN0161R',
      '62014CN0001',
      'CN347',
    ])(
      'reaches through the index exactly the CELEX the substring scan reached for %s',
      async (caseNumber) => {
        const sparql = await searchFor({ case_number: caseNumber, include_derivative: true });

        expect(indexExpressions(sparql)).toHaveLength(1);
        expect(sparql).not.toContain('LCASE(STR(?celexNumber))');
        for (const celex of SECTOR_6_CELEX) {
          expect(reaches(sparql, celex), celex).toBe(
            celex.toLowerCase().includes(caseNumber.toLowerCase()),
          );
        }
      },
    );

    it('matches a whole CELEX from its one index term, with no lookup query', async () => {
      const sparql = await searchFor({ case_number: '62014CJ0362' });

      expect(sparql).toContain(`?celexNumber bif:contains "'62014CJ0362*'" .`);
      expect(sparql).toContain('FILTER(CONTAINS(STR(?celexNumber), "62014CJ0362"))');
      // The search, the page's work resolution (#97), and its facts (#178); no family lookup.
      expect(mockQuery).toHaveBeenCalledTimes(3);
      expect(isCaseLawFactsQuery(mockQuery.mock.calls[2]?.[0] as string)).toBe(true);
    });

    it('completes a year-and-letters opening to sector 6 alone', async () => {
      const sparql = await searchFor({ case_number: '2013CJ0131' });

      expect(indexExpressions(sparql)).toEqual([`'62013CJ0131*'`]);
      expect(sparql).toContain('FILTER(CONTAINS(STR(?celexNumber), "2013CJ0131"))');
    });

    it('completes a letters-and-number opening with every sector-6 year from 1951', async () => {
      const sparql = await searchFor({ case_number: 'CJ0131' });

      const terms = indexExpressions(sparql)[0]?.split(' OR ') ?? [];
      expect(terms).toHaveLength(YEARS_FROM_1951);
      expect(terms[0]).toBe(`'61951CJ0131*'`);
      expect(terms).toContain(`'62013CJ0131*'`);
      expect(terms.every((term) => term.startsWith(`'6`))).toBe(true);
    });

    it('uppercases the value and stops the term at the first character outside [0-9A-Z]', async () => {
      const sparql = await searchFor({ case_number: '62023co0097(01)' });

      expect(indexExpressions(sparql)).toEqual([`'62023CO0097*'`]);
      expect(sparql).toContain('FILTER(CONTAINS(STR(?celexNumber), "62023CO0097(01)"))');
    });

    /**
     * An indexed opening the keyword route gives no sector-6 term keeps the scan: a
     * year past next year, letters no type code ends in, and letters only other
     * sectors' codes end in (`XC` is a sector-5 code). No sector-6 CELEX holds any of
     * them, so the scan answers what an index route would, without guessing.
     */
    it.each(['9999CJ0131', 'QQ0131', 'XC0131'])(
      'keeps the substring scan for %s, which completes to no sector-6 CELEX start',
      async (caseNumber) => {
        const sparql = await searchFor({ case_number: caseNumber });

        expect(indexExpressions(sparql)).toEqual([]);
        expect(sparql).toContain(
          `FILTER(CONTAINS(LCASE(STR(?celexNumber)), LCASE("${caseNumber}")))`,
        );
      },
    );

    it('narrows the date-bounded search the same way, once', async () => {
      const sparql = await searchFor({ case_number: 'CJ0131', date_from: '2000-01-01' });

      expect(indexExpressions(sparql)).toHaveLength(1);
      expect(sparql.match(/FILTER\(CONTAINS\(STR\(\?celexNumber\), "CJ0131"\)\)/g)).toHaveLength(1);
    });

    /**
     * The injection guarantee: a value reaches the index only after the CELEX-character
     * gate, and its terms come from its leading `[0-9A-Z]` run alone, so every index
     * expression is a list of quoted `[0-9A-Z]` prefix terms and the confirming literal
     * holds only CELEX characters. A value carrying a quote or an operator is rejected
     * before any query is built.
     */
    it.each(["2013CJ0131' OR 'x", '2013CJ0131"', 'CJ0131*', '62014CJ0362 AND 1', 'CJ0131\\'])(
      'rejects %j before building any query',
      async (caseNumber) => {
        await expect(
          eurlex_get_cases.handler(
            eurlex_get_cases.input.parse({ case_number: caseNumber }),
            createMockContext({ errors: eurlex_get_cases.errors }),
          ),
        ).rejects.toMatchObject({ data: { reason: 'invalid_case_number' } });
        expect(mockQuery).not.toHaveBeenCalled();
      },
    );

    it('builds index expressions only from quoted [0-9A-Z] terms over randomized values', async () => {
      const alphabet = '0123456789ABCJOTNRcjo()_6';
      let seed = 134;
      const next = () => {
        seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
        return seed;
      };
      let indexed = 0;
      for (let i = 0; i < 300; i++) {
        mockQuery.mockReset();
        const length = 1 + (next() % 16);
        const caseNumber = Array.from({ length }, () => alphabet[next() % alphabet.length]).join(
          '',
        );
        const sparql = await searchFor({ case_number: caseNumber });
        const expressions = indexExpressions(sparql);
        indexed += expressions.length;
        expect(expressions.length, caseNumber).toBeLessThanOrEqual(1);
        for (const expression of expressions) {
          expect(expression, caseNumber).toMatch(/^'[0-9A-Z]+\*'(?: OR '[0-9A-Z]+\*')*$/);
        }
        for (const [, literal] of sparql.matchAll(
          /FILTER\(CONTAINS\(STR\(\?celexNumber\), "((?:[^"\\]|\\.)*)"\)\)/g,
        )) {
          expect(literal, caseNumber).toMatch(/^[0-9A-Z()_]+$/);
        }
        expect(sparql.match(/bif:contains/g)?.length ?? 0, caseNumber).toBe(expressions.length);
      }
      // The alphabet reaches both routes.
      expect(indexed).toBeGreaterThan(0);
      expect(indexed).toBeLessThan(300);
    });

    it('names the indexed openings and the slow scan in the case_number description', () => {
      const description = eurlex_get_cases.input.shape.case_number.description ?? '';
      expect(description).toContain('CELEX index');
      expect(description).toMatch(/2013CJ0131[^.]*CJ0131/);
      expect(description).toMatch(/12CJ0131[^.]*tests every CELEX/);
    });
  });

  // --- #138: a parsed case_number narrows through the CELEX index, REGEX confirming ---

  describe('parsed case_number through the CELEX full-text index (#138)', () => {
    /** The grouped search the handler sends for `input`. */
    async function searchFor(input: Record<string, unknown>): Promise<string> {
      mockQuery.mockReset();
      mockQuery.mockResolvedValue([makeCaseBinding('62014CJ0443')]);
      await eurlex_get_cases.handler(
        eurlex_get_cases.input.parse(input),
        createMockContext({ errors: eurlex_get_cases.errors }),
      );
      const search = mockQuery.mock.calls
        .map((c) => c[0] as string)
        .find((q) => q.includes('GROUP BY ?celexNumber'));
      if (!search) throw new Error('No search query was sent');
      return search;
    }

    const terms = (prefix: string, letters: string, number: string) =>
      [...letters].map((letter) => `'${prefix}${letter}${number}*'`).join(' OR ');

    it.each([
      ['C-443/14', {}, terms('62014C', 'JOCPSTD', '0443'), '2014C[JOCPSTD]0443'],
      ['82/85', {}, terms('61985C', 'JOCPSTD', '0082'), '1985C[JOCPSTD]0082'],
      [
        'C-131/12',
        { include_derivative: true },
        terms('62012C', 'JOCPSTDABN', '0131'),
        '2012C[JOCPSTDABN]0131',
      ],
      [
        'C-131/12',
        { include_derivative: true, case_type: 'judgment' },
        terms('62012C', 'JOCPSTD', '0131'),
        '2012C[JOCPSTD]0131',
      ],
      ['T-97/23 P', {}, terms('62023T', 'JOCT', '0097'), '2023T[JOCT]0097'],
      [
        'F-12/05',
        { include_derivative: true },
        terms('62005F', 'JOABN', '0012'),
        '2005F[JOABN]0012',
      ],
    ])(
      'narrows %s %j with one prefix term per admitted document letter, keeping the REGEX',
      async (caseNumber, options, expression, pattern) => {
        const sparql = await searchFor({ case_number: caseNumber, ...options });

        expect(indexExpressions(sparql)).toEqual([expression]);
        expect(sparql).toContain(`FILTER(REGEX(STR(?celexNumber), "${pattern}"))`);
        expect(sparql).not.toContain('LCASE(STR(?celexNumber))');
      },
    );

    /**
     * Parity with the REGEX alone over live sector-6 CELEX (2026-09-25), siblings,
     * corrigenda, suffixed records, and off-pattern values included: `admits` reads
     * only the FILTER lines, so it is the match the tool made before the index terms.
     */
    const LIVE_SECTOR_6 = [
      '62014CJ0443',
      '62014CC0443',
      '61985CO0082',
      '61985CO0082(01)',
      '62012CJ0131',
      '62012CC0131',
      '62012CA0131',
      '62012CN0131',
      '62024CJ0131_SUM',
      '62013CJ0131',
      ...C_97_23_PRIMARY,
      ...C_97_23_DERIVATIVE,
      ...T_97_23_RECORDS,
      '62021CO0121',
      '62021CO0121(01)',
      '62021CO0121(01)_SUM',
      '62021CO0121_1',
      '62021CO0121_SUM',
      '62022CO0121_INF',
      '62017TN0161R(01)',
      '62014CN00016',
      '62011CN347',
      '62013CV0002',
      '61962CJ0026',
    ];

    it.each([
      ['C-443/14', false],
      ['82/85', false],
      ['C-131/12', true],
      ['C-131/12', false],
      ['C-97/23', true],
      ['T-97/23', true],
      ['C-121/21', true],
      ['T-161/17', true],
      ['C-1/14', true],
      ['C-347/11', true],
      ['C-2/13', false],
    ])(
      'reaches through the index exactly the CELEX the REGEX admits for %s (include_derivative %s)',
      async (caseNumber, includeDerivative) => {
        const sparql = await searchFor({
          case_number: caseNumber,
          include_derivative: includeDerivative,
        });

        expect(indexExpressions(sparql)).toHaveLength(1);
        for (const celex of LIVE_SECTOR_6) {
          expect(reaches(sparql, celex), celex).toBe(admits(sparql, celex));
        }
      },
    );

    it('reaches the corrigendum, suffixed records, and five-digit number the REGEX reaches', async () => {
      const sparql = await searchFor({ case_number: 'C-121/21', include_derivative: true });
      for (const celex of ['62021CO0121(01)_SUM', '62021CO0121_1', '62021CO0121_SUM']) {
        expect(reaches(sparql, celex), celex).toBe(true);
      }
      expect(
        reaches(
          await searchFor({ case_number: 'T-161/17', include_derivative: true }),
          '62017TN0161R(01)',
        ),
      ).toBe(true);
      expect(
        reaches(
          await searchFor({ case_number: 'C-1/14', include_derivative: true }),
          '62014CN00016',
        ),
      ).toBe(true);
    });

    it('keeps the REGEX alone for a year written with fewer than four digits', async () => {
      const sparql = await searchFor({ case_number: 'C-131/012' });

      expect(indexExpressions(sparql)).toEqual([]);
      expect(sparql).toContain('FILTER(REGEX(STR(?celexNumber), "12C[JOCPSTD]0131"))');
    });

    it('narrows the date-bounded search the same way, once', async () => {
      const sparql = await searchFor({ case_number: 'C-443/14', date_from: '2015-01-01' });

      expect(indexExpressions(sparql)).toEqual([terms('62014C', 'JOCPSTD', '0443')]);
      expect(
        sparql.match(/FILTER\(REGEX\(STR\(\?celexNumber\), "2014C\[JOCPSTD\]0443"\)\)/g),
      ).toHaveLength(1);
    });

    /**
     * The injection guarantee: the terms come from the parsed digits, the court
     * letter, and the document-letter table, never from caller text. Text after the
     * year is ignored as a procedural suffix, so a payload there parses and must stay
     * out of the query.
     */
    it.each([
      "C-443/14' OR 'x",
      'C-443/14 P" } ; DROP',
      "Case C-443/14 *' AND 'Z",
      'C-443/14\\',
      'c-443/14 x"y',
    ])('keeps the text after the year of %j out of the query', async (caseNumber) => {
      const sparql = await searchFor({ case_number: caseNumber });

      expect(indexExpressions(sparql)).toEqual([terms('62014C', 'JOCPSTD', '0443')]);
      expect(sparql).toContain('FILTER(REGEX(STR(?celexNumber), "2014C[JOCPSTD]0443"))');
      const suffix = caseNumber.slice(caseNumber.indexOf('/14') + 3);
      expect(sparql).not.toContain(suffix);
    });

    it('builds index expressions only from quoted [0-9A-Z] terms over randomized suffixes', async () => {
      const alphabet = `ABCPRTjo()'"*\\ {}.;\n\tORAND-_`;
      let seed = 138;
      const next = () => {
        seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
        return seed;
      };
      for (let i = 0; i < 200; i++) {
        const length = 1 + (next() % 16);
        const suffix = Array.from({ length }, () => alphabet[next() % alphabet.length]).join('');
        const sparql = await searchFor({ case_number: `C-${1 + (next() % 999)}/14${suffix}` });
        const expressions = indexExpressions(sparql);
        expect(expressions, suffix).toHaveLength(1);
        expect(expressions[0], suffix).toMatch(
          /^'62014C[JOCPSTD]\d{4}\*'(?: OR '62014C[JOCPSTD]\d{4}\*'){6}$/,
        );
        expect(sparql.match(/bif:contains/g)?.length, suffix).toBe(1);
      }
    });
  });

  // --- content[] reads back as structuredContent carries it (add-tool 2.35) ---

  describe('Markdown round-trip of content[]', () => {
    /** The first content[] block format() renders for one result page. */
    function formatPage(
      cases: Parameters<NonNullable<typeof eurlex_get_cases.format>>[0]['cases'],
      query_echo: Parameters<NonNullable<typeof eurlex_get_cases.format>>[0]['query_echo'],
    ): string {
      return (
        eurlex_get_cases.format!({
          cases,
          total: cases.length,
          offset: 0,
          has_more: false,
          query_echo,
        })[0] as {
          text: string;
        }
      ).text;
    }

    it('reads hostile CELLAR title fields and echoed filters back exactly', () => {
      const c = {
        work_uri: 'http://publications.europa.eu/resource/cellar/a_b*c',
        celex_number: '62023CJ0097_RES',
        ecli: 'ECLI:EU:C:2023:*1*',
        resource_type: '<b>Judgment</b>',
        date: '2023-10-05',
        title: 'Judgment #Parties#\n# Subject #',
        formation: '_Grand_ Chamber',
        advocate_general: 'Jääskinen [AG](x)',
        display_title: '*Google* Spain SL v AEPD | `x` ~y~ #',
        parties: 'WhatsApp Ireland Ltd v <i>EDPB</i>.',
        referring_court: '- Audiencia Nacional',
        subject_matter: '1. Appeal – Protection \\ of natural persons\n> quoted',
        case_reference: 'Case C-97/23 P. &copy;',
      };
      const query_echo = {
        case_number: 'C-97/23 P',
        keyword: '*data* [x](y) <b>z</b> \\ "q"',
        include_derivative: false,
      };

      expect(readCommonMark(formatPage([c], query_echo))).toBe(
        [
          '⟨heading_open⟩',
          'CJEU/GC Case Law (1 results, offset 0)',
          '⟨heading_close⟩',
          '⟨strong⟩Has more:⟨/strong⟩ false',
          `⟨em⟩Filters: case_number="C-97/23 P", keyword=${JSON.stringify(query_echo.keyword)}, include_derivative=false⟨/em⟩`,
          '⟨heading_open⟩',
          `${c.celex_number} — ${c.display_title}`,
          '⟨heading_close⟩',
          [
            `⟨strong⟩Date:⟨/strong⟩ ${c.date}`,
            `⟨strong⟩ECLI:⟨/strong⟩ ${c.ecli}`,
            `⟨strong⟩Type:⟨/strong⟩ ${c.resource_type}`,
            `⟨strong⟩Formation:⟨/strong⟩ ${c.formation}`,
            `⟨strong⟩Advocate General:⟨/strong⟩ ${c.advocate_general}`,
            `⟨strong⟩Parties:⟨/strong⟩ ${c.parties}`,
            `⟨strong⟩Referring court:⟨/strong⟩ ${c.referring_court}`,
            `⟨strong⟩Subject matter:⟨/strong⟩ ${c.subject_matter}`,
            `⟨strong⟩Case reference:⟨/strong⟩ ${c.case_reference}`,
            `⟨strong⟩Full title:⟨/strong⟩ ${c.title}`,
            `⟨strong⟩Work URI:⟨/strong⟩ ${c.work_uri}`,
          ].join('\n'),
        ].join('\n\n'),
      );
    });

    it('keeps a multi-line raw title, the heading fallback, inside the heading and the CELEX byte for byte', () => {
      const title = 'Order of the Court #\n# Parties #';
      const text = formatPage(
        [
          {
            work_uri: 'http://publications.europa.eu/resource/cellar/w',
            celex_number: '62023CJ0097_RES',
            title,
          },
        ],
        { include_derivative: false },
      );

      expect(readCommonMark(text)).toContain(
        `⟨heading_open⟩\n\n62023CJ0097_RES — ${title}\n\n⟨heading_close⟩`,
      );
      expect(text).toContain('### 62023CJ0097_RES — ');
    });

    it('reads the empty-page notice back as structuredContent carries it', async () => {
      mockQuery.mockResolvedValue([]);
      const keyword = '*Google* [Spain](x) <b>v</b>\n- item';

      const result = await runToolContract(eurlex_get_cases, { keyword });

      const notice = (result.structuredContent as { notice: string }).notice;
      expect(notice).toContain(`keyword=${keyword}`);
      expect(readCommonMark(contentText(result))).toBe(
        [
          '⟨heading_open⟩',
          'CJEU/GC Case Law (0 results, offset 0)',
          '⟨heading_close⟩',
          '⟨strong⟩Has more:⟨/strong⟩ false',
          `⟨em⟩Filters: keyword=${JSON.stringify(keyword)}, include_derivative=false⟨/em⟩`,
          '⟨blockquote_open⟩',
          notice,
          '⟨blockquote_close⟩',
        ].join('\n\n'),
      );
    });
  });
});

// --- #194: `query`, the name callers guess for keyword ---

describe('eurlex_get_cases input aliases (#194)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValue([
      makeCaseBinding('62012CJ0131', {
        date: '2014-05-13',
        title: 'Google Spain SL v AEPD',
        types: 'http://publications.europa.eu/resource/authority/resource-type/JUDG',
        ecli: 'ECLI:EU:C:2014:317',
      }),
    ]);
  });

  /** The SPARQL text of every query the handler sent, in order. */
  function sentQueries(): string[] {
    return mockQuery.mock.calls.map((c) => c[0] as string);
  }

  /** Call the tool with arguments as a client sends them, keys the schema omits included. */
  function callTool(args: Record<string, unknown>) {
    return runToolContract(eurlex_get_cases, args as z.input<typeof eurlex_get_cases.input>);
  }

  it('serves query as keyword: the same queries, page, and content[]', async () => {
    const viaKeyword = await callTool({ keyword: 'Google Spain', court: 'CJEU' });
    const keywordQueries = sentQueries();
    mockQuery.mockClear();

    const viaQuery = await callTool({ query: 'Google Spain', court: 'CJEU' });

    expect(viaQuery.isError).toBeFalsy();
    expect(viaQuery.structuredContent).toMatchObject({
      total: 1,
      cases: [{ celex_number: '62012CJ0131', ecli: 'ECLI:EU:C:2014:317' }],
      query_echo: { keyword: 'Google Spain', court: 'CJEU' },
    });
    expect(viaQuery.structuredContent).toStrictEqual(viaKeyword.structuredContent);
    expect(viaQuery.content).toStrictEqual(viaKeyword.content);
    expect(sentQueries()).toStrictEqual(keywordQueries);
    expect(keywordQueries.some((q) => q.includes("'Google Spain'"))).toBe(true);
  });

  it('rejects query sent beside keyword with the alias hint, before any CELLAR request', async () => {
    const result = await callTool({ keyword: 'Google Spain', query: 'Google Spain' });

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

describe('eurlex_get_cases CELLAR failure contract (#145)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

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
        validationError('CELLAR SPARQL error: Virtuoso 22023 Error SR353: Sorted TOP clause', {
          reason: 'sparql_error',
          retryable: false,
        }),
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
      ' Setting court, case_type, case_number, member_state, procedure_type, outcome, or subject also narrows it.',
    ],
  ] as const)(
    'reports %s with its declared code and the tool’s recovery',
    async (reason, code, error, unsetFilters) => {
      mockQuery.mockRejectedValue(error());
      const declared = eurlex_get_cases.errors?.find((e) => e.reason === reason);

      const result = await runToolContract(eurlex_get_cases, {
        keyword: 'privacy',
        date_to: '2010-12-31',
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
});

// --- #154: pages stop at CELLAR's 10,000-row sort window ---

describe('eurlex_get_cases CELLAR sort window (#154)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockMaxResults = 100;
  });

  /** The date of the case at sorted position `i`: one per day, newest first. */
  const dateAt = (i: number) =>
    new Date(Date.UTC(2026, 0, 1) - i * 86_400_000).toISOString().slice(0, 10);

  /**
   * CELLAR over `total` cases in the search's order: refuses a page past row 10,000
   * with SR353, and resolves each paged CELEX to its one work.
   */
  function windowedCases(total: number) {
    return async (q: string) => {
      if (isResolutionQuery(q)) return requestedCelex(q).map((celex) => makeCaseBinding(celex));
      assertInSortWindow(q);
      const [clause] = pagingClauses(q);
      if (!clause) return [];
      const { start, end } = pageSpan(clause, total);
      return Array.from({ length: end - start }, (_, i) =>
        makeCaseBinding(`6${String(start + i).padStart(9, '0')}`, { date: dateAt(start + i) }),
      );
    };
  }

  /** The search query sent, without the page's work resolution. */
  const searchQuery = () =>
    mockQuery.mock.calls.map((c) => c[0] as string).find((q) => !isResolutionQuery(q)) ?? '';

  it('keeps the sentinel while the page and its sentinel fit (offset 9,899)', async () => {
    mockQuery.mockImplementation(windowedCases(14_567));

    const result = await runToolContract(eurlex_get_cases, {
      court: 'CJEU',
      limit: 100,
      offset: 9_899,
    });

    expect(searchQuery()).toContain('LIMIT 101 OFFSET 9899');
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
      mockQuery.mockImplementation(windowedCases(14_567));

      const result = await runToolContract(eurlex_get_cases, { court: 'CJEU', limit: 100, offset });

      expect(result.isError).toBeFalsy();
      expect(searchQuery()).toContain(`LIMIT ${limit} OFFSET ${offset}`);
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({ total: 10_000 - offset, offset, has_more: false });
      expect(structured).not.toHaveProperty('next_offset');
      expect(structured).not.toHaveProperty('truncated');
      const notice = structured.notice as string;
      expect(notice).toContain('row 10,000');
      expect(notice).toContain(`date_to=${dateAt(9_999)}`);
      const text = contentText(result);
      expect(text).toContain(`> ${notice}`);
      expect(text).not.toContain('**Next offset:**');
    },
  );

  it('continues an open-ended search through closed date windows, year by year, on both surfaces', async () => {
    mockQuery.mockImplementation(windowedCases(14_567));

    const result = await runToolContract(eurlex_get_cases, {
      court: 'CJEU',
      limit: 100,
      offset: 9_900,
    });

    const lastDate = dateAt(9_999);
    const year = Number(lastDate.slice(0, 4));
    const notice = (result.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).toContain(`date_from=${year}-01-01, date_to=${lastDate}`);
    expect(notice).toContain(`date_from=${year - 1}-01-01, date_to=${year - 1}-12-31`);
    expect(contentText(result)).toContain(`> ${notice}`);
  });

  it("closes the continuation window at the caller's own date_from", async () => {
    mockQuery.mockImplementation(windowedCases(14_567));

    const result = await runToolContract(eurlex_get_cases, {
      court: 'CJEU',
      date_from: '1990-01-01',
      limit: 100,
      offset: 9_900,
    });

    const lastDate = dateAt(9_999);
    const notice = (result.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).toContain(`date_from=1990-01-01, date_to=${lastDate}`);
    expect(notice).not.toContain(`date_from=${lastDate.slice(0, 4)}-01-01`);
    expect(notice).not.toContain('calendar year');
  });

  it('reads a short page inside the cut window as the end of the matches', async () => {
    mockQuery.mockImplementation(windowedCases(9_920));

    const result = await runToolContract(eurlex_get_cases, {
      court: 'CJEU',
      limit: 100,
      offset: 9_900,
    });

    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured).toMatchObject({ total: 20, has_more: false });
    expect(structured).not.toHaveProperty('notice');
  });

  it('names the narrowing filters when the last case in the window is undated', async () => {
    mockQuery.mockImplementation(async (q: string) => {
      if (isResolutionQuery(q)) return requestedCelex(q).map((celex) => makeCaseBinding(celex));
      assertInSortWindow(q);
      return [makeCaseBinding('6000009999')];
    });

    const result = await runToolContract(eurlex_get_cases, {
      court: 'CJEU',
      limit: 100,
      offset: 9_999,
    });

    const notice = (result.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).toContain('row 10,000');
    expect(notice).not.toContain('date_to=');
    expect(notice).toContain('date_from/date_to');
  });

  it('rejects offset 10,000 with a typed error and sends no query', async () => {
    mockQuery.mockImplementation(windowedCases(14_567));
    const declared = eurlex_get_cases.errors?.find((e) => e.reason === 'offset_past_window');

    const result = await runToolContract(eurlex_get_cases, {
      keyword: 'data',
      limit: 10,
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
    // The contract recovery leads; the filters the call left unset follow it (#186).
    expect(error?.data?.recovery?.hint?.startsWith(`${declared?.recovery} `)).toBe(true);
    expect(declared?.recovery).toContain('date_to');
    expect(contentText(result)).toContain('10,000');
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('states the bound in the offset and has_more descriptions', () => {
    expect(eurlex_get_cases.input.shape.offset.description).toContain('10,000');
    expect(eurlex_get_cases.output.shape.has_more.description).toContain('10,000');
  });

  it('discloses both the clamp and the window when they meet (offset 9,950, limit 150)', async () => {
    mockQuery.mockImplementation(windowedCases(14_567));

    const result = await runToolContract(eurlex_get_cases, {
      court: 'CJEU',
      limit: 150,
      offset: 9_950,
    });

    expect(searchQuery()).toContain('LIMIT 50 OFFSET 9950');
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
    expect(text).toContain('**Limit clamped:** 150 → 100 (per-call maximum)');
    expect(text).toContain(`> ${notice}`);
  });
});

// --- #151: an over-maximum limit is served at the maximum and disclosed ---

describe('eurlex_get_cases over-maximum limit (#151)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockMaxResults = 100;
  });

  /** CELLAR over `total` cases: serves each page's slice and resolves its CELEX. */
  function casesOf(total: number) {
    return async (q: string) => {
      if (isResolutionQuery(q)) return requestedCelex(q).map((celex) => makeCaseBinding(celex));
      const [clause] = pagingClauses(q);
      if (!clause) return [];
      const { start, end } = pageSpan(clause, total);
      return Array.from({ length: end - start }, (_, i) =>
        makeCaseBinding(`6${String(start + i).padStart(9, '0')}`, { date: '2020-01-01' }),
      );
    };
  }

  it('serves limit 150 at 100 and reports the clamp on both surfaces', async () => {
    mockQuery.mockImplementation(casesOf(500));

    const result = await runToolContract(eurlex_get_cases, { keyword: 'data', limit: 150 });

    expect(result.structuredContent).toMatchObject({
      total: 100,
      has_more: true,
      next_offset: 100,
      cap: 100,
      limit_clamp: { requested: 150, applied: 100 },
    });
    expect(contentText(result)).toContain('**Limit clamped:** 150 → 100 (per-call maximum)');
  });

  it('reports the operator ceiling as the applied value', async () => {
    mockMaxResults = 50;
    mockQuery.mockImplementation(casesOf(30));

    const result = await runToolContract(eurlex_get_cases, { keyword: 'data', limit: 80 });

    expect(result.structuredContent).toMatchObject({
      total: 30,
      has_more: false,
      limit_clamp: { requested: 80, applied: 50 },
    });
    expect(contentText(result)).toContain('**Limit clamped:** 80 → 50 (per-call maximum)');
  });

  it('adds no clamp within the maximum, and rejects limit 0 and 10,001', async () => {
    mockQuery.mockImplementation(casesOf(500));

    const result = await runToolContract(eurlex_get_cases, { keyword: 'data', limit: 100 });

    expect(result.structuredContent).toMatchObject({ total: 100, cap: 100 });
    expect(result.structuredContent).not.toHaveProperty('limit_clamp');
    expect(contentText(result)).not.toContain('Limit clamped');
    expect(() => eurlex_get_cases.input.parse({ limit: 0 })).toThrow();
    expect(() => eurlex_get_cases.input.parse({ limit: 10_001 })).toThrow();
    expect(eurlex_get_cases.input.parse({ limit: 10_000 }).limit).toBe(10_000);
  });
});

// --- #178: member state, procedure type and outcome, and subject matter ---

describe('eurlex_get_cases case-law facts (#178)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockMaxResults = 100;
  });

  const RESOURCE_TYPE = 'http://publications.europa.eu/resource/authority/resource-type/';
  const DERIVATIVE_EXCLUSION = `FILTER NOT EXISTS { ?work cdm:work_has_resource-type ?derivativeType . VALUES ?derivativeType { <${RESOURCE_TYPE}INFO_JUDICIAL> <${RESOURCE_TYPE}INFO_JUR> <${RESOURCE_TYPE}ABSTRACT_JUR> <${RESOURCE_TYPE}SUM_JUR> <${RESOURCE_TYPE}CORRIGENDUM> } }`;
  const C_340_21_TITLE =
    'Judgment of the Court (Third Chamber) of 14 December 2023.#VB v Natsionalna agentsia za prihodite.#Request for a preliminary ruling from the Varhoven administrativen sad.#Reference for a preliminary ruling – Protection of personal data – Regulation (EU) 2016/679 – Article 82 – Right to compensation.#Case C-340/21.';

  /** The page query a search sends, from a page of one case. */
  async function pageQueryFor(input: Record<string, unknown>): Promise<string> {
    mockQuery.mockResolvedValue([makeCaseBinding('62023TJ0097', { date: '2024-03-15' })]);
    await eurlex_get_cases.handler(
      eurlex_get_cases.input.parse(input),
      createMockContext({ errors: eurlex_get_cases.errors }),
    );
    return mockQuery.mock.calls[0]?.[0] as string;
  }

  describe('without the new inputs, the v0.20.0 page and rows (characterization)', () => {
    it('sends the v0.20.0 page query for a default search', async () => {
      expect(await pageQueryFor({})).toBe(
        [
          '',
          'SELECT',
          '  (SAMPLE(?celexNumber) AS ?celex)',
          '  (SAMPLE(?date) AS ?docDate)',
          '  (SAMPLE(?work) AS ?pageWork) WHERE {',
          '  ?work cdm:resource_legal_id_celex ?celexNumber .',
          '  ',
          '  OPTIONAL { ?work cdm:work_date_document ?date . }',
          '  ',
          '  FILTER(STRSTARTS(STR(?celexNumber), "6"))',
          `  ${DERIVATIVE_EXCLUSION}`,
          '} GROUP BY ?celexNumber ORDER BY DESC(?docDate) ?celexNumber LIMIT 21 OFFSET 0',
        ].join('\n'),
      );
    });

    it('sends the page query without fact filters with every earlier filter but keyword', async () => {
      const sparql = await pageQueryFor({
        case_number: 'T-97/23',
        court: 'GC',
        case_type: 'judgment',
        date_from: '2024-01-01',
        date_to: '2024-12-31',
        offset: 20,
        limit: 10,
      });

      expect(sparql).toBe(
        [
          'PREFIX case: <http://publications.europa.eu/resource/case/>',
          'PREFIX owl: <http://www.w3.org/2002/07/owl#>',
          'SELECT',
          '  (SAMPLE(?celexNumber) AS ?celex)',
          '  (SAMPLE(?date) AS ?docDate)',
          '  (SAMPLE(?work) AS ?pageWork) WHERE {',
          '  {',
          '    ?work cdm:resource_legal_id_celex ?celexNumber .',
          `    ?celexNumber bif:contains "'62023TJ0097*' OR '62023TO0097*' OR '62023TC0097*' OR '62023TT0097*'" .`,
          '    FILTER(REGEX(STR(?celexNumber), "2023T[JOCT]0097"))',
          '  } UNION {',
          '    VALUES ?joinedCase { case:celex%3A62023TJ0097 case:celex%3A62023TO0097 case:celex%3A62023TC0097 case:celex%3A62023TT0097 case:62023TJ0097 case:62023TO0097 case:62023TC0097 case:62023TT0097 case:T-97%2F23 case:T-97%2F23%20P case:T-97%2F23%20PPU case:T-97%2F23%20RENV case:T-97%2F23%20DEP case:T-97%2F23%20RX-II case:T-97%2F23%20RENV-REC case:T-97%2F23%20RENV%20II case:T-97%2F23%20REC case:T-97%2F23%20 }',
          '    {',
          '      ?work cdm:case-law_joins_case_court/owl:sameAs? ?joinedCase .',
          '    } UNION {',
          '      ?joinedRuling cdm:case-law_joins_case_court/owl:sameAs? ?joinedCase .',
          '      ?joinedRuling cdm:case-law_has_conclusions_opinion_advocate-general ?work .',
          '    }',
          '    ?work cdm:resource_legal_id_celex ?celexNumber .',
          '  }',
          `  ?work cdm:work_has_resource-type <${RESOURCE_TYPE}JUDG> .`,
          '  OPTIONAL { ?work cdm:work_date_document ?date . }',
          '  ',
          '  FILTER(STRSTARTS(STR(?celexNumber), "6"))',
          '  FILTER(SUBSTR(STR(?celexNumber), 6, 1) = "T")',
          '  FILTER(?date >= "2024-01-01"^^xsd:date)',
          '  FILTER(?date <= "2024-12-31"^^xsd:date)',
          '} GROUP BY ?celexNumber ORDER BY DESC(?docDate) ?celexNumber LIMIT 11 OFFSET 20',
        ].join('\n'),
      );
    });

    it('serves the v0.20.0 rows when CELLAR records none of the facts', async () => {
      mockQuery.mockResolvedValue([
        makeCaseBinding('62021CJ0340', {
          date: '2023-12-14',
          types: `${RESOURCE_TYPE}JUDG`,
          ecli: 'ECLI:EU:C:2023:986',
          title: C_340_21_TITLE,
        }),
        makeCaseBinding('62022TO0001', { date: '2023-12-13', types: `${RESOURCE_TYPE}ORDER` }),
      ]);

      const result = await runToolContract(eurlex_get_cases, {});

      expect(eurlex_get_cases.output.parse(result.structuredContent).cases).toEqual([
        {
          work_uri: `${CELLAR}62021CJ0340`,
          celex_number: '62021CJ0340',
          ecli: 'ECLI:EU:C:2023:986',
          resource_type: 'Judgment',
          date: '2023-12-14',
          formation: 'Third Chamber',
          display_title: 'VB v Natsionalna agentsia za prihodite.',
          parties: 'VB v Natsionalna agentsia za prihodite.',
          referring_court: 'Varhoven administrativen sad',
          subject_matter:
            'Reference for a preliminary ruling – Protection of personal data – Regulation (EU) 2016/679 – Article 82 – Right to compensation.',
          case_reference: 'Case C-340/21.',
        },
        {
          work_uri: `${CELLAR}62022TO0001`,
          celex_number: '62022TO0001',
          resource_type: 'Order',
          date: '2023-12-13',
        },
      ]);
      expect(result.structuredContent).toMatchObject({
        total: 2,
        offset: 0,
        has_more: false,
        query_echo: { include_derivative: false },
      });
    });
  });

  const AUTHORITY = 'http://publications.europa.eu/resource/authority/';
  const SUBJECT_MATTER = `${AUTHORITY}case-law-subject-matter/`;

  /** English labels of the subject-matter scheme as the lookup reads them, the placeholder included. */
  const SUBJECT_ROWS: Binding[] = [
    ['PDON', 'Protection of personal data'],
    ['OP_DATPRO', 'Provisional data'],
    ['MARQ', 'Trade marks'],
    ['AID', 'State aid'],
    ['AIDE', 'State aid'],
    ['MAPU', 'Public procurement'],
    ['PRIN', 'Principles of Union law'],
  ].map(([code, label]) => ({
    concept: { type: 'uri', value: `${SUBJECT_MATTER}${code}` },
    label: { type: 'literal', value: label ?? '' },
  }));

  const isSubjectLookup = (sparql: string) => sparql.includes('skos:inScheme');

  /** One row of the facts follow-up, on the work makeCaseBinding gives `celex`. */
  const factRow = (celex: string, fact: string, code: string, label?: string): Binding => ({
    work: { type: 'uri', value: `${CELLAR}${celex}` },
    fact: { type: 'literal', value: fact },
    code: { type: 'uri', value: `${AUTHORITY}${code}` },
    ...(label ? { label: { type: 'literal', value: label } } : {}),
  });

  /** C-340/21's facts as CELLAR records them on its canonical work. */
  const C_340_21_FACTS = [
    factRow('62021CJ0340', 'countries', 'country/BGR'),
    factRow('62021CJ0340', 'procedure_types', 'fd_100/PREJ', 'Reference for a preliminary ruling'),
    factRow(
      '62021CJ0340',
      'subjects',
      'case-law-subject-matter/PDON',
      'Protection of personal data',
    ),
    factRow('62021CJ0340', 'subjects', 'case-law-subject-matter/PRIN', 'Principles of Union law'),
    factRow('62021CJ0340', 'procedure_languages', 'language/BUL'),
  ];

  /** CELLAR answering the subject lookup, the page and its resolution, and the facts. */
  function fakeCellar(page: Binding[], facts: Binding[] = []) {
    mockQuery.mockImplementation(async (q: string) => {
      if (isSubjectLookup(q)) return SUBJECT_ROWS;
      if (isCaseLawFactsQuery(q)) return facts;
      return page;
    });
  }

  const sentQueries = () => mockQuery.mock.calls.map((c) => c[0] as string);
  const pageQuery = () => sentQueries().find((q) => q.includes('GROUP BY ?celexNumber')) ?? '';
  const defaultPageQuery = async () => {
    const sparql = await pageQueryFor({});
    mockQuery.mockReset();
    return sparql;
  };

  describe('member_state', () => {
    it.each(['de', 'DEU', ' De ', 'deu'])(
      'builds the one country/DEU clause from %j and echoes DEU on both surfaces',
      async (value) => {
        fakeCellar([makeCaseBinding('62023CJ0002')]);

        const result = await runToolContract(eurlex_get_cases, { member_state: value });

        expect(pageQuery()).toContain(
          `\n  ?work cdm:case-law_originates_in_country <${AUTHORITY}country/DEU> .\n`,
        );
        expect(pageQuery().match(/case-law_originates_in_country/g)).toHaveLength(1);
        expect(result.structuredContent).toMatchObject({ query_echo: { member_state: 'DEU' } });
        expect(readCommonMark(contentText(result))).toContain('member_state="DEU"');
      },
    );

    it.each([
      ['EL', 'GRC'],
      ['gr', 'GRC'],
      ['UK', 'GBR'],
      ['gb', 'GBR'],
      ['FRA', 'FRA'],
    ])('reads %j as %s', async (value, code) => {
      fakeCellar([]);

      await eurlex_get_cases.handler(
        eurlex_get_cases.input.parse({ member_state: value }),
        createMockContext({ errors: eurlex_get_cases.errors }),
      );

      expect(pageQuery()).toContain(`<${AUTHORITY}country/${code}>`);
    });

    it.each(['USA', 'XX', 'Germany', 'D'])(
      'rejects %j at the schema with the member-state message',
      (value) => {
        const parsed = eurlex_get_cases.input.safeParse({ member_state: value });

        expect(parsed.success).toBe(false);
        const issue = parsed.error?.issues[0];
        expect(issue?.path).toEqual(['member_state']);
        for (const part of [
          'member_state takes a member-state code: ISO 3166-1 alpha-3 (AUT, BEL,',
          'SWE; GBR is the United Kingdom) or the two-letter codes (DE, FR; EL or GR for Greece, UK or GB for the United Kingdom), in any case.',
        ]) {
          expect(issue?.message).toContain(part);
        }
      },
    );

    it.each(['', '   '])('reads %j as omitted: the v0.20.0 query, no echo', async (value) => {
      const expected = await defaultPageQuery();
      fakeCellar([makeCaseBinding('62023CJ0002')]);

      const result = await eurlex_get_cases.handler(
        eurlex_get_cases.input.parse({ member_state: value }),
        createMockContext({ errors: eurlex_get_cases.errors }),
      );

      expect(pageQuery()).toBe(expected);
      expect(result.query_echo).not.toHaveProperty('member_state');
    });
  });

  // Every fd_100 code on a primary case-law record (live, 2026-11-03).
  const PROCEDURE_CODES =
    'ANNU ANNU%3DIL ANNU%3DNL ANNU%3DOB ANNU%3DRF ANNU%3DRI ASSI ASSI%3DNL ASSI%3DOB ASSI%3DRF ASSI%3DRI AVIS AVIS%3DDC AVIS%3DNC CARE CARE%3DNL CARE%3DOB CARE%3DRF CARE%3DRI COMP COMP%3DIL COMP%3DNL COMP%3DOB COMP%3DRF COMP%3DRI CONS CONS%3DAJ CONS%3DNL CONS%3DOB CONS%3DRF CONS%3DRI DPEN DPEN%3DOB DPEN%3DRF DPEN%3DRI EXEC%3DOB FONC FONC%3DAJ FONC%3DAMI FONC%3DAMP FONC%3DIL FONC%3DNL FONC%3DOB FONC%3DRF FONC%3DRI IMMU%3DIL IMMU%3DNL IMMU%3DOB IMMU%3DRF IMMU%3DRI INST INST%3DNL INST%3DOB INST%3DRF INST%3DRI INTE INTE%3DNL INTE%3DOB INTE%3DRF INTE%3DRI INTV INTV%3DNL INTV%3DOB INTV%3DRF INTV%3DRI OMST OMST%3DRF OPPO OPPO%3DOB OPPO%3DRF OPPO%3DRI OP_DATPRO PREJ PREJ%3DNL PREJ%3DRI PVOI PVOI%3DNL PVOI%3DOB PVOI%3DRF PVOI%3DRI RECT RECT%3DOB RECT%3DRI REEX REEX%3DOB REFE REFE%3DAJ REFE%3DIL REFE%3DNL REFE%3DOB REFE%3DRF REFE%3DRI REFER_PREL_URG REFER_PREL_URG%3DNL REFER_PREL_URG%3DRI RENV RENV%3DOB RENV%3DRF RESP RESP%3DAJ RESP%3DAMI RESP%3DAMP RESP%3DIL RESP%3DNL RESP%3DOB RESP%3DRF RESP%3DRI REVI REVI%3DOB REVI%3DRF REVI%3DRI RMEM%3DOB RMEM%3DRF SANC SANC%3DNL SANC%3DOB SANC%3DRF SANC%3DRI TIER TIER%3DRF TIER%3DRI'.split(
      ' ',
    );

  /**
   * Whether the page's procedure FILTER admits a procedure code, read the way CELLAR
   * evaluates its atoms; an atom of any other shape throws.
   */
  function procedureAdmits(sparql: string, code: string): boolean {
    const lines = sparql.split('\n').map((line) => line.trim());
    const at = lines.indexOf(
      '?work cdm:case-law_has_type_procedure_concept_type_procedure ?procedure .',
    );
    const filter = lines[at + 1];
    if (at === -1 || !filter?.startsWith('FILTER(')) throw new Error('No procedure pattern');
    const iri = `${AUTHORITY}fd_100/${code}`;
    return filter
      .slice('FILTER('.length, -1)
      .split(' || ')
      .some((atom) => {
        const equals = /^\?procedure = <([^>]*)>$/.exec(atom);
        if (equals) return iri === equals[1];
        const starts = /^STRSTARTS\(STR\(\?procedure\), "([^"]*)"\)$/.exec(atom);
        if (starts) return iri.startsWith(starts[1] ?? '');
        const ends = /^STRENDS\(STR\(\?procedure\), "([^"]*)"\)$/.exec(atom);
        if (ends) return iri.endsWith(ends[1] ?? '');
        throw new Error(`Unrecognized procedure atom: ${atom}`);
      });
  }

  /** The codes of {@link PROCEDURE_CODES} a procedure filter admits. */
  async function admittedCodes(input: Record<string, unknown>): Promise<string[]> {
    mockQuery.mockReset();
    fakeCellar([]);
    await eurlex_get_cases.handler(
      eurlex_get_cases.input.parse(input),
      createMockContext({ errors: eurlex_get_cases.errors }),
    );
    const sparql = pageQuery();
    return PROCEDURE_CODES.filter((code) => procedureAdmits(sparql, code));
  }

  describe('procedure_type and outcome', () => {
    it.each([
      [
        'interim_measures, never the urgent references sharing its start',
        { procedure_type: 'interim_measures' },
        ['REFE', 'REFE%3DAJ', 'REFE%3DIL', 'REFE%3DNL', 'REFE%3DOB', 'REFE%3DRF', 'REFE%3DRI'],
      ],
      [
        'preliminary_ruling, urgent references included',
        { procedure_type: 'preliminary_ruling' },
        [
          'PREJ',
          'PREJ%3DNL',
          'PREJ%3DRI',
          'REFER_PREL_URG',
          'REFER_PREL_URG%3DNL',
          'REFER_PREL_URG%3DRI',
        ],
      ],
      [
        'annulment',
        { procedure_type: 'annulment' },
        ['ANNU', 'ANNU%3DIL', 'ANNU%3DNL', 'ANNU%3DOB', 'ANNU%3DRF', 'ANNU%3DRI'],
      ],
      [
        'annulment with successful, on the same code',
        { procedure_type: 'annulment', outcome: 'successful' },
        ['ANNU%3DOB'],
      ],
      [
        'preliminary_ruling with decision_unnecessary, on either root',
        { procedure_type: 'preliminary_ruling', outcome: 'decision_unnecessary' },
        ['PREJ%3DNL', 'REFER_PREL_URG%3DNL'],
      ],
      [
        'successful alone, on any root',
        { outcome: 'successful' },
        [
          'ANNU%3DOB',
          'ASSI%3DOB',
          'CARE%3DOB',
          'COMP%3DOB',
          'CONS%3DOB',
          'DPEN%3DOB',
          'EXEC%3DOB',
          'FONC%3DOB',
          'IMMU%3DOB',
          'INST%3DOB',
          'INTE%3DOB',
          'INTV%3DOB',
          'OPPO%3DOB',
          'PVOI%3DOB',
          'RECT%3DOB',
          'REEX%3DOB',
          'REFE%3DOB',
          'RENV%3DOB',
          'RESP%3DOB',
          'REVI%3DOB',
          'RMEM%3DOB',
          'SANC%3DOB',
        ],
      ],
    ])('admits exactly the codes of %s', async (_label, input, codes) => {
      expect(await admittedCodes(input)).toEqual(codes);
    });

    it('gives every procedure type its own codes, no code under two types', async () => {
      const seen = new Map<string, string>();
      for (const type of PROCEDURE_TYPES) {
        const codes = await admittedCodes({ procedure_type: type });
        expect(codes.length, type).toBeGreaterThan(0);
        for (const code of codes) {
          expect(seen.get(code), `${code} under ${type}`).toBeUndefined();
          seen.set(code, type);
        }
      }
      expect(seen.size).toBeGreaterThan(50);
    });

    it('matches a case only when one of its procedures carries both the type and the outcome', async () => {
      fakeCellar([]);
      await eurlex_get_cases.handler(
        eurlex_get_cases.input.parse({ procedure_type: 'annulment', outcome: 'successful' }),
        createMockContext({ errors: eurlex_get_cases.errors }),
      );
      const query = pageQuery();
      const caseMatches = (codes: string[]) => codes.some((code) => procedureAdmits(query, code));

      expect(caseMatches(['ANNU%3DOB'])).toBe(true);
      expect(caseMatches(['PVOI%3DRF', 'ANNU%3DOB'])).toBe(true);
      expect(caseMatches(['ANNU%3DRF', 'PVOI%3DOB'])).toBe(false);
      expect(caseMatches(['ANNU', 'PVOI%3DOB'])).toBe(false);
    });

    it('accepts the case and separator variants of both enums, and echoes the members', async () => {
      fakeCellar([makeCaseBinding('62023TJ0001')]);

      const result = await runToolContract(eurlex_get_cases, {
        procedure_type: 'Failure-To-Fulfil-Obligations',
        outcome: 'DECISION-UNNECESSARY',
      });

      expect(result.structuredContent).toMatchObject({
        query_echo: {
          procedure_type: 'failure_to_fulfil_obligations',
          outcome: 'decision_unnecessary',
        },
      });
      expect(pageQuery()).toContain(`?procedure = <${AUTHORITY}fd_100/CONS%3DNL>`);
      expect(readCommonMark(contentText(result))).toContain(
        'procedure_type="failure_to_fulfil_obligations", outcome="decision_unnecessary"',
      );
    });

    it('reads "" for both as omitted, and rejects a value naming no member', async () => {
      const expected = await defaultPageQuery();
      fakeCellar([]);

      await eurlex_get_cases.handler(
        eurlex_get_cases.input.parse({ procedure_type: '', outcome: '' }),
        createMockContext({ errors: eurlex_get_cases.errors }),
      );

      expect(pageQuery()).toBe(expected);
      expect(eurlex_get_cases.input.safeParse({ procedure_type: 'infringement' }).success).toBe(
        false,
      );
      expect(eurlex_get_cases.input.safeParse({ outcome: 'won' }).success).toBe(false);
    });
  });

  describe('subject', () => {
    it.each([
      ['trade mark', ['MARQ'], ['Trade marks']],
      ['data protection', ['PDON'], ['Protection of personal data']],
      ['personal data', ['PDON'], ['Protection of personal data']],
      ['data', ['PDON'], ['Protection of personal data']],
      ['State Aid', ['AID', 'AIDE'], ['State aid']],
    ])(
      'resolves %j once, before the page, and joins its concepts there',
      async (subject, codes, labels) => {
        fakeCellar([makeCaseBinding('62023TJ0001')]);

        const result = await runToolContract(eurlex_get_cases, { subject });

        const [lookup, ...rest] = sentQueries();
        expect(isSubjectLookup(lookup ?? '')).toBe(true);
        expect(rest.filter(isSubjectLookup)).toEqual([]);
        // The lookup reads the scheme's labels; no caller text reaches it.
        expect(lookup).not.toContain(subject.split(' ')[0]?.toLowerCase());
        expect(lookup).toContain(
          `?concept skos:inScheme <http://publications.europa.eu/resource/authority/case-law-subject-matter> .`,
        );
        expect(lookup).not.toMatch(/LIMIT/);
        // Each concept by its code under the declared subject namespace, so a phrase
        // matching most labels still fits the 8,192-byte request CELLAR accepts.
        expect(pageQuery().startsWith(`PREFIX subject: <${SUBJECT_MATTER}>\nSELECT`)).toBe(true);
        expect(pageQuery()).toContain(
          `VALUES ?subject { ${codes.map((code) => `subject:${code}`).join(' ')} }\n  ?work cdm:case-law_is-about_case-law-subject-matter ?subject .`,
        );
        expect(result.structuredContent).toMatchObject({
          query_echo: { subject, subject_labels: labels },
        });
        expect(readCommonMark(contentText(result))).toContain(
          `subject=${JSON.stringify(subject)}, subject_labels=${JSON.stringify(labels)}`,
        );
      },
    );

    it('sorts the concepts it joins and the labels it echoes, whatever order the lookup returns them in', async () => {
      mockQuery.mockImplementation(async (q: string) => {
        if (isSubjectLookup(q)) return [...SUBJECT_ROWS].reverse();
        if (isCaseLawFactsQuery(q)) return [];
        return [makeCaseBinding('62023TJ0001')];
      });

      // One letter matches inside longer words, so it names five concepts under four labels.
      const result = await runToolContract(eurlex_get_cases, { subject: 'a' });

      expect(pageQuery()).toContain(
        `VALUES ?subject { ${['AID', 'AIDE', 'MARQ', 'PDON', 'PRIN'].map((code) => `subject:${code}`).join(' ')} }`,
      );
      expect(result.structuredContent).toMatchObject({
        query_echo: {
          subject_labels: [
            'Principles of Union law',
            'Protection of personal data',
            'State aid',
            'Trade marks',
          ],
        },
      });
    });

    it('answers a subject matching no label with an empty page and a notice on both surfaces, sending no page query', async () => {
      fakeCellar([makeCaseBinding('62023TJ0001')]);

      const result = await runToolContract(eurlex_get_cases, {
        subject: 'quantum chromodynamics',
        member_state: 'DE',
      });

      expect(result.isError).toBeFalsy();
      expect(sentQueries()).toHaveLength(1);
      const structured = eurlex_get_cases.output.parse(result.structuredContent);
      expect(structured).toMatchObject({
        cases: [],
        total: 0,
        offset: 0,
        has_more: false,
        query_echo: {
          subject: 'quantum chromodynamics',
          subject_labels: [],
          member_state: 'DEU',
        },
      });
      const notice = (result.structuredContent as { notice: string }).notice;
      expect(notice).toBe(
        'No case-law subject label contains every word of subject "quantum chromodynamics", so no case was searched. Try fewer or other words — labels read like "Protection of personal data", "Trade marks", or "State aid" — or omit subject.',
      );
      expect(readCommonMark(contentText(result))).toContain(
        `⟨blockquote_open⟩\n\n${notice}\n\n⟨blockquote_close⟩`,
      );
    });

    it('bounds the subject quoted in the no-match notice', async () => {
      fakeCellar([]);
      const subject = `zz${'q'.repeat(4998)}`;

      const result = await runToolContract(eurlex_get_cases, { subject });

      const notice = (result.structuredContent as { notice: string }).notice;
      expect(notice).toContain(`"${subject.slice(0, 100)}…"`);
      expect(notice).not.toContain(subject.slice(0, 101));
      expect(result.structuredContent).toMatchObject({ query_echo: { subject } });
    });

    it.each(['!!', ' -- ', '()'])(
      'rejects the subject %j, which holds no letters or digits, as invalid_subject before any CELLAR call',
      async (subject) => {
        const declared = eurlex_get_cases.errors?.find((e) => e.reason === 'invalid_subject');

        const result = await runToolContract(eurlex_get_cases, { subject, court: 'CJEU' });

        expect(result.isError).toBe(true);
        const error = (
          result.structuredContent as {
            error?: { code?: number; data?: { reason?: string; recovery?: { hint?: string } } };
          }
        ).error;
        expect(error?.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(error?.data?.reason).toBe('invalid_subject');
        expect(error?.data?.recovery?.hint).toBe(declared?.recovery);
        expect(declared?.recovery).toContain('omit subject');
        expect(contentText(result)).toContain(declared?.recovery ?? '<missing>');
        expect(mockQuery).not.toHaveBeenCalled();
      },
    );

    it.each(['', '   '])('reads %j as omitted: no lookup, the v0.20.0 query', async (subject) => {
      const expected = await defaultPageQuery();
      fakeCellar([]);

      const result = await eurlex_get_cases.handler(
        eurlex_get_cases.input.parse({ subject }),
        createMockContext({ errors: eurlex_get_cases.errors }),
      );

      expect(sentQueries().filter(isSubjectLookup)).toEqual([]);
      expect(pageQuery()).toBe(expected);
      expect(result.query_echo).not.toHaveProperty('subject');
      expect(result.query_echo).not.toHaveProperty('subject_labels');
    });
  });

  it('places every fact pattern after the keyword clause, ahead of the filters', async () => {
    fakeCellar([]);

    await eurlex_get_cases.handler(
      eurlex_get_cases.input.parse({
        member_state: 'ES',
        procedure_type: 'preliminary_ruling',
        subject: 'data protection',
        court: 'CJEU',
        date_from: '2010-01-01',
      }),
      createMockContext({ errors: eurlex_get_cases.errors }),
    );

    expect(pageQuery()).toBe(
      [
        `PREFIX subject: <${SUBJECT_MATTER}>`,
        'SELECT',
        '  (SAMPLE(?celexNumber) AS ?celex)',
        '  (SAMPLE(?date) AS ?docDate)',
        '  (SAMPLE(?work) AS ?pageWork) WHERE {',
        '  ?work cdm:resource_legal_id_celex ?celexNumber .',
        '  ',
        '  OPTIONAL { ?work cdm:work_date_document ?date . }',
        '  ',
        `  ?work cdm:case-law_originates_in_country <${AUTHORITY}country/ESP> .`,
        '  ?work cdm:case-law_has_type_procedure_concept_type_procedure ?procedure .',
        `  FILTER(?procedure = <${AUTHORITY}fd_100/PREJ> || STRSTARTS(STR(?procedure), "${AUTHORITY}fd_100/PREJ%3D") || ?procedure = <${AUTHORITY}fd_100/REFER_PREL_URG> || STRSTARTS(STR(?procedure), "${AUTHORITY}fd_100/REFER_PREL_URG%3D"))`,
        '  VALUES ?subject { subject:PDON }',
        '  ?work cdm:case-law_is-about_case-law-subject-matter ?subject .',
        '  FILTER(STRSTARTS(STR(?celexNumber), "6"))',
        '  FILTER(SUBSTR(STR(?celexNumber), 6, 1) = "C")',
        `  ${DERIVATIVE_EXCLUSION}`,
        '  FILTER(?date >= "2010-01-01"^^xsd:date)',
        '} GROUP BY ?celexNumber ORDER BY DESC(?docDate) ?celexNumber LIMIT 21 OFFSET 0',
      ].join('\n'),
    );
  });

  describe('row facts', () => {
    it('reports C-340/21 as BGR, a preliminary reference, two subjects, and BG, on both surfaces', async () => {
      fakeCellar(
        [
          makeCaseBinding('62021CJ0340', {
            date: '2023-12-14',
            types: `${RESOURCE_TYPE}JUDG`,
            title: C_340_21_TITLE,
          }),
        ],
        C_340_21_FACTS,
      );

      const result = await runToolContract(eurlex_get_cases, { case_number: 'C-340/21' });

      const [row] = eurlex_get_cases.output.parse(result.structuredContent).cases;
      expect(row).toMatchObject({
        referring_court: 'Varhoven administrativen sad',
        countries: ['BGR'],
        procedure_types: ['Reference for a preliminary ruling'],
        subjects: ['Principles of Union law', 'Protection of personal data'],
        procedure_languages: ['BG'],
      });
      const facts = sentQueries().filter(isCaseLawFactsQuery);
      expect(facts).toHaveLength(1);
      expect(facts[0]).toContain(`VALUES ?work { <${CELLAR}62021CJ0340> }`);
      const text = contentText(result);
      expect(text).toContain('**Countries:** BGR');
      expect(text).toContain('**Procedure types:** Reference for a preliminary ruling');
      expect(text).toContain('**Subjects:** Principles of Union law; Protection of personal data');
      expect(text).toContain('**Procedure languages:** BG');
    });

    it('leaves each fact CELLAR records nothing for absent, never an empty list, on a partial page', async () => {
      fakeCellar(
        [
          makeCaseBinding('62021CJ0340', { date: '2023-12-14' }),
          makeCaseBinding('62022FJ0001', { date: '2023-12-13' }),
          makeCaseBinding('62022TJ0002', { date: '2023-12-12' }),
        ],
        [
          ...C_340_21_FACTS,
          factRow('62022FJ0001', 'procedure_types', 'fd_100/FONC%3DRF', 'Staff cases - unfounded'),
          factRow('62022FJ0001', 'procedure_languages', 'language/FRA'),
        ],
      );

      const result = await runToolContract(eurlex_get_cases, {});

      const { cases } = eurlex_get_cases.output.parse(result.structuredContent);
      expect(cases[1]).toMatchObject({
        procedure_types: ['Staff cases - unfounded'],
        procedure_languages: ['FR'],
      });
      expect(cases[1]).not.toHaveProperty('countries');
      expect(cases[1]).not.toHaveProperty('subjects');
      for (const key of ['countries', 'procedure_types', 'subjects', 'procedure_languages']) {
        expect(cases[2]).not.toHaveProperty(key);
      }
      const text = contentText(result);
      expect(text.match(/\*\*Countries:\*\*/g)).toHaveLength(1);
      expect(text.match(/\*\*Procedure languages:\*\*/g)).toHaveLength(2);
    });

    it("lists each row's appeals and the rulings that set it aside or confirmed it, on both surfaces (#237)", async () => {
      const CASE = 'http://publications.europa.eu/resource/case/';
      /** A fact row naming a URI or CELEX rather than an authority code. */
      const outcomeRow = (celex: string, fact: string, code: string, label?: string): Binding => ({
        work: { type: 'uri', value: `${CELLAR}${celex}` },
        fact: { type: 'literal', value: fact },
        code: { type: 'uri', value: code },
        ...(label ? { label: { type: 'literal', value: label } } : {}),
      });
      fakeCellar(
        [
          makeCaseBinding('62009TJ0286(01)', { date: '2022-01-26' }),
          makeCaseBinding('62009TJ0286', { date: '2014-06-12' }),
          makeCaseBinding('62009TO0286', { date: '2010-03-19' }),
        ],
        [
          // As CELLAR returned them live (2026-12-18).
          outcomeRow(
            '62009TJ0286',
            'appeals',
            `${CELLAR}dossier-c-413-14-p`,
            `${CASE}C-413%2F14%20P`,
          ),
          outcomeRow('62009TJ0286', 'declared_void_by', `${CELLAR}c-413-14-p`, '62014CJ0413'),
          outcomeRow('62009TJ0286', 'confirmed_by', `${CELLAR}c-240-22-p`, '62022CJ0240'),
          outcomeRow(
            '62009TJ0286(01)',
            'appeals',
            `${CELLAR}dossier-c-240-22-p`,
            `${CASE}C-240%2F22%20P`,
          ),
        ],
      );

      const result = await runToolContract(eurlex_get_cases, { case_number: 'T-286/09' });

      const { cases } = eurlex_get_cases.output.parse(result.structuredContent);
      expect(cases[0]).toMatchObject({ celex_number: '62009TJ0286(01)', appeals: ['C-240/22 P'] });
      expect(cases[0]).not.toHaveProperty('declared_void_by');
      expect(cases[0]).not.toHaveProperty('confirmed_by');
      expect(cases[1]).toMatchObject({
        celex_number: '62009TJ0286',
        appeals: ['C-413/14 P'],
        declared_void_by: ['62014CJ0413'],
        confirmed_by: ['62022CJ0240'],
      });
      for (const key of ['appeals', 'declared_void_by', 'confirmed_by']) {
        expect(cases[2]).not.toHaveProperty(key);
      }
      const text = contentText(result);
      expect(text).toContain('**Appeals:** C-240/22 P');
      expect(text).toContain('**Appeals:** C-413/14 P');
      expect(text).toContain('**Confirmed by:** 62022CJ0240');
      // The ruling that set the row aside leads it, before its date.
      expect(text).toContain(
        '### 62009TJ0286\n**Declared void (set aside or annulled) by:** 62014CJ0413\n**Date:** 2014-06-12',
      );
      expect(text.match(/Declared void/g)).toHaveLength(1);
      // The one facts query reads every fact, #237's three arms after the four before them.
      const [facts] = sentQueries().filter(isCaseLawFactsQuery);
      expect([...(facts ?? '').matchAll(/BIND\("(\w+)" AS \?fact\)/g)].map(([, f]) => f)).toEqual([
        'countries',
        'procedure_types',
        'subjects',
        'procedure_languages',
        'appeals',
        'declared_void_by',
        'confirmed_by',
      ]);
    });

    it('reads the facts of the resolved work, never its do_not_index copy', async () => {
      const copy = fixtureWork('62012CJ0131', 0);
      const main = canonicalWork('62012CJ0131');
      mockQuery.mockImplementation(async (q: string) => {
        if (q.includes('GROUP BY ?celexNumber')) return [makeCaseBinding('62012CJ0131')];
        if (isResolutionQuery(q)) return celexWorkRows(q);
        if (isCaseLawFactsQuery(q)) {
          return [
            { ...factRow('x', 'countries', 'country/ESP'), work: { type: 'uri', value: main } },
            { ...factRow('x', 'countries', 'country/FRA'), work: { type: 'uri', value: copy } },
          ];
        }
        return [];
      });

      const result = await runToolContract(eurlex_get_cases, { case_number: 'C-131/12' });

      const [row] = eurlex_get_cases.output.parse(result.structuredContent).cases;
      expect(row).toMatchObject({ work_uri: main, countries: ['ESP'] });
      const [facts] = sentQueries().filter(isCaseLawFactsQuery);
      expect(facts).toContain(`VALUES ?work { <${main}> }`);
      expect(facts).not.toContain(copy);
    });

    it('sends no facts query for an empty page, and none for a row the resolution misses', async () => {
      fakeCellar([]);
      await runToolContract(eurlex_get_cases, { member_state: 'DE', offset: 400 });
      expect(sentQueries().filter(isCaseLawFactsQuery)).toEqual([]);

      mockQuery.mockReset();
      mockQuery.mockImplementation(async (q: string) =>
        q.includes('GROUP BY ?celexNumber')
          ? [
              {
                celex: { type: 'literal', value: '62020CJ0999' },
                pageWork: { type: 'uri', value: `${CELLAR}sampled` },
              },
            ]
          : [],
      );
      const result = await runToolContract(eurlex_get_cases, {});
      expect(sentQueries().filter(isCaseLawFactsQuery)).toEqual([]);
      expect(eurlex_get_cases.output.parse(result.structuredContent).cases).toEqual([
        { work_uri: `${CELLAR}sampled`, celex_number: '62020CJ0999' },
      ]);
    });

    it('reads hostile fact labels back exactly from content[]', () => {
      const c = {
        work_uri: `${CELLAR}w`,
        celex_number: '62021CJ0340',
        countries: ['BGR', '*X*'],
        procedure_types: ['Action for annulment - successful', '_Appeal_ [x](y)'],
        subjects: ['<b>Trade</b> marks', 'State aid | `x`'],
        procedure_languages: ['BG', '\\EN'],
      };

      const text = (
        eurlex_get_cases.format!({
          cases: [c],
          total: 1,
          offset: 0,
          has_more: false,
          query_echo: { include_derivative: false, subject_labels: ['*Trade* marks'] },
        })[0] as { text: string }
      ).text;

      const read = readCommonMark(text);
      expect(read).toContain(`⟨strong⟩Countries:⟨/strong⟩ ${c.countries.join(', ')}`);
      expect(read).toContain(`⟨strong⟩Procedure types:⟨/strong⟩ ${c.procedure_types.join('; ')}`);
      expect(read).toContain(`⟨strong⟩Subjects:⟨/strong⟩ ${c.subjects.join('; ')}`);
      expect(read).toContain(
        `⟨strong⟩Procedure languages:⟨/strong⟩ ${c.procedure_languages.join(', ')}`,
      );
      expect(read).toContain(
        `⟨em⟩Filters: include_derivative=false, subject_labels=${JSON.stringify(['*Trade* marks'])}⟨/em⟩`,
      );
    });
  });

  describe('notices and recovery', () => {
    it('names the fact filters to drop in the notice of an empty first page, on both surfaces', async () => {
      fakeCellar([]);

      const result = await runToolContract(eurlex_get_cases, {
        member_state: 'mt',
        subject: 'trade mark',
        procedure_type: 'appeal',
      });

      const notice = (result.structuredContent as { notice: string }).notice;
      expect(notice).toContain('member_state=MLT, procedure_type=appeal, subject=trade mark');
      // The call set no other filter, so the fact sentence stands alone (#186).
      expect(notice).toMatch(
        /\)\. Drop one of member_state, procedure_type, subject: each matches only the cases CELLAR records its fact for\.$/,
      );
      expect(readCommonMark(contentText(result))).toContain(
        `⟨blockquote_open⟩\n\n${notice}\n\n⟨blockquote_close⟩`,
      );
    });

    it('names a single fact filter to drop in the singular', async () => {
      fakeCellar([]);

      const result = await runToolContract(eurlex_get_cases, {
        case_number: 'C-452/16',
        procedure_type: 'interim_measures',
      });

      expect((result.structuredContent as { notice: string }).notice).toMatch(
        /\)\. Broaden the search by trying a different case_number\. Or drop procedure_type: it matches only the cases CELLAR records that fact for\.$/,
      );
    });

    it('ends the empty-page notice at the broadening sentence when no fact filter is set', async () => {
      fakeCellar([]);

      const result = await runToolContract(eurlex_get_cases, { keyword: 'zzqx' });

      // The accent sentence an unaccented keyword earns (#240) follows; no fact sentence does.
      expect((result.structuredContent as { notice: string }).notice).toMatch(
        /\)\. Broaden the search by trying a different keyword\. An unaccented keyword misses names spelled with accents: retry with the accented spelling if there is one \(Österreichische Post, not Osterreichische Post\)\.$/,
      );
    });

    it('names the fact filters in the sparql_error recovery', () => {
      const recovery = eurlex_get_cases.errors?.find((e) => e.reason === 'sparql_error')?.recovery;
      for (const filter of ['member_state', 'procedure_type', 'outcome', 'subject']) {
        expect(recovery).toContain(filter);
      }
    });

    // --- #186: each hint names only what the call can still change ---

    const LISTED_FILTERS = [
      'court',
      'case_type',
      'case_number',
      'member_state',
      'procedure_type',
      'outcome',
      'subject',
    ];
    const BUDGET_SPENT =
      'CELLAR SPARQL queries for this request ran past the time budget they share';
    const recoveryOf = (reason: string) =>
      eurlex_get_cases.errors?.find((e) => e.reason === reason)?.recovery ?? '<missing>';
    /** Whether `text` names `filter` as a word of its own (`case` does not name `case_type`). */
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

    it.each(['sparql_timeout', 'offset_past_window'])(
      'names no listed filter in the %s contract recovery',
      (reason) => {
        for (const filter of LISTED_FILTERS) {
          expect(names(recoveryOf(reason), filter), filter).toBe(false);
        }
      },
    );

    it('adds the filters a timed-out page query left unset, keeping the timeout as thrown, on both surfaces', async () => {
      mockQuery.mockRejectedValue(
        serviceUnavailable(BUDGET_SPENT, { reason: 'sparql_timeout', retryable: true }),
      );

      const result = await runToolContract(eurlex_get_cases, {
        court: 'CJEU',
        case_number: 'C-131/12',
      });

      const error = errorOf(result);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: BUDGET_SPENT,
        data: { reason: 'sparql_timeout', retryable: true },
      });
      const hint = error?.data?.recovery?.hint ?? '';
      expect(hint).toBe(
        `${recoveryOf('sparql_timeout')} Setting case_type, member_state, procedure_type, outcome, or subject also narrows it.`,
      );
      expect(names(hint, 'court')).toBe(false);
      expect(names(hint, 'case_number')).toBe(false);
      expect(contentText(result)).toContain(hint);
      // The page query is the one that ran out of time.
      expect(sentQueries()).toEqual([pageQuery()]);
    });

    it('gives a timed-out page query of a call that set every listed filter the contract recovery alone', async () => {
      mockQuery.mockImplementation(async (q: string) => {
        if (isSubjectLookup(q)) return SUBJECT_ROWS;
        throw serviceUnavailable('CELLAR SPARQL query timed out on Virtuoso', {
          reason: 'sparql_timeout',
          retryable: false,
        });
      });

      const result = await runToolContract(eurlex_get_cases, {
        court: 'CJEU',
        case_type: 'judgment',
        case_number: 'C-131/12',
        member_state: 'ES',
        procedure_type: 'preliminary_ruling',
        outcome: 'successful',
        subject: 'data protection',
      });

      expect(pageQuery()).not.toBe('');
      expect(errorOf(result)?.data).toMatchObject({
        reason: 'sparql_timeout',
        retryable: false,
        recovery: { hint: recoveryOf('sparql_timeout') },
      });
      expect(contentText(result)).toContain(recoveryOf('sparql_timeout'));
    });

    it('keeps the contract recovery alone for a timeout at the subject lookup, before the page query', async () => {
      mockQuery.mockRejectedValue(
        serviceUnavailable(BUDGET_SPENT, { reason: 'sparql_timeout', retryable: true }),
      );

      const result = await runToolContract(eurlex_get_cases, { subject: 'data protection' });

      expect(sentQueries().map(isSubjectLookup)).toEqual([true]);
      expect(errorOf(result)?.data?.recovery?.hint).toBe(recoveryOf('sparql_timeout'));
    });

    /**
     * A two-character type-letter keyword's lookups can run out the budget, and a date
     * range or another filter sends the same lookups again.
     */
    it('tells a type-letter keyword whose lookups timed out to give more of its number', async () => {
      mockQuery.mockRejectedValue(
        serviceUnavailable(BUDGET_SPENT, { reason: 'sparql_timeout', retryable: true }),
      );

      const result = await runToolContract(eurlex_get_cases, { keyword: 'C0' });

      // Its head lookups are what timed out: no page query was built.
      expect(sentQueries()).not.toEqual([]);
      for (const query of sentQueries()) {
        expect(query).toContain('SELECT DISTINCT (STRBEFORE(STR(?kwCelex), "C0") AS ?kwHead)');
      }
      const hint = errorOf(result)?.data?.recovery?.hint ?? '';
      expect(hint).toContain('needs more of its number (C0131, not C0)');
      expect(contentText(result)).toContain(hint);
    });

    it('adds the filters an offset past the window left unset or blank, before any query', async () => {
      const result = await runToolContract(eurlex_get_cases, {
        court: 'CJEU',
        case_type: 'judgment',
        subject: '  ',
        offset: 10_000,
      });

      const error = errorOf(result);
      expect(error?.data?.reason).toBe('offset_past_window');
      const hint = error?.data?.recovery?.hint ?? '';
      expect(hint).toBe(
        `${recoveryOf('offset_past_window')} Setting case_number, member_state, procedure_type, outcome, or subject also narrows it.`,
      );
      expect(names(hint, 'court')).toBe(false);
      expect(names(hint, 'case_type')).toBe(false);
      expect(contentText(result)).toContain(hint);
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('gives an offset past the window that set every listed filter the contract recovery alone', async () => {
      const result = await runToolContract(eurlex_get_cases, {
        court: 'GC',
        case_type: 'order',
        case_number: 'T-97/23',
        member_state: 'DE',
        procedure_type: 'annulment',
        outcome: 'unfounded',
        subject: 'trade mark',
        offset: 12_000,
      });

      expect(errorOf(result)?.data?.recovery?.hint).toBe(recoveryOf('offset_past_window'));
      expect(contentText(result)).toContain(recoveryOf('offset_past_window'));
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('names the date range and the fact filters, and no keyword, court, or case_type, on an empty first page that set only those', async () => {
      fakeCellar([]);

      const result = await runToolContract(eurlex_get_cases, {
        member_state: 'MT',
        procedure_type: 'arbitration_clause',
        date_from: '2020-01-01',
      });

      const notice = (result.structuredContent as { notice: string }).notice;
      expect(notice).toBe(
        'No case law records matched the search criteria (member_state=MLT, procedure_type=arbitration_clause, include_derivative=false, date_from=2020-01-01). Broaden the search by expanding the date range. Or drop one of member_state, procedure_type: each matches only the cases CELLAR records its fact for.',
      );
      expect(readCommonMark(contentText(result))).toContain(
        `⟨blockquote_open⟩\n\n${notice}\n\n⟨blockquote_close⟩`,
      );
    });

    it('names case_number on an empty first page of a search by case number alone', async () => {
      fakeCellar([]);

      const result = await runToolContract(eurlex_get_cases, { case_number: 'C-990/12' });

      // After its second page query, with derivative records admitted, also found none (#200).
      expect((result.structuredContent as { notice: string }).notice).toBe(
        'No case law records matched the search criteria (case_number=C-990/12, celex_fragment=2012C*0990, include_derivative=false). No derivative record (notice, abstract, summary, or corrigendum) is filed under the case number either. Broaden the search by trying a different case_number.',
      );
    });

    it('lists every broadening step a call set in one sentence', async () => {
      fakeCellar([]);

      // court GC is another court than the case number's, so removing it broadens (#200).
      const result = await runToolContract(eurlex_get_cases, {
        keyword: 'zzqx',
        case_number: 'C-97/23',
        court: 'GC',
        case_type: 'order',
        date_to: '2020-12-31',
      });

      expect((result.structuredContent as { notice: string }).notice).toMatch(
        /\)\. Broaden the search by trying a different keyword or case_number, expanding the date range, or removing court or case_type\. An unaccented keyword misses names spelled with accents: retry with the accented spelling if there is one \(Österreichische Post, not Osterreichische Post\)\.$/,
      );
    });

    it('pages an annulment search to row 10,000 and returns the window-end notice', async () => {
      mockQuery.mockImplementation(async (q: string) => {
        if (isResolutionQuery(q)) return requestedCelex(q).map((celex) => makeCaseBinding(celex));
        if (isCaseLawFactsQuery(q)) return [];
        assertInSortWindow(q);
        const [clause] = pagingClauses(q);
        if (!clause) return [];
        const { start, end } = pageSpan(clause, 15_785);
        return Array.from({ length: end - start }, (_, i) =>
          makeCaseBinding(`6${String(start + i).padStart(9, '0')}`, { date: '2015-06-30' }),
        );
      });

      const result = await runToolContract(eurlex_get_cases, {
        procedure_type: 'annulment',
        offset: 9_980,
        limit: 20,
      });

      expect(pageQuery()).toContain('LIMIT 20 OFFSET 9980');
      expect(pageQuery()).toContain(`?procedure = <${AUTHORITY}fd_100/ANNU>`);
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({ total: 20, has_more: false });
      expect(structured).not.toHaveProperty('next_offset');
      const notice = structured.notice as string;
      expect(notice).toContain('row 10,000');
      expect(notice).toContain('date_from=2015-01-01, date_to=2015-06-30');
      expect(contentText(result)).toContain(`> ${notice}`);
    });
  });
});

// --- #200: a case number CELLAR files only notices under ---

describe('eurlex_get_cases derivative records of a case number with no primary record (#200)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockMaxResults = 100;
  });

  const TYPE = 'http://publications.europa.eu/resource/authority/resource-type/';
  const DERIVATIVE_TYPES = new Set([
    'INFO_JUDICIAL',
    'INFO_JUR',
    'ABSTRACT_JUR',
    'SUM_JUR',
    'CORRIGENDUM',
  ]);
  const BUDGET_SPENT = 'CELLAR SPARQL queries for this request ran past the time budget they share';

  /** A record CELLAR files under a case number. */
  interface CaseRecord {
    celex: string;
    date: string;
    ecli?: string;
    title?: string;
    type: string;
  }

  /**
   * Every record CELLAR files under C-866/25 (lodged, undecided), C-22/24 (closed by an
   * order published only as a notice), C-131/12, and C-2/25 (live, 2026-11-14). It files
   * none under C-990/12.
   */
  const RECORDS: CaseRecord[] = [
    {
      celex: '62025CN0866',
      type: 'INFO_JUDICIAL',
      date: '2025-12-31',
      title:
        'Case C-866/25, Einlagensicherung: Request for a preliminary ruling from the Oberster Gerichtshof (Austria) lodged on 31 December 2025',
    },
    { celex: '62024CB0022', type: 'INFO_JUDICIAL', date: '2024-04-02' },
    { celex: '62012CJ0131', type: 'JUDG', date: '2014-05-13', ecli: 'ECLI:EU:C:2014:317' },
    { celex: '62012CA0131', type: 'INFO_JUDICIAL', date: '2014-05-13' },
    { celex: '62012CC0131', type: 'OPIN_AG', date: '2013-06-25', ecli: 'ECLI:EU:C:2013:424' },
    { celex: '62012CN0131', type: 'INFO_JUDICIAL', date: '2012-03-09' },
    { celex: '62025CB0002', type: 'INFO_JUDICIAL', date: '2025-03-24' },
    { celex: '62025CN0002', type: 'INFO_JUDICIAL', date: '2025-01-03' },
  ];
  const RECORD_BY_CELEX = new Map(RECORDS.map((record) => [record.celex, record]));

  const isPageQuery = (sparql: string) => sparql.includes('GROUP BY ?celexNumber');
  /** The page query that admits the notice letters, as include_derivative does. */
  const admitsNotices = (sparql: string) => /\[[A-Z]*ABN\]/.test(sparql);
  const pageQueries = () =>
    mockQuery.mock.calls.map((call) => call[0] as string).filter(isPageQuery);

  /**
   * The records a page query reaches, as CELLAR answers it: its CELEX index terms and
   * filters, its required resource type, the derivative exclusion, and its date bounds,
   * newest first and then by CELEX, cut to its LIMIT and OFFSET. These records carry no
   * case-law fact, no joined-case title, and no title a keyword matches, so a fact
   * pattern, a keyword's title arm, or the joined-case title fallback admits none of them.
   */
  function pageRows(sparql: string): Binding[] {
    if (
      /cdm:case-law_(?:originates_in_country|has_type_procedure|is-about_case-law-subject-matter)|\?kwTitle|\?joinedTitle/.test(
        sparql,
      )
    ) {
      return [];
    }
    const typeTriple = /\?work cdm:work_has_resource-type <[^>]*\/([A-Z_]+)> \./.exec(sparql)?.[1];
    const typeValues = /VALUES \?selectedCaseType \{([^}]*)\}/.exec(sparql)?.[1];
    const required = typeTriple
      ? [typeTriple]
      : typeValues
        ? [...typeValues.matchAll(/\/([A-Z_]+)>/g)].map((m) => m[1])
        : undefined;
    const excludesDerivative = sparql.includes('FILTER NOT EXISTS');
    const from = /FILTER\(\?date >= "([^"]+)"/.exec(sparql)?.[1];
    const to = /FILTER\(\?date <= "([^"]+)"/.exec(sparql)?.[1];
    const [, limit = '0', offset = '0'] = /LIMIT (\d+) OFFSET (\d+)/.exec(sparql) ?? [];
    return RECORDS.filter(
      (r) =>
        reaches(sparql, r.celex) &&
        (!required || required.includes(r.type)) &&
        !(excludesDerivative && DERIVATIVE_TYPES.has(r.type)) &&
        (!from || r.date >= from) &&
        (!to || r.date <= to),
    )
      .sort((a, b) => (a.date === b.date ? (a.celex < b.celex ? -1 : 1) : a.date < b.date ? 1 : -1))
      .slice(Number(offset), Number(offset) + Number(limit))
      .map((r) => makeCaseBinding(r.celex, { date: r.date }));
  }

  /**
   * CELLAR holding {@link RECORDS}, answering each query by what it asks: the subject
   * lookup, the page queries, the resolution of the page's CELEX, and the facts.
   * `requery` replaces the answer to the page query that admits the notice letters.
   */
  function serveRecords(requery?: () => Promise<Binding[]>) {
    mockQuery.mockImplementation(async (sparql: string) => {
      if (sparql.includes('skos:inScheme')) {
        return [
          {
            concept: {
              type: 'uri',
              value:
                'http://publications.europa.eu/resource/authority/case-law-subject-matter/PDON',
            },
            label: { type: 'literal', value: 'Protection of personal data' },
          },
        ];
      }
      if (isResolutionQuery(sparql)) {
        return requestedCelex(sparql).flatMap((celex) => {
          const record = RECORD_BY_CELEX.get(celex);
          return record
            ? [
                makeCaseBinding(celex, {
                  date: record.date,
                  types: `${TYPE}${record.type}`,
                  ...(record.ecli ? { ecli: record.ecli } : {}),
                  ...(record.title ? { title: record.title } : {}),
                }),
              ]
            : [];
        });
      }
      if (isCaseLawFactsQuery(sparql)) return [];
      if (isPageQuery(sparql)) {
        return requery && admitsNotices(sparql) ? requery() : pageRows(sparql);
      }
      return [];
    });
  }

  const FALLBACK_NOTICE =
    'CELLAR holds no judgment, order, or AG opinion under the case number, so the derivative records filed under it are returned instead: the case may be pending, or closed by an order published only as a notice.';
  const NONE_FILED =
    'No derivative record (notice, abstract, summary, or corrigendum) is filed under the case number either.';
  const UNCHECKED =
    'CELLAR did not answer whether derivative records are filed under the case number; call again with include_derivative=true to check.';

  type Structured = {
    cases: { celex_number: string; resource_type?: string; ecli?: string }[];
    has_more: boolean;
    next_offset?: number;
    notice?: string;
    query_echo: Record<string, unknown>;
    total: number;
  };

  /** Both surfaces of a result: the structured page and the CommonMark reading of content[]. */
  function surfaces(result: Awaited<ReturnType<typeof runToolContract>>) {
    expect(result.isError).toBeFalsy();
    return {
      structured: eurlex_get_cases.output.parse(result.structuredContent) as Structured,
      notice: (result.structuredContent as { notice?: string }).notice,
      text: contentText(result),
      read: readCommonMark(contentText(result)),
    };
  }

  describe('calls that never re-query (characterization)', () => {
    it('returns the judgment and AG opinion of C-131/12 alone, after one page query', async () => {
      serveRecords();

      const { structured, notice } = surfaces(
        await runToolContract(eurlex_get_cases, { case_number: 'C-131/12' }),
      );

      expect(structured.cases.map((c) => [c.celex_number, c.resource_type])).toEqual([
        ['62012CJ0131', 'Judgment'],
        ['62012CC0131', 'AG Opinion'],
      ]);
      expect(structured.query_echo.include_derivative).toBe(false);
      expect(notice).toBeUndefined();
      expect(pageQueries()).toHaveLength(1);
    });

    it.each([
      ['include_derivative: true', { include_derivative: true }, ['62025CN0866']],
      ['an offset above 0', { offset: 1 }, []],
    ])('sends one page query for C-866/25 with %s', async (_label, extra, celex) => {
      serveRecords();

      const { structured } = surfaces(
        await runToolContract(eurlex_get_cases, { case_number: 'C-866/25', ...extra }),
      );

      expect(structured.cases.map((c) => c.celex_number)).toEqual(celex);
      expect(pageQueries()).toHaveLength(1);
    });

    it('sends one page query for a CELEX-substring case_number', async () => {
      serveRecords();

      const { structured } = surfaces(
        await runToolContract(eurlex_get_cases, { case_number: '62025CN0866' }),
      );

      expect(structured.cases).toEqual([]);
      expect(structured.query_echo).not.toHaveProperty('celex_fragment');
      expect(pageQueries()).toHaveLength(1);
    });

    it.each([
      ['keyword', { keyword: 'Einlagensicherung' }],
      ['case_type', { case_type: 'judgment' }],
      ['member_state', { member_state: 'AT' }],
      ['procedure_type', { procedure_type: 'preliminary_ruling' }],
      ['outcome', { outcome: 'successful' }],
      ['subject', { subject: 'personal data' }],
      ['date_from', { date_from: '2025-01-01' }],
      ['date_to', { date_to: '2026-12-31' }],
    ])(
      'sends one page query and no re-query when %s is set beside a case number',
      async (_label, extra) => {
        serveRecords();

        const { structured } = surfaces(
          await runToolContract(eurlex_get_cases, { case_number: 'C-866/25', ...extra }),
        );

        expect(structured.cases).toEqual([]);
        expect(structured.query_echo.include_derivative).toBe(false);
        expect(pageQueries()).toHaveLength(1);
      },
    );

    it('returns an empty page for C-131/12 in a 2012 date window after one page query', async () => {
      serveRecords();

      const { structured } = surfaces(
        await runToolContract(eurlex_get_cases, {
          case_number: 'C-131/12',
          date_from: '2012-01-01',
          date_to: '2012-12-31',
        }),
      );

      expect(structured.cases).toEqual([]);
      expect(pageQueries()).toHaveLength(1);
    });
  });

  describe('the derivative records of a case number CELLAR files no primary record under', () => {
    it.each([
      ['C-866/25', '62025CN0866'],
      ['C-22/24', '62024CB0022'],
    ])(
      'returns the notice filed under %s, echoing include_derivative true, on both surfaces',
      async (caseNumber, celex) => {
        serveRecords();

        const { structured, notice, text, read } = surfaces(
          await runToolContract(eurlex_get_cases, { case_number: caseNumber }),
        );

        expect(structured.cases.map((c) => [c.celex_number, c.resource_type])).toEqual([
          [celex, 'Judicial Information Notice'],
        ]);
        expect(structured.cases[0]).not.toHaveProperty('ecli');
        expect(structured).toMatchObject({ total: 1, has_more: false });
        expect(structured).not.toHaveProperty('next_offset');
        expect(structured.query_echo.include_derivative).toBe(true);
        expect(notice).toBe(FALLBACK_NOTICE);
        expect(text).toContain(`### ${celex}`);
        expect(text).toContain('**Type:** Judicial Information Notice');
        expect(read).toContain('include_derivative=true');
        expect(read).not.toContain('include_derivative=false');
        expect(read).toContain(`⟨blockquote_open⟩\n\n${notice}\n\n⟨blockquote_close⟩`);
        expect(pageQueries()).toHaveLength(3);
      },
    );

    it('re-runs the page query an include_derivative call sends, in the same call budget', async () => {
      serveRecords();
      await runToolContract(eurlex_get_cases, {
        case_number: 'C-866/25',
        include_derivative: true,
      });
      const [included] = pageQueries();
      mockQuery.mockClear();

      const ctx = createMockContext({ errors: eurlex_get_cases.errors });
      await eurlex_get_cases.handler(
        eurlex_get_cases.input.parse({ case_number: 'C-866/25' }),
        ctx,
      );

      const [first, titleFallback, requery] = pageQueries();
      expect(first).toContain('FILTER NOT EXISTS');
      expect(titleFallback).toContain('?joinedTitle bif:contains');
      expect(requery).toBe(included);
      // The service keys the call's shared SPARQL deadline by its context.
      const pageCalls = mockQuery.mock.calls.filter((call) => isPageQuery(call[0] as string));
      expect(pageCalls.map((call) => call[1])).toEqual([ctx, ctx, ctx]);
    });

    it.each([
      ['court CJEU, the number’s own court', { court: 'CJEU' }],
      [
        'every other filter sent blank',
        {
          court: '',
          keyword: '  ',
          case_type: '',
          member_state: ' ',
          procedure_type: '',
          outcome: '',
          subject: '  ',
          date_from: '',
          date_to: '',
        },
      ],
    ])('falls back with %s', async (_label, extra) => {
      serveRecords();

      const { structured, notice } = surfaces(
        await runToolContract(eurlex_get_cases, { case_number: 'C-866/25', ...extra }),
      );

      expect(structured.cases.map((c) => c.celex_number)).toEqual(['62025CN0866']);
      expect(structured.query_echo.include_derivative).toBe(true);
      expect(notice).toBe(FALLBACK_NOTICE);
    });

    it('does not fall back under court GC, which can never hold a C- case, and offers removing court', async () => {
      serveRecords();

      const { structured, notice } = surfaces(
        await runToolContract(eurlex_get_cases, { case_number: 'C-866/25', court: 'GC' }),
      );

      expect(structured.cases).toEqual([]);
      expect(structured.query_echo.include_derivative).toBe(false);
      expect(notice).toBe(
        'No case law records matched the search criteria (case_number=C-866/25, celex_fragment=2025C*0866, court=GC, include_derivative=false). Broaden the search by trying a different case_number or removing court.',
      );
      expect(pageQueries()).toHaveLength(1);
    });

    it('pages a fallback page with a continuation that names include_derivative', async () => {
      serveRecords();

      const first = surfaces(
        await runToolContract(eurlex_get_cases, { case_number: 'C-2/25', limit: 1 }),
      );

      expect(first.structured.cases.map((c) => c.celex_number)).toEqual(['62025CB0002']);
      expect(first.structured).toMatchObject({ total: 1, has_more: true, next_offset: 1 });
      expect(first.structured.query_echo.include_derivative).toBe(true);
      expect(first.notice).toBe(
        `${FALLBACK_NOTICE} More records match beyond this page; call again with include_derivative=true and offset=1.`,
      );
      expect(first.text).toContain('**Next offset:** 1');
      expect(first.read).toContain(`⟨blockquote_open⟩\n\n${first.notice}\n\n⟨blockquote_close⟩`);

      // The continuation the notice names reads the next record.
      mockQuery.mockClear();
      const second = surfaces(
        await runToolContract(eurlex_get_cases, {
          case_number: 'C-2/25',
          limit: 1,
          include_derivative: true,
          offset: 1,
        }),
      );
      expect(second.structured.cases.map((c) => c.celex_number)).toEqual(['62025CN0002']);
      expect(second.structured.has_more).toBe(false);
      expect(pageQueries()).toHaveLength(1);
    });

    it('says no derivative record is filed under C-990/12 after its second page query', async () => {
      serveRecords();

      const { structured, notice, read } = surfaces(
        await runToolContract(eurlex_get_cases, { case_number: 'C-990/12' }),
      );

      expect(structured.cases).toEqual([]);
      expect(structured.query_echo.include_derivative).toBe(false);
      expect(notice).toBe(
        `No case law records matched the search criteria (case_number=C-990/12, celex_fragment=2012C*0990, include_derivative=false). ${NONE_FILED} Broaden the search by trying a different case_number.`,
      );
      expect(read).toContain(`⟨blockquote_open⟩\n\n${notice}\n\n⟨blockquote_close⟩`);
      expect(pageQueries()).toHaveLength(3);
    });

    it('does not offer removing court when it names the case number’s own court', async () => {
      serveRecords();

      const { notice } = surfaces(
        await runToolContract(eurlex_get_cases, { case_number: 'C-990/12', court: 'CJEU' }),
      );

      expect(notice).toBe(
        `No case law records matched the search criteria (case_number=C-990/12, celex_fragment=2012C*0990, court=CJEU, include_derivative=false). ${NONE_FILED} Broaden the search by trying a different case_number.`,
      );
      expect(pageQueries()).toHaveLength(3);
    });

    it('does not offer removing the own court beside a filter that disables the fallback', async () => {
      serveRecords();

      const { notice } = surfaces(
        await runToolContract(eurlex_get_cases, {
          case_number: 'T-97/23',
          court: 'GC',
          date_to: '2020-12-31',
        }),
      );

      expect(notice).toBe(
        'No case law records matched the search criteria (case_number=T-97/23, celex_fragment=2023T*0097, court=GC, include_derivative=false, date_to=2020-12-31). Broaden the search by trying a different case_number or expanding the date range.',
      );
      expect(pageQueries()).toHaveLength(1);
    });
  });

  describe('a re-query CELLAR does not answer', () => {
    it.each([
      [
        'a spent call budget',
        () => serviceUnavailable(BUDGET_SPENT, { reason: 'sparql_timeout', retryable: true }),
      ],
      [
        'an outage',
        () =>
          serviceUnavailable('CELLAR SPARQL HTTP 503 (failed after 4 attempts)', { status: 503 }),
      ],
    ])(
      'keeps the empty page after %s, saying the records went unchecked',
      async (_label, error) => {
        serveRecords(async () => {
          throw error();
        });

        const { structured, notice, read } = surfaces(
          await runToolContract(eurlex_get_cases, { case_number: 'C-866/25' }),
        );

        expect(structured).toMatchObject({ cases: [], total: 0, has_more: false });
        expect(structured.query_echo.include_derivative).toBe(false);
        expect(notice).toBe(
          `No case law records matched the search criteria (case_number=C-866/25, celex_fragment=2025C*0866, include_derivative=false). ${UNCHECKED} Broaden the search by trying a different case_number.`,
        );
        expect(read).toContain(`⟨blockquote_open⟩\n\n${notice}\n\n⟨blockquote_close⟩`);
        expect(pageQueries()).toHaveLength(3);
      },
    );

    it('ends the call when the caller cancels during the re-query', async () => {
      const controller = new AbortController();
      serveRecords(async () => {
        controller.abort();
        throw serviceUnavailable('CELLAR SPARQL request aborted', { reason: 'sparql_timeout' });
      });

      await expect(
        eurlex_get_cases.handler(
          eurlex_get_cases.input.parse({ case_number: 'C-866/25' }),
          createMockContext({ errors: eurlex_get_cases.errors, signal: controller.signal }),
        ),
      ).rejects.toThrow('aborted');
      expect(pageQueries()).toHaveLength(3);
    });

    it('fails with sparql_error when CELLAR rejects the re-query', async () => {
      serveRecords(async () => {
        throw validationError('CELLAR SPARQL error: Virtuoso 37000 Error SQ156', {
          reason: 'sparql_error',
          retryable: false,
        });
      });

      const result = await runToolContract(eurlex_get_cases, { case_number: 'C-866/25' });

      expect(result.isError).toBe(true);
      const error = (
        result.structuredContent as { error?: { code?: number; data?: { reason?: string } } }
      ).error;
      expect(error?.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error?.data?.reason).toBe('sparql_error');
      expect(contentText(result)).toContain('CELLAR SPARQL error');
    });
  });
});

// --- #219: joined-case resolution via cdm:case-law_joins_case_court + guarded title fallback ---

describe('eurlex_get_cases joined-case resolution (#219)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockMaxResults = 100;
  });

  const TYPE = 'http://publications.europa.eu/resource/authority/resource-type/';
  const DERIVATIVE_TYPES = new Set(['INFO_JUDICIAL', 'ABSTRACT_JUR', 'SUM_JUR', 'CORRIGENDUM']);

  interface JoinedStubRecord {
    /** CELEX of the AG opinion linked via `cdm:case-law_has_conclusions_opinion_advocate-general`. */
    agOpinionCelex?: string;
    celex: string;
    date: string;
    ecli?: string;
    /** Direct `cdm:case-law_joins_case_court` target IRIs (expanded). */
    joinsCaseUris?: string[];
    /** Target IRIs reachable via `cdm:case-law_joins_case_court` → `owl:sameAs` (CELLAR `case_court` nodes). */
    joinsSameAsUris?: string[];
    title?: string;
    type: string;
  }

  const JOINED_RECORDS: readonly JoinedStubRecord[] = [
    // Primary joined judgment + AG opinion for C-182/22 & C-189/22
    {
      celex: '62022CJ0182',
      type: 'JUDG',
      date: '2024-06-20',
      ecli: 'ECLI:EU:C:2024:531',
      title:
        'Judgment of the Court (Third Chamber) of 20 June 2024. # JU and SO v Scalable Capital GmbH. # Request for a preliminary ruling from the Amtsgericht München. # Protection of personal data. # Joined Cases C-182/22 and C-189/22.',
      joinsCaseUris: [
        'http://publications.europa.eu/resource/case/celex%3A62022CJ0189',
        'http://publications.europa.eu/resource/case/C-189%2F22',
      ],
      agOpinionCelex: '62022CC0182',
    },
    {
      celex: '62022CC0182',
      type: 'OPIN_AG',
      date: '2023-10-26',
      ecli: 'ECLI:EU:C:2023:820',
      title:
        'Opinion of Advocate General Collins delivered on 26 October 2023. # Joined Cases C-182/22 and C-189/22.',
    },
    {
      celex: '62022CN0189',
      type: 'INFO_JUDICIAL',
      date: '2022-06-07',
      title: 'Case C-189/22: Request for a preliminary ruling from the Amtsgericht München',
    },
    // Range-titled CJEU joined case (C-501/12 to C-506/12) where AG opinion lacks direct joins_case_court
    {
      celex: '62012CJ0501',
      type: 'JUDG',
      date: '2014-06-19',
      ecli: 'ECLI:EU:C:2014:2005',
      title:
        'Judgment of the Court (Second Chamber) of 19 June 2014. # Thomas Specht and Others. # Joined Cases C-501/12 to C-506/12.',
      joinsCaseUris: ['http://publications.europa.eu/resource/case/celex%3A62012CJ0503'],
      agOpinionCelex: '62012CC0501',
    },
    {
      celex: '62012CC0501',
      type: 'OPIN_AG',
      date: '2013-11-28',
      ecli: 'ECLI:EU:C:2013:779',
      title:
        'Opinion of Advocate General Bot delivered on 28 November 2013. # Joined Cases C-501/12 to C-506/12.',
    },
    // Range-titled GC joined case (T-387/06 to T-390/06)
    {
      celex: '62006TJ0387',
      type: 'JUDG',
      date: '2010-09-09',
      ecli: 'ECLI:EU:T:2010:377',
      joinsCaseUris: ['http://publications.europa.eu/resource/case/celex%3A62006TJ0388'],
    },
    // CELLAR case_court node reached only via owl:sameAs (62024CO0072 for C-73/24)
    {
      celex: '62024CO0072',
      type: 'ORDER',
      date: '2024-05-15',
      joinsSameAsUris: ['http://publications.europa.eu/resource/case/C-73%2F24'],
    },
    // Suffixed appeal URI shape (%20P) without an unsuffixed URI (62023CC0734 for C-735/23)
    {
      celex: '62023CC0734',
      type: 'OPIN_AG',
      date: '2025-02-01',
      joinsCaseUris: ['http://publications.europa.eu/resource/case/C-735%2F23%20P'],
    },
    // Bare /resource/case/{CELEX} shape (62023CJ0696 for C-704/23)
    {
      celex: '62023CJ0696',
      type: 'JUDG',
      date: '2025-03-10',
      joinsCaseUris: ['http://publications.europa.eu/resource/case/62023CJ0704'],
    },
    // Civil Service Tribunal joined case (F-45/08 -> 62007FJ0099)
    {
      celex: '62007FJ0099',
      type: 'JUDG',
      date: '2009-09-29',
      joinsCaseUris: ['http://publications.europa.eu/resource/case/celex%3A62008FJ0045'],
    },
    // Pre-1989 joined case (12/60 -> 61960CJ0009)
    {
      celex: '61960CJ0009',
      type: 'JUDG',
      date: '1961-07-14',
      joinsCaseUris: ['http://publications.europa.eu/resource/case/celex%3A61960CJ0012'],
    },
    // Older joined case lacking cdm:case-law_joins_case_court (T-320/01 -> 62001TJ0124)
    {
      celex: '62001TJ0124',
      type: 'JUDG',
      date: '2003-06-04',
      ecli: 'ECLI:EU:T:2003:155',
      title:
        'Judgment of the Court of First Instance (single Judge) of 4 June 2003. # Pietro Del Vaglio v Commission of the European Communities. # Officials - Weighting - Pension. # Joined cases T-124/01 and T-320/01.',
    },
    // Cross-court appeal mentioning Joined Cases T-124/01 and T-320/01 in its title (must NOT match T-320/01!)
    {
      celex: '62003CO0352',
      type: 'ORDER',
      date: '2004-06-10',
      title:
        'Order of the Court of 10 June 2004 in Case C-352/03 P: Appeal against the judgment in Joined Cases T-124/01 and T-320/01.',
    },
    // Truly pending case with only a lodging notice (C-866/25)
    {
      celex: '62025CN0866',
      type: 'INFO_JUDICIAL',
      date: '2025-12-31',
      title:
        'Case C-866/25, Einlagensicherung: Request for a preliminary ruling from the Oberster Gerichtshof (Austria) lodged on 31 December 2025',
    },
  ];
  const RECORD_BY_CELEX = new Map(JOINED_RECORDS.map((r) => [r.celex, r]));

  const isPageQuery = (sparql: string) => sparql.includes('GROUP BY ?celexNumber');
  const isTitleFallbackQuery = (sparql: string) =>
    isPageQuery(sparql) && sparql.includes('?joinedTitle bif:contains');
  const admitsNotices = (sparql: string) => /\[[A-Z]*ABN\]/.test(sparql);
  const pageQueries = () =>
    mockQuery.mock.calls.map((call) => call[0] as string).filter(isPageQuery);

  /** Expand `VALUES ?joinedCase { ... }` IRIs using declared PREFIXes. */
  function joinedCaseIris(sparql: string): string[] {
    const prefixes = new Map(
      [...sparql.matchAll(/PREFIX (\w+): <([^>]*)>/g)].map(([, name, iri]) => [name, iri]),
    );
    const block = /VALUES \?joinedCase \{([^}]*)\}/.exec(sparql)?.[1];
    if (!block) return [];
    return block
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((term) => {
        if (term.startsWith('<') && term.endsWith('>')) return term.slice(1, -1);
        const colon = term.indexOf(':');
        const prefix = term.slice(0, colon);
        const local = term.slice(colon + 1);
        const base = prefixes.get(prefix);
        if (!base) throw new Error(`Undeclared prefix "${prefix}" in ${term}`);
        return `${base}${local}`;
      });
  }

  /**
   * Simulate CELLAR evaluation over {@link JOINED_RECORDS}: direct CELEX arm,
   * `cdm:case-law_joins_case_court` (+ optional `owl:sameAs`), 1-hop AG opinion,
   * guarded English-title fallback, plus outer `court`, `case_type`, derivative
   * exclusion, date bounds, and LIMIT/OFFSET.
   */
  function evaluateJoinedPage(sparql: string): Binding[] {
    const typeTriple = /\?work cdm:work_has_resource-type <[^>]*\/([A-Z_]+)> \./.exec(sparql)?.[1];
    const typeValues = /VALUES \?selectedCaseType \{([^}]*)\}/.exec(sparql)?.[1];
    const requiredTypes = typeTriple
      ? [typeTriple]
      : typeValues
        ? [...typeValues.matchAll(/\/([A-Z_]+)>/g)].map((m) => m[1])
        : undefined;
    const excludesDerivative = sparql.includes('FILTER NOT EXISTS');
    const courtLetter = /FILTER\(SUBSTR\(STR\(\?celexNumber\), 6, 1\) = "([CTF])"\)/.exec(
      sparql,
    )?.[1];
    const from = /FILTER\(\?date >= "([^"]+)"/.exec(sparql)?.[1];
    const to = /FILTER\(\?date <= "([^"]+)"/.exec(sparql)?.[1];
    const [, limit = '0', offset = '0'] = /LIMIT (\d+) OFFSET (\d+)/.exec(sparql) ?? [];

    let matched: JoinedStubRecord[];
    if (isTitleFallbackQuery(sparql)) {
      const fts = /\?joinedTitle bif:contains "([^"]+)"/.exec(sparql)?.[1] ?? '';
      const phrases = [...fts.matchAll(/'([^']+)'/g)].map((m) => m[1] ?? '');
      const hasJoinedGuard = sparql.includes('CONTAINS(LCASE(STR(?joinedTitle)), "joined case")');
      const regexMatch = /FILTER\(REGEX\(STR\(\?joinedTitle\), "([^"]+)", "i"\)\)/.exec(
        sparql,
      )?.[1];
      const confirmRe = regexMatch ? new RegExp(regexMatch.replace(/\\\\/g, '\\'), 'i') : undefined;
      matched = JOINED_RECORDS.filter((r) => {
        if (!r.title) return false;
        const normalizedTokens = r.title
          .toLowerCase()
          .replace(/[^\p{L}\p{N}]+/gu, ' ')
          .trim();
        const ftsHit = phrases.every((phrase) =>
          normalizedTokens.includes(phrase.toLowerCase().trim()),
        );
        if (!ftsHit) return false;
        if (hasJoinedGuard && !r.title.toLowerCase().includes('joined case')) return false;
        if (confirmRe && !confirmRe.test(r.title)) return false;
        return true;
      });
    } else {
      const joinedIris = new Set(joinedCaseIris(sparql));
      const followsSameAs = sparql.includes('owl:sameAs');
      const followsAg = sparql.includes('cdm:case-law_has_conclusions_opinion_advocate-general');
      const directMatches = new Set<string>();
      const joinedRulings = new Set<string>();
      for (const r of JOINED_RECORDS) {
        if (reaches(sparql, r.celex)) directMatches.add(r.celex);
        const directHit = r.joinsCaseUris?.some((u) => joinedIris.has(u)) ?? false;
        const sameAsHit =
          followsSameAs && (r.joinsSameAsUris?.some((u) => joinedIris.has(u)) ?? false);
        if (directHit || sameAsHit) joinedRulings.add(r.celex);
      }
      const agMatches = new Set<string>();
      if (followsAg) {
        for (const rulingCelex of joinedRulings) {
          const ag = RECORD_BY_CELEX.get(rulingCelex)?.agOpinionCelex;
          if (ag) agMatches.add(ag);
        }
      }
      matched = JOINED_RECORDS.filter(
        (r) => directMatches.has(r.celex) || joinedRulings.has(r.celex) || agMatches.has(r.celex),
      );
    }

    return matched
      .filter(
        (r) =>
          (!courtLetter || r.celex[5] === courtLetter) &&
          (!requiredTypes || requiredTypes.includes(r.type)) &&
          !(excludesDerivative && DERIVATIVE_TYPES.has(r.type)) &&
          (!from || r.date >= from) &&
          (!to || r.date <= to),
      )
      .sort((a, b) => (a.date === b.date ? (a.celex < b.celex ? -1 : 1) : a.date < b.date ? 1 : -1))
      .slice(Number(offset), Number(offset) + Number(limit))
      .map((r) => makeCaseBinding(r.celex, { date: r.date }));
  }

  function serveJoined(overrides?: {
    titleFallback?: () => Promise<Binding[]>;
    derivative?: () => Promise<Binding[]>;
  }) {
    mockQuery.mockImplementation(async (sparql: string) => {
      if (isResolutionQuery(sparql)) {
        return requestedCelex(sparql).flatMap((celex) => {
          const record = RECORD_BY_CELEX.get(celex);
          return record
            ? [
                makeCaseBinding(celex, {
                  date: record.date,
                  types: `${TYPE}${record.type}`,
                  ...(record.ecli ? { ecli: record.ecli } : {}),
                  ...(record.title ? { title: record.title } : {}),
                }),
              ]
            : [];
        });
      }
      if (isCaseLawFactsQuery(sparql)) return [];
      if (isTitleFallbackQuery(sparql)) {
        return overrides?.titleFallback ? overrides.titleFallback() : evaluateJoinedPage(sparql);
      }
      if (isPageQuery(sparql)) {
        return overrides?.derivative && admitsNotices(sparql)
          ? overrides.derivative()
          : evaluateJoinedPage(sparql);
      }
      return [];
    });
  }

  it('characterization: pending case C-866/25 falls back to its derivative notice with DERIVATIVE_PAGE_NOTICE', async () => {
    serveJoined();

    const result = await runToolContract(eurlex_get_cases, { case_number: 'C-866/25' });
    expect(result.isError).toBeFalsy();
    const structured = eurlex_get_cases.output.parse(result.structuredContent);
    expect(structured.cases.map((c) => c.celex_number)).toEqual(['62025CN0866']);
    expect(structured.query_echo.include_derivative).toBe(true);
    expect((result.structuredContent as { notice?: string }).notice).toContain(
      'CELLAR holds no judgment, order, or AG opinion under the case number',
    );
  });

  it('resolves secondary joined case C-189/22 to both 62022CJ0182 and 62022CC0182 without derivative fallback, on both surfaces', async () => {
    serveJoined();

    const result = await runToolContract(eurlex_get_cases, { case_number: 'C-189/22' });
    expect(result.isError).toBeFalsy();
    const structured = eurlex_get_cases.output.parse(result.structuredContent);
    expect(structured.cases.map((c) => [c.celex_number, c.resource_type])).toEqual([
      ['62022CJ0182', 'Judgment'],
      ['62022CC0182', 'AG Opinion'],
    ]);
    expect(structured.query_echo.include_derivative).toBe(false);
    expect((result.structuredContent as { notice?: string }).notice).toBeUndefined();
    expect(pageQueries()).toHaveLength(1);
    const md = readCommonMark(contentText(result));
    expect(md).toContain('62022CJ0182');
    expect(md).toContain('62022CC0182');
    expect(md).not.toContain('62022CN0189');
  });

  it.each([
    ['range-titled CJEU case C-503/12', 'C-503/12', ['62012CJ0501', '62012CC0501']],
    ['range-titled GC case T-388/06', 'T-388/06', ['62006TJ0387']],
    ['owl:sameAs CELLAR case_court node C-73/24', 'C-73/24', ['62024CO0072']],
    ['suffixed %20P case C-735/23', 'C-735/23', ['62023CC0734']],
    ['bare /resource/case/{CELEX} C-704/23', 'C-704/23', ['62023CJ0696']],
    ['Civil Service Tribunal joined case F-45/08', 'F-45/08', ['62007FJ0099']],
    ['pre-1989 joined case 12/60', '12/60', ['61960CJ0009']],
  ])('resolves %s in one primary query', async (_label, caseNumber, expectedCelex) => {
    serveJoined();

    const result = await runToolContract(eurlex_get_cases, { case_number: caseNumber });
    expect(result.isError).toBeFalsy();
    const structured = eurlex_get_cases.output.parse(result.structuredContent);
    expect(structured.cases.map((c) => c.celex_number)).toEqual(expectedCelex);
    expect(structured.query_echo.include_derivative).toBe(false);
    expect(pageQueries()).toHaveLength(1);
  });

  it('respects case_type, court, date bounds, and include_derivative on joined cases', async () => {
    serveJoined();

    const judgmentOnly = eurlex_get_cases.output.parse(
      (await runToolContract(eurlex_get_cases, { case_number: 'C-189/22', case_type: 'judgment' }))
        .structuredContent,
    );
    expect(judgmentOnly.cases.map((c) => c.celex_number)).toEqual(['62022CJ0182']);

    const agOnly = eurlex_get_cases.output.parse(
      (
        await runToolContract(eurlex_get_cases, {
          case_number: 'C-189/22',
          case_type: 'ag_opinion',
        })
      ).structuredContent,
    );
    expect(agOnly.cases.map((c) => c.celex_number)).toEqual(['62022CC0182']);

    const wrongCourt = eurlex_get_cases.output.parse(
      (await runToolContract(eurlex_get_cases, { case_number: 'C-189/22', court: 'GC' }))
        .structuredContent,
    );
    expect(wrongCourt.cases).toEqual([]);

    const dateBounded = eurlex_get_cases.output.parse(
      (
        await runToolContract(eurlex_get_cases, {
          case_number: 'C-189/22',
          date_from: '2024-01-01',
        })
      ).structuredContent,
    );
    expect(dateBounded.cases.map((c) => c.celex_number)).toEqual(['62022CJ0182']);

    const withDerivative = eurlex_get_cases.output.parse(
      (
        await runToolContract(eurlex_get_cases, {
          case_number: 'C-189/22',
          include_derivative: true,
        })
      ).structuredContent,
    );
    expect(withDerivative.cases.map((c) => c.celex_number)).toEqual([
      '62022CJ0182',
      '62022CC0182',
      '62022CN0189',
    ]);
  });

  it('resolves older joined case T-320/01 lacking joins_case_court via guarded English-title fallback and excludes cross-court appeals', async () => {
    serveJoined();

    const result = await runToolContract(eurlex_get_cases, { case_number: 'T-320/01' });
    expect(result.isError).toBeFalsy();
    const structured = eurlex_get_cases.output.parse(result.structuredContent);
    expect(structured.cases.map((c) => c.celex_number)).toEqual(['62001TJ0124']);
    expect(structured.query_echo.include_derivative).toBe(false);
    expect((result.structuredContent as { notice?: string }).notice).toBeUndefined();
    // Primary page query missed, guarded title fallback hit, derivative recheck skipped.
    const queries = pageQueries();
    expect(queries).toHaveLength(2);
    expect(isTitleFallbackQuery(queries[1] ?? '')).toBe(true);
    expect(queries.some(admitsNotices)).toBe(false);
    const md = readCommonMark(contentText(result));
    expect(md).toContain('62001TJ0124');
    expect(md).not.toContain('62003CO0352');
  });

  it('degrades gracefully to derivative fallback if guarded title fallback hits ServiceUnavailable, and rethrows AbortError or sparql_error', async () => {
    serveJoined({
      titleFallback: async () => {
        throw serviceUnavailable('CELLAR SPARQL query timed out', {
          reason: 'sparql_timeout',
          retryable: true,
        });
      },
    });
    const degraded = await runToolContract(eurlex_get_cases, { case_number: 'C-866/25' });
    expect(degraded.isError).toBeFalsy();
    expect(
      eurlex_get_cases.output.parse(degraded.structuredContent).cases.map((c) => c.celex_number),
    ).toEqual(['62025CN0866']);

    // Caller cancellation must propagate immediately without running derivative fallback.
    mockQuery.mockReset();
    const controller = new AbortController();
    serveJoined({
      titleFallback: async () => {
        controller.abort();
        throw serviceUnavailable('CELLAR SPARQL request aborted', { reason: 'sparql_timeout' });
      },
    });
    await expect(
      eurlex_get_cases.handler(
        eurlex_get_cases.input.parse({ case_number: 'C-866/25' }),
        createMockContext({ errors: eurlex_get_cases.errors, signal: controller.signal }),
      ),
    ).rejects.toThrow('aborted');
    expect(pageQueries()).toHaveLength(2);

    // Non-transient sparql_error must propagate immediately.
    mockQuery.mockReset();
    serveJoined({
      titleFallback: async () => {
        throw validationError('CELLAR SPARQL error: Virtuoso 37000 Error SQ156', {
          reason: 'sparql_error',
          retryable: false,
        });
      },
    });
    const failed = await runToolContract(eurlex_get_cases, { case_number: 'C-866/25' });
    expect(failed.isError).toBe(true);
    expect(
      (failed.structuredContent as { error?: { data?: { reason?: string } } }).error?.data?.reason,
    ).toBe('sparql_error');
    expect(pageQueries()).toHaveLength(2);
  });

  it('emits only SPARQL-safe IRIs and stays within CELLAR’s 8,192-byte limit even combined with all 185 subjects and all filters', async () => {
    const SUBJECT_MATTER =
      'http://publications.europa.eu/resource/authority/case-law-subject-matter/';
    const concepts = Array.from(
      { length: 185 },
      (_, i) => `${SUBJECT_MATTER}S${String(i).padStart(8, '0')}`,
    );
    mockQuery.mockImplementation(async (sparql: string) => {
      if (sparql.includes('skos:inScheme')) {
        return concepts.map((concept, i) => ({
          concept: { type: 'uri', value: concept },
          label: { type: 'literal', value: `Subject ${i}` },
        }));
      }
      return [];
    });

    await runToolContract(eurlex_get_cases, {
      case_number: 'C-189/22',
      court: 'CJEU',
      case_type: 'ag_opinion',
      member_state: 'DEU',
      procedure_type: 'preliminary_ruling',
      outcome: 'successful',
      subject: 'e',
      date_from: '2022-01-01',
      date_to: '2025-12-31',
      limit: 100,
    });

    const page = pageQueries()[0] ?? '';
    const iris = joinedCaseIris(page);
    expect(iris.length).toBeGreaterThan(0);
    for (const iri of iris) expect(isSafeSparqlIri(iri), iri).toBe(true);
    expect(sparqlRequestBytes(page)).toBeLessThanOrEqual(CELLAR_REQUEST_LIMIT_BYTES);
  });

  it('does not emit a dead-end next_offset when guarded title fallback overflows limit, advising a higher limit instead', async () => {
    serveJoined({
      titleFallback: async () => [
        makeCaseBinding('62001TJ0124', { date: '2003-06-04' }),
        makeCaseBinding('62001TC0124', { date: '2003-03-06' }),
      ],
    });

    const result = await runToolContract(eurlex_get_cases, {
      case_number: 'T-320/01',
      limit: 1,
    });
    expect(result.isError).toBeFalsy();
    const structured = eurlex_get_cases.output.parse(result.structuredContent);
    expect(structured.cases).toHaveLength(1);
    expect(structured.has_more).toBe(false);
    expect(structured).not.toHaveProperty('next_offset');
    const notice = (result.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).toContain('limit=1');
    expect(notice).toContain('higher limit');
    expect(notice).not.toContain('offset=1');
  });

  // --- An English-title fallback page past limit discloses the cut (#229 sibling) ---

  /** CELEX of the i-th synthetic record the English-title fallback finds. */
  const titleCelex = (i: number) => `62001TJ${String(200 + i).padStart(4, '0')}`;

  /**
   * The English-title fallback answers with `titleRows` judgments and the primary page
   * with `primaryRows`; the resolution follow-up returns each CELEX as its own work.
   */
  function serveTitleRows(titleRows: number, primaryRows = 0): void {
    const rowsOf = (count: number) =>
      Array.from({ length: count }, (_, i) =>
        makeCaseBinding(titleCelex(i), { date: '2003-06-04' }),
      );
    mockQuery.mockImplementation(async (sparql: string) => {
      if (isResolutionQuery(sparql)) {
        return requestedCelex(sparql).map((celex) =>
          makeCaseBinding(celex, { date: '2003-06-04', types: `${TYPE}JUDG` }),
        );
      }
      if (isCaseLawFactsQuery(sparql)) return [];
      if (isTitleFallbackQuery(sparql)) return rowsOf(titleRows);
      return isPageQuery(sparql) ? rowsOf(primaryRows) : [];
    });
  }

  it('characterization: an English-title fallback page of exactly limit rows is uncut and silent', async () => {
    serveTitleRows(3);

    const result = await runToolContract(eurlex_get_cases, { case_number: 'T-320/01', limit: 3 });

    expect(result.isError).toBeFalsy();
    expect(pageQueries().find(isTitleFallbackQuery)).toContain('LIMIT 4 OFFSET 0');
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured).toMatchObject({ total: 3, offset: 0, has_more: false });
    for (const key of ['next_offset', 'truncated', 'shown', 'cap', 'notice']) {
      expect(structured).not.toHaveProperty(key);
    }
    expect(contentText(result)).toContain('**Has more:** false');
  });

  it('characterization: a case_number page with more primary rows pages on by offset', async () => {
    serveTitleRows(0, 4);

    const result = await runToolContract(eurlex_get_cases, { case_number: 'T-320/01', limit: 3 });

    expect(result.isError).toBeFalsy();
    expect(pageQueries().some(isTitleFallbackQuery)).toBe(false);
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured).toMatchObject({
      total: 3,
      has_more: true,
      next_offset: 3,
      truncated: true,
      shown: 3,
      cap: 3,
      notice: 'More cases match beyond this page; call again with offset=3.',
    });
    const text = contentText(result);
    expect(text).toContain('**Next offset:** 3');
    expect(readCommonMark(text)).toContain(
      '⟨blockquote_open⟩\n\nMore cases match beyond this page; call again with offset=3.\n\n⟨blockquote_close⟩',
    );
  });

  it.each([
    ['a limit below the per-call maximum', { limit: 3 }, 100, 3, 100, true],
    ['the per-call maximum of 100', { limit: 100 }, 100, 100, 100, false],
    ['a service ceiling of 5 below the limit', { limit: 20 }, 5, 5, 5, false],
    ['a limit below a service ceiling of 10', { limit: 3 }, 10, 3, 10, true],
  ] as const)(
    'cuts an English-title fallback page at %s: truncated, no next_offset, one notice',
    async (_label, limits, ceiling, pageLimit, maxPageLimit, higherLimit) => {
      mockMaxResults = ceiling;
      serveTitleRows(pageLimit + 1);

      const result = await runToolContract(eurlex_get_cases, {
        case_number: 'T-320/01',
        ...limits,
      });

      expect(result.isError).toBeFalsy();
      expect(pageQueries().find(isTitleFallbackQuery)).toContain(`LIMIT ${pageLimit + 1} OFFSET 0`);
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({
        total: pageLimit,
        offset: 0,
        has_more: false,
        truncated: true,
        shown: pageLimit,
        cap: pageLimit,
      });
      expect(structured).not.toHaveProperty('next_offset');
      const celex = eurlex_get_cases.output
        .parse(result.structuredContent)
        .cases.map((c) => c.celex_number);
      expect(celex).toHaveLength(pageLimit);
      expect(celex).not.toContain(titleCelex(pageLimit));

      const notice = structured.notice as string;
      expect(notice).toContain(
        `More joined-case records matched the English-title fallback beyond limit=${pageLimit}, and no later page continues this list (the English-title fallback runs at offset 0 only).`,
      );
      expect(notice).not.toMatch(/offset=\d/);
      if (higherLimit) {
        expect(notice).toContain(
          `Call again with a higher limit (up to ${maxPageLimit}) to see more of them.`,
        );
      } else {
        expect(notice).toContain(
          `No higher limit reaches more of them: ${maxPageLimit} is the per-call maximum.`,
        );
        expect(notice).not.toContain('Call again');
      }

      const text = contentText(result);
      expect(text).toContain('**Has more:** false');
      expect(text).not.toContain('**Next offset:**');
      expect(text).toContain('**truncated:** true');
      expect(text).toContain(`**shown:** ${pageLimit}`);
      expect(text).toContain(`**cap:** ${pageLimit}`);
      expect(text.split(notice)).toHaveLength(2);
      expect(readCommonMark(text)).toContain(
        `⟨blockquote_open⟩\n\n${notice}\n\n⟨blockquote_close⟩`,
      );
    },
  );

  it('lists the English-title fallback page among has_more false cases and its cut in notice', () => {
    const hasMore = eurlex_get_cases.output.shape.has_more.description ?? '';
    expect(hasMore).toContain('English-title fallback');
    const enrichment = eurlex_get_cases.enrichment as Record<string, z.ZodType>;
    expect(enrichment.notice?.description ?? '').toMatch(/title fallbacks/);
  });

  it('discloses an unchecked guarded title fallback on an otherwise empty page', async () => {
    serveJoined({
      titleFallback: async () => {
        throw serviceUnavailable('CELLAR SPARQL query timed out', {
          reason: 'sparql_timeout',
          retryable: true,
        });
      },
      derivative: async () => [],
    });

    const result = await runToolContract(eurlex_get_cases, { case_number: 'T-320/01' });
    expect(result.isError).toBeFalsy();
    const notice = (result.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).toContain('CELLAR did not answer the joined-case title check');
    expect(notice).toContain('No derivative record');
  });

  it('discloses an unchecked guarded title fallback when derivative records are returned instead', async () => {
    serveJoined({
      titleFallback: async () => {
        throw serviceUnavailable('CELLAR SPARQL query timed out on Virtuoso', {
          reason: 'sparql_timeout',
          retryable: false,
        });
      },
      derivative: async () => [makeCaseBinding('62001TN0320', { date: '2002-01-19' })],
    });

    const result = await runToolContract(eurlex_get_cases, { case_number: 'T-320/01' });
    expect(result.isError).toBeFalsy();
    const structured = eurlex_get_cases.output.parse(result.structuredContent);
    expect(structured.cases.map((c) => c.celex_number)).toEqual(['62001TN0320']);
    expect(structured.query_echo.include_derivative).toBe(true);
    const notice = (result.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).toContain('derivative records filed under it are returned instead');
    expect(notice).toContain('CELLAR did not answer the joined-case title check');
    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('CELLAR did not answer the joined-case title check');
  });
});

// --- CELLAR refuses a SPARQL POST body over 8,192 bytes with HTTP 403 ---

describe('eurlex_get_cases request size', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockMaxResults = 100;
  });

  const BODY_LIMIT_BYTES = 8_192;
  const SUBJECT_MATTER =
    'http://publications.europa.eu/resource/authority/case-law-subject-matter/';

  /** The raw UTF-8 `application/sparql-query` POST body the real CELLAR service sends for `sparql`, in bytes. */
  async function wireBytes(sparql: string): Promise<number> {
    const actual = await vi.importActual<
      typeof import('@/services/cellar-sparql/cellar-sparql-service.js')
    >('@/services/cellar-sparql/cellar-sparql-service.js');
    const svc = new actual.CellarSparqlService({} as never, {} as never, {
      cellarSparqlEndpoint: 'http://cellar.test/sparql',
      eurLexContentBaseUrl: 'http://content.test',
      sparqlQueryTimeoutMs: 5_000,
      maxSparqlResults: 100,
    });
    let bytes = 0;
    vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
      bytes = Buffer.byteLength(init.body);
      return new Response(JSON.stringify({ head: { vars: [] }, results: { bindings: [] } }));
    });
    try {
      await svc.queryWithContinuation(sparql, createMockContext());
    } finally {
      vi.unstubAllGlobals();
    }
    return bytes;
  }

  /** The concept IRIs a page query's `VALUES ?subject` list names, prefixed names expanded. */
  function subjectValues(sparql: string): string[] {
    const prefixes = new Map(
      [...sparql.matchAll(/PREFIX (\w*): <([^>]*)>/g)].map(([, name, iri]) => [name, iri]),
    );
    const values = /VALUES \?subject \{([^}]*)\}/.exec(sparql)?.[1] ?? '';
    return values
      .trim()
      .split(/\s+/)
      .map((term) => {
        if (term.startsWith('<')) return term.slice(1, -1);
        const [name = '', local = ''] = term.split(':');
        const iri = prefixes.get(name);
        if (iri === undefined) throw new Error(`Undeclared prefix in ${term}`);
        return `${iri}${local}`;
      });
  }

  it('reads a 100-row page and its facts in queries CELLAR accepts, facts on every row', async () => {
    const work = (i: number) =>
      `${CELLAR}${String(i).padStart(8, '0')}-8b3f-11e3-8c37-01aa75ed71a1`;
    const celexFor = (i: number) => `62024CJ${String(i).padStart(4, '0')}`;
    mockQuery.mockImplementation(async (sparql: string) => {
      if (isResolutionQuery(sparql)) {
        return requestedCelex(sparql).map((celex) =>
          makeCaseBinding(celex, { workUri: work(Number(celex.slice(-4))) }),
        );
      }
      if (isCaseLawFactsQuery(sparql)) {
        // Each work named in this facts query, and only those, answer with their country.
        const named = /VALUES \?work \{([^}]*)\}/.exec(sparql)?.[1] ?? '';
        return [...named.matchAll(/<([^>]+)>/g)].map(([, uri]) => ({
          work: { type: 'uri', value: uri ?? '' },
          fact: { type: 'literal', value: 'countries' },
          code: {
            type: 'uri',
            value: 'http://publications.europa.eu/resource/authority/country/AUT',
          },
        }));
      }
      return Array.from({ length: 101 }, (_, i) =>
        makeCaseBinding(celexFor(i), { date: '2024-06-01' }),
      );
    });

    const result = await runToolContract(eurlex_get_cases, { keyword: 'competition', limit: 100 });

    expect(result.isError).toBeFalsy();
    const structured = eurlex_get_cases.output.parse(result.structuredContent);
    expect(structured.cases).toHaveLength(100);
    expect(structured.cases.every((c) => c.countries?.[0] === 'AUT')).toBe(true);
    expect((contentText(result).match(/\*\*Countries:\*\* AUT/g) ?? []).length).toBe(100);
    const sent = mockQuery.mock.calls.map((call) => call[0] as string);
    for (const sparql of sent) {
      expect(await wireBytes(sparql), sparql.slice(0, 80)).toBeLessThanOrEqual(BODY_LIMIT_BYTES);
    }
    // Every work of the page is read for its facts exactly once, in two requests.
    expect(sent.filter(isCaseLawFactsQuery)).toHaveLength(2);
    const factWorks = sent
      .filter(isCaseLawFactsQuery)
      .flatMap((sparql) => [...sparql.matchAll(/<([^>]+-8b3f-[^>]+)>/g)].map(([, uri]) => uri));
    expect(factWorks.sort()).toEqual(Array.from({ length: 100 }, (_, i) => work(i)).sort());
  });

  it('names every concept of a subject matching all 185 labels in a page query CELLAR accepts', async () => {
    // As long as CELLAR's longest code (9 characters), each label holding "e".
    const concepts = Array.from(
      { length: 185 },
      (_, i) => `${SUBJECT_MATTER}S${String(i).padStart(8, '0')}`,
    );
    mockQuery.mockImplementation(async (sparql: string) => {
      if (sparql.includes('skos:inScheme')) {
        return concepts.map((concept, i) => ({
          concept: { type: 'uri', value: concept },
          label: { type: 'literal', value: `Subject ${i}` },
        }));
      }
      return [];
    });

    const result = await runToolContract(eurlex_get_cases, { subject: 'e', limit: 100 });

    expect(result.isError).toBeFalsy();
    const page = mockQuery.mock.calls
      .map((call) => call[0] as string)
      .find((sparql) => sparql.includes('GROUP BY ?celexNumber'));
    expect(subjectValues(page ?? '')).toEqual([...concepts].sort());
    expect(await wireBytes(page ?? '')).toBeLessThanOrEqual(BODY_LIMIT_BYTES);
  });
});

/**
 * The keyword's lookups and the page through the actual CELLAR service, so each
 * request is the body it posts: the shared splitter and the query builders are the
 * production ones, CELLAR a stubbed endpoint.
 */
describe('keyword requests within CELLAR’s 8,192-byte request limit (#208)', () => {
  // `rows` answer the page and, as the works holding each CELEX, its work resolution.
  const onTheWire = (
    input: Record<string, unknown>,
    cellar: { carried?: string[]; corpus?: string[]; rows: Binding[] },
  ) =>
    cellarOnTheWire(mockQuery, () => runToolContract(eurlex_get_cases, input), {
      ...cellar,
      resolutionRows: cellar.rows.flatMap(caseRowAsWorkRows),
    });

  it('splits a 42-character whole-CELEX family lookup in two and matches a sibling only the second carried (#208, #214)', async () => {
    const keyword = `62023CO0097${'0'.repeat(31)}`;
    const sibling = `${keyword}(20)_EXT`;
    const { result, bodies, queries } = await onTheWire(
      { keyword },
      { carried: [keyword, sibling], rows: [makeCaseBinding(sibling, { date: '2024-03-12' })] },
    );

    expect(result.isError).toBeFalsy();
    for (const body of bodies) {
      expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(8192);
    }
    const family = queries.filter((q) => q.includes('VALUES ?kwCelex') && !q.includes('GROUP BY'));
    expect(family).toHaveLength(2);
    expect(family[1]).toContain(`"${sibling}"^^xsd:string`);
    const page = queries.find((q) => q.includes('GROUP BY ?celexNumber')) ?? '';
    expect(page).toContain(`VALUES ?kwCelex { "${keyword}"^^xsd:string "${sibling}"^^xsd:string }`);
    const structured = eurlex_get_cases.output.parse(result.structuredContent);
    expect(structured.cases.map((c) => c.celex_number)).toEqual([sibling]);
    expect(readCommonMark(contentText(result))).toContain(sibling);
  });

  it('answers J0131 with every request within the limit, returning the cases whose CELEX hold it', async () => {
    const holding = ['61981CJ0131(01)', '62013CJ0131', '62010TJ0131'];
    const { result, bodies, queries } = await onTheWire(
      { keyword: 'J0131' },
      {
        corpus: [...holding, '62013CJ0132'],
        rows: [
          makeCaseBinding('62013CJ0131', { date: '2014-05-13' }),
          makeCaseBinding('62010TJ0131', { date: '2012-01-01' }),
        ],
      },
    );

    expect(result.isError).toBeFalsy();
    for (const body of bodies) {
      expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(8192);
    }
    const headLookup = 'SELECT DISTINCT (STRBEFORE(STR(?kwCelex), "J0131") AS ?kwHead)';
    expect(queries.filter((q) => q.includes(headLookup)).length).toBeGreaterThan(1);
    expect(queries.filter((q) => q.includes('SELECT DISTINCT ?kwCelex'))).toEqual([]);
    const page = queries.find((q) => q.includes('GROUP BY ?celexNumber')) ?? '';
    expect(page).toContain(
      `?kwCelex bif:contains "'61981CJ0131*' OR '62013CJ0131*' OR '62010TJ0131*'" .`,
    );
    const structured = eurlex_get_cases.output.parse(result.structuredContent);
    expect(structured.cases.map((c) => c.celex_number)).toEqual(['62013CJ0131', '62010TJ0131']);
    expect(structured.cases.every((c) => c.celex_number.includes('J0131'))).toBe(true);
    expect(readCommonMark(contentText(result))).toContain('62010TJ0131');
  });
});

// --- #223: query_echo and the empty-page notice carry case_number trimmed ---

describe('eurlex_get_cases case_number echo (#223)', () => {
  const sentQueries = () => mockQuery.mock.calls.map(([q]) => q as string);
  const search = (case_number: string) =>
    runToolContract(eurlex_get_cases, { case_number, limit: 1 });

  beforeEach(() => {
    mockQuery.mockReset();
    mockMaxResults = 100;
    mockQuery.mockResolvedValue([]);
  });

  it.each(['', '   '])(
    'accepts a blank case_number %j as unset: the same search, no echo, no notice entry',
    async (blank) => {
      const result = await search(blank);
      const blankQueries = sentQueries();
      mockQuery.mockClear();
      await runToolContract(eurlex_get_cases, { limit: 1 });

      expect(result.isError).toBeFalsy();
      expect(blankQueries).toStrictEqual(sentQueries());
      const structured = result.structuredContent as {
        query_echo: Record<string, unknown>;
        notice: string;
      };
      expect(structured.query_echo).not.toHaveProperty('case_number');
      expect(structured.notice).toBe(
        'No case law records matched the search criteria (include_derivative=false).',
      );
      const text = contentText(result);
      expect(readCommonMark(text)).toContain(
        `⟨blockquote_open⟩\n\n${structured.notice}\n\n⟨blockquote_close⟩`,
      );
      expect(text).not.toContain('case_number');
    },
  );

  it('echoes a padded case_number trimmed: the same queries, page, and content[]', async () => {
    const plain = await search('C-131/12');
    const plainQueries = sentQueries();
    mockQuery.mockClear();

    const padded = await search(' C-131/12 ');

    expect(padded.isError).toBeFalsy();
    expect(sentQueries()).toStrictEqual(plainQueries);
    const structured = padded.structuredContent as {
      query_echo: Record<string, unknown>;
      notice: string;
    };
    expect(structured.query_echo).toMatchObject({
      case_number: 'C-131/12',
      celex_fragment: '2012C*0131',
    });
    expect(structured.notice).toBe(
      'No case law records matched the search criteria (case_number=C-131/12, celex_fragment=2012C*0131, include_derivative=false). No derivative record (notice, abstract, summary, or corrigendum) is filed under the case number either. Broaden the search by trying a different case_number.',
    );
    expect(readCommonMark(contentText(padded))).toContain('case_number="C-131/12"');
    expect(padded.structuredContent).toStrictEqual(plain.structuredContent);
    expect(padded.content).toStrictEqual(plain.content);
  });
});
