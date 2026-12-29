/**
 * @fileoverview Tests for the case-law outline (#117): parseDocumentStructure on a
 * sector-6 body — top-level section headings from each generation's markup, the
 * operative part of a judgment or order, the same outline in html, Markdown, and
 * Formex — and extractSections over it. Fixtures are trimmed live bodies.
 * @module tests/services/act-structure.case-law.test
 */

import { describe, expect, it } from 'vitest';
import {
  type ActHeading,
  extractSections,
  parseActStructure,
  parseDocumentStructure,
  readDocumentStructure,
  readSelectorString,
} from '@/services/eurlex-content/act-structure.js';
import type { EurLexLanguage } from '@/services/eurlex-content/eurlex-content-service.js';
import { AI_ACT_HEADINGS, actHtml } from '../fixtures/eurlex-act-headings.js';
import {
  AG_OPINION_COJ,
  AG_OPINION_COJ_NUMBERED,
  AG_OPINION_FORMEX_LEVEL1,
  AG_OPINION_LEGACY,
  GC_JUDGMENT_COJ_62017TJ0612,
  GC_JUDGMENT_COJ_62018TJ0604,
  GC_JUDGMENT_COJ_EXTRACTS_62019TJ0355_EN,
  GC_JUDGMENT_COJ_EXTRACTS_62021TJ0079_EN,
  GC_JUDGMENT_COJ_EXTRACTS_62021TJ0079_FR,
  GC_JUDGMENT_CONVEX,
  GC_JUDGMENT_WORD,
  GC_JUDGMENT_WORD_NUMBERED,
  JUDGMENT_COJ,
  JUDGMENT_COJ_NL,
  JUDGMENT_CONVEX_DE,
  JUDGMENT_CONVEX_EN,
  JUDGMENT_CONVEX_FR,
  JUDGMENT_FORMEX,
  JUDGMENT_FORMEX_LEVEL1,
  JUDGMENT_FORMEX_QUOTED_L1,
  LEGACY_JUDGMENT,
  LEGACY_ORDER,
  ORDER_WORD,
} from '../fixtures/eurlex-case-law.js';
import { bestCpuMs, CPU_TIMED_TEST_TIMEOUT_MS } from '../helpers/cpu-time.js';
import { htmlToMarkdown } from '../helpers/markdown.js';

const GOOGLE_SPAIN_EN = [
  'Legal context',
  'The dispute in the main proceedings and the questions referred for a preliminary ruling',
  'Consideration of the questions referred',
  'Costs',
];

/** The outline as [kind, number, label] triples. */
const entries = (headings: readonly ActHeading[]) =>
  headings.map((h) => [h.kind, h.number, h.label]);

/** The expected outline: headings numbered from 1, then the operative part when there is one. */
const outline = (labels: readonly string[], operative: boolean) => [
  ...labels.map((label, i) => ['heading', String(i + 1), label]),
  ...(operative ? [['operative_part', '', 'Operative part']] : []),
];

/** Each case-law body, its CELEX and served language, and the outline it carries. */
const BODIES: [string, string, EurLexLanguage, string, readonly string[], boolean][] = [
  ['62012CJ0131 EN (CONVEX)', '62012CJ0131', 'EN', JUDGMENT_CONVEX_EN, GOOGLE_SPAIN_EN, true],
  [
    '62012CJ0131 FR (CONVEX)',
    '62012CJ0131',
    'FR',
    JUDGMENT_CONVEX_FR,
    [
      'Le cadre juridique',
      'Le litige au principal et les questions préjudicielles',
      'Sur les questions préjudicielles',
      'Sur les dépens',
    ],
    true,
  ],
  [
    '62012CJ0131 DE (CONVEX)',
    '62012CJ0131',
    'DE',
    JUDGMENT_CONVEX_DE,
    ['Rechtlicher Rahmen', 'Ausgangsverfahren und Vorlagefragen', 'Zu den Vorlagefragen', 'Kosten'],
    true,
  ],
  [
    '62014TJ0353 (GC, CONVEX)',
    '62014TJ0353',
    'EN',
    GC_JUDGMENT_CONVEX,
    ['Background to the dispute', 'Procedure and forms of order sought', 'Law'],
    true,
  ],
  ['62019CJ0311 (coj-)', '62019CJ0311', 'EN', JUDGMENT_COJ, GOOGLE_SPAIN_EN, true],
  [
    '62019CJ0311 NL (coj-, a ruling with no lead-in phrase)',
    '62019CJ0311',
    'NL',
    JUDGMENT_COJ_NL,
    [
      'Toepasselijke bepalingen',
      'Hoofdgeding en prejudiciële vragen',
      'Beantwoording van de prejudiciële vragen',
      'Kosten',
    ],
    true,
  ],
  [
    '62023CC0135 (AG opinion, coj-)',
    '62023CC0135',
    'EN',
    AG_OPINION_COJ,
    [
      'Introduction',
      'Legal context',
      'Facts, procedure and question referred for a preliminary ruling',
      'Analysis',
      'Conclusion',
    ],
    false,
  ],
  [
    '62025TJ0069 (Word export)',
    '62025TJ0069',
    'EN',
    GC_JUDGMENT_WORD,
    [
      'Legal context',
      'The dispute in the main proceedings and the question referred for a preliminary ruling',
      'Consideration of the question referred',
      'Costs',
    ],
    true,
  ],
  ['62023CO0141 (order, Word export)', '62023CO0141', 'EN', ORDER_WORD, [], true],
  [
    '61962CJ0026 (legacy text/html)',
    '61962CJ0026',
    'EN',
    LEGACY_JUDGMENT,
    ['Keywords', 'Summary', 'Parties', 'Subject of the case', 'Grounds', 'Decision on costs'],
    true,
  ],
  [
    '61975CO0054 (legacy order, contents listing the first heading)',
    '61975CO0054',
    'EN',
    LEGACY_ORDER,
    ['Parties', 'Grounds', 'Decision on costs'],
    true,
  ],
  [
    '62006CC0341 (legacy AG opinion, title only)',
    '62006CC0341',
    'EN',
    AG_OPINION_LEGACY,
    [],
    false,
  ],
];

