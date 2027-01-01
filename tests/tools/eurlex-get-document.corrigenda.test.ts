/**
 * @fileoverview eurlex_get_document's corrigenda (#242): the corrigenda CELLAR links to a
 * work that is not case law, with their dates and languages, on both surfaces; the notice
 * naming those that correct the language served; and the read's best-effort failure and
 * cancellation paths. Run through the actual CellarSparqlService posting to a stubbed
 * CELLAR that answers from the consolidation fixture, so the service's status mapping,
 * retry ladder, and per-call time budget run too.
 * @module tests/tools/eurlex-get-document.corrigenda.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eurlex_get_document } from '@/mcp-server/tools/definitions/eurlex-get-document.tool.js';
import { initCellarSparqlService } from '@/services/cellar-sparql/cellar-sparql-service.js';
import { fakeConsolidationCellar, WORK } from '../fixtures/cellar-consolidations.js';
import {
  CORRIGENDA,
  corrigendaRows,
  type FixtureCorrigendum,
  isCorrigendaQuery,
} from '../fixtures/cellar-corrigenda.js';
import { readCommonMark } from '../helpers/commonmark.js';
import { queryRoles } from '../helpers/query-roles.js';

const mockFetchContent = vi.fn();

vi.mock('@/services/eurlex-content/eurlex-content-service.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getEurLexContentService: () => ({ fetchContent: mockFetchContent }),
}));

/** What CELLAR answers the corrigenda query with: rows, an HTTP status, no response, or a failed connection. */
type CorrigendaAnswer =
  | readonly FixtureCorrigendum[]
  | 'stall'
  | 'stall-body'
  | 'network'
  | { status: number; body: string };

/** The answer the next call's corrigenda query gets. */
let answer: CorrigendaAnswer = [];
/** Run when the corrigenda request arrives. */
let onCorrigendaRequest: (() => void) | undefined;
/** Every query body CELLAR received. */
let sent: string[] = [];

/** CELLAR answering the corrigenda query with {@link answer}, every other query from the fixture. */
function stubCellar() {
  const untilAborted = (signal: AbortSignal) =>
    new Promise<never>((_resolve, reject) => {
      if (signal.aborted) reject(signal.reason);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  const json = (bindings: unknown[]) =>
    new Response(JSON.stringify({ head: { vars: [] }, results: { bindings } }));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: { body: string; signal: AbortSignal }) => {
      const body = String(init.body);
      sent.push(body);
      if (!isCorrigendaQuery(body)) return json(await fakeConsolidationCellar(body));
      onCorrigendaRequest?.();
      const now = answer;
      if (now === 'stall') return untilAborted(init.signal);
      if (now === 'network') throw new TypeError('fetch failed');
      if (now === 'stall-body') {
        return { ok: true, status: 200, text: () => untilAborted(init.signal) };
      }
      if ('status' in now) return { ok: false, status: now.status, text: async () => now.body };
      return json(corrigendaRows(now));
    }),
  );
}

/** A body served in `language`, with the English fallback's note when it is a fallback. */
function bodyIn(language: string, requested = language) {
  return {
    content: 'Article 1\n\nThe text.',
    contentAvailable: true,
    format: 'markdown',
    language,
    ...(language !== requested
      ? {
          languageFallback: `Requested language ${requested} unavailable; returned English content.`,
        }
      : {}),
  };
}

const textOf = (result: { content: { type: string; text?: string }[] }) =>
  result.content.map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('\n');

type Structured = Record<string, unknown> & {
  corrigenda?: { celex_number: string; date?: string; languages: string[] }[];
  notice?: string;
};

/** One eurlex_get_document call: its structuredContent and its content[] read back through CommonMark. */
async function getDocument(input: Record<string, unknown>) {
  const result = await runToolContract(eurlex_get_document, input);
  expect(result.isError).toBeFalsy();
  return {
    structured: result.structuredContent as Structured,
    text: readCommonMark(textOf(result)),
    raw: result,
  };
}

/** The `celex · date · language count` of each corrigendum, for a compact comparison. */
const summary = (structured: Structured) =>
  structured.corrigenda?.map(
    (c) => `${c.celex_number} · ${c.date ?? 'no date'} · ${c.languages.length}`,
  );

