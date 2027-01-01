/**
 * @fileoverview Tests for eurlex_lookup_celex tool.
 * @module tests/tools/eurlex-lookup-celex.tool.test
 */

import type { z } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eurlex_lookup_celex } from '@/mcp-server/tools/definitions/eurlex-lookup-celex.tool.js';
import { escapeSparqlLiteral } from '@/services/cellar-sparql/eli-resolution.js';
import {
  CELEX_WORKS,
  CELLAR,
  canonicalWork,
  celexWorkRows,
  fixtureWork,
} from '../fixtures/cellar-works.js';
import { readCommonMark } from '../helpers/commonmark.js';
import { bestCpuMs, CPU_TIMED_TEST_TIMEOUT_MS } from '../helpers/cpu-time.js';

// --- Service mock ---
const mockQuery = vi.fn();
const mockFetchIdentifiersNotice = vi.fn();
vi.mock('@/services/cellar-sparql/cellar-sparql-service.js', () => ({
  getCellarSparqlService: () => ({ query: mockQuery }),
  CellarSparqlService: {
    bindingValue: (binding: Record<string, { value?: string }> | undefined, field: string) =>
      binding?.[field]?.value,
    parseBoolean: (lexical: string | undefined) =>
      lexical === '1' ? true : lexical === '0' ? false : undefined,
  },
}));
vi.mock('@/services/eurlex-content/eurlex-content-service.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getEurLexContentService: () => ({
    fetchIdentifiersNotice: mockFetchIdentifiersNotice,
  }),
}));

/**
 * A lookup row. `canonical` binds `?canonicalAlias`, as CELLAR does on the work that
 * is `owl:sameAs` the CELEX's alias IRI.
 */
function makeBinding(
  celex: string,
  opts: { workUri?: string; type?: string; date?: string; ecli?: string; canonical?: boolean } = {},
): Record<string, { type: string; value: string }> {
  return {
    celexNumber: { type: 'literal', value: celex },
    work: {
      type: 'uri',
      value: opts.workUri ?? `http://publications.europa.eu/resource/cellar/${celex}`,
    },
    ...(opts.type ? { type: { type: 'uri', value: opts.type } } : {}),
    ...(opts.date ? { date: { type: 'literal', value: opts.date } } : {}),
    ...(opts.ecli ? { ecli: { type: 'literal', value: opts.ecli } } : {}),
    ...(opts.canonical
      ? {
          canonicalAlias: {
            type: 'uri',
            value: `http://publications.europa.eu/resource/celex/${celex}`,
          },
        }
      : {}),
  };
}

const RESOURCE_TYPE = 'http://publications.europa.eu/resource/authority/resource-type/';

/** Call the tool with arguments as a client sends them, keys the schema omits included. */
const callTool = (args: Record<string, unknown>) =>
  runToolContract(eurlex_lookup_celex, args as z.input<typeof eurlex_lookup_celex.input>);
const sentQueries = () => mockQuery.mock.calls.map((c) => c[0] as string);
const contentText = (result: { content: unknown[] }) =>
  result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

