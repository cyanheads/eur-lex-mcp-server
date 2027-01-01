/**
 * @fileoverview Relation paging and provisions through the actual CELLAR service and wire contract.
 * @module tests/tools/eurlex-get-relations.service.test
 */

import { createHash } from 'node:crypto';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { eurlex_get_relations } from '@/mcp-server/tools/definitions/eurlex-get-relations.tool.js';
import { SOURCE_WORK_URI_MAX_LENGTH } from '@/services/cellar-sparql/cellar-read.js';
import { initCellarSparqlService } from '@/services/cellar-sparql/cellar-sparql-service.js';
import { CELEX_SECTORS } from '@/services/cellar-sparql/keyword-match.js';
import {
  MEMBER_STATE_CODES,
  RELATION_TYPES,
  traverseRelations,
} from '@/services/cellar-sparql/relation-traversal.js';
import {
  CELLAR_REQUEST_LIMIT_BYTES,
  sparqlRequestBytes,
} from '@/services/cellar-sparql/sparql-request-body.js';
import { CELLAR, isResolutionQuery, requestedCelex } from '../fixtures/cellar-works.js';
import { relationPage } from '../helpers/cellar-wire.js';
import { readCommonMark } from '../helpers/commonmark.js';

afterEach(() => vi.unstubAllGlobals());

/** The actual CELLAR service, pointed at a stubbed endpoint with a 100-row ceiling. */
function initService() {
  initCellarSparqlService({} as AppConfig, {} as StorageService, {
    cellarSparqlEndpoint: 'http://cellar.test/sparql',
    eurLexContentBaseUrl: 'http://content.test',
    sparqlQueryTimeoutMs: 5000,
    maxSparqlResults: 100,
  });
}

function multiDirectionPages() {
  initService();
  const title = 'é漢😀"\\\r\n'.repeat(300);
  const bindings = (direction: string, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      relatedWork: { type: 'uri', value: `http://example.test/shared-${i}` },
      direction: { type: 'literal', value: direction },
      relatedTitleMax: { type: 'literal', value: title },
    }));
  const arms = [bindings('incoming', 31), bindings('outgoing', 4)];
  const queries: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const query = String(init.body);
      queries.push(query);
      const match = /LIMIT (\d+) OFFSET (\d+)/.exec(query);
      const rows =
        query.includes('cdm:work_cites_work') && match
          ? arms.flatMap((arm) => arm.slice(Number(match[2]), Number(match[2]) + Number(match[1])))
          : [];
      return new Response(
        JSON.stringify({
          head: { vars: ['relatedWork', 'direction', 'relatedTitleMax'] },
          results: { bindings: rows },
        }),
      );
    }),
  );
  return { input: { work_uri: 'http://example.test/source' }, title, queries };
}

it('preserves omitted/all equivalence on actual-service multi-direction pages', async () => {
  const { input, queries } = multiDirectionPages();
  const first = await runToolContract(eurlex_get_relations, input);
  expect(first.isError).not.toBe(true);
  const explicit = await runToolContract(eurlex_get_relations, {
    ...input,
    relation_types: [...RELATION_TYPES],
  });
  expect(explicit).toEqual(first);
  expect(queries.every((query) => query.startsWith('PREFIX'))).toBe(true);
});

it('walks actual-service multi-direction pages to exhaustion', async () => {
  const { input, title, queries } = multiDirectionPages();
  const keys: string[] = [];
  let offset = 0;
  let calls = 0;
  for (; calls < 40; calls++) {
    const result = await runToolContract(eurlex_get_relations, { ...input, offset });
    expect(result.isError).not.toBe(true);
    const page = result.structuredContent as {
      relations: { direction: string; related_work_uri: string; related_title: string }[];
      next_offset?: number;
      has_more: boolean;
      cap?: number;
    };
    const rendered = result.content.flatMap((block) =>
      block.type === 'text' ? [readCommonMark(block.text)] : [],
    );
    for (const row of page.relations) {
      keys.push(`${row.direction}:${row.related_work_uri}`);
      expect(row.related_title).toBe(title);
      // content[] carries the title escaped; a CommonMark reader gets it back verbatim (CR preserved).
      expect(rendered.some((text) => text.includes(title))).toBe(true);
    }
    if (offset >= 4) expect(page.relations.every((row) => row.direction === 'incoming')).toBe(true);
    if (!page.has_more) break;
    if (page.next_offset === undefined) throw new Error('Missing continuation');
    // The default limit of 10 is the page: every arm serves it whole (#183).
    expect(page.cap).toBe(10);
    expect(page.next_offset).toBe(offset + 10);
    offset = page.next_offset;
  }
  // 31 incoming rows at 10 a page: the walk ends on its fourth call, at offset 30.
  expect(calls).toBe(3);
  expect(offset).toBe(30);
  expect(keys.toSorted()).toEqual(
    [
      ...Array.from({ length: 31 }, (_, i) => `incoming:http://example.test/shared-${i}`),
      ...Array.from({ length: 4 }, (_, i) => `outgoing:http://example.test/shared-${i}`),
    ].toSorted(),
  );
  expect(new Set(keys).size).toBe(35);
  expect(queries.every((query) => query.startsWith('PREFIX'))).toBe(true);
});

it('sends related_sectors through the actual service inside each arm and pages matching works only (#191)', async () => {
  initService();
  /** One direction's related works, newest first; `-` marks a work with no CELEX. */
  const works = (direction: string, sectors: string[]) =>
    sectors.map((sector, i) => ({
      work: `http://example.test/${direction}-${i}`,
      ...(sector === '-' ? {} : { celex: `${sector}2020R${String(i).padStart(4, '0')}` }),
    }));
  const arms: Record<string, { work: string; celex?: string }[]> = {
    outgoing: works('outgoing', ['3', '5', '-', '3']),
    incoming: works('incoming', ['6', '3', '-', '3', '5', '3']),
  };
  const queries: string[] = [];
  let identityLookups = 0;
  let aliasLookups = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const query = String(init.body);
      // An incoming arm reads the work's CELEX identity first (#199); it names none here.
      if (query.includes('SELECT ?sourceCelex WHERE')) identityLookups++;
      // A work_uri outside CELLAR's namespace is looked up as an alias first (#233); it is none here.
      else if (query.includes('SELECT ?work ?kind')) aliasLookups++;
      else queries.push(query);
      // CELLAR: each arm keeps the CELEX-bearing works its SUBSTR test lists, then pages.
      const bindings = query.includes('cdm:work_cites_work')
        ? query.split(' UNION ').flatMap((arm) => {
            const direction = arm.includes('BIND("incoming" AS ?direction)')
              ? 'incoming'
              : 'outgoing';
            const [, limit = '0', offset = '0'] = /LIMIT (\d+) OFFSET (\d+)/.exec(arm) ?? [];
            const listed =
              /SUBSTR\(STR\(\?relatedCelex\), 1, 1\) IN \(([^)]*)\)/.exec(arm)?.[1] ?? '';
            return (arms[direction] ?? [])
              .filter((w) => w.celex && listed.includes(`"${w.celex[0]}"`))
              .slice(Number(offset), Number(offset) + Number(limit))
              .map((w) => ({
                relatedWork: { type: 'uri', value: w.work },
                direction: { type: 'literal', value: direction },
                relatedCelexSample: { type: 'literal', value: w.celex },
              }));
          })
        : [];
      return new Response(JSON.stringify({ head: { vars: [] }, results: { bindings } }));
    }),
  );

  const keys: string[] = [];
  const hasMore: boolean[] = [];
  let offset: number | undefined = 0;
  while (offset !== undefined) {
    const result = await runToolContract(eurlex_get_relations, {
      work_uri: 'http://example.test/source',
      relation_types: ['cites'],
      related_sectors: ['3'],
      limit: 2,
      offset,
    });
    expect(result.isError).not.toBe(true);
    const page = eurlex_get_relations.output.parse(result.structuredContent);
    for (const row of page.relations) keys.push(`${row.direction}:${row.related_celex_number}`);
    hasMore.push(page.has_more);
    offset = page.next_offset;
  }

  // Two outgoing and three incoming sector-3 works at 2 a page: two pages.
  expect(hasMore).toEqual([true, false]);
  expect(keys.toSorted()).toEqual(
    [
      'outgoing:32020R0000',
      'outgoing:32020R0003',
      'incoming:32020R0001',
      'incoming:32020R0003',
      'incoming:32020R0005',
    ].toSorted(),
  );
  expect(queries).toHaveLength(2);
  expect(identityLookups).toBe(2);
  expect(aliasLookups).toBe(2);
  for (const query of queries) {
    expect(query.startsWith('PREFIX')).toBe(true);
    expect(query.split('FILTER(SUBSTR(STR(?relatedCelex), 1, 1) IN ("3"))')).toHaveLength(3);
  }
});

