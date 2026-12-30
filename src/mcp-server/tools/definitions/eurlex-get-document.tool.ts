/**
 * @fileoverview eurlex_get_document — Fetch metadata and full text of an EU act by CELEX number.
 * @module mcp-server/tools/definitions/eurlex-get-document
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { enumInput } from '@/mcp-server/tools/enum-input.js';
import {
  clampLimit,
  limitClampEnrichment,
  limitClampTrailer,
} from '@/mcp-server/tools/limit-clamp.js';
import { renderNoticeBlockquote } from '@/mcp-server/tools/markdown-render.js';
import { withTimeoutAlternative } from '@/mcp-server/tools/timeout-alternative.js';
import {
  actCitationQuery,
  type DateAmendment,
  type DateOfEffect,
  type Deadline,
  dateAmendmentsQuery,
  EFFECT_TYPE_VALUES,
  fetchUnmergedAmendments,
  isActCitationPartial,
  readActCitation,
  readDateAmendments,
  type UnmergedAmendmentsResult,
} from '@/services/cellar-sparql/act-citation.js';
import {
  CASE_LAW_FACTS,
  type CaseLawFacts,
  fetchCaseLawFacts,
} from '@/services/cellar-sparql/case-law-facts.js';
import {
  canonicalEurovocConceptUri,
  ENG_LANGUAGE_URI,
  EUROVOC_CONCEPT_NAMESPACE,
  LANGUAGE_AUTHORITY_URI,
  parseCaseLawTitle,
  resolveResourceTypeLabels,
} from '@/services/cellar-sparql/cdm-labels.js';
import {
  BEST_EFFORT_READ_TIMEOUT_MS,
  isDegradableCellarError,
  SOURCE_CELEX_MAX_LENGTH,
  SOURCE_WORK_URI_MAX_LENGTH,
} from '@/services/cellar-sparql/cellar-read.js';
import {
  CellarSparqlService,
  getCellarSparqlService,
} from '@/services/cellar-sparql/cellar-sparql-service.js';
import { consolidationFields } from '@/services/cellar-sparql/consolidation-fields.js';
import {
  type CorrigendaRead,
  type Corrigendum,
  fetchCorrigenda,
} from '@/services/cellar-sparql/corrigenda.js';
import {
  CELEX_ALIAS_NAMESPACE,
  CELEX_PATTERN,
  CONS_TEXT_RESOURCE_TYPE_URI,
  celexLiteral,
  celexOfAliasUri,
  decodeCelexAlias,
  deriveCelexFromEli,
  eliMatchesNotice,
  isSafeSparqlIri,
  normalizeCelex,
  normalizeEli,
  normalizeWorkUri,
  resolveEliToWork,
} from '@/services/cellar-sparql/eli-resolution.js';
import {
  celexMissError,
  findHeldCelex,
  type HeldCelex,
} from '@/services/cellar-sparql/held-celex.js';
import { INCOMPLETE_WORK } from '@/services/cellar-sparql/incomplete-works.js';
import {
  fetchLegislationSummaries,
  type LegislationSummary,
  readSummaryMetadata,
  SUMMARY_TYPE,
} from '@/services/cellar-sparql/legislation-summaries.js';
import {
  fetchLegislativeProcedures,
  type LegislativeProcedure,
  PROCEDURE_STATUS_VALUES,
} from '@/services/cellar-sparql/legislative-procedures.js';
import {
  PROPOSES_AMENDMENT,
  proposalNotice,
} from '@/services/cellar-sparql/proposed-amendments.js';
import {
  type ConsolidationContext,
  findConsolidation,
  isConsolidatedCelex,
} from '@/services/cellar-sparql/relation-traversal.js';
import {
  cellarDate,
  UNDATED_PLACEHOLDER,
  UNDATED_PLACEHOLDERS,
} from '@/services/cellar-sparql/sort-window.js';
import type { SparqlBinding } from '@/services/cellar-sparql/types.js';
import {
  readVoidingRulings,
  type SetAsideVoidingRuling,
  VOIDING_RULINGS_SELECT,
  type VoidingRuling,
  type VoidingRulings,
  voidingRulingFields,
  voidingRulingsPattern,
} from '@/services/cellar-sparql/voiding-rulings.js';
import { fetchWorkAgents } from '@/services/cellar-sparql/work-agents.js';
import {
  describeOwner,
  isCellarWorkUri,
  namesBelowWork,
  otherOwnerNotice,
  resolveWorkOwners,
  type WorkOwner,
} from '@/services/cellar-sparql/work-owner.js';
import {
  PARTIAL_METADATA_NOTICE,
  resolveCelexViaNotice,
  resolveRequestedCelex,
  verifyNoticeWork,
} from '@/services/cellar-sparql/work-resolution.js';
import {
  type ActHeading,
  collapseRecitals,
  type DuplicateSelectionMatch,
  extractSections,
  isCaseLawCelex,
  MAX_SELECTION_RANGE,
  outermostSections,
  overlappingDeletedActs,
  parseFormexDeletedSpans,
  readDocumentStructure,
  readSelectorString,
  type SectionSelectors,
  type SelectedSection,
} from '@/services/eurlex-content/act-structure.js';
import {
  type ContentFormat,
  type ContentOmissions,
  type ContentUnavailabilityReason,
  EURLEX_LANGUAGE_BY_AUTHORITY_CODE,
  EURLEX_LANGUAGES,
  type EurLexLanguage,
  getEurLexContentService,
  LANGUAGE_TO_ISO_639_2,
  normalizeLanguageCode,
} from '@/services/eurlex-content/eurlex-content-service.js';
import { codePointBoundary } from '@/utils/code-point-boundary.js';

/**
 * Default character window returned for body content in "paged" mode — bounds a
 * single call while keeping small acts whole. The tail of a larger act is never
 * lost: page forward with `offset`.
 */
const DEFAULT_CONTENT_LIMIT = 25_000;

/** Hard ceiling on any one body window, including an oversized "full" request. */
const MAX_CONTENT_LIMIT = 100_000;

/** Contiguous windows for both acts and editorial summaries. Even a one-unit page must advance. */
function contentWindow(full: string, requestedOffset: number, limit: number) {
  const start = Math.min(requestedOffset, full.length);
  const offset = codePointBoundary(full, start);
  const end = codePointBoundary(full, offset + limit);
  const windowText = full.slice(offset, end === offset ? offset + 2 : end);
  const reason = end === offset ? ' despite limit=1' : '';
  const notice =
    offset !== start || end === offset
      ? `To keep the first character whole, the window starts at offset=${offset} and includes both UTF-16 units${reason}.`
      : undefined;
  return { offset, windowText, notice };
}

/** The `resolve`, `format`, and `content_mode` members. */
const RESOLVE_MODES = ['as_requested', 'current_consolidated'] as const;
const CONTENT_FORMATS = ['html', 'xml', 'markdown'] as const;
const CONTENT_MODES = ['metadata_only', 'paged', 'full'] as const;

/** Case-insensitive pattern derived from the canonical supported-language list. */
const EURLEX_LANGUAGE_PATTERN = new RegExp(
  `^(?:${EURLEX_LANGUAGES.map((code) =>
    [...code].map((letter) => `[${letter}${letter.toLowerCase()}]`).join(''),
  ).join('|')})$`,
);

/**
 * Object schema for `select`, kept as one source of truth so `SELECT_FIELDS`,
 * `SELECT_KEYS`, `SELECT_STRING_FIELDS`, and the unknown-key rejection message derive
 * from it automatically (#275) while `tools/list` stays unchanged.
 */
const SELECT_OBJECT_SCHEMA = z.object({
  articles: z
    .string()
    .optional()
    .describe(
      'Article numbers and ranges, e.g. "1,5-7", whole articles for pinpoints such as "Art. 6(1)" or "6(1), point (f)", or inserted forms in neutral ("21a", "325az") or printed ("21 bis", "21.o-A", "21 a") form.',
    ),
  chapters: z
    .string()
    .optional()
    .describe(
      'Chapter numbers and ranges, Roman or Arabic, e.g. "I-III", "1,4", or lettered/inserted forms such as "5a" or "1 BIS". A pinpoint such as "III, Section 2" returns the whole chapter.',
    ),
  recitals: z.string().optional().describe('Recital numbers and ranges, e.g. "(47),48-50".'),
  annexes: z
    .string()
    .optional()
    .describe(
      'Annex numbers, letters or ranges, e.g. "I,II" or "IIIA". A pinpoint such as "III, point 4" returns the whole annex. "ANNEX" alone (any case, or the served language\'s annex word, e.g. "Anhang") selects an act\'s lone unnumbered annex; on an act whose annexes are numbered it misses, and the notice names their numbers.',
    ),
  headings: z
    .string()
    .optional()
    .describe(
      'One-based outline heading positions, e.g. "2" or "1–4", for case law and marked HTML or Markdown documents such as guidelines and communications. A section runs to the next heading of the same or a broader level, an annex, the operative part, or the notes.',
    ),
  operative_part: z
    .boolean()
    .optional()
    .describe(
      'Case law: true to return a judgment\'s or order\'s operative part (the ruling) to the end of the body: from its opening words ("On those grounds, …") in a modern body, from the "Operative part" section in a legacy one.',
    ),
  paragraphs: z
    .string()
    .optional()
    .describe(
      'Paragraph numbers and ascending ranges, e.g. "14-16,85", for anchored case law or a single consecutive run from 1 in HTML or Markdown guidelines and similar documents. A paragraph stops at the next paragraph, heading, operative part or notes.',
    ),
});

/** Canonical `select` object keys in advertised order, derived from {@link SELECT_OBJECT_SCHEMA}. */
const SELECT_FIELDS = Object.keys(SELECT_OBJECT_SCHEMA.shape);
const SELECT_FIELD_SET = new Set(SELECT_FIELDS);
const SELECT_STRING_FIELDS = new Set(
  Object.entries(SELECT_OBJECT_SCHEMA.shape)
    .filter(([, fieldSchema]) => fieldSchema.unwrap() instanceof z.ZodString)
    .map(([key]) => key),
);

/** Singular aliases mapped to canonical plural fields when present in {@link SELECT_OBJECT_SCHEMA}. */
const SELECT_SINGULAR_ALIASES: Readonly<Record<string, string>> = {
  article: 'articles',
  chapter: 'chapters',
  recital: 'recitals',
  annex: 'annexes',
  heading: 'headings',
  paragraph: 'paragraphs',
};

/**
 * The select field a key names once case-folded — `-` and `_` dropped, lower-cased —
 * as itself or in the singular (#195, #275): `article`, `Articles`, and `operative-part`
 * name `articles`, `articles`, and `operative_part`.
 */
const SELECT_KEYS = new Map<string, string>([
  ...SELECT_FIELDS.map((field) => [field.replaceAll(/[-_]/g, '').toLowerCase(), field] as const),
  ...Object.entries(SELECT_SINGULAR_ALIASES).filter(([, field]) => SELECT_FIELD_SET.has(field)),
]);

/**
 * Join the items of a list naming sections of one `field` with commas. A bare number
 * after an item that can end in a sub-unit takes the field's kind word, since each item
 * is a section of its own: `["III, point 4", "5"]` names Annexes III and V, where the
 * string "III, point 4, 5" names two points of Annex III. A blank item names nothing and
 * is left out.
 */
function joinSelectItems(items: readonly unknown[], field: string | undefined): string {
  const word = Object.entries(SELECT_SINGULAR_ALIASES).find(([, name]) => name === field)?.[0];
  return items
    .filter((item) => String(item).replaceAll(',', '').trim() !== '')
    .map((item, i, named) =>
      word &&
      /^\s*(?:\d|[IVXLCDM]+(?!\p{L}))/iu.test(String(item)) &&
      /\S[\s(.]/.test(String(named[i - 1] ?? ''))
        ? `${word} ${item}`
        : item,
    )
    .join(',');
}

/**
 * A select object as the schema reads it (#195): a key naming a field it does not
 * spell (`article`, `Articles`) renamed to that field when the field is absent and
 * no other key claims it, and a list of strings or safe integers in a comma-separated
 * field joined with commas (`["1", 5]` as `"1,5"`, `[]` as `""`). Any other key
 * (unknown or colliding) or value is kept as sent so {@link readSelect} or the schema
 * can reject or repair it.
 */
function normalizeSelectObject(select: object): Record<string, unknown> {
  const entries = Object.entries(select);
  const keys = new Set(entries.map(([key]) => key));
  const claims = new Map<string, string[]>();
  for (const [key] of entries) {
    const field = SELECT_KEYS.get(key.replaceAll(/[-_]/g, '').toLowerCase());
    if (field && !keys.has(field)) claims.set(field, [...(claims.get(field) ?? []), key]);
  }
  const renamed = new Map<string, string>();
  for (const [field, [key, ...rest]] of claims) {
    if (key && rest.length === 0) renamed.set(key, field);
  }
  return Object.fromEntries(
    entries.map(([key, value]) => {
      const name = renamed.get(key) ?? key;
      const joins =
        SELECT_STRING_FIELDS.has(name) &&
        Array.isArray(value) &&
        value.every((item) => typeof item === 'string' || Number.isSafeInteger(item));
      return [name, joins ? joinSelectItems(value, name) : value];
    }),
  );
}

/**
 * Read a `select` sent as a list of section names (#268) through {@link readSelectorString}:
 * every item must be a non-blank string with at least one non-comma character; tries
 * comma-joined first (so a kind word in the first item covers bare numbers in later items),
 * then item by item, merging repeated fields with commas only when every item parses.
 */
function readSelectorArray(items: unknown[]): SectionSelectors | undefined {
  if (items.length === 0) return undefined;
  const strings: string[] = [];
  for (const item of items) {
    if (typeof item !== 'string' || item.replaceAll(',', '').trim() === '') return undefined;
    strings.push(item);
  }
  const [field] = Object.keys(readSelectorString(strings[0] ?? '') ?? {});
  const joined = readSelectorString(joinSelectItems(strings, field));
  if (joined) return joined;
  const merged: Record<string, string> = {};
  for (const item of strings) {
    const parsed = readSelectorString(item);
    if (!parsed) return undefined;
    for (const [field, numbers] of Object.entries(parsed)) {
      if (typeof numbers !== 'string') continue;
      merged[field] = merged[field] ? `${merged[field]},${numbers}` : numbers;
    }
  }
  return Object.keys(merged).length > 0 ? (merged as SectionSelectors) : undefined;
}

/**
 * True when a normalized `select` object (whose keys are all known) names no section:
 * empty object, blank/comma-only strings, empty lists (already joined to `""`), or
 * `operative_part: false`. Non-string values on string fields (e.g. integers for repair,
 * invalid arrays) and non-boolean values on `operative_part` return false so repair and
 * Zod type errors stay intact (#275).
 */
function isBlankSelectObject(select: Record<string, unknown>): boolean {
  for (const [key, fieldVal] of Object.entries(select)) {
    if (fieldVal === undefined) continue;
    if (SELECT_STRING_FIELDS.has(key)) {
      if (typeof fieldVal !== 'string' || fieldVal.replaceAll(',', '').trim() !== '') return false;
      continue;
    }
    if (fieldVal !== false) return false;
  }
  return true;
}

/** Error message for unknown or colliding keys inside `select` (#275). */
function selectKeyError(rejectedKeys: string[]): string {
  const unknown: string[] = [];
  const conflicting: string[] = [];
  for (const key of rejectedKeys) {
    if (SELECT_KEYS.has(key.replaceAll(/[-_]/g, '').toLowerCase())) {
      conflicting.push(`select.${key}`);
    } else {
      unknown.push(`select.${key}`);
    }
  }
  const parts: string[] = [];
  if (unknown.length > 0) {
    parts.push(`Unknown key${unknown.length === 1 ? '' : 's'} ${unknown.join(', ')}.`);
  }
  if (conflicting.length > 0) {
    parts.push(
      `Conflicting key${conflicting.length === 1 ? '' : 's'} ${conflicting.join(', ')} (send each select field once).`,
    );
  }
  parts.push(`select accepts: ${SELECT_FIELDS.join(', ')}.`);
  if (rejectedKeys.some((key) => /^sections?$/i.test(key))) {
    parts.push(
      'Sections cannot be selected directly — call with outline: true to get each section\'s offset, then page with content_mode "paged" and offset.',
    );
  }
  return parts.join(' ');
}

/**
 * The select value the schema reads (#195, #268, #275): an object normalized by
 * {@link normalizeSelectObject} (rejecting unknown or colliding keys via a custom issue
 * and collapsing blank objects to `undefined` so the call serves a normal page), a
 * non-empty list of section names ({@link readSelectorArray}), and a string read by its
 * kind words ({@link readSelectorString}) unless it opens `{` or `[`, which the
 * framework's JSON repair reads. Any other value raises the issue the object schema
 * raises for it, from here: an issue raised inside the transform leaves the framework
 * reading the value as sent ("Send select as an object, not a string."), where the
 * object's own issue, below a transform, would only be restated.
 */
function readSelect(value: unknown, ctx: z.core.$RefinementCtx): unknown {
  if (value === undefined) return value;
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const normalized = normalizeSelectObject(value);
    const rejectedKeys = Object.keys(normalized).filter((key) => !SELECT_FIELD_SET.has(key));
    if (rejectedKeys.length > 0) {
      ctx.addIssue({ code: 'custom', message: selectKeyError(rejectedKeys) });
      return z.NEVER;
    }
    if (isBlankSelectObject(normalized)) return undefined;
    return normalized;
  }
  if (Array.isArray(value)) {
    const selectors = readSelectorArray(value);
    if (selectors) return selectors;
  }
  if (typeof value === 'string') {
    const trimmed = value.trimStart();
    if (trimmed.startsWith('{')) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        // Invalid JSON falls through to invalid_type below.
      }
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const normalized = normalizeSelectObject(parsed);
        const rejectedKeys = Object.keys(normalized).filter((key) => !SELECT_FIELD_SET.has(key));
        if (rejectedKeys.length > 0) {
          ctx.addIssue({ code: 'custom', message: selectKeyError(rejectedKeys) });
          return z.NEVER;
        }
      }
    } else if (!trimmed.startsWith('[')) {
      const selectors = readSelectorString(value);
      if (selectors) return selectors;
    }
  }
  ctx.addIssue({ expected: 'object', code: 'invalid_type', input: value });
  return value;
}

/**
 * `schema` read through {@link readSelect}, advertised in `tools/list` as `schema`
 * byte for byte: a `z.preprocess`, with `schema`'s description reported as the
 * wrapper's own for the definition linter, as {@link enumInput} does.
 */
function selectInput<S extends z.ZodType>(schema: S) {
  return Object.defineProperty(z.preprocess(readSelect, schema), 'description', {
    value: schema.description,
  });
}

