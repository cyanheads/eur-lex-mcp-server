/**
 * @fileoverview Tests for reading CELLAR's in-force flag off the rows of one work.
 * @module tests/services/in-force.test
 */

import { describe, expect, it } from 'vitest';
import { readFutureEnd, readInForce } from '@/services/cellar-sparql/in-force.js';

const row = (columns: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(columns).map(([name, value]) => [name, { type: 'literal' as const, value }]),
  );

describe('readFutureEnd (#333)', () => {
  it('reads the latest qualifying end on the same act as the flag', () => {
    const rows = [
      row({ baseInForce: '1', baseEnd: '2027-01-31', endDate: '2030-01-01' }),
      row({ baseInForce: '1', baseEnd: '2029-09-22' }),
    ];
    expect(readFutureEnd(rows, true, '2026-12-31')).toBe('2029-09-22');
    expect(readFutureEnd(rows.reverse(), true, '2026-12-31')).toBe('2029-09-22');
    expect(readFutureEnd(rows, true, '2029-09-22')).toBeUndefined();
    expect(readFutureEnd(rows, false, '2026-12-31')).toBeUndefined();
    expect(readFutureEnd(rows, undefined, '2026-12-31')).toBeUndefined();
  });
});

describe('readInForce (#259)', () => {
  it.each([
    ['the work’s flag, as Virtuoso writes it', [{ inForce: '1' }], true],
    ['a false flag, never read as absent', [{ inForce: '0' }], false],
    ['the XSD spelling', [{ inForce: 'false' }], false],
    ['a base act’s flag', [{ baseInForce: '1' }], true],
    ['one flag over the rows of several types', [{ inForce: '0' }, { inForce: '0' }], false],
    ['no flag', [{ type: 'REG' }], undefined],
    ['no rows', [], undefined],
    ['a work flagged both ways', [{ inForce: '0' }, { inForce: '1' }], undefined],
    ['a value that is no boolean', [{ inForce: 'maybe' }], undefined],
  ] as [string, Record<string, string>[], boolean | undefined][])(
    'reads %s',
    (_label, rows, expected) => {
      expect(readInForce(rows.map(row))).toBe(expected);
      expect(readInForce(rows.map(row).reverse())).toBe(expected);
    },
  );
});
