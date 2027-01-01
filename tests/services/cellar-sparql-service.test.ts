/**
 * @fileoverview Tests for CellarSparqlService — the xsd:boolean parser and the
 * query methods' projection handling (head.vars survives an empty result set).
 * @module tests/services/cellar-sparql-service.test
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import {
  createMockContext,
  type MockContextLogger,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerConfig } from '@/config/server-config.js';
import { eurlex_document_resource } from '@/mcp-server/resources/definitions/eurlex-document.resource.js';
import { eurlex_document_relations_resource } from '@/mcp-server/resources/definitions/eurlex-document-relations.resource.js';
import { eurlex_browse_subjects } from '@/mcp-server/tools/definitions/eurlex-browse-subjects.tool.js';
import { eurlex_get_cases } from '@/mcp-server/tools/definitions/eurlex-get-cases.tool.js';
import { eurlex_get_document } from '@/mcp-server/tools/definitions/eurlex-get-document.tool.js';
import { eurlex_get_relations } from '@/mcp-server/tools/definitions/eurlex-get-relations.tool.js';
import { eurlex_lookup_celex } from '@/mcp-server/tools/definitions/eurlex-lookup-celex.tool.js';
import { eurlex_query_sparql } from '@/mcp-server/tools/definitions/eurlex-query-sparql.tool.js';
import { eurlex_search_documents } from '@/mcp-server/tools/definitions/eurlex-search-documents.tool.js';
import { withTimeoutAlternative } from '@/mcp-server/tools/timeout-alternative.js';
import { isDegradableCellarError } from '@/services/cellar-sparql/cellar-read.js';
import {
  CellarSparqlService,
  enforceLimitInQuery,
  initCellarSparqlService,
} from '@/services/cellar-sparql/cellar-sparql-service.js';
import { startNarrowerCount } from '@/services/cellar-sparql/eurovoc-hierarchy.js';
import { findHeldCelex } from '@/services/cellar-sparql/held-celex.js';
import { fetchLegislativeProceduresBatch } from '@/services/cellar-sparql/legislative-procedures.js';
import {
  countUnannotatedInterpretingRulings,
  findConsolidationBaseCelex,
} from '@/services/cellar-sparql/relation-traversal.js';

const TEST_SERVER_CONFIG = {
  cellarSparqlEndpoint: 'http://cellar.test/sparql',
  eurLexContentBaseUrl: 'http://content.test',
  sparqlQueryTimeoutMs: 5_000,
  maxSparqlResults: 100,
} satisfies ServerConfig;

function makeService(overrides: Partial<ServerConfig> = {}): CellarSparqlService {
  // config/storage are unused by the query path.
  return new CellarSparqlService({} as unknown as AppConfig, {} as unknown as StorageService, {
    ...TEST_SERVER_CONFIG,
    ...overrides,
  });
}

/*
 * CELLAR error bodies as CELLAR returns them (captured 2026-10-15): SQ156 and
 * SR353 arrive as HTTP 500, a syntax error as HTTP 400.
 */
const SQ156_BODY = `Virtuoso 37000 Error SQ156: Internal Optimized compiler error : subq ot was supposed to be found given the tree in sqlo.c:1119.
Please report the statement compiled.

SPARQL query:
#output-format:application/sparql-results+json
SELECT ?x WHERE { ?x ?y ?z }`;

const SR353_BODY = `Virtuoso 22023 Error SR353: Sorted TOP clause specifies more then 10050 rows to sort. Only 10000 are allowed. Either decrease the offset and/or row count or use a scrollable cursor

SPARQL query:
#output-format:application/sparql-results+json
SELECT ?w ?c WHERE { ?w cdm:resource_legal_id_celex ?c } ORDER BY ?c LIMIT 100 OFFSET 9950`;

const TIMEOUT_BODY =
  'Virtuoso 42000 Error SP031: SPARQL compiler: Estimated query execution time exceeds the limit';

const VECSL_BODY =
  'Virtuoso VECSL Error VECSL: Internal error, ssl referenced before set, please report query to support';

const VECUP_BODY =
  'Virtuoso VECUP Error VECUP: Internal error in vectored updater, please report query to support';

const SP031_COMPILER_BODY =
  'Virtuoso 37000 Error SP031: SPARQL compiler: Undefined namespace prefix "foo"';

const GATEWAY_PAGE =
  '<html><head><title>502 Bad Gateway</title></head><body><center><h1>502 Bad Gateway</h1></center></body></html>';

/** Stub fetch to answer every request with a JSON payload; returns the stub. */
function stubFetchJson(payload: unknown) {
  const fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify(payload),
  }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/**
 * Stub fetch with a JSON payload and capture the SPARQL query actually POSTed,
 * so a test can assert what the LIMIT ceiling did to the caller's query text.
 */
function stubFetchCapturing(payload: unknown): { sentQuery: () => string } {
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: { body: string }) => {
      calls.push(init.body);
      return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
    }),
  );
  return { sentQuery: () => calls[0] ?? '' };
}

/** A SPARQL-results envelope with `n` throwaway rows. */
function rowsPayload(n: number): unknown {
  return {
    head: { vars: ['work'] },
    results: {
      bindings: Array.from({ length: n }, (_, i) => ({
        work: { type: 'uri', value: `http://work/${i}` },
      })),
    },
  };
}

// --- #20: CELLAR serializes xsd:boolean as the lexical "1"/"0", not "true"/"false" ---

describe('CellarSparqlService.parseBoolean', () => {
  it.each([
    ['1', true],
    ['true', true],
    ['0', false],
    ['false', false],
  ] as const)('parses %s → %s', (lexical, expected) => {
    expect(CellarSparqlService.parseBoolean(lexical)).toBe(expected);
  });

  it('returns undefined for absent or unrecognized values (never a false-negative)', () => {
    expect(CellarSparqlService.parseBoolean(undefined)).toBeUndefined();
    expect(CellarSparqlService.parseBoolean('yes')).toBeUndefined();
    expect(CellarSparqlService.parseBoolean('')).toBeUndefined();
  });
});

describe('CellarSparqlService.bindingValue', () => {
  it('extracts a value or returns undefined', () => {
    const binding = { celex: { type: 'literal', value: '32016R0679' } };
    expect(CellarSparqlService.bindingValue(binding, 'celex')).toBe('32016R0679');
    expect(CellarSparqlService.bindingValue(binding, 'missing')).toBeUndefined();
    expect(CellarSparqlService.bindingValue(undefined, 'celex')).toBeUndefined();
  });
});

// --- #23: head.vars carries the projection independent of binding count ---

describe('CellarSparqlService.queryWithVars', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('returns the projected SELECT variables when the result set is empty', async () => {
    stubFetchJson({ head: { vars: ['work', 'celex'] }, results: { bindings: [] } });
    const ctx = createMockContext();

    const result = await makeService().queryWithVars(
      'SELECT ?work ?celex WHERE { ?work cdm:resource_legal_id_celex ?celex . FILTER(STR(?celex) = "X") }',
      ctx,
    );

    expect(result.bindings).toHaveLength(0);
    expect(result.variables).toEqual(['work', 'celex']);
  });

  it('returns variables and bindings together when rows match', async () => {
    stubFetchJson({
      head: { vars: ['work', 'celex'] },
      results: {
        bindings: [
          {
            work: { type: 'uri', value: 'http://publications.europa.eu/resource/cellar/gdpr' },
            celex: { type: 'literal', value: '32016R0679' },
          },
        ],
      },
    });
    const ctx = createMockContext();

    const result = await makeService().queryWithVars('SELECT ?work ?celex WHERE { ?s ?p ?o }', ctx);

    expect(result.variables).toEqual(['work', 'celex']);
    expect(result.bindings).toHaveLength(1);
    expect(CellarSparqlService.bindingValue(result.bindings[0], 'celex')).toBe('32016R0679');
  });

  it('query() returns just the binding rows', async () => {
    stubFetchJson({
      head: { vars: ['work'] },
      results: { bindings: [{ work: { type: 'uri', value: 'http://x' } }] },
    });
    const ctx = createMockContext();

    const bindings = await makeService().query('SELECT ?work WHERE { ?s ?p ?o }', ctx);
    expect(bindings).toHaveLength(1);
  });
});

// --- #52: whether the maxResults ceiling fired must be observable ---
//
// Row count alone cannot disclose truncation: a caller's own `LIMIT 100` that
// genuinely matched 100 rows is indistinguishable from a `LIMIT 500` the server
// clamped to 100. queryWithVars reports the enforcement decision so callers can
// tell the two apart.

describe('CellarSparqlService.queryWithVars limitEnforced (#52)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reports limitEnforced when the query carries no LIMIT and the ceiling appends one', async () => {
    const { sentQuery } = stubFetchCapturing(rowsPayload(100));
    const ctx = createMockContext();

    const result = await makeService().queryWithVars(
      'SELECT ?work WHERE { ?work cdm:resource_legal_id_celex ?celex . }',
      ctx,
    );

    expect(result.limitEnforced).toBe(true);
    expect(sentQuery()).toContain('LIMIT 100');
  });

  it('reports limitEnforced when a LIMIT above the ceiling is rewritten down', async () => {
    const { sentQuery } = stubFetchCapturing(rowsPayload(100));
    const ctx = createMockContext();

    const result = await makeService().queryWithVars(
      'SELECT ?work WHERE { ?work cdm:resource_legal_id_celex ?celex . } LIMIT 500',
      ctx,
    );

    expect(result.limitEnforced).toBe(true);
    // The caller's 500 is gone; the ceiling is what reaches CELLAR.
    expect(sentQuery()).toContain('LIMIT 100');
    expect(sentQuery()).not.toContain('LIMIT 500');
  });

  it('does not report limitEnforced when the caller LIMIT is exactly the ceiling', async () => {
    // The ambiguous case: 100 rows come back, but the caller's own LIMIT bound
    // them — nothing was truncated, so this must not read as capped.
    const { sentQuery } = stubFetchCapturing(rowsPayload(100));
    const ctx = createMockContext();

    const result = await makeService().queryWithVars(
      'SELECT ?work WHERE { ?work cdm:resource_legal_id_celex ?celex . } LIMIT 100',
      ctx,
    );

    expect(result.limitEnforced).toBe(false);
    expect(result.bindings).toHaveLength(100);
    expect(sentQuery()).toContain('LIMIT 100');
  });

  it('does not report limitEnforced when the caller LIMIT is under the ceiling', async () => {
    const { sentQuery } = stubFetchCapturing(rowsPayload(10));
    const ctx = createMockContext();

    const result = await makeService().queryWithVars(
      'SELECT ?work WHERE { ?work cdm:resource_legal_id_celex ?celex . } LIMIT 10',
      ctx,
    );

    expect(result.limitEnforced).toBe(false);
    // The caller's own LIMIT is left untouched.
    expect(sentQuery()).toContain('LIMIT 10');
  });

  it('reports limitEnforced even when the enforced ceiling is not filled', async () => {
    // Enforcement fired (a LIMIT was appended) but only 76 rows matched — the flag
    // tracks the rewrite, not the row count. Callers pair the two themselves.
    stubFetchCapturing(rowsPayload(76));
    const ctx = createMockContext();

    const result = await makeService().queryWithVars(
      'SELECT ?work WHERE { ?work cdm:work_date_document "2016-04-27"^^xsd:date . }',
      ctx,
    );

    expect(result.limitEnforced).toBe(true);
    expect(result.bindings).toHaveLength(76);
  });

  it('query() still returns bare bindings while execute() tracks enforcement', async () => {
    stubFetchCapturing(rowsPayload(3));
    const ctx = createMockContext();

    const bindings = await makeService().query('SELECT ?work WHERE { ?s ?p ?o }', ctx);
    expect(bindings).toHaveLength(3);
  });
});

// --- #72: trusted paged tools may fetch one private sentinel row without
// widening the raw-SPARQL ceiling exposed through queryWithVars. ---

describe('CellarSparqlService.queryWithContinuation (#72)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('permits exactly maxResults + 1 on the trusted internal path', async () => {
    const { sentQuery } = stubFetchCapturing(rowsPayload(101));
    const ctx = createMockContext();

    const bindings = await makeService().queryWithContinuation(
      'SELECT ?work WHERE { ?work cdm:resource_legal_id_celex ?celex . } LIMIT 101',
      ctx,
    );

    expect(bindings).toHaveLength(101);
    expect(sentQuery()).toContain('LIMIT 101');
  });

  it('does not let the trusted allowance exceed one sentinel row', async () => {
    const { sentQuery } = stubFetchCapturing(rowsPayload(101));
    const ctx = createMockContext();

    await makeService().queryWithContinuation(
      'SELECT ?work WHERE { ?work cdm:resource_legal_id_celex ?celex . } LIMIT 500',
      ctx,
    );

    expect(sentQuery()).toContain('LIMIT 101');
    expect(sentQuery()).not.toContain('LIMIT 500');
  });
});

// --- #63: the maxResults ceiling must bound the OUTER result the caller receives,
// regardless of subselect structure, and must never rewrite the caller's own inner
// LIMIT. Enforcement (raw path) targets the OUTERMOST (brace-depth 0) LIMIT.

