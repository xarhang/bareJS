import { checkLimits } from './check-limit';
import type {
  UploadOptions,
  UploadedFile,
  UploadResult,
  UploadStreamOptions,
  UploadStreamPart
} from "./context";
import { readsForm } from "../utils/form-params";

const _sharedTextDecoder = new TextDecoder();

/** File systems allow 255 bytes, and apps often add a prefix. The extension stays. */
const MAX_SAFE_NAME = 200;

const toSafeName = (baseName: string): string => {
  const name = baseName.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '') || 'file';
  if (name.length <= MAX_SAFE_NAME) return name;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 && name.length - dot <= 20 ? name.slice(dot) : '';
  return name.slice(0, MAX_SAFE_NAME - ext.length) + ext;
};

/**
 * Buffered multipart/form-data upload parser with size, count, MIME type,
 * and path-traversal filename sanitization guards.
 */
export async function parseMultipartUpload(
  req: Request,
  readBodyWithLimit: (maxBytes: number) => Promise<Uint8Array>,
  options: UploadOptions = {}
): Promise<UploadResult> {

    const maxFileSize = options.maxFileSize ?? 5 * 1024 * 1024;
    const maxFiles = options.maxFiles ?? 10;
    checkLimits('ctx.upload()', { maxFileSize, maxFiles });
    const allowed = options.allowedTypes
      ? new Set(options.allowedTypes.map((t) => t.trim().toLowerCase()))
      : null;

    const ct = (req?.headers?.get('content-type') || '').toLowerCase();
    if (!ct.includes('multipart/form-data')) {
      throw Object.assign(new Error('Expected multipart/form-data'), { status: 400 });
    }

    const maxFieldTotal = maxFileSize > 0 ? maxFileSize : 1024 * 1024;
    const maxTotalBytes = maxFiles === 0 ? maxFieldTotal : maxFileSize * maxFiles;
    const maxRawBytes = maxTotalBytes + 65536;
    const contentLen = Number(req?.headers?.get('content-length') || 0);
    if (Number.isFinite(contentLen) && contentLen > maxRawBytes) {
      throw Object.assign(new Error('Payload Too Large'), { status: 413 });
    }

    let form: Awaited<ReturnType<Request['formData']>>;
    try {
      if (req.body) {
        const combined = await readBodyWithLimit(maxRawBytes);
        form = await readsForm(new Response(combined as any, { headers: req.headers })).formData();
      } else {
        form = await req.formData();
      }
    } catch (e: any) {
      if (e?.status === 413) throw e;
      throw Object.assign(new Error('Malformed multipart/form-data payload'), { status: 400 });
    }
    const fields: Record<string, string> = {};
    const files: UploadedFile[] = [];
    let totalBytes = 0;

    for (const [fieldName, value] of form.entries()) {
      if (typeof value === 'string') {
        totalBytes += Buffer.byteLength(value, 'utf-8');
        if (totalBytes > maxTotalBytes) {
          throw Object.assign(new Error(`Total upload size exceeds ${maxTotalBytes} bytes`), { status: 413 });
        }
        if (fieldName !== '__proto__' && fieldName !== 'constructor' && fieldName !== 'prototype') {
          fields[fieldName] = value;
        }
        continue;
      }

      const fileObj = value as unknown as File;
      if (files.length >= maxFiles) {
        throw Object.assign(new Error(`Too many files (max ${maxFiles})`), { status: 413 });
      }
      if (fileObj.size > maxFileSize) {
        throw Object.assign(new Error(`File exceeds max size of ${maxFileSize} bytes`), { status: 413 });
      }
      totalBytes += fileObj.size;
      if (totalBytes > maxTotalBytes) {
        throw Object.assign(new Error(`Total upload size exceeds ${maxTotalBytes} bytes`), { status: 413 });
      }
      const mime = (fileObj.type || '').split(';')[0]!.trim().toLowerCase();
      if (allowed && !allowed.has(mime)) {
        throw Object.assign(new Error(`Unsupported file type: ${fileObj.type || 'unknown'}`), { status: 415 });
      }

      const rawName = fileObj.name || 'file';
      const baseName = rawName.split(/[\\/]/).pop() || 'file';
      const safeName = toSafeName(baseName);

      files.push({
        fieldName,
        filename: rawName,
        safeName,
        type: fileObj.type,
        size: fileObj.size,
        file: fileObj
      });
    }

    return { fields, files };
}

/**
 * Streaming multipart/form-data async generator parser (constant O(chunk) memory).
 */
