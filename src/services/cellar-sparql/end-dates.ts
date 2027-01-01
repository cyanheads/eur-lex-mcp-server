/**
 * @fileoverview CELLAR end-of-validity annotations and the subset used by searches and summaries.
 * @module services/cellar-sparql/end-dates
 */
import { UNDATED_PLACEHOLDERS } from './sort-window.js';

const TYPES = {
  'A/PAR': 'repealed',
  'AI/PAR': 'implicitly_repealed',
  'R/PAR': 'replaced',
  'P/PAR': 'extended',
  L: 'linked',
  'FIN/VAL/PART': 'partial_end',
  'FIN/MANDAT': 'end_of_term',
} as const;

/** Public codes, including the fallback for missing or unfamiliar annotations. */
export const END_TYPES = [...Object.values(TYPES), 'end_of_validity'] as const;

/** Several acts or provisions can share the same calendar day. */
export interface EndDate {
  act?: string;
  date: string;
  provision?: string;
  type: (typeof END_TYPES)[number];
}

/** Exclude CELLAR's open end and both undated literals before sorting. */
export function realDateFilter(day: string): string {
  return `FILTER(${day} NOT IN (${[...UNDATED_PLACEHOLDERS, '9999-12-31'].map((d) => `"${d}"^^xsd:date`).join(', ')}))`;
}

/** Match the annotation on this exact triple. Keep dates even without an axiom. */
export function endDatePattern(work: string, day: string): string {
  return `${work} cdm:resource_legal_date_end-of-validity ${day} .
    ${realDateFilter(day)}
    OPTIONAL {
      ${day}Axiom <http://www.w3.org/2002/07/owl#annotatedSource> ${work} ;
        <http://www.w3.org/2002/07/owl#annotatedProperty> cdm:resource_legal_date_end-of-validity ;
        <http://www.w3.org/2002/07/owl#annotatedTarget> ${day} .
      OPTIONAL { ${day}Axiom <http://publications.europa.eu/ontology/annotation#comment_on_date> ${day}Comment . }
    }`;
}

/** Filter individual axioms: a partial end and a repeal can coincide (32006R1901). */
export function qualifyingEndPattern(work: string, day: string): string {
  return `${endDatePattern(work, day)}
    FILTER(!BOUND(${day}Comment) || (!STRSTARTS(STR(${day}Comment), "{FIN/VAL/PART|") && !STRSTARTS(STR(${day}Comment), "{FIN/MANDAT|")))`;
}

/** Parse a comment whose authority and CELEX tokens have been reduced to {CODE}. */
export function readEndDates(date: string, comment: string): EndDate[] {
  const [first, ...words] = comment.trim().split(/\s+/);
  const code = first?.startsWith('{') && first.endsWith('}') ? first.slice(1, -1) : '';
  const type = Object.hasOwn(TYPES, code) ? TYPES[code as keyof typeof TYPES] : 'end_of_validity';
  const entry: EndDate = { date, type };
  const acts = new Set<string>();
  for (const word of words) {
    const id = word.startsWith('{') && word.endsWith('}') ? word.slice(1, -1) : word;
    if (/^[0-9A-Z]\d{4}[A-Z]{1,3}\d{4,}(?:\(\d+\))?$/.test(id)) {
      acts.add(id);
    }
  }
  if (type === 'partial_end') {
    // Only the leading location belongs to this act. {V} introduces a reference.
    const location: string[] = [];
    for (const word of words) {
      if (word === '{ART}') location.push('Article');
      else if (word === '{ANN}') location.push('Annex');
      else if (word === '{PT}') location.push('Point');
      else if (word === '{ET}') location.push('and');
      else if (location.length && /^[0-9IVXLC][0-9a-zIVXLC.()]*$/.test(word)) location.push(word);
      else break;
    }
    if (location.length) entry.provision = location.join(' ');
  }
  return acts.size ? [...acts].map((act) => ({ ...entry, act })) : [entry];
}

/** Latest future end of an act still flagged in force, excluding terms and partial ends. */
export function futureEnd(
  ends: readonly EndDate[] | undefined,
  inForce: boolean | undefined,
  today: string,
) {
  if (!inForce) return;
  return ends?.findLast(
    (e) => e.date > today && e.type !== 'partial_end' && e.type !== 'end_of_term',
  );
}

/** A linked date describes a dependency, not an unconditional expiry. */
export function endNotice(end: EndDate): string {
  return end.type === 'linked'
    ? `CELLAR links the recorded end of validity (${end.date}) to ${end.act ?? 'another act'}.`
    : `CELLAR records an end of validity on ${end.date}${end.act ? ` (${end.type === 'end_of_validity' ? 'see' : `${end.type.replaceAll('_', ' ')} by`} ${end.act})` : ''}.`;
}
