/**
 * @fileoverview CellarSparqlService — HTTP client for the EU Publications Office CELLAR
 * Virtuoso SPARQL endpoint. Handles POST queries, LIMIT enforcement, the endpoint's
 * request-size limit, and classification of Virtuoso error bodies on any HTTP status.
 * @module services/cellar-sparql/cellar-sparql-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { McpError, serviceUnavailable, validationError } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { defaultIsTransient, withRetry } from '@cyanheads/mcp-ts-core/utils';
import type { ServerConfig } from '@/config/server-config.js';
import {
  CELLAR_REQUEST_LIMIT_BYTES,
  utf8ByteLength,
  withSparqlPrefixes,
} from './sparql-request-body.js';
import type { SparqlBinding, SparqlResultsJson } from './types.js';

/**
 * A Virtuoso error body (`Virtuoso <SQLSTATE> Error <code>: …`), capturing a numeric
 * or alphanumeric SQLSTATE (e.g. `37000`, `22023`, `VECSL`, `S1T00`). CELLAR sends
 * one on HTTP 200, 400, and 500.
 */
const VIRTUOSO_ERROR_RE = /Virtuoso\s+([A-Z0-9]+)\s+Error/i;
/** Virtuoso SPARQL compiler code shared by estimated-cost refusals (`42000`) and semantic errors (`37000`). */
const VIRTUOSO_SP031_RE = /\bSP031\b/i;
/** Virtuoso estimated-cost refusal phrase paired with `SP031`. */
const VIRTUOSO_ESTIMATED_TIME_RE = /estimated query execution time/i;
/** Virtuoso execution-timeout phrase. */
const VIRTUOSO_EXEC_TIMEOUT_RE = /query execution timed out/i;

/**
 * SQLSTATEs that fail the same way on every attempt: `37000` (syntax and compile
 * errors, e.g. SQ156), class `22` (data exceptions, e.g. SR353's sort window), and
 * vectored-compiler internal errors (`VECSL`, `VECUP`). Any other SQLSTATE on a 5xx,
 * such as a `40001` deadlock or transient alphanumeric timeout/connection SQLSTATEs
 * (`S1T00`, `HYT00`, `HYT01`, `08S01`, `HTCLI`, `HY000`), may clear on a retry.
 */
const DETERMINISTIC_SQLSTATE_RE = /^(?:37000|22\d{3}|VECSL|VECUP)$/i;

/** Virtuoso's sort-window error: a sorted query reading past row 10,000. */
const SORT_WINDOW_ERROR_RE = /\bSR353\b/;

/**
 * How long a lookup's first request may go without a complete response before it
 * counts as stalled and is aborted and sent again (#193). Keyed lookups answer in a
 * few seconds at most (the slowest of 154 measured took 2.65 s), so 20 s of silence
 * is a request CELLAR accepted and is not answering, not a slow query. Fixed rather
 * than scaled to the budget, so a budget of 20 s or less keeps one attempt.
 */
const STALL_RESEND_MS = 20_000;

/**
 * A lookup's first request, aborted after {@link STALL_RESEND_MS} with no complete
 * response. The retry ladder sends it again; it never reaches a caller, since a
 * budget that ends the ladder first is reported as the budget's `sparql_timeout`.
 */
class StalledRequest extends Error {
  override name = 'StalledRequest';
}

/** Optional per-query overrides for {@link CellarSparqlService.query}. */
export interface QueryOptions {
  /**
   * Abort a first request still silent after {@link STALL_RESEND_MS} and send it
   * again (default `true`). Disable for lookups whose first response legitimately
   * runs past 20 s, such as single-digit type-letter fragment head lookups (#215).
   */
  resendStalled?: boolean;
  /** Client-side timeout in milliseconds; falls back to `sparqlQueryTimeoutMs` when omitted. */
  timeoutMs?: number;
}

/** How an entry point runs its query through `CellarSparqlService.execute`. */
interface ExecuteOptions {
  /**
   * Append an outer `LIMIT` when the query has none of its own (the raw escape
   * hatch), so an untrusted query is bounded even when only a subselect carries a
   * `LIMIT`. Internal, trusted, self-bounded queries leave a LIMIT-less query untouched.
   */
  boundOuterResult: boolean;
  /** Maximum top-level LIMIT accepted; trusted pagination raises it by one for a private sentinel row. */
  limitCeiling: number;
  /** Abort a first request still silent after {@link STALL_RESEND_MS} and send it again. */
  resendStalled: boolean;
}

