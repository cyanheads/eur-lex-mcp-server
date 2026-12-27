/**
 * @fileoverview eurlex_get_document on a work_uri CELLAR records as an `owl:sameAs` alias
 * of a work or of one of its expressions, manifestations, or items (#233): the work_uri
 * miss path's owning-work query finds the work the alias names, in the request that
 * path already sends, and the work is served with a notice naming the alias's level,
 * the work, and the CELEX. A direct work URI, a `resource/celex/{CELEX}` alias, and a
 * CELLAR expression, manifestation, or item URI send the requests they always did, and
 * an alias no resource records fails not_found as an unknown URI does. A
 * `resource/celex/` alias whose CELEX no work carries (a copy's `…_1`, a second work's
 * `…_EXT`) is looked up the same way once the CELEX resolution misses, and a copy's
 * CELEX is served from the work it resolves to, which the notice names. Runs through
 * the real CELLAR SPARQL service with `fetch` stubbed, so each request is the body
 * CELLAR receives.
 * @module tests/tools/eurlex-get-document.alias.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eurlex_get_document } from '@/mcp-server/tools/definitions/eurlex-get-document.tool.js';
import { initCellarSparqlService } from '@/services/cellar-sparql/cellar-sparql-service.js';
import { SOURCE_WORK_URI_MAX_LENGTH } from '@/services/cellar-sparql/relation-traversal.js';
import { initEurLexContentService } from '@/services/eurlex-content/eurlex-content-service.js';
import {
  ALIAS_WORKS,
  ALIASES,
  aliasResolutionRows,
  answerWorkUriLookup,
  BATTERIES_PARTIAL_BELOW,
  GDPR_BELOW,
  INVENTED_ALIAS,
  INVENTED_COPY_ALIAS,
  sparqlResults,
} from '../fixtures/cellar-aliases.js';
import {
  ACTS,
  fakeConsolidationCellar,
  isConsolidationLookup,
} from '../fixtures/cellar-consolidations.js';
import { isResolutionQuery } from '../fixtures/cellar-works.js';
import { queryRoles, roles } from '../helpers/query-roles.js';

const SPARQL_ENDPOINT = 'http://cellar.test/sparql';

/** The queries a legislative CELEX's metadata read sends (#109, #173, #180, #188, #242). */
const LEGISLATION = [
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
];
/** The queries a case-law CELEX's metadata read sends (#178). */
const CASE_LAW = [
  'resolution',
  'consolidation',
  'core',
  'citation',
  'agents',
  'legal_basis',
  'eurovoc',
  'case_law_facts',
];

const NOT_FOUND_RECOVERY = eurlex_get_document.errors?.find((e) => e.reason === 'not_found')
  ?.recovery as string;
const ADDRESS_DIRECTLY = 'Pass the work URI or celex_number to address it directly.';
const GDPR = ALIAS_WORKS.gdpr.uri;