describe('eurlex_lookup_celex', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockFetchIdentifiersNotice.mockReset();
    mockFetchIdentifiersNotice.mockResolvedValue({ kind: 'not_found' });
  });

  // --- Happy paths ---

  it('resolves a CELEX number to a work', async () => {
    const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
    mockQuery.mockResolvedValue([
      makeBinding('32016R0679', {
        type: 'http://publications.europa.eu/resource/authority/resource-type/REG',
        date: '2016-04-27',
      }),
    ]);

    const input = eurlex_lookup_celex.input.parse({ identifier: '32016R0679' });
    const result = await eurlex_lookup_celex.handler(input, ctx);

    expect(result.found).toBe(true);
    expect(result.celex_number).toBe('32016R0679');
    expect(result.date).toBe('2016-04-27');
  });

  it('reads CELLAR’s undated placeholder as no date on both surfaces (#184)', async () => {
    mockQuery.mockResolvedValue([
      makeBinding('71995L0046BEL_101325', { date: '1001-01-01', canonical: true }),
    ]);

    const result = await runToolContract(eurlex_lookup_celex, {
      identifier: '71995L0046BEL_101325',
    });

    expect(result.isError).toBeFalsy();
    const structured = eurlex_lookup_celex.output.parse(result.structuredContent);
    expect(structured).toMatchObject({ found: true, celex_number: '71995L0046BEL_101325' });
    expect(structured.date).toBeUndefined();
    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('**CELEX:**');
    expect(text).not.toContain('**Date:**');
    expect(text).not.toContain('1001-01-01');
  });

  describe('resource_type label (#58)', () => {
    it('resolves a mapped CDM resource-type URI to its label on both surfaces', async () => {
      const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
      mockQuery.mockResolvedValue([
        makeBinding('32016R0679', {
          type: 'http://publications.europa.eu/resource/authority/resource-type/REG',
        }),
      ]);

      const input = eurlex_lookup_celex.input.parse({ identifier: '32016R0679' });
      const result = await eurlex_lookup_celex.handler(input, ctx);

      expect(result.resource_type).toBe('Regulation');
      const text = (eurlex_lookup_celex.format!(result)[0] as { text: string }).text;
      expect(text).toContain('**Type:** Regulation');
      expect(text).not.toContain('resource-type/REG');
    });

    it('labels a consolidated text rather than exposing its authority code (#86)', async () => {
      const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
      mockQuery.mockResolvedValue([
        makeBinding('02016R0679-20160504', {
          type: 'http://publications.europa.eu/resource/authority/resource-type/CONS_TEXT',
        }),
      ]);

      const input = eurlex_lookup_celex.input.parse({ identifier: '02016R0679-20160504' });
      const result = await eurlex_lookup_celex.handler(input, ctx);

      // CONS_TEXT is what every consolidated CELEX resolves to, so the raw code was
      // the common answer here, not a long-tail one.
      expect(result.resource_type).toBe('Consolidated Text');
      expect(result.resource_type).not.toBe('CONS_TEXT');
    });

    it('falls back to the authority code for an unmapped resource-type URI', async () => {
      const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
      // A type CELLAR adds after the label map was written (fabricated here) keeps
      // its code, so an unlabelled type still resolves to something.
      mockQuery.mockResolvedValue([
        makeBinding('32015B0367', {
          type: 'http://publications.europa.eu/resource/authority/resource-type/NEW_TYPE_2099',
        }),
      ]);

      const input = eurlex_lookup_celex.input.parse({ identifier: '32015B0367' });
      const result = await eurlex_lookup_celex.handler(input, ctx);

      expect(result.resource_type).toBe('NEW_TYPE_2099');
    });

    it('omits resource_type when the work carries none', async () => {
      const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
      mockQuery.mockResolvedValue([makeBinding('32016R0679')]);

      const input = eurlex_lookup_celex.input.parse({ identifier: '32016R0679' });
      const result = await eurlex_lookup_celex.handler(input, ctx);

      expect(result.resource_type).toBeUndefined();
      expect((eurlex_lookup_celex.format!(result)[0] as { text: string }).text).not.toContain(
        '**Type:**',
      );
    });
  });

  it('auto-detects CELEX format when identifier_type is "auto"', async () => {
    const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
    mockQuery.mockResolvedValue([makeBinding('32016R0679')]);

    const input = eurlex_lookup_celex.input.parse({
      identifier: '32016R0679',
      identifier_type: 'auto',
    });
    const result = await eurlex_lookup_celex.handler(input, ctx);

    expect(result.found).toBe(true);
    // Auto-detected as celex; SPARQL should filter by exact CELEX string
    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    expect(sparql).toContain('32016R0679');
  });

  it('resolves an ELI URI to the same work and CELEX as the CELEX lookup', async () => {
    const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
    const gdprWork =
      'http://publications.europa.eu/resource/cellar/3e485e15-11bd-11e6-ba9a-01aa75ed71a1';
    mockQuery.mockResolvedValue([
      makeBinding('32016R0679', {
        workUri: gdprWork,
        type: 'http://publications.europa.eu/resource/authority/resource-type/REG',
        date: '2016-04-27',
      }),
    ]);

    const input = eurlex_lookup_celex.input.parse({
      identifier: 'http://data.europa.eu/eli/reg/2016/679/oj',
      identifier_type: 'auto',
    });
    const result = await eurlex_lookup_celex.handler(input, ctx);

    // Auto-detected as ELI; resolves to GDPR's canonical work + CELEX.
    expect(result.found).toBe(true);
    expect(result.work_uri).toBe(gdprWork);
    expect(result.celex_number).toBe('32016R0679');

    // ELI branch exact-matches cdm:resource_legal_eli as an xsd:anyURI literal,
    // not the old broken work-URI substring scan.
    const sparql = mockQuery.mock.calls[0]?.[0] as string;
    expect(sparql).toContain('cdm:resource_legal_eli');
    expect(sparql).toContain('"http://data.europa.eu/eli/reg/2016/679/oj"^^xsd:anyURI');
    expect(sparql).not.toContain('CONTAINS(STR(?work)');
  });

  it('resolves a bare work-level ELI by retrying with /oj, one-to-one to the same work', async () => {
    const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
    const gdprWork =
      'http://publications.europa.eu/resource/cellar/3e485e15-11bd-11e6-ba9a-01aa75ed71a1';
    // CELLAR stores only the /oj manifestation literal: the bare work-level ELI
    // misses (first call), the /oj retry resolves the single work (second call).
    mockQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([
      makeBinding('32016R0679', {
        workUri: gdprWork,
        type: 'http://publications.europa.eu/resource/authority/resource-type/REG',
        date: '2016-04-27',
      }),
    ]);

    const input = eurlex_lookup_celex.input.parse({
      identifier: 'http://data.europa.eu/eli/reg/2016/679',
      identifier_type: 'auto',
    });
    const result = await eurlex_lookup_celex.handler(input, ctx);

    // Resolves to GDPR's canonical work + CELEX via the /oj normalization.
    expect(result.found).toBe(true);
    expect(result.work_uri).toBe(gdprWork);
    expect(result.celex_number).toBe('32016R0679');

    // Exactly two queries: bare exact-match (miss), then the /oj retry.
    expect(mockQuery).toHaveBeenCalledTimes(2);
    const firstSparql = mockQuery.mock.calls[0]?.[0] as string;
    const retrySparql = mockQuery.mock.calls[1]?.[0] as string;
    expect(firstSparql).toContain('"http://data.europa.eu/eli/reg/2016/679"^^xsd:anyURI');
    // The retry is an exact-match on the specific /oj literal — the same
    // one-to-one mechanism as a direct ELI lookup, never a substring scan.
    expect(retrySparql).toContain('"http://data.europa.eu/eli/reg/2016/679/oj"^^xsd:anyURI');
    expect(retrySparql).toContain('cdm:resource_legal_eli');
    expect(retrySparql).not.toContain('CONTAINS');
  });

  it('handles sparse binding (no type or date)', async () => {
    const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
    mockQuery.mockResolvedValue([makeBinding('32016R0679')]);

    const input = eurlex_lookup_celex.input.parse({ identifier: '32016R0679' });
    const result = await eurlex_lookup_celex.handler(input, ctx);

    expect(result.found).toBe(true);
    expect(result.resource_type).toBeUndefined();
    expect(result.date).toBeUndefined();
  });

  // --- Error contract: ambiguous_identifier ---

  it('throws ctx.fail("ambiguous_identifier") for unrecognized format with auto-detection', async () => {
    const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });

    // This string matches neither CELEX nor ELI patterns
    const input = eurlex_lookup_celex.input.parse({
      identifier: 'completely-unrecognized-identifier-string',
      identifier_type: 'auto',
    });
    await expect(eurlex_lookup_celex.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'ambiguous_identifier' },
    });
    // Should not have called the SPARQL service
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('bounds the identifier the ambiguous_identifier message echoes (#135)', async () => {
    const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
    const identifier = `x ${'y'.repeat(50_000)}`;

    await expect(
      eurlex_lookup_celex.handler(eurlex_lookup_celex.input.parse({ identifier }), ctx),
    ).rejects.toMatchObject({
      data: { reason: 'ambiguous_identifier' },
      message: `Cannot determine format of identifier: ${identifier.slice(0, 100)}…`,
    });
  });

  it('no longer advertises the "oj" identifier_type — the enum rejects it', () => {
    expect(() =>
      eurlex_lookup_celex.input.parse({ identifier: 'OJ L 119', identifier_type: 'oj' }),
    ).toThrow();
  });

  // --- #143: identifier_type case and separator variants ---

  it.each([
    ['CELEX', 'celex'],
    ['Eli', 'eli'],
    [' ECLI ', 'ecli'],
    ['AUTO', 'auto'],
  ])('serves identifier_type %j as %s (#143)', (value, member) => {
    expect(
      eurlex_lookup_celex.input.parse({ identifier: '32016R0679', identifier_type: value })
        .identifier_type,
    ).toBe(member);
  });

  it('forces the CELEX branch for identifier_type "CELEX" (#143)', async () => {
    // Under auto this citation resolves to 32016R0679; forced, it is read as a CELEX.
    mockQuery.mockImplementation(async (q: string) =>
      q.includes('"32016R0679"^^xsd:string')
        ? [makeBinding('32016R0679', { canonical: true })]
        : [],
    );
    const result = await runToolContract(eurlex_lookup_celex, {
      identifier: 'Regulation (EU) 2016/679',
      identifier_type: 'CELEX',
    });
    expect(result.structuredContent).toMatchObject({ found: false });
    expect((result.structuredContent as { notice?: string }).notice).toContain(
      'No CELLAR work matches CELEX REGULATION (EU) 2016/679 (parsed from "Regulation (EU) 2016/679")',
    );
  });

  it('keeps the auto default and the enum rejection (#143)', () => {
    expect(eurlex_lookup_celex.input.parse({ identifier: 'x' }).identifier_type).toBe('auto');
    const result = eurlex_lookup_celex.input.safeParse({ identifier: 'x', identifier_type: 'url' });
    expect(result.error?.issues[0]?.message).toBe(
      'Invalid option: expected one of "celex"|"eli"|"ecli"|"national_file_number"|"auto"',
    );
  });

  // --- #22: well-formed-but-nonexistent identifiers return found: false (no throw) ---

  it('returns found: false (no throw) when a well-formed CELEX resolves to no work', async () => {
    const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
    mockQuery.mockResolvedValue([]);

    const input = eurlex_lookup_celex.input.parse({ identifier: '32016R9999' });
    const result = await eurlex_lookup_celex.handler(input, ctx);

    expect(result.found).toBe(false);
    expect(result.work_uri).toBeUndefined();
    expect(result.celex_number).toBeUndefined();
  });

  it('returns found: false for an ELI that resolves to no work', async () => {
    const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
    mockQuery.mockResolvedValue([]);

    const input = eurlex_lookup_celex.input.parse({
      identifier: 'http://data.europa.eu/eli/reg/9999/99999/oj',
      identifier_type: 'eli',
    });
    const result = await eurlex_lookup_celex.handler(input, ctx);
    expect(result.found).toBe(false);
  });

  it('does not retry a manifestation-suffixed ELI — found: false without a fallback query', async () => {
    const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
    mockQuery.mockResolvedValue([]);

    // A consolidated-version ELI (/YYYY-MM-DD) is not bare work-level: if it
    // misses, the lookup must NOT silently resolve the original /oj act instead.
    const input = eurlex_lookup_celex.input.parse({
      identifier: 'http://data.europa.eu/eli/reg/2016/679/2018-05-25',
      identifier_type: 'eli',
    });
    const result = await eurlex_lookup_celex.handler(input, ctx);
    expect(result.found).toBe(false);
    // Single query — the /oj retry never fired for a manifestation-suffixed ELI.
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it('returns found: false when a bare work-level ELI has no matching act (after /oj retry)', async () => {
    const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
    mockQuery.mockResolvedValue([]);

    const input = eurlex_lookup_celex.input.parse({
      identifier: 'http://data.europa.eu/eli/reg/9999/99999',
      identifier_type: 'eli',
    });
    const result = await eurlex_lookup_celex.handler(input, ctx);
    expect(result.found).toBe(false);
    // The /oj retry fired (bare work-level) but also missed — never fabricates a match.
    expect(mockQuery).toHaveBeenCalledTimes(2);
  });

  describe('#196 a CELEX one numbering convention away from a held CELEX', () => {
    type Row = Record<string, { type: string; value: string }>;
    const literal = (value: string) => ({ type: 'literal', value });

    /** A base act's row in the held-versions query: each version as `date|CELEX`. */
    const baseRow = (celex: string, versions: { current?: string; inEffect?: string }): Row => ({
      baseCelex: literal(celex),
      baseWorkUri: literal(`${CELLAR}${celex}`),
      carriesCore: literal('1'),
      ...(versions.current ? { current: literal(versions.current) } : {}),
      ...(versions.inEffect ? { inEffect: literal(versions.inEffect) } : {}),
    });

    /**
     * CELLAR answering the held-forms query with the CELEX of `held` it lists and the
     * base-act query with `bases`; every lookup query misses.
     */
    const routeMiss = ({ held = [], bases = [] }: { held?: string[]; bases?: Row[] }) =>
      mockQuery.mockImplementation(async (q: string) => {
        if (q.includes('VALUES ?heldCelex')) {
          return held
            .filter((c) => q.includes(`"${c}"^^xsd:string`))
            .map((c) => ({ heldCelex: literal(c) }));
        }
        if (q.includes('VALUES ?baseCelex')) return bases;
        return [];
      });

    const heldQueries = () =>
      mockQuery.mock.calls
        .map((c) => c[0] as string)
        .filter((q) => q.includes('VALUES ?heldCelex') || q.includes('VALUES ?baseCelex'));

    const lookup = async (identifier: string) => {
      const response = await runToolContract(eurlex_lookup_celex, { identifier });
      const text = response.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      return { response, text, structured: response.structuredContent as Record<string, unknown> };
    };

    const MISS_ADVICE =
      'A CELEX reads {sector}{year}{type}{number} (e.g. 32016R0679); an OJ citation resolves when it names its act type and year (e.g. "Regulation (EU) 2016/679"). To find the act by title words or a partial CELEX, use eurlex_search_documents with keyword.';
    const ONE = 'Pass that CELEX here or to eurlex_get_document.';
    const SEVERAL = 'Pass the CELEX of the one you want here or to eurlex_get_document.';

    it.each([
      [
        '02014R0833',
        { bases: [baseRow('32014R0833', { current: '2026-07-24|02014R0833-20260724' })] },
        `CELLAR holds 02014R0833-20260724, the current consolidated version of 32014R0833. ${ONE}`,
      ],
      [
        '02006R1907-20260101',
        {
          bases: [
            baseRow('32006R1907', {
              current: '2026-06-22|02006R1907-20260622',
              inEffect: '2025-10-23|02006R1907-20251023',
            }),
          ],
        },
        `CELLAR holds 02006R1907-20251023, the consolidated version of 32006R1907 in effect on 2026-01-01, and 02006R1907-20260622, its current one. ${SEVERAL}`,
      ],
      [
        '52026AG0012',
        { held: ['52026AG0012(01)', '52026AG0012(02)'] },
        `CELLAR holds 52026AG0012(01) and 52026AG0012(02). ${SEVERAL}`,
      ],
      ['62009CJ0197(01)', { held: ['62009CJ0197'] }, `CELLAR holds 62009CJ0197. ${ONE}`],
      ['32023R138', { held: ['32023R0138'] }, `CELLAR holds 32023R0138. ${ONE}`],
      ['12016E35', { held: ['12016E035'] }, `CELLAR holds 12016E035. ${ONE}`],
    ])(
      'keeps found: false for %s and names what CELLAR holds in the notice on both surfaces',
      async (identifier, cellar, named) => {
        routeMiss(cellar);
        const { response, text, structured } = await lookup(identifier);
        expect(response.isError).toBeFalsy();
        const notice = `No CELLAR work matches CELEX ${identifier}. ${named}`;
        expect(structured).toEqual({ found: false, notice });
        expect(readCommonMark(text)).toContain(notice);
        expect(heldQueries()).toHaveLength(1);
      },
    );

    it('keeps the notice of a CELEX whose forms CELLAR does not hold', async () => {
      routeMiss({});
      const { structured } = await lookup('52026AG9999');
      expect(structured).toEqual({
        found: false,
        notice: `No CELLAR work matches CELEX 52026AG9999. ${MISS_ADVICE}`,
      });
    });

    it('says the forms went unchecked when CELLAR does not answer the held-CELEX query', async () => {
      routeMiss({});
      mockQuery.mockImplementation(async (q: string) => {
        if (q.includes('VALUES ?heldCelex')) {
          throw serviceUnavailable('CELLAR SPARQL queries ran past the time budget', {
            reason: 'sparql_timeout',
            retryable: true,
          });
        }
        return [];
      });
      const { response, structured } = await lookup('52026AG0012');
      expect(response.isError).toBeFalsy();
      expect(structured).toEqual({
        found: false,
        notice: `No CELLAR work matches CELEX 52026AG0012. ${MISS_ADVICE} CELLAR did not answer whether it holds a CELEX one numbering convention away; call again to check.`,
      });
    });

    it.each([
      ['a CELEX year past next year', '043443136', 'CELEX 043443136'],
      ['a consolidated CELEX dated past next year', '02099R9999', 'CELEX 02099R9999'],
      ['an ECLI', 'ECLI:EU:C:2099:1', 'ECLI ECLI:EU:C:2099:1'],
      [
        'an ELI',
        'http://data.europa.eu/eli/reg/2026/12/oj',
        'ELI http://data.europa.eu/eli/reg/2026/12/oj',
      ],
    ])('sends no held-CELEX query for the miss of %s', async (_label, identifier, tried) => {
      routeMiss({ held: ['52026AG0012(01)'] });
      const { structured } = await lookup(identifier);
      expect(structured).toEqual({
        found: false,
        notice: `No CELLAR work matches ${tried}. ${MISS_ADVICE}`,
      });
      expect(heldQueries()).toEqual([]);
    });
  });

  // --- Format ---

  it('format renders found, celex, work_uri, type, and date', () => {
    const output = {
      found: true,
      work_uri: 'http://publications.europa.eu/resource/cellar/gdpr',
      celex_number: '32016R0679',
      resource_type: 'Regulation',
      date: '2016-04-27',
    };
    const blocks = eurlex_lookup_celex.format!(output);
    expect(blocks[0]?.type).toBe('text');
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('32016R0679');
    expect(text).toContain('2016-04-27');
    expect(text).toContain('Regulation');
  });

  it('format renders found flag with sparse output (no optional fields)', () => {
    const output = { found: true };
    const blocks = eurlex_lookup_celex.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('**Found:** true');
  });

  it('format renders found: false for a well-formed-but-nonexistent identifier', () => {
    const blocks = eurlex_lookup_celex.format!({ found: false });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('**Found:** false');
  });

  describe('national decisions (#335)', () => {
    it('reports the national work title, countries and ECLI on both surfaces', async () => {
      const celex = '82025DE0327(51)';
      const ecli = 'ECLI:DE:BGH:2025:270325UIZR186.17.0';
      const title = 'BGH; 2025-03-27; I ZR 186/17';
      const work = makeBinding(celex, { ecli });
      mockQuery.mockResolvedValueOnce([work]).mockResolvedValueOnce([
        {
          nationalWork: work.work,
          nationalTitle: { value: title },
          nationalCountry: {
            value: 'http://publications.europa.eu/resource/authority/country/DEU',
          },
        },
      ]);
      const result = await callTool({ identifier: celex });
      expect(result.structuredContent).toMatchObject({
        found: true,
        celex_number: celex,
        title,
        countries: ['DEU'],
        ecli,
      });
      for (const value of [title, 'DEU', ecli])
        expect(readCommonMark(contentText(result))).toContain(value);
    });
    it.each([
      ['I ZR 186/17', 'auto', '82025DE0327(51)'],
      ['Αίτηση 14/2016', 'auto', '82017CY0704(51)'],
      ['1209', 'national_file_number', '82000IT1127(51)'],
      ['SJ200311110031376', 'national_file_number', '82003PT1111(51)'],
      ['C-131/12', 'national_file_number', '82003PT1111(51)'],
    ])('resolves %s via an exact local ID under %s', async (identifier, identifier_type, celex) => {
      const work = makeBinding(celex);
      mockQuery.mockImplementation(async (q: string) => {
        if (q.includes('cdm:resource_legal_id_local'))
          return q.includes('a cdm:case-law_national') && q.includes(`"${identifier}"^^xsd:string`)
            ? [work, work]
            : [];
        if (q.includes('cdm:work_title')) return [];
        return q.includes(`"${celex}"^^xsd:string`) ? [work] : [];
      });
      const result = await callTool({ identifier, identifier_type });
      expect(result.structuredContent).toMatchObject({ found: true, celex_number: celex });
      expect(contentText(result)).toContain(celex);
      expect(sentQueries()[0]).toContain('cdm:resource_legal_id_local');
    });
    it('names all distinct matches and never chooses between decisions', async () => {
      mockQuery.mockResolvedValue([
        makeBinding('82021DE0210(51)'),
        makeBinding('82018DE1211(51)'),
        makeBinding('82018DE1211(51)'),
      ]);
      const result = await callTool({ identifier: 'KZR 66/17' });
      expect(result.structuredContent).toMatchObject({
        found: false,
        notice: expect.stringContaining('82018DE1211(51), 82021DE0210(51)'),
      });
      expect(contentText(result)).toContain('82018DE1211(51), 82021DE0210(51)');
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });
    it('keeps unknown and forced misses distinct and quotes local identifiers', async () => {
      mockQuery.mockResolvedValue([]);
      expect((await callTool({ identifier: 'AT.40099' })).structuredContent).toMatchObject({
        error: { data: { reason: 'ambiguous_identifier' } },
      });
      const identifier = 'A"\\12/24';
      const miss = await callTool({ identifier, identifier_type: 'national_file_number' });
      expect(miss.structuredContent).toMatchObject({
        found: false,
        notice: expect.stringContaining(identifier),
      });
      expect(sentQueries().at(-1)).toContain(`"${escapeSparqlLiteral(identifier)}"^^xsd:string`);
    });
  });

  // --- #93: case-law and national-decision types carry labels ---

  it('labels a national-court decision rather than exposing its DEC_NC code (#93)', async () => {
    const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
    mockQuery.mockResolvedValue([
      makeBinding('81987NL1021(01)', { type: `${RESOURCE_TYPE}DEC_NC` }),
    ]);

    const input = eurlex_lookup_celex.input.parse({ identifier: '81987NL1021(01)' });
    const result = await eurlex_lookup_celex.handler(input, ctx);

    expect(result.resource_type).toBe(
      'Decision by National Courts in the Field of European Union Law',
    );
    expect((eurlex_lookup_celex.format!(result)[0] as { text: string }).text).toContain(
      '**Type:** Decision by National Courts in the Field of European Union Law',
    );
  });

  // --- #92: typed exact CELEX triple ---

  describe('typed CELEX triple (#92)', () => {
    it('binds the CELEX as a typed exact triple and projects it back as celexNumber', async () => {
      const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
      mockQuery.mockResolvedValue([makeBinding('32016R0679')]);

      const input = eurlex_lookup_celex.input.parse({ identifier: '32016R0679' });
      const result = await eurlex_lookup_celex.handler(input, ctx);

      const sparql = mockQuery.mock.calls[0]?.[0] as string;
      expect(sparql).toContain('?work cdm:resource_legal_id_celex "32016R0679"^^xsd:string .');
      expect(sparql).toContain('BIND("32016R0679"^^xsd:string AS ?celexNumber)');
      expect(sparql).not.toMatch(/STR\(\?\w+\)\s*=/);
      expect(result.celex_number).toBe('32016R0679');
    });

    it('returns the canonical one of several works sharing one CELEX (#97)', async () => {
      const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
      // 62012CJ0131 is held by two CELLAR works (live).
      const judgmentWork =
        'http://publications.europa.eu/resource/cellar/09eb0861-da7a-11e3-8cd4-01aa75ed71a1';
      mockQuery.mockResolvedValue([
        makeBinding('62012CJ0131', {
          workUri:
            'http://publications.europa.eu/resource/cellar/57f6959c-51b3-4ab5-9164-ce6ca914c502',
          type: `${RESOURCE_TYPE}JUDG_EXTRACT`,
        }),
        makeBinding('62012CJ0131', {
          workUri: judgmentWork,
          type: `${RESOURCE_TYPE}JUDG`,
          canonical: true,
        }),
      ]);

      const input = eurlex_lookup_celex.input.parse({ identifier: '62012CJ0131' });
      const result = await eurlex_lookup_celex.handler(input, ctx);

      expect(result.work_uri).toBe(judgmentWork);
      expect(result.resource_type).toBe('Judgment');
    });

    it('carries a parenthesized corrigendum CELEX through the typed literal unchanged', async () => {
      const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
      mockQuery.mockResolvedValue([]);

      const input = eurlex_lookup_celex.input.parse({ identifier: '32016R0679R(02)' });
      const result = await eurlex_lookup_celex.handler(input, ctx);

      expect(mockQuery.mock.calls[0]?.[0] as string).toContain(
        'cdm:resource_legal_id_celex "32016R0679R(02)"^^xsd:string .',
      );
      expect(result).toEqual({ found: false });
    });
  });

  // --- #69: auto-detection reuses the shared CELEX shape ---

  describe('sector coverage in auto-detection (#69)', () => {
    it('detects a sector-0 consolidated CELEX rather than throwing ambiguous_identifier', async () => {
      const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
      mockQuery.mockResolvedValue([makeBinding('02016R0679-20160504')]);

      const input = eurlex_lookup_celex.input.parse({
        identifier: '02016R0679-20160504',
        identifier_type: 'auto',
      });
      const result = await eurlex_lookup_celex.handler(input, ctx);

      expect(result.found).toBe(true);
      expect(result.celex_number).toBe('02016R0679-20160504');
      // The CELEX branch ran: an exact-match on the CELEX literal, not an ELI lookup.
      const sparql = mockQuery.mock.calls[0]?.[0] as string;
      expect(sparql).toContain('cdm:resource_legal_id_celex "02016R0679-20160504"^^xsd:string .');
    });

    it.each([
      ['sector 1, treaty reference with slashes', '11957A/PRO/CJ/09'],
      ['sector 6, case law', '62024CJ0629'],
      ['sector 7, national implementing measure', '72014L0056FIN_240353'],
      ['sector C, OJ C series', 'C/2026/01104'],
      ['sector E, EFTA document', 'E2016C0186'],
    ])('detects %s through auto', async (_label, celex) => {
      const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
      mockQuery.mockResolvedValue([makeBinding(celex)]);

      const input = eurlex_lookup_celex.input.parse({ identifier: celex, identifier_type: 'auto' });
      const result = await eurlex_lookup_celex.handler(input, ctx);

      expect(result.found).toBe(true);
      expect(mockQuery.mock.calls[0]?.[0] as string).toContain('cdm:resource_legal_id_celex');
    });

    it('leaves ELI detection unaffected through auto and through the explicit type', async () => {
      const eli = 'http://data.europa.eu/eli/reg/2016/679';

      const autoCtx = createMockContext({ errors: eurlex_lookup_celex.errors });
      mockQuery.mockResolvedValue([makeBinding('32016R0679')]);
      const autoInput = eurlex_lookup_celex.input.parse({
        identifier: eli,
        identifier_type: 'auto',
      });
      await eurlex_lookup_celex.handler(autoInput, autoCtx);
      expect(mockQuery.mock.calls[0]?.[0] as string).toContain('cdm:resource_legal_eli');

      mockQuery.mockClear();
      const explicitCtx = createMockContext({ errors: eurlex_lookup_celex.errors });
      const explicitInput = eurlex_lookup_celex.input.parse({
        identifier: eli,
        identifier_type: 'eli',
      });
      await eurlex_lookup_celex.handler(explicitInput, explicitCtx);
      expect(mockQuery.mock.calls[0]?.[0] as string).toContain('cdm:resource_legal_eli');
    });

    it('still throws ambiguous_identifier for a value that is neither shape', async () => {
      const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });

      const input = eurlex_lookup_celex.input.parse({
        identifier: 'not an identifier',
        identifier_type: 'auto',
      });
      await expect(eurlex_lookup_celex.handler(input, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'ambiguous_identifier' },
      });
      expect(mockQuery).not.toHaveBeenCalled();
    });
  });

  // --- #84: ECLI resolution and the ecli output field ---

  describe('ECLI identifiers (#84)', () => {
    async function lookup(
      identifier: string,
      identifierType: 'auto' | 'ecli' | 'celex' = 'auto',
    ): Promise<{
      result: Awaited<ReturnType<typeof eurlex_lookup_celex.handler>>;
      sparql: string;
    }> {
      const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
      const input = eurlex_lookup_celex.input.parse({
        identifier,
        identifier_type: identifierType,
      });
      const result = await eurlex_lookup_celex.handler(input, ctx);
      return { result, sparql: mockQuery.mock.calls[0]?.[0] as string };
    }

    it.each([
      ['auto', 'auto'],
      ['explicit ecli', 'ecli'],
    ] as const)(
      'resolves ECLI:EU:C:2014:317 to 62012CJ0131 under %s with a typed exact match',
      async (_label, type) => {
        // Live shape: the ECLI binds two work URIs that share one CELEX; the titled
        // one carries the CELEX alias.
        mockQuery.mockResolvedValue([
          makeBinding('62012CJ0131', {
            workUri: 'http://publications.europa.eu/resource/cellar/09eb0861-titled',
            type: `${RESOURCE_TYPE}JUDG`,
            date: '2014-05-13',
            ecli: 'ECLI:EU:C:2014:317',
            canonical: true,
          }),
          makeBinding('62012CJ0131', {
            workUri: 'http://publications.europa.eu/resource/cellar/57f6959c-member',
            type: `${RESOURCE_TYPE}JUDG`,
            ecli: 'ECLI:EU:C:2014:317',
          }),
        ]);

        const { result, sparql } = await lookup('ECLI:EU:C:2014:317', type);

        expect(result).toEqual({
          found: true,
          work_uri: 'http://publications.europa.eu/resource/cellar/09eb0861-titled',
          celex_number: '62012CJ0131',
          resource_type: 'Judgment',
          date: '2014-05-13',
          ecli: 'ECLI:EU:C:2014:317',
        });
        expect(mockQuery).toHaveBeenCalledTimes(1);
        expect(sparql).toContain('?work cdm:case-law_ecli ?ecli .');
        expect(sparql).toContain('"ECLI:EU:C:2014:317"^^xsd:string');
        expect(sparql).not.toContain('STR(?ecli)');
      },
    );

    it('resolves a shared ECLI to the primary judgment, not its extract or abstract', async () => {
      // ECLI:EU:T:2022:186 (live): the abstract sorts first as served here, and the
      // judgment CELEX is held by two works (JUDG and JUDG_EXTRACT).
      mockQuery.mockResolvedValue([
        makeBinding('62017TJ0350_RES', {
          type: `${RESOURCE_TYPE}ABSTRACT_JUR`,
          ecli: 'ECLI:EU:T:2022:186',
        }),
        makeBinding('62017TJ0350_EXT', {
          type: `${RESOURCE_TYPE}JUDG_EXTRACT`,
          ecli: 'ECLI:EU:T:2022:186',
        }),
        makeBinding('62017TJ0350', {
          type: `${RESOURCE_TYPE}JUDG`,
          ecli: 'ECLI:EU:T:2022:186',
          canonical: true,
        }),
        makeBinding('62017TJ0350', {
          workUri: 'http://publications.europa.eu/resource/cellar/extract-work',
          type: `${RESOURCE_TYPE}JUDG_EXTRACT`,
          ecli: 'ECLI:EU:T:2022:186',
        }),
      ]);

      const { result } = await lookup('ECLI:EU:T:2022:186');

      expect(result.celex_number).toBe('62017TJ0350');
      expect(result.resource_type).toBe('Judgment');
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });

    it('resolves a joined AG opinion ECLI to the lowest CELEX', async () => {
      mockQuery.mockResolvedValue([
        makeBinding('62013CC0613', { type: `${RESOURCE_TYPE}OPIN_AG`, ecli: 'ECLI:EU:C:2015:785' }),
        makeBinding('62013CC0609', {
          type: `${RESOURCE_TYPE}OPIN_AG`,
          ecli: 'ECLI:EU:C:2015:785',
          canonical: true,
        }),
      ]);

      const { result } = await lookup('ECLI:EU:C:2015:785');
      expect(result.celex_number).toBe('62013CC0609');
    });

    it('falls back to a derivative record when the ECLI reaches nothing else', async () => {
      mockQuery.mockResolvedValue([
        makeBinding('62020CJ0001_SUM', {
          type: `${RESOURCE_TYPE}SUM_JUR`,
          ecli: 'ECLI:EU:C:2021:1',
          canonical: true,
        }),
      ]);

      const { result } = await lookup('ECLI:EU:C:2021:1');
      expect(result.found).toBe(true);
      expect(result.celex_number).toBe('62020CJ0001_SUM');
    });

    it('trims the ECLI and escapes it into the literal', async () => {
      mockQuery.mockResolvedValue([]);

      const raw = 'ECLI:EU:C:2014:317"\\';
      const { sparql } = await lookup(`  ${raw}\t`, 'ecli');

      expect(sparql).toContain(`"${escapeSparqlLiteral(raw)}"^^xsd:string`);
      expect(sparql).not.toContain(`"${raw}"`);
    });

    it('resolves a lowercase EU ECLI through its uppercase form, detected under auto', async () => {
      mockQuery.mockResolvedValue([
        makeBinding('62012CJ0131', {
          type: `${RESOURCE_TYPE}JUDG`,
          ecli: 'ECLI:EU:C:2014:317',
          canonical: true,
        }),
      ]);

      const { result, sparql } = await lookup('  ecli:eu:c:2014:317 ');

      expect(result.celex_number).toBe('62012CJ0131');
      // The stored form is returned, not the caller's spelling.
      expect(result.ecli).toBe('ECLI:EU:C:2014:317');
      expect(sparql).toContain('"ecli:eu:c:2014:317"^^xsd:string');
      expect(sparql).toContain('"ECLI:EU:C:2014:317"^^xsd:string');
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });

    it('prefers an exact-case match over its uppercase form for a mixed-case national ECLI', async () => {
      // Hypothetical collision: the uppercase spelling names a different, lower CELEX.
      mockQuery.mockResolvedValue([
        makeBinding('72015FI0001', { ecli: 'ECLI:FI:HELHO:2015:1766', canonical: true }),
        makeBinding('82015FI1209(51)', { ecli: 'ECLI:FI:HelHO:2015:1766', canonical: true }),
      ]);

      const { result, sparql } = await lookup('ECLI:FI:HelHO:2015:1766');

      expect(result.celex_number).toBe('82015FI1209(51)');
      expect(result.ecli).toBe('ECLI:FI:HelHO:2015:1766');
      expect(sparql).toContain('"ECLI:FI:HelHO:2015:1766"^^xsd:string');
    });

    it('sends a single literal when the ECLI is already uppercase', async () => {
      mockQuery.mockResolvedValue([]);
      const { sparql } = await lookup('ECLI:EU:C:2014:317');
      expect(sparql.match(/\^\^xsd:string/g)).toHaveLength(1);
    });

    it('returns found: false for a well-formed ECLI that matches no work', async () => {
      mockQuery.mockResolvedValue([]);

      const { result } = await lookup('ECLI:EU:C:2099:1');
      expect(result).toEqual({ found: false });
    });

    it('returns the ECLI of a case resolved by CELEX, and omits it where the work has none', async () => {
      mockQuery.mockResolvedValue([
        makeBinding('62012CJ0131', { type: `${RESOURCE_TYPE}JUDG`, ecli: 'ECLI:EU:C:2014:317' }),
      ]);
      const { result, sparql } = await lookup('62012CJ0131');
      expect(result.ecli).toBe('ECLI:EU:C:2014:317');
      expect(sparql).toContain('OPTIONAL { ?work cdm:case-law_ecli ?ecli . }');

      mockQuery.mockReset();
      mockQuery.mockResolvedValue([makeBinding('32016R0679', { type: `${RESOURCE_TYPE}REG` })]);
      const { result: act } = await lookup('32016R0679');
      expect(act.found).toBe(true);
      expect('ecli' in act).toBe(false);
    });

    it('carries the ECLI on both structuredContent and content[]', async () => {
      mockQuery.mockResolvedValue([
        makeBinding('62012CJ0131', { type: `${RESOURCE_TYPE}JUDG`, ecli: 'ECLI:EU:C:2014:317' }),
      ]);

      const result = await runToolContract(eurlex_lookup_celex, {
        identifier: 'ECLI:EU:C:2014:317',
      });

      expect(result.isError).toBeFalsy();
      const structured = eurlex_lookup_celex.output.parse(result.structuredContent);
      expect(structured.ecli).toBe('ECLI:EU:C:2014:317');
      expect(structured.celex_number).toBe('62012CJ0131');
      const text = result.content
        .map((block) => (block as { text?: string }).text ?? '')
        .join('\n');
      expect(text).toContain('**ECLI:** ECLI:EU:C:2014:317');
      expect(text).toContain('**CELEX:** 62012CJ0131');
    });

    it('names the ECLI form in the ambiguous_identifier recovery', async () => {
      const result = await runToolContract(eurlex_lookup_celex, {
        identifier: 'not an identifier',
        identifier_type: 'auto',
      });
      const structured = result.structuredContent as {
        error?: { data?: { reason?: string; recovery?: { hint?: string } } };
      };
      expect(structured.error?.data?.reason).toBe('ambiguous_identifier');
      expect(structured.error?.data?.recovery?.hint).toContain('ECLI:EU:C:2014:317');
    });
  });

  // --- #97: a CELEX held by several works resolves to its canonical work ---

  describe('CELEX held by several works (#97)', () => {
    const judgment = () => ({ type: { type: 'uri', value: `${RESOURCE_TYPE}JUDG` } });

    it.each([
      ['62022TJ0181', 'a do_not_index copy and a _EXT alias'],
      ['62012CJ0131', 'a do_not_index copy'],
      ['51988DC0713', 'a sector-5 do_not_index twin'],
      ['62015TO0235(01)', 'two copies of a parenthesized CELEX'],
    ])('resolves %s (%s) to the work owl:sameAs its CELEX IRI', async (celex) => {
      mockQuery.mockImplementation(async (q: string) => celexWorkRows(q, CELEX_WORKS, judgment));

      const result = await runToolContract(eurlex_lookup_celex, { identifier: celex });

      const structured = eurlex_lookup_celex.output.parse(result.structuredContent);
      expect(structured.work_uri).toBe(canonicalWork(celex));
      expect(structured.celex_number).toBe(celex);
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain(`**Work URI:** ${canonicalWork(celex)}`);
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });

    it('leaves a CELEX held by one work unchanged', async () => {
      mockQuery.mockImplementation(async (q: string) => celexWorkRows(q, CELEX_WORKS, judgment));

      const result = await runToolContract(eurlex_lookup_celex, { identifier: '32016R0679' });

      expect(eurlex_lookup_celex.output.parse(result.structuredContent)).toEqual({
        found: true,
        work_uri: canonicalWork('32016R0679'),
        celex_number: '32016R0679',
        resource_type: 'Judgment',
      });
    });

    it('falls back to the lowest work URI when no work carries the CELEX alias', async () => {
      const works = {
        '62099TJ0001': [
          { uri: `${CELLAR}zz-last`, canonical: false },
          { uri: `${CELLAR}aa-first`, canonical: false },
        ],
      };
      mockQuery.mockImplementation(async (q: string) => celexWorkRows(q, works));

      const input = eurlex_lookup_celex.input.parse({ identifier: '62099TJ0001' });
      const result = await eurlex_lookup_celex.handler(
        input,
        createMockContext({ errors: eurlex_lookup_celex.errors }),
      );

      expect(result.work_uri).toBe(`${CELLAR}aa-first`);
    });

    it('builds the alias IRI with ENCODE_FOR_URI so a parenthesized CELEX matches %28/%29', async () => {
      mockQuery.mockResolvedValue([]);

      await eurlex_lookup_celex.handler(
        eurlex_lookup_celex.input.parse({ identifier: '62015TO0235(01)' }),
        createMockContext({ errors: eurlex_lookup_celex.errors }),
      );

      const sparql = mockQuery.mock.calls[0]?.[0] as string;
      expect(sparql).toContain('<http://www.w3.org/2002/07/owl#sameAs>');
      expect(sparql).toContain('ENCODE_FOR_URI(STR("62015TO0235(01)"^^xsd:string))');
      expect(sparql).toContain('"http://publications.europa.eu/resource/celex/"');
    });

    /** ECLI rows as CELLAR returns them for the given works, all carrying `ecli`. */
    const ecliRows = (
      q: string,
      ecli: string,
      rows: { celex: string; uri: string; canonical: boolean; type: string }[],
    ) =>
      rows.map((r) => ({
        celexNumber: { type: 'literal', value: r.celex },
        work: { type: 'uri', value: r.uri },
        type: { type: 'uri', value: `${RESOURCE_TYPE}${r.type}` },
        ecli: { type: 'literal', value: ecli },
        ...(r.canonical && q.includes('owl#sameAs')
          ? { canonicalAlias: { type: 'uri', value: `celex-alias:${r.celex}` } }
          : {}),
      }));

    it('keeps the #84 CELEX choice for ECLI:EU:T:2024:668, then resolves that CELEX to its canonical work', async () => {
      mockQuery.mockImplementation(async (q: string) =>
        q.includes('VALUES ?ecli')
          ? ecliRows(q, 'ECLI:EU:T:2024:668', [
              {
                celex: '62022TJ0181',
                uri: `${CELLAR}ca51f381-8097-11ef-a67d-01aa75ed71a1`,
                canonical: false,
                type: 'JUDG',
              },
              {
                celex: '62022TJ0181_RES',
                uri: `${CELLAR}b23c5fa4-res`,
                canonical: true,
                type: 'ABSTRACT_JUR',
              },
              {
                celex: '62022TJ0181',
                uri: canonicalWork('62022TJ0181'),
                canonical: true,
                type: 'JUDG',
              },
              {
                celex: '62022TJ0181',
                uri: `${CELLAR}736c7d97-2efc-4194-9590-481bd3d19eeb`,
                canonical: false,
                type: 'JUDG',
              },
            ])
          : [],
      );

      const result = await runToolContract(eurlex_lookup_celex, {
        identifier: 'ECLI:EU:T:2024:668',
      });

      const structured = eurlex_lookup_celex.output.parse(result.structuredContent);
      expect(structured.celex_number).toBe('62022TJ0181');
      expect(structured.work_uri).toBe(canonicalWork('62022TJ0181'));
      expect(structured.ecli).toBe('ECLI:EU:T:2024:668');
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });

    it('resolves the chosen CELEX by its own works when the ECLI reaches none of them canonically', async () => {
      // Live: ECLI:EU:T:2015:587 sits on the two copies of 62015TO0235(01) only; the
      // canonical work carries no ECLI.
      mockQuery.mockImplementation(async (q: string) =>
        q.includes('VALUES ?ecli')
          ? ecliRows(q, 'ECLI:EU:T:2015:587', [
              {
                celex: '62015TO0235(01)',
                uri: `${CELLAR}ad35bf3b-5ca8-11e5-afbf-01aa75ed71a1`,
                canonical: false,
                type: 'ORDER',
              },
              {
                celex: '62015TO0235(01)',
                uri: `${CELLAR}4a758329-a866-4fee-8d78-e26719d9f4c5`,
                canonical: false,
                type: 'ORDER',
              },
            ])
          : celexWorkRows(q, CELEX_WORKS, () => ({
              type: { type: 'uri', value: `${RESOURCE_TYPE}ORDER` },
            })),
      );

      const result = await runToolContract(eurlex_lookup_celex, {
        identifier: 'ECLI:EU:T:2015:587',
      });

      const structured = eurlex_lookup_celex.output.parse(result.structuredContent);
      expect(structured.celex_number).toBe('62015TO0235(01)');
      expect(structured.work_uri).toBe(canonicalWork('62015TO0235(01)'));
      expect(structured.ecli).toBe('ECLI:EU:T:2015:587');
      expect(structured.resource_type).toBe('Order');
    });

    it('reports the ECLI a CELEX lookup finds on any of its works, in one query', async () => {
      // Live: 62015TO0235(01)'s canonical work carries no ECLI; its two copies carry
      // ECLI:EU:T:2015:587. The ECLI names the case, so the lookup still reports it.
      mockQuery.mockImplementation(async (q: string) =>
        celexWorkRows(q, CELEX_WORKS, (work) => ({
          type: { type: 'uri', value: `${RESOURCE_TYPE}ORDER` },
          ...(work.canonical ? {} : { ecli: { type: 'literal', value: 'ECLI:EU:T:2015:587' } }),
        })),
      );

      const result = await runToolContract(eurlex_lookup_celex, { identifier: '62015TO0235(01)' });

      const structured = eurlex_lookup_celex.output.parse(result.structuredContent);
      expect(structured.work_uri).toBe(canonicalWork('62015TO0235(01)'));
      expect(structured.ecli).toBe('ECLI:EU:T:2015:587');
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain('**ECLI:** ECLI:EU:T:2015:587');
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });

    it('prefers the resolved work’s own ECLI over one on another work of the CELEX', async () => {
      mockQuery.mockImplementation(async (q: string) =>
        celexWorkRows(q, CELEX_WORKS, (work) => ({
          ecli: {
            type: 'literal',
            value: work.canonical ? 'ECLI:EU:T:2024:668' : 'ECLI:EU:T:0000:1',
          },
        })),
      );

      const result = await eurlex_lookup_celex.handler(
        eurlex_lookup_celex.input.parse({ identifier: '62022TJ0181' }),
        createMockContext({ errors: eurlex_lookup_celex.errors }),
      );

      expect(result.work_uri).toBe(canonicalWork('62022TJ0181'));
      expect(result.ecli).toBe('ECLI:EU:T:2024:668');
    });
  });

  // --- #114: OJ citations under auto, and a notice on a miss ---

  describe('OJ citations (#114)', () => {
    /** CELLAR holds exactly `celex`: the typed CELEX lookup answers only for that literal. */
    function holds(celex: string): void {
      mockQuery.mockImplementation(async (q: string) =>
        q.includes(`"${celex}"^^xsd:string`)
          ? [makeBinding(celex, { type: `${RESOURCE_TYPE}REG`, canonical: true })]
          : [],
      );
    }

    /** CELLAR holds each CELEX in `celex`: a lookup answers one row for each held CELEX it names. */
    function holdsEach(...celex: string[]): void {
      mockQuery.mockImplementation(async (q: string) =>
        celex
          .filter((c) => q.includes(`"${c}"^^xsd:string`))
          .map((c) => makeBinding(c, { type: `${RESOURCE_TYPE}DEC`, canonical: true })),
      );
    }

    /**
     * The CELEX match a lookup sends: the typed literal alone, or a `VALUES` list of
     * every candidate in the order read (#224, #232).
     */
    function celexMatch(...candidates: string[]): string {
      return candidates.length === 1
        ? `?work cdm:resource_legal_id_celex "${candidates[0]}"^^xsd:string .`
        : `VALUES ?celexNumber { ${candidates.map((c) => `"${c}"^^xsd:string`).join(' ')} }`;
    }

    async function resolve(identifier: string, identifierType?: 'auto' | 'celex') {
      const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
      const result = await eurlex_lookup_celex.handler(
        eurlex_lookup_celex.input.parse({
          identifier,
          ...(identifierType ? { identifier_type: identifierType } : {}),
        }),
        ctx,
      );
      const queries = mockQuery.mock.calls.map((c) => c[0] as string);
      return { result, ctx, queries };
    }

    /** A year-first Decision also sends its type-B CELEX, last (#232). */
    it.each<[string, string, string[]?]>([
      ['Regulation (EU) 2016/679', '32016R0679'],
      ['Regulation (EC) No 1049/2001', '32001R1049'],
      ['Council Regulation (EEC) No 1612/68', '31968R1612'],
      ['Directive 95/46/EC', '31995L0046'],
      ['Directive 2011/83/EU', '32011L0083'],
      ['Directive (EU) 2016/680', '32016L0680'],
      ['Council Directive 2013/59/Euratom', '32013L0059'],
      ['Decision (EU) 2015/1814', '32015D1814', ['32015D1814', '32015B1814']],
      ['Decision No 1313/2013/EU', '32013D1313'],
      ['Council Decision 2010/413/CFSP', '32010D0413', ['32010D0413', '32010B0413']],
      ['Framework Decision 2002/584/JHA', '32002F0584'],
      ['Joint Action 2008/124/CFSP', '32008E0124'],
      ['Common Position 2003/444/CFSP', '32003E0444'],
      ['Decision No 3632/93/ECSC', '31993S3632', ['31993S3632', '31993D3632']],
    ])('resolves %j to %s under auto', async (citation, celex, sent = [celex]) => {
      holds(celex);
      const { result, queries } = await resolve(citation);

      expect(result).toMatchObject({ found: true, celex_number: celex });
      expect(queries).toHaveLength(1);
      expect(queries[0]).toContain(celexMatch(...sent));
    });

    it.each([
      ['Regulation (EU) No 596/2014', '32014R0596'],
      ['Regulation (EU) 2015/596', '32015R0596'],
      ['Regulation (EC) No 46/95', '31995R0046'],
      ['Commission Implementing Regulation (EU) No 540/2011', '32011R0540'],
      ['Commission Delegated Regulation (EU) 2019/980', '32019R0980'],
      ['Council Framework Decision 2002/584/JHA', '32002F0584'],
      ['Commission Decision No 3632/93/ECSC', '31993S3632'],
      ['directive 95/46/ec', '31995L0046'],
      ['Regulation (EC) No. 1049/2001', '32001R1049'],
      [
        'Regulation (EU) 2016/679 of the European Parliament and of the Council of 27 April 2016',
        '32016R0679',
      ],
    ])(
      'orders the numbers by the No marker and ignores qualifiers: %j → %s',
      async (citation, celex) => {
        holds(celex);
        const { result } = await resolve(citation);
        expect(result).toMatchObject({ found: true, celex_number: celex });
      },
    );

    it('reads Directive 95/46/EC as the directive, never the Commission Decision of the same number', async () => {
      holds('31995D0046');
      const { result, queries } = await resolve('Directive 95/46/EC');

      expect(result.found).toBe(false);
      expect(queries.join('\n')).toContain('"31995L0046"^^xsd:string');
      expect(queries.join('\n')).not.toContain('31995D0046');
    });

    it.each([
      'Regulation No 17',
      'Regulation (EU) 2016/679 and Directive (EU) 2016/680',
      'Directive 95/46/XYZ',
      'Regulation 2016/679a',
      'Directive 199/46/EC',
      'Article 5 of Regulation (EU) 2016/679',
      'Regulation (EU) 2016/679; Directive',
    ])('raises ambiguous_identifier for %j with no CELLAR call', async (identifier) => {
      await expect(resolve(identifier)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'ambiguous_identifier' },
      });
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('recovers from ambiguous_identifier with the accepted forms and the search, not identifier_type', async () => {
      const result = await runToolContract(eurlex_lookup_celex, { identifier: 'Regulation No 17' });
      const structured = result.structuredContent as {
        error?: { data?: { reason?: string; recovery?: { hint?: string } } };
      };
      const hint = structured.error?.data?.recovery?.hint ?? '';

      expect(structured.error?.data?.reason).toBe('ambiguous_identifier');
      expect(hint).not.toContain('identifier_type');
      expect(hint).toContain('Regulation (EU) 2016/679');
      expect(hint).toContain('eurlex_search_documents');
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('parses a citation only under auto', async () => {
      holds('32016R0679');
      const { result, ctx } = await resolve('Regulation (EU) 2016/679', 'celex');

      // A forced CELEX is normalized as a CELEX — uppercased — never parsed as a citation.
      expect(result.found).toBe(false);
      expect(getEnrichment(ctx).notice).toContain(
        'No CELLAR work matches CELEX REGULATION (EU) 2016/679 (parsed from "Regulation (EU) 2016/679")',
      );
    });

    it('returns found: false with the notice and no other field for a CELEX no work carries', async () => {
      mockQuery.mockResolvedValue([]);
      const result = await runToolContract(eurlex_lookup_celex, { identifier: '32016R9999' });

      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as Record<string, unknown>;
      expect(Object.keys(structured).sort()).toEqual(['found', 'notice']);
      expect(structured.found).toBe(false);
      const notice = String(structured.notice);
      expect(notice).toContain('CELEX 32016R9999');
      expect(notice).toContain('{sector}{year}{type}{number}');
      expect(notice).toContain('32016R0679');
      expect(notice).toContain('eurlex_search_documents with keyword');
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain('CELEX 32016R9999');
    });

    it('names the parsed CELEX and the citation in the notice of a citation miss', async () => {
      mockQuery.mockResolvedValue([]);
      const { result, ctx } = await resolve('Regulation (EU) 2016/9999');

      expect(result).toEqual({ found: false });
      expect(getEnrichment(ctx).notice).toContain(
        'CELEX 32016R9999 (parsed from "Regulation (EU) 2016/9999")',
      );
    });

    it.each([
      [
        'http://data.europa.eu/eli/reg/9999/99999/oj',
        'ELI http://data.europa.eu/eli/reg/9999/99999/oj',
      ],
      ['ECLI:EU:C:2099:1', 'ECLI ECLI:EU:C:2099:1'],
    ])('names the identifier tried in the notice of a miss on %s', async (identifier, tried) => {
      mockQuery.mockResolvedValue([]);
      const { result, ctx } = await resolve(identifier);

      expect(result).toEqual({ found: false });
      expect(getEnrichment(ctx).notice).toContain(`No CELLAR work matches ${tried}.`);
    });

    it('adds no notice to a hit, so CELEX, ELI, and ECLI output is unchanged', async () => {
      holds('32016R0679');
      const result = await runToolContract(eurlex_lookup_celex, { identifier: '32016R0679' });

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).not.toHaveProperty('notice');
      expect(structured).toMatchObject({ found: true, celex_number: '32016R0679' });
    });

    // --- #171: a citation followed by its parenthesized OJ reference ---

    it.each([
      ['Directive 95/46/EC (OJ L 281, 23.11.1995, p. 31)', 'Directive 95/46/EC', '31995L0046'],
      [
        'Regulation (EU) 2016/679 (OJ L 119, 4.5.2016, p. 1)',
        'Regulation (EU) 2016/679',
        '32016R0679',
      ],
      [
        'Regulation (EU) 2016/679 (oj l 119, 4.5.2016, p. 1–88)',
        'Regulation (EU) 2016/679',
        '32016R0679',
      ],
    ])(
      'resolves %j as the bare citation, ignoring the reference (#171)',
      async (citation, bare, celex) => {
        holds(celex);
        const withReference = await runToolContract(eurlex_lookup_celex, { identifier: citation });
        const referenceQueries = mockQuery.mock.calls.map((c) => c[0] as string);
        mockQuery.mockClear();
        const bareCitation = await runToolContract(eurlex_lookup_celex, { identifier: bare });

        expect(withReference.structuredContent).toMatchObject({ found: true, celex_number: celex });
        expect(withReference.structuredContent).toEqual(bareCitation.structuredContent);
        expect(withReference.content).toEqual(bareCitation.content);
        expect(referenceQueries).toEqual(mockQuery.mock.calls.map((c) => c[0] as string));
        expect(referenceQueries).toHaveLength(1);
      },
    );

    // --- #172: a citation ending its sentence ---

    it.each([
      ['Directive 95/46/EC.', 'Directive 95/46/EC', '31995L0046'],
      ['Regulation (EC) No 1049/2001.', 'Regulation (EC) No 1049/2001', '32001R1049'],
      ['Regulation (EU) 2016/679.', 'Regulation (EU) 2016/679', '32016R0679'],
      ['Directive 95/46/EC (OJ L 281, 23.11.1995, p. 31).', 'Directive 95/46/EC', '31995L0046'],
    ])(
      'resolves %j as the citation without its closing period (#172)',
      async (citation, bare, celex) => {
        holds(celex);
        const withPeriod = await runToolContract(eurlex_lookup_celex, { identifier: citation });
        const periodQueries = mockQuery.mock.calls.map((c) => c[0] as string);
        mockQuery.mockClear();
        const bareCitation = await runToolContract(eurlex_lookup_celex, { identifier: bare });

        expect(withPeriod.structuredContent).toMatchObject({ found: true, celex_number: celex });
        expect(withPeriod.structuredContent).toEqual(bareCitation.structuredContent);
        expect(withPeriod.content).toEqual(bareCitation.content);
        expect(periodQueries).toEqual(mockQuery.mock.calls.map((c) => c[0] as string));
      },
    );

    it('names the citation as given, period included, in the notice of a miss (#172)', async () => {
      mockQuery.mockResolvedValue([]);
      const { result, ctx } = await resolve('Regulation (EU) 2016/9999.');

      expect(result).toEqual({ found: false });
      expect(getEnrichment(ctx).notice).toContain(
        'CELEX 32016R9999 (parsed from "Regulation (EU) 2016/9999.")',
      );
    });

    it.each(['Regulation No 17.', 'Directive 95/46/E.C.', 'Directive 95/46/EC..'])(
      'still raises ambiguous_identifier for %j once its one closing period is dropped (#172)',
      async (identifier) => {
        await expect(resolve(identifier)).rejects.toMatchObject({
          data: { reason: 'ambiguous_identifier' },
        });
        expect(mockQuery).not.toHaveBeenCalled();
      },
    );

    it('keeps resolving a reference after the act title (#171)', async () => {
      holds('32016R0679');
      const { result, queries } = await resolve(
        'Regulation (EU) 2016/679 of 27 April 2016 (OJ L 119, 4.5.2016, p. 1)',
      );

      expect(result).toMatchObject({ found: true, celex_number: '32016R0679' });
      expect(queries).toHaveLength(1);
    });

    it.each([
      'Directive 95/46/EC and Directive 2002/58/EC',
      'Directive 95/46/EC (OJ L 281, 23.11.1995, p. 31) and Directive 2002/58/EC',
      'Directive 95/46/EC (L 281, 23.11.1995, p. 31)',
      'Directive 95/46/EC (OJ L 281, 23.11.1995, p. 31',
      'Directive 95/46/EC (OJ L 281 (corrigendum), p. 31)',
    ])('still raises ambiguous_identifier for %j (#171)', async (identifier) => {
      await expect(resolve(identifier)).rejects.toMatchObject({
        data: { reason: 'ambiguous_identifier' },
      });
      expect(mockQuery).not.toHaveBeenCalled();
    });

    /**
     * The citation numbers pattern now admits a parenthesized reference after the
     * numbers. Timed through the handler, which runs every auto-branch parser on the
     * input, across a 64× span on a reference opener with no closer, a whitespace run
     * before the parenthesis, and the two line-break shapes.
     */
    it.each<[string, (n: number) => string]>([
      ['an unclosed reference', (n) => `Directive 95/46/EC (OJ ${'x'.repeat(n)}`],
      ['a whitespace run before an opener', (n) => `Directive 95/46/EC${' '.repeat(n)}(`],
      ['nested openers', (n) => `Directive 95/46/EC (OJ ${'('.repeat(n)})`],
      [
        'one long line ending in a break',
        (n) => `Directive 95/46/EC (OJ ${'§1 x'.repeat(n / 4)}\ny`,
      ],
      ['breaks throughout', (n) => `Directive 95/46/EC (OJ ${'  \r\n'.repeat(n / 4)}`],
    ])(
      'parses a citation in linear time: %s (#171)',
      async (_label, shape) => {
        const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
        const timings: number[] = [];
        for (const size of [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000]) {
          const input = eurlex_lookup_celex.input.parse({ identifier: shape(size) });
          const cpu = await bestCpuMs(() =>
            Promise.resolve(eurlex_lookup_celex.handler(input, ctx)).catch(() => undefined),
          );
          expect(cpu, `${size} characters: ${cpu.toFixed(3)} ms CPU`).toBeLessThan(150);
          timings.push(cpu);
        }
        const [first = 0] = timings;
        const last = timings.at(-1) ?? 0;
        expect(last / Math.max(first, 0.01), JSON.stringify(timings)).toBeLessThan(256);
        expect(mockQuery).not.toHaveBeenCalled();
      },
      CPU_TIMED_TEST_TIMEOUT_MS,
    );

    // --- #224: compound domain lists and the ECSC rule ---

    describe('compound domain lists and the ECSC rule (#224)', () => {
      /** A year-first Decision also sends its type-B CELEX, last (#232). */
      it.each<[string, string, string[]?]>([
        ['Regulation (EU, Euratom) 2024/2509', '32024R2509'],
        ['Decision (EU, Euratom) 2020/2053', '32020D2053', ['32020D2053', '32020B2053']],
        ['Council Decision 2014/335/EU, Euratom', '32014D0335', ['32014D0335', '32014B0335']],
        ['Regulation (EEC, Euratom, ECSC) No 259/68', '31968R0259'],
        ['Council Regulation (EC, Euratom) No 2988/95', '31995R2988'],
        ['Regulation (EURATOM, EEC) No 1588/90', '31990R1588'],
        ['Directive 96/4/EC, Euratom', '31996L0004'],
        ['Decision 94/1/EC, ECSC', '31994D0001', ['31994D0001', '31994B0001']],
        ['Council Decision 94/149/ECSC, EC', '31994D0149', ['31994D0149', '31994B0149']],
        ['Decision 2002/262/EC,ECSC,Euratom', '32002D0262', ['32002D0262', '32002B0262']],
        ['Council Decision 1999/291/EC, ECSC, Euratom', '31999D0291', ['31999D0291', '31999B0291']],
        ['Decision 2005/296/CFSP, JHA', '32005D0296', ['32005D0296', '32005B0296']],
      ])(
        'resolves the compound citation %j to %s in one CELEX query',
        async (citation, celex, sent = [celex]) => {
          holdsEach(celex);
          const { result, queries } = await resolve(citation);

          expect(result).toMatchObject({ found: true, celex_number: celex });
          expect(queries).toHaveLength(1);
          expect(queries[0]).toContain(celexMatch(...sent));
        },
      );

      it.each([
        'Decision (EU, Euratom) 2020/2053',
        'Decision (EU,Euratom) 2020/2053',
        'Decision (EURATOM, EU) 2020/2053',
        'Decision (eu, euratom) 2020/2053',
        'Decision (EU , Euratom) 2020/2053',
        'Decision (EU, Euratom ) 2020/2053',
        'Decision 2020/2053/EU, Euratom',
        'Decision 2020/2053/EU,Euratom',
        'Decision 2020/2053/Euratom, EU',
        'Decision 2020/2053/EURATOM , EU',
        'Council Decision (EU, Euratom) 2020/2053 of 14 December 2020 on the system of own resources',
        'Decision 2020/2053/EU, Euratom (OJ L 424, 15.12.2020, p. 1)',
        'Decision (EU, Euratom) 2020/2053.',
      ])('reads %j as Decision 2020/2053, whatever the list spelling', async (citation) => {
        holdsEach('32020D2053');
        const { result, queries } = await resolve(citation);

        expect(result).toMatchObject({ found: true, celex_number: '32020D2053' });
        expect(queries).toEqual([expect.stringContaining('"32020D2053"^^xsd:string')]);
      });

      it('reads a list of four domains, the most it accepts', async () => {
        holdsEach('31968R0259');
        const { result } = await resolve('Regulation (EEC, Euratom, ECSC, EC) No 259/68');

        expect(result).toMatchObject({ found: true, celex_number: '31968R0259' });
      });

      it.each([
        'Regulation (EU, EC, EEC, Euratom, ECSC) 2024/2509',
        'Decision 2014/335/EU, EC, EEC, Euratom, ECSC',
        'Regulation (EU, Euratum) 2024/2509',
        'Regulation (ECSC, ECC, Euratom) No 1860/76',
        'Regulation (ECSC EEC, Euratom) No 3735/85',
        'Decision 2014/335/EU Euratom',
        'Regulation (EU,, Euratom) 2024/2509',
        'Regulation (EU, Euratom,) 2024/2509',
        'Regulation (, EU) 2024/2509',
        'Decision 2014/335/EU, Euratom,',
        'Decision 98/682/EC, Euratom, appointing',
        'Directive 95/46/EC, Regulation (EU) 2016/679',
      ])('raises ambiguous_identifier for %j with no CELLAR call', async (identifier) => {
        await expect(resolve(identifier)).rejects.toMatchObject({
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'ambiguous_identifier' },
        });
        expect(mockQuery).not.toHaveBeenCalled();
      });

      /**
       * A Decision whose sole domain is ECSC: `No` first is `S`; year first is `D` when
       * CELLAR holds it and `S` otherwise, both sent in the one lookup the citation costs,
       * with the type-B CELEX last (#232).
       */
      it.each<[string, string[], string]>([
        ['Commission Decision 2002/938/ECSC', ['32002D0938'], '32002D0938'],
        ['Decision 80/257/ECSC', ['31980D0257', '31980S0257'], '31980D0257'],
        ['Decision (ECSC) 80/257', ['31980D0257', '31980S0257'], '31980D0257'],
        ['Decision 73/287/ECSC', ['31973S0287'], '31973S0287'],
        ['Commission Decision 1999/353/ECSC', ['31999S0353'], '31999S0353'],
      ])(
        'reads the year-first sole-ECSC Decision %j, CELLAR holding %j, as %s in one request',
        async (citation, held, celex) => {
          holdsEach(...held);
          const { result, queries } = await resolve(citation);

          expect(result).toMatchObject({ found: true, celex_number: celex });
          expect(queries).toHaveLength(1);
          const [year, number] = [celex.slice(1, 5), celex.slice(6)];
          expect(queries[0]).toContain(
            celexMatch(`3${year}D${number}`, `3${year}S${number}`, `3${year}B${number}`),
          );
        },
      );

      it.each([
        ['Decision 73/287/ECSC', '31973S0287'],
        ['Commission Decision 1999/353/ECSC', '31999S0353'],
      ])(
        'keeps resolving %j, filed under S with no D twin, to %s in one request',
        async (citation, celex) => {
          holdsEach(celex);
          const { result, queries } = await resolve(citation);

          expect(result).toMatchObject({ found: true, celex_number: celex });
          expect(queries).toHaveLength(1);
        },
      );

      it('reads a No-first sole-ECSC Decision as S before D', async () => {
        holdsEach('31993S3632', '31993D3632');
        const { result, queries } = await resolve('Decision No 3632/93/ECSC');

        expect(result).toMatchObject({ found: true, celex_number: '31993S3632' });
        expect(queries).toHaveLength(1);
        expect(queries[0]).toContain(celexMatch('31993S3632', '31993D3632'));
      });

      /**
       * CELLAR's own English title of 31978S1981 opens "Commission Decision (EEC) No
       * 1981/78/ECSC", and it holds no 31978D1981: a No-first Decision naming ECSC
       * beside another domain is filed S, as v0.21.1 read it.
       */
      it('reads a No-first Decision naming ECSC beside another domain as S before D', async () => {
        holdsEach('31978S1981');
        const { result, queries } = await resolve('Commission Decision (EEC) No 1981/78/ECSC');

        expect(result).toMatchObject({ found: true, celex_number: '31978S1981' });
        expect(queries).toHaveLength(1);
        expect(queries[0]).toContain(celexMatch('31978S1981', '31978D1981'));
      });

      it('names each CELEX tried when CELLAR holds none, then checks the D form one convention away', async () => {
        holdsEach();
        const { result, ctx, queries } = await resolve('Decision 1980/9999/ECSC');

        expect(result).toEqual({ found: false });
        expect(getEnrichment(ctx).notice).toContain(
          'No CELLAR work matches CELEX 31980D9999, 31980S9999, or 31980B9999 (parsed from "Decision 1980/9999/ECSC").',
        );
        expect(queries).toHaveLength(2);
        expect(queries[1]).toContain('"31980D9999(01)"^^xsd:string');
      });

      it.each([
        ['Decision (EU, Euratom) 2020/2053', '32020D2053'],
        ['Council Decision 2014/335/EU, Euratom', '32014D0335'],
        ['Decision 80/257/ECSC', '31980D0257'],
      ])('carries %j through both surfaces as %s', async (identifier, celex) => {
        holdsEach('32020D2053', '32014D0335', '31980D0257', '31980S0257');
        const result = await runToolContract(eurlex_lookup_celex, { identifier });
        const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({ found: true, celex_number: celex });
        expect(text).toContain(`**CELEX:** ${celex}`);
        expect(text).not.toContain('31980S0257');
      });

      it('names each CELEX tried on both surfaces of a miss', async () => {
        holdsEach();
        const result = await runToolContract(eurlex_lookup_celex, {
          identifier: 'Decision 1980/9999/ECSC',
        });
        const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({ found: false });
        expect(String((result.structuredContent as { notice?: string }).notice)).toContain(
          'CELEX 31980D9999, 31980S9999, or 31980B9999',
        );
        expect(text).toContain('31980D9999, 31980S9999, or 31980B9999');
      });

      /**
       * The list grammar reads caller-sized text. Timed through the handler, which runs
       * every auto-branch reader, in thread CPU at each doubling from 5k to 320k
       * characters, each size bounded before the next runs and its outcome asserted. A
       * measurement is the least of five batches, a batch running the input enough times
       * to read about 80k characters; the 5k baseline is timed again beside each larger
       * size, and the full 64× span over the slowest baseline stays under 256×. The body
       * never yields to a timer, so Vitest's timeout could only fail linear work under
       * load: it is off, and the per-size bound stops a super-linear regression.
       */
      it.each<[string, (n: number) => string]>([
        ['an unclosed list', (n) => `Regulation (${'EU, '.repeat(n / 4)}`],
        [
          'whitespace runs on both sides of a comma',
          (n) => `Regulation (EU${' '.repeat(n / 2)},${' '.repeat(n / 2)}Euratom 2024/2509`,
        ],
        [
          'whitespace runs on both sides of a trailing comma',
          (n) => `Decision 2014/335/EU${' '.repeat(n / 2)},${' '.repeat(n / 2)}x`,
        ],
        ['space-separated tokens in an unclosed list', (n) => `Decision (${'EU '.repeat(n / 3)}`],
        [
          'space-separated trailing tokens and a stray character',
          (n) => `Decision 2014/335/${'EU '.repeat(n / 3)}x`,
        ],
        ['a comma run', (n) => `Decision (EU${','.repeat(n)}x) 2020/2053`],
        ['a trailing comma run', (n) => `Decision 2014/335/EU${','.repeat(n)}x`],
        [
          'a trailing list, a whitespace run, and a stray character',
          (n) => `Decision 2014/335/EU, Euratom${' '.repeat(n)}x`,
        ],
        [
          'one long line ending in a break',
          (n) => `Decision 2014/335/EU, Euratom${' of x'.repeat(n / 5)}\ny`,
        ],
        ['breaks throughout', (n) => `Decision (EU, Euratom${'  \r\n'.repeat(n / 4)}x`],
      ])(
        'reads a domain list in linear time: %s',
        async (_label, shape) => {
          const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
          const time = async (size: number) => {
            const input = eurlex_lookup_celex.input.parse({ identifier: shape(size) });
            await expect(eurlex_lookup_celex.handler(input, ctx)).rejects.toMatchObject({
              data: { reason: 'ambiguous_identifier' },
            });
            const calls = Math.max(1, Math.round(80_000 / size));
            const batch = await bestCpuMs(async () => {
              for (let call = 0; call < calls; call++) {
                await Promise.resolve(eurlex_lookup_celex.handler(input, ctx)).catch(
                  () => undefined,
                );
              }
            });
            expect(batch, `${size} characters: ${batch.toFixed(3)} ms CPU`).toBeLessThan(150);
            return batch / calls;
          };
          const baselines: number[] = [];
          const timings: number[] = [];
          for (const size of [10_000, 20_000, 40_000, 80_000, 160_000, 320_000]) {
            baselines.push(await time(5_000));
            timings.push(await time(size));
          }
          const largest = timings.at(-1) ?? 0;
          expect(
            largest / Math.max(...baselines, 0.001),
            JSON.stringify({ baselines, timings }),
          ).toBeLessThan(256);
          expect(mockQuery).not.toHaveBeenCalled();
        },
        0,
      );
    });

    // --- #234: the order the two numbers are read in ---

    describe('number order: the marker, unless its year slot names no year (#234)', () => {
      /** Pinned, so next year, the last year a CELEX carries, is 2027 in every run. */
      beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-07-01T12:00:00Z'));
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      const MISS_ADVICE = 'A CELEX reads {sector}{year}{type}{number}';

      /** Both numbers can be years, or only the marker's year slot can: read as written, no notice. */
      it.each<[string, string[], string]>([
        ['Regulation (EC) No 1049/2001', ['32001R1049'], '32001R1049'],
        ['Regulation (EU) No 596/2014', ['32014R0596'], '32014R0596'],
        ['Regulation (EU) 2015/596', ['32015R0596'], '32015R0596'],
        ['Regulation (EC) No 46/95', ['31995R0046'], '31995R0046'],
        ['Commission Regulation (EC) No 1967/2006', ['32006R1967'], '32006R1967'],
        ['Decision 80/257/ECSC', ['31980D0257', '31980S0257'], '31980D0257'],
      ])(
        'reads %j as its marker orders it, CELLAR holding %j, as %s with no notice',
        async (citation, held, celex) => {
          holdsEach(...held);
          const { result, ctx, queries } = await resolve(citation);

          expect(result).toMatchObject({ found: true, celex_number: celex });
          expect(queries).toHaveLength(1);
          expect(queries[0]).toContain(`"${celex}"^^xsd:string`);
          expect(getEnrichment(ctx).notice).toBeUndefined();
        },
      );

      /**
       * Both numbers can be years, so the marker's reading stands even where CELLAR holds
       * only the other: that reading names an act CELLAR could hold, so serving the other
       * one would contradict the citation (#114).
       */
      it.each([
        ['Regulation (EU) No 2019/2020', '32020R2019', '32019R2020'],
        ['Regulation (EU) No 2017/1952', '31952R2017', '32017R1952'],
        ['Regulation (EU) 2020/2019', '32020R2019', '32019R2020'],
      ])(
        'reads %j, both numbers years, as %s and never as the %s CELLAR holds',
        async (citation, read, other) => {
          holdsEach(other);
          const { result, ctx, queries } = await resolve(citation);

          expect(result).toEqual({ found: false });
          expect(queries[0]).toContain(`"${read}"^^xsd:string`);
          expect(queries.join('\n')).not.toContain(other);
          expect(getEnrichment(ctx).notice).toContain(
            `No CELLAR work matches CELEX ${read} (parsed from "${citation}"). ${MISS_ADVICE}`,
          );
        },
      );

      /** Neither number can be a year, so nothing swaps: the citation misses as written. */
      it.each([
        ['Regulation 2514/2100', '32514R2100'],
        ['Regulation 17/49', '31917R0049'],
      ])('reads %j, neither number a year, as written: %s, a miss', async (citation, celex) => {
        holdsEach();
        const { result, ctx, queries } = await resolve(citation);

        expect(result).toEqual({ found: false });
        expect(queries).toEqual([expect.stringContaining(`"${celex}"^^xsd:string`)]);
        expect(getEnrichment(ctx).notice).toContain(
          `No CELLAR work matches CELEX ${celex} (parsed from "${citation}"). ${MISS_ADVICE}`,
        );
      });

      it.each([
        'Regulation (EU) No 123/456',
        'Directive 199/46/EC',
        'Regulation (EC) 1/5',
        'Decision No 3/2/ECSC',
      ])(
        'raises ambiguous_identifier for %j, neither number a year, with no CELLAR call',
        async (identifier) => {
          await expect(resolve(identifier)).rejects.toMatchObject({
            code: JsonRpcErrorCode.ValidationError,
            data: { reason: 'ambiguous_identifier' },
          });
          expect(mockQuery).not.toHaveBeenCalled();
        },
      );

      const swapNotice = (year: string, number: string, slot = number) =>
        `Read ${year} as the year and ${number} as the number: ${slot} names no year from 1951 to 2027.`;

      /**
       * The marker's year slot names no year and the other number names one, so the two
       * swap: ECSC Decisions cited number first without `No`, acts after 2015 cited with
       * it, and older acts cited without it, in every act type and domain form.
       */
      it.each<[string, string, string]>([
        ['Commission Decision 2514/76/ECSC', '31976S2514', swapNotice('76 (1976)', '2514')],
        ['Commission Decision 257/80/ECSC', '31980S0257', swapNotice('80 (1980)', '257')],
        ['Commission Decision 2030/82/ECSC', '31982S2030', swapNotice('82 (1982)', '2030')],
        ['Regulation (EU) No 2019/2088', '32019R2088', swapNotice('2019', '2088')],
        ['Regulation (EU) No 2022/2554', '32022R2554', swapNotice('2022', '2554')],
        ['Directive (EU) No 2022/2555', '32022L2555', swapNotice('2022', '2555')],
        ['Regulation (EU) No 2024/1689', '32024R1689', swapNotice('2024', '1689')],
        ['Regulation (EU) No 2016/679', '32016R0679', swapNotice('2016', '679')],
        ['Regulation (EC) 1/2003', '32003R0001', swapNotice('2003', '1')],
        ['Regulation 17/62', '31962R0017', swapNotice('62 (1962)', '17', '17 (1917)')],
        ['Council Regulation (EEC) 1408/71', '31971R1408', swapNotice('71 (1971)', '1408')],
        ['Council Regulation (EEC) 2913/92', '31992R2913', swapNotice('92 (1992)', '2913')],
        ['Regulation (EU, Euratom) No 2024/2509', '32024R2509', swapNotice('2024', '2509')],
        ['Council Framework Decision No 2002/584/JHA', '32002F0584', swapNotice('2002', '584')],
        ['Common Position No 2003/444/CFSP', '32003E0444', swapNotice('2003', '444')],
        ['Council Joint Action No 2008/124/CFSP', '32008E0124', swapNotice('2008', '124')],
      ])(
        'reads %j swapped, as %s in one request, with the notice',
        async (citation, celex, notice) => {
          holdsEach(celex);
          const { result, ctx, queries } = await resolve(citation);

          expect(result).toMatchObject({ found: true, celex_number: celex });
          expect(queries).toEqual([expect.stringContaining(`"${celex}"^^xsd:string`)]);
          expect(getEnrichment(ctx).notice).toBe(notice);
        },
      );

      /**
       * The ECSC Decision letter follows the order the numbers are read in: number first
       * is `S`, as after `No`; year first, naming ECSC alone, `D` then `S` (#224).
       */
      it('reads a sole-ECSC Decision read number first as S before D', async () => {
        holdsEach('31976S2514', '31976D2514');
        const { result, queries } = await resolve('Commission Decision 2514/76/ECSC');

        expect(result).toMatchObject({ found: true, celex_number: '31976S2514' });
        expect(queries).toHaveLength(1);
        expect(queries[0]).toContain(celexMatch('31976S2514', '31976D2514'));
      });

      it('reads a Decision naming ECSC beside another domain, read number first, as S before D', async () => {
        holdsEach('31976S2514', '31976D2514');
        const { result, queries } = await resolve('Council Decision 2514/76/ECSC, EEC');

        expect(result).toMatchObject({ found: true, celex_number: '31976S2514' });
        expect(queries).toHaveLength(1);
        expect(queries[0]).toContain(celexMatch('31976S2514', '31976D2514'));
      });

      it.each<[string[], string]>([
        [['32002D0938', '32002S0938'], '32002D0938'],
        [['32002S0938'], '32002S0938'],
      ])(
        'reads "Commission Decision No 2002/938/ECSC", read year first, as D then S, CELLAR holding %j, as %s',
        async (held, celex) => {
          holdsEach(...held);
          const { result, ctx, queries } = await resolve('Commission Decision No 2002/938/ECSC');

          expect(result).toMatchObject({ found: true, celex_number: celex });
          expect(queries).toHaveLength(1);
          expect(queries[0]).toContain(celexMatch('32002D0938', '32002S0938', '32002B0938'));
          expect(getEnrichment(ctx).notice).toBe(swapNotice('2002', '938'));
        },
      );

      /**
       * Each bound on both sides: a year slot of 1950 or 1951, of next year or the year
       * after, of 50 or 51 (19YY), or of one or three digits; and the same bounds on the
       * other number, which must name a year for the two to swap.
       */
      it.each<[string, string, string | undefined]>([
        ['Regulation 1950/62', '31962R1950', swapNotice('62 (1962)', '1950')],
        ['Regulation 1951/62', '31951R0062', undefined],
        ['Regulation (EU) No 2019/2028', '32019R2028', swapNotice('2019', '2028')],
        ['Regulation (EU) No 2019/2027', '32027R2019', undefined],
        ['Regulation (EU) No 2019/50', '32019R0050', swapNotice('2019', '50', '50 (1950)')],
        ['Regulation (EU) No 2019/51', '31951R2019', undefined],
        ['Regulation (EU) No 2019/7', '32019R0007', swapNotice('2019', '7')],
        ['Regulation (EU) No 2019/123', '32019R0123', swapNotice('2019', '123')],
        ['Regulation 2514/51', '31951R2514', swapNotice('51 (1951)', '2514')],
        ['Regulation 2514/50', '32514R0050', undefined],
        ['Regulation (EU) No 1951/2028', '31951R2028', swapNotice('1951', '2028')],
        ['Regulation (EU) No 1950/2028', '32028R1950', undefined],
        ['Regulation 2514/2027', '32027R2514', swapNotice('2027', '2514')],
        ['Regulation 2514/2028', '32514R2028', undefined],
        ['Regulation 2514/7', '32514R0007', undefined],
        ['Regulation 2514/257', '32514R0257', undefined],
      ])('reads %j as %s, with notice %j', async (citation, celex, notice) => {
        holdsEach(celex);
        const { result, ctx, queries } = await resolve(citation);

        expect(result).toMatchObject({ found: true, celex_number: celex });
        expect(queries).toEqual([expect.stringContaining(`"${celex}"^^xsd:string`)]);
        expect(getEnrichment(ctx).notice).toBe(notice);
      });

      /** Next year is counted from the current UTC date, so a citation's reading moves with it. */
      it.each<[string, string, string | undefined]>([
        ['2026-12-31T23:59:59Z', '32019R2028', swapNotice('2019', '2028')],
        ['2027-01-01T00:00:00Z', '32028R2019', undefined],
      ])('reads "Regulation (EU) No 2019/2028" at %s as %s', async (now, celex, notice) => {
        vi.setSystemTime(new Date(now));
        holdsEach(celex);
        const { result, ctx } = await resolve('Regulation (EU) No 2019/2028');

        expect(result).toMatchObject({ found: true, celex_number: celex });
        expect(getEnrichment(ctx).notice).toBe(notice);
      });

      it('names the swap in the notice of a swapped reading CELLAR does not hold', async () => {
        holdsEach();
        const { result, ctx, queries } = await resolve('Regulation (EU) No 2019/9999');

        expect(result).toEqual({ found: false });
        expect(getEnrichment(ctx).notice).toContain(
          `No CELLAR work matches CELEX 32019R9999 (parsed from "Regulation (EU) No 2019/9999"). ${swapNotice('2019', '9999')} ${MISS_ADVICE}`,
        );
        expect(queries).toHaveLength(2);
        expect(queries[1]).toContain('"32019R9999(01)"^^xsd:string');
      });

      it('names each CELEX tried and the swap when a swapped year-first ECSC Decision misses', async () => {
        holdsEach();
        const { result, ctx } = await resolve('Commission Decision No 2002/9999/ECSC');

        expect(result).toEqual({ found: false });
        expect(getEnrichment(ctx).notice).toContain(
          `No CELLAR work matches CELEX 32002D9999, 32002S9999, or 32002B9999 (parsed from "Commission Decision No 2002/9999/ECSC"). ${swapNotice('2002', '9999')} ${MISS_ADVICE}`,
        );
      });

      it('names the swap before the CELEX CELLAR holds one numbering convention away', async () => {
        mockQuery.mockImplementation(async (q: string) =>
          q.includes('VALUES ?heldCelex') && q.includes('"32019R0123(01)"^^xsd:string')
            ? [{ heldCelex: { type: 'literal', value: '32019R0123(01)' } }]
            : [],
        );
        const { result, ctx } = await resolve('Regulation (EU) No 2019/123');

        expect(result).toEqual({ found: false });
        expect(getEnrichment(ctx).notice).toBe(
          `No CELLAR work matches CELEX 32019R0123 (parsed from "Regulation (EU) No 2019/123"). ${swapNotice('2019', '123')} CELLAR holds 32019R0123(01). Pass that CELEX here or to eurlex_get_document.`,
        );
      });

      it.each<[string, string[], boolean]>([
        ['Regulation (EU) No 2019/2088', ['32019R2088'], true],
        ['Regulation 17/62', ['31962R0017'], true],
        ['Regulation (EU) No 2019/9999', [], false],
      ])('carries the swap notice of %j through both surfaces', async (identifier, held, found) => {
        holdsEach(...held);
        const result = await runToolContract(eurlex_lookup_celex, { identifier });
        const structured = result.structuredContent as { found?: boolean; notice?: string };
        const trailer = (result.content.at(-1) as { text?: string }).text ?? '';

        expect(result.isError).toBeFalsy();
        expect(structured.found).toBe(found);
        expect(structured.notice).toMatch(
          /Read \d+( \(\d{4}\))? as the year and \d+ as the number/,
        );
        expect(readCommonMark(trailer)).toBe(
          `⟨blockquote_open⟩\n\n${structured.notice}\n\n⟨blockquote_close⟩`,
        );
      });
    });

    function decisionRow(celex: string, title: string, canonical = true) {
      return {
        ...makeBinding(celex, { canonical, workUri: CELLAR + celex + (canonical ? '' : '-copy') }),
        title: { type: 'literal', value: title },
      };
    }

    it.each(['Decision No 3/71/ECSC', 'Decision 3/71/ECSC'])(
      'keeps S for %s when the D title is identical (#245)',
      async (identifier) => {
        const title = 'Decision No 3/71/ECSC of the Commission';
        mockQuery.mockImplementation(async (query: string) =>
          ['31971D0003', '31971S0003']
            .filter((id) => query.includes(id))
            .map((id) => decisionRow(id, title)),
        );
        const result = await callTool({ identifier });
        expect(result.structuredContent).toMatchObject({ found: true, celex_number: '31971S0003' });
        expect(contentText(result)).toContain('31971S0003');
        expect(sentQueries()).toHaveLength(1);
      },
    );

    it.each([
      '2012/602',
      '2014/553',
      '2014/554',
      '2014/555',
      '2014/556',
      '2014/562',
      '2014/565',
      '2014/573',
      '2014/585',
      'No 2014/556',
    ])('chooses the cited year-first twin for Decision %s/EU (#244)', async (citation) => {
      const pair = citation.replace('No ', '');
      const year = pair.slice(0, 4);
      const number = pair.slice(5);
      const b = `3${year}B0${number}`;
      const d = `3${year}D0${number}`;
      const title = `${pair}/EU: Decision of the European Parliament`;
      const rows = [
        decisionRow(d, `Decision No\u00a0${number}/${year}/EU of the European Parliament`),
        decisionRow(b, title),
        decisionRow(b, 'Unrelated title', false),
      ];
      mockQuery.mockResolvedValue(citation.startsWith('No') ? rows.reverse() : rows);
      const result = await callTool({ identifier: `Decision ${citation}/EU` });
      expect(result.structuredContent).toMatchObject({
        found: true,
        celex_number: b,
        title,
        notice: expect.stringContaining(d),
      });
      expect(contentText(result)).toContain(`**CELEX:** ${b}`);
      expect(contentText(result)).toContain(d);
      expect(contentText(result)).not.toContain('CELLAR holds no');
      if (citation.startsWith('No')) expect(contentText(result)).toContain('Read 2014 as the year');
      expect(sentQueries()).toEqual([expect.stringContaining(celexMatch(d, b))]);
    });

    it.each([
      ['Decision No 633/2009/EC', 'Decision of the European Parliament'],
      ['Decision No 633/2009/EC', 'Notice about 2009/633/EC: Decision'],
      ['Decision No 633/2009/EC', '2009/634/EC: Decision'],
      ['Decision No 633/2009/EC', '2009/633/EC: Statement of revenue'],
      ['Decision No 634/2009/EC', '2009/633/EC: Decision'],
      ['2009/633/EC: Council Decision', '2009/633/EC: Decision'],
      ['', '2009/633/EC: Decision'],
    ])('retains D without both self-citations (%s, %s)', async (d, b) => {
      mockQuery.mockResolvedValue([decisionRow('32009B0633', b), decisionRow('32009D0633', d)]);
      expect((await resolve('Decision 2009/633/EC')).result.celex_number).toBe('32009D0633');
    });

    it.each(['Commission Decision No 1699/2001/ECSC', 'Commission Decision 1699/2001/ECSC'])(
      'recognizes the D filing of %s (#245)',
      async (identifier) => {
        const title = 'Commission Decision No 1699/2001/ECSC of 28 August 2001';
        mockQuery.mockImplementation(async (q: string) =>
          q.includes('32001D1699') ? [decisionRow('32001D1699', title)] : [],
        );
        const result = await callTool({ identifier });
        expect(result.structuredContent).toMatchObject({
          found: true,
          celex_number: '32001D1699',
          title,
        });
        expect(contentText(result)).toContain('32001D1699');
        expect(sentQueries()).toEqual([
          expect.stringContaining(celexMatch('32001S1699', '32001D1699')),
        ]);
      },
    );

    it.each([
      '2002/938/ECSC: Commission Decision',
      'Commission Decision No 938/2002/EC',
      'Commission Decision No 939/2002/ECSC',
      'Commission Decision of 2002 amending Decision No 938/2002/ECSC',
      'Notice concerning Decision No 938/2002/ECSC',
      '',
    ])(
      'rejects unconfirmed D title %j even with a matching noncanonical copy (#245)',
      async (title) => {
        mockQuery
          .mockResolvedValueOnce([
            decisionRow('32002D0938', title),
            decisionRow('32002D0938', 'Decision No 938/2002/ECSC', false),
          ])
          .mockResolvedValue([]);
        const result = await callTool({ identifier: 'Decision No 938/2002/ECSC' });
        expect(result.structuredContent).toMatchObject({
          found: false,
          notice: expect.stringContaining('32002D0938'),
        });
        expect(contentText(result)).toContain('32002S0938');
        expect(contentText(result)).not.toContain(
          'No CELLAR work matches CELEX 32002S0938 or 32002D0938',
        );
        expect(sentQueries()[0]).toContain(celexMatch('32002S0938', '32002D0938'));
        expect(sentQueries()[1]).toContain('"32002S0938(01)"^^xsd:string');
        expect(sentQueries()[1]).not.toContain('32002D0938');
      },
    );

    it.each([
      ['Definitive adoption (EU, Euratom) 2018/251', '32018B0251'],
      ['Definitive adoption (EU, Euratom) 2016/836 of Amending budget No 1', '32016B0836'],
      ['2014/65/EU, Euratom: Definitive adoption', '32014B0065'],
      ['82/49/ECSC, EEC, Euratom: Final Adoption of the general budget', '31982B0049'],
      ['2005/144/EC, Euratom - Final Adoption', '32005B0144'],
      ['2004/356/EC, EURATOM#Final adoption', '32004B0356'],
      ['Final adoption 82/49/ECSC,EEC,Euratom (OJ L 1, p. 2).', '31982B0049'],
      ['DEFINITIVE\u00a0ADOPTION (EU,Euratom) 2018/251.', '32018B0251'],
    ])('resolves budget citation %s directly (#246)', async (identifier, celex) => {
      holds(celex);
      const result = await callTool({ identifier });
      expect(result.structuredContent).toMatchObject({ found: true, celex_number: celex });
      expect(result.structuredContent).not.toHaveProperty('notice');
      expect(contentText(result)).toContain(`**CELEX:** ${celex}`);
      expect(sentQueries()).toEqual([expect.stringContaining(celexMatch(celex))]);
    });

    it.each([
      '2014/65/EU, Euratom',
      'Final adoption of Amending budget No 1',
      '72/505/Euratom, ECSC, ECC: Formal record of the final adoption',
      '2014/65/EU, Bogus: Definitive adoption',
      '2014/65/EU: Final adoption extra',
      'Definitive adoption (EU, Unknown) 2018/251',
      'Amending budget No 1',
    ])('rejects %s before querying (#246)', async (identifier) => {
      const result = await callTool({ identifier });
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason: 'ambiguous_identifier' } },
      });
      expect(contentText(result)).toContain('ambiguous_identifier');
      expect(sentQueries()).toEqual([]);
    });

    it('keeps the stated year on a budget miss (#246)', async () => {
      holds('32018B0030');
      const result = await callTool({ identifier: 'Definitive adoption (EU, Euratom) 2017/30' });
      expect(result.structuredContent).toMatchObject({
        found: false,
        notice: expect.stringContaining('32017B0030'),
      });
      expect(contentText(result)).toContain('32017B0030');
      expect(sentQueries()[0]).toContain(celexMatch('32017B0030'));
    });

    it.each<[string, (n: number) => string]>([
      ['repeated openers', (n) => `82/49/ECSC: Final adoption (OJ ${'('.repeat(n)}`],
      [
        'a trailing line break',
        (n) => `2014/65/EU: Definitive adoption of ${'§1 x'.repeat(n / 4)}\ny`,
      ],
      ['breaks throughout', (n) => `82/49/ECSC${'  \r\n'.repeat(n / 4)}: Final typo`],
      ['whitespace before adoption', (n) => `Definitive${' '.repeat(n)}adoptions`],
      ['a domain list', (n) => `2014/65/EU${' '.repeat(n)},BOGUS: Final adoption`],
      ['overlapping prefixes', (n) => `Final ${'final '.repeat(n / 6)}typo`],
    ])(
      'parses budgets in linear time: %s (#246)',
      async (_label, shape) => {
        const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
        const setup = (n: number) => {
          const input = eurlex_lookup_celex.input.parse({ identifier: shape(n) });
          return () =>
            Promise.resolve(eurlex_lookup_celex.handler(input, ctx)).catch(() => undefined);
        };
        const small = setup(5_000);
        for (let size = 10_000; size <= 320_000; size *= 2) {
          const run = setup(size);
          let growth = Number.POSITIVE_INFINITY;
          let best = Number.POSITIVE_INFINITY;
          for (let round = 0; round < 5; round++) {
            const base = await bestCpuMs(small, 1);
            const cpu = await bestCpuMs(run, 1);
            best = Math.min(best, cpu);
            growth = Math.min(growth, cpu / Math.max(base, 0.01));
          }
          expect(best, `${size} characters, CPU ms`).toBeLessThan(150);
          expect(growth, `${size} characters vs 5000`).toBeLessThan(256);
        }
        expect(mockQuery).not.toHaveBeenCalled();
      },
      0,
    );

    // --- #232: Decisions CELLAR files under type B ---

    describe('Decisions CELLAR files under type B, its type for budget acts (#232)', () => {
      /** Pinned, as in the #234 block, so a swap notice names 2027 as next year. */
      beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-07-01T12:00:00Z'));
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      /**
       * Characterization: a year-first Decision CELLAR holds under `D` resolves to it in
       * one request with no notice, on both surfaces.
       */
      it.each<[string, string[], string]>([
        ['Decision (EU) 2015/1814', ['32015D1814'], '32015D1814'],
        ['Decision 80/257/ECSC', ['31980D0257', '31980S0257'], '31980D0257'],
      ])(
        'resolves %j, CELLAR holding %j, to %s in one request with no notice',
        async (citation, held, celex) => {
          holdsEach(...held);
          const result = await callTool({ identifier: citation });
          const structured = result.structuredContent as Record<string, unknown>;

          expect(result.isError).toBeFalsy();
          expect(structured).toMatchObject({ found: true, celex_number: celex });
          expect(structured).not.toHaveProperty('notice');
          expect(sentQueries()).toHaveLength(1);
          expect(contentText(result)).toContain(`**CELEX:** ${celex}`);
          expect(contentText(result)).not.toContain('CELLAR holds no');
        },
      );

      /** The rows CELLAR answers for three type-B works, read live on 2026-12-18 (titles cut after their subject). */
      const TYPE_B_WORKS: Record<
        string,
        { work: string; type: string; date: string; title: string }
      > = {
        '32017B1615': {
          work: `${CELLAR}0b3a8493-a4f0-11e7-837e-01aa75ed71a1`,
          type: 'DEC',
          date: '2017-04-27',
          title:
            'Decision (EU, Euratom) 2017/1615 of the European Parliament of 27 April 2017 on the closure of the accounts of the general budget of the European Union for the financial year 2015, Section III — Commission',
        },
        '32006B0831': {
          work: `${CELLAR}74ad3697-4de7-4dde-ad1e-1c2bfd278749`,
          type: 'DEC',
          date: '2006-04-27',
          title:
            '2006/831/EC: Decision of the European Parliament of 27 April 2006 on the closure of the accounts of the European Environment Agency for the financial year 2004',
        },
        '32002B0448': {
          work: `${CELLAR}604a3ace-f882-4891-bf6d-6348d5722f57`,
          type: 'BUDGET',
          date: '2002-04-10',
          title:
            '2002/448/ECSC: Decision of the European Parliament of 10 April 2002 concerning discharge in respect of the implementation of the budget of the European Coal and Steel Community (ECSC) for the 2000 financial year',
        },
      };

      /** CELLAR holding the works above and nothing else: a lookup answers the row of each it names. */
      function holdsTypeB(): void {
        mockQuery.mockImplementation(async (q: string) =>
          Object.entries(TYPE_B_WORKS)
            .filter(([celex]) => q.includes(`"${celex}"^^xsd:string`))
            .map(([celex, { work, type, date, title }]) => ({
              celexNumber: { type: 'literal', value: celex },
              work: { type: 'uri', value: work },
              type: { type: 'uri', value: `${RESOURCE_TYPE}${type}` },
              date: { type: 'literal', value: date },
              title: { type: 'literal', value: title },
              canonicalAlias: {
                type: 'uri',
                value: `http://publications.europa.eu/resource/celex/${celex}`,
              },
            })),
        );
      }

      const filedUnderB = (tried: string, celex: string) =>
        `CELLAR holds no ${tried}; it files this Decision under type B, its type for budget acts, as ${celex}.`;

      it.each<[string, string, string[], string, string]>([
        [
          'Decision (EU, Euratom) 2017/1615',
          '32017B1615',
          ['32017D1615', '32017B1615'],
          'Decision',
          filedUnderB('32017D1615', '32017B1615'),
        ],
        [
          'Decision 2006/831/EC',
          '32006B0831',
          ['32006D0831', '32006B0831'],
          'Decision',
          filedUnderB('32006D0831', '32006B0831'),
        ],
        [
          'Decision 2002/448/ECSC',
          '32002B0448',
          ['32002D0448', '32002S0448', '32002B0448'],
          'Budget',
          filedUnderB('32002D0448 or 32002S0448', '32002B0448'),
        ],
      ])(
        'resolves %j to the type-B work %s in one request, with the notice, on both surfaces',
        async (citation, celex, sent, resourceType, notice) => {
          holdsTypeB();
          const result = await callTool({ identifier: citation });
          const blocks = result.content.map((b) => (b as { text?: string }).text ?? '');
          const work = TYPE_B_WORKS[celex];

          expect(result.isError).toBeFalsy();
          expect(result.structuredContent).toEqual({
            found: true,
            work_uri: work?.work,
            celex_number: celex,
            resource_type: resourceType,
            date: work?.date,
            title: work?.title,
            notice,
          });
          expect(sentQueries()).toEqual([expect.stringContaining(celexMatch(...sent))]);
          const read = readCommonMark(blocks.at(0) ?? '');
          expect(read).toContain(`⟨strong⟩CELEX:⟨/strong⟩ ${celex}\n`);
          expect(read).toContain(`⟨strong⟩Type:⟨/strong⟩ ${resourceType}\n`);
          expect(read).toContain(`⟨strong⟩Title:⟨/strong⟩ ${work?.title}`);
          expect(readCommonMark(blocks.at(-1) ?? '')).toBe(
            `⟨blockquote_open⟩\n\n${notice}\n\n⟨blockquote_close⟩`,
          );
        },
      );

      it('names the swap, then the type-B filing, for "Decision (EU, Euratom) No 2017/1615", on both surfaces', async () => {
        holdsTypeB();
        const result = await callTool({ identifier: 'Decision (EU, Euratom) No 2017/1615' });
        const structured = result.structuredContent as { notice?: string };
        const notice = `Read 2017 as the year and 1615 as the number: 1615 names no year from 1951 to 2027. ${filedUnderB('32017D1615', '32017B1615')}`;

        expect(structured).toMatchObject({ found: true, celex_number: '32017B1615', notice });
        expect(sentQueries()).toEqual([
          expect.stringContaining(celexMatch('32017D1615', '32017B1615')),
        ]);
        const trailer = (result.content.at(-1) as { text?: string }).text ?? '';
        expect(readCommonMark(trailer)).toBe(
          `⟨blockquote_open⟩\n\n${notice}\n\n⟨blockquote_close⟩`,
        );
      });

      /**
       * `B` is the last candidate of a Decision read year first, after a swap too, and of
       * no other citation: a Decision read number first, and every other act type, sends
       * what it did before.
       */
      it.each<[string, string[]]>([
        ['Decision (EU) 2015/1814', ['32015D1814', '32015B1814']],
        ['Commission Decision 2010/413/CFSP', ['32010D0413', '32010B0413']],
        ['Decision 2002/262/EC,ECSC,Euratom', ['32002D0262', '32002B0262']],
        ['Decision 2002/448/ECSC', ['32002D0448', '32002S0448', '32002B0448']],
        ['Decision 77/807/ECSC', ['31977D0807', '31977S0807', '31977B0807']],
        ['Decision (EU, Euratom) No 2017/1615', ['32017D1615', '32017B1615']],
        ['Commission Decision No 2002/938/ECSC', ['32002D0938', '32002S0938', '32002B0938']],
        ['Decision No 1313/2013/EU', ['32013D1313']],
        ['Decision No 3632/93/ECSC', ['31993S3632', '31993D3632']],
        ['Commission Decision (EEC) No 1981/78/ECSC', ['31978S1981', '31978D1981']],
        ['Commission Decision 2514/76/ECSC', ['31976S2514', '31976D2514']],
        ['Regulation (EU) 2016/679', ['32016R0679']],
        ['Directive 95/46/EC', ['31995L0046']],
        ['Council Framework Decision 2002/584/JHA', ['32002F0584']],
        ['Joint Action 2008/124/CFSP', ['32008E0124']],
        ['Common Position 2003/444/CFSP', ['32003E0444']],
      ])('sends %j as %j, in that order', async (citation, sent) => {
        holdsEach();
        await resolve(citation);
        const query = sentQueries()[0] ?? '';

        expect(query).toContain(celexMatch(...sent));
        expect([...new Set(query.match(/3\d{4}B\d{4}/g))]).toEqual(
          sent.filter((celex) => celex.includes('B')),
        );
      });

      /**
       * A held `D` or `S` resolves as it did before `B` joined the candidates (#232), even
       * where CELLAR also holds a type-B work under the same numbers.
       */
      it.each<[string, string[], string[], string]>([
        [
          'Decision 2014/556/EU',
          ['32014D0556', '32014B0556'],
          ['32014D0556', '32014B0556'],
          '32014D0556',
        ],
        [
          'Decision 80/257/ECSC',
          ['31980D0257', '31980S0257', '31980B0257'],
          ['31980D0257', '31980S0257', '31980B0257'],
          '31980D0257',
        ],
        [
          'Decision 73/287/ECSC',
          ['31973S0287', '31973B0287'],
          ['31973D0287', '31973S0287', '31973B0287'],
          '31973S0287',
        ],
      ])(
        'serves %j, CELLAR holding %j, from its first held candidate with no notice',
        async (citation, held, sent, celex) => {
          holdsEach(...held);
          const result = await callTool({ identifier: citation });
          const structured = result.structuredContent as Record<string, unknown>;

          expect(structured).toMatchObject({ found: true, celex_number: celex });
          expect(structured).not.toHaveProperty('notice');
          expect(sentQueries()).toEqual([expect.stringContaining(celexMatch(...sent))]);
          expect(contentText(result)).not.toContain('type B');
        },
      );

      it('names every CELEX tried on both surfaces of a miss, then checks the first one convention away', async () => {
        holdsEach();
        const result = await callTool({ identifier: 'Decision 2017/9999/EU' });
        const notice = String((result.structuredContent as { notice?: string }).notice);
        const queries = sentQueries();

        expect(result.structuredContent).toMatchObject({ found: false });
        expect(notice).toBe(
          'No CELLAR work matches CELEX 32017D9999 or 32017B9999 (parsed from "Decision 2017/9999/EU"). A CELEX reads {sector}{year}{type}{number} (e.g. 32016R0679); an OJ citation resolves when it names its act type and year (e.g. "Regulation (EU) 2016/679"). To find the act by title words or a partial CELEX, use eurlex_search_documents with keyword.',
        );
        expect(contentText(result)).toContain('CELEX 32017D9999 or 32017B9999');
        expect(queries).toHaveLength(2);
        expect(queries[0]).toContain(celexMatch('32017D9999', '32017B9999'));
        expect(queries[1]).toContain('"32017D9999(01)"^^xsd:string');
        expect(queries[1]).not.toContain('32017B9999');
      });

      /**
       * A type-B work's rows vary: CELLAR can hold its CELEX under a copy beside the
       * canonical work, and either may lack a type, date, or English title. Every row of
       * the CELEX is kept, so the canonical work is served whatever order CELLAR sends.
       */
      it('serves the canonical work of a type-B CELEX held by several, a sparse copy first', async () => {
        const canonical = `${CELLAR}0b3a8493-a4f0-11e7-837e-01aa75ed71a1`;
        mockQuery.mockImplementation(async (q: string) =>
          q.includes('"32017B1615"^^xsd:string')
            ? [
                {
                  celexNumber: { type: 'literal', value: '32017B1615' },
                  work: { type: 'uri', value: `${CELLAR}ffffffff-0000-0000-0000-000000000000` },
                },
                {
                  celexNumber: { type: 'literal', value: '32017B1615' },
                  work: { type: 'uri', value: canonical },
                  canonicalAlias: {
                    type: 'uri',
                    value: 'http://publications.europa.eu/resource/celex/32017B1615',
                  },
                },
              ]
            : [],
        );
        const result = await callTool({ identifier: 'Decision (EU, Euratom) 2017/1615' });

        expect(result.structuredContent).toEqual({
          found: true,
          work_uri: canonical,
          celex_number: '32017B1615',
          notice: filedUnderB('32017D1615', '32017B1615'),
        });
        expect(sentQueries()).toHaveLength(1);
      });
    });

    // --- #279: recommendation citations (sector 3 type H, and K for sole-ECSC) ---

    describe('recommendation citations (#279)', () => {
      /** Pinned, so a swap notice names 2027 as next year in every run. */
      beforeEach(() => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-07-01T12:00:00Z'));
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      /** Captured live CELLAR rows for recommendation shapes (2026-12-23). */
      const RECO_WORKS: Record<string, { work: string; date: string; title: string }> = {
        '32003H0361': {
          work: `${CELLAR}6ca8d655-126b-4a42-ada4-e9058fa45155`,
          date: '2003-05-06',
          title:
            'Commission Recommendation of 6 May 2003 concerning the definition of micro, small and medium-sized enterprises (Text with EEA relevance) (notified under document number C(2003) 1422)',
        },
        '32021H1086': {
          work: `${CELLAR}887cd7da-dd2a-11eb-895a-01aa75ed71a1`,
          date: '2021-06-23',
          title:
            'Commission Recommendation (EU) 2021/1086 of 23 June 2021 on building a Joint Cyber Unit',
        },
        '32020H0912': {
          work: `${CELLAR}77c3d4b7-bb7d-11ea-811c-01aa75ed71a1`,
          date: '2020-06-30',
          title:
            'Council Recommendation (EU) 2020/912 of 30 June 2020 on the temporary restriction on non-essential travel into the EU and the possible lifting of such restriction',
        },
        '31999H0519': {
          work: `${CELLAR}9509b04f-1df0-4221-bfa2-c7af77975556`,
          date: '1999-07-12',
          title:
            '1999/519/EC: Council Recommendation of 12 July 1999 on the limitation of exposure of the general public to electromagnetic fields (0 Hz to 300 GHz)',
        },
        '32006H0962': {
          work: `${CELLAR}0259ec35-9594-4648-b5a4-fb2b23218096`,
          date: '2006-12-18',
          title:
            'Recommendation of the European Parliament and of the Council of 18 December 2006 on key competences for lifelong learning',
        },
        '32026H1834': {
          work: `${CELLAR}32026H1834-work`,
          date: '2026-07-20',
          title:
            'Commission Recommendation (EU) 2026/1834 of 20 July 2026 on optional model clauses developed pursuant to Regulation (EU) 2024/1787 of the European Parliament and of the Council on the reduction of methane emissions in the energy sector and amending Regulation (EU) 2019/942',
        },
        '31975H0436': {
          work: `${CELLAR}31975H0436-work`,
          date: '1975-03-03',
          title:
            '75/436/Euratom, ECSC, EEC: Council Recommendation of 3 March 1975 regarding cost allocation and action by public authorities on environmental matters',
        },
        '31979H0167': {
          work: `${CELLAR}31979H0167-work`,
          date: '1979-02-05',
          title:
            '79/167/ECSC, EEC, Euratom: Council recommendation of 5 February 1979 on the reduction of energy requirements for buildings in the Community',
        },
        '31986H0037': {
          work: `${CELLAR}31986H0037-work`,
          date: '1986-02-28',
          title:
            '86/37/EEC, ECSC: Recommendation of the Commission of 28 February 1986 to the Member States on the extension of the period of validity of the transitional measures',
        },
        '31979K3018': {
          work: `${CELLAR}9a30d662-2bbc-4d86-9a75-4f421b86ec97`,
          date: '1979-12-21',
          title:
            'Commission Recommendation No 3018/79/ECSC of 21 December 1979 on protection against dumped or subsidized imports from countries not members of the European Coal and Steel Community',
        },
        '31979K0267': {
          work: `${CELLAR}31979K0267-work`,
          date: '1979-02-09',
          title:
            'Commission Recommendation 267/79/ECSC of 9 February 1979 imposing a provisional anti-dumping duty',
        },
        '31996K2393': {
          work: `${CELLAR}31996K2393-work`,
          date: '1996-12-16',
          title:
            'Commission Recommendation No 2393/96/ECSC of 16 December 1996 amending Recommendation 91/141/ECSC concerning the questionnaires contained in the Annex',
        },
        '31977K0329': {
          work: `${CELLAR}a25f8b74-1cee-4b15-95e0-cb09abc6e4d2`,
          date: '1977-04-15',
          title:
            '77/329/ECSC: Commission Recommendation of 15 April 1977 on protection against dumping or the granting of bounties or subsidies by countries which are not members of the European Coal and Steel Community',
        },
        '31988K0027': {
          work: `${CELLAR}31988K0027-work`,
          date: '1987-12-22',
          title:
            '88/27/ECSC: Commission Recommendation of 22 December 1987 amending High Authority recommendation No 1/64 of 15 January 1964',
        },
        '31991H0141': {
          work: `${CELLAR}31991H0141-work`,
          date: '1991-01-31',
          title:
            '91/141/ECSC: Commission Recommendation of 31 January 1991 concerning coal statistics',
        },
        '31994H0780': {
          work: `${CELLAR}31994H0780-work`,
          date: '1994-11-16',
          title:
            '94/780/ECSC: Commission Recommendation of 16 November 1994 concerning steel merchants statistics',
        },
      };

      function holdsRecos(...celexList: string[]): void {
        const subset = new Set(celexList.length > 0 ? celexList : Object.keys(RECO_WORKS));
        mockQuery.mockImplementation(async (q: string) =>
          Object.entries(RECO_WORKS)
            .filter(([celex]) => subset.has(celex) && q.includes(`"${celex}"^^xsd:string`))
            .map(([celex, { work, date, title }]) => ({
              celexNumber: { type: 'literal', value: celex },
              work: { type: 'uri', value: work },
              type: { type: 'uri', value: `${RESOURCE_TYPE}RECO` },
              date: { type: 'literal', value: date },
              title: { type: 'literal', value: title },
              canonicalAlias: {
                type: 'uri',
                value: `http://publications.europa.eu/resource/celex/${celex}`,
              },
            })),
        );
      }

      /**
       * Characterization: existing Regulation, Directive, and Decision citations whose
       * full title mentions a Recommendation resolve to their own act type.
       */
      it.each<[string, string]>([
        [
          'Regulation (EU) 2024/1787 of 13 June 2024 repealing Commission Recommendation 2003/361/EC',
          '32024R1787',
        ],
        ['Directive 95/46/EC of 24 October 1995 following Recommendation 81/679/EEC', '31995L0046'],
        [
          'Decision (EU) 2015/1814 of 6 October 2015 amending Recommendation 2003/361/EC',
          '32015D1814',
        ],
      ])(
        'keeps resolving %j to its own act type %s when its title mentions a Recommendation',
        async (citation, celex) => {
          holdsEach(celex);
          const result = await callTool({ identifier: citation });

          expect(result.isError).toBeFalsy();
          expect(result.structuredContent).toMatchObject({ found: true, celex_number: celex });
          expect(sentQueries()).toHaveLength(1);
          expect(sentQueries()[0]).toContain(`"${celex}"^^xsd:string`);
          expect(sentQueries()[0]).not.toContain('32003H0361');
        },
      );

      it.each<[string, string, string[]?]>([
        ['Commission Recommendation 2003/361/EC', '32003H0361'],
        ['Recommendation (EU) 2021/1086', '32021H1086'],
        ['Council Recommendation (EU) 2020/912', '32020H0912'],
        ['Council Recommendation 1999/519/EC', '31999H0519'],
        ['European Parliament and Council Recommendation 2006/962/EC', '32006H0962'],
        ['Recommendation 2021/1086', '32021H1086'],
        ['commission recommendation 2003/361/ec', '32003H0361'],
        ['Recommendation (EU, Euratom) 2021/1086', '32021H1086'],
        ['Council Recommendation 75/436/Euratom, ECSC, EEC', '31975H0436'],
        ['Council Recommendation 79/167/ECSC, EEC, Euratom', '31979H0167'],
        ['Recommendation 86/37/EEC, ECSC', '31986H0037'],
        ['Commission Recommendation No 3018/79/ECSC', '31979K3018'],
        ['Commission Recommendation (ECSC) No 3018/79', '31979K3018'],
        ['Commission Recommendation No 2393/96/ECSC', '31996K2393'],
        ['Commission Recommendation 77/329/ECSC', '31977K0329', ['31977K0329', '31977H0329']],
        ['Commission Recommendation 88/27/ECSC', '31988K0027', ['31988K0027', '31988H0027']],
        ['Commission Recommendation 91/141/ECSC', '31991H0141', ['31991K0141', '31991H0141']],
        ['Commission Recommendation 94/780/ECSC', '31994H0780', ['31994K0780', '31994H0780']],
        ['Commission Recommendation 2003/361/EC (OJ L 124, 20.5.2003, p. 36).', '32003H0361'],
        [
          'Commission Recommendation (EU) 2026/1834 of 20 July 2026 on optional model clauses developed pursuant to Regulation (EU) 2024/1787',
          '32026H1834',
        ],
      ])(
        'resolves %j to %s in one query on both surfaces with no notice',
        async (citation, celex, sent = [celex]) => {
          holdsRecos();
          const result = await callTool({ identifier: citation });
          const work = RECO_WORKS[celex];

          expect(result.isError).toBeFalsy();
          expect(result.structuredContent).toEqual({
            found: true,
            work_uri: work?.work,
            celex_number: celex,
            resource_type: 'Recommendation',
            date: work?.date,
            title: work?.title,
          });
          expect(sentQueries()).toEqual([expect.stringContaining(celexMatch(...sent))]);
          const read = readCommonMark(contentText(result));
          expect(read).toContain(`⟨strong⟩CELEX:⟨/strong⟩ ${celex}\n`);
          expect(read).toContain('⟨strong⟩Type:⟨/strong⟩ Recommendation\n');
          expect(read).toContain(`⟨strong⟩Title:⟨/strong⟩ ${work?.title}`);
        },
      );

      it('prefers K over H for a year-first sole-ECSC Recommendation when both are held', async () => {
        holdsEach('31977K0329', '31977H0329');
        const result = await callTool({ identifier: 'Commission Recommendation 77/329/ECSC' });

        expect(result.structuredContent).toMatchObject({ found: true, celex_number: '31977K0329' });
        expect(result.structuredContent).not.toHaveProperty('notice');
        expect(sentQueries()).toEqual([
          expect.stringContaining(celexMatch('31977K0329', '31977H0329')),
        ]);
      });

      const swapNotice = (year: string, number: string, slot = number) =>
        `Read ${year} as the year and ${number} as the number: ${slot} names no year from 1951 to 2027.`;

      it.each<[string, string, string[], string]>([
        [
          'Recommendation (EU) No 2021/1086',
          '32021H1086',
          ['32021H1086'],
          swapNotice('2021', '1086'),
        ],
        [
          'Commission Recommendation 3018/79/ECSC',
          '31979K3018',
          ['31979K3018'],
          swapNotice('79 (1979)', '3018'),
        ],
        [
          'Commission Recommendation 267/79/ECSC',
          '31979K0267',
          ['31979K0267'],
          swapNotice('79 (1979)', '267'),
        ],
        [
          'Commission Recommendation No 77/329/ECSC',
          '31977K0329',
          ['31977K0329', '31977H0329'],
          swapNotice('77 (1977)', '329'),
        ],
      ])(
        'swaps reversed numbers in %j to %s with the swap notice on both surfaces',
        async (citation, celex, sent, notice) => {
          holdsRecos();
          const result = await callTool({ identifier: citation });
          const blocks = result.content.map((b) => (b as { text?: string }).text ?? '');

          expect(result.isError).toBeFalsy();
          expect(result.structuredContent).toMatchObject({
            found: true,
            celex_number: celex,
            notice,
          });
          expect(sentQueries()).toEqual([expect.stringContaining(celexMatch(...sent))]);
          expect(readCommonMark(blocks.at(-1) ?? '')).toBe(
            `⟨blockquote_open⟩\n\n${notice}\n\n⟨blockquote_close⟩`,
          );
        },
      );

      it.each<[string, string, string[], string]>([
        [
          'Recommendation (EU) 2021/9999',
          'CELEX 32021H9999',
          ['32021H9999'],
          '"32021H9999(01)"^^xsd:string',
        ],
        [
          'Commission Recommendation No 9999/79/ECSC',
          'CELEX 31979K9999',
          ['31979K9999'],
          '"31979K9999(01)"^^xsd:string',
        ],
        [
          'Commission Recommendation 1991/9999/ECSC',
          'CELEX 31991K9999 or 31991H9999',
          ['31991K9999', '31991H9999'],
          '"31991K9999(01)"^^xsd:string',
        ],
      ])(
        'returns found: false naming %s and runs the held-CELEX check for unheld %j',
        async (citation, tried, sent, heldProbe) => {
          mockQuery.mockResolvedValue([]);
          const result = await callTool({ identifier: citation });
          const notice = String((result.structuredContent as { notice?: string }).notice);

          expect(result.isError).toBeFalsy();
          expect(result.structuredContent).toMatchObject({ found: false });
          expect(notice).toContain(`No CELLAR work matches ${tried} (parsed from "${citation}").`);
          expect(contentText(result)).toContain(tried);
          expect(sentQueries()).toHaveLength(2);
          expect(sentQueries()[0]).toContain(celexMatch(...sent));
          expect(sentQueries()[1]).toContain(heldProbe);
        },
      );

      it('reports a held sibling ordinal for an unheld bare recommendation CELEX', async () => {
        mockQuery
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([{ heldCelex: { type: 'literal', value: '32014H0729(21)' } }]);
        const result = await callTool({ identifier: 'Recommendation (EU) 2014/729' });
        const notice = String((result.structuredContent as { notice?: string }).notice);

        expect(result.structuredContent).toMatchObject({ found: false });
        expect(notice).toContain('No CELLAR work matches CELEX 32014H0729');
        expect(notice).toContain('CELLAR holds 32014H0729(21).');
        expect(contentText(result)).toContain('CELLAR holds 32014H0729(21).');
        expect(sentQueries()).toHaveLength(2);
      });

      it('omits sparse upstream fields on both surfaces without fabricating values', async () => {
        mockQuery.mockResolvedValue([makeBinding('31959K0211', { canonical: true })]);
        const result = await callTool({ identifier: 'Commission Recommendation No 211/59/ECSC' });

        expect(result.structuredContent).toEqual({
          found: true,
          work_uri: `${CELLAR}31959K0211`,
          celex_number: '31959K0211',
        });
        const text = contentText(result);
        expect(text).toContain('**CELEX:** 31959K0211');
        expect(text).not.toContain('**Type:**');
        expect(text).not.toContain('**Date:**');
        expect(text).not.toContain('**Title:**');
      });

      it('does not parse a recommendation citation under forced identifier_type "celex"', async () => {
        holdsRecos('32021H1086');
        const result = await callTool({
          identifier: 'Recommendation (EU) 2021/1086',
          identifier_type: 'celex',
        });

        expect(result.structuredContent).toMatchObject({ found: false });
        expect(sentQueries()[0]).toContain('"RECOMMENDATION (EU) 2021/1086"^^xsd:string');
      });

      it.each([
        'Council Recommendation of 11 December 2026',
        'Council Recommendation of 11 December 2026 Allowing Portugal to deviate from the maximum growth rates of net expenditure as set by the Council under Regulation (EU) 2024/1263 (Activation of the national escape clause)',
        'Council Recommendation allowing Portugal to deviate under Regulation (EU) 2024/1263',
        'Recommendation ECB/2026/29',
        'Recommendation ESRB/2026/4',
        'Recommendation No 17',
        'Recommendation No 1-64',
        'Recommendations 2003/361/EC',
        'Recommendation (EU) 2021/1086 and Directive 95/46/EC',
        'Recommendation 2003/361/XYZ',
        'Recommendation (EU) 2021/1086..',
      ])(
        'raises ambiguous_identifier for unnumbered or malformed %j with no CELLAR call',
        async (identifier) => {
          const result = await callTool({ identifier });

          expect(result.isError).toBe(true);
          expect(result.structuredContent).toMatchObject({
            error: {
              code: JsonRpcErrorCode.ValidationError,
              data: { reason: 'ambiguous_identifier' },
            },
          });
          expect(mockQuery).not.toHaveBeenCalled();
        },
      );

      it.each(['ECB/2026/29', 'ESRB/2026/4'])(
        'keeps bare %j on the pre-existing CELEX miss path rather than fabricating an H/K CELEX',
        async (identifier) => {
          mockQuery.mockResolvedValue([]);
          const result = await callTool({ identifier });

          expect(result.isError).toBeFalsy();
          expect(result.structuredContent).toMatchObject({ found: false });
          expect(sentQueries()).toHaveLength(1);
          expect(sentQueries()[0]).toContain(`"${identifier}"^^xsd:string`);
          expect(sentQueries()[0]).not.toMatch(/32026[HK]/);
        },
      );

      it('names recommendation citations in input.identifier and ambiguous_identifier recovery', () => {
        const identifierDesc = eurlex_lookup_celex.input.shape.identifier.description ?? '';
        const recovery =
          eurlex_lookup_celex.errors?.find((e) => e.reason === 'ambiguous_identifier')?.recovery ??
          '';

        expect(identifierDesc).toContain('Recommendation 2003/361/EC');
        expect(identifierDesc).toContain('3018/79/ECSC');
        expect(recovery).toContain('Recommendation 2003/361/EC');
      });

      it.each<[string, (n: number) => string]>([
        ['repeated openers', (n) => `Recommendation 2003/361/EC (OJ ${'('.repeat(n)}`],
        ['unclosed OJ reference', (n) => `Recommendation 2003/361/EC (OJ ${'x'.repeat(n)}`],
        ['overlapping prefixes', (n) => `Recommendation ${'Recommendation '.repeat(n / 15)}typo`],
        ['whitespace before opener', (n) => `Recommendation 2003/361/EC${' '.repeat(n)}(`],
        [
          'one long line ending in a break',
          (n) => `Recommendation 2003/361/EC (OJ ${'§1 x'.repeat(n / 4)}\ny`,
        ],
        ['breaks throughout', (n) => `Recommendation (${'  \r\n'.repeat(n / 4)}x`],
      ])(
        'parses recommendation inputs in linear time: %s (#279)',
        async (_label, shape) => {
          const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
          const time = async (size: number) => {
            const input = eurlex_lookup_celex.input.parse({ identifier: shape(size) });
            await expect(eurlex_lookup_celex.handler(input, ctx)).rejects.toMatchObject({
              data: { reason: 'ambiguous_identifier' },
            });
            const calls = Math.max(1, Math.round(80_000 / size));
            const batch = await bestCpuMs(async () => {
              for (let call = 0; call < calls; call++) {
                await Promise.resolve(eurlex_lookup_celex.handler(input, ctx)).catch(
                  () => undefined,
                );
              }
            });
            expect(batch, `${size} characters: ${batch.toFixed(3)} ms CPU`).toBeLessThan(150);
            return batch / calls;
          };
          const baselines: number[] = [];
          const timings: number[] = [];
          for (const size of [10_000, 20_000, 40_000, 80_000, 160_000, 320_000]) {
            baselines.push(await time(5_000));
            timings.push(await time(size));
          }
          const largest = timings.at(-1) ?? 0;
          expect(
            largest / Math.max(...baselines, 0.001),
            JSON.stringify({ baselines, timings }),
          ).toBeLessThan(256);
          expect(mockQuery).not.toHaveBeenCalled();
        },
        0,
      );
    });
  });

  // --- #170: Official Journal references ---

  describe('Official Journal references (#170)', () => {
    const literal = (value: string) => ({ type: 'literal', value });

    /** A grouped issue row, as the OJ issue query returns it. */
    function issueRow(published: string, celex?: string, english = true, englishPaged = true) {
      return {
        published: literal(published),
        englishPaged: literal(englishPaged ? '1' : '0'),
        ...(celex ? { celex: literal(celex), english: literal(english ? '1' : '0') } : {}),
      };
    }

    /**
     * OJ issues as CELLAR holds them (measured live, 2026-10-24): the rows the issue
     * query returns for `page`, the one first page each holds here. Any other page
     * answers the issue's date with no CELEX.
     */
    const OJ_ISSUES: Record<string, { page: number; rows: ReturnType<typeof issueRow>[] }> = {
      'oj:JOL_1995_281_R': { page: 31, rows: [issueRow('1995-11-23', '31995L0046')] },
      'oj:JOL_1996_281_R': { page: 0, rows: [issueRow('1996-10-31')] },
      'oj:JOL_2016_119_R': { page: 1, rows: [issueRow('2016-05-04', '32016R0679')] },
      'oj:JOL_2022_042_I': { page: 1, rows: [issueRow('2022-02-23', '32022R0259')] },
      'oj:JOC_2012_326_R': { page: 47, rows: [issueRow('2012-10-26', '12012E/TXT')] },
      'oj:JOP_1962_013_R': {
        page: 204,
        rows: [issueRow('1962-02-21', '31962R0017', false, false)],
      },
      'oj:JOL_2018_127_R': {
        page: 2,
        rows: [
          issueRow('2018-05-23', '32016R0679R(02)'),
          issueRow('2018-05-23', '32017R0821R(01)', false),
        ],
      },
      'oj:JOL_2018_012_R': {
        page: 1,
        rows: [issueRow('2018-01-17', '22018X0117(01)'), issueRow('2018-01-17', '22018X0117(02)')],
      },
      'oj:JOC_1990_277_R': { page: 3, rows: [issueRow('1990-11-05', '51990PC0314(01)')] },
    };
    const ACT_RECORDS: Record<string, { celex: string; published: string }> = {
      'oj:L_202401689': { celex: '32024R1689', published: '2024-07-12' },
      'oj:C_202402664': { celex: '52023AP0365', published: '2024-04-29' },
    };
    const HELD_CELEX = new Set([
      ...Object.values(OJ_ISSUES).flatMap(({ rows }) => rows.flatMap((r) => r.celex?.value ?? [])),
      ...Object.values(ACT_RECORDS).map((act) => act.celex),
    ]);

    /**
     * CELLAR answering the OJ issue query for the cited page only (the query filters
     * on it), the act-by-act query, and the typed CELEX lookup for every CELEX above.
     */
    function holdsOj(): void {
      mockQuery.mockImplementation(async (q: string) => {
        const id = /cdm:work_id_document "(oj:[^"]+)"\^\^xsd:string/.exec(q)?.[1];
        if (id) {
          const act = ACT_RECORDS[id];
          if (act) return [{ celex: literal(act.celex), published: literal(act.published) }];
          const issue = OJ_ISSUES[id];
          if (!issue) return [];
          const page = Number(/FILTER\(xsd:integer\(\?page\) = (\d+)\)/.exec(q)?.[1]);
          if (page === issue.page) return issue.rows;
          const [{ published, englishPaged } = issueRow('')] = issue.rows;
          return [{ published, englishPaged }];
        }
        const celex = /resource_legal_id_celex "([^"]+)"\^\^xsd:string/.exec(q)?.[1];
        return celex && HELD_CELEX.has(celex)
          ? [
              makeBinding(celex, {
                type: `${RESOURCE_TYPE}REG`,
                date: '2016-04-27',
                canonical: true,
              }),
            ]
          : [];
      });
    }

    async function lookup(identifier: string, identifierType?: 'auto' | 'celex') {
      const result = await runToolContract(eurlex_lookup_celex, {
        identifier,
        ...(identifierType ? { identifier_type: identifierType } : {}),
      });
      const structured = result.structuredContent as Record<string, unknown> & {
        error?: { data?: { reason?: string; recovery?: { hint?: string } } };
      };
      const queries = mockQuery.mock.calls.map((c) => c[0] as string);
      return { result, structured, queries };
    }

    beforeEach(holdsOj);

    it.each([
      ['OJ L 281, 23.11.1995, p. 31', '31995L0046'],
      ['OJ L 281 of 23.11.1995, p. 31–50', '31995L0046'],
      ['OJ L 42I, 23.2.2022, p. 1', '32022R0259'],
      ['OJ C 326, 26.10.2012, p. 47', '12012E/TXT'],
      ['OJ 13, 21.2.1962, p. 204/62', '31962R0017'],
      ['OJ 13, 21.2.1962, p. 204–211', '31962R0017'],
      ['OJ 1995 L 281, p. 31', '31995L0046'],
      ['OJ 1995 L 281/31', '31995L0046'],
      ['OJ L 119, 4.5.2016, p. 1–88', '32016R0679'],
      ['OJ L, 2024/1689, 12.7.2024', '32024R1689'],
      ['OJ C, C/2024/2664, 29.4.2024', '52023AP0365'],
      ['(OJ L 281, 23.11.1995, p. 31).', '31995L0046'],
      ['oj l 281, 23.11.1995, p. 31', '31995L0046'],
      ['OJ L 127, 23.5.2018, p. 2', '32016R0679R(02)'],
      // #172: the spellings EUR-Lex act texts and the Court use.
      ['OJ No L 281, 23. 11. 1995, p. 31.', '31995L0046'],
      ['[1995] OJ L281/31', '31995L0046'],
      ['OJ L 119, 4.5.2016, pp. 1–88', '32016R0679'],
      ['OJ L 2024/1689', '32024R1689'],
      ['OJ No C 277, 5. 11. 1990, p. 3', '51990PC0314(01)'],
    ])('resolves %j to %s with the output of that CELEX lookup', async (reference, celex) => {
      const viaReference = await lookup(reference);
      mockQuery.mockClear();
      const viaCelex = await lookup(celex);

      expect(viaReference.structured).toMatchObject({ found: true, celex_number: celex });
      expect(viaReference.structured).toEqual(viaCelex.structured);
      expect(viaReference.result.content).toEqual(viaCelex.result.content);
      // One OJ query, then exactly the query the CELEX lookup sends.
      expect(viaReference.queries).toHaveLength(2);
      expect(viaReference.queries[0]).toContain('cdm:work_id_document');
      expect(viaReference.queries[1]).toBe(viaCelex.queries[0]);
    });

    it('names each CELEX when the page starts several acts, on both surfaces', async () => {
      const { result, structured, queries } = await lookup('OJ L 12, 17.1.2018, p. 1');

      expect(result.isError).toBeFalsy();
      expect(Object.keys(structured).sort()).toEqual(['found', 'notice']);
      expect(structured.found).toBe(false);
      expect(structured.notice).toBe(
        'OJ reference "OJ L 12, 17.1.2018, p. 1" names the first page of 2 acts: 22018X0117(01), 22018X0117(02). Pass the CELEX of the one you want here or to eurlex_get_document.',
      );
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(readCommonMark(text)).toContain(structured.notice as string);
      expect(queries).toHaveLength(1);
    });

    it.each([
      [
        'a date that is not the issue’s',
        'OJ L 281, 23.11.1996, p. 31',
        'that issue was published on 1996-10-31, not on the date cited',
      ],
      [
        'a page no act starts on',
        'OJ L 281, 23.11.1995, p. 35',
        'no act with a CELEX starts on that page of the issue',
      ],
      ['an issue CELLAR does not hold', 'OJ L 999, 1.1.2018, p. 1', 'CELLAR holds no such issue'],
      [
        'an act-by-act date that is not the act’s',
        'OJ L, 2024/1689, 13.7.2024',
        'that act was published on 2024-07-12, not on the date cited',
      ],
      [
        'an act-by-act number no act carries',
        'OJ L, 2024/9999',
        'CELLAR holds no act under that number',
      ],
    ])('returns found: false with the notice for %s', async (_label, reference, reason) => {
      const { result, structured, queries } = await lookup(reference);

      expect(result.isError).toBeFalsy();
      expect(Object.keys(structured).sort()).toEqual(['found', 'notice']);
      const notice = String(structured.notice);
      expect(notice).toContain(`No CELLAR work matches OJ reference "${reference}": ${reason}.`);
      expect(notice).toContain('"OJ L 119, 4.5.2016, p. 1"');
      expect(notice).toContain('eurlex_search_documents with keyword');
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(readCommonMark(text)).toContain(notice);
      expect(queries).toHaveLength(1);
    });

    it.each(['OJ L 281', 'OJ L 119/1', 'OJ:L:2016:119:TOC', 'OJ 281, 23.11.1995, p. 31'])(
      'raises ambiguous_identifier for %j with no CELLAR call, naming the OJ reference form',
      async (identifier) => {
        const { structured, queries } = await lookup(identifier);

        expect(structured.error?.data?.reason).toBe('ambiguous_identifier');
        expect(structured.error?.data?.recovery?.hint).toContain('"OJ L 119, 4.5.2016, p. 1"');
        expect(queries).toEqual([]);
      },
    );

    it('parses an OJ reference only under auto', async () => {
      const { structured, queries } = await lookup('OJ L 281, 23.11.1995, p. 31', 'celex');

      expect(structured.found).toBe(false);
      expect(queries.join('\n')).not.toContain('work_id_document');
    });
  });

  // --- Outcomes the OJ spelling (#172) and Commission document (#179) readers keep ---

  describe('outcomes kept beside the newer readers (#172, #179)', () => {
    async function lookup(identifier: string, identifierType?: 'auto' | 'celex') {
      mockQuery.mockResolvedValue([]);
      const result = await runToolContract(eurlex_lookup_celex, {
        identifier,
        ...(identifierType ? { identifier_type: identifierType } : {}),
      });
      const structured = result.structuredContent as Record<string, unknown> & {
        error?: { data?: { reason?: string } };
      };
      return { structured, queries: mockQuery.mock.calls.map((c) => c[0] as string) };
    }

    it.each([
      ['a CELEX with a trailing period', '32016R0679.'],
      ['an OJ reference with no page', 'OJ No C 166, 3. 7. 1995'],
      [
        'two OJ references joined by "and"',
        'OJ No C 277, 5. 11. 1990, p. 3 and OJ No C 159, 17. 6. 1991, p 38',
      ],
      ['a year in round brackets', '(1995) OJ L281/31'],
      ['a bracketed year and a date', '[1995] OJ L 281, 23.11.1995, p. 31'],
      ['a slashed date', 'OJ L 281, 23/11/1995, p. 31'],
      ['a month-name date', 'OJ L 281, 23 November 1995, p. 31'],
      ['an issue and page with no year', 'OJ L 119/1'],
      ['an L-style number under C', 'OJ C 2024/2664'],
      ['a Commission decision number', 'C(2021) 4500 final'],
      ['a document number and a procedure together', 'COM(2021) 206 final – 2021/0106(COD)'],
    ])('raises ambiguous_identifier for %s with no CELLAR call', async (_label, identifier) => {
      const { structured, queries } = await lookup(identifier);

      expect(structured.error?.data?.reason).toBe('ambiguous_identifier');
      expect(queries).toEqual([]);
    });

    it('looks up an ECLI with a trailing period as typed, period included', async () => {
      const { structured, queries } = await lookup('ECLI:EU:C:2014:317.');

      expect(structured.found).toBe(false);
      expect(queries).toHaveLength(1);
      expect(queries[0]).toContain('"ECLI:EU:C:2014:317."^^xsd:string');
    });

    it.each([
      ['C(2021)4500', undefined],
      ['2021/0106', undefined],
      ['CELEX:COM(2021)206', undefined],
      ['COM(2021)206', 'celex' as const],
      ['COM/2021/206', 'celex' as const],
      ['2021/0106(COD)', 'celex' as const],
    ])(
      'looks %s (identifier_type %s) up as a CELEX, a miss',
      async (identifier, identifierType) => {
        const { structured, queries } = await lookup(identifier, identifierType);
        const celex = identifier.replace(/^CELEX:/, '');

        expect(structured.found).toBe(false);
        expect(structured.notice).toContain(`No CELLAR work matches CELEX ${celex}`);
        expect(queries).toHaveLength(1);
        expect(queries[0]).toContain(`?work cdm:resource_legal_id_celex "${celex}"^^xsd:string .`);
      },
    );
  });

  // --- #179: Commission document numbers and procedure references ---

  describe('Commission document numbers and procedure references (#179)', () => {
    /** The `comnat:` document ids CELLAR holds here, with the CELEX of the work carrying each. */
    const DOCUMENT_IDS: Record<string, string> = {
      'comnat:COM_2021_0206_FIN': '52021PC0206',
      'comnat:COM_2020_0066_FIN': '52020DC0066',
      'comnat:SWD_2021_0084_FIN': '52021SC0084',
      'comnat:JOIN_2020_0018_FIN': '52020JC0018',
      'comnat:SEC_2008_0085_FIN': '52008SC0085',
      'comnat:COM_2021_0278_FIN': '52021PC0278',
      'comnat:COM_2021_0278_FIN2': '52021PC0278R(01)',
      'comnat:COM_1990_0314_FIN': '51990DC0314',
      'comnat:COM_1990_0314(01)_FIN': '51990PC0314(01)',
      'comnat:COM_1990_0314(02)_FIN': '51990PC0314(02)',
      'comnat:COM_1990_0314(03)_FIN': '51990PC0314(03)',
      'comnat:COM_1990_0314(04)_FIN': '51990PC0314(04)',
    };
    /**
     * The procedure reference literals CELLAR holds here: one dossier each, with its
     * initiating act's CELEX, in the order CELLAR returns them, which is not CELEX order.
     */
    const PROCEDURES: Record<string, (string | undefined)[]> = {
      '2021/0106/COD': ['52021PC0206'],
      '2008/0264/CNS': ['52008PC0889'],
      '2008/0264/COD': ['52006PC0812'],
      '2000/0247/ACC': ['52000PC0641', '52000PC0609', '52000PC0640', '52000PC0616'],
      '2013/2145(BUD)': ['52013DC0450'],
      '2023/0077B/COD': ['52023PC0177'],
      '2022/132A/COD': [undefined],
      '2021/0053/COD': [undefined],
      '2016/0282/COD': ['52016PC0605', undefined],
      '2014/0204/NLE': [undefined],
      '1981/1012/CNS': [undefined],
      '1979/1030/CNS': [undefined, undefined],
      '2002/0296/CNS': [undefined],
    };
    /**
     * The CELEX of each act a dossier produced (#190), per dossier in `PROCEDURES`
     * order and in the order CELLAR returns them, as CELLAR held them on 2026-11-09.
     */
    const PRODUCED: Record<string, string[][]> = {
      '2021/0106/COD': [['32024R1689']],
      '2000/0247/ACC': [['32000R2228'], ['32000R2313'], ['32000R2227'], []],
      '2016/0282/COD': [['32018R1046', '32017R2393'], ['32017R2393']],
      '2014/0204/NLE': [['32014R0747']],
      '1981/1012/CNS': [['31982R3082', '31985R3307', '31981R3577']],
      '1979/1030/CNS': [['31980R3308'], []],
      '2002/0296/CNS': [['32004R0139', '32004R0139R(03)']],
    };
    const HELD_CELEX = new Set([
      ...Object.values(DOCUMENT_IDS),
      ...Object.values(PROCEDURES).flatMap((initiators) => initiators.flatMap((c) => c ?? [])),
    ]);

    /**
     * CELLAR matching typed literals exactly, as it does for each of these lookups. Neither
     * query sorts, so the rows arrive in no CELEX order: a document number's opposite the
     * VALUES list, a procedure's as `PROCEDURES` lists them. A procedure query that reads
     * the produced acts answers one row per dossier and produced act, as CELLAR does.
     */
    function holdsPreparatory(): void {
      mockQuery.mockImplementation(async (q: string) => {
        const literals = [...q.matchAll(/"([^"]+)"\^\^xsd:string/g)].map((m) => m[1] ?? '');
        if (q.includes('cdm:work_id_document ?documentId')) {
          return literals
            .flatMap((id) =>
              DOCUMENT_IDS[id] ? [{ celex: { type: 'literal', value: DOCUMENT_IDS[id] } }] : [],
            )
            .reverse();
        }
        if (q.includes('cdm:procedure_code_interinstitutional_reference_procedure')) {
          const readsProduced = q.includes('cdm:dossier_produces_resource_legal');
          return literals.flatMap((reference) =>
            (PROCEDURES[reference] ?? []).flatMap((celex, i) => {
              const row = {
                dossier: {
                  type: 'uri',
                  value: `http://publications.europa.eu/resource/cellar/${reference}-${i}`,
                },
                ...(celex ? { celex: { type: 'literal', value: celex } } : {}),
              };
              const produced = readsProduced ? (PRODUCED[reference]?.[i] ?? []) : [];
              return produced.length === 0
                ? [row]
                : produced.map((act) => ({
                    ...row,
                    producedCelex: { type: 'literal', value: act },
                  }));
            }),
          );
        }
        const [celex] = literals;
        return celex && HELD_CELEX.has(celex)
          ? [
              makeBinding(celex, {
                type: `${RESOURCE_TYPE}PROP_REG`,
                date: '2021-04-21',
                canonical: true,
              }),
            ]
          : [];
      });
    }

    async function lookup(identifier: string) {
      const result = await runToolContract(eurlex_lookup_celex, { identifier });
      const structured = result.structuredContent as Record<string, unknown> & {
        error?: { data?: { reason?: string } };
      };
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      return { result, structured, text, queries: mockQuery.mock.calls.map((c) => c[0] as string) };
    }

    beforeEach(holdsPreparatory);

    it.each([
      ['COM(2021) 206 final', '52021PC0206'],
      ['COM(2021)206', '52021PC0206'],
      ['COM/2021/206 final', '52021PC0206'],
      ['COM/2021/206', '52021PC0206'],
      ['COM (2021) 0206', '52021PC0206'],
      ['com(2021) 206 final.', '52021PC0206'],
      ['COM(2020) 66', '52020DC0066'],
      ['SWD(2021) 84 final', '52021SC0084'],
      ['JOIN(2020) 18 final', '52020JC0018'],
      ['SEC(2008) 85', '52008SC0085'],
      ['COM(2021) 278 final/2', '52021PC0278R(01)'],
      ['2021/0106(COD)', '52021PC0206'],
      ['2021/106 (COD)', '52021PC0206'],
      ['2021/0106/COD', '52021PC0206'],
      ['2021/0106(COD).', '52021PC0206'],
      ['2008/0264(CNS)', '52008PC0889'],
      ['2008/0264(COD)', '52006PC0812'],
      ['2013/2145(BUD)', '52013DC0450'],
      ['2023/0077B(COD)', '52023PC0177'],
      // A second dossier with no initiating act, whose produced act is the first's too (#190).
      ['2016/0282(COD)', '52016PC0605'],
    ])(
      'resolves %j to %s with the output of that CELEX lookup and no notice',
      async (identifier, celex) => {
        const viaReference = await lookup(identifier);
        mockQuery.mockClear();
        const viaCelex = await lookup(celex);

        expect(viaReference.structured).toMatchObject({ found: true, celex_number: celex });
        expect(viaReference.structured).not.toHaveProperty('notice');
        expect(viaReference.structured).toEqual(viaCelex.structured);
        expect(viaReference.result.content).toEqual(viaCelex.result.content);
        // One lookup of the number or reference, then exactly the query the CELEX lookup sends.
        expect(viaReference.queries).toHaveLength(2);
        expect(viaReference.queries[0]).toMatch(
          /cdm:work_id_document \?documentId|cdm:procedure_code_interinstitutional_reference_procedure/,
        );
        expect(viaReference.queries[1]).toBe(viaCelex.queries[0]);
      },
    );

    it.each([
      [
        'COM(90) 314 final',
        'Commission document "COM(90) 314 final" (read as COM(1990) 314 final) names 5 works: 51990DC0314, 51990PC0314(01), 51990PC0314(02), 51990PC0314(03), 51990PC0314(04). Pass the CELEX of the one you want here or to eurlex_get_document.',
      ],
      [
        '2000/0247(ACC)',
        'Procedure "2000/0247(ACC)" names 4 initiating acts: 52000PC0609, 52000PC0616, 52000PC0640, 52000PC0641. Pass the CELEX of the one you want here or to eurlex_get_document.',
      ],
    ])(
      'names each CELEX %j reaches, on both surfaces, in one query',
      async (identifier, notice) => {
        const { result, structured, text, queries } = await lookup(identifier);

        expect(result.isError).toBeFalsy();
        expect(Object.keys(structured).sort()).toEqual(['found', 'notice']);
        expect(structured.found).toBe(false);
        expect(structured.notice).toBe(notice);
        expect(readCommonMark(text)).toContain(notice);
        expect(queries).toHaveLength(1);
      },
    );

    it.each([
      [
        'a document number no work carries',
        'COM(2021) 9999 final',
        'Commission document "COM(2021) 9999 final": CELLAR holds no work under that number',
      ],
      [
        'a procedure CELLAR holds no dossier for',
        '2021/2040(INI)',
        'procedure "2021/2040(INI)": this CELLAR response contains no matching dossier. Procedure metadata may be incomplete, so retry later',
      ],
      [
        'a procedure with no initiating act',
        '2021/0053(COD)',
        'procedure "2021/0053(COD)": CELLAR records no initiating act with a CELEX for that procedure',
      ],
      [
        'a lettered procedure with no initiating act',
        '2022/132A(COD)',
        'procedure "2022/132A(COD)" (read as 2022/0132A(COD)): CELLAR records no initiating act with a CELEX for that procedure',
      ],
    ])('returns found: false with the notice for %s', async (_label, identifier, reason) => {
      const { result, structured, text, queries } = await lookup(identifier);

      expect(result.isError).toBeFalsy();
      expect(Object.keys(structured).sort()).toEqual(['found', 'notice']);
      const notice = String(structured.notice);
      expect(notice).toContain(`No CELLAR work matches ${reason}.`);
      expect(notice).toContain('"COM(2021) 206 final"');
      expect(notice).toContain('"2021/0106(COD)"');
      expect(notice).toContain('eurlex_search_documents with keyword');
      expect(readCommonMark(text)).toContain(notice);
      expect(queries).toHaveLength(1);
    });

    it('keeps the full v0.20.1 notice for a procedure with no initiating act that produced nothing', async () => {
      const { structured, text, queries } = await lookup('2021/0053(COD)');

      expect(structured.notice).toBe(
        'No CELLAR work matches procedure "2021/0053(COD)": CELLAR records no initiating act with a CELEX for that procedure. A Commission document resolves when it names its series (COM, SEC, SWD, or JOIN), year, and number (e.g. "COM(2021) 206 final"), and a procedure reference when it names its year, number, and type (e.g. "2021/0106(COD)"). To find the act by title words, use eurlex_search_documents with keyword.',
      );
      expect(readCommonMark(text)).toContain(String(structured.notice));
      expect(queries).toHaveLength(1);
    });

    // --- #190: the acts a procedure with no initiating act produced ---

    it.each([
      [
        '2014/0204(NLE)',
        'No initiating act with a CELEX is recorded for procedure "2014/0204(NLE)"; it produced 32014R0747. Pass that CELEX here or to eurlex_get_document.',
      ],
      [
        '1981/1012(CNS)',
        'No initiating act with a CELEX is recorded for procedure "1981/1012(CNS)"; it produced 3 acts: 31981R3577, 31982R3082, 31985R3307. Pass the CELEX of the one you want here or to eurlex_get_document.',
      ],
      [
        '1981/1012/CNS',
        'No initiating act with a CELEX is recorded for procedure "1981/1012/CNS" (read as 1981/1012(CNS)); it produced 3 acts: 31981R3577, 31982R3082, 31985R3307. Pass the CELEX of the one you want here or to eurlex_get_document.',
      ],
      [
        '1979/1030(CNS)',
        'No initiating act with a CELEX is recorded for procedure "1979/1030(CNS)"; it produced 31980R3308. Pass that CELEX here or to eurlex_get_document.',
      ],
      [
        '2002/0296(CNS)',
        'No initiating act with a CELEX is recorded for procedure "2002/0296(CNS)"; it produced 2 acts: 32004R0139, 32004R0139R(03). Pass the CELEX of the one you want here or to eurlex_get_document.',
      ],
    ])(
      'names the acts %j produced, found false, on both surfaces, in one query (#190)',
      async (identifier, notice) => {
        const { result, structured, text, queries } = await lookup(identifier);

        expect(result.isError).toBeFalsy();
        expect(Object.keys(structured).sort()).toEqual(['found', 'notice']);
        expect(structured.found).toBe(false);
        expect(structured.notice).toBe(notice);
        expect(readCommonMark(text)).toContain(notice);
        expect(text).toContain('**Found:** false');
        expect(queries).toHaveLength(1);
      },
    );

    it('sends the typed reference literals, never the procedure alias', async () => {
      const { queries } = await lookup('2021/106 (COD)');

      expect(queries[0]).toContain(
        'VALUES ?reference { "2021/0106/COD"^^xsd:string "2021/0106(COD)"^^xsd:string }',
      );
      expect(queries[0]).not.toContain('resource/procedure');
    });

    it('names the Commission document and procedure forms in the ambiguous_identifier recovery', async () => {
      const { structured } = await lookup('C(2021) 4500 final');
      const hint =
        (structured.error?.data as { recovery?: { hint?: string } } | undefined)?.recovery?.hint ??
        '';

      expect(structured.error?.data?.reason).toBe('ambiguous_identifier');
      expect(hint).toContain('"COM(2021) 206 final"');
      expect(hint).toContain('"2021/0106(COD)"');
    });
  });

  // --- #207: treaty-article citations ---

  describe('treaty-article citations (#207)', () => {
    /** One lookup through the contract: both surfaces and every query sent. */
    async function lookup(identifier: string, identifierType?: 'auto' | 'celex' | 'eli' | 'ecli') {
      const result = await runToolContract(eurlex_lookup_celex, {
        identifier,
        ...(identifierType ? { identifier_type: identifierType } : {}),
      });
      const structured = result.structuredContent as Record<string, unknown> & {
        error?: { data?: { reason?: string; recovery?: { hint?: string } } };
      };
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      return { result, structured, text, queries: mockQuery.mock.calls.map((c) => c[0] as string) };
    }

    it.each([
      'Articles 101 and 102 TFEU',
      'Article 267 TFEU, third paragraph',
      'the third paragraph of Article 267 TFEU',
      'Art 82 EC',
      'Article 82 TEC',
      'Article 6 EU',
      'Article 0 TFEU',
      'Article 6a TEU',
      'Article 1234 TFEU',
      'Article 2(1) of Regulation (EU) 2016/679',
      'Art. 102 AEUV',
      'Article 31 Euratom',
      'Article 1 of Protocol No 2',
      'Article 4(3)(a)(i)(1) TEU',
      'Article 102 TFEU..',
      // The abbreviation-first form bounds its number and designators the same way.
      'TFEU Article 0',
      'TFEU Article 1234',
      'TFEU Article 4(3)(a)(i)(1)',
    ])('raises ambiguous_identifier for %j with no CELLAR call', async (identifier) => {
      mockQuery.mockResolvedValue([]);
      const { result, structured, queries } = await lookup(identifier);

      expect(result.isError).toBe(true);
      expect(structured.error?.data?.reason).toBe('ambiguous_identifier');
      expect(queries).toEqual([]);
    });

    it('keeps a citation-shaped CELEX (ART102TFEU) a CELEX lookup', async () => {
      mockQuery.mockResolvedValue([]);
      const { structured, queries } = await lookup('ART102TFEU');

      expect(structured.found).toBe(false);
      expect(structured.notice).toContain('No CELLAR work matches CELEX ART102TFEU.');
      expect(queries).toHaveLength(1);
      expect(queries[0]).toContain('?work cdm:resource_legal_id_celex "ART102TFEU"^^xsd:string .');
    });

    it.each([
      ['celex', 'CELEX ARTICLE 102 TFEU (parsed from "Article 102 TFEU").', '"ARTICLE 102 TFEU"'],
      ['eli', 'ELI Article 102 TFEU.', '"Article 102 TFEU"'],
      ['ecli', 'ECLI Article 102 TFEU.', '"Article 102 TFEU"'],
    ] as const)(
      'looks a treaty-article citation up as given under identifier_type %s',
      async (identifierType, tried, literal) => {
        mockQuery.mockResolvedValue([]);
        const { structured, text, queries } = await lookup('Article 102 TFEU', identifierType);

        expect(structured.found).toBe(false);
        expect(structured.notice).toContain(`No CELLAR work matches ${tried}`);
        expect(readCommonMark(text)).toContain(`No CELLAR work matches ${tried}`);
        expect(queries).toHaveLength(1);
        expect(queries[0]).toContain(literal);
        expect(queries.join('\n')).not.toContain('12016E102');
      },
    );

    /** CELLAR holds exactly `celex`, a treaty article: the typed CELEX lookup answers only for it. */
    function holdsArticle(celex: string): void {
      mockQuery.mockImplementation(async (q: string) =>
        q.includes(`"${celex}"^^xsd:string`)
          ? [
              makeBinding(celex, {
                type: `${RESOURCE_TYPE}TREATY`,
                date: '2016-06-07',
                canonical: true,
              }),
            ]
          : [],
      );
    }

    it.each([
      ['Article 102 TFEU', '12016E102'],
      ['Art. 102 TFEU', '12016E102'],
      ['Art 102 TFEU', '12016E102'],
      ['Art.102 TFEU', '12016E102'],
      ['article 102 tfeu', '12016E102'],
      ['ARTICLE 102 TFEU', '12016E102'],
      ['TFEU Article 102', '12016E102'],
      ['TFEU Art. 102', '12016E102'],
      ['Article 102 TFEU.', '12016E102'],
      ['  Article\t102 \n TFEU  ', '12016E102'],
      ['Article 102 of the TFEU', '12016E102'],
      ['Article 102 of the Treaty on the Functioning of the European Union', '12016E102'],
      ['Article 16(1) TFEU', '12016E016'],
      ['Article 101(1)(a) TFEU', '12016E101'],
      ['Article 4(3) TEU', '12016M004'],
      ['Article 4 (3) (a) (i) TEU', '12016M004'],
      ['TEU Art. 4(3)', '12016M004'],
      ['Article 6 TEU', '12016M006'],
      ['Article 6 of the Treaty on European Union', '12016M006'],
      ['Article 47 of the Charter of Fundamental Rights', '12016P047'],
      ['Article 47 of the Charter of Fundamental Rights of the European Union', '12016P047'],
      ['Article 47 of the Charter', '12016P047'],
      ['Article 47 Charter', '12016P047'],
      ['Article 47 CFR', '12016P047'],
      ['Article 47 CFREU', '12016P047'],
      ['CFR Article 47', '12016P047'],
      ['Article 999 TFEU', '12016E999'],
    ])('resolves %j to %s with one CELEX query, on both surfaces', async (citation, celex) => {
      holdsArticle(celex);
      const { result, structured, text, queries } = await lookup(citation);

      expect(result.isError).toBeFalsy();
      expect(structured).toEqual({
        found: true,
        work_uri: `${CELLAR}${celex}`,
        celex_number: celex,
        resource_type: 'Treaty',
        date: '2016-06-07',
      });
      expect(text).toContain(`**CELEX:** ${celex}`);
      expect(text).toContain('**Type:** Treaty');
      expect(text).not.toContain('No CELLAR work');
      expect(queries).toHaveLength(1);
      expect(queries[0]).toContain(`?work cdm:resource_legal_id_celex "${celex}"^^xsd:string .`);
    });

    it.each([
      [
        'Article 359 TFEU',
        '12016E359',
        'Article 359 of the current consolidated Treaty on the Functioning of the European Union (TFEU)',
      ],
      [
        'Article 56 TEU',
        '12016M056',
        'Article 56 of the current consolidated Treaty on European Union (TEU)',
      ],
      [
        'Article 55 of the Charter',
        '12016P055',
        'Article 55 of the current consolidated Charter of Fundamental Rights of the European Union',
      ],
    ])(
      'returns found: false for %j after one query, the notice naming %s and the treaty',
      async (citation, celex, article) => {
        mockQuery.mockResolvedValue([]);
        const { result, structured, text, queries } = await lookup(citation);
        const notice = `No CELLAR work matches CELEX ${celex} (parsed from "${citation}"). CELLAR holds no ${article}. A treaty-article citation reads post-Lisbon article numbers only: a pre-Lisbon number (Article 82 EC) is not converted.`;

        expect(result.isError).toBeFalsy();
        expect(structured).toEqual({ found: false, notice });
        expect(readCommonMark(text)).toContain(notice);
        // The one CELEX query; the held-CELEX check is never sent for a treaty article.
        expect(queries).toHaveLength(1);
        expect(queries[0]).toContain(`?work cdm:resource_legal_id_celex "${celex}"^^xsd:string .`);
      },
    );

    it('resolves under identifier_type "auto" given explicitly', async () => {
      holdsArticle('12016E102');
      const { structured } = await lookup('Article 102 TFEU', 'auto');

      expect(structured).toMatchObject({ found: true, celex_number: '12016E102' });
    });

    it('keeps the contract sparql_timeout recovery: the CELEX query is the only step', async () => {
      mockQuery.mockRejectedValue(
        serviceUnavailable('CELLAR SPARQL queries for this request ran past the time budget', {
          reason: 'sparql_timeout',
          retryable: true,
        }),
      );
      const { structured } = await lookup('Article 102 TFEU');

      expect(structured.error?.data?.reason).toBe('sparql_timeout');
      expect(structured.error?.data?.recovery?.hint).toBe(
        eurlex_lookup_celex.errors?.find((e) => e.reason === 'sparql_timeout')?.recovery,
      );
    });

    it('names the treaty-article form in the ambiguous_identifier recovery and when', async () => {
      mockQuery.mockResolvedValue([]);
      const { structured, text } = await lookup('Article 267 TFEU, third paragraph');
      const hint = structured.error?.data?.recovery?.hint ?? '';
      const contract = eurlex_lookup_celex.errors?.find((e) => e.reason === 'ambiguous_identifier');

      expect(hint).toContain('"Article 102 TFEU"');
      expect(text).toContain('"Article 102 TFEU"');
      expect(contract?.when).toContain('treaty-article citation');
    });

    it('names the treaty-article form in the description and the input and output describes', () => {
      const shape = eurlex_lookup_celex.input.shape;
      const output = eurlex_lookup_celex.output.shape;

      expect(eurlex_lookup_celex.description).toContain('"Article 102 TFEU"');
      expect(shape.identifier.description).toContain('Article 102 TFEU');
      expect(shape.identifier_type.description).toContain('treaty-article citation');
      expect(output.found.description).toContain('treaty-article citation');
      expect(eurlex_lookup_celex.enrichment?.notice?.description).toMatch(
        /misses.*citation resolution caveats/,
      );
    });

    /**
     * The citation grammar reads every auto identifier no other form reads, and an
     * identifier has no length cap. Timed through the handler, which runs every
     * auto-branch reader, in thread CPU at each doubling from 5k to 320k characters,
     * one call per measurement, each size bounded before the next runs. The 5k baseline
     * is timed again beside each larger size, and the full 64× span over the slowest
     * baseline stays under 256×.
     */
    it.each<[string, (n: number) => string]>([
      ['one long line ending in a break', (n) => `Article 102 ${'§1 x'.repeat(n / 4)}\ny`],
      // Closed by a letter, so trimming leaves the whole run to the readers.
      ['breaks throughout', (n) => `Article 102${'  \r\n'.repeat(n / 4)}x`],
      ['a digit run as the article number', (n) => `Article ${'1'.repeat(n)} TFEU`],
      ['repeated paragraph designators', (n) => `Article 102${'(1)'.repeat(n / 3)} TFEU`],
      ['a repeated opener with no closer', (n) => `Article 102 ${'('.repeat(n)}`],
      ['a repeated "of the"', (n) => `Article 102 ${'of the '.repeat(n / 7)}TFEU`],
      ['abbreviation first, repeated designators', (n) => `TFEU Article 102${'(a)'.repeat(n / 3)}`],
    ])(
      'reads a treaty-article citation in linear time: %s',
      async (_label, shape) => {
        const ctx = createMockContext({ errors: eurlex_lookup_celex.errors });
        const time = (size: number) => {
          const input = eurlex_lookup_celex.input.parse({ identifier: shape(size) });
          return bestCpuMs(() =>
            Promise.resolve(eurlex_lookup_celex.handler(input, ctx)).catch(() => undefined),
          );
        };
        const baselines: number[] = [];
        const timings: number[] = [];
        for (const size of [10_000, 20_000, 40_000, 80_000, 160_000, 320_000]) {
          baselines.push(await time(5_000));
          const cpu = await time(size);
          expect(cpu, `${size} characters: ${cpu.toFixed(3)} ms CPU`).toBeLessThan(150);
          timings.push(cpu);
        }
        const largest = timings.at(-1) ?? 0;
        expect(
          largest / Math.max(...baselines, 0.01),
          JSON.stringify({ baselines, timings }),
        ).toBeLessThan(256);
        expect(mockQuery).not.toHaveBeenCalled();
      },
      CPU_TIMED_TEST_TIMEOUT_MS,
    );
  });

  // --- Markdown safety of content[] ---

  describe('content[] reads back as structuredContent', () => {
    function contentText(result: { content: unknown[] }): string[] {
      return result.content.map((b) => (b as { text?: string }).text ?? '');
    }

    it('escapes CELLAR values in the resolved-work block', async () => {
      const values = {
        celex: '3*2016*R_0679 `x`',
        ecli: 'ECLI:EU:C:2014:317 [x](y) <b>z</b>',
        work: 'http://publications.europa.eu/resource/cellar/a_b|c\\',
        // A type is an IRI's last segment, which never holds whitespace (#197 splits on it).
        type: '#_Heading_|1.*x*',
        date: '- 2016-04-27 ~~x~~',
      };
      mockQuery.mockResolvedValue([
        {
          celexNumber: { type: 'literal', value: values.celex },
          work: { type: 'uri', value: values.work },
          type: { type: 'uri', value: `${RESOURCE_TYPE}${values.type}` },
          date: { type: 'literal', value: values.date },
          ecli: { type: 'literal', value: values.ecli },
        },
      ]);

      const result = await runToolContract(eurlex_lookup_celex, { identifier: '32016R0679' });
      const [block = ''] = contentText(result);
      const read = readCommonMark(block);

      expect(result.structuredContent).toMatchObject({
        celex_number: values.celex,
        ecli: values.ecli,
        work_uri: values.work,
        resource_type: values.type,
        date: values.date,
      });
      expect(read).toContain(`⟨strong⟩CELEX:⟨/strong⟩ ${values.celex}\n`);
      expect(read).toContain(`⟨strong⟩ECLI:⟨/strong⟩ ${values.ecli}\n`);
      expect(read).toContain(`⟨strong⟩Work URI:⟨/strong⟩ ${values.work}\n`);
      expect(read).toContain(`⟨strong⟩Type:⟨/strong⟩ ${values.type}\n`);
      expect(read).toContain(`⟨strong⟩Date:⟨/strong⟩ ${values.date}`);
    });

    it('leaves the parentheses and hyphens of real identifiers unescaped', async () => {
      mockQuery.mockResolvedValue([
        makeBinding('32016R0679R(02)', {
          workUri:
            'http://publications.europa.eu/resource/cellar/3e485e15-11bd-11e6-ba9a-01aa75ed71a1',
        }),
      ]);

      const result = await runToolContract(eurlex_lookup_celex, {
        identifier: '32016R0679R(02)',
      });
      const [block = ''] = contentText(result);

      expect(block).toContain('**CELEX:** 32016R0679R(02)');
      expect(block).toContain(
        '**Work URI:** http://publications.europa.eu/resource/cellar/3e485e15-11bd-11e6-ba9a-01aa75ed71a1',
      );
    });

    it.each([
      ['a citation miss', 'Regulation (EU) 2016/9999 of *the* [x](y) <b>Council</b> | _a_ \\'],
      ['a case number', 'Case C-131/12'],
      ['an OJ reference over two lines', 'OJ L 999,\n1.1.2018, p. 1'],
    ])('renders the notice of %s so it reads back as written', async (_label, identifier) => {
      mockQuery.mockResolvedValue([]);
      const result = await runToolContract(eurlex_lookup_celex, { identifier });
      const notice = String((result.structuredContent as { notice?: string }).notice);
      const trailer = contentText(result).at(-1) ?? '';

      expect(notice).toContain(`"${identifier.trim()}"`);
      expect(readCommonMark(trailer)).toBe(`⟨blockquote_open⟩\n\n${notice}\n\n⟨blockquote_close⟩`);
    });
  });

  // --- #147: pasted citation forms ---

  describe('pasted citation forms (#147)', () => {
    const GDPR_OJ_ELI = 'http://data.europa.eu/eli/reg/2016/679/oj';
    const GDPR_PIT_ELI = 'http://data.europa.eu/eli/reg/2016/679/2016-05-04';

    /**
     * CELLAR holds exactly these CELEX and ELI literals: a typed CELEX lookup or an
     * ELI exact match answers only for its own literal.
     */
    function holds(): void {
      mockQuery.mockImplementation(async (q: string) => {
        for (const celex of [
          '32016R0679',
          '02016R0679-20160504',
          '32016R0679R(02)',
          '31995L0046',
        ]) {
          if (q.includes(`"${celex}"^^xsd:string`)) {
            return [makeBinding(celex, { type: `${RESOURCE_TYPE}REG`, canonical: true })];
          }
        }
        if (q.includes(`"${GDPR_OJ_ELI}"^^xsd:anyURI`)) return [makeBinding('32016R0679')];
        if (q.includes(`"${GDPR_PIT_ELI}"^^xsd:anyURI`))
          return [makeBinding('02016R0679-20160504')];
        return [];
      });
    }

    async function lookup(identifier: string, identifierType?: 'auto' | 'celex' | 'eli') {
      const result = await runToolContract(eurlex_lookup_celex, {
        identifier,
        ...(identifierType ? { identifier_type: identifierType } : {}),
      });
      const structured = result.structuredContent as Record<string, unknown> & {
        error?: { data?: { reason?: string } };
      };
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      const queries = mockQuery.mock.calls.map((c) => c[0] as string);
      return { structured, text, queries };
    }

    beforeEach(holds);

    it.each([
      ['a lowercase CELEX', '32016r0679', '32016R0679'],
      ['a lowercase consolidated CELEX', '02016r0679-20160504', '02016R0679-20160504'],
      ['a lowercase corrigendum', '32016r0679r(02)', '32016R0679R(02)'],
      ['a CELEX: prefix', 'CELEX:32016R0679', '32016R0679'],
      ['a celex: prefix', 'celex:32016R0679', '32016R0679'],
      ['an encoded prefix', 'CELEX%3A32016R0679', '32016R0679'],
      [
        'a legal-content URL',
        'https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:32016R0679',
        '32016R0679',
      ],
      [
        'a TXT/HTML URL with parameters and a fragment',
        'https://eur-lex.europa.eu/legal-content/FR/TXT/HTML/?uri=CELEX%3A32016R0679&qid=1#d1e40',
        '32016R0679',
      ],
      [
        'a URL naming an encoded corrigendum',
        'https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:32016R0679R%2802%29',
        '32016R0679R(02)',
      ],
      [
        'the legacy LexUriServ URL',
        'https://eur-lex.europa.eu/LexUriServ/LexUriServ.do?uri=CELEX:31995L0046:EN:HTML',
        '31995L0046',
      ],
      [
        'a resource/celex alias URI',
        'http://publications.europa.eu/resource/celex/32016R0679',
        '32016R0679',
      ],
      ['an https ELI', 'https://data.europa.eu/eli/reg/2016/679/oj', '32016R0679'],
      ['an https bare work ELI', 'https://data.europa.eu/eli/reg/2016/679', '32016R0679'],
      ['an eur-lex ELI', 'https://eur-lex.europa.eu/eli/reg/2016/679/oj', '32016R0679'],
      ['a scheme-less ELI', 'data.europa.eu/eli/reg/2016/679/oj', '32016R0679'],
      ['an upper-case-host ELI', 'HTTP://DATA.EUROPA.EU/eli/reg/2016/679/oj', '32016R0679'],
      ['a trailing-slash ELI', 'http://data.europa.eu/eli/reg/2016/679/oj/', '32016R0679'],
      ['a language-suffixed ELI', 'http://data.europa.eu/eli/reg/2016/679/oj/eng', '32016R0679'],
      [
        'a point-in-time ELI with a language',
        'http://data.europa.eu/eli/reg/2016/679/2016-05-04/eng',
        '02016R0679-20160504',
      ],
    ])('resolves %s under auto', async (_label, identifier, celex) => {
      const { structured, text } = await lookup(identifier);

      expect(structured).toMatchObject({ found: true, celex_number: celex });
      expect(text).toContain(`**CELEX:** ${celex}`);
    });

    it.each([
      ['a lowercase CELEX', '32016r0679', '32016R0679'],
      ['a CELEX: prefix', 'CELEX:32016R0679', '32016R0679'],
      [
        'a legal-content URL',
        'https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:32016R0679',
        '32016R0679',
      ],
    ])('resolves %s under identifier_type "celex"', async (_label, identifier, celex) => {
      const { structured } = await lookup(identifier, 'celex');
      expect(structured).toMatchObject({ found: true, celex_number: celex });
    });

    it.each([
      ['an https ELI', 'https://data.europa.eu/eli/reg/2016/679/oj'],
      ['a language-suffixed eur-lex ELI', 'https://eur-lex.europa.eu/eli/reg/2016/679/oj/fra'],
      ['a trailing-slash ELI', 'http://data.europa.eu/eli/reg/2016/679/oj/'],
    ])('resolves %s under identifier_type "eli"', async (_label, identifier) => {
      const { structured } = await lookup(identifier, 'eli');
      expect(structured).toMatchObject({ found: true, celex_number: '32016R0679' });
    });

    it('echoes the normalized CELEX and the pasted form in the notice of a miss', async () => {
      const { structured, text } = await lookup('celex:32016r9999');

      expect(structured.found).toBe(false);
      expect(structured.notice).toContain('CELEX 32016R9999 (parsed from "celex:32016r9999")');
      expect(text).toContain('CELEX 32016R9999 (parsed from "celex:32016r9999")');
    });

    it.each([
      ['C-131/12', undefined],
      ['Case C-131/12', undefined],
      ['T-1/99 P', undefined],
      ['C-131/12', 'celex' as const],
    ])(
      'answers the case number %s (identifier_type %s) with found: false and the eurlex_get_cases route, no CELLAR call',
      async (identifier, identifierType) => {
        const { structured, text, queries } = await lookup(identifier, identifierType);

        expect(structured.error).toBeUndefined();
        expect(structured.found).toBe(false);
        expect(structured.notice).toContain('eurlex_get_cases');
        expect(structured.notice).toContain('case_number');
        expect(structured.notice).toContain(`"${identifier}"`);
        expect(text).toContain(structured.notice as string);
        expect(queries).toEqual([]);
      },
    );

    it.each([
      ['a word', 'privacy'],
      ['a bare EuroVoc code', '3030'],
      ['a prefixed EuroVoc code', 'eurovoc:3030'],
      ['a prefix-less case number', '26/62'],
      [
        'a EUR-Lex URL naming no CELEX',
        'https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=OJ:L:2016:119:TOC',
      ],
    ])('keeps ambiguous_identifier for %s, with no CELLAR call', async (_label, identifier) => {
      const { structured, queries } = await lookup(identifier);

      expect(structured.error?.data?.reason).toBe('ambiguous_identifier');
      expect(queries).toEqual([]);
    });

    it('keeps an ELI format segment as given: a miss on that literal', async () => {
      const eli = 'http://data.europa.eu/eli/reg/2016/679/oj/eng/pdf';
      const { structured } = await lookup(eli);

      expect(structured.found).toBe(false);
      expect(structured.notice).toContain(`No CELLAR work matches ELI ${eli}.`);
    });
  });

  // --- #194: the keys callers guess for identifier ---

  describe('input aliases (#194)', () => {
    /** CELLAR holds the GDPR and Directive 95/46/EC alone. */
    beforeEach(() => {
      mockQuery.mockImplementation(async (q: string) => {
        for (const [celex, type] of [
          ['32016R0679', 'REG'],
          ['31995L0046', 'DIR'],
        ] as const) {
          if (q.includes(`"${celex}"^^xsd:string`)) {
            return [makeBinding(celex, { type: `${RESOURCE_TYPE}${type}`, canonical: true })];
          }
        }
        return [];
      });
    });

    it.each([
      ['celex', '32016R0679', '32016R0679'],
      ['celex_number', 'celex:32016r0679', '32016R0679'],
      ['celexNumber', '32016R0679', '32016R0679'],
      ['citation', 'Regulation (EU) 2016/679', '32016R0679'],
      ['reference', 'Directive 95/46/EC', '31995L0046'],
      ['query', 'Regulation (EU) 2016/679', '32016R0679'],
    ])(
      'serves %s as identifier: the same lookup, result, and content[]',
      async (alias, value, celex) => {
        const viaTarget = await callTool({ identifier: value });
        const targetQueries = sentQueries();
        mockQuery.mockClear();

        const viaAlias = await callTool({ [alias]: value });

        expect(viaAlias.isError).toBeFalsy();
        expect(viaAlias.structuredContent).toMatchObject({ found: true, celex_number: celex });
        expect(viaAlias.structuredContent).toStrictEqual(viaTarget.structuredContent);
        expect(viaAlias.content).toStrictEqual(viaTarget.content);
        expect(sentQueries()).toStrictEqual(targetQueries);
        expect(targetQueries.length).toBeGreaterThan(0);
      },
    );

    it('serves an alias under a forced identifier_type', async () => {
      const result = await callTool({ celex: '32016R0679', identifier_type: 'celex' });

      expect(result.structuredContent).toMatchObject({ found: true, celex_number: '32016R0679' });
      expect(contentText(result)).toContain('**CELEX:** 32016R0679');
    });

    it.each(['celex', 'celex_number', 'celexNumber', 'citation', 'reference', 'query'])(
      'rejects %s sent beside identifier with the alias hint, before any CELLAR request',
      async (alias) => {
        const hint = `${alias} is an alias of identifier; send one of them, not both.`;

        const result = await callTool({ identifier: '32016R0679', [alias]: '32016R0679' });

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { code: JsonRpcErrorCode.InvalidParams, data: { recovery: { hint } } },
        });
        expect(contentText(result)).toContain(hint);
        expect(mockQuery).not.toHaveBeenCalled();
      },
    );

    it.each([
      [
        // The first declared alias is moved onto identifier, so the hint reports that too.
        'two aliases',
        { celex: '32016R0679', query: '32016R0679' },
        'celex and query are aliases of identifier; send one of them, not both. Validated celex as identifier.',
      ],
      [
        'two aliases beside identifier',
        { identifier: '32016R0679', celex: '32016R0679', query: '32016R0679' },
        'celex and query are aliases of identifier; send only one of them.',
      ],
    ])('rejects %s with the alias hint naming each', async (_label, args, hint) => {
      const result = await callTool(args);

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, data: { recovery: { hint } } },
      });
      expect(mockQuery).not.toHaveBeenCalled();
    });
  });
});

