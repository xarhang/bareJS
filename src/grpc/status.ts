/** Standard gRPC status codes (0..16). */
export const GrpcStatus = {
  OK: 0,
  CANCELLED: 1,
  UNKNOWN: 2,
  INVALID_ARGUMENT: 3,
  DEADLINE_EXCEEDED: 4,
  NOT_FOUND: 5,
  ALREADY_EXISTS: 6,
  PERMISSION_DENIED: 7,
  RESOURCE_EXHAUSTED: 8,
  FAILED_PRECONDITION: 9,
  ABORTED: 10,
  OUT_OF_RANGE: 11,
  UNIMPLEMENTED: 12,
  INTERNAL: 13,
  UNAVAILABLE: 14,
  DATA_LOSS: 15,
  UNAUTHENTICATED: 16
} as const;

/** Numeric union of all standard gRPC status codes (`0..16`). */
export type GrpcStatusCode = (typeof GrpcStatus)[keyof typeof GrpcStatus];

/** Metadata map sent as HTTP/2 headers or trailers on a gRPC call. */
export type GrpcMetadata = Record<string, string | string[]>;

/** Error carrying a standard gRPC status code and percent-encoded message details. */
export class GrpcError extends Error {
  public readonly status: GrpcStatusCode;
  public readonly details: string;
  public readonly metadata?: GrpcMetadata;

  public constructor(status: GrpcStatusCode, details: string = '', metadata?: GrpcMetadata) {
    super(details || `gRPC error ${status}`);
    this.name = 'GrpcError';
    this.status = status;
    this.details = details;
    if (metadata !== undefined) this.metadata = metadata;
  }
}

/**
 * Parses a `grpc-timeout` header value (units `H`, `M`, `S`, `m`, `u`, `n`) into milliseconds.
 * Returns `undefined` when missing or malformed.
 */
export function parseGrpcTimeout(header: string | undefined): number | undefined {
  if (typeof header !== 'string' || header.length < 2) return undefined;
  const unit = header.charAt(header.length - 1);
  const raw = header.slice(0, -1);
  if (!/^\d{1,8}$/.test(raw)) return undefined;
  const value = Number(raw);
  switch (unit) {
    case 'H': return value * 3_600_000;
    case 'M': return value * 60_000;
    case 'S': return value * 1000;
    case 'm': return value;
    case 'u': return Math.ceil(value / 1000);
    case 'n': return Math.ceil(value / 1_000_000);
    default: return undefined;
  }
}

/** Formats a timeout in milliseconds as a valid `grpc-timeout` header value (at most 8 digits). */
export function formatGrpcTimeout(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '1m';
  const clamped = Math.ceil(ms);
  if (clamped <= 99_999_999) return `${clamped}m`;
  const seconds = Math.ceil(clamped / 1000);
  if (seconds <= 99_999_999) return `${seconds}S`;
  const minutes = Math.ceil(seconds / 60);
  if (minutes <= 99_999_999) return `${minutes}M`;
  return `${Math.min(99_999_999, Math.ceil(minutes / 60))}H`;
}

/** Encodes a `grpc-message` trailer value per the gRPC over HTTP/2 percent-encoding rules. */
export function encodeGrpcMessage(message: string): string {
  const safe =
    typeof (message as any).toWellFormed === 'function'
      ? (message as any).toWellFormed()
      : message.replace(/[\uD800-\uDFFF]/g, '\uFFFD');
  // Only "%" and what is not printable ASCII: grpc-js decodes with decodeURI(), which leaves "%3A" and "%2F" as they are
  return safe
    .replace(/[^\x20-\x24\x26-\x7e]+/g, (part: string) => encodeURIComponent(part))
    // HTTP/2 allows no space at either end of a value: Node.js and Bun drop the whole field
    .replace(/^ | $/g, '%20');
}

/** Decodes a percent-encoded `grpc-message` trailer value safely. */
export function decodeGrpcMessage(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