/**
 * Present HTML/XML source as literal text without allowing source-owned tildes
 * to close the surrounding CommonMark fence.
 */
function formatLiteralSource(content: string, format: 'html' | 'xml' | 'text'): string {
  let longestTildeRun = 0;
  for (const run of content.matchAll(/~+/g)) {
    longestTildeRun = Math.max(longestTildeRun, run[0].length);
  }
  const fence = '~'.repeat(Math.max(3, longestTildeRun + 1));
  const closingSeparator = content.endsWith('\n') ? '' : '\n';
  return `${fence}${format}\n${content}${closingSeparator}${fence}`;
}

/**
 * Per-dimension row cap for the multi-valued metadata queries (authors, legal
 * bases, EuroVoc subjects). Each dimension is fetched in its own query — never a
 * cross-product — so this bounds a single dimension in isolation, comfortably
 * above any real act (a handful of authors, a dozen legal bases, ~20 subjects).
 * The service caps further if MAX_SPARQL_RESULTS is lower.
 */
const META_DIMENSION_LIMIT = 100;

/** CELLAR's end-of-validity value for an act with no end date. */
const OPEN_ENDED_VALIDITY = '9999-12-31';

/** CELLAR's values for no date, as describes name them: `1001-01-01, 1002-02-02`. */
const NO_DATE_VALUES = UNDATED_PLACEHOLDERS.join(', ');

const LIST = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' });

/**
 * The notice for what an available body leaves out: tables the source replaces with
 * placeholders, embedded images Markdown only marks (#255), or both.
 */
function contentOmissionNotice({ tables, images }: ContentOmissions): string {
  const omitted = [
    tables
      ? `The source body omits ${tables} table(s), represented by table placeholders.`
      : undefined,
    images
      ? `The Markdown body leaves out ${images} embedded image(s), such as formulas and figures, each marked "image not shown" where it stood.`
      : undefined,
  ].filter(Boolean);
  const missing = LIST.format([...(tables ? ['tables'] : []), ...(images ? ['images'] : [])]);
  const count = omitted.length > 1 ? 'These counts cover' : 'This count covers';
  return `${omitted.join(' ')} ${count} the full source, including sections outside this view; pagination does not recover those ${missing}. Consult an alternative representation where available.`;
}

/**
 * The notice for the amending acts that changed an article setting a listed date of
 * effect (#188), each named by CELEX with its articles. CELLAR may not have moved the
 * dates since, so it points to the current consolidated version (`currentCelex`) and,
 * for an amendment that version does not merge yet or when there is none, the
 * amending act.
 */
function dateAmendmentNotice(
  amendments: DateAmendment[],
  fields: string,
  currentCelex?: string,
): string {
  const named = amendments.map(
    ({ celex, articles }) =>
      `${celex} (${articles.length === 1 ? 'Article' : 'Articles'} ${LIST.format(articles)})`,
  );
  const several = amendments.length > 1;
  const articleCount = new Set(amendments.flatMap((a) => a.articles)).size;
  const amendingActs = several ? 'the amending acts' : 'the amending act';
  const confirm = currentCelex
    ? `confirm them in the current consolidated version, ${currentCelex} (current_consolidated_celex), or, for an amendment it does not merge yet, in ${amendingActs}.`
    : `confirm them in ${amendingActs}.`;
  return `${several ? 'Amending acts' : 'An amending act'} changed ${articleCount === 1 ? 'an article' : 'articles'} setting dates listed in ${fields}: ${LIST.format(named)}. CELLAR may not have updated those dates; ${confirm}`;
}

/**
 * The notice for amending acts dated after `consolidatedAsOf` that CELLAR records on the
 * base act but the current consolidated version (`currentCelex`) does not merge yet
 * (#217), or an unchecked disclosure when CELLAR failed to answer the check.
 */
function unmergedAmendmentNotice(
  check: UnmergedAmendmentsResult,
  currentCelex: string,
  consolidatedAsOf: string,
  baseCelex?: string,
): string | undefined {
  if (check.kind === 'unchecked') {
    const target = baseCelex ? ` on ${baseCelex}` : '';
    return `CELLAR did not answer whether later amending acts remain unmerged in ${currentCelex} (as of ${consolidatedAsOf}); check eurlex_get_relations${target} with relation_types ["amended_by"] or retry.`;
  }
  const { amendments } = check;
  if (amendments.length === 0) return;
  const named = amendments.map(
    ({ celex, date, status }) =>
      `${celex} (${date}, ${status === 'in_force' ? 'in force' : 'pending'})`,
  );
  const several = amendments.length > 1;
  const anyInForce = amendments.some((a) => a.status === 'in_force');
  const action = anyInForce ? 'to verify current wording' : 'for upcoming changes';
  return `Consolidated version ${currentCelex} (as of ${consolidatedAsOf}) does not merge ${several ? 'later amending acts' : 'a later amending act'}: ${LIST.format(named)}. Fetch ${several ? 'the amending acts' : 'the amending act'} ${action}.`;
}

/**
 * The notice for the corrigenda of `celex` (#242): each corrigendum whose languages
 * include `language` — the language served after any English fallback, or the one
 * requested when no body was served (content_mode "metadata_only", or a body miss) —
 * or, when CELLAR did not answer the read, that corrigenda is left out. None when no
 * corrigendum corrects that language. Its advice points at the wording served only
 * when `bodyServed`.
 */
function corrigendaNotice(
  read: CorrigendaRead,
  celex: string,
  language: EurLexLanguage,
  bodyServed: boolean,
): string | undefined {
  if (read.kind === 'unread') {
    return `The corrigenda correcting ${celex} could not be read from CELLAR, so corrigenda is left out; retry, or list them with eurlex_get_relations and relation_types ["corrected_by"].`;
  }
  const named = read.corrigenda
    .filter((corrigendum) => corrigendum.languages.includes(language))
    .map((corrigendum) => corrigendum.celex_number);
  if (named.length === 0) return;
  const [lead, pronoun, wordingCorrected] =
    named.length === 1
      ? [`Corrigendum ${named[0]} corrects`, 'it', 'the wording it corrects']
      : [`Corrigenda ${LIST.format(named)} correct`, 'them', 'the wording they correct'];
  const when = bodyServed
    ? `before relying on ${wordingCorrected}`
    : "alongside that version's text";
  return `${lead} the ${language} version of this act; read ${pronoun} with eurlex_get_document ${when}.`;
}

/**
 * The notice for the rulings CELLAR records against `act` (#256, #265), each with the
 * provisions recorded as voided and any appellate rulings that set an annulling ruling
 * aside. A ruling with no provision recorded is said to have none, since its scope is
 * then unknown: the whole act or part of it.
 */
function voidingNotice(rulings: VoidingRulings, act: string): string | undefined {
  const describe = ({ ruling, provisions, setAsideBy }: VoidingRuling) => {
    const provisionText =
      provisions.length === 0
        ? 'no provision recorded'
        : `${provisions.length === 1 ? 'provision' : 'provisions'} ${provisions.join(', ')}`;
    const setAsideText =
      setAsideBy && setAsideBy.length > 0
        ? `; set aside on appeal by ${LIST.format(setAsideBy)}`
        : '';
    return `${ruling} (${provisionText}${setAsideText})`;
  };
  const { declared_void_by: annulling = [], declared_invalid_by: invalidating = [] } = rulings;
  const count = annulling.length + invalidating.length;
  if (count === 0) return;
  const outcomes = [
    annulling.length > 0 ? `annulled by ${LIST.format(annulling.map(describe))}` : undefined,
    invalidating.length > 0
      ? `declared invalid by ${LIST.format(invalidating.map(describe))}`
      : undefined,
  ].filter(Boolean);
  const [those, their] = count === 1 ? ['that ruling', 'its'] : ['those rulings', 'their'];
  const appellateCount = new Set(annulling.flatMap((entry) => entry.setAsideBy ?? [])).size;
  if (appellateCount > 0) {
    const appellate = appellateCount === 1 ? 'the appellate ruling' : 'the appellate rulings';
    return `CELLAR records ${act} as ${outcomes.join(', and ')}. Read ${those} and ${appellate} before relying on the act, whatever in_force says: their text settles what is void, whether the set-aside leaves the act standing, and whether any effects are limited in time.`;
  }
  return `CELLAR records ${act} as ${outcomes.join(', and ')}. Read ${those} before relying on the act, whatever in_force says: ${their} text settles what is void and whether the effects are limited in time.`;
}

/** Sparse national-measure citation facts retain CELLAR's lexical strings. */
const NationalMeasureSchema = z.object({
  journal: z.string().optional().describe('National official journal name; absent if unrecorded.'),
  number: z
    .string()
    .optional()
    .describe('Official journal issue number, verbatim; absent if unrecorded.'),
  pages: z
    .string()
    .optional()
    .describe('Official journal pages (leading zeroes kept); absent if unrecorded.'),
  publication_date: z
    .string()
    .optional()
    .describe(
      `National journal publication date (distinct from document date); absent if unrecorded or ${UNDATED_PLACEHOLDER}.`,
    ),
  notification_date: z
    .string()
    .optional()
    .describe(
      `Notification date (not proof of complete transposition); absent if unrecorded or ${UNDATED_PLACEHOLDER}.`,
    ),
});

/**
 * How many of `sections` (document order, nested entries included) have text in
 * the first `chars` characters of their selection join. It places each section
 * in the join `extractSections` builds: every outermost span trimmed and joined
 * by a blank line, a nested section inside its enclosing span. Places rise with
 * offsets, so the sections content holds are always a leading run of `sections`.
 */
function sectionsInJoinPrefix(
  body: string,
  sections: readonly SelectedSection[],
  chars: number,
): number {
  let joinedStart = 0;
  let held = 0;
  for (const outer of outermostSections(sections)) {
    if (joinedStart >= chars) break;
    const span = body.slice(outer.offset, outer.offset + outer.chars);
    const leading = span.length - span.trimStart().length;
    const end = outer.offset + outer.chars;
    held += sections.filter(
      (s) =>
        s.offset >= outer.offset &&
        s.offset + s.chars <= end &&
        joinedStart + Math.max(0, s.offset - outer.offset - leading) < chars,
    ).length;
    joinedStart += span.trim().length + 2;
  }
  return held;
}

/**
 * Source ranges of the outermost selected slices actually returned inside a
 * `returnedChars`-character prefix of `selection.text`, for Formex `DELETED`
 * overlap checks (#269).
 */
function returnedSectionRanges(
  full: string,
  sections: readonly SelectedSection[],
  returnedChars: number,
): { start: number; end: number }[] {
  if (returnedChars <= 0) return [];
  const ranges: { start: number; end: number }[] = [];
  let remaining = returnedChars;
  for (const section of outermostSections(sections)) {
    if (remaining <= 0) break;
    const raw = full.slice(section.offset, section.offset + section.chars);
    const trimmed = raw.trim();
    const leadingTrim = raw.length - raw.trimStart().length;
    const take = Math.min(trimmed.length, remaining);
    if (take > 0) {
      const start = section.offset + leadingTrim;
      ranges.push({ start, end: start + take });
    }
    remaining -= trimmed.length + 2;
  }
  return ranges;
}

/** Notice disclosing Formex `DELETED` modification spans overlapping returned XML (#269). */
function formexDeletedNotice(deletingActs: readonly string[]): string {
  if (deletingActs.length === 0) {
    return 'The returned XML contains text marked deleted in this consolidated version (CLG.MDFO ACTION="DELETED"); it is no longer in force.';
  }
  return `The returned XML contains text marked deleted in this consolidated version (by ${deletingActs.join(', ')}; CLG.MDFO ACTION="DELETED"); it is no longer in force.`;
}

/** Notice disclosing duplicate heading matches for a `select` request (#276). */
function duplicateSelectionNotice(matches: readonly DuplicateSelectionMatch[]): string {
  const parts = matches.map((m) => {
    const others = m.others
      .map((o) => (o.title ? `"${o.title}" (offset ${o.offset})` : `offset ${o.offset}`))
      .join(', ');
    const remaining = m.total - 1 - m.others.length;
    const more = remaining > 0 ? `, and ${remaining} more` : '';
    return `${m.label} matches ${m.total} headings in this document; returned the first. Other matches: ${others}${more}.`;
  });
  return `${parts.join(' ')} Use outline: true to list all headings and their offsets, then read another with content_mode="paged" and its offset.`;
}

/** Sectors whose primary acts are article-structured (consolidated, treaties, agreements, legislation, complementary). */
const ARTICLE_CELEX_SECTOR_RE = /^[0-4]/;
/** Corrigendum CELEX suffix (e.g. `32016R0679R(02)`). */
const CORRIGENDUM_CELEX_RE = /R\(\d+\)$/;
/** Corrigendum CDM resource-type label (standalone or co-typed). */
const CORRIGENDUM_TYPE_RE = /\bCorrigendum\b/i;

/**
 * Truncation guidance for a contiguous `paged` or capped `full` window with
 * `has_more: true`, leading with targeted retrieval (`select` + `outline: true`)
 * tailored by served CELEX family before sequential paging (#300). Backticks are
 * omitted so `renderNoticeBlockquote()` leaves the notice unescaped and
 * byte-equivalent across `structuredContent.notice` and `content[]`.
 */
function truncationGuidance(
  servedCelex: string,
  resourceType: string | undefined,
  nextOffset: number,
  structure: { headings: ActHeading[]; paragraphs?: ActHeading[] | undefined } | undefined,
): string {
  const isCorrigendum =
    CORRIGENDUM_CELEX_RE.test(servedCelex) || CORRIGENDUM_TYPE_RE.test(resourceType ?? '');
  const continuation = `Continue with content_mode="paged" and offset=${nextOffset}.`;
  let selectHint = 'To read specific sections, use select.';
  if (!isCorrigendum && ARTICLE_CELEX_SECTOR_RE.test(servedCelex)) {
    selectHint = 'For specific articles, use select: { articles: "5,17" }.';
  } else if (!isCorrigendum && structure) {
    if (!structure.paragraphs?.length) {
      if (structure.headings.some((h) => h.kind === 'heading')) {
        return `Use outline: true to find section positions, then select.headings to read them. ${continuation}`;
      }
      return continuation;
    }
    selectHint = 'For specific paragraphs, use select: { paragraphs: "14-16" }.';
  }
  return `${selectHint} To find section headings and offsets, use outline: true. ${continuation}`;
}

/**
 * The EUR-Lex languages CELLAR holds an expression of `workUri` in, sorted (#241):
 * read after a no_representation miss, so the caller learns which language to ask
 * for. Authority codes outside the 24 (`MUL`, `UND`, `ZXX`, …) are left out, so the
 * list can be empty. The miss is already the result, so a CELLAR failure leaves the
 * languages undefined rather than failing the call, as for the reads beside the
 * metadata, and the read ends at {@link BEST_EFFORT_READ_TIMEOUT_MS}; a caller's
 * cancellation and anything that is not a CELLAR failure propagate.
 */
async function fetchHeldLanguages(
  svc: Pick<CellarSparqlService, 'query'>,
  workUri: string,
  requested: EurLexLanguage,
  ctx: Context,
): Promise<Map<EurLexLanguage, Set<string>> | undefined> {
  let rows: SparqlBinding[];
  try {
    rows = await svc.query(
      `
SELECT DISTINCT ?lang ?manifestationType WHERE {
  ?expr cdm:expression_belongs_to_work <${workUri}> ;
    cdm:expression_uses_language ?lang .
  OPTIONAL {
    VALUES ?lang { <${ENG_LANGUAGE_URI}> <${LANGUAGE_AUTHORITY_URI}${LANGUAGE_TO_ISO_639_2[requested].toUpperCase()}> }
    ?manifestation cdm:manifestation_manifests_expression ?expr ;
      cdm:manifestation_type ?manifestationType .
  }
}`,
      ctx,
      { timeoutMs: BEST_EFFORT_READ_TIMEOUT_MS },
    );
  } catch (error) {
    if (!isDegradableCellarError(error, ctx.signal)) throw error;
    ctx.log.warning('Languages read failed; serving the miss without them', {
      workUri,
      error: error.message,
    });
    return;
  }
  const held = new Map<EurLexLanguage, Set<string>>();
  for (const row of rows) {
    const uri = CellarSparqlService.bindingValue(row, 'lang') ?? '';
    // The authority code is the URI's last segment (`…/language/DEU`).
    const language = EURLEX_LANGUAGE_BY_AUTHORITY_CODE.get(uri.slice(uri.lastIndexOf('/') + 1));
    if (!language) continue;
    const types = held.get(language) ?? new Set<string>();
    const type = CellarSparqlService.bindingValue(row, 'manifestationType');
    if (type) types.add(type.toLowerCase());
    held.set(language, types);
  }
  return held;
}

/**
 * The text channel's closing line for a body that did not resolve, keyed on why
 * (#108): only an absent representation is a matter of language, and the
 * English fallback was tried whenever another language was asked for. With the
 * languages the work is held in (#241), a no_representation line goes on to say
 * that the format is what is missing in a language this call tried, or else names
 * the languages to pass.
 */
function unavailableBodyNote(
  reason: ContentUnavailabilityReason | undefined,
  format: ContentFormat,
  language: string,
  availableLanguages: readonly string[] | undefined,
): string {
  switch (reason) {
    case 'no_representation': {
      const miss = `No ${format} body exists for this work in the requested language${language === 'EN' ? '' : ' or in English'}.`;
      if (!availableLanguages) return `*${miss}*`;
      const triedHeld = (language === 'EN' ? ['EN'] : [language, 'EN']).filter((tried) =>
        availableLanguages.includes(tried),
      );
      const guidance =
        triedHeld.length > 0
          ? `It is held in ${triedHeld.join(' and ')}, but not as ${format} there.`
          : availableLanguages.length > 0
            ? `It is held in ${availableLanguages.join(', ')}: pass one as language.`
            : 'It is held in none of the 24 EUR-Lex languages.';
      return `*${miss} ${guidance}*`;
    }
    case 'upstream_failure':
      return '*The content host failed to return this work’s body; retry shortly.*';
    case 'multipart_incomplete':
      return '*This work’s Formex 4 body comes in parts that could not all be read, so none was assembled; format "html" or "markdown" may still serve it.*';
    default:
      return '*Document content is not available for this work.*';
  }
}

/**
 * The `sparql_timeout` recovery's next move at the lookup an eli_uri or work_uri
 * needs and a celex_number skips — added only there, so a celex_number caller is
 * never offered the input it sent (#177).
 */
const ELI_LOOKUP_ALTERNATIVE = 'Passing celex_number in place of eli_uri skips the ELI lookup.';
const WORK_LOOKUP_ALTERNATIVE =
  'Passing celex_number in place of work_uri skips the work URI lookup.';

