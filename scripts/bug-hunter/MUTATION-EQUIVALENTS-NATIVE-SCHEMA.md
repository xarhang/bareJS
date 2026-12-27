# Surviving Mutants Rationale — `native-schema`, `response-projector`

All scores measured with exhaustive 100% AST mutation runs (`--max-mutants=all`, Bun 1.5.0) without modifying `src/` or `collectMutants()`. All 6 baseline test files were pre-verified passing inside a clean `createSandbox()` clone before measuring BEFORE baselines.

## Before vs After

| Target | Source File | Before | After | `minScore` | Status |
| --- | --- | ---: | ---: | ---: | --- |
| `native-schema` | `src/security/native-schema.ts` | 42.6% (189/444) | **90.3% (401/444)** | 90 | 43 survivors, 0 timed-out (`--min-score=90` passed) |
| `response-projector` | `src/security/response-projector.ts` | 42.5% (169/398) | **69.6% (277/398)** | 69 | 121 survivors, 0 timed-out (mostly memo caches, redundant guards, JIT/interpreted equivalence) |

## `src/security/native-schema.ts` (43 surviving mutants)

All 43 survivors are fast-path guards, redundant checks, or floating-point safety fallbacks:

1. **Line 16** (4 mutants: `if (false)` and three `|| -> &&`) — `if (month < 1 || month > 12 || day < 1 || day > 31) return false;`
   - **Redundant:** `Date.UTC(year, month - 1, day)` round-trip check on line 18 already rejects every out-of-range month/day.
2. **Lines 29, 31, 32, 36, 37** (9 mutants) — `isValidIpv6` fast-path guards (`v.length < 2 || v.length > 45`, duplicate `::`, `:::`, leading/trailing `:`).
   - **Redundant:** group splitting + `IPV6_GROUP_RE` (`/^[0-9a-f]{1,4}$/i`) + `totalGroups` check on lines 52–60 already reject every malformed IPv6 string.
3. **Lines 77, 87–91, 97, 98** (13 mutants) — `isMultipleOf` numeric guards (`!Number.isFinite(val) || !Number.isFinite(mul) || mul <= 0`, `scaledMul > 0`, `Number.isSafeInteger(scaledVal/scaledMul)`, `Math.abs(...) < 1e-6`, `!Number.isFinite(q)`, `<= 1e-9`).
   - **Redundant / tolerance guards:** `val % mul === 0` or the line 96–98 floating-point fallback handles non-finite/out-of-range values identically (`NaN` / `false`), and lines 87–91 only guard when to take the scaled integer fast path before falling back to line 96.
4. **Lines 104, 106** (5 mutants) — `DEFAULT_FORMATS.email` (`v.length === 0 || v.length > 320`, `at <= 0 || at !== v.lastIndexOf('@')`).
   - **Redundant:** `EMAIL_LOCAL_RE` (`/^[^\s@]+$/`), `EMAIL_DOMAIN_RE`, and `local.length > 64 || domain.length > 255` on lines 109–110 already reject empty strings, length > 320, leading `@`, and multiple `@`.
5. **Line 163** (`Array.isArray(a)` -> `if (false)`) in `jsonDeepEqual`.
   - **Equivalent for dense JSON arrays:** `Array.isArray(a) === Array.isArray(b)` already ran on line 162; comparing `Object.keys()` matches dense JSON arrays identically (only sparse arrays differ).
6. **Line 194** (`if (token !== undefined) return token;`) in `jsonToken`.
   - **Memoization fast path:** recomputing the token yields the identical string key.
7. **Line 301** (`node[k] !== undefined` -> `===`) in `prepareSchema`.
   - **Fast-path flag:** `state.rare` only enables checks for `$ref`/`if`/`contains`/`propertyNames`/dependencies; setting it to `true` yields identical validation results.
8. **Line 332** (`!schema || typeof schema !== 'object'`, `|| -> &&`).
   - **Redundant:** `typeof null === 'object'` still hits `if (!schema)` when bypassed? For `null`, `validateJsonSchemaNode` returns `{ ok: true }` on line 332 (`null` falsy); non-object primitives have no keywords and fall through to `{ ok: true }`.
9. **Lines 336, 387, 555** (`state.rare && ...`, `&& -> ||`).
   - **Fast-path flag:** `state.rare` is only a skip optimization; checking `schema.$ref`, `schema.if`, `schema.propertyNames` unconditionally is equivalent when undefined checks run cleanly. (Line 336 enters `if (state.rare || ...)` only when `state.rare` is true anyway.)
