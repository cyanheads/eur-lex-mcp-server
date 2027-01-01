/**
 * @fileoverview An act's citation facts — its ELI, Official Journal reference,
 * typed dates of effect and deadlines — read by one aggregate-only
 * query that eurlex_get_document and the eurlex://document/{celexNumber} resource
 * run beside their other metadata queries; the amending acts that changed an
 * article setting one of those dates (#188); and the amending acts dated after a
 * current consolidated text's consolidation date (#217), which eurlex_get_document
 * reads beside them.
 * @module services/cellar-sparql/act-citation
 */

import type { Context } from '@cyanheads/mcp-ts-core';
import { LANGUAGE_AUTHORITY_URI } from './cdm-labels.js';
import { BEST_EFFORT_READ_TIMEOUT_MS, isDegradableCellarError } from './cellar-read.js';
import { CellarSparqlService } from './cellar-sparql-service.js';
import { normalizePublicationsEli, PUBLICATIONS_ELI_NAMESPACE } from './eli-resolution.js';
import { type EndDate, endDatePattern, readEndDates } from './end-dates.js';
import { incompleteWorksNotice, withIncompleteWorks } from './incomplete-works.js';
import { cellarDate } from './sort-window.js';
import type { SparqlBinding } from './types.js';

/** `annotation:type_of_date` (`fd_335`) codes mapped to their `dates_of_effect` types. */
const EFFECT_TYPES = {
  EV: 'entry_into_force',
  MA: 'application',
  'MA/PART': 'partial_application',
  'MA/PROV': 'provisional_application',
  PE: 'takes_effect',
  'PE/PART': 'takes_partial_effect',
} as const;

/** One `dates_of_effect` type. */
export type EffectType = (typeof EFFECT_TYPES)[keyof typeof EFFECT_TYPES];

/** The `dates_of_effect` types, in the order entries on the same date are listed. */
export const EFFECT_TYPE_VALUES = Object.values(EFFECT_TYPES) as [EffectType, ...EffectType[]];

/** A deadline with the clause setting it, numbered as CELLAR records it. */
export interface Deadline {
  date: string;
  provision?: string;
}

/** One typed date of effect. */
export interface DateOfEffect extends Deadline {
  type?: EffectType;
}

/** The citation facts of an act; each is absent when CELLAR records none. */
export interface ActCitation {
  dates_of_effect?: DateOfEffect[];
  deadlines?: Deadline[];
  eli?: string;
  end_dates?: EndDate[];
  oj_reference?: string;
  transposition_deadlines?: string[];
}

/** Official Journal facts as the citation query aggregates them. */
export interface OjFacts {
  /** The act-by-act publication (OJ L from 2023-10, OJ C from 2023-10). */
  act?: { collection: string; date: string; number: string; year: string };
  /** The English manifestation's `first-last` page pairs. */
  englishPages: string[];
  /** The earliest Official Journal issue the act was published in. */
  issue?: { class: string; collection: string; date: string; number: string };
  /** The original-language manifestations' `first-last` page pairs. */
  originalPages: string[];
}

const OWL = 'http://www.w3.org/2002/07/owl#';
const TYPE_OF_DATE = '<http://publications.europa.eu/ontology/annotation#type_of_date>';
const COMMENT_ON_DATE = '<http://publications.europa.eu/ontology/annotation#comment_on_date>';
/** The languages of the Official Journal before the 1973 English edition. */
const ORIGINAL_LANGUAGES = ['DEU', 'FRA', 'ITA', 'NLD'];
/** The first day of the English edition, before which pages come from the original languages. */
const ENGLISH_EDITION_START = '1973-01-01';

/**
 * Whether the act named by `actCelex` can predate the 1973 English edition: its
 * CELEX year is before 1973, or unknown. Only such an act reads the
 * original-language pages, a join that costs a measurable share of the citation query.
 */
function mayPredateEnglishEdition(actCelex: string | undefined): boolean {
  const year = actCelex?.slice(1, 5) ?? '';
  return !isDigits(year) || year < ENGLISH_EDITION_START.slice(0, 4);
}

