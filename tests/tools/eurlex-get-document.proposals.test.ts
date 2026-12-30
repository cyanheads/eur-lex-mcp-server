/** @fileoverview Amendment proposal notices on both document tool surfaces (#311). */
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { eurlex_get_document } from '@/mcp-server/tools/definitions/eurlex-get-document.tool.js';
import { initCellarSparqlService } from '@/services/cellar-sparql/cellar-sparql-service.js';
import { initEurLexContentService } from '@/services/eurlex-content/eurlex-content-service.js';
import { isResolutionQuery, resolutionRows } from '../fixtures/cellar-works.js';

const literal = (value: string) => ({ type: 'literal', value });
const proposal = (id: string) => ({ proposalId: literal(id), proposalDate: literal('2025-11-19') });
afterEach(() => vi.unstubAllGlobals());
async function check(records: unknown[] | Response) {
  const config = {
    cellarSparqlEndpoint: 'http://test.invalid/sparql',
    eurLexContentBaseUrl: 'http://test.invalid',
    sparqlQueryTimeoutMs: 5000,
    maxSparqlResults: 100,
  };
  initCellarSparqlService({} as AppConfig, {} as StorageService, config);
  initEurLexContentService({} as AppConfig, {} as StorageService, config);
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const q = String(init.body);
    const rows = (bindings: unknown[]) =>
      Response.json({ head: { vars: [] }, results: { bindings } });
    if (isResolutionQuery(q)) return rows(resolutionRows(q));
    if (q.includes('AS ?ownCelex'))
      return rows([{ ownCelex: literal('32024R1689'), proposalLink: literal('urn:proposal') }]);
    if (q.includes('SELECT DISTINCT ?proposal ')) {
      expect(q).not.toContain('dossier_contains_work');
      const projection = q.split('SELECT DISTINCT ?proposal ')[1]?.split('WHERE')[0];
      for (const field of [
        'procedureRef',
        '_procedureType',
        '_procedureAlias',
        '_dossierType',
        '_dossierAlias',
      ]) {
        expect(projection).toContain(`?${field}`);
      }
      return records instanceof Response ? records : rows(records);
    }
    return rows([]);
  });
  const response = await runToolContract(eurlex_get_document, {
    celex_number: '32024R1689',
    content_mode: 'metadata_only',
  });
  expect(response.isError).toBeFalsy();
  return [
    (response.structuredContent as { notice?: string }).notice,
    response.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n'),
  ];
}
it('states the evidence for PC and JC proposals without inferring an outcome from membership', async () => {
  for (const surface of await check([
    {
      ...proposal('52025PC1023'),
      dossier: literal('http://publications.europa.eu/resource/intproc/example'),
      _partial: literal('0'),
    },
    proposal('52026JC0001'),
    proposal('52009AP0281'),
    { ...proposal('52025PC0836'), adopter: literal('urn:adopter') },
    { ...proposal('52007PC0752'), dossier: literal('urn:dossier'), terminal: literal('true') },
  ])) {
    expect(surface).toContain('52025PC1023 (2025-11-19)');
    expect(surface).toContain('52026JC0001');
    expect(surface).toContain('amendment_proposed_by');
    expect(surface).not.toMatch(/52009AP0281|52025PC0836|52007PC0752/);
  }
});
it('keeps complete procedures, unrelated dossiers and proposals without a dossier', async () => {
  for (const surface of await check([
    {
      ...proposal('52025PC1023'),
      procedureRef: literal('2025/0404/COD'),
      _procedureType: literal('urn:type'),
    },
    {
      ...proposal('52026PC1184'),
      _dossierType: literal('urn:type'),
      _dossierAlias: literal('urn:other'),
    },
    proposal('52026JC0001'),
  ])) {
    for (const id of ['52025PC1023', '52026PC1184', '52026JC0001']) expect(surface).toContain(id);
    expect(surface).not.toContain('incomplete amendment proposal');
  }
});

it.each(['_procedureType', '_procedureAlias', '_dossierType'])(
  'discloses a missing reference with %s despite a zero flag',
  async (key) => {
    for (const surface of await check([
      proposal('52026PC1184'),
      { ...proposal('52026PC1184'), [key]: literal('urn:evidence'), _partial: literal('0') },
      proposal('52025PC1023'),
    ])) {
      expect(surface).toContain('incomplete amendment proposal');
      expect(surface).not.toContain('52026PC1184');
      expect(surface).toContain('52025PC1023');
    }
  },
);

it('discloses missing evidence and failed reads instead of claiming an absent outcome', async () => {
  for (const records of [
    [],
    [{ ...proposal('52025PC1023'), dossier: literal('urn:missing'), _partial: literal('1') }],
    new Response('Forbidden', { status: 403 }),
  ]) {
    for (const surface of await check(records)) {
      expect(surface).toContain('incomplete amendment proposal');
      expect(surface).not.toContain('without a recorded');
    }
  }
});
