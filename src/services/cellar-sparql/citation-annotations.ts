/**
 * @fileoverview The places CELLAR annotates a citation with (#257): on a
 * `cdm:work_cites_work` edge, the provision or paragraph of the cited work, and where in
 * the citing work it is cited. Read for the `cites` rows of a page, and tested by the
 * filter that keeps the works citing one article.
 *
 * An annotation is an `owl:Axiom` over the edge's two works carrying up to two fragments.
 * Two of CELLAR's habits shape every read here (2026-12-21):
 *  - The citing work of an annotation can be a `do_not_index` copy of the work its CELEX
 *    resolves to, at times with nothing on that work itself (`62021CJ0340`), so the works
 *    sharing the citing CELEX are read as one. No annotation cites a copy.
 *  - On 64 case-law summaries one annotation node merges many citations, listing every
 *    target and fragment with nothing tying them together. A node with several cited works
 *    is left out, and fragments several on both sides are reported unpaired.
 * @module services/cellar-sparql/citation-annotations
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { type ArticleFilter, citedArticlePattern } from './article-designator.js';
import { CellarSparqlService } from './cellar-sparql-service.js';
import {
  CELEX_PATTERN,
  celexLiteral,
  escapeSparqlLiteral,
  isSafeSparqlIri,
} from './eli-resolution.js';
import { queryRequestChunks } from './request-chunks.js';

/** The citation edge, from the citing work to the cited one. */
export const CITES_PREDICATE = 'cdm:work_cites_work';

/**
 * CELLAR times out joining a computed STRDT to the CELEX index. Read the
 * references of this decision once and join their typed VALUES before paging.
 * A bare CELEX contributes an edge with no fragment.
 */
export async function nationalReferences(
  svc: Pick<CellarSparqlService, 'query'>,
  workUri: string,
  ctx: Context,
) {
  const rows = await svc.query(
    `SELECT ?ref WHERE { <${workUri}> cdm:case-law_national_act_reference_european ?ref . }`,
    ctx,
  );
  const targets = new Map<string, Set<string>>();
  for (const row of rows) {
    const raw = row.ref?.value;
    if (!raw) continue;
    const separator = raw.indexOf('-');
    const celex = separator < 0 ? raw : raw.slice(0, separator);
    if (!CELEX_PATTERN.test(celex)) continue;
    const fragments = targets.get(celex) ?? new Set<string>();
    targets.set(celex, fragments);
    if (separator >= 0) {
      const fragment = nationalFragment(raw.slice(separator + 1).trim());
      if (fragment) fragments.add(fragment);
    }
  }
  return targets;
}

/** Point codes such as A60P1PTA) carry a stray closing parenthesis. */
function nationalFragment(fragment: string): string {
  return fragment.endsWith(')') && !fragment.includes('(') ? fragment.slice(0, -1) : fragment;
}

/** Match the complete CELEX before the first hyphen, including balanced suffixes. */
function nationalReference(citing: string, cited: string): string {
  const prefix = `${citing} cdm:case-law_national_act_reference_european ?ref .`;
  const target = `${cited} cdm:resource_legal_id_celex ?refId .`;
  const id = 'STRBEFORE(CONCAT(STR(?ref), "-"), "-")';
  return `${prefix} ${target} FILTER(${id}=STR(?refId))`;
}

const FRAGMENT = 'STRAFTER(STR(?ref), "-")';

/** Alternate paths for cites, inside the same grouping and paging as ordinary edges. */
export function citationEdge(
  citing: string,
  cited: string,
  national: 'incoming' | readonly string[] | undefined,
  article?: ArticleFilter,
): string {
  const ordinary = `${citing} ${CITES_PREDICATE} ${cited} .${article ? ` ${citedArticleFilter(citing, cited, article)}` : ''}`;
  if (!national) return ordinary;
  const arms = [ordinary];
  if (!article)
    arms.push(
      `${citing} cdm:case-law_national_based_on_resource_legal ${cited} . ${cited} cdm:resource_legal_id_celex ?basisId .`,
    );
  const reference = nationalReference(citing, cited);
  if (national !== 'incoming') {
    if (national.length)
      arms.push(
        `VALUES ?refId { ${national.map(celexLiteral).join(' ')} } ${cited} cdm:resource_legal_id_celex ?refId .`,
      );
  } else if (article) {
    const pattern = escapeSparqlLiteral(citedArticlePattern(article, 'national'));
    arms.push(`${reference} FILTER(REGEX(${FRAGMENT}, "${pattern}", "i"))`);
  } else arms.push(reference);
  return `{ ${arms.join(' } UNION { ')} }`;
}

