<div align="center">
  <h1>@cyanheads/eur-lex-mcp-server</h1>
  <p><b>Search EU legislation, CJEU case law, and treaties; traverse the CELLAR relationship graph; resolve EuroVoc concepts via MCP. STDIO or Streamable HTTP.</b>
  <div>7 Tools • 2 Resources • 1 Prompt</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.21.13-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/eur-lex-mcp-server) [![MCP Server](https://img.shields.io/badge/MCP%20Server-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/eur-lex-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/eur-lex-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/eur-lex-mcp-server/releases/latest/download/eur-lex-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22eur-lex-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Feur-lex-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://eur-lex.caseyjhand.com/mcp](https://eur-lex.caseyjhand.com/mcp)

</div>

---

## Overview

EU legislation, CJEU case law, and treaties from EUR-Lex. Search documents and case law, fetch full text, resolve citations, trace how acts amend and cite each other, and browse the EuroVoc subject thesaurus.

### Tools

| Tool | Description |
|:-----|:------------|
| `eurlex_search_documents` | Search EU legislation, treaties, international agreements, preparatory acts, and Commission communications, reports, and staff working documents by type, document date, first publication, dates of effect, deadlines, end dates, EuroVoc subject, author institution, and in-force status |
| `eurlex_get_document` | Find passages in a document or fetch metadata (including ELI, Official Journal reference, dates of effect, deadlines, summaries, the legislative procedures an act belongs to with status and dated steps, the corrigenda correcting it, and the rulings that annulled it or declared it invalid) and full text (HTML, Markdown, Formex4 XML or extracted PDF text) for an act or case by CELEX, ELI, or work URI, with a section outline of either |
| `eurlex_lookup_celex` | Resolve a national court file number, CELEX number, ELI URI, ECLI, OJ citation (`Regulation (EU) 2016/679`, `Regulation (EU, Euratom) 2024/2509`, `Recommendation 2003/361/EC`, `Definitive adoption (EU, Euratom) 2018/251`), Official Journal reference (`OJ L 119, 4.5.2016, p. 1`), Commission document number (`COM(2021) 206 final`), procedure reference (`2021/0106(COD)`), or treaty-article citation (`Article 102 TFEU`) to its canonical CELLAR work; reports whether the act is in force where CELLAR flags it |
| `eurlex_get_cases` | Search CJEU and General Court case law by case number, court, case type, member state, procedure type and outcome, subject, and date range |
| `eurlex_get_relations` | Traverse the CELLAR relationship graph — amendments, repeals, consolidations, legal basis and the works adopted under it, the proposal an act adopts, proposed amendments, procedure documents, cases brought about an act, interpreting rulings (by article), rulings on annulment, validity, invalidity and dismissed challenges, corrigenda, citations, transpositions |
| `eurlex_browse_subjects` | Search the EuroVoc thesaurus to resolve terms to concept URIs for legislation searches (CJEU rulings carry no EuroVoc concept; search them by `subject` in `eurlex_get_cases`) |
| `eurlex_query_sparql` | Run a raw, read-only SPARQL SELECT against the CELLAR endpoint |

### Resources

| Resource | Description |
|:---|:---|
| `eurlex://document/{celexNumber}` | Metadata snapshot for a CELLAR work |
| `eurlex://document/{celexNumber}/relations` | One-hop relationship summary for a CELLAR work |

All resource data is also reachable via tools.

### Prompts

| Prompt | Description |
|:---|:---|
| `eurlex_comparative_analysis` | Frame a comparative EU/US legal analysis for a policy domain |

### Skills

| Skill | Description |
|:---|:---|
| `eur-lex-guide` | For agents calling the tools: where each CELEX, ELI, ECLI, and case-number form comes from, the checks to run before concluding an act is in force, repealed, uninterpreted, or final, and a CELLAR SPARQL and CDM reference for `eurlex_query_sparql` |

The skill is in `skills/`. Plugin installs, the `.mcpb` bundle, the npm package, and the Docker image include it, and the server serves it to MCP clients through the Skills extension (`skills/list`, `skill://` resources).

---

## Capability reference

For an empty page at a positive `offset`, retry from zero. No matching rows on that page tells you nothing about earlier pages. Check `notice` for partial metadata when CELLAR replicas disagree about a work, a case-law copy or a procedure.

### `eurlex_search_documents` <sub>tool</sub>

- At least one filter: `keyword` (English titles, plus CELEX numbers or fragments such as `2016R0679`; a fragment opening with letters followed by punctuation, such as `R(01)`, scans every CELEX and can take tens of seconds; no body search), `document_type` (`REG`, `DIR`, `DEC`, `TREATY` for the Treaties with their annexed protocols and declarations, `JUDG`, `OPIN_AG`, `PROP`, `REC`, `COMMUNIC`, `REPORT`, `SWD`, `AGREE`), `date_from`/`date_to`, `published_from`/`published_to`, `effective_from`/`effective_to`, `eurovoc_concept` (from `eurlex_browse_subjects`), `author_institution`, or `in_force` (`true`/`false`; `false` covers repealed, expired, and not-yet-in-force acts)
- Use `date_from` and `date_to` for the document date. Either `published_from` or `published_to` selects works by first Official Journal publication and returns `publication_date`. Publication searches exclude works without a recorded publication date. Reprints keep their original date.
- Use `effective_from` or `effective_to` with `effective_type` set to `effect` (default, including application), `transposition`, `deadline` or `ends`. Each row lists its distinct matching `effective_dates`. An act can have several dates. `ends` excludes partial ends and terms of office. Check the amending acts when a date may have moved.
- All three ranges are inclusive (YYYY-MM-DD) and can be combined. Effective dates take priority for sorting, earliest match first, then CELEX. Otherwise the newest publication date comes first for publication searches, the newest document date for other searches.
- `eurovoc_concept` matches that exact concept; `include_narrower` (default `false`; needs `eurovoc_concept`) adds every concept below it
- Rows flag `is_consolidated` and `is_corrigendum`. CELLAR's `CORRIGENDUM` resource type determines the latter. The CELEX suffix alone can be misleading. Set `include_corrigenda` to include corrigenda. For document-type or effective-date searches, set `include_consolidated` to include consolidated texts.
- Page with `offset` and `limit` (up to 100, with larger requests reported in `limit_clamp`). At row 10,000 the page omits `next_offset`. Follow the date-window guidance in `notice` and deduplicate by CELEX where the windows overlap.
- Rows carry `in_force` where CELLAR records it (a consolidated text's is its base act's); absent does not mean false. For an act in force, `end_of_validity` gives its latest recorded future end where available. Rows also carry optional `procedures: [{ reference, status? }]` when CELLAR links the work (or a consolidated text's base act) to an interinstitutional procedure (sector-6 case law carries none; best-effort — when CELLAR does not answer, rows return without it and `notice` says so; `eurlex_get_document` still supplies `withdrawal_date` and `adopted_acts`)
- `legal_basis` lists distinct CELEX numbers in sorted order, with a work URI for each basis without a CELEX. Consolidated texts use the base act. Check `notice` for an incomplete record or an unavailable lookup.
- Without `include_narrower`, the `notice` of a `eurovoc_concept` search says how many narrower concepts were left out, or that CELLAR did not say in time
- For `REG`, `DIR`, `DEC` or an unspecified type with no document or publication upper bound older than 30 days, `notice` can flag recent loading gaps. The count covers all secondary legislation modified in the last 30 days on the answering CELLAR server that lacks a CELEX. Those works cannot appear in search. Their relevance to your filters is unknown. Retry later, even on an empty page.
- Even with a loading warning, an empty first page suggests how to broaden the search and an empty later page suggests `offset: 0`. If you drop `eurovoc_concept`, omit `include_narrower` too. For `eurovoc_concept` with `document_type` `JUDG` or `OPIN_AG`, the notice points to `eurlex_get_cases` `subject` because CELLAR indexes no Court of Justice or General Court ruling by EuroVoc concept.
- The tool reports these errors — `no_filters`, `narrower_without_concept` (`include_narrower` with no `eurovoc_concept`), `invalid_date_range`, `effective_type_without_range` (`effective_type` without either effective bound), `invalid_author_institution` and `invalid_keyword` (no letters or digits), `invalid_search_phrase` (CELLAR refused a phrase in `keyword` or `author_institution`), `offset_past_window` (`offset` 10,000 or more), `request_too_large` (the query is over CELLAR's 8,192-byte request limit: shorten `keyword`, or give a partial CELEX that opens with type letters more of its number, `R0679` rather than `R0`), `sparql_error`, `sparql_timeout`, `sparql_unavailable` (CELLAR outage, network failure, non-JSON body, or empty HTTP 202 throttle)
- `author_institution` matches English authority labels and national-court names returned by `eurlex_get_document`, such as `European Parliament` or `Supremo Tribunal de Justiça`, with or without date bounds; case is ignored, but accents must match the label
- For a national court decision (sector 8), rows can include `countries`, `ecli` and the recorded work title when the English expression lacks one. The title keyword still searches English expressions.
- Title matching ignores case. A `keyword` holding an accented Latin letter also matches the unaccented spellings in titles (marks dropped; `ß` as `ss`, `æ` as `ae`, `œ` as `oe`, `ø` as `o` or `oe`, `ł` as `l`, `đ` as `d`, `ħ` as `h`; `ä`, `ö`, `ü`, `å` as `ae`, `oe`, `ue`, `aa`), so `Møller` reaches `Moller` and `Moeller`; a single word of three letters or fewer, an expression over 2,048 bytes, and spellings that would take the search past CELLAR's 8,192-byte request limit are matched as typed. An unaccented `keyword` matches unaccented titles only, so an empty page names the accented retry

---

### `eurlex_get_document` <sub>tool</sub>

- Exactly one of `celex_number`, `eli_uri`, or `work_uri` (pasted forms such as a `CELEX:` prefix or EUR-Lex URL are accepted; a `work_uri` naming an expression, manifestation, or item, or an `owl:sameAs` alias of a work or of one of those (`…/resource/eli/…`, `…/resource/oj/JOL_…` and the act-by-act `L_…`, `…/resource/ecli/…`, `…/resource/uriserv/…`, `…/resource/comnat/…`, `…/resource/immc/…`, `…/resource/consolidation/…`, `…/resource/celex/{CELEX}.ENG`), is served as its work, with a `notice`; an alias CELLAR records for a copy or a second work of an act, such as `…/resource/celex/62022TJ0181_1` or `…_EXT`, is served from the work its CELEX resolves to); body as `html` (default), `markdown`, or `xml` (Formex4) in any of the 24 EUR-Lex languages, falling back to English. Case law also carries `ecli`, `formation`, `referring_court`, `subject_matter`, and `case_reference`, plus `countries`, `procedure_types`, `subjects`, `procedure_languages`, `appeals` (the case numbers of the appeals brought against it), `declared_void_by` (the rulings that set it aside or annulled it), and `confirmed_by` (the rulings that dismissed an appeal or action against it) where CELLAR records them, as `eurlex_get_cases` rows carry them (`declared_void_by` and `confirmed_by` as CELEX numbers, else the ruling's work URI; CELLAR can record both on one ruling); a consolidated text reports its base act as `base_act_celex`
- Follow a `legislation_summaries` entry’s `work_uri` to read a plain-language EUR-Lex summary in HTML or Markdown. Summaries have no CELEX, so check for `celex_number` before using it. The notice identifies the covered acts and flags obsolete summaries fetched directly. Only current summaries appear on the act or its consolidation.
- `content_mode` `"paged"` (default), `"full"`, or `"metadata_only"`, capped at 100,000 UTF-16 code units per call (a larger `limit` is reported in `limit_clamp`) with `content_chars_total`/`has_more` to page on. Resume at `content_offset + content_chars_returned`. A page keeps surrogate pairs whole, even if a single character needs two units at `limit: 1`. `outline: true` lists headings with offsets across `html`, `markdown`, and `xml` (annexes included), omitting quoted headings and consolidated Formex `DELETED` spans. `select` accepts an object with any of its seven keys (`articles`, `chapters`, `recitals`, `annexes`, `headings`, `operative_part`, `paragraphs`), a section-name string (`"Article 21 bis"`), or a list of section names (`["Article 1", "Article 5"]`); unknown or colliding keys are rejected naming the accepted keys (with `outline: true` guidance for `section`/`sections`), and a blank `select` object falls through to a normal page. Legislation selectors match neutral (`21a`, `325az`) or printed (`21 bis`, `21.o-A`, `21 a`, `1 BIS`) numbers and lettered divisions (`5A`, `2A`, `IIIA`, `1BIS`) across all three formats; when a number matches several headings of its kind, the first is returned and `notice` reports the total count plus up to 5 other matches by title and offset, and any consolidated Formex window or selection overlapping a `DELETED` span discloses the deleting act(s) in `notice`. When the 100,000-unit cap cuts joined sections, `selection.sections_in_content` counts the `selected_sections` entries `content` holds. For judgments, orders, and AG opinions, `outline: true` lists section headings and any operative part, `select.operative_part: true` returns the ruling alone, and `select.paragraphs` returns comma-separated paragraph numbers and ascending ranges (e.g. `"14-16,85"`, capped at 500) across HTML, Markdown, and Formex XML (`outline` stays heading-level; `structure_detected` reflects paragraphs on heading-less opinions)
- Complete document metadata and the chosen consolidation can be reused for up to five minutes in the same process. Changing language, selected work, resolution mode or event detail starts a separate read. The server retries incomplete metadata on the next call.
- To search one body use `find` with a word or phrase. Matches ignore case and accents, normalize dashes, quotes and whitespace, and can span inline markup. Each hit in `matches` gives its UTF-16 `offset`, an `excerpt` and, when known, its `section`. `matches_total` counts the whole rendition. `max_matches` defaults to 20 and clamps to 100. When `has_more` is true, keep the same version, language and format and pass the last hit’s offset plus one.
- Blank `find` is unset. Include at least one letter or digit (`invalid_find`). Omit `outline`, `select` or `metadata_only` (`conflicting_find`). An unavailable body has no match count.
- HTML and Markdown outlines and selections distinguish the preamble from a proposal’s explanatory memorandum. They recognize articles whose number and title share a paragraph and recitals before a Sole Article.
- Keep each kind in its own selector field. Use `{"articles":"6(2)","annexes":"III"}` for Article 6(2) and Annex III. A conflicting label goes in `selection.missed`, including a range with a conflicting endpoint. Other items still match.
- Exact section numbers take precedence. `"Arts. 5–7 and 9"` selects a range and a separate article. A pinpoint (`"Article 6(1)(f)"`, `"Article 6(1), points (a) and (f)"`, `"Chapter III, Section 2"`, `"Annex III, point 4"`) returns the whole enclosing article, chapter, recital or annex with a notice. A range takes in the provisions inserted between its ends (`"4-6"` includes 5a). Range expansion shares a 500-entry budget. On guidelines, recommendations and communications with marked headings, use `outline` and `select.headings` in HTML or Markdown. A recommendation's recitals are listed beside its headings. `select.paragraphs` also works where the text has a single consecutive run of numbered paragraph cells starting at 1. Truncated rulings suggest paragraphs only if the served representation has selectable anchors.
- `is_superseded` flags a newer consolidated version (`current_consolidated_celex`, `consolidated_as_of`), and `resolve: "current_consolidated"` serves it. When a URI points to a resource of the base act, the notice distinguishes its owner from the consolidation served. Serving the current consolidated version emits a `notice` for later unmerged amending acts (in force or pending). `in_force: false` comes with `repealed_by`, `end_of_validity`, `entry_into_force`, `declared_void_by`, or `declared_invalid_by` where CELLAR records one. `declared_void_by` and `declared_invalid_by` list the rulings that annulled an act or declared it invalid (a consolidated text reports its base act's), optional `declared_void_by_set_aside` (`[{ ruling, set_aside_by }]`) pairs any annulling ruling with the appellate ruling(s) that set it aside (also inherited by consolidated texts), and the `notice` names each with the provisions CELLAR records and any appellate set-asides. An act can carry them while `in_force` is `true`, and `end_of_validity` can equal the entry into force when a ruling voided it. A `celex_number` no work holds but CELLAR holds one numbering convention away (a consolidated CELEX with no date or a date no version carries, a `(nn)` suffix missing or extra, a number not zero-padded to four digits, or to three for a Lisbon treaty article, `12016E35` for `12016E035`) fails `not_found` naming each held CELEX in the message and in `data.held_celex`, or with `resolve: "current_consolidated"` serves the current version of the one act whose versions carry the number. Typed errors: `invalid_identifier_args`, `not_found`, `content_challenge` (a WAF bot-challenge or empty HTTP 202 throttle in place of text), `request_too_large` (an identifier thousands of characters long), `sparql_error`, `sparql_timeout`, `sparql_unavailable` (CELLAR outage, network failure, non-JSON body, or empty HTTP 202 throttle)
- Citation facts, each absent when CELLAR records none: `eli` (a consolidated text keeps its own point-in-time ELI); `oj_reference`, the Official Journal reference (`OJ L 119, 4.5.2016, p. 1–88`; no series letter before 1968, a class letter as in `OJ L 42I`, `OJ L, 2024/1689, 12.7.2024` for act-by-act publication), with pages from the English edition or, before 1973, the original-language editions, and the earliest issue for a reprinted act; `dates_of_effect`, every recorded date (not CELLAR's `1001-01-01` and `1002-02-02` for an unknown one, which `transposition_deadlines` and `end_of_validity` omit too) as `{ date, type?, provision? }` with `type` one of `entry_into_force`, `application`, `partial_application`, `provisional_application`, `takes_effect`, `takes_partial_effect` (an act applying in stages lists its general date of application as `application` and each date covering only some provisions as `partial_application`) and `provision` the clause that sets the date, numbered as CELLAR records it (`Article 113(a)`, `Article 93.1`); and `transposition_deadlines` for a directive. `entry_into_force` keeps its meaning of an entry still ahead on a not-in-force act. CELLAR can lag an amending act that moves a date, so when an amending act changed an article setting a date in `dates_of_effect` or `deadlines`, a `notice` names that act (CELEX) and the article and says to confirm the date in `current_consolidated_celex` or, for an amendment that version does not merge yet, in the amending act; the list itself is unchanged, and a read that finds no such act carries no notice. A consolidated text reports its base act's `oj_reference`, `dates_of_effect`, and `transposition_deadlines`
- `deadlines` lists dates and any recorded provisions, one entry per clause. A consolidated text uses its base act. Read the provision to identify the obligation. The AI Act’s 2028-08-02 entries point to Article 112(2), (5), (6) and (7).
- `end_dates` lists recorded ends with their type and, where available, the related act or provision. A partial end or term of office can leave the rest of the act in force. A linked date depends on another act. Check `end_of_validity` and `notice` for the latest qualifying future end on an act still in force. Consolidations inherit their base act’s dates.
- `procedures` lists the interinstitutional procedures an act belongs to, reached from a proposal or from the act a procedure adopted, each as `{ reference, status?, withdrawal_date?, adopted_acts?, latest_events?, events? }`: `reference` in its cited form (`2021/0106(COD)`, which `eurlex_lookup_celex` resolves), `status` one of `adopted`, `withdrawn`, `pending`, `not_adopted` from the flag CELLAR sets (absent when it sets none or several, so a missing `adopted_by` edge or status never means pending), `withdrawal_date` on a procedure flagged withdrawn, and `adopted_acts` the CELEX numbers it produced. A consolidated text reports its base act's; case law belongs to none
- `latest_events` includes every step on a procedure’s latest recorded day. Set `include_procedure_events: true` for the full `events` timeline in date order, including in metadata-only mode. Steps can name several institutions and documents. Document references are CELEX numbers or work URIs. Check `notice` for gaps before drawing conclusions from missing steps.
- `corrigenda` lists the corrigenda correcting the work served as `[{ celex_number, date?, languages }]`, sorted by CELEX, `languages` being the language versions each corrects as the codes `language` takes (a code outside the 24 EUR-Lex languages is dropped, so `[]` names none of the 24), and the `notice` names those correcting the language served (the language requested when no body is served, under `content_mode: "metadata_only"` or on a body miss). Absent when CELLAR records none, for a consolidated text, which no corrigendum corrects, and for case law, whose rectification orders are `corrected_by` rows of `eurlex_get_relations`; a read CELLAR does not answer leaves it out, and the `notice` says so. A corrigendum CELLAR links to the act by its CELEX alone is not listed: `eurlex_search_documents` with `include_corrigenda` finds it
- A `notice` can name amending acts, repealers or corrigenda by work URI when CELLAR lacks both the CELEX and document date. Retry before concluding which changes apply.
- On a `no_representation` miss, `available_languages` lists known expressions when CELLAR answers. An expression can lack a digital file. Check the reported formats for each language tried before switching formats.
- When HTML and Formex are absent, HTML and Markdown requests can return extracted PDF text (`content_format: "text"`, `content_source: "pdf"`). Page it like other text. Check the linked PDF for tables, columns and scanned characters. A textless or unreadable part prevents extraction of the whole document. PDF text has no structural selectors. A copy can have a PDF at its CELLAR work address even when the CELEX address fails. Files over the 25 MiB extraction limit retain their verified links.
- Available bodies may carry `content_omissions: { tables, images? }`: missing-table markers in legacy HTML/Markdown, and embedded images (formulas, figures) a Markdown body marks in place, such as `[Formula: image not shown]`, both counted across the full source, including outside the returned window. Paging cannot recover them. `alternative_representations` lists PDF streams advertised for the served work and language when discovery succeeds; XML availability remains independent. Metadata-only calls do not inspect source omissions
- National implementing measures carry sparse `national_measure` citation fields: `journal`, `number`, `pages`, `publication_date`, and `notification_date`, including metadata-only calls. Numbers and pages retain their source spelling; publication, notification, and document dates are distinct, and each is omitted where CELLAR records its `1001-01-01` placeholder for an unknown date. When the body is unavailable, use the gazette citation to retrieve it; no national-portal URL is inferred, and notification does not prove complete transposition
- National court decisions use the requested title where available, then English, then the recorded work title. `countries` and `ecli` appear where known.

---

### `eurlex_lookup_celex` <sub>tool</sub>

- A CELEX number, ELI URI, ECLI, or OJ citation naming its act type and year (`Regulation (EU) 2016/679`, `Directive 95/46/EC`, `Recommendation 2003/361/EC`, optionally followed by its parenthesized OJ reference, `Directive 95/46/EC (OJ L 281, 23.11.1995, p. 31)`, or by the period ending a sentence). An act adopted under several Treaties names up to four of the domains EU, EC, EEC, Euratom, CFSP, JHA, and ECSC, comma-joined, before or after the numbers (`Regulation (EU, Euratom) 2024/2509`, `Decision 2014/335/EU, Euratom`). `No` before the numbers means number/year, otherwise year/number, unless that order puts a number naming no year from 1951 through next year in the year slot (one or three digits never name one) while the other number names one. In that case the two swap and the `notice` says so (`Regulation (EU) No 2019/2088` → `32019R2088`, `Regulation (EC) 1/2003` → `32003R0001`). Pasted forms (a `CELEX:` prefix, a EUR-Lex page URL, an ELI with or without scheme or language segment) are normalized and echoed in `celex_number`. A citation without its act type (`95/46/EC`) or year (`Regulation No 17`) is not parsed
- Recommendations resolve to sector-3 type `H` (`Commission Recommendation 2003/361/EC` → `32003H0361`, including multi-domain citations such as `Council Recommendation 75/436/Euratom, ECSC, EEC` → `31975H0436`), except sole-ECSC Recommendations which resolve to `K` (`Commission Recommendation No 3018/79/ECSC` → `31979K3018`); a year-first sole-ECSC Recommendation falls back to `H` (`91/141/ECSC` → `31991H0141`)
- Check the `title` when Decisions share a year and number. `Decision 2014/556/EU` resolves to the discharge Decision `32014B0556` while `Decision No 556/2014/EU` names `32014D0556`. A year-first citation can select `B` when the two English titles establish opposite numbering orders, or when the usual Decision candidates are absent (`Decision (EU, Euratom) 2017/1615` → `32017B1615`)
- A number-first ECSC Decision prefers `S` (`Decision No 3632/93/ECSC`, `Commission Decision 2514/76/ECSC`). A `D` can stand in only if its English title opens with the matching number-first ECSC citation (`Commission Decision No 1699/2001/ECSC` → `32001D1699`). A year-first Decision naming ECSC alone tries `D` before `S`
- Under `auto`, numbered budgets and amending budgets resolve directly to `B`. Both `Definitive adoption (EU, Euratom) 2018/251` and older forms such as `82/49/ECSC, EEC, Euratom: Final Adoption` use the year in the citation
- An Official Journal reference resolves to the act starting on the cited page: issue, publication date, and first page (`OJ L 281, 23.11.1995, p. 31`, also `of 23.11.1995`, a page range, a class letter as in `OJ L 42I`, `OJ C`, and before 1968 the series-less `OJ 13, 21.2.1962, p. 204/62`); the year-first `OJ 1995 L 281, p. 31`, `OJ 1995 L 281/31`, and `[1995] OJ L281/31`; and act-by-act `OJ L, 2024/1689, 12.7.2024` and `OJ C, C/2024/2664, 29.4.2024`. The spellings EUR-Lex act texts and the Court use read the same: `OJ No L 281`, `O.J. L 281`, a spaced date (`23. 11. 1995`), `pp. 1–88` or `p 31`, and `OJ L 2024/1689` without its comma. A cited date must equal the issue's publication date. Pages are matched on the English edition, or on any language before 1973 when the issue has no English pages. A reference without its year or first page (`OJ L 281`, `OJ L 119/1`) is not parsed. Recognized only under `auto`
- A Commission document number resolves to the work carrying it: `COM(2021) 206 final`, also `COM(2021)206`, `COM/2021/206`, `final/2` for a later version, a two-digit year as 19YY (`COM(90) 314 final`), and SEC, SWD, and JOIN numbers (not `C(…)` decisions). An interinstitutional procedure reference resolves to the act that initiated it: `2021/0106(COD)`, `2021/106 (COD)`, or `2021/0106/COD`; one without its type is not read. Recognized only under `auto`
- A treaty-article citation resolves to that article in the current (2016) consolidated version of the TFEU, the TEU, or the Charter of Fundamental Rights: `Article 102 TFEU` is `12016E102`, `Article 4(3) TEU` is `12016M004`, and `Article 47 of the Charter` is `12016P047`. Accepted forms are `Article`, `Art.`, or `Art`, the abbreviation first (`TFEU Article 102`), paragraph designators dropped, `of` or `of the` before the treaty, the full treaty names, and `Charter`, `CFR`, or `CFREU`, in any case. Several articles (`Articles 101 and 102 TFEU`), text after the treaty, and pre-Lisbon numbering (`Art 82 EC`) are not parsed. An article the treaty lacks returns `found: false` with a `notice` naming the CELEX and the treaty, after one query. Recognized only under `auto`
- `identifier_type` auto-detects the format or sets it; `ambiguous_identifier` fires when auto-detection can't classify the input (including an OJ reference without its year or first page); an `identifier` that is empty or holds no visible character (only whitespace, controls, or format characters such as a zero-width space) is rejected at parse. A case number (`C-131/12`) returns `found: false` with a `notice` pointing to `eurlex_get_cases`
- National court file numbers match exactly, including case and punctuation (`I ZR 186/17`). Under `auto`, EU citations take precedence. Set `identifier_type: "national_file_number"` for a bare number or a form that resembles another identifier. A shared number returns `found: false` with the candidate CELEX numbers in `notice`.
- Returns work URI, confirmed CELEX number, resource type (every type of a work filed under several, such as `Corrigendum, Regulation`), date, English title (national decisions can fall back to the recorded work title), the case's ECLI, national decision countries, and `in_force` and any qualifying future `end_of_validity` where CELLAR flags it (a consolidated text's is its base act's; absent does not mean false); `found: false` with a `notice` for a well-formed identifier that matches no work, for an OJ reference whose date or page matches nothing, for one whose first page starts several acts, for a document number held in several parts or a procedure with several initiating acts (the `notice` names each CELEX), for a procedure with no initiating act (the `notice` names each act it produced, if any), and for a CELEX one numbering convention away from one CELLAR holds, such as a consolidated CELEX with no date, a `(nn)` suffix missing or extra, or a number not zero-padded to four digits, or to three for a Lisbon treaty article (`12016E35` for `12016E035`; the `notice` names each held CELEX)

---

### `eurlex_get_cases` <sub>tool</sub>

- Filters: `case_number` (`C-131/12`, `T-22/20`, `F-12/05`, or a pre-1989 `26/62`; reaches every judgment, order, and AG opinion filed under it plus joined-case judgments, orders, and AG opinions that joined it under another lead case number), `court` (`CJEU` or `GC`), `case_type` (`judgment`, `order`, `ag_opinion`), `keyword` (English titles, plus CELEX numbers or fragments such as `2013CJ0131`), and `date_from`/`date_to`; primary records only unless `include_derivative` adds notices, abstracts, summaries, and corrigenda; a case number searched alone or with its own `court` that has no primary record (pending, or closed by an order published only as a notice) returns its notices instead, with a notice
- Case-law facts CELLAR records: `member_state` (alpha-3 or two-letter code, any case; the referring court's state on a preliminary reference, the defendant on an infringement action, the applicant's state on a direct action), `procedure_type` (`preliminary_ruling`, `annulment`, `staff_case`, `appeal`, `failure_to_fulfil_obligations`, `damages`, `interim_measures`, `appeal_against_penalty`, `failure_to_act`, `arbitration_clause`), `outcome` (`successful`, `unfounded`, `inadmissible`, `decision_unnecessary`; with `procedure_type`, on the same procedure), and `subject` (a phrase matched against the English labels of CELLAR's case-law subject classification, every word required: `"trade mark"` reaches "Trade marks"; `query_echo.subject_labels` names the subjects matched)
- Pages of up to 100 via `offset`/`limit` (a larger `limit` is served at 100 and reported in `limit_clamp`), newest first; each case carries its ECLI where recorded, `countries`, `procedure_types`, `subjects`, `procedure_languages`, `appeals` (case numbers of the appeals against it, each a `case_number` this tool takes), `declared_void_by` and `confirmed_by` (the rulings that set it aside or annulled it, or dismissed an appeal or action against it) where CELLAR records them, plus `formation`, `advocate_general`, `display_title`, `parties`, `referring_court`, `subject_matter`, and `case_reference`, and the raw `title` only when those fields miss part of it. Paging stops at row 10,000: the last page carries no `next_offset` and a `notice` giving the `date_from`/`date_to` window that continues past it
- No match returns an empty page with a `notice` on how to broaden the filters, as does a `subject` matching no label (then no case is searched); typed errors: `invalid_case_number`, `invalid_date_range`, `invalid_keyword` and `invalid_subject` (no letters or digits), `invalid_search_phrase` (CELLAR refused the `keyword` phrase), `offset_past_window` (`offset` 10,000 or more), `request_too_large` (the query is over CELLAR's 8,192-byte request limit: shorten `keyword` or `case_number`, or give a partial CELEX that opens with type letters more of its number, `C0131` rather than `C0`), `sparql_error`, `sparql_timeout`, `sparql_unavailable` (CELLAR outage, network failure, non-JSON body, or empty HTTP 202 throttle)
- `keyword` title matching ignores case and folds accents as in `eurlex_search_documents`: an accented keyword also matches its unaccented spellings (`Österreichische Post` reaches `Osterreichische Post`), an unaccented one matches unaccented titles only, and an empty page names the accented retry
- `case_type: "ag_opinion"` includes Advocate General opinions (`OPIN_AG`) and views (`VIEW_AG`); `resource_type` distinguishes `AG Opinion` from `AG View`

---

### `eurlex_get_relations` <sub>tool</sub>

- Exactly one of `celex_number` or `work_uri`; a `work_uri` naming an expression, manifestation, or item, or an `owl:sameAs` alias of a work or of one of those (`…/resource/eli/…`, `…/resource/oj/JOL_…`, `…/resource/ecli/…`, `…/resource/uriserv/…`, `…/resource/comnat/…`, `…/resource/immc/…`, `…/resource/consolidation/…`, `…/resource/celex/{CELEX}.ENG`), is traversed as its work, with a `notice`, and an alias of a copy or a second work of an act (`…/resource/celex/62022TJ0181_1`, `…_EXT`) as the work its CELEX resolves to. For a bare CELLAR work URI with a single CELEX but no corresponding CELEX alias, the tool checks where that CELEX resolves. If the work changes, `notice` names both URIs. If the extra lookup fails, check the notice before concluding that a relation is absent
- `relation_types` narrows to any of `cites`, `amends`, `amended_by`, `repeals`, `repealed_by`, `implicitly_repeals`, `implicitly_repealed_by`, `legal_basis`, `basis_for`, `interprets`, `interpreted_by`, `consolidated_version`, `national_transposition`, `adopts`, `adopted_by`, `declares_void`, `declared_void_by`, `declares_invalid`, `declared_invalid_by`, `declares_valid`, `declared_valid_by`, `confirms`, `confirmed_by`, `corrects`, `corrected_by`, `lodged_case`, `proposes_to_amend`, `amendment_proposed_by`, `procedure_documents` (omit for all 29). Relations are direct, one hop from the act. `procedure_documents` reaches other works through the procedure they share with it
- `lodged_case` lists notices of cases brought about the act, with `case_actions`, recorded provisions and matching judgments or orders in `rulings`. A match may be an interim order. Missing rulings do not establish that a case is pending.
- `amendment_proposed_by` lists proposals and other works linked to the act, with recorded procedures and full or partial adopters. Follow `proposes_to_amend` in the other direction. The act’s document notice highlights proposals without a recorded outcome.
- Check `notice` before treating an empty `procedure_documents` page as evidence. A dossier can lack its reference. A notice can also name related works missing both CELEX and document date, even outside the page.
- `procedure_documents` returns other works in shared legislative dossiers, with `procedure_references` and the recorded resource type. A work can belong to more than one procedure or lack a CELEX.
- `basis_for` lists the works naming the act among their legal bases; `interpreted_by` lists the CJEU and General Court rulings interpreting it, and `interprets` what a ruling interprets; `adopts` lists the works an act adopts (usually its Commission proposal) and `adopted_by` the act that adopted a work. `declares_void` lists what a ruling annuls or sets aside and `declared_void_by` the rulings that annulled an act or set a ruling aside; `declares_invalid` and `declared_invalid_by` do the same for a preliminary ruling that declares an act invalid; `confirms` lists what a ruling leaves standing by dismissing an action or appeal against it, and `confirmed_by` the rulings that dismissed one against a work; `corrects` lists the act a corrigendum corrects and `corrected_by` the corrigenda correcting an act, for a judgment the orders rectifying it. `member_states` narrows `national_transposition` to named member states (ISO 3166-1 alpha-3 or two-letter codes, echoed as alpha-3); using it without `national_transposition` fails as `member_states_not_applicable`
- `declares_valid` leads from a ruling to the acts it upheld on the grounds examined. `declared_valid_by` follows the reverse direction. Check `provisions` on both validity and invalidity edges. One ruling can reach different conclusions on different provisions, and a later ruling can consider other grounds.
- A first page (`offset` 0) that traverses `national_transposition` carries `transposition_summary`, counted over every measure rather than the page: `by_member_state` lists each member state with measures (`GBR` included) with its measure count, newest `latest_date`, and optional work-level `first_notification` and `last_notification` dates, and `member_states_without_measures` names the states in scope with none — the `member_states` filter, else the 27 current member states. A missing record is not proof of non-transposition. It is absent when no state in scope has a measure; a count CELLAR fails leaves the page without it, named in the `notice`
- A TFEU, TEU, or Charter article (`12016E102`) or whole text (`12016E/TXT`) of any Lisbon version (TFEU and TEU 2008, 2010, 2012, 2016; Charter 2007, 2010, 2012, 2016) reads every incoming type except `national_transposition` across all four versions: one row per related work, with `recorded_against` listing the version CELEX numbers its edge is recorded against. On a `work_uri` call the CELEX identity is resolved for any incoming type and echoed in `celex_number`. An empty first page with no filter notice names the versions it read
- `article` narrows `interpreted_by` to rulings with a recorded provision in one article of the act (`17`, `6a`, `Article 17`, `Art. 17`, any case; blank is omitted; a paragraph, range, or Roman numeral is rejected). It also narrows `lodged_case` to notices with a matching provision. It matches at any depth, ignores leading zeros, and a letter also matches its Latin ordinal (`28c` reaches Article 28 quater); rulings CELLAR records no provision for are left out, and on `offset: 0` a concurrent best-effort count reports the exact number of unannotated interpreting rulings left out in `notice` alongside guidance to drop `article` on `interpreted_by` or query `cites` with `include_citation_paragraphs: true` (the echoed `article` is the normalized form). On a treaty whole text (`12016E/TXT`) it lists that article's rulings in all four versions, every one of them, since CELLAR records no provision on a whole text; on a treaty article CELEX, naming that article filters nothing and naming another article lists no ruling, with a `notice`. With `include_citation_paragraphs: true` it also narrows incoming `cites` rows to the works recorded as citing the article (outgoing `cites` rows are not narrowed), the same treaty rules applying. Using it without `interpreted_by`, `lodged_case` or `cites` with that input fails as `article_not_applicable`
- `include_citation_paragraphs` (default `false`) adds `citations` to `cites` rows: the provision or paragraph cited (`cited`) and where the citing work cites it (`citing_paragraphs`), each distinct place once. A lookup CELLAR fails returns the rows without them, named in the `notice`
- `cites` includes national decisions linked by legal basis or a recorded CELEX reference, in both directions. Use `related_sectors: ["8"]` on an EU act or ruling. A recorded range matches either named endpoint. A reference alone says nothing about the outcome.
- `related_sectors` keeps, in every requested type, the related works whose CELEX opens with one of the listed sectors: `0` consolidated texts, `1` treaties, `2` international agreements, `3` legal acts, `4` complementary legislation, `5` preparatory acts, `6` case law, `7` national transposition, `8` national case law, `9` parliamentary questions, `C` OJ C documents, `E` EFTA documents (`c` and `e` are read as `C` and `E`; anything else is rejected). Paging counts matching works only, related works with no CELEX are left out, and the sectors are echoed. Without `7`, `national_transposition` and `transposition_summary` are skipped; `member_states` without `7` fails as `member_states_not_applicable`, and `article` without `6` as `article_not_applicable` unless it narrows `cites` through `include_citation_paragraphs`. A first page names the requested types with no related work in those sectors in the `notice`
- Amendment, repeal, interpretation, adoption, annulment, validity, invalidity, and confirmation rows carry `provisions`, the provisions CELLAR records the edge as targeting, in compact codes (`A17P1LC` is Article 17(1)(c)) or authority-token codes (`AR 43 PA 4`); a row without them records none, which does not mean the edge reaches the whole act. A provisions lookup CELLAR fails returns the rows without them, named in the `notice`
- Paged per relation type and direction via `offset`/`limit` (up to 100, default 10; a larger `limit` is reported in `limit_clamp`), newest first. `limit` is the only page boundary: every type and direction returns up to that many whole rows, titles and provisions included, and `next_offset` is the offset plus the limit served. Each type and direction pages to row 10,000, then a `notice` routes older works to `eurlex_query_sparql` with a ready-to-run query. When you omit `relation_types`, a failed or slow lookup for `declares_valid`, `declared_valid_by`, `lodged_case`, `proposes_to_amend`, `amendment_proposed_by`, or `procedure_documents` leaves the other results available. After a failure or 15 seconds without an answer, `notice` names the missing type and `empty_relation_types` excludes it. A failed lookup for a type you requested explicitly fails the call.
- Each relation carries `relation_type`, `direction` (`outgoing`/`incoming`), `related_work_uri`, and where known `related_celex_number`, `related_date`, `related_title` (English, falling back to the recorded work title on national decisions), `countries` and `ecli` for national decisions, `related_member_state`, the national journal `publication_date`, and work-level `notification_date` on `national_transposition` rows (where no journal date is recorded, `related_date` can be the notification date), `citations` on `cites` rows under `include_citation_paragraphs`, `countries`, `procedure_types` (English `fd_100` labels with the outcome, as `eurlex_get_cases` carries them), `referring_court`, and `case_reference` on sector-6 case-law rows (a failed follow-up leaves the rows without `countries` and `procedure_types`, and the `notice` names both), and `recorded_against` on incoming rows of a treaty article or text; `empty_relation_types` lists the requested types with no rows on the page, whether the act has no such edges, they are paged out, or a filter (`member_states`, `article`, `related_sectors`) matched none of them. For a consolidated text (sector `0`), an empty first page (`offset: 0`) looks up the base act via `cdm:act_consolidated_based_on_resource_legal` and points to it in `notice` (overriding filter/widening notices). Typed errors: `invalid_identifier_args`, `member_states_not_applicable`, `article_not_applicable`, `not_found`, `offset_past_window`, `sparql_error`, `sparql_timeout`, `sparql_unavailable` (CELLAR outage, network failure, non-JSON body, or empty HTTP 202 throttle)

---

### `eurlex_browse_subjects` <sub>tool</sub>

- Search preferred and alternative labels in the requested `language` (default English). The server holds the last four languages’ labels in memory for up to a day. Concurrent searches share a download. If it fails, the next call retries.
- Each row gives the concept URI, preferred label and any recorded code and matching alternative. The page also looks up a broader concept’s URI and label and counts direct narrower concepts. Check `notice` for unavailable hierarchy fields. Page with `offset` and `limit` (up to 50, larger requests reported in `limit_clamp`).
- Exact label matches rank first, then label or word-start matches, then other substring matches, so `"AI"` leads with artificial intelligence
- Matching ignores case and accents (`vie privee` finds `vie privée` in French) and folds dashes (`China-Africa` finds `China–Africa`). A blank or invisible-only keyword is rejected. A miss returns an empty page with guidance.

---

### `eurlex_query_sparql` <sub>tool</sub>

- Read-only SELECT only (update forms and ASK/CONSTRUCT/DESCRIBE are rejected); `cdm:`, `skos:`, and `xsd:` prefixes are auto-injected; optional `timeout_hint` (1000–55000 ms)
- Results capped at `MAX_SPARQL_RESULTS` (default 100); a truncated result's `notice` says to add `ORDER BY` and repeat with a higher `OFFSET`, up to row 10,000. A zero-row result from an untyped string literal gets a `notice` to type it (`^^xsd:string`, `^^xsd:anyURI` for an ELI) or language-tag it. A query whose `LIMIT` precedes a `VALUES` block after its `WHERE` group is sent as written (a `LIMIT` over the cap lowered in place) with a `notice` that CELLAR applied the `LIMIT` before joining the block, so rows can be missing, and to move the block inside the `WHERE` group; when several notices apply, the one `notice` carries each
- Typed errors: `not_read_only` (a SPARQL Update), `unsupported_query_form` (ASK, CONSTRUCT, DESCRIBE, or no SELECT), `sparql_error`, `sparql_timeout`, `sparql_unavailable` (CELLAR outage, network failure, non-JSON body, or empty HTTP 202 throttle), `request_too_large` (the raw UTF-8 `application/sparql-query` request, injected prefixes and `LIMIT` included, is over CELLAR's 8,192 bytes), `trailing_values_without_limit` (a `VALUES` block after the `WHERE` group, after any `ORDER BY`, `GROUP BY`, `HAVING`, or `OFFSET`, and no `LIMIT` of the query's own: the row cap needs a `LIMIT`, CELLAR rejects one after the block and applies one placed before it before joining the block, so the query is refused before it is sent; put the block inside the `WHERE` group)

---

### `eurlex://document/{celexNumber}` <sub>resource</sub>

- Metadata snapshot as `application/json` — resource type, author institution(s) labelled as `eurlex_get_document` labels them, Advocates General (from CELLAR's link, falling back to English title parsing when empty), date, English title (or the national decision’s recorded title), national decision countries and ECLI, in-force flag, `end_dates`, `end_of_validity`, `declared_void_by`, `declared_void_by_set_aside` (`[{ ruling, set_aside_by }]`), and `declared_invalid_by` (the rulings that annulled an act or declared it invalid, and any appellate rulings setting an annulling ruling aside; `eurlex_get_document` names the provisions), `eli`, `oj_reference`, `dates_of_effect`, `deadlines`, `transposition_deadlines`, legal basis, EuroVoc subjects, and `procedures` (the citation fields and latest procedure steps as in `eurlex_get_document`); a consolidated text keeps its own `eli`, adds `base_act_celex`, and reads authors, in-force flag, voiding rulings (and set-asides), `oj_reference`, `dates_of_effect`, `deadlines`, `transposition_deadlines`, legal basis, subjects, and procedures from that act
- When a consolidation is in effect, `current_consolidated_celex` and `consolidated_as_of` identify it. `is_superseded` describes the requested text. The resource keeps that text’s metadata. Check `notice` for an unanswered lookup or partial metadata.
- `celexNumber` comes from `eurlex_search_documents`, `eurlex_get_cases`, or `eurlex_lookup_celex`; a CELEX containing `/` goes with each `/` encoded as `%2F` (`eurlex://document/12016E%2FTXT`)

---

### `eurlex://document/{celexNumber}/relations` <sub>resource</sub>

- One-hop relationship summary over all 29 `eurlex_get_relations` types (`procedure_documents` through the shared procedure, and a `notice` naming a type CELLAR did not return), with no `provisions` or sector-6 case-law follow-up fields, each related work with its `related_date`, `related_title` (English or the national decision’s recorded title), `countries` and `ecli` on national decisions, and (on `national_transposition` rows) `related_member_state`, `publication_date`, and work-level `notification_date` where recorded, capped at 25 per relation type and direction (newest kept); for a consolidated text (sector `0`), includes optional `base_act_celex` from `cdm:act_consolidated_based_on_resource_legal`
- `truncated` plus a `continuation` pointer to `eurlex_get_relations` when more relations exist, its `input` naming the CELEX and `offset` 25 so the tool continues each type and direction where the summary stopped
- A CELEX containing `/` goes with each `/` encoded as `%2F` (`eurlex://document/12016P%2FTXT/relations`)

---

### `eurlex_comparative_analysis` <sub>prompt</sub>

- Arguments: `domain` required; `focus` optional, folded into its matching analysis axis or added as its own section
- Returns a research plan that restates the domain in EU legal vocabulary ("antitrust" → "competition law"), chains `eurlex_browse_subjects` → `eurlex_search_documents` → `eurlex_get_document` → `eurlex_get_relations` → `eurlex_get_cases` (by case-law `subject`) → `eurlex_get_relations` (`interpreted_by` on the key acts, their legal-basis treaty articles, and Articles 101 and 102 TFEU) for the EU side and `courtlistener_search_opinions` for the US side, plus a six-axis analysis framework

---

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

EUR-Lex-specific:

- No API key required — CELLAR SPARQL and the EUR-Lex REST content endpoints are both publicly accessible
- SPARQL is POSTed with CDM prefix declarations built in; server-side LIMIT enforcement (max 100) guards against Virtuoso timeouts
- Act text is fetched via CELLAR content negotiation; HTML passes through as served, multi-part Formex4 XML is assembled into one document, and Markdown is converted server-side, with each table value under its source column (a cell merged down rows is repeated on each, and `←` marks a column merged with the cell to its left) and superscripts and subscripts written as `^` and `_`
- If CELLAR rejects a full-text phrase in `eurlex_search_documents` or `eurlex_get_cases`, `invalid_search_phrase` recommends shortening it or using searchable words. When the diagnostic leaves two possible fields, the hint names both. `eurlex_query_sparql` keeps the underlying `sparql_error`
- Syntax, compile, and sort-window errors fail at once as `sparql_error` (a sort-window error, `SR353`, hints to lower `OFFSET` or narrow the query) and timeouts as `sparql_timeout`, neither retried within the call; a `sparql_timeout` for running out of time is marked retryable, since a later call can finish, and Virtuoso's refusal of a too-costly query is not. A request over CELLAR's 8,192-byte raw UTF-8 `application/sparql-query` limit is refused before it is sent as `request_too_large` (`ValidationError`, not retryable), and a request CELLAR answers with HTTP 403 or 501 is not sent again (`sparql_unavailable`, `ServiceUnavailable`, `status: 403` / `501`, `retryable: false` on 501). Every tool and resource declares `sparql_unavailable` (`ServiceUnavailable`, `thrownBy: 'service'`) for CELLAR outages, network failures, non-JSON bodies, and empty/whitespace HTTP 202 throttles: an empty HTTP 202 fails on attempt 1 with `status: 202`, `retryable: true`, and recovery to wait about a minute (`sparql_unavailable` on SPARQL, `content_challenge` on content including zipped Formex packages and HTTP 300 sibling parts; stateless, no fallback or cache). Gateway pages and other transient failures are retried inside the call's shared query budget (`SPARQL_QUERY_TIMEOUT_MS`), as is a lookup with no complete response after 20 s, sent once more (EuroVoc label downloads, search and relation pages, single-digit type-letter fragment lookups, and `eurlex_query_sparql` queries are sent once), and a retry ladder the budget cuts short reports the last attempt's own failure, or `sparql_timeout` after a stall
- Automatic English fallback when a requested translation is unavailable, with requested/effective language reported

Agent-friendly output:

- EuroVoc prerequisite guidance in server-level instructions — agents are directed to `eurlex_browse_subjects` before concept-filtered searches
- `eurlex_lookup_celex` confirms CELEX/ELI/ECLI existence upfront, preventing downstream errors in document or relation fetches
- `content_status`, `content_unavailability_reason`, and requested/effective language fields distinguish skipped, available, absent, upstream-failed, and incomplete content without string parsing
- Typed `reason` codes on every tool's error contract let agents branch on outcomes programmatically

---

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http eur-lex-mcp-server https://eur-lex.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add eur-lex-mcp-server -- npx -y @cyanheads/eur-lex-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "eur-lex-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/eur-lex-mcp-server"]
    }
  }
}
```

No API key is required. For Docker or a source build, see [Running the server](#running-the-server).

---

## Configuration

All configuration is validated at startup via Zod schemas in `src/config/server-config.ts`.

| Variable | Description | Default |
|:---------|:------------|:--------|
| `CELLAR_SPARQL_ENDPOINT` | CELLAR SPARQL endpoint URL override (e.g., for a local Virtuoso mirror). | `http://publications.europa.eu/webapi/rdf/sparql` |
| `EURLEX_CONTENT_BASE_URL` | EU Publications Office CELLAR content resolver base URL override. | `http://publications.europa.eu` |
| `SPARQL_QUERY_TIMEOUT_MS` | Time in milliseconds (1–2147483647). A call’s SPARQL queries share one budget. Document body requests share a separate budget of the same length from handler entry, including retries, variants, parts and language fallback. PDF extraction can continue after the download deadline. | `55000` |
| `MAX_SPARQL_RESULTS` | Enforced ceiling on LIMIT in all generated SPARQL queries. | `100` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | Port for HTTP server. | `3010` |
| `MCP_AUTH_MODE` | Auth mode: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_SESSION_MODE` | Session handling: `stateful`, `stateless`, or `auto` (`auto` resolves to stateful). | `stateless` |
| `MCP_LOG_LEVEL` | Log level (RFC 5424). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). | `<project-root>/logs` |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log failed tool calls' arguments and result, redacted by key name (free-form values are not), capped at `LOG_TOOL_FAILURE_PAYLOAD_MAX_BYTES` (default `16384`). | `false` |
| `OTEL_ENABLED` | Enable [OpenTelemetry instrumentation](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

---

## Running the server

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/eur-lex-mcp-server.git
  cd eur-lex-mcp-server && bun install
  cp .env.example .env   # optional: every variable has a default
  ```

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http   # listens at http://localhost:3010/mcp
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker run --rm -p 3010:3010 ghcr.io/cyanheads/eur-lex-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/eur-lex-mcp-server`. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/eur-lex-mcp-server:latest"]`. To build locally, `docker build -t eur-lex-mcp-server .` then `docker run --rm -p 3010:3010 eur-lex-mcp-server`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

---

## Project structure

| Directory | Purpose |
|:----------|:--------|
| `src/index.ts` | `createApp()` entry point — registers tools, resources, prompts, and the published skills; initializes services. |
| `src/config` | Server-specific environment variable parsing and validation with Zod. |
| `src/services/cellar-sparql` | CELLAR SPARQL service — POST client, binding mapper, LIMIT enforcement, CDM PREFIX declarations. |
| `src/services/eurlex-content` | CELLAR content service — content-negotiation GET client for `/resource/celex/{CELEX}` (`Accept` / `Accept-Language`) with English language fallback, and an in-process cache of served bodies so paging an act fetches it once. |
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`). Seven tools across document search, retrieval, resolution, case law, relations, EuroVoc, and raw SPARQL. |
| `src/mcp-server/resources` | Resource definitions (`*.resource.ts`). Metadata and relations resources. |
| `src/mcp-server/prompts` | Prompt definitions (`*.prompt.ts`). Comparative analysis prompt. |
| `skills/` | Agent Skills published to the agents that call the tools (`eur-lex-guide`). |
| `tests/` | Unit and integration tests mirroring `src/`. |

---

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging, `ctx.state` for tenant-scoped storage
- Register new tools and resources via the barrels in `src/mcp-server/*/definitions/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

---

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

---

## License

Apache-2.0 — see [LICENSE](LICENSE) for details.
