/**
 * @fileoverview eurlex_get_relations `include_citation_paragraphs` and `article` on
 * `cites` (#257), through the actual CELLAR service over a stubbed endpoint. The stub
 * answers from a graph of works and annotations by reading each query's own clauses, so
 * a query that drops one of them returns the wrong rows.
 * @module tests/tools/eurlex-get-relations.citations.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { eurlex_get_relations } from '@/mcp-server/tools/definitions/eurlex-get-relations.tool.js';
import { initCellarSparqlService } from '@/services/cellar-sparql/cellar-sparql-service.js';
import { CELLAR, isResolutionQuery, requestedCelex } from '../fixtures/cellar-works.js';
import { readCommonMark } from '../helpers/commonmark.js';

afterEach(() => vi.unstubAllGlobals());

/** One work: its CELEX and date, and whether it is a `do_not_index` copy of that CELEX's work. */
interface Work {
  celex?: string;
  copy?: true;
  date: string;
}
/** One annotation node: a citing work, the works it names as cited, and its fragments. */
interface Annotation {
  cited: string[];
  from?: string[];
  of: string;
  to?: string[];
}
interface Graph {
  annotations: Annotation[];
  basedOn?: [string, string][];
  /** Edges as `[citing, cited]`. */
  edges: [string, string][];
  national?: [string, string][];
  works: Record<string, Work>;
}

const uri = (id: string) => `${CELLAR}${id}`;
const id = (value: string) => value.replace(CELLAR, '');
const iris = (text: string) => [...text.matchAll(/<([^>]+)>/g)].map((m) => id(m[1] ?? ''));

