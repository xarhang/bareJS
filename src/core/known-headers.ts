/**
 * Request headers that say nothing about who the caller is: standard ones, and what browsers, CDNs, load balancers and
 * tracing add. Every other header may be a login, because a proxy can use any name for it. So the callers of
 * `isHarmlessHeader()` must treat an unknown name as one, and a list of login headers would never be complete.
 */
const HARMLESS = new Set((
  // Standard
  'accept user-agent referer origin host connection keep-alive proxy-connection cache-control pragma dnt te trailer ' +
  'transfer-encoding upgrade upgrade-insecure-requests priority range date expect via max-forwards purpose ' +
  'save-data downlink ect rtt dpr width viewport-width device-memory early-data http2-settings alt-used service-worker ' +
  'service-worker-navigation-preload x-requested-with x-purpose x-moz ' +
  // Proxies and load balancers
  'x-forwarded-for x-forwarded-host x-forwarded-proto x-forwarded-port x-forwarded-server x-forwarded-scheme x-forwarded-ssl ' +
  'x-forwarded-protocol x-forwarded-prefix x-real-ip x-client-ip x-cluster-client-ip x-original-forwarded-for x-original-host ' +
  'x-original-proto x-scheme x-url-scheme front-end-https true-client-ip x-varnish x-request-start x-queue-start ' +
  'x-envoy-external-address x-envoy-internal x-envoy-attempt-count x-envoy-expected-rq-timeout-ms x-envoy-original-path ' +
  // CDNs and platforms
  'cdn-loop cf-ray cf-visitor cf-connecting-ip cf-connecting-ipv6 cf-ipcountry cf-ipcity cf-ipcontinent cf-iplongitude ' +
  'cf-iplatitude cf-region cf-region-code cf-metro-code cf-postal-code cf-timezone cf-ew-via cf-warp-tag-id cf-worker ' +
  'x-amz-cf-id x-amzn-trace-id fastly-client-ip fastly-ff fastly-ssl fastly-client x-timer ' +
  'x-azure-ref x-azure-clientip x-azure-socketip x-azure-fdid x-azure-requestchain x-fd-healthprobe x-arr-log-id x-arr-ssl ' +
  'x-appservice-proto x-site-deployment-id was-default-hostname disguised-host x-waws-unencoded-url x-cloud-trace-context ' +
  'fly-client-ip fly-forwarded-proto fly-forwarded-port fly-forwarded-ssl fly-region fly-request-id fly-traceparent fly-tracestate ' +
  'x-vercel-id x-vercel-forwarded-for x-vercel-proxied-for x-vercel-deployment-url x-railway-edge x-railway-request-id ' +
  'x-nf-request-id x-nf-client-connection-ip x-nf-geo x-akamai-edgescape akamai-origin-hop ' +
  // Retries: a try after the first one adds or changes them
  'x-retry x-retry-count x-retry-attempt x-attempt x-attempt-count retry-attempt retry-count x-stainless-retry-count amz-sdk-request ' +
  // Tracing
  'x-request-id request-id x-correlation-id correlation-id x-trace-id traceparent tracestate baggage b3 sentry-trace uber-trace-id newrelic'
).split(' '));

/**
 * They tell which address the client used, and apps build links from them. A client can send them itself, so a cached
 * reply must be kept per value.
 */
export const ADDRESS_HEADERS: ReadonlySet<string> = new Set((
  'x-forwarded-host x-forwarded-proto x-forwarded-port x-forwarded-server x-forwarded-scheme x-forwarded-ssl x-forwarded-protocol ' +
  'x-forwarded-prefix x-original-host x-original-proto x-scheme x-url-scheme front-end-https x-envoy-original-path disguised-host ' +
  'was-default-hostname x-waws-unencoded-url x-vercel-deployment-url x-arr-ssl x-appservice-proto fly-forwarded-proto ' +
  'fly-forwarded-port fly-forwarded-ssl fastly-ssl cloudfront-forwarded-proto cf-visitor'
).split(' '));

/** A reply does not depend on these in a way that matters for a cache: conditions, connection details and tracing. */
export const isNeutralHeader = (name: string): boolean =>
  /^(?:if-.+|host|connection|cache-control|pragma|range|content-length|transfer-encoding|traceparent|tracestate|baggage|b3|x-b3-.+|(?:x-)?(?:request|correlation|trace)-id|sentry-trace|uber-trace-id|x-datadog-.+|newrelic|x-amzn-trace-id|x-cloud-trace-context|cf-ray|x-amz-cf-id|x-request-start|x-queue-start)$/.test(name);

const HARMLESS_PREFIX =
  /^(?:accept|if|sec-(?:ch|fetch|purpose|gpc)|content|access-control-request|cloudfront-(?:viewer|is|forwarded)|x-vercel-ip|x-b3|x-datadog)(?:-|$)/;

/** `name` in lower case, as `Headers` gives it. */
export const isHarmlessHeader = (name: string): boolean => HARMLESS.has(name) || HARMLESS_PREFIX.test(name);

/** Every header of the request that may identify the caller, sorted, as one string. `''` when there are none. */
export const callerHeaders = (headers: Headers, except: (name: string) => boolean): string => {
  const found: string[] = [];
  headers.forEach((value, name) => {
    if (!isHarmlessHeader(name) && !except(name)) found.push(`${name}:${value}`);
  });
  return found.sort().join('\0');
};