beforeEach(() => {
  answer = [];
  onCorrigendaRequest = undefined;
  sent = [];
  mockFetchContent.mockReset();
  // Today is fixed, so the dates the fixture compares with it read the same on every run.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-18T12:00:00Z'));
  initCellarSparqlService({} as AppConfig, {} as StorageService, {
    cellarSparqlEndpoint: 'http://cellar.test/sparql',
    eurLexContentBaseUrl: 'http://content.test',
    sparqlQueryTimeoutMs: 55_000,
    maxSparqlResults: 100,
  });
  stubCellar();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('reports unidentified corrigenda separately from the CELEX list (#322)', async () => {
  const uri = 'http://publications.europa.eu/resource/cellar/cab2a207-fe71-11f1-b38b-01aa75ed71a1';
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const q = String(init.body);
    const bindings = isCorrigendaQuery(q)
      ? [
          { incompleteWork: { type: 'uri', value: uri } },
          { celex: { type: 'literal', value: '32016R0679R(01)' } },
        ]
      : await fakeConsolidationCellar(q);
    return Response.json({ head: { vars: [] }, results: { bindings } });
  });
  const { structured, text } = await getDocument({
    celex_number: '32016R0679',
    content_mode: 'metadata_only',
  });
  expect(structured.corrigenda?.map((item) => item.celex_number)).toEqual(['32016R0679R(01)']);
  expect(structured.notice).toContain(uri);
  expect(text).toContain(uri);
});

