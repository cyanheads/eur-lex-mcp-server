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
