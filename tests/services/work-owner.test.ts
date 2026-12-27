/**
 * @fileoverview The owning-work lookup a work_uri reaches when it is not a work's own
 * URI (#158, #228, #233): the query's arms, what its rows read as, and every level of
 * resource or alias it resolves, against a stub CELLAR that finds an alias only as the
 * object of `owl:sameAs`.
 * @module tests/services/work-owner.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it } from 'vitest';
import { SOURCE_WORK_URI_MAX_LENGTH } from '@/services/cellar-sparql/relation-traversal.js';
import {
  CELLAR_REQUEST_LIMIT_BYTES,
  sparqlRequestBytes,
} from '@/services/cellar-sparql/sparql-request-body.js';
import {
  describeOwner,
  isCellarWorkUri,
  namesBelowWork,
  otherOwnerNotice,
  readWorkOwners,
  resolveWorkOwners,
  traversalSource,
  type WorkOwner,
  workOwnerQuery,
} from '@/services/cellar-sparql/work-owner.js';
import {
  ALIAS_WORKS,
  ALIASES,
  answerWorkUriLookup,
  BATTERIES_PARTIAL_BELOW,
  GDPR_BELOW,
  INVENTED_ALIAS,
} from '../fixtures/cellar-aliases.js';
import { CELLAR } from '../fixtures/cellar-works.js';

const SAME_AS = '<http://www.w3.org/2002/07/owl#sameAs>';
const GDPR = ALIAS_WORKS.gdpr.uri;

/** The stub CELLAR as the service's `query`. */
const stubCellar = {
  query: async (query: string) => answerWorkUriLookup(query) ?? [],
};

const literal = (value: string) => ({ type: 'literal', value });
const uri = (value: string) => ({ type: 'uri', value });

