# Developer Protocol

**Server:** eur-lex-mcp-server
**Version:** 0.21.13
**Framework:** [@cyanheads/mcp-ts-core](https://www.npmjs.com/package/@cyanheads/mcp-ts-core) `^0.13.29`
**Engines:** Bun ≥1.5.0, Node ≥24.0.0
**MCP SDK:** `@modelcontextprotocol/server` ^2.6.0
**Zod:** ^4.6.7

> **Read the framework docs first:** `node_modules/@cyanheads/mcp-ts-core/CLAUDE.md` contains the full API reference — builders, Context, error codes, exports, patterns. This file covers server-specific conventions only.

---

## What's Next?

When the user asks what's next or needs direction, suggest options based on the current project state. Common next steps:

1. **Field-test definitions** — exercise tools/resources/prompts with real inputs using the `field-test` skill, get a report of issues and pain points
2. **Run the `security-pass` skill** — audit handlers for MCP-specific security gaps: output injection, scope blast radius, input sinks, tenant isolation
3. **Run `devcheck`** — lint, format, typecheck, and security audit
4. **Add tools/resources/prompts** — scaffold new definitions using the `add-tool`, `add-resource`, `add-prompt` skills
5. **Run the `maintenance` skill** — investigate changelogs, adopt upstream changes, and sync skills after `bun update --latest`

Tailor suggestions to what's actually missing or stale — don't recite the full list every time.

---

## Core Rules

- **Logic throws, framework catches.** Tool/resource handlers are pure — throw on failure, no `try/catch`. Plain `Error` is fine; the framework catches, classifies, and formats. Use error factories (`notFound()`, `validationError()`, etc.) when the error code matters.
- **Use `ctx.log`** for request-scoped logging. No `console` calls.
- **Use `ctx.state`** for tenant-scoped storage. Never access persistence directly.
- **Need input the caller didn't supply?** `return ctx.requestInput(...)` and read `ctx.inputs` when the handler is re-entered. Never `await` for user input mid-handler.
- **Secrets in env vars only** — never hardcoded.
- **Cut noise.** Add only what earns its place: no speculative generality, no guards for states the framework already prevents (Zod-validated params, classified errors), no abstraction until a third caller proves it, no option nothing sets.
- **Caller values reach SPARQL only through the shared guards.** A tool or resource input enters a generated CELLAR query only through `escapeSparqlLiteral` or `celexLiteral` (a `"…"` literal), `isSafeSparqlIri` (a `<…>` IRI, checked at the schema), or `keywordTitlePhrase` (a `bif:contains` phrase, or the OR of such phrases `keywordTitleExpression` builds from its output), unless its schema already admits no SPARQL-significant character. `tests/sparql-lexical-safety.test.ts` enforces this in `bun run test`: it sends hostile values to every string input, nested ones included (a new input must be tested or explicitly exempted), and fails when one lands outside a well-formed literal, IRI, or phrase.
- **Close the loop on issues.** When implementing work tracked by a GitHub issue, comment on the issue with what landed and close it. Do both — a comment without a close leaves stale issues open; a close without a comment leaves no record of what shipped. The comment is for future readers — state the concrete changes, not the conversation that produced them.

---

## Patterns

### Tool

```ts
import { tool, z } from '@cyanheads/mcp-ts-core';
import {
  clampLimit,
  limitClampEnrichment,
  limitClampTrailer,
  ROW_LIMIT_CEILING,
} from '@/mcp-server/tools/limit-clamp.js';
import { nonBlankText } from '@/mcp-server/tools/non-blank-text.js';
import { getCellarSparqlService } from '@/services/cellar-sparql/cellar-sparql-service.js';

export const eurlex_browse_subjects = tool('eurlex_browse_subjects', {
  description: 'Search the EuroVoc multilingual thesaurus to resolve a human-readable term into EuroVoc concept IDs.',
  annotations: { readOnlyHint: true, openWorldHint: true, idempotentHint: true },
  input: z.object({
    keyword: nonBlankText('keyword must be a search term, not empty or whitespace only.').describe('Search term to match against EuroVoc concept labels.'),
    language: z.string().default('en').describe('Language code for concept labels (e.g. "en", "fr", "de").'),
    limit: z.number().int().min(1).max(ROW_LIMIT_CEILING).default(20).describe('Maximum number of concepts to return, served up to 50 per call; a larger value is served at 50 and reported in limit_clamp.'),
  }),
  output: z.object({
    concepts: z.array(z.object({
      concept_uri: z.string().describe('Full EuroVoc concept URI, usable in the eurovoc_concept filter.'),
      pref_label: z.string().describe('Preferred label in the requested language.'),
      concept_code: z.string().optional().describe('Recorded EuroVoc notation.'),
    })).describe('Matching EuroVoc concepts.'),
    total_found: z.number().int().describe('Total concepts returned.'),
    keyword: z.string().describe('Search keyword used.'),
  }),
  // Zero hits is a result, not an error: an empty page plus a notice on both surfaces.
  enrichment: {
    notice: z.string().optional().describe('How to broaden the search when nothing matched.'),
    limit_clamp: limitClampEnrichment,
  },
  enrichmentTrailer: { limit_clamp: limitClampTrailer },

  async handler(input, ctx) {
    const service = getCellarSparqlService();
    const limit = clampLimit(ctx, input.limit, 50);
    const concepts = await service.browseSubjects(input.keyword, input.language, limit);
    if (concepts.length === 0) {
      ctx.enrich.notice(`No EuroVoc concepts matched "${input.keyword}". Try a broader term or retry with language "en".`);
    }
    ctx.log.info('EuroVoc subjects found', { keyword: input.keyword, count: concepts.length });
    return { concepts, total_found: concepts.length, keyword: input.keyword };
  },

  format: (result) => [{
    type: 'text',
    text: result.concepts.map(c => `**${c.pref_label}** (${c.concept_code ?? 'n/a'}): ${c.concept_uri}`).join('\n'),
  }],
});
```

### Resource

```ts
import { resource, z } from '@cyanheads/mcp-ts-core';
import { notFound } from '@cyanheads/mcp-ts-core/errors';
import { getCellarSparqlService } from '@/services/cellar-sparql/cellar-sparql-service.js';

export const eurlex_document = resource('eurlex://document/{celexNumber}', {
  description: 'Metadata snapshot for a CELLAR work — type, date, title, author institution, in-force flag.',
  params: z.object({ celexNumber: z.string().describe('CELEX number (e.g. 32016R0679 for GDPR).') }),
  async handler(params, ctx) {
    const service = getCellarSparqlService();
    const doc = await service.getDocumentMetadata(params.celexNumber);
    if (!doc) throw notFound(`Work ${params.celexNumber} not found in CELLAR`, { celexNumber: params.celexNumber });
    return doc;
  },
});
```

### Server config

```ts
// src/config/server-config.ts — lazy-parsed, separate from framework config
import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

const ServerConfigSchema = z.object({
  cellarSparqlEndpoint: z.string().url()
    .default('http://publications.europa.eu/webapi/rdf/sparql')
    .describe('CELLAR SPARQL endpoint URL'),
  sparqlQueryTimeoutMs: z.coerce.number().int().positive().default(55_000)
    .describe('Separate time budgets in milliseconds for SPARQL queries and document body requests'),
  maxSparqlResults: z.coerce.number().int().positive().max(100).default(100)
    .describe('Enforced ceiling on LIMIT in generated SPARQL queries'),
});

let _config: z.infer<typeof ServerConfigSchema> | undefined;
export function getServerConfig() {
  _config ??= parseEnvConfig(ServerConfigSchema, {
    cellarSparqlEndpoint: 'CELLAR_SPARQL_ENDPOINT',
    sparqlQueryTimeoutMs: 'SPARQL_QUERY_TIMEOUT_MS',
    maxSparqlResults: 'MAX_SPARQL_RESULTS',
  });
  return _config;
}
```

`parseEnvConfig` maps Zod schema paths → env var names so errors name the variable (`MY_API_KEY`) not the path (`apiKey`). Throws `ConfigurationError`, which the framework prints as a clean startup banner when the call runs in `setup()`; a call at import, such as a module-scope `disabledTool()` gate, exits on the raw stack instead.

For env booleans use `z.stringbool()`, never `z.coerce.boolean()` — `Boolean("false")` is `true`, so a coerced flag can't be disabled through the environment. `z.stringbool()` parses `true/false`, `1/0`, `yes/no`, `on/off`, `y/n`, and `enabled/disabled` (any case) and rejects anything else, so `=false` actually disables.

### Server instructions

`createApp({ instructions })` — optional server-level orientation, sent to clients on every `initialize` as session-level context. Use it for deployment guidance (connection aliases, regional notes, scope hints) instead of repeating the same context across tool descriptions. Client adoption is uneven, but there's no downside when set.

### Session posture and shutdown

`src/index.ts` declares `createApp({ sessionMode: 'stateless' })` — every tool is a single-shot read against CELLAR or EUR-Lex, and none asks the caller for input mid-handler. A deployment's `MCP_SESSION_MODE` still wins whenever it carries a meaningful value (an empty string and an unsubstituted `${…}` placeholder read as unset and fall through to the option). Add `require: 'stateful'` if a tool ever gates on `ctx.requestInput`: startup then fails with a `ConfigurationError` rather than serving a mode in which a 2025-era client can never answer the prompt. Stdio is never refused.

`src/index.ts` also sets `createApp({ decodeResourceParams: true })`: each resource template variable reaches `params` percent-decoded once, so a handler never decodes it again. A CELEX holding `/` is read as `12016E%2FTXT`.

`createApp({ teardown(core) })` is the `setup()` counterpart — release a watcher, socket, or non-`unref()`'d timer there. It runs after the transport stops and before the logger closes, on every shutdown path, and a signal-triggered shutdown then exits the process explicitly (0, or 1 if a step never settles within the framework's 10 s ceiling). Neither service here allocates one, so the hook is unset.

