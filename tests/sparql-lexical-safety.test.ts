/**
 * @fileoverview Lexical-safety gate over every SPARQL query a tool or resource builds
 * from caller input. Each string input of every definition is sent hostile values;
 * every query the handler hands the CELLAR service is lexed, and a caller value must
 * land inside a well-formed short string literal, a well-formed IRI, or a
 * `bif:contains` expression of phrases and prefix terms. An input rejected before any
 * query is built passes, so constrained, derived, and constant interpolation sites
 * need no allowlist. Exempt are `eurlex_query_sparql.sparql_query`, which takes caller
 * SPARQL by design, and the `eurlex_get_document.select.*` strings, which never reach
 * a query. The same inputs are also sent whitespace-only values, which must send no
 * query beyond what omitting the input sends.
 * @module tests/sparql-lexical-safety.test
 */

import { isDeepStrictEqual } from 'node:util';
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { describe, expect, it, vi } from 'vitest';

/**
 * Every query a handler hands the CELLAR service during the current value's run.
 * eurlex_get_relations' source-identity lookup answers one CELEX, so a work_uri value
 * also reaches the queries that identity gates: the national_transposition page and
 * its per-member-state count (#182).
 */
const captured: string[] = [];
const capture = async (query: string) => {
  captured.push(query);
  return query.includes('SELECT ?sourceCelex WHERE')
    ? [{ sourceCelex: { type: 'literal', value: '32022L2555' } }]
    : [];
};

vi.mock('@/services/cellar-sparql/cellar-sparql-service.js', () => ({
  getCellarSparqlService: () => ({
    query: capture,
    queryWithContinuation: capture,
    queryWithVars: async (query: string) => {
      captured.push(query);
      return { variables: [], bindings: [], limitEnforced: false };
    },
    maxResults: 100,
  }),
  CellarSparqlService: {
    bindingValue: (binding: Record<string, { value?: string }> | undefined, field: string) =>
      binding?.[field]?.value,
    parseBoolean: () => undefined,
  },
}));

vi.mock('@/services/eurlex-content/eurlex-content-service.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getEurLexContentService: () => ({
    fetchContent: async () => {
      throw new Error('The content service is outside this gate.');
    },
    fetchIdentifiersNotice: async () => ({ kind: 'not_found' as const }),
    fetchIdentifiersNoticeByWorkUri: async () => ({ kind: 'not_found' as const }),
  }),
}));

const { getCellarSparqlService } = await import(
  '@/services/cellar-sparql/cellar-sparql-service.js'
);
const { escapeSparqlLiteral } = await import('@/services/cellar-sparql/eli-resolution.js');
const { allToolDefinitions } = await import('@/mcp-server/tools/definitions/index.js');
const { allResourceDefinitions } = await import('@/mcp-server/resources/definitions/index.js');
const { eurlex_comparative_analysis } = await import(
  '@/mcp-server/prompts/definitions/eurlex-comparative-analysis.prompt.js'
);

/** Marker every hostile value carries, so its landing spots can be found in a query. */
const MARKER = 'zq7';

/** Every character that can end a literal, an IRI, or a phrase early, or open a full-text operator. */
const HOSTILE = 'Zq7"\'\\<>{}|^`*\nZq7\r\tZq7\x01Zq7\x00Zq7';

/**
 * The SPARQL 1.1 IRIREF exclusion set (grammar rule [139]), sampled across the
 * control range. Each goes into its own value, between two markers, so an IRI guard
 * that misses one character is caught rather than masked by another the value also
 * holds, and an early `>` leaves the second marker outside the IRI.
 */
const IRI_EXCLUDED = ['<', '>', '"', '{', '}', '|', '^', '`', '\\', '\x00', '\x01', '\x1f', ' '];

/**
 * Prefixes that route an identifier into its ECLI, ELI, EuroVoc, or work-URI branch,
 * and into the normalizers that rewrite a pasted form to one of those (#147).
 */
const PREFIXES = [
  'ECLI:EU:C:',
  'http://data.europa.eu/eli/',
  'http://eurovoc.europa.eu/',
  'http://publications.europa.eu/resource/cellar/',
  'https://eur-lex.europa.eu/eli/',
  'https://publications.europa.eu/resource/cellar/',
  'http://publications.europa.eu/resource/celex/',
  'CELEX:',
];

/** A partial CELEX opening with a type letter, its run carrying the marker. */
const TYPE_LETTER_KEYWORD = 'R0679Zq7';

