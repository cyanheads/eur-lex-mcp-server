/**
 * @fileoverview eurlex_get_relations on a work_uri CELLAR records as an `owl:sameAs`
 * alias, or naming a resource below a work (#233): neither holds the work's edges, so
 * a work_uri that is not a bare CELLAR work URI is first resolved, in one request, to
 * the work it names, and the traversal runs on that work with a notice naming the URI
 * and the work — for a copy or second work, on the work its CELEX resolves to. A bare
 * CELLAR work URI is checked for copies alongside source identity (#248).
 * A `resource/celex/` alias whose CELEX no work carries
 * is looked up as an alias after that resolution misses; a URI no resource records is
 * traversed as given. Runs through the real CELLAR SPARQL service with `fetch` stubbed,
 * so each request is the body CELLAR receives.
 * @module tests/tools/eurlex-get-relations.alias.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eurlex_get_relations } from '@/mcp-server/tools/definitions/eurlex-get-relations.tool.js';
import { initCellarSparqlService } from '@/services/cellar-sparql/cellar-sparql-service.js';
import { SOURCE_WORK_URI_MAX_LENGTH } from '@/services/cellar-sparql/relation-traversal.js';
import { initEurLexContentService } from '@/services/eurlex-content/eurlex-content-service.js';
import {
  ALIAS_WORKS,
  ALIASES,
  aliasResolutionRows,
  answerWorkUriLookup,
  GDPR_BELOW,
  INVENTED_ALIAS,
  INVENTED_COPY_ALIAS,
  sparqlResults,
} from '../fixtures/cellar-aliases.js';
import { CELLAR, isResolutionQuery } from '../fixtures/cellar-works.js';

const SPARQL_ENDPOINT = 'http://cellar.test/sparql';
const REACH = ALIAS_WORKS.reach.uri;
const GDPR = ALIAS_WORKS.gdpr.uri;

/** REACH's amending acts as an amended_by page reads them, newest first. */
const REACH_AMENDERS = [
  { work: `${CELLAR}reach-amender-2026`, celex: '32026R2754', date: '2026-12-16' },
  { work: `${CELLAR}reach-amender-2025`, celex: '32025R1090', date: '2025-06-03' },
];
/** The GDPR's one amending-act stand-in, read by an outgoing page. */
const GDPR_AMENDS = { work: `${CELLAR}gdpr-amended`, celex: '31995L0046' };
/**
 * The rulings whose own works hold a cites edge to the GDPR: each copy of them holds
 * none, so a traversal of a copy reads an empty page.
 */
const CITING_RULINGS = [ALIAS_WORKS.t181.uri, ALIAS_WORKS.schrems.uri];

const isProvisionsQuery = (q: string) => q.includes('SELECT DISTINCT ?relatedWork ?location WHERE');
const isOwnerQuery = (q: string) =>
  q.includes('SELECT ?work ?kind (MIN(STR(?celexValue)) AS ?celex)');

/** What each request was for, in the order sent. */
function requestRoles(queries: string[]): string[] {
  return queries.map((q) => {
    if (isOwnerQuery(q)) return 'work_owner';
    if (q.includes('SELECT ?sourceCelex WHERE')) return 'source_identity';
    if (isResolutionQuery(q)) return 'resolution';
    if (isProvisionsQuery(q)) return 'provisions';
    if (q.includes('?relatedWork cdm:resource_legal_amends_resource_legal <')) return 'amended_by';
    if (q.includes('cdm:resource_legal_amends_resource_legal ?relatedWork')) return 'amends';
    if (q.includes('cdm:work_cites_work')) return 'cites';
    throw new Error(`No role for query: ${q.slice(0, 300)}`);
  });
}