// --- CELLAR failures carry this tool's own recovery ---

describe('eurlex_lookup_celex CELLAR failures', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockFetchIdentifiersNotice.mockReset();
    mockFetchIdentifiersNotice.mockResolvedValue({ kind: 'not_found' });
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
  ])('fails %s with recovery naming identifier_type', async (reason, code, failure) => {
    mockQuery.mockRejectedValue(failure());

    const result = await runToolContract(eurlex_lookup_celex, { identifier: 'ECLI:EU:C:2014:317' });

    expect(result.isError).toBe(true);
    const error = (
      result.structuredContent as {
        error: { code: number; data: { reason: string; recovery?: { hint?: string } } };
      }
    ).error;
    expect(error.code).toBe(code);
    expect(error.data.reason).toBe(reason);
    const hint = error.data.recovery?.hint ?? '';
    expect(hint).toContain('identifier_type');
    expect(hint).toBe(eurlex_lookup_celex.errors?.find((e) => e.reason === reason)?.recovery);
    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain(hint);
  });
});

// --- #177: a timeout is retryable, and identifier_type "celex" is offered only to another form ---

describe('eurlex_lookup_celex sparql_timeout recovery (#177)', () => {
  const CONTRACT = eurlex_lookup_celex.errors?.find((e) => e.reason === 'sparql_timeout')?.recovery;
  const CELEX_ALTERNATIVE =
    ' When you know its CELEX, pass it with identifier_type "celex" for a single exact-match query.';
  const BUDGET_SPENT = 'CELLAR SPARQL queries for this request ran past the time budget they share';
  const budgetSpent = () =>
    serviceUnavailable(BUDGET_SPENT, { reason: 'sparql_timeout', retryable: true });

  beforeEach(() => {
    mockQuery.mockReset();
    mockFetchIdentifiersNotice.mockReset();
    mockFetchIdentifiersNotice.mockResolvedValue({ kind: 'not_found' });
  });

  /** The wire error data and content[] text of one lookup. */
  async function timedOut(identifier: string) {
    const result = await runToolContract(eurlex_lookup_celex, { identifier });
    expect(result.isError).toBe(true);
    const error = (
      result.structuredContent as {
        error: { data: { reason: string; retryable?: boolean; recovery?: { hint?: string } } };
      }
    ).error;
    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    return { data: error.data, text };
  }

  it.each([
    ['a CELEX', '32016R0679', ''],
    ['an OJ citation, looked up as the CELEX it names', 'Regulation (EU) 2016/679', ''],
    ['an ELI', 'http://data.europa.eu/eli/reg/2016/679', CELEX_ALTERNATIVE],
    ['an ECLI', 'ECLI:EU:C:2014:317', CELEX_ALTERNATIVE],
    ['an Official Journal reference', 'OJ L 119, 4.5.2016, p. 1', CELEX_ALTERNATIVE],
    ['a Commission document number', 'COM(2021) 206 final', CELEX_ALTERNATIVE],
  ])('answers %s', async (_label, identifier, alternative) => {
    mockQuery.mockRejectedValue(budgetSpent());

    const { data, text } = await timedOut(identifier);

    expect(data).toMatchObject({ reason: 'sparql_timeout', retryable: true });
    expect(data.recovery?.hint).toBe(`${CONTRACT}${alternative}`);
    expect(text).toContain(`Recovery: ${CONTRACT}${alternative}`);
    expect(text.trimEnd().endsWith('(reason sparql_timeout · retryable)')).toBe(true);
  });

  it('never offers identifier_type in the hint every caller receives', () => {
    expect(CONTRACT).not.toContain('identifier_type');
  });

  it('keeps the contract recovery for the CELEX query an ECLI resolves to', async () => {
    // The ECLI's only row is not the CELEX's canonical work, so its CELEX is looked up next.
    mockQuery.mockImplementation((query: string) =>
      query.includes('VALUES ?ecli')
        ? Promise.resolve([makeBinding('62012CJ0131', { ecli: 'ECLI:EU:C:2014:317' })])
        : Promise.reject(budgetSpent()),
    );

    const { data } = await timedOut('ECLI:EU:C:2014:317');

    expect(mockQuery).toHaveBeenCalledTimes(2);
    expect(data).toMatchObject({ reason: 'sparql_timeout', retryable: true });
    expect(data.recovery?.hint).toBe(CONTRACT);
  });
});

