/**
 * @fileoverview Tests for the legislative-procedure reader: the query it sends for an
 * act's work, and how it reads CELLAR's per-dossier rows back into procedures — the
 * status flags, the reference grammar, the withdrawal date, and the produced acts.
 * @module tests/services/legislative-procedures.test
 */

import { JsonRpcErrorCode, McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it, vi } from 'vitest';
import { BEST_EFFORT_READ_TIMEOUT_MS } from '@/services/cellar-sparql/cellar-read.js';
import type { CellarSparqlService } from '@/services/cellar-sparql/cellar-sparql-service.js';
import {
  fetchLegislativeProcedures,
  fetchLegislativeProceduresBatch,
} from '@/services/cellar-sparql/legislative-procedures.js';
import {
  CELLAR_REQUEST_LIMIT_BYTES,
  sparqlRequestBytes,
} from '@/services/cellar-sparql/sparql-request-body.js';

type Row = Record<string, { type: string; value: string }>;

const WORK = 'http://publications.europa.eu/resource/cellar/b54bd5d0-d809-11e6-ad7c-01aa75ed71a1';

/** The flags a dossier sets, each `true`/`false` as `STR()` of an `xsd:boolean` reads. */
interface Dossier {
  adopted?: string;
  adoptedActs?: string;
  notAdopted?: string;
  pending?: string;
  ref: string;
  withdrawalDate?: string;
  withdrawn?: string;
}

/** One grouped row as CELLAR returns it: unbound aggregates are left out. */
function row({ ref, ...rest }: Dossier): Row {
  return {
    procedureRef: { type: 'literal', value: ref },
    ...Object.fromEntries(
      Object.entries(rest).map(([key, value]) => [key, { type: 'literal', value }]),
    ),
  };
}

/** A dossier with exactly the named flag true and the other three false. */
function flagged(ref: string, flag: 'adopted' | 'withdrawn' | 'pending' | 'notAdopted'): Dossier {
  return {
    ref,
    adopted: 'false',
    withdrawn: 'false',
    pending: 'false',
    notAdopted: 'false',
    adoptedActs: '',
    [flag]: 'true',
  };
}

async function read(rows: Row[]) {
  const query = vi.fn(async (_sparql: string) => rows);
  const { procedures, partialMetadata } = await fetchLegislativeProcedures(
    { query },
    WORK,
    createMockContext(),
  );
  return { procedures, partialMetadata, query };
}

