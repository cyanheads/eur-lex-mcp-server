/**
 * @fileoverview The CELLAR work a URI names when it is not the work's own URI: an
 * expression, manifestation, or item of the work (#158, #228), or an `owl:sameAs`
 * alias CELLAR records for the work or for one of those (#233). CELLAR mints works,
 * expressions, manifestations, and items under `…/resource/cellar/` and records the
 * identifiers other systems give them as aliases in other namespaces — `resource/eli/…`,
 * `resource/oj/…`, `resource/uriserv/…`, `resource/ecli/…`, `resource/comnat/…`,
 * `resource/immc/…`, `resource/consolidation/…`, `resource/celex/{CELEX}.ENG`, and the
 * `resource/celex/` aliases of a CELEX no work carries (a `do_not_index` copy's `…_1`, a
 * second work's `…_EXT`, some summaries' `…_SUM`) — as `<…/cellar/{id}> owl:sameAs
 * <alias>`, the alias holding no triples of its own. One query walks each level's path
 * up to its work, from the URI itself and from the resource it is an alias of, and
 * reads that work's CELEX and whether the work carries that CELEX's own alias.
 * eurlex_get_document sends it once a work_uri's dereference, or a `resource/celex/`
 * alias's CELEX resolution, finds no work; eurlex_get_relations sends it for a work_uri
 * that is not a bare CELLAR work URI before traversing, and for a `resource/celex/`
 * alias whose CELEX no work carries. Neither sends it for a URI longer than
 * `SOURCE_WORK_URI_MAX_LENGTH`, which no CELLAR resource has.
 * @module services/cellar-sparql/work-owner
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { isDegradableCellarError } from './cellar-read.js';
import { CellarSparqlService } from './cellar-sparql-service.js';
import { CELEX_ALIAS_NAMESPACE, decodeCelexAlias } from './eli-resolution.js';
import type { SparqlBinding } from './types.js';
import { canonicalAliasPattern, isCanonicalRow, resolveRequestedCelex } from './work-resolution.js';

/** The namespace CELLAR mints its own resources in, in the `http` form it stores. */
const CELLAR_NAMESPACE = 'http://publications.europa.eu/resource/cellar/';

/**
 * True for a bare CELLAR work URI, `…/cellar/{id}`. CELLAR names each resource below a
 * work by suffixing the work's id (`….0006`, `….0006.03`, `….0006.03/DOC_1`), and no
 * work id carries a `.` or `/`, so any other URI — below a work, or outside CELLAR's
 * namespace — names its work only through the owning-work query.
 */
export function isCellarWorkUri(uri: string): boolean {
  const id = uri.startsWith(CELLAR_NAMESPACE) ? uri.slice(CELLAR_NAMESPACE.length) : '';
  return id !== '' && !/[./]/.test(id);
}

type TraversalSource =
  | { kind: 'direct' | 'unverified'; celex?: string; multipleCelex?: boolean; notice?: string }
  | { kind: 'redirect'; celex: string; target: string; notice?: string };

/**
 * Read at most two CELEX before joining aliases. A second CELEX makes the
 * act ambiguous (#73). Only a bare work with one CELEX and no matching alias
 * needs the canonical resolver (#248). Outgoing edges need no source CELEX,
 * so both the outgoing check and the copy follow-up are best effort.
 */
