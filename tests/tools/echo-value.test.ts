/**
 * @fileoverview A caller's value quoted back in a notice or error message: cut to a
 * bounded length, and with characters that would act on a terminal or reorder the
 * surrounding text written as visible escapes.
 * @module tests/tools/echo-value
 */

import { describe, expect, it } from 'vitest';
import { echoValue } from '@/mcp-server/tools/echo-value.js';

describe('echoValue', () => {
  it('retains a whole pair ending at the echo bound (#251)', () => {
    expect(echoValue(`${'a'.repeat(98)}😀x`)).toBe(`${'a'.repeat(98)}😀…`);
  });

  it('backs off a pair straddling the echo bound (#251)', () => {
    expect(echoValue(`a${'😀'.repeat(60)}`)).toBe(`a${'😀'.repeat(49)}…`);
  });

  it('keeps a value of up to 100 characters whole', () => {
    expect(echoValue('32016R0679')).toBe('32016R0679');
    expect(echoValue('a'.repeat(100))).toBe('a'.repeat(100));
  });

  it('cuts a longer value to its first 100 characters and an ellipsis', () => {
    expect(echoValue('a'.repeat(101))).toBe(`${'a'.repeat(100)}…`);
  });

  it('keeps accented letters, tabs, and line feeds as typed', () => {
    expect(echoValue('Société Générale')).toBe('Société Générale');
    expect(echoValue('a\tb\nc')).toBe('a\tb\nc');
  });

  it.each([
    ['a NUL', 'abc\u0000def', 'abc\\u{0}def'],
    ['an escape', 'x\u001B[2Jy', 'x\\u{1B}[2Jy'],
    ['a carriage return', 'a\rb', 'a\\u{D}b'],
    ['a bell', 'a\u0007', 'a\\u{7}'],
    ['a delete', 'a\u007F', 'a\\u{7F}'],
    ['a next line', 'a\u0085b', 'a\\u{85}b'],
    ['a right-to-left override', 'abc\u202Edef', 'abc\\u{202E}def'],
    ['a right-to-left isolate', 'a\u2067b\u2069', 'a\\u{2067}b\\u{2069}'],
    ['a right-to-left mark', 'a\u200Fb', 'a\\u{200F}b'],
    ['an Arabic letter mark', 'a\u061Cb', 'a\\u{61C}b'],
  ])('writes %s as a visible escape', (_label, value, echoed) => {
    expect(echoValue(value)).toBe(echoed);
  });

  it('escapes within the cut, so the echo stays bounded', () => {
    const echoed = echoValue('\u0000'.repeat(1000));
    expect(echoed).toBe(`${'\\u{0}'.repeat(100)}…`);
  });
});
