/**
 * @fileoverview CELLAR's `owl:sameAs` aliases of works and of their expressions,
 * manifestations, and items, as CELLAR recorded them on 2026-12-18 (#233), and a stub
 * CELLAR answering the lookups a work_uri reaches — the dereference, the owning-work
 * query, the probe, eurlex_get_relations' source identity, and CELEX resolution — the
 * way CELLAR evaluates them: the triple sits on the CELLAR resource (`<…/cellar/{id}>
 * owl:sameAs <alias>`) and the alias holds none of its own, so only an arm that looks
 * the alias up as an `owl:sameAs` object finds it. A copy-suffixed CELEX-namespace
 * alias (`…/celex/62022TJ0181_1`) reads as a CELEX no work carries.
 * @module tests/fixtures/cellar-aliases
 */

import { CELLAR, requestedCelex } from './cellar-works.js';

type Row = Record<string, { type: string; value: string }>;
type Level = 'work' | 'expression' | 'manifestation' | 'item';
/**
 * A CELLAR work and every CELEX it carries. `copy` marks a work that carries its CELEX
 * without that CELEX's `resource/celex/{CELEX}` alias — a `cdm:do_not_index` copy
 * (aliased `…_1`) or a second work (aliased `…_EXT`) — so the CELEX resolves to
 * another work.
 */
type AliasWork = {
  uri: string;
  celexes: string[];
  copy?: true;
  /** Partial consolidated replica (#295): no `cdm:resource_legal_id_celex`, keeps `cdm:act_consolidated_date` and `owl:sameAs` CELEX alias. */
  partialConsDate?: string;
};

const RESOURCE = 'http://publications.europa.eu/resource/';
const CELEX_ALIAS = `${RESOURCE}celex/`;
const CDM = 'http://publications.europa.eu/ontology/cdm#';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';

/** CELLAR works these cases read, with every CELEX each carries. */
export const ALIAS_WORKS = {
  gdpr: { uri: `${CELLAR}3e485e15-11bd-11e6-ba9a-01aa75ed71a1`, celexes: ['32016R0679'] },
  reach: { uri: `${CELLAR}5a380587-970b-46c6-80b0-985dd1d4812d`, celexes: ['32006R1907'] },
  crr: { uri: `${CELLAR}ccd31733-df06-11e2-9165-01aa75ed71a1`, celexes: ['32013R0575'] },
  aiAct: { uri: `${CELLAR}dc8116a1-3fe6-11ef-865a-01aa75ed71a1`, celexes: ['32024R1689'] },
  schrems: { uri: `${CELLAR}cdf1b143-6c15-11e5-9317-01aa75ed71a1`, celexes: ['62014CJ0362'] },
  schremsCopy: {
    uri: `${CELLAR}ba3ad846-6e01-11e6-8829-01aa75ed71a1`,
    celexes: ['62014CJ0362'],
    copy: true,
  },
  aiProposal: { uri: `${CELLAR}e0649735-a372-11eb-9585-01aa75ed71a1`, celexes: ['52021PC0206'] },
  gdprConsolidated: {
    uri: `${CELLAR}5f2552c2-cc45-11e6-ad7c-01aa75ed71a1`,
    celexes: ['02016R0679-20160504'],
  },
  /** A national implementing measure carrying one CELEX per directive it was notified against. */
  nim: {
    uri: `${CELLAR}002d2e00-f978-11e4-a4c8-01aa75ed71a1`,
    celexes: ['71989L0391CZE_225030', '71997L0081CZE_225030', '71999L0070CZE_225030'],
  },
  /** A work CELLAR holds without a CELEX. */
  celexless: { uri: `${CELLAR}ebc64f6d-251c-11f1-a7dd-01aa75ed71a1`, celexes: [] },
  /** General Court judgment T-181/22: the work its CELEX resolves to, a copy, and a second work. */
  t181: { uri: `${CELLAR}bbd04459-8097-11ef-a67d-01aa75ed71a1`, celexes: ['62022TJ0181'] },
  t181Copy: {
    uri: `${CELLAR}ca51f381-8097-11ef-a67d-01aa75ed71a1`,
    celexes: ['62022TJ0181'],
    copy: true,
  },
  t181Ext: {
    uri: `${CELLAR}736c7d97-2efc-4194-9590-481bd3d19eeb`,
    celexes: ['62022TJ0181'],
    copy: true,
  },
  /** #295: partial consolidated replicas missing cdm:resource_legal_id_celex. */
  batteriesPartial: {
    uri: `${CELLAR}25ae2154-fe55-11f1-b38b-01aa75ed71a1`,
    celexes: ['02023R1542-20261111'],
    partialConsDate: '2026-11-11',
  },
  ecbPartial: {
    uri: `${CELLAR}700327e1-8af4-437d-bea8-2c575008e4e0`,
    celexes: ['02014D0029(01)-20170822'],
    partialConsDate: '2017-08-22',
  },
  celexlessCons: {
    uri: `${CELLAR}fixture-celexless-cons-alias`,
    celexes: [],
    partialConsDate: '2026-12-01',
  },
} satisfies Record<string, AliasWork>;

