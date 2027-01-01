/**
 * @fileoverview EuroVoc label resolution, paging, hierarchy and language-cache behavior.
 * @module tests/tools/eurlex-browse-subjects.tool.test
 */
import { z } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eurlex_browse_subjects } from '@/mcp-server/tools/definitions/eurlex-browse-subjects.tool.js';
import type { SparqlBinding } from '@/services/cellar-sparql/types.js';
import { readCommonMark } from '../helpers/commonmark.js';

const mockQuery = vi.fn();
let service: {
  query: typeof mockQuery;
  timeoutMs: number;
  maxResults: number;
};
vi.mock('@/services/cellar-sparql/cellar-sparql-service.js', async (original) => ({
  ...(await original<typeof import('@/services/cellar-sparql/cellar-sparql-service.js')>()),
  getCellarSparqlService: () => service,
}));

const EV = 'http://eurovoc.europa.eu/';
const literal = (value: string) => ({ type: 'literal', value });
const iri = (value: string) => ({ type: 'uri', value });
function row(id: string, text: string) {
  return { concept: iri(`${EV}${id}`), terms: literal(`p${encodeURIComponent(text)}`) };
}

const labels = [
  row('888', 'Spain'),
  { concept: iri(`${EV}3030`), terms: literal('aAI partificial%20intelligence n3030') },
  row('123', 'repair'),
  row('124', 'Zebra air'),
  row('125', 'air'),
  { concept: iri(`${EV}126`), terms: literal('ptrain aairship arail aair%20mail') },
  row('2524', 'pollution'),
  row('100145', '12 LAW'),
  { concept: iri(`${EV}53220`), terms: literal('pcode%20test n05322') },
];

