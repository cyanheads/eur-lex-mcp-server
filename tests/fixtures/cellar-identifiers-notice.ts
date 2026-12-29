/**
 * @fileoverview Verbatim live CELLAR `<NOTICE type="identifier">` XML responses and
 * partial-replica SPARQL JSON bindings captured on 2026-12-27 for issue #296.
 * @module tests/fixtures/cellar-identifiers-notice
 */

export const PARTIAL_ACTS = {
  r2870: {
    celex: '32026R2870',
    workUri: 'http://publications.europa.eu/resource/cellar/b508fa82-fe71-11f1-b38b-01aa75ed71a1',
    eli: 'http://data.europa.eu/eli/reg_impl/2026/2870/oj',
    bareEli: 'http://data.europa.eu/eli/reg_impl/2026/2870',
    date: '2026-12-22',
    typeUri: 'http://publications.europa.eu/resource/authority/resource-type/REG_IMPL',
    title:
      'Commission Implementing Regulation (EU) 2026/2870 of 22\u00a0December 2026 amending Annex\u00a0I to Implementing Regulation (EU)\u00a02023/594 laying down special disease control measures for African swine fever',
    amendsWorkUri:
      'http://publications.europa.eu/resource/cellar/bd8a85a3-c46b-11ed-a05c-01aa75ed71a1',
    legalBasisWorkUri:
      'http://publications.europa.eu/resource/cellar/9de141be-f714-11e5-abb1-01aa75ed71a1',
    citesWorkUri:
      'http://publications.europa.eu/resource/cellar/fcf00f95-fda8-11f1-b38b-01aa75ed71a1',
  },
  r2330: {
    celex: '32026R2330',
    workUri: 'http://publications.europa.eu/resource/cellar/cc4c2dc8-fe71-11f1-b38b-01aa75ed71a1',
    eli: 'http://data.europa.eu/eli/reg_del/2026/2330/oj',
    date: '2026-10-21',
    typeUri: 'http://publications.europa.eu/resource/authority/resource-type/REG_DEL',
  },
  d2858: {
    celex: '32026D2858',
    workUri: 'http://publications.europa.eu/resource/cellar/4423ce37-fe72-11f1-b38b-01aa75ed71a1',
    eli: 'http://data.europa.eu/eli/dec/2026/2858/oj',
    date: '2026-12-15',
    typeUri: 'http://publications.europa.eu/resource/authority/resource-type/DEC',
  },
  corrigendumR01: {
    celex: '32016R0679R(01)',
    workUri: 'http://publications.europa.eu/resource/cellar/c0c14e1e-b043-11e6-aab7-01aa75ed71a1',
    eli: 'http://data.europa.eu/eli/reg/2016/679/corrigendum/2016-11-22/oj',
  },
  copy62025CC0391_1: {
    celex: '62025CC0391_1',
    ownCelex: '62025CC0391',
    workUri: 'http://publications.europa.eu/resource/cellar/d2c1a7b7-fd4a-11f1-b38b-01aa75ed71a1',
    aliasUri: 'http://publications.europa.eu/resource/celex/62025CC0391_1',
  },
  summary62012CJ0131_SUM: {
    celex: '62012CJ0131_SUM',
    workUri: 'http://publications.europa.eu/resource/cellar/dc91cd6b-a707-4fe9-a506-80282ecf5b81',
    aliasUri: 'http://publications.europa.eu/resource/celex/62012CJ0131_SUM',
  },
} as const;

