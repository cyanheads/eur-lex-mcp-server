# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.21.13](changelog/0.21.x/0.21.13.md) — 2026-12-31

Search within an EU act, find legislation by effective date and follow national court citations and legislative timelines.

## [0.21.12](changelog/0.21.x/0.21.12.md) — 2026-12-30

Proposal recitals stay selectable across Word style changes, and empty search pages keep retry guidance alongside CELLAR loading warnings.

## [0.21.11](changelog/0.21.x/0.21.11.md) — 2026-12-29

EU act searches include legal bases, and relations link rulings to the acts the Court upheld on the grounds examined.

## [0.21.10](changelog/0.21.x/0.21.10.md) — 2026-12-29

Adds Official Journal date filters, relations to lodged cases, amending proposals and procedure documents, act deadlines, EUR-Lex summaries, and text from PDF-only works. Section selection reads pinpoints, ranges and guideline headings, and partial CELLAR records carry a warning.

## [0.21.9](changelog/0.21.x/0.21.9.md) — 2026-12-28

Restores section outlines on General Court (Extracts) judgments starting past paragraph 1, detects split-brain partial CELLAR replicas across parallel document metadata queries, and leads eurlex_get_document truncation notices with CELEX-tailored select and outline hints.

## [0.21.8](changelog/0.21.x/0.21.8.md) — 2026-12-27

Recovers partial consolidated and newly published CELLAR replicas across tools and resources, fixes Romanian ANEXĂ and General Court/Formex case-law outlines, adopts BoundedCache and @cyanheads/mcp-ts-core 0.13.29, and updates runtime and Docker builds to Bun 1.5.0.

## [0.21.7](changelog/0.21.x/0.21.7.md) — 2026-12-25

Extracts manifest-less single-file zipped Formex packages, restores missed case-law headings and amended article titles, drops false annex-index and cross-reference headings, and normalizes separated, Greek Milesian, and Bulgarian division suffixes.

## [0.21.6](changelog/0.21.x/0.21.6.md) — 2026-12-23

Fixes act-structure headings, titles, XML annexes, and deleted Formex spans; adds case-law paragraph selection, Recommendation citations, search procedure summaries, set-aside ruling reporting, and typed SPARQL outage handling; and cuts tools/list schema size by 28.5%.

## [0.21.5](changelog/0.21.x/0.21.5.md) — 2026-12-21

Markdown keeps table columns, superscripts and formula positions, documents name the rulings that annulled an act or declared it invalid, and EuroVoc search can include narrower concepts.

## [0.21.4](changelog/0.21.x/0.21.4.md) — 2026-12-19

eurlex_lookup_celex distinguishes Decisions that share a year and number and accepts numbered budget adoptions. Relations follow CELLAR copies, and search errors identify rejected phrases.

## [0.21.3](changelog/0.21.x/0.21.3.md) — 2026-12-18

Rulings carry their appeals and the rulings that set them aside or confirmed them, eurlex_get_relations adds annulment, invalidity, confirmation, and corrigendum links, eurlex_get_document lists corrigenda and the languages a missing text exists in, accented keywords also match unaccented titles, and more OJ citations resolve.

## [0.21.2](changelog/0.21.x/0.21.2.md) — 2026-12-09

eurlex_lookup_celex resolves OJ citations naming several domains such as Regulation (EU, Euratom) 2024/2509, eurlex_get_document serves item URIs and finds PDF/A links, and cut select pages and fallback pages report what they left out. Blank and invisible-only required inputs are rejected at parse.

## [0.21.1](changelog/0.21.x/0.21.1.md) — 2026-12-05

Raw UTF-8 CELLAR SPARQL bodies and Virtuoso error classification, joined-case resolution in eurlex_get_cases, unmerged-amendment notices in eurlex_get_document, bif:contains timeout fallback in eurlex_browse_subjects, and case-law and notification-date enrichments in eurlex_get_relations.