/** CELLAR over `graph`; `fail` answers the queries it accepts with a rejection. */
function cellar(graph: Graph, fail: (query: string) => boolean = () => false) {
  initCellarSparqlService({} as AppConfig, {} as StorageService, {
    cellarSparqlEndpoint: 'http://cellar.test/sparql',
    eurLexContentBaseUrl: 'http://content.test',
    sparqlQueryTimeoutMs: 5000,
    maxSparqlResults: 100,
  });
  const queries: string[] = [];
  const stats = { inFlight: 0, maxInFlight: 0 };
  const { works, edges, annotations } = graph;
  const lit = (value: string) => ({ type: 'literal', value });
  /** The works whose annotations a clause reads for `work`: itself, and its copies when asked. */
  const readFor = (work: string, copies: boolean) =>
    Object.keys(works).filter(
      (other) =>
        other === work ||
        (copies && works[work]?.celex !== undefined && works[other]?.celex === works[work]?.celex),
    );
  const ends = (direction: string, related: string, sources: string[]): [string, string][] =>
    sources.map((source) => (direction === 'incoming' ? [related, source] : [source, related]));
  const references = (arm: string, a: string, b: string) =>
    arm.includes('cdm:case-law_national_act_reference_european') ||
    arm.includes(`"${works[b]?.celex}"^^xsd:string`)
      ? (graph.national ?? []).flatMap(([from, value]) => {
          const [celex, ...parts] = value.split('-');
          return from === a && celex === works[b]?.celex ? [parts.join('-')] : [];
        })
      : [];

  const pageRows = (query: string) =>
    query.split(' UNION { SELECT').flatMap((arm) => {
      const direction = /BIND\("(\w+)" AS \?direction\)/.exec(arm)?.[1] ?? '';
      if (!arm.includes('cdm:work_cites_work')) return [];
      const named = /VALUES \?versionWork \{ ([^}]*) \}/.exec(arm)?.[1];
      const edge = /<([^>]+)> cdm:work_cites_work|cdm:work_cites_work <([^>]+)>/.exec(arm);
      const sources = named ? iris(named) : [id(edge?.[1] ?? edge?.[2] ?? '')];
      const sectors = /IN \(([^)]*)\)/.exec(/SUBSTR[^\n]*/.exec(arm)?.[0] ?? '')?.[1];
      const written = /REGEX\(STR\(\?citedArticle\), "((?:[^"\\]|\\.)*)", "i"\)/.exec(arm)?.[1];
      const article = written && new RegExp(written.replaceAll('\\\\', '\\'), 'i');
      const pattern = /REGEX\(STRAFTER\(STR\(\?ref\), "-"\), "([^"]+)"/.exec(arm)?.[1];
      const nationalArticle = pattern && new RegExp(pattern, 'i');
      const copies = arm.includes('?citingCopy');
      const sole = arm.includes('FILTER NOT EXISTS { ?articleCitation');
      const [, limit = '0', offset = '0'] = /LIMIT (\d+) OFFSET (\d+)/.exec(arm) ?? [];
      return Object.keys(works)
        .filter((w) => !works[w]?.copy)
        .filter((w) => !sectors || sectors.includes(`"${works[w]?.celex?.[0]}"`))
        .filter((w) =>
          ends(direction, w, sources).some(([a, b]) => {
            const national = references(arm, a, b);
            if (
              !article &&
              arm.includes('cdm:case-law_national_based_on_resource_legal') &&
              graph.basedOn?.some(([from, to]) => a === from && b === to)
            )
              return true;
            if (national.some((fragment) => !nationalArticle || nationalArticle.test(fragment)))
              return true;
            if (!edges.some(([citing, cited]) => citing === a && cited === b)) return false;
            return (
              !article ||
              annotations.some(
                (a) =>
                  readFor(w, copies).includes(a.of) &&
                  a.cited.some((c) => sources.includes(c)) &&
                  (!sole || a.cited.length === 1) &&
                  a.to?.some((fragment) => article.test(fragment)),
              )
            );
          }),
        )
        .sort(
          (a, b) => `${works[b]?.date}`.localeCompare(`${works[a]?.date}`) || a.localeCompare(b),
        )
        .slice(Number(offset), Number(offset) + Number(limit))
        .map((w) => ({
          relatedWork: { type: 'uri', value: uri(w) },
          direction: lit(direction),
          relatedDateMax: lit(works[w]?.date ?? ''),
          ...(works[w]?.celex ? { relatedCelexSample: lit(works[w].celex) } : {}),
          ...(named
            ? {
                recordedAgainst: lit(
                  sources
                    .filter(
                      (s) =>
                        edges.some(([a, b]) => a === w && b === s) ||
                        references(arm, w, s).length > 0,
                    )
                    .map(uri)
                    .join(' '),
                ),
              }
            : {}),
        }));
    });

  const citationRows = (query: string) =>
    query.split(/ UNION (?=\{\n)/).flatMap((arm) => {
      const direction = /BIND\("(\w+)" AS \?direction\)/.exec(arm)?.[1] ?? '';
      const keyed = iris(/VALUES \?relatedWork \{ ([^}]*) \}/.exec(arm)?.[1] ?? '');
      const versions = /VALUES \?versionWork \{ ([^}]*) \}/.exec(arm)?.[1];
      const constant = /annotated(?:Source|Target)> <([^>]+)>/.exec(arm)?.[1] ?? '';
      const sources = versions ? iris(versions) : [id(constant)];
      const copies = arm.includes('?citingCopy');
      const sole = arm.includes('FILTER NOT EXISTS { ?citation');
      return keyed.flatMap((related) =>
        ends(direction, related, sources).flatMap(([citing, cited]) => {
          const read = readFor(citing, copies);
          const ordinary = annotations.flatMap((a, node) =>
            read.includes(a.of) && a.cited.includes(cited) && (!sole || a.cited.length === 1)
              ? (a.to ?? [undefined]).flatMap((to) =>
                  (a.from ?? [undefined]).map((from) => ({
                    relatedWork: { type: 'uri', value: uri(related) },
                    direction: lit(direction),
                    citation: { type: 'uri', value: `urn:node:${node}` },
                    ...(to === undefined ? {} : { cited: lit(to) }),
                    ...(from === undefined ? {} : { citing: lit(from) }),
                  })),
                )
              : [],
          );
          return [
            ...ordinary,
            ...references(arm, citing, cited).map((fragment) => ({
              relatedWork: { type: 'uri', value: uri(related) },
              direction: lit(direction),
              nationalFragment: lit(fragment),
            })),
          ];
        }),
      );
    });

  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const query = String(init.body);
      queries.push(query);
      stats.maxInFlight = Math.max(stats.maxInFlight, ++stats.inFlight);
      await new Promise((resolve) => setTimeout(resolve, 0));
      stats.inFlight--;
      const failed = fail(query);
      init.signal?.throwIfAborted();
      if (failed) return new Response('Virtuoso 37000 Error SP030: rejected', { status: 400 });
      if (query.includes('SELECT ?ref WHERE')) {
        const source = id(
          /<([^>]+)> cdm:case-law_national_act_reference_european/.exec(query)?.[1] ?? '',
        );
        const bindings = (graph.national ?? [])
          .filter(([from]) => from === source)
          .map(([, ref]) => ({ ref: lit(ref) }));
        return new Response(JSON.stringify({ head: { vars: [] }, results: { bindings } }));
      }
      if (query.includes('VALUES ?nationalWork')) {
        const bindings = Object.keys(works)
          .filter((k) => query.includes(`<${uri(k)}>`))
          .map((k) => ({
            nationalWork: lit(uri(k)),
            ...(k === 'court'
              ? {
                  nationalTitle: lit('BGH; 2025-03-27; I ZR 186/17'),
                  nationalCountry: lit(
                    'http://publications.europa.eu/resource/authority/country/DEU',
                  ),
                  nationalEcli: lit('ECLI:DE:BGH:2025:270325UIZR186.17.0'),
                }
              : {}),
          }));
        return new Response(JSON.stringify({ head: { vars: [] }, results: { bindings } }));
      }
      const bindings = isResolutionQuery(query)
        ? requestedCelex(query).flatMap((celex) =>
            Object.keys(works)
              .filter((w) => works[w]?.celex === celex && !works[w]?.copy)
              .map((w) => ({ celexNumber: lit(celex), work: { type: 'uri', value: uri(w) } })),
          )
        : isCitationsQuery(query)
          ? citationRows(query)
          : query.includes('?relatedDateMax')
            ? pageRows(query)
            : [];
      return new Response(JSON.stringify({ head: { vars: [] }, results: { bindings } }));
    }),
  );
  return { queries, stats };
}