it('reads all of an edge’s provisions through the actual service, past its row ceiling (#168)', async () => {
  initService();
  const fd = 'http://publications.europa.eu/resource/authority/fd_370';
  const amended = 'http://example.test/32013R0575';
  // 755 designators on one edge, each recorded twice, as 32024R1623 amends 32013R0575.
  const locations = Array.from(
    { length: 755 },
    (_, i) => `{AR|${fd}/AR} ${i + 1} {PA|${fd}/PA} ${(i % 9) + 1}`,
  );
  const sent: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      if (new URL(url).hostname !== 'cellar.test') throw new Error(`Unexpected host: ${url}`);
      const query = String(init.body);
      sent.push(query);
      const bindings = query.includes('?location')
        ? [...locations, ...locations].map((location) => ({
            relatedWork: { type: 'uri', value: amended },
            location: { type: 'literal', value: location },
          }))
        : query.includes('cdm:resource_legal_amends_resource_legal ?relatedWork')
          ? [
              {
                relatedWork: { type: 'uri', value: amended },
                direction: { type: 'literal', value: 'outgoing' },
                relatedCelexSample: { type: 'literal', value: '32013R0575' },
              },
            ]
          : [];
      return new Response(JSON.stringify({ head: { vars: [] }, results: { bindings } }));
    }),
  );

  const result = await runToolContract(eurlex_get_relations, {
    work_uri: 'http://example.test/32024R1623',
    relation_types: ['amends'],
  });

  const page = eurlex_get_relations.output.parse(result.structuredContent);
  const provisions = page.relations[0]?.provisions ?? [];
  expect(provisions).toHaveLength(755);
  expect(provisions).toContain('AR 43 PA 7');
  expect(provisions.some((p) => p.includes('{'))).toBe(false);
  const followUp = sent.find((query) => query.includes('?location')) ?? '';
  // The internal path leaves the LIMIT-less follow-up uncapped.
  expect(followUp).not.toMatch(/LIMIT/);
  expect(followUp.startsWith('PREFIX')).toBe(true);
  // Every provision rides the row, with nothing withheld and no notice (#183).
  expect(result.structuredContent).not.toHaveProperty('notice');
});

/**
 * The relation page, provisions follow-up, and per-member-state count queries a call
 * sends, through the actual service, sorted (the types run concurrently). CELEX
 * resolution and the held-CELEX lookup belong to their own modules and are left out.
 * Every page answers three rows per direction, so every annotated type sends its
 * follow-up; each CELEX resolves to `work-{CELEX}`.
 */
async function relationQueriesFor(input: Record<string, unknown>): Promise<string[]> {
  initService();
  const sent: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const query = String(init.body);
      if (isResolutionQuery(query)) {
        const bindings = requestedCelex(query).map((value) => ({
          celexNumber: { type: 'literal', value },
          work: { type: 'uri', value: `${CELLAR}work-${value}` },
        }));
        return new Response(JSON.stringify({ head: { vars: [] }, results: { bindings } }));
      }
      sent.push(query);
      const directions = ['outgoing', 'incoming'].filter((d) =>
        query.includes(`BIND("${d}" AS ?direction)`),
      );
      const bindings = directions.flatMap((direction) =>
        [0, 1, 2].map((i) => ({
          relatedWork: { type: 'uri', value: `${CELLAR}row-${direction}-${i}` },
          direction: { type: 'literal', value: direction },
        })),
      );
      return new Response(JSON.stringify({ head: { vars: [] }, results: { bindings } }));
    }),
  );
  const result = await runToolContract(eurlex_get_relations, input);
  expect(result.isError).not.toBe(true);
  return sent.toSorted();
}

/**
 * The exclusion of copies (#209) as a query applies it to `related`: a `FILTER NOT
 * EXISTS` binding the related work's own CELEX to `variable`, then another work holding
 * that CELEX and carrying its `owl:sameAs` alias, on one line.
 */
const copyExclusion = (related: string, variable: string) =>
  `FILTER NOT EXISTS { ${related} cdm:resource_legal_id_celex ${variable} . ?aliasRival cdm:resource_legal_id_celex ${variable} . ?aliasRival <http://www.w3.org/2002/07/owl#sameAs> ?rivalAlias . FILTER(?aliasRival != ${related} && ?rivalAlias = IRI(CONCAT("http://publications.europa.eu/resource/celex/", ENCODE_FOR_URI(STR(${variable}))))) }`;

/** The CELEX variable of each copy exclusion `text` applies to `related`, in order. */
function copyExclusionVariables(text: string, related: string): string[] {
  const opener = new RegExp(
    `FILTER NOT EXISTS \\{ \\${related} cdm:resource_legal_id_celex (\\?\\w+) \\. `,
    'g',
  );
  return [...text.matchAll(opener)].flatMap((match) => {
    const variable = match[1] ?? '';
    return text.startsWith(copyExclusion(related, variable), match.index) ? [variable] : [];
  });
}

/** `query` with the copy exclusion (#209) cut from its relation arms, for assertions on the rest of an arm. */
function withoutCopyExclusion(query: string): string {
  return copyExclusionVariables(query, '?relatedWork').reduce(
    (text, variable) => text.replaceAll(`\n    ${copyExclusion('?relatedWork', variable)}`, ''),
    query,
  );
}

/** `query` with the journal-date (#260) and notification-date (#221) clauses cut from national_transposition and its summary. */
function withoutMeasureDates(query: string): string {
  return query
    .replace(' (MIN(STR(?publicationDate)) AS ?publicationDateMin)', '')
    .replace(
      '\n  OPTIONAL {\n    ?relatedWork cdm:measure_national_implementing_date_official_journal ?publicationDate .\n    FILTER(STR(?publicationDate) NOT IN ("1001-01-01", "1002-02-02"))\n  }',
      '',
    )
    .replace(' (MIN(STR(?notificationDate)) AS ?notificationDateMin)', '')
    .replace(
      ' (MIN(STR(?notificationDate)) AS ?firstNotification) (MAX(STR(?notificationDate)) AS ?lastNotification)',
      '',
    )
    .replace(
      /\n {2}OPTIONAL \{\n {4}\?(?:relatedWork|measure) cdm:measure_national_implementing_date_notification \?notificationDate \.\n {4}FILTER\(STR\(\?notificationDate\) NOT IN \("1001-01-01", "1002-02-02"\)\)\n {2}\}/g,
      '',
    );
}

/**
 * Rewrite the #295 consolidated_version UNION + act_consolidated_date fallback arm back
 * to its pre-#295 shape for the historical #199 digest check over all other arms.
 */
function withoutConsolidatedAliasFallback(query: string): string {
  return query.replace(
    `    {
      ?relatedWork cdm:resource_legal_id_celex ?ownCelex .
      BIND(STR(?ownCelex) AS ?relatedCelex)
    }
    UNION
    {
      ?relatedWork <http://www.w3.org/2002/07/owl#sameAs> ?celexAlias .
      FILTER(STRSTARTS(STR(?celexAlias), "http://publications.europa.eu/resource/celex/"))
      BIND(STRAFTER(STR(?celexAlias), "http://publications.europa.eu/resource/celex/") AS ?relatedCelex)
    }
    OPTIONAL { ?relatedWork cdm:work_date_document ?docDate . }
    OPTIONAL { ?relatedWork cdm:act_consolidated_date ?consDate . }
    BIND(COALESCE(STR(?docDate), STR(?consDate)) AS ?relatedDate)`,
    `    ?relatedWork cdm:resource_legal_id_celex ?relatedCelex .
    OPTIONAL { ?relatedWork cdm:work_date_document ?relatedDate . }`,
  );
}

const OUTGOING_TYPES = RELATION_TYPES.filter((type) =>
  ['amends', 'repeals', 'implicitly_repeals', 'legal_basis', 'interprets', 'adopts'].includes(type),
);

/** The fifteen relation types the digests below were captured over, before #237 added six. */
const FIRST_FIFTEEN_TYPES = [
  'cites',
  'amends',
  'amended_by',
  'repeals',
  'repealed_by',
  'implicitly_repeals',
  'implicitly_repealed_by',
  'legal_basis',
  'basis_for',
  'interprets',
  'interpreted_by',
  'consolidated_version',
  'national_transposition',
  'adopts',
  'adopted_by',
];

it('sends the same relation queries as before the treaty version set outside its scope (#199)', async () => {
  const digest = (queries: string[]) =>
    createHash('sha256').update(queries.join('\n---\n')).digest('hex');
  /*
   * Captured from the build before #199, over the fifteen types it traversed. An act, a
   * pre-Lisbon treaty article, and a protocol read their own work alone, every type; so
   * do the outgoing types of a Lisbon treaty article.
   */
  const cases: Record<string, Record<string, unknown>> = {
    '32016R0679': { celex_number: '32016R0679', relation_types: FIRST_FIFTEEN_TYPES },
    '11997E083': { celex_number: '11997E083', relation_types: FIRST_FIFTEEN_TYPES },
    '12016E/PRO/04': { celex_number: '12016E/PRO/04', relation_types: FIRST_FIFTEEN_TYPES },
    '12016E102 outgoing': { celex_number: '12016E102', relation_types: OUTGOING_TYPES },
  };
  const before: Record<string, { count: number; sha256: string }> = {
    '32016R0679': {
      count: 26,
      sha256: '7a4770d421fe49a4137c9e5aab629ee8465b4ed2360cbc77d387206f2d8c4674',
    },
    '11997E083': {
      count: 26,
      sha256: '5b585bc407b3c386b4de8d616338087c231240392515b552b1e5305acd9b45bd',
    },
    '12016E/PRO/04': {
      count: 24,
      sha256: 'e170d86253560fcf9ef8e0b934b3d62e09603fe2165ff5cc1ae0c7cee1400fef',
    },
    '12016E102 outgoing': {
      count: 11,
      sha256: '391dad36d41e60f766e1c10e8d5232a827e524d36b56068e3e40c4eea924f8f3',
    },
  };
  const now: Record<string, { count: number; sha256: string }> = {};
  for (const [label, input] of Object.entries(cases)) {
    // Remove the national citation alternatives (#334), consolidated alias (#295),
    // copy exclusion (#209) and measure dates (#221, #260) for the original digest.
    const queries = (await relationQueriesFor(input))
      .map(relationPage)
      .map((q) =>
        q.replace(
          /\{ (\?relatedWork cdm:work_cites_work <[^>]+> \.) \} UNION \{ \?relatedWork cdm:case-law_national_based_on_resource_legal [^\n]+ \}/,
          '$1',
        ),
      )
      .map((q) => withoutConsolidatedAliasFallback(withoutMeasureDates(withoutCopyExclusion(q))))
      .toSorted();
    now[label] = { count: queries.length, sha256: digest(queries) };
  }
  expect(now).toEqual(before);
});