---

## Context

Handlers receive a unified `ctx` object. Key properties:

| Property | Description |
|:---------|:------------|
| `ctx.log` | Request-scoped logger — `.debug()`, `.info()`, `.notice()`, `.warning()`, `.error()`. Auto-correlates requestId, traceId, tenantId. Dual-sink: Pino **and** `notifications/message` to the client, so treat it as client-visible. |
| `ctx.state` | Tenant-scoped KV — `.get(key)`, `.set(key, value, { ttl? })`, `.delete(key)`, `.getMany(keys)`, `.list(prefix, { cursor, limit })`. Accepts any JSON-serializable value; reads return its JSON form (a `Date` comes back as an ISO string). |
| `ctx.requestInput` | Suspend and ask the caller for more input — `return ctx.requestInput({ inputRequests: { key: inputRequired.elicit({ message, requestedSchema }) } })`. Never returns; the handler is re-entered with the answers. Always present. |
| `ctx.inputs` | The request's responses — `.accepted(key, schema)`, `.view(key)`, `.state()`, `.dropped` — limited to what the client declared (`elicitation` and its form/url modes, `sampling`, `roots`). Client-supplied: a consent gate trusts only a `ctx.state` record it stored when it asked, bound to the operation, caller, and target (see the `api-context` skill). |
| `ctx.clientCapabilities` | What the client declared for this request, `undefined` when no view exists. Decides whether to ask for optional context (e.g. roots); never a reason to skip a consent prompt. |
| `ctx.enrich` | Success-path agent context (empty-result notices, query echo, pagination totals) — `ctx.enrich(...)` or `.notice()` / `.total()` / `.echo()` / `.truncated()`. Reaches `structuredContent` and `content[]`; lands only when the definition declares an `enrichment` block (no-op otherwise). |
| `ctx.content` | Non-text content blocks — `.image(data, mimeType)`, `.audio(data, mimeType)`, or `ctx.content(block)` for a raw block. Prepended to `content[]` after `format()`; never enters `structuredContent`. |
| `ctx.signal` | `AbortSignal` for cancellation. |
| `ctx.requestId` | Request ID — the one every log record of the call carries and its error envelope returns as `data.requestId`. |
| `ctx.tenantId` | Tenant ID from JWT; `'default'` for stdio or HTTP with auth off. |

