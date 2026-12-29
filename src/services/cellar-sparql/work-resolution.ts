/**
 * @fileoverview CELEX → CELLAR work resolution. CELLAR holds some CELEX numbers under
 * several works: `cdm:do_not_index` copies on case law and preparatory acts, and on a
 * few General Court CELEX a second work aliased `…_EXT`. Exactly one of them is
 * `owl:sameAs <http://publications.europa.eu/resource/celex/{CELEX}>`, the IRI the
 * EUR-Lex content resolver serves the body from. Every CELEX-keyed site resolves
 * through the rule here: that work, else the lowest work URI.
 * @module services/cellar-sparql/work-resolution
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import {
  type EurLexContentService,
  getEurLexContentService,
} from '@/services/eurlex-content/eurlex-content-service.js';
import {
  BEST_EFFORT_READ_TIMEOUT_MS,
  isDegradableCellarError,
  SOURCE_CELEX_MAX_LENGTH,
} from './cellar-read.js';
import { CellarSparqlService } from './cellar-sparql-service.js';
import {
  CELEX_ALIAS_NAMESPACE,
  celexAliasUri,
  celexLiteral,
  isSafeSparqlIri,
} from './eli-resolution.js';
import type { SparqlBinding } from './types.js';

/**
 * An `OPTIONAL` that binds `?canonicalAlias` on the row of the work `owl:sameAs` the
 * alias IRI of `celexTerm` — a typed CELEX literal, or a variable the pattern has
 * already bound. The subject is the bound `?work` or an already validated IRI term.
 *
 * The IRI is built in SPARQL with `ENCODE_FOR_URI`, which escapes `(` and `)` as
 * CELLAR stores them (`62015TO0235%2801%29`); `encodeURIComponent` leaves them
 * literal. The filtered `OPTIONAL` shape is the one CELLAR evaluates correctly and
 * fast in an ungrouped query: a `VALUES` + `BIND(EXISTS …)` form returns the same
 * rows in ~20 s. Inside a grouped query the same `OPTIONAL` is unreliable: it bound
 * under a grouped `COUNT` and stayed unbound in the search and case-law page
 * queries, so those read the canonical work in a follow-up
 * ({@link resolveCelexWorkRows}) and test for it with {@link aliasRivalPattern}.
 */
export function canonicalAliasPattern(celexTerm: string, subject = '?work'): string {
  return `OPTIONAL {
    ${subject} <http://www.w3.org/2002/07/owl#sameAs> ?canonicalAlias .
    FILTER(?canonicalAlias = IRI(CONCAT("${CELEX_ALIAS_NAMESPACE}", ENCODE_FOR_URI(STR(${celexTerm})))))
  }`;
}

/**
 * Patterns that match when a work other than `workVar` holds the CELEX `celexVar`
 * binds and carries that CELEX's alias: `workVar` is then a copy, and the match,
 * bound as `?aliasRival`, is the work the CELEX resolves to. For the body of a
 * `FILTER NOT EXISTS`, which drops a copy and keeps the alias work itself and any
 * work whose CELEX has no alias work; a further pattern on `?aliasRival` in the same
 * body narrows which copies are dropped. `celexVar` must be bound where the filter
 * is evaluated.
 *
 * The `owl:sameAs` triple is required here, not the `OPTIONAL` of
 * {@link canonicalAliasPattern}, so it evaluates the same in a grouped query, a
 * page-first subquery, and a flat one.
 */
export function aliasRivalPattern(workVar: string, celexVar: string): string {
  return `?aliasRival cdm:resource_legal_id_celex ${celexVar} .
    ?aliasRival <http://www.w3.org/2002/07/owl#sameAs> ?rivalAlias .
    FILTER(?aliasRival != ${workVar} && ?rivalAlias = IRI(CONCAT("${CELEX_ALIAS_NAMESPACE}", ENCODE_FOR_URI(STR(${celexVar})))))`;
}

/** True when a row belongs to the work carrying its CELEX alias. */
export function isCanonicalRow(binding: SparqlBinding): boolean {
  return CellarSparqlService.bindingValue(binding, 'canonicalAlias') !== undefined;
}

/**
 * The work a set of rows for one CELEX resolves to: the work carrying the CELEX
 * alias, else the lowest work URI. Independent of row order, which CELLAR does not
 * guarantee. Rows project `?work`, and `?canonicalAlias` from
 * {@link canonicalAliasPattern}.
 */
