/**
 * @fileoverview Tests for the keyword graph pattern's partial-CELEX arm: the route a
 * fragment takes (full-text prefix terms, substring scan, or titles only), parity of
 * the index route with the substring scan over live CELEX values, and the guarantee
 * that nothing a caller types reaches the `bif:contains` expression outside a
 * `[0-9A-Z]` run. Also the caller-text readings the searches share (#240): NFC, the
 * title arm's unaccented spellings, the empty-page accent test, and the dash fold.
 * @module tests/services/keyword-match.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerConfig } from '@/config/server-config.js';
import { CellarSparqlService } from '@/services/cellar-sparql/cellar-sparql-service.js';
import {
  CELEX_TYPE_CODES,
  type CelexFragmentRoute,
  celexFragmentRoute,
  dashFolded,
  isUnaccentedText,
  keywordMatchPattern,
  keywordTitleExpression,
  keywordTitlePhrase,
  labelText,
  readNfc,
} from '@/services/cellar-sparql/keyword-match.js';
import { bestCpuMs } from '../helpers/cpu-time.js';

type Sector = keyof typeof CELEX_TYPE_CODES;
const SECTORS: Sector[] = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', 'E'];

/** Years 1951 through 2027, next year under the fixed clock. */
const YEARS = 2027 - 1951 + 1;

/** Every `?kwCelex bif:contains "…"` expression in a pattern. */
function celexFullTextExpressions(pattern: string): string[] {
  return [...pattern.matchAll(/\?kwCelex bif:contains "([^"]*)"/g)].map((m) => m[1] ?? '');
}

/** Every confirming or scanning substring literal of the partial arm. */
function confirmingLiterals(pattern: string): string[] {
  return [...pattern.matchAll(/FILTER\(CONTAINS\(STR\(\?kwCelex\), "((?:[^"\\]|\\.)*)"\)\)/g)].map(
    (m) => m[1] ?? '',
  );
}

/** A full-text expression made only of quoted `[0-9A-Z]` prefix terms joined by OR. */
const SAFE_EXPRESSION = /^'[0-9A-Z]+\*'(?: OR '[0-9A-Z]+\*')*$/;

/** The index route's terms, failing the test on any other route. */
function indexTerms(keyword: string): string[] {
  const route = celexFragmentRoute(keyword);
  if (route.kind !== 'index') throw new Error(`${keyword} took the ${route.kind} route`);
  return route.terms;
}

/** Type codes of `sector` ending in `letters`. */
function codesEndingIn(sector: Sector, letters: string): string[] {
  return CELEX_TYPE_CODES[sector].filter((code) => code.endsWith(letters));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-25T12:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
});

describe('CELEX_TYPE_CODES', () => {
  it('pins every sector type code CELLAR held on 2026-09-25', () => {
    const split = (codes: string) => codes.split(' ');
    expect(CELEX_TYPE_CODES).toEqual({
      '0': split('A B C D E F G H J L M ME N O P Q R S T W X XC XG Y'),
      '1': split(
        'A AN AR B BN C D DNA DNB E EN F G H HN I IN J JN K KN L LN LR M MA MB MC MD ME MF MG MH MI MJ MK ML MM MN MO MP MQ MR MS N NN P R S SA SAFI SAN SP SPN SPR T TN TR U V VN W X XA XB XC',
      ),
      '2': split('A D P X XC'),
      '3': split('A B C D E F G H J K L M O Q R S X Y'),
      '4': split('A D X Y Z'),
      '5': split(
        'AA AB AC AE AG AK AP AR AS AT BC BP DC DMA DP DSA EC FC GC HB IE IG IP IR JC KG M PC SA SC TA XA XB XC XE XG XK XP XR XX',
      ),
      '6': split('CA CB CC CD CG CJ CN CO CP CS CT CU CV CX FA FB FJ FN FO TA TB TC TJ TN TO TT'),
      '7': split('D F L R'),
      '8': split(
        'AT BE BG CH CY CZ DE DK EE EL ES ET FI FR HR HU IE IS IT LT LU LV MT NL NO PL PT RO SE SI SK SL UK XI XX',
      ),
      '9': split('E H O'),
      C: [],
      E: split('A C G J P X'),
    });
    expect(Object.keys(CELEX_TYPE_CODES)).toEqual(SECTORS);
    expect(Object.values(CELEX_TYPE_CODES).flat()).toHaveLength(232);
  });
});

describe('celexFragmentRoute (#123)', () => {
  it.each([
    ['02016R0679', '02016R0679'],
    ['32016R9999', '32016R9999'],
    ['20160504', '20160504'],
    ['02016R0679-20160504', '02016R0679'],
  ])('uses the run itself for %s, which opens with five digits', (keyword, run) => {
    expect(celexFragmentRoute(keyword)).toEqual({ kind: 'index', terms: [run] });
  });

  it('reads C or E and a year both as a sector and year and as type letters and a number', () => {
    const terms = indexTerms('C2017');
    expect(terms[0]).toBe('C2017');
    // 51973PC2017 holds C2017 as type letters and number.
    expect(terms).toContain('51973PC2017');
    const codesEndingInC = SECTORS.flatMap((s) => codesEndingIn(s, 'C'));
    expect(terms).toHaveLength(1 + codesEndingInC.length * YEARS);

    expect(indexTerms('E1952')).toContain('52009AE1952');
    expect(indexTerms('E2003C0097')[0]).toBe('E2003C0097');
  });

  it.each([
    ['C0097', '51975AC0097'],
    ['C0123', '61977CC0123'],
    ['E0124', '92011E0124'],
    ['E0124', '81991DE0124'],
  ])('reads %s, whose digits are no year, as type letters and a number', (keyword, term) => {
    const terms = indexTerms(keyword);
    expect(terms).toContain(term);
    expect(terms).not.toContain(keyword);
  });

  it.each(['2016R0679', '2014CJ0362', '2026R19', '2027R0001', '1951R0001'])(
    'puts each of the 12 sectors before %s, which opens with a year and a letter',
    (keyword) => {
      expect(celexFragmentRoute(keyword)).toEqual({
        kind: 'index',
        terms: SECTORS.map((s) => `${s}${keyword}`),
      });
    },
  );

  it.each(['0679R', '0680DEU', '9999R0679', '2028R0001', '1950R0001'])(
    'matches titles only for %s, whose four digits before a letter are no year',
    (keyword) => {
      expect(celexFragmentRoute(keyword)).toEqual({ kind: 'titles' });
    },
  );

  it.each([
    ['R0679', 'R'],
    ['CJ0362', 'CJ'],
    ['J0131', 'J'],
    ['N0123', 'N'],
    ['R0065', 'R'],
    ['PC0123', 'PC'],
  ])(
    'completes %s with every sector, year, and type code ending in its letters',
    (keyword, letters) => {
      const tail = keyword.slice(letters.length);
      const expected = SECTORS.flatMap((sector) =>
        codesEndingIn(sector, letters).flatMap((code) =>
          Array.from({ length: YEARS }, (_, i) => `${sector}${1951 + i}${code}${tail}`),
        ),
      );
      expect(expected.length).toBeGreaterThan(0);
      expect(celexFragmentRoute(keyword)).toEqual({ kind: 'index', terms: expected });
    },
  );

  it('reaches the type code whose tail the letters are', () => {
    expect(indexTerms('J0131')).toContain('62013CJ0131');
    expect(indexTerms('J0131')).toContain('61951TJ0131');
    expect(indexTerms('R0065')).toContain('52001AR0065');
    expect(indexTerms('N0123')).toContain('62014CN0123');
    // Sector 6 alone has a type code ending in CJ.
    expect(indexTerms('CJ0362').every((term) => /^6\d{4}CJ0362$/.test(term))).toBe(true);
  });

  it.each(['QQ0131', 'ZZ1', 'XCJ0362'])(
    'scans for %s, whose letters no type code ends in',
    (keyword) => {
      expect(celexFragmentRoute(keyword)).toEqual({ kind: 'scan' });
    },
  );

  it.each(['R(01)', 'ROU_202405', 'C/24', 'C/202', 'R_1'])(
    'scans for %s, whose letters no digit follows',
    (keyword) => {
      expect(celexFragmentRoute(keyword)).toEqual({ kind: 'scan' });
    },
  );

  it.each([
    ['2024/01469', '01469'],
    ['C/2024/01469', '01469'],
    ['C/2024/0146', '0146'],
    ['2024/0146', '0146'],
    ['2024/01469(01)', '01469'],
    ['2024/01469/X', '01469'],
    ['2024/0146A', '0146A'],
    ['C/9999/01469', '01469'],
  ])(
    'uses the number word of the C-sector fragment %s, a word of its own on the index (#137)',
    (keyword, numberWord) => {
      expect(celexFragmentRoute(keyword)).toEqual({ kind: 'index', terms: [numberWord] });
    },
  );

  it.each(['2017/111', '2024/014', 'C/2024/014', '2024/1', '2024/', 'C/2024/', '2024/(01)'])(
    'scans for %s, whose number word is too short for a prefix term (#137)',
    (keyword) => {
      expect(celexFragmentRoute(keyword)).toEqual({ kind: 'scan' });
    },
  );

  it.each(['9999/01469', '1950/111'])(
    'matches titles only for %s, whose four digits before a / are no year',
    (keyword) => {
      expect(celexFragmentRoute(keyword)).toEqual({ kind: 'titles' });
    },
  );

  it.each(['016R0679', '0679', '2016', '20R0679', '(01)', '-20160504', ''])(
    'matches titles only for %j, which opens mid-year or mid-number',
    (keyword) => {
      expect(celexFragmentRoute(keyword)).toEqual({ kind: 'titles' });
    },
  );

  it('follows the clock for the last year', () => {
    vi.setSystemTime(new Date('2031-01-01T00:00:00Z'));
    const terms = indexTerms('R0679');
    expect(terms).toContain('32032R0679');
    expect(terms).not.toContain('32033R0679');
    expect(celexFragmentRoute('2032R0001').kind).toBe('index');
    expect(celexFragmentRoute('2033R0001').kind).toBe('titles');
    expect(indexTerms('C2032')[0]).toBe('C2032');
  });

  it('takes the leading run only, stopping at the first character outside [0-9A-Z]', () => {
    expect(indexTerms('2016R0679(01)')).toEqual(SECTORS.map((s) => `${s}2016R0679`));
    expect(indexTerms('2016R0679_INF')).toEqual(SECTORS.map((s) => `${s}2016R0679`));
    expect(indexTerms('R0679R(01)')).toContain('31979R0679R');
  });
});