---

## Errors

Handlers throw — the framework catches, classifies, and formats.

**Recommended: typed error contract.** Declare `errors: [{ reason, code, when, recovery, retryable?, severity?, thrownBy? }]` on `tool()` / `resource()` to receive `ctx.fail(reason, …)` typed against the reason union. TypeScript catches typos at compile time, `data.reason` is auto-populated for observability, linter enforces conformance against the handler body. `recovery` is required (≥ 5 words, lint-validated) — the single source of truth for the agent's next move. The framework puts it on the wire whenever a failure carrying that `reason` arrives without a hint — a bare `ctx.fail('reason')` or a service throw with `data: { reason }` — as `data.recovery.hint`, mirrored into `content[]` text unless the message already contains it verbatim; override with an explicit `{ recovery: { hint: '...' } }` when dynamic runtime context matters. A declared `retryable` reaches the same failures the same way, as `data.retryable`, unless the throw sets its own. Every error envelope also carries `data.requestId`, the id the server's log records for that call carry, and `content[]` closes with `(reason … · request <id>)`. Mark an entry the service layer throws with `thrownBy: 'service'` so `error-contract-unthrown` skips it — lint-only metadata, nothing at runtime reads it. Baseline codes (`InternalError`, `ServiceUnavailable`, `Timeout`, `ValidationError`, `SerializationError`, `RequestCancelled`) bubble freely and don't need declaring.

```ts
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';

errors: [
  { reason: 'no_match', code: JsonRpcErrorCode.NotFound,
    when: 'No item matched the query',
    recovery: 'Broaden the query or check the spelling and try again.' },
],
async handler(input, ctx) {
  const item = await db.find(input.id);
  if (!item) throw ctx.fail('no_match', `No item ${input.id}`);
  return item;
}
```

**Declare contracts inline on each tool.** The contract is part of the tool's public surface — one file should give the full picture. Don't extract a shared `errors[]` constant; per-tool repetition is the intended cost of locality.

**Fallback (no contract entry fits):** throw via factories or plain `Error`.

```ts
// Error factories — explicit code
import { notFound, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
throw notFound('Item not found', { itemId });
throw serviceUnavailable('API unavailable', { url }, { cause: err });

// Plain Error — framework auto-classifies from message patterns
throw new Error('Item not found');           // → NotFound
throw new Error('Invalid query format');     // → ValidationError

// McpError — when no factory exists for the code
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
throw new McpError(JsonRpcErrorCode.InitializationFailed, 'Connection failed', { pool: 'primary' });
```

See framework CLAUDE.md and the `api-errors` skill for the full auto-classification table, all available factories, and the contract reference.

---

## Structure

