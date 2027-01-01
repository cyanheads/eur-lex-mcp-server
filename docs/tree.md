# eur-lex-mcp-server - Directory Structure

Generated on: 2027-01-01 05:00:59

```text
eur-lex-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.10.x/
│   ├── 0.11.x/
│   ├── 0.12.x/
│   ├── 0.13.x/
│   ├── 0.14.x/
│   ├── 0.15.x/
│   ├── 0.16.x/
│   ├── 0.17.x/
│   ├── 0.18.x/
│   ├── 0.19.x/
│   ├── 0.2.x/
│   ├── 0.20.x/
│   ├── 0.21.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   ├── 0.8.x/
│   ├── 0.9.x/
│   └── template.md
├── docs/
│   ├── design.md
│   └── idea.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── eur-lex-guide/
│       ├── references/
│       │   └── sparql-cdm.md
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   │       ├── eurlex-comparative-analysis.prompt.ts
│   │   │       └── index.ts
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       ├── eurlex-document-relations.resource.ts
│   │   │       ├── eurlex-document.resource.ts
│   │   │       └── index.ts
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── eurlex-browse-subjects.tool.ts
│   │       │   ├── eurlex-get-cases.tool.ts
│   │       │   ├── eurlex-get-document.tool.ts
│   │       │   ├── eurlex-get-relations.tool.ts
│   │       │   ├── eurlex-lookup-celex.tool.ts
│   │       │   ├── eurlex-query-sparql.tool.ts
│   │       │   ├── eurlex-search-documents.tool.ts
│   │       │   └── index.ts
│   │       ├── echo-value.ts
│   │       ├── enum-input.ts
│   │       ├── limit-clamp.ts
│   │       ├── markdown-render.ts
│   │       ├── non-blank-text.ts
│   │       └── timeout-alternative.ts
│   ├── services/
│   │   ├── cellar-sparql/
│   │   │   ├── act-citation.ts
│   │   │   ├── article-designator.ts
│   │   │   ├── case-law-facts.ts
│   │   │   ├── cdm-labels.ts
│   │   │   ├── cellar-read.ts
│   │   │   ├── cellar-sparql-service.ts
│   │   │   ├── citation-annotations.ts
│   │   │   ├── consolidation-fields.ts
│   │   │   ├── corrigenda.ts
│   │   │   ├── document-author.ts
│   │   │   ├── document-metadata.ts
│   │   │   ├── eli-resolution.ts
│   │   │   ├── end-dates.ts
│   │   │   ├── eurovoc-hierarchy.ts
│   │   │   ├── eurovoc-labels.ts
│   │   │   ├── held-celex.ts
│   │   │   ├── in-force.ts
│   │   │   ├── incomplete-works.ts
│   │   │   ├── joined-case.ts
│   │   │   ├── keyword-match.ts
│   │   │   ├── legal-bases.ts
│   │   │   ├── legislation-summaries.ts
│   │   │   ├── legislative-procedures.ts
│   │   │   ├── lodged-case.ts
│   │   │   ├── national-decisions.ts
│   │   │   ├── oj-reference.ts
│   │   │   ├── preparatory-reference.ts
│   │   │   ├── procedure-events.ts
│   │   │   ├── proposed-amendments.ts
│   │   │   ├── relation-traversal.ts
│   │   │   ├── request-chunks.ts
│   │   │   ├── search-phrase.ts
│   │   │   ├── sort-window.ts
│   │   │   ├── sparql-request-body.ts
│   │   │   ├── types.ts
│   │   │   ├── voiding-rulings.ts
│   │   │   ├── work-agents.ts
│   │   │   ├── work-owner.ts
│   │   │   └── work-resolution.ts
│   │   └── eurlex-content/
│   │       ├── act-structure.ts
│   │       ├── block-tags.ts
│   │       ├── dom-elements.ts
│   │       ├── eurlex-content-service.ts
│   │       ├── find-in-body.ts
│   │       ├── formex-package.ts
│   │       ├── html-to-markdown.ts
│   │       ├── image-markers.ts
│   │       ├── markdown-tables.ts
│   │       ├── pdf-text.ts
│   │       └── script-runs.ts
│   ├── utils/
│   │   └── code-point-boundary.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   └── server-config.test.ts
│   ├── fixtures/
│   │   ├── aws-waf-challenge.ts
│   │   ├── cellar-aliases.ts
│   │   ├── cellar-consolidations.ts
│   │   ├── cellar-corrigenda.ts
│   │   ├── cellar-identifiers-notice.ts
│   │   ├── cellar-works.ts
│   │   ├── eurlex-act-boundaries.ts
│   │   ├── eurlex-act-headings.ts
│   │   ├── eurlex-act-html.ts
│   │   ├── eurlex-amending-act.ts
│   │   ├── eurlex-case-law.ts
│   │   ├── eurlex-consolidated-act.ts
│   │   ├── eurlex-formex-multipart.ts
│   │   ├── eurlex-legacy-act.ts
│   │   └── formex-zip.ts
│   ├── helpers/
│   │   ├── cellar-wire.ts
│   │   ├── commonmark.ts
│   │   ├── cpu-time.ts
│   │   ├── markdown.ts
│   │   ├── query-roles.ts
│   │   ├── resource-wire.ts
│   │   └── sort-window.ts
│   ├── prompts/
│   │   └── eurlex-comparative-analysis.prompt.test.ts
│   ├── resources/
│   │   ├── eurlex-document-relations.resource.test.ts
│   │   └── eurlex-document.resource.test.ts
│   ├── services/
│   │   ├── __snapshots__/
│   │   │   └── html-to-markdown.test.ts.snap
│   │   ├── act-citation.test.ts
│   │   ├── act-structure.case-law.test.ts
│   │   ├── act-structure.test.ts
│   │   ├── article-designator.test.ts
│   │   ├── case-law-facts.test.ts
│   │   ├── cdm-labels.test.ts
│   │   ├── cellar-sparql-service.test.ts
│   │   ├── corrigenda.test.ts
│   │   ├── eli-resolution.test.ts
│   │   ├── eurlex-content-service.test.ts
│   │   ├── find-in-body.test.ts
│   │   ├── formex-package.test.ts
│   │   ├── held-celex.test.ts
│   │   ├── html-to-markdown.test.ts
│   │   ├── image-markers.test.ts
│   │   ├── in-force.test.ts
│   │   ├── keyword-match.test.ts
│   │   ├── legal-bases.test.ts
│   │   ├── legislative-procedures.test.ts
│   │   ├── markdown-tables.test.ts
│   │   ├── national-decisions.test.ts
│   │   ├── oj-reference.test.ts
│   │   ├── preparatory-reference.test.ts
│   │   ├── request-chunks.test.ts
│   │   ├── script-runs.test.ts
│   │   ├── sort-window.test.ts
│   │   ├── voiding-rulings.test.ts
│   │   ├── work-agents.test.ts
│   │   ├── work-owner.test.ts
│   │   └── work-resolution.test.ts
│   ├── tools/
│   │   ├── echo-value.test.ts
│   │   ├── enum-input.test.ts
│   │   ├── eurlex-browse-subjects.folding.test.ts
│   │   ├── eurlex-browse-subjects.tool.test.ts
│   │   ├── eurlex-get-cases.folding.test.ts
│   │   ├── eurlex-get-cases.tool.test.ts
│   │   ├── eurlex-get-document.alias.test.ts
│   │   ├── eurlex-get-document.available-languages.test.ts
│   │   ├── eurlex-get-document.cache.test.ts
│   │   ├── eurlex-get-document.case-law.test.ts
│   │   ├── eurlex-get-document.corrigenda.test.ts
│   │   ├── eurlex-get-document.formex-package.test.ts
│   │   ├── eurlex-get-document.markdown-tables.test.ts
│   │   ├── eurlex-get-document.metadata-cache.test.ts
│   │   ├── eurlex-get-document.proposals.test.ts
│   │   ├── eurlex-get-document.summaries.test.ts
│   │   ├── eurlex-get-document.tool.test.ts
│   │   ├── eurlex-get-document.voiding-rulings.test.ts
│   │   ├── eurlex-get-relations.alias.test.ts
│   │   ├── eurlex-get-relations.citations.test.ts
│   │   ├── eurlex-get-relations.graph.test.ts
│   │   ├── eurlex-get-relations.service.test.ts
│   │   ├── eurlex-get-relations.tool.test.ts
│   │   ├── eurlex-lookup-celex.tool.test.ts
│   │   ├── eurlex-query-sparql.tool.test.ts
│   │   ├── eurlex-query-sparql.trailing-values.test.ts
│   │   ├── eurlex-search-documents.authors.test.ts
│   │   ├── eurlex-search-documents.folding.test.ts
│   │   ├── eurlex-search-documents.tool.test.ts
│   │   ├── partial-replica-fallback.test.ts
│   │   ├── request-too-large.test.ts
│   │   └── timeout-alternative.test.ts
│   ├── published-skills.test.ts
│   └── sparql-lexical-safety.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
