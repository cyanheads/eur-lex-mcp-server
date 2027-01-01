#!/usr/bin/env node
/**
 * @fileoverview eur-lex-mcp-server MCP server entry point.
 * Provides access to the EU CELLAR repository and EUR-Lex content API.
 * @module index
 */

import { createApp } from '@cyanheads/mcp-ts-core';
import { getServerConfig } from './config/server-config.js';
import { allPromptDefinitions } from './mcp-server/prompts/definitions/index.js';
import { allResourceDefinitions } from './mcp-server/resources/definitions/index.js';
import { allToolDefinitions } from './mcp-server/tools/definitions/index.js';
import { initCellarSparqlService } from './services/cellar-sparql/cellar-sparql-service.js';
import { initEurLexContentService } from './services/eurlex-content/eurlex-content-service.js';

await createApp({
  name: 'eur-lex-mcp-server',
  title: 'eur-lex-mcp-server',
  tools: allToolDefinitions,
  resources: allResourceDefinitions,
  prompts: allPromptDefinitions,
  skills: 'skills',
  sessionMode: 'stateless',
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  /**
   * Each resource template variable reaches `params` percent-decoded once, so a CELEX
   * holding "/" is read with each "/" as %2F; no handler decodes it again.
   */
  decodeResourceParams: true,
  instructions: `EUR-Lex MCP server provides access to the EU CELLAR semantic repository (2.7M+ EU legal works) and the EUR-Lex content API.

Workflow orientation:
- Subject search: resolve a keyword to EuroVoc concept URIs with eurlex_browse_subjects, then pass a returned URI to the eurovoc_concept filter of eurlex_search_documents (that filter accepts only EuroVoc http://eurovoc.europa.eu/ URIs and matches that exact concept unless include_narrower is set). CELLAR indexes no Court of Justice or General Court ruling or AG opinion by EuroVoc concept, so search case law by subject with the subject filter of eurlex_get_cases.
- Legislation vs case law: eurlex_search_documents covers legislation, treaties, international agreements, preparatory acts, and Commission communications, reports, and staff working documents; eurlex_get_cases covers CJEU and General Court case law with court, case-number, and AG-opinion parameters, plus what CELLAR records on each case: member state, procedure type and outcome, subject, the appeals against it, and the rulings that set it aside or confirmed it. Both return CELEX numbers and work URIs. Use published_from/published_to for first Official Journal publication and date_from/date_to for the document date. Use effective_from/effective_to for dates of effect, transposition, deadlines or ends. Search rows can include legal_basis as CELEX numbers or work URIs. Check notice for incomplete recent results.
- Full text: fetch metadata and body for a CELEX, ELI, or work URI with eurlex_get_document, which also reports its ELI and Official Journal reference, the legislative procedures an act or proposal belongs to with each one's status (adopted, withdrawn, pending, not adopted), the corrigenda correcting an act with the language versions each corrects (its notice names those correcting the language served), the rulings that annulled an act (declared_void_by, with any appellate rulings setting an annulling ruling aside in declared_void_by_set_aside) or declared it invalid (declared_invalid_by), which can stand beside in_force true, and for case law what CELLAR records on it: member state, procedure type and outcome, subject, language, appeals (case numbers eurlex_get_cases takes), and the rulings that set it aside (declared_void_by) or confirmed it; a ruling with declared_void_by no longer stands as given. Read the clause named by each deadline to see what falls due. Follow legislation_summaries work URIs for explanatory texts without CELEX. Check the linked PDF when content_source is pdf. Use find to locate passages in one body. Check end_dates for partial ends and linked dates. For the steps behind a procedure’s status, request include_procedure_events.
- Relationships: eurlex_get_relations returns the one-hop amendment, repeal, consolidation, national-transposition, and citation edges of an act, its legal basis and the works adopted under it, the proposal it adopts (or, for a proposal, the act that adopted it), the rulings interpreting it (or, for a ruling, the acts it interprets), the rulings that annulled it, declared it invalid, or dismissed an action or appeal against it (or, for a ruling, what it annulled, set aside, declared invalid, or left standing), and the corrigenda correcting it (or, for a corrigendum, the act it corrects); amendment, repeal, interpretation, adoption, annulment, validity, invalidity, and confirmation edges carry the provisions they target, its article filter narrows interpreting rulings and lodged cases to one article (and, with include_citation_paragraphs, the works citing one article), a TFEU, TEU, or Charter article or text reads its incoming edges across all four Lisbon versions (recorded_against names the versions an edge is recorded against), its related_sectors filter keeps the related works of chosen CELEX sectors (3 legal acts, 5 preparatory acts, 6 case law, …), and a first page with national transposition counts the measures per member state and names the member states with none; fetch a linked consolidated version with eurlex_get_document. For multi-hop traversal beyond the curated tools, use eurlex_query_sparql (read-only SELECT). Use declared_valid_by on an act or declares_valid on a ruling to check validity on the grounds examined. Compare provisions with any invalidity finding. Use procedure_documents for the other works in the same procedure, reached through its dossier, amendment_proposed_by or proposes_to_amend for proposed changes, and lodged_case for case notices and linked rulings. An order can be interim. To trace national decisions referring to EU law, use cites with related_sectors ["8"].
- eurlex_lookup_celex confirms that a CELEX, ELI, or ECLI resolves to a real CELLAR work before you fetch or traverse it, and turns an OJ citation that names its act type and year ("Regulation (EU) 2016/679", "Directive 95/46/EC", "Recommendation 2003/361/EC", "Definitive adoption (EU, Euratom) 2018/251") into its CELEX, as it does an Official Journal reference naming the issue, date, and first page ("OJ L 119, 4.5.2016, p. 1") or the act-by-act number ("OJ L, 2024/1689, 12.7.2024"), a Commission document number ("COM(2021) 206 final"), a procedure reference ("2021/0106(COD)", resolved to the act that initiated it), and a citation of one TFEU, TEU, or Charter article ("Article 102 TFEU", "Article 47 of the Charter", resolved to that article in the current consolidated version). Resolve an exact national court file number with identifier_type "national_file_number" when it could also be read as another identifier.

Identifiers: CELEX format {sector}{year}{type}{number} — e.g. 32016R0679 (GDPR), 62024CJ0629 (case). ELI format http://data.europa.eu/eli/{type}/{year}/{number} — the /oj suffix is optional. ECLI is the citation form of case law, e.g. ECLI:EU:C:2014:317; eurlex_get_cases returns it per judgment, order, and AG opinion, and eurlex_lookup_celex resolves one to its CELEX.
Document text comes from the EUR-Lex REST API; metadata and relations come from CELLAR SPARQL.`,
  setup(core) {
    const serverConfig = getServerConfig();
    initCellarSparqlService(core.config, core.storage, serverConfig);
    initEurLexContentService(core.config, core.storage, serverConfig);
  },
});
