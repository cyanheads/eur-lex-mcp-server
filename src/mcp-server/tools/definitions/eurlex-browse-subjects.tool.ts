/**
 * @fileoverview eurlex_browse_subjects — Search the EuroVoc multilingual thesaurus.
 * @module mcp-server/tools/definitions/eurlex-browse-subjects
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { echoValue } from '@/mcp-server/tools/echo-value.js';
import {
  clampLimit,
  limitClampEnrichment,
  limitClampTrailer,
  ROW_LIMIT_CEILING,
} from '@/mcp-server/tools/limit-clamp.js';
import {
  escapeMarkdownHeading,
  renderNoticeBlockquote,
} from '@/mcp-server/tools/markdown-render.js';
import { nonBlankText } from '@/mcp-server/tools/non-blank-text.js';
import { EUROVOC_CONCEPT_NAMESPACE } from '@/services/cellar-sparql/cdm-labels.js';
import {
  CellarSparqlService,
  getCellarSparqlService,
} from '@/services/cellar-sparql/cellar-sparql-service.js';
import { escapeSparqlLiteral } from '@/services/cellar-sparql/eli-resolution.js';
import { readConceptPositions } from '@/services/cellar-sparql/eurovoc-hierarchy.js';
import {
  dashFolded,
  isUnaccentedText,
  keywordTitlePhrase,
  labelText,
  readNfc,
} from '@/services/cellar-sparql/keyword-match.js';
import {
  isPastSortWindow,
  readWindowedPage,
  windowedLimit,
} from '@/services/cellar-sparql/sort-window.js';
import {
  CELLAR_REQUEST_LIMIT_BYTES,
  sparqlRequestBytes,
} from '@/services/cellar-sparql/sparql-request-body.js';
import type { SparqlBinding } from '@/services/cellar-sparql/types.js';
import { normalizeLanguageCode } from '@/services/eurlex-content/eurlex-content-service.js';

/** Concepts served per call; a larger `limit` is clamped to it. */
const MAX_PAGE_SIZE = 50;

/** True when `error` is a CELLAR `sparql_timeout` and the caller has not cancelled. */
function isSparqlTimeout(error: unknown, signal: AbortSignal): boolean {
  return !signal.aborted && error instanceof McpError && error.data?.reason === 'sparql_timeout';
}