/**
 * The citation query: the served work's ELI (a consolidated text's own
 * point-in-time ELI), the act's typed dates of effect, annotated deadlines, transposition
 * deadlines, Official Journal facts (the issue it was published in, its
 * act-by-act publication, and the page ranges of its English and, for an act that
 * can predate the English edition, original-language manifestations), and
 * `?actHasCelex` (`"1"` / `"0"`, whether `actWork` carries `cdm:resource_legal_id_celex`
 * on this replica, read by {@link isActCitationPartial} so split-brain partial
 * replicas trigger `PARTIAL_METADATA_NOTICE` without an extra `OPTIONAL` join or
 * row multiplication on multi-CELEX national measures, #299). `actCelex` is the
 * act's CELEX, when known. Read the citation facts with {@link readActCitation}.
 *
 * It projects aggregates only, with no `GROUP BY`, so it returns exactly one row
 * whatever the act records. Its `OPTIONAL`s multiply one another's rows; folded
 * into the core metadata query they also multiplied that query's rows, which cost
 * more than running the two apart, concurrently. Each entry-into-force date is
 * joined to its `owl:Axiom` annotation inside the same `OPTIONAL`: the date's
 * `type_of_date` and, when recorded, its `comment_on_date`, which names the clause
 * setting the date. Each date aggregates as `date|type|comment`, the comment
 * `ENCODE_FOR_URI`-encoded because it holds spaces and `|`, the separators the
 * reader splits on. Every composite is built with `STR()` and `COALESCE()` inside
 * `CONCAT`, so an unbound part reads as empty rather than dropping the row; an act
 * with no value yields `"|"`-only strings the reader discards. The issue aggregate
 * is a `MIN` over a date-led string, so the earliest of several issues (a
 * 2005–2011 class `M` reprint) is the one cited.
 */
export function actCitationQuery(
  servedWork: string,
  actWork: string,
  actCelex: string | undefined,
): string {
  const originalPages = mayPredateEnglishEdition(actCelex);
  const originalLanguages = ORIGINAL_LANGUAGES.map(
    (code) => `<${LANGUAGE_AUTHORITY_URI}${code}>`,
  ).join(', ');
  return `
SELECT
  (MIN(IF(EXISTS { <${actWork}> cdm:resource_legal_id_celex ?_c . }, 1, 0)) AS ?actHasCelex)
  (MIN(STR(?eliValue)) AS ?eli)
  (MIN(STR(?eliAliasValue)) AS ?eliAlias)
  (GROUP_CONCAT(DISTINCT CONCAT(STR(?entryIntoForceDate), "|", COALESCE(STR(?effectType), ""), "|", COALESCE(ENCODE_FOR_URI(STR(?effectComment)), "")); separator=" ") AS ?datesOfEffect)
  (GROUP_CONCAT(DISTINCT CONCAT(STR(?deadline), "||", COALESCE(ENCODE_FOR_URI(STR(?deadlineComment)), "")); separator=" ") AS ?deadlines)
  (GROUP_CONCAT(DISTINCT STR(?transpositionDate); separator=" ") AS ?transposition)
  (GROUP_CONCAT(DISTINCT CONCAT(STR(?endDate), "||", COALESCE(ENCODE_FOR_URI(STR(?endDateComment)), "")); separator=" ") AS ?endDates)
  (MIN(CONCAT(COALESCE(STR(?ojIssueDate), ""), "|", COALESCE(STR(?ojIssueCollection), ""), "|", COALESCE(STR(?ojIssueNumber), ""), "|", COALESCE(STR(?ojIssueClass), ""))) AS ?ojIssue)
  (MIN(CONCAT(COALESCE(STR(?ojActDate), ""), "|", COALESCE(STR(?ojActCollection), ""), "|", COALESCE(STR(?ojActYear), ""), "|", COALESCE(STR(?ojActNumber), ""))) AS ?ojAct)
  (GROUP_CONCAT(DISTINCT CONCAT(STR(?ojEnglishFirst), "|", COALESCE(STR(?ojEnglishLast), "")); separator=" ") AS ?ojEnglishPages)${
    originalPages
      ? `
  (GROUP_CONCAT(DISTINCT CONCAT(STR(?ojOriginalFirst), "|", COALESCE(STR(?ojOriginalLast), "")); separator=" ") AS ?ojOriginalPages)`
      : ''
  }
WHERE {
  OPTIONAL {
    <${actWork}> cdm:resource_legal_date_entry-into-force ?entryIntoForceDate .
    OPTIONAL {
      ?effectAxiom <${OWL}annotatedSource> <${actWork}> ;
        <${OWL}annotatedProperty> cdm:resource_legal_date_entry-into-force ;
        <${OWL}annotatedTarget> ?entryIntoForceDate ;
        ${TYPE_OF_DATE} ?effectType .
      OPTIONAL { ?effectAxiom ${COMMENT_ON_DATE} ?effectComment . }
    }
  }
  OPTIONAL {
    <${actWork}> cdm:resource_legal_date_deadline ?deadline .
    OPTIONAL {
      ?deadlineAxiom <${OWL}annotatedSource> <${actWork}> ;
        <${OWL}annotatedProperty> cdm:resource_legal_date_deadline ;
        <${OWL}annotatedTarget> ?deadline ;
        ${COMMENT_ON_DATE} ?deadlineComment .
    }
  }
  OPTIONAL { <${servedWork}> cdm:resource_legal_eli ?eliValue . }
  OPTIONAL {
    <${servedWork}> <${OWL}sameAs> ?eliAliasValue .
    FILTER(STRSTARTS(STR(?eliAliasValue), "${PUBLICATIONS_ELI_NAMESPACE}"))
  }
  OPTIONAL { <${actWork}> cdm:directive_date_transposition ?transpositionDate . }
  OPTIONAL { ${endDatePattern(`<${actWork}>`, '?endDate')} }
  OPTIONAL {
    <${actWork}> cdm:resource_legal_published_in_official-journal ?ojIssueWork .
    ?ojIssueWork cdm:publication_general_date_publication ?ojIssueDate ;
      cdm:official-journal_part_of_collection_document ?ojIssueCollection ;
      cdm:official-journal_number ?ojIssueNumber .
    OPTIONAL { ?ojIssueWork cdm:official-journal_class ?ojIssueClass . }
  }
  OPTIONAL {
    <${actWork}> cdm:official-journal-act_date_publication ?ojActDate ;
      cdm:official-journal-act_part_of_collection_document ?ojActCollection ;
      cdm:official-journal-act_year ?ojActYear ;
      cdm:official-journal-act_number ?ojActNumber .
  }
  OPTIONAL {
    ?ojEnglishExpr cdm:expression_belongs_to_work <${actWork}> ;
      cdm:expression_uses_language <${LANGUAGE_AUTHORITY_URI}ENG> .
    ?ojEnglishManifestation cdm:manifestation_manifests_expression ?ojEnglishExpr ;
      cdm:manifestation_official-journal_part_page_first ?ojEnglishFirst .
    OPTIONAL { ?ojEnglishManifestation cdm:manifestation_official-journal_part_page_last ?ojEnglishLast . }
  }${
    originalPages
      ? `
  OPTIONAL {
    ?ojOriginalExpr cdm:expression_belongs_to_work <${actWork}> ;
      cdm:expression_uses_language ?ojOriginalLanguage .
    FILTER(?ojOriginalLanguage IN (${originalLanguages}))
    ?ojOriginalManifestation cdm:manifestation_manifests_expression ?ojOriginalExpr ;
      cdm:manifestation_official-journal_part_page_first ?ojOriginalFirst .
    OPTIONAL { ?ojOriginalManifestation cdm:manifestation_official-journal_part_page_last ?ojOriginalLast . }
  }`
      : ''
  }
}`;
}