export function pickResolvedWork(bindings: readonly SparqlBinding[]): string | undefined {
  let best: { canonical: boolean; work: string } | undefined;
  for (const b of bindings) {
    const work = CellarSparqlService.bindingValue(b, 'work');
    if (!work) continue;
    const canonical = isCanonicalRow(b);
    if (
      !best ||
      (canonical && !best.canonical) ||
      (canonical === best.canonical && work < best.work)
    ) {
      best = { canonical, work };
    }
  }
  return best?.work;
}

/**
 * Every row of the work {@link pickResolvedWork} selects, in their order: one per
 * combination of its column values (each type, each title), so a reader sees the
 * whole work rather than whichever row came first. Empty for no rows.
 */
export function resolvedWorkRows(bindings: readonly SparqlBinding[]): SparqlBinding[] {
  const work = pickResolvedWork(bindings);
  return bindings.filter((b) => CellarSparqlService.bindingValue(b, 'work') === work);
}

/** The values a column takes across rows, sorted by code unit. */
export function columnValues(rows: readonly SparqlBinding[], column: string): string[] {
  return rows.flatMap((b) => CellarSparqlService.bindingValue(b, column) ?? []).sort();
}

/**
 * Columns a resolution query reads on every work beside its URI: the variables to
 * project and the patterns that bind them on `?work`. Each pattern is an `OPTIONAL`,
 * so a work lacking one still returns, and the query stays ungrouped, the one shape
 * in which {@link canonicalAliasPattern} binds.
 */
export interface PerWorkColumns {
  patterns: readonly string[];
  /** Projected variables, e.g. `?type`. */
  variables: readonly string[];
}

/** Read a copy marker without suppressing works with no flag (#304). */
export const COPY_COLUMNS = {
  variables: ['?doNotIndex'],
  patterns: ['OPTIONAL { ?work cdm:do_not_index ?doNotIndex . }'],
} satisfies PerWorkColumns;

/** Check only the selected work's rows. An exact alias takes precedence over a flag. */
export function selectedCopy(rows: readonly SparqlBinding[]): boolean {
  return (
    !rows.some(isCanonicalRow) &&
    rows.some((row) => {
      const flag = CellarSparqlService.bindingValue(row, 'doNotIndex');
      return flag !== undefined && CellarSparqlService.parseBoolean(flag) === true;
    })
  );
}

/** Lists disclose the affected CELEXes without one resolver call per result. */
export function copyRowsNotice(
  resolved: ReadonlyMap<string, ResolvedCelexWork>,
): string | undefined {
  const copies = [...resolved].flatMap(([celex, result]) =>
    selectedCopy(result.workRows) ? [celex] : [],
  );
  return copies.length
    ? `CELLAR returned a copy for ${copies.join(', ')}. Missing fields do not establish their absence. Check each CELEX with eurlex_get_document.`
    : undefined;
}

/** A CELEX's resolved work, with the rows the resolution query returned for it. */
export interface ResolvedCelexWork {
  /** Rows of every work holding the CELEX, the resolved one included. */
  celexRows: SparqlBinding[];
  work: string;
  /** Rows of the resolved work alone: one per combination of its column values. */
  workRows: SparqlBinding[];
}

/**
 * Resolve each CELEX to its work in one round trip: a `VALUES` join on the typed CELEX
 * literals, one row per work — with `perWork`, one per work and combination of its
 * column values. A single consolidated (sector `0`) CELEX uses a direct literal/IRI
 * `UNION` gated on `cdm:act_consolidated_date` so partial SPARQL replicas (#295)
 * resolve in one query; a mixed or multi-CELEX batch keeps the single-variable
 * `VALUES ?celexNumber` query (avoiding multi-variable `VALUES (?c ?a)` + `UNION`,
 * which degrades on Virtuoso) and follows up missed consolidated members with one
 * single-variable `VALUES ?canonicalAlias` query. Non-consolidated CELEXes never touch
 * the consolidated alias arm, keeping copy/summary aliases rejected.
 *
 * A CELEX no work holds is absent from the map; an empty list sends no query. The
 * query has no `LIMIT` because the key list bounds it — no CELEX has been seen with
 * more than four works.
 */