export const eurlex_browse_subjects = tool('eurlex_browse_subjects', {
  title: 'Browse EuroVoc Subjects',
  description:
    'Search the EuroVoc thesaurus, resolving a keyword into concept URIs usable in the eurovoc_concept subject filter of eurlex_search_documents, which matches that exact concept unless include_narrower is set. CELLAR indexes no judgment, order, or Advocate General opinion of the Court of Justice or General Court by EuroVoc concept; only EFTA Court judgments carry one, so search case law by subject with eurlex_get_cases subject. Matches both preferred and alternative (non-preferred) labels, so a common synonym reaches the concept it stands for. Returns each concept URI, its preferred label in the requested language, code, broader (parent) label and URI, number of concepts directly below it, and the alternative label that matched when one did. Concepts with an exact label match come first, then those whose label or one of its words starts with the keyword, then other substring matches, each group ordered by preferred label.',
  annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
  input: z.object({
    keyword: nonBlankText('keyword must be a search term, not empty or whitespace only.').describe(
      'Search term matched against EuroVoc preferred and alternative concept labels (e.g. "privacy", "agriculture", "product liability"). Case is ignored, but accents must match the label as written ("vie privée", not "vie privee"). A hyphen, en dash, em dash, or other dash in keyword matches any of them in a label ("China-Africa" finds "Forum on China–Africa Cooperation").',
    ),
    language: z
      .string()
      .overwrite(normalizeLanguageCode)
      .regex(/^[A-Za-z]{2,3}$/)
      .default('en')
      .describe(
        'Language code for concept labels (e.g. "en", "fr", "de"). Case-insensitive — "EN" and "en" behave identically. Defaults to English.',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Pagination offset — number of concepts to skip. Defaults to 0. Must be below 10,000: CELLAR sorts at most 10,000 matches for one search, so pages stop at row 10,000.',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(ROW_LIMIT_CEILING)
      .default(20)
      .describe(
        'Maximum number of EuroVoc concepts to return, served up to 50 per call; a larger value (up to 10,000) is served at 50 and reported in limit_clamp. Defaults to 20.',
      ),
  }),
  // The name callers guess for keyword (#194); tools/list still advertises keyword alone.
  inputAliases: { query: 'keyword' },
  output: z.object({
    concepts: z
      .array(
        z
          .object({
            concept_uri: z
              .string()
              .describe('Full URI for the EuroVoc concept, usable in the eurovoc_concept filter.'),
            pref_label: z
              .string()
              .describe('Preferred label for the concept in the requested language.'),
            concept_code: z.string().optional().describe('Numeric EuroVoc concept code.'),
            broader_label: z
              .string()
              .optional()
              .describe('Preferred label of the broader (parent) concept, if available.'),
            broader_uri: z
              .string()
              .optional()
              .describe(
                'URI of the broader concept broader_label names (a concept can have several). Absent for a concept with none.',
              ),
            narrower_count: z
              .number()
              .int()
              .optional()
              .describe(
                'Number of concepts directly below this one; 0 when it has none. eurlex_search_documents include_narrower matches these and every concept below them.',
              ),
            matched_label: z
              .string()
              .optional()
              .describe(
                'Alternative (non-preferred) EuroVoc label that matched the keyword, when one did — the closest match (exact, then word start, then substring), alphabetical among equals. Absent when the keyword matched the preferred label alone.',
              ),
          })
          .describe('A single EuroVoc concept with its URI, label, code, and hierarchy context.'),
      )
      .describe(
        'Matching EuroVoc concepts, exact label matches first, then word-start matches, then other substring matches, each group ordered by preferred label.',
      ),
    total: z.number().describe('Number of concepts returned in this response.'),
    offset: z.number().describe('Pagination offset used for this response.'),
    has_more: z
      .boolean()
      .describe(
        'True only when CELLAR returned an additional valid row beyond this page and next_offset continues it. False on a page that ends at row 10,000, the last one CELLAR sorts, and on a text-index fallback page, which no later page continues; the notice of either says whether more may match.',
      ),
    next_offset: z
      .number()
      .optional()
      .describe('Offset for the next page. Present only when has_more is true.'),
  }),

  enrichment: {
    truncated: z
      .boolean()
      .optional()
      .describe('True when an additional CELLAR row proves more concepts exist beyond this page.'),
    shown: z.number().optional().describe('Number of concepts returned in this response.'),
    cap: z.number().optional().describe('The limit that was applied to this response.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance for the next call: on an empty first page, the keyword and language that matched nothing and how to broaden them; on a page with more rows, the offset to continue from; on a page ending at row 10,000, that no later page can be read and how to narrow the keyword; when the full substring scan times out and the text-index fallback answers instead, that only full-word/exact-phrase matches are returned, and when more of them match than limit, that the list was cut there; when CELLAR did not answer the hierarchy lookup, that broader_uri and narrower_count were left out.',
      ),
    limit_clamp: limitClampEnrichment,
  },
  enrichmentTrailer: {
    limit_clamp: limitClampTrailer,
    // The notice quotes the caller's keyword, so it is escaped whole and reads back as written.
    notice: {
      render: (notice?: string) => renderNoticeBlockquote(String(notice)),
    },
  },

  errors: [
    {
      reason: 'offset_past_window',
      code: JsonRpcErrorCode.ValidationError,
      when: 'offset is 10,000 or more, past the last row CELLAR sorts for one search.',
      recovery: 'Use a more specific keyword so fewer concepts match, then page from offset 0.',
    },
    {
      reason: 'sparql_error',
      code: JsonRpcErrorCode.ValidationError,
      when: 'CELLAR rejected the thesaurus search this call sent. The same call fails the same way again.',
      recovery:
        'Search again with a plainer keyword (words only, no punctuation) or another language code.',
      thrownBy: 'service',
    },
    {
      reason: 'sparql_timeout',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "The thesaurus search ran past its time budget (retryable: CELLAR's response time varies, so a later search can finish), or CELLAR refused it as too costly to run (not retryable: the same search is refused again). Neither is retried within the call.",
      recovery:
        'Retry the search (CELLAR latency varies), try a simpler word or phrase for keyword, or query EuroVoc directly with eurlex_query_sparql.',
      thrownBy: 'service',
    },
    {
      reason: 'request_too_large',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The thesaurus query, which repeats keyword about a dozen times, is over the 8,192 bytes CELLAR accepts in one request (measured in raw UTF-8): about 615 ASCII characters in keyword reach it, and fewer non-ASCII characters (2–4 bytes each). It is refused before it is sent.',
      recovery:
        'Shorten keyword to the term itself: the thesaurus query repeats it about a dozen times, and CELLAR refuses a request over 8,192 bytes.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    if (isPastSortWindow(input.offset)) {
      throw ctx.fail(
        'offset_past_window',
        `offset ${input.offset} is past row 10,000, the last row CELLAR sorts for one search, so no page starts there.`,
      );
    }
    const svc = getCellarSparqlService();
    const maxPageLimit = Math.min(MAX_PAGE_SIZE, svc.maxResults);
    const pageLimit = clampLimit(ctx, input.limit, maxPageLimit);
    const keyword = readNfc(input.keyword).toLowerCase();
    const lang = input.language.toLowerCase();

    /**
     * GROUP BY collapses two independent to-many joins that otherwise emit one row
     * per (notation × broader-parent) combination for a single concept: EuroVoc
     * carries multiple skos:notation codes per concept and is polyhierarchical
     * (skos:broader binds many parents — "United States" has nine). Left ungrouped,
     * those duplicate rows consume LIMIT/OFFSET slots, so a page of N surfaced far
     * fewer than N distinct concepts and OFFSET skipped mid-concept — the same
     * to-many-join fix eurlex_get_cases / eurlex_search_documents apply via
     * GROUP BY ?celexNumber. ?label is a grouping key, not a SAMPLE: SKOS permits at
     * most one prefLabel per language (verified live — no EuroVoc concept carries two
     * English prefLabels), so grouping by it stays one row per concept AND lets
     * ORDER BY sort the real label string, which Virtuoso does not do for a SAMPLE
     * alias. The unique concept URI breaks the last tie, so OFFSET pages are stable
     * and non-overlapping.
     *
     * The keyword is matched against alternative labels as well as the preferred
     * one. EuroVoc carries its non-preferred terms — the exact phrases people
     * type — on `skos:altLabel`, so a prefLabel-only match dead-ends on concepts
     * that exist ("product liability" is an English altLabel of concept 3635,
     * prefLabel "producer's liability"). A keyword-filtered OPTIONAL binds
     * `?altValue` only when an alternative label matches, and `|| BOUND(?altValue)`
     * admits the concept on that basis. CELLAR asserts the plain SKOS form directly,
     * so no `skosxl:literalForm` join is needed. `?label` is always the prefLabel,
     * never the matched alternative, so a concept reachable by both paths still
     * returns exactly one row.
     *
     * Matches rank in tiers (#113), computed per concept as the best any of its
     * labels reaches: 1 an exact label, 2 a label that starts with the keyword or
     * has a word that does (the keyword follows a space), 3 any other substring.
     * `ORDER BY ?tier ?label ?concept` runs in CELLAR ahead of LIMIT/OFFSET because
     * the page is cut there — re-sorting a returned page could never lift "AI"
     * (concept 3030, 125th alphabetically) onto page 1. The tier is plain string
     * functions over the already-lowercased labels: a per-row REGEX word test made
     * the "ai" query several times slower. Alternative-label terms sit behind
     * `BOUND(?altValue) &&`, so a concept with no matching alternative never
     * evaluates a function over an unbound variable. `?matchedKey` is the matching
     * alternative label behind its own tier digit, and its MIN is the best-tier
     * one, alphabetical among equals; an empty key means none matched.
     *
     * The page asks for one sentinel row past it, cut to CELLAR's sort window: a
     * sorted query may not read past row 10,000.
     *
     * The keyword is read in NFC, and a keyword holding a dash is compared with every
     * dash written `-`, its own and each label's (#240): labels hold en and em dashes
     * where a caller types a hyphen, and CELLAR titles carry the non-breaking hyphen
     * a caller pastes. A dash-free keyword reads each label as it always did.
     *
     * The concurrent full-text fallback (#218): the unindexed `CONTAINS` scan over every
     * `skos:Concept` in CELLAR can hit `sparql_timeout` under load even on exact
     * EuroVoc labels, while Virtuoso's `bif:contains` text index answers in under a
     * second. `VALUES ?labelProp { skos:prefLabel skos:altLabel }` matches both label
     * paths with one index probe and avoids a Virtuoso `UNION` + `OPTIONAL` bug where
     * `IF(BOUND(?altValue), ..., "")` emitted `"3"` for prefLabel-only hits. It asks for
     * one sentinel row past the page, so a page that cuts full-word matches at `limit`
     * says so (#229).
     */
    const phrase = keywordTitlePhrase(keyword);
    const thesaurusQueries = (text: string, foldsDashes: boolean) => {
      const kw = escapeSparqlLiteral(text);
      const pref = labelText('?label', foldsDashes);
      const alt = labelText('?altValue', foldsDashes);
      const startsOrWordStarts = (label: string) =>
        `STRSTARTS(${label}, "${kw}") || CONTAINS(${label}, " ${kw}")`;
      const selectProjection = `SELECT ?concept ?label
  (MIN(IF(${pref} = "${kw}" || (BOUND(?altValue) && ${alt} = "${kw}"), 1,
       IF(${startsOrWordStarts(pref)} || (BOUND(?altValue) && (${startsOrWordStarts(alt)})), 2, 3))) AS ?tier)
  (SAMPLE(?codeValue) AS ?code)
  (SAMPLE(?broaderLabelValue) AS ?broaderLabel)
  (MIN(IF(BOUND(?altValue),
       CONCAT(IF(${alt} = "${kw}", "1", IF(${startsOrWordStarts(alt)}, "2", "3")), STR(?altValue)),
       "")) AS ?matchedKey)`;

      const conceptOptionals = `  OPTIONAL { ?concept skos:notation ?codeValue . }
  OPTIONAL {
    ?concept skos:broader ?broader .
    ?broader skos:prefLabel ?broaderLabelValue .
    FILTER(LANG(?broaderLabelValue) = "${lang}")
  }
  OPTIONAL {
    ?concept skos:altLabel ?altValue .
    FILTER(LANG(?altValue) = "${lang}")
    FILTER(CONTAINS(${alt}, "${kw}"))
  }`;

      return {
        substringSparql: `
${selectProjection} WHERE {
  ?concept a skos:Concept .
  ?concept skos:prefLabel ?label .
${conceptOptionals}
  FILTER(STRSTARTS(STR(?concept), "${EUROVOC_CONCEPT_NAMESPACE}"))
  FILTER(LANG(?label) = "${lang}")
  FILTER(CONTAINS(${pref}, "${kw}") || BOUND(?altValue))
} GROUP BY ?concept ?label ORDER BY ?tier ?label ?concept LIMIT ${windowedLimit(input.offset, pageLimit)} OFFSET ${input.offset}`,
        bifSparql: `
${selectProjection} WHERE {
  VALUES ?labelProp { skos:prefLabel skos:altLabel }
  ?concept ?labelProp ?hit .
  ?hit bif:contains "'${phrase}'" .
  FILTER(STRSTARTS(STR(?concept), "${EUROVOC_CONCEPT_NAMESPACE}"))
  FILTER(LANG(?hit) = "${lang}")
  FILTER(CONTAINS(${labelText('?hit', foldsDashes)}, "${kw}"))
  ?concept a skos:Concept .
  ?concept skos:prefLabel ?label .
  FILTER(LANG(?label) = "${lang}")
${conceptOptionals}
} GROUP BY ?concept ?label ORDER BY ?tier ?label ?concept LIMIT ${pageLimit + 1}`,
      };
    };

    /**
     * The dash fold adds to every label comparison, so a dash-holding keyword whose
     * folded substring scan, the query every page sends, would pass CELLAR's request
     * limit is sent as v0.21.2 sent it, its dashes compared as typed: the fold refuses
     * no keyword v0.21.2 answered, and pages of one search share one form.
     */
    const folded = dashFolded(keyword);
    const foldedQueries = folded === undefined ? undefined : thesaurusQueries(folded, true);
    const { substringSparql, bifSparql } =
      foldedQueries &&
      sparqlRequestBytes(foldedQueries.substringSparql) <= CELLAR_REQUEST_LIMIT_BYTES
        ? foldedQueries
        : thesaurusQueries(keyword, false);

    /**
     * A route's rows with the hierarchy positions of the concepts its page serves (#258).
     * The positions are read after the rows, in a keyed query of their own: joined into the
     * thesaurus query, they changed which parent its `SAMPLE` picked for a concept with
     * several, and so `broader_label`.
     */
    const withPositions = async (rows: SparqlBinding[], routeCtx: typeof ctx) => ({
      rows,
      positions: await readConceptPositions(
        svc,
        rows
          .slice(0, pageLimit)
          .flatMap((row) => CellarSparqlService.bindingValue(row, 'concept') ?? []),
        lang,
        routeCtx,
      ),
    });

    let answer: Awaited<ReturnType<typeof withPositions>>;
    let usedFallback = false;

    if (input.offset === 0 && phrase.length > 0) {
      /**
       * The fallback runs concurrently under the same timeout budget; substring wins
       * whenever it succeeds (keeping mid-word substrings and `<4`-char prefixes) and
       * aborts the in-flight `bif:contains` fetch immediately so a slow stopword lookup
       * never delays a completed substring page. Fallback fires only on substring
       * `sparql_timeout` at `offset === 0` with non-empty index hits. It reads its
       * positions while the scan still runs, since a scan that times out leaves the
       * call no budget to read them in.
       */
      const bifController = new AbortController();
      const bifCtx = {
        ...ctx,
        signal: AbortSignal.any([ctx.signal, bifController.signal]),
      };
      const substringPromise = svc.queryWithContinuation(substringSparql, ctx).then(
        (rows) => {
          bifController.abort();
          return rows;
        },
        (error: unknown) => {
          if (!isSparqlTimeout(error, ctx.signal)) bifController.abort();
          throw error;
        },
      );
      const [substringResult, bifResult] = await Promise.allSettled([
        substringPromise,
        svc.queryWithContinuation(bifSparql, bifCtx).then((rows) => withPositions(rows, bifCtx)),
      ]);

      if (substringResult.status === 'fulfilled') {
        answer = await withPositions(substringResult.value, ctx);
      } else if (
        isSparqlTimeout(substringResult.reason, ctx.signal) &&
        bifResult.status === 'fulfilled' &&
        bifResult.value.rows.length > 0
      ) {
        answer = bifResult.value;
        usedFallback = true;
      } else {
        throw substringResult.reason;
      }
    } else {
      answer = await withPositions(await svc.queryWithContinuation(substringSparql, ctx), ctx);
    }
    const { rows: bindings, positions } = answer;

    ctx.log.info('EuroVoc subject browse', {
      keyword,
      language: lang,
      offset: input.offset,
      resultCount: bindings.length,
      ...(usedFallback ? { fallback: 'bif_contains' } : {}),
    });

    /**
     * A fallback page reads its sentinel row as a cut, never as a next page (#229): the
     * next offset would run the substring scan alone, over a different row set.
     */
    const page = readWindowedPage(bindings.length, input.offset, pageLimit);
    const hasMore = page.hasMore && !usedFallback;

    /**
     * Zero hits is an answer, not a failure (#112): an empty first page returns the
     * same shape as a page past the end, plus a notice naming the keyword and how to
     * broaden it, and a retry in English only when the search was in another language.
     * A page past the end stays silent — the caller already has rows.
     */
    let guidance: string | undefined;
    if (usedFallback) {
      const scope =
        'The full substring scan timed out on CELLAR, so this partial list returns only full-word and exact-phrase matches from the text index (mid-word substrings and short prefixes may be omitted)';
      const higherLimit =
        pageLimit < maxPageLimit
          ? `; a higher limit (up to ${maxPageLimit}) also returns more of these matches if the scan times out again`
          : '';
      guidance = page.hasMore
        ? `${scope}, and more of those matches exist than the ${pageLimit} shown; no later page continues this list. Retry the search to fetch the full substring list, which can be paged${higherLimit}.`
        : `${scope}. Retry the search to fetch the full substring list.`;
    } else if (hasMore) {
      guidance = `More concepts match beyond this page; call again with offset=${input.offset + pageLimit}.`;
    } else if (page.atWindowEnd) {
      guidance =
        'This page ends at row 10,000, the last row CELLAR sorts for one search, so no later page can be read and more concepts may match. Use a more specific keyword to reach them.';
    } else if (bindings.length === 0 && input.offset === 0) {
      const broaden =
        lang === 'en'
          ? 'Try a broader or simpler term.'
          : 'Try a broader or simpler term, or retry with language "en" for wider coverage.';
      // A label carries one spelling, so an unaccented keyword never reaches an accented one (#240).
      const accents = isUnaccentedText(input.keyword)
        ? ' An unaccented keyword misses labels spelled with accents: retry with the accented spelling if there is one (vie privée, not vie privee).'
        : '';
      guidance = `No EuroVoc concepts matched "${echoValue(input.keyword)}" in language "${lang}". ${broaden}${accents}`;
    }
    // The enrichment keeps one notice, so the unread hierarchy is said after the page's own.
    const notice = [
      guidance,
      positions
        ? undefined
        : 'CELLAR did not answer the lookup of where these concepts stand in the EuroVoc hierarchy, so broader_uri and narrower_count are left out.',
    ]
      .filter(Boolean)
      .join(' ');

    const concepts = bindings.slice(0, pageLimit).map((b) => {
      const entry: {
        concept_uri: string;
        pref_label: string;
        concept_code?: string;
        broader_label?: string;
        broader_uri?: string;
        narrower_count?: number;
        matched_label?: string;
      } = {
        concept_uri: CellarSparqlService.bindingValue(b, 'concept') ?? '',
        pref_label: CellarSparqlService.bindingValue(b, 'label') ?? '',
      };
      const code = CellarSparqlService.bindingValue(b, 'code');
      if (code) entry.concept_code = code;
      const broaderLabel = CellarSparqlService.bindingValue(b, 'broaderLabel');
      if (broaderLabel) entry.broader_label = broaderLabel;
      const position = positions?.get(entry.concept_uri);
      if (position) {
        // The parent broader_label names, the lowest URI if two share the label, or for a
        // concept whose parents carry no label in this language, the lowest of them.
        const [broaderUri] = position.broader
          .flatMap(({ label, uri }) => (label === entry.broader_label ? [uri] : []))
          .sort();
        if (broaderUri) entry.broader_uri = broaderUri;
        entry.narrower_count = position.narrowerCount;
      }
      const matchedKey = CellarSparqlService.bindingValue(b, 'matchedKey');
      if (matchedKey) entry.matched_label = matchedKey.slice(1);
      return entry;
    });

    if (page.hasMore) {
      ctx.enrich.truncated({ shown: concepts.length, cap: pageLimit, guidance: notice });
    } else if (notice) {
      ctx.enrich.notice(notice);
    }

    return {
      concepts,
      total: concepts.length,
      offset: input.offset,
      has_more: hasMore,
      ...(hasMore ? { next_offset: input.offset + pageLimit } : {}),
    };
  },

  format: (result) => {
    const lines: string[] = [
      `## EuroVoc Concepts (${result.total} found, offset ${result.offset})\n`,
      `**Has more:** ${result.has_more}`,
    ];
    if (result.next_offset !== undefined) lines.push(`**Next offset:** ${result.next_offset}`);
    lines.push('');
    for (const c of result.concepts) {
      lines.push(`### ${escapeMarkdownHeading(c.pref_label)}`);
      lines.push(`**URI:** ${escapeMarkdownInline(c.concept_uri)}`);
      if (c.concept_code) lines.push(`**Code:** ${escapeMarkdownInline(c.concept_code)}`);
      if (c.broader_label) lines.push(`**Broader:** ${escapeMarkdownInline(c.broader_label)}`);
      if (c.broader_uri) lines.push(`**Broader URI:** ${escapeMarkdownInline(c.broader_uri)}`);
      if (c.narrower_count !== undefined) {
        lines.push(`**Narrower concepts:** ${c.narrower_count}`);
      }
      if (c.matched_label) lines.push(`**Matched via:** ${escapeMarkdownInline(c.matched_label)}`);
      lines.push('');
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