describe('CellarSparqlService #63 outer-LIMIT enforcement', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('appends an outer LIMIT when the only LIMIT sits inside a subselect (raw path)', async () => {
    const { sentQuery } = stubFetchCapturing(rowsPayload(100));
    const ctx = createMockContext();

    const result = await makeService().queryWithVars(
      'SELECT ?work ?celex WHERE {\n  { SELECT ?work WHERE { ?work cdm:work_date_document ?d . } LIMIT 500 }\n  ?work cdm:resource_legal_id_celex ?celex .\n}',
      ctx,
    );

    // The caller's inner LIMIT 500 is preserved verbatim (not clamped to 100)...
    expect(sentQuery()).toContain('LIMIT 500');
    // ...and an outer LIMIT bounds the result the caller actually receives.
    expect(sentQuery().trimEnd().endsWith('LIMIT 100')).toBe(true);
    expect(result.limitEnforced).toBe(true);
  });

  it('rewrites the OUTERMOST LIMIT and leaves a subselect LIMIT untouched (raw path)', async () => {
    const { sentQuery } = stubFetchCapturing(rowsPayload(100));
    const ctx = createMockContext();

    await makeService().queryWithVars(
      'SELECT ?work WHERE {\n  { SELECT ?work WHERE { ?work cdm:work_date_document ?d . } LIMIT 500 }\n  ?work cdm:resource_legal_id_celex ?celex .\n} LIMIT 200',
      ctx,
    );

    // The inner subselect LIMIT is the caller's own paging — never rewritten.
    expect(sentQuery()).toContain('LIMIT 500');
    // The outer LIMIT 200 (above the ceiling) is the one clamped to 100.
    expect(sentQuery()).not.toContain('LIMIT 200');
    expect(sentQuery().trimEnd().endsWith('LIMIT 100')).toBe(true);
  });

  it('appends the outer LIMIT after a top-level ORDER BY so ordering is preserved (raw path)', async () => {
    const { sentQuery } = stubFetchCapturing(rowsPayload(100));
    const ctx = createMockContext();

    await makeService().queryWithVars(
      'SELECT ?work ?d WHERE {\n  { SELECT ?work WHERE { ?work cdm:work_date_document ?d2 . } LIMIT 500 }\n  ?work cdm:work_date_document ?d .\n} ORDER BY DESC(?d)',
      ctx,
    );

    const q = sentQuery();
    expect(q).toContain('LIMIT 500'); // inner subselect preserved
    expect(q.trimEnd().endsWith('LIMIT 100')).toBe(true); // cap appended
    // The cap lands AFTER the ORDER BY, so it's a top-N, not an arbitrary slice.
    expect(q.indexOf('LIMIT 100')).toBeGreaterThan(q.indexOf('ORDER BY'));
  });

  it('does not read a "#" inside a full IRI as a comment hiding the top-level LIMIT (raw path)', async () => {
    const { sentQuery } = stubFetchCapturing(rowsPayload(100));
    const ctx = createMockContext();

    // The "#" in the cdm IRI must not swallow the trailing "} LIMIT 500" as a line
    // comment; the outermost LIMIT is found and clamped in place, not missed (which
    // would wrongly append a second LIMIT and leave 500 standing).
    await makeService().queryWithVars(
      'SELECT ?s WHERE { ?s <http://publications.europa.eu/ontology/cdm#work_date_document> ?o } LIMIT 500',
      ctx,
    );

    expect(sentQuery()).not.toContain('LIMIT 500');
    expect(sentQuery()).toContain('LIMIT 100');
  });

  it('does not read a "}" inside a string literal as closing the WHERE block (raw path)', async () => {
    const { sentQuery } = stubFetchCapturing(rowsPayload(100));
    const ctx = createMockContext();

    // The "}" inside the literal must not drop brace depth early; the top-level
    // LIMIT 500 stays at depth 0 and is clamped in place.
    await makeService().queryWithVars('SELECT ?s WHERE { ?s rdfs:label "a } b" } LIMIT 500', ctx);

    expect(sentQuery()).not.toContain('LIMIT 500');
    expect(sentQuery()).toContain('LIMIT 100');
  });

  it('leaves a UNION-of-subselects untouched on the internal path (no outer LIMIT appended)', async () => {
    const { sentQuery } = stubFetchCapturing(rowsPayload(50));
    const ctx = createMockContext();

    // The symmetric relation traversal deliberately sums two per-arm subselect
    // LIMITs past the ceiling; the internal `query` path must not append an outer
    // LIMIT that would truncate the merged two-direction result.
    const unionQuery =
      'SELECT ?r ?dir WHERE {\n  { SELECT ?r ?dir WHERE { <urn:w> cdm:work_cites_work ?r . BIND("out" AS ?dir) } LIMIT 100 }\n  UNION\n  { SELECT ?r ?dir WHERE { ?r cdm:work_cites_work <urn:w> . BIND("in" AS ?dir) } LIMIT 100 }\n}';
    await makeService().query(unionQuery, ctx);

    // No outer LIMIT was appended — the query still ends at the WHERE block's brace.
    expect(sentQuery().trimEnd().endsWith('}')).toBe(true);
    // Both per-arm LIMITs survive intact.
    expect(sentQuery().match(/LIMIT 100/g)).toHaveLength(2);
  });
});

// --- #239: a VALUES block after the WHERE group (SPARQL's trailing ValuesClause) ---
//
// SPARQL writes the trailing block after the solution modifiers, LIMIT included, and
// joins it before them. The raw path cannot append its LIMIT after the block (a syntax
// error) and CELLAR applies a LIMIT placed before it to the WHERE result first, so the
// block's rows can be missing. Every other place the word VALUES can sit is sent as it
// always was.

describe('CellarSparqlService trailing VALUES block (#239)', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** The PREFIX block every query without its own `PREFIX cdm:` is sent behind. */
  const PREFIXES =
    'PREFIX cdm: <http://publications.europa.eu/ontology/cdm#>\nPREFIX skos: <http://www.w3.org/2004/02/skos/core#>\nPREFIX xsd: <http://www.w3.org/2001/XMLSchema#>\n';
  const W =
    'SELECT ?celex ?date WHERE { ?w cdm:resource_legal_id_celex ?celex . ?w cdm:work_date_document ?date }';
  const BLOCK = 'VALUES ?celex { "32016R0679"^^xsd:string "31995L0046"^^xsd:string }';
  const ROW_GROUP = '?w cdm:resource_legal_id_celex ?c';

  /** A fetch answering every request with no rows; `bodies` holds each body sent. */
  function stubSent(): { fetchMock: ReturnType<typeof vi.fn>; bodies: string[] } {
    const bodies: string[] = [];
    const fetchMock = vi.fn(async (_url: string, init: { body: string }) => {
      bodies.push(init.body);
      return { ok: true, status: 200, text: async () => JSON.stringify(rowsPayload(0)) };
    });
    vi.stubGlobal('fetch', fetchMock);
    return { fetchMock, bodies };
  }

  /*
   * The word VALUES, in any case, where it is no trailing block: inside a group or a
   * subselect (one behind a local name's escaped `#` included), or at brace depth 0
   * inside a literal, an IRI, a comment, a prefixed name, or a variable. Each is sent
   * as v0.21.2 sends it, the row cap appended.
   */
  const NO_TRAILING_BLOCK: [string, string][] = [
    ['no VALUES', W],
    [
      'a block inside the WHERE group',
      `SELECT ?celex ?date WHERE { ${BLOCK} ?w cdm:resource_legal_id_celex ?celex . ?w cdm:work_date_document ?date }`,
    ],
    [
      'a subselect’s own trailing block',
      `SELECT ?celex ?date WHERE { { SELECT ?celex WHERE { ?w cdm:resource_legal_id_celex ?celex } ${BLOCK} } ?w cdm:resource_legal_id_celex ?celex . ?w cdm:work_date_document ?date }`,
    ],
    [
      'a block nested in an OPTIONAL',
      `SELECT ?w ?t WHERE { ${ROW_GROUP} . OPTIONAL { VALUES ?t { <urn:a> } ?w cdm:work_has_resource-type ?t } }`,
    ],
    [
      'a double-quoted literal at depth 0',
      `SELECT ?w (STR("VALUES ?w {}") AS ?s) WHERE { ${ROW_GROUP} }`,
    ],
    [
      'a single-quoted literal at depth 0',
      `SELECT ?w (STR('values ?w {}') AS ?s) WHERE { ${ROW_GROUP} }`,
    ],
    [
      'a long double-quoted literal at depth 0',
      `SELECT ?w (STR("""\nVALUES ?w {}\n""") AS ?s) WHERE { ${ROW_GROUP} }`,
    ],
    [
      'a long single-quoted literal at depth 0',
      `SELECT ?w (STR('''\nValues ?w {}\n''') AS ?s) WHERE { ${ROW_GROUP} }`,
    ],
    [
      'a literal whose escaped quote precedes the word',
      `SELECT ?w (STR("a\\" VALUES ?w {}") AS ?s) WHERE { ${ROW_GROUP} }`,
    ],
    ['an IRI at depth 0', `SELECT ?w FROM <http://example.org/VALUES> WHERE { ${ROW_GROUP} }`],
    ['a comment after the group', `SELECT ?w WHERE { ${ROW_GROUP} }\n# VALUES ?w { <urn:a> }`],
    [
      'a prefixed name ending in values',
      `PREFIX ex: <http://example.org/>\nSELECT ?w WHERE { ${ROW_GROUP} } ORDER BY ex:values(?w)`,
    ],
    [
      'a prefix named values',
      `PREFIX values: <http://example.org/>\nSELECT ?w WHERE { ?w values:p ?c } ORDER BY values:rank(?w)`,
    ],
    [
      'local names holding values after a hyphen and a dot',
      `PREFIX ex: <http://example.org/>\nSELECT ?w WHERE { ${ROW_GROUP} } ORDER BY ex:a-values(?w) ex:a.values(?w)`,
    ],
    [
      'variables named values',
      'SELECT ?values $VALUES WHERE { ?values cdm:resource_legal_id_celex $VALUES } ORDER BY ?values $VALUES',
    ],
    [
      'a local name’s escaped # ahead of a block inside the group',
      'PREFIX ex: <http://example.org/>\nSELECT (ex:f\\#x(?w) AS ?s) WHERE {\nVALUES ?w { <urn:a> } ?w ex:p ?o }',
    ],
  ];

  it.each(NO_TRAILING_BLOCK)(
    'sends a query with %s as v0.21.2 did, the row cap appended',
    async (_label, query) => {
      const { bodies } = stubSent();

      const result = await makeService().queryWithVars(query, createMockContext());

      expect(bodies).toEqual([`${PREFIXES}${query}\nLIMIT 100`]);
      expect(result.limitEnforced).toBe(true);
    },
  );

  /*
   * A trailing block behind an outer LIMIT, or ahead of one (invalid, and CELLAR's to
   * reject), is sent as v0.21.2 sent it: unchanged, or with a LIMIT over the cap
   * lowered in place.
   */
  const OUTER_LIMIT_AND_BLOCK: [string, string, string, boolean][] = [
    ['LIMIT 100 before the block', `${W} LIMIT 100\n${BLOCK}`, `${W} LIMIT 100\n${BLOCK}`, false],
    ['LIMIT 500 before the block', `${W} LIMIT 500\n${BLOCK}`, `${W} LIMIT 100\n${BLOCK}`, true],
    [
      'ORDER BY, LIMIT, then OFFSET before the block',
      `${W} ORDER BY ?celex LIMIT 10 OFFSET 5\n${BLOCK}`,
      `${W} ORDER BY ?celex LIMIT 10 OFFSET 5\n${BLOCK}`,
      false,
    ],
    [
      'OFFSET then LIMIT before the block',
      `${W} OFFSET 5 LIMIT 10 ${BLOCK}`,
      `${W} OFFSET 5 LIMIT 10 ${BLOCK}`,
      false,
    ],
    ['LIMIT after the block', `${W}\n${BLOCK}\nLIMIT 100`, `${W}\n${BLOCK}\nLIMIT 100`, false],
  ];

  it.each(OUTER_LIMIT_AND_BLOCK)(
    'sends a query with %s as v0.21.2 did',
    async (_label, query, sent, enforced) => {
      const { bodies } = stubSent();

      const result = await makeService().queryWithVars(query, createMockContext());

      expect(bodies).toEqual([`${PREFIXES}${sent}`]);
      expect(result.limitEnforced).toBe(enforced);
    },
  );

  it.each(OUTER_LIMIT_AND_BLOCK)(
    'reports whether the outer LIMIT precedes the trailing block for %s',
    async (label, query) => {
      stubSent();

      const result = await makeService().queryWithVars(query, createMockContext());

      expect(result.limitPrecedesValues).toBe(label !== 'LIMIT after the block');
    },
  );

  it.each(NO_TRAILING_BLOCK)(
    'reports no LIMIT before a trailing block for %s',
    async (_label, query) => {
      stubSent();

      const result = await makeService().queryWithVars(query, createMockContext());

      expect(result.limitPrecedesValues).toBe(false);
    },
  );

  /*
   * Every form SPARQL 1.1's ValuesClause takes ([28] ValuesClause, [62]–[64] DataBlock:
   * one variable, a parenthesized variable list, the empty list), after every solution
   * modifier that can precede it, with no LIMIT at depth 0 — and braces, `#`, and the
   * word itself inside literals, IRIs, and comments ahead of it, and a local name's
   * escaped quote or `#`.
   */
  const REFUSED: [string, string][] = [
    ['the issue’s two-row block', `${W}\n${BLOCK}`],
    ['a one-row block', `${W}\nVALUES ?celex { "32016R0679"^^xsd:string }`],
    ['the keyword in lower case', `${W}\nvalues ?celex { "32016R0679"^^xsd:string }`],
    ['an empty block', `${W}\nVALUES ?celex {}`],
    [
      'a multi-variable block with UNDEF',
      `${W}\nVALUES (?celex ?date) { ("32016R0679"^^xsd:string UNDEF) ("31995L0046"^^xsd:string UNDEF) }`,
    ],
    ['an empty variable list', `${W}\nVALUES () { () }`],
    ['no whitespace around the keyword', `${W}VALUES?celex{"32016R0679"^^xsd:string}`],
    ['no whitespace before a variable list', `${W} Values(?celex){("32016R0679"^^xsd:string)}`],
    ['ORDER BY', `${W} ORDER BY ?celex\n${BLOCK}`],
    ['ORDER BY DESC()', `${W} ORDER BY DESC(?celex)\n${BLOCK}`],
    [
      'GROUP BY',
      `SELECT ?celex (SAMPLE(?date) AS ?d) WHERE { ?w cdm:resource_legal_id_celex ?celex . ?w cdm:work_date_document ?date } GROUP BY ?celex\n${BLOCK}`,
    ],
    [
      'GROUP BY and HAVING',
      `SELECT ?celex (COUNT(?date) AS ?n) WHERE { ?w cdm:resource_legal_id_celex ?celex . ?w cdm:work_date_document ?date } GROUP BY ?celex HAVING (COUNT(?date) > 0)\n${BLOCK}`,
    ],
    ['OFFSET 0', `${W} OFFSET 0\n${BLOCK}`],
    [
      'a LIMIT only inside a subselect',
      `SELECT ?celex WHERE { { SELECT ?celex WHERE { ?w cdm:resource_legal_id_celex ?celex } LIMIT 5 } }\n${BLOCK}`,
    ],
    ['a } inside a literal ahead of it', 'SELECT ?w WHERE { ?w cdm:p "}" } VALUES ?w { <urn:a> }'],
    [
      'a { inside a single-quoted literal ahead of it',
      "SELECT ?w WHERE { ?w cdm:p '{' } VALUES ?w { <urn:a> }",
    ],
    [
      'braces inside a long literal ahead of it',
      'SELECT ?w WHERE { ?w cdm:p """{\n{""" } VALUES ?w { <urn:a> }',
    ],
    [
      'a # inside an IRI ahead of it',
      'SELECT ?w WHERE { ?w <http://example.org/p#q> ?o } VALUES ?w { <urn:a> }',
    ],
    [
      'a # inside a literal ahead of it',
      'SELECT ?w WHERE { ?w cdm:p "a#b" } VALUES ?w { <urn:a> }',
    ],
    [
      'a { inside a comment ahead of it',
      'SELECT ?w WHERE { ?w cdm:p ?o # {\n} VALUES ?w { <urn:a> }',
    ],
    [
      'the word in a variable, a literal, and a comment ahead of it',
      'SELECT ?values WHERE { ?values cdm:p "VALUES" } # VALUES\nVALUES ?values { <urn:a> }',
    ],
    [
      'a local name’s escaped quote ahead of it',
      "PREFIX ex: <http://example.org/>\nSELECT ?w WHERE { ?w ex:a\\'b ?o }\nVALUES ?w { <urn:a> }",
    ],
    [
      'a local name’s escaped # ahead of it',
      'PREFIX ex: <http://example.org/>\nSELECT ?w WHERE { ?w ex:a\\#b ?o } VALUES ?w { <urn:a> }',
    ],
  ];

  it.each(REFUSED)(
    'refuses a trailing block with no outer LIMIT, sending nothing: %s',
    async (_label, query) => {
      const { fetchMock } = stubSent();

      const error = (await makeService()
        .queryWithVars(query, createMockContext())
        .catch((e: unknown) => e)) as { code?: number; message?: string; data?: unknown };

      expect(fetchMock).not.toHaveBeenCalled();
      expect(error).toMatchObject({ code: JsonRpcErrorCode.ValidationError });
      // Exactly these fields: the calling tool's contract supplies the recovery hint.
      expect(error.data).toEqual({ reason: 'trailing_values_without_limit', retryable: false });
      expect(error.message).toContain('was not sent');
    },
  );

  it.each([
    ['query', (svc: CellarSparqlService, q: string, ctx: Context) => svc.query(q, ctx)],
    [
      'queryWithContinuation',
      (svc: CellarSparqlService, q: string, ctx: Context) => svc.queryWithContinuation(q, ctx),
    ],
  ] as const)(
    'leaves a trailing block with no LIMIT untouched on the internal %s path',
    async (_name, send) => {
      const { bodies } = stubSent();

      await send(makeService(), `${W}\n${BLOCK}`, createMockContext());

      expect(bodies).toEqual([`${PREFIXES}${W}\n${BLOCK}`]);
    },
  );
});