const isCitationsQuery = (query: string) => query.includes('?citation ?cited ?citing WHERE');

/** The GDPR's citations as CELLAR records them (2026-12-21), beside near misses of Article 82. */
const GDPR: Graph = {
  works: {
    gdpr: { celex: '32016R0679', date: '2016-04-27' },
    directive: { celex: '31995L0046', date: '1995-10-24' },
    c526: { celex: '62024CJ0526', date: '2026-03-19' },
    c590: { celex: '62022CJ0590', date: '2024-06-20' },
    // Both rulings' annotations sit on the copy alone.
    c667: { celex: '62021CJ0667', date: '2023-12-21' },
    'c667-copy': { celex: '62021CJ0667', copy: true, date: '2023-12-21' },
    c340: { celex: '62021CJ0340', date: '2023-12-14' },
    'c340-copy': { celex: '62021CJ0340', copy: true, date: '2023-12-14' },
    national: { celex: '82019DE0101(01)', date: '2019-01-01' },
    regulation: { celex: '32018L1972', date: '2018-12-11' },
    nearby: { celex: '62020CJ0001', date: '2022-01-01' },
    summary: { date: '2013-09-26' },
  },
  edges: [
    ['gdpr', 'directive'],
    ['c526', 'gdpr'],
    ['c590', 'gdpr'],
    ['c667', 'gdpr'],
    ['c667-copy', 'gdpr'],
    ['c340', 'gdpr'],
    ['c340-copy', 'gdpr'],
    ['national', 'gdpr'],
    ['regulation', 'gdpr'],
    ['nearby', 'gdpr'],
    ['summary', 'gdpr'],
    ['summary', 'directive'],
  ],
  annotations: [
    { of: 'c526', cited: ['gdpr'], to: ['A82P1'], from: ['N 2'] },
    { of: 'c590', cited: ['gdpr'], to: ['C146SNT6'], from: ['N 3 24'] },
    { of: 'c590', cited: ['gdpr'], to: ['A82'], from: ['N 14 - 16 18 38 - 40 43'] },
    { of: 'c590', cited: ['gdpr'], from: ['N 30'] },
    { of: 'c590', cited: ['gdpr'], to: ['A04PT1'], from: ['N 9'] },
    { of: 'c590', cited: ['gdpr'], to: ['A82P1'], from: ['N 1'] },
    // The same citation twice, once with CELLAR's stray trailing space.
    { of: 'c590', cited: ['gdpr'], to: ['A82P1 '], from: ['N 1'] },
    { of: 'c667-copy', cited: ['gdpr'], to: ['A82P1'], from: ['N 1 24'] },
    { of: 'c340-copy', cited: ['gdpr'], to: ['A82P2'], from: ['N 1 9 37'] },
    { of: 'national', cited: ['gdpr'], to: ['A 82'] },
    ...['A820', 'A82BIS', 'C82', 'N82', 'N1A82', 'A08'].map((to) => ({
      of: 'nearby',
      cited: ['gdpr'],
      to: [to],
      from: ['N 5'],
    })),
    // One node merging citations of two works: which one each fragment names is unrecorded.
    { of: 'summary', cited: ['gdpr', 'directive'], to: ['A82', 'A06'], from: ['N 1', 'N 2'] },
  ],
};