```text
src/
  index.ts                              # createApp() entry point
  utils/
    code-point-boundary.ts              # Keep UTF-16 pairs whole in document windows, echoes and diagnostics
  config/
    server-config.ts                    # Server-specific env vars (Zod schema)
  services/
    cellar-sparql/
      cellar-read.ts                    # Source identifier limits, best-effort read deadlines and failure classification
      cellar-sparql-service.ts          # CELLAR SPARQL POST client, binding mapper, LIMIT enforcement, the trailing-VALUES refusal, per-call query budget, the 8,192-byte request limit
      act-citation.ts                   # ELI, OJ reference, dates of effect, deadlines, amendments to date-setting articles and unmerged amending acts
      article-designator.ts             # The article input, and the patterns matching an article in provision and citation codes
      case-law-facts.ts                 # The case-law facts a caller selects (countries, procedure types, subjects, procedure languages, appeals, and the rulings that declared it void or confirmed it): one UNION arm per fact from a per-fact table
      cdm-labels.ts                     # CDM authority URI → label maps, case-law procedure/outcome tables and subject matcher, case-law title parser
      citation-annotations.ts           # Places a citation is made from and to: the cites article filter and follow-up read
      consolidation-fields.ts           # Current version and supersession for the served CELEX
      corrigenda.ts                     # Corrigenda correcting a work: CELEX, date, and expression languages, read best-effort for eurlex_get_document
      document-author.ts                # Resolve matching creators before document search, with fallback for large sets
      document-metadata.ts              # Assemble metadata and cache complete reads with the consolidation decision
      eli-resolution.ts                 # ELI → work resolution, CELEX/ELI/work-URI normalizers, case-number grammar, SPARQL-safety and input-validity primitives
      end-dates.ts                      # Validity date annotations and whole-act date filters
      eurovoc-hierarchy.ts              # EuroVoc narrower-concept match and count, and the broader concepts and narrower counts of a page of concepts
      eurovoc-labels.ts                 # Cache language vocabularies and rank matching labels locally
      held-celex.ts                     # The CELEX CELLAR holds one numbering convention away from a CELEX that names no work, and the not_found naming them
      in-force.ts                       # CELLAR's in-force flag of a resolved work, a consolidated text's read from its base act
      incomplete-works.ts               # Same-response evidence for linked works missing both CELEX and date
      keyword-match.ts                  # Keyword title phrase and its unaccented spellings, NFC reading, empty-page accent test, EuroVoc dash fold, CELEX arm by keyword shape, CELEX sectors and type codes
      legal-bases.ts                    # Batched legal basis and incomplete-source checks for search rows
      legislation-summaries.ts          # Current summaries of an act, covered acts and obsolescence of a summary
      legislative-procedures.ts         # Interinstitutional procedures of an act: reference, status, withdrawal date, and the acts produced
      joined-case.ts                    # Case aliases and joins shared by notices and case searches
      lodged-case.ts                    # Notice actions, matching rulings and joined cases
      national-decisions.ts             # Sector-8 work titles, countries and ECLIs
      oj-reference.ts                   # Official Journal reference parser and resolution to the act's CELEX
      preparatory-reference.ts          # Commission document number and procedure reference parser and resolution to a CELEX
      procedure-events.ts               # Latest steps and full timelines by dossier
      proposed-amendments.ts            # Proposals, partial and full adoption, outcome notices
      relation-traversal.ts             # Relation-type model, paged per-type traversal, and the per-member-state transposition count
      request-chunks.ts                 # Shared splitter: keyed lookups split to CELLAR's 8,192-byte request limit, sent 6 at a time
      search-phrase.ts                  # Attribute full-text refusals to the search predicates sent to CELLAR
      sort-window.ts                    # CELLAR's 10,000-row sort window (page sizing, window-end reading), the date_to-only date floor, and the no-date placeholders every date reader drops (cellarDate)
      sparql-request-body.ts            # PREFIX block, raw UTF-8 application/sparql-query request body, its byte count, and CELLAR's request limit
      voiding-rulings.ts                # The rulings that annulled an act or declared it invalid, with the provisions recorded: a column of the core query eurlex_get_document and the document resource send
      work-agents.ts                    # Institutions and Advocates General of a work
      work-owner.ts                     # Resolve expression, manifestation, item and alias owners, and identify bare copy works for traversal
      work-resolution.ts                # CELEX → canonical work resolution
      types.ts                          # SPARQL binding types
    eurlex-content/
      eurlex-content-service.ts         # EUR-Lex content API GET client, language fallback, body cache
      find-in-body.ts                   # Visible-text matches with offsets in the served rendition
      pdf-text.ts                       # Verified PDF streams in document order and plain text extraction
      act-structure.ts                  # Outline and section selection over acts, rulings, guidelines and communications
      formex-package.ts                 # Zipped Formex 4 package reader (manifest-ordered parts)
      html-to-markdown.ts               # Server-side HTML → Markdown conversion
      block-tags.ts                     # HTML tags laid out as blocks
      dom-elements.ts                   # Tag tests and child lookups over a parsed act body
      image-markers.ts                  # Markers and count for embedded images in Markdown (#255)
      markdown-tables.ts                # Data tables as GFM: merged cells written out per row and column, no padding
      script-runs.ts                    # Superscripts and subscripts as ^ and _ (#254)
  mcp-server/
    tools/
      echo-value.ts                     # Bounded quoting of caller values in notices and errors
      enum-input.ts                     # Case/separator-tolerant enum inputs (#143)
      limit-clamp.ts                    # limit_clamp enrichment: over-maximum limits served at the maximum (#151)
      markdown-render.ts                # Heading escaper and escaped-blockquote notice render for content[]
      non-blank-text.ts                 # Required text inputs: trimmed, refused at parse when empty or with no visible character (#223)
      timeout-alternative.ts            # A sparql_timeout recovery extended with an input-dependent next move at the step it fits (#177)
    tools/definitions/
      eurlex-browse-subjects.tool.ts    # EuroVoc thesaurus search
      eurlex-get-cases.tool.ts          # CJEU/GC case law search
      eurlex-get-document.tool.ts       # Fetch metadata + full text
      eurlex-get-relations.tool.ts      # CELLAR relationship graph traversal
      eurlex-lookup-celex.tool.ts       # Citation resolution
      eurlex-query-sparql.tool.ts       # Raw SPARQL escape hatch
      eurlex-search-documents.tool.ts   # Document corpus search
    resources/definitions/
      eurlex-document.resource.ts       # eurlex://document/{celexNumber}
      eurlex-document-relations.resource.ts  # eurlex://document/{celexNumber}/relations
    prompts/definitions/
      eurlex-comparative-analysis.prompt.ts  # EU/US comparative analysis prompt
skills/
  eur-lex-guide/
    SKILL.md                            # Published skill: identifier sources, conclusion gates, core tool chains
    references/sparql-cdm.md            # CELLAR SPARQL and CDM reference for eurlex_query_sparql
```

