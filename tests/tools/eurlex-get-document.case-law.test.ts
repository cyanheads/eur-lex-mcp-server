/**
 * @fileoverview eurlex_get_document on case law (#117): the ECLI and the parsed
 * title in both channels, and the heading/operative-part outline and selection in
 * html, Markdown, and Formex, read through the real content service. CELLAR SPARQL
 * is mocked and `fetch` serves trimmed live bodies; no test touches the network.
 * @module tests/tools/eurlex-get-document.case-law.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eurlex_get_document } from '@/mcp-server/tools/definitions/eurlex-get-document.tool.js';
import { parseCaseLawTitle } from '@/services/cellar-sparql/cdm-labels.js';
import { initEurLexContentService } from '@/services/eurlex-content/eurlex-content-service.js';
import {
  CELLAR,
  canonicalWork,
  celexWorkRows,
  fixtureWork,
  isCaseLawFactsQuery,
  isResolutionQuery,
  resolutionRows,
} from '../fixtures/cellar-works.js';
import { AI_ACT_HEADINGS, actHtml } from '../fixtures/eurlex-act-headings.js';
import {
  AG_OPINION_COJ,
  AG_OPINION_COJ_NUMBERED,
  GC_JUDGMENT_WORD_NUMBERED,
  JUDGMENT_CONVEX_DE,
  JUDGMENT_CONVEX_EN,
  JUDGMENT_CONVEX_FR,
  JUDGMENT_FORMEX,
  LEGACY_JUDGMENT,
  ORDER_WORD,
} from '../fixtures/eurlex-case-law.js';

const mockSparqlQuery = vi.fn();

vi.mock('@/services/cellar-sparql/cellar-sparql-service.js', () => ({
  getCellarSparqlService: () => ({ query: mockSparqlQuery }),
  CellarSparqlService: {
    bindingValue: (binding: Record<string, { value?: string }> | undefined, field: string) =>
      binding?.[field]?.value,
    parseBoolean: () => undefined,
  },
}));

type Row = Record<string, { type: string; value: string }>;
const literal = (value: string) => ({ type: 'literal', value });

const AUTHORITY = 'http://publications.europa.eu/resource/authority/';
/** The case-law facts eurlex_get_document reports from CELLAR (#178, #237). */
const FACT_FIELDS = [
  'countries',
  'procedure_types',
  'subjects',
  'procedure_languages',
  'appeals',
  'declared_void_by',
  'confirmed_by',
];
/** The content[] label of each of {@link FACT_FIELDS}. */
const FACT_LABELS = [
  'Countries',
  'Procedure types',
  'Subjects',
  'Procedure languages',
  'Appeals',
  'Declared void (set aside or annulled) by',
  'Confirmed by',
];

/** CELLAR's English title of `62012CJ0131`, read live. */
const GOOGLE_SPAIN_TITLE =
  'Judgment of the Court (Grand Chamber), 13 May 2014.#Google Spain SL and Google Inc. v Agencia Española de Protección de Datos (AEPD) and Mario Costeja González.#Request for a preliminary ruling from the Audiencia Nacional.#Personal data — Protection of individuals with regard to the processing of such data — Directive 95/46/EC — Articles 2, 4, 12 and 14 — Material and territorial scope — Internet search engines — Processing of data contained on websites — Searching for, indexing and storage of such data — Responsibility of the operator of the search engine — Establishment on the territory of a Member State — Extent of that operator’s obligations and of the data subject’s rights — Charter of Fundamental Rights of the European Union — Articles 7 and 8.#Case C‑131/12.';

/**
 * The leading segments of CELLAR's French title of `62012CJ0131`, read live (the
 * subject list is cut short). None has an English shape the parser reads.
 */
const GOOGLE_SPAIN_TITLE_FR =
  "Arrêt de la Cour (grande chambre) du 13 mai 2014.#Google Spain SL et Google Inc. contre Agencia Española de Protección de Datos (AEPD) et Mario Costeja González.#Demande de décision préjudicielle, introduite par l'Audiencia Nacional.#Données à caractère personnel – Protection des personnes physiques à l’égard du traitement de ces données – Directive 95/46/CE";

const GOOGLE_SPAIN_HEADINGS = [
  'Legal context',
  'The dispute in the main proceedings and the questions referred for a preliminary ruling',
  'Consideration of the questions referred',
  'Costs',
];

const HEADINGLESS_AG_OPINION = `<?xml version="1.0" encoding="UTF-8"?>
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
   <p class="coj-note">(<span class="coj-note"><a id="t-2" href="#c-2">2</a></span>) Footnote body excluded from paragraph 84.</p>
</body>
</html>`;

const FORMEX_NP_ECR_JUDGMENT = `<?xml version="1.0" encoding="UTF-8"?><JUDGMENT><CONTENTS.JUDGMENT><GR.SEQ LEVEL="1"><TITLE><TI><P><HT TYPE="BOLD">Judgment</HT></P></TI></TITLE><NP.ECR IDENTIFIER="NP0001"><NO.P>1</NO.P><TXT>This request concerns Article 56 TFEU.</TXT></NP.ECR><NP.ECR IDENTIFIER="NP0036"><NO.P>36</NO.P><TXT>Decision on costs is a matter for the referring court.</TXT></NP.ECR></GR.SEQ><JURISDICTION><INTRO>On those grounds, the Court hereby rules:</INTRO></JURISDICTION></CONTENTS.JUDGMENT></JUDGMENT>`;