describe('documents that carry no corrigenda', () => {
  it('serves an act CELLAR records no corrigendum for as before', async () => {
    const { raw } = await getDocument({
      celex_number: '32019L1937',
      content_mode: 'metadata_only',
    });
    expect(raw).toMatchInlineSnapshot(`
      {
        "content": [
          {
            "text": "## 32019L1937 — Base act 75ed71a1

      **Date:** 2019-10-23
      **ELI:** http://data.europa.eu/eli/dir/2019/1937/oj
      **OJ reference:** OJ L 305, 26.11.2019, p. 17–56
      **Type:** Directive
      **Author:** European Parliament
      **Authors:** European Parliament, Council of the European Union
      **In Force:** true
      **Dates of effect:** 2019-12-16 (entry_into_force)
      **Transposition deadlines:** 2021-12-17, 2023-12-17
      **Work URI:** http://publications.europa.eu/resource/cellar/cc54a8ef-1036-11ea-8c1f-01aa75ed71a1
      **Legal Basis:** http://publications.europa.eu/resource/cellar/basis-71a1-0
      **EuroVoc Subjects:** http://eurovoc.europa.eu/71a10; http://eurovoc.europa.eu/71a11; http://eurovoc.europa.eu/71a12
      **Language:** EN | **Format:** html
      **Content status:** not_requested

      *Body omitted (content_mode "metadata_only"). Request content_mode "paged" or "full" to retrieve the text.*",
            "type": "text",
          },
        ],
        "structuredContent": {
          "author_institution": "European Parliament",
          "author_institutions": [
            "European Parliament",
            "Council of the European Union",
          ],
          "celex_number": "32019L1937",
          "content_available": false,
          "content_format": "html",
          "content_mode": "metadata_only",
          "content_status": "not_requested",
          "date": "2019-10-23",
          "dates_of_effect": [
            {
              "date": "2019-12-16",
              "type": "entry_into_force",
            },
          ],
          "eli": "http://data.europa.eu/eli/dir/2019/1937/oj",
          "eurovoc_subjects": [
            {
              "concept_uri": "http://eurovoc.europa.eu/71a10",
            },
            {
              "concept_uri": "http://eurovoc.europa.eu/71a11",
            },
            {
              "concept_uri": "http://eurovoc.europa.eu/71a12",
            },
          ],
          "has_more": false,
          "in_force": true,
          "language": "EN",
          "legal_basis": [
            {
              "work_uri": "http://publications.europa.eu/resource/cellar/basis-71a1-0",
            },
          ],
          "oj_reference": "OJ L 305, 26.11.2019, p. 17–56",
          "resource_type": "Directive",
          "title": "Base act 75ed71a1",
          "transposition_deadlines": [
            "2021-12-17",
            "2023-12-17",
          ],
          "work_uri": "http://publications.europa.eu/resource/cellar/cc54a8ef-1036-11ea-8c1f-01aa75ed71a1",
        },
      }
    `);
  });

  it('serves a consolidated text as before, without reading corrigenda', async () => {
    answer = CORRIGENDA['32016R0679'] ?? [];
    const { raw } = await getDocument({
      celex_number: '02016R0679-20160504',
      content_mode: 'metadata_only',
    });
    expect(sent.some(isCorrigendaQuery)).toBe(false);
    expect(raw).toMatchInlineSnapshot(`
      {
        "content": [
          {
            "text": "## 02016R0679-20160504 — Consolidated text of 2016-05-04

      **Date:** 2016-05-04
      **ELI:** http://data.europa.eu/eli/reg/2016/679/2016-05-04
      **OJ reference:** OJ L 119, 4.5.2016, p. 1–88
      **Type:** Consolidated Text
      **Base act:** 32016R0679
      **Author:** European Parliament
      **Authors:** European Parliament, Council of the European Union
      **In Force:** true
      **Dates of effect:** 2016-05-24 (entry_into_force), 2018-05-25 (application)
      **Procedure:** 2012/0011(COD) — status: adopted; adopted acts: 32016R0679
      **Superseded:** false — this is the newest consolidated version.
      **Current consolidated:** 02016R0679-20160504
      **Consolidated as of:** 2016-05-04
      **Work URI:** http://publications.europa.eu/resource/cellar/fixture-02016R0679
      **Legal Basis:** http://publications.europa.eu/resource/cellar/basis-71a1-0
      **EuroVoc Subjects:** http://eurovoc.europa.eu/71a10; http://eurovoc.europa.eu/71a11; http://eurovoc.europa.eu/71a12; http://eurovoc.europa.eu/71a13; http://eurovoc.europa.eu/71a14
      **Language:** EN | **Format:** html
      **Content status:** not_requested

      *Body omitted (content_mode "metadata_only"). Request content_mode "paged" or "full" to retrieve the text.*",
            "type": "text",
          },
        ],
        "structuredContent": {
          "author_institution": "European Parliament",
          "author_institutions": [
            "European Parliament",
            "Council of the European Union",
          ],
          "base_act_celex": "32016R0679",
          "celex_number": "02016R0679-20160504",
          "consolidated_as_of": "2016-05-04",
          "content_available": false,
          "content_format": "html",
          "content_mode": "metadata_only",
          "content_status": "not_requested",
          "current_consolidated_celex": "02016R0679-20160504",
          "date": "2016-05-04",
          "dates_of_effect": [
            {
              "date": "2016-05-24",
              "type": "entry_into_force",
            },
            {
              "date": "2018-05-25",
              "type": "application",
            },
          ],
          "eli": "http://data.europa.eu/eli/reg/2016/679/2016-05-04",
          "eurovoc_subjects": [
            {
              "concept_uri": "http://eurovoc.europa.eu/71a10",
            },
            {
              "concept_uri": "http://eurovoc.europa.eu/71a11",
            },
            {
              "concept_uri": "http://eurovoc.europa.eu/71a12",
            },
            {
              "concept_uri": "http://eurovoc.europa.eu/71a13",
            },
            {
              "concept_uri": "http://eurovoc.europa.eu/71a14",
            },
          ],
          "has_more": false,
          "in_force": true,
          "is_superseded": false,
          "language": "EN",
          "legal_basis": [
            {
              "work_uri": "http://publications.europa.eu/resource/cellar/basis-71a1-0",
            },
          ],
          "oj_reference": "OJ L 119, 4.5.2016, p. 1–88",
          "procedures": [
            {
              "adopted_acts": [
                "32016R0679",
              ],
              "reference": "2012/0011(COD)",
              "status": "adopted",
            },
          ],
          "resource_type": "Consolidated Text",
          "title": "Consolidated text of 2016-05-04",
          "work_uri": "http://publications.europa.eu/resource/cellar/fixture-02016R0679",
        },
      }
    `);
  });

  it('serves a case-law record as before, without reading corrigenda', async () => {
    answer = CORRIGENDA['32016R0679'] ?? [];
    const { raw } = await getDocument({
      celex_number: '62012CJ0131',
      content_mode: 'metadata_only',
    });
    expect(sent.some(isCorrigendaQuery)).toBe(false);
    expect(raw).toMatchInlineSnapshot(`
      {
        "content": [
          {
            "text": "## 62012CJ0131 — Base act 12CJ0131

      **Date:** 2014-05-13
      **Type:** Judgment
      **Author:** CJ
      **Authors:** CJ
      **In Force:** true
      **Work URI:** http://publications.europa.eu/resource/cellar/fixture-62012CJ0131
      **EuroVoc Subjects:** http://eurovoc.europa.eu/01310; http://eurovoc.europa.eu/01311; http://eurovoc.europa.eu/01312
      **Language:** EN | **Format:** html
      **Content status:** not_requested

      *Body omitted (content_mode "metadata_only"). Request content_mode "paged" or "full" to retrieve the text.*",
            "type": "text",
          },
        ],
        "structuredContent": {
          "author_institution": "CJ",
          "author_institutions": [
            "CJ",
          ],
          "celex_number": "62012CJ0131",
          "content_available": false,
          "content_format": "html",
          "content_mode": "metadata_only",
          "content_status": "not_requested",
          "date": "2014-05-13",
          "eurovoc_subjects": [
            {
              "concept_uri": "http://eurovoc.europa.eu/01310",
            },
            {
              "concept_uri": "http://eurovoc.europa.eu/01311",
            },
            {
              "concept_uri": "http://eurovoc.europa.eu/01312",
            },
          ],
          "has_more": false,
          "in_force": true,
          "language": "EN",
          "resource_type": "Judgment",
          "title": "Base act 12CJ0131",
          "work_uri": "http://publications.europa.eu/resource/cellar/fixture-62012CJ0131",
        },
      }
    `);
  });
});

