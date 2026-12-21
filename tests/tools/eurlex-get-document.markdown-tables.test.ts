/**
 * @fileoverview eurlex_get_document on an act whose annex holds a table with merged
 * cells (#253) and a bordered grid (#262), through the real content service: the
 * Markdown table reaches `structuredContent` and `content[]` alike, and `html` serves
 * the source as is. CELLAR SPARQL is mocked and `fetch` is stubbed, no network.
 * @module tests/tools/eurlex-get-document.markdown-tables.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { eurlex_get_document } from '@/mcp-server/tools/definitions/eurlex-get-document.tool.js';
import { initEurLexContentService } from '@/services/eurlex-content/eurlex-content-service.js';
import { isResolutionQuery, resolutionRows } from '../fixtures/cellar-works.js';

const mockSparqlQuery = vi.fn();

vi.mock('@/services/cellar-sparql/cellar-sparql-service.js', () => ({
  getCellarSparqlService: () => ({ query: mockSparqlQuery }),
  CellarSparqlService: {
    bindingValue: (binding: Record<string, { value?: string }> | undefined, field: string) =>
      binding?.[field]?.value,
    parseBoolean: () => undefined,
  },
}));

const ACT_HTML = `<html><body>
<p class="oj-ti-art">Article 1</p>
<p class="oj-normal">Limits are set in Annex I.</p>
<p class="oj-doc-ti">ANNEX I</p>
<p class="oj-doc-ti">Limits</p>
<table class="oj-table"><tbody>
<tr><td><p>Category</p></td><td><p>CO</p></td><td><p>HC</p></td><td><p>NOx</p></td></tr>
<tr><td rowspan="2"><p>NRE</p></td><td><p>8,00</p></td><td colspan="2"><p>7,5</p></td></tr>
<tr><td><p>5,00</p></td><td><p>0,19</p></td><td><p>0,40</p></td></tr>
</tbody></table>
<table width="320" border="1"><col width="5%"/><col width="95%"/><tbody>
<tr><td><p>1</p></td><td><p>Central government</p></td></tr>
<tr><td><p>2</p></td><td><p>Local authority</p></td></tr>
</tbody></table>
</body></html>`;

const ANNEX_MARKDOWN = `ANNEX I

Limits

| Category | CO | HC | NOx |
| --- | --- | --- | --- |
| NRE | 8,00 | 7,5 | ← |
| NRE | 5,00 | 0,19 | 0,40 |

| 1 | Central government |
| --- | --- |
| 2 | Local authority |`;

beforeEach(() => {
  mockSparqlQuery.mockImplementation(async (q: string) =>
    isResolutionQuery(q) ? resolutionRows(q) : [],
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(ACT_HTML, { status: 200 })),
  );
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
    celex_number: '32016R1628',
    ...args,
  });
  const text = response.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
  return { text, result: eurlex_get_document.output.parse(response.structuredContent) };
};

it('serves a selected annex’s tables column by column on both surfaces', async () => {
  const { result, text } = await call({ format: 'markdown', select: { annexes: 'I' } });
  expect(result.content).toBe(ANNEX_MARKDOWN);
  expect(text).toContain(ANNEX_MARKDOWN);
});

it('leaves the merged cells of an html body as the source writes them', async () => {
  const { result, text } = await call({ format: 'html' });
  expect(result.content).toBe(ACT_HTML);
  expect(text).toContain('<td colspan="2"><p>7,5</p></td>');
  expect(text).not.toContain('←');
});

it('says in the format input what ← means', () => {
  expect(eurlex_get_document.input.shape.format.description).toContain(
    '"←" marks a column merged with the cell to its left',
  );
});