export async function resolveCelexWorkRows(
  svc: Pick<CellarSparqlService, 'query'>,
  celexNumbers: readonly string[],
  ctx: Context,
  perWork?: PerWorkColumns,
): Promise<Map<string, ResolvedCelexWork>> {
  const distinct = [...new Set(celexNumbers)];
  if (distinct.length === 0) return new Map();

  const variables = perWork?.variables.map((v) => ` ${v}`).join('') ?? '';
  const patterns = perWork?.patterns.map((p) => `\n  ${p}`).join('') ?? '';
  const consolidated = distinct.filter((c) => c.startsWith('0'));

  const resolved = new Map<string, ResolvedCelexWork>();
  const addRowsByCelex = (rows: SparqlBinding[]) => {
    const byCelex = Map.groupBy(rows, (b) => CellarSparqlService.bindingValue(b, 'celexNumber'));
    for (const [celex, celexRows] of byCelex) {
      if (!celex) continue;
      const work = pickResolvedWork(celexRows);
      if (!work) continue;
      resolved.set(celex, {
        work,
        workRows: celexRows.filter((b) => CellarSparqlService.bindingValue(b, 'work') === work),
        celexRows,
      });
    }
  };

  if (distinct.length === 1 && consolidated.length === 1) {
    const celex = consolidated[0] as string;
    const aliasUri = celexAliasUri(celex);
    if (isSafeSparqlIri(aliasUri)) {
      const literal = celexLiteral(celex);
      const unionArms = `{
      ?work cdm:resource_legal_id_celex ${literal} .
      ${canonicalAliasPattern(literal)}
    }
    UNION
    {
      ?work <http://www.w3.org/2002/07/owl#sameAs> <${aliasUri}> ;
        cdm:act_consolidated_date ?_consDateCheck .
      BIND(<${aliasUri}> AS ?canonicalAlias)
    }`;
      const query = perWork
        ? `
SELECT DISTINCT ?celexNumber ?work ?canonicalAlias${variables} WHERE {
  {
    SELECT DISTINCT ?work ?canonicalAlias WHERE {
      ${unionArms}
    }
  }
  BIND(${literal} AS ?celexNumber)${patterns}
}`
        : `
SELECT DISTINCT ?celexNumber ?work ?canonicalAlias WHERE {
  ${unionArms}
  BIND(${literal} AS ?celexNumber)
}`;
      addRowsByCelex(await svc.query(query, ctx));
      return resolved;
    }
  }

  const query = `
SELECT ?celexNumber ?work ?canonicalAlias${variables} WHERE {
  VALUES ?celexNumber { ${distinct.map(celexLiteral).join(' ')} }
  ?work cdm:resource_legal_id_celex ?celexNumber .
  ${canonicalAliasPattern('?celexNumber')}${patterns}
}`;

  addRowsByCelex(await svc.query(query, ctx));

  // Partial consolidated replicas missed by the typed-CELEX batch: recover via one
  // single-variable VALUES ?canonicalAlias query (no UNION, indexed on owl:sameAs).
  const missedConsolidated = consolidated
    .filter((c) => !resolved.has(c))
    .map((c) => [c, celexAliasUri(c)] as const)
    .filter(([, aliasUri]) => isSafeSparqlIri(aliasUri));
  if (missedConsolidated.length > 0) {
    const byAlias = new Map(missedConsolidated.map(([c, aliasUri]) => [aliasUri, c]));
    const aliasQuery = `
SELECT ?canonicalAlias ?work${variables} WHERE {
  VALUES ?canonicalAlias { ${missedConsolidated.map(([, uri]) => `<${uri}>`).join(' ')} }
  ?work <http://www.w3.org/2002/07/owl#sameAs> ?canonicalAlias ;
    cdm:act_consolidated_date ?_consDateCheck .${patterns}
}`;
    const aliasRows = (await svc.query(aliasQuery, ctx)).flatMap((row) => {
      const alias = CellarSparqlService.bindingValue(row, 'canonicalAlias');
      const celex = alias ? byAlias.get(alias) : undefined;
      return celex ? [{ ...row, celexNumber: { type: 'literal', value: celex } }] : [];
    });
    addRowsByCelex(aliasRows);
  }

  return resolved;
}

/** Resolve each CELEX to its work URI: {@link resolveCelexWorkRows} with no columns. */
export async function resolveCelexWorks(
  svc: Pick<CellarSparqlService, 'query'>,
  celexNumbers: readonly string[],
  ctx: Context,
): Promise<Map<string, string>> {
  const resolved = await resolveCelexWorkRows(svc, celexNumbers, ctx);
  return new Map([...resolved].map(([celex, { work }]) => [celex, work]));
}

/**
 * Notice emitted when an act is served from a CELLAR SPARQL replica that has not yet
 * finished loading its metadata (#296).
 */
export const PARTIAL_METADATA_NOTICE =
  "CELLAR has not finished loading this act's metadata across its SPARQL replicas, so missing fields or relations do not establish their absence; retry later for complete metadata.";