export async function* streamMultipartUpload(
  req: Request,
  options: UploadStreamOptions = {}
): AsyncGenerator<UploadStreamPart> {

    const maxFileSize = options.maxFileSize ?? 100 * 1024 * 1024;
    const maxFiles = options.maxFiles ?? 10;
    const maxFieldSize = options.maxFieldSize ?? 1024 * 1024;
    checkLimits('ctx.uploadStream()', { maxFileSize, maxFiles, maxFieldSize });
    const allowed = options.allowedTypes
      ? new Set(options.allowedTypes.map((t) => t.trim().toLowerCase()))
      : null;

    const ct = req?.headers?.get('content-type') || '';
    if (!ct.toLowerCase().includes('multipart/form-data')) {
      throw Object.assign(new Error('Expected multipart/form-data'), { status: 400 });
    }
    const bMatch = ct.match(/(?:^|[;\s])boundary=(?:"([^"]+)"|([^;\s]+))/i);
    const boundary = bMatch?.[1] || bMatch?.[2];
    if (!boundary) {
      throw Object.assign(new Error('Missing multipart boundary'), { status: 400 });
    }
    // RFC 2046 limit. Searching costs up to body size x boundary length, so a long one is a DoS vector.
    if (boundary.length > 70) {
      throw Object.assign(new Error('Multipart boundary too long'), { status: 400 });
    }

    if (!req.body) {
      throw Object.assign(new Error('Malformed multipart/form-data payload'), { status: 400 });
    }

    const encoder = new TextEncoder();
    const firstBoundary = encoder.encode(`--${boundary}`);
    const partBoundary = encoder.encode(`\r\n--${boundary}`);
    const crlfcrlf = encoder.encode('\r\n\r\n');

    const indexOfBytes = (haystack: Uint8Array, needle: Uint8Array, from = 0): number => {
      const nLen = needle.byteLength;
      const limit = haystack.byteLength - nLen;
      const first = needle[0]!;
      let i = from;
      while (i <= limit) {
        const pos = haystack.indexOf(first, i);
        if (pos === -1 || pos > limit) return -1;
        let match = true;
        for (let j = 1; j < nLen; j++) {
          if (haystack[pos + j] !== needle[j]) {
            match = false;
            break;
          }
        }
        if (match) return pos;
        i = pos + 1;
      }
      return -1;
    };

    const isBoundarySuffix = (h: Uint8Array, after: number): 'ok' | 'need_more' | 'no' => {
      if (after >= h.byteLength) return eof ? 'no' : 'need_more';
      const b0 = h[after]!;
      if (b0 === 0x0a) return 'ok';
      if (b0 === 0x0d || b0 === 0x2d) {
        if (after + 1 >= h.byteLength) return eof ? 'no' : 'need_more';
        return h[after + 1] === (b0 === 0x0d ? 0x0a : 0x2d) ? 'ok' : 'no';
      }
      if (b0 === 0x20 || b0 === 0x09) {
        let p = after;
        while (p < h.byteLength && p - after < 64 && (h[p] === 0x20 || h[p] === 0x09)) p++;
        if (p >= h.byteLength) return eof ? 'no' : 'need_more';
        if (h[p] === 0x0a) return 'ok';
        if (h[p] === 0x0d) {
          if (p + 1 >= h.byteLength) return eof ? 'no' : 'need_more';
          return h[p + 1] === 0x0a ? 'ok' : 'no';
        }
      }
      return 'no';
    };

    const findVerifiedBoundary = (haystack: Uint8Array, needle: Uint8Array, start = 0): { idx: number; needMore: boolean } => {
      let from = start;
      while (from <= haystack.byteLength - needle.byteLength) {
        const pos = indexOfBytes(haystack, needle, from);
        if (pos === -1) return { idx: -1, needMore: false };
        const st = isBoundarySuffix(haystack, pos + needle.byteLength);
        if (st === 'ok') return { idx: pos, needMore: false };
        if (st === 'need_more') return { idx: -1, needMore: true };
        from = pos + 1;
      }
      return { idx: -1, needMore: false };
    };

    let growBuf: ArrayBuffer | null = null;
    const concatBytes = (a: Uint8Array, b: Uint8Array): Uint8Array => {
      if (a.byteLength === 0) return b;
      if (b.byteLength === 0) return a;
      const total = a.byteLength + b.byteLength;
      const end = a.byteOffset + total;
      // `a` always ends where the used part of growBuf ends, so appending in place overwrites nothing
      if (growBuf && a.buffer === growBuf && end <= growBuf.byteLength) {
        const joined = new Uint8Array(growBuf, a.byteOffset, total);
        joined.set(b, a.byteLength);
        return joined;
      }
      // Leave room to grow once a part spans many chunks, or small chunks would copy it over and over
      growBuf = a.byteLength > 4096 ? new ArrayBuffer(total * 2) : null;
      const out = growBuf ? new Uint8Array(growBuf, 0, total) : new Uint8Array(total);
      out.set(a, 0);
      out.set(b, a.byteLength);
      return out;
    };

    const reader = req.body.getReader();
    let buf: Uint8Array = new Uint8Array(0);
    let eof = false;

    const advancePastBoundary = (pos: number, needleLen: number): void => {
      let after = pos + needleLen;
      while (after < buf.byteLength && (buf[after] === 0x20 || buf[after] === 0x09)) after++;
      buf = buf.subarray(after);
    };

    // Only one caller at a time: the loop over the parts waits for a pull() before it reads on
    const readMore = async (): Promise<boolean> => {
      if (eof) return false;
      const { done, value } = await reader.read();
      if (done || !value) {
        eof = true;
        return false;
      }
      buf = concatBytes(buf, value);
      return true;
    };

    const ensureBytes = async (minLen: number): Promise<boolean> => {
      while (buf.byteLength < minLen) {
        if (!(await readMore())) return false;
      }
      return true;
    };

    const parseDispositionParams = (headerVal: string): { name?: string; filename?: string } => {
      let name: string | undefined;
      let filename: string | undefined;
      let filenameStar: string | undefined;
      const len = headerVal.length;
      let i = headerVal.indexOf(';');
      while (i !== -1 && i < len) {
        i++;
        while (i < len && (headerVal[i] === ' ' || headerVal[i] === '\t')) i++;
        const eq = headerVal.indexOf('=', i);
        if (eq === -1) break;
        const key = headerVal.slice(i, eq).trim().toLowerCase();
        i = eq + 1;
        while (i < len && (headerVal[i] === ' ' || headerVal[i] === '\t')) i++;
        let val = '';
        if (i < len && headerVal[i] === '"') {
          i++;
          while (i < len && headerVal[i] !== '"') {
            if (headerVal[i] === '\\' && i + 1 < len) {
              val += headerVal[i + 1];
              i += 2;
            } else {
              val += headerVal[i];
              i++;
            }
          }
          if (i < len && headerVal[i] === '"') i++;
          i = headerVal.indexOf(';', i);
        } else {
          const nextSemi = headerVal.indexOf(';', i);
          val = (nextSemi === -1 ? headerVal.slice(i) : headerVal.slice(i, nextSemi)).trim();
          i = nextSemi;
        }
        if (key === 'name' && name === undefined) name = val;
        else if (key === 'filename' && filename === undefined) filename = val;
        else if (key === 'filename*' && filenameStar === undefined) {
          const q1 = val.indexOf("'");
          const q2 = q1 === -1 ? -1 : val.indexOf("'", q1 + 1);
          const encoded = q2 !== -1 ? val.slice(q2 + 1) : val;
          try { filenameStar = decodeURIComponent(encoded); } catch { filenameStar = encoded; }
        }
      }
      return { name, filename: filenameStar ?? filename };
    };

    let fileCount = 0;
    let fieldCount = 0;
    const maxFields = (options as any).maxFields ?? 1000;
    const maxPreambleBytes = 65536;
    const maxEpilogueBytes = 65536;
    const preambleWindow = maxPreambleBytes + firstBoundary.byteLength + 66;

    try {
      // 1. Find initial boundary (cap preamble bytes to prevent infinite-stream DoS)
      let preambleBytes = 0;
      while (true) {
        // One chunk can hold the whole body, so never search past the preamble limit
        const found = findVerifiedBoundary(buf.subarray(0, preambleWindow), firstBoundary);
        if (found.idx !== -1) {
          if (preambleBytes + found.idx > maxPreambleBytes) {
            throw Object.assign(new Error('Multipart preamble too large'), { status: 413 });
          }
          advancePastBoundary(found.idx, firstBoundary.byteLength);
          break;
        }
        if ((!found.needMore || buf.byteLength > preambleWindow) && buf.byteLength > firstBoundary.byteLength + 2) {
          const discard = buf.byteLength - (firstBoundary.byteLength + 2);
          preambleBytes += discard;
          if (preambleBytes > maxPreambleBytes) {
            throw Object.assign(new Error('Multipart preamble too large'), { status: 413 });
          }
          buf = buf.subarray(discard);
        }
        if (!(await readMore())) {
          throw Object.assign(new Error('Malformed multipart/form-data payload'), { status: 400 });
        }
      }

      // Check for immediate closing "--" or "\r\n"
      while (true) {
        if (!(await ensureBytes(1))) {
          throw Object.assign(new Error('Malformed multipart/form-data payload'), { status: 400 });
        }
        if (buf[0] === 0x0a) {
          buf = buf.subarray(1);
        } else {
          if (!(await ensureBytes(2))) {
            throw Object.assign(new Error('Malformed multipart/form-data payload'), { status: 400 });
          }
          if (buf[0] === 0x2d && buf[1] === 0x2d) {
            // Read the CRLF and any epilogue. After an early answer to a request with `Connection: close`,
            // the server closes the connection while the client still sends, and the client may lose the answer.
            let epilogueBytes = 0;
            do {
              epilogueBytes += buf.byteLength;
              buf = buf.subarray(buf.byteLength);
            } while (epilogueBytes <= maxEpilogueBytes && (await readMore()));
            return;
          }
          if (buf[0] === 0x0d && buf[1] === 0x0a) {
            buf = buf.subarray(2);
          } else {
            throw Object.assign(new Error('Malformed multipart/form-data payload'), { status: 400 });
          }
        }

        // 2. Read part headers up to \r\n\r\n (cap at 16KB)
        let hdrEnd = -1;
        let hdrScanned = 0;
        while (true) {
          hdrEnd = indexOfBytes(buf, crlfcrlf, hdrScanned);
          if (hdrEnd !== -1) {
            if (hdrEnd > 16384) {
              throw Object.assign(new Error('Multipart header too large'), { status: 400 });
            }
            break;
          }
          // The last 3 bytes can be the start of the blank line
          if (buf.byteLength > 16384 + 3) {
            throw Object.assign(new Error('Multipart header too large'), { status: 400 });
          }
          hdrScanned = Math.max(0, buf.byteLength - 3);
          if (!(await readMore())) {
            throw Object.assign(new Error('Malformed multipart/form-data payload'), { status: 400 });
          }
        }

        const headerText = _sharedTextDecoder.decode(buf.subarray(0, hdrEnd));
        buf = buf.subarray(hdrEnd + 4);

        let fieldName = '';
        let filename: string | undefined;
        let partContentType = 'application/octet-stream';

        for (const line of headerText.split('\r\n')) {
          const colon = line.indexOf(':');
          if (colon === -1) continue;
          const k = line.slice(0, colon).trim().toLowerCase();
          const v = line.slice(colon + 1).trim();
          if (k === 'content-disposition') {
            const parsed = parseDispositionParams(v);
            if (parsed.name !== undefined) fieldName = parsed.name;
            if (parsed.filename !== undefined) filename = parsed.filename;
          } else if (k === 'content-type') {
            partContentType = v;
          }
        }

        if (filename === undefined) {
          // 3a. Text field part
          if (fieldCount >= maxFields) {
            throw Object.assign(new Error(`Too many fields (max ${maxFields})`), { status: 413 });
          }
          fieldCount++;
          let scanned = 0;
          while (true) {
            const found = findVerifiedBoundary(buf, partBoundary, scanned);
            if (found.idx !== -1) {
              if (found.idx > maxFieldSize) {
                throw Object.assign(new Error(`Field size exceeds ${maxFieldSize} bytes`), { status: 413 });
              }
              const val = _sharedTextDecoder.decode(buf.subarray(0, found.idx));
              advancePastBoundary(found.idx, partBoundary.byteLength);
              if (fieldName !== '__proto__' && fieldName !== 'constructor' && fieldName !== 'prototype') {
                yield { type: 'field', fieldName, value: val };
              }
              break;
            }
            // A boundary and the padding after it can still be split across chunks
            scanned = Math.max(0, buf.byteLength - partBoundary.byteLength - 66);
            if (scanned > maxFieldSize) {
              throw Object.assign(new Error(`Field size exceeds ${maxFieldSize} bytes`), { status: 413 });
            }
            if (!(await readMore())) {
              throw Object.assign(new Error('Malformed multipart/form-data payload'), { status: 400 });
            }
          }
        } else {
          // 3b. File part (streamed with backpressure)
          if (fileCount >= maxFiles) {
            throw Object.assign(new Error(`Too many files (max ${maxFiles})`), { status: 413 });
          }
          fileCount++;

          const mime = (partContentType || '').split(';')[0]!.trim().toLowerCase();
          if (allowed && !allowed.has(mime)) {
            throw Object.assign(new Error(`Unsupported file type: ${partContentType || 'unknown'}`), { status: 415 });
          }

          const baseName = filename.split(/[\\/]/).pop() || 'file';
          const safeName = toSafeName(baseName);

          let fileBytes = 0;
          let boundaryConsumed = false;
          let streamDone = false;
          let streamCancelled = false;
          let streamErrored: any = null;
          let skipped = false;
          let pulling: Promise<void> | null = null;
          let fileController!: ReadableStreamDefaultController<Uint8Array>;
          const keepTail = partBoundary.byteLength + 2;

          const pullFile = async (controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> => {
            while (!streamCancelled) {
              const found = findVerifiedBoundary(buf, partBoundary);
              if (found.idx !== -1) {
                const slice = buf.subarray(0, found.idx);
                fileBytes += slice.byteLength;
                if (fileBytes > maxFileSize) {
                  streamErrored = Object.assign(new Error(`File exceeds max size of ${maxFileSize} bytes`), { status: 413 });
                  controller.error(streamErrored);
                  return;
                }
                if (slice.byteLength > 0) controller.enqueue(slice);
                advancePastBoundary(found.idx, partBoundary.byteLength);
                boundaryConsumed = true;
                streamDone = true;
                controller.close();
                return;
              }

              if (!found.needMore) {
                const safeLen = buf.byteLength - keepTail;
                if (safeLen > 0) {
                  const slice = buf.subarray(0, safeLen);
                  fileBytes += slice.byteLength;
                  if (fileBytes > maxFileSize) {
                    streamErrored = Object.assign(new Error(`File exceeds max size of ${maxFileSize} bytes`), { status: 413 });
                    controller.error(streamErrored);
                    return;
                  }
                  buf = buf.subarray(safeLen);
                  controller.enqueue(slice);
                  return;
                }
              }

              if (!(await readMore())) {
                streamErrored = Object.assign(new Error('Malformed multipart/form-data payload'), { status: 400 });
                controller.error(streamErrored);
                return;
              }
            }
          };

          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              fileController = controller;
            },
            pull(controller) {
              if (skipped) return;
              pulling = pullFile(controller).finally(() => { pulling = null; });
              return pulling;
            },
            cancel() {
              streamCancelled = true;
              streamDone = true;
            }
          });

          yield {
            type: 'file',
            fieldName,
            filename,
            safeName,
            contentType: partContentType,
            stream
          };

          if (streamErrored) throw streamErrored;

          // If consumer didn't drain or cancel the stream, consume via stream reader first
          if (!streamDone && !streamCancelled && !stream.locked) {
            try {
              const sr = stream.getReader();
              while (true) {
                const { done } = await sr.read();
                if (done) break;
              }
              sr.releaseLock();
            } catch (e) {
              if (streamErrored) throw streamErrored;
              throw e;
            }
          }

          // From here on only this loop may take bytes: a pull() that goes on would eat the parts that follow
          skipped = true;
          if (pulling) await pulling;
          if (streamErrored) throw streamErrored;
          if (!streamDone) {
            // Locked and not read to its end. An error, because a normal end would look like a whole file.
            fileController.error(new Error('This file was not read to its end before the next part was asked for'));
          }

          // If stream was cancelled (or locked) before reaching partBoundary, drain remaining file bytes
          // up to partBoundary while still enforcing maxFileSize so cancelled tails cannot smuggle parts.
          if (!boundaryConsumed) {
            while (true) {
              const found = findVerifiedBoundary(buf, partBoundary);
              if (found.idx !== -1) {
                fileBytes += found.idx;
                if (fileBytes > maxFileSize) {
                  throw Object.assign(new Error(`File exceeds max size of ${maxFileSize} bytes`), { status: 413 });
                }
                advancePastBoundary(found.idx, partBoundary.byteLength);
                boundaryConsumed = true;
                break;
              }
              if (!found.needMore) {
                const safeLen = buf.byteLength - keepTail;
                if (safeLen > 0) {
                  fileBytes += safeLen;
                  if (fileBytes > maxFileSize) {
                    throw Object.assign(new Error(`File exceeds max size of ${maxFileSize} bytes`), { status: 413 });
                  }
                  buf = buf.subarray(safeLen);
                }
              }
              if (!(await readMore())) {
                throw Object.assign(new Error('Malformed multipart/form-data payload'), { status: 400 });
              }
            }
          }
        }
      }
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
}
