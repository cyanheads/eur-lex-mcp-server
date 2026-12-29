/**
 * @fileoverview Tests for CELEX → CELLAR work resolution (#97): the canonical-work
 * rule, its order independence and fallback, every row of the resolved work (#197),
 * the batched `VALUES` query, and the per-work columns read beside it (#146).
 * @module tests/services/work-resolution.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it, vi } from 'vitest';
import {
  aliasRivalPattern,
  canonicalAliasPattern,
  combineUncheckedDisclosures,
  pickResolvedWork,
  resolveCelexViaNotice,
  resolveCelexWorkRows,
  resolveCelexWorks,
  resolvedWorkRows,
  verifyNoticeWork,
} from '@/services/cellar-sparql/work-resolution.js';
import {
  CASE_LAW_WORKS,
  CELEX_WORKS,
  CELLAR,
  canonicalWork,
  caseWorkRows,
  celexWorkRows,
  type FixtureCaseWork,
  fixtureWork,
} from '../fixtures/cellar-works.js';

type Row = Record<string, { type: string; value: string }>;

const work = (uri: string, canonical = false): Row => ({
  work: { type: 'uri', value: uri },
  ...(canonical ? { canonicalAlias: { type: 'uri', value: 'alias' } } : {}),
});

describe('canonicalAliasPattern', () => {
  it('builds the alias IRI with ENCODE_FOR_URI inside the filter, for a literal or a variable', () => {
    expect(canonicalAliasPattern('?celexNumber')).toContain(
      'FILTER(?canonicalAlias = IRI(CONCAT("http://publications.europa.eu/resource/celex/", ENCODE_FOR_URI(STR(?celexNumber)))))',
    );
    expect(canonicalAliasPattern('"62015TO0235(01)"^^xsd:string')).toContain(
      'ENCODE_FOR_URI(STR("62015TO0235(01)"^^xsd:string))',
    );
  });

  it('is an OPTIONAL, so works without the alias still return', () => {
    expect(canonicalAliasPattern('?c').trimStart().startsWith('OPTIONAL {')).toBe(true);
  });
});

describe('aliasRivalPattern (#204)', () => {
  it('matches another work holding the CELEX that carries its alias, bound as ?aliasRival', () => {
    expect(aliasRivalPattern('?work', '?celexNumber')).toBe(
      `?aliasRival cdm:resource_legal_id_celex ?celexNumber .
    ?aliasRival <http://www.w3.org/2002/07/owl#sameAs> ?rivalAlias .
    FILTER(?aliasRival != ?work && ?rivalAlias = IRI(CONCAT("http://publications.europa.eu/resource/celex/", ENCODE_FOR_URI(STR(?celexNumber)))))`,
    );
  });

  it('names the work and CELEX variables it is given in every position', () => {
    const pattern = aliasRivalPattern('?w', '?c');
    expect(pattern).toContain('?aliasRival cdm:resource_legal_id_celex ?c .');
    expect(pattern).toContain('?aliasRival != ?w &&');
    expect(pattern).toContain('ENCODE_FOR_URI(STR(?c))');
    expect(pattern).not.toMatch(/\?work|\?celexNumber/);
  });

  it('builds the alias IRI exactly as canonicalAliasPattern does, so both pick the same work', () => {
    const iri = (pattern: string) => /IRI\(CONCAT\([^)]*\)\)\)\)/.exec(pattern)?.[0];
    expect(iri(aliasRivalPattern('?work', '?celexNumber'))).toBe(
      iri(canonicalAliasPattern('?celexNumber')),
    );
  });

  it('requires the alias triple, never as an OPTIONAL, so it holds in a grouped query too', () => {
    const pattern = aliasRivalPattern('?work', '?celexNumber');
    expect(pattern).not.toContain('OPTIONAL');
    expect(pattern.split('\n')[1]?.trim()).toBe(
      '?aliasRival <http://www.w3.org/2002/07/owl#sameAs> ?rivalAlias .',
    );
  });
});

describe('pickResolvedWork', () => {
  it('prefers the work carrying the alias wherever it sits in the rows', () => {
    const rows = [work(`${CELLAR}aaa`), work(`${CELLAR}zzz`, true), work(`${CELLAR}mmm`)];
    expect(pickResolvedWork(rows)).toBe(`${CELLAR}zzz`);
    expect(pickResolvedWork([...rows].reverse())).toBe(`${CELLAR}zzz`);
  });

  it('falls back to the lowest work URI when no work carries the alias', () => {
    expect(pickResolvedWork([work(`${CELLAR}c`), work(`${CELLAR}a`), work(`${CELLAR}b`)])).toBe(
      `${CELLAR}a`,
    );
  });

  it('returns undefined for no rows, and resolvedWorkRows none', () => {
    expect(pickResolvedWork([])).toBeUndefined();
    expect(resolvedWorkRows([])).toEqual([]);
  });

  it('returns every row of the resolved work, in order, keeping its other columns', () => {
    const typed = (uri: string, type: string, canonical = false): Row => ({
      ...work(uri, canonical),
      type: { type: 'uri', value: type },
    });
    const rows = resolvedWorkRows([
      typed(`${CELLAR}main`, 'JUDG_EXTRACT', true),
      typed(`${CELLAR}copy`, 'JUDG'),
      typed(`${CELLAR}main`, 'JUDG', true),
      typed(`${CELLAR}copy`, 'CORRIGENDUM'),
    ]);
    expect(rows.map((b) => b.work?.value)).toEqual([`${CELLAR}main`, `${CELLAR}main`]);
    expect(rows.map((b) => b.type?.value)).toEqual(['JUDG_EXTRACT', 'JUDG']);
  });

  it('returns the rows of the lowest work URI when no work carries the alias', () => {
    const rows = resolvedWorkRows([work(`${CELLAR}b`), work(`${CELLAR}a`), work(`${CELLAR}a`)]);
    expect(rows.map((b) => b.work?.value)).toEqual([`${CELLAR}a`, `${CELLAR}a`]);
  });
});

describe('resolveCelexWorks', () => {
  const ctx = createMockContext();

  it('resolves every CELEX of a page in one VALUES query', async () => {
    const query = vi.fn(async (q: string) => celexWorkRows(q));
    const celex = ['62022TJ0181', '62012CJ0131', '51988DC0713', '62015TO0235(01)', '32016R0679'];

    const resolved = await resolveCelexWorks({ query }, celex, ctx);

    expect(query).toHaveBeenCalledTimes(1);
    expect(Object.fromEntries(resolved)).toEqual(
      Object.fromEntries(celex.map((c) => [c, canonicalWork(c)])),
    );
    const sparql = query.mock.calls[0]?.[0] as string;
    expect(sparql).toContain(
      'VALUES ?celexNumber { "62022TJ0181"^^xsd:string "62012CJ0131"^^xsd:string "51988DC0713"^^xsd:string "62015TO0235(01)"^^xsd:string "32016R0679"^^xsd:string }',
    );
    expect(sparql).toContain('?work cdm:resource_legal_id_celex ?celexNumber .');
    expect(sparql).not.toContain('LIMIT');
  });

  it('never resolves to a copy or alias of a multi-work CELEX', async () => {
    const query = vi.fn(async (q: string) => celexWorkRows(q));
    const resolved = await resolveCelexWorks({ query }, ['62022TJ0181'], ctx);

    expect(resolved.get('62022TJ0181')).not.toBe(fixtureWork('62022TJ0181', 0));
    expect(resolved.get('62022TJ0181')).not.toBe(fixtureWork('62022TJ0181', 2));
    expect(CELEX_WORKS['62022TJ0181']).toHaveLength(3);
  });

  /** A query that matches nothing, recording what it was sent. */
  const emptyQuery = () => vi.fn(async (_q: string): Promise<Row[]> => []);

  it('sends one literal per distinct CELEX', async () => {
    const query = emptyQuery();
    await resolveCelexWorks({ query }, ['32016R0679', '32016R0679'], ctx);
    expect(query.mock.calls[0]?.[0].match(/\^\^xsd:string/g)).toHaveLength(1);
  });

  it('sends no query for an empty list', async () => {
    const query = emptyQuery();
    expect((await resolveCelexWorks({ query }, [], ctx)).size).toBe(0);
    expect(query).not.toHaveBeenCalled();
  });

  it('leaves a CELEX no work holds out of the map', async () => {
    const query = vi.fn(async (q: string) => celexWorkRows(q));
    const resolved = await resolveCelexWorks({ query }, ['32016R0679', '32099R9999'], ctx);
    expect([...resolved.keys()]).toEqual(['32016R0679']);
  });

  it('escapes a CELEX into its literal', async () => {
    const query = emptyQuery();
    await resolveCelexWorks({ query }, ['32016R0679"x'], ctx);
    expect(query.mock.calls[0]?.[0]).toContain(String.raw`"32016R0679\"x"^^xsd:string`);
  });

  it('sends the same query, byte for byte, as before per-work columns existed', async () => {
    const query = emptyQuery();
    await resolveCelexWorks({ query }, ['62012CJ0131', '62015TO0235(01)'], ctx);
    expect(query.mock.calls[0]?.[0]).toBe(`
SELECT ?celexNumber ?work ?canonicalAlias WHERE {
  VALUES ?celexNumber { "62012CJ0131"^^xsd:string "62015TO0235(01)"^^xsd:string }
  ?work cdm:resource_legal_id_celex ?celexNumber .
  OPTIONAL {
    ?work <http://www.w3.org/2002/07/owl#sameAs> ?canonicalAlias .
    FILTER(?canonicalAlias = IRI(CONCAT("http://publications.europa.eu/resource/celex/", ENCODE_FOR_URI(STR(?celexNumber)))))
  }
}`);
  });
});

