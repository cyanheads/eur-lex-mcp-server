/**
 * @fileoverview Complete CELLAR reads shared across document views (#340).
 * @module tests/tools/eurlex-get-document.metadata-cache.test
 */
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { eurlex_get_document as tool } from '@/mcp-server/tools/definitions/eurlex-get-document.tool.js';
import {
  getCellarSparqlService,
  initCellarSparqlService,
} from '@/services/cellar-sparql/cellar-sparql-service.js';
import { initEurLexContentService } from '@/services/eurlex-content/eurlex-content-service.js';
import {
  fakeConsolidationCellar,
  isConsolidationLookup,
  WORK,
} from '../fixtures/cellar-consolidations.js';

const config = {
  cellarSparqlEndpoint: 'https://cellar.invalid/sparql',
  eurLexContentBaseUrl: 'https://content.invalid',
  sparqlQueryTimeoutMs: 55000,
  maxSparqlResults: 100,
};
const base = '32024R1689';
const current = '02024R1689-20260727';
const earlier = '02024R1689-20240712';
const literal = (value: string) => ({ type: 'literal', value });
const dossier = literal('http://publications.europa.eu/resource/intproc/2021_0106');
const metadata = (celex_number = base, options = {}) =>
  tool.handler(
    tool.input.parse({ celex_number, content_mode: 'metadata_only', ...options }),
    createMockContext({ errors: tool.errors }),
  );
