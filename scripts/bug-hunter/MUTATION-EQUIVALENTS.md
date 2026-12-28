# Layer 5 Mutation Testing — Documented Surviving Mutants

Every surviving mutant from exhaustive (`--max-mutants=all`) runs is listed individually below with its exact `file:line`, mutation, and rationale. No mutants are excluded from `collectMutants()` in [layer5-mutation.ts](./layer5-mutation.ts).

## Summary (PR 1 — Auth, JWT, Revocation)

| Target | Source File | Before | After | Threshold | Survived |
| --- | --- | ---: | ---: | ---: | ---: |
| `revoked` | `src/security/revoked.ts` | 33.3% (5/15) | **93.3%** (14/15) | 90% | 1 |
| `jwt-algs` | `src/security/jwt-algs.ts` | 83.5% (142/170) | **90.6%** (154/170) | 90% | 16 |
| `auth` | `src/security/auth.ts` | 49.6% (125/252) | **92.1%** (232/252) | 90% | 20 |

> Note: BareJS does not have a standalone `session.ts` module. Session/token revocation is covered here via `revoked.ts` and `auth.ts`; cookie validation (`cookie-text.ts` / `context.ts`) and rate limiting will be covered in follow-up PRs.

---

## `revoked` — `src/security/revoked.ts` (1 survivor)

1. **`src/security/revoked.ts:32`** `[GuardBypass] "revokedTokens.size === 0" -> "false"`
   - Pure fast-path optimization. When bypassed on an empty `Map`, `revokedTokens.get(short(key))` returns `undefined` and `isMemRevoked` still returns `false`.

---

## `jwt-algs` — `src/security/jwt-algs.ts` (16 survivors)

1. **`src/security/jwt-algs.ts:171`** `[GuardBypass] "!key || typeof key === 'string'" -> "false"`
   - Equivalent fallback: `isJsonWebKey(key)` is `false` for `undefined`/string, and `inferAlgFromCryptoKey(key)` returns `undefined` (so `inferDefaultAlgsFromKey` still returns `null`).
2. **`src/security/jwt-algs.ts:171`** `[Logic] "||" -> "&&"`
   - Equivalent for the same reason as (1): non-object keys fall through to `inferAlgFromCryptoKey` and return `null`.
3. **`src/security/jwt-algs.ts:202`** `[GuardBypass] "parts.length !== 3" -> "false"`
   - Equivalent fallback: `base64UrlDecodeText(parts[1]!)` / `JSON.parse` fails in the `try/catch` for non-3-part inputs and returns `3600_000`.
4. **`src/security/jwt-algs.ts:223`** `[GuardBypass] "d1 <= 0" -> "false"`
   - Equivalent: when `d1 <= 0`, `token.slice(0, d1)` is empty/invalid JSON so the `try/catch` returns `null`.
5. **`src/security/jwt-algs.ts:223`** `[Boundary] "<=" -> "<"`
   - Equivalent: for `d1 === 0`, `token.slice(0, 0)` is `""`, which fails `JSON.parse` and returns `null`.
6. **`src/security/jwt-algs.ts:225`** `[GuardBypass] "d2 <= d1 + 1 || token.indexOf('.', d2 + 1) !== -1" -> "false"`
   - Equivalent: malformed dot layouts still fail signature regex/length validation or `base64UrlDecode` and return `null`.
7. **`src/security/jwt-algs.ts:225`** `[Logic] "||" -> "&&"`
   - Equivalent for the same reason as (6): remaining guards reject malformed dot layouts with `null`.
8. **`src/security/jwt-algs.ts:225`** `[Boundary] "<=" -> "<"`
   - Equivalent: empty payload (`d2 === d1 + 1`) is rejected by downstream signature/header checks when malformed, though a valid-header/valid-signature token with an empty payload would fail JWT parsing before reaching revocation checks.
9. **`src/security/jwt-algs.ts:227`** `[GuardBypass] "!/^[A-Za-z0-9_-]+$/.test(sigB64)" -> "false"`
   - Equivalent defense-in-depth: line 259 checks `sigBytes.length !== sigLen || base64UrlEncode(sigBytes) !== sigB64`, which rejects any non-base64url characters with `null`.
10. **`src/security/jwt-algs.ts:300`** `[GuardBypass] "!root || typeof root !== 'object'" -> "false"`
    - Equivalent: the loop immediately pops `root` and checks `if (!cur || typeof cur !== 'object') continue` on line 304.
11. **`src/security/jwt-algs.ts:300`** `[Logic] "||" -> "&&"`
    - Equivalent for the same reason as (10).
12. **`src/security/jwt-algs.ts:304`** `[Logic] "||" -> "&&"`
    - Equivalent: callers only push objects onto `stack` (lines 307, 316), and for primitives `typeof cur !== 'object'` guards traversal (`Object.values` on primitives yields `[]` or characters with no own `__proto__`/`constructor`/`prototype`).
13. **`src/security/jwt-algs.ts:304`** `[GuardBypass] "!cur || typeof cur !== 'object'" -> "false"`
    - Equivalent for `null`-free inputs pushed by lines 307 and 316; for `null` root, `Object.hasOwn(null, ...)` is only hit if line 300 is also mutated.
14. **`src/security/jwt-algs.ts:305`** `[GuardBypass] "Array.isArray(cur)" -> "false"`
    - Equivalent: arrays still have their elements visited by `Object.values(obj)` in the `else` branch, and JSON arrays never carry own `__proto__`/`constructor`/`prototype` keys.