describe('eurlex_get_relations on a work_uri CELLAR records as an alias (#233)', () => {
  /** Every SPARQL request body POSTed to CELLAR in the current test. */
  let sparql: string[];

  beforeEach(() => {
    sparql = [];
    const serverConfig = {
      cellarSparqlEndpoint: SPARQL_ENDPOINT,
      eurLexContentBaseUrl: 'http://content.test',
      sparqlQueryTimeoutMs: 5_000,
      maxSparqlResults: 100,
    };
    initCellarSparqlService({} as AppConfig, {} as StorageService, serverConfig);
    initEurLexContentService({} as AppConfig, {} as StorageService, serverConfig);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        if (
          url.startsWith('http://content.test/resource/') &&
          (init.headers as Record<string, string> | undefined)?.Accept ===
            'application/xml;notice=identifiers'
        ) {
          return new Response('Resource not found.', { status: 404 });
        }
        if (url !== SPARQL_ENDPOINT) throw new Error(`unmocked fetch: ${url}`);
        const query = String(init.body);
        sparql.push(query);
        const lookup = answerWorkUriLookup(query);
        if (lookup) return sparqlResults(lookup);
        if (isResolutionQuery(query)) return sparqlResults(aliasResolutionRows(query));
        if (query.includes(`?relatedWork cdm:resource_legal_amends_resource_legal <${REACH}>`)) {
          return sparqlResults(
            REACH_AMENDERS.map(({ work, celex, date }) => ({
              relatedWork: { type: 'uri', value: work },
              direction: { type: 'literal', value: 'incoming' },
              relatedCelexSample: { type: 'literal', value: celex },
              relatedDateMax: { type: 'literal', value: date },
            })),
          );
        }
        if (
          query.includes('cdm:work_cites_work') &&
          CITING_RULINGS.some((work) => query.includes(`<${work}>`))
        ) {
          return sparqlResults([
            {
              relatedWork: { type: 'uri', value: GDPR },
              direction: { type: 'literal', value: 'outgoing' },
              relatedCelexSample: { type: 'literal', value: '32016R0679' },
            },
          ]);
        }
        if (query.includes(`<${GDPR}> cdm:resource_legal_amends_resource_legal ?relatedWork`)) {
          return sparqlResults([
            {
              relatedWork: { type: 'uri', value: GDPR_AMENDS.work },
              direction: { type: 'literal', value: 'outgoing' },
              relatedCelexSample: { type: 'literal', value: GDPR_AMENDS.celex },
            },
          ]);
        }
        return sparqlResults([]);
      }),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** A traversal of `work_uri`, both surfaces. */
  const traverse = async (work_uri: string, args: Record<string, unknown> = {}) => {
    const result = await runToolContract(eurlex_get_relations, {
      work_uri,
      relation_types: ['amended_by'],
      ...args,
    });
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as Record<string, unknown>;
    const output = eurlex_get_relations.output.parse(structured);
    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    return { output, notice: structured.notice as string | undefined, text };
  };
  const relatedCelex = (output: { relations: { related_celex_number?: string | undefined }[] }) =>
    output.relations.map((r) => r.related_celex_number);

  it.each([ALIAS_WORKS.schremsCopy, ALIAS_WORKS.t181Ext])(
    'redirects a bare copy $uri before paging (#248)',
    async (copy) => {
      const { output, notice, text } = await traverse(copy.uri, { relation_types: ['cites'] });
      const target =
        copy === ALIAS_WORKS.schremsCopy ? ALIAS_WORKS.schrems.uri : ALIAS_WORKS.t181.uri;
      expect(output.work_uri).toBe(target);
      expect(relatedCelex(output)).toEqual(['32016R0679']);
      expect(notice).toContain(copy.uri);
      expect(notice).toContain(target);
      expect(text).toContain(notice);
      expect(sparql[0]).toContain('ENCODE_FOR_URI(STR(?sourceCelex))');
    },
  );

  it('resolves a bare copy on an outgoing-only page, retaining the outgoing echo contract', async () => {
    const { output, notice, text } = await traverse(ALIAS_WORKS.schremsCopy.uri, {
      relation_types: ['interprets'],
    });
    expect(output.work_uri).toBe(ALIAS_WORKS.schrems.uri);
    expect(output.celex_number).toBeUndefined();
    expect(notice).toContain(ALIAS_WORKS.schrems.uri);
    expect(text).toContain(notice);
  });

  it.each([
    ['amends', GDPR, 0, '31995L0046'],
    ['amended_by', REACH, 4_000, '32026R2754'],
  ] as const)(
    'reserves time for %s when the copy check stalls (#248)',
    async (type, uri, elapsedMs, celex) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(0);
      const timeout = vi.spyOn(AbortSignal, 'timeout');
      try {
        const endpoint = fetch;
        vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
          const query = String(init.body);
          const attemptMs = timeout.mock.calls.at(-1)?.[0];
          if (attemptMs === undefined) throw new Error('No request deadline');
          if (query.includes('SELECT ?sourceCelex') && elapsedMs) {
            vi.setSystemTime(elapsedMs);
            return sparqlResults([{ sourceCelex: { type: 'literal', value: '32006R1907' } }]);
          }
          if (query.includes('SELECT ?sourceCelex') || isResolutionQuery(query)) {
            vi.setSystemTime(elapsedMs + attemptMs);
            throw new DOMException('Stalled lookup', 'TimeoutError');
          }
          if (attemptMs < (5_000 - elapsedMs) * 0.8) {
            throw new DOMException('Page needs the remaining budget', 'TimeoutError');
          }
          return endpoint(url, init);
        });
        const { output, notice, text } = await traverse(uri, { relation_types: [type] });
        expect(relatedCelex(output)[0]).toBe(celex);
        expect(text).toContain(celex);
        expect(notice).toContain('Relations may be incomplete');
        expect(text).toContain(notice);
        expect(Date.now()).toBeGreaterThan(elapsedMs);
      } finally {
        timeout.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  describe('characterization: the forms traversed as before', () => {
    it('traverses a CELLAR work URI directly, reading its source identity for an incoming type', async () => {
      const { output, notice } = await traverse(REACH);

      expect(output.work_uri).toBe(REACH);
      expect(output.celex_number).toBe('32006R1907');
      expect(relatedCelex(output)).toEqual(['32026R2754', '32025R1090']);
      expect(notice).toBeUndefined();
      expect(requestRoles(sparql)).toEqual(['source_identity', 'amended_by', 'provisions']);
    });

    it('traverses a resource/celex alias as the CELEX it names', async () => {
      const { output } = await traverse('http://publications.europa.eu/resource/celex/32006R1907');

      expect(output.work_uri).toBe(REACH);
      expect(output.celex_number).toBe('32006R1907');
      expect(relatedCelex(output)).toEqual(['32026R2754', '32025R1090']);
      expect(requestRoles(sparql)).toEqual(['resolution', 'amended_by', 'provisions']);
    });

    it('traverses a resource/celex/{CELEX}.ENG alias as the work of the expression it names', async () => {
      const { output, notice } = await traverse(ALIASES.gdprCelexExpression.uri, {
        relation_types: ['amends'],
      });

      expect(output.work_uri).toBe(GDPR);
      expect(output.celex_number).toBe('32016R0679');
      expect(relatedCelex(output)).toEqual([GDPR_AMENDS.celex]);
      expect(notice).toBe(
        `work_uri ${ALIASES.gdprCelexExpression.uri} names an alias of an expression of the CELLAR work ${GDPR}; traversed that work, CELEX 32016R0679. Pass the work URI or celex_number to address it directly.`,
      );
      expect(requestRoles(sparql)).toEqual(['work_owner', 'amends', 'provisions']);
    });

    it('traverses a work_uri longer than any CELLAR URI without a request', async () => {
      const long = `${INVENTED_ALIAS}${'9'.repeat(SOURCE_WORK_URI_MAX_LENGTH)}`;
      const { output } = await traverse(long);

      expect(output.work_uri).toBe(long);
      expect(output.relations).toEqual([]);
      expect(sparql).toEqual([]);
    });
  });

  /**
   * An expression, manifestation, or item holds none of its work's edges, so a CELLAR
   * URI below a work is resolved to that work by the owner lookup an alias takes; a
   * bare CELLAR work URI sends none (above).
   */
  describe('a CELLAR URI below a work is traversed as the work it belongs to', () => {
    it.each([
      ['an', 'expression', GDPR_BELOW.expression],
      ['a', 'manifestation', GDPR_BELOW.manifestation],
      ['an', 'item', GDPR_BELOW.item],
    ])(
      'traverses %s %s CELLAR URI as its work, after one owner lookup',
      async (article, level, uri) => {
        const { output, notice, text } = await traverse(uri, { relation_types: ['amends'] });

        expect(output.work_uri).toBe(GDPR);
        expect(output.celex_number).toBe('32016R0679');
        expect(relatedCelex(output)).toEqual([GDPR_AMENDS.celex]);
        expect(notice).toBe(
          `work_uri ${uri} names ${article} ${level} of the CELLAR work ${GDPR}; traversed that work, CELEX 32016R0679. Pass the work URI or celex_number to address it directly.`,
        );
        expect(text).toContain(notice);
        expect(requestRoles(sparql)).toEqual(['work_owner', 'amends', 'provisions']);
      },
    );

    it('traverses a CELLAR URI below a work that no resource records as given, after the one lookup that finds nothing', async () => {
      const unknown = `${GDPR}.0099`;
      const { output, notice } = await traverse(unknown);

      expect(output.work_uri).toBe(unknown);
      expect(output.relations).toEqual([]);
      expect(output.celex_number).toBeUndefined();
      expect(notice).toContain('The work URI is not checked for existence');
      expect(requestRoles(sparql)).toEqual(['work_owner', 'source_identity', 'amended_by']);
    });
  });

  describe('an alias is traversed as the work it names', () => {
    it("lists REACH's amended_by rows for its ELI alias, naming the alias and the work on both surfaces", async () => {
      const { output, notice, text } = await traverse(ALIASES.reachEli.uri);

      expect(output.work_uri).toBe(REACH);
      expect(output.celex_number).toBe('32006R1907');
      expect(relatedCelex(output)).toEqual(['32026R2754', '32025R1090']);
      expect(output.empty_relation_types).toEqual([]);
      expect(notice).toBe(
        `work_uri ${ALIASES.reachEli.uri} names an alias of the CELLAR work ${REACH}; traversed that work, CELEX 32006R1907. Pass the work URI or celex_number to address it directly.`,
      );
      expect(text).toContain(notice);
      expect(text).toContain(`## Relations for 32006R1907`);
      expect(text).toContain(`**Work URI:** ${REACH}`);
      // The owner lookup carries the work's CELEX, so no source identity is read.
      expect(requestRoles(sparql)).toEqual(['work_owner', 'amended_by', 'provisions']);
      expect(sparql.filter((q) => q.includes(`<${ALIASES.reachEli.uri}>`))).toHaveLength(1);
    });

    it('traverses the work an item alias names, through the item, manifestation, and expression', async () => {
      const { output, notice } = await traverse(ALIASES.gdprItem.uri, {
        relation_types: ['amends'],
      });

      expect(output.work_uri).toBe(GDPR);
      expect(relatedCelex(output)).toEqual([GDPR_AMENDS.celex]);
      // The identity the owner lookup read is echoed even for an outgoing type alone.
      expect(output.celex_number).toBe('32016R0679');
      expect(notice).toBe(
        `work_uri ${ALIASES.gdprItem.uri} names an alias of an item of the CELLAR work ${GDPR}; traversed that work, CELEX 32016R0679. Pass the work URI or celex_number to address it directly.`,
      );
      expect(requestRoles(sparql)).toEqual(['work_owner', 'amends', 'provisions']);
    });

    it('keeps the alias notice on a later page and beside the empty-page notice, without doubting the work exists', async () => {
      const { output, notice } = await traverse(ALIASES.reachOj.uri, { offset: 10 });

      expect(output.work_uri).toBe(REACH);
      expect(notice).toBe(
        `work_uri ${ALIASES.reachOj.uri} names an alias of the CELLAR work ${REACH}; traversed that work, CELEX 32006R1907. Pass the work URI or celex_number to address it directly.`,
      );

      sparql = [];
      const empty = await traverse(ALIASES.crrEli.uri);
      expect(empty.output.relations).toEqual([]);
      expect(empty.notice).toBe(
        `work_uri ${ALIASES.crrEli.uri} names an alias of the CELLAR work ${ALIAS_WORKS.crr.uri}; traversed that work, CELEX 32013R0575. Pass the work URI or celex_number to address it directly. Work ${ALIAS_WORKS.crr.uri} has no CDM relations of the requested types. Try other relation_types or omit the filter to fetch all available relation types.`,
      );
    });

    it('traverses an alias of a work carrying several CELEX numbers with no source CELEX', async () => {
      const { output, notice } = await traverse(ALIASES.nimAlias.uri);

      expect(output.work_uri).toBe(ALIAS_WORKS.nim.uri);
      expect(output.celex_number).toBeUndefined();
      expect(notice).toContain(
        `work_uri ${ALIASES.nimAlias.uri} names an alias of the CELLAR work ${ALIAS_WORKS.nim.uri}; traversed that work. Pass`,
      );
    });

    it('names the other work when CELLAR records the alias for more than one, traversing the lowest URI', async () => {
      const { output, notice } = await traverse(ALIASES.shared.uri);

      expect(output.work_uri).toBe(GDPR);
      expect(notice).toContain(
        `traversed that work, CELEX 32016R0679. Pass the work URI or celex_number to address it directly. CELLAR records work_uri for more than one resource: it also names an alias of the CELLAR work ${REACH}, CELEX 32006R1907.`,
      );
    });

    /**
     * The result and notice of the URI as given, as before the alias lookup existed
     * (when the lookup was absent, the same call sent source_identity and amended_by
     * alone); the one lookup that finds nothing is the added request.
     */
    it('traverses an alias no CELLAR resource records as given, after the one lookup that finds nothing', async () => {
      const { output, notice } = await traverse(INVENTED_ALIAS);

      expect(output.work_uri).toBe(INVENTED_ALIAS);
      expect(output.relations).toEqual([]);
      expect(output.celex_number).toBeUndefined();
      expect(notice).toBe(
        `Work ${INVENTED_ALIAS} has no CDM relations of the requested types. Try other relation_types or omit the filter to fetch all available relation types. The work URI is not checked for existence; confirm it with eurlex_get_document (content_mode "metadata_only").`,
      );
      expect(requestRoles(sparql)).toEqual(['work_owner', 'source_identity', 'amended_by']);
    });
  });

  /**
   * A copy (`…_1`) or second work (`…_EXT`) carries its CELEX without that CELEX's
   * `resource/celex/` alias and holds few or none of its edges, so the work CELEX
   * resolves to is traversed in its place, as a celex_number traversal would. Its
   * CELEX-namespace alias names a CELEX no work carries, which the resolution a
   * `resource/celex/` alias already sends finds before the owner lookup runs.
   */
  describe('an alias of a copy is traversed as the work its CELEX resolves to', () => {
    const T181 = ALIAS_WORKS.t181.uri;

    it.each([
      ['a do_not_index copy', ALIASES.t181CopyCelex.uri, ALIAS_WORKS.t181Copy.uri],
      ['a second work', ALIASES.t181ExtCelex.uri, ALIAS_WORKS.t181Ext.uri],
    ])(
      'traverses the CELEX-namespace alias of %s as the CELEX it carries, naming both works',
      async (_label, alias, holder) => {
        const { output, notice, text } = await traverse(alias, { relation_types: ['cites'] });

        expect(output.work_uri).toBe(T181);
        expect(output.celex_number).toBe('62022TJ0181');
        expect(relatedCelex(output)).toEqual(['32016R0679']);
        expect(notice).toBe(
          `work_uri ${alias} names an alias of the CELLAR work ${holder}; traversed the work CELEX 62022TJ0181 resolves to, ${T181}. Pass the work URI or celex_number to address it directly.`,
        );
        expect(text).toContain(notice);
        expect(text).toContain('## Relations for 62022TJ0181');
        expect(requestRoles(sparql)).toEqual(['resolution', 'work_owner', 'resolution', 'cites']);
        // The copy itself is never traversed.
        expect(sparql.some((q) => q.includes(`<${holder}>`))).toBe(false);
      },
    );

    it("traverses the ruling's own work for the ECLI alias of its copy", async () => {
      const alias = ALIASES.schremsCopyEcli.uri;
      const { output, notice } = await traverse(alias, { relation_types: ['cites'] });

      expect(output.work_uri).toBe(ALIAS_WORKS.schrems.uri);
      expect(output.celex_number).toBe('62014CJ0362');
      expect(relatedCelex(output)).toEqual(['32016R0679']);
      expect(notice).toBe(
        `work_uri ${alias} names an alias of the CELLAR work ${ALIAS_WORKS.schremsCopy.uri}; traversed the work CELEX 62014CJ0362 resolves to, ${ALIAS_WORKS.schrems.uri}. Pass the work URI or celex_number to address it directly.`,
      );
      expect(requestRoles(sparql)).toEqual(['work_owner', 'resolution', 'cites']);
    });

    it('traverses a resource/celex alias of a CELEX several works carry as that CELEX, sending no owner lookup', async () => {
      const { output, notice } = await traverse(
        'http://publications.europa.eu/resource/celex/62022TJ0181',
        { relation_types: ['cites'] },
      );

      expect(output.work_uri).toBe(T181);
      expect(relatedCelex(output)).toEqual(['32016R0679']);
      expect(notice).toBeUndefined();
      expect(requestRoles(sparql)).toEqual(['resolution', 'cites']);
    });

    it('fails a copy-suffixed alias no CELLAR resource records not_found as the CELEX it names', async () => {
      const result = await runToolContract(eurlex_get_relations, {
        work_uri: INVENTED_COPY_ALIAS,
        relation_types: ['cites'],
      });

      expect(result.isError).toBe(true);
      const { error } = result.structuredContent as {
        error: { data: { reason: string }; message: string };
      };
      expect(error.data.reason).toBe('not_found');
      expect(error.message).toBe('No CELLAR work found for CELEX: 62022TJ9999_1');
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain(error.message);
      expect(requestRoles(sparql)).toEqual(['resolution', 'work_owner']);
    });

    it('traverses a partial consolidated replica by bare work_uri and ELI alias with decoded CELEX (#295)', async () => {
      const bare = await traverse(ALIAS_WORKS.ecbPartial.uri);
      expect(bare.output.work_uri).toBe(ALIAS_WORKS.ecbPartial.uri);
      expect(bare.output.celex_number).toBe('02014D0029(01)-20170822');
      expect(bare.notice).toContain('is a consolidated text');

      sparql = [];
      const alias = await traverse(ALIASES.batteriesPartialEli.uri);
      expect(alias.output.work_uri).toBe(ALIAS_WORKS.batteriesPartial.uri);
      expect(alias.output.celex_number).toBe('02023R1542-20261111');
      expect(alias.notice).toContain(
        `an alias of the CELLAR work ${ALIAS_WORKS.batteriesPartial.uri}`,
      );
      expect(alias.notice).toContain('is a consolidated text');
      // holdsCelexAlias is true, so no redundant CELEX resolution runs.
      expect(sparql.filter(isResolutionQuery)).toEqual([]);
    });
  });
});