/**
 * The `not_found` recovery for a work_uri naming a resource CELLAR holds that is no
 * work (#228), in place of the contract's, which fits a CELEX, ELI, or work miss: a
 * EuroVoc concept is a subject to search by, and any other resource needs a work
 * URI, or one below a work, in its place.
 */
const EUROVOC_CONCEPT_RECOVERY =
  'This URI names a EuroVoc concept, not a work. Pass it as eurovoc_concept to eurlex_search_documents to find the works on that subject; eurlex_browse_subjects finds the concept for a subject term.';
const NON_WORK_RECOVERY =
  'This URI names a CELLAR resource that is not a work. Pass a work, expression, manifestation, or item URI as work_uri, or a celex_number.';

export const eurlex_get_document = tool('eurlex_get_document', {
  title: 'Get EU Document',
  description:
    'Fetch EU legislation or case law by CELEX, ELI or work URI. Follow legislation_summaries by work_uri for plain-language explanations. Returns structured metadata (title, date, type, ELI, Official Journal reference, typed dates of effect, transposition deadlines, author institution, Advocates General, legal basis, EuroVoc subjects, in-force status and, for an act not in force, its repealing acts, end of validity, or pending entry into force; the rulings that annulled an act or declared it invalid; the legislative procedures the act belongs to, each with its status — adopted, withdrawn, pending, or not adopted — and the acts it produced; the corrigenda correcting it, each with its date and the language versions it corrects; for case law, the ECLI, the formation, referring court, subject matter, and case reference parsed from the title, and what CELLAR records on it: countries, procedure types with their outcome, subjects, procedure languages, appeals, and the rulings that set it aside or confirmed it) plus the body as HTML, Markdown, or Formex4 XML, defaulting to English with automatic fallback, and naming the languages the work is held in when no language tried has a body. Every body returned in one call is capped at 100,000 characters — paged and full windows page onward with offset/limit; use outline: true for a heading map and select to pull specific articles, chapters, recitals, or annexes of an act, headed sections and numbered paragraphs of guidelines and case law, or the operative part of a judgment or order, reading a selected section on its own from the offset and chars in selected_sections.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    celex_number: z
      .union([
        z.literal(''),
        z
          .string()
          .overwrite(normalizeCelex)
          .regex(
            CELEX_PATTERN,
            'celex_number must be a CELEX identifier — a sector character followed by the year, type letters, and number (e.g. 32016R0679). Resolve a citation to its CELEX with eurlex_lookup_celex first.',
          )
          .describe(
            'CELEX number of the act (e.g. 32016R0679 for GDPR). Surrounding whitespace is trimmed and the value is uppercased before validation.',
          ),
      ])
      .optional()
      .describe(
        'CELEX number of the act to fetch (e.g. 32016R0679 for GDPR). Provide exactly one of celex_number, eli_uri, or work_uri.',
      ),
    eli_uri: z
      .string()
      .overwrite(normalizeEli)
      .optional()
      .describe(
        'Work-level ELI URI of the act to fetch (e.g. http://data.europa.eu/eli/reg/2016/679, with or without the /oj suffix). Provide exactly one of celex_number, eli_uri, or work_uri.',
      ),
    work_uri: z
      .string()
      .overwrite(normalizeWorkUri)
      // CELLAR holds a EuroVoc concept only in its http form, the one the miss path's probe needs (#228).
      .overwrite((v) => canonicalEurovocConceptUri(v) ?? v)
      .refine((v) => !v || isSafeSparqlIri(v), {
        message:
          'work_uri must be an http URI with no whitespace, control characters, or any of < > " { } | ^ ` \\.',
      })
      .optional()
      .describe(
        'CELLAR URI of a document or a legislation summary from legislation_summaries (e.g. http://publications.europa.eu/resource/cellar/3e485e15-11bd-11e6-ba9a-01aa75ed71a1) — the form returned by eurlex_lookup_celex, eurlex_get_relations, and eurlex_search_documents. A work carrying several CELEX numbers (a national implementing measure, one per directive it was notified against) is served under its lowest, with a notice giving the count; each names the same document, so pass celex_number to serve a specific one. An expression, manifestation, or item URI (…/cellar/{id}.0006, ….0006.03, ….0006.03/DOC_1) is served as the work it belongs to, and an owl:sameAs alias CELLAR records for a work or for one of those (http://publications.europa.eu/resource/eli/reg/2016/679/oj, …/resource/oj/JOL_2016_119_R_0001, …/resource/ecli/ECLI%3AEU%3AC%3A2015%3A650, …/resource/uriserv/OJ.L_.2016.119.01.0001.01.ENG) as the work it names, each with a notice; a …/resource/celex/{CELEX} alias is served as that CELEX, or, when no work carries that CELEX (the …_1 alias of a do_not_index copy, the …_EXT alias of a second work), as the work CELLAR records the alias for, with a notice. Provide exactly one of celex_number, eli_uri, or work_uri.',
      ),
    resolve: enumInput(
      RESOLVE_MODES,
      z
        .enum(RESOLVE_MODES)
        .default('as_requested')
        .describe(
          'Which version to serve. "as_requested" (default) returns the exact CELEX requested; "current_consolidated" serves the newest consolidated version in effect of the requested act — or, for a consolidated CELEX, of its base act, and for a consolidated CELEX that names no work (no date, or a date no version carries, e.g. 02014R0833), of the one act whose consolidated versions start with that CELEX before its date, with a notice — echoing the request in requested_celex, and is a no-op when none exists (with a notice when the act\'s only consolidated versions are dated in the future). Either way, is_superseded / current_consolidated_celex / consolidated_as_of describe the text served.',
        ),
    ),
    language: z
      .string()
      .overwrite(normalizeLanguageCode)
      .regex(
        EURLEX_LANGUAGE_PATTERN,
        `language must be one of the 24 supported EUR-Lex codes: ${EURLEX_LANGUAGES.join(', ')}`,
      )
      .overwrite((value) => value.toUpperCase())
      .pipe(z.enum(EURLEX_LANGUAGES))
      .default('EN')
      .describe(
        'One of the 24 supported two-letter EUR-Lex language codes (e.g. EN, FR, DE), accepted case-insensitively and normalized to uppercase. Defaults to EN, and falls back to EN if the requested language is unavailable. When no language tried has a body in the requested format, available_languages lists the languages the work is held in.',
      ),
    format: enumInput(
      CONTENT_FORMATS,
      z
        .enum(CONTENT_FORMATS)
        .default('html')
        .describe(
          'Content format: "html" for the act text as served by EUR-Lex (default), "markdown" for that HTML converted to clean Markdown server-side, or "xml" for Formex4 structured XML. Summaries support HTML and Markdown. With neither HTML nor Formex, an available PDF may supply plain text for HTML or Markdown requests. Markdown writes a superscript after ^ and a subscript after _ (10^12, CO_{2}e). In a Markdown table, a cell the source merges down several rows is repeated on each, and "←" marks a column merged with the cell to its left.',
        ),
    ),
    content_mode: enumInput(
      CONTENT_MODES,
      z
        .enum(CONTENT_MODES)
        .default('paged')
        .describe(
          `How much of the body to return. "paged" (default) returns an offset/limit window; "full" requests from the start and returns at most ${MAX_CONTENT_LIMIT} characters with continuation metadata when more exists; "metadata_only" skips the content fetch. offset and limit apply only to "paged".`,
        ),
      { metadata: 'metadata_only' },
    ),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'UTF-16 offset into the body ("paged" mode only). An offset inside a surrogate pair moves back one unit. Page forward by setting offset = content_offset + content_chars_returned from the previous call. Offsets are format-specific: an offset is only valid against the same format it was measured in — keep format constant when paging.',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      // `.int()` advertises the safe-integer bound as a maximum; any larger value is
      // served at the window cap, so the schema advertises none.
      .meta({ maximum: undefined })
      .default(DEFAULT_CONTENT_LIMIT)
      .describe(
        `Window size in UTF-16 units ("paged" mode only; select ignores it). Default ${DEFAULT_CONTENT_LIMIT}. A window holds at most ${MAX_CONTENT_LIMIT} characters. Larger values are clamped and reported in limit_clamp. Windows end before a split character, except limit=1 returns both units of a leading pair. Follow has_more and the returned offsets until false to reconstruct the complete body.`,
      ),
    outline: z
      .boolean()
      .default(false)
      .describe(
        'Return a structural outline of the act — chapters, sections, articles, annexes, and the preamble\'s recitals as a heading list, each with its character offset — instead of body text. The recitals appear as one entry spanning the run (e.g. "Recitals 1–173") at the first recital\'s offset unless include_recitals is true. Headings of text an amending act inserts into another act, and provisions marked deleted in consolidated xml, are not listed. For HTML and Markdown works without articles or chapters, marked headings in guidelines, recommendations, communications and opinions are numbered by position, after any recitals. For case law, the outline lists each top-level section heading ("Legal context", "Costs") and, for a judgment or order, the operative part (the ruling). Read a section by paging with its offset, keeping the same format: outline offsets are measured in the requested format\'s body and land in the wrong place under any other format. Ignores offset/limit and select; no detectable structure returns an empty outline. Not applied in content_mode "metadata_only".',
      ),
    include_recitals: z
      .boolean()
      .default(false)
      .describe(
        'List every recital as its own outline entry, with its own offset, instead of one entry for the run. Applies only when outline is true; select reaches a single recital either way.',
      ),
    select: selectInput(
      SELECT_OBJECT_SCHEMA.optional().describe(
        `Return only the text of specific sections by type and number, instead of a raw character window (Roman and Arabic numbers are equivalent; a number may carry an English kind word or one in the language served, e.g. "Article 5", "Artikel 5", "5. cikk"). Put each kind in its own field (e.g. articles: "6(2)", annexes: "III"). A different kind in the same field misses that item or range. Use commas or "and", English plurals and ascending ranges ("5-7", "5–7", "I to III", up to ${MAX_SELECTION_RANGE} expanded entries total). A range takes in the provisions inserted between its ends ("4-6" includes 5a). Article, chapter, recital and annex pinpoints return the whole enclosing section with a notice (e.g. "Art. 6(1)(f)", "Article 6(1), points (a) and (f)", "Chapter III, Section 2", "Annex III, point 4"). For marked guidance and case law select headings by position and paragraphs by number, or request the operative part of a judgment or order. An act's section runs to its next heading, and its last article, section, and chapter stop where the enacting terms end: the closing formula, signatures, and footnotes after them belong to no enacting section, nor do the notes closing a consolidated text — read those by paging on from the section's end; annexes are selected with select.annexes in every format. Sections are located in the body of the requested format, so pair select with the same format used for any outline. A section inside another selected section (an article in a selected chapter, or a paragraph in a selected heading) is returned once, within the enclosing one. When a requested number matches multiple headings of its kind, the first match is returned and notice reports the total count and up to five other matches by title and offset. A section that cannot be located — including a number that appears only in text an amending act inserts into another act, or a provision marked deleted in consolidated xml — is reported in selection.missed with no wrong text returned. offset and limit do not apply: the joined sections are capped at ${MAX_CONTENT_LIMIT} characters with no continuation, and each section stays readable on its own from its offset and chars in selected_sections. Ignored when outline is true or in content_mode "metadata_only".`,
      ),
    ),
  }),
  /*
   * The names callers guess for celex_number and limit (#194); tools/list still
   * advertises the canonical keys alone. identifier and id stay rejected: either
   * could name celex_number, eli_uri, or work_uri.
   */
  inputAliases: { celex: 'celex_number', max_chars: 'limit' },
  output: z.object({
    celex_number: z
      .string()
      .optional()
      .describe(
        'Confirmed CELEX of the served work, absent only for an editorial legislation summary.',
      ),
    legislation_summaries: z
      .array(
        z
          .object({
            work_uri: z.string().describe('Pass as work_uri for the summary in HTML or Markdown.'),
            title: z
              .string()
              .optional()
              .describe('Summary title in the requested language or English, if recorded.'),
            date: z
              .string()
              .optional()
              .describe('Document date recorded for the summary, if known.'),
          })
          .describe('A current EUR-Lex legislation summary.'),
      )
      .optional()
      .describe('Current summaries of the act or its base act. Absent if none are known.'),
    work_uri: z.string().optional().describe('CELLAR work URI; absent if unrecorded.'),
    title: z
      .string()
      .optional()
      .describe(
        'Document title in served language (English fallback). For case law, parsed English title (parties or court/AG) when complete, else raw "#"-delimited title. Absent if unrecorded.',
      ),
    ecli: z
      .string()
      .optional()
      .describe('Case ECLI (e.g. "ECLI:EU:C:2014:317"); absent for legislation or if unrecorded.'),
    formation: z
      .string()
      .optional()
      .describe('Case law: deciding formation or office from title; absent if unnamed.'),
    referring_court: z
      .string()
      .optional()
      .describe('Case law: referring national court from title; absent on direct actions/appeals.'),
    subject_matter: z
      .string()
      .optional()
      .describe(
        'Case law: free-text subject-matter summary from title (distinct from subjects); absent if none.',
      ),
    case_reference: z
      .string()
      .optional()
      .describe('Case law: case reference from title; absent if none.'),
    countries: z
      .array(z.string())
      .optional()
      .describe(
        'Case law: originating alpha-3 country codes, sorted; absent if none or legislation.',
      ),
    procedure_types: z
      .array(z.string())
      .optional()
      .describe(
        'Case law: court procedure type labels with outcome, sorted (appeals include appealed action). Not a legislative procedure: those are in procedures. Absent for legislation or if unrecorded.',
      ),
    subjects: z
      .array(z.string())
      .optional()
      .describe(
        'Case law: controlled subject labels, sorted; absent for legislation or if unrecorded.',
      ),
    procedure_languages: z
      .array(z.string())
      .optional()
      .describe(
        'Case law: two-letter language codes, sorted; absent for legislation or if unrecorded.',
      ),
    appeals: z
      .array(z.string())
      .optional()
      .describe(
        'Case law: appeal case numbers against this ruling, sorted (outcomes in declared_void_by/confirmed_by); absent if none.',
      ),
    declared_void_by: z
      .array(z.string())
      .optional()
      .describe(
        'CELEX (or work URI) of rulings annulling or setting aside this work (base act for consolidated texts), sorted; check notice for provisions and read before relying on the act. Absent if none.',
      ),
    declared_void_by_set_aside: z
      .array(
        z
          .object({
            ruling: z
              .string()
              .describe('Annulling ruling CELEX (or work URI) from declared_void_by.'),
            set_aside_by: z
              .array(z.string())
              .describe('Appellate ruling CELEX(es) setting aside ruling, sorted.'),
          })
          .describe('Annulling ruling set aside on appeal.'),
      )
      .optional()
      .describe(
        "Annulling rulings from declared_void_by set aside on appeal (kept in declared_void_by because set-aside can be partial); base act's for consolidated texts. Absent for case law or if none.",
      ),
    declared_invalid_by: z
      .array(z.string())
      .optional()
      .describe(
        'CELEX (or work URI) of preliminary rulings declaring this act invalid (base act for consolidated texts), sorted; read before relying on the act regardless of in_force. Absent for case law or if none.',
      ),
    confirmed_by: z
      .array(z.string())
      .optional()
      .describe(
        'Case law: CELEX (or work URI) of rulings dismissing an appeal/action against this one, sorted (can coexist with declared_void_by); absent for legislation or if none.',
      ),
    date: z
      .string()
      .optional()
      .describe(`Document date (YYYY-MM-DD); absent if unrecorded or ${UNDATED_PLACEHOLDER}.`),
    eli: z
      .string()
      .optional()
      .describe(
        'ELI URI of the served work (point-in-time for consolidated texts); absent if unrecorded.',
      ),
    oj_reference: z
      .string()
      .optional()
      .describe(
        "Official Journal citation (earliest issue; base act's for consolidated texts); absent if unrecorded.",
      ),
    national_measure: NationalMeasureSchema.optional().describe(
      'National implementing measure publication and notification facts; absent if none.',
    ),
    resource_type: z
      .string()
      .optional()
      .describe('Document type label(s), comma-separated; absent if unrecorded.'),
    author_institution: z
      .string()
      .optional()
      .describe(
        "Primary author label (EU body, state, MEP, or national court; base act's for consolidated texts). Prefer author_institutions for co-legislated acts; absent if unrecorded.",
      ),
    author_institutions: z
      .array(z.string())
      .optional()
      .describe(
        "All author labels, deduplicated (Advocates General in advocates_general; base act's for consolidated texts); absent if none.",
      ),
    advocates_general: z
      .array(z.string())
      .optional()
      .describe(
        'Case law: Advocate General surnames, sorted; absent for legislation or if unrecorded.',
      ),
    legal_basis: z
      .array(
        z
          .object({
            work_uri: z
              .string()
              .describe(
                'Legal basis CELLAR work URI (may be unfetchable if celex_number is absent).',
              ),
            celex_number: z
              .string()
              .optional()
              .describe('Legal basis CELEX; absent if unrecorded.'),
          })
          .describe('Legal basis work.'),
      )
      .optional()
      .describe("Legal basis acts (base act's for consolidated texts); absent if none."),
    eurovoc_subjects: z
      .array(
        z
          .object({
            concept_uri: z
              .string()
              .describe('EuroVoc concept URI (http://eurovoc.europa.eu/{id}).'),
            label: z
              .string()
              .optional()
              .describe('Preferred label in requested language; absent if unavailable.'),
          })
          .describe('EuroVoc subject.'),
      )
      .optional()
      .describe("EuroVoc subjects (base act's for consolidated texts); absent if none."),
    in_force: z
      .boolean()
      .optional()
      .describe(
        'Whether the act (or consolidated base act) is in force. When false, check repealed_by, entry_into_force, end_of_validity, declared_void_by, declared_invalid_by; true does not rule out a voiding ruling. Absent if unrecorded; absent does not mean false.',
      ),
    repealed_by: z
      .array(z.string())
      .optional()
      .describe(
        "CELEX of explicitly repealing acts (base act's for consolidated texts); present only when in_force is false.",
      ),
    entry_into_force: z
      .string()
      .optional()
      .describe(
        "Earliest future entry-into-force date (YYYY-MM-DD); present only when in_force is false and date is after today UTC (base act's for consolidated texts).",
      ),
    dates_of_effect: z
      .array(
        z
          .object({
            date: z.string().describe('Date (YYYY-MM-DD).'),
            type: z
              .enum(EFFECT_TYPE_VALUES)
              .optional()
              .describe(
                'Effect type ("entry_into_force", "application", "partial_application", "provisional_application", "takes_effect", "takes_partial_effect"); absent if unrecorded.',
              ),
            provision: z
              .string()
              .optional()
              .describe(
                'Clause setting the date (e.g. "Article 113(a)"); absent if no single clause is named.',
              ),
          })
          .describe('Date of effect.'),
      )
      .optional()
      .describe(
        `Recorded dates of effect, sorted (${NO_DATE_VALUES} omitted; base act's for consolidated texts). May lag amendments—check current_consolidated_celex and notice. Absent if none.`,
      ),
    end_of_validity: z
      .string()
      .optional()
      .describe(
        `Validity end date (YYYY-MM-DD); present only when in_force is false and a real date is recorded (excludes 9999-12-31, ${NO_DATE_VALUES}; can be future or equal entry_into_force if voided; base act's for consolidated texts).`,
      ),
    deadlines: z
      .array(
        z
          .object({
            date: z.string().describe('Deadline (YYYY-MM-DD).'),
            provision: z
              .string()
              .optional()
              .describe('Provision setting the deadline, when identifiable.'),
          })
          .describe('One deadline and its cited provision.'),
      )
      .optional()
      .describe(
        'Recorded deadlines in date order, one entry per cited provision. Read the clause to see what falls due. Uses the base act for consolidations. Dates can lag amendments. Absent when no real deadline is recorded.',
      ),
    transposition_deadlines: z
      .array(z.string())
      .optional()
      .describe(
        `Directive transposition deadlines (YYYY-MM-DD), sorted (${NO_DATE_VALUES} omitted; base act's for consolidated texts); absent if none.`,
      ),
    procedures: z
      .array(
        z
          .object({
            reference: z
              .string()
              .describe('Procedure reference (e.g. "2021/0106(COD)"), as recorded.'),
            status: z
              .enum(PROCEDURE_STATUS_VALUES)
              .optional()
              .describe(
                'Procedure status ("adopted", "withdrawn", "pending", "not_adopted"); absent if unset or conflicting (not "pending").',
              ),
            withdrawal_date: z
              .string()
              .optional()
              .describe(
                'Proposal withdrawal date (YYYY-MM-DD); present when withdrawn with a recorded date.',
              ),
            adopted_acts: z
              .array(z.string())
              .optional()
              .describe('CELEX of acts produced by this procedure, sorted; absent if none.'),
          })
          .describe('Interinstitutional procedure.'),
      )
      .optional()
      .describe(
        "Interinstitutional legislative procedures, sorted (base act's for consolidated texts). Distinct from procedure_types (court cases). Absent if none.",
      ),
    corrigenda: z
      .array(
        z
          .object({
            celex_number: z.string().describe('Corrigendum CELEX (e.g. "32016R0679R(02)").'),
            date: z
              .string()
              .optional()
              .describe(
                `Corrigendum date (YYYY-MM-DD); absent if unrecorded or ${NO_DATE_VALUES}.`,
              ),
            languages: z
              .array(z.string())
              .describe('Published two-letter EUR-Lex language codes (out of the 24), sorted.'),
          })
          .describe('Corrigendum correcting the served work.'),
      )
      .optional()
      .describe(
        'Corrigenda linked in CELLAR, sorted (served text may not incorporate them; check notice for served-language hits). Absent for consolidated texts, case law, none recorded, or failed lookup.',
      ),
    base_act_celex: z
      .string()
      .optional()
      .describe(
        'Base act CELEX for a consolidated text (its authors, in_force, legal_basis, and subjects are reported here); absent for base acts or unlinked consolidations.',
      ),
    is_superseded: z
      .boolean()
      .optional()
      .describe(
        'True if a newer in-effect consolidated version exists (reading aid, not a repeal signal); false if served text is newest in effect or future-dated. Present when an in-effect consolidation exists.',
      ),
    current_consolidated_celex: z
      .string()
      .optional()
      .describe(
        'Newest in-effect consolidated version CELEX (never future-dated); present whenever is_superseded is.',
      ),
    consolidated_as_of: z
      .string()
      .optional()
      .describe(
        'Consolidation date (YYYY-MM-DD) of current_consolidated_celex; present whenever is_superseded is.',
      ),
    requested_celex: z
      .string()
      .optional()
      .describe(
        'Originally requested CELEX when resolve "current_consolidated" served a different version; absent otherwise.',
      ),
    content: z
      .string()
      .optional()
      .describe(
        `Body in the returned format and language (window in paged/full, joined slices in select), capped at ${MAX_CONTENT_LIMIT} chars; absent in metadata_only, empty window, or unavailable.`,
      ),
    content_mode: z.string().describe('Applied content mode: "metadata_only", "paged", or "full".'),
    content_available: z
      .boolean()
      .describe('True if body content was fetched (false in metadata_only—check content_status).'),
    content_status: z
      .enum(['not_requested', 'available', 'unavailable'])
      .describe('Body resolution status: "not_requested", "available", or "unavailable".'),
    content_unavailability_reason: z
      .enum(['no_representation', 'upstream_failure', 'multipart_incomplete'])
      .optional()
      .describe(
        'Why content_status is "unavailable": "no_representation", "upstream_failure", or "multipart_incomplete".',
      ),
    available_languages: z
      .array(z.string())
      .optional()
      .describe(
        'Two-letter languages CELLAR holds on "no_representation" miss only (empty if none; does not guarantee requested format); absent otherwise or if lookup failed.',
      ),
    content_omissions: z
      .object({
        tables: z
          .number()
          .int()
          .describe('Missing-table markers across full source body (0 if only images omitted).'),
        images: z
          .number()
          .int()
          .optional()
          .describe(
            'Embedded images marked "image not shown" in markdown body; absent if none or in html/xml.',
          ),
      })
      .optional()
      .describe('Known table/image omissions in an available body; absent if none.'),
    alternative_representations: z
      .array(
        z
          .object({
            format: z.literal('pdf').describe('Alternative format ("pdf").'),
            language: z.string().describe('Representation language.'),
            url: z.string().describe('CELLAR stream URL.'),
          })
          .describe('Advertised PDF stream.'),
      )
      .optional()
      .describe(
        'Advertised PDF stream URLs (no guarantee they contain omitted tables/images); absent if none.',
      ),
    content_offset: z
      .number()
      .int()
      .optional()
      .describe('Start char offset of contiguous window (paged/full); absent for outline/select.'),
    content_chars_returned: z
      .number()
      .int()
      .optional()
      .describe('UTF-16 code units returned in content; absent if unavailable.'),
    content_chars_total: z
      .number()
      .int()
      .optional()
      .describe('Total UTF-16 length of full body; absent if unavailable.'),
    has_more: z
      .boolean()
      .describe(
        'True if body continues past contiguous window (resume at content_offset + content_chars_returned). Always false for metadata_only, outline, and select (check truncated).',
      ),
    language: z.string().describe('Effective content language code.'),
    requested_language: z
      .string()
      .optional()
      .describe('Originally requested language when English fallback occurred; absent otherwise.'),
    language_fallback: z
      .string()
      .optional()
      .describe('Note explaining language fallback; absent if none occurred.'),
    content_format: z
      .string()
      .describe('Returned format: "html", "markdown", "xml", or "text" extracted from PDF.'),
    content_source: z
      .literal('pdf')
      .optional()
      .describe('Source of extracted plain text. Absent for native bodies.'),
    outline: z
      .array(
        z
          .object({
            kind: z
              .string()
              .describe(
                'Unit kind ("chapter", "section", "article", "annex", "recital", "heading" or, in case law, "operative_part").',
              ),
            number: z
              .string()
              .describe(
                'Language-independent token (e.g. "17", "IV", "1–173", 1-based heading index; empty for unnumbered annex/operative part).',
              ),
            label: z.string().describe('English label (e.g. "Article 17") or served heading text.'),
            title: z.string().optional().describe('Heading title; absent if none.'),
            offset: z.number().int().describe('Char offset in full body for paged reads.'),
          })
          .describe('Detected heading.'),
      )
      .optional()
      .describe(
        'Structural outline when outline is true (empty if none detected); absent otherwise.',
      ),
    selection: z
      .object({
        requested: z.array(z.string()).describe('Requested section descriptors.'),
        matched: z.array(z.string()).describe('Matched section labels in document order.'),
        missed: z.array(z.string()).describe('Unmatched requested descriptors.'),
        sections_in_content: z
          .number()
          .int()
          .optional()
          .describe(
            `Count of selected_sections present in content when capped at ${MAX_CONTENT_LIMIT} chars (last may be cut); absent if uncapped.`,
          ),
      })
      .optional()
      .describe(
        `Structural selection summary when select was used (joined slices capped at ${MAX_CONTENT_LIMIT} chars; see selected_sections for per-section addresses); absent otherwise.`,
      ),
    selected_sections: z
      .array(
        z
          .object({
            label: z.string().describe('Section label as in outline.'),
            offset: z.number().int().describe('Section start char offset in full body.'),
            chars: z.number().int().describe('Section char length in full body.'),
          })
          .describe('Addressable selected section.'),
      )
      .optional()
      .describe(
        'Per-section source addresses in document order when select was used (nested sections keep entries though text appears once); absent otherwise.',
      ),
    structure_detected: z
      .boolean()
      .optional()
      .describe(
        'Whether structure (or numbered paragraphs for select.paragraphs) was parsed; present when outline or select was used.',
      ),
  }),

  enrichment: {
    truncated: z.boolean().optional().describe('True when returned content was capped.'),
    shown: z.number().int().optional().describe('Body characters returned.'),
    cap: z.number().int().optional().describe('Applied character window cap.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Optional runtime note on paging, voiding rulings, deleted Formex provisions, selection ambiguities, alias/consolidation resolution, unmerged amendments, partial CELLAR metadata, or corrigenda; absent otherwise.',
      ),
    limit_clamp: limitClampEnrichment,
  },
  enrichmentTrailer: {
    limit_clamp: limitClampTrailer,
    // The notice can carry upstream text (a journal name, section labels, work
    // URIs), so content[] escapes it whole; structuredContent keeps it as written.
    notice: {
      render: (notice) => renderNoticeBlockquote(String(notice)),
    },
  },

  errors: [
    {
      reason: 'invalid_identifier_args',
      code: JsonRpcErrorCode.ValidationError,
      when: 'None or more than one of celex_number, eli_uri, and work_uri was provided.',
      recovery: 'Provide exactly one of celex_number, eli_uri, or work_uri.',
    },
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'Identifier resolves to no fetchable work. Near-miss CELEX conventions populate data.held_celex.',
      recovery:
        'Verify the identifier with eurlex_lookup_celex. Only EUR-Lex legislation summaries can be fetched without a CELEX.',
    },
    {
      reason: 'content_challenge',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Content response was an AWS WAF challenge or CELLAR HTTP 202 throttle.',
      recovery:
        'Retry shortly (wait about a minute when throttled with HTTP 202), or use content_mode "metadata_only" while the content host challenge persists.',
      thrownBy: 'service',
    },
    {
      reason: 'sparql_error',
      code: JsonRpcErrorCode.ValidationError,
      when: 'CELLAR rejected a metadata/resolution query.',
      recovery:
        'Fetch the act by celex_number in place of eli_uri or work_uri, or confirm the identifier with eurlex_lookup_celex first.',
      thrownBy: 'service',
    },
    {
      reason: 'sparql_timeout',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Query exceeded shared time budget (retryable) or CELLAR cost limit (not retryable).',
      recovery:
        "When the error is retryable, call again shortly: whether the call's queries finish inside their time budget turns on CELLAR's response time, not on the request.",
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
    {
      reason: 'request_too_large',
      code: JsonRpcErrorCode.ValidationError,
      when: "Query from celex_number, eli_uri, or work_uri exceeds CELLAR's 8,192 bytes limit.",
      recovery:
        "Pass celex_number, eli_uri, or work_uri as CELLAR writes it: no CELEX, ELI, or work URI is long enough to reach CELLAR's 8,192-byte request limit, so a value this long names no work.",
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    // URI resolution and consolidation can delay the first body read.
    const bodyRequest = { signal: ctx.signal, startedAtMs: Date.now() };
    const sparqlSvc = getCellarSparqlService();
    const contentSvc = getEurLexContentService();
    const language = input.language as EurLexLanguage;
    const format = input.format as ContentFormat;

    /** Editorial summaries have no CELEX or act structure. Never run them through act resolution. */
    const serveSummary = async (safeWorkUri: string) => {
      const [summary, body] = await Promise.all([
        readSummaryMetadata(sparqlSvc, safeWorkUri, language, ctx),
        input.content_mode === 'metadata_only'
          ? undefined
          : contentSvc.fetchSummary(safeWorkUri, language, format, bodyRequest),
      ]);
      const title = (body?.language !== 'EN' && summary.languageTitle) || summary.title;
      const notice = [summary.notice];
      if (format === 'xml' && body)
        notice.push('For a legislation summary request format "html" or "markdown".');
      if (body?.contentAvailable && format === 'markdown')
        notice.push('Converted from HTML to Markdown.');
      if (body?.contentOmissions) notice.push(contentOmissionNotice(body.contentOmissions));
      const page =
        body?.contentAvailable && !input.outline && !input.select
          ? contentWindow(
              body.content,
              input.content_mode === 'full' ? 0 : input.offset,
              input.content_mode === 'full'
                ? MAX_CONTENT_LIMIT
                : clampLimit(ctx, input.limit, MAX_CONTENT_LIMIT),
            )
          : undefined;
      const next = page ? page.offset + page.windowText.length : 0;
      const hasMore = Boolean(page && body && next < body.content.length);
      if (page?.notice) notice.push(page.notice);
      if (page && (hasMore || page.offset > 0)) notice.push('Excerpt from the summary.');
      const selection =
        body?.contentAvailable && !input.outline && input.select
          ? extractSections(body.content, [], input.select as SectionSelectors, body.language)
          : undefined;
      if (selection?.fieldHints) notice.push(...selection.fieldHints);
      if (hasMore && page) {
        ctx.enrich.truncated({
          shown: page.windowText.length,
          cap:
            input.content_mode === 'full'
              ? MAX_CONTENT_LIMIT
              : Math.max(page.windowText.length, Math.min(input.limit, MAX_CONTENT_LIMIT)),
          guidance: `Continue with content_mode="paged" and offset=${next}. ${notice.join(' ')}`,
        });
      } else ctx.enrich.notice(notice.join(' '));
      return {
        work_uri: safeWorkUri,
        resource_type: 'Legislation summary',
        ...(title ? { title } : {}),
        ...(summary.date ? { date: summary.date } : {}),
        content_mode: input.content_mode,
        content_format: format,
        content_status: !body
          ? ('not_requested' as const)
          : body.contentAvailable
            ? ('available' as const)
            : ('unavailable' as const),
        content_available: body?.contentAvailable === true,
        ...(body?.unavailabilityReason
          ? { content_unavailability_reason: body.unavailabilityReason }
          : {}),
        ...(body?.contentOmissions ? { content_omissions: body.contentOmissions } : {}),
        language: body?.language ?? language,
        ...(body?.languageFallback
          ? { requested_language: language, language_fallback: body.languageFallback }
          : {}),
        has_more: hasMore,
        ...(body?.contentAvailable
          ? {
              content_chars_total: body.content.length,
              content_chars_returned: page?.windowText.length ?? 0,
            }
          : {}),
        ...(page ? { content_offset: page.offset } : {}),
        ...(page?.windowText ? { content: page.windowText } : {}),
        ...(body?.contentAvailable && input.outline
          ? { outline: [], structure_detected: false }
          : {}),
        ...(selection
          ? {
              selection: { requested: selection.requested, matched: [], missed: selection.missed },
              selected_sections: [],
              structure_detected: false,
            }
          : {}),
      };
    };

    // Accept exactly one identifier: a CELEX number, an ELI URI resolved to its
    // CELLAR work, or a CELLAR work URI dereferenced to its CELEX. Treat
    // empty/whitespace as absent so form-based clients sending "" for an omitted
    // field route to the friendly guard, not a raw -32602. An ELI is resolved via
    // the shared #5 resolution (cdm:resource_legal_eli exact-match + bare-work /oj
    // retry); a work_uri (the form eurlex_lookup_celex / get_relations / search
    // emit) is dereferenced by cdm:resource_legal_id_celex. Except for editorial
    // summaries, every successful path lands on a
    // CELEX, which keys the rest of the flow: the metadata comes from the work that
    // CELEX resolves to, so a work_uri naming a copy is served as the CELEX's
    // canonical work, the same work the body is fetched from (#97).
    const celexInput = input.celex_number?.trim();
    const eliInput = input.eli_uri?.trim();
    const workUriInput = input.work_uri?.trim();
    const providedCount = [celexInput, eliInput, workUriInput].filter(Boolean).length;

    /**
     * CELEX → work resolution, sent once per CELEX in a call: a `resource/celex/`
     * work_uri resolves its CELEX before the read, which reuses that answer.
     */
    const resolutions = new Map<string, ReturnType<typeof resolveRequestedCelex>>();
    const resolveWork = (celex: string) => {
      let resolution = resolutions.get(celex);
      if (!resolution) {
        resolution = resolveRequestedCelex(sparqlSvc, [celex], ctx);
        resolutions.set(celex, resolution);
      }
      return resolution;
    };
    /** Work URIs already resolved by an earlier step, reused without a second CELEX lookup (#295, #296). */
    const knownWorks = new Map<string, string>();
    /** Work URIs verified as partial SPARQL replicas via identifiers-notice fallback (#296). */
    const partialWorks = new Set<string>();

    let requestedCelex: string;
    /** Set when a work_uri carries several CELEX numbers and the lowest was served. */
    let celexNotice: string | undefined;
    /** Set when work_uri names a work only through the owning-work query (#158, #228, #233). */
    let workOwners: { owner: WorkOwner; other?: WorkOwner | undefined } | undefined;
    if (providedCount !== 1) {
      throw ctx.fail(
        'invalid_identifier_args',
        providedCount === 0
          ? 'Provide one of celex_number, eli_uri, or work_uri.'
          : 'Provide only one of celex_number, eli_uri, or work_uri, not multiple.',
      );
    } else if (celexInput) {
      requestedCelex = celexInput;
    } else if (eliInput) {
      // Every row of the ELI's work carries its CELEX, so the first is read.
      const [binding] = await withTimeoutAlternative(
        ctx,
        ELI_LOOKUP_ALTERNATIVE,
        resolveEliToWork(sparqlSvc, eliInput, ctx),
      );
      let resolvedCelex = CellarSparqlService.bindingValue(binding, 'celexNumber');
      const eliWorkUri = CellarSparqlService.bindingValue(binding, 'work');
      if (resolvedCelex && eliWorkUri && isConsolidatedCelex(resolvedCelex)) {
        knownWorks.set(resolvedCelex, eliWorkUri);
      }
      if (!resolvedCelex) {
        // #296 Step 4: secondary-legislation ELI fallback via identifiers notice.
        let eliUnchecked: string | undefined;
        const candidateCelex = deriveCelexFromEli(eliInput);
        if (candidateCelex) {
          const noticeResult = await contentSvc.fetchIdentifiersNotice(candidateCelex, ctx);
          if (noticeResult.kind === 'unchecked') {
            eliUnchecked = noticeResult.sentence;
          } else if (
            noticeResult.kind === 'found' &&
            eliMatchesNotice(eliInput, noticeResult.notice.elis)
          ) {
            const verified = await withTimeoutAlternative(
              ctx,
              ELI_LOOKUP_ALTERNATIVE,
              verifyNoticeWork(sparqlSvc, noticeResult.notice.workUri, candidateCelex, ctx),
            );
            if (verified.kind === 'full' || verified.kind === 'partial') {
              resolvedCelex = candidateCelex;
              knownWorks.set(candidateCelex, verified.workUri);
              if (verified.kind === 'partial') partialWorks.add(verified.workUri);
            }
          }
        }
        if (!resolvedCelex) {
          throw ctx.fail(
            'not_found',
            eliUnchecked
              ? `No CELLAR work found for ELI: ${eliInput}. ${eliUnchecked}`
              : `No CELLAR work found for ELI: ${eliInput}`,
          );
        }
      }
      requestedCelex = resolvedCelex;
    } else {
      // work_uri (#34): dereference the CELLAR work to its CELEX. A work with no
      // CELEX (some CONS_TEXT member/manifestation works) can't be fetched by the
      // CELEX-keyed flow — report that honestly, never as a mislabeled ELI. The
      // refine already guaranteed the URI is safe to interpolate inside <...>.
      //
      // A national implementing measure carries one CELEX per directive it was
      // notified against, each an alias of the same work, so none is canonical
      // (#104). The lowest serves, the order eurlex_get_relations reads a work's
      // CELEX in, and the count rides the same query for the notice below.
      const safeWorkUri = workUriInput as string;
      /**
       * A `resource/celex/{CELEX}` alias is `owl:sameAs` its work, not a work with
       * triples of its own, so it is served as the CELEX it names (#147) when a work
       * carries that CELEX. A `do_not_index` copy's alias (`…_1`), a second work's
       * (`…_EXT`), and some summaries' (`…_SUM`, `…_INF`) name a CELEX none carries,
       * yet each of those suffixes also ends CELEX numbers CELLAR holds, as national
       * measures' `…CZE_225030` does, so no suffix tells them apart: the CELEX
       * resolution the read sends anyway decides, sent here before the read instead,
       * and only its miss is looked up as an alias (#233).
       */
      const aliasCelex = celexOfAliasUri(safeWorkUri);
      const aliasWorkUri = aliasCelex
        ? (await resolveWork(aliasCelex)).works.get(aliasCelex)
        : undefined;
      if (aliasCelex && aliasWorkUri) {
        requestedCelex = aliasCelex;
        if (isConsolidatedCelex(aliasCelex)) knownWorks.set(aliasCelex, aliasWorkUri);
      } else {
        let resolvedCelex: string | undefined;
        let celexCount = 0;
        if (!aliasCelex) {
          const checkSummary =
            safeWorkUri.length <= SOURCE_WORK_URI_MAX_LENGTH && isCellarWorkUri(safeWorkUri);
          const summarySelect = checkSummary ? ' (MAX(STR(?summaryKind)) AS ?summaryType)' : '';
          const summaryPattern = checkSummary
            ? `\n  OPTIONAL { <${safeWorkUri}> cdm:work_has_resource-type ?summaryKind . FILTER(?summaryKind = <${SUMMARY_TYPE}>) }`
            : '';
          const [deref] = await withTimeoutAlternative(
            ctx,
            WORK_LOOKUP_ALTERNATIVE,
            sparqlSvc.query(
              `SELECT (MIN(STR(?celexValue)) AS ?celex) (COUNT(DISTINCT ?celexValue) AS ?celexCount) (MIN(STR(?celexAliasValue)) AS ?celexAlias) (MIN(STR(?consDateValue)) AS ?consDate)${summarySelect} WHERE {${summaryPattern}\n  OPTIONAL { <${safeWorkUri}> cdm:resource_legal_id_celex ?celexValue . }\n  OPTIONAL {\n    <${safeWorkUri}> cdm:act_consolidated_date ?consDateValue ;\n      <http://www.w3.org/2002/07/owl#sameAs> ?celexAliasValue .\n    FILTER(STRSTARTS(STR(?celexAliasValue), "${CELEX_ALIAS_NAMESPACE}"))\n  }\n}`,
              ctx,
            ),
          );
          const ownCelex = CellarSparqlService.bindingValue(deref, 'celex');
          const ownCount = Number(CellarSparqlService.bindingValue(deref, 'celexCount'));
          const celexAlias = CellarSparqlService.bindingValue(deref, 'celexAlias');
          const consDate = CellarSparqlService.bindingValue(deref, 'consDate');
          const fallbackCelex =
            !ownCelex && consDate && celexAlias?.startsWith(CELEX_ALIAS_NAMESPACE)
              ? decodeCelexAlias(celexAlias)
              : undefined;
          resolvedCelex = ownCelex ?? (fallbackCelex || undefined);
          if (
            !resolvedCelex &&
            checkSummary &&
            CellarSparqlService.bindingValue(deref, 'summaryType') === SUMMARY_TYPE
          ) {
            return serveSummary(safeWorkUri);
          }
          celexCount = ownCelex ? ownCount : fallbackCelex ? 1 : ownCount;
          if (resolvedCelex && isConsolidatedCelex(resolvedCelex)) {
            knownWorks.set(resolvedCelex, safeWorkUri);
          }
        }
        if (!resolvedCelex) {
          /**
           * The dereference returns nothing for a URI CELLAR doesn't hold, a resource
           * that is no work (a EuroVoc concept), a work without a CELEX, an
           * expression, manifestation, or item (`….0006`, `….0006.03`,
           * `….0006.03/DOC_1`), which carries its work's CELEX only through the work,
           * and an `owl:sameAs` alias of a work or of one of those
           * (`resource/eli/…/oj`, `resource/oj/JOL_…`), which holds no triples of its
           * own. On the miss path only, one query finds the work such a URI names
           * (#158, #228, #233); failing that, one more tells a work without a CELEX —
           * a resource whose type is cdm:work or a subclass of it — from every other
           * URI. A `resource/celex/` alias whose CELEX no work carries skips the
           * dereference, which an alias never answers. No CELLAR resource has a URI
           * longer than SOURCE_WORK_URI_MAX_LENGTH, so a longer one is not looked up as
           * an alias or below a work, as eurlex_get_relations does not look it up.
           */
          const [owner, otherOwner] =
            safeWorkUri.length <= SOURCE_WORK_URI_MAX_LENGTH
              ? await withTimeoutAlternative(
                  ctx,
                  WORK_LOOKUP_ALTERNATIVE,
                  resolveWorkOwners(sparqlSvc, safeWorkUri, ctx),
                )
              : [];
          if (owner) {
            if (!owner.celex) {
              throw ctx.fail(
                'not_found',
                `work_uri names ${describeOwner(owner)}, which carries no CELEX number and cannot be fetched as a document: ${safeWorkUri}`,
              );
            }
            workOwners = { owner, other: otherOwner };
            resolvedCelex = owner.celex;
            celexCount = owner.celexCount;
            if (owner.holdsCelexAlias && isConsolidatedCelex(owner.celex)) {
              knownWorks.set(owner.celex, owner.work);
            }
          } else if (aliasCelex) {
            // #296 Step 1–2: before reporting a resource/celex/{CELEX} alias missing,
            // check CELLAR's identifiers notice so newly published partial acts recover
            // consistently with celex_number and eurlex_get_relations.
            const fallback =
              aliasCelex.length <= SOURCE_CELEX_MAX_LENGTH
                ? await resolveCelexViaNotice(sparqlSvc, contentSvc, aliasCelex, ctx)
                : ({ kind: 'not_found' } as const);
            if (fallback.kind === 'full' || fallback.kind === 'partial') {
              resolvedCelex = aliasCelex;
              knownWorks.set(aliasCelex, fallback.workUri);
              if (fallback.kind === 'partial') partialWorks.add(fallback.workUri);
            } else {
              const resolverUnchecked =
                fallback.kind === 'unchecked' ? fallback.sentence : undefined;
              // An alias holds no triples a probe could read: the CELEX it names is the miss.
              const miss = celexMissError(
                `No CELLAR work found for CELEX: ${aliasCelex}`,
                { kind: 'none' },
                resolverUnchecked,
              );
              throw ctx.fail('not_found', miss.message, miss.data, miss.options);
            }
          } else {
            // #296 bare work_uri fold-in: when a bare CELLAR work URI misses both
            // dereference and owner lookup, check CELLAR's identifiers notice before
            // probing so a newly published partial act recovers while copy/summary
            // works remain rejected by Step 2 SPARQL verification.
            let workUriUnchecked: string | undefined;
            if (isCellarWorkUri(safeWorkUri) && safeWorkUri.length <= SOURCE_WORK_URI_MAX_LENGTH) {
              const noticeResult = await contentSvc.fetchIdentifiersNoticeByWorkUri(
                safeWorkUri,
                ctx,
              );
              if (noticeResult.kind === 'unchecked') {
                workUriUnchecked = noticeResult.sentence;
              } else if (noticeResult.kind === 'found') {
                const sortedCelex = noticeResult.notice.celexNumbers.toSorted();
                const lowestCelex = sortedCelex[0];
                if (lowestCelex) {
                  const verified = await withTimeoutAlternative(
                    ctx,
                    WORK_LOOKUP_ALTERNATIVE,
                    verifyNoticeWork(sparqlSvc, safeWorkUri, lowestCelex, ctx),
                  );
                  if (verified.kind === 'full' || verified.kind === 'partial') {
                    resolvedCelex = lowestCelex;
                    celexCount = sortedCelex.length;
                    knownWorks.set(lowestCelex, safeWorkUri);
                    if (verified.kind === 'partial') partialWorks.add(safeWorkUri);
                  }
                }
              }
            }
            if (!resolvedCelex) {
              // One row for a URI CELLAR holds triples for, binding ?type when its type is
              // cdm:work or a subclass: no row is an unknown URI, a row without ?type a
              // resource that is no work (a EuroVoc concept, an authority-table entry).
              const [probe] = await withTimeoutAlternative(
                ctx,
                WORK_LOOKUP_ALTERNATIVE,
                sparqlSvc.query(
                  `SELECT ?p ?type WHERE {\n  { SELECT ?p WHERE { <${safeWorkUri}> ?p ?o } LIMIT 1 }\n  OPTIONAL { <${safeWorkUri}> a ?type . ?type <http://www.w3.org/2000/01/rdf-schema#subClassOf>* cdm:work }\n} LIMIT 1`,
                  ctx,
                ),
              );
              const uncheckedSuffix = workUriUnchecked ? `. ${workUriUnchecked}` : '';
              if (CellarSparqlService.bindingValue(probe, 'type')) {
                throw ctx.fail(
                  'not_found',
                  `This CELLAR work carries no CELEX number and cannot be fetched as a document: ${safeWorkUri}${uncheckedSuffix}`,
                );
              }
              throw ctx.fail(
                'not_found',
                `No CELLAR work found for work URI: ${safeWorkUri}${uncheckedSuffix}`,
                probe
                  ? {
                      recovery: {
                        hint: safeWorkUri.startsWith(EUROVOC_CONCEPT_NAMESPACE)
                          ? EUROVOC_CONCEPT_RECOVERY
                          : NON_WORK_RECOVERY,
                      },
                    }
                  : undefined,
              );
            }
          }
        }
        requestedCelex = resolvedCelex;
        if (celexCount > 1) {
          celexNotice = `This work carries ${celexCount} CELEX numbers, each naming the same document; served the lowest, ${resolvedCelex}. Pass celex_number to serve it under a specific one.`;
        }
      }
    }

    const today = new Date().toISOString().slice(0, 10);

    // Metadata fetch (#33): one query per multi-valued dimension, never a
    // cross-product. The old single query was a LIMIT-20 cross-product of author ×
    // legalBasis × eurovoc, so a heavily-classified act could drop source rows
    // before aggregation — and authors were read from the first row only, losing
    // co-legislators. Each dimension now gets its own query (as
    // relation-traversal.ts runs one per relation type); the core query carries the
    // single-valued fields. No dimension can truncate another.
    //
    // The CELEX resolves to one work first (#97): CELLAR holds some CELEX numbers
    // under several works, and a CELEX-keyed join would read the union of all of
    // them. Every metadata query then keys on the resolved work's IRI.
    //
    // A consolidated text records none of its act's metadata — its author is the
    // Publications Office's provisional-data code, with no in-force flag, subjects,
    // or legal basis — so those come from its linked base act (#110), while its
    // identity (type, date, title, work) stays its own. `consolidationContext`
    // arrives from the consolidation lookup, awaited alongside the resolution so it
    // adds no serial round trip, and also tells whether this call is serving
    // `current_consolidated_celex` so unmerged amending acts (#217) ride the same
    // metadata batch.
    const fetchMetadata = async (
      celex: string,
      consolidationContext: Promise<ConsolidationContext> | undefined,
    ) => {
      let consolidationData: ConsolidationContext | undefined;
      let workUri: string | undefined;
      let identityNotice: string | undefined;
      if (isConsolidatedCelex(celex)) {
        // One-read consolidated resolution (#295): reuse the work URI already returned
        // by findConsolidation, resolveEliToWork, work_uri dereference, resolveWorkOwners,
        // or held.current instead of emitting a second resolveCelexWorks query.
        consolidationData = await consolidationContext;
        workUri =
          knownWorks.get(celex) ??
          (consolidationData?.current?.celex === celex
            ? consolidationData.current.workUri
            : undefined) ??
          (celex === requestedCelex ? consolidationData?.requestedWorkUri : undefined);
        if (!workUri && consolidationData?.current?.celex === celex) {
          workUri = (await resolveWork(celex)).works.get(celex);
        }
      } else {
        const known = knownWorks.get(celex);
        if (known) {
          consolidationData = await consolidationContext;
          workUri = known;
        } else {
          const [resolved, consData] = await Promise.all([
            resolveWork(celex),
            consolidationContext,
          ]);
          consolidationData = consData;
          workUri = resolved.works.get(celex);
          identityNotice = resolved.notice;
        }
      }
      const baseAct = consolidationData?.base;
      if (!workUri) return null;
      const actWork = baseAct?.workUri ?? workUri;
      const currentConsolidated =
        baseAct && consolidationData?.current?.celex === celex
          ? consolidationData.current
          : undefined;
      // Two of the in-force reasons (#111) ride the core query as aggregates: the
      // latest end of validity and the CELEX of every act explicitly repealing this
      // one. The end date aggregates over STR(): CELLAR computes a grouped MIN/MAX
      // over an OPTIONAL xsd:date wrongly. The open-ended placeholder is filtered
      // inside its OPTIONAL, so the MAX sees only real dates on an act that records
      // one alongside it. The third, the earliest entry into force, is the first of
      // the dates of effect the citation query reads.
      //
      // A case-law record's ECLI rides it too (#117), by eurlex_lookup_celex's
      // rule: the resolved work's own, else the lowest any work of the CELEX
      // records, since the canonical work can carry none while a copy does.
      const caseLaw = isCaseLawCelex(celex);
      const ecliSelect = caseLaw
        ? '\n  (MIN(STR(?ownEcli)) AS ?ecli) (MIN(STR(?celexEcli)) AS ?anyEcli)'
        : '';
      const ecliPatterns = caseLaw
        ? `
  OPTIONAL { <${workUri}> cdm:case-law_ecli ?ownEcli . }
  OPTIONAL {
    ?celexWork cdm:resource_legal_id_celex ${celexLiteral(celex)} .
    ?celexWork cdm:case-law_ecli ?celexEcli .
  }`
        : '';
      // The rulings against an act (#256) ride it as well, so an act struck down is never
      // served as if CELLAR recorded no ruling. A case-law record reads its own fate among
      // the case-law facts.
      const rulingsSelect = caseLaw ? '' : `\n  ${VOIDING_RULINGS_SELECT}`;
      const rulingsPattern = caseLaw ? '' : voidingRulingsPattern(actWork);
      // The title is read in English and, for any other language, in that language
      // too (#133), each through its own expression variable: which one is served
      // is known only once the body settles on a language, and the metadata stays
      // one query. MAX(STR()) rather than SAMPLE picks the same title on every call
      // when the work carries several in that language.
      const languageTitleSelect =
        language === 'EN' ? '' : '\n  (MAX(STR(?languageTitleValue)) AS ?languageTitle)';
      const languageTitlePattern =
        language === 'EN'
          ? ''
          : `
  OPTIONAL {
    ?languageExpr cdm:expression_belongs_to_work <${workUri}> .
    ?languageExpr cdm:expression_uses_language <${LANGUAGE_AUTHORITY_URI}${LANGUAGE_TO_ISO_639_2[language].toUpperCase()}> .
    ?languageExpr cdm:expression_title ?languageTitleValue .
  }`;
      // The citation facts (#169) have their own query (#173), run beside the core
      // one: the served work's ELI, and the act's OJ reference, typed dates of
      // effect, and transposition deadlines. Folded into the core query, their
      // OPTIONALs multiplied its rows and cost more than the two queries run apart.
      //
      // Every type of the work rides as one space-separated `?type` (#197), as on
      // search rows, and the English title as its greatest value, so an empty title
      // literal CELLAR records beside the real one (12020W/PRO/01) never wins. The
      // row is one per date and in-force flag, whatever the row order.
      const citationQuery = actCitationQuery(workUri, actWork, baseAct ? baseAct.celex : celex);
      const coreQuery = `
SELECT ?date ?inForce
  (MAX(STR(?workCelex)) AS ?ownCelex)
  (MAX(STR(?linkedSummary)) AS ?summaryLink)
  (MAX(STR(?linkedProposal)) AS ?proposalLink)
  (GROUP_CONCAT(DISTINCT STR(?typeValue); separator=" ") AS ?type)
  (MAX(STR(?consDateValue)) AS ?consDate)
  (MAX(STR(?titleValue)) AS ?title)
  (MAX(STR(?endOfValidityDate)) AS ?endOfValidity)
  (GROUP_CONCAT(DISTINCT STR(?incompleteWork); separator=" ") AS ?incompleteRepealers)
  (GROUP_CONCAT(DISTINCT STR(?repealerCelex); separator=" ") AS ?repealedBy)${rulingsSelect}${ecliSelect}${languageTitleSelect}
WHERE {${ecliPatterns}
  OPTIONAL { <${workUri}> cdm:resource_legal_id_celex ?workCelex . }
  OPTIONAL { ?linkedSummary cdm:summary_legislation_eu_summarizes_resource_legal <${actWork}> ; cdm:summary_legislation_eu_obsolete false . }
  OPTIONAL { ?linkedProposal ${PROPOSES_AMENDMENT} <${actWork}> . }
  OPTIONAL { <${workUri}> cdm:work_has_resource-type ?typeValue . }
  OPTIONAL { <${workUri}> cdm:work_date_document ?date . }
  OPTIONAL { <${workUri}> cdm:act_consolidated_date ?consDateValue . }
  OPTIONAL {
    ?expr cdm:expression_belongs_to_work <${workUri}> .
    ?expr cdm:expression_uses_language <${ENG_LANGUAGE_URI}> .
    ?expr cdm:expression_title ?titleValue .
  }${languageTitlePattern}
  OPTIONAL { <${actWork}> cdm:resource_legal_in-force ?inForce . }
  OPTIONAL {
    <${actWork}> cdm:resource_legal_date_end-of-validity ?endOfValidityDate .
    FILTER(STR(?endOfValidityDate) != "${OPEN_ENDED_VALIDITY}")
  }
  OPTIONAL {
    ?repealer cdm:resource_legal_repeals_resource_legal <${actWork}> .
    ?repealer cdm:resource_legal_id_celex ?repealerCelex .
  }
  OPTIONAL {
    ?incompleteWork cdm:resource_legal_repeals_resource_legal <${actWork}> .
    ${INCOMPLETE_WORK}
  }${rulingsPattern}
} GROUP BY ?date ?inForce LIMIT 5`;
      // Legal bases and EuroVoc subjects resolve inline (#67): each dimension
      // query joins the identifying literal (CELEX / language-filtered
      // skos:prefLabel) as an OPTIONAL and groups per URI, so the label rides the
      // same round trip and a URI with no label still yields its row. Anchoring on
      // VALUES ?work + BIND(IF(EXISTS ...)) with the pattern inside OPTIONAL (#299)
      // returns a sentinel row distinguishing a zero-row full replica ("1") from a
      // split-brain partial replica ("0") with zero extra requests.
      const legalBasisQuery = `
SELECT ?legalBasis (SAMPLE(?celexValue) AS ?celex) ?hasCelex WHERE {
  VALUES ?work { <${actWork}> }
  BIND(IF(EXISTS { ?work cdm:resource_legal_id_celex ?_c . }, 1, 0) AS ?hasCelex)
  OPTIONAL {
    <${actWork}> cdm:resource_legal_based_on_resource_legal ?legalBasis .
    OPTIONAL { ?legalBasis cdm:resource_legal_id_celex ?celexValue . }
  }
} GROUP BY ?legalBasis ?hasCelex LIMIT ${META_DIMENSION_LIMIT}`;
      const eurovocQuery = `
SELECT ?eurovoc (SAMPLE(?labelValue) AS ?label) ?hasCelex WHERE {
  VALUES ?work { <${actWork}> }
  BIND(IF(EXISTS { ?work cdm:resource_legal_id_celex ?_c . }, 1, 0) AS ?hasCelex)
  OPTIONAL {
    <${actWork}> cdm:work_is_about_concept_eurovoc ?eurovoc .
    OPTIONAL {
      ?eurovoc skos:prefLabel ?labelValue .
      FILTER(LANG(?labelValue) = "${language.toLowerCase()}")
    }
  }
} GROUP BY ?eurovoc ?hasCelex LIMIT ${META_DIMENSION_LIMIT}`;

      const nationalQuery = `SELECT ?field (MIN(STR(?rawValue)) AS ?value) ?hasCelex WHERE {
  VALUES ?work { <${workUri}> }
  BIND(IF(EXISTS { ?work cdm:resource_legal_id_celex ?_c . }, 1, 0) AS ?hasCelex)
  OPTIONAL {
    VALUES (?predicate ?field) {
      (cdm:measure_national_implementing_name_official_journal "journal")
      (cdm:measure_national_implementing_number_official_journal "number")
      (cdm:measure_national_implementing_page_official_journal "pages")
      (cdm:measure_national_implementing_date_official_journal "publication_date")
      (cdm:measure_national_implementing_date_notification "notification_date")
    }
    <${workUri}> ?predicate ?rawValue .
  }
} GROUP BY ?field ?hasCelex LIMIT 5`;
      // A case-law record reads the facts CELLAR records on the case (#178), from
      // its resolved work; any other act the legislative procedures it belongs to
      // (#180), from its base act for a consolidated text. No case-law work links
      // to a procedure dossier, so each kind sends only the query that can match.
      // The article locations the act's amending acts changed (#188) are read
      // alongside, for legislation only, and matched to the articles setting its dates
      // of effect once the citation row is in.
      //
      // The corrigenda (#242) are read for the work served, never a consolidated text's
      // base act: no corrigendum corrects a consolidated text (none of the 29,722
      // corrects edges targets a sector-0 work, 2026-12-18), so one is not asked about.
      // Case law sends no read either; eurlex_get_relations lists its rectification
      // orders under corrected_by. Best-effort, as the unmerged-amendments read is, each
      // ending at its own deadline inside the budget the call's queries share.
      const [
        coreBindings,
        citationBindings,
        agents,
        legalBasisBindings,
        eurovocBindings,
        nationalBindings,
        caseLawFacts,
        proceduresResult,
        dateAmendmentBindings,
        unmergedAmendments,
        corrigenda,
      ] = await Promise.all([
        sparqlSvc.query(coreQuery, ctx),
        sparqlSvc.query(citationQuery, ctx),
        fetchWorkAgents(sparqlSvc, actWork, ctx),
        sparqlSvc.query(legalBasisQuery, ctx),
        sparqlSvc.query(eurovocQuery, ctx),
        celex.startsWith('7') ? sparqlSvc.query(nationalQuery, ctx) : Promise.resolve([]),
        caseLaw
          ? fetchCaseLawFacts(sparqlSvc, [workUri], CASE_LAW_FACTS, ctx)
          : Promise.resolve(undefined),
        caseLaw
          ? Promise.resolve({ procedures: [], partialMetadata: false })
          : fetchLegislativeProcedures(sparqlSvc, actWork, ctx),
        caseLaw ? Promise.resolve([]) : sparqlSvc.query(dateAmendmentsQuery(actWork), ctx),
        currentConsolidated && !caseLaw
          ? fetchUnmergedAmendments(sparqlSvc, actWork, currentConsolidated.asOf, today, ctx)
          : Promise.resolve(undefined),
        caseLaw || isConsolidatedCelex(celex)
          ? Promise.resolve(undefined)
          : fetchCorrigenda(sparqlSvc, workUri, ctx),
      ]);

      /** One entry per distinct URI, carrying the companion literal when bound. */
      const collectResolved = (
        bindings: SparqlBinding[],
        uriVariable: string,
        literalVariable: string,
      ): { uri: string; literal?: string }[] => {
        const byUri = new Map<string, string | undefined>();
        for (const b of bindings) {
          const uri = CellarSparqlService.bindingValue(b, uriVariable);
          if (!uri) continue;
          const literal = CellarSparqlService.bindingValue(b, literalVariable);
          if (!byUri.has(uri) || (literal && !byUri.get(uri))) byUri.set(uri, literal);
        }
        return [...byUri].map(([uri, literal]) => ({ uri, ...(literal ? { literal } : {}) }));
      };

      const hasMissingCelex = (bindings: readonly SparqlBinding[]) =>
        bindings.some((b) => CellarSparqlService.bindingValue(b, 'hasCelex') === '0');

      const first = coreBindings[0];
      const [summaries, proposalGuidance] = await Promise.all([
        CellarSparqlService.bindingValue(first, 'summaryLink')
          ? fetchLegislationSummaries(sparqlSvc, actWork, language, ctx)
          : [],
        CellarSparqlService.bindingValue(first, 'proposalLink')
          ? proposalNotice(sparqlSvc, actWork, ctx)
          : undefined,
      ]);
      const citation = readActCitation(citationBindings[0]);
      const nationalMeasure = NationalMeasureSchema.parse(
        Object.fromEntries(
          nationalBindings.flatMap((binding) => {
            const field = CellarSparqlService.bindingValue(binding, 'field');
            const raw = CellarSparqlService.bindingValue(binding, 'value');
            // publication_date and notification_date carry CELLAR's undated placeholder too.
            const value = field?.endsWith('_date') ? cellarDate(raw) : raw;
            return field && value ? [[field, value]] : [];
          }),
        ),
      );
      const ownCelex = CellarSparqlService.bindingValue(first, 'ownCelex');
      const consDate = cellarDate(CellarSparqlService.bindingValue(first, 'consDate'));
      const unlinkedPartialConsolidated =
        isConsolidatedCelex(celex) && !baseAct && consDate !== undefined;
      const actWorkPartial =
        !unlinkedPartialConsolidated &&
        (isActCitationPartial(citationBindings[0]) ||
          agents.partialMetadata ||
          hasMissingCelex(legalBasisBindings) ||
          hasMissingCelex(eurovocBindings) ||
          proceduresResult.partialMetadata);
      const partialMetadata =
        partialWorks.has(workUri) ||
        (!ownCelex && !(isConsolidatedCelex(celex) && consDate !== undefined)) ||
        actWorkPartial ||
        hasMissingCelex(nationalBindings);
      const resourceType =
        resolveResourceTypeLabels(CellarSparqlService.bindingValue(first, 'type')) ??
        (consDate ? resolveResourceTypeLabels(CONS_TEXT_RESOURCE_TYPE_URI) : undefined);
      const date = cellarDate(CellarSparqlService.bindingValue(first, 'date')) ?? consDate;
      return {
        workUri,
        identityNotice,
        partialMetadata,
        summaries,
        proposalGuidance,
        nationalMeasure: Object.keys(nationalMeasure).length ? nationalMeasure : undefined,
        baseActCelex: baseAct?.celex,
        resourceType,
        date,
        title: CellarSparqlService.bindingValue(first, 'title'),
        languageTitle: CellarSparqlService.bindingValue(first, 'languageTitle'),
        ecli:
          CellarSparqlService.bindingValue(first, 'ecli') ||
          CellarSparqlService.bindingValue(first, 'anyEcli'),
        inForce: CellarSparqlService.parseBoolean(
          CellarSparqlService.bindingValue(first, 'inForce'),
        ),
        // Every date of effect is a real cdm:resource_legal_date_entry-into-force value
        // (#187), sorted by date, so the first is the earliest entry into force.
        entryIntoForce: citation.dates_of_effect?.[0]?.date,
        // The MAX sees a no-date value only when the act records no real end date (#187).
        endOfValidity: cellarDate(CellarSparqlService.bindingValue(first, 'endOfValidity'))?.slice(
          0,
          10,
        ),
        incompleteRepealers: CellarSparqlService.bindingValue(first, 'incompleteRepealers'),
        repealedBy: (CellarSparqlService.bindingValue(first, 'repealedBy') ?? '')
          .split(' ')
          .filter(Boolean)
          .sort(),
        voidingRulings: readVoidingRulings(first),
        citation,
        agents,
        legalBases: collectResolved(legalBasisBindings, 'legalBasis', 'celex').map(
          ({ uri, literal }) => ({ work_uri: uri, ...(literal ? { celex_number: literal } : {}) }),
        ),
        eurovoc: collectResolved(eurovocBindings, 'eurovoc', 'label').map(({ uri, literal }) => ({
          concept_uri: uri,
          ...(literal ? { label: literal } : {}),
        })),
        caseLawFacts: caseLawFacts?.get(workUri),
        procedures: proceduresResult.procedures,
        dateAmendments: readDateAmendments(
          dateAmendmentBindings,
          citationBindings[0],
          citation.deadlines,
        ),
        unmergedAmendments,
        corrigenda,
      };
    };

    const fetchBody = (celex: string) =>
      input.content_mode === 'metadata_only'
        ? Promise.resolve(null)
        : contentSvc.fetchContent(celex, language, format, bodyRequest);

    // Consolidation lookup + opt-in resolution (#29, #109). The lookup keys on the
    // CELEX alone, so it starts at once and runs concurrently with CELEX
    // resolution, the metadata, and the body. It names the act's current
    // consolidated version and, for a consolidated text, its base act, which
    // fetchMetadata awaits alongside the resolution. resolve "current_consolidated"
    // must know which work to serve before fetching, so it awaits the lookup first
    // — an inherent serial step on the opt-in path only. Whichever text is served,
    // the lookup's base act is its base when it is a consolidated text.
    const consolidation = findConsolidation(sparqlSvc, requestedCelex, ctx);
    const contextOf = (celex: string) => (isConsolidatedCelex(celex) ? consolidation : undefined);

    let servedCelex = requestedCelex;
    let metaResult: Awaited<ReturnType<typeof fetchMetadata>>;
    let body: Awaited<ReturnType<typeof fetchBody>>;
    let context: Awaited<typeof consolidation>;

    if (input.resolve === 'current_consolidated') {
      context = await consolidation;
      servedCelex = context.current?.celex ?? requestedCelex;
      [metaResult, body] = await Promise.all([
        fetchMetadata(
          servedCelex,
          isConsolidatedCelex(servedCelex) ? Promise.resolve(context) : undefined,
        ),
        fetchBody(servedCelex),
      ]);
    } else {
      [metaResult, body, context] = await Promise.all([
        fetchMetadata(requestedCelex, contextOf(requestedCelex)),
        fetchBody(requestedCelex),
        consolidation,
      ]);
    }

    ctx.log.info('Document metadata fetch', {
      requestedCelex,
      servedCelex,
      currentConsolidated: context.current?.celex,
    });

    /**
     * A celex_number no work holds can sit one numbering convention away from one
     * CELLAR holds (#196): on the miss path only, one query names them. Under resolve
     * "current_consolidated", a consolidated CELEX that names no work is served as
     * the current version of the one act whose consolidated versions carry its
     * number, with a notice; anything else held is named in the not_found.
     */
    let resolvedNotice: string | undefined;
    if (!metaResult) {
      const missedCelex = servedCelex;
      // #296 Step 1–2: before findHeldCelex, check CELLAR's identifiers notice on a
      // CELEX miss so a newly published act on a partial replica recovers without
      // hitting held-CELEX.
      let resolverUnchecked: string | undefined;
      if (
        celexInput &&
        missedCelex === requestedCelex &&
        missedCelex.length <= SOURCE_CELEX_MAX_LENGTH
      ) {
        const fallback = await resolveCelexViaNotice(sparqlSvc, contentSvc, missedCelex, ctx);
        if (fallback.kind === 'full' || fallback.kind === 'partial') {
          knownWorks.set(missedCelex, fallback.workUri);
          if (fallback.kind === 'partial') partialWorks.add(fallback.workUri);
          metaResult = await fetchMetadata(missedCelex, contextOf(missedCelex));
        } else if (fallback.kind === 'unchecked') {
          resolverUnchecked = fallback.sentence;
        }
      }
      if (!metaResult) {
        const held: HeldCelex =
          celexInput && missedCelex === requestedCelex
            ? await findHeldCelex(sparqlSvc, requestedCelex, ctx)
            : { kind: 'none' };
        if (held.kind === 'held' && held.current && input.resolve === 'current_consolidated') {
          const { base, celex, asOf, workUri } = held.current;
          servedCelex = celex;
          context = { base, current: { celex, asOf, ...(workUri ? { workUri } : {}) } };
          [metaResult, body] = await Promise.all([
            fetchMetadata(celex, Promise.resolve(context)),
            fetchBody(celex),
          ]);
          resolvedNotice = `No CELLAR work holds ${requestedCelex}, so resolve "current_consolidated" served ${celex}, the current consolidated version of ${base.celex}.`;
        }
        if (!metaResult) {
          const miss = celexMissError(
            `No CELLAR work found for CELEX: ${missedCelex}`,
            held,
            resolverUnchecked,
          );
          throw ctx.fail('not_found', miss.message, miss.data, miss.options);
        }
      }
    }

    // Resolve the effective language before selecting the title and corrigenda.
    let availableLanguages: EurLexLanguage[] | undefined;
    if (body?.unavailabilityReason === 'no_representation') {
      const held = await fetchHeldLanguages(sparqlSvc, metaResult.workUri, language, ctx);
      if (held) {
        if (held.get(language)?.size || held.get('EN')?.size) {
          body = await contentSvc.recoverFromHoldings(
            servedCelex,
            metaResult.workUri,
            language,
            format,
            held,
            bodyRequest,
          );
        }
        if (!body.contentAvailable) availableLanguages = [...held.keys()].sort();
      }
    }

    // Step 2: assemble metadata, then shape the body per content_mode. The body
    // is one navigable mechanism — "metadata_only" skips the fetch entirely,
    // "full" returns the first per-call window, and "paged" returns a bounded
    // [offset, offset+limit) window with content_chars_total + has_more so the
    // tail is always reachable through subsequent calls. The same shaped
    // `content` feeds both structuredContent and format(); there is no separate
    // truncation downstream.
    const result: {
      celex_number: string;
      requested_celex?: string;
      work_uri?: string;
      title?: string;
      ecli?: string;
      formation?: string;
      referring_court?: string;
      subject_matter?: string;
      case_reference?: string;
      date?: string;
      eli?: string;
      oj_reference?: string;
      national_measure?: z.infer<typeof NationalMeasureSchema>;
      resource_type?: string;
      author_institution?: string;
      author_institutions?: string[];
      advocates_general?: string[];
      legal_basis?: { work_uri: string; celex_number?: string }[];
      eurovoc_subjects?: { concept_uri: string; label?: string }[];
      in_force?: boolean;
      declared_void_by_set_aside?: SetAsideVoidingRuling[];
      declared_invalid_by?: string[];
      repealed_by?: string[];
      entry_into_force?: string;
      dates_of_effect?: DateOfEffect[];
      deadlines?: Deadline[];
      end_of_validity?: string;
      transposition_deadlines?: string[];
      procedures?: LegislativeProcedure[];
      corrigenda?: Corrigendum[];
      legislation_summaries?: LegislationSummary[];
      base_act_celex?: string;
      is_superseded?: boolean;
      current_consolidated_celex?: string;
      consolidated_as_of?: string;
      content?: string;
      content_mode: string;
      content_available: boolean;
      content_status: 'not_requested' | 'available' | 'unavailable';
      content_unavailability_reason?: ContentUnavailabilityReason;
      available_languages?: EurLexLanguage[];
      content_omissions?: ContentOmissions;
      alternative_representations?: { format: 'pdf'; language: string; url: string }[];
      content_offset?: number;
      content_chars_returned?: number;
      content_chars_total?: number;
      has_more: boolean;
      language: string;
      requested_language?: string;
      language_fallback?: string;
      content_format: string;
      content_source?: 'pdf';
      outline?: ActHeading[];
      selection?: {
        requested: string[];
        matched: string[];
        missed: string[];
        sections_in_content?: number;
      };
      selected_sections?: SelectedSection[];
      structure_detected?: boolean;
    } & CaseLawFacts = {
      celex_number: servedCelex,
      content_mode: input.content_mode,
      content_available: false,
      content_status: input.content_mode === 'metadata_only' ? 'not_requested' : 'unavailable',
      has_more: false,
      language,
      content_format: format,
    };

    result.work_uri = metaResult.workUri;
    if (metaResult.summaries?.length) result.legislation_summaries = metaResult.summaries;
    if (metaResult.nationalMeasure) result.national_measure = metaResult.nationalMeasure;
    if (metaResult.baseActCelex) result.base_act_celex = metaResult.baseActCelex;
    // The title follows the language the body is served in (#133): the requested
    // language's expression title, or English when that language has none or the
    // body fell back to English. Without a body, the served language is the one
    // requested.
    const servedLanguage = body?.language ?? language;
    const servedTitle = (servedLanguage !== 'EN' && metaResult.languageTitle) || metaResult.title;
    let parsedAdvocateGeneral: string | undefined;
    if (metaResult.title && isCaseLawCelex(servedCelex)) {
      /**
       * A case-law title is CELLAR's "#"-joined segments (#117), decomposed by the
       * parser eurlex_get_cases shares (#116). The parser reads the English segment
       * shapes ("Judgment of the Court", "Request for a preliminary ruling from",
       * English month names), so case law parses its English title in every
       * language. The title becomes the parties (or the court/AG descriptor of a
       * case with none) only when every segment was placed and the descriptor's
       * date is the record's, so nothing the raw string carries is lost; otherwise
       * the raw English title stays. The court, date, and type are fields of their
       * own; `parsed.advocateGeneral` serves as fallback when CELLAR links no AG
       * agent (#267).
       */
      const parsed = parseCaseLawTitle(metaResult.title, metaResult.date);
      result.title = (parsed.complete && parsed.displayTitle) || metaResult.title;
      if (parsed.formation) result.formation = parsed.formation;
      if (parsed.referringCourt) result.referring_court = parsed.referringCourt;
      if (parsed.subjectMatter) result.subject_matter = parsed.subjectMatter;
      if (parsed.caseReference) result.case_reference = parsed.caseReference;
      parsedAdvocateGeneral = parsed.advocateGeneral;
    } else if (servedTitle) {
      result.title = servedTitle;
    }
    // #178: each case-law fact is present only when CELLAR records a value for it.
    Object.assign(result, metaResult.caseLawFacts, voidingRulingFields(metaResult.voidingRulings));
    if (metaResult.ecli) result.ecli = metaResult.ecli;
    if (metaResult.date) result.date = metaResult.date;
    if (metaResult.resourceType) result.resource_type = metaResult.resourceType;
    // #33: surface every author. author_institution stays the primary (first) for
    // back-compat; author_institutions carries the full set. Advocates General are
    // people, not institutions, so they get their own field (#96).
    const [primaryInstitution] = metaResult.agents.institutions;
    if (primaryInstitution) {
      result.author_institution = primaryInstitution;
      result.author_institutions = metaResult.agents.institutions;
    }
    if (metaResult.agents.advocatesGeneral.length > 0) {
      result.advocates_general = metaResult.agents.advocatesGeneral;
    } else if (parsedAdvocateGeneral) {
      result.advocates_general = [parsedAdvocateGeneral];
    }
    if (metaResult.legalBases.length > 0) result.legal_basis = metaResult.legalBases;
    if (metaResult.eurovoc.length > 0) result.eurovoc_subjects = metaResult.eurovoc;
    if (typeof metaResult.inForce === 'boolean') result.in_force = metaResult.inForce;

    // #111: why an act is not in force. Only a false in_force carries a reason — an
    // act in force can still be the target of a partial repeal — and only the parts
    // that explain it: an entry into force still ahead (UTC today), and an end of
    // validity (the query already excludes CELLAR's open-ended placeholder).
    if (metaResult.inForce === false) {
      if (metaResult.repealedBy.length > 0) result.repealed_by = metaResult.repealedBy;
      if (metaResult.entryIntoForce && metaResult.entryIntoForce > today) {
        result.entry_into_force = metaResult.entryIntoForce;
      }
      if (metaResult.endOfValidity) result.end_of_validity = metaResult.endOfValidity;
    }
    // #169: the citation facts hold whatever in_force says.
    const { citation } = metaResult;
    if (citation.eli) result.eli = citation.eli;
    if (citation.oj_reference) result.oj_reference = citation.oj_reference;
    if (citation.dates_of_effect) result.dates_of_effect = citation.dates_of_effect;
    if (citation.deadlines) result.deadlines = citation.deadlines;
    if (citation.transposition_deadlines) {
      result.transposition_deadlines = citation.transposition_deadlines;
    }
    if (metaResult.procedures.length > 0) result.procedures = metaResult.procedures;
    // #242: present only when CELLAR answered the read and records a corrigendum.
    if (metaResult.corrigenda?.kind === 'read' && metaResult.corrigenda.corrigenda.length > 0) {
      result.corrigenda = metaResult.corrigenda.corrigenda;
    }

    Object.assign(result, consolidationFields(servedCelex, context));
    const { current } = context;
    if (servedCelex !== requestedCelex) {
      result.requested_celex = requestedCelex;
    }

    /**
     * The work a work_uri names through the owning-work query. A `do_not_index` copy
     * (aliased `…_1`) or second work (`…_EXT`) carries a CELEX that resolves to another
     * work, the one read, so the notice names both (#233).
     */
    let ownerNotice: string | undefined;
    if (workOwners) {
      const { owner, other } = workOwners;
      const served =
        servedCelex !== requestedCelex
          ? `the current consolidated version ${servedCelex} in place of ${requestedCelex}`
          : metaResult.workUri !== owner.work
            ? `the work CELEX ${requestedCelex} resolves to, ${metaResult.workUri}`
            : `that work, CELEX ${requestedCelex}`;
      ownerNotice = `work_uri names ${describeOwner(owner)}${namesBelowWork(owner) ? ', not a work' : ''}; served ${served}. Pass the work URI or celex_number to address it directly.${other ? ` ${otherOwnerNotice(other)}` : ''}`;
    }

    // With no consolidated version in effect (so the requested text is the one
    // served) there is no staleness to report, but a consolidated text dated after
    // today, or a resolve that found only such versions, would otherwise pass
    // silently for a text that applies.
    let consolidationNotice: string | undefined;
    if (!current && context.requestedAsOf && context.requestedAsOf > today) {
      const baseAct = context.base ? `its base act (${context.base.celex})` : 'its act';
      consolidationNotice = `Consolidated version ${servedCelex} is dated ${context.requestedAsOf} and does not apply yet; no consolidated version of ${baseAct} is in effect.`;
    } else if (!current && context.pending && input.resolve === 'current_consolidated') {
      consolidationNotice = `No consolidated version of ${requestedCelex} is in effect yet (${context.pending.celex} applies from ${context.pending.asOf}), so resolve "current_consolidated" served the base act.`;
    }
    // #256: a consolidated text's rulings are its base act's, so the notice names that act.
    const rulingsNotice = voidingNotice(
      metaResult.voidingRulings,
      metaResult.baseActCelex ?? servedCelex,
    );
    // #217: amending acts dated after consolidated_as_of not yet merged into current_consolidated_celex.
    const unmergedNotice =
      current && servedCelex === current.celex && metaResult.unmergedAmendments
        ? unmergedAmendmentNotice(
            metaResult.unmergedAmendments,
            current.celex,
            current.asOf,
            context.base?.celex,
          )
        : undefined;
    // CELLAR may lag an amendment to a clause setting a date of effect or a deadline.
    const dateFields = [
      citation.dates_of_effect && 'dates_of_effect',
      citation.deadlines && 'deadlines',
    ]
      .filter(Boolean)
      .join(' or ');
    const amendmentNotice =
      metaResult.dateAmendments.length > 0
        ? dateAmendmentNotice(metaResult.dateAmendments, dateFields, current?.celex)
        : undefined;
    // #242: the corrigenda correcting the language served, or a read CELLAR did not answer.
    const correctionNotice = metaResult.corrigenda
      ? corrigendaNotice(
          metaResult.corrigenda,
          servedCelex,
          servedLanguage,
          body?.contentAvailable === true,
        )
      : undefined;

    /** Uncapped size of a structural selection, set only when the cap cut it. */
    let selectedCharsBeforeCap: number | undefined;
    let windowNotice: string | undefined;
    /** Deleting acts overlapping a returned consolidated XML window or selection (#269). */
    let deletedXmlNotice: string | undefined;
    /** Other matching headings when a `select` number matched multiple headings (#276). */
    let duplicateNotice: string | undefined;
    /** The numbered annexes a missed "ANNEX" selector could have meant (#156). */
    let annexNotice: string | undefined;
    /** Guidance when `select.paragraphs` runs on legislation, an unanchored body, or invalid ranges (#280). */
    let paragraphNotice: string | undefined;
    let pinpointNotice: string | undefined;
    let selectorFieldNotice: string | undefined;
    let rangeNotice: string | undefined;
    let caseLawStructure: Parameters<typeof truncationGuidance>[3];

    if (body) {
      if (body.contentOmissions) result.content_omissions = body.contentOmissions;
      if (body.alternativeRepresentations)
        result.alternative_representations = body.alternativeRepresentations;
      result.content_available = body.contentAvailable;
      result.content_status = body.contentAvailable ? 'available' : 'unavailable';
      result.language = body.language;
      if (body.language !== language) {
        result.requested_language = language;
      }
      if (body.languageFallback) {
        result.language_fallback = body.languageFallback;
      }
      if (!body.contentAvailable && body.unavailabilityReason) {
        result.content_unavailability_reason = body.unavailabilityReason;
      }
      if (availableLanguages) result.available_languages = availableLanguages;
      if (body.format === 'text') {
        result.content_format = body.format;
        result.content_source = 'pdf';
      }

      if (body.contentAvailable && body.content) {
        const full = body.content;
        const total = full.length;
        result.content_chars_total = total;

        // Headings are read in the language served, after any English fallback
        // (#107), by the parser the served CELEX calls for (#117). A Markdown body
        // arrives with its own, and with where its sections stop (#153), both read
        // once against the HTML it was rendered from so its quoted headings are
        // told apart (#106) and a judgment's section headings found; an html or
        // xml body carries its own markup and is parsed here.
        const structure = () =>
          body.headings
            ? {
                headings: body.headings,
                boundaries: body.boundaries ?? [],
                paragraphs: body.paragraphs,
                rankedBoundaries: body.rankedBoundaries,
                deletedSpans: undefined,
              }
            : readDocumentStructure(servedCelex, full, format, body.language);

        if (input.outline) {
          // Structure-only view: the detected headings and their offsets into the
          // same body the floor pages, no body text. Ignores offset/limit/select.
          // No parseable structure yields an empty outline, never an error. The
          // preamble's recitals collapse into one entry unless asked for one by
          // one (#118); select keeps resolving against every heading.
          const outline = structure().headings;
          result.outline = input.include_recitals ? outline : collapseRecitals(outline);
          result.structure_detected = outline.length > 0;
          result.content_chars_returned = 0;
          result.has_more = false;
        } else if (input.select) {
          // Structural selection: return only the requested sections' text. A miss
          // (bad number, or no structure at all) is reported in selection.missed
          // with no body returned — never the wrong section — and the paging floor
          // stays available. Applies on top of the requested format.
          //
          // #80: the join is a set of disjoint slices, so it takes the same
          // per-call ceiling as paged/full but NOT their continuation protocol —
          // has_more's recipe (offset + chars_returned) describes a contiguous
          // window and cannot resume here. The cut is disclosed through the
          // truncated enrichment, and selected_sections carries each section's own
          // source address so every one stays individually reachable through the
          // paging floor (#12).
          const {
            headings: located,
            boundaries,
            paragraphs = [],
            rankedBoundaries,
            deletedSpans,
          } = structure();
          const selectSelectors = input.select as SectionSelectors;
          const requestedParagraphs = Boolean(
            selectSelectors.paragraphs?.replaceAll(',', '').trim(),
          );
          result.structure_detected =
            located.length > 0 || (requestedParagraphs && paragraphs.length > 0);
          const selection = extractSections(
            full,
            located,
            selectSelectors,
            body.language,
            boundaries,
            rankedBoundaries,
            paragraphs,
          );
          result.selection = {
            requested: selection.requested,
            matched: selection.matched,
            missed: selection.missed,
          };
          result.selected_sections = selection.sections;
          result.has_more = false;
          if (selection.duplicateMatches?.length) {
            duplicateNotice = duplicateSelectionNotice(selection.duplicateMatches);
          }
          // "ANNEX" alone names a lone unnumbered annex; on an act whose annexes
          // are numbered it misses, so name the numbers that select one (#156).
          const numberedAnnexes = located.filter((h) => h.kind === 'annex' && h.number);
          if (selection.missed.includes('ANNEX') && numberedAnnexes[0]) {
            const labels = [...new Set(numberedAnnexes.map((h) => h.label))].join(', ');
            annexNotice = `No lone unnumbered annex matches "ANNEX": this act's annexes are numbered (${labels}). Select one by its number, e.g. annexes: "${numberedAnnexes[0].number}".`;
          }
          pinpointNotice = selection.pinpoints?.join(' ');
          selectorFieldNotice = selection.fieldHints?.join(' ');
          if (selection.invalidRanges?.length) {
            rangeNotice = `Use ascending positive integers, or ascending Roman numerals for chapters and annexes, expanding at most ${MAX_SELECTION_RANGE} entries across all ranges. Read longer spans with content_mode "paged" or "full".`;
          }
          if (requestedParagraphs && paragraphs.length === 0) {
            if (!isCaseLawCelex(servedCelex)) {
              paragraphNotice =
                'This body has no single identifiable run of numbered paragraphs. Use select.paragraphs for anchored case law or consecutively numbered guidance, or call with outline: true to find available sections.';
            } else {
              paragraphNotice =
                format === 'xml'
                  ? 'This xml case-law body has no numbered paragraph elements; read it with content_mode "paged" or "full".'
                  : `This ${format} case-law body has no numbered paragraph anchors; try format "xml" (Formex) or read it with content_mode "paged" or "full".`;
            }
          }
          const windowText = selection.text.slice(
            0,
            codePointBoundary(selection.text, MAX_CONTENT_LIMIT),
          );
          if (windowText.length < selection.text.length) {
            selectedCharsBeforeCap = selection.text.length;
            result.selection.sections_in_content = sectionsInJoinPrefix(
              full,
              selection.sections,
              windowText.length,
            );
          }
          result.content_chars_returned = windowText.length;
          if (windowText.length > 0) {
            result.content = windowText;
            if (format === 'xml' && deletedSpans?.length) {
              const acts = overlappingDeletedActs(
                deletedSpans,
                returnedSectionRanges(full, selection.sections, windowText.length),
              );
              if (acts !== undefined) deletedXmlNotice = formexDeletedNotice(acts);
            }
          }
        } else if (input.content_mode === 'full') {
          const windowText = full.slice(0, codePointBoundary(full, MAX_CONTENT_LIMIT));
          result.content = windowText;
          result.content_offset = 0;
          result.content_chars_returned = windowText.length;
          result.has_more = windowText.length < total;
          if (format === 'xml' && windowText.length > 0) {
            const acts = overlappingDeletedActs(parseFormexDeletedSpans(full), [
              { start: 0, end: windowText.length },
            ]);
            if (acts !== undefined) deletedXmlNotice = formexDeletedNotice(acts);
          }
        } else {
          // Bounded [offset, offset+limit) window over the full body. offset is
          // clamped to the body length so over-paging returns an empty window
          // (has_more false) rather than erroring, and limit to the window ceiling.
          const pagedLimit = clampLimit(ctx, input.limit, MAX_CONTENT_LIMIT);
          const { offset, windowText, notice } = contentWindow(full, input.offset, pagedLimit);
          windowNotice = notice;
          result.content_offset = offset;
          result.content_chars_returned = windowText.length;
          result.has_more = offset + windowText.length < total;
          if (windowText.length > 0) {
            result.content = windowText;
            if (format === 'xml') {
              const acts = overlappingDeletedActs(parseFormexDeletedSpans(full), [
                { start: offset, end: offset + windowText.length },
              ]);
              if (acts !== undefined) deletedXmlNotice = formexDeletedNotice(acts);
            }
          }
        }
        if (result.has_more && isCaseLawCelex(servedCelex)) caseLawStructure = structure();
      }
    }

    // Truncation disclosure. A contiguous window discloses through has_more plus a
    // continuation offset; a capped selection has no resumable offset, so it
    // discloses through this enrichment alone and points at the per-section
    // addresses instead (#80).
    // Both write the one notice field, so the other notices ride behind it: the rulings
    // against the act (#256) first, then the numbered-annex (#156), served-in-place (#196),
    // consolidation (#109), served-CELEX (#104), unmerged-amendment (#217), amended-date
    // (#188), and corrigenda (#242) ones.
    const omissionNotice = result.content_omissions
      ? contentOmissionNotice(result.content_omissions)
      : undefined;
    const gazetteNotice =
      result.content_status === 'unavailable' && result.national_measure?.journal
        ? `Retrieve this national measure from ${result.national_measure.journal} using the publication citation returned here. Notification does not establish complete transposition.`
        : undefined;
    const partialMetadataNotice = metaResult.partialMetadata ? PARTIAL_METADATA_NOTICE : undefined;
    const trailingNotice = [
      body?.notice,
      metaResult.proposalGuidance,
      metaResult.summaries === undefined
        ? 'CELLAR did not answer the lookup for legislation summaries.'
        : undefined,
      partialMetadataNotice,
      metaResult.identityNotice !== partialMetadataNotice ? metaResult.identityNotice : undefined,
      windowNotice,
      rulingsNotice,
      deletedXmlNotice,
      omissionNotice,
      gazetteNotice,
      duplicateNotice,
      annexNotice,
      paragraphNotice,
      pinpointNotice,
      selectorFieldNotice,
      rangeNotice,
      resolvedNotice,
      consolidationNotice,
      ownerNotice,
      celexNotice,
      unmergedNotice,
      metaResult.unmergedAmendments?.kind === 'checked'
        ? metaResult.unmergedAmendments.notice
        : undefined,
      metaResult.incompleteRepealers
        ? `CELLAR links repealing works without a CELEX or document date: ${metaResult.incompleteRepealers}. Retry later for complete repeal information.`
        : undefined,
      amendmentNotice,
      correctionNotice,
      metaResult.corrigenda?.kind === 'read' ? metaResult.corrigenda.notice : undefined,
    ]
      .filter(Boolean)
      .join(' ');
    const withTrailingNotice = (guidance: string) =>
      trailingNotice ? `${guidance} ${trailingNotice}` : guidance;
    if (result.has_more) {
      const nextOffset = (result.content_offset ?? 0) + (result.content_chars_returned ?? 0);
      const cap =
        input.content_mode === 'full'
          ? MAX_CONTENT_LIMIT
          : Math.max(result.content_chars_returned ?? 0, Math.min(input.limit, MAX_CONTENT_LIMIT));
      ctx.enrich.truncated({
        shown: result.content_chars_returned ?? 0,
        cap,
        guidance: withTrailingNotice(
          result.content_format === 'text'
            ? `Continue with content_mode="paged" and offset=${nextOffset}.`
            : truncationGuidance(servedCelex, result.resource_type, nextOffset, caseLawStructure),
        ),
      });
    } else if (selectedCharsBeforeCap !== undefined) {
      const shown = result.content_chars_returned ?? 0;
      const cut =
        shown === MAX_CONTENT_LIMIT
          ? `the ${MAX_CONTENT_LIMIT}-character body cap`
          : `${shown} UTF-16 units to keep the next character whole within the ${MAX_CONTENT_LIMIT}-unit body cap`;
      ctx.enrich.truncated({
        shown,
        cap: MAX_CONTENT_LIMIT,
        guidance: withTrailingNotice(
          `The selected sections total ${selectedCharsBeforeCap} characters and were cut at ${cut}. Read a section on its own with content_mode="paged", passing its offset and chars from selected_sections, or select fewer sections.`,
        ),
      });
    } else if (trailingNotice) {
      ctx.enrich.notice(trailingNotice);
    }

    return result;
  },

  format: (result) => {
    // Every value the tool did not author renders through escapeMarkdownInline,
    // so a CommonMark parse of content[] reads it back as structuredContent
    // carries it; the labels, separators, and list markers around it stay live.
    const esc = escapeMarkdownInline;
    const escList = (values: string[], separator = ', ') => values.map(esc).join(separator);
    // A heading holds one line, so a title with a line break gets its own line.
    const multiLineTitle =
      result.title !== undefined && (result.title.includes('\n') || result.title.includes('\r'));
    const lines: string[] = [
      `## ${result.celex_number ? esc(result.celex_number) : 'Legislation summary'}${result.title && !multiLineTitle ? ` — ${esc(result.title)}` : ''}\n`,
    ];
    const caseLaw = result.celex_number && isCaseLawCelex(result.celex_number);
    for (const summary of result.legislation_summaries ?? []) {
      lines.push(
        `**Legislation summary:** ${esc(summary.work_uri)}${summary.title ? ` — ${esc(summary.title)}` : ''}${summary.date ? ` (${esc(summary.date)})` : ''}`,
      );
    }
    if (multiLineTitle) lines.push(`**Title:** ${esc(result.title as string)}`);
    // A work CELLAR records as declared void or invalid no longer stands as given (#237,
    // #256), so the rulings that did it lead the record, before any field that reads as
    // current. Only a ruling can be set aside.
    if (result.declared_void_by) {
      const how = caseLaw ? 'set aside or annulled' : 'annulled';
      lines.push(`**Declared void (${how}) by:** ${escList(result.declared_void_by)}`);
    }
    if (result.declared_void_by_set_aside && result.declared_void_by_set_aside.length > 0) {
      lines.push(
        `**Annulling rulings set aside on appeal:** ${result.declared_void_by_set_aside
          .map(
            ({ ruling, set_aside_by }) => `${esc(ruling)} (set aside by ${escList(set_aside_by)})`,
          )
          .join('; ')}`,
      );
    }
    if (result.declared_invalid_by) {
      lines.push(`**Declared invalid by:** ${escList(result.declared_invalid_by)}`);
    }
    if (result.date) lines.push(`**Date:** ${esc(result.date)}`);
    if (result.eli) lines.push(`**ELI:** ${esc(result.eli)}`);
    if (result.oj_reference) lines.push(`**OJ reference:** ${esc(result.oj_reference)}`);
    if (result.national_measure) {
      const citation = result.national_measure;
      if (citation.journal) lines.push(`**National official journal:** ${esc(citation.journal)}`);
      if (citation.number) lines.push(`**Journal number:** ${esc(citation.number)}`);
      if (citation.pages) lines.push(`**Journal pages:** ${esc(citation.pages)}`);
      if (citation.publication_date)
        lines.push(`**Journal publication date:** ${esc(citation.publication_date)}`);
      if (citation.notification_date)
        lines.push(`**Notification date:** ${esc(citation.notification_date)}`);
    }
    if (result.content_omissions) {
      const { tables, images } = result.content_omissions;
      const omitted = [
        tables ? `${tables} table(s) are missing from the full source body.` : '',
        images ? `${images} image(s) of the full source body are not shown.` : '',
      ];
      lines.push(`**Source omissions:** ${omitted.filter(Boolean).join(' ')}`);
    }
    if (result.alternative_representations) {
      for (const representation of result.alternative_representations)
        lines.push(
          `**Alternative representation:** ${markdownLink(`${representation.format} (${representation.language})`, representation.url)}`,
        );
    }
    if (result.ecli) lines.push(`**ECLI:** ${esc(result.ecli)}`);
    if (result.resource_type) lines.push(`**Type:** ${esc(result.resource_type)}`);
    if (result.base_act_celex) lines.push(`**Base act:** ${esc(result.base_act_celex)}`);
    if (result.author_institution) lines.push(`**Author:** ${esc(result.author_institution)}`);
    if (result.author_institutions && result.author_institutions.length > 0) {
      lines.push(`**Authors:** ${escList(result.author_institutions)}`);
    }
    if (result.advocates_general && result.advocates_general.length > 0) {
      lines.push(`**Advocates General:** ${escList(result.advocates_general)}`);
    }
    if (result.formation) lines.push(`**Formation:** ${esc(result.formation)}`);
    if (result.referring_court) lines.push(`**Referring court:** ${esc(result.referring_court)}`);
    if (result.subject_matter) lines.push(`**Subject matter:** ${esc(result.subject_matter)}`);
    if (result.case_reference) lines.push(`**Case reference:** ${esc(result.case_reference)}`);
    if (result.countries) lines.push(`**Countries:** ${escList(result.countries)}`);
    if (result.procedure_types) {
      lines.push(`**Procedure types:** ${escList(result.procedure_types, '; ')}`);
    }
    if (result.subjects) lines.push(`**Subjects:** ${escList(result.subjects, '; ')}`);
    if (result.procedure_languages) {
      lines.push(`**Procedure languages:** ${escList(result.procedure_languages)}`);
    }
    if (result.appeals) lines.push(`**Appeals:** ${escList(result.appeals)}`);
    if (result.confirmed_by) lines.push(`**Confirmed by:** ${escList(result.confirmed_by)}`);
    if (typeof result.in_force === 'boolean') lines.push(`**In Force:** ${result.in_force}`);
    if (result.repealed_by && result.repealed_by.length > 0) {
      lines.push(`**Repealed by:** ${escList(result.repealed_by)}`);
    }
    if (result.end_of_validity) lines.push(`**End of validity:** ${esc(result.end_of_validity)}`);
    if (result.entry_into_force) {
      lines.push(`**Entry into force:** ${esc(result.entry_into_force)}`);
    }
    if (result.dates_of_effect && result.dates_of_effect.length > 0) {
      lines.push(
        `**Dates of effect:** ${result.dates_of_effect
          .map(({ date, type, provision }) => {
            const labels = [type, provision && esc(provision)].filter(Boolean);
            return labels.length > 0 ? `${esc(date)} (${labels.join(', ')})` : esc(date);
          })
          .join(', ')}`,
      );
    }
    if (result.deadlines?.length) {
      lines.push(
        `**Deadlines:** ${result.deadlines.map(({ date, provision }) => (provision ? `${esc(date)} (${esc(provision)})` : esc(date))).join(', ')}`,
      );
    }
    if (result.transposition_deadlines && result.transposition_deadlines.length > 0) {
      lines.push(`**Transposition deadlines:** ${escList(result.transposition_deadlines)}`);
    }
    // #180: one line per procedure, each field it carries labelled.
    for (const procedure of result.procedures ?? []) {
      const facts = [
        procedure.status && `status: ${procedure.status}`,
        procedure.withdrawal_date && `withdrawal date: ${esc(procedure.withdrawal_date)}`,
        procedure.adopted_acts && `adopted acts: ${escList(procedure.adopted_acts)}`,
      ].filter(Boolean);
      lines.push(
        `**Procedure:** ${esc(procedure.reference)}${facts.length > 0 ? ` — ${facts.join('; ')}` : ''}`,
      );
    }
    // #242: one line per corrigendum, its date when recorded and its languages.
    for (const corrigendum of result.corrigenda ?? []) {
      const languages =
        corrigendum.languages.length > 0
          ? escList(corrigendum.languages)
          : 'none of the 24 EUR-Lex languages';
      lines.push(
        `**Corrigendum:** ${esc(corrigendum.celex_number)} — ${corrigendum.date ? `${esc(corrigendum.date)}; ` : ''}languages: ${languages}`,
      );
    }
    // #29/#109 staleness — each field renders in its own block so the
    // format-parity sentinel walk sees every one.
    if (typeof result.is_superseded === 'boolean') {
      const current = `${esc(result.current_consolidated_celex ?? '')} (${esc(result.consolidated_as_of ?? '')})`;
      lines.push(
        result.is_superseded
          ? `**Superseded:** true — consolidated version ${current} is newer than this text; not a repeal (see In Force).`
          : result.celex_number === result.current_consolidated_celex
            ? '**Superseded:** false — this is the newest consolidated version.'
            : `**Superseded:** false — this consolidated version is dated after the current one, ${current}, and does not apply yet.`,
      );
    }
    if (result.current_consolidated_celex) {
      lines.push(`**Current consolidated:** ${esc(result.current_consolidated_celex)}`);
    }
    if (result.consolidated_as_of) {
      lines.push(`**Consolidated as of:** ${esc(result.consolidated_as_of)}`);
    }
    if (result.requested_celex && result.celex_number) {
      lines.push(
        `**Requested CELEX:** ${esc(result.requested_celex)} (served ${esc(result.celex_number)} instead)`,
      );
    }
    if (result.work_uri) lines.push(`**Work URI:** ${esc(result.work_uri)}`);
    if (result.legal_basis && result.legal_basis.length > 0) {
      lines.push(
        `**Legal Basis:** ${result.legal_basis
          .map((lb) =>
            lb.celex_number ? `${esc(lb.celex_number)} (${esc(lb.work_uri)})` : esc(lb.work_uri),
          )
          .join('; ')}`,
      );
    }
    if (result.eurovoc_subjects && result.eurovoc_subjects.length > 0) {
      // Render the full list for format parity with structuredContent — the set is
      // bounded at META_DIMENSION_LIMIT (100) and real acts carry ~a dozen, so
      // there is no length reason to cut it (previously truncated to 5).
      lines.push(
        `**EuroVoc Subjects:** ${result.eurovoc_subjects
          .map((s) => (s.label ? `${esc(s.label)} (${esc(s.concept_uri)})` : esc(s.concept_uri)))
          .join('; ')}`,
      );
    }
    lines.push(`**Language:** ${result.language} | **Format:** ${result.content_format}`);
    if (result.content_source) lines.push(`**Content source:** ${result.content_source}`);
    if (result.requested_language) {
      lines.push(
        `**Requested language:** ${result.requested_language} | **Effective content language:** ${result.language}`,
      );
    }
    if (result.language_fallback) lines.push(`*Note: ${result.language_fallback}*`);
    lines.push(`**Content status:** ${result.content_status}`);
    if (result.content_unavailability_reason) {
      lines.push(`**Content unavailable because:** ${result.content_unavailability_reason}`);
    }
    if (result.available_languages) {
      lines.push(`**Available languages:** ${result.available_languages.join(', ') || 'none'}`);
    }

    // Body rendering honors the same window as structuredContent.content — the
    // shaped content is emitted verbatim with a navigation line; no second cut.
    // Guidance the handler writes to `notice` (continuation, a cut selection,
    // source omissions, gazette retrieval) reaches content[] through the
    // enrichment trailer, so the lines here render the fields and never repeat
    // it (#230).
    if (result.content_mode === 'metadata_only') {
      lines.push('');
      lines.push(
        '*Body omitted (content_mode "metadata_only"). Request content_mode "paged" or "full" to retrieve the text.*',
      );
    } else if (result.content_available) {
      const total = result.content_chars_total ?? result.content?.length ?? 0;
      const start = result.content_offset ?? 0;
      const returned = result.content_chars_returned ?? result.content?.length ?? 0;
      const end = start + returned;

      // Navigation status — one line per view that shaped the body, so every
      // navigation field (content_mode, content_offset, content_chars_returned /
      // total, has_more) reaches the text channel too. Outline and selection each
      // get their own line and the contiguous-window line is gated on
      // content_offset: neither returns a contiguous span, so describing either as
      // a character range would report a window that does not exist (#80).
      if (result.outline) {
        lines.push(
          `**Body** (${result.content_mode}, outline): structure only — ${result.outline.length} heading${result.outline.length === 1 ? '' : 's'} indexed over a ${total}-character body, ${returned} body characters returned.`,
        );
      }
      if (result.selection) {
        // Count the slices content carries: a section nested inside another
        // selected one rides in the enclosing slice (#88), and after a cap cut
        // only the leading sections_in_content entries are in content at all.
        const sections = result.selected_sections ?? [];
        const held = result.selection.sections_in_content;
        const carried = held === undefined ? sections : sections.slice(0, held);
        const slices = outermostSections(carried).length;
        const nested = carried.length - slices;
        const nestedNote =
          nested > 0
            ? ` (${nested} nested section${nested === 1 ? '' : 's'} carried inside ${slices === 1 ? 'it' : 'them'})`
            : '';
        const heldNote =
          held === undefined
            ? ''
            : ` (content holds text of the first ${held} of the ${sections.length} selected_sections)`;
        lines.push(
          `**Body** (${result.content_mode}, selection): ${returned} characters from ${slices} disjoint section${slices === 1 ? '' : 's'}${nestedNote} of a ${total}-character body${heldNote} — not a contiguous window, so there is no continuation offset (has_more ${result.has_more}).`,
        );
      }
      if (result.content_offset !== undefined) {
        if (result.content_mode === 'full' && result.has_more) {
          lines.push(
            `**Body** (full request, capped): characters ${start}–${end} of ${total} (${returned} returned, has_more true).`,
          );
        } else if (result.content_mode === 'full') {
          lines.push(
            `**Body** (full): full body — ${returned} of ${total} characters from offset ${start}.`,
          );
        } else {
          lines.push(
            `**Body** (${result.content_mode}): characters ${start}–${end} of ${total} (${returned} returned, has_more ${result.has_more}).`,
          );
        }
      }

      if (result.outline) {
        if (result.outline.length > 0) {
          lines.push('');
          lines.push(
            `**Outline** — ${result.outline.length} section${result.outline.length === 1 ? '' : 's'} detected. Read one by paging with its offset (content_mode "paged", offset=…):`,
          );
          lines.push('');
          for (const h of result.outline) {
            const tag = h.kind === 'operative_part' ? h.kind : `${h.kind} ${esc(h.number)}`;
            lines.push(
              `- \`offset ${h.offset}\` — [${tag}] ${esc(h.label)}${h.title ? `: ${esc(h.title)}` : ''}`,
            );
          }
        } else {
          lines.push('');
          lines.push(
            caseLaw
              ? `*No section headings or operative part detected in the ${total}-character ${result.content_format} body. Use content_mode "paged"/"full" to read it.*`
              : `*No act structure detected in the ${total}-character ${result.content_format} body (a non-standard layout). Use content_mode "paged"/"full" to read it.*`,
          );
        }
      }

      if (result.selection) {
        lines.push('');
        lines.push(
          `**Selection** — requested: ${escList(result.selection.requested) || '(none)'}.`,
        );
        // After a cap cut, selected_sections splits exactly where content stops holding
        // sections: its first sections_in_content entries are in content, the rest are
        // not. matched cannot be split by count, since it lists a section requested
        // twice twice and two sections sharing a heading's text alike, so it gets a
        // line of its own there.
        const held = result.selection.sections_in_content;
        const sections = result.selected_sections ?? [];
        if (held !== undefined && result.selection.matched.length > 0) {
          lines.push(`Matched: ${escList(result.selection.matched)}.`);
        }
        const inContent =
          held === undefined
            ? result.selection.matched
            : sections.slice(0, held).map((s) => s.label);
        const absent = held === undefined ? [] : sections.slice(held).map((s) => s.label);
        if (inContent.length > 0) lines.push(`Returned: ${escList(inContent)}.`);
        if (absent.length > 0) lines.push(`Located, not in content: ${escList(absent)}.`);
        if (result.selection.missed.length > 0) {
          const work = caseLaw || !result.celex_number ? 'document' : 'act';
          const unresolved = result.selection.missed.some(
            (label) =>
              label.startsWith('select.') ||
              /^(?:Article|CHAPTER|ANNEX|Heading|Paragraph|Recital) .*[-–()]/.test(label),
          );
          lines.push(
            `Not found: ${escList(result.selection.missed)} — ${unresolved ? 'could not resolve these selectors' : result.structure_detected ? `no such section in this ${work}` : `no ${work} structure detected`}. ` +
              `Use offset/limit or content_mode "full" to read the ${work}.`,
          );
        }
      }

      // Per-section addresses: the navigation a disjoint selection actually has.
      // Each doubles as the paged call that re-reads that section alone (#12).
      if (result.selected_sections && result.selected_sections.length > 0) {
        lines.push(
          `Section addresses (content_mode "paged", offset/limit): ${result.selected_sections
            .map((s) => `${esc(s.label)} — offset ${s.offset}, ${s.chars} chars`)
            .join('; ')}.`,
        );
      }

      if (result.content) {
        lines.push('');
        lines.push('---');
        lines.push('');
        lines.push(
          result.content_format === 'html' ||
            result.content_format === 'xml' ||
            result.content_format === 'text'
            ? formatLiteralSource(result.content, result.content_format)
            : result.content,
        );
      } else if (!result.outline && !result.selection) {
        lines.push('');
        lines.push(
          `*No content at offset ${start} — past the end of the ${total}-character body. Lower offset to read.*`,
        );
      }
    } else if (!result.celex_number && result.content_format === 'xml') {
      lines.push('', '*This tool serves legislation summaries in HTML and Markdown only.*');
    } else {
      lines.push('');
      lines.push(
        unavailableBodyNote(
          result.content_unavailability_reason,
          // The handler sets content_format from the validated format input.
          result.content_format as ContentFormat,
          result.language,
          result.available_languages,
        ),
      );
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