/** `"a|b|c"` split on `|`, or `undefined` when its leading part is empty. */
function splitComposite(value: string | undefined): string[] | undefined {
  const parts = (value ?? '').split('|');
  return parts[0] ? parts : undefined;
}

/** A date as `d.m.yyyy`, the Official Journal's citation form. */
function citationDate(isoDate: string): string {
  const [year, month, day] = isoDate.slice(0, 10).split('-');
  return `${Number(day)}.${Number(month)}.${year}`;
}

/** True for a token of ASCII digits only. */
function isDigits(token: string): boolean {
  return /^\d+$/.test(token);
}

/** An issue or act number without its zero padding; a non-numeric token stays verbatim. */
function unpadded(token: string): string {
  return isDigits(token) ? token.replace(/^0+(?=\d)/, '') : token;
}

/** A CELLAR document-collection URI's series letter: `L`, `C`, or none for the pre-1968 journal. */
function seriesOf(collection: string): string {
  const series = collection.slice(collection.lastIndexOf('/') + 1).replace(/^OJ-/, '');
  return series === 'P' || series === 'A' ? '' : series;
}

/**
 * The `p. first–last` range over a manifestation's page pairs, or `undefined` when
 * none. Only a numeric page is cited: CELLAR also records tokens such as `s1` on
 * the treaties and keying errors such as `0A01`, which name no Official Journal page.
 */
function pageRange(pairs: string[]): string | undefined {
  const firsts: number[] = [];
  const lasts: number[] = [];
  for (const pair of pairs) {
    const [first = '', last = ''] = pair.split('|');
    if (!isDigits(first)) continue;
    firsts.push(Number(first));
    lasts.push(Number(isDigits(last) ? last : first));
  }
  if (firsts.length === 0) return;
  const first = Math.min(...firsts);
  const last = Math.max(...lasts);
  return first === last ? `p. ${first}` : `p. ${first}–${last}`;
}

/**
 * The Official Journal reference: `OJ L 119, 4.5.2016, p. 1–88` for an act in an
 * issue (no series letter before 1968; a class other than `R` follows the number,
 * `OJ L 42I`), `OJ L, 2024/1689, 12.7.2024` or `OJ C, C/2024/2664, 29.4.2024` for
 * an act-by-act publication. Pages are the English manifestation's, or before the
 * 1973 English edition the original-language ones; a range is omitted when neither
 * records one.
 */