describe('workOwnerQuery', () => {
  const alias = ALIASES.gdprOj.uri;
  const query = workOwnerQuery(alias);

  it('keeps the arms from the URI itself as they were', () => {
    expect(query).toContain(
      `{ <${alias}> cdm:expression_belongs_to_work ?work . BIND("expression" AS ?kind) }`,
    );
    expect(query).toContain(
      `{ <${alias}> cdm:item_belongs_to_manifestation ?manifestation . ?manifestation cdm:manifestation_manifests_expression ?expression . ?expression cdm:expression_belongs_to_work ?work . BIND("item" AS ?kind) }`,
    );
  });

  it('looks the URI up as the object of owl:sameAs, once per level, the work arm typed as a work', () => {
    expect(query.split(`${SAME_AS} <${alias}>`)).toHaveLength(5);
    expect(query).toContain(
      `{ ?work ${SAME_AS} <${alias}> . ?work a ?workType . ?workType <http://www.w3.org/2000/01/rdf-schema#subClassOf>* cdm:work . BIND("work alias" AS ?kind) }`,
    );
    expect(query).toContain(
      `{ ?aliased ${SAME_AS} <${alias}> . ?aliased cdm:manifestation_manifests_expression ?expression . ?expression cdm:expression_belongs_to_work ?work . BIND("manifestation alias" AS ?kind) }`,
    );
    // Never as a subject: an alias holds no triples of its own.
    expect(query).not.toContain(`<${alias}> ${SAME_AS}`);
  });

  it('counts every CELEX outside the arms and returns two works at most, lowest first', () => {
    const [sub, outer = ''] = query.split('OPTIONAL');
    expect(sub).toContain('SELECT ?work ?kind WHERE {');
    expect(sub?.match(/BIND\("/g)).toHaveLength(7);
    expect(outer).toContain('?work cdm:resource_legal_id_celex ?celexValue');
    expect(query.endsWith('GROUP BY ?work ?kind ORDER BY ?work LIMIT 2')).toBe(true);
  });

  it("reads, outside the arms, whether the work carries a CELEX's resource/celex alias", () => {
    expect(query).toContain(
      `OPTIONAL { ?work ${SAME_AS} ?ownCelexAlias . FILTER(STRSTARTS(STR(?ownCelexAlias), "http://publications.europa.eu/resource/celex/")) }`,
    );
    expect(query).toContain(
      '(MAX(IF(STR(?ownCelexAlias) = CONCAT("http://publications.europa.eu/resource/celex/", ENCODE_FOR_URI(STR(?celexValue))), 1, 0)) AS ?celexAliasHeld)',
    );
    // Looked up by the work as subject, never inside the arms.
    const arms = query.slice(
      query.indexOf('SELECT ?work ?kind WHERE {'),
      query.indexOf('OPTIONAL'),
    );
    expect(arms).toContain('BIND("item alias" AS ?kind)');
    expect(arms).not.toContain('?ownCelexAlias');
  });

  it('stays within the request limit for the longest URI eurlex_get_relations sends', () => {
    const longest = `${INVENTED_ALIAS}${'9'.repeat(SOURCE_WORK_URI_MAX_LENGTH - INVENTED_ALIAS.length)}`;
    expect(longest).toHaveLength(SOURCE_WORK_URI_MAX_LENGTH);
    expect(sparqlRequestBytes(workOwnerQuery(longest))).toBeLessThan(CELLAR_REQUEST_LIMIT_BYTES);
  });
});

describe('readWorkOwners', () => {
  const row = (
    work: string,
    kind: string,
    celexCount: string,
    celex?: string,
    celexAliasHeld?: string,
  ) => ({
    work: uri(work),
    kind: literal(kind),
    celexCount: literal(celexCount),
    ...(celex ? { celex: literal(celex) } : {}),
    ...(celexAliasHeld ? { celexAliasHeld: literal(celexAliasHeld) } : {}),
  });

  it('reads each distinct work once, in row order, with its CELEX, count, and CELEX alias', () => {
    expect(
      readWorkOwners([
        row(`${CELLAR}a`, 'work alias', '3', '71989L0391CZE_225030', '1'),
        row(`${CELLAR}a`, 'expression alias', '3', '71989L0391CZE_225030', '1'),
        row(`${CELLAR}b`, 'item', '0', undefined, '0'),
        row(`${CELLAR}c`, 'work alias', '1', '62022TJ0181', '0'),
      ]),
    ).toEqual([
      {
        work: `${CELLAR}a`,
        kind: 'work alias',
        celexCount: 3,
        celex: '71989L0391CZE_225030',
        holdsCelexAlias: true,
      },
      { work: `${CELLAR}b`, kind: 'item', celexCount: 0, holdsCelexAlias: false },
      {
        work: `${CELLAR}c`,
        kind: 'work alias',
        celexCount: 1,
        celex: '62022TJ0181',
        holdsCelexAlias: false,
      },
    ]);
  });

  it('reads a row CELLAR returned without the CELEX-alias flag as not holding it', () => {
    expect(readWorkOwners([row(`${CELLAR}a`, 'work alias', '1', '32016R0679')])).toEqual([
      {
        work: `${CELLAR}a`,
        kind: 'work alias',
        celexCount: 1,
        celex: '32016R0679',
        holdsCelexAlias: false,
      },
    ]);
  });

  it('reads no owner from no row, or from a row naming no work or a kind the query never binds', () => {
    expect(readWorkOwners([])).toEqual([]);
    expect(readWorkOwners([{ kind: literal('item'), celexCount: literal('0') }])).toEqual([]);
    expect(readWorkOwners([row(`${CELLAR}a`, 'dossier alias', '1', '32016R0679')])).toEqual([]);
  });
});

describe('describeOwner', () => {
  const owner = (kind: WorkOwner['kind']): WorkOwner => ({
    work: GDPR,
    kind,
    celexCount: 1,
    holdsCelexAlias: true,
  });

  it.each([
    ['expression', `an expression of the CELLAR work ${GDPR}`, true],
    ['manifestation', `a manifestation of the CELLAR work ${GDPR}`, true],
    ['item', `an item of the CELLAR work ${GDPR}`, true],
    ['work alias', `an alias of the CELLAR work ${GDPR}`, false],
    ['expression alias', `an alias of an expression of the CELLAR work ${GDPR}`, true],
    ['manifestation alias', `an alias of a manifestation of the CELLAR work ${GDPR}`, true],
    ['item alias', `an alias of an item of the CELLAR work ${GDPR}`, true],
  ] as const)('reads %s as "%s"', (kind, described, below) => {
    expect(describeOwner(owner(kind))).toBe(described);
    expect(namesBelowWork(owner(kind))).toBe(below);
  });

  it('names a second work with its CELEX when it carries one', () => {
    expect(otherOwnerNotice({ ...owner('work alias'), celex: '32016R0679' })).toBe(
      `CELLAR records work_uri for more than one resource: it also names an alias of the CELLAR work ${GDPR}, CELEX 32016R0679.`,
    );
    expect(otherOwnerNotice({ ...owner('item alias'), celexCount: 0 })).toBe(
      `CELLAR records work_uri for more than one resource: it also names an alias of an item of the CELLAR work ${GDPR}.`,
    );
  });
});

/**
 * CELLAR mints a work as `…/cellar/{id}` and every resource below it by suffixing that
 * id (`.0006`, `.0006.03`, `.0006.03/DOC_1`); no dated work of 18,403 sampled carried a
 * `.` or `/` in its id.
 */
describe('isCellarWorkUri', () => {
  it.each([
    [GDPR, true],
    [ALIAS_WORKS.celexless.uri, true],
    [GDPR_BELOW.expression, false],
    [GDPR_BELOW.manifestation, false],
    [GDPR_BELOW.item, false],
    [`${CELLAR}`, false],
    [ALIASES.gdprEli.uri, false],
    ['http://publications.europa.eu/resource/celex/32016R0679', false],
    ['http://eurovoc.europa.eu/2828', false],
  ])('%s → %s', (value, expected) => {
    expect(isCellarWorkUri(value)).toBe(expected);
  });
});

describe('resolveWorkOwners', () => {
  const ctx = createMockContext();
  const resolve = (value: string) => resolveWorkOwners(stubCellar, value, ctx);

  it.each([
    ['a work alias', ALIASES.gdprEli.uri, 'work alias'],
    ['an expression alias', ALIASES.gdprUriserv.uri, 'expression alias'],
    ['a manifestation alias', ALIASES.gdprManifestation.uri, 'manifestation alias'],
    ['an item alias', ALIASES.gdprItem.uri, 'item alias'],
    ['an expression', GDPR_BELOW.expression, 'expression'],
    ['a manifestation', GDPR_BELOW.manifestation, 'manifestation'],
    ['an item', GDPR_BELOW.item, 'item'],
  ])('resolves %s to the GDPR', async (_label, value, kind) => {
    expect(await resolve(value)).toEqual([
      { work: GDPR, kind, celexCount: 1, celex: '32016R0679', holdsCelexAlias: true },
    ]);
  });

  it('resolves a work alias of a work carrying no CELEX, with none', async () => {
    expect(await resolve(ALIASES.celexless.uri)).toEqual([
      {
        work: ALIAS_WORKS.celexless.uri,
        kind: 'work alias',
        celexCount: 0,
        holdsCelexAlias: false,
      },
    ]);
  });

  it.each([
    ['a do_not_index copy', ALIASES.t181CopyCelex.uri, ALIAS_WORKS.t181Copy.uri],
    ['a second work', ALIASES.t181ExtCelex.uri, ALIAS_WORKS.t181Ext.uri],
  ])(
    'resolves the CELEX-namespace alias of %s to it, as a work not holding its CELEX alias',
    async (_label, alias, holder) => {
      expect(await resolve(alias)).toEqual([
        {
          work: holder,
          kind: 'work alias',
          celexCount: 1,
          celex: '62022TJ0181',
          holdsCelexAlias: false,
        },
      ]);
    },
  );

  it('resolves an alias recorded for two works to both, lowest URI first', async () => {
    expect((await resolve(ALIASES.shared.uri)).map((owner) => owner.work)).toEqual([
      GDPR,
      ALIAS_WORKS.reach.uri,
    ]);
  });

  it('resolves an alias no resource records, and a work URI, to nothing', async () => {
    expect(await resolve(INVENTED_ALIAS)).toEqual([]);
    expect(await resolve(GDPR)).toEqual([]);
  });

  /**
   * #295 reproducing tests: partial consolidated replicas carry `act_consolidated_date`
   * and an `owl:sameAs` `resource/celex/` alias without `cdm:resource_legal_id_celex`.
   */
  it('resolves aliases and expressions of partial consolidated replicas with decoded CELEX and holdsCelexAlias true (#295)', async () => {
    expect(await resolve(ALIASES.batteriesPartialEli.uri)).toEqual([
      {
        work: ALIAS_WORKS.batteriesPartial.uri,
        kind: 'work alias',
        celexCount: 1,
        celex: '02023R1542-20261111',
        holdsCelexAlias: true,
      },
    ]);
    expect(await resolve(BATTERIES_PARTIAL_BELOW.expression)).toEqual([
      {
        work: ALIAS_WORKS.batteriesPartial.uri,
        kind: 'expression',
        celexCount: 1,
        celex: '02023R1542-20261111',
        holdsCelexAlias: true,
      },
    ]);
    expect(await resolve(ALIASES.ecbPartialEli.uri)).toEqual([
      {
        work: ALIAS_WORKS.ecbPartial.uri,
        kind: 'work alias',
        celexCount: 1,
        celex: '02014D0029(01)-20170822',
        holdsCelexAlias: true,
      },
    ]);
    // A CELEX-less consolidated work (no resource/celex/ alias) stays CELEX-less.
    expect(await resolve(ALIASES.celexlessConsAlias.uri)).toEqual([
      {
        work: ALIAS_WORKS.celexlessCons.uri,
        kind: 'work alias',
        celexCount: 0,
        holdsCelexAlias: false,
      },
    ]);
  });

  it('traversalSource reads partial consolidated bare work URIs via act_consolidated_date + resource/celex/ alias (#295)', async () => {
    const svc = { ...stubCellar, timeoutMs: 5_000 };
    expect(await traversalSource(svc, ALIAS_WORKS.batteriesPartial.uri, true, ctx)).toEqual({
      kind: 'direct',
      celex: '02023R1542-20261111',
    });
    expect(await traversalSource(svc, ALIAS_WORKS.ecbPartial.uri, true, ctx)).toEqual({
      kind: 'direct',
      celex: '02014D0029(01)-20170822',
    });
    expect(await traversalSource(svc, ALIAS_WORKS.celexlessCons.uri, true, ctx)).toEqual({
      kind: 'direct',
    });
  });
});