const FORMEX_LEGACY_JUDGMENT = `<?xml version="1.0" encoding="UTF-8"?><JUDGMENT><CONTENTS.JUDGMENT><GR.SEQ LEVEL="1"><NP><NO.P>I —</NO.P><TXT>Procedure in Van Gend en Loos.</TXT></NP></GR.SEQ></CONTENTS.JUDGMENT></JUDGMENT>`;

/** Bodies served per CELEX, keyed by the ISO 639-2/T language and the wire format. */
const BODIES: Record<string, Record<string, string>> = {
  '62012CJ0131': {
    'eng html': JUDGMENT_CONVEX_EN,
    'fra html': JUDGMENT_CONVEX_FR,
    'deu html': JUDGMENT_CONVEX_DE,
    'eng xml': JUDGMENT_FORMEX,
  },
  '62019CJ0311': { 'eng xml': FORMEX_NP_ECR_JUDGMENT },
  '62021CC0340': { 'eng html': HEADINGLESS_AG_OPINION },
  '62023CC0427': { 'eng html': AG_OPINION_COJ_NUMBERED },
  '62023CO0141': { 'eng html': ORDER_WORD },
  '62023TJ0297': { 'eng html': GC_JUDGMENT_WORD_NUMBERED },
  '62023CC0135': { 'eng html': AG_OPINION_COJ },
  '61962CJ0026': { 'eng html': LEGACY_JUDGMENT, 'eng xml': FORMEX_LEGACY_JUDGMENT },
  '62024CJ0001': {
    'eng html': `<html><body>${'<p>A judgment body with no section markup at all.</p>'.repeat(4)}</body></html>`,
  },
  '32024R1689': { 'eng html': actHtml(AI_ACT_HEADINGS.EN) },
};