const VARIANTS = [
  HOSTILE,
  // Opens with a quote, so an unguarded `<${value}>` starts with `<"`.
  `"${HOSTILE}`,
  ...PREFIXES.flatMap((prefix) => [
    `${prefix}${HOSTILE}`,
    ...IRI_EXCLUDED.map((ch) => `${prefix}Zq7${ch}Zq7`),
  ]),
  // CELEX characters only, so the routes gated on the CELEX charset see the marker.
  'Zq7(01)_X',
  /*
   * A type-letter keyword completed into more prefix terms than the page query carries,
   * so the head lookups that narrow them, whose literals hold its leading [0-9A-Z] run,
   * are lexed too.
   */
  TYPE_LETTER_KEYWORD,
  // Well-formed URIs carrying the marker, so the URI inputs provably reach a query.
  'http://eurovoc.europa.eu/zq7',
  'http://publications.europa.eu/resource/cellar/zq7-0000',
  /*
   * A Commission document number and procedure references (#179), so the typed-literal
   * lists their lookups build are lexed. Their grammars admit only digits, a fixed
   * series, and letters, so no marker-carrying value can reach those lookups.
   */
  'COM(2021) 206 final',
  '2021/0106(COD)',
  '2022/132A(COD)',
  /*
   * A treaty-article citation (#207), so the CELEX lookup it computes is lexed. Its
   * grammar admits digits, fixed words, and dropped paragraph designators, so no
   * caller character reaches that lookup.
   */
  'Article 102 TFEU',
];

/**
 * Values a real caller sends, one of which each tested input must accept with its
 * seeded siblings, so a case whose every variant fails the schema is caught.
 */
const BENIGN = [
  'privacy',
  'en',
  'DEU',
  '32016R0679',
  '2016-05-04',
  'C-311/18',
  'Art. 17',
  'OJ L 281, 23.11.1995, p. 31',
  'http://eurovoc.europa.eu/2828',
  'http://data.europa.eu/eli/reg/2016/679/oj',
  'http://publications.europa.eu/resource/cellar/3e485e15-11bd-11e6-ba9a-01aa75ed71a1',
];

