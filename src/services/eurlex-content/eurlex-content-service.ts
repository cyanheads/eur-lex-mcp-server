/**
 * @fileoverview EurLexContentService — HTTP client for EU act full-text content.
 *
 * Sources content from the EU Publications Office CELLAR content-negotiation
 * resolver (`publications.europa.eu/resource/celex/{CELEX}`) — the same host the
 * metadata SPARQL pipeline already queries — rather than the legacy
 * `eur-lex.europa.eu` legal-content endpoint, which is now fronted by an AWS WAF
 * that returns a JavaScript bot-challenge stub instead of the act text (issue #16).
 *
 * Content negotiation:
 *  - `Accept`: HTML acts vary by document family — OJ legislation exposes
 *    `application/xhtml+xml`, CJEU judgments expose `text/html`, so the HTML path
 *    tries both. The XML path requests Formex 4 (`application/xml;type=fmx4`),
 *    which CELLAR serves directly for single-part acts and returns HTTP 300
 *    (Multiple Choices) for multi-part OJ acts — a small `<BIB.DOC>`/`<DOC>`
 *    notice header plus the `<ACT>` body split across sibling streams. The XML
 *    path follows those sibling references and concatenates the parts into one
 *    document (see {@link EurLexContentService.assembleFormexParts}). Acts CELLAR
 *    holds only as a zipped Formex package answer that variant with 404; the XML
 *    path then requests `application/zip;mtype=fmx4` and either serves a
 *    manifest-less single-file XML package verbatim (#284) or assembles a
 *    manifest-bearing package's `<DOC>` manifest and the parts it names, in
 *    manifest order, into the same wrapper (#108, see `formex-package.ts`). Both
 *    assemblies are best-effort and fall back to unavailable
 *    (`multipart_incomplete`) if any part cannot be read.
 *  - `Accept-Language`: CELLAR requires an ISO 639-2/T (three-letter) code and
 *    400s on a missing one or on a bibliographic 639-2/B code (`ger`, `fre`);
 *    EUR-Lex two-letter codes are mapped before the request.
 *
 * Defense in depth: any response carrying an AWS WAF challenge signature is
 * refused (never surfaced as content) and raised as a ServiceUnavailable error,
 * so a challenge stub can never again be reported as `contentAvailable: true`.
 *
 * Served bodies are cached in process (#127, #129) — keyed by CELEX, requested
 * language, and format, one hour each, 16 million characters in all — so paging
 * a large act fetches and converts it once rather than on every page.
 * @module services/eurlex-content/eurlex-content-service
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { BoundedCache, withRetry } from '@cyanheads/mcp-ts-core/utils';
import { parse } from 'node-html-parser';
import type { ServerConfig } from '@/config/server-config.js';
import {
  EURLEX_LANGUAGES,
  type EurLexLanguage,
  LANGUAGE_TO_ISO_639_2,
} from '@/services/cellar-sparql/cdm-labels.js';
import {
  CELEX_ALIAS_NAMESPACE,
  decodeCelexAlias,
  encodeCelexAliasSegment,
  isSafeSparqlIri,
  normalizeEli,
  normalizePublicationsEli,
  normalizeWorkUri,
} from '@/services/cellar-sparql/eli-resolution.js';
import {
  type ActHeading,
  isCaseLawCelex,
  type RankedBoundary,
  readDocumentStructure,
} from './act-structure.js';
import { directChildrenByTag } from './dom-elements.js';
import { readFormexPackage } from './formex-package.js';
import { convertBody } from './html-to-markdown.js';
import { isPdfItem, readPdfText } from './pdf-text.js';

/**
 * Output formats a caller can request. `markdown` is not served by EUR-Lex — it is
 * rendered server-side from the HTML body (see {@link WireFormat}).
 */
export type ContentFormat = 'html' | 'xml' | 'markdown';

/**
 * Formats actually negotiated over the wire from CELLAR. `markdown` maps to `html`
 * (the act is fetched as HTML, then converted); it is never requested directly.
 */
type WireFormat = 'html' | 'xml';

export { EURLEX_LANGUAGES, type EurLexLanguage, LANGUAGE_TO_ISO_639_2 };

/** Why an ordinary content fetch completed without a usable body. */
export type ContentUnavailabilityReason =
  'no_representation' | 'upstream_failure' | 'multipart_incomplete';

/**
 * The ISO 639-2/B codes that differ from a language's terminological code and name
 * that language alone (#195). Slovak's `slo` is left out: it reads as Slovenian
 * (`slv`) as readily, so it has no single reading.
 */
const ISO_639_2B_LANGUAGES: ReadonlyMap<string, EurLexLanguage> = new Map([
  ['fre', 'FR'],
  ['ger', 'DE'],
  ['gre', 'EL'],
  ['dut', 'NL'],
  ['cze', 'CS'],
  ['rum', 'RO'],
]);

/**
 * CELLAR's language authority code (`BUL`, the upper-cased terminological code) →
 * the EUR-Lex code (`BG`). Codes outside the 24 EUR-Lex languages (`MUL`, `UND`,
 * `ZXX`, and the rest of the authority table) are absent.
 */
export const EURLEX_LANGUAGE_BY_AUTHORITY_CODE: ReadonlyMap<string, EurLexLanguage> = new Map(
  EURLEX_LANGUAGES.map((code) => [LANGUAGE_TO_ISO_639_2[code].toUpperCase(), code] as const),
);

/**
 * A language input, trimmed (#231), with a three-letter ISO 639-2 code — one of the
 * 24 terminological codes CELLAR itself uses (`fra`, `deu`) or a bibliographic one
 * (`fre`, `ger`), in any case — read as its two-letter EUR-Lex code, upper-cased
 * (#195). Every other value is returned trimmed, so the field's own check still
 * decides it: a blank one trims to `""`, which no field accepts.
 */
export function normalizeLanguageCode(value: string): string {
  const code = value.trim();
  if (code.length !== 3) return code;
  return (
    EURLEX_LANGUAGE_BY_AUTHORITY_CODE.get(code.toUpperCase()) ??
    ISO_639_2B_LANGUAGES.get(code.toLowerCase()) ??
    code
  );
}

/**
 * `Accept` values tried per format, in order. HTML resolves to `application/xhtml+xml`
 * for OJ legislation and `text/html` for CJEU judgments; the first to return a body
 * wins. XML requests Formex 4 only.
 */
