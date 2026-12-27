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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eurlex_get_document } from '@/mcp-server/tools/definitions/eurlex-get-document.tool.js';
import {
  getCellarSparqlService,
  initCellarSparqlService,
} from '@/services/cellar-sparql/cellar-sparql-service.js';
import { initEurLexContentService } from '@/services/eurlex-content/eurlex-content-service.js';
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
const isLanguagesQuery = (sparql: string) => /SELECT DISTINCT \?lang WHERE/.test(sparql);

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
  let answerContent: (init: RequestInit) => Response;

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
        if (url.startsWith(`${CONTENT_HOST}/resource/celex/`)) return answerContent(init);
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

    it.each([
      ['xml', 'format "html" or "markdown"'],
      ['html', 'format "xml"'],
      ['markdown', 'format "xml"'],
    ])(
      'says %s is what is missing in a language it tried that the work is held in',
      async (format, others) => {
        answerLanguages = async () => languageRows('FRA', 'ENG', 'DEU');

        const { result, text, closing } = await call({ celex_number: '31995L0046', format });

        expect(result.available_languages).toEqual(['DE', 'EN', 'FR']);
        expect(text).toContain('**Available languages:** DE, EN, FR');
        expect(closing).toBe(
          `*No ${format} body exists for this work in the requested language. It is held in EN, but not as ${format} there: ${others} may serve it.*`,
        );
      },
    );

    it.each([
      // Both tried languages held: the format is missing in both.
      [
        ['FRA', 'ENG'],
        'It is held in FR and EN, but not as html there: format "xml" may serve it.',
      ],
      // The English fallback held, the requested language not.
      [['ENG', 'DEU'], 'It is held in EN, but not as html there: format "xml" may serve it.'],
      // The requested language held, English not.
      [['FRA', 'DEU'], 'It is held in FR, but not as html there: format "xml" may serve it.'],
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
