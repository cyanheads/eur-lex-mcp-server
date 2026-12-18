/**
 * @fileoverview The corrigenda read (#242): the query keyed on one work, the reader over
 * the ungrouped rows CELLAR returns for it, and the best-effort fetch, run through the
 * actual CellarSparqlService posting to a stubbed CELLAR so its status mapping, retry
 * ladder, stalled-request re-send, and per-call time budget all run.
 * @module tests/services/corrigenda.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext, type MockContextLogger } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CellarSparqlService } from '@/services/cellar-sparql/cellar-sparql-service.js';
import {
  corrigendaQuery,
  fetchCorrigenda,
  readCorrigenda,
} from '@/services/cellar-sparql/corrigenda.js';
import {
  CELLAR_REQUEST_LIMIT_BYTES,
  sparqlRequestBytes,
} from '@/services/cellar-sparql/sparql-request-body.js';
import { CORRIGENDA, corrigendaRows } from '../fixtures/cellar-corrigenda.js';

const GDPR = 'http://publications.europa.eu/resource/cellar/3e485e15-11bd-11e6-ba9a-01aa75ed71a1';
const LANGUAGE = 'http://publications.europa.eu/resource/authority/language/';

/** The GDPR's corrigenda as eurlex_get_document reports them, written out by hand. */
const GDPR_CORRIGENDA = [
  { celex_number: '32016R0679R(01)', date: '2016-11-22', languages: ['DE', 'ET', 'HU', 'IT'] },
  {
    celex_number: '32016R0679R(02)',
    date: '2018-05-23',
    languages: [
      'BG',
      'CS',
      'DA',
      'DE',
      'EL',
      'EN',
      'ES',
      'ET',
      'FI',
      'FR',
      'GA',
      'HR',
      'HU',
      'IT',
      'LT',
      'LV',
      'MT',
      'NL',
      'PL',
      'PT',
      'RO',
      'SK',
      'SL',
      'SV',
    ],
  },
  {
    celex_number: '32016R0679R(03)',
    date: '2021-03-04',
    languages: [
      'CS',
      'DE',
      'EL',
      'ES',
      'FI',
      'GA',
      'HR',
      'HU',
      'IT',
      'LT',
      'NL',
      'PL',
      'PT',
      'SK',
      'SV',
    ],
  },
];

type Row = Record<string, { type: string; value: string }>;
const celex = (value: string) => ({ type: 'literal', value });
const date = (value: string) => ({ type: 'literal', value });
const language = (code: string) => ({ type: 'uri', value: `${LANGUAGE}${code}` });

describe('corrigendaQuery', () => {
  const query = corrigendaQuery(GDPR);

  it('reads the corrigenda pointing at the work, each with its CELEX, date, and expression languages', () => {
    expect(query).toContain(`?corrigendum cdm:resource_legal_corrects_resource_legal <${GDPR}>`);
    expect(query).toContain('?corrigendum cdm:resource_legal_id_celex ?celex');
    expect(query).toContain('cdm:work_date_document ?date');
    expect(query).toContain('cdm:expression_belongs_to_work ?corrigendum');
    expect(query).toContain('cdm:expression_uses_language ?language');
    // The work is the edge's object: CELLAR records no triple the other way.
    expect(query).not.toContain(`<${GDPR}> cdm:resource_legal_corrects_resource_legal`);
  });

  it('is ungrouped and carries no LIMIT, so no row cap cuts the 720 rows of 30 corrigenda in 24 languages', () => {
    expect(query).not.toMatch(/\bLIMIT\b/);
    expect(query).not.toMatch(/\bGROUP BY\b/);
  });

  it('fits CELLAR’s request limit', () => {
    expect(sparqlRequestBytes(query)).toBeLessThan(CELLAR_REQUEST_LIMIT_BYTES);
  });
});

