/**
 * @fileoverview Tests for the rulings that annulled an act or declared it invalid (#256):
 * the pattern a metadata query reads them with, and the reading of its aggregate.
 * @module tests/services/voiding-rulings.test
 */

import { describe, expect, it } from 'vitest';
import {
  readVoidingRulings,
  VOIDING_RULINGS_SELECT,
  voidingRulingsPattern,
} from '@/services/cellar-sparql/voiding-rulings.js';

const ACT = 'http://publications.europa.eu/resource/cellar/6453f632-1c70-4449-b8b8-be25c8045a79';

/** A core row carrying the aggregate as CELLAR returns it: one entry a line. */
const row = (...entries: string[]) => ({
  voidingRulings: { type: 'literal', value: entries.join('\n') },
});

describe('voidingRulingsPattern', () => {
  it('reads both edges from the rulings’ side, inside one OPTIONAL', () => {
    const pattern = voidingRulingsPattern(ACT);
    expect(pattern.trim()).toMatch(/^OPTIONAL \{[\s\S]*\}$/);
    expect(pattern).toContain(`?ruling cdm:case-law_declares_void_resource_legal <${ACT}> .`);
    expect(pattern).toContain(
      `?ruling cdm:case-law_declares_void_by_preliminary_ruling_resource_legal <${ACT}> .`,
    );
    expect(VOIDING_RULINGS_SELECT).toBe(
      '(GROUP_CONCAT(DISTINCT ?voidingRuling; separator="\\n") AS ?voidingRulings)',
    );
  });
});

describe('readVoidingRulings', () => {
  it('reads one ruling with its provision (32004L0113)', () => {
    expect(readVoidingRulings(row('declared_invalid_by 62009CJ0236 A05P2'))).toEqual({
      declared_invalid_by: [{ ruling: '62009CJ0236', provisions: ['A05P2'] }],
    });
  });

  it('reads a ruling CELLAR records no provision for (32006L0024)', () => {
    expect(readVoidingRulings(row('declared_invalid_by 62012CJ0293 '))).toEqual({
      declared_invalid_by: [{ ruling: '62012CJ0293', provisions: [] }],
    });
  });

  it('keeps the two kinds apart and sorts the rulings and provisions of each (32013R1194)', () => {
    expect(
      readVoidingRulings(
        row(
          'declared_invalid_by 62022CJ0268 ',
          'declared_void_by 62014TJ0111 A02',
          'declared_void_by 62014TJ0080 A01',
          'declared_void_by 62014TJ0111 A01',
        ),
      ),
    ).toEqual({
      declared_void_by: [
        { ruling: '62014TJ0080', provisions: ['A01'] },
        { ruling: '62014TJ0111', provisions: ['A01', 'A02'] },
      ],
      declared_invalid_by: [{ ruling: '62022CJ0268', provisions: [] }],
    });
  });

  it('writes an authority-token provision as eurlex_get_relations does, once', () => {
    const token = '{AR|http://publications.europa.eu/resource/authority/fd_370/AR}';
    expect(
      readVoidingRulings(
        row(
          `declared_void_by 62007TA0039 ${token} 02 PTC)`,
          'declared_void_by 62007TA0039 AR 02 PTC)',
        ),
      ),
    ).toEqual({ declared_void_by: [{ ruling: '62007TA0039', provisions: ['AR 02 PTC)'] }] });
  });

  it('lists a ruling with no CELEX by its work URI', () => {
    const work =
      'http://publications.europa.eu/resource/cellar/00000000-0000-0000-0000-000000000001';
    expect(readVoidingRulings(row(`declared_void_by ${work} A01`))).toEqual({
      declared_void_by: [{ ruling: work, provisions: ['A01'] }],
    });
  });

  it.each([
    ['an empty aggregate, as CELLAR returns for an act no ruling struck down', row('')],
    ['a row without the column', {}],
    ['no row', undefined],
  ])('reads none from %s', (_label, binding) => {
    expect(readVoidingRulings(binding)).toEqual({});
  });
});
