import { ChunkList } from './read-body';
import { readsForm } from '../utils/form-params';
import { BODY_BYTES } from './context';

const { versions } = (globalThis as any).process ?? {};
const ON_NODE = versions?.node !== undefined && versions.bun === undefined && versions.deno === undefined;
const ON_DENO = versions?.deno !== undefined;
const EMPTY = new Uint8Array(0);
const decoder = new TextDecoder('utf-8');
const decode = ON_NODE
  ? (bytes: Uint8Array): string => {
      const start = bytes.byteLength > 2 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
      return Buffer.from(bytes.buffer, bytes.byteOffset + start, bytes.byteLength - start).toString('utf8');
    }
  : (bytes: Uint8Array): string => decoder.decode(bytes);

/**
 * Reads the stream of a request that nobody has read yet, and keeps its chunks in a `ChunkList`. A client can send a
 * body in chunks of one byte, and the readers of the runtime keep an object for each chunk until the body is complete.
 */
async function collect(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = body.getReader();
  const first = await reader.read();
  if (first.done) return EMPTY;
  const second = await reader.read();
  if (second.done) return first.value ?? EMPTY;
  const chunks = new ChunkList();
  if (first.value) chunks.add(first.value);
  if (second.value) chunks.add(second.value);
  while (true) {
    const { done, value } = await reader.read();
    if (done) return chunks.bytes();
    if (value) chunks.add(value);
  }
}

/** Not the shared buffer of a runtime: `bytes` may be a view of it. */
const copyBuffer = (bytes: Uint8Array): ArrayBuffer => {
  if (bytes.byteLength === 0) return new ArrayBuffer(0);
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? (bytes.buffer as ArrayBuffer)
    : (bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
};

const copyBytes = (bytes: Uint8Array): Uint8Array => {
  if (bytes.byteLength === 0) return new Uint8Array(0);
  return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? bytes
    : new Uint8Array(bytes);
};

const proto = Request.prototype;
const protoArrayBuffer = proto.arrayBuffer;
const protoText = proto.text;
const protoJson = proto.json;
const protoBlob = proto.blob;
const protoFormData = proto.formData;
const protoClone = proto.clone;
const protoBytes: ((this: Request) => Promise<Uint8Array>) | undefined = (proto as any).bytes;

const isFresh = (req: Request): boolean => req.body !== null && !req.bodyUsed && !req.body.locked;

async function readArrayBuffer(this: Request): Promise<ArrayBuffer> {
  return isFresh(this) ? copyBuffer(await collect(this.body!)) : protoArrayBuffer.call(this);
}

async function readText(this: Request): Promise<string> {
  return isFresh(this) ? decode(await collect(this.body!)) : protoText.call(this);
}

async function readJson(this: Request): Promise<any> {
  return isFresh(this) ? JSON.parse(decode(await collect(this.body!))) : protoJson.call(this);
}

async function readBlob(this: Request): Promise<Blob> {
  if (!isFresh(this)) return protoBlob.call(this);
  const b = await collect(this.body!);
  const ct = this.headers.get('content-type');
  return new Response(b as any, ct === null ? undefined : { headers: { 'content-type': ct } }).blob();
}

async function readFormData(this: Request): Promise<any> {
  if (!isFresh(this)) return protoFormData.call(this);
  const b = await collect(this.body!);
  const ct = this.headers.get('content-type');
  return new Response(b as any, ct === null ? undefined : { headers: { 'content-type': ct } }).formData();
}

async function readBytes(this: Request): Promise<Uint8Array> {
  return isFresh(this) ? copyBytes(await collect(this.body!)) : protoBytes!.call(this);
}

function clonePlain(this: Request): Request {
  return readsWholeBody(protoClone.call(this));
}

function cloneWithForm(this: Request): Request {
  return readsWholeBody(readsForm(protoClone.call(this)));
}

const BASE_PROPS: PropertyDescriptorMap = {
  arrayBuffer: { configurable: true, writable: true, value: readArrayBuffer },
  text: { configurable: true, writable: true, value: readText },
  json: { configurable: true, writable: true, value: readJson },
  blob: { configurable: true, writable: true, value: readBlob },
  ...(typeof protoBytes === 'function' ? { bytes: { configurable: true, writable: true, value: readBytes } } : {})
};

const PLAIN_PROPS: PropertyDescriptorMap = {
  ...BASE_PROPS,
  formData: { configurable: true, writable: true, value: readFormData },
  clone: { configurable: true, writable: true, value: clonePlain }
};

// A `formData()` that is set already (a urlencoded form on Node.js) reads through `arrayBuffer()` above
const FORM_PROPS: PropertyDescriptorMap = {
  ...BASE_PROPS,
  clone: { configurable: true, writable: true, value: cloneWithForm }
};

/**
 * Lets `text()`, `json()`, `arrayBuffer()`, `blob()`, `bytes()` and `formData()` of a request read the body through
 * `ChunkList`, also after `clone()`. When the body is used up, locked or missing, the runtime answers, so errors stay
 * the same.
 */
export const readsWholeBody = <T extends Request>(source: T): T => {
  if (!Object.isExtensible(source) || Object.hasOwn(source, 'arrayBuffer')) return source;
  Object.defineProperties(source, Object.hasOwn(source, 'formData') ? FORM_PROPS : PLAIN_PROPS);
  return source;
};

/** For `app.fetch()`, which also gets requests from `Deno.serve()` or another server. */
export const readsWholeBodyOf = (req: Request): void => {
  if ((ON_NODE || ON_DENO) && req instanceof Request && req.method !== 'GET' && req.method !== 'HEAD' && !(BODY_BYTES in req)) {
    readsWholeBody(req);
  }
};