15. **`src/security/jwt-algs.ts:307`** `[Logic] "&&" -> "||"`
    - Equivalent: pushing a primitive onto `stack` is filtered out by line 304 (`!cur || typeof cur !== 'object'`).
16. **`src/security/jwt-algs.ts:316`** `[Logic] "&&" -> "||"`
    - Equivalent: pushing a primitive onto `stack` is filtered out by line 304.

---

## `auth` — `src/security/auth.ts` (20 survivors)

1. **`src/security/auth.ts:123`** `[Logic] "||" -> "&&"`
   - Inside the `ML-DSA` unsupported-runtime error wrapper (`err?.message || err`). Tests assert the required prefix (`/requires Bun >= 1\.4 or Node\.js >= 24\.7/`); `err` is always an `Error` instance on Web Crypto rejections.
2. **`src/security/auth.ts:205`** `[GuardBypass] "!validateCryptoKeyForAlg(imported, alg)" -> "false"`
   - In the test suite, the mocked wrong-curve JWK shared the `pemKeyCache` key of an earlier valid `ES256` JWK. Under real Web Crypto `importKey`, importing with `getAsymmetricAlgParams(alg)` already enforces the algorithm/curve; line 205 is defense-in-depth.
3. **`src/security/auth.ts:271`** `[Logic] "||" -> "&&"`
   - Valid JSON cannot represent `NaN` or `Infinity`, so `!Number.isFinite(x)` is redundant with `typeof x !== 'number'` for parsed JWT payloads (defense-in-depth for non-JSON callers).
4. **`src/security/auth.ts:279`** `[Logic] "||" -> "&&"`
   - Same as (3) for `decoded.nbf`.
5. **`src/security/auth.ts:296`** `[Logic] "&&" -> "||"`
   - Pure optimization guard: skipping `getEcdsaTwinToken(token)` when no revocation source is configured does not change the auth outcome.
6. **`src/security/auth.ts:296`** `[Boundary] ">" -> ">="`
   - Same optimization guard (`revokedTokens.size >= 0` is always true, so it only computes the twin eagerly with no behavioral change).
7. **`src/security/auth.ts:353`** `[Logic] "||" -> "&&"`
   - Equivalent for tokens containing a dot: when `secondDot === -1`, `token.indexOf('.', secondDot + 1)` searches from index `0`, finding `firstDot` (`!== -1`), so the condition still evaluates `true` and returns `"Malformed JWT token"`.
8. **`src/security/auth.ts:360`** `[GuardBypass] "!/^[A-Za-z0-9_-]+$/.test(sigB64)" -> "false"`
   - Equivalent defense-in-depth: line 370 checks `actualSig.toString('base64url') !== sigB64`, which rejects non-base64url signatures with the exact same 401 `"Invalid signature"`.
9. **`src/security/auth.ts:370`** `[Logic] "||" -> "&&"`
   - Redundant check branch alongside `actualSig.length !== expectedSig.length` and `timingSafeEqual`: any tampered or wrong-length signature is rejected with 401 `"Invalid signature"` (or caught).
10. **`src/security/auth.ts:389`** `[Logic] "&&" -> "||"`
    - Pure guard before `stripProtoKeys(decoded)`, which itself safely returns early when `!root || typeof root !== 'object'`.
11. **`src/security/auth.ts:390`** `[Logic] "&&" -> "||"`
    - Same as (10).
12. **`src/security/auth.ts:404`** `[Logic] "||" -> "&&"`
    - Outer `async` wrapper around `verifySync`: when `revocationStore` is passed without `customRevoked`, `checkClaimsAndRevocation` already executes an `async checkStore()` and returns a `Promise`, so both forms return a `Promise`.
13. **`src/security/auth.ts:424`** `[Boundary] ">" -> ">="`
    - In `loadJwks`: with `jwksKeys.length === 0`, the cache check only skips a redundant fetch before `lastForceRefreshAt`/`lastJwksFailureAt` checks; in tests an empty `keys: []` set also triggered failure backoff.
14. **`src/security/auth.ts:427`** `[Boundary] ">" -> ">="`
    - Same as (13) for the `forceRefresh` cooldown check when `jwksKeys` is empty.
15. **`src/security/auth.ts:439`** `[GuardBypass] "!Array.isArray(body?.keys)" -> "false"`
    - Equivalent: for `{}` (no `keys` array), `body.keys.filter(...)` immediately throws `TypeError`, which enters the same `.catch()` failure backoff and returns 401.
16. **`src/security/auth.ts:484`** `[GuardBypass] "!validateCryptoKeyForAlg(imported, alg)" -> "false"`
    - In the JWKS mix test, `matchJwks` already filters out `crv: 'P-384'` for `ES256` before `importKey` is called; line 484 is defense-in-depth after `importKey`.
17. **`src/security/auth.ts:499`** `[Logic] "||" -> "&&"`
    - Same algebraic equivalence as (7) in the multi-algorithm verification path.
18. **`src/security/auth.ts:566`** `[Logic] "&&" -> "||"`
    - Same as (10) in the multi-algorithm verification path (`stripProtoKeys` already guards non-objects).
19. **`src/security/auth.ts:567`** `[Logic] "&&" -> "||"`
    - Same as (18).
20. **`src/security/auth.ts:608`** `[GuardBypass] "colonIdx === -1" -> "false"`
    - Equivalent for non-matching credentials: `decoded.slice(0, -1)` and `decoded.slice(0)` still fail `timingSafeEqual` against the expected user/pass SHA-256 hashes and return the exact same 401 `"Invalid credentials"`.