export function formatOjReference(facts: OjFacts): string | undefined {
  if (facts.act) {
    const { collection, date, number, year } = facts.act;
    const series = seriesOf(collection);
    const prefix = series === 'C' ? 'C/' : '';
    return `OJ ${series}, ${prefix}${year}/${unpadded(number)}, ${citationDate(date)}`;
  }
  if (!facts.issue) return;
  const { class: issueClass, collection, date, number } = facts.issue;
  const series = seriesOf(collection);
  const issue = `${unpadded(number)}${issueClass && issueClass !== 'R' ? issueClass : ''}`;
  const pages =
    pageRange(facts.englishPages) ??
    (date < ENGLISH_EDITION_START ? pageRange(facts.originalPages) : undefined);
  return [`OJ ${series ? `${series} ` : ''}${issue}`, citationDate(date), pages]
    .filter(Boolean)
    .join(', ');
}

/** `{CODE|uri}` (CELLAR's `type_of_date` literal) read to its `dates_of_effect` type. */
function effectTypeOf(raw: string): EffectType | undefined {
  const code = raw.startsWith('{') ? raw.slice(1, raw.indexOf('|')) : raw;
  return Object.hasOwn(EFFECT_TYPES, code)
    ? EFFECT_TYPES[code as keyof typeof EFFECT_TYPES]
    : undefined;
}

/**
 * A `comment_on_date`'s `{CODE|uri}` tokens: `fd_335` codes (`{V|…/fd_335/V}`,
 * "see") and references to other documents (`{32005D1212(01)|…/celex/…}`).
 */