// --- #197 every type of the resolved work, #202 its English title ---

describe('eurlex_lookup_celex reads every row of the resolved work (#197, #202)', () => {
  /** A CELLAR work as the lookup's three queries reach it. */
  interface LookupWork {
    /** The flag on the base act of a consolidated text. */
    baseInForce?: '0' | '1' | undefined;
    canonical?: boolean;
    celex: string;
    date?: string;
    ecli?: string;
    eli?: string;
    /** The flag CELLAR records on the work, in Virtuoso's `1`/`0` lexical form. */
    inForce?: '0' | '1' | undefined;
    /** English expression titles, as CELLAR stores them (an empty literal included). */
    titles?: string[];
    /** Resource-type codes, e.g. `REG`. */
    types: string[];
    uri: string;
  }

  const literal = (value: string) => ({ type: 'literal', value });
  const iri = (value: string) => ({ type: 'uri', value });

  /**
   * CELLAR answering the CELEX (typed CELEX literal), ECLI (`VALUES ?ecli`), and ELI
   * (typed ELI literal) lookups from `works`, in their listed order: one row per type
   * and English title of each matching work, each column bound only when the query
   * reads it, and `?canonicalAlias` only on the canonical work of a query reading it.
   */
  const lookupCellar = (works: LookupWork[]) => async (q: string) => {
    const ecliValues = /VALUES \?ecli \{([^}]*)\}/.exec(q)?.[1];
    const eli = /cdm:resource_legal_eli "([^"]+)"\^\^xsd:anyURI/.exec(q)?.[1];
    const matched = works.filter((w) =>
      ecliValues !== undefined
        ? w.ecli !== undefined && ecliValues.includes(`"${w.ecli}"^^xsd:string`)
        : eli !== undefined
          ? w.eli === eli
          : q.includes(`cdm:resource_legal_id_celex "${w.celex}"^^xsd:string`),
    );
    const readsType = q.includes('cdm:work_has_resource-type ?type');
    const readsTitle = q.includes('cdm:expression_title ?title');
    return matched.flatMap((w) => {
      const types: (string | undefined)[] = readsType && w.types.length > 0 ? w.types : [undefined];
      const titles: (string | undefined)[] =
        readsTitle && w.titles && w.titles.length > 0 ? w.titles : [undefined];
      return types.flatMap((type) =>
        titles.map((title) => ({
          celexNumber: literal(w.celex),
          work: iri(w.uri),
          ...(type ? { type: iri(`${RESOURCE_TYPE}${type}`) } : {}),
          ...(title !== undefined ? { title: literal(title) } : {}),
          ...(w.date && q.includes('cdm:work_date_document ?date')
            ? { date: literal(w.date) }
            : {}),
          ...(w.ecli && (ecliValues !== undefined || q.includes('cdm:case-law_ecli ?ecli'))
            ? { ecli: literal(w.ecli) }
            : {}),
          ...(w.canonical && q.includes('owl#sameAs')
            ? { canonicalAlias: iri(`http://publications.europa.eu/resource/celex/${w.celex}`) }
            : {}),
          ...(w.inForce && q.includes('?work cdm:resource_legal_in-force ?inForce .')
            ? { inForce: literal(w.inForce) }
            : {}),
          ...(w.baseInForce &&
          q.includes('?work cdm:act_consolidated_based_on_resource_legal ?inForceBase .') &&
          q.includes('?inForceBase cdm:resource_legal_in-force ?baseInForce .')
            ? { baseInForce: literal(w.baseInForce) }
            : {}),
        })),
      );
    });
  };

  /** The lines a CommonMark parse of `content[]` reads as. */
  const readLines = (text: string) => readCommonMark(text).split('\n');

  /** One lookup through the contract runner: both surfaces, and the queries it sent. */
  async function lookup(works: LookupWork[], identifier: string) {
    mockQuery.mockImplementation(lookupCellar(works));
    const result = await runToolContract(eurlex_lookup_celex, { identifier });
    expect(result.isError).toBeFalsy();
    const structured = eurlex_lookup_celex.output.parse(result.structuredContent);
    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    return { structured, text, queries: mockQuery.mock.calls.map((c) => c[0] as string) };
  }

  const GDPR_TITLE =
    'Regulation (EU) 2016/679 of the European Parliament and of the Council of 27 April 2016 on the protection of natural persons with regard to the processing of personal data and on the free movement of such data, and repealing Directive 95/46/EC (General Data Protection Regulation) (Text with EEA relevance)';
  const LED_TITLE =
    'Directive (EU) 2016/680 of the European Parliament and of the Council of 27 April 2016 on the protection of natural persons with regard to the processing of personal data by competent authorities';
  const GOOGLE_SPAIN_TITLE =
    'Judgment of the Court (Grand Chamber), 13 May 2014.#Google Spain SL and Google Inc. v Agencia Española de Protección de Datos (AEPD) and Mario Costeja González.#Request for a preliminary ruling from the Audiencia Nacional.#Personal data — Protection of individuals with regard to the processing of such data — Directive 95/46/EC.#Case C-131/12.';
  const PROTOCOL_TITLE =
    'Agreement on the withdrawal of the United Kingdom of Great Britain and Northern Ireland from the European Union and the European Atomic Energy Community - PROTOCOL ON IRELAND/NORTHERN IRELAND';

  const GDPR: LookupWork = {
    celex: '32016R0679',
    uri: canonicalWork('32016R0679'),
    canonical: true,
    types: ['REG'],
    date: '2016-04-27',
    eli: 'http://data.europa.eu/eli/reg/2016/679/oj',
  };
  /** 62012CJ0131 as CELLAR holds it: a `do_not_index` copy listed first, then the titled judgment. */
  const GOOGLE_SPAIN: LookupWork[] = [
    {
      celex: '62012CJ0131',
      uri: fixtureWork('62012CJ0131', 0),
      types: ['JUDG'],
      date: '2014-05-13',
      ecli: 'ECLI:EU:C:2014:317',
    },
    {
      celex: '62012CJ0131',
      uri: canonicalWork('62012CJ0131'),
      canonical: true,
      types: ['JUDG'],
      titles: [GOOGLE_SPAIN_TITLE],
      date: '2014-05-13',
      ecli: 'ECLI:EU:C:2014:317',
    },
  ];
  /** The corrigendum CELLAR files under both CORRIGENDUM and REG, with its ELI. */
  const GDPR_CORRIGENDUM: LookupWork = {
    celex: '32016R0679R(02)',
    uri: `${CELLAR}683d5816-5e52-11e8-ab9c-01aa75ed71a1`,
    canonical: true,
    types: ['REG', 'CORRIGENDUM'],
    date: '2018-05-23',
    eli: 'http://data.europa.eu/eli/reg/2016/679/corrigendum/2018-05-23/oj',
  };

  beforeEach(() => {
    mockQuery.mockReset();
    mockFetchIdentifiersNotice.mockReset();
    mockFetchIdentifiersNotice.mockResolvedValue({ kind: 'not_found' });
  });

  describe('a single-typed work (characterization)', () => {
    it.each([
      ['CELEX', '32016R0679', [GDPR], 'Regulation', canonicalWork('32016R0679')],
      [
        'ELI',
        'http://data.europa.eu/eli/reg/2016/679/oj',
        [GDPR],
        'Regulation',
        canonicalWork('32016R0679'),
      ],
      [
        'ECLI',
        'ECLI:EU:C:2014:317',
        GOOGLE_SPAIN.map((w) => ({ ...w, titles: [] })),
        'Judgment',
        canonicalWork('62012CJ0131'),
      ],
    ] as const)(
      'reports its one type on the %s branch, in one query, on both surfaces',
      async (_branch, identifier, works, label, workUri) => {
        const { structured, text, queries } = await lookup([...works], identifier);

        expect(structured).toMatchObject({ found: true, work_uri: workUri, resource_type: label });
        expect(readLines(text)).toContain(`⟨strong⟩Type:⟨/strong⟩ ${label}`);
        expect(queries).toHaveLength(1);
      },
    );
  });

  describe('every type (#197)', () => {
    it.each([
      ['32016R0679R(02)', ['REG', 'CORRIGENDUM'], 'Corrigendum, Regulation'],
      [
        '52020SC0084',
        ['SWD', 'EVL_SUM_EXE'],
        'Executive Summary of the Evaluation, Staff Working Document',
      ],
      [
        '32015B0367R(01)',
        ['CORRIGENDUM', 'BUDGET_SUPPL_AMEND', 'BUDGET'],
        'Budget, Corrigendum, Supplementary and Amending Budget',
      ],
      // Two codes sharing one label render it once.
      ['31980D1219', ['DEC_ENTSCHEID', 'DEC'], 'Decision'],
      // An unlabelled code keeps its place in the sorted list.
      ['32099R0001', ['REG', 'NEW_TYPE_2099'], 'NEW_TYPE_2099, Regulation'],
    ])(
      'lists every type of %s, sorted and comma-separated, on both surfaces',
      async (celex, types, label) => {
        const work: LookupWork = { celex, uri: `${CELLAR}${celex}`, canonical: true, types };

        const { structured, text, queries } = await lookup([work], celex);

        expect(structured.resource_type).toBe(label);
        expect(readLines(text)).toContain(`⟨strong⟩Type:⟨/strong⟩ ${label}`);
        expect(queries).toHaveLength(1);
      },
    );

    it('reports the corrigendum ELI with both of its types', async () => {
      const { structured, text, queries } = await lookup(
        [GDPR_CORRIGENDUM],
        GDPR_CORRIGENDUM.eli as string,
      );

      expect(structured).toMatchObject({
        celex_number: '32016R0679R(02)',
        resource_type: 'Corrigendum, Regulation',
        date: '2018-05-23',
      });
      expect(readLines(text)).toContain('⟨strong⟩Type:⟨/strong⟩ Corrigendum, Regulation');
      expect(queries).toHaveLength(1);
    });

    it('returns both types of a two-typed ECLI row set', async () => {
      const works: LookupWork[] = [
        { ...GOOGLE_SPAIN[0], types: ['JUDG'] } as LookupWork,
        { ...GOOGLE_SPAIN[1], types: ['JUDG_EXTRACT', 'JUDG'] } as LookupWork,
      ];

      const { structured, text, queries } = await lookup(works, 'ECLI:EU:C:2014:317');

      expect(structured).toMatchObject({
        work_uri: canonicalWork('62012CJ0131'),
        ecli: 'ECLI:EU:C:2014:317',
        resource_type: 'Judgment, Judgment (Extracts)',
      });
      expect(readLines(text)).toContain('⟨strong⟩Type:⟨/strong⟩ Judgment, Judgment (Extracts)');
      expect(queries).toHaveLength(1);
    });

    it('reads every type from the CELEX query an ECLI falls back to', async () => {
      // The ECLI sits only on a copy, so the CELEX is resolved on its own works.
      const works: LookupWork[] = [
        {
          celex: '62015TO0235(01)',
          uri: fixtureWork('62015TO0235(01)', 0),
          types: ['ORDER'],
          ecli: 'ECLI:EU:T:2015:587',
        },
        {
          celex: '62015TO0235(01)',
          uri: canonicalWork('62015TO0235(01)'),
          canonical: true,
          types: ['ORDER', 'CORRIGENDUM'],
          titles: ['Order of the General Court'],
        },
      ];

      const { structured, queries } = await lookup(works, 'ECLI:EU:T:2015:587');

      expect(structured).toMatchObject({
        work_uri: canonicalWork('62015TO0235(01)'),
        ecli: 'ECLI:EU:T:2015:587',
        resource_type: 'Corrigendum, Order',
        title: 'Order of the General Court',
      });
      expect(queries).toHaveLength(2);
    });

    it("reports the resolved work's types alone for a CELEX several works hold", async () => {
      // 51987PC0204 (live): the copy, listed first, is typed PROP_DEC.
      const works: LookupWork[] = [
        {
          celex: '51987PC0204',
          uri: `${CELLAR}5c86cbc8-copy`,
          types: ['PROP_DEC'],
          titles: ['Proposal for a COUNCIL DECISION concluding a Convention'],
        },
        {
          celex: '51987PC0204',
          uri: `${CELLAR}bc270448-main`,
          canonical: true,
          types: ['PROP_DEC_NO_ADDRESSEE'],
          titles: ['PROPOSAL FOR A COUNCIL DECISION CONCLUDING A CONVENTION'],
        },
      ];

      const { structured } = await lookup(works, '51987PC0204');

      expect(structured).toMatchObject({
        work_uri: `${CELLAR}bc270448-main`,
        resource_type: 'Proposal for a Decision without Addressee',
        // The copy's title sorts above the resolved work's, and never stands in for it.
        title: 'PROPOSAL FOR A COUNCIL DECISION CONCLUDING A CONVENTION',
      });
    });
  });

  describe('English title (#202)', () => {
    it('returns the title on the CELEX branch, after the type and date in content[]', async () => {
      const { structured, text, queries } = await lookup(
        [{ ...GDPR, titles: [GDPR_TITLE] }],
        '32016R0679',
      );

      expect(structured).toEqual({
        found: true,
        work_uri: canonicalWork('32016R0679'),
        celex_number: '32016R0679',
        resource_type: 'Regulation',
        date: '2016-04-27',
        title: GDPR_TITLE,
      });
      expect(text).toContain(`**Title:** ${GDPR_TITLE}`);
      const at = (label: string) => text.indexOf(`**${label}:**`);
      expect(at('Type')).toBeLessThan(at('Date'));
      expect(at('Date')).toBeLessThan(at('Title'));
      expect(queries).toHaveLength(1);
      expect(queries[0]).toContain('?expr cdm:expression_belongs_to_work ?work .');
      expect(queries[0]).toContain(
        '?expr cdm:expression_uses_language <http://publications.europa.eu/resource/authority/language/ENG> .',
      );
    });

    it('returns the raw case-law title on the ECLI branch, from the resolved work', async () => {
      const { structured, text, queries } = await lookup(GOOGLE_SPAIN, 'ECLI:EU:C:2014:317');

      expect(structured.title).toBe(GOOGLE_SPAIN_TITLE);
      expect(readCommonMark(text)).toContain(`⟨strong⟩Title:⟨/strong⟩ ${GOOGLE_SPAIN_TITLE}`);
      expect(queries).toHaveLength(1);
      expect(queries[0]).toContain('cdm:expression_title ?title');
    });

    it('returns the title on the ELI branch', async () => {
      const { structured, queries } = await lookup(
        [{ ...GDPR, titles: [GDPR_TITLE] }],
        'http://data.europa.eu/eli/reg/2016/679/oj',
      );

      expect(structured).toMatchObject({ celex_number: '32016R0679', title: GDPR_TITLE });
      expect(queries).toHaveLength(1);
      expect(queries[0]).toContain('cdm:expression_title ?title');
    });

    it('returns the title of the act an OJ citation names, in the one CELEX query', async () => {
      const led: LookupWork = {
        celex: '32016L0680',
        uri: `${CELLAR}182703d1-11bd-11e6-ba9a-01aa75ed71a1`,
        canonical: true,
        types: ['DIR'],
        titles: [LED_TITLE],
        date: '2016-04-27',
      };

      const { structured, text, queries } = await lookup([led], 'Directive (EU) 2016/680');

      expect(structured).toMatchObject({
        celex_number: '32016L0680',
        resource_type: 'Directive',
        title: LED_TITLE,
      });
      expect(text).toContain(`**Title:** ${LED_TITLE}`);
      expect(queries).toHaveLength(1);
    });

    it.each([
      ['after', ['', PROTOCOL_TITLE]],
      ['before', [PROTOCOL_TITLE, '']],
    ])(
      'returns the non-empty title whatever the row order (empty literal %s)',
      async (_order, titles) => {
        const protocol: LookupWork = {
          celex: '12020W/PRO/01',
          uri: `${CELLAR}74ee38e8-fd21-11ec-b94a-01aa75ed71a1`,
          canonical: true,
          types: ['WITHD_AGREE'],
          titles,
        };

        const { structured } = await lookup([protocol], '12020W/PRO/01');

        expect(structured).toMatchObject({
          resource_type: 'Withdrawal Agreement',
          title: PROTOCOL_TITLE,
        });
      },
    );

    it('returns the lexically greatest of several English titles', async () => {
      const work: LookupWork = {
        celex: '32099R0002',
        uri: `${CELLAR}32099R0002`,
        canonical: true,
        types: ['REG'],
        titles: ['Regulation B', 'Regulation C', 'Regulation A'],
      };

      expect((await lookup([work], '32099R0002')).structured.title).toBe('Regulation C');
    });

    it('omits the title of a work with no English title, and never takes another work’s', async () => {
      const measure: LookupWork = {
        celex: '72016L0680DEU_261768',
        uri: `${CELLAR}530f2417-a176-4f32-807a-2c42666add8b`,
        canonical: true,
        types: ['MEAS_NATION_IMPL'],
      };
      const single = await lookup([measure], '72016L0680DEU_261768');
      expect(single.structured.found).toBe(true);
      expect('title' in single.structured).toBe(false);
      expect(single.text).not.toContain('**Title:**');

      mockQuery.mockReset();
      const untitledMain = await lookup(
        [
          { ...GOOGLE_SPAIN[0], titles: ['A copy title'] } as LookupWork,
          { ...GOOGLE_SPAIN[1], titles: [] } as LookupWork,
        ],
        '62012CJ0131',
      );
      expect(untitledMain.structured.work_uri).toBe(canonicalWork('62012CJ0131'));
      expect('title' in untitledMain.structured).toBe(false);
    });

    it.each([
      ['a CELEX no work holds', '32099R9999'],
      ['a case number', 'C-131/12'],
    ])('carries no title on found false for %s', async (_label, identifier) => {
      mockQuery.mockImplementation(lookupCellar([{ ...GDPR, titles: [GDPR_TITLE] }]));
      const result = await runToolContract(eurlex_lookup_celex, { identifier });

      expect(result.structuredContent).toMatchObject({ found: false });
      expect(result.structuredContent).not.toHaveProperty('title');
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).not.toContain('**Title:**');
    });

    it('renders a title carrying Markdown specials so content[] reads back as written', async () => {
      const title = 'Decision *x* of [the](y) <b>Council</b> | _a_ \\ #Case 1.';
      const { structured, text } = await lookup([{ ...GDPR, titles: [title] }], '32016R0679');

      expect(structured.title).toBe(title);
      expect(readCommonMark(text)).toContain(`⟨strong⟩Title:⟨/strong⟩ ${title}`);
    });
  });

  // Flags read live on 2026-12-21; the ECLI and COM cases carry one only here, to reach the branch.
  describe('in-force flag (#259)', () => {
    const DPD: LookupWork = {
      celex: '31995L0046',
      uri: `${CELLAR}31995L0046`,
      canonical: true,
      types: ['DIR'],
      date: '1995-10-24',
      eli: 'http://data.europa.eu/eli/dir/1995/46/oj',
      inForce: '0',
    };
    const GDPR_IN_FORCE: LookupWork = { ...GDPR, titles: [GDPR_TITLE], inForce: '1' };
    it('#333 collapses multiple linked dates into one future end on both surfaces', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(new Date('2026-12-31T12:00:00Z'));
        mockQuery.mockImplementation(async (q: string) => {
          expect(q).toContain('?work cdm:resource_legal_date_end-of-validity ?endDate');
          return ['2029-09-22', '2027-01-31', '2027-01-31'].map((date) => ({
            work: iri(`${CELLAR}32023D2686`),
            celexNumber: literal('32023D2686'),
            inForce: literal('1'),
            endDate: literal(date),
          }));
        });
        const result = await runToolContract(eurlex_lookup_celex, { identifier: '32023D2686' });
        expect(result.structuredContent).toMatchObject({
          found: true,
          celex_number: '32023D2686',
          end_of_validity: '2029-09-22',
        });
        expect(result.content).toContainEqual(
          expect.objectContaining({
            text: expect.stringContaining('**End of validity:** 2029-09-22'),
          }),
        );
      } finally {
        vi.useRealTimers();
      }
    });
    const GDPR_CONSOLIDATED: LookupWork = {
      celex: '02016R0679-20160504',
      uri: `${CELLAR}02016R0679-20160504`,
      canonical: true,
      types: ['CONS_TEXT'],
      date: '2016-05-04',
      eli: 'http://data.europa.eu/eli/reg/2016/679/2016-05-04',
      baseInForce: '1',
    };
    const COMPETITION_ARTICLE: LookupWork = {
      celex: '12016E102',
      uri: `${CELLAR}12016E102`,
      canonical: true,
      types: ['TREATY'],
      inForce: '1',
    };
    const AI_PROPOSAL: LookupWork = {
      celex: '52021PC0206',
      uri: `${CELLAR}52021PC0206`,
      canonical: true,
      types: ['PROP_REG'],
      inForce: '0',
    };

    it.each([
      ['a CELEX', '31995L0046', [DPD], false, 1],
      ['a CELEX of an act in force', '32016R0679', [GDPR_IN_FORCE], true, 1],
      ['an ELI', 'http://data.europa.eu/eli/dir/1995/46/oj', [DPD], false, 1],
      ['a bare ELI, after its /oj retry', 'http://data.europa.eu/eli/dir/1995/46', [DPD], false, 2],
      ['an OJ citation', 'Directive 95/46/EC', [DPD], false, 1],
      ['a treaty article', 'Article 102 TFEU', [COMPETITION_ARTICLE], true, 1],
      ['a consolidated CELEX, its base act’s', '02016R0679-20160504', [GDPR_CONSOLIDATED], true, 1],
      [
        'a consolidated ELI, its base act’s',
        'http://data.europa.eu/eli/reg/2016/679/2016-05-04',
        [GDPR_CONSOLIDATED],
        true,
        1,
      ],
      [
        'an ECLI',
        'ECLI:EU:C:2014:317',
        [GOOGLE_SPAIN[0], { ...GOOGLE_SPAIN[1], inForce: '0' }],
        false,
        1,
      ],
    ] as [string, string, LookupWork[], boolean, number][])(
      'reports it for %s on both surfaces, beside the date, in the queries already sent',
      async (_label, identifier, works, inForce, queryCount) => {
        const { structured, text, queries } = await lookup(works, identifier);

        expect(structured).toMatchObject({ found: true, in_force: inForce });
        const lines = readLines(text).filter((line) => /^⟨strong⟩(Type|Date|In Force)/.test(line));
        expect(lines.at(-1)).toBe(`⟨strong⟩In Force:⟨/strong⟩ ${inForce}`);
        expect(queries).toHaveLength(queryCount);
      },
    );

    it.each([
      [
        'an OJ reference',
        'OJ L 281, 23.11.1995, p. 31',
        DPD,
        [
          {
            published: literal('1995-11-23'),
            englishPaged: literal('1'),
            celex: literal('31995L0046'),
            english: literal('1'),
          },
        ],
      ],
      [
        'a Commission document number',
        'COM(2021) 206 final',
        AI_PROPOSAL,
        [{ celex: literal('52021PC0206') }],
      ],
      [
        'a procedure reference',
        '2021/0106(COD)',
        AI_PROPOSAL,
        [{ dossier: iri(`${CELLAR}dossier`), celex: literal('52021PC0206') }],
      ],
    ])(
      'reports it for %s, whose CELEX lookup reads it',
      async (_label, identifier, work, referenceRows) => {
        const answer = lookupCellar([work]);
        mockQuery.mockImplementation(async (q: string) =>
          q.includes('?canonicalAlias') ? answer(q) : referenceRows,
        );

        const result = await runToolContract(eurlex_lookup_celex, { identifier });

        expect(result.structuredContent).toMatchObject({
          celex_number: work.celex,
          in_force: false,
        });
        expect(contentText(result)).toContain('**In Force:** false');
      },
    );

    it('leaves it out on both surfaces for a work CELLAR flags neither way, and on found false', async () => {
      const unflagged = await lookup(
        [{ ...GDPR_CONSOLIDATED, baseInForce: undefined }],
        '02016R0679-20160504',
      );
      expect(unflagged.structured.found).toBe(true);
      expect(unflagged.structured).not.toHaveProperty('in_force');
      expect(unflagged.text).not.toContain('In Force');

      const miss = await lookup([], '31995L0046');
      expect(miss.structured).toEqual({ found: false });
      expect(miss.text).not.toContain('In Force');
    });

    it('reads the resolved work, not another work holding the CELEX', async () => {
      const { structured } = await lookup(
        [{ ...DPD, uri: `${CELLAR}00000000-copy`, canonical: false, inForce: '1' }, DPD],
        '31995L0046',
      );
      expect(structured).toMatchObject({ work_uri: DPD.uri, in_force: false });

      const unflagged = await lookup(
        [
          { ...DPD, uri: `${CELLAR}00000000-copy`, canonical: false, inForce: '1' },
          { ...DPD, inForce: undefined },
        ],
        '31995L0046',
      );
      expect(unflagged.structured).not.toHaveProperty('in_force');
    });

    it('says that an absent flag does not mean false', () => {
      expect(eurlex_lookup_celex.output.shape.in_force.description).toMatch(
        /absent.*does not mean false/i,
      );
    });
  });
});

