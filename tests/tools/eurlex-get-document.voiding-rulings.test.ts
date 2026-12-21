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
      `More document content is available. Continue with content_mode="paged" and offset=50. ${TEST_ACHATS}`,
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