interface Page {
  article?: string;
  empty_relation_types: string[];
  has_more: boolean;
  next_offset?: number;
  notice?: string;
  relations: {
    citations?: { cited?: string; citing_paragraphs?: string }[];
    direction: string;
    recorded_against?: string[];
    related_celex_number?: string;
    relation_type: string;
  }[];
}
const call = async (args: Record<string, unknown>) => {
  const result = await runToolContract(eurlex_get_relations, {
    celex_number: '32016R0679',
    relation_types: ['cites'],
    ...args,
  });
  const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
  return { result, page: result.structuredContent as unknown as Page, text };
};
const celexOf = (page: Page, direction = 'incoming') =>
  page.relations.filter((r) => r.direction === direction).map((r) => r.related_celex_number);
const CITERS_OF_82 = [
  '62024CJ0526',
  '62022CJ0590',
  '62021CJ0667',
  '62021CJ0340',
  '82019DE0101(01)',
];
const NARROWED =
  'Incoming cites rows list only the works with a recorded cited provision in Article 82; works CELLAR records none for are left out.';

describe('eurlex_get_relations include_citation_paragraphs (#257)', () => {
  it('adds each distinct citation to cites rows on both surfaces, reading a copy’s annotations for its work', async () => {
    const { queries } = cellar(GDPR);
    const { page, text } = await call({ include_citation_paragraphs: true });

    const row = (celex: string) => page.relations.find((r) => r.related_celex_number === celex);
    // Sorted by provision, numbers by value; an entry CELLAR half-records keeps its half.
    expect(row('62022CJ0590')?.citations).toEqual([
      { cited: 'A04PT1', citing_paragraphs: 'N 9' },
      { cited: 'A82', citing_paragraphs: 'N 14 - 16 18 38 - 40 43' },
      { cited: 'A82P1', citing_paragraphs: 'N 1' },
      { cited: 'C146SNT6', citing_paragraphs: 'N 3 24' },
      { citing_paragraphs: 'N 30' },
    ]);
    expect(row('62021CJ0340')?.citations).toEqual([
      { cited: 'A82P2', citing_paragraphs: 'N 1 9 37' },
    ]);
    expect(row('82019DE0101(01)')?.citations).toEqual([{ cited: 'A 82' }]);
    for (const celex of ['32018L1972', '31995L0046']) {
      expect(row(celex), celex).toBeDefined();
      expect(row(celex)).not.toHaveProperty('citations');
    }
    // The merged node ties no fragment to this act, so none is guessed.
    expect(page.relations.find((r) => !r.related_celex_number)).not.toHaveProperty('citations');
    expect(page.notice).toBeUndefined();
    expect(queries.filter(isCitationsQuery)).toHaveLength(1);
    expect(readCommonMark(text)).toContain(
      'citations: A04PT1 cited at N 9; A82 cited at N 14 - 16 18 38 - 40 43; A82P1 cited at N 1; C146SNT6 cited at N 3 24; cited at N 30',
    );
  });

  it('reads an outgoing row’s citations from the source work’s copy, relative to the cited work', async () => {
    cellar(GDPR);
    const { page } = await call({ celex_number: '62021CJ0340', include_citation_paragraphs: true });
    expect(page.relations).toEqual([
      expect.objectContaining({
        direction: 'outgoing',
        related_celex_number: '32016R0679',
        citations: [{ cited: 'A82P2', citing_paragraphs: 'N 1 9 37' }],
      }),
    ]);
  });

  it('leaves fragments several on both sides of one annotation unpaired', async () => {
    cellar({
      ...GDPR,
      annotations: [
        { of: 'c526', cited: ['gdpr'], to: ['A82', 'A06'], from: ['N 1', 'N 2'] },
        { of: 'c590', cited: ['gdpr'], to: ['A82', 'A06'], from: ['N 7'] },
      ],
    });
    const { page } = await call({ include_citation_paragraphs: true });
    const row = (celex: string) => page.relations.find((r) => r.related_celex_number === celex);
    expect(row('62024CJ0526')?.citations).toEqual([
      { cited: 'A06' },
      { cited: 'A82' },
      { citing_paragraphs: 'N 1' },
      { citing_paragraphs: 'N 2' },
    ]);
    expect(row('62022CJ0590')?.citations).toEqual([
      { cited: 'A06', citing_paragraphs: 'N 7' },
      { cited: 'A82', citing_paragraphs: 'N 7' },
    ]);
  });

  it('changes neither the page query nor the rows when off, and sends no follow-up', async () => {
    const off = cellar(GDPR);
    const plain = await call({});
    const on = cellar(GDPR);
    const withCitations = await call({ include_citation_paragraphs: true });
    expect(off.queries.filter(isCitationsQuery)).toEqual([]);
    expect(on.queries.filter((q) => !isCitationsQuery(q))).toEqual(off.queries);
    expect(withCitations.page.relations.map(({ citations: _citations, ...rest }) => rest)).toEqual(
      plain.page.relations,
    );
  });

  it('keeps the rows and says so when CELLAR fails the follow-up, and ends on cancellation', async () => {
    cellar(GDPR, isCitationsQuery);
    const { page, text } = await call({ include_citation_paragraphs: true });
    expect(page.relations).toHaveLength(9);
    expect(page.relations.some((r) => 'citations' in r)).toBe(false);
    expect(page.notice).toBe(
      'CELLAR did not return the citations of cites rows; those rows are listed without them. Call again to retry.',
    );
    expect(text).toContain(`> ${page.notice}`);

    const controller = new AbortController();
    cellar(GDPR, (query) => {
      if (isCitationsQuery(query)) controller.abort();
      return false;
    });
    await expect(
      eurlex_get_relations.handler(
        eurlex_get_relations.input.parse({
          celex_number: '32016R0679',
          relation_types: ['cites'],
          include_citation_paragraphs: true,
        }),
        createMockContext({ errors: eurlex_get_relations.errors, signal: controller.signal }),
      ),
    ).rejects.toThrow();
  });

  it('says on a first page that it adds nothing without cites', async () => {
    cellar(GDPR);
    const { page } = await call({
      relation_types: ['amended_by'],
      include_citation_paragraphs: true,
    });
    expect(page.notice).toContain(
      'include_citation_paragraphs adds citations to cites rows, which relation_types does not include.',
    );
  });

  it('reads every citation of a 100-row page in requests within CELLAR’s 8,192-byte limit, sent together', async () => {
    const key = (n: number) => `${String(n).padStart(8, '0')}-11bd-11e6-ba9a-01aa75ed71a1`;
    const graph: Graph = { works: { gdpr: GDPR.works.gdpr as Work }, edges: [], annotations: [] };
    for (let n = 0; n < 200; n++) {
      const outgoing = n >= 100;
      graph.works[key(n)] = { celex: `62020CJ${String(n).padStart(4, '0')}`, date: '2020-01-01' };
      graph.edges.push(outgoing ? ['gdpr', key(n)] : [key(n), 'gdpr']);
      const [of, cited] = outgoing ? ['gdpr', key(n)] : [key(n), 'gdpr'];
      for (let i = 1; i <= 17; i++) {
        graph.annotations.push({ of, cited: [cited], to: [`A${i}`], from: [`N ${n + i}`] });
      }
    }
    const { queries, stats } = cellar(graph);
    const { page } = await call({ include_citation_paragraphs: true, limit: 100 });
    expect(page.relations).toHaveLength(200);
    expect(page.relations.every((r) => r.citations?.length === 17)).toBe(true);
    const followUps = queries.filter(isCitationsQuery);
    expect(followUps.length).toBeGreaterThan(1);
    expect(Math.max(...queries.map((q) => Buffer.byteLength(q, 'utf8')))).toBeLessThanOrEqual(8192);
    // The case-law facts follow-ups go out beside them.
    expect(stats.maxInFlight).toBeGreaterThanOrEqual(followUps.length);
  });
});