/**
 * Parity of each route with the substring scan it replaces, over CELEX values from
 * live CELLAR (2026-09-25): for each fragment below, one CELEX per sector and
 * type-code shape the scan reached. The index is modelled as CELLAR's: a term `'X*'`
 * hits a literal when a word of it starts with X, words split at every character
 * outside `[0-9A-Z]`; a hit then needs the confirming substring test.
 */
describe('partial-CELEX parity with the substring scan (#123)', () => {
  const LIVE_CELEX = [
    '01982R0065-19840623',
    '02002R0679-20020423',
    '02007R0329-20160504',
    '02008E0124-20170608',
    '02016D0687-20160504',
    '02016L0681-20160504',
    '02016R0679-20160504',
    '31972R0679',
    '31979R0679R(01)',
    '31990L0679R(01)',
    '32007R0065',
    '32008E0124',
    '32008E0124R(01)',
    '32011R0065R(01)',
    '32016R0679',
    '32016R0679R(01)',
    '32023C0123(01)',
    '32025D1904R(01)',
    '51973PC2017',
    '51975AC0097',
    '51990PC0679R(01)',
    '51996IR0065',
    '51996PC0097',
    '52001AR0065',
    '52001DC0123',
    '52005AE0124',
    '52005DC0097',
    '52005DC0123R(01)',
    '52005PC0123(04)',
    '52009AE1952',
    '52010PC0123',
    '52010XC0123(07)',
    '52013SC0123',
    '52013SC0123R(01)',
    '52015PC0097R(01)',
    '52018DC0097R(01)',
    '52023DC0679R(01)',
    '52023XC01237',
    '52025SC0097R(01)',
    '52025XC00970',
    '52026SC0097',
    '61977CC0123',
    '61981CJ0131(01)',
    '61983CC0097',
    '61995CJ0131',
    '61998CJ0362',
    '62007FJ0131',
    '62010TJ0131',
    '62014CN0123',
    '62014FN0123',
    '62016TJ0131_RES',
    '62016TN0123',
    '62020CJ0362_SUM',
    '71989L0679ROU_136609',
    '71991L0680DEU_87808',
    '72022L2464ROU_202405372',
    '81991DE0124(01)',
    '82002IE0124(01)',
    '82013BE0124(02)',
    '92011E012400',
    'C/2024/01461',
    'C/2024/01462',
    'C/2024/01467',
    'C/2024/01468',
    'C/2024/01469',
    'C2017/111/07',
    'E1994C0123',
    'E2003C0097',
    'E2020C0123(01)',
  ];

  function reaches(route: CelexFragmentRoute, upper: string, celex: string): boolean {
    if (route.kind === 'titles' || !celex.includes(upper)) return false;
    if (route.kind === 'scan') return true;
    const words = celex.split(/[^0-9A-Z]+/);
    return route.terms.some((term) => words.some((word) => word.startsWith(term)));
  }

  it.each([
    ['C0097', 'index'],
    ['C0123', 'index'],
    ['E0124', 'index'],
    ['J0131', 'index'],
    ['N0123', 'index'],
    ['R0065', 'index'],
    ['R0679', 'index'],
    ['CJ0362', 'index'],
    ['PC0123', 'index'],
    ['2016R0679', 'index'],
    ['02016R0679', 'index'],
    ['20160504', 'index'],
    ['C2017', 'index'],
    ['E1952', 'index'],
    ['C/2024/0146', 'index'],
    ['C/2024/01469', 'index'],
    ['2024/0146', 'index'],
    ['2024/01469', 'index'],
    ['ROU_202405', 'scan'],
    ['R(01)', 'scan'],
    ['2017/111', 'scan'],
    ['2024/014', 'scan'],
  ])('reaches every CELEX the scan reached for %s, by the %s route', (keyword, kind) => {
    const route = celexFragmentRoute(keyword);
    expect(route.kind).toBe(kind);
    const scanned = LIVE_CELEX.filter((celex) => celex.includes(keyword));
    expect(scanned.length, keyword).toBeGreaterThan(0);
    expect(LIVE_CELEX.filter((celex) => reaches(route, keyword, celex))).toEqual(scanned);
  });

  it.each(['0679R', '0680DEU', '016R0679'])(
    'matches titles only for %s, which opens mid-year or mid-number',
    (keyword) => {
      expect(celexFragmentRoute(keyword)).toEqual({ kind: 'titles' });
      expect(LIVE_CELEX.some((celex) => celex.includes(keyword))).toBe(true);
    },
  );
});

