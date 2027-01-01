/**
 * @fileoverview Matching against EuroVoc labels in the caller's language.
 * @module tests/tools/eurlex-browse-subjects.folding.test
 */
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { eurlex_browse_subjects } from '@/mcp-server/tools/definitions/eurlex-browse-subjects.tool.js';

const query = vi.fn();
vi.mock('@/services/cellar-sparql/cellar-sparql-service.js', async (original) => ({
  ...(await original<typeof import('@/services/cellar-sparql/cellar-sparql-service.js')>()),
  getCellarSparqlService: () => ({ query, queryWithContinuation: query, maxResults: 100 }),
}));

describe('EuroVoc label matching (#240, #341)', () => {
  beforeEach(() => {
    query.mockReset();
  });
  it.each([
    ['anti-dumping', 'Anti‐dumping'],
    ['anti‑dumping', 'Anti-dumping'],
    ['China–Africa', 'Forum on China-Africa Cooperation'],
    ['China-Africa', 'Forum on China–Africa Cooperation'],
    ['Bucharest — Ilfov', 'Bucharest - Ilfov'],
    ['vie privee', 'protection de la vie privée'],
    ['VIE PRIVÉE', 'vie privee'],
    ['vie prive\u0301e', 'vie privée'],
    ['cafe', 'cafe\u0301'],
    ['παιδεια', 'παιδεία'],
    ['vie privee–sante', 'Vie privée-santé'],
  ])('matches %s to %s without sending the keyword', async (keyword, label) => {
    query
      .mockResolvedValueOnce([
        {
          concept: { type: 'uri', value: 'http://eurovoc.europa.eu/1' },
          terms: { type: 'literal', value: `p${encodeURIComponent(label)}` },
        },
      ])
      .mockResolvedValue([]);
    const r = await runToolContract(eurlex_browse_subjects, { keyword, language: 'fr' });
    expect(r.structuredContent).toMatchObject({ total: 1, concepts: [{ pref_label: label }] });
    expect(JSON.stringify(r.content)).toContain(label);
    expect(query.mock.calls[0]?.[0]).not.toContain(keyword.toLowerCase());
  });
  it.each(['vie privee', 'vie privée', '\u0301'])(
    'omits obsolete retry advice for %s',
    async (keyword) => {
      query.mockResolvedValue([
        {
          concept: { type: 'uri', value: 'http://eurovoc.europa.eu/1' },
          terms: { type: 'literal', value: 'n1' },
        },
      ]);
      const r = await runToolContract(eurlex_browse_subjects, { keyword, language: 'fr' });
      expect(r.structuredContent).toMatchObject({
        total: 0,
        notice: expect.stringContaining('language "en"'),
      });
      expect(JSON.stringify(r)).not.toContain('accented spelling');
    },
  );
  it('advertises accent and dash equivalence', () => {
    expect(eurlex_browse_subjects.input.shape.keyword.description).toMatch(/accent.*dash/i);
    expect(eurlex_browse_subjects.input.shape.keyword.description).not.toContain('must match');
  });
});