it('adds the case-law outcome pairs to an omitted relation_types: the fifteen queries unchanged, a page and a provisions query each (#237)', async () => {
  const fifteen = await relationQueriesFor({
    celex_number: '32016R0679',
    relation_types: FIRST_FIFTEEN_TYPES,
  });
  const all = await relationQueriesFor({ celex_number: '32016R0679' });

  /**
   * The eight outcome types add sixteen queries, the corrigendum pair (#242)
   * two more. Four pages (#310–312) also read provisions on notices and
   * procedures and adopters on proposals.
   */
  expect(all.filter((q) => fifteen.includes(q)).toSorted()).toEqual(fifteen.toSorted());
  const added = all.filter((q) => !fifteen.includes(q));
  expect(added).toHaveLength(25);
  expect(added.filter((q) => /cdm:case-law_(declares_void|confirms)/.test(q))).toHaveLength(12);
  expect(
    added.filter((q) => q.includes('cdm:case-law_declares_valid_resource_legal')),
  ).toHaveLength(4);
  const gdpr = `${CELLAR}work-32016R0679`;
  for (const predicate of [
    'cdm:case-law_declares_void_resource_legal',
    'cdm:case-law_declares_void_by_preliminary_ruling_resource_legal',
    'cdm:case-law_declares_valid_resource_legal',
    'cdm:case-law_confirms_resource_legal',
  ]) {
    for (const [edge, axiom] of [
      [
        `<${gdpr}> ${predicate} ?relatedWork .`,
        `<http://www.w3.org/2002/07/owl#annotatedSource> <${gdpr}> ; <http://www.w3.org/2002/07/owl#annotatedProperty> ${predicate} ;`,
      ],
      [
        `?relatedWork ${predicate} <${gdpr}> .`,
        `<http://www.w3.org/2002/07/owl#annotatedSource> ?relatedWork ; <http://www.w3.org/2002/07/owl#annotatedProperty> ${predicate} ;`,
      ],
    ] as const) {
      expect(added.filter((q) => q.includes(edge) && q.includes('LIMIT 11 OFFSET 0'))).toHaveLength(
        1,
      );
      expect(added.filter((q) => q.includes(axiom))).toHaveLength(1);
    }
  }
});

it('adds the corrigendum pair to an omitted relation_types as one page query each, with no provisions query (#242)', async () => {
  const all = await relationQueriesFor({ celex_number: '32016R0679' });
  const gdpr = `${CELLAR}work-32016R0679`;
  const corrects = 'cdm:resource_legal_corrects_resource_legal';

  const reading = all.filter((q) => q.includes(corrects));
  expect(reading).toHaveLength(2);
  for (const edge of [
    `<${gdpr}> ${corrects} ?relatedWork .`,
    `?relatedWork ${corrects} <${gdpr}> .`,
  ]) {
    expect(reading.filter((q) => q.includes(edge) && q.includes('LIMIT 11 OFFSET 0'))).toHaveLength(
      1,
    );
  }
  // Not annotated: no follow-up reads the edge's location axioms.
  expect(reading.some((q) => q.includes('owl#annotatedProperty'))).toBe(false);
});

// --- #199: a Lisbon treaty article or text reads all four of its versions ---

const INTERPRETS = 'cdm:case-law_interpretes_resource_legal';
const CITES = 'cdm:work_cites_work';
const BASED_ON = 'cdm:resource_legal_based_on_resource_legal';

/** The four versions of TFEU Article 102, the Charter's Article 47, and their texts, as CELLAR holds them. */
const TREATY_WORKS: Record<string, string> = Object.fromEntries(
  [
    ...['2008', '2010', '2012', '2016'].flatMap((year) => [`1${year}E102`, `1${year}E/TXT`]),
    ...['2007', '2010', '2012', '2016'].flatMap((year) => [`1${year}P047`, `1${year}P/TXT`]),
    '32016R0679',
  ].map((celex) => [celex, `${CELLAR}w-${celex.replace('/', '-')}`]),
);
const work = (celex: string) => TREATY_WORKS[celex] ?? '';

/** One edge `related predicate target` CELLAR records, with the related work's facts and the edge's designators. */
interface Edge {
  celex?: string;
  countries?: string[];
  date?: string;
  locations?: string[];
  predicate: string;
  /** English labels of the related work's procedure types (#243). */
  procedureTypes?: string[];
  related: string;
  target: string;
  title?: string;
}

/** The IRIs of a `VALUES ?var { … }` block, or of the one `<iri>` a pattern names. */
const valuesOf = (text: string, variable: string) =>
  [
    ...(new RegExp(`VALUES \\?${variable} \\{ ([^}]*) \\}`).exec(text)?.[1] ?? '').matchAll(
      /<([^>]+)>/g,
    ),
  ].map((m) => m[1] ?? '');

/**
 * CELLAR over a fixed graph of incoming edges: resolves CELEX and work identities,
 * answers a relation page from the edges whose target the arm names — one work in
 * `<…>`, or the version works of its `VALUES` block — grouped per related work,
 * newest first, then paged; and answers the provisions and case-law facts follow-ups
 * from the keyed works, each fact only when its arm is sent. Records every request body
 * as sent and the largest number in flight at once.
 */