describe('keywordMatchPattern partial-CELEX arm (#123)', () => {
  const svc = { query: vi.fn(async () => []) };

  beforeEach(() => {
    svc.query.mockClear();
  });

  it('narrows through the CELEX full-text index, then confirms the substring', async () => {
    const pattern = await keywordMatchPattern(svc, '2016R0679', createMockContext());

    expect(pattern).toContain('?work cdm:resource_legal_id_celex ?kwCelex .');
    expect(celexFullTextExpressions(pattern)).toEqual([
      SECTORS.map((s) => `'${s}2016R0679*'`).join(' OR '),
    ]);
    expect(confirmingLiterals(pattern)).toEqual(['2016R0679']);
    expect(pattern).not.toContain('LCASE');
  });

  it('confirms the whole uppercased keyword, suffix included, while the terms stop at the run', async () => {
    const pattern = await keywordMatchPattern(svc, '2016r0679-2016', createMockContext());

    expect(celexFullTextExpressions(pattern)[0]).toContain(`'32016R0679*'`);
    expect(confirmingLiterals(pattern)).toEqual(['2016R0679-2016']);
  });

  it('completes a type-letter fragment through the type codes', async () => {
    // The lookups resolving the completions find the case CELLAR holds the fragment in,
    // 62013CJ0131, by the text before the fragment in it (#208).
    const holding = {
      query: vi.fn(async () => [{ kwHead: { type: 'literal', value: '62013C' } }]),
    };
    const pattern = await keywordMatchPattern(holding, 'j0131', createMockContext());

    const [expression] = celexFullTextExpressions(pattern);
    expect(expression).toContain(`'62013CJ0131*'`);
    expect(expression).not.toContain(`'62013J0131*'`);
    expect(confirmingLiterals(pattern)).toEqual(['J0131']);
  });

  it.each([
    ['2024/01469', `'01469*'`, '2024/01469'],
    ['c/2024/0146', `'0146*'`, 'C/2024/0146'],
    ['2024/01469-x', `'01469*'`, '2024/01469-X'],
  ])(
    'narrows the C-sector fragment %s on its number word, then confirms the whole fragment (#137)',
    async (keyword, expression, confirmed) => {
      const pattern = await keywordMatchPattern(svc, keyword, createMockContext());

      expect(pattern).toContain('?work cdm:resource_legal_id_celex ?kwCelex .');
      expect(celexFullTextExpressions(pattern)).toEqual([expression]);
      expect(confirmingLiterals(pattern)).toEqual([confirmed]);
    },
  );

  it.each(['R(01)', 'rou_202405', '2024/014', 'c/2024/'])(
    'scans every CELEX literal for %s, with no full-text expression',
    async (keyword) => {
      const pattern = await keywordMatchPattern(svc, keyword, createMockContext());

      expect(pattern).toContain('?work cdm:resource_legal_id_celex ?kwCelex .');
      expect(celexFullTextExpressions(pattern)).toEqual([]);
      expect(confirmingLiterals(pattern)).toEqual([keyword.toUpperCase()]);
      expect(pattern).not.toContain('LCASE');
    },
  );

  it('builds no CELEX arm for a keyword that opens mid-year or mid-number', async () => {
    for (const keyword of ['0679', '016R0679', '2016', '0679R', '0680DEU']) {
      const pattern = await keywordMatchPattern(svc, keyword, createMockContext());
      expect(pattern).not.toContain('?kwCelex');
      expect(pattern).not.toContain('UNION');
      expect(pattern).toContain(`?kwTitle bif:contains "'${keyword}'"`);
    }
  });

  /**
   * The guarantee the arm rests on: whatever the keyword, every CELEX full-text
   * expression is a list of quoted `[0-9A-Z]` prefix terms, and every confirming or
   * scanning literal holds only CELEX characters. A payload that closes a quote, adds
   * a full-text operator, or ends in a backslash either builds no CELEX arm or leaves
   * its payload out of the expression.
   */
  it.each([
    "2016R0679' OR 'x",
    '2016R0679"',
    "R0679*' AND 'Z",
    'R0679*',
    '2016R0679 AND 1',
    '2016R0679\\',
    'R0679) } ; DROP',
    '2016R0679(01)',
    '2016R0679\n}',
    'r0679_x',
    'R(01)',
    'Ｒ0679',
    '2016ℝ0679',
    "2024/01469' OR 'x",
    "C/2024/0146*' AND 'Z",
    '2024/0146"',
    '2024/0146\\',
    'C/2024/01469 AND 1',
  ])('keeps %j from breaking out of the CELEX full-text expression', async (keyword) => {
    const pattern = await keywordMatchPattern(svc, keyword, createMockContext());

    for (const expression of celexFullTextExpressions(pattern)) {
      expect(expression).toMatch(SAFE_EXPRESSION);
    }
    for (const literal of confirmingLiterals(pattern)) {
      expect(literal).toMatch(/^[0-9A-Z()/_-]+$/);
    }
  });

  it('holds the guarantee over randomized keywords', async () => {
    const alphabet = `0123456789ABCRcjr()/_-'"*\\ {}.;\n\tORAND`;
    let seed = 123;
    const next = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return seed;
    };
    for (let i = 0; i < 400; i++) {
      const length = 1 + (next() % 16);
      const keyword = Array.from({ length }, () => alphabet[next() % alphabet.length]).join('');
      if (!/[\p{L}\p{N}]/u.test(keyword)) continue;
      const pattern = await keywordMatchPattern(svc, keyword, createMockContext());
      for (const expression of celexFullTextExpressions(pattern)) {
        expect(expression, keyword).toMatch(SAFE_EXPRESSION);
        // CELLAR rejects a prefix term with fewer than four leading characters (FT370).
        for (const [, term] of expression.matchAll(/'([0-9A-Z]+)\*'/g)) {
          expect(term?.length, keyword).toBeGreaterThanOrEqual(4);
        }
      }
      for (const literal of confirmingLiterals(pattern)) {
        expect(literal, keyword).toMatch(/^[0-9A-Z()/_-]+$/);
      }
      // Every `bif:contains` in the pattern is either the title phrase or a CELEX
      // expression, so no quote a caller typed opens another one.
      expect(pattern.match(/bif:contains/g)?.length ?? 0).toBe(
        1 + celexFullTextExpressions(pattern).length,
      );
    }
  });
});

/** CELLAR's limit on a SPARQL request body, in raw UTF-8 bytes (HTTP 403 past it). */
const REQUEST_LIMIT_BYTES = 8192;

const utf8Bytes = (text: string) => Buffer.byteLength(text, 'utf8');

/** The actual service, posting to a stubbed CELLAR endpoint. */
function cellarService(timeoutMs = 5000): CellarSparqlService {
  return new CellarSparqlService(
    {} as AppConfig,
    {} as StorageService,
    {
      cellarSparqlEndpoint: 'http://cellar.test/sparql',
      sparqlQueryTimeoutMs: timeoutMs,
      maxSparqlResults: 100,
    } as ServerConfig,
  );
}

/** A result row: each variable it binds and that variable's literal value. */
type CellarRow = Readonly<Record<string, string>>;

/** A query's rows, a bare string binding `?kwCelex`, or the response that fails it. */
type CellarAnswer = readonly (string | CellarRow)[] | Response;

/**
 * Stubs CELLAR's endpoint, recording each request body and the rows each query was
 * answered with; `answer` gives a query's rows, or the response that fails it.
 */
function stubCellar(answer: (query: string) => CellarAnswer | Promise<CellarAnswer>) {
  const bodies: string[] = [];
  const answered: CellarRow[][] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      const body = String(init.body);
      bodies.push(body);
      const values = await answer(body);
      if (values instanceof Response) return values;
      const rows = values.map((value) => (typeof value === 'string' ? { kwCelex: value } : value));
      answered.push(rows);
      const bindings = rows.map((row) =>
        Object.fromEntries(
          Object.entries(row).map(([name, value]) => [name, { type: 'literal', value }]),
        ),
      );
      return new Response(JSON.stringify({ head: { vars: [] }, results: { bindings } }));
    }),
  );
  return {
    bodies,
    answered,
    queries: () => [...bodies],
  };
}

/** The 125 forms of a whole CELEX the family lookup asks CELLAR about, in order. */
function familyOf(celex: string): string[] {
  const ordinals = Array.from({ length: 20 }, (_, i) => `(${String(i + 1).padStart(2, '0')})`);
  return [
    celex,
    ...ordinals.map((ordinal) => `${celex}${ordinal}`),
    ...ordinals.map((ordinal) => `${celex}R${ordinal}`),
    ...['', ...ordinals].flatMap((ordinal) =>
      ['_INF', '_RES', '_SUM', '_EXT'].map((suffix) => `${celex}${ordinal}${suffix}`),
    ),
  ];
}

/** The family lookup query for `members`, as the service receives it after its PREFIX block. */
function familyLookup(members: readonly string[]): string {
  return `SELECT DISTINCT ?kwCelex WHERE {
  VALUES ?kwCelex { ${members.map((m) => `"${m}"^^xsd:string`).join(' ')} }
  ?kwWork cdm:resource_legal_id_celex ?kwCelex .
}`;
}

/** The typed literals of every `VALUES ?kwCelex { … }` list in a query. */
function valuesLiterals(query: string): string[] {
  return [...query.matchAll(/VALUES \?kwCelex \{ ([^}]*) \}/g)].flatMap((m) =>
    [...(m[1] ?? '').matchAll(/"((?:[^"\\]|\\.)*)"\^\^xsd:string/g)].map((v) => v[1] ?? ''),
  );
}

/** `celex` padded with zeros to `length` characters, a CELEX-shaped value no work carries. */
const padded = (celex: string, length: number) => celex.padEnd(length, '0');

/**
 * The whole pattern of an uppercase partial keyword whose CELEX arm carries `terms`: the
 * English-title arm on `phrase`, then the prefix terms and the confirming substring test.
 */
function partialPattern(keyword: string, terms: readonly string[], phrase = keyword): string {
  return `{
    ?kwExpr cdm:expression_title ?kwTitle .
    ?kwTitle bif:contains "'${phrase}'" .
    ?kwExpr cdm:expression_uses_language <http://publications.europa.eu/resource/authority/language/ENG> .
    ?kwExpr cdm:expression_belongs_to_work ?work .
  } UNION {
    ?work cdm:resource_legal_id_celex ?kwCelex .
    ?kwCelex bif:contains "${terms.map((term) => `'${term}*'`).join(' OR ')}" .
    FILTER(CONTAINS(STR(?kwCelex), "${keyword}"))
  }`;
}

/**
 * A fragment lookup from its `SELECT` on: the distinct text before `run` in each CELEX
 * holding `keyword` that one of `terms` starts.
 */
function headLookup(run: string, keyword: string, terms: readonly string[]): string {
  return `SELECT DISTINCT (STRBEFORE(STR(?kwCelex), "${run}") AS ?kwHead) WHERE {
  ?kwWork cdm:resource_legal_id_celex ?kwCelex .
  ?kwCelex bif:contains "${terms.map((term) => `'${term}*'`).join(' OR ')}" .
    FILTER(CONTAINS(STR(?kwCelex), "${keyword}"))
}`;
}

/** The prefix terms a query's CELEX full-text expressions ask about, in order. */
function askedTerms(query: string): string[] {
  return celexFullTextExpressions(query).flatMap((expression) =>
    [...expression.matchAll(/'([0-9A-Z]+)\*'/g)].map((m) => m[1] ?? ''),
  );
}