const COMMENT_TOKEN = /\{([^{}|]*)\|[^{}]*\}/g;
/** One dotted part of a provision number: `93`, `6a`. */
const NUMBER_PART = /^\d+[a-z]{0,2}$/;
/** One parenthesised subdivision with its `)` split off: `(a`, `(ii`. */
const SUBDIVISION = /^\([a-z0-9]{1,4}$/;
/** An annex number, arabic or roman, with an optional letter. */
const ANNEX_NUMBER = /^[0-9IVXLC]+[a-z]?$/;
/** Provisions compared with their numbers read as numbers: Article 2 before Article 10. */
const PROVISION_ORDER = new Intl.Collator('en', { numeric: true });

/**
 * Whether `ref` is a provision number as CELLAR writes it: dotted numbers, each with
 * up to two letters, then parenthesised subdivisions — `2`, `93.1`, `6a`,
 * `113(a)`, `33.2(a)(ii)`. Each part is checked on its own, so no pattern nests a
 * quantifier.
 */
function isProvisionNumber(ref: string): boolean {
  const open = ref.indexOf('(');
  const numbers = open === -1 ? ref : ref.slice(0, open);
  if (!numbers.split('.').every((part) => NUMBER_PART.test(part))) return false;
  if (open === -1) return true;
  const subdivisions = ref.slice(open).split(')');
  return subdivisions.pop() === '' && subdivisions.every((part) => SUBDIVISION.test(part));
}

/**
 * The clause a comment names after its one `{V}` ("see") code, when the rest of the
 * comment is exactly one article (`{ART} 113(a)`), the sole article
 * (`{ARTUNIQUE}`), an annex (`{ANN}`, `{ANN} II`), or a point (`{PT} 3`); the number
 * stays as CELLAR records it. Anything else names no single provision of the act —
 * another act, an OJ reference, several provisions, "see the text" — and yields
 * none. `comment` has its tokens reduced to `{CODE}`.
 */
function provisionOf(comment: string): string | undefined {
  const sides = comment.split('{V}');
  if (sides.length !== 2) return;
  const [code, ref, ...rest] = (sides[1] as string).trim().split(/\s+/);
  if (rest.length > 0) return;
  if (code === '{ARTUNIQUE}') return ref === undefined ? 'Sole article' : undefined;
  if (code === '{ANN}') {
    if (ref === undefined) return 'Annex';
    return ANNEX_NUMBER.test(ref) ? `Annex ${ref}` : undefined;
  }
  if (ref === undefined || !isProvisionNumber(ref)) return;
  if (code === '{ART}') return `Article ${ref}`;
  if (code === '{PT}') return `Point ${ref}`;
  return;
}

/** One real-dated item of the dates of effect or deadlines aggregate. */
interface DatedItem {
  /** The axiom's `comment_on_date`, decoded, its tokens as CELLAR stores them. */
  comment: string;
  date: string;
  /** The axiom's `type_of_date` literal, `{CODE|uri}`. */
  type?: string;
}

/**
 * The items of a date aggregate, each `date|type|comment` with the
 * comment URI-encoded after the item's last `|`, split into their parts. An item
 * dated with one of CELLAR's values for no date ({@link cellarDate}) is none (#187).
 */
function datedItems(value: string | undefined): DatedItem[] {
  return (value ?? '').split(' ').flatMap((item) => {
    const first = item.indexOf('|');
    const date = cellarDate((first === -1 ? item : item.slice(0, first)).slice(0, 10));
    if (!date) return [];
    if (first === -1) return [{ date, comment: '' }];
    const last = item.lastIndexOf('|');
    return [
      {
        date,
        type: item.slice(first + 1, last),
        comment: decodeURIComponent(item.slice(last + 1)),
      },
    ];
  });
}

/**
 * The dated entries of the `?datesOfEffect` aggregate ({@link datedItems}): one per
 * date, type, and provision, sorted by date and, on one date, in
 * {@link EFFECT_TYPE_VALUES} order with an untyped entry last, then by provision with
 * an entry naming none last. A date whose code maps to no type is listed without one,
 * and a placeholder-dated item is no entry at all (#187), so the first entry is the
 * earliest real date. An `MA` (application) date whose comment carries `{MA/PART}` is
 * a partial application; no other comment changes a type, since other codes in a
 * comment label the clause it cites rather than the date.
 */
function readDatesOfEffect(value: string | undefined): DateOfEffect[] {
  const byKey = new Map<string, DateOfEffect>();
  for (const item of datedItems(value)) {
    const { date } = item;
    const comment = item.comment.replace(COMMENT_TOKEN, '{$1}');
    const recorded = item.type === undefined ? undefined : effectTypeOf(item.type);
    const type =
      recorded === 'application' && comment.includes('{MA/PART}')
        ? 'partial_application'
        : recorded;
    const provision = provisionOf(comment);
    byKey.set(`${date}|${type ?? ''}|${provision ?? ''}`, {
      date,
      ...(type ? { type } : {}),
      ...(provision ? { provision } : {}),
    });
  }
  const rank = (entry: DateOfEffect) =>
    entry.type ? EFFECT_TYPE_VALUES.indexOf(entry.type) : EFFECT_TYPE_VALUES.length;
  const byProvision = (a: DateOfEffect, b: DateOfEffect) =>
    a.provision === undefined || b.provision === undefined
      ? Number(a.provision === undefined) - Number(b.provision === undefined)
      : PROVISION_ORDER.compare(a.provision, b.provision);
  return [...byKey.values()].sort(
    (a, b) => a.date.localeCompare(b.date) || rank(a) - rank(b) || byProvision(a, b),
  );
}

/**
 * Whether the citation query's row came from a partial SPARQL replica whose act
 * work lacked `cdm:resource_legal_id_celex` (#299). Checks explicit `"0"` only so
 * rows omitting `?actHasCelex` read as non-partial.
 */
export function isActCitationPartial(binding: SparqlBinding | undefined): boolean {
  return CellarSparqlService.bindingValue(binding, 'actHasCelex') === '0';
}

/**
 * One deadline can cite several provisions. CELLAR can repeat the kind after
 * {ET} or leave it implicit. A separate CELEX in that list is not a provision.
 * Only carry a kind across a bare provision number, never across an unknown token.
 */
function readDeadlines(value: string | undefined): Deadline[] {
  const byDate = new Map<string, Set<string>>();
  for (const { date, comment } of datedItems(value)) {
    if (date === '9999-12-31') continue;
    const clauses = byDate.get(date) ?? new Set<string>();
    byDate.set(date, clauses);
    const [, provisions, other] = comment.replace(COMMENT_TOKEN, '{$1}').split('{V}');
    if (!provisions || other !== undefined) continue;
    let kind: string | undefined;
    for (const part of provisions.split('{ET}')) {
      const ref = part.trim();
      const clause = kind && isProvisionNumber(ref) ? `${kind} ${ref}` : ref;
      const provision = provisionOf(`{V} ${clause}`);
      if (provision) clauses.add(provision);
      kind = provision ? clause.split(/\s+/, 1)[0] : undefined;
    }
  }
  return [...byDate]
    .sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([date, clauses]): Deadline[] =>
      clauses.size
        ? [...clauses].sort(PROVISION_ORDER.compare).map((provision) => ({ date, provision }))
        : [{ date }],
    );
}