const ACCEPT_BY_FORMAT: Record<WireFormat, readonly string[]> = {
  html: ['application/xhtml+xml', 'text/html'],
  xml: ['application/xml;type=fmx4'],
};

/**
 * The three media types CELLAR holds a legislation summary's page as (#313), in one
 * request: `application/xhtml+xml;type=xhtml5` on the newer ones, and untyped
 * `application/xhtml+xml` or `text/html` on the older. CELLAR matches the typed form
 * exactly, so without it a newer summary answers 404.
 */
const SUMMARY_ACCEPT =
  'application/xhtml+xml;type=xhtml5, application/xhtml+xml;q=0.9, text/html;q=0.8';

/**
 * The zipped Formex package (#108): requested only after the Formex variant
 * answered 404, since acts CELLAR serves as XML or a 300 index never need it.
 */
const FORMEX_PACKAGE_ACCEPT = 'application/zip;mtype=fmx4';

/**
 * Identifiers notice negotiation header (#296): a small (~900 B) XML document
 * carrying the canonical CELLAR work URI and `<SAMEAS>` CELEX/ELI aliases, served
 * even while CELLAR's SPARQL replicas have not finished loading a new act's metadata.
 */
const IDENTIFIERS_NOTICE_ACCEPT = 'application/xml;notice=identifiers';

/** Fast, single-attempt budget for optional identifiers-notice fallback checks (#296). */
const IDENTIFIERS_NOTICE_TIMEOUT_MS = 10_000;

/** Sentence disclosing that CELLAR's content resolver did not answer a notice check. */
export const IDENTIFIERS_NOTICE_UNCHECKED =
  "CELLAR's content resolver did not answer whether it holds this act; call again to check.";

/** CELLAR work namespace (`http://publications.europa.eu/resource/cellar/`). */
const CELLAR_WORK_NAMESPACE = 'http://publications.europa.eu/resource/cellar/';