/** A SPARQL 1.1 IRIREF (grammar rule [139]) at the start of the string. */
const IRIREF = /^<([^<>"{}|^`\\\x00-\x20]*)>/;

/**
 * A `bif:contains` expression: quoted terms joined by OR, each a phrase of letters,
 * digits, and spaces, or a prefix term of at least four letters or digits ending in
 * `*` (CELLAR rejects a shorter one with FT370).
 */
const BIF_TERM = String.raw`'(?:[\p{L}\p{N} ]+|[\p{L}\p{N}]{4,}\*)'`;
const BIF_EXPRESSION = new RegExp(`^${BIF_TERM}(?: OR ${BIF_TERM})*$`, 'u');

/** A literal opening as the expression of `bif:contains`, in the triple or the function form. */
const BIF_CONTAINS_BEFORE = /bif:contains\s*(?:\(\s*\?\w+\s*,\s*)?$/i;

/**
 * What may follow a backslash in a string literal: an ECHAR (grammar rule [160]) or
 * a UCHAR, `\u` with four hex digits or `\U` with eight.
 */
const ESCAPE = /^(?:[tbnrf"'\\]|u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8})/;

/**
 * Lex the tokens that can carry a caller value — short string literals and IRIs —
 * and report each malformed one, each `bif:contains` expression outside the phrase
 * grammar, and each marker that sits outside every token. A raw U+0000 makes a
 * literal malformed: CELLAR ends the literal there (#235). A `<` followed by `=` or
 * whitespace is the comparison operator; any other `<` opens an IRI.
 */
function sparqlLexicalIssues(query: string): string[] {
  const issues: string[] = [];
  const tokens: [start: number, end: number][] = [];
  let i = 0;
  while (i < query.length) {
    const c = query[i];
    if (c === '#') {
      const eol = query.indexOf('\n', i);
      i = eol === -1 ? query.length : eol;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      for (; j < query.length && query[j] !== c; j++) {
        const d = query[j];
        if (d === '\n' || d === '\r') {
          issues.push(`raw line break inside a string literal at ${j}`);
          break;
        }
        if (d === '\u0000') issues.push(`raw U+0000 inside a string literal at ${j}`);
        if (d === '\\') {
          const escaped = ESCAPE.exec(query.slice(j + 1, j + 10));
          if (!escaped) issues.push(`invalid escape at ${j}`);
          j += escaped ? escaped[0].length : 1;
        }
      }
      if (j >= query.length) issues.push(`unterminated string literal at ${i}`);
      const content = query.slice(i + 1, j);
      if (BIF_CONTAINS_BEFORE.test(query.slice(0, i)) && !BIF_EXPRESSION.test(content)) {
        issues.push(`bif:contains expression outside the phrase grammar: ${content}`);
      }
      tokens.push([i, j]);
      i = j + 1;
      continue;
    }
    if (c === '<' && /[^=\s]/.test(query[i + 1] ?? '')) {
      const iri = IRIREF.exec(query.slice(i));
      if (!iri) {
        issues.push(`malformed IRI at ${i}: ${query.slice(i, i + 60)}`);
        i++;
        continue;
      }
      tokens.push([i, i + iri[0].length - 1]);
      i += iri[0].length;
      continue;
    }
    i++;
  }
  const lower = query.toLowerCase();
  for (let at = lower.indexOf(MARKER); at !== -1; at = lower.indexOf(MARKER, at + 1)) {
    if (!tokens.some(([start, end]) => at > start && at < end)) {
      issues.push(`caller value outside a literal or IRI at ${at}`);
    }
  }
  return issues;
}

/** The Zod definition behind a schema. */
function zodDef(schema: unknown): Record<string, unknown> | undefined {
  return (schema as { _zod?: { def?: Record<string, unknown> } })._zod?.def;
}

/**
 * The path of every string a schema accepts, through its optional/default/union
 * wrappers and into nested objects (`.field`) and arrays (`[]`). A `z.preprocess`
 * hands its value on to the schema it feeds, so its strings are that schema's.
 */
function stringLeaves(schema: unknown, path: string): string[] {
  const def = zodDef(schema);
  switch (def?.type) {
    case 'string':
      return [path];
    case 'optional':
    case 'default':
    case 'nullable':
    case 'prefault':
    case 'readonly':
      return stringLeaves(def.innerType, path);
    case 'pipe':
      return stringLeaves(zodDef(def.in)?.type === 'transform' ? def.out : def.in, path);
    case 'union':
      return [...new Set((def.options as unknown[]).flatMap((o) => stringLeaves(o, path)))];
    case 'object':
      return Object.entries(def.shape as Record<string, unknown>).flatMap(([key, field]) =>
        stringLeaves(field, `${path}.${key}`),
      );
    case 'array':
      return stringLeaves(def.element, `${path}[]`);
    default:
      return [];
  }
}

/**
 * A value a required input accepts: its first enum value, its literal, or a benign
 * scalar. Optional and defaulted inputs are left for the schema to fill.
 */
function seedValue(schema: unknown): unknown {
  const def = zodDef(schema);
  switch (def?.type) {
    case 'enum':
      return Object.values(def.entries as Record<string, unknown>)[0];
    case 'literal':
      return (def.values as unknown[])[0];
    case 'string':
      return 'privacy';
    case 'number':
      return 1;
    case 'boolean':
      return false;
    case 'union':
      return seedValue((def.options as unknown[])[0]);
    case 'pipe':
      return seedValue(def.in);
    default:
      return undefined;
  }
}

/** The surface of a tool or resource definition the gate drives. */
interface GateTarget {
  errors?: unknown;
  handler: (input: never, ctx: never) => unknown;
  name: string;
  schema: z.ZodObject;
}

interface GateCase {
  build: (v: string) => Record<string, unknown>;
  id: string;
  target: GateTarget;
}

/**
 * Base inputs no schema seed can supply — an identifier that satisfies the
 * object-level one-of rule — and the identifiers of which exactly one may be sent.
 */
const BASE: Record<string, { base: Record<string, unknown>; exclusive: string[] }> = {
  eurlex_get_document: {
    base: { celex_number: '32016R0679' },
    exclusive: ['celex_number', 'eli_uri', 'work_uri'],
  },
  eurlex_get_relations: {
    base: { celex_number: '32016R0679' },
    exclusive: ['celex_number', 'work_uri'],
  },
};

/** Why each untested string input is exempt. */
const SELECT_EXEMPTION =
  'selects sections of the fetched act text (act-structure); never reaches a SPARQL query';
const EXEMPT: Record<string, string> = {
  'eurlex_query_sparql.sparql_query': 'takes caller SPARQL by design',
  ...Object.fromEntries(
    ['articles', 'chapters', 'recitals', 'annexes', 'headings', 'paragraphs'].map((key) => [
      `eurlex_get_document.select.${key}`,
      SELECT_EXEMPTION,
    ]),
  ),
};

/** Free-text and URI inputs used in SPARQL must reach a query, so the gate cannot pass vacuously. */
const MUST_REACH = [
  'eurlex_lookup_celex.identifier',
  'eurlex_search_documents.keyword',
  'eurlex_search_documents.author_institution',
  'eurlex_search_documents.eurovoc_concept',
  'eurlex_get_cases.keyword',
  'eurlex_get_cases.case_number',
  'eurlex_get_document.eli_uri',
  'eurlex_get_document.work_uri',
  'eurlex_get_relations.work_uri',
];

/**
 * One case per top-level string input of `target`, each sending its value beside
 * the seeded required siblings and the target's base input. A top-level list of
 * strings gets its case too, sending each value as a one-element list.
 */
function casesFor(target: GateTarget): GateCase[] {
  const { base = {}, exclusive = [] } = BASE[target.name] ?? {};
  const shape = target.schema.shape as Record<string, z.ZodType>;
  const seeded = Object.fromEntries(
    Object.entries(shape)
      .filter(([, schema]) => !schema.safeParse(undefined).success)
      .map(([field, schema]) => [field, seedValue(schema)]),
  );
  const defaults = { ...seeded, ...base };
  return Object.entries(shape).flatMap(([field, schema]) => {
    const path = `${target.name}.${field}`;
    const leaves = stringLeaves(schema, path);
    const id = [path, `${path}[]`].find((candidate) => leaves.includes(candidate));
    if (!id || id in EXEMPT) return [];
    const asList = id.endsWith('[]');
    const dropped = exclusive.includes(field) ? exclusive : [field];
    const kept = Object.entries(defaults).filter(([key]) => !dropped.includes(key));
    return [
      {
        id,
        target,
        build: (v: string) => ({ ...Object.fromEntries(kept), [field]: asList ? [v] : v }),
      },
    ];
  });
}

/**
 * Run every variant through the case's schema and handler. Reports whether a
 * benign value parses, whether the marker reached a query, and each lexical issue.
 */
async function runCase({ target, build }: GateCase) {
  const benignParses = BENIGN.some((value) => target.schema.safeParse(build(value)).success);
  let reached = false;
  const findings: string[] = [];
  for (const value of VARIANTS) {
    captured.length = 0;
    const parsed = target.schema.safeParse(build(value));
    if (!parsed.success) continue;
    const ctx = createMockContext({ errors: target.errors } as never);
    // A rejection is a safe outcome; only the queries built before it are checked.
    await Promise.resolve(target.handler(parsed.data as never, ctx as never)).catch(() => {});
    for (const query of captured) {
      if (query.toLowerCase().includes(MARKER)) reached = true;
      for (const issue of sparqlLexicalIssues(query)) {
        findings.push(`${JSON.stringify(value)}: ${issue}\n${query}`);
      }
    }
  }
  return { benignParses, reached, findings };
}

const targets: GateTarget[] = [
  ...(allToolDefinitions as unknown as (GateTarget & { input: z.ZodObject })[]).map((def) => ({
    ...def,
    schema: def.input,
  })),
  ...(allResourceDefinitions as unknown as (GateTarget & { params: z.ZodObject })[]).map((def) => ({
    ...def,
    schema: def.params,
  })),
];
const cases = targets.flatMap(casesFor);

describe('SPARQL lexical safety of caller input', () => {
  it('covers every string input, nested ones included, unless exempt with a reason', () => {
    const leaves = targets.flatMap((target) => stringLeaves(target.schema, target.name));
    const tested = new Set(cases.map((c) => c.id));
    expect(leaves.filter((id) => !tested.has(id) && !(id in EXEMPT))).toEqual([]);
    expect(Object.keys(EXEMPT).filter((id) => !leaves.includes(id))).toEqual([]);
    expect(MUST_REACH.filter((id) => !tested.has(id))).toEqual([]);
  });

  it.each(cases)('$id lands only inside well-formed literals and IRIs', async (gateCase) => {
    const { benignParses, reached, findings } = await runCase(gateCase);
    expect(
      benignParses,
      `no benign value for ${gateCase.id} parses with its seeded siblings, so no variant reaches the handler`,
    ).toBe(true);
    expect(findings).toEqual([]);
    if (
      gateCase.id === 'eurlex_browse_subjects.keyword' ||
      gateCase.id === 'eurlex_get_document.find'
    ) {
      expect(reached, `${gateCase.id} must stay in local matching`).toBe(false);
    }
    if (MUST_REACH.includes(gateCase.id)) {
      expect(reached, `${gateCase.id} never reached a query`).toBe(true);
    }
  });

  it('lexes exact national file numbers even when they resemble another identifier', async () => {
    const target = targets.find((t) => t.name === 'eurlex_lookup_celex');
    if (!target) throw new Error('Missing CELEX lookup');
    const result = await runCase({
      id: 'national_file_number',
      target,
      build: (identifier) => ({ identifier, identifier_type: 'national_file_number' }),
    });
    expect(result).toEqual({ benignParses: true, reached: true, findings: [] });
    expect(captured.some((q) => q.includes('cdm:resource_legal_id_local'))).toBe(true);
  });

  it.each(['effect', 'transposition', 'deadline', 'ends'])(
    'lexes combined effective bounds for %s',
    async (effective_type) => {
      const target = targets.find((t) => t.name === 'eurlex_search_documents');
      if (!target) throw new Error('Missing document search');
      const parsed = target.schema.parse({
        effective_type,
        effective_from: '2027-01-01',
        effective_to: '2027-01-31',
        published_from: '2020-01-01',
      });
      captured.length = 0;
      await target.handler(
        parsed as never,
        createMockContext({ errors: target.errors } as never) as never,
      );
      const page = captured.find((q) => q.includes('GROUP BY ?celexNumber'));
      expect(page).toContain('"2027-01-01"^^xsd:date');
      expect(page).toContain('"2027-01-31"^^xsd:date');
      expect(sparqlLexicalIssues(page ?? '')).toEqual([]);
    },
  );

  it('lexes the per-member-state count eurlex_get_relations builds from a work_uri (#182)', async () => {
    const target = targets.find((t) => t.name === 'eurlex_get_relations');
    const workUri = 'http://publications.europa.eu/resource/cellar/zq7-0000';
    const parsed = target?.schema.safeParse({ work_uri: workUri });
    if (!target || !parsed?.success) throw new Error('eurlex_get_relations takes a work_uri');
    captured.length = 0;
    await target.handler(
      parsed.data as never,
      createMockContext({ errors: target.errors } as never) as never,
    );
    const count = captured.find((query) => query.includes('GROUP BY ?memberState')) ?? '';
    expect(count).toContain(`<${workUri}>`);
    expect(sparqlLexicalIssues(count)).toEqual([]);
  });

  it.each([
    ['Article 102 TFEU', '12016E102'],
    // The marker sits in a paragraph designator, which the citation drops.
    [`Article 102(${MARKER}) TFEU`, '12016E102'],
    [`TEU Art. 4(3)(${MARKER})`, '12016M004'],
  ])(
    'lexes the CELEX lookup eurlex_lookup_celex computes from the treaty-article citation %j (#207)',
    async (identifier, celex) => {
      const target = targets.find((t) => t.name === 'eurlex_lookup_celex');
      const parsed = target?.schema.safeParse({ identifier });
      if (!target || !parsed?.success) throw new Error(`eurlex_lookup_celex takes ${identifier}`);
      captured.length = 0;
      await target.handler(
        parsed.data as never,
        createMockContext({ errors: target.errors } as never) as never,
      );
      expect(captured).toHaveLength(1);
      expect(captured[0]).toContain(`"${celex}"^^xsd:string`);
      expect(captured[0]?.toLowerCase()).not.toContain(MARKER);
      expect(sparqlLexicalIssues(captured[0] ?? '')).toEqual([]);
    },
  );

  it('lexes the hierarchy path eurlex_search_documents builds from eurovoc_concept under include_narrower (#258)', async () => {
    const target = targets.find((t) => t.name === 'eurlex_search_documents');
    if (!target) throw new Error('eurlex_search_documents is not defined');
    const build = (v: string) => ({ eurovoc_concept: v, include_narrower: true });
    const { findings } = await runCase({ id: 'include_narrower', target, build });
    expect(findings).toEqual([]);

    const uri = `http://eurovoc.europa.eu/${MARKER}`;
    captured.length = 0;
    await target.handler(
      target.schema.parse(build(uri)) as never,
      createMockContext({ errors: target.errors } as never) as never,
    );
    const page = captured.find((query) => query.includes('skos:broader*')) ?? '';
    expect(page).toContain(`skos:broader* <${uri}> .`);
    expect(sparqlLexicalIssues(page)).toEqual([]);
  });

  it.each(['eurlex_search_documents', 'eurlex_get_cases'])(
    '%s sends the head lookups of the type-letter keyword variant, the marker in each',
    async (name) => {
      const target = targets.find((t) => t.name === name);
      const parsed = target?.schema.safeParse({ keyword: TYPE_LETTER_KEYWORD });
      if (!target || !parsed?.success) throw new Error(`${name} takes ${TYPE_LETTER_KEYWORD}`);
      captured.length = 0;
      await target.handler(
        parsed.data as never,
        createMockContext({ errors: target.errors } as never) as never,
      );
      const lookups = captured.filter((query) =>
        query.includes('SELECT DISTINCT (STRBEFORE(STR(?kwCelex), "R0679ZQ7") AS ?kwHead)'),
      );
      expect(lookups).not.toEqual([]);
      for (const lookup of lookups) {
        expect(lookup.toLowerCase()).toContain(MARKER);
        expect(sparqlLexicalIssues(lookup)).toEqual([]);
      }
    },
  );
});

/**
 * A CELEX miss sends one more query, naming the CELEX one numbering convention away
 * (#196). The gate's own variants never reach it — no marker-carrying value reads as
 * a CELEX — so each miss shape is sent to every read that looks one up, with the
 * CELEX each lists as a typed literal.
 */
describe('#196 the held-CELEX query of a CELEX miss', () => {
  const MISSES: [celex: string, listed: string][] = [
    ['02014R0833', '32014R0833'],
    ['02006R1907-20260101', '32006R1907'],
    ['52026AG0012', '52026AG0012(01)'],
    ['62009CJ0197(01)', '62009CJ0197'],
    ['32023R138', '32023R0138'],
    ['12016P47', '12016P047'],
  ];
  const READS: [name: string, build: (celex: string) => Record<string, unknown>][] = [
    ['eurlex_get_document', (celex) => ({ celex_number: celex, content_mode: 'metadata_only' })],
    ['eurlex_get_relations', (celex) => ({ celex_number: celex })],
    ['eurlex_lookup_celex', (celex) => ({ identifier: celex })],
    ['EUR-Lex document metadata', (celex) => ({ celexNumber: celex })],
    ['EUR-Lex document relations', (celex) => ({ celexNumber: celex })],
  ];
  const isHeldQuery = (query: string) =>
    query.includes('VALUES ?heldCelex') || query.includes('VALUES ?baseCelex');

  it.each(
    READS.flatMap(([name, build]) =>
      MISSES.map(([celex, listed]) => ({ name, build, celex, listed })),
    ),
  )(
    '$name sends $celex to one well-formed held-CELEX query',
    async ({ name, build, celex, listed }) => {
      const target = targets.find((t) => t.name === name);
      const parsed = target?.schema.safeParse(build(celex));
      if (!target || !parsed?.success) throw new Error(`${name} takes ${celex}`);
      captured.length = 0;
      await Promise.resolve(
        target.handler(
          parsed.data as never,
          createMockContext({ errors: target.errors } as never) as never,
        ),
      ).catch(() => {});
      const held = captured.filter(isHeldQuery);
      expect(held).toHaveLength(1);
      expect(held[0]).toContain(`"${listed}"^^xsd:string`);
      expect(sparqlLexicalIssues(held[0] ?? '')).toEqual([]);
    },
  );
});

describe('#296 Step 2 verifyNoticeWork lexical safety', () => {
  it('emits well-formed SPARQL for a valid CELLAR work URI and refuses unsafe work URIs without querying', async () => {
    const { verifyNoticeWork } = await import('@/services/cellar-sparql/work-resolution.js');
    const svc = getCellarSparqlService();
    captured.length = 0;
    await verifyNoticeWork(
      svc,
      `http://publications.europa.eu/resource/cellar/${MARKER}-0000`,
      '32026R2870',
      createMockContext(),
    );
    expect(captured).toHaveLength(1);
    expect(sparqlLexicalIssues(captured[0] ?? '')).toEqual([]);

    captured.length = 0;
    for (const ch of IRI_EXCLUDED) {
      const res = await verifyNoticeWork(
        svc,
        `http://publications.europa.eu/resource/cellar/${MARKER}${ch}${MARKER}`,
        '32026R2870',
        createMockContext(),
      );
      expect(res).toEqual({ kind: 'miss' });
    }
    expect(captured).toEqual([]);
  });
});

describe('gate harness', () => {
  /** A tool with a required enum beside its free-text input, which a bare `{ term }` fails. */
  const probe = (interpolate: (term: string) => string): GateTarget => ({
    name: 'probe',
    schema: z.object({
      term: z.string().min(1).describe('Term.'),
      scope: z.enum(['a', 'b']).describe('Scope.'),
    }),
    handler: (async (input: { term: string }) => {
      await getCellarSparqlService().query(
        `SELECT ?s WHERE { ?s ?p "${interpolate(input.term)}" . }`,
        {} as never,
      );
    }) as never,
  });

  it('seeds a required sibling, so an unescaped input beside it fails the gate', async () => {
    const [gateCase] = casesFor(probe((term) => term));
    expect(gateCase?.build('x')).toEqual({ scope: 'a', term: 'x' });
    const { benignParses, findings } = await runCase(gateCase as GateCase);
    expect(benignParses).toBe(true);
    expect(findings).not.toEqual([]);
  });

  it('passes the same input once it is escaped', async () => {
    const [gateCase] = casesFor(probe(escapeSparqlLiteral));
    const { reached, findings } = await runCase(gateCase as GateCase);
    expect(reached).toBe(true);
    expect(findings).toEqual([]);
  });

  it('sends a top-level list of strings its value as a one-element list', () => {
    const target: GateTarget = {
      name: 'probe',
      schema: z.object({ codes: z.array(z.string()).optional().describe('Codes.') }),
      handler: (async () => {}) as never,
    };
    const [gateCase] = casesFor(target);
    expect(gateCase?.id).toBe('probe.codes[]');
    expect(gateCase?.build('x')).toEqual({ codes: ['x'] });
  });

  it('finds string leaves through wrappers, unions, nested objects, and arrays', () => {
    const schema = z.object({
      a: z.string(),
      b: z.object({ c: z.string().optional(), d: z.number() }).optional(),
      e: z.array(z.string()),
      f: z.union([z.literal(''), z.string()]),
      g: z.enum(['x']),
    });
    expect(stringLeaves(schema, 't')).toEqual(['t.a', 't.b.c', 't.e[]', 't.f']);
  });

  it('finds the strings a z.preprocess feeds, as the exempt select strings sit (#195)', () => {
    const schema = z.object({
      s: z.preprocess((v) => v, z.object({ a: z.string().optional(), b: z.boolean() }).optional()),
    });
    expect(stringLeaves(schema, 't')).toEqual(['t.s.a']);
  });

  it('hands a benign select string to the eurlex_get_document handler (#195)', async () => {
    const target = targets.find((t) => t.name === 'eurlex_get_document');
    const parsed = target?.schema.safeParse({ celex_number: '32016R0679', select: 'Article 17' });
    if (!target || !parsed?.success)
      throw new Error('eurlex_get_document reads select "Article 17"');
    expect((parsed.data as { select?: unknown }).select).toEqual({ articles: '17' });
    captured.length = 0;
    await Promise.resolve(
      target.handler(
        parsed.data as never,
        createMockContext({ errors: target.errors } as never) as never,
      ),
    ).catch(() => {});
    expect(captured.length).toBeGreaterThan(0);
  });
});

describe('sparqlLexicalIssues', () => {
  it.each([
    ['an escaped literal', 'SELECT ?w WHERE { ?w ?p "Zq7\\"x" . }'],
    ['a well-formed IRI', 'SELECT ?w WHERE { ?w ?p <http://eurovoc.europa.eu/zq7> . }'],
    ['a bif:contains phrase', `SELECT ?w WHERE { ?t bif:contains "'zq7 data'" . }`],
    ['prefix terms', `SELECT ?w WHERE { ?c bif:contains "'ZQ7A*' OR 'ZQ7B*'" . }`],
    [
      'a phrase in the function form',
      `SELECT ?w WHERE { ?w ?p ?t . FILTER(bif:contains(?t, "'zq7 data'")) }`,
    ],
    ['comparison operators', 'SELECT ?w WHERE { FILTER(?d <= "zq7" && ?a < ?b) }'],
    ['a \\u escape in a literal (#235)', 'SELECT ?w WHERE { ?w ?p "Zq7\\u0000x" . }'],
    ['a \\U escape in a literal (#235)', 'SELECT ?w WHERE { ?w ?p "Zq7\\U00000000x" . }'],
  ])('accepts %s', (_label, query) => {
    expect(sparqlLexicalIssues(query)).toEqual([]);
  });

  it.each([
    ['a quote that ends the literal early', 'SELECT ?w WHERE { ?w ?p "x"Zq7 . }'],
    ['an unterminated literal', 'SELECT ?w WHERE { ?w ?p "Zq7 . }'],
    ['a raw newline in a literal', 'SELECT ?w WHERE { ?w ?p "Zq7\nx" . }'],
    ['an invalid escape', 'SELECT ?w WHERE { ?w ?p "Zq7\\x" . }'],
    ['a raw U+0000 in a literal (#235)', 'SELECT ?w WHERE { ?w ?p "Zq7\u0000x" . }'],
    ['a \\u escape short of four hex digits', 'SELECT ?w WHERE { ?w ?p "Zq7\\u00x" . }'],
    ['a \\U escape short of eight hex digits', 'SELECT ?w WHERE { ?w ?p "Zq7\\U0000000x" . }'],
    ['an IRI opening with a quote', 'SELECT ?w WHERE { ?w ?p <"zq7"> . }'],
    ['an apostrophe in a phrase', `SELECT ?w WHERE { ?t bif:contains "'zq7's'" . }`],
    [
      'an operator in the function form',
      `SELECT ?w WHERE { FILTER(bif:contains(?t, "'zq7' AND 'data'")) }`,
    ],
    ['a mid-term *', `SELECT ?w WHERE { ?t bif:contains "'zq7*data'" . }`],
    ['a * after a space', `SELECT ?w WHERE { ?t bif:contains "'data zq7*'" . }`],
    ['a prefix term under four characters', `SELECT ?w WHERE { ?t bif:contains "'zq7*'" . }`],
    ['a marker outside any token', 'SELECT ?w WHERE { ?w ?p ?zq7 . }'],
  ])('reports %s', (_label, query) => {
    expect(sparqlLexicalIssues(query)).not.toEqual([]);
  });

  it.each(IRI_EXCLUDED.map((ch) => [JSON.stringify(ch), ch]))(
    'reports %s inside an IRI',
    (_label, ch) => {
      expect(
        sparqlLexicalIssues(`SELECT ?w WHERE { ?w ?p <http://eurovoc.europa.eu/zq7${ch}zq7> . }`),
      ).not.toEqual([]);
    },
  );
});

/**
 * A whitespace-only value names nothing (#223): a blank optional filter is that filter
 * left unset (#15), and a blank required input is refused. Each string input is sent
 * every class of whitespace `trim()` strips, beside the same siblings as above. A call
 * the schema accepts must settle as the call omitting the input does — resolving, or
 * failing with the same code and reason — and send exactly its queries; a call it
 * refuses must be refused on that input alone, and sends nothing. The required text
 * inputs also refuse a value that holds no visible character, with their own message.
 */
describe('whitespace-only values (#223)', () => {
  /** Empty, ASCII spaces and controls, no-break, em, and ideographic spaces, a line separator, the BOM, mixed. */
  const BLANKS = ['', ' ', '   ', '\t', '\n', '\r\n', ' ', ' ', '　', ' ', '﻿', ' \t \n'];

  /**
   * Siblings that make a call send queries, so an optional input is measured against a
   * call that reaches CELLAR: a search with a filter its no_filters gate accepts, and a
   * lookup of a CELEX rather than the seeded word, which auto-detection refuses.
   */
  const RUNNING: Record<string, Record<string, unknown>> = {
    eurlex_search_documents: { document_type: 'REG' },
    eurlex_lookup_celex: { identifier: '32016R0679' },
  };

  /**
   * Values of characters `trim()` keeps but that show nothing: format characters (the
   * zero-width space, non-joiner, and joiner, the word joiner, the Mongolian vowel
   * separator, the soft hyphen, bidi marks, embeddings, and isolates, the Arabic letter
   * mark, a tag character), controls (NUL, SOH, DEL, NEL), the BOM before a zero-width
   * space, and mixes of them with whitespace. Written by code point to stay legible.
   */
  const INVISIBLE_ONLY = [
    [0x200b],
    [0x200c],
    [0x200d],
    [0x2060],
    [0x180e],
    [0xad],
    [0x200e],
    [0x202e],
    [0x2066],
    [0x61c],
    [0xe0001],
    [0x00],
    [0x01],
    [0x7f],
    [0x85],
    [0xfeff, 0x200b],
    [0x20, 0x200b, 0x09, 0x85, 0x3000, 0x20],
    [0x200b, 0x2028, 0x200d, 0x0a, 0x2060],
  ].map((points) => String.fromCodePoint(...points));

  /** A value's code points, so a value of invisible characters reads in a failure. */
  const codePoints = (value: string) =>
    [...value]
      .map((ch) => `U+${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`)
      .join(' ') || 'empty';

  /** Each required text input, and the message its refusal of a blank value carries. */
  const REQUIRED_TEXT: Record<string, string> = {
    'eurlex_browse_subjects.keyword':
      'keyword must be a search term, not empty or whitespace only.',
    'eurlex_lookup_celex.identifier':
      'identifier must be the citation to resolve, not empty or whitespace only.',
  };

  /** How a call settled: refused by the schema, or run, with the queries it sent. */
  type Outcome =
    | { parsed: false; issues: { path: PropertyKey[]; message: string }[] }
    | { parsed: true; queries: string[]; settled: 'resolved' | Record<string, unknown> };

  async function settle(target: GateTarget, args: Record<string, unknown>): Promise<Outcome> {
    const parsed = target.schema.safeParse(args);
    if (!parsed.success) {
      return {
        parsed: false,
        issues: parsed.error.issues.map(({ path, message }) => ({ path, message })),
      };
    }
    captured.length = 0;
    const ctx = createMockContext({ errors: target.errors } as never);
    const settled = await Promise.resolve(target.handler(parsed.data as never, ctx as never)).then(
      () => 'resolved' as const,
      (error: unknown) =>
        error instanceof McpError
          ? { code: error.code, reason: error.data?.reason }
          : { thrown: String(error) },
    );
    return { parsed: true, queries: [...captured], settled };
  }

  /**
   * Send a case's input each blank value (and, for a required text input, each
   * invisible-only one), and report every call that settles otherwise than it must:
   * a required text input refused with its message alone; any other input either
   * refused on that input alone, or settled exactly as the call omitting it.
   */
  async function blankMismatches({ id, target, build }: GateCase) {
    const field = id.slice(target.name.length + 1).replace(/\[\]$/, '');
    const running = Object.entries(RUNNING[target.name] ?? {}).filter(([key]) => key !== field);
    const call = (value: string) => ({ ...build(value), ...Object.fromEntries(running) });
    const omitted = await settle(
      target,
      Object.fromEntries(Object.entries(call('')).filter(([key]) => key !== field)),
    );
    const message = REQUIRED_TEXT[id];
    const mismatches: { value: string; outcome: Outcome; expected: unknown }[] = [];
    for (const value of [...BLANKS, ...(message ? INVISIBLE_ONLY : [])]) {
      const outcome = await settle(target, call(value));
      let expected: unknown = omitted;
      if (message) {
        expected = { parsed: false, issues: [{ path: [field], message }] };
      } else if (!outcome.parsed) {
        const onField = outcome.issues.every((issue) => issue.path[0] === field);
        expected = outcome.issues.length > 0 && onField ? outcome : `issues on ${field} alone`;
      }
      if (!isDeepStrictEqual(outcome, expected)) {
        mismatches.push({ value: codePoints(value), outcome, expected });
      }
    }
    return { field, omitted, mismatches };
  }

  it.each(cases)(
    '$id settles a blank value as omitting it does, or refuses it at parse',
    async (gateCase) => {
      const { field, omitted, mismatches } = await blankMismatches(gateCase);
      const optional = (gateCase.target.schema.shape as Record<string, z.ZodType>)[
        field
      ]?.safeParse(undefined).success;
      if (optional && !BASE[gateCase.target.name]?.exclusive.includes(field)) {
        expect(
          omitted.parsed && omitted.queries.length,
          `${gateCase.id} omitted sends no query to compare against`,
        ).toBeGreaterThan(0);
      }
      expect(mismatches).toEqual([]);
    },
  );

  /** A tool with one optional filter, whose handler `onBlank` runs on a blank value. */
  const blankProbe = (onBlank: () => Promise<void>): GateTarget => ({
    name: 'probe',
    schema: z.object({ term: z.string().optional().describe('Term.') }),
    handler: (async (input: { term?: string }) => {
      if (input.term !== undefined && input.term.trim() === '') await onBlank();
      await getCellarSparqlService().query('SELECT ?s WHERE { ?s ?p ?o . }', {} as never);
    }) as never,
  });

  it('fails a blank optional filter its handler throws on, before any query', async () => {
    const [gateCase] = casesFor(
      blankProbe(async () => {
        throw new McpError(JsonRpcErrorCode.ValidationError, 'term is blank');
      }),
    );
    const { mismatches } = await blankMismatches(gateCase as GateCase);
    expect(mismatches).toHaveLength(BLANKS.length);
    expect(mismatches[0]).toMatchObject({
      outcome: {
        parsed: true,
        queries: [],
        settled: { code: JsonRpcErrorCode.ValidationError },
      },
      expected: { parsed: true, settled: 'resolved' },
    });
  });

  it('passes a blank optional filter its handler reads as unset', async () => {
    const [gateCase] = casesFor(blankProbe(async () => {}));
    expect((await blankMismatches(gateCase as GateCase)).mismatches).toEqual([]);
  });

  it.each([...BLANKS, ...INVISIBLE_ONLY].map((value) => [codePoints(value), value]))(
    'eurlex_comparative_analysis.domain refuses %s at parse, with its own message',
    (_label, domain) => {
      const parsed = eurlex_comparative_analysis.args?.safeParse({ domain });

      expect(parsed?.success).toBe(false);
      expect(parsed?.error?.issues.map(({ path, message }) => ({ path, message }))).toStrictEqual([
        {
          path: ['domain'],
          message: 'domain must name a policy domain, not empty or whitespace only.',
        },
      ]);
    },
  );
});