/**
 * A query CELLAR rejected: it fails the same way on every attempt. A sort-window
 * error carries its own recovery hint, since the fix is the query's paging, not
 * its syntax; every other one leaves the hint to the calling tool's contract.
 */
function sparqlError(text: string) {
  return validationError(`CELLAR SPARQL error: ${text.slice(0, 300)}`, {
    reason: 'sparql_error',
    retryable: false,
    ...(SORT_WINDOW_ERROR_RE.test(text)
      ? {
          recovery: {
            hint: 'CELLAR sorts at most 10,000 rows: lower OFFSET so OFFSET + LIMIT stays within 10,000, or narrow the query with a FILTER so fewer rows match.',
          },
        }
      : {}),
  });
}

/**
 * The typed failure a Virtuoso error body stands for, or `undefined` when the
 * body is not one. `deterministic` marks a failure a retry would repeat: an
 * estimated-cost refusal (SP031), or a SQLSTATE matching {@link DETERMINISTIC_SQLSTATE_RE}.
 *
 * Apart from the sort-window hint, the throws carry no recovery hint: each
 * calling tool declares `sparql_error` and `sparql_timeout` with recovery text
 * for its own inputs, which the framework fills in from that contract.
 */
function virtuosoFailure(text: string) {
  const sqlState = VIRTUOSO_ERROR_RE.exec(text)?.[1];
  if (sqlState === undefined) return;
  const isTimeout =
    VIRTUOSO_EXEC_TIMEOUT_RE.test(text) ||
    (VIRTUOSO_SP031_RE.test(text) &&
      (sqlState === '42000' || VIRTUOSO_ESTIMATED_TIME_RE.test(text)));
  if (isTimeout) {
    // Virtuoso's estimated-cost limit is deterministic for the query as
    // written — a retry re-runs the same estimate and fails the same way. A
    // query that ran out of time is the other `sparql_timeout`, and retryable.
    return {
      deterministic: true,
      error: serviceUnavailable('CELLAR SPARQL query timed out on Virtuoso', {
        reason: 'sparql_timeout',
        retryable: false,
      }),
    };
  }
  return { deterministic: DETERMINISTIC_SQLSTATE_RE.test(sqlState), error: sparqlError(text) };
}

/** A SPARQL-results JSON body, or `undefined` for any other body. */
function parseResults(text: string): SparqlResultsJson | undefined {
  try {
    const parsed = JSON.parse(text) as Partial<SparqlResultsJson> | null;
    return parsed?.results ? (parsed as SparqlResultsJson) : undefined;
  } catch {
    return;
  }
}

/**
 * Locate the outermost (brace-depth 0) `LIMIT` clause — the solution modifier
 * that bounds the top-level query's result, as opposed to a `LIMIT` inside a
 * `{ SELECT … }` subselect. Scans past `#` comments, string literals (both quote
 * styles, short and long forms), and `<iri>` refs so their contents are never
 * mistaken for structure, tracking `{ }` nesting to tell an outer `LIMIT` from an
 * inner one — a distinction a plain regex cannot make (#63). Returns the match's
 * position, span, and value, or `null` when the outer query has no `LIMIT`.
 */
