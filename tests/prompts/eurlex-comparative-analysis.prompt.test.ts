/**
 * @fileoverview Tests for eurlex_comparative_analysis prompt.
 * @module tests/prompts/eurlex-comparative-analysis.prompt.test
 */

import { describe, expect, it } from 'vitest';
import { eurlex_comparative_analysis } from '@/mcp-server/prompts/definitions/eurlex-comparative-analysis.prompt.js';
import { readCommonMark } from '../helpers/commonmark.js';

describe('eurlex_comparative_analysis', () => {
  type GenArgs = Parameters<typeof eurlex_comparative_analysis.generate>[0];
  const renderText = async (args: GenArgs) => {
    const messages = await eurlex_comparative_analysis.generate(args);
    return (messages[0]!.content as { type: string; text: string }).text;
  };
  // Numbered analysis-framework headers whose bold title mentions enforcement.
  const enforcementSections = (text: string) =>
    text.match(/^\d+\.\s+\*\*[^*]*[Ee]nforcement[^*]*\*\*/gm) ?? [];

  // --- Happy path: required args only ---

  it('generates a valid user message for a domain with no focus', async () => {
    const args = eurlex_comparative_analysis.args!.parse({ domain: 'data privacy' });
    const messages = await eurlex_comparative_analysis.generate(args);

    expect(messages).toBeInstanceOf(Array);
    expect(messages.length).toBeGreaterThan(0);

    const msg = messages[0]!;
    expect(msg.role).toBe('user');
    expect(msg.content.type).toBe('text');

    const text = (msg.content as { type: string; text: string }).text;
    expect(text).toContain('data privacy');
    // Tool references for EU side
    expect(text).toContain('eurlex_browse_subjects');
    expect(text).toContain('eurlex_search_documents');
    expect(text).toContain('eurlex_get_document');
    expect(text).toContain('eurlex_get_relations');
    // US side
    expect(text).toContain('courtlistener_search_opinions');
  });

  it('incorporates focus into the generated prompt when provided', async () => {
    const args = eurlex_comparative_analysis.args!.parse({
      domain: 'antitrust',
      focus: 'enforcement mechanisms',
    });
    const messages = await eurlex_comparative_analysis.generate(args);
    const text = (messages[0]!.content as { type: string; text: string }).text;

    expect(text).toContain('antitrust');
    expect(text).toContain('enforcement mechanisms');
  });

  // --- #37: focus normalization — an overlapping focus never spawns a second section ---

  it('merges an overlapping focus into its axis without a duplicate section', async () => {
    const text = await renderText(
      eurlex_comparative_analysis.args!.parse({
        domain: 'data privacy',
        focus: 'enforcement mechanisms',
      }),
    );

    // The Enforcement axis now carries the focus in its title...
    expect(text).toContain('**Enforcement mechanisms** — Who enforces the rules');
    // ...the swing slot reverts to the generic differences section...
    expect(text).toContain('**Key differences**');
    // ...and no separate "deep dive" focus section is appended.
    expect(text).not.toContain('Deep dive into this specific aspect');
    // Exactly one numbered section is enforcement-flavored (the merged axis).
    expect(enforcementSections(text)).toHaveLength(1);
  });

  it('adds a dedicated section for a focus that overlaps no axis', async () => {
    const text = await renderText(
      eurlex_comparative_analysis.args!.parse({
        domain: 'data privacy',
        focus: 'cross-border data transfers',
      }),
    );

    // The focus takes the swing slot as its own dedicated section...
    expect(text).toContain(
      '**Cross-border data transfers** — Deep dive into this specific aspect.',
    );
    // ...and the fixed axes stay generic (no focus bleed into Enforcement).
    expect(text).toContain('**Enforcement** — Who enforces the rules');
    expect(enforcementSections(text)).toHaveLength(1);
  });

  it.each(['enforcement', 'penalties', 'remedies', 'recent developments'])(
    'folds overlapping focus "%s" into an existing axis rather than duplicating',
    async (focus) => {
      const text = await renderText(
        eurlex_comparative_analysis.args!.parse({ domain: 'data privacy', focus }),
      );
      // Overlapping focus keeps the generic swing-slot section and adds no deep dive.
      expect(text).toContain('**Key differences**');
      expect(text).not.toContain('Deep dive into this specific aspect');
    },
  );

  it('uses generic "Key differences" section when focus is omitted', async () => {
    const args = eurlex_comparative_analysis.args!.parse({ domain: 'AI regulation' });
    const messages = await eurlex_comparative_analysis.generate(args);
    const text = (messages[0]!.content as { type: string; text: string }).text;

    expect(text).toContain('Key differences');
    // Focus placeholder should NOT appear
    expect(text).not.toContain('undefined');
  });

  // --- #152: the EU search runs in EU legal vocabulary ---

  describe('EU research steps (#152)', () => {
    /** The text of one numbered research step. */
    const step = (text: string, n: number) =>
      new RegExp(`^${n}\\. [\\s\\S]*?(?=^\\d+\\. |^### |^## )`, 'm').exec(text)?.[0] ?? '';

    it.each(['cybersecurity', 'data privacy'])(
      'step 1 has "%s" restated in EU vocabulary, then browsed by each restated term',
      async (domain) => {
        const text = await renderText(eurlex_comparative_analysis.args!.parse({ domain }));
        const first = step(text, 1);

        expect(first.startsWith(`1. Restate "${domain}" in the vocabulary of EU law`)).toBe(true);
        for (const mapping of [
          '"AI regulation" → "artificial intelligence"',
          '"data privacy" → "data protection"',
          '"antitrust" → "competition law"',
        ]) {
          expect(first).toContain(mapping);
        }
        expect(first).toContain(
          '**eurlex_browse_subjects** with each restated term, as a whole phrase',
        );
      },
    );

    it('step 2 searches by eurovoc_concept and by a title keyword, one document_type per call', async () => {
      const text = await renderText(
        eurlex_comparative_analysis.args!.parse({ domain: 'antitrust' }),
      );
      const second = step(text, 2);

      expect(second).toContain('eurlex_search_documents');
      expect(second).toMatch(/`eurovoc_concept`[^.]*with `include_narrower: true`/);
      expect(second).toContain('`keyword`');
      expect(second).toMatch(/one `document_type` per call/);
      expect(second).not.toContain('REG or DIR');
      for (const phrase of ['personal data', 'rules on competition', 'food law']) {
        expect(second).toContain(`"${phrase}"`);
      }
      expect(second).toMatch(/no concept[^.]*keyword search alone/i);
    });

    it('names eurlex_lookup_celex for a landmark citation the reader already knows', async () => {
      const text = await renderText(
        eurlex_comparative_analysis.args!.parse({ domain: 'data privacy' }),
      );

      const second = step(text, 2);
      expect(second).toMatch(/eurlex_lookup_celex[^.]*CELEX/);
      expect(second).toContain('"Regulation (EU) 2016/679"');
    });

    it('still sends the domain verbatim to the US search', async () => {
      const text = await renderText(
        eurlex_comparative_analysis.args!.parse({ domain: 'antitrust' }),
      );

      expect(step(text, 7)).toContain('**courtlistener_search_opinions** with query "antitrust"');
    });
  });

  // --- #203: the EU plan reaches CJEU case law ---

  describe('EU case-law steps (#203)', () => {
    const step = (text: string, n: number) =>
      new RegExp(`^${n}\\. [\\s\\S]*?(?=^\\d+\\. |^### |^## )`, 'm').exec(text)?.[0] ?? '';

    it('step 5 searches CJEU judgments by case-law subject, with the keyword fallback', async () => {
      const text = await renderText(
        eurlex_comparative_analysis.args!.parse({ domain: 'antitrust' }),
      );
      const fifth = step(text, 5);

      expect(fifth).toContain('**eurlex_get_cases**');
      for (const name of [
        '`subject`',
        '`case_type: "judgment"`',
        '`date_from`',
        '`query_echo.subject_labels`',
        '`keyword`',
      ]) {
        expect(fifth).toContain(name);
      }
      expect(fifth).toContain('"competition"');
      expect(fifth).toContain('"personal data"');
      expect(fifth).toMatch(/"competition law"[^.]*match no/);
    });

    it('step 6 reads the rulings interpreting the key acts and the treaty articles', async () => {
      const text = await renderText(
        eurlex_comparative_analysis.args!.parse({ domain: 'antitrust' }),
      );
      const sixth = step(text, 6);

      expect(sixth).toContain('**eurlex_get_relations**');
      expect(sixth).toContain('`interpreted_by`');
      expect(sixth).toContain('`legal_basis`');
      expect(sixth).toContain('`12016E101`');
      expect(sixth).toContain('`12016E102`');
    });

    it('step 6 resolves any other treaty article from its citation with eurlex_lookup_celex (#207)', async () => {
      const text = await renderText(
        eurlex_comparative_analysis.args!.parse({ domain: 'data privacy' }),
      );
      const sixth = step(text, 6);

      expect(sixth).toMatch(/other treaty article[^.]*\*\*eurlex_lookup_celex\*\*/);
      expect(sixth).toContain('"Article 8 of the Charter"');
    });

    it('keeps the US steps last and the EU legislation steps unchanged', async () => {
      const text = await renderText(
        eurlex_comparative_analysis.args!.parse({ domain: 'antitrust' }),
      );

      expect(text.indexOf('### US Side')).toBeGreaterThan(text.indexOf(step(text, 6)));
      expect(step(text, 4)).toContain('**eurlex_get_relations** on key acts');
      expect(step(text, 8)).toContain('federal statutes or regulations');
    });

    it('names the case-law tools in the prompt description', () => {
      expect(eurlex_comparative_analysis.description).toContain('eurlex_get_cases');
      expect(eurlex_comparative_analysis.description).toContain('eurlex_get_relations');
    });
  });

  it('message structure conforms to MCP message shape', async () => {
    const args = eurlex_comparative_analysis.args!.parse({ domain: 'food safety' });
    const messages = await eurlex_comparative_analysis.generate(args);

    for (const msg of messages) {
      expect(msg).toHaveProperty('role');
      expect(msg).toHaveProperty('content');
      expect(['user', 'assistant']).toContain(msg.role);
      expect(msg.content).toHaveProperty('type');
    }
  });
});