/** The notice on a copy whose main record CELLAR did not settle: a later call can still find one. */
const COPY_UNCONFIRMED_NOTICE =
  'CELLAR returned a copy and could not confirm a replacement. Metadata and relations may be incomplete. Retry later.';

/**
 * The notice on a copy CELLAR answered for and named no main record of. Several hundred
 * CELEX numbers, most of them preparatory acts of 1976–1989, are held this way for good.
 */
function copyOnlyNotice(celex: string): string {
  return `CELLAR holds ${celex} only as a copy marked not for indexing, and no main record was found. Its details may be incomplete.`;
}

/** What the check of a selected copy found: the CELEX's main work, or the copy to keep with its notice. */
export type CopyCheck =
  | { kind: 'full' | 'partial'; workUri: string; rows: SparqlBinding[] }
  | { kind: 'copy'; notice: string };

/**
 * Look for the main work of `celex`, whose selected work is a copy (#304): CELLAR's
 * identifiers notice, then {@link verifyNoticeWork} on the work it names, both inside
 * {@link BEST_EFFORT_READ_TIMEOUT_MS} together. The caller already holds the copy, so no
 * failure of the check ends the call: an answer that names no other record keeps the copy
 * with {@link copyOnlyNotice}, and a check CELLAR did not answer, or answered with a work
 * it has only begun to load, keeps it with {@link COPY_UNCONFIRMED_NOTICE}. The caller's
 * own cancellation propagates.
 */
export async function checkCopy(
  svc: Pick<CellarSparqlService, 'query'>,
  celex: string,
  ctx: Context,
  perWork?: PerWorkColumns,
): Promise<CopyCheck> {
  const unconfirmed: CopyCheck = { kind: 'copy', notice: COPY_UNCONFIRMED_NOTICE };
  const deadline = Date.now() + BEST_EFFORT_READ_TIMEOUT_MS;
  const found = await getEurLexContentService().fetchIdentifiersNotice(celex, ctx);
  if (found.kind === 'not_found') return { kind: 'copy', notice: copyOnlyNotice(celex) };
  const timeoutMs = deadline - Date.now();
  if (found.kind === 'unchecked' || timeoutMs <= 0) return unconfirmed;
  let verified: NoticeWorkVerification;
  try {
    verified = await verifyNoticeWork(
      { query: (query, queryCtx) => svc.query(query, queryCtx, { timeoutMs }) },
      found.notice.workUri,
      celex,
      ctx,
      perWork,
    );
  } catch (error) {
    if (!isDegradableCellarError(error, ctx.signal)) throw error;
    ctx.log.warning('Copy check failed; continuing with the copy', { celex, error: error.message });
    return unconfirmed;
  }
  if (verified.kind !== 'miss') return verified;
  return verified.otherCelex ? { kind: 'copy', notice: copyOnlyNotice(celex) } : unconfirmed;
}

/** Verify just the requested CELEX, leaving any treaty-version companions in the batch. */
export async function resolveRequestedCelex(
  svc: Pick<CellarSparqlService, 'query'>,
  celexNumbers: readonly [string, ...string[]],
  ctx: Context,
): Promise<{ works: Map<string, string>; notice?: string }> {
  const [celex] = celexNumbers;
  // Keep the original request size for overlong identifiers and consolidated reads.
  if (celex.length > SOURCE_CELEX_MAX_LENGTH || celex.startsWith('0')) {
    return { works: await resolveCelexWorks(svc, celexNumbers, ctx) };
  }
  const resolved = await resolveCelexWorkRows(svc, celexNumbers, ctx, COPY_COLUMNS);
  const works = new Map([...resolved].map(([id, { work }]) => [id, work]));
  const selected = resolved.get(celex);
  if (!selected || !selectedCopy(selected.workRows)) return { works };
  const checked = await checkCopy(svc, celex, ctx);
  if (checked.kind === 'copy') return { works, notice: checked.notice };
  works.set(celex, checked.workUri);
  return checked.kind === 'partial' ? { works, notice: PARTIAL_METADATA_NOTICE } : { works };
}

/**
 * Combine an optional content-resolver unchecked disclosure with an optional
 * `findHeldCelex` unchecked disclosure without duplicating boilerplate (#296).
 */
export function combineUncheckedDisclosures(
  resolverUnchecked: string | undefined,
  heldUnchecked: string | undefined,
): string | undefined {
  if (resolverUnchecked && heldUnchecked) {
    return "CELLAR's content resolver did not answer whether it holds this act, and CELLAR did not answer whether it holds a CELEX one numbering convention away; call again to check.";
  }
  return resolverUnchecked ?? heldUnchecked;
}