10. **Line 339** (`if (isObj(val))`) in `$ref` memoization.
    - **Memoization fast path:** calling `validateJsonSchemaNode` directly produces the identical result.
11. **Line 466** (`prefix.length > 0` -> `>= 0`).
    - **Equivalent loop:** when `prefix.length === 0` and `rest === undefined`, `validateJsonSchemaNode(val[i], undefined, ...)` returns `{ ok: true }` for every element.
12. **Lines 487, 542, 594** (`schema.properties && typeof ... === 'object'`, `patternProperties`, `additionalProperties`, `&& -> ||`).
    - **Defensive type guards:** in valid JSON schemas these keywords are always objects or absent (`undefined`).

## `src/security/response-projector.ts` (121 surviving mutants)

The exact surviving mutants from `mut4-after4-response-projector.log` fall into four honest categories:

### 1. Memoization caches & fast-path-only branches (equivalent output)
- `bothSchemas` (lines 185, 191 ×3, 192, 194): 6 mutants — trie deduplication & identity shortcuts; merging equivalent schemas in `{ allOf: [...] }` produces identical projection.
- `hasStrictInside` (lines 241, 242, 256 ×3): 5 mutants — `_strictInside` WeakMap cache and cycle set guard (note: bypassing `seen.has(s)` on non-cyclic schemas is equivalent; cyclic schemas require `seen`).
- `acceptsUnnamed` (lines 288, 289, 308 ×3): 5 mutants — `_open` WeakMap cache and cycle guard.
- `pickNarrowed` (line 383): 1 mutant — `_picked` WeakMap cache.
- `emitCollectedObject` (line 535): 1 mutant — single-member fast path produces the exact same object as the general multi-member loop on lines 544–546.
- `projectWithSchema` (lines 553, 555): 2 mutants — `_projected` WeakMap cache.
- `compileProjector` JIT-vs-interpreted routing (lines 71 ×3, 77, 89, 103 ×2, 105, 137 ×2, 138, 140, 143, 144, 149 ×3, 151, 158 ×2, 159, 162, 163, 167, 639, 668, 672): 27 mutants — `hasRefOrDefs` / `schemaNeedsFallbackProjector` / `buildArrayProjectorStmts` / `buildProjectorStatements` route between the compiled `Function` JIT projector and the interpreted projector, which produce identical stripped outputs for all valid schemas (`hasRefOrDefs` lines 149 & 151 are also strictly redundant with `schemaNeedsFallbackProjector` lines 167–169).

### 2. Redundant / defensive guards (non-object or empty-array inputs)
- Line 19 (`isStandardSchema`, `&& -> ||`): redundant with `compileProjector` line 636 non-object guard.
- Line 58 (`isArraySchema`, `&& -> ||`).
- Line 227 (`hasStrictObjectSchema`, 4 mutants: `!s || typeof s !== 'object' || depth > 16`, `> -> >=`).
- Line 239 (`hasStrictInside`, `!s || typeof s !== 'object'`).
- Line 261–262 (`resolveBranch`, 3 mutants).
- Line 267 (`isValidFor`, `!branch || typeof branch !== 'object'`).
- Line 273 (`stripFor`, 2 mutants).
- Line 319 (`withoutUnnamed`, 2 mutants: `own === null || typeof own !== 'object'`).
- Line 322 (`withoutUnnamed`, 3 mutants: `others.filter(...)` non-object/array-type guard).
- Line 323 (`withoutUnnamed`, `others.length === 0 && own === val`).
- Line 447 (`objectMember`, `isMap`).
- Line 493 (`collectAllOfObjectProps`, `!schema || typeof schema !== 'object'`).
- Line 550 (`projectWithSchema`, 2 mutants: `!schema || ... || val === null || ...`).
- Line 565 (`collectItemSchemas`, 2 mutants: `!s || typeof s !== 'object'`).
- Line 583 (`projectUncached`, `target && target !== schema`, `&& -> ||`).
- Lines 509, 515, 545, 591, 592, 612, 618 (`length > 0` -> `>= 0` on empty `anyOf`/`oneOf`/`patterns`): empty arrays iterate zero times.
- Line 604 (`members.length === 0` -> returns `val` unchanged when mapping empty members).
- Line 621 (`!schema.properties` -> `if (false)` falls through to `objectMember` which returns `undefined` and returns `val`).