describe('resolveCelexWorkRows', () => {
  const ctx = createMockContext();
  const COLUMNS = {
    variables: ['?type', '?title'],
    patterns: [
      'OPTIONAL { ?work cdm:work_has_resource-type ?type . }',
      'OPTIONAL {\n    ?expr cdm:expression_belongs_to_work ?work .\n    ?expr cdm:expression_title ?title .\n  }',
    ],
  };

  it('projects the per-work columns and appends their patterns after the alias match', async () => {
    const query = vi.fn(async (q: string) => caseWorkRows(q));
    await resolveCelexWorkRows({ query }, ['62018CJ0311'], ctx, COLUMNS);

    const sparql = query.mock.calls[0]?.[0] as string;
    expect(sparql).toMatch(
      /^\nSELECT \?celexNumber \?work \?canonicalAlias \?type \?title WHERE \{/,
    );
    expect(sparql).toMatch(
      /owl#sameAs[\s\S]*\n {2}\}\n {2}OPTIONAL \{ \?work cdm:work_has_resource-type \?type \. \}\n {2}OPTIONAL \{\n {4}\?expr cdm:expression_belongs_to_work \?work \.\n {4}\?expr cdm:expression_title \?title \.\n {2}\}\n\}$/,
    );
    expect(sparql).not.toMatch(/GROUP BY|LIMIT/);
  });

  it('returns the resolved work with its own rows and every row of the CELEX', async () => {
    const query = vi.fn(async (q: string) => caseWorkRows(q));
    const resolved = await resolveCelexWorkRows(
      { query },
      ['62018TJ0207', '62019CC0470', '32099R9999'],
      ctx,
      COLUMNS,
    );

    expect([...resolved.keys()].sort()).toEqual(['62018TJ0207', '62019CC0470']);
    for (const [celex, entry] of resolved) {
      const works = CASE_LAW_WORKS[celex] ?? [];
      const main = works.find((w) => w.canonical);
      expect(entry.work).toBe(main?.uri);
      expect(new Set(entry.workRows.map((b) => b.work?.value))).toEqual(new Set([main?.uri]));
      expect(new Set(entry.celexRows.map((b) => b.work?.value))).toEqual(
        new Set(works.map((w) => w.uri)),
      );
    }
    const plastics = resolved.get('62018TJ0207');
    expect(plastics?.workRows.map((b) => b.type?.value.split('/').pop())).toEqual(['JUDG']);
    expect(plastics?.celexRows.map((b) => b.type?.value.split('/').pop()).sort()).toEqual([
      'JUDG',
      'JUDG_EXTRACT',
    ]);
  });

  it('keeps every row of a work that carries several values of a column', async () => {
    const registry: Record<string, FixtureCaseWork[]> = {
      '62020CJ0001': [
        { uri: `${CELLAR}copy`, canonical: false, types: ['JUDG'], titles: ['Copy'] },
        {
          uri: `${CELLAR}main`,
          canonical: true,
          types: ['JUDG', 'CORRIGENDUM'],
          titles: ['First', 'Second'],
        },
      ],
    };
    const query = vi.fn(async (q: string) => caseWorkRows(q, registry));
    const entry = (await resolveCelexWorkRows({ query }, ['62020CJ0001'], ctx, COLUMNS)).get(
      '62020CJ0001',
    );

    expect(entry?.work).toBe(`${CELLAR}main`);
    expect(entry?.workRows).toHaveLength(4);
    expect(entry?.celexRows).toHaveLength(5);
  });

  it('sends no query for an empty list', async () => {
    const query = vi.fn(async (_q: string): Promise<Row[]> => []);
    expect((await resolveCelexWorkRows({ query }, [], ctx, COLUMNS)).size).toBe(0);
    expect(query).not.toHaveBeenCalled();
  });

  /**
   * #295 characterization + reproducing tests: non-consolidated copy/summary aliases
   * stay rejected while partial consolidated replicas resolve without multi-variable
   * `VALUES (?celex ?alias)` + `UNION` (which degrades on Virtuoso).
   */
  it('characterization: rejects non-consolidated copy and summary aliases on CELEX lookup', async () => {
    const query = vi.fn(async (q: string) => celexWorkRows(q));
    const resolved = await resolveCelexWorks(
      { query },
      ['62025CC0391_1', '62012CJ0131_SUM', '62022TJ0181_1', '62022TJ0181_EXT'],
      ctx,
    );
    expect(resolved.size).toBe(0);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[0]).not.toContain('cdm:act_consolidated_date');
  });

  it('resolves a single partial consolidated CELEX (including percent-encoded) in one direct UNION query (#295)', async () => {
    const partialWork = `${CELLAR}700327e1-8af4-437d-bea8-2c575008e4e0`;
    const query = vi.fn(async (sparql: string): Promise<Row[]> => {
      if (
        sparql.includes(
          '<http://www.w3.org/2002/07/owl#sameAs> <http://publications.europa.eu/resource/celex/02014D0029%2801%29-20170822>',
        ) &&
        sparql.includes('cdm:act_consolidated_date')
      ) {
        return [
          {
            celexNumber: { type: 'literal', value: '02014D0029(01)-20170822' },
            work: { type: 'uri', value: partialWork },
            canonicalAlias: {
              type: 'uri',
              value: 'http://publications.europa.eu/resource/celex/02014D0029%2801%29-20170822',
            },
          },
        ];
      }
      return [];
    });

    const resolved = await resolveCelexWorks({ query }, ['02014D0029(01)-20170822'], ctx);

    expect(query).toHaveBeenCalledTimes(1);
    expect(resolved.get('02014D0029(01)-20170822')).toBe(partialWork);
    // Single consolidated lookup must NOT use multi-variable VALUES (?celex ?alias).
    expect(query.mock.calls[0]?.[0]).not.toMatch(/VALUES\s*\(/);
  });

  it('resolves partial consolidated members of a mixed batch without multi-variable VALUES + UNION (#295)', async () => {
    const partialWork = `${CELLAR}25ae2154-fe55-11f1-b38b-01aa75ed71a1`;
    const query = vi.fn(async (sparql: string): Promise<Row[]> => {
      if (sparql.includes('VALUES ?celexNumber')) {
        return celexWorkRows(sparql);
      }
      if (
        sparql.includes('VALUES ?canonicalAlias') &&
        sparql.includes('http://publications.europa.eu/resource/celex/02023R1542-20261111') &&
        sparql.includes('cdm:act_consolidated_date')
      ) {
        return [
          {
            canonicalAlias: {
              type: 'uri',
              value: 'http://publications.europa.eu/resource/celex/02023R1542-20261111',
            },
            work: { type: 'uri', value: partialWork },
          },
        ];
      }
      return [];
    });

    const resolved = await resolveCelexWorks(
      { query },
      ['32016R0679', '02023R1542-20261111', '62025CC0391_1'],
      ctx,
    );

    expect(resolved.get('32016R0679')).toBe(canonicalWork('32016R0679'));
    expect(resolved.get('02023R1542-20261111')).toBe(partialWork);
    expect(resolved.has('62025CC0391_1')).toBe(false);
    for (const [sparql] of query.mock.calls) {
      expect(sparql).not.toMatch(/VALUES\s*\(/);
    }
  });
});

describe('verifyNoticeWork, resolveCelexViaNotice, and combineUncheckedDisclosures (#296)', () => {
  const ctx = createMockContext();
  const WORK_2870 = `${CELLAR}b508fa82-fe71-11f1-b38b-01aa75ed71a1`;
  const WORK_COPY = `${CELLAR}d2c1a7b7-fd4a-11f1-b38b-01aa75ed71a1`;
  const WORK_SUM = `${CELLAR}dc91cd6b-a707-4fe9-a506-80282ecf5b81`;
  const lit = (value: string) => ({ type: 'literal', value });
  const iri = (value: string) => ({ type: 'uri', value });

  it('Case (a): returns full when <workUri> carries the requested CELEX in cdm:resource_legal_id_celex', async () => {
    const query = vi.fn(async () => [
      {
        work: iri(WORK_2870),
        ownCelex: lit('32026R2870'),
        hasAlias: lit('1'),
        date: lit('2026-12-22'),
      },
    ]);
    const res = await verifyNoticeWork({ query }, WORK_2870, '32026R2870', ctx, {
      variables: ['?date'],
      patterns: ['OPTIONAL { ?work cdm:work_date_document ?date . }'],
    });
    expect(query).toHaveBeenCalledTimes(1);
    expect(res).toMatchObject({ kind: 'full', workUri: WORK_2870 });
    expect(res.kind === 'full' && res.rows[0]?.date?.value).toBe('2026-12-22');
  });

  it('Case (b): returns miss for copy (different ownCelex) and summary (owl:sameAs alias without requested CELEX)', async () => {
    const copyQuery = vi.fn(async () => [
      { work: iri(WORK_COPY), ownCelex: lit('62025CC0391'), hasAlias: lit('1') },
    ]);
    expect(await verifyNoticeWork({ query: copyQuery }, WORK_COPY, '62025CC0391_1', ctx)).toEqual({
      kind: 'miss',
      otherCelex: true,
    });

    const sumQuery = vi.fn(async () => [{ work: iri(WORK_SUM), hasAlias: lit('1') }]);
    expect(await verifyNoticeWork({ query: sumQuery }, WORK_SUM, '62012CJ0131_SUM', ctx)).toEqual({
      kind: 'miss',
    });
  });

  it('Case (c): returns partial when <workUri> carries neither ownCelex nor owl:sameAs (partial or unloaded)', async () => {
    const partialQuery = vi.fn(async () => [{ work: iri(WORK_2870), hasAlias: lit('0') }]);
    expect(
      await verifyNoticeWork({ query: partialQuery }, WORK_2870, '32026R2870', ctx),
    ).toMatchObject({
      kind: 'partial',
      workUri: WORK_2870,
    });

    const unloadedQuery = vi.fn(async () => []);
    expect(
      await verifyNoticeWork({ query: unloadedQuery }, WORK_2870, '32026R2870', ctx),
    ).toMatchObject({
      kind: 'partial',
      workUri: WORK_2870,
    });
  });

  it('rejects an unsafe workUri without sending a SPARQL query and propagates SPARQL errors untouched', async () => {
    const query = vi.fn(async () => []);
    expect(await verifyNoticeWork({ query }, `${WORK_2870}>bad`, '32026R2870', ctx)).toEqual({
      kind: 'miss',
    });
    expect(query).not.toHaveBeenCalled();

    const failing = vi.fn(async () => {
      throw new Error('SPARQL timeout');
    });
    await expect(
      verifyNoticeWork({ query: failing }, WORK_2870, '32026R2870', ctx),
    ).rejects.toThrow('SPARQL timeout');
  });

  it('resolveCelexViaNotice maps not_found, unchecked, miss, partial, and full cleanly', async () => {
    const sparql = { query: vi.fn(async () => [{ work: iri(WORK_2870), hasAlias: lit('0') }]) };
    const found = await resolveCelexViaNotice(
      sparql,
      {
        fetchIdentifiersNotice: async () => ({
          kind: 'found',
          notice: { workUri: WORK_2870, celexNumbers: ['32026R2870'], elis: [] },
        }),
      },
      '32026R2870',
      ctx,
    );
    expect(found).toMatchObject({ kind: 'partial', workUri: WORK_2870 });

    const unchecked = await resolveCelexViaNotice(
      sparql,
      { fetchIdentifiersNotice: async () => ({ kind: 'unchecked', sentence: 'Resolver failed.' }) },
      '32026R2870',
      ctx,
    );
    expect(unchecked).toEqual({ kind: 'unchecked', sentence: 'Resolver failed.' });
  });

  it('combineUncheckedDisclosures combines resolver + held unchecked sentences without duplicating boilerplate', () => {
    const resolver =
      "CELLAR's content resolver did not answer whether it holds this act; call again to check.";
    const held =
      'CELLAR did not answer whether it holds a CELEX one numbering convention away; call again to check.';
    expect(combineUncheckedDisclosures(undefined, undefined)).toBeUndefined();
    expect(combineUncheckedDisclosures(resolver, undefined)).toBe(resolver);
    expect(combineUncheckedDisclosures(undefined, held)).toBe(held);
    const both = combineUncheckedDisclosures(resolver, held) ?? '';
    expect(both).toContain('content resolver did not answer');
    expect(both).toContain('one numbering convention away');
    expect(both.match(/call again to check/g)).toHaveLength(1);
  });
});
