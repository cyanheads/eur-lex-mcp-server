/**
 * @fileoverview eurlex_browse_subjects reads keyword in NFC and compares a keyword
 * holding a dash with every dash written `-`, its own and each label's (#240): a
 * dash-free keyword sends the thesaurus queries v0.21.2 sent, byte for byte, and a
 * dash-holding one the same queries with the dash fold in every label comparison.
 * Also the accent sentence of an empty first page on both surfaces. The dash class and
 * the accent test are tabled at their seam (`tests/services/keyword-match.test.ts`).
 * @module tests/tools/eurlex-browse-subjects.folding.test
 */

import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eurlex_browse_subjects } from '@/mcp-server/tools/definitions/eurlex-browse-subjects.tool.js';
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

/** The substring query and the full-text fallback v0.21.2 sends for "privacy" in English. */
const PRIVACY_QUERIES = [
  `
SELECT ?concept ?label
  (MIN(IF(LCASE(STR(?label)) = "privacy" || (BOUND(?altValue) && LCASE(STR(?altValue)) = "privacy"), 1,
       IF(STRSTARTS(LCASE(STR(?label)), "privacy") || CONTAINS(LCASE(STR(?label)), " privacy") || (BOUND(?altValue) && (STRSTARTS(LCASE(STR(?altValue)), "privacy") || CONTAINS(LCASE(STR(?altValue)), " privacy"))), 2, 3))) AS ?tier)
  (SAMPLE(?codeValue) AS ?code)
  (SAMPLE(?broaderLabelValue) AS ?broaderLabel)
  (MIN(IF(BOUND(?altValue),
       CONCAT(IF(LCASE(STR(?altValue)) = "privacy", "1", IF(STRSTARTS(LCASE(STR(?altValue)), "privacy") || CONTAINS(LCASE(STR(?altValue)), " privacy"), "2", "3")), STR(?altValue)),
       "")) AS ?matchedKey) WHERE {
  ?concept a skos:Concept .
  ?concept skos:prefLabel ?label .
  OPTIONAL { ?concept skos:notation ?codeValue . }
  OPTIONAL {
    ?concept skos:broader ?broader .
    ?broader skos:prefLabel ?broaderLabelValue .
    FILTER(LANG(?broaderLabelValue) = "en")
  }
  OPTIONAL {
    ?concept skos:altLabel ?altValue .
    FILTER(LANG(?altValue) = "en")
    FILTER(CONTAINS(LCASE(STR(?altValue)), "privacy"))
  }
  FILTER(STRSTARTS(STR(?concept), "http://eurovoc.europa.eu/"))
  FILTER(LANG(?label) = "en")
  FILTER(CONTAINS(LCASE(STR(?label)), "privacy") || BOUND(?altValue))
} GROUP BY ?concept ?label ORDER BY ?tier ?label ?concept LIMIT 21 OFFSET 0`,
  `
SELECT ?concept ?label
  (MIN(IF(LCASE(STR(?label)) = "privacy" || (BOUND(?altValue) && LCASE(STR(?altValue)) = "privacy"), 1,
       IF(STRSTARTS(LCASE(STR(?label)), "privacy") || CONTAINS(LCASE(STR(?label)), " privacy") || (BOUND(?altValue) && (STRSTARTS(LCASE(STR(?altValue)), "privacy") || CONTAINS(LCASE(STR(?altValue)), " privacy"))), 2, 3))) AS ?tier)
  (SAMPLE(?codeValue) AS ?code)
  (SAMPLE(?broaderLabelValue) AS ?broaderLabel)
  (MIN(IF(BOUND(?altValue),
       CONCAT(IF(LCASE(STR(?altValue)) = "privacy", "1", IF(STRSTARTS(LCASE(STR(?altValue)), "privacy") || CONTAINS(LCASE(STR(?altValue)), " privacy"), "2", "3")), STR(?altValue)),
       "")) AS ?matchedKey) WHERE {
  VALUES ?labelProp { skos:prefLabel skos:altLabel }
  ?concept ?labelProp ?hit .
  ?hit bif:contains "'privacy'" .
  FILTER(STRSTARTS(STR(?concept), "http://eurovoc.europa.eu/"))
  FILTER(LANG(?hit) = "en")
  FILTER(CONTAINS(LCASE(STR(?hit)), "privacy"))
  ?concept a skos:Concept .
  ?concept skos:prefLabel ?label .
  FILTER(LANG(?label) = "en")
  OPTIONAL { ?concept skos:notation ?codeValue . }
  OPTIONAL {
    ?concept skos:broader ?broader .
    ?broader skos:prefLabel ?broaderLabelValue .
    FILTER(LANG(?broaderLabelValue) = "en")
  }
  OPTIONAL {
    ?concept skos:altLabel ?altValue .
    FILTER(LANG(?altValue) = "en")
    FILTER(CONTAINS(LCASE(STR(?altValue)), "privacy"))
  }
} GROUP BY ?concept ?label ORDER BY ?tier ?label ?concept LIMIT 21`,
] as const;