function treatyCellar(edges: Edge[], options: { failFacts?: number; failFollowUp?: number } = {}) {
  initService();
  const bodies: string[] = [];
  const queries: string[] = [];
  const stats = {
    inFlight: 0,
    maxInFlight: 0,
    followUps: 0,
    provisionsFollowUps: 0,
    factsFollowUps: 0,
  };
  const respond = (bindings: object[]) =>
    new Response(JSON.stringify({ head: { vars: [] }, results: { bindings } }));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const body = String(init.body);
      bodies.push(body);
      const query = body;
      queries.push(query);
      stats.inFlight++;
      stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
      // Yield before answering, so requests sent together are all in flight at once.
      await new Promise((resolve) => setTimeout(resolve, 0));
      stats.inFlight--;
      if (isResolutionQuery(query)) {
        return respond(
          requestedCelex(query).flatMap((celex) =>
            TREATY_WORKS[celex]
              ? [
                  {
                    celexNumber: { type: 'literal', value: celex },
                    work: { type: 'uri', value: TREATY_WORKS[celex] },
                  },
                ]
              : [],
          ),
        );
      }
      if (query.includes('SELECT ?sourceCelex WHERE')) {
        const source = /<([^>]+)> cdm:resource_legal_id_celex \?sourceCelex/.exec(query)?.[1];
        const celex = Object.entries(TREATY_WORKS).find(([, uri]) => uri === source)?.[0];
        return respond(celex ? [{ sourceCelex: { type: 'literal', value: celex } }] : []);
      }
      if (query.includes('BIND("countries" AS ?fact)')) {
        stats.followUps++;
        stats.factsFollowUps++;
        if (options.failFacts === stats.factsFollowUps) {
          return new Response('Virtuoso 37000 Error SP030: rejected', { status: 400 });
        }
        const keys = new Set(valuesOf(query, 'work'));
        const reads = (fact: string) => query.includes(`BIND("${fact}" AS ?fact)`);
        const authority = 'http://publications.europa.eu/resource/authority/';
        const seen = new Set<string>();
        const rows: object[] = [];
        for (const e of edges) {
          if (!keys.has(e.related) || seen.has(e.related)) continue;
          seen.add(e.related);
          const work = { type: 'uri', value: e.related };
          for (const code of reads('countries') ? (e.countries ?? []) : []) {
            rows.push({
              work,
              fact: { type: 'literal', value: 'countries' },
              code: { type: 'uri', value: `${authority}country/${code}` },
            });
          }
          for (const [i, label] of (reads('procedure_types')
            ? (e.procedureTypes ?? [])
            : []
          ).entries()) {
            rows.push({
              work,
              fact: { type: 'literal', value: 'procedure_types' },
              code: { type: 'uri', value: `${authority}fd_100/P${i}` },
              label: { type: 'literal', value: label, 'xml:lang': 'en' },
            });
          }
        }
        return respond(rows);
      }
      if (query.includes('?location')) {
        stats.followUps++;
        stats.provisionsFollowUps++;
        if (options.failFollowUp === stats.provisionsFollowUps) {
          return new Response('Virtuoso 37000 Error SP030: rejected', { status: 400 });
        }
        const keys = valuesOf(query, 'relatedWork');
        const property = /annotatedProperty> (cdm:[\w-]+)/.exec(query)?.[1];
        const named = /annotatedTarget> <([^>]+)>/.exec(query)?.[1];
        const targets = named ? [named] : (/annotatedTarget> \?(\w+)/.exec(query)?.[1] ?? '');
        const targetSet = new Set(Array.isArray(targets) ? targets : valuesOf(query, targets));
        return respond(
          edges
            .filter(
              (e) =>
                e.predicate === property && keys.includes(e.related) && targetSet.has(e.target),
            )
            .flatMap((e) =>
              (e.locations ?? []).map((location) => ({
                relatedWork: { type: 'uri', value: e.related },
                location: { type: 'literal', value: location },
              })),
            ),
        );
      }
      if (!query.includes('?relatedDateMax')) return respond([]);
      return respond(
        query.split(' UNION { SELECT').flatMap((arm) => {
          if (!arm.includes('BIND("incoming" AS ?direction)')) return [];
          const predicate = /\?relatedWork (cdm:[\w-]+) /.exec(arm)?.[1];
          const named = /\?relatedWork cdm:[\w-]+ <([^>]+)>/.exec(arm)?.[1];
          const targets = new Set(
            named
              ? [named]
              : valuesOf(arm, /\?relatedWork cdm:[\w-]+ \?(\w+)/.exec(arm)?.[1] ?? ''),
          );
          const [, limit = '0', offset = '0'] = /LIMIT (\d+) OFFSET (\d+)/.exec(arm) ?? [];
          const sectors = /SUBSTR\(STR\(\?relatedCelex\), 1, 1\) IN \(([^)]*)\)/.exec(arm)?.[1];
          const groups = new Map<string, Edge[]>();
          for (const e of edges) {
            if (e.predicate !== predicate || !targets.has(e.target)) continue;
            if (sectors !== undefined && !sectors.includes(`"${e.celex?.[0]}"`)) continue;
            groups.set(e.related, [...(groups.get(e.related) ?? []), e]);
          }
          return [...groups]
            .map(([related, group]) => ({ related, group, date: group[0]?.date ?? '' }))
            .sort((a, b) => b.date.localeCompare(a.date) || a.related.localeCompare(b.related))
            .slice(Number(offset), Number(offset) + Number(limit))
            .map(({ related, group, date }) => ({
              relatedWork: { type: 'uri', value: related },
              direction: { type: 'literal', value: 'incoming' },
              ...(group[0]?.celex
                ? { relatedCelexSample: { type: 'literal', value: group[0].celex } }
                : {}),
              ...(date ? { relatedDateMax: { type: 'literal', value: date } } : {}),
              ...(group[0]?.title
                ? { relatedTitleMax: { type: 'literal', value: group[0].title } }
                : {}),
              // CELLAR concatenates the group's targets in no set order.
              ...(arm.includes('AS ?recordedAgainst')
                ? {
                    recordedAgainst: {
                      type: 'literal',
                      value: [...new Set(group.map((e) => e.target))].toReversed().join(' '),
                    },
                  }
                : {}),
            }));
        }),
      );
    }),
  );
  return { bodies, queries, stats };
}

/** A ruling recorded as interpreting `targets`, with designators on each edge. */
const ruling = (
  celex: string,
  date: string,
  targets: string[],
  predicate = INTERPRETS,
  locations: Record<string, string[]> = {},
): Edge[] =>
  targets.map((target) => ({
    related: `${CELLAR}r-${celex}`,
    celex,
    date,
    predicate,
    target: work(target),
    locations: locations[target] ?? [],
  }));

const TFEU_102 = ['12008E102', '12010E102', '12012E102', '12016E102'];

const TFEU_102_RULINGS: Edge[] = [
  ...ruling('62024CJ0245', '2025-12-18', ['12008E102'], INTERPRETS, { '12008E102': ['L2LA'] }),
  ...ruling('62009CA0437', '2011-03-02', ['12010E102']),
  ...ruling('62008CJ0052', '2010-06-01', ['12008E102', '12010E102'], INTERPRETS, {
    '12008E102': ['P1'],
    '12010E102': ['L2LB'],
  }),
];

type Page = {
  has_more: boolean;
  next_offset?: number;
  notice?: string;
  relations: {
    direction: string;
    provisions?: string[];
    recorded_against?: string[];
    related_celex_number?: string;
    relation_type: string;
  }[];
};

const text = (result: { content: unknown[] }) =>
  readCommonMark(result.content.map((b) => (b as { text?: string }).text ?? '').join('\n'));

it('reads interpreted_by on every version of TFEU Article 102 as one arm, each row naming the versions its edge targets (#199)', async () => {
  const pages: Page['relations'][] = [];
  for (const celex of TFEU_102) {
    const cellar = treatyCellar(TFEU_102_RULINGS);
    const result = await runToolContract(eurlex_get_relations, {
      celex_number: celex,
      relation_types: ['interpreted_by'],
    });
    expect(result.isError).not.toBe(true);
    const page = result.structuredContent as Page;
    pages.push(page.relations);
    // The version CELEX resolve in the one resolution request the CELEX path sends.
    const resolutions = cellar.queries.filter(isResolutionQuery);
    expect(resolutions).toHaveLength(1);
    expect(requestedCelex(resolutions[0] ?? '').toSorted()).toEqual(TFEU_102);
    expect(page.relations.map((r) => [r.related_celex_number, r.recorded_against])).toEqual([
      ['62024CJ0245', ['12008E102']],
      ['62009CA0437', ['12010E102']],
      ['62008CJ0052', ['12008E102', '12010E102']],
    ]);
    // Each edge's designators come from the version it targets.
    expect(page.relations.map((r) => r.provisions)).toEqual([['L2LA'], undefined, ['L2LB', 'P1']]);
    const rendered = text(result);
    expect(rendered).toContain('recorded against: 12008E102, 12010E102');
    expect(rendered).toContain('recorded against: 12010E102');
  }
  expect(new Set(pages.map((p) => JSON.stringify(p))).size).toBe(1);
});

it('returns the same treaty rows for a work_uri as for its celex_number (#199)', async () => {
  treatyCellar(TFEU_102_RULINGS);
  const byCelex = await runToolContract(eurlex_get_relations, {
    celex_number: '12016E102',
    relation_types: ['interpreted_by'],
  });
  const cellar = treatyCellar(TFEU_102_RULINGS);
  const byWork = await runToolContract(eurlex_get_relations, {
    work_uri: work('12016E102'),
    relation_types: ['interpreted_by'],
  });
  expect((byWork.structuredContent as Page).relations).toEqual(
    (byCelex.structuredContent as Page).relations,
  );
  expect((byWork.structuredContent as Page).relations).toHaveLength(3);
  expect(cellar.queries.filter((q) => q.includes('SELECT ?sourceCelex WHERE'))).toHaveLength(1);
});

it('walks a treaty article across a page boundary with a work recorded against two versions once (#199)', async () => {
  const edges = [
    ...ruling('62025CJ0001', '2025-05-01', ['12016E102']),
    ...ruling('62024CJ0002', '2024-05-01', ['12008E102', '12012E102']),
    ...ruling('62023CJ0003', '2023-05-01', ['12010E102']),
    ...ruling('62022CJ0004', '2022-05-01', ['12008E102']),
    ...ruling('62021CJ0005', '2021-05-01', ['12008E102']),
  ];
  const seen: string[] = [];
  const hasMore: boolean[] = [];
  let offset: number | undefined = 0;
  while (offset !== undefined) {
    treatyCellar(edges);
    const result = await runToolContract(eurlex_get_relations, {
      celex_number: '12016E102',
      relation_types: ['interpreted_by'],
      limit: 2,
      offset,
    });
    const page = result.structuredContent as Page;
    for (const row of page.relations)
      seen.push(`${row.related_celex_number}:${row.recorded_against}`);
    hasMore.push(page.has_more);
    if (page.has_more) expect(text(result)).toContain(`offset=${page.next_offset}`);
    offset = page.next_offset;
  }
  expect(hasMore).toEqual([true, true, false]);
  expect(seen).toEqual([
    '62025CJ0001:12016E102',
    '62024CJ0002:12008E102,12012E102',
    '62023CJ0003:12010E102',
    '62022CJ0004:12008E102',
    '62021CJ0005:12008E102',
  ]);
});

