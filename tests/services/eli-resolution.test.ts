/**
 * @fileoverview Tests for the SPARQL-safety primitives shared by every CELLAR
 * query builder — `escapeSparqlLiteral` (values interpolated into a `"…"` literal)
 * and `isSafeSparqlIri` (URIs interpolated into a `<…>` IRI) — plus the shared
 * input-validity primitives `CELEX_PATTERN` and `isValidCalendarDate`, the CELEX,
 * ELI, and work-URI normalizers and case-number detection (#147), and ELI
 * resolution to every row of its work (#197).
 * @module tests/services/eli-resolution.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it, vi } from 'vitest';
import {
  CELEX_PATTERN,
  celexAliasUri,
  celexLiteral,
  celexOfAliasUri,
  decodeCelexAlias,
  deriveCelexFromEli,
  eliMatchesNotice,
  encodeCelexAliasSegment,
  escapeSparqlLiteral,
  extractCelex,
  isPrefixedCaseNumber,
  isSafeSparqlIri,
  isValidCalendarDate,
  normalizeCelex,
  normalizeEli,
  normalizePublicationsEli,
  normalizeWorkUri,
  PUBLICATIONS_ELI_NAMESPACE,
  resolveEliToWork,
} from '@/services/cellar-sparql/eli-resolution.js';
import { LANGUAGE_TO_ISO_639_2 } from '@/services/eurlex-content/eurlex-content-service.js';
import { bestCpuMs } from '../helpers/cpu-time.js';

/**
 * Expected values use `String.raw` throughout: these assertions are about which
 * *characters* land in the query, and a conventional string literal would need
 * doubled backslashes that obscure exactly the thing under test. `String.raw`a\\b``
 * is the four characters a, \, \, b.
 *
 * A CELLAR work URI and the GDPR CELEX stand in for real caller input.
 */
const CELLAR_WORK_URI =
  'http://publications.europa.eu/resource/cellar/3e485e15-11bd-11e6-ba9a-01aa75ed71a1';
const EUROVOC_URI = 'http://eurovoc.europa.eu/2828';