describe('readCorrigenda', () => {
  it('reads the GDPR’s three corrigenda with their dates and EUR-Lex languages, sorted by CELEX', () => {
    expect(readCorrigenda(corrigendaRows(CORRIGENDA['32016R0679'] ?? []))).toEqual(GDPR_CORRIGENDA);
  });

  it('reads all thirty corrigenda of the CMO regulation, each with its own languages', () => {
    const corrigenda = readCorrigenda(corrigendaRows(CORRIGENDA['32013R1308'] ?? []));

    expect(corrigenda.map((c) => c.celex_number)).toEqual(
      Array.from({ length: 30 }, (_, i) => `32013R1308R(${String(i + 1).padStart(2, '0')})`),
    );
    expect(corrigenda[0]).toEqual({
      celex_number: '32013R1308R(01)',
      date: '2014-02-28',
      languages: ['PT'],
    });
    // R(02) is published in 23 languages, Dutch not among them; R(06) in all 24.
    expect(corrigenda[1]?.languages).toHaveLength(23);
    expect(corrigenda[1]?.languages).not.toContain('NL');
    expect(corrigenda[5]?.languages).toHaveLength(24);
    expect(corrigenda[16]).toEqual({
      celex_number: '32013R1308R(17)',
      date: '2020-01-03',
      languages: ['CS', 'ES', 'HR', 'IT', 'LV', 'MT', 'RO', 'SK'],
    });
    expect(corrigenda[29]).toEqual({
      celex_number: '32013R1308R(30)',
      date: '2026-03-13',
      languages: ['IT'],
    });
  });

  it('reports the same corrigenda whatever order CELLAR returns its rows in', () => {
    const rows = corrigendaRows(CORRIGENDA['32016R0679'] ?? []);
    const shuffled = [...rows.filter((_, i) => i % 2 === 0), ...rows.filter((_, i) => i % 2 === 1)];
    expect(readCorrigenda(shuffled)).toEqual(readCorrigenda(rows));
    expect(readCorrigenda(rows.toReversed())).toEqual(GDPR_CORRIGENDA);
  });

  it('keeps a real date and drops CELLAR’s no-date values', () => {
    const rows: Row[] = [
      { celex: celex('32099R0001R(01)'), date: date('2020-01-02'), language: language('ENG') },
      { celex: celex('32099R0001R(02)'), date: date('1001-01-01'), language: language('ENG') },
      { celex: celex('32099R0001R(03)'), date: date('1002-02-02'), language: language('ENG') },
      { celex: celex('32099R0001R(04)'), language: language('ENG') },
    ];
    expect(readCorrigenda(rows)).toEqual([
      { celex_number: '32099R0001R(01)', date: '2020-01-02', languages: ['EN'] },
      { celex_number: '32099R0001R(02)', languages: ['EN'] },
      { celex_number: '32099R0001R(03)', languages: ['EN'] },
      { celex_number: '32099R0001R(04)', languages: ['EN'] },
    ]);
  });

  it('keeps each of the 24 EUR-Lex languages and drops every other authority code', () => {
    const rows: Row[] = [
      { celex: celex('32099R0001R(01)'), language: language('DEU') },
      { celex: celex('32099R0001R(01)'), language: language('MUL') },
      { celex: celex('32099R0001R(01)'), language: language('ZXX') },
      { celex: celex('32099R0001R(01)'), language: language('GLE') },
      // Only codes outside the 24: no language is reported, and none is guessed.
      { celex: celex('32099R0001R(02)'), language: language('UND') },
    ];
    expect(readCorrigenda(rows)).toEqual([
      { celex_number: '32099R0001R(01)', languages: ['DE', 'GA'] },
      { celex_number: '32099R0001R(02)', languages: [] },
    ]);
  });

  it('lists a corrigendum CELLAR records no expression for with no languages, and each language once', () => {
    const rows: Row[] = [
      { celex: celex('32099R0001R(01)'), date: date('2020-01-02') },
      { celex: celex('32099R0001R(02)'), language: language('FRA') },
      { celex: celex('32099R0001R(02)'), language: language('FRA') },
    ];
    expect(readCorrigenda(rows)).toEqual([
      { celex_number: '32099R0001R(01)', date: '2020-01-02', languages: [] },
      { celex_number: '32099R0001R(02)', languages: ['FR'] },
    ]);
  });

  it('reads no rows as no corrigenda', () => {
    expect(readCorrigenda([])).toEqual([]);
  });
});