function findOuterLimit(query: string): { index: number; length: number; value: number } | null {
  let depth = 0;
  let found: { index: number; length: number; value: number } | null = null;
  const n = query.length;
  let i = 0;
  while (i < n) {
    const ch = query[i];
    if (ch === '#') {
      const newline = query.indexOf('\n', i);
      i = newline === -1 ? n : newline + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const close = query[i + 1] === ch && query[i + 2] === ch ? ch.repeat(3) : ch;
      i += close.length;
      while (i < n) {
        if (query[i] === '\\') {
          i += 2;
          continue;
        }
        if (query.startsWith(close, i)) {
          i += close.length;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '<') {
      // An IRIREF can hold '#' (never a brace), so skip it whole rather than read
      // its '#' as a comment start. A bare '<' (less-than operator) has no closing
      // '>' before whitespace, so the pattern simply does not match and it falls
      // through as an ordinary character.
      const iri = /^<[^\s<>"{}|\\^`]*>/.exec(query.slice(i));
      if (iri) {
        i += iri[0].length;
        continue;
      }
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
    } else if (depth === 0 && (ch === 'L' || ch === 'l')) {
      const atBoundary = i === 0 || /[^A-Za-z0-9_]/.test(query[i - 1] ?? '');
      const limit = atBoundary ? /^LIMIT\s+(\d+)/i.exec(query.slice(i)) : null;
      if (limit) found = { index: i, length: limit[0].length, value: parseInt(limit[1] ?? '', 10) };
    }
    i += 1;
  }
  return found;
}

/**
 * Bound a SPARQL query's result to `max` by acting on its OUTERMOST `LIMIT`:
 * rewrite a top-level `LIMIT` above `max` down to `max`, or — when
 * `appendWhenAbsent` is set — append `LIMIT max` to a query that has no top-level
 * `LIMIT` at all. A `LIMIT` inside a subselect is never touched, so the caller's
 * own inner paging survives and the ceiling still bounds the rows they actually
 * receive regardless of subselect structure (#63).
 *
 * `appendWhenAbsent` splits the two callers. The raw SPARQL escape hatch
 * (`queryWithVars`) sets it: the caller's query is untrusted, so an outer bound
 * must be imposed even when only a subselect carries a `LIMIT`, else the outer
 * join runs uncapped. Internal queries (`query`) leave it unset — each is built
 * self-bounded (a single top-level `LIMIT`, or a UNION whose per-arm subselect
 * `LIMIT`s are pre-clamped to the ceiling and deliberately sum past it in the
 * symmetric relation traversal), so appending an outer `LIMIT` here would truncate
 * a legitimate two-arm result.
 *
 * `enforced` reports whether the ceiling changed the query — true when a top-level
 * `LIMIT` was appended or rewritten down, false when the caller's own top-level
 * `LIMIT` was already at or under `max` (or absent, on the internal path) and so
 * remains the binding constraint. Callers need this to read a result whose row
 * count equals `max`: without it, a caller `LIMIT 100` that genuinely matched 100
 * rows is indistinguishable from a `LIMIT 500` clamped to 100 with more waiting
 * upstream (#52).
 */
function enforceLimitInQuery(
  query: string,
  max: number,
  appendWhenAbsent: boolean,
): { query: string; enforced: boolean } {
  const outer = findOuterLimit(query);
  if (!outer) {
    if (!appendWhenAbsent) return { query, enforced: false };
    return { query: `${query.trimEnd()}\nLIMIT ${max}`, enforced: true };
  }
  if (outer.value > max) {
    const rewritten = `${query.slice(0, outer.index)}LIMIT ${max}${query.slice(outer.index + outer.length)}`;
    return { query: rewritten, enforced: true };
  }
  return { query, enforced: false };
}

export class CellarSparqlService {
  private readonly endpoint: string;
  /**
   * Client-side timeout per query and budget per call, in ms (`SPARQL_QUERY_TIMEOUT_MS`).
   * Public so `eurlex_query_sparql` can tell whether a higher `timeout_hint` would give a
   * query that ran out of time longer.
   */
  readonly timeoutMs: number;
  /**
   * Enforced ceiling on generated LIMIT clauses (`MAX_SPARQL_RESULTS`). Public so
   * callers that split a query into multiple independently-capped sub-selects
   * (e.g. the per-direction relation traversal) can clamp each cap to it up front:
   * internal queries run through `query`, which passes their subselect LIMITs
   * through unchanged, so each arm must already respect the ceiling by construction.
   */
  readonly maxResults: number;
  /**
   * When each call's SPARQL budget runs out, in epoch ms, keyed by the call's
   * context and set by its first query. A call that chains queries (an OJ
   * reference's issue or act lookup then its CELEX lookup, a relations page then
   * its provisions)
   * shares one `sparqlQueryTimeoutMs` across them, so the chain answers inside
   * the client's request timeout instead of spending the full window per query.
   */
  private readonly callDeadlines = new WeakMap<Context, number>();

  constructor(_config: AppConfig, _storage: StorageService, serverConfig: ServerConfig) {
    this.endpoint = serverConfig.cellarSparqlEndpoint;
    this.timeoutMs = serverConfig.sparqlQueryTimeoutMs;
    this.maxResults = serverConfig.maxSparqlResults;
  }

  /**
   * Execute a raw SPARQL SELECT query and return its binding rows. Prefixes are
   * prepended automatically if not already present. Intended for internal,
   * self-bounded queries: a top-level LIMIT above `maxResults` is capped, but a
   * query with no top-level LIMIT is passed through unchanged — callers supply
   * their own bound. The untrusted raw escape hatch uses `queryWithVars`, which
   * additionally imposes an outer LIMIT.
   *
   * These are keyed lookups, which answer in seconds, so a first request with no
   * complete response after 20 s is aborted and sent once more inside the call's
   * budget (#193) unless `options.resendStalled` is `false` (#215); the other entry
   * points send once.
   *
   * @param options - Optional per-query client-side timeout in milliseconds, or a
   *   {@link QueryOptions} object. `timeoutMs` falls back to `sparqlQueryTimeoutMs`
   *   when omitted; either way no query runs past the budget its call's queries share.
   */
  async query(
    rawQuery: string,
    ctx: Context,
    options?: number | QueryOptions,
  ): Promise<SparqlBinding[]> {
    const { timeoutMs, resendStalled = true } =
      typeof options === 'number' ? { timeoutMs: options } : (options ?? {});
    const { parsed } = await this.execute(rawQuery, ctx, timeoutMs, {
      boundOuterResult: false,
      limitCeiling: this.maxResults,
      resendStalled,
    });
    return parsed.results.bindings;
  }

  /**
   * Execute a trusted, self-bounded internal query that may fetch exactly one
   * private row beyond `maxResults`. Paged tools use that row only to prove a
   * continuation exists, then remove it before returning public output. The raw
   * SPARQL path remains capped at `maxResults` through `queryWithVars`.
   *
   * A page's cost scales with its match set, and search pages legitimately run
   * tens of seconds, so a page is sent once and never cut at the stall delay.
   */
  async queryWithContinuation(
    rawQuery: string,
    ctx: Context,
    timeoutMs?: number,
  ): Promise<SparqlBinding[]> {
    const { parsed } = await this.execute(rawQuery, ctx, timeoutMs, {
      boundOuterResult: false,
      limitCeiling: this.maxResults + 1,
      resendStalled: false,
    });
    return parsed.results.bindings;
  }

  /**
   * Execute a raw SPARQL SELECT query and return the projected SELECT variables
   * (`head.vars`) alongside the binding rows. Unlike deriving variable names
   * from a binding's keys, the projection is reported even when the result set
   * is empty — SPARQL 1.1 carries `head.vars` independent of binding count.
   *
   * This is the untrusted raw-escape-hatch path: it imposes an outer LIMIT so the
   * caller's result is bounded to `maxResults` regardless of subselect structure.
   * `limitEnforced` reports whether that ceiling rewrote the query, so a caller can
   * tell a genuinely complete result from one the server truncated. The query is
   * sent once, whatever its timeout: the caller's own query sets its cost.
   */
  async queryWithVars(
    rawQuery: string,
    ctx: Context,
    timeoutMs?: number,
  ): Promise<{ variables: string[]; bindings: SparqlBinding[]; limitEnforced: boolean }> {
    const { parsed, limitEnforced } = await this.execute(rawQuery, ctx, timeoutMs, {
      boundOuterResult: true,
      limitCeiling: this.maxResults,
      resendStalled: false,
    });
    return {
      variables: parsed.head?.vars ?? [],
      bindings: parsed.results.bindings,
      limitEnforced,
    };
  }

  /**
   * POST a SPARQL query to CELLAR and return the parsed SPARQL-results JSON
   * envelope (`head` + `results`) alongside whether the `maxResults` ceiling
   * rewrote the query. Shared by `query`, `queryWithContinuation`, and `queryWithVars`.
   *
   * @throws `ValidationError` with `reason: 'request_too_large'`, and nothing sent,
   *   when the request body is over {@link CELLAR_REQUEST_LIMIT_BYTES}.
   */
  private async execute(
    rawQuery: string,
    ctx: Context,
    timeoutMs: number | undefined,
    { boundOuterResult, limitCeiling, resendStalled }: ExecuteOptions,
  ): Promise<{ parsed: SparqlResultsJson; limitEnforced: boolean }> {
    const { query: cappedQuery, enforced: limitEnforced } = enforceLimitInQuery(
      withSparqlPrefixes(rawQuery),
      limitCeiling,
      boundOuterResult,
    );
    const requestBytes = utf8ByteLength(cappedQuery);
    /*
     * CELLAR refuses a longer body with HTTP 403 on every attempt (#206, #214), so it is
     * never sent. Checked before the time budget: a refusal that every call meets is
     * reported as itself, never as a spent budget a later call could clear. The recovery
     * is the calling tool's, naming the input that sized the query.
     */
    if (requestBytes > CELLAR_REQUEST_LIMIT_BYTES) {
      throw validationError(
        `CELLAR accepts a SPARQL request of at most ${CELLAR_REQUEST_LIMIT_BYTES.toLocaleString('en-US')} bytes; this one is ${requestBytes.toLocaleString('en-US')} bytes, so it was not sent.`,
        {
          reason: 'request_too_large',
          retryable: false,
          requestBytes,
          limitBytes: CELLAR_REQUEST_LIMIT_BYTES,
        },
      );
    }

    const effectiveTimeoutMs = timeoutMs ?? this.timeoutMs;
    // A per-query timeout above the configured one (eurlex_query_sparql's
    // timeout_hint on a deployment that lowered it) sizes the budget, never the reverse.
    const budgetMs = Math.max(this.timeoutMs, effectiveTimeoutMs);
    const deadline = this.callDeadlines.get(ctx) ?? Date.now() + budgetMs;
    this.callDeadlines.set(ctx, deadline);
    // Retryable on the wire: whether a query finishes in time turns on CELLAR's
    // response time, so a later call can. A Virtuoso cost refusal is not.
    const budgetSpent = (cause?: unknown) =>
      serviceUnavailable(
        'CELLAR SPARQL queries for this request ran past the time budget they share',
        { reason: 'sparql_timeout', retryable: true },
        cause === undefined ? undefined : { cause },
      );
    const callBudgetMs = deadline - Date.now();
    if (callBudgetMs <= 0) throw budgetSpent();

    let firstAttempt = true;
    const parsed = await withRetry(
      async ({ signal, remainingMs }) => {
        const attemptTimeoutMs = Math.min(effectiveTimeoutMs, remainingMs);
        /*
         * Only a lookup's first request is cut at the stall delay, and only when it
         * would otherwise wait longer, so a budget (or what is left of it) of 20 s or
         * less keeps one attempt. The re-send, and every attempt after it, has the
         * rest of the budget. Armed with setTimeout and cleared in `finally`, so no
         * timer outlives the request.
         */
        const stall =
          resendStalled && firstAttempt && attemptTimeoutMs > STALL_RESEND_MS
            ? new AbortController()
            : undefined;
        firstAttempt = false;
        const stallTimer = stall && setTimeout(() => stall.abort(), STALL_RESEND_MS);
        const sentAt = Date.now();
        let response: Response;
        let text: string;
        // The body read sits inside the try too: the fetch signal still bounds it, so
        // a timeout, stall, or cancellation mid-body is classified here like one before headers.
        try {
          response = await fetch(this.endpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/sparql-query',
              Accept: 'application/sparql-results+json',
            },
            body: cappedQuery,
            // The caller's cancellation (ctx.signal, carried by withRetry) aborts the
            // request in flight; without it a cancelled call ran to completion (#122).
            signal: AbortSignal.any([
              signal,
              AbortSignal.timeout(attemptTimeoutMs),
              ...(stall ? [stall.signal] : []),
            ]),
          });
          text = await response.text();
        } catch (error) {
          // A caller abort propagates as itself, never relabelled as a timeout.
          if (ctx.signal.aborted) throw error;
          // `signal` also carries the call's deadline clock.
          if (signal.aborted) throw budgetSpent(error);
          if (stall?.signal.aborted) {
            const stalledMs = Date.now() - sentAt;
            ctx.log.warning(
              'CELLAR SPARQL request stalled with no complete response; aborted to send it again',
              { stalledMs },
            );
            throw new StalledRequest(`No complete CELLAR SPARQL response in ${stalledMs} ms`, {
              cause: error,
            });
          }
          // The client-side bound must bound the whole call, not one attempt of
          // four (#78): `isTransient` below never re-runs a query that ran out of
          // time, since a re-run spends the same budget again and hammers a shared
          // endpoint. The caller may still call again later.
          if (error instanceof DOMException && error.name === 'TimeoutError') {
            if (attemptTimeoutMs < effectiveTimeoutMs) throw budgetSpent(error);
            throw serviceUnavailable(
              `CELLAR SPARQL request exceeded the ${effectiveTimeoutMs} ms client timeout`,
              { reason: 'sparql_timeout', retryable: true },
            );
          }
          throw error;
        } finally {
          clearTimeout(stallTimer);
        }

        if (!response.ok) {
          // HTTP 400 = client error (malformed query) — not retryable
          if (response.status === 400) throw sparqlError(text);
          // CELLAR answers compile and sort-window errors with HTTP 500. Those fail the
          // same way on every attempt; a gateway page, an empty body, or a Virtuoso
          // state that can clear stays a retryable outage (a 403 is sent once; see isTransient;
          // a 501 Not Implemented is permanent and carries retryable: false).
          const failure = virtuosoFailure(text);
          if (failure?.deterministic) throw failure.error;
          throw serviceUnavailable(`CELLAR SPARQL HTTP ${response.status}`, {
            status: response.status,
            ...(response.status === 501 ? { retryable: false } : {}),
          });
        }

        // A results body is the answer, even when a literal in it quotes Virtuoso
        // error text. Virtuoso also answers some errors with HTTP 200, as plain text
        // rather than results, so only a body that is not results is read for one.
        const parsed = parseResults(text);
        if (parsed) return parsed;
        const failure = virtuosoFailure(text);
        if (failure) throw failure.error;
        if (/^\s*<(!DOCTYPE\s+html|html[\s>])/i.test(text)) {
          throw serviceUnavailable(
            'CELLAR returned HTML instead of SPARQL results — possibly rate-limited.',
          );
        }
        throw serviceUnavailable('Failed to parse CELLAR SPARQL response as JSON');
      },
      {
        operation: 'CellarSparqlService.query',
        baseDelayMs: 1500,
        signal: ctx.signal,
        deadlineMs: callBudgetMs,
        /*
         * One attempt per query for every `sparql_timeout`: a retryable one is the
         * caller's to retry, never this ladder's (#78). One for an HTTP 403 too: it is
         * CELLAR's load balancer refusing the request, and no refusal seen there has
         * cleared on a re-send seconds later (#206). It stays an outage with no reason,
         * since its page names no cause. A stalled first request is sent again (#193);
         * other outages keep the default.
         */
        isTransient: (error) =>
          error instanceof StalledRequest ||
          (!(
            error instanceof McpError &&
            (error.data?.reason === 'sparql_timeout' || error.data?.status === 403)
          ) &&
            defaultIsTransient(error)),
      },
    ).catch((error: unknown) => {
      /*
       * The budget ended the retry ladder: a backoff would have outlasted it, or
       * its clock fired mid-attempt or mid-backoff. The last attempt's typed failure
       * (an outage status, or the budget timeout thrown above) says more than the
       * ladder's own `retry_deadline_exceeded`, which no tool contract declares. A
       * stalled request is no typed failure, so a backoff after one that the budget
       * cuts short is the budget's `sparql_timeout`.
       */
      if (error instanceof McpError && error.data?.reason === 'retry_deadline_exceeded') {
        throw error.cause instanceof McpError ? error.cause : budgetSpent(error);
      }
      throw error;
    });

    return { parsed, limitEnforced };
  }

  /** Extract a string value from a binding field, returning undefined if absent. */
  static bindingValue(binding: SparqlBinding | undefined, field: string): string | undefined {
    return binding?.[field]?.value;
  }

  /**
   * Interpret a SPARQL `xsd:boolean` lexical value. Virtuoso serializes
   * `xsd:boolean` as the lexicals `"1"` / `"0"` (not `"true"` / `"false"`) in
   * SPARQL-JSON, so accept both forms. Returns `undefined` for an absent or
   * unrecognized value rather than coercing it to a false negative.
   */
  static parseBoolean(lexical: string | undefined): boolean | undefined {
    if (lexical === 'true' || lexical === '1') return true;
    if (lexical === 'false' || lexical === '0') return false;
    return;
  }
}

// --- Init/accessor pattern ---

let _service: CellarSparqlService | undefined;

export function initCellarSparqlService(
  config: AppConfig,
  storage: StorageService,
  serverConfig: ServerConfig,
): void {
  _service = new CellarSparqlService(config, storage, serverConfig);
}

export function getCellarSparqlService(): CellarSparqlService {
  if (!_service) {
    throw new Error(
      'CellarSparqlService not initialized — call initCellarSparqlService() in setup()',
    );
  }
  return _service;
}