/**
 * The raw path scans the caller's whole query for its outer LIMIT and a trailing
 * VALUES keyword before anything bounds the query's size. Each shape below drives
 * one branch of the scan over a run it must not rescan: a literal, an IRI, or a
 * comment that never closes, braces, the keyword or a name holding its letters
 * repeated, a LIMIT with no number, and the two line-break shapes.
 *
 * The input doubles from 5,000 to 320,000 characters. At each size its thread CPU
 * per call must stay under an absolute bound before the next size runs, so a
 * quadratic fails within seconds instead of stalling on the largest input. The
 * 5,000-character baseline is timed again beside each size, one round of each
 * after the other, and both are timed over a batch of about 320,000 characters of
 * calls, since one 5,000-character scan takes microseconds. Each size keeps the
 * least of five rounds; the full span, 64 times the input, must grow under 256
 * times, read as the least ratio across its rounds' adjacent pairs.
 */
describe('enforceLimitInQuery scans a caller-sized query in linear time (#239)', () => {
  const BASE = 5_000;
  const LARGEST = 320_000;
  /** CPU per character no linear scan approaches: 0.25 µs, against about 0.01 measured. */
  const MS_PER_CHARACTER = 0.000_25;
  const GROUP = 'SELECT ?w WHERE { ?w ?p ?o } ';

  /** One raw-path rewrite of `query`; the trailing-block refusal is one of its outcomes. */
  function rewrite(query: string): void {
    try {
      enforceLimitInQuery(query, 100, true);
    } catch (error) {
      const reason = (error as { data?: { reason?: string } }).data?.reason;
      if (reason !== 'trailing_values_without_limit') throw error;
    }
  }

  /** Thread CPU per call of `rewrite(query)` over a batch of about 320,000 characters, in ms. */
  function cpuPerCall(query: string): number {
    const calls = Math.max(1, Math.round((64 * BASE) / query.length));
    const start = process.threadCpuUsage();
    for (let call = 0; call < calls; call++) rewrite(query);
    const { user, system } = process.threadCpuUsage(start);
    return (user + system) / 1000 / calls;
  }

  const SHAPES: [string, (n: number) => string][] = [
    ['an unclosed literal', (n) => `SELECT ?w WHERE { ?w ?p "${'a'.repeat(n)}`],
    [
      'an unclosed long literal of quote pairs',
      (n) => `SELECT ?w WHERE { ?w ?p """${'""a'.repeat(n / 3)}`,
    ],
    ['an unclosed literal of escapes', (n) => `SELECT ?w WHERE { ?w ?p '${"\\'".repeat(n / 2)}`],
    ['an unclosed IRI', (n) => `SELECT ?w WHERE { ?w ?p <${'a'.repeat(n)}`],
    ['repeated IRI openers', (n) => '<a'.repeat(n / 2)],
    ['a long comment line', (n) => `#${'x'.repeat(n)}\n${GROUP}`],
    [
      'nested braces before a trailing block',
      (n) => `SELECT ?w WHERE ${'{'.repeat(n / 2)}${'}'.repeat(n / 2)} VALUES ?w {}`,
    ],
    ['repeated VALUES keywords with no block', (n) => GROUP + 'VALUES '.repeat(n / 7)],
    [
      'repeated names holding the keyword',
      (n) => GROUP + '?values ex:values values:p '.repeat(n / 27),
    ],
    ['repeated LIMIT keywords with no number', (n) => GROUP + 'LIMIT '.repeat(n / 6)],
    ['a LIMIT keyword then a whitespace run', (n) => `${GROUP}LIMIT${' '.repeat(n)}x`],
    ['one long line ending in a break', (n) => `${'§1 x'.repeat(n / 4)}\ny`],
    ['line breaks throughout', (n) => '  \r\n'.repeat(n / 4)],
    ['a run of escapes outside any literal', (n) => GROUP + '\\'.repeat(n)],
  ];

  it.each(SHAPES)(
    '%s',
    (_label, build) => {
      const base = build(BASE);
      for (let n = 2 * BASE; n <= LARGEST; n *= 2) {
        const query = build(n);
        let tBase = Number.POSITIVE_INFINITY;
        let tSize = Number.POSITIVE_INFINITY;
        let leastGrowth = Number.POSITIVE_INFINITY;
        for (let round = 0; round < 5; round++) {
          const roundBase = cpuPerCall(base);
          const roundSize = cpuPerCall(query);
          tBase = Math.min(tBase, roundBase);
          tSize = Math.min(tSize, roundSize);
          leastGrowth = Math.min(leastGrowth, roundSize / roundBase);
        }
        const timings = `${tSize.toFixed(4)} ms per call at ${n} characters, ${tBase.toFixed(4)} ms at ${BASE}`;
        expect(tSize, timings).toBeLessThan(n * MS_PER_CHARACTER);
        if (n === LARGEST) {
          expect(Math.min(leastGrowth, tSize / tBase), timings).toBeLessThan(256);
        }
      }
    },
    0,
  );
});

// --- #26: typed sparql_error / sparql_timeout throws; the calling tool's contract
// recovery reaches the wire (#145) ---

