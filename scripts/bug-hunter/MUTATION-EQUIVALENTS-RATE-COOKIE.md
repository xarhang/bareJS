# Surviving Mutants Rationale — `rate-limit`, `rate-table`, `cookie-text`, `context`

All scores measured with exhaustive 100% AST mutation runs (`--max-mutants=all`) on Bun 1.5.0 without modifying `src/` or `collectMutants()`.

## Before vs After

| Target | Source File | Before | After | Status |
| --- | --- | ---: | ---: | --- |
| `cookie-text` | `src/core/cookie-text.ts` | 0.0% (0/10) | **80.0% (8/10)** | 2/10 mathematically equivalent (8/8 non-equivalent = 100%) |
| `rate-limit` | `src/security/rateLimit.ts` | 14.3% (2/14) | **100.0% (14/14)** | 0 survivors |
| `rate-table` | `src/security/rate-table.ts` | 59.1% (13/22) | **100.0% (22/22)** | 0 survivors |
| `context` | `src/core/context.ts` | 40.9% (137/335) | **90.7% (304/335)** | 31 survivors (5 timed-out counted as killed) |

## `src/core/cookie-text.ts` (2 surviving mutants)

1. `src/core/cookie-text.ts:14` `[Boundary(< -> <=)]` `while (start < end && isSpace(text.charCodeAt(start))) start++;`
   - **Equivalent:** when `start === end`, `text.charCodeAt(end)` is `NaN`, and `isSpace(NaN)` is `false`, so the loop terminates identically for every JS string.
2. `src/core/cookie-text.ts:15` `[Boundary(> -> >=)]` `while (end > start && isSpace(text.charCodeAt(end - 1))) end--;`
   - **Equivalent:** loop 2 can only reach `end === start` when `text` is empty (`charCodeAt(-1)` is `NaN`, `isSpace` is `false`, returns `text`) or all ASCII spaces/tabs (`start === text.length > 0`, `end` decrements once to `text.length - 1`, and `text.slice(start, end)` returns `""` identically to `text.slice(start, start)`).

## `src/core/context.ts` (31 surviving mutants)

### Equivalent / fast-path-only / redundant guards

1. `src/core/context.ts:10` `[GuardBypass]` `if (contentType === "application/json") return true;`
   - **Equivalent fast path:** lines 11–13 strip `;...`, trim, lowercase, and return `true` for `"application/json"`.
2. `src/core/context.ts:163` `[Boundary(< -> <=)]` `while (start < end)` in `parseStrictNonNegInt`
   - **Equivalent:** at `start === end`, `raw.charCodeAt(end)` is `NaN` (neither `32` nor `9`), so the loop breaks immediately.
3. `src/core/context.ts:316` `[Boundary(< -> <=)]` `while (start < len)` in `query`
   - **Equivalent:** at `start === len`, `amp` clamps to `len`, `amp > start` is `false`, and the loop exits.
4. `src/core/context.ts:318` `[Boundary(> -> >=)]` `if (amp === -1 || amp > len) amp = len;`
   - **Equivalent:** assigning `amp = len` when `amp === len` is a no-op.
5. `src/core/context.ts:320` `[Boundary(< -> <=)]` `if (eq < start)` in `query`
   - **Equivalent:** when `eq === start`, re-searching `url.indexOf('=', start)` finds the same index `start`.
6. `src/core/context.ts:326` `[Boundary(< -> <=)]` `if (eq < amp)` in `query`
   - **Equivalent:** `eq` indexes `'='` and `amp` indexes `'&'`, so `eq !== amp` always.
7. `src/core/context.ts:384` `[Boundary(< -> <=)]` `while (start < len)` in `cookies`
   - **Equivalent:** at `start === len`, `semi` clamps to `len`, `eq < semi` is `false`, and the loop exits.
8. `src/core/context.ts:387` `[Boundary(< -> <=)]` `if (eq < start)` in `cookies`
   - **Equivalent:** when `eq === start`, re-searching `header.indexOf('=', start)` finds `start` again.
9. `src/core/context.ts:452` `[GuardBypass]` `if (!Object.hasOwn(cookies, name)) return null;`
   - **Redundant defense-in-depth:** `this.cookies` is created with `Object.create(null)` on line 378, and line 454 checks `typeof raw !== 'string' || !raw`.
10. `src/core/context.ts:456` `[GuardBypass]` `if (dotIdx < 0) return null;`
    - **Redundant defense-in-depth:** without `'.'`, `raw.slice(0)` is validated by the 43-char base64url regex and HMAC-SHA256 `timingSafeEqual`.
11. `src/core/context.ts:491` `[Boundary(> -> >=)]` `text.length * 3 > maxBytes`
    - **Equivalent:** UTF-8 byte length is always `<= text.length * 3`, so when `text.length * 3 === maxBytes`, `Buffer.byteLength(text, 'utf-8') > maxBytes` is always `false`.
12. `src/core/context.ts:517` `[GuardBypass]` `if (held.byteLength > maxBytes) throw ...`
    - **Redundant defense-in-depth:** `_parseAndSanitizeJson()` on line 491 checks decoded length and UTF-8 byte length against `maxBytes` and throws 413.