export const NOTICE_XML_32026R2870 = `<?xml version="1.0" encoding="UTF-8"?>
<NOTICE type="identifier">
   <URI>
      <VALUE>http://publications.europa.eu/resource/cellar/b508fa82-fe71-11f1-b38b-01aa75ed71a1</VALUE>
      <TYPE>cellar</TYPE>
      <IDENTIFIER>b508fa82-fe71-11f1-b38b-01aa75ed71a1</IDENTIFIER>
   </URI>
   <SAMEAS>
      <URI>
         <VALUE>http://publications.europa.eu/resource/oj/L_202602870</VALUE>
         <TYPE>oj</TYPE>
         <IDENTIFIER>L_202602870</IDENTIFIER>
      </URI>
   </SAMEAS>
   <SAMEAS>
      <URI>
         <VALUE>http://publications.europa.eu/resource/eli/reg_impl/2026/2870/oj</VALUE>
         <TYPE>eli</TYPE>
         <IDENTIFIER>reg_impl:2026:2870:oj</IDENTIFIER>
      </URI>
   </SAMEAS>
   <SAMEAS>
      <URI>
         <VALUE>http://publications.europa.eu/resource/celex/32026R2870</VALUE>
         <TYPE>celex</TYPE>
         <IDENTIFIER>32026R2870</IDENTIFIER>
      </URI>
   </SAMEAS>
</NOTICE>`;

export const NOTICE_XML_32026R2330 = `<?xml version="1.0" encoding="UTF-8"?>
<NOTICE type="identifier">
   <URI>
      <VALUE>http://publications.europa.eu/resource/cellar/cc4c2dc8-fe71-11f1-b38b-01aa75ed71a1</VALUE>
      <TYPE>cellar</TYPE>
      <IDENTIFIER>cc4c2dc8-fe71-11f1-b38b-01aa75ed71a1</IDENTIFIER>
   </URI>
   <SAMEAS>
      <URI>
         <VALUE>http://publications.europa.eu/resource/celex/32026R2330</VALUE>
         <TYPE>celex</TYPE>
         <IDENTIFIER>32026R2330</IDENTIFIER>
      </URI>
   </SAMEAS>
   <SAMEAS>
      <URI>
         <VALUE>http://publications.europa.eu/resource/oj/L_202602330</VALUE>
         <TYPE>oj</TYPE>
         <IDENTIFIER>L_202602330</IDENTIFIER>
      </URI>
   </SAMEAS>
   <SAMEAS>
      <URI>
         <VALUE>http://publications.europa.eu/resource/eli/reg_del/2026/2330/oj</VALUE>
         <TYPE>eli</TYPE>
         <IDENTIFIER>reg_del:2026:2330:oj</IDENTIFIER>
      </URI>
   </SAMEAS>
</NOTICE>`;

export const NOTICE_XML_32026D2858 = `<?xml version="1.0" encoding="UTF-8"?>
<NOTICE type="identifier">
   <URI>
      <VALUE>http://publications.europa.eu/resource/cellar/4423ce37-fe72-11f1-b38b-01aa75ed71a1</VALUE>
      <TYPE>cellar</TYPE>
      <IDENTIFIER>4423ce37-fe72-11f1-b38b-01aa75ed71a1</IDENTIFIER>
   </URI>
   <SAMEAS>
      <URI>
         <VALUE>http://publications.europa.eu/resource/eli/dec/2026/2858/oj</VALUE>
         <TYPE>eli</TYPE>
         <IDENTIFIER>dec:2026:2858:oj</IDENTIFIER>
      </URI>
   </SAMEAS>
   <SAMEAS>
      <URI>
         <VALUE>http://publications.europa.eu/resource/oj/L_202602858</VALUE>
         <TYPE>oj</TYPE>
         <IDENTIFIER>L_202602858</IDENTIFIER>
      </URI>
   </SAMEAS>
   <SAMEAS>
      <URI>
         <VALUE>http://publications.europa.eu/resource/celex/32026D2858</VALUE>
         <TYPE>celex</TYPE>
         <IDENTIFIER>32026D2858</IDENTIFIER>
      </URI>
   </SAMEAS>
</NOTICE>`;