/**
 * {@link PRIVACY_QUERIES} for another search: `kw` the lowercased keyword the labels
 * are compared with, `phrase` the fallback's full-text phrase, `language` the label
 * language, and with `foldDashes` every label read with its dashes written `-`. With
 * `offset`, the substring query alone, paged there: a later page sends no fallback.
 */
function thesaurusQueries(
  kw: string,
  phrase: string,
  options: { language?: string; foldDashes?: boolean; offset?: number } = {},
): string[] {
  const queries = options.offset
    ? [PRIVACY_QUERIES[0].replace('OFFSET 0', `OFFSET ${options.offset}`)]
    : PRIVACY_QUERIES;
  return queries.map((query) => {
    let sent = query
      .replaceAll('"privacy"', `"${kw}"`)
      .replaceAll('" privacy"', `" ${kw}"`)
      .replaceAll("'privacy'", `'${phrase}'`)
      .replaceAll(' = "en")', ` = "${options.language ?? 'en'}")`);
    if (options.foldDashes) {
      for (const variable of ['?label', '?altValue', '?hit']) {
        sent = sent.replaceAll(
          `LCASE(STR(${variable}))`,
          `LCASE(REPLACE(STR(${variable}), "[\u2010-\u2015\u2212]", "-"))`,
        );
      }
    }
    return sent;
  });
}

/** Every query the handler sent. */
function sentQueries(): string[] {
  return mockQuery.mock.calls.map((call) => call[0] as string);
}

/** Every text block of a tool result's content[], joined. */
function contentText(result: { content: unknown[] }): string {
  return result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
}

const ACCENT_SENTENCE =
  ' An unaccented keyword misses labels spelled with accents: retry with the accented spelling if there is one (vie privée, not vie privee).';