describe('keyword lookups on the wire, through the actual service (#208)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /**
   * Whole-CELEX family lookups fitting in one raw UTF-8 `application/sparql-query`
   * request (#214), up to 41 ASCII characters (including the heaviest real CELLAR
   * CELEX `52016TA1013(01)R(02)R(01)` at 6,099 bytes).
   */
  it.each([
    ['32016R0679', 4224],
    ['62023CO0097R(01)', 4974],
    ['52016TA1013(01)R(02)R(01)', 6099],
    [padded('32016R0679', 41), 8099],
  ])('sends the whole-CELEX keyword %s one family lookup of %i bytes', async (keyword, bytes) => {
    const cellar = stubCellar(() => []);
    await keywordMatchPattern(cellarService(), keyword, createMockContext());

    expect(cellar.bodies.map(utf8Bytes)).toEqual([bytes]);
    expect(cellar.queries()).toEqual([expect.stringContaining(familyLookup(familyOf(keyword)))]);
  });

  it('matches a carried whole CELEX on the exact literals CELLAR returned, plus its corrigenda', async () => {
    stubCellar(() => ['32016R0679', '32016R0679R(01)']);
    const pattern = await keywordMatchPattern(cellarService(), '32016R0679', createMockContext());

    expect(
      pattern,
    ).toContain(`{ VALUES ?kwCelex { "32016R0679"^^xsd:string "32016R0679R(01)"^^xsd:string }
      ?work cdm:resource_legal_id_celex ?kwCelex . }
    UNION
    { ?kwBase cdm:resource_legal_id_celex "32016R0679"^^xsd:string .
      ?work cdm:resource_legal_corrects_resource_legal ?kwBase . }`);
  });

  it.each([
    ['CJ0362', 3724, Array.from({ length: YEARS }, (_, i) => `6${1951 + i}CJ0362`)],
    ['2016R0679', 4099, SECTORS.map((s) => `${s}2016R0679`)],
    [padded('32016R0679', 41), 8099, [padded('32016R0679', 41)]],
  ])(
    'puts the full term list of %s, which no work carries whole, in the arm after its one family lookup',
    async (keyword, bytes, terms) => {
      const cellar = stubCellar(() => []);
      const pattern = await keywordMatchPattern(cellarService(), keyword, createMockContext());

      expect(cellar.bodies.map(utf8Bytes)).toEqual([bytes]);
      expect(celexFullTextExpressions(pattern)).toEqual([
        terms.map((term) => `'${term}*'`).join(' OR '),
      ]);
      expect(confirmingLiterals(pattern)).toEqual([keyword]);
    },
  );

  it.each([
    // 42 ASCII characters: 8,224 raw UTF-8 bytes unsplit → splits cleanly into 2 requests.
    [padded('32016R0679', 42), 2],
    [padded('32016R0679', 100), 2],
    // 94 parentheses, each 1 UTF-8 byte raw: 15,474 bytes unsplit → 2 requests.
    [`32016${'()'.repeat(47)}R`, 2],
  ])(
    'splits the family lookup of %s across %i requests within the limit, each member asked once, in order',
    async (keyword, requests) => {
      const cellar = stubCellar(() => []);
      await keywordMatchPattern(cellarService(), keyword, createMockContext());

      expect(cellar.bodies).toHaveLength(requests);
      for (const body of cellar.bodies)
        expect(utf8Bytes(body)).toBeLessThanOrEqual(REQUEST_LIMIT_BYTES);
      expect(cellar.queries().flatMap(valuesLiterals)).toEqual(familyOf(keyword));
    },
  );

  it('merges the CELEX every family request carries into the arm, a sibling only the second request asked about included', async () => {
    const keyword = padded('32016R0679', 42);
    const lastSibling = `${keyword}(20)_EXT`;
    const cellar = stubCellar((query) =>
      [keyword, lastSibling].filter((celex) => valuesLiterals(query).includes(celex)),
    );
    const pattern = await keywordMatchPattern(cellarService(), keyword, createMockContext());

    const [first = '', second = ''] = cellar.queries();
    expect(valuesLiterals(first)).toContain(keyword);
    expect(valuesLiterals(second)).toContain(lastSibling);
    expect(valuesLiterals(pattern)).toEqual([keyword, lastSibling]);
    expect(pattern).toContain(`?kwBase cdm:resource_legal_id_celex "${keyword}"^^xsd:string .`);
  });

  it('fails the call with a failed family request once every request has settled', async () => {
    let answerFirst: (values: CellarAnswer) => void = () => {};
    const first = new Promise<CellarAnswer>((resolve) => {
      answerFirst = resolve;
    });
    let calls = 0;
    stubCellar(() => {
      calls += 1;
      if (calls === 1) return first;
      return new Response('Virtuoso 37000 Error SP030: SPARQL compiler, line 3: syntax error', {
        status: 400,
      });
    });
    let settled = false;
    const call = keywordMatchPattern(
      cellarService(),
      padded('32016R0679', 42),
      createMockContext(),
    );
    call.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.waitFor(() => expect(calls).toBe(2));
    await Promise.resolve();
    expect(settled).toBe(false);

    answerFirst([padded('32016R0679', 42)]);
    await expect(call).rejects.toMatchObject({ data: { reason: 'sparql_error' } });
  });

  it('fails the call with a failed head lookup, after sending every lookup of its round, rather than matching titles alone', async () => {
    const failure = 'Virtuoso 37000 Error SP030: SPARQL compiler, line 4: syntax error';
    let calls = 0;
    const cellar = stubCellar(() => {
      calls += 1;
      return calls === 2 ? new Response(failure, { status: 400 }) : [{ kwHead: '32016' }];
    });

    await expect(
      keywordMatchPattern(cellarService(), 'R0679', createMockContext()),
    ).rejects.toMatchObject({
      message: `CELLAR SPARQL error: ${failure}`,
      data: { reason: 'sparql_error', retryable: false },
    });
    // R0679 is no CELEX, so no family lookup: its three head lookups, all in one round.
    expect(cellar.bodies).toHaveLength(3);
    for (const query of cellar.queries()) {
      expect(query).toContain('SELECT DISTINCT (STRBEFORE(STR(?kwCelex), "R0679") AS ?kwHead)');
    }
    expect(cellar.queries().flatMap(askedTerms)).toEqual(indexTerms('R0679'));
  });

  it('ends the call on cancellation instead of building the arm without the lookup', async () => {
    const controller = new AbortController();
    const bodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            bodies.push(String(init.body));
            init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
          }),
      ),
    );
    const call = keywordMatchPattern(
      cellarService(),
      padded('32016R0679', 42),
      createMockContext({ signal: controller.signal }),
    );
    await vi.waitFor(() => expect(bodies).toHaveLength(2));
    controller.abort();

    await expect(call).rejects.toMatchObject({ name: 'AbortError' });
    expect(bodies).toHaveLength(2);
  });

  it('looks up a CELEX-shaped keyword of 100 characters, and sends none for one of 101, which takes the partial arm', async () => {
    const cellar = stubCellar(() => []);
    await keywordMatchPattern(cellarService(), padded('32016R0679', 100), createMockContext());
    expect(cellar.bodies.length).toBeGreaterThan(0);

    const longer = padded('32016R0679', 101);
    const after = stubCellar(() => []);
    const pattern = await keywordMatchPattern(cellarService(), longer, createMockContext());

    expect(after.bodies).toEqual([]);
    expect(celexFullTextExpressions(pattern)).toEqual([`'${longer}*'`]);
    expect(confirmingLiterals(pattern)).toEqual([longer]);
  });

  it('sends a type-letter fragment of 100 characters its head lookups, and one of 101 none, which matches titles alone', async () => {
    /** The type codes ending in R, by sector in route order: 14 codes, each behind 77 years. */
    const codesEndingInR: [sector: string, codes: string[]][] = [
      ['0', ['R']],
      ['1', ['AR', 'LR', 'MR', 'R', 'SPR', 'TR']],
      ['3', ['R']],
      ['5', ['AR', 'IR', 'XR']],
      ['7', ['R']],
      ['8', ['FR', 'HR']],
    ];
    const termsOf = (keyword: string) =>
      codesEndingInR.flatMap(([sector, codes]) =>
        codes.flatMap((code) =>
          Array.from({ length: YEARS }, (_, i) => `${sector}${1951 + i}${code}${keyword.slice(1)}`),
        ),
      );
    // CELLAR answers every lookup with one head, so a lookup that is sent shapes the arm.
    const answer = () => [{ kwHead: '32016' }];

    const keyword = 'R0679'.padEnd(100, '0');
    const cellar = stubCellar(answer);
    const pattern = await keywordMatchPattern(cellarService(), keyword, createMockContext());

    for (const body of cellar.bodies)
      expect(utf8Bytes(body)).toBeLessThanOrEqual(REQUEST_LIMIT_BYTES);
    // CELEX-shaped, so its family is looked up first, in two requests, and carried by no work.
    const family = cellar.queries().filter((query) => query.includes('VALUES ?kwCelex'));
    expect(family.flatMap(valuesLiterals)).toEqual(familyOf(keyword));
    expect(family).toHaveLength(2);
    const lookups = cellar.queries().filter((query) => !query.includes('VALUES ?kwCelex'));
    expect(lookups).toHaveLength(17);
    expect(lookups.flatMap(askedTerms)).toEqual(termsOf(keyword));
    expect(termsOf(keyword)).toHaveLength(1078);
    for (const query of lookups) {
      expect(query.slice(query.indexOf('SELECT'))).toBe(
        headLookup(keyword, keyword, askedTerms(query)),
      );
    }
    expect(pattern).toBe(partialPattern(keyword, [`32016${keyword}`]));

    const longer = 'R0679'.padEnd(101, '0');
    const after = stubCellar(answer);
    const titlesOnly = await keywordMatchPattern(cellarService(), longer, createMockContext());

    expect(after.bodies).toEqual([]);
    expect(titlesOnly).not.toContain('?kwCelex');
    expect(titlesOnly).not.toContain('UNION');
    expect(titlesOnly).toContain(`?kwTitle bif:contains "'${longer}'"`);
  });

  /**
   * CELLAR's CELEX full-text index over `corpus`, as the page and the lookups query it:
   * a term `'X*'` hits a CELEX with a word starting with X, words split at every
   * character outside `[0-9A-Z]`, and a hit must hold the confirming literal. A query
   * projecting `(STRBEFORE(STR(?kwCelex), "R") AS ?kwHead)` under `SELECT DISTINCT` is
   * answered as SPARQL does: one row per distinct text before the first `R` in a hit.
   */
  function indexOver(corpus: readonly string[]) {
    return (query: string): CellarAnswer => {
      const [expression = ''] = celexFullTextExpressions(query);
      const terms = [...expression.matchAll(/'([0-9A-Z]+)\*'/g)].map((m) => m[1] ?? '');
      const [literal = ''] = confirmingLiterals(query);
      const hits = corpus.filter(
        (celex) =>
          celex.includes(literal) &&
          celex.split(/[^0-9A-Z]+/).some((word) => terms.some((term) => word.startsWith(term))),
      );
      const before =
        /^SELECT DISTINCT \(STRBEFORE\(STR\(\?kwCelex\), "([^"]*)"\) AS \?kwHead\)/m.exec(
          query,
        )?.[1];
      if (before === undefined) return hits;
      const heads = hits.map((celex) =>
        celex.includes(before) ? celex.slice(0, celex.indexOf(before)) : '',
      );
      return [...new Set(heads)].map((kwHead) => ({ kwHead }));
    };
  }

  it.each([
    [
      'R0679',
      ['02002R0679-20020423', '02016R0679-20160504', '31972R0679', '31979R0679R(01)', '32016R0679'],
      ['02002R0679', '02016R0679', '31972R0679', '31979R0679', '32016R0679'],
    ],
    [
      'J0131',
      ['61981CJ0131(01)', '61995CJ0131', '62013CJ0131', '62007FJ0131', '62016TJ0131_RES'],
      ['61981CJ0131', '61995CJ0131', '62013CJ0131', '62007FJ0131', '62016TJ0131'],
    ],
    [
      'C0001',
      ['32010C0001(02)', '52020PC0001', '61977CC0001', 'E2003C0001', '52020DC0001R(01)'],
      ['32010C0001', '52020DC0001', '52020PC0001', '61977CC0001', 'E2003C0001'],
    ],
    // A C-sector CELEX opens with the run itself, so its completion is the run.
    [
      'C2006',
      ['C2006/123/01', '52006PC2006', '62006CC2006'],
      ['C2006', '52006PC2006', '62006CC2006'],
    ],
  ])(
    'resolves the type-letter fragment %s in lookups within the limit, and keeps only the terms a CELEX holding it starts',
    async (keyword, corpus, live) => {
      const unrelated = ['32016R0680', '62013CJ0132', '52020PC0002'];
      const cellar = stubCellar(indexOver([...corpus, ...unrelated]));
      const pattern = await keywordMatchPattern(cellarService(), keyword, createMockContext());

      expect(cellar.bodies.length).toBeGreaterThan(1);
      for (const body of cellar.bodies)
        expect(utf8Bytes(body)).toBeLessThanOrEqual(REQUEST_LIMIT_BYTES);
      // Every term of the route is asked about once, in order, across the lookups.
      const asked = cellar
        .queries()
        .flatMap((q) => celexFullTextExpressions(q))
        .flatMap((e) => [...e.matchAll(/'([0-9A-Z]+)\*'/g)].map((m) => m[1] ?? ''));
      expect(asked).toEqual(indexTerms(keyword));
      for (const query of cellar.queries()) expect(confirmingLiterals(query)).toEqual([keyword]);

      expect(celexFullTextExpressions(pattern)).toEqual([live.map((t) => `'${t}*'`).join(' OR ')]);
      expect(confirmingLiterals(pattern)).toEqual([keyword]);
      // The arm reaches the CELEX the full term list reached.
      expect(indexOver([...corpus, ...unrelated])(pattern)).toEqual(corpus);
    },
  );

  it('matches titles only for a type-letter fragment no CELEX holds', async () => {
    const cellar = stubCellar(() => []);
    const pattern = await keywordMatchPattern(cellarService(), 'R0679', createMockContext());

    expect(cellar.bodies.length).toBeGreaterThan(1);
    expect(pattern).not.toContain('?kwCelex');
    expect(pattern).not.toContain('UNION');
    expect(pattern).toContain(`?kwTitle bif:contains "'R0679'"`);
  });

  it.each([
    [
      'R0679',
      ['02016R0679-20160504', '31972R0679', '32016R0679', '32016R0679R(01)'],
      ['02016R0679', '31972R0679', '32016R0679'],
    ],
    [
      'J0131',
      ['61981CJ0131(01)', '62013CJ0131', '62013CJ0131_SUM', '62010TJ0131'],
      ['61981CJ0131', '62013CJ0131', '62010TJ0131'],
    ],
    [
      'C0001',
      ['32010C0001(02)', '52020PC0001', '52020PC0001R(01)', 'E2003C0001'],
      ['32010C0001', '52020PC0001', 'E2003C0001'],
    ],
  ])(
    'builds the whole pattern of %s from the CELEX CELLAR holds it in',
    async (keyword, corpus, live) => {
      stubCellar(indexOver([...corpus, '32016R0680', '62013CJ0132', '52020PC0002']));
      const pattern = await keywordMatchPattern(cellarService(), keyword, createMockContext());

      expect(pattern).toBe(partialPattern(keyword, live));
    },
  );

  it.each([
    ['CJ0362', [] as string[]],
    ['2016R0679', [] as string[]],
    ['32016R0679', ['32016R0679', '32016R0679R(01)']],
  ])('sends %s its family lookup and no fragment lookup', async (keyword, carried) => {
    const cellar = stubCellar((query) =>
      carried.filter((celex) => valuesLiterals(query).includes(celex)),
    );
    await keywordMatchPattern(cellarService(), keyword, createMockContext());

    expect(cellar.queries()).toEqual([expect.stringContaining(familyLookup(familyOf(keyword)))]);
  });

  it.each([
    ['R0679', 'R0679'],
    // The confirming test holds the whole keyword; the head is read before its run.
    ['R0679-2016', 'R0679'],
    ['C2006', 'C2006'],
  ])(
    'asks each lookup of %s for the distinct text before %s in the CELEX it reaches, never for the CELEX',
    async (keyword, run) => {
      const cellar = stubCellar(() => []);
      await keywordMatchPattern(cellarService(), keyword, createMockContext());

      // A CELEX-shaped keyword (R0679-2016) is first looked up as a whole CELEX.
      const queries = cellar.queries().filter((query) => !query.includes('VALUES ?kwCelex'));
      expect(queries.length).toBeGreaterThan(1);
      expect(queries.flatMap(askedTerms)).toEqual(indexTerms(keyword));
      for (const query of queries) {
        expect(query.slice(query.indexOf('SELECT'))).toBe(
          headLookup(run, keyword, askedTerms(query)),
        );
      }
      for (const body of cellar.bodies)
        expect(utf8Bytes(body)).toBeLessThanOrEqual(REQUEST_LIMIT_BYTES);
    },
  );

  it('keeps exactly the terms the returned heads complete, in route order, and ignores a head completing none', async () => {
    // '' + R0679, 99999R0679, 62013CJR0679, and 32016R0679R0679 are no completion of R0679.
    const heads = ['32016', '99999', '02016', '', '62013CJ', '32016R0679', '31972'];
    stubCellar(() => heads.map((kwHead) => ({ kwHead })));
    const pattern = await keywordMatchPattern(cellarService(), 'R0679', createMockContext());

    expect(pattern).toBe(partialPattern('R0679', ['02016R0679', '31972R0679', '32016R0679']));
  });

  it('matches titles only when every returned head completes no term', async () => {
    stubCellar(() => [{ kwHead: '' }, { kwHead: '99999' }]);
    const pattern = await keywordMatchPattern(cellarService(), 'R0679', createMockContext());

    expect(pattern).not.toContain('?kwCelex');
    expect(pattern).toContain(`?kwTitle bif:contains "'R0679'"`);
  });

  it('maps an empty head, a C or E and year run opening the CELEX, to the run itself', async () => {
    stubCellar(() => [{ kwHead: '52006P' }, { kwHead: '' }]);
    const pattern = await keywordMatchPattern(cellarService(), 'C2006', createMockContext());

    expect(pattern).toBe(partialPattern('C2006', ['C2006', '52006PC2006']));
  });

  it('is answered with a row per head, not per CELEX, and keeps the terms those CELEX start', async () => {
    const holding = [
      '32016R0679',
      '32016R0679R(01)',
      '32016R0679R(02)',
      '02016R0679-20160504',
      '02016R0679-20180525',
    ];
    const cellar = stubCellar(indexOver([...holding, '32016R0680']));
    const pattern = await keywordMatchPattern(cellarService(), 'R0679', createMockContext());

    expect(cellar.answered.flat()).toHaveLength(2);
    expect(cellar.answered.flat().map((row) => row.kwHead)).toEqual(
      expect.arrayContaining(['02016', '32016']),
    );
    expect(pattern).toBe(partialPattern('R0679', ['02016R0679', '32016R0679']));
  });

  it('keeps the terms that start the CELEX holding a keyword that runs past its run', async () => {
    const holding = ['02002R0679-20160101', '02016R0679-20160504'];
    stubCellar(indexOver([...holding, '32016R0679', '02016R0679-20180525']));
    const pattern = await keywordMatchPattern(cellarService(), 'R0679-2016', createMockContext());

    expect(pattern).toBe(partialPattern('R0679-2016', ['02002R0679', '02016R0679'], 'R0679 2016'));
  });
});

