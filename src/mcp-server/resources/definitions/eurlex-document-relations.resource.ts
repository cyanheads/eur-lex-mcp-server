/**
 * @fileoverview eurlex://document/{celexNumber}/relations — Relationship summary for a CELLAR work.
 * @module mcp-server/resources/definitions/eurlex-document-relations
 */

import { resource, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { SOURCE_CELEX_MAX_LENGTH } from '@/services/cellar-sparql/cellar-read.js';
import { getCellarSparqlService } from '@/services/cellar-sparql/cellar-sparql-service.js';
import { CELEX_PATTERN, normalizeCelex } from '@/services/cellar-sparql/eli-resolution.js';
import { celexMissError, findHeldCelex } from '@/services/cellar-sparql/held-celex.js';
import {
  findConsolidationBaseCelex,
  isConsolidatedCelex,
  RELATION_TYPES,
  relationFields,
  resolvedVersions,
  traverseRelations,
  treatyVersionCelex,
  unreadTypesNotice,
} from '@/services/cellar-sparql/relation-traversal.js';
import {
  PARTIAL_METADATA_NOTICE,
  resolveCelexViaNotice,
  resolveRequestedCelex,
} from '@/services/cellar-sparql/work-resolution.js';
import { getEurLexContentService } from '@/services/eurlex-content/eurlex-content-service.js';

/**
 * Per-type, per-direction relation cap for the summary resource. This resource is
 * injectable context, not an exhaustive traversal; its continuation hands the rest
 * to the eurlex_get_relations tool at the offset where this cap stopped.
 */
const SUMMARY_PER_TYPE_LIMIT = 25;

export const eurlex_document_relations_resource = resource(
  'eurlex://document/{celexNumber}/relations',
  {
    name: 'EUR-Lex document relations',
    description:
      'One-hop CDM relationship summary for a CELLAR work by CELEX number: lodged cases and rulings, proposed amendments, documents reached through a shared interinstitutional procedure (incoming membership, not citation), amendment and repeal chain, consolidations, national transposition measures, legal basis and the works adopted under it, the proposal it adopts (or, for a proposal, the act that adopted it), interpreting rulings (or, for a ruling, what it interprets), the rulings that annulled it, upheld its validity, declared it invalid, or dismissed an action or appeal against it (or, for a ruling, what it annulled, set aside, upheld, declared invalid, or left standing), the corrigenda correcting it (or, for a corrigendum, the act it corrects), and citations (including national decisions linked by legal basis or European reference) — the newest 25 per relation type and direction. A validity finding covers the grounds examined and can concern only part of an act. It does not preclude later invalidation. See provisions in eurlex_get_relations. notice names a relation type CELLAR did not return. Each related work carries its CELEX, its document date, and its English title where it has them (national decisions fall back to their work title and also carry countries and ecli where recorded), and national transposition rows also carry their member state, national journal publication date (publication_date), and work-level notification date where CELLAR records them; with no publication_date, related_date can be the notification date. For a consolidated text (sector 0), base_act_celex names its base act from cdm:act_consolidated_based_on_resource_legal when recorded; CELLAR records relations on the base act rather than consolidated versions. A TFEU, TEU, or Charter article or whole text reads its incoming edges in all four Lisbon versions, each such row naming in recorded_against the versions its edge is recorded against. A CELEX containing "/" is read with each "/" encoded as %2F: eurlex://document/12016P%2FTXT/relations.',
    mimeType: 'application/json',
    params: z.object({
      celexNumber: z
        .string()
        .overwrite(normalizeCelex)
        .regex(
          CELEX_PATTERN,
          'celexNumber must be a CELEX identifier — a sector character followed by the year, type letters, and number (e.g. 32016R0679). Resolve a citation to its CELEX with eurlex_lookup_celex first.',
        )
        .describe(
          'CELEX number of the EU act (e.g. 32016R0679 for GDPR), percent-decoded once, then trimmed and uppercased before validation. A CELEX containing "/" is sent with each "/" encoded as %2F (12016E/TXT as 12016E%2FTXT), since a literal "/" ends the template variable.',
        ),
    }),

    errors: [
      {
        reason: 'not_found',
        code: JsonRpcErrorCode.NotFound,
        when: 'No CELLAR work holds the CELEX number. One numbering convention away from a CELEX CELLAR holds — a consolidated CELEX with no date or a date no version carries, a (nn) suffix missing or extra, a number not zero-padded to four digits, or to three for a Lisbon treaty article — each held CELEX is named in the message and in data.held_celex.',
        recovery:
          'Confirm the CELEX number with eurlex_lookup_celex, then read the resource again with the CELEX it returns.',
      },
      {
        reason: 'sparql_error',
        code: JsonRpcErrorCode.ValidationError,
        when: 'CELLAR rejected a query this summary sent to resolve the CELEX or traverse its relations.',
        recovery:
          'Traverse the act with the eurlex_get_relations tool, naming the types you need in relation_types.',
        thrownBy: 'service',
      },
      {
        reason: 'sparql_timeout',
        code: JsonRpcErrorCode.ServiceUnavailable,
        when: "A query this summary sent to CELLAR ran past the time budget its queries share (retryable: CELLAR's response time varies, so a later read can finish), or CELLAR refused it as too costly to run (not retryable: the same query is refused again). Neither is retried within the read, apart from one re-send, inside the same budget, of a lookup CELLAR leaves unanswered for 20 s.",
        recovery:
          'When the error is retryable, read the resource again shortly; or call the eurlex_get_relations tool with relation_types narrowed to the types you need.',
        thrownBy: 'service',
      },
      {
        reason: 'sparql_unavailable',
        code: JsonRpcErrorCode.ServiceUnavailable,
        when: 'CELLAR SPARQL returned an outage, network failure, non-JSON body, or empty HTTP 202 throttle.',
        recovery:
          'Retry reading the resource shortly if CELLAR had a temporary outage; if throttled (HTTP 202), wait about a minute before calling again.',
        retryable: true,
        thrownBy: 'service',
      },
    ],

    async handler(params, ctx) {
      const svc = getCellarSparqlService();
      const celexNumber = params.celexNumber.trim();

      // Resolve to the CELEX's canonical work first (#97), so a CELEX held by
      // several works never summarizes a copy that lacks edges; a treaty article's
      // versions resolve in the same request (#199). No CELEX CELLAR holds is longer
      // than SOURCE_CELEX_MAX_LENGTH, so a longer one is a miss without a query.
      const versionCelex = treatyVersionCelex(celexNumber) ?? [];
      const addressable = celexNumber.length <= SOURCE_CELEX_MAX_LENGTH;
      const { works, notice } = addressable
        ? await resolveRequestedCelex(svc, [celexNumber, ...versionCelex], ctx)
        : { works: new Map<string, string>(), notice: undefined };
      let workUri = works.get(celexNumber);
      let partialMetadata = false;
      if (!workUri) {
        // #296 Step 1–2: before findHeldCelex, check CELLAR's identifiers notice on a CELEX miss.
        let resolverUnchecked: string | undefined;
        if (addressable) {
          const fallback = await resolveCelexViaNotice(
            svc,
            getEurLexContentService(),
            celexNumber,
            ctx,
          );
          if (fallback.kind === 'full' || fallback.kind === 'partial') {
            workUri = fallback.workUri;
            partialMetadata = fallback.kind === 'partial';
          } else if (fallback.kind === 'unchecked') {
            resolverUnchecked = fallback.sentence;
          }
        }
        if (!workUri) {
          // A CELEX one numbering convention away from a held CELEX names it (#196).
          const miss = celexMissError(
            `No CELLAR work found for CELEX: ${celexNumber}`,
            addressable ? await findHeldCelex(svc, celexNumber, ctx) : { kind: 'none' },
            resolverUnchecked,
          );
          throw ctx.fail('not_found', miss.message, { celexNumber, ...miss.data }, miss.options);
        }
      }

      // Summarize all relation types via the shared traversal — one query per
      // type so amendment and consolidation relations (modeled one-directionally
      // in CELLAR) actually surface. Passing the CELEX lets the traversal apply
      // the act-number filter for national transposition measures. Incoming
      // edges come ordered newest-first, so this lightweight summary keeps the
      // most recent within its per-direction cap. See relation-traversal.ts. The
      // cap is clamped to the service ceiling so both sides of a symmetric query
      // stay capped consistently. Provisions stay with the tool (#168): they cost a
      // follow-up query per annotated type and can run to hundreds of codes a row,
      // more than injectable context needs.
      const perTypeLimit = Math.min(SUMMARY_PER_TYPE_LIMIT, svc.maxResults);
      const [{ relations: workRelations, hasMore, graphNotices, unreadTypes }, consolidationBase] =
        await Promise.all([
          traverseRelations(svc, workUri, RELATION_TYPES, ctx, {
            sourceCelex: celexNumber,
            perTypeLimit,
            bestEffort: true,
            ...(versionCelex.length > 0 ? { versions: resolvedVersions(versionCelex, works) } : {}),
          }),
          isConsolidatedCelex(celexNumber)
            ? findConsolidationBaseCelex(svc, workUri, ctx)
            : undefined,
        ]);
      const relations = workRelations.map(relationFields);
      const guidance = [
        partialMetadata ? PARTIAL_METADATA_NOTICE : notice,
        unreadTypes.length > 0
          ? unreadTypesNotice(
              unreadTypes,
              `call eurlex_get_relations with relation_types ${JSON.stringify(unreadTypes)}`,
            )
          : undefined,
        ...graphNotices,
      ]
        .filter(Boolean)
        .join(' ');

      return {
        celex_number: celexNumber,
        work_uri: workUri,
        ...(consolidationBase?.kind === 'found'
          ? { base_act_celex: consolidationBase.baseCelex }
          : {}),
        relations,
        total: relations.length,
        truncated: hasMore,
        ...(guidance ? { notice: guidance } : {}),
        // The tool reads the same newest-first order per type and direction, so its
        // offset continues every arm where this summary stopped (#183).
        ...(hasMore
          ? {
              continuation: {
                kind: 'expanded_traversal' as const,
                tool: 'eurlex_get_relations' as const,
                input: { celex_number: celexNumber, offset: perTypeLimit },
              },
            }
          : {}),
      };
    },
  },
);