describe('escapeSparqlLiteral', () => {
  it('leaves a value with nothing to escape unchanged', () => {
    expect(escapeSparqlLiteral('32016R0679')).toBe('32016R0679');
  });

  it('escapes a backslash', () => {
    expect(escapeSparqlLiteral('a\\b')).toBe(String.raw`a\\b`);
  });

  it('escapes a double quote', () => {
    expect(escapeSparqlLiteral('a"b')).toBe(String.raw`a\"b`);
  });

  /**
   * The defect #53 reproduces live: a short SPARQL literal cannot span lines, so a
   * raw newline in an identifier made the whole query unparseable and Virtuoso's
   * compiler error reached the caller in place of the tool's own not-found.
   */
  it('escapes a newline', () => {
    expect(escapeSparqlLiteral('32016R0679\nGDPR')).toBe(String.raw`32016R0679\nGDPR`);
  });

  /**
   * CR and tab do not currently break a query — Virtuoso accepts both raw in this
   * position, returning zero bindings rather than an error. They are escaped anyway:
   * the SPARQL grammar excludes them, and the fix should not depend on one endpoint
   * being more lenient than the spec.
   */
  it('escapes a carriage return', () => {
    expect(escapeSparqlLiteral('a\rb')).toBe(String.raw`a\rb`);
  });

  it('escapes a tab', () => {
    expect(escapeSparqlLiteral('a\tb')).toBe(String.raw`a\tb`);
  });

  /**
   * Order regression: the backslash pass must run before the passes that introduce
   * backslashes of their own. Escaping the newline first would leave the backslash
   * pass to double the escape it just added, turning the newline back into a literal
   * backslash followed by `n` (`String.raw`a\\\\nb``).
   */
  it('escapes a backslash adjacent to a newline without doubling the newline escape', () => {
    // Input characters: a, \, newline, b
    const value = 'a\\\nb';
    expect(escapeSparqlLiteral(value)).toBe(String.raw`a\\\nb`);
    expect(escapeSparqlLiteral(value)).not.toBe(String.raw`a\\\\nb`);
  });

  it('escapes every special character in one value', () => {
    expect(escapeSparqlLiteral('\\"\n\r\t')).toBe(String.raw`\\\"\n\r\t`);
  });

  /**
   * The invariant that actually matters, independent of how the passes are written:
   * nothing that a SPARQL short literal forbids survives into the query text.
   */
  it('leaves no raw control character in the output', () => {
    expect(escapeSparqlLiteral('a\nb\rc\td')).not.toMatch(/[\n\r\t]/);
  });

  it('leaves no unescaped double quote in the output', () => {
    expect(escapeSparqlLiteral('a"b')).not.toMatch(/(^|[^\\])"/);
  });

  /**
   * CELLAR accepts and keeps every other C0 control, U+007F, U+2028, U+2029, U+FEFF,
   * U+FFFE, and U+FFFF raw inside a literal, so each passes through as given.
   */
  it('passes every other control and separator character through unchanged', () => {
    const others = [
      ...Array.from({ length: 0x1f }, (_, i) => String.fromCharCode(i + 1)).filter(
        (ch) => !'\t\n\r'.includes(ch),
      ),
      '\u007f',
      '\u2028',
      '\u2029',
      '\ufeff',
      '\ufffe',
      '\uffff',
    ].join('');
    expect(others).toHaveLength(34);
    expect(escapeSparqlLiteral(`a${others}b`)).toBe(`a${others}b`);
  });

  /**
   * #235: Virtuoso ends a literal at a raw U+0000 (SQ074), so the query fails in place
   * of the tool's own miss. Its `\u0000` escape keeps the NUL in the value.
   */
  it('escapes U+0000 as its six-character \\u0000 escape (#235)', () => {
    expect(escapeSparqlLiteral('a\u0000b')).toBe(String.raw`a\u0000b`);
  });

  /**
   * Order regression: the U+0000 pass runs after the backslash pass, so the escape's
   * own backslash is not doubled into a literal backslash followed by `u0000`.
   */
  it('escapes a backslash next to U+0000 without doubling the U+0000 escape (#235)', () => {
    // Input characters: \, U+0000, then U+0000, \
    expect(escapeSparqlLiteral('\\\u0000')).toBe(String.raw`\\\u0000`);
    expect(escapeSparqlLiteral('\u0000\\')).toBe(String.raw`\u0000\\`);
    expect(escapeSparqlLiteral('\\\u0000')).not.toBe(String.raw`\\\\u0000`);
  });

  it('keeps a caller-typed \\u0000 as text, its backslash escaped', () => {
    expect(escapeSparqlLiteral(String.raw`a\u0000b`)).toBe(String.raw`a\\u0000b`);
  });

  it('leaves no raw U+0000 in the output (#235)', () => {
    expect(escapeSparqlLiteral('\u0000x\u0000\u0000')).not.toContain('\u0000');
  });

  it('carries the U+0000 escape into a typed CELEX literal (#235)', () => {
    expect(celexLiteral('32016R0679\u0000')).toBe(String.raw`"32016R0679\u0000"^^xsd:string`);
  });
});

describe('isSafeSparqlIri', () => {
  it.each([
    ['a CELLAR work URI', CELLAR_WORK_URI],
    ['a EuroVoc concept URI', EUROVOC_URI],
    ['an https URI', 'https://publications.europa.eu/resource/cellar/abc'],
  ])('accepts %s', (_label, uri) => {
    expect(isSafeSparqlIri(uri)).toBe(true);
  });

  /**
   * Whitespace is the gap #53/#60 close: the guards these replaced tested only for a
   * literal space, so a tab or newline reached `<${uri}>` and built a malformed IRI.
   * Both are confirmed live to leak Virtuoso's compiler error on the IRI path.
   */
  it.each([
    ['a tab', `${CELLAR_WORK_URI}\tX`],
    ['a newline', `${CELLAR_WORK_URI}\nX`],
    ['a carriage return', `${CELLAR_WORK_URI}\rX`],
    ['a space', `${CELLAR_WORK_URI} X`],
    ['an opening angle bracket', `${CELLAR_WORK_URI}<X`],
    ['a closing angle bracket', `${CELLAR_WORK_URI}>X`],
    ['a double quote', `${CELLAR_WORK_URI}"X`],
  ])('rejects a URI containing %s', (_label, uri) => {
    expect(isSafeSparqlIri(uri)).toBe(false);
  });

  /**
   * The rest of the IRIREF exclusion set (#140). Each passed the whitespace, angle
   * bracket, and quote check, and each is confirmed live to make CELLAR reject the
   * `<…>` IRI with SP030 — U+0000 as an HTTP 500 — leaking the internal query.
   */
  it.each([
    ['an opening brace', `${EUROVOC_URI}{X`],
    ['a closing brace', `${EUROVOC_URI}}X`],
    ['a pipe', `${CELLAR_WORK_URI}|X`],
    ['a caret', `${CELLAR_WORK_URI}^X`],
    ['a backtick', `${CELLAR_WORK_URI}\`X`],
    ['a backslash', `${CELLAR_WORK_URI}\\X`],
    ['U+0000', `${CELLAR_WORK_URI}\x00X`],
    ['U+0001', `${CELLAR_WORK_URI}\x01X`],
    ['U+001F', `${CELLAR_WORK_URI}\x1fX`],
  ])('rejects a URI containing %s', (_label, uri) => {
    expect(isSafeSparqlIri(uri)).toBe(false);
  });

  /**
   * Whitespace past U+0020, which the IRIREF grammar admits but no real URI carries:
   * the `\s` half of the guard rejects it, since the U+0000–U+0020 range cannot.
   */
  it.each([
    ['a no-break space', `${EUROVOC_URI} X`],
    ['a line separator', `${CELLAR_WORK_URI} X`],
    ['an ideographic space', `${CELLAR_WORK_URI}　X`],
  ])('rejects a URI containing %s', (_label, uri) => {
    expect(isSafeSparqlIri(uri)).toBe(false);
  });

  it('accepts U+007F, which the IRIREF grammar does not exclude', () => {
    expect(isSafeSparqlIri(`${EUROVOC_URI}\x7f`)).toBe(true);
  });

  it.each([
    ['a bare token', 'not-a-uri'],
    ['a non-http scheme', 'ftp://example.org/x'],
    ['an empty string', ''],
  ])('rejects %s', (_label, value) => {
    expect(isSafeSparqlIri(value)).toBe(false);
  });
});

/**
 * The structural CELEX floor applied at the schema layer, before a CELLAR
 * round-trip is spent on an identifier that can never resolve. Sector coverage is
 * the point: the corpus spans digit sectors 0–9 plus the letter sectors C and E,
 * and real values carry treaty slashes, corrigendum parentheses, consolidation
 * date suffixes, and national-measure underscores.
 *
 * The floor is a plain charset-and-length pattern with no lookarounds, so the
 * advertised JSON Schema `pattern` stays usable by RE2-family validators. A value
 * made only of digits, or only of uppercase letters, therefore passes the floor —
 * existence is CELLAR's answer, not this pattern's.
 */
describe('CELEX_PATTERN', () => {
  it.each([
    ['sector 0, consolidated version', '02016R0679-20160504'],
    ['sector 1, treaty reference with slashes', '11957A/PRO/CJ/09'],
    ['sector 1, a second slashed treaty reference', '12008M/PRO/07'],
    ['sector 1, the shortest value in the corpus', '11997M'],
    ['sector 2, external relations', '22001D0815'],
    ['sector 3, regulation', '32016R0679'],
    ['sector 3, directive', '32016L0680'],
    ['sector 3, corrigendum marker', '32016R0679R(02)'],
    ['sector 4, complementary legislation', '42002D0234'],
    ['sector 5, preparatory act', '52016PC0001'],
    ['sector 6, case law', '62024CJ0629'],
    ['sector 7, national implementing measure', '72014L0056FIN_240353'],
    ['sector 8, national case law', '82003PT1111(51)'],
    ['sector 9, parliamentary question', '91980E001013'],
    ['sector C, OJ C series', 'C/2026/01104'],
    ['sector E, EFTA document', 'E2016C0186'],
  ])('accepts a real %s', (_label, celex) => {
    expect(CELEX_PATTERN.test(celex)).toBe(true);
  });

  it.each([
    ['a bare zero', '0'],
    ['a lowercase word', 'hello'],
    ['whitespace only', '   '],
    ['an empty string', ''],
    ['a value shorter than six characters', '3201R'],
    ['a lowercased CELEX', '32016r0679'],
    ['a value with an embedded space', '32016R0679 GDPR'],
    ['a value with an embedded newline', '32016R0679\nGDPR'],
    ['a value with a trailing backslash', '32016R0679\\'],
    ['a value with an embedded double quote', '32016R0679"'],
    ['a leading-punctuation value', '-2016R0679'],
  ])('rejects %s', (_label, value) => {
    expect(CELEX_PATTERN.test(value)).toBe(false);
  });

  it('is stateless across repeated tests of the same value', () => {
    // A `g`-flagged regex would advance lastIndex and alternate true/false here.
    expect(CELEX_PATTERN.test('32016R0679')).toBe(true);
    expect(CELEX_PATTERN.test('32016R0679')).toBe(true);
  });
});

/**
 * Calendar validity for the date filters. The shape regex on those fields admits
 * any four-two-two digit string, and CELLAR answers an impossible `xsd:date`
 * comparison with zero bindings rather than an error, so the calendar has to be
 * checked before the query is built.
 */
describe('isValidCalendarDate', () => {
  it.each([
    ['an ordinary date', '2016-04-27'],
    ['the first day of a month', '2020-01-01'],
    ['the last day of a 31-day month', '2020-12-31'],
    ['the last day of a 30-day month', '2020-04-30'],
    ['a leap day in a leap year', '2024-02-29'],
    ['a leap day in a 400-year leap year', '2000-02-29'],
    ['the last day of February in a common year', '2023-02-28'],
  ])('accepts %s', (_label, value) => {
    expect(isValidCalendarDate(value)).toBe(true);
  });

  it.each([
    ['an impossible month and day', '2026-99-99'],
    ['month 13', '2026-13-01'],
    ['month 00', '2026-00-01'],
    ['day 00', '2026-01-00'],
    ['day 32 in a 31-day month', '2026-01-32'],
    ['day 31 in a 30-day month', '2026-04-31'],
    ['a leap day in a common year', '2023-02-29'],
    ['a leap day in a non-leap century year', '1900-02-29'],
  ])('rejects %s', (_label, value) => {
    expect(isValidCalendarDate(value)).toBe(false);
  });

  it.each([
    ['a year alone', '2016'],
    ['a single-digit month and day', '2026-2-9'],
    ['a leading-whitespace value', ' 2026-01-01'],
    ['a trailing-whitespace value', '2026-01-01 '],
    ['a slash-separated date', '2026/01/01'],
    ['an empty string', ''],
    ['a datetime', '2026-01-01T00:00:00Z'],
  ])('rejects %s on shape alone', (_label, value) => {
    expect(isValidCalendarDate(value)).toBe(false);
  });
});

/**
 * Identifier normalization (#147): every form a citation pasted from a EUR-Lex page
 * or a browser URL takes, mapped to the canonical form CELLAR resolves, and every
 * other value returned as given (trimmed) for the field's own check to decide.
 */
describe('normalizeCelex / extractCelex', () => {
  it.each([
    ['lowercase', '32016r0679', '32016R0679'],
    ['lowercase consolidated', '02016r0679-20160504', '02016R0679-20160504'],
    ['lowercase corrigendum', '32016r0679r(02)', '32016R0679R(02)'],
    ['a CELEX: prefix', 'CELEX:32016R0679', '32016R0679'],
    ['a lowercase prefix', 'celex:32016R0679', '32016R0679'],
    ['a prefix and a lowercase CELEX', 'CELEX:32016r0679', '32016R0679'],
    ['a percent-encoded prefix', 'CELEX%3A32016R0679', '32016R0679'],
    ['a prefix and a space', 'CELEX: 32016R0679', '32016R0679'],
    ['a prefix and surrounding whitespace', '  CELEX:32016R0679 ', '32016R0679'],
    [
      'a legal-content TXT URL',
      'https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:32016R0679',
      '32016R0679',
    ],
    [
      'a legal-content URL with an encoded colon',
      'https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX%3A32016R0679',
      '32016R0679',
    ],
    [
      'a legal-content URL with a lowercase prefix',
      'https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=celex:32016R0679',
      '32016R0679',
    ],
    [
      'a French legal-content URL',
      'https://eur-lex.europa.eu/legal-content/FR/TXT/?uri=CELEX:32016R0679',
      '32016R0679',
    ],
    [
      'a TXT/HTML URL',
      'https://eur-lex.europa.eu/legal-content/EN/TXT/HTML/?uri=CELEX:32016R0679',
      '32016R0679',
    ],
    [
      'a TXT/PDF URL',
      'https://eur-lex.europa.eu/legal-content/EN/TXT/PDF/?uri=CELEX:32016R0679',
      '32016R0679',
    ],
    [
      'an ALL URL',
      'https://eur-lex.europa.eu/legal-content/EN/ALL/?uri=CELEX:32016R0679',
      '32016R0679',
    ],
    [
      'an AUTO URL',
      'https://eur-lex.europa.eu/legal-content/EN/AUTO/?uri=CELEX:32016R0679',
      '32016R0679',
    ],
    [
      'a URL with extra parameters',
      'https://eur-lex.europa.eu/legal-content/EN/TXT/?qid=1&uri=CELEX:32016R0679&from=EN',
      '32016R0679',
    ],
    [
      'a URL with a fragment',
      'https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:32016R0679#d1e40-1-1',
      '32016R0679',
    ],
    [
      'a URL naming a consolidated version',
      'https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:02016R0679-20160504',
      '02016R0679-20160504',
    ],
    [
      'a URL naming a percent-encoded corrigendum',
      'https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:32016R0679R%2802%29',
      '32016R0679R(02)',
    ],
    [
      'an http URL with an upper-case host',
      'http://EUR-LEX.EUROPA.EU/legal-content/EN/TXT/?uri=CELEX:32016R0679',
      '32016R0679',
    ],
    [
      'the legacy LexUriServ URL',
      'https://eur-lex.europa.eu/LexUriServ/LexUriServ.do?uri=CELEX:31995L0046:EN:HTML',
      '31995L0046',
    ],
    [
      'a resource/celex alias URI',
      'http://publications.europa.eu/resource/celex/32016R0679',
      '32016R0679',
    ],
    [
      'an https resource/celex alias URI',
      'https://publications.europa.eu/resource/celex/32016R0679',
      '32016R0679',
    ],
    [
      'an encoded corrigendum alias URI',
      'http://publications.europa.eu/resource/celex/32016R0679R%2802%29',
      '32016R0679R(02)',
    ],
  ])('reads %s', (_label, value, celex) => {
    expect(normalizeCelex(value)).toBe(celex);
  });

  it.each([
    ['a canonical CELEX', '32016R0679'],
    ['a consolidated CELEX', '02016R0679-20160504'],
    ['a slashed treaty reference', '11957A/PRO/CJ/09'],
    ['a sector-C CELEX', 'C/2026/01104'],
  ])('returns %s unchanged', (_label, celex) => {
    expect(normalizeCelex(celex)).toBe(celex);
    expect(extractCelex(celex)).toBeUndefined();
  });

  it.each([
    [
      'an OJ uri parameter',
      'https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=OJ:L:2016:119:TOC',
    ],
    [
      'a uriserv parameter',
      'https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=uriserv:OJ.L_.2016.119.01.0001.01.ENG',
    ],
    ['a URL on another host', 'https://example.com/?uri=CELEX:32016R0679'],
    ['a EUR-Lex URL with no uri parameter', 'https://eur-lex.europa.eu/homepage.html'],
    ['a CELLAR work URI', 'http://publications.europa.eu/resource/cellar/3e485e15-11bd-11e6'],
    ['a word', 'privacy'],
    ['a case number', 'C-131/12'],
    ['a bare EuroVoc code', '3030'],
  ])('extracts no CELEX from %s', (_label, value) => {
    expect(extractCelex(value)).toBeUndefined();
  });

  it('keeps a URL whose uri names no CELEX failing the CELEX check', () => {
    const url = 'https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=OJ:L:2016:119:TOC';
    expect(CELEX_PATTERN.test(normalizeCelex(url))).toBe(false);
  });

  it('keeps a malformed percent escape as given', () => {
    expect(normalizeCelex('CELEX%3A3201%ZZ')).toBe('3201%ZZ');
  });
});

describe('normalizeEli', () => {
  const OJ = 'http://data.europa.eu/eli/reg/2016/679/oj';
  it.each([
    ['a trailing slash', 'http://data.europa.eu/eli/reg/2016/679/oj/', OJ],
    ['several trailing slashes', 'http://data.europa.eu/eli/reg/2016/679/oj///', OJ],
    ['https', 'https://data.europa.eu/eli/reg/2016/679/oj', OJ],
    [
      'an https bare work ELI',
      'https://data.europa.eu/eli/reg/2016/679',
      'http://data.europa.eu/eli/reg/2016/679',
    ],
    ['the eur-lex host over https', 'https://eur-lex.europa.eu/eli/reg/2016/679/oj', OJ],
    ['the eur-lex host over http', 'http://eur-lex.europa.eu/eli/reg/2016/679/oj', OJ],
    ['no scheme', 'data.europa.eu/eli/reg/2016/679/oj', OJ],
    ['an upper-case scheme and host', 'HTTP://DATA.EUROPA.EU/eli/reg/2016/679/oj', OJ],
    ['a language segment after /oj', 'http://data.europa.eu/eli/reg/2016/679/oj/eng', OJ],
    ['a French language segment', 'http://data.europa.eu/eli/reg/2016/679/oj/fra', OJ],
    ['the eur-lex host and a language', 'https://eur-lex.europa.eu/eli/reg/2016/679/oj/eng', OJ],
    ['a language and a trailing slash', 'http://data.europa.eu/eli/reg/2016/679/oj/deu/', OJ],
    [
      'a language after a point in time',
      'http://data.europa.eu/eli/reg/2016/679/2016-05-04/eng',
      'http://data.europa.eu/eli/reg/2016/679/2016-05-04',
    ],
    [
      'a language after a corrigendum /oj',
      'http://data.europa.eu/eli/reg/2016/679/corrigendum/2018-05-23/oj/eng',
      'http://data.europa.eu/eli/reg/2016/679/corrigendum/2018-05-23/oj',
    ],
    [
      'the legacy-directive ELI on eur-lex',
      'https://eur-lex.europa.eu/eli/dir/1995/46/oj',
      'http://data.europa.eu/eli/dir/1995/46/oj',
    ],
  ])('rewrites %s', (_label, value, eli) => {
    expect(normalizeEli(value)).toBe(eli);
  });

  it.each([
    ['a canonical OJ ELI', OJ],
    ['a bare work ELI', 'http://data.europa.eu/eli/reg/2016/679'],
    ['a point-in-time ELI', 'http://data.europa.eu/eli/reg/2016/679/2016-05-04'],
    ['a format segment after the language', 'http://data.europa.eu/eli/reg/2016/679/oj/eng/pdf'],
    ['a language segment not after a manifestation', 'http://data.europa.eu/eli/reg/2016/eng'],
    ['an unknown three-letter segment', 'http://data.europa.eu/eli/reg/2016/679/oj/xyz'],
    ['a word', 'privacy'],
    ['a CELEX', '32016R0679'],
  ])('leaves %s unchanged', (_label, value) => {
    expect(normalizeEli(value)).toBe(value);
  });

  it('drops exactly the 24 EUR-Lex language codes', () => {
    for (const code of Object.values(LANGUAGE_TO_ISO_639_2)) {
      expect(normalizeEli(`${OJ}/${code}`)).toBe(OJ);
    }
    expect(Object.values(LANGUAGE_TO_ISO_639_2)).toHaveLength(24);
  });
});

describe('normalizeWorkUri / celexOfAliasUri', () => {
  const WORK = 'http://publications.europa.eu/resource/cellar/3e485e15-11bd-11e6-ba9a-01aa75ed71a1';
  it.each([
    ['https', WORK.replace('http:', 'https:')],
    [
      'an upper-case scheme and host',
      WORK.replace('http://publications.europa.eu', 'HTTP://PUBLICATIONS.EUROPA.EU'),
    ],
    ['surrounding whitespace', ` ${WORK} `],
  ])('rewrites %s to the http form', (_label, value) => {
    expect(normalizeWorkUri(value)).toBe(WORK);
  });

  it.each([
    ['a canonical work URI', WORK],
    ['another host', 'https://example.com/x'],
    ['an empty string', ''],
  ])('leaves %s unchanged', (_label, value) => {
    expect(normalizeWorkUri(value)).toBe(value);
  });

  it.each([
    ['http', 'http://publications.europa.eu/resource/celex/32016R0679', '32016R0679'],
    ['https', 'https://publications.europa.eu/resource/celex/32016r0679', '32016R0679'],
    [
      'an encoded corrigendum',
      'http://publications.europa.eu/resource/celex/32016R0679R%2802%29',
      '32016R0679R(02)',
    ],
  ])('reads the CELEX of an alias URI over %s', (_label, uri, celex) => {
    expect(celexOfAliasUri(uri)).toBe(celex);
  });

  /**
   * The reader does not judge whether a work carries the CELEX: a copy's or second
   * work's suffixed alias names a CELEX no work carries, while CELLAR holds CELEX numbers
   * ending in the same suffixes (`…_1`, `…_EXT`, `…_SUM`, `…_INF`, `…_RES`) and national
   * measures' `…CZE_225030`, so whether the value is held is CELLAR's answer, read by
   * the work_uri paths.
   */
  it.each([
    ['a do_not_index copy', '62022TJ0181_1'],
    ['a second work', '62022TJ0181_EXT'],
    ['a case-law summary holding no CELEX', '62016CO0505_SUM'],
    ['a national measure', '71989L0391CZE_225030'],
    ['a case-law abstract', '62021CJ0521_RES'],
    ['an extract CELLAR holds under its suffixed CELEX', '62018TJ0108_EXT'],
    ['the one copy CELLAR holds under its suffixed CELEX', '62021CO0121_1'],
  ])('reads the suffixed CELEX of %s alias as given', (_label, celex) => {
    expect(celexOfAliasUri(`http://publications.europa.eu/resource/celex/${celex}`)).toBe(celex);
  });

  it.each([
    ['a cellar work URI', WORK],
    ['an alias with a query', 'http://publications.europa.eu/resource/celex/32016R0679?x=1'],
    ['an alias holding no CELEX', 'http://publications.europa.eu/resource/celex/x'],
  ])('reads no CELEX from %s', (_label, uri) => {
    expect(celexOfAliasUri(uri)).toBeUndefined();
  });
});

describe('isPrefixedCaseNumber', () => {
  it.each([
    'C-131/12',
    'Case C-131/12',
    'case c-131/12',
    'T-1/99 P',
    'F-12/05',
    'C‑131/12',
    '  C-131/12  ',
  ])('matches %s', (value) => {
    expect(isPrefixedCaseNumber(value)).toBe(true);
  });

  it.each([
    '26/62',
    '32016R0679',
    'C/2026/01104',
    'privacy',
    'Directive 95/46/EC',
    'ECLI:EU:C:2014:317',
  ])('does not match %s', (value) => {
    expect(isPrefixedCaseNumber(value)).toBe(false);
  });
});

describe('resolveEliToWork (#197, #202)', () => {
  const ctx = createMockContext();
  const literal = (value: string) => ({ type: 'literal', value });
  const RESOURCE_TYPE = 'http://publications.europa.eu/resource/authority/resource-type/';
  const CORRIGENDUM_ELI = 'http://data.europa.eu/eli/reg/2016/679/corrigendum/2018-05-23/oj';
  /** The rows CELLAR answers the corrigendum ELI with: one per type of its one work. */
  const corrigendumRows = ['CORRIGENDUM', 'REG'].map((type) => ({
    work: { type: 'uri', value: CELLAR_WORK_URI },
    celexNumber: literal('32016R0679R(02)'),
    type: { type: 'uri', value: `${RESOURCE_TYPE}${type}` },
    title: literal('Corrigendum to Regulation (EU) 2016/679'),
  }));
  type Rows = typeof corrigendumRows;

  it('returns every row of the work, its types and English title included', async () => {
    const query = vi.fn(async (_q: string): Promise<Rows> => corrigendumRows);

    const rows = await resolveEliToWork({ query }, CORRIGENDUM_ELI, ctx);

    expect(rows).toEqual(corrigendumRows);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('matches the typed ELI literal, reads the English expression title, and sends no LIMIT', async () => {
    const query = vi.fn(async (_q: string): Promise<Rows> => corrigendumRows);
    await resolveEliToWork({ query }, CORRIGENDUM_ELI, ctx);

    const sparql = query.mock.calls[0]?.[0] as string;
    expect(sparql).toContain(`?work cdm:resource_legal_eli "${CORRIGENDUM_ELI}"^^xsd:anyURI .`);
    expect(sparql).toMatch(
      /^\nSELECT \?work \?celexNumber \?type \?date \?consDate \?title \?inForce \?baseInForce \?endDate \?baseEnd WHERE \{/,
    );
    expect(sparql).toContain('OPTIONAL { ?work cdm:resource_legal_in-force ?inForce . }');
    expect(sparql).toContain('?expr cdm:expression_belongs_to_work ?work .');
    expect(sparql).toContain(
      '?expr cdm:expression_uses_language <http://publications.europa.eu/resource/authority/language/ENG> .',
    );
    expect(sparql).toContain('?expr cdm:expression_title ?title .');
    expect(sparql).not.toContain('LIMIT');
  });

  it('retries a bare work-level ELI once with /oj and returns that work’s rows', async () => {
    const query = vi
      .fn(async (_q: string): Promise<Rows> => [])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(corrigendumRows);

    const rows = await resolveEliToWork({ query }, 'http://data.europa.eu/eli/reg/2016/679', ctx);

    expect(rows).toEqual(corrigendumRows);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1]?.[0]).toContain(
      '"http://data.europa.eu/eli/reg/2016/679/oj"^^xsd:anyURI',
    );
  });

  /**
   * #235: an ELI carrying U+0000 (eurlex_lookup_celex `identifier`, eurlex_get_document
   * `eli_uri`) reaches both the exact match and its `/oj` retry as the escape, so
   * CELLAR answers each with no row rather than failing the query.
   */
  it('sends an ELI holding U+0000 as its escape, in the match and the /oj retry', async () => {
    const query = vi.fn(async (_q: string): Promise<Rows> => []);

    const rows = await resolveEliToWork(
      { query },
      'http://data.europa.eu/eli/reg/2016/679\u0000',
      ctx,
    );

    expect(rows).toEqual([]);
    expect(query).toHaveBeenCalledTimes(2);
    const [match, retry] = query.mock.calls.map(([sparql]) => sparql);
    expect(match).toContain(String.raw`"http://data.europa.eu/eli/reg/2016/679\u0000"^^xsd:anyURI`);
    expect(retry).toContain(
      String.raw`"http://data.europa.eu/eli/reg/2016/679\u0000/oj"^^xsd:anyURI`,
    );
    expect(`${match}${retry}`).not.toContain('\u0000');
  });

  it('returns no rows for an ELI no work carries, without retrying a manifestation ELI', async () => {
    const query = vi.fn(async (_q: string): Promise<Rows> => []);

    const rows = await resolveEliToWork(
      { query },
      'http://data.europa.eu/eli/reg/2016/679/2016-05-04',
      ctx,
    );

    expect(rows).toEqual([]);
    expect(query).toHaveBeenCalledTimes(1);
  });

  /**
   * #295 reproducing tests: on a partial consolidated replica, `cdm:resource_legal_eli`
   * and `cdm:resource_legal_id_celex` are absent while `owl:sameAs` under
   * `http://publications.europa.eu/resource/eli/` + `http://publications.europa.eu/resource/celex/`
   * and `cdm:act_consolidated_date` remain present.
   */
  it('resolves a partial consolidated ELI via owl:sameAs + act_consolidated_date and decodes percent-encoded CELEX aliases (#295)', async () => {
    const partialQuery = vi.fn(async (sparql: string) => {
      const hasAliasArm =
        sparql.includes(
          '<http://www.w3.org/2002/07/owl#sameAs> <http://publications.europa.eu/resource/eli/dec/2014/477/2017-08-22>',
        ) &&
        sparql.includes('cdm:act_consolidated_date') &&
        sparql.includes('http://publications.europa.eu/resource/celex/');
      if (!hasAliasArm) return [];
      return [
        {
          work: {
            type: 'uri',
            value:
              'http://publications.europa.eu/resource/cellar/700327e1-8af4-437d-bea8-2c575008e4e0',
          },
          celexNumber: literal('02014D0029%2801%29-20170822'),
          consDate: literal('2017-08-22'),
          baseInForce: literal('0'),
          title: literal('Decision of the European Central Bank of 2 July 2014'),
        },
      ];
    });

    const rows = await resolveEliToWork(
      { query: partialQuery },
      'http://data.europa.eu/eli/dec/2014/477/2017-08-22',
      ctx,
    );

    expect(partialQuery).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.celexNumber?.value).toBe('02014D0029(01)-20170822');
    expect(rows[0]?.consDate?.value).toBe('2017-08-22');
  });

  it('omits the owl:sameAs ELI IRI arm when the caller ELI carries SPARQL-unsafe IRI characters (#295)', async () => {
    const query = vi.fn(async (_q: string): Promise<Rows> => []);
    await resolveEliToWork(
      { query },
      'http://data.europa.eu/eli/reg/2023/1542/2026-11-11>bad',
      ctx,
    );

    const sparql = query.mock.calls[0]?.[0] as string;
    expect(sparql).not.toContain('http://publications.europa.eu/resource/eli/');
  });
});

describe('CELEX and ELI alias helpers (#295)', () => {
  it('encodes RFC 3986 / ENCODE_FOR_URI CELEX alias segments and builds alias URIs', () => {
    expect(encodeCelexAliasSegment('02023R1542-20261111')).toBe('02023R1542-20261111');
    expect(encodeCelexAliasSegment('02014D0029(01)-20170822')).toBe('02014D0029%2801%29-20170822');
    expect(encodeCelexAliasSegment('12016E/TXT')).toBe('12016E%2FTXT');
    expect(encodeCelexAliasSegment("A!'()*")).toBe('A%21%27%28%29%2A');
    expect(celexAliasUri('02014D0029(01)-20170822')).toBe(
      'http://publications.europa.eu/resource/celex/02014D0029%2801%29-20170822',
    );
  });

  it('decodes CELEX alias suffixes and full URIs safely without throwing on malformed escapes', () => {
    expect(decodeCelexAlias('02014D0029%2801%29-20170822')).toBe('02014D0029(01)-20170822');
    expect(
      decodeCelexAlias('http://publications.europa.eu/resource/celex/02014D0029%2801%29-20170822'),
    ).toBe('02014D0029(01)-20170822');
    expect(decodeCelexAlias('02023R1542-20261111')).toBe('02023R1542-20261111');
    expect(decodeCelexAlias('02014%ZZ-20170822')).toBe('02014%ZZ-20170822');
  });

  it('rewrites PUBLICATIONS_ELI_NAMESPACE URIs to ELI_NAMESPACE and leaves others unchanged', () => {
    expect(PUBLICATIONS_ELI_NAMESPACE).toBe('http://publications.europa.eu/resource/eli/');
    expect(
      normalizePublicationsEli(
        'http://publications.europa.eu/resource/eli/reg/2023/1542/2026-11-11',
      ),
    ).toBe('http://data.europa.eu/eli/reg/2023/1542/2026-11-11');
    expect(normalizePublicationsEli('http://data.europa.eu/eli/reg/2023/1542/2026-11-11')).toBe(
      'http://data.europa.eu/eli/reg/2023/1542/2026-11-11',
    );
  });
});

const BASE_CHARS = 5_000;
const SPAN_CHARS = 320_000;

/** Main-thread CPU time of one call of `run`, timed over `calls` calls in a row. */
async function cpuMsPerCall(run: () => unknown, calls: number): Promise<number> {
  const batch = () => {
    for (let call = 0; call < calls; call++) run();
  };
  return (await bestCpuMs(batch, 1)) / calls;
}

/**
 * Asserts the work `setup(n)` returns grows linearly with `n`, doubling from 5k to
 * 320k characters. `setup` builds the `n`-character input outside the measurement
 * and returns the call to time. Each measurement repeats the call to cover 320k
 * characters, so a 5k call is timed well above the timer's resolution; each size is
 * timed beside a fresh timing of the 5k baseline, the least of five alternating
 * rounds each, so a round that lands on a slower core slows both. The baseline is
 * floored at 0.01 ms: a pass costing less than that per call is only copying the
 * string, where Node's allocator charges several times more per character once a
 * string is large, while a quadratic pass over 5k characters costs well above it. A
 * size fails once its growth over the baseline passes four times linear (256 across
 * the full 64× span) or its per-call CPU time passes its share of `maxSpanMs`, so a
 * super-linear pass fails at the first size that shows it instead of running on to
 * 320k.
 */
async function expectLinearGrowth(
  setup: (n: number) => () => unknown,
  maxSpanMs: number,
): Promise<void> {
  const base = setup(BASE_CHARS);
  for (let n = BASE_CHARS * 2; n <= SPAN_CHARS; n *= 2) {
    const sized = setup(n);
    let tBase = Number.POSITIVE_INFINITY;
    let tSized = Number.POSITIVE_INFINITY;
    for (let round = 0; round < 5; round++) {
      tBase = Math.min(tBase, await cpuMsPerCall(base, SPAN_CHARS / BASE_CHARS));
      tSized = Math.min(tSized, await cpuMsPerCall(sized, SPAN_CHARS / n));
    }
    tBase = Math.max(0.01, tBase);
    const timings = `${tSized.toFixed(4)} ms at ${n}, ${tBase.toFixed(4)} ms at ${BASE_CHARS}`;
    expect(tSized / tBase, timings).toBeLessThan((4 * n) / BASE_CHARS);
    expect(tSized, timings).toBeLessThan((maxSpanMs * n) / SPAN_CHARS);
  }
}

/**
 * The normalizers scan caller-sized text. Each is timed in thread CPU across a 64×
 * span on the inputs that would drive a backtracking pattern or a rescan: a run of
 * slashes with no end (the trailing-slash strip), a repeated prefix opener, a
 * EUR-Lex URL of repeated `&` parameters, and a case-number opener with no year.
 * A timed body is synchronous CPU work Vitest cannot interrupt, so its per-test
 * timeout is off; the per-size CPU bound stops a super-linear pass instead.
 */
describe('identifier normalizers run in linear time', () => {
  const cases: [string, (n: number) => () => unknown][] = [
    [
      'normalizeEli over a slash run',
      (n) => {
        const value = `http://data.europa.eu/eli/${'/'.repeat(n)}x`;
        return () => normalizeEli(value);
      },
    ],
    [
      'normalizeEli over trailing slashes',
      (n) => {
        const value = `http://data.europa.eu/eli/reg${'/'.repeat(n)}`;
        return () => normalizeEli(value);
      },
    ],
    [
      'normalizeCelex over repeated prefixes',
      (n) => {
        const value = 'celex:'.repeat(n / 6);
        return () => normalizeCelex(value);
      },
    ],
    [
      'normalizeCelex over a parameter run',
      (n) => {
        const value = `https://eur-lex.europa.eu/?${'&'.repeat(n)}uri=x`;
        return () => normalizeCelex(value);
      },
    ],
    [
      'normalizeWorkUri over a long path',
      (n) => {
        const value = `https://publications.europa.eu/resource/${'a'.repeat(n)}`;
        return () => normalizeWorkUri(value);
      },
    ],
    [
      'isPrefixedCaseNumber over an opener with no year',
      (n) => {
        const value = `Case${' '.repeat(n)}C-${'1'.repeat(n)}`;
        return () => isPrefixedCaseNumber(value);
      },
    ],
  ];
  it.each(cases)('%s', (_label, setup) => expectLinearGrowth(setup, 250), 0);
});

/**
 * `escapeSparqlLiteral` runs one pass per escaped character over caller-sized text
 * (#235 added the U+0000 pass). Timed on one long line ending in a break, on line
 * breaks throughout, on a run of U+0000, and on backslash and U+0000 alternating, so
 * every pass that rewrites its character runs at its densest.
 */
describe('escapeSparqlLiteral runs in linear time', () => {
  const cases: [string, (n: number) => string][] = [
    ['one long line ending in a break', (n) => `${'§1 x'.repeat(n / 4)}\ny`],
    ['line breaks throughout', (n) => '  \r\n'.repeat(n / 4)],
    ['a run of U+0000', (n) => '\u0000'.repeat(n)],
    ['backslash and U+0000 alternating', (n) => '\\\u0000'.repeat(n / 2)],
  ];
  it.each(cases)(
    '%s',
    (_label, input) =>
      expectLinearGrowth((n) => {
        const value = input(n);
        return () => escapeSparqlLiteral(value);
      }, 50),
    0,
  );
});

describe('deriveCelexFromEli and eliMatchesNotice (#296)', () => {
  it.each([
    ['reg /oj', 'http://data.europa.eu/eli/reg/2016/679/oj', '32016R0679'],
    ['reg bare', 'http://data.europa.eu/eli/reg/2016/679', '32016R0679'],
    ['reg_impl /oj', 'http://data.europa.eu/eli/reg_impl/2026/2870/oj', '32026R2870'],
    ['reg_impl bare', 'http://data.europa.eu/eli/reg_impl/2026/2870', '32026R2870'],
    ['reg_del /oj', 'http://data.europa.eu/eli/reg_del/2026/2330/oj', '32026R2330'],
    ['dir /oj', 'http://data.europa.eu/eli/dir/1995/46/oj', '31995L0046'],
    ['dir_impl bare', 'http://data.europa.eu/eli/dir_impl/2020/1', '32020L0001'],
    ['dir_del /oj', 'http://data.europa.eu/eli/dir_del/2020/12/oj', '32020L0012'],
    ['dec /oj', 'http://data.europa.eu/eli/dec/2026/2858/oj', '32026D2858'],
    ['dec_impl bare', 'http://data.europa.eu/eli/dec_impl/2024/123', '32024D0123'],
    ['dec_del /oj', 'http://data.europa.eu/eli/dec_del/2024/1234/oj', '32024D1234'],
    [
      'https eur-lex with language segment',
      'https://eur-lex.europa.eu/eli/reg_impl/2026/2870/oj/eng',
      '32026R2870',
    ],
  ])('derives CELEX for %s', (_label, eli, expected) => {
    expect(deriveCelexFromEli(eli)).toBe(expected);
  });

  it.each([
    ['consolidated date ELI', 'http://data.europa.eu/eli/reg/2023/1542/2026-11-11'],
    ['corrigendum ELI', 'http://data.europa.eu/eli/reg/2016/679/corrigendum/2016-11-22/oj'],
    ['sub-article ELI', 'http://data.europa.eu/eli/reg/2016/679/art_1/oj'],
    ['format segment after language', 'http://data.europa.eu/eli/reg/2016/679/oj/eng/pdf'],
    ['reg_financ (CELEX type Q)', 'http://data.europa.eu/eli/reg_financ/1968/313/oj'],
    ['dec_draft (sector 2)', 'http://data.europa.eu/eli/dec_draft/2025/456/oj'],
    ['treaty ELI', 'http://data.europa.eu/eli/treaty/tfeu_2012/oj'],
    ['5-digit number', 'http://data.europa.eu/eli/reg/2026/10000/oj'],
    ['zero number', 'http://data.europa.eu/eli/reg/2026/0/oj'],
    ['zero-padded zero number', 'http://data.europa.eu/eli/reg/2026/0000/oj'],
    ['year before 1951', 'http://data.europa.eu/eli/reg/1950/1/oj'],
    ['year 0000', 'http://data.europa.eu/eli/reg/0000/1/oj'],
    ['far-future year', 'http://data.europa.eu/eli/reg/2099/1/oj'],
    ['non-ELI string', '32026R2870'],
  ])('returns undefined for %s', (_label, eli) => {
    expect(deriveCelexFromEli(eli)).toBeUndefined();
  });

  it('matches exact ELI or bare work-level /oj against normalized notice ELIs only', () => {
    const noticeElis = ['http://data.europa.eu/eli/reg_impl/2026/2870/oj'];
    expect(eliMatchesNotice('http://data.europa.eu/eli/reg_impl/2026/2870/oj', noticeElis)).toBe(
      true,
    );
    expect(eliMatchesNotice('http://data.europa.eu/eli/reg_impl/2026/2870', noticeElis)).toBe(true);
    expect(
      eliMatchesNotice('https://eur-lex.europa.eu/eli/reg_impl/2026/2870/oj/eng', noticeElis),
    ).toBe(true);
    expect(eliMatchesNotice('http://data.europa.eu/eli/reg/2026/2870/oj', noticeElis)).toBe(false);
    expect(
      eliMatchesNotice('http://data.europa.eu/eli/reg_impl/2026/2870/2026-12-27', noticeElis),
    ).toBe(false);
  });

  it.each([
    ['LF long tail', (n: number) => `http://data.europa.eu/eli/reg/2026/1/${'a\n'.repeat(n / 2)}`],
    [
      'CRLF long tail',
      (n: number) => `http://data.europa.eu/eli/reg/2026/1/${'a\r\n'.repeat(n / 3)}`,
    ],
  ])(
    'deriveCelexFromEli runs in linear time (%s)',
    (_label, build) =>
      expectLinearGrowth((n) => {
        const value = build(n);
        return () => deriveCelexFromEli(value);
      }, 50),
    0,
  );
});
