/**
 * @fileoverview eurlex_get_document on a body miss (#241): after a no_representation
 * miss, one query reads the languages CELLAR holds the served work in, returned as
 * available_languages and named in the closing note; every other outcome sends none.
 * Runs through the real CELLAR SPARQL and content services, with `fetch` stubbed for
 * both hosts, so the miss path, the SPARQL status mapping, and the call's shared
 * budget all run as in production. No test touches the live network.
 * @module tests/tools/eurlex-get-document.available-languages.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { pdfParser } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eurlex_get_document } from '@/mcp-server/tools/definitions/eurlex-get-document.tool.js';
import {
  getCellarSparqlService,
  initCellarSparqlService,
} from '@/services/cellar-sparql/cellar-sparql-service.js';
import { initEurLexContentService } from '@/services/eurlex-content/eurlex-content-service.js';
import { AWS_WAF_CHALLENGE_HTML } from '../fixtures/aws-waf-challenge.js';
import { isCorrigendaQuery } from '../fixtures/cellar-corrigenda.js';
import {
  CELLAR,
  isCaseLawFactsQuery,
  isResolutionQuery,
  resolutionRows,
} from '../fixtures/cellar-works.js';
import { AMENDING_HTML } from '../fixtures/eurlex-amending-act.js';
import { queryRoles, roles } from '../helpers/query-roles.js';

const SPARQL_ENDPOINT = 'http://cellar.test/sparql';
const CONTENT_HOST = 'http://content.test';
const AUTHORITY = 'http://publications.europa.eu/resource/authority/language/';
const CORRIGENDUM = '32016R0679R(01)';
const ORDER = '62019CO0078';

/** The works CELLAR holds the corrigendum and the order under; any other CELEX gets a fixture work. */
const WORKS: Record<string, string> = {
  '51988PC0188': `${CELLAR}1a5877b5-2b76-11e7-9412-01aa75ed71a1`,
  [CORRIGENDUM]: `${CELLAR}c0c14e1e-b043-11e6-aab7-01aa75ed71a1`,
  [ORDER]: `${CELLAR}8ed53580-aa00-11e9-9d01-01aa75ed71a1`,
};

/** The queries a legislative CELEX's metadata read sends (#109, #173, #180, #188, #242). */
const LEGISLATION_ROLES = roles(
  'resolution',
  'consolidation',
  'core',
  'citation',
  'agents',
  'legal_basis',
  'eurovoc',
  'procedures',
  'date_amendments',
  'corrigenda',
);

/** The queries a case-law CELEX's metadata read sends (#178). */
const CASE_LAW_ROLES = roles(
  'resolution',
  'consolidation',
  'core',
  'citation',
  'agents',
  'legal_basis',
  'eurovoc',
  'case_law_facts',
);

/** True for the expression-languages read of a served work. */
const isLanguagesQuery = (sparql: string) =>
  sparql.includes('SELECT DISTINCT ?lang ?manifestationType WHERE');

const results = (bindings: Record<string, { type: string; value: string }>[]) =>
  new Response(JSON.stringify({ head: { vars: [] }, results: { bindings } }), { status: 200 });

/** A languages answer: one row per authority code, in the order given. */
const languageRows = (...codes: string[]) =>
  results(codes.map((code) => ({ lang: { type: 'uri', value: `${AUTHORITY}${code}` } })));

/** The whole result of the corrigendum's default call on a no_representation miss, as today's code returns it. */
const MISS = {
  celex_number: CORRIGENDUM,
  work_uri: WORKS[CORRIGENDUM],
  content_mode: 'paged',
  content_available: false,
  content_status: 'unavailable',
  content_unavailability_reason: 'no_representation',
  has_more: false,
  language: 'EN',
  content_format: 'html',
};