it('reads a symmetric type’s incoming arm across the versions and its outgoing arm from the source alone (#199)', async () => {
  const cellar = treatyCellar([
    ...ruling('32022R2065', '2022-10-19', ['12007P047', '12016P047'], CITES),
    ...ruling('62019CJ0001', '2021-01-01', ['12010P047'], CITES),
  ]);
  const result = await runToolContract(eurlex_get_relations, {
    celex_number: '12016P047',
    relation_types: ['cites'],
  });
  const page = result.structuredContent as Page;
  expect(page.relations.map((r) => [r.related_celex_number, r.recorded_against])).toEqual([
    ['32022R2065', ['12007P047', '12016P047']],
    ['62019CJ0001', ['12010P047']],
  ]);
  const [query = ''] = cellar.queries.filter((q) => q.includes(CITES));
  const [outgoing = '', incoming = ''] = query.split(' UNION ');
  expect(outgoing).toContain(`<${work('12016P047')}> ${CITES} ?relatedWork .`);
  expect(outgoing).not.toContain('VALUES');
  expect(outgoing).not.toContain('GROUP_CONCAT');
  expect(incoming).toContain('GROUP_CONCAT(DISTINCT STR(?versionWork)');
  for (const celex of ['12007P047', '12010P047', '12012P047', '12016P047']) {
    expect(incoming).toContain(`<${work(celex)}>`);
  }
});

it('names the versions an empty first page read (#199)', async () => {
  treatyCellar([]);
  const result = await runToolContract(eurlex_get_relations, {
    celex_number: '12016E102',
    relation_types: ['basis_for'],
  });
  const page = result.structuredContent as Page & { notice?: string };
  expect(page.relations).toEqual([]);
  expect(page.notice).toContain('12008E102, 12010E102, 12012E102, and 12016E102');
  expect(text(result)).toContain('12008E102, 12010E102, 12012E102, and 12016E102');
});

it('reads interpreted_by of one article of a whole treaty text from that article’s versions, with no provision filter (#199)', async () => {
  const edges = [
    ...ruling('62024CJ0100', '2025-01-01', ['12016P047']),
    ...ruling('62015CJ0200', '2016-01-01', ['12007P047', '12010P047']),
    // A ruling on the whole text, which records no provision: not one on Article 47.
    ...ruling('62019CJ0300', '2020-01-01', ['12007P/TXT']),
  ];
  const rows = async (input: Record<string, unknown>) => {
    const cellar = treatyCellar(edges);
    const result = await runToolContract(eurlex_get_relations, {
      relation_types: ['interpreted_by'],
      ...input,
    });
    expect(cellar.queries.filter(isResolutionQuery)).toHaveLength(1);
    expect(cellar.queries.some((q) => q.includes('FILTER EXISTS'))).toBe(false);
    return result;
  };
  const byArticle = await rows({ celex_number: '12016P047' });
  for (const textCelex of ['12016P/TXT', '12007P/TXT']) {
    const result = await rows({ celex_number: textCelex, article: '47' });
    const page = result.structuredContent as Page & { article?: string; notice?: string };
    expect(page.relations).toEqual((byArticle.structuredContent as Page).relations);
    expect(page.relations.map((r) => r.recorded_against)).toEqual([
      ['12016P047'],
      ['12007P047', '12010P047'],
    ]);
    expect(page.article).toBe('47');
    expect(page.notice).toBeUndefined();
    expect(text(result)).not.toContain('recorded provision');
  }
  for (const article of ['400', '6a']) {
    const cellar = treatyCellar(edges);
    const result = await runToolContract(eurlex_get_relations, {
      celex_number: '12016P/TXT',
      relation_types: ['interpreted_by'],
      article,
    });
    const page = result.structuredContent as Page & { notice?: string };
    expect(page.relations).toEqual([]);
    expect(page.notice).toContain(`Article ${article}`);
    expect(text(result)).toContain(`Article ${article}`);
    expect(cellar.queries.some((q) => q.includes(INTERPRETS))).toBe(false);
  }
});

it('applies no provision filter when article names the article a treaty CELEX already is, and none otherwise (#199)', async () => {
  for (const article of ['102', 'Article 102', '0102']) {
    const cellar = treatyCellar(TFEU_102_RULINGS);
    const result = await runToolContract(eurlex_get_relations, {
      celex_number: '12008E102',
      relation_types: ['interpreted_by'],
      article,
    });
    const page = result.structuredContent as Page & { notice?: string };
    expect(page.relations.map((r) => r.related_celex_number)).toEqual([
      '62024CJ0245',
      '62009CA0437',
      '62008CJ0052',
    ]);
    expect(page.notice).toBeUndefined();
    expect(cellar.queries.some((q) => q.includes('FILTER EXISTS'))).toBe(false);
  }
  const cellar = treatyCellar(TFEU_102_RULINGS);
  const result = await runToolContract(eurlex_get_relations, {
    celex_number: '12008E102',
    relation_types: ['interpreted_by'],
    article: '17',
  });
  const page = result.structuredContent as Page & { notice?: string };
  expect(page.relations).toEqual([]);
  expect(page.notice).toContain('12008E102 already names Article 102');
  expect(page.notice).toContain('12008E/TXT');
  expect(text(result)).toContain('12008E102 already names Article 102');
  expect(cellar.queries.some((q) => q.includes(INTERPRETS))).toBe(false);
});

it('reads basis_for and related_sectors on a treaty article across its versions (#199)', async () => {
  const cellar = treatyCellar([
    ...ruling('32016R0679', '2016-04-27', ['12012E102'], BASED_ON),
    ...ruling('52020IP0001', '2020-01-01', ['12016E102'], BASED_ON),
    ...ruling('32022L2555', '2022-12-14', ['12016E102', '12010E102'], BASED_ON),
  ]);
  const result = await runToolContract(eurlex_get_relations, {
    celex_number: '12008E102',
    relation_types: ['basis_for'],
    related_sectors: ['3'],
  });
  const page = result.structuredContent as Page;
  expect(page.relations.map((r) => [r.related_celex_number, r.recorded_against])).toEqual([
    ['32022L2555', ['12010E102', '12016E102']],
    ['32016R0679', ['12012E102']],
  ]);
  const [query = ''] = cellar.queries.filter((q) => q.includes(BASED_ON));
  expect(query).toContain('FILTER(SUBSTR(STR(?relatedCelex), 1, 1) IN ("3"))');
});

it('carries the version set into a window-end continuation (#199)', async () => {
  // 10,000 rulings, so the page at offset 9,990 ends at the last row CELLAR sorts.
  treatyCellar(
    Array.from({ length: 10_000 }, (_, i) =>
      ruling(`62000CJ${String(i).padStart(5, '0')}`, '2000-01-01', [
        i % 2 ? '12008E102' : '12016E102',
      ]),
    ).flat(),
  );
  const result = await runToolContract(eurlex_get_relations, {
    celex_number: '12016E102',
    relation_types: ['interpreted_by'],
    offset: 9990,
    limit: 10,
  });
  const page = result.structuredContent as Page & { notice?: string };
  const continuation =
    /interpreted_by \(incoming\): (SELECT .*)$/.exec(page.notice ?? '')?.[1] ?? '';
  expect(continuation).toContain('SELECT DISTINCT ?work ?celex ?date');
  for (const celex of TFEU_102) expect(continuation).toContain(`<${work(celex)}>`);
});

/** `count` rulings on one act, each recorded with three designators, under keys as long as CELLAR's. */
function heavyEdges(count: number, targets: string[]): Edge[] {
  return Array.from({ length: count }, (_, i) =>
    targets.map((target) => ({
      related: `${CELLAR}${String(i).padStart(8, '0')}-11bd-11e6-ba9a-01aa75ed71a1`,
      celex: `62020CJ${String(i).padStart(4, '0')}`,
      date: `2020-01-01`,
      predicate: INTERPRETS,
      target: work(target),
      locations: [`A${i}P1`, `A${i}P2`, `A${i}P3`],
    })),
  ).flat();
}

it('keeps every provisions follow-up within CELLAR’s 8,192-byte body limit at limit 100, run concurrently (#199)', async () => {
  for (const [celex, targets] of [
    ['32016R0679', ['32016R0679']],
    ['12016E102', TFEU_102],
  ] as const) {
    const cellar = treatyCellar(heavyEdges(100, [...targets]));
    const result = await runToolContract(eurlex_get_relations, {
      celex_number: celex,
      relation_types: ['interpreted_by'],
      limit: 100,
    });
    const page = result.structuredContent as Page;
    expect(page.relations).toHaveLength(100);
    expect(page.relations.every((r) => r.provisions?.length === 3)).toBe(true);
    expect(page.notice).toBeUndefined();
    expect(Math.max(...cellar.bodies.map((b) => Buffer.byteLength(b, 'utf8')))).toBeLessThanOrEqual(
      8192,
    );
    expect(cellar.stats.followUps).toBeGreaterThan(1);
    // The page's follow-ups go out together, not one after another.
    expect(cellar.stats.maxInFlight).toBe(cellar.stats.followUps);
  }
});

it('lists a type without provisions when one of its follow-up requests fails (#199)', async () => {
  treatyCellar(heavyEdges(100, ['32016R0679']), { failFollowUp: 2 });
  const result = await runToolContract(eurlex_get_relations, {
    celex_number: '32016R0679',
    relation_types: ['interpreted_by'],
    limit: 100,
  });
  const page = result.structuredContent as Page & { notice?: string };
  expect(page.relations).toHaveLength(100);
  expect(page.relations.some((r) => r.provisions)).toBe(false);
  expect(page.notice).toContain('CELLAR did not return the provisions of interpreted_by');
  expect(text(result)).toContain('CELLAR did not return the provisions of interpreted_by');
});

// --- #209: a related CELEX CELLAR holds under several works ---