// --- #223: a blank identifier is refused at parse; a padded one is the same lookup ---

describe('eurlex_lookup_celex blank and padded identifier (#223)', () => {
  const literal = (value: string) => ({ type: 'literal', value });

  /**
   * CELLAR holding the GDPR (also as the act starting OJ L 119, 4.5.2016, p. 1),
   * Article 102 of the consolidated TFEU, and the judgment carrying ECLI:EU:C:2014:317.
   */
  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockImplementation(async (q: string) => {
      if (q.includes('"ECLI:EU:C:2014:317"')) {
        return [
          makeBinding('62012CJ0131', {
            type: `${RESOURCE_TYPE}JUDG`,
            ecli: 'ECLI:EU:C:2014:317',
            canonical: true,
          }),
        ];
      }
      if (q.includes('"oj:JOL_2016_119_R"^^xsd:string')) {
        return [
          {
            published: literal('2016-05-04'),
            englishPaged: literal('1'),
            celex: literal('32016R0679'),
            english: literal('1'),
          },
        ];
      }
      for (const [celex, type] of [
        ['32016R0679', 'REG'],
        ['12016E102', 'TREATY'],
      ] as const) {
        if (q.includes(`"${celex}"^^xsd:string`)) {
          return [makeBinding(celex, { type: `${RESOURCE_TYPE}${type}`, canonical: true })];
        }
      }
      return [];
    });
  });

  it.each(
    (['identifier', 'citation'] as const).flatMap((key) =>
      (['auto', 'celex', 'eli', 'ecli'] as const).flatMap((type) =>
        ['', ' ', '   ', '\t'].map((blank) => [key, type, blank] as const),
      ),
    ),
  )(
    'refuses %s under identifier_type %s: %j at parse, before any CELLAR request',
    async (key, type, blank) => {
      const message =
        'identifier: identifier must be the citation to resolve, not empty or whitespace only.';

      const result = await callTool({ [key]: blank, identifier_type: type });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, message: expect.stringContaining(message) },
      });
      expect(contentText(result)).toContain(message);
      expect(mockQuery).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['a CELEX', '32016R0679', true],
    ['an OJ citation', 'Regulation (EU) 2016/679', true],
    ['an ECLI', 'ECLI:EU:C:2014:317', true],
    ['an Official Journal reference', 'OJ L 119, 4.5.2016, p. 1', true],
    ['a treaty-article citation', 'Article 102 TFEU', true],
    ['a case number', 'C-131/12', false],
  ])(
    'looks up a padded %s as the trimmed one: the same queries, result, and content[]',
    async (_label, identifier, found) => {
      const plain = await callTool({ identifier });
      const plainQueries = sentQueries();
      mockQuery.mockClear();

      const padded = await callTool({ identifier: ` ${identifier} ` });

      expect(padded.isError).toBeFalsy();
      expect(padded.structuredContent).toMatchObject({ found });
      expect(sentQueries()).toStrictEqual(plainQueries);
      expect(padded.structuredContent).toStrictEqual(plain.structuredContent);
      expect(padded.content).toStrictEqual(plain.content);
    },
  );

  it('looks up a padded citation alias as the trimmed identifier', async () => {
    const plain = await callTool({ identifier: 'Regulation (EU) 2016/679' });
    const plainQueries = sentQueries();
    mockQuery.mockClear();

    const padded = await callTool({ citation: ' Regulation (EU) 2016/679 ' });

    expect(padded.structuredContent).toMatchObject({ found: true, celex_number: '32016R0679' });
    expect(sentQueries()).toStrictEqual(plainQueries);
    expect(padded.structuredContent).toStrictEqual(plain.structuredContent);
    expect(padded.content).toStrictEqual(plain.content);
  });

  it('answers a word forced to identifier_type "celex" found false, with its notice', async () => {
    const result = await callTool({ identifier: 'hello', identifier_type: 'celex' });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as { found: boolean; notice?: string };
    expect(structured.found).toBe(false);
    expect(structured.notice).toBe(
      'No CELLAR work matches CELEX HELLO (parsed from "hello"). A CELEX reads {sector}{year}{type}{number} (e.g. 32016R0679); an OJ citation resolves when it names its act type and year (e.g. "Regulation (EU) 2016/679"). To find the act by title words or a partial CELEX, use eurlex_search_documents with keyword.',
    );
    expect(contentText(result)).toContain('No CELLAR work matches CELEX HELLO (parsed from');
    expect(sentQueries()[0]).toContain('"HELLO"^^xsd:string');
  });

  /** Characters trim() keeps that show nothing, written by code point to stay legible. */
  const ZWSP = String.fromCodePoint(0x200b);
  const ZWJ = String.fromCodePoint(0x200d);
  const NEL = String.fromCodePoint(0x85);
  const SOH = String.fromCodePoint(0x01);
  const WORD_JOINER = String.fromCodePoint(0x2060);
  const MONGOLIAN_VOWEL_SEPARATOR = String.fromCodePoint(0x180e);
  const TAG_SPACE = String.fromCodePoint(0xe0020);
  const IDEOGRAPHIC_SPACE = String.fromCodePoint(0x3000);

  /**
   * An identifier of characters trim() keeps but that show nothing names nothing
   * either. The table of such forms is in the lexical-safety gate; these cases prove
   * the wiring under each identifier_type and the citation alias.
   */
  it.each([
    ['identifier', 'auto', 'a zero-width space', ZWSP],
    ['identifier', 'celex', 'NEL', NEL],
    ['identifier', 'eli', 'a word joiner between spaces', ` ${WORD_JOINER} `],
    ['identifier', 'ecli', 'a zero-width joiner', ZWJ],
    ['citation', 'auto', 'the Mongolian vowel separator', MONGOLIAN_VOWEL_SEPARATOR],
  ] as const)(
    'refuses %s under identifier_type %s holding %s alone at parse, before any CELLAR request',
    async (key, type, _label, invisible) => {
      const message =
        'identifier: identifier must be the citation to resolve, not empty or whitespace only.';

      const result = await callTool({ [key]: invisible, identifier_type: type });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, message: expect.stringContaining(message) },
      });
      expect(contentText(result)).toContain(message);
      expect(mockQuery).not.toHaveBeenCalled();
    },
  );

  it('reads a CELEX followed by a zero-width space as no format under "auto", as before', async () => {
    const identifier = `32016R0679${ZWSP}`;

    const result = await callTool({ identifier });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        message: `Cannot determine format of identifier: ${identifier}`,
        data: { reason: 'ambiguous_identifier' },
      },
    });
    expect(contentText(result)).toContain(`Cannot determine format of identifier: ${identifier}`);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('looks up a CELEX followed by a zero-width space as sent under "celex", as before', async () => {
    const identifier = `32016R0679${ZWSP}`;

    const result = await callTool({ identifier, identifier_type: 'celex' });

    expect(result.isError).toBeFalsy();
    const notice = `No CELLAR work matches CELEX ${identifier}. A CELEX reads {sector}{year}{type}{number} (e.g. 32016R0679); an OJ citation resolves when it names its act type and year (e.g. "Regulation (EU) 2016/679"). To find the act by title words or a partial CELEX, use eurlex_search_documents with keyword.`;
    expect(result.structuredContent).toStrictEqual({ found: false, notice });
    expect(contentText(result)).toContain(`No CELLAR work matches CELEX ${identifier}.`);
    expect(sentQueries()).toHaveLength(1);
    expect(sentQueries()[0]).toContain(
      `?work cdm:resource_legal_id_celex "${identifier}"^^xsd:string .`,
    );
  });

  /**
   * The visible-character check reads the whole value when it finds none. Timed through
   * the input schema, in thread CPU at each doubling from 5k to 320k characters, each
   * size's outcome asserted and its time bounded before the next runs. A measurement is
   * the least of five batches, a batch parsing the value enough times to read about 80k
   * characters; the 5k baseline is timed again beside each larger size, and the full 64×
   * span over the slowest baseline stays under 256×. The body never yields to a timer,
   * so Vitest's timeout could only fail linear work under load: it is off, and the
   * per-size bound stops a super-linear regression.
   */
  it.each<[string, (n: number) => string, boolean]>([
    ['one long line ending in a break', (n) => `${ZWSP.repeat(n - 2)}\ny`, true],
    ['breaks throughout', (n) => `${ZWSP}${'  \r\n'.repeat(n / 4 - 1)}${ZWSP}`, false],
    ['a run of one control', (n) => NEL.repeat(n), false],
    ['a run of astral format characters', (n) => TAG_SPACE.repeat(n / 2), false],
    [
      'a run mixing every class',
      (n) => `${ZWSP}${NEL}${IDEOGRAPHIC_SPACE}${SOH}`.repeat(n / 4),
      false,
    ],
  ])(
    'checks for a visible character in linear time: %s',
    async (_label, shape, accepted) => {
      const time = async (size: number) => {
        const input = { identifier: shape(size) };
        expect(eurlex_lookup_celex.input.safeParse(input).success).toBe(accepted);
        const calls = Math.max(1, Math.round(80_000 / size));
        const batch = await bestCpuMs(() => {
          for (let call = 0; call < calls; call++) eurlex_lookup_celex.input.safeParse(input);
        });
        expect(batch, `${size} characters: ${batch.toFixed(3)} ms CPU`).toBeLessThan(150);
        return batch / calls;
      };
      const baselines: number[] = [];
      const timings: number[] = [];
      for (const size of [10_000, 20_000, 40_000, 80_000, 160_000, 320_000]) {
        baselines.push(await time(5_000));
        timings.push(await time(size));
      }
      const largest = timings.at(-1) ?? 0;
      expect(
        largest / Math.max(...baselines, 0.001),
        JSON.stringify({ baselines, timings }),
      ).toBeLessThan(256);
      expect(mockQuery).not.toHaveBeenCalled();
    },
    0,
  );
});