describe('corrigenda of an act (#242)', () => {
  it('lists the GDPR’s three corrigenda and names the one correcting the English text', async () => {
    answer = CORRIGENDA['32016R0679'] ?? [];
    const { structured, text } = await getDocument({
      celex_number: '32016R0679',
      content_mode: 'metadata_only',
    });

    expect(summary(structured)).toEqual([
      '32016R0679R(01) · 2016-11-22 · 4',
      '32016R0679R(02) · 2018-05-23 · 24',
      '32016R0679R(03) · 2021-03-04 · 15',
    ]);
    expect(structured.corrigenda?.[0]?.languages).toEqual(['DE', 'ET', 'HU', 'IT']);
    expect(structured.corrigenda?.[2]?.languages).not.toContain('EN');
    expect(structured.notice).toContain(
      'Corrigendum 32016R0679R(02) corrects the EN version of this act',
    );
    expect(structured.notice).not.toContain('R(01)');
    expect(structured.notice).not.toContain('R(03)');

    // content[] carries every corrigendum, its date, and its languages, and the notice.
    expect(text).toContain(
      '⟨strong⟩Corrigendum:⟨/strong⟩ 32016R0679R(01) — 2016-11-22; languages: DE, ET, HU, IT',
    );
    expect(text).toContain(
      '⟨strong⟩Corrigendum:⟨/strong⟩ 32016R0679R(02) — 2018-05-23; languages: BG, CS, DA, DE, EL, EN, ES, ET, FI, FR, GA, HR, HU, IT, LT, LV, MT, NL, PL, PT, RO, SK, SL, SV',
    );
    expect(text).toContain(
      '⟨strong⟩Corrigendum:⟨/strong⟩ 32016R0679R(03) — 2021-03-04; languages: CS, DE, EL, ES, FI, GA, HR, HU, IT, LT, NL, PL, PT, SK, SV',
    );
    expect(text).toContain(structured.notice as string);

    // One query, keyed on the work served, beside the other metadata queries.
    expect(queryRoles(sent).filter((role) => role === 'corrigenda')).toHaveLength(1);
    expect(sent.find(isCorrigendaQuery)).toContain(
      `?corrigendum cdm:resource_legal_corrects_resource_legal <${WORK.gdpr}>`,
    );
  });

  it('names all three corrigenda correcting the German text', async () => {
    answer = CORRIGENDA['32016R0679'] ?? [];
    const { structured } = await getDocument({
      celex_number: '32016R0679',
      language: 'DE',
      content_mode: 'metadata_only',
    });

    expect(structured.notice).toContain(
      'Corrigenda 32016R0679R(01), 32016R0679R(02), and 32016R0679R(03) correct the DE version of this act',
    );
  });

  it('names only the corrigendum correcting the French text', async () => {
    answer = CORRIGENDA['32016R0679'] ?? [];
    const { structured } = await getDocument({
      celex_number: '32016R0679',
      language: 'FR',
      content_mode: 'metadata_only',
    });

    expect(structured.notice).toContain(
      'Corrigendum 32016R0679R(02) corrects the FR version of this act',
    );
    expect(structured.notice).not.toContain('R(01)');
    expect(structured.notice).not.toContain('R(03)');
  });

  it('lists the AI Act’s four corrigenda, none correcting the English text, with no corrigendum notice', async () => {
    answer = CORRIGENDA['32024R1689'] ?? [];
    const { structured, text } = await getDocument({
      celex_number: '32024R1689',
      content_mode: 'metadata_only',
    });

    expect(summary(structured)).toEqual([
      '32024R1689R(01) · 2025-10-09 · 9',
      '32024R1689R(02) · 2025-12-19 · 2',
      '32024R1689R(03) · 2026-03-27 · 1',
      '32024R1689R(04) · 2026-05-04 · 2',
    ]);
    expect(structured.notice ?? '').not.toMatch(/Corrigend/);
    expect(text).toContain(
      '⟨strong⟩Corrigendum:⟨/strong⟩ 32024R1689R(04) — 2026-05-04; languages: ES, NL',
    );
  });

  it('merges the corrigendum notice with the act’s other notices into one', async () => {
    answer = CORRIGENDA['32024R1689'] ?? [];
    const { structured, text } = await getDocument({
      celex_number: '32024R1689',
      language: 'DE',
      content_mode: 'metadata_only',
    });

    // The amended-date notice (#188) and the corrigendum notice share the one field.
    expect(structured.notice).toContain('dates_of_effect');
    expect(structured.notice).toContain(
      'Corrigendum 32024R1689R(01) corrects the DE version of this act',
    );
    expect(text).toContain(structured.notice as string);
  });

  it('keys the notice on the English text served after a fallback, and on the language requested when the body is in it', async () => {
    answer = [
      { celex: '32016R0679R(01)', date: '2016-11-22', languages: ['GLE'] },
      { celex: '32016R0679R(02)', date: '2018-05-23', languages: ['ENG'] },
    ];

    mockFetchContent.mockResolvedValueOnce(bodyIn('EN', 'GA'));
    const fellBack = await getDocument({ celex_number: '32016R0679', language: 'GA' });
    expect(fellBack.structured.language).toBe('EN');
    expect(fellBack.structured.notice).toContain(
      'Corrigendum 32016R0679R(02) corrects the EN version of this act',
    );
    expect(fellBack.structured.notice).not.toContain('R(01)');

    mockFetchContent.mockResolvedValueOnce(bodyIn('GA'));
    const served = await getDocument({ celex_number: '32016R0679', language: 'GA' });
    expect(served.structured.language).toBe('GA');
    expect(served.structured.notice).toContain(
      'Corrigendum 32016R0679R(01) corrects the GA version of this act',
    );
    expect(served.structured.notice).not.toContain('R(02)');
  });

  describe('the notice’s advice, by whether a body was served', () => {
    const ONE: FixtureCorrigendum[] = [
      { celex: '32016R0679R(02)', date: '2018-05-23', languages: ['ENG'] },
    ];
    const TWO: FixtureCorrigendum[] = [
      { celex: '32016R0679R(01)', date: '2016-11-22', languages: ['ENG'] },
      { celex: '32016R0679R(02)', date: '2018-05-23', languages: ['ENG'] },
    ];
    const SERVED_ONE =
      'Corrigendum 32016R0679R(02) corrects the EN version of this act; read it with eurlex_get_document before relying on the wording it corrects.';
    const UNSERVED_ONE =
      "Corrigendum 32016R0679R(02) corrects the EN version of this act; read it with eurlex_get_document alongside that version's text.";
    const UNSERVED_TWO =
      "Corrigenda 32016R0679R(01) and 32016R0679R(02) correct the EN version of this act; read them with eurlex_get_document alongside that version's text.";
    /** The content service's answer when it holds no body in the format asked for. */
    const NO_REPRESENTATION = {
      content: '',
      contentAvailable: false,
      format: 'html',
      language: 'EN',
      unavailabilityReason: 'no_representation',
    };

    it('points at the wording served when a body is served', async () => {
      answer = ONE;
      mockFetchContent.mockResolvedValueOnce(bodyIn('EN'));

      const { structured, text } = await getDocument({ celex_number: '32016R0679' });

      expect(structured.content_status).toBe('available');
      expect(structured.notice).toBe(SERVED_ONE);
      expect(text).toContain(SERVED_ONE);
    });

    it.each([
      ['one corrigendum', ONE, UNSERVED_ONE],
      ['two corrigenda', TWO, UNSERVED_TWO],
    ] as const)(
      'names no served wording when no body exists in the format asked for, for %s',
      async (_label, corrigenda, notice) => {
        answer = corrigenda;
        mockFetchContent.mockResolvedValueOnce(NO_REPRESENTATION);

        const { structured, text } = await getDocument({ celex_number: '32016R0679' });

        expect(structured.content_status).toBe('unavailable');
        expect(structured.content_unavailability_reason).toBe('no_representation');
        expect(structured.notice).toBe(notice);
        expect(text).toContain(notice);
      },
    );

    it('names no served wording under content_mode "metadata_only"', async () => {
      answer = ONE;

      const { structured, text } = await getDocument({
        celex_number: '32016R0679',
        content_mode: 'metadata_only',
      });

      expect(structured.content_status).toBe('not_requested');
      expect(structured.notice).toBe(UNSERVED_ONE);
      expect(text).toContain(UNSERVED_ONE);
    });
  });

  it('keys the notice on the language requested under content_mode "metadata_only"', async () => {
    answer = [
      { celex: '32016R0679R(01)', date: '2016-11-22', languages: ['GLE'] },
      { celex: '32016R0679R(02)', date: '2018-05-23', languages: ['ENG'] },
    ];
    const { structured } = await getDocument({
      celex_number: '32016R0679',
      language: 'GA',
      content_mode: 'metadata_only',
    });

    expect(mockFetchContent).not.toHaveBeenCalled();
    expect(structured.notice).toContain(
      'Corrigendum 32016R0679R(01) corrects the GA version of this act',
    );
    expect(structured.notice).not.toContain('R(02)');
  });

  it('lists a corrigendum CELLAR records no date for without one, and drops a language outside the 24', async () => {
    answer = [
      { celex: '32016R0679R(01)', date: '1001-01-01', languages: ['ENG', 'MUL'] },
      { celex: '32016R0679R(02)', date: '2018-05-23', languages: ['ZXX'] },
    ];
    const { structured, text } = await getDocument({
      celex_number: '32016R0679',
      content_mode: 'metadata_only',
    });

    expect(structured.corrigenda).toEqual([
      { celex_number: '32016R0679R(01)', languages: ['EN'] },
      { celex_number: '32016R0679R(02)', date: '2018-05-23', languages: [] },
    ]);
    expect(text).toContain('⟨strong⟩Corrigendum:⟨/strong⟩ 32016R0679R(01) — languages: EN');
    expect(text).toContain(
      '⟨strong⟩Corrigendum:⟨/strong⟩ 32016R0679R(02) — 2018-05-23; languages: none of the 24 EUR-Lex languages',
    );
    expect(structured.notice).toContain('Corrigendum 32016R0679R(01) corrects the EN version');
  });

  it('lists all thirty corrigenda of the most-corrected work and names the five correcting the Portuguese text', async () => {
    answer = CORRIGENDA['32013R1308'] ?? [];
    const { structured, text } = await getDocument({
      celex_number: '32016R0679',
      language: 'PT',
      content_mode: 'metadata_only',
    });

    expect(structured.corrigenda).toHaveLength(30);
    expect(text.match(/^⟨strong⟩Corrigendum:⟨\/strong⟩ /gm)).toHaveLength(30);
    expect(structured.notice).toContain(
      'Corrigenda 32013R1308R(01), 32013R1308R(02), 32013R1308R(06), 32013R1308R(08), and 32013R1308R(18) correct the PT version of this act',
    );
  });
});