const queries = vi.fn(fakeConsolidationCellar);
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-31T12:00:00Z'));
  initCellarSparqlService({} as AppConfig, {} as StorageService, config);
  initEurLexContentService({} as AppConfig, {} as StorageService, config);
  queries.mockReset();
  vi.spyOn(getCellarSparqlService(), 'query').mockImplementation(queries);
  vi.stubGlobal(
    'fetch',
    async () =>
      new Response(
        '<html><body><p>Article 1</p><p>First obligation</p><p>Article 2</p><p>Second obligation</p></body></html>',
        { headers: { 'content-type': 'text/html' } },
      ),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('serves exact and redirected versions independently', async () => {
  expect(await metadata(base)).toMatchObject({ celex_number: base, work_uri: WORK.aiAct });
  expect(await metadata(base, { resolve: 'current_consolidated' })).toMatchObject({
    celex_number: current,
    base_act_celex: base,
  });
  expect(await metadata(earlier)).toMatchObject({ celex_number: earlier, is_superseded: true });
});

it('pages, outlines and selects with fresh notices but no warm SPARQL reads', async () => {
  const view = (options: object) =>
    runToolContract(tool, { celex_number: current, format: 'markdown', ...options });
  const first = await view({ limit: 10 });
  expect(first.structuredContent).toMatchObject({ celex_number: current, has_more: true });
  expect(queries.mock.calls.some(([q]) => isConsolidationLookup(q))).toBe(true);
  queries.mockClear();
  const second = await view({ offset: 10 });
  expect(second.structuredContent).toMatchObject({
    has_more: false,
    content: expect.stringContaining('Second obligation'),
  });
  const outline = await view({ outline: true });
  expect(outline.structuredContent).toMatchObject({ structure_detected: true });
  const selected = await view({ select: { articles: '2' } });
  expect(selected.structuredContent).toMatchObject({
    content: expect.stringContaining('Second obligation'),
  });
  const text = selected.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
  expect(text).toContain('Second obligation');
  expect(text).not.toContain('First obligation');
  expect(text).not.toContain('offset=10');
  expect(queries).not.toHaveBeenCalled();
});

it('refreshes the redirect at five minutes, even after a recent hit', async () => {
  let old = true;
  queries.mockImplementation(async (q) => {
    const rows = await fakeConsolidationCellar(q);
    if (old && isConsolidationLookup(q) && rows[0])
      Object.assign(rows[0], {
        currentCelex: literal(earlier),
        currentDate: literal('2024-07-12'),
        current: literal(
          'http://publications.europa.eu/resource/cellar/b93c5306-b410-11f0-b37f-01aa75ed71a1',
        ),
      });
    return rows;
  });
  const read = () => metadata(base, { resolve: 'current_consolidated' });
  expect((await read()).celex_number).toBe(earlier);
  old = false;
  queries.mockClear();
  vi.setSystemTime(Date.now() + 299999);
  expect((await read()).celex_number).toBe(earlier);
  expect(queries).not.toHaveBeenCalled();
  vi.setSystemTime(Date.now() + 1);
  expect((await read()).celex_number).toBe(current);
});

it('rejects cancellation even with a warm metadata-only read', async () => {
  await metadata();
  const controller = new AbortController();
  controller.abort();
  await expect(
    tool.handler(
      tool.input.parse({ celex_number: base, content_mode: 'metadata_only' }),
      createMockContext({ errors: tool.errors, signal: controller.signal }),
    ),
  ).rejects.toBe(controller.signal.reason);
});

it.each([
  'summary',
  'proposal',
  'empty proposal',
  'events',
  'partial events',
  'corrigenda',
  'unmerged',
  'partial core',
  'partial consolidated',
  'partial legal basis',
  'partial procedure',
  'incomplete corrigenda',
  'incomplete unmerged',
  'repealer',
])('retries %s gaps and reuses the complete response', async (gap) => {
  let failed = true;
  const id = gap.includes('unmerged') || gap === 'partial consolidated' ? current : base;
  queries.mockImplementation(async (q) => {
    if (q.includes('SELECT ?summary ?date') || q.includes('SELECT DISTINCT ?proposal ')) {
      if (failed && gap !== 'empty proposal') throw serviceUnavailable('Unavailable');
      if (q.includes('SELECT ?summary') || failed) return [];
      return [{ proposalId: literal('52025PC1023'), proposalDate: literal('2025-11-19') }];
    }
    if (q.includes('cdm:event_legal_part_of_dossier')) {
      if (failed && gap === 'events') throw serviceUnavailable('Unavailable');
      return failed ? [{ procedure: dossier }] : [];
    }
    if (
      failed &&
      ((gap === 'corrigenda' && q.includes('cdm:resource_legal_corrects_resource_legal')) ||
        (gap === 'unmerged' &&
          q.includes('?incompleteWork cdm:resource_legal_amends_resource_legal')))
    )
      throw serviceUnavailable('Unavailable');
    const rows = await fakeConsolidationCellar(q);
    const first = rows[0];
    if (first && q.includes('AS ?ownCelex')) {
      if (gap === 'summary') first.summaryLink = literal('urn:summary');
      if (gap.includes('proposal')) first.proposalLink = literal('urn:proposal');
      if (failed && (gap === 'partial core' || gap === 'partial consolidated'))
        delete first.ownCelex;
      if (failed && gap === 'repealer') first.incompleteRepealers = literal('urn:missing');
    }
    if (failed && first && gap === 'partial legal basis' && q.includes('SELECT ?legalBasis'))
      first.hasCelex = literal('0');
    if (failed && first && gap === 'partial procedure' && q.includes('SELECT ?procedureRef'))
      first.partialDossier = literal('1');
    if (
      failed &&
      ((gap === 'incomplete corrigenda' &&
        q.includes('cdm:resource_legal_corrects_resource_legal')) ||
        (gap === 'incomplete unmerged' &&
          q.includes('?incompleteWork cdm:resource_legal_amends_resource_legal')))
    )
      return [{ incompleteWork: literal('http://publications.europa.eu/resource/cellar/missing') }];
    if (first && gap.includes('events') && q.includes('SELECT ?procedureRef ?procedure'))
      first.procedure = dossier;
    return rows;
  });
  await metadata(id);
  failed = false;
  queries.mockClear();
  expect((await metadata(id)).celex_number).toBe(id);
  expect(queries).toHaveBeenCalled();
  queries.mockClear();
  await metadata(id);
  expect(queries).not.toHaveBeenCalled();
});

it('refreshes at UTC midnight and isolates languages, event projections and returned arrays', async () => {
  vi.setSystemTime(new Date('2026-12-31T23:59:59Z'));
  queries.mockImplementation(async (q) => {
    if (q.includes('cdm:event_legal_part_of_dossier'))
      return [
        {
          procedure: dossier,
          event: literal('urn:event'),
          eventDate: literal('2026-01-01'),
          eventLabel: literal('Signature'),
        },
      ];
    const rows = await fakeConsolidationCellar(q);
    if (rows[0] && q.includes('SELECT ?procedureRef ?procedure')) rows[0].procedure = dossier;
    if (rows[0] && q.includes('AS ?languageTitle)')) rows[0].languageTitle = literal('Titre');
    return rows;
  });
  const first = await metadata();
  expect(first.procedures?.[0]?.latest_events?.[0]?.event).toBe('Signature');
  first.procedures?.splice(0);
  expect(
    (await metadata(base, { include_procedure_events: true })).procedures?.[0]?.events?.[0]?.event,
  ).toBe('Signature');
  expect((await metadata(base, { language: 'fr' })).title).toBe('Titre');
  queries.mockClear();
  const next = await metadata();
  expect(next.title).toMatch(/^Base act /);
  expect(next.procedures?.[0]?.latest_events?.[0]?.event).toBe('Signature');
  expect(next.procedures?.[0]).not.toHaveProperty('events');
  expect(queries).not.toHaveBeenCalled();
  vi.setSystemTime(Date.now() + 1000);
  await metadata();
  expect(queries.mock.calls.some(([q]) => isConsolidationLookup(q))).toBe(true);
});

it('isolates consolidated works with one CELEX, recomputing alias notices on every request', async () => {
  const copy = 'http://publications.europa.eu/resource/cellar/11111111-1111-1111-1111-111111111111';
  let multiple = true;
  queries.mockImplementation(async (q) => {
    if (q.includes('AS ?celexCount)'))
      return [{ celex: literal(current), celexCount: literal(multiple ? '2' : '1') }];
    if (q.includes('SELECT ?work ?celexNumber ?type'))
      return [{ celexNumber: literal(current), work: literal(copy) }];
    if (q.includes('AS ?ownCelex') && q.includes(copy))
      return [{ ownCelex: literal(current), title: literal('Selected copy') }];
    return fakeConsolidationCellar(q);
  });
  const read = (options: object) =>
    runToolContract(tool, { content_mode: 'metadata_only', ...options });
  const direct = await read({ celex_number: current });
  expect(direct.structuredContent).toMatchObject({ title: 'Consolidated text of 2026-07-27' });
  const byUri = await read({ work_uri: copy });
  expect(byUri.structuredContent).toMatchObject({
    work_uri: copy,
    title: 'Selected copy',
    notice: expect.stringContaining('2 CELEX numbers'),
  });
  multiple = false;
  queries.mockClear();
  const eli = await read({ eli_uri: 'http://data.europa.eu/eli/reg/2024/1689/2026-07-27' });
  expect(eli.structuredContent).toMatchObject({ work_uri: copy, title: 'Selected copy' });
  const repeat = await read({ work_uri: copy });
  expect(repeat.structuredContent).toMatchObject({ work_uri: copy, title: 'Selected copy' });
  for (const result of [eli, repeat]) {
    expect(JSON.stringify(result.structuredContent)).not.toContain('2 CELEX numbers');
    expect(JSON.stringify(result.content)).not.toContain('2 CELEX numbers');
  }
  expect(queries.mock.calls.some(([q]) => isConsolidationLookup(q))).toBe(false);
});

it('respects a CELEX alias resolution even when a different work was already cached', async () => {
  await metadata();
  const work = 'http://publications.europa.eu/resource/cellar/11111111-1111-1111-1111-111111111111';
  queries.mockImplementation(async (q) => {
    const rows = await fakeConsolidationCellar(q);
    if (rows[0]?.celexNumber) rows[0].work = literal(work);
    if (q.includes('AS ?ownCelex') && q.includes(work))
      return [{ ownCelex: literal(base), title: literal('Alias target') }];
    return rows;
  });
  const alias = await runToolContract(tool, {
    work_uri: 'http://publications.europa.eu/resource/celex/32024R1689',
    content_mode: 'metadata_only',
  });
  expect(alias.structuredContent).toMatchObject({ work_uri: work, title: 'Alias target' });
});

it('evicts older metadata at the byte budget, preserving the newest entry', async () => {
  queries.mockImplementation(async (q) => {
    const rows = await fakeConsolidationCellar(q);
    if (rows[0] && q.includes('AS ?ownCelex')) rows[0].title = literal('x'.repeat(2300000));
    return rows;
  });
  await metadata();
  await metadata(current);
  queries.mockClear();
  expect((await metadata(current)).title?.length).toBe(2300000);
  expect(queries).not.toHaveBeenCalled();
  await metadata();
  expect(queries.mock.calls.some(([q]) => isConsolidationLookup(q))).toBe(true);
});