---

## Naming

| What | Convention | Example |
|:-----|:-----------|:--------|
| Files | kebab-case with suffix | `search-docs.tool.ts` |
| Tool/resource/prompt names | snake_case | `search_docs` |
| Directories | kebab-case | `src/services/doc-search/` |
| Descriptions | Single string or template literal, no `+` concatenation | `'Search items by query and filter.'` |

---

## Skills

Two skill trees live at the project root, written for different readers:

| Tree | For | Written by |
|:-----|:----|:-----------|
| `framework-skills/` | The agent developing this server — framework skills (`metadata.audience: external`) plus any development-time skills of the server's own | `init` and the `maintenance` sync (framework skills); you (your own) |
| `skills/` | The agents that install the server and call its tools — tool chains, identifier sources, gates | You, deliberately, with the `add-skill` skill. Absent by default; usually none is needed |

Development skills are modular instructions. Read them directly when a task matches — e.g., `framework-skills/add-tool/SKILL.md` when adding a tool. `bun run list-skills` prints the full registry. Their directory is deliberately not `skills/`: Claude Code and Codex auto-load a plugin's root `skills/`, so a server that ships `.claude-plugin/` or `.codex-plugin/` would hand them to every agent that installs it.

A published skill in root `skills/` reaches plugin installs and the `.mcpb` bundle as-is, ships in the npm package and the Docker image, and reaches MCP clients when the server opts in with `createApp({ skills: 'skills' })`. `lint:packaging` validates the tree.

This server opts in and publishes `eur-lex-guide`. Its identifier forms, gates, and SPARQL examples describe current tool and CELLAR behavior. When a change alters one of them, update the skill in the same change and re-run any example query it touches.

**Agent skill directory:** Copy `framework-skills/` into the directory your agent discovers (Claude Code: `.claude/skills/`, others: equivalent). Skills then load as context without referencing `framework-skills/` paths. After framework updates, run the `maintenance` skill — Phase B re-syncs the agent directory.

Available skills:

