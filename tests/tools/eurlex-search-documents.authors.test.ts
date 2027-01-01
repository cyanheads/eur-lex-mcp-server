/**
 * @fileoverview Creator identity selection and the request-size fallback.
 * @module tests/tools/eurlex-search-documents.authors.test
 */
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, expect, it, vi } from 'vitest';
import { eurlex_search_documents } from '@/mcp-server/tools/definitions/eurlex-search-documents.tool.js';
import { sparqlRequestBytes } from '@/services/cellar-sparql/sparql-request-body.js';

const query = vi.fn();
vi.mock('@/services/cellar-sparql/cellar-sparql-service.js', async (original) => ({
  ...(await original<typeof import('@/services/cellar-sparql/cellar-sparql-service.js')>()),
  getCellarSparqlService: () => ({ query, queryWithContinuation: query, maxResults: 100 }),
}));
const authority = 'http://publications.europa.eu/resource/authority/corporate-body/';
const court = 'http://publications.europa.eu/resource/cellar/06234cad-d720-11e5-8fea-01aa75ed71a1';
const author = (value: string) => ({ agent: { type: 'uri', value } });
const page = () =>
  query.mock.calls.map(([q]) => String(q)).find((q) => q.includes('GROUP BY ?celexNumber'));
beforeEach(() => {
  query.mockReset().mockResolvedValue([]);
});
it.each([
  {},
  { date_from: '2020-02-01' },
  { effective_from: '2027-01-01' },
  { published_to: '2022-01-01' },
])('resolves labels before paging %j', async (dates) => {
  query.mockResolvedValueOnce([author(`${authority}ECB`), author(court)]);
  const result = await runToolContract(eurlex_search_documents, {
    author_institution: 'Central Bank',
    keyword: 'Payment',
    in_force: true,
    ...dates,
  });
  expect(result.isError).toBeFalsy();
  expect(query.mock.calls[0]?.[0]).toContain(`?agentLabel bif:contains "'Central Bank'"`);
  expect(query.mock.calls[0]?.[0]).toContain(`?courtName bif:contains "'Central Bank'"`);
  expect(page()).toContain('VALUES ?agent');
  expect(page()).toContain(':ECB');
  expect(page()).toContain(`<${court}>`);
  expect(page()).toContain('?work cdm:work_created_by_agent ?agent');
  expect(page()).toContain('?kwTitle bif:contains');
  expect(page()).not.toContain('?agentLabel');
  expect(result.structuredContent).toMatchObject({
    total: 0,
    query_echo: { author_institution: 'Central Bank' },
  });
  expect(JSON.stringify(result.content)).toContain('Central Bank');
});
it('skips the page on a proven miss and preserves loading and broadening advice', async () => {
  query.mockResolvedValue([{ incompleteActs: { type: 'literal', value: '2' } }]);
  const result = await runToolContract(eurlex_search_documents, {
    author_institution: 'Unknown institution',
  });
  expect(page()).toBeUndefined();
  expect(result.structuredContent).toMatchObject({
    total: 0,
    notice: expect.stringContaining('2 recently modified'),
  });
  expect(JSON.stringify(result.content)).toContain('different author_institution');
});
it('preserves the indexed match if a full VALUES list would exceed the byte limit', async () => {
  query.mockResolvedValueOnce(
    Array.from({ length: 500 }, (_, i) => author(`${authority}COUNCIL_WORKING_GROUP_${i}`)),
  );
  await runToolContract(eurlex_search_documents, {
    author_institution: 'Council',
    keyword: 'privacy',
  });
  expect(query).toHaveBeenCalledTimes(2);
  expect(page()).toContain(`?courtName bif:contains "'Council'"`);
  expect(page()).toContain('?agentLabel');
  expect(page()).not.toContain('VALUES ?agent');
  expect(sparqlRequestBytes(page() ?? '')).toBeLessThanOrEqual(8192);
});
it('never copies an unusable IRI into the page', async () => {
  query.mockResolvedValueOnce([author(`${authority}ECB`), author('http://invalid/> } UNION {')]);
  await runToolContract(eurlex_search_documents, { author_institution: 'ECB' });
  expect(page()).toContain('?agentLabel');
  expect(page()).not.toContain('http://invalid');
});
it('preserves a failed resolution as an error', async () => {
  query.mockRejectedValueOnce(
    serviceUnavailable('CELLAR unavailable', { reason: 'sparql_unavailable' }),
  );
  const result = await runToolContract(eurlex_search_documents, { author_institution: 'ECB' });
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason: 'sparql_unavailable' } },
  });
  expect(JSON.stringify(result.content)).toContain('sparql_unavailable');
  expect(page()).toBeUndefined();
});