describe('eurlex_get_document on a work_uri CELLAR records as an alias (#233)', () => {
  /** Every SPARQL request body POSTed to CELLAR in the current test. */
  let sparql: string[];
  let consolidated: boolean;

  beforeEach(() => {
    sparql = [];
    consolidated = false;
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
        if (consolidated && isConsolidationLookup(query))
          return sparqlResults(await fakeConsolidationCellar(query));
        if (isResolutionQuery(query)) return sparqlResults(aliasResolutionRows(query));
        if (query.includes('cdm:work_has_resource-type')) {
          return sparqlResults([{ ownCelex: { type: 'literal', value: 'full-replica' } }]);
        }
        return sparqlResults([]);
      }),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** A metadata read of `work_uri`, both surfaces. */
  const read = async (work_uri: string) => {
    const result = await runToolContract(eurlex_get_document, {
      work_uri,
      content_mode: 'metadata_only',
    });
    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    return { result, text, structured: result.structuredContent as Record<string, unknown> };
  };

  /** A read that serves a document: its CELEX, notice, and text. */
  const served = async (work_uri: string) => {
    const { result, text, structured } = await read(work_uri);
    expect(result.isError).toBeFalsy();
    const output = eurlex_get_document.output.parse(structured);
    return { output, notice: structured.notice as string | undefined, text };
  };

  /** A read that fails: its error. */
  const failed = async (work_uri: string) => {
    const { result, text } = await read(work_uri);
    expect(result.isError).toBe(true);
    const { error } = result.structuredContent as {
      error: { data: { reason: string; recovery?: { hint?: string } }; message: string };
    };
    return { error, text };
  };

  it.each([
    ['expression', GDPR_BELOW.expression],
    ['manifestation', GDPR_BELOW.manifestation],
    ['item', GDPR_BELOW.item],
    ['alias', ALIASES.gdprEli.uri],
  ])('names the consolidation served for the %s URI (#250)', async (kind, work_uri) => {
    consolidated = true;
    const result = await runToolContract(eurlex_get_document, {
      work_uri,
      resolve: 'current_consolidated',
      content_mode: 'metadata_only',
    });
    const served =
      'served the current consolidated version 02016R0679-20160504 in place of 32016R0679';
    expect(result.structuredContent).toMatchObject({
      requested_celex: '32016R0679',
      celex_number: '02016R0679-20160504',
      work_uri: ACTS['02016R0679-20160504']?.uri,
      notice: expect.stringContaining(served),
    });
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text).toContain(`${kind} of the CELLAR work ${GDPR}`);
    expect(text).toContain(served);
    expect(sparql.filter(isConsolidationLookup)).toHaveLength(1);
    expect(sparql.filter(isResolutionQuery)).toHaveLength(0);
  });

  describe('characterization: the forms CELLAR serves without an alias lookup', () => {
    it('dereferences a CELLAR work URI to its CELEX, with no further work_uri lookup', async () => {
      const { output, notice } = await served(GDPR);

      expect(output.celex_number).toBe('32016R0679');
      expect(output.work_uri).toBe(GDPR);
      expect(notice).toBeUndefined();
      expect(queryRoles(sparql)).toEqual(roles('work_dereference', ...LEGISLATION));
    });

    it('serves a resource/celex alias as the CELEX it names, sending no work_uri lookup', async () => {
      const { output, notice } = await served(
        'http://publications.europa.eu/resource/celex/32016R0679',
      );

      expect(output.celex_number).toBe('32016R0679');
      expect(output.work_uri).toBe(GDPR);
      expect(notice).toBeUndefined();
      expect(queryRoles(sparql)).toEqual(roles(...LEGISLATION));
    });

    it.each([
      ['an', 'expression', GDPR_BELOW.expression],
      ['a', 'manifestation', GDPR_BELOW.manifestation],
      ['an', 'item', GDPR_BELOW.item],
    ])(
      'serves %s %s URI as its work, in the dereference and one owner lookup',
      async (article, kind, uri) => {
        const { output, notice, text } = await served(uri);

        expect(output.celex_number).toBe('32016R0679');
        expect(output.work_uri).toBe(GDPR);
        expect(notice).toBe(
          `work_uri names ${article} ${kind} of the CELLAR work ${GDPR}, not a work; served that work, CELEX 32016R0679. ${ADDRESS_DIRECTLY}`,
        );
        expect(text).toContain(notice);
        expect(queryRoles(sparql)).toEqual(roles('work_dereference', 'work_owner', ...LEGISLATION));
      },
    );

    it('fails an alias no CELLAR resource records not_found with the contract recovery, in three lookups', async () => {
      const { error, text } = await failed(INVENTED_ALIAS);

      expect(error.data.reason).toBe('not_found');
      expect(error.message).toBe(`No CELLAR work found for work URI: ${INVENTED_ALIAS}`);
      expect(error.data.recovery?.hint).toBe(NOT_FOUND_RECOVERY);
      expect(text).toContain(`Recovery: ${NOT_FOUND_RECOVERY}`);
      expect(queryRoles(sparql)).toEqual(roles('work_dereference', 'work_owner', 'work_probe'));
    });
  });

  describe('an alias is served as the work it names', () => {
    it.each([
      ['the OJ work alias', ALIASES.gdprOj.uri, `an alias of the CELLAR work ${GDPR};`],
      ['the ELI work alias', ALIASES.gdprEli.uri, `an alias of the CELLAR work ${GDPR};`],
      [
        'the uriserv expression alias',
        ALIASES.gdprUriserv.uri,
        `an alias of an expression of the CELLAR work ${GDPR}, not a work;`,
      ],
      [
        'the CELEX-namespace expression alias',
        ALIASES.gdprCelexExpression.uri,
        `an alias of an expression of the CELLAR work ${GDPR}, not a work;`,
      ],
      [
        'the OJ manifestation alias',
        ALIASES.gdprManifestation.uri,
        `an alias of a manifestation of the CELLAR work ${GDPR}, not a work;`,
      ],
      [
        'the OJ item alias',
        ALIASES.gdprItem.uri,
        `an alias of an item of the CELLAR work ${GDPR}, not a work;`,
      ],
    ])(
      'serves %s of the GDPR as 32016R0679, naming its level, the work, and the CELEX on both surfaces',
      async (_label, uri, named) => {
        const { output, notice, text } = await served(uri);

        expect(output.celex_number).toBe('32016R0679');
        expect(output.work_uri).toBe(GDPR);
        expect(notice).toBe(
          `work_uri names ${named} served that work, CELEX 32016R0679. ${ADDRESS_DIRECTLY}`,
        );
        expect(text).toContain(notice);
        // Resolved in the owner lookup the miss path already sends: no probe, no extra request.
        expect(queryRoles(sparql)).toEqual(roles('work_dereference', 'work_owner', ...LEGISLATION));
      },
    );

    it('serves REACH by its ELI alias', async () => {
      const { output, notice } = await served(ALIASES.reachEli.uri);

      expect(output.celex_number).toBe('32006R1907');
      expect(output.work_uri).toBe(ALIAS_WORKS.reach.uri);
      expect(notice).toBe(
        `work_uri names an alias of the CELLAR work ${ALIAS_WORKS.reach.uri}; served that work, CELEX 32006R1907. ${ADDRESS_DIRECTLY}`,
      );
      expect(queryRoles(sparql)).toEqual(roles('work_dereference', 'work_owner', ...LEGISLATION));
    });

    it('serves a ruling by its ECLI alias, reading it as case law', async () => {
      const { output, notice } = await served(ALIASES.schremsEcli.uri);

      expect(output.celex_number).toBe('62014CJ0362');
      expect(output.work_uri).toBe(ALIAS_WORKS.schrems.uri);
      expect(notice).toContain(`an alias of the CELLAR work ${ALIAS_WORKS.schrems.uri}`);
      expect(queryRoles(sparql)).toEqual(roles('work_dereference', 'work_owner', ...CASE_LAW));
    });

    it("names the work served when the alias names a copy, whose CELEX resolves to the ruling's own work", async () => {
      const { output, notice, text } = await served(ALIASES.schremsCopyEcli.uri);

      expect(output.celex_number).toBe('62014CJ0362');
      expect(output.work_uri).toBe(ALIAS_WORKS.schrems.uri);
      expect(notice).toBe(
        `work_uri names an alias of the CELLAR work ${ALIAS_WORKS.schremsCopy.uri}; served the work CELEX 62014CJ0362 resolves to, ${ALIAS_WORKS.schrems.uri}. ${ADDRESS_DIRECTLY}`,
      );
      expect(text).toContain(notice);
      expect(queryRoles(sparql)).toEqual(roles('work_dereference', 'work_owner', ...CASE_LAW));
    });

    it('fails an alias of a work carrying no CELEX not_found, naming the alias and its work', async () => {
      const { error, text } = await failed(ALIASES.celexless.uri);

      expect(error.data.reason).toBe('not_found');
      expect(error.message).toBe(
        `work_uri names an alias of the CELLAR work ${ALIAS_WORKS.celexless.uri}, which carries no CELEX number and cannot be fetched as a document: ${ALIASES.celexless.uri}`,
      );
      expect(text).toContain(error.message);
      expect(queryRoles(sparql)).toEqual(roles('work_dereference', 'work_owner'));
    });

    it('serves an alias of a work carrying several CELEX numbers under the lowest, with both notices', async () => {
      const [lowest] = ALIAS_WORKS.nim.celexes;
      const { output, notice } = await served(ALIASES.nimAlias.uri);

      expect(output.celex_number).toBe(lowest);
      expect(notice).toBe(
        `work_uri names an alias of the CELLAR work ${ALIAS_WORKS.nim.uri}; served that work, CELEX ${lowest}. ${ADDRESS_DIRECTLY} This work carries 3 CELEX numbers, each naming the same document; served the lowest, ${lowest}. Pass celex_number to serve it under a specific one.`,
      );
    });

    it('names the other work when CELLAR records the alias for more than one, serving the lowest URI', async () => {
      const { output, notice, text } = await served(ALIASES.shared.uri);

      // The GDPR's work URI sorts before REACH's.
      expect(output.celex_number).toBe('32016R0679');
      expect(notice).toBe(
        `work_uri names an alias of the CELLAR work ${GDPR}; served that work, CELEX 32016R0679. ${ADDRESS_DIRECTLY} CELLAR records work_uri for more than one resource: it also names an alias of the CELLAR work ${ALIAS_WORKS.reach.uri}, CELEX 32006R1907.`,
      );
      expect(text).toContain(notice);
    });
  });

  /**
   * No CELLAR resource has a URI longer than SOURCE_WORK_URI_MAX_LENGTH, so a longer
   * work_uri names no work and no owner lookup is sent for it, as eurlex_get_relations
   * sends none: it fails not_found as v0.21.2 answered it, whose lookups fit the request
   * limit where the owner lookup no longer does.
   */
  describe('a work_uri longer than any CELLAR records', () => {
    /** `prefix` padded with `fill` to `length` characters. */
    const padded = (prefix: string, fill: string, length: number) =>
      `${prefix}${fill.repeat(length - prefix.length)}`;
    const CELLAR_URI = 'http://publications.europa.eu/resource/cellar/';

    it.each([
      ['an alias', INVENTED_ALIAS, '9'],
      ['a CELLAR', CELLAR_URI, 'a'],
    ])(
      'still looks up the owner of %s URI of exactly the longest length, then probes it',
      async (_label, prefix, fill) => {
        const uri = padded(prefix, fill, SOURCE_WORK_URI_MAX_LENGTH);
        const { error } = await failed(uri);

        expect(error.data.reason).toBe('not_found');
        expect(error.message).toBe(`No CELLAR work found for work URI: ${uri}`);
        expect(queryRoles(sparql)).toEqual(roles('work_dereference', 'work_owner', 'work_probe'));
      },
    );

    it.each([
      ['an alias', SOURCE_WORK_URI_MAX_LENGTH + 1, INVENTED_ALIAS, '9'],
      ['an alias', 1_062, INVENTED_ALIAS, '9'],
      ['a CELLAR', 906, CELLAR_URI, 'a'],
      ['a CELLAR', 2_400, CELLAR_URI, 'a'],
    ])(
      'fails %s URI of %i characters not_found with the contract recovery, sending no owner lookup',
      async (_label, length, prefix, fill) => {
        const uri = padded(prefix, fill, length);
        const { error, text } = await failed(uri);

        expect(error.data.reason).toBe('not_found');
        expect(error.message).toBe(`No CELLAR work found for work URI: ${uri}`);
        expect(error.data.recovery?.hint).toBe(NOT_FOUND_RECOVERY);
        expect(text).toContain(`Recovery: ${NOT_FOUND_RECOVERY}`);
        expect(queryRoles(sparql)).toEqual(roles('work_dereference', 'work_probe'));
      },
    );

    it('still refuses a URI too long for the dereference, sending nothing', async () => {
      const { error } = await failed(padded(CELLAR_URI, 'a', 8_000));

      expect(error.data.reason).toBe('request_too_large');
      expect(sparql).toEqual([]);
    });

    it.each([
      [SOURCE_WORK_URI_MAX_LENGTH, roles('resolution', 'work_owner')],
      [SOURCE_WORK_URI_MAX_LENGTH + 1, roles('resolution')],
      [1_062, roles('resolution')],
      [5_000, roles('resolution')],
    ])(
      'fails a resource/celex alias of %i characters whose CELEX no work carries not_found as that CELEX',
      async (length, sent) => {
        const uri = padded(INVENTED_COPY_ALIAS, '9', length);
        const { error } = await failed(uri);

        expect(error.data.reason).toBe('not_found');
        expect(error.message).toBe(
          `No CELLAR work found for CELEX: ${uri.slice(uri.lastIndexOf('/') + 1)}`,
        );
        expect(error.data.recovery?.hint).toBe(NOT_FOUND_RECOVERY);
        expect(queryRoles(sparql)).toEqual(sent);
      },
    );
  });

  /**
   * A `resource/celex/{CELEX}` alias is read as the CELEX it names, which no work
   * carries when the alias is a copy's (`…_1`) or a second work's (`…_EXT`): the CELEX
   * resolution that read already sends answers that, and only then is the alias looked
   * up as an `owl:sameAs` object.
   */
  describe('a resource/celex alias naming a CELEX no work carries', () => {
    const T181 = ALIAS_WORKS.t181.uri;

    it.each([
      ['a do_not_index copy', ALIASES.t181CopyCelex.uri, ALIAS_WORKS.t181Copy.uri],
      ['a second work', ALIASES.t181ExtCelex.uri, ALIAS_WORKS.t181Ext.uri],
    ])(
      "serves the alias of %s as its CELEX, from the work that CELEX resolves to, in the resolution's miss and one owner lookup",
      async (_label, alias, holder) => {
        const { output, notice, text } = await served(alias);

        expect(output.celex_number).toBe('62022TJ0181');
        expect(output.work_uri).toBe(T181);
        expect(notice).toBe(
          `work_uri names an alias of the CELLAR work ${holder}; served the work CELEX 62022TJ0181 resolves to, ${T181}. ${ADDRESS_DIRECTLY}`,
        );
        expect(text).toContain(notice);
        expect(queryRoles(sparql)).toEqual(roles('resolution', 'work_owner', ...CASE_LAW));
        // Neither the dereference nor the probe: an alias holds no triples of its own.
        expect(sparql.filter((q) => q.includes(`<${alias}>`))).toHaveLength(1);
      },
    );

    it('serves a resource/celex alias whose CELEX several works carry as that CELEX, sending no owner lookup', async () => {
      const { output, notice } = await served(
        'http://publications.europa.eu/resource/celex/62022TJ0181',
      );

      expect(output.celex_number).toBe('62022TJ0181');
      expect(output.work_uri).toBe(T181);
      expect(notice).toBeUndefined();
      expect(queryRoles(sparql)).toEqual(roles(...CASE_LAW));
    });

    it('fails a copy-suffixed alias no CELLAR resource records not_found as the CELEX it names', async () => {
      const { error, text } = await failed(INVENTED_COPY_ALIAS);

      expect(error.data.reason).toBe('not_found');
      expect(error.message).toBe('No CELLAR work found for CELEX: 62022TJ9999_1');
      expect(error.data.recovery?.hint).toBe(NOT_FOUND_RECOVERY);
      expect(text).toContain(`Recovery: ${NOT_FOUND_RECOVERY}`);
      expect(queryRoles(sparql)).toEqual(roles('resolution', 'work_owner'));
    });

    it('serves partial consolidated replicas by bare work_uri, ELI alias, and below-work expression URI without re-resolving CELEX (#295)', async () => {
      consolidated = true;
      const bare = await served(ALIAS_WORKS.batteriesPartial.uri);
      expect(bare.output.celex_number).toBe('02023R1542-20261111');
      expect(bare.output.work_uri).toBe(ALIAS_WORKS.batteriesPartial.uri);
      expect(sparql.filter(isResolutionQuery)).toEqual([]);

      sparql = [];
      const alias = await served(ALIASES.batteriesPartialEli.uri);
      expect(alias.output.celex_number).toBe('02023R1542-20261111');
      expect(alias.output.work_uri).toBe(ALIAS_WORKS.batteriesPartial.uri);
      expect(alias.notice).toContain(
        `an alias of the CELLAR work ${ALIAS_WORKS.batteriesPartial.uri}`,
      );
      expect(sparql.filter(isResolutionQuery)).toEqual([]);

      sparql = [];
      const expr = await served(BATTERIES_PARTIAL_BELOW.expression);
      expect(expr.output.celex_number).toBe('02023R1542-20261111');
      expect(expr.output.work_uri).toBe(ALIAS_WORKS.batteriesPartial.uri);
      expect(expr.notice).toContain(
        `an expression of the CELLAR work ${ALIAS_WORKS.batteriesPartial.uri}`,
      );
      expect(sparql.filter(isResolutionQuery)).toEqual([]);
    });
  });
});