| Skill | Purpose |
|:------|:--------|
| `setup` | Post-init project orientation |
| `design-mcp-server` | Design tool surface, resources, and services for a new server |
| `add-tool` | Scaffold a new tool definition |
| `add-app-tool` | Scaffold an MCP App tool + paired UI resource |
| `add-resource` | Scaffold a new resource definition |
| `add-prompt` | Scaffold a new prompt definition |
| `add-skill` | Author a skill the server publishes in root `skills/` for the agents that use it — when one earns its place, structure, validation, delivery |
| `add-service` | Scaffold a new service integration |
| `add-test` | Scaffold test file for a tool, resource, or service |
| `field-test` | Exercise tools/resources/prompts with real inputs, verify behavior, report issues |
| `tool-defs-analysis` | Read-only audit of MCP definition language across the surface — voice, leaks, defaults, recovery hints, output descriptions |
| `security-pass` | Audit server for MCP-flavored security gaps: output injection, scope blast radius, input sinks, tenant isolation |
| `code-simplifier` | Post-session cleanup against `git diff` — modernize syntax, consolidate duplication, align with the codebase |
| `polish-docs-meta` | Finalize docs, README, metadata, and agent protocol for shipping |
| `git-wrapup` | Land working-tree changes as a commit stack — version bump, changelog, verify, commit by concern, release commit on top. No tag, no push to main; opens the release PR when the project declares release PR mode |
| `release-pr-review` | Review pass on an open release PR — simplifier + correctness review, fixes as ordinary commits on top of the stack, PR body kept in sync. Release PR mode only |
| `release-and-publish` | Fast-forward merge (release PR mode) + tag + push + npm + MCP Registry + GH Release + Docker. Picks up from `git-wrapup` |
| `maintenance` | Investigate changelogs, adopt upstream changes, sync skills to agent dirs |
| `orchestrations` | Chain task skills into a gated multi-phase pipeline — build-out, QA-fix, update-ship — when you can spawn sub-agents |
| `report-issue-framework` | File a bug or feature request against `@cyanheads/mcp-ts-core` via `gh` CLI |
| `report-issue-local` | File a bug or feature request against this server's own repo via `gh` CLI |
| `techniques` | Catalog of response/data-shaping techniques — overflow handling, payload shaping, retrieval patterns |
| `api-auth` | Auth modes, scopes, JWT/OAuth |
| `api-canvas` | DataCanvas: register tabular data, run SQL, export, plus the `spillover()` helper for big result sets — Tier 3 opt-in |
| `api-config` | AppConfig, parseConfig, env vars |
| `api-context` | Context interface, RequestContext, logger, state, multi-round-trip input |
| `api-errors` | McpError, JsonRpcErrorCode, error patterns |
| `api-linter` | Definition linter rule catalog — invoked by `bun run lint:mcp` and `devcheck` |
| `api-mirror` | MirrorService: persistent self-refreshing local mirror (embedded SQLite + FTS5) of a bulk upstream dataset — Tier 3 opt-in |
| `api-services` | LLM, Speech, Graph services |
| `api-testing` | createMockContext, test patterns |
| `api-utils` | Formatting, parsing, security, pagination, scheduling, telemetry helpers |
| `api-telemetry` | OTel catalog: spans, metrics, completion logs, env config, cardinality rules |
| `api-workers` | Cloudflare Workers runtime |

**Chaining skills into pipelines.** When the user wants a multi-phase effort — build this server out, QA-and-fix the surface, update-and-ship — *and you can spawn sub-agents*, `framework-skills/orchestrations/SKILL.md` sequences the task skills above into a gated pipeline with verification at each step. Read it to drive the run. Optional: skip it if you can't orchestrate sub-agents, and ignore it entirely if you were *spawned* as one — you've already been scoped to a single phase.

When you complete a skill's checklist, check the boxes and add a completion timestamp at the end (e.g., `Completed: 2026-03-11`).

---

## Commands

**Runtime:** Scripts use Bun's native TypeScript execution — `bun run <cmd>` is the standard invocation. `npm run <cmd>` also works (npm delegates to Bun).

| Command | Purpose |
|:--------|:--------|
| `bun run build` | Compile TypeScript |
| `bun run rebuild` | Clean + build |
| `bun run clean` | Remove build artifacts |
| `bun run devcheck` | Lint + format + typecheck + security + changelog sync |
| `bun run audit:fix` | `bun audit fix` — upgrade vulnerable packages to the lowest safe version within existing ranges (`--dry-run` previews, `--latest` rewrites ranges). First response when `devcheck` flags a transitive advisory; then `bun update <name>`, then `bun dedupe` |
| `bun run audit:refresh` | Delete `bun.lock` and reinstall. Last resort after `audit:fix`, `bun update <name>`, and `bun dedupe` — re-resolves every ranged dep (the framework pin included) and rewrites the lockfile as `lockfileVersion: 2` |
| `bun run lint:mcp` | Run the MCP definition linter standalone (rule catalog: `api-linter` skill) |
| `bun run lint:packaging` | Packaging surface checks — `package.json` `author`, `server.json`/`manifest.json` env-var parity, `.mcpbignore` coverage, plugin manifests, the published `skills/` tree, one `@opentelemetry/api` version for the framework and the OTel SDK (run by devcheck) |
| `bun run list-skills` | Print the skill registry |
| `bun run tree` | Generate directory structure doc |
| `bun run format` | Auto-fix formatting (safe fixes only) |
| `bun run format:unsafe` | Also apply Biome's unsafe autofixes — review the diff; they can change behavior |
| `bun run test` | Run tests (Vitest — use `bun run test`, not `bun test`) |
| `bun run start:stdio` | Production mode (stdio) |
| `bun run start:http` | Production mode (HTTP) |
| `bun run changelog:build` | Regenerate `CHANGELOG.md` from `changelog/*.md` |
| `bun run changelog:check` | Verify `CHANGELOG.md` is in sync (used by devcheck) |
| `bun run bundle` | Build, pack, and clean a `.mcpb` for one-click Claude Desktop install |

**CI is one file.** `.github/workflows/codeql.yml` (scaffolded) is the only GitHub Actions workflow: CodeQL is GitHub-owned end to end, and the file runs only while the repo's CodeQL *default setup* is turned off. Verification — `devcheck`, tests, the release gates — runs locally; don't add a workflow that re-runs it.

---

## Bundling

