/**
 * @fileoverview End-to-end tests for newly published act partial SPARQL replicas and
 * `/resource/celex/{CELEX}` (`Accept: application/xml;notice=identifiers`) fallback
 * (#296), plus bare `work_uri` identifiers-notice recovery, running through the real
 * CellarSparqlService and EurLexContentService with only `fetch` stubbed.
 * @module tests/tools/partial-replica-fallback.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eurlex_document_resource } from '@/mcp-server/resources/definitions/eurlex-document.resource.js';
import { eurlex_document_relations_resource } from '@/mcp-server/resources/definitions/eurlex-document-relations.resource.js';
import { eurlex_get_document } from '@/mcp-server/tools/definitions/eurlex-get-document.tool.js';
import { eurlex_get_relations } from '@/mcp-server/tools/definitions/eurlex-get-relations.tool.js';
import { eurlex_lookup_celex } from '@/mcp-server/tools/definitions/eurlex-lookup-celex.tool.js';
import { initCellarSparqlService } from '@/services/cellar-sparql/cellar-sparql-service.js';
import { initEurLexContentService } from '@/services/eurlex-content/eurlex-content-service.js';
import { AWS_WAF_CHALLENGE_HTML } from '../fixtures/aws-waf-challenge.js';
import {
  NOTICE_XML_32026D2858,
  NOTICE_XML_32026R2870,
  NOTICE_XML_62012CJ0131_SUM,
  NOTICE_XML_62025CC0391_1,
  PARTIAL_ACTS,
  PARTIAL_CORE_ROW_32026R2870,
} from '../fixtures/cellar-identifiers-notice.js';
import { readCommonMark } from '../helpers/commonmark.js';
import { resourceReader } from '../helpers/resource-wire.js';

const SPARQL_ENDPOINT = 'http://cellar.test/sparql';
const CONTENT_BASE = 'http://content.test';
const GDPR_WORK =
  'http://publications.europa.eu/resource/cellar/3e485e15-11bd-11e6-ba9a-01aa75ed71a1';
const ACT_HTML = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><body>
<p>COMMISSION IMPLEMENTING REGULATION (EU) 2026/2870 of 22 December 2026</p>
<p>Article 1</p>
<p>Annex I to Implementing Regulation (EU) 2023/594 is replaced by the text set out in the Annex to this Regulation.</p>
</body></html>`;

type Row = Record<string, { type: string; value: string }>;
const lit = (value: string) => ({ type: 'literal', value });
const iri = (value: string) => ({ type: 'uri', value });
const sparqlJson = (bindings: Row[]) =>
  new Response(JSON.stringify({ head: { vars: [] }, results: { bindings } }), { status: 200 });

const readDocResource = resourceReader(eurlex_document_resource);
const readRelResource = resourceReader(eurlex_document_relations_resource);

const contentText = (result: { content: unknown[] }) =>
  result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

describe('#296 newly published act partial SPARQL replica fallback (full-stack services)', () => {
  let sparqlQueries: string[];
  let noticeRequests: { url: string; accept: string }[];
  let sparqlHandler: (query: string) => Promise<Response> | Response;
  let noticeHandler: (url: string, init: RequestInit) => Promise<Response> | Response;

  beforeEach(() => {
    sparqlQueries = [];
    noticeRequests = [];
    const serverConfig = {
      cellarSparqlEndpoint: SPARQL_ENDPOINT,
      eurLexContentBaseUrl: CONTENT_BASE,
      sparqlQueryTimeoutMs: 5_000,
      maxSparqlResults: 100,
    };
    initCellarSparqlService({} as AppConfig, {} as StorageService, serverConfig);
    initEurLexContentService({} as AppConfig, {} as StorageService, serverConfig);

    sparqlHandler = (query) => {
      // GDPR full replica hit.
      if (query.includes('"32016R0679"^^xsd:string')) {
        return sparqlJson([
          {
            celexNumber: lit('32016R0679'),
            work: iri(GDPR_WORK),
            canonicalAlias: iri('http://publications.europa.eu/resource/celex/32016R0679'),
            type: iri('http://publications.europa.eu/resource/authority/resource-type/REG'),
            date: lit('2016-04-27'),
            title: lit('Regulation (EU) 2016/679'),
            inForce: lit('1'),
          },
        ]);
      }
      if (query.includes(`<${GDPR_WORK}>`) && query.includes('?sourceCelex')) {
        return sparqlJson([
          {
            sourceCelex: lit('32016R0679'),
            canonicalAlias: iri('http://publications.europa.eu/resource/celex/32016R0679'),
          },
        ]);
      }
      if (query.includes(`<${GDPR_WORK}>`) && query.includes('cdm:work_has_resource-type')) {
        return sparqlJson([
          {
            ownCelex: lit('32016R0679'),
            type: lit('http://publications.europa.eu/resource/authority/resource-type/REG'),
            date: lit('2016-04-27'),
            title: lit('Regulation (EU) 2016/679'),
            inForce: lit('1'),
          },
        ]);
      }
      // Copy work 62025CC0391_1 carries ownCelex 62025CC0391 + owl:sameAs aliases.
      if (query.includes(`<${PARTIAL_ACTS.copy62025CC0391_1.workUri}>`)) {
        if (query.includes('?ownCelex')) {
          return sparqlJson([
            {
              work: iri(PARTIAL_ACTS.copy62025CC0391_1.workUri),
              ownCelex: lit('62025CC0391'),
              hasAlias: lit('1'),
            },
          ]);
        }
        return sparqlJson([]);
      }
      // Summary work 62012CJ0131_SUM carries no ownCelex + owl:sameAs alias.
      if (query.includes(`<${PARTIAL_ACTS.summary62012CJ0131_SUM.workUri}>`)) {
        if (query.includes('?ownCelex')) {
          return sparqlJson([
            {
              work: iri(PARTIAL_ACTS.summary62012CJ0131_SUM.workUri),
              hasAlias: lit('1'),
            },
          ]);
        }
        if (query.includes('a ?type')) {
          return sparqlJson([
            {
              p: iri('http://www.w3.org/1999/02/22-rdf-syntax-ns#type'),
              type: iri('http://publications.europa.eu/ontology/cdm#work'),
            },
          ]);
        }
        return sparqlJson([]);
      }
      // 32026R2870 partial replica: misses CELEX/ELI lookup, has no ownCelex/owl:sameAs,
      // retains coreQuery endOfValidity + amends/legal_basis/cites relations.
      if (query.includes(`<${PARTIAL_ACTS.r2870.workUri}>`)) {
        if (query.includes('?ownCelex') && query.includes('?hasAlias')) {
          return sparqlJson([{ work: iri(PARTIAL_ACTS.r2870.workUri), hasAlias: lit('0') }]);
        }
        if (query.includes('cdm:work_has_resource-type')) {
          return sparqlJson([PARTIAL_CORE_ROW_32026R2870]);
        }
        if (query.includes('cdm:resource_legal_amends_resource_legal ?relatedWork')) {
          return sparqlJson([
            {
              relatedWork: iri(PARTIAL_ACTS.r2870.amendsWorkUri),
              direction: lit('outgoing'),
              relatedCelexSample: lit('32023R0594'),
            },
          ]);
        }
        if (query.includes('cdm:resource_legal_based_on_resource_legal')) {
          return sparqlJson([
            {
              legalBasis: iri(PARTIAL_ACTS.r2870.legalBasisWorkUri),
              celex: lit('32016R0429'),
            },
          ]);
        }
        return sparqlJson([]);
      }
      // 32026D2858 partial replica (0 triples).
      if (query.includes(`<${PARTIAL_ACTS.d2858.workUri}>`)) {
        if (query.includes('?ownCelex') && query.includes('?hasAlias')) {
          return sparqlJson([{ work: iri(PARTIAL_ACTS.d2858.workUri), hasAlias: lit('0') }]);
        }
        return sparqlJson([]);
      }
      return sparqlJson([]);
    };

    noticeHandler = (url) => {
      if (
        url === `${CONTENT_BASE}/resource/celex/32026R2870` ||
        url === `${CONTENT_BASE}/resource/cellar/b508fa82-fe71-11f1-b38b-01aa75ed71a1`
      ) {
        return new Response(NOTICE_XML_32026R2870, { status: 200 });
      }
      if (url === `${CONTENT_BASE}/resource/celex/32026D2858`) {
        return new Response(NOTICE_XML_32026D2858, { status: 200 });
      }
      if (url === `${CONTENT_BASE}/resource/celex/62025CC0391_1`) {
        return new Response(NOTICE_XML_62025CC0391_1, { status: 200 });
      }
      if (
        url === `${CONTENT_BASE}/resource/celex/62012CJ0131_SUM` ||
        url === `${CONTENT_BASE}/resource/cellar/dc91cd6b-a707-4fe9-a506-80282ecf5b81`
      ) {
        return new Response(NOTICE_XML_62012CJ0131_SUM, { status: 200 });
      }
      return new Response('Resource not found.', { status: 404 });
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit = {}) => {
        if (url === SPARQL_ENDPOINT) {
          const query = String(init.body ?? '');
          sparqlQueries.push(query);
          return sparqlHandler(query);
        }
        const accept = (init.headers as Record<string, string> | undefined)?.Accept ?? '';
        if (accept === 'application/xml;notice=identifiers') {
          noticeRequests.push({ url, accept });
          return noticeHandler(url, init);
        }
        if (url === `${CONTENT_BASE}/resource/celex/32026R2870`) {
          return new Response(ACT_HTML, { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('characterization (pre-change invariants preserved)', () => {
    it('sends zero identifiers-notice GETs on a SPARQL hit across all five surfaces', async () => {
      const doc = await runToolContract(eurlex_get_document, {
        celex_number: '32016R0679',
        content_mode: 'metadata_only',
      });
      expect(doc.isError).toBeFalsy();
      expect(doc.structuredContent).toMatchObject({
        celex_number: '32016R0679',
        work_uri: GDPR_WORK,
      });

      const lookup = await runToolContract(eurlex_lookup_celex, { identifier: '32016R0679' });
      expect(lookup.structuredContent).toMatchObject({ found: true, celex_number: '32016R0679' });

      const rel = await runToolContract(eurlex_get_relations, {
        celex_number: '32016R0679',
        relation_types: ['amends'],
      });
      expect(rel.isError).toBeFalsy();

      const docRes = await readDocResource('eurlex://document/32016R0679');
      expect(docRes.error).toBeUndefined();
      expect(JSON.parse(docRes.result?.contents[0]?.text ?? '{}')).not.toHaveProperty('notice');

      const relRes = await readRelResource('eurlex://document/32016R0679/relations');
      expect(relRes.error).toBeUndefined();
      expect(JSON.parse(relRes.result?.contents[0]?.text ?? '{}')).not.toHaveProperty('notice');

      expect(noticeRequests).toEqual([]);
    });

    it('keeps nonexistent CELEX 32026R9999 as not_found / found: false', async () => {
      const doc = await runToolContract(eurlex_get_document, {
        celex_number: '32026R9999',
        content_mode: 'metadata_only',
      });
      expect(doc.isError).toBe(true);
      expect(doc.structuredContent).toMatchObject({ error: { data: { reason: 'not_found' } } });

      const lookup = await runToolContract(eurlex_lookup_celex, { identifier: '32026R9999' });
      expect(lookup.structuredContent).toMatchObject({ found: false });

      const rel = await runToolContract(eurlex_get_relations, {
        celex_number: '32026R9999',
        relation_types: ['amends'],
      });
      expect(rel.isError).toBe(true);
    });

    it('keeps copy and summary aliases (62025CC0391_1, 62012CJ0131_SUM) rejected as misses', async () => {
      for (const celex of ['62025CC0391_1', '62012CJ0131_SUM']) {
        const lookup = await runToolContract(eurlex_lookup_celex, { identifier: celex });
        expect(lookup.structuredContent).toMatchObject({ found: false });

        const doc = await runToolContract(eurlex_get_document, {
          celex_number: celex,
          content_mode: 'metadata_only',
        });
        expect(doc.isError).toBe(true);
        expect(doc.structuredContent).toMatchObject({ error: { data: { reason: 'not_found' } } });

        const rel = await runToolContract(eurlex_get_relations, {
          celex_number: celex,
          relation_types: ['amends'],
        });
        expect(rel.isError).toBe(true);

        const docRes = await readDocResource(`eurlex://document/${celex}`);
        expect(docRes.error?.code).toBe(JsonRpcErrorCode.NotFound);

        const relRes = await readRelResource(`eurlex://document/${celex}/relations`);
        expect(relRes.error?.code).toBe(JsonRpcErrorCode.NotFound);
      }
    });

    it('keeps a non-secondary-legislation ELI miss at zero identifiers-notice GETs', async () => {
      const lookup = await runToolContract(eurlex_lookup_celex, {
        identifier: 'http://data.europa.eu/eli/treaty/tfeu_2012/oj',
      });
      expect(lookup.structuredContent).toMatchObject({ found: false });
      expect(noticeRequests).toEqual([]);
    });
  });

  describe('reproducing #296: newly published act partial replica recovery', () => {
    it('recovers 32026R2870 on eurlex_get_document (metadata + markdown text) skipping findHeldCelex', async () => {
      const res = await runToolContract(eurlex_get_document, {
        celex_number: '32026R2870',
        format: 'markdown',
        limit: 1_500,
      });
      expect(res.isError).toBeFalsy();
      const sc = res.structuredContent as Record<string, unknown>;
      expect(sc).toMatchObject({
        celex_number: '32026R2870',
        work_uri: PARTIAL_ACTS.r2870.workUri,
        content_available: true,
        content_status: 'available',
        legal_basis: [
          { work_uri: PARTIAL_ACTS.r2870.legalBasisWorkUri, celex_number: '32016R0429' },
        ],
        notice: expect.stringMatching(/not finished loading/i),
      });
      expect(String(sc.content)).toContain('Implementing Regulation (EU) 2023/594');
      expect(readCommonMark(contentText(res))).toContain(String(sc.notice));
      expect(noticeRequests).toHaveLength(1);
      expect(sparqlQueries.some((q) => q.includes('VALUES ?heldCelex'))).toBe(false);
    });

    it('recovers 32026R2870 on eurlex_lookup_celex by CELEX, OJ citation, and ELI (both /oj and bare)', async () => {
      for (const identifier of [
        '32026R2870',
        'Implementing Regulation (EU) 2026/2870',
        PARTIAL_ACTS.r2870.eli,
        PARTIAL_ACTS.r2870.bareEli,
      ]) {
        sparqlQueries = [];
        noticeRequests = [];
        const res = await runToolContract(eurlex_lookup_celex, { identifier });
        expect(res.isError).toBeFalsy();
        const sc = res.structuredContent as Record<string, unknown>;
        expect(sc).toMatchObject({
          found: true,
          celex_number: '32026R2870',
          work_uri: PARTIAL_ACTS.r2870.workUri,
          notice: expect.stringMatching(/not finished loading/i),
        });
        expect(readCommonMark(contentText(res))).toContain(String(sc.notice));
        expect(noticeRequests).toHaveLength(1);
        expect(sparqlQueries.some((q) => q.includes('VALUES ?heldCelex'))).toBe(false);
      }
      // Decision OJ citation (with B alternative) resolves on first candidate 32026D2858 (1 notice GET).
      sparqlQueries = [];
      noticeRequests = [];
      const dec = await runToolContract(eurlex_lookup_celex, {
        identifier: 'Decision (EU) 2026/2858',
      });
      expect(dec.structuredContent).toMatchObject({
        found: true,
        celex_number: '32026D2858',
        work_uri: PARTIAL_ACTS.d2858.workUri,
        notice: expect.stringMatching(/not finished loading/i),
      });
      expect(noticeRequests).toHaveLength(1);
    });

    it('recovers 32026R2870 on eurlex_get_document via ELI (both /oj and bare) and rejects wrong ELI subtype', async () => {
      const byEli = await runToolContract(eurlex_get_document, {
        eli_uri: PARTIAL_ACTS.r2870.bareEli,
        content_mode: 'metadata_only',
      });
      expect(byEli.isError).toBeFalsy();
      expect(byEli.structuredContent).toMatchObject({
        celex_number: '32026R2870',
        work_uri: PARTIAL_ACTS.r2870.workUri,
        notice: expect.stringMatching(/not finished loading/i),
      });

      // Wrong subtype (reg instead of reg_impl) derives 32026R2870, notice ELI does not match -> rejected!
      const wrongSubtype = await runToolContract(eurlex_get_document, {
        eli_uri: 'http://data.europa.eu/eli/reg/2026/2870/oj',
        content_mode: 'metadata_only',
      });
      expect(wrongSubtype.isError).toBe(true);
      expect(wrongSubtype.structuredContent).toMatchObject({
        error: { data: { reason: 'not_found' } },
      });
    });

    it('recovers 32026R2870 on eurlex_get_relations with partial-record edges and notice', async () => {
      const res = await runToolContract(eurlex_get_relations, {
        celex_number: '32026R2870',
        relation_types: ['amends'],
      });
      expect(res.isError).toBeFalsy();
      const sc = res.structuredContent as Record<string, unknown>;
      expect(sc).toMatchObject({
        celex_number: '32026R2870',
        work_uri: PARTIAL_ACTS.r2870.workUri,
        relations: [
          expect.objectContaining({
            relation_type: 'amends',
            direction: 'outgoing',
            related_work_uri: PARTIAL_ACTS.r2870.amendsWorkUri,
            related_celex_number: '32023R0594',
          }),
        ],
        notice: expect.stringMatching(/not finished loading/i),
      });
      expect(readCommonMark(contentText(res))).toContain(String(sc.notice));
      expect(noticeRequests).toHaveLength(1);
      expect(sparqlQueries.some((q) => q.includes('VALUES ?heldCelex'))).toBe(false);
    });

    it('recovers 32026R2870 on eurlex://document and eurlex://document/.../relations resources with optional JSON notice', async () => {
      const docRes = await readDocResource('eurlex://document/32026R2870');
      expect(docRes.error).toBeUndefined();
      const docJson = JSON.parse(docRes.result?.contents[0]?.text ?? '{}') as Record<
        string,
        unknown
      >;
      expect(docJson).toMatchObject({
        celex_number: '32026R2870',
        work_uri: PARTIAL_ACTS.r2870.workUri,
        notice: expect.stringMatching(/not finished loading/i),
      });

      const relRes = await readRelResource('eurlex://document/32026R2870/relations');
      expect(relRes.error).toBeUndefined();
      const relJson = JSON.parse(relRes.result?.contents[0]?.text ?? '{}') as Record<
        string,
        unknown
      >;
      expect(relJson).toMatchObject({
        celex_number: '32026R2870',
        work_uri: PARTIAL_ACTS.r2870.workUri,
        notice: expect.stringMatching(/not finished loading/i),
      });
      expect(relJson.relations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ relation_type: 'amends', related_celex_number: '32023R0594' }),
        ]),
      );
    });

    it('recovers bare work_uri of partial 32026R2870 on eurlex_get_document while rejecting summary work URI', async () => {
      const recovered = await runToolContract(eurlex_get_document, {
        work_uri: PARTIAL_ACTS.r2870.workUri,
        content_mode: 'metadata_only',
      });
      expect(recovered.isError).toBeFalsy();
      expect(recovered.structuredContent).toMatchObject({
        celex_number: '32026R2870',
        work_uri: PARTIAL_ACTS.r2870.workUri,
        notice: expect.stringMatching(/not finished loading/i),
      });
      expect(noticeRequests).toHaveLength(1);
      expect(noticeRequests[0]?.url).toBe(
        `${CONTENT_BASE}/resource/cellar/b508fa82-fe71-11f1-b38b-01aa75ed71a1`,
      );

      // Summary work URI (no ownCelex, carries owl:sameAs 62012CJ0131_SUM) stays rejected!
      const summary = await runToolContract(eurlex_get_document, {
        work_uri: PARTIAL_ACTS.summary62012CJ0131_SUM.workUri,
        content_mode: 'metadata_only',
      });
      expect(summary.isError).toBe(true);
      expect(summary.structuredContent).toMatchObject({
        error: {
          data: { reason: 'not_found' },
          message: expect.stringContaining('carries no CELEX number'),
        },
      });
    });

    it('recovers resource/celex/{CELEX} work_uri of partial 32026R2870 on eurlex_get_document with notice', async () => {
      const recovered = await runToolContract(eurlex_get_document, {
        work_uri: 'http://publications.europa.eu/resource/celex/32026R2870',
        content_mode: 'metadata_only',
      });
      expect(recovered.isError).toBeFalsy();
      expect(recovered.structuredContent).toMatchObject({
        celex_number: '32026R2870',
        work_uri: PARTIAL_ACTS.r2870.workUri,
        notice: expect.stringMatching(/not finished loading/i),
      });
      expect(noticeRequests).toHaveLength(1);
      expect(noticeRequests[0]?.url).toBe(`${CONTENT_BASE}/resource/celex/32026R2870`);

      // When the notice resolver is unavailable on a resource/celex miss, disclosure rides not_found.
      noticeHandler = () => new Response('Unavailable', { status: 503 });
      const missed = await runToolContract(eurlex_get_document, {
        work_uri: 'http://publications.europa.eu/resource/celex/32026R9999',
        content_mode: 'metadata_only',
      });
      expect(missed.isError).toBe(true);
      expect(missed.structuredContent).toMatchObject({
        error: {
          data: { reason: 'not_found' },
          message: expect.stringMatching(/content resolver did not answer/i),
        },
      });
    });

    it('emits PARTIAL_METADATA_NOTICE on eurlex_get_relations bare work_uri for partial 32026R2870 (empty and populated) without probing full works', async () => {
      // Full GDPR bare work_uri carries sourceCelex -> 0 notice GETs, no partial notice.
      const gdprRel = await runToolContract(eurlex_get_relations, {
        work_uri: GDPR_WORK,
        relation_types: ['amended_by'],
      });
      expect(gdprRel.isError).toBeFalsy();
      expect(noticeRequests).toHaveLength(0);
      expect(gdprRel.structuredContent).not.toMatchObject({
        notice: expect.stringMatching(/not finished loading/i),
      });

      // Partial newly published act bare work_uri with empty requested type:
      // emits PARTIAL_METADATA_NOTICE and suppresses empty-relations / unchecked-URI lines.
      const emptyPartial = await runToolContract(eurlex_get_relations, {
        work_uri: PARTIAL_ACTS.r2870.workUri,
        relation_types: ['amended_by'],
      });
      expect(emptyPartial.isError).toBeFalsy();
      const emptySc = emptyPartial.structuredContent as Record<string, unknown>;
      expect(emptySc).toMatchObject({
        work_uri: PARTIAL_ACTS.r2870.workUri,
        total: 0,
        notice: expect.stringMatching(/not finished loading/i),
      });
      expect(String(emptySc.notice)).not.toContain('has no CDM relations');
      expect(String(emptySc.notice)).not.toContain('not checked for existence');
      expect(readCommonMark(contentText(emptyPartial))).toContain(String(emptySc.notice));

      // Partial newly published act bare work_uri with populated outgoing edge still attaches notice.
      const popPartial = await runToolContract(eurlex_get_relations, {
        work_uri: PARTIAL_ACTS.r2870.workUri,
        relation_types: ['amends'],
      });
      expect(popPartial.isError).toBeFalsy();
      expect(popPartial.structuredContent).toMatchObject({
        work_uri: PARTIAL_ACTS.r2870.workUri,
        relations: [expect.objectContaining({ related_celex_number: '32023R0594' })],
        notice: expect.stringMatching(/not finished loading/i),
      });

      // Summary bare work_uri rejected by verifyNoticeWork (miss) -> no partial notice.
      const sumRel = await runToolContract(eurlex_get_relations, {
        work_uri: PARTIAL_ACTS.summary62012CJ0131_SUM.workUri,
        relation_types: ['amended_by'],
      });
      expect(sumRel.isError).toBeFalsy();
      expect(
        String((sumRel.structuredContent as Record<string, unknown>).notice ?? ''),
      ).not.toMatch(/not finished loading/i);
    });

    it('Step 3: detects partial coreQuery after full-replica initial resolution with zero extra queries', async () => {
      sparqlHandler = (query) => {
        if (query.includes('"32026R2870"^^xsd:string')) {
          return sparqlJson([
            {
              celexNumber: lit('32026R2870'),
              work: iri(PARTIAL_ACTS.r2870.workUri),
              canonicalAlias: iri('http://publications.europa.eu/resource/celex/32026R2870'),
            },
          ]);
        }
        if (query.includes('cdm:work_has_resource-type')) {
          return sparqlJson([PARTIAL_CORE_ROW_32026R2870]);
        }
        return sparqlJson([]);
      };

      const doc = await runToolContract(eurlex_get_document, {
        celex_number: '32026R2870',
        content_mode: 'metadata_only',
      });
      expect(doc.isError).toBeFalsy();
      expect(doc.structuredContent).toMatchObject({
        celex_number: '32026R2870',
        work_uri: PARTIAL_ACTS.r2870.workUri,
        notice: expect.stringMatching(/not finished loading/i),
      });
      expect(noticeRequests).toEqual([]);

      const res = await readDocResource('eurlex://document/32026R2870');
      expect(res.error).toBeUndefined();
      expect(JSON.parse(res.result?.contents[0]?.text ?? '{}')).toMatchObject({
        celex_number: '32026R2870',
        notice: expect.stringMatching(/not finished loading/i),
      });
      expect(noticeRequests).toEqual([]);
    });

    it('discloses unchecked content resolver on failure (empty 202, WAF HTML, 500) and rethrows caller abort', async () => {
      for (const failure of [
        () => new Response('', { status: 202 }),
        () => new Response(AWS_WAF_CHALLENGE_HTML, { status: 200 }),
        () => new Response('Server error', { status: 500 }),
      ]) {
        noticeHandler = failure;
        const lookup = await runToolContract(eurlex_lookup_celex, { identifier: '32026R2870' });
        expect(lookup.structuredContent).toMatchObject({
          found: false,
          notice: expect.stringMatching(/content resolver did not answer/i),
        });
        const doc = await runToolContract(eurlex_get_document, {
          celex_number: '32026R2870',
          content_mode: 'metadata_only',
        });
        expect(doc.isError).toBe(true);
        expect(doc.structuredContent).toMatchObject({
          error: { message: expect.stringMatching(/content resolver did not answer/i) },
        });
      }

      // Caller abort must propagate without degrading.
      const abort = new AbortController();
      noticeHandler = () => {
        abort.abort(new DOMException('Cancelled', 'AbortError'));
        return Promise.reject(abort.signal.reason);
      };
      const ctx = createMockContext({ signal: abort.signal, errors: eurlex_lookup_celex.errors });
      await expect(
        eurlex_lookup_celex.handler(
          eurlex_lookup_celex.input.parse({ identifier: '32026R2870' }),
          ctx,
        ),
      ).rejects.toThrow(/Cancelled/i);
    });

    it('Step 2(a): serves without partial-metadata notice when verification lands on a full replica', async () => {
      sparqlHandler = (query) => {
        // Initial CELEX miss, then full replica on Step 2 + coreQuery.
        if (query.includes('?ownCelex') && query.includes('?hasAlias')) {
          return sparqlJson([
            {
              work: iri(PARTIAL_ACTS.r2870.workUri),
              ownCelex: lit('32026R2870'),
              hasAlias: lit('1'),
              type: iri(PARTIAL_ACTS.r2870.typeUri),
              date: lit(PARTIAL_ACTS.r2870.date),
              title: lit(PARTIAL_ACTS.r2870.title),
              inForce: lit('1'),
            },
          ]);
        }
        if (query.includes('cdm:work_has_resource-type ?typeValue')) {
          return sparqlJson([
            {
              ownCelex: lit('32026R2870'),
              type: lit(PARTIAL_ACTS.r2870.typeUri),
              date: lit(PARTIAL_ACTS.r2870.date),
              title: lit(PARTIAL_ACTS.r2870.title),
              inForce: lit('1'),
            },
          ]);
        }
        return sparqlJson([]);
      };

      const lookup = await runToolContract(eurlex_lookup_celex, { identifier: '32026R2870' });
      expect(lookup.structuredContent).toEqual({
        found: true,
        work_uri: PARTIAL_ACTS.r2870.workUri,
        celex_number: '32026R2870',
        resource_type: 'Implementing Regulation',
        date: PARTIAL_ACTS.r2870.date,
        in_force: true,
        title: PARTIAL_ACTS.r2870.title,
      });

      const doc = await runToolContract(eurlex_get_document, {
        celex_number: '32026R2870',
        content_mode: 'metadata_only',
      });
      expect(doc.isError).toBeFalsy();
      expect(doc.structuredContent).not.toHaveProperty('notice');

      const docRes = await readDocResource('eurlex://document/32026R2870');
      expect(JSON.parse(docRes.result?.contents[0]?.text ?? '{}')).not.toHaveProperty('notice');

      const relRes = await readRelResource('eurlex://document/32026R2870/relations');
      expect(JSON.parse(relRes.result?.contents[0]?.text ?? '{}')).not.toHaveProperty('notice');
    });

    it('Step 3 + #295 seam: reconstructed partial consolidated text emits no #296 incomplete-metadata notice', async () => {
      const CONS_WORK =
        'http://publications.europa.eu/resource/cellar/25ae2154-fe55-11f1-b38b-01aa75ed71a1';
      sparqlHandler = (query) => {
        if (query.includes('02023R1542-20261111')) {
          return sparqlJson([
            {
              requested: iri(CONS_WORK),
              requestedDate: lit('2026-11-11'),
              baseWork: iri('http://publications.europa.eu/resource/cellar/batteries-base'),
              baseCelex: lit('32023R1542'),
              current: lit(`2026-11-11|02023R1542-20261111|${CONS_WORK}`),
            },
          ]);
        }
        if (query.includes('cdm:work_has_resource-type')) {
          return sparqlJson([{ type: lit(''), consDate: lit('2026-11-11') }]);
        }
        return sparqlJson([]);
      };

      const doc = await runToolContract(eurlex_get_document, {
        celex_number: '02023R1542-20261111',
        content_mode: 'metadata_only',
      });
      expect(doc.isError).toBeFalsy();
      expect(doc.structuredContent).toMatchObject({
        celex_number: '02023R1542-20261111',
        date: '2026-11-11',
        resource_type: 'Consolidated Text',
        base_act_celex: '32023R1542',
      });
      expect(doc.structuredContent).not.toHaveProperty('notice');
      expect(noticeRequests).toEqual([]);

      const docRes = await readDocResource('eurlex://document/02023R1542-20261111');
      expect(docRes.error).toBeUndefined();
      const json = JSON.parse(docRes.result?.contents[0]?.text ?? '{}') as Record<string, unknown>;
      expect(json).toMatchObject({
        celex_number: '02023R1542-20261111',
        date: '2026-11-11',
        resource_type: 'Consolidated Text',
      });
      expect(json).not.toHaveProperty('notice');
    });

    it('confirmDecisionFallback: rejects unconfirmed ECSC Decision S -> D fallback on a partial replica', async () => {
      const D_WORK =
        'http://publications.europa.eu/resource/cellar/11111111-1111-1111-1111-111111111111';
      noticeHandler = (url) => {
        if (url === `${CONTENT_BASE}/resource/celex/31993D3632`) {
          return new Response(
            `<?xml version="1.0" encoding="UTF-8"?><NOTICE type="identifier"><URI><VALUE>${D_WORK}</VALUE><TYPE>cellar</TYPE></URI><SAMEAS><URI><VALUE>http://publications.europa.eu/resource/celex/31993D3632</VALUE><TYPE>celex</TYPE><IDENTIFIER>31993D3632</IDENTIFIER></URI></SAMEAS></NOTICE>`,
            { status: 200 },
          );
        }
        return new Response('not found', { status: 404 });
      };
      sparqlHandler = (query) => {
        if (query.includes(`<${D_WORK}>`) && query.includes('?ownCelex')) {
          return sparqlJson([{ work: iri(D_WORK), hasAlias: lit('0') }]);
        }
        return sparqlJson([]);
      };

      const res = await runToolContract(eurlex_lookup_celex, {
        identifier: 'Commission Decision No 3632/93/ECSC',
      });
      expect(res.structuredContent).toMatchObject({
        found: false,
        notice: expect.stringContaining(
          'The English title of 31993D3632 is missing or does not confirm',
        ),
      });
    });

    it('propagates Step 2 SPARQL failure without serving an unverified work and combines dual unchecked disclosures', async () => {
      const VIRTUOSO_COST_TIMEOUT =
        'Virtuoso 42000 Error SP031: The estimated query execution time 999 exceeds the limit.';
      // Step 2 SPARQL failure propagates as typed sparql_timeout without serving an unverified work.
      sparqlHandler = (query) => {
        if (query.includes('?ownCelex') && query.includes('?hasAlias')) {
          return new Response(VIRTUOSO_COST_TIMEOUT, { status: 200 });
        }
        return sparqlJson([]);
      };
      const lookupErr = await runToolContract(eurlex_lookup_celex, { identifier: '32026R2870' });
      expect(lookupErr.isError).toBe(true);
      expect(lookupErr.structuredContent).toMatchObject({
        error: { data: { reason: 'sparql_timeout' } },
      });

      // Both resolver unchecked AND findHeldCelex unchecked combine into one clean disclosure.
      noticeHandler = () => new Response('', { status: 202 });
      sparqlHandler = (query) => {
        if (query.includes('VALUES ?heldCelex')) {
          return new Response(VIRTUOSO_COST_TIMEOUT, { status: 200 });
        }
        return sparqlJson([]);
      };
      const bothUnchecked = await runToolContract(eurlex_lookup_celex, {
        identifier: '32026R2870',
      });
      const bothNotice = String((bothUnchecked.structuredContent as { notice?: string }).notice);
      expect(bothNotice).toContain('content resolver did not answer');
      expect(bothNotice).toContain('one numbering convention away');
      expect(bothNotice.match(/call again to check/g)).toHaveLength(1);
    });

    it('boundaries: empty 0-triple relations, capped/past-end partial body, unchecked bare work_uri, and invalid input', async () => {
      // Empty 0-triple partial act on eurlex_get_relations carries partial notice without claiming zero edges exist.
      const emptyRel = await runToolContract(eurlex_get_relations, {
        celex_number: '32026D2858',
        relation_types: ['amends'],
      });
      expect(emptyRel.isError).toBeFalsy();
      const emptySc = emptyRel.structuredContent as Record<string, unknown>;
      expect(emptySc).toMatchObject({
        celex_number: '32026D2858',
        work_uri: PARTIAL_ACTS.d2858.workUri,
        relations: [],
        notice: expect.stringMatching(/not finished loading/i),
      });
      expect(String(emptySc.notice)).not.toContain('has no CDM relations');

      // Cap reached (limit: 50) composes continuation + partial-metadata notice on both channels.
      const capped = await runToolContract(eurlex_get_document, {
        celex_number: '32026R2870',
        format: 'markdown',
        limit: 50,
      });
      expect(capped.isError).toBeFalsy();
      const cappedSc = capped.structuredContent as Record<string, unknown>;
      expect(cappedSc.has_more).toBe(true);
      expect(String(cappedSc.notice)).toContain('Continue with content_mode="paged"');
      expect(String(cappedSc.notice)).toMatch(/not finished loading/i);
      expect(readCommonMark(contentText(capped))).toContain(String(cappedSc.notice));

      // Offset past end still serves empty window + partial-metadata notice.
      const pastEnd = await runToolContract(eurlex_get_document, {
        celex_number: '32026R2870',
        format: 'markdown',
        offset: 999_999,
      });
      expect(pastEnd.isError).toBeFalsy();
      expect(pastEnd.structuredContent).toMatchObject({
        celex_number: '32026R2870',
        has_more: false,
        notice: expect.stringMatching(/not finished loading/i),
      });
      expect(pastEnd.structuredContent).not.toHaveProperty('content');

      // Unchecked resolver on bare work_uri discloses in not_found message.
      noticeHandler = () => new Response('', { status: 202 });
      const bareUnchecked = await runToolContract(eurlex_get_document, {
        work_uri: PARTIAL_ACTS.r2870.workUri,
        content_mode: 'metadata_only',
      });
      expect(bareUnchecked.isError).toBe(true);
      expect(bareUnchecked.structuredContent).toMatchObject({
        error: {
          data: { reason: 'not_found' },
          message: expect.stringMatching(/content resolver did not answer/i),
        },
      });

      // Invalid CELEX rejected at schema parse with zero SPARQL or notice calls.
      sparqlQueries = [];
      noticeRequests = [];
      const invalid = await runToolContract(eurlex_get_document, { celex_number: 'bad' });
      expect(invalid.isError).toBe(true);
      expect(sparqlQueries).toEqual([]);
      expect(noticeRequests).toEqual([]);
    });
  });
});