## [0.21.0](changelog/0.21.x/0.21.0.md) — 2026-11-17 · ⚠️ Breaking

eurlex_lookup_celex resolves treaty-article citations such as Article 102 TFEU, both document resources read a percent-encoded CELEX, and a request over CELLAR's 8,192-byte limit fails as request_too_large without being sent. Breaking: a typed eurlex_search_documents with no date bound has less room for keyword and author_institution.

## [0.20.3](changelog/0.20.x/0.20.3.md) — 2026-11-14

`eurlex_get_relations` reads a treaty article's incoming edges across all four Lisbon versions, `eurlex_lookup_celex` returns a work's title and every resource type, and `eurlex_get_cases` returns the notices filed under a case number with no judgment. `document_type` adds `COMMUNIC`, `REPORT`, `SWD`, and `AGREE`.

## [0.20.2](changelog/0.20.x/0.20.2.md) — 2026-11-09

Names the CELEX CELLAR holds when a CELEX misses by one numbering convention, accepts input aliases, three-letter language codes and a flexible select, adds eurlex_get_relations related_sectors, and re-sends a stalled lookup once. Dates of effect drop CELLAR's no-date placeholders and flag a date an amending act may have moved.

## [0.20.1](changelog/0.20.x/0.20.1.md) — 2026-11-03

Reports legislative procedure status and the provision behind each date of effect, filters case law by member state, procedure type and outcome, and subject, resolves COM numbers and procedure references, and counts transposition per member state. eurlex_get_relations pages by limit alone, default 10.

## [0.20.0](changelog/0.20.x/0.20.0.md) — 2026-10-26