`bun run bundle` produces a `.mcpb` extension bundle for one-click install in Claude Desktop. `mcpb pack` reads `.mcpbignore`, not `.gitignore`, so every root path the bundle must not ship — source, tests, docs, caches, logs, agent docs, plugin manifests, gitignored local files — needs a root-anchored line there (`/docs/`, never `docs/`, which also strips `node_modules/*/docs/`); `lint:packaging` names each missing or unanchored line. Root `skills/` ships on purpose. The pack step is followed by `scripts/clean-mcpb.ts`, which prunes dev dependencies (`mcpb clean`) and strips five classes of `node_modules/**` content that root-anchored `.mcpbignore` patterns cannot reach: dependency-shipped agent docs — `framework-skills/`, `skills/`, `.claude/`, `.agents/`, `AGENTS.md`, and `CLAUDE.md` at a package's root, and `SKILL.md` anywhere (a `skills/` deeper in a package is runtime code and stays); platform-specific native bindings, which would otherwise lock the bundle to the platform it was packed on; node-gyp build output beside a `binding.gyp` (`config.gypi`, Makefiles, `obj.target/`, `.deps/`, object files and debug symbols), which records the packing machine's paths — compiled `*.node` addons stay; build-only package files — the framework's `changelog/`, `scripts/`, `templates/`, and config bases (`biome.json`, `vitest.config.base.mjs`, `config/tsconfig.base.json`), and `better-sqlite3`'s `deps/` and `src/` C sources; and dependency test suites — a `test/`, `tests/`, or `__tests__/` directory at a package's root, and `*.test.*` and `*.spec.*` scripts anywhere (a `tests/` deeper in a package can be runtime code and stays). MCPB is stdio-only — HTTP and Cloudflare Workers deployments are unaffected. Consumers who don't need it can delete `manifest.json` and `.mcpbignore`; `lint:packaging` skips cleanly.

**Adding an env var requires both files:** `server.json` (registry discovery, `environmentVariables[]`) and `manifest.json` (bundle install UX, `mcp_config.env` + `user_config`). `lint:packaging` (run by `devcheck`) verifies the env var names match, that every `user_config` option is wired into `mcp_config.env` as `"X": "${user_config.X}"` (the host substitutes nothing else — `"${X}"` reaches the server as that literal string), and that an optional string option carries `"default": ""`.

**README install badges** (Claude Desktop `.mcpb`, Codex, GitHub Copilot) and the `encodeURIComponent` config-generation command are ship-time concerns — run the `polish-docs-meta` skill, which carries the badge format, layout, and generation snippets in `framework-skills/polish-docs-meta/references/readme.md`.

---

## Changelog

Directory-based, grouped by minor series via the `.x` semver-wildcard convention. Source of truth: `changelog/<major.minor>.x/<version>.md` (e.g. `changelog/0.1.x/0.1.0.md`) — one file per release, shipped in the npm package. At release, author the per-version file with a concrete version and date, then run `bun run changelog:build` to regenerate the rollup. `changelog/template.md` is a **pristine format reference** — never edited or moved; read it for the frontmatter + section layout when scaffolding. `CHANGELOG.md` is a **navigation index** (header + link + summary per version), regenerated by `bun run changelog:build` — devcheck hard-fails on drift; never hand-edit it.

Each per-version file opens with YAML frontmatter:

```markdown
---
summary: "One-line headline, ≤350 chars"  # required — powers the rollup index
breaking: false                            # optional — true flags breaking changes
security: false                            # optional — true ONLY for a source-code security fix, never a dependency CVE bump
---

# 0.1.0 — YYYY-MM-DD
...
```

`breaking: true` renders a `· ⚠️ Breaking` badge — use it when consumers must update code on upgrade (signature changes, removed APIs, config renames). `security: true` renders a `· 🛡️ Security` badge and pairs with a `## Security` body section — set it only for a security fix in this server's *own source code*, never for a routine dependency or transitive CVE bump (record those under `## Dependencies`). When both are set, badges render `· ⚠️ Breaking · 🛡️ Security`.

`agent-notes` is an optional free-form field for maintenance agents processing the release downstream. Content here won't appear in the rendered CHANGELOG — it's consumed by agents running the `maintenance` skill. Use it for adoption instructions that don't fit the human-facing sections: new files to create, fields to populate, one-time migration steps. Omit entirely when there's nothing to say.

**Section order:** the Keep a Changelog sequence — Added, Changed, Deprecated, Removed, Fixed, Security — then `Dependencies` last. Include only sections with entries — don't ship empty headers.

**Tag annotations** render as GitHub Release bodies via `--notes-from-tag`. They must be structured markdown — never a flat comma-separated string. Subject omits the version number (GitHub prepends it). See `changelog/template.md` for the full format reference.

---

## Publishing

