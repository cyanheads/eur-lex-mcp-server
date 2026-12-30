/** @fileoverview Work-based paging and graph evidence on both relation surfaces (#310–312). */
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eurlex_document_relations_resource } from '@/mcp-server/resources/definitions/eurlex-document-relations.resource.js';
import { eurlex_get_relations } from '@/mcp-server/tools/definitions/eurlex-get-relations.tool.js';
import { initCellarSparqlService } from '@/services/cellar-sparql/cellar-sparql-service.js';
import { traverseRelations } from '@/services/cellar-sparql/relation-traversal.js';
import { CELLAR, isResolutionQuery, resolutionRows } from '../fixtures/cellar-works.js';
import { readCommonMark } from '../helpers/commonmark.js';

const literal = (value: string) => ({ type: 'literal', value });
const row = (celex: string) => ({
  relatedWork: { type: 'uri', value: CELLAR + celex },
  direction: literal('incoming'),
  relatedCelexSample: literal(celex),
});
const queries: string[] = [];
let answer: (q: string) => unknown[] | Response;
beforeEach(() => {
  queries.length = 0;
  initCellarSparqlService({} as AppConfig, {} as StorageService, {
    cellarSparqlEndpoint: 'http://test.invalid/sparql',
    eurLexContentBaseUrl: 'http://test.invalid',
    sparqlQueryTimeoutMs: 5000,
    maxSparqlResults: 100,
  });
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const q = String(init.body);
    queries.push(q);
    const bindings = isResolutionQuery(q) ? resolutionRows(q) : answer(q);
    return bindings instanceof Response
      ? bindings
      : Response.json({ head: { vars: [] }, results: { bindings } });
  });
});
afterEach(() => vi.unstubAllGlobals());
async function call(relation_types: string[], args: Record<string, unknown> = {}) {
  const result = await runToolContract(eurlex_get_relations, {
    celex_number: '32016R0679',
    relation_types,
    ...args,
  });
  const text = readCommonMark(
    result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
  );
  expect(result.isError, text).toBeFalsy();
  return { data: result.structuredContent, text };
}
it.each([0, 5])(
  'keeps incomplete-work evidence outside the relation page at offset %i (#322)',
  async (offset) => {
    const uri = `${CELLAR}b508fa82-fe71-11f1-b38b-01aa75ed71a1`;
    answer = (q) =>
      q.includes('?relatedWork cdm:resource_legal_amends_resource_legal <') && q.includes('OFFSET')
        ? [{ incompleteWork: { type: 'uri', value: uri } }, row('32026R2635')]
        : [];
    const { data, text } = await call(['amended_by'], { limit: 1, offset, related_sectors: ['3'] });
    expect(data).toMatchObject({
      total: 1,
      has_more: false,
      relations: [{ related_celex_number: '32026R2635' }],
      notice: expect.stringContaining(uri),
    });
    expect(text).toContain(uri);
    expect(text).toContain('amended_by');
    const page = queries.find((q) => q.includes('?incompleteWork'));
    expect(page).toContain('?incompleteWork a cdm:legislation_secondary');
    expect(page).toContain('FILTER NOT EXISTS { ?incompleteWork cdm:work_date_document');
    const summary = await eurlex_document_relations_resource.handler(
      { celexNumber: '32016R0679' },
      createMockContext({ errors: eurlex_document_relations_resource.errors }),
    );
    expect(summary).toMatchObject({ total: 1, notice: expect.stringContaining(uri) });
  },
);

it('keeps the existing adopted_by page restricted to full adoption', async () => {
  answer = (q) =>
    q.includes('cdm:resource_legal_adopts_resource_legal') ? [row('32026R1744')] : [];
  const { data, text } = await call(['adopted_by'], { celex_number: '52025PC0836' });
  expect(data).toMatchObject({ total: 1, relations: [{ related_celex_number: '32026R1744' }] });
  expect(text).toContain('32026R1744');
  expect(queries.join(' ')).not.toContain('partially_adopts');
});

