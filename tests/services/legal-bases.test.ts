/** @fileoverview Batched search legal bases at the CELLAR request boundary. */
import { JsonRpcErrorCode, McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { expect, it, vi } from 'vitest';
import { BEST_EFFORT_READ_TIMEOUT_MS } from '@/services/cellar-sparql/cellar-read.js';
import { fetchLegalBases } from '@/services/cellar-sparql/legal-bases.js';
import {
  CELLAR_REQUEST_LIMIT_BYTES,
  sparqlRequestBytes,
} from '@/services/cellar-sparql/sparql-request-body.js';
import { CELLAR } from '../fixtures/cellar-works.js';

const work = `${CELLAR}dc8116a1-3fe6-11ef-865a-01aa75ed71a1`;
const unsafe = `${work}> ?s ?p ?o .`;

it('deduplicates before chunking, skips unsafe IRIs and preserves bases from every chunk', async () => {
  const works = Array.from(
    { length: 100 },
    (_, i) => work.slice(0, -3) + String(i).padStart(3, '0'),
  );
  const query = vi.fn(async (q: string) => {
    expect(sparqlRequestBytes(q)).toBeLessThanOrEqual(CELLAR_REQUEST_LIMIT_BYTES);
    expect(q).not.toContain(unsafe);
    expect(q).toContain('OPTIONAL { ?actWork cdm:resource_legal_id_celex ?ownCelex . }');
    expect(q).toContain('?actWork cdm:resource_legal_based_on_resource_legal ?legalBasis');
    expect(q).toContain('OPTIONAL { ?legalBasis cdm:resource_legal_id_celex ?basisCelex . }');
    expect(q).not.toContain('LIMIT');
    return works.flatMap((uri, index) => {
      if (!q.includes(uri)) return [];
      expect(q.split(uri)).toHaveLength(2);
      return [
        {
          actWork: { type: 'uri', value: uri },
          ownCelex: { type: 'literal', value: '32024R1689' },
          legalBasis: { type: 'uri', value: CELLAR + index },
        },
      ];
    });
  });
  const ctx = createMockContext();
  const result = await fetchLegalBases({ query }, [...works, ...works, unsafe], ctx);
  expect(query).toHaveBeenCalledTimes(2);
  expect(query).toHaveBeenCalledWith(expect.any(String), ctx, {
    timeoutMs: BEST_EFFORT_READ_TIMEOUT_MS,
  });
  expect(result).toEqual({
    kind: 'read',
    partialWorks: new Set([unsafe]),
    basesByWork: new Map(works.map((uri, i) => [uri, [CELLAR + i]])),
  });
});

it('flags a source missing from the response as well as unsafe and absent identifiers', async () => {
  const query = vi.fn().mockResolvedValue([]);
  expect(await fetchLegalBases({ query }, [work, unsafe, ''], createMockContext())).toEqual({
    kind: 'read',
    basesByWork: new Map(),
    partialWorks: new Set([work, unsafe, '']),
  });
});

it('never sends an empty or unsafe batch', async () => {
  const query = vi.fn();
  await fetchLegalBases({ query }, [unsafe], createMockContext());
  await fetchLegalBases({ query }, [], createMockContext());
  expect(query).not.toHaveBeenCalled();
});

it('propagates caller abort, RequestCancelled and unexpected failures', async () => {
  const controller = new AbortController();
  const outage = serviceUnavailable('CELLAR unavailable', { reason: 'sparql_unavailable' });
  const query = vi
    .fn()
    .mockRejectedValueOnce(new McpError(JsonRpcErrorCode.RequestCancelled, 'Cancelled'))
    .mockRejectedValueOnce(new TypeError('Unexpected'))
    .mockRejectedValueOnce(outage);
  const read = () =>
    fetchLegalBases({ query }, [work], createMockContext({ signal: controller.signal }));
  await expect(read()).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
  await expect(read()).rejects.toBeInstanceOf(TypeError);
  controller.abort();
  await expect(read()).rejects.toBe(outage);
});