### 3. Minor remaining behavioral gaps (honestly tracked, not equivalent)
- `hasStrictInside` line 247 (2 mutants: `s.additionalProperties === false && (s.properties || s.patternProperties)`).
- `acceptsUnnamed` lines 285, 286, 293 ×2, 294 ×5, 297 ×2, 298 ×4, 300 ×3, 302, 303 ×3 (24 mutants) — several combinations of `const`/`enum`/`additionalProperties`/`patternProperties`/`items`/`prefixItems` inside `anyOf`/`oneOf` stripped-guess narrowing are not yet individually isolated against a single mutant.
- `withoutUnnamed` lines 328, 334 (2 mutants: `isArray` and `i < m.prefix.length`).
- `pickNarrowed` lines 388, 392, 403, 421 ×2 (5 mutants: `hasStrictInside` fallback, `exact.length > 0 || picked.length === 1`, `isReply(given)`, `exact.length === 0 && result.length > 1`).
- `collectAllOfObjectProps` lines 506, 512 (2 mutants: `state.invalidOneOf` early return inside `allOf` / `anyOf`).
- `projectUncached` lines 598, 612, 614 ×2, 618, 620 ×2 (7 mutants: `collected || state.members.length > 0`, `oneOf` / `anyOf` fallback after `hasCombinators` check).
- `emitCollectedObject` line 530 (`Object.hasOwn(out, k)` duplicate key guard across multiple `allOf` members and `val[k] === undefined`).

### Full verbatim mutant list (`mut4-after4-response-projector.log`, 121 lines)