describe('consolidated version partial SPARQL replicas (#295)', () => {
  const lit = (value: string) => ({ type: 'literal', value });
  const iri = (value: string) => ({ type: 'uri', value });
  const PARTIAL_WORK =
    'http://publications.europa.eu/resource/cellar/25ae2154-fe55-11f1-b38b-01aa75ed71a1';
  const ECB_WORK =
    'http://publications.europa.eu/resource/cellar/700327e1-8af4-437d-bea8-2c575008e4e0';
  const TITLE =
    'Regulation (EU) 2023/1542 of the European Parliament and of the Council of 12 July 2023';

  beforeEach(() => {
    mockQuery.mockReset();
    mockFetchIdentifiersNotice.mockReset();
    mockFetchIdentifiersNotice.mockResolvedValue({ kind: 'not_found' });
  });

  it('resolves a partial consolidated replica by CELEX and percent-encoded CELEX with fallback date and type on both surfaces', async () => {
    mockQuery.mockImplementation(async (sparql: string) => {
      if (
        sparql.includes(
          '<http://www.w3.org/2002/07/owl#sameAs> <http://publications.europa.eu/resource/celex/02023R1542-20261111>',
        ) &&
        sparql.includes('cdm:act_consolidated_date')
      ) {
        return [
          {
            work: iri(PARTIAL_WORK),
            celexNumber: lit('02023R1542-20261111'),
            canonicalAlias: iri('http://publications.europa.eu/resource/celex/02023R1542-20261111'),
            consDate: lit('2026-11-11'),
            baseInForce: lit('1'),
            title: lit(TITLE),
          },
        ];
      }
      if (
        sparql.includes(
          '<http://www.w3.org/2002/07/owl#sameAs> <http://publications.europa.eu/resource/celex/02014D0029%2801%29-20170822>',
        ) &&
        sparql.includes('cdm:act_consolidated_date')
      ) {
        return [
          {
            work: iri(ECB_WORK),
            celexNumber: lit('02014D0029(01)-20170822'),
            canonicalAlias: iri(
              'http://publications.europa.eu/resource/celex/02014D0029%2801%29-20170822',
            ),
            consDate: lit('2017-08-22'),
            baseInForce: lit('0'),
            title: lit('Decision of the European Central Bank'),
          },
        ];
      }
      return [];
    });

    const batteries = await runToolContract(eurlex_lookup_celex, {
      identifier: '02023R1542-20261111',
    });
    expect(batteries.isError).toBeFalsy();
    expect(batteries.structuredContent).toEqual({
      found: true,
      work_uri: PARTIAL_WORK,
      celex_number: '02023R1542-20261111',
      resource_type: 'Consolidated Text',
      date: '2026-11-11',
      in_force: true,
      title: TITLE,
    });
    const text = batteries.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('**Type:** Consolidated Text');
    expect(text).toContain('**Date:** 2026-11-11');
    expect(text).toContain('**In Force:** true');
    expect(mockQuery).toHaveBeenCalledTimes(1);

    mockQuery.mockClear();
    const ecb = await runToolContract(eurlex_lookup_celex, {
      identifier: '02014D0029(01)-20170822',
    });
    expect(ecb.structuredContent).toMatchObject({
      found: true,
      work_uri: ECB_WORK,
      celex_number: '02014D0029(01)-20170822',
      resource_type: 'Consolidated Text',
      date: '2017-08-22',
      in_force: false,
    });
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it('resolves a partial consolidated replica by ELI URI with decoded CELEX, fallback date, and Consolidated Text type', async () => {
    mockQuery.mockImplementation(async (sparql: string) => {
      if (
        sparql.includes(
          '<http://www.w3.org/2002/07/owl#sameAs> <http://publications.europa.eu/resource/eli/dec/2014/477/2017-08-22>',
        ) &&
        sparql.includes('cdm:act_consolidated_date')
      ) {
        return [
          {
            work: iri(ECB_WORK),
            celexNumber: lit('02014D0029%2801%29-20170822'),
            consDate: lit('2017-08-22'),
            baseInForce: lit('0'),
            title: lit('Decision of the European Central Bank'),
          },
        ];
      }
      return [];
    });

    const response = await runToolContract(eurlex_lookup_celex, {
      identifier: 'http://data.europa.eu/eli/dec/2014/477/2017-08-22',
    });
    expect(response.isError).toBeFalsy();
    expect(response.structuredContent).toEqual({
      found: true,
      work_uri: ECB_WORK,
      celex_number: '02014D0029(01)-20170822',
      resource_type: 'Consolidated Text',
      date: '2017-08-22',
      in_force: false,
      title: 'Decision of the European Central Bank',
    });
    const text = response.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('**CELEX:** 02014D0029(01)-20170822');
    expect(text).toContain('**Type:** Consolidated Text');
    expect(text).toContain('**Date:** 2017-08-22');
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it('characterization: keeps non-consolidated copy/summary aliases rejected and sends no consolidated alias arm', async () => {
    mockQuery.mockResolvedValue([]);
    for (const copyAlias of [
      '62025CC0391_1',
      '62012CJ0131_SUM',
      '62022TJ0181_1',
      '62022TJ0181_EXT',
    ]) {
      mockQuery.mockClear();
      const res = await runToolContract(eurlex_lookup_celex, { identifier: copyAlias });
      expect(res.structuredContent).toMatchObject({ found: false });
      expect(mockQuery.mock.calls[0]?.[0]).not.toContain('cdm:act_consolidated_date');
    }
  });
});