const { gdpr } = ALIAS_WORKS;

/** The GDPR's English expression, its XHTML manifestation, and that manifestation's item. */
export const GDPR_BELOW = {
  expression: `${gdpr.uri}.0006`,
  manifestation: `${gdpr.uri}.0006.03`,
  item: `${gdpr.uri}.0006.03/DOC_1`,
} as const;

/** Expression below the partial consolidated Batteries Regulation work (#295). */
export const BATTERIES_PARTIAL_BELOW = {
  expression: `${ALIAS_WORKS.batteriesPartial.uri}.0006`,
} as const;

/** Every CELLAR resource these cases read: its level, and the work it is or belongs to. */
const RESOURCES = new Map<string, { level: Level; work: AliasWork }>([
  ...Object.values(ALIAS_WORKS).map(
    (work: AliasWork) => [work.uri, { level: 'work' as const, work }] as const,
  ),
  ...(Object.entries(GDPR_BELOW) as [Level, string][]).map(
    ([level, uri]) => [uri, { level, work: gdpr }] as const,
  ),
  [BATTERIES_PARTIAL_BELOW.expression, { level: 'expression', work: ALIAS_WORKS.batteriesPartial }],
]);

/**
 * Each alias and the CELLAR resource(s) recording it, keyed by the label a case names
 * it by. The last three are stand-ins, their URIs made up: `nimAlias` and `celexless`
 * for an alias of a work carrying several CELEX numbers and of one carrying none, and
 * `shared` for an alias CELLAR records for two works, which no sampled alias was.
 */
