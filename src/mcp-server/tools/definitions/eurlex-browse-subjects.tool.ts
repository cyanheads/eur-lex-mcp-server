/**
 * @fileoverview eurlex_browse_subjects — Search the EuroVoc multilingual thesaurus.
 * @module mcp-server/tools/definitions/eurlex-browse-subjects
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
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
import { getCellarSparqlService } from '@/services/cellar-sparql/cellar-sparql-service.js';
import { readConceptPositions } from '@/services/cellar-sparql/eurovoc-hierarchy.js';
import { matchEurovoc } from '@/services/cellar-sparql/eurovoc-labels.js';
import { emptyOffsetNotice } from '@/services/cellar-sparql/sort-window.js';
import { normalizeLanguageCode } from '@/services/eurlex-content/eurlex-content-service.js';

/** Concepts served per call; a larger `limit` is clamped to it. */
const MAX_PAGE_SIZE = 50;

export const eurlex_browse_subjects = tool('eurlex_browse_subjects', {
  title: 'Browse EuroVoc Subjects',
  description:
    'Search the EuroVoc thesaurus, resolving a keyword into concept URIs usable in the eurovoc_concept subject filter of eurlex_search_documents, which matches that exact concept unless include_narrower is set. CELLAR indexes no judgment, order, or Advocate General opinion of the Court of Justice or General Court by EuroVoc concept; only EFTA Court judgments carry one, so search case law by subject with eurlex_get_cases subject. Matches both preferred and alternative (non-preferred) labels, so a common synonym reaches the concept it stands for. Returns each concept URI, its preferred label in the requested language, code, broader (parent) label and URI, number of concepts directly below it, and the alternative label that matched when one did. Concepts with an exact label match come first, then those whose label or one of its words starts with the keyword, then other substring matches, each group ordered by preferred label.',
  annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
  input: z.object({
    keyword: nonBlankText('keyword must be a search term, not empty or whitespace only.').describe(
      'Preferred or alternative EuroVoc label, in whole or in part. Matching ignores case and accents ("vie privee" finds "vie privée") and treats hyphens, dashes and the minus sign alike ("China-Africa" finds "Forum on China–Africa Cooperation").',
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
      .describe('Number of matching concepts to skip. Defaults to 0.'),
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
            concept_uri: z.string().describe('EuroVoc concept URI for eurovoc_concept filter.'),
            pref_label: z.string().describe('Preferred label in the requested language.'),
            concept_code: z
              .string()
              .optional()
              .describe(
                'EuroVoc notation as recorded, including any leading zeros. Absent if none.',
              ),
            broader_label: z
              .string()
              .optional()
              .describe('Preferred label of a broader concept; absent if none.'),
            broader_uri: z
              .string()
              .optional()
              .describe('URI of the broader concept, even when it lacks a label in this language.'),
            narrower_count: z
              .number()
              .int()
              .optional()
              .describe(
                'Direct narrower concept count (0 if none); absent if hierarchy lookup failed.',
              ),
            matched_label: z
              .string()
              .optional()
              .describe('Best-matching alternative label; absent if only pref_label matched.'),
          })
          .describe('EuroVoc concept.'),
      )
      .describe(
        'Matching concepts ordered by match tier (exact, word-start, substring), then preferred label.',
      ),
    total: z.number().describe('Concepts returned.'),
    offset: z.number().describe('Applied pagination offset.'),
    has_more: z.boolean().describe('True when another matching concept follows this page.'),
    next_offset: z.number().optional().describe('Next page offset; present when has_more is true.'),
  }),

  enrichment: {
    truncated: z.boolean().optional().describe('True when more concepts exist beyond this page.'),
    shown: z.number().optional().describe('Concepts returned.'),
    cap: z.number().optional().describe('Applied limit.'),
    notice: z
      .string()
      .optional()
      .describe('Guidance on empty results, pagination, or unavailable hierarchy fields.'),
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
      reason: 'sparql_error',
      code: JsonRpcErrorCode.ValidationError,
      when: 'CELLAR rejected the thesaurus query.',
      recovery:
        'CELLAR rejected the label download. Changing the keyword will not affect this query. Try eurlex_query_sparql for a direct lookup.',
      thrownBy: 'service',
    },
    {
      reason: 'sparql_timeout',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Query exceeded time budget (retryable) or CELLAR cost limit (not retryable).',
      recovery:
        'Retry a timed-out label download later or query EuroVoc directly with eurlex_query_sparql. The download is independent of keyword.',
      thrownBy: 'service',
    },
    {
      reason: 'sparql_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'CELLAR outage, network failure, non-JSON body, or HTTP 202 throttle.',
      recovery:
        'Retry shortly if CELLAR had a temporary outage; if throttled (HTTP 202), wait about a minute before calling again.',
      retryable: true,
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const svc = getCellarSparqlService();
    const limit = clampLimit(ctx, input.limit, Math.min(MAX_PAGE_SIZE, svc.maxResults));
    const lang = input.language.toLowerCase();
    const deadline = Date.now() + svc.timeoutMs;
    const matches = await matchEurovoc(svc, lang, input.keyword, ctx);
    const next = input.offset + limit;
    const hasMore = matches.length > next;
    const page = matches.slice(input.offset, next);
    const positions = await readConceptPositions(
      svc,
      page.map((m) => m.uri),
      lang,
      ctx,
      deadline,
    );
    const concepts = page.map(({ uri, label, matched, code }) => {
      const position = positions?.get(uri);
      // Prefer a labelled parent and break ties by URI, including when two parents share a label.
      const parent = position?.broader.sort(
        (a, b) => Number(Boolean(b.label)) - Number(Boolean(a.label)) || a.uri.localeCompare(b.uri),
      )[0];
      return {
        concept_uri: uri,
        pref_label: label,
        ...(code ? { concept_code: code } : {}),
        ...(matched ? { matched_label: matched } : {}),
        ...(parent?.label ? { broader_label: parent.label } : {}),
        ...(parent ? { broader_uri: parent.uri } : {}),
        ...(position ? { narrower_count: position.narrowerCount } : {}),
      };
    });
    let guidance: string | undefined;
    if (hasMore) guidance = `More concepts match beyond this page; call again with offset=${next}.`;
    else if (!concepts.length) {
      const broaden =
        lang === 'en'
          ? 'Try a broader or simpler term.'
          : 'Try a broader or simpler term, or retry with language "en" for wider coverage.';
      guidance = input.offset
        ? emptyOffsetNotice(input.offset)
        : `No EuroVoc concepts matched "${echoValue(input.keyword)}" in language "${lang}". ${broaden}`;
    }
    const notice = [
      guidance,
      page.some(({ uri }) => !positions?.has(uri))
        ? 'CELLAR did not return the full EuroVoc hierarchy for this page. Missing parent and narrower concept fields are unknown.'
        : undefined,
    ]
      .filter(Boolean)
      .join(' ');
    if (hasMore) ctx.enrich.truncated({ shown: concepts.length, cap: limit, guidance: notice });
    else if (notice) ctx.enrich.notice(notice);
    ctx.log.info('EuroVoc subject browse', {
      language: lang,
      offset: input.offset,
      resultCount: concepts.length,
    });
    return {
      concepts,
      total: concepts.length,
      offset: input.offset,
      has_more: hasMore,
      ...(hasMore ? { next_offset: next } : {}),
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
