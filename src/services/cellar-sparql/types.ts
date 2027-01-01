/**
 * @fileoverview Shared domain types for the CELLAR SPARQL service and EUR-Lex content service.
 * @module services/cellar-sparql/types
 */

import type { WorkCitation } from './citation-annotations.js';
import type { LegislativeProcedureSummary } from './legislative-procedures.js';
import type { CaseAction } from './lodged-case.js';

/**
 * A single SPARQL term: an IRI, a blank node, or a literal. Virtuoso tags every
 * term with `type` and `value`, and adds `datatype` for a typed literal or
 * `xml:lang` for a language-tagged one — the two are mutually exclusive per the
 * SPARQL 1.1 JSON results format.
 */
export interface SparqlTerm {
  datatype?: string;
  type: string;
  value: string;
  'xml:lang'?: string;
}

/** A single binding row from a SPARQL SELECT result. */
export type SparqlBinding = Record<string, SparqlTerm>;

/** The full SPARQL results JSON envelope from Virtuoso. */
export interface SparqlResultsJson {
  head: { vars: string[] };
  results: { bindings: SparqlBinding[] };
}

/** A single CDM relation between works. */
export interface WorkRelation {
  adoptedBy?: string[];
  caseActions?: CaseAction[];
  /** Case reference parsed from a sector-6 related work's English title (e.g. "Case C-521/21."). */
  caseReference?: string;
  /**
   * The distinct places CELLAR annotates a `cites` edge with. Set only when the traversal
   * reads citations and CELLAR records at least one it ties to this edge.
   */
  citations?: WorkCitation[];
  /**
   * Sorted ISO 3166-1 alpha-3 country codes from `cdm:case-law_originates_in_country`.
   * Set on sector-6 and sector-8 relations, when the traversal reads case-law facts
   * and CELLAR records at least one non-provisional country.
   */
  countries?: string[];
  direction: 'outgoing' | 'incoming';
  /** ECLI recorded on a national decision. */
  ecli?: string;
  /**
   * Lowest recorded notification date of a national implementing measure (`YYYY-MM-DD`),
   * work-level rather than directive-scoped. Set on `national_transposition` relations
   * only, and absent when CELLAR holds none or only an undated placeholder.
   */
  notificationDate?: string;
  procedureReferences?: string[];
  procedures?: LegislativeProcedureSummary[];
  /**
   * Sorted English `fd_100` labels, outcome included, from
   * `cdm:case-law_has_type_procedure_concept_type_procedure` (#243), as eurlex_get_cases
   * reports them. Set on sector-6 case-law relations only, when the traversal reads
   * case-law facts and CELLAR records at least one non-provisional procedure type.
   */
  procedureTypes?: string[];
  /**
   * The distinct, compacted designators of the provisions the edge's location axioms
   * record, sorted; they name provisions of the edge's object. Set only when the
   * traversal reads provisions and the edge records at least one.
   */
  provisions?: string[];
  /**
   * Publication date of a national implementing measure in its national official journal
   * (`YYYY-MM-DD`). Set on `national_transposition` relations only, and absent when
   * CELLAR holds none or only an undated placeholder.
   */
  publicationDate?: string;
  /**
   * CELEX of the versions of a Lisbon treaty article or text the edge targets, sorted.
   * Set on the incoming rows of a traversal that reads every version (#199).
   */
  recordedAgainst?: string[];
  /** National court that referred a preliminary ruling, parsed from a sector-6 English title. */
  referringCourt?: string;
  relatedCelexNumber?: string;
  /**
   * The related work's document date (`YYYY-MM-DD`), the value its page is ordered by.
   * Absent when it has none, or only CELLAR's undated placeholder.
   */
  relatedDate?: string;
  /**
   * ISO 3166-1 alpha-3 member-state code of a national implementing measure, read
   * from its sector-7 CELEX. Set on `national_transposition` relations only.
   */
  relatedMemberState?: string;
  /** The related work's English expression title, whole. Absent when it has none in English. */
  relatedTitle?: string;
  relatedWorkUri: string;
  relationType: string;
  resourceType?: string;
  rulings?: string[];
}
