/**
 * @fileoverview eurlex_get_document on an act the Court annulled or declared invalid
 * (#256): the rulings on both surfaces, the notice naming them in every view, and the acts
 * and case law that carry none. Run through the actual CellarSparqlService posting to a
 * stubbed CELLAR that answers from the consolidation fixture.
 * @module tests/tools/eurlex-get-document.voiding-rulings.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eurlex_get_document } from '@/mcp-server/tools/definitions/eurlex-get-document.tool.js';
import { initCellarSparqlService } from '@/services/cellar-sparql/cellar-sparql-service.js';
import { fakeConsolidationCellar, WORK } from '../fixtures/cellar-consolidations.js';
import { CORRIGENDA, corrigendaRows, isCorrigendaQuery } from '../fixtures/cellar-corrigenda.js';
import { readCommonMark } from '../helpers/commonmark.js';
import { queryRoles, roles } from '../helpers/query-roles.js';

const mockFetchContent = vi.fn();

vi.mock('@/services/eurlex-content/eurlex-content-service.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getEurLexContentService: () => ({ fetchContent: mockFetchContent }),
}));

/** Every query CELLAR received. */
let sent: string[] = [];
/** The CELEX whose corrigenda rows answer the corrigenda query. */
let corrigendaOf = '';

const ADVICE_ONE =
  'Read that ruling before relying on the act, whatever in_force says: its text settles what is void and whether the effects are limited in time.';
const ADVICE_SEVERAL =
  'Read those rulings before relying on the act, whatever in_force says: their text settles what is void and whether the effects are limited in time.';
const TEST_ACHATS = `CELLAR records 32004L0113 as declared invalid by 62009CJ0236 (provision A05P2). ${ADVICE_ONE}`;

/** One call: its structuredContent, and its content[] raw and read back through CommonMark. */
async function getDocument(input: Record<string, unknown>) {
  const result = await runToolContract(eurlex_get_document, input);
  expect(result.isError).toBeFalsy();
  const raw = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
  return {
    structured: result.structuredContent as Record<string, unknown> & { notice?: string },
    raw,
    text: readCommonMark(raw),
  };
}

const metadataOf = (celex_number: string, rest: Record<string, unknown> = {}) =>
  getDocument({ celex_number, content_mode: 'metadata_only', ...rest });