export const NOTICE_XML_32016R0679R_01 = `<?xml version="1.0" encoding="UTF-8"?>
<NOTICE type="identifier">
   <URI>
      <VALUE>http://publications.europa.eu/resource/cellar/c0c14e1e-b043-11e6-aab7-01aa75ed71a1</VALUE>
      <TYPE>cellar</TYPE>
      <IDENTIFIER>c0c14e1e-b043-11e6-aab7-01aa75ed71a1</IDENTIFIER>
   </URI>
   <SAMEAS>
      <URI>
         <VALUE>http://publications.europa.eu/resource/eli/reg/2016/679/corrigendum/2016-11-22/oj</VALUE>
         <TYPE>eli</TYPE>
         <IDENTIFIER>reg:2016:679:corrigendum:2016-11-22:oj</IDENTIFIER>
      </URI>
   </SAMEAS>
   <SAMEAS>
      <URI>
         <VALUE>http://publications.europa.eu/resource/oj/JOL_2016_314_R_0011</VALUE>
         <TYPE>oj</TYPE>
         <IDENTIFIER>JOL_2016_314_R_0011</IDENTIFIER>
      </URI>
   </SAMEAS>
   <SAMEAS>
      <URI>
         <VALUE>http://publications.europa.eu/resource/celex/32016R0679R%2801%29</VALUE>
         <TYPE>celex</TYPE>
         <IDENTIFIER>32016R0679R(01)</IDENTIFIER>
      </URI>
   </SAMEAS>
</NOTICE>`;

export const NOTICE_XML_62025CC0391_1 = `<?xml version="1.0" encoding="UTF-8"?>
<NOTICE type="identifier">
   <URI>
      <VALUE>http://publications.europa.eu/resource/cellar/d2c1a7b7-fd4a-11f1-b38b-01aa75ed71a1</VALUE>
      <TYPE>cellar</TYPE>
      <IDENTIFIER>d2c1a7b7-fd4a-11f1-b38b-01aa75ed71a1</IDENTIFIER>
   </URI>
   <SAMEAS>
      <URI>
         <VALUE>http://publications.europa.eu/resource/celex/62025CC0391_1</VALUE>
         <TYPE>celex</TYPE>
         <IDENTIFIER>62025CC0391_1</IDENTIFIER>
      </URI>
   </SAMEAS>
   <SAMEAS>
      <URI>
         <VALUE>http://publications.europa.eu/resource/ecli/ECLI%3AEU%3AC%3A2026%3A488_1</VALUE>
         <TYPE>ecli</TYPE>
         <IDENTIFIER>ECLI:EU:C:2026:488_1</IDENTIFIER>
      </URI>
   </SAMEAS>
</NOTICE>`;

export const NOTICE_XML_62012CJ0131_SUM = `<?xml version="1.0" encoding="UTF-8"?>
<NOTICE type="identifier">
   <URI>
      <VALUE>http://publications.europa.eu/resource/cellar/dc91cd6b-a707-4fe9-a506-80282ecf5b81</VALUE>
      <TYPE>cellar</TYPE>
      <IDENTIFIER>dc91cd6b-a707-4fe9-a506-80282ecf5b81</IDENTIFIER>
   </URI>
   <SAMEAS>
      <URI>
         <VALUE>http://publications.europa.eu/resource/celex/62012CJ0131_SUM</VALUE>
         <TYPE>celex</TYPE>
         <IDENTIFIER>62012CJ0131_SUM</IDENTIFIER>
      </URI>
   </SAMEAS>
</NOTICE>`;

/** Captured live coreQuery row for 32026R2870 on a partial CELLAR SPARQL replica (2026-12-27). */
export const PARTIAL_CORE_ROW_32026R2870 = {
  type: { type: 'literal', value: '' },
  endOfValidity: { type: 'literal', value: '2028-04-20' },
  repealedBy: { type: 'literal', value: '' },
};

const XSD_INTEGER = 'http://www.w3.org/2001/XMLSchema#integer';

/** Captured live sentinel row from a full-replica zero-row metadata query (#299, 2026-12-28). */
export const FULL_ZERO_ROW_SENTINEL = {
  hasCelex: { type: 'literal', datatype: XSD_INTEGER, value: '1' },
};

/** Captured live sentinel row from a partial-replica metadata query (#299, 2026-12-28). */
export const PARTIAL_SENTINEL_ROW = {
  hasCelex: { type: 'literal', datatype: XSD_INTEGER, value: '0' },
};