it('groups notice actions and returns only judgments and orders, including joined rulings', async () => {
  const notice = '62022CN0064';
  answer = (q) => {
    if (q.includes('case-law_joins_case_court'))
      return [
        '62022CJ0026',
        '62022CJ0026',
        '62022CC0026',
        '62022TJ0026',
        '62022CJ0026_RES',
        '62022CJ0026(01)_SUM',
        '62022CO0026_INF',
      ].map((id) => ({
        joinedCase: { type: 'uri', value: 'http://publications.europa.eu/resource/case/C-64%2F22' },
        ruling: literal(id),
      }));
    if (q.includes('?location WHERE'))
      return [{ relatedWork: row(notice).relatedWork, location: literal('A82') }];
    if (q.includes('communication_case_new'))
      return [
        { ...row(notice), caseActions: literal('partial_annulment annulment') },
        row('62021CN0300'),
      ];
    return [];
  };
  const { data, text } = await call(['lodged_case'], {
    article: 'Article 82',
    related_sectors: ['6'],
    limit: 1,
  });
  expect(data).toMatchObject({
    total: 1,
    has_more: true,
    next_offset: 1,
    relations: [
      {
        case_actions: ['annulment', 'partial_annulment'],
        provisions: ['A82'],
        rulings: ['62022CJ0026'],
      },
    ],
  });
  for (const v of ['annulment', 'partial_annulment', 'A82', '62022CJ0026'])
    expect(text).toContain(v);
  expect(text).not.toContain('62022CC0026');
  expect(queries.find((q) => q.includes('OFFSET 0'))).toMatch(
    /annotatedProperty[\s\S]*articleLocation[\s\S]*LIMIT 2/,
  );
});
it('reads the notices up to early 2015 through the predicates CELLAR links them by', async () => {
  answer = (q) =>
    q.includes('?direction') &&
    q.includes('?relatedWork a cdm:communication_case_new .') &&
    q.includes('(cdm:case-law_requests_interpretation_resource_legal "preliminary_question")') &&
    q.includes('(cdm:case-law_requests_annulment_of_resource_legal "annulment")')
      ? [{ ...row('62012CN0293'), caseActions: literal('preliminary_question') }]
      : [];
  const { data, text } = await call(['lodged_case'], { celex_number: '32006L0024' });
  expect(data).toMatchObject({
    relations: [{ related_celex_number: '62012CN0293', case_actions: ['preliminary_question'] }],
  });
  expect(text).toContain('62012CN0293');
});
it('reports procedure summaries alongside both partial adopting acts', async () => {
  const proposal = '52016PC0850';
  answer = (q) => {
    if (q.includes('proposes_to_amend')) return [row(proposal)];
    if (q.includes('partially_adopts'))
      return ['32019R0876', '32017R2395', '32017R2395'].map((v) => ({
        actWork: row(proposal).relatedWork,
        adopterCelex: literal(v),
      }));
    if (q.includes('dossier_pending-proposal'))
      return [
        {
          actWork: row(proposal).relatedWork,
          procedureRef: literal('2016/0360/COD'),
          adopted: literal('true'),
          pending: literal('true'),
        },
      ];
    return [];
  };
  const { data, text } = await call(['amendment_proposed_by']);
  expect(data).toMatchObject({
    total: 1,
    relations: [
      { procedures: [{ reference: '2016/0360(COD)' }], adopted_by: ['32017R2395', '32019R0876'] },
    ],
  });
  for (const v of ['2016/0360(COD)', '32017R2395', '32019R0876']) expect(text).toContain(v);
  expect(text).not.toContain('pending');
});
it('keeps references distinct on the same procedure member and counts the sentinel by work', async () => {
  answer = (q) =>
    q.includes('dossier_contains_work')
      ? ['2021/0430/CNS', '2018/0135/CNS', '2021/0430/CNS'].map((v) => ({
          ...row('52023SC0331'),
          procedureRef: literal(v),
        }))
      : [];
  const { data, text } = await call(['procedure_documents'], {
    celex_number: '52023PC0331',
    limit: 1,
  });
  expect(data).toMatchObject({
    total: 1,
    has_more: false,
    relations: [{ procedure_references: ['2018/0135(CNS)', '2021/0430(CNS)'] }],
  });
  expect(text).toContain('2018/0135(CNS)');
  expect(text).toContain('2021/0430(CNS)');
});
it('requires a described member before counting the last row of the sort window', async () => {
  answer = (q) =>
    q.includes('dossier_contains_work')
      ? [{ ...row('52023SC0331'), procedureRef: literal('2021/0430/CNS') }]
      : [];
  const { data, text } = await call(['procedure_documents'], {
    offset: 9999,
    limit: 100,
    related_sectors: ['5'],
  });
  expect(data).toMatchObject({ total: 1, has_more: false });
  const page = queries.find((q) => q.includes('dossier_contains_work'));
  expect(page).toMatch(/\?relatedWork \?property \?object \.[\s\S]*LIMIT 1 OFFSET 9999/);
  expect(text).toContain('?work ?property ?object .');
});