describe('case-law outline (#117)', () => {
  describe.each(BODIES)('%s', (_name, celex, language, html, labels, operative) => {
    const md = htmlToMarkdown(html);

    it('lists every top-level heading, then the operative part of a judgment or order', () => {
      expect(entries(parseDocumentStructure(celex, html, 'html', language))).toEqual(
        outline(labels, operative),
      );
    });

    it('gives the Markdown body the same outline, read against its source HTML', () => {
      const headings = parseDocumentStructure(celex, md, 'markdown', language, html);
      expect(entries(headings)).toEqual(outline(labels, operative));
      // Each Markdown offset lands on the line that carries the landmark.
      for (const h of headings.filter((x) => x.kind === 'heading')) {
        expect(md.slice(h.offset).replace(/^#+ |\*\*/g, '')).toMatch(
          new RegExp(`^${h.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
        );
      }
    });

    it('lands each html heading offset on the start of its heading line', () => {
      for (const h of parseDocumentStructure(celex, html, 'html', language)) {
        const before = html.slice(0, h.offset);
        expect(before === '' || before.endsWith('\n') || before.endsWith('>')).toBe(true);
        if (h.kind === 'heading') expect(html.slice(h.offset)).toMatch(/^\s*<(?:p|P|h2)\b/);
      }
    });
  });

  it('keeps the CONVEX formula found in a layout-table cell, starting the part at that table', () => {
    const headings = parseDocumentStructure('62012CJ0131', JUDGMENT_CONVEX_EN, 'html', 'EN');
    const operative = headings.find((h) => h.kind === 'operative_part');
    const formula = JUDGMENT_CONVEX_EN.indexOf('On those grounds, the Court (Grand Chamber)');
    expect(operative).toBeDefined();
    // The act parser's #106 rule reads a table cell as quoted text; this one is not dropped.
    expect(JUDGMENT_CONVEX_EN.slice(operative!.offset, formula)).toMatch(
      /^\s*<table\b[\s\S]*<td\b[\s\S]*<p class="normal">$/,
    );
    expect(JUDGMENT_CONVEX_EN.slice(0, operative!.offset)).toContain('Since these proceedings');
  });

  it('places the legacy operative part at its <a name="DI"/> anchor, past the contents link', () => {
    const operative = parseDocumentStructure('61962CJ0026', LEGACY_JUDGMENT, 'html', 'EN').at(-1)!;
    expect(operative.kind).toBe('operative_part');
    expect(LEGACY_JUDGMENT.slice(operative.offset)).toMatch(/^<a name="DI"\/><h2>Operative part/);
    expect(LEGACY_JUDGMENT.indexOf('href="#DI"')).toBeLessThan(operative.offset);

    const md = htmlToMarkdown(LEGACY_JUDGMENT);
    const inMd = parseDocumentStructure('61962CJ0026', md, 'markdown', 'EN', LEGACY_JUDGMENT);
    expect(md.slice(inMd.at(-1)!.offset)).toMatch(/^## Operative part/);
    // The table of contents renders the same words as a plain line before it.
    expect(md.indexOf('Operative part')).toBeLessThan(inMd.at(-1)!.offset);
  });

  it('lands each legacy Markdown heading on its ATX line, past a contents line reading the same', () => {
    const md = htmlToMarkdown(LEGACY_ORDER);
    const headings = parseDocumentStructure('61975CO0054', md, 'markdown', 'EN', LEGACY_ORDER);
    // The contents list renders "Parties" as a plain line before the heading.
    expect(md).toMatch(/^Parties\s*$[\s\S]*^## Parties$/m);
    for (const h of headings) {
      const label = h.kind === 'operative_part' ? 'Operative part' : h.label;
      expect(md.slice(h.offset)).toMatch(new RegExp(`^## ${label}\\n`));
    }
  });

  it('leaves out the <h2> naming a legacy AG opinion, after its <a name="OP"/> anchor', () => {
    expect(AG_OPINION_LEGACY).toContain(
      '<a name="OP"/>\n            <h2 class="rech">Opinion of the Advocate-General</h2>',
    );
    const md = htmlToMarkdown(AG_OPINION_LEGACY);
    expect(md).toContain('## Opinion of the Advocate-General');
    expect(parseDocumentStructure('62006CC0341', AG_OPINION_LEGACY, 'html', 'EN')).toEqual([]);
    expect(parseDocumentStructure('62006CC0341', md, 'markdown', 'EN', AG_OPINION_LEGACY)).toEqual(
      [],
    );
    // Without the anchor, the same <h2> is an ordinary section heading.
    const unanchored = AG_OPINION_LEGACY.replace('<a name="OP"/>', '');
    expect(entries(parseDocumentStructure('62006CC0341', unanchored, 'html', 'EN'))).toEqual(
      outline(['Opinion of the Advocate-General'], false),
    );
  });

  it('never lists the document header lines as headings', () => {
    const judgment = parseDocumentStructure('62019CJ0311', JUDGMENT_COJ, 'html', 'EN');
    const opinion = parseDocumentStructure('62023CC0135', AG_OPINION_COJ, 'html', 'EN');
    const labels = [...judgment, ...opinion].map((h) => h.label);
    for (const header of [
      'JUDGMENT OF THE COURT (Fourth Chamber)',
      'Judgment',
      'OPINION OF ADVOCATE GENERAL',
      'SZPUNAR',
    ]) {
      expect(JUDGMENT_COJ + AG_OPINION_COJ).toContain(header);
      expect(labels).not.toContain(header);
    }
    expect(labels.some((l) => /3 December 2020|delivered on/.test(l))).toBe(false);
    // An opinion's first heading, before its point 1, is a section, not a title.
    expect(opinion[0]?.label).toBe('Introduction');
  });

  it('gives an AG opinion no operative part, even over a paragraph opening with the formula', () => {
    const html = `${AG_OPINION_COJ}<p class="coj-normal">On those grounds, I propose that the Court answer:</p>`;
    expect(
      parseDocumentStructure('62023CC0135', html, 'html', 'EN').some(
        (h) => h.kind === 'operative_part',
      ),
    ).toBe(false);
  });

  it('reads the formula in the language served', () => {
    const french = parseDocumentStructure('62012CJ0131', JUDGMENT_CONVEX_FR, 'html', 'EN');
    expect(french.some((h) => h.kind === 'operative_part')).toBe(false);
    const upper =
      '<p class="title-grseq-2">Costs</p>\n<p>ON THOSE GROUNDS, THE COURT hereby rules:</p>';
    expect(entries(parseDocumentStructure('61975CJ0001', upper, 'html', 'EN'))).toEqual(
      outline(['Costs'], true),
    );
    const glued = '<p class="title-grseq-2">Costs</p>\n<p>On those groundsless words</p>';
    expect(entries(parseDocumentStructure('61975CJ0001', glued, 'html', 'EN'))).toEqual(
      outline(['Costs'], false),
    );
  });

  it('takes a Dutch paragraph for the ruling only when it names the court, the verb, and a colon', () => {
    const grounds =
      '<p class="coj-sum-title-1"><span class="coj-bold">Kosten</span></p>\n<p>Het Hof heeft reeds geoordeeld dat die regeling verenigbaar is.</p>';
    expect(entries(parseDocumentStructure('62019CJ0311', grounds, 'html', 'NL'))).toEqual(
      outline(['Kosten'], false),
    );
    const order = `${grounds}\n<p>De vicepresident van het Hof beschikt:</p>`;
    expect(entries(parseDocumentStructure('62023CO0141', order, 'html', 'NL'))).toEqual(
      outline(['Kosten'], true),
    );
  });

  it.each([
    'Slijedom navedenoga, Sud (veliko vijeće) odlučuje:',
    'Slijedom navedenog, Sud (deseto vijeće) odlučuje:',
  ])('takes the Croatian ruling with or without the final vowel: %s', (ruling) => {
    const html = `<p class="coj-sum-title-1"><span class="coj-bold">Troškovi</span></p>\n<p>${ruling}</p>`;
    expect(entries(parseDocumentStructure('62018CJ0311', html, 'html', 'HR'))).toEqual(
      outline(['Troškovi'], true),
    );
  });

  it(
    'bounds the Dutch formula on a long paragraph with no period',
    async () => {
      // A quadratic pattern takes ~1.9 s on this paragraph; the bound, in CPU time, is
      // over 10x below that.
      const paragraph = `<p>Het Hof ${'verklaart '.repeat(12_600)}</p>`;
      const best = await bestCpuMs(
        () => parseDocumentStructure('62019CJ0311', paragraph, 'html', 'NL'),
        3,
      );
      expect(best).toBeLessThan(150);
    },
    CPU_TIMED_TEST_TIMEOUT_MS,
  );

  describe('a judgment quoting the formula before its ruling', () => {
    const html = [
      '<p class="title-grseq-2">Grounds</p>',
      '<p>On those grounds, the Court held in its earlier judgment that the measure was lawful.</p>',
      '<p class="title-grseq-2">Costs</p>',
      '<p>Since these proceedings are, for the parties, a step in the action pending before the court.</p>',
      '<p>On those grounds, the Court hereby rules:</p>',
      '<p>1. The measure is valid.</p>',
    ].join('\n');
    const ruling = 'On those grounds, the Court hereby rules:';

    it('opens the operative part at the last paragraph opening with the formula', () => {
      const headings = parseDocumentStructure('62012CJ0131', html, 'html', 'EN');
      expect(entries(headings)).toEqual(outline(['Grounds', 'Costs'], true));
      expect(html.slice(headings.at(-1)!.offset)).toMatch(new RegExp(`^<p>${ruling}`));
    });

    it('does the same in Markdown, with and without its source HTML', () => {
      const md = htmlToMarkdown(html);
      const withSource = parseDocumentStructure('62012CJ0131', md, 'markdown', 'EN', html);
      expect(entries(withSource)).toEqual(outline(['Grounds', 'Costs'], true));
      const alone = parseDocumentStructure('62012CJ0131', md, 'markdown', 'EN');
      expect(entries(alone)).toEqual(outline([], true));
      for (const headings of [withSource, alone]) {
        expect(md.slice(headings.at(-1)!.offset)).toMatch(new RegExp(`^${ruling}`));
      }
    });
  });

  it('anchors a heading on a CRLF line at the start of that line', () => {
    const html =
      '<body>\r\n      <p class="title-grseq-2">\r\n         <span class="bold">Costs</span>\r\n      </p>\r\n';
    const [costs] = parseDocumentStructure('62012CJ0131', html, 'html', 'EN');
    expect(costs?.offset).toBe(html.indexOf('      <p'));
  });

  it('reads a Markdown body with no source HTML for its operative part alone', () => {
    const md = htmlToMarkdown(JUDGMENT_CONVEX_EN);
    const headings = parseDocumentStructure('62012CJ0131', md, 'markdown', 'EN');
    expect(entries(headings)).toEqual(outline([], true));
    expect(md.slice(headings[0]!.offset)).toMatch(/^On those grounds, the Court \(Grand Chamber\)/);
  });

  it('gives the Formex body the html outline, at its <GR.SEQ LEVEL="2"> and <JURISDICTION>', () => {
    const headings = parseDocumentStructure('62012CJ0131', JUDGMENT_FORMEX, 'xml', 'EN');
    expect(entries(headings)).toEqual(outline(GOOGLE_SPAIN_EN, true));
    for (const h of headings.slice(0, -1)) {
      expect(JUDGMENT_FORMEX.slice(h.offset)).toMatch(/^<GR\.SEQ LEVEL="2">/);
    }
    expect(JUDGMENT_FORMEX.slice(headings.at(-1)!.offset)).toMatch(/^<JURISDICTION>/);
    // The document's own LEVEL="1" "Judgment" is not a section.
    expect(JUDGMENT_FORMEX).toContain('<GR.SEQ LEVEL="1"><TITLE><TI><P><HT TYPE="BOLD">Judgment');
  });

  it('reads an act with the act parser, whatever its body says', () => {
    const act = actHtml(AI_ACT_HEADINGS.EN);
    expect(parseDocumentStructure('32024R1689', act, 'html', 'EN')).toEqual(
      parseActStructure(act, 'html', 'EN'),
    );
    expect(parseDocumentStructure('32024R1689', JUDGMENT_CONVEX_EN, 'html', 'EN')).toEqual([]);
  });

  it(
    'stays linear on unclosed heading openers',
    async () => {
      // Best of five in CPU time: the linear scan takes under 1 ms on these 116k
      // characters; one that re-reads the rest of the text per opener takes over 20.
      const text = '<p class="title-grseq-2"><h2>'.repeat(4000);
      expect(
        await bestCpuMs(() => parseDocumentStructure('62012CJ0131', text, 'html', 'EN')),
      ).toBeLessThan(20);
    },
    CPU_TIMED_TEST_TIMEOUT_MS,
  );
});

describe('case-law selection (#117)', () => {
  const html = JUDGMENT_CONVEX_EN;
  const headings = parseDocumentStructure('62012CJ0131', html, 'html', 'EN');

  it('returns the ruling alone, from its formula to the end, without the costs paragraph', () => {
    const result = extractSections(html, headings, { operative_part: true }, 'EN');
    expect(result).toMatchObject({
      requested: ['Operative part'],
      matched: ['Operative part'],
      missed: [],
    });
    expect(result.text).toContain('On those grounds, the Court (Grand Chamber) hereby rules:');
    expect(result.text).toContain('of Directive 95/46/EC of the European Parliament');
    expect(result.text).not.toContain('Since these proceedings');
    expect(result.sections[0]!.offset + result.sections[0]!.chars).toBe(html.length);
  });

  it('ends a headed section at the next heading', () => {
    const result = extractSections(html, headings, { headings: '2' }, 'EN');
    expect(result).toMatchObject({
      requested: ['Heading 2'],
      matched: [GOOGLE_SPAIN_EN[1]],
      missed: [],
    });
    expect(result.text).toContain('The dispute in the main proceedings');
    expect(result.text).not.toContain('Consideration of the questions referred');
  });

  it('takes a heading position written as selection.requested reports it', () => {
    const result = extractSections(html, headings, { headings: 'Heading 2, heading 4' }, 'EN');
    expect(result).toMatchObject({
      requested: ['Heading 2', 'Heading 4'],
      matched: [GOOGLE_SPAIN_EN[1], 'Costs'],
      missed: [],
    });
  });

  it('ends the last headed section at the operative part', () => {
    const result = extractSections(html, headings, { headings: '4' }, 'EN');
    expect(result.text).toContain('Since these proceedings');
    expect(result.text).not.toContain('On those grounds');
  });

  it('selects the same sections from the Markdown body', () => {
    const md = htmlToMarkdown(html);
    const inMd = parseDocumentStructure('62012CJ0131', md, 'markdown', 'EN', html);
    const result = extractSections(md, inMd, { headings: '2,4', operative_part: true }, 'EN');
    expect(result.matched).toEqual([GOOGLE_SPAIN_EN[1], 'Costs', 'Operative part']);
    expect(result.text).not.toContain('Consideration of the questions referred');
    expect(result.text).toMatch(/Costs\n\n100 Since these proceedings[\s\S]*\n\nOn those grounds/);
  });

  it('reports a heading past the last and an absent operative part as misses', () => {
    const result = extractSections(html, headings, { headings: '9' }, 'EN');
    expect(result).toMatchObject({ matched: [], missed: ['Heading 9'], text: '' });
    const opinion = parseDocumentStructure('62023CC0135', AG_OPINION_COJ, 'html', 'EN');
    expect(extractSections(AG_OPINION_COJ, opinion, { operative_part: true }, 'EN')).toMatchObject({
      matched: [],
      missed: ['Operative part'],
      text: '',
    });
  });

  it('leaves the act selectors to act headings', () => {
    const result = extractSections(html, headings, { articles: '1', operative_part: false }, 'EN');
    expect(result).toMatchObject({ requested: ['Article 1'], matched: [], missed: ['Article 1'] });
  });
});

describe('case-law paragraph selection (#280)', () => {
  const COJ_JUDGMENT_QUOTED = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
   <p class="coj-sum-title-1"><span class="coj-bold">Judgment</span></p>
   <table width="100%" border="0" cellspacing="0" cellpadding="0">
      <col width="5%"/><col width="95%"/>
      <tr>
         <td valign="top"><p class="coj-count" id="point1">1</p></td>
         <td valign="top"><p class="coj-normal">This request concerns Article 82 GDPR.</p></td>
      </tr>
   </table>
   <p class="coj-sum-title-1"><span class="coj-bold">Legal context</span></p>
   <table width="100%" border="0" cellspacing="0" cellpadding="0">
      <col width="5%"/><col width="95%"/>
      <tr>
         <td valign="top"><p class="coj-count" id="point2">2</p></td>
         <td valign="top">
            <p class="coj-normal">Article 5 of the GDPR provides:</p>
            <p class="coj-normal">‘2. The controller shall be responsible for compliance.’</p>
         </td>
      </tr>
   </table>
   <table width="100%" border="0" cellspacing="0" cellpadding="0">
      <col width="5%"/><col width="95%"/>
      <tr>
         <td valign="top"><p class="coj-count" id="point14">14</p></td>
         <td valign="top"><p class="coj-normal">Paragraph fourteen text.</p></td>
      </tr>
   </table>
   <table width="100%" border="0" cellspacing="0" cellpadding="0">
      <col width="5%"/><col width="95%"/>
      <tr>
         <td valign="top"><p class="coj-count" id="point15">15</p></td>
         <td valign="top"><p class="coj-normal">Paragraph fifteen text.</p></td>
      </tr>
   </table>
   <table width="100%" border="0" cellspacing="0" cellpadding="0">
      <col width="5%"/><col width="95%"/>
      <tr>
         <td valign="top"><p class="coj-count" id="point16">16</p></td>
         <td valign="top"><p class="coj-normal">Paragraph sixteen text.</p></td>
      </tr>
   </table>
   <table width="100%" border="0" cellspacing="0" cellpadding="0">
      <col width="5%"/><col width="95%"/>
      <tr>
         <td valign="top"><p class="coj-count" id="point85">85</p></td>
         <td valign="top"><p class="coj-normal">Fear of potential misuse can constitute non-material damage.</p></td>
      </tr>
   </table>
   <table width="100%" border="0" cellspacing="0" cellpadding="0">
      <col width="5%"/><col width="95%"/>
      <tr>
         <td valign="top">\u00a0</td>
         <td valign="top"><p class="coj-normal">On those grounds, the Court hereby rules:</p></td>
      </tr>
   </table>
   <hr class="coj-note"/>
   <p class="coj-note">(<span class="coj-note"><a id="t1">*1</a></span>) Language of the case: Bulgarian.</p>
</body>
</html>`;

  const HEADINGLESS_OPINION = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
   <p class="coj-subtitle"><span class="coj-bold">I. Legal context</span></p>
   <table width="100%" border="0" cellspacing="0" cellpadding="0">
      <col width="5%"/><col width="95%"/>
      <tr>
         <td valign="top"><p class="coj-count" id="point1">1.</p></td>
         <td valign="top"><p class="coj-normal">Article 4 defines personal data breach.</p></td>
      </tr>
   </table>
   <p class="coj-subtitle"><span class="coj-bold">IV. Conclusion</span></p>
   <table width="100%" border="0" cellspacing="0" cellpadding="0">
      <col width="5%"/><col width="95%"/>
      <tr>
         <td valign="top"><p class="coj-count" id="point84">84.</p></td>
         <td valign="top">
            <p class="coj-normal">In the light of the above considerations, I propose that the Court answer:</p>
            <p class="coj-normal">Articles 5, 24, 32 and 82 must be interpreted as follows.</p>
         </td>
      </tr>
   </table>
   <hr class="coj-note"/>
   <p class="coj-note">(<span class="coj-note"><a id="t-1" href="#c-1">1</a></span>) Original language: Italian.</p>
   <p class="coj-note">(<span class="coj-note"><a id="t-2" href="#c-2">2</a></span>) Trailing footnote body that must not be absorbed.</p>
</body>
</html>`;

  const FORMEX_NP_ECR = `<?xml version="1.0" encoding="UTF-8"?><JUDGMENT><CONTENTS.JUDGMENT><GR.SEQ LEVEL="1"><TITLE><TI><P><HT TYPE="BOLD">Judgment</HT></P></TI></TITLE><NP.ECR IDENTIFIER="NP0001"><NO.P>1</NO.P><TXT>First modern Formex paragraph.</TXT></NP.ECR><GR.SEQ LEVEL="2"><TITLE><TI><P><HT TYPE="BOLD">Legal context</HT></P></TI></TITLE><NP.ECR IDENTIFIER="NP0002"><NO.P>2</NO.P><TXT>Quoted provision:</TXT><P><QUOT.S LEVEL="1"><NP><NO.P>1</NO.P><TXT>Quoted inside QUOT.S.</TXT></NP></QUOT.S></P></NP.ECR><NP.ECR IDENTIFIER="NP0003"><NO.P>3</NO.P><TXT>Third modern Formex paragraph.</TXT></NP.ECR></GR.SEQ></GR.SEQ><JURISDICTION><INTRO>On those grounds, the Court hereby rules:</INTRO><LIST TYPE="ARAB"><ITEM><NP><NO.P>1.</NO.P><TXT>Operative item 1.</TXT></NP></ITEM></LIST></JURISDICTION></CONTENTS.JUDGMENT></JUDGMENT>`;

  const FORMEX_LEGACY_UNNUMBERED = `<?xml version="1.0" encoding="UTF-8"?><JUDGMENT><CONTENTS.JUDGMENT><GR.SEQ LEVEL="1"><NP><NO.P>I —</NO.P><TXT>Procedure</TXT></NP><NP><NO.P>A—</NO.P><TXT>Jurisdiction</TXT></NP></GR.SEQ></CONTENTS.JUDGMENT></JUDGMENT>`;

  it('selects single paragraphs and ascending ranges in HTML and Markdown, keeping outline unchanged', () => {
    const md = htmlToMarkdown(COJ_JUDGMENT_QUOTED);
    for (const [format, body, src] of [
      ['html', COJ_JUDGMENT_QUOTED, undefined],
      ['markdown', md, COJ_JUDGMENT_QUOTED],
    ] as const) {
      const s = readDocumentStructure('62021CJ0340', body, format, 'EN', src);
      expect(s.headings.map((h) => h.label)).toEqual(['Legal context', 'Operative part']);
      expect(s.paragraphs?.map((p) => p.number)).toEqual(['1', '2', '14', '15', '16', '85']);

      const sel = extractSections(
        body,
        s.headings,
        { paragraphs: '14-16,85' },
        'EN',
        s.boundaries,
        s.rankedBoundaries,
        s.paragraphs,
      );
      expect(sel.requested).toEqual([
        'Paragraph 14',
        'Paragraph 15',
        'Paragraph 16',
        'Paragraph 85',
      ]);
      expect(sel.matched).toEqual(['Paragraph 14', 'Paragraph 15', 'Paragraph 16', 'Paragraph 85']);
      expect(sel.missed).toEqual([]);
      expect(sel.text).toContain('Paragraph fourteen text.');
      expect(sel.text).toContain('Paragraph fifteen text.');
      expect(sel.text).toContain('Paragraph sixteen text.');
      expect(sel.text).toContain('Fear of potential misuse');
      expect(sel.text).not.toContain('On those grounds');
      expect(sel.text).not.toContain('Paragraph 2');
    }

    // Paragraph 2 keeps its quoted legislation line and does not collide with "2." in Markdown.
    const mdStruct = readDocumentStructure(
      '62021CJ0340',
      md,
      'markdown',
      'EN',
      COJ_JUDGMENT_QUOTED,
    );
    const p2 = extractSections(
      md,
      mdStruct.headings,
      { paragraphs: '2' },
      'EN',
      mdStruct.boundaries,
      mdStruct.rankedBoundaries,
      mdStruct.paragraphs,
    );
    expect(p2.text).toContain('Article 5 of the GDPR provides:');
    expect(p2.text).toContain('The controller shall be responsible');
    expect(p2.text).not.toContain('Paragraph fourteen text.');
  });

  it('stops an AG opinion final paragraph at the footnote separator without changing outline', () => {
    const md = htmlToMarkdown(HEADINGLESS_OPINION);
    for (const [format, body, src] of [
      ['html', HEADINGLESS_OPINION, undefined],
      ['markdown', md, HEADINGLESS_OPINION],
    ] as const) {
      const s = readDocumentStructure('62021CC0340', body, format, 'EN', src);
      expect(s.headings).toEqual([]);
      expect(s.paragraphs?.map((p) => p.number)).toEqual(['1', '84']);

      const sel = extractSections(
        body,
        s.headings,
        { paragraphs: '84' },
        'EN',
        s.boundaries,
        s.rankedBoundaries,
        s.paragraphs,
      );
      expect(sel.matched).toEqual(['Paragraph 84']);
      expect(sel.text).toContain('I propose that the Court answer');
      expect(sel.text).toContain('Articles 5, 24, 32 and 82');
      expect(sel.text).not.toContain('Original language: Italian');
      expect(sel.text).not.toContain('Trailing footnote body');
    }
  });

  it('anchors Word-export <A NAME="pointN"> paragraphs at the enclosing <P> and preserves intermediate blocks', () => {
    const htmlStruct = readDocumentStructure('62023CO0141', ORDER_WORD, 'html', 'EN');
    expect(htmlStruct.paragraphs?.length).toBeGreaterThan(0);
    const first = htmlStruct.paragraphs?.[0];
    expect(first?.number).toBe('1');
    expect(ORDER_WORD.slice(first!.offset)).toMatch(/^<P class="C01PointnumeroteAltN">/);

    const md = htmlToMarkdown(ORDER_WORD);
    const mdStruct = readDocumentStructure('62023CO0141', md, 'markdown', 'EN', ORDER_WORD);
    expect(mdStruct.paragraphs?.map((p) => p.number)).toEqual(
      htmlStruct.paragraphs?.map((p) => p.number),
    );
  });

  it('detects Formex XML paragraphs across <NP.ECR> and older top-level <NP><NO.P>, returning 0 on pre-numbered rulings', () => {
    const modern = readDocumentStructure('62019CJ0311', FORMEX_NP_ECR, 'xml', 'EN');
    expect(modern.paragraphs?.map((p) => p.number)).toEqual(['1', '2', '3']);
    const modernSel = extractSections(
      FORMEX_NP_ECR,
      modern.headings,
      { paragraphs: '2-3' },
      'EN',
      modern.boundaries,
      modern.rankedBoundaries,
      modern.paragraphs,
    );
    expect(modernSel.matched).toEqual(['Paragraph 2', 'Paragraph 3']);
    expect(modernSel.text).toContain('Quoted inside QUOT.S.');
    expect(modernSel.text).toContain('Third modern Formex paragraph.');
    expect(modernSel.text).not.toContain('Operative item 1.');

    const older = readDocumentStructure('62012CJ0131', JUDGMENT_FORMEX, 'xml', 'EN');
    expect(older.paragraphs?.map((p) => p.number)).toEqual(['1', '3', '14', '36', '100']);
    const olderSel = extractSections(
      JUDGMENT_FORMEX,
      older.headings,
      { paragraphs: '14,100' },
      'EN',
      older.boundaries,
      older.rankedBoundaries,
      older.paragraphs,
    );
    expect(olderSel.matched).toEqual(['Paragraph 14', 'Paragraph 100']);
    expect(olderSel.text).toContain('Costeja González');
    expect(olderSel.text).toContain('Since these proceedings');
    expect(olderSel.text).not.toContain('On those grounds');

    const legacy = readDocumentStructure('61962CJ0026', FORMEX_LEGACY_UNNUMBERED, 'xml', 'EN');
    expect(legacy.paragraphs ?? []).toEqual([]);
  });

  it('handles en-dash ranges, prefixes, deduplication, inverted ranges, and oversized ranges without unbounded expansion', () => {
    const s = readDocumentStructure('62021CJ0340', COJ_JUDGMENT_QUOTED, 'html', 'EN');
    const dedup = extractSections(
      COJ_JUDGMENT_QUOTED,
      s.headings,
      { paragraphs: 'Paragraph 14–16, 15-16, Paragraph 85, 85' },
      'EN',
      s.boundaries,
      s.rankedBoundaries,
      s.paragraphs,
    );
    expect(dedup.requested).toEqual([
      'Paragraph 14',
      'Paragraph 15',
      'Paragraph 16',
      'Paragraph 85',
    ]);
    expect(dedup.matched).toEqual(['Paragraph 14', 'Paragraph 15', 'Paragraph 16', 'Paragraph 85']);

    const bad = extractSections(
      COJ_JUDGMENT_QUOTED,
      s.headings,
      { paragraphs: '16-14, 1-999999, 999' },
      'EN',
      s.boundaries,
      s.rankedBoundaries,
      s.paragraphs,
    );
    expect(bad.matched).toEqual([]);
    expect(bad.missed).toEqual(['Paragraph 16-14', 'Paragraph 1-999999', 'Paragraph 999']);
  });

  it('parses Paragraph strings in readSelectorString and rejects bare and mixed forms', () => {
    expect(readSelectorString('Paragraph 85')).toEqual({ paragraphs: '85' });
    expect(readSelectorString('Paragraph 14-16, 85')).toEqual({ paragraphs: '14-16,85' });
    expect(readSelectorString('Paragraph 14–16')).toEqual({ paragraphs: '14-16' });
    expect(readSelectorString('Paragraph 14 - 16, 85')).toEqual({ paragraphs: '14-16,85' });
    expect(readSelectorString('Paragraph')).toBeUndefined();
    expect(readSelectorString('Paragraphs 85')).toEqual({ paragraphs: '85' });
    expect(readSelectorString('Paragraphs 14 to 16 and 85')).toEqual({ paragraphs: '14-16,85' });
    expect(readSelectorString('Paragraph 1, Article 1')).toBeUndefined();
  });

  it('keeps nested recital tables inside a paragraph and stops trimmed AG opinion at <p class="coj-note">', () => {
    // JUDGMENT_CONVEX_EN paragraph 3 contains 6 nested recital layout tables.
    const md = htmlToMarkdown(JUDGMENT_CONVEX_EN);
    for (const [format, body, src] of [
      ['html', JUDGMENT_CONVEX_EN, undefined],
      ['markdown', md, JUDGMENT_CONVEX_EN],
    ] as const) {
      const s = readDocumentStructure('62012CJ0131', body, format, 'EN', src);
      const p3 = extractSections(
        body,
        s.headings,
        { paragraphs: '3' },
        'EN',
        s.boundaries,
        s.rankedBoundaries,
        s.paragraphs,
      );
      expect(p3.text).toContain('Directive 95/46');
      expect(p3.text).toContain('(25)');
      expect(p3.text).not.toContain('The dispute in the main proceedings');
      // Operative part still runs to the end of the body despite the rank-5 footnote boundary.
      const op = extractSections(
        body,
        s.headings,
        { operative_part: true },
        'EN',
        s.boundaries,
        s.rankedBoundaries,
        s.paragraphs,
      );
      expect(op.sections[0]!.offset + op.sections[0]!.chars).toBe(body.length);
    }

    // AG_OPINION_COJ has <p class="coj-note"> without <hr>; paragraph 64 still stops before footnote 57.
    const agMd = htmlToMarkdown(AG_OPINION_COJ);
    for (const [format, body, src] of [
      ['html', AG_OPINION_COJ, undefined],
      ['markdown', agMd, AG_OPINION_COJ],
    ] as const) {
      const s = readDocumentStructure('62023CC0135', body, format, 'EN', src);
      const p64 = extractSections(
        body,
        s.headings,
        { paragraphs: '64' },
        'EN',
        s.boundaries,
        s.rankedBoundaries,
        s.paragraphs,
      );
      expect(p64.matched).toEqual(['Paragraph 64']);
      expect(p64.text).toContain('I propose that the Court answer');
      expect(p64.text).not.toContain('Judgment in');
      expect(p64.text).not.toContain('paragraph 41');
    }
  });

  it('deduplicates a paragraph nested inside a selected heading via outermostSections and aligns linked openings in Markdown', () => {
    const htmlWithLink = `<html><body>
      <p class="coj-sum-title-1"><span class="coj-bold">Judgment</span></p>
      <table><tr><td><p class="coj-count" id="point1">1</p></td><td><p class="coj-normal"><a href="http://example.com/c1">Case C-1/20</a> settled this point.</p></td></tr></table>
      <p class="coj-sum-title-1"><span class="coj-bold">Legal context</span></p>
      <table><tr><td><p class="coj-count" id="point2">2</p></td><td><p class="coj-normal">Second paragraph inside Legal context.</p></td></tr></table>
      <p class="coj-sum-title-1"><span class="coj-bold">Costs</span></p>
      <table><tr><td><p class="coj-count" id="point3">3</p></td><td><p class="coj-normal">Third paragraph.</p></td></tr></table>
    </body></html>`;
    const md = htmlToMarkdown(htmlWithLink);
    const s = readDocumentStructure('62021CJ0340', md, 'markdown', 'EN', htmlWithLink);
    expect(s.paragraphs?.map((p) => p.number)).toEqual(['1', '2', '3']);
    const p1 = extractSections(
      md,
      s.headings,
      { paragraphs: '1' },
      'EN',
      s.boundaries,
      s.rankedBoundaries,
      s.paragraphs,
    );
    expect(p1.text).toContain('Case C-1/20');

    // Heading 1 ("Legal context") contains Paragraph 2; selecting both returns Heading 1's text once while addressing both.
    const both = extractSections(
      md,
      s.headings,
      { headings: '1', paragraphs: '2' },
      'EN',
      s.boundaries,
      s.rankedBoundaries,
      s.paragraphs,
    );
    expect(both.sections.map((sec) => sec.label)).toEqual(['Legal context', 'Paragraph 2']);
    expect(both.text.split('Second paragraph inside Legal context.').length - 1).toBe(1);
  });

  it('strips nested inline tags completely when matching paragraph openings in Markdown', () => {
    const htmlWithNestedTag = `<html><body>
      <table><tr><td><p class="coj-count" id="point1">1</p></td><td><p class="coj-normal"><scr<script>ipt>Alpha clause settled this point.</p></td></tr></table>
    </body></html>`;
    const md = '1 Alpha clause settled this point.\n';
    const s = readDocumentStructure('62021CJ0340', md, 'markdown', 'EN', htmlWithNestedTag);
    expect(s.paragraphs?.map((p) => p.number)).toEqual(['1']);
  });

  it(
    'stays linear across adversarial HTML, Markdown, Formex XML, and range inputs (#280)',
    async () => {
      const checkLinear = async (label: string, runFor: (n: number) => () => unknown) => {
        const base = Math.max(0.01, await bestCpuMs(runFor(5_000), 5));
        const end = await bestCpuMs(runFor(320_000), 3);
        const info = `${label}: ${end.toFixed(3)} ms at 320k vs ${base.toFixed(3)} ms at 5k`;
        expect(end, info).toBeLessThan(1_000);
        expect(end / base, info).toBeLessThan(256);
      };

      await checkLinear('HTML unclosed tags and repeated point attrs', (n) => {
        const html = `<p id="point1" ${'x="y" '.repeat(n / 12)}>${'<p id="point'.repeat(n / 24)}`;
        return () => readDocumentStructure('62021CJ0340', html, 'html', 'EN');
      });
      await checkLinear('HTML repeated blank lines with CRLF', (n) => {
        const html = `<table><tr><td><p id="point1">1</p></td><td><p>Start</p></td></tr></table>${'  \r\n'.repeat(n / 4)}`;
        return () => readDocumentStructure('62021CJ0340', html, 'html', 'EN');
      });
      await checkLinear('Markdown unclosed link brackets before ]()', (n) => {
        const md = `1 Start\n${'['.repeat(n - 16)}]()\n`;
        const src = '<table><tr><td><p id="point1">1</p></td><td><p>Start</p></td></tr></table>';
        return () => readDocumentStructure('62021CJ0340', md, 'markdown', 'EN', src);
      });
      await checkLinear('Formex XML unclosed NP/NO.P tags', (n) => {
        const xml = `<JUDGMENT>${'<NP><NO.P>1'.repeat(n / 11)}</JUDGMENT>`;
        return () => readDocumentStructure('62012CJ0131', xml, 'xml', 'EN');
      });
      await checkLinear('oversized and repeated paragraph ranges', (n) => {
        const raw = '1-999999,16-14,1-2,'.repeat(Math.max(1, Math.floor(n / 19)));
        return () => extractSections('1 Start', [], { paragraphs: raw }, 'EN');
      });
    },
    CPU_TIMED_TEST_TIMEOUT_MS,
  );
});

describe('numbered Word-export and coj-normal headings, and Formex level-1 outlines (#285)', () => {
  it('characterization: ignores coj-normal party names and inside-table bold Roman spans', () => {
    const html = `<html><body>
      <p class="coj-normal"><span class="coj-bold">VB</span></p>
      <p class="coj-normal"><span class="coj-bold">X.</span></p>
      <p class="coj-normal"><span class="coj-bold">Natsionalna agentsia za prihodite,</span></p>
      <table><tr><td><p class="coj-normal"><span class="coj-bold">I.</span>\u00a0<span class="coj-bold">Quoted inside a table</span></p></td></tr></table>
      <p class="coj-subtitle"><span class="coj-bold">I.</span>\u00a0<span class="coj-bold">Caption not heading</span></p>
      <p class="coj-normal"><span class="coj-bold">i.</span>\u00a0<span class="coj-bold">Lowercase roman</span></p>
      <p class="coj-normal"><span class="coj-bold">A.</span>\u00a0<span class="coj-bold">Lettered non-roman</span></p>
      <p class="coj-normal"><span class="coj-bold"><span class="coj-italic">C.</span></span>\u00a0<span class="coj-bold"><span class="coj-italic">Italic subheading C</span></span></p>
    </body></html>`;
    expect(parseDocumentStructure('62021CJ0340', html, 'html', 'EN')).toEqual([]);
    const md = htmlToMarkdown(html);
    expect(parseDocumentStructure('62021CJ0340', md, 'markdown', 'EN', html)).toEqual([]);
  });

  it('outlines C21Titrenumerote1 headings in HTML and Markdown, excludes C22–C25, and stops paragraph 32 before II. (#285)', () => {
    const expectedLabels = [
      'I. Background to the dispute and events subsequent to the lodging of the action',
      'II. Forms of order sought',
      'III. Law',
      'IV. Costs',
    ];
    const md = htmlToMarkdown(GC_JUDGMENT_WORD_NUMBERED);
    for (const [format, body, src] of [
      ['html', GC_JUDGMENT_WORD_NUMBERED, undefined],
      ['markdown', md, GC_JUDGMENT_WORD_NUMBERED],
    ] as const) {
      const s = readDocumentStructure('62023TJ0297', body, format, 'EN', src);
      expect(entries(s.headings)).toEqual(outline(expectedLabels, true));

      const heading2 = extractSections(body, s.headings, { headings: '2' }, 'EN', s.boundaries);
      expect(heading2.matched).toEqual(['II. Forms of order sought']);
      expect(heading2.text).toContain('Forms of order sought');
      expect(heading2.text).toContain('annul the contested acts');
      expect(heading2.text).not.toContain('III.');

      const p32 = extractSections(
        body,
        s.headings,
        { paragraphs: '32' },
        'EN',
        s.boundaries,
        s.rankedBoundaries,
        s.paragraphs,
      );
      expect(p32.matched).toEqual(['Paragraph 32']);
      expect(p32.text).toContain('Council replied');
      expect(p32.text).not.toContain('Forms of order sought');
    }
  });

  it('outlines outside-table bold Roman coj-normal headings in HTML and Markdown, excludes captions/subheadings, and bounds paragraphs (#285)', () => {
    const expectedLabels = [
      'I. Legal framework',
      'II. Facts, main proceedings and questions referred for a preliminary ruling',
      'III. Legal analysis',
      'IV. Conclusion',
    ];
    const md = htmlToMarkdown(AG_OPINION_COJ_NUMBERED);
    for (const [format, body, src] of [
      ['html', AG_OPINION_COJ_NUMBERED, undefined],
      ['markdown', md, AG_OPINION_COJ_NUMBERED],
    ] as const) {
      const s = readDocumentStructure('62021CC0340', body, format, 'EN', src);
      expect(entries(s.headings)).toEqual(outline(expectedLabels, false));

      const heading2 = extractSections(body, s.headings, { headings: '2' }, 'EN', s.boundaries);
      expect(heading2.matched).toEqual([expectedLabels[1]]);
      expect(heading2.text).toContain('unauthorised access');
      expect(heading2.text).not.toContain('Legal analysis');

      const p5 = extractSections(
        body,
        s.headings,
        { paragraphs: '5' },
        'EN',
        s.boundaries,
        s.rankedBoundaries,
        s.paragraphs,
      );
      expect(p5.matched).toEqual(['Paragraph 5']);
      expect(p5.text).toContain('right to compensation');
      expect(p5.text).not.toContain('Facts, main proceedings');

      const p84 = extractSections(
        body,
        s.headings,
        { paragraphs: '84' },
        'EN',
        s.boundaries,
        s.rankedBoundaries,
        s.paragraphs,
      );
      expect(p84.matched).toEqual(['Paragraph 84']);
      expect(p84.text).toContain('I propose that the Court answer');
      expect(p84.text).not.toContain('Original language: Italian');
    }

    // Entity-encoded NBSP (&nbsp; and &#160;) between bold spans is also recognized.
    const entityHtml = `<html><body>
      <p class="coj-normal"><span class="coj-bold">I.</span>&nbsp;<span class="coj-bold">First</span></p>
      <p class="coj-normal"><span class="coj-bold">II.</span>&#160;<span class="coj-bold">Second</span></p>
    </body></html>`;
    expect(entries(parseDocumentStructure('62021CC0340', entityHtml, 'html', 'EN'))).toEqual(
      outline(['I. First', 'II. Second'], false),
    );
  });

  it('outlines Formex 05.58/06.02 level-1 sections for judgments and AG opinions while preserving Formex 05.55', () => {
    const judgment = readDocumentStructure('62021CJ0340', JUDGMENT_FORMEX_LEVEL1, 'xml', 'EN');
    expect(entries(judgment.headings)).toEqual(
      outline(
        [
          'Legal context',
          'The dispute in the main proceedings and the questions referred for a preliminary ruling',
          'Consideration of the questions referred',
          'Costs',
        ],
        true,
      ),
    );
    expect(judgment.paragraphs?.map((p) => p.number)).toEqual(['1', '2', '14', '22', '87']);
    const jHeading3 = extractSections(
      JUDGMENT_FORMEX_LEVEL1,
      judgment.headings,
      { headings: '3' },
      'EN',
      judgment.boundaries,
    );
    expect(jHeading3.text).toContain('The first question');
    expect(jHeading3.text).not.toContain('Costs');

    const opinion = readDocumentStructure('62021CC0340', AG_OPINION_FORMEX_LEVEL1, 'xml', 'EN');
    expect(entries(opinion.headings)).toEqual(
      outline(
        [
          'I. Legal framework',
          'II. Facts, main proceedings and questions referred for a preliminary ruling',
          'III. Legal analysis',
          'IV. Conclusion',
        ],
        false,
      ),
    );
    expect(opinion.paragraphs?.map((p) => p.number)).toEqual(['1', '6', '14', '84']);

    // Formex 05.55 (62012CJ0131): single enclosing LEVEL="1" keeps LEVEL="2" unchanged.
    expect(entries(parseDocumentStructure('62012CJ0131', JUDGMENT_FORMEX, 'xml', 'EN'))).toEqual(
      outline(GOOGLE_SPAIN_EN, true),
    );
  });

  describe('linear-time bounds on coj-normal Roman and Formex level-1/2 scanners (#285)', () => {
    const fill = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);

    async function assertLinearSpan(label: string, runFor: (n: number) => () => unknown) {
      let bestFullRatio = Number.POSITIVE_INFINITY;
      let worstLargeMs = 0;
      const baseRun = runFor(5_000);
      const largeRun = runFor(320_000);
      for (let pair = 0; pair < 3; pair++) {
        const base = Math.max(0.01, await bestCpuMs(baseRun, 3));
        const large = await bestCpuMs(largeRun, 3);
        bestFullRatio = Math.min(bestFullRatio, large / base);
        worstLargeMs = Math.max(worstLargeMs, large);
      }
      const info = `${label}: ratio=${bestFullRatio.toFixed(1)}x, max320k=${worstLargeMs.toFixed(2)}ms`;
      expect(bestFullRatio, info).toBeLessThan(256);
      expect(worstLargeMs, info).toBeLessThan(1_000);
    }

    it.each<[string, (n: number) => () => unknown]>([
      [
        'repeated unclosed coj-normal + coj-bold openers',
        (n) => {
          const html = fill('<p class="coj-normal"><span class="coj-bold"', n);
          return () => readDocumentStructure('62021CC0340', html, 'html', 'EN');
        },
      ],
      [
        'nested coj-bold span openers inside coj-normal',
        (n) => {
          const html = `<p class="coj-normal">${fill('<span class="coj-bold">', n)}</p>`;
          return () => readDocumentStructure('62021CC0340', html, 'html', 'EN');
        },
      ],
      [
        'overlapping class="coj-bold" attributes inside one span',
        (n) => {
          const html = `<p class="coj-normal"><span ${fill('class="coj-bold" ', n)}>X</span></p>`;
          return () => readDocumentStructure('62021CC0340', html, 'html', 'EN');
        },
      ],
      [
        'unclosed opener + long run of Roman numerals and NBSP',
        (n) => {
          const html = `<p class="coj-normal"><span class="coj-bold">${'I'.repeat(n / 2)}.</span>${'&nbsp; '.repeat(n / 14)}<span class="coj-bold"`;
          return () => readDocumentStructure('62021CC0340', html, 'html', 'EN');
        },
      ],
      [
        'one long line ending in newline + y (html)',
        (n) => {
          const html = `<p class="coj-normal"><span class="coj-bold">I.</span>\u00a0<span class="coj-bold">${'a'.repeat(n)}\ny</span></p>`;
          return () => readDocumentStructure('62021CC0340', html, 'html', 'EN');
        },
      ],
      [
        'repeated CRLF blank lines between coj-normal spans (html)',
        (n) => {
          const html = `<p class="coj-normal"><span class="coj-bold">I.</span>${fill('  \r\n', n)}<span class="coj-bold">End</span></p>`;
          return () => readDocumentStructure('62021CC0340', html, 'html', 'EN');
        },
      ],
      [
        'Formex unclosed GR.SEQ with repeated LEVEL="1" attrs',
        (n) => {
          const xml = `<JUDGMENT><GR.SEQ ${fill('LEVEL="1" ', n)}</JUDGMENT>`;
          return () => readDocumentStructure('62021CJ0340', xml, 'xml', 'EN');
        },
      ],
      [
        'Formex repeated GR.SEQ LEVEL="1" with unclosed TI',
        (n) => {
          const xml = `<JUDGMENT>${fill('<GR.SEQ LEVEL="1"><TITLE><TI>', n)}</JUDGMENT>`;
          return () => readDocumentStructure('62021CJ0340', xml, 'xml', 'EN');
        },
      ],
    ])(
      'stays linear on %s',
      async (label, runFor) => {
        await assertLinearSpan(label, runFor);
      },
      CPU_TIMED_TEST_TIMEOUT_MS,
    );
  });
});

describe('General Court coj-normal subheading filtering (#293)', () => {
  it('characterization: keeps sequential coj-normal Roman headings I.–V. and rejects plain bold A./B./E.–H. and italic C./D.', () => {
    const html = `<html><body>
      <p class="coj-sum-title-1"><span class="coj-bold">Judgment</span></p>
      <table><tr><td><p class="coj-count" id="point1">1</p></td><td><p class="coj-normal">Intro.</p></td></tr></table>
      <p class="coj-normal"><span class="coj-bold">I.</span>\u00a0<span class="coj-bold">Background</span></p>
      <p class="coj-normal"><span class="coj-bold">A.</span>\u00a0<span class="coj-bold">Context</span></p>
      <p class="coj-normal"><span class="coj-bold">B.</span>\u00a0<span class="coj-bold">Procedure</span></p>
      <p class="coj-normal"><span class="coj-bold"><span class="coj-italic">C.</span></span>\u00a0<span class="coj-bold"><span class="coj-italic">Italic C</span></span></p>
      <p class="coj-normal"><span class="coj-bold">E.</span>\u00a0<span class="coj-bold">Sub E</span></p>
      <p class="coj-normal"><span class="coj-bold">F.</span>\u00a0<span class="coj-bold">Sub F</span></p>
      <p class="coj-normal"><span class="coj-bold">G.</span>\u00a0<span class="coj-bold">Sub G</span></p>
      <p class="coj-normal"><span class="coj-bold">H.</span>\u00a0<span class="coj-bold">Sub H</span></p>
      <p class="coj-normal"><span class="coj-bold">II.</span>\u00a0<span class="coj-bold">Law</span></p>
      <p class="coj-normal"><span class="coj-bold">V.</span>\u00a0<span class="coj-bold">Costs</span></p>
      <table><tr><td>&#160;</td><td><p class="coj-normal">On those grounds,</p></td></tr></table>
    </body></html>`;
    const md = htmlToMarkdown(html);
    for (const [format, body, src] of [
      ['html', html, undefined],
      ['markdown', md, html],
    ] as const) {
      expect(entries(parseDocumentStructure('62017TJ0612', body, format, 'EN', src))).toEqual(
        outline(['I. Background', 'II. Law', 'V. Costs'], true),
      );
    }
  });

  it('excludes bold C. and D. level-2 subheadings in 62017TJ0612 HTML and Markdown and keeps full Section I', () => {
    const expected = [
      'I. Background to the dispute',
      'II. Procedure',
      'III. Forms of order sought',
      'IV. Law',
      'V. Costs',
    ];
    const md = htmlToMarkdown(GC_JUDGMENT_COJ_62017TJ0612);
    for (const [format, body, src] of [
      ['html', GC_JUDGMENT_COJ_62017TJ0612, undefined],
      ['markdown', md, GC_JUDGMENT_COJ_62017TJ0612],
    ] as const) {
      const s = readDocumentStructure('62017TJ0612', body, format, 'EN', src);
      expect(entries(s.headings)).toEqual(outline(expected, true));

      const h1 = extractSections(body, s.headings, { headings: '1' }, 'EN', s.boundaries);
      expect(h1.matched).toEqual(['I. Background to the dispute']);
      expect(h1.text).toContain('The contested decision');
      expect(h1.text).toContain('infringement of Article 102 TFEU');
      expect(h1.text).not.toContain('Procedure');

      const h4 = extractSections(body, s.headings, { headings: '4' }, 'EN', s.boundaries);
      expect(h4.matched).toEqual(['IV. Law']);
      expect(h4.text).toContain('Claim submitted in the alternative');
      expect(h4.text).toContain('General conclusion');
      expect(h4.text).not.toContain('V. Costs');

      const miss = extractSections(body, s.headings, { headings: '6' }, 'EN', s.boundaries);
      expect(miss).toMatchObject({ matched: [], missed: ['Heading 6'], text: '' });
    }
  });

  it('excludes repeated C. and D. subheadings in 62018TJ0604 HTML and Markdown and keeps full Section I', () => {
    const expected = [
      'I. Background to the dispute',
      'II. Procedure and forms of order sought',
      'III. Law',
      'IV. Costs',
    ];
    const md = htmlToMarkdown(GC_JUDGMENT_COJ_62018TJ0604);
    for (const [format, body, src] of [
      ['html', GC_JUDGMENT_COJ_62018TJ0604, undefined],
      ['markdown', md, GC_JUDGMENT_COJ_62018TJ0604],
    ] as const) {
      const s = readDocumentStructure('62018TJ0604', body, format, 'EN', src);
      expect(entries(s.headings)).toEqual(outline(expected, true));

      const h1 = extractSections(body, s.headings, { headings: '1' }, 'EN', s.boundaries);
      expect(h1.matched).toEqual(['I. Background to the dispute']);
      expect(h1.text).toContain('Contested decision');
      expect(h1.text).toContain('adopted the contested decision on 18 July 2018');
      expect(h1.text).not.toContain('Procedure and forms of order sought');
    }
  });

  it('rejects bold C./D./L./M., non-canonical Roman numerals, and ninth subheading I. while keeping strictly increasing Extracts headings', () => {
    const subheadingHtml = `<html><body>
      <p class="coj-sum-title-1"><span class="coj-bold">Judgment</span></p>
      <table><tr><td><p class="coj-count" id="point1">1</p></td><td><p class="coj-normal">Intro.</p></td></tr></table>
      <p class="coj-normal"><span class="coj-bold">C.</span>\u00a0<span class="coj-bold">Pre-section C</span></p>
      <p class="coj-normal"><span class="coj-bold">I.</span>\u00a0<span class="coj-bold">First section</span></p>
      <p class="coj-normal"><span class="coj-bold">C.</span>\u00a0<span class="coj-bold">Sub C</span></p>
      <p class="coj-normal"><span class="coj-bold">D.</span>\u00a0<span class="coj-bold">Sub D</span></p>
      <p class="coj-normal"><span class="coj-bold">I.</span>\u00a0<span class="coj-bold">Ninth subheading under I</span></p>
      <p class="coj-normal"><span class="coj-bold">L.</span>\u00a0<span class="coj-bold">Sub L</span></p>
      <p class="coj-normal"><span class="coj-bold">M.</span>\u00a0<span class="coj-bold">Sub M</span></p>
      <p class="coj-normal"><span class="coj-bold">IIII.</span>\u00a0<span class="coj-bold">Malformed four I</span></p>
      <p class="coj-normal"><span class="coj-bold">VX.</span>\u00a0<span class="coj-bold">Malformed VX</span></p>
      <p class="coj-normal"><span class="coj-bold">VV.</span>\u00a0<span class="coj-bold">Malformed VV</span></p>
      <p class="coj-normal"><span class="coj-bold">XXXX.</span>\u00a0<span class="coj-bold">Malformed 40</span></p>
      <p class="coj-normal"><span class="coj-bold">II.</span>\u00a0<span class="coj-bold">Second section</span></p>
      <p class="coj-normal"><span class="coj-bold">II.</span>\u00a0<span class="coj-bold">Duplicate II rejected</span></p>
      <p class="coj-normal"><span class="coj-bold">I.</span>\u00a0<span class="coj-bold">Ninth subheading under II</span></p>
      <p class="coj-normal"><span class="coj-bold">XXXIX.</span>\u00a0<span class="coj-bold">Thirty-ninth section</span></p>
      <table><tr><td>&#160;</td><td><p class="coj-normal">On those grounds,</p></td></tr></table>
    </body></html>`;
    const subheadingMd = htmlToMarkdown(subheadingHtml);
    for (const [format, body, src] of [
      ['html', subheadingHtml, undefined],
      ['markdown', subheadingMd, subheadingHtml],
    ] as const) {
      expect(entries(parseDocumentStructure('62017TJ0612', body, format, 'EN', src))).toEqual(
        outline(['I. First section', 'II. Second section', 'XXXIX. Thirty-ninth section'], true),
      );
    }

    // (Extracts) judgments skipping intermediate Roman sections remain outlined.
    const extractsHtml = `<html><body>
      <p class="coj-sum-title-1"><span class="coj-bold">Judgment</span></p>
      <table><tr><td><p class="coj-count" id="point1">1</p></td><td><p class="coj-normal">Intro.</p></td></tr></table>
      <p class="coj-normal"><span class="coj-bold">I.</span>\u00a0<span class="coj-bold">Background</span></p>
      <p class="coj-normal"><span class="coj-bold">III.</span>\u00a0<span class="coj-bold">Law</span></p>
      <p class="coj-normal"><span class="coj-bold">IV.</span>\u00a0<span class="coj-bold">Costs</span></p>
      <table><tr><td>&#160;</td><td><p class="coj-normal">On those grounds,</p></td></tr></table>
    </body></html>`;
    const extractsMd = htmlToMarkdown(extractsHtml);
    for (const [format, body, src] of [
      ['html', extractsHtml, undefined],
      ['markdown', extractsMd, extractsHtml],
    ] as const) {
      expect(entries(parseDocumentStructure('62017TJ0612', body, format, 'EN', src))).toEqual(
        outline(['I. Background', 'III. Law', 'IV. Costs'], true),
      );
    }

    const extractsFromTwoHtml = `<html><body>
      <p class="coj-normal"><span class="coj-bold">II.</span>\u00a0<span class="coj-bold">Procedure</span></p>
      <p class="coj-normal"><span class="coj-bold">I.</span>\u00a0<span class="coj-bold">Ninth subheading</span></p>
      <table><tr><td><p class="coj-normal"><span class="coj-bold">IV.</span>\u00a0<span class="coj-bold">Quoted inside table</span></p></td></tr></table>
      <p class="coj-normal"><span class="coj-bold">IV.</span>\u00a0<span class="coj-bold">Costs</span></p>
    </body></html>`;
    expect(
      entries(parseDocumentStructure('62017TJ0612', extractsFromTwoHtml, 'html', 'EN')),
    ).toEqual(outline(['II. Procedure', 'IV. Costs'], false));

    // When a judgment uses coj-sum-title-1 for top-level sections, a 9th bold lettered
    // coj-normal subheading `I.` under a section must not promote to a top-level heading.
    const sumTitleWithISubheadingHtml = `<html><body>
      <p class="coj-sum-title-1"><span class="coj-bold">Judgment</span></p>
      <p class="coj-sum-title-1"><span class="coj-bold">Background to the dispute</span></p>
      <table><tr><td><p class="coj-count" id="point1">1</p></td><td><p class="coj-normal">Para 1.</p></td></tr></table>
      <p class="coj-sum-title-1"><span class="coj-bold">Law</span></p>
      <p class="coj-normal"><span class="coj-bold">A.</span>\u00a0<span class="coj-bold">Subheading A</span></p>
      <p class="coj-normal"><span class="coj-bold">H.</span>\u00a0<span class="coj-bold">Subheading H</span></p>
      <p class="coj-normal"><span class="coj-bold">I.</span>\u00a0<span class="coj-bold">Ninth lettered subheading</span></p>
      <p class="coj-sum-title-1"><span class="coj-bold">Costs</span></p>
      <table><tr><td>&#160;</td><td><p class="coj-normal">On those grounds,</p></td></tr></table>
    </body></html>`;
    const sumTitleWithISubheadingMd = htmlToMarkdown(sumTitleWithISubheadingHtml);
    for (const [format, body, src] of [
      ['html', sumTitleWithISubheadingHtml, undefined],
      ['markdown', sumTitleWithISubheadingMd, sumTitleWithISubheadingHtml],
    ] as const) {
      expect(entries(parseDocumentStructure('62017TJ0612', body, format, 'EN', src))).toEqual(
        outline(['Background to the dispute', 'Law', 'Costs'], true),
      );
    }

    // Same when there is no pre-point-1 "Judgment" title and the first coj-sum-title-1 is after point1.
    const postPointSumTitleHtml = `<html><body>
      <table><tr><td><p class="coj-count" id="point1">1</p></td><td><p class="coj-normal">Para 1.</p></td></tr></table>
      <p class="coj-sum-title-1"><span class="coj-bold">Law</span></p>
      <p class="coj-normal"><span class="coj-bold">I.</span>\u00a0<span class="coj-bold">Ninth lettered subheading</span></p>
      <p class="coj-sum-title-1"><span class="coj-bold">Costs</span></p>
    </body></html>`;
    expect(
      entries(parseDocumentStructure('62017TJ0612', postPointSumTitleHtml, 'html', 'EN')),
    ).toEqual(outline(['Law', 'Costs'], false));
  });

  it('stays linear on long runs of bold lettered subheadings and malformed Roman spans (#293)', {
    timeout: 0,
  }, async () => {
    const fill = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
    const cases: [string, (n: number) => () => unknown][] = [
      [
        'repeated bold C./D./L./M./I. subheadings',
        (n) => {
          const html = `<p class="coj-normal"><span class="coj-bold">I.</span>\u00a0<span class="coj-bold">Top</span></p>${fill('<p class="coj-normal"><span class="coj-bold">C.</span>\u00a0<span class="coj-bold">Sub</span></p><p class="coj-normal"><span class="coj-bold">I.</span>\u00a0<span class="coj-bold">Nine</span></p>', n)}`;
          return () => readDocumentStructure('62017TJ0612', html, 'html', 'EN');
        },
      ],
      [
        'unclosed coj-bold spans after valid Roman numeral',
        (n) => {
          const html = `<p class="coj-normal"><span class="coj-bold">I.</span>\u00a0${fill('<span class="coj-bold"', n)}</p>`;
          return () => readDocumentStructure('62017TJ0612', html, 'html', 'EN');
        },
      ],
      [
        'long malformed Roman numeral inside coj-bold + long line ending in newline',
        (n) => {
          const html = `<p class="coj-normal"><span class="coj-bold">${'I'.repeat(n / 2)}.</span>\u00a0<span class="coj-bold">${'a'.repeat(n / 2)}\ny</span></p>`;
          return () => readDocumentStructure('62017TJ0612', html, 'html', 'EN');
        },
      ],
      [
        'repeated CRLF breaks inside bold C. subheadings',
        (n) => {
          const html = `<p class="coj-normal"><span class="coj-bold">C.</span>${fill('  \r\n', n)}<span class="coj-bold">End</span></p>`;
          return () => readDocumentStructure('62017TJ0612', html, 'html', 'EN');
        },
      ],
    ];
    for (const [label, runFor] of cases) {
      let bestRatio = Number.POSITIVE_INFINITY;
      let worstLargeMs = 0;
      const baseRun = runFor(5_000);
      const largeRun = runFor(320_000);
      for (let pair = 0; pair < 3; pair++) {
        const base = Math.max(0.01, await bestCpuMs(baseRun, 3));
        const large = await bestCpuMs(largeRun, 3);
        bestRatio = Math.min(bestRatio, large / base);
        worstLargeMs = Math.max(worstLargeMs, large);
      }
      const info = `${label}: ratio=${bestRatio.toFixed(1)}x, max320k=${worstLargeMs.toFixed(2)}ms`;
      expect(bestRatio, info).toBeLessThan(256);
      expect(worstLargeMs, info).toBeLessThan(1_000);
    }
  });
});

describe('Formex case-law nesting and jurisdiction guards (#294)', () => {
  it('characterization: preserves inline <QUOT.START>/<QUOT.END> inside real headings and keeps unquoted Formex 05.55 and 05.58+ outlines', () => {
    const inlineQuoteXml = `<?xml version="1.0" encoding="UTF-8"?>
<JUDGMENT><CONTENTS.JUDGMENT>
<GR.SEQ LEVEL="1"><TITLE><TI><P><HT TYPE="BOLD">Judgment</HT></P></TI></TITLE>
<NP.ECR IDENTIFIER="NP0001"><NO.P>1</NO.P><TXT>Intro mentioning <QUOT.START CODE="2018"/>the Charter<QUOT.END CODE="2019"/>.</TXT></NP.ECR>
<GR.SEQ LEVEL="2"><TITLE><TI><P><HT TYPE="BOLD">Meaning of <QUOT.START CODE="2018"/>adequacy<QUOT.END CODE="2019"/></HT></P></TI></TITLE><NP.ECR IDENTIFIER="NP0002"><NO.P>2</NO.P><TXT>Body.</TXT></NP.ECR></GR.SEQ>
<GR.SEQ LEVEL="2"><TITLE><TI><P><HT TYPE="BOLD">Costs</HT></P></TI></TITLE><NP.ECR IDENTIFIER="NP0003"><NO.P>3</NO.P><TXT>Costs body.</TXT></NP.ECR></GR.SEQ>
</GR.SEQ>
<JURISDICTION><INTRO>On those grounds, the Court hereby rules:</INTRO></JURISDICTION>
</CONTENTS.JUDGMENT></JUDGMENT>`;
    expect(entries(parseDocumentStructure('62014CJ0362', inlineQuoteXml, 'xml', 'EN'))).toEqual(
      outline(['Meaning of \u2018adequacy\u2019', 'Costs'], true),
    );
    expect(entries(parseDocumentStructure('62012CJ0131', JUDGMENT_FORMEX, 'xml', 'EN'))).toEqual(
      outline(GOOGLE_SPAIN_EN, true),
    );
    expect(
      entries(parseDocumentStructure('62021CJ0340', JUDGMENT_FORMEX_LEVEL1, 'xml', 'EN')),
    ).toEqual(outline(GOOGLE_SPAIN_EN, true));
  });

  it('excludes quoted <GR.SEQ LEVEL="1"> in 62014CJ0362 Formex 05.55 XML and matches HTML outline and Heading 1 span', () => {
    const s = readDocumentStructure('62014CJ0362', JUDGMENT_FORMEX_QUOTED_L1, 'xml', 'EN');
    expect(entries(s.headings)).toEqual(outline(GOOGLE_SPAIN_EN, true));
    expect(s.paragraphs?.map((p) => p.number)).toEqual(['1', '10', '26', '37', '107']);

    const h1 = extractSections(
      JUDGMENT_FORMEX_QUOTED_L1,
      s.headings,
      { headings: '1' },
      'EN',
      s.boundaries,
      s.rankedBoundaries,
      s.paragraphs,
    );
    expect(h1.matched).toEqual(['Legal context']);
    expect(h1.missed).toEqual([]);
    expect(h1.text).toMatch(
      /^<GR\.SEQ LEVEL="2"><TITLE><TI><P><HT TYPE="BOLD">Legal context<\/HT><\/P><\/TI><\/TITLE>/,
    );
    expect(h1.text).toContain('Explicit Legal Authorisations');
    expect(h1.text).not.toContain('The dispute in the main proceedings');

    const miss = extractSections(JUDGMENT_FORMEX_QUOTED_L1, s.headings, { headings: '5' }, 'EN');
    expect(miss).toMatchObject({ matched: [], missed: ['Heading 5'], text: '' });
  });

  it('skips quoted <GR.SEQ LEVEL="1|2"> across nested <QUOT.S> in Formex 05.55, Formex 05.58+ rulings, and AG opinions', () => {
    const nested0555 = `<?xml version="1.0" encoding="UTF-8"?>
<JUDGMENT><CONTENTS.JUDGMENT>
<GR.SEQ LEVEL="1"><TITLE><TI><P><HT TYPE="BOLD">Judgment</HT></P></TI></TITLE>
<NP.ECR IDENTIFIER="NP0001"><NO.P>1</NO.P><TXT>Intro.</TXT></NP.ECR>
<GR.SEQ LEVEL="2"><TITLE><TI><P><HT TYPE="BOLD">Legal context</HT></P></TI></TITLE>
<NP.ECR IDENTIFIER="NP0002"><NO.P>2</NO.P><TXT>Nested quote:</TXT><P>
  <QUOT.S LEVEL="1">
    <P>Outer start</P>
    <QUOT.S LEVEL="2">
      <GR.SEQ LEVEL="1"><TITLE><TI><P>Deep quoted L1</P></TI></TITLE></GR.SEQ>
      <GR.SEQ LEVEL="2"><TITLE><TI><P>Deep quoted L2</P></TI></TITLE></GR.SEQ>
    </QUOT.S>
    <GR.SEQ LEVEL="1"><TITLE><TI><P>Outer quoted L1 after inner close</P></TI></TITLE></GR.SEQ>
    <GR.SEQ LEVEL="2"><TITLE><TI><P>Outer quoted L2 after inner close</P></TI></TITLE></GR.SEQ>
  </QUOT.S>
</P></NP.ECR>
</GR.SEQ>
<GR.SEQ LEVEL="2"><TITLE><TI><P><HT TYPE="BOLD">Costs</HT></P></TI></TITLE><NP.ECR IDENTIFIER="NP0003"><NO.P>3</NO.P><TXT>Costs.</TXT></NP.ECR></GR.SEQ>
</GR.SEQ>
<JURISDICTION><INTRO>On those grounds, the Court hereby rules:</INTRO></JURISDICTION>
</CONTENTS.JUDGMENT></JUDGMENT>`;
    expect(entries(parseDocumentStructure('62014CJ0362', nested0555, 'xml', 'EN'))).toEqual(
      outline(['Legal context', 'Costs'], true),
    );

    const quoted0558Ruling = `<?xml version="1.0" encoding="UTF-8"?>
<JUDGMENT><CONTENTS.JUDGMENT>
<GR.SEQ LEVEL="1"><TITLE><TI><P><HT TYPE="BOLD">Judgment</HT></P></TI></TITLE><NP.ECR IDENTIFIER="NP0001"><NO.P>1</NO.P><TXT>Intro.</TXT></NP.ECR></GR.SEQ>
<GR.SEQ LEVEL="1"><TITLE><TI><P><HT TYPE="BOLD">Legal context</HT></P></TI></TITLE><NP.ECR IDENTIFIER="NP0002"><NO.P>2</NO.P><TXT>Quote:</TXT><P><QUOT.S LEVEL="1"><GR.SEQ LEVEL="1"><TITLE><TI><P>Quoted L1 in 05.58</P></TI></TITLE></GR.SEQ></QUOT.S></P></NP.ECR></GR.SEQ>
<GR.SEQ LEVEL="1"><TITLE><TI><P><HT TYPE="BOLD">Costs</HT></P></TI></TITLE><NP.ECR IDENTIFIER="NP0003"><NO.P>3</NO.P><TXT>Costs.</TXT></NP.ECR></GR.SEQ>
<JURISDICTION><INTRO>On those grounds, the Court hereby rules:</INTRO></JURISDICTION>
</CONTENTS.JUDGMENT></JUDGMENT>`;
    expect(entries(parseDocumentStructure('62021CJ0340', quoted0558Ruling, 'xml', 'EN'))).toEqual(
      outline(['Legal context', 'Costs'], true),
    );

    const opinionWithQuoteAndAnnex = `<?xml version="1.0" encoding="UTF-8"?>
<CONCLUSION><CONTENTS.CONCLUSION>
<GR.SEQ LEVEL="1"><TITLE><TI><P><HT TYPE="BOLD">I. Legal framework</HT></P></TI></TITLE><NP.ECR IDENTIFIER="NP0001"><NO.P>1.</NO.P><TXT>Text.</TXT><P><QUOT.S LEVEL="1"><GR.SEQ LEVEL="1"><TITLE><TI><P>Quoted opinion L1</P></TI></TITLE></GR.SEQ></QUOT.S></P></NP.ECR></GR.SEQ>
<GR.SEQ LEVEL="1"><TITLE><TI><P><HT TYPE="BOLD">II. Conclusion</HT></P></TI></TITLE><NP.ECR IDENTIFIER="NP0002"><NO.P>2.</NO.P><TXT>Done.</TXT></NP.ECR></GR.SEQ>
</CONTENTS.CONCLUSION>
<ANNEX><CONTENTS><GR.SEQ LEVEL="1"><TITLE><TI><P>Annex schedule L1</P></TI></TITLE></GR.SEQ><GR.SEQ LEVEL="2"><TITLE><TI><P>Annex schedule L2</P></TI></TITLE></GR.SEQ></CONTENTS></ANNEX>
<CONS.ANNEX><CONTENTS><GR.SEQ LEVEL="1"><TITLE><TI><P>Cons annex L1</P></TI></TITLE></GR.SEQ></CONTENTS></CONS.ANNEX>
</CONCLUSION>`;
    expect(
      entries(parseDocumentStructure('62021CC0340', opinionWithQuoteAndAnnex, 'xml', 'EN')),
    ).toEqual(outline(['I. Legal framework', 'II. Conclusion'], false));
  });

  it('ignores post-<JURISDICTION> <GR.SEQ LEVEL="1"> during level selection, ignores quoted <JURISDICTION>, and never treats <QUOT.START> as a container', () => {
    const postJurisdiction = `<?xml version="1.0" encoding="UTF-8"?>
<JUDGMENT><CONTENTS.JUDGMENT>
<GR.SEQ LEVEL="1"><TITLE><TI><P><HT TYPE="BOLD">Judgment</HT></P></TI></TITLE>
<NP.ECR IDENTIFIER="NP0001"><NO.P>1</NO.P><TXT>Intro with unpaired <QUOT.START CODE="2018"/> mark.</TXT></NP.ECR>
<GR.SEQ LEVEL="2"><TITLE><TI><P><HT TYPE="BOLD">Legal context</HT></P></TI></TITLE>
<NP.ECR IDENTIFIER="NP0002"><NO.P>2</NO.P><TXT>Earlier ruling:</TXT><P><QUOT.S LEVEL="1"><JURISDICTION><INTRO>Quoted ruling:</INTRO></JURISDICTION></QUOT.S></P></NP.ECR>
</GR.SEQ>
<GR.SEQ LEVEL="2"><TITLE><TI><P><HT TYPE="BOLD">Costs</HT></P></TI></TITLE><NP.ECR IDENTIFIER="NP0003"><NO.P>3</NO.P><TXT>Costs.</TXT></NP.ECR></GR.SEQ>
</GR.SEQ>
<JURISDICTION><INTRO>On those grounds, the Court hereby rules:</INTRO></JURISDICTION>
<GR.SEQ LEVEL="1"><TITLE><TI><P><HT TYPE="BOLD">Annexed list of applicants</HT></P></TI></TITLE></GR.SEQ>
</CONTENTS.JUDGMENT></JUDGMENT>`;
    const s = readDocumentStructure('62014CJ0362', postJurisdiction, 'xml', 'EN');
    expect(entries(s.headings)).toEqual(outline(['Legal context', 'Costs'], true));
    expect(s.paragraphs?.map((p) => p.number)).toEqual(['1', '2', '3']);
    const op = s.headings.find((h) => h.kind === 'operative_part');
    expect(postJurisdiction.slice(op!.offset)).toMatch(/^<JURISDICTION><INTRO>On those grounds/);

    // A judgment whose only <JURISDICTION> is inside <QUOT.S> emits no operative_part.
    const quotedJurisOnly = `<?xml version="1.0" encoding="UTF-8"?>
<JUDGMENT><CONTENTS.JUDGMENT>
<GR.SEQ LEVEL="1"><TITLE><TI><P><HT TYPE="BOLD">Judgment</HT></P></TI></TITLE>
<GR.SEQ LEVEL="2"><TITLE><TI><P><HT TYPE="BOLD">Grounds</HT></P></TI></TITLE><NP.ECR IDENTIFIER="NP0001"><NO.P>1</NO.P><TXT>Quoted:</TXT><P><QUOT.S LEVEL="1"><JURISDICTION><INTRO>Quoted only</INTRO></QUOT.S></P></NP.ECR></GR.SEQ>
<GR.SEQ LEVEL="2"><TITLE><TI><P><HT TYPE="BOLD">Costs</HT></P></TI></TITLE><NP.ECR IDENTIFIER="NP0002"><NO.P>2</NO.P><TXT>Costs after unclosed quoted jurisdiction.</TXT></NP.ECR></GR.SEQ>
</GR.SEQ>
</CONTENTS.JUDGMENT></JUDGMENT>`;
    const qOnly = readDocumentStructure('62014CJ0362', quotedJurisOnly, 'xml', 'EN');
    expect(entries(qOnly.headings)).toEqual(outline(['Grounds', 'Costs'], false));
    expect(qOnly.paragraphs?.map((p) => p.number)).toEqual(['1', '2']);
  });

  it('stays linear on worst-case nested/unclosed <QUOT.S>, <ANNEX>, and <GR.SEQ> in Formex case-law XML (#294)', {
    timeout: 0,
  }, async () => {
    const fill = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
    const cases: [string, (n: number) => () => unknown][] = [
      [
        'nested unclosed <QUOT.S> wrapping <GR.SEQ LEVEL="1">',
        (n) => {
          const xml = `<JUDGMENT>${fill('<QUOT.S LEVEL="1"><GR.SEQ LEVEL="1"><TITLE><TI><P>Q</P></TI></TITLE>', n)}</JUDGMENT>`;
          return () => readDocumentStructure('62014CJ0362', xml, 'xml', 'EN');
        },
      ],
      [
        'nested unclosed <ANNEX> wrapping <GR.SEQ LEVEL="1">',
        (n) => {
          const xml = `<CONCLUSION>${fill('<ANNEX><GR.SEQ LEVEL="1"><TITLE><TI><P>A</P></TI></TITLE>', n)}</CONCLUSION>`;
          return () => readDocumentStructure('62021CC0340', xml, 'xml', 'EN');
        },
      ],
      [
        'overlapping <QUOT.START<QUOT.S prefixes + stray closers',
        (n) => {
          const xml = `<JUDGMENT>${fill('<QUOT.START<QUOT.S</QUOT.S></ANNEX><GR.SEQ LEVEL="1"><TITLE><TI><P>X</P></TI></TITLE>', n)}</JUDGMENT>`;
          return () => readDocumentStructure('62014CJ0362', xml, 'xml', 'EN');
        },
      ],
      [
        'one long line ending in newline + y (Formex XML)',
        (n) => {
          const xml = `<JUDGMENT><QUOT.S LEVEL="1">${'a'.repeat(n)}\ny</QUOT.S><GR.SEQ LEVEL="2"><TITLE><TI><P>End</P></TI></TITLE></GR.SEQ></JUDGMENT>`;
          return () => readDocumentStructure('62014CJ0362', xml, 'xml', 'EN');
        },
      ],
      [
        'repeated CRLF breaks inside <QUOT.S> and <ANNEX> (Formex XML)',
        (n) => {
          const xml = `<JUDGMENT><QUOT.S LEVEL="1">${fill('  \r\n', n)}</QUOT.S><ANNEX><GR.SEQ LEVEL="1"><TITLE><TI><P>A</P></TI></TITLE></GR.SEQ></ANNEX></JUDGMENT>`;
          return () => readDocumentStructure('62014CJ0362', xml, 'xml', 'EN');
        },
      ],
    ];
    for (const [label, runFor] of cases) {
      let bestRatio = Number.POSITIVE_INFINITY;
      let worstLargeMs = 0;
      const baseRun = runFor(5_000);
      const largeRun = runFor(320_000);
      for (let pair = 0; pair < 3; pair++) {
        const base = Math.max(0.01, await bestCpuMs(baseRun, 3));
        const large = await bestCpuMs(largeRun, 3);
        bestRatio = Math.min(bestRatio, large / base);
        worstLargeMs = Math.max(worstLargeMs, large);
      }
      const info = `${label}: ratio=${bestRatio.toFixed(1)}x, max320k=${worstLargeMs.toFixed(2)}ms`;
      expect(bestRatio, info).toBeLessThan(256);
      expect(worstLargeMs, info).toBeLessThan(1_000);
    }
  });
});

describe('General Court (Extracts) judgments omitting paragraph 1 (#298)', () => {
  it('characterization: drops leading Judgment before point1 and keeps coj-sum-title-1 sections on unanchored bodies', () => {
    const withPoint1 = `<html><body>
      <p class="coj-sum-title-1"><span class="coj-bold">Judgment\u00a0(<span class="coj-note"><a id="c1" href="#t1">1</a></span>)</span></p>
      <p class="coj-normal"><span class="coj-bold">I.</span>\u00a0<span class="coj-bold">Background</span></p>
      <table><tr><td><p class="coj-count" id="point1">1</p></td><td><p class="coj-normal">First paragraph.</p></td></tr></table>
      <p class="coj-normal"><span class="coj-bold">II.</span>\u00a0<span class="coj-bold">Law</span></p>
      <table><tr><td>&#160;</td><td><p class="coj-normal">On those grounds,</p></td></tr></table>
    </body></html>`;
    expect(entries(parseDocumentStructure('62021TJ0079', withPoint1, 'html', 'EN'))).toEqual(
      outline(['I. Background', 'II. Law'], true),
    );

    const unanchored = `<html><body>
      <p class="coj-sum-title-1"><span class="coj-bold">Legal context</span></p>
      <p class="coj-normal">Unanchored paragraph text.</p>
      <p class="coj-sum-title-1"><span class="coj-bold">Costs</span></p>
      <p class="coj-normal">On those grounds, the Court hereby rules:</p>
    </body></html>`;
    expect(entries(parseDocumentStructure('62021TJ0079', unanchored, 'html', 'EN'))).toEqual(
      outline(['Legal context', 'Costs'], true),
    );
  });

  it('drops Judgment ( 1 ) and outlines Roman sections I.–IV. on 62021TJ0079 EN starting at point2 in HTML and Markdown', () => {
    const expected = [
      'I. Background to the dispute',
      'II. Forms of order sought',
      'III. Law',
      'IV. Costs',
    ];
    const md = htmlToMarkdown(GC_JUDGMENT_COJ_EXTRACTS_62021TJ0079_EN);
    for (const [format, body, src] of [
      ['html', GC_JUDGMENT_COJ_EXTRACTS_62021TJ0079_EN, undefined],
      ['markdown', md, GC_JUDGMENT_COJ_EXTRACTS_62021TJ0079_EN],
    ] as const) {
      const s = readDocumentStructure('62021TJ0079', body, format, 'EN', src);
      expect(entries(s.headings)).toEqual(outline(expected, true));
      expect(s.paragraphs?.map((p) => p.number)).toEqual(['2', '24', '28', '136', '352']);

      const h1 = extractSections(body, s.headings, { headings: '1' }, 'EN', s.boundaries);
      expect(h1.matched).toEqual(['I. Background to the dispute']);
      expect(h1.text).toContain('Ryanair DAC');
      expect(h1.text).toMatch(/Article[\s\u00a0]107\(1\) TFEU/);
      expect(h1.text).not.toContain('Judgment');
      expect(h1.text).not.toContain('Forms of order sought');

      const p24 = extractSections(
        body,
        s.headings,
        { paragraphs: '24' },
        'EN',
        s.boundaries,
        s.rankedBoundaries,
        s.paragraphs,
      );
      expect(p24.matched).toEqual(['Paragraph 24']);
      expect(p24.text).toMatch(/Article[\s\u00a0]107\(1\) TFEU/);
      expect(p24.text).not.toContain('Forms of order sought');

      const miss = extractSections(body, s.headings, { headings: '5' }, 'EN', s.boundaries);
      expect(miss).toMatchObject({ matched: [], missed: ['Heading 5'], text: '' });
    }
  });

  it('drops Arrêt ( 1 ) and outlines Roman sections I.–IV. on 62021TJ0079 FR starting at point2 in HTML and Markdown', () => {
    const expected = [
      'I. Antécédents du litige',
      'II. Conclusions des parties',
      'III. En droit',
      'IV. Sur les dépens',
    ];
    const md = htmlToMarkdown(GC_JUDGMENT_COJ_EXTRACTS_62021TJ0079_FR);
    for (const [format, body, src] of [
      ['html', GC_JUDGMENT_COJ_EXTRACTS_62021TJ0079_FR, undefined],
      ['markdown', md, GC_JUDGMENT_COJ_EXTRACTS_62021TJ0079_FR],
    ] as const) {
      const s = readDocumentStructure('62021TJ0079', body, format, 'FR', src);
      expect(entries(s.headings)).toEqual(outline(expected, true));

      const h1 = extractSections(body, s.headings, { headings: '1' }, 'FR', s.boundaries);
      expect(h1.matched).toEqual(['I. Antécédents du litige']);
      expect(h1.text).toContain('compagnie aérienne établie en Irlande');
      expect(h1.text).not.toContain('Conclusions des parties');
    }
  });

  it('drops Judgment ( 1 ) and outlines II.–IV. on 62019TJ0355 EN starting at point38 in HTML and Markdown', () => {
    const expected = ['II. Procedure and forms of order sought', 'III. Law', 'IV. Costs'];
    const md = htmlToMarkdown(GC_JUDGMENT_COJ_EXTRACTS_62019TJ0355_EN);
    for (const [format, body, src] of [
      ['html', GC_JUDGMENT_COJ_EXTRACTS_62019TJ0355_EN, undefined],
      ['markdown', md, GC_JUDGMENT_COJ_EXTRACTS_62019TJ0355_EN],
    ] as const) {
      const s = readDocumentStructure('62019TJ0355', body, format, 'EN', src);
      expect(entries(s.headings)).toEqual(outline(expected, true));
      expect(s.paragraphs?.map((p) => p.number)).toEqual(['38', '55', '151']);

      const h1 = extractSections(body, s.headings, { headings: '1' }, 'EN', s.boundaries);
      expect(h1.matched).toEqual(['II. Procedure and forms of order sought']);
      expect(h1.text).toMatch(/13[\s\u00a0]June 2019/);
      expect(h1.text).not.toContain('III.');
    }
  });

  it('handles multi-digit start (point274), single-quoted/NAME/case anchor variants, and orders omitting point1', () => {
    const makeExtract = (anchorHtml: string, titleText = 'Judgment (1)') => `<html><body>
      <p class="coj-sum-title-1"><span class="coj-bold">${titleText}</span></p>
      <p class="coj-normal"><span class="coj-bold">III.</span>\u00a0<span class="coj-bold">Law</span></p>
      <p class="coj-normal"><span class="coj-bold">B.</span>\u00a0<span class="coj-bold">Sub B</span></p>
      <p class="coj-normal"><span class="coj-bold">C.</span>\u00a0<span class="coj-bold">Sub C</span></p>
      <p class="coj-normal"><span class="coj-bold">I.</span>\u00a0<span class="coj-bold">Ninth subheading I</span></p>
      <table><tr><td>${anchorHtml}</td><td><p class="coj-normal">Body paragraph.</p></td></tr></table>
      <table><tr><td>&#160;</td><td><p class="coj-normal">On those grounds,</p></td></tr></table>
    </body></html>`;

    for (const [celex, anchor, title] of [
      ['62017TJ0106', '<p class="coj-count" id="point274">274</p>', 'Judgment (1)'],
      ['62019TJ0136', "<p class='coj-count' id='point2'>2</p>", 'Judgment (1)'],
      ['62019TJ0355', "<a name='point38'>38</a>", 'Judgment (1)'],
      ['62017TJ0106', '<A NAME="point274">274</A>', 'Judgment (1)'],
      ['62021TJ0079', '<p class="coj-count" ID = "POINT10">10</p>', 'Judgment (1)'],
      ['62021TO0001', '<p class="coj-count" id="point5">5</p>', 'Order (1)'],
    ] as const) {
      const html = makeExtract(anchor, title);
      const md = htmlToMarkdown(html);
      for (const [format, body, src] of [
        ['html', html, undefined],
        ['markdown', md, html],
      ] as const) {
        expect(
          entries(parseDocumentStructure(celex, body, format, 'EN', src)),
          `${celex} ${anchor} (${format})`,
        ).toEqual(outline(['III. Law'], true));
      }
    }
  });

  it('drops leading title on coj-sum-title-1-sectioned extracts omitting point1 while keeping sections and suppressing 9th subheading I.', () => {
    const beforePointHtml = `<html><body>
      <p class="coj-sum-title-1"><span class="coj-bold">Judgment\u00a0(<span class="coj-note"><a id="c1" href="#t1">1</a></span>)</span></p>
      <p class="coj-sum-title-1"><span class="coj-bold">Background to the dispute</span></p>
      <table><tr><td><p class="coj-count" id="point2">2</p></td><td><p class="coj-normal">Para 2.</p></td></tr></table>
      <p class="coj-sum-title-1"><span class="coj-bold">Law</span></p>
      <p class="coj-normal"><span class="coj-bold">I.</span>\u00a0<span class="coj-bold">Ninth lettered subheading</span></p>
      <p class="coj-sum-title-1"><span class="coj-bold">Costs</span></p>
      <table><tr><td>&#160;</td><td><p class="coj-normal">On those grounds,</p></td></tr></table>
    </body></html>`;
    const beforePointMd = htmlToMarkdown(beforePointHtml);
    for (const [format, body, src] of [
      ['html', beforePointHtml, undefined],
      ['markdown', beforePointMd, beforePointHtml],
    ] as const) {
      expect(entries(parseDocumentStructure('62024TJ0455_EXT', body, format, 'EN', src))).toEqual(
        outline(['Background to the dispute', 'Law', 'Costs'], true),
      );
    }

    const afterPointHtml = `<html><body>
      <p class="coj-sum-title-1"><span class="coj-bold">Judgment (1)</span></p>
      <table><tr><td><p class="coj-count" id="point38">38</p></td><td><p class="coj-normal">Intro para 38.</p></td></tr></table>
      <p class="coj-sum-title-1"><span class="coj-bold">Legal framework</span></p>
      <p class="coj-normal"><span class="coj-bold">I.</span>\u00a0<span class="coj-bold">Ninth lettered subheading</span></p>
      <p class="coj-sum-title-1"><span class="coj-bold">Law</span></p>
      <table><tr><td>&#160;</td><td><p class="coj-normal">On those grounds,</p></td></tr></table>
    </body></html>`;
    const afterPointMd = htmlToMarkdown(afterPointHtml);
    for (const [format, body, src] of [
      ['html', afterPointHtml, undefined],
      ['markdown', afterPointMd, afterPointHtml],
    ] as const) {
      expect(entries(parseDocumentStructure('62024TJ0455_EXT', body, format, 'EN', src))).toEqual(
        outline(['Legal framework', 'Law'], true),
      );
    }
  });

  it('preserves AG opinions omitting point1, post-point coj-sum-title-1 headings, and ignores invalid or non-tag point strings', () => {
    // AG opinion (ruling === false) omitting point1 must keep its first bold coj-sum-title-1 before point2.
    const agOpinionExtract = `<html><body>
      <p class="coj-sum-title-1"><span class="coj-bold">Introduction</span></p>
      <table><tr><td><p class="coj-count" id="point2">2.</p></td><td><p class="coj-normal">Opinion para 2.</p></td></tr></table>
      <p class="coj-sum-title-1"><span class="coj-bold">Conclusion</span></p>
    </body></html>`;
    expect(entries(parseDocumentStructure('62023CC0135', agOpinionExtract, 'html', 'EN'))).toEqual(
      outline(['Introduction', 'Conclusion'], false),
    );

    // Ruling without a leading Judgment title whose first coj-sum-title-1 follows point2 keeps that section and suppresses 9th I.
    const postPointOnly = `<html><body>
      <table><tr><td><p class="coj-count" id="point2">2</p></td><td><p class="coj-normal">Para 2.</p></td></tr></table>
      <p class="coj-sum-title-1"><span class="coj-bold">Law</span></p>
      <p class="coj-normal"><span class="coj-bold">I.</span>\u00a0<span class="coj-bold">Ninth lettered subheading</span></p>
      <p class="coj-sum-title-1"><span class="coj-bold">Costs</span></p>
    </body></html>`;
    expect(entries(parseDocumentStructure('62021TJ0079', postPointOnly, 'html', 'EN'))).toEqual(
      outline(['Law', 'Costs'], false),
    );

    // Invalid anchor tokens (point0, zero-padded point01, suffix point2a, data-id, or prose text outside tags) are ignored.
    for (const nonAnchor of [
      '<p class="coj-count" id="point0">0</p>',
      '<p class="coj-count" id="point01">1</p>',
      '<p class="coj-count" id="point2a">2a</p>',
      '<p class="coj-count" data-id="point2">2</p>',
      '<p class="coj-normal">Quoted attribute id="point2" in prose.</p>',
    ]) {
      const html = `<html><body>
        <p class="coj-sum-title-1"><span class="coj-bold">Legal context</span></p>
        ${nonAnchor}
        <p class="coj-sum-title-1"><span class="coj-bold">Costs</span></p>
      </body></html>`;
      const s = readDocumentStructure('62021TJ0079', html, 'html', 'EN');
      expect(s.paragraphs ?? [], nonAnchor).toEqual([]);
      expect(entries(s.headings), nonAnchor).toEqual(outline(['Legal context', 'Costs'], false));
    }
  });

  it('stays linear on worst-case point-anchor attributes and line endings (#298)', {
    timeout: 0,
  }, async () => {
    const fill = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
    const cases: [string, (n: number) => () => unknown][] = [
      [
        'repeated unclosed id="point prefixes',
        (n) => {
          const html = `<p class="coj-sum-title-1"><span class="coj-bold">Judgment</span></p>${fill('<p id="point', n)}`;
          return () => readDocumentStructure('62021TJ0079', html, 'html', 'EN');
        },
      ],
      [
        'repeated id="point0" non-positive anchors',
        (n) => {
          const html = `<p class="coj-sum-title-1"><span class="coj-bold">Judgment</span></p>${fill('<p id="point0">0</p>', n)}`;
          return () => readDocumentStructure('62021TJ0079', html, 'html', 'EN');
        },
      ],
      [
        'unclosed numeric point attribute + long line ending in newline + y',
        (n) => {
          const html = `<p class="coj-sum-title-1"><span class="coj-bold">Judgment</span></p><p id="point${'1'.repeat(n / 2)}${'a'.repeat(n / 2)}\ny">1</p>`;
          return () => readDocumentStructure('62021TJ0079', html, 'html', 'EN');
        },
      ],
      [
        'repeated CRLF lines before first multi-digit point anchor',
        (n) => {
          const html = `<p class="coj-sum-title-1"><span class="coj-bold">Judgment</span></p>${fill('  \r\n', n)}<p id="point274">274</p>`;
          return () => readDocumentStructure('62017TJ0106', html, 'html', 'EN');
        },
      ],
    ];
    for (const [label, runFor] of cases) {
      let bestRatio = Number.POSITIVE_INFINITY;
      let worstLargeMs = 0;
      const baseRun = runFor(5_000);
      const largeRun = runFor(320_000);
      for (let pair = 0; pair < 3; pair++) {
        const base = Math.max(0.01, await bestCpuMs(baseRun, 3));
        const large = await bestCpuMs(largeRun, 3);
        bestRatio = Math.min(bestRatio, large / base);
        worstLargeMs = Math.max(worstLargeMs, large);
      }
      const info = `${label}: ratio=${bestRatio.toFixed(1)}x, max320k=${worstLargeMs.toFixed(2)}ms`;
      expect(bestRatio, info).toBeLessThan(256);
      expect(worstLargeMs, info).toBeLessThan(1_000);
    }
  });
});