/** The citation facts of the citation query's row ({@link actCitationQuery}). */
export function readActCitation(binding: SparqlBinding | undefined): ActCitation {
  const value = (name: string) => CellarSparqlService.bindingValue(binding, name);
  const issue = splitComposite(value('ojIssue'));
  const act = splitComposite(value('ojAct'));
  const pairs = (name: string) => (value(name) ?? '').split(' ').filter((p) => p && p !== '|');
  const ojReference = formatOjReference({
    ...(issue
      ? {
          issue: {
            date: issue[0] as string,
            collection: issue[1] ?? '',
            number: issue[2] ?? '',
            class: issue[3] ?? '',
          },
        }
      : {}),
    ...(act
      ? {
          act: {
            date: act[0] as string,
            collection: act[1] ?? '',
            year: act[2] ?? '',
            number: act[3] ?? '',
          },
        }
      : {}),
    englishPages: pairs('ojEnglishPages'),
    originalPages: pairs('ojOriginalPages'),
  });
  const datesOfEffect = readDatesOfEffect(value('datesOfEffect'));
  const ends = new Map<string, EndDate>();
  for (const { date, comment } of datedItems(value('endDates'))) {
    if (date === '9999-12-31') continue;
    for (const entry of readEndDates(date, comment.replace(COMMENT_TOKEN, '{$1}'))) {
      ends.set(JSON.stringify(entry), entry);
    }
  }
  const endDates = [...ends.values()].sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      a.type.localeCompare(b.type) ||
      (a.act ?? '').localeCompare(b.act ?? '') ||
      PROVISION_ORDER.compare(a.provision ?? '', b.provision ?? ''),
  );
  const deadlines = readDeadlines(value('deadlines'));
  // A deadline CELLAR records with no date (#187) is dropped, real ones beside it kept.
  const transposition = [
    ...new Set(
      (value('transposition') ?? '')
        .split(' ')
        .flatMap((date) => cellarDate(date.slice(0, 10)) || []),
    ),
  ].sort();
  const eliAlias = value('eliAlias');
  const eli =
    value('eli') ||
    (eliAlias?.startsWith(PUBLICATIONS_ELI_NAMESPACE)
      ? normalizePublicationsEli(eliAlias)
      : undefined);
  return {
    ...(eli ? { eli } : {}),
    ...(ojReference ? { oj_reference: ojReference } : {}),
    ...(datesOfEffect.length > 0 ? { dates_of_effect: datesOfEffect } : {}),
    ...(endDates.length ? { end_dates: endDates } : {}),
    ...(deadlines.length > 0 ? { deadlines } : {}),
    ...(transposition.length > 0 ? { transposition_deadlines: transposition } : {}),
  };
}

/** An amending act that changed an article setting a date of effect or a deadline. */
export interface DateAmendment {
  /** The date-setting articles it changed, numbered as CELLAR records them, sorted. */
  articles: string[];
  /** CELEX of the amending act. */
  celex: string;
}

const MODIFIED_LOCATION =
  '<http://publications.europa.eu/ontology/annotation#reference_to_modified_location>';
/** The `fd_370` article token a modified location opens with, before the article's number. */
const ARTICLE_LOCATION = '{AR|http://publications.europa.eu/resource/authority/fd_370/AR} ';
/** The `fd_335` article code, as a stored `comment_on_date` writes it before the article. */
const ARTICLE_CODE = 'fd_335/ART} ';
/** The leading digits and optional letter of a date-setting article: `113` of `113(c)`. */
const ARTICLE_NUMBER = /^[0-9]+[a-z]?/;

/**
 * The query for the article locations an act's amending acts changed (#188): one row
 * per amending act with a CELEX and `reference_to_modified_location` on its
 * `cdm:resource_legal_amends_resource_legal` axiom that opens with the article token.
 * {@link readDateAmendments} keeps those in an article setting one of the act's dates
 * of effect, read from the citation query's row.
 *
 * It joins no date. Matching the act's dated `comment_on_date` axioms to its amendment
 * axioms in SPARQL left Virtuoso a `FILTER` with no join key, and that query ran past
 * 60 s on 32006R1907 and 32024R1689; this one answers in 0.14–0.8 s, so it runs beside
 * the citation query and the match is made in process. It carries no `LIMIT`, which
 * `CellarSparqlService.query` would cap at `MAX_SPARQL_RESULTS`: the most article
 * locations any act has is 1,404 (31993R2454: 1,382 rows in 797 ms), and CELLAR
 * returns 20,000 rows uncut (2026-11-09).
 */
export function dateAmendmentsQuery(actWork: string): string {
  return `
SELECT DISTINCT ?amenderCelex ?location
WHERE {
  ?amendmentAxiom <${OWL}annotatedTarget> <${actWork}> ;
    <${OWL}annotatedProperty> cdm:resource_legal_amends_resource_legal ;
    <${OWL}annotatedSource> ?amender ;
    ${MODIFIED_LOCATION} ?location .
  FILTER(STRSTARTS(STR(?location), "${ARTICLE_LOCATION}"))
  ?amender cdm:resource_legal_id_celex ?amenderCelex .
}`;
}