describe('fetchLegislativeProcedures', () => {
  it('reads all three dossier links inside a SELECT DISTINCT subselect beside a CELEX-existence sentinel UNION arm, with no LIMIT', async () => {
    const { query } = await read([]);

    expect(query).toHaveBeenCalledTimes(1);
    const sparql = query.mock.calls[0]?.[0] ?? '';
    // Sentinel arm checks cdm:resource_legal_id_celex on the work via EXISTS (#299).
    expect(sparql).toContain(`VALUES ?work { <${WORK}> }`);
    expect(sparql).toContain(
      'BIND(IF(EXISTS { ?work cdm:resource_legal_id_celex ?_c . }, 1, 0) AS ?hasCelex)',
    );
    /**
     * The proposal's link, the adopted act's link, and the initiating act's link, as
     * three arms of one UNION inside SELECT DISTINCT ?procedure: wrapping the 3-arm
     * UNION in OPTIONAL drops arm 2 (32024R1689) on Virtuoso, and omitting the
     * subselect inside a UNION arm drops arm 1 (52017PC0010).
     */
    expect(sparql).toContain('SELECT DISTINCT ?procedure WHERE {');
    expect(sparql).toContain(
      `{ <${WORK}> cdm:work_part_of_dossier ?procedure . }\n          UNION\n          { ?procedure cdm:dossier_produces_resource_legal <${WORK}> . }\n          UNION\n          { ?procedure cdm:dossier_initiated_by_act_preparatory <${WORK}> . }`,
    );
    // A required join would hide a partial dossier before the replica check (#302).
    expect(sparql).toContain(
      'OPTIONAL { ?procedure cdm:procedure_code_interinstitutional_reference_procedure ?procedureRef . }',
    );
    expect(sparql).toContain('!BOUND(?procedureRef)');
    expect(sparql).toContain('http://publications.europa.eu/resource/procedure/');
    // A dossier not loaded yet holds its class and a date, with no alias of any kind.
    expect(sparql).toContain('FILTER(?_dossierType = cdm:dossier)');
    expect(sparql).toContain('(BOUND(?_dossierType) && !BOUND(?_dossierAlias))');
    for (const [predicate, variable] of [
      ['dossier_adopted-proposal', 'adopted'],
      ['dossier_withdrawn-proposal', 'withdrawn'],
      ['dossier_pending-proposal', 'pending'],
      ['dossier_not-adopted-proposal', 'notAdopted'],
    ]) {
      expect(sparql).toContain(`OPTIONAL { ?procedure cdm:${predicate} ?${variable}Flag . }`);
      expect(sparql).toContain(`(MAX(STR(?${variable}Flag)) AS ?${variable})`);
    }
    expect(sparql).toContain('(MIN(STR(?withdrawalDateValue)) AS ?withdrawalDate)');
    // The withdrawal date and the produced acts are optional: a dossier recording
    // neither is still a procedure. The acts are the ones the dossier produced.
    expect(sparql).toContain(
      '\n      OPTIONAL { ?procedure cdm:dossier_date_withdrawn ?withdrawalDateValue . }\n',
    );
    expect(sparql).toContain(
      '\n      OPTIONAL {\n        ?procedure cdm:dossier_produces_resource_legal ?adoptedAct .\n        ?adoptedAct cdm:resource_legal_id_celex ?adoptedCelex .\n      }\n',
    );
    expect(sparql).toContain('} GROUP BY ?procedure ?procedureRef\n  }\n}');
    // Neither the file status nor the adoption date is read.
    expect(sparql).not.toMatch(/file-status|dossier_date_adopted|LIMIT/);
  });

  it('reads no procedure from a work in none', async () => {
    const { procedures, partialMetadata } = await read([]);
    expect(procedures).toEqual([]);
    expect(partialMetadata).toBe(false);
  });

  it('flags partialMetadata only on explicit hasCelex === "0" and drops sentinel rows cleanly (#299)', async () => {
    const partial = await read([{ hasCelex: { type: 'literal', value: '0' } }]);
    expect(partial.procedures).toEqual([]);
    expect(partial.partialMetadata).toBe(true);

    const fullZero = await read([
      { hasCelex: { type: 'literal', value: '1' }, adoptedActs: { type: 'literal', value: '' } },
    ]);
    expect(fullZero.procedures).toEqual([]);
    expect(fullZero.partialMetadata).toBe(false);

    const fullPopulated = await read([
      { hasCelex: { type: 'literal', value: '1' } },
      row({ ...flagged('2021/0106/COD', 'adopted'), adoptedActs: '32024R1689' }),
    ]);
    expect(fullPopulated.procedures).toEqual([
      { reference: '2021/0106(COD)', status: 'adopted', adopted_acts: ['32024R1689'] },
    ]);
    expect(fullPopulated.partialMetadata).toBe(false);

    const partialPopulated = await read([
      { hasCelex: { type: 'literal', value: '0' } },
      row({ ...flagged('2021/0106/COD', 'adopted'), adoptedActs: '32024R1689' }),
    ]);
    expect(partialPopulated.procedures).toEqual([
      { reference: '2021/0106(COD)', status: 'adopted', adopted_acts: ['32024R1689'] },
    ]);
    expect(partialPopulated.partialMetadata).toBe(true);
  });

  it('52017PC0010: the ePrivacy procedure, withdrawn on 2025-10-06, as CELLAR returns it', async () => {
    const { procedures } = await read([
      row({
        ref: '2017/0003/COD',
        adopted: 'false',
        withdrawn: 'true',
        pending: 'false',
        withdrawalDate: '2025-10-06',
        adoptedActs: '',
      }),
    ]);
    expect(procedures).toEqual([
      { reference: '2017/0003(COD)', status: 'withdrawn', withdrawal_date: '2025-10-06' },
    ]);
  });

  it.each([
    ['adopted', 'adopted'],
    ['withdrawn', 'withdrawn'],
    ['pending', 'pending'],
    ['notAdopted', 'not_adopted'],
  ] as const)('a dossier whose only true flag is %s has status %s', async (flag, status) => {
    const { procedures } = await read([row(flagged('2002/0047/COD', flag))]);
    expect(procedures).toEqual([{ reference: '2002/0047(COD)', status }]);
  });

  it('reads the flags in either lexical form CELLAR serializes a boolean in', async () => {
    const { procedures } = await read([
      row({ ref: '2021/0106/COD', adopted: '1', withdrawn: '0', pending: '0' }),
    ]);
    expect(procedures[0]?.status).toBe('adopted');
  });

  it.each([
    ['no flag true', { adopted: 'false', withdrawn: 'false', pending: 'false' }],
    ['no flag recorded', {}],
    ['adopted and withdrawn', { adopted: 'true', withdrawn: 'true', pending: 'false' }],
    ['withdrawn and pending', { adopted: 'false', withdrawn: 'true', pending: 'true' }],
  ])('a dossier with %s has no status, and keeps its reference and acts', async (_label, flags) => {
    const { procedures } = await read([
      row({ ref: '2014/0298/NLE', adoptedActs: '32015D0001', ...flags }),
    ]);
    expect(procedures).toHaveLength(1);
    expect(procedures[0]).not.toHaveProperty('status');
    expect(procedures[0]).toMatchObject({
      reference: '2014/0298(NLE)',
      adopted_acts: ['32015D0001'],
    });
  });

  it('carries the withdrawal date whenever the withdrawn flag is true, a conflicting status included', async () => {
    const { procedures } = await read([
      // 1995/0146/CNS: adopted 1995-12-08, then flagged withdrawn too.
      row({
        ref: '1995/0146/CNS',
        adopted: 'true',
        withdrawn: 'true',
        pending: 'false',
        withdrawalDate: '1998-12-17',
        adoptedActs: '31995R2870',
      }),
      // A date beside a false withdrawn flag is not a withdrawal.
      row({ ...flagged('2016/0141/COD', 'pending'), withdrawalDate: '2020-01-01' }),
      // Flagged withdrawn with no date recorded.
      row(flagged('2016/0337/CNS', 'withdrawn')),
    ]);
    expect(procedures).toEqual([
      { reference: '1995/0146(CNS)', withdrawal_date: '1998-12-17', adopted_acts: ['31995R2870'] },
      { reference: '2016/0141(COD)', status: 'pending' },
      { reference: '2016/0337(CNS)', status: 'withdrawn' },
    ]);
  });

  it('reads a withdrawal date written as a dateTime to its date', async () => {
    const { procedures } = await read([
      row({ ...flagged('2012/0007/COD', 'withdrawn'), withdrawalDate: '2015-03-07T00:00:00' }),
    ]);
    expect(procedures[0]?.withdrawal_date).toBe('2015-03-07');
  });

  it.each([
    ['2017/0003/COD', '2017/0003(COD)'],
    ['2023/0807/NLE', '2023/0807(NLE)'],
    ['2010/0002/BUD', '2010/0002(BUD)'],
    // A split procedure keeps its lettered number as written, padding included.
    ['2011/341A/COD', '2011/341A(COD)'],
    ['1998/031R/NLE', '1998/031R(NLE)'],
    ['2011/0901A/COD', '2011/0901A(COD)'],
    // Any other shape is returned verbatim.
    ['2010/2001(BUD)', '2010/2001(BUD)'],
    ['2008/0073/', '2008/0073/'],
    ['2017/0003/cod', '2017/0003/cod'],
    ['17/0003/COD', '17/0003/COD'],
    ['2017/0003/COD/X', '2017/0003/COD/X'],
  ])('writes the reference %s as %s', async (stored, cited) => {
    const { procedures } = await read([row({ ref: stored })]);
    expect(procedures).toEqual([{ reference: cited }]);
  });

  it('lists every act a procedure produced, sorted and once each, and none when it links none', async () => {
    const { procedures } = await read([
      row({
        ...flagged('1981/0021/COD', 'adopted'),
        adoptedActs: '31983L0182 31983L0181 31983L0182',
      }),
      row({ ...flagged('2021/0136/COD', 'adopted'), adoptedActs: '' }),
    ]);
    expect(procedures).toEqual([
      {
        reference: '1981/0021(COD)',
        status: 'adopted',
        adopted_acts: ['31983L0181', '31983L0182'],
      },
      { reference: '2021/0136(COD)', status: 'adopted' },
    ]);
  });

  it('52023PC0331: every procedure the work sits in, sorted by reference whatever the row order', async () => {
    const { procedures } = await read([
      row({ ...flagged('2021/0430/CNS', 'pending'), adoptedActs: '' }),
      row({ ...flagged('2018/0135/CNS', 'adopted'), adoptedActs: '32020D2053' }),
    ]);
    expect(procedures).toEqual([
      { reference: '2018/0135(CNS)', status: 'adopted', adopted_acts: ['32020D2053'] },
      { reference: '2021/0430(CNS)', status: 'pending' },
    ]);
  });

  it('32023D2641: three NLE procedures, each producing the act', async () => {
    const { procedures } = await read(
      ['2023/0808/NLE', '2023/0807/NLE', '2023/0806/NLE'].map((ref) =>
        row({ ...flagged(ref, 'adopted'), adoptedActs: '32023D2641' }),
      ),
    );
    expect(procedures.map((p) => p.reference)).toEqual([
      '2023/0806(NLE)',
      '2023/0807(NLE)',
      '2023/0808(NLE)',
    ]);
    for (const procedure of procedures) expect(procedure.adopted_acts).toEqual(['32023D2641']);
  });

  it('skips a row that binds no procedure reference', async () => {
    const { procedures } = await read([
      { celexNumber: { type: 'literal', value: '32016R0679' } },
      row(flagged('2012/0011/COD', 'adopted')),
    ]);
    expect(procedures).toEqual([{ reference: '2012/0011(COD)', status: 'adopted' }]);
  });
});

