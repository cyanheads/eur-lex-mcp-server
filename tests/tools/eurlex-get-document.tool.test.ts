/**
 * @fileoverview Tests for eurlex_get_document tool.
 * @module tests/tools/eurlex-get-document.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import {
  JsonRpcErrorCode,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eurlex_get_document } from '@/mcp-server/tools/definitions/eurlex-get-document.tool.js';
import {
  parseActStructure,
  readActStructure,
  readDocumentStructure,
} from '@/services/eurlex-content/act-structure.js';
import { EURLEX_LANGUAGES } from '@/services/eurlex-content/eurlex-content-service.js';
import { convertBody } from '@/services/eurlex-content/html-to-markdown.js';
import {
  ACTS,
  encodedComment,
  fakeConsolidationCellar,
  isConsolidationLookup,
  isDateAmendmentsQuery,
  isProcedureLookup,
  WORK,
} from '../fixtures/cellar-consolidations.js';
import {
  addressedWorks,
  agentRows,
  CELLAR,
  canonicalWork,
  celexWorkRows,
  fixtureWork,
  isResolutionQuery,
  resolutionRows,
} from '../fixtures/cellar-works.js';
import {
  AI_ACT_ANNEX_HTML,
  AI_ACT_FORMEX,
  DIRECTIVE_FORMEX,
  DIRECTIVE_OJ_HTML,
  DRONES_CONSOLIDATED_FORMEX,
  DRONES_CONSOLIDATED_HTML,
  GDPR_ARTICLE_99_DE,
  GDPR_ARTICLE_99_EN,
  GDPR_ARTICLE_99_ET,
  GDPR_ARTICLE_99_FI,
  GDPR_ARTICLE_99_LV,
  GDPR_CONSOLIDATED_HTML,
  WHISTLEBLOWER_CONSOLIDATED_HTML,
} from '../fixtures/eurlex-act-boundaries.js';
import { AI_ACT_HEADINGS, actHtml } from '../fixtures/eurlex-act-headings.js';
import { AMENDING_FORMEX, AMENDING_HTML } from '../fixtures/eurlex-amending-act.js';
import { CONSOLIDATED_ACT_HTML } from '../fixtures/eurlex-consolidated-act.js';
import { LEGACY_ACT_HTML, LEGACY_TWO_CHAPTER_ACT_HTML } from '../fixtures/eurlex-legacy-act.js';
import { readCommonMark, readCommonMarkTarget } from '../helpers/commonmark.js';
import { expectLinearReads, SYNC_CPU_TEST_TIMEOUT_MS } from '../helpers/cpu-time.js';
import { htmlToMarkdown } from '../helpers/markdown.js';
import { queryRoles, roles } from '../helpers/query-roles.js';

// --- Service mocks ---
const mockSparqlQuery = vi.fn();
const mockFetchContent = vi.fn();
const mockFetchIdentifiersNotice = vi.fn();
const mockFetchIdentifiersNoticeByWorkUri = vi.fn();

vi.mock('@/services/cellar-sparql/cellar-sparql-service.js', () => ({
  getCellarSparqlService: () => ({ query: mockSparqlQuery }),
  CellarSparqlService: {
    bindingValue: (binding: Record<string, { value?: string }> | undefined, field: string) =>
      binding?.[field]?.value,
    parseBoolean: (lexical: string | undefined) =>
      lexical === 'true' || lexical === '1'
        ? true
        : lexical === 'false' || lexical === '0'
          ? false
          : undefined,
  },
}));

vi.mock('@/services/eurlex-content/eurlex-content-service.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getEurLexContentService: () => ({
    fetchContent: mockFetchContent,
    fetchIdentifiersNotice: mockFetchIdentifiersNotice,
    fetchIdentifiersNoticeByWorkUri: mockFetchIdentifiersNoticeByWorkUri,
  }),
}));

/** The queries a metadata read of a legislative CELEX sends (#109, #173, #180, #188, #242). */
const METADATA_ROLES = roles(
  'resolution',
  'consolidation',
  'core',
  'citation',
  'agents',
  'legal_basis',
  'eurovoc',
  'procedures',
  'date_amendments',
  'corrigenda',
);

/** Build a metadata binding for a document. */
function makeMetaBinding(opts: {
  celex: string;
  workUri?: string;
  type?: string;
  date?: string;
  title?: string;
  inForce?: string;
  author?: string;
  legalBasis?: string;
  eurovoc?: string;
  ownCelex?: string | null;
}): Record<string, { type: string; value: string }> {
  const b: Record<string, { type: string; value: string }> = {
    celexNumber: { type: 'literal', value: opts.celex },
    work: {
      type: 'uri',
      value: opts.workUri ?? `http://publications.europa.eu/resource/cellar/${opts.celex}`,
    },
  };
  if (opts.ownCelex !== null) {
    b.ownCelex = { type: 'literal', value: opts.ownCelex ?? opts.celex };
  }
  if (opts.type) b.type = { type: 'uri', value: opts.type };
  if (opts.date) b.date = { type: 'literal', value: opts.date };
  if (opts.title) b.title = { type: 'literal', value: opts.title };
  if (opts.inForce !== undefined) b.inForce = { type: 'literal', value: opts.inForce };
  if (opts.author) b.author = { type: 'uri', value: opts.author };
  if (opts.legalBasis) b.legalBasis = { type: 'uri', value: opts.legalBasis };
  if (opts.eurovoc) b.eurovoc = { type: 'uri', value: opts.eurovoc };
  return b;
}

describe('eurlex_get_document', () => {
  beforeEach(() => {
    mockSparqlQuery.mockReset();
    mockFetchContent.mockReset();
    mockFetchIdentifiersNotice.mockReset();
    mockFetchIdentifiersNotice.mockResolvedValue({ kind: 'not_found' });
    mockFetchIdentifiersNoticeByWorkUri.mockReset();
    mockFetchIdentifiersNoticeByWorkUri.mockResolvedValue({ kind: 'not_found' });
  });

  // --- Happy path: full metadata + content ---

  it.each([
    { offset: 9999 },
    { find: 'ordinary', max_matches: 1 },
    { outline: true },
    { select: { articles: '99' } },
    { limit: 5 },
    { content_mode: 'full' },
  ])('discloses source omissions independently of the view %j', async (view) => {
    mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32000L0060' })]);
    mockFetchContent.mockResolvedValue({
      content: 'ordinary text '.repeat(20),
      contentAvailable: true,
      language: 'EN',
      format: 'markdown',
      contentOmissions: { tables: 32 },
    });
    const ctx = createMockContext({ errors: eurlex_get_document.errors });
    const result = await eurlex_get_document.handler(
      eurlex_get_document.input.parse({ celex_number: '32000L0060', format: 'markdown', ...view }),
      ctx,
    );
    expect(result).toMatchObject({
      content_status: 'available',
      content_omissions: { tables: 32 },
    });
    expect(getEnrichment(ctx).notice).toContain('The source body omits 32 table(s)');
    expect(eurlex_get_document.format!(result)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: expect.stringContaining('32 table') }),
      ]),
    );
  });

  it('returns lexical national-measure citations in metadata-only calls for the served work', async () => {
    const values = {
      journal: 'Landesgesetzblatt (Länder)',
      number: '3',
      pages: '00052-00074',
      publication_date: '2006-02-14',
      notification_date: '2006-02-21',
    };
    mockSparqlQuery.mockImplementation(async (query: string) => {
      if (query.includes('measure_national_implementing_name_official_journal')) {
        expect(query).toContain(
          '<http://publications.europa.eu/resource/cellar/f364d52d-bb0b-48c4-94a1-c43970ab278f> ?predicate ?rawValue .',
        );
        return Object.entries(values).map(([field, value]) => ({
          field: { type: 'literal', value: field },
          value: { type: 'literal', value },
        }));
      }
      return [
        makeMetaBinding({
          celex: '72000L0060DEU_128773',
          workUri:
            'http://publications.europa.eu/resource/cellar/f364d52d-bb0b-48c4-94a1-c43970ab278f',
          date: '2006-02-13',
        }),
      ];
    });
    const input = eurlex_get_document.input.parse({
      celex_number: '72000L0060DEU_128773',
      content_mode: 'metadata_only',
    });
    const result = await eurlex_get_document.handler(
      input,
      createMockContext({ errors: eurlex_get_document.errors }),
    );
    expect(result).toMatchObject({
      date: '2006-02-13',
      national_measure: {
        journal: 'Landesgesetzblatt (Länder)',
        number: '3',
        pages: '00052-00074',
        publication_date: '2006-02-14',
        notification_date: '2006-02-21',
      },
      content_status: 'not_requested',
    });
    expect(mockFetchContent).not.toHaveBeenCalled();
    const text = (eurlex_get_document.format!(result)[0] as { text: string }).text;
    expect(text).toContain('**National official journal:** Landesgesetzblatt (Länder)');
    expect(text).toContain('**Journal number:** 3');
    expect(text).toContain('**Journal pages:** 00052-00074');
    expect(text).toContain('**Journal publication date:** 2006-02-14');
    expect(text).toContain('**Notification date:** 2006-02-21');
  });

  it('reads CELLAR’s undated placeholder on a national measure as no date, its journal dates included, on both surfaces (#184)', async () => {
    const citation = {
      journal: 'Moniteur belge',
      publication_date: '1001-01-01',
      notification_date: '1999-03-01',
    };
    mockSparqlQuery.mockImplementation(async (query: string) =>
      query.includes('measure_national_implementing_name_official_journal')
        ? Object.entries(citation).map(([field, value]) => ({
            field: { type: 'literal', value: field },
            value: { type: 'literal', value },
          }))
        : [makeMetaBinding({ celex: '71995L0046BEL_101325', title: 'Loi', date: '1001-01-01' })],
    );

    const response = await runToolContract(eurlex_get_document, {
      celex_number: '71995L0046BEL_101325',
      content_mode: 'metadata_only',
    });

    expect(response.isError).toBeFalsy();
    const structured = eurlex_get_document.output.parse(response.structuredContent);
    expect(structured).toMatchObject({ celex_number: '71995L0046BEL_101325', title: 'Loi' });
    expect(structured).not.toHaveProperty('date');
    expect(structured.national_measure).toEqual({
      journal: 'Moniteur belge',
      notification_date: '1999-03-01',
    });
    const text = response.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text).toContain('Loi');
    expect(text).toContain('**Notification date:** 1999-03-01');
    expect(text).not.toContain('**Date:**');
    expect(text).not.toContain('**Journal publication date:**');
    expect(text).not.toContain('1001-01-01');
  });

  it('mirrors sparse national citations and unavailable-body gazette guidance on the wire', async () => {
    mockSparqlQuery.mockImplementation(async (query: string) => {
      if (query.includes('measure_national_implementing_name_official_journal')) {
        expect(query).toContain(
          '<http://publications.europa.eu/resource/cellar/72000L0060DEU_128773>',
        );
        return [
          {
            field: { type: 'literal', value: 'journal' },
            value: { type: 'literal', value: 'Landesgesetzblatt (Länder)' },
          },
        ];
      }
      return [makeMetaBinding({ celex: '72000L0060DEU_128773' })];
    });
    mockFetchContent.mockResolvedValue({
      content: '',
      contentAvailable: false,
      language: 'EN',
      format: 'html',
      unavailabilityReason: 'no_representation',
    });
    const response = await runToolContract(eurlex_get_document, {
      celex_number: '72000L0060DEU_128773',
    });
    expect(response.isError).toBeFalsy();
    expect(response.structuredContent).toMatchObject({
      national_measure: { journal: 'Landesgesetzblatt (Länder)' },
      content_status: 'unavailable',
      content_unavailability_reason: 'no_representation',
      notice: expect.stringContaining('Retrieve this national measure'),
    });
    const text = response.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text).toContain('Landesgesetzblatt (Länder)');
    expect(text).toContain('Notification does not establish complete transposition.');
    expect(text).toContain('no_representation');
    expect(response.structuredContent).not.toHaveProperty('national_measure.url');
    expect(response.structuredContent).not.toHaveProperty('national_measure.pages');
  });

  it('omits citation objects without facts and never queries non-measure citation predicates', async () => {
    mockSparqlQuery.mockImplementation(async (query: string) =>
      query.includes('measure_national_implementing_name_official_journal')
        ? []
        : [makeMetaBinding({ celex: '72000L0060DEU_128773' })],
    );
    const sparse = await runToolContract(eurlex_get_document, {
      celex_number: '72000L0060DEU_128773',
      content_mode: 'metadata_only',
    });
    expect(sparse.structuredContent).not.toHaveProperty('national_measure');
    mockSparqlQuery.mockClear();
    await runToolContract(eurlex_get_document, {
      celex_number: '32016R0679',
      content_mode: 'metadata_only',
    });
    expect(
      mockSparqlQuery.mock.calls.some(([query]) =>
        query.includes('measure_national_implementing_name_official_journal'),
      ),
    ).toBe(false);
    expect(mockFetchContent).not.toHaveBeenCalled();
  });

  it('a national measure lists its untyped date of effect, with no ELI or OJ reference, beside its citation (#169)', async () => {
    const lit = (value: string) => ({ type: 'literal', value });
    mockSparqlQuery.mockImplementation(async (query: string) => {
      if (query.includes('measure_national_implementing_name_official_journal')) {
        return [{ field: lit('journal'), value: lit('Landesgesetzblatt (Länder)') }];
      }
      return [
        {
          ...makeMetaBinding({ celex: '72000L0060DEU_128773' }),
          // The aggregates CELLAR returns for this work (2026-10-24).
          datesOfEffect: lit('2006-02-15|'),
          transposition: lit(''),
          ojIssue: lit('|||'),
          ojAct: lit('|||'),
          ojEnglishPages: lit('|'),
        },
      ];
    });
    const response = await runToolContract(eurlex_get_document, {
      celex_number: '72000L0060DEU_128773',
      content_mode: 'metadata_only',
    });
    const structured = eurlex_get_document.output.parse(response.structuredContent);
    expect(structured.dates_of_effect).toEqual([{ date: '2006-02-15' }]);
    expect(structured).not.toHaveProperty('eli');
    expect(structured).not.toHaveProperty('oj_reference');
    expect(structured.national_measure).toEqual({ journal: 'Landesgesetzblatt (Länder)' });
    const text = response.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text).toContain('**Dates of effect:** 2006-02-15');
    expect(text).toContain('**National official journal:** Landesgesetzblatt (Länder)');
  });

  it('composes omission notices with fallback and paging and preserves verified PDF links on both surfaces', async () => {
    mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32000L0060' })]);
    const url = 'http://publications.europa.eu/resource/cellar/example.0004.02/DOC_1';
    mockFetchContent.mockResolvedValue({
      content: 'text '.repeat(25),
      contentAvailable: true,
      language: 'EN',
      languageFallback: 'Requested language FR unavailable; returned English content.',
      format: 'markdown',
      contentOmissions: { tables: 32 },
      alternativeRepresentations: [{ format: 'pdf', language: 'EN', url }],
    });
    const response = await runToolContract(eurlex_get_document, {
      celex_number: '32000L0060',
      language: 'FR',
      format: 'markdown',
      limit: 5,
    });
    expect(response.structuredContent).toMatchObject({
      content: 'text ',
      has_more: true,
      content_omissions: { tables: 32 },
      requested_language: 'FR',
      alternative_representations: [{ format: 'pdf', language: 'EN', url }],
      notice: expect.stringContaining('offset=5'),
    });
    expect((response.structuredContent as { notice: string }).notice).toContain('32 table');
    const text = response.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text).toContain('32 table');
    // The link renders through markdownLink and parses back to the same URL.
    const linkLine = text.split('\n').find((l) => l.startsWith('**Alternative representation:** '));
    expect(linkLine).toBe(`**Alternative representation:** [pdf (EN)](<${url}>)`);
    expect(
      readCommonMarkTarget((linkLine as string).slice('**Alternative representation:** '.length)),
    ).toEqual({ kind: 'link', text: 'pdf (EN)', title: null, url });
    expect(text).toContain('Requested language FR unavailable');
  });

  it('returns metadata and content for a valid CELEX number', async () => {
    const ctx = createMockContext({ errors: eurlex_get_document.errors });
    mockSparqlQuery.mockResolvedValue([
      makeMetaBinding({
        celex: '32016R0679',
        date: '2016-04-27',
        title: 'General Data Protection Regulation',
        type: 'http://publications.europa.eu/resource/authority/resource-type/REG',
        inForce: 'true',
      }),
    ]);
    mockFetchContent.mockResolvedValue({
      content: '<html>GDPR full text</html>',
      contentAvailable: true,
      format: 'html',
      language: 'EN',
    });

    const input = eurlex_get_document.input.parse({ celex_number: '32016R0679' });
    const result = await eurlex_get_document.handler(input, ctx);

    expect(result.celex_number).toBe('32016R0679');
    expect(result.title).toBe('General Data Protection Regulation');
    expect(result.date).toBe('2016-04-27');
    expect(result.in_force).toBe(true);
    expect(result.content_available).toBe(true);
    expect(result.content).toBe('<html>GDPR full text</html>');
    expect(result.language).toBe('EN');
    expect(result.content_format).toBe('html');
    // Default "paged" mode returns a small body whole, with the navigation floor populated.
    expect(result.content_mode).toBe('paged');
    expect(result.content_chars_total).toBe('<html>GDPR full text</html>'.length);
    expect(result.content_chars_returned).toBe('<html>GDPR full text</html>'.length);
    expect(result.content_offset).toBe(0);
    expect(result.has_more).toBe(false);
  });

  // --- #20: in_force parses CELLAR's xsd:boolean lexical "1"/"0" ---

  it('parses in_force=true from the xsd:boolean lexical "1" and renders it', async () => {
    const ctx = createMockContext({ errors: eurlex_get_document.errors });
    // CELLAR serializes cdm:resource_legal_in-force as the lexical "1", not "true".
    mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32016R0679', inForce: '1' })]);

    const input = eurlex_get_document.input.parse({
      celex_number: '32016R0679',
      content_mode: 'metadata_only',
    });
    const result = await eurlex_get_document.handler(input, ctx);

    expect(result.in_force).toBe(true);
    // The markdown formatter renders the parsed boolean downstream.
    const text = (eurlex_get_document.format!(result)[0] as { text: string }).text;
    expect(text).toContain('**In Force:** true');
  });

  it('parses in_force=false from the xsd:boolean lexical "0"', async () => {
    const ctx = createMockContext({ errors: eurlex_get_document.errors });
    mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32014L0000', inForce: '0' })]);

    const input = eurlex_get_document.input.parse({
      celex_number: '32014L0000',
      content_mode: 'metadata_only',
    });
    const result = await eurlex_get_document.handler(input, ctx);

    expect(result.in_force).toBe(false);
  });

  describe('legal_basis and eurovoc_subjects resolve inline (#67)', () => {
    const core = makeMetaBinding({ celex: '32016R0679' });
    const LB = 'http://publications.europa.eu/resource/cellar/fc797fa2-af0e-4cbd-8e74-5ed41139e4dc';
    /** Route each dimension query to its own rows, as the live service would. */
    const routeQueries = (rows: {
      legalBasis?: Record<string, { type: string; value: string }>[];
      eurovoc?: Record<string, { type: string; value: string }>[];
    }) =>
      mockSparqlQuery.mockImplementation(async (sparql: string) => {
        if (isResolutionQuery(sparql)) return resolutionRows(sparql);
        if (sparql.includes('cdm:resource_legal_based_on_resource_legal'))
          return rows.legalBasis ?? [];
        if (sparql.includes('cdm:work_is_about_concept_eurovoc')) return rows.eurovoc ?? [];
        if (sparql.includes('cdm:work_created_by_agent')) return [];
        return [core];
      });

    it('returns CELEX beside each legal basis URI and a label beside each concept, on both surfaces', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      routeQueries({
        legalBasis: [
          {
            legalBasis: { type: 'uri', value: LB },
            celex: { type: 'literal', value: '12012E016' },
          },
        ],
        eurovoc: [
          {
            eurovoc: { type: 'uri', value: 'http://eurovoc.europa.eu/5181' },
            label: { type: 'literal', value: 'data protection' },
          },
          {
            eurovoc: { type: 'uri', value: 'http://eurovoc.europa.eu/2828' },
            label: { type: 'literal', value: 'protection of privacy' },
          },
        ],
      });

      const input = eurlex_get_document.input.parse({
        celex_number: '32016R0679',
        content_mode: 'metadata_only',
      });
      const result = await eurlex_get_document.handler(input, ctx);

      expect(result.legal_basis).toEqual([{ work_uri: LB, celex_number: '12012E016' }]);
      expect(result.eurovoc_subjects).toEqual([
        { concept_uri: 'http://eurovoc.europa.eu/5181', label: 'data protection' },
        { concept_uri: 'http://eurovoc.europa.eu/2828', label: 'protection of privacy' },
      ]);

      const queries = mockSparqlQuery.mock.calls.map((c) => c[0] as string);
      const legalBasisQuery = queries.find((q) =>
        q.includes('cdm:resource_legal_based_on_resource_legal'),
      );
      expect(legalBasisQuery).toContain(
        'OPTIONAL { ?legalBasis cdm:resource_legal_id_celex ?celexValue . }',
      );
      expect(legalBasisQuery).toContain('GROUP BY ?legalBasis');
      const eurovocQuery = queries.find((q) => q.includes('cdm:work_is_about_concept_eurovoc'));
      expect(eurovocQuery).toContain('?eurovoc skos:prefLabel ?labelValue');
      expect(eurovocQuery).toContain('FILTER(LANG(?labelValue) = "en")');
      expect(eurovocQuery).toContain('GROUP BY ?eurovoc');

      const text = (eurlex_get_document.format!(result)[0] as { text: string }).text;
      expect(text).toContain(`**Legal Basis:** 12012E016 (${LB})`);
      expect(text).toContain('data protection (http://eurovoc.europa.eu/5181)');
      expect(text).toContain('protection of privacy (http://eurovoc.europa.eu/2828)');
    });

    it('keeps a URI whose CELEX or label is unbound and omits the optional property', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      routeQueries({
        legalBasis: [{ legalBasis: { type: 'uri', value: LB } }],
        eurovoc: [{ eurovoc: { type: 'uri', value: 'http://eurovoc.europa.eu/9999' } }],
      });

      const input = eurlex_get_document.input.parse({
        celex_number: '32016R0679',
        content_mode: 'metadata_only',
      });
      const result = await eurlex_get_document.handler(input, ctx);

      expect(result.legal_basis).toEqual([{ work_uri: LB }]);
      expect(result.legal_basis?.[0]).not.toHaveProperty('celex_number');
      expect(result.eurovoc_subjects).toEqual([{ concept_uri: 'http://eurovoc.europa.eu/9999' }]);
      expect(result.eurovoc_subjects?.[0]).not.toHaveProperty('label');

      const text = (eurlex_get_document.format!(result)[0] as { text: string }).text;
      expect(text).toContain(`**Legal Basis:** ${LB}`);
      expect(text).toContain('**EuroVoc Subjects:** http://eurovoc.europa.eu/9999');
    });

    it('omits both fields for a document with no legal basis and no subjects', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      routeQueries({});

      const input = eurlex_get_document.input.parse({
        celex_number: '12012E016',
        content_mode: 'metadata_only',
      });
      const result = await eurlex_get_document.handler(input, ctx);

      expect(result).not.toHaveProperty('legal_basis');
      expect(result).not.toHaveProperty('eurovoc_subjects');
      const text = (eurlex_get_document.format!(result)[0] as { text: string }).text;
      expect(text).not.toContain('**Legal Basis:**');
      expect(text).not.toContain('**EuroVoc Subjects:**');
    });

    it('filters EuroVoc labels by the requested language', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      routeQueries({});

      const input = eurlex_get_document.input.parse({
        celex_number: '32016R0679',
        language: 'fr',
        content_mode: 'metadata_only',
      });
      await eurlex_get_document.handler(input, ctx);

      const eurovocQuery = mockSparqlQuery.mock.calls
        .map((c) => c[0] as string)
        .find((q) => q.includes('cdm:work_is_about_concept_eurovoc'));
      expect(eurovocQuery).toContain('FILTER(LANG(?labelValue) = "fr")');
    });
  });

  it('aggregates legal_basis and eurovoc_subjects from multi-row result', async () => {
    const ctx = createMockContext({ errors: eurlex_get_document.errors });
    const base = makeMetaBinding({ celex: '32016R0679' });
    mockSparqlQuery.mockResolvedValue([
      {
        ...base,
        legalBasis: { type: 'uri', value: 'http://lb1' },
        eurovoc: { type: 'uri', value: 'http://ev1' },
      },
      {
        ...base,
        legalBasis: { type: 'uri', value: 'http://lb2' },
        eurovoc: { type: 'uri', value: 'http://ev2' },
      },
      // Duplicate — should be deduplicated
      {
        ...base,
        legalBasis: { type: 'uri', value: 'http://lb1' },
        eurovoc: { type: 'uri', value: 'http://ev1' },
      },
    ]);
    mockFetchContent.mockResolvedValue({
      content: '',
      contentAvailable: false,
      format: 'html',
      language: 'EN',
    });

    const input = eurlex_get_document.input.parse({ celex_number: '32016R0679' });
    const result = await eurlex_get_document.handler(input, ctx);

    expect(result.legal_basis).toEqual([{ work_uri: 'http://lb1' }, { work_uri: 'http://lb2' }]);
    expect(result.eurovoc_subjects).toEqual([
      { concept_uri: 'http://ev1' },
      { concept_uri: 'http://ev2' },
    ]);
  });

  it('includes language_fallback when content service reports fallback', async () => {
    const ctx = createMockContext({ errors: eurlex_get_document.errors });
    mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32016R0679' })]);
    mockFetchContent.mockResolvedValue({
      content: '<html>EN fallback</html>',
      contentAvailable: true,
      format: 'html',
      language: 'EN',
      languageFallback: 'Requested language FR unavailable; returned English content.',
    });

    const input = eurlex_get_document.input.parse({ celex_number: '32016R0679', language: 'FR' });
    const result = await eurlex_get_document.handler(input, ctx);

    expect(result.language_fallback).toContain('FR');
    expect(result.language).toBe('EN');
    expect(result.requested_language).toBe('FR');
    expect(result.content_status).toBe('available');

    const text = (eurlex_get_document.format!(result)[0] as { text: string }).text;
    expect(text).toContain('**Requested language:** FR');
    expect(text).toContain('**Effective content language:** EN');
    expect(text).toContain('**Content status:** available');
  });

  it('accepts every supported language case-insensitively and normalizes to uppercase', () => {
    for (const language of EURLEX_LANGUAGES) {
      expect(
        eurlex_get_document.input.parse({
          celex_number: '32016R0679',
          language: language.toLowerCase(),
        }).language,
      ).toBe(language);
    }
  });

  it.each(['ZZ', 'XYZ', 'e'])(
    'rejects unsupported language %s before the handler runs',
    (language) => {
      expect(() =>
        eurlex_get_document.input.parse({ celex_number: '32016R0679', language }),
      ).toThrow();
      expect(mockSparqlQuery).not.toHaveBeenCalled();
      expect(mockFetchContent).not.toHaveBeenCalled();
    },
  );

  it('advertises the case-insensitive supported-language constraint to MCP clients', () => {
    const schema = z.toJSONSchema(eurlex_get_document.input, { io: 'input' });
    const languageSchema = schema.properties?.language as { pattern?: string };

    expect(languageSchema.pattern).toBeDefined();
    const advertisedConstraint = new RegExp(languageSchema.pattern ?? '');
    expect(advertisedConstraint.test('eN')).toBe(true);
    expect(advertisedConstraint.test('Fr')).toBe(true);
    expect(advertisedConstraint.test('ZZ')).toBe(false);
    expect(advertisedConstraint.test('ENG')).toBe(false);
  });

  it('advertises only reachable document error reasons', () => {
    expect(eurlex_get_document.errors?.map((entry) => entry.reason)).toEqual([
      'invalid_find',
      'conflicting_find',
      'invalid_identifier_args',
      'not_found',
      'content_challenge',
      'sparql_error',
      'sparql_timeout',
      'sparql_unavailable',
      'request_too_large',
    ]);
  });

  it('surfaces sparql_unavailable recovery on wire without misfiring withTimeoutAlternative (#278)', async () => {
    mockSparqlQuery.mockRejectedValueOnce(
      serviceUnavailable('CELLAR SPARQL HTTP 502', { reason: 'sparql_unavailable', status: 502 }),
    );
    const result = await runToolContract(eurlex_get_document, {
      eli_uri: 'http://data.europa.eu/eli/reg/2016/679/oj',
    });

    expect(result.isError).toBe(true);
    const err = (
      result.structuredContent as {
        error: {
          code: number;
          data: { reason: string; status: number; retryable: boolean; recovery?: { hint: string } };
        };
      }
    ).error;
    const expectedRecovery = eurlex_get_document.errors?.find(
      (e) => e.reason === 'sparql_unavailable',
    )?.recovery;
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(err.data).toMatchObject({
      reason: 'sparql_unavailable',
      status: 502,
      retryable: true,
      recovery: { hint: expectedRecovery },
    });
    expect((result.content[0] as { text: string }).text).toContain(expectedRecovery ?? '');
  });

  it('returns content_available: false when content fetch fails', async () => {
    const ctx = createMockContext({ errors: eurlex_get_document.errors });
    mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32016R0679' })]);
    mockFetchContent.mockResolvedValue({
      content: '',
      contentAvailable: false,
      format: 'html',
      language: 'EN',
      unavailabilityReason: 'upstream_failure',
    });

    const input = eurlex_get_document.input.parse({ celex_number: '32016R0679' });
    const result = await eurlex_get_document.handler(input, ctx);

    expect(result.content_available).toBe(false);
    expect(result.content).toBeUndefined();
    expect(result.content_status).toBe('unavailable');
    expect(result.content_unavailability_reason).toBe('upstream_failure');

    const text = (eurlex_get_document.format!(result)[0] as { text: string }).text;
    expect(text).toContain('**Content status:** unavailable');
    expect(text).toContain('upstream_failure');
  });

  describe('an unavailable body, per reason (#108)', () => {
    const REASONS = ['no_representation', 'upstream_failure', 'multipart_incomplete'] as const;

    async function unavailable(
      reason: (typeof REASONS)[number],
      language: 'EN' | 'FR' = 'EN',
      format: 'html' | 'xml' = 'xml',
    ) {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32024R1689' })]);
      mockFetchContent.mockResolvedValue({
        content: '',
        contentAvailable: false,
        format,
        language,
        unavailabilityReason: reason,
      });
      const input = eurlex_get_document.input.parse({
        celex_number: '32024R1689',
        language,
        format,
      });
      const result = await eurlex_get_document.handler(input, ctx);
      const text = (eurlex_get_document.format!(result)[0] as { text: string }).text;
      return { result, closing: text.split('\n').at(-1) ?? '' };
    }

    it.each(REASONS)('keeps structuredContent to status and reason for %s', async (reason) => {
      const { result } = await unavailable(reason);
      expect(result).toMatchObject({
        content_available: false,
        content_status: 'unavailable',
        content_unavailability_reason: reason,
        content_format: 'xml',
        language: 'EN',
      });
      expect(result.content).toBeUndefined();
      expect(result.content_chars_total).toBeUndefined();
    });

    it('closes each reason with its own line, and only no_representation names the language', async () => {
      // Each case configures the same content service mock.
      const closings: string[] = [];
      for (const reason of REASONS) closings.push((await unavailable(reason)).closing);

      expect(new Set(closings).size).toBe(3);
      for (const closing of closings) expect(closing).toMatch(/^\*.+\*$/);
      const [none, failed, incomplete] = closings;
      expect(none).toMatch(/requested language/);
      expect(none).toContain('xml');
      expect(failed).not.toMatch(/language/i);
      expect(failed).toMatch(/retry/i);
      expect(incomplete).not.toMatch(/language/i);
      expect(incomplete).toMatch(/Formex/);
    });

    it('says no_representation covered the English fallback when another language was asked for', async () => {
      const english = (await unavailable('no_representation', 'EN', 'html')).closing;
      const french = (await unavailable('no_representation', 'FR', 'html')).closing;

      expect(english).not.toMatch(/English/);
      expect(french).toMatch(/requested language or in English/);
      expect(french).toContain('html');
    });
  });

  // --- Title traversal (issue #7) ---

  it('uses the expression-level title traversal, not the obsolete work_title pattern', async () => {
    const ctx = createMockContext({ errors: eurlex_get_document.errors });
    mockSparqlQuery.mockResolvedValue([
      makeMetaBinding({ celex: '32016R0679', title: 'General Data Protection Regulation' }),
    ]);
    mockFetchContent.mockResolvedValue({
      content: '',
      contentAvailable: false,
      format: 'html',
      language: 'EN',
    });

    const input = eurlex_get_document.input.parse({ celex_number: '32016R0679' });
    const result = await eurlex_get_document.handler(input, ctx);

    // Title from the English expression is surfaced.
    expect(result.title).toBe('General Data Protection Regulation');
    const sparql = mockSparqlQuery.mock.calls
      .map((c) => c[0] as string)
      .find((q) => q.includes('cdm:expression_title')) as string;
    expect(sparql).toContain('cdm:expression_belongs_to_work');
    expect(sparql).toContain('cdm:expression_title');
    // Obsolete work-level pattern must be gone.
    expect(sparql).not.toContain('cdm:work_title');
  });

  // --- Title in the served language (#133) ---

  describe('title in the served language (#133)', () => {
    const EN_TITLE = 'Regulation (EU) 2016/679 of the European Parliament and of the Council';
    const FR_TITLE = 'Règlement (UE) 2016/679 du Parlement européen et du Conseil';
    const literal = (value: string) => ({ type: 'literal', value });

    /** Answer the core query with the given titles and every other metadata query with nothing. */
    const routeTitles = (titles: { title?: string; languageTitle?: string }) =>
      mockSparqlQuery.mockImplementation(async (sparql: string) => {
        if (isResolutionQuery(sparql)) return resolutionRows(sparql);
        if (!sparql.includes('cdm:work_has_resource-type')) return [];
        return [
          {
            ...(titles.title ? { title: literal(titles.title) } : {}),
            ...(titles.languageTitle ? { languageTitle: literal(titles.languageTitle) } : {}),
          },
        ];
      });
    const titleQueries = () =>
      mockSparqlQuery.mock.calls
        .map((c) => c[0] as string)
        .filter((q) => q.includes('cdm:expression_title'));
    const getTitle = async (args: Record<string, unknown>) => {
      const result = await runToolContract(eurlex_get_document, {
        celex_number: '32016R0679',
        ...args,
      });
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      return { title: eurlex_get_document.output.parse(result.structuredContent).title, text };
    };

    it.each([
      ['fr', 'FRA'],
      ['de', 'DEU'],
      ['ga', 'GLE'],
    ])(
      'reads the %s expression title beside the English one, in the one core query',
      async (language, code) => {
        routeTitles({ title: EN_TITLE, languageTitle: FR_TITLE });
        const { title, text } = await getTitle({ language, content_mode: 'metadata_only' });

        expect(title).toBe(FR_TITLE);
        expect(text).toContain(`## 32016R0679 — ${FR_TITLE}`);
        const [query, ...others] = titleQueries();
        expect(others).toEqual([]);
        expect(query).toContain(
          `?languageExpr cdm:expression_uses_language <http://publications.europa.eu/resource/authority/language/${code}> .`,
        );
        expect(query).toContain('?languageExpr cdm:expression_title ?languageTitleValue .');
        expect(query).toContain('(MAX(STR(?languageTitleValue)) AS ?languageTitle)');
        expect(query).toContain('?expr cdm:expression_uses_language <');
      },
    );

    it('picks the served-language title deterministically, never by SAMPLE', async () => {
      routeTitles({ title: EN_TITLE, languageTitle: FR_TITLE });
      await getTitle({ language: 'fr', content_mode: 'metadata_only' });
      const [query] = titleQueries();
      // A work with several French titles yields the greatest one on every call.
      expect(query).toMatch(/\(MAX\(STR\(\?languageTitleValue\)\) AS \?languageTitle\)/);
      expect(query).not.toContain('SAMPLE(?languageTitleValue)');
      expect(query).toMatch(/GROUP BY \?date \?inForce/);
      expect(query).not.toMatch(/GROUP BY[^\n]*\?languageTitle/);
    });

    it('falls back to the English title when the requested language records none', async () => {
      routeTitles({ title: EN_TITLE });
      const { title } = await getTitle({ language: 'fr', content_mode: 'metadata_only' });
      expect(title).toBe(EN_TITLE);
    });

    it('titles the body served in the requested language with that language', async () => {
      routeTitles({ title: EN_TITLE, languageTitle: FR_TITLE });
      mockFetchContent.mockResolvedValue({
        content: '<html>Texte</html>',
        contentAvailable: true,
        format: 'html',
        language: 'FR',
      });
      const { title } = await getTitle({ language: 'fr' });
      expect(title).toBe(FR_TITLE);
    });

    it('titles a body that fell back to English in English', async () => {
      routeTitles({ title: EN_TITLE, languageTitle: FR_TITLE });
      mockFetchContent.mockResolvedValue({
        content: '<html>Text</html>',
        contentAvailable: true,
        format: 'html',
        language: 'EN',
        languageFallback: 'Requested language FR unavailable; returned English content.',
      });
      const { title } = await getTitle({ language: 'fr' });
      expect(title).toBe(EN_TITLE);
    });

    it('asks English for no second title', async () => {
      routeTitles({ title: EN_TITLE });
      const { title } = await getTitle({ content_mode: 'metadata_only' });
      expect(title).toBe(EN_TITLE);
      const [query] = titleQueries();
      expect(query).not.toContain('?languageExpr');
      expect(query).not.toContain('languageTitle');
    });
  });

  // --- #197: every type of the work, and a non-empty English title, in the core row ---

  describe('every type and the greatest English title in the core row (#197)', () => {
    const literal = (value: string) => ({ type: 'literal', value });
    const RESOURCE_TYPE = 'http://publications.europa.eu/resource/authority/resource-type/';

    /** Answer the core query with `core`, its one grouped row, and every other metadata query with nothing. */
    const routeCore = (core: Record<string, { type: string; value: string }>) =>
      mockSparqlQuery.mockImplementation(async (sparql: string) => {
        if (isResolutionQuery(sparql)) return resolutionRows(sparql);
        return sparql.includes('cdm:work_has_resource-type') ? [core] : [];
      });
    const coreQuery = () =>
      mockSparqlQuery.mock.calls
        .map((c) => c[0] as string)
        .find((q) => q.includes('cdm:work_has_resource-type')) as string;
    const getDocument = async (celex: string) => {
      const result = await runToolContract(eurlex_get_document, {
        celex_number: celex,
        content_mode: 'metadata_only',
      });
      expect(result.isError).toBeFalsy();
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      return { structured: eurlex_get_document.output.parse(result.structuredContent), text };
    };

    it('reports the one type of a single-typed work on both surfaces (characterization)', async () => {
      routeCore({ type: literal(`${RESOURCE_TYPE}REG`), date: literal('2016-04-27') });

      const { structured, text } = await getDocument('32016R0679');

      expect(structured.resource_type).toBe('Regulation');
      expect(readCommonMark(text).split('\n')).toContain('⟨strong⟩Type:⟨/strong⟩ Regulation');
    });

    it.each([
      ['32016R0679R(02)', ['CORRIGENDUM', 'REG'], 'Corrigendum, Regulation'],
      [
        '52020SC0084',
        ['EVL_SUM_EXE', 'SWD'],
        'Executive Summary of the Evaluation, Staff Working Document',
      ],
      [
        '32015B0367R(01)',
        ['BUDGET', 'BUDGET_SUPPL_AMEND', 'CORRIGENDUM'],
        'Budget, Corrigendum, Supplementary and Amending Budget',
      ],
      ['31980D1219', ['DEC', 'DEC_ENTSCHEID'], 'Decision'],
      ['32099R0001', ['NEW_TYPE_2099', 'REG'], 'NEW_TYPE_2099, Regulation'],
    ])(
      'labels every type CELLAR concatenates for %s, on both surfaces',
      async (celex, codes, label) => {
        routeCore({ type: literal(codes.map((code) => `${RESOURCE_TYPE}${code}`).join(' ')) });

        const { structured, text } = await getDocument(celex);

        expect(structured.resource_type).toBe(label);
        expect(readCommonMark(text).split('\n')).toContain(`⟨strong⟩Type:⟨/strong⟩ ${label}`);
      },
    );

    it('omits resource_type and title when the work records no type and only an empty title', async () => {
      routeCore({ type: literal(''), title: literal('') });

      const { structured, text } = await getDocument('32016R0679');

      expect(structured).not.toHaveProperty('resource_type');
      expect(structured).not.toHaveProperty('title');
      expect(text).not.toContain('**Type:**');
    });

    it('aggregates the types and the greatest English title into one row per date and in-force flag', async () => {
      routeCore({});
      await getDocument('32016R0679');

      const query = coreQuery();
      expect(query).toContain('(GROUP_CONCAT(DISTINCT STR(?typeValue); separator=" ") AS ?type)');
      expect(query).toContain('(MAX(STR(?titleValue)) AS ?title)');
      expect(query).toContain(`<${CELLAR}32016R0679> cdm:work_has_resource-type ?typeValue .`);
      expect(query).toContain('?expr cdm:expression_title ?titleValue .');
      expect(query).toMatch(/\} GROUP BY \?date \?inForce LIMIT 5$/);
    });
  });

  // --- ELI URI alternative (issue #8) ---

  it('resolves an eli_uri to the same document as the equivalent CELEX', async () => {
    const ctx = createMockContext({ errors: eurlex_get_document.errors });
    // First query: ELI → work resolution (yields GDPR's work + CELEX).
    // Remaining queries (core metadata + per-dimension + staleness) all key off
    // the resolved CELEX; the shared default binding carries no consolidatedCelex,
    // so the staleness probe cleanly yields nothing.
    mockSparqlQuery
      .mockResolvedValueOnce([makeMetaBinding({ celex: '32016R0679' })])
      .mockResolvedValue([
        makeMetaBinding({
          celex: '32016R0679',
          date: '2016-04-27',
          title: 'General Data Protection Regulation',
          type: 'http://publications.europa.eu/resource/authority/resource-type/REG',
          inForce: 'true',
        }),
      ]);
    mockFetchContent.mockResolvedValue({
      content: '<html>GDPR full text</html>',
      contentAvailable: true,
      format: 'html',
      language: 'EN',
    });

    const input = eurlex_get_document.input.parse({
      eli_uri: 'http://data.europa.eu/eli/reg/2016/679/oj',
    });
    const result = await eurlex_get_document.handler(input, ctx);

    // Same work as the celex_number: '32016R0679' path.
    expect(result.celex_number).toBe('32016R0679');
    expect(result.title).toBe('General Data Protection Regulation');
    expect(result.content).toBe('<html>GDPR full text</html>');

    // First call exact-matches the ELI literal; content is fetched by the resolved CELEX.
    const eliSparql = mockSparqlQuery.mock.calls[0]?.[0] as string;
    expect(eliSparql).toContain('cdm:resource_legal_eli');
    expect(eliSparql).toContain('"http://data.europa.eu/eli/reg/2016/679/oj"^^xsd:anyURI');
    expect(mockFetchContent).toHaveBeenCalledWith('32016R0679', 'EN', 'html', expect.anything());
  });

  it('throws ctx.fail("not_found") when an eli_uri resolves to no work', async () => {
    const ctx = createMockContext({ errors: eurlex_get_document.errors });
    mockSparqlQuery.mockResolvedValue([]);

    const input = eurlex_get_document.input.parse({
      eli_uri: 'http://data.europa.eu/eli/reg/9999/99999/oj',
    });
    await expect(eurlex_get_document.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'not_found' },
    });
  });

  // --- Input guard: exactly one identifier (issue #8) ---

  it('throws ctx.fail("invalid_identifier_args") when neither celex_number nor eli_uri is given', async () => {
    const ctx = createMockContext({ errors: eurlex_get_document.errors });
    const input = eurlex_get_document.input.parse({});
    await expect(eurlex_get_document.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_identifier_args' },
    });
    expect(mockSparqlQuery).not.toHaveBeenCalled();
  });

  it('throws ctx.fail("invalid_identifier_args") when both celex_number and eli_uri are given', async () => {
    const ctx = createMockContext({ errors: eurlex_get_document.errors });
    const input = eurlex_get_document.input.parse({
      celex_number: '32016R0679',
      eli_uri: 'http://data.europa.eu/eli/reg/2016/679/oj',
    });
    await expect(eurlex_get_document.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_identifier_args' },
    });
    expect(mockSparqlQuery).not.toHaveBeenCalled();
  });

  // --- Error contract: not_found ---

  it('throws ctx.fail("not_found") when CELEX resolves to no bindings', async () => {
    const ctx = createMockContext({ errors: eurlex_get_document.errors });
    mockSparqlQuery.mockResolvedValue([]);

    const input = eurlex_get_document.input.parse({ celex_number: '99999X0000' });
    await expect(eurlex_get_document.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'not_found' },
    });
  });

  describe('#196 a celex_number one numbering convention away from a held CELEX', () => {
    type Row = Record<string, { type: string; value: string }>;
    const literal = (value: string) => ({ type: 'literal', value });

    /** A base act's row in the held-versions query: each version as `date|CELEX`. */
    const baseRow = (celex: string, versions: { current?: string; inEffect?: string }): Row => ({
      baseCelex: literal(celex),
      baseWorkUri: literal(`${CELLAR}${celex}`),
      carriesCore: literal('1'),
      ...(versions.current ? { current: literal(versions.current) } : {}),
      ...(versions.inEffect ? { inEffect: literal(versions.inEffect) } : {}),
    });

    /**
     * CELLAR holding `held` (resolved, and answered to the held-forms query) and the
     * base-act rows `bases`; every other metadata query gets one row of `held[0]`.
     */
    const routeMiss = ({ held = [], bases = [] }: { held?: string[]; bases?: Row[] }) =>
      mockSparqlQuery.mockImplementation(async (q: string) => {
        if (isResolutionQuery(q)) {
          return resolutionRows(q).filter((r) => held.includes(r.celexNumber?.value ?? ''));
        }
        if (q.includes('VALUES ?heldCelex')) {
          return held
            .filter((c) => q.includes(`"${c}"^^xsd:string`))
            .map((c) => ({ heldCelex: literal(c) }));
        }
        if (q.includes('VALUES ?baseCelex')) return bases;
        if (isConsolidationLookup(q)) return [];
        return [makeMetaBinding({ celex: held[0] ?? '' })];
      });

    const queries = () => mockSparqlQuery.mock.calls.map((c) => c[0] as string);
    const heldQueries = () =>
      queries().filter((q) => q.includes('VALUES ?heldCelex') || q.includes('VALUES ?baseCelex'));

    type ErrorEnvelope = {
      error: {
        data: { held_celex?: string[]; reason: string; recovery?: { hint?: string } };
        message: string;
      };
    };
    const call = async (input: Record<string, unknown>) => {
      const response = await runToolContract(eurlex_get_document, {
        content_mode: 'metadata_only',
        ...input,
      });
      const text = response.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      return { response, text, error: (response.structuredContent as ErrorEnvelope).error };
    };

    it('fails a CELEX with no held form one convention away as before: same message, no held_celex', async () => {
      routeMiss({});
      const { response, error } = await call({ celex_number: '52026AG9999' });
      expect(response.isError).toBe(true);
      expect(error.message).toBe('No CELLAR work found for CELEX: 52026AG9999');
      expect(error.data).not.toHaveProperty('held_celex');
    });

    it('names each held sibling in the message, data.held_celex, and content[] as code', async () => {
      routeMiss({ held: ['52026AG0012(01)', '52026AG0012(02)'] });
      const { error, text } = await call({ celex_number: '52026AG0012' });
      expect(error.message).toBe(
        'No CELLAR work found for CELEX: 52026AG0012. CELLAR holds 52026AG0012(01) and 52026AG0012(02).',
      );
      expect(error.data.held_celex).toEqual(['52026AG0012(01)', '52026AG0012(02)']);
      expect(error.data.recovery?.hint).toContain('eurlex_lookup_celex');
      const read = readCommonMark(text);
      for (const celex of ['52026AG0012', '52026AG0012(01)', '52026AG0012(02)']) {
        expect(read).toContain(`⟨code_inline:${celex}⟩`);
      }
      expect(heldQueries()).toHaveLength(1);
      expect(queryRoles(queries().filter((q) => !heldQueries().includes(q)))).toEqual(
        roles('resolution', 'consolidation'),
      );
    });

    it.each([
      [
        'a consolidated CELEX with no date: its current version',
        '02014R0833',
        [baseRow('32014R0833', { current: '2026-07-24|02014R0833-20260724' })],
        'CELLAR holds 02014R0833-20260724, the current consolidated version of 32014R0833.',
        ['02014R0833-20260724'],
      ],
      [
        'a dated consolidated CELEX: the version in effect on its date and the current one',
        '02006R1907-20260101',
        [
          baseRow('32006R1907', {
            current: '2026-06-22|02006R1907-20260622',
            inEffect: '2025-10-23|02006R1907-20251023',
          }),
        ],
        'CELLAR holds 02006R1907-20251023, the consolidated version of 32006R1907 in effect on 2026-01-01, and 02006R1907-20260622, its current one.',
        ['02006R1907-20251023', '02006R1907-20260622'],
      ],
    ])('names, without resolve, %s', async (_label, celex, bases, sentence, held) => {
      routeMiss({ bases });
      const { error } = await call({ celex_number: celex });
      expect(error.message).toBe(`No CELLAR work found for CELEX: ${celex}. ${sentence}`);
      expect(error.data.held_celex).toEqual(held);
    });

    it('serves the current version under resolve "current_consolidated", echoing the request, with a notice on both surfaces', async () => {
      routeMiss({
        held: ['02006R1907-20260622'],
        bases: [
          baseRow('32006R1907', {
            current: '2026-06-22|02006R1907-20260622',
            inEffect: '2025-10-23|02006R1907-20251023',
          }),
        ],
      });
      mockFetchContent.mockResolvedValue({
        content: 'consolidated text',
        contentAvailable: true,
        language: 'EN',
        format: 'html',
      });
      const response = await runToolContract(eurlex_get_document, {
        celex_number: '02006R1907-20260101',
        resolve: 'current_consolidated',
      });
      expect(response.isError).toBeFalsy();
      const structured = response.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({
        celex_number: '02006R1907-20260622',
        requested_celex: '02006R1907-20260101',
        base_act_celex: '32006R1907',
        current_consolidated_celex: '02006R1907-20260622',
        consolidated_as_of: '2026-06-22',
        is_superseded: false,
        content: 'consolidated text',
      });
      const notice =
        'No CELLAR work holds 02006R1907-20260101, so resolve "current_consolidated" served 02006R1907-20260622, the current consolidated version of 32006R1907.';
      expect(structured.notice).toBe(notice);
      const text = response.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(readCommonMark(text)).toContain(notice);
      expect(mockFetchContent).toHaveBeenLastCalledWith(
        '02006R1907-20260622',
        'EN',
        'html',
        expect.anything(),
      );
      // The served version's in-force flag is its base act's, keyed on the base work.
      expect(queries().join('\n')).toContain(`<${CELLAR}32006R1907> cdm:resource_legal_in-force`);
      expect(heldQueries()).toHaveLength(1);
    });

    it('fails under resolve "current_consolidated" when several base acts carry the CELEX, naming each version', async () => {
      routeMiss({
        bases: [
          baseRow('41999D0010', { current: '2000-09-22|01999D0010-20000922' }),
          baseRow('31999D0010', { current: '2002-09-01|01999D0010-20020901' }),
        ],
      });
      const { error } = await call({ celex_number: '01999D0010', resolve: 'current_consolidated' });
      expect(error.data.reason).toBe('not_found');
      expect(error.data.held_celex).toEqual(['01999D0010-20020901', '01999D0010-20000922']);
      expect(error.message).toContain(
        '01999D0010-20020901, the current consolidated version of 31999D0010',
      );
    });

    it('says the forms went unchecked when CELLAR does not answer the held-CELEX query', async () => {
      routeMiss({});
      const route = mockSparqlQuery.getMockImplementation();
      mockSparqlQuery.mockImplementation(async (q: string) => {
        if (q.includes('VALUES ?heldCelex')) {
          throw serviceUnavailable('CELLAR SPARQL queries ran past the time budget', {
            reason: 'sparql_timeout',
            retryable: true,
          });
        }
        return route?.(q);
      });
      const { error } = await call({ celex_number: '52026AG0012' });
      expect(error.data.reason).toBe('not_found');
      expect(error.message).toBe(
        'No CELLAR work found for CELEX: 52026AG0012. CELLAR did not answer whether it holds a CELEX one numbering convention away; call again to check.',
      );
    });

    it('sends no held-CELEX query for a CELEX that names a work', async () => {
      routeMiss({ held: ['32016R0679'] });
      const { response } = await call({ celex_number: '32016R0679' });
      expect(response.isError).toBeFalsy();
      expect(heldQueries()).toEqual([]);
    });

    it.each([
      ['an eli_uri', { eli_uri: 'http://data.europa.eu/eli/reg/2026/12/oj' }],
      [
        'a work_uri naming a CELEX alias',
        { work_uri: 'http://publications.europa.eu/resource/celex/52026AG0012' },
      ],
    ])('leaves the miss of %s unchanged, sending no held-CELEX query', async (_label, input) => {
      routeMiss({});
      const { error } = await call(input);
      expect(error.data.reason).toBe('not_found');
      expect(error.data).not.toHaveProperty('held_celex');
      expect(error.message).not.toContain('CELLAR holds');
      expect(heldQueries()).toEqual([]);
    });

    it('compares no STR() of a variable with = in any query a miss sends (#92)', async () => {
      routeMiss({ bases: [baseRow('32006R1907', { current: '2026-06-22|02006R1907-20260622' })] });
      await call({ celex_number: '02006R1907-20260101', resolve: 'current_consolidated' });
      expect(heldQueries()).toHaveLength(1);
      expect(queries().join('\n')).not.toMatch(/STR\(\?\w+\)\s*=/);
    });
  });

  // --- Content shaping floor (issue #12) ---

  it('content_mode "metadata_only" returns metadata with no body and skips the content fetch', async () => {
    const ctx = createMockContext({ errors: eurlex_get_document.errors });
    mockSparqlQuery.mockResolvedValue([
      makeMetaBinding({ celex: '32016R0679', title: 'GDPR', date: '2016-04-27' }),
    ]);

    const input = eurlex_get_document.input.parse({
      celex_number: '32016R0679',
      content_mode: 'metadata_only',
    });
    const result = await eurlex_get_document.handler(input, ctx);

    expect(result.title).toBe('GDPR');
    expect(result.content_mode).toBe('metadata_only');
    expect(result.content).toBeUndefined();
    expect(result.content_available).toBe(false);
    expect(result.content_status).toBe('not_requested');
    expect(result.has_more).toBe(false);
    expect(result.content_chars_total).toBeUndefined();
    // No body fetch is attempted — the whole point of metadata_only.
    expect(mockFetchContent).not.toHaveBeenCalled();
  });

  it('content_mode "full" returns the entire body with content_chars_total set and has_more false', async () => {
    const ctx = createMockContext({ errors: eurlex_get_document.errors });
    const body = 'A'.repeat(50_000);
    mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32016R0679' })]);
    mockFetchContent.mockResolvedValue({
      content: body,
      contentAvailable: true,
      format: 'html',
      language: 'EN',
    });

    const input = eurlex_get_document.input.parse({
      celex_number: '32016R0679',
      content_mode: 'full',
    });
    const result = await eurlex_get_document.handler(input, ctx);

    expect(result.content).toBe(body);
    expect(result.content_chars_total).toBe(50_000);
    expect(result.content_chars_returned).toBe(50_000);
    expect(result.content_offset).toBe(0);
    expect(result.has_more).toBe(false);
  });

  it('caps an oversized full request at the body ceiling and reconstructs the rest through paged calls', async () => {
    const body = `${'A'.repeat(100_000)}${'B'.repeat(25_000)}`;
    mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32016R0679' })]);
    mockFetchContent.mockResolvedValue({
      content: body,
      contentAvailable: true,
      format: 'html',
      language: 'EN',
    });

    const fullCtx = createMockContext({ errors: eurlex_get_document.errors });
    const first = await eurlex_get_document.handler(
      eurlex_get_document.input.parse({
        celex_number: '32016R0679',
        content_mode: 'full',
      }),
      fullCtx,
    );

    expect(first.content).toBe(body.slice(0, 100_000));
    expect(first.content_offset).toBe(0);
    expect(first.content_chars_returned).toBe(100_000);
    expect(first.content_chars_total).toBe(125_000);
    expect(first.has_more).toBe(true);
    expect(getEnrichment(fullCtx)).toMatchObject({
      truncated: true,
      shown: 100_000,
      cap: 100_000,
      notice: expect.stringContaining('content_mode="paged"'),
    });

    const tail = await eurlex_get_document.handler(
      eurlex_get_document.input.parse({
        celex_number: '32016R0679',
        content_mode: 'paged',
        offset: 100_000,
        limit: 100_000,
      }),
      createMockContext({ errors: eurlex_get_document.errors }),
    );
    expect((first.content ?? '') + (tail.content ?? '')).toBe(body);
    expect(tail.content_offset).toBe(100_000);
    expect(tail.content_chars_returned).toBe(25_000);
    expect(tail.has_more).toBe(false);

    const text = (eurlex_get_document.format!(first)[0] as { text: string }).text;
    expect(text).toContain(first.content!);
    expect(text).not.toContain(body);
    // The continuation is the notice's, which the enrichment trailer renders (#230).
    expect(text).toContain(
      '**Body** (full request, capped): characters 0–100000 of 125000 (100000 returned, has_more true).',
    );
    expect(text).not.toContain('offset=100000');
  });

  it('returns a full body exactly at the ceiling without continuation', async () => {
    const body = 'E'.repeat(100_000);
    mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32016R0679' })]);
    mockFetchContent.mockResolvedValue({
      content: body,
      contentAvailable: true,
      format: 'html',
      language: 'EN',
    });

    const result = await eurlex_get_document.handler(
      eurlex_get_document.input.parse({
        celex_number: '32016R0679',
        content_mode: 'full',
      }),
      createMockContext({ errors: eurlex_get_document.errors }),
    );

    expect(result.content).toBe(body);
    expect(result.content_chars_returned).toBe(100_000);
    expect(result.has_more).toBe(false);
  });

  it('content_mode "paged" returns contiguous windows that reconstruct the full body; has_more flips on the last page', async () => {
    const body = 'abcdefghij'.repeat(2_500); // 25,000 chars
    mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32016R0679' })]);
    mockFetchContent.mockResolvedValue({
      content: body,
      contentAvailable: true,
      format: 'html',
      language: 'EN',
    });

    const page = async (offset: number) => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      const result = await eurlex_get_document.handler(
        eurlex_get_document.input.parse({
          celex_number: '32016R0679',
          content_mode: 'paged',
          offset,
          limit: 10_000,
        }),
        ctx,
      );
      return { result, enrichment: getEnrichment(ctx) };
    };

    const { result: p1, enrichment: enrichment1 } = await page(0);
    expect(p1.content_offset).toBe(0);
    expect(p1.content_chars_returned).toBe(10_000);
    expect(p1.content_chars_total).toBe(25_000);
    expect(p1.has_more).toBe(true);
    expect(enrichment1).toMatchObject({
      truncated: true,
      shown: 10_000,
      cap: 10_000,
      notice: expect.stringContaining('offset=10000'),
    });

    // Page 2 starts exactly where page 1 ended — no gap, no overlap.
    const next2 = (p1.content_offset ?? 0) + (p1.content_chars_returned ?? 0);
    expect(next2).toBe(10_000);
    const { result: p2, enrichment: enrichment2 } = await page(next2);
    expect(p2.content_offset).toBe(10_000);
    expect(p2.content_chars_returned).toBe(10_000);
    expect(p2.has_more).toBe(true);
    expect(enrichment2).toMatchObject({
      truncated: true,
      shown: 10_000,
      cap: 10_000,
      notice: expect.stringContaining('offset=20000'),
    });

    // Final page.
    const next3 = (p2.content_offset ?? 0) + (p2.content_chars_returned ?? 0);
    expect(next3).toBe(20_000);
    const { result: p3, enrichment: enrichment3 } = await page(next3);
    expect(p3.content_offset).toBe(20_000);
    expect(p3.content_chars_returned).toBe(5_000);
    expect(p3.has_more).toBe(false);
    expect(enrichment3.truncated).toBeUndefined();

    // Contiguous pages reconstruct 100% of the act, and the last page's tail is the true end.
    const reconstructed = (p1.content ?? '') + (p2.content ?? '') + (p3.content ?? '');
    expect(reconstructed).toBe(body);
    expect(p3.content?.endsWith(body.slice(-100))).toBe(true);
    expect((p3.content_offset ?? 0) + (p3.content_chars_returned ?? 0)).toBe(
      p3.content_chars_total,
    );
  });

  it('a small act returns its whole body in one page with has_more false (default paged mode)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_document.errors });
    const body = '<html>Short act</html>';
    mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32013R0001' })]);
    mockFetchContent.mockResolvedValue({
      content: body,
      contentAvailable: true,
      format: 'html',
      language: 'EN',
    });

    const input = eurlex_get_document.input.parse({ celex_number: '32013R0001' }); // default content_mode
    const result = await eurlex_get_document.handler(input, ctx);

    expect(result.content_mode).toBe('paged');
    expect(result.content).toBe(body);
    expect(result.content_chars_total).toBe(body.length);
    expect(result.content_chars_returned).toBe(body.length);
    expect(result.has_more).toBe(false);
  });

  it('paged offset past the end returns an empty window with has_more false (clamped, not an error)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_document.errors });
    const body = 'z'.repeat(1_000);
    mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32016R0679' })]);
    mockFetchContent.mockResolvedValue({
      content: body,
      contentAvailable: true,
      format: 'html',
      language: 'EN',
    });

    const input = eurlex_get_document.input.parse({
      celex_number: '32016R0679',
      content_mode: 'paged',
      offset: 5_000,
      limit: 10_000,
    });
    const result = await eurlex_get_document.handler(input, ctx);

    expect(result.content).toBeUndefined();
    expect(result.content_offset).toBe(1_000); // clamped to total
    expect(result.content_chars_returned).toBe(0);
    expect(result.has_more).toBe(false);
    expect(result.content_chars_total).toBe(1_000);
  });

  // --- Format: unified sizing across structuredContent and the text view ---

  it('format renders metadata and an unavailable-content note', () => {
    const output = {
      celex_number: '32016R0679',
      work_uri: 'http://publications.europa.eu/resource/cellar/gdpr',
      title: 'GDPR',
      date: '2016-04-27',
      resource_type: 'http://publications.europa.eu/resource/authority/resource-type/REG',
      in_force: true,
      legal_basis: [{ work_uri: 'http://lb1', celex_number: '12012E016' }],
      eurovoc_subjects: [
        { concept_uri: 'http://ev1', label: 'data protection' },
        { concept_uri: 'http://ev2' },
      ],
      content_mode: 'paged',
      content_available: false,
      content_status: 'unavailable' as const,
      has_more: false,
      language: 'EN',
      content_format: 'html',
    };
    const blocks = eurlex_get_document.format!(output);
    expect(blocks[0]?.type).toBe('text');
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('32016R0679');
    expect(text).toContain('2016-04-27');
    expect(text).toContain('EN');
    expect(text).toContain('html');
    expect(text).toContain('not available');
  });

  // --- #41: EuroVoc subjects render in full (no first-5 cut) for format parity ---

  it('format renders every EuroVoc subject, not a truncated first 5 (#41)', () => {
    // A real act (GDPR) carries 9 subjects; structuredContent has all of them, so
    // the text channel must too — the old .slice(0, 5) + "(+N more)" cut lost the
    // rest for content[]-only clients.
    const subjects = Array.from({ length: 9 }, (_, i) => ({
      concept_uri: `http://eurovoc.europa.eu/${1000 + i}`,
    }));
    const output = {
      celex_number: '32016R0679',
      eurovoc_subjects: subjects,
      content_mode: 'metadata_only',
      content_available: false,
      content_status: 'not_requested' as const,
      has_more: false,
      language: 'EN',
      content_format: 'html',
    };
    const text = (eurlex_get_document.format!(output)[0] as { text: string }).text;
    for (const s of subjects) expect(text).toContain(s.concept_uri);
    // No "(+N more)" truncation notice, and the 6th subject (first one the old cut
    // dropped) is present.
    expect(text).not.toContain('more)');
    expect(text).toContain('http://eurovoc.europa.eu/1005');
  });

  it('format() and structuredContent.content honor the same window (no separate 8000-char cut)', async () => {
    const ctx = createMockContext({ errors: eurlex_get_document.errors });
    const body = 'Q'.repeat(12_000); // larger than the removed 8000-char format() cut
    mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32016R0679' })]);
    mockFetchContent.mockResolvedValue({
      content: body,
      contentAvailable: true,
      format: 'html',
      language: 'EN',
    });

    const input = eurlex_get_document.input.parse({
      celex_number: '32016R0679',
      content_mode: 'paged',
      offset: 0,
      limit: 9_000,
    });
    const result = await eurlex_get_document.handler(input, ctx);
    expect(result.content_chars_returned).toBe(9_000);

    const text = (eurlex_get_document.format!(result)[0] as { text: string }).text;
    // The text view carries exactly the structured window — no old cut, no full body.
    expect(text).toContain(result.content!);
    expect(result.content?.length).toBe(9_000);
    expect(text).not.toContain('truncated');
    expect(text).toContain('characters 0');
    expect(text).toContain('of 12000');
    expect(text).toContain('(9000 returned, has_more true)');
  });

  // --- Markdown format composes with pagination across both render channels (issue #13) ---

  it('paginates server-converted Markdown and carries the window into both channels', async () => {
    const ctx = createMockContext({ errors: eurlex_get_document.errors });
    const md = `## Heading\n\n${'(1) The protection of natural persons is a fundamental right. '.repeat(1_000)}`;
    mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32016R0679' })]);
    mockFetchContent.mockResolvedValue({
      content: md,
      contentAvailable: true,
      format: 'markdown',
      language: 'EN',
    });

    const input = eurlex_get_document.input.parse({
      celex_number: '32016R0679',
      format: 'markdown',
      content_mode: 'paged',
      offset: 0,
      limit: 5_000,
    });
    const result = await eurlex_get_document.handler(input, ctx);

    // content_format reports markdown; the body fetched as markdown is windowed like any other.
    expect(result.content_format).toBe('markdown');
    expect(result.content_chars_total).toBe(md.length);
    expect(result.content_chars_returned).toBe(5_000);
    expect(result.has_more).toBe(true);
    // The fetchContent call carried 'markdown' through to the content service.
    expect(mockFetchContent).toHaveBeenCalledWith(
      '32016R0679',
      'EN',
      'markdown',
      expect.anything(),
    );

    // Both channels carry the same markdown window: structuredContent.content and the format() text block.
    const text = (eurlex_get_document.format!(result)[0] as { text: string }).text;
    expect(text).toContain(result.content!);
    expect(result.content?.length).toBe(5_000);
  });

  it('format renders a "full" body verbatim with no truncation', () => {
    const body = 'x'.repeat(9_000);
    const output = {
      celex_number: '32016R0679',
      content_mode: 'full',
      content_available: true,
      content_status: 'available' as const,
      content: body,
      content_offset: 0,
      content_chars_returned: 9_000,
      content_chars_total: 9_000,
      has_more: false,
      language: 'EN',
      content_format: 'html',
    };
    const blocks = eurlex_get_document.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).not.toContain('truncated');
    expect(text).toContain(body); // full body present, uncut
    expect(text).toContain('full body');
  });

  it.each(['html', 'xml'] as const)(
    'format presents %s source literally inside a dynamically safe tilde fence',
    (contentFormat) => {
      const body =
        '  <tag data-x="&copy;">*bold* _under_ `code`</tag>\n| a | b |\n~~~~~~\n  tail  ';
      const output = {
        celex_number: '32016R0679',
        content_mode: 'paged',
        content_available: true,
        content_status: 'available' as const,
        content: body,
        content_offset: 0,
        content_chars_returned: body.length,
        content_chars_total: body.length,
        has_more: false,
        language: 'EN',
        content_format: contentFormat,
      };

      const text = (eurlex_get_document.format!(output)[0] as { text: string }).text;
      const opening = text.match(/^(~+)(?:html|xml)$/m);
      expect(opening?.[1]?.length).toBeGreaterThan(6);
      const fence = opening?.[1] ?? '';
      expect(text).toContain(`${fence}${contentFormat}\n${body}\n${fence}`);
      expect(text).not.toContain(`\n---\n\n${body}`);
    },
  );

  it('format continues to render Markdown body content as Markdown', () => {
    const body = '## Article 1\n\n| A | B |\n| - | - |\n| 1 | 2 |';
    const output = {
      celex_number: '32016R0679',
      content_mode: 'paged',
      content_available: true,
      content_status: 'available' as const,
      content: body,
      content_offset: 0,
      content_chars_returned: body.length,
      content_chars_total: body.length,
      has_more: false,
      language: 'EN',
      content_format: 'markdown',
    };

    const text = (eurlex_get_document.format!(output)[0] as { text: string }).text;
    expect(text).toContain(`\n---\n\n${body}`);
    expect(text).not.toMatch(/^~+markdown$/m);
  });

  // --- Outline mode and structural selectors (issue #12) ---

  describe('outline mode and structural selectors', () => {
    // A structured body: one chapter with two articles. Each heading on its own
    // line, mirroring the CELLAR layout confirmed live against GDPR.
    const STRUCTURED_BODY = [
      '<p class="oj-ti-grseq">CHAPTER I</p>',
      '<p class="oj-ti-grseq">General provisions</p>',
      '<p class="oj-ti-art">Article 1</p>',
      '<p class="oj-sti-art">Subject-matter</p>',
      '<p class="oj-normal">This Regulation lays down rules.</p>',
      '<p class="oj-ti-art">Article 2</p>',
      '<p class="oj-sti-art">Scope</p>',
      '<p class="oj-normal">This Regulation applies broadly.</p>',
    ].join('\n');
    const UNSTRUCTURED_BODY = '<p>JUDGMENT OF THE COURT</p>\n<p>The action is dismissed.</p>';

    const mockStructured = () => {
      mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32016R0679' })]);
      mockFetchContent.mockResolvedValue({
        content: STRUCTURED_BODY,
        contentAvailable: true,
        format: 'html',
        language: 'EN',
      });
    };

    it('treats blank find as absent on an ordinary offset page', async () => {
      mockStructured();
      const response = await runToolContract(eurlex_get_document, {
        celex_number: '32016R0679',
        find: '  ',
        offset: 1,
        limit: 1,
      });
      expect(response.structuredContent).toMatchObject({ content: 'p', content_offset: 1 });
    });

    it('pages matches by raw position with whole-act counts and innermost labels', async () => {
      mockStructured();
      const args = {
        celex_number: '32016R0679',
        find: 'régulation',
        max_matches: 1,
        content_mode: 'full',
      };
      const first = STRUCTURED_BODY.indexOf('Regulation');
      const second = STRUCTURED_BODY.lastIndexOf('Regulation');
      const page = async (offset: number) => {
        const response = await runToolContract(eurlex_get_document, { ...args, offset });
        expect(response.structuredContent).toMatchObject({
          matches_total: 2,
          content_chars_total: STRUCTURED_BODY.length,
          content_chars_returned: 0,
          has_more: offset === 0,
        });
        expect(response.structuredContent).not.toHaveProperty('content');
        expect(response.structuredContent).not.toHaveProperty('content_offset');
        const text = response.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
        expect(text).toContain('2 matches');
        expect(text).not.toContain('No content at offset');
        return { result: eurlex_get_document.output.parse(response.structuredContent), text };
      };
      const a = await page(0);
      expect(a.result?.matches).toEqual([
        {
          offset: first,
          section: 'Article 1',
          excerpt: expect.stringContaining('This Regulation lays down rules.'),
        },
      ]);
      expect(a.text).toContain('Article 1');
      expect(a.text).toContain(`offset=${first + 1}`);
      const b = await page(first + 1);
      expect(b.result?.matches).toEqual([
        {
          offset: second,
          section: 'Article 2',
          excerpt: expect.stringContaining('applies broadly'),
        },
      ]);
      expect(b.text).toContain('Article 2');
      const empty = await page(second + 1);
      expect(empty.result?.matches).toEqual([]);
      expect(empty.text).toContain('No more matches');
    });

    it.each([
      [{ find: '— ! 🦉' }, 'invalid_find', 'letter or digit'],
      [{ find: 'a', outline: true }, 'conflicting_find', 'paged or full'],
      [{ find: 'a', select: 'Article 2' }, 'conflicting_find', 'paged or full'],
      [{ find: 'a', content_mode: 'metadata' }, 'conflicting_find', 'paged or full'],
    ] as const)('refuses %j before any reads', async (args, reason, hint) => {
      const response = await runToolContract(eurlex_get_document, {
        celex_number: '32016R0679',
        ...args,
      });
      expect(response.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason, recovery: { hint: expect.stringContaining(hint) } },
        },
      });
      expect(response.content).toEqual([
        expect.objectContaining({ text: expect.stringContaining(reason) }),
      ]);
      expect(mockSparqlQuery).not.toHaveBeenCalled();
      expect(mockFetchContent).not.toHaveBeenCalled();
    });

    it('distinguishes no visible match in a served body from unavailable text', async () => {
      mockStructured();
      const args = { celex_number: '32016R0679', find: 'oj-ti-art' };
      const empty = await runToolContract(eurlex_get_document, args);
      expect(empty.structuredContent).toMatchObject({
        matches: [],
        matches_total: 0,
        has_more: false,
        content_chars_total: STRUCTURED_BODY.length,
        language: 'EN',
      });
      expect(empty.content[0]).toMatchObject({
        text: expect.stringContaining(
          `whole ${STRUCTURED_BODY.length}-character body in EN (html). 0 matches`,
        ),
      });
      mockFetchContent.mockResolvedValue({
        content: '',
        contentAvailable: false,
        language: 'EN',
        format: 'html',
        unavailabilityReason: 'upstream_failure',
      });
      const unavailable = await runToolContract(eurlex_get_document, args);
      expect(unavailable.structuredContent).toMatchObject({
        content_status: 'unavailable',
        content_unavailability_reason: 'upstream_failure',
      });
      expect(unavailable.structuredContent).not.toHaveProperty('matches_total');
      expect(unavailable.content[0]).toMatchObject({
        text: expect.stringContaining('upstream_failure'),
      });
    });

    it('counts overlapping hits and clamps only the find page, preserving literal excerpts on both surfaces', async () => {
      mockStructured();
      const raw = `🦉 &lt;foo&gt; [link](url) **a** &amp; ${'a'.repeat(102)}`;
      mockFetchContent.mockResolvedValue({
        content: raw,
        contentAvailable: true,
        language: 'EN',
        format: 'html',
      });
      const args = { celex: '32016R0679', find: 'aa', max_chars: 1 };
      const first = await runToolContract(eurlex_get_document, args);
      expect(first.structuredContent).toMatchObject({
        matches: expect.arrayContaining([
          { offset: raw.indexOf('aa'), excerpt: `🦉 <foo> [link](url) **a** & ${'a'.repeat(102)}` },
        ]),
        matches_total: 101,
        has_more: true,
      });
      expect(eurlex_get_document.output.parse(first.structuredContent).matches).toHaveLength(20);
      const capped = await runToolContract(eurlex_get_document, { ...args, max_matches: 101 });
      expect(capped.structuredContent).toMatchObject({
        matches_total: 101,
        has_more: true,
        limit_clamp: { requested: 101, applied: 100 },
      });
      const hits = eurlex_get_document.output.parse(capped.structuredContent).matches;
      expect(hits).toHaveLength(100);
      expect(hits?.at(-1)?.offset).toBe(raw.indexOf('aa') + 99);
      const rendered = readCommonMark(
        capped.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n'),
      );
      expect(rendered).toContain('🦉 <foo> [link](url) **a** & ');
      expect(rendered).toContain('101 → 100');
    });

    it('outline: true returns the heading list with offsets and no body', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      mockStructured();

      const input = eurlex_get_document.input.parse({
        celex_number: '32016R0679',
        outline: true,
      });
      const result = await eurlex_get_document.handler(input, ctx);

      expect(result.structure_detected).toBe(true);
      expect(result.outline?.map((h) => h.label)).toEqual(['CHAPTER I', 'Article 1', 'Article 2']);
      expect(result.outline?.every((h) => typeof h.offset === 'number')).toBe(true);
      // Structure-only: no body text, but the full size is still reported.
      expect(result.content).toBeUndefined();
      expect(result.content_chars_total).toBe(STRUCTURED_BODY.length);
      expect(result.content_available).toBe(true);
      expect(result.has_more).toBe(false);
    });

    it('outline: true on an unstructured act returns an empty outline, not an error', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '62024CJ0629' })]);
      mockFetchContent.mockResolvedValue({
        content: UNSTRUCTURED_BODY,
        contentAvailable: true,
        format: 'html',
        language: 'EN',
      });

      const input = eurlex_get_document.input.parse({
        celex_number: '62024CJ0629',
        outline: true,
      });
      const result = await eurlex_get_document.handler(input, ctx);

      expect(result.outline).toEqual([]);
      expect(result.structure_detected).toBe(false);
      expect(result.content).toBeUndefined();
    });

    it('select returns only the requested section as content with selection metadata', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      mockStructured();

      const input = eurlex_get_document.input.parse({
        celex_number: '32016R0679',
        select: { articles: '1' },
      });
      const result = await eurlex_get_document.handler(input, ctx);

      expect(result.structure_detected).toBe(true);
      expect(result.selection).toEqual({
        requested: ['Article 1'],
        matched: ['Article 1'],
        missed: [],
      });
      expect(result.content).toContain('Article 1');
      expect(result.content).toContain('Subject-matter');
      // The neighbor article is not bled into the slice.
      expect(result.content).not.toContain('Article 2');
      expect(result.content_chars_returned).toBe(result.content!.length);
      expect(result.has_more).toBe(false);
    });

    it('select reports a miss with no body and never the wrong section', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      mockStructured();

      const input = eurlex_get_document.input.parse({
        celex_number: '32016R0679',
        select: { articles: '99' },
      });
      const result = await eurlex_get_document.handler(input, ctx);

      expect(result.selection).toEqual({
        requested: ['Article 99'],
        matched: [],
        missed: ['Article 99'],
      });
      expect(result.content).toBeUndefined();
      expect(result.content_chars_returned).toBe(0);
      expect(result.structure_detected).toBe(true);
    });

    it('select on an unstructured act reports all missed and structure_detected false', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '62024CJ0629' })]);
      mockFetchContent.mockResolvedValue({
        content: UNSTRUCTURED_BODY,
        contentAvailable: true,
        format: 'html',
        language: 'EN',
      });

      const input = eurlex_get_document.input.parse({
        celex_number: '62024CJ0629',
        select: { articles: '1', chapters: 'I' },
      });
      const result = await eurlex_get_document.handler(input, ctx);

      expect(result.structure_detected).toBe(false);
      expect(result.selection?.missed).toEqual(['Article 1', 'CHAPTER I']);
      expect(result.content).toBeUndefined();
    });

    it('outline takes precedence over select when both are set', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      mockStructured();

      const input = eurlex_get_document.input.parse({
        celex_number: '32016R0679',
        outline: true,
        select: { articles: '1' },
      });
      const result = await eurlex_get_document.handler(input, ctx);

      expect(result.outline).toBeDefined();
      expect(result.selection).toBeUndefined();
    });

    it('outline is ignored in metadata_only mode — no fetch, no outline', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32016R0679' })]);

      const input = eurlex_get_document.input.parse({
        celex_number: '32016R0679',
        content_mode: 'metadata_only',
        outline: true,
      });
      const result = await eurlex_get_document.handler(input, ctx);

      expect(result.outline).toBeUndefined();
      expect(result.structure_detected).toBeUndefined();
      expect(mockFetchContent).not.toHaveBeenCalled();
    });

    it('outline composes with the requested format (select passes markdown through)', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32016R0679' })]);
      mockFetchContent.mockResolvedValue({
        content: STRUCTURED_BODY,
        contentAvailable: true,
        format: 'markdown',
        language: 'EN',
      });

      const input = eurlex_get_document.input.parse({
        celex_number: '32016R0679',
        format: 'markdown',
        outline: true,
      });
      const result = await eurlex_get_document.handler(input, ctx);

      expect(result.content_format).toBe('markdown');
      expect(result.outline?.length).toBeGreaterThan(0);
      expect(mockFetchContent).toHaveBeenCalledWith(
        '32016R0679',
        'EN',
        'markdown',
        expect.anything(),
      );
    });

    it('format renders the outline as a heading list with offsets', () => {
      const output = {
        celex_number: '32016R0679',
        content_mode: 'paged',
        content_available: true,
        content_status: 'available' as const,
        has_more: false,
        language: 'EN',
        content_format: 'html',
        content_chars_total: 500,
        structure_detected: true,
        outline: [
          {
            kind: 'chapter',
            number: 'I',
            label: 'CHAPTER I',
            title: 'General provisions',
            offset: 0,
          },
          { kind: 'article', number: '1', label: 'Article 1', offset: 42 },
        ],
      };
      const text = (eurlex_get_document.format!(output)[0] as { text: string }).text;
      expect(text).toContain('Outline');
      expect(text).toContain('CHAPTER I');
      expect(text).toContain('offset 0');
      expect(text).toContain('Article 1');
    });

    // --- #80: a selection is a set of disjoint slices, so it needs its own bound
    // and its own navigation. The cap matches paged/full (#74); has_more stays
    // false because its contiguous-continuation recipe cannot resume across
    // disjoint slices; each matched section carries its own source address so
    // every section remains individually reachable through the paging floor (#12).

    /** A structured act whose two articles together exceed the body cap. */
    const OVERSIZED_BODY = [
      '<p class="oj-ti-grseq">CHAPTER I</p>',
      '<p class="oj-ti-grseq">General provisions</p>',
      '<p class="oj-ti-art">Article 1</p>',
      '<p class="oj-sti-art">Subject-matter</p>',
      `<p class="oj-normal">${'x'.repeat(60_000)}</p>`,
      '<p class="oj-ti-art">Article 2</p>',
      '<p class="oj-sti-art">Scope</p>',
      `<p class="oj-normal">${'y'.repeat(60_000)}</p>`,
    ].join('\n');

    const mockBody = (content: string) => {
      // Every requested CELEX resolves to one work; the metadata rows are shared.
      mockSparqlQuery.mockImplementation(async (q: string) =>
        isResolutionQuery(q) ? resolutionRows(q) : [makeMetaBinding({ celex: '32016R0679' })],
      );
      mockFetchContent.mockResolvedValue({
        content,
        contentAvailable: true,
        format: 'html',
        language: 'EN',
      });
    };

    /** Run a select call and return both the result and what it enriched. */
    const runSelect = async (
      content: string,
      select: Record<string, string>,
      celex = '32016R0679',
    ) => {
      mockBody(content);
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      const result = await eurlex_get_document.handler(
        eurlex_get_document.input.parse({ celex_number: celex, select }),
        ctx,
      );
      return { result, enrichment: getEnrichment(ctx) };
    };

    const windowOf = async (body: string, args: Record<string, unknown>) => {
      mockBody(body);
      const response = await runToolContract(eurlex_get_document, {
        celex_number: '32016R0679',
        ...args,
      });
      expect(response.isError).toBeFalsy();
      const result = eurlex_get_document.output.parse(response.structuredContent);
      const text = response.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
      expect(text.isWellFormed()).toBe(true);
      return { ...result, text, enriched: response.structuredContent };
    };

    it('counts a whole astral character in UTF-16 units and clamps past the end', async () => {
      const page = await windowOf('A😀Z', { offset: 1, limit: 2 });
      expect(page).toMatchObject({
        content: '😀',
        content_offset: 1,
        content_chars_returned: 2,
        content_chars_total: 4,
      });
      expect(page.text).toContain('offset=3');
      expect(await windowOf('A😀Z', { offset: 7 })).toMatchObject({
        content_offset: 4,
        content_chars_returned: 0,
        has_more: false,
      });
    });

    it('reconstructs a body across a split pair and advances even at limit one', async () => {
      const body = 'A😀Z';
      const first = await windowOf(body, { limit: 2 });
      expect(first.content).toBe('A');
      expect(first.text).toContain('offset=1');
      const pair = await windowOf(body, { offset: 1, limit: 1 });
      expect(pair.enriched).toMatchObject({
        content: '😀',
        content_offset: 1,
        shown: 2,
        cap: 2,
        notice: expect.stringContaining('limit=1'),
      });
      expect(pair.text).toContain('offset=3');
      const last = await windowOf(body, { offset: 3, limit: 1 });
      expect([first.content, pair.content, last.content].join('')).toBe(body);
      expect(last.has_more).toBe(false);
      const shifted = await windowOf('A😀', { offset: 2, limit: 1 });
      expect(shifted).toMatchObject({ content_offset: 1, content: '😀', has_more: false });
      expect(shifted.text).toContain('offset=1');
      expect(shifted.text).toContain('limit=1');
    });

    it.each([{ content_mode: 'full' }, { select: { articles: '1' } }])(
      'backs up the cap for %o',
      async (args) => {
        const prefix = '<p class="oj-ti-art">Article 1</p>\n<p>'.padEnd(99_999, 'a');
        const page = await windowOf(`${prefix}😀</p>`, args);
        expect(page.content).toBe(prefix);
        expect(page.enriched).toMatchObject({ shown: 99_999, cap: 100_000 });
        if ('select' in args) {
          expect(page.selection?.sections_in_content).toBe(1);
          expect(page.text).toContain('99999 characters from 1 disjoint section');
          expect(page.text).toContain('cut at 99999');
          expect(page.has_more).toBe(false);
        } else {
          expect(page.text).toContain('offset=99999');
          expect(page.has_more).toBe(true);
        }
      },
    );

    it('#80: caps an oversized selection at the body ceiling and keeps has_more false', async () => {
      const { result } = await runSelect(OVERSIZED_BODY, { articles: '1,2' });

      expect(OVERSIZED_BODY.length).toBeGreaterThan(100_000);
      expect(result.content!.length).toBe(100_000);
      expect(result.content_chars_returned).toBe(100_000);
      expect(result.content_chars_total).toBe(OVERSIZED_BODY.length);
      // The selection matched both articles; the cap limited the text, not the match.
      expect(result.selection?.matched).toEqual(['Article 1', 'Article 2']);
      // has_more's documented recipe (offset = content_offset + content_chars_returned)
      // describes a contiguous window, so it must not claim resumability here.
      expect(result.has_more).toBe(false);
      expect(result.content_offset).toBeUndefined();
      // The tail of the second article really was cut.
      expect(result.content).not.toContain(OVERSIZED_BODY.slice(-200));
    });

    it('#80: discloses the cut through the truncated enrichment even though has_more is false', async () => {
      const { result, enrichment } = await runSelect(OVERSIZED_BODY, { articles: '1,2' });

      expect(result.has_more).toBe(false);
      expect(enrichment).toMatchObject({
        truncated: true,
        shown: 100_000,
        cap: 100_000,
        notice: expect.stringContaining('selected_sections'),
      });
    });

    it("#80: carries each matched section's own source offset and length on selected_sections", async () => {
      const { result } = await runSelect(OVERSIZED_BODY, { articles: '1,2' });

      expect(result.selected_sections?.map((s) => s.label)).toEqual(['Article 1', 'Article 2']);
      for (const section of result.selected_sections ?? []) {
        expect(section.chars).toBeGreaterThan(0);
        // Each address points at its own heading in the source body.
        expect(OVERSIZED_BODY.slice(section.offset, section.offset + 60)).toContain(section.label);
      }
      // Disjoint slices, ascending — not one contiguous span.
      const [first, second] = result.selected_sections ?? [];
      expect(second!.offset).toBeGreaterThan(first!.offset + first!.chars - 1);
    });

    it('#80: a section cut by the cap is still individually reachable through the paging floor (#12)', async () => {
      const { result } = await runSelect(OVERSIZED_BODY, { articles: '1,2' });
      const cutSection = result.selected_sections!.at(-1)!;

      mockBody(OVERSIZED_BODY);
      const reread = await eurlex_get_document.handler(
        eurlex_get_document.input.parse({
          celex_number: '32016R0679',
          content_mode: 'paged',
          offset: cutSection.offset,
          limit: cutSection.chars,
        }),
        createMockContext({ errors: eurlex_get_document.errors }),
      );

      // The advertised address reproduces the section's source span exactly.
      expect(reread.content).toBe(
        OVERSIZED_BODY.slice(cutSection.offset, cutSection.offset + cutSection.chars),
      );
      expect(reread.content).toContain('Article 2');
      expect(reread.content).toContain(OVERSIZED_BODY.slice(-200));
    });

    it('#80: a selection exactly at the ceiling is returned whole with no truncation notice', async () => {
      const prefix = '<p class="oj-doc-ti">REGULATION</p>\n';
      const head =
        '<p class="oj-ti-art">Article 1</p>\n<p class="oj-sti-art">Subject-matter</p>\n<p class="oj-normal">';
      const tail = '</p>';
      const atCapBody = `${prefix}${head}${'x'.repeat(100_000 - head.length - tail.length)}${tail}`;

      const { result, enrichment } = await runSelect(atCapBody, { articles: '1' });

      expect(result.content!.length).toBe(100_000);
      expect(result.content_chars_returned).toBe(100_000);
      expect(result.selected_sections).toEqual([
        { label: 'Article 1', offset: prefix.length, chars: 100_000 },
      ]);
      expect(enrichment.truncated).toBeUndefined();
    });

    it('#80: an under-cap selection reports no truncation and addresses every distinct slice', async () => {
      mockStructured();
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      const result = await eurlex_get_document.handler(
        eurlex_get_document.input.parse({
          celex_number: '32016R0679',
          select: { chapters: 'I', articles: '2,2' },
        }),
        ctx,
      );

      expect(getEnrichment(ctx).truncated).toBeUndefined();
      expect(result.content_chars_returned).toBe(result.content!.length);
      expect(result.content_chars_returned).toBeLessThan(100_000);
      expect(result.has_more).toBe(false);
      // One address per distinct located section, in document order — the
      // twice-requested article collapses to a single entry. It sits inside
      // CHAPTER I, so its text rides once in the chapter's slice (#88).
      expect(result.selected_sections?.map((s) => s.label)).toEqual(['CHAPTER I', 'Article 2']);
      expect(result.selection?.matched).toEqual(['CHAPTER I', 'Article 2', 'Article 2']);
      expect(result.content!.split('This Regulation applies broadly.')).toHaveLength(2);
    });

    // --- #88: a section nested inside another selected section is carried once,
    // inside the enclosing slice. It keeps its own selected_sections address, and
    // only the slices content actually carries are counted or charged to the cap.

    it('#88: a chapter plus an article inside it returns exactly the chapter, in both channels', async () => {
      mockStructured();
      const chapterOnly = await runSelect(STRUCTURED_BODY, { chapters: 'I' });

      mockStructured();
      const result = await runToolContract(eurlex_get_document, {
        celex_number: '32016R0679',
        select: { chapters: 'I', articles: '1' },
      });
      expect(result.isError).toBeFalsy();
      const structured = eurlex_get_document.output.parse(result.structuredContent);

      expect(structured.content).toBe(chapterOnly.result.content);
      expect(structured.content!.split('Subject-matter')).toHaveLength(2);
      expect(structured.content_chars_returned).toBe(chapterOnly.result.content_chars_returned);
      expect(structured.selection?.matched).toEqual(['CHAPTER I', 'Article 1']);
      // The nested article keeps its own address inside the chapter's span.
      const [chapter, article] = structured.selected_sections ?? [];
      expect([chapter?.label, article?.label]).toEqual(['CHAPTER I', 'Article 1']);
      expect(article!.offset).toBeGreaterThan(chapter!.offset);
      expect(article!.offset + article!.chars).toBeLessThanOrEqual(
        chapter!.offset + chapter!.chars,
      );
      expect(structured.has_more).toBe(false);
      expect(structured.content_offset).toBeUndefined();

      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain(
        `${structured.content_chars_returned} characters from 1 disjoint section (1 nested section carried inside it)`,
      );
      expect(text).toContain(`Article 1 — offset ${article!.offset}, ${article!.chars} chars`);
    });

    it('#88: adjacent sections stay separate slices and the Body line counts both', async () => {
      const { result } = await runSelect(STRUCTURED_BODY, { articles: '1,2' });
      const text = (eurlex_get_document.format!(result)[0] as { text: string }).text;

      expect(result.content).toContain('Subject-matter');
      expect(result.content).toContain('Scope');
      expect(text).toContain('from 2 disjoint sections of a');
      expect(text).not.toContain('nested');
    });

    /**
     * CHAPTER III spans ~95,000 characters and holds Article 14 (~10,000 of them);
     * Article 33 sits in CHAPTER IV. Counting Article 14 twice pushes the join past
     * the cap and cuts Article 33; counting it once fits.
     */
    const CAP_CROSSING_BODY = [
      '<p class="oj-ti-grseq">CHAPTER III</p>',
      '<p class="oj-ti-grseq">Rights of the data subject</p>',
      '<p class="oj-ti-art">Article 13</p>',
      `<p class="oj-normal">${'m'.repeat(84_000)}</p>`,
      '<p class="oj-ti-art">Article 14</p>',
      '<p class="oj-sti-art">Information to be provided</p>',
      `<p class="oj-normal">${'f'.repeat(10_000)}</p>`,
      '<p class="oj-ti-grseq">CHAPTER IV</p>',
      '<p class="oj-ti-grseq">Controller and processor</p>',
      '<p class="oj-ti-art">Article 33</p>',
      '<p class="oj-sti-art">Notification of a breach</p>',
      '<p class="oj-normal">Article thirty-three body.</p>',
    ].join('\n');

    it('#88: an overlap no longer pushes a fitting selection past the cap', async () => {
      const withoutOverlap = await runSelect(CAP_CROSSING_BODY, {
        chapters: 'III',
        articles: '33',
      });
      const { result, enrichment } = await runSelect(CAP_CROSSING_BODY, {
        chapters: 'III',
        articles: '14,33',
      });

      expect(withoutOverlap.result.content_chars_returned).toBeLessThan(100_000);
      expect(result.content).toBe(withoutOverlap.result.content);
      expect(result.content).toContain('Article thirty-three body.');
      expect(enrichment.truncated).toBeUndefined();
      expect(result.selected_sections?.map((s) => s.label)).toEqual([
        'CHAPTER III',
        'Article 14',
        'Article 33',
      ]);
      const text = (eurlex_get_document.format!(result)[0] as { text: string }).text;
      expect(text).toContain('from 2 disjoint sections (1 nested section carried inside them)');
    });

    it('#88: a still-oversized overlap discloses a pre-cap total that counts each character once', async () => {
      const chaptersOnly = await runSelect(OVERSIZED_BODY, { chapters: 'I' });
      const { result, enrichment } = await runSelect(OVERSIZED_BODY, {
        chapters: 'I',
        articles: '1,2',
      });

      // The chapter alone is over the cap; its two nested articles add nothing.
      expect(result.content).toBe(chaptersOnly.result.content);
      expect(result.content!.length).toBe(100_000);
      expect(enrichment.truncated).toBe(true);
      expect(enrichment.notice).toBe(chaptersOnly.enrichment.notice);
      const chapter = result.selected_sections![0]!;
      const onceTotal = OVERSIZED_BODY.slice(chapter.offset, chapter.offset + chapter.chars).trim()
        .length;
      expect(enrichment.notice).toContain(`total ${onceTotal} characters`);
      // Every nested section stays individually addressable after the cut.
      expect(result.selected_sections?.map((s) => s.label)).toEqual([
        'CHAPTER I',
        'Article 1',
        'Article 2',
      ]);
    });

    it('#80: a selection that matches nothing addresses no sections and discloses no cut', async () => {
      const { result, enrichment } = await runSelect(STRUCTURED_BODY, { articles: '99' });

      expect(result.selection?.missed).toEqual(['Article 99']);
      expect(result.selected_sections).toEqual([]);
      expect(result.content).toBeUndefined();
      expect(result.content_chars_returned).toBe(0);
      expect(enrichment.truncated).toBeUndefined();
    });

    it('#80: an unstructured act addresses no sections and still degrades to the floor', async () => {
      const { result } = await runSelect(UNSTRUCTURED_BODY, { articles: '1' }, '62024CJ0629');

      expect(result.structure_detected).toBe(false);
      expect(result.selected_sections).toEqual([]);
      expect(result.has_more).toBe(false);
    });

    it('#80: format renders selection navigation from the per-section addresses, not a contiguous span', async () => {
      const { result } = await runSelect(OVERSIZED_BODY, { articles: '1,2' });
      const text = (eurlex_get_document.format!(result)[0] as { text: string }).text;

      // The old rendering claimed a contiguous "characters 0–539833" window over
      // text assembled from disjoint slices.
      expect(text).not.toMatch(/characters \d+–\d+/);
      expect(text).toContain('disjoint');
      // Each matched section's own address reaches the text channel too.
      for (const section of result.selected_sections ?? []) {
        expect(text).toContain(`${section.label} — offset ${section.offset}, ${section.chars}`);
      }
      // Both channels carry the same capped body — no second, differently sized cut.
      expect(text).toContain(result.content!);
      expect(text).not.toContain(OVERSIZED_BODY.slice(-200));
    });

    it('#80: format renders an outline as a structure line, never a zero-length body window', async () => {
      mockStructured();
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      const result = await eurlex_get_document.handler(
        eurlex_get_document.input.parse({ celex_number: '32016R0679', outline: true }),
        ctx,
      );
      const text = (eurlex_get_document.format!(result)[0] as { text: string }).text;

      expect(result.content_chars_returned).toBe(0);
      expect(text).not.toContain('characters 0–0');
      expect(text).not.toMatch(/characters \d+–\d+/);
      expect(text).toContain('structure only');
      expect(text).toContain(`${STRUCTURED_BODY.length}-character`);
    });

    it('format renders a selection miss notice pointing at the paging floor', () => {
      const output = {
        celex_number: '32016R0679',
        content_mode: 'paged',
        content_available: true,
        content_status: 'available' as const,
        has_more: false,
        language: 'EN',
        content_format: 'html',
        content_chars_total: 500,
        structure_detected: true,
        selection: { requested: ['Article 99'], matched: [], missed: ['Article 99'] },
      };
      const text = (eurlex_get_document.format!(output)[0] as { text: string }).text;
      expect(text).toContain('Selection');
      expect(text).toContain('Not found: Article 99');
      expect(text).toContain('content_mode "full"');
    });
  });

  // --- #107: headings are read in the language the body is served in ---

  describe('outline and select in the served language (#107)', () => {
    /** Mock one body served in `language`, whatever was requested. */
    const serve = (content: string, language: string, format = 'html') => {
      mockSparqlQuery.mockImplementation(async (q: string) =>
        isResolutionQuery(q) ? resolutionRows(q) : [makeMetaBinding({ celex: '32024R1689' })],
      );
      mockFetchContent.mockResolvedValue({ content, contentAvailable: true, format, language });
    };
    const call = async (args: Record<string, unknown>) => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      const result = await eurlex_get_document.handler(
        eurlex_get_document.input.parse({ celex_number: '32024R1689', ...args }),
        ctx,
      );
      const text = (eurlex_get_document.format!(result)[0] as { text: string }).text;
      return { result, text, enrichment: getEnrichment(ctx) };
    };

    it('outlines a French act, "Article premier" as article 1, on both surfaces', async () => {
      serve(actHtml(AI_ACT_HEADINGS.FR), 'FR');
      const { result, text } = await call({ language: 'fr', outline: true });

      expect(result.structure_detected).toBe(true);
      // The recitals collapse into one English-labelled entry by default (#118).
      expect(result.outline?.map((h) => `${h.kind} ${h.number}`)).toEqual([
        'recital 1–2',
        'chapter I',
        'section 1',
        'article 1',
        'article 2',
        'chapter IV',
        'annex I',
      ]);
      expect(text).toContain('7 sections detected');
      expect(text).toContain('[recital 1–2] Recitals 1–2');
      expect(text).toContain('[article 1] Article 1: Subject matter');
      expect(text).toContain('[annex I] ANNEX I: List of legislation');
    });

    it('selects sections of a German act on both surfaces', async () => {
      const body = actHtml(AI_ACT_HEADINGS.DE);
      serve(body, 'DE');
      const { result, text } = await call({
        language: 'DE',
        select: { articles: '1', chapters: '4', annexes: 'I' },
      });

      expect(result.selection).toEqual({
        requested: ['Article 1', 'CHAPTER 4', 'ANNEX I'],
        matched: ['Article 1', 'CHAPTER IV', 'ANNEX I'],
        missed: [],
      });
      expect(result.content).toContain('Artikel 1');
      expect(result.content).not.toContain('Artikel 2');
      // The annex runs to the end of the body; its address stops there.
      const annex = result.selected_sections?.at(-1);
      expect(annex!.offset + annex!.chars).toBe(body.length);
      expect(text).toContain('Returned: Article 1, CHAPTER IV, ANNEX I.');
      expect(text).toContain('Section addresses');
    });

    it('reads the headings of the English fallback when the requested language is unavailable', async () => {
      // French and English share "Article", not "CHAPTER": read as French, the
      // English chapter and annex would be lost.
      serve(actHtml(AI_ACT_HEADINGS.EN), 'EN');
      const { result } = await call({ language: 'FR', outline: true });

      expect(result.requested_language).toBe('FR');
      expect(result.outline?.filter((h) => h.kind !== 'recital').map((h) => h.label)).toEqual([
        'CHAPTER I',
        'Section 1',
        'Article 1',
        'Article 2',
        'CHAPTER IV',
        'ANNEX I',
      ]);
    });

    it('selects "Article premier" by number in a French Formex body', async () => {
      const formex =
        '<ARTICLE IDENTIFIER="001"><TI.ART>Article premier</TI.ART><ALINEA>Un.</ALINEA></ARTICLE><ARTICLE IDENTIFIER="002"><TI.ART>Article 2</TI.ART><ALINEA>Deux.</ALINEA></ARTICLE>';
      serve(formex, 'FR', 'xml');
      const { result, text } = await call({
        language: 'FR',
        format: 'xml',
        select: { articles: '1' },
      });

      // Labelled in English, as in html and markdown, whatever the heading text.
      expect(result.selection?.matched).toEqual(['Article 1']);
      expect(result.selected_sections?.map((s) => s.label)).toEqual(['Article 1']);
      expect(result.content).toContain('Article premier');
      expect(result.content).toContain('Un.');
      expect(result.content).not.toContain('Deux.');
      expect(text).toContain('Returned: Article 1.');
    });

    it('reads a selector written with the served language’s kind words, on both surfaces', async () => {
      serve(actHtml(AI_ACT_HEADINGS.DE), 'DE');
      const { result, text } = await call({
        language: 'DE',
        select: { articles: 'Artikel 2', chapters: 'Kapitel IV' },
      });
      expect(result.selection).toEqual({
        requested: ['Article 2', 'CHAPTER IV'],
        matched: ['Article 2', 'CHAPTER IV'],
        missed: [],
      });
      expect(result.content).toContain('Artikel 2');
      expect(result.content).not.toContain('Artikel 1');
      expect(text).toContain('Returned: Article 2, CHAPTER IV.');
    });

    it('reports an unstructured body and unknown sections as misses, with no body', async () => {
      serve('<p>URTEIL DES GERICHTSHOFS</p>\n<p>Die Klage wird abgewiesen.</p>', 'DE');
      const outline = await call({ language: 'DE', outline: true });
      expect(outline.result.outline).toEqual([]);
      expect(outline.result.structure_detected).toBe(false);
      expect(outline.text).toContain('No act structure detected');

      serve(actHtml(AI_ACT_HEADINGS.DE), 'DE');
      // Another language's kind word is not read, so the token is no number here.
      const { result, text } = await call({
        language: 'DE',
        select: { articles: '99,cikk 1' },
      });
      expect(result.selection?.missed).toEqual(['Article 99', 'Article CIKK 1']);
      expect(result.content).toBeUndefined();
      expect(text).toContain('no such section in this act');
    });

    it('caps a selection in any language at the body ceiling', async () => {
      const body = actHtml(AI_ACT_HEADINGS.HU).replace(
        'Body one.',
        `Body one. ${'x'.repeat(120_000)}`,
      );
      serve(body, 'HU');
      const { result, enrichment } = await call({ language: 'HU', select: { chapters: 'I' } });

      expect(result.selection?.matched).toEqual(['CHAPTER I']);
      expect(result.content_chars_returned).toBe(100_000);
      expect(enrichment).toMatchObject({ truncated: true, cap: 100_000 });
    });
  });

  // --- #106 quoted amending text, #118 collapsed recitals ---

  describe('quoted amending text (#106) and the recital run (#118)', () => {
    /** Mock one body; a Markdown body carries its headings, read against the HTML it was rendered from. */
    const serve = (content: string, format = 'html', sourceHtml?: string) => {
      mockSparqlQuery.mockImplementation(async (q: string) =>
        isResolutionQuery(q) ? resolutionRows(q) : [makeMetaBinding({ celex: '32015R2120' })],
      );
      mockFetchContent.mockResolvedValue({
        content,
        contentAvailable: true,
        format,
        language: 'EN',
        ...(sourceHtml
          ? { headings: parseActStructure(content, 'markdown', 'EN', sourceHtml) }
          : {}),
      });
    };
    /** Run through the full contract, returning both surfaces and the enrichment. */
    const call = async (args: Record<string, unknown>) => {
      const response = await runToolContract(eurlex_get_document, {
        celex_number: '32015R2120',
        ...args,
      });
      expect(response.isError).toBeFalsy();
      const text = response.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      return { result: eurlex_get_document.output.parse(response.structuredContent), text };
    };
    const AMENDING_MD = htmlToMarkdown(AMENDING_HTML);
    const OWN = ['Recitals 1–2', 'Article 1', 'Article 2', 'Article 3', 'ANNEX'];

    it.each([
      ['html', AMENDING_HTML, undefined, OWN],
      ['markdown', AMENDING_MD, AMENDING_HTML, OWN],
      ['xml', AMENDING_FORMEX, undefined, OWN.slice(0, -1)],
    ] as const)(
      '%s: outlines only the act’s own headings, on both surfaces',
      async (format, content, html, own) => {
        serve(content, format, html);
        const { result, text } = await call({ format, outline: true });

        expect(result.outline?.map((h) => h.label)).toEqual(own);
        for (const h of result.outline ?? []) {
          expect(text).toContain(`\`offset ${h.offset}\` — [${h.kind} ${h.number}] ${h.label}`);
        }
        expect(text).not.toMatch(/Article 6B|Article 19|Section 4|ANNEX II/i);
      },
    );

    it('markdown: the amending article spans its quoted text and a quoted-only number misses', async () => {
      serve(AMENDING_MD, 'markdown', AMENDING_HTML);
      const { result, text } = await call({
        format: 'markdown',
        select: { articles: '2,19' },
      });

      expect(result.selection).toEqual({
        requested: ['Article 2', 'Article 19'],
        matched: ['Article 2'],
        missed: ['Article 19'],
      });
      expect(result.content).toContain('Quoted nineteen.');
      expect(result.content).toContain('Amending article tail.');
      expect(result.content).not.toContain('Body three.');
      // The address runs to the act's own Article 3.
      const [section] = result.selected_sections ?? [];
      expect(AMENDING_MD.slice(section!.offset + section!.chars)).toMatch(/^Article 3\n/);
      expect(text).toContain('Not found: Article 19 — no such section in this act');
    });

    it('caps an amending article widened past the body ceiling, addressing it whole', async () => {
      const long = AMENDING_HTML.replace('Quoted six a.', `Quoted six a. ${'q'.repeat(120_000)}`);
      serve(long);
      const { result, text } = await call({ select: { articles: '2' } });

      expect(result.content_chars_returned).toBe(100_000);
      expect(result.has_more).toBe(false);
      const [section] = result.selected_sections ?? [];
      expect(section!.chars).toBeGreaterThan(120_000);
      expect(long.slice(section!.offset + section!.chars)).toMatch(
        /^<p class="oj-ti-art">Article 3/,
      );
      // The cut is disclosed once, by the notice in the enrichment trailer (#230).
      expect(text).toContain('were cut at the 100000-character body cap');
      expect(text).not.toContain('Capped at');
    });

    /** A preamble of `n` recitals in CONVEX numbering tables, then one chapter and article. */
    const withRecitals = (n: number) =>
      [
        '<p class="oj-doc-ti">REGULATION (EU) 2016/679</p>',
        ...Array.from({ length: n }, (_, i) =>
          [
            '<table width="100%" border="0"><col width="4%"/><col width="96%"/><tbody><tr>',
            `<td valign="top"><p class="oj-normal">(${i + 1})</p></td>`,
            `<td valign="top"><p class="oj-normal">Recital body ${i + 1}.</p></td>`,
            '</tr></tbody></table>',
          ].join('\n'),
        ),
        '<p class="oj-ti-section-1">CHAPTER I</p>',
        '<p class="oj-ti-section-2">General provisions</p>',
        '<p class="oj-ti-art">Article 1</p>',
        '<p class="oj-sti-art">Subject-matter</p>',
        '<p class="oj-normal">Article body.</p>',
      ].join('\n');

    it('collapses the recital run into one entry at recital 1, on both surfaces', async () => {
      const body = withRecitals(5);
      serve(body);
      const { result, text } = await call({ outline: true });

      const [run, ...rest] = result.outline ?? [];
      expect(run).toEqual({
        kind: 'recital',
        number: '1–5',
        label: 'Recitals 1–5',
        // The cell and its paragraph share a line, so the paragraph tag starts the
        // recital's line in html (#126).
        offset: body.indexOf('<p class="oj-normal">(1)</p>'),
      });
      expect(rest.map((h) => h.label)).toEqual(['CHAPTER I', 'Article 1']);
      expect(text).toContain(`\`offset ${run!.offset}\` — [recital 1–5] Recitals 1–5`);
      expect(text).toContain('3 sections detected');
    });

    it('lists every recital with include_recitals: true', async () => {
      serve(withRecitals(5));
      const { result, text } = await call({ outline: true, include_recitals: true });

      expect(result.outline?.map((h) => h.label)).toEqual([
        'Recital 1',
        'Recital 2',
        'Recital 3',
        'Recital 4',
        'Recital 5',
        'CHAPTER I',
        'Article 1',
      ]);
      expect(text).toContain('[recital 3] Recital 3');
      expect(text).not.toContain('Recitals 1–5');
    });

    it('keeps a lone recital as its own entry, and an outline without recitals unchanged', async () => {
      serve(withRecitals(1));
      expect((await call({ outline: true })).result.outline?.[0]).toMatchObject({
        number: '1',
        label: 'Recital 1',
      });

      serve(withRecitals(0));
      const without = (await call({ outline: true })).result.outline;
      serve(withRecitals(0));
      expect((await call({ outline: true, include_recitals: true })).result.outline).toEqual(
        without,
      );
      expect(without?.map((h) => h.label)).toEqual(['CHAPTER I', 'Article 1']);
    });

    it('select still reaches a single recital while the outline collapses them', async () => {
      const body = withRecitals(5);
      serve(body);
      const { result } = await call({ select: { recitals: '5' } });

      expect(result.selection?.matched).toEqual(['Recital 5']);
      expect(result.content).toContain('Recital body 5.');
      expect(result.content).not.toContain('Recital body 4.');
      expect(result.content).not.toContain('CHAPTER I');
    });

    it('returns an empty outline for an unstructured body either way', async () => {
      serve('<p>JUDGMENT OF THE COURT</p>\n<p>(1) The action is dismissed.</p>');
      const { result, text } = await call({ outline: true, include_recitals: true });
      expect(result.outline).toEqual([]);
      expect(text).toContain('No act structure detected');
    });

    it('ignores include_recitals outside outline mode, even past the end of the body', async () => {
      const body = withRecitals(3);
      serve(body);
      const { result, text } = await call({ include_recitals: true, offset: body.length + 10 });

      expect(result.outline).toBeUndefined();
      expect(result.content).toBeUndefined();
      expect(result.content_offset).toBe(body.length);
      expect(result.has_more).toBe(false);
      expect(text).toContain('past the end');
    });

    it('rejects a non-boolean include_recitals', () => {
      expect(() =>
        eurlex_get_document.input.parse({ celex_number: '32016R0679', include_recitals: 'yes' }),
      ).toThrow();
    });

    it('states that select ignores offset/limit and is capped', () => {
      const shape = eurlex_get_document.input.shape;
      expect(shape.select.description).toContain('offset and limit do not apply');
      expect(shape.select.description).toContain('capped at 100000 characters');
      expect(shape.select.description).toContain('selected_sections');
      expect(shape.limit.description).toContain('select ignores it');
    });
  });

  // --- #127 a Markdown body's headings come from the content service ---

  describe('Markdown headings from the content service (#127)', () => {
    const CONTENT = 'REGULATION\n\nArticle 1\n\nBody one.\n\nArticle 2\n\nBody two.';
    const serve = (headings: unknown[] | undefined, format = 'markdown') => {
      mockSparqlQuery.mockImplementation(async (q: string) =>
        isResolutionQuery(q) ? resolutionRows(q) : [makeMetaBinding({ celex: '32016R0679' })],
      );
      mockFetchContent.mockResolvedValue({
        content: CONTENT,
        contentAvailable: true,
        format,
        language: 'EN',
        ...(headings ? { headings } : {}),
      });
    };
    const call = async (args: Record<string, unknown>) => {
      const response = await runToolContract(eurlex_get_document, {
        celex_number: '32016R0679',
        ...args,
      });
      expect(response.isError).toBeFalsy();
      const text = response.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      return { result: eurlex_get_document.output.parse(response.structuredContent), text };
    };
    /** Differs from what the body parses to, so a reparse would show. */
    const SERVED = [
      {
        kind: 'article',
        label: 'Article 7',
        number: '7',
        offset: CONTENT.indexOf('Article 2'),
        title: 'Served',
      },
    ];

    it('outlines the served heading list rather than reparsing the body, on both surfaces', async () => {
      serve(SERVED);
      const { result, text } = await call({ format: 'markdown', outline: true });

      expect(result.outline).toEqual(SERVED);
      expect(result.structure_detected).toBe(true);
      expect(result.content_chars_total).toBe(CONTENT.length);
      expect(text).toContain(`\`offset ${SERVED[0]?.offset}\` — [article 7] Article 7: Served`);
      expect(text).not.toContain('Article 1');
    });

    it('selects against the served heading list, on both surfaces', async () => {
      serve(SERVED);
      const { result, text } = await call({ format: 'markdown', select: { articles: '7,1' } });

      expect(result.selection).toEqual({
        requested: ['Article 7', 'Article 1'],
        matched: ['Article 7'],
        missed: ['Article 1'],
      });
      expect(result.content).toBe('Article 2\n\nBody two.');
      expect(text).toContain('Not found: Article 1');
    });

    it('reports an empty served heading list as no structure, on both surfaces', async () => {
      serve([]);
      const { result, text } = await call({ format: 'markdown', outline: true });

      expect(result.outline).toEqual([]);
      expect(result.structure_detected).toBe(false);
      expect(text).toContain('No act structure detected in the');
    });

    it('parses an html body itself, which arrives without headings', async () => {
      serve(undefined, 'html');
      const { result } = await call({ format: 'html', outline: true });

      expect(result.outline?.map((h) => h.label)).toEqual(['Article 1', 'Article 2']);
    });

    it('ends a selected section at a served boundary, on both surfaces (#153)', async () => {
      const headings = parseActStructure(CONTENT, 'markdown', 'EN');
      serve(headings);
      mockFetchContent.mockResolvedValue({
        content: CONTENT,
        contentAvailable: true,
        format: 'markdown',
        language: 'EN',
        headings,
        boundaries: [CONTENT.indexOf('Body two.')],
      });
      const { result, text } = await call({ format: 'markdown', select: { articles: '2' } });

      const offset = CONTENT.indexOf('Article 2');
      expect(result.content).toBe('Article 2');
      expect(result.selected_sections).toEqual([{ label: 'Article 2', offset, chars: 11 }]);
      expect(text).toContain(`Article 2 — offset ${offset}, 11 chars`);
      expect(text).not.toContain('Body two.');
    });
  });

  // --- #153 an act's final part and a consolidated text's trailing notes ---

  describe('the final part and trailing notes end no section (#153)', () => {
    const serve = (celex: string, content: string, format: string, language = 'EN') => {
      mockSparqlQuery.mockImplementation(async (q: string) =>
        isResolutionQuery(q)
          ? resolutionRows(q)
          : isConsolidationLookup(q)
            ? [{ requested: { type: 'uri', value: `${CELLAR}${celex}` } }]
            : [makeMetaBinding({ celex })],
      );
      mockFetchContent.mockResolvedValue({ content, contentAvailable: true, format, language });
    };
    const call = async (celex: string, args: Record<string, unknown>) => {
      const response = await runToolContract(eurlex_get_document, { celex_number: celex, ...args });
      expect(response.isError).toBeFalsy();
      const text = response.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      return { result: eurlex_get_document.output.parse(response.structuredContent), text };
    };
    const FINAL_PART = '<div class="eli-subdivision" id="fnp_1">';

    it('html: the last article stops before "Done at", on both surfaces', async () => {
      serve('32019L1937', DIRECTIVE_OJ_HTML, 'html');
      const { result, text } = await call('32019L1937', { select: { articles: '29' } });

      const heading = DIRECTIVE_OJ_HTML.indexOf(
        '<p id="d1e2639-17-1" class="oj-ti-art">Article 29',
      );
      const offset = DIRECTIVE_OJ_HTML.lastIndexOf('\n', heading) + 1;
      const chars = DIRECTIVE_OJ_HTML.indexOf(FINAL_PART) - offset;
      expect(result.selected_sections).toEqual([{ label: 'Article 29', offset, chars }]);
      expect(result.content).toBe(DIRECTIVE_OJ_HTML.slice(offset, offset + chars).trim());
      expect(result.content).toContain('This Directive is addressed to the Member States.');
      expect(result.content).not.toContain('Done at Strasbourg');
      expect(text).toContain(`Article 29 — offset ${offset}, ${chars} chars`);
      expect(text).not.toContain('Done at Strasbourg');
    });

    it('html: the last chapter ends at the same offset and still holds its last article in one slice (#88)', async () => {
      serve('32019L1937', DIRECTIVE_OJ_HTML, 'html');
      const { result, text } = await call('32019L1937', {
        select: { chapters: 'VII', articles: '29' },
      });

      const end = DIRECTIVE_OJ_HTML.indexOf(FINAL_PART);
      const [chapter, article] = result.selected_sections ?? [];
      expect(chapter?.label).toBe('CHAPTER VII');
      expect(article?.label).toBe('Article 29');
      expect((chapter?.offset ?? 0) + (chapter?.chars ?? 0)).toBe(end);
      expect((article?.offset ?? 0) + (article?.chars ?? 0)).toBe(end);
      expect(result.content).toBe(DIRECTIVE_OJ_HTML.slice(chapter?.offset, end).trim());
      expect(text).toContain('from 1 disjoint section');
      expect(text).not.toContain('Done at Strasbourg');
    });

    it.each([
      ['EN', GDPR_ARTICLE_99_EN, 'shall be binding in its entirety'],
      ['DE', GDPR_ARTICLE_99_DE, 'Diese Verordnung ist in allen'],
      ['FI', GDPR_ARTICLE_99_FI, 'Tämä asetus on kaikilta'],
      ['ET', GDPR_ARTICLE_99_ET, 'Käesolev määrus on tervikuna'],
      ['LV', GDPR_ARTICLE_99_LV, 'Šī regula uzliek'],
    ] as const)(
      'html %s: Article 99 and CHAPTER XI end where the final part begins, on both surfaces',
      async (language, html, bindingFormula) => {
        serve('32016R0679', html, 'html', language);
        const { result, text } = await call('32016R0679', {
          language,
          select: { chapters: 'XI', articles: '99' },
        });

        const end = html.indexOf(FINAL_PART);
        expect(result.selection?.matched).toEqual(['CHAPTER XI', 'Article 99']);
        expect(result.selected_sections).toHaveLength(2);
        for (const section of result.selected_sections ?? []) {
          expect(section.offset + section.chars).toBe(end);
        }
        // CHAPTER XI holds Article 99, so the two join as one slice ending at the final part.
        const chapter = result.selected_sections?.[0]?.offset;
        expect(result.content).toBe(html.slice(chapter, end).trim());
        for (const surface of [result.content, text]) {
          expect(surface).not.toContain(bindingFormula);
          expect(surface).not.toContain('oj-note');
        }
      },
    );

    it('xml: the last article and chapter stop at </ENACTING.TERMS>, leaving <FINAL> and the annex out', async () => {
      serve('32019L1937', DIRECTIVE_FORMEX, 'xml');
      const { result, text } = await call('32019L1937', {
        format: 'xml',
        select: { chapters: 'VII', articles: '29' },
      });

      const end = DIRECTIVE_FORMEX.indexOf('</ENACTING.TERMS>');
      expect(result.selected_sections).toHaveLength(2);
      for (const section of result.selected_sections ?? []) {
        expect(section.offset + section.chars).toBe(end);
      }
      expect(result.content).toContain('This Directive is addressed to the Member States.');
      for (const surface of [result.content, text]) {
        expect(surface).not.toContain('<FINAL>');
        expect(surface).not.toContain('<ANNEX');
      }
    });

    it('consolidated html: Article 99 leaves out the binding formula and the trailing notes', async () => {
      serve('02016R0679-20160504', GDPR_CONSOLIDATED_HTML, 'html');
      const { result, text } = await call('02016R0679-20160504', { select: { articles: '99' } });

      const [section] = result.selected_sections ?? [];
      expect((section?.offset ?? 0) + (section?.chars ?? 0)).toBe(
        GDPR_CONSOLIDATED_HTML.indexOf(FINAL_PART),
      );
      expect(result.content).toContain('It shall apply from 25 May 2018.');
      for (const surface of [result.content, text]) {
        expect(surface).not.toContain('shall be binding in its entirety');
        expect(surface).not.toContain('separator-short');
      }
    });

    it('leaves the outline of a body with a final part unchanged, on both surfaces', async () => {
      serve('32019L1937', DIRECTIVE_OJ_HTML, 'html');
      const { result, text } = await call('32019L1937', { outline: true });

      const parsed = parseActStructure(DIRECTIVE_OJ_HTML, 'html', 'EN');
      expect(result.outline).toEqual(parsed);
      for (const h of parsed) expect(text).toContain(`\`offset ${h.offset}\``);
    });
  });

  // --- #157 headings inside an annex are not the act's own ---

  describe('headings inside an annex are not the act’s own (#157)', () => {
    const serve = (celex: string, content: string, format: string, sourceHtml?: string) => {
      mockSparqlQuery.mockImplementation(async (q: string) =>
        isResolutionQuery(q)
          ? resolutionRows(q)
          : isConsolidationLookup(q)
            ? [{ requested: { type: 'uri', value: `${CELLAR}${celex}` } }]
            : [makeMetaBinding({ celex })],
      );
      mockFetchContent.mockResolvedValue({
        content,
        contentAvailable: true,
        format,
        language: 'EN',
        ...(sourceHtml
          ? { headings: parseActStructure(content, 'markdown', 'EN', sourceHtml), boundaries: [] }
          : {}),
      });
    };
    const call = async (celex: string, args: Record<string, unknown>) => {
      const response = await runToolContract(eurlex_get_document, { celex_number: celex, ...args });
      expect(response.isError).toBeFalsy();
      const text = response.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      return { result: eurlex_get_document.output.parse(response.structuredContent), text };
    };
    /** The rendered outline, which must announce exactly `count` sections. */
    const outlineText = (text: string, count: number) => {
      const header = `**Outline** — ${count} section${count === 1 ? '' : 's'} detected`;
      expect(text).toContain(header);
      return text.slice(text.indexOf(header));
    };

    it('xml: Annex VIII’s "Section C" and Annex XI’s sections stay out of the outline, while annexes themselves are listed (#157, #273)', async () => {
      serve('32024R1689', AI_ACT_FORMEX, 'xml');
      const { result, text } = await call('32024R1689', { format: 'xml', outline: true });

      expect(result.outline?.map((h) => h.label)).toEqual([
        'CHAPTER XIII',
        'Article 113',
        'ANNEX VIII',
        'ANNEX XI',
      ]);
      expect(outlineText(text, 4)).not.toMatch(/\[section /);
    });

    it('xml: a consolidated appendix’s chapters stay out, outer ANNEX is listed, and chapters "I" misses, on both surfaces (#157, #273)', async () => {
      serve('02019R0947-20250501', DRONES_CONSOLIDATED_FORMEX, 'xml');
      const outline = await call('02019R0947-20250501', { format: 'xml', outline: true });
      expect(outline.result.outline?.map((h) => h.label)).toEqual(['Article 23', 'ANNEX']);

      const { result, text } = await call('02019R0947-20250501', {
        format: 'xml',
        select: { chapters: 'I' },
      });
      expect(result.structure_detected).toBe(true);
      expect(result.selection).toEqual({
        requested: ['CHAPTER I'],
        matched: [],
        missed: ['CHAPTER I'],
      });
      expect(result.content).toBeUndefined();
      expect(text).toContain('Not found: CHAPTER I — no such section in this act');
    });

    it.each([
      ['html', DRONES_CONSOLIDATED_HTML, undefined],
      ['markdown', htmlToMarkdown(DRONES_CONSOLIDATED_HTML), DRONES_CONSOLIDATED_HTML],
    ] as const)(
      '%s: a consolidated appendix’s chapters stay out, and chapters "I" misses, on both surfaces',
      async (format, content, html) => {
        serve('02019R0947-20250501', content, format, html);
        const outline = await call('02019R0947-20250501', { format, outline: true });
        expect(outline.result.outline?.map((h) => h.label)).toEqual(['Article 23', 'ANNEX']);
        expect(outlineText(outline.text, 2)).not.toContain('CHAPTER');

        const { result, text } = await call('02019R0947-20250501', {
          format,
          select: { chapters: 'I' },
        });
        expect(result.selection?.missed).toEqual(['CHAPTER I']);
        expect(text).toContain('Not found: CHAPTER I — no such section in this act');
      },
    );

    it('html: an annex runs past the headings inside it, on both surfaces', async () => {
      const numbered = DRONES_CONSOLIDATED_HTML.replace('>ANNEX</p>', '>ANNEX I</p>');
      serve('02019R0947-20250501', numbered, 'html');
      const { result, text } = await call('02019R0947-20250501', { select: { annexes: 'I' } });

      // The annex ends at the trailing notes, not at the appendix's CHAPTER I inside it.
      const annex = parseActStructure(numbered, 'html', 'EN').find((h) => h.kind === 'annex');
      expect(annex?.label).toBe('ANNEX I');
      const start = annex?.offset ?? -1;
      const end = numbered.indexOf('<hr class="separator-short"/>');
      expect(result.selection?.matched).toEqual(['ANNEX I']);
      expect(result.selected_sections).toEqual([
        { label: 'ANNEX I', offset: start, chars: end - start },
      ]);
      expect(result.content).toBe(numbered.slice(start, end).trim());
      expect(text).toContain(`ANNEX I — offset ${start}, ${end - start} chars`);
      expect(text).toContain('CHAPTER II');
    });

    it('html: an OJ annex’s "Section 1" and "Section 2" stay out of the outline', async () => {
      serve('32024R1689', AI_ACT_ANNEX_HTML, 'html');
      const { result, text } = await call('32024R1689', { outline: true });

      expect(result.outline?.map((h) => h.label)).toEqual(['Article 113', 'ANNEX XI']);
      expect(outlineText(text, 2)).not.toMatch(/\[section /);
    });
  });

  // --- #156 a lone unnumbered annex ---

  describe('a lone unnumbered annex is selected as "ANNEX" (#156)', () => {
    /** Serve a body as the content service does: Markdown with its cached structure. */
    const serve = (celex: string, content: string, format: string, sourceHtml?: string) => {
      mockSparqlQuery.mockImplementation(async (q: string) =>
        isResolutionQuery(q)
          ? resolutionRows(q)
          : isConsolidationLookup(q)
            ? [{ requested: { type: 'uri', value: `${CELLAR}${celex}` } }]
            : [makeMetaBinding({ celex })],
      );
      mockFetchContent.mockResolvedValue({
        content,
        contentAvailable: true,
        format,
        language: 'EN',
        ...(sourceHtml ? readActStructure(content, 'markdown', 'EN', sourceHtml) : {}),
      });
    };
    const call = async (celex: string, args: Record<string, unknown>) => {
      const response = await runToolContract(eurlex_get_document, { celex_number: celex, ...args });
      expect(response.isError).toBeFalsy();
      const text = response.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      const { notice } = response.structuredContent as { notice?: string };
      return { result: eurlex_get_document.output.parse(response.structuredContent), text, notice };
    };
    const directiveMd = htmlToMarkdown(DIRECTIVE_OJ_HTML);
    const whistleblowerMd = htmlToMarkdown(WHISTLEBLOWER_CONSOLIDATED_HTML);

    it.each([
      ['html OJ', '32019L1937', 'html', DIRECTIVE_OJ_HTML, undefined, DIRECTIVE_OJ_HTML.length],
      ['markdown OJ', '32019L1937', 'markdown', directiveMd, DIRECTIVE_OJ_HTML, directiveMd.length],
      [
        'html consolidated',
        '02019L1937-20241230',
        'html',
        WHISTLEBLOWER_CONSOLIDATED_HTML,
        undefined,
        WHISTLEBLOWER_CONSOLIDATED_HTML.indexOf('<hr class="separator-short"/>'),
      ],
      [
        'markdown consolidated',
        '02019L1937-20241230',
        'markdown',
        whistleblowerMd,
        WHISTLEBLOWER_CONSOLIDATED_HTML,
        whistleblowerMd.indexOf('( 1 ) Directive 2008/52/EC'),
      ],
    ] as const)(
      '%s: "ANNEX" and "annex" select the lone annex to its end, on both surfaces',
      async (_, celex, format, content, html, end) => {
        serve(celex, content, format, html);
        const annex = parseActStructure(content, format, 'EN', html).find(
          (h) => h.kind === 'annex',
        );
        expect(annex).toMatchObject({ number: '', label: 'ANNEX' });
        const offset = annex?.offset ?? -1;

        for (const annexes of ['ANNEX', 'annex']) {
          const { result, text, notice } = await call(celex, { format, select: { annexes } });
          expect(result.selection).toEqual({
            requested: ['ANNEX'],
            matched: ['ANNEX'],
            missed: [],
          });
          expect(result.selected_sections).toEqual([
            { label: 'ANNEX', offset, chars: end - offset },
          ]);
          expect(result.content).toBe(content.slice(offset, end).trim());
          expect(text).toContain(`ANNEX — offset ${offset}, ${end - offset} chars`);
          for (const surface of [result.content, text]) {
            expect(surface).toContain('Part I');
            expect(surface).not.toContain('Directive 2008/52/EC');
          }
          expect(text).not.toContain('Not found');
          expect(notice).toBeUndefined();
        }
      },
    );

    it.each([
      ['html', AI_ACT_ANNEX_HTML, undefined],
      ['markdown', htmlToMarkdown(AI_ACT_ANNEX_HTML), AI_ACT_ANNEX_HTML],
    ] as const)(
      '%s: "ANNEX" misses on an act with numbered annexes, naming them, on both surfaces',
      async (format, content, html) => {
        serve('32024R1689', content, format, html);
        const { result, text, notice } = await call('32024R1689', {
          format,
          select: { annexes: 'ANNEX' },
        });

        expect(result.selection).toEqual({ requested: ['ANNEX'], matched: [], missed: ['ANNEX'] });
        expect(result.content).toBeUndefined();
        expect(notice).toBe(
          'No lone unnumbered annex matches "ANNEX": this act\'s annexes are numbered (ANNEX XI). Select one by its number, e.g. annexes: "XI".',
        );
        expect(text).toContain('Not found: ANNEX — no such section in this act');
        expect(text).toContain(notice as string);
      },
    );

    it('xml: "ANNEX" selects a lone unnumbered annex, and misses with numbered-annex guidance when annexes are numbered (#156, #273)', async () => {
      serve('32019L1937', DIRECTIVE_FORMEX, 'xml');
      const lone = await call('32019L1937', {
        format: 'xml',
        select: { annexes: 'ANNEX' },
      });

      expect(lone.result.selection).toEqual({
        requested: ['ANNEX'],
        matched: ['ANNEX'],
        missed: [],
      });
      expect(lone.result.content?.startsWith('<ANNEX ')).toBe(true);
      expect(lone.result.content?.endsWith('</ANNEX>')).toBe(true);
      expect(lone.notice).toBeUndefined();

      serve('32024R1689', AI_ACT_FORMEX, 'xml');
      const numbered = await call('32024R1689', {
        format: 'xml',
        select: { annexes: 'ANNEX' },
      });
      expect(numbered.result.selection?.missed).toEqual(['ANNEX']);
      expect(numbered.notice).toBe(
        'No lone unnumbered annex matches "ANNEX": this act\'s annexes are numbered (ANNEX VIII, ANNEX XI). Select one by its number, e.g. annexes: "VIII".',
      );
      expect(numbered.text).toContain(numbered.notice as string);
    });
  });

  // --- #120 legacy chrome and consolidated labels, #126 one-line legacy html ---

  describe('legacy text/html and consolidated bodies (#120, #126)', () => {
    const serve = (content: string, format = 'html', sourceHtml?: string) => {
      mockSparqlQuery.mockImplementation(async (q: string) =>
        isResolutionQuery(q) ? resolutionRows(q) : [makeMetaBinding({ celex: '31995L0046' })],
      );
      mockFetchContent.mockResolvedValue({
        content,
        contentAvailable: true,
        format,
        language: 'EN',
        ...(sourceHtml
          ? { headings: parseActStructure(content, 'markdown', 'EN', sourceHtml) }
          : {}),
      });
    };
    const call = async (args: Record<string, unknown>) => {
      const response = await runToolContract(eurlex_get_document, {
        celex_number: '31995L0046',
        ...args,
      });
      expect(response.isError).toBeFalsy();
      const text = response.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      return { result: eurlex_get_document.output.parse(response.structuredContent), text };
    };
    const LEGACY_MD = htmlToMarkdown(LEGACY_ACT_HTML);
    const LEGACY_OUTLINE = [
      'Recitals 1–2',
      'CHAPTER I',
      'Article 1',
      'Article 2',
      'Section I',
      'Article 6',
      'ANNEX',
    ];

    it.each([
      ['html', LEGACY_ACT_HTML, undefined],
      ['markdown', LEGACY_MD, LEGACY_ACT_HTML],
    ] as const)('%s: outlines a legacy body, on both surfaces', async (format, content, html) => {
      serve(content, format, html);
      const { result, text } = await call({ format, outline: true });

      expect(result.structure_detected).toBe(true);
      expect(result.outline?.map((h) => h.label)).toEqual(LEGACY_OUTLINE);
      for (const h of result.outline ?? []) {
        expect(text).toContain(`\`offset ${h.offset}\` — [${h.kind} ${h.number}] ${h.label}`);
      }
      expect(result.outline?.find((h) => h.label === 'Article 6')?.title).toBe('"Mere conduit"');
    });

    it('html: selects a legacy article at its own paragraph tag, on both surfaces', async () => {
      serve(LEGACY_ACT_HTML);
      const { result, text } = await call({ select: { articles: '2,99' } });

      expect(result.selection).toEqual({
        requested: ['Article 2', 'Article 99'],
        matched: ['Article 2'],
        missed: ['Article 99'],
      });
      expect(result.content?.startsWith('<p>Article 2 </p><p>Definitions</p>')).toBe(true);
      const [section] = result.selected_sections ?? [];
      expect(section?.offset).toBe(LEGACY_ACT_HTML.indexOf('<p>Article 2 </p>'));
      expect(text).toContain('<p>Article 2 </p><p>Definitions</p>');
      expect(text).toContain('Not found: Article 99 — no such section in this act');
    });

    it.each([
      ['html', LEGACY_TWO_CHAPTER_ACT_HTML, undefined],
      ['markdown', htmlToMarkdown(LEGACY_TWO_CHAPTER_ACT_HTML), LEGACY_TWO_CHAPTER_ACT_HTML],
    ] as const)(
      '%s: selects a legacy chapter headed with its inline title, on both surfaces (#130)',
      async (format, content, html) => {
        serve(content, format, html);
        const { result, text } = await call({ format, select: { chapters: 'II' } });

        expect(result.selection).toEqual({
          requested: ['CHAPTER II'],
          matched: ['CHAPTER II'],
          missed: [],
        });
        expect(result.content).toMatch(/^(?:<p>)?CHAPTER II GENERAL RULES ON THE LAWFULNESS/);
        expect(result.content).toContain('Article 7');
        expect(result.content).not.toContain('ANNEX');
        expect(text).toContain('CHAPTER II GENERAL RULES ON THE LAWFULNESS');
      },
    );

    it('html: a one-line body with no headings outlines as empty, on both surfaces', async () => {
      serve('<html><body><p>Judgment of the Court</p><p>(1) The request.</p></body></html>');
      const { result, text } = await call({ outline: true });

      expect(result.structure_detected).toBe(false);
      expect(result.outline).toEqual([]);
      expect(text).toContain('No act structure detected');
    });

    it('markdown: a legacy body opens at its CELEX heading, on both surfaces', async () => {
      serve(LEGACY_MD, 'markdown', LEGACY_ACT_HTML);
      const { result, text } = await call({
        format: 'markdown',
        content_mode: 'paged',
        limit: 200,
      });

      expect(result.content?.startsWith('# 31995L0046\n')).toBe(true);
      expect(text).toContain('# 31995L0046');
      expect(text).not.toContain('Avis juridique');
    });

    it('markdown: a consolidated article reads each point on its label’s line', async () => {
      serve(htmlToMarkdown(CONSOLIDATED_ACT_HTML), 'markdown', CONSOLIDATED_ACT_HTML);
      const { result, text } = await call({ format: 'markdown', select: { articles: '30' } });

      expect(result.selection?.matched).toEqual(['Article 30']);
      for (const line of [
        '(a) the name and contact details of the controller;',
        '(i) the first purpose;',
        '— their government.',
      ]) {
        expect(result.content).toContain(line);
        expect(text).toContain(line);
      }
      expect(result.content).not.toMatch(/^\(\w+\) *$/m);
    });
  });

  // --- #33 authors, #34 work_uri, #29 staleness/resolve ---

  describe('authors (#33), work_uri (#34), staleness + resolve (#29)', () => {
    type SparqlRows = Array<Record<string, { type: string; value: string }>>;
    const CB = 'http://publications.europa.eu/resource/authority/corporate-body';
    /** A single-column binding row (dimension / consolidation / deref queries). */
    const row = (field: string, value: string): SparqlRows[number] => ({
      [field]: { type: 'uri', value },
    });
    /** An agent-query row for a `cdm:work_created_by_agent` value and its English label. */
    const creator = (value: string, label?: string): SparqlRows[number] => ({
      agent: { type: 'uri', value },
      role: { type: 'literal', value: 'creator' },
      ...(label ? { agentLabel: { type: 'literal', value: label } } : {}),
    });

    /**
     * Route the shared SPARQL mock by query content. The handler issues a CELEX
     * resolution (#97), a core metadata query plus one query per multi-valued
     * dimension (#33), a work_uri deref (#34), and a consolidation lookup (#109), so a
     * single blanket return can't exercise them independently.
     */
    /**
     * What marks the miss path's probe for a resource of a CDM work class (#158, #228):
     * its `?type` test, which the owner lookup's work-alias arm (#233) words as `?workType`.
     */
    const WORK_PROBE = '?type <http://www.w3.org/2000/01/rdf-schema#subClassOf>* cdm:work';
    const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
    /** The probe's row for a URI CELLAR holds and types as a CDM work. */
    const WORK_PROBE_ROW = {
      ...row('p', RDF_TYPE),
      ...row('type', 'http://publications.europa.eu/ontology/cdm#work'),
    };
    const routeSparql = (routes: {
      eli?: SparqlRows;
      /** The work probe's answer: a row when the URI is a CDM work. */
      workExists?: SparqlRows;
      workUriDeref?: SparqlRows;
      /** The miss path's expression/manifestation/item → owning work lookup (#158, #228). */
      owner?: SparqlRows;
      core?: SparqlRows;
      citation?: SparqlRows;
      author?: SparqlRows;
      legalBasis?: SparqlRows;
      eurovoc?: SparqlRows;
      consolidation?: SparqlRows;
      /** The work a CELEX resolves to, where it is not `…/cellar/{CELEX}`. */
      celexWorks?: Record<string, string>;
    }) => {
      mockSparqlQuery.mockImplementation((query: string) => {
        if (isResolutionQuery(query)) {
          return Promise.resolve(
            resolutionRows(query, (celex) => routes.celexWorks?.[celex] ?? `${CELLAR}${celex}`),
          );
        }
        // The citation query (#173) reads the ELI and the OJ pages' manifestations,
        // so it is told apart by its dates-of-effect aggregate before those routes.
        if (query.includes('AS ?datesOfEffect)')) return Promise.resolve(routes.citation ?? []);
        if (query.includes('cdm:resource_legal_eli')) return Promise.resolve(routes.eli ?? []);
        if (query.includes('cdm:act_consolidated_based_on_resource_legal'))
          return Promise.resolve(routes.consolidation ?? []);
        if (query.includes('cdm:work_created_by_agent'))
          return Promise.resolve(routes.author ?? []);
        if (query.includes('cdm:resource_legal_based_on_resource_legal'))
          return Promise.resolve(routes.legalBasis ?? []);
        if (query.includes('cdm:work_is_about_concept_eurovoc'))
          return Promise.resolve(routes.eurovoc ?? []);
        if (query.includes('cdm:manifestation_manifests_expression'))
          return Promise.resolve(routes.owner ?? []);
        if (query.includes('cdm:expression_belongs_to_work'))
          return Promise.resolve(routes.core ?? []);
        if (query.includes(WORK_PROBE)) return Promise.resolve(routes.workExists ?? []);
        return Promise.resolve(routes.workUriDeref ?? []); // work_uri → CELEX deref
      });
    };

    // --- #33: co-legislator authors and no cross-product truncation ---

    it('#33: surfaces all co-legislator authors, not just the first', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      routeSparql({
        core: [makeMetaBinding({ celex: '32016R0679', title: 'GDPR' })],
        author: [
          creator(`${CB}/EP`, 'European Parliament'),
          creator(`${CB}/CONSIL`, 'Council of the European Union'),
        ],
      });

      const input = eurlex_get_document.input.parse({
        celex_number: '32016R0679',
        content_mode: 'metadata_only',
      });
      const result = await eurlex_get_document.handler(input, ctx);

      // Full set present regardless of order; primary is one of them.
      const authors = ['European Parliament', 'Council of the European Union'];
      expect(result.author_institutions).toEqual(expect.arrayContaining(authors));
      expect(result.author_institutions).toHaveLength(2);
      expect(authors).toContain(result.author_institution);

      // format() surfaces the full set (parity).
      const text = (eurlex_get_document.format!(result)[0] as { text: string }).text;
      expect(text).toContain('European Parliament');
      expect(text).toContain('Council of the European Union');
    });

    // --- #103: every authority-code author renders as its English prefLabel ---

    it.each([
      [
        '22026A00757',
        [
          ['corporate-body/EURUN', 'European Union'],
          ['country/AUT', 'Austria'],
          ['country/SWE', 'Sweden'],
        ],
      ],
      ['71991L0683NLD_87862', [['country/NLD', 'Netherlands']]],
      [
        '91980E001013',
        [
          ['corporate-body/EP', 'European Parliament'],
          ['fd_013/VAN-MIERT', 'VAN MIERT'],
        ],
      ],
      ['51988AC0454', [['corporate-body/EESC', 'European Economic and Social Committee']]],
    ])('#103: %s names its authors by label on both channels', async (celex, codes) => {
      const AUTHORITY = 'http://publications.europa.eu/resource/authority/';
      routeSparql({
        core: [makeMetaBinding({ celex, title: 'A work' })],
        author: codes.map(([code, label]) => creator(`${AUTHORITY}${code}`, label)),
      });

      const result = await runToolContract(eurlex_get_document, {
        celex_number: celex,
        content_mode: 'metadata_only',
      });
      const structured = eurlex_get_document.output.parse(result.structuredContent);
      const labels = codes.map(([, label]) => label as string);
      expect(structured.author_institutions).toEqual(labels);
      expect(structured.author_institution).toBe(labels[0]);
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain(`**Authors:** ${labels.join(', ')}`);
      const authorLines = text.split('\n').filter((line) => line.startsWith('**Author'));
      for (const [code] of codes) {
        const bare = (code as string).split('/').pop() as string;
        expect(structured.author_institutions).not.toContain(bare);
        for (const line of authorLines) expect(line).not.toMatch(new RegExp(`\\b${bare}\\b`));
      }
    });

    // --- #95: sector-6 works name their authoring court, not its authority code ---

    it.each([
      ['62012CJ0131', 'CJ', 'Court of Justice'],
      ['62019TJ0795', 'GCEU', 'General Court'],
      ['62006FO0063', 'CST', 'Civil Service Tribunal'],
      ['62004TB0293', 'CFI', 'Court of First Instance'],
    ])('#95: %s names its author %s as "%s" in both channels', async (celex, code, name) => {
      routeSparql({
        core: [makeMetaBinding({ celex, title: 'Case-law work' })],
        author: [creator(`${CB}/${code}`, name)],
      });

      const result = await runToolContract(eurlex_get_document, {
        celex_number: celex,
        content_mode: 'metadata_only',
      });
      expect(result.isError).toBeFalsy();
      const structured = eurlex_get_document.output.parse(result.structuredContent);
      expect(structured.author_institution).toBe(name);
      expect(structured.author_institutions).toEqual([name]);

      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain(`**Author:** ${name}`);
      expect(text).toContain(`**Authors:** ${name}`);
      expect(text).not.toContain(`**Author:** ${code}`);
    });

    it('#33: captures the full set for every dimension — no cross-product truncation (REACH-shape)', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      // 2 authors × 2 legal bases × 8 EuroVoc = 32 cross-product rows — over the old
      // LIMIT-20 cap. Per-dimension queries capture each in full.
      const eurovoc = Array.from({ length: 8 }, (_, i) => row('eurovoc', `http://eurovoc/${i}`));
      routeSparql({
        core: [makeMetaBinding({ celex: '32006R1907', title: 'REACH' })],
        author: [
          creator(`${CB}/EP`, 'European Parliament'),
          creator(`${CB}/CONSIL`, 'Council of the European Union'),
        ],
        legalBasis: [row('legalBasis', 'http://lb/1'), row('legalBasis', 'http://lb/2')],
        eurovoc,
      });

      const input = eurlex_get_document.input.parse({
        celex_number: '32006R1907',
        content_mode: 'metadata_only',
      });
      const result = await eurlex_get_document.handler(input, ctx);

      expect(result.eurovoc_subjects).toHaveLength(8);
      expect(result.legal_basis).toHaveLength(2);
      expect(result.author_institutions).toHaveLength(2);
    });

    // --- #34: fetch by CELLAR work_uri ---

    it('#34: fetches a document by CELLAR work_uri (dereferences to CELEX)', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      routeSparql({
        workUriDeref: [{ celex: { type: 'literal', value: '32024R2822' } }],
        core: [makeMetaBinding({ celex: '32024R2822', title: 'Regulation (EU) 2024/2822' })],
      });
      mockFetchContent.mockResolvedValue({
        content: '<html>2822</html>',
        contentAvailable: true,
        format: 'html',
        language: 'EN',
      });

      const input = eurlex_get_document.input.parse({
        work_uri:
          'http://publications.europa.eu/resource/cellar/bd40f370-a54d-11ef-85f0-01aa75ed71a1',
      });
      const result = await eurlex_get_document.handler(input, ctx);

      expect(result.celex_number).toBe('32024R2822');
      expect(result.title).toBe('Regulation (EU) 2024/2822');
      expect(result.content).toBe('<html>2822</html>');
      // The deref query interpolated the work URI inside <...> and read the CELEX.
      const derefQuery = mockSparqlQuery.mock.calls
        .map((c) => c[0] as string)
        .find((q) => q.includes('/resource/cellar/bd40f370'));
      expect(derefQuery).toContain('cdm:resource_legal_id_celex');
      // Content was fetched by the resolved CELEX, not the work URI.
      expect(mockFetchContent).toHaveBeenCalledWith('32024R2822', 'EN', 'html', expect.anything());
    });

    it('#34: a CELLAR work with no CELEX throws not_found with an honest message, not a mislabeled ELI', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      // The work exists (it has triples) but the deref resolves no CELEX.
      routeSparql({ workExists: [WORK_PROBE_ROW], workUriDeref: [] });

      const input = eurlex_get_document.input.parse({
        work_uri: 'http://publications.europa.eu/resource/cellar/no-celex-uuid',
      });
      const err = await Promise.resolve(eurlex_get_document.handler(input, ctx)).catch(
        (e: unknown) => e,
      );
      expect(err).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'not_found' },
      });
      expect((err as Error).message).toMatch(/no CELEX number/i);
      // Must NOT label a cellar URI an "ELI".
      expect((err as Error).message).not.toMatch(/\bELI\b/i);
    });

    // --- #158: a work_uri miss tells an unknown URI from a work without a CELEX ---

    it('#158: a work_uri CELLAR holds no triples for is not found in CELLAR, on both channels', async () => {
      routeSparql({ workExists: [], workUriDeref: [] });

      const result = await runToolContract(eurlex_get_document, {
        work_uri: 'http://example.com/x',
      });
      expect(result.isError).toBe(true);
      const error = (
        result.structuredContent as {
          error: { data: { reason: string; recovery?: { hint?: string } }; message: string };
        }
      ).error;
      expect(error.data.reason).toBe('not_found');
      expect(error.message).toBe('No CELLAR work found for work URI: http://example.com/x');
      // An unknown URI keeps the contract recovery (#228).
      const contract = eurlex_get_document.errors?.find((e) => e.reason === 'not_found')?.recovery;
      expect(error.data.recovery?.hint).toBe(contract);
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain('No CELLAR work found for work URI: http://example.com/x');
      expect(text).toContain(`Recovery: ${contract}`);
      expect(text).not.toMatch(/carries no CELEX/);
    });

    it('#158: a work that exists without a CELEX keeps the "carries no CELEX number" message', async () => {
      const uri = `${CELLAR}celexless-member`;
      routeSparql({ workExists: [WORK_PROBE_ROW], workUriDeref: [] });

      const result = await runToolContract(eurlex_get_document, { work_uri: uri });
      const error = (
        result.structuredContent as { error: { data: { reason: string }; message: string } }
      ).error;
      expect(error.data.reason).toBe('not_found');
      expect(error.message).toBe(
        `This CELLAR work carries no CELEX number and cannot be fetched as a document: ${uri}`,
      );
      const existence = mockSparqlQuery.mock.calls
        .map((c) => c[0] as string)
        .find((q) => q.includes(WORK_PROBE));
      expect(existence).toContain(`<${uri}> a ?type`);
    });

    it('#158: the existence check runs only on the miss path', async () => {
      routeSparql({
        workExists: [row('p', 'http://publications.europa.eu/ontology/cdm#work_date_document')],
        workUriDeref: [{ celex: { type: 'literal', value: '32024R2822' } }],
        core: [makeMetaBinding({ celex: '32024R2822' })],
      });

      const result = await runToolContract(eurlex_get_document, {
        work_uri: `${CELLAR}bd40f370-a54d-11ef-85f0-01aa75ed71a1`,
        content_mode: 'metadata_only',
      });
      expect(result.isError).toBeFalsy();
      expect(mockSparqlQuery.mock.calls.some((c) => (c[0] as string).includes(WORK_PROBE))).toBe(
        false,
      );
      // The owner lookup is the query that tells an expression from a manifestation;
      // the citation query reads manifestations too, for the OJ pages (#169, #173).
      expect(
        mockSparqlQuery.mock.calls.some((c) =>
          (c[0] as string).includes('BIND("manifestation" AS ?kind)'),
        ),
      ).toBe(false);
    });

    // --- #158: an expression or manifestation URI is served as its work ---

    const GDPR_WORK = `${CELLAR}3e485e15-11bd-11e6-ba9a-01aa75ed71a1`;
    /** An owning-work row of the miss path's lookup. */
    const ownerRow = (kind: string, celex?: string, celexCount = celex ? '1' : '0') => ({
      work: { type: 'uri', value: GDPR_WORK },
      kind: { type: 'literal', value: kind },
      celexCount: { type: 'literal', value: celexCount },
      ...(celex ? { celex: { type: 'literal', value: celex } } : {}),
    });

    it.each([
      ['an', 'expression', `${GDPR_WORK}.0006`],
      ['a', 'manifestation', `${GDPR_WORK}.0006.03`],
    ])(
      '#158: serves a work_uri naming %s %s as its work, saying so on both surfaces',
      async (article, kind, uri) => {
        routeSparql({
          workUriDeref: [],
          owner: [ownerRow(kind, '32016R0679')],
          workExists: [row('p', 'http://publications.europa.eu/ontology/cdm#expression_title')],
          core: [makeMetaBinding({ celex: '32016R0679', title: 'GDPR' })],
          celexWorks: { '32016R0679': GDPR_WORK },
        });

        const result = await runToolContract(eurlex_get_document, {
          work_uri: uri,
          content_mode: 'metadata_only',
        });

        expect(result.isError).toBeFalsy();
        const structured = eurlex_get_document.output.parse(result.structuredContent);
        expect(structured.celex_number).toBe('32016R0679');
        const notice = (result.structuredContent as { notice?: string }).notice ?? '';
        expect(notice).toBe(
          `work_uri names ${article} ${kind} of the CELLAR work ${GDPR_WORK}, not a work; served that work, CELEX 32016R0679. Pass the work URI or celex_number to address it directly.`,
        );
        const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
        expect(text).toContain(notice);
        const lookup = mockSparqlQuery.mock.calls
          .map((c) => c[0] as string)
          .find((q) => q.includes('cdm:manifestation_manifests_expression'));
        expect(lookup).toContain(`<${uri}> cdm:expression_belongs_to_work ?work`);
        // The owning work answered, so the existence check never ran.
        expect(mockSparqlQuery.mock.calls.some((c) => (c[0] as string).includes(WORK_PROBE))).toBe(
          false,
        );
      },
    );

    it('#158: a work_uri naming an expression of a work with no CELEX is not found, naming that work', async () => {
      const uri = `${GDPR_WORK}.0006`;
      routeSparql({ workUriDeref: [], owner: [ownerRow('expression')] });

      const result = await runToolContract(eurlex_get_document, { work_uri: uri });

      expect(result.isError).toBe(true);
      const error = (
        result.structuredContent as { error: { data: { reason: string }; message: string } }
      ).error;
      expect(error.data.reason).toBe('not_found');
      expect(error.message).toBe(
        `work_uri names an expression of the CELLAR work ${GDPR_WORK}, which carries no CELEX number and cannot be fetched as a document: ${uri}`,
      );
      expect(error.message).not.toContain('This CELLAR work carries no CELEX');
    });

    it('#158: an expression of a work carrying several CELEX numbers gets both notices', async () => {
      routeSparql({
        workUriDeref: [],
        owner: [ownerRow('expression', '72016L0680CZE_1', '3')],
        core: [makeMetaBinding({ celex: '72016L0680CZE_1' })],
      });

      const result = await runToolContract(eurlex_get_document, {
        work_uri: `${GDPR_WORK}.0006`,
        content_mode: 'metadata_only',
      });

      const notice = (result.structuredContent as { notice?: string }).notice ?? '';
      expect(notice).toContain('names an expression of the CELLAR work');
      expect(notice).toContain('This work carries 3 CELEX numbers');
    });

    // --- #228: an item URI is served as its work; the probe tells a work from any other resource ---

    const CDM = 'http://publications.europa.eu/ontology/cdm#';
    const CRR_WORK = `${CELLAR}ccd31733-df06-11e2-9165-01aa75ed71a1`;
    const NIM_WORK = `${CELLAR}002d2e00-f978-11e4-a4c8-01aa75ed71a1`;
    /** Three of the 30 CELEX the national measure carried on 2026-12-09, lowest first. */
    const NIM_CELEX = ['71989L0391CZE_225030', '71997L0081CZE_225030', '71999L0070CZE_225030'];

    /** A resource the work dereference misses, as the miss path's two lookups see it. */
    interface MissPathResource {
      /** Set for a resource below a work: the kind, its work, and that work's CELEX. */
      owner?: { kind: 'expression' | 'manifestation' | 'item'; work: string; celexes: string[] };
      /** The resource's rdf:type; absent for a URI CELLAR holds no triples for. */
      type?: string;
    }
    /** The CDM classes these cases type a resource with that are cdm:work or a subclass of it. */
    const WORK_CLASSES = new Set([`${CDM}work`, `${CDM}container_case-law`]);
    /** The path from each kind of resource up to its work. */
    const PATH_TO_WORK = {
      expression: (uri: string) => `<${uri}> cdm:expression_belongs_to_work ?work`,
      manifestation: (uri: string) =>
        `<${uri}> cdm:manifestation_manifests_expression ?expression . ?expression cdm:expression_belongs_to_work ?work`,
      item: (uri: string) =>
        `<${uri}> cdm:item_belongs_to_manifestation ?manifestation . ?manifestation cdm:manifestation_manifests_expression ?expression . ?expression cdm:expression_belongs_to_work ?work`,
    };

    /**
     * Answer the miss path the way CELLAR evaluates it for `uri`. The dereference
     * finds no CELEX on the resource itself. The owner lookup answers only through an
     * arm that walks the resource's own path up to its work, and counts every CELEX of
     * that work only when its arms sit in a sub-SELECT: beside the OPTIONAL in one
     * group, a UNION of BIND arms counted 1 of the national measure's 30 CELEX, live on
     * 2026-12-09. A `?p ?o` probe finds any resource that has triples; the class probe
     * binds `?type` only for a resource typed with cdm:work or a subclass of it, and
     * returns a row without it for any other resource that has triples when it also
     * reads one of them. Every other query goes to `routeSparql`, with `core` as the
     * served work's metadata.
     */
    const missPath = (uri: string, resource: MissPathResource, core: SparqlRows = []) => {
      const { owner: resourceOwner } = resource;
      routeSparql({
        workUriDeref: [],
        core,
        // Each CELEX of the owning work resolves to that work.
        celexWorks: resourceOwner
          ? Object.fromEntries(resourceOwner.celexes.map((celex) => [celex, resourceOwner.work]))
          : {},
      });
      const routed = mockSparqlQuery.getMockImplementation() as (q: string) => Promise<SparqlRows>;
      mockSparqlQuery.mockImplementation((query: string) => {
        if (query.includes('BIND("expression" AS ?kind)')) {
          const { owner } = resource;
          if (!owner) return Promise.resolve([]);
          const arm = `${PATH_TO_WORK[owner.kind](uri)} . BIND("${owner.kind}" AS ?kind)`;
          if (!query.includes(arm)) return Promise.resolve([]);
          const celexes = owner.celexes.toSorted();
          const counted = query.includes('SELECT ?work ?kind WHERE {')
            ? celexes.length
            : Math.min(celexes.length, 1);
          return Promise.resolve([
            {
              work: { type: 'uri', value: owner.work },
              kind: { type: 'literal', value: owner.kind },
              celexCount: { type: 'literal', value: String(counted) },
              ...(celexes[0] ? { celex: { type: 'literal', value: celexes[0] } } : {}),
            },
          ]);
        }
        const { type } = resource;
        if (query.includes(`<${uri}> a ?type`) && query.includes(WORK_PROBE)) {
          const workType = type !== undefined && WORK_CLASSES.has(type) ? row('type', type) : {};
          const triple =
            type !== undefined && query.includes(`<${uri}> ?p ?o`) ? row('p', RDF_TYPE) : {};
          const answer = { ...triple, ...workType };
          return Promise.resolve(Object.keys(answer).length > 0 ? [answer] : []);
        }
        if (query.includes(`<${uri}> ?p ?o`)) {
          return Promise.resolve(type === undefined ? [] : [row('p', RDF_TYPE)]);
        }
        return routed(query);
      });
    };

    /** Every query the call sent that names `uri`. */
    const queriesNaming = (uri: string) =>
      mockSparqlQuery.mock.calls.map((c) => c[0] as string).filter((q) => q.includes(`<${uri}>`));

    it.each([
      ['DOC_1 of a GDPR manifestation', `${GDPR_WORK}.0006.03/DOC_1`, GDPR_WORK, '32016R0679'],
      ['DOC_99 of a CRR manifestation', `${CRR_WORK}.0024.03/DOC_99`, CRR_WORK, '32013R0575'],
      [
        'an https stream link',
        `${GDPR_WORK.replace('http:', 'https:')}.0006.03/DOC_1`,
        GDPR_WORK,
        '32016R0679',
      ],
    ])(
      '#228: serves a work_uri naming an item (%s) as its work, saying so on both surfaces',
      async (_label, input, work, celex) => {
        const stored = input.replace('https:', 'http:');
        missPath(stored, { owner: { kind: 'item', work, celexes: [celex] }, type: `${CDM}item` }, [
          makeMetaBinding({ celex, title: 'An act' }),
        ]);

        const result = await runToolContract(eurlex_get_document, {
          work_uri: input,
          content_mode: 'metadata_only',
        });

        expect(result.isError).toBeFalsy();
        const structured = eurlex_get_document.output.parse(result.structuredContent);
        expect(structured.celex_number).toBe(celex);
        const notice = (result.structuredContent as { notice?: string }).notice ?? '';
        expect(notice).toBe(
          `work_uri names an item of the CELLAR work ${work}, not a work; served that work, CELEX ${celex}. Pass the work URI or celex_number to address it directly.`,
        );
        const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
        expect(text).toContain(notice);
        // The dereference and one owner lookup: no extra round trip, and no probe.
        const sent = queriesNaming(stored);
        expect(sent).toHaveLength(2);
        expect(sent[1]).toContain(PATH_TO_WORK.item(stored));
      },
    );

    it('#228: a work_uri naming an item of a work with no CELEX is not found, naming the item and its work', async () => {
      const work = `${CELLAR}ebc64f6d-251c-11f1-a7dd-01aa75ed71a1`;
      const uri = `${work}.0003.03/DOC_1`;
      missPath(uri, { owner: { kind: 'item', work, celexes: [] }, type: `${CDM}item` });

      const result = await runToolContract(eurlex_get_document, { work_uri: uri });

      expect(result.isError).toBe(true);
      const error = (
        result.structuredContent as { error: { data: { reason: string }; message: string } }
      ).error;
      expect(error.data.reason).toBe('not_found');
      expect(error.message).toBe(
        `work_uri names an item of the CELLAR work ${work}, which carries no CELEX number and cannot be fetched as a document: ${uri}`,
      );
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain(`an item of the CELLAR work ${work}, which carries no CELEX number`);
      expect(text).not.toContain('This CELLAR work carries no CELEX');
    });

    it.each([
      ['an', 'expression', `${NIM_WORK}.0001`],
      ['a', 'manifestation', `${NIM_WORK}.0001.01`],
      ['an', 'item', `${NIM_WORK}.0001.01/DOC_3`],
    ] as const)(
      '#228: %s %s of a work carrying several CELEX numbers counts every one of them',
      async (article, kind, uri) => {
        const [lowest] = NIM_CELEX;
        missPath(
          uri,
          { owner: { kind, work: NIM_WORK, celexes: NIM_CELEX }, type: `${CDM}${kind}` },
          [makeMetaBinding({ celex: lowest as string })],
        );

        const result = await runToolContract(eurlex_get_document, {
          work_uri: uri,
          content_mode: 'metadata_only',
        });

        expect(result.isError).toBeFalsy();
        const notice = (result.structuredContent as { notice?: string }).notice ?? '';
        expect(notice).toBe(
          `work_uri names ${article} ${kind} of the CELLAR work ${NIM_WORK}, not a work; served that work, CELEX ${lowest}. Pass the work URI or celex_number to address it directly. This work carries 3 CELEX numbers, each naming the same document; served the lowest, ${lowest}. Pass celex_number to serve it under a specific one.`,
        );
        const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
        expect(text).toContain(notice);
      },
    );

    const EUROVOC_RECOVERY =
      'This URI names a EuroVoc concept, not a work. Pass it as eurovoc_concept to eurlex_search_documents to find the works on that subject; eurlex_browse_subjects finds the concept for a subject term.';

    it.each([
      [
        'a EuroVoc concept',
        'http://eurovoc.europa.eu/2828',
        `${CDM}concept_eurovoc`,
        EUROVOC_RECOVERY,
      ],
      [
        'an authority-table entry',
        'http://publications.europa.eu/resource/authority/corporate-body/EP',
        'http://www.w3.org/2004/02/skos/core#Concept',
        'This URI names a CELLAR resource that is not a work. Pass a work, expression, manifestation, or item URI as work_uri, or a celex_number.',
      ],
    ])(
      '#228: a work_uri naming %s, which has triples but is no work, is not found as a work, with what to pass instead',
      async (_label, uri, type, hint) => {
        missPath(uri, { type });

        const result = await runToolContract(eurlex_get_document, { work_uri: uri });

        expect(result.isError).toBe(true);
        const error = (
          result.structuredContent as {
            error: { data: { reason: string; recovery?: { hint?: string } }; message: string };
          }
        ).error;
        expect(error.data.reason).toBe('not_found');
        expect(error.message).toBe(`No CELLAR work found for work URI: ${uri}`);
        expect(error.data.recovery?.hint).toBe(hint);
        const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
        expect(text).toContain(`No CELLAR work found for work URI: ${uri}`);
        expect(text).toContain(`Recovery: ${hint}`);
        expect(text).not.toMatch(/carries no CELEX/);
      },
    );

    it.each([
      ['an https scheme', 'https://eurovoc.europa.eu/2828'],
      ['an upper-case scheme and host', 'HTTPS://EUROVOC.EUROPA.EU/2828'],
    ])(
      '#228: a EuroVoc concept URI with %s is read in the http form CELLAR stores, with the EuroVoc recovery',
      async (_label, input) => {
        const stored = 'http://eurovoc.europa.eu/2828';
        missPath(stored, { type: `${CDM}concept_eurovoc` });

        const result = await runToolContract(eurlex_get_document, { work_uri: input });

        expect(result.isError).toBe(true);
        const error = (
          result.structuredContent as {
            error: { data: { reason: string; recovery?: { hint?: string } }; message: string };
          }
        ).error;
        expect(error.data.reason).toBe('not_found');
        expect(error.message).toBe(`No CELLAR work found for work URI: ${stored}`);
        expect(error.data.recovery?.hint).toBe(EUROVOC_RECOVERY);
        const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
        expect(text).toContain(`No CELLAR work found for work URI: ${stored}`);
        expect(text).toContain(`Recovery: ${EUROVOC_RECOVERY}`);
        // Every lookup names the stored form, none the form as typed.
        const sent = mockSparqlQuery.mock.calls.map((c) => c[0] as string);
        expect(sent.filter((q) => q.includes(`<${input}>`))).toEqual([]);
        expect(queriesNaming(stored).length).toBeGreaterThan(0);
      },
    );

    it.each([
      ['an http', 'http://eurovoc.europa.eu/0'],
      ['an https', 'https://eurovoc.europa.eu/0'],
    ])(
      '#228: %s EuroVoc URI CELLAR holds no triples for keeps the contract recovery, naming the http form',
      async (_label, input) => {
        const stored = 'http://eurovoc.europa.eu/0';
        missPath(stored, {});

        const result = await runToolContract(eurlex_get_document, { work_uri: input });

        const error = (
          result.structuredContent as {
            error: { data: { reason: string; recovery?: { hint?: string } }; message: string };
          }
        ).error;
        expect(error.data.reason).toBe('not_found');
        expect(error.message).toBe(`No CELLAR work found for work URI: ${stored}`);
        const contract = eurlex_get_document.errors?.find(
          (e) => e.reason === 'not_found',
        )?.recovery;
        expect(error.data.recovery?.hint).toBe(contract);
        const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
        expect(text).toContain(`Recovery: ${contract}`);
      },
    );

    it('#228: a work_uri CELLAR holds no triples for keeps the contract recovery', async () => {
      const uri = `${CELLAR}00000000-0000-0000-0000-000000000000`;
      missPath(uri, {});

      const result = await runToolContract(eurlex_get_document, { work_uri: uri });

      const error = (
        result.structuredContent as {
          error: { data: { reason: string; recovery?: { hint?: string } }; message: string };
        }
      ).error;
      expect(error.message).toBe(`No CELLAR work found for work URI: ${uri}`);
      expect(error.data.recovery?.hint).toBe(
        eurlex_get_document.errors?.find((e) => e.reason === 'not_found')?.recovery,
      );
    });

    it('#228: a CELEX-less work typed only by a subclass of cdm:work keeps "carries no CELEX number"', async () => {
      // CELLAR types some case-law containers cdm:container_case-law without cdm:work.
      const uri = `${CELLAR}88215b2c-26cb-11f1-a7dd-01aa75ed71a1`;
      missPath(uri, { type: `${CDM}container_case-law` });

      const result = await runToolContract(eurlex_get_document, { work_uri: uri });

      const error = (
        result.structuredContent as { error: { data: { reason: string }; message: string } }
      ).error;
      expect(error.data.reason).toBe('not_found');
      expect(error.message).toBe(
        `This CELLAR work carries no CELEX number and cannot be fetched as a document: ${uri}`,
      );
    });

    // --- #147: pasted identifier forms ---

    /** The CELEX a resolution query asked for, as the served document reports it. */
    const servedCelex = async (args: Record<string, unknown>) => {
      const result = await runToolContract(eurlex_get_document, {
        content_mode: 'metadata_only',
        ...args,
      });
      expect(result.isError).toBeFalsy();
      return eurlex_get_document.output.parse(result.structuredContent).celex_number;
    };

    /**
     * Narrow the routed CELLAR so the queries `route` picks answer only when they
     * carry `literal`, as CELLAR answers only for a value it holds: a lookup sent
     * under any other form of the identifier misses and the call fails not_found.
     */
    const holdsOnly = (route: (query: string) => boolean, literal: string) => {
      const routed = mockSparqlQuery.getMockImplementation() as (q: string) => Promise<SparqlRows>;
      mockSparqlQuery.mockImplementation((query: string) =>
        route(query) && !query.includes(literal) ? Promise.resolve([]) : routed(query),
      );
    };

    it.each([
      ['a CELEX: prefix', 'CELEX:32016R0679', '32016R0679'],
      ['a lowercase prefix and CELEX', 'celex:32016r0679', '32016R0679'],
      ['an encoded prefix', 'CELEX%3A32016R0679', '32016R0679'],
      [
        'a legal-content URL',
        'https://eur-lex.europa.eu/legal-content/EN/TXT/HTML/?uri=CELEX:32016R0679&qid=1#d1',
        '32016R0679',
      ],
      [
        'a URL naming an encoded corrigendum',
        'https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:32016R0679R%2802%29',
        '32016R0679R(02)',
      ],
      [
        'the legacy LexUriServ URL',
        'https://eur-lex.europa.eu/LexUriServ/LexUriServ.do?uri=CELEX:31995L0046:EN:HTML',
        '31995L0046',
      ],
    ])('#147: celex_number reads %s as %s', async (_label, value, celex) => {
      routeSparql({ core: [makeMetaBinding({ celex })] });
      holdsOnly(isResolutionQuery, `"${celex}"^^xsd:string`);
      expect(eurlex_get_document.input.parse({ celex_number: value }).celex_number).toBe(celex);
      expect(await servedCelex({ celex_number: value })).toBe(celex);
    });

    it('#147: celex_number still rejects a EUR-Lex URL naming no CELEX', () => {
      expect(() =>
        eurlex_get_document.input.parse({
          celex_number: 'https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=OJ:L:2016:119:TOC',
        }),
      ).toThrow(/celex_number must be a CELEX identifier/);
    });

    it.each([
      ['https', 'https://data.europa.eu/eli/reg/2016/679/oj'],
      ['the eur-lex host', 'https://eur-lex.europa.eu/eli/reg/2016/679/oj'],
      ['no scheme', 'data.europa.eu/eli/reg/2016/679/oj'],
      ['a trailing slash', 'http://data.europa.eu/eli/reg/2016/679/oj/'],
      ['a language segment', 'http://data.europa.eu/eli/reg/2016/679/oj/eng'],
    ])('#147: eli_uri over %s matches the stored ELI literal', async (_label, eli) => {
      const stored = 'http://data.europa.eu/eli/reg/2016/679/oj';
      routeSparql({
        eli: [{ celexNumber: { type: 'literal', value: '32016R0679' } }],
        core: [makeMetaBinding({ celex: '32016R0679' })],
      });
      holdsOnly((q) => q.includes('cdm:resource_legal_eli'), `"${stored}"^^xsd:anyURI`);
      expect(await servedCelex({ eli_uri: eli })).toBe('32016R0679');
    });

    it('#147: an https work_uri is dereferenced as its http form', async () => {
      const work = `${CELLAR}bd40f370-a54d-11ef-85f0-01aa75ed71a1`;
      routeSparql({
        workUriDeref: [{ celex: { type: 'literal', value: '32024R2822' } }],
        core: [makeMetaBinding({ celex: '32024R2822' })],
      });
      holdsOnly((q) => q.includes('cdm:resource_legal_id_celex ?celexValue'), `<${work}>`);
      expect(await servedCelex({ work_uri: work.replace('http:', 'https:') })).toBe('32024R2822');
    });

    it.each([
      ['http', 'http://publications.europa.eu/resource/celex/32016R0679'],
      ['https', 'https://publications.europa.eu/resource/celex/32016R0679'],
    ])(
      '#147: a resource/celex alias work_uri over %s is served as its CELEX',
      async (_label, uri) => {
        routeSparql({ core: [makeMetaBinding({ celex: '32016R0679' })] });
        holdsOnly(isResolutionQuery, '"32016R0679"^^xsd:string');
        expect(await servedCelex({ work_uri: uri })).toBe('32016R0679');
        const queries = mockSparqlQuery.mock.calls.map((c) => c[0] as string);
        // No dereference of the alias itself, which carries no triples of its own.
        expect(queries.some((q) => q.includes('/resource/celex/32016R0679>'))).toBe(false);
      },
    );

    it('#34: providing more than one identifier throws invalid_identifier_args before any query', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      const input = eurlex_get_document.input.parse({
        celex_number: '32016R0679',
        work_uri: 'http://publications.europa.eu/resource/cellar/uuid',
      });
      await expect(eurlex_get_document.handler(input, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_identifier_args' },
      });
      expect(mockSparqlQuery).not.toHaveBeenCalled();
    });

    // --- #29: staleness signal + opt-in resolve ---

    /** The consolidation lookup's one row: the newest consolidation in effect. */
    const currentRow = (baseCelex: string, celex: string, date: string): SparqlRows[number] => ({
      baseWork: { type: 'uri', value: `${CELLAR}${baseCelex}` },
      currentCelex: { type: 'literal', value: celex },
      currentDate: { type: 'literal', value: date },
    });

    it('#29: flags a superseded base act with its newest consolidated version', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      routeSparql({
        core: [makeMetaBinding({ celex: '32014R0833' })],
        consolidation: [currentRow('32014R0833', '02014R0833-20260424', '2026-04-24')],
      });

      const input = eurlex_get_document.input.parse({
        celex_number: '32014R0833',
        content_mode: 'metadata_only',
      });
      const result = await eurlex_get_document.handler(input, ctx);

      expect(result.is_superseded).toBe(true);
      expect(result.current_consolidated_celex).toBe('02014R0833-20260424');
      expect(result.consolidated_as_of).toBe('2026-04-24');
      // format() surfaces the staleness fields (parity).
      const text = (eurlex_get_document.format!(result)[0] as { text: string }).text;
      expect(text).toContain('Superseded');
      expect(text).toContain('02014R0833-20260424');
      expect(text).toContain('2026-04-24');
    });

    it('#29: omits staleness for a base act with no consolidated versions', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      routeSparql({
        core: [makeMetaBinding({ celex: '32024R2822' })],
        consolidation: [],
      });

      const input = eurlex_get_document.input.parse({
        celex_number: '32024R2822',
        content_mode: 'metadata_only',
      });
      const result = await eurlex_get_document.handler(input, ctx);

      expect(result.is_superseded).toBeUndefined();
      expect(result.current_consolidated_celex).toBeUndefined();
      expect(result.consolidated_as_of).toBeUndefined();
    });

    it('#29: resolve "current_consolidated" serves the consolidated work and reports served + requested CELEX', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      mockSparqlQuery.mockImplementation((query: string) => {
        if (query.includes('cdm:act_consolidated_based_on_resource_legal')) {
          return Promise.resolve([currentRow('32014R0833', '02014R0833-20260424', '2026-04-24')]);
        }
        // Metadata keys off the served CELEX, resolved to its work.
        if (isResolutionQuery(query)) return Promise.resolve(resolutionRows(query));
        return Promise.resolve([]);
      });
      mockFetchContent.mockResolvedValue({
        content: '<html>consolidated</html>',
        contentAvailable: true,
        format: 'html',
        language: 'EN',
      });

      const input = eurlex_get_document.input.parse({
        celex_number: '32014R0833',
        resolve: 'current_consolidated',
      });
      const result = await eurlex_get_document.handler(input, ctx);

      expect(result.celex_number).toBe('02014R0833-20260424'); // served consolidated
      expect(result.work_uri).toBe(`${CELLAR}02014R0833-20260424`); // its resolved work
      expect(result.requested_celex).toBe('32014R0833'); // original echoed
      expect(result.is_superseded).toBe(false); // the served text is the newest (#109)
      expect(result.current_consolidated_celex).toBe('02014R0833-20260424');
      expect(result.content).toBe('<html>consolidated</html>');
      // Content fetched for the CONSOLIDATED celex, not the requested base.
      expect(mockFetchContent).toHaveBeenCalledWith(
        '02014R0833-20260424',
        'EN',
        'html',
        expect.anything(),
      );
      const text = (eurlex_get_document.format!(result)[0] as { text: string }).text;
      expect(text).toContain('Requested CELEX');
      expect(text).toContain('32014R0833');
    });

    it('#29: resolve "current_consolidated" is a no-op when no newer consolidated version exists', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      routeSparql({
        core: [makeMetaBinding({ celex: '32024R2822' })],
        consolidation: [],
      });
      mockFetchContent.mockResolvedValue({
        content: '<html>as enacted</html>',
        contentAvailable: true,
        format: 'html',
        language: 'EN',
      });

      const input = eurlex_get_document.input.parse({
        celex_number: '32024R2822',
        resolve: 'current_consolidated',
      });
      const result = await eurlex_get_document.handler(input, ctx);

      expect(result.celex_number).toBe('32024R2822'); // served as requested
      expect(result.requested_celex).toBeUndefined(); // no redirect
      expect(result.is_superseded).toBeUndefined();
      expect(mockFetchContent).toHaveBeenCalledWith('32024R2822', 'EN', 'html', expect.anything());
    });
  });

  // --- #53: control characters in an identifier must not reach the query raw ---

  describe('control characters in an identifier (#53)', () => {
    const WORK_URI =
      'http://publications.europa.eu/resource/cellar/3e485e15-11bd-11e6-ba9a-01aa75ed71a1';

    /**
     * These assert on the SPARQL text the service actually receives, not just on the
     * thrown error. A mocked query returns whatever it is told to regardless of what
     * was asked, so "handler throws not_found" passes just as well against the raw
     * unescaped identifier that made the real endpoint reject the query — the leak
     * is only visible in the query text.
     */
    const queriesIssued = () => mockSparqlQuery.mock.calls.map((c) => c[0] as string);

    it('rejects an embedded newline in celex_number at the schema (#69)', () => {
      // The CELEX shape gate refuses the control character outright, so no query
      // is built from it at all.
      expect(() =>
        eurlex_get_document.input.parse({
          celex_number: '32016R0679\nGDPR',
          content_mode: 'metadata_only',
        }),
      ).toThrow();
      expect(mockSparqlQuery).not.toHaveBeenCalled();
    });

    it('escapes an embedded newline in celex_number and returns the tool own not_found', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      mockSparqlQuery.mockResolvedValue([]); // identifier matches no work

      // Escaping is the second line of defense behind that schema gate, so exercise
      // it directly: parse a well-formed payload, then substitute the hostile
      // identifier the handler must still neutralize on its own.
      const input = {
        ...eurlex_get_document.input.parse({
          celex_number: '32016R0679',
          content_mode: 'metadata_only',
        }),
        celex_number: '32016R0679\nGDPR',
      };
      const err = await Promise.resolve(eurlex_get_document.handler(input, ctx)).catch(
        (e: unknown) => e,
      );

      const queries = queriesIssued();
      expect(queries.length).toBeGreaterThan(0);
      // The raw newline would end the short literal and make the query unparseable.
      for (const q of queries) expect(q).not.toContain('32016R0679\nGDPR');
      expect(queries.some((q) => q.includes(String.raw`32016R0679\nGDPR`))).toBe(true);

      // A valid query that matches nothing is the tool's own not_found — not a
      // backend compiler error carrying the internal query text.
      expect(err).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'not_found' },
      });
    });

    it('escapes an embedded newline in eli_uri', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      mockSparqlQuery.mockResolvedValue([]); // ELI resolves to no work

      const input = eurlex_get_document.input.parse({
        eli_uri: 'http://data.europa.eu/eli/reg/2016/679\nX',
        content_mode: 'metadata_only',
      });
      const err = await Promise.resolve(eurlex_get_document.handler(input, ctx)).catch(
        (e: unknown) => e,
      );

      const queries = queriesIssued();
      expect(queries.length).toBeGreaterThan(0);
      for (const q of queries) expect(q).not.toContain('679\nX');
      expect(queries.some((q) => q.includes(String.raw`679\nX`))).toBe(true);

      expect(err).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'not_found' },
      });
    });

    /**
     * work_uri is interpolated into a `<…>` IRI rather than a literal, so escaping
     * does not apply — the schema has to reject the value outright. The guard this
     * replaced tested only for a literal space, so a tab or newline passed it and
     * built a malformed IRI (both confirmed live to leak Virtuoso's error).
     */
    it.each([
      ['a newline', `${WORK_URI}\nX`],
      ['a tab', `${WORK_URI}\tX`],
      ['a carriage return', `${WORK_URI}\rX`],
      ['a space', `${WORK_URI} X`],
      ['an opening angle bracket', `${WORK_URI}<X`],
      ['a closing angle bracket', `${WORK_URI}>X`],
      ['a double quote', `${WORK_URI}"X`],
      // The rest of the IRIREF exclusion set, each confirmed live to leak SP030 (#140).
      ['a brace', `${WORK_URI}{X}`],
      ['a pipe', `${WORK_URI}|X`],
      ['U+0001', `${WORK_URI}\x01X`],
      // Unicode whitespace outside U+0000–U+0020, which only the \s half of the guard catches.
      ['a no-break space', `${WORK_URI} X`],
      ['a line separator', `${WORK_URI} X`],
    ])('rejects a work_uri containing %s at the schema, before any query', async (_label, uri) => {
      mockSparqlQuery.mockResolvedValue([]);
      const result = await runToolContract(eurlex_get_document, { work_uri: uri });
      expect(result.isError).toBe(true);
      // The message names the whole rejected set, not only whitespace and quotes.
      // content[] carries it Markdown-escaped (`\|`), so the set is read from the
      // raw message on structuredContent.
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain('control characters');
      const { error } = result.structuredContent as { error: { message: string } };
      expect(error.message).toContain('{ } | ^');
      expect(mockSparqlQuery).not.toHaveBeenCalled();
    });

    it('still accepts a legitimate work_uri', () => {
      expect(() => eurlex_get_document.input.parse({ work_uri: WORK_URI })).not.toThrow();
    });
  });

  // --- #92: typed exact CELEX triple ---

  describe('typed CELEX triple (#92)', () => {
    /**
     * CELLAR types every `cdm:resource_legal_id_celex` literal as `xsd:string`, so
     * the typed literal resolves from the index while `FILTER(STR(?c) = "…")` scans.
     * The CELEX reaches CELLAR typed in the two queries keyed on it — the resolution
     * to its work (#97) and the consolidation lookup (#109) — and every metadata
     * query keys on the resolved work's IRI instead.
     */
    it('types the CELEX where it is the key and keys the metadata on the resolved work', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      mockSparqlQuery.mockImplementation(async (q: string) =>
        isResolutionQuery(q) ? resolutionRows(q) : [makeMetaBinding({ celex: '32016R0679' })],
      );

      const input = eurlex_get_document.input.parse({
        celex_number: '32016R0679',
        content_mode: 'metadata_only',
      });
      const result = await eurlex_get_document.handler(input, ctx);

      const queries = mockSparqlQuery.mock.calls.map((c) => c[0] as string);
      const keyed = queries.filter((q) => q.includes('"32016R0679"'));
      expect(keyed).toHaveLength(2);
      expect(keyed.find(isResolutionQuery)).toContain(
        'VALUES ?celexNumber { "32016R0679"^^xsd:string }',
      );
      expect(keyed.find((q) => q.includes('act_consolidated_based_on'))).toContain(
        'cdm:resource_legal_id_celex "32016R0679"^^xsd:string .',
      );
      const byWork = queries.filter((q) => q.includes(`<${CELLAR}32016R0679>`));
      expect(queryRoles(byWork)).toEqual(
        roles(
          'core',
          'citation',
          'agents',
          'legal_basis',
          'eurovoc',
          'procedures',
          'date_amendments',
          'corrigenda',
        ),
      );
      expect(queries.join('\n')).not.toMatch(/STR\(\?\w+\)\s*=/);
      expect(result.celex_number).toBe('32016R0679');
      expect(result.work_uri).toBe(`${CELLAR}32016R0679`);
    });

    it('types the requested CELEX and reuses the consolidation work URI on the resolve "current_consolidated" path', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      mockSparqlQuery.mockImplementation(async (q: string) => {
        if (q.includes('act_consolidated_based_on')) {
          return [
            {
              baseWork: { type: 'uri', value: `${CELLAR}32016R0679` },
              current: { type: 'uri', value: `${CELLAR}02016R0679-20160504` },
              currentCelex: { type: 'literal', value: '02016R0679-20160504' },
              currentDate: { type: 'literal', value: '2016-05-04' },
            },
          ];
        }
        return isResolutionQuery(q) ? resolutionRows(q) : [];
      });

      const input = eurlex_get_document.input.parse({
        celex_number: '32016R0679',
        content_mode: 'metadata_only',
        resolve: 'current_consolidated',
      });
      await eurlex_get_document.handler(input, ctx);

      const queries = mockSparqlQuery.mock.calls.map((c) => c[0] as string);
      expect(queries[0]).toContain('cdm:resource_legal_id_celex "32016R0679"^^xsd:string .');
      // One-read contract (#295): current.workUri skips a second resolveCelexWorks query.
      expect(queries.filter(isResolutionQuery)).toEqual([]);
      // The consolidation's own identity and ELI come from its work; its act metadata
      // from the base act's work (#110): the core and citation queries name both, and
      // the procedure lookup (#180) the base act's alone.
      expect(
        queryRoles(queries.filter((q) => q.includes(`<${CELLAR}02016R0679-20160504>`))),
      ).toEqual(roles('core', 'citation'));
      expect(queryRoles(queries.filter((q) => q.includes(`<${CELLAR}32016R0679>`)))).toEqual(
        roles(
          'core',
          'citation',
          'agents',
          'legal_basis',
          'eurovoc',
          'procedures',
          'date_amendments',
          'unmerged_amendments',
        ),
      );
      expect(queries.join('\n')).not.toMatch(/STR\(\?\w+\)\s*=/);
    });
  });

  // --- #69: CELEX shape gate at the schema layer ---

  describe('CELEX shape validation (#69)', () => {
    it.each([
      ['a bare zero', '0'],
      ['a stray word', 'hello'],
      ['whitespace only', '   '],
    ])('rejects %s before any CELLAR request', (_label, value) => {
      expect(() => eurlex_get_document.input.parse({ celex_number: value })).toThrow();
      expect(mockSparqlQuery).not.toHaveBeenCalled();
    });

    it.each([
      ['sector 0, consolidated version', '02016R0679-20160504'],
      ['sector 1, treaty reference with slashes', '11957A/PRO/CJ/09'],
      ['sector 2, external relations', '22001D0815'],
      ['sector 3, regulation', '32016R0679'],
      ['sector 3, corrigendum marker', '32016R0679R(02)'],
      ['sector 4, complementary legislation', '42002D0234'],
      ['sector 5, preparatory act', '52016PC0001'],
      ['sector 6, case law', '62024CJ0629'],
      ['sector 7, national implementing measure', '72014L0056FIN_240353'],
      ['sector 8, national case law', '82003PT1111(51)'],
      ['sector 9, parliamentary question', '91980E001013'],
      ['sector C, OJ C series', 'C/2026/01104'],
      ['sector E, EFTA document', 'E2016C0186'],
    ])('accepts a real %s', (_label, celex) => {
      expect(() => eurlex_get_document.input.parse({ celex_number: celex })).not.toThrow();
    });

    it('still routes celex_number "" to the handler and its identifier guard', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });

      // The blank-field convention survives the new pattern: "" is a union member,
      // so a form client's empty box reaches the handler's friendly guard rather
      // than a schema rejection.
      const input = eurlex_get_document.input.parse({ celex_number: '' });
      await expect(eurlex_get_document.handler(input, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_identifier_args' },
      });
      expect(mockSparqlQuery).not.toHaveBeenCalled();
    });
  });

  // --- CELEX input normalization ---

  describe('CELEX normalization', () => {
    it('trims surrounding whitespace before validating', () => {
      expect(eurlex_get_document.input.parse({ celex_number: ' 32016R0679 ' }).celex_number).toBe(
        '32016R0679',
      );
    });

    it('uppercases a lowercase CELEX before validating', () => {
      expect(eurlex_get_document.input.parse({ celex_number: '32016r0679' }).celex_number).toBe(
        '32016R0679',
      );
    });

    /**
     * A whitespace-only value is not the `''` union member, so it takes the regex
     * branch, trims to `''` there, and fails the six-character floor — a schema
     * rejection, not the handler's identifier guard.
     */
    it('still rejects a whitespace-only celex_number at the schema', () => {
      expect(() => eurlex_get_document.input.parse({ celex_number: '   ' })).toThrow();
      expect(mockSparqlQuery).not.toHaveBeenCalled();
    });

    it('hands the handler the normalized CELEX', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32016R0679' })]);
      mockFetchContent.mockResolvedValue({
        content: 'body',
        contentAvailable: true,
        format: 'html',
        language: 'EN',
      });

      const input = eurlex_get_document.input.parse({ celex_number: '   32016r0679   ' });
      const result = await eurlex_get_document.handler(input, ctx);

      expect(result.celex_number).toBe('32016R0679');
      expect(
        mockSparqlQuery.mock.calls.map((c) => c[0] as string).find(isResolutionQuery),
      ).toContain('VALUES ?celexNumber { "32016R0679"^^xsd:string }');
    });
  });

  // --- #97 / #96: resolved work and its agents, against a CELLAR-shaped fake ---

  describe('fixture works (#97, #96)', () => {
    type Row = Record<string, { type: string; value: string }>;
    const uri = (value: string) => ({ type: 'uri', value });
    const literal = (value: string) => ({ type: 'literal', value });
    const T181_COPY = fixtureWork('62022TJ0181', 0);

    /** Per-work dimension values: only the canonical work's belong in the output. */
    const SUBJECTS: Record<string, string> = {
      [canonicalWork('62022TJ0181')]: 'http://eurovoc.europa.eu/canonical',
      [T181_COPY]: 'http://eurovoc.europa.eu/copy-only',
      [fixtureWork('62022TJ0181', 2)]: 'http://eurovoc.europa.eu/alias-only',
    };
    const BASES: Record<string, string> = {
      [canonicalWork('62022TJ0181')]: `${CELLAR}basis-of-canonical`,
      [T181_COPY]: `${CELLAR}basis-of-copy`,
    };

    /** Answer every query the handler issues from the fixture works it addresses. */
    const fakeCellar = async (q: string): Promise<Row[]> => {
      const works = addressedWorks(q);
      if (q.includes('AS ?celexCount')) {
        // The work_uri dereference: the lowest CELEX and the count, one row (#104).
        const [lowest] = works.map(({ celex }) => celex).toSorted();
        return [
          {
            ...(lowest ? { celex: literal(lowest) } : {}),
            celexCount: literal(String(works.length)),
          },
        ];
      }
      if (q.includes('cdm:work_created_by_agent')) return agentRows(q);
      if (q.includes('cdm:resource_legal_based_on_resource_legal')) {
        return works.flatMap(({ work }) =>
          BASES[work.uri] ? [{ legalBasis: uri(BASES[work.uri] as string) }] : [],
        );
      }
      if (q.includes('cdm:work_is_about_concept_eurovoc')) {
        return works.flatMap(({ work }) =>
          SUBJECTS[work.uri] ? [{ eurovoc: uri(SUBJECTS[work.uri] as string) }] : [],
        );
      }
      if (q.includes('cdm:work_has_resource-type')) {
        return works.map(({ celex, work }) => ({
          work: uri(work.uri),
          celexNumber: literal(celex),
          title: literal(`${celex} title`),
        }));
      }
      return celexWorkRows(q);
    };

    const getDocument = (args: Record<string, unknown>) => {
      mockSparqlQuery.mockImplementation(fakeCellar);
      return runToolContract(eurlex_get_document, { content_mode: 'metadata_only', ...args });
    };
    const textOf = (result: Awaited<ReturnType<typeof getDocument>>) =>
      result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

    it('#97: resolves 62022TJ0181 to its canonical work and reads metadata from that work alone', async () => {
      const result = await getDocument({ celex_number: '62022TJ0181' });

      const structured = eurlex_get_document.output.parse(result.structuredContent);
      expect(structured.work_uri).toBe(canonicalWork('62022TJ0181'));
      expect(structured.eurovoc_subjects).toEqual([
        { concept_uri: 'http://eurovoc.europa.eu/canonical' },
      ]);
      expect(structured.legal_basis).toEqual([{ work_uri: `${CELLAR}basis-of-canonical` }]);
      expect(textOf(result)).toContain(`**Work URI:** ${canonicalWork('62022TJ0181')}`);
      expect(textOf(result)).not.toContain('copy-only');
    });

    it('#97: a work_uri naming a copy serves the canonical work of its CELEX', async () => {
      const result = await getDocument({ work_uri: T181_COPY });

      const structured = eurlex_get_document.output.parse(result.structuredContent);
      expect(structured.celex_number).toBe('62022TJ0181');
      expect(structured.work_uri).toBe(canonicalWork('62022TJ0181'));
    });

    it('#97: 51988DC0713 resolves to its canonical work, not its sector-5 twin', async () => {
      const result = await getDocument({ celex_number: '51988DC0713' });
      expect(eurlex_get_document.output.parse(result.structuredContent).work_uri).toBe(
        canonicalWork('51988DC0713'),
      );
    });

    it('#96: 62012CJ0131 names the court as author and its Advocate General separately', async () => {
      const result = await getDocument({ celex_number: '62012CJ0131' });

      const structured = eurlex_get_document.output.parse(result.structuredContent);
      expect(structured.author_institution).toBe('Court of Justice');
      expect(structured.author_institutions).toEqual(['Court of Justice']);
      expect(structured.advocates_general).toEqual(['Jääskinen']);
      const text = textOf(result);
      expect(text).toContain('**Authors:** Court of Justice');
      expect(text).toContain('**Advocates General:** Jääskinen');
      expect(text).not.toContain('233d79cc');
    });

    it('#96: an AG opinion whose only author is its AG carries no author_institution', async () => {
      const result = await getDocument({ celex_number: '62024CC0505' });

      const structured = eurlex_get_document.output.parse(result.structuredContent);
      expect(structured.author_institution).toBeUndefined();
      expect(structured.author_institutions).toBeUndefined();
      expect(structured.advocates_general).toEqual(['Biondi']);
      const text = textOf(result);
      expect(text).not.toContain('**Author:**');
      expect(text).toContain('**Advocates General:** Biondi');
      expect(text).not.toContain('76d5fb73');
    });

    it('#335: a served expression outranks the full national work title on both surfaces', async () => {
      const celex = '82003PT1111(51)';
      const native = 'Supremo Tribunal de Justiça # SJ200311110031376';
      mockSparqlQuery.mockImplementation(async (q: string) => {
        if (q.includes('cdm:work_title'))
          return [
            {
              nationalWork: uri(canonicalWork(celex)),
              nationalTitle: literal(native),
              nationalCountry: uri('http://publications.europa.eu/resource/authority/country/PRT'),
              nationalEcli: literal('ECLI:PT:TEST:2003:1'),
            },
          ];
        if (q.includes('cdm:work_has_resource-type'))
          return [
            {
              celexNumber: literal(celex),
              ...(q.includes('?languageTitle') ? { languageTitle: literal('Português') } : {}),
            },
          ];
        return fakeCellar(q);
      });
      for (const [language, title] of [
        ['en', native],
        ['pt', 'Português'],
      ] as const) {
        const result = await runToolContract(eurlex_get_document, {
          celex_number: celex,
          language,
          content_mode: 'metadata_only',
        });
        expect(result.structuredContent).toMatchObject({
          title,
          countries: ['PRT'],
          ecli: 'ECLI:PT:TEST:2003:1',
        });
        for (const field of [title, 'PRT', 'ECLI:PT:TEST:2003:1'])
          expect(readCommonMark(textOf(result))).toContain(field);
      }
    });

    it('#96: a national-court decision names the court by cdm:court_national_name', async () => {
      const result = await getDocument({ celex_number: '82003PT1111(51)' });

      const structured = eurlex_get_document.output.parse(result.structuredContent);
      expect(structured.author_institutions).toEqual(['Supremo Tribunal de Justiça']);
      expect(structured.author_institution).toBe('Supremo Tribunal de Justiça');
      expect(structured.advocates_general).toBeUndefined();
      expect(textOf(result)).not.toContain('06234cad');
    });

    it('#96: lists every Advocate General of a work with several, in a stable order', async () => {
      const result = await getDocument({ celex_number: '61983CJ0271' });

      const structured = eurlex_get_document.output.parse(result.structuredContent);
      expect(structured.advocates_general).toEqual(['Mischo', 'VerLoren van Themaat']);
      expect(structured.author_institutions).toEqual(['Court of Justice']);
      expect(textOf(result)).toContain('**Advocates General:** Mischo, VerLoren van Themaat');
    });

    it('#96: leaves a co-legislated act unchanged and without advocates_general', async () => {
      const result = await getDocument({ celex_number: '32016R0679' });

      const structured = eurlex_get_document.output.parse(result.structuredContent);
      expect(structured.author_institution).toBe('Council of the European Union');
      expect(structured.author_institutions).toEqual([
        'Council of the European Union',
        'European Parliament',
      ]);
      expect(structured).not.toHaveProperty('advocates_general');
      expect(textOf(result)).not.toContain('Advocates General');
    });
  });

  // --- Consolidated texts and their base acts (#109, #110) ---

  describe('consolidated texts (#109, #110)', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-09-25T12:00:00Z'));
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const getDocument = (args: Record<string, unknown>) => {
      mockSparqlQuery.mockImplementation(fakeConsolidationCellar);
      return runToolContract(eurlex_get_document, { content_mode: 'metadata_only', ...args });
    };
    const structuredOf = (result: Awaited<ReturnType<typeof getDocument>>) =>
      eurlex_get_document.output.parse(result.structuredContent);
    const textOf = (result: Awaited<ReturnType<typeof getDocument>>) =>
      result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

    it('serves a consolidated text under its own CELEX, work, title, date, and type', async () => {
      const result = await getDocument({ celex_number: '02024R1689-20240712' });

      const structured = structuredOf(result);
      expect(structured.celex_number).toBe('02024R1689-20240712');
      expect(structured.work_uri).toBe(ACTS['02024R1689-20240712']?.uri);
      expect(structured.title).toBe('Consolidated text of 2024-07-12');
      expect(structured.date).toBe('2024-07-12');
      expect(structured.resource_type).toBe('Consolidated Text');
      expect(textOf(result)).toContain('## 02024R1689-20240712 — Consolidated text of 2024-07-12');
    });

    it('flags a base act with a consolidated version as superseded, in both channels', async () => {
      const result = await getDocument({ celex_number: '32016R0679' });

      const structured = structuredOf(result);
      expect(structured.is_superseded).toBe(true);
      expect(structured.current_consolidated_celex).toBe('02016R0679-20160504');
      expect(structured.consolidated_as_of).toBe('2016-05-04');
      expect(textOf(result)).toContain('**Current consolidated:** 02016R0679-20160504');
      expect(textOf(result)).toContain('**Consolidated as of:** 2016-05-04');
    });

    // --- #109: is_superseded describes the served text ---

    it('#109: resolve "current_consolidated" serves the newest version and reports it as current', async () => {
      const result = await getDocument({
        celex_number: '32024R1689',
        resolve: 'current_consolidated',
      });

      const structured = structuredOf(result);
      expect(structured.celex_number).toBe('02024R1689-20260727');
      expect(structured.requested_celex).toBe('32024R1689');
      expect(structured.is_superseded).toBe(false);
      expect(structured.current_consolidated_celex).toBe('02024R1689-20260727');
      expect(structured.consolidated_as_of).toBe('2026-07-27');
      expect(textOf(result)).toContain(
        '**Superseded:** false — this is the newest consolidated version.',
      );
    });

    it('#109: a stale base act names the newer version and says it is not a repeal', async () => {
      const result = await getDocument({ celex_number: '32016R0679' });

      expect(textOf(result)).toContain(
        '**Superseded:** true — consolidated version 02016R0679-20160504 (2016-05-04) is newer than this text; not a repeal (see In Force).',
      );
    });

    it('#109: an older consolidated text requested directly is superseded by the newest', async () => {
      const older = structuredOf(await getDocument({ celex_number: '02024R1689-20240712' }));
      expect(older.is_superseded).toBe(true);
      expect(older.current_consolidated_celex).toBe('02024R1689-20260727');
      expect(older.consolidated_as_of).toBe('2026-07-27');

      const newest = await getDocument({ celex_number: '02024R1689-20260727' });
      expect(structuredOf(newest).is_superseded).toBe(false);
      expect(structuredOf(newest).current_consolidated_celex).toBe('02024R1689-20260727');
      expect(textOf(newest)).toContain(
        '**Superseded:** false — this is the newest consolidated version.',
      );
    });

    it.each([
      ['22006A0901(01)', '02006A0901(01)-20090301', '2009-03-01'],
      // Numbered differently from the act: ordered by consolidation date, not CELEX.
      ['32000O0007', '02000O0007-20120101', '2012-01-01'],
      // 02002L0087-20270130 is dated after today and never the current version.
      ['32002L0087', '02002L0087-20240109', '2024-01-09'],
    ])(
      '#109: %s finds its current consolidated version %s through the based-on link',
      async (celex, current, asOf) => {
        const structured = structuredOf(await getDocument({ celex_number: celex }));

        expect(structured.is_superseded).toBe(true);
        expect(structured.current_consolidated_celex).toBe(current);
        expect(structured.consolidated_as_of).toBe(asOf);
      },
    );

    it('#109: a future-dated consolidated text is not superseded, and names the current version', async () => {
      const result = await getDocument({ celex_number: '02002L0087-20270130' });

      const structured = structuredOf(result);
      expect(structured.is_superseded).toBe(false);
      expect(structured.current_consolidated_celex).toBe('02002L0087-20240109');
      expect(structured.consolidated_as_of).toBe('2024-01-09');
      expect(textOf(result)).toContain(
        '**Superseded:** false — this consolidated version is dated after the current one, 02002L0087-20240109 (2024-01-09), and does not apply yet.',
      );
    });

    it('#109: resolve "current_consolidated" on a consolidated CELEX serves its base act\'s newest version', async () => {
      const structured = structuredOf(
        await getDocument({ celex_number: '02024R1689-20240712', resolve: 'current_consolidated' }),
      );

      expect(structured.celex_number).toBe('02024R1689-20260727');
      expect(structured.requested_celex).toBe('02024R1689-20240712');
      expect(structured.is_superseded).toBe(false);
    });

    const noticeOf = (result: Awaited<ReturnType<typeof getDocument>>) =>
      (result.structuredContent as { notice?: string }).notice;

    it('#109: an act whose only consolidated version is dated in the future carries no staleness fields or notice', async () => {
      const result = await getDocument({ celex_number: '32021D1442' });

      const structured = structuredOf(result);
      expect(structured).not.toHaveProperty('is_superseded');
      expect(structured).not.toHaveProperty('current_consolidated_celex');
      expect(noticeOf(result)).toBeUndefined();
    });

    it('#109: a future-dated consolidated text with no version in effect says it does not apply yet, in both channels', async () => {
      const result = await getDocument({ celex_number: '02021D1442-20261001' });

      const structured = structuredOf(result);
      expect(structured.celex_number).toBe('02021D1442-20261001');
      expect(structured.base_act_celex).toBe('32021D1442');
      expect(structured).not.toHaveProperty('is_superseded');
      expect(structured).not.toHaveProperty('current_consolidated_celex');
      const notice = noticeOf(result);
      expect(notice).toBe(
        'Consolidated version 02021D1442-20261001 is dated 2026-10-01 and does not apply yet; no consolidated version of its base act (32021D1442) is in effect.',
      );
      expect(textOf(result)).toContain(notice as string);
      expect(textOf(result)).not.toContain('Superseded');
    });

    it('#109: resolve "current_consolidated" on that future-dated text serves it with the same notice', async () => {
      const result = await getDocument({
        celex_number: '02021D1442-20261001',
        resolve: 'current_consolidated',
      });

      expect(structuredOf(result).celex_number).toBe('02021D1442-20261001');
      expect(structuredOf(result)).not.toHaveProperty('requested_celex');
      expect(noticeOf(result)).toContain('does not apply yet');
    });

    it('#109: resolve "current_consolidated" with only a future-dated version serves the base act and says so, in both channels', async () => {
      const result = await getDocument({
        celex_number: '32021D1442',
        resolve: 'current_consolidated',
      });

      const structured = structuredOf(result);
      expect(structured.celex_number).toBe('32021D1442');
      expect(structured).not.toHaveProperty('requested_celex');
      expect(structured).not.toHaveProperty('is_superseded');
      const notice = noticeOf(result);
      expect(notice).toBe(
        'No consolidated version of 32021D1442 is in effect yet (02021D1442-20261001 applies from 2026-10-01), so resolve "current_consolidated" served the base act.',
      );
      expect(textOf(result)).toContain(notice as string);
    });

    it('#109: the resolve notice rides behind the paging guidance when the body is also cut', async () => {
      mockFetchContent.mockResolvedValue({
        content: 'x'.repeat(50),
        contentAvailable: true,
        format: 'html',
        language: 'EN',
      });
      const result = await getDocument({
        celex_number: '32021D1442',
        resolve: 'current_consolidated',
        content_mode: 'paged',
        limit: 10,
      });

      const structured = result.structuredContent as { notice?: string; truncated?: boolean };
      expect(structured.truncated).toBe(true);
      expect(structured.notice).toContain('offset=10');
      expect(structured.notice).toContain('No consolidated version of 32021D1442 is in effect yet');
      expect(textOf(result)).toContain(structured.notice as string);
    });

    it('#109: once that version takes effect, resolve serves it with no notice', async () => {
      vi.setSystemTime(new Date('2026-10-01T00:30:00Z'));
      const result = await getDocument({
        celex_number: '32021D1442',
        resolve: 'current_consolidated',
      });

      const structured = structuredOf(result);
      expect(structured.celex_number).toBe('02021D1442-20261001');
      expect(structured.requested_celex).toBe('32021D1442');
      expect(structured.is_superseded).toBe(false);
      expect(noticeOf(result)).toBeUndefined();
    });

    it('#109: resolve on an act with no consolidated version at all serves it with no notice', async () => {
      const result = await getDocument({
        celex_number: '32026R2099',
        resolve: 'current_consolidated',
      });

      expect(structuredOf(result).celex_number).toBe('32026R2099');
      expect(noticeOf(result)).toBeUndefined();
    });

    it('#109: an act with no consolidated version carries none of the staleness fields', async () => {
      const result = await getDocument({ celex_number: '32026R2099' });

      const structured = structuredOf(result);
      expect(structured).not.toHaveProperty('is_superseded');
      expect(structured).not.toHaveProperty('current_consolidated_celex');
      expect(structured).not.toHaveProperty('consolidated_as_of');
      expect(textOf(result)).not.toContain('Superseded');
    });

    it('#109: the lookup keys on the typed CELEX, follows the based-on link, and excludes future dates', async () => {
      await getDocument({ celex_number: '32002L0087' });

      const lookup = mockSparqlQuery.mock.calls
        .map((c) => c[0] as string)
        .find(isConsolidationLookup) as string;
      expect(lookup).toContain('?baseWork cdm:resource_legal_id_celex "32002L0087"^^xsd:string .');
      expect(lookup).toContain('cdm:act_consolidated_based_on_resource_legal ?baseWork');
      expect(lookup).toContain('FILTER(STR(?currentDate) <= "2026-09-25")');
      expect(lookup).toContain('ORDER BY DESC(STR(?currentDate)) DESC(?currentCelex)');
      expect(lookup).not.toContain('act_consolidated_consolidates');
      // The future-dated arm rides the same query, filtered to dates after today.
      expect(lookup).toContain('FILTER(STR(?pendingDate) > "2026-09-25")');
    });

    it('#109: a base-act request issues no added query — the lookup replaces the old probe', async () => {
      await getDocument({ celex_number: '32024R1689' });

      const queries = mockSparqlQuery.mock.calls.map((c) => c[0] as string);
      expect(queryRoles(queries)).toEqual(METADATA_ROLES);
    });

    it('#109/#295: a consolidated-CELEX request resolves in one consolidation lookup without a separate CELEX resolution query', async () => {
      mockSparqlQuery.mockImplementation(fakeConsolidationCellar);

      const result = await runToolContract(eurlex_get_document, {
        celex_number: '02024R1689-20240712',
        content_mode: 'metadata_only',
      });
      expect(result.isError).toBeFalsy();
      // A consolidated text is corrected by no corrigendum (#242) and resolves in
      // findConsolidation alone without a second resolveCelexWorks query (#295).
      expect(queryRoles(mockSparqlQuery.mock.calls.map((c) => c[0] as string))).toEqual(
        METADATA_ROLES.filter((role) => role !== 'corrigenda' && role !== 'resolution'),
      );
    });

    it('#109: propagates a caller cancellation raised by the lookup on a consolidated CELEX', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      mockSparqlQuery.mockImplementation((q: string) =>
        isConsolidationLookup(q)
          ? Promise.reject(new DOMException('The operation was aborted.', 'AbortError'))
          : fakeConsolidationCellar(q),
      );

      const input = eurlex_get_document.input.parse({
        celex_number: '02024R1689-20240712',
        content_mode: 'metadata_only',
      });
      await expect(eurlex_get_document.handler(input, ctx)).rejects.toThrow(/aborted/);
    });

    // --- #110: a consolidated text reads its base act's metadata ---

    const expectAiActBase = (result: Awaited<ReturnType<typeof getDocument>>) => {
      const structured = structuredOf(result);
      expect(structured.base_act_celex).toBe('32024R1689');
      expect(structured.author_institutions).toEqual(
        expect.arrayContaining(['European Parliament', 'Council of the European Union']),
      );
      expect(structured.author_institutions).toHaveLength(2);
      expect(structured.in_force).toBe(true);
      expect(structured.eurovoc_subjects).toHaveLength(7);
      expect(structured.legal_basis).toHaveLength(2);
      const text = textOf(result);
      expect(text).toContain('**Base act:** 32024R1689');
      expect(text).toContain('**In Force:** true');
      expect(text).not.toContain('OP_DATPRO');
      expect(JSON.stringify(structured)).not.toContain('OP_DATPRO');
    };

    it("#110: a consolidated text reports its base act's authors, in-force status, subjects, and legal bases", async () => {
      const result = await getDocument({ celex_number: '02024R1689-20260727' });

      expectAiActBase(result);
      const structured = structuredOf(result);
      // Its own identity fields stay the consolidation's.
      expect(structured.celex_number).toBe('02024R1689-20260727');
      expect(structured.work_uri).toBe(ACTS['02024R1689-20260727']?.uri);
      expect(structured.resource_type).toBe('Consolidated Text');
      expect(structured.date).toBe('2026-07-27');
    });

    it('#110: resolve "current_consolidated" on the base act carries the same base-act fields', async () => {
      expectAiActBase(
        await getDocument({ celex_number: '32024R1689', resolve: 'current_consolidated' }),
      );
    });

    it('#110: the base act CELEX comes from the link, not the consolidated CELEX', async () => {
      const structured = structuredOf(await getDocument({ celex_number: '02003T0000-20040501' }));
      expect(structured.base_act_celex).toBe('12003T/TXT');
    });

    it("#110: in_force is the base act's, including false", async () => {
      const result = await getDocument({ celex_number: '01995R1422-20060701' });
      expect(structuredOf(result).base_act_celex).toBe('31995R1422');
      expect(structuredOf(result).in_force).toBe(false);
      expect(textOf(result)).toContain('**In Force:** false');
      // #111: so is the reason it is not in force.
      expect(structuredOf(result).repealed_by).toEqual(['32006R0951']);
      expect(structuredOf(result).end_of_validity).toBe('2006-06-30');
    });

    it('#110: a base act carries no base_act_celex and keeps its own metadata', async () => {
      const result = await getDocument({ celex_number: '32024R1689' });

      const structured = structuredOf(result);
      expect(structured).not.toHaveProperty('base_act_celex');
      expect(structured.work_uri).toBe(WORK.aiAct);
      expect(structured.author_institutions).toHaveLength(2);
      expect(textOf(result)).not.toContain('**Base act:**');
    });

    it.each([
      ['no based-on link', '02099R9999-20200101'],
      ['a base work with no CELEX', '02098R9998-20200101'],
    ])('#110: a consolidated text with %s reads its own metadata', async (_label, celex) => {
      const result = await getDocument({ celex_number: celex });

      const structured = structuredOf(result);
      expect(structured).not.toHaveProperty('base_act_celex');
      expect(structured.author_institutions).toEqual(['Provisional data']);
      expect(structured).not.toHaveProperty('in_force');
    });

    it('propagates a caller cancellation raised by the consolidation lookup on a base act', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      mockSparqlQuery.mockImplementation((q: string) =>
        q.includes('act_consolidated_') && !isResolutionQuery(q)
          ? Promise.reject(new DOMException('The operation was aborted.', 'AbortError'))
          : fakeConsolidationCellar(q),
      );

      const input = eurlex_get_document.input.parse({
        celex_number: '32016R0679',
        content_mode: 'metadata_only',
      });
      await expect(eurlex_get_document.handler(input, ctx)).rejects.toThrow(/aborted/);
    });
  });

  // --- #111: why an act is not in force ---

  describe('why an act is not in force (#111)', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-09-25T12:00:00Z'));
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const getDocument = (celex: string) => {
      mockSparqlQuery.mockImplementation(fakeConsolidationCellar);
      return runToolContract(eurlex_get_document, {
        celex_number: celex,
        content_mode: 'metadata_only',
      });
    };
    const structuredOf = (result: Awaited<ReturnType<typeof getDocument>>) =>
      eurlex_get_document.output.parse(result.structuredContent);
    const textOf = (result: Awaited<ReturnType<typeof getDocument>>) =>
      result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    const REASON_FIELDS = ['repealed_by', 'entry_into_force', 'end_of_validity'] as const;
    it('#333 retains the #111 repeal date and CELEX on an act no longer in force', async () => {
      expect(structuredOf(await getDocument('31995L0046'))).toMatchObject({
        in_force: false,
        end_of_validity: '2018-05-24',
        repealed_by: ['32016R0679'],
      });
    });

    it('#333 reports future repeal on both surfaces without changing the flag', async () => {
      vi.setSystemTime(new Date('2026-12-31T23:59:59Z'));
      mockSparqlQuery.mockImplementation(async (q: string) => {
        if (q.includes('AS ?datesOfEffect)')) {
          return [
            {
              endDates: {
                type: 'literal',
                value: `2027-07-09||${encodedComment('{A/PAR} 32024L1640')}`,
              },
            },
          ];
        }
        return fakeConsolidationCellar(q);
      });
      const result = await runToolContract(eurlex_get_document, {
        celex_number: '32016R0679',
        content_mode: 'metadata_only',
      });
      expect(structuredOf(result)).toMatchObject({
        in_force: true,
        end_of_validity: '2027-07-09',
        end_dates: [{ date: '2027-07-09', type: 'repealed', act: '32024L1640' }],
      });
      expect(result.structuredContent).toMatchObject({
        notice: expect.stringContaining('2027-07-09'),
      });
      expect(textOf(result)).toContain('2027-07-09 (repealed, 32024L1640)');
    });
    const REASON_LINES = ['**Repealed by:**', '**Entry into force:**', '**End of validity:**'];
    const FD_335 = 'http://publications.europa.eu/resource/authority/fd_335/';

    const expectNoReasons = (result: Awaited<ReturnType<typeof getDocument>>) => {
      const structured = structuredOf(result);
      for (const field of REASON_FIELDS) expect(structured).not.toHaveProperty(field);
      for (const line of REASON_LINES) expect(textOf(result)).not.toContain(line);
    };

    it.each([
      ['32016R0679', 'in force'],
      ['32003R1882', 'in force, though the target of three partial repeals'],
    ])('%s (%s) carries none of the reason fields', async (celex) => {
      const result = await getDocument(celex);
      expect(structuredOf(result).in_force).toBe(true);
      expect(textOf(result)).toContain('**In Force:** true');
      expectNoReasons(result);
    });

    it('a base-act request issues nine queries — the reasons ride the core and citation queries', async () => {
      await getDocument('31995L0046');
      expect(queryRoles(mockSparqlQuery.mock.calls.map((c) => c[0] as string))).toEqual(
        METADATA_ROLES,
      );
    });

    /**
     * The core, citation, and procedure queries run side by side (#173, #180), and a
     * failure of any ends the read the same way: a caller cancellation propagates, and
     * so does a CELLAR error, with the error the query raised.
     */
    it.each([
      ['core', 'cdm:work_has_resource-type'],
      ['citation', 'AS ?datesOfEffect)'],
      ['procedure', 'cdm:procedure_code_interinstitutional_reference_procedure'],
    ])('propagates a caller cancellation from the %s query', async (_label, marker) => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      mockSparqlQuery.mockImplementation((q: string) =>
        q.includes(marker)
          ? Promise.reject(new DOMException('The operation was aborted.', 'AbortError'))
          : fakeConsolidationCellar(q),
      );
      const input = eurlex_get_document.input.parse({
        celex_number: '31995L0046',
        content_mode: 'metadata_only',
      });
      await expect(eurlex_get_document.handler(input, ctx)).rejects.toThrow(/aborted/);
      expect(mockSparqlQuery.mock.calls.some(([q]) => (q as string).includes(marker))).toBe(true);
    });

    it.each([
      ['core', 'cdm:work_has_resource-type'],
      ['citation', 'AS ?datesOfEffect)'],
      ['procedure', 'cdm:procedure_code_interinstitutional_reference_procedure'],
    ])('fails the read with the CELLAR error the %s query raises', async (_label, marker) => {
      const timeout = serviceUnavailable('CELLAR SPARQL query timed out after 55000ms', {
        reason: 'sparql_timeout',
      });
      mockSparqlQuery.mockImplementation((q: string) =>
        q.includes(marker) ? Promise.reject(timeout) : fakeConsolidationCellar(q),
      );
      const result = await runToolContract(eurlex_get_document, {
        celex_number: '31995L0046',
        content_mode: 'metadata_only',
      });
      expect(result.isError).toBe(true);
      const error = (result.structuredContent as { error: { code: number; data: object } }).error;
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data).toMatchObject({ reason: 'sparql_timeout' });
      expect(result.structuredContent).not.toHaveProperty('dates_of_effect');
    });

    it('31995L0046: names its repealing act and end of validity, in both channels', async () => {
      const result = await getDocument('31995L0046');

      const structured = structuredOf(result);
      expect(structured.in_force).toBe(false);
      expect(structured.repealed_by).toEqual(['32016R0679']);
      expect(structured.end_of_validity).toBe('2018-05-24');
      expect(structured).not.toHaveProperty('entry_into_force');
      const text = textOf(result);
      expect(text).toContain('**In Force:** false');
      expect(text).toContain('**Repealed by:** 32016R0679');
      expect(text).toContain('**End of validity:** 2018-05-24');
      expect(text).not.toContain('**Entry into force:**');
    });

    it('32026R2099 before 2026-10-12: names its earliest entry into force, omitting the open-ended validity', async () => {
      const result = await getDocument('32026R2099');

      const structured = structuredOf(result);
      expect(structured.in_force).toBe(false);
      expect(structured.entry_into_force).toBe('2026-10-12');
      expect(structured).not.toHaveProperty('repealed_by');
      expect(structured).not.toHaveProperty('end_of_validity');
      expect(textOf(result)).toContain('**Entry into force:** 2026-10-12');
      expect(textOf(result)).not.toContain('9999-12-31');
    });

    it.each([
      ['on', '2026-10-12T00:30:00Z'],
      ['after', '2026-11-01T12:00:00Z'],
    ])(
      '32026R2099 %s its entry-into-force date (UTC) no longer reports it',
      async (_label, now) => {
        vi.setSystemTime(new Date(now));
        expectNoReasons(await getDocument('32026R2099'));
      },
    );

    it('reads "today" as the UTC date, not the local one', async () => {
      // 23:30 on 2026-10-11 UTC is already 2026-10-12 in UTC+1 and later zones.
      vi.setSystemTime(new Date('2026-10-11T23:30:00Z'));
      expect(structuredOf(await getDocument('32026R2099')).entry_into_force).toBe('2026-10-12');
    });

    it('32026R1975: a pending act reports its entry into force and a future end of validity', async () => {
      const result = await getDocument('32026R1975');

      const structured = structuredOf(result);
      expect(structured.in_force).toBe(false);
      expect(structured.entry_into_force).toBe('2026-09-29');
      expect(structured.end_of_validity).toBe('2030-12-31');
      expect(structured).not.toHaveProperty('repealed_by');
      const text = textOf(result);
      expect(text).toContain('**Entry into force:** 2026-09-29');
      expect(text).toContain('**End of validity:** 2030-12-31');
    });

    it.each([
      ['32000D0670', '2002-12-31'],
      ['32020D1531', '2024-03-17'],
    ])(
      '%s: a real end of validity recorded beside 9999-12-31 is reported, in both channels',
      async (celex, date) => {
        const result = await getDocument(celex);

        const structured = structuredOf(result);
        expect(structured.in_force).toBe(false);
        expect(structured.end_of_validity).toBe(date);
        expect(textOf(result)).toContain(`**End of validity:** ${date}`);
        expect(textOf(result)).not.toContain('9999-12-31');
      },
    );

    it('excludes the open-ended placeholder inside the end-of-validity OPTIONAL', async () => {
      await getDocument('32000D0670');

      const core = mockSparqlQuery.mock.calls
        .map((c) => c[0] as string)
        .find((q) => q.includes('cdm:work_has_resource-type')) as string;
      expect(core).toMatch(
        /OPTIONAL \{[^{}]*cdm:resource_legal_date_end-of-validity \?(\w+) \.[^{}]*FILTER\(STR\(\?\1\) != "9999-12-31"\)[^{}]*\}/,
      );
    });

    it('a repeal edge with no CELEX and an open-ended validity yield no reason fields', async () => {
      const result = await getDocument('31990R0001');
      expect(structuredOf(result).in_force).toBe(false);
      expectNoReasons(result);
    });

    it("a consolidated text reports its base act's reasons", async () => {
      const result = await getDocument('01995L0046-20180525');

      const structured = structuredOf(result);
      expect(structured.base_act_celex).toBe('31995L0046');
      expect(structured.in_force).toBe(false);
      expect(structured.repealed_by).toEqual(['32016R0679']);
      expect(structured.end_of_validity).toBe('2018-05-24');
      expect(textOf(result)).toContain('**Repealed by:** 32016R0679');
    });

    it('reports unidentified repealers without writing URIs to repealed_by (#322)', async () => {
      const uri =
        'http://publications.europa.eu/resource/cellar/b508fa82-fe71-11f1-b38b-01aa75ed71a1';
      mockSparqlQuery.mockImplementation(async (q: string) => {
        const rows = await fakeConsolidationCellar(q);
        if (!q.includes('AS ?incompleteRepealers')) return rows;
        return rows.map((r) => ({ ...r, incompleteRepealers: { type: 'literal', value: uri } }));
      });
      const result = await runToolContract(eurlex_get_document, {
        celex_number: '31995L0046',
        content_mode: 'metadata_only',
      });
      expect(result.structuredContent).toMatchObject({
        repealed_by: ['32016R0679'],
        notice: expect.stringContaining(uri),
      });
      expect(textOf(result)).toContain(uri);
    });

    it('sorts several repealing acts and reads the dates as string aggregates', async () => {
      mockSparqlQuery.mockImplementation(async (q: string) => {
        const rows = await fakeConsolidationCellar(q);
        if (!q.includes('cdm:work_has_resource-type')) return rows;
        return rows.map((r) => ({
          ...r,
          inForce: { type: 'literal', value: '0' },
          repealedBy: { type: 'literal', value: '32012R0528 32008R1101 32009R0217' },
        }));
      });
      const result = await runToolContract(eurlex_get_document, {
        celex_number: '32003R1882',
        content_mode: 'metadata_only',
      });

      expect(structuredOf(result).repealed_by).toEqual(['32008R1101', '32009R0217', '32012R0528']);
      expect(textOf(result)).toContain('**Repealed by:** 32008R1101, 32009R0217, 32012R0528');
      // CELLAR computes a grouped MAX over an OPTIONAL xsd:date wrongly; STR() avoids it.
      const core = mockSparqlQuery.mock.calls
        .map((c) => c[0] as string)
        .find((q) => q.includes('cdm:work_has_resource-type'));
      expect(core).toMatch(/MAX\(STR\(\?\w+\)\) AS \?endOfValidity/);
    });

    it('takes the earliest entry into force from the dates of effect, however many entries a date splits into (#173, #181)', async () => {
      vi.setSystemTime(new Date('2026-01-01T12:00:00Z'));
      mockSparqlQuery.mockImplementation(async (q: string) => {
        const rows = await fakeConsolidationCellar(q);
        if (!q.includes('AS ?datesOfEffect)')) return rows;
        // Several types and provisions on the earliest date, listed in no particular order.
        const items = [
          `2027-03-26|{MA|${FD_335}MA}|${encodedComment('{V} {ART} 12')}`,
          `2026-10-12|{MA|${FD_335}MA}|${encodedComment('{MA/PART} {V} {ART} 12(b)')}`,
          `2026-10-12|{MA|${FD_335}MA}|${encodedComment('{V} {ART} 12')}`,
          `2026-10-12|{EV|${FD_335}EV}|${encodedComment('{DATPUB} +20 {V} {ART} 12')}`,
          `2026-10-12|{EV|${FD_335}EV}|${encodedComment('{V} {ANN} II')}`,
          '2029-03-26||',
        ];
        return [{ datesOfEffect: { type: 'literal', value: items.join(' ') } }];
      });
      const result = await runToolContract(eurlex_get_document, {
        celex_number: '32026R2099',
        content_mode: 'metadata_only',
      });
      const structured = structuredOf(result);
      expect(structured.entry_into_force).toBe('2026-10-12');
      expect(structured.dates_of_effect?.slice(0, 4)).toEqual([
        { date: '2026-10-12', type: 'entry_into_force', provision: 'Annex II' },
        { date: '2026-10-12', type: 'entry_into_force', provision: 'Article 12' },
        { date: '2026-10-12', type: 'application', provision: 'Article 12' },
        { date: '2026-10-12', type: 'partial_application', provision: 'Article 12(b)' },
      ]);
      expect(textOf(result)).toContain('**Entry into force:** 2026-10-12');
    });
  });

  // --- #187/#188: dates CELLAR records with no date, and dates an amendment may have moved ---

  describe('#187/#188 no-date values and amended date-setting articles', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-11-09T12:00:00Z'));
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const call = (args: Record<string, unknown>) => {
      mockSparqlQuery.mockImplementation(fakeConsolidationCellar);
      return runToolContract(eurlex_get_document, { content_mode: 'metadata_only', ...args });
    };
    const getDocument = (celex: string) => call({ celex_number: celex });
    const structuredOf = (result: Awaited<ReturnType<typeof call>>) =>
      eurlex_get_document.output.parse(result.structuredContent);
    const textOf = (result: Awaited<ReturnType<typeof call>>) =>
      result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    const noticeOf = (result: Awaited<ReturnType<typeof call>>) =>
      (result.structuredContent as { notice?: string }).notice;
    const sent = () => mockSparqlQuery.mock.calls.map((c) => c[0] as string);
    const lineOf = (result: Awaited<ReturnType<typeof call>>, label: string) =>
      textOf(result)
        .split('\n')
        .find((line) => line.startsWith(label));
    const expectNoPlaceholder = (result: Awaited<ReturnType<typeof call>>) => {
      for (const placeholder of ['1001-01-01', '1002-02-02']) {
        expect(JSON.stringify(result.structuredContent)).not.toContain(placeholder);
        expect(textOf(result)).not.toContain(placeholder);
      }
    };

    // --- #187 ---

    const MDR_DATES = [
      { date: '2017-05-25', type: 'entry_into_force', provision: 'Article 123.1' },
      { date: '2017-11-26', type: 'partial_application' },
      { date: '2018-05-26', type: 'partial_application', provision: 'Article 123.3(c)' },
      { date: '2019-05-26', type: 'partial_application', provision: 'Article 123.3(i)' },
      { date: '2020-04-24', type: 'partial_application', provision: 'Article 123.3(j)' },
      { date: '2021-05-26', type: 'application', provision: 'Article 123.2' },
      { date: '2021-05-26', type: 'partial_application' },
      { date: '2023-05-26', type: 'partial_application' },
      { date: '2025-05-26', type: 'partial_application' },
      { date: '2027-05-26', type: 'partial_application', provision: 'Article 123.3(g)' },
    ];

    it('#187 32017R0745: the dates open with its entry into force and hold no placeholder stage, on both surfaces', async () => {
      const result = await getDocument('32017R0745');
      const structured = structuredOf(result);
      expect(structured.in_force).toBe(true);
      expect(structured.dates_of_effect).toEqual(MDR_DATES);
      expect(structured).not.toHaveProperty('entry_into_force');
      expect(lineOf(result, '**Dates of effect:**')).toBe(
        '**Dates of effect:** 2017-05-25 (entry_into_force, Article 123.1), 2017-11-26 (partial_application), 2018-05-26 (partial_application, Article 123.3(c)), 2019-05-26 (partial_application, Article 123.3(i)), 2020-04-24 (partial_application, Article 123.3(j)), 2021-05-26 (application, Article 123.2), 2021-05-26 (partial_application), 2023-05-26 (partial_application), 2025-05-26 (partial_application), 2027-05-26 (partial_application, Article 123.3(g))',
      );
      expectNoPlaceholder(result);
    });

    it.each([
      ['32016L0802', undefined],
      ['32025L0872', ['2025-12-31', '2026-01-01', '2027-12-31', '2028-01-01']],
      ['31996L0062', ['1998-05-21']],
    ])('#187 %s: transposition deadlines keep only real dates', async (celex, deadlines) => {
      const result = await getDocument(celex);
      expect(structuredOf(result).transposition_deadlines).toEqual(deadlines);
      expect(lineOf(result, '**Transposition deadlines:**')).toBe(
        deadlines ? `**Transposition deadlines:** ${deadlines.join(', ')}` : undefined,
      );
      expectNoPlaceholder(result);
    });

    it('#187 31977R0256: an act not in force whose only end of validity is 1002-02-02 carries none', async () => {
      const result = await getDocument('31977R0256');
      const structured = structuredOf(result);
      expect(structured.in_force).toBe(false);
      expect(structured).not.toHaveProperty('end_of_validity');
      expect(lineOf(result, '**End of validity:**')).toBeUndefined();
      expect(structured.dates_of_effect).toEqual([
        { date: '1977-02-01', type: 'application', provision: 'Article 1' },
        { date: '1977-02-11', type: 'entry_into_force', provision: 'Article 2' },
      ]);
      expectNoPlaceholder(result);
    });

    it('#187 31980D0032: an act whose only date of effect is 1002-02-02 carries no dates_of_effect', async () => {
      const result = await getDocument('31980D0032');
      expect(structuredOf(result)).not.toHaveProperty('dates_of_effect');
      expect(lineOf(result, '**Dates of effect:**')).toBeUndefined();
      expectNoPlaceholder(result);
    });

    it('#187 32026D2306 on 2026-11-09: a placeholder application date no longer hides the entry into force ahead', async () => {
      const result = await getDocument('32026D2306');
      const structured = structuredOf(result);
      expect(structured.in_force).toBe(false);
      expect(structured.entry_into_force).toBe('2026-11-10');
      expect(structured.dates_of_effect).toEqual([
        { date: '2026-11-10', type: 'entry_into_force', provision: 'Article 2' },
      ]);
      expect(lineOf(result, '**Entry into force:**')).toBe('**Entry into force:** 2026-11-10');
      expectNoPlaceholder(result);
    });

    it('reports amendments touching the second deadline article without changing dates of effect (#314)', async () => {
      mockSparqlQuery.mockImplementation(async (q: string) => {
        const rows = await fakeConsolidationCellar(q);
        if (!q.includes('AS ?deadlines)')) return rows;
        return [
          {
            deadlines: {
              type: 'literal',
              value: `2028-08-02||${encodedComment('{V} {ART} 111.2 {ET} 113.4')}`,
            },
          },
        ];
      });
      const result = await runToolContract(eurlex_get_document, {
        celex_number: '32024R1689',
        content_mode: 'metadata_only',
      });
      expect(result.structuredContent).toMatchObject({
        deadlines: [
          { date: '2028-08-02', provision: 'Article 111.2' },
          { date: '2028-08-02', provision: 'Article 113.4' },
        ],
        notice: expect.stringContaining('deadlines'),
      });
      expect(result.structuredContent).not.toHaveProperty('dates_of_effect');
      expect(textOf(result)).toContain('2028-08-02 (Article 113.4)');
      expect(textOf(result)).toContain('32026R1744 (Article 113)');
      expect(textOf(result)).not.toContain('dates_of_effect');
    });

    // --- #188 ---

    const AI_ACT_NOTICE =
      'An amending act changed an article setting dates listed in dates_of_effect: 32026R1744 (Article 113). CELLAR may not have updated those dates; confirm them in the current consolidated version, 02024R1689-20260727 (current_consolidated_celex), or, for an amendment it does not merge yet, in the amending act.';
    const AI_ACT_DATES = [
      { date: '2024-08-01', type: 'entry_into_force', provision: 'Article 113' },
      { date: '2025-02-02', type: 'partial_application', provision: 'Article 113(a)' },
      { date: '2025-08-02', type: 'partial_application', provision: 'Article 113(b)' },
      { date: '2026-08-02', type: 'application', provision: 'Article 113' },
      { date: '2027-08-02', type: 'partial_application', provision: 'Article 113(c)' },
    ];

    it('#188 32024R1689: names the amending act, the article, and the current consolidated version, on both surfaces', async () => {
      const result = await getDocument('32024R1689');
      expect(noticeOf(result)).toBe(AI_ACT_NOTICE);
      expect(textOf(result)).toContain(AI_ACT_NOTICE);
      // The notice adds, removes, and reorders no date.
      expect(structuredOf(result).dates_of_effect).toEqual(AI_ACT_DATES);
    });

    it.each([
      { resolve: 'as_requested', content_mode: 'metadata_only' },
      { resolve: 'as_requested', content_mode: 'paged' },
      { resolve: 'as_requested', content_mode: 'full' },
      { resolve: 'current_consolidated', content_mode: 'metadata_only' },
      { resolve: 'current_consolidated', content_mode: 'paged' },
      { resolve: 'current_consolidated', content_mode: 'full' },
    ])('#188 32024R1689 carries the notice under %j', async (args) => {
      mockFetchContent.mockResolvedValue({
        content: 'Article 113 Entry into force and application',
        contentAvailable: true,
        language: 'EN',
        format: 'html',
      });
      const result = await call({ celex_number: '32024R1689', ...args });
      expect(result.isError).toBeFalsy();
      expect(noticeOf(result)).toBe(AI_ACT_NOTICE);
      expect(textOf(result)).toContain(AI_ACT_NOTICE);
      expect(structuredOf(result).dates_of_effect).toEqual(AI_ACT_DATES);
    });

    it('#188 rides the truncation guidance when the body window is cut, and an offset past the end keeps it in notice', async () => {
      mockFetchContent.mockResolvedValue({
        content: 'Article 113 Entry into force and application',
        contentAvailable: true,
        language: 'EN',
        format: 'html',
      });
      const cut = await call({ celex_number: '32024R1689', content_mode: 'paged', limit: 10 });
      const structured = cut.structuredContent as { notice?: string; truncated?: boolean };
      expect(structured.truncated).toBe(true);
      expect(structured.notice).toBe(
        `For specific articles, use select: { articles: "5,17" }. To find section headings and offsets, use outline: true. Continue with content_mode="paged" and offset=10. ${AI_ACT_NOTICE}`,
      );
      expect(textOf(cut)).toContain(AI_ACT_NOTICE);

      const past = await call({ celex_number: '32024R1689', content_mode: 'paged', offset: 9999 });
      expect(structuredOf(past).has_more).toBe(false);
      expect(noticeOf(past)).toBe(AI_ACT_NOTICE);
    });

    it('#188 02024R1689-20260727: the consolidated text carries its base act’s notice', async () => {
      const result = await getDocument('02024R1689-20260727');
      expect(noticeOf(result)).toBe(AI_ACT_NOTICE);
      expect(textOf(result)).toContain(AI_ACT_NOTICE);
      // The query keys on the base act, never the consolidated text.
      const query = sent().find(isDateAmendmentsQuery) as string;
      expect(query).toContain(`<${WORK.aiAct}>`);
      expect(query).not.toContain(`<${ACTS['02024R1689-20260727']?.uri}>`);
    });

    it('#188 32023R1115: names both amending acts and Article 38, pointing to them when no consolidated version is in effect', async () => {
      const result = await getDocument('32023R1115');
      const notice =
        'Amending acts changed an article setting dates listed in dates_of_effect: 32024R3234 (Article 38) and 32025R2650 (Article 38). CELLAR may not have updated those dates; confirm them in the amending acts.';
      expect(noticeOf(result)).toBe(notice);
      expect(textOf(result)).toContain(notice);
    });

    it('#188 32017R0745: the notice beside a dropped placeholder stage leaves the list as the reader produced it', async () => {
      const result = await getDocument('32017R0745');
      expect(noticeOf(result)).toBe(
        'Amending acts changed an article setting dates listed in dates_of_effect: 32020R0561 (Article 123), 32023R0607 (Article 123), and 32024R1860 (Article 123). CELLAR may not have updated those dates; confirm them in the amending acts.',
      );
      expect(structuredOf(result).dates_of_effect).toEqual(MDR_DATES);
    });

    it('#188 32099R0050: a location in the article followed by a dot counts; a longer number, a lettered article, and the compact form do not', async () => {
      const result = await getDocument('32099R0050');
      expect(noticeOf(result)).toBe(
        'An amending act changed an article setting dates listed in dates_of_effect: 32099R0060 (Article 5). CELLAR may not have updated those dates; confirm them in the amending act.',
      );
    });

    it.each([
      ['32016R0679', 'a consolidated version in effect, no amendment of a date-setting article'],
      ['32024L1760', 'amended, but not Article 38'],
      ['32011R1227', 'its amended Article 8 cited only by placeholder-dated stages'],
    ])('#188 %s (%s) carries no notice', async (celex) => {
      const result = await getDocument(celex);
      expect(result.isError).toBeFalsy();
      expect(noticeOf(result)).toBeUndefined();
      expect(textOf(result)).not.toContain('Amending act');
      expect(textOf(result)).not.toContain('An amending act');
    });

    it('#188 a legislative metadata read sends one query more, keyed on the act; case law sends none', async () => {
      await getDocument('32024R1689');
      expect(queryRoles(sent())).toEqual(
        roles(
          'resolution',
          'consolidation',
          'core',
          'citation',
          'agents',
          'legal_basis',
          'eurovoc',
          'procedures',
          'date_amendments',
          'corrigenda',
        ),
      );
      expect(sent().find(isDateAmendmentsQuery)).toContain(
        `<http://www.w3.org/2002/07/owl#annotatedTarget> <${WORK.aiAct}> ;\n    <http://www.w3.org/2002/07/owl#annotatedProperty> cdm:resource_legal_amends_resource_legal`,
      );

      mockSparqlQuery.mockClear();
      await getDocument('62012CJ0131');
      expect(sent().filter(isDateAmendmentsQuery)).toEqual([]);
    });

    it('#188 the query is in flight before the core and citation queries settle', async () => {
      let markIssued!: () => void;
      const issued = new Promise<void>((resolve) => {
        markIssued = resolve;
      });
      mockSparqlQuery.mockImplementation(async (q: string) => {
        if (isDateAmendmentsQuery(q)) markIssued();
        if (q.includes('cdm:work_has_resource-type') || q.includes('AS ?datesOfEffect)')) {
          await Promise.race([
            issued,
            new Promise((_, reject) =>
              setTimeout(
                () => reject(new Error('the date-amendments query waited on the metadata')),
                200,
              ),
            ),
          ]);
        }
        return fakeConsolidationCellar(q);
      });
      const result = await runToolContract(eurlex_get_document, {
        celex_number: '32024R1689',
        content_mode: 'metadata_only',
      });
      expect(result.isError).toBeFalsy();
      expect(noticeOf(result)).toBe(AI_ACT_NOTICE);
    });

    it('#188 propagates a caller cancellation raised by the query', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      mockSparqlQuery.mockImplementation((q: string) =>
        isDateAmendmentsQuery(q)
          ? Promise.reject(new DOMException('The operation was aborted.', 'AbortError'))
          : fakeConsolidationCellar(q),
      );
      const input = eurlex_get_document.input.parse({
        celex_number: '32024R1689',
        content_mode: 'metadata_only',
      });
      await expect(eurlex_get_document.handler(input, ctx)).rejects.toThrow(/aborted/);
    });

    it('#188 fails the read with the CELLAR error the query raises', async () => {
      const timeout = serviceUnavailable('CELLAR SPARQL query timed out after 55000ms', {
        reason: 'sparql_timeout',
      });
      mockSparqlQuery.mockImplementation((q: string) =>
        isDateAmendmentsQuery(q) ? Promise.reject(timeout) : fakeConsolidationCellar(q),
      );
      const result = await runToolContract(eurlex_get_document, {
        celex_number: '32024R1689',
        content_mode: 'metadata_only',
      });
      expect(result.isError).toBe(true);
      const error = (result.structuredContent as { error: { code: number; data: object } }).error;
      expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(error.data).toMatchObject({ reason: 'sparql_timeout' });
    });
  });

  // --- #169: ELI, OJ reference, dates of effect, transposition deadlines ---

  describe('citation facts (#169)', () => {
    const getDocument = (celex: string) => {
      mockSparqlQuery.mockImplementation(fakeConsolidationCellar);
      return runToolContract(eurlex_get_document, {
        celex_number: celex,
        content_mode: 'metadata_only',
      });
    };
    const structuredOf = (result: Awaited<ReturnType<typeof getDocument>>) =>
      eurlex_get_document.output.parse(result.structuredContent);
    const textOf = (result: Awaited<ReturnType<typeof getDocument>>) =>
      result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    const sentQuery = (marker: string) =>
      mockSparqlQuery.mock.calls
        .map((c) => c[0] as string)
        .find((q) => q.includes(marker)) as string;
    const coreQuery = () => sentQuery('cdm:work_has_resource-type');
    const citationQuery = () => sentQuery('AS ?datesOfEffect)');
    const CITATION_LINES = [
      '**ELI:**',
      '**OJ reference:**',
      '**Dates of effect:**',
      '**Transposition deadlines:**',
    ];

    it.each([
      {
        celex: '32016R0679',
        eli: 'http://data.europa.eu/eli/reg/2016/679/oj',
        oj: 'OJ L 119, 4.5.2016, p. 1–88',
        dates: [
          { date: '2016-05-24', type: 'entry_into_force' },
          { date: '2018-05-25', type: 'application' },
        ],
        datesLine: '2016-05-24 (entry_into_force), 2018-05-25 (application)',
        transposition: undefined,
      },
      {
        celex: '32024R1689',
        eli: 'http://data.europa.eu/eli/reg/2024/1689/oj',
        oj: 'OJ L, 2024/1689, 12.7.2024',
        dates: [
          { date: '2024-08-01', type: 'entry_into_force', provision: 'Article 113' },
          { date: '2025-02-02', type: 'partial_application', provision: 'Article 113(a)' },
          { date: '2025-08-02', type: 'partial_application', provision: 'Article 113(b)' },
          { date: '2026-08-02', type: 'application', provision: 'Article 113' },
          { date: '2027-08-02', type: 'partial_application', provision: 'Article 113(c)' },
        ],
        datesLine:
          '2024-08-01 (entry_into_force, Article 113), 2025-02-02 (partial_application, Article 113(a)), 2025-08-02 (partial_application, Article 113(b)), 2026-08-02 (application, Article 113), 2027-08-02 (partial_application, Article 113(c))',
        transposition: undefined,
      },
      {
        celex: '32019L1937',
        eli: 'http://data.europa.eu/eli/dir/2019/1937/oj',
        oj: 'OJ L 305, 26.11.2019, p. 17–56',
        dates: [{ date: '2019-12-16', type: 'entry_into_force' }],
        datesLine: '2019-12-16 (entry_into_force)',
        transposition: ['2021-12-17', '2023-12-17'],
      },
    ])(
      '$celex returns its four citation facts on both surfaces, and no entry_into_force, from their own query',
      async (row) => {
        const result = await getDocument(row.celex);
        const structured = structuredOf(result);
        expect(structured.eli).toBe(row.eli);
        expect(structured.oj_reference).toBe(row.oj);
        expect(structured.dates_of_effect).toEqual(row.dates);
        expect(structured.transposition_deadlines).toEqual(row.transposition);
        expect(structured).not.toHaveProperty('entry_into_force');

        const text = textOf(result);
        expect(text).toContain(`**ELI:** ${row.eli}`);
        expect(text).toContain(`**OJ reference:** ${row.oj}`);
        expect(text).toContain(`**Dates of effect:** ${row.datesLine}`);
        if (row.transposition) {
          expect(text).toContain(`**Transposition deadlines:** ${row.transposition.join(', ')}`);
        } else {
          expect(text).not.toContain('**Transposition deadlines:**');
        }
        expect(text).not.toContain('**Entry into force:**');
        expect(queryRoles(mockSparqlQuery.mock.calls.map((c) => c[0] as string))).toEqual(
          METADATA_ROLES,
        );
      },
    );

    it('#173: the core query reads none of the citation facts; the citation query only aggregates', async () => {
      await getDocument('32016R0679');
      const core = coreQuery();
      for (const pattern of [
        'cdm:resource_legal_eli',
        'type_of_date',
        'official-journal',
        'cdm:resource_legal_date_entry-into-force',
        'AS ?entryIntoForce)',
        'AS ?datesOfEffect)',
      ]) {
        expect(core).not.toContain(pattern);
      }
      const citation = citationQuery();
      expect(citation).not.toContain('GROUP BY');
      expect(citation).not.toContain('cdm:work_has_resource-type');
      expect(citation).not.toContain('?inForce');
      // Every projected column is an aggregate, so CELLAR returns exactly one row.
      const projection = citation.slice(citation.indexOf('SELECT') + 6, citation.indexOf('WHERE'));
      expect(projection.replace(/\((?:MIN|GROUP_CONCAT)\(.*\) AS \?\w+\)/g, '').trim()).toBe('');
    });

    it.each([
      ['31962R0017', true],
      ['32016R0679', false],
    ])(
      '#173: %s carries the original-language page join in the citation query: %s',
      async (celex, joined) => {
        await getDocument(celex);
        expect(citationQuery().includes('?ojOriginalFirst')).toBe(joined);
        expect(coreQuery()).not.toContain('ojOriginal');
      },
    );

    it('31995L0046: the repealed directive keeps its repeal and end of validity beside the new fields', async () => {
      const result = await getDocument('31995L0046');
      const structured = structuredOf(result);
      expect(structured.oj_reference).toBe('OJ L 281, 23.11.1995, p. 31–50');
      expect(structured.transposition_deadlines).toEqual(['1998-10-24']);
      expect(structured.dates_of_effect).toEqual([
        { date: '1995-12-13', type: 'entry_into_force' },
      ]);
      expect(structured.repealed_by).toEqual(['32016R0679']);
      expect(structured.end_of_validity).toBe('2018-05-24');
      expect(structured).not.toHaveProperty('entry_into_force');
    });

    it('31962R0017: before the English edition, cites the original-language pages without a series letter', async () => {
      const result = await getDocument('31962R0017');
      expect(structuredOf(result).oj_reference).toBe('OJ 13, 21.2.1962, p. 204–211');
      expect(textOf(result)).toContain('**OJ reference:** OJ 13, 21.2.1962, p. 204–211');
    });

    it('32016L0680R(01): the corrigendum cites the English edition’s single page and its own ELI', async () => {
      const structured = structuredOf(await getDocument('32016L0680R(01)'));
      expect(structured.oj_reference).toBe('OJ L 127, 23.5.2018, p. 6');
      expect(structured.eli).toBe(
        'http://data.europa.eu/eli/dir/2016/680/corrigendum/2018-05-23/oj',
      );
      expect(structured).not.toHaveProperty('dates_of_effect');
      // A post-1973 act skips the costly original-language page join.
      expect(citationQuery()).not.toContain('ojOriginal');
    });

    it('32004D0752: cites the earliest of its three issues and ends with a partial effect', async () => {
      const structured = structuredOf(await getDocument('32004D0752'));
      expect(structured.oj_reference).toBe('OJ L 333, 9.11.2004, p. 7–11');
      expect(structured.dates_of_effect?.at(-1)).toEqual({
        date: '2005-12-12',
        type: 'takes_partial_effect',
      });
      expect(structured.repealed_by).toEqual(['32016R1192']);
    });

    it('31983R2215: one date carrying two types is listed once per type, entry into force first', async () => {
      const result = await getDocument('31983R2215');
      expect(structuredOf(result).dates_of_effect).toEqual([
        { date: '1983-08-07', type: 'entry_into_force', provision: 'Article 2' },
        { date: '1983-08-07', type: 'application', provision: 'Article 1' },
      ]);
      expect(textOf(result)).toContain(
        '**Dates of effect:** 1983-08-07 (entry_into_force, Article 2), 1983-08-07 (application, Article 1)',
      );
    });

    // --- #181: the provision and partial scope behind each date ---

    it('32023R2854: the Data Act’s staged dates, each set by Article 50, two of them partial', async () => {
      const result = await getDocument('32023R2854');
      expect(structuredOf(result).dates_of_effect).toEqual([
        { date: '2024-01-11', type: 'entry_into_force', provision: 'Article 50' },
        { date: '2025-09-12', type: 'application', provision: 'Article 50' },
        { date: '2026-09-12', type: 'partial_application', provision: 'Article 50' },
        { date: '2027-09-12', type: 'partial_application', provision: 'Article 50' },
      ]);
      expect(textOf(result)).toContain(
        '**Dates of effect:** 2024-01-11 (entry_into_force, Article 50), 2025-09-12 (application, Article 50), 2026-09-12 (partial_application, Article 50), 2027-09-12 (partial_application, Article 50)',
      );
    });

    it('32004D0752: a comment naming its article and another act yields no provision, on either surface', async () => {
      const result = await getDocument('32004D0752');
      expect(structuredOf(result).dates_of_effect).toEqual([
        { date: '2004-11-10', type: 'entry_into_force', provision: 'Article 4' },
        { date: '2005-12-12', type: 'takes_partial_effect' },
      ]);
      expect(textOf(result)).toContain(
        '**Dates of effect:** 2004-11-10 (entry_into_force, Article 4), 2005-12-12 (takes_partial_effect)',
      );
    });

    it('02024R1689-20260727: a consolidated text carries its base act’s provisions', async () => {
      const result = await getDocument('02024R1689-20260727');
      const structured = structuredOf(result);
      expect(structured.base_act_celex).toBe('32024R1689');
      expect(structured.dates_of_effect?.[1]).toEqual({
        date: '2025-02-02',
        type: 'partial_application',
        provision: 'Article 113(a)',
      });
      expect(textOf(result)).toContain('2025-02-02 (partial_application, Article 113(a))');
    });

    it('renders a provision as CommonMark reads it back, and an untyped entry by its date alone', () => {
      const text = (
        eurlex_get_document.format!({
          celex_number: '32024R1689',
          content_format: 'html',
          content_mode: 'metadata_only',
          content_status: 'not_requested',
          dates_of_effect: [
            { date: '2025-02-02', type: 'partial_application', provision: 'Article 113(a)' },
            { date: '2026-01-01' },
          ],
        } as never)[0] as { text: string }
      ).text;
      const line = text.split('\n').find((l) => l.startsWith('**Dates of effect:**')) as string;
      expect(line).toBe(
        '**Dates of effect:** 2025-02-02 (partial_application, Article 113(a)), 2026-01-01',
      );
      expect(readCommonMark(line)).toBe(
        '⟨strong⟩Dates of effect:⟨/strong⟩ 2025-02-02 (partial_application, Article 113(a)), 2026-01-01',
      );
    });

    it("02016R0679-20160504: a consolidated text carries its own ELI and its base act's other three", async () => {
      const result = await getDocument('02016R0679-20160504');
      const structured = structuredOf(result);
      expect(structured.base_act_celex).toBe('32016R0679');
      expect(structured.eli).toBe('http://data.europa.eu/eli/reg/2016/679/2016-05-04');
      expect(structured.oj_reference).toBe('OJ L 119, 4.5.2016, p. 1–88');
      // Not its own entry into force (the consolidation date, 2016-05-04).
      expect(structured.dates_of_effect).toEqual([
        { date: '2016-05-24', type: 'entry_into_force' },
        { date: '2018-05-25', type: 'application' },
      ]);
    });

    it.each(['62012CJ0131', '52012PC0011'])(
      '%s carries none of the four, on either surface',
      async (celex) => {
        const result = await getDocument(celex);
        const structured = structuredOf(result);
        for (const field of ['eli', 'oj_reference', 'dates_of_effect', 'transposition_deadlines']) {
          expect(structured).not.toHaveProperty(field);
        }
        for (const line of CITATION_LINES) expect(textOf(result)).not.toContain(line);
      },
    );

    /**
     * The four fields and entry_into_force of five acts as read live on 2026-11-03,
     * the same whichever query reads them (#173). The AI Act's dates also carry the
     * provisions and partial scope its fixture's comments name (#181); the other
     * fixtures record no comment. entry_into_force shows only on an act not yet in
     * force, so the second table flips in_force to false and sets the clock before
     * every date: what it then reports is the earliest entry-into-force date the act
     * records, however many entries #181 splits a date into.
     */
    const CITATION_FIELDS = [
      'eli',
      'oj_reference',
      'dates_of_effect',
      'transposition_deadlines',
    ] as const;
    const PINNED: {
      celex: string;
      fields: Partial<Record<(typeof CITATION_FIELDS)[number], unknown>>;
      lines: string[];
      earliest: string | undefined;
    }[] = [
      {
        celex: '32016R0679',
        fields: {
          eli: 'http://data.europa.eu/eli/reg/2016/679/oj',
          oj_reference: 'OJ L 119, 4.5.2016, p. 1–88',
          dates_of_effect: [
            { date: '2016-05-24', type: 'entry_into_force' },
            { date: '2018-05-25', type: 'application' },
          ],
        },
        lines: [
          '**ELI:** http://data.europa.eu/eli/reg/2016/679/oj',
          '**OJ reference:** OJ L 119, 4.5.2016, p. 1–88',
          '**Dates of effect:** 2016-05-24 (entry_into_force), 2018-05-25 (application)',
        ],
        earliest: '2016-05-24',
      },
      {
        celex: '32024R1689',
        fields: {
          eli: 'http://data.europa.eu/eli/reg/2024/1689/oj',
          oj_reference: 'OJ L, 2024/1689, 12.7.2024',
          dates_of_effect: [
            { date: '2024-08-01', type: 'entry_into_force', provision: 'Article 113' },
            { date: '2025-02-02', type: 'partial_application', provision: 'Article 113(a)' },
            { date: '2025-08-02', type: 'partial_application', provision: 'Article 113(b)' },
            { date: '2026-08-02', type: 'application', provision: 'Article 113' },
            { date: '2027-08-02', type: 'partial_application', provision: 'Article 113(c)' },
          ],
        },
        lines: [
          '**ELI:** http://data.europa.eu/eli/reg/2024/1689/oj',
          '**OJ reference:** OJ L, 2024/1689, 12.7.2024',
          '**Dates of effect:** 2024-08-01 (entry_into_force, Article 113), 2025-02-02 (partial_application, Article 113(a)), 2025-08-02 (partial_application, Article 113(b)), 2026-08-02 (application, Article 113), 2027-08-02 (partial_application, Article 113(c))',
        ],
        earliest: '2024-08-01',
      },
      {
        celex: '32022L2555',
        fields: {
          eli: 'http://data.europa.eu/eli/dir/2022/2555/oj',
          oj_reference: 'OJ L 333, 27.12.2022, p. 80–152',
          dates_of_effect: [{ date: '2023-01-16', type: 'entry_into_force' }],
          transposition_deadlines: ['2024-10-17', '2024-10-18'],
        },
        lines: [
          '**ELI:** http://data.europa.eu/eli/dir/2022/2555/oj',
          '**OJ reference:** OJ L 333, 27.12.2022, p. 80–152',
          '**Dates of effect:** 2023-01-16 (entry_into_force)',
          '**Transposition deadlines:** 2024-10-17, 2024-10-18',
        ],
        earliest: '2023-01-16',
      },
      {
        celex: '31962R0017',
        fields: {
          eli: 'http://data.europa.eu/eli/reg/1962/17/oj',
          oj_reference: 'OJ 13, 21.2.1962, p. 204–211',
          dates_of_effect: [{ date: '1962-03-13', type: 'entry_into_force' }],
        },
        lines: [
          '**ELI:** http://data.europa.eu/eli/reg/1962/17/oj',
          '**OJ reference:** OJ 13, 21.2.1962, p. 204–211',
          '**Dates of effect:** 1962-03-13 (entry_into_force)',
        ],
        earliest: '1962-03-13',
      },
      {
        celex: '12001C',
        fields: { oj_reference: 'OJ C 80, 10.3.2001' },
        lines: ['**OJ reference:** OJ C 80, 10.3.2001'],
        earliest: undefined,
      },
    ];

    it.each(PINNED)('$celex returns its pinned citation facts on both surfaces', async (row) => {
      const result = await getDocument(row.celex);
      const structured = structuredOf(result);
      for (const field of CITATION_FIELDS) expect(structured[field]).toEqual(row.fields[field]);
      expect(structured.in_force).toBe(true);
      expect(structured).not.toHaveProperty('entry_into_force');
      const citationLines = textOf(result)
        .split('\n')
        .filter((line) => CITATION_LINES.some((label) => line.startsWith(label)));
      expect(citationLines).toEqual(row.lines);
      expect(textOf(result)).not.toContain('**Entry into force:**');
    });

    it.each(PINNED)(
      '$celex not yet in force reports its earliest entry-into-force date as entry_into_force',
      async (row) => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('1950-01-01T12:00:00Z'));
        try {
          mockSparqlQuery.mockImplementation(async (q: string) =>
            (await fakeConsolidationCellar(q)).map((r) =>
              r.inForce ? { ...r, inForce: { type: 'literal', value: '0' } } : r,
            ),
          );
          const result = await runToolContract(eurlex_get_document, {
            celex_number: row.celex,
            content_mode: 'metadata_only',
          });
          const structured = structuredOf(result);
          expect(structured.in_force).toBe(false);
          expect(structured.entry_into_force).toBe(row.earliest);
          if (row.earliest) {
            expect(textOf(result)).toContain(`**Entry into force:** ${row.earliest}`);
          } else {
            expect(textOf(result)).not.toContain('**Entry into force:**');
          }
        } finally {
          vi.useRealTimers();
        }
      },
    );
  });

  // --- #180: the legislative procedures an act belongs to ---

  describe('legislative procedures (#180)', () => {
    it.each([false, true])(
      '#337 includes the newest event and gates the full timeline (%s)',
      async (full) => {
        const procedure = { type: 'uri', value: `${CELLAR}dossier` };
        const event = { type: 'uri', value: `${CELLAR}dossier.01` };
        mockSparqlQuery.mockImplementation(async (q: string) => {
          if (q.includes('cdm:event_legal_part_of_dossier')) {
            expect(q.includes('cdm:event_legal_contains_work')).toBe(full);
            return [
              {
                procedure,
                event,
                eventDate: { type: 'literal', value: '2024-07-12' },
                eventLabel: { type: 'literal', value: 'Publication in the Official Journal' },
                ...(full
                  ? {
                      eventWork: { type: 'uri', value: `${CELLAR}work` },
                      eventCelex: { type: 'literal', value: '32024R1689' },
                    }
                  : {}),
              },
            ];
          }
          const rows = await fakeConsolidationCellar(q);
          return q.includes('cdm:procedure_code_interinstitutional_reference_procedure')
            ? rows.map((r) => ({ ...r, procedure }))
            : rows;
        });
        const result = await runToolContract(eurlex_get_document, {
          celex_number: '32024R1689',
          content_mode: 'metadata_only',
          ...(full ? { include_procedure_events: true } : {}),
        });
        const latest = { date: '2024-07-12', event: 'Publication in the Official Journal' };
        expect(structuredOf(result).procedures).toEqual([
          {
            ...AI_ACT_PROCEDURE,
            latest_events: [latest],
            ...(full ? { events: [{ ...latest, documents: ['32024R1689'] }] } : {}),
          },
        ]);
        expect(textOf(result)).toContain(
          '**Latest event:** 2024-07-12 — Publication in the Official Journal',
        );
        expect(
          textOf(result).includes(
            '**Event:** 2024-07-12 — Publication in the Official Journal — documents: 32024R1689',
          ),
        ).toBe(full);
        expect(sent().filter((q) => q.includes('cdm:event_legal_part_of_dossier'))).toHaveLength(1);
      },
    );
    const getDocument = (celex: string) => {
      mockSparqlQuery.mockImplementation(fakeConsolidationCellar);
      return runToolContract(eurlex_get_document, {
        celex_number: celex,
        content_mode: 'metadata_only',
      });
    };
    const structuredOf = (result: Awaited<ReturnType<typeof getDocument>>) =>
      eurlex_get_document.output.parse(result.structuredContent);
    const textOf = (result: Awaited<ReturnType<typeof getDocument>>) =>
      result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    const procedureLines = (text: string) =>
      text.split('\n').filter((line) => line.startsWith('**Procedure:**'));
    const sent = () => mockSparqlQuery.mock.calls.map((c) => c[0] as string);

    const AI_ACT_PROCEDURE = {
      reference: '2021/0106(COD)',
      status: 'adopted',
      adopted_acts: ['32024R1689'],
    };
    const AI_ACT_LINE = '**Procedure:** 2021/0106(COD) — status: adopted; adopted acts: 32024R1689';

    it.each([
      {
        celex: '52017PC0010',
        why: 'a withdrawn proposal, with its withdrawal date',
        procedures: [
          { reference: '2017/0003(COD)', status: 'withdrawn', withdrawal_date: '2025-10-06' },
        ],
        lines: ['**Procedure:** 2017/0003(COD) — status: withdrawn; withdrawal date: 2025-10-06'],
      },
      {
        celex: '52021PC0206',
        why: 'a proposal, through the part-of link',
        procedures: [AI_ACT_PROCEDURE],
        lines: [AI_ACT_LINE],
      },
      {
        celex: '52000PC0609',
        why: 'a proposal reached through the initiated-by link alone',
        procedures: [{ reference: '2000/0247(ACC)' }],
        lines: ['**Procedure:** 2000/0247(ACC)'],
      },
      {
        celex: '32024R1689',
        why: 'the act it adopted, through both links, listed once',
        procedures: [AI_ACT_PROCEDURE],
        lines: [AI_ACT_LINE],
      },
      {
        celex: '32020L1828',
        why: 'a directive reached through the produces link alone',
        procedures: [
          { reference: '2018/0089(COD)', status: 'adopted', adopted_acts: ['32020L1828'] },
        ],
        lines: ['**Procedure:** 2018/0089(COD) — status: adopted; adopted acts: 32020L1828'],
      },
      {
        celex: '52023PC0331',
        why: 'a proposal in two procedures, one adopted and one pending',
        procedures: [
          { reference: '2018/0135(CNS)', status: 'adopted', adopted_acts: ['32020D2053'] },
          { reference: '2021/0430(CNS)', status: 'pending' },
        ],
        lines: [
          '**Procedure:** 2018/0135(CNS) — status: adopted; adopted acts: 32020D2053',
          '**Procedure:** 2021/0430(CNS) — status: pending',
        ],
      },
      {
        celex: '32023D2641',
        why: 'a decision three NLE procedures produced, sorted by reference',
        procedures: ['0806', '0807', '0808'].map((n) => ({
          reference: `2023/${n}(NLE)`,
          status: 'adopted',
          adopted_acts: ['32023D2641'],
        })),
        lines: ['0806', '0807', '0808'].map(
          (n) => `**Procedure:** 2023/${n}(NLE) — status: adopted; adopted acts: 32023D2641`,
        ),
      },
      {
        celex: '02016R0679-20160504',
        why: "a consolidated text, its base act's",
        procedures: [
          { reference: '2012/0011(COD)', status: 'adopted', adopted_acts: ['32016R0679'] },
        ],
        lines: ['**Procedure:** 2012/0011(COD) — status: adopted; adopted acts: 32016R0679'],
      },
    ])('$celex: $why, on both surfaces', async ({ celex, procedures, lines }) => {
      const result = await getDocument(celex);
      expect(result.isError).toBeFalsy();
      expect(structuredOf(result).procedures).toEqual(procedures);
      expect(procedureLines(textOf(result))).toEqual(lines);
    });

    it('31962R0017, from before the procedure records, carries no procedures and no line', async () => {
      const result = await getDocument('31962R0017');
      expect(result.isError).toBeFalsy();
      expect(structuredOf(result)).not.toHaveProperty('procedures');
      expect(procedureLines(textOf(result))).toEqual([]);
      expect(sent().filter(isProcedureLookup)).toHaveLength(1);
    });

    it("a consolidated text reads the procedures of its base act's work, through both links", async () => {
      await getDocument('02016R0679-20160504');
      const lookup = sent().find(isProcedureLookup) as string;
      expect(lookup).toContain(`<${WORK.gdpr}> cdm:work_part_of_dossier ?procedure .`);
      expect(lookup).toContain(`?procedure cdm:dossier_produces_resource_legal <${WORK.gdpr}> .`);
      expect(lookup).not.toContain('fixture-02016R0679');
    });

    it('legislation sends the procedure query and no case-law query; case law the reverse', async () => {
      await getDocument('32024R1689');
      expect(queryRoles(sent())).toEqual(METADATA_ROLES);

      mockSparqlQuery.mockClear();
      const caseLaw = await getDocument('62012CJ0131');
      expect(queryRoles(sent())).toEqual(
        roles(
          'resolution',
          'consolidation',
          'core',
          'citation',
          'agents',
          'legal_basis',
          'eurovoc',
          'case_law_facts',
        ),
      );
      expect(structuredOf(caseLaw)).not.toHaveProperty('procedures');
    });

    it('renders a procedure with no status as its reference and the facts it carries', () => {
      const result = eurlex_get_document.output.parse({
        celex_number: '31995R2870',
        content_mode: 'metadata_only',
        content_available: false,
        content_status: 'not_requested',
        has_more: false,
        language: 'EN',
        content_format: 'html',
        procedures: [
          {
            reference: '1995/0146(CNS)',
            withdrawal_date: '1998-12-17',
            adopted_acts: ['31995R2870', '31996R0001'],
          },
          { reference: '2008/0073/' },
          { reference: '2002/0047(COD)', status: 'not_adopted' },
        ],
      });
      const text = (eurlex_get_document.format!(result)[0] as { text: string }).text;
      expect(procedureLines(text)).toEqual([
        '**Procedure:** 1995/0146(CNS) — withdrawal date: 1998-12-17; adopted acts: 31995R2870, 31996R0001',
        '**Procedure:** 2008/0073/',
        '**Procedure:** 2002/0047(COD) — status: not_adopted',
      ]);
      for (const line of procedureLines(text)) {
        expect(readCommonMark(line)).toBe(
          line.replace(/^\*\*Procedure:\*\*/, '⟨strong⟩Procedure:⟨/strong⟩'),
        );
      }
    });

    it('describes procedures apart from the court procedure types', () => {
      const { shape } = eurlex_get_document.output;
      expect(shape.procedures.description).toContain('Distinct from procedure_types');
      expect(shape.procedure_types.description).toContain(
        'Not a legislative procedure: those are in procedures',
      );
    });
  });

  // --- add-tool 2.35: upstream text in content[] reads back as written ---

  describe('Markdown safety of content[]', () => {
    /** Real-shaped hostile values: emphasis, code, links, HTML, table pipes, block markers, backslashes. */
    const HOSTILE = [
      'Regulation *(EU)* 2016/679 _draft_',
      'Directive `95/46/EC` [x](https://evil.example) <b>bold</b>',
      '# Heading-like',
      '- list-like | piped',
      '1. numbered \\ backslash',
    ];
    const lineOf = (text: string, label: string) =>
      text.split('\n').find((l) => l.startsWith(label)) as string;
    const baseResult = {
      celex_number: '32016R0679',
      content_mode: 'metadata_only',
      content_available: false,
      content_status: 'not_requested',
      has_more: false,
      language: 'EN',
      content_format: 'html',
    } as const;

    it.each(HOSTILE)('metadata labels and upstream values read back as written: %s', (value) => {
      const result = eurlex_get_document.output.parse({
        ...baseResult,
        title: value,
        resource_type: value,
        author_institution: value,
        author_institutions: [value, 'Council of the European Union'],
        advocates_general: [value],
        declared_void_by_set_aside: [{ ruling: value, set_aside_by: [value] }],
        formation: value,
        referring_court: value,
        subject_matter: value,
        case_reference: value,
        national_measure: { journal: value, number: value, pages: value },
        eurovoc_subjects: [{ concept_uri: 'http://eurovoc.europa.eu/1234', label: value }],
        oj_reference: value,
        countries: [value],
        procedure_types: [value, 'Appeal - unfounded'],
        subjects: [value],
        procedure_languages: [value],
        procedures: [{ reference: value, status: 'adopted', adopted_acts: [value] }],
      });
      const text = (eurlex_get_document.format!(result)[0] as { text: string }).text;

      expect(readCommonMark(lineOf(text, '## '))).toBe(
        `⟨heading_open⟩\n\n32016R0679 — ${value}\n\n⟨heading_close⟩`,
      );
      for (const label of [
        'Type',
        'Author',
        'Formation',
        'Referring court',
        'Subject matter',
        'Case reference',
        'National official journal',
        'Journal number',
        'Journal pages',
        'OJ reference',
        'Countries',
        'Subjects',
        'Procedure languages',
      ]) {
        expect(readCommonMark(lineOf(text, `**${label}:** `))).toBe(
          `⟨strong⟩${label}:⟨/strong⟩ ${value}`,
        );
      }
      expect(readCommonMark(lineOf(text, '**Procedure types:** '))).toBe(
        `⟨strong⟩Procedure types:⟨/strong⟩ ${value}; Appeal - unfounded`,
      );
      expect(readCommonMark(lineOf(text, '**Procedure:** '))).toBe(
        `⟨strong⟩Procedure:⟨/strong⟩ ${value} — status: adopted; adopted acts: ${value}`,
      );
      expect(readCommonMark(lineOf(text, '**Authors:** '))).toBe(
        `⟨strong⟩Authors:⟨/strong⟩ ${value}, Council of the European Union`,
      );
      expect(readCommonMark(lineOf(text, '**Advocates General:** '))).toBe(
        `⟨strong⟩Advocates General:⟨/strong⟩ ${value}`,
      );
      expect(readCommonMark(lineOf(text, '**Annulling rulings set aside on appeal:** '))).toBe(
        `⟨strong⟩Annulling rulings set aside on appeal:⟨/strong⟩ ${value} (set aside by ${value})`,
      );
      expect(readCommonMark(lineOf(text, '**EuroVoc Subjects:** '))).toBe(
        `⟨strong⟩EuroVoc Subjects:⟨/strong⟩ ${value} (http://eurovoc.europa.eu/1234)`,
      );
    });

    it('a title with a line break leaves the heading and reads back on its own line', () => {
      const title = 'First line *a*\nSecond line';
      const result = eurlex_get_document.output.parse({ ...baseResult, title });
      const text = (eurlex_get_document.format!(result)[0] as { text: string }).text;
      expect(text.split('\n')[0]).toBe('## 32016R0679');
      expect(readCommonMark(text)).toContain(
        `⟨heading_open⟩\n\n32016R0679\n\n⟨heading_close⟩\n\n⟨strong⟩Title:⟨/strong⟩ ${title}\n⟨strong⟩Language:`,
      );
    });

    // The ELI, OJ reference, and date lines render raw in the citation-facts tests.
    it('identifiers callers copy render unchanged', () => {
      const result = eurlex_get_document.output.parse({
        ...baseResult,
        celex_number: '72000L0060DEU_128773',
        work_uri:
          'http://publications.europa.eu/resource/cellar/3e485e15-11bd-11e6-ba9a-01aa75ed71a1',
        repealed_by: ['32016R0679R(02)'],
      });
      const text = (eurlex_get_document.format!(result)[0] as { text: string }).text;
      expect(text).toContain('## 72000L0060DEU_128773');
      expect(text).toContain(
        '**Work URI:** http://publications.europa.eu/resource/cellar/3e485e15-11bd-11e6-ba9a-01aa75ed71a1',
      );
      expect(text).toContain('**Repealed by:** 32016R0679R(02)');
    });

    it.each(HOSTILE)('outline and selection labels read back as written: %s', (value) => {
      const result = eurlex_get_document.output.parse({
        ...baseResult,
        content_mode: 'paged',
        content_available: true,
        content_status: 'available',
        content_chars_total: 100,
        content_chars_returned: 0,
        outline: [{ kind: 'article', number: '5', label: value, title: value, offset: 0 }],
        selection: { requested: [value], matched: [value], missed: [value] },
        selected_sections: [{ label: value, offset: 0, chars: 10 }],
        structure_detected: true,
      });
      const text = (eurlex_get_document.format!(result)[0] as { text: string }).text;
      const outlineLine = lineOf(text, '- `offset 0`');
      expect(readCommonMark(outlineLine)).toBe(
        `⟨bullet_list_open⟩\n\n⟨list_item_open⟩\n\n⟨code_inline:offset 0⟩ — [article 5] ${value}: ${value}\n\n⟨list_item_close⟩\n\n⟨bullet_list_close⟩`,
      );
      expect(readCommonMark(lineOf(text, '**Selection** — requested: '))).toBe(
        `⟨strong⟩Selection⟨/strong⟩ — requested: ${value}.`,
      );
      expect(readCommonMark(lineOf(text, 'Returned: '))).toBe(`Returned: ${value}.`);
      expect(readCommonMark(lineOf(text, 'Not found: '))).toBe(
        `Not found: ${value} — no such section in this act. Use offset/limit or content_mode "full" to read the act.`,
      );
      expect(readCommonMark(lineOf(text, 'Section addresses '))).toBe(
        `Section addresses (content_mode "paged", offset/limit): ${value} — offset 0, 10 chars.`,
      );
    });

    it('a notice built from an upstream journal name reads back as written; structuredContent keeps it raw', async () => {
      const journal = 'Staatsblad *[x](https://evil.example)* <b>|</b> \\';
      mockSparqlQuery.mockImplementation(async (query: string) =>
        query.includes('measure_national_implementing_name_official_journal')
          ? [
              {
                field: { type: 'literal', value: 'journal' },
                value: { type: 'literal', value: journal },
              },
            ]
          : [makeMetaBinding({ celex: '72000L0060DEU_128773' })],
      );
      mockFetchContent.mockResolvedValue({
        content: '',
        contentAvailable: false,
        language: 'EN',
        format: 'html',
        unavailabilityReason: 'no_representation',
      });
      const response = await runToolContract(eurlex_get_document, {
        celex_number: '72000L0060DEU_128773',
      });
      const notice = (response.structuredContent as { notice: string }).notice;
      expect(notice).toBe(
        `Retrieve this national measure from ${journal} using the publication citation returned here. Notification does not establish complete transposition.`,
      );
      const trailer = response.content
        .map((b) => (b as { text?: string }).text ?? '')
        .find(
          (t) => t.includes('Retrieve this national measure from') && t.trimStart().startsWith('>'),
        ) as string;
      expect(readCommonMark(trailer.trim())).toBe(
        `⟨blockquote_open⟩\n\n${notice}\n\n⟨blockquote_close⟩`,
      );
      // format() renders the journal as a citation field; the retrieval guidance is
      // the notice's alone (#230).
      const body = (response.content[0] as { text: string }).text;
      expect(readCommonMark(lineOf(body, '**National official journal:** '))).toBe(
        `⟨strong⟩National official journal:⟨/strong⟩ ${journal}`,
      );
      expect(body).not.toContain('Retrieve this national measure from');
    });

    it('a multi-line notice stays inside one blockquote', () => {
      const render = eurlex_get_document.enrichmentTrailer?.notice?.render as (
        v: unknown,
      ) => string;
      const notice = 'Line one *a*\n- Line two';
      expect(readCommonMark(render(notice))).toBe(
        `⟨blockquote_open⟩\n\n${notice}\n\n⟨blockquote_close⟩`,
      );
    });
  });

  // --- #104: a work_uri carrying several CELEX ---

  describe('a work_uri carrying several CELEX (#104)', () => {
    const NIM_WORK = `${CELLAR}002d2e00-f978-11e4-a4c8-01aa75ed71a1`;
    const GDPR_WORK = `${CELLAR}3e485e15-11bd-11e6-ba9a-01aa75ed71a1`;
    const TWO_CELEX_WORK = `${CELLAR}fixture-two-celex`;
    const EMPTY_WORK = `${CELLAR}fixture-celexless`;
    /** The 30 CELEX the national measure carried on 2026-09-25, lowest first. */
    const NIM_CELEX = [
      '71989L0391',
      '71997L0081',
      '71999L0070',
      '72000L0078',
      '72003L0088',
      '72004L0113',
      '72006L0011',
      '72006L0054',
      '72009L0071',
      '72010L0018',
      '72011L0070',
      '72013L0053',
      '72013L0054',
      '72013L0059',
      '72014L0028',
      '72014L0047',
      '72014L0087',
      '72014L0090',
      '72015L0849',
      '72016L0680',
      '72016L0797',
      '72018L0843',
      '72019L0001',
      '72019L0633',
      '72019L0997',
      '72019L1152',
      '72019L1158',
      '72019L1937',
      '72022L2041',
      '72024L1346',
    ].map((core) => `${core}CZE_225030`);
    const LOWEST = '71989L0391CZE_225030';

    const literal = (value: string) => ({ type: 'literal', value });

    /**
     * Answer the work_uri dereference the way CELLAR evaluates it: an aggregate reads
     * every CELEX of the work, while a plain SELECT gets them in endpoint order,
     * which differs from call to call.
     */
    let endpointShift = 0;
    const derefRows = (query: string, celexes: string[]) => {
      if (query.includes('MIN(STR(')) {
        const [lowest] = celexes.toSorted();
        return [
          {
            ...(lowest ? { celex: literal(lowest) } : {}),
            celexCount: literal(String(celexes.length)),
          },
        ];
      }
      const shift = celexes.length > 0 ? endpointShift++ % celexes.length : 0;
      const rows = [...celexes.slice(shift), ...celexes.slice(0, shift)].map((c) => ({
        celex: literal(c),
      }));
      return /LIMIT 1\b/.test(query) ? rows.slice(0, 1) : rows;
    };

    const WORKS: Record<string, string[]> = {
      [NIM_WORK]: NIM_CELEX,
      [TWO_CELEX_WORK]: ['72019L1158DEU_1', '72019L1152DEU_1'],
      [GDPR_WORK]: ['32016R0679'],
      [EMPTY_WORK]: [],
    };
    const cellar = async (query: string) => {
      if (isResolutionQuery(query)) return resolutionRows(query);
      for (const [work, celexes] of Object.entries(WORKS)) {
        if (query.includes(`<${work}> cdm:resource_legal_id_celex ?celexValue`)) {
          return derefRows(query, celexes);
        }
        // The probe for a CDM work (#228): each of these is typed cdm:work.
        if (query.includes(`<${work}> a ?type`)) {
          return [
            { type: { type: 'uri', value: 'http://publications.europa.eu/ontology/cdm#work' } },
          ];
        }
      }
      if (query.includes('cdm:work_has_resource-type')) {
        return [makeMetaBinding({ celex: 'n/a', title: 'National measure' })];
      }
      return [];
    };

    beforeEach(() => {
      endpointShift = 7;
      mockSparqlQuery.mockImplementation(cellar);
    });

    const getByWork = (workUri: string, args: Record<string, unknown> = {}) =>
      runToolContract(eurlex_get_document, {
        work_uri: workUri,
        content_mode: 'metadata_only',
        ...args,
      });
    const textOf = (result: Awaited<ReturnType<typeof getByWork>>) =>
      result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    const noticeOf = (result: Awaited<ReturnType<typeof getByWork>>) =>
      (result.structuredContent as { notice?: string }).notice;

    it('a single-CELEX work_uri serves its CELEX with no notice', async () => {
      const result = await getByWork(GDPR_WORK);

      expect(result.isError).toBeFalsy();
      const structured = eurlex_get_document.output.parse(result.structuredContent);
      expect(structured.celex_number).toBe('32016R0679');
      expect(noticeOf(result)).toBeUndefined();
      expect(textOf(result)).not.toContain('CELEX numbers');
    });

    it('a work_uri with no CELEX still fails not_found', async () => {
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      const input = eurlex_get_document.input.parse({ work_uri: EMPTY_WORK });
      await expect(eurlex_get_document.handler(input, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'not_found' },
        message: expect.stringContaining('carries no CELEX number'),
      });
    });

    it('propagates a caller cancellation raised by the dereference', async () => {
      mockSparqlQuery.mockImplementation((q: string) =>
        q.includes(`<${NIM_WORK}> cdm:resource_legal_id_celex`)
          ? Promise.reject(new DOMException('The operation was aborted.', 'AbortError'))
          : cellar(q),
      );
      const ctx = createMockContext({ errors: eurlex_get_document.errors });
      const input = eurlex_get_document.input.parse({ work_uri: NIM_WORK });
      await expect(eurlex_get_document.handler(input, ctx)).rejects.toThrow(/aborted/);
    });

    it('serves the lowest CELEX on every call, whatever the endpoint row order', async () => {
      const served: string[] = [];
      for (let call = 0; call < 3; call++) {
        const result = await getByWork(NIM_WORK);
        const confirmed = eurlex_get_document.output.parse(result.structuredContent).celex_number;
        if (!confirmed) throw new Error('Expected a CELEX for a national measure');
        served.push(confirmed);
      }
      expect(served).toEqual([LOWEST, LOWEST, LOWEST]);
      mockFetchContent.mockResolvedValue({
        content: 'body',
        contentAvailable: true,
        format: 'html',
        language: 'EN',
      });
      await getByWork(NIM_WORK, { content_mode: 'paged' });
      expect(mockFetchContent).toHaveBeenCalledWith(LOWEST, 'EN', 'html', expect.anything());
    });

    it('names the count and the served CELEX in a notice, on both channels', async () => {
      const result = await getByWork(NIM_WORK);

      const notice = noticeOf(result);
      expect(notice).toContain('30 CELEX numbers');
      expect(notice).toContain(LOWEST);
      expect(notice).toContain('celex_number');
      expect(textOf(result)).toContain(notice as string);
      expect(textOf(result)).toContain(`## ${LOWEST}`);
    });

    it('notices a work carrying exactly two CELEX', async () => {
      const result = await getByWork(TWO_CELEX_WORK);
      expect(eurlex_get_document.output.parse(result.structuredContent).celex_number).toBe(
        '72019L1152DEU_1',
      );
      expect(noticeOf(result)).toContain('2 CELEX numbers');
    });

    it('keeps the paging guidance when the body window is also cut', async () => {
      mockFetchContent.mockResolvedValue({
        content: 'x'.repeat(50),
        contentAvailable: true,
        format: 'html',
        language: 'EN',
      });
      const result = await getByWork(NIM_WORK, { content_mode: 'paged', limit: 10 });

      const structured = result.structuredContent as { notice?: string; truncated?: boolean };
      expect(structured.truncated).toBe(true);
      expect(structured.notice).toContain('offset=10');
      expect(structured.notice).toContain('30 CELEX numbers');
      expect(textOf(result)).toContain(structured.notice as string);
    });

    it('a celex_number request carries no notice and never dereferences a work', async () => {
      const result = await runToolContract(eurlex_get_document, {
        celex_number: '72019L1152CZE_225030',
        content_mode: 'metadata_only',
      });
      expect(noticeOf(result)).toBeUndefined();
      expect(mockSparqlQuery.mock.calls.some((c) => (c[0] as string).includes(NIM_WORK))).toBe(
        false,
      );
    });
  });

  // --- #143: case and separator variants of the enum inputs ---

  describe('enum input variants (#143)', () => {
    const parse = (args: Record<string, unknown>) =>
      eurlex_get_document.input.parse({ celex_number: '32016R0679', ...args });

    it.each([
      ['metadata', 'metadata_only'],
      [' METADATA ', 'metadata_only'],
      ['Metadata_Only', 'metadata_only'],
      ['metadata-only', 'metadata_only'],
      ['PAGED', 'paged'],
      ['Full', 'full'],
    ])('serves content_mode %j as %s', (value, mode) => {
      expect(parse({ content_mode: value }).content_mode).toBe(mode);
    });

    it('reports the canonical content_mode it served, on both channels', async () => {
      mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32016R0679' })]);
      const result = await runToolContract(eurlex_get_document, {
        celex_number: '32016R0679',
        content_mode: 'metadata',
      });

      expect(result.isError).toBeFalsy();
      const structured = eurlex_get_document.output.parse(result.structuredContent);
      expect(structured.content_mode).toBe('metadata_only');
      expect(structured.content_status).toBe('not_requested');
      expect(mockFetchContent).not.toHaveBeenCalled();
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      expect(text).toContain('Body omitted (content_mode "metadata_only")');
    });

    it('still defaults an omitted content_mode to paged', () => {
      expect(parse({}).content_mode).toBe('paged');
    });

    it.each([
      ['meta', 'meta'],
      ['none', 'none'],
      ['an empty string', ''],
      ['a number', 7],
    ])('still rejects content_mode %s with the enum message', (_label, value) => {
      const result = eurlex_get_document.input.safeParse({
        celex_number: '32016R0679',
        content_mode: value,
      });
      expect(result.success).toBe(false);
      expect(result.error?.issues[0]).toMatchObject({
        path: ['content_mode'],
        message: 'Invalid option: expected one of "metadata_only"|"paged"|"full"',
      });
    });

    it.each([
      ['format', 'HTML', 'html'],
      ['format', 'Markdown', 'markdown'],
      ['format', ' XML ', 'xml'],
      ['resolve', 'Current_Consolidated', 'current_consolidated'],
      ['resolve', 'current-consolidated', 'current_consolidated'],
      ['resolve', 'AS_REQUESTED', 'as_requested'],
    ])('serves %s %j as %s', (field, value, member) => {
      expect(parse({ [field]: value })[field as 'format' | 'resolve']).toBe(member);
    });

    it('keeps the format and resolve defaults', () => {
      const input = parse({});
      expect(input.format).toBe('html');
      expect(input.resolve).toBe('as_requested');
    });

    it('advertises the existing content_mode options and search behavior in tools/list', () => {
      const schema = z.toJSONSchema(eurlex_get_document.input, { io: 'input' }) as {
        properties: Record<string, unknown>;
      };
      expect(schema.properties.content_mode).toEqual({
        type: 'string',
        enum: ['metadata_only', 'paged', 'full'],
        default: 'paged',
        description:
          'How much of the body to return. "paged" (default) returns an offset/limit window. "full" requests from the start and returns at most 100000 characters with continuation metadata when more exists. Both support find across the whole body. "metadata_only" skips the content fetch.',
      });
    });
  });

  // --- #195: three-letter language codes; select as a string, a list, or a variant key ---

  describe('three-letter language codes and select shapes (#195)', () => {
    const contentText = (result: { content: unknown[] }) =>
      result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

    /** Each EUR-Lex language's ISO 639-2/T code, as CELLAR's language authority table records it. */
    const ISO_639_2T: [string, string][] = [
      ['bul', 'BG'],
      ['ces', 'CS'],
      ['dan', 'DA'],
      ['deu', 'DE'],
      ['ell', 'EL'],
      ['eng', 'EN'],
      ['est', 'ET'],
      ['fin', 'FI'],
      ['fra', 'FR'],
      ['gle', 'GA'],
      ['hrv', 'HR'],
      ['hun', 'HU'],
      ['ita', 'IT'],
      ['lav', 'LV'],
      ['lit', 'LT'],
      ['mlt', 'MT'],
      ['nld', 'NL'],
      ['pol', 'PL'],
      ['por', 'PT'],
      ['ron', 'RO'],
      ['slk', 'SK'],
      ['slv', 'SL'],
      ['spa', 'ES'],
      ['swe', 'SV'],
    ];
    /** The ISO 639-2/B codes that differ from those, Slovak's `slo` aside. */
    const ISO_639_2B: [string, string][] = [
      ['fre', 'FR'],
      ['ger', 'DE'],
      ['gre', 'EL'],
      ['dut', 'NL'],
      ['cze', 'CS'],
      ['rum', 'RO'],
    ];
    const LANGUAGE_MESSAGE =
      'language must be one of the 24 supported EUR-Lex codes: EN, FR, DE, ES, IT, PL, PT, NL, CS, DA, EL, ET, FI, HU, LT, LV, MT, RO, SK, SL, SV, BG, HR, GA';

    it('tables a terminological code for every EUR-Lex language', () => {
      expect(ISO_639_2T.map(([, language]) => language).sort()).toEqual(
        [...EURLEX_LANGUAGES].sort(),
      );
    });

    it.each([...ISO_639_2T, ...ISO_639_2B])(
      'reads language %s as %s in lower, upper, and mixed case',
      (code, language) => {
        const mixed = `${code.charAt(0).toUpperCase()}${code.slice(1)}`;
        for (const value of [code, code.toUpperCase(), mixed]) {
          expect(
            eurlex_get_document.input.parse({ celex_number: '32008L0120', language: value })
              .language,
          ).toBe(language);
        }
      },
    );

    it('serves language "fra" as FR on both channels', async () => {
      mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32008L0120' })]);
      const result = await runToolContract(eurlex_get_document, {
        celex_number: '32008L0120',
        language: 'fra',
        content_mode: 'metadata_only',
      });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ language: 'FR' });
      expect(contentText(result)).toContain('**Language:** FR');
      const queries = mockSparqlQuery.mock.calls.map((c) => c[0] as string);
      expect(
        queries.some((q) =>
          q.includes('<http://publications.europa.eu/resource/authority/language/FRA>'),
        ),
      ).toBe(true);
    });

    it('treats blank language "" as unset and defaults to EN via read-only blank_as_absent', async () => {
      mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32008L0120' })]);

      const result = await runToolContract(eurlex_get_document, {
        celex_number: '32008L0120',
        language: '',
        content_mode: 'metadata_only',
      });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ language: 'EN' });
      expect(contentText(result)).toContain('**Language:** EN');
    });

    it.each(['xx', 'slo', 'SLO', '   ', 'en-GB'])(
      'still rejects language %j, naming the 24 codes',
      async (language) => {
        const result = await runToolContract(eurlex_get_document, {
          celex_number: '32008L0120',
          language,
          content_mode: 'metadata_only',
        });

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.InvalidParams,
            message: `Input validation error: Invalid arguments for tool eurlex_get_document: language: ${LANGUAGE_MESSAGE}`,
            data: { recovery: { hint: `language: ${LANGUAGE_MESSAGE}` } },
          },
        });
        expect(contentText(result)).toContain(`language: ${LANGUAGE_MESSAGE}`);
        expect(mockSparqlQuery).not.toHaveBeenCalled();
      },
    );

    /** An act with recitals 11–12, articles 1, 4, 5, and 7, and annexes I and II. */
    const ACT = [
      '<p class="oj-normal">(11)</p>',
      '<p class="oj-normal">Recital eleven.</p>',
      '<p class="oj-normal">(12)</p>',
      '<p class="oj-normal">Recital twelve.</p>',
      '<p class="oj-ti-art">Article 1</p>',
      '<p class="oj-normal">Body one.</p>',
      '<p class="oj-ti-art">Article 4</p>',
      '<p class="oj-normal">Body four.</p>',
      '<p class="oj-ti-art">Article 5</p>',
      '<p class="oj-normal">Body five.</p>',
      '<p class="oj-ti-art">Article 7</p>',
      '<p class="oj-normal">Body seven.</p>',
      '<p class="oj-doc-ti">ANNEX I</p>',
      '<p class="oj-normal">Annex one.</p>',
      '<p class="oj-doc-ti">ANNEX II</p>',
      '<p class="oj-normal">Annex two.</p>',
    ].join('\n');
    /** The same act as its German version heads it. */
    const ACT_DE = ACT.replaceAll('Article ', 'Artikel ').replaceAll('ANNEX ', 'ANHANG ');

    const fetchSelect = async (select: unknown, language: 'EN' | 'DE' = 'EN') => {
      mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32023R1114' })]);
      mockFetchContent.mockResolvedValue({
        content: language === 'EN' ? ACT : ACT_DE,
        contentAvailable: true,
        format: 'html',
        language,
      });
      return runToolContract(eurlex_get_document, {
        celex_number: '32023R1114',
        language,
        select,
      });
    };

    it.each<[string, string[], Record<string, string>]>([
      ['Article 4', ['Article 4'], { articles: '4' }],
      ['Annex II', ['ANNEX II'], { annexes: 'II' }],
      ['Recital 12', ['Recital 12'], { recitals: '12' }],
      ['Article 1, Article 5', ['Article 1', 'Article 5'], { articles: '1,5' }],
    ])('reads select %j as the field it names', async (text, matched, object) => {
      const asText = await fetchSelect(text);
      const asObject = await fetchSelect(object);

      expect(asText.isError).toBeFalsy();
      expect(asText.structuredContent).toMatchObject({
        selection: { requested: matched, matched, missed: [] },
      });
      expect(asText.structuredContent).toEqual(asObject.structuredContent);
      expect(asText.content).toEqual(asObject.content);
    });

    it.each(['EN', 'DE'] as const)(
      'reads select "Artikel 4" as Article 4 under language %s',
      async (language) => {
        const result = await fetchSelect('Artikel 4', language);

        expect(result.structuredContent).toMatchObject({
          language,
          selection: { requested: ['Article 4'], matched: ['Article 4'], missed: [] },
        });
        const content = (result.structuredContent as { content: string }).content;
        expect(content).toContain('Body four.');
        expect(content).not.toContain('Body five.');
        expect(contentText(result)).toContain('Body four.');
      },
    );

    it('characterizes a mixed list of repeated and multilingual sections (#305)', async () => {
      const result = await fetchSelect(['Artikel 4', 'Annex II', 'Article 4']);
      expect(result.structuredContent).toMatchObject({
        selection: { requested: ['Article 4', 'Article 4', 'ANNEX II'], missed: [] },
        selected_sections: [{ label: 'Article 4' }, { label: 'ANNEX II' }],
      });
      expect(contentText(result).match(/Body four\./g)).toHaveLength(1);
    });

    it.each<[string | string[]]>([
      ['Article 4(1)(f)'],
      ['Arts. 4–5 and 4(1)(f)'],
      [['Art. 4(1)(f)', 'Annex II']],
    ])('selects whole parents for %j and discloses pinpoints (#305)', async (select) => {
      const result = await fetchSelect(select);
      expect(result.structuredContent).toMatchObject({
        notice: expect.stringContaining('4(1)(f)'),
        selection: { missed: [] },
      });
      expect(contentText(result)).toContain('whole Article 4');
      expect(contentText(result).match(/Body four\./g)).toHaveLength(1);
    });

    it.each<[string | Record<string, string>, string, string]>([
      ['Article 4(1), points (a) and (f)', '4(1) points (a) and (f)', 'Article 4'],
      ['Annex II, points 4 and 5', 'II points 4 and 5', 'ANNEX II'],
      [{ annexes: 'II, Section 1, point 2' }, 'II Section 1 point 2', 'ANNEX II'],
    ])(
      'discloses the pinpoint of %j on both channels, with no miss (#305)',
      async (select, cited, label) => {
        const result = await fetchSelect(select);
        const disclosed = `For "${cited}", selected the whole ${label}.`;
        expect(result.structuredContent).toMatchObject({
          notice: expect.stringContaining(disclosed),
          selection: { matched: [label], missed: [] },
        });
        expect(contentText(result)).toContain(disclosed);
        expect(contentText(result)).not.toContain('no such section');
      },
    );

    it('answers a string that is no citation with a miss on both channels (#305)', async () => {
      const result = await fetchSelect('Article 4/5');
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        selection: { matched: [], missed: ['Article 4/5'] },
      });
      expect(contentText(result)).toContain('Article 4/5');
    });

    it('distinguishes a wrong selector field from a missing article on both channels (#319)', async () => {
      const result = await fetchSelect({ articles: '4(1) and Annex I' });
      expect(result.structuredContent).toMatchObject({
        selection: {
          requested: ['Article 4', 'select.articles: Annex I'],
          matched: ['Article 4'],
          missed: ['select.articles: Annex I'],
        },
        notice: expect.stringContaining('select.annexes'),
      });
      expect(contentText(result)).toContain('select.annexes');
      expect(contentText(result)).toContain('whole Article 4');
      expect(contentText(result)).not.toContain('no such section');
    });

    it('keeps a mismatched list item distinct from the same value in its own field (#319)', async () => {
      const result = await fetchSelect({ articles: ['4', 'ANNEX I'], annexes: 'I' });
      expect(result.structuredContent).toMatchObject({
        selection: { matched: ['Article 4', 'ANNEX I'], missed: ['select.articles: ANNEX I'] },
      });
      expect(contentText(result)).toContain('select.articles: ANNEX I');
    });

    it.each([
      [
        '52021PC0206',
        '<p class="li ManualConsidrant"><span class="num">(1)</span><span>Purpose.</span></p><p>Article 1</p>',
        'Article 1',
        true,
      ],
      [
        '32012B0570',
        '<hr class="oj-note"/><p class="oj-note">(1) Note.</p><p class="oj-ti-grseq-1">Recommendation</p>',
        'Recommendation',
        false,
      ],
    ] as const)(
      'reports Markdown recitals consistently for %s (#320, #321)',
      async (celex_number, html, label, hasRecital) => {
        const content = htmlToMarkdown(html);
        mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: celex_number })]);
        mockFetchContent.mockResolvedValue({
          content,
          contentAvailable: true,
          format: 'markdown',
          language: 'EN',
          ...readDocumentStructure(celex_number, content, 'markdown', 'EN', html),
        });
        const input = { celex_number, format: 'markdown' };
        for (const include_recitals of [true, false]) {
          const outline = await runToolContract(eurlex_get_document, {
            ...input,
            outline: true,
            include_recitals,
          });
          expect(outline.structuredContent).toMatchObject({
            outline: hasRecital ? [{ label: 'Recital 1' }, { label }] : [{ label }],
          });
          expect(contentText(outline).includes('Recital 1')).toBe(hasRecital);
        }
        const result = await runToolContract(eurlex_get_document, {
          ...input,
          select: { recitals: '1' },
        });
        expect(result.structuredContent).toMatchObject({
          selection: hasRecital
            ? { matched: ['Recital 1'], missed: [] }
            : { matched: [], missed: ['Recital 1'] },
        });
        expect(contentText(result)).toContain(hasRecital ? '(1) Purpose.' : 'Not found: Recital 1');
        expect(contentText(result)).not.toContain('Note.');
      },
    );

    it.each(['html', 'markdown'] as const)(
      'addresses mixed-style proposal recitals separately in %s (#328)',
      async (format) => {
        const celex_number = '52022PC0454';
        const html = [
          '<p class="li ManualConsidrant"><span class="num">(16)</span>Liability.</p>',
          '<p class="li ManualNumPar1"><span class="num"><span>(17)</span></span>Privacy.</p>',
          '<p class="li ManualConsidrant"><span class="num">(18)</span>Products.</p>',
          '<p>Article 1</p><p>Definitions</p>',
          '<p class="li Point0"><span class="num">(17)</span>Economic operator.</p>',
        ].join('\n');
        const content = format === 'html' ? html : htmlToMarkdown(html);
        mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: celex_number })]);
        mockFetchContent.mockResolvedValue({
          content,
          contentAvailable: true,
          format,
          language: 'EN',
          ...(format === 'markdown' &&
            readDocumentStructure(celex_number, content, format, 'EN', html)),
        });
        const input = { celex_number, format };
        const outline = await runToolContract(eurlex_get_document, {
          ...input,
          outline: true,
          include_recitals: true,
        });
        const offset = content.indexOf(format === 'html' ? '<p class="li ManualNumPar1">' : '(17)');
        expect(outline.structuredContent).toMatchObject({
          outline: [
            { label: 'Recital 16' },
            { label: 'Recital 17', offset },
            { label: 'Recital 18' },
            { label: 'Article 1' },
          ],
        });
        expect(contentText(outline)).toContain('[recital 17] Recital 17');
        for (const recitals of ['17', '16-17']) {
          const result = await runToolContract(eurlex_get_document, {
            ...input,
            select: { recitals },
          });
          const single = recitals === '17';
          expect(result.structuredContent).toMatchObject({
            selection: {
              matched: single ? ['Recital 17'] : ['Recital 16', 'Recital 17'],
              missed: [],
            },
            selected_sections: single
              ? [{ label: 'Recital 17', offset }]
              : [
                  { label: 'Recital 16', offset: 0, chars: offset },
                  { label: 'Recital 17', offset },
                ],
            content: expect.stringContaining('Privacy.'),
          });
          expect(contentText(result).includes('Liability.')).toBe(!single);
          expect(contentText(result)).toContain('Privacy.');
          expect(contentText(result)).not.toContain('Products.');
          expect(contentText(result)).not.toContain('Economic operator.');
        }
      },
    );

    it('returns the recitals of a recommendation beside its headings on both channels (#309)', async () => {
      mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32020Y0720(01)' })]);
      mockFetchContent.mockResolvedValue({
        content:
          '<p class="oj-normal">(1)</p>\n<p class="oj-normal">First ground.</p>\n<p class="oj-normal">(2)</p>\n<p class="oj-normal">Second ground.</p>\n<p class="oj-ti-grseq-1">SECTION 1</p>\n<p class="oj-normal">Measures.</p>',
        contentAvailable: true,
        format: 'html',
        language: 'EN',
      });
      const celex_number = '32020Y0720(01)';
      const outline = await runToolContract(eurlex_get_document, { celex_number, outline: true });
      expect(outline.structuredContent).toMatchObject({
        outline: [{ label: 'Recitals 1–2' }, { kind: 'heading', number: '1', label: 'SECTION 1' }],
      });
      expect(contentText(outline)).toContain('Recitals 1–2');
      const result = await runToolContract(eurlex_get_document, {
        celex_number,
        select: 'Recital 2',
      });
      expect(result.structuredContent).toMatchObject({
        selection: { matched: ['Recital 2'], missed: [] },
      });
      expect(contentText(result)).toContain('Second ground.');
      expect(contentText(result)).not.toContain('Measures.');
    });

    it('handles guideline paragraphs nested inside headings on both channels (#309)', async () => {
      mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '52024XC03014' })]);
      mockFetchContent.mockResolvedValue({
        content:
          '<p class="oj-ti-grseq-1">Introduction</p>\n<table><tr><td><p class="oj-normal">1.</p></td><td><p>Example prose.</p></td></tr></table>\n<hr class="oj-note"/><p class="oj-note">Note text.</p>',
        contentAvailable: true,
        format: 'html',
        language: 'EN',
      });
      const celex_number = '52024XC03014';
      const outline = await runToolContract(eurlex_get_document, { celex_number, outline: true });
      expect(outline.structuredContent).toMatchObject({
        outline: [{ kind: 'heading', number: '1', label: 'Introduction', offset: 0 }],
      });
      expect(contentText(outline)).toContain('Introduction');
      const result = await runToolContract(eurlex_get_document, {
        celex_number,
        select: { headings: '1', paragraphs: '1' },
      });
      expect(result.structuredContent).toMatchObject({
        selection: { matched: ['Introduction', 'Paragraph 1'], missed: [] },
        structure_detected: true,
      });
      expect(contentText(result).match(/Example prose\./g)).toHaveLength(1);
      expect(contentText(result)).not.toContain('Note text.');
      expect(contentText(result)).not.toContain('applies to case law');
    });

    it.each(['4', 'Section 2', 'Article 4, Annex II', 'Art. 4 of the Regulation'])(
      'keeps rejecting select %j as a string',
      async (select) => {
        const result = await fetchSelect(select);

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.InvalidParams,
            message:
              'Input validation error: Invalid arguments for tool eurlex_get_document: select: Invalid input: expected object, received string',
            data: {
              issues: [
                {
                  expected: 'object',
                  code: 'invalid_type',
                  path: ['select'],
                  message: 'Invalid input: expected object, received string',
                },
              ],
              recovery: { hint: 'Send select as an object, not a string.' },
            },
          },
        });
        expect(contentText(result)).toContain('Recovery: Send select as an object, not a string.');
        expect(mockFetchContent).not.toHaveBeenCalled();
      },
    );

    it.each<[unknown, string[]]>([
      [{ articles: ['7'] }, ['Article 7']],
      [{ articles: ['1', 5] }, ['Article 1', 'Article 5']],
      [{ annexes: ['I', 'II'] }, ['ANNEX I', 'ANNEX II']],
    ])('reads a list in a select field as its comma-joined string: %j', async (select, matched) => {
      const result = await fetchSelect(select);

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        selection: { requested: matched, matched, missed: [] },
      });
    });

    it.each<[unknown, string[], string]>([
      [{ annexes: ['II, point 4', '1'] }, ['ANNEX II', 'ANNEX 1'], 'II point 4'],
      [{ annexes: ['II, point 4', 1] }, ['ANNEX II', 'ANNEX 1'], 'II point 4'],
      [{ annexes: ['II, point 4', '', '1'] }, ['ANNEX II', 'ANNEX 1'], 'II point 4'],
      [{ annexes: ['II, point 4', ',', '1'] }, ['ANNEX II', 'ANNEX 1'], 'II point 4'],
      [{ annexes: ['II, points a and b', 'I'] }, ['ANNEX II', 'ANNEX I'], 'II points a and b'],
      [{ articles: ['1, points 2', '5'] }, ['Article 1', 'Article 5'], '1 points 2'],
      [['Annex II, point 4', '1'], ['ANNEX II', 'ANNEX 1'], 'II point 4'],
      [{ articles: ['4(1)', 'point (f)', '(2)'] }, ['Article 4'], '4(1) point (f), (2)'],
    ])(
      'reads a bare number in a list as a provision of its own: %j',
      async (select, requested, cited) => {
        const result = await fetchSelect(select);
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({
          selection: { requested, missed: [] },
          notice: expect.stringContaining(`For "${cited}", selected the whole ${requested[0]}.`),
        });
      },
    );

    it('reads an empty list as the empty string', async () => {
      const asList = await fetchSelect({ articles: [] });
      const asString = await fetchSelect({ articles: '' });

      expect(asList.isError).toBeFalsy();
      expect(asList.structuredContent).toEqual(asString.structuredContent);
      expect(asList.content).toEqual(asString.content);
    });

    it('still rejects a list holding anything but strings and integers', async () => {
      const result = await fetchSelect({ articles: [{}] });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: { recovery: { hint: 'Send select.articles as a string, not an array.' } },
        },
      });
    });

    it.each<[string, unknown]>([
      ['an integer field', { articles: 7 }],
      ['a JSON-stringified select', '{"articles":"7"}'],
      ['a variant key holding an integer', { article: 7 }],
    ])('still repairs %s to Article 7', async (_label, select) => {
      const result = await fetchSelect(select);

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        selection: { requested: ['Article 7'], matched: ['Article 7'], missed: [] },
      });
    });

    it.each<[unknown]>([[{ article: '7' }], [{ Articles: '7' }], [{ ARTICLE: ['7'] }]])(
      'reads the variant key of %j as articles',
      async (select) => {
        const result = await fetchSelect(select);

        expect(result.structuredContent).toMatchObject({
          selection: { requested: ['Article 7'], matched: ['Article 7'], missed: [] },
        });
      },
    );

    it('reads operative-part and operativePart as operative_part', () => {
      for (const key of ['operative-part', 'operativePart', 'Operative_Part']) {
        expect(
          eurlex_get_document.input.parse({ celex_number: '62012CJ0131', select: { [key]: true } })
            .select,
        ).toEqual({ operative_part: true });
      }
    });

    it.each<[string, unknown, string[]]>([
      ['unknown key sections', { sections: '2' }, ['select.sections']],
      ['unknown key section', { section: '2' }, ['select.section']],
      ['known key beside unknown sections', { chapters: 'I', sections: '1' }, ['select.sections']],
      ['unknown key titles', { titles: '1' }, ['select.titles']],
      ['misspelled key artcles', { artcles: '7' }, ['select.artcles']],
      [
        'blank known key beside unknown sections',
        { articles: '', sections: '2' },
        ['select.sections'],
      ],
      ['the field beside its variant', { articles: '1', article: '7' }, ['select.article']],
      [
        'two variants of one field',
        { article: '1', Articles: '7' },
        ['select.article', 'select.Articles'],
      ],
      [
        'two variants of operative_part',
        { 'operative-part': true, operativePart: false },
        ['select.operative-part', 'select.operativePart'],
      ],
      ['JSON-encoded unknown key sections', '{"sections":"2"}', ['select.sections']],
      ['JSON-encoded colliding keys', '{"articles":"1","article":"2"}', ['select.article']],
    ])('rejects %s (#275)', async (_label, select, expectedKeys) => {
      const result = await fetchSelect(select);

      expect(result.isError).toBe(true);
      const error = (
        result.structuredContent as {
          error: { code: number; message: string; data?: { recovery?: { hint?: string } } };
        }
      ).error;
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      for (const key of expectedKeys) {
        expect(error.message).toContain(key);
        expect(error.data?.recovery?.hint).toContain(key);
        expect(contentText(result)).toContain(key);
      }
      const accepted =
        'select accepts: articles, chapters, recitals, annexes, headings, operative_part, paragraphs.';
      expect(error.message).toContain(accepted);
      expect(error.data?.recovery?.hint).toContain(accepted);
      if (expectedKeys.some((k) => /^select\.sections?$/i.test(k))) {
        expect(error.message).toContain('outline: true');
        expect(error.data?.recovery?.hint).toContain('outline: true');
      }
      expect(mockFetchContent).not.toHaveBeenCalled();
    });

    it.each<[string, unknown]>([
      ['empty object', {}],
      ['empty string field', { articles: '' }],
      ['whitespace-only field', { articles: '   ' }],
      ['comma-only field', { articles: ',' }],
      ['empty list field', { articles: [] }],
      ['operative_part false', { operative_part: false }],
      ['blank string with operative_part false', { articles: '', operative_part: false }],
    ])('serves a normal page for blank select %s (#275)', async (_label, select) => {
      const baseline = await fetchSelect(undefined);
      const blank = await fetchSelect(select);

      expect(blank.isError).toBeFalsy();
      expect(blank.structuredContent).toEqual(baseline.structuredContent);
      expect(blank.content).toEqual(baseline.content);
      expect(blank.structuredContent).not.toHaveProperty('selection');
      expect(blank.structuredContent).not.toHaveProperty('selected_sections');
      expect(blank.structuredContent).not.toHaveProperty('structure_detected');
      expect(
        (blank.structuredContent as { content_chars_returned?: number }).content_chars_returned,
      ).toBeGreaterThan(0);
    });

    it('keeps non-blank selections when paired with blank or false fields (#275)', async () => {
      const withFalse = await fetchSelect({ articles: '4', operative_part: false });
      expect(withFalse.isError).toBeFalsy();
      expect(withFalse.structuredContent).toMatchObject({
        selection: { requested: ['Article 4'], matched: ['Article 4'], missed: [] },
      });

      const withEmpty = await fetchSelect({ articles: '', annexes: 'II' });
      expect(withEmpty.isError).toBeFalsy();
      expect(withEmpty.structuredContent).toMatchObject({
        selection: { requested: ['ANNEX II'], matched: ['ANNEX II'], missed: [] },
      });

      const withBlankParagraphs = await fetchSelect({ articles: '4', paragraphs: '   ' });
      expect(withBlankParagraphs.isError).toBeFalsy();
      expect(withBlankParagraphs.structuredContent).toMatchObject({
        selection: { requested: ['Article 4'], matched: ['Article 4'], missed: [] },
      });
      expect((withBlankParagraphs.structuredContent as { notice?: string }).notice).toBeUndefined();
    });

    it('still rejects invalid boolean values on operative_part instead of treating them as blank (#275)', async () => {
      const result = await fetchSelect({ operative_part: 'yes' });
      expect(result.isError).toBe(true);
      expect((result.structuredContent as { error: { code: number } }).error.code).toBe(
        JsonRpcErrorCode.InvalidParams,
      );
      expect(mockFetchContent).not.toHaveBeenCalled();
    });

    it.each<[string[], Record<string, string>]>([
      [['Article 1', 'Article 5'], { articles: '1,5' }],
      [['Article 7'], { articles: '7' }],
      [['Článek 4', 'Článek 7'], { articles: '4,7' }],
      [['Annex II'], { annexes: 'II' }],
      [['Article 1', '5'], { articles: '1,5' }],
      [['Article 4', 'Annex II'], { articles: '4', annexes: 'II' }],
      [['Article 4', 'Annex II', 'Article 7'], { articles: '4,7', annexes: 'II' }],
      [['Article 1, 5', 'Annex II'], { articles: '1,5', annexes: 'II' }],
    ])('reads select array %j identically to object %j (#268)', async (list, object) => {
      const asList = await fetchSelect(list);
      const asObject = await fetchSelect(object);

      expect(asList.isError).toBeFalsy();
      expect(asList.structuredContent).toEqual(asObject.structuredContent);
      expect(asList.content).toEqual(asObject.content);
    });

    it('reads select ["Annex"] as { annexes: "ANNEX" } (#268)', () => {
      expect(
        eurlex_get_document.input.parse({ celex_number: '32023R1114', select: ['Annex'] }).select,
      ).toEqual({ annexes: 'ANNEX' });
    });

    it('repairs a JSON-stringified select list and selects the same sections (#268)', async () => {
      const asJson = await fetchSelect('["Article 1", "Article 5"]');
      const asList = await fetchSelect(['Article 1', 'Article 5']);

      expect(asJson.isError).toBeFalsy();
      expect(asJson.structuredContent).toEqual(asList.structuredContent);
      expect(asJson.content).toEqual(asList.content);

      const emptyJson = await fetchSelect('[]');
      expect(emptyJson.isError).toBe(true);
      expect(emptyJson.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: { recovery: { hint: 'Send select as an object, not a string.' } },
        },
      });
    });

    it.each<[string, unknown]>([
      ['empty array', []],
      ['single empty string', ['']],
      ['trailing empty string', ['Article 1', '']],
      ['comma-only element', ['Article 1', ',']],
      ['bare number', ['4']],
      ['section kind', ['Section 2']],
      ['mixed kinds in one item', ['Article 4, Annex II']],
      ['bare number after mixed kinds', ['Article 4', 'Annex II', '5']],
      ['article with trailing title', ['Article 32: Security of processing']],
      ['operative part', ['Operative part']],
      ['non-string item', [{ kind: 'article', number: '14' }]],
    ])('rejects select array %s with expected-object array hint (#268)', async (_label, select) => {
      const result = await fetchSelect(select);

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: { recovery: { hint: 'Send select as an object, not an array.' } },
        },
      });
      expect(contentText(result)).toContain('Recovery: Send select as an object, not an array.');
      expect(mockFetchContent).not.toHaveBeenCalled();
    });

    it('advertises language and select in tools/list exactly as before', () => {
      const schema = z.toJSONSchema(eurlex_get_document.input, { io: 'input' }) as {
        properties: Record<string, Record<string, unknown>>;
      };
      expect(schema.properties.language).toStrictEqual({
        default: 'EN',
        description:
          'One of the 24 supported two-letter EUR-Lex language codes (e.g. EN, FR, DE), accepted case-insensitively and normalized to uppercase. Defaults to EN, and falls back to EN if the requested language is unavailable. When no language tried has a body in the requested format, available_languages lists the languages the work is held in.',
        type: 'string',
        pattern:
          '^(?:[Ee][Nn]|[Ff][Rr]|[Dd][Ee]|[Ee][Ss]|[Ii][Tt]|[Pp][Ll]|[Pp][Tt]|[Nn][Ll]|[Cc][Ss]|[Dd][Aa]|[Ee][Ll]|[Ee][Tt]|[Ff][Ii]|[Hh][Uu]|[Ll][Tt]|[Ll][Vv]|[Mm][Tt]|[Rr][Oo]|[Ss][Kk]|[Ss][Ll]|[Ss][Vv]|[Bb][Gg]|[Hh][Rr]|[Gg][Aa])$',
      });
      const select = schema.properties.select;
      expect(Object.keys(select ?? {})).toEqual(['description', 'type', 'properties']);
      expect(select).toMatchObject({
        type: 'object',
        description: expect.stringMatching(/^Return only the text of specific sections/),
      });
      expect(
        Object.entries(select?.properties as Record<string, Record<string, unknown>>).map(
          ([key, field]) => [key, Object.keys(field), field.type],
        ),
      ).toEqual([
        ['articles', ['description', 'type'], 'string'],
        ['chapters', ['description', 'type'], 'string'],
        ['recitals', ['description', 'type'], 'string'],
        ['annexes', ['description', 'type'], 'string'],
        ['headings', ['description', 'type'], 'string'],
        ['operative_part', ['description', 'type'], 'boolean'],
        ['paragraphs', ['description', 'type'], 'string'],
      ]);
    });

    it.each<[string, (n: number) => string | string[]]>([
      ['a line-broken run of words', (n) => `${'§1 x'.repeat(n / 4)}\ny`],
      ['a run of blank lines', (n) => '  \r\n'.repeat(n / 4)],
      [
        'an array with a line-broken run of words',
        (n) => ['Article 1', `${'§1 x'.repeat(n / 4)}\ny`],
      ],
      [
        'an array with repeated blank lines',
        (n) => ['Article 1', `Annex ${'  \r\n'.repeat(n / 4)}`],
      ],
    ])(
      'reads a caller-sized select string or array in linear time on %s',
      (_label, build) =>
        expectLinearReads((n) => {
          const select = build(n);
          return () => eurlex_get_document.input.safeParse({ celex_number: '32023R1114', select });
        }),
      SYNC_CPU_TEST_TIMEOUT_MS,
    );

    it.each<[unknown, string[]]>([
      ['Article 21 bis', ['Article 21A']],
      ['Article 21, 21 bis', ['Article 21', 'Article 21A']],
      ['21 bis, Article 21 ter', ['Article 21A', 'Article 21B']],
      [
        ['Article 21 bis', '21 ter'],
        ['Article 21A', 'Article 21B'],
      ],
      [{ articles: '21 bis' }, ['Article 21A']],
      [{ articles: '21a' }, ['Article 21A']],
    ])(
      'selects FR inserted articles via %j in both structuredContent and content[] (#270)',
      async (select, expectedMatched) => {
        const frHtml = [
          '<html><body>',
          '<div class="eli-subdivision" id="art_21"><p class="title-article-norm">Article 21</p><p class="norm">Base FR 21.</p></div>',
          '<div class="eli-subdivision" id="art_21a"><p class="title-article-norm">Article 21 <span class="norm">bis</span></p><p class="norm">Inserted FR 21a.</p></div>',
          '<div class="eli-subdivision" id="art_21b"><p class="title-article-norm">Article 21 <span class="norm">ter</span></p><p class="norm">Inserted FR 21b.</p></div>',
          '</body></html>',
        ].join('\n');
        const md = convertBody(frHtml).markdown;
        const { headings, boundaries } = readDocumentStructure(
          '02013L0036-20260111',
          md,
          'markdown',
          'FR',
          frHtml,
        );
        mockSparqlQuery.mockResolvedValue([
          {
            ...makeMetaBinding({ celex: '02013L0036-20260111' }),
            requested: { type: 'uri', value: `${CELLAR}02013L0036-20260111` },
          },
        ]);
        mockFetchContent.mockResolvedValue({
          content: md,
          contentAvailable: true,
          format: 'markdown',
          language: 'FR',
          headings,
          boundaries,
        });

        const result = await runToolContract(eurlex_get_document, {
          celex_number: '02013L0036-20260111',
          language: 'FR',
          format: 'markdown',
          select,
        } as z.input<typeof eurlex_get_document.input>);

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({
          selection: { matched: expectedMatched, missed: [] },
        });
        const text = contentText(result);
        expect(text).toContain('Inserted FR 21a.');
      },
    );

    it('still rejects kindless multi-word select "21 bis" as a string (#270)', async () => {
      const result = await fetchSelect('21 bis');
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: { recovery: { hint: 'Send select as an object, not a string.' } },
        },
      });
      expect(mockFetchContent).not.toHaveBeenCalled();
    });
  });

  // --- #194: celex and max_chars, the keys callers guess for celex_number and limit ---

  describe('input aliases (#194)', () => {
    const contentText = (result: { content: unknown[] }) =>
      result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    const sentQueries = () => mockSparqlQuery.mock.calls.map((c) => c[0] as string);

    /** Call the tool with arguments as a client sends them, keys the schema omits included. */
    const callTool = (args: Record<string, unknown>) =>
      runToolContract(eurlex_get_document, args as z.input<typeof eurlex_get_document.input>);

    it('serves celex as celex_number, normalized: the same queries, metadata, and content[]', async () => {
      mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32016R0679' })]);
      const viaTarget = await callTool({
        celex_number: 'CELEX:32016r0679',
        content_mode: 'metadata_only',
      });
      const targetQueries = sentQueries();
      mockSparqlQuery.mockClear();

      const viaAlias = await callTool({ celex: 'CELEX:32016r0679', content_mode: 'metadata_only' });

      expect(viaAlias.isError).toBeFalsy();
      expect(viaAlias.structuredContent).toMatchObject({ celex_number: '32016R0679' });
      expect(viaAlias.structuredContent).toStrictEqual(viaTarget.structuredContent);
      expect(viaAlias.content).toStrictEqual(viaTarget.content);
      expect(sentQueries()).toStrictEqual(targetQueries);
      expect(targetQueries.some((q) => q.includes('"32016R0679"^^xsd:string'))).toBe(true);
    });

    it('serves max_chars as limit: the same window, offsets, and content[]', async () => {
      mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32016R0679' })]);
      mockFetchContent.mockResolvedValue({
        content: 'abcdefghij'.repeat(30),
        contentAvailable: true,
        format: 'html',
        language: 'EN',
      });
      const viaTarget = await callTool({ celex_number: '32016R0679', offset: 20, limit: 50 });
      const viaAlias = await callTool({ celex_number: '32016R0679', offset: 20, max_chars: 50 });

      expect(viaAlias.isError).toBeFalsy();
      expect(viaAlias.structuredContent).toMatchObject({
        content_offset: 20,
        content_chars_returned: 50,
        content_chars_total: 300,
        has_more: true,
      });
      expect(viaAlias.structuredContent).toStrictEqual(viaTarget.structuredContent);
      expect(viaAlias.content).toStrictEqual(viaTarget.content);
    });

    it.each([
      ['celex', { celex: '32016R0679', celex_number: '32016R0679' }, 'celex_number'],
      ['max_chars', { celex_number: '32016R0679', limit: 50, max_chars: 50 }, 'limit'],
    ])(
      'rejects %s sent beside its target with the alias hint, before any request',
      async (alias, args, target) => {
        const hint = `${alias} is an alias of ${target}; send one of them, not both.`;

        const result = await callTool(args);

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { code: JsonRpcErrorCode.InvalidParams, data: { recovery: { hint } } },
        });
        expect(contentText(result)).toContain(hint);
        expect(mockSparqlQuery).not.toHaveBeenCalled();
        expect(mockFetchContent).not.toHaveBeenCalled();
      },
    );

    it.each(['identifier', 'id'])(
      'still rejects %s, which could name any of the three identifier inputs',
      async (key) => {
        const hint = `Unknown key ${key}. This tool accepts: celex_number, eli_uri, work_uri, resolve, language, format, content_mode, offset, limit, find, max_matches, outline, include_procedure_events, include_recitals, select.`;

        const result = await callTool({ [key]: '32016R0679' });

        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { code: JsonRpcErrorCode.InvalidParams, data: { recovery: { hint } } },
        });
        expect(contentText(result)).toContain(hint);
        expect(mockSparqlQuery).not.toHaveBeenCalled();
      },
    );
  });
});

// --- #151: an over-maximum limit is served at the 100,000-character window ---

describe('eurlex_get_document over-maximum limit (#151)', () => {
  /** The GDPR's HTML body is 804,894 characters. */
  const BODY = 'x'.repeat(804_894);

  beforeEach(() => {
    mockSparqlQuery.mockReset();
    mockFetchContent.mockReset();
    mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32016R0679' })]);
    mockFetchContent.mockResolvedValue({
      content: BODY,
      contentAvailable: true,
      format: 'html',
      language: 'EN',
    });
  });

  const contentText = (result: { content: unknown[] }) =>
    result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

  it('serves limit 200,000 as a 100,000-character window and reports the clamp on both surfaces', async () => {
    const result = await runToolContract(eurlex_get_document, {
      celex_number: '32016R0679',
      limit: 200_000,
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured).toMatchObject({
      content_chars_returned: 100_000,
      content_chars_total: 804_894,
      has_more: true,
      truncated: true,
      cap: 100_000,
      limit_clamp: { requested: 200_000, applied: 100_000 },
    });
    expect(structured.notice).toContain('offset=100000');
    expect(contentText(result)).toContain('**Limit clamped:** 200000 → 100000 (per-call maximum)');
  });

  it('reports the clamp on the last window, which carries no truncation', async () => {
    const result = await runToolContract(eurlex_get_document, {
      celex_number: '32016R0679',
      offset: 800_000,
      limit: 1_000_000,
    });

    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured).toMatchObject({
      content_chars_returned: 4_894,
      has_more: false,
      limit_clamp: { requested: 1_000_000, applied: 100_000 },
    });
    expect(structured).not.toHaveProperty('truncated');
    expect(contentText(result)).toContain('**Limit clamped:** 1000000 → 100000 (per-call maximum)');
  });

  it('adds no clamp at the maximum, and none in a mode that ignores limit', async () => {
    const atMax = await runToolContract(eurlex_get_document, {
      celex_number: '32016R0679',
      limit: 100_000,
    });
    expect(atMax.structuredContent).toMatchObject({
      content_chars_returned: 100_000,
      cap: 100_000,
    });
    expect(atMax.structuredContent).not.toHaveProperty('limit_clamp');

    for (const ignored of [
      { content_mode: 'full' },
      { content_mode: 'metadata_only' },
      { outline: true },
    ]) {
      const result = await runToolContract(eurlex_get_document, {
        celex_number: '32016R0679',
        limit: 500_000,
        ...ignored,
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).not.toHaveProperty('limit_clamp');
      expect(contentText(result)).not.toContain('Limit clamped');
    }
  });

  it('accepts any positive integer limit and still rejects 0 and fractions', () => {
    expect(
      eurlex_get_document.input.parse({ celex_number: '32016R0679', limit: 5_000_000 }).limit,
    ).toBe(5_000_000);
    for (const limit of [0, 1.5]) {
      expect(() =>
        eurlex_get_document.input.parse({ celex_number: '32016R0679', limit }),
      ).toThrow();
    }
  });

  it('advertises limit as an integer from 1 with no maximum', () => {
    // Serialized as tools/list sends it, so an advertised maximum of any value shows.
    const schema = JSON.parse(
      JSON.stringify(z.toJSONSchema(eurlex_get_document.input, { io: 'input' })),
    ) as { properties: Record<string, Record<string, unknown>> };
    const limit = schema.properties.limit;
    expect(limit).toMatchObject({ type: 'integer', minimum: 1 });
    expect(limit).not.toHaveProperty('maximum');
    expect(limit?.description).toContain('100000');
  });
});

// --- CELLAR failures carry this tool's own recovery ---

describe('eurlex_get_document CELLAR failures', () => {
  beforeEach(() => {
    mockSparqlQuery.mockReset();
    mockFetchContent.mockReset();
  });

  it.each([
    [
      'sparql_error',
      JsonRpcErrorCode.ValidationError,
      () =>
        validationError('CELLAR SPARQL error: Virtuoso 37000 Error SQ156: compiler error', {
          reason: 'sparql_error',
          retryable: false,
        }),
    ],
  ])('fails %s with recovery naming its identifier inputs', async (reason, code, failure) => {
    mockSparqlQuery.mockRejectedValue(failure());

    const result = await runToolContract(eurlex_get_document, {
      eli_uri: 'http://data.europa.eu/eli/reg/2016/679',
    });

    expect(result.isError).toBe(true);
    const error = (
      result.structuredContent as {
        error: { code: number; data: { reason: string; recovery?: { hint?: string } } };
      }
    ).error;
    expect(error.code).toBe(code);
    expect(error.data.reason).toBe(reason);
    const hint = error.data.recovery?.hint ?? '';
    expect(hint).toContain('celex_number');
    expect(hint).toBe(eurlex_get_document.errors?.find((e) => e.reason === reason)?.recovery);
    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain(hint);
  });
});

// --- #177: a timeout is retryable, and celex_number is offered only where it skips a lookup ---

describe('eurlex_get_document sparql_timeout recovery (#177)', () => {
  const CONTRACT = eurlex_get_document.errors?.find((e) => e.reason === 'sparql_timeout')?.recovery;
  const WORK_URI =
    'http://publications.europa.eu/resource/cellar/3e485e15-11bd-11e6-ba9a-01aa75ed71a1';
  const BUDGET_SPENT = 'CELLAR SPARQL queries for this request ran past the time budget they share';
  const budgetSpent = () =>
    serviceUnavailable(BUDGET_SPENT, { reason: 'sparql_timeout', retryable: true });

  beforeEach(() => {
    mockSparqlQuery.mockReset();
    mockFetchContent.mockReset();
    mockFetchContent.mockResolvedValue({
      content: '',
      contentAvailable: false,
      format: 'html',
      language: 'EN',
      unavailabilityReason: 'upstream_failure',
    });
  });

  /** The wire error and content[] text of one call. */
  async function timedOut(input: z.input<typeof eurlex_get_document.input>) {
    const result = await runToolContract(eurlex_get_document, input);
    expect(result.isError).toBe(true);
    const error = (
      result.structuredContent as {
        error: { data: { reason: string; retryable?: boolean; recovery?: { hint?: string } } };
      }
    ).error;
    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    return { data: error.data, text };
  }

  it.each([
    ['celex_number, which needs no lookup', { celex_number: '32016R0679' }, ''],
    [
      'eli_uri, at its lookup',
      { eli_uri: 'http://data.europa.eu/eli/reg/2016/679' },
      ' Passing celex_number in place of eli_uri skips the ELI lookup.',
    ],
    [
      'work_uri, at its dereference',
      { work_uri: WORK_URI },
      ' Passing celex_number in place of work_uri skips the work URI lookup.',
    ],
  ])('answers a caller of %s', async (_label, input, alternative) => {
    mockSparqlQuery.mockRejectedValue(budgetSpent());

    const { data, text } = await timedOut(input);

    expect(data).toMatchObject({ reason: 'sparql_timeout', retryable: true });
    expect(data.recovery?.hint).toBe(`${CONTRACT}${alternative}`);
    expect(text).toContain(`Recovery: ${CONTRACT}${alternative}`);
    expect(text.trimEnd().endsWith('(reason sparql_timeout · retryable)')).toBe(true);
  });

  it('never offers celex_number in the hint every caller receives', () => {
    expect(CONTRACT).not.toContain('celex_number');
  });

  it('keeps the contract recovery for a timeout after the eli_uri lookup answered', async () => {
    mockSparqlQuery.mockImplementation((query: string) =>
      query.includes('cdm:resource_legal_eli')
        ? Promise.resolve([makeMetaBinding({ celex: '32016R0679' })])
        : Promise.reject(budgetSpent()),
    );

    const { data } = await timedOut({ eli_uri: 'http://data.europa.eu/eli/reg/2016/679/oj' });

    expect(mockSparqlQuery.mock.calls.length).toBeGreaterThan(1);
    expect(data).toMatchObject({ reason: 'sparql_timeout', retryable: true });
    expect(data.recovery?.hint).toBe(CONTRACT);
  });

  /** The work_uri miss path's lookups after the dereference, each finding nothing or timing out. */
  type MissPathAnswers = { owner: 'timeout' | 'empty'; probe: 'timeout' | 'empty' };
  const missPathLookups = (answers: MissPathAnswers) =>
    mockSparqlQuery.mockImplementation((query: string) => {
      const answer = query.includes('BIND("expression" AS ?kind)')
        ? answers.owner
        : query.includes('cdm:resource_legal_id_celex')
          ? 'empty' // the dereference misses: the URI names no CELEX-bearing work
          : answers.probe;
      return answer === 'timeout' ? Promise.reject(budgetSpent()) : Promise.resolve([]);
    });

  it.each<[string, MissPathAnswers]>([
    ['the owner lookup', { owner: 'timeout', probe: 'empty' }],
    ['the work existence probe', { owner: 'empty', probe: 'timeout' }],
  ])(
    'answers a work_uri caller at %s after the dereference missed (#228)',
    async (_label, answers) => {
      missPathLookups(answers);

      const { data, text } = await timedOut({ work_uri: `${WORK_URI}.0006.03/DOC_1` });

      const alternative = ' Passing celex_number in place of work_uri skips the work URI lookup.';
      expect(data).toMatchObject({ reason: 'sparql_timeout', retryable: true });
      expect(data.recovery?.hint).toBe(`${CONTRACT}${alternative}`);
      expect(text).toContain(`Recovery: ${CONTRACT}${alternative}`);
      expect(mockSparqlQuery.mock.calls).toHaveLength(answers.owner === 'timeout' ? 2 : 3);
    },
  );

  it('keeps the contract recovery for a timeout after the work_uri owner lookup answered (#228)', async () => {
    mockSparqlQuery.mockImplementation((query: string) => {
      if (query.includes('BIND("expression" AS ?kind)')) {
        return Promise.resolve([
          {
            work: { type: 'uri', value: WORK_URI },
            kind: { type: 'literal', value: 'item' },
            celex: { type: 'literal', value: '32016R0679' },
            celexCount: { type: 'literal', value: '1' },
          },
        ]);
      }
      return query.includes('cdm:resource_legal_id_celex') && !query.includes('VALUES')
        ? Promise.resolve([])
        : Promise.reject(budgetSpent());
    });

    const { data } = await timedOut({ work_uri: `${WORK_URI}.0006.03/DOC_1` });

    expect(mockSparqlQuery.mock.calls.length).toBeGreaterThan(2);
    expect(data).toMatchObject({ reason: 'sparql_timeout', retryable: true });
    expect(data.recovery?.hint).toBe(CONTRACT);
  });
});

// --- #217: unmerged amending acts on the current consolidated text ---

describe('eurlex_get_document unmerged amending acts on current consolidated text (#217)', () => {
  const FD_335 = 'http://publications.europa.eu/resource/authority/fd_335/';
  const literal = (value: string) => ({ type: 'literal', value });
  const amenderRow = (
    celex: string,
    opts: { docDate?: string; eifDate?: string; effectCode?: string } = {},
  ) => ({
    amendingCelex: literal(celex),
    ...(opts.docDate ? { docDate: literal(opts.docDate) } : {}),
    ...(opts.eifDate ? { eifDate: literal(opts.eifDate) } : {}),
    ...(opts.effectCode
      ? { effectType: literal(`{${opts.effectCode}|${FD_335}${opts.effectCode}}`) }
      : {}),
  });

  const isUnmergedQuery = (q: string) =>
    !isDateAmendmentsQuery(q) && q.includes('cdm:resource_legal_amends_resource_legal');

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-05T12:00:00Z'));
    mockSparqlQuery.mockReset();
    mockFetchContent.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const routeWithAmenders = (
    byWork: Record<string, Record<string, { type: string; value: string }>[]>,
  ) => {
    mockSparqlQuery.mockImplementation((q: string) => {
      if (isUnmergedQuery(q)) {
        for (const [workUri, rows] of Object.entries(byWork)) {
          if (q.includes(`<${workUri}>`)) return Promise.resolve(rows);
        }
        return Promise.resolve([]);
      }
      return fakeConsolidationCellar(q);
    });
  };

  const call = (args: Record<string, unknown>) =>
    runToolContract(eurlex_get_document, { content_mode: 'metadata_only', ...args });
  const noticeOf = (result: Awaited<ReturnType<typeof call>>) =>
    (result.structuredContent as { notice?: string }).notice;
  const textOf = (result: Awaited<ReturnType<typeof call>>) =>
    result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
  const sent = () => mockSparqlQuery.mock.calls.map((c) => c[0] as string);

  // Characterization: non-consolidated, superseded, future-dated, unconsolidated, and case-law
  // works send no unmerged-amendments query and carry no unmerged-amendment notice.
  it.each([
    ['base act', { celex_number: '32016R0679' }],
    ['superseded consolidated text', { celex_number: '02024R1689-20240712' }],
    ['future-dated consolidated text', { celex_number: '02002L0087-20270130' }],
    ['unconsolidated act', { celex_number: '32026R2099' }],
    ['case law', { celex_number: '62012CJ0131' }],
  ])('characterization: %s sends no unmerged-amendments query', async (_label, args) => {
    routeWithAmenders({
      [WORK.gdpr]: [amenderRow('32026R1743', { eifDate: '2026-08-16', effectCode: 'EV' })],
      [WORK.aiAct]: [amenderRow('32026R9001', { eifDate: '2026-10-01', effectCode: 'EV' })],
      [WORK.ets]: [amenderRow('32026R9002', { eifDate: '2026-10-01', effectCode: 'EV' })],
    });
    const result = await call(args);
    expect(result.isError).toBeFalsy();
    expect(sent().filter(isUnmergedQuery)).toEqual([]);
    expect(noticeOf(result) ?? '').not.toContain('does not merge a later amending act');
    expect(noticeOf(result) ?? '').not.toContain('does not merge later amending acts');
  });

  it('reports an undated amender by URI without inferring its effect from the entry date (#322)', async () => {
    const uri =
      'http://publications.europa.eu/resource/cellar/b508fa82-fe71-11f1-b38b-01aa75ed71a1';
    routeWithAmenders({ [WORK.gdpr]: [{ incompleteWork: { type: 'uri', value: uri } }] });
    const result = await call({ celex_number: '32016R0679', resolve: 'current_consolidated' });
    expect(noticeOf(result)).toContain(uri);
    expect(textOf(result)).toContain(uri);
    expect(noticeOf(result)).not.toContain('does not merge');
    expect(sent().find(isUnmergedQuery)).toContain('?incompleteWork');
  });

  it('resolve "current_consolidated" emits a notice naming an unmerged in-force amending act and omits merged staged acts', async () => {
    routeWithAmenders({
      [WORK.gdpr]: [
        // Merged staged act: EV matches consolidated_as_of (2016-05-04), later MA dates must not false-positive.
        amenderRow('32025R0517', {
          docDate: '2016-04-01',
          eifDate: '2016-05-04',
          effectCode: 'EV',
        }),
        amenderRow('32025R0517', {
          docDate: '2016-04-01',
          eifDate: '2028-07-01',
          effectCode: 'MA',
        }),
        // Unmerged amending act: EV after 2016-05-04 and <= today (2026-12-05).
        amenderRow('32026R1743', {
          docDate: '2026-07-10',
          eifDate: '2026-08-16',
          effectCode: 'EV',
        }),
        amenderRow('32026R1743', {
          docDate: '2026-07-10',
          eifDate: '2030-07-01',
          effectCode: 'MA',
        }),
      ],
    });

    const result = await call({ celex_number: '32016R0679', resolve: 'current_consolidated' });
    expect(result.isError).toBeFalsy();
    const expected =
      'Consolidated version 02016R0679-20160504 (as of 2016-05-04) does not merge a later amending act: 32026R1743 (2026-08-16, in force). Fetch the amending act to verify current wording.';
    expect(noticeOf(result)).toBe(expected);
    expect(textOf(result)).toContain(expected);
    expect(noticeOf(result)).not.toContain('32025R0517');
  });

  it('direct as_requested fetch of current_consolidated_celex emits the same notice and queries the base act', async () => {
    routeWithAmenders({
      [WORK.gdpr]: [
        amenderRow('32026R1743', {
          docDate: '2026-07-10',
          eifDate: '2026-08-16',
          effectCode: 'EV',
        }),
      ],
    });

    const result = await call({ celex_number: '02016R0679-20160504' });
    expect(result.isError).toBeFalsy();
    const expected =
      'Consolidated version 02016R0679-20160504 (as of 2016-05-04) does not merge a later amending act: 32026R1743 (2026-08-16, in force). Fetch the amending act to verify current wording.';
    expect(noticeOf(result)).toBe(expected);
    expect(textOf(result)).toContain(expected);
    const query = sent().find(isUnmergedQuery) as string;
    expect(query).toContain(`<${WORK.gdpr}>`);
    expect(query).not.toContain(`<${ACTS['02016R0679-20160504']?.uri}>`);
  });

  it('classifies in-force vs pending, keeps retroactive-MA acts by EV, drops placeholders/undated, and sorts by date then CELEX', async () => {
    routeWithAmenders({
      [WORK.ets]: [
        // Merged staged act: EV == consolidated_as_of (2024-01-09), future MA excluded.
        amenderRow('32024R1168', {
          docDate: '2024-01-01',
          eifDate: '2024-01-09',
          effectCode: 'EV',
        }),
        amenderRow('32024R1168', {
          docDate: '2024-01-01',
          eifDate: '2028-06-22',
          effectCode: 'MA',
        }),
        // Retroactive MA before asOf, EV after asOf -> kept by EV.
        amenderRow('32026R2382', {
          docDate: '2026-10-21',
          eifDate: '2023-01-01',
          effectCode: 'MA',
        }),
        amenderRow('32026R2382', {
          docDate: '2026-10-21',
          eifDate: '2026-11-23',
          effectCode: 'EV',
        }),
        // Boundary: effective date == today (2026-12-05) -> in force.
        amenderRow('32026R2501', { eifDate: '2026-12-05', effectCode: 'EV' }),
        // Pending (> today) with tie on date to verify CELEX tie-break.
        amenderRow('32026R2593', { eifDate: '2026-12-16', effectCode: 'EV' }),
        amenderRow('32026R2530', { eifDate: '2026-12-07', effectCode: 'EV' }),
        amenderRow('32026R2510', { eifDate: '2026-12-07', effectCode: 'EV' }),
        // Placeholders only -> never reported.
        amenderRow('32026R9999', {
          docDate: '1001-01-01',
          eifDate: '1002-02-02',
          effectCode: 'EV',
        }),
      ],
    });

    const result = await call({ celex_number: '32002L0087', resolve: 'current_consolidated' });
    expect(result.isError).toBeFalsy();
    const expected =
      'Consolidated version 02002L0087-20240109 (as of 2024-01-09) does not merge later amending acts: 32026R2382 (2026-11-23, in force), 32026R2501 (2026-12-05, in force), 32026R2510 (2026-12-07, pending), 32026R2530 (2026-12-07, pending), and 32026R2593 (2026-12-16, pending). Fetch the amending acts to verify current wording.';
    expect(noticeOf(result)).toBe(expected);
    expect(textOf(result)).toContain(expected);
    expect(noticeOf(result)).not.toContain('32024R1168');
    expect(noticeOf(result)).not.toContain('32026R9999');
    expect(noticeOf(result)).not.toMatch(/1001-01-01|1002-02-02/);
  });

  it('uses upcoming-changes guidance when every unmerged amending act is pending', async () => {
    routeWithAmenders({
      [WORK.gdpr]: [amenderRow('32026R2530', { eifDate: '2026-12-07', effectCode: 'EV' })],
    });

    const result = await call({ celex_number: '02016R0679-20160504' });
    const expected =
      'Consolidated version 02016R0679-20160504 (as of 2016-05-04) does not merge a later amending act: 32026R2530 (2026-12-07, pending). Fetch the amending act for upcoming changes.';
    expect(noticeOf(result)).toBe(expected);
    expect(textOf(result)).toContain(expected);
  });

  it('coexists with #188 dates_of_effect notice and truncation guidance on both surfaces', async () => {
    routeWithAmenders({
      [WORK.aiAct]: [amenderRow('32026R9001', { eifDate: '2026-10-01', effectCode: 'EV' })],
    });
    const unmerged =
      'Consolidated version 02024R1689-20260727 (as of 2026-07-27) does not merge a later amending act: 32026R9001 (2026-10-01, in force). Fetch the amending act to verify current wording.';
    const dateAmended =
      'An amending act changed an article setting dates listed in dates_of_effect: 32026R1744 (Article 113). CELLAR may not have updated those dates; confirm them in the current consolidated version, 02024R1689-20260727 (current_consolidated_celex), or, for an amendment it does not merge yet, in the amending act.';

    const meta = await call({ celex_number: '02024R1689-20260727' });
    expect(noticeOf(meta)).toBe(`${unmerged} ${dateAmended}`);
    expect(textOf(meta)).toContain(`${unmerged} ${dateAmended}`);

    mockFetchContent.mockResolvedValue({
      content: 'Article 113 Entry into force and application',
      contentAvailable: true,
      language: 'EN',
      format: 'html',
    });
    const cut = await call({
      celex_number: '32024R1689',
      resolve: 'current_consolidated',
      content_mode: 'paged',
      limit: 10,
    });
    expect(noticeOf(cut)).toBe(
      `For specific articles, use select: { articles: "5,17" }. To find section headings and offsets, use outline: true. Continue with content_mode="paged" and offset=10. ${unmerged} ${dateAmended}`,
    );
    expect(textOf(cut)).toContain(unmerged);
    expect(textOf(cut)).toContain(dateAmended);
  });

  it('keeps structuredContent.notice raw and escapes markdown-significant text only in content[]', async () => {
    routeWithAmenders({
      [WORK.gdpr]: [amenderRow('32026R0001*a*', { eifDate: '2026-08-16', effectCode: 'EV' })],
    });

    const result = await call({ celex_number: '02016R0679-20160504' });
    expect(noticeOf(result)).toContain('32026R0001*a* (2026-08-16, in force)');
    expect(noticeOf(result)).not.toContain('\\*');
    expect(textOf(result)).toContain('32026R0001\\*a\\* (2026-08-16, in force)');
  });

  it('emits no notice when all amending acts are on or before consolidated_as_of', async () => {
    routeWithAmenders({
      [WORK.gdpr]: [amenderRow('32016R0001', { eifDate: '2016-05-04', effectCode: 'EV' })],
    });

    const result = await call({ celex_number: '02016R0679-20160504' });
    expect(result.isError).toBeFalsy();
    expect(noticeOf(result)).toBeUndefined();
    expect(sent().filter(isUnmergedQuery)).toHaveLength(1);
  });

  it('runs the check on the #196 miss-recovery current_consolidated path alongside resolvedNotice', async () => {
    mockSparqlQuery.mockImplementation((q: string) => {
      if (isUnmergedQuery(q)) {
        return Promise.resolve([
          amenderRow('32026R1743', { eifDate: '2026-08-16', effectCode: 'EV' }),
        ]);
      }
      if (q.includes('AS ?carriesCore)')) {
        return Promise.resolve([
          {
            baseWorkUri: literal(WORK.gdpr),
            baseCelex: literal('32016R0679'),
            current: literal('2016-05-04|02016R0679-20160504'),
            carriesCore: literal('1'),
          },
        ]);
      }
      return fakeConsolidationCellar(q);
    });

    const result = await call({ celex_number: '02016R0679', resolve: 'current_consolidated' });
    expect(result.isError).toBeFalsy();
    expect(noticeOf(result)).toContain(
      'No CELLAR work holds 02016R0679, so resolve "current_consolidated" served 02016R0679-20160504, the current consolidated version of 32016R0679.',
    );
    expect(noticeOf(result)).toContain(
      'Consolidated version 02016R0679-20160504 (as of 2016-05-04) does not merge a later amending act: 32026R1743 (2026-08-16, in force). Fetch the amending act to verify current wording.',
    );
  });

  it('runs concurrently with the core and citation queries inside fetchMetadata', async () => {
    const { promise: issued, resolve: markIssued } = Promise.withResolvers<void>();
    mockSparqlQuery.mockImplementation(async (q: string) => {
      if (isUnmergedQuery(q)) {
        markIssued();
        return [amenderRow('32026R1743', { eifDate: '2026-08-16', effectCode: 'EV' })];
      }
      if (q.includes('cdm:work_has_resource-type') || q.includes('AS ?datesOfEffect)')) {
        await Promise.race([
          issued,
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error('unmerged-amendments query waited on metadata')),
              200,
            ),
          ),
        ]);
      }
      return fakeConsolidationCellar(q);
    });

    const result = await call({ celex_number: '02016R0679-20160504' });
    expect(result.isError).toBeFalsy();
    expect(noticeOf(result)).toContain('32026R1743 (2026-08-16, in force)');
  });

  it('degrades gracefully on CELLAR failure and discloses that later amendments went unchecked', async () => {
    const timeout = serviceUnavailable('CELLAR SPARQL query timed out after 55000ms', {
      reason: 'sparql_timeout',
    });
    mockSparqlQuery.mockImplementation((q: string) =>
      isUnmergedQuery(q) ? Promise.reject(timeout) : fakeConsolidationCellar(q),
    );

    const result = await call({ celex_number: '02016R0679-20160504' });
    expect(result.isError).toBeFalsy();
    const expected =
      'CELLAR did not answer whether later amending acts remain unmerged in 02016R0679-20160504 (as of 2016-05-04); check eurlex_get_relations on 32016R0679 with relation_types ["amended_by"] or retry.';
    expect(noticeOf(result)).toBe(expected);
    expect(textOf(result)).toContain(
      'CELLAR did not answer whether later amending acts remain unmerged in 02016R0679-20160504 (as of 2016-05-04); check eurlex_get_relations on 32016R0679 with relation_types \\["amended_by"\\] or retry.',
    );
    expect(noticeOf(result)).not.toContain('relation_type ');
  });

  it('propagates a caller cancellation (AbortError) from the unmerged-amendments query', async () => {
    const ctx = createMockContext({ errors: eurlex_get_document.errors });
    mockSparqlQuery.mockImplementation((q: string) =>
      isUnmergedQuery(q)
        ? Promise.reject(new DOMException('The operation was aborted.', 'AbortError'))
        : fakeConsolidationCellar(q),
    );

    const input = eurlex_get_document.input.parse({
      celex_number: '02016R0679-20160504',
      content_mode: 'metadata_only',
    });
    await expect(eurlex_get_document.handler(input, ctx)).rejects.toThrow(/aborted/);
  });
});

type ToolResponse = Awaited<ReturnType<typeof runToolContract>>;
/** Every content[] block joined, as a content[]-only client reads the call. */
const wire = (response: ToolResponse) =>
  response.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
/** The format() block, ahead of the enrichment trailer. */
const formatted = (response: ToolResponse) => (response.content[0] as { text: string }).text;

// --- #230: guidance the notice trailer renders appears once in content[] ---

describe('eurlex_get_document states each piece of notice guidance once in content[] (#230)', () => {
  beforeEach(() => {
    mockSparqlQuery.mockReset();
    mockFetchContent.mockReset();
  });

  /** The trailer's notice blockquote, read back through CommonMark. */
  const trailerNotice = (response: ToolResponse) =>
    readCommonMark(
      (response.content.at(-1) as { text: string }).text
        .split('\n')
        .filter((line) => line.startsWith('>'))
        .join('\n'),
    );
  const quoted = (notice: string) => `⟨blockquote_open⟩\n\n${notice}\n\n⟨blockquote_close⟩`;
  const noticeOf = (response: ToolResponse) =>
    (response.structuredContent as { notice?: string }).notice;
  const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;
  /** Every continuation offset the text names, in either letter case. */
  const continuations = (text: string) =>
    [...text.matchAll(/continue with content_mode="paged" and offset=(\d+)/gi)].map((m) =>
      Number(m[1]),
    );
  const GAZETTE = /Retrieve this national measure from/g;
  const READ_ALONE = /on its own with content_mode="paged"/gi;
  /** Read-each-section guidance: the trailer's wording, or a pointer to a section's own address. */
  const READ_SECTION = /on its own with content_mode="paged"|through its own address/gi;
  const RECOVER = /recover/gi;

  describe('gazette retrieval guidance for an unavailable national measure', () => {
    const CELEX = '72022L2555HUN_202607957';
    const CITATION = {
      journal: 'Magyar Közlöny',
      number: '2026/57',
      pages: '04321',
      publication_date: '2026-05-04',
      notification_date: '2026-05-12',
    };
    const serveMeasure = () => {
      mockSparqlQuery.mockImplementation(async (query: string) =>
        query.includes('measure_national_implementing_name_official_journal')
          ? Object.entries(CITATION).map(([field, value]) => ({
              field: { type: 'literal', value: field },
              value: { type: 'literal', value },
            }))
          : [makeMetaBinding({ celex: CELEX })],
      );
      mockFetchContent.mockResolvedValue({
        content: '',
        contentAvailable: false,
        language: 'EN',
        format: 'html',
        unavailabilityReason: 'no_representation',
      });
    };

    it('characterization: the trailer carries the notice, format() every citation field', async () => {
      serveMeasure();
      const response = await runToolContract(eurlex_get_document, { celex_number: CELEX });
      expect(response.isError).toBeFalsy();
      const notice = noticeOf(response);
      expect(notice).toBe(
        'Retrieve this national measure from Magyar Közlöny using the publication citation returned here. Notification does not establish complete transposition.',
      );
      expect(trailerNotice(response)).toBe(quoted(notice as string));
      const body = formatted(response);
      expect(body).toContain('**National official journal:** Magyar Közlöny');
      expect(body).toContain('**Journal number:** 2026/57');
      expect(body).toContain('**Journal pages:** 04321');
      expect(body).toContain('**Journal publication date:** 2026-05-04');
      expect(body).toContain('**Notification date:** 2026-05-12');
      // The closing line goes on to name the languages the measure is held in (#241).
      expect(body).toContain('*No html body exists for this work in the requested language.');
    });

    it('states the retrieval guidance once, in the trailer', async () => {
      serveMeasure();
      const response = await runToolContract(eurlex_get_document, { celex_number: CELEX });
      expect(count(wire(response), GAZETTE)).toBe(1);
      expect(count(wire(response), /Notification does not establish complete transposition/g)).toBe(
        1,
      );
      expect(formatted(response)).not.toMatch(GAZETTE);
    });

    it('metadata_only: no body was asked for, so no retrieval guidance, and the citation stays', async () => {
      serveMeasure();
      const response = await runToolContract(eurlex_get_document, {
        celex_number: CELEX,
        content_mode: 'metadata_only',
      });
      expect(noticeOf(response)).toBeUndefined();
      expect(count(wire(response), GAZETTE)).toBe(0);
      expect(formatted(response)).toContain('**National official journal:** Magyar Közlöny');
    });
  });

  describe('continuation of a contiguous window', () => {
    const CELEX = '31992L0043';
    const serve = (content: string) => {
      mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: CELEX })]);
      mockFetchContent.mockResolvedValue({
        content,
        contentAvailable: true,
        format: 'html',
        language: 'EN',
      });
    };
    const PAGED = 'Q'.repeat(60_000);

    it.each([0, 25_000])(
      'characterization: a paged window at offset %i keeps its range and counts, the trailer its continuation',
      async (offset) => {
        serve(PAGED);
        const response = await runToolContract(eurlex_get_document, {
          celex_number: CELEX,
          offset,
        });
        const notice = noticeOf(response) as string;
        expect(notice).toBe(
          `For specific articles, use select: { articles: "5,17" }. To find section headings and offsets, use outline: true. Continue with content_mode="paged" and offset=${offset + 25_000}.`,
        );
        expect(trailerNotice(response)).toBe(quoted(notice));
        expect(formatted(response)).toContain(
          `**Body** (paged): characters ${offset}–${offset + 25_000} of 60000 (25000 returned`,
        );
      },
    );

    it.each([0, 25_000])(
      'a paged window at offset %i with more to read: the continuation once, has_more on the Body line',
      async (offset) => {
        serve(PAGED);
        const response = await runToolContract(eurlex_get_document, {
          celex_number: CELEX,
          offset,
        });
        expect(response.structuredContent).toMatchObject({
          has_more: true,
          content_offset: offset,
          content_chars_returned: 25_000,
          content_chars_total: 60_000,
          truncated: true,
        });
        expect(continuations(wire(response))).toEqual([offset + 25_000]);
        expect(continuations(formatted(response))).toEqual([]);
        expect(formatted(response)).toContain(
          `**Body** (paged): characters ${offset}–${offset + 25_000} of 60000 (25000 returned, has_more true).`,
        );
      },
    );

    it.each([
      {
        offset: 50_000,
        range: 'characters 50000–60000 of 60000 (10000 returned, has_more false).',
      },
      { offset: 70_000, range: 'characters 60000–60000 of 60000 (0 returned, has_more false).' },
    ])(
      'the last page and a page past the end (offset $offset) name no continuation',
      async ({ offset, range }) => {
        serve(PAGED);
        const response = await runToolContract(eurlex_get_document, {
          celex_number: CELEX,
          offset,
        });
        expect(response.structuredContent).toMatchObject({ has_more: false });
        expect(noticeOf(response)).toBeUndefined();
        expect(continuations(wire(response))).toEqual([]);
        expect(formatted(response)).toContain(`**Body** (paged): ${range}`);
      },
    );

    it('a full request cut at the cap: the continuation once, the Body line keeps range, counts, and has_more', async () => {
      serve('F'.repeat(125_000));
      const response = await runToolContract(eurlex_get_document, {
        celex_number: CELEX,
        content_mode: 'full',
      });
      const notice = noticeOf(response) as string;
      expect(notice).toBe(
        'For specific articles, use select: { articles: "5,17" }. To find section headings and offsets, use outline: true. Continue with content_mode="paged" and offset=100000.',
      );
      expect(trailerNotice(response)).toBe(quoted(notice));
      expect(continuations(wire(response))).toEqual([100_000]);
      expect(formatted(response)).toContain(
        '**Body** (full request, capped): characters 0–100000 of 125000 (100000 returned, has_more true).',
      );
    });

    it('a full request exactly at the cap names no continuation', async () => {
      serve('F'.repeat(100_000));
      const response = await runToolContract(eurlex_get_document, {
        celex_number: CELEX,
        content_mode: 'full',
      });
      expect(noticeOf(response)).toBeUndefined();
      expect(continuations(wire(response))).toEqual([]);
      expect(formatted(response)).toContain(
        '**Body** (full): full body — 100000 of 100000 characters from offset 0.',
      );
    });
  });

  describe('a structural selection at the body cap', () => {
    const PREFIX = '<p class="oj-doc-ti">REGULATION</p>\n';
    const HEAD =
      '<p class="oj-ti-art">Article 1</p>\n<p class="oj-sti-art">Subject-matter</p>\n<p class="oj-normal">';
    const TAIL = '</p>';
    /** Two articles of 60,000 characters each: selecting both passes the cap. */
    const OVERSIZED = [
      `${PREFIX}${HEAD}${'x'.repeat(60_000)}${TAIL}`,
      '<p class="oj-ti-art">Article 2</p>',
      '<p class="oj-sti-art">Scope</p>',
      `<p class="oj-normal">${'y'.repeat(60_000)}</p>`,
    ].join('\n');
    /** One article that is exactly the cap, which the trailer does not report as cut. */
    const AT_CAP = `${PREFIX}${HEAD}${'x'.repeat(100_000 - HEAD.length - TAIL.length)}${TAIL}`;
    const serve = (content: string, extra: Record<string, unknown> = {}) => {
      mockSparqlQuery.mockImplementation(async (q: string) =>
        isResolutionQuery(q) ? resolutionRows(q) : [makeMetaBinding({ celex: '32016R0679' })],
      );
      mockFetchContent.mockResolvedValue({
        content,
        contentAvailable: true,
        format: 'html',
        language: 'EN',
        ...extra,
      });
    };

    it('characterization: a cut selection discloses the cut in the trailer and keeps its addresses', async () => {
      serve(OVERSIZED);
      const response = await runToolContract(eurlex_get_document, {
        celex_number: '32016R0679',
        select: { articles: '1,2' },
      });
      const notice = noticeOf(response) as string;
      expect(notice).toContain('were cut at the 100000-character body cap');
      expect(trailerNotice(response)).toBe(quoted(notice));
      expect(response.structuredContent).toMatchObject({ truncated: true, has_more: false });
      expect(formatted(response)).toContain(
        '**Body** (paged, selection): 100000 characters from 2 disjoint sections of a',
      );
      expect(formatted(response)).toContain(
        'Section addresses (content_mode "paged", offset/limit):',
      );
    });

    it('a cut selection states its read-each-section guidance once, in the trailer', async () => {
      serve(OVERSIZED);
      const response = await runToolContract(eurlex_get_document, {
        celex_number: '32016R0679',
        select: { articles: '1,2' },
      });
      expect(count(wire(response), READ_ALONE)).toBe(1);
      expect(formatted(response)).not.toMatch(READ_ALONE);
      expect(formatted(response)).not.toMatch(/capped at/i);
    });

    it('a cut that leaves a section out of content names it, its guidance once, in the trailer', async () => {
      serve(
        `${OVERSIZED}\n<p class="oj-ti-art">Article 3</p>\n<p class="oj-sti-art">Definitions</p>\n<p class="oj-normal">z</p>`,
      );
      const response = await runToolContract(eurlex_get_document, {
        celex_number: '32016R0679',
        select: { articles: '1,2,3' },
      });
      expect(response.structuredContent).toMatchObject({
        selection: { sections_in_content: 2 },
      });
      expect(formatted(response).split('\n')).toContain('Located, not in content: Article 3.');
      expect(count(wire(response), READ_SECTION)).toBe(1);
      expect(formatted(response)).not.toMatch(READ_SECTION);
    });

    it('a selection of exactly 100,000 characters is not described as capped', async () => {
      serve(AT_CAP);
      const response = await runToolContract(eurlex_get_document, {
        celex_number: '32016R0679',
        select: { articles: '1' },
      });
      expect(response.structuredContent).toMatchObject({ content_chars_returned: 100_000 });
      expect(response.structuredContent).not.toHaveProperty('truncated');
      expect(noticeOf(response)).toBeUndefined();
      expect(count(wire(response), READ_ALONE)).toBe(0);
      expect(wire(response)).not.toMatch(/capped/i);
    });
  });

  describe('source omissions', () => {
    const PREFIX = '<p class="oj-doc-ti">DIRECTIVE</p>\n';
    const BODY = [
      `${PREFIX}<p class="oj-ti-art">Article 1</p>`,
      '<p class="oj-sti-art">Subject-matter</p>',
      `<p class="oj-normal">${'x'.repeat(60_000)}</p>`,
      '<p class="oj-ti-art">Article 2</p>',
      '<p class="oj-sti-art">Scope</p>',
      `<p class="oj-normal">${'y'.repeat(60_000)}</p>`,
    ].join('\n');
    const serve = () => {
      mockSparqlQuery.mockImplementation(async (q: string) =>
        isResolutionQuery(q) ? resolutionRows(q) : [makeMetaBinding({ celex: '31992L0043' })],
      );
      mockFetchContent.mockResolvedValue({
        content: BODY,
        contentAvailable: true,
        format: 'html',
        language: 'EN',
        contentOmissions: { tables: 31 },
      });
    };
    /** The omission notice reaches the trailer on each of the handler's three notice branches. */
    const VIEWS = [
      { view: 'an outline (plain notice)', args: { outline: true }, next: [] },
      { view: 'a paged window with more to read', args: {}, next: [25_000] },
      { view: 'a selection cut at the cap', args: { select: { articles: '1,2' } }, next: [] },
    ];

    it.each(VIEWS)(
      'characterization: $view keeps the table count in format() and the guidance in the trailer',
      async ({ args }) => {
        serve();
        const response = await runToolContract(eurlex_get_document, {
          celex_number: '31992L0043',
          ...args,
        });
        const notice = noticeOf(response) as string;
        expect(notice).toContain(
          'The source body omits 31 table(s), represented by table placeholders. This count covers the full source, including sections outside this view; pagination does not recover those tables.',
        );
        expect(trailerNotice(response)).toBe(quoted(notice));
        expect(response.structuredContent).toMatchObject({ content_omissions: { tables: 31 } });
        expect(formatted(response)).toContain(
          '**Source omissions:** 31 table(s) are missing from the full source body',
        );
      },
    );

    it.each(VIEWS)(
      '$view: the paging guidance once, beside any continuation',
      async ({ args, next }) => {
        serve();
        const response = await runToolContract(eurlex_get_document, {
          celex_number: '31992L0043',
          ...args,
        });
        expect(count(wire(response), RECOVER)).toBe(1);
        expect(formatted(response)).toContain(
          '**Source omissions:** 31 table(s) are missing from the full source body.',
        );
        expect(formatted(response)).not.toMatch(RECOVER);
        expect(continuations(wire(response))).toEqual(next);
      },
    );

    it.each([
      [
        'images alone (#255)',
        { tables: 0, images: 107 },
        'The Markdown body leaves out 107 embedded image(s), such as formulas and figures, each marked "image not shown" where it stood. This count covers the full source, including sections outside this view; pagination does not recover those images. Consult an alternative representation where available.',
        '**Source omissions:** 107 image(s) of the full source body are not shown.',
      ],
      [
        'tables and images (#255)',
        { tables: 3, images: 2 },
        'The source body omits 3 table(s), represented by table placeholders. The Markdown body leaves out 2 embedded image(s), such as formulas and figures, each marked "image not shown" where it stood. These counts cover the full source, including sections outside this view; pagination does not recover those tables and images. Consult an alternative representation where available.',
        '**Source omissions:** 3 table(s) are missing from the full source body. 2 image(s) of the full source body are not shown.',
      ],
      [
        'tables alone, worded as before',
        { tables: 31 },
        'The source body omits 31 table(s), represented by table placeholders. This count covers the full source, including sections outside this view; pagination does not recover those tables. Consult an alternative representation where available.',
        '**Source omissions:** 31 table(s) are missing from the full source body.',
      ],
    ])('names only what is missing: %s', async (_name, omissions, notice, line) => {
      serve();
      mockFetchContent.mockResolvedValue({
        content: 'ordinary text '.repeat(20),
        contentAvailable: true,
        format: 'markdown',
        language: 'EN',
        headings: [],
        boundaries: [],
        contentOmissions: omissions,
      });
      const response = await runToolContract(eurlex_get_document, {
        celex_number: '31992L0043',
        format: 'markdown',
      });
      expect(
        (response.structuredContent as { content_omissions: unknown }).content_omissions,
      ).toStrictEqual(omissions);
      expect(noticeOf(response)).toBe(notice);
      expect(formatted(response).split('\n')).toContain(line);
      expect(trailerNotice(response)).toBe(quoted(notice));
    });
  });
});

// --- #231: language runs normalizeLanguageCode, whose value table is in the content-service test ---

describe('eurlex_get_document language with surrounding whitespace (#231)', () => {
  beforeEach(() => {
    mockSparqlQuery.mockReset();
    mockFetchContent.mockReset();
  });

  it('serves " fra " as FR, on both surfaces', async () => {
    mockSparqlQuery.mockResolvedValue([makeMetaBinding({ celex: '32008L0120' })]);
    const result = await runToolContract(eurlex_get_document, {
      celex_number: '32008L0120',
      language: ' fra ',
      content_mode: 'metadata_only',
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ language: 'FR' });
    expect(wire(result)).toContain('**Language:** FR');
    const french = '<http://publications.europa.eu/resource/authority/language/FRA>';
    expect(mockSparqlQuery.mock.calls.some((c) => (c[0] as string).includes(french))).toBe(true);
  });

  it('still rejects a whitespace-only language, naming the 24 codes', async () => {
    const message =
      'language must be one of the 24 supported EUR-Lex codes: EN, FR, DE, ES, IT, PL, PT, NL, CS, DA, EL, ET, FI, HU, LT, LV, MT, RO, SK, SL, SV, BG, HR, GA';
    const result = await runToolContract(eurlex_get_document, {
      celex_number: '32008L0120',
      language: '   ',
      content_mode: 'metadata_only',
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidParams,
        message: `Input validation error: Invalid arguments for tool eurlex_get_document: language: ${message}`,
      },
    });
    expect(wire(result)).toContain(`language: ${message}`);
    expect(mockSparqlQuery).not.toHaveBeenCalled();
  });
});

// --- The selection Body line counts what content holds; outline guidance once ---

describe('eurlex_get_document selection Body line after a cap cut, and outline guidance', () => {
  beforeEach(() => {
    mockSparqlQuery.mockReset();
    mockFetchContent.mockReset();
  });

  const bodyLine = (response: ToolResponse) =>
    formatted(response)
      .split('\n')
      .find((line) => line.startsWith('**Body**')) as string;
  const serve = (content: string) => {
    mockSparqlQuery.mockImplementation(async (q: string) =>
      isResolutionQuery(q) ? resolutionRows(q) : [makeMetaBinding({ celex: '32016R0679' })],
    );
    mockFetchContent.mockResolvedValue({
      content,
      contentAvailable: true,
      format: 'html',
      language: 'EN',
    });
  };
  const call = async (content: string, args: Record<string, unknown>) => {
    serve(content);
    const response = await runToolContract(eurlex_get_document, {
      celex_number: '32016R0679',
      ...args,
    });
    expect(response.isError).toBeFalsy();
    return { response, result: eurlex_get_document.output.parse(response.structuredContent) };
  };

  const PREFIX = '<p class="oj-doc-ti">REGULATION</p>\n';
  /** An article whose span, trimmed as the selection join trims it, is `chars` characters. */
  const article = (n: number, chars: number) => {
    const head = `<p class="oj-ti-art">Article ${n}</p>\n<p class="oj-sti-art">Heading ${n}</p>\n<p class="oj-normal">`;
    const tail = '</p>';
    return `${head}${'x'.repeat(chars - head.length - tail.length)}${tail}`;
  };
  const chapter = (roman: string) =>
    `<p class="oj-ti-grseq">CHAPTER ${roman}</p>\n<p class="oj-ti-grseq">Provisions ${roman}</p>`;
  const NOT_CONTIGUOUS =
    '— not a contiguous window, so there is no continuation offset (has_more false).';

  describe('which selected sections content holds', () => {
    it('characterization: an uncut selection counts every section and carries no sections_in_content', async () => {
      const body = [PREFIX + article(1, 500), article(2, 500)].join('\n');
      const { response, result } = await call(body, { select: { articles: '1,2' } });

      expect(result.selection).toEqual({
        requested: ['Article 1', 'Article 2'],
        matched: ['Article 1', 'Article 2'],
        missed: [],
      });
      expect(bodyLine(response)).toBe(
        `**Body** (paged, selection): 1002 characters from 2 disjoint sections of a ${body.length}-character body ${NOT_CONTIGUOUS}`,
      );
    });

    it('characterization: a selection of exactly the cap is not cut, so every section counts', async () => {
      const body = PREFIX + article(1, 100_000);
      const { response, result } = await call(body, { select: { articles: '1' } });

      expect(result.content_chars_returned).toBe(100_000);
      expect(result.selection).not.toHaveProperty('sections_in_content');
      expect(bodyLine(response)).toBe(
        `**Body** (paged, selection): 100000 characters from 1 disjoint section of a ${body.length}-character body ${NOT_CONTIGUOUS}`,
      );
    });

    it('a cut that leaves a later section wholly out counts only the sections content holds, on both surfaces', async () => {
      const body = [PREFIX + article(1, 60_000), article(2, 60_000), article(3, 1_000)].join('\n');
      const { response, result } = await call(body, { select: { articles: '1,2,3' } });

      expect(result.content_chars_returned).toBe(100_000);
      expect(result.content).not.toContain('Article 3');
      expect(result.selected_sections?.map((s) => s.label)).toEqual([
        'Article 1',
        'Article 2',
        'Article 3',
      ]);
      expect(bodyLine(response)).toBe(
        `**Body** (paged, selection): 100000 characters from 2 disjoint sections of a ${body.length}-character body (content holds text of the first 2 of the 3 selected_sections) ${NOT_CONTIGUOUS}`,
      );
      expect(result.selection?.sections_in_content).toBe(2);
    });

    it('a cut landing exactly where the next section would start leaves that section out', async () => {
      // Article 1 (99,998) plus the blank-line separator fill the cap exactly.
      const body = [PREFIX + article(1, 99_998), article(2, 1_000)].join('\n');
      const { response, result } = await call(body, { select: { articles: '1,2' } });

      expect(result.content?.endsWith('</p>\n\n')).toBe(true);
      expect(bodyLine(response)).toBe(
        `**Body** (paged, selection): 100000 characters from 1 disjoint section of a ${body.length}-character body (content holds text of the first 1 of the 2 selected_sections) ${NOT_CONTIGUOUS}`,
      );
      expect(result.selection?.sections_in_content).toBe(1);
    });

    it('a cut one character past that edge holds the next section’s first character, so it counts', async () => {
      const body = [PREFIX + article(1, 99_997), article(2, 1_000)].join('\n');
      const { response, result } = await call(body, { select: { articles: '1,2' } });

      expect(result.content?.endsWith('</p>\n\n<')).toBe(true);
      expect(bodyLine(response)).toBe(
        `**Body** (paged, selection): 100000 characters from 2 disjoint sections of a ${body.length}-character body (content holds text of the first 2 of the 2 selected_sections) ${NOT_CONTIGUOUS}`,
      );
      expect(result.selection?.sections_in_content).toBe(2);
    });

    it('a nested section the cut falls before is out of content, with the chapter after it', async () => {
      const body = [
        chapter('I'),
        article(1, 120_000),
        article(2, 1_000),
        chapter('II'),
        article(3, 1_000),
      ].join('\n');
      const { response, result } = await call(body, {
        select: { chapters: 'I,II', articles: '2' },
      });

      expect(result.selected_sections?.map((s) => s.label)).toEqual([
        'CHAPTER I',
        'Article 2',
        'CHAPTER II',
      ]);
      expect(result.content).not.toContain('Article 2');
      expect(bodyLine(response)).toBe(
        `**Body** (paged, selection): 100000 characters from 1 disjoint section of a ${body.length}-character body (content holds text of the first 1 of the 3 selected_sections) ${NOT_CONTIGUOUS}`,
      );
      expect(result.selection?.sections_in_content).toBe(1);
    });

    it('a nested section the cut falls inside is in content, inside its enclosing chapter', async () => {
      const body = [
        chapter('I'),
        article(1, 60_000),
        article(2, 60_000),
        chapter('II'),
        article(3, 1_000),
      ].join('\n');
      const { response, result } = await call(body, {
        select: { chapters: 'I,II', articles: '2' },
      });

      expect(result.content).toContain('Article 2');
      expect(result.content).not.toContain('CHAPTER II');
      expect(bodyLine(response)).toBe(
        `**Body** (paged, selection): 100000 characters from 1 disjoint section (1 nested section carried inside it) of a ${body.length}-character body (content holds text of the first 2 of the 3 selected_sections) ${NOT_CONTIGUOUS}`,
      );
      expect(result.selection?.sections_in_content).toBe(2);
    });
  });

  describe('the Returned line names only the sections content holds', () => {
    /** Every format() line that names matched sections. */
    const matchedLines = (response: ToolResponse) =>
      formatted(response)
        .split('\n')
        .filter((line) => line.startsWith('Returned: ') || line.startsWith('Located, '));

    it('characterization: an uncut selection returns every matched section', async () => {
      const body = [PREFIX + article(1, 500), article(2, 500)].join('\n');
      const { response } = await call(body, { select: { articles: '1,2' } });

      expect(matchedLines(response)).toEqual(['Returned: Article 1, Article 2.']);
    });

    it('characterization: a cut inside the last section leaves every matched section returned', async () => {
      const body = [PREFIX + article(1, 60_000), article(2, 60_000)].join('\n');
      const { response, result } = await call(body, { select: { articles: '1,2' } });

      expect(result.selection?.sections_in_content).toBe(2);
      expect(matchedLines(response)).toEqual(['Returned: Article 1, Article 2.']);
    });

    it('characterization: an uncut selection lists a section requested twice twice', async () => {
      const body = [PREFIX + article(1, 500), article(2, 500)].join('\n');
      const { response, result } = await call(body, { select: { articles: '1,1,2' } });

      expect(result.selection?.matched).toEqual(['Article 1', 'Article 1', 'Article 2']);
      expect(result.selection).not.toHaveProperty('sections_in_content');
      expect(matchedLines(response)).toEqual(['Returned: Article 1, Article 1, Article 2.']);
      expect(formatted(response)).not.toContain('Matched: ');
    });

    it('characterization: a cut inside the middle of three chapters returns the first two', async () => {
      // The shape of GDPR chapters III, IV, and V: the cap falls inside CHAPTER IV.
      const body = [
        chapter('III'),
        article(12, 40_000),
        chapter('IV'),
        article(24, 70_000),
        chapter('V'),
        article(44, 10_000),
      ].join('\n');
      const { response, result } = await call(body, { select: { chapters: 'III,IV,V' } });

      expect(result.selection?.sections_in_content).toBe(2);
      expect(result.content).not.toContain('CHAPTER V');
      expect(matchedLines(response)).toEqual([
        'Returned: CHAPTER III, CHAPTER IV.',
        'Located, not in content: CHAPTER V.',
      ]);
    });

    it.each([
      ['the later one requested twice', '2,3,3'],
      ['the earlier one requested twice', '2,2,3'],
    ])(
      'two judgment sections sharing a heading text, %s, split exactly where the cut falls',
      async (_label, headings) => {
        // A judgment numbers its headings by position, so two of them can read alike.
        const heading = (text: string) => `<p class="title-grseq-2">${text}</p>`;
        const point = (n: number, chars: number) =>
          `<p class="normal">${n} ${'x'.repeat(chars)}</p>`;
        const body = [
          heading('Legal context'),
          point(1, 1_000),
          heading('Questions'),
          point(2, 60_000),
          point(3, 60_000),
          heading('Questions'),
          point(4, 1_000),
          heading('Costs'),
          point(5, 1_000),
        ].join('\n');
        const { response, result } = await call(body, {
          celex_number: '62099CJ0001',
          select: { headings },
        });

        expect(result.selection?.matched).toEqual(['Questions', 'Questions', 'Questions']);
        expect(result.selected_sections?.map((s) => s.label)).toEqual(['Questions', 'Questions']);
        expect(result.selection?.sections_in_content).toBe(1);
        expect(result.content).not.toContain('4 x');
        expect(bodyLine(response)).toContain(
          '(content holds text of the first 1 of the 2 selected_sections)',
        );
        expect(matchedLines(response)).toEqual([
          'Returned: Questions.',
          'Located, not in content: Questions.',
        ]);
        expect(formatted(response).split('\n')).toContain(
          'Matched: Questions, Questions, Questions.',
        );
      },
    );

    it('a cut that leaves a section out names it as located, not in content', async () => {
      const body = [PREFIX + article(1, 60_000), article(2, 60_000), article(3, 1_000)].join('\n');
      const { response, result } = await call(body, { select: { articles: '1,2,3' } });

      expect(result.selection?.matched).toEqual(['Article 1', 'Article 2', 'Article 3']);
      expect(matchedLines(response)).toEqual([
        'Returned: Article 1, Article 2.',
        'Located, not in content: Article 3.',
      ]);
    });

    it('a nested section and the chapter after the cut are both located, not in content', async () => {
      const body = [
        chapter('I'),
        article(1, 120_000),
        article(2, 1_000),
        chapter('II'),
        article(3, 1_000),
      ].join('\n');
      const { response, result } = await call(body, {
        select: { chapters: 'I,II', articles: '2' },
      });

      expect(result.selection?.matched).toEqual(['CHAPTER I', 'Article 2', 'CHAPTER II']);
      expect(matchedLines(response)).toEqual([
        'Returned: CHAPTER I.',
        'Located, not in content: Article 2, CHAPTER II.',
      ]);
    });

    it('a section requested twice before the cut is listed once, as selected_sections lists it', async () => {
      const body = [PREFIX + article(1, 60_000), article(2, 60_000), article(3, 1_000)].join('\n');
      const { response, result } = await call(body, { select: { articles: '1,1,2,3' } });

      expect(result.selection?.matched).toEqual([
        'Article 1',
        'Article 1',
        'Article 2',
        'Article 3',
      ]);
      expect(result.selection?.sections_in_content).toBe(2);
      expect(matchedLines(response)).toEqual([
        'Returned: Article 1, Article 2.',
        'Located, not in content: Article 3.',
      ]);
      // content[] carries selection.matched whole, as structuredContent does.
      expect(formatted(response).split('\n')).toContain(
        'Matched: Article 1, Article 1, Article 2, Article 3.',
      );
    });
  });

  describe('outline paging guidance', () => {
    const PAGING = /by paging with its offset/gi;

    it('states how to read an outlined section once', async () => {
      const body = [chapter('I'), article(1, 500), article(2, 500)].join('\n');
      const { response, result } = await call(body, { outline: true });

      expect(result.outline?.map((h) => h.label)).toEqual(['CHAPTER I', 'Article 1', 'Article 2']);
      expect(wire(response).match(PAGING)).toHaveLength(1);
      expect(formatted(response)).toContain(
        '**Outline** — 3 sections detected. Read one by paging with its offset (content_mode "paged", offset=…):',
      );
      expect(bodyLine(response)).toBe(
        `**Body** (paged, outline): structure only — 3 headings indexed over a ${body.length}-character body, 0 body characters returned.`,
      );
    });

    it('an empty outline offers no section to page to', async () => {
      const body = '<p>JUDGMENT OF THE COURT</p>\n<p>The action is dismissed.</p>';
      const { response, result } = await call(body, { outline: true });

      expect(result.outline).toEqual([]);
      expect(wire(response).match(PAGING)).toBeNull();
      expect(formatted(response)).toContain('*No act structure detected in the');
      expect(bodyLine(response)).toBe(
        `**Body** (paged, outline): structure only — 0 headings indexed over a ${body.length}-character body, 0 body characters returned.`,
      );
    });
  });

  describe('Formex DELETED notices, XML annexes, and duplicate select notices (#269, #273, #276)', () => {
    const serveBody = (
      celex: string,
      content: string,
      format: 'html' | 'markdown' | 'xml',
      language = 'EN',
    ) => {
      mockSparqlQuery.mockImplementation(async (q: string) =>
        isResolutionQuery(q)
          ? resolutionRows(q)
          : isConsolidationLookup(q)
            ? [{ requested: { type: 'uri', value: `${CELLAR}${celex}` } }]
            : [makeMetaBinding({ celex })],
      );
      mockFetchContent.mockResolvedValue({
        content,
        contentAvailable: true,
        format,
        language,
      });
    };
    const run = async (celex: string, args: Record<string, unknown>) => {
      const response = await runToolContract(eurlex_get_document, { celex_number: celex, ...args });
      expect(response.isError).toBeFalsy();
      const text = response.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
      const { notice } = response.structuredContent as { notice?: string };
      return { result: eurlex_get_document.output.parse(response.structuredContent), text, notice };
    };

    const DELETED_XML = [
      '<CONS.ACT><CONS.DOC><ENACTING.TERMS>',
      '<DIVISION><TITLE><TI><P>CHAPTER I</P></TI><STI><P>PROVISIONS</P></STI></TITLE>',
      '<ARTICLE IDENTIFIER="027"><TI.ART>Article 27</TI.ART><ALINEA>Live 27.</ALINEA>',
      '<?CLG.MDFO ID="O1" IDREF="C1" ACTION="DELETED" ACTIVE.DOC="32024L0790"?>',
      '<PARAG><ALINEA>Deleted para 1.</ALINEA></PARAG>',
      '<?CLG.MDFC ID="C1" IDREF="O1"?>',
      '<?CLG.MDFO ID="O2" IDREF="C2" ACTION="DELETED" ACTIVE.DOC="32024L0790"?>',
      '<PARAG><ALINEA>Deleted para 2.</ALINEA></PARAG>',
      '<?CLG.MDFC ID="C2" IDREF="O2"?>',
      '</ARTICLE>',
      '<ARTICLE IDENTIFIER="058"><TI.ART>Article 58</TI.ART><ALINEA>Live 58.</ALINEA></ARTICLE>',
      '<?CLG.MDFO ID="O3" IDREF="C3" ACTION="DELETED" ACTIVE.DOC="32019L2177"?>',
      '<ARTICLE IDENTIFIER="059"><TI.ART>Article 59</TI.ART><ALINEA>Deleted 59.</ALINEA></ARTICLE>',
      '<?CLG.MDFC ID="C3" IDREF="O3"?>',
      '</DIVISION>',
      '</ENACTING.TERMS></CONS.DOC></CONS.ACT>',
    ].join('');

    it('keeps Formex deletion notices when visible text in an excerpt was deleted', async () => {
      serveBody('02014L0065-20260606', DELETED_XML, 'xml');
      const { result, text, notice } = await run('02014L0065-20260606', {
        format: 'xml',
        find: 'deleted para',
      });
      expect(result.matches_total).toBe(2);
      expect(result.matches?.[0]).toMatchObject({
        offset: DELETED_XML.indexOf('Deleted para'),
        section: 'Article 27',
        excerpt: expect.stringContaining('Deleted para 1. Deleted para 2.'),
      });
      expect(text).toContain('Deleted para 1.');
      expect(notice).toContain('32024L0790');
      expect(text).toContain('32024L0790');
    });

    it('#269: fires deletion notice on select and paged/full windows overlapping DELETED spans, naming each ACTIVE.DOC once, and stays silent on clean slices', async () => {
      serveBody('02014L0065-20260606', DELETED_XML, 'xml');

      // Article 27 contains two DELETED spans from 32024L0790 -> named once on both surfaces.
      const art27 = await run('02014L0065-20260606', { format: 'xml', select: { articles: '27' } });
      expect(art27.notice).toContain('32024L0790');
      expect(art27.notice?.match(/32024L0790/g)).toHaveLength(1);
      expect(art27.text).toContain('32024L0790');

      // Article 58 stops before O3 (32019L2177) -> no deletion notice!
      const art58 = await run('02014L0065-20260606', { format: 'xml', select: { articles: '58' } });
      expect(art58.notice).toBeUndefined();
      expect(art58.result.content).not.toContain('Article 59');

      // Article 59 is deleted -> missed, no deletion notice.
      const art59 = await run('02014L0065-20260606', { format: 'xml', select: { articles: '59' } });
      expect(art59.result.selection?.missed).toEqual(['Article 59']);
      expect(art59.notice).toBeUndefined();

      // Paged window overlapping O3 fires notice naming 32019L2177.
      const o3 = DELETED_XML.indexOf('<?CLG.MDFO ID="O3"');
      const paged = await run('02014L0065-20260606', {
        format: 'xml',
        offset: o3 - 10,
        limit: 200,
      });
      expect(paged.notice).toContain('32019L2177');
      expect(paged.notice).not.toContain('32024L0790');
      expect(paged.text).toContain('32019L2177');

      // Full mode overlaps both 32024L0790 and 32019L2177.
      const fullRes = await run('02014L0065-20260606', { format: 'xml', content_mode: 'full' });
      expect(fullRes.notice).toContain('32024L0790');
      expect(fullRes.notice).toContain('32019L2177');

      // Outline returns no body text -> no deletion notice.
      const outlineRes = await run('02014L0065-20260606', { format: 'xml', outline: true });
      expect(outlineRes.notice).toBeUndefined();
      expect(outlineRes.result.outline?.map((h) => h.label)).toEqual([
        'CHAPTER I',
        'Article 27',
        'Article 58',
      ]);

      // Paged window ending right at o3 (exclusive) has zero overlap -> only continuation notice, no deletion notice.
      const art58Start = DELETED_XML.indexOf('<ARTICLE IDENTIFIER="058">');
      const beforeO3 = await run('02014L0065-20260606', {
        format: 'xml',
        offset: art58Start,
        limit: o3 - art58Start,
      });
      expect(beforeO3.notice).toContain(`offset=${o3}`);
      expect(beforeO3.notice).not.toContain('DELETED');
      expect(beforeO3.notice).not.toContain('32019L2177');
      // One byte past o3 overlaps the DELETED span -> composes continuation + deletion notice.
      const intoO3 = await run('02014L0065-20260606', {
        format: 'xml',
        offset: art58Start,
        limit: o3 - art58Start + 1,
      });
      expect(intoO3.notice).toContain('32019L2177');
      expect(intoO3.notice).toContain(`offset=${o3 + 1}`);

      // DELETED span omitting ACTIVE.DOC still discloses deletion cleanly; REPLACED/INSERTED stay silent.
      const noDocXml = [
        '<CONS.ACT><CONS.DOC><ENACTING.TERMS>',
        '<ARTICLE IDENTIFIER="001"><TI.ART>Article 1</TI.ART>',
        '<?CLG.MDFO ID="R1" IDREF="CR1" ACTION="REPLACED" ACTIVE.DOC="32024L0001"?><ALINEA>Live replaced.</ALINEA><?CLG.MDFC ID="CR1" IDREF="R1"?>',
        '</ARTICLE>',
        '<ARTICLE IDENTIFIER="002"><TI.ART>Article 2</TI.ART><ALINEA>Live 2.</ALINEA>',
        '<?CLG.MDFO ID="D1" IDREF="CD1" ACTION="DELETED"?><PARAG><ALINEA>Deleted no doc.</ALINEA></PARAG><?CLG.MDFC ID="CD1" IDREF="D1"?>',
        '</ARTICLE>',
        '</ENACTING.TERMS></CONS.DOC></CONS.ACT>',
      ].join('');
      serveBody('02014L0065-20260606', noDocXml, 'xml');
      const repOnly = await run('02014L0065-20260606', {
        format: 'xml',
        select: { articles: '1' },
      });
      expect(repOnly.notice).toBeUndefined();
      const delNoDoc = await run('02014L0065-20260606', {
        format: 'xml',
        select: { articles: '2' },
      });
      expect(delNoDoc.notice).toContain('CLG.MDFO ACTION="DELETED"');
      expect(delNoDoc.notice).not.toContain('(by ');
      expect(delNoDoc.text).toContain('CLG.MDFO ACTION="DELETED"');

      // Capped select omits deletion notice when the DELETED span falls past the 100k cap.
      const cappedXml = [
        '<CONS.ACT><CONS.DOC><ENACTING.TERMS>',
        `<ARTICLE IDENTIFIER="001"><TI.ART>Article 1</TI.ART><ALINEA>${'a'.repeat(105_000)}</ALINEA>`,
        '<?CLG.MDFO ID="D2" IDREF="CD2" ACTION="DELETED" ACTIVE.DOC="32024L9999"?><PARAG><ALINEA>Late deleted.</ALINEA></PARAG><?CLG.MDFC ID="CD2" IDREF="D2"?>',
        '</ARTICLE></ENACTING.TERMS></CONS.DOC></CONS.ACT>',
      ].join('');
      serveBody('02014L0065-20260606', cappedXml, 'xml');
      const capped = await run('02014L0065-20260606', { format: 'xml', select: { articles: '1' } });
      expect(capped.notice).toContain('100000-character body cap');
      expect(capped.notice).not.toContain('32024L9999');
    });

    it('#276: emits duplicate-heading notice on both surfaces (escaped in content[]), handles untitled matches, deduplicates "1,1", works across kinds, composes with truncation, and stays silent on single matches', async () => {
      const md = [
        'CHAPTER 1',
        'THE CUSTOMS UNION',
        'Article 1',
        'First article.',
        'CHAPTER 1',
        'WORKERS *AND* [STAFF]',
        'Article 1',
        'Second article.',
        'CHAPTER 1',
        'GENERAL PROVISIONS',
        'CHAPTER 1',
        'RULES ON COMPETITION',
        'CHAPTER 1',
        'ECONOMIC POLICY',
        'CHAPTER 1',
        'DEVELOPMENT COOPERATION',
        'CHAPTER I',
        'THE EUROPEAN SYSTEM OF CENTRAL BANKS',
        'ANNEX I',
        'First annex I.',
        'ANNEX I',
        'Second annex I.',
      ].join('\n\n');
      serveBody('12016E/TXT', md, 'markdown');

      const ch = await run('12016E/TXT', { format: 'markdown', select: { chapters: '1,1' } });
      expect(ch.result.selection).toEqual({
        requested: ['CHAPTER 1', 'CHAPTER 1'],
        matched: ['CHAPTER 1', 'CHAPTER 1'],
        missed: [],
      });
      expect(ch.notice).toContain('CHAPTER 1 matches 7 headings');
      expect(ch.notice?.match(/CHAPTER 1 matches 7 headings/g)).toHaveLength(1);
      expect(ch.notice).toContain(
        `"WORKERS *AND* [STAFF]" (offset ${md.indexOf('CHAPTER 1\n\nWORKERS')})`,
      );
      expect(ch.notice).toContain(
        `"RULES ON COMPETITION" (offset ${md.indexOf('CHAPTER 1\n\nRULES')})`,
      );
      expect(ch.notice).toContain('and 1 more');
      expect(ch.notice).toContain('outline: true');
      // Escaped in content[] blockquote.
      expect(ch.text).toContain('\\*AND\\*');
      expect(ch.text).toContain('\\[STAFF\\]');

      // Untitled articles format by offset alone; duplicate annexes also report ambiguity.
      const artAndAnnex = await run('12016E/TXT', {
        format: 'markdown',
        select: { articles: '1', annexes: 'I' },
      });
      expect(artAndAnnex.notice).toContain('Article 1 matches 2 headings');
      expect(artAndAnnex.notice).toContain(`offset ${md.lastIndexOf('Article 1')}`);
      expect(artAndAnnex.notice).toContain('ANNEX I matches 2 headings');
      expect(artAndAnnex.notice).not.toContain('undefined');

      // Single-match control emits no duplicate notice.
      const single = 'CHAPTER I\n\nONLY CHAPTER\n\nArticle 17\n\nRight to erasure.';
      serveBody('32016R0679', single, 'markdown');
      const ok = await run('32016R0679', {
        format: 'markdown',
        select: { chapters: 'I', articles: '17' },
      });
      expect(ok.notice).toBeUndefined();
    });
  });

  // --- #295: consolidated version partial SPARQL replicas ---

  describe('consolidated version partial SPARQL replicas (#295)', () => {
    const literal = (value: string) => ({ type: 'literal', value });
    const uri = (value: string) => ({ type: 'uri', value });
    const PARTIAL_ROLES_CURRENT = roles(
      'consolidation',
      'core',
      'citation',
      'agents',
      'legal_basis',
      'eurovoc',
      'procedures',
      'date_amendments',
      'unmerged_amendments',
    );
    const PARTIAL_ROLES_UNLINKED = roles(
      'consolidation',
      'core',
      'citation',
      'agents',
      'legal_basis',
      'eurovoc',
      'procedures',
      'date_amendments',
    );

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-12-27T12:00:00Z'));
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const sent = () => mockSparqlQuery.mock.calls.map((c) => c[0] as string);
    const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
      result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

    it('resolve "current_consolidated" on 32023R1542 serves partial 02023R1542-20261111 with full metadata in 9 queries (no second resolveCelexWorks)', async () => {
      mockSparqlQuery.mockImplementation(fakeConsolidationCellar);
      const response = await runToolContract(eurlex_get_document, {
        celex_number: '32023R1542',
        resolve: 'current_consolidated',
        content_mode: 'metadata_only',
      });

      expect(response.isError).toBeFalsy();
      const structured = eurlex_get_document.output.parse(response.structuredContent);
      expect(structured).toMatchObject({
        celex_number: '02023R1542-20261111',
        requested_celex: '32023R1542',
        work_uri: WORK.batteriesPartialCons,
        base_act_celex: '32023R1542',
        date: '2026-11-11',
        resource_type: 'Consolidated Text',
        eli: 'http://data.europa.eu/eli/reg/2023/1542/2026-11-11',
        in_force: true,
        is_superseded: false,
        current_consolidated_celex: '02023R1542-20261111',
        consolidated_as_of: '2026-11-11',
        oj_reference: 'OJ L 191, 28.7.2023, p. 1–117',
      });
      const text = textOf(response);
      expect(text).toContain('## 02023R1542-20261111');
      expect(text).toContain('**Date:** 2026-11-11');
      expect(text).toContain('**Type:** Consolidated Text');
      expect(text).toContain('**ELI:** http://data.europa.eu/eli/reg/2023/1542/2026-11-11');
      expect(text).toContain('**Base act:** 32023R1542');
      // One findConsolidation + 8 metadata queries = 9 queries total; ZERO resolution query.
      expect(queryRoles(sent())).toEqual(PARTIAL_ROLES_CURRENT);
    });

    it('fetches partial 02023R1542-20261111 and percent-encoded 02014D0029(01)-20170822 directly by celex_number without re-resolving', async () => {
      mockSparqlQuery.mockImplementation(fakeConsolidationCellar);
      const batteries = await runToolContract(eurlex_get_document, {
        celex_number: '02023R1542-20261111',
        content_mode: 'metadata_only',
      });
      expect(batteries.isError).toBeFalsy();
      expect(eurlex_get_document.output.parse(batteries.structuredContent)).toMatchObject({
        celex_number: '02023R1542-20261111',
        work_uri: WORK.batteriesPartialCons,
        base_act_celex: '32023R1542',
        date: '2026-11-11',
        resource_type: 'Consolidated Text',
        eli: 'http://data.europa.eu/eli/reg/2023/1542/2026-11-11',
        is_superseded: false,
      });
      expect(queryRoles(sent())).toEqual(PARTIAL_ROLES_CURRENT);

      mockSparqlQuery.mockClear();
      const ecb = await runToolContract(eurlex_get_document, {
        celex_number: '02014D0029(01)-20170822',
        content_mode: 'metadata_only',
      });
      expect(ecb.isError).toBeFalsy();
      expect(eurlex_get_document.output.parse(ecb.structuredContent)).toMatchObject({
        celex_number: '02014D0029(01)-20170822',
        work_uri: WORK.ecbSupervisoryPartialCons,
        base_act_celex: '32014D0029(01)',
        date: '2017-08-22',
        resource_type: 'Consolidated Text',
        eli: 'http://data.europa.eu/eli/dec/2014/477/2017-08-22',
        in_force: false,
      });
      expect(queryRoles(sent())).toEqual(PARTIAL_ROLES_CURRENT);
    });

    it('fetches an unlinked partial consolidated replica by celex_number and keeps future-dated partial versions pending', async () => {
      mockSparqlQuery.mockImplementation(fakeConsolidationCellar);
      const unlinked = await runToolContract(eurlex_get_document, {
        celex_number: '02097R9997-20260101',
        content_mode: 'metadata_only',
      });
      expect(unlinked.isError).toBeFalsy();
      const unlinkedOut = eurlex_get_document.output.parse(unlinked.structuredContent);
      expect(unlinkedOut).toMatchObject({
        celex_number: '02097R9997-20260101',
        work_uri: WORK.unlinkedPartialCons,
        date: '2026-01-01',
        resource_type: 'Consolidated Text',
        eli: 'http://data.europa.eu/eli/reg/2097/9997/2026-01-01',
      });
      expect(unlinkedOut).not.toHaveProperty('base_act_celex');
      expect(queryRoles(sent())).toEqual(PARTIAL_ROLES_UNLINKED);

      mockSparqlQuery.mockClear();
      const pending = await runToolContract(eurlex_get_document, {
        celex_number: '32019R2072',
        resolve: 'current_consolidated',
        content_mode: 'metadata_only',
      });
      expect(pending.isError).toBeFalsy();
      expect(pending.structuredContent).toMatchObject({
        celex_number: '32019R2072',
        notice:
          'No consolidated version of 32019R2072 is in effect yet (02019R2072-20301202 applies from 2030-12-02), so resolve "current_consolidated" served the base act.',
      });
    });

    it('fetches a partial consolidated replica by eli_uri and by bare work_uri without a second resolveCelexWorks', async () => {
      mockSparqlQuery.mockImplementation(async (q: string) => {
        if (q.includes('cdm:resource_legal_eli') && q.includes('reg/2023/1542/2026-11-11')) {
          if (
            q.includes(
              '<http://www.w3.org/2002/07/owl#sameAs> <http://publications.europa.eu/resource/eli/reg/2023/1542/2026-11-11>',
            ) &&
            q.includes('cdm:act_consolidated_date')
          ) {
            return [
              {
                work: uri(WORK.batteriesPartialCons),
                celexNumber: literal('02023R1542-20261111'),
                consDate: literal('2026-11-11'),
                baseInForce: literal('1'),
              },
            ];
          }
          return [];
        }
        if (q.includes('AS ?celexCount') && q.includes(`<${WORK.batteriesPartialCons}>`)) {
          const readsCons =
            q.includes('cdm:act_consolidated_date') &&
            q.includes('AS ?celexAlias)') &&
            q.includes('AS ?consDate)');
          return [
            {
              celexCount: literal('0'),
              ...(readsCons
                ? {
                    celexAlias: literal(
                      'http://publications.europa.eu/resource/celex/02023R1542-20261111',
                    ),
                    consDate: literal('2026-11-11'),
                  }
                : {}),
            },
          ];
        }
        return fakeConsolidationCellar(q);
      });

      const byEli = await runToolContract(eurlex_get_document, {
        eli_uri: 'http://data.europa.eu/eli/reg/2023/1542/2026-11-11',
        content_mode: 'metadata_only',
      });
      expect(byEli.isError).toBeFalsy();
      expect(eurlex_get_document.output.parse(byEli.structuredContent)).toMatchObject({
        celex_number: '02023R1542-20261111',
        work_uri: WORK.batteriesPartialCons,
        base_act_celex: '32023R1542',
        date: '2026-11-11',
        resource_type: 'Consolidated Text',
        eli: 'http://data.europa.eu/eli/reg/2023/1542/2026-11-11',
      });
      expect(sent().filter(isResolutionQuery)).toEqual([]);

      mockSparqlQuery.mockClear();
      const byWork = await runToolContract(eurlex_get_document, {
        work_uri: WORK.batteriesPartialCons,
        content_mode: 'metadata_only',
      });
      expect(byWork.isError).toBeFalsy();
      expect(eurlex_get_document.output.parse(byWork.structuredContent)).toMatchObject({
        celex_number: '02023R1542-20261111',
        work_uri: WORK.batteriesPartialCons,
        base_act_celex: '32023R1542',
        date: '2026-11-11',
        resource_type: 'Consolidated Text',
      });
      expect(queryRoles(sent())).toEqual(roles('work_dereference', ...PARTIAL_ROLES_CURRENT));
    });

    it('resolve "current_consolidated" miss recovery reuses held.current.workUri without a resolveCelexWorks query', async () => {
      mockSparqlQuery.mockImplementation(async (q: string) => {
        if (q.includes('VALUES ?baseCelex')) {
          return [
            {
              baseCelex: literal('32023R1542'),
              baseWorkUri: literal(WORK.batteries),
              carriesCore: literal('1'),
              current: literal(`2026-11-11|02023R1542-20261111|${WORK.batteriesPartialCons}`),
              inEffect: literal(''),
            },
          ];
        }
        return fakeConsolidationCellar(q);
      });

      const response = await runToolContract(eurlex_get_document, {
        celex_number: '02023R1542-20200101',
        resolve: 'current_consolidated',
        content_mode: 'metadata_only',
      });
      expect(response.isError).toBeFalsy();
      expect(eurlex_get_document.output.parse(response.structuredContent)).toMatchObject({
        celex_number: '02023R1542-20261111',
        requested_celex: '02023R1542-20200101',
        work_uri: WORK.batteriesPartialCons,
        base_act_celex: '32023R1542',
        date: '2026-11-11',
        resource_type: 'Consolidated Text',
      });
      expect(sent().filter(isResolutionQuery)).toEqual([]);
    });
  });
});

// --- #300: truncation guidance tailored by served CELEX family ---

describe('eurlex_get_document truncation guidance by served CELEX family (#300)', () => {
  beforeEach(() => {
    mockSparqlQuery.mockReset();
    mockFetchContent.mockReset();
    mockFetchIdentifiersNotice.mockReset();
    mockFetchIdentifiersNotice.mockResolvedValue({ kind: 'not_found' });
    mockFetchIdentifiersNoticeByWorkUri.mockReset();
    mockFetchIdentifiersNoticeByWorkUri.mockResolvedValue({ kind: 'not_found' });
  });

  const CORRIGENDUM_URI =
    'http://publications.europa.eu/resource/authority/resource-type/CORRIGENDUM';
  const REG_URI = 'http://publications.europa.eu/resource/authority/resource-type/REG';
  const PARTIAL_NOTICE =
    "CELLAR has not finished loading this act's metadata across its SPARQL replicas, so missing fields or relations do not establish their absence; retry later for complete metadata.";

  const noticeOf = (response: ToolResponse) =>
    (response.structuredContent as { notice?: string }).notice;
  const rawTrailer = (response: ToolResponse) => (response.content.at(-1) as { text: string }).text;
  const trailerNotice = (response: ToolResponse) =>
    readCommonMark(
      rawTrailer(response)
        .split('\n')
        .filter((line) => line.startsWith('>'))
        .join('\n'),
    );
  const quoted = (notice: string) => `⟨blockquote_open⟩\n\n${notice}\n\n⟨blockquote_close⟩`;

  const serveDoc = (
    celex: string,
    content: string,
    metaOpts: Omit<Parameters<typeof makeMetaBinding>[0], 'celex'> = {},
  ) => {
    if (celex === '02016R0679-20160504' && Object.keys(metaOpts).length === 0) {
      mockSparqlQuery.mockImplementation((q: string) => fakeConsolidationCellar(q));
    } else {
      const row = makeMetaBinding({ celex, ...metaOpts });
      mockSparqlQuery.mockImplementation(async (q: string) =>
        q.includes('cdm:work_title') ? [{ nationalWork: row.work }] : [row],
      );
    }
    mockFetchContent.mockResolvedValue({
      content,
      contentAvailable: true,
      format: 'html',
      language: 'EN',
    });
  };

  const expectGuidance = (response: ToolResponse, expected: string) => {
    expect(response.isError).toBeFalsy();
    expect(response.structuredContent).toMatchObject({ has_more: true, truncated: true });
    expect(noticeOf(response)).toBe(expected);
    expect(trailerNotice(response)).toBe(quoted(expected));
    const trailer = rawTrailer(response);
    expect(trailer).toContain(`> ${expected}`);
    expect(trailer).not.toContain('\\`');
  };

  describe('unchanged negative boundaries', () => {
    const BODY = 'A'.repeat(60_000);

    it('final page (has_more: false) and offset past end emit no truncation or continuation guidance', async () => {
      serveDoc('32016R0679', BODY);
      const last = await runToolContract(eurlex_get_document, {
        celex_number: '32016R0679',
        content_mode: 'paged',
        offset: 50_000,
      });
      expect(last.structuredContent).toMatchObject({ has_more: false });
      expect(noticeOf(last)).toBeUndefined();
      expect(wire(last)).not.toContain('select:');
      expect(wire(last)).not.toContain('outline: true');
      expect(wire(last)).not.toContain('Continue with content_mode="paged"');

      const past = await runToolContract(eurlex_get_document, {
        celex_number: '32016R0679',
        content_mode: 'paged',
        offset: 90_000,
      });
      expect(past.structuredContent).toMatchObject({ has_more: false, content_chars_returned: 0 });
      expect(noticeOf(past)).toBeUndefined();
    });

    it('outline: true and content_mode: "metadata_only" emit no truncation guidance', async () => {
      serveDoc('32016R0679', BODY);
      const outlined = await runToolContract(eurlex_get_document, {
        celex_number: '32016R0679',
        outline: true,
      });
      expect(outlined.structuredContent).toMatchObject({ has_more: false });
      expect(noticeOf(outlined)).toBeUndefined();

      const meta = await runToolContract(eurlex_get_document, {
        celex_number: '32016R0679',
        content_mode: 'metadata_only',
      });
      expect(meta.structuredContent).toMatchObject({ has_more: false });
      expect(noticeOf(meta)).toBeUndefined();
    });

    it('capped select keeps its own section-address guidance unchanged', async () => {
      const oversized = [
        '<p class="oj-doc-ti">REGULATION</p>',
        `<p class="oj-ti-art">Article 1</p><p class="oj-normal">${'x'.repeat(60_000)}</p>`,
        `<p class="oj-ti-art">Article 2</p><p class="oj-normal">${'y'.repeat(60_000)}</p>`,
      ].join('\n');
      serveDoc('32016R0679', oversized);
      const response = await runToolContract(eurlex_get_document, {
        celex_number: '32016R0679',
        select: { articles: '1,2' },
      });
      const notice = noticeOf(response) as string;
      expect(response.structuredContent).toMatchObject({ truncated: true, has_more: false });
      expect(notice).toContain('were cut at the 100000-character body cap');
      expect(notice).toContain('Read a section on its own with content_mode="paged"');
      expect(notice).not.toContain('For specific articles, use select');
      expect(notice).not.toContain('Continue with content_mode="paged"');
    });
  });

  describe('article-structured acts (sectors 0–4, non-corrigenda)', () => {
    const PAGED_BODY = 'L'.repeat(60_000);

    it.each([
      ['sector 0 consolidated', '02016R0679-20160504'],
      ['sector 1 treaty', '12016E/TXT'],
      ['sector 2 agreement', '22021A0430(01)'],
      ['sector 3 legislation', '32016R0679'],
      ['sector 4 complementary', '41998A0922(01)'],
    ])(
      '%s (%s): paged offset 0 and nonzero offset suggest articles, outline, then paged continuation',
      async (_label, celex) => {
        serveDoc(celex, PAGED_BODY);
        const first = await runToolContract(eurlex_get_document, {
          celex_number: celex,
          content_mode: 'paged',
          offset: 0,
        });
        expectGuidance(
          first,
          'For specific articles, use select: { articles: "5,17" }. To find section headings and offsets, use outline: true. Continue with content_mode="paged" and offset=25000.',
        );

        const second = await runToolContract(eurlex_get_document, {
          celex_number: celex,
          content_mode: 'paged',
          offset: 25_000,
        });
        expectGuidance(
          second,
          'For specific articles, use select: { articles: "5,17" }. To find section headings and offsets, use outline: true. Continue with content_mode="paged" and offset=50000.',
        );
      },
    );

    it('capped full mode (32016R0679) suggests articles, outline, and offset=100000', async () => {
      serveDoc('32016R0679', 'F'.repeat(125_000));
      const response = await runToolContract(eurlex_get_document, {
        celex_number: '32016R0679',
        content_mode: 'full',
      });
      expectGuidance(
        response,
        'For specific articles, use select: { articles: "5,17" }. To find section headings and offsets, use outline: true. Continue with content_mode="paged" and offset=100000.',
      );
    });

    it('resolving via eli_uri tailors guidance from the served CELEX', async () => {
      mockSparqlQuery
        .mockResolvedValueOnce([makeMetaBinding({ celex: '32016R0679' })])
        .mockResolvedValue([makeMetaBinding({ celex: '32016R0679', type: REG_URI })]);
      mockFetchContent.mockResolvedValue({
        content: PAGED_BODY,
        contentAvailable: true,
        format: 'html',
        language: 'EN',
      });
      const response = await runToolContract(eurlex_get_document, {
        eli_uri: 'http://data.europa.eu/eli/reg/2016/679/oj',
        content_mode: 'paged',
        limit: 5_000,
      });
      expectGuidance(
        response,
        'For specific articles, use select: { articles: "5,17" }. To find section headings and offsets, use outline: true. Continue with content_mode="paged" and offset=5000.',
      );
    });
  });

  describe('case law (sector 6)', () => {
    it('only suggests available selectors for unanchored judgments (#303)', async () => {
      for (const heading of ['', '<h2>Legal context</h2>']) {
        serveDoc('62005CJ0341', 'J'.repeat(120_000) + heading);
        for (const input of [{ offset: 10, limit: 30 }, { content_mode: 'full' }]) {
          const response = await runToolContract(eurlex_get_document, {
            celex_number: '62005CJ0341',
            ...input,
          });
          const hint = noticeOf(response);
          expect(hint).not.toContain('paragraphs');
          expect(hint?.includes('select.headings')).toBe(Boolean(heading));
          expect(hint).toContain(`offset=${input.offset ? 40 : 100000}.`);
          expect(trailerNotice(response)).toBe(quoted(hint ?? ''));
        }
      }
    });

    it('62012CJ0131: paged offset 0, nonzero offset, and capped full suggest paragraphs, outline, then paged continuation', async () => {
      serveDoc('62012CJ0131', `${'J'.repeat(125_000)}\n<p id="point14">14</p>`);

      const first = await runToolContract(eurlex_get_document, {
        celex_number: '62012CJ0131',
        content_mode: 'paged',
        offset: 0,
        limit: 5_000,
      });
      expectGuidance(
        first,
        'For specific paragraphs, use select: { paragraphs: "14-16" }. To find section headings and offsets, use outline: true. Continue with content_mode="paged" and offset=5000.',
      );

      const second = await runToolContract(eurlex_get_document, {
        celex_number: '62012CJ0131',
        content_mode: 'paged',
        offset: 5_000,
        limit: 5_000,
      });
      expectGuidance(
        second,
        'For specific paragraphs, use select: { paragraphs: "14-16" }. To find section headings and offsets, use outline: true. Continue with content_mode="paged" and offset=10000.',
      );

      const capped = await runToolContract(eurlex_get_document, {
        celex_number: '62012CJ0131',
        content_mode: 'full',
      });
      expectGuidance(
        capped,
        'For specific paragraphs, use select: { paragraphs: "14-16" }. To find section headings and offsets, use outline: true. Continue with content_mode="paged" and offset=100000.',
      );
    });

    it('resolving a sector-6 work_uri tailors guidance from the served CELEX', async () => {
      const caseWorkUri = `${CELLAR}62012CJ0131`;
      mockSparqlQuery.mockImplementation(async (q: string) =>
        q.includes('AS ?celexCount')
          ? [
              {
                celex: { type: 'literal', value: '62012CJ0131' },
                celexCount: { type: 'literal', value: '1' },
              },
            ]
          : [makeMetaBinding({ celex: '62012CJ0131', workUri: caseWorkUri })],
      );
      mockFetchContent.mockResolvedValue({
        content: `${'J'.repeat(20_000)}\n<p id="point14">14</p>`,
        contentAvailable: true,
        format: 'html',
        language: 'EN',
      });

      const response = await runToolContract(eurlex_get_document, {
        work_uri: caseWorkUri,
        content_mode: 'paged',
        limit: 5_000,
      });
      expectGuidance(
        response,
        'For specific paragraphs, use select: { paragraphs: "14-16" }. To find section headings and offsets, use outline: true. Continue with content_mode="paged" and offset=5000.',
      );
    });
  });

  describe('corrigenda and non-article sectors (5, 7, 8, 9, C, E)', () => {
    it.each([
      ['sector 5 preparatory act', '52020DC0066', {}],
      ['sector 3 corrigendum by R(nn) suffix', '32016R0679R(02)', {}],
      ['sector 3 corrigendum by resource_type alone', '32016R0679', { type: CORRIGENDUM_URI }],
      ['sector 3 co-typed corrigendum', '32016R0679', { type: `${CORRIGENDUM_URI} ${REG_URI}` }],
      ['sector 6 corrigendum by R(nn) suffix', '62012CJ0131R(01)', {}],
      ['sector 7 national measure', '72016L0680DEU_261768', {}],
      ['sector 8 national case law', '82015BE0001', {}],
      ['sector 9 parliamentary question', '92020E001234', {}],
      ['sector C OJ C series', 'C2020/001/01', {}],
      ['sector E EFTA', 'E2019C0001', {}],
    ])('%s (%s): uses generic select guidance', async (_label, celex, metaOpts) => {
      serveDoc(celex, 'G'.repeat(20_000), metaOpts);
      const response = await runToolContract(eurlex_get_document, {
        celex_number: celex,
        content_mode: 'paged',
        limit: 5_000,
      });
      expectGuidance(
        response,
        'To read specific sections, use select. To find section headings and offsets, use outline: true. Continue with content_mode="paged" and offset=5000.',
      );
    });

    it('capped full on sector 5 (52020DC0066) uses generic select guidance with offset=100000', async () => {
      serveDoc('52020DC0066', 'P'.repeat(125_000));
      const response = await runToolContract(eurlex_get_document, {
        celex_number: '52020DC0066',
        content_mode: 'full',
      });
      expectGuidance(
        response,
        'To read specific sections, use select. To find section headings and offsets, use outline: true. Continue with content_mode="paged" and offset=100000.',
      );
    });
  });

  describe('trailing notice composition', () => {
    it.each([
      [
        'legislation',
        '32016R0679',
        'For specific articles, use select: { articles: "5,17" }. To find section headings and offsets, use outline: true. Continue with content_mode="paged" and offset=50.',
      ],
      [
        'case law',
        '62012CJ0131',
        'For specific paragraphs, use select: { paragraphs: "14-16" }. To find section headings and offsets, use outline: true. Continue with content_mode="paged" and offset=50.',
      ],
    ])(
      '%s appends partial-metadata trailing notice cleanly after tailored guidance on both channels',
      async (_label, celex, baseGuidance) => {
        serveDoc(celex, `${'M'.repeat(200)}\n<p id="point14">14</p>`, { ownCelex: null });
        const response = await runToolContract(eurlex_get_document, {
          celex_number: celex,
          content_mode: 'paged',
          limit: 50,
        });
        expectGuidance(response, `${baseGuidance} ${PARTIAL_NOTICE}`);
      },
    );
  });
});