describe('national references (#334)', () => {
  const graph: Graph = {
    works: {
      act: { celex: '32012R1215', date: '2012-12-12' },
      court: { celex: '82025DE0327(51)', date: '2025-03-27' },
      newer: { celex: '82026SI0204(51)', date: '2026-02-04' },
      prior: { celex: '82016AT0331(01)', date: '2016-03-31' },
      bare: { celex: '82024SI1120(51)', date: '2024-11-20' },
      ruling: { celex: '62022CJ0757', date: '2024-07-11' },
      agreement: { celex: '21994A0103(01)', date: '1994-01-03' },
    },
    edges: [
      ['prior', 'act'],
      ['newer', 'act'],
    ],
    basedOn: [
      ['newer', 'act'],
      ['bare', 'act'],
    ],
    national: [
      ['court', '32012R1215-A07PT2'],
      ['court', '32012R1215-A63P1PTA)'],
      ['court', '62022CJ0757'],
      ['court', '21994A0103(01)-A04(1)'],
      ['court', ''],
      ['court', 'ECJ C-185/07 Allianz'],
      ['court', '32012R12150-A07'],
      ['newer', '32012R1215-A73'],
      ['newer', '32012R1215-A39'],
    ],
    annotations: [{ of: 'newer', cited: ['act'], to: ['A39'] }],
  };
  const args = {
    celex_number: '32012R1215',
    related_sectors: ['8'],
    include_citation_paragraphs: true,
  };
  it('retains the ordinary annotation and empty page for an excluded sector', async () => {
    cellar(graph);
    const { page } = await call({ ...args, related_sectors: ['6'] });
    expect(page.relations).toEqual([]);
    expect((await call({ ...args, article: '39' })).page.relations[0]?.citations).toContainEqual({
      cited: 'A39',
    });
  });
  it('pages the union once per work and merges the recorded places', async () => {
    const { queries } = cellar(graph);
    const { page, text } = await call({ ...args, limit: 2 });
    expect(celexOf(page)).toEqual(['82026SI0204(51)', '82025DE0327(51)']);
    expect(page.relations[0]?.citations).toEqual([{ cited: 'A39' }, { cited: 'A73' }]);
    expect(page.next_offset).toBe(2);
    expect(readCommonMark(text)).toContain('A63P1PTA');
    expect(page.relations[1]).toMatchObject({
      countries: ['DEU'],
      related_title: 'BGH; 2025-03-27; I ZR 186/17',
      ecli: 'ECLI:DE:BGH:2025:270325UIZR186.17.0',
    });
    for (const value of [
      'DEU',
      'BGH; 2025-03-27; I ZR 186/17',
      'ECLI:DE:BGH:2025:270325UIZR186.17.0',
    ])
      expect(readCommonMark(text)).toContain(value);
    const second = await call({ ...args, limit: 2, offset: 2 });
    expect(celexOf(second.page)).toEqual(['82024SI1120(51)', '82016AT0331(01)']);
    expect(second.page.has_more).toBe(false);
    const narrowed = await call({ ...args, article: '7' });
    expect(celexOf(narrowed.page)).toEqual(['82025DE0327(51)']);
    expect(narrowed.page.relations[0]?.citations).toEqual([
      { cited: 'A07PT2' },
      { cited: 'A63P1PTA' },
    ]);
    expect(
      queries.some(
        (q) =>
          q.includes('cdm:case-law_national_act_reference_european') &&
          q.includes('?articleCitation'),
      ),
    ).toBe(true);
  });
  it.each(['A15-A22', 'A15-22', 'A15 -A22'])(
    'matches the explicit endpoints of %s',
    async (fragment) => {
      cellar({
        ...graph,
        national: [
          ['court', `32012R1215-${fragment}`],
          ['newer', '32012R1215-A15P1-22'],
        ],
      });
      expect(celexOf((await call({ ...args, article: '15' })).page)).toEqual([
        '82026SI0204(51)',
        '82025DE0327(51)',
      ]);
      expect(celexOf((await call({ ...args, article: '22' })).page)).toEqual(['82025DE0327(51)']);
      expect(celexOf((await call({ ...args, article: '21' })).page)).toEqual([]);
    },
  );
  it('joins treaty versions before paging and preserves each version’s evidence', async () => {
    const works = {
      ...graph.works,
      older: { celex: '12012E267', date: '2012-01-01' },
      latest: { celex: '12016E267', date: '2016-01-01' },
    };
    cellar({
      ...graph,
      works,
      national: [
        ['court', '12012E267-PTB)'],
        ['court', '12016E267-P2'],
      ],
    });
    const { page } = await call({ ...args, celex_number: '12016E267' });
    expect(celexOf(page)).toEqual(['82025DE0327(51)']);
    expect(page.relations[0]).toMatchObject({
      recorded_against: ['12012E267', '12016E267'],
      citations: [{ cited: 'P2' }, { cited: 'PTB' }],
    });
  });
  it('resolves complete identifiers and leaves bare CELEX references without places', async () => {
    cellar(graph);
    const { page } = await call({
      celex_number: '82025DE0327(51)',
      include_citation_paragraphs: true,
    });
    expect(celexOf(page, 'outgoing')).toEqual(['62022CJ0757', '32012R1215', '21994A0103(01)']);
    expect(page.relations[0]).not.toHaveProperty('citations');
    expect(page.relations[2]?.citations).toEqual([{ cited: 'A04(1)' }]);
  });
});