/** One place a work cites another from and to; at least one side is recorded. */
export interface WorkCitation {
  /** The provision or paragraph of the cited work, as CELLAR codes it (`A82P1`, `N57`). */
  cited?: string;
  /** Where the citing work cites it, as CELLAR writes it (`N 14 - 16 18`). */
  citing?: string;
}

const OWL = 'http://www.w3.org/2002/07/owl#';
const CITED_FRAGMENT = '<http://publications.europa.eu/ontology/annotation#fragment_cited_target>';
const CITING_FRAGMENT =
  '<http://publications.europa.eu/ontology/annotation#fragment_citing_source>';

/** The annotation of the edge `citing` → `cited`. Full IRIs: the service declares neither vocabulary. */
function annotationOf(annotation: string, citing: string, cited: string): string {
  return `${annotation} <${OWL}annotatedSource> ${citing} ; <${OWL}annotatedProperty> ${CITES_PREDICATE} ; <${OWL}annotatedTarget> ${cited} .`;
}

/** Leaves out an annotation that names a second cited work beside `cited`. */
function soleCitedWork(annotation: string, cited: string): string {
  return `FILTER NOT EXISTS { ${annotation} <${OWL}annotatedTarget> ?otherCited . FILTER(?otherCited != ${cited}) }`;
}

/** Binds `?citingCopy` to each other work holding a CELEX of `citing`. */
function copiesOf(citing: string): string {
  return `${citing} cdm:resource_legal_id_celex ?citingCelex . ?citingCopy cdm:resource_legal_id_celex ?citingCelex . FILTER(?citingCopy != ${citing})`;
}

/**
 * The filter keeping a citing work only when an annotation of its edge to `cited`, its own
 * or a copy's, records a fragment in `article` ({@link citedArticlePattern}). On one line,
 * since a window-end continuation query carrying it is handed to callers as one.
 */
function citedArticleFilter(citing: string, cited: string, article: ArticleFilter): string {
  const pattern = escapeSparqlLiteral(citedArticlePattern(article));
  const recordedOn = (work: string) =>
    `${annotationOf('?articleCitation', work, cited)} ?articleCitation ${CITED_FRAGMENT} ?citedArticle . FILTER(REGEX(STR(?citedArticle), "${pattern}", "i")) ${soleCitedWork('?articleCitation', cited)}`;
  return `FILTER(EXISTS { ${recordedOn(citing)} } || EXISTS { ${copiesOf(citing)} ${recordedOn('?citingCopy')} })`;
}

/** The ends of a citation edge a row holds: the related work, and which way the edge runs. */
interface CitesRow {
  direction: 'outgoing' | 'incoming';
  relatedCelexNumber?: string;
  relatedWorkUri: string;
}

/** The work a page's `cites` rows start from. */
export interface CitationSource {
  /** The term its incoming edges reach: its IRI, or a variable `versionValues` binds. */
  citedTerm: string;
  outgoing?: ReadonlyMap<string, Set<string>> | undefined;
  /** The `VALUES` block binding `citedTerm`, for a treaty read across its versions. */
  versionValues?: string;
  workUri: string;
}

const edgeKey = (direction: string, relatedWorkUri: string) => `${direction} ${relatedWorkUri}`;

/** The follow-up over `rows`: one `UNION` arm per direction present, a row per annotation. */
function citationsQuery(source: CitationSource, rows: readonly CitesRow[]): string {
  const arm = (direction: CitesRow['direction']) => {
    const works = rows.filter((row) => row.direction === direction);
    if (works.length === 0) return [];
    const [citing, cited] =
      direction === 'outgoing'
        ? [`<${source.workUri}>`, '?relatedWork']
        : ['?relatedWork', source.citedTerm];
    const versions =
      direction === 'incoming' && source.versionValues ? ` ${source.versionValues}` : '';
    const national =
      direction === 'incoming' &&
      works.some((row) => row.relatedCelexNumber?.startsWith('8') !== false);
    const annotations = `{ ${annotationOf('?citation', citing, cited)} } UNION { ${copiesOf(citing)} ${annotationOf('?citation', '?citingCopy', cited)} }
  ${soleCitedWork('?citation', cited)}
  OPTIONAL { ?citation ${CITED_FRAGMENT} ?cited . }
  OPTIONAL { ?citation ${CITING_FRAGMENT} ?citing . }`;
    return [
      `{
  VALUES ?relatedWork { ${works.map((row) => `<${row.relatedWorkUri}>`).join(' ')} }${versions}
  ${national ? `{ ${annotations} } UNION { ${nationalReference(citing, cited)} BIND(${FRAGMENT} AS ?nationalFragment) }` : annotations}
  BIND("${direction}" AS ?direction)
}`,
    ];
  };
  const body = [...arm('outgoing'), ...arm('incoming')].join(' UNION ');
  return `SELECT ?relatedWork ?direction${body.includes('?nationalFragment') ? ' ?nationalFragment' : ''} ?citation ?cited ?citing WHERE { ${body} }`;
}