describe('single-digit type-letter fragment head lookups skip the 20 s stall cut (#215)', () => {
  const START = new Date('2026-12-05T12:00:00Z').getTime();

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(START);
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(['R0', 'C0', 'J0', 'L0', 'R0-2016'])(
    'passes resendStalled: false on %s head lookups so a 30 s chunk resolves on one fetch',
    async (keyword) => {
      const requests: { query: string; signal: AbortSignal }[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init: RequestInit) => {
          const query = String(init.body);
          const signal = init.signal as AbortSignal;
          requests.push({ query, signal });
          // Family lookups (e.g. R0-2016 if matched) answer immediately; head lookups take 30 s.
          if (query.includes('VALUES ?kwCelex')) {
            return new Response(JSON.stringify({ head: { vars: [] }, results: { bindings: [] } }));
          }
          return new Promise<Response>((resolve, reject) => {
            if (signal.aborted) {
              reject(signal.reason);
              return;
            }
            const timer = setTimeout(
              () =>
                resolve(
                  new Response(
                    JSON.stringify({
                      head: { vars: ['kwHead'] },
                      results: { bindings: [{ kwHead: { type: 'literal', value: '32016' } }] },
                    }),
                  ),
                ),
              30_000,
            );
            signal.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                reject(signal.reason);
              },
              { once: true },
            );
          });
        }),
      );

      const ctx = createMockContext();
      const pending = keywordMatchPattern(cellarService(55_000), keyword, ctx);

      await vi.advanceTimersByTimeAsync(20_000);
      const headRequests = requests.filter((r) => r.query.includes('STRBEFORE'));
      expect(headRequests.length).toBeGreaterThan(0);
      // None of the head-lookup requests was aborted at 20 s.
      expect(headRequests.every((r) => !r.signal.aborted)).toBe(true);

      await vi.advanceTimersByTimeAsync(10_000);
      await pending;

      // Exact 1 fetch per chunk — no duplicate re-sends.
      const finalHeadRequests = requests.filter((r) => r.query.includes('STRBEFORE'));
      expect(finalHeadRequests.length).toBe(headRequests.length);
    },
  );

  it.each(['R01', 'L01', 'R0679', 'C0131', 'J0131', 'C2006'])(
    'keeps the 20 s stall re-send on 2+-digit fragment %s',
    async (keyword) => {
      const seenByQuery = new Map<string, number>();
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string, init: RequestInit) => {
          const query = String(init.body);
          const signal = init.signal as AbortSignal;
          const attempt = (seenByQuery.get(query) ?? 0) + 1;
          seenByQuery.set(query, attempt);
          if (attempt === 1 && query.includes('STRBEFORE')) {
            return new Promise<Response>((_resolve, reject) => {
              signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
          }
          return new Response(
            JSON.stringify({
              head: { vars: [] },
              results: { bindings: [] },
            }),
          );
        }),
      );

      const pending = keywordMatchPattern(cellarService(55_000), keyword, createMockContext());
      // First attempt stalls and is aborted at 20 s, then re-sent at 21.5 s and answers.
      await vi.advanceTimersByTimeAsync(21_500);
      await pending;

      const headAttempts = [...seenByQuery.entries()]
        .filter(([q]) => q.includes('STRBEFORE'))
        .map(([, count]) => count);
      expect(headAttempts.length).toBeGreaterThan(0);
      expect(headAttempts.every((count) => count === 2)).toBe(true);
    },
  );

  it('keeps the 20 s stall re-send on whole-CELEX family lookups', async () => {
    let attempts = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        attempts += 1;
        const signal = init.signal as AbortSignal;
        if (attempts === 1) {
          return new Promise<Response>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }
        return new Response(
          JSON.stringify({
            head: { vars: ['kwCelex'] },
            results: { bindings: [{ kwCelex: { type: 'literal', value: '32016R0679' } }] },
          }),
        );
      }),
    );

    const pending = keywordMatchPattern(cellarService(55_000), '32016R0679', createMockContext());
    await vi.advanceTimersByTimeAsync(21_500);
    const pattern = await pending;

    expect(attempts).toBe(2);
    expect(pattern).toContain('"32016R0679"^^xsd:string');
  });
});