/** A related work of a fixture graph; `alias` marks the work its CELEX resolves to. */
interface RelatedWork {
  alias?: true;
  celex?: string;
  date: string;
  title?: string;
  work: string;
}

/**
 * CELLAR answering `interpreted_by` pages over `related`, every one an incoming edge
 * of the source. An arm carrying the copy exclusion leaves out each work holding a
 * CELEX another work carries the alias of; with `appliesExclusion: false` it answers
 * as though the arm carried none. Pages are ordered newest first, then by work URI.
 * The source CELEX resolves; every other query is answered with no rows.
 */
function copyCellar(related: RelatedWork[], { appliesExclusion = true } = {}) {
  initService();
  const pages: string[] = [];
  const isCopy = (w: RelatedWork) =>
    !w.alias && related.some((other) => other.alias && other.celex === w.celex);
  const respond = (bindings: object[]) =>
    new Response(JSON.stringify({ head: { vars: [] }, results: { bindings } }));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const query = String(init.body);
      if (isResolutionQuery(query)) {
        return respond(
          requestedCelex(query).map((celex) => ({
            celexNumber: { type: 'literal', value: celex },
            work: { type: 'uri', value: `${CELLAR}source-${celex}` },
          })),
        );
      }
      if (!query.includes('?relatedDateMax')) return respond([]);
      pages.push(query);
      const excludes = appliesExclusion && copyExclusionVariables(query, '?relatedWork').length > 0;
      const [, limit = '0', offset = '0'] = /LIMIT (\d+) OFFSET (\d+)/.exec(query) ?? [];
      return respond(
        related
          .filter((w) => !(excludes && isCopy(w)))
          .toSorted((a, b) => b.date.localeCompare(a.date) || a.work.localeCompare(b.work))
          .slice(Number(offset), Number(offset) + Number(limit))
          .map((w) => ({
            relatedWork: { type: 'uri', value: w.work },
            direction: { type: 'literal', value: 'incoming' },
            relatedDateMax: { type: 'literal', value: w.date },
            ...(w.celex ? { relatedCelexSample: { type: 'literal', value: w.celex } } : {}),
            ...(w.title ? { relatedTitleMax: { type: 'literal', value: w.title } } : {}),
          })),
      );
    }),
  );
  return { pages };
}

/**
 * Rulings on an act as CELLAR holds them: two CELEX each held by the work they resolve
 * to and an untitled `do_not_index` copy carrying the same edge and date, whose work
 * URI sorts first; and a related work with no CELEX.
 */
const COPIED_RULINGS: RelatedWork[] = [
  {
    work: `${CELLAR}ruling-one`,
    celex: '62024CJ0001',
    date: '2025-01-01',
    title: 'One',
    alias: true,
  },
  {
    work: `${CELLAR}f30be32a`,
    celex: '62023CJ0156',
    date: '2024-06-01',
    title: 'Two',
    alias: true,
  },
  { work: `${CELLAR}0-copy-two`, celex: '62023CJ0156', date: '2024-06-01' },
  {
    work: `${CELLAR}5dbe6052`,
    celex: '62023CJ0253',
    date: '2024-01-01',
    title: 'Three',
    alias: true,
  },
  { work: `${CELLAR}0-copy-three`, celex: '62023CJ0253', date: '2024-01-01' },
  {
    work: `${CELLAR}ruling-four`,
    celex: '62022CJ0001',
    date: '2023-01-01',
    title: 'Four',
    alias: true,
  },
  { work: `${CELLAR}no-celex`, date: '2022-01-01', title: 'Five' },
];

type CopyPage = Page & {
  relations: (Page['relations'][number] & { related_title?: string; related_work_uri: string })[];
};

/** Walk `interpreted_by` of 32016R0679 at `limit` until has_more is false, then once past the end. */
async function walkRulings(limit: number) {
  const rows: [string | undefined, string, string | undefined][] = [];
  const hasMore: boolean[] = [];
  const texts: string[] = [];
  let offset = 0;
  for (;;) {
    const result = await runToolContract(eurlex_get_relations, {
      celex_number: '32016R0679',
      relation_types: ['interpreted_by'],
      limit,
      offset,
    });
    expect(result.isError).not.toBe(true);
    const page = result.structuredContent as CopyPage;
    for (const r of page.relations)
      rows.push([r.related_celex_number, r.related_work_uri, r.related_title]);
    hasMore.push(page.has_more);
    texts.push(text(result));
    if (page.next_offset === undefined) break;
    offset = page.next_offset;
  }
  const past = await runToolContract(eurlex_get_relations, {
    celex_number: '32016R0679',
    relation_types: ['interpreted_by'],
    limit,
    offset: offset + limit,
  });
  return { rows, hasMore, texts, past: past.structuredContent as CopyPage };
}

it('returns every row CELLAR sends, two works of one CELEX included, so the query alone leaves copies out (#209)', async () => {
  copyCellar(COPIED_RULINGS, { appliesExclusion: false });
  const { rows } = await walkRulings(10);
  expect(rows.map(([celex, work]) => [celex, work])).toEqual([
    ['62024CJ0001', `${CELLAR}ruling-one`],
    ['62023CJ0156', `${CELLAR}0-copy-two`],
    ['62023CJ0156', `${CELLAR}f30be32a`],
    ['62023CJ0253', `${CELLAR}0-copy-three`],
    ['62023CJ0253', `${CELLAR}5dbe6052`],
    ['62022CJ0001', `${CELLAR}ruling-four`],
    [undefined, `${CELLAR}no-celex`],
  ]);
});

it('pages one row per related CELEX, read from the work it resolves to, with copies straddling page boundaries (#209)', async () => {
  const cellar = copyCellar(COPIED_RULINGS);
  const { rows, hasMore, texts, past } = await walkRulings(2);
  expect(rows).toEqual([
    ['62024CJ0001', `${CELLAR}ruling-one`, 'One'],
    ['62023CJ0156', `${CELLAR}f30be32a`, 'Two'],
    ['62023CJ0253', `${CELLAR}5dbe6052`, 'Three'],
    ['62022CJ0001', `${CELLAR}ruling-four`, 'Four'],
    // No exclusion names a work with no CELEX a copy.
    [undefined, `${CELLAR}no-celex`, 'Five'],
  ]);
  expect(hasMore).toEqual([true, true, false]);
  expect(past.relations).toEqual([]);
  expect(past.has_more).toBe(false);
  // Three pages, then one past the end.
  expect(cellar.pages).toHaveLength(4);
  const rendered = texts.join('\n');
  expect(rendered).not.toContain('0-copy-');
  for (const [celex, work, title] of rows) {
    expect(texts.filter((t) => t.includes(work))).toHaveLength(1);
    if (celex) expect(rendered.split(celex)).toHaveLength(2);
    expect(rendered).toContain(`${title}`);
  }
});

it('leaves copies out of every relation arm before paging, each exclusion binding its own CELEX (#209)', async () => {
  const cases: Record<string, unknown>[] = [
    { celex_number: '32016R0679' },
    {
      celex_number: '32016L0680',
      related_sectors: [...CELEX_SECTORS],
      member_states: ['CZE'],
      article: '17',
    },
    // A treaty article: every incoming arm reads its four versions.
    { celex_number: '12016P047' },
  ];
  for (const input of cases) {
    const pages = (await relationQueriesFor(input)).filter((q) => q.includes('?relatedDateMax'));
    expect(pages).toHaveLength(RELATION_TYPES.length);
    // consolidated_version intentionally omits copyExclusion (#295 Virtuoso query-plan
    // constraint; no consolidation alias names two works or a non-sector-0 work).
    const nonConsolidated = pages.filter(
      (q) => !q.includes('cdm:act_consolidated_based_on_resource_legal'),
    );
    expect(nonConsolidated).toHaveLength(RELATION_TYPES.length - 1);
    const arms = nonConsolidated.flatMap((query) => relationPage(query).split(' UNION { SELECT'));
    // cites reads both directions.
    expect(arms).toHaveLength(RELATION_TYPES.length);
    for (const arm of arms) {
      const [variable = '', ...more] = copyExclusionVariables(arm, '?relatedWork');
      expect(more).toEqual([]);
      expect(variable).toMatch(/^\?\w+$/);
      expect(variable).not.toBe('?relatedCelex');
      const at = arm.indexOf(copyExclusion('?relatedWork', variable));
      expect(at).toBeGreaterThan(
        arm.indexOf('?relatedWork cdm:resource_legal_id_celex ?relatedCelex'),
      );
      expect(at).toBeLessThan(arm.indexOf('GROUP BY ?relatedWork ?direction'));
    }
  }
});

/**
 * CELLAR for `traverseRelations` itself: records every query and answers each relation
 * page with one row per direction it reads, dated `date` when given. At offset 9,999
 * that row ends the page at the sort window, so every direction carries a continuation
 * query.
 */
function windowEndService(date?: string) {
  const sent: string[] = [];
  const answer = async (query: string) => {
    sent.push(query);
    const directions = ['outgoing', 'incoming'].filter((d) =>
      query.includes(`BIND("${d}" AS ?direction)`),
    );
    return directions.map((direction) => ({
      relatedWork: { type: 'uri', value: `${CELLAR}row-${direction}` },
      direction: { type: 'literal', value: direction },
      relatedCelexSample: { type: 'literal', value: '72016L0680CZE_1' },
      ...(date ? { relatedDateMax: { type: 'literal', value: date } } : {}),
    }));
  };
  return { sent, svc: { query: answer, queryWithContinuation: answer } };
}