beforeEach(() => {
  sent = [];
  corrigendaOf = '';
  mockFetchContent.mockReset();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-21T12:00:00Z'));
  initCellarSparqlService({} as AppConfig, {} as StorageService, {
    cellarSparqlEndpoint: 'http://cellar.test/sparql',
    eurLexContentBaseUrl: 'http://content.test',
    sparqlQueryTimeoutMs: 55_000,
    maxSparqlResults: 100,
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: { body: string }) => {
      const body = String(init.body);
      sent.push(body);
      const bindings = isCorrigendaQuery(body)
        ? corrigendaRows(CORRIGENDA[corrigendaOf] ?? [])
        : await fakeConsolidationCellar(body);
      return new Response(JSON.stringify({ head: { vars: [] }, results: { bindings } }));
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('an act the Court annulled or declared invalid (#256)', () => {
  it('32004L0113: names the ruling and the provision it voided, though in force', async () => {
    const { structured, text, raw } = await metadataOf('32004L0113');

    expect(structured).toMatchObject({
      in_force: true,
      declared_invalid_by: ['62009CJ0236'],
      notice: TEST_ACHATS,
    });
    expect(structured).not.toHaveProperty('declared_void_by');
    expect(raw).toContain('**Declared invalid by:** 62009CJ0236');
    expect(text).toContain(TEST_ACHATS);
    expect(text).not.toContain('Declared void');
  });

  it.each([
    ['32006L0024', '62012CJ0293', '2006-05-03'],
    ['32016D1250', '62018CJ0311', '2016-07-12'],
  ])(
    '%s: names the ruling and claims neither whole nor partial voiding',
    async (celex, ruling, end) => {
      const { structured, text } = await metadataOf(celex);

      expect(structured).toMatchObject({
        in_force: false,
        end_of_validity: end,
        declared_invalid_by: [ruling],
        notice: `CELLAR records ${celex} as declared invalid by ${ruling} (no provision recorded). ${ADVICE_ONE}`,
      });
      expect(text).toContain(structured.notice as string);
    },
  );

  it('32013R1194: keeps both kinds apart, each ruling with what CELLAR records for it', async () => {
    const { structured, text, raw } = await metadataOf('32013R1194');

    expect(structured).toMatchObject({
      declared_void_by: ['62014TJ0080', '62014TJ0111', '62014TJ0117', '62014TJ0118'],
      declared_invalid_by: ['62022CJ0268'],
      notice: `CELLAR records 32013R1194 as annulled by 62014TJ0080 (provisions A01, A02), 62014TJ0111 (provisions A01, A02), 62014TJ0117 (provisions A01, A02), and 62014TJ0118 (provisions A01, A02), and declared invalid by 62022CJ0268 (no provision recorded). ${ADVICE_SEVERAL}`,
    });
    expect(raw).toContain(
      '**Declared void (annulled) by:** 62014TJ0080, 62014TJ0111, 62014TJ0117, 62014TJ0118',
    );
    expect(raw).toContain('**Declared invalid by:** 62022CJ0268');
    expect(text).toContain(structured.notice as string);
  });

  it('52015XC1204(01): reports a work outside sector 3 that carries no in-force flag', async () => {
    const { structured } = await metadataOf('52015XC1204(01)');

    expect(structured).not.toHaveProperty('in_force');
    expect(structured).toMatchObject({
      declared_void_by: ['62015TJ0522'],
      notice: `CELLAR records 52015XC1204(01) as annulled by 62015TJ0522 (provisions A02P1LF, A02P1LG). ${ADVICE_ONE}`,
    });
  });

  it('a consolidated text reports its base act’s rulings, named as the base act’s', async () => {
    const { structured } = await metadataOf('02004L0113-20260619');

    expect(structured).toMatchObject({
      celex_number: '02004L0113-20260619',
      base_act_celex: '32004L0113',
      declared_invalid_by: ['62009CJ0236'],
      notice: TEST_ACHATS,
    });
  });

  it('reads the rulings with the core metadata, in no query of their own', async () => {
    await metadataOf('32004L0113');

    expect(queryRoles(sent)).toEqual(
      roles(
        'resolution',
        'consolidation',
        'core',
        'citation',
        'agents',
        'legal_basis',
        'eurovoc',
        'procedures',
        'date_amendments',
        'corrigenda',
      ),
    );
  });

  it('puts the ruling’s fields before the date in content[]', async () => {
    const { text } = await metadataOf('32013R1194');
    const lines = text.split('\n').filter(Boolean);
    const at = (label: string) => lines.findIndex((line) => line.includes(label));
    expect(at('Declared void (annulled) by:')).toBeGreaterThan(-1);
    expect(at('Declared void (annulled) by:')).toBeLessThan(at('Declared invalid by:'));
    expect(at('Declared invalid by:')).toBeLessThan(at('Date:'));
  });
});

describe('the notice in every view, beside the other notices (#256)', () => {
  const HTML = `<html><body>${[1, 2, 3, 4, 5]
    .map((n) => `<p class="ti-art">Article ${n}</p><p class="normal">Text of article ${n}.</p>`)
    .join('')}</body></html>`;
  const body = { content: HTML, contentAvailable: true, format: 'html', language: 'EN' };

  it.each([
    ['outline', { outline: true }],
    ['select', { select: { articles: '5' } }],
    ['a whole paged body', {}],
    ['a whole full body', { content_mode: 'full' }],
  ])('carries it with %s', async (_view, input) => {
    mockFetchContent.mockResolvedValue(body);
    const { structured, text } = await getDocument({ celex_number: '32004L0113', ...input });

    expect(structured.content_available).toBe(true);
    expect(structured.notice).toBe(TEST_ACHATS);
    expect(text).toContain(TEST_ACHATS);
  });

  it('follows the paging guidance on a page with more to read', async () => {
    mockFetchContent.mockResolvedValue(body);
    const { structured } = await getDocument({ celex_number: '32004L0113', limit: 50 });

    expect(structured.notice).toBe(
      `For specific articles, use select: { articles: "5,17" }. To find section headings and offsets, use outline: true. Continue with content_mode="paged" and offset=50. ${TEST_ACHATS}`,
    );
  });

  it('comes before the corrigenda notice', async () => {
    corrigendaOf = '32016R0679';
    const { structured } = await metadataOf('32004L0113');

    expect(structured.notice).toMatch(
      /^CELLAR records 32004L0113 as declared invalid .* limited in time\. Corrigendum \S+ corrects the EN version of this act/,
    );
  });

  it('names the base act when resolve serves its consolidated version', async () => {
    mockFetchContent.mockResolvedValue(body);
    const { structured } = await getDocument({
      celex_number: '32004L0113',
      resolve: 'current_consolidated',
      select: { articles: '5' },
    });

    expect(structured).toMatchObject({
      celex_number: '02004L0113-20260619',
      requested_celex: '32004L0113',
      notice: TEST_ACHATS,
    });
  });
});

describe('works no ruling struck down (#256)', () => {
  it('leaves an act CELLAR records no ruling against without the fields, lines, or notice', async () => {
    const { structured, text } = await metadataOf('32016R0679');

    expect(structured).not.toHaveProperty('declared_void_by');
    expect(structured).not.toHaveProperty('declared_invalid_by');
    expect(structured).not.toHaveProperty('notice');
    expect(text).not.toContain('Declared');
  });

  it('reads no act’s rulings for a case-law record, whose facts carry its own', async () => {
    const { structured } = await metadataOf('62012CJ0131');

    expect(structured).not.toHaveProperty('declared_invalid_by');
    const core = sent.find((q) => q.includes('cdm:work_has_resource-type')) ?? '';
    expect(core).not.toContain('case-law_declares_void');
    expect(sent.some((q) => q.includes('declares_void_by_preliminary_ruling'))).toBe(false);
  });

  it('keys the edges on the act, never on the consolidated text served', async () => {
    await metadataOf('02004L0113-20260619');

    const core = sent.find((q) => q.includes('cdm:work_has_resource-type')) ?? '';
    expect(core).toContain(
      `?ruling cdm:case-law_declares_void_resource_legal <${WORK.goodsAndServices}> .`,
    );
  });
});

describe('annulling rulings set aside on appeal (#265)', () => {
  const APPELLATE_ONE =
    'Read that ruling and the appellate ruling before relying on the act, whatever in_force says: their text settles what is void, whether the set-aside leaves the act standing, and whether any effects are limited in time.';
  const APPELLATE_ONE_RULING_MANY_APPELLATE =
    'Read that ruling and the appellate rulings before relying on the act, whatever in_force says: their text settles what is void, whether the set-aside leaves the act standing, and whether any effects are limited in time.';
  const APPELLATE_MANY_RULINGS_ONE_APPELLATE =
    'Read those rulings and the appellate ruling before relying on the act, whatever in_force says: their text settles what is void, whether the set-aside leaves the act standing, and whether any effects are limited in time.';
  const APPELLATE_MANY_BOTH =
    'Read those rulings and the appellate rulings before relying on the act, whatever in_force says: their text settles what is void, whether the set-aside leaves the act standing, and whether any effects are limited in time.';

  it('32016D1699: reports declared_void_by_set_aside on both surfaces and names the appellate ruling in notice', async () => {
    const { structured, text, raw } = await metadataOf('32016D1699');

    const expectedNotice = `CELLAR records 32016D1699 as annulled by 62016TJ0131 (no provision recorded; set aside on appeal by 62019CJ0337). ${APPELLATE_ONE}`;
    expect(structured).toMatchObject({
      in_force: true,
      declared_void_by: ['62016TJ0131'],
      declared_void_by_set_aside: [{ ruling: '62016TJ0131', set_aside_by: ['62019CJ0337'] }],
      notice: expectedNotice,
    });
    expect(raw).toContain('**Declared void (annulled) by:** 62016TJ0131');
    expect(raw).toContain(
      '**Annulling rulings set aside on appeal:** 62016TJ0131 (set aside by 62019CJ0337)',
    );
    expect(text).toContain(expectedNotice);

    const lines = text.split('\n').filter(Boolean);
    const at = (label: string) => lines.findIndex((line) => line.includes(label));
    expect(at('Declared void (annulled) by:')).toBeLessThan(
      at('Annulling rulings set aside on appeal:'),
    );
    expect(at('Annulling rulings set aside on appeal:')).toBeLessThan(at('Date:'));

    expect(queryRoles(sent)).toEqual(
      roles(
        'resolution',
        'consolidation',
        'core',
        'citation',
        'agents',
        'legal_basis',
        'eurovoc',
        'procedures',
        'date_amendments',
        'corrigenda',
      ),
    );
  });

  it('32000D0797: preserves provisions alongside multiple sorted set-aside CELEX records', async () => {
    const { structured, raw, text } = await metadataOf('32000D0797');

    const expectedNotice = `CELLAR records 32000D0797 as annulled by 62000TJ0308 (provisions A02, A03; set aside on appeal by 62004CA0408 and 62004CJ0408). ${APPELLATE_ONE_RULING_MANY_APPELLATE}`;
    expect(structured).toMatchObject({
      in_force: true,
      declared_void_by: ['62000TJ0308'],
      declared_void_by_set_aside: [
        { ruling: '62000TJ0308', set_aside_by: ['62004CA0408', '62004CJ0408'] },
      ],
      notice: expectedNotice,
    });
    expect(raw).toContain(
      '**Annulling rulings set aside on appeal:** 62000TJ0308 (set aside by 62004CA0408, 62004CJ0408)',
    );
    expect(text).toContain(expectedNotice);
  });

  it('32011D0282: reports two set-aside rulings with provisions sharing one appellate ruling', async () => {
    const { structured, raw } = await metadataOf('32011D0282');

    expect(structured).toMatchObject({
      declared_void_by: ['62010TJ0219', '62011TJ0399'],
      declared_void_by_set_aside: [
        { ruling: '62010TJ0219', set_aside_by: ['62015CJ0020'] },
        { ruling: '62011TJ0399', set_aside_by: ['62015CJ0020'] },
      ],
      notice: `CELLAR records 32011D0282 as annulled by 62010TJ0219 (provisions A01P1, A04; set aside on appeal by 62015CJ0020) and 62011TJ0399 (provisions A01P1, A04; set aside on appeal by 62015CJ0020). ${APPELLATE_MANY_RULINGS_ONE_APPELLATE}`,
    });
    expect(raw).toContain(
      '**Annulling rulings set aside on appeal:** 62010TJ0219 (set aside by 62015CJ0020); 62011TJ0399 (set aside by 62015CJ0020)',
    );
  });

  it('32013R0501 and 32014D0200: mixed acts keep all annulling rulings in declared_void_by and only set-aside ones in declared_void_by_set_aside', async () => {
    const reg = await metadataOf('32013R0501');
    expect(reg.structured).toMatchObject({
      declared_void_by: ['62013TJ0412', '62013TJ0413'],
      declared_void_by_set_aside: [{ ruling: '62013TJ0412', set_aside_by: ['62015CJ0247'] }],
      notice: `CELLAR records 32013R0501 as annulled by 62013TJ0412 (no provision recorded; set aside on appeal by 62015CJ0247) and 62013TJ0413 (no provision recorded). ${APPELLATE_MANY_RULINGS_ONE_APPELLATE}`,
    });

    const dec = await metadataOf('32014D0200');
    expect(dec.structured).toMatchObject({
      declared_void_by: ['62013TJ0515', '62020CJ0649'],
      declared_void_by_set_aside: [
        { ruling: '62013TJ0515', set_aside_by: ['62016CJ0128', '62020CJ0649'] },
      ],
      notice: `CELLAR records 32014D0200 as annulled by 62013TJ0515 (no provision recorded; set aside on appeal by 62016CJ0128 and 62020CJ0649) and 62020CJ0649 (no provision recorded). ${APPELLATE_MANY_BOTH}`,
    });
  });

  it('consolidated text inherits its base act’s declared_void_by_set_aside on both surfaces', async () => {
    const { structured, raw, text } = await metadataOf('02016D1699-20190214');

    const expectedNotice = `CELLAR records 32016D1699 as annulled by 62016TJ0131 (no provision recorded; set aside on appeal by 62019CJ0337). ${APPELLATE_ONE}`;
    expect(structured).toMatchObject({
      celex_number: '02016D1699-20190214',
      base_act_celex: '32016D1699',
      declared_void_by: ['62016TJ0131'],
      declared_void_by_set_aside: [{ ruling: '62016TJ0131', set_aside_by: ['62019CJ0337'] }],
      notice: expectedNotice,
    });
    expect(raw).toContain(
      '**Annulling rulings set aside on appeal:** 62016TJ0131 (set aside by 62019CJ0337)',
    );
    expect(text).toContain(expectedNotice);
  });

  it.each(['32004L0113', '32013R1194', '52015XC1204(01)', '32016R0679', '62012CJ0131'])(
    '%s omits declared_void_by_set_aside and its text line when no annulling ruling is set aside',
    async (celex) => {
      const { structured, text } = await metadataOf(celex);
      expect(structured).not.toHaveProperty('declared_void_by_set_aside');
      expect(text).not.toContain('Annulling rulings set aside on appeal');
    },
  );
});
