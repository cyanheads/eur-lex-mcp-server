/**
 * @fileoverview eurlex_search_documents reads keyword and author_institution in NFC
 * and matches an accented keyword under its unaccented title spellings (#240): the
 * wiring of the keyword-match readings into the tool, on the wire, and the accent
 * sentence of an empty first page on both surfaces. The spellings, the guards, and
 * the accent test are tabled at their seam (`tests/services/keyword-match.test.ts`).
 * @module tests/tools/eurlex-search-documents.folding.test
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eurlex_search_documents } from '@/mcp-server/tools/definitions/eurlex-search-documents.tool.js';
import { cellarOnTheWire } from '../helpers/cellar-wire.js';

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

/**
 * The undated keyword page and loading check, with `expression` as the title arm.
 */
function keywordSearchBody(expression: string): string {
  return [
    'PREFIX cdm: <http://publications.europa.eu/ontology/cdm#>',
    'PREFIX skos: <http://www.w3.org/2004/02/skos/core#>',
    'PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>',
    'SELECT * WHERE {',
    '  {',
    'SELECT',
    '  (SAMPLE(?celexNumber) AS ?celex)',
    '  (MAX(?titledWork) AS ?titledWork)',
    '  (SAMPLE(?work) AS ?work)',
    '  (GROUP_CONCAT(DISTINCT STR(?type); SEPARATOR=" ") AS ?types)',
    '  (SAMPLE(?date) AS ?docDate)',
    '  (MAX(?title) AS ?docTitle) WHERE {',
    '  ?work cdm:resource_legal_id_celex ?celexNumber .',
    '  ',
    '  OPTIONAL { ?work cdm:work_has_resource-type ?type . }',
    '  OPTIONAL { ?work cdm:work_date_document ?date . }',
    '  OPTIONAL {',
    '    ?expr cdm:expression_belongs_to_work ?work .',
    '    ?expr cdm:expression_uses_language <http://publications.europa.eu/resource/authority/language/ENG> .',
    '    ?expr cdm:expression_title ?title .',
    '    BIND(?work AS ?titledWork)',
    '  }',
    '  ',
    '  ',
    '  {',
    '    ?kwExpr cdm:expression_title ?kwTitle .',
    `    ?kwTitle bif:contains "${expression}" .`,
    '    ?kwExpr cdm:expression_uses_language <http://publications.europa.eu/resource/authority/language/ENG> .',
    '    ?kwExpr cdm:expression_belongs_to_work ?work .',
    '  }',
    '  ',
    '  FILTER NOT EXISTS { ?work cdm:work_has_resource-type <http://publications.europa.eu/resource/authority/resource-type/CORRIGENDUM> . }',
    '} GROUP BY ?celexNumber ORDER BY DESC(?docDate) ?celexNumber LIMIT 21 OFFSET 0',
    '  } UNION {',
    '    SELECT (COUNT(DISTINCT ?candidate) AS ?incompleteActs) WHERE {',
    '      VALUES ?class { cdm:legislation_secondary }',
    '      ?candidate a ?class ;',
    '        <http://publications.europa.eu/ontology/cdm/cmr#lastModificationDate> ?changed .',
    "      FILTER(?changed >= bif:dateadd('day', -30, NOW()))",
    '      FILTER NOT EXISTS { ?candidate cdm:resource_legal_id_celex ?id }',
    '    } GROUP BY ?class',
    '  }',
    '} ORDER BY DESC(?docDate) STR(?celex)',
  ].join('\n');
}

/** The search for `args` against a stubbed CELLAR holding no match. */
function searchOnTheWire(args: Record<string, unknown>) {
  return cellarOnTheWire(mockQuery, () => runToolContract(eurlex_search_documents, args), {
    rows: [],
  });
}

/** Every text block of a tool result's content[], joined. */
function contentText(result: { content: unknown[] }): string {
  return result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
}

const ACCENT_SENTENCE =
  'misses names spelled with accents: retry with the accented spelling if there is one (Société, not Societe).';