Publishes the eur-lex-guide Agent Skill over MCP (skills/list and skill:// resources carrying identifier chains, conclusion gates, and CELLAR SPARQL vocabulary) and moves to mcp-ts-core 0.13.18, which ends the 0.13.16 per-request HTTP memory leak and escapes a trailing space-hash in Markdown output.

## [0.19.2](changelog/0.19.x/0.19.2.md) — 2026-10-25

Adds adopts/adopted_by relations, per-edge provisions with an article filter on interpreted_by, ELI and Official Journal facts on documents, and Official Journal reference lookup; content[] output is Markdown-escaped.

## [0.19.1](changelog/0.19.x/0.19.1.md) — 2026-10-22

Whole-row relation paging and explicit source omissions, with national citations and broader search coverage.

## [0.19.0](changelog/0.19.x/0.19.0.md) — 2026-10-14

eurlex_get_relations gains the basis_for, interpreted_by, and interprets relation types and a member_states filter; identifiers pasted as CELEX prefixes, EUR-Lex URLs, and https ELIs resolve; sorted searches page to CELLAR's 10,000-row window; case-law rows, annex selection, and CELLAR error handling are fixed.

## [0.18.2](changelog/0.18.x/0.18.2.md) — 2026-10-07

Moves to mcp-ts-core 0.13.13: tool errors carry a request id, integer and stringified-object arguments are repaired before validation, the Docker image installs dependencies on the build platform, and the linear-time tests measure CPU time.

## [0.18.1](changelog/0.18.x/0.18.1.md) — 2026-09-26 · 🛡️ Security

Caller URIs are checked against the full SPARQL IRI exclusion set before any CELLAR query is built, eurovoc_concept accepts only EuroVoc concept URIs and reads https and upper-case forms as the http form, and a lexical-safety test gates every caller value that reaches generated SPARQL.

## [0.18.0](changelog/0.18.x/0.18.0.md) — 2026-09-25 · ⚠️ Breaking

eurlex_get_cases and eurlex_get_document parse CELLAR's case-law title into formation, referring court, and related fields, and eurlex_get_document adds the ECLI and a heading and operative-part outline for case law. Relation rows carry a date and title, authors use CELLAR's English labels, and document titles follow the served language.

## [0.17.0](changelog/0.17.x/0.17.0.md) — 2026-09-25 · ⚠️ Breaking

eurlex_lookup_celex resolves OJ citations such as Regulation (EU) 2016/679, partial-CELEX keywords and case_number fallbacks are answered from the CELEX full-text index instead of a scan, EuroVoc matches rank exact labels first, and non-SELECT SPARQL forms fail as unsupported_query_form.

## [0.16.1](changelog/0.16.x/0.16.1.md) — 2026-09-25

eurlex_get_document serves Formex XML for acts CELLAR holds only as a zipped package, outlines legacy text/html acts, and caches served bodies so paging an act fetches and converts it once.

## [0.16.0](changelog/0.16.x/0.16.0.md) — 2026-09-25 · ⚠️ Breaking

eurlex_get_document outlines and select read headings in all 24 EU languages, skip the headings of text an amending act quotes, and collapse the preamble's recitals into one entry by default.

## [0.15.0](changelog/0.15.x/0.15.0.md) — 2026-09-25 · ⚠️ Breaking

Consolidations are found through their based-on link and is_superseded describes the text served; a consolidated text reports its base act's metadata, and an act not in force names why.

## [0.14.0](changelog/0.14.x/0.14.0.md) — 2026-09-25 · ⚠️ Breaking

An empty first page from the four paged tools is a result with a notice rather than an error, date-bounded document searches and whole-CELEX keywords no longer reach the client timeout, and a cancelled call aborts its SPARQL request.

## [0.13.1](changelog/0.13.x/0.13.1.md) — 2026-09-25

A CELEX held by several CELLAR works resolves to its canonical work on every tool and resource, Advocates General move out of author_institution(s) into advocates_general, search and relation pages are stable across calls, date-bounded case searches page first, and Formex headings keep their quotation marks.

## [0.13.0](changelog/0.13.x/0.13.0.md) — 2026-09-25

ECLI lookup and output for case law, case_number and court filters that reach every primary record filed under them, member-state codes on transposition rows, and CELEX lookups through a typed exact triple instead of a STR() scan.

## [0.12.2](changelog/0.12.x/0.12.2.md) — 2026-09-20

Fixes single-pass entity decoding, bounded and individually addressable section selection, the in_force filter's negative polarity, and default corrigenda exclusion in search; adds three resource-type labels and syncs to mcp-ts-core 0.13.6.

## [0.12.1](changelog/0.12.x/0.12.1.md) — 2026-09-16

Adopts mcp-ts-core 0.13.2 — an explicit stateless session posture published in the server card, empty or unsubstituted ${…} env vars falling through to defaults — plus a README restructure and a dependency refresh.

## [0.12.0](changelog/0.12.x/0.12.0.md) — 2026-09-09 · ⚠️ Breaking

eurlex_get_document's legal_basis and eurovoc_subjects become labeled objects (breaking), eurlex_lookup_celex resolves resource_type to a label, and a timed-out SPARQL query fails once instead of retrying four times.

## [0.11.0](changelog/0.11.x/0.11.0.md) — 2026-09-09

Proven pagination continuation across every paged tool, a national_transposition relation type, and calendar-validated date ranges.

## [0.10.0](changelog/0.10.x/0.10.0.md) — 2026-08-30 · ⚠️ Breaking

Document retrieval now uses capped full-content windows with explicit paged continuation.

## [0.9.10](changelog/0.9.x/0.9.10.md) — 2026-08-30

eurlex_search_documents now maps each public document category to the exact CELLAR authority family and only admits consolidated texts through the selected basic act, with labels/docs covering the newly returned variants

## [0.9.9](changelog/0.9.x/0.9.9.md) — 2026-08-22

eurlex_get_document adds continuation guidance for paged bodies; mcp-ts-core 0.12.3 brings MCP 2026-07-28, strict tool inputs, structured error envelopes, explicit stateless HTTP, and refreshed tooling

## [0.9.8](changelog/0.9.x/0.9.8.md) — 2026-07-16

eurlex_query_sparql's maxSparqlResults ceiling now bounds the outermost query result instead of the first LIMIT in the text, so a subselect no longer leaves the outer query uncapped or gets the caller's own inner LIMIT silently rewritten

## [0.9.7](changelog/0.9.x/0.9.7.md) — 2026-07-16

eurlex_search_documents and eurlex_get_cases echo their effective include_consolidated / include_derivative defaults in query_echo and content[]; standalone corrigenda are now explicitly excluded from primary-only case-law results

## [0.9.6](changelog/0.9.x/0.9.6.md) — 2026-07-16 · 🛡️ Security

Caller-supplied SPARQL literals and IRIs across every tool and resource now route through shared escaping and validation, closing the paths that leaked raw Virtuoso compiler errors; eurlex_query_sparql discloses when the result cap fired and renders full SPARQL terms in text output

## [0.9.5](changelog/0.9.x/0.9.5.md) — 2026-07-09

eurlex_browse_subjects gains offset pagination over distinct, alphabetically-ordered EuroVoc concepts; eurlex_query_sparql text output renders every returned row; framework ^0.10.14 plus a supply-chain and packaging refresh

## [0.9.4](changelog/0.9.x/0.9.4.md) — 2026-07-04

eurlex_browse_subjects accepts case-insensitive language codes; eurlex_get_document documents format-specific offsets and clarifies is_superseded does not mean repealed

## [0.9.3](changelog/0.9.x/0.9.3.md) — 2026-07-04

eurlex_get_cases excludes derivative case-law records from default search via new include_derivative option; eurlex_get_relations fixes false consolidated_version truncation and adds requested/empty relation-type fields

## [0.9.2](changelog/0.9.x/0.9.2.md) — 2026-07-03

Tool, resource, and prompt descriptions rewritten as concise single strings; the multi-line string-concatenation pattern dropped across the definitions and the server instructions block (now a template literal) — description text only, no schema or behavior change

## [0.9.1](changelog/0.9.x/0.9.1.md) — 2026-07-03

Tool/resource descriptions lead with capability, with cross-tool workflow guidance moved to server instructions; eurlex_comparative_analysis merges an overlapping focus into its existing axis instead of duplicating it

## [0.9.0](changelog/0.9.x/0.9.0.md) — 2026-07-03 · ⚠️ Breaking

eurlex_get_relations gains offset/limit paging, truncation disclosure, and newest-first citation ordering; eurlex_document_resource resolves authority labels and adds author_institutions; eurlex_get_document renders the full EuroVoc list; cdm-labels fixes transposed regulation-type keys

## [0.8.2](changelog/0.8.x/0.8.2.md) — 2026-07-03

eurlex_get_cases case_type filtering now tests CDM resource-type instead of a CELEX substring, case titles are parsed into structured parties/subject_matter/case_reference fields, and the parser handles CELLAR's plural joined-case reference form

## [0.8.1](changelog/0.8.x/0.8.1.md) — 2026-07-03

sparql_error responses now carry their declared recovery hint, eurlex_search_documents/eurlex_get_cases/eurlex_browse_subjects disclose capped-list truncation, and reader-/config-specific phrasing is trimmed from two tool descriptions

## [0.8.0](changelog/0.8.x/0.8.0.md) — 2026-07-03

eurlex_search_documents gains include_consolidated/is_consolidated to surface consolidated texts, and both search tools reject or ignore whitespace-only keywords instead of running an unbounded corpus scan

## [0.7.0](changelog/0.7.x/0.7.0.md) — 2026-07-03

eurlex_get_document accepts CELLAR work URIs, surfaces every co-legislating author institution instead of just the first, and flags base acts with a newer consolidated version via is_superseded/current_consolidated_celex, with an opt-in resolve=current_consolidated to serve it directly

## [0.6.0](changelog/0.6.x/0.6.0.md) — 2026-07-03

eurlex_get_relations gains repeals/repealed_by/implicitly_repeals/implicitly_repealed_by relation types, and consolidated_version now filters out CELEX-less and cross-act rows so the list holds only genuine consolidations of the requested act

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-07-01

eurlex_get_document gains outline mode and structural section selectors (reach Article 17 by number, not character offset), and assembles multi-part Formex 4 so the xml format returns the full act for multi-part OJ acts such as the GDPR

## [0.4.2](changelog/0.4.x/0.4.2.md) — 2026-06-30

eurlex_search_documents and eurlex_get_cases now match keywords via the CELLAR full-text index instead of a corpus-wide title scan (broad queries no longer risk the query timeout), and collapse distinct works that share one CELEX so a page of N returns N distinct results

## [0.4.1](changelog/0.4.x/0.4.1.md) — 2026-06-30

Four result-interpretation bug fixes: eurlex_get_relations amended_by/consolidated_version resolve (were zero-triple CDM predicates), eurlex_get_document in_force parses xsd:boolean 1/0, eurlex_lookup_celex returns found:false instead of throwing, eurlex_query_sparql reports SELECT variables on empty result sets

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-06-30 · 🛡️ Security

eurlex_get_document adds an opt-in markdown format — server-side HTML→Markdown of the act body with GFM data tables — and bumps @cyanheads/mcp-ts-core to ^0.10.10, refreshing the lockfile to clear transitive advisories in hono, js-yaml, and esbuild

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-06-30

eurlex_get_document re-sources act text from the EU Publications Office CELLAR resolver and refuses AWS WAF bot-challenge stubs (previously surfaced as content); adds content_mode/offset/limit body pagination with content_* navigation fields and removes the 8,000-char text cut

## [0.2.1](changelog/0.2.x/0.2.1.md) — 2026-06-30

eurlex_search_documents and eurlex_get_cases return one row per work, so multi-resource-type works (corrigenda) no longer duplicate or miscount LIMIT/total; constrained optional filters now accept empty string from form-based clients

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-06-30

eurlex_get_document accepts eli_uri and eurlex_get_relations accepts work_uri as functional identifier alternatives (exactly one of the pair required); eurlex_browse_subjects restricts results to EuroVoc concepts so every concept_uri is usable as an eurovoc_concept filter

## [0.1.8](changelog/0.1.x/0.1.8.md) — 2026-06-30

eurlex_lookup_celex now resolves ELI URIs via an exact cdm:resource_legal_eli match, with bare work-level ELIs retrying once with /oj; the never-functional oj identifier_type is removed

## [0.1.7](changelog/0.1.x/0.1.7.md) — 2026-06-30

eurlex_search_documents author_institution now constrains results via a required skos:prefLabel/bif:contains filter, and eurlex_get_document plus the document resource return English titles through the expression-level CELLAR traversal

## [0.1.6](changelog/0.1.x/0.1.6.md) — 2026-06-30

eurlex_query_sparql enforces its read-only contract (non-SELECT queries rejected locally) and honors the previously-ignored timeout_hint parameter

## [0.1.5](changelog/0.1.x/0.1.5.md) — 2026-06-20

Framework upgrade to mcp-ts-core ^0.10.9 (ctx.content media collector, sharper Canvas SQL-gate errors, fresh-scaffold devcheck guards), new dependency-specifier devcheck step, plugin-manifest lint, re-synced skills + scripts

## [0.1.4](changelog/0.1.x/0.1.4.md) — 2026-06-11

Framework upgrade to mcp-ts-core ^0.10.6, server identity pair, SPARQL errors reclassified to ValidationError, bundle cleaner, Dockerfile hardening

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-06-06

Keyword title search, case number resolution, filter echo, and human-readable type labels across CELLAR tools

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-06-06

Public hosted endpoint — server.json remotes + README hosted instance docs

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-06-05 · 🛡️ Security

Initial public release — 7 tools, 2 resources, 1 prompt over CELLAR SPARQL + EUR-Lex content API; SPARQL-injection hardening across all user-controlled inputs