describe('a corrigenda read CELLAR does not answer (#242)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-12-18T12:00:00Z'));
    // Pins the retry ladder's jitter.
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });

  /** `pending`'s outcome, readable while the faked clock is still being advanced. */
  function track<T>(pending: Promise<T>) {
    const outcome: { settled: boolean; value?: T; error?: unknown } = { settled: false };
    pending.then(
      (value) => Object.assign(outcome, { settled: true, value }),
      (error: unknown) => Object.assign(outcome, { settled: true, error }),
    );
    return outcome;
  }

  const INPUT = { celex_number: '32016R0679', content_mode: 'metadata_only' } as const;

  /** The document with no corrigenda recorded: what a failed read must leave unchanged. */
  async function baseline() {
    answer = [];
    const { structured } = await getDocument(INPUT);
    expect(structured.corrigenda).toBeUndefined();
    // The successful control must expire before attempting the failed read.
    vi.setSystemTime(Date.now() + 5 * 60_000);
    return structured;
  }

  const UNREAD =
    'The corrigenda correcting 32016R0679 could not be read from CELLAR, so corrigenda is left out; retry, or list them with eurlex_get_relations and relation_types ["corrected_by"].';

  it.each([
    ['HTTP 500', { status: 500, body: 'Internal Server Error' }],
    ['HTTP 503', { status: 503, body: '' }],
    ['by dropping the connection on every attempt', 'network'],
  ] as const)(
    'serves the document without corrigenda, with a notice, when CELLAR answers %s',
    async (_label, status) => {
      const expected = await baseline();
      answer = status;

      const outcome = track(getDocument(INPUT));
      await vi.runAllTimersAsync();

      expect(outcome.settled).toBe(true);
      const { structured, text } = outcome.value as Awaited<ReturnType<typeof getDocument>>;
      const { notice, ...rest } = structured;
      expect(rest).toEqual(expected);
      expect(notice).toBe(UNREAD);
      expect(text).toContain(UNREAD);
    },
  );

  it.each([
    ['sends no response', 'stall'],
    ['sends headers and never the body', 'stall-body'],
  ] as const)(
    'serves the document without corrigenda at the read’s own 10 s deadline when CELLAR %s',
    async (_label, stall) => {
      const expected = await baseline();
      answer = stall;

      const outcome = track(getDocument(INPUT));
      // Every other metadata query has answered; the call waits on the corrigenda read alone.
      await vi.advanceTimersByTimeAsync(9_999);
      expect(outcome.settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(outcome.settled).toBe(true);
      const { structured } = outcome.value as Awaited<ReturnType<typeof getDocument>>;
      const { notice, ...rest } = structured;
      expect(rest).toEqual(expected);
      expect(notice).toBe(UNREAD);
    },
  );

  it('fails a call the caller cancels while the corrigenda read is in flight', async () => {
    vi.useRealTimers();
    const controller = new AbortController();
    answer = 'stall';
    // Every other query has answered by the time the caller cancels.
    onCorrigendaRequest = () => setTimeout(() => controller.abort(), 20);

    await expect(
      eurlex_get_document.handler(
        eurlex_get_document.input.parse(INPUT),
        createMockContext({ signal: controller.signal, errors: eurlex_get_document.errors }),
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });
});