export const ALIASES = {
  gdprOj: { uri: `${RESOURCE}oj/JOL_2016_119_R_0001`, holders: [gdpr.uri] },
  gdprEli: { uri: `${RESOURCE}eli/reg/2016/679/oj`, holders: [gdpr.uri] },
  gdprCelexExpression: { uri: `${RESOURCE}celex/32016R0679.ENG`, holders: [GDPR_BELOW.expression] },
  gdprOjExpression: {
    uri: `${RESOURCE}oj/JOL_2016_119_R_0001.ENG`,
    holders: [GDPR_BELOW.expression],
  },
  gdprUriserv: {
    uri: `${RESOURCE}uriserv/OJ.L_.2016.119.01.0001.01.ENG`,
    holders: [GDPR_BELOW.expression],
  },
  gdprManifestation: {
    uri: `${RESOURCE}oj/JOL_2016_119_R_0001.ENG.xhtml`,
    holders: [GDPR_BELOW.manifestation],
  },
  gdprUriservManifestation: {
    uri: `${RESOURCE}uriserv/OJ.L_.2016.119.01.0001.01.ENG.xhtml`,
    holders: [GDPR_BELOW.manifestation],
  },
  gdprItem: {
    uri: `${RESOURCE}oj/JOL_2016_119_R_0001.ENG.xhtml.L_2016119EN.01000101.doc.html`,
    holders: [GDPR_BELOW.item],
  },
  reachEli: { uri: `${RESOURCE}eli/reg/2006/1907/oj`, holders: [ALIAS_WORKS.reach.uri] },
  reachOj: { uri: `${RESOURCE}oj/JOL_2006_396_R_NS001`, holders: [ALIAS_WORKS.reach.uri] },
  crrEli: { uri: `${RESOURCE}eli/reg/2013/575/oj`, holders: [ALIAS_WORKS.crr.uri] },
  aiActOj: { uri: `${RESOURCE}oj/L_202401689`, holders: [ALIAS_WORKS.aiAct.uri] },
  schremsEcli: {
    uri: `${RESOURCE}ecli/ECLI%3AEU%3AC%3A2015%3A650`,
    holders: [ALIAS_WORKS.schrems.uri],
  },
  /** The ECLI alias CELLAR records for the ruling's do_not_index copy. */
  schremsCopyEcli: {
    uri: `${RESOURCE}ecli/ECLI%3AEU%3AC%3A2015%3A650_1`,
    holders: [ALIAS_WORKS.schremsCopy.uri],
  },
  aiProposalComnat: {
    uri: `${RESOURCE}comnat/COM_2021_0206_FIN`,
    holders: [ALIAS_WORKS.aiProposal.uri],
  },
  aiProposalImmc: {
    uri: `${RESOURCE}immc/COM%282021%29206%20final`,
    holders: [ALIAS_WORKS.aiProposal.uri],
  },
  gdprConsolidation: {
    uri: `${RESOURCE}consolidation/2016R0679%2F20160504`,
    holders: [ALIAS_WORKS.gdprConsolidated.uri],
  },
  gdprConsolidatedEli: {
    uri: `${RESOURCE}eli/reg/2016/679/2016-05-04`,
    holders: [ALIAS_WORKS.gdprConsolidated.uri],
  },
  nimAlias: { uri: `${RESOURCE}oj/JOL_2015_001_R_NIM1`, holders: [ALIAS_WORKS.nim.uri] },
  celexless: { uri: `${RESOURCE}oj/JOL_2026_001_R_CLESS`, holders: [ALIAS_WORKS.celexless.uri] },
  shared: { uri: `${RESOURCE}oj/JOL_2026_002_R_SHARE`, holders: [ALIAS_WORKS.reach.uri, gdpr.uri] },
  /** The CELEX-namespace aliases of T-181/22's copy and second work, naming no CELEX a work carries. */
  t181CopyCelex: { uri: `${CELEX_ALIAS}62022TJ0181_1`, holders: [ALIAS_WORKS.t181Copy.uri] },
  t181ExtCelex: { uri: `${CELEX_ALIAS}62022TJ0181_EXT`, holders: [ALIAS_WORKS.t181Ext.uri] },
  /** #295: aliases of partial consolidated replicas. */
  batteriesPartialEli: {
    uri: `${RESOURCE}eli/reg/2023/1542/2026-11-11`,
    holders: [ALIAS_WORKS.batteriesPartial.uri],
  },
  batteriesPartialCons: {
    uri: `${RESOURCE}consolidation/2023R1542%2F20261111`,
    holders: [ALIAS_WORKS.batteriesPartial.uri],
  },
  ecbPartialEli: {
    uri: `${RESOURCE}eli/dec/2014/477/2017-08-22`,
    holders: [ALIAS_WORKS.ecbPartial.uri],
  },
  celexlessConsAlias: {
    uri: `${RESOURCE}consolidation/2023R1542%2F20261201`,
    holders: [ALIAS_WORKS.celexlessCons.uri],
  },
} satisfies Record<string, { uri: string; holders: string[] }>;

/** An alias no CELLAR resource records: the GDPR's OJ alias one page on. */
export const INVENTED_ALIAS = `${RESOURCE}oj/JOL_2016_119_R_9999`;

/** A copy-suffixed CELEX-namespace alias no CELLAR resource records. */
export const INVENTED_COPY_ALIAS = `${CELEX_ALIAS}62022TJ9999_1`;

const HOLDERS = new Map<string, string[]>(
  Object.values(ALIASES).map(({ uri, holders }) => [uri, holders]),
);

const literal = (value: string) => ({ type: 'literal', value });
const uri = (value: string) => ({ type: 'uri', value });

/** The path from a resource of `level` to its work, as the owning-work query writes it. */
function pathToWork(level: Exclude<Level, 'work'>, subject: string): string {
  switch (level) {
    case 'expression':
      return `${subject} cdm:expression_belongs_to_work ?work`;
    case 'manifestation':
      return `${subject} cdm:manifestation_manifests_expression ?expression . ?expression cdm:expression_belongs_to_work ?work`;
    case 'item':
      return `${subject} cdm:item_belongs_to_manifestation ?manifestation . ?manifestation cdm:manifestation_manifests_expression ?expression . ?expression cdm:expression_belongs_to_work ?work`;
  }
}

