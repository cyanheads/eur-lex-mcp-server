/**
 * @fileoverview Tests for EurLexContentService — CELLAR content negotiation,
 * ISO 639-2/T language mapping, HTML→Formex variant fallback, English fallback,
 * AWS WAF bot-challenge detection (issue #16), multi-part Formex 4 assembly
 * (issue #18), and the body cache (#127, #129). `fetch` is stubbed; no test
 * touches the live network. The
 * challenge case reads the committed stub fixture; the multi-part fixtures mirror
 * the real CELLAR 300 index and Formex part shapes.
 * @module tests/services/eurlex-content-service.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { NodeHtmlMarkdown } from 'node-html-markdown';
import * as htmlParser from 'node-html-parser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerConfig } from '@/config/server-config.js';
import {
  parseActStructure,
  parseDocumentStructure,
} from '@/services/eurlex-content/act-structure.js';
import {
  type ContentFormat,
  EurLexContentService,
  IDENTIFIERS_NOTICE_UNCHECKED,
  normalizeLanguageCode,
  parseIdentifiersNotice,
} from '@/services/eurlex-content/eurlex-content-service.js';
import { AWS_WAF_CHALLENGE_HTML } from '../fixtures/aws-waf-challenge.js';
import {
  NOTICE_XML_32016R0679R_01,
  NOTICE_XML_32026D2858,
  NOTICE_XML_32026R2330,
  NOTICE_XML_32026R2870,
  NOTICE_XML_62012CJ0131_SUM,
  NOTICE_XML_62025CC0391_1,
  PARTIAL_ACTS,
} from '../fixtures/cellar-identifiers-notice.js';
import {
  DIRECTIVE_OJ_HTML,
  DRONES_CONSOLIDATED_HTML,
  GDPR_ARTICLE_99_DE,
  GDPR_ARTICLE_99_EN,
  GDPR_ARTICLE_99_ET,
  GDPR_ARTICLE_99_FI,
  GDPR_ARTICLE_99_LV,
} from '../fixtures/eurlex-act-boundaries.js';
import { ACT_XHTML } from '../fixtures/eurlex-act-html.js';
import { AMENDING_HTML } from '../fixtures/eurlex-amending-act.js';
import { JUDGMENT_CONVEX_EN } from '../fixtures/eurlex-case-law.js';
import {
  FORMEX_DOC_1,
  FORMEX_DOC_2,
  FORMEX_MULTIPART_INDEX_300,
  FORMEX_PART_URL_DOC_1,
  FORMEX_PART_URL_DOC_2,
  FORMEX_SINGLE_PART_ACT,
} from '../fixtures/eurlex-formex-multipart.js';
import {
  actByActPackage,
  buildZip,
  LEGACY_PACKAGE_MANIFEST,
  PACKAGE_ACT,
  PACKAGE_ANNEX,
  PACKAGE_MANIFEST,
  PACKAGE_TOC,
  type ZipFixtureEntry,
} from '../fixtures/formex-zip.js';

vi.mock('node-html-parser', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node-html-parser')>();
  return { ...actual, parse: vi.fn(actual.parse) };
});

import { bestCpuMs, CPU_TIMED_TEST_TIMEOUT_MS } from '../helpers/cpu-time.js';
import { htmlToMarkdown } from '../helpers/markdown.js';

/** A representative (non-stub) xhtml act body — well over the empty-body floor. */
const GDPR_XHTML =
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<html xmlns="http://www.w3.org/1999/xhtml"><body>' +
  '<p>REGULATION (EU) 2016/679 OF THE EUROPEAN PARLIAMENT AND OF THE COUNCIL</p>' +
  '<p>on the protection of natural persons with regard to the processing of personal data</p>' +
  '<p>Article 1 — Subject-matter and objectives</p></body></html>';

function makeService(): EurLexContentService {
  const serverConfig = {
    cellarSparqlEndpoint: 'http://publications.europa.eu/webapi/rdf/sparql',
    eurLexContentBaseUrl: 'http://publications.europa.eu',
    sparqlQueryTimeoutMs: 5_000,
    maxSparqlResults: 100,
  } satisfies ServerConfig;
  return new EurLexContentService({} as AppConfig, {} as StorageService, serverConfig);
}

/** Read the `Accept` / `Accept-Language` headers off a recorded fetch call. */
function headersOf(call: unknown[] | undefined): Record<string, string> {
  return (call?.[1] as { headers?: Record<string, string> } | undefined)?.headers ?? {};
}

/**
 * The `Accept` of the one PDF discovery request (#227): every PDF mime type CELLAR
 * stores an item under on a work that has a CELEX, but `pdf1x`, which it serves
 * under bare `application/pdf`.
 */
const PDF_ACCEPT =
  'application/pdf, application/pdf;type=pdfa1a, application/pdf;type=pdfa1b, application/pdf;type=pdfa2a, application/pdf;type=pdfx';

/**
 * CELLAR's negotiation for one stored PDF item: a 303 to the item, followed — the
 * item answers with its stored mime type — when one media range of the request
 * names that type exactly, else a 404, as CELLAR answers bare `application/pdf`
 * for an item stored as `application/pdf;type=pdfa1b`. Any other request gets
 * `body`. The item's bytes are a stream nobody should read.
 */
function negotiatePdfItem(stored: string, itemUrl: string, body: string) {
  return async (_url: string, options: { headers: Record<string, string> }) => {
    const ranges = options.headers.Accept!.split(',').map((range) => range.replace(/\s+/g, ''));
    if (!ranges.some((range) => range.startsWith('application/pdf'))) return new Response(body);
    if (!ranges.includes(stored)) return new Response(null, { status: 404 });
    const pdf = new Response(new ReadableStream(), {
      headers: { 'Content-Type': `${stored};charset=UTF-8` },
    });
    Object.defineProperty(pdf, 'url', { value: itemUrl });
    return pdf;
  };
}

/**
 * A mock `fetch` for the multi-part path: the CELEX URL yields the given 300
 * index, each part URL matched by a key substring yields that factory's response,
 * and any other URL 404s. Factories build a fresh `Response` per call so bodies
 * are never read twice.
 */
function routeMultipart(
  parts: Record<string, () => Response>,
  index: string = FORMEX_MULTIPART_INDEX_300,
): (url: string) => Promise<Response> {
  return (url: string) => {
    if (url.includes('/resource/celex/')) {
      return Promise.resolve(new Response(index, { status: 300 }));
    }
    for (const [marker, make] of Object.entries(parts)) {
      if (url.includes(marker)) return Promise.resolve(make());
    }
    return Promise.resolve(new Response('not found', { status: 404 }));
  };
}