describe('CellarSparqlService typed failures (#26)', () => {
  afterEach(() => vi.unstubAllGlobals());

  function stubFetchRaw(opts: { ok: boolean; status: number; body: string }): void {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (new URL(url).hostname !== 'cellar.test') throw new Error(`unmocked fetch: ${url}`);
        return { ok: opts.ok, status: opts.status, text: async () => opts.body };
      }),
    );
  }

  /*
   * A query that runs out of time is reported retryable (#177): whether it finishes
   * turns on CELLAR's response time, so a later call can. The service still sends it
   * once: re-running it inside the call would spend the same budget again (#78).
   */
  it('fails fast on a client-side timeout: one attempt, typed reason, no hint of its own (#78, #145)', async () => {
    const fetchMock = vi.fn(async () => {
      throw new DOMException('The operation timed out.', 'TimeoutError');
    });
    vi.stubGlobal('fetch', fetchMock);
    const ctx = createMockContext();

    // A 1,000 ms per-query timeout under the 5,000 ms budget: the timeout, not the budget, ends it.
    const error = (await makeService()
      .query('SELECT ?work WHERE { ?s ?p ?o }', ctx, 1_000)
      .catch((e: unknown) => e)) as { data?: Record<string, unknown> };

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: 'CELLAR SPARQL request exceeded the 1000 ms client timeout',
      data: { reason: 'sparql_timeout', retryable: true },
    });
    // The calling tool's sparql_timeout recovery fills the hint on the wire.
    expect(error?.data).not.toHaveProperty('recovery');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fails fast when the client timeout fires while the body is still arriving (#78)', async () => {
    // Headers arrive, then the body stalls until the request signal aborts — as a
    // real fetch rejects response.text() with the signal's TimeoutError.
    const fetchMock = vi.fn(async (_url: string, init: { signal: AbortSignal }) => ({
      ok: true,
      status: 200,
      text: () =>
        new Promise<string>((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason));
        }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      makeService().query('SELECT ?work WHERE { ?s ?p ?o }', createMockContext(), 30),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'sparql_timeout', retryable: true },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('marks a Virtuoso-side timeout non-retryable as sparql_timeout (#78)', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () =>
        'Virtuoso 42000 Error SP031: SPARQL compiler: Estimated query execution time exceeds the limit',
    }));
    vi.stubGlobal('fetch', fetchMock);
    const ctx = createMockContext();

    await expect(makeService().query('SELECT ?work WHERE { ?s ?p ?o }', ctx)).rejects.toMatchObject(
      {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'sparql_timeout', retryable: false },
      },
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fails an HTTP 400 malformed-query error as sparql_error', async () => {
    stubFetchRaw({
      ok: false,
      status: 400,
      body: "Virtuoso 37000 Error SP030: SPARQL compiler, line 5: syntax error at 'WHERE'",
    });
    const ctx = createMockContext();

    await expect(makeService().query('SELECT WHERE { ?s ?p ?o }', ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'sparql_error', retryable: false },
    });
  });

  it('fails a Virtuoso HTTP-200 error body as sparql_error', async () => {
    // Virtuoso can return HTTP 200 for an error — the body carries it.
    stubFetchRaw({
      ok: true,
      status: 200,
      body: "Virtuoso 37000 Error SP030: SPARQL compiler, line 5: syntax error at 'WHERE' before '{'",
    });
    const ctx = createMockContext();

    await expect(makeService().query('SELECT WHERE { ?s ?p ?o }', ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'sparql_error', retryable: false },
    });
  });

  it('fails an HTTP-200 plain-text VECSL error body as sparql_error (#216)', async () => {
    stubFetchRaw({ ok: true, status: 200, body: VECSL_BODY });

    await expect(
      makeService().query('SELECT ?w WHERE { ?w ?p ?o }', createMockContext()),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: `CELLAR SPARQL error: ${VECSL_BODY.slice(0, 300)}`,
      data: { reason: 'sparql_error', retryable: false },
    });
  });

  it('classifies an HTTP-200 37000 SP031 compiler error as sparql_error, not sparql_timeout', async () => {
    stubFetchRaw({ ok: true, status: 200, body: SP031_COMPILER_BODY });

    await expect(
      makeService().query('SELECT ?w WHERE { ?w foo:bar ?o }', createMockContext()),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: `CELLAR SPARQL error: ${SP031_COMPILER_BODY.slice(0, 300)}`,
      data: { reason: 'sparql_error', retryable: false },
    });
  });

  it('reads an HTTP-200 results body quoting Virtuoso VECSL Error as rows (#216)', async () => {
    stubFetchRaw({
      ok: true,
      status: 200,
      body: JSON.stringify({
        head: { vars: ['note'] },
        results: { bindings: [{ note: { type: 'literal', value: VECSL_BODY } }] },
      }),
    });

    const rows = await makeService().query(
      'SELECT ?note WHERE { ?s ?p ?note }',
      createMockContext(),
    );

    expect(rows).toEqual([{ note: { type: 'literal', value: VECSL_BODY } }]);
  });

  it('reads an HTTP-200 results body whose literal quotes a Virtuoso error as rows', async () => {
    // A real result can quote error text — a title, a comment, a raw query's own
    // literal — and the parsed results are the answer, not a failure.
    const literal = 'CELLAR answered: Virtuoso 37000 Error SP030: syntax error at "WHERE"';
    stubFetchRaw({
      ok: true,
      status: 200,
      body: JSON.stringify({
        head: { vars: ['note'] },
        results: { bindings: [{ note: { type: 'literal', value: literal } }] },
      }),
    });

    const rows = await makeService().query(
      'SELECT ?note WHERE { ?s ?p ?note }',
      createMockContext(),
    );

    expect(rows).toEqual([{ note: { type: 'literal', value: literal } }]);
  });

  it('reads an HTTP-200 results body quoting a Virtuoso timeout as rows, on the raw path too', async () => {
    const literal = 'Virtuoso 42000 Error SP031: query execution timed out';
    stubFetchRaw({
      ok: true,
      status: 200,
      body: JSON.stringify({
        head: { vars: ['note'] },
        results: { bindings: [{ note: { type: 'literal', value: literal } }] },
      }),
    });

    const { variables, bindings } = await makeService().queryWithVars(
      'SELECT ?note WHERE { ?s ?p ?note } LIMIT 1',
      createMockContext(),
    );

    expect(variables).toEqual(['note']);
    expect(bindings).toEqual([{ note: { type: 'literal', value: literal } }]);
  });

  describe('generated search phrases (#247)', () => {
    const tooLong = 'Virtuoso 22023 Error XP371: Free text expression too long';
    const noiseHeader =
      'Virtuoso 37000 Error XM028: Free-text expression, line 1: phrase consists of noise words exclusively';
    const noise = `${noiseHeader}\nin the following expression:\n[ __enc "UTF-8" ] `;

    beforeEach(() => {
      initCellarSparqlService({} as AppConfig, {} as StorageService, TEST_SERVER_CONFIG);
    });

    it.each([
      [{ keyword: 'Tribunal' }, tooLong, 'Shorten keyword.'],
      [{ author_institution: 'Tribunal' }, tooLong, 'Shorten author_institution.'],
      [
        { keyword: 'Tribunal', author_institution: 'Court' },
        tooLong,
        'Shorten keyword or author_institution.',
      ],
      [
        { keyword: 'Tribunal', author_institution: 'Court' },
        noiseHeader,
        'Use searchable words in keyword or author_institution.',
      ],
      [
        { keyword: 'query execution timed out' },
        `${noise}'query execution timed out'`,
        'Use searchable words in keyword.',
      ],
      [
        { keyword: '²!', author_institution: 'Court' },
        `${noise}'²'`,
        'Use searchable words in keyword.',
      ],
      [
        { keyword: 'Court', author_institution: '²' },
        `${noise}'²'`,
        'Use searchable words in author_institution.',
      ],
      [
        { keyword: '²', author_institution: '²' },
        `${noise}'²'`,
        'Use searchable words in keyword or author_institution.',
      ],
      [
        { keyword: 'Møller', author_institution: 'Møller' },
        `${noise}'Møller'`,
        'Use searchable words in author_institution.',
      ],
    ] as const)('attributes %j using the emitted expressions', async (input, body, hint) => {
      stubFetchRaw({
        ok: false,
        status: 500,
        body: `${body}\n\nSPARQL query:\nSELECT ?s WHERE { ?s ?p "query execution timed out" }`,
      });
      // Exercise combined phrase diagnostics on the inline page, when the author list cannot fit.
      const combined = 'keyword' in input && 'author_institution' in input;
      if (combined) {
        const bindings = Array.from({ length: 180 }, (_, i) => ({
          agent: {
            type: 'uri',
            value: `http://publications.europa.eu/resource/cellar/creator-${i}`,
          },
        }));
        vi.mocked(fetch).mockResolvedValueOnce(
          Response.json({ head: { vars: ['agent'] }, results: { bindings } }),
        );
      }
      const result = await runToolContract(eurlex_search_documents, input);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'invalid_search_phrase', retryable: false, recovery: { hint } },
        },
      });
      expect(result.content).toMatchObject([
        { text: expect.stringContaining(`Recovery: ${hint}`) },
      ]);
      expect(fetch).toHaveBeenCalledTimes(combined ? 2 : 1);
    });

    it('attributes a refusal at the creator lookup only to the author, even beside a title keyword', async () => {
      stubFetchRaw({ ok: false, status: 500, body: tooLong });
      const result = await runToolContract(eurlex_search_documents, {
        keyword: 'Tribunal',
        author_institution: 'Court',
      });
      expect(result.structuredContent).toMatchObject({
        error: {
          data: {
            reason: 'invalid_search_phrase',
            recovery: { hint: 'Shorten author_institution.' },
          },
        },
      });
      expect(result.content).toMatchObject([
        { text: expect.stringContaining('Shorten author_institution.') },
      ]);
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it.each([200, 400, 500])('reports a cases keyword on HTTP %i', async (status) => {
      stubFetchRaw({ ok: status === 200, status, body: `${noise}'²'` });
      const result = await runToolContract(eurlex_get_cases, { keyword: '²' });
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_search_phrase', retryable: false } },
      });
      expect(result.content).toMatchObject([
        { text: expect.stringContaining('Use searchable words in keyword.') },
      ]);
    });

    it('keeps a raw title predicate and a compiler error quoting a refusal as sparql_error', async () => {
      stubFetchRaw({ ok: false, status: 500, body: tooLong });
      const raw = await runToolContract(eurlex_query_sparql, {
        sparql_query: `SELECT ?kwTitle WHERE { ?s ?p ?kwTitle . ?kwTitle bif:contains "'x'" . }`,
      });
      expect(raw.structuredContent).toMatchObject({ error: { data: { reason: 'sparql_error' } } });
      stubFetchRaw({ ok: false, status: 500, body: `${SQ156_BODY}\n${tooLong}` });
      const result = await runToolContract(eurlex_search_documents, { keyword: 'Tribunal' });
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'sparql_error' } },
      });
    });

    it.each([
      'Virtuoso 37000 Error XM028: different diagnostic',
      'Virtuoso 22023 Error XP371: different diagnostic',
    ])('keeps a different diagnostic as sparql_error: %s', async (body) => {
      stubFetchRaw({ ok: false, status: 500, body });
      const result = await runToolContract(eurlex_search_documents, { keyword: 'Tribunal' });
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'sparql_error' } },
      });
    });

    it('does not mistake predicate text in a string for an author filter', async () => {
      stubFetchRaw({ ok: false, status: 500, body: tooLong });
      const query = `SELECT ?s WHERE { ?kwTitle bif:contains "'Court'" . ?s ?p "?agentLabel bif:contains" }`;
      await expect(
        makeService().queryWithContinuation(query, createMockContext()),
      ).rejects.toMatchObject({
        data: { recovery: { hint: 'Shorten keyword.' } },
      });
    });

    it('does not assign a generated CELEX prefix to an absent keyword', async () => {
      stubFetchRaw({ ok: false, status: 500, body: tooLong });
      const result = await runToolContract(eurlex_get_cases, { case_number: 'C-131/12' });
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'sparql_error' } },
      });
    });
  });

  describe('echoes on the wire (#251)', () => {
    it('preserves whole pairs in a notice and an error', async () => {
      initCellarSparqlService({} as AppConfig, {} as StorageService, TEST_SERVER_CONFIG);
      stubFetchJson({ head: { vars: [] }, results: { bindings: [] } });
      const value = `a${'😀'.repeat(60)}`;
      const echo = `a${'😀'.repeat(49)}…`;
      const page = await runToolContract(eurlex_search_documents, { keyword: value });
      expect(page.structuredContent).toMatchObject({ notice: expect.stringContaining(echo) });
      const lookup = await runToolContract(eurlex_lookup_celex, { identifier: value });
      expect(lookup.structuredContent).toMatchObject({
        error: { message: expect.stringContaining(echo) },
      });
      for (const result of [page, lookup]) {
        expect(result.content).toContainEqual(
          expect.objectContaining({ text: expect.stringContaining(echo) }),
        );
      }
    });
  });

  describe('through eurlex_query_sparql on the wire', () => {
    beforeEach(() => {
      initCellarSparqlService({} as AppConfig, {} as StorageService, TEST_SERVER_CONFIG);
    });

    /** The `error` envelope of one eurlex_query_sparql call. */
    async function wireError(): Promise<{
      code?: number;
      data?: { reason?: string; recovery?: { hint?: string } };
    }> {
      const result = await runToolContract(eurlex_query_sparql, {
        sparql_query: 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 1',
      });
      expect(result.isError).toBe(true);
      return (result.structuredContent as { error: Record<string, never> }).error;
    }

    it.each([298, 299])(
      'clips SPARQL diagnostics before a split pair at %i (#251)',
      async (start) => {
        const prefix = 'Virtuoso 37000 Error SP030: '.padEnd(start, 'x');
        stubFetchRaw({ ok: false, status: 400, body: `${prefix}😀z` });
        const result = await runToolContract(eurlex_query_sparql, {
          sparql_query: 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 1',
        });
        const message = `CELLAR SPARQL error: ${prefix}${start === 298 ? '😀' : ''}`;
        expect(result.structuredContent).toMatchObject({ error: { message } });
        expect(result.content).toMatchObject([{ text: expect.stringContaining(`${message}\n`) }]);
      },
    );

    it.each([
      ['an HTTP 400 syntax error', 400, "Virtuoso 37000 Error SP030: syntax error at '}'"],
      ['an HTTP 500 compile error', 500, SQ156_BODY],
      ['an HTTP 500 VECSL compiler error (#216)', 500, VECSL_BODY],
      ['an HTTP 500 37000 SP031 compiler error', 500, SP031_COMPILER_BODY],
    ])('carries the tool’s sparql_error recovery for %s', async (_label, status, body) => {
      stubFetchRaw({ ok: false, status, body });

      const result = await runToolContract(eurlex_query_sparql, {
        sparql_query: 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 1',
      });
      expect(result.isError).toBe(true);
      const error = (result.structuredContent as { error: Record<string, never> }).error;

      const hint =
        'Fix the SPARQL query syntax, ensure predicates use the cdm: prefix, and verify variable names.';
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'sparql_error',
          retryable: false,
          recovery: { hint },
        },
      });
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain(`Recovery: ${hint}`);
      expect(text.trimEnd().endsWith('(reason sparql_error · not retryable)')).toBe(true);
    });

    it('carries the sort-window recovery, not the syntax one, for an HTTP 500 SR353', async () => {
      stubFetchRaw({ ok: false, status: 500, body: SR353_BODY });

      const error = await wireError();

      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'sparql_error' },
      });
      expect(error.data?.recovery?.hint).toContain('lower OFFSET so OFFSET + LIMIT stays within');
      expect(error.data?.recovery?.hint).not.toContain('syntax');
    });

    /*
     * The service's 5,000 ms timeout is below the most timeout_hint accepts, so the tool
     * adds a higher timeout_hint to its contract recovery (#177).
     */
    const TIMEOUT_RECOVERY = `${eurlex_query_sparql.errors?.find((e) => e.reason === 'sparql_timeout')?.recovery} Raising timeout_hint above the 5000 ms in effect, up to 55000, gives a query that ran past its timeout longer.`;

    it('carries the tool’s sparql_timeout recovery for a Virtuoso timeout, not retryable', async () => {
      stubFetchRaw({ ok: true, status: 200, body: TIMEOUT_BODY });

      const error = await wireError();

      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'sparql_timeout', retryable: false, recovery: { hint: TIMEOUT_RECOVERY } },
      });
    });

    it('reports a query that ran out of time as retryable, in both channels (#177)', async () => {
      const fetchMock = vi.fn(async () => {
        throw new DOMException('The operation timed out.', 'TimeoutError');
      });
      vi.stubGlobal('fetch', fetchMock);

      const result = await runToolContract(eurlex_query_sparql, {
        sparql_query: 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 1',
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const { data } = (result.structuredContent as { error: { data: Record<string, unknown> } })
        .error;
      expect(data).toMatchObject({
        reason: 'sparql_timeout',
        retryable: true,
        recovery: { hint: TIMEOUT_RECOVERY },
      });
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain(`Recovery: ${TIMEOUT_RECOVERY}`);
      expect(text.trimEnd().endsWith('(reason sparql_timeout · retryable)')).toBe(true);
    });
  });
});

// --- #145: a non-200/400 body is read and classified by its Virtuoso SQLSTATE ---
//
// CELLAR answers deterministic compile (SQ156, SQLSTATE 37000) and sort-window
// (SR353, 22023) errors with HTTP 500. Those fail on the first attempt with the
// Virtuoso text; a gateway page, an empty body, or another SQLSTATE stays a
// retryable outage.