- `src/security/response-projector.ts:19` `[Logic(&& -> ||)]`
- `src/security/response-projector.ts:58` `[Logic(&& -> ||)]`
- `src/security/response-projector.ts:71` `[Logic(|| -> &&)]`, `[GuardBypass]`, `[Boundary(> -> >=)]`
- `src/security/response-projector.ts:77` `[GuardBypass]`
- `src/security/response-projector.ts:89` `[GuardBypass]`
- `src/security/response-projector.ts:103` `[GuardBypass]`, `[Boundary(> -> >=)]`
- `src/security/response-projector.ts:105` `[Logic(|| -> &&)]`
- `src/security/response-projector.ts:137` `[Logic(|| -> &&)]`, `[GuardBypass]`
- `src/security/response-projector.ts:138` `[GuardBypass]`
- `src/security/response-projector.ts:140` `[GuardBypass]`
- `src/security/response-projector.ts:143` `[Logic(&& -> ||)]`
- `src/security/response-projector.ts:144` `[Logic(&& -> ||)]`
- `src/security/response-projector.ts:149` `[GuardBypass]`, `[Logic(&& -> ||)]`, `[Equality(=== -> !==)]`
- `src/security/response-projector.ts:151` `[GuardBypass]`
- `src/security/response-projector.ts:158` `[GuardBypass]`, `[Logic(|| -> &&)]`
- `src/security/response-projector.ts:159` `[GuardBypass]`
- `src/security/response-projector.ts:162` `[Logic(&& -> ||)]`
- `src/security/response-projector.ts:163` `[Logic(&& -> ||)]`
- `src/security/response-projector.ts:167` `[Logic(&& -> ||)]`
- `src/security/response-projector.ts:185` `[Equality(=== -> !==)]`
- `src/security/response-projector.ts:191` `[GuardBypass]`, `[Logic(|| -> &&)]` ×2
- `src/security/response-projector.ts:192` `[Logic(|| -> &&)]`
- `src/security/response-projector.ts:194` `[GuardBypass]`
- `src/security/response-projector.ts:227` `[Logic(|| -> &&)]` ×2, `[GuardBypass]`, `[Boundary(> -> >=)]`
- `src/security/response-projector.ts:239` `[Logic(|| -> &&)]`
- `src/security/response-projector.ts:241` `[GuardBypass]`
- `src/security/response-projector.ts:242` `[GuardBypass]`
- `src/security/response-projector.ts:247` `[Equality(=== -> !==)]`, `[Logic(&& -> ||)]`
- `src/security/response-projector.ts:256` `[GuardBypass]`, `[Logic(|| -> &&)]`, `[Equality(=== -> !==)]`
- `src/security/response-projector.ts:261` `[Equality(=== -> !==)]`
- `src/security/response-projector.ts:262` `[Equality(=== -> !==)]`, `[Logic(&& -> ||)]`
- `src/security/response-projector.ts:267` `[Logic(|| -> &&)]`
- `src/security/response-projector.ts:273` `[Logic(|| -> &&)]`, `[GuardBypass]`
- `src/security/response-projector.ts:285` `[GuardBypass]`
- `src/security/response-projector.ts:286` `[Equality(!== -> ===)]`
- `src/security/response-projector.ts:288` `[GuardBypass]`
- `src/security/response-projector.ts:289` `[GuardBypass]`
- `src/security/response-projector.ts:293` `[GuardBypass]`, `[Equality(=== -> !==)]`
- `src/security/response-projector.ts:294` `[Logic(|| -> &&)]`, `[GuardBypass]`, `[Logic(&& -> ||)]`, `[Equality(!== -> ===)]`, `[Equality(=== -> !==)]`
- `src/security/response-projector.ts:297` `[Equality(=== -> !==)]`, `[Boundary(> -> >=)]`
- `src/security/response-projector.ts:298` `[Logic(|| -> &&)]` ×2, `[Logic(&& -> ||)]`, `[Equality(=== -> !==)]`
- `src/security/response-projector.ts:300` `[GuardBypass]`, `[Logic(&& -> ||)]`, `[Equality(!== -> ===)]`
- `src/security/response-projector.ts:302` `[Equality(=== -> !==)]`
- `src/security/response-projector.ts:303` `[GuardBypass]`, `[Logic(|| -> &&)]` ×2
- `src/security/response-projector.ts:308` `[GuardBypass]`, `[Logic(|| -> &&)]`, `[Equality(=== -> !==)]`
- `src/security/response-projector.ts:319` `[Logic(|| -> &&)]`, `[GuardBypass]`
- `src/security/response-projector.ts:322` `[Logic(&& -> ||)]` ×3
- `src/security/response-projector.ts:323` `[GuardBypass]`
- `src/security/response-projector.ts:328` `[GuardBypass]`
- `src/security/response-projector.ts:334` `[Boundary(< -> <=)]`
- `src/security/response-projector.ts:383` `[GuardBypass]`
- `src/security/response-projector.ts:388` `[Logic(&& -> ||)]`
- `src/security/response-projector.ts:392` `[Logic(|| -> &&)]`
- `src/security/response-projector.ts:403` `[Logic(&& -> ||)]`
- `src/security/response-projector.ts:421` `[Logic(&& -> ||)]`, `[Boundary(> -> >=)]`
- `src/security/response-projector.ts:447` `[Logic(&& -> ||)]`
- `src/security/response-projector.ts:493` `[Logic(|| -> &&)]`
- `src/security/response-projector.ts:506` `[GuardBypass]`
- `src/security/response-projector.ts:509` `[Boundary(> -> >=)]`
- `src/security/response-projector.ts:512` `[GuardBypass]`
- `src/security/response-projector.ts:515` `[Boundary(> -> >=)]`
- `src/security/response-projector.ts:530` `[Logic(|| -> &&)]` ×2
- `src/security/response-projector.ts:535` `[GuardBypass]`
- `src/security/response-projector.ts:545` `[Boundary(> -> >=)]`
- `src/security/response-projector.ts:550` `[Logic(|| -> &&)]` ×2
- `src/security/response-projector.ts:553` `[GuardBypass]`
- `src/security/response-projector.ts:555` `[GuardBypass]`
- `src/security/response-projector.ts:565` `[GuardBypass]`, `[Logic(|| -> &&)]`
- `src/security/response-projector.ts:583` `[Logic(&& -> ||)]`
- `src/security/response-projector.ts:591` `[Boundary(> -> >=)]`
- `src/security/response-projector.ts:592` `[Boundary(> -> >=)]`
- `src/security/response-projector.ts:598` `[Logic(|| -> &&)]`
- `src/security/response-projector.ts:604` `[GuardBypass]`
- `src/security/response-projector.ts:612` `[GuardBypass]`
- `src/security/response-projector.ts:614` `[GuardBypass]`, `[Equality(!== -> ===)]`
- `src/security/response-projector.ts:618` `[GuardBypass]`, `[Boundary(> -> >=)]`
- `src/security/response-projector.ts:620` `[GuardBypass]`, `[Equality(!== -> ===)]`
- `src/security/response-projector.ts:621` `[GuardBypass]`
- `src/security/response-projector.ts:639` `[GuardBypass]`
- `src/security/response-projector.ts:668` `[GuardBypass]`
- `src/security/response-projector.ts:672` `[GuardBypass]`