/** Captured live actCitationQuery row for 32026R2870 on a full replica (2026-12-28). */
export const FULL_CITATION_ROW_32026R2870 = {
  actHasCelex: { type: 'literal', datatype: XSD_INTEGER, value: '1' },
  eli: { type: 'literal', value: 'http://data.europa.eu/eli/reg_impl/2026/2870/oj' },
  eliAlias: {
    type: 'literal',
    value: 'http://publications.europa.eu/resource/eli/reg_impl/2026/2870/oj',
  },
  datesOfEffect: {
    type: 'literal',
    value:
      '2026-12-24|{EV|http://publications.europa.eu/resource/authority/fd_335/EV}|%7BDATPUB%7Chttp%3A%2F%2Fpublications.europa.eu%2Fresource%2Fauthority%2Ffd_335%2FDATPUB%7D%20%2B1%20%7BV%7Chttp%3A%2F%2Fpublications.europa.eu%2Fresource%2Fauthority%2Ffd_335%2FV%7D%20%7BART%7Chttp%3A%2F%2Fpublications.europa.eu%2Fresource%2Fauthority%2Ffd_335%2FART%7D%202',
  },
  transposition: { type: 'literal', value: '' },
  ojIssue: { type: 'literal', value: '|||' },
  ojAct: {
    type: 'literal',
    value:
      '2026-12-23|http://publications.europa.eu/resource/authority/document-collection/OJ-L|2026|2870',
  },
  ojEnglishPages: { type: 'literal', value: '|' },
};

/** Captured live actCitationQuery row shape on a partial replica: dates only, no ELI/OJ (#299, 2026-12-28). */
export const PARTIAL_CITATION_ROW_32026R2870 = {
  actHasCelex: { type: 'literal', datatype: XSD_INTEGER, value: '0' },
  datesOfEffect: {
    type: 'literal',
    value:
      '2026-12-24|{EV|http://publications.europa.eu/resource/authority/fd_335/EV}|%7BDATPUB%7Chttp%3A%2F%2Fpublications.europa.eu%2Fresource%2Fauthority%2Ffd_335%2FDATPUB%7D%20%2B1%20%7BV%7Chttp%3A%2F%2Fpublications.europa.eu%2Fresource%2Fauthority%2Ffd_335%2FV%7D%20%7BART%7Chttp%3A%2F%2Fpublications.europa.eu%2Fresource%2Fauthority%2Ffd_335%2FART%7D%202',
  },
  transposition: { type: 'literal', value: '' },
  ojIssue: { type: 'literal', value: '|||' },
  ojAct: { type: 'literal', value: '|||' },
  ojEnglishPages: { type: 'literal', value: '|' },
};

/** Captured live national-measure rows for 72016L0680DEU_261768 on a full replica (2026-12-28). */
export const FULL_NATIONAL_ROWS_72016L0680DEU_261768 = [
  {
    field: { type: 'literal', value: 'journal' },
    value: { type: 'literal', value: 'Gesetz und Verordnungsblatt (Länder)' },
    hasCelex: { type: 'literal', datatype: XSD_INTEGER, value: '1' },
  },
  {
    field: { type: 'literal', value: 'pages' },
    value: { type: 'literal', value: '00418-00440' },
    hasCelex: { type: 'literal', datatype: XSD_INTEGER, value: '1' },
  },
  {
    field: { type: 'literal', value: 'notification_date' },
    value: { type: 'literal', value: '2018-08-07' },
    hasCelex: { type: 'literal', datatype: XSD_INTEGER, value: '1' },
  },
  {
    field: { type: 'literal', value: 'publication_date' },
    value: { type: 'literal', value: '2018-06-23' },
    hasCelex: { type: 'literal', datatype: XSD_INTEGER, value: '1' },
  },
  {
    field: { type: 'literal', value: 'number' },
    value: { type: 'literal', value: '16' },
    hasCelex: { type: 'literal', datatype: XSD_INTEGER, value: '1' },
  },
];
