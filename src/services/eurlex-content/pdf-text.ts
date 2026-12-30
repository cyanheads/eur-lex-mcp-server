/**
 * @fileoverview Extract one CELLAR PDF manifestation in stream order, atomically.
 * @module services/eurlex-content/pdf-text
 */
import { McpError } from '@cyanheads/mcp-ts-core/errors';
import { DEFAULT_BINARY_PARSER_MAX_BYTES, pdfParser } from '@cyanheads/mcp-ts-core/utils';

/** Download only CELLAR item URLs. Never follow a redirect supplied by an index. */
export function isPdfItem(url: string): boolean {
  const parsed = URL.parse(url);
  if (!parsed) return false;
  return (
    parsed.hostname === 'publications.europa.eu' &&
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    !parsed.username &&
    !parsed.password &&
    !parsed.port &&
    !parsed.search &&
    !parsed.hash &&
    /^\/resource\/cellar\/[a-zA-Z0-9.-]+\/DOC[_-]?\d+$/i.test(parsed.pathname)
  );
}

type PdfRead = { kind: 'content'; text: string } | { kind: 'failed'; notice: string };

/** CELLAR refused the file, or it holds no text this server can read: a later call reads the same. */
const UNREADABLE = {
  kind: 'failed',
  notice: 'The text of the PDF could not be read. Consult the linked PDF.',
} as const;

/** CELLAR did not deliver the file this time, so a later call can still read it. */
const NOT_RETURNED = {
  kind: 'failed',
  notice:
    'The text of the PDF could not be read because CELLAR did not return the file. Consult the linked PDF, or call again to retry.',
} as const;

/** True for a status CELLAR also gives a file it can serve: its throttle (202, 429) or an outage. */
function mayClear(status: number): boolean {
  return status === 202 || status === 429 || status >= 500;
}

/** Bound the entire download, including chunked responses without Content-Length. */
async function readPart(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  remaining: number,
) {
  const response = await fetch(url, { headers, signal, redirect: 'manual' });
  const { status } = response;
  const pdf =
    response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() === 'application/pdf';
  if (!response.body) return { status, pdf, bytes: new Uint8Array() };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (Number(response.headers.get('content-length')) > remaining) return { status, pdf };
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > remaining) return { status, pdf };
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return { status, pdf, bytes: new Uint8Array(Buffer.concat(chunks, size)) };
}

/** Settles when the last extraction queued has ended. */
let lastExtraction = Promise.resolve();

/**
 * Extract one file's text after every extraction already queued. An open document
 * keeps its pages and fonts in memory, and all extractions share one thread, so two at
 * once would hold more and finish no sooner. A cancelled waiter leaves immediately,
 * but the next waiter must still wait for the active extraction.
 */
async function extractInTurn(bytes: Uint8Array, caller: AbortSignal) {
  const previous = lastExtraction;
  const slot = Promise.withResolvers<void>();
  lastExtraction = previous.then(() => slot.promise);
  const cancelled = Promise.withResolvers<void>();
  const leave = () => cancelled.resolve();
  caller.addEventListener('abort', leave, { once: true });
  try {
    await Promise.race([previous, cancelled.promise]);
    caller.throwIfAborted();
    return await pdfParser.extractText(bytes, { maxImageSize: 0 });
  } finally {
    caller.removeEventListener('abort', leave);
    slot.resolve();
  }
}

/**
 * Read a PDF's text, every part or none. A secondary read: any failure of it is a
 * `failed` result saying whether a later call can help, never a throw, and only the
 * caller's own cancellation ends the call. `deadlineAtMs` bounds the fetching of all parts
 * together; extraction cannot be interrupted, so the text of a part fetched in time is
 * kept however long it took. The parser input budget applies across all parts as well.
 */
export async function readPdfText(
  items: readonly { url: string }[],
  headers: Record<string, string>,
  deadlineAtMs: number,
  caller: AbortSignal,
  challenge: (head: string) => boolean,
): Promise<PdfRead> {
  let remaining = DEFAULT_BINARY_PARSER_MAX_BYTES;
  const parts: string[] = [];
  for (const { url } of items) {
    caller.throwIfAborted();
    const remainingMs = deadlineAtMs - Date.now();
    if (remainingMs <= 0) return NOT_RETURNED;
    const signal = AbortSignal.any([caller, AbortSignal.timeout(remainingMs)]);
    let part: Awaited<ReturnType<typeof readPart>>;
    try {
      part = await readPart(url, headers, signal, remaining);
    } catch {
      // The fetch or its body failed: a refused or dropped connection, or the deadline.
      caller.throwIfAborted();
      return NOT_RETURNED;
    }
    caller.throwIfAborted();
    if (signal.aborted || mayClear(part.status)) return NOT_RETURNED;
    if (!part.bytes) {
      if (part.status !== 200 || !part.pdf) return UNREADABLE;
      return {
        kind: 'failed',
        notice: `The text of the PDF could not be read because its files exceed the ${DEFAULT_BINARY_PARSER_MAX_BYTES / 1024 ** 2} MiB extraction limit. Consult the linked PDF.`,
      };
    }
    if (challenge(new TextDecoder().decode(part.bytes.subarray(0, 4096)))) return NOT_RETURNED;
    if (part.status !== 200 || !part.pdf || !part.bytes.length) return UNREADABLE;
    remaining -= part.bytes.length;
    try {
      const result = await extractInTurn(part.bytes, caller);
      caller.throwIfAborted();
      const text = typeof result.text === 'string' ? result.text : result.text.join('\n\n');
      if (!text.trim())
        return {
          kind: 'failed',
          notice: 'The PDF has no extractable text in at least one file. Consult the linked PDF.',
        };
      parts.push(text);
    } catch (error) {
      caller.throwIfAborted();
      if (error instanceof McpError && error.data?.reason === 'pdf_text_extract_failed')
        return UNREADABLE;
      throw error;
    }
  }
  return { kind: 'content', text: parts.join('\n\n') };
}
