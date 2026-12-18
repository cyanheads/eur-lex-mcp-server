/**
 * @fileoverview eurlex_get_cases reads keyword in NFC and matches an accented keyword
 * under its unaccented title spellings (#240): the wiring of the keyword-match readings
 * into the case-law page query, and the accent sentence of an empty first page on both
 * surfaces. The spellings, the guards, and the accent test are tabled at their seam
 * (`tests/services/keyword-match.test.ts`).
 * @module tests/tools/eurlex-get-cases.folding.test
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eurlex_get_cases } from '@/mcp-server/tools/definitions/eurlex-get-cases.tool.js';
import { sparqlRequestBytes } from '@/services/cellar-sparql/sparql-request-body.js';

const mockQuery = vi.fn();
vi.mock('@/services/cellar-sparql/cellar-sparql-service.js', () => ({
  getCellarSparqlService: () => ({
    query: mockQuery,
    queryWithContinuation: mockQuery,
    maxResults: 100,
  }),
  CellarSparqlService: {
    bindingValue: (binding: Record<string, { value?: string }> | undefined, field: string) =>
      binding?.[field]?.value,
  },
}));

/** The English-title arm of a keyword with no CELEX arm, on full-text expression `expression`. */
function titleArm(expression: string): string {
  return `{
    ?kwExpr cdm:expression_title ?kwTitle .
    ?kwTitle bif:contains "${expression}" .
    ?kwExpr cdm:expression_uses_language <http://publications.europa.eu/resource/authority/language/ENG> .
    ?kwExpr cdm:expression_belongs_to_work ?work .
  }`;
}

/** The case-law page queries the handler sent. */
function pageQueries(): string[] {
  return mockQuery.mock.calls
    .map((call) => call[0] as string)
    .filter((query) => query.includes('GROUP BY ?celexNumber'));
}

/** Every text block of a tool result's content[], joined. */
function contentText(result: { content: unknown[] }): string {
  return result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
}

describe('eurlex_get_cases keyword folding (#240)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValue([]);
  });

  it('carries an unaccented keyword in the one phrase v0.21.2 sent', async () => {
    await runToolContract(eurlex_get_cases, { keyword: 'Osterreichische Post' });

    const [page] = pageQueries();
    expect(page).toContain(titleArm("'Osterreichische Post'"));
    expect(page).not.toContain(' OR ');
  });

  it('carries Österreichische Post under its three spellings', async () => {
    await runToolContract(eurlex_get_cases, { keyword: 'Österreichische Post' });

    expect(pageQueries()[0]).toContain(
      titleArm("'Österreichische Post' OR 'Osterreichische Post' OR 'Oesterreichische Post'"),
    );
  });

  it('searches a decomposed keyword as its precomposed form', async () => {
    await runToolContract(eurlex_get_cases, { keyword: 'Zwia\u0328zek' });

    expect(pageQueries()[0]).toContain(titleArm("'Związek' OR 'Zwiazek'"));
  });

  /**
   * A keyword of 677 letters whose three spellings make a 2,047-byte expression, the
   * longest the fold keeps, beside a case_number matched as a CELEX substring, which
   * the page query carries once, a byte a character: with 4,867 characters the page
   * query is 8,192 bytes, with one more 8,193. The typed phrase alone is 1,367 bytes
   * shorter.
   */
  const LONG_KEYWORD = `ü${'a'.repeat(676)}`;
  const LONG_FOLDED = `'${LONG_KEYWORD}' OR 'u${'a'.repeat(676)}' OR 'ue${'a'.repeat(676)}'`;

  it('folds a keyword whose page query, beside a long case_number, reaches CELLAR’s request limit exactly', async () => {
    await runToolContract(eurlex_get_cases, {
      keyword: LONG_KEYWORD,
      case_number: `0${'1'.repeat(4866)}`,
    });

    const [page] = pageQueries();
    expect(page).toContain(titleArm(LONG_FOLDED));
    expect(sparqlRequestBytes(page ?? '')).toBe(8192);
  });

  it('sends the typed phrase alone, as v0.21.2 did, when the spellings would take the page query one byte past the limit', async () => {
    await runToolContract(eurlex_get_cases, {
      keyword: LONG_KEYWORD,
      case_number: `0${'1'.repeat(4867)}`,
    });

    const [page] = pageQueries();
    expect(page).toContain(titleArm(`'${LONG_KEYWORD}'`));
    expect(sparqlRequestBytes(page ?? '')).toBe(8193 - 1367);
  });

  it('names the accented retry on an empty first page for an unaccented keyword, on both surfaces', async () => {
    const result = await runToolContract(eurlex_get_cases, { keyword: 'Osterreichische Post' });

    const notice = (result.structuredContent as { notice: string }).notice;
    expect(notice).toBe(
      'No case law records matched the search criteria (keyword=Osterreichische Post, include_derivative=false). Broaden the search by trying a different keyword. An unaccented keyword misses names spelled with accents: retry with the accented spelling if there is one (Österreichische Post, not Osterreichische Post).',
    );
    expect(contentText(result)).toContain(`> ${notice}`);
  });

  it.each([
    ['an accented keyword', 'Österreichische Post'],
    ['a CELEX-shaped keyword', '62014CJ0131'],
  ])('names no accented retry for %s', async (_label, keyword) => {
    const result = await runToolContract(eurlex_get_cases, { keyword });

    const notice = (result.structuredContent as { notice: string }).notice;
    expect(notice).toMatch(/^No case law records matched the search criteria/);
    expect(notice).not.toContain('unaccented');
    expect(contentText(result)).not.toContain('unaccented');
  });

  it('says what keyword matching does with accents', () => {
    const { description } = eurlex_get_cases.input.shape.keyword;

    expect(description).toContain('Title matching ignores case.');
    expect(description).toContain('("Møller" also finds Moller and Moeller)');
    expect(description).toContain('one word of three letters or fewer');
    expect(description).toContain(
      'pass 2,048 bytes or would take the search past the 8,192 bytes CELLAR accepts in one request',
    );
    expect(description).toContain('an unaccented keyword matches only unaccented titles');
  });
});