it.each(['1', '0'])(
  'warns about a missing reference with marker %s on an otherwise empty page and resource',
  async (flag) => {
    answer = (q) => (q.includes('dossier_contains_work') ? [{ _partial: literal(flag) }] : []);
    const { data, text } = await call(['procedure_documents']);
    expect(data).toMatchObject({
      total: 0,
      empty_relation_types: ['procedure_documents'],
      notice: expect.stringContaining('missing a dossier reference'),
    });
    expect(text).toContain('missing a dossier reference');
    expect(text).not.toContain('has no CDM relations');
    const summary = await eurlex_document_relations_resource.handler(
      { celexNumber: '32016R0679' },
      createMockContext({ errors: eurlex_document_relations_resource.errors }),
    );
    expect(summary).toMatchObject({
      total: 0,
      notice: expect.stringContaining('missing a dossier reference'),
    });
  },
);

it('keeps a full page of members and excludes the marker from continuation', async () => {
  const member = { ...row('52021SC0085'), procedureRef: literal('2021/0106/COD') };
  answer = (q) => (q.includes('dossier_contains_work') ? [member] : []);
  const complete = await call(['procedure_documents'], { limit: 1 });
  expect(complete.data).toMatchObject({ total: 1, has_more: false, empty_relation_types: [] });
  expect(complete.text).not.toContain('missing a dossier reference');
  expect(queries.join(' ')).toContain('FILTER(?_partial = 1)');

  answer = (q) => (q.includes('dossier_contains_work') ? [member, { _partial: literal('0') }] : []);
  const { data, text } = await call(['procedure_documents'], { limit: 1 });
  expect(data).toMatchObject({
    total: 1,
    has_more: false,
    empty_relation_types: [],
    notice: expect.stringContaining('missing a dossier reference'),
    relations: [{ procedure_references: ['2021/0106(COD)'] }],
  });
  expect(text).toContain('missing a dossier reference');
  const summary = await eurlex_document_relations_resource.handler(
    { celexNumber: '32024R1689' },
    createMockContext({ errors: eurlex_document_relations_resource.errors }),
  );
  expect(summary).toMatchObject({
    total: 1,
    truncated: false,
    notice: expect.stringContaining('missing a dossier reference'),
  });
});