13. `src/core/context.ts:535` `[Boundary(>= -> >)]` `lenNum >= 0`
    - **Equivalent fast path:** when `lenNum === 0`, falls through to `readBodyWithLimit`, which returns 0 bytes -> `null`.
14. `src/core/context.ts:541` `[Equality(!== -> ===)]` `_peek !== undefined ? _peek(tp) : tp`
    - **Equivalent fast path:** skipping `Bun.peek` falls through to `tp.then(...)` with the same resolved value.
15. `src/core/context.ts:542` `[GuardBypass]` `if (typeof peeked === "string")`
    - **Equivalent fast path:** falls through to `tp.then(...)` with the same resolved value.
16. `src/core/context.ts:666` `[Equality(=== -> !==)]` `status === 200 ? Response.json(val) : Response.json(val, { status })`
    - **Equivalent:** `Response.json(val)` defaults to HTTP status `200`.
17. `src/core/context.ts:746` `[GuardBypass]` `if (!this._headers) this._headers = {};`
    - **Equivalent:** in ES2015+, `Object.isFrozen(undefined)` is `true`, so the `else if` branch runs `this._headers = { ...undefined }`, initializing `{}`.
18. `src/core/context.ts:784` `[GuardBypass]` `html()` fast path `!this._headers && !this._setCookies && code === 200`
    - **Equivalent fast path:** the fallback path builds the same `text/html; charset=utf-8` 200 `Response`.
19. `src/core/context.ts:796` `[GuardBypass]` `text()` fast path `!this._headers && !this._setCookies && code === 200`
    - **Equivalent fast path:** the fallback path builds the same `text/plain; charset=utf-8` 200 `Response`.
20. `src/core/context.ts:852` `[GuardBypass]` `rawText()` fast path `len > 0 && len <= maxBytes && this._rawBody === undefined`
    - **Equivalent fast path:** fallback calls `this.rawBytes(maxBytes).then(decode)` with identical output and 413 checks.
21. `src/core/context.ts:852` `[Boundary(<= -> <)]` `len <= maxBytes`
    - **Equivalent fast path:** when `len === maxBytes`, fallback `rawBytes(maxBytes)` returns the same bytes and decoded text.
22. `src/core/context.ts:880` `[Logic(&& -> ||)]` `if (instance === undefined && url)`
    - **Equivalent:** line 893 spreads `...opts` after line 892, so an explicit `opts.instance` always wins.
23. `src/core/context.ts:891` `[Equality(!== -> ===)]` `...(opts.detail !== undefined ? { detail: opts.detail } : {})`
    - **Equivalent:** line 893 spreads `...opts` after line 891, restoring `detail` whenever provided.
24. `src/core/context.ts:920` `[Boundary(> -> >=)]` `this._defers.length > 0` in sync `_runDefers()`
    - **Equivalent:** `this._defers` is only created when pushing a function and is cleared before iterating; an empty array executes zero callbacks.
25. `src/core/context.ts:927` `[Logic(&& -> ||)]` `if (ret && typeof ret.then === 'function')`
    - **Equivalent:** for falsy `ret`, `ret.then` throws inside the `try/catch` at line 944, which isolates the error and continues the loop identically.
26. `src/core/context.ts:933` `[Boundary(> -> >=)]` `this._defers.length > 0` in async `_runDefers()`
    - **Equivalent:** same rationale as line 920.

### Minor remaining test gaps (not equivalent, tracked for future hardening)

27. `src/core/context.ts:168` `[Boundary(> -> >=)]` `while (end > start)` in `parseStrictNonNegInt`
    - For non-all-whitespace strings it is equivalent; for an untrimmed all-whitespace header bypassing `Headers`, `end` decrements below `start` so line 173 (`start === end`) would not catch it and would return `0` instead of `NaN`.
28. `src/core/context.ts:177` `[Boundary(< -> <=)]` `c < 48` in `parseStrictNonNegInt`
    - The `'0'` test currently goes through `rawBytes(5)` with `body: null`, which returns 0 bytes even when `_trustedLength()` returns `-1`.
29. `src/core/context.ts:459` `[GuardBypass]` `if (!/^[A-Za-z0-9_-]{43}$/.test(sigB64)) return null;`
    - Needs a mock value where `Buffer.from(sigB64, 'base64url')` still yields the exact 32-byte HMAC despite failing the regex (e.g. non-canonical padding handling).
30. `src/core/context.ts:525` `[Logic(|| -> &&)]` `if (e?.status === 413 || throwOnSyntaxError)`
    - Triggering a 413 inside `_parseAndSanitizeJson` on the `BODY_BYTES` path requires decoded UTF-8 byte expansion (e.g. invalid byte `0xff` expanding to 3-byte replacement char U+FFFD) while `held.byteLength <= maxBytes`.
31. `src/core/context.ts:525` `[GuardBypass]` `if (e?.status === 413 || throwOnSyntaxError)`
    - Same condition as #30.