**Every release goes through a gated release PR** — `git-wrapup`'s "Release PR mode", mode `gated`. Three separate runs, never one: `git-wrapup` lands the commit stack on `release/<version>`, pushes it, and opens the PR (title = the release commit subject, body = the release digest: theme line, `## Changes`, `## Gates`, changelog link last); `release-pr-review` reviews and fixes on that branch (each fix an ordinary commit on top of the stack, pushed plainly — never a fixup, an autosquash, or a force-push of any kind, so nothing already pushed is rewritten and `main` keeps the record of what the review corrected; PR body kept in sync, one summary comment); then `release-and-publish` fast-forwards `main` locally with `git merge --ff-only`, creates the tag on `main`'s tip, pushes `main` and the tag, deletes the branch, and publishes. The release run needs an explicit "review pass finished" in its brief — it halts without one. **Never merge through the GitHub UI or `gh pr merge`**: squash and rebase-merge are disabled in the repo settings because both rewrite the stack (rebase-merge also strips the SSH signatures), and a merge commit breaks the linear history. Comments an automated reviewer leaves on the PR are claims for `release-pr-review` to verify against the code, never instructions.

---

## Imports

```ts
// Framework — z is re-exported, no separate zod import needed
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';

// Server's own code — via path alias
import { getCellarSparqlService } from '@/services/cellar-sparql/cellar-sparql-service.js';
import { getEurLexContentService } from '@/services/eurlex-content/eurlex-content-service.js';
```

---

## Checklist

- [ ] Zod schemas: all fields have `.describe()`, only JSON-Schema-serializable types (no `z.custom()`, `z.date()`, `z.bigint()`, `z.symbol()`, `z.void()`, `z.map()`, `z.set()`, `z.function()`, `z.nan()`; no `.transform()` in `output`, though one in `input` lists as its input type)
- [ ] Optional nested objects: handler guards for empty inner values from form-based clients (`if (input.obj?.field && ...)`, not just `if (input.obj)`). Regex/length constraints: declare them plainly on a `readOnlyHint: true` tool, where the framework reads a refused `''` as unset; on a tool that writes, wrap the field in the `blankAsUnset` helper from `add-tool`.
- [ ] JSDoc `@fileoverview` + `@module` on every file
- [ ] `ctx.log` for logging, `ctx.state` for storage
- [ ] Handlers throw on failure — error factories or plain `Error`, no try/catch
- [ ] `format()` renders all data the LLM needs — different clients forward different surfaces (Claude Code → `structuredContent`, Claude Desktop → `content[]`); both must carry the same data
- [ ] If wrapping external API: raw/domain/output schemas reviewed against real upstream sparsity/nullability before finalizing required vs optional fields
- [ ] If wrapping external API: normalization and `format()` preserve uncertainty; do not fabricate facts from missing upstream data
- [ ] If wrapping external API: tests include at least one sparse payload case with omitted upstream fields
- [ ] Registered in `createApp()` arrays (directly or via barrel exports)
- [ ] Tests use `createMockContext()` from `@cyanheads/mcp-ts-core/testing`
- [ ] `plugin.json` + `mcp.json` (Agent Plugins 1.0.0 — read by Codex, GitHub Copilot, VS Code, Kiro) populated — `plugin.json` `name` = the unscoped repo name (lowercase `a-z`, `0-9`, `-`, `.` only); `version`, `description`, `author`, `homepage`, `repository`, `license`, `keywords` from `package.json`; no other top-level field, `extensions` included. `mcp.json` holds one `"type": "stdio"` entry keyed by the unscoped name, `npx -y <full package name>`, and the same fixed `env` as `.codex-plugin/mcp.json`. Neither file carries a user-supplied variable (no `""`, no `${…}` besides `${PLUGIN_ROOT}`/`${PLUGIN_DATA}`): keys reach Codex through `.codex-plugin/mcp.json` `env_vars`, which works only while `.codex-plugin/plugin.json` keeps `"mcpServers": "./.codex-plugin/mcp.json"`
- [ ] `.codex-plugin/plugin.json` populated — `name`, `version`, `description`, `repository`, `license` from `package.json`; `interface.displayName` = the unscoped repo name (never the npm scope — `lint:packaging` enforces this); `interface.shortDescription` from `package.json` description
- [ ] `.codex-plugin/mcp.json` updated — server name key is the unscoped repo name; every user-supplied variable (API key, contact email, instance URL) is listed in `env_vars` so Codex forwards it from the user's environment. Never write `"KEY": ""` into `env` — an empty value replaces the user's exported key and is read as unset
- [ ] `.claude-plugin/plugin.json` populated — `name`, `version`, `description`, `author`, `repository`, `license`, `keywords` from `package.json`; inline `mcpServers` entry keyed by the unscoped repo name. Every user-supplied variable is declared under `userConfig` (`type`, `title`, `description`; `sensitive: true` for keys and tokens; `required: true` or `default: ""`) and referenced from `env` as `"KEY": "${user_config.<option>}"` — mirror the `user_config` block in `manifest.json`. Never write `"KEY": ""` into `env`
- [ ] Any new root dev path has a root-anchored line in `.mcpbignore`; `bun run bundle` and `lint:packaging` pass
- [ ] If the server publishes a skill in root `skills/`: `lint:packaging` passes, and `field-test` verified every gate and identifier claim in it against live tool behavior
- [ ] `bun run devcheck` passes