describe('EurLexContentService', () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('preserves a legacy omission marker and ordinary body availability', async () => {
    const source = `<html><body><p>${'ordinary text '.repeat(12)}&gt;TABLE&gt;</p></body></html>`;
    mockFetch.mockResolvedValue(new Response(source));
    const result = await makeService().fetchContent(
      '32000L0060',
      'EN',
      'html',
      createMockContext(),
    );
    expect(result.content).toBe(source);
    expect(result.contentAvailable).toBe(true);
  });

  describe('document body deadlines (#316)', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
    });
    afterEach(() => {
      vi.mocked(Math.random).mockRestore();
      vi.useRealTimers();
    });

    it('retries a dropped connection and spends only the remaining time on fallback', async () => {
      const attempts: string[] = [];
      mockFetch.mockImplementation(async (_url, init: RequestInit) => {
        attempts.push(new Headers(init.headers).get('Accept-Language')!);
        if (attempts.length === 1) throw new TypeError('fetch failed');
        if (attempts.length <= 3) return new Response(null, { status: 404 });
        return new Promise<Response>((_, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        });
      });
      const pending = makeService().fetchContent('32016R0679', 'FR', 'html', createMockContext());
      await vi.advanceTimersByTimeAsync(4999);
      expect(attempts).toEqual(['fra', 'fra', 'fra', 'eng']);
      await vi.advanceTimersByTimeAsync(1);
      expect(mockFetch.mock.calls.at(-1)?.[1].signal.aborted).toBe(true);
      await expect(pending).resolves.toMatchObject({ unavailabilityReason: 'upstream_failure' });
      expect(attempts).toHaveLength(4);
    });

    it('propagates caller cancellation during backoff before any retry', async () => {
      const controller = new AbortController();
      mockFetch.mockRejectedValue(new TypeError('fetch failed'));
      const pending = makeService().fetchContent('32016R0679', 'FR', 'html', {
        signal: controller.signal,
      });
      await vi.advanceTimersByTimeAsync(500);
      controller.abort(new DOMException('Cancelled during backoff', 'AbortError'));
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('never starts another GET when a Formex index consumes the remaining budget', async () => {
      mockFetch.mockImplementation(async () => {
        vi.setSystemTime(Date.now() + 5000);
        return new Response(FORMEX_MULTIPART_INDEX_300, { status: 300 });
      });
      const result = await makeService().fetchContent(
        '32016R0679',
        'FR',
        'xml',
        createMockContext(),
      );
      expect(result.unavailabilityReason).toBe('multipart_incomplete');
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('retains the body but skips optional PDF discovery after expiry', async () => {
      const source = `${GDPR_XHTML}&gt;TABLE&gt;`;
      mockFetch.mockImplementation(async () => {
        vi.setSystemTime(Date.now() + 5000);
        return new Response(source);
      });
      const result = await makeService().fetchContent(
        '32016R0679',
        'EN',
        'html',
        createMockContext(),
      );
      expect(result.content).toBe(source);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  it.each([
    'https://elsewhere.invalid/work',
    'http://publications.europa.eu/resource/cellar/work.0001/DOC_1',
  ])('does not negotiate a PDF on %s', async (work) => {
    const result = await makeService().recoverFromHoldings(
      '51988PC0188',
      work,
      'EN',
      'markdown',
      new Map([['EN', new Set(['pdfa1b'])]]),
      createMockContext(),
    );
    expect(mockFetch).not.toHaveBeenCalled();
    expect(result.notice).toContain('could not be verified');
  });

  it.each(['html', 'markdown'] as const)(
    'retains source omission counts through the %s cache',
    async (format) => {
      const source = `<html><body><p>${'ordinary text '.repeat(12)}&gt;TABLE&gt; &gt;TABLE&gt;</p></body></html>`;
      mockFetch.mockImplementation(async (_url, options) =>
        options.headers.Accept === PDF_ACCEPT
          ? new Response(null, { status: 404 })
          : new Response(source),
      );
      const service = makeService();
      const first = await service.fetchContent('32000L0060', 'EN', format, createMockContext());
      expect(first).toMatchObject({ contentAvailable: true, contentOmissions: { tables: 2 } });
      const cached = await service.fetchContent('32000L0060', 'EN', format, createMockContext());
      expect(cached).toEqual(first);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    },
  );

  it('discovers only explicitly advertised PDF streams and isolates cached metadata', async () => {
    const url = 'http://publications.europa.eu/resource/cellar/example.0004.02/DOC_1';
    mockFetch.mockImplementation(async (_url, options) =>
      options.headers.Accept === PDF_ACCEPT
        ? new Response(
            `<ul><li title="item"><a href="${url}">PDF</a><ul><li title="stream_name">original.pdf</li></ul></li><li title="item"><a href="https://example.org/other">other</a><li title="stream_name">other.pdf</li></li></ul>`,
            { status: 300 },
          )
        : new Response(`<html><body>${'text '.repeat(25)}&gt;TABLE&gt;</body></html>`),
    );
    const service = makeService();
    const first = await service.fetchContent('32000L0060', 'FR', 'html', createMockContext());
    expect(first.alternativeRepresentations).toEqual([{ format: 'pdf', language: 'FR', url }]);
    expect(headersOf(mockFetch.mock.calls[1])).toEqual({
      Accept: PDF_ACCEPT,
      'Accept-Language': 'fra',
    });
    first.alternativeRepresentations![0]!.url = 'changed';
    first.contentOmissions!.tables = 99;
    const cached = await service.fetchContent('32000L0060', 'FR', 'html', createMockContext());
    expect(cached.alternativeRepresentations?.[0]?.url).toBe(url);
    expect(cached.contentOmissions).toEqual({ tables: 1 });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('fails optional PDF discovery softly but propagates caller cancellation', async () => {
    const source = `<html><body>${'text '.repeat(25)}&gt;TABLE&gt;</body></html>`;
    mockFetch.mockImplementation(async (_url, options) => {
      if (options.headers.Accept === PDF_ACCEPT) throw new TypeError('network unavailable');
      return new Response(source);
    });
    const result = await makeService().fetchContent(
      '32000L0060',
      'EN',
      'html',
      createMockContext(),
    );
    expect(result).toMatchObject({ contentAvailable: true, contentOmissions: { tables: 1 } });
    expect(result.alternativeRepresentations).toBeUndefined();
    const controller = new AbortController();
    mockFetch.mockImplementation(async (_url, options) => {
      if (options.headers.Accept === PDF_ACCEPT) {
        controller.abort();
        throw new DOMException('cancelled', 'AbortError');
      }
      return new Response(source);
    });
    await expect(
      makeService().fetchContent(
        '32000L0060',
        'EN',
        'html',
        createMockContext({ signal: controller.signal }),
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('propagates an internal PDF-index parser failure instead of hiding it as absent alternatives', async () => {
    const failure = new Error('PDF-index parser defect');
    vi.mocked(htmlParser.parse).mockImplementationOnce(() => {
      throw failure;
    });
    mockFetch.mockImplementation(async (_url, options) =>
      options.headers.Accept === PDF_ACCEPT
        ? new Response('<html>index</html>', { status: 300 })
        : new Response(`<html><body>${'text '.repeat(25)}&gt;TABLE&gt;</body></html>`),
    );
    await expect(
      makeService().fetchContent('32000L0060', 'EN', 'html', createMockContext()),
    ).rejects.toBe(failure);
  });

  it('retains a redirected PDF location without consuming its bytes', async () => {
    const url = 'http://publications.europa.eu/resource/cellar/example.0004.02/DOC_1';
    let cancelled = false;
    const pdf = new Response(
      new ReadableStream({
        cancel() {
          cancelled = true;
        },
      }),
      { headers: { 'Content-Type': 'application/pdf' } },
    );
    Object.defineProperty(pdf, 'url', { value: url });
    const read = vi.spyOn(pdf, 'arrayBuffer');
    mockFetch.mockImplementation(async (_url, options) =>
      options.headers.Accept === PDF_ACCEPT
        ? pdf
        : new Response(`<html><body>${'text '.repeat(25)}&gt;TABLE&gt;</body></html>`),
    );
    const result = await makeService().fetchContent(
      '32000L0060',
      'EN',
      'html',
      createMockContext(),
    );
    expect(result.alternativeRepresentations).toEqual([{ format: 'pdf', language: 'EN', url }]);
    expect(cancelled).toBe(true);
    expect(read).not.toHaveBeenCalled();
  });

  // Live CELLAR items, by the mime type each is stored under (#227).
  it.each([
    [
      'application/pdf;type=pdfa1a',
      '32016R0679',
      'http://publications.europa.eu/resource/cellar/3e485e15-11bd-11e6-ba9a-01aa75ed71a1.0006.01/DOC_1',
    ],
    [
      'application/pdf;type=pdfa1b',
      '31992L0043',
      'http://publications.europa.eu/resource/cellar/226d5e34-b115-4d2f-a54c-d66aa5385fda.0008.02/DOC_1',
    ],
    [
      'application/pdf;type=pdfa2a',
      '32026D0723',
      'http://publications.europa.eu/resource/cellar/efa5d237-265a-11f1-a7dd-01aa75ed71a1.0006.01/DOC_1',
    ],
    [
      'application/pdf;type=pdfx',
      '52015SA0001',
      'http://publications.europa.eu/resource/cellar/3b6f7a9f-9d32-4ef7-a087-156c5d9070a3.0010.02/DOC_1',
    ],
    [
      'application/pdf',
      '32024R1689',
      'http://publications.europa.eu/resource/cellar/dc8116a1-3fe6-11ef-865a-01aa75ed71a1.0006.01/DOC_1',
    ],
  ])(
    'discovers an item stored as %s (%s) in one request, its parameters read as a PDF',
    async (stored, celex, url) => {
      const body = `<html><body>${'text '.repeat(25)}&gt;TABLE&gt;</body></html>`;
      mockFetch.mockImplementation(negotiatePdfItem(stored, url, body));
      const result = await makeService().fetchContent(celex, 'EN', 'html', createMockContext());
      expect(result).toMatchObject({ contentAvailable: true, contentOmissions: { tables: 1 } });
      expect(result.alternativeRepresentations).toEqual([{ format: 'pdf', language: 'EN', url }]);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    },
  );

  it('ends optional discovery after one three-second budget without retries', async () => {
    vi.useFakeTimers();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms);
      return controller.signal;
    });
    try {
      mockFetch.mockImplementation(async (_url, options) => {
        if (options.headers.Accept !== PDF_ACCEPT)
          return new Response(`<html><body>${'text '.repeat(25)}&gt;TABLE&gt;</body></html>`);
        return new Promise((_resolve, reject) =>
          options.signal.addEventListener('abort', () => reject(options.signal.reason), {
            once: true,
          }),
        );
      });
      const pending = makeService().fetchContent('32000L0060', 'EN', 'html', createMockContext());
      await vi.advanceTimersByTimeAsync(3_000);
      expect(timeout).toHaveBeenCalledWith(3_000);
      expect(await pending).toMatchObject({
        contentAvailable: true,
        contentOmissions: { tables: 1 },
      });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
    }
  });

  describe('embedded images (#255)', () => {
    const IMAGE = '<img class="oj-formula" alt="Formula" src="data:image/jpg;base64,/9j/4AAQ"/>';
    const FLAG = '<img alt="European flag" src="europeanflag.gif"/>';
    const source = (extra = '') =>
      `<html><body><p>${'ordinary text '.repeat(12)}${FLAG}</p><p>${IMAGE}</p><p>RW = ${IMAGE}</p>${extra}</body></html>`;
    const PDF_URL = 'http://publications.europa.eu/resource/cellar/example.0006.01/DOC_1';

    /** Every request but the PDF lookup gets `body`; the lookup gets `pdf`. */
    const serve = (body: string, pdf: (options: RequestInit) => Promise<Response>) =>
      mockFetch.mockImplementation(async (_url, options) =>
        options.headers.Accept === PDF_ACCEPT ? pdf(options) : new Response(body),
      );
    const pdfIndex = async () =>
      new Response(
        `<ul><li title="item"><a href="${PDF_URL}">PDF</a><ul><li title="stream_name">act.pdf</li></ul></li></ul>`,
        { status: 300 },
      );
    const fetchAs = (service: EurLexContentService, format: 'html' | 'markdown' | 'xml') =>
      service.fetchContent('32013R0575', 'EN', format, createMockContext());

    it('counts the images a markdown body marks, lists the PDF, and serves both from the cache', async () => {
      serve(source(), pdfIndex);
      const service = makeService();
      const first = await fetchAs(service, 'markdown');
      expect(first.contentOmissions).toEqual({ tables: 0, images: 2 });
      expect(first.alternativeRepresentations).toEqual([
        { format: 'pdf', language: 'EN', url: PDF_URL },
      ]);
      expect(first.content).toContain('RW = \\[Formula: image not shown\\]');
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(await fetchAs(service, 'markdown')).toEqual(first);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('counts missing tables beside images, and adds no images to a tables-only omission', async () => {
      const none = async () => new Response(null, { status: 404 });
      serve(source('<p>&gt;TABLE&gt; &gt;TABLE&gt;</p>'), none);
      const both = await fetchAs(makeService(), 'markdown');
      expect(both.contentOmissions).toEqual({ tables: 2, images: 2 });
      serve(`<html><body><p>${'text '.repeat(25)}&gt;TABLE&gt;</p></body></html>`, none);
      const tables = await fetchAs(makeService(), 'markdown');
      expect(tables.contentOmissions).toStrictEqual({ tables: 1 });
    });

    it.each(['html', 'xml'] as const)(
      'serves %s with its images, claiming no omission and looking up no PDF',
      async (format) => {
        serve(source(), pdfIndex);
        const result = await fetchAs(makeService(), format);
        expect(result.content).toBe(source());
        expect(result).not.toHaveProperty('contentOmissions');
        expect(result).not.toHaveProperty('alternativeRepresentations');
        expect(mockFetch).toHaveBeenCalledTimes(1);
      },
    );

    it.each<[string, () => Promise<Response>]>([
      ['a refused lookup', async () => new Response('busy', { status: 429 })],
      ['a server error', async () => new Response('down', { status: 503 })],
      ['a network failure', () => Promise.reject(new TypeError('network unavailable'))],
    ])('changes nothing but the PDF listing on %s, and does not repeat it', async (_name, pdf) => {
      serve(source(), pdfIndex);
      const { alternativeRepresentations: _listed, ...expected } = await fetchAs(
        makeService(),
        'markdown',
      );
      mockFetch.mockClear();
      serve(source(), pdf);
      const service = makeService();
      expect(await fetchAs(service, 'markdown')).toEqual(expected);
      expect(await fetchAs(service, 'markdown')).toEqual(expected);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('serves the body after three seconds of a stalled lookup', async () => {
      vi.useFakeTimers();
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms);
        return controller.signal;
      });
      try {
        serve(
          source(),
          ({ signal }) =>
            new Promise((_resolve, reject) =>
              signal?.addEventListener('abort', () => reject(signal.reason), { once: true }),
            ),
        );
        const pending = fetchAs(makeService(), 'markdown');
        await vi.advanceTimersByTimeAsync(3_000);
        const result = await pending;
        expect(result.contentOmissions).toEqual({ tables: 0, images: 2 });
        expect(result.alternativeRepresentations).toBeUndefined();
      } finally {
        timeout.mockRestore();
        vi.useRealTimers();
      }
    });
  });

  it.each(['html', 'markdown', 'xml'] as const)(
    'does not claim source completeness or discover PDFs for ordinary %s',
    async (format) => {
      mockFetch.mockResolvedValue(new Response(GDPR_XHTML));
      const result = await makeService().fetchContent(
        '32016R0679',
        'EN',
        format,
        createMockContext(),
      );
      expect(result.contentOmissions).toBeUndefined();
      expect(result.alternativeRepresentations).toBeUndefined();
      expect(mockFetch).toHaveBeenCalledTimes(1);
    },
  );

  it(
    'bounds omission scanning on repeated and incomplete markers across long and interleaved lines',
    async () => {
      for (const fragment of ['&gt;TABLE&gt;', '&gt;TABLE', '>TABLE>', '>TAB', '&gt;'.repeat(8)]) {
        for (const breaks of ['\n', '']) {
          const timings: number[] = [];
          for (const size of [5_000, 20_000, 80_000, 320_000]) {
            const repeated = `${fragment}${breaks}`.repeat(
              Math.ceil(size / (fragment.length + breaks.length)),
            );
            const source = `<html><body>${repeated}\n</body></html>`;
            mockFetch.mockImplementation(async (_url, options) =>
              options.headers.Accept === PDF_ACCEPT
                ? new Response(null, { status: 404 })
                : new Response(source),
            );
            const cpu = await bestCpuMs(() =>
              makeService().fetchContent('32000L0060', 'EN', 'html', createMockContext()),
            );
            expect(cpu, `${fragment} ${size}: ${cpu} ms CPU`).toBeLessThan(100);
            timings.push(cpu);
          }
          expect(timings[3]! / Math.max(timings[0]!, 0.01), JSON.stringify(timings)).toBeLessThan(
            256,
          );
        }
      }
    },
    CPU_TIMED_TEST_TIMEOUT_MS,
  );

  it('fetches HTML via CELLAR content negotiation (xhtml + 3-letter language)', async () => {
    mockFetch.mockResolvedValue(new Response(GDPR_XHTML, { status: 200 }));

    const result = await makeService().fetchContent(
      '32016R0679',
      'EN',
      'html',
      createMockContext(),
    );

    expect(result.contentAvailable).toBe(true);
    expect(result.content).toContain('personal data');
    expect(result.language).toBe('EN');
    expect(result.format).toBe('html');

    // The request targets the CELLAR resolver, not the WAF-protected legal-content endpoint.
    expect(mockFetch.mock.calls[0]?.[0]).toBe(
      'http://publications.europa.eu/resource/celex/32016R0679',
    );
    expect(headersOf(mockFetch.mock.calls[0]).Accept).toBe('application/xhtml+xml');
    expect(headersOf(mockFetch.mock.calls[0])['Accept-Language']).toBe('eng');
  });

  describe('CELEX path segment encoding (#155)', () => {
    it.each([
      ['32016R0679', 'http://publications.europa.eu/resource/celex/32016R0679'],
      ['02016R0679-20160504', 'http://publications.europa.eu/resource/celex/02016R0679-20160504'],
      ['62024CJ0629', 'http://publications.europa.eu/resource/celex/62024CJ0629'],
      ['32016R0679R(02)', 'http://publications.europa.eu/resource/celex/32016R0679R%2802%29'],
      ['62015TO0235(01)', 'http://publications.europa.eu/resource/celex/62015TO0235%2801%29'],
    ])('builds the content URL for %s as %s', (celex, url) => {
      expect(makeService().buildContentUrl(celex)).toBe(url);
    });

    /** CELLAR's answer: the percent-encoded corrigendum path serves the body, the literal one 404s. */
    const corrigendumHost = (url: string) =>
      Promise.resolve(
        new URL(url).pathname === '/resource/celex/32016R0679R%2802%29'
          ? new Response(GDPR_XHTML, { status: 200 })
          : new Response('not found', { status: 404 }),
      );

    it('fetches a corrigendum body through the percent-encoded path', async () => {
      mockFetch.mockImplementation(corrigendumHost);
      const result = await makeService().fetchContent(
        '32016R0679R(02)',
        'EN',
        'html',
        createMockContext(),
      );
      expect(result.contentAvailable).toBe(true);
      expect(result.content).toContain('personal data');
    });

    it('requests every xml variant and the zipped package for a corrigendum through the encoded path', async () => {
      mockFetch.mockImplementation(() =>
        Promise.resolve(new Response('not found', { status: 404 })),
      );
      await makeService().fetchContent('32016R0679R(02)', 'EN', 'xml', createMockContext());
      const urls = new Set(mockFetch.mock.calls.map((call) => String(call[0])));
      expect([...urls]).toEqual([
        'http://publications.europa.eu/resource/celex/32016R0679R%2802%29',
      ]);
      expect(mockFetch.mock.calls.length).toBeGreaterThan(1);
    });
  });

  it('maps the EUR-Lex 2-letter code to its ISO 639-2/T form (DE → deu)', async () => {
    mockFetch.mockResolvedValue(new Response(GDPR_XHTML, { status: 200 }));

    await makeService().fetchContent('32016R0679', 'DE', 'html', createMockContext());

    expect(headersOf(mockFetch.mock.calls[0])['Accept-Language']).toBe('deu');
  });

  it('falls back from xhtml to text/html when no xhtml manifestation exists (court cases)', async () => {
    mockFetch.mockImplementation((_url: string, init: { headers: Record<string, string> }) =>
      Promise.resolve(
        init.headers.Accept === 'application/xhtml+xml'
          ? new Response('not found', { status: 404 })
          : new Response(`<HTML>${'j'.repeat(300)} JUDGMENT OF THE COURT</HTML>`, { status: 200 }),
      ),
    );

    const result = await makeService().fetchContent(
      '62024CJ0629',
      'EN',
      'html',
      createMockContext(),
    );

    expect(result.contentAvailable).toBe(true);
    expect(result.content).toContain('JUDGMENT OF THE COURT');
    expect(headersOf(mockFetch.mock.calls[0]).Accept).toBe('application/xhtml+xml');
    expect(headersOf(mockFetch.mock.calls[1]).Accept).toBe('text/html');
  });

  it('falls back to English when the requested language has no content', async () => {
    mockFetch.mockImplementation((_url: string, init: { headers: Record<string, string> }) =>
      Promise.resolve(
        init.headers['Accept-Language'] === 'fra'
          ? new Response('not found', { status: 404 })
          : new Response(GDPR_XHTML, { status: 200 }),
      ),
    );

    const result = await makeService().fetchContent(
      '32016R0679',
      'FR',
      'html',
      createMockContext(),
    );

    expect(result.contentAvailable).toBe(true);
    expect(result.language).toBe('EN');
    expect(result.languageFallback).toContain('FR');
  });

  it('reports content unavailable (not an error) when no manifestation exists in any language', async () => {
    mockFetch.mockImplementation(() =>
      Promise.resolve(new Response('Resource not found.', { status: 404 })),
    );

    const result = await makeService().fetchContent(
      '39999R9999',
      'EN',
      'html',
      createMockContext(),
    );

    expect(result.contentAvailable).toBe(false);
    expect(result.content).toBe('');
    expect(result.unavailabilityReason).toBe('no_representation');
  });

  it('classifies a non-404 upstream response as an upstream failure', async () => {
    mockFetch.mockResolvedValue(new Response('service unavailable', { status: 503 }));

    const result = await makeService().fetchContent(
      '32016R0679',
      'EN',
      'html',
      createMockContext(),
    );

    expect(result.contentAvailable).toBe(false);
    expect(result.unavailabilityReason).toBe('upstream_failure');
  });

  it('rethrows a fetch failure after the request is cancelled instead of degrading it', async () => {
    const controller = new AbortController();
    mockFetch.mockImplementation(() => {
      controller.abort();
      return Promise.reject(new TypeError('fetch failed'));
    });

    await expect(
      makeService().fetchContent(
        '32016R0679',
        'EN',
        'html',
        createMockContext({ signal: controller.signal }),
      ),
    ).rejects.toThrow();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('retains an upstream failure across the requested-language and English fallback attempts', async () => {
    mockFetch.mockImplementation((_url: string, init: { headers: Record<string, string> }) =>
      Promise.resolve(
        init.headers['Accept-Language'] === 'fra'
          ? new Response('not found', { status: 404 })
          : new Response('service unavailable', { status: 503 }),
      ),
    );

    const result = await makeService().fetchContent(
      '32016R0679',
      'FR',
      'html',
      createMockContext(),
    );

    expect(result.contentAvailable).toBe(false);
    expect(result.unavailabilityReason).toBe('upstream_failure');
  });

  // --- Multi-part Formex 4 assembly for the xml format (issue #18) ---

  describe('multi-part Formex 4 assembly (xml, issue #18)', () => {
    it('follows a 300 index and assembles the sibling parts into the full act', async () => {
      mockFetch.mockImplementation(
        routeMultipart({
          '/DOC_1': () => new Response(FORMEX_DOC_1, { status: 200 }),
          '/DOC_2': () => new Response(FORMEX_DOC_2, { status: 200 }),
        }),
      );

      const result = await makeService().fetchContent(
        '32016R0679',
        'EN',
        'xml',
        createMockContext(),
      );

      expect(result.contentAvailable).toBe(true);
      expect(result.format).toBe('xml');
      // The Formex variant was negotiated on the initial (CELEX) request.
      expect(headersOf(mockFetch.mock.calls[0]).Accept).toBe('application/xml;type=fmx4');

      // The assembled body carries BOTH the DOC_1 notice header and the DOC_2 act
      // body — not just the <BIB.DOC> shell the single fetch used to return.
      const content = result.content;
      expect(content).toContain('<BIB.DOC>');
      expect(content).toContain('<ENACTING.TERMS>');
      expect(content).toContain('<ARTICLE IDENTIFIER="001">');
      expect(content).toContain('Subject-matter and objectives');

      // Wrapped as one well-formed document: a single prolog + one synthetic root,
      // parts in stream order (DOC_1 header before DOC_2 body).
      expect(content.startsWith('<?xml version="1.0"')).toBe(true);
      expect(content.match(/<\?xml/g)).toHaveLength(1);
      expect(content).toContain('<formex-multipart parts="2">');
      expect(content.indexOf('<BIB.DOC>')).toBeLessThan(content.indexOf('<ENACTING.TERMS>'));
    });

    it('orders parts by DOC sequence even when the index lists them out of order', async () => {
      // A 300 index that lists DOC_2 before DOC_1 — assembly must still emit the
      // notice header (DOC_1) before the act body (DOC_2).
      const reversedIndex =
        `<html><body> List of URI's:<ul>` +
        `<li title="item"><a href="${FORMEX_PART_URL_DOC_2}">DOC_2</a></li>` +
        `<li title="item"><a href="${FORMEX_PART_URL_DOC_1}">DOC_1</a></li>` +
        `</ul></body></html>`;
      mockFetch.mockImplementation(
        routeMultipart(
          {
            '/DOC_1': () => new Response(FORMEX_DOC_1, { status: 200 }),
            '/DOC_2': () => new Response(FORMEX_DOC_2, { status: 200 }),
          },
          reversedIndex,
        ),
      );

      const result = await makeService().fetchContent(
        '32016R0679',
        'EN',
        'xml',
        createMockContext(),
      );

      expect(result.contentAvailable).toBe(true);
      expect(result.content.indexOf('<BIB.DOC>')).toBeLessThan(
        result.content.indexOf('<ENACTING.TERMS>'),
      );
    });

    it('returns a single-part Formex act unchanged (200, no 300, no wrapper)', async () => {
      mockFetch.mockResolvedValue(new Response(FORMEX_SINGLE_PART_ACT, { status: 200 }));

      const result = await makeService().fetchContent(
        '32019R2065',
        'EN',
        'xml',
        createMockContext(),
      );

      expect(result.contentAvailable).toBe(true);
      expect(result.content).toBe(FORMEX_SINGLE_PART_ACT);
      expect(result.content).not.toContain('<formex-multipart');
      expect(headersOf(mockFetch.mock.calls[0]).Accept).toBe('application/xml;type=fmx4');
    });

    it('falls back to content_available: false (no throw) when a sibling part fails', async () => {
      mockFetch.mockImplementation(
        routeMultipart({
          '/DOC_1': () => new Response(FORMEX_DOC_1, { status: 200 }),
          '/DOC_2': () => new Response('gone', { status: 404 }),
        }),
      );

      const result = await makeService().fetchContent(
        '32016R0679',
        'EN',
        'xml',
        createMockContext(),
      );

      expect(result.contentAvailable).toBe(false);
      expect(result.content).toBe('');
      expect(result.unavailabilityReason).toBe('multipart_incomplete');
    });

    it('falls back to content_available: false when a 300 lists no discoverable parts', async () => {
      // A 300 body with no <a href> part links — assembly finds nothing to fetch.
      mockFetch.mockResolvedValue(
        new Response('<html><title>300 Multiple-Choice Response</title></html>', { status: 300 }),
      );

      const result = await makeService().fetchContent(
        '32016R0679',
        'EN',
        'xml',
        createMockContext(),
      );

      expect(result.contentAvailable).toBe(false);
      expect(result.unavailabilityReason).toBe('multipart_incomplete');
      expect(headersOf(mockFetch.mock.calls[0]).Accept).toBe('application/xml;type=fmx4');
    });

    it('serves the 300 assembly byte for byte: stream order, one prolog, the HTTP 300 note, no further request', async () => {
      mockFetch.mockImplementation(
        routeMultipart({
          '/DOC_1': () => new Response(FORMEX_DOC_1, { status: 200 }),
          '/DOC_2': () => new Response(FORMEX_DOC_2, { status: 200 }),
        }),
      );

      const result = await makeService().fetchContent(
        '32016R0679',
        'EN',
        'xml',
        createMockContext(),
      );

      const strip = (part: string) => part.replace(/^\s*<\?xml[^>]*\?>\s*/i, '').trim();
      expect(result.content).toBe(
        `<?xml version="1.0" encoding="UTF-8"?>
<!-- Assembled by eur-lex-mcp-server from multi-part Formex 4 streams (CELLAR returned HTTP 300 Multiple Choices). Each child is one part root, in stream order. -->
<formex-multipart parts="2">
${strip(FORMEX_DOC_1)}
${strip(FORMEX_DOC_2)}
</formex-multipart>`,
      );
      expect(mockFetch.mock.calls.map((call) => [call[0], headersOf(call).Accept])).toEqual([
        ['http://publications.europa.eu/resource/celex/32016R0679', 'application/xml;type=fmx4'],
        [FORMEX_PART_URL_DOC_1, 'application/xml;type=fmx4'],
        [FORMEX_PART_URL_DOC_2, 'application/xml;type=fmx4'],
      ]);
    });

    it('asks for nothing further after a non-404 Formex failure', async () => {
      mockFetch.mockImplementation(() =>
        Promise.resolve(new Response('service unavailable', { status: 503 })),
      );

      const result = await makeService().fetchContent(
        '32016R0679',
        'EN',
        'xml',
        createMockContext(),
      );

      expect(result.unavailabilityReason).toBe('upstream_failure');
      expect(mockFetch.mock.calls.map((call) => headersOf(call).Accept)).toEqual([
        'application/xml;type=fmx4',
      ]);
    });

    it('treats a sibling WAF challenge as multipart_incomplete without weakening the primary challenge error', async () => {
      mockFetch.mockImplementation(
        routeMultipart({
          '/DOC_1': () => new Response(FORMEX_DOC_1, { status: 200 }),
          '/DOC_2': () => new Response(AWS_WAF_CHALLENGE_HTML, { status: 200 }),
        }),
      );

      const result = await makeService().fetchContent(
        '32016R0679',
        'EN',
        'xml',
        createMockContext(),
      );

      expect(result.contentAvailable).toBe(false);
      expect(result.unavailabilityReason).toBe('multipart_incomplete');
    });
  });

  // --- Zipped Formex 4 packages for acts CELLAR serves no other way (#108) ---

  describe('zipped Formex 4 package (xml, #108)', () => {
    const FMX4 = 'application/xml;type=fmx4';
    const ZIP = 'application/zip;mtype=fmx4';
    const notFound = () => new Response('does not hold a content datastream', { status: 404 });

    /** Answer each `Accept` variant from its own factory; `fmx4` 404s unless given. */
    function routeFormex(zip: () => Response, fmx4: () => Response = notFound) {
      return (_url: string, init: { headers: Record<string, string> }) =>
        Promise.resolve(init.headers.Accept === ZIP ? zip() : fmx4());
    }
    const zipOf = (entries: ZipFixtureEntry[]) => () =>
      new Response(buildZip(entries), {
        status: 200,
        headers: { 'Content-Type': 'application/zip' },
      });
    const fetchXml = (language: 'EN' | 'FR' = 'EN', ctx = createMockContext()) =>
      makeService().fetchContent('32024R1689', language, 'xml', ctx);

    it('asks for the zipped package after the Formex variant 404s, and assembles it', async () => {
      mockFetch.mockImplementation(routeFormex(zipOf(actByActPackage())));

      const result = await fetchXml();

      expect(result.contentAvailable).toBe(true);
      expect(result.format).toBe('xml');
      expect(mockFetch.mock.calls.map((call) => headersOf(call).Accept)).toEqual([FMX4, ZIP]);
      expect(headersOf(mockFetch.mock.calls[1])['Accept-Language']).toBe('eng');
    });

    it('wraps the manifest, then each part it names, in manifest order, leaving the toc out', async () => {
      // Stored act-first, as 32023R2854 is: entry order is not publication order.
      const [toc, manifest, act, annex] = actByActPackage();
      mockFetch.mockImplementation(routeFormex(zipOf([annex!, act!, toc!, manifest!])));

      const { content } = await fetchXml();

      const strip = (part: string) => part.replace(/^\s*<\?xml[^>]*\?>\s*/i, '').trim();
      expect(content).toBe(
        `<?xml version="1.0" encoding="UTF-8"?>
<!-- Assembled by eur-lex-mcp-server from a zipped Formex 4 package (application/zip;mtype=fmx4). The first child is the package manifest, followed by each part it names, in manifest order. -->
<formex-multipart parts="3">
${strip(PACKAGE_MANIFEST)}
${strip(PACKAGE_ACT)}
${strip(PACKAGE_ANNEX)}
</formex-multipart>`,
      );
      expect(content).not.toContain(strip(PACKAGE_TOC));
      // The assembled act outlines like any Formex body.
      const headings = parseActStructure(content, 'xml', 'EN');
      expect(headings.map((h) => h.label)).toEqual([
        'CHAPTER I',
        'Article 1',
        'Article 2',
        'ANNEX I',
      ]);
    });

    it('reads the older package naming (*.doc.xml manifest, no toc)', async () => {
      mockFetch.mockImplementation(
        routeFormex(
          zipOf([
            { name: 'L_2022277EN.01000101.xml', content: PACKAGE_ACT },
            { name: 'L_2022277EN.01000101.doc.xml', content: LEGACY_PACKAGE_MANIFEST },
          ]),
        ),
      );

      const result = await fetchXml();

      expect(result.contentAvailable).toBe(true);
      expect(result.content).toContain('<formex-multipart parts="2">');
      expect(result.content.indexOf('<DOC>')).toBeLessThan(result.content.indexOf('<ACT>'));
    });

    it('serves an assembled package from the body cache on the next call', async () => {
      mockFetch.mockImplementation(routeFormex(zipOf(actByActPackage())));
      const service = makeService();

      const first = await service.fetchContent('32024R1689', 'EN', 'xml', createMockContext());
      const second = await service.fetchContent('32024R1689', 'EN', 'xml', createMockContext());

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(second).toEqual(first);
    });

    it('assembles the requested language’s package without an English fallback', async () => {
      mockFetch.mockImplementation(routeFormex(zipOf(actByActPackage())));

      const result = await fetchXml('FR');

      expect(result.language).toBe('FR');
      expect(result.languageFallback).toBeUndefined();
      expect(mockFetch.mock.calls.map((call) => headersOf(call)['Accept-Language'])).toEqual([
        'fra',
        'fra',
      ]);
    });

    it('falls back to the English package when the requested language has none', async () => {
      mockFetch.mockImplementation((_url: string, init: { headers: Record<string, string> }) =>
        Promise.resolve(
          init.headers.Accept === ZIP && init.headers['Accept-Language'] === 'eng'
            ? zipOf(actByActPackage())()
            : notFound(),
        ),
      );

      const result = await fetchXml('FR');

      expect(result.contentAvailable).toBe(true);
      expect(result.language).toBe('EN');
      expect(result.languageFallback).toContain('FR');
      expect(mockFetch).toHaveBeenCalledTimes(4);
    });

    it('stays no_representation when the package 404s too (31995L0046)', async () => {
      mockFetch.mockImplementation(routeFormex(notFound));

      const result = await makeService().fetchContent(
        '31995L0046',
        'EN',
        'xml',
        createMockContext(),
      );

      expect(result.contentAvailable).toBe(false);
      expect(result.unavailabilityReason).toBe('no_representation');
      expect(mockFetch.mock.calls.map((call) => headersOf(call).Accept)).toEqual([FMX4, ZIP]);
    });

    it('never asks for the package on the html path', async () => {
      mockFetch.mockImplementation(() => Promise.resolve(notFound()));

      await makeService().fetchContent('31995L0046', 'EN', 'html', createMockContext());

      expect(mockFetch.mock.calls.map((call) => headersOf(call).Accept)).toEqual([
        'application/xhtml+xml',
        'text/html',
      ]);
    });

    it('classifies a failing package request as upstream_failure', async () => {
      mockFetch.mockImplementation(routeFormex(() => new Response('bad gateway', { status: 502 })));

      const result = await fetchXml();

      expect(result.unavailabilityReason).toBe('upstream_failure');
    });

    it.each<[string, () => Response]>([
      [
        'a zip with no manifest',
        zipOf(
          actByActPackage({ 'L_202401689EN.doc.fmx.xml': { name: 'notes.txt', content: 'x' } }),
        ),
      ],
      [
        'a manifest naming a part the archive lacks',
        zipOf(
          actByActPackage({
            'L_202401689EN.012401.fmx.xml': { name: 'L_202401689EN.099901.fmx.xml', content: 'x' },
          }),
        ),
      ],
      [
        'a non-zip 200 body',
        () => new Response(`<html><body>${'Not a package. '.repeat(20)}</body></html>`),
      ],
      [
        'a declared uncompressed total over the cap',
        zipOf(
          actByActPackage({
            'L_202401689EN.012401.fmx.xml': {
              name: 'L_202401689EN.012401.fmx.xml',
              content: PACKAGE_ANNEX,
              declaredSize: 40 * 1024 * 1024,
            },
          }),
        ),
      ],
      ['an empty 200 body', () => new Response('')],
      [
        'a part whose data fails its CRC',
        zipOf(
          actByActPackage({
            'L_202401689EN.000101.fmx.xml': {
              name: 'L_202401689EN.000101.fmx.xml',
              content: PACKAGE_ACT,
              declaredCrc: 0x1234_5678,
            },
          }),
        ),
      ],
    ])('yields multipart_incomplete, never a throw, for %s', async (_case, zip) => {
      mockFetch.mockImplementation(routeFormex(zip));

      const result = await fetchXml();

      expect(result.contentAvailable).toBe(false);
      expect(result.content).toBe('');
      expect(result.unavailabilityReason).toBe('multipart_incomplete');
    });

    it('stores no entry for a package that did not assemble', async () => {
      let packageBody: () => Response = () => new Response('not a zip, and long enough to count');
      mockFetch.mockImplementation(routeFormex(() => packageBody()));
      const service = makeService();
      await service.fetchContent('32024R1689', 'EN', 'xml', createMockContext());

      packageBody = zipOf(actByActPackage());
      const second = await service.fetchContent('32024R1689', 'EN', 'xml', createMockContext());

      expect(second.contentAvailable).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(4);
    });

    it.each([200, 403])(
      'refuses a WAF challenge answering the package request (HTTP %i) as content_challenge',
      async (status) => {
        mockFetch.mockImplementation(
          routeFormex(() => new Response(AWS_WAF_CHALLENGE_HTML, { status })),
        );

        await expect(fetchXml()).rejects.toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'content_challenge' },
        });
      },
    );

    it('rethrows a cancellation during the package request instead of degrading it', async () => {
      const controller = new AbortController();
      mockFetch.mockImplementation((_url: string, init: { headers: Record<string, string> }) => {
        if (init.headers.Accept === FMX4) return Promise.resolve(notFound());
        controller.abort();
        return Promise.reject(new TypeError('fetch failed'));
      });

      await expect(
        fetchXml('EN', createMockContext({ signal: controller.signal })),
      ).rejects.toThrow();
    });

    it('serves a single-file manifest-less zipped Formex package unwrapped, cached, in 2 requests (#284)', async () => {
      const xml =
        '<?xml version="1.0" encoding="UTF-8"?><JUDGMENT><CONTENTS.JUDGMENT><NP.ECR IDENTIFIER="NP0001"><NO.P>1</NO.P><TXT>Single-file case-law judgment body from zip.</TXT></NP.ECR></CONTENTS.JUDGMENT></JUDGMENT>';
      mockFetch.mockImplementation(
        routeFormex(
          zipOf([
            {
              name: 'ECR_62021CJ0340_EN_01.xml',
              content: xml,
              method: 'deflated',
              dataDescriptor: true,
            },
          ]),
        ),
      );
      const service = makeService();

      const first = await service.fetchContent('62021CJ0340', 'EN', 'xml', createMockContext());
      const second = await service.fetchContent('62021CJ0340', 'EN', 'xml', createMockContext());

      expect(first.contentAvailable).toBe(true);
      expect(first.content).toBe(xml);
      expect(first.content).not.toContain('<formex-multipart');
      expect(first.content).not.toContain('package manifest');
      expect(mockFetch.mock.calls.map((call) => headersOf(call).Accept)).toEqual([FMX4, ZIP]);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(second).toEqual(first);
    });

    it.each<[string, ZipFixtureEntry[]]>([
      ['an empty zip', []],
      ['a single non-XML entry', [{ name: 'readme.txt', content: 'notes' }]],
      [
        'a single *.toc.fmx.xml entry',
        [{ name: 'L_202401689EN.toc.fmx.xml', content: PACKAGE_TOC }],
      ],
      [
        'a single whitespace-only .xml entry',
        [{ name: 'ECR_62021CJ0340_EN_01.xml', content: '  \n' }],
      ],
      [
        'two .xml entries with no manifest',
        [
          { name: 'ECR_62021CJ0340_EN_01.xml', content: '<JUDGMENT/>' },
          { name: 'ECR_62021CJ0340_EN_02.xml', content: '<JUDGMENT/>' },
        ],
      ],
    ])('yields multipart_incomplete for manifest-less %s (#284)', async (_case, entries) => {
      mockFetch.mockImplementation(routeFormex(zipOf(entries)));

      const result = await makeService().fetchContent(
        '62021CJ0340',
        'EN',
        'xml',
        createMockContext(),
      );

      expect(result.contentAvailable).toBe(false);
      expect(result.unavailabilityReason).toBe('multipart_incomplete');
    });
  });

  // --- Markdown: fetch HTML over the wire, convert server-side (issue #13) ---

  it('fetches HTML and returns server-converted Markdown when format is "markdown"', async () => {
    mockFetch.mockResolvedValue(new Response(ACT_XHTML, { status: 200 }));

    const result = await makeService().fetchContent(
      '32016R0679',
      'EN',
      'markdown',
      createMockContext(),
    );

    expect(result.contentAvailable).toBe(true);
    expect(result.format).toBe('markdown');
    // Markdown is derived from HTML — the wire request negotiates xhtml, never a markdown media type.
    expect(headersOf(mockFetch.mock.calls[0]).Accept).toBe('application/xhtml+xml');
    // Recital flattened to inline-marked text; genuine data table → GFM; no raw HTML.
    expect(result.content).toContain('(1) The protection of natural persons');
    expect(result.content).toMatch(/\|\s*CN code\s*\|\s*Description\s*\|/);
    expect(result.content).not.toMatch(/<table|<td|<div/i);
    // Its headings ride along, read against the wire HTML (#106).
    expect(result.headings).toEqual(parseActStructure(result.content, 'markdown', 'EN', ACT_XHTML));
  });

  it('lists headings only behind an available Markdown body (#106)', async () => {
    mockFetch.mockImplementation(() => Promise.resolve(new Response(ACT_XHTML, { status: 200 })));
    const service = makeService();
    const html = await service.fetchContent('32016R0679', 'EN', 'html', createMockContext());
    expect(html.content).toBe(ACT_XHTML);
    expect(html.headings).toBeUndefined();

    mockFetch.mockImplementation(() => Promise.resolve(new Response('not found', { status: 404 })));
    const missing = await service.fetchContent('32013R0575', 'EN', 'markdown', createMockContext());
    expect(missing.contentAvailable).toBe(false);
    expect(missing.headings).toBeUndefined();
  });

  it('renders Markdown from the English fallback body when the requested language is unavailable', async () => {
    mockFetch.mockImplementation((_url: string, init: { headers: Record<string, string> }) =>
      Promise.resolve(
        init.headers['Accept-Language'] === 'fra'
          ? new Response('not found', { status: 404 })
          : new Response(ACT_XHTML, { status: 200 }),
      ),
    );

    const result = await makeService().fetchContent(
      '32016R0679',
      'FR',
      'markdown',
      createMockContext(),
    );

    expect(result.contentAvailable).toBe(true);
    expect(result.language).toBe('EN');
    expect(result.format).toBe('markdown');
    expect(result.languageFallback).toContain('FR');
    expect(result.content).toContain('(1) The protection of natural persons');
    expect(result.headings).toEqual(parseActStructure(result.content, 'markdown', 'EN', ACT_XHTML));
  });

  // --- The body cache: one fetch and one conversion per act, language, and format (#127, #129) ---

  describe('body cache (#127, #129)', () => {
    const serve = (body: string, status = 200) =>
      mockFetch.mockImplementation(() => Promise.resolve(new Response(body, { status })));
    const WIRE: Record<ContentFormat, string> = {
      html: ACT_XHTML,
      markdown: ACT_XHTML,
      xml: FORMEX_SINGLE_PART_ACT,
    };

    afterEach(() => {
      vi.useRealTimers();
    });

    it.each(['html', 'xml', 'markdown'] as const)(
      'serves a second %s call for the same act and language without a request',
      async (format) => {
        serve(WIRE[format]);
        const service = makeService();
        const first = await service.fetchContent('32016R0679', 'EN', format, createMockContext());
        expect(mockFetch).toHaveBeenCalledTimes(1);

        const translate = vi.spyOn(NodeHtmlMarkdown.prototype, 'translate');
        const second = await service.fetchContent('32016R0679', 'EN', format, createMockContext());
        expect(translate).not.toHaveBeenCalled();
        translate.mockRestore();

        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(second).toEqual(first);
        expect(second.content.length).toBe(first.content.length);
      },
    );

    it('keys the cache by format and by requested language', async () => {
      serve(ACT_XHTML);
      const service = makeService();
      await service.fetchContent('32016R0679', 'EN', 'html', createMockContext());
      await service.fetchContent('32016R0679', 'EN', 'markdown', createMockContext());
      await service.fetchContent('32016R0679', 'DE', 'html', createMockContext());
      await service.fetchContent('32013R0575', 'EN', 'html', createMockContext());
      expect(mockFetch).toHaveBeenCalledTimes(4);
    });

    it('holds an English fallback under the requested language, note included', async () => {
      mockFetch.mockImplementation((_url: string, init: { headers: Record<string, string> }) =>
        Promise.resolve(
          init.headers['Accept-Language'] === 'fra'
            ? new Response('not found', { status: 404 })
            : new Response(ACT_XHTML, { status: 200 }),
        ),
      );
      const service = makeService();
      const first = await service.fetchContent('32016R0679', 'FR', 'markdown', createMockContext());
      const requests = mockFetch.mock.calls.length;
      const second = await service.fetchContent(
        '32016R0679',
        'FR',
        'markdown',
        createMockContext(),
      );

      expect(mockFetch).toHaveBeenCalledTimes(requests);
      expect(second).toEqual(first);
      expect(second.language).toBe('EN');
      expect(second.languageFallback).toContain('FR');
    });

    it('returns Markdown with its heading list read against the source HTML, not the HTML', async () => {
      serve(AMENDING_HTML);
      const result = await makeService().fetchContent(
        '32015R2120',
        'EN',
        'markdown',
        createMockContext(),
      );

      expect(result.content).toBe(htmlToMarkdown(AMENDING_HTML));
      // The #106 verdicts: the quoted headings the Markdown alone cannot tell apart are gone.
      expect(result.headings).toEqual(
        parseActStructure(result.content, 'markdown', 'EN', AMENDING_HTML),
      );
      expect(result.headings).not.toEqual(parseActStructure(result.content, 'markdown', 'EN'));
      expect(result).not.toHaveProperty('sourceHtml');
    });

    it.each([
      ['EN', GDPR_ARTICLE_99_EN, 'This Regulation shall be binding'],
      ['DE', GDPR_ARTICLE_99_DE, 'Diese Verordnung ist in allen'],
      ['FI', GDPR_ARTICLE_99_FI, 'Tämä asetus on kaikilta'],
      ['ET', GDPR_ARTICLE_99_ET, 'Käesolev määrus on tervikuna'],
      ['LV', GDPR_ARTICLE_99_LV, 'Šī regula uzliek'],
    ] as const)(
      'returns %s Markdown with where its enacting terms end, read against the source HTML (#153)',
      async (language, html, bindingFormula) => {
        serve(html);
        const result = await makeService().fetchContent(
          '32016R0679',
          language,
          'markdown',
          createMockContext(),
        );

        expect(result.boundaries).toEqual([result.content.indexOf(bindingFormula)]);
        // The line before it is Article 99's last paragraph, "It shall apply from 25 May 2018."
        const lastLine = result.content
          .slice(0, result.boundaries?.[0])
          .trimEnd()
          .split('\n')
          .at(-1);
        expect(lastLine).toContain('2018');
      },
    );

    it('returns a consolidated Markdown body with its final part and its trailing notes (#153)', async () => {
      serve(DRONES_CONSOLIDATED_HTML);
      const result = await makeService().fetchContent(
        '02019R0947-20250501',
        'EN',
        'markdown',
        createMockContext(),
      );

      expect(result.boundaries).toEqual([
        result.content.indexOf('This Regulation shall be binding'),
        result.content.indexOf('( 1 ) Commission Implementing Regulation'),
      ]);
    });

    it('returns no boundary for a Markdown body without final-part markup (#153)', async () => {
      serve(AMENDING_HTML);
      const result = await makeService().fetchContent(
        '32015R2120',
        'EN',
        'markdown',
        createMockContext(),
      );

      expect(result.boundaries).toEqual([]);
    });

    it('caches recital offsets after separating Word markers in Markdown (#320)', async () => {
      serve(
        '<p class="li ManualConsidrant"><span class="num"><span>(1)</span></span><span>The purpose.</span></p><p>Article 1</p><p>Scope</p>',
      );
      const service = makeService();
      const read = () => service.fetchContent('52021PC0206', 'EN', 'markdown', createMockContext());
      await read();
      const cached = await read();
      expect(cached.content).toBe('(1) The purpose.\n\nArticle 1\n\nScope');
      expect(cached.headings).toMatchObject([
        { label: 'Recital 1', offset: 0 },
        { label: 'Article 1', offset: 18 },
      ]);
    });

    it('reads a case-law Markdown body’s headings by the case-law parser, cached under its CELEX (#117)', async () => {
      serve(JUDGMENT_CONVEX_EN);
      const service = makeService();
      const judgment = await service.fetchContent(
        '62012CJ0131',
        'EN',
        'markdown',
        createMockContext(),
      );
      // The same wire body under a legislation CELEX is an act with no act headings.
      const act = await service.fetchContent('32016R0679', 'EN', 'markdown', createMockContext());
      const again = await service.fetchContent(
        '62012CJ0131',
        'EN',
        'markdown',
        createMockContext(),
      );

      expect(judgment.headings?.map((h) => [h.kind, h.label])).toEqual([
        ['heading', 'Legal context'],
        [
          'heading',
          'The dispute in the main proceedings and the questions referred for a preliminary ruling',
        ],
        ['heading', 'Consideration of the questions referred'],
        ['heading', 'Costs'],
        ['operative_part', 'Operative part'],
      ]);
      expect(judgment.headings).toEqual(
        parseDocumentStructure(
          '62012CJ0131',
          judgment.content,
          'markdown',
          'EN',
          JUDGMENT_CONVEX_EN,
        ),
      );
      expect(act.headings).toEqual([]);
      expect(again).toEqual(judgment);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('lists no headings behind an html or xml body', async () => {
      serve(ACT_XHTML);
      const html = await makeService().fetchContent(
        '32016R0679',
        'EN',
        'html',
        createMockContext(),
      );
      expect(html).not.toHaveProperty('headings');
      expect(html).not.toHaveProperty('boundaries');
    });

    it('keeps each caller’s boundaries apart from the cached entry (#153)', async () => {
      serve(DIRECTIVE_OJ_HTML);
      const service = makeService();
      const first = await service.fetchContent('32019L1937', 'EN', 'markdown', createMockContext());
      const pristine = structuredClone(first);
      expect(first.boundaries).toEqual([first.content.indexOf('Done at Strasbourg')]);

      first.boundaries?.splice(0, 1, 0, 1);

      const second = await service.fetchContent(
        '32019L1937',
        'EN',
        'markdown',
        createMockContext(),
      );
      expect(second).toEqual(pristine);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('keeps each caller’s result apart from the cached entry', async () => {
      serve(AMENDING_HTML);
      const service = makeService();
      const first = await service.fetchContent('32015R2120', 'EN', 'markdown', createMockContext());
      const pristine = structuredClone(first);

      first.content = '';
      first.language = 'DE';
      (first.headings ?? [])[0]!.label = 'Tampered';
      first.headings?.push({ kind: 'article', label: 'Article 99', number: '99', offset: 0 });

      const second = await service.fetchContent(
        '32015R2120',
        'EN',
        'markdown',
        createMockContext(),
      );
      expect(second).toEqual(pristine);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('caches case-law Markdown paragraphs and footnote boundaries, isolates caller mutations, and counts paragraphs in retainedChars (#280)', async () => {
      serve(JUDGMENT_CONVEX_EN);
      const service = makeService();
      const first = await service.fetchContent(
        '62012CJ0131',
        'EN',
        'markdown',
        createMockContext(),
      );
      const pristine = structuredClone(first);

      expect(first.paragraphs?.map((p) => p.number)).toEqual(['1', '3', '14', '100']);
      expect(first.rankedBoundaries?.length).toBeGreaterThan(0);

      // Mutate caller's copies; cached entry must stay intact.
      first.paragraphs![0]!.label = 'Tampered';
      first.paragraphs?.push({
        kind: 'paragraph',
        label: 'Paragraph 999',
        number: '999',
        offset: 0,
      });
      first.rankedBoundaries?.splice(0, 1, { offset: 0, rank: 1 });

      const second = await service.fetchContent(
        '62012CJ0131',
        'EN',
        'markdown',
        createMockContext(),
      );
      expect(second).toEqual(pristine);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Case-law paging also needs the HTML landmarks (#303).
      const asHtml = await service.fetchContent('62012CJ0131', 'EN', 'html', createMockContext());
      expect(asHtml.paragraphs?.map((p) => p.number)).toEqual(['1', '3', '14', '100']);
      expect(asHtml.rankedBoundaries?.length).toBeGreaterThan(0);
      asHtml.paragraphs?.pop();
      const htmlAgain = await service.fetchContent(
        '62012CJ0131',
        'EN',
        'html',
        createMockContext(),
      );
      expect(htmlAgain.paragraphs).toHaveLength(4);
      expect(mockFetch).toHaveBeenCalledTimes(2);

      // retainedChars includes paragraph strings: a body just below 16M chars whose
      // paragraph labels push it over 16M must not be stored in the cache.
      const paraCount = 50;
      const paraRows = Array.from(
        { length: paraCount },
        (_, i) =>
          `<table><tr><td><p class="coj-count" id="point${i + 1}">${i + 1}</p></td><td><p class="coj-normal">Para ${i + 1} body.</p></td></tr></table>`,
      ).join('\n');
      const filler = 'x'.repeat(15_998_800);
      const bigHtml = `<html><body>${paraRows}<p>${filler}</p></body></html>`;
      serve(bigHtml);
      const bigService = makeService();
      const bigFirst = await bigService.fetchContent(
        '62021CJ0999',
        'EN',
        'markdown',
        createMockContext(),
      );
      expect(bigFirst.content.length).toBeLessThan(16_000_000);
      expect(bigFirst.paragraphs?.length).toBe(paraCount);
      // Paragraph label+number chars (~600+) plus content (~15,999,800+) exceed 16,000,000,
      // so the entry is skipped and a second fetch hits mockFetch again.
      const paragraphChars = (bigFirst.paragraphs ?? []).reduce(
        (sum, p) => sum + p.label.length + p.number.length,
        0,
      );
      expect(bigFirst.content.length + paragraphChars).toBeGreaterThan(16_000_000);
      const callsAfterFirst = mockFetch.mock.calls.length;
      await bigService.fetchContent('62021CJ0999', 'EN', 'markdown', createMockContext());
      expect(mockFetch.mock.calls.length).toBe(callsAfterFirst + 1);
    }, 30_000);

    it('stores no entry for an unavailable body', async () => {
      serve('not found', 404);
      const service = makeService();
      const missing = await service.fetchContent('32016R0679', 'EN', 'html', createMockContext());
      expect(missing.contentAvailable).toBe(false);

      serve(ACT_XHTML);
      const found = await service.fetchContent('32016R0679', 'EN', 'html', createMockContext());
      expect(found.contentAvailable).toBe(true);
      expect(mockFetch.mock.calls.length).toBeGreaterThan(1);
    });

    it('stores no entry for a challenged call', async () => {
      serve(AWS_WAF_CHALLENGE_HTML);
      const service = makeService();
      await expect(
        service.fetchContent('32016R0679', 'EN', 'html', createMockContext()),
      ).rejects.toThrow(/bot-challenge/i);

      serve(ACT_XHTML);
      const found = await service.fetchContent('32016R0679', 'EN', 'html', createMockContext());
      expect(found.contentAvailable).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('rethrows a cancellation during the fetch, with no retry and no fallback request', async () => {
      const controller = new AbortController();
      mockFetch.mockImplementation(() => {
        controller.abort();
        return Promise.reject(new TypeError('fetch failed'));
      });
      const service = makeService();
      await expect(
        service.fetchContent(
          '32016R0679',
          'FR',
          'markdown',
          createMockContext({ signal: controller.signal }),
        ),
      ).rejects.toThrow('fetch failed');
      // Degraded to unavailable, the call would have gone on to the text/html variant and English.
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it('stores no entry for a call cancelled after its body arrived', async () => {
      const controller = new AbortController();
      mockFetch.mockImplementation(() => {
        controller.abort();
        return Promise.resolve(new Response(ACT_XHTML, { status: 200 }));
      });
      const service = makeService();
      await service.fetchContent(
        '32016R0679',
        'EN',
        'html',
        createMockContext({ signal: controller.signal }),
      );
      await service.fetchContent('32016R0679', 'EN', 'html', createMockContext());
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('runs two cold calls as two fetches, each under its own caller’s signal', async () => {
      const release: (() => void)[] = [];
      mockFetch.mockImplementation(
        (_url: string, init: { signal: AbortSignal }) =>
          new Promise<Response>((resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(init.signal.reason));
            release.push(() => resolve(new Response(ACT_XHTML, { status: 200 })));
          }),
      );
      const service = makeService();
      const cancelled = new AbortController();
      const kept = new AbortController();
      const first = service.fetchContent(
        '32016R0679',
        'EN',
        'markdown',
        createMockContext({ signal: cancelled.signal }),
      );
      const second = service.fetchContent(
        '32016R0679',
        'EN',
        'markdown',
        createMockContext({ signal: kept.signal }),
      );
      await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));

      cancelled.abort();
      await expect(first).rejects.toThrow();
      for (const resolve of release) resolve();
      const result = await second;

      expect(result.contentAvailable).toBe(true);
      expect(kept.signal.aborted).toBe(false);
      const [a, b] = mockFetch.mock.calls.map(
        (call) => (call[1] as { signal: AbortSignal }).signal,
      );
      expect(a).not.toBe(b);
      expect(a?.aborted).toBe(true);
      expect(b?.aborted).toBe(false);

      // The completed call's entry serves the next caller.
      await service.fetchContent('32016R0679', 'EN', 'markdown', createMockContext());
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('expires an entry after one hour', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-09-26T00:00:00Z'));
      serve(ACT_XHTML);
      const service = makeService();
      await service.fetchContent('32016R0679', 'EN', 'html', createMockContext());

      vi.setSystemTime(new Date('2026-09-26T00:59:59Z'));
      await service.fetchContent('32016R0679', 'EN', 'html', createMockContext());
      expect(mockFetch).toHaveBeenCalledTimes(1);

      vi.setSystemTime(new Date('2026-09-26T01:00:01Z'));
      await service.fetchContent('32016R0679', 'EN', 'html', createMockContext());
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    /** An html body of `chars` characters, one per CELEX, served by URL. */
    const serveSized = (sizes: Record<string, number>) =>
      mockFetch.mockImplementation((url: string) => {
        const celex = decodeURIComponent(url.split('/').at(-1) ?? '');
        return Promise.resolve(new Response('a'.repeat(sizes[celex] ?? 0), { status: 200 }));
      });

    it('evicts the least recently used entry to keep retained characters within 16 million', async () => {
      serveSized({ '32016R0679': 7_000_000, '32019R0876': 7_000_000, '32024R1689': 7_000_000 });
      const service = makeService();
      const get = (celex: string) => service.fetchContent(celex, 'EN', 'html', createMockContext());
      await get('32016R0679');
      await get('32019R0876');
      await get('32016R0679'); // a hit, and now the most recently used
      expect(mockFetch).toHaveBeenCalledTimes(2);

      await get('32024R1689'); // 21 million characters: 32019R0876 goes
      expect(mockFetch).toHaveBeenCalledTimes(3);
      await get('32016R0679');
      await get('32024R1689');
      expect(mockFetch).toHaveBeenCalledTimes(3);
      await get('32019R0876');
      expect(mockFetch).toHaveBeenCalledTimes(4);
    });

    it('stores no entry over the cap, and keeps the entries it holds', async () => {
      serveSized({ '32016R0679': 1_000, '02013R0575-20240709': 16_000_001 });
      const service = makeService();
      const get = (celex: string) => service.fetchContent(celex, 'EN', 'html', createMockContext());
      await get('32016R0679');
      const huge = await get('02013R0575-20240709');
      expect(huge.content.length).toBe(16_000_001);

      await get('02013R0575-20240709');
      await get('32016R0679');
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });
  });

  // --- The bug: an AWS WAF challenge must NEVER be reported as content (issue #16) ---

  it('detects the AWS WAF challenge stub and raises content_unavailable instead of returning it', async () => {
    mockFetch.mockResolvedValue(new Response(AWS_WAF_CHALLENGE_HTML, { status: 200 }));

    await expect(
      makeService().fetchContent('32016R0679', 'EN', 'html', createMockContext()),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'content_challenge' },
    });
  });

  it('refuses the challenge even when served with a 2xx status (the original passthrough bug)', async () => {
    // The legacy endpoint returned the stub with HTTP 202, which is `response.ok`,
    // so it slipped past the old length check and was surfaced as the act text.
    mockFetch.mockResolvedValue(new Response(AWS_WAF_CHALLENGE_HTML, { status: 202 }));

    await expect(
      makeService().fetchContent('32016R0679', 'EN', 'html', createMockContext()),
    ).rejects.toThrow(/bot-challenge/i);
  });

  it('refuses the challenge when the WAF serves it with a non-2xx status', async () => {
    mockFetch.mockResolvedValue(new Response(AWS_WAF_CHALLENGE_HTML, { status: 403 }));

    await expect(
      makeService().fetchContent('32016R0679', 'EN', 'html', createMockContext()),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'content_challenge' },
    });
  });

  it('refuses the challenge before treating a 404 response as an absent representation', async () => {
    mockFetch.mockResolvedValue(new Response(AWS_WAF_CHALLENGE_HTML, { status: 404 }));

    await expect(
      makeService().fetchContent('32016R0679', 'EN', 'html', createMockContext()),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      data: { reason: 'content_challenge' },
    });
  });

  // --- #278: empty HTTP 202 throttling across HTML, Markdown, XML, zip package, and 300 parts ---

  describe('legislation summaries (#313)', () => {
    const WORK =
      'http://publications.europa.eu/resource/cellar/f8cbf7ae-568a-4ba0-9e77-b2f9d5de95c3';
    const SUMMARY_ACCEPT =
      'application/xhtml+xml;type=xhtml5, application/xhtml+xml;q=0.9, text/html;q=0.8';
    /** Excerpt of the English page of that summary (2026-12-29), the markup of the older ones. */
    const OLDER_PAGE = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd">
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>Refunds to non-EEC taxable persons</title><style type="text/css">ul.none { list-style: none; }</style></head>
<body>
   <p class="ti-main">Refunds to non-EEC taxable persons (13th VAT Directive)</p>
   <p class="ti-section">SUMMARY</p>
   <p class="normal">These refunds must not be made on more favourable conditions than those made to taxable persons established in the EEC.</p>
   <table border="1"><col width="50%"/><col width="50%"/><tbody>
      <tr><td valign="top"><p class="ti-col">Act</p></td><td valign="top"><p class="ti-col">Entry into force - Date of expiry</p></td></tr>
      <tr><td valign="top"><p class="cell">Directive No <a href="http://publications.europa.eu/resource/celex/31986L0560">86/560/EEC</a></p></td><td valign="top"><p class="cell">11.12.1986</p></td></tr>
   </tbody></table>
   <p class="lastmod">Last updated: 31.08.2006</p>
</body>
</html>`;

    /** CELLAR's negotiation: 404 unless the request names the media type the page is held as. */
    const holds = (mediaType: string, languages: readonly string[], page = OLDER_PAGE) =>
      mockFetch.mockImplementation((_url: string, init: { headers: Record<string, string> }) => {
        const { Accept = '', 'Accept-Language': language = '' } = init.headers;
        const accepted = Accept.split(',').map((range) => range.trim().replace(/;q=[\d.]+$/, ''));
        return Promise.resolve(
          accepted.includes(mediaType) && languages.includes(language)
            ? new Response(page, { headers: { 'Content-Type': `${mediaType};charset=UTF-8` } })
            : new Response('does not hold a content datastream', { status: 404 }),
        );
      });

    it.each(['application/xhtml+xml;type=xhtml5', 'application/xhtml+xml', 'text/html'])(
      'reads a summary held as %s in one request',
      async (mediaType) => {
        holds(mediaType, ['eng']);
        const result = await makeService().fetchSummary(
          WORK,
          'EN',
          'markdown',
          createMockContext(),
        );
        expect(result).toMatchObject({ contentAvailable: true, language: 'EN' });
        expect(result.languageFallback).toBeUndefined();
        for (const text of [
          'Refunds to non-EEC taxable persons (13th VAT Directive)',
          'These refunds must not be made on more favourable conditions',
          '| Act | Entry into force - Date of expiry |',
          '| Directive No [86/560/EEC](http://publications.europa.eu/resource/celex/31986L0560) | 11.12.1986 |',
          'Last updated: 31.08.2006',
        ])
          expect(result.content).toContain(text);
        expect(result.content).not.toMatch(/list-style|<\/?[a-z]/);
        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(headersOf(mockFetch.mock.calls[0]).Accept).toBe(SUMMARY_ACCEPT);
      },
    );

    it('falls back to English in a language an older summary lacks', async () => {
      holds('text/html', ['deu', 'eng', 'spa', 'fra']);
      const result = await makeService().fetchSummary(WORK, 'IT', 'html', createMockContext());
      expect(result).toMatchObject({
        contentAvailable: true,
        content: OLDER_PAGE,
        language: 'EN',
        languageFallback: 'Requested language IT unavailable; returned English content.',
      });
      expect(mockFetch.mock.calls.map((c) => headersOf(c)['Accept-Language'])).toEqual([
        'ita',
        'eng',
      ]);
    });

    it('refuses a challenge page served as text/html', async () => {
      holds('text/html', ['eng'], AWS_WAF_CHALLENGE_HTML);
      await expect(
        makeService().fetchSummary(WORK, 'EN', 'markdown', createMockContext()),
      ).rejects.toMatchObject({ data: { reason: 'content_challenge', workUri: WORK } });
    });
  });

  describe('empty HTTP 202 throttling (#278)', () => {
    const FMX4 = 'application/xml;type=fmx4';
    const ZIP = 'application/zip;mtype=fmx4';

    it('characterization: preserves non-empty HTTP 202 valid HTML, XML, and zipped Formex packages', async () => {
      mockFetch.mockResolvedValueOnce(new Response(GDPR_XHTML, { status: 202 }));
      const htmlRes = await makeService().fetchContent(
        '32016R0679',
        'EN',
        'html',
        createMockContext(),
      );
      expect(htmlRes.contentAvailable).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      mockFetch.mockResolvedValueOnce(new Response(FORMEX_SINGLE_PART_ACT, { status: 202 }));
      const xmlRes = await makeService().fetchContent(
        '32016R0679',
        'EN',
        'xml',
        createMockContext(),
      );
      expect(xmlRes.contentAvailable).toBe(true);
      expect(mockFetch).toHaveBeenCalledTimes(2);

      mockFetch.mockImplementation((_url: string, init: { headers: Record<string, string> }) =>
        Promise.resolve(
          init.headers.Accept === ZIP
            ? new Response(buildZip(actByActPackage()), {
                status: 202,
                headers: { 'Content-Type': 'application/zip' },
              })
            : new Response('not found', { status: 404 }),
        ),
      );
      const zipRes = await makeService().fetchContent(
        '32024R1689',
        'EN',
        'xml',
        createMockContext(),
      );
      expect(zipRes.contentAvailable).toBe(true);
      expect(zipRes.content).toContain('<formex-multipart');
    });

    it('characterization: optional PDF discovery degrades cleanly when CELLAR answers with empty HTTP 202', async () => {
      const legacyTableHtml = `${GDPR_XHTML.replace('</body>', '<p>&gt;TABLE&gt;</p></body>')}`;
      mockFetch.mockImplementation((_url: string, init: { headers: Record<string, string> }) => {
        if (init.headers.Accept?.includes('application/pdf')) {
          return Promise.resolve(
            new Response('', { status: 202, headers: { 'x-amzn-waf-action': 'challenge' } }),
          );
        }
        return Promise.resolve(new Response(legacyTableHtml, { status: 200 }));
      });

      const result = await makeService().fetchContent(
        '32000L0060',
        'EN',
        'html',
        createMockContext(),
      );

      expect(result.contentAvailable).toBe(true);
      expect(result.contentOmissions).toEqual({ tables: 1 });
      expect(result.alternativeRepresentations).toBeUndefined();
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['html', 'bare empty 202', '', undefined],
      ['html', 'empty 202 with WAF header', '', { 'x-amzn-waf-action': 'challenge' }],
      ['markdown', 'whitespace-only 202', '  \r\n\t ', undefined],
      ['xml', 'empty 202', '', { 'x-amzn-waf-action': 'challenge' }],
    ] as const)(
      'fails primary %s (%s) immediately with content_challenge, status 202, retryable true, no variant/EN fallback, and no cache write',
      async (format, _label, body, headers) => {
        const service = makeService();
        mockFetch.mockResolvedValueOnce(
          new Response(body, headers ? { status: 202, headers } : { status: 202 }),
        );

        await expect(
          service.fetchContent('32016R0679', 'FR', format, createMockContext()),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: {
            celexNumber: '32016R0679',
            reason: 'content_challenge',
            status: 202,
            retryable: true,
            recovery: { hint: expect.stringMatching(/minute/i) },
          },
        });
        expect(mockFetch).toHaveBeenCalledTimes(1);
        expect(headersOf(mockFetch.mock.calls[0])['Accept-Language']).toBe('fra');

        // Nothing cached: next call fetches fresh and succeeds.
        const freshBody = format === 'xml' ? FORMEX_SINGLE_PART_ACT : GDPR_XHTML;
        mockFetch.mockResolvedValueOnce(new Response(freshBody, { status: 200 }));
        const next = await service.fetchContent('32016R0679', 'FR', format, createMockContext());
        expect(next.contentAvailable).toBe(true);
        expect(mockFetch).toHaveBeenCalledTimes(2);
      },
    );

    it.each([
      ['empty 202', ''],
      ['whitespace-only 202', '   \r\n  '],
    ])(
      'fails zipped Formex package (%s) immediately with content_challenge, status 202, no EN fallback, and no cache write',
      async (_label, body) => {
        const service = makeService();
        mockFetch.mockImplementation((_url: string, init: { headers: Record<string, string> }) =>
          Promise.resolve(
            init.headers.Accept === ZIP
              ? new Response(body, { status: 202, headers: { 'x-amzn-waf-action': 'challenge' } })
              : new Response('not found', { status: 404 }),
          ),
        );

        await expect(
          service.fetchContent('32024R1689', 'FR', 'xml', createMockContext()),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: {
            celexNumber: '32024R1689',
            reason: 'content_challenge',
            status: 202,
            retryable: true,
            recovery: { hint: expect.stringMatching(/minute/i) },
          },
        });
        expect(
          mockFetch.mock.calls.map((c) => [headersOf(c).Accept, headersOf(c)['Accept-Language']]),
        ).toEqual([
          [FMX4, 'fra'],
          [ZIP, 'fra'],
        ]);

        // Nothing cached: next call fetches fresh and succeeds.
        mockFetch.mockImplementation((_url: string, init: { headers: Record<string, string> }) =>
          Promise.resolve(
            init.headers.Accept === ZIP
              ? new Response(buildZip(actByActPackage()), { status: 200 })
              : new Response('not found', { status: 404 }),
          ),
        );
        const next = await service.fetchContent('32024R1689', 'FR', 'xml', createMockContext());
        expect(next.contentAvailable).toBe(true);
      },
    );

    it('fails Formex 300 multipart sibling part empty 202 immediately with content_challenge, status 202, no EN fallback, and no cache write', async () => {
      const service = makeService();
      mockFetch.mockImplementation((url: string) => {
        if (url.includes('/DOC_1'))
          return Promise.resolve(new Response(FORMEX_DOC_1, { status: 200 }));
        if (url.includes('/DOC_2')) {
          return Promise.resolve(
            new Response('', { status: 202, headers: { 'x-amzn-waf-action': 'challenge' } }),
          );
        }
        return Promise.resolve(new Response(FORMEX_MULTIPART_INDEX_300, { status: 300 }));
      });

      await expect(
        service.fetchContent('32016R0679', 'FR', 'xml', createMockContext()),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: {
          celexNumber: '32016R0679',
          reason: 'content_challenge',
          status: 202,
          retryable: true,
          recovery: { hint: expect.stringMatching(/minute/i) },
        },
      });
      // Exactly 3 GETs for FR (300 index + DOC_1 + DOC_2) — no EN fallback!
      expect(mockFetch).toHaveBeenCalledTimes(3);
      expect(mockFetch.mock.calls.every((c) => headersOf(c)['Accept-Language'] === 'fra')).toBe(
        true,
      );

      // Even when DOC_1 is 404 and DOC_2 is empty 202, throttle wins over multipart_incomplete.
      mockFetch.mockClear();
      mockFetch.mockImplementation((url: string) => {
        if (url.includes('/DOC_1'))
          return Promise.resolve(new Response('not found', { status: 404 }));
        if (url.includes('/DOC_2')) return Promise.resolve(new Response('   ', { status: 202 }));
        return Promise.resolve(new Response(FORMEX_MULTIPART_INDEX_300, { status: 300 }));
      });
      await expect(
        service.fetchContent('32016R0679', 'FR', 'xml', createMockContext()),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'content_challenge', status: 202, retryable: true },
      });
      expect(mockFetch).toHaveBeenCalledTimes(3);
    });
  });
});

/**
 * The one table of what a `language` input reads as before each field's own check
 * (#195, #231); eurlex_get_document and eurlex_browse_subjects tests prove only that
 * each field runs it.
 */
describe('normalizeLanguageCode', () => {
  it.each([
    ['fra', 'FR'],
    ['FRE', 'FR'],
    ['Deu', 'DE'],
    [' fra ', 'FR'],
    ['\tFRE\n', 'FR'],
    [' deu　', 'DE'],
    ['en', 'en'],
    [' en ', 'en'],
    ['EN\r\n', 'EN'],
    ['slo', 'slo'],
    [' slo ', 'slo'],
    ['xx', 'xx'],
    ['en-GB', 'en-GB'],
    ['', ''],
    ['   ', ''],
    ['\t\n', ''],
    ['e n', 'e n'],
    [' e n ', 'e n'],
    ['f ra', 'f ra'],
  ])('reads %j as %j', (value, expected) => {
    expect(normalizeLanguageCode(value)).toBe(expected);
  });
});

describe('identifiers notice parser and fetch (#296)', () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    mockFetch.mockReset();
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('parses real captured CELLAR XML notices including unencoded corrigendum IDENTIFIER and publications ELI normalization', () => {
    expect(parseIdentifiersNotice(NOTICE_XML_32026R2870)).toEqual({
      workUri: PARTIAL_ACTS.r2870.workUri,
      celexNumbers: ['32026R2870'],
      elis: [PARTIAL_ACTS.r2870.eli],
    });
    expect(parseIdentifiersNotice(NOTICE_XML_32026R2330)).toEqual({
      workUri: PARTIAL_ACTS.r2330.workUri,
      celexNumbers: ['32026R2330'],
      elis: [PARTIAL_ACTS.r2330.eli],
    });
    expect(parseIdentifiersNotice(NOTICE_XML_32026D2858)).toEqual({
      workUri: PARTIAL_ACTS.d2858.workUri,
      celexNumbers: ['32026D2858'],
      elis: [PARTIAL_ACTS.d2858.eli],
    });
    expect(parseIdentifiersNotice(NOTICE_XML_32016R0679R_01)).toEqual({
      workUri: PARTIAL_ACTS.corrigendumR01.workUri,
      celexNumbers: ['32016R0679R(01)'],
      elis: [PARTIAL_ACTS.corrigendumR01.eli],
    });
    expect(parseIdentifiersNotice(NOTICE_XML_62025CC0391_1)).toEqual({
      workUri: PARTIAL_ACTS.copy62025CC0391_1.workUri,
      celexNumbers: ['62025CC0391_1'],
      elis: [],
    });
    expect(parseIdentifiersNotice(NOTICE_XML_62012CJ0131_SUM)).toEqual({
      workUri: PARTIAL_ACTS.summary62012CJ0131_SUM.workUri,
      celexNumbers: ['62012CJ0131_SUM'],
      elis: [],
    });
  });

  it('falls back to percent-decoding <VALUE> when <IDENTIFIER> is absent on a CELEX entry', () => {
    const withoutIdentifier = NOTICE_XML_32016R0679R_01.replace(
      /<IDENTIFIER>32016R0679R\(01\)<\/IDENTIFIER>/,
      '',
    );
    expect(parseIdentifiersNotice(withoutIdentifier)?.celexNumbers).toEqual(['32016R0679R(01)']);
  });

  it('rejects malformed XML, non-identifier notices, and non-CELLAR or unsafe work URIs', () => {
    expect(parseIdentifiersNotice('not xml at all')).toBeUndefined();
    expect(
      parseIdentifiersNotice(
        '<NOTICE type="tree"><URI><TYPE>cellar</TYPE><VALUE>http://publications.europa.eu/resource/cellar/abc</VALUE></URI></NOTICE>',
      ),
    ).toBeUndefined();
    expect(parseIdentifiersNotice('<NOTICE type="identifier"></NOTICE>')).toBeUndefined();
    expect(
      parseIdentifiersNotice(
        '<NOTICE type="identifier"><URI><TYPE>cellar</TYPE><VALUE>http://evil.example/resource/cellar/abc</VALUE></URI></NOTICE>',
      ),
    ).toBeUndefined();
    expect(
      parseIdentifiersNotice(
        '<NOTICE type="identifier"><URI><TYPE>cellar</TYPE><VALUE>http://publications.europa.eu/resource/cellar/abc>bad</VALUE></URI></NOTICE>',
      ),
    ).toBeUndefined();
  });

  it('fetches /resource/celex/{ENCODED_CELEX} with Accept: application/xml;notice=identifiers and 10 s timeout (0 retries)', async () => {
    const service = makeService();
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    try {
      mockFetch.mockResolvedValueOnce(new Response(NOTICE_XML_32016R0679R_01, { status: 200 }));
      const res = await service.fetchIdentifiersNotice('32016R0679R(01)', createMockContext());

      expect(res).toEqual({
        kind: 'found',
        notice: {
          workUri: PARTIAL_ACTS.corrigendumR01.workUri,
          celexNumbers: ['32016R0679R(01)'],
          elis: [PARTIAL_ACTS.corrigendumR01.eli],
        },
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch.mock.calls[0]?.[0]).toBe(
        'http://publications.europa.eu/resource/celex/32016R0679R%2801%29',
      );
      expect(headersOf(mockFetch.mock.calls[0])).toEqual({
        Accept: 'application/xml;notice=identifiers',
      });
      expect(timeoutSpy).toHaveBeenCalledWith(10_000);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it('returns not_found when the returned notice does not list the requested CELEX', async () => {
    const service = makeService();
    mockFetch.mockResolvedValueOnce(new Response(NOTICE_XML_32026R2870, { status: 200 }));
    expect(await service.fetchIdentifiersNotice('32026R9999', createMockContext())).toEqual({
      kind: 'not_found',
    });
  });

  it('returns not_found on HTTP 404 with zero retries', async () => {
    const service = makeService();
    mockFetch.mockResolvedValueOnce(
      new Response("Resource [system 'celex' - id '32026R9999'] not found.", { status: 404 }),
    );
    expect(await service.fetchIdentifiersNotice('32026R9999', createMockContext())).toEqual({
      kind: 'not_found',
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['empty HTTP 202 throttle', async () => new Response('', { status: 202 })],
    ['whitespace HTTP 202 throttle', async () => new Response('  \r\n ', { status: 202 })],
    [
      'AWS WAF challenge HTML (200)',
      async () => new Response(AWS_WAF_CHALLENGE_HTML, { status: 200 }),
    ],
    ['HTTP 500 server error', async () => new Response('Internal Server Error', { status: 500 })],
    ['HTTP 503 service unavailable', async () => new Response('Unavailable', { status: 503 })],
    ['HTTP 403 forbidden', async () => new Response('Forbidden', { status: 403 })],
    [
      'per-call TimeoutError',
      async () => {
        throw new DOMException('Timed out', 'TimeoutError');
      },
    ],
    [
      'network error',
      async () => {
        throw new TypeError('fetch failed');
      },
    ],
    [
      'malformed XML body',
      async () => new Response('<html><body>Error</body></html>', { status: 200 }),
    ],
  ])('returns unchecked with 0 retries on %s', async (_label, respond) => {
    const service = makeService();
    mockFetch.mockImplementationOnce(respond);
    const res = await service.fetchIdentifiersNotice('32026R2870', createMockContext());
    expect(res).toEqual({ kind: 'unchecked', sentence: IDENTIFIERS_NOTICE_UNCHECKED });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('rethrows caller cancellation (ctx.signal.aborted) without degrading to unchecked', async () => {
    const service = makeService();
    const controller = new AbortController();
    mockFetch.mockImplementationOnce(() => {
      controller.abort(new DOMException('Caller cancelled', 'AbortError'));
      return Promise.reject(controller.signal.reason);
    });
    await expect(
      service.fetchIdentifiersNotice(
        '32026R2870',
        createMockContext({ signal: controller.signal }),
      ),
    ).rejects.toThrow('Caller cancelled');
  });

  it('fetchIdentifiersNoticeByWorkUri serves bare CELLAR work URIs and refuses non-CELLAR / sub-work / query URIs with zero fetches', async () => {
    const service = makeService();
    mockFetch.mockResolvedValueOnce(new Response(NOTICE_XML_32026R2870, { status: 200 }));
    const res = await service.fetchIdentifiersNoticeByWorkUri(
      PARTIAL_ACTS.r2870.workUri,
      createMockContext(),
    );
    expect(res).toEqual({
      kind: 'found',
      notice: {
        workUri: PARTIAL_ACTS.r2870.workUri,
        celexNumbers: ['32026R2870'],
        elis: [PARTIAL_ACTS.r2870.eli],
      },
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0]?.[0]).toBe(
      'http://publications.europa.eu/resource/cellar/b508fa82-fe71-11f1-b38b-01aa75ed71a1',
    );

    // Mismatched work URI in XML is rejected.
    mockFetch.mockResolvedValueOnce(new Response(NOTICE_XML_32026D2858, { status: 200 }));
    expect(
      await service.fetchIdentifiersNoticeByWorkUri(
        PARTIAL_ACTS.r2870.workUri,
        createMockContext(),
      ),
    ).toEqual({ kind: 'not_found' });

    // Non-CELLAR, sub-work, traversal, query, and fragment URIs make zero HTTP requests.
    mockFetch.mockClear();
    for (const bad of [
      'http://evil.example/resource/cellar/b508fa82-fe71-11f1-b38b-01aa75ed71a1',
      `${PARTIAL_ACTS.r2870.workUri}.0006`,
      `${PARTIAL_ACTS.r2870.workUri}/DOC_1`,
      'http://publications.europa.eu/resource/cellar/..',
      `${PARTIAL_ACTS.r2870.workUri}?foo=bar`,
      `${PARTIAL_ACTS.r2870.workUri}#frag`,
    ]) {
      expect(await service.fetchIdentifiersNoticeByWorkUri(bad, createMockContext())).toEqual({
        kind: 'not_found',
      });
    }
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    ['LF newlines', '\n'],
    ['CRLF newlines', '\r\n'],
  ])(
    'parseIdentifiersNotice scales linearly from 5k to 320k bytes (%s)',
    async (_label, eol) => {
      const makeXml = (targetBytes: number) => {
        const entry = `<SAMEAS><URI><VALUE>http://publications.europa.eu/resource/oj/L_202602870</VALUE><TYPE>oj</TYPE><IDENTIFIER>L_202602870</IDENTIFIER></URI></SAMEAS>${eol}`;
        const count = Math.max(1, Math.floor(targetBytes / entry.length));
        return `<?xml version="1.0" encoding="UTF-8"?>${eol}<NOTICE type="identifier">${eol}<URI><VALUE>${PARTIAL_ACTS.r2870.workUri}</VALUE><TYPE>cellar</TYPE></URI>${eol}${entry.repeat(count)}<SAMEAS><URI><VALUE>http://publications.europa.eu/resource/celex/32026R2870</VALUE><TYPE>celex</TYPE><IDENTIFIER>32026R2870</IDENTIFIER></URI></SAMEAS>${eol}</NOTICE>`;
      };
      const small = makeXml(5_000);
      const large = makeXml(320_000);
      expect(parseIdentifiersNotice(small)?.celexNumbers).toEqual(['32026R2870']);
      expect(parseIdentifiersNotice(large)?.celexNumbers).toEqual(['32026R2870']);
      const tSmall = await bestCpuMs(() => {
        for (let i = 0; i < 64; i++) parseIdentifiersNotice(small);
      }, 3);
      const tLarge = await bestCpuMs(() => parseIdentifiersNotice(large), 3);
      // 64x payload size against 64 runs of 5k should stay within ~4x (linear).
      expect(tLarge / tSmall).toBeLessThan(8);
    },
    CPU_TIMED_TEST_TIMEOUT_MS,
  );
});