describe('fetchCorrigenda through the actual service', () => {
  const START = new Date('2026-12-18T12:00:00Z').getTime();

  /** The actual service at the default 55 s budget, posting to a stubbed endpoint. */
  const service = () =>
    new CellarSparqlService({} as AppConfig, {} as StorageService, {
      cellarSparqlEndpoint: 'http://cellar.test/sparql',
      eurLexContentBaseUrl: 'http://content.test',
      sparqlQueryTimeoutMs: 55_000,
      maxSparqlResults: 100,
    });

  /**
   * How CELLAR answers each request, in order: `rows` the GDPR's corrigenda, a status a
   * response with that status, `stall` no response, `stall-body` headers and never the
   * body. `afterMs` delays the rows or the status that long. A request past the plan
   * stalls; an unanswered one rejects with its signal's reason once that signal aborts,
   * as a real fetch does.
   */
  type Answer =
    | 'rows'
    | 'stall'
    | 'stall-body'
    | { rowsAfterMs: number }
    | { status: number; body: string; afterMs?: number };

  function stubCellar(plan: readonly Answer[]) {
    const untilAborted = (signal: AbortSignal) =>
      new Promise<never>((_resolve, reject) => {
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    /** `response` after `afterMs`, or the request's abort reason if that comes first. */
    const answerAfter = (afterMs: number, response: () => unknown, signal: AbortSignal) =>
      Promise.race([
        new Promise((resolve) => setTimeout(() => resolve(response()), afterMs)),
        untilAborted(signal),
      ]);
    const rows = () => {
      const bindings = corrigendaRows(CORRIGENDA['32016R0679'] ?? []);
      return new Response(JSON.stringify({ head: { vars: [] }, results: { bindings } }));
    };
    let sent = 0;
    const fetchMock = vi.fn(async (_url: string, init: { body: string; signal: AbortSignal }) => {
      const answer = plan[sent++] ?? 'stall';
      if (answer === 'rows') return rows();
      if (answer === 'stall') return untilAborted(init.signal);
      if (answer === 'stall-body') {
        return { ok: true, status: 200, text: () => untilAborted(init.signal) };
      }
      if ('rowsAfterMs' in answer) return answerAfter(answer.rowsAfterMs, rows, init.signal);
      const status = () => ({ ok: false, status: answer.status, text: async () => answer.body });
      return answerAfter(answer.afterMs ?? 0, status, init.signal);
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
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

  /** The warnings the read logged about itself (the service logs its own on a stalled request). */
  const warnings = (ctx: ReturnType<typeof createMockContext>) =>
    (ctx.log as MockContextLogger).calls.filter(
      (call) => call.level === 'warning' && call.msg.startsWith('Corrigenda read failed'),
    );

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(START);
    // Pins the retry ladder's jitter.
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('returns the corrigenda CELLAR answers the work’s query with', async () => {
    const fetchMock = stubCellar(['rows']);
    const ctx = createMockContext();

    await expect(fetchCorrigenda(service(), GDPR, ctx)).resolves.toEqual({
      kind: 'read',
      corrigenda: GDPR_CORRIGENDA,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[1].body)).toContain(
      `?corrigendum cdm:resource_legal_corrects_resource_legal <${GDPR}>`,
    );
    expect(warnings(ctx)).toEqual([]);
  });

  it.each([
    ['HTTP 500', { status: 500, body: 'Internal Server Error' }],
    ['HTTP 503 with an empty body', { status: 503, body: '' }],
    [
      'an HTML gateway page on 502',
      { status: 502, body: '<html><head><title>502 Bad Gateway</title></head></html>' },
    ],
  ])(
    'reports the corrigenda unread when CELLAR answers %s on every retry its 10 s deadline holds',
    async (_label, answer) => {
      const fetchMock = stubCellar([answer, answer, answer, answer]);
      const ctx = createMockContext();
      const outcome = track(fetchCorrigenda(service(), GDPR, ctx));

      await vi.runAllTimersAsync();

      expect(outcome).toEqual({ settled: true, value: { kind: 'unread' } });
      // The outage was retried at 1.5 s and 4.5 s; the next backoff would end past 10 s.
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(Date.now() - START).toBe(4_500);
      expect(warnings(ctx)).toHaveLength(1);
    },
  );

  it('reads the corrigenda when a retry clears the outage', async () => {
    stubCellar([{ status: 503, body: '' }, 'rows']);
    const outcome = track(fetchCorrigenda(service(), GDPR, createMockContext()));

    await vi.runAllTimersAsync();

    expect(outcome).toEqual({
      settled: true,
      value: { kind: 'read', corrigenda: GDPR_CORRIGENDA },
    });
  });

  it.each([
    ['sends no response', 'stall'],
    ['sends headers and never the body', 'stall-body'],
  ] as const)(
    'reports the corrigenda unread at its own 10 s deadline when CELLAR %s',
    async (_label, answer) => {
      const fetchMock = stubCellar([answer, answer]);
      const ctx = createMockContext();
      const outcome = track(fetchCorrigenda(service(), GDPR, ctx));

      await vi.advanceTimersByTimeAsync(9_999);
      expect(outcome.settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toEqual({ settled: true, value: { kind: 'unread' } });
      // One request: the deadline falls before a stalled request would be re-sent.
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(warnings(ctx)).toHaveLength(1);
    },
  );

  it('reports the corrigenda unread at its 10 s deadline when every attempt fails slowly', async () => {
    const slow = { status: 503, body: '', afterMs: 6_000 };
    const fetchMock = stubCellar([slow, slow, slow, slow]);
    const ctx = createMockContext();
    const outcome = track(fetchCorrigenda(service(), GDPR, ctx));

    await vi.advanceTimersByTimeAsync(9_999);
    expect(outcome.settled).toBe(false);

    // The second attempt, sent at 7.5 s, is cut at the deadline: no third is sent.
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toEqual({ settled: true, value: { kind: 'unread' } });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(warnings(ctx)).toHaveLength(1);
  });

  it.each([
    ['answered just inside its deadline', [{ rowsAfterMs: 9_999 }], 9_999],
    [
      'answered by a retry inside its deadline',
      [{ status: 503, body: '', afterMs: 6_000 }, { rowsAfterMs: 2_000 }],
      9_500,
    ],
  ] as const)('reads the corrigenda %s', async (_label, plan, settlesAtMs) => {
    stubCellar(plan);
    const ctx = createMockContext();
    const outcome = track(fetchCorrigenda(service(), GDPR, ctx));

    await vi.advanceTimersByTimeAsync(settlesAtMs);

    expect(outcome).toEqual({
      settled: true,
      value: { kind: 'read', corrigenda: GDPR_CORRIGENDA },
    });
    expect(warnings(ctx)).toEqual([]);
  });

  it('rethrows the caller’s cancellation mid-request rather than reporting the corrigenda unread', async () => {
    stubCellar(['stall']);
    const controller = new AbortController();
    const ctx = createMockContext({ signal: controller.signal });
    const outcome = track(fetchCorrigenda(service(), GDPR, ctx));

    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);

    expect(outcome.settled).toBe(true);
    expect(outcome.value).toBeUndefined();
    expect(outcome.error).toBeDefined();
    expect(warnings(ctx)).toEqual([]);
  });

  it.each([
    [
      'a RequestCancelled error',
      () => new McpError(JsonRpcErrorCode.RequestCancelled, 'Request cancelled'),
    ],
    ['an error that is not a CELLAR failure', () => new TypeError('bindings is not iterable')],
  ])('rethrows %s', async (_label, makeError) => {
    const error = makeError();
    const svc = { query: async () => Promise.reject(error) };
    const ctx = createMockContext();

    await expect(fetchCorrigenda(svc, GDPR, ctx)).rejects.toBe(error);
    expect(warnings(ctx)).toEqual([]);
  });

  it('rethrows a CELLAR failure that arrives after the caller cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    const error = new McpError(JsonRpcErrorCode.ServiceUnavailable, 'CELLAR SPARQL HTTP 503');
    const svc = { query: async () => Promise.reject(error) };

    await expect(
      fetchCorrigenda(svc, GDPR, createMockContext({ signal: controller.signal })),
    ).rejects.toBe(error);
  });
});