/** The English-title arm of a keyword with no CELEX arm, on full-text expression `expression`. */
function titleArm(expression: string): string {
  return `{
    ?kwExpr cdm:expression_title ?kwTitle .
    ?kwTitle bif:contains "${expression}" .
    ?kwExpr cdm:expression_uses_language <http://publications.europa.eu/resource/authority/language/ENG> .
    ?kwExpr cdm:expression_belongs_to_work ?work .
  }`;
}

/** A service whose lookups no title-only keyword may reach. */
function noLookups() {
  return { query: vi.fn() };
}

describe('title keywords v0.21.2 matched, sent as they were (#240)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ['an ASCII phrase', 'data protection', "'data protection'"],
    ['an unaccented name', 'Osterreichische Post', "'Osterreichische Post'"],
    ['punctuation, read as word breaks', 'C-131/12 Google Spain', "'C 131 12 Google Spain'"],
    ['Greek, its tonos kept', 'προστασία δεδομένων', "'προστασία δεδομένων'"],
    ['Cyrillic, its breve kept', 'Европейски съюз й', "'Европейски съюз й'"],
    ['a Latin letter NFD keeps whole outside the fold', 'Yıldız', "'Yıldız'"],
  ])('keeps the one phrase of %s', async (_label, keyword, expression) => {
    const svc = noLookups();

    expect(await keywordMatchPattern(svc, keyword, createMockContext())).toBe(titleArm(expression));
    expect(svc.query).not.toHaveBeenCalled();
  });

  it('keeps the phrase and the exact CELEX arm of a whole CELEX', async () => {
    stubCellar(() => ['32016R0679']);

    const pattern = await keywordMatchPattern(cellarService(), '32016R0679', createMockContext());

    expect(pattern).toBe(`${titleArm("'32016R0679'")} UNION {
    { VALUES ?kwCelex { "32016R0679"^^xsd:string }
      ?work cdm:resource_legal_id_celex ?kwCelex . }
    UNION
    { ?kwBase cdm:resource_legal_id_celex "32016R0679"^^xsd:string .
      ?work cdm:resource_legal_corrects_resource_legal ?kwBase . }
  }`);
  });

  it('keeps the phrase and the prefix-term arm of a partial CELEX', async () => {
    stubCellar(() => []);

    const pattern = await keywordMatchPattern(cellarService(), '2016R0679', createMockContext());

    expect(pattern).toBe(
      partialPattern(
        '2016R0679',
        SECTORS.map((sector) => `${sector}2016R0679`),
      ),
    );
  });

  it.each([
    ['an accented name', 'Supremo Tribunal de Justiça', 'Supremo Tribunal de Justiça'],
    ['a case number', 'T-320/01', 'T 320 01'],
    ['an em dash', 'Bucharest — Ilfov', 'Bucharest Ilfov'],
    ['Greek between spaces', '  Ελλάδα  ', 'Ελλάδα'],
    [
      'a letter followed by forty marks no letter composes with',
      `x${'\u0301'.repeat(40)} y`,
      'x y',
    ],
  ])('reduces %s, already in NFC, to the phrase it always did', (_label, text, phrase) => {
    expect(keywordTitlePhrase(text)).toBe(phrase);
  });
});

