/**
 * @fileoverview Legislation summaries on both document tool surfaces (#313).
 * @module tests/tools/eurlex-get-document.summaries.test
 */
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { eurlex_get_document } from '@/mcp-server/tools/definitions/eurlex-get-document.tool.js';
import { initCellarSparqlService } from '@/services/cellar-sparql/cellar-sparql-service.js';
import { initEurLexContentService } from '@/services/eurlex-content/eurlex-content-service.js';
import { CELLAR, isResolutionQuery, resolutionRows } from '../fixtures/cellar-works.js';

const summary = `${CELLAR}e899a0de-be12-405c-84ae-34e8a22d6acd`;
const body = `<html><body><h1>GDPR summary</h1><p>${'About privacy. '.repeat(20)}</p></body></html>`;
const literal = (value: string) => ({ type: 'literal', value });
const config = {
  cellarSparqlEndpoint: 'http://test.invalid/sparql',
  eurLexContentBaseUrl: 'http://test.invalid',
  sparqlQueryTimeoutMs: 5000,
  maxSparqlResults: 100,
};
let requests: string[];
let failed: boolean;
let abortLookup: AbortController | undefined;
beforeEach(() => {
  requests = [];
  abortLookup = undefined;
  failed = false;
  initCellarSparqlService({} as AppConfig, {} as StorageService, config);
  initEurLexContentService({} as AppConfig, {} as StorageService, config);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const rows = (bindings: unknown[]) =>
      Response.json({ head: { vars: [] }, results: { bindings } });
    if (url === config.cellarSparqlEndpoint) {
      const q = String(init.body);
      if (isResolutionQuery(q)) return rows(resolutionRows(q));
      if (q.includes('AS ?celexCount') && q.includes('AS ?celexAlias')) {
        return rows(
          q.includes('AS ?summaryType') && q.includes(summary)
            ? [
                {
                  summaryType: literal(
                    'http://publications.europa.eu/resource/authority/resource-type/LEGIS_SUM',
                  ),
                },
              ]
            : [],
        );
      }
      if (q.includes('SELECT ?summary ')) {
        abortLookup?.abort(new DOMException('Stopped summary lookup', 'AbortError'));
        abortLookup?.signal.throwIfAborted();
        if (failed) return new Response('Forbidden', { status: 403 });
        const record = {
          summary: { type: 'uri', value: summary },
          title: literal('GDPR summary'),
          date: literal('2026-03-24'),
        };
        return rows([record, record, { summary: { type: 'uri', value: `${CELLAR}other` } }]);
      }
      if (q.includes('SELECT ?obsolete '))
        return rows(
          ['32016R0679', '32016R0678'].map((value) => ({
            obsolete: literal('1'),
            covered: literal(value),
            title: literal('GDPR summary'),
          })),
        );
      if (q.includes('AS ?ownCelex'))
        return rows([{ ownCelex: literal('32016R0679'), summaryLink: literal(summary) }]);
      return rows([]);
    }
    const headers = new Headers(init.headers);
    requests.push(`${url} ${headers.get('Accept')} ${headers.get('Accept-Language')}`);
    return headers.get('Accept') ===
      'application/xhtml+xml;type=xhtml5, application/xhtml+xml;q=0.9, text/html;q=0.8' &&
      headers.get('Accept-Language') === 'eng'
      ? new Response(body)
      : new Response(null, { status: 404 });
  });
});
afterEach(() => vi.unstubAllGlobals());
async function call(args: Record<string, unknown>) {
  const response = await runToolContract(eurlex_get_document, args);
  const text = response.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
  return {
    result: response.structuredContent as Record<string, unknown>,
    text,
    error: response.isError,
  };
}
const act = { celex_number: '32016R0679', content_mode: 'metadata_only' };
it('deducts URI resolution from the summary body deadline and skips English on expiry', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    const answer = globalThis.fetch;
    const languages: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url === config.cellarSparqlEndpoint) {
        if (String(init.body).includes('AS ?celexAlias')) {
          await new Promise((resolve) => setTimeout(resolve, 4500));
        }
        return answer(url, init);
      }
      languages.push(new Headers(init.headers).get('Accept-Language')!);
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    });
    let settled: Awaited<ReturnType<typeof call>> | undefined;
    const pending = call({ work_uri: summary, language: 'fr' }).then((result) => {
      settled = result;
    });
    await vi.advanceTimersByTimeAsync(4499);
    expect(languages).toEqual([]);
    await vi.advanceTimersByTimeAsync(500);
    expect(languages).toEqual(['fra']);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled?.result).toMatchObject({
      work_uri: summary,
      content_status: 'unavailable',
      content_unavailability_reason: 'upstream_failure',
    });
    expect(settled?.text).toContain('upstream_failure');
    expect(languages).toEqual(['fra']);
    await pending;
  } finally {
    vi.useRealTimers();
  }
});
it('propagates cancellation rather than treating the current summary list as unknown', async () => {
  abortLookup = new AbortController();
  const result = await runToolContract(eurlex_get_document, act, {
    context: { signal: abortLookup.signal },
  });
  expect(result.structuredContent).toMatchObject({ error: { code: -32011 } });
});
it('keeps confirmed CELEX on a metadata-only act and skips content', async () => {
  const { result, text } = await call(act);
  expect(result).toMatchObject({ celex_number: '32016R0679', content_status: 'not_requested' });
  expect(text).toContain('32016R0679');
  expect(requests).toEqual([]);
});
it('lists a summary once with sparse sibling metadata', async () => {
  const { result, text } = await call(act);
  expect(result?.legislation_summaries).toEqual([
    { work_uri: summary, title: 'GDPR summary', date: '2026-03-24' },
    { work_uri: `${CELLAR}other` },
  ]);
  expect(text).toContain(summary);
});
it('preserves the act on failure and retries the summary lookup', async () => {
  failed = true;
  const miss = await call(act);
  expect(miss.result?.celex_number).toBe('32016R0679');
  expect(miss.result?.notice).toContain('summaries');
  expect(miss.text).toContain('summaries');
  failed = false;
  expect((await call(act)).text).toContain(summary);
});
it('pages obsolete summaries by URI with attribution, covered acts and language fallback', async () => {
  const args = { work_uri: summary, language: 'fr', format: 'markdown', limit: 6 };
  const { result, text } = await call(args);
  expect(result).toMatchObject({
    work_uri: summary,
    language: 'EN',
    requested_language: 'FR',
    content: '# GDPR',
    has_more: true,
  });
  expect(result?.celex_number).toBeUndefined();
  for (const phrase of ['obsolete', '32016R0679', '32016R0678', 'CC BY 4.0', 'no legal effect']) {
    expect(result?.notice).toContain(phrase);
    expect(text).toContain(phrase);
  }
  expect((await call({ ...args, offset: 6 })).result?.content).toBe(' summa');
  expect((await call({ ...args, offset: 9000 })).result?.has_more).toBe(false);
  expect(requests).toEqual(
    ['fra', 'eng'].map(
      (code) =>
        `http://test.invalid/resource/cellar/e899a0de-be12-405c-84ae-34e8a22d6acd application/xhtml+xml;type=xhtml5, application/xhtml+xml;q=0.9, text/html;q=0.8 ${code}`,
    ),
  );
});
it.each(['markdown', 'html'])(
  'searches a %s summary without losing attribution or fallback',
  async (format) => {
    const args = { work_uri: summary, language: 'fr', format, find: 'privacy', max_matches: 1 };
    const { result, text } = await call(args);
    const offset = format === 'html' ? body.indexOf('privacy') : '# GDPR summary\n\nAbout '.length;
    expect(result).toMatchObject({
      matches_total: 20,
      matches: [{ offset, excerpt: expect.stringContaining('About privacy.') }],
      has_more: true,
      language: 'EN',
      requested_language: 'FR',
    });
    expect(result).not.toHaveProperty('content');
    expect(text).toContain('CC BY 4.0');
    expect(text).toContain(`offset=${offset + 1}`);
    expect(text).toContain('About privacy');
    expect((await call({ ...args, offset: offset + 1 })).result).toMatchObject({
      matches: [{ offset: offset + 'About privacy. '.length }],
    });
    const unavailable = await call({ ...args, format: 'xml' });
    expect(unavailable.result).toMatchObject({ content_available: false, has_more: false });
    expect(unavailable.result).not.toHaveProperty('matches_total');
    expect(unavailable.text).not.toContain('0 matches');
  },
);
it('never substitutes the act for a summary or fetches XML, metadata-only or arbitrary URLs', async () => {
  expect(
    (await call({ work_uri: summary, content_mode: 'metadata_only' })).result?.content_status,
  ).toBe('not_requested');
  const xml = await call({ work_uri: summary, format: 'xml' });
  expect(xml.text).toContain('markdown');
  expect(xml.text).not.toContain('No xml body exists');
  expect((await call({ work_uri: 'http://other.invalid/test' })).error).toBe(true);
  expect((await call({ work_uri: summary, celex_number: act.celex_number })).text).toContain(
    'invalid_identifier_args',
  );
  expect(requests).toEqual([]);
});