export async function traversalSource(
  svc: Pick<CellarSparqlService, 'query' | 'timeoutMs'>,
  work: string,
  incoming: boolean,
  ctx: Context,
): Promise<TraversalSource> {
  const bare = isCellarWorkUri(work);
  if (!bare && !incoming) return { kind: 'direct' };
  const identity = `SELECT ?sourceCelex WHERE {
  <${work}> cdm:resource_legal_id_celex ?sourceCelex .
} ORDER BY ?sourceCelex LIMIT 2`;
  const query = bare
    ? `SELECT ?sourceCelex ?canonicalAlias WHERE {
  {
    { ${identity} }
    ${canonicalAliasPattern('?sourceCelex', `<${work}>`)}
  }
  UNION
  {
    <${work}> cdm:act_consolidated_date ?_consDateCheck ;
      ${OWL_SAME_AS} ?canonicalAlias .
    FILTER NOT EXISTS { <${work}> cdm:resource_legal_id_celex ?_hasCelex . }
    FILTER(STRSTARTS(STR(?canonicalAlias), "${CELEX_ALIAS_NAMESPACE}"))
    BIND(STRAFTER(STR(?canonicalAlias), "${CELEX_ALIAS_NAMESPACE}") AS ?sourceCelex)
  }
} LIMIT 2`
    : identity;
  // Incoming traversal relies on identity for treaty and national measure filters.
  const deadline = Date.now() + svc.timeoutMs;
  const required = incoming ? await svc.query(query, ctx) : undefined;
  /**
   * Keep at least nine tenths of the remaining budget for the page. The optional
   * reads share one allowance, even if the first succeeds just before its deadline.
   */
  const now = Date.now();
  const checkUntil = now + Math.min(3_000, Math.floor((deadline - now) / 10));
  const bounded: Pick<CellarSparqlService, 'query'> = {
    query: (sparql, context) => {
      context.signal.throwIfAborted();
      const timeoutMs = checkUntil - Date.now();
      if (timeoutMs <= 0) throw serviceUnavailable('No time remains to verify the copy.');
      return svc.query(sparql, context, { timeoutMs });
    },
  };
  let identityCelex: string | undefined;
  try {
    const rows = required ?? (await bounded.query(query, ctx));
    const values = new Set(
      rows.flatMap((row) => {
        const raw = CellarSparqlService.bindingValue(row, 'sourceCelex');
        return raw ? [decodeCelexAlias(raw)] : [];
      }),
    );
    const [celex] = values;
    if (!celex) return { kind: 'direct' };
    if (values.size !== 1) return { kind: 'direct', multipleCelex: true };
    identityCelex = celex;
    if (!bare || rows.some(isCanonicalRow)) return { kind: 'direct', celex };
    const { works, notice } = await resolveRequestedCelex(bounded, [celex], ctx);
    const target = works.get(celex);
    return target && target !== work
      ? { kind: 'redirect', celex, target, ...(notice ? { notice } : {}) }
      : { kind: 'direct', celex, ...(notice ? { notice } : {}) };
  } catch (error) {
    if (!isDegradableCellarError(error, ctx.signal) || error.name === 'AbortError') throw error;
    return { kind: 'unverified', ...(identityCelex ? { celex: identityCelex } : {}) };
  }
}

/** The levels below a work, each with its path up to `?work` from `subject`. */
const PATHS_TO_WORK = {
  expression: (subject: string) => `${subject} cdm:expression_belongs_to_work ?work`,
  manifestation: (subject: string) =>
    `${subject} cdm:manifestation_manifests_expression ?expression . ?expression cdm:expression_belongs_to_work ?work`,
  item: (subject: string) =>
    `${subject} cdm:item_belongs_to_manifestation ?manifestation . ?manifestation cdm:manifestation_manifests_expression ?expression . ?expression cdm:expression_belongs_to_work ?work`,
} as const;

type BelowWorkLevel = keyof typeof PATHS_TO_WORK;
const BELOW_WORK_LEVELS = Object.keys(PATHS_TO_WORK) as BelowWorkLevel[];

/** What a URI names, as the query's `?kind` binds it. */
const OWNER_KINDS = [
  ...BELOW_WORK_LEVELS,
  'work alias',
  ...BELOW_WORK_LEVELS.map((level) => `${level} alias` as const),
] as const;
export type OwnerKind = (typeof OWNER_KINDS)[number];

const OWL_SAME_AS = '<http://www.w3.org/2002/07/owl#sameAs>';

/**
 * The owning-work query for `safeUri`, which must already have passed
 * `isSafeSparqlIri`. One arm per level from the URI itself, one alias arm per level
 * from the resource the URI is `owl:sameAs`, and one alias arm for the work itself,
 * which requires a type of cdm:work or a subclass of it so an alias of an expression
 * never binds the expression as the work. Each alias arm looks the alias up as an
 * object, an index lookup whatever the size of the work.
 *
 * The arms sit in a sub-SELECT: beside the OPTIONAL in one group, CELLAR counts one
 * CELEX of a work that carries several. Two rows ordered by work tell an alias CELLAR
 * records for more than one resource from one it records for a single resource.
 *
 * Outside the arms, the work's own `resource/celex/` aliases are read by subject and
 * compared with its CELEX: a work that carries the alias of a CELEX it carries is the
 * work that CELEX resolves to, and a `do_not_index` copy (aliased `…_1`) or a second
 * work (`…_EXT`), which carries the same CELEX under another alias, is not. The
 * comparison sits in the aggregate: an `OPTIONAL` filtered on the built alias IRI is
 * the form CELLAR evaluates unreliably in a grouped query.
 */