describe('eurlex_get_relations article on cites (#257)', () => {
  const narrowed = { include_citation_paragraphs: true, article: '82' };

  it('keeps the works citing the article, copies’ annotations included, and every outgoing row', async () => {
    cellar(GDPR);
    const { page, text } = await call({ ...narrowed, article: 'Art. 082' });
    expect(celexOf(page)).toEqual(CITERS_OF_82);
    expect(celexOf(page, 'outgoing')).toEqual(['31995L0046']);
    expect(page.article).toBe('82');
    expect(page.notice).toBe(NARROWED);
    expect(text).toContain(`> ${NARROWED}`);
  });

  it('walks the narrowed rows without a skip or repeat and discloses an empty offset (#315)', async () => {
    cellar(GDPR);
    const seen: (string | undefined)[] = [];
    const offsets: (number | undefined)[] = [];
    for (let offset: number | undefined = 0; offset !== undefined; ) {
      const { page }: { page: Page } = await call({ ...narrowed, limit: 2, offset });
      seen.push(...celexOf(page));
      offsets.push(page.next_offset);
      expect(page.has_more).toBe(page.next_offset !== undefined);
      offset = page.next_offset;
    }
    expect(seen).toEqual(CITERS_OF_82);
    expect(offsets).toEqual([2, 4, undefined]);
    const { page: past } = await call({ ...narrowed, limit: 2, offset: 6 });
    expect(past).toMatchObject({ relations: [], has_more: false });
    expect(past.notice).toBe(
      'No rows at offset 6. The results may end before this page or nothing may match. Retry with offset 0.',
    );
  });

  it('names the article when no citing work matches, for each type it narrows, though outgoing rows remain', async () => {
    cellar(GDPR);
    const { page } = await call({
      ...narrowed,
      article: '999',
      relation_types: ['cites', 'interpreted_by'],
    });
    expect(celexOf(page, 'outgoing')).toEqual(['31995L0046']);
    expect(page.empty_relation_types).toEqual(['interpreted_by']);
    expect(page.notice).toBe(
      'No interpreted_by rulings with a recorded provision in Article 999 were found for 32016R0679; rulings CELLAR records no provision for are left out. Name another article, or drop article to list every interpreting ruling. No incoming cites rows with a recorded cited provision in Article 999 were found for 32016R0679; works CELLAR records none for are left out. Name another article, or drop article to list every citing work.',
    );
  });

  it('is rejected on cites without the input, naming it, and sends no query', async () => {
    const { queries } = cellar(GDPR);
    const { result, text } = await call({ article: '82' });
    expect(result.isError).toBe(true);
    expect((result.structuredContent as { error?: unknown }).error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining(
        'It narrows cites, on its incoming rows, only with include_citation_paragraphs true.',
      ),
      data: {
        reason: 'article_not_applicable',
        recovery: { hint: expect.stringContaining('cites with include_citation_paragraphs true') },
      },
    });
    expect(text).toContain('include_citation_paragraphs');
    expect(queries).toEqual([]);
  });

  it('narrows the citing works of any sector, laying interpreted_by’s absence on the sector', async () => {
    cellar(GDPR);
    const { page } = await call({
      ...narrowed,
      relation_types: ['cites', 'interpreted_by'],
      related_sectors: ['8'],
    });
    expect(celexOf(page)).toEqual(['82019DE0101(01)']);
    expect(page.notice).toBe(
      `${NARROWED} No related works in sector 8 were found for 32016R0679 in interpreted_by; related works with no CELEX are left out. Name other sectors in related_sectors, or drop it to list every related work.`,
    );
    const rejected = await call({
      article: '82',
      related_sectors: ['8'],
      relation_types: ['cites', 'interpreted_by'],
    });
    expect(rejected.result.isError).toBe(true);
  });

  it('fails rather than serve an unnarrowed page when CELLAR refuses the narrowed query', async () => {
    cellar(GDPR, (query) => query.includes('?articleCitation'));
    const { result } = await call(narrowed);
    expect((result.structuredContent as { error?: unknown }).error).toMatchObject({
      data: { reason: 'sparql_error' },
    });
  });

  it('follows the treaty article route, keeping outgoing rows on every branch', async () => {
    const works: Graph['works'] = {
      protocol: { celex: '12016M/PRO/01', date: '2016-06-07' },
      ruling: { celex: '62020CJ0002', date: '2021-01-01' },
      other: { celex: '62020CJ0003', date: '2020-01-01' },
    };
    for (const year of ['2008', '2010', '2012', '2016']) {
      for (const part of ['/TXT', '102']) {
        works[`${year}${part}`] = { celex: `1${year}E${part}`, date: `${year}-01-01` };
      }
    }
    const graph: Graph = {
      works,
      edges: [
        ['2016/TXT', 'protocol'],
        ['2016102', 'protocol'],
        ['ruling', '2008102'],
        ['other', '2012102'],
        ['other', '2016/TXT'],
      ],
      annotations: [{ of: 'ruling', cited: ['2008102'], to: ['P1'], from: ['N 4'] }],
    };
    const { queries } = cellar(graph);
    const page = async (celex: string, article: string) =>
      (await call({ celex_number: celex, article, include_citation_paragraphs: true })).page;

    // A text reads the article's versions, unfiltered; so does the article itself.
    for (const celex of ['12016E/TXT', '12016E102']) {
      const read = await page(celex, '102');
      expect(celexOf(read), celex).toEqual(['62020CJ0002', '62020CJ0003']);
      expect(celexOf(read, 'outgoing'), celex).toEqual(['12016M/PRO/01']);
      const [first] = read.relations.filter((r) => r.direction === 'incoming');
      expect(first).toMatchObject({
        citations: [{ cited: 'P1', citing_paragraphs: 'N 4' }],
        recorded_against: ['12008E102'],
      });
    }
    expect(queries.some((q) => q.includes('?articleCitation'))).toBe(false);

    const elsewhere = await page('12016E102', '101');
    expect(elsewhere.relations.map((r) => r.direction)).toEqual(['outgoing']);
    expect(elsewhere.notice).toBe(
      '12016E102 already names Article 102, so article 101 lists no incoming cites row: article narrows a whole-text CELEX to one of its articles. Drop article to list the works citing Article 102, or pass celex_number 12016E/TXT with article 101.',
    );
  });
});
