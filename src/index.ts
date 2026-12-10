/**
 * BareJS core web framework entrypoint for Bun, Node.js, and Deno.
 *
 * @module
 */

/**
 * BareJS: The Metal of Web Frameworks
 * All comments must be in English [2026-01-06]
 * Built for Bun with Mechanical Sympathy
 * Optimized to outperform competitors by 55% [2026-01-05]
 */

// --- 1. Core Engine ---
export { BareJS, normalizePoolSize, type BareJSOptions, type MacroDefinition, type WebSocketRouteHandler, type CronOptions, type NotFoundResponse } from './core/bare';
export { BareRouter, type InferSchema, type InferResponseSuccess, type InferResponseError, type PrefixRoutes } from './core/router';

/**
 * Plugin Interface for BareJS
 */
export interface BarePlugin {
  /** Optional plugin name for automatic deduplication when `.use()` is called multiple times. */
  name?: string;
  /** Optional deduplication seed (plugins with the same `name` and `seed` install only once). */
  seed?: unknown;
  install: (app: any) => void;
}

// --- 2. Context & Types ---
export { Context } from './core/context';
export type {
  Middleware,
  Handler,
  Next,
  Params,
  ProblemDetails,
  AuthUser,
  CookieOptions,
  UploadOptions,
  UploadedFile,
  UploadResult,
  UploadStreamOptions,
  UploadStreamPart
} from './core/context';

// --- 3. The Validation Suite (Builders) ---
import { Type } from "@sinclair/typebox";
export { Type, Type as T, Type as TypeBox };

// --- 4. The Validation Suite (Engines / Middleware) ---
import { typebox, zod, native, standard, validate, schemaValidator, createResponseFilter, isStatusResponseMap, Z, type RouteSchemas, type RouteDetail, type StandardSchemaV1 } from './security/validators';
export { 
  // TypeBox Engine
  typebox, 
  typebox as t, 
  // Zod Engine & Builder
  zod, 
  zod as z, 
  Z, 
  Z as Zod,
  // Native Engine
  native, 
  native as n,
  // Standard Schema v1 Engine (Valibot, ArkType, Zod 4, Effect, etc.)
  standard,
  // Auto-Detect Engine
  validate, 
  validate as v,
  // Unified Route Schema Engine (body, query, params, headers, response, detail, maxBodySize)
  schemaValidator,
  createResponseFilter,
  isStatusResponseMap,
  type RouteSchemas,
  type RouteDetail,
  type StandardSchemaV1
};

// --- 5. Middlewares & Utilities ---
export { logger, type LoggerOptions, type LogEntry } from './utils/logger';
export { healthcheck, type HealthcheckOptions, type HealthCheckFn } from './utils/health';
export { cors, type CorsOptions } from './security/cors';
export { csrf, type CsrfOptions } from './security/csrf';
export { timeout, type TimeoutOptions } from './security/timeout';
export { rateLimit, type RateLimitOptions } from './security/rateLimit';
export { idempotency, createSingleflight, type IdempotencyOptions, type Singleflight } from './security/idempotency';
export {
  redisStore,
  type SecurityStore,
  type BareStore,
  type RateLimitStore,
  type IdempotencyStore,
  type CachedIdempotentEntry,
  type RevocationStore,
  type RedisStoreOptions,
} from './security/store';
export { circuitBreaker, type CircuitBreakerOptions, type CircuitState } from './security/resilience';
export { securityHeaders, type SecurityHeadersOptions } from './security/headers';
export { staticFile, type StaticOptions, type StaticMetadataCacheOptions } from './utils/static';
export { file, type FileResponseOptions } from './utils/file';
export { compress, type CompressOptions, type CompressionEncoding } from './utils/compress';
export { generateOpenAPISpec, renderDocsHTML, type OpenAPIOptions } from './utils/openapi';
export { tracing, serverTiming, type TracingOptions, type TracingSpan } from './utils/tracing';
export { html, raw, escapeHtml, type HtmlString } from './utils/html';
export { etag, type EtagOptions } from './utils/etag';

// --- 6. Authentication (Bun Native) ---
// Always deploy using process.env [2026-01-06]
export { bareAuth, createToken, basicAuth, hasRole, revokeToken, isTokenRevoked, type BareAuthOptions, type CreateTokenOptions, type JwtAlgorithm } from './security/auth';
// --- 7. Hashing ---
export { Hash as Password, Hash } from './security/hash';

// --- 8. Type-Safe RPC Client ---
export {
  bareClient,
  bareRpc,
  bareTreaty,
  bareTransformer,
  type BareTransformer,
  type BareClient,
  type BareSafeClient,
  type BareRpcNode,
  type RpcTree,
  type BareTreatyNode,
  type TreatyTree,
  type BareClientResult,
  type BareWsClient,
  type BareClientOptions,
  type ClientRequestOptions,
  type RouteEndpoint,
  type RouteSchema
} from './client/index';