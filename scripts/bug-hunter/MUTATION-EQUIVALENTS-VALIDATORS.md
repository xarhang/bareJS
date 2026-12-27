# Surviving Mutants Rationale — `validators`

All scores measured with exhaustive 100% AST mutation runs (`--max-mutants=all`, Bun 1.5.0) without modifying `src/` or `collectMutants()`.

## Before vs After

| Target | Source File | Before | After | Status |
| --- | --- | ---: | ---: | --- |
| `validators` | `src/security/validators.ts` | 37.1% (96/259) | **92.3% (239/259)** | 20 survivors, 0 timed-out (`--min-score=90` passed) |

> Note on initial baseline check: an initial run that included `tests/round13-regressions.test.ts` falsely reported `259/259 (100%)` because `createSandbox()` in `scripts/bug-hunter/layer5-mutation.ts` does not copy `dist/` (causing `round13-regressions.test.ts` to fail before any mutation ran). That file was verified as the sole failing test in a clean sandbox copy and removed from `validators.tests` before recording the true `37.1%` BEFORE baseline above. No other mutation target uses `round13-regressions.test.ts`.

## `src/security/validators.ts` (20 surviving mutants)

### Equivalent / fallback / redundant defense-in-depth

1. `src/security/validators.ts:69` `[GuardBypass]` `if (isCtx) (ctx as any).body = body;` in `typebox()`
   - **Redundant:** `ctx.jsonBody(undefined, true)` already assigns `ctx.body = body`.
2. `src/security/validators.ts:104` `[GuardBypass]` `if (isCtx) (ctx as any).body = res.data;` in `native()`
   - **Redundant:** `native-schema` returns the input object unchanged as `res.data`, and `ctx.jsonBody(undefined, true)` already assigns `ctx.body`.
3. `src/security/validators.ts:264` `[GuardBypass]` `if (schema.kind || schema[Symbol.for('TypeBox.Kind')])`
   - **Equivalent fallback:** falls through to line 267 (`if (schema.type) try { return typebox(schema); } catch { return native(schema); }`).
4. `src/security/validators.ts:264` `[Logic(|| -> &&)]` `schema.kind || schema[Symbol.for('TypeBox.Kind')]`
   - **Equivalent fallback:** same as #3.
5. `src/security/validators.ts:358` `[GuardBypass]` `if (root && isNativeRefSchema(root)) return compileNative();`
   - **Equivalent fallback:** `Compiler.TypeCompiler.Compile` throws on unresolved JSON Schema `$ref` and enters `catch { return compileNative(); }` on line 370.
6. `src/security/validators.ts:396` `[Logic(&& -> ||)]` (first `&&`) `Number.isInteger(code) && code >= 100 && code <= 599`
   - **Redundant defense-in-depth:** `isStatusResponseMap(schema)` on line 392 already guarantees every key is an integer in `[100, 599]`.
7. `src/security/validators.ts:396` `[Logic(&& -> ||)]` (second `&&`) `Number.isInteger(code) && code >= 100 && code <= 599`
   - **Redundant defense-in-depth:** same as #6.
8. `src/security/validators.ts:442` `[GuardBypass]` `if (!node || typeof node !== 'object') return;` in `collectPrimitiveTypes`
   - **Redundant:** `null`/`undefined` are caught by line 444 (`if (!cur) return;`), and non-object primitives have no `_def`, `anyOf`, `oneOf`, or `type`.
9. `src/security/validators.ts:442` `[Logic(|| -> &&)]` `!node || typeof node !== 'object'`
   - **Redundant:** same as #8.
10. `src/security/validators.ts:444` `[GuardBypass]` `if (!cur) return;` in `collectPrimitiveTypes`
    - **Redundant:** `null`/`undefined` are already stopped by line 442 unless `unwrapZod(node)` returns a falsy value for a truthy object.
11. `src/security/validators.ts:496` `[GuardBypass]` `if (HEADER_FORBIDDEN_KEYS.has(dk)) continue;` in `buildHeaderObject`
    - **Redundant defense-in-depth:** lines 483 & 488 already block forbidden keys from entering `hdrObj`, and all forbidden keys are lowercase so line 498 (`dk !== lower`) is always `false` for them.
12. `src/security/validators.ts:519` `[GuardBypass]` `if (!Object.hasOwn(out, k)) continue;` in `coerceFields`
    - **Redundant:** missing keys evaluate to `undefined` (or non-string inherited `Object.prototype` methods), skipped by `typeof val !== 'string'` on line 521.
13. `src/security/validators.ts:757` `[Logic(&& -> ||)]` (first `&&`) `isZodBody`
    - **Unreachable defensive fallback:** `compileSingleSchema` (lines 321–332) already wraps Zod `safeParse` in `try/catch` and delegates to `safeParseAsync`, so `bodyCheck(body)` does not throw synchronously for Zod schemas.
14. `src/security/validators.ts:757` `[Logic(&& -> ||)]` (second `&&`) `isZodBody`
    - **Unreachable defensive fallback:** same as #13.
15. `src/security/validators.ts:757` `[Equality(=== -> !==)]` `typeof bodySchema === 'object'` in `isZodBody`
    - **Unreachable defensive fallback:** same as #13.
16. `src/security/validators.ts:778` `[GuardBypass]` `if (isZodBody)`
    - **Unreachable defensive fallback:** same as #13.
17. `src/security/validators.ts:780` `[GuardBypass]` `if (!zr.success)`
    - **Unreachable defensive fallback:** same as #13.

### Minor remaining test gaps (not equivalent, tracked for future hardening)

18. `src/security/validators.ts:21` `[GuardBypass]` `if (!FormatRegistry.Has(name)) FormatRegistry.Set(name, fn);`
    - Top-level module initialization; killing it requires asserting a `DEFAULT_FORMATS` format (e.g. via TypeBox `Type.String({ format: ... })` inside `typebox()`).
19. `src/security/validators.ts:267` `[GuardBypass]` `if (schema.type)` in `validate()`
    - Plain object JSON Schema (`{ type: 'object', ... }`) fell back to `native()` in the test; killing this requires a schema with `.type` and without `Symbol.for('TypeBox.Kind')` that `TypeCompiler.Compile` accepts directly.
20. `src/security/validators.ts:361` `[Equality(!== -> ===)]` `root?.$id && root !== schema`
    - Passing `root` in `references` on line 362 already resolves `Type.Ref` in the tested non-recursive case; a nested recursive `root.$id` sub-schema test where `schema !== root` is needed to distinguish this branch.
