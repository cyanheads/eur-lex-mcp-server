/**
 * @fileoverview eurlex_comparative_analysis — Comparative EU ↔ US legal analysis prompt.
 * @module mcp-server/prompts/definitions/eurlex-comparative-analysis
 */

import { prompt, z } from '@cyanheads/mcp-ts-core';
import { nonBlankText } from '@/mcp-server/tools/non-blank-text.js';

/** Identifier for each fixed axis of the analysis framework. */
type AxisKey =
  | 'regulatory_scope'
  | 'core_obligations'
  | 'key_differences'
  | 'enforcement'
  | 'recent_developments'
  | 'practical_implications';

/**
 * The fixed analysis axes, rendered in order. `key_differences` doubles as the
 * swing slot that carries a non-overlapping focus as its own section.
 */
const ANALYSIS_AXES: ReadonlyArray<{ key: AxisKey; title: string; question: string }> = [
  {
    key: 'regulatory_scope',
    title: 'Regulatory scope',
    question: 'What conduct or activity is covered? Who are the regulated entities?',
  },
  {
    key: 'core_obligations',
    title: 'Core obligations',
    question: 'What must regulated parties do or refrain from?',
  },
  {
    key: 'key_differences',
    title: 'Key differences',
    question: 'Where do the EU and US approaches diverge most significantly?',
  },
  {
    key: 'enforcement',
    title: 'Enforcement',
    question: 'Who enforces the rules and what are the penalties?',
  },
  {
    key: 'recent_developments',
    title: 'Recent developments',
    question: 'Recent legislation, court decisions, or regulatory guidance.',
  },
  {
    key: 'practical_implications',
    title: 'Practical implications',
    question: 'For a multinational entity operating in both jurisdictions.',
  },
];

/**
 * Map an optional focus to the fixed axis it overlaps, or null when it raises a
 * genuinely new angle. Overlapping focuses (enforcement, penalties, remedies,
 * recent developments, …) fold into their axis so the framework never renders
 * two near-duplicate sections — one for the focus and one for the axis it
 * restates (issue #37). A focus matching nothing takes the swing slot as its
 * own dedicated section.
 */
function matchFocusToAxis(focus: string): AxisKey | null {
  const f = focus.toLowerCase();
  const rules: ReadonlyArray<readonly [AxisKey, RegExp]> = [
    ['enforcement', /enforce|penalt|sanction|remed|liabilit|prosecut/],
    ['recent_developments', /recent|latest|newest|\bdevelopment/],
    ['key_differences', /difference|diverg|contrast|\bcompar|distinct/],
    ['regulatory_scope', /\bscope|coverage|applicab|regulated entit|who is (?:covered|regulated)/],
    ['core_obligations', /obligation|\bduty|\bduties|requirement|complian/],
    ['practical_implications', /practical|implication|operational/],
  ];
  for (const [key, pattern] of rules) {
    if (pattern.test(f)) return key;
  }
  return null;
}