/** The fragments of one annotation of one edge. */
interface Fragments {
  cited: Set<string>;
  citing: Set<string>;
}

/** The citations one annotation records; several fragments on both sides stay unpaired. */
function citationsOf({ cited, citing }: Fragments): WorkCitation[] {
  if (cited.size > 1 && citing.size > 1) {
    return [...[...cited].map((c) => ({ cited: c })), ...[...citing].map((c) => ({ citing: c }))];
  }
  const citingParts = citing.size > 0 ? [...citing].map((c) => ({ citing: c })) : [{}];
  const citedParts = cited.size > 0 ? [...cited].map((c) => ({ cited: c })) : [{}];
  return citedParts.flatMap((to) => citingParts.map((from) => ({ ...to, ...from })));
}

const FRAGMENT_ORDER = new Intl.Collator('en', { numeric: true });

/** Orders citations by cited fragment then citing one, numbers by value, an absent fragment last. */
function compareCitations(a: WorkCitation, b: WorkCitation): number {
  const compare = (x: string | undefined, y: string | undefined) =>
    x === undefined || y === undefined
      ? Number(x === undefined) - Number(y === undefined)
      : FRAGMENT_ORDER.compare(x, y);
  return compare(a.cited, b.cited) || compare(a.citing, b.citing);
}

/**
 * The distinct citations CELLAR annotates the edge of each `cites` row with, sorted; a row
 * with none is absent from the map. Fragments are CELLAR's own text, trimmed. The rows are
 * read in one ungrouped lookup, split into as many requests as CELLAR's request limit
 * needs and sent together ({@link queryRequestChunks}); a failed request fails the read,
 * and the caller's cancellation ends it as itself. No row sends no query.
 */
export async function readCitations<R extends CitesRow>(
  svc: Pick<CellarSparqlService, 'query'>,
  source: CitationSource,
  rows: readonly R[],
  ctx: Context,
): Promise<Map<R, WorkCitation[]>> {
  const bindings = await queryRequestChunks(
    svc,
    rows.filter((row) => isSafeSparqlIri(row.relatedWorkUri)),
    (chunk) => citationsQuery(source, chunk),
    ctx,
  );

  const annotationsByEdge = new Map<string, Map<string, Fragments>>();
  for (const binding of bindings) {
    const value = (field: string) => CellarSparqlService.bindingValue(binding, field)?.trim();
    const edge = edgeKey(value('direction') ?? '', value('relatedWork') ?? '');
    const annotations = annotationsByEdge.get(edge) ?? new Map<string, Fragments>();
    annotationsByEdge.set(edge, annotations);
    const node = value('citation') ?? '';
    const fragments = annotations.get(node) ?? { cited: new Set(), citing: new Set() };
    annotations.set(node, fragments);
    const fragment = value('nationalFragment');
    const cited = fragment ? nationalFragment(fragment) : value('cited');
    const citing = value('citing');
    if (cited) fragments.cited.add(cited);
    if (citing) fragments.citing.add(citing);
  }

  return new Map(
    rows.flatMap((row): [R, WorkCitation[]][] => {
      const annotations = annotationsByEdge.get(edgeKey(row.direction, row.relatedWorkUri));
      const distinct = new Map<string, WorkCitation>();
      if (row.direction === 'outgoing' && row.relatedCelexNumber) {
        for (const cited of source.outgoing?.get(row.relatedCelexNumber) ?? [])
          distinct.set(JSON.stringify([cited, undefined]), { cited });
      }
      for (const fragments of annotations?.values() ?? []) {
        for (const citation of citationsOf(fragments)) {
          if (!citation.cited && !citation.citing) continue;
          distinct.set(JSON.stringify([citation.cited, citation.citing]), citation);
        }
      }
      return distinct.size > 0 ? [[row, [...distinct.values()].sort(compareCitations)]] : [];
    }),
  );
}
