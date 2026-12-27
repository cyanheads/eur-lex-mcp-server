/**
 * @fileoverview eurlex_get_document serving an xml body CELLAR holds only as a
 * zipped Formex 4 package (#108), through the real content service and its body
 * cache: the assembled body on both surfaces (outline, paging, selection, the
 * character cap), and the unavailable outcomes with their closing lines. CELLAR
 * SPARQL is mocked and `fetch` is stubbed; no test touches the live network.
 * @module tests/tools/eurlex-get-document.formex-package.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eurlex_get_document } from '@/mcp-server/tools/definitions/eurlex-get-document.tool.js';
import { initEurLexContentService } from '@/services/eurlex-content/eurlex-content-service.js';
import { FORMEX_PACKAGE_MAX_BYTES } from '@/services/eurlex-content/formex-package.js';
import { isResolutionQuery, resolutionRows } from '../fixtures/cellar-works.js';
import { AG_OPINION_FORMEX_LEVEL1, JUDGMENT_FORMEX_LEVEL1 } from '../fixtures/eurlex-case-law.js';
import {
  actByActPackage,
  buildZip,
  PACKAGE_ACT,
  type ZipFixtureEntry,
} from '../fixtures/formex-zip.js';

const mockSparqlQuery = vi.fn();

vi.mock('@/services/cellar-sparql/cellar-sparql-service.js', () => ({
  getCellarSparqlService: () => ({ query: mockSparqlQuery }),
  CellarSparqlService: {
    bindingValue: (binding: Record<string, { value?: string }> | undefined, field: string) =>
      binding?.[field]?.value,
    parseBoolean: () => undefined,
  },
}));

const CELEX = '32024R1689';
const ZIP = 'application/zip;mtype=fmx4';
const ACT = 'L_202401689EN.000101.fmx.xml';

describe('eurlex_get_document on a zipped Formex package (#108)', () => {
  const mockFetch = vi.fn();
  let packageEntries: ZipFixtureEntry[];
  let packageStatus: number;

  beforeEach(() => {
    mockSparqlQuery.mockReset();
    mockSparqlQuery.mockImplementation(async (q: string) =>
      isResolutionQuery(q)
        ? resolutionRows(q)
        : q.includes('cdm:work_has_resource-type')
          ? [{ ownCelex: { type: 'literal', value: 'full-replica' } }]
          : [],
    );
    packageEntries = actByActPackage();
    packageStatus = 200;
    mockFetch.mockReset();
    mockFetch.mockImplementation((_url: string, init: { headers: Record<string, string> }) =>
      Promise.resolve(
        init.headers.Accept === ZIP && packageStatus === 200
          ? new Response(buildZip(packageEntries), { status: 200 })
          : new Response('does not hold a content datastream', { status: 404 }),
      ),
    );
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
    const response = await runToolContract(eurlex_get_document, {
      celex_number: CELEX,
      format: 'xml',
      ...args,
    });
    const text = response.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    return { text, result: eurlex_get_document.output.parse(response.structuredContent) };
  };

  it('outlines the assembled act on both surfaces from one package request', async () => {
    const { result, text } = await call({ outline: true });

    expect(result.content_status).toBe('available');
    expect(result.outline?.map((h) => h.label)).toEqual([
      'CHAPTER I',
      'Article 1',
      'Article 2',
      'ANNEX I',
    ]);
    for (const label of ['CHAPTER I', 'Article 1', 'Article 2', 'ANNEX I']) {
      expect(text).toContain(label);
    }
    expect(
      mockFetch.mock.calls.map((c) => (c[1] as { headers: Record<string, string> }).headers.Accept),
    ).toEqual(['application/xml;type=fmx4', ZIP]);
  });

  it('selects an annex from the zipped Formex package as a complete <ANNEX> element (#273)', async () => {
    const { result, text } = await call({ select: { annexes: 'I' } });

    expect(result.selection).toEqual({
      requested: ['ANNEX I'],
      matched: ['ANNEX I'],
      missed: [],
    });
    expect(result.content?.startsWith('<ANNEX>')).toBe(true);
    expect(result.content?.endsWith('</ANNEX>')).toBe(true);
    expect(result.content).toContain('List of Union harmonisation legislation');
    expect(result.content).not.toContain('</formex-multipart>');
    expect(text).toContain('ANNEX I — offset');
  });

  it('pages the assembled body from the cache with the same total and offsets', async () => {
    const first = await call({ limit: 500 });
    const second = await call({ offset: 500, limit: 500 });
    const whole = await call({ content_mode: 'full' });

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(first.result.content?.startsWith('<?xml version="1.0"')).toBe(true);
    expect(first.result.content).toContain('zipped Formex 4 package');
    expect(second.result.content_chars_total).toBe(first.result.content_chars_total);
    expect(second.result.content).toBe(whole.result.content?.slice(500, 1000));
    expect(first.result.has_more).toBe(true);
    expect(first.text).toContain('offset=500');
    expect(second.text).toContain(second.result.content?.slice(0, 80) ?? '<missing>');
  });

  it('selects a chapter and an article nested in it, each with its own address', async () => {
    const { result, text } = await call({ select: { chapters: 'I', articles: '2' } });

    const [chapter, article] = result.selected_sections ?? [];
    expect(result.selected_sections?.map((s) => s.label)).toEqual(['CHAPTER I', 'Article 2']);
    const whole = (await call({ content_mode: 'full' })).result.content ?? '';
    expect(whole.slice(chapter!.offset, chapter!.offset + chapter!.chars)).toContain('Article 1');
    expect(article!.offset).toBeGreaterThan(chapter!.offset);
    expect(article!.offset + article!.chars).toBeLessThanOrEqual(chapter!.offset + chapter!.chars);
    expect(whole.slice(article!.offset, article!.offset + article!.chars)).toMatch(
      /^<TI\.ART>Article 2<\/TI\.ART>.*Scope/,
    );
    expect(result.content).toBe(whole.slice(chapter!.offset, chapter!.offset + chapter!.chars));
    expect(text).toContain('Section addresses');
    expect(text).toContain(`Article 2 — offset ${article!.offset}`);
  });

  it('reads an offset past the end as an empty window', async () => {
    const total = (await call({})).result.content_chars_total ?? 0;
    const past = await call({ offset: total + 10 });

    expect(past.result.content).toBeUndefined();
    expect(past.result.has_more).toBe(false);
    expect(past.text).toContain('past the end of the');
  });

  it('caps a package body larger than one window and pages the rest', async () => {
    const big = PACKAGE_ACT.replace(
      '</ENACTING.TERMS>',
      `<P>${'harmonised rules '.repeat(8_000)}</P></ENACTING.TERMS>`,
    );
    packageEntries = actByActPackage({ [ACT]: { name: ACT, content: big, method: 'stored' } });

    const { result } = await call({ content_mode: 'full', limit: 100_000 });

    expect(result.content?.length).toBe(100_000);
    expect(result.content_chars_total).toBeGreaterThan(100_000);
    expect(result.has_more).toBe(true);
  });

  it('closes a package over the size cap as multipart_incomplete on both surfaces', async () => {
    packageEntries = actByActPackage({
      [ACT]: { name: ACT, content: PACKAGE_ACT, declaredSize: FORMEX_PACKAGE_MAX_BYTES + 1 },
    });

    const { result, text } = await call({});

    expect(result.content_status).toBe('unavailable');
    expect(result.content_unavailability_reason).toBe('multipart_incomplete');
    expect(text).toContain('**Content unavailable because:** multipart_incomplete');
    expect(text.split('\n').at(-1)).toMatch(
      /Formex 4 body comes in parts that could not all be read/,
    );
    expect(text).not.toMatch(/requested language/);
  });

  it('closes a work with no Formex in any form as no_representation, naming the language', async () => {
    packageStatus = 404;
    // CELLAR holds the directive in English, so it is the xml body that is missing there (#241).
    mockSparqlQuery.mockImplementation(async (q: string) =>
      isResolutionQuery(q)
        ? resolutionRows(q)
        : q.includes('cdm:work_has_resource-type')
          ? [{ ownCelex: { type: 'literal', value: '31995L0046' } }]
          : q.includes('cdm:expression_uses_language ?lang')
            ? ['ENG', 'FRA'].map((code) => ({
                lang: {
                  type: 'uri',
                  value: `http://publications.europa.eu/resource/authority/language/${code}`,
                },
              }))
            : [],
    );

    const { result, text } = await call({ celex_number: '31995L0046' });

    expect(result.content_unavailability_reason).toBe('no_representation');
    expect(result.available_languages).toEqual(['EN', 'FR']);
    expect(text.split('\n').at(-1)).toBe(
      '*No xml body exists for this work in the requested language. It is held in EN, but not as xml there: format "html" or "markdown" may serve it.*',
    );
  });

  it('serves a single-file manifest-less case-law judgment zip unwrapped with outline, paragraphs, and operative_part (#284)', async () => {
    packageEntries = [
      {
        name: 'ECR_62021CJ0340_EN_01.xml',
        content: JUDGMENT_FORMEX_LEVEL1,
        method: 'deflated',
        dataDescriptor: true,
      },
    ];

    const outlined = await call({ celex_number: '62021CJ0340', outline: true });
    expect(outlined.result.content_status).toBe('available');
    expect(outlined.result.outline?.map((h) => h.label)).toEqual([
      'Legal context',
      'The dispute in the main proceedings and the questions referred for a preliminary ruling',
      'Consideration of the questions referred',
      'Costs',
      'Operative part',
    ]);
    expect(outlined.text).toContain('Legal context');
    expect(outlined.text).toContain('Operative part');

    const full = await call({ celex_number: '62021CJ0340', content_mode: 'full' });
    expect(full.result.content).toBe(JUDGMENT_FORMEX_LEVEL1);
    expect(full.result.content).not.toContain('<formex-multipart');

    const selected = await call({
      celex_number: '62021CJ0340',
      select: { paragraphs: '1,14', operative_part: true },
    });
    expect(selected.result.selection).toEqual({
      requested: ['Paragraph 1', 'Paragraph 14', 'Operative part'],
      matched: ['Paragraph 1', 'Paragraph 14', 'Operative part'],
      missed: [],
    });
    expect(selected.result.content).toContain('unauthorised access');
    expect(selected.result.content).toContain('On those grounds, the Court (Third Chamber)');
    expect(selected.text).toContain('Returned: Paragraph 1, Paragraph 14, Operative part.');

    // Served from cache across all three calls: only fmx4 404 + zip 200 on the first call.
    expect(
      mockFetch.mock.calls.map((c) => (c[1] as { headers: Record<string, string> }).headers.Accept),
    ).toEqual(['application/xml;type=fmx4', ZIP]);
  });

  it('serves a single-file manifest-less AG opinion zip unwrapped with level-1 outline and paragraph selection (#284)', async () => {
    packageEntries = [
      {
        name: 'ECR_62021CC0340_EN_01.xml',
        content: AG_OPINION_FORMEX_LEVEL1,
        method: 'deflated',
        dataDescriptor: true,
      },
    ];

    const outlined = await call({ celex_number: '62021CC0340', outline: true });
    expect(outlined.result.content_status).toBe('available');
    expect(outlined.result.outline?.map((h) => h.label)).toEqual([
      'I. Legal framework',
      'II. Facts, main proceedings and questions referred for a preliminary ruling',
      'III. Legal analysis',
      'IV. Conclusion',
    ]);
    expect(outlined.text).toContain('I. Legal framework');
    expect(outlined.text).toContain('IV. Conclusion');

    const selected = await call({
      celex_number: '62021CC0340',
      select: { paragraphs: '1,84' },
    });
    expect(selected.result.selection).toEqual({
      requested: ['Paragraph 1', 'Paragraph 84'],
      matched: ['Paragraph 1', 'Paragraph 84'],
      missed: [],
    });
    expect(selected.result.content).toContain('personal data breach');
    expect(selected.result.content).toContain('I propose that the Court answer');
    expect(selected.text).toContain('Returned: Paragraph 1, Paragraph 84.');
  });

  it('closes a manifest-less TOC-only single-file zip as multipart_incomplete on both surfaces (#284)', async () => {
    packageEntries = [{ name: 'L_202401689EN.toc.fmx.xml', content: '<PUBLICATION/>' }];

    const { result, text } = await call({ celex_number: '62021CJ0340' });

    expect(result.content_status).toBe('unavailable');
    expect(result.content_unavailability_reason).toBe('multipart_incomplete');
    expect(text).toContain('**Content unavailable because:** multipart_incomplete');
  });
});