/**
 * A `bif:contains` expression of quoted phrases of letters and digits in single-space
 * words, joined by OR: the phrase grammar the lexical-safety gate admits.
 */
const PHRASE_EXPRESSION =
  /^'[\p{L}\p{N}]+(?: [\p{L}\p{N}]+)*'(?: OR '[\p{L}\p{N}]+(?: [\p{L}\p{N}]+)*')*$/u;

describe('the unaccented spellings of an accented title keyword (#240)', () => {
  it('reads a decomposed keyword as the precomposed one', async () => {
    const decomposed = 'Socie\u0301te\u0301 Ge\u0301ne\u0301rale';

    expect(keywordTitlePhrase(decomposed)).toBe('Société Générale');
    expect(readNfc(decomposed)).toBe('Société Générale');
    expect(await keywordMatchPattern(noLookups(), decomposed, createMockContext())).toBe(
      await keywordMatchPattern(noLookups(), 'Société Générale', createMockContext()),
    );
  });

  /**
   * Letters NFC writes longer than typed: Devanagari qa and Bengali rra (a base and a
   * nukta), a Hebrew presentation form (yod with hiriq), and a CJK compatibility
   * ideograph whose unified form lies outside the Basic Multilingual Plane. v0.21.2
   * sent them as typed.
   */
  it.each([
    ['Devanagari qa', '\u0958', '\u0915\u093C'],
    ['Bengali rra', '\u09DC', '\u09A1\u09BC'],
    ['Hebrew yod with hiriq', '\uFB1D', '\u05D9\u05B4'],
    ['CJK compatibility ideograph FA6C', '\uFA6C', '\u{242EE}'],
  ])('keeps %s as typed, which NFC writes longer', (_label, letter, nfcForm) => {
    const bytes = (s: string) => new TextEncoder().encode(s).length;
    expect(letter.normalize('NFC')).toBe(nfcForm);
    expect(bytes(nfcForm)).toBeGreaterThan(bytes(letter));

    const keyword = letter.repeat(300);
    expect(readNfc(keyword)).toBe(keyword);
    expect(keywordTitlePhrase(keyword)).toBe(keyword);
  });

  it('matches Société Générale under its typed and unaccented spellings in one title arm', async () => {
    const svc = noLookups();

    expect(await keywordMatchPattern(svc, 'Société Générale', createMockContext())).toBe(
      titleArm("'Société Générale' OR 'Societe Generale'"),
    );
    expect(svc.query).not.toHaveBeenCalled();
  });

  /** Each letter NFD leaves whole, in a word, with that word written bare. */
  it.each([
    ['ß', 'Straße', 'Strasse'],
    ['ẞ', 'STRAẞE', 'STRASSE'],
    ['æ', 'Mærsk', 'Maersk'],
    ['Æ', 'Æble', 'Aeble'],
    ['œ', 'cœur', 'coeur'],
    ['Œ', 'Œuvre', 'Oeuvre'],
    ['ł', 'Białystok', 'Bialystok'],
    ['Ł', 'Łask', 'Lask'],
    ['đ', 'Međimurje', 'Medimurje'],
    ['Đ', 'Đakovo', 'Dakovo'],
    ['ħ', 'Xagħra', 'Xaghra'],
    ['Ħ', 'Ħamrun', 'Hamrun'],
  ])('writes %s bare: %s also matches %s', (_letter, word, bare) => {
    expect(keywordTitleExpression(word)).toBe(`'${word}' OR '${bare}'`);
  });

  /** Each letter with a transliteration, in a word, with that word stripped and transliterated. */
  it.each([
    ['ø', 'Møller', 'Moller', 'Moeller'],
    ['Ø', 'Ørsted', 'Orsted', 'Oersted'],
    ['ä', 'Gärtner', 'Gartner', 'Gaertner'],
    ['Ä', 'Ärzte', 'Arzte', 'Aerzte'],
    ['ö', 'Köln', 'Koln', 'Koeln'],
    ['Ö', 'Österreich', 'Osterreich', 'Oesterreich'],
    ['ü', 'Müller', 'Muller', 'Mueller'],
    ['Ü', 'Überseering', 'Uberseering', 'Ueberseering'],
    ['å', 'Skåne', 'Skane', 'Skaane'],
    ['Å', 'Århus', 'Arhus', 'Aarhus'],
  ])('writes %s two ways: %s also matches %s and %s', (_letter, word, bare, digraph) => {
    expect(keywordTitleExpression(word)).toBe(`'${word}' OR '${bare}' OR '${digraph}'`);
  });

  it.each([
    ['an acute', 'Générale', 'Generale'],
    ['a cedilla', 'Justiça', 'Justica'],
    ['a tilde', 'España', 'Espana'],
    ['an ogonek', 'Związek', 'Zwiazek'],
    ['a double acute', 'Győr', 'Gyor'],
    ['a comma below', 'București', 'Bucuresti'],
    ['a caron', 'Žilina', 'Zilina'],
    ['a dot above', 'İzmir', 'Izmir'],
    ['a macron over a letter NFD leaves whole', 'Hǣle', 'Haele'],
    ['a dotless i, kept as typed, beside a cedilla', 'Kıyıcı Şahin', 'Kıyıcı Sahin'],
  ])('drops %s: %s also matches %s', (_mark, word, bare) => {
    expect(keywordTitleExpression(word)).toBe(`'${word}' OR '${bare}'`);
  });

  it('drops an acute from a letter it then writes two ways', () => {
    expect(keywordTitleExpression('Sǿren')).toBe("'Sǿren' OR 'Soren' OR 'Soeren'");
  });

  it('folds the Latin words of a mixed-script phrase and keeps the others as typed', () => {
    expect(keywordTitleExpression('Ελλάδα Société')).toBe("'Ελλάδα Société' OR 'Ελλάδα Societe'");
    expect(keywordTitleExpression('Ελλάδα')).toBe("'Ελλάδα'");
    expect(keywordTitleExpression('Йорданов Müller')).toBe(
      "'Йорданов Müller' OR 'Йорданов Muller' OR 'Йорданов Mueller'",
    );
  });

  /**
   * A word of three letters or fewer folds into one of the commonest words of English
   * titles (`thé` → `the`, `før` → `for`, `ånd` → `and`, `dès` → `des`), whose page
   * query runs tens of seconds or past the time budget where the typed word took under one.
   */
  it.each([
    ['one letter', 'à', "'à'"],
    ['two letters', 'Øl', "'Øl'"],
    ['two letters around punctuation', '«Öl»', "'Öl'"],
    ['three letters', 'Öko', "'Öko'"],
    ['three letters folding into "the"', 'thé', "'thé'"],
    ['three letters folding into "for"', 'før', "'før'"],
    ['three letters around punctuation', '«dès»', "'dès'"],
  ])('sends one word of %s as typed', (_label, keyword, expression) => {
    expect(keywordTitleExpression(keyword)).toBe(expression);
  });

  it.each([
    ['one word of four letters', 'über', "'über' OR 'uber' OR 'ueber'"],
    ['one word of four letters folding into "over"', 'över', "'över' OR 'over' OR 'oever'"],
    ['a short word beside a longer one', 'thé vert', "'thé vert' OR 'the vert'"],
    ['short words', 'à la', "'à la' OR 'a la'"],
    ['two words of two letters', 'Øl Øl', "'Øl Øl' OR 'Ol Ol' OR 'Oel Oel'"],
    ['a short word inside a phrase', 'vis à vis', "'vis à vis' OR 'vis a vis'"],
  ])('folds %s', (_label, keyword, expression) => {
    expect(keywordTitleExpression(keyword)).toBe(expression);
  });

  it('folds an expression of 2,048 bytes and sends the phrase alone for one of 2,049', () => {
    const atLimit = `ß${'a'.repeat(1018)}`;
    const pastLimit = `é${'a'.repeat(1019)}`;
    const pastLimitFolded = `'${pastLimit}' OR 'e${'a'.repeat(1019)}'`;

    expect(utf8Bytes(keywordTitleExpression(atLimit))).toBe(2048);
    expect(keywordTitleExpression(atLimit)).toBe(`'${atLimit}' OR 'ss${'a'.repeat(1018)}'`);
    expect(utf8Bytes(pastLimitFolded)).toBe(2049);
    expect(keywordTitleExpression(pastLimit)).toBe(`'${pastLimit}'`);
  });

  /**
   * Accented letters beside every character that can end a literal or a phrase early,
   * or open a full-text operator, in seeded random mixtures: each expression stays
   * within the phrase grammar.
   */
  it('builds every expression from phrases of letters, digits, and spaces', () => {
    const pool = [
      ...'éøßŒăйάÅ',
      ...'Zq7 OR AND',
      '"',
      "'",
      '\\',
      ...'<>{}|^`*()-',
      '\n',
      '\r',
      '\t',
      '\x01',
      '\u0301',
      '\u0316',
      '\u2014',
    ];
    let seed = 240;
    const next = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed;
    };
    for (let sample = 0; sample < 500; sample++) {
      const length = 1 + (next() % 24);
      const keyword = Array.from({ length }, () => pool[next() % pool.length]).join('');
      if (!keywordTitlePhrase(keyword)) continue;

      expect(keywordTitleExpression(keyword), JSON.stringify(keyword)).toMatch(PHRASE_EXPRESSION);
    }
  });
});