describe('eurlex_get_document naming the languages a work is held in (#241)', () => {
  /** Every SPARQL query POSTed to CELLAR in the current test. */
  let sparql: string[];
  /** How the languages query is answered. */
  let answerLanguages: (init: RequestInit) => Promise<Response>;
  /** How the corrigenda query (#242), read beside the metadata, is answered. */
  let answerCorrigenda: (init: RequestInit) => Promise<Response>;
  /** How each content request is answered. */
  let answerContent: (init: RequestInit, url: string) => Response;

  const initServices = (sparqlQueryTimeoutMs = 5_000) => {
    const serverConfig = {
      cellarSparqlEndpoint: SPARQL_ENDPOINT,
      eurLexContentBaseUrl: CONTENT_HOST,
      sparqlQueryTimeoutMs,
      maxSparqlResults: 100,
    };
    initCellarSparqlService({} as AppConfig, {} as StorageService, serverConfig);
    // A fresh content service per test, so no body cache carries over.
    initEurLexContentService({} as AppConfig, {} as StorageService, serverConfig);
  };

  beforeEach(() => {
    sparql = [];
    answerLanguages = async () => languageRows('DEU', 'EST', 'HUN', 'ITA');
    answerCorrigenda = async () => results([]);
    answerContent = () => new Response('does not hold a content datastream', { status: 404 });
    initServices();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        if (url === SPARQL_ENDPOINT) {
          const query = String(init.body);
          sparql.push(query);
          if (isLanguagesQuery(query)) return answerLanguages(init);
          if (isCorrigendaQuery(query)) return answerCorrigenda(init);
          if (isResolutionQuery(query)) {
            return results(resolutionRows(query, (celex) => WORKS[celex] ?? `${CELLAR}${celex}`));
          }
          // The order's one procedure language, as CELLAR records it.
          if (isCaseLawFactsQuery(query)) {
            return results([
              {
                work: { type: 'uri', value: WORKS[ORDER] as string },
                fact: { type: 'literal', value: 'procedure_languages' },
                code: { type: 'uri', value: `${AUTHORITY}ITA` },
              },
            ]);
          }
          if (query.includes('cdm:work_has_resource-type')) {
            return results([{ ownCelex: { type: 'literal', value: 'full-replica' } }]);
          }
          return results([]);
        }
        if (url.startsWith(`${CONTENT_HOST}/resource/`) || url.startsWith(CELLAR))
          return answerContent(init, url);
        throw new Error(`unmocked fetch: ${url}`);
      }),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const call = async (args: Record<string, unknown>) => {
    const response = await runToolContract(eurlex_get_document, {
      celex_number: CORRIGENDUM,
      ...args,
    });
    expect(response.isError).toBeFalsy();
    const text = response.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    return {
      text,
      closing: text.split('\n').at(-1) ?? '',
      structured: response.structuredContent as Record<string, unknown>,
      result: eurlex_get_document.output.parse(response.structuredContent),
    };
  };
  const languagesQueries = () => sparql.filter(isLanguagesQuery);

  it('retains the original CELEX route for native content before PDF recovery', async () => {
    const urls: string[] = [];
    answerContent = (_init, url) => {
      urls.push(url);
      return new Response(AMENDING_HTML);
    };
    const { structured } = await call({ celex_number: '62013CC0613' });
    expect(structured.content_status).toBe('available');
    expect(urls).toEqual([`${CONTENT_HOST}/resource/celex/62013CC0613`]);
  });

  it('ends a stalled read at one body deadline without restarting for English', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const seen: string[] = [];
      answerContent = (init) => {
        seen.push(new Headers(init.headers).get('Accept-Language')!);
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1]));
              init.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
            },
          }),
        );
      };
      let settled: Awaited<ReturnType<typeof call>> | undefined;
      const pending = call({ language: 'fr' }).then((value) => {
        settled = value;
      });
      await vi.advanceTimersByTimeAsync(5000);
      expect(settled?.structured).toMatchObject({
        content_status: 'unavailable',
        content_unavailability_reason: 'upstream_failure',
      });
      expect(settled?.text).toContain('upstream_failure');
      expect(seen).toEqual(['fra']);
      await pending;
    } finally {
      vi.useRealTimers();
    }
  });

  describe('PDF alternatives and extraction (#306, #307)', () => {
    const item = `${CELLAR}5c835afb-2ec6-4577-bdf8-756d3d694eeb.0004.02/DOC_`;
    const args = { celex_number: '32026M12667', language: 'fra' };
    const streams = () =>
      new Response(
        `<ul>${[2, 1].map((id) => `<li title="item"><a href="${item}${id}">PDF</a><ul><li title="stream_name">part.pdf</li><li title="stream_order">${id}</li></ul></li>`).join('')}</ul>`,
        { status: 300 },
      );
    let reads: string[];
    const pdf = (text: string) =>
      new Response(text, { headers: { 'Content-Type': 'application/pdf;type=pdfa1b' } });
    let part: (url: string) => Response;
    beforeEach(() => {
      reads = [];
      vi.spyOn(pdfParser, 'extractText').mockImplementation(async (bytes) => {
        if (!(bytes instanceof Uint8Array)) throw new Error('Expected bytes');
        return { text: [new TextDecoder().decode(bytes)], totalPages: 1 };
      });
      part = (url) => pdf(url.endsWith('1') ? 'Article 1' : 'Statement');
      answerLanguages = async () =>
        results([
          { lang: { type: 'uri', value: `${AUTHORITY}FRA` } },
          ...['pdfa1b', 'docx'].map((value) => ({
            lang: { type: 'uri', value: `${AUTHORITY}ENG` },
            manifestationType: { type: 'literal', value },
          })),
        ]);
      answerContent = (init, url) => {
        const headers = new Headers(init.headers);
        if (url.startsWith(CELLAR)) {
          reads.push(url);
          return part(url);
        }
        if (
          headers.get('Accept')?.includes('type=pdfa1b') &&
          headers.get('Accept-Language') === 'eng'
        )
          return streams();
        return new Response(null, { status: 404 });
      };
    });
    afterEach(() => vi.restoreAllMocks());
    it('discovers PDFs at the resolved work on the configured content host', async () => {
      const urls: string[] = [];
      const answer = answerContent;
      answerContent = (init, url) => {
        if (
          new Headers(init.headers).get('Accept')?.includes('type=pdfa1b') &&
          !url.startsWith(item)
        ) {
          urls.push(url);
          if (url.includes('/resource/celex/')) return new Response(null, { status: 404 });
        }
        return answer(init, url);
      };
      const { structured, text } = await call({ celex_number: '51988PC0188' });
      expect(urls).toEqual([
        `${CONTENT_HOST}/resource/cellar/1a5877b5-2b76-11e7-9412-01aa75ed71a1`,
      ]);
      expect(structured.content).toBe('Article 1\n\nStatement');
      expect(text).toContain(`${item}1`);
    });
    it('propagates cancellation during a part read without starting another part', async () => {
      const controller = new AbortController();
      part = () => {
        const reason = new DOMException('Stopped PDF download', 'AbortError');
        controller.abort(reason);
        throw reason;
      };
      const result = await runToolContract(eurlex_get_document, args, {
        context: { signal: controller.signal },
      });
      expect(result.structuredContent).toMatchObject({ error: { code: -32011 } });
      expect(reads).toEqual([`${item}1`]);
    });
    it('accepts a CELLAR item redirect and refuses an unrelated target', async () => {
      let target = 'https://example.org/not-a-cellar-item';
      answerContent = (init, url) => {
        if (url === `${item}1`) return pdf('one');
        if (new Headers(init.headers).get('Accept')?.includes('type=pdfa1b')) {
          expect(init.redirect).toBe('manual');
          return new Response(null, { status: 303, headers: { Location: target } });
        }
        return new Response(null, { status: 404 });
      };
      const rejected = await call(args);
      expect(rejected.structured.alternative_representations).toBeUndefined();
      expect(rejected.structured.content_available).toBe(false);
      target = `${item}1`;
      expect((await call(args)).result.content).toBe('one');
    });
    it('returns ordered literal text, effective language and links across cached pages', async () => {
      const { structured, text } = await call({ ...args, limit: 9 });
      expect(structured).toMatchObject({
        content: 'Article 1',
        content_format: 'text',
        content_source: 'pdf',
        language: 'EN',
        requested_language: 'FR',
        has_more: true,
      });
      expect(text).toContain('~~~text\nArticle 1\n~~~');
      expect(text).toContain('columns');
      expect(text).toContain(`${item}2`);
      expect((await call({ ...args, offset: 9 })).result.content?.trim()).toBe('Statement');
      expect((await call({ ...args, offset: 999 })).result.has_more).toBe(false);
      expect((await call({ ...args, outline: true })).result.outline).toEqual([]);
      expect((await call({ ...args, select: 'Article 1' })).result.selection?.missed).toEqual([
        'Article 1',
      ]);
      expect(reads).toEqual([`${item}1`, `${item}2`]);
      expect(languagesQueries()).toHaveLength(1);
    });
    it('searches the joined PDF text with its notices, language and raw offsets', async () => {
      const { structured, text } = await call({ ...args, format: 'markdown', find: '1 statement' });
      expect(structured).toMatchObject({
        content_source: 'pdf',
        content_format: 'text',
        language: 'EN',
        requested_language: 'FR',
        matches_total: 1,
        matches: [{ offset: 8, excerpt: 'Article 1 Statement' }],
        has_more: false,
      });
      expect(text).toContain('Article 1 Statement');
      expect(text).toContain('columns');
      expect(text).toContain(`${item}2`);
      expect(text).toContain('Offset 8');
      expect(reads).toEqual([`${item}1`, `${item}2`]);
    });
    it('reports actual holdings and links without extracting for XML', async () => {
      const { structured, text } = await call({ ...args, format: 'xml' });
      expect(structured.alternative_representations).toEqual(
        [1, 2].map((n) => ({ format: 'pdf', language: 'EN', url: `${item}${n}` })),
      );
      expect(structured.notice).toContain('docx');
      expect(text).toContain('markdown');
      expect(text).not.toContain('format "html"');
      expect(reads).toEqual([]);
    });
    it('stops at the binary parser budget, retains links and never extracts an oversized part', async () => {
      part = () =>
        new Response('ignored', {
          headers: { 'Content-Type': 'application/pdf', 'Content-Length': '26214401' },
        });
      const { text, structured } = await call(args);
      expect(structured.content_available).toBe(false);
      expect(text).toContain('could not be read');
      expect(text).toContain('25 MiB');
      expect(structured.notice).toContain('25 MiB');
      expect(text).toContain(`${item}1`);
      expect(pdfParser.extractText).not.toHaveBeenCalled();
    });
    describe('across concurrent calls', () => {
      /** Lets every step that waits on nothing else finish. */
      const settle = () => new Promise((resolve) => setImmediate(resolve));
      const textOf = (bytes: unknown) => ({
        text: [new TextDecoder().decode(bytes as Uint8Array)],
        totalPages: 1,
      });

      it('extracts one file at a time', async () => {
        let open = 0;
        let most = 0;
        vi.mocked(pdfParser.extractText).mockImplementation(async (bytes) => {
          most = Math.max(most, ++open);
          await settle();
          open--;
          return textOf(bytes);
        });
        const answers = await Promise.all(
          ['32026M12667', '32026M12668', '32026M12669'].map((celex_number) =>
            call({ ...args, celex_number }),
          ),
        );
        for (const { structured } of answers)
          expect(structured.content).toBe('Article 1\n\nStatement');
        expect(pdfParser.extractText).toHaveBeenCalledTimes(6);
        expect(most).toBe(1);
      });

      it('goes on past a file that fails and skips one whose caller has gone', async () => {
        const first = Promise.withResolvers<never>();
        vi.mocked(pdfParser.extractText)
          .mockImplementationOnce(() => first.promise)
          .mockImplementation(async (bytes) => textOf(bytes));
        const failing = call(args);
        await vi.waitFor(() => expect(pdfParser.extractText).toHaveBeenCalledTimes(1));
        const controller = new AbortController();
        const leaving = runToolContract(
          eurlex_get_document,
          { ...args, celex_number: '32026M12668' },
          { context: { signal: controller.signal } },
        );
        await vi.waitFor(() => expect(reads).toHaveLength(2));
        const waiting = call({ ...args, celex_number: '32026M12669' });
        await vi.waitFor(() => expect(reads).toHaveLength(3));
        await settle();
        expect(pdfParser.extractText).toHaveBeenCalledTimes(1);
        controller.abort(new DOMException('Stopped', 'AbortError'));
        const leftBeforeRelease = await Promise.race([leaving, settle().then(() => undefined)]);
        expect(pdfParser.extractText).toHaveBeenCalledTimes(1);
        first.reject(
          new McpError(JsonRpcErrorCode.ValidationError, 'Failed to extract text from PDF', {
            reason: 'pdf_text_extract_failed',
          }),
        );
        expect((await failing).structured.notice).toContain('could not be read');
        expect((await leaving).structuredContent).toMatchObject({ error: { code: -32011 } });
        expect((await waiting).structured.content).toBe('Article 1\n\nStatement');
        expect(leftBeforeRelease?.structuredContent).toMatchObject({ error: { code: -32011 } });
        expect(leftBeforeRelease?.isError).toBe(true);
        // The failed file, then both files of the last call; none for the caller that left.
        expect(pdfParser.extractText).toHaveBeenCalledTimes(3);
      });
    });
    const page = (body: string, status: number) =>
      new Response(body, { status, headers: { 'Content-Type': 'text/html' } });
    const RETRY =
      'The text of the PDF could not be read because CELLAR did not return the file. Consult the linked PDF, or call again to retry.';
    const UNREADABLE = 'The text of the PDF could not be read. Consult the linked PDF.';
    const brokenBody = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array([1]));
            controller.error(new TypeError('terminated'));
          },
        }),
        { headers: { 'Content-Type': 'application/pdf' } },
      );
    const failures: [string, () => Response, string][] = [
      ['an empty HTTP 202', () => new Response('', { status: 202 }), RETRY],
      ['a bot-check page on HTTP 202', () => page(AWS_WAF_CHALLENGE_HTML, 202), RETRY],
      ['a bot-check page on HTTP 200', () => page(AWS_WAF_CHALLENGE_HTML, 200), RETRY],
      ['HTTP 429', () => page('slow down', 429), RETRY],
      ['HTTP 500', () => page('error', 500), RETRY],
      ['HTTP 503', () => page('error', 503), RETRY],
      [
        'a refused connection',
        () => {
          throw new TypeError('fetch failed');
        },
        RETRY,
      ],
      ['a connection dropped mid-file', brokenBody, RETRY],
      ['HTTP 403', () => page('Forbidden', 403), UNREADABLE],
      ['HTTP 404', () => page('missing', 404), UNREADABLE],
      ['a page that is not a PDF', () => page('<p>maintenance</p>', 200), UNREADABLE],
    ];
    it.each(failures)(
      'keeps the metadata and the PDF link when the stream answers %s, and caches nothing',
      async (_name, fault, sentence) => {
        part = fault;
        const { structured, text } = await call(args);
        expect(structured).toMatchObject({
          celex_number: '32026M12667',
          work_uri: `${CELLAR}32026M12667`,
          content_status: 'unavailable',
          content_unavailability_reason: 'no_representation',
          available_languages: ['EN', 'FR'],
          alternative_representations: [1, 2].map((n) => ({
            format: 'pdf',
            language: 'EN',
            url: `${item}${n}`,
          })),
          notice: expect.stringContaining(sentence),
        });
        expect(text).toContain(sentence);
        expect(text).toContain(`${item}1`);
        part = (url) => pdf(url.endsWith('1') ? 'Article 1' : 'Statement');
        expect((await call(args)).structured.content_source).toBe('pdf');
      },
    );

    describe('under the 20 s bound on fetching the PDF', () => {
      beforeEach(() => {
        initServices(55_000);
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        // The native clock behind AbortSignal.timeout is out of the fake timers' reach.
        vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
          const controller = new AbortController();
          setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms);
          return controller.signal;
        });
      });
      afterEach(() => vi.useRealTimers());
      /** `fetch` answers at once except for the PDF items, which follow `stream`. */
      const serveItems = (stream: (init: RequestInit) => Promise<Response>) => {
        const answered = globalThis.fetch;
        vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
          url.startsWith(item) ? stream(init) : answered(url, init),
        );
      };
      const untilAborted = (init: RequestInit) =>
        new Promise<never>((_, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        });

      it.each([
        ['never answers', untilAborted],
        [
          'stops mid-file',
          async (init: RequestInit) =>
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(new Uint8Array([1]));
                  init.signal?.addEventListener('abort', () =>
                    controller.error(init.signal?.reason),
                  );
                },
              }),
              { headers: { 'Content-Type': 'application/pdf' } },
            ),
        ],
      ])('answers with the metadata when the stream %s', async (_name, stream) => {
        serveItems(stream);
        let settled: Awaited<ReturnType<typeof call>> | undefined;
        const pending = call(args).then((value) => {
          settled = value;
        });
        await vi.advanceTimersByTimeAsync(19_999);
        expect(settled).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        await pending;
        expect(settled?.structured).toMatchObject({
          celex_number: '32026M12667',
          content_status: 'unavailable',
          alternative_representations: expect.arrayContaining([
            { format: 'pdf', language: 'EN', url: `${item}1` },
          ]),
          notice: expect.stringContaining(RETRY),
        });
      });

      it('keeps links but no partial text if extraction leaves no budget for the next part', async () => {
        initServices(5000);
        vi.mocked(pdfParser.extractText).mockImplementationOnce(async () => {
          vi.setSystemTime(Date.now() + 5000);
          return { text: ['Article 1'], totalPages: 1 };
        });
        const { structured, text } = await call(args);
        expect(reads).toEqual([`${item}1`]);
        expect(structured.content).toBeUndefined();
        expect(structured.notice).toContain(RETRY);
        expect(text).toContain(`${item}2`);
        expect(text).not.toContain('Article 1');
      });

      it('serves the text of a file fetched in time however long it takes to extract', async () => {
        answerLanguages = async () =>
          results([
            {
              lang: { type: 'uri', value: `${AUTHORITY}ENG` },
              manifestationType: { type: 'literal', value: 'pdf' },
            },
          ]);
        answerContent = (init, url) => {
          if (url.startsWith(item)) return pdf('Article 1');
          return new Headers(init.headers).get('Accept')?.includes('type=pdfa1b')
            ? new Response(null, { status: 303, headers: { Location: `${item}1` } })
            : new Response(null, { status: 404 });
        };
        vi.mocked(pdfParser.extractText).mockImplementation(async () => {
          await new Promise((resolve) => setTimeout(resolve, 30_000));
          return { text: ['Article 1'], totalPages: 1 };
        });
        const pending = call(args);
        await vi.advanceTimersByTimeAsync(30_000);
        expect((await pending).structured).toMatchObject({
          content: 'Article 1',
          content_source: 'pdf',
        });
      });
    });

    it('resumes full-mode text after the cap without structural guidance', async () => {
      part = (url) => pdf(url.endsWith('1') ? 'a'.repeat(100000) : 'last');
      const { text, structured } = await call({ ...args, content_mode: 'full' });
      expect(structured.content_chars_returned).toBe(100000);
      expect(text).toContain('offset=100000');
      expect(text).not.toContain('select:');
      expect((await call({ ...args, offset: 100000 })).result.content?.trim()).toBe('last');
    });
    it.each(['missing', 'blank', 'invalid'])(
      'never serves or caches partial text with a %s part',
      async (kind) => {
        part = (url) =>
          url.endsWith('1')
            ? pdf('first')
            : kind === 'blank'
              ? pdf(' ')
              : new Response('bad', { status: kind === 'missing' ? 404 : 200 });
        const miss = await call({ ...args, format: 'markdown' });
        expect(miss.structured.content).toBeUndefined();
        expect(miss.structured.notice).toContain(
          kind === 'blank' ? 'no extractable text' : 'could not',
        );
        expect(miss.text).toContain(`${item}2`);
        part = () => pdf('second');
        expect((await call({ ...args, format: 'markdown' })).result.content).toContain('second');
      },
    );
  });

  it('serves English HTML before looking for a PDF in the requested language', async () => {
    const accepts: string[] = [];
    answerContent = (init) => {
      const headers = new Headers(init.headers);
      accepts.push(String(headers.get('Accept')));
      return headers.get('Accept-Language') === 'eng'
        ? new Response(AMENDING_HTML)
        : new Response(null, { status: 404 });
    };
    const { structured, text } = await call({ language: 'fr' });
    expect(structured).toMatchObject({
      language: 'EN',
      requested_language: 'FR',
      content_format: 'html',
    });
    expect(text).toContain('Requested language FR unavailable');
    expect(accepts).toEqual(['application/xhtml+xml', 'text/html', 'application/xhtml+xml']);
    expect(languagesQueries()).toHaveLength(0);
  });

  it('reports a print record without sending callers back to XML (#306)', async () => {
    answerLanguages = async () =>
      results([
        {
          lang: { type: 'uri', value: `${AUTHORITY}ENG` },
          manifestationType: { type: 'literal', value: 'print' },
        },
      ]);
    const { text, structured } = await call({ celex_number: '92013E006407' });
    expect(text).not.toContain('format "xml"');
    expect(text).toContain('print');
    expect(structured.notice).toContain('no digital file');
  });

  describe('characterization: a no_representation miss whose languages lookup goes unanswered', () => {
    beforeEach(() => {
      // CELLAR's load balancer refusing the request: sent once, an outage.
      answerLanguages = async () => new Response('Forbidden', { status: 403 });
    });

    it('returns the miss with no available_languages and the requested-language note', async () => {
      const { structured, text, closing } = await call({});

      expect(structured).toEqual(MISS);
      expect(text).toBe(
        [
          '## 32016R0679R(01)\n',
          `**Work URI:** ${WORKS[CORRIGENDUM]}`,
          '**Language:** EN | **Format:** html',
          '**Content status:** unavailable',
          '**Content unavailable because:** no_representation',
          '',
          '*No html body exists for this work in the requested language.*',
        ].join('\n'),
      );
      expect(closing).toBe('*No html body exists for this work in the requested language.*');
    });

    it('names the English fallback when another language was asked for', async () => {
      const { structured, closing } = await call({ language: 'FR' });

      expect(structured).toEqual({ ...MISS, language: 'FR' });
      expect(closing).toBe(
        '*No html body exists for this work in the requested language or in English.*',
      );
    });

    it('names the format asked for', async () => {
      const { structured, closing } = await call({ celex_number: '31995L0046', format: 'xml' });

      expect(structured).toEqual({
        ...MISS,
        celex_number: '31995L0046',
        work_uri: `${CELLAR}31995L0046`,
        content_format: 'xml',
      });
      expect(closing).toBe('*No xml body exists for this work in the requested language.*');
    });
  });

  describe('after a no_representation miss', () => {
    it('lists the languages the served work is held in, read in one query keyed on that work', async () => {
      // Unsorted, a language twice, and codes outside the 24 (multilingual, no linguistic content).
      answerLanguages = async () => languageRows('ITA', 'DEU', 'MUL', 'EST', 'HUN', 'ZXX', 'DEU');

      const { structured, text, closing } = await call({});

      expect(structured).toEqual({ ...MISS, available_languages: ['DE', 'ET', 'HU', 'IT'] });
      expect(text).toContain('**Available languages:** DE, ET, HU, IT');
      expect(closing).toBe(
        '*No html body exists for this work in the requested language. It is held in DE, ET, HU, IT: pass one as language.*',
      );
      expect(languagesQueries()).toHaveLength(1);
      expect(languagesQueries()[0]).toContain(
        `?expr cdm:expression_belongs_to_work <${WORKS[CORRIGENDUM]}>`,
      );
      expect(queryRoles(sparql.filter((q) => !isLanguagesQuery(q)))).toEqual(LEGISLATION_ROLES);
    });

    it('lists them for a case-law record beside its procedure languages, which keep their own rule', async () => {
      answerLanguages = async () => languageRows('FRA', 'ITA');

      const { result, text, closing } = await call({ celex_number: ORDER });

      expect(result.available_languages).toEqual(['FR', 'IT']);
      expect(result.procedure_languages).toEqual(['IT']);
      expect(text).toContain('**Available languages:** FR, IT');
      expect(closing).toBe(
        '*No html body exists for this work in the requested language. It is held in FR, IT: pass one as language.*',
      );
      expect(languagesQueries()).toHaveLength(1);
      expect(languagesQueries()[0]).toContain(`<${WORKS[ORDER]}>`);
      expect(queryRoles(sparql.filter((q) => !isLanguagesQuery(q)))).toEqual(CASE_LAW_ROLES);
    });

    it.each(['xml', 'html', 'markdown'])(
      'says %s is what is missing in a language it tried that the work is held in',
      async (format) => {
        answerLanguages = async () => languageRows('FRA', 'ENG', 'DEU');

        const { result, text, closing } = await call({ celex_number: '31995L0046', format });

        expect(result.available_languages).toEqual(['DE', 'EN', 'FR']);
        expect(text).toContain('**Available languages:** DE, EN, FR');
        expect(closing).toBe(
          `*No ${format} body exists for this work in the requested language. It is held in EN, but not as ${format} there.*`,
        );
      },
    );

    it.each([
      // Both tried languages held: the format is missing in both.
      [['FRA', 'ENG'], 'It is held in FR and EN, but not as html there.'],
      // The English fallback held, the requested language not.
      [['ENG', 'DEU'], 'It is held in EN, but not as html there.'],
      // The requested language held, English not.
      [['FRA', 'DEU'], 'It is held in FR, but not as html there.'],
      // Neither tried language held: name the ones to pass.
      [['DEU', 'SWE'], 'It is held in DE, SV: pass one as language.'],
    ])(
      'reads FR and its English fallback as the languages tried, held in %j',
      async (codes, guidance) => {
        answerLanguages = async () => languageRows(...codes);

        const { closing } = await call({ language: 'FR' });

        expect(closing).toBe(
          `*No html body exists for this work in the requested language or in English. ${guidance}*`,
        );
      },
    );

    it('names the languages to pass when the work is held only in one EN did not try', async () => {
      answerLanguages = async () => languageRows('FRA');

      const { result, closing } = await call({});

      expect(result.available_languages).toEqual(['FR']);
      expect(closing).toBe(
        '*No html body exists for this work in the requested language. It is held in FR: pass one as language.*',
      );
    });

    it.each([
      ['no expression at all', []],
      ['expressions only outside the 24', ['MUL', 'ZXX', 'UND']],
    ])('returns an empty list for a work with %s', async (_shape, codes) => {
      answerLanguages = async () => languageRows(...codes);

      const { structured, text, closing } = await call({});

      expect(structured).toEqual({ ...MISS, available_languages: [] });
      expect(text).toContain('**Available languages:** none');
      expect(closing).toBe(
        '*No html body exists for this work in the requested language. It is held in none of the 24 EUR-Lex languages.*',
      );
    });

    it('bounds the query below the call’s shared budget', async () => {
      const query = vi.spyOn(getCellarSparqlService(), 'query');

      await call({});

      const sent = query.mock.calls.find(([sparqlText]) => isLanguagesQuery(sparqlText));
      expect(sent?.[2]).toEqual({ timeoutMs: 10_000 });
    });
  });

  describe('when CELLAR does not answer the languages query', () => {
    it('returns the miss as before once the call’s SPARQL budget is spent', async () => {
      initServices(300);
      answerLanguages = (init) =>
        new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        });

      const { structured, closing } = await call({});

      expect(languagesQueries()).toHaveLength(1);
      expect(structured).toEqual(MISS);
      expect(closing).toBe('*No html body exists for this work in the requested language.*');
    });

    it('returns the miss as before when the connection fails on every attempt its 10 s deadline holds', async () => {
      initServices(60_000);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      // Pins the retry ladder's jitter: backoffs of 1.5 s, 3 s, and 6 s.
      const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
      answerLanguages = async () => {
        throw new TypeError('fetch failed');
      };

      try {
        const pending = call({});
        await vi.runAllTimersAsync();
        const { structured } = await pending;

        // Sent at 0, 1.5 s, and 4.5 s; the deadline ends the third backoff at 10 s.
        expect(languagesQueries()).toHaveLength(3);
        expect(structured).toEqual(MISS);
      } finally {
        random.mockRestore();
        vi.useRealTimers();
      }
    });

    it('sends the query once when CELLAR refuses it, and returns the miss as before', async () => {
      answerLanguages = async () => new Response('Forbidden', { status: 403 });

      const { structured } = await call({});

      expect(languagesQueries()).toHaveLength(1);
      expect(structured).toEqual(MISS);
    });

    it('returns the miss as before when CELLAR rejects the query as malformed, as the other reads beside it do', async () => {
      answerLanguages = async () =>
        new Response('Virtuoso 37000 Error SP030: SPARQL compiler, line 1: syntax error', {
          status: 400,
        });

      const { structured, closing } = await call({});

      expect(languagesQueries()).toHaveLength(1);
      expect(structured).toEqual(MISS);
      expect(closing).toBe('*No html body exists for this work in the requested language.*');
    });
  });

  describe('beside a corrigenda read CELLAR does not answer (#242)', () => {
    it('reads the languages once that read ends at its own deadline, so the miss keeps them', async () => {
      initServices(55_000);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      vi.setSystemTime(new Date('2026-12-18T12:00:00Z'));
      answerCorrigenda = (init) =>
        new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        });

      try {
        const pending = call({});
        const outcome = { settled: false };
        pending.then(
          () => Object.assign(outcome, { settled: true }),
          () => Object.assign(outcome, { settled: true }),
        );

        await vi.advanceTimersByTimeAsync(9_999);
        expect(outcome.settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(outcome.settled).toBe(true);

        const { structured, text } = await pending;
        expect(structured.available_languages).toEqual(['DE', 'ET', 'HU', 'IT']);
        // The no-body line, then the notice's blockquote closing content[].
        expect(text).toContain(
          '*No html body exists for this work in the requested language. It is held in DE, ET, HU, IT: pass one as language.*',
        );
        expect(structured.notice).toBe(
          `The corrigenda correcting ${CORRIGENDUM} could not be read from CELLAR, so corrigenda is left out; retry, or list them with eurlex_get_relations and relation_types ["corrected_by"].`,
        );
        expect(languagesQueries()).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('a caller’s cancellation during the languages query', () => {
    const run = async (controller: AbortController) =>
      eurlex_get_document.handler(
        eurlex_get_document.input.parse({ celex_number: CORRIGENDUM }),
        createMockContext({ errors: eurlex_get_document.errors, signal: controller.signal }),
      );

    it('propagates when it aborts the request in flight', async () => {
      const controller = new AbortController();
      answerLanguages = (init) =>
        new Promise((_, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          controller.abort();
        });

      await expect(run(controller)).rejects.toMatchObject({ name: 'AbortError' });
      expect(languagesQueries()).toHaveLength(1);
    });

    it.each([
      ['refuses', 'Forbidden', 403, JsonRpcErrorCode.ServiceUnavailable],
      [
        'rejects as malformed',
        'Virtuoso 37000 Error SP030: SPARQL compiler, line 1: syntax error',
        400,
        JsonRpcErrorCode.ValidationError,
      ],
    ] as const)(
      'propagates when CELLAR %s the query as the caller cancels, never read as a degraded miss',
      async (_label, body, status, code) => {
        const controller = new AbortController();
        answerLanguages = async () => {
          controller.abort();
          return new Response(body, { status });
        };

        const error = await run(controller).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(McpError);
        expect((error as McpError).code).toBe(code);
      },
    );

    it('settles the call as RequestCancelled on the wire', async () => {
      const controller = new AbortController();
      answerLanguages = async () => {
        controller.abort();
        return new Response('Forbidden', { status: 403 });
      };

      const response = await runToolContract(
        eurlex_get_document,
        { celex_number: CORRIGENDUM },
        { context: { signal: controller.signal } },
      );

      expect(response.isError).toBe(true);
      expect(response.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.RequestCancelled },
      });
    });
  });

  describe('no languages query outside a no_representation miss', () => {
    it.each([
      [
        'a served body',
        {},
        () => new Response(AMENDING_HTML, { status: 200 }),
        { content_status: 'available' },
      ],
      [
        'a metadata_only call',
        { content_mode: 'metadata_only' },
        () => {
          throw new Error('metadata_only fetches no body');
        },
        { content_status: 'not_requested' },
      ],
      [
        'an upstream_failure miss',
        {},
        () => new Response('Internal Server Error', { status: 500 }),
        { content_unavailability_reason: 'upstream_failure' },
      ],
      [
        'a multipart_incomplete miss',
        { format: 'xml' },
        // A 300 index naming no part to assemble.
        () => new Response('', { status: 300 }),
        { content_unavailability_reason: 'multipart_incomplete' },
      ],
    ] as const)('sends none for %s', async (_case, args, content, outcome) => {
      answerContent = content;

      const { result, text } = await call(args);

      expect(result).toMatchObject(outcome);
      expect(queryRoles(sparql)).toEqual(LEGISLATION_ROLES);
      expect(result.available_languages).toBeUndefined();
      expect(text).not.toContain('Available languages');
    });
  });
});