/**
 * The articles setting an act's real dates of effect (#188), from the `?datesOfEffect`
 * aggregate of the citation query: each comment's text after its first `{ART}` code,
 * cut to its leading digits and optional letter, so `113(c)`, `123.3(d) {ET} …`, and
 * `8P1` read `113`, `123`, and `8`. Text opening with no digit is kept whole: a
 * roman-numbered article (`II`, `XV.1`). A placeholder-dated stage sets none, so an
 * article cited by such stages alone raises no notice.
 */
function dateSettingArticles(value: string | undefined): Set<string> {
  const articles = new Set<string>();
  for (const { comment } of datedItems(value)) {
    const at = comment.indexOf(ARTICLE_CODE);
    if (at === -1) continue;
    const rest = comment.slice(at + ARTICLE_CODE.length);
    articles.add(ARTICLE_NUMBER.exec(rest)?.[0] ?? rest);
  }
  return articles;
}

/**
 * The amending acts in {@link dateAmendmentsQuery}'s rows that changed an article
 * setting one of the dates the citation row lists (`citation`, {@link actCitationQuery}),
 * sorted by CELEX, each with its articles distinct and in numeric order; a row naming no
 * CELEX or location is none. A location lies in an article when it is the article token
 * and number alone (`AR 38`), or the two followed by a space (`AR 113 PA 3 PTA (a)`) or
 * a dot (`AR 123.3`): of the 102,678 amendment locations that open with the article
 * token, 26,481, 37,318, and 34,032 take those three forms, and 95 zero-pad the number
 * and so lie in no article; only 26 use the compact `A17P1` form (2026-11-09).
 */
export function readDateAmendments(
  bindings: SparqlBinding[],
  citation: SparqlBinding | undefined,
  deadlines?: readonly Deadline[],
): DateAmendment[] {
  const articles = dateSettingArticles(CellarSparqlService.bindingValue(citation, 'datesOfEffect'));
  for (const { provision } of deadlines ?? []) {
    const number = /^Article (\d+[a-z]{0,2})/.exec(provision ?? '')?.[1];
    if (number) articles.add(number);
  }
  const byCelex = new Map<string, Set<string>>();
  for (const binding of bindings) {
    const celex = CellarSparqlService.bindingValue(binding, 'amenderCelex');
    const location = CellarSparqlService.bindingValue(binding, 'location');
    if (!celex || !location) continue;
    for (const article of articles) {
      const at = `${ARTICLE_LOCATION}${article}`;
      if (location === at || location.startsWith(`${at} `) || location.startsWith(`${at}.`)) {
        byCelex.set(celex, (byCelex.get(celex) ?? new Set()).add(article));
      }
    }
  }
  return [...byCelex]
    .map(([celex, matched]) => ({ celex, articles: [...matched].sort(PROVISION_ORDER.compare) }))
    .sort((a, b) => a.celex.localeCompare(b.celex));
}

/** One amending act dated after a consolidated text's `consolidated_as_of` (#217). */
export interface UnmergedAmendment {
  /** CELEX of the amending act. */
  celex: string;
  /** Chosen effective date (`YYYY-MM-DD`): earliest real EV, else earliest real entry-into-force, else `work_date_document`. */
  date: string;
  /** Whether the effective date is on or before today (UTC) or still ahead. */
  status: 'in_force' | 'pending';
}

/** Outcome of checking CELLAR for amending acts not yet merged into the current consolidated text (#217). */
export type UnmergedAmendmentsResult =
  | { amendments: UnmergedAmendment[]; kind: 'checked'; notice?: string | undefined }
  | { kind: 'unchecked' };

/** An ISO calendar day (`YYYY-MM-DD`), excluding CELLAR's undated placeholders. */
function realIsoDate(value: string | undefined): string | undefined {
  const day = value?.slice(0, 10);
  return day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? cellarDate(day) : undefined;
}

/**
 * The query for an act's incoming amending acts and their dates (#217): each work
 * carrying `cdm:resource_legal_amends_resource_legal` targeting `actWork` and a CELEX,
 * with its optional `work_date_document`, `resource_legal_date_entry-into-force`, and
 * the entry-into-force axiom's `annotation:type_of_date`. Carries no `LIMIT`, which
 * `CellarSparqlService.query` would cap at `MAX_SPARQL_RESULTS` (100): heavily amended
 * acts such as REACH (`32006R1907`) return over 100 rows and answer in ~230 ms.
 */