const encodeAlias = (celex: string) =>
  encodeURIComponent(celex).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/**
 * The owning-work row of `work` under `kind`, its CELEX read the way the sub-SELECT
 * counts them, and `?celexAliasHeld` 1 when the work carries the CELEX alias of a CELEX
 * it carries, as CELLAR computes it (0 otherwise, a work with no CELEX included).
 * On a partial consolidated replica (#295), `celex` stays unbound and `celexAlias` /
 * `consDate` bind only when the query projects and reads them.
 */
function ownerRow(kind: string, work: AliasWork, query: string): Row {
  const celexes = work.celexes.toSorted();
  const aliasUri = celexes[0] ? `${CELEX_ALIAS}${encodeAlias(celexes[0])}` : undefined;
  const projectsAlias = query.includes('AS ?celexAlias)');
  const projectsConsDate =
    query.includes('cdm:act_consolidated_date') && query.includes('AS ?consDate)');
  if (work.partialConsDate) {
    return {
      work: uri(work.uri),
      kind: literal(kind),
      celexCount: literal('0'),
      celexAliasHeld: literal('0'),
      ...(projectsAlias && aliasUri ? { celexAlias: literal(aliasUri) } : {}),
      ...(projectsConsDate ? { consDate: literal(work.partialConsDate) } : {}),
    };
  }
  return {
    work: uri(work.uri),
    kind: literal(kind),
    celexCount: literal(String(celexes.length)),
    celexAliasHeld: literal(celexes.length > 0 && !work.copy ? '1' : '0'),
    ...(celexes[0] ? { celex: literal(celexes[0]) } : {}),
    ...(projectsAlias && aliasUri && !work.copy ? { celexAlias: literal(aliasUri) } : {}),
  };
}

/** The URI an owning-work query looks up, read from its expression arm. */
const OWNER_SUBJECT =
  /\{ <([^>]+)> cdm:expression_belongs_to_work \?work \. BIND\("expression" AS \?kind\) \}/;

/**
 * Answer the owning-work query: a resource below a work through the arm that walks
 * its own path, an alias through the alias arm of its holder's level, which finds it
 * only by looking it up as the object of `owl:sameAs`. Rows ordered by work, cut to
 * the query's LIMIT.
 */
function ownerRows(query: string, subject: string): Row[] {
  const rows: Row[] = [];
  const own = RESOURCES.get(subject);
  if (own && own.level !== 'work') {
    const arm = `${pathToWork(own.level, `<${subject}>`)} . BIND("${own.level}" AS ?kind)`;
    if (query.includes(arm)) rows.push(ownerRow(own.level, own.work, query));
  }
  const looksUpAlias = query.includes(`<http://www.w3.org/2002/07/owl#sameAs> <${subject}>`);
  for (const holder of HOLDERS.get(subject) ?? []) {
    const resource = RESOURCES.get(holder);
    if (!resource || !looksUpAlias) continue;
    const kind = `${resource.level} alias`;
    if (query.includes(`BIND("${kind}" AS ?kind)`)) rows.push(ownerRow(kind, resource.work, query));
  }
  const limit = Number(/LIMIT (\d+)\s*$/.exec(query)?.[1] ?? rows.length);
  return rows
    .toSorted((a, b) => (a.work?.value ?? '').localeCompare(b.work?.value ?? ''))
    .slice(0, limit);
}

/**
 * The stub CELLAR's answer to a query a work_uri reaches, or undefined for any other
 * query: the dereference (one aggregate row, as CELLAR answers an aggregate over no
 * match), the owning-work query, the probe of a URI CELLAR holds triples for (none for
 * an alias), and eurlex_get_relations' source identity.
 */