describe('procedure events (#337)', () => {
  const term = (value: string) => ({ type: 'literal', value });
  const key = (value: string) => ({ type: 'uri', value: `${WORK}.${value}` });
  const first = { ...row(flagged('2018/0135/CNS', 'adopted')), procedure: key('a') };
  const second = {
    ...row({ ...flagged('2021/0430/CNS', 'withdrawn'), withdrawalDate: '2026-10-29' }),
    procedure: key('b'),
  };
  const signature = {
    procedure: first.procedure,
    event: key('01'),
    eventDate: term('2026-09-16'),
    eventLabel: term('Signature'),
  };
  const council = term('Council of the European Union');
  const parliament = term('European Parliament');
  const supplement = {
    procedure: first.procedure,
    event: key('02'),
    eventDate: term('2026-10-02'),
    eventLabel: term('Supplement'),
  };
  const withdrawal = {
    procedure: second.procedure,
    event: key('03'),
    eventDate: term('2026-10-29'),
    eventLabel: term('Withdrawal by Commission'),
  };
  const steps = [
    {
      ...signature,
      institution: parliament,
      eventWork: key('doc1'),
      eventCelex: term('32026R2202'),
    },
    { ...signature, institution: council, eventWork: key('doc2') },
    { ...signature, institution: council, eventWork: key('doc1'), eventCelex: term('32026R2202') },
    supplement,
    { ...supplement, event: key('04') },
    withdrawal,
  ];
  const invoke = (events: Row[], full: boolean) => {
    const query = vi.fn(async (q: string) =>
      q.includes('cdm:event_legal_part_of_dossier') ? events : [second, first],
    );
    return { query, read: fetchLegislativeProcedures({ query }, WORK, createMockContext(), full) };
  };
  it('keeps distinct same-day events, both signing institutions and each document once, independent of row order', async () => {
    const { query, read } = invoke(steps, true);
    const result = await read;
    expect(result.eventsRead).toBe('read');
    const newest = { date: '2026-10-02', event: 'Supplement' };
    const withdrawn = { date: '2026-10-29', event: 'Withdrawal by Commission' };
    expect(result.procedures).toEqual([
      {
        reference: '2018/0135(CNS)',
        status: 'adopted',
        latest_events: [newest, newest],
        events: [
          {
            date: '2026-09-16',
            event: 'Signature',
            institutions: ['Council of the European Union', 'European Parliament'],
            documents: ['32026R2202', `${WORK}.doc2`],
          },
          newest,
          newest,
        ],
      },
      {
        reference: '2021/0430(CNS)',
        status: 'withdrawn',
        withdrawal_date: '2026-10-29',
        latest_events: [withdrawn],
        events: [withdrawn],
      },
    ]);
    expect((await invoke(steps.toReversed(), true).read).procedures).toEqual(result.procedures);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0]?.[0]).toContain('SELECT ?procedureRef ?procedure');
    expect(query.mock.calls[1]?.[0]).toContain(`VALUES ?procedure { <${WORK}.b> <${WORK}.a> }`);
    expect(query).toHaveBeenLastCalledWith(
      expect.stringContaining('cdm:event_legal_contains_work'),
      expect.anything(),
      { timeoutMs: BEST_EFFORT_READ_TIMEOUT_MS },
    );
  });
  it('does not join documents by default or add empty arrays to a procedure without events', async () => {
    const { query, read } = invoke([steps[0]!], false);
    const result = await read;
    expect(result.procedures).toEqual([
      {
        reference: '2018/0135(CNS)',
        status: 'adopted',
        latest_events: [
          { date: '2026-09-16', event: 'Signature', institutions: ['European Parliament'] },
        ],
      },
      { reference: '2021/0430(CNS)', status: 'withdrawn', withdrawal_date: '2026-10-29' },
    ]);
    expect(query.mock.calls[1]?.[0]).not.toContain('cdm:event_legal_contains_work');
  });
  it('marks sparse records as incomplete and retains dated steps without invented labels', async () => {
    const { read } = invoke(
      [
        { procedure: first.procedure, event: key('a'), eventDate: term('1001-01-01') },
        { procedure: first.procedure, event: key('b'), eventDate: term('2026-10-01') },
      ],
      true,
    );
    const result = await read;
    expect(result.eventsRead).toBe('partial');
    expect(result.procedures[0]?.events).toEqual([{ date: '2026-10-01' }]);
  });
  it('never sends an unsafe dossier IRI', async () => {
    const query = vi.fn(async () => [{ ...first, procedure: key('bad> ?s ?p ?o') }]);
    const result = await fetchLegislativeProcedures({ query }, WORK, createMockContext());
    expect(result.eventsRead).toBe('partial');
    expect(query).toHaveBeenCalledTimes(1);
  });
  it('degrades only upstream failures and propagates aborts and bugs', async () => {
    const fail = (error: Error, signal?: AbortSignal) =>
      fetchLegislativeProcedures(
        {
          query: async (q: string) => {
            if (q.includes('cdm:event_legal_part_of_dossier')) throw error;
            return [second];
          },
        },
        WORK,
        createMockContext(signal ? { signal } : {}),
        true,
      );
    const timeout = serviceUnavailable('timeout', { reason: 'sparql_timeout' });
    await expect(fail(timeout)).resolves.toMatchObject({
      eventsRead: 'unread',
      procedures: [
        { reference: '2021/0430(CNS)', status: 'withdrawn', withdrawal_date: '2026-10-29' },
      ],
    });
    await expect(fail(timeout, AbortSignal.abort())).rejects.toBe(timeout);
    const cancelled = new McpError(JsonRpcErrorCode.RequestCancelled, 'Request cancelled');
    await expect(fail(cancelled)).rejects.toBe(cancelled);
    await expect(fail(new TypeError('unexpected'))).rejects.toThrow(TypeError);
  });
});

