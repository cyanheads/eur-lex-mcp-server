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
  dateAmendmentsQuery,
  EFFECT_TYPE_VALUES,
  fetchUnmergedAmendments,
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
  CellarSparqlService,
  getCellarSparqlService,
} from '@/services/cellar-sparql/cellar-sparql-service.js';
import {
  type CorrigendaRead,
  type Corrigendum,
  fetchCorrigenda,
} from '@/services/cellar-sparql/corrigenda.js';
import {
  CELEX_PATTERN,
  celexLiteral,
  celexOfAliasUri,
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
import {
  fetchLegislativeProcedures,
  type LegislativeProcedure,
  PROCEDURE_STATUS_VALUES,
} from '@/services/cellar-sparql/legislative-procedures.js';
import {
  BEST_EFFORT_READ_TIMEOUT_MS,
  type ConsolidationContext,
  findConsolidation,
  isConsolidatedCelex,
  isDegradableCellarError,
  SOURCE_WORK_URI_MAX_LENGTH,
} from '@/services/cellar-sparql/relation-traversal.js';
import {
  cellarDate,
  UNDATED_PLACEHOLDER,
  UNDATED_PLACEHOLDERS,
} from '@/services/cellar-sparql/sort-window.js';
import type { SparqlBinding } from '@/services/cellar-sparql/types.js';
import {
  readVoidingRulings,
  VOIDING_RULINGS_SELECT,
  type VoidingRuling,
  type VoidingRulings,
  voidingRulingFields,
  voidingRulingsPattern,
} from '@/services/cellar-sparql/voiding-rulings.js';
import { fetchWorkAgents } from '@/services/cellar-sparql/work-agents.js';
import {
  describeOwner,
  namesBelowWork,
  otherOwnerNotice,
  resolveWorkOwners,
  type WorkOwner,
} from '@/services/cellar-sparql/work-owner.js';
import { resolveCelexWorks } from '@/services/cellar-sparql/work-resolution.js';
import {
  type ActHeading,
  collapseRecitals,
  extractSections,
  isCaseLawCelex,
  outermostSections,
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
 * The select field a key names once case-folded — `-` and `_` dropped, lower-cased —
 * as itself or in the singular (#195): `article`, `Articles`, and `operative-part`
 * name `articles`, `articles`, and `operative_part`.
 */
const SELECT_KEYS = new Map<string, keyof SectionSelectors>([
  ['articles', 'articles'],
  ['article', 'articles'],
  ['chapters', 'chapters'],
  ['chapter', 'chapters'],
  ['recitals', 'recitals'],
  ['recital', 'recitals'],
  ['annexes', 'annexes'],
  ['annex', 'annexes'],
  ['headings', 'headings'],
  ['heading', 'headings'],
  ['operativepart', 'operative_part'],
]);

/**
 * A select object as the schema reads it (#195): a key naming a field it does not
 * spell (`article`, `Articles`) renamed to that field when the field is absent and
 * no other key claims it, and a list of strings or safe integers in a comma-separated
 * field joined with commas (`["1", 5]` as `"1,5"`, `[]` as `""`). Any other key or
 * value is kept as sent, for the schema to decide.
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
      // A field spelled as itself is one of the five comma-separated ones.
      const joins =
        SELECT_KEYS.get(name) === name &&
        Array.isArray(value) &&
        value.every((item) => typeof item === 'string' || Number.isSafeInteger(item));
      return [name, joins ? value.join(',') : value];
    }),
  );
}

/**
 * The select value the schema reads (#195): an object normalized by
 * {@link normalizeSelectObject}, and a string read by its kind words
 * ({@link readSelectorString}) unless it opens `{` or `[`, which the framework's
 * JSON repair reads. Any other value raises the issue the object schema raises for
 * it, from here: an issue raised inside the transform leaves the framework reading
 * the value as sent ("Send select as an object, not a string."), where the object's
 * own issue, below a transform, would only be restated.
 */
function readSelect(value: unknown, ctx: z.core.$RefinementCtx): unknown {
  if (value === undefined) return value;
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return normalizeSelectObject(value);
  }
  if (typeof value === 'string' && !/^[{[]/.test(value.trimStart())) {
    const selectors = readSelectorString(value);
    if (selectors) return selectors;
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
function formatLiteralSource(content: string, format: 'html' | 'xml'): string {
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
function dateAmendmentNotice(amendments: DateAmendment[], currentCelex?: string): string {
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
  return `${several ? 'Amending acts' : 'An amending act'} changed ${articleCount === 1 ? 'an article' : 'articles'} setting dates listed in dates_of_effect: ${LIST.format(named)}. CELLAR may not have updated those dates; ${confirm}`;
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
 * The notice for the rulings CELLAR records against `act` (#256), each with the provisions
 * recorded as voided. A ruling with none recorded is said to have none, since its scope is
 * then unknown: the whole act or part of it.
 */
function voidingNotice(rulings: VoidingRulings, act: string): string | undefined {
  const describe = ({ ruling, provisions }: VoidingRuling) =>
    `${ruling} (${provisions.length === 0 ? 'no provision recorded' : `${provisions.length === 1 ? 'provision' : 'provisions'} ${provisions.join(', ')}`})`;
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
  return `CELLAR records ${act} as ${outcomes.join(', and ')}. Read ${those} before relying on the act, whatever in_force says: ${their} text settles what is void and whether the effects are limited in time.`;
}

/** Sparse national-measure citation facts retain CELLAR's lexical strings. */
const NationalMeasureSchema = z.object({
  journal: z.string().optional().describe('National official journal name supplied by CELLAR.'),
  number: z.string().optional().describe('Official journal issue number, verbatim.'),
  pages: z.string().optional().describe('Official journal pages, retaining leading zeroes.'),
  publication_date: z
    .string()
    .optional()
    .describe(
      `Publication date in the national official journal; distinct from the document date. Absent when CELLAR records no real date — none, or the ${UNDATED_PLACEHOLDER} it records for an unknown one.`,
    ),
  notification_date: z
    .string()
    .optional()
    .describe(
      `Date the national measure was notified; not proof of complete transposition. Absent when CELLAR records no real date — none, or the ${UNDATED_PLACEHOLDER} it records for an unknown one.`,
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
  ctx: Context,
): Promise<EurLexLanguage[] | undefined> {
  let rows: SparqlBinding[];
  try {
    rows = await svc.query(
      `
SELECT DISTINCT ?lang WHERE {
  ?expr cdm:expression_belongs_to_work <${workUri}> ;
    cdm:expression_uses_language ?lang .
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
  const held = new Set<EurLexLanguage>();
  for (const row of rows) {
    const uri = CellarSparqlService.bindingValue(row, 'lang') ?? '';
    // The authority code is the URI's last segment (`…/language/DEU`).
    const language = EURLEX_LANGUAGE_BY_AUTHORITY_CODE.get(uri.slice(uri.lastIndexOf('/') + 1));
    if (language) held.add(language);
  }
  return [...held].sort();
}

/** The formats that may serve a body the requested one lacks: markdown is html converted. */
const OTHER_FORMATS: Record<ContentFormat, string> = {
  html: 'format "xml"',
  markdown: 'format "xml"',
  xml: 'format "html" or "markdown"',
};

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
          ? `It is held in ${triedHeld.join(' and ')}, but not as ${format} there: ${OTHER_FORMATS[format]} may serve it.`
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
    'Fetch the metadata and full text of an EU act or case-law record by CELEX number, ELI URI, or work URI. Returns structured metadata (title, date, type, ELI, Official Journal reference, typed dates of effect, transposition deadlines, author institution, Advocates General, legal basis, EuroVoc subjects, in-force status and, for an act not in force, its repealing acts, end of validity, or pending entry into force; the rulings that annulled an act or declared it invalid; the legislative procedures the act belongs to, each with its status — adopted, withdrawn, pending, or not adopted — and the acts it produced; the corrigenda correcting it, each with its date and the language versions it corrects; for case law, the ECLI, the formation, referring court, subject matter, and case reference parsed from the title, and what CELLAR records on it: countries, procedure types with their outcome, subjects, procedure languages, appeals, and the rulings that set it aside or confirmed it) plus the body as HTML, Markdown, or Formex4 XML, defaulting to English with automatic fallback, and naming the languages the work is held in when no language tried has a body. Every body returned in one call is capped at 100,000 characters — paged and full windows page onward with offset/limit; use outline: true for a heading map and select to pull specific articles, chapters, recitals, or annexes of an act, or the headed sections and operative part of a judgment or order, reading a selected section on its own from the offset and chars in selected_sections.',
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
        'CELLAR work resource URI to fetch (e.g. http://publications.europa.eu/resource/cellar/3e485e15-11bd-11e6-ba9a-01aa75ed71a1) — the form returned by eurlex_lookup_celex, eurlex_get_relations, and eurlex_search_documents. A work carrying several CELEX numbers (a national implementing measure, one per directive it was notified against) is served under its lowest, with a notice giving the count; each names the same document, so pass celex_number to serve a specific one. An expression, manifestation, or item URI (…/cellar/{id}.0006, ….0006.03, ….0006.03/DOC_1) is served as the work it belongs to, and an owl:sameAs alias CELLAR records for a work or for one of those (http://publications.europa.eu/resource/eli/reg/2016/679/oj, …/resource/oj/JOL_2016_119_R_0001, …/resource/ecli/ECLI%3AEU%3AC%3A2015%3A650, …/resource/uriserv/OJ.L_.2016.119.01.0001.01.ENG) as the work it names, each with a notice; a …/resource/celex/{CELEX} alias is served as that CELEX, or, when no work carries that CELEX (the …_1 alias of a do_not_index copy, the …_EXT alias of a second work), as the work CELLAR records the alias for, with a notice. Provide exactly one of celex_number, eli_uri, or work_uri.',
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
          'Content format: "html" for the act text as served by EUR-Lex (default), "markdown" for that HTML converted to clean Markdown server-side, or "xml" for Formex4 structured XML. Markdown writes a superscript after ^ and a subscript after _ (10^12, CO_{2}e). In a Markdown table, a cell the source merges down several rows is repeated on each, and "←" marks a column merged with the cell to its left.',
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
        'Return a structural outline of the act — chapters, sections, articles, annexes, and the preamble\'s recitals as a heading list, each with its character offset — instead of body text. The recitals appear as one entry spanning the run (e.g. "Recitals 1–173") at the first recital\'s offset unless include_recitals is true. Headings of text an amending act inserts into another act are not listed. For case law, the outline lists each top-level section heading ("Legal context", "Costs") and, for a judgment or order, the operative part (the ruling). Read a section by paging with its offset, keeping the same format: outline offsets are measured in the requested format\'s body and land in the wrong place under any other format. Ignores offset/limit and select; no detectable structure returns an empty outline. Not applied in content_mode "metadata_only".',
      ),
    include_recitals: z
      .boolean()
      .default(false)
      .describe(
        'List every recital as its own outline entry, with its own offset, instead of one entry for the run. Applies only when outline is true; select reaches a single recital either way.',
      ),
    select: selectInput(
      z
        .object({
          articles: z
            .string()
            .optional()
            .describe('Comma-separated article numbers, e.g. "1,5,17".'),
          chapters: z
            .string()
            .optional()
            .describe('Comma-separated chapter numbers, Roman or Arabic, e.g. "I,IV" or "1,4".'),
          recitals: z.string().optional().describe('Comma-separated recital numbers, e.g. "1,10".'),
          annexes: z
            .string()
            .optional()
            .describe(
              'Comma-separated annex numbers or letters, e.g. "I,II". "ANNEX" alone (any case, or the served language\'s annex word, e.g. "Anhang") selects an act\'s lone unnumbered annex; on an act whose annexes are numbered it misses, and the notice names their numbers.',
            ),
          headings: z
            .string()
            .optional()
            .describe(
              'Case law: comma-separated positions of section headings, as numbered in the outline, e.g. "2" or "1,4". A section runs to the next heading or the operative part.',
            ),
          operative_part: z
            .boolean()
            .optional()
            .describe(
              'Case law: true to return a judgment\'s or order\'s operative part (the ruling) to the end of the body: from its opening words ("On those grounds, …") in a modern body, from the "Operative part" section in a legacy one.',
            ),
        })
        .optional()
        .describe(
          `Return only the text of specific sections by type and number, instead of a raw character window (Roman and Arabic numbers are equivalent; a number may carry an English kind word or one in the language served, e.g. "Article 5", "Artikel 5", "5. cikk"). For case law, select headed sections by position or the operative part. An act's section runs to its next heading, and its last article, section, and chapter stop where the enacting terms end: the closing formula, signatures, and footnotes after them (and in xml the annexes) belong to no section, nor do the notes closing a consolidated text — read those by paging on from the section's end. Sections are located in the body of the requested format, so pair select with the same format used for any outline. A section inside another selected section (an article in a selected chapter) is returned once, within the enclosing one. A section that cannot be located — including a number that appears only in text an amending act inserts into another act — is reported in selection.missed with no wrong text returned. offset and limit do not apply: the joined sections are capped at ${MAX_CONTENT_LIMIT} characters with no continuation, and each section stays readable on its own from its offset and chars in selected_sections. Ignored when outline is true or in content_mode "metadata_only".`,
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
    celex_number: z.string().describe('Confirmed CELEX number for the retrieved work.'),
    work_uri: z.string().optional().describe('CELLAR work URI.'),
    title: z
      .string()
      .optional()
      .describe(
        'Document title in the language the body is served in (see language), or in English when CELLAR records no title in that language. Case law is titled in English whatever the language, parsed from its English CELLAR title: the parties (e.g. "Google Spain SL and Google Inc. v Agencia Española de Protección de Datos (AEPD) and Mario Costeja González."), or the court/AG descriptor when the case names none, with the rest in formation, referring_court, subject_matter, and case_reference, when the parser places the title whole; otherwise the raw "#"-delimited English title, or the served language\'s raw title when there is no English one. Absent for some older works and judgments.',
      ),
    ecli: z
      .string()
      .optional()
      .describe(
        'European Case Law Identifier of a case-law record (e.g. "ECLI:EU:C:2014:317"), as eurlex_lookup_celex reports it: the work\'s own, or the lowest another work holding the same CELEX records. Absent for legislation.',
      ),
    formation: z
      .string()
      .optional()
      .describe(
        'Case law: the formation that decided, from the title\'s leading segment, verbatim (e.g. "Grand Chamber"), or "President", "Vice-President", or "President of the Second Chamber" for an order issued by that office. Absent when the title names none.',
      ),
    referring_court: z
      .string()
      .optional()
      .describe(
        'Case law: the national court that referred a preliminary ruling, from the title (e.g. "Audiencia Nacional"). Absent on direct actions and appeals.',
      ),
    subject_matter: z
      .string()
      .optional()
      .describe(
        'Case law: the subject-matter keyword list from the title (e.g. "Personal data – Protection of individuals …"). Free text, unlike subjects, CELLAR\'s subject classification.',
      ),
    case_reference: z
      .string()
      .optional()
      .describe('Case law: the case reference from the title (e.g. "Case C-131/12.").'),
    countries: z
      .array(z.string().describe('ISO 3166-1 alpha-3 country code, e.g. "BGR".'))
      .optional()
      .describe(
        "Case law: countries CELLAR records the case as originating in, as ISO 3166-1 alpha-3 codes, sorted — the referring court's state on a preliminary reference, the defendant state on an action for failure to fulfil obligations, the applicant's state on a direct action; the values the member_state filter of eurlex_get_cases takes. Absent for legislation, and for case law with none recorded, as on Civil Service Tribunal staff cases.",
      ),
    procedure_types: z
      .array(
        z.string().describe('English procedure label, e.g. "Action for annulment - successful".'),
      )
      .optional()
      .describe(
        'Case law: the court procedure types CELLAR classifies the case under, as English labels with the outcome where recorded (e.g. "Reference for a preliminary ruling", "Appeal - unfounded"), sorted; what the procedure_type and outcome filters of eurlex_get_cases match. An appeal also lists the action appealed. Not a legislative procedure: those are in procedures. Absent for legislation, and for case law with none recorded.',
      ),
    subjects: z
      .array(z.string().describe('English subject label, e.g. "Protection of personal data".'))
      .optional()
      .describe(
        "Case law: subjects of CELLAR's case-law subject classification, as English labels, sorted; what the subject filter of eurlex_get_cases matches. A controlled vocabulary, unlike the title's subject_matter keywords. Absent for legislation, and for case law with none recorded.",
      ),
    procedure_languages: z
      .array(z.string().describe('Two-letter EUR-Lex language code, e.g. "BG".'))
      .optional()
      .describe(
        'Case law: languages of the case, as the two-letter codes language takes, sorted. Absent for legislation, and for case law with none recorded, as on about half of the Court of Justice AG opinions and records dated before 1990.',
      ),
    appeals: z
      .array(z.string().describe('Case number of an appeal, e.g. "C-413/14 P".'))
      .optional()
      .describe(
        'Case law: case numbers of the appeals CELLAR records against this ruling, sorted, as its case URIs name them ("C-413/14 P", "C-542/22 P(R)" in interim proceedings); pass one as case_number to eurlex_get_cases for the appeal\'s records. Whether an appeal succeeded is in declared_void_by and confirmed_by. Absent for legislation, and for case law with no appeal recorded.',
      ),
    declared_void_by: z
      .array(z.string().describe('CELEX number of a ruling, e.g. "62014CJ0413".'))
      .optional()
      .describe(
        "CELEX numbers of the rulings CELLAR records as declaring this work void, in whole or in part, sorted: a ruling so listed was set aside or annulled and no longer stands as given; any other act was annulled, and notice names the provisions CELLAR records. Read those rulings before relying on the work. The relation eurlex_get_relations names declared_void_by; a ruling with no CELEX is listed by its work URI. For a consolidated text, its base act's. Absent when none is recorded.",
      ),
    declared_invalid_by: z
      .array(z.string().describe('CELEX number of a ruling, e.g. "62018CJ0311".'))
      .optional()
      .describe(
        "CELEX numbers of the rulings CELLAR records as declaring this act invalid, in whole or in part, on a reference for a preliminary ruling, sorted; notice names the provisions CELLAR records. Read those rulings before relying on the act, whatever in_force says. The relation eurlex_get_relations names declared_invalid_by; a ruling with no CELEX is listed by its work URI. For a consolidated text, its base act's. Absent for case law, and when none is recorded.",
      ),
    confirmed_by: z
      .array(z.string().describe('CELEX number of a ruling, e.g. "62022CJ0240".'))
      .optional()
      .describe(
        'Case law: CELEX numbers of the rulings CELLAR records as confirming this one, sorted: each dismissed an appeal or action against it, as unfounded or inadmissible. The relation eurlex_get_relations names confirmed_by; a ruling with no CELEX is listed by its work URI. Relayed as recorded, so a ruling can carry both confirmed_by and declared_void_by. Absent for legislation, and for case law with none recorded.',
      ),
    date: z
      .string()
      .optional()
      .describe(
        `Document date in ISO 8601 format (YYYY-MM-DD). Absent when CELLAR records no real document date — none, or the ${UNDATED_PLACEHOLDER} it records for an undated work.`,
      ),
    eli: z
      .string()
      .optional()
      .describe(
        'European Legislation Identifier of the work served (e.g. "http://data.europa.eu/eli/reg/2016/679/oj"); a consolidated text carries its own point-in-time ELI (e.g. "http://data.europa.eu/eli/reg/2016/679/2016-05-04"), a corrigendum its own. Absent when CELLAR records none, as for case law, proposals, and national measures.',
      ),
    oj_reference: z
      .string()
      .optional()
      .describe(
        'Official Journal reference the act was published under, e.g. "OJ L 119, 4.5.2016, p. 1–88", "OJ 13, 21.2.1962, p. 204–211" (before 1968, no series letter), "OJ L 42I, …" (an issue class other than R), or for act-by-act publication "OJ L, 2024/1689, 12.7.2024" and "OJ C, C/2024/2664, 29.4.2024". Pages are the English edition\'s, or before 1973 the original-language edition\'s; an act also reprinted in a later issue cites the earliest. For a consolidated text, its base act\'s. Absent when CELLAR records no publication.',
      ),
    national_measure: NationalMeasureSchema.optional().describe(
      'National implementing measure publication citation and notification facts recorded on the served work. Missing facts are omitted; no source URL is inferred.',
    ),
    resource_type: z
      .string()
      .optional()
      .describe(
        'Human-readable document type label (e.g. "Regulation", "Directive"). Works with several resource-types (e.g. corrigenda) list all, comma-separated. Absent for some older works.',
      ),
    author_institution: z
      .string()
      .optional()
      .describe(
        'Primary (first) author, by the English label of its CELLAR authority code: an EU institution or body (e.g. "European Parliament", "Court of Justice", "European Union"), a member state on a national implementing measure (e.g. "Netherlands"), an MEP by surname on a parliamentary question (e.g. "VAN MIERT"), "Provisional data" for a consolidated text with no linked base act, or for a national-court decision the deciding court (e.g. "Supremo Tribunal de Justiça"). A code with no English label shows the last segment of its code. Each label is accepted by the author_institution filter of eurlex_search_documents. For co-legislated acts, prefer author_institutions for the complete set. For a consolidated text, the base act\'s (see base_act_celex). Absent when not recorded, and for an AG opinion whose only recorded author is the Advocate General.',
      ),
    author_institutions: z
      .array(z.string().describe('Author label, as in author_institution.'))
      .optional()
      .describe(
        'All authors, labelled as in author_institution and listed once each, for acts adopted by more than one body (e.g. ["European Parliament", "Council of the European Union"]) or signed by several states. Advocates General appear in advocates_general instead. For a consolidated text, the base act\'s. Absent when none recorded.',
      ),
    advocates_general: z
      .array(z.string().describe('Advocate General surname, as CELLAR records it.'))
      .optional()
      .describe(
        'Advocates General who delivered this case-law record, by surname as CELLAR records it (e.g. ["Jääskinen"]), sorted. A few Opinions of the Court list several. Absent for legislation and for case law with none recorded.',
      ),
    legal_basis: z
      .array(
        z
          .object({
            work_uri: z
              .string()
              .describe(
                'CELLAR work URI of the legal basis act. When celex_number is present, pass either as work_uri or celex_number to eurlex_get_document to fetch that act; a basis with no CELEX is a CELLAR reference that may not resolve to a fetchable work.',
              ),
            celex_number: z
              .string()
              .optional()
              .describe(
                'CELEX number of the legal basis act (e.g. 12012E016 for TFEU Article 16). Absent when CELLAR records no CELEX for the work.',
              ),
          })
          .describe('A legal basis act: its CELLAR work URI plus its CELEX number when recorded.'),
      )
      .optional()
      .describe(
        "Legal basis acts for this work — for a consolidated text, its base act's. Absent when none are recorded.",
      ),
    eurovoc_subjects: z
      .array(
        z
          .object({
            concept_uri: z
              .string()
              .describe(
                'EuroVoc concept URI (http://eurovoc.europa.eu/{id}), the exact value the eurovoc_concept filter of eurlex_search_documents accepts.',
              ),
            label: z
              .string()
              .optional()
              .describe(
                'EuroVoc preferred label in the requested language. Absent when the concept has no label in that language.',
              ),
          })
          .describe('An EuroVoc subject: its concept URI plus its preferred label when available.'),
      )
      .optional()
      .describe(
        "EuroVoc subject classifications — for a consolidated text, its base act's. Absent when none are recorded.",
      ),
    in_force: z
      .boolean()
      .optional()
      .describe(
        'Whether the act is currently in force — for a consolidated text, whether its base act is. When false, repealed_by, entry_into_force, end_of_validity, declared_void_by, and declared_invalid_by give the reason where CELLAR records one: an explicit repeal, an entry into force still ahead, an end of validity — past for an expired act, possibly still ahead for one not yet in force — or a court ruling. Some acts not in force carry none of them. True does not rule out a ruling: an act can stay flagged in force after one voids it or part of it.',
      ),
    repealed_by: z
      .array(z.string().describe('CELEX number of a repealing act.'))
      .optional()
      .describe(
        "CELEX numbers of the acts that explicitly repeal this one, the relation eurlex_get_relations names repealed_by (implicit repeals are listed there as implicitly_repealed_by). Present only when in_force is false; for a consolidated text, its base act's.",
      ),
    entry_into_force: z
      .string()
      .optional()
      .describe(
        "Earliest entry-into-force date (YYYY-MM-DD) of an act not yet in force, the first date in dates_of_effect. Present only when in_force is false and that date is after today (UTC); for a consolidated text, its base act's. Every recorded date, typed, is in dates_of_effect.",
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
                'What takes effect on that date: "entry_into_force", "application", "partial_application", "provisional_application", "takes_effect", or "takes_partial_effect". "partial_application" is a date from which only some of the act\'s provisions apply; the clause in provision says which. Absent when CELLAR records no type, or one outside these.',
              ),
            provision: z
              .string()
              .optional()
              .describe(
                'The clause of the act that sets the date — e.g. "Article 113(a)", "Sole article", "Annex II", "Point 3" — numbered as CELLAR records it, so "Article 93.1" in an EU act is Article 93(1). Read it for which provisions the date covers. Absent when CELLAR names no single clause of the act: none at all, another act, an OJ reference, several provisions, or the text as a whole.',
              ),
          })
          .describe('One date of effect.'),
      )
      .optional()
      .describe(
        `Every date of effect CELLAR records for the act, sorted by date, one entry per date, type, and provision (a date can carry several, e.g. entry into force and application), whether past or ahead and whatever in_force says. An act that applies in stages records its general date of application as application and each date from which only some provisions apply as partial_application. A stage CELLAR records with no date (${NO_DATE_VALUES}) is left out. CELLAR's dates can lag an amending act that moves one: the current consolidated version (current_consolidated_celex) states the dates that apply, and notice names an amending act that changed an article setting a listed date. For a consolidated text, its base act's. Absent when none is recorded.`,
      ),
    end_of_validity: z
      .string()
      .optional()
      .describe(
        `Date (YYYY-MM-DD) the act's validity ends or ended: past for an expired act, and possibly in the future for one not yet in force (read it with entry_into_force), so on its own it does not mean the act expired. It can equal the date the act entered into force when a ruling voided the act (declared_void_by, declared_invalid_by). Present only when in_force is false and CELLAR records an actual date rather than its open-ended 9999-12-31 or a value for no date (${NO_DATE_VALUES}); for a consolidated text, its base act's.`,
      ),
    transposition_deadlines: z
      .array(z.string().describe('Deadline (YYYY-MM-DD).'))
      .optional()
      .describe(
        `A directive's deadlines for transposition into national law, sorted; a deadline CELLAR records with no date (${NO_DATE_VALUES}) is left out. For a consolidated text, its base act's. Absent when none is recorded.`,
      ),
    procedures: z
      .array(
        z
          .object({
            reference: z
              .string()
              .describe(
                'Procedure reference: year, number, and procedure type, e.g. "2021/0106(COD)" (COD ordinary legislative procedure, CNS consultation, NLE non-legislative), the number as CELLAR writes it (e.g. "2011/341A(COD)"). eurlex_lookup_celex resolves it to the act that initiated the procedure. A reference CELLAR records in another shape (e.g. "2008/0073/") is returned as recorded.',
              ),
            status: z
              .enum(PROCEDURE_STATUS_VALUES)
              .optional()
              .describe(
                'Where the procedure stands, from the flag CELLAR sets on it: "adopted", "withdrawn" (the proposal was withdrawn), "pending" (no outcome yet), or "not_adopted". Absent when CELLAR sets none, or more than one (some older procedures are flagged both adopted and withdrawn); an absent status is not "pending".',
              ),
            withdrawal_date: z
              .string()
              .optional()
              .describe(
                'Date the proposal was withdrawn (YYYY-MM-DD). Present when CELLAR flags the procedure withdrawn and records the date.',
              ),
            adopted_acts: z
              .array(z.string().describe('CELEX number of an act the procedure produced.'))
              .optional()
              .describe(
                'CELEX numbers of the acts the procedure produced, sorted — fetch each with eurlex_get_document. Present whatever the status; absent when CELLAR links no act with a CELEX.',
              ),
          })
          .describe('One interinstitutional procedure.'),
      )
      .optional()
      .describe(
        "The interinstitutional (legislative) procedures the act belongs to, sorted by reference: a proposal's own procedure, or the procedure that adopted an act. A work can belong to several. Distinct from procedure_types, which classifies a court case. For a consolidated text, its base act's. Absent when the act belongs to none, as for case law and acts that predate CELLAR's procedure records.",
      ),
    corrigenda: z
      .array(
        z
          .object({
            celex_number: z
              .string()
              .describe(
                'CELEX number of the corrigendum (e.g. "32016R0679R(02)") — fetch it with eurlex_get_document.',
              ),
            date: z
              .string()
              .optional()
              .describe(
                `Date of the corrigendum (YYYY-MM-DD). Absent when CELLAR records no real date — none, or one of its values for no date (${NO_DATE_VALUES}).`,
              ),
            languages: z
              .array(z.string().describe('Two-letter EUR-Lex language code, e.g. "DE".'))
              .describe(
                'The language versions the corrigendum is published in, and so corrects, as the two-letter codes language takes, sorted (e.g. ["DE", "ET", "HU", "IT"]). A language outside the 24 EUR-Lex languages is left out, so an empty list means CELLAR records none of the 24 on it.',
              ),
          })
          .describe('One corrigendum correcting the work served.'),
      )
      .optional()
      .describe(
        "The corrigenda CELLAR records as correcting the work served, sorted by CELEX, each with its date and languages; notice names those correcting the language served. The text served may not reflect a corrigendum: read it before relying on the wording it corrects. Absent when CELLAR records none; for a consolidated text, which no corrigendum corrects; for case law, whose rectification orders eurlex_get_relations lists under corrected_by; and when CELLAR did not answer the read, which notice then says. A corrigendum CELLAR links to the act by its CELEX alone is not listed: eurlex_search_documents with include_corrigenda finds it by the act's CELEX.",
      ),
    base_act_celex: z
      .string()
      .optional()
      .describe(
        "CELEX of the base act a consolidated text consolidates (e.g. 32024R1689), linked through CELLAR rather than derived from the consolidated CELEX. Its authors, in-force status, legal basis, and EuroVoc subjects are reported here in place of the consolidation's own. Absent for a base act, and for a consolidated text whose base act is unlinked or carries no CELEX.",
      ),
    is_superseded: z
      .boolean()
      .optional()
      .describe(
        'Whether a newer consolidated version (an unofficial reading aid merging later amendments) than the text served is in effect, so this text may lack those amendments. False when the text served is the newest consolidated version in effect (check notice for any later amending acts after consolidated_as_of not yet merged into it), or a consolidated version dated after it that does not apply yet. Not a repeal/replacement signal — the base act remains the law and may still be in force (see in_force). Present whenever the act has a consolidated version in effect; absent otherwise.',
      ),
    current_consolidated_celex: z
      .string()
      .optional()
      .describe(
        'CELEX of the act\'s newest consolidated version in effect (e.g. 02014R0833-20260424) — fetch it with eurlex_get_document, or pass resolve "current_consolidated". A consolidation dated in the future is never this version. Present whenever is_superseded is.',
      ),
    consolidated_as_of: z
      .string()
      .optional()
      .describe(
        'Consolidation date of current_consolidated_celex in ISO 8601 (YYYY-MM-DD). Present whenever is_superseded is.',
      ),
    requested_celex: z
      .string()
      .optional()
      .describe(
        'The originally requested CELEX, echoed when resolve "current_consolidated" served a different consolidated version, including one served in place of a consolidated CELEX that names no work. celex_number holds the CELEX actually served. Absent when the served work is the one requested.',
      ),
    content: z
      .string()
      .optional()
      .describe(
        `Body content of the act in the requested format and language. In "paged" mode this is the requested window; in "full" mode it starts at zero; under select it is the matched sections joined in document order, each source character once — a section inside another selected section (an article in a selected chapter) is carried inside the enclosing one. Every one is capped at ${MAX_CONTENT_LIMIT} characters. Omitted in "metadata_only" mode, when the window is empty, or when content is unavailable.`,
      ),
    content_mode: z
      .string()
      .describe('Content mode applied to this response: "metadata_only", "paged", or "full".'),
    content_available: z
      .boolean()
      .describe(
        'Whether body content was fetched from EUR-Lex. False in "metadata_only" mode (no fetch attempted) — use content_mode to distinguish "not requested" from "unavailable upstream".',
      ),
    content_status: z
      .enum(['not_requested', 'available', 'unavailable'])
      .describe(
        'Body resolution status: "not_requested" for metadata-only calls, "available" when a body was resolved, or "unavailable" after ordinary resolution attempts returned no usable body.',
      ),
    content_unavailability_reason: z
      .enum(['no_representation', 'upstream_failure', 'multipart_incomplete'])
      .optional()
      .describe(
        'Why content_status is "unavailable": no representation exists (available_languages then names the languages the work is held in), the upstream request failed, or a multipart Formex body could not be assembled completely.',
      ),
    available_languages: z
      .array(z.string().describe('Two-letter EUR-Lex language code, e.g. "DE".'))
      .optional()
      .describe(
        'On a "no_representation" miss only: the languages CELLAR holds the served work in, as the two-letter codes language takes, sorted — empty when it holds the work in none of them. Holding a language does not mean holding a body in every format: when a language this call tried (the requested one, and EN after a fallback) is listed, it is the requested format that is missing there. Absent on any other outcome, and when CELLAR did not answer the lookup or refused it.',
      ),
    content_omissions: z
      .object({
        tables: z
          .number()
          .int()
          .describe(
            'Number of missing-table markers in the full source body, independent of the returned window. 0 when only images are missing.',
          ),
        images: z
          .number()
          .int()
          .optional()
          .describe(
            'Number of embedded images, such as formulas, a "markdown" body marks "image not shown", counted across the full source. Absent when there are none, and in "html" and "xml".',
          ),
      })
      .optional()
      .describe(
        'Known omissions; an available body can still omit substantive tables, formulas, or figures.',
      ),
    alternative_representations: z
      .array(
        z
          .object({
            format: z.literal('pdf').describe('Alternative format advertised by CELLAR.'),
            language: z.string().describe('Language of this representation.'),
            url: z.string().describe('CELLAR-advertised stream URL for this work and language.'),
          })
          .describe('One explicitly advertised PDF stream.'),
      )
      .optional()
      .describe(
        'Verified alternative PDF stream locations; no claim that they contain every omitted table or image.',
      ),
    content_offset: z
      .number()
      .int()
      .optional()
      .describe(
        'Character offset where the returned contiguous window begins. Present in "paged" and "full" modes. Absent for outline and select responses, whose content is not a contiguous span — read selected_sections for each matched section\'s own offset.',
      ),
    content_chars_returned: z
      .number()
      .int()
      .optional()
      .describe(
        'Number of UTF-16 code units returned in this response (equals content length). Present when a body was fetched and available.',
      ),
    content_chars_total: z
      .number()
      .int()
      .optional()
      .describe(
        'Total character length of the full document body. Present when content was fetched and available; use with content_offset to page through the entire act.',
      ),
    has_more: z
      .boolean()
      .describe(
        'True when body content exists beyond the returned contiguous window. Continue in "paged" mode with offset = content_offset + content_chars_returned until false. Always false in "metadata_only" mode, and always false for outline and select responses, where that recipe cannot resume across disjoint slices — a cut selection is disclosed through the truncated enrichment instead.',
      ),
    language: z.string().describe('Language code of the returned content.'),
    requested_language: z
      .string()
      .optional()
      .describe(
        'Originally requested language code when English fallback changed the effective language reported in language.',
      ),
    language_fallback: z
      .string()
      .optional()
      .describe(
        'Human-readable note explaining the fallback that occurred (e.g. "Requested FR content unavailable; returned EN"). Present only when a fallback happened.',
      ),
    content_format: z
      .string()
      .describe('Format of the returned content: "html", "markdown", or "xml".'),
    outline: z
      .array(
        z
          .object({
            kind: z
              .string()
              .describe(
                'Structural unit kind: "chapter", "section", "article", "annex", or "recital" in an act; "heading" or "operative_part" in case law.',
              ),
            number: z
              .string()
              .describe(
                'Numbering token, the same in every language (e.g. "17", "6A", "IV" — Roman numerals in Latin letters, French "premier" as "1"); empty for a lone unnumbered annex. A recital entry covering a run reads as a range, first–last (e.g. "1–173"), unless include_recitals is true. A case-law heading is numbered by its 1-based position, the number select.headings takes; empty for the operative part.',
              ),
            label: z
              .string()
              .describe(
                'Human label in English whatever the language and format, e.g. "Article 17", "CHAPTER IV", "Recitals 1–173" — the form selection.matched reports; only an xml article with no number to read keeps its own heading text. A case-law heading keeps its text as served (e.g. "Legal context", "Sur les dépens"); the operative part is "Operative part".',
              ),
            title: z.string().optional().describe('Descriptive title where the act supplies one.'),
            offset: z
              .number()
              .int()
              .describe(
                'Character offset of the heading in the full body of the requested format — pass as offset in a paged call to read from here.',
              ),
          })
          .describe('One detected heading, addressable by its character offset into the body.'),
      )
      .optional()
      .describe(
        'Structural outline of the act. Present only when outline is true; an empty array means no structure was detected.',
      ),
    selection: z
      .object({
        requested: z
          .array(z.string())
          .describe(
            'Section descriptors requested, in English whatever the language, e.g. ["Article 17", "CHAPTER IV"], or ["Heading 2", "Operative part"] for case law.',
          ),
        matched: z
          .array(z.string())
          .describe(
            'Labels of the sections located in the body, in document order, as in the outline — in English whatever the language and format, except a case-law heading, which keeps its text as served.',
          ),
        missed: z
          .array(z.string())
          .describe('Requested section descriptors that could not be located.'),
        sections_in_content: z
          .number()
          .int()
          .optional()
          .describe(
            `Present only when the ${MAX_CONTENT_LIMIT}-character cap cut the joined sections: how many selected_sections entries, counted in order, content holds text of. The last of them may be cut short; every later entry is absent from content and is read through its own address.`,
          ),
      })
      .optional()
      .describe(
        `Outcome of a structural selection. Present only when select was used; content holds the matched sections joined in document order, a nested section's text once inside its enclosing section, capped at ${MAX_CONTENT_LIMIT} characters. When the cap cuts the join, a trailing matched section may be partly or wholly absent from content — sections_in_content counts the selected_sections content holds, and selected_sections gives each one's own address.`,
      ),
    selected_sections: z
      .array(
        z
          .object({
            label: z
              .string()
              .describe(
                'Section label as in the outline, e.g. "Article 17", or a case-law heading\'s served text.',
              ),
            offset: z
              .number()
              .int()
              .describe(
                'Character offset of the section in the full body of the requested format — pass as offset in a paged call to read it.',
              ),
            chars: z
              .number()
              .int()
              .describe(
                'Characters the section spans in the source body — pass as limit alongside offset to read exactly this section. A section longer than the maximum window is read by paging forward from offset instead.',
              ),
          })
          .describe('One selected section, addressable on its own through the paging floor.'),
      )
      .optional()
      .describe(
        'Source address of each distinct section the selection located, in document order. Present only when select was used. A section nested inside another selected section keeps its own entry, though its text appears in content only once, inside the enclosing section. A selection is a set of slices, not a contiguous window, so these addresses — not content_offset — are how a caller navigates one; every section stays individually reachable even when the cap cut its text.',
      ),
    structure_detected: z
      .boolean()
      .optional()
      .describe(
        'Whether any structure was parsed from the body. Present when outline or select was used; false means no detectable chapter/article/annex structure, or for case law no section heading or operative part — read it via offset/limit or content_mode "full".',
      ),
  }),

  enrichment: {
    truncated: z.boolean().optional().describe('True when the returned body window was capped.'),
    shown: z.number().int().optional().describe('Number of body characters returned.'),
    cap: z.number().int().optional().describe('Maximum body characters allowed in the window.'),
    notice: z
      .string()
      .optional()
      .describe(
        'How to retrieve the remaining document content and any offset or limit adjustment to preserve a complete character; when CELLAR records rulings annulling the act or declaring it invalid, each one\'s CELEX and the provisions recorded; when select.annexes asked for "ANNEX" on an act whose annexes are numbered, which numbers select one; when work_uri names an expression, manifestation, or item, or is an alias of a work or of one of those, the work it names and any consolidated version served in its place (and any other work CELLAR records the alias for), naming the work served when the work_uri names a copy whose CELEX resolves to another; when a work_uri carries several CELEX numbers, how many it carries and which one was served; when no consolidated version is in effect yet, that the consolidated text served does not apply yet, or that resolve "current_consolidated" served the base act; when resolve "current_consolidated" served a consolidated version in place of a consolidated CELEX that names no work, which version, of which act; when serving current_consolidated_celex and CELLAR records later amending acts after consolidated_as_of (or fails to answer that check), each unmerged amending act\'s CELEX, effective date, and in-force or pending status; when an amending act changed an article setting a date listed in dates_of_effect, that act\'s CELEX and the article, since CELLAR may not have updated the date, with where to confirm it; when corrigenda correct the language served (after any English fallback, or the language requested when no body was served), each one\'s CELEX; and, when CELLAR did not answer the corrigenda read, that the corrigenda were left out.',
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
      when: 'None of celex_number, eli_uri, or work_uri was provided, or more than one was.',
      recovery: 'Provide exactly one of celex_number, eli_uri, or work_uri.',
    },
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The CELEX, ELI, or work URI resolves to no fetchable work — the work is absent from the corpus, the work URI names a CELLAR resource that is no work (a EuroVoc concept or an authority-table entry, whose error names what to pass in its place), or the CELLAR work (for an expression, manifestation, or item URI, or an alias of a work or of one of those, the work it names) carries no CELEX number. A celex_number one numbering convention away from a CELEX CELLAR holds — a consolidated CELEX with no date or a date no version carries, a (nn) suffix missing or extra, a number not zero-padded to four digits, or to three for a Lisbon treaty article — fails with each held CELEX named in the message and in data.held_celex, unless resolve "current_consolidated" serves one.',
      recovery:
        'Verify the identifier with eurlex_lookup_celex; a CELLAR work with no CELEX cannot be fetched as a document.',
    },
    {
      reason: 'content_challenge',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The primary content response is an AWS WAF bot-challenge interstitial rather than legal text.',
      recovery:
        'Retry shortly, or use content_mode "metadata_only" while the content host challenge persists.',
      thrownBy: 'service',
    },
    {
      reason: 'sparql_error',
      code: JsonRpcErrorCode.ValidationError,
      when: 'CELLAR rejected a query this call sent to resolve the identifier or read its metadata. The same call fails the same way again.',
      recovery:
        'Fetch the act by celex_number in place of eli_uri or work_uri, or confirm the identifier with eurlex_lookup_celex first.',
      thrownBy: 'service',
    },
    {
      reason: 'sparql_timeout',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: "A query this call sent to CELLAR ran past the time budget the call's queries share (retryable: CELLAR's response time varies, so a later call can finish), or CELLAR refused it as too costly to run (not retryable: the same query is refused again). Neither is retried within the call, apart from one re-send, inside the same budget, of a lookup CELLAR leaves unanswered for 20 s.",
      recovery:
        "When the error is retryable, call again shortly: whether the call's queries finish inside their time budget turns on CELLAR's response time, not on the request.",
      thrownBy: 'service',
    },
    {
      reason: 'request_too_large',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A query built from celex_number, eli_uri, or work_uri is over the 8,192 bytes CELLAR accepts in one request, which only a value hundreds of characters longer than any CELEX, ELI, or CELLAR URI reaches. It is refused before it is sent.',
      recovery:
        "Pass celex_number, eli_uri, or work_uri as CELLAR writes it: no CELEX, ELI, or work URI is long enough to reach CELLAR's 8,192-byte request limit, so a value this long names no work.",
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const sparqlSvc = getCellarSparqlService();
    const contentSvc = getEurLexContentService();

    // Accept exactly one identifier: a CELEX number, an ELI URI resolved to its
    // CELLAR work, or a CELLAR work URI dereferenced to its CELEX. Treat
    // empty/whitespace as absent so form-based clients sending "" for an omitted
    // field route to the friendly guard, not a raw -32602. An ELI is resolved via
    // the shared #5 resolution (cdm:resource_legal_eli exact-match + bare-work /oj
    // retry); a work_uri (the form eurlex_lookup_celex / get_relations / search
    // emit) is dereferenced by cdm:resource_legal_id_celex. Every path lands on a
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
    const resolutions = new Map<string, Promise<Map<string, string>>>();
    const resolveWork = (celex: string) => {
      let resolution = resolutions.get(celex);
      if (!resolution) {
        resolution = resolveCelexWorks(sparqlSvc, [celex], ctx);
        resolutions.set(celex, resolution);
      }
      return resolution;
    };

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
      const resolvedCelex = CellarSparqlService.bindingValue(binding, 'celexNumber');
      if (!resolvedCelex) {
        throw ctx.fail('not_found', `No CELLAR work found for ELI: ${eliInput}`);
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
      if (aliasCelex && (await resolveWork(aliasCelex)).has(aliasCelex)) {
        requestedCelex = aliasCelex;
      } else {
        let resolvedCelex: string | undefined;
        let celexCount = 0;
        if (!aliasCelex) {
          const [deref] = await withTimeoutAlternative(
            ctx,
            WORK_LOOKUP_ALTERNATIVE,
            sparqlSvc.query(
              `SELECT (MIN(STR(?celexValue)) AS ?celex) (COUNT(DISTINCT ?celexValue) AS ?celexCount) WHERE {\n  <${safeWorkUri}> cdm:resource_legal_id_celex ?celexValue .\n}`,
              ctx,
            ),
          );
          resolvedCelex = CellarSparqlService.bindingValue(deref, 'celex');
          celexCount = Number(CellarSparqlService.bindingValue(deref, 'celexCount'));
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
          } else if (aliasCelex) {
            // An alias holds no triples a probe could read: the CELEX it names is the miss.
            const miss = celexMissError(`No CELLAR work found for CELEX: ${aliasCelex}`, {
              kind: 'none',
            });
            throw ctx.fail('not_found', miss.message, miss.data, miss.options);
          } else {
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
            if (CellarSparqlService.bindingValue(probe, 'type')) {
              throw ctx.fail(
                'not_found',
                `This CELLAR work carries no CELEX number and cannot be fetched as a document: ${safeWorkUri}`,
              );
            }
            throw ctx.fail(
              'not_found',
              `No CELLAR work found for work URI: ${safeWorkUri}`,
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
        requestedCelex = resolvedCelex;
        if (celexCount > 1) {
          celexNotice = `This work carries ${celexCount} CELEX numbers, each naming the same document; served the lowest, ${resolvedCelex}. Pass celex_number to serve it under a specific one.`;
        }
      }
    }

    const language = input.language as EurLexLanguage;
    const format = input.format as ContentFormat;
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
      const [resolved, consolidationData] = await Promise.all([
        resolveWork(celex),
        consolidationContext,
      ]);
      const baseAct = consolidationData?.base;
      const workUri = resolved.get(celex);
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
  (GROUP_CONCAT(DISTINCT STR(?typeValue); separator=" ") AS ?type)
  (MAX(STR(?titleValue)) AS ?title)
  (MAX(STR(?endOfValidityDate)) AS ?endOfValidity)
  (GROUP_CONCAT(DISTINCT STR(?repealerCelex); separator=" ") AS ?repealedBy)${rulingsSelect}${ecliSelect}${languageTitleSelect}
WHERE {${ecliPatterns}
  OPTIONAL { <${workUri}> cdm:work_has_resource-type ?typeValue . }
  OPTIONAL { <${workUri}> cdm:work_date_document ?date . }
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
  }${rulingsPattern}
} GROUP BY ?date ?inForce LIMIT 5`;
      // Legal bases and EuroVoc subjects resolve inline (#67): each dimension
      // query joins the identifying literal (CELEX / language-filtered
      // skos:prefLabel) as an OPTIONAL and groups per URI, so the label rides the
      // same round trip and a URI with no label still yields its row.
      const legalBasisQuery = `
SELECT ?legalBasis (SAMPLE(?celexValue) AS ?celex) WHERE {
  <${actWork}> cdm:resource_legal_based_on_resource_legal ?legalBasis .
  OPTIONAL { ?legalBasis cdm:resource_legal_id_celex ?celexValue . }
} GROUP BY ?legalBasis LIMIT ${META_DIMENSION_LIMIT}`;
      const eurovocQuery = `
SELECT ?eurovoc (SAMPLE(?labelValue) AS ?label) WHERE {
  <${actWork}> cdm:work_is_about_concept_eurovoc ?eurovoc .
  OPTIONAL {
    ?eurovoc skos:prefLabel ?labelValue .
    FILTER(LANG(?labelValue) = "${language.toLowerCase()}")
  }
} GROUP BY ?eurovoc LIMIT ${META_DIMENSION_LIMIT}`;

      const nationalQuery = `SELECT ?field (MIN(STR(?rawValue)) AS ?value) WHERE {
  VALUES (?predicate ?field) {
    (cdm:measure_national_implementing_name_official_journal "journal")
    (cdm:measure_national_implementing_number_official_journal "number")
    (cdm:measure_national_implementing_page_official_journal "pages")
    (cdm:measure_national_implementing_date_official_journal "publication_date")
    (cdm:measure_national_implementing_date_notification "notification_date")
  }
  <${workUri}> ?predicate ?rawValue .
} GROUP BY ?field LIMIT 5`;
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
        procedures,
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
        caseLaw ? Promise.resolve([]) : fetchLegislativeProcedures(sparqlSvc, actWork, ctx),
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

      const first = coreBindings[0];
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
      return {
        workUri,
        nationalMeasure: Object.keys(nationalMeasure).length ? nationalMeasure : undefined,
        baseActCelex: baseAct?.celex,
        resourceType: resolveResourceTypeLabels(CellarSparqlService.bindingValue(first, 'type')),
        date: cellarDate(CellarSparqlService.bindingValue(first, 'date')),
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
        procedures,
        dateAmendments: readDateAmendments(dateAmendmentBindings, citationBindings[0]),
        unmergedAmendments,
        corrigenda,
      };
    };

    const fetchBody = (celex: string) =>
      input.content_mode === 'metadata_only'
        ? Promise.resolve(null)
        : contentSvc.fetchContent(celex, language, format, ctx);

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
      const held: HeldCelex =
        celexInput && missedCelex === requestedCelex
          ? await findHeldCelex(sparqlSvc, requestedCelex, ctx)
          : { kind: 'none' };
      if (held.kind === 'held' && held.current && input.resolve === 'current_consolidated') {
        const { base, celex, asOf } = held.current;
        servedCelex = celex;
        context = { base, current: { celex, asOf } };
        [metaResult, body] = await Promise.all([
          fetchMetadata(celex, Promise.resolve(context)),
          fetchBody(celex),
        ]);
        resolvedNotice = `No CELLAR work holds ${requestedCelex}, so resolve "current_consolidated" served ${celex}, the current consolidated version of ${base.celex}.`;
      }
      if (!metaResult) {
        const miss = celexMissError(`No CELLAR work found for CELEX: ${missedCelex}`, held);
        throw ctx.fail('not_found', miss.message, miss.data, miss.options);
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
      declared_invalid_by?: string[];
      repealed_by?: string[];
      entry_into_force?: string;
      dates_of_effect?: DateOfEffect[];
      end_of_validity?: string;
      transposition_deadlines?: string[];
      procedures?: LegislativeProcedure[];
      corrigenda?: Corrigendum[];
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
    if (metaResult.nationalMeasure) result.national_measure = metaResult.nationalMeasure;
    if (metaResult.baseActCelex) result.base_act_celex = metaResult.baseActCelex;
    // The title follows the language the body is served in (#133): the requested
    // language's expression title, or English when that language has none or the
    // body fell back to English. Without a body, the served language is the one
    // requested.
    const servedLanguage = body?.language ?? language;
    const servedTitle = (servedLanguage !== 'EN' && metaResult.languageTitle) || metaResult.title;
    if (metaResult.title && isCaseLawCelex(servedCelex)) {
      /**
       * A case-law title is CELLAR's "#"-joined segments (#117), decomposed by the
       * parser eurlex_get_cases shares (#116). The parser reads the English segment
       * shapes ("Judgment of the Court", "Request for a preliminary ruling from",
       * English month names), so case law parses its English title in every
       * language. The title becomes the parties (or the court/AG descriptor of a
       * case with none) only when every segment was placed and the descriptor's
       * date is the record's, so nothing the raw string carries is lost; otherwise
       * the raw English title stays. The court, date, type, and Advocate General
       * are already fields of their own.
       */
      const parsed = parseCaseLawTitle(metaResult.title, metaResult.date);
      result.title = (parsed.complete && parsed.displayTitle) || metaResult.title;
      if (parsed.formation) result.formation = parsed.formation;
      if (parsed.referringCourt) result.referring_court = parsed.referringCourt;
      if (parsed.subjectMatter) result.subject_matter = parsed.subjectMatter;
      if (parsed.caseReference) result.case_reference = parsed.caseReference;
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
    if (citation.transposition_deadlines) {
      result.transposition_deadlines = citation.transposition_deadlines;
    }
    if (metaResult.procedures.length > 0) result.procedures = metaResult.procedures;
    // #242: present only when CELLAR answered the read and records a corrigendum.
    if (metaResult.corrigenda?.kind === 'read' && metaResult.corrigenda.corrigenda.length > 0) {
      result.corrigenda = metaResult.corrigenda.corrigenda;
    }

    // #109: staleness describes the served text. It is current when it is the
    // newest consolidated version in effect, and not superseded either when it is
    // a consolidated version dated after that one, which does not apply yet. When
    // resolve served a different work, echo the original request so the redirect
    // is visible — celex_number already holds the served CELEX.
    const { current } = context;
    if (current) {
      const servedAsOf = servedCelex === requestedCelex ? context.requestedAsOf : current.asOf;
      result.is_superseded =
        servedCelex !== current.celex && !(servedAsOf !== undefined && servedAsOf > current.asOf);
      result.current_consolidated_celex = current.celex;
      result.consolidated_as_of = current.asOf;
    }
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
    // #188: a date of effect an amending act may have moved since CELLAR recorded it.
    const amendmentNotice =
      metaResult.dateAmendments.length > 0
        ? dateAmendmentNotice(metaResult.dateAmendments, current?.celex)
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
    /** The numbered annexes a missed "ANNEX" selector could have meant (#156). */
    let annexNotice: string | undefined;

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
      // #241: only a missing representation is a matter of language, so only it reads
      // which languages the served work is held in — after the miss, never beside the body.
      if (body.unavailabilityReason === 'no_representation') {
        const held = await fetchHeldLanguages(sparqlSvc, metaResult.workUri, ctx);
        if (held) result.available_languages = held;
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
            ? { headings: body.headings, boundaries: body.boundaries ?? [] }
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
          const { headings: located, boundaries } = structure();
          result.structure_detected = located.length > 0;
          const selection = extractSections(
            full,
            located,
            input.select as SectionSelectors,
            body.language,
            boundaries,
          );
          result.selection = {
            requested: selection.requested,
            matched: selection.matched,
            missed: selection.missed,
          };
          result.selected_sections = selection.sections;
          result.has_more = false;
          // "ANNEX" alone names a lone unnumbered annex; on an act whose annexes
          // are numbered it misses, so name the numbers that select one (#156).
          const numberedAnnexes = located.filter((h) => h.kind === 'annex' && h.number);
          if (selection.missed.includes('ANNEX') && numberedAnnexes[0]) {
            const labels = [...new Set(numberedAnnexes.map((h) => h.label))].join(', ');
            annexNotice = `No lone unnumbered annex matches "ANNEX": this act's annexes are numbered (${labels}). Select one by its number, e.g. annexes: "${numberedAnnexes[0].number}".`;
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
          if (windowText.length > 0) result.content = windowText;
        } else if (input.content_mode === 'full') {
          const windowText = full.slice(0, codePointBoundary(full, MAX_CONTENT_LIMIT));
          result.content = windowText;
          result.content_offset = 0;
          result.content_chars_returned = windowText.length;
          result.has_more = windowText.length < total;
        } else {
          // Bounded [offset, offset+limit) window over the full body. offset is
          // clamped to the body length so over-paging returns an empty window
          // (has_more false) rather than erroring, and limit to the window ceiling.
          const start = Math.min(input.offset, total);
          const offset = codePointBoundary(full, start);
          const pagedLimit = clampLimit(ctx, input.limit, MAX_CONTENT_LIMIT);
          const end = codePointBoundary(full, offset + pagedLimit);
          // The only empty cut here is limit=1 on a two-unit character.
          const windowText = full.slice(offset, end === offset ? offset + 2 : end);
          if (offset !== start || end === offset) {
            const reason = end === offset ? ' despite limit=1' : '';
            windowNotice = `To keep the first character whole, the window starts at offset=${offset} and includes both UTF-16 units${reason}.`;
          }
          result.content_offset = offset;
          result.content_chars_returned = windowText.length;
          result.has_more = offset + windowText.length < total;
          if (windowText.length > 0) result.content = windowText;
        }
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
    const trailingNotice = [
      windowNotice,
      rulingsNotice,
      omissionNotice,
      gazetteNotice,
      annexNotice,
      resolvedNotice,
      consolidationNotice,
      ownerNotice,
      celexNotice,
      unmergedNotice,
      amendmentNotice,
      correctionNotice,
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
          `More document content is available. Continue with content_mode="paged" and offset=${nextOffset}.`,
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
      `## ${esc(result.celex_number)}${result.title && !multiLineTitle ? ` — ${esc(result.title)}` : ''}\n`,
    ];
    if (multiLineTitle) lines.push(`**Title:** ${esc(result.title as string)}`);
    // A work CELLAR records as declared void or invalid no longer stands as given (#237,
    // #256), so the rulings that did it lead the record, before any field that reads as
    // current. Only a ruling can be set aside.
    if (result.declared_void_by) {
      const how = isCaseLawCelex(result.celex_number) ? 'set aside or annulled' : 'annulled';
      lines.push(`**Declared void (${how}) by:** ${escList(result.declared_void_by)}`);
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
    if (result.requested_celex) {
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
            isCaseLawCelex(result.celex_number)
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
          const work = isCaseLawCelex(result.celex_number) ? 'document' : 'act';
          lines.push(
            `Not found: ${escList(result.selection.missed)} — ${result.structure_detected ? `no such section in this ${work}` : `no ${work} structure detected`}. ` +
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
          result.content_format === 'html' || result.content_format === 'xml'
            ? formatLiteralSource(result.content, result.content_format)
            : result.content,
        );
      } else if (!result.outline && !result.selection) {
        lines.push('');
        lines.push(
          `*No content at offset ${start} — past the end of the ${total}-character body. Lower offset to read.*`,
        );
      }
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