it('carries the copy exclusion into every window-end continuation, constrained or not, dated or not (#209)', async () => {
  const source = `${CELLAR}source`;
  const cites = await traverseRelations(
    windowEndService('2020-01-01').svc,
    source,
    ['cites'],
    createMockContext(),
    {
      offset: 9_999,
      perTypeLimit: 100,
    },
  );
  const interpreted = await traverseRelations(
    windowEndService().svc,
    source,
    ['interpreted_by'],
    createMockContext(),
    {
      offset: 9_999,
      perTypeLimit: 100,
      relatedSectors: ['6'],
      article: { number: '17' },
    },
  );
  const continuations = [...cites.windowEnds, ...interpreted.windowEnds].map(
    (w) => w.continuationQuery,
  );
  expect(continuations).toHaveLength(3);
  for (const query of continuations) {
    const [variable = '', ...more] = copyExclusionVariables(query, '?work');
    expect(more).toEqual([]);
    expect(variable).toMatch(/^\?\w+$/);
    expect(variable).not.toBe('?celex');
    expect(query.indexOf(copyExclusion('?work', variable))).toBeGreaterThan(
      query.indexOf('?work cdm:resource_legal_id_celex ?celex'),
    );
  }
  // The CELEX stays optional where no constraint requires it.
  expect(
    continuations
      .slice(0, 2)
      .every((q) => q.includes('OPTIONAL { ?work cdm:resource_legal_id_celex ?celex }')),
  ).toBe(true);
});

it('keeps every relation page and continuation query within CELLAR’s 8,192-byte request limit at its longest inputs (#209)', async () => {
  const long = (tag: string) => `${CELLAR}${tag}`.padEnd(SOURCE_WORK_URI_MAX_LENGTH, 'a');
  // Longer than any CELLAR work URI (82 characters), so an upper bound.
  const versions = ['12007P047', '12010P047', '12012P047', '12016P047'].map((celex) => ({
    celex,
    workUri: long(celex),
  }));
  const articles = [
    { number: '9999' },
    ...'abcdefghijklmnopqrstuvwxyz'.split('').map((letter) => ({ number: '9999', letter })),
  ];
  let largestPage = '';
  const continuations: string[] = [];
  for (const article of articles) {
    // The tool never pairs article with versions; both together bound either.
    const options = {
      sourceCelex: '32016L0680',
      relatedSectors: CELEX_SECTORS,
      memberStates: MEMBER_STATE_CODES,
      article,
      versions,
      articleVersions: versions,
      // Narrows the incoming arm of cites too (#257).
      citations: true,
      perTypeLimit: 100,
    };
    const page = windowEndService();
    await traverseRelations(page.svc, long('source'), RELATION_TYPES, createMockContext(), {
      ...options,
      offset: 9_899,
    });
    for (const query of page.sent) {
      if (sparqlRequestBytes(query) > sparqlRequestBytes(largestPage)) largestPage = query;
    }
    for (const date of ['2020-01-01', undefined]) {
      const end = await traverseRelations(
        windowEndService(date).svc,
        long('source'),
        RELATION_TYPES,
        createMockContext(),
        {
          ...options,
          offset: 9_999,
        },
      );
      expect(end.windowEnds).toHaveLength(RELATION_TYPES.length + 1);
      continuations.push(...end.windowEnds.map((w) => w.continuationQuery));
    }
  }
  // The biggest query repeats the version values for the reference and partial reads.
  expect(largestPage).toContain('cdm:dossier_contains_work');
  expect(copyExclusionVariables(largestPage, '?relatedWork')).toHaveLength(1);
  expect(sparqlRequestBytes(largestPage)).toBeLessThanOrEqual(CELLAR_REQUEST_LIMIT_BYTES);
  expect(Math.max(...continuations.map(sparqlRequestBytes))).toBeLessThanOrEqual(
    CELLAR_REQUEST_LIMIT_BYTES,
  );
});

// --- #220, #243: sector-6 case-law facts follow-up through the actual service ---

it('chunks case-law countries and procedure types under 8,192 bytes alongside provisions, enriches every row, and degrades cleanly on partial failure (#220, #243)', async () => {
  const titleFor = (i: number) =>
    `Judgment of the Court of 24 March 2026.#Party ${i} v Respondent.#Request for a preliminary ruling from the Court ${i}.#Rule of law.#Case C-${i}/21.`;
  const edges: Edge[] = Array.from({ length: 100 }, (_, i) => ({
    related: `${CELLAR}${String(i).padStart(8, '0')}-2761-11f1-a7dd-01aa75ed71a1`,
    celex: `62021CJ${String(i).padStart(4, '0')}`,
    date: '2026-03-24',
    title: titleFor(i),
    predicate: INTERPRETS,
    target: work('32016R0679'),
    locations: [`A${i}P1`],
    countries: i % 2 === 0 ? ['POL'] : ['DEU', 'OP_DATPRO'],
    procedureTypes:
      i % 2 === 0
        ? ['Reference for a preliminary ruling']
        : ['Appeal - unfounded', 'Action for annulment'],
  }));
  const factsBodies = (bodies: string[]) =>
    bodies.filter((body) => body.includes('BIND("countries" AS ?fact)'));

  // 1. Happy path: 100 sector-6 rows in two requests under 8,192 bytes, running concurrently with provisions.
  const okCellar = treatyCellar(edges);
  const okResult = await runToolContract(eurlex_get_relations, {
    celex_number: '32016R0679',
    relation_types: ['interpreted_by'],
    limit: 100,
  });
  expect(okResult.isError).not.toBe(true);
  const okPage = eurlex_get_relations.output.parse(okResult.structuredContent);
  expect(okPage.relations).toHaveLength(100);
  expect(okCellar.stats.factsFollowUps).toBe(2);
  expect(okCellar.stats.provisionsFollowUps).toBeGreaterThan(1);
  expect(okCellar.stats.maxInFlight).toBe(
    okCellar.stats.provisionsFollowUps + okCellar.stats.factsFollowUps,
  );
  for (const body of okCellar.bodies) {
    expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(CELLAR_REQUEST_LIMIT_BYTES);
  }
  // Two arms, one label join: no subject or procedure-language arm is sent.
  for (const body of factsBodies(okCellar.bodies)) {
    expect([...body.matchAll(/BIND\("(\w+)" AS \?fact\)/g)].map(([, f]) => f)).toEqual([
      'countries',
      'procedure_types',
    ]);
    expect(body.match(/skos:prefLabel/g)).toHaveLength(1);
  }
  expect(okPage.relations[0]).toMatchObject({
    countries: ['POL'],
    procedure_types: ['Reference for a preliminary ruling'],
    referring_court: 'Court 0',
    case_reference: 'Case C-0/21.',
  });
  expect(okPage.relations[1]).toMatchObject({
    countries: ['DEU'],
    procedure_types: ['Action for annulment', 'Appeal - unfounded'],
    referring_court: 'Court 1',
    case_reference: 'Case C-1/21.',
  });
  // Every row of both requests is enriched; OP_DATPRO never leaks.
  expect(okPage.relations.every((r) => r.procedure_types?.length)).toBe(true);
  expect(okPage.relations.some((r) => r.countries?.includes('OP_DATPRO'))).toBe(false);
  const rendered = readCommonMark(
    okResult.content.map((b) => (b as { text?: string }).text ?? '').join('\n'),
  );
  expect(rendered).toContain('countries: POL');
  expect(rendered).toContain('procedure types: Reference for a preliminary ruling');
  expect(rendered).toContain('procedure types: Action for annulment; Appeal - unfounded');
  expect(rendered).toContain('referring court: Court 0');
  expect(rendered).toContain('case reference: Case C-0/21.');

  // 2. The second facts request fails: all 100 rows, the first request's too, keep provisions
  // and parsed title fields, omit countries and procedure_types, and the notice names both.
  treatyCellar(edges, { failFacts: 2 });
  const degraded = await runToolContract(eurlex_get_relations, {
    celex_number: '32016R0679',
    relation_types: ['interpreted_by'],
    limit: 100,
  });
  expect(degraded.isError).not.toBe(true);
  const degradedPage = degraded.structuredContent as {
    relations: {
      countries?: string[];
      procedure_types?: string[];
      provisions?: string[];
      referring_court?: string;
      case_reference?: string;
    }[];
    notice?: string;
  };
  expect(degradedPage.relations).toHaveLength(100);
  expect(degradedPage.relations.every((r) => r.countries === undefined)).toBe(true);
  expect(degradedPage.relations.every((r) => r.procedure_types === undefined)).toBe(true);
  expect(degradedPage.relations.every((r) => r.provisions?.length === 1)).toBe(true);
  expect(degradedPage.relations[0]?.referring_court).toBe('Court 0');
  expect(degradedPage.relations[0]?.case_reference).toBe('Case C-0/21.');
  expect(degradedPage.notice).toContain(
    'CELLAR did not return the countries and procedure_types of case-law rows',
  );
  expect(degraded.content.map((b) => (b as { text?: string }).text ?? '').join('\n')).toContain(
    'CELLAR did not return the countries and procedure_types of case-law rows',
  );

  // 3. Non-sector-6 page sends zero facts queries through the actual service.
  const nonCaseCellar = treatyCellar([
    {
      related: `${CELLAR}act-32024R1689`,
      celex: '32024R1689',
      date: '2024-06-13',
      predicate: CITES,
      target: work('32016R0679'),
      countries: ['DEU'],
      procedureTypes: ['Action for annulment'],
    },
  ]);
  const nonCase = await runToolContract(eurlex_get_relations, {
    celex_number: '32016R0679',
    relation_types: ['cites'],
    limit: 10,
  });
  expect(nonCase.isError).not.toBe(true);
  expect(nonCaseCellar.stats.factsFollowUps).toBe(0);
  const nonCasePage = eurlex_get_relations.output.parse(nonCase.structuredContent);
  expect(nonCasePage.relations[0]).not.toHaveProperty('countries');
  expect(nonCasePage.relations[0]).not.toHaveProperty('procedure_types');
});