describe('eurlex_browse_subjects keyword folding (#240)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValue([]);
  });

  it.each([
    ['an English term', { keyword: 'privacy' }, thesaurusQueries('privacy', 'privacy')],
    [
      'an accented French term',
      { keyword: 'vie privée', language: 'fr' },
      thesaurusQueries('vie privée', 'vie privée', { language: 'fr' }),
    ],
  ])('sends %s with no dash the queries v0.21.2 sent', async (_label, args, queries) => {
    await runToolContract(eurlex_browse_subjects, args);

    expect(sentQueries()).toEqual(queries);
  });

  it.each([
    ['a hyphen', 'anti-dumping', 'anti-dumping', 'anti dumping'],
    ['a non-breaking hyphen', 'anti\u2011dumping', 'anti-dumping', 'anti dumping'],
    ['an en dash', 'China\u2013Africa', 'china-africa', 'china africa'],
    ['an em dash between spaces', 'Bucharest \u2014 Ilfov', 'bucharest - ilfov', 'bucharest ilfov'],
  ])(
    'compares a keyword with %s with every dash written -, its own and each label’s',
    async (_label, keyword, kw, phrase) => {
      await runToolContract(eurlex_browse_subjects, { keyword });

      expect(sentQueries()).toEqual(thesaurusQueries(kw, phrase, { foldDashes: true }));
    },
  );

  /**
   * The dash fold adds 30 bytes to each of the substring query's eleven label
   * comparisons. A 586-character keyword's folded query is 8,188 bytes in English on a
   * first page; a three-letter language code adds 3 and each digit of the offset 1, so
   * offset 10 brings it to CELLAR's limit and offset 100 one byte past it. A later page
   * sends the substring query alone.
   */
  const LONG_DASH_KEYWORD = `a-${'a'.repeat(584)}`;
  const LONG_DASH_PHRASE = `a ${'a'.repeat(584)}`;

  it('folds the dashes of a keyword whose thesaurus query reaches CELLAR’s request limit exactly', async () => {
    await runToolContract(eurlex_browse_subjects, {
      keyword: LONG_DASH_KEYWORD,
      language: 'xyz',
      offset: 10,
    });

    expect(sentQueries()).toEqual(
      thesaurusQueries(LONG_DASH_KEYWORD, LONG_DASH_PHRASE, {
        language: 'xyz',
        foldDashes: true,
        offset: 10,
      }),
    );
    expect(sentQueries().map(sparqlRequestBytes)).toEqual([8192]);
  });

  it('sends the queries v0.21.2 sent when folding the dashes would take the thesaurus query one byte past the limit', async () => {
    await runToolContract(eurlex_browse_subjects, {
      keyword: LONG_DASH_KEYWORD,
      language: 'xyz',
      offset: 100,
    });

    expect(sentQueries()).toEqual(
      thesaurusQueries(LONG_DASH_KEYWORD, LONG_DASH_PHRASE, { language: 'xyz', offset: 100 }),
    );
  });

  it('sends a 600-character dash keyword, past the folded limit, as v0.21.2 sent it', async () => {
    const keyword = `anti-dumping ${'a'.repeat(587)}`;

    await runToolContract(eurlex_browse_subjects, { keyword });

    expect(sentQueries()).toEqual(thesaurusQueries(keyword, `anti dumping ${'a'.repeat(587)}`));
  });

  it('compares a decomposed keyword as its precomposed form', async () => {
    await runToolContract(eurlex_browse_subjects, { keyword: 'vie prive\u0301e', language: 'fr' });

    expect(sentQueries()).toEqual(thesaurusQueries('vie privée', 'vie privée', { language: 'fr' }));
  });

  it('names the accented retry on an empty first page for an unaccented keyword, on both surfaces', async () => {
    const result = await runToolContract(eurlex_browse_subjects, {
      keyword: 'vie privee',
      language: 'fr',
    });

    const notice = (result.structuredContent as { notice: string }).notice;
    expect(notice).toBe(
      `No EuroVoc concepts matched "vie privee" in language "fr". Try a broader or simpler term, or retry with language "en" for wider coverage.${ACCENT_SENTENCE}`,
    );
    expect(contentText(result)).toContain(`> ${notice}`);
  });

  it('names no accented retry for an accented keyword', async () => {
    const result = await runToolContract(eurlex_browse_subjects, {
      keyword: 'vie privée',
      language: 'fr',
    });

    const notice = (result.structuredContent as { notice: string }).notice;
    expect(notice).toBe(
      'No EuroVoc concepts matched "vie privée" in language "fr". Try a broader or simpler term, or retry with language "en" for wider coverage.',
    );
    expect(contentText(result)).not.toContain('unaccented');
  });

  it('says what keyword matching does with accents and dashes, and names one size limit whatever the keyword holds', () => {
    const { description } = eurlex_browse_subjects.input.shape.keyword;
    const when = eurlex_browse_subjects.errors?.find((e) => e.reason === 'request_too_large')?.when;

    expect(description).toContain(
      'Case is ignored, but accents must match the label as written ("vie privée", not "vie privee").',
    );
    expect(description).toContain(
      'A hyphen, en dash, em dash, or other dash in keyword matches any of them in a label ("China-Africa" finds "Forum on China–Africa Cooperation").',
    );
    expect(when).toContain(
      'about 615 ASCII characters in keyword reach it, and fewer non-ASCII characters (2–4 bytes each).',
    );
    expect(when).not.toMatch(/hyphen|dash/);
  });
});