it('keeps the notices, actions and proposal rows when separate enrichment reads fail', async () => {
  answer = (q) => {
    if (
      q.includes('case-law_joins_case_court') ||
      q.includes('dossier_pending-proposal') ||
      q.includes('partially_adopts') ||
      q.includes('?location WHERE')
    )
      return new Response('Forbidden', { status: 403 });
    if (q.includes('communication_case_new'))
      return [{ ...row('62021CN0300'), caseActions: literal('preliminary_question') }];
    if (q.includes('proposes_to_amend')) return [row('52009AP0281')];
    return [];
  };
  const { data, text } = await call(['lodged_case', 'amendment_proposed_by']);
  expect(data).toMatchObject({
    total: 2,
    relations: [
      { case_actions: ['preliminary_question'] },
      { related_celex_number: '52009AP0281' },
    ],
  });
  for (const phrase of [
    'did not return rulings',
    'incomplete adopting act',
    'incomplete amendment proposal',
    'did not return the provisions',
  ]) {
    expect(data).toMatchObject({ notice: expect.stringContaining(phrase) });
    expect(text).toContain(phrase);
  }
});

it.each(['lodged_case', 'amendment_proposed_by'] as const)(
  'propagates cancellation during %s enrichment',
  async (type) => {
    const cancelled = new McpError(JsonRpcErrorCode.RequestCancelled, 'Cancelled');
    const svc = {
      query: async () => {
        throw cancelled;
      },
      queryWithContinuation: async () => [row('62021CN0300')],
    };
    await expect(
      traverseRelations(svc, `${CELLAR}source`, [type], createMockContext(), { perTypeLimit: 1 }),
    ).rejects.toBe(cancelled);
  },
);

it('rejects an article on notices without sector 6 and points to recovery', async () => {
  answer = () => [];
  const response = await runToolContract(eurlex_get_relations, {
    celex_number: '32016R0679',
    article: '82',
    related_sectors: ['5'],
    relation_types: ['lodged_case'],
  });
  expect(response.structuredContent).toMatchObject({
    error: {
      data: {
        reason: 'article_not_applicable',
        recovery: { hint: expect.stringContaining('lodged_case') },
      },
    },
  });
  expect(queries).toHaveLength(0);
});

it('chunks 100 notices inside the POST budget and retains multiple direct orders across the chunks', async () => {
  const notices = Array.from({ length: 100 }, (_, i) => String(i + 1).padStart(4, '0'));
  answer = (q) => {
    if (q.includes('case-law_joins_case_court'))
      return notices.flatMap((n) =>
        q.includes(`62021CO${n}*`)
          ? ['', '(01)'].map((suffix) => ({ ruling: literal(`62021CO${n}${suffix}`) }))
          : [],
      );
    if (q.includes('OFFSET'))
      return notices.map((n) => ({
        ...row(`62021CN${n}`),
        caseActions: literal('failure_of_obligation'),
      }));
    return [];
  };
  const { data, text } = await call(['lodged_case'], { limit: 101 });
  expect(data).toMatchObject({
    total: 100,
    has_more: false,
    relations: notices.map((n) => ({ rulings: [`62021CO${n}`, `62021CO${n}(01)`] })),
  });
  expect(text).toContain('62021CO0100(01)');
  const reads = queries.filter((q) => q.includes('case-law_joins_case_court'));
  expect(reads.length).toBeGreaterThan(1);
  expect(reads.length).toBeLessThan(100);
  for (const q of reads) expect(Buffer.byteLength(q)).toBeLessThanOrEqual(8192);
});

/** The types a call over every type reads without depending on them, each with its page query. */
const OPTIONAL_TYPES = {
  declares_valid: (q: string) =>
    q.includes('> cdm:case-law_declares_valid_resource_legal ?relatedWork'),
  declared_valid_by: (q: string) =>
    q.includes('?relatedWork cdm:case-law_declares_valid_resource_legal <'),
  lodged_case: (q: string) => q.includes('?actionPredicate ?action') && q.includes('OFFSET'),
  proposes_to_amend: (q: string) =>
    q.includes('> cdm:resource_legal_proposes_to_amend_resource_legal ?relatedWork'),
  amendment_proposed_by: (q: string) =>
    q.includes('?relatedWork cdm:resource_legal_proposes_to_amend_resource_legal <'),
  procedure_documents: (q: string) => q.includes('?memberType') && q.includes('OFFSET'),
};
const optionalTypes = Object.keys(OPTIONAL_TYPES) as (keyof typeof OPTIONAL_TYPES)[];
const isAmendedBy = (q: string) =>
  q.includes('?relatedWork cdm:resource_legal_amends_resource_legal <') && q.includes('OFFSET');