describe('fetchLegislativeProceduresBatch', () => {
  const WORK_EPRIVACY =
    'http://publications.europa.eu/resource/cellar/b54bd5d0-d809-11e6-ad7c-01aa75ed71a1';
  const WORK_MULTI =
    'http://publications.europa.eu/resource/cellar/f846b904-104b-11ee-b12e-01aa75ed71a1';
  const WORK_GDPR =
    'http://publications.europa.eu/resource/cellar/3e485e15-11bd-11e6-ba9a-01aa75ed71a1';
  const WORK_NONE =
    'http://publications.europa.eu/resource/cellar/7b33d160-973d-4e05-aa52-9272aa2006cc';

  function batchRow(actWork: string, dossier: Dossier): Row {
    return {
      actWork: { type: 'uri', value: actWork },
      ...row(dossier),
    };
  }

  it('sends no query for an empty list or when every URI fails isSafeSparqlIri', async () => {
    const query = vi.fn(async () => [] as Row[]);
    const ctx = createMockContext();

    await expect(fetchLegislativeProceduresBatch({ query }, [], ctx)).resolves.toEqual({
      kind: 'read',
      proceduresByWork: new Map(),
      partialWorks: new Set(),
    });
    await expect(
      fetchLegislativeProceduresBatch(
        { query },
        ['', 'not a uri', 'http://example.org/a> { ?s ?p ?o } <http://x'],
        ctx,
      ),
    ).resolves.toEqual({
      kind: 'read',
      proceduresByWork: new Map(),
      partialWorks: new Set(),
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('wraps VALUES ?actWork and the 3-arm UNION in a SELECT DISTINCT subselect, forwards BEST_EFFORT_READ_TIMEOUT_MS, and deduplicates/filters URIs', async () => {
    const query = vi.fn<CellarSparqlService['query']>(async () => []);
    const ctx = createMockContext();

    await fetchLegislativeProceduresBatch(
      { query },
      [WORK_EPRIVACY, 'http://bad uri>', WORK_GDPR, WORK_EPRIVACY],
      ctx,
    );

    expect(query).toHaveBeenCalledTimes(1);
    const [sparql, passedCtx, options] = query.mock.calls[0] ?? [];
    expect(passedCtx).toBe(ctx);
    expect(options).toEqual({ timeoutMs: BEST_EFFORT_READ_TIMEOUT_MS });
    expect(sparql).toContain('SELECT DISTINCT ?actWork ?procedure WHERE {');
    expect(sparql).toContain(`VALUES ?actWork { <${WORK_EPRIVACY}> <${WORK_GDPR}> }`);
    expect(sparql).toContain('{ ?actWork cdm:work_part_of_dossier ?procedure . }');
    expect(sparql).toContain('{ ?procedure cdm:dossier_produces_resource_legal ?actWork . }');
    expect(sparql).toContain('{ ?procedure cdm:dossier_initiated_by_act_preparatory ?actWork . }');
    expect(sparql).toContain('GROUP BY ?actWork ?procedure ?procedureRef');
    expect(sparql).not.toContain('bad uri');
    expect(sparql).not.toMatch(/withdrawalDate|adoptedActs|file-status|dossier_date_adopted|LIMIT/);
  });

  it('maps each work to sorted { reference, status? } summaries, applying the single-flag status rule and skipping incomplete rows', async () => {
    const query = vi.fn(async () => [
      batchRow(WORK_MULTI, flagged('2021/0430/CNS', 'withdrawn')),
      batchRow(WORK_MULTI, flagged('2018/0135/CNS', 'adopted')),
      batchRow(WORK_EPRIVACY, {
        ref: '2017/0003/COD',
        adopted: '0',
        withdrawn: '1',
        pending: '0',
        notAdopted: '0',
      }),
      // Conflicting flags: status omitted, reference kept.
      batchRow(WORK_GDPR, { ref: '2012/0011/COD', adopted: 'true', withdrawn: 'true' }),
      // Non-standard reference shape kept verbatim, no flags recorded -> no status.
      batchRow(WORK_GDPR, { ref: '2008/0073/' }),
      // Incomplete rows skipped.
      {
        actWork: { type: 'uri', value: WORK_MULTI },
        partialDossier: { type: 'literal', value: '1' },
      },
      { actWork: { type: 'uri', value: WORK_NONE } },
      { procedureRef: { type: 'literal', value: '2020/0001/COD' } },
    ]);

    const readResult = await fetchLegislativeProceduresBatch(
      { query },
      [WORK_EPRIVACY, WORK_MULTI, WORK_GDPR, WORK_NONE],
      createMockContext(),
    );

    expect(readResult.kind).toBe('read');
    if (readResult.kind !== 'read') return;
    expect(readResult.proceduresByWork.get(WORK_MULTI)).toEqual([
      { reference: '2018/0135(CNS)', status: 'adopted' },
      { reference: '2021/0430(CNS)', status: 'withdrawn' },
    ]);
    expect(readResult.proceduresByWork.get(WORK_EPRIVACY)).toEqual([
      { reference: '2017/0003(COD)', status: 'withdrawn' },
    ]);
    expect(readResult.proceduresByWork.get(WORK_GDPR)).toEqual([
      { reference: '2008/0073/' },
      { reference: '2012/0011(COD)' },
    ]);
    expect(readResult.proceduresByWork.has(WORK_NONE)).toBe(false);
    expect(readResult.partialWorks).toEqual(new Set([WORK_MULTI]));
    // Search-row summaries never carry withdrawal_date or adopted_acts.
    for (const list of readResult.proceduresByWork.values()) {
      for (const proc of list) {
        expect(proc).not.toHaveProperty('withdrawal_date');
        expect(proc).not.toHaveProperty('adopted_acts');
      }
    }
  });

  it('splits 100 CELLAR work URIs across chunks under CELLAR_REQUEST_LIMIT_BYTES and merges results', async () => {
    const works = Array.from(
      { length: 100 },
      (_, i) =>
        `http://publications.europa.eu/resource/cellar/${String(i).padStart(8, '0')}-11bd-11e6-ba9a-01aa75ed71a1`,
    );
    const query = vi.fn(async (sparql: string) => {
      expect(sparqlRequestBytes(sparql)).toBeLessThanOrEqual(CELLAR_REQUEST_LIMIT_BYTES);
      const uris = [
        ...sparql.matchAll(/<(http:\/\/publications\.europa\.eu\/resource\/cellar\/[^>]+)>/g),
      ].map((m) => m[1] ?? '');
      return uris.map((uri, idx) =>
        batchRow(uri, flagged(`2024/${String(idx + 1).padStart(4, '0')}/COD`, 'pending')),
      );
    });

    const readResult = await fetchLegislativeProceduresBatch({ query }, works, createMockContext());

    expect(query).toHaveBeenCalledTimes(2);
    expect(readResult.kind).toBe('read');
    if (readResult.kind !== 'read') return;
    expect(readResult.proceduresByWork.size).toBe(100);
    expect(readResult.proceduresByWork.get(works[0]!)).toEqual([
      { reference: '2024/0001(COD)', status: 'pending' },
    ]);
    expect(readResult.proceduresByWork.get(works[99]!)).toBeDefined();
  });

  it('degrades to { kind: "unread" } with a warning on a degradable CELLAR error', async () => {
    const query = vi.fn(async () => {
      throw serviceUnavailable('CELLAR SPARQL query timed out', { reason: 'sparql_timeout' });
    });
    const ctx = createMockContext();
    const warn = vi.spyOn(ctx.log, 'warning');

    const readResult = await fetchLegislativeProceduresBatch({ query }, [WORK_EPRIVACY], ctx);

    expect(readResult).toEqual({ kind: 'unread' });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('propagates caller cancellation, RequestCancelled, and non-McpError failures', async () => {
    const controller = new AbortController();
    controller.abort();
    const abortedCtx = createMockContext({ signal: controller.signal });
    const timeoutQuery = vi.fn(async () => {
      throw serviceUnavailable('timed out', { reason: 'sparql_timeout' });
    });
    await expect(
      fetchLegislativeProceduresBatch({ query: timeoutQuery }, [WORK_EPRIVACY], abortedCtx),
    ).rejects.toThrow('timed out');

    const cancelledQuery = vi.fn(async () => {
      throw new McpError(JsonRpcErrorCode.RequestCancelled, 'Request cancelled');
    });
    await expect(
      fetchLegislativeProceduresBatch(
        { query: cancelledQuery },
        [WORK_EPRIVACY],
        createMockContext(),
      ),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });

    const bugQuery = vi.fn(async () => {
      throw new TypeError('unexpected internal bug');
    });
    await expect(
      fetchLegislativeProceduresBatch({ query: bugQuery }, [WORK_EPRIVACY], createMockContext()),
    ).rejects.toThrow(TypeError);
  });
});
