/**
 * @fileoverview eurlex_query_sparql with a VALUES block after the WHERE group (#239),
 * run through the real CellarSparqlService over a stubbed fetch: the refusal of such a
 * query when it has no LIMIT of its own, the notice on one whose LIMIT precedes the
 * block, and that notice sharing the one `notice` field with the truncation guidance
 * and the untyped-literal notice. The service's own tests table the forms; these prove
 * the tool's wiring on both surfaces.
 * @module tests/tools/eurlex-query-sparql.trailing-values.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerConfig } from '@/config/server-config.js';
import { eurlex_query_sparql } from '@/mcp-server/tools/definitions/eurlex-query-sparql.tool.js';
import { initCellarSparqlService } from '@/services/cellar-sparql/cellar-sparql-service.js';
import { readCommonMark } from '../helpers/commonmark.js';

const PREFIXES =
  'PREFIX cdm: <http://publications.europa.eu/ontology/cdm#>\nPREFIX skos: <http://www.w3.org/2004/02/skos/core#>\nPREFIX xsd: <http://www.w3.org/2001/XMLSchema#>\n';
const W =
  'SELECT ?celex ?date WHERE { ?w cdm:resource_legal_id_celex ?celex . ?w cdm:work_date_document ?date }';
const BLOCK = 'VALUES ?celex { "32016R0679"^^xsd:string "31995L0046"^^xsd:string }';

const RECOVERY =
  'Move the VALUES block inside the WHERE group: the row cap adds a LIMIT, and CELLAR applies a LIMIT before a trailing VALUES block.';

/** `n` rows of the `W` projection. */
function celexRows(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    celex: { type: 'literal', value: `3201${i}R0001` },
    date: { type: 'literal', value: '2016-04-27' },
  }));
}