describe('CellarSparqlService non-200 bodies (#145)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** A fetch answering every attempt with `status` and `body`, routed to the CELLAR host only. */
  function stubStatus(status: number, body: string): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn(async (url: string) => {
      if (new URL(url).hostname !== 'cellar.test') throw new Error(`unmocked fetch: ${url}`);
      return { ok: status >= 200 && status < 300, status, text: async () => body };
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  /**
   * The rejection of one query, with the retry backoff fast-forwarded. The
   * default budget fits the whole ladder (four attempts, about 10.5 s of backoff).
   */
  async function rejectionOfQuery(sparqlQueryTimeoutMs = 60_000): Promise<{
    code?: number;
    message: string;
    data?: Record<string, unknown>;
  }> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = makeService({ sparqlQueryTimeoutMs })
      .query('SELECT ?work WHERE { ?s ?p ?o } LIMIT 1', createMockContext())
      .then(
        () => {
          throw new Error('Expected the query to reject');
        },
        (error: unknown) =>
          error as { code?: number; message: string; data?: Record<string, unknown> },
      );
    await vi.runAllTimersAsync();
    return pending;
  }

  it.each([
    ['an HTML gateway page on 502', 502, GATEWAY_PAGE],
    ['an empty body on 503', 503, ''],
    [
      'a Virtuoso body of another SQLSTATE on 500',
      500,
      'Virtuoso 40001 Error SR172: Transaction deadlocked',
    ],
    [
      'a Virtuoso S1T00 timeout SQLSTATE on 500 (#216)',
      500,
      'Virtuoso S1T00 Error SR171: Transaction timed out',
    ],
    [
      'a Virtuoso HYT00 timeout SQLSTATE on 500 (#216)',
      500,
      'Virtuoso HYT00 Error SR171: Transaction timed out',
    ],
    [
      'a Virtuoso HYT01 timeout SQLSTATE on 500 (#216)',
      500,
      'Virtuoso HYT01 Error CL066: Connection timed out',
    ],
    [
      'a Virtuoso 08S01 connection SQLSTATE on 500 (#216)',
      500,
      'Virtuoso 08S01 Error CL065: Lost connection to server',
    ],
    [
      'a Virtuoso HTCLI HTTP client SQLSTATE on 500 (#216)',
      500,
      'Virtuoso HTCLI Error HC001: Connection refused',
    ],
    [
      'a Virtuoso HY000 general error SQLSTATE on 500 (#216)',
      500,
      'Virtuoso HY000 Error SR325: Transaction aborted',
    ],
  ])('retries %s as a transient outage carrying the status', async (_label, status, body) => {
    const fetchMock = stubStatus(status, body);

    const error = await rejectionOfQuery();

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.message).toContain(`CELLAR SPARQL HTTP ${status}`);
    expect(error.data?.reason).toBe('sparql_unavailable');
  });

  /*
   * CELLAR's load balancer answers a refused request with this page (captured
   * 2026-11-17), and a re-send of the same request is refused the same way (#206).
   * A request over the size limit never reaches it; one within the limit is sent once.
   */
  it('sends a request CELLAR answers with HTTP 403 once, reporting the outage with its status', async () => {
    const fetchMock = stubStatus(
      403,
      '<html>\r\n<head><title>403 Forbidden</title></head>\r\n<body>\r\n<center><h1>403 Forbidden</h1></center>\r\n</body>\r\n</html>\r\n',
    );

    const error = await rejectionOfQuery();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.message).toBe('CELLAR SPARQL HTTP 403');
    // No retryAttempts and no explicit retryable flag: contract supplies recovery/retryable.
    expect(error.data).toEqual({ reason: 'sparql_unavailable', status: 403 });
  });

  it('ends the retry ladder at a 403 that answers a retried outage', async () => {
    const statuses = [502, 403];
    const fetchMock = vi.fn(async () => {
      const status = statuses.shift() ?? 200;
      return { ok: false, status, text: async () => (status === 502 ? GATEWAY_PAGE : '') };
    });
    vi.stubGlobal('fetch', fetchMock);

    const error = await rejectionOfQuery();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(error.message).toBe('CELLAR SPARQL HTTP 403');
    expect(error.data).toEqual({ reason: 'sparql_unavailable', status: 403 });
  });

  it('fails an HTTP 501 on the first attempt as non-retryable ServiceUnavailable', async () => {
    const fetchMock = stubStatus(501, 'Not Implemented');

    const error = await rejectionOfQuery();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.message).toBe('CELLAR SPARQL HTTP 501');
    expect(error.data).toEqual({ reason: 'sparql_unavailable', status: 501, retryable: false });
  });

  it('reports a request that fails before any response as an outage, after the retry ladder', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    vi.stubGlobal('fetch', fetchMock);

    const error = await rejectionOfQuery();

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.message).toBe(
      'CELLAR SPARQL request failed before a complete response arrived (failed after 4 attempts)',
    );
  });

  it('stops retrying an outage once the next backoff would outlast the budget, reporting the outage', async () => {
    const fetchMock = stubStatus(502, GATEWAY_PAGE);

    // A 2 s budget fits the first backoff (at most 1.875 s) but not the second (at least 2.25 s).
    const error = await rejectionOfQuery(2_000);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.message).toContain('CELLAR SPARQL HTTP 502');
  });

  it.each([
    ['SQ156 compile error', SQ156_BODY, 'SQ156'],
    ['SR353 sort-window error', SR353_BODY, 'SR353'],
    ['VECSL compiler error (#216)', VECSL_BODY, 'VECSL'],
    ['VECUP compiler error (#216)', VECUP_BODY, 'VECUP'],
    ['37000 SP031 compiler error (not timeout)', SP031_COMPILER_BODY, 'SP031'],
  ])('fails a 500 %s on the first attempt as sparql_error', async (_label, body, code) => {
    const fetchMock = stubStatus(500, body);

    const error = await rejectionOfQuery();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data).toMatchObject({ reason: 'sparql_error', retryable: false });
    expect(error.message).toContain(code);
    // The Virtuoso text is cut at 300 characters, so the echoed query stays short.
    expect(error.message).toBe(`CELLAR SPARQL error: ${body.slice(0, 300)}`);
  });

  it.each([
    ['42000 SP031 timeout body', TIMEOUT_BODY],
    [
      '37000 SP031 estimated-time refusal',
      'Virtuoso 37000 Error SP031: SPARQL compiler: Estimated query execution time exceeds the limit',
    ],
  ])('fails a 500 %s on the first attempt as sparql_timeout', async (_label, body) => {
    const fetchMock = stubStatus(500, body);

    const error = await rejectionOfQuery();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({ reason: 'sparql_timeout', retryable: false });
  });

  it.each([
    [500, SR353_BODY],
    [200, SR353_BODY],
  ])('gives an HTTP %i SR353 sort-window error its own recovery hint', async (status, body) => {
    stubStatus(status, body);

    const error = await rejectionOfQuery();

    expect(error.data).toMatchObject({
      reason: 'sparql_error',
      recovery: {
        hint: 'CELLAR sorts at most 10,000 rows: lower OFFSET so OFFSET + LIMIT stays within 10,000, or narrow the query with a FILTER so fewer rows match.',
      },
    });
  });

  it('leaves the recovery hint to the calling tool on every other typed throw', async () => {
    for (const [status, body] of [
      [400, "Virtuoso 37000 Error SP030: SPARQL compiler, line 2: syntax error at '}'"],
      [200, "Virtuoso 37000 Error SP030: SPARQL compiler, line 2: syntax error at '}'"],
      [200, TIMEOUT_BODY],
      [500, SQ156_BODY],
      [500, VECSL_BODY],
      [500, SP031_COMPILER_BODY],
      [500, TIMEOUT_BODY],
    ] as const) {
      stubStatus(status, body);
      const error = await rejectionOfQuery();
      expect(error.data?.reason).toMatch(/^sparql_(error|timeout)$/);
      expect(error.data).not.toHaveProperty('recovery');
    }
  });
});

// --- #122: a caller's cancellation reaches the request in flight ---