/** Extract a safe bare CELLAR work ID (no `.`, `/`, `?`, `#`, or SPARQL-unsafe chars). */
function cellarWorkId(uri: string): string | undefined {
  if (!uri.startsWith(CELLAR_WORK_NAMESPACE)) return undefined;
  const id = uri.slice(CELLAR_WORK_NAMESPACE.length);
  return id !== '' && !/[./?#]/.test(id) && isSafeSparqlIri(uri) ? id : undefined;
}

/** Parsed fields of a CELLAR `<NOTICE type="identifier">` XML document (#296). */
export interface IdentifiersNotice {
  /** Unencoded CELEX identifiers listed in `<SAMEAS><URI>` with `<TYPE>celex</TYPE>`. */
  celexNumbers: string[];
  /** Canonical `http://data.europa.eu/eli/...` URIs from `<SAMEAS><URI>` with `<TYPE>eli</TYPE>`. */
  elis: string[];
  /** Validated `http://publications.europa.eu/resource/cellar/{id}` work URI. */
  workUri: string;
}

/** Outcome of a single identifiers-notice GET against CELLAR's content resolver (#296). */
export type IdentifiersNoticeResult =
  | { kind: 'found'; notice: IdentifiersNotice }
  | { kind: 'not_found' }
  | { kind: 'unchecked'; sentence: string };

/** Read the trimmed text of the first direct child element with lower-case `tag`. */
function directChildText(
  el: Parameters<typeof directChildrenByTag>[0],
  tag: string,
): string | undefined {
  const text = directChildrenByTag(el, [tag])[0]?.text.trim();
  return text ? text : undefined;
}

/**
 * Parse a CELLAR `<NOTICE type="identifier">` XML document (#296) into its validated
 * CELLAR work URI, CELEX identifiers, and canonical `data.europa.eu/eli/...` URIs.
 * Returns `undefined` for malformed XML, non-identifier notices, or a missing/invalid
 * CELLAR work URI.
 */
export function parseIdentifiersNotice(xml: string): IdentifiersNotice | undefined {
  const root = parse(xml);
  const notice = directChildrenByTag(root, ['notice'])[0];
  if (notice?.getAttribute('type')?.trim().toLowerCase() !== 'identifier') {
    return undefined;
  }

  let workUri: string | undefined;
  for (const uriEl of directChildrenByTag(notice, ['uri'])) {
    if (directChildText(uriEl, 'type')?.toLowerCase() !== 'cellar') continue;
    const rawValue = directChildText(uriEl, 'value');
    if (!rawValue) continue;
    const candidate = normalizeWorkUri(rawValue);
    if (cellarWorkId(candidate) !== undefined) {
      workUri = candidate;
      break;
    }
  }
  if (!workUri) return undefined;

  const celexNumbers: string[] = [];
  const seenCelex = new Set<string>();
  const elis: string[] = [];
  const seenEli = new Set<string>();

  for (const sameas of directChildrenByTag(notice, ['sameas'])) {
    for (const uriEl of directChildrenByTag(sameas, ['uri'])) {
      const kind = directChildText(uriEl, 'type')?.toLowerCase();
      if (kind === 'celex') {
        let celex = directChildText(uriEl, 'identifier');
        if (!celex) {
          const rawValue = directChildText(uriEl, 'value');
          const normalized = rawValue ? normalizeWorkUri(rawValue) : '';
          if (normalized.startsWith(CELEX_ALIAS_NAMESPACE)) {
            celex = decodeCelexAlias(normalized);
          }
        }
        if (celex && !seenCelex.has(celex.toUpperCase())) {
          seenCelex.add(celex.toUpperCase());
          celexNumbers.push(celex);
        }
      } else if (kind === 'eli') {
        const rawValue = directChildText(uriEl, 'value');
        if (rawValue) {
          const eli = normalizeEli(normalizePublicationsEli(normalizeWorkUri(rawValue)));
          if (eli && !seenEli.has(eli)) {
            seenEli.add(eli);
            elis.push(eli);
          }
        }
      }
    }
  }

  return { workUri, celexNumbers, elis };
}

/**
 * The PDF locations of a work, negotiated in one request (#227). CELLAR matches each
 * item's stored mime type exactly: bare `application/pdf` misses an item stored as
 * `application/pdf;type=pdfa1b` (the scanned Official Journal acts whose HTML omits
 * tables), so every typed form an item on a CELEX work carries is named. `pdf1x` is
 * not: CELLAR serves those items under bare `application/pdf`, and `type=pdf1x`
 * answers 404.
 */
const PDF_ACCEPT =
  'application/pdf, application/pdf;type=pdfa1a, application/pdf;type=pdfa1b, application/pdf;type=pdfa2a, application/pdf;type=pdfx';

/**
 * How long finding and fetching a PDF for its text may take, all languages and parts
 * together (#307), so a stalled PDF does not hold finished metadata for the whole call.
 * The largest PDF-only works under the parser's 25 MiB ceiling take 1.2 s to find and
 * 1.8 s to fetch, or up to 4.2 s with three fetched at once, and the longest of them
 * 8 s of CPU to extract (2026-12-29), which counts here only between two parts.
 */
const PDF_READ_TIMEOUT_MS = 20_000;

/** How long a served body stays cached (#127): CELLAR text per CELEX is effectively immutable. */
const BODY_CACHE_TTL_MS = 60 * 60 * 1000;

/**
 * Most characters the body cache retains across all entries (#127). An engine
 * string holds one or two bytes per character, so `BoundedCache` bounds the
 * retained text at 32 MB (`BODY_CACHE_MAX_CHARS * 2`); an entry larger than the
 * cap on its own is not stored.
 */
const BODY_CACHE_MAX_CHARS = 16_000_000;
const BODY_CACHE_MAX_BYTES = BODY_CACHE_MAX_CHARS * 2;

/** What an available body leaves out, counted across the full source. */
export interface ContentOmissions {
  /** Embedded images a Markdown body only marks (#255); absent when it marks none. */
  images?: number;
  /** Tables CELLAR's legacy HTML replaces with a text marker; 0 when only images are missing. */
  tables: number;
}

/**
 * An available body as a call serves it: the text in the requested format, the
 * language it was served in, and for Markdown the heading list, boundaries,
 * case-law paragraphs, and rank-scoped boundaries read once against the HTML it
 * was rendered from. The HTML itself is never kept.
 */
interface ServedBody {
  alternativeRepresentations?: { format: 'pdf'; language: EurLexLanguage; url: string }[];
  boundaries?: number[];
  content: string;
  contentOmissions?: ContentOmissions;
  headings?: ActHeading[];
  language: EurLexLanguage;
  languageFallback?: string;
  paragraphs?: ActHeading[];
  pdfNotice?: string;
  rankedBoundaries?: RankedBoundary[];
}

/**
 * Render a fetched wire body into the requested output format. `html`/`xml` pass
 * through verbatim; `markdown` is converted server-side from the HTML body, and its
 * structure is read then, while the HTML is at hand to tell an act's own headings
 * from the ones it quotes (#106), to find a case-law body's section headings
 * (#117) and numbered paragraphs (#280), and to find where sections stop (#153,
 * #280) — markup the conversion drops. The CELEX picks the parser, and it keys
 * the cache entry, so a cached structure is always that parser's. Omissions are
 * counted in the wire body: missing tables for either HTML-based format, images
 * for Markdown alone, since html keeps them.
 */
function renderBody(
  celexNumber: string,
  wire: string,
  format: ContentFormat,
  language: EurLexLanguage,
  languageFallback: string | undefined,
): ServedBody {
  // CELLAR's legacy HTML replaces entire tables with these literal source markers.
  const tables =
    format === 'xml' ? 0 : wire.split('&gt;TABLE&gt;').length + wire.split('>TABLE>').length - 2;
  const converted = format === 'markdown' ? convertBody(wire) : undefined;
  const images = converted?.imagesNotShown;
  const served = {
    language,
    ...(languageFallback ? { languageFallback } : {}),
    ...(tables || images ? { contentOmissions: { tables, ...(images ? { images } : {}) } } : {}),
  };
  // Every truncated case-law page needs to know what is selectable (#303).
  // Read the whole representation once, even for HTML and Formex.
  if (!converted && !isCaseLawCelex(celexNumber)) return { content: wire, ...served };
  const content = converted?.markdown ?? wire;
  const { headings, boundaries, paragraphs, rankedBoundaries } = readDocumentStructure(
    celexNumber,
    content,
    format,
    language,
    converted ? wire : undefined,
  );
  return {
    content,
    headings,
    boundaries,
    ...(paragraphs ? { paragraphs } : {}),
    ...(rankedBoundaries ? { rankedBoundaries } : {}),
    ...served,
  };
}

/** Characters an entry retains: its text, fallback note, heading strings, and paragraph strings. */
function retainedChars(body: ServedBody): number {
  let chars =
    body.content.length + (body.languageFallback?.length ?? 0) + (body.pdfNotice?.length ?? 0);
  for (const representation of body.alternativeRepresentations ?? []) {
    chars +=
      representation.format.length + representation.language.length + representation.url.length;
  }
  for (const h of body.headings ?? []) {
    chars += h.label.length + h.number.length + (h.title?.length ?? 0);
  }
  for (const p of body.paragraphs ?? []) {
    chars += p.label.length + p.number.length + (p.title?.length ?? 0);
  }
  return chars;
}

/**
 * Create the in-process LRU cache of served bodies (#127, #129), shared by every
 * caller: act text is public and the same for each tenant, so this is not
 * `ctx.state`. Entries expire after {@link BODY_CACHE_TTL_MS}, and the least
 * recently used are evicted to keep retained text within
 * {@link BODY_CACHE_MAX_BYTES}. Only completed calls store via `.get()` /
 * `.set()` (no in-flight sharing), so a cold fetch runs under its own caller's
 * signal alone.
 */
function createBodyCache(): BoundedCache<ServedBody> {
  return new BoundedCache<ServedBody>({
    name: 'eurlex-content-body',
    maxBytes: BODY_CACHE_MAX_BYTES,
    ttlMs: BODY_CACHE_TTL_MS,
    sizeOf: (body) => retainedChars(body) * 2,
  });
}

/**
 * A call's result from a served body, its heading list and boundaries copied so no
 * caller shares the cached ones.
 */
function servedResult(body: ServedBody, format: ContentFormat): FetchContentResult {
  return {
    content: body.content,
    contentAvailable: true,
    format: body.pdfNotice ? 'text' : format,
    ...(body.pdfNotice ? { notice: body.pdfNotice } : {}),
    language: body.language,
    ...(body.contentOmissions ? { contentOmissions: { ...body.contentOmissions } } : {}),
    ...(body.alternativeRepresentations
      ? { alternativeRepresentations: body.alternativeRepresentations.map((r) => ({ ...r })) }
      : {}),
    ...(body.languageFallback ? { languageFallback: body.languageFallback } : {}),
    ...(body.headings ? { headings: body.headings.map((h) => ({ ...h })) } : {}),
    ...(body.boundaries ? { boundaries: [...body.boundaries] } : {}),
    ...(body.paragraphs ? { paragraphs: body.paragraphs.map((p) => ({ ...p })) } : {}),
    ...(body.rankedBoundaries
      ? { rankedBoundaries: body.rankedBoundaries.map((b) => ({ ...b })) }
      : {}),
  };
}

/**
 * AWS WAF bot-challenge signatures. `awswaf` matches the challenge.js host
 * (`token.awswaf.com`), the cookie-domain list, and the `AwsWafIntegration`
 * calls; `gokuprops` matches the per-request challenge blob. Both are
 * WAF-specific and never appear in legitimate EU legal text. Matched
 * case-insensitively against the response head.
 */
const CHALLENGE_MARKERS = ['awswaf', 'gokuprops'];

/** Bodies shorter than this (after trimming) are treated as empty/unavailable. */
const MIN_CONTENT_LENGTH = 100;

/** True when a response body carries an AWS WAF bot-challenge signature. */
function isChallengeResponse(body: string): boolean {
  const head = body.slice(0, 4096).toLowerCase();
  return CHALLENGE_MARKERS.some((marker) => head.includes(marker));
}

/** True when `bytes` is empty or decodes to whitespace only (empty HTTP 202 throttle, #278). */
function isEmptyOrWhitespaceBytes(bytes: Uint8Array): boolean {
  let hasNonAscii = false;
  for (const byte of bytes) {
    if (byte >= 0x80) {
      hasNonAscii = true;
    } else if (byte !== 0x20 && (byte < 0x09 || byte > 0x0d)) {
      return false;
    }
  }
  return !hasNonAscii || new TextDecoder().decode(bytes).trim().length === 0;
}

/**
 * Trailing `DOC_<n>` sequence number of a CELLAR part URL — the multi-part
 * stream order. Returns `+∞` for a URL without one so unnumbered links sort last
 * while keeping their relative order.
 */
function docSequence(url: string): number {
  const match = url.match(/\/DOC[_-]?(\d+)/i);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

/**
 * Parse the sibling part URLs from a CELLAR "300 Multiple Choices" index body.
 * The index is an XHTML list where each part is an `<a href="…/DOC_N">` link, so
 * the `href` attributes pointing at `/resource/` streams are the part URLs. They
 * are de-duplicated and ordered by their `DOC_<n>` sequence.
 */
function extractFormexPartUrls(indexBody: string): string[] {
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const match of indexBody.matchAll(/href="([^"]+)"/gi)) {
    const raw = match[1];
    if (!raw) continue;
    const url = raw.replace(/&amp;/g, '&');
    if (url.includes('/resource/') && !seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  }
  return urls.sort((a, b) => docSequence(a) - docSequence(b));
}

/** Where an assembled act's parts came from, as the wrapper's comment states it. */
const FORMEX_SOURCE_NOTE = {
  streams:
    'multi-part Formex 4 streams (CELLAR returned HTTP 300 Multiple Choices). Each child is one part root, in stream order.',
  package:
    'a zipped Formex 4 package (application/zip;mtype=fmx4). The first child is the package manifest, followed by each part it names, in manifest order.',
} as const;

/**
 * Combine Formex part bodies into one well-formed XML document. A multi-part act
 * has no canonical single-file form — CELLAR serves the parts as independent
 * streams behind an HTTP 300 index, or as files in a zipped package (#108): a
 * `<DOC>` notice/manifest plus the `<ACT>` body and any `<ANNEX>` parts, each its
 * own document with its own prolog. Concatenating them verbatim would yield
 * multiple prologs and roots (not parseable), so each part's prolog is stripped
 * and the roots are wrapped in one synthetic container — preserving every part
 * verbatim and in order while keeping the result a single document the caller
 * can parse for structured processing.
 */
function combineFormexParts(
  parts: readonly string[],
  source: keyof typeof FORMEX_SOURCE_NOTE,
): string {
  const children = parts.map((part) => part.replace(/^\s*<\?xml[^>]*\?>\s*/i, '').trim());
  return `<?xml version="1.0" encoding="UTF-8"?>
<!-- Assembled by eur-lex-mcp-server from ${FORMEX_SOURCE_NOTE[source]} -->
<formex-multipart parts="${parts.length}">
${children.join('\n')}
</formex-multipart>`;
}

/** The unrecoverable refusal of a WAF challenge or empty HTTP 202 throttle in place of the act text (#16, #278). */
function contentChallenge(identifier: string, throttled = false) {
  const summary = identifier.startsWith(CELLAR_WORK_NAMESPACE);
  const target = summary ? `summary ${identifier}` : `CELEX ${identifier}`;
  const identity = summary ? { workUri: identifier } : { celexNumber: identifier };
  if (throttled) {
    return serviceUnavailable(
      `CELLAR is temporarily throttling content requests for ${target} (empty HTTP 202).`,
      {
        ...identity,
        reason: 'content_challenge',
        status: 202,
        retryable: true,
        recovery: {
          hint: 'CELLAR is temporarily throttling requests (HTTP 202). Wait about a minute and call again.',
        },
      },
    );
  }
  return serviceUnavailable(
    `The EU content endpoint returned a bot-challenge interstitial instead of the text for ${target}.`,
    {
      ...identity,
      reason: 'content_challenge',
      recovery: {
        hint: 'The content host is behind a WAF/bot challenge. Retry shortly; metadata remains reachable via content_mode "metadata_only". A persistent challenge means EURLEX_CONTENT_BASE_URL points at a WAF-protected host rather than the EU Publications Office CELLAR resolver.',
      },
    },
  );
}

/**
 * Outcome of a single content-negotiation attempt. `multipart` carries the CELLAR
 * "300 Multiple Choices" index body listing the sibling Formex part URLs — only
 * the `application/xml;type=fmx4` variant ever produces it. `package` carries the
 * raw bytes of a 2xx answer to the zipped-package variant, zip or not (#108).
 * `challenge` carries `throttled: true` for an empty HTTP 202 WAF throttle (#278).
 */
type FetchOutcome =
  | { kind: 'content'; text: string }
  | { kind: 'no_representation' }
  | { kind: 'upstream_failure' }
  | { kind: 'challenge'; throttled?: boolean }
  | { kind: 'multipart'; body: string }
  | { kind: 'package'; bytes: Uint8Array };

type LanguageFetchOutcome =
  { kind: 'content'; text: string } | { kind: 'unavailable'; reason: ContentUnavailabilityReason };

const UNAVAILABILITY_PRIORITY: Record<ContentUnavailabilityReason, number> = {
  no_representation: 0,
  upstream_failure: 1,
  multipart_incomplete: 2,
};

/** Keep the most specific/actionable cause observed across variants and fallback attempts. */
function combineUnavailabilityReasons(
  left: ContentUnavailabilityReason,
  right: ContentUnavailabilityReason,
): ContentUnavailabilityReason {
  return UNAVAILABILITY_PRIORITY[right] > UNAVAILABILITY_PRIORITY[left] ? right : left;
}

export interface FetchContentResult {
  /** PDF streams advertised by CELLAR for this CELEX and effective language. */
  alternativeRepresentations?: { format: 'pdf'; language: EurLexLanguage; url: string }[];
  /**
   * Where an available `markdown` body's sections stop short of the next heading
   * (#153), read with {@link headings} against the wire HTML: the markup marking
   * the end of an act's enacting terms and the start of a consolidated text's
   * trailing notes does not survive the conversion.
   */
  boundaries?: number[];
  content: string;
  contentAvailable: boolean;
  /** Set when the body leaves something out, wherever in it that stands. */
  contentOmissions?: ContentOmissions;
  format: ContentFormat | 'text';
  /**
   * Headings of an available `markdown` body, parsed against the wire HTML it was
   * rendered from: the conversion drops the table layout that tells an act's own
   * headings from the ones it quotes (#106) and the markup that marks a case-law
   * body's sections (#117), and that HTML is not kept (#127).
   */
  headings?: ActHeading[];
  language: EurLexLanguage;
  /** Set when a language fallback occurred. */
  languageFallback?: string;
  notice?: string;
  /** Numbered paragraphs of an available case-law `markdown` body, read against wire HTML (#280). */
  paragraphs?: ActHeading[];
  /** Rank-scoped stops of an available `markdown` body, e.g. case-law footnote boundaries (#280). */
  rankedBoundaries?: RankedBoundary[];
  /** Set when contentAvailable is false. */
  unavailabilityReason?: ContentUnavailabilityReason;
}

/** The handler supplies its start time. A standalone read starts its own budget. */
interface BodyRequest {
  signal: AbortSignal;
  startedAtMs?: number;
}

/** Absolute deadline shared by all GETs, independent of the caller's cancellation. */
interface BodyRead {
  deadlineAtMs: number;
  signal: AbortSignal;
}

export class EurLexContentService {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly cache = createBodyCache();

  constructor(_config: AppConfig, _storage: StorageService, serverConfig: ServerConfig) {
    this.baseUrl = serverConfig.eurLexContentBaseUrl.replace(/\/$/, '');
    this.timeoutMs = serverConfig.sparqlQueryTimeoutMs;
  }

  private bodyRead({ signal, startedAtMs = Date.now() }: BodyRequest): BodyRead {
    signal.throwIfAborted();
    return { signal, deadlineAtMs: startedAtMs + this.timeoutMs };
  }

  /**
   * Build the CELLAR content-negotiation URL for a CELEX number.
   * Pattern: /resource/celex/{CELEX} (format + language come from request headers).
   * The segment is encoded the way SPARQL `ENCODE_FOR_URI` encodes it, `(` and `)`
   * included: CELLAR 404s the literal corrigendum path `…R(02)` and serves
   * `…R%2802%29`. `encodeURIComponent` alone leaves `!'()*` literal.
   */
  buildContentUrl(celexNumber: string): string {
    return `${this.baseUrl}/resource/celex/${encodeCelexAliasSegment(celexNumber)}`;
  }

  /**
   * Fetch CELLAR's identifiers XML notice for a CELEX number (`Accept:
   * application/xml;notice=identifiers`) on a SPARQL miss (#296). Bounded to 10 s
   * with 0 retries; confirms the returned notice lists `celexNumber`. Rethrows
   * caller cancellation (`ctx.signal.aborted`) without degrading.
   */
  async fetchIdentifiersNotice(
    celexNumber: string,
    ctx: Context,
  ): Promise<IdentifiersNoticeResult> {
    const result = await this.fetchIdentifiersNoticeUrl(this.buildContentUrl(celexNumber), ctx);
    if (result.kind !== 'found') return result;
    const target = celexNumber.toUpperCase();
    if (!result.notice.celexNumbers.some((c) => c.toUpperCase() === target)) {
      return { kind: 'not_found' };
    }
    return result;
  }

  /**
   * Fetch CELLAR's identifiers XML notice for a bare CELLAR work URI
   * (`http://publications.europa.eu/resource/cellar/{id}`) on a `work_uri` miss (#296).
   * Only bare CELLAR work URIs under the configured `baseUrl` are requested (never
   * arbitrary external URLs). Confirms the notice names the same work URI and carries
   * at least one CELEX. Rethrows caller cancellation without degrading.
   */
  async fetchIdentifiersNoticeByWorkUri(
    workUri: string,
    ctx: Context,
  ): Promise<IdentifiersNoticeResult> {
    const normalized = normalizeWorkUri(workUri);
    const id = cellarWorkId(normalized);
    if (!id) return { kind: 'not_found' };
    const result = await this.fetchIdentifiersNoticeUrl(
      `${this.baseUrl}/resource/cellar/${encodeURIComponent(id)}`,
      ctx,
    );
    if (result.kind !== 'found') return result;
    if (result.notice.workUri !== normalized || result.notice.celexNumbers.length === 0) {
      return { kind: 'not_found' };
    }
    return result;
  }

  /** Single-attempt, 10 s-bounded GET for an identifiers notice; degrades failures to `unchecked`. */
  private async fetchIdentifiersNoticeUrl(
    url: string,
    ctx: Context,
  ): Promise<IdentifiersNoticeResult> {
    let response: Response;
    let text: string;
    try {
      response = await fetch(url, {
        headers: { Accept: IDENTIFIERS_NOTICE_ACCEPT },
        signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(IDENTIFIERS_NOTICE_TIMEOUT_MS)]),
        redirect: 'follow',
      });
      text = await response.text();
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      return { kind: 'unchecked', sentence: IDENTIFIERS_NOTICE_UNCHECKED };
    }

    if (isChallengeResponse(text)) {
      return { kind: 'unchecked', sentence: IDENTIFIERS_NOTICE_UNCHECKED };
    }
    if (response.status === 404) return { kind: 'not_found' };
    if (response.status !== 200) {
      return { kind: 'unchecked', sentence: IDENTIFIERS_NOTICE_UNCHECKED };
    }

    const notice = parseIdentifiersNotice(text);
    if (!notice) return { kind: 'unchecked', sentence: IDENTIFIERS_NOTICE_UNCHECKED };
    return { kind: 'found', notice };
  }

  /**
   * Fetch the full text content of an EU act by CELEX number.
   * If the requested language is unavailable, falls back to English.
   * Returns `contentAvailable: false` with an empty string and a classified
   * unavailability reason if both attempts fail ordinarily.
   *
   * An available body is cached by CELEX, requested language, and format (#127,
   * #129), so paging it costs one fetch and one conversion; the same string is
   * served each time, so offsets measured on one page hold on the next.
   *
   * Throws ServiceUnavailable if the content host returns an AWS WAF bot-challenge
   * stub — a challenge is never reported as available content.
   */
  async fetchContent(
    celexNumber: string,
    language: EurLexLanguage,
    format: ContentFormat,
    request: BodyRequest,
  ): Promise<FetchContentResult> {
    const ctx = this.bodyRead(request);
    const key = `${celexNumber}|${language}|${format}`;
    const cached = this.cache.get(key);
    if (cached) return servedResult(cached, format);

    // `markdown` is rendered from the HTML body, so it is fetched as HTML; the
    // returned `format` still reports `markdown` and `renderBody` converts.
    const wireFormat: WireFormat = format === 'markdown' ? 'html' : format;
    const serve = async (text: string, served: EurLexLanguage, languageFallback?: string) => {
      const body = renderBody(celexNumber, text, format, served, languageFallback);
      if (body.contentOmissions) {
        const { links: alternatives } = await this.discoverPdfRepresentations(
          this.buildContentUrl(celexNumber),
          served,
          ctx,
        );
        if (alternatives.length) body.alternativeRepresentations = alternatives;
      }
      if (!ctx.signal.aborted) this.cache.set(key, body);
      return servedResult(body, format);
    };

    const primary = await this.fetchForLanguage(celexNumber, language, wireFormat, ctx);
    if (primary.kind === 'content') return serve(primary.text, language);

    // Language fallback: try English if primary language failed.
    if (language !== 'EN') {
      const fallback = await this.fetchForLanguage(celexNumber, 'EN', wireFormat, ctx);
      if (fallback.kind === 'content') {
        return serve(
          fallback.text,
          'EN',
          `Requested language ${language} unavailable; returned English content.`,
        );
      }
      return {
        content: '',
        language,
        format,
        contentAvailable: false,
        unavailabilityReason: combineUnavailabilityReasons(primary.reason, fallback.reason),
      };
    }

    return {
      content: '',
      language,
      format,
      contentAvailable: false,
      unavailabilityReason: primary.reason,
    };
  }

  /**
   * Fetch a legislation summary's page (#313), negotiated on the summary's own work URI,
   * never on an act's CELEX, in whichever of {@link SUMMARY_ACCEPT}'s types CELLAR holds
   * it. A language the summary lacks falls back to English. Throws as
   * {@link fetchContent} does on a bot-challenge page.
   */
  async fetchSummary(
    workUri: string,
    language: EurLexLanguage,
    format: ContentFormat,
    request: BodyRequest,
  ): Promise<FetchContentResult> {
    const ctx = this.bodyRead(request);
    const id = cellarWorkId(workUri);
    if (!id) throw new Error('Expected a bare CELLAR summary URI.');
    const unavailable: FetchContentResult = {
      content: '',
      contentAvailable: false,
      language,
      format,
      unavailabilityReason: 'no_representation',
    };
    if (format === 'xml') return unavailable;
    const key = `summary:${id}|${language}|${format}`;
    const cached = this.cache.get(key);
    if (cached) return servedResult(cached, format);
    const url = `${this.baseUrl}/resource/cellar/${encodeURIComponent(id)}`;
    const languages: EurLexLanguage[] = language === 'EN' ? ['EN'] : [language, 'EN'];
    for (const served of languages) {
      const outcome = await this.fetchUrl(url, SUMMARY_ACCEPT, LANGUAGE_TO_ISO_639_2[served], ctx);
      if (outcome.kind === 'challenge') throw contentChallenge(workUri, outcome.throttled);
      if (outcome.kind === 'no_representation') continue;
      if (outcome.kind !== 'content') {
        unavailable.unavailabilityReason = 'upstream_failure';
        continue;
      }
      const converted = format === 'markdown' ? convertBody(outcome.text) : undefined;
      const body: ServedBody = {
        content: converted?.markdown ?? outcome.text,
        ...(converted?.imagesNotShown
          ? { contentOmissions: { tables: 0, images: converted.imagesNotShown } }
          : {}),
        language: served,
        ...(served !== language
          ? {
              languageFallback: `Requested language ${language} unavailable; returned English content.`,
            }
          : {}),
      };
      ctx.signal.throwIfAborted();
      this.cache.set(key, body);
      return servedResult(body, format);
    }
    return unavailable;
  }

  /**
   * Resolve the formats held in languages tried after a no_representation miss (#306, #307),
   * and serve a PDF's text where a language has no other digital body. A PDF that cannot be
   * found or read leaves the miss, its verified links, and a notice, and is not cached.
   */
  async recoverFromHoldings(
    celex: string,
    workUri: string,
    language: EurLexLanguage,
    format: ContentFormat,
    holdings: ReadonlyMap<EurLexLanguage, Set<string>>,
    request: BodyRequest,
  ): Promise<FetchContentResult> {
    const ctx = this.bodyRead(request);
    ctx.deadlineAtMs = Math.min(ctx.deadlineAtMs, Date.now() + PDF_READ_TIMEOUT_MS);
    // A copy can have holdings but no CELEX alias. Negotiate on that exact work (#323).
    const id = cellarWorkId(workUri);
    const url = id ? `${this.baseUrl}/resource/cellar/${encodeURIComponent(id)}` : undefined;
    const alternatives: NonNullable<ServedBody['alternativeRepresentations']> = [];
    const notices: string[] = [];
    let candidate: { language: EurLexLanguage; items: typeof alternatives } | undefined;
    const tried: EurLexLanguage[] = language === 'EN' ? ['EN'] : [language, 'EN'];
    for (const code of tried) {
      const types = holdings.get(code);
      if (!types?.size) continue;
      const onlyPrint = [...types].every((type) => type === 'print' || type.startsWith('print_'));
      notices.push(
        `CELLAR lists ${[...types].sort().join(', ')} for ${code}${onlyPrint ? ' and no digital file' : ''}.`,
      );
      const html = types.has('html') || types.has('xhtml');
      const formex = types.has('fmx4');
      if (format === 'xml' && html) notices.push(`Try format "html" or "markdown" in ${code}.`);
      if (format !== 'xml' && formex) notices.push(`Try format "xml" in ${code}.`);
      if (![...types].some((type) => type.startsWith('pdf'))) continue;
      const { links, complete } = await this.discoverPdfRepresentations(url, code, ctx);
      alternatives.push(...links);
      if (!complete || !links.length) {
        notices.push(`The PDF listing for ${code} could not be verified in full.`);
      } else if (!candidate && !formex && !html) {
        candidate = { language: code, items: links };
      }
    }
    if (candidate && format === 'xml') {
      notices.push(
        `Try format "markdown" in ${candidate.language} for text extracted from the PDF.`,
      );
    } else if (candidate) {
      const served = candidate.language;
      const read = await readPdfText(
        candidate.items,
        { Accept: PDF_ACCEPT, 'Accept-Language': LANGUAGE_TO_ISO_639_2[served] },
        ctx.deadlineAtMs,
        ctx.signal,
        isChallengeResponse,
      );
      if (read.kind === 'content') {
        const body: ServedBody = {
          content: read.text,
          headings: [],
          alternativeRepresentations: alternatives,
          language: served,
          ...(served !== language
            ? {
                languageFallback: `Requested language ${language} unavailable; returned English content.`,
              }
            : {}),
          pdfNotice: `Text extracted from the ${served} PDF may misread columns, tables and scanned characters. Check the linked PDF for the original. ${notices.join(' ')}`,
        };
        ctx.signal.throwIfAborted();
        this.cache.set(`${celex}|${language}|${format}`, body);
        return servedResult(body, format);
      }
      notices.push(read.notice);
    }
    return {
      contentAvailable: false,
      content: '',
      format,
      language,
      unavailabilityReason: 'no_representation',
      ...(alternatives.length ? { alternativeRepresentations: alternatives } : {}),
      ...(notices.length ? { notice: notices.join(' ') } : {}),
    };
  }

  /** Read negotiated PDF locations, never PDF bytes; optional discovery has one three-second budget. */
  private async discoverPdfRepresentations(
    url: string | undefined,
    language: EurLexLanguage,
    ctx: BodyRead,
  ): Promise<{ links: NonNullable<ServedBody['alternativeRepresentations']>; complete: boolean }> {
    ctx.signal.throwIfAborted();
    const remainingMs = ctx.deadlineAtMs - Date.now();
    if (!url || remainingMs <= 0) return { links: [], complete: false };
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(Math.min(3_000, remainingMs))]);
    let response: Response;
    let indexBody: string | undefined;
    try {
      response = await fetch(url, {
        headers: { Accept: PDF_ACCEPT, 'Accept-Language': LANGUAGE_TO_ISO_639_2[language] },
        signal,
        // Validate the advertised item before reading any PDF bytes.
        redirect: 'manual',
      });
      if (response.status === 300) {
        indexBody = await response.text();
      } else {
        await response.body?.cancel();
      }
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      return { links: [], complete: false };
    }
    let urls: string[] = [];
    let complete = true;
    if (indexBody !== undefined) {
      const index = parse(indexBody);
      const items = index.querySelectorAll('li[title="item"]');
      urls = items
        .flatMap((item) => {
          const name = item.querySelector('li[title="stream_name"]')?.text;
          const url = item.querySelector('a')?.getAttribute('href');
          const order = Number(item.querySelector('li[title="stream_order"]')?.text);
          return name?.toLowerCase().endsWith('.pdf') && url
            ? [{ url, order: Number.isFinite(order) ? order : docSequence(url) }]
            : [];
        })
        .sort((a, b) => a.order - b.order)
        .map((item) => item.url);
      complete = urls.length === items.length;
    } else if (response.status === 303) {
      const location = response.headers.get('location');
      if (location) urls = [location];
    } else if (response.ok && response.headers.get('content-type')?.startsWith('application/pdf')) {
      urls = [response.url];
    }
    const links = [...new Set(urls)]
      .filter(isPdfItem)
      .map((url) => ({ format: 'pdf' as const, language, url }));
    return { links, complete: complete && links.length === urls.length };
  }

  /**
   * Resolve content for one language by trying each `Accept` variant for the
   * format, then, for xml whose Formex variant answered 404, the zipped package
   * (#108). Returns the first non-empty body, or a classified unavailable result
   * when none of the variants yield content (so the caller can fall back to
   * English). Throws when a primary variant — the package request included —
   * returns a bot-challenge stub.
   */
  private async fetchForLanguage(
    celexNumber: string,
    language: EurLexLanguage,
    format: WireFormat,
    ctx: BodyRead,
  ): Promise<LanguageFetchOutcome> {
    const isoLanguage = LANGUAGE_TO_ISO_639_2[language];

    const url = this.buildContentUrl(celexNumber);
    let reason: ContentUnavailabilityReason = 'no_representation';
    for (const accept of ACCEPT_BY_FORMAT[format]) {
      const outcome = await this.fetchUrl(url, accept, isoLanguage, ctx);
      if (outcome.kind === 'challenge') throw contentChallenge(celexNumber, outcome.throttled);
      // A 300 (multi-part Formex, xml path only): follow the sibling part
      // references and assemble the full act. Assembly is best-effort for
      // ordinary part failures, except an empty HTTP 202 throttle which fails
      // immediately so the caller does not fall back to another variant or English (#278).
      if (outcome.kind === 'multipart') {
        const assembled = await this.assembleFormexParts(outcome.body, accept, isoLanguage, ctx);
        if (assembled.kind === 'throttled') throw contentChallenge(celexNumber, true);
        if (assembled.kind === 'content') return assembled;
        reason = combineUnavailabilityReasons(reason, 'multipart_incomplete');
        continue;
      }
      if (outcome.kind === 'content') return outcome;
      if (outcome.kind === 'upstream_failure') {
        reason = combineUnavailabilityReasons(reason, 'upstream_failure');
      }
    }
    if (format !== 'xml' || reason !== 'no_representation') return { kind: 'unavailable', reason };

    // Every Formex variant answered 404: the act may exist only as a zipped
    // package (#108). Its assembly is best-effort like the 300 path's.
    const outcome = await this.fetchUrl(url, FORMEX_PACKAGE_ACCEPT, isoLanguage, ctx);
    switch (outcome.kind) {
      case 'challenge':
        throw contentChallenge(celexNumber, outcome.throttled);
      case 'package': {
        const parts = readFormexPackage(outcome.bytes);
        if (!parts) return { kind: 'unavailable', reason: 'multipart_incomplete' };
        return {
          kind: 'content',
          text: parts.length === 1 ? (parts[0] as string) : combineFormexParts(parts, 'package'),
        };
      }
      case 'no_representation':
      case 'upstream_failure':
        return { kind: 'unavailable', reason: outcome.kind };
      default:
        // A 300 index answering the package request: a representation, not one to read.
        return { kind: 'unavailable', reason: 'multipart_incomplete' };
    }
  }

  /**
   * Single content-negotiation GET for one URL / `Accept` / `Accept-Language`.
   * A 300 (Multiple Choices — multi-part Formex, xml path only) resolves to
   * `multipart` carrying the index body. A 2xx answer to the zipped-package
   * variant resolves to `package` carrying its bytes, read as bytes rather than
   * text, unless its head carries a WAF challenge (#108). A 404 or short body
   * resolves to `no_representation`; other non-2xx and exhausted network failures
   * resolve to `upstream_failure`, so callers can try the next variant or
   * language. A WAF challenge body resolves to `challenge`. The retry ladder
   * gets only the remaining body budget (#316), including response consumption
   * and backoff. Caller cancellation still propagates as `RequestCancelled`.
   */
  private fetchUrl(
    url: string,
    accept: string,
    isoLanguage: string,
    ctx: BodyRead,
  ): Promise<FetchOutcome> {
    if (ctx.signal.aborted) return Promise.reject(ctx.signal.reason);
    const deadlineMs = ctx.deadlineAtMs - Date.now();
    if (deadlineMs <= 0) return Promise.resolve({ kind: 'upstream_failure' });
    return withRetry(
      async ({ signal, remainingMs }): Promise<FetchOutcome> => {
        if (remainingMs <= 0) return { kind: 'upstream_failure' };
        const response = await fetch(url, {
          headers: { Accept: accept, 'Accept-Language': isoLanguage },
          signal,
          redirect: 'follow',
        });

        if (accept === FORMEX_PACKAGE_ACCEPT && response.ok) {
          const bytes = new Uint8Array(await response.arrayBuffer());
          if (response.status === 202 && isEmptyOrWhitespaceBytes(bytes)) {
            return { kind: 'challenge', throttled: true };
          }
          const head = new TextDecoder().decode(bytes.subarray(0, 4096));
          return isChallengeResponse(head) ? { kind: 'challenge' } : { kind: 'package', bytes };
        }
        const text = await response.text();
        if (response.status === 202 && text.trim().length === 0) {
          return { kind: 'challenge', throttled: true };
        }
        if (isChallengeResponse(text)) return { kind: 'challenge' };
        if (response.status === 300) return { kind: 'multipart', body: text };
        if (response.status === 404) return { kind: 'no_representation' };
        if (!response.ok) return { kind: 'upstream_failure' };

        if (text.trim().length < MIN_CONTENT_LENGTH) return { kind: 'no_representation' };
        return { kind: 'content', text };
      },
      {
        operation: 'EurLexContentService.fetchUrl',
        deadlineMs,
        baseDelayMs: 1000,
        maxRetries: 2,
        signal: ctx.signal,
      },
    ).catch((error: unknown): FetchOutcome => {
      if (ctx.signal.aborted) throw error;
      return { kind: 'upstream_failure' };
    });
  }

  /**
   * Reconstruct a multi-part Formex act from a CELLAR "300 Multiple Choices"
   * index. Discovers the sibling part URLs, fetches each with the same Formex
   * `Accept`/`Accept-Language` used for the act, and concatenates them in stream
   * order. An empty HTTP 202 throttle on any sibling part returns `throttled` so
   * the caller fails immediately with `content_challenge` (#278); any other
   * incomplete part (including an HTML-body WAF page) returns `incomplete` so
   * the caller falls back to `multipart_incomplete`.
   */
  private async assembleFormexParts(
    indexBody: string,
    accept: string,
    isoLanguage: string,
    ctx: BodyRead,
  ): Promise<{ kind: 'content'; text: string } | { kind: 'throttled' } | { kind: 'incomplete' }> {
    const partUrls = extractFormexPartUrls(indexBody);
    if (partUrls.length === 0) return { kind: 'incomplete' };

    const outcomes = await Promise.all(
      partUrls.map((partUrl) => this.fetchUrl(partUrl, accept, isoLanguage, ctx)),
    );
    for (const outcome of outcomes) {
      if (outcome.kind === 'challenge' && outcome.throttled) return { kind: 'throttled' };
    }
    const parts: string[] = [];
    for (const outcome of outcomes) {
      if (outcome.kind !== 'content') return { kind: 'incomplete' };
      parts.push(outcome.text);
    }
    return { kind: 'content', text: combineFormexParts(parts, 'streams') };
  }
}

// --- Init/accessor pattern ---

let _service: EurLexContentService | undefined;

export function initEurLexContentService(
  config: AppConfig,
  storage: StorageService,
  serverConfig: ServerConfig,
): void {
  _service = new EurLexContentService(config, storage, serverConfig);
}

export function getEurLexContentService(): EurLexContentService {
  if (!_service) {
    throw new Error(
      'EurLexContentService not initialized — call initEurLexContentService() in setup()',
    );
  }
  return _service;
}
