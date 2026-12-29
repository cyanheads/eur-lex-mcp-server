/**
 * @fileoverview Tests for eurlex_query_sparql tool.
 * @module tests/tools/eurlex-query-sparql.tool.test
 */

import type { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eurlex_query_sparql } from '@/mcp-server/tools/definitions/eurlex-query-sparql.tool.js';
import { readCommonMark } from '../helpers/commonmark.js';

// --- Service mock ---
// The tool reads the projected SELECT variables (head.vars) via queryWithVars,
// which returns { variables, bindings, limitEnforced } so the projection survives
// an empty set and the LIMIT-ceiling decision is observable. maxResults and
// timeoutMs mirror the real service's defaults (MAX_SPARQL_RESULTS,
// SPARQL_QUERY_TIMEOUT_MS).
const mockQueryWithVars = vi.fn();
vi.mock('@/services/cellar-sparql/cellar-sparql-service.js', () => ({
  getCellarSparqlService: () => ({
    queryWithVars: mockQueryWithVars,
    maxResults: 100,
    timeoutMs: 55_000,
  }),
}));

/** `n` binding rows shaped like a CELLAR `?work` projection. */
function workRows(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    work: { type: 'uri', value: `http://work/${i}` },
  }));
}

/** Every text block of a tool result's content[], joined. */
function contentText(result: { content: unknown[] }): string {
  return result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
}

/** The text of the first content[] block format() renders for `output`. */
function formatText(output: {
  bindings: Record<string, unknown>[];
  variables: string[];
  total: number;
}): string {
  return (eurlex_query_sparql.format!(output)[0] as { text: string }).text;
}

/** How a CommonMark parse reads one table cell holding `text`. */
function readCell(text: string): string {
  return `⟨td_open⟩\n\n${text}\n\n⟨td_close⟩`;
}

/** The error a handler call rejects with; fails the test if it resolves. */
async function rejectionOf(run: () => unknown): Promise<Error & { code?: number; data?: unknown }> {
  try {
    await run();
  } catch (error) {
    return error as Error & { code?: number; data?: unknown };
  }
  throw new Error('Expected the handler to reject');
}