// --- #223: a blank domain is refused at parse; a padded one renders trimmed ---

describe('eurlex_comparative_analysis blank and padded domain (#223)', () => {
  const args = eurlex_comparative_analysis.args!;
  const renderText = async (input: Record<string, unknown>) => {
    const messages = await eurlex_comparative_analysis.generate(args.parse(input));
    return (messages[0]!.content as { type: string; text: string }).text;
  };

  it.each(['', ' ', '   ', '\t'])('refuses domain %j at parse', (domain) => {
    const parsed = args.safeParse({ domain });

    expect(parsed.success).toBe(false);
    expect(
      parsed.error?.issues.map((issue) => ({ path: issue.path, message: issue.message })),
    ).toEqual([
      {
        path: ['domain'],
        message: 'domain must name a policy domain, not empty or whitespace only.',
      },
    ]);
  });

  it('renders a padded domain as the trimmed one, its bold span read as bold', async () => {
    const padded = await renderText({ domain: ' data privacy ' });

    expect(padded).toBe(await renderText({ domain: 'data privacy' }));
    expect(readCommonMark(padded)).toContain(
      'Please provide a comparative legal analysis of ⟨strong⟩data privacy⟨/strong⟩ across EU and US jurisdictions.',
    );
    expect(padded).toContain('1. Restate "data privacy" in the vocabulary of EU law');
    expect(padded).toContain('**courtlistener_search_opinions** with query "data privacy"');
  });

  it.each(['', '   '])('keeps a blank focus %j optional: rendered as no focus', async (focus) => {
    expect(await renderText({ domain: 'antitrust', focus })).toBe(
      await renderText({ domain: 'antitrust' }),
    );
  });

  /** Characters trim() keeps that show nothing, written by code point to stay legible. */
  const ZWSP = String.fromCodePoint(0x200b);
  const NEL = String.fromCodePoint(0x85);
  const SHY = String.fromCodePoint(0xad);

  /**
   * A domain of characters trim() keeps but that show nothing names no domain either.
   * The table of such forms is in the lexical-safety gate; these cases prove the wiring.
   */
  it.each([
    ['a zero-width space', ZWSP],
    ['NEL and a zero-width space between spaces', ` ${NEL}${ZWSP} `],
  ])('refuses a domain of %s alone at parse, with one issue', (_label, domain) => {
    const parsed = args.safeParse({ domain });

    expect(parsed.success).toBe(false);
    expect(
      parsed.error?.issues.map((issue) => ({ path: issue.path, message: issue.message })),
    ).toEqual([
      {
        path: ['domain'],
        message: 'domain must name a policy domain, not empty or whitespace only.',
      },
    ]);
  });

  it.each([
    ['a soft hyphen inside a word', `data pri${SHY}vacy`],
    ['a zero-width space after the words', `data privacy${ZWSP}`],
  ])('renders a domain with %s as sent, the invisible character kept', async (_label, domain) => {
    const text = await renderText({ domain });

    expect(text).toContain(
      `Please provide a comparative legal analysis of **${domain}** across EU and US jurisdictions.`,
    );
    expect(text).toContain(`1. Restate "${domain}" in the vocabulary of EU law`);
    expect(text).toContain(`**courtlistener_search_opinions** with query "${domain}"`);
  });
});