/** A fetch answering every request with `rows`; `bodies` holds each body sent. */
function stubCellar(rows: Record<string, unknown>[], vars = ['celex', 'date']) {
  const bodies: string[] = [];
  const fetchMock = vi.fn(async (_url: string, init: { body: string }) => {
    bodies.push(init.body);
    const payload = { head: { vars }, results: { bindings: rows } };
    return { ok: true, status: 200, text: async () => JSON.stringify(payload) };
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, bodies };
}

/** Every text block of a tool result's content[], joined. */
function contentText(result: { content: unknown[] }): string {
  return result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
}

/** The one `notice` a successful call carries, read from structuredContent. */
function noticeOf(result: { structuredContent?: unknown }): string | undefined {
  return (result.structuredContent as { notice?: string }).notice;
}

describe('eurlex_query_sparql trailing VALUES block (#239)', () => {
  beforeEach(() => {
    initCellarSparqlService({} as AppConfig, {} as StorageService, {
      cellarSparqlEndpoint: 'http://cellar.test/sparql',
      eurLexContentBaseUrl: 'http://content.test',
      sparqlQueryTimeoutMs: 5_000,
      maxSparqlResults: 100,
    } satisfies ServerConfig);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('refuses a trailing block with no LIMIT before sending it, on both surfaces', async () => {
    const { fetchMock } = stubCellar([]);

    const result = await runToolContract(eurlex_query_sparql, { sparql_query: `${W}\n${BLOCK}` });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    const { error } = result.structuredContent as {
      error: { code: number; message: string; data: Record<string, unknown> };
    };
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'trailing_values_without_limit',
        retryable: false,
        recovery: { hint: RECOVERY },
      },
    });
    const text = contentText(result);
    expect(text).toContain(error.message);
    expect(text).toContain(`Recovery: ${RECOVERY}`);
    expect(text).toContain('reason trailing_values_without_limit');
  });

  it.each([
    ['no rows', 0],
    ['rows', 2],
  ])(
    'answers a LIMIT before the block with %s and the notice, sending the query unchanged',
    async (_label, count) => {
      const query = `${W} LIMIT 100\n${BLOCK}`;
      const { bodies } = stubCellar(celexRows(count));

      const result = await runToolContract(eurlex_query_sparql, { sparql_query: query });

      expect(bodies).toEqual([`${PREFIXES}${query}`]);
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ total: count });
      expect(result.structuredContent).not.toHaveProperty('truncated');
      const notice = noticeOf(result) ?? '';
      expect(notice).toContain('before joining the VALUES block');
      expect(notice).toContain('Move the VALUES block inside the WHERE group');
      expect(contentText(result)).toContain(`> ${notice}`);
    },
  );

  it('lowers a LIMIT over the cap in place, before the block, and keeps the notice', async () => {
    const { bodies } = stubCellar(celexRows(2));

    const result = await runToolContract(eurlex_query_sparql, {
      sparql_query: `${W} LIMIT 500\n${BLOCK}`,
    });

    expect(bodies).toEqual([`${PREFIXES}${W} LIMIT 100\n${BLOCK}`]);
    expect(result.structuredContent).not.toHaveProperty('truncated');
    expect(noticeOf(result)).toContain('before joining the VALUES block');
  });

  it('carries the truncation guidance and the block notice in the one notice', async () => {
    stubCellar(celexRows(100));

    const result = await runToolContract(eurlex_query_sparql, {
      sparql_query: `${W} LIMIT 500\n${BLOCK}`,
    });

    expect(result.structuredContent).toMatchObject({ truncated: true, shown: 100, cap: 100 });
    const notice = noticeOf(result) ?? '';
    expect(notice).toContain('before joining the VALUES block');
    expect(notice).toMatch(/100-row cap is fixed/);
    expect(notice).toContain('OFFSET');
    expect(contentText(result)).toContain(`> ${notice}`);
  });

  it('carries the untyped-literal notice and the block notice in the one notice', async () => {
    stubCellar([], ['w']);

    const result = await runToolContract(eurlex_query_sparql, {
      sparql_query:
        'SELECT ?w WHERE { ?w cdm:resource_legal_id_celex "32016R0679" } LIMIT 10\nVALUES ?w { <urn:a> }',
    });

    const notice = noticeOf(result) ?? '';
    expect(notice).toContain('before joining the VALUES block');
    expect(notice).toContain('untyped string literal ("32016R0679")');
    expect(readCommonMark(contentText(result))).toBe(
      [
        '⟨heading_open⟩',
        'SPARQL Results (0 rows)',
        '⟨heading_close⟩',
        '⟨strong⟩Variables:⟨/strong⟩ w',
        '⟨em⟩No bindings returned.⟨/em⟩',
        '⟨blockquote_open⟩',
        notice,
        '⟨blockquote_close⟩',
      ].join('\n\n'),
    );
  });

  it.each([
    ['no rows', 0],
    ['rows', 2],
  ])(
    'carries no notice for a block inside the WHERE group answered with %s',
    async (_label, count) => {
      const query = `SELECT ?celex ?date WHERE { ${BLOCK} ?w cdm:resource_legal_id_celex ?celex . ?w cdm:work_date_document ?date }`;
      const { bodies } = stubCellar(celexRows(count));

      const result = await runToolContract(eurlex_query_sparql, { sparql_query: query });

      expect(bodies).toEqual([`${PREFIXES}${query}\nLIMIT 100`]);
      expect(result.structuredContent).not.toHaveProperty('notice');
      expect(contentText(result)).not.toContain('VALUES block');
    },
  );

  it('declares the refusal, the notice, and the rule on its surface', () => {
    expect(
      eurlex_query_sparql.errors?.find((e) => e.reason === 'trailing_values_without_limit'),
    ).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      recovery: RECOVERY,
      thrownBy: 'service',
    });
    const enrichment = eurlex_query_sparql.enrichment as Record<string, { description?: string }>;
    expect(enrichment.notice?.description).toMatch(/LIMIT precedes a VALUES block/);
    expect(enrichment.notice?.description).toMatch(/one notice carries each/);
    const guidance = eurlex_query_sparql.input.shape.sparql_query.description ?? '';
    expect(guidance).toContain('trailing_values_without_limit');
    expect(guidance).toMatch(/VALUES block inside the WHERE group/);
  });
});
