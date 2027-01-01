/** @fileoverview National metadata at the CELLAR batch boundary (#335). */
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { expect, it, vi } from 'vitest';
import { fetchNationalDecisions } from '@/services/cellar-sparql/national-decisions.js';
import {
  CELLAR_REQUEST_LIMIT_BYTES,
  sparqlRequestBytes,
} from '@/services/cellar-sparql/sparql-request-body.js';
import { CELLAR } from '../fixtures/cellar-works.js';

const works = Array.from({ length: 100 }, (_, i) => ({
  celex_number: '82025DE0327(51)',
  work_uri: `${CELLAR}${String(i).padStart(36, '0')}`,
}));
it('reads only unique national decisions, sorts country codes and discloses incomplete reads', async () => {
  const query = vi.fn(async (q: string) => {
    expect(sparqlRequestBytes(q)).toBeLessThanOrEqual(CELLAR_REQUEST_LIMIT_BYTES);
    expect(q).not.toContain('unsafe');
    expect(q).not.toContain('legislation');
    return works.flatMap(({ work_uri }, i) => {
      if (!q.includes(work_uri)) return [];
      expect(q.split(work_uri)).toHaveLength(2);
      return [
        'country/USA',
        'country/CHE',
        'country/USA',
        'corporate-body/EFTA_SUC',
        'country/',
        'country/DNK/ENG',
      ].map((code, index) => ({
        nationalWork: { type: 'uri', value: work_uri },
        nationalTitle: { type: 'literal', value: index ? '   ' : `Title ${i}` },
        nationalCountry: {
          type: 'uri',
          value: `http://publications.europa.eu/resource/authority/${code}`,
        },
        nationalEcli: { type: 'literal', value: index ? '' : 'ECLI:TEST' },
      }));
    });
  });
  const result = await fetchNationalDecisions(
    { query },
    [
      ...works,
      ...works,
      { celex_number: '82000XX1234', work_uri: 'http://example.org/unsafe>' },
      { celex_number: '32016R0679', work_uri: `${CELLAR}legislation` },
    ],
    createMockContext(),
  );
  expect(query).toHaveBeenCalledTimes(2);
  expect(result.byWork.size).toBe(100);
  expect(result.notice).toContain('may be missing');
  for (const [i, { work_uri }] of works.entries())
    expect(result.byWork.get(work_uri)).toEqual({
      countries: ['CHE', 'USA'],
      title: `Title ${i}`,
      ecli: 'ECLI:TEST',
    });
});

it('degrades CELLAR failures but propagates caller cancellation and programming errors', async () => {
  const failure = serviceUnavailable('unavailable');
  const query = vi.fn().mockRejectedValue(failure);
  const result = await fetchNationalDecisions({ query }, works, createMockContext());
  expect(result.byWork.size).toBe(0);
  expect(result.notice).toContain('Retry');
  await expect(
    fetchNationalDecisions({ query }, works, createMockContext({ signal: AbortSignal.abort() })),
  ).rejects.toBe(failure);
  const bug = new TypeError();
  query.mockRejectedValue(bug);
  await expect(fetchNationalDecisions({ query }, works, createMockContext())).rejects.toBe(bug);
});