describe('the folded title arm within CELLAR’s request limit (#240)', () => {
  const FOLDED = titleArm("'Société Générale' OR 'Societe Generale'");
  const TYPED = titleArm("'Société Générale'");
  /** The PREFIX block the service prepends to a query that declares no `cdm:` (158 bytes). */
  const PREFIX_BLOCK_BYTES = 158;

  /**
   * A builder of the query a pattern is sent in, padded so the query around the
   * folded Société Générale arm is `bytes` raw UTF-8 bytes as CELLAR receives it: with
   * its own `PREFIX cdm:` line when `declaresPrefixes`, else with the service's block.
   */
  function queryOf(bytes: number, declaresPrefixes: boolean): (pattern: string) => string {
    const around = (pattern: string) =>
      `${declaresPrefixes ? 'PREFIX cdm: <http://publications.europa.eu/ontology/cdm#>\n' : ''}SELECT ?work WHERE {\n  ${pattern}\n}`;
    const sent = utf8Bytes(around(FOLDED)) + (declaresPrefixes ? 0 : PREFIX_BLOCK_BYTES);
    return (pattern) => `${around(pattern)}${' '.repeat(bytes - sent)}`;
  }

  it.each([
    ['declaring its prefixes', true],
    ['taking the service’s prefix block', false],
  ])('folds when the request it goes into, %s, is 8,192 bytes', async (_label, declares) => {
    const queryFor = queryOf(8192, declares);

    const pattern = await keywordMatchPattern(
      noLookups(),
      'Société Générale',
      createMockContext(),
      queryFor,
    );

    expect(pattern).toBe(FOLDED);
    expect(utf8Bytes(queryFor(FOLDED)) + (declares ? 0 : PREFIX_BLOCK_BYTES)).toBe(8192);
  });

  it.each([
    ['declaring its prefixes', true],
    ['taking the service’s prefix block', false],
  ])(
    'sends the typed phrase alone, the pattern v0.21.2 sent, when the folded request, %s, is 8,193 bytes',
    async (_label, declares) => {
      const pattern = await keywordMatchPattern(
        noLookups(),
        'Société Générale',
        createMockContext(),
        queryOf(8193, declares),
      );

      expect(pattern).toBe(TYPED);
    },
  );

  it('sends the typed phrase alone when no request with the keyword fits, so the service refuses the one v0.21.2 sent', async () => {
    const pattern = await keywordMatchPattern(
      noLookups(),
      'Société Générale',
      createMockContext(),
      queryOf(9000, true),
    );

    expect(pattern).toBe(TYPED);
  });

  it('keeps the pattern of a keyword with nothing to fold, whatever the size of its request', async () => {
    const pattern = await keywordMatchPattern(
      noLookups(),
      'data protection',
      createMockContext(),
      queryOf(9000, true),
    );

    expect(pattern).toBe(titleArm("'data protection'"));
  });
});

describe('the empty-page accent test (#240)', () => {
  it.each([
    ['an unaccented name', 'Osterreichische Post', true],
    ['an English word', 'privacy', true],
    ['an unaccented court name', 'Supremo Tribunal de Justica', true],
    ['an accented name', 'Österreichische Post', false],
    ['a decomposed accent', 'Socie\u0301te\u0301', false],
    ['a whole CELEX', '32016R0679', false],
    ['a lower-case case number', 'c-131/12', false],
    ['a year', '2016', false],
    ['digits and a space', '1234 5678', false],
    ['nothing', '', false],
  ])('reads %s as %s', (_label, text, unaccented) => {
    expect(isUnaccentedText(text)).toBe(unaccented);
  });
});

describe('the dash fold of eurlex_browse_subjects (#240)', () => {
  it.each([
    ['hyphen-minus', '-'],
    ['hyphen U+2010', '\u2010'],
    ['non-breaking hyphen U+2011', '\u2011'],
    ['figure dash U+2012', '\u2012'],
    ['en dash U+2013', '\u2013'],
    ['em dash U+2014', '\u2014'],
    ['horizontal bar U+2015', '\u2015'],
    ['minus sign U+2212', '\u2212'],
  ])('writes a %s as -', (_label, dash) => {
    expect(dashFolded(`anti${dash}dumping`)).toBe('anti-dumping');
  });

  it.each([
    ['no dash', 'privacy'],
    ['a soft hyphen U+00AD', 'pri\u00advacy'],
    ['a small hyphen-minus U+FE63', 'anti\ufe63dumping'],
    ['a fullwidth hyphen-minus U+FF0D', 'anti\uff0ddumping'],
  ])('finds no dash in a keyword with %s', (_label, keyword) => {
    expect(dashFolded(keyword)).toBeUndefined();
  });

  it('reads a label with its dashes written - before lowercasing it, and plainly otherwise', () => {
    expect(labelText('?label', true)).toBe(
      'LCASE(REPLACE(STR(?label), "[\u2010-\u2015\u2212]", "-"))',
    );
    expect(labelText('?altValue', false)).toBe('LCASE(STR(?altValue))');
  });
});

/**
 * Every reading the free-text searches give caller text: the title phrase and its
 * spellings, NFC with lowercasing, the dash fold, and the empty-page accent test.
 */
function readCallerText(text: string): void {
  keywordTitleExpression(text);
  readNfc(text).toLowerCase();
  dashFolded(text);
  isUnaccentedText(text);
}

/**
 * Asserts `run` takes linear time over `shape`: thread CPU per call at every doubling
 * from 5k to 320k characters, and the least growth across baseline pairs at 320k held
 * under 256× over the 64× span. Each size is bounded on one call before it is timed
 * over a batch, so a regression fails at the first size it passes: `maxCpuMs` at
 * 320k, a share of it in proportion to size below that, and a sixteenth of it at
 * least. The 5k baseline is timed again beside each size, per call over a batch.
 */
async function expectLinearDoubling(
  shape: (n: number) => string,
  run: (text: string) => void,
  maxCpuMs: number,
): Promise<void> {
  const SIZES = [10_000, 20_000, 40_000, 80_000, 160_000, 320_000];
  const LARGEST = 320_000;
  const base = shape(5_000);
  const perCall = async (text: string, batch: number) =>
    (await bestCpuMs(() => {
      for (let i = 0; i < batch; i++) run(text);
    }, 3)) / batch;
  const growth: number[] = [];
  for (const size of SIZES) {
    const text = shape(size);
    const boundMs = maxCpuMs * Math.max(size / LARGEST, 1 / 16);
    const oneCallMs = await perCall(text, 1);
    expect(oneCallMs, `${size} characters: ${oneCallMs.toFixed(4)} ms CPU`).toBeLessThan(boundMs);
    let least = Number.POSITIVE_INFINITY;
    for (let pair = 0; pair < 3; pair++) {
      const baseMs = await perCall(base, 64);
      const sizeMs = await perCall(text, LARGEST / size);
      least = Math.min(least, sizeMs / Math.max(baseMs, 0.0005));
    }
    growth.push(least);
  }
  expect(growth.at(-1), JSON.stringify(growth)).toBeLessThan(256);
}

describe('caller text is read in linear time (#240)', () => {
  it.each<[string, (n: number) => string]>([
    ['one long line ending in a break', (n) => `${'§1 x'.repeat(n / 4)}\ny`],
    ['breaks throughout', (n) => '  \r\n'.repeat(n / 4)],
    ['a long digit run', (n) => '7'.repeat(n)],
    ['accented words', (n) => 'Møller Société Århus '.repeat(n / 21)],
    ['one accented word', (n) => 'ø'.repeat(n)],
    ['decomposed letters', (n) => 'e\u0301'.repeat(n / 2)],
    ['mark sequence 1', (n) => `a${'\u0301\u0316'.repeat(n / 2)}`],
    ['mark sequence 2', (n) => `a${'\u0301\u0316'.repeat(15)}\u0316`.repeat(n / 32)],
    ['dashes', (n) => '\u2014-'.repeat(n / 2)],
    ['Greek and Latin letters', (n) => 'ά é '.repeat(n / 4)],
  ])('%s', async (_label, shape) => expectLinearDoubling(shape, readCallerText, 500), 0);
});