describe('eurlex_get_document on case law (#117)', () => {
  const mockFetch = vi.fn();
  /** The core metadata row the next call's CELLAR answers with. */
  let core: Row;
  /** The case-law facts rows (#178) the next call's CELLAR answers with. */
  let facts: Row[];

  beforeEach(() => {
    core = {};
    facts = [];
    mockSparqlQuery.mockReset();
    mockSparqlQuery.mockImplementation(async (q: string) => {
      if (isResolutionQuery(q)) return resolutionRows(q);
      if (isCaseLawFactsQuery(q)) return facts;
      return q.includes('cdm:work_has_resource-type')
        ? [{ ownCelex: literal('full-replica'), ...core }]
        : [];
    });
    mockFetch.mockReset();
    mockFetch.mockImplementation((url: string, init: { headers: Record<string, string> }) => {
      const celex = decodeURIComponent(url.split('/').at(-1) ?? '');
      const wire = init.headers.Accept?.includes('fmx4') ? 'xml' : 'html';
      const body = BODIES[celex]?.[`${init.headers['Accept-Language']} ${wire}`];
      return Promise.resolve(
        body ? new Response(body, { status: 200 }) : new Response('not found', { status: 404 }),
      );
    });
    vi.stubGlobal('fetch', mockFetch);
    initEurLexContentService({} as AppConfig, {} as StorageService, {
      cellarSparqlEndpoint: 'http://publications.europa.eu/webapi/rdf/sparql',
      eurLexContentBaseUrl: 'http://publications.europa.eu',
      sparqlQueryTimeoutMs: 5_000,
      maxSparqlResults: 100,
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const call = async (args: Record<string, unknown>) => {
    const response = await runToolContract(eurlex_get_document, args);
    const text = response.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    return { text, result: eurlex_get_document.output.parse(response.structuredContent) };
  };
  const coreQuery = () =>
    mockSparqlQuery.mock.calls
      .map((c) => c[0] as string)
      .find((q) => q.includes('cdm:work_has_resource-type')) ?? '';

  describe('metadata', () => {
    it('returns the ECLI and the title parsed into parties and fields, in both channels', async () => {
      core = {
        title: literal(GOOGLE_SPAIN_TITLE),
        date: literal('2014-05-13'),
        ecli: literal('ECLI:EU:C:2014:317'),
      };
      const { result, text } = await call({
        celex_number: '62012CJ0131',
        content_mode: 'metadata_only',
      });

      expect(result).toMatchObject({
        ecli: 'ECLI:EU:C:2014:317',
        title:
          'Google Spain SL and Google Inc. v Agencia Española de Protección de Datos (AEPD) and Mario Costeja González.',
        formation: 'Grand Chamber',
        referring_court: 'Audiencia Nacional',
        case_reference: 'Case C‑131/12.',
      });
      expect(result.subject_matter).toMatch(/^Personal data — Protection of individuals/);
      expect(text).toContain('## 62012CJ0131 — Google Spain SL and Google Inc. v Agencia Española');
      expect(text).toContain('**ECLI:** ECLI:EU:C:2014:317');
      expect(text).toContain('**Formation:** Grand Chamber');
      expect(text).toContain('**Referring court:** Audiencia Nacional');
      expect(text).toContain('**Subject matter:** Personal data — Protection');
      expect(text).toContain('**Case reference:** Case C‑131/12.');
      expect(text).not.toContain('#Google Spain');
    });

    it('reads the ECLI of the resolved work, else the lowest of any work of the CELEX', async () => {
      core = { anyEcli: literal('ECLI:EU:C:2014:317') };
      const { result } = await call({ celex_number: '62012CJ0131', content_mode: 'metadata_only' });
      expect(result.ecli).toBe('ECLI:EU:C:2014:317');

      const query = coreQuery();
      expect(query).toContain('cdm:case-law_ecli ?ownEcli');
      expect(query).toContain('?celexWork cdm:resource_legal_id_celex "62012CJ0131"^^xsd:string');
      expect(query).toContain('(MIN(STR(?celexEcli)) AS ?anyEcli)');
    });

    it('parses the English title in any language, since the parser reads English shapes only (#133)', async () => {
      expect(parseCaseLawTitle(GOOGLE_SPAIN_TITLE_FR, '2014-05-13')).toMatchObject({
        complete: false,
      });
      expect(parseCaseLawTitle(GOOGLE_SPAIN_TITLE_FR, '2014-05-13')).not.toHaveProperty(
        'formation',
      );
      expect(parseCaseLawTitle(GOOGLE_SPAIN_TITLE_FR, '2014-05-13')).not.toHaveProperty(
        'referringCourt',
      );

      core = {
        title: literal(GOOGLE_SPAIN_TITLE),
        languageTitle: literal(GOOGLE_SPAIN_TITLE_FR),
        date: literal('2014-05-13'),
      };
      const { result } = await call({
        celex_number: '62012CJ0131',
        language: 'fr',
        content_mode: 'metadata_only',
      });

      expect(result).toMatchObject({
        title:
          'Google Spain SL and Google Inc. v Agencia Española de Protección de Datos (AEPD) and Mario Costeja González.',
        formation: 'Grand Chamber',
        referring_court: 'Audiencia Nacional',
        case_reference: 'Case C‑131/12.',
      });
      expect(coreQuery()).toContain('/language/FRA>');
    });

    it('leaves a French case title raw and unparsed when CELLAR records no English one', async () => {
      core = { languageTitle: literal(GOOGLE_SPAIN_TITLE_FR), date: literal('2014-05-13') };
      const { result } = await call({
        celex_number: '62012CJ0131',
        language: 'fr',
        content_mode: 'metadata_only',
      });

      expect(result.title).toBe(GOOGLE_SPAIN_TITLE_FR);
      for (const field of ['formation', 'referring_court', 'subject_matter', 'case_reference']) {
        expect(result).not.toHaveProperty(field);
      }
    });

    it('keeps the raw title when the parse is incomplete, and still fills the fields', async () => {
      core = { title: literal(GOOGLE_SPAIN_TITLE), date: literal('2014-05-14') };
      const { result } = await call({ celex_number: '62012CJ0131', content_mode: 'metadata_only' });
      expect(result.title).toBe(GOOGLE_SPAIN_TITLE);
      expect(result.formation).toBe('Grand Chamber');
      expect(result.case_reference).toBe('Case C‑131/12.');
    });

    it('titles an AG View by its parties, as an AG opinion (#261)', async () => {
      core = {
        title: literal(
          'View of Advocate General Kokott delivered on 26\u00a0October 2012.#Thomas Pringle v Government of Ireland and Others.#Reference for a preliminary ruling from the Supreme Court.#Stability mechanism for the Member States whose currency is the euro.#Case C‑370/12.',
        ),
        date: literal('2012-10-26'),
      };
      const { result, text } = await call({
        celex_number: '62012CP0370',
        content_mode: 'metadata_only',
      });
      expect(result).toMatchObject({
        title: 'Thomas Pringle v Government of Ireland and Others.',
        referring_court: 'Supreme Court',
        case_reference: 'Case C‑370/12.',
      });
      expect(text).toContain('## 62012CP0370 — Thomas Pringle v Government of Ireland and Others.');
    });

    it('asks legislation for no ECLI and leaves its title as CELLAR stores it', async () => {
      core = { title: literal('Regulation (EU) 2024/1689#of the European Parliament') };
      const { result, text } = await call({
        celex_number: '32024R1689',
        content_mode: 'metadata_only',
      });
      expect(coreQuery()).not.toContain('case-law_ecli');
      expect(result.title).toBe('Regulation (EU) 2024/1689#of the European Parliament');
      for (const field of [
        'ecli',
        'formation',
        'referring_court',
        'subject_matter',
        'case_reference',
        ...FACT_FIELDS,
      ]) {
        expect(result).not.toHaveProperty(field);
      }
      expect(text).not.toContain('**ECLI:**');
      // Legislation sends no case-law facts query (#178).
      expect(mockSparqlQuery.mock.calls.some(([q]) => isCaseLawFactsQuery(q as string))).toBe(
        false,
      );
    });

    describe('Advocate General fallback when CELLAR links none (#267)', () => {
      it.each([
        [
          '62012CC0061',
          '2013-11-07',
          'Advocate General’s Opinion - 7 November 2013#Commission v Lithuania#Case C-61/12#Advocate General: Jääskinen',
          'Commission v Lithuania',
          'Jääskinen',
        ],
        [
          '62011CC0204',
          '2012-12-12',
          'Advocate General’s Opinion - 12 December 2012#FIFA v Commission#Case C-204/11 P#Advocate General: Jääskinen',
          'FIFA v Commission',
          'Jääskinen',
        ],
        [
          '62008CC0053',
          '2010-09-14',
          'Advocate General’s Opinion - 14 September 2010#Commission v Austria#Case C-53/08#Advocate General: Cruz Villalón',
          'Commission v Austria',
          'Cruz Villalón',
        ],
        [
          '62014CC0080',
          '2015-02-05',
          'Advocate General’s Opinion - 5 February 2015#USDAW and Wilson#Case C-80/14#Advocate General: Wahl',
          'USDAW and Wilson',
          'Wahl',
        ],
      ])(
        '%s recovers advocates_general from the English title on both surfaces',
        async (celex, date, title, parties, ag) => {
          core = { title: literal(title), date: literal(date) };
          const { result, text } = await call({
            celex_number: celex,
            content_mode: 'metadata_only',
          });

          expect(result.title).toBe(parties);
          expect(result.advocates_general).toEqual([ag]);
          expect(text).toContain(`**Advocates General:** ${ag}`);
        },
      );

      it('recovers advocates_general from the English title under a non-English language', async () => {
        core = {
          title: literal(
            'Advocate General’s Opinion - 7 November 2013#Commission v Lithuania#Case C-61/12#Advocate General: Jääskinen',
          ),
          languageTitle: literal('Conclusions de l’avocat général - 7 novembre 2013'),
          date: literal('2013-11-07'),
        };
        const { result, text } = await call({
          celex_number: '62012CC0061',
          language: 'fr',
          content_mode: 'metadata_only',
        });

        expect(result.title).toBe('Commission v Lithuania');
        expect(result.advocates_general).toEqual(['Jääskinen']);
        expect(text).toContain('**Advocates General:** Jääskinen');
      });

      it('62013CC0200 keeps its raw incomplete title and still recovers advocates_general', async () => {
        const rawTitle = 'Opinion of Advocate General Sharpston delivered on 26 February 2015.';
        core = { title: literal(rawTitle), date: literal('2015-02-26') };
        const { result, text } = await call({
          celex_number: '62013CC0200',
          content_mode: 'metadata_only',
        });

        expect(result.title).toBe(rawTitle);
        expect(result.advocates_general).toEqual(['Sharpston']);
        expect(text).toContain('**Advocates General:** Sharpston');
      });

      it('61988CC0177 keeps CELLAR’s linked Advocate General without merging differently cased title text', async () => {
        core = {
          title: literal(
            'JOINED OPINIONS OF MR ADVOCATE GENERAL DARMON DELIVERED ON 14 NOVEMBER 1989. # ELISABETH JOHANNA PACIFICA DEKKER V STICHTING VORMINGSCENTRUM VOOR JONG VOLWASSENEN PLUS. # CASE 177/88.',
          ),
          date: literal('1989-11-14'),
        };
        mockSparqlQuery.mockImplementation(async (q: string) => {
          if (isResolutionQuery(q)) return resolutionRows(q);
          if (isCaseLawFactsQuery(q)) return facts;
          if (q.includes('cdm:case-law_delivered_by_advocate-general')) {
            return [
              {
                agent: { type: 'uri', value: `${CELLAR}ag-darmon` },
                role: literal('advocate_general'),
                personName: literal('Darmon'),
              },
            ];
          }
          return q.includes('cdm:work_has_resource-type') ? [core] : [];
        });

        const { result, text } = await call({
          celex_number: '61988CC0177',
          content_mode: 'metadata_only',
        });

        expect(result.advocates_general).toEqual(['Darmon']);
        expect(text).toContain('**Advocates General:** Darmon');
        expect(text).not.toContain('DARMON');
      });

      it('omits advocates_general when CELLAR links none and the title names none', async () => {
        core = {
          title: literal(
            'Opinion of Mr Advocate General delivered on 26 February 1985. # Murri Frères v Commission of the European Communities. # Case 33/82.',
          ),
          date: literal('1985-02-26'),
        };
        const { result, text } = await call({
          celex_number: '61982CC0033(01)',
          content_mode: 'metadata_only',
        });

        expect(result).not.toHaveProperty('advocates_general');
        expect(text).not.toContain('**Advocates General:**');
      });
    });
  });

  describe('case-law facts (#178)', () => {
    /** One facts row as CELLAR returns it: the work, the fact its arm binds, the code, a label. */
    const factRow = (work: string, fact: string, code: string, label?: string): Row => ({
      work: { type: 'uri', value: work },
      fact: literal(fact),
      code: { type: 'uri', value: `${AUTHORITY}${code}` },
      ...(label ? { label: literal(label) } : {}),
    });
    /** 62021CJ0340's facts as CELLAR records them on its canonical work (live, 2026-11-03). */
    const C_340_21_ROWS = (work: string) => [
      factRow(work, 'countries', 'country/BGR'),
      factRow(work, 'procedure_types', 'fd_100/PREJ', 'Reference for a preliminary ruling'),
      factRow(work, 'subjects', 'case-law-subject-matter/PDON', 'Protection of personal data'),
      factRow(work, 'subjects', 'case-law-subject-matter/PRIN', 'Principles of Union law'),
      factRow(work, 'procedure_languages', 'language/BUL'),
    ];

    it('62021CJ0340 reports BGR, a preliminary reference, two subjects, and BG on both surfaces', async () => {
      facts = C_340_21_ROWS(`${CELLAR}62021CJ0340`);
      const { result, text } = await call({
        celex_number: '62021CJ0340',
        content_mode: 'metadata_only',
      });

      expect(result).toMatchObject({
        countries: ['BGR'],
        procedure_types: ['Reference for a preliminary ruling'],
        subjects: ['Principles of Union law', 'Protection of personal data'],
        procedure_languages: ['BG'],
      });
      expect(result).not.toHaveProperty('procedures');
      expect(text).toContain('**Countries:** BGR');
      expect(text).toContain('**Procedure types:** Reference for a preliminary ruling');
      expect(text).toContain('**Subjects:** Principles of Union law; Protection of personal data');
      expect(text).toContain('**Procedure languages:** BG');

      const queries = mockSparqlQuery.mock.calls.map(([q]) => q as string);
      expect(queries.filter(isCaseLawFactsQuery)).toHaveLength(1);
      expect(queries.find(isCaseLawFactsQuery)).toContain(
        `VALUES ?work { <${CELLAR}62021CJ0340> }`,
      );
      // Case law belongs to no legislative procedure, so none is looked up (#180).
      expect(
        queries.some((q) => q.includes('procedure_code_interinstitutional_reference_procedure')),
      ).toBe(false);
    });

    it('reads the facts from the canonical work, never the do_not_index copy', async () => {
      const canonical = canonicalWork('62012CJ0131');
      mockSparqlQuery.mockImplementation(async (q: string) => {
        if (isResolutionQuery(q)) return celexWorkRows(q);
        // CELLAR records the facts on the canonical work alone.
        if (isCaseLawFactsQuery(q))
          return q.includes(`<${canonical}>`) ? C_340_21_ROWS(canonical) : [];
        return q.includes('cdm:work_has_resource-type') ? [core] : [];
      });
      const { result } = await call({ celex_number: '62012CJ0131', content_mode: 'metadata_only' });

      expect(result.countries).toEqual(['BGR']);
      const factsQuery = mockSparqlQuery.mock.calls
        .map(([q]) => q as string)
        .find(isCaseLawFactsQuery) as string;
      expect(factsQuery).toContain(`VALUES ?work { <${canonical}> }`);
      expect(factsQuery).not.toContain(fixtureWork('62012CJ0131', 0));
    });

    it('leaves out each fact CELLAR records nothing for, on both surfaces', async () => {
      facts = [
        factRow(
          `${CELLAR}62012CJ0131`,
          'procedure_types',
          'fd_100/PREJ',
          'Reference for a preliminary ruling',
        ),
      ];
      const { result, text } = await call({
        celex_number: '62012CJ0131',
        content_mode: 'metadata_only',
      });
      expect(result.procedure_types).toEqual(['Reference for a preliminary ruling']);
      for (const field of ['countries', 'subjects', 'procedure_languages']) {
        expect(result).not.toHaveProperty(field);
      }
      expect(text).not.toContain('**Countries:**');
      expect(text).not.toContain('**Subjects:**');
      expect(text).not.toContain('**Procedure languages:**');
    });

    it('carries none of the fields for a case CELLAR records no facts for', async () => {
      const { result, text } = await call({
        celex_number: '62012CJ0131',
        content_mode: 'metadata_only',
      });
      for (const field of FACT_FIELDS) expect(result).not.toHaveProperty(field);
      for (const label of FACT_LABELS) expect(text).not.toContain(`**${label}:**`);
    });

    /** 62009TJ0286 (Intel v Commission)'s canonical work and its rows as CELLAR returned them (live, 2026-12-18). */
    const INTEL = `${CELLAR}62009TJ0286`;
    const INTEL_ROWS = [
      factRow(INTEL, 'procedure_types', 'fd_100/ANNU%3DRF', 'Action for annulment - unfounded'),
      factRow(INTEL, 'procedure_types', 'fd_100/SANC%3DRF', 'Appeal against penalty - unfounded'),
      {
        work: { type: 'uri', value: INTEL },
        fact: literal('appeals'),
        code: { type: 'uri', value: `${CELLAR}bbebe89a-ab4d-11e6-aab7-01aa75ed71a1` },
        label: { type: 'uri', value: 'http://publications.europa.eu/resource/case/C-413%2F14%20P' },
      },
      {
        work: { type: 'uri', value: INTEL },
        fact: literal('declared_void_by'),
        code: { type: 'uri', value: `${CELLAR}4db11f96-93b0-11e7-b92d-01aa75ed71a1` },
        label: literal('62014CJ0413'),
      },
      {
        work: { type: 'uri', value: INTEL },
        fact: literal('confirmed_by'),
        code: { type: 'uri', value: `${CELLAR}4d06f251-91df-11ef-a130-01aa75ed71a1` },
        label: literal('62022CJ0240'),
      },
    ];

    it('62009TJ0286 reports its appeal, the ruling that set it aside, and the one confirming it, on both surfaces (#237)', async () => {
      core = { title: literal('Intel v Commission'), date: literal('2014-06-12') };
      facts = INTEL_ROWS;
      const { result, text } = await call({
        celex_number: '62009TJ0286',
        content_mode: 'metadata_only',
      });

      expect(result).toMatchObject({
        procedure_types: ['Action for annulment - unfounded', 'Appeal against penalty - unfounded'],
        appeals: ['C-413/14 P'],
        declared_void_by: ['62014CJ0413'],
        confirmed_by: ['62022CJ0240'],
      });
      expect(text).toContain('**Appeals:** C-413/14 P');
      expect(text).toContain('**Confirmed by:** 62022CJ0240');
      // The ruling that set it aside leads the record, before any field that reads as current.
      const voidLine = '**Declared void (set aside or annulled) by:** 62014CJ0413';
      expect(text).toContain(
        `## 62009TJ0286 — Intel v Commission\n\n${voidLine}\n**Date:** 2014-06-12`,
      );

      // One facts query, reading every fact (#237's three arms after #178's four).
      const queries = mockSparqlQuery.mock.calls.map(([q]) => q as string);
      const factsQueries = queries.filter(isCaseLawFactsQuery);
      expect(factsQueries).toHaveLength(1);
      expect(
        [...(factsQueries[0] ?? '').matchAll(/BIND\("(\w+)" AS \?fact\)/g)].map(([, f]) => f),
      ).toEqual(FACT_FIELDS);
    });

    it('lists no declared_void_by line for a ruling only appealed and confirmed', async () => {
      core = { title: literal('Intel v Commission'), date: literal('2022-01-26') };
      facts = INTEL_ROWS.filter((row) => row.fact?.value !== 'declared_void_by');
      const { result, text } = await call({
        celex_number: '62009TJ0286',
        content_mode: 'metadata_only',
      });

      expect(result).not.toHaveProperty('declared_void_by');
      expect(result.confirmed_by).toEqual(['62022CJ0240']);
      expect(text).not.toContain('Declared void');
      expect(text).toContain('## 62009TJ0286 — Intel v Commission\n\n**Date:** 2022-01-26');
    });
  });

  describe('outline', () => {
    const OUTLINE = [
      ...GOOGLE_SPAIN_HEADINGS.map((label, i) => ({
        kind: 'heading',
        number: String(i + 1),
        label,
      })),
      { kind: 'operative_part', number: '', label: 'Operative part' },
    ];

    it.each(['html', 'markdown', 'xml'])(
      'lists the headings and the operative part of 62012CJ0131 in %s',
      async (format) => {
        const { result, text } = await call({ celex_number: '62012CJ0131', format, outline: true });
        expect(result.outline).toMatchObject(OUTLINE);
        expect(result.structure_detected).toBe(true);
        expect(text).toContain('] Legal context');
        expect(text).toMatch(
          /\[heading 4\] Costs\n- `offset \d+` — \[operative_part\] Operative part/,
        );
      },
    );

    it.each([
      [
        'FR',
        [
          'Le cadre juridique',
          'Le litige au principal et les questions préjudicielles',
          'Sur les questions préjudicielles',
          'Sur les dépens',
        ],
        'Par ces motifs, la Cour (grande chambre) dit pour droit:',
      ],
      [
        'DE',
        [
          'Rechtlicher Rahmen',
          'Ausgangsverfahren und Vorlagefragen',
          'Zu den Vorlagefragen',
          'Kosten',
        ],
        'Aus diesen Gründen hat der Gerichtshof (Große Kammer) für Recht erkannt:',
      ],
    ])(
      'reads the %s body in its own words, in html and Markdown',
      async (language, labels, ruling) => {
        for (const format of ['html', 'markdown']) {
          const { result } = await call({
            celex_number: '62012CJ0131',
            language,
            format,
            outline: true,
          });
          expect(result.language).toBe(language);
          expect(result.outline?.map((h) => h.label)).toEqual([...labels, 'Operative part']);
        }
        const { result } = await call({
          celex_number: '62012CJ0131',
          language,
          format: 'markdown',
          select: { operative_part: true },
        });
        expect(result.content?.startsWith(ruling)).toBe(true);
      },
    );

    it('lists an order’s operative part alone', async () => {
      const { result } = await call({ celex_number: '62023CO0141', outline: true });
      expect(result.outline).toMatchObject([{ kind: 'operative_part', label: 'Operative part' }]);
      const { result: ruling } = await call({
        celex_number: '62023CO0141',
        select: { operative_part: true },
      });
      expect(ruling.content).toMatch(
        /^<P class="C41DispositifIntroduction">On those grounds, the Vice-President of the Court of Justice hereby orders:/,
      );
    });

    it('gives an AG opinion its headings and no operative part', async () => {
      const { result } = await call({
        celex_number: '62023CC0135',
        format: 'markdown',
        outline: true,
      });
      expect(result.outline?.map((h) => h.label)).toEqual([
        'Introduction',
        'Legal context',
        'Facts, procedure and question referred for a preliminary ruling',
        'Analysis',
        'Conclusion',
      ]);
    });

    it('places the legacy operative part at its section, not its contents link', async () => {
      const { result } = await call({ celex_number: '61962CJ0026', outline: true });
      const operative = result.outline?.at(-1);
      expect(operative?.kind).toBe('operative_part');
      expect(LEGACY_JUDGMENT.slice(operative!.offset)).toMatch(/^<a name="DI"\/><h2>/);
    });

    it('says so in the text channel when a case-law body carries no structure', async () => {
      const { result, text } = await call({ celex_number: '62024CJ0001', outline: true });
      expect(result.outline).toEqual([]);
      expect(result.structure_detected).toBe(false);
      expect(text).toContain('*No section headings or operative part detected in the');
      expect(text).not.toContain('No act structure detected');
    });
  });

  describe('select', () => {
    it('returns the ruling without the costs paragraph, on both surfaces', async () => {
      const { result, text } = await call({
        celex_number: '62012CJ0131',
        select: { operative_part: true },
      });
      expect(result.selection).toEqual({
        requested: ['Operative part'],
        matched: ['Operative part'],
        missed: [],
      });
      expect(result.content).toContain('On those grounds, the Court (Grand Chamber) hereby rules:');
      expect(result.content).not.toContain('Since these proceedings');
      expect(result.selected_sections?.[0]).toMatchObject({ label: 'Operative part' });
      expect(text).toContain('Returned: Operative part.');
    });

    it('ends a headed section before the next heading, in Markdown', async () => {
      const { result } = await call({
        celex_number: '62012CJ0131',
        format: 'markdown',
        select: { headings: '2' },
      });
      expect(result.selection).toEqual({
        requested: ['Heading 2'],
        matched: [GOOGLE_SPAIN_HEADINGS[1]],
        missed: [],
      });
      expect(result.content?.startsWith(GOOGLE_SPAIN_HEADINGS[1]!)).toBe(true);
      expect(result.content).not.toContain('Consideration of the questions referred');
    });

    it('reports a missed case-law section in the document’s terms', async () => {
      const { result, text } = await call({
        celex_number: '62023CC0135',
        select: { headings: '9', operative_part: true },
      });
      expect(result.selection?.missed).toEqual(['Heading 9', 'Operative part']);
      expect(text).toContain(
        'Not found: Heading 9, Operative part — no such section in this document',
      );
    });

    it('leaves an act’s selection as it was', async () => {
      const { result, text } = await call({
        celex_number: '32024R1689',
        select: { articles: '1', headings: '1', operative_part: true },
      });
      expect(result.selection).toEqual({
        requested: ['Article 1', 'Heading 1', 'Operative part'],
        matched: ['Article 1'],
        missed: ['Heading 1', 'Operative part'],
      });
      expect(text).toContain('no such section in this act');
    });

    it('selects numbered paragraphs in html, markdown, and Formex xml, on both surfaces (#280)', async () => {
      for (const format of ['html', 'markdown', 'xml'] as const) {
        const { result, text } = await call({
          celex_number: '62012CJ0131',
          format,
          select: { paragraphs: '14,100' },
        });
        expect(result.structure_detected).toBe(true);
        expect(result.selection).toEqual({
          requested: ['Paragraph 14', 'Paragraph 100'],
          matched: ['Paragraph 14', 'Paragraph 100'],
          missed: [],
        });
        expect(result.selected_sections).toHaveLength(2);
        expect(result.content).toContain('Costeja González');
        expect(result.content).toContain('Since these proceedings');
        expect(result.content).not.toContain('On those grounds');
        expect(text).toContain('Returned: Paragraph 14, Paragraph 100.');
      }
    });

    it('reports explanatory notice when select.paragraphs runs on legislation or unanchored case law (#280)', async () => {
      const actCall = await runToolContract(eurlex_get_document, {
        celex_number: '32024R1689',
        select: { paragraphs: '1' },
      });
      const actText = actCall.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      const actSc = actCall.structuredContent as {
        selection?: { missed: string[] };
        notice?: string;
      };
      expect(actSc.selection?.missed).toEqual(['Paragraph 1']);
      expect(actSc.notice).toMatch(/case law/i);
      expect(actText).toMatch(/case law/i);

      const unanchoredCall = await runToolContract(eurlex_get_document, {
        celex_number: '61962CJ0026',
        select: { paragraphs: '1' },
      });
      const unanchoredText = unanchoredCall.content
        .map((b) => (b as { text?: string }).text ?? '')
        .join('\n');
      const unanchoredSc = unanchoredCall.structuredContent as {
        selection?: { missed: string[] };
        notice?: string;
      };
      expect(unanchoredSc.selection?.missed).toEqual(['Paragraph 1']);
      expect(unanchoredSc.notice).toMatch(/no numbered paragraph/i);
      expect(unanchoredText).toMatch(/no numbered paragraph/i);

      const unanchoredXml = await runToolContract(eurlex_get_document, {
        celex_number: '61962CJ0026',
        format: 'xml',
        select: { paragraphs: '1' },
      });
      const xmlText = unanchoredXml.content
        .map((b) => (b as { text?: string }).text ?? '')
        .join('\n');
      const xmlSc = unanchoredXml.structuredContent as {
        selection?: { missed: string[] };
        notice?: string;
      };
      expect(xmlSc.selection?.missed).toEqual(['Paragraph 1']);
      expect(xmlSc.notice).toContain('no numbered paragraph elements');
      expect(xmlText).toContain('no numbered paragraph elements');
    });

    it('reports structure_detected true for select.paragraphs on a heading-less anchored opinion, stops before footnotes, and keeps outline [] (#280)', async () => {
      const outlineCall = await call({ celex_number: '62021CC0340', outline: true });
      expect(outlineCall.result.outline).toEqual([]);
      expect(outlineCall.result.structure_detected).toBe(false);

      // Selecting headings still reports structure_detected: false on a heading-less opinion.
      const headingOnly = await call({ celex_number: '62021CC0340', select: { headings: '1' } });
      expect(headingOnly.result.structure_detected).toBe(false);

      for (const format of ['html', 'markdown'] as const) {
        // Call twice for markdown to verify cached paragraphs + footnote boundaries.
        const rounds = format === 'markdown' ? 2 : 1;
        for (let r = 0; r < rounds; r++) {
          const { result, text } = await call({
            celex_number: '62021CC0340',
            format,
            select: { paragraphs: '84' },
          });
          expect(result.structure_detected).toBe(true);
          expect(result.selection).toEqual({
            requested: ['Paragraph 84'],
            matched: ['Paragraph 84'],
            missed: [],
          });
          expect(result.content).toContain('I propose that the Court answer');
          expect(result.content).not.toContain('Original language: Italian');
          expect(result.content).not.toContain('Footnote body excluded');
          expect(text).toContain('Returned: Paragraph 84.');
        }
      }
    });

    it('selects Word-export <A NAME="pointN"> and Formex <NP.ECR> paragraphs and accepts aliases/arrays/strings (#280)', async () => {
      const wordHtml = await call({ celex_number: '62023CO0141', select: { paragraphs: '1' } });
      expect(wordHtml.result.content).toMatch(/^<P class="C01PointnumeroteAltN">/);
      expect(wordHtml.result.content).toContain('order the suspension of operation');

      const wordMd = await call({
        celex_number: '62023CO0141',
        format: 'markdown',
        select: 'Paragraph 1',
      });
      expect(wordMd.result.selection?.matched).toEqual(['Paragraph 1']);
      expect(wordMd.result.content).toContain('Telefónica de España');

      const modernXml = await call({
        celex_number: '62019CJ0311',
        format: 'xml',
        select: { paragraphs: [1, 36] },
      });
      expect(modernXml.result.selection?.matched).toEqual(['Paragraph 1', 'Paragraph 36']);
      expect(modernXml.result.content).toContain('Article 56 TFEU');
      expect(modernXml.result.content).not.toContain('On those grounds');

      for (const select of [
        { paragraph: '14' },
        { Paragraphs: [14] },
        { paragraphs: 14 },
        'Paragraph 14',
        ['Paragraph 14'],
        '["Paragraph 14"]',
      ]) {
        const res = await call({ celex_number: '62012CJ0131', format: 'markdown', select });
        expect(res.result.selection?.matched).toEqual(['Paragraph 14']);
      }
    });

    it('handles out-of-range, inverted, and oversized paragraph ranges safely with notice (#280)', async () => {
      const compound = await runToolContract(eurlex_get_document, {
        celex_number: '62012CJ0131',
        select: ['Headings 1 to 2', 'Paragraphs 14 and 100'],
      });
      expect(compound.structuredContent).toMatchObject({
        selection: {
          missed: [],
          matched: expect.arrayContaining(['Legal context', 'Paragraph 14', 'Paragraph 100']),
        },
      });
      expect(compound.content).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ text: expect.stringContaining('Costeja González') }),
        ]),
      );
      const outOfRange = await runToolContract(eurlex_get_document, {
        celex_number: '62012CJ0131',
        select: { paragraphs: '999' },
      });
      const oorSc = outOfRange.structuredContent as {
        structure_detected?: boolean;
        selection?: { matched: string[]; missed: string[] };
        notice?: string;
      };
      expect(oorSc.structure_detected).toBe(true);
      expect(oorSc.selection).toEqual({
        requested: ['Paragraph 999'],
        matched: [],
        missed: ['Paragraph 999'],
      });
      expect(oorSc.notice).toBeUndefined();

      const badRanges = await runToolContract(eurlex_get_document, {
        celex_number: '62012CJ0131',
        select: { paragraphs: '16-14, 1-999999' },
      });
      const badText = badRanges.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      const badSc = badRanges.structuredContent as {
        selection?: { matched: string[]; missed: string[] };
        notice?: string;
      };
      expect(badSc.selection).toEqual({
        requested: ['Paragraph 16-14', 'Paragraph 1-999999'],
        matched: [],
        missed: ['Paragraph 16-14', 'Paragraph 1-999999'],
      });
      expect(badSc.notice).toMatch(/ascending positive integers/i);
      expect(badText).toMatch(/ascending positive integers/i);
    });

    it('treats blank or comma-only select.paragraphs beside another selector as unrequested (#280)', async () => {
      for (const paragraphs of ['   ', ',']) {
        const res = await runToolContract(eurlex_get_document, {
          celex_number: '62021CC0340',
          select: { headings: '1', paragraphs },
        });
        const sc = res.structuredContent as {
          structure_detected?: boolean;
          selection?: { requested: string[]; matched: string[]; missed: string[] };
          notice?: string;
        };
        expect(sc.structure_detected).toBe(false);
        expect(sc.selection).toEqual({
          requested: ['Heading 1'],
          matched: [],
          missed: ['Heading 1'],
        });
        expect(sc.notice).toBeUndefined();
      }
    });

    it('outlines and selects C21Titrenumerote1 Word-export headings in html and markdown without paragraph spillover (#285)', async () => {
      const expected = [
        'I. Background to the dispute and events subsequent to the lodging of the action',
        'II. Forms of order sought',
        'III. Law',
        'IV. Costs',
        'Operative part',
      ];
      for (const format of ['html', 'markdown'] as const) {
        const outlined = await call({ celex_number: '62023TJ0297', format, outline: true });
        expect(outlined.result.structure_detected).toBe(true);
        expect(outlined.result.outline?.map((h) => h.label)).toEqual(expected);
        for (const label of expected) expect(outlined.text).toContain(label);

        const heading2 = await call({
          celex_number: '62023TJ0297',
          format,
          select: { headings: '2' },
        });
        expect(heading2.result.selection).toEqual({
          requested: ['Heading 2'],
          matched: ['II. Forms of order sought'],
          missed: [],
        });
        expect(heading2.result.content).toContain('Forms of order sought');
        expect(heading2.text).toContain('Returned: II. Forms of order sought.');

        const p32 = await call({
          celex_number: '62023TJ0297',
          format,
          select: { paragraphs: '32' },
        });
        expect(p32.result.selection?.matched).toEqual(['Paragraph 32']);
        expect(p32.result.content).not.toContain('Forms of order sought');
      }
    });

    it('outlines and selects outside-table Roman coj-normal headings in html and markdown without captions or paragraph spillover (#285)', async () => {
      const expected = [
        'I. Legal framework',
        'II. Facts, main proceedings and questions referred for a preliminary ruling',
        'III. Legal analysis',
        'IV. Conclusion',
      ];
      for (const format of ['html', 'markdown'] as const) {
        const outlined = await call({ celex_number: '62023CC0427', format, outline: true });
        expect(outlined.result.structure_detected).toBe(true);
        expect(outlined.result.outline?.map((h) => h.label)).toEqual(expected);
        for (const label of expected) expect(outlined.text).toContain(label);
        expect(outlined.text).not.toContain('Case C');
        expect(outlined.text).not.toContain('Preliminary observations');

        const heading2 = await call({
          celex_number: '62023CC0427',
          format,
          select: { headings: '2' },
        });
        expect(heading2.result.selection).toEqual({
          requested: ['Heading 2'],
          matched: [expected[1]],
          missed: [],
        });
        expect(heading2.result.content).toContain('unauthorised access');
        expect(heading2.text).toContain(`Returned: ${expected[1]}.`);

        const p5 = await call({
          celex_number: '62023CC0427',
          format,
          select: { paragraphs: '5' },
        });
        expect(p5.result.selection?.matched).toEqual(['Paragraph 5']);
        expect(p5.result.content).not.toContain('Facts, main proceedings');

        const p84 = await call({
          celex_number: '62023CC0427',
          format,
          select: { paragraphs: '84' },
        });
        expect(p84.result.selection?.matched).toEqual(['Paragraph 84']);
        expect(p84.result.content).not.toContain('Original language: Italian');
      }
    });
  });
});
