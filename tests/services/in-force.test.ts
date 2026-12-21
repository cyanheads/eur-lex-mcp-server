/**
 * @fileoverview Tests for reading CELLAR's in-force flag off the rows of one work.
 * @module tests/services/in-force.test
 */

import { describe, expect, it } from 'vitest';
import { readInForce } from '@/services/cellar-sparql/in-force.js';

const row = (columns: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(columns).map(([name, value]) => [name, { type: 'literal' as const, value }]),
  );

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