describe('eurlex_query_sparql', () => {
  beforeEach(() => {
    mockQueryWithVars.mockReset();
  });

  // --- Happy paths ---

  it('returns bindings, variables, and total from a successful query', async () => {
    const ctx = createMockContext({ errors: eurlex_query_sparql.errors });
    mockQueryWithVars.mockResolvedValue({
      variables: ['work', 'celexNumber'],
      bindings: [
        {
          work: { type: 'uri', value: 'http://publications.europa.eu/resource/cellar/gdpr' },
          celexNumber: { type: 'literal', value: '32016R0679' },
        },
      ],
    });

    const input = eurlex_query_sparql.input.parse({
      sparql_query:
        'SELECT ?work ?celexNumber WHERE { ?work cdm:resource_legal_id_celex ?celexNumber . } LIMIT 1',
    });
    const result = await eurlex_query_sparql.handler(input, ctx);

    expect(result.total).toBe(1);
    expect(result.variables).toEqual(['work', 'celexNumber']);
    expect(result.bindings).toHaveLength(1);
  });

  // --- #23: projected variables survive an empty result set ---

  it('reports the projected SELECT variables even when the result set is empty', async () => {
    const ctx = createMockContext({ errors: eurlex_query_sparql.errors });
    // SPARQL 1.1 head.vars carries the projection regardless of binding count;
    // the old Object.keys(bindings[0]) approach dropped it on zero rows.
    mockQueryWithVars.mockResolvedValue({ variables: ['work', 'celex'], bindings: [] });

    const input = eurlex_query_sparql.input.parse({
      sparql_query:
        'SELECT ?work ?celex WHERE { ?work cdm:resource_legal_id_celex ?celex . FILTER(STR(?celex) = "NONEXISTENT") } LIMIT 5',
    });
    const result = await eurlex_query_sparql.handler(input, ctx);

    expect(result.total).toBe(0);
    expect(result.bindings).toHaveLength(0);
    expect(result.variables).toEqual(['work', 'celex']);
  });

  it('passes the query through to the service unchanged (service enforces LIMIT)', async () => {
    const ctx = createMockContext({ errors: eurlex_query_sparql.errors });
    mockQueryWithVars.mockResolvedValue({ variables: [], bindings: [] });

    const rawQuery = 'SELECT ?work WHERE { ?work cdm:resource_legal_id_celex ?celex . } LIMIT 200';
    const input = eurlex_query_sparql.input.parse({ sparql_query: rawQuery });
    await eurlex_query_sparql.handler(input, ctx);

    // Third arg is the per-call timeout: undefined here (no timeout_hint supplied).
    expect(mockQueryWithVars).toHaveBeenCalledWith(rawQuery, expect.anything(), undefined);
  });

  it('surfaces the projected variables from the service in query order', async () => {
    const ctx = createMockContext({ errors: eurlex_query_sparql.errors });
    mockQueryWithVars.mockResolvedValue({
      variables: ['work', 'celex', 'date'],
      bindings: [
        {
          work: { type: 'uri', value: 'http://publications.europa.eu/resource/cellar/gdpr' },
          celex: { type: 'literal', value: '32016R0679' },
          date: { type: 'literal', value: '2016-04-27' },
        },
      ],
    });

    const input = eurlex_query_sparql.input.parse({
      sparql_query:
        'SELECT ?work ?celex ?date WHERE { ?work cdm:resource_legal_id_celex ?celex . } LIMIT 1',
    });
    const result = await eurlex_query_sparql.handler(input, ctx);

    expect(result.variables).toEqual(['work', 'celex', 'date']);
    expect(result.total).toBe(1);
  });

  // --- Read-only guard (#9): reject non-SELECT queries before forwarding ---

  it('rejects DELETE WHERE locally with reason "not_read_only" and does not call the service', async () => {
    // runToolContract applies the declared recovery hint, as production does.
    const result = await runToolContract(eurlex_query_sparql, {
      sparql_query: 'DELETE WHERE { ?s ?p ?o }',
    });
    expect(result.isError).toBe(true);
    expect((result.structuredContent as { error?: unknown }).error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'not_read_only',
        recovery: { hint: expect.stringContaining('SELECT') },
      },
    });
    expect(mockQueryWithVars).not.toHaveBeenCalled();
  });

  it.each([
    'INSERT DATA { <urn:s> <urn:p> <urn:o> }',
    'DELETE DATA { <urn:s> <urn:p> <urn:o> }',
    'WITH <http://example.org/g> DELETE { ?s ?p ?o } WHERE { ?s ?p ?o }',
    'LOAD <http://example.org/data.rdf>',
    'CLEAR GRAPH <http://example.org/g>',
    'CREATE GRAPH <http://example.org/g>',
    'DROP GRAPH <http://example.org/g>',
    'COPY <http://example.org/a> TO <http://example.org/b>',
    'MOVE <http://example.org/a> TO <http://example.org/b>',
    'ADD <http://example.org/a> TO <http://example.org/b>',
  ])(
    'rejects a SPARQL Update as "not_read_only" without calling the service: %s',
    async (query) => {
      const ctx = createMockContext({ errors: eurlex_query_sparql.errors });

      const input = eurlex_query_sparql.input.parse({ sparql_query: query });
      await expect(eurlex_query_sparql.handler(input, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'not_read_only' },
      });
      expect(mockQueryWithVars).not.toHaveBeenCalled();
    },
  );

  it('names an Update keyword with the right article (#115)', async () => {
    const ctx = createMockContext({ errors: eurlex_query_sparql.errors });

    const input = eurlex_query_sparql.input.parse({
      sparql_query: 'INSERT DATA { <urn:s> <urn:p> <urn:o> }',
    });
    const error = await rejectionOf(() => eurlex_query_sparql.handler(input, ctx));
    expect(error.message).toContain('an INSERT');
    expect(error.message).not.toContain('a INSERT');
  });

  // --- #115: read-only query forms other than SELECT are unsupported, not updates ---

  it.each([
    ['ASK WHERE { ?w cdm:resource_legal_id_celex "32016R0679"^^xsd:string }', 'an ASK query'],
    ['CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }', 'a CONSTRUCT query'],
    ['DESCRIBE <http://publications.europa.eu/resource/cellar/gdpr>', 'a DESCRIBE query'],
    ['SELCT ?w WHERE { ?w ?p ?o }', 'a SELCT query'],
    ['# only a prologue\nPREFIX ex: <http://example.org/ns#>', 'no query keyword'],
  ])(
    'rejects %j as "unsupported_query_form" without calling the service',
    async (query, phrase) => {
      // runToolContract applies the declared recovery hint, as production does.
      const result = await runToolContract(eurlex_query_sparql, { sparql_query: query });
      expect(result.isError).toBe(true);
      const { error } = result.structuredContent as { error: { message: string } };
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'unsupported_query_form',
          recovery: { hint: expect.stringContaining('SELECT') },
        },
      });
      expect(error.message).toContain(phrase);
      expect(error.message).toContain('Rewrite it as SELECT');
      expect(mockQueryWithVars).not.toHaveBeenCalled();
    },
  );

  it('keeps ASK, CONSTRUCT, and DESCRIBE out of the not_read_only contract text (#115)', () => {
    const contract = eurlex_query_sparql.errors?.find((e) => e.reason === 'not_read_only');
    const text = `${contract?.when} ${contract?.recovery}`;
    for (const form of ['ASK', 'CONSTRUCT', 'DESCRIBE']) expect(text).not.toContain(form);
    expect(eurlex_query_sparql.errors?.map((e) => e.reason)).toContain('unsupported_query_form');
  });

  it('forwards the unsupported_query_form recovery to both surfaces (#115)', async () => {
    const recovery = eurlex_query_sparql.errors?.find(
      (e) => e.reason === 'unsupported_query_form',
    )?.recovery;

    const result = await runToolContract(eurlex_query_sparql, {
      sparql_query: 'ASK { ?w cdm:resource_legal_id_celex "32016R0679"^^xsd:string }',
    });

    expect(result.isError).toBe(true);
    const structured = result.structuredContent as {
      error?: { data?: { reason?: string; recovery?: { hint?: string } } };
    };
    expect(structured.error?.data?.reason).toBe('unsupported_query_form');
    expect(structured.error?.data?.recovery?.hint).toBe(recovery);
    expect(contentText(result)).toContain(recovery ?? '<missing>');
    expect(mockQueryWithVars).not.toHaveBeenCalled();
  });

  it('accepts a SELECT preceded by a leading comment and PREFIX declaration', async () => {
    const ctx = createMockContext({ errors: eurlex_query_sparql.errors });
    mockQueryWithVars.mockResolvedValue({
      variables: ['work'],
      bindings: [
        { work: { type: 'uri', value: 'http://publications.europa.eu/resource/cellar/gdpr' } },
      ],
    });

    const query =
      '# resolve GDPR\nPREFIX cdm: <http://publications.europa.eu/ontology/cdm#>\nSELECT ?work WHERE { ?work cdm:resource_legal_id_celex ?celex . } LIMIT 1';
    const input = eurlex_query_sparql.input.parse({ sparql_query: query });
    const result = await eurlex_query_sparql.handler(input, ctx);

    expect(result.total).toBe(1);
    expect(mockQueryWithVars).toHaveBeenCalledWith(query, expect.anything(), undefined);
  });

  // --- timeout_hint (#10): forwarded to the service as the per-call timeout ---

  it('forwards timeout_hint to the service as the per-call timeout', async () => {
    const ctx = createMockContext({ errors: eurlex_query_sparql.errors });
    mockQueryWithVars.mockResolvedValue({ variables: [], bindings: [] });

    const query = 'SELECT ?work WHERE { ?work cdm:resource_legal_id_celex ?celex . } LIMIT 1';
    const input = eurlex_query_sparql.input.parse({ sparql_query: query, timeout_hint: 5000 });
    await eurlex_query_sparql.handler(input, ctx);

    expect(mockQueryWithVars).toHaveBeenCalledWith(query, expect.anything(), 5000);
  });

  it('passes undefined as the per-call timeout when timeout_hint is absent', async () => {
    const ctx = createMockContext({ errors: eurlex_query_sparql.errors });
    mockQueryWithVars.mockResolvedValue({ variables: [], bindings: [] });

    const query = 'SELECT ?work WHERE { ?work cdm:resource_legal_id_celex ?celex . } LIMIT 1';
    const input = eurlex_query_sparql.input.parse({ sparql_query: query });
    await eurlex_query_sparql.handler(input, ctx);

    expect(mockQueryWithVars).toHaveBeenCalledWith(query, expect.anything(), undefined);
  });

  // --- Format ---

  it('format renders variable headers and binding rows as a markdown table', () => {
    const output = {
      bindings: [
        {
          work: { type: 'uri', value: 'http://publications.europa.eu/resource/cellar/gdpr' },
          celex: { type: 'literal', value: '32016R0679' },
        },
      ],
      variables: ['work', 'celex'],
      total: 1,
    };
    const blocks = eurlex_query_sparql.format!(output);
    expect(blocks[0]?.type).toBe('text');
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('work');
    expect(text).toContain('celex');
    expect(text).toContain('32016R0679');
    expect(text).toContain('1 rows');
  });

  it('format shows "No bindings returned" message when total is 0', () => {
    const output = { bindings: [], variables: [], total: 0 };
    const blocks = eurlex_query_sparql.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('No bindings returned');
  });

  it('format renders every row with no truncation note (#50)', () => {
    const output = { bindings: workRows(25), variables: ['work'], total: 25 };
    const blocks = eurlex_query_sparql.format!(output);
    const text = (blocks[0] as { text: string }).text;
    // The full page reaches content[] — including rows past the old 20-row cut.
    expect(text).toContain('http://work/0');
    expect(text).toContain('http://work/20');
    expect(text).toContain('http://work/24');
    // One table cell per binding. IRIs read back in angle brackets since #54 made
    // the cells term-aware.
    expect(
      readCommonMark(text).match(/⟨td_open⟩\n\n<http:\/\/work\/\d+>\n\n⟨td_close⟩/g),
    ).toHaveLength(25);
    // No truncation note — the text channel no longer drops rows.
    expect(text).not.toContain('Showing first');
  });

  // --- #54: content[] must carry the same SPARQL term data as structuredContent ---

  it('format marks IRI cells as IRIs, distinguishing them from literals', () => {
    const output = {
      bindings: [
        {
          work: { type: 'uri', value: 'http://publications.europa.eu/resource/cellar/gdpr' },
          celex: { type: 'literal', value: '32016R0679' },
        },
      ],
      variables: ['work', 'celex'],
      total: 1,
    };
    const read = readCommonMark(formatText(output));

    expect(read).toContain(readCell('<http://publications.europa.eu/resource/cellar/gdpr>'));
    expect(read).toContain(readCell('"32016R0679"'));
  });

  it('format renders the datatype of a typed literal', () => {
    // The live CELLAR shape for cdm:work_date_document.
    const output = {
      bindings: [
        {
          date: {
            type: 'literal',
            datatype: 'http://www.w3.org/2001/XMLSchema#date',
            value: '2016-04-27',
          },
        },
      ],
      variables: ['date'],
      total: 1,
    };
    const text = (eurlex_query_sparql.format!(output)[0] as { text: string }).text;

    // The xsd: prefix this tool auto-injects — not a bare, type-less value.
    expect(text).toContain('"2016-04-27"^^xsd:date');
  });

  it('format renders a non-XSD datatype as a full IRI rather than inventing a prefix', () => {
    const output = {
      bindings: [
        {
          v: { type: 'literal', datatype: 'http://example.org/custom#kind', value: 'x' },
        },
      ],
      variables: ['v'],
      total: 1,
    };
    expect(readCommonMark(formatText(output))).toContain(
      readCell('"x"^^<http://example.org/custom#kind>'),
    );
  });

  it('format renders the language tag of a language-tagged literal', () => {
    // The live CELLAR shape for skos:prefLabel.
    const output = {
      bindings: [{ label: { type: 'literal', 'xml:lang': 'en', value: 'protection of privacy' } }],
      variables: ['label'],
      total: 1,
    };
    const text = (eurlex_query_sparql.format!(output)[0] as { text: string }).text;

    expect(text).toContain('"protection of privacy"@en');
  });

  it('format renders a plain literal, a bnode, and an unbound OPTIONAL distinctly', () => {
    const output = {
      bindings: [
        {
          plain: { type: 'literal', value: 'bare' },
          anon: { type: 'bnode', value: 'b0' },
          // `missing` is absent entirely — an unbound OPTIONAL has no key at all.
        },
      ],
      variables: ['plain', 'anon', 'missing'],
      total: 1,
    };
    expect(readCommonMark(formatText(output))).toContain(
      [readCell('"bare"'), readCell('_:b0'), readCell('')].join('\n\n'),
    );
  });

  it('format escapes quotes and backslashes inside a lexical form', () => {
    const output = {
      bindings: [{ v: { type: 'literal', value: 'say "hi" \\ bye' } }],
      variables: ['v'],
      total: 1,
    };
    const text = (eurlex_query_sparql.format!(output)[0] as { text: string }).text;

    // Delimiters stay unambiguous — an embedded quote cannot close the literal.
    expect(text).toContain(String.raw`"say \\"hi\\" \\\\ bye"`);
  });

  it('format reads every term back in its SPARQL syntax through the GFM table', () => {
    const output = {
      bindings: [
        {
          iri: { type: 'uri', value: 'http://example.org/resource' },
          literal: {
            type: 'literal',
            value: 'a|b\r\n<tag>*bold*_under_`code` &copy; [link](url)',
          },
          typed: {
            type: 'literal',
            datatype: 'http://www.w3.org/2001/XMLSchema#string',
            value: 'say "hi" \\ bye',
          },
          lang: { type: 'literal', 'xml:lang': 'en', value: 'left|right\nnext' },
          blank: { type: 'bnode', value: 'node-1' },
          // `missing` stays unbound.
        },
      ],
      variables: ['iri', 'literal', 'typed', 'lang', 'blank', 'missing'],
      total: 1,
    };
    const before = structuredClone(output.bindings);

    const text = formatText(output);
    // One header, one delimiter, one body row: no line break escapes the table.
    expect(text.split('\n').filter((line) => line.startsWith('| '))).toHaveLength(3);

    // Six cells, each read back exactly: the lexical pipe, the CR LF and LF escapes,
    // and the Markdown-active text stay data, and the term syntax around them stays.
    expect(readCommonMark(text)).toContain(
      [
        readCell('<http://example.org/resource>'),
        readCell('"a|b\\r\\n<tag>*bold*_under_`code` &copy; [link](url)"'),
        readCell(String.raw`"say \"hi\" \\ bye"^^xsd:string`),
        readCell(String.raw`"left|right\nnext"@en`),
        readCell('_:node-1'),
        readCell(''),
      ].join('\n\n'),
    );
    expect(output.bindings).toEqual(before);
  });

  it('format keeps every row when rendering term metadata (#50 parity preserved)', () => {
    const bindings = Array.from({ length: 30 }, (_, i) => ({
      d: {
        type: 'literal',
        datatype: 'http://www.w3.org/2001/XMLSchema#date',
        value: `2016-01-${i}`,
      },
    }));
    const output = { bindings, variables: ['d'], total: 30 };
    const text = (eurlex_query_sparql.format!(output)[0] as { text: string }).text;

    // Term-awareness must not come at the cost of the row set #50 restored.
    expect(text.match(/\^\^xsd:date/g)).toHaveLength(30);
  });

  // --- #52: disclose when the server's LIMIT ceiling capped the result ---

  it('discloses truncation when the ceiling fired and filled', async () => {
    const ctx = createMockContext({ errors: eurlex_query_sparql.errors });
    // No user LIMIT → the server appended one and it filled exactly.
    mockQueryWithVars.mockResolvedValue({
      variables: ['work'],
      bindings: workRows(100),
      limitEnforced: true,
    });

    const input = eurlex_query_sparql.input.parse({
      sparql_query: 'SELECT ?work WHERE { ?work cdm:resource_legal_id_celex ?celex . }',
    });
    const result = await eurlex_query_sparql.handler(input, ctx);

    expect(result.total).toBe(100);
    expect(getEnrichment(ctx)).toMatchObject({ truncated: true, shown: 100, cap: 100 });
  });

  // --- #150: the truncation notice names the continuation that works ---

  it('names the ORDER BY + OFFSET continuation and the 10,000-row window on both surfaces (#150)', async () => {
    mockQueryWithVars.mockResolvedValue({
      variables: ['w', 'c'],
      bindings: workRows(100),
      limitEnforced: true,
    });

    const result = await runToolContract(eurlex_query_sparql, {
      sparql_query: 'SELECT ?w ?c WHERE { ?w cdm:resource_legal_id_celex ?c } LIMIT 500',
    });

    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured).toMatchObject({ truncated: true, shown: 100, cap: 100, total: 100 });
    const notice = structured.notice as string;
    expect(notice).toMatch(/100-row cap is fixed/);
    expect(notice).toContain('ORDER BY');
    expect(notice).toMatch(/OFFSET[^.]*by 100/);
    expect(notice).toContain('10,000');
    expect(notice).toContain('FILTER');
    expect(contentText(result)).toContain(notice);
    expect(JSON.stringify(structured)).not.toContain('Raise the cap');
    expect(contentText(result)).not.toContain('Raise the cap');
  });

  it.each([
    ['the ceiling fired without filling', workRows(76), true],
    ['the caller’s own LIMIT bound a full page', workRows(100), false],
  ])(
    'carries no truncation guidance when %s (#52, #150)',
    async (_label, bindings, limitEnforced) => {
      mockQueryWithVars.mockResolvedValue({ variables: ['work'], bindings, limitEnforced });

      const result = await runToolContract(eurlex_query_sparql, {
        sparql_query: 'SELECT ?work WHERE { ?work cdm:resource_legal_id_celex ?celex . } LIMIT 100',
      });

      expect(result.structuredContent).not.toHaveProperty('truncated');
      expect(result.structuredContent).not.toHaveProperty('notice');
      expect(contentText(result)).not.toMatch(/OFFSET|Raise the cap/);
    },
  );

  it('describes the continuation on the truncated and notice enrichment fields (#150)', () => {
    const shape = eurlex_query_sparql.enrichment as Record<string, { description?: string }>;
    expect(shape.truncated?.description).toMatch(/ORDER BY[^.]*OFFSET/);
    expect(shape.notice?.description).toMatch(/truncat/i);
    expect(shape.notice?.description).toMatch(/untyped-literal/i);
    expect(eurlex_query_sparql.input.shape.sparql_query.description).toMatch(/ORDER BY[^.]*OFFSET/);
  });

  it('does not disclose truncation when the ceiling fired but did not fill', async () => {
    const ctx = createMockContext({ errors: eurlex_query_sparql.errors });
    mockQueryWithVars.mockResolvedValue({
      variables: ['work'],
      bindings: workRows(76),
      limitEnforced: true,
    });

    const input = eurlex_query_sparql.input.parse({
      sparql_query: 'SELECT ?work WHERE { ?work cdm:work_date_document "2016-04-27"^^xsd:date . }',
    });
    await eurlex_query_sparql.handler(input, ctx);

    expect(getEnrichment(ctx).truncated).toBeUndefined();
  });

  it('does not disclose truncation when the caller own LIMIT returned a full page', async () => {
    // The ambiguity #52 exists to resolve: 100 rows, but the ceiling never fired,
    // so the caller's own LIMIT bound the result and nothing was truncated.
    const ctx = createMockContext({ errors: eurlex_query_sparql.errors });
    mockQueryWithVars.mockResolvedValue({
      variables: ['work'],
      bindings: workRows(100),
      limitEnforced: false,
    });

    const input = eurlex_query_sparql.input.parse({
      sparql_query: 'SELECT ?work WHERE { ?work cdm:resource_legal_id_celex ?celex . } LIMIT 100',
    });
    const result = await eurlex_query_sparql.handler(input, ctx);

    expect(result.total).toBe(100);
    expect(getEnrichment(ctx).truncated).toBeUndefined();
  });

  it('does not disclose truncation on an empty result set', async () => {
    const ctx = createMockContext({ errors: eurlex_query_sparql.errors });
    mockQueryWithVars.mockResolvedValue({
      variables: ['work'],
      bindings: [],
      limitEnforced: true,
    });

    const input = eurlex_query_sparql.input.parse({
      sparql_query: 'SELECT ?work WHERE { ?work cdm:resource_legal_id_celex ?celex . }',
    });
    await eurlex_query_sparql.handler(input, ctx);

    expect(getEnrichment(ctx).truncated).toBeUndefined();
  });

  it('does not disclose truncation when handed a count above the ceiling (defensive guard)', async () => {
    // Defense in depth: the service now bounds the outer result to the ceiling
    // regardless of subselect structure (#63), so a `limitEnforced` page can no
    // longer overshoot in practice. This asserts the tool's own guard holds even
    // if one ever did — an over-ceiling count must never emit the self-
    // contradicting pair `shown: 759, cap: 100`, which is why the disclosure
    // compares `===`, not `>=`.
    const ctx = createMockContext({ errors: eurlex_query_sparql.errors });
    mockQueryWithVars.mockResolvedValue({
      variables: ['work'],
      bindings: workRows(759),
      limitEnforced: true,
    });

    const input = eurlex_query_sparql.input.parse({
      sparql_query:
        'SELECT ?work ?c WHERE { { SELECT ?work WHERE { ?work cdm:resource_legal_id_celex ?x . } LIMIT 500 } ?work cdm:work_is_about_concept_eurovoc ?c . }',
    });
    await eurlex_query_sparql.handler(input, ctx);

    expect(getEnrichment(ctx).truncated).toBeUndefined();
  });

  it('teaches the typed CELEX triple, not the STR() scan, in its sparql_query guidance (#92)', () => {
    const guidance = eurlex_query_sparql.input.shape.sparql_query.description ?? '';
    expect(guidance).toContain('?work cdm:resource_legal_id_celex "32016R0679"^^xsd:string');
    expect(guidance).not.toContain('FILTER(STR(?celex) = "…")');
  });

  it('warns that FILTER equality against an untyped literal has the same trap', () => {
    const guidance = eurlex_query_sparql.input.shape.sparql_query.description ?? '';
    expect(guidance).toContain('FILTER(?celex = "…")');
  });

  // --- #115: zero rows from an untyped triple-object literal carry a notice ---

  describe('untyped triple-object literal notice (#115)', () => {
    const UNTYPED = 'SELECT ?w WHERE { ?w cdm:resource_legal_id_celex "32016R0679" }';

    it('returns zero rows with a notice on both surfaces, sending the query unchanged', async () => {
      mockQueryWithVars.mockResolvedValue({ variables: ['w'], bindings: [] });

      const result = await runToolContract(eurlex_query_sparql, { sparql_query: UNTYPED });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({ bindings: [], total: 0 });
      const notice = structured.notice as string;
      expect(notice).toContain('"32016R0679"');
      expect(notice).toContain('^^xsd:string');
      expect(notice).toContain('^^xsd:anyURI');
      expect(notice).toContain('@en');
      expect(contentText(result)).toContain(`> ${notice}`);
      // Byte-identical: the literal is named, never auto-typed.
      expect(mockQueryWithVars).toHaveBeenCalledWith(UNTYPED, expect.anything(), undefined);
    });

    it('carries no notice for the typed form, which returns its row', async () => {
      const ctx = createMockContext({ errors: eurlex_query_sparql.errors });
      mockQueryWithVars.mockResolvedValue({ variables: ['w'], bindings: workRows(1) });

      const input = eurlex_query_sparql.input.parse({
        sparql_query: 'SELECT ?w WHERE { ?w cdm:resource_legal_id_celex "32016R0679"^^xsd:string }',
      });
      const result = await eurlex_query_sparql.handler(input, ctx);

      expect(result.total).toBe(1);
      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it('carries no notice when an untyped-literal query returns rows', async () => {
      const ctx = createMockContext({ errors: eurlex_query_sparql.errors });
      mockQueryWithVars.mockResolvedValue({ variables: ['w'], bindings: workRows(2) });

      await eurlex_query_sparql.handler(
        eurlex_query_sparql.input.parse({ sparql_query: UNTYPED }),
        ctx,
      );

      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it.each([
      ['a typed literal', 'SELECT ?w WHERE { ?w cdm:resource_legal_id_celex "x"^^xsd:string }'],
      ['a language-tagged literal', 'SELECT ?c WHERE { ?c skos:prefLabel "data protection"@en }'],
      ['an IRI object', 'SELECT ?w WHERE { ?w cdm:work_cites_work <http://example.org/w> }'],
      [
        'a bif:contains phrase',
        'SELECT ?t WHERE { ?e cdm:expression_title ?t . ?t bif:contains "\'data protection\'" }',
      ],
      ['a function argument', 'SELECT ?l WHERE { ?c skos:prefLabel ?l . FILTER(LANG(?l) = "en") }'],
      [
        'FILTER equality',
        'SELECT ?w WHERE { ?w cdm:resource_legal_id_celex ?c . FILTER(?c = "32016R0679") }',
      ],
      [
        'text inside a comment',
        'SELECT ?w WHERE {\n  # ?w cdm:resource_legal_id_celex "32016R0679"\n  ?w cdm:resource_legal_id_celex ?c\n}',
      ],
      ['text inside an IRI', "SELECT ?w WHERE { ?w cdm:work_cites_work <urn:a'32016R0679'> }"],
      [
        'text inside another literal',
        'SELECT ?w WHERE { ?w cdm:p "cdm:q \\"32016R0679\\""^^xsd:string }',
      ],
      [
        'VALUES data',
        'SELECT ?c WHERE { VALUES ?c { "32016R0679" } ?w cdm:resource_legal_id_celex ?c }',
      ],
    ])('carries no notice on zero rows for %s', async (_label, query) => {
      const ctx = createMockContext({ errors: eurlex_query_sparql.errors });
      mockQueryWithVars.mockResolvedValue({ variables: ['w'], bindings: [] });

      await eurlex_query_sparql.handler(
        eurlex_query_sparql.input.parse({ sparql_query: query }),
        ctx,
      );

      expect(getEnrichment(ctx).notice).toBeUndefined();
    });

    it.each([
      ['a variable predicate', 'SELECT ?w WHERE { ?w ?p "32016R0679" }'],
      ['a full IRI predicate', 'SELECT ?w WHERE { ?w <http://example.org/p> "32016R0679" }'],
      ['a property path', 'SELECT ?w WHERE { ?w cdm:a/cdm:b "32016R0679" }'],
      ['an object list', 'SELECT ?w WHERE { ?w cdm:p "a"^^xsd:string, "32016R0679" }'],
      ['a predicate list', 'SELECT ?w WHERE { ?w cdm:p ?x ; cdm:q "32016R0679" . }'],
      ['a long literal', 'SELECT ?w WHERE { ?w cdm:p """32016R0679""" }'],
      ['a single-quoted literal', "SELECT ?w WHERE { ?w cdm:p '32016R0679' }"],
    ])('names the literal for %s', async (_label, query) => {
      const ctx = createMockContext({ errors: eurlex_query_sparql.errors });
      mockQueryWithVars.mockResolvedValue({ variables: ['w'], bindings: [] });

      await eurlex_query_sparql.handler(
        eurlex_query_sparql.input.parse({ sparql_query: query }),
        ctx,
      );

      expect(getEnrichment(ctx).notice).toContain('"32016R0679"');
    });

    it('counts further untyped literals and bounds the echoed one', async () => {
      const ctx = createMockContext({ errors: eurlex_query_sparql.errors });
      mockQueryWithVars.mockResolvedValue({ variables: ['w'], bindings: [] });
      const long = 'x'.repeat(300);

      await eurlex_query_sparql.handler(
        eurlex_query_sparql.input.parse({
          sparql_query: `SELECT ?w WHERE { ?w cdm:p "${long}" ; cdm:q "b" ; cdm:r "c" }`,
        }),
        ctx,
      );

      const notice = getEnrichment(ctx).notice as string;
      expect(notice).toContain(`"${'x'.repeat(100)}…" and 2 more`);
      expect(notice).not.toContain('x'.repeat(101));
    });
  });

  // --- #115: an underscore between two letters or digits is left bare ---

  it('leaves an intraword underscore unescaped in an identifier literal', () => {
    const text = formatText({
      bindings: [
        {
          c: {
            type: 'literal',
            datatype: 'http://www.w3.org/2001/XMLSchema#string',
            value: '72022L2555ROU_202405184',
          },
        },
      ],
      variables: ['c'],
      total: 1,
    });

    expect(text).toContain('| "72022L2555ROU_202405184"^^xsd:string |');
  });

  it.each([
    ['_x_', String.raw`"\_x\_"`],
    ['a_ b', String.raw`"a\_ b"`],
    ['a _b', String.raw`"a \_b"`],
    ['a__b', String.raw`"a\_\_b"`],
    ['é_ü 1_2', '"é_ü 1_2"'],
  ])('escapes an underscore unless both neighbours are letters or digits: %j', (value, cell) => {
    const text = formatText({
      bindings: [{ v: { type: 'literal', value } }],
      variables: ['v'],
      total: 1,
    });

    expect(text).toContain(`| ${cell} |`);
  });

  // --- content[] reads back as structuredContent carries it (add-tool 2.35) ---

  describe('Markdown round-trip of content[]', () => {
    type TermFixture = {
      type: 'uri' | 'bnode' | 'literal';
      value: string;
      datatype?: string;
      'xml:lang'?: string;
    };

    const XSD = 'http://www.w3.org/2001/XMLSchema#';

    /**
     * A term in the SPARQL syntax a table cell must read back as, written from the
     * SPARQL grammar rather than the tool: `<iri>`, `_:label`, and a quoted lexical
     * form with `\`, `"`, CR, and LF escaped, then `@lang` or `^^datatype`.
     */
    function sparqlSyntax(term: TermFixture | undefined): string {
      if (!term) return '';
      if (term.type === 'uri') return `<${term.value}>`;
      if (term.type === 'bnode') return `_:${term.value}`;
      const escapes: Record<string, string> = {
        '\\': '\\\\',
        '"': '\\"',
        '\r': '\\r',
        '\n': '\\n',
      };
      const lexical = `"${[...term.value].map((ch) => escapes[ch] ?? ch).join('')}"`;
      const lang = term['xml:lang'];
      if (lang) return `${lexical}@${lang}`;
      if (!term.datatype) return lexical;
      return term.datatype.startsWith(XSD)
        ? `${lexical}^^xsd:${term.datatype.slice(XSD.length)}`
        : `${lexical}^^<${term.datatype}>`;
    }

    /** How a CommonMark parse reads the whole format() text for this result. */
    function readBack(variables: string[], rows: (TermFixture | undefined)[][]): string {
      const cells = (tag: 'th' | 'td', values: string[]) =>
        values.flatMap((v) => [`⟨${tag}_open⟩`, v, `⟨${tag}_close⟩`]);
      return [
        '⟨heading_open⟩',
        `SPARQL Results (${rows.length} rows)`,
        '⟨heading_close⟩',
        `⟨strong⟩Variables:⟨/strong⟩ ${variables.join(', ')}`,
        '⟨table_open⟩',
        '⟨thead_open⟩',
        '⟨tr_open⟩',
        ...cells('th', variables),
        '⟨tr_close⟩',
        '⟨thead_close⟩',
        '⟨tbody_open⟩',
        ...rows.flatMap((row) => [
          '⟨tr_open⟩',
          ...cells('td', row.map(sparqlSyntax)),
          '⟨tr_close⟩',
        ]),
        '⟨tbody_close⟩',
        '⟨table_close⟩',
      ].join('\n\n');
    }

    /** format() over `rows`, one binding per row keyed by `variables`; an undefined term is unbound. */
    function render(variables: string[], rows: (TermFixture | undefined)[][]): string {
      const bindings = rows.map((row) =>
        Object.fromEntries(
          variables.flatMap((v, i) => (row[i] === undefined ? [] : [[v, row[i]]])),
        ),
      );
      return formatText({ bindings, variables, total: rows.length });
    }

    it('reads hostile variable names and every term shape back exactly', () => {
      const variables = ['_x_', 'a*b*', 'c|d', 'e`f`'];
      const rows: (TermFixture | undefined)[][] = [
        [
          { type: 'uri', value: 'http://example.org/a_b?q=<1>&amp;x|y' },
          { type: 'bnode', value: '*b0*' },
          { type: 'literal', value: '# head\n- item\n1. one | <b>x</b> [l](u) ~s~ \\' },
          undefined,
        ],
        [
          { type: 'literal', value: '*v*', 'xml:lang': 'en' },
          { type: 'literal', value: 'x', datatype: 'http://example.org/t_|<y>' },
          { type: 'literal', value: '2016-04-27', datatype: `${XSD}date` },
          { type: 'uri', value: 'http://x/line\nbreak' },
        ],
      ];

      expect(readCommonMark(render(variables, rows))).toBe(readBack(variables, rows));
    });

    it('keeps CELLAR identifiers copyable byte for byte', () => {
      const text = render(
        ['work', 'celex'],
        [
          [
            { type: 'uri', value: 'http://publications.europa.eu/resource/cellar/abc_def.0001' },
            { type: 'literal', value: '72022L2555ROU_202405184', datatype: `${XSD}string` },
          ],
        ],
      );

      expect(text).toContain(
        '| \\<http://publications.europa.eu/resource/cellar/abc_def.0001> | "72022L2555ROU_202405184"^^xsd:string |',
      );
    });

    describe('reads 3,000 random results over a hostile alphabet back exactly', () => {
      /** mulberry32: a seeded generator, so a failure replays from its seed. */
      let seed = 0x5eed_0192;
      const random = () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
      };
      const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
      /** Single characters plus the multi-character openers that form syntax only together. */
      const pieces = [
        ...'aZ9é_*`\\[]()|<>!#&;~-+=.:@"\' \t\n^{}/?%',
        '&amp;',
        '&#10;',
        '&#x41;',
        '<b>',
        '</i>',
        '<!--',
        '](',
        '```',
        '- ',
        '1. ',
        '# ',
        '\\|',
        '***',
        '__',
        '<a@b.io>',
        '<http://x>',
        '---',
        '===',
        ':-:',
      ];
      // Literals also carry CR, which their SPARQL escape keeps distinct from LF.
      const literalPieces = [...pieces, '\r', '\r\n'];
      const text = (from: readonly string[], max: number, min = 0) =>
        Array.from({ length: min + Math.floor(random() * (max - min + 1)) }, () => pick(from)).join(
          '',
        );
      const term = (): TermFixture | undefined => {
        switch (Math.floor(random() * 7)) {
          case 0:
            return;
          case 1:
            return { type: 'uri', value: text(pieces, 10) };
          case 2:
            return { type: 'bnode', value: text(pieces, 6, 1) };
          case 3:
            return { type: 'literal', value: text(literalPieces, 12) };
          case 4:
            return {
              type: 'literal',
              value: text(literalPieces, 8),
              'xml:lang': text(pieces, 4, 1),
            };
          case 5:
            return {
              type: 'literal',
              value: text(literalPieces, 8),
              datatype: `${XSD}${text(pieces, 4, 1)}`,
            };
          default:
            return {
              type: 'literal',
              value: text(literalPieces, 8),
              datatype: text(pieces, 10, 1),
            };
        }
      };

      // Draw one reproducible stream before splitting it into independent checks.
      const cases = Array.from({ length: 3_000 }, (_, i) => {
        // A SELECT head names each variable once, and a binding row keys on the name.
        const names = new Set<string>();
        const count = 1 + Math.floor(random() * 3);
        while (names.size < count) names.add(text(pieces, 6, 1));
        const variables = [...names];
        const rows = Array.from({ length: 1 + Math.floor(random() * 2) }, () =>
          variables.map(term),
        );
        return { i, variables, rows };
      });
      for (let start = 0; start < cases.length; start += 300) {
        const batch = cases.slice(start, start + 300);
        it(`round-trips results ${start + 1}–${start + batch.length}`, () => {
          for (const { i, variables, rows } of batch) {
            const markdown = render(variables, rows);
            expect(readCommonMark(markdown), `Result ${i + 1}`).toBe(readBack(variables, rows));
          }
        });
      }
    });

    it('reads the untyped-literal notice back as structuredContent carries it', async () => {
      mockQueryWithVars.mockResolvedValue({ variables: ['w'], bindings: [] });

      const result = await runToolContract(eurlex_query_sparql, {
        sparql_query: 'SELECT ?w WHERE { ?w cdm:p "*a* [x](y) <b>z</b>\n- item" }',
      });

      const notice = (result.structuredContent as { notice: string }).notice;
      expect(notice).toContain('"*a* [x](y) <b>z</b>\n- item"');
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
  });
});

// --- #194: `query`, the SPARQL protocol's own name for sparql_query ---

describe('eurlex_query_sparql input aliases (#194)', () => {
  const QUERY = 'SELECT ?work WHERE { ?work cdm:resource_legal_id_celex "32016R0679"^^xsd:string }';

  beforeEach(() => {
    mockQueryWithVars.mockReset();
    mockQueryWithVars.mockResolvedValue({
      variables: ['work'],
      bindings: workRows(1),
      limitEnforced: true,
    });
  });

  /** Call the tool with arguments as a client sends them, keys the schema omits included. */
  function callTool(args: Record<string, unknown>) {
    return runToolContract(eurlex_query_sparql, args as z.input<typeof eurlex_query_sparql.input>);
  }

  it('serves query as sparql_query: the same query, timeout, rows, and content[]', async () => {
    const viaTarget = await callTool({ sparql_query: QUERY, timeout_hint: 20000 });
    const targetCall = mockQueryWithVars.mock.calls[0];
    mockQueryWithVars.mockClear();

    const viaQuery = await callTool({ query: QUERY, timeout_hint: 20000 });

    expect(viaQuery.isError).toBeFalsy();
    expect(viaQuery.structuredContent).toMatchObject({ variables: ['work'], total: 1 });
    expect(viaQuery.structuredContent).toStrictEqual(viaTarget.structuredContent);
    expect(viaQuery.content).toStrictEqual(viaTarget.content);
    expect(mockQueryWithVars).toHaveBeenCalledTimes(1);
    const queryCall = mockQueryWithVars.mock.calls[0];
    expect([queryCall?.[0], queryCall?.[2]]).toStrictEqual([QUERY, 20000]);
    expect([queryCall?.[0], queryCall?.[2]]).toStrictEqual([targetCall?.[0], targetCall?.[2]]);
  });

  it('rejects query sent beside sparql_query with the alias hint, before any CELLAR request', async () => {
    const result = await callTool({ sparql_query: QUERY, query: QUERY });

    expect(result.isError).toBe(true);
    expect((result.structuredContent as { error: { code: number } }).error.code).toBe(
      JsonRpcErrorCode.InvalidParams,
    );
    expect(contentText(result)).toContain(
      'query is an alias of sparql_query; send one of them, not both.',
    );
    expect(mockQueryWithVars).not.toHaveBeenCalled();
  });
});

// --- #177: a higher timeout_hint is offered only when one is accepted ---

describe('eurlex_query_sparql sparql_timeout recovery (#177)', () => {
  const CONTRACT = eurlex_query_sparql.errors?.find((e) => e.reason === 'sparql_timeout')?.recovery;
  const QUERY = 'SELECT ?work WHERE { ?work ?p ?o }';

  beforeEach(() => {
    mockQueryWithVars.mockReset();
    mockQueryWithVars.mockRejectedValue(
      serviceUnavailable('CELLAR SPARQL request exceeded the 1000 ms client timeout', {
        reason: 'sparql_timeout',
        retryable: true,
      }),
    );
  });

  it.each([
    [
      'a timeout_hint below the most accepted',
      1000,
      ' Raising timeout_hint above the 1000 ms in effect, up to 55000, gives a query that ran past its timeout longer.',
    ],
    ['the most timeout_hint accepts', 55000, ''],
    ['no timeout_hint, under the 55000 ms default', undefined, ''],
  ])('answers %s', async (_label, timeout_hint, alternative) => {
    const result = await runToolContract(eurlex_query_sparql, {
      sparql_query: QUERY,
      timeout_hint,
    });

    expect(result.isError).toBe(true);
    const data = (
      result.structuredContent as {
        error: { data: { reason: string; retryable?: boolean; recovery?: { hint?: string } } };
      }
    ).error.data;
    expect(data).toMatchObject({ reason: 'sparql_timeout', retryable: true });
    expect(data.recovery?.hint).toBe(`${CONTRACT}${alternative}`);
    const text = contentText(result);
    expect(text).toContain(`Recovery: ${CONTRACT}${alternative}`);
    expect(text.trimEnd().endsWith('(reason sparql_timeout · retryable)')).toBe(true);
  });

  it('never offers timeout_hint in the hint every caller receives', () => {
    expect(CONTRACT).not.toContain('timeout_hint');
  });
});