/** A call naming no type, on both surfaces. */
async function callEveryType(args: Record<string, unknown> = {}) {
  const result = await runToolContract(eurlex_get_relations, {
    celex_number: '32016R0679',
    ...args,
  });
  const text = readCommonMark(
    result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n'),
  );
  expect(result.isError, text).toBeFalsy();
  return {
    data: result.structuredContent as { empty_relation_types: string[]; notice?: string },
    text,
  };
}

describe('a type CELLAR does not return on a call that names none', () => {
  const faults = {
    'a row without a related work': () =>
      Response.json({ head: { vars: ['relatedWork'] }, results: { bindings: [{}] } }),
    'HTTP 403': () => new Response('Forbidden', { status: 403 }),
    'an empty HTTP 202': () => new Response('', { status: 202 }),
    'a rejected query': () =>
      new Response('Virtuoso 37000 Error SP030: SPARQL compiler', { status: 400 }),
  };
  const cases = optionalTypes.flatMap((type) =>
    Object.entries(faults).map(([name, fault]) => [type, name, fault] as const),
  );

  it.each(cases)('keeps the other types when %s answers %s', async (type, _name, fault) => {
    answer = (q) => (OPTIONAL_TYPES[type](q) ? fault() : isAmendedBy(q) ? [row('32018R1725')] : []);
    const { data, text } = await callEveryType();
    expect(data).toMatchObject({
      total: 1,
      relations: [{ relation_type: 'amended_by', related_celex_number: '32018R1725' }],
      requested_relation_types: expect.arrayContaining([type]),
    });
    expect(data.empty_relation_types).not.toContain(type);
    for (const other of optionalTypes.filter((t) => t !== type))
      expect(data.empty_relation_types).toContain(other);
    const notice = `CELLAR did not return ${type}, so no rows of it are listed here, whether or not CELLAR holds any. To read it or see CELLAR's error, call again with relation_types ["${type}"] and offset 0.`;
    expect(data.notice).toContain(notice);
    expect(text).toContain(notice);
    expect(text).toContain('32018R1725');
  });

  it('never reads as an act with no relations', async () => {
    answer = (q) => (OPTIONAL_TYPES.lodged_case(q) ? faults['HTTP 403']() : []);
    const { data, text } = await callEveryType({ article: '82', related_sectors: ['3', '6'] });
    expect(data).toMatchObject({ total: 0 });
    expect(data.empty_relation_types).not.toContain('lodged_case');
    expect(data.notice).toContain('CELLAR did not return lodged_case');
    for (const claim of [
      'has no CDM relations',
      'No lodged_case notices',
      'interprets, lodged_case',
    ])
      expect(text).not.toContain(claim);
    // The generic sentence of a call without filters is withheld as well.
    const plain = await callEveryType();
    expect(plain.data).toMatchObject({ total: 0 });
    expect(plain.text).not.toContain('has no CDM relations');
  });

  it('names every missing type and the page to read them on', async () => {
    answer = (q) =>
      optionalTypes.some((type) => OPTIONAL_TYPES[type](q))
        ? faults['HTTP 403']()
        : isAmendedBy(q)
          ? [row('32018R1725')]
          : [];
    const { data } = await callEveryType({ offset: 10 });
    expect(data.notice).toContain(
      'CELLAR did not return declares_valid, declared_valid_by, lodged_case, proposes_to_amend, amendment_proposed_by, and procedure_documents, so no rows of them are listed here, whether or not CELLAR holds any. To read them or see CELLAR\'s error, call again with relation_types ["declares_valid","declared_valid_by","lodged_case","proposes_to_amend","amendment_proposed_by","procedure_documents"] and offset 10.',
    );
  });

  it.each(optionalTypes)('fails a call that names %s', async (type) => {
    answer = (q) => (OPTIONAL_TYPES[type](q) ? faults['HTTP 403']() : []);
    const result = await runToolContract(eurlex_get_relations, {
      celex_number: '32016R0679',
      relation_types: [type],
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'sparql_unavailable' } },
    });
  });

  it('still fails when an older type is not returned', async () => {
    answer = (q) => (isAmendedBy(q) ? faults['HTTP 403']() : []);
    const result = await runToolContract(eurlex_get_relations, { celex_number: '32016R0679' });
    expect(result.isError).toBe(true);
  });

  it.each(optionalTypes)('keeps the summary resource when %s is missing', async (type) => {
    answer = (q) =>
      OPTIONAL_TYPES[type](q) ? faults['HTTP 403']() : isAmendedBy(q) ? [row('32018R1725')] : [];
    const summary = await eurlex_document_relations_resource.handler(
      { celexNumber: '32016R0679' },
      createMockContext({ errors: eurlex_document_relations_resource.errors }),
    );
    expect(summary).toMatchObject({
      total: 1,
      relations: [{ related_celex_number: '32018R1725' }],
      notice: expect.stringContaining(
        `CELLAR did not return ${type}, so no rows of it are listed here, whether or not CELLAR holds any. To read it or see CELLAR's error, call eurlex_get_relations with relation_types ["${type}"].`,
      ),
    });
  });

  it.each([
    ...optionalTypes.map((type) => ({ type, budgetMs: 55_000, waitMs: 15_000 })),
    { type: 'declares_valid', budgetMs: 420, waitMs: 210 },
    { type: 'declared_valid_by', budgetMs: 420, waitMs: 210 },
  ] as const)(
    'reserves time for provisions when $type hangs under a $budgetMs ms budget',
    async ({ type, budgetMs, waitMs }) => {
      initCellarSparqlService({} as AppConfig, {} as StorageService, {
        cellarSparqlEndpoint: 'http://test.invalid/sparql',
        eurLexContentBaseUrl: 'http://test.invalid',
        sparqlQueryTimeoutMs: budgetMs,
        maxSparqlResults: 100,
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        const answered = globalThis.fetch;
        vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
          OPTIONAL_TYPES[type](String(init.body))
            ? new Promise((_resolve, reject) => {
                init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
              })
            : answered(url, init),
        );
        answer = (q) => {
          if (q.includes('?location WHERE'))
            return [{ relatedWork: row('32018R1725').relatedWork, location: literal('A82') }];
          return isAmendedBy(q) ? [row('32018R1725')] : [];
        };
        let settled: Awaited<ReturnType<typeof callEveryType>> | undefined;
        const pending = callEveryType().then((value) => {
          settled = value;
        });
        await vi.advanceTimersByTimeAsync(waitMs - 1);
        expect(settled).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toBeDefined();
        await pending;
        expect(settled?.data).toMatchObject({
          total: 1,
          relations: [{ related_celex_number: '32018R1725', provisions: ['A82'] }],
          notice: expect.stringContaining(`CELLAR did not return ${type}`),
        });
        expect(settled?.text).toContain('A82');
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('ends with the caller’s cancellation, never as a missing type', async () => {
    const controller = new AbortController();
    const cancelled = new Error('caller cancelled');
    const svc = {
      query: async () => {
        controller.abort(cancelled);
        throw cancelled;
      },
      queryWithContinuation: async () => [],
    };
    await expect(
      traverseRelations(
        svc,
        `${CELLAR}source`,
        ['cites', 'lodged_case'],
        createMockContext({ signal: controller.signal }),
        { perTypeLimit: 1, bestEffort: true },
      ),
    ).rejects.toBe(cancelled);
  });
});