export const eurlex_comparative_analysis = prompt('eurlex_comparative_analysis', {
  description:
    'Frame a comparative legal analysis of a policy domain across EU and US law, driving eurlex_search_documents, eurlex_get_document, eurlex_get_cases, and eurlex_get_relations for the EU side and courtlistener_search_opinions for the US counterpart.',
  args: z.object({
    domain: nonBlankText(
      'domain must name a policy domain, not empty or whitespace only.',
    ).describe(
      'Policy domain for the comparison (e.g. "data privacy", "antitrust", "AI regulation", "food safety").',
    ),
    focus: z
      .string()
      .optional()
      .describe(
        'Optional sub-topic or specific aspect to focus on (e.g. "enforcement mechanisms", "data subject rights", "remedies").',
      ),
  }),

  generate: (args) => {
    const domain = args.domain;
    const focus = args.focus?.trim();
    const focusLine = focus ? ` with emphasis on **${focus}**` : '';

    // Route an overlapping focus into its existing axis rather than appending a
    // duplicate section; a non-overlapping focus takes the "Key differences"
    // swing slot as its own dedicated section (issue #37).
    const matchedAxis = focus ? matchFocusToAxis(focus) : null;
    const emphasizedFocus = focus ? focus.charAt(0).toUpperCase() + focus.slice(1) : '';

    const framework = ANALYSIS_AXES.map((axis, i) => {
      const n = i + 1;
      if (focus && matchedAxis === axis.key) {
        // Overlapping focus — this axis carries it, titled by the focus itself.
        return `${n}. **${emphasizedFocus}** — ${axis.question}`;
      }
      if (axis.key === 'key_differences' && focus && !matchedAxis) {
        // Non-overlapping focus — its own dedicated section in the swing slot.
        return `${n}. **${emphasizedFocus}** — Deep dive into this specific aspect.`;
      }
      return `${n}. **${axis.title}** — ${axis.question}`;
    }).join('\n');

    return [
      {
        role: 'user',
        content: {
          type: 'text',
          text: `Please provide a comparative legal analysis of **${domain}**${focusLine} across EU and US jurisdictions.

## Research Plan

### EU Side
1. Restate "${domain}" in the vocabulary of EU law first: EuroVoc labels and act titles name the legal field, not the everyday or US term. For example, "AI regulation" → "artificial intelligence", "data privacy" → "data protection" or "personal data", "antitrust" → "competition law" or "rules on competition", "food safety" → "food safety" or "food law". Call **eurlex_browse_subjects** with each restated term, as a whole phrase, to identify relevant EuroVoc concept URIs.
2. Call **eurlex_search_documents** to find key legislative acts, with one \`document_type\` per call (\`REG\`, then \`DIR\`):
   - \`eurovoc_concept\` set to a concept URI from step 1, with \`include_narrower: true\`, for breadth: without it the search leaves out every act indexed only under a narrower concept. Results run newest first, so a foundational act can fall past the first page.
   - \`keyword\` set to a phrase an act's title would carry, such as "personal data", "rules on competition", "food law", or "artificial intelligence", to reach the foundational acts. When step 1 finds no concept, run this keyword search alone.
   - For a landmark act you already know by citation (e.g. "Regulation (EU) 2016/679"), call **eurlex_lookup_celex** to resolve it to its CELEX number.
3. Call **eurlex_get_document** on the most significant act(s) to retrieve full text and metadata.
4. Call **eurlex_get_relations** on key acts to understand the legislative history and amendments.
5. Call **eurlex_get_cases** for the Court of Justice's case law: \`subject\` set to a short case-law subject label for the field ("competition", "personal data", "food safety", "state aid"), \`case_type: "judgment"\`, and \`date_from\` five years back, then read \`query_echo.subject_labels\` for the subjects the phrase covered. The case-law classification is coarser than EuroVoc: "competition law", "rules on competition", "food law", and "artificial intelligence" match no label and return an empty page. When no label fits, search case titles with \`keyword\` instead; an empty result in a new field can mean the Court has not ruled there yet.
6. Call **eurlex_get_relations** with \`interpreted_by\` in \`relation_types\` for the rulings that interpret the key acts from step 2, the treaty articles their \`legal_basis\` relation returns (e.g. \`12012E016\` for the GDPR), and, in a field the Treaties govern directly, those articles themselves (\`12016E101\` and \`12016E102\` for Articles 101 and 102 TFEU). Resolve any other treaty article from its citation with **eurlex_lookup_celex** (e.g. "Article 8 of the Charter").

### US Side
7. Call **courtlistener_search_opinions** with query "${domain}" to find significant US court decisions.
8. Supplement with relevant federal statutes or regulations where applicable.

## Analysis Framework

After gathering sources, structure your analysis around:

${framework}

Please cite specific EU acts (with CELEX numbers) and US cases/statutes as you go.`,
        },
      },
    ];
  },
});