/** Three-way Step 2 verification outcome for a work URI returned by CELLAR's identifiers notice (#296). */
export type NoticeWorkVerification =
  | { kind: 'full'; workUri: string; rows: SparqlBinding[] }
  | { kind: 'partial'; workUri: string; rows: SparqlBinding[] }
  /** `otherCelex` when the work carries another CELEX, rather than none so far. */
  | { kind: 'miss'; otherCelex?: true };

/**
 * Step 2 SPARQL verification for a `<workUri>` discovered via CELLAR's identifiers
 * notice (#296). Queries `<workUri>` once for `cdm:resource_legal_id_celex` and
 * whether any `owl:sameAs` alias exists (plus optional `perWork` metadata columns for
 * `eurlex_lookup_celex` in the same round trip):
 *
 * - Carries `celexNumber` in `cdm:resource_legal_id_celex` → `full` (serve normally).
 * - Lacks `celexNumber` and carries any `owl:sameAs` or another `cdm:resource_legal_id_celex`
 *   → `miss` (keeps copy/summary aliases like `62025CC0391_1`, `62012CJ0131_SUM` rejected).
 * - Carries neither `cdm:resource_legal_id_celex` nor `owl:sameAs` → `partial` (serve
 *   with {@link PARTIAL_METADATA_NOTICE}).
 *
 * SPARQL failures (timeout, unavailable, abort) propagate rather than serving an
 * unverified work. On a CELEX miss they end the call, which holds nothing else to serve;
 * {@link checkCopy} catches all but the caller's cancellation and keeps the copy it holds.
 */
export async function verifyNoticeWork(
  svc: Pick<CellarSparqlService, 'query'>,
  workUri: string,
  celexNumber: string,
  ctx: Context,
  perWork?: PerWorkColumns,
): Promise<NoticeWorkVerification> {
  if (!isSafeSparqlIri(workUri)) return { kind: 'miss' };
  const variables = perWork?.variables.map((v) => ` ${v}`).join('') ?? '';
  const patterns = perWork?.patterns.map((p) => `\n  ${p}`).join('') ?? '';
  const query = `
SELECT ?work ?ownCelex ?hasAlias${variables} WHERE {
  VALUES ?work { <${workUri}> }
  OPTIONAL { ?work cdm:resource_legal_id_celex ?ownCelex . }
  BIND(IF(EXISTS { <${workUri}> <http://www.w3.org/2002/07/owl#sameAs> ?_alias . }, 1, 0) AS ?hasAlias)${patterns}
} LIMIT 100`;

  const rows = await svc.query(query, ctx);
  const target = celexNumber.toUpperCase();
  const ownCelexes = rows
    .map((row) => CellarSparqlService.bindingValue(row, 'ownCelex'))
    .filter((value): value is string => Boolean(value));
  if (ownCelexes.some((c) => c.toUpperCase() === target)) {
    return { kind: 'full', workUri, rows };
  }
  const hasAnyAlias = rows.some((row) => CellarSparqlService.bindingValue(row, 'hasAlias') === '1');
  if (ownCelexes.length > 0) return { kind: 'miss', otherCelex: true };
  if (hasAnyAlias) return { kind: 'miss' };
  return { kind: 'partial', workUri, rows };
}

/** Combined Step 1 (identifiers notice) + Step 2 (SPARQL verification) outcome for a CELEX miss (#296). */
export type CelexNoticeResolution =
  | { kind: 'full'; workUri: string; rows: SparqlBinding[] }
  | { kind: 'partial'; workUri: string; rows: SparqlBinding[] }
  | { kind: 'not_found' }
  | { kind: 'unchecked'; sentence: string };

/**
 * Fallback on a SPARQL CELEX miss (#296): fetch `/resource/celex/{CELEX}` with
 * `Accept: application/xml;notice=identifiers`, then run {@link verifyNoticeWork}.
 */
export async function resolveCelexViaNotice(
  sparqlSvc: Pick<CellarSparqlService, 'query'>,
  contentSvc: Pick<EurLexContentService, 'fetchIdentifiersNotice'>,
  celexNumber: string,
  ctx: Context,
  perWork?: PerWorkColumns,
): Promise<CelexNoticeResolution> {
  const noticeResult = await contentSvc.fetchIdentifiersNotice(celexNumber, ctx);
  if (noticeResult.kind !== 'found') return noticeResult;
  const verified = await verifyNoticeWork(
    sparqlSvc,
    noticeResult.notice.workUri,
    celexNumber,
    ctx,
    perWork,
  );
  return verified.kind === 'miss' ? { kind: 'not_found' } : verified;
}