describe('eurlex_search_documents keyword and author_institution folding (#240)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends an unaccented keyword with only its original spelling', async () => {
    const { bodies } = await searchOnTheWire({ keyword: 'Osterreichische Post' });

    expect(bodies).toEqual([keywordSearchBody("'Osterreichische Post'")]);
  });

  it('sends Société Générale under both spellings, the rest of the request unchanged', async () => {
    const { bodies } = await searchOnTheWire({ keyword: 'Société Générale' });

    expect(bodies).toEqual([keywordSearchBody("'Société Générale' OR 'Societe Generale'")]);
  });

  it('searches a decomposed keyword as its precomposed form', async () => {
    const { bodies } = await searchOnTheWire({
      keyword: 'Socie\u0301te\u0301 Ge\u0301ne\u0301rale',
    });

    expect(bodies).toEqual([keywordSearchBody("'Société Générale' OR 'Societe Generale'")]);
  });

  it('sends the exact CELEX arm beside the phrase for a whole-CELEX keyword', async () => {
    const { bodies } = await cellarOnTheWire(
      mockQuery,
      () => runToolContract(eurlex_search_documents, { keyword: '32016R0679' }),
      { carried: ['32016R0679'], rows: [] },
    );

    expect(bodies.at(-1)).toBe(
      keywordSearchBody("'32016R0679'").replace(
        '    ?kwExpr cdm:expression_belongs_to_work ?work .\n  }\n',
        `    ?kwExpr cdm:expression_belongs_to_work ?work .
  } UNION {
    { VALUES ?kwCelex { "32016R0679"^^xsd:string }
      ?work cdm:resource_legal_id_celex ?kwCelex . }
    UNION
    { ?kwBase cdm:resource_legal_id_celex "32016R0679"^^xsd:string .
      ?work cdm:resource_legal_corrects_resource_legal ?kwBase . }
  }\n`,
      ),
    );
  });

  /**
   * author_institution takes 2 bytes a letter in the search, once as an authority label
   * and once as a national-court name, and an offset of 10 one byte more than offset 0:
   * beside 3,315 letters, the request carrying Société Générale's two spellings is 8,192
   * bytes on the first page and 8,193 on the next. The typed phrase alone is 22 bytes
   * shorter.
   */
  const LONG_AUTHOR = 'a'.repeat(3315);

  it('folds a keyword whose search, beside a long author_institution, reaches CELLAR’s request limit exactly', async () => {
    const { bodies } = await searchOnTheWire({
      keyword: 'Société Générale',
      author_institution: LONG_AUTHOR,
    });

    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain(
      `?kwTitle bif:contains "'Société Générale' OR 'Societe Generale'" .`,
    );
    expect(Buffer.byteLength(bodies[0] ?? '', 'utf8')).toBe(8192);
  });

  it('sends the typed phrase alone, as v0.21.2 did, when the two spellings would take the search one byte past the limit', async () => {
    const { result, bodies } = await searchOnTheWire({
      keyword: 'Société Générale',
      author_institution: LONG_AUTHOR,
      offset: 10,
    });

    expect(result.isError).toBeFalsy();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain(`?kwTitle bif:contains "'Société Générale'" .`);
    expect(bodies[0]).not.toContain(' OR ');
    expect(Buffer.byteLength(bodies[0] ?? '', 'utf8')).toBe(8193 - 22);
  });

  it('still refuses, sending nothing, a search v0.21.2 refused', async () => {
    const { result, bodies } = await searchOnTheWire({
      keyword: 'Société Générale',
      author_institution: 'a'.repeat(3400),
    });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'request_too_large', limitBytes: 8192 } },
    });
    expect(bodies).toEqual([]);
  });

  it('matches a decomposed author_institution as its precomposed form', async () => {
    const { bodies } = await searchOnTheWire({
      author_institution: 'Supremo Tribunal de Justic\u0327a',
    });

    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain(`?agentLabel bif:contains "'Supremo Tribunal de Justiça'" .`);
    expect(bodies[0]).toContain(`?courtName bif:contains "'Supremo Tribunal de Justiça'" .`);
  });

  it.each([
    ['an unaccented keyword', { keyword: 'Osterreichische Post' }, 'keyword'],
    [
      'an unaccented author_institution beside an accented keyword',
      { keyword: 'Société Générale', author_institution: 'Supremo Tribunal de Justica' },
      'author_institution',
    ],
  ])(
    'names the accented retry on an empty first page for %s, on both surfaces',
    async (_label, args, names) => {
      const { result } = await searchOnTheWire(args);

      const notice = (result.structuredContent as { notice: string }).notice;
      expect(notice.endsWith(` An unaccented ${names} ${ACCENT_SENTENCE}`)).toBe(true);
      expect(contentText(result)).toContain(`> ${notice}`);
    },
  );

  it.each([
    ['an accented keyword', { keyword: 'Société Générale' }],
    ['a CELEX-shaped keyword', { keyword: '32016R0679' }],
    ['an accented author_institution', { author_institution: 'Supremo Tribunal de Justiça' }],
  ])('names no accented retry for %s', async (_label, args) => {
    const { result } = await searchOnTheWire(args);

    const notice = (result.structuredContent as { notice: string }).notice;
    expect(notice).toMatch(/^No documents matched the search criteria/);
    expect(notice).not.toContain('unaccented');
    expect(contentText(result)).not.toContain('unaccented');
  });

  it('says what keyword and author_institution matching does with accents', () => {
    const { keyword, author_institution } = eurlex_search_documents.input.shape;

    expect(keyword.description).toContain('Title matching ignores case.');
    expect(keyword.description).toContain('("Møller" also finds Moller and Moeller)');
    expect(keyword.description).toContain('one word of three letters or fewer');
    expect(keyword.description).toContain(
      'pass 2,048 bytes or would take the search past the 8,192 bytes CELLAR accepts in one request',
    );
    expect(keyword.description).toContain('an unaccented keyword matches only unaccented titles');
    expect(author_institution.description).toContain(
      'Case is ignored, but accents must match the label as written ("Justiça", not "Justica").',
    );
  });
});
