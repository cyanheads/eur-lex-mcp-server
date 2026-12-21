/**
 * @fileoverview Tests for the article a citation annotation's cited fragment names. The
 * provision form (`articleLocationPattern`) and the input grammar are tabled in
 * tests/tools/eurlex-get-relations.tool.test.ts.
 * @module tests/services/article-designator.test
 */

import { describe, expect, it } from 'vitest';
import { citedArticlePattern, parseArticle } from '@/services/cellar-sparql/article-designator.js';

/** The pattern as CELLAR's REGEX runs it: case-insensitive. */
function citedArticle(value: string): RegExp {
  const article = parseArticle(value);
  if (!article) throw new Error('Expected an article');
  return new RegExp(citedArticlePattern(article), 'i');
}

describe('citedArticlePattern (#257)', () => {
  // Every fragment is one CELLAR records on a citation (2026-12-21), or its neighbour.
  it.each([
    [
      '82',
      ['A82', 'A82P1', 'A82P2', 'A 82', 'A82 ', 'A082'],
      [
        // Another article, recital 82, and paragraph or annex 82.
        'A820',
        'A182',
        'A8',
        'A82A',
        'A82BIS',
        'A82BISP1',
        'A82 BISP1',
        'A82TER',
        'C82',
        'C82SNT1',
        'N82',
        'N82A1',
        'P82',
        '82',
        'CH82',
        // An article of an annex, a protocol, or an agreement's protocol.
        'N1A82',
        'NA82',
        'PRO3A82P1',
        'PR1A82',
        'N5PRO1A82P2',
      ],
    ],
    // Zero padding, points, sentences, indents, and rules.
    ['4', ['A04', 'A04PT1', 'A04P1PT52', 'A4PT2', 'A04 '], ['A40', 'A14', 'A04BIS', 'C4']],
    ['16', ['A16SNT1', 'A16: N 2 10 42 79'], ['A16SEPTIESP1', 'A16SEXIES']],
    ['1', ['A01R22P4', 'A01R79BIS', 'A01T1', 'A01L1', 'A01R19P2LD'], ['A11', 'A10P1', 'A01SEXIES']],
    ['71', ['A71TIR3', 'A71TIRE3', 'A71P3'], ['A71TERP1']],
    // A part, title, chapter, or section before the article.
    ['25', ['CH7A25P2', 'TIT7A25', 'CH2BISS2A25'], ['N7A25', 'CH25A07', 'CH2BISS2A25SEXIESP4']],
    ['868', ['PART4TIT3A868'], ['PART4TIT3A8680']],
    // Punctuation before a paragraph or number, and the first article of a range or list.
    ['17', ['A17.2', 'A17-L2', 'A17**', 'A17-19'], ['A170.2', 'A1']],
    ['217', ['A217-P2'], []],
    ['23', ['A023, § 2'], []],
    ['859', ['A859N6'], ['A859NONIES']],
    ['13', ['A13-20', 'A13 15'], ['A13BLB', 'A13AP1LG']],
    ['43', ['A43 P1', 'A 43P1', 'A43 JO L 73 DU 220/75 P 1'], []],
    ['119', ['A119 N 3'], ['A119NONIES']],
    ['2', ['A02'], ['A02 QUINQUIESP1LA', 'A02 SEPTIESP1LB']],
    // An alinéa of Article 17, never the first subparagraph of Article 17a.
    ['21', ['A21AL1'], ['A21A', 'A21AP1']],
    ['21a', ['A21A', 'A21AP1', 'A21BIS'], ['A21AL1', 'A21']],
    // A Latin ordinal, spaced, cut short, or misspelt.
    [
      '46a',
      ['A46BIS', 'A46 BISP3LD', 'A46BISP3', 'A46A'],
      ['A46', 'A46 B', 'A46TER', 'A46BISTERP1'],
    ],
    ['93a', ['A93BI', 'A93BIS'], ['A93', 'A93TER']],
    ['1a', ['A01bis P2'], ['A01 P2']],
    ['6c', ['A06QUATER', 'A06QUARTERP1', 'A06C'], ['A06QUATERDECIES', 'A06BIS']],
    ['28c', ['A28QUATERLA', 'A28QUATERP1'], ['A28', 'A28QUINQUIES']],
    ['9t', ['A09T', 'A09TPTB'], ['A09T2', 'A09', 'A09TER']],
    // `P`, `L`, and `S` open a segment, so only the ordinal names such an article.
    ['17l', ['A17TERDECIES'], ['A17L1', 'A17LA', 'A17']],
    ['17p', ['A17SEPTDECIESP1'], ['A17P1', 'A17P']],
    // Lower case, as a few annotations write it.
    ['104', ['a104P3'], []],
    ['44', ['a44P3ld'], []],
  ] as const)('article %s matches the fragments in it, and no other', (value, hits, misses) => {
    const pattern = citedArticle(value);
    for (const hit of hits) expect(pattern.test(hit), hit).toBe(true);
    for (const miss of misses) expect(pattern.test(miss), miss).toBe(false);
  });

  it('is one query-safe line for every article the input admits', () => {
    for (const letter of ['', ...'abcdefghijklmnopqrstuvwxyz']) {
      const article = parseArticle(`9999${letter}`);
      const pattern = article ? citedArticlePattern(article) : '';
      expect(pattern).not.toMatch(/["\\\s](?<! )/);
      // No letter leaves an empty group, which would match the bare number.
      expect(pattern).not.toContain('()');
      if (letter) expect(new RegExp(pattern, 'i').test('A9999'), letter).toBe(false);
    }
  });
});