export function workOwnerQuery(safeUri: string): string {
  const uri = `<${safeUri}>`;
  const arms = [
    ...BELOW_WORK_LEVELS.map(
      (level) => `{ ${PATHS_TO_WORK[level](uri)} . BIND("${level}" AS ?kind) }`,
    ),
    `{ ?work ${OWL_SAME_AS} ${uri} . ?work a ?workType . ?workType <http://www.w3.org/2000/01/rdf-schema#subClassOf>* cdm:work . BIND("work alias" AS ?kind) }`,
    ...BELOW_WORK_LEVELS.map(
      (level) =>
        `{ ?aliased ${OWL_SAME_AS} ${uri} . ${PATHS_TO_WORK[level]('?aliased')} . BIND("${level} alias" AS ?kind) }`,
    ),
  ];
  const celexAliasHeld = `(MAX(IF(STR(?ownCelexAlias) = CONCAT("${CELEX_ALIAS_NAMESPACE}", ENCODE_FOR_URI(STR(?celexValue))), 1, 0)) AS ?celexAliasHeld)`;
  return `SELECT ?work ?kind (MIN(STR(?celexValue)) AS ?celex) (COUNT(DISTINCT ?celexValue) AS ?celexCount) ${celexAliasHeld} (MIN(STR(?ownCelexAlias)) AS ?celexAlias) (MIN(STR(?consDate)) AS ?consDate) WHERE {\n  {\n    SELECT ?work ?kind WHERE {\n      ${arms.join('\n      UNION\n      ')}\n    }\n  }\n  OPTIONAL { ?work cdm:resource_legal_id_celex ?celexValue . }\n  OPTIONAL { ?work cdm:act_consolidated_date ?consDate . }\n  OPTIONAL { ?work ${OWL_SAME_AS} ?ownCelexAlias . FILTER(STRSTARTS(STR(?ownCelexAlias), "${CELEX_ALIAS_NAMESPACE}")) }\n} GROUP BY ?work ?kind ORDER BY ?work LIMIT 2`;
}

/** The work a URI names, and what the URI is relative to it. */
export interface WorkOwner {
  /** The work's lowest CELEX; absent when it carries none. */
  celex?: string;
  /** How many CELEX numbers the work carries. */
  celexCount: number;
  /**
   * True when the work carries the `resource/celex/` alias of a CELEX it carries, so
   * that CELEX resolves to it; false for a copy or second work holding a CELEX another
   * work resolves, and for a work with no CELEX.
   */
  holdsCelexAlias: boolean;
  kind: OwnerKind;
  /** The CELLAR work URI. */
  work: string;
}

/** The distinct works the owning-work query's rows name, lowest URI first. */
export function readWorkOwners(bindings: readonly SparqlBinding[]): WorkOwner[] {
  const owners: WorkOwner[] = [];
  for (const binding of bindings) {
    const work = CellarSparqlService.bindingValue(binding, 'work');
    const rawKind = CellarSparqlService.bindingValue(binding, 'kind');
    const kind = OWNER_KINDS.find((candidate) => candidate === rawKind);
    if (!work || !kind || owners.some((owner) => owner.work === work)) continue;
    const ownCelex = CellarSparqlService.bindingValue(binding, 'celex');
    const ownCount = Number(CellarSparqlService.bindingValue(binding, 'celexCount'));
    const celexAlias = CellarSparqlService.bindingValue(binding, 'celexAlias');
    const consDate = CellarSparqlService.bindingValue(binding, 'consDate');
    const fallbackCelex =
      !ownCelex && consDate && celexAlias?.startsWith(CELEX_ALIAS_NAMESPACE)
        ? decodeCelexAlias(celexAlias)
        : undefined;
    const celex = ownCelex ?? (fallbackCelex || undefined);
    owners.push({
      work,
      kind,
      celexCount: ownCelex ? ownCount : fallbackCelex ? 1 : ownCount,
      holdsCelexAlias: ownCelex
        ? CellarSparqlService.bindingValue(binding, 'celexAliasHeld') === '1'
        : Boolean(fallbackCelex),
      ...(celex ? { celex } : {}),
    });
  }
  return owners;
}

/**
 * The works `safeUri` names (one query): none for a URI that is neither below a work
 * nor an alias of one, two when CELLAR records it for more than one.
 */
export async function resolveWorkOwners(
  svc: Pick<CellarSparqlService, 'query'>,
  safeUri: string,
  ctx: Context,
): Promise<WorkOwner[]> {
  return readWorkOwners(await svc.query(workOwnerQuery(safeUri), ctx));
}

const INDEFINITE_ARTICLE: Record<BelowWorkLevel, string> = {
  expression: 'an',
  manifestation: 'a',
  item: 'an',
};

/**
 * What a URI names, as a notice reads it: `an expression of the CELLAR work …`, `an
 * alias of the CELLAR work …`, `an alias of an item of the CELLAR work …`.
 */
export function describeOwner({ kind, work }: WorkOwner): string {
  const ofWork = `the CELLAR work ${work}`;
  if (kind === 'work alias') return `an alias of ${ofWork}`;
  const [level, alias] = kind.split(' ') as [BelowWorkLevel, 'alias' | undefined];
  const below = `${INDEFINITE_ARTICLE[level]} ${level} of ${ofWork}`;
  return alias ? `an alias of ${below}` : below;
}

/** True when the URI names a resource below the work rather than the work itself. */
export function namesBelowWork({ kind }: WorkOwner): boolean {
  return kind !== 'work alias';
}

/** The sentence naming the second work a work_uri names, which the call did not read. */
export function otherOwnerNotice(other: WorkOwner): string {
  return `CELLAR records work_uri for more than one resource: it also names ${describeOwner(other)}${other.celex ? `, CELEX ${other.celex}` : ''}.`;
}