it('ends the call when the caller aborts during the facts follow-up, never serving a degraded page (#243)', async () => {
  const ruling = `${CELLAR}62024CJ0312`;
  treatyCellar([
    {
      related: ruling,
      celex: '62024CJ0312',
      date: '2025-12-04',
      predicate: INTERPRETS,
      target: work('32016R0679'),
      countries: ['BGR'],
      procedureTypes: ['Reference for a preliminary ruling'],
    },
  ]);
  const answer = vi.mocked(fetch);
  const answerUnaborted = answer.getMockImplementation();
  const controller = new AbortController();
  answer.mockImplementation(async (url, init) => {
    if (String(init?.body).includes('cdm:case-law_originates_in_country')) {
      controller.abort();
      throw new DOMException('This operation was aborted', 'AbortError');
    }
    return (answerUnaborted as typeof fetch)(url, init);
  });

  const served = Promise.resolve(
    eurlex_get_relations.handler(
      eurlex_get_relations.input.parse({
        celex_number: '32016R0679',
        relation_types: ['interpreted_by'],
      }),
      createMockContext({ errors: eurlex_get_relations.errors, signal: controller.signal }),
    ),
  );

  await expect(served).rejects.toThrow();
  expect(controller.signal.aborted).toBe(true);
});

it('runs consolidated base-act lookup concurrently with traversal through the actual service, degrades on CELLAR error, and propagates abort (#277)', async () => {
  initService();
  const consWork = `${CELLAR}5f2552c2-cc45-11e6-ad7c-01aa75ed71a1`;
  let inFlight = 0;
  let maxInFlight = 0;
  let failBase = false;
  let abortBase: AbortController | undefined;
  const bodies: string[] = [];

  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const body = String(init.body);
      bodies.push(body);
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight--;
      if (body.includes('SELECT ?baseCelex WHERE')) {
        if (abortBase) {
          abortBase.abort();
          throw new DOMException('This operation was aborted', 'AbortError');
        }
        if (failBase) return new Response('Virtuoso 37000 Error SP030: rejected', { status: 400 });
        return new Response(
          JSON.stringify({
            head: { vars: ['baseCelex'] },
            results: { bindings: [{ baseCelex: { type: 'literal', value: '32016R0679' } }] },
          }),
        );
      }
      if (isResolutionQuery(body)) {
        return new Response(
          JSON.stringify({
            head: { vars: ['celexNumber', 'work'] },
            results: {
              bindings: requestedCelex(body).map((c) => ({
                celexNumber: { type: 'literal', value: c },
                work: { type: 'uri', value: consWork },
              })),
            },
          }),
        );
      }
      return new Response(JSON.stringify({ head: { vars: [] }, results: { bindings: [] } }));
    }),
  );

  // 1. Happy path: concurrent with traversal (maxInFlight >= 2, 3 total upstream requests)
  const ok = await runToolContract(eurlex_get_relations, {
    celex_number: '02016R0679-20160504',
    relation_types: ['interpreted_by'],
  });
  expect(ok.isError).not.toBe(true);
  expect(maxInFlight).toBeGreaterThanOrEqual(2);
  expect(bodies).toHaveLength(3);
  for (const body of bodies) {
    expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(CELLAR_REQUEST_LIMIT_BYTES);
  }
  expect((ok.structuredContent as { notice?: string }).notice).toContain('32016R0679');

  // 2. CELLAR 500 on base-act lookup degrades cleanly
  failBase = true;
  const degraded = await runToolContract(eurlex_get_relations, {
    celex_number: '02016R0679-20160504',
    relation_types: ['interpreted_by'],
  });
  expect(degraded.isError).not.toBe(true);
  expect((degraded.structuredContent as { notice?: string }).notice).toContain(
    'CELLAR did not return its base-act CELEX',
  );

  // 3. Caller abort during base-act lookup rejects
  failBase = false;
  abortBase = new AbortController();
  await expect(
    eurlex_get_relations.handler(
      eurlex_get_relations.input.parse({
        celex_number: '02016R0679-20160504',
        relation_types: ['interpreted_by'],
      }),
      createMockContext({ errors: eurlex_get_relations.errors, signal: abortBase.signal }),
    ),
  ).rejects.toThrow();
  expect(abortBase.signal.aborted).toBe(true);
});

it('runs unannotated interpreting rulings count concurrently with traversal through the actual service, degrades on CELLAR error, and propagates abort (#281)', async () => {
  initService();
  const gdprWork = `${CELLAR}3e485e15-11bd-11e6-ba9a-01aa75ed71a1`;
  let inFlight = 0;
  let maxInFlight = 0;
  let unannotatedValue = '14';
  let failCount = false;
  let abortCount: AbortController | undefined;
  const bodies: string[] = [];

  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const body = String(init.body);
      bodies.push(body);
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight--;
      if (body.includes('AS ?unannotated')) {
        if (abortCount) {
          abortCount.abort();
          throw new DOMException('This operation was aborted', 'AbortError');
        }
        if (failCount) return new Response('Virtuoso error', { status: 400 });
        return new Response(
          JSON.stringify({
            head: { vars: ['unannotated'] },
            results: {
              bindings: [
                {
                  unannotated: {
                    type: 'literal',
                    datatype: 'http://www.w3.org/2001/XMLSchema#integer',
                    value: unannotatedValue,
                  },
                },
              ],
            },
          }),
        );
      }
      if (isResolutionQuery(body)) {
        return new Response(
          JSON.stringify({
            head: { vars: ['celexNumber', 'work'] },
            results: {
              bindings: requestedCelex(body).map((c) => ({
                celexNumber: { type: 'literal', value: c },
                work: { type: 'uri', value: gdprWork },
              })),
            },
          }),
        );
      }
      return new Response(JSON.stringify({ head: { vars: [] }, results: { bindings: [] } }));
    }),
  );

  // 1. Concurrent with traversal (maxInFlight >= 2, 1 resolve + 1 traversal + 1 count = 3)
  const ok = await runToolContract(eurlex_get_relations, {
    celex_number: '32016R0679',
    relation_types: ['interpreted_by'],
    article: '170',
  });
  expect(ok.isError).not.toBe(true);
  expect(maxInFlight).toBeGreaterThanOrEqual(2);
  expect(bodies).toHaveLength(3);
  for (const body of bodies) {
    expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(CELLAR_REQUEST_LIMIT_BYTES);
  }
  const countBody = bodies.find((b) => b.includes('AS ?unannotated'));
  expect(countBody).toContain(
    'FILTER NOT EXISTS { ?relatedWork cdm:resource_legal_id_celex ?ownCelex',
  );
  expect(countBody).toContain('reference_to_modified_location');
  expect((ok.structuredContent as { notice?: string }).notice).toContain('14 interpreting rulings');

  // 2. Count === 0
  unannotatedValue = '0';
  const zero = await runToolContract(eurlex_get_relations, {
    celex_number: '32016R0679',
    relation_types: ['interpreted_by'],
    article: '170',
  });
  expect((zero.structuredContent as { notice?: string }).notice).toContain(
    'no interpreting ruling was left out for lacking a provision',
  );

  // 3. CELLAR error on count degrades to present wording
  failCount = true;
  const degraded = await runToolContract(eurlex_get_relations, {
    celex_number: '32016R0679',
    relation_types: ['interpreted_by'],
    article: '170',
  });
  expect(degraded.isError).not.toBe(true);
  expect((degraded.structuredContent as { notice?: string }).notice).toBe(
    'No interpreted_by rulings with a recorded provision in Article 170 were found for 32016R0679; rulings CELLAR records no provision for are left out. Name another article, or drop article to list every interpreting ruling.',
  );

  // 4. Caller abort during count query rejects
  failCount = false;
  abortCount = new AbortController();
  await expect(
    eurlex_get_relations.handler(
      eurlex_get_relations.input.parse({
        celex_number: '32016R0679',
        relation_types: ['interpreted_by'],
        article: '170',
      }),
      createMockContext({ errors: eurlex_get_relations.errors, signal: abortCount.signal }),
    ),
  ).rejects.toThrow();
  expect(abortCount.signal.aborted).toBe(true);
});