describe('CellarSparqlService caller cancellation (#122)', () => {
  afterEach(() => vi.unstubAllGlobals());

  /** A fetch that answers after `ms` unless the request's signal aborts first, as a real fetch does. */
  function stubSlowFetch(ms: number): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn(
      (_url: string, init: { signal: AbortSignal }) =>
        new Promise((resolve, reject) => {
          if (init.signal.aborted) {
            reject(init.signal.reason);
            return;
          }
          const timer = setTimeout(
            () =>
              resolve({ ok: true, status: 200, text: async () => JSON.stringify(rowsPayload(1)) }),
            ms,
          );
          init.signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(init.signal.reason);
          });
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('rejects a request the caller cancels mid-flight instead of returning its rows', async () => {
    const fetchMock = stubSlowFetch(200);
    const controller = new AbortController();
    const ctx = createMockContext({ signal: controller.signal });

    const pending = makeService().query('SELECT ?work WHERE { ?s ?p ?o } LIMIT 1', ctx);
    setTimeout(() => controller.abort(), 20);

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('hands fetch an already-aborted signal for a caller that has already cancelled, and rejects', async () => {
    const fetchMock = stubSlowFetch(200);
    const controller = new AbortController();
    controller.abort();

    await expect(
      makeService().query(
        'SELECT ?work WHERE { ?s ?p ?o } LIMIT 1',
        createMockContext({ signal: controller.signal }),
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    // One attempt, no retry; a real fetch given an aborted signal rejects without sending.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]?.[1] as { signal: AbortSignal };
    expect(init.signal.aborted).toBe(true);
  });

  it('propagates a caller signal aborted with a TimeoutError as itself, not as sparql_timeout', async () => {
    stubSlowFetch(4_000);
    // The caller's own deadline, well inside the service's 5 s client timeout.
    const ctx = createMockContext({ signal: AbortSignal.timeout(10) });

    const rejection = await makeService()
      .query('SELECT ?work WHERE { ?s ?p ?o } LIMIT 1', ctx)
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(rejection).toMatchObject({ name: 'TimeoutError' });
    expect(rejection).not.toHaveProperty('code', JsonRpcErrorCode.ServiceUnavailable);
    expect((rejection as { data?: { reason?: string } }).data?.reason).not.toBe('sparql_timeout');
  });

  it('still reports its own client timeout as sparql_timeout, not as a cancellation', async () => {
    const fetchMock = stubSlowFetch(5_000);
    const ctx = createMockContext();

    await expect(
      makeService().query('SELECT ?work WHERE { ?s ?p ?o } LIMIT 1', ctx, 30),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'sparql_timeout', retryable: true },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

// --- One SPARQL budget per call: chained queries share sparqlQueryTimeoutMs ---

describe('CellarSparqlService per-call deadline', () => {
  const QUERY = 'SELECT ?work WHERE { ?s ?p ?o } LIMIT 1';
  const START = new Date('2026-10-24T12:00:00Z').getTime();
  const BUDGET_SPENT = {
    code: JsonRpcErrorCode.ServiceUnavailable,
    message: 'CELLAR SPARQL queries for this request ran past the time budget they share',
    data: { reason: 'sparql_timeout', retryable: true },
  };

  // Only the clock is faked, so moving it ages the call's first query; the budget is 5,000 ms.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(START);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** Move the clock `ms` past the first query's start. */
  const elapse = (ms: number) => vi.setSystemTime(START + ms);

  it('fails a later query of the same call without sending it once the budget is spent', async () => {
    const fetchMock = stubFetchJson(rowsPayload(1));
    const service = makeService();
    const ctx = createMockContext();

    await service.query(QUERY, ctx);
    elapse(5_000);

    await expect(service.query(QUERY, ctx)).rejects.toMatchObject(BUDGET_SPENT);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('bounds a later query of the same call by what is left of the budget', async () => {
    const fetchMock = vi.fn(
      (_url: string, init: { signal: AbortSignal }) =>
        new Promise((resolve, reject) => {
          // The first query answers at once; the second never answers on its own.
          if (fetchMock.mock.calls.length === 1) {
            resolve({ ok: true, status: 200, text: async () => JSON.stringify(rowsPayload(1)) });
            return;
          }
          init.signal.addEventListener('abort', () => reject(init.signal.reason));
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const service = makeService();
    const ctx = createMockContext();

    await service.query(QUERY, ctx);
    // 4,980 ms of the budget are gone: the next query gets the last 20 ms.
    elapse(4_980);

    await expect(service.query(QUERY, ctx)).rejects.toMatchObject(BUDGET_SPENT);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('sizes the budget to an explicit per-query timeout above the configured one', async () => {
    stubFetchJson(rowsPayload(1));
    const service = makeService();
    const ctx = createMockContext();

    // eurlex_query_sparql's timeout_hint can exceed a lowered SPARQL_QUERY_TIMEOUT_MS.
    await service.query(QUERY, ctx, 8_000);
    elapse(6_000);

    await expect(service.query(QUERY, ctx, 8_000)).resolves.toHaveLength(1);
  });

  it('gives each call its own budget', async () => {
    stubFetchJson(rowsPayload(1));
    const service = makeService();

    await service.query(QUERY, createMockContext());
    elapse(5_000);

    await expect(service.query(QUERY, createMockContext())).resolves.toHaveLength(1);
  });
});

// --- #193: a lookup whose first request stalls is aborted at 20 s and re-sent once ---

describe('CellarSparqlService stalled lookup re-send (#193)', () => {
  const QUERY = 'SELECT ?work WHERE { ?s ?p ?o } LIMIT 1';
  const START = new Date('2026-11-09T12:00:00Z').getTime();
  const BUDGET_SPENT = {
    code: JsonRpcErrorCode.ServiceUnavailable,
    message: 'CELLAR SPARQL queries for this request ran past the time budget they share',
    data: { reason: 'sparql_timeout', retryable: true },
  };

  /*
   * The stall timer, the retry backoff, and the call's deadline all run on the faked
   * clock. Jitter is pinned, so the ladder's first backoff is exactly 1,500 ms and
   * its second 3,000 ms.
   */
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(START);
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** Advance the faked clock to `ms` past the call's start. */
  const clockAt = (ms: number) => vi.advanceTimersByTimeAsync(START + ms - Date.now());

  /**
   * How CELLAR answers each request, in order: `stall` never answers, `stall-body`
   * sends headers and never the body, `rows` answers at once with one row, `502` a
   * gateway page, `{ rowsAfterMs }` one row after that long, and `{ gatewayAfterMs }`
   * the gateway page after that long. A request past the plan stalls. An unanswered
   * request rejects with its signal's reason when that signal aborts, as a real fetch does.
   */
  type Answer =
    'stall' | 'stall-body' | 'rows' | 502 | { rowsAfterMs: number } | { gatewayAfterMs: number };

  function stubCellar(plan: readonly Answer[]) {
    const untilAborted = (signal: AbortSignal) =>
      new Promise<never>((_resolve, reject) => {
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    const rows = { ok: true, status: 200, text: async () => JSON.stringify(rowsPayload(1)) };
    const gateway = { ok: false, status: 502, text: async () => GATEWAY_PAGE };
    let sent = 0;
    const fetchMock = vi.fn(async (_url: string, init: { signal: AbortSignal }) => {
      const answer = plan[sent++] ?? 'stall';
      if (answer === 'rows') return rows;
      if (answer === 502) return gateway;
      if (answer === 'stall-body') {
        return { ok: true, status: 200, text: () => untilAborted(init.signal) };
      }
      if (answer === 'stall') return untilAborted(init.signal);
      const [response, afterMs] =
        'rowsAfterMs' in answer ? [rows, answer.rowsAfterMs] : [gateway, answer.gatewayAfterMs];
      return Promise.race([
        new Promise((resolve) => setTimeout(() => resolve(response), afterMs)),
        untilAborted(init.signal),
      ]);
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  /** The signal request `n` (1-based) was sent with. */
  function signalOf(fetchMock: ReturnType<typeof stubCellar>, n: number): AbortSignal {
    const init = fetchMock.mock.calls[n - 1]?.[1];
    if (!init) throw new Error(`Request ${n} was never sent`);
    return init.signal;
  }

  /** `pending`'s outcome, readable while the faked clock is still being advanced. */
  function track(pending: Promise<unknown>) {
    const outcome: { settled: boolean; value?: unknown; error?: unknown } = { settled: false };
    pending.then(
      (value) => Object.assign(outcome, { settled: true, value }),
      (error: unknown) => Object.assign(outcome, { settled: true, error }),
    );
    return outcome;
  }

  /** A service at the default 55 s budget, or the one given. */
  const service = (sparqlQueryTimeoutMs = 55_000) => makeService({ sparqlQueryTimeoutMs });

  it.each([
    ['before its headers', 'stall'],
    ['partway through its body', 'stall-body'],
  ] as const)(
    'aborts a first request still silent %s at 20 s and resolves with the re-send’s rows',
    async (_label, first) => {
      const fetchMock = stubCellar([first, 'rows']);
      const ctx = createMockContext();
      const outcome = track(service().query(QUERY, ctx));

      await clockAt(19_999);
      expect(signalOf(fetchMock, 1).aborted).toBe(false);
      expect((ctx.log as MockContextLogger).calls).toEqual([]);

      await clockAt(20_000);
      expect(signalOf(fetchMock, 1).aborted).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect((ctx.log as MockContextLogger).calls).toEqual([
        {
          level: 'warning',
          msg: 'CELLAR SPARQL request stalled with no complete response; aborted to send it again',
          data: { stalledMs: 20_000 },
        },
      ]);

      // The re-send goes out after the ladder's first backoff, never alongside the first request.
      await clockAt(21_499);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await clockAt(21_500);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(outcome).toEqual({
        settled: true,
        value: [{ work: { type: 'uri', value: 'http://work/0' } }],
      });
    },
  );

  it('fails as the budget’s sparql_timeout after exactly two requests when the re-send stalls too', async () => {
    const fetchMock = stubCellar(['stall', 'stall']);
    const pending = service().query(QUERY, createMockContext());
    const outcome = track(pending);

    await clockAt(54_999);
    expect(outcome.settled).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // The re-send is not itself cut at 20 s: it has the rest of the budget.
    expect(signalOf(fetchMock, 2).aborted).toBe(false);

    await clockAt(55_000);
    expect(outcome.settled).toBe(true);
    await expect(pending).rejects.toMatchObject(BUDGET_SPENT);
    expect(signalOf(fetchMock, 2).aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reports the budget’s sparql_timeout when too little is left for the backoff after a stall', async () => {
    const fetchMock = stubCellar(['stall']);
    // 1,000 ms are left at the stall, under the 1,500 ms backoff: the ladder stops before sleeping.
    const pending = service(21_000).query(QUERY, createMockContext());
    const outcome = track(pending);

    await clockAt(19_999);
    expect(outcome.settled).toBe(false);

    await clockAt(20_000);
    expect(signalOf(fetchMock, 1).aborted).toBe(true);
    expect(outcome.settled).toBe(true);
    // Never the ladder's own retry_deadline_exceeded, nor the stall itself.
    await expect(pending).rejects.toMatchObject(BUDGET_SPENT);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports the budget’s sparql_timeout when the budget ends during the backoff after a stall', async () => {
    const fetchMock = stubCellar(['stall']);
    // The deadline lands on the backoff's last instant, and its clock fires first.
    const pending = service(21_500).query(QUERY, createMockContext());
    const outcome = track(pending);

    await clockAt(20_000);
    expect(signalOf(fetchMock, 1).aborted).toBe(true);
    await clockAt(21_499);
    expect(outcome.settled).toBe(false);

    await clockAt(21_500);
    expect(outcome.settled).toBe(true);
    await expect(pending).rejects.toMatchObject(BUDGET_SPENT);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps retrying an outage the re-send meets, on the ladder’s own backoff', async () => {
    const fetchMock = stubCellar(['stall', 502, 'rows']);
    const pending = service().query(QUERY, createMockContext());
    const outcome = track(pending);

    await clockAt(21_500);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await clockAt(24_499);
    expect(outcome.settled).toBe(false);

    await clockAt(24_500);
    expect(outcome.settled).toBe(true);
    await expect(pending).resolves.toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('re-sends only a first request: one that follows an outage keeps the rest of the budget', async () => {
    const fetchMock = stubCellar([502, 'stall']);
    const pending = service().query(QUERY, createMockContext());
    const outcome = track(pending);

    await clockAt(1_500);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await clockAt(54_999);
    expect(signalOf(fetchMock, 2).aborted).toBe(false);
    expect(outcome.settled).toBe(false);

    await clockAt(55_000);
    await expect(pending).rejects.toMatchObject(BUDGET_SPENT);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('sends a lookup answered at once one request, with no clock moved and no timer left', async () => {
    const fetchMock = stubCellar(['rows']);
    const ctx = createMockContext();

    await expect(service().query(QUERY, ctx)).resolves.toHaveLength(1);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(Date.now()).toBe(START);
    expect(vi.getTimerCount()).toBe(0);
    expect((ctx.log as MockContextLogger).calls).toEqual([]);
  });

  it('sends a lookup answered just under 20 s one request', async () => {
    const fetchMock = stubCellar([{ rowsAfterMs: 19_999 }]);
    const pending = service().query(QUERY, createMockContext());

    await clockAt(19_999);
    await expect(pending).resolves.toHaveLength(1);
    expect(signalOf(fetchMock, 1).aborted).toBe(false);
    await clockAt(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([20_000, 15_000])(
    'sends one request under a %i ms SPARQL_QUERY_TIMEOUT_MS',
    async (budgetMs) => {
      const fetchMock = stubCellar(['stall']);
      const pending = service(budgetMs).query(QUERY, createMockContext());
      const outcome = track(pending);

      await clockAt(budgetMs - 1);
      expect(signalOf(fetchMock, 1).aborted).toBe(false);
      expect(outcome.settled).toBe(false);

      await clockAt(budgetMs);
      await expect(pending).rejects.toMatchObject(BUDGET_SPENT);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it('sends one request for a lookup that starts with 20 s or less of the budget left', async () => {
    const fetchMock = stubCellar(['rows', 'stall']);
    const s = service();
    const ctx = createMockContext();

    await s.query(QUERY, ctx);
    await clockAt(35_000);
    const pending = s.query(QUERY, ctx);
    const outcome = track(pending);

    await clockAt(54_999);
    expect(signalOf(fetchMock, 2).aborted).toBe(false);
    expect(outcome.settled).toBe(false);

    await clockAt(55_000);
    await expect(pending).rejects.toMatchObject(BUDGET_SPENT);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('ends every later attempt of a chained call by the deadline its first query set', async () => {
    const fetchMock = stubCellar(['stall', 'rows', 'stall', 'stall']);
    const s = service();
    const ctx = createMockContext();

    const first = track(s.query(QUERY, ctx));
    await clockAt(21_500);
    expect(first.settled).toBe(true);
    expect(first.value).toHaveLength(1);

    // 33,500 ms are left, so this lookup's first request is re-sent too, at 43 s.
    const pending = s.query(QUERY, ctx);
    const outcome = track(pending);
    await clockAt(41_500);
    expect(signalOf(fetchMock, 3).aborted).toBe(true);
    await clockAt(54_999);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(signalOf(fetchMock, 4).aborted).toBe(false);
    expect(outcome.settled).toBe(false);

    await clockAt(55_000);
    expect(outcome.settled).toBe(true);
    await expect(pending).rejects.toMatchObject(BUDGET_SPENT);
    expect(signalOf(fetchMock, 4).aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it.each([
    [
      'a search or relation page',
      (s: CellarSparqlService, ctx: Context) => s.queryWithContinuation(QUERY, ctx),
    ],
    [
      'an eurlex_query_sparql query',
      (s: CellarSparqlService, ctx: Context) => s.queryWithVars(QUERY, ctx),
    ],
    [
      'an eurlex_query_sparql query at timeout_hint 55000',
      (s: CellarSparqlService, ctx: Context) => s.queryWithVars(QUERY, ctx, 55_000),
    ],
  ])('sends %s once, unanswered, and fails it at the budget as today', async (_label, run) => {
    const fetchMock = stubCellar(['stall']);
    const pending = run(service(), createMockContext());
    const outcome = track(pending);

    await clockAt(54_999);
    expect(signalOf(fetchMock, 1).aborted).toBe(false);
    expect(outcome.settled).toBe(false);

    await clockAt(55_000);
    await expect(pending).rejects.toMatchObject(BUDGET_SPENT);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['before 20 s', ['stall'], 10_000, 1],
    ['during the backoff', ['stall'], 20_500, 1],
    ['during the re-send', ['stall', 'stall'], 25_000, 2],
  ] as const)(
    'rejects with the caller’s abort %s and sends nothing after it',
    async (_label, plan, abortAtMs, requests) => {
      const fetchMock = stubCellar(plan);
      const controller = new AbortController();
      const outcome = track(
        service().query(QUERY, createMockContext({ signal: controller.signal })),
      );

      await clockAt(abortAtMs);
      expect(fetchMock).toHaveBeenCalledTimes(requests);
      expect(signalOf(fetchMock, 1).aborted).toBe(abortAtMs >= 20_000);

      controller.abort();
      await clockAt(abortAtMs);
      expect(outcome).toEqual({ settled: true, error: controller.signal.reason });

      await clockAt(60_000);
      expect(fetchMock).toHaveBeenCalledTimes(requests);
    },
  );

  it('surfaces a stall the budget cuts short as sparql_timeout in both channels of a tool', async () => {
    initCellarSparqlService({} as AppConfig, {} as StorageService, {
      ...TEST_SERVER_CONFIG,
      sparqlQueryTimeoutMs: 21_000,
    });
    const fetchMock = stubCellar(['stall']);
    const pending = runToolContract(eurlex_lookup_celex, {
      identifier: '32016R0679',
      identifier_type: 'celex',
    });
    const outcome = track(pending);

    await clockAt(20_000);
    expect(outcome.settled).toBe(true);
    const result = await pending;

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.isError).toBe(true);
    const recovery = eurlex_lookup_celex.errors?.find(
      (e) => e.reason === 'sparql_timeout',
    )?.recovery;
    expect((result.structuredContent as { error: unknown }).error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'sparql_timeout', retryable: true, recovery: { hint: recovery } },
    });
    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain(BUDGET_SPENT.message);
    expect(text.trimEnd().endsWith('(reason sparql_timeout · retryable)')).toBe(true);
  });

  it('sends one request across the full budget when resendStalled is false (#215)', async () => {
    const fetchMock = stubCellar([{ rowsAfterMs: 35_000 }]);
    const ctx = createMockContext();
    const pending = service().query(QUERY, ctx, { resendStalled: false });
    const outcome = track(pending);

    await clockAt(20_000);
    expect(signalOf(fetchMock, 1).aborted).toBe(false);
    expect(outcome.settled).toBe(false);
    expect((ctx.log as MockContextLogger).calls).toEqual([]);

    await clockAt(35_000);
    expect(outcome).toEqual({
      settled: true,
      value: [{ work: { type: 'uri', value: 'http://work/0' } }],
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fails at the budget after one fetch when resendStalled is false and the request never answers (#215)', async () => {
    const fetchMock = stubCellar(['stall']);
    const pending = service().query(QUERY, createMockContext(), { resendStalled: false });
    const outcome = track(pending);

    await clockAt(54_999);
    expect(signalOf(fetchMock, 1).aborted).toBe(false);
    expect(outcome.settled).toBe(false);

    await clockAt(55_000);
    await expect(pending).rejects.toMatchObject(BUDGET_SPENT);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps numeric timeoutMs backward compatible and still re-sends at 20 s when timeoutMs > 20 s (#215)', async () => {
    const fetchMock = stubCellar(['stall', 'rows']);
    const pending = service().query(QUERY, createMockContext(), 30_000);
    const outcome = track(pending);

    await clockAt(20_000);
    expect(signalOf(fetchMock, 1).aborted).toBe(true);

    await clockAt(21_500);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(outcome.settled).toBe(true);
    expect(outcome.value).toHaveLength(1);
  });

  /**
   * A keyed lookup given its own `timeoutMs` — the best-effort reads beside a
   * document's main answer — ends at it, every attempt and backoff together, inside
   * the call's budget. Each gateway page here arrives 6 s after its request, so the
   * ladder's attempts start at 0, 7.5 s, 16.5 s, and 28.5 s and its fourth answer
   * arrives at 34.5 s.
   */
  describe('a lookup given its own timeout', () => {
    const SLOW_OUTAGE = { gatewayAfterMs: 6_000 } as const;
    const OWN_TIMEOUT = {
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: 'CELLAR SPARQL request exceeded the 10000 ms client timeout',
      data: { reason: 'sparql_timeout', retryable: true },
    };

    it('ends a ladder of slow outages at its timeout, every attempt and backoff together', async () => {
      const fetchMock = stubCellar([SLOW_OUTAGE, SLOW_OUTAGE, SLOW_OUTAGE, SLOW_OUTAGE]);
      const pending = service().query(QUERY, createMockContext(), { timeoutMs: 10_000 });
      const outcome = track(pending);

      await clockAt(9_999);
      expect(outcome.settled).toBe(false);

      await clockAt(10_000);
      expect(outcome.settled).toBe(true);
      await expect(pending).rejects.toMatchObject(OWN_TIMEOUT);
      // The second attempt was cut mid-request; no third was sent.
      expect(signalOf(fetchMock, 2).aborted).toBe(true);
      await clockAt(60_000);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('ends a request that never answers at its timeout, sending it once', async () => {
      const fetchMock = stubCellar(['stall']);
      const pending = service().query(QUERY, createMockContext(), { timeoutMs: 10_000 });
      const outcome = track(pending);

      await clockAt(9_999);
      expect(outcome.settled).toBe(false);

      await clockAt(10_000);
      expect(outcome.settled).toBe(true);
      await expect(pending).rejects.toMatchObject(OWN_TIMEOUT);
      await clockAt(60_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('keeps the rows of a retry that answers inside its timeout', async () => {
      const fetchMock = stubCellar([SLOW_OUTAGE, { rowsAfterMs: 2_000 }]);
      const pending = service().query(QUERY, createMockContext(), { timeoutMs: 10_000 });

      await clockAt(9_500);
      await expect(pending).resolves.toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('reports the budget’s sparql_timeout when the call’s budget ends before its timeout', async () => {
      const fetchMock = stubCellar(['rows', 'stall']);
      const s = service();
      const ctx = createMockContext();

      await s.query(QUERY, ctx);
      await clockAt(48_000);
      // 7 s of the budget are left, under the 10 s timeout: the budget ends the lookup.
      const pending = s.query(QUERY, ctx, { timeoutMs: 10_000 });
      const outcome = track(pending);

      await clockAt(54_999);
      expect(outcome.settled).toBe(false);
      await clockAt(55_000);
      await expect(pending).rejects.toMatchObject(BUDGET_SPENT);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('runs a later lookup given no timeout to the budget’s end, though the budget outlasts the configured timeout', async () => {
      const fetchMock = stubCellar(['rows', { gatewayAfterMs: 3_000 }, { rowsAfterMs: 2_000 }]);
      const s = service(5_000);
      const ctx = createMockContext();

      // A per-query timeout above the configured one sizes the call's budget at 8 s.
      await s.query(QUERY, ctx, { timeoutMs: 8_000 });
      const pending = s.query(QUERY, ctx);
      const outcome = track(pending);

      // Its retry answers at 6.5 s, past the configured 5 s and inside the budget.
      await clockAt(6_499);
      expect(outcome.settled).toBe(false);
      await clockAt(6_500);
      await expect(pending).resolves.toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('rejects with the caller’s abort during a backoff inside its timeout', async () => {
      const fetchMock = stubCellar([SLOW_OUTAGE]);
      const controller = new AbortController();
      const outcome = track(
        service().query(QUERY, createMockContext({ signal: controller.signal }), {
          timeoutMs: 10_000,
        }),
      );

      await clockAt(7_000);
      controller.abort();
      await clockAt(7_000);
      expect(outcome).toEqual({ settled: true, error: controller.signal.reason });

      await clockAt(60_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it.each([
      [
        'a lookup given no timeout of its own',
        (s: CellarSparqlService, ctx: Context) => s.query(QUERY, ctx),
      ],
      [
        'an eurlex_query_sparql query, whose timeout_hint bounds each attempt',
        (s: CellarSparqlService, ctx: Context) => s.queryWithVars(QUERY, ctx, 10_000),
      ],
    ])(
      'runs the same ladder to its fourth answer inside the budget for %s',
      async (_label, run) => {
        const fetchMock = stubCellar([SLOW_OUTAGE, SLOW_OUTAGE, SLOW_OUTAGE, SLOW_OUTAGE]);
        const pending = run(service(), createMockContext());
        const outcome = track(pending);

        await clockAt(34_499);
        expect(outcome.settled).toBe(false);
        expect(fetchMock).toHaveBeenCalledTimes(4);

        await clockAt(34_500);
        await expect(pending).rejects.toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { status: 502 },
        });
      },
    );
  });
});

// --- #206 / #214: CELLAR refuses a request body over 8,192 raw UTF-8 bytes, so none is sent ---
//
// CELLAR's load balancer answers an application/sparql-query POST body over 8,192
// raw UTF-8 bytes with HTTP 403, counting the whole body. The service measures the
// body it would send — the PREFIX block it prepends and the LIMIT it appends or
// rewrites included — and refuses a longer one before any request, as a typed input error.

describe('CellarSparqlService request size limit (#206, #214)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const utf8Bytes = (text: string) => Buffer.byteLength(text, 'utf8');

  /** A fetch answering every request with no rows; `bodies` holds each body sent. */
  function stubRecording(): { fetchMock: ReturnType<typeof vi.fn>; bodies: string[] } {
    const bodies: string[] = [];
    const fetchMock = vi.fn(async (_url: string, init: { body: string }) => {
      bodies.push(init.body);
      return { ok: true, status: 200, text: async () => JSON.stringify(rowsPayload(0)) };
    });
    vi.stubGlobal('fetch', fetchMock);
    return { fetchMock, bodies };
  }

  /*
   * A query every entry point sends as written: its top-level LIMIT 1 is under every
   * ceiling, and a comment line takes the padding. Behind the 158-byte PREFIX block
   * the service prepends, it takes 196 UTF-8 bytes, so 7,996 ASCII bytes of padding
   * make 8,192 (8,034 query bytes total).
   */
  const BOUNDED = 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 1\n#';
  const BOUNDED_ROOM = 7_996;

  const REFUSAL = {
    code: JsonRpcErrorCode.ValidationError,
    data: { reason: 'request_too_large', retryable: false, requestBytes: 8_193, limitBytes: 8_192 },
  };

  type EntryPoint = (svc: CellarSparqlService, query: string, ctx: Context) => Promise<unknown>;
  const ENTRY_POINTS: [string, EntryPoint][] = [
    ['query', (svc, query, ctx) => svc.query(query, ctx)],
    ['queryWithContinuation', (svc, query, ctx) => svc.queryWithContinuation(query, ctx)],
    ['queryWithVars', (svc, query, ctx) => svc.queryWithVars(query, ctx)],
  ];

  it.each(ENTRY_POINTS)('%s sends a request of exactly 8,192 bytes', async (_name, send) => {
    const { bodies } = stubRecording();

    await send(makeService(), BOUNDED + 'x'.repeat(BOUNDED_ROOM), createMockContext());

    expect(bodies.map(utf8Bytes)).toEqual([8_192]);
  });

  it.each(ENTRY_POINTS)(
    '%s refuses a request of 8,193 bytes without sending it, naming both sizes',
    async (_name, send) => {
      const { fetchMock } = stubRecording();

      const error = (await send(
        makeService(),
        BOUNDED + 'x'.repeat(BOUNDED_ROOM + 1),
        createMockContext(),
      ).catch((e: unknown) => e)) as { code?: number; message: string; data?: unknown };

      expect(fetchMock).not.toHaveBeenCalled();
      expect(error).toMatchObject({ code: REFUSAL.code });
      // Exactly these fields: the calling tool's contract supplies the recovery hint.
      expect(error.data).toEqual(REFUSAL.data);
      expect(error.message).toContain('8,193 bytes');
      expect(error.message).toContain('8,192 bytes');
      expect(error.message).not.toContain('form-encoded');
    },
  );

  /*
   * Raw UTF-8 counts every ASCII character as 1 byte (`#` included), `é` and `α` as 2,
   * and `𝄞` as 4 bytes.
   */
  it.each([
    ['#', 1],
    ['é', 2],
    ['α', 2],
    ['𝄞', 4],
  ] as const)('counts %s as %i UTF-8 bytes of the body sent', async (char, bytes) => {
    const count = Math.floor(BOUNDED_ROOM / bytes);
    const fill = char.repeat(count) + 'x'.repeat(BOUNDED_ROOM - count * bytes);
    const { fetchMock, bodies } = stubRecording();
    const service = makeService();

    await service.query(BOUNDED + fill, createMockContext());
    await expect(service.query(`${BOUNDED + fill}x`, createMockContext())).rejects.toMatchObject(
      REFUSAL,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(utf8Bytes(bodies[0] ?? '')).toBe(8_192);
  });

  it('leaves out the PREFIX block a query that declares cdm: is sent without', async () => {
    // 96 raw UTF-8 bytes before the padding.
    const declared =
      'PREFIX cdm: <http://publications.europa.eu/ontology/cdm#>\nSELECT ?s WHERE { ?s ?p ?o } LIMIT 1\n#';
    const { fetchMock, bodies } = stubRecording();
    const service = makeService();

    await service.query(declared + 'x'.repeat(8_096), createMockContext());
    await expect(
      service.query(declared + 'x'.repeat(8_097), createMockContext()),
    ).rejects.toMatchObject(REFUSAL);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(utf8Bytes(bodies[0] ?? '')).toBe(8_192);
    expect(bodies[0]).not.toContain('skos');
  });

  /*
   * Issue #214's boundary on the raw path: without `PREFIX cdm:` (158 bytes), a query
   * with no top-level LIMIT gains `\nLIMIT 100` (10 bytes), so it is sent at 8,024
   * UTF-8 bytes of its own and refused at 8,025; one with its own LIMIT is sent at
   * 8,034 bytes and refused at 8,035.
   */
  it('measures a raw query after the LIMIT the raw path appends (8,024 sent / 8,025 refused)', async () => {
    const unbounded = 'SELECT ?s WHERE { ?s ?p ?o }\n#'; // 30 raw UTF-8 bytes
    const { fetchMock, bodies } = stubRecording();
    const service = makeService();

    await service.queryWithVars(unbounded + 'x'.repeat(8_024 - 30), createMockContext());
    await expect(
      service.queryWithVars(unbounded + 'x'.repeat(8_025 - 30), createMockContext()),
    ).rejects.toMatchObject(REFUSAL);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(utf8Bytes(bodies[0] ?? '')).toBe(8_192);
    expect(bodies[0]?.endsWith('\nLIMIT 100')).toBe(true);
  });

  it('measures a raw query with its own LIMIT at 8,034 UTF-8 bytes sent and 8,035 refused (#214)', async () => {
    const withLimit = 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 1\n#'; // 38 raw UTF-8 bytes
    const { fetchMock, bodies } = stubRecording();
    const service = makeService();

    await service.queryWithVars(withLimit + 'x'.repeat(8_034 - 38), createMockContext());
    await expect(
      service.queryWithVars(withLimit + 'x'.repeat(8_035 - 38), createMockContext()),
    ).rejects.toMatchObject(REFUSAL);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(utf8Bytes(bodies[0] ?? '')).toBe(8_192);
  });

  it('measures a query after the ceiling rewrites its LIMIT down', async () => {
    // LIMIT 1000 is sent as LIMIT 100, one byte shorter: 8,193 bytes as written, 8,192 sent.
    const { bodies } = stubRecording();

    await makeService().query(
      `SELECT ?s WHERE { ?s ?p ?o } LIMIT 1000\n#${'x'.repeat(7_994)}`,
      createMockContext(),
    );

    expect(bodies.map(utf8Bytes)).toEqual([8_192]);
    expect(bodies[0]).toContain('LIMIT 100\n#');
  });

  /*
   * A request over the limit is refused on every call, so a call whose time budget is
   * also spent reports the size, not a timeout a later call could clear.
   */
  it('refuses an oversized request as request_too_large when the call’s budget is spent', async () => {
    const start = new Date('2026-11-17T12:00:00Z').getTime();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);
    const { fetchMock } = stubRecording();
    const service = makeService();
    const ctx = createMockContext();

    await service.query(BOUNDED, ctx);
    vi.setSystemTime(start + 5_000);

    await expect(service.query(BOUNDED + 'x'.repeat(BOUNDED_ROOM + 1), ctx)).rejects.toMatchObject(
      REFUSAL,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('posts raw UTF-8 application/sparql-query with Accept application/sparql-results+json (#214)', async () => {
    const calls: { headers: Record<string, string>; body: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: { headers: Record<string, string>; body: string }) => {
        calls.push({ headers: init.headers, body: init.body });
        return { ok: true, status: 200, text: async () => JSON.stringify(rowsPayload(0)) };
      }),
    );

    const query = 'SELECT ?s WHERE { ?s ?p "αé𝄞" } LIMIT 1';
    await makeService().query(query, createMockContext());

    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers).toEqual({
      'Content-Type': 'application/sparql-query',
      Accept: 'application/sparql-results+json',
    });
    expect(calls[0]?.body.endsWith(query)).toBe(true);
    expect(calls[0]?.body.startsWith('PREFIX cdm:')).toBe(true);
  });

  it('counts multi-byte UTF-8 bytes rather than UTF-16 code units and omits form-encoded wording (#214)', async () => {
    // 158 prefix bytes + 38 bytes of BOUNDED = 196 UTF-8 bytes; 7,996 bytes of room remain.
    // Fill with 'α' (2 UTF-8 bytes, 1 UTF-16 code unit), 'é' (2 bytes, 1 unit), and '𝄞' (4 bytes, 2 units).
    const base = 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 1\n#';
    const room = 8_192 - 158 - base.length;
    const fill = 'α'.repeat(2_000) + 'é'.repeat(1_000) + '𝄞'.repeat(499); // 4000 + 2000 + 1996 = 7996 bytes
    expect(utf8Bytes(fill)).toBe(room);
    // UTF-16 length is 2000 + 1000 + 998 = 3,998 — well below 8,192.
    expect((base + fill).length).toBeLessThan(8_192);

    const { fetchMock, bodies } = stubRecording();
    const service = makeService();

    await service.query(base + fill, createMockContext());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(utf8Bytes(bodies[0] ?? '')).toBe(8_192);

    const error = (await service
      .query(`${base + fill}x`, createMockContext())
      .catch((e: unknown) => e)) as { code?: number; message: string; data?: unknown };

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({ code: REFUSAL.code });
    expect(error.data).toEqual(REFUSAL.data);
    expect(error.message).toContain('8,193 bytes');
    expect(error.message).toContain('8,192 bytes');
    expect(error.message).not.toContain('form-encoded');
  });
});

// --- #278: SPARQL outages carry sparql_unavailable + empty HTTP 202 throttle ---

describe('CellarSparqlService outages and empty HTTP 202 throttling (#278)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function stubResponse(
    status: number,
    body: string,
    headers?: Record<string, string>,
  ): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn(async (url: string) => {
      if (new URL(url).hostname !== 'cellar.test') throw new Error(`unmocked fetch: ${url}`);
      return new Response(body, headers ? { status, headers } : { status });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  async function rejectionOf(sparqlQueryTimeoutMs = 60_000): Promise<{
    code?: number;
    message: string;
    data?: Record<string, unknown>;
  }> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = makeService({ sparqlQueryTimeoutMs })
      .query('SELECT ?work WHERE { ?s ?p ?o } LIMIT 1', createMockContext())
      .then(
        () => {
          throw new Error('Expected the query to reject');
        },
        (error: unknown) =>
          error as { code?: number; message: string; data?: Record<string, unknown> },
      );
    await vi.runAllTimersAsync();
    return pending;
  }

  it('characterization: resolves a non-empty HTTP 202 carrying valid SPARQL results JSON on attempt 1', async () => {
    const fetchMock = stubResponse(202, JSON.stringify(rowsPayload(2)));

    const rows = await makeService().query(
      'SELECT ?work WHERE { ?s ?p ?o } LIMIT 2',
      createMockContext(),
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(2);
  });

  it.each([
    { results: {} },
    { results: { bindings: null } },
    { results: { bindings: {} } },
    { results: { bindings: [null] } },
    { results: { bindings: [[]] } },
    { results: { bindings: [{ work: null }] } },
    { results: { bindings: [{ work: { type: 'uri', value: 1 } }] } },
  ])(
    'reports malformed results as an outage without resending a complete reply: %j',
    async (body) => {
      const fetchMock = stubResponse(200, JSON.stringify({ head: { vars: ['work'] }, ...body }));
      const error = await rejectionOf();
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data?.reason).toBe('sparql_unavailable');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps sparse rows, including an empty solution and variable names on Object.prototype', async () => {
    stubFetchJson({
      head: { vars: ['constructor', '__proto__'] },
      results: { bindings: [{}, { ['__proto__']: { type: 'literal', value: 'held' } }] },
    });
    const result = await makeService().queryWithVars(
      'SELECT ?constructor ?__proto__ WHERE { ?s ?p ?__proto__ }',
      createMockContext(),
    );
    expect(result.variables).toEqual(['constructor', '__proto__']);
    expect(result.bindings).toHaveLength(2);
    expect(result.bindings[0]).toEqual({});
    expect(CellarSparqlService.bindingValue(result.bindings[1], '__proto__')).toBe('held');
  });

  it.each([
    ['bare empty 202', '', undefined],
    ['empty 202 with x-amzn-waf-action header', '', { 'x-amzn-waf-action': 'challenge' }],
    ['whitespace-only 202', '   \r\n\t  ', undefined],
  ])(
    'fails %s on attempt 1 with sparql_unavailable, status 202, retryable true, and wait-about-a-minute recovery',
    async (_label, body, headers) => {
      const fetchMock = stubResponse(202, body, headers);

      const error = await rejectionOf();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data).toMatchObject({
        reason: 'sparql_unavailable',
        status: 202,
        retryable: true,
        recovery: { hint: expect.stringMatching(/minute/i) },
      });
      expect(error.data).not.toHaveProperty('retryAttempts');
    },
  );

  it('ends the retry ladder immediately when an outage is followed by an empty HTTP 202', async () => {
    const responses = [
      new Response(GATEWAY_PAGE, { status: 502 }),
      new Response('', { status: 202, headers: { 'x-amzn-waf-action': 'challenge' } }),
    ];
    const fetchMock = vi.fn(async () => responses.shift() ?? new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const error = await rejectionOf();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({
      reason: 'sparql_unavailable',
      status: 202,
      retryable: true,
      recovery: { hint: expect.stringMatching(/minute/i) },
    });
  });

  it('stays stateless after an empty HTTP 202 so a subsequent call hits CELLAR immediately', async () => {
    const responses = [
      new Response('', { status: 202 }),
      new Response(JSON.stringify(rowsPayload(1)), { status: 200 }),
    ];
    const fetchMock = vi.fn(async () => responses.shift() ?? new Response('', { status: 500 }));
    vi.stubGlobal('fetch', fetchMock);
    const service = makeService();

    await expect(
      service.query('SELECT ?work WHERE { ?s ?p ?o } LIMIT 1', createMockContext()),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'sparql_unavailable', status: 202 },
    });
    const rows = await service.query(
      'SELECT ?work WHERE { ?s ?p ?o } LIMIT 1',
      createMockContext(),
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(rows).toHaveLength(1);
  });

  it.each([
    ['HTTP 502 gateway', 502, GATEWAY_PAGE, 4, { status: 502 }],
    ['HTTP 503 empty', 503, '', 4, { status: 503 }],
    ['HTTP 504 empty', 504, '', 4, { status: 504 }],
    ['HTTP 429 rate limit', 429, 'Too Many Requests', 4, { status: 429 }],
    [
      'HTTP 500 transient',
      500,
      'Virtuoso 40001 Error SR172: Transaction deadlocked',
      4,
      { status: 500 },
    ],
    ['HTTP 403 forbidden', 403, '<html><title>403</title></html>', 1, { status: 403 }],
    ['HTTP 501 not implemented', 501, 'Not Implemented', 1, { status: 501, retryable: false }],
    ['HTTP 200 HTML page', 200, '<!DOCTYPE html><html><body>Rate limited</body></html>', 4, {}],
    ['HTTP 200 non-JSON text', 200, 'not valid json', 4, {}],
  ])(
    'classifies %s as sparql_unavailable while preserving attempts and flags',
    async (_label, status, body, attempts, expectedData) => {
      const fetchMock = stubResponse(status, body);

      const error = await rejectionOf();

      expect(fetchMock).toHaveBeenCalledTimes(attempts);
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data).toMatchObject({ reason: 'sparql_unavailable', ...expectedData });
      expect(error.data).not.toHaveProperty('recovery');
    },
  );

  it('classifies a network failure before response as sparql_unavailable after 4 attempts', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    vi.stubGlobal('fetch', fetchMock);

    const error = await rejectionOf();

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(error.data).toMatchObject({ reason: 'sparql_unavailable', retryAttempts: 4 });
  });

  it('declares sparql_unavailable on all 7 tools and both resources with ServiceUnavailable, retryable: true, thrownBy: service, and >=5-word recovery', () => {
    const definitions = [
      eurlex_browse_subjects,
      eurlex_get_cases,
      eurlex_get_document,
      eurlex_get_relations,
      eurlex_lookup_celex,
      eurlex_query_sparql,
      eurlex_search_documents,
      eurlex_document_resource,
      eurlex_document_relations_resource,
    ];
    for (const def of definitions) {
      const entry = def.errors?.find((e) => e.reason === 'sparql_unavailable');
      expect(entry, `${def.name} should declare sparql_unavailable`).toBeDefined();
      expect(entry?.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(entry?.retryable).toBe(true);
      expect(entry?.thrownBy).toBe('service');
      expect((entry?.recovery ?? '').trim().split(/\s+/).length).toBeGreaterThanOrEqual(5);
    }
  });

  it('wires sparql_unavailable through runToolContract for empty 202, 502 outage, and non-retryable 501', async () => {
    initCellarSparqlService({} as unknown as AppConfig, {} as unknown as StorageService, {
      ...TEST_SERVER_CONFIG,
      sparqlQueryTimeoutMs: 60_000,
    });

    // Empty 202: attempt 1, custom wait-about-a-minute recovery preserved on both surfaces.
    const fetch202 = stubResponse(202, '', { 'x-amzn-waf-action': 'challenge' });
    const res202 = await runToolContract(eurlex_lookup_celex, { identifier: '32016R0679' });
    expect(fetch202).toHaveBeenCalledTimes(1);
    expect(res202.isError).toBe(true);
    const err202 = (
      res202.structuredContent as {
        error: {
          code: number;
          data: { reason: string; status: number; retryable: boolean; recovery?: { hint: string } };
        };
      }
    ).error;
    expect(err202.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err202.data).toMatchObject({
      reason: 'sparql_unavailable',
      status: 202,
      retryable: true,
      recovery: { hint: expect.stringMatching(/minute/i) },
    });
    expect((res202.content[0] as { text: string }).text).toContain('minute');

    // HTTP 501: attempt 1, preserves retryable: false while filling contract recovery.
    const fetch501 = stubResponse(501, 'Not Implemented');
    const res501 = await runToolContract(eurlex_lookup_celex, { identifier: '32016R0679' });
    expect(fetch501).toHaveBeenCalledTimes(1);
    const err501 = (
      res501.structuredContent as {
        error: {
          code: number;
          data: { reason: string; status: number; retryable: boolean; recovery?: { hint: string } };
        };
      }
    ).error;
    expect(err501.data).toMatchObject({
      reason: 'sparql_unavailable',
      status: 501,
      retryable: false,
    });
    expect(err501.data.recovery?.hint).toBe(
      eurlex_lookup_celex.errors?.find((e) => e.reason === 'sparql_unavailable')?.recovery,
    );

    // HTTP 502: 4 attempts, fills contract recovery and retryable: true.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const fetch502 = stubResponse(502, GATEWAY_PAGE);
    const pending502 = runToolContract(eurlex_lookup_celex, { identifier: '32016R0679' });
    await vi.runAllTimersAsync();
    const res502 = await pending502;
    expect(fetch502).toHaveBeenCalledTimes(4);
    const err502 = (
      res502.structuredContent as {
        error: {
          code: number;
          data: { reason: string; status: number; retryable: boolean; recovery?: { hint: string } };
        };
      }
    ).error;
    expect(err502.data).toMatchObject({
      reason: 'sparql_unavailable',
      status: 502,
      retryable: true,
      recovery: {
        hint: eurlex_lookup_celex.errors?.find((e) => e.reason === 'sparql_unavailable')?.recovery,
      },
    });
  });

  it('keeps optional SPARQL reads degrading cleanly and leaves withTimeoutAlternative untouched on empty HTTP 202', async () => {
    const fetchMock = stubResponse(202, '', { 'x-amzn-waf-action': 'challenge' });
    const svc = makeService();
    const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
    const workUri =
      'http://publications.europa.eu/resource/cellar/12345678-1234-1234-1234-123456789abc';

    const empty202Err = await svc
      .query('SELECT ?s WHERE { ?s ?p ?o } LIMIT 1', ctx)
      .catch((e: unknown) => e);
    expect(isDegradableCellarError(empty202Err, ctx.signal)).toBe(true);

    // Optional reads all degrade cleanly on empty 202 (each hits CELLAR once, no retry):
    await expect(findHeldCelex(svc, '32016R679', ctx)).resolves.toMatchObject({
      kind: 'unchecked',
    });
    await expect(findConsolidationBaseCelex(svc, workUri, ctx)).resolves.toEqual({
      kind: 'unread',
    });
    await expect(countUnannotatedInterpretingRulings(svc, workUri, ctx)).resolves.toBeUndefined();
    await expect(fetchLegislativeProceduresBatch(svc, [workUri], ctx)).resolves.toEqual({
      kind: 'unread',
    });

    const narrower = startNarrowerCount(svc, 'http://eurovoc.europa.eu/5595', createMockContext());
    await Promise.resolve();
    await Promise.resolve();
    expect(narrower.value).toBeUndefined();
    narrower[Symbol.dispose]();

    // withTimeoutAlternative must NOT rewrite empty-202 sparql_unavailable as a timeout hint:
    const preserved = await withTimeoutAlternative(
      ctx,
      'Try narrowing the filter.',
      svc.query('SELECT ?s WHERE { ?s ?p ?o } LIMIT 1', ctx),
    ).then(
      () => {
        throw new Error('Expected empty HTTP 202 rejection');
      },
      (e: unknown) => e as { data?: { reason?: string; recovery?: { hint?: string } } },
    );
    expect(preserved.data?.reason).toBe('sparql_unavailable');
    expect(preserved.data?.recovery?.hint).toMatch(/minute/i);
    expect(preserved.data?.recovery?.hint).not.toContain('Try narrowing the filter.');
    // 7 distinct single-attempt calls (0 retries on 202 across all 7!).
    expect(fetchMock).toHaveBeenCalledTimes(7);
  });
});