const isPositionsQuery = (q: string) => q.includes('?narrower skos:broader ?concept');
const downloads = () => mockQuery.mock.calls.filter(([q]) => !isPositionsQuery(q));
function answer(rows: SparqlBinding[], positions: SparqlBinding[] = []) {
  mockQuery.mockImplementation(async (q: string) => (isPositionsQuery(q) ? positions : rows));
}
function sentQuery(): string {
  return mockQuery.mock.calls[0]?.[0];
}
function callTool(args: Record<string, unknown>) {
  return runToolContract(
    eurlex_browse_subjects,
    args as z.input<typeof eurlex_browse_subjects.input>,
  );
}
/** Every text block of a tool result's content[], joined. */
function contentText(result: { content: unknown[] }): string {
  return result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
}
beforeEach(() => {
  mockQuery.mockReset();
  service = { query: mockQuery, timeoutMs: 55000, maxResults: 100 };
  answer(labels);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('EuroVoc matching and paging', () => {
  it('orders by best tier then preferred label and URI, independent of input order', async () => {
    const first = await callTool({ keyword: 'AI', limit: 3 });
    expect(first.structuredContent).toMatchObject({
      offset: 0,
      total: 3,
      has_more: true,
      next_offset: 3,
      truncated: true,
      shown: 3,
      cap: 3,
      concepts: [
        {
          concept_uri: `${EV}3030`,
          pref_label: 'artificial intelligence',
          concept_code: '3030',
          matched_label: 'AI',
        },
        { pref_label: 'Zebra air' },
        { pref_label: 'air' },
      ],
    });
    expect(contentText(first)).toContain('**Matched via:** AI');
    expect(first.structuredContent).not.toHaveProperty('concepts.1.matched_label');
    expect(contentText(first).match(/Matched via:/g)).toHaveLength(1);
    expect(contentText(first)).toContain('offset=3');
    const last = await callTool({ keyword: 'ai', offset: 3, limit: 3 });
    expect(last.structuredContent).toMatchObject({
      total: 3,
      has_more: false,
      concepts: [
        { pref_label: 'train', matched_label: 'air mail' },
        { pref_label: 'Spain' },
        { pref_label: 'repair' },
      ],
    });
    expect(last.structuredContent).not.toHaveProperty('next_offset');
    expect(last.structuredContent).not.toHaveProperty('truncated');
    expect(downloads()).toHaveLength(1);
  });
  it('pages distinct concepts, not duplicate bindings, with a stable URI tie-break', async () => {
    answer([
      row('3', 'law'),
      { concept: iri(`${EV}1`), terms: literal('plaw alaw') },
      row('2', 'law'),
    ]);
    const r = await callTool({ keyword: 'law', limit: 1, offset: 1 });
    expect(r.structuredContent).toMatchObject({
      total: 1,
      concepts: [{ concept_uri: `${EV}2` }],
      next_offset: 2,
    });
    expect(mockQuery.mock.calls[1]?.[0]).toContain(`VALUES ?concept { <${EV}2> }`);
  });
  it('keeps domain headings and recorded notations', async () => {
    expect((await callTool({ keyword: 'law' })).structuredContent).toMatchObject({
      concepts: [{ concept_uri: `${EV}100145` }],
    });
    expect((await callTool({ keyword: 'code' })).structuredContent).toMatchObject({
      concepts: [{ concept_code: '05322' }],
    });
    expect(sentQuery()).toContain(`${EV}domains`);
    expect(sentQuery()).toContain(`${EV}100141`);
    expect(sentQuery()).not.toContain('LIMIT');
  });
  it('never interpolates a keyword, including a quote or trailing backslash', async () => {
    for (const keyword of ['ZZ"\\', 'private\\', 'not-matched'.repeat(900)]) {
      const r = await callTool({ keyword });
      expect(r.structuredContent).toMatchObject({ total: 0, has_more: false });
      expect(sentQuery()).not.toContain(keyword.toLowerCase());
    }
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });
  it.each(['en', 'EN'])(
    'quotes the trimmed keyword without an English retry for %s',
    async (language) => {
      const miss = await callTool({ keyword: ' privacy ', language });
      const notice =
        'No EuroVoc concepts matched "privacy" in language "en". Try a broader or simpler term.';
      expect(miss.structuredContent).toMatchObject({ concepts: [], total: 0, notice });
      expect(contentText(miss)).toContain(`> ${notice}`);
      expect(contentText(miss)).not.toContain('retry with language');
    },
  );
  it('reports a bounded miss and keeps pages beyond the former window accessible', async () => {
    const keyword = `zz${'q'.repeat(4998)}`;
    const miss = await callTool({ keyword });
    expect(contentText(miss)).toContain(`${keyword.slice(0, 100)}…`);
    expect(contentText(miss)).not.toContain(keyword.slice(0, 101));
    const late = await callTool({ keyword: 'ai', offset: 10000 });
    expect(late.structuredContent).toMatchObject({
      total: 0,
      has_more: false,
      notice: expect.stringContaining('offset 10000'),
    });
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });
  it.each([2, 50])('clamps at the applied maximum of %i on both surfaces', async (maximum) => {
    service.maxResults = maximum;
    answer(Array.from({ length: 53 }, (_, i) => row(String(i), `word ${i}`)));
    const r = await callTool({ keyword: 'word', limit: 80 });
    expect(r.structuredContent).toMatchObject({
      limit_clamp: { requested: 80, applied: maximum },
      total: maximum,
      has_more: true,
      next_offset: maximum,
    });
    expect(contentText(r)).toContain(`80 → ${maximum}`);
  });
  it('advertises language in tools/list exactly as before (#195)', () => {
    const schema = z.toJSONSchema(eurlex_browse_subjects.input, { io: 'input' }) as {
      properties: Record<string, unknown>;
    };
    expect(schema.properties.language).toStrictEqual({
      default: 'en',
      description:
        'Language code for concept labels (e.g. "en", "fr", "de"). Case-insensitive — "EN" and "en" behave identically. Defaults to English.',
      type: 'string',
      pattern: '^[A-Za-z]{2,3}$',
    });
  });
  it('serves 50 results without a clamp at the per-call maximum', async () => {
    answer(Array.from({ length: 51 }, (_, i) => row(String(i), `law ${i}`)));
    const page = await callTool({ keyword: 'law', limit: 50 });
    expect(page.structuredContent).toMatchObject({ total: 50, cap: 50, next_offset: 50 });
    expect(page.structuredContent).not.toHaveProperty('limit_clamp');
    expect(contentText(page)).not.toContain('Limit clamped');
  });
  it('accepts the request ceiling and rejects pagination values outside the public boundary', () => {
    expect(eurlex_browse_subjects.input.parse({ keyword: 'data', limit: 10_000 }).limit).toBe(
      10_000,
    );
    expect(() => eurlex_browse_subjects.input.parse({ keyword: 'data', limit: 0 })).toThrow();
    expect(() => eurlex_browse_subjects.input.parse({ keyword: 'data', limit: 10_001 })).toThrow();
    expect(() => eurlex_browse_subjects.input.parse({ keyword: 'data', offset: -1 })).toThrow();
  });
  it('distinguishes an empty later page from a known miss on both surfaces (#315)', async () => {
    const result = await runToolContract(eurlex_browse_subjects, {
      keyword: 'data',
      offset: 200,
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      concepts: [],
      total: 0,
      offset: 200,
      has_more: false,
      notice:
        'No rows at offset 200. The results may end before this page or nothing may match. Retry with offset 0.',
    });
    expect(contentText(result)).toContain(
      'No rows at offset 200. The results may end before this page or nothing may match. Retry with offset 0.',
    );
  });
  it('routes case law by subject to eurlex_get_cases, since CELLAR tags no CJEU ruling with EuroVoc (#176)', () => {
    expect(eurlex_browse_subjects.description).toContain('only EFTA Court judgments carry one');
    expect(eurlex_browse_subjects.description).toContain('eurlex_get_cases subject');
  });
  describe('Markdown round-trip of content[]', () => {
    type Concept = {
      concept_uri: string;
      pref_label: string;
      concept_code?: string;
      broader_label?: string;
      matched_label?: string;
    };

    /** The content[] text format() renders for a one-concept page. */
    const formatConcept = (concept: Concept) =>
      (
        eurlex_browse_subjects.format!({
          concepts: [concept],
          total: 1,
          offset: 0,
          has_more: false,
        })[0] as { text: string }
      ).text;

    /** The CommonMark read of that page when every value reads back as written. */
    const readBack = (concept: Concept) =>
      [
        '⟨heading_open⟩',
        'EuroVoc Concepts (1 found, offset 0)',
        '⟨heading_close⟩',
        '⟨strong⟩Has more:⟨/strong⟩ false',
        '⟨heading_open⟩',
        concept.pref_label,
        '⟨heading_close⟩',
        [
          `⟨strong⟩URI:⟨/strong⟩ ${concept.concept_uri}`,
          ...(concept.concept_code ? [`⟨strong⟩Code:⟨/strong⟩ ${concept.concept_code}`] : []),
          ...(concept.broader_label ? [`⟨strong⟩Broader:⟨/strong⟩ ${concept.broader_label}`] : []),
          ...(concept.matched_label
            ? [`⟨strong⟩Matched via:⟨/strong⟩ ${concept.matched_label}`]
            : []),
        ].join('\n'),
      ].join('\n\n');

    it('reads hostile EuroVoc labels back exactly in the heading and every field line', () => {
      const concept = {
        concept_uri: 'http://eurovoc.europa.eu/c_1*<b>',
        pref_label: '*privacy* & <b>data</b> [EU](x) | `c` ~s~ #',
        concept_code: '_2830_',
        broader_label: '# information\n- technology',
        matched_label: '1. product \\ liability',
      };
      expect(readCommonMark(formatConcept(concept))).toBe(readBack(concept));
    });

    it('keeps a multi-line label inside its heading and a plain URI byte for byte', () => {
      const concept = {
        concept_uri: 'http://eurovoc.europa.eu/2830',
        pref_label: 'data\n- protection',
      };
      const text = formatConcept(concept);
      expect(readCommonMark(text)).toBe(readBack(concept));
      expect(text).toContain('**URI:** http://eurovoc.europa.eu/2830');
    });

    it('reads 2,000 random concepts over a hostile alphabet back exactly', () => {
      /** mulberry32: a seeded generator, so a failure replays from its seed. */
      let seed = 0x5eed_0113;
      const random = () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
      };
      /** Single characters plus the multi-character openers that form syntax only together. */
      const pieces = [
        ...'aZ9é_*`\\[]()|<>!#&;~-+=.:@"\' \t\n^{}/?%',
        '&amp;',
        '<b>',
        '](',
        '```',
        '- ',
        '1. ',
        '# ',
        ' #',
        '##',
        '***',
        '__',
        '<a@b.io>',
        '<http://x>',
        '---',
        '===',
        '    ',
        '> ',
      ];
      // A field line holds a non-empty value; a heading may hold an empty label.
      const text = (max: number, min = 1) =>
        Array.from(
          { length: min + Math.floor(random() * (max - min + 1)) },
          () => pieces[Math.floor(random() * pieces.length)],
        ).join('');

      let firstMismatch: Record<string, unknown> | undefined;
      for (let i = 0; i < 2_000 && !firstMismatch; i++) {
        const concept = {
          concept_uri: text(6),
          pref_label: text(10, 0),
          concept_code: text(5),
          broader_label: text(8),
          matched_label: text(8),
        };
        const markdown = formatConcept(concept);
        const expected = readBack(concept);
        const read = readCommonMark(markdown);
        if (read !== expected) firstMismatch = { i, concept, markdown, read, expected };
      }
      expect(firstMismatch).toBeUndefined();
    });

    it('reads the empty-page notice back as structuredContent carries it', async () => {
      const keyword = '*privacy* [x](y) <b>z</b>\n- item';

      const result = await runToolContract(eurlex_browse_subjects, { keyword });

      const notice = (result.structuredContent as { notice: string }).notice;
      expect(notice).toContain(`"${keyword}"`);
      expect(readCommonMark(contentText(result))).toBe(
        [
          '⟨heading_open⟩',
          'EuroVoc Concepts (0 found, offset 0)',
          '⟨heading_close⟩',
          '⟨strong⟩Has more:⟨/strong⟩ false',
          '⟨blockquote_open⟩',
          notice,
          '⟨blockquote_close⟩',
        ].join('\n\n'),
      );
    });
  });
});

describe('EuroVoc query aliases and language', () => {
  it.each([
    [' fra ', 'fr'],
    ['FRE', 'fr'],
    ['FR', 'fr'],
    ['Deu', 'de'],
    ['slo', 'slo'],
  ])('reads %s as %s', async (language, tag) => {
    answer([row('2828', 'vie privée')]);
    const r = await callTool({ keyword: 'vie', language });
    expect(sentQuery()).toContain(`LANG(?label) = "${tag}"`);
    expect(r.structuredContent).toMatchObject({ total: 1 });
    expect(contentText(r)).toContain('vie privée');
  });
  it('query and keyword give identical results, including trimming', async () => {
    const plain = await callTool({ keyword: 'ai' });
    expect(plain.structuredContent).toMatchObject({ total: 6 });
    const padded = await callTool({ query: ' ai ' });
    expect(padded.structuredContent).toStrictEqual(plain.structuredContent);
    expect(padded.content).toStrictEqual(plain.content);
    expect(downloads()).toHaveLength(1);
  });
  it('rejects query sent beside keyword with the alias hint, before any CELLAR request', async () => {
    const result = await callTool({ keyword: 'data protection', query: 'data protection' });

    expect(result.isError).toBe(true);
    expect((result.structuredContent as { error: { code: number } }).error.code).toBe(
      JsonRpcErrorCode.InvalidParams,
    );
    expect(contentText(result)).toContain(
      'query is an alias of keyword; send one of them, not both.',
    );
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it.each(
    ['keyword', 'query'].flatMap((key) => ['', ' ', '   ', '\t'].map((blank) => [key, blank])),
  )('refuses %s %j at parse, before any CELLAR request', async (key, blank) => {
    const message = 'keyword: keyword must be a search term, not empty or whitespace only.';

    const result = await callTool({ [key]: blank });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, message: expect.stringContaining(message) },
    });
    expect(contentText(result)).toContain(message);
    expect(mockQuery).not.toHaveBeenCalled();
  });
  const ZWSP = String.fromCodePoint(0x200b);
  const ZWJ = String.fromCodePoint(0x200d);
  const NEL = String.fromCodePoint(0x85);
  const SHY = String.fromCodePoint(0xad);

  /**
   * A keyword of characters trim() keeps but that show nothing (a zero-width space, a
   * joiner, NEL) names nothing either. The table of such forms is in the
   * lexical-safety gate; these cases prove the wiring under both keys.
   */
  it.each([
    ['keyword', 'a zero-width space', ZWSP],
    ['query', 'NEL and a joiner between spaces', ` ${NEL}${ZWJ} `],
  ])(
    'refuses %s of %s alone at parse, before any CELLAR request',
    async (key, _label, invisible) => {
      const message = 'keyword: keyword must be a search term, not empty or whitespace only.';

      const result = await callTool({ [key]: invisible });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, message: expect.stringContaining(message) },
      });
      expect(contentText(result)).toContain(message);
      expect(mockQuery).not.toHaveBeenCalled();
    },
  );
  it.each([`pri${SHY}vacy`, `data${ZWJ}protection`, `privacy${ZWSP}`])(
    'preserves embedded invisible characters in %s',
    async (keyword) => {
      answer([row('1', 'privacy'), row('2', 'dataprotection')]);
      const r = await callTool({ keyword });
      expect(r.structuredContent).toMatchObject({
        total: 0,
        notice: expect.stringContaining(keyword),
      });
    },
  );
  it('still rejects a whitespace-only language', async () => {
    const result = await runToolContract(eurlex_browse_subjects, {
      keyword: 'vie',
      language: '   ',
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        message: expect.stringContaining(
          'language: Invalid string: must match pattern /^[A-Za-z]{2,3}$/',
        ),
      },
    });
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('EuroVoc hierarchy', () => {
  const parent = (code: string, label?: string) => ({
    concept: iri(`${EV}888`),
    broader: iri(EV + code),
    ...(label ? { broaderLabel: literal(label) } : {}),
    narrowerCount: literal('0'),
  });
  it('returns the selected parent and its URI together, plus zero and positive counts', async () => {
    answer(
      [row('888', 'test one'), row('9', 'test two'), row('8', 'test three')],
      [
        parent('9000'),
        parent('2119', 'OAS countries'),
        parent('2110', 'OAS countries'),
        { concept: iri(`${EV}9`), narrowerCount: literal('22') },
        { concept: iri(`${EV}8`), broader: iri(`${EV}5`), narrowerCount: literal('1') },
      ],
    );
    const r = await callTool({ keyword: 'test', language: 'fr' });
    expect(r.structuredContent).toMatchObject({
      concepts: [
        { broader_uri: `${EV}2110`, broader_label: 'OAS countries', narrower_count: 0 },
        { broader_uri: `${EV}5`, narrower_count: 1 },
        { narrower_count: 22 },
      ],
    });
    expect(contentText(r)).toContain(
      `**Broader:** OAS countries\n**Broader URI:** ${EV}2110\n**Narrower concepts:** 0`,
    );
    expect(contentText(r)).toContain('**Narrower concepts:** 22');
    expect(mockQuery.mock.calls[1]?.[0]).toContain('LANG(?broaderLabel) = "fr"');
  });
  it('keeps the continuation and discloses an unavailable hierarchy on both surfaces', async () => {
    mockQuery
      .mockResolvedValueOnce(labels)
      .mockRejectedValueOnce(serviceUnavailable('timed out', { reason: 'sparql_timeout' }));
    const r = await callTool({ keyword: 'AI', limit: 1 });
    expect(r.structuredContent).toMatchObject({
      total: 1,
      next_offset: 1,
      notice: expect.stringMatching(/offset=1.*hierarchy/),
    });
    expect(contentText(r)).toMatch(/offset=1.*hierarchy/);
    expect(contentText(r)).not.toContain('Narrower concepts:');
  });
  it('propagates programming errors in the hierarchy lookup', async () => {
    mockQuery.mockResolvedValueOnce(labels).mockRejectedValueOnce(new TypeError('bug'));
    expect((await callTool({ keyword: 'ai' })).isError).toBe(true);
  });
});
describe('EuroVoc label cache', () => {
  it('shares a normalized language across simultaneous keywords and repeats only hierarchy reads', async () => {
    const [a, b] = await Promise.all([
      callTool({ keyword: 'ai', language: 'EN' }),
      callTool({ keyword: 'law', language: 'eng' }),
    ]);
    expect(a.structuredContent).toMatchObject({ total: 6 });
    expect(b.structuredContent).toMatchObject({ total: 1 });
    expect(downloads()).toHaveLength(1);
    expect(mockQuery).toHaveBeenCalledTimes(3);
    expect(mockQuery.mock.calls[0]?.[2]).toMatchObject({ resendStalled: false });
    await callTool({ keyword: 'none' });
    expect(mockQuery).toHaveBeenCalledTimes(3);
  });
  it('keeps four languages in access order and expires them a day after download', async () => {
    vi.useFakeTimers();
    for (const language of ['en', 'fr', 'de', 'es', 'en', 'nl', 'en', 'fr'])
      await callTool({ keyword: 'no hit', language });
    expect(downloads()).toHaveLength(6);
    vi.setSystemTime(Date.now() + 86400000);
    await callTool({ keyword: 'no hit', language: 'fr' });
    expect(downloads()).toHaveLength(7);
  });
  it('does not retain a failed load', async () => {
    mockQuery.mockRejectedValueOnce(serviceUnavailable('outage', { reason: 'sparql_unavailable' }));
    const failed = await callTool({ keyword: 'AI' });
    expect(failed.structuredContent).toMatchObject({
      error: { data: { reason: 'sparql_unavailable' } },
    });
    expect(contentText(failed)).toContain('Retry');
    expect((await callTool({ keyword: 'AI' })).structuredContent).toMatchObject({ total: 6 });
    expect(downloads()).toHaveLength(2);
  });
  it.each([
    { reason: 'missing vocabulary', rows: [] },
    { reason: 'missing terms', rows: [{ concept: iri(`${EV}123`) }] },
    { reason: 'invalid encoding', rows: [{ concept: iri(`${EV}123`), terms: literal('pbad%ZZ') }] },
    { reason: 'unknown term', rows: [{ concept: iri(`${EV}123`), terms: literal('xword') }] },
    { reason: 'unsafe concept', rows: [row('123>', 'word')] },
  ])('refuses a $reason response without poisoning subsequent calls', async ({ rows }) => {
    mockQuery.mockResolvedValueOnce(rows);
    const failed = await callTool({ keyword: 'AI' });
    expect(failed.structuredContent).toMatchObject({
      error: { data: { reason: 'sparql_unavailable' } },
    });
    expect(contentText(failed)).toContain('sparql_unavailable');
    expect((await callTool({ keyword: 'AI' })).structuredContent).toMatchObject({ total: 6 });
    expect(downloads()).toHaveLength(2);
  });
  it('accepts a complete vocabulary with no label in the requested language', async () => {
    answer([{ concept: iri(`${EV}123`), terms: literal('n123') }]);
    const r = await callTool({ keyword: 'test', language: 'slo' });
    expect(r.structuredContent).toMatchObject({
      total: 0,
      notice: expect.stringContaining('language "slo"'),
    });
  });
  it('lets one caller leave a shared download without aborting another', async () => {
    const load = Promise.withResolvers<SparqlBinding[]>();
    mockQuery.mockReturnValueOnce(load.promise);
    const a = new AbortController();
    const input = eurlex_browse_subjects.input.parse({ keyword: 'law' });
    const first = eurlex_browse_subjects.handler(
      input,
      createMockContext({ signal: a.signal, errors: eurlex_browse_subjects.errors }),
    );
    const second = callTool({ keyword: 'AI' });
    await Promise.resolve();
    a.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    expect(mockQuery.mock.calls[0]?.[1].signal.aborted).toBe(false);
    load.resolve(labels);
    expect((await second).structuredContent).toMatchObject({ total: 6 });
    expect(downloads()).toHaveLength(1);
  });
});
describe('eurlex_browse_subjects CELLAR failures', () => {
  beforeEach(() => {
    mockQuery.mockReset();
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
  ])('fails %s with recovery naming keyword', async (reason, code, failure) => {
    mockQuery.mockRejectedValue(failure());

    const result = await runToolContract(eurlex_browse_subjects, { keyword: 'privacy' });

    expect(result.isError).toBe(true);
    const error = (
      result.structuredContent as {
        error: { code: number; data: { reason: string; recovery?: { hint?: string } } };
      }
    ).error;
    expect(error.code).toBe(code);
    expect(error.data.reason).toBe(reason);
    const hint = error.data.recovery?.hint ?? '';
    expect(hint).toContain('keyword');
    expect(hint).toBe(eurlex_browse_subjects.errors?.find((e) => e.reason === reason)?.recovery);
    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain(hint);
  });

  it('does not advise lengthening an exact label on sparql_timeout (#218)', () => {
    const recovery = eurlex_browse_subjects.errors?.find(
      (e) => e.reason === 'sparql_timeout',
    )?.recovery;
    expect(recovery).toBeDefined();
    expect(recovery).not.toMatch(/longer|more specific/i);
    expect(recovery).toContain('keyword');
    expect(recovery).toContain('eurlex_query_sparql');
  });
});