export function actAmendmentsQuery(actWork: string): string {
  return withIncompleteWorks(
    `
SELECT DISTINCT ?amendingCelex ?docDate ?eifDate ?effectType
WHERE {
  ?amender cdm:resource_legal_amends_resource_legal <${actWork}> ;
    cdm:resource_legal_id_celex ?amendingCelex .
  OPTIONAL { ?amender cdm:work_date_document ?docDate . }
  OPTIONAL {
    ?amender cdm:resource_legal_date_entry-into-force ?eifDate .
    OPTIONAL {
      ?effectAxiom <${OWL}annotatedSource> ?amender ;
        <${OWL}annotatedProperty> cdm:resource_legal_date_entry-into-force ;
        <${OWL}annotatedTarget> ?eifDate ;
        ${TYPE_OF_DATE} ?effectType .
    }
  }
}`,
    `?incompleteWork cdm:resource_legal_amends_resource_legal <${actWork}> .`,
  );
}

/**
 * The amending acts in {@link actAmendmentsQuery}'s rows whose chosen effective date is
 * strictly after `consolidatedAsOf`, deduplicated by CELEX and sorted by date ascending,
 * then CELEX ascending (#217). Per amending act, the effective date is:
 *  1. the earliest real `EV` date (`type_of_date === 'EV'`),
 *  2. else the earliest real `resource_legal_date_entry-into-force` date,
 *  3. else the earliest real `work_date_document`.
 *
 * Placeholder dates (`1001-01-01`, `1002-02-02`) are dropped via {@link cellarDate}; an
 * amending act with no real date at all is omitted rather than reported with a fabricated
 * or placeholder date. Each retained act is classified against `today` (UTC `YYYY-MM-DD`):
 * `<= today` is `in_force`, `> today` is `pending`.
 */
export function readUnmergedAmendments(
  bindings: SparqlBinding[],
  consolidatedAsOf: string,
  today: string,
): UnmergedAmendment[] {
  if (!consolidatedAsOf) return [];
  const minDate = (current: string | undefined, next: string): string =>
    current === undefined || next < current ? next : current;
  const byCelex = new Map<string, { doc?: string; eif?: string; ev?: string }>();
  for (const binding of bindings) {
    const celex = CellarSparqlService.bindingValue(binding, 'amendingCelex');
    if (!celex) continue;
    let entry = byCelex.get(celex);
    if (!entry) {
      entry = {};
      byCelex.set(celex, entry);
    }
    const docDate = realIsoDate(CellarSparqlService.bindingValue(binding, 'docDate'));
    if (docDate) entry.doc = minDate(entry.doc, docDate);
    const eifDate = realIsoDate(CellarSparqlService.bindingValue(binding, 'eifDate'));
    if (eifDate) {
      entry.eif = minDate(entry.eif, eifDate);
      const rawType = CellarSparqlService.bindingValue(binding, 'effectType');
      if (rawType !== undefined && effectTypeOf(rawType) === 'entry_into_force') {
        entry.ev = minDate(entry.ev, eifDate);
      }
    }
  }

  const unmerged: UnmergedAmendment[] = [];
  for (const [celex, dates] of byCelex) {
    const date = dates.ev ?? dates.eif ?? dates.doc;
    if (!date || date <= consolidatedAsOf) continue;
    unmerged.push({ celex, date, status: date <= today ? 'in_force' : 'pending' });
  }
  return unmerged.sort((a, b) => a.date.localeCompare(b.date) || a.celex.localeCompare(b.celex));
}

/**
 * Read the amending acts on `actWork` not yet merged as of `consolidatedAsOf` (#217).
 * Best-effort: a CELLAR failure logs a warning and returns `{ kind: 'unchecked' }` so a
 * document fetch still succeeds and discloses the gap. The read ends at
 * {@link BEST_EFFORT_READ_TIMEOUT_MS}, every attempt and backoff together. Caller
 * cancellation and anything that is not a CELLAR failure propagate.
 */
export async function fetchUnmergedAmendments(
  svc: Pick<CellarSparqlService, 'query'>,
  actWork: string,
  consolidatedAsOf: string,
  today: string,
  ctx: Context,
): Promise<UnmergedAmendmentsResult> {
  let bindings: SparqlBinding[];
  try {
    bindings = await svc.query(actAmendmentsQuery(actWork), ctx, {
      timeoutMs: BEST_EFFORT_READ_TIMEOUT_MS,
    });
  } catch (error) {
    if (!isDegradableCellarError(error, ctx.signal)) throw error;
    ctx.log.warning('Unmerged-amendments check failed; serving consolidated text without it', {
      actWork,
      error: error.message,
    });
    return { kind: 'unchecked' };
  }
  return {
    kind: 'checked',
    amendments: readUnmergedAmendments(bindings, consolidatedAsOf, today),
    notice: incompleteWorksNotice('amended_by', bindings),
  };
}