export function answerWorkUriLookup(query: string): Row[] | undefined {
  const owned = OWNER_SUBJECT.exec(query)?.[1];
  if (owned) return ownerRows(query, owned);

  const dereferenced = /<([^>]+)> cdm:resource_legal_id_celex \?celexValue \./.exec(query)?.[1];
  if (dereferenced && query.includes('AS ?celexCount')) {
    const resource = RESOURCES.get(dereferenced);
    const work = resource?.level === 'work' ? resource.work : undefined;
    if (work?.partialConsDate) {
      const readsConsFallback =
        query.includes('cdm:act_consolidated_date') &&
        query.includes('AS ?celexAlias)') &&
        query.includes('AS ?consDate)');
      const aliasUri = work.celexes[0]
        ? `${CELEX_ALIAS}${encodeAlias(work.celexes[0])}`
        : undefined;
      return [
        {
          celexCount: literal('0'),
          ...(readsConsFallback && aliasUri
            ? { celexAlias: literal(aliasUri), consDate: literal(work.partialConsDate) }
            : {}),
        },
      ];
    }
    const celexes = work ? work.celexes.toSorted() : [];
    return [
      {
        celexCount: literal(String(celexes.length)),
        ...(celexes[0] ? { celex: literal(celexes[0]) } : {}),
      },
    ];
  }

  const probed = /\{ SELECT \?p WHERE \{ <([^>]+)> \?p \?o \} LIMIT 1 \}/.exec(query)?.[1];
  if (probed) {
    const resource = RESOURCES.get(probed);
    if (!resource) return [];
    return [
      {
        p: uri(RDF_TYPE),
        ...(resource.level === 'work' ? { type: uri(`${CDM}work`) } : {}),
      },
    ];
  }

  const identified = /<([^>]+)> cdm:resource_legal_id_celex \?sourceCelex \./.exec(query)?.[1];
  if (identified) {
    const resource = RESOURCES.get(identified);
    const work = resource?.level === 'work' ? resource.work : undefined;
    if (work?.partialConsDate) {
      const readsAliasArm =
        query.includes(`<${identified}> cdm:act_consolidated_date`) &&
        query.includes('http://publications.europa.eu/resource/celex/');
      const celex = work.celexes[0];
      if (!readsAliasArm || !celex) return [];
      const encoded = encodeAlias(celex);
      return [
        {
          sourceCelex: literal(encoded),
          canonicalAlias: uri(`${CELEX_ALIAS}${encoded}`),
        },
      ];
    }
    const celexes = work ? work.celexes.toSorted() : [];
    return celexes.slice(0, 2).map((celex) => ({
      sourceCelex: literal(celex),
      ...(!work?.copy &&
      query.includes(`<${identified}> <http://www.w3.org/2002/07/owl#sameAs> ?canonicalAlias`)
        ? { canonicalAlias: uri(`${CELEX_ALIAS}${encodeAlias(celex)}`) }
        : {}),
    }));
  }
  return undefined;
}

/**
 * Answer a CELEX resolution query as CELLAR does: one row per work carrying each
 * requested CELEX, `?canonicalAlias` bound only on the work that carries the CELEX's
 * alias, and no row for a CELEX no work carries — the CELEX a copy-suffixed alias
 * (`…/celex/62022TJ0181_1`) reads as among them. Partial consolidated replicas match
 * only when the query looks up their `resource/celex/` `owl:sameAs` alias gated on
 * `cdm:act_consolidated_date`.
 */
export function aliasResolutionRows(query: string): Row[] {
  return requestedCelex(query).flatMap((celex) =>
    Object.values(ALIAS_WORKS)
      .filter((work: AliasWork) => {
        if (!work.celexes.includes(celex)) return false;
        if (!work.partialConsDate) return true;
        const aliasUri = `${CELEX_ALIAS}${encodeAlias(celex)}`;
        return (
          query.includes('cdm:act_consolidated_date') &&
          (query.includes(`owl#sameAs> <${aliasUri}>`) ||
            (query.includes('VALUES ?canonicalAlias') && query.includes(`<${aliasUri}>`)))
        );
      })
      .map((work: AliasWork) => ({
        celexNumber: literal(celex),
        work: uri(work.uri),
        ...(work.copy ? {} : { canonicalAlias: uri(`${CELEX_ALIAS}${encodeAlias(celex)}`) }),
      })),
  );
}

/** The `{ head, results }` body CELLAR answers a SELECT with. */
export const sparqlResults = (bindings: Row[]) =>
  new Response(JSON.stringify({ head: { vars: [] }, results: { bindings } }), { status: 200 });
