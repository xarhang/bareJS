# Surviving Mutants Rationale — `static`, `open-inside`, `accept-encoding`

All scores measured with exhaustive 100% AST mutation runs (`--max-mutants=all`, Bun 1.5.0) without modifying `src/` or `collectMutants()`. All candidate baseline tests were verified to pass inside a clean `createSandbox()` copy (without `dist/`) before recording BEFORE baselines.

## Before vs After

| Target | Source File | Before | After | Status |
| --- | --- | ---: | ---: | --- |
| `accept-encoding` | `src/utils/accept-encoding.ts` | 50.0% (6/12) | **100.0% (12/12)** | 0 survivors, 0 timed-out (`--min-score=90` passed) |
| `open-inside` | `src/utils/open-inside.ts` | 30.0% (15/50) | **86.0% (43/50)** | 7 survivors, 0 timed-out (`--min-score=86` passed) |
| `static` | `src/utils/static.ts` | 46.0% (98/213) | **73.2% (156/213)** | 57 survivors, 0 timed-out (`--min-score=73` passed) |

> **Harness note discovered during testing:** Mutating `src/utils/open-inside.ts:177` (`if (n === 0) throw ...`) to `if (false)` turns `while (filled < length)` into a tight synchronous infinite loop that ignores Bun's default `SIGTERM` from `proc.kill()` in `runTestsInDir()`. `tests/mutation-static.test.ts` isolates the truncated-file check in a `2000ms` `SIGKILL`-bounded subprocess on Bun (in-process on Node/Deno) so the mutant is killed cleanly in ~2s without hanging. Upgrading `proc.kill()` to `proc.kill('SIGKILL')` in `scripts/bug-hunter/layer5-mutation.ts` is left as a separate follow-up.

## `src/utils/accept-encoding.ts` (0 surviving mutants)

All 12 mutants are killed.

## `src/utils/open-inside.ts` (7 surviving mutants)

1. `src/utils/open-inside.ts:12` `[Equality(=== -> !==)]` `(process.platform === 'darwin' ? 0x20000000 : (constants.O_NOFOLLOW ?? 0))`
   - **Platform-specific constant:** `O_NOFOLLOW_ANY` (`0x20000000`) is a macOS-only `open(2)` flag evaluated at module load.
2. `src/utils/open-inside.ts:42` `[GuardBypass]` `if (!isThere) return false;`
   - **Case-insensitive filesystem guard:** on Linux, `lstatSync(path)` throws `ENOENT` for a mismatched-case filename and exits through `catch { return false; }`.
3. `src/utils/open-inside.ts:52` `[GuardBypass]` `if (HAS_PROC) {`
   - **Platform fast path:** when `HAS_PROC` is bypassed on Linux, `openedInside()` falls through to the 6-iteration `lstatSync` + `realpathSync.native` verification loop (lines 57–65), which produces the same security decision for non-racing files.
4. `src/utils/open-inside.ts:61` `[Logic(|| -> &&)]` (first `||`) `now.ino !== st.ino || now.dev !== st.dev || realpathSync.native(realFile) !== realFile`
   - **Non-`/proc` TOCTOU defense-in-depth:** `dev` never changes on a single-filesystem temp directory; exercised via non-`/proc` `freebsd` subprocess where no concurrent swap occurs.
5. `src/utils/open-inside.ts:61` `[Logic(|| -> &&)]` (second `||`) `now.ino !== st.ino || now.dev !== st.dev || realpathSync.native(realFile) !== realFile`
   - **Non-`/proc` TOCTOU defense-in-depth:** same as #4.
6. `src/utils/open-inside.ts:110` `[Logic(&& -> ||)]` `found.isFile() && canSendOpened(Number(found.size)) ? openFound(...) : null`
   - **Redundant pre-check:** `openFound()` re-checks both `st.isFile()` and `canSendOpened(Number(st.size))` on line 134 and closes the fd before returning `null`.
7. `src/utils/open-inside.ts:134` `[Boundary(> -> >=)]` `Number(st.nlink) > 0`
   - **POSIX unlink race guard:** `nlink === 0` can only occur if the file is unlinked between `openSync()` and `fstatSync()`.

## `src/utils/static.ts` (57 surviving mutants)

### `openVariant()` fast-path and redundant checks (4 mutants)

1. `src/utils/static.ts:83` `[GuardBypass]` `if (!existsSync(path)) continue;`
   - **Fast-path pre-check:** skipping `existsSync` falls into `openPlain` / `realpathSync.native`, which catches `ENOENT` and continues with the same result.
2. `src/utils/static.ts:95` `[GuardBypass]` `if (!st.isFile()) continue;`
   - **Redundant guard:** line 102 re-checks `st.isFile()` before returning the variant.
3. `src/utils/static.ts:96` `[GuardBypass]` `if (canSendOpened(Number(st.size))) {`
   - **Equivalent output:** skipping `openInside` leaves `opened = null`, and `serveSpaFallback`/handler sends the same bytes via `runtime.openFile(variant.realFile).full(sz)`.
4. `src/utils/static.ts:98` `[GuardBypass]` `if (!opened) continue;`
   - **TOCTOU defense-in-depth:** only triggered when `openInside` returns `null` after `realpathSync.native` and `statSync` already validated the file inside `realRoot`.

### `openVariantFirst()` fast-path fallback (6 mutants)

`openVariantFirst()` is a zero-extra-open fast path; returning `undefined` or throwing falls through to `openVariant()` which performs the exact same validation and response generation.

5. `src/utils/static.ts:125` `[GuardBypass]` `if (!found) continue;`
   - **Equivalent fallback:** `found.isFile()` throws `TypeError`, caught by `try/catch`, returns `undefined`, falls back to `openVariant`.
6. `src/utils/static.ts:126` `[Logic(|| -> &&)]` `!found.isFile() || !canSendOpened(Number(found.size))`
   - **Equivalent fallback:** falls back to `openVariant`.
7. `src/utils/static.ts:126` `[GuardBypass]` `if (!found.isFile() || !canSendOpened(Number(found.size))) return undefined;`
   - **Equivalent fallback:** falls back to `openVariant`.
8. `src/utils/static.ts:127` `[GuardBypass]` `if (!isGood(found)) continue;`
   - **Equivalent fallback:** line 131 re-checks `isGood(st)`, closes `opened`, returns `undefined`, falls back to `openVariant`.
9. `src/utils/static.ts:129` `[GuardBypass]` `if (!opened) return undefined;`
   - **Equivalent fallback:** dereferencing `opened.realFile` throws `TypeError`, caught by `try/catch`, returns `undefined`, falls back to `openVariant`.
10. `src/utils/static.ts:131` `[GuardBypass]` `if (isGood(st)) return { ... }`
    - **TOCTOU race guard:** only differs if the sibling variant file is modified between `lookAt()` and `openSibling()`.

### `cacheMetadata` configuration cache (3 mutants)

11. `src/utils/static.ts:159` `[Equality(!== -> ===)]` `options.cacheMetadata !== undefined`
    - **Performance cache config:** `metaCache` re-validates `realpathSync.native` and `statSync` on every hit, so HTTP responses are identical whether caching is enabled or disabled.
12. `src/utils/static.ts:163` `[Equality(=== -> !==)]` `typeof cacheOpt === 'object' ? (cacheOpt.maxEntries ?? 1000) : 1000`
    - **Performance cache config:** same as #11 (without `node:fs` call-count mocking).
13. `src/utils/static.ts:164` `[Equality(=== -> !==)]` `typeof cacheOpt === 'object' ? (cacheOpt.ttlMs ?? 30_000) : 30_000`
    - **Performance cache config:** same as #11.

### `serveSpaFallback()` redundant guards (5 mutants)

14. `src/utils/static.ts:180` `[GuardBypass]` `if (!options.spa) return downstream;`
    - **Redundant guard:** every call site (lines 248, 269, 315, 382, 406, 416, 427) already checks `options.spa && ctx._isStaticFallback`.
15. `src/utils/static.ts:190` `[Equality(!== -> ===)]` `resolvedFallback !== realRoot && !resolvedFallback.startsWith(realPrefix)`
    - **Equivalent on directory:** when `resolvedFallback === realRoot`, `realRoot` is a directory, so line 197 (`!opened.st.isFile()`) returns `downstream` either way.
16. `src/utils/static.ts:192` `[GuardBypass]` `if (!opened) return downstream;`
    - **Equivalent via catch:** dereferencing `opened.st` throws `TypeError`, caught by line 214, returns `downstream`.
17. `src/utils/static.ts:195` `[Boundary(> -> >=)]` `const sendBody = !isHead && sz > 0;`
    - **Equivalent empty response body:** `opened.body(path, 0, 0)` returns a 0-byte `Buffer`, identical in HTTP body (`''`) to `''`.
18. `src/utils/static.ts:197` `[GuardBypass]` `if (!opened.st.isFile()) return downstream;`
    - **Redundant/directory guard:** `readSync` on a directory fd fails with `EISDIR` and falls into line 214 (`return downstream`).

### Path resolution & fast-path checks (12 mutants)

19. `src/utils/static.ts:252` `[Logic(|| -> &&)]` (1st `||`) `isOdd || sep !== '/' || decodedPath.charCodeAt(0) !== 47 || decodedPath.endsWith('/')`
    - **Equivalent path normalization:** `resolve(rootDir, decodedPath.replace(/^\/+/, ''))` produces the same path as `rootPrefix + decodedPath.slice(1)` for normal POSIX paths.
20. `src/utils/static.ts:252` `[Logic(|| -> &&)]` (2nd `||`) same line
    - **Equivalent path normalization:** same as #19.
21. `src/utils/static.ts:252` `[Equality(!== -> ===)]` `sep !== '/'`
    - **Platform/equivalent path normalization:** same as #19.
22. `src/utils/static.ts:252` `[Equality(!== -> ===)]` `decodedPath.charCodeAt(0) !== 47`
    - **Equivalent path normalization:** same as #19.
23. `src/utils/static.ts:267` `[Equality(=== -> !==)]` `first === undefined && !existsSync(filePath) && (filePath.endsWith('.html') || !existsSync(...))`
    - **Fast-path pre-check:** when bypassed, `resolveSafeFile()` runs and returns the same missing/found result.
24. `src/utils/static.ts:267` `[Logic(|| -> &&)]` `filePath.endsWith('.html') || !existsSync(`${filePath}.html`)`
    - **Fast-path pre-check:** line 368 re-checks `!filePath.endsWith('.html')` inside `resolveSafeFile()`.
25. `src/utils/static.ts:281` `[Equality(!== -> ===)]` `const plain = knownRealRoot !== undefined && !first ? openPlain(...) : null;`
    - **Fast-path optimization:** falling back to `metaCache` / `resolveSafeFile()` produces the same HTTP response.
26. `src/utils/static.ts:290` `[GuardBypass]` `if (first) {`
    - **Fast-path optimization:** `first` is still used on line 439; bypassing line 290 re-runs `resolveSafeFile()` for the same metadata.
27. `src/utils/static.ts:296` `[Logic(|| -> &&)]` `plain || first ? undefined : metaCache?.get(filePath)`
    - **Performance cache optimization:** same HTTP result with or without cache lookup.
28. `src/utils/static.ts:297` `[Logic(|| -> &&)]` `Boolean(plain || first)`
    - **Performance cache optimization:** same HTTP result with or without cache lookup.
29. `src/utils/static.ts:298` `[GuardBypass]` `if (cached && Date.now() < cached.expiresAt)`
    - **Performance cache optimization:** falling through to `resolveSafeFile()` re-validates on disk and returns the same HTTP response.
30. `src/utils/static.ts:298` `[Boundary(< -> <=)]` `Date.now() < cached.expiresAt`
    - **Performance cache optimization:** exact millisecond TTL boundary produces identical HTTP response.

### Cache revalidation, `resolveSafeFile()`, and `openInside()` error handling (22 mutants)

31. `src/utils/static.ts:305` `[GuardBypass]` `if (liveReal !== realRoot && !liveReal.startsWith(realPrefix))`
    - **Redundant defense-in-depth:** line 309 deletes the stale cache entry, then `resolveSafeFile()` line 354 and line 378 return `403`.
32. `src/utils/static.ts:305` `[Equality(!== -> ===)]` `liveReal !== realRoot`
    - **Redundant defense-in-depth:** same as #31.
33. `src/utils/static.ts:313` `[GuardBypass]` `if (!st.isFile())`
    - **Redundant defense-in-depth:** line 425 re-checks `!opened.st.isFile()` and returns `next()` / SPA fallback.
34. `src/utils/static.ts:355` `[GuardBypass]` `if (!isExactName(candidate.slice(rootPrefix.length), r, realRoot)) return null;`
    - **Non-Linux case-insensitive FS guard:** `isExactName()` returns `true` unconditionally on Linux.
35. `src/utils/static.ts:367` `[Logic(&& -> ||)]` `found = idxFile && idxFile.st.isFile() ? idxFile : null;`
    - **Equivalent via catch/check:** when `idxFile` is `null`, `idxFile.st.isFile()` throws `TypeError`, caught by line 405, returns `next()` / SPA fallback.
36. `src/utils/static.ts:391` `[GuardBypass]` `if (metaCache)`
    - **Performance cache write:** same HTTP response without populating `metaCache`.
37. `src/utils/static.ts:392` `[GuardBypass]` `if (metaCache.size >= cacheMax)`
    - **Performance cache eviction:** LRU eviction cap does not change HTTP responses.
38. `src/utils/static.ts:392` `[Boundary(>= -> >)]` `metaCache.size >= cacheMax`
    - **Performance cache eviction:** off-by-one LRU cap does not change HTTP responses.
39. `src/utils/static.ts:394` `[GuardBypass]` `if (oldest !== undefined) metaCache.delete(oldest);`
    - **Performance cache eviction:** same as #37.
40. `src/utils/static.ts:394` `[Equality(!== -> ===)]` `oldest !== undefined`
    - **Performance cache eviction:** same as #37.
41. `src/utils/static.ts:406` `[Logic(&& -> ||)]` `return (options.spa && ctx._isStaticFallback) ? serveSpaFallback(next, req) : next?.();`
    - **Error-path SPA fallback:** only reached if `getRealRoot()` rejects unexpectedly after `existsSync()` already passed.
42. `src/utils/static.ts:414` `[Logic(&& -> ||)]` (1st `&&`) `err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR' && err?.code !== 'ENXIO'`
    - **TOCTOU error code handling:** only `EACCES` is deterministically triggered without racing file deletion/FIFO replacement between `statSync` and `openInside`.
43. `src/utils/static.ts:414` `[Logic(&& -> ||)]` (2nd `&&`) same line
    - **TOCTOU error code handling:** same as #42.
44. `src/utils/static.ts:416` `[Logic(&& -> ||)]` `return (options.spa && ctx._isStaticFallback) ? serveSpaFallback(next, req) : next?.();`
    - **TOCTOU error path:** only reached when `openInside()` throws `ENOENT`/`ENOTDIR`/`ENXIO` after `statSync` succeeded.
45. `src/utils/static.ts:418` `[GuardBypass]` `if (openFirst && !opened)`
    - **TOCTOU symlink-swap guard:** only triggered if the file is swapped to an outside symlink in the window between `resolveSafeFile()` and `openInside()`.
46. `src/utils/static.ts:424` `[GuardBypass]` `if (opened && !first)`
    - **TOCTOU re-stat guard:** only differs if the file changes type/size/mtime between `resolveSafeFile()` and `openInside()`.
47. `src/utils/static.ts:425` `[GuardBypass]` `if (!opened.st.isFile())`
    - **TOCTOU re-stat guard:** same as #46.
48. `src/utils/static.ts:427` `[Logic(&& -> ||)]` `return (options.spa && ctx._isStaticFallback) ? serveSpaFallback(next, req) : next?.();`
    - **TOCTOU re-stat guard:** same as #46.
49. `src/utils/static.ts:430` `[GuardBypass]` `if (Number(opened.st.size) !== fileSize || openedMtime !== mtimeMs)`
    - **TOCTOU re-stat guard:** same as #46.
50. `src/utils/static.ts:430` `[Logic(|| -> &&)]` same line
    - **TOCTOU re-stat guard:** same as #46.
51. `src/utils/static.ts:430` `[Equality(!== -> ===)]` `Number(opened.st.size) !== fileSize`
    - **TOCTOU re-stat guard:** same as #46.
52. `src/utils/static.ts:430` `[Equality(!== -> ===)]` `openedMtime !== mtimeMs`
    - **TOCTOU re-stat guard:** same as #46.

### `Range` mathematically redundant guards (5 mutants)

53. `src/utils/static.ts:513` `[GuardBypass]` `if (suffixLen === 0)`
    - **Mathematically redundant:** when `suffixLen === 0`, line 519 sets `start = fileSize`, which line 522 (`start >= fileSize`) rejects with `416`.
54. `src/utils/static.ts:522` `[Logic(|| -> &&)]` (1st `||`) `!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= fileSize || start > end`
    - **Mathematically redundant:** `validDigits = /^\d+$/` on line 503 already guarantees `startStr`/`endStr` are non-negative integers; `start < 0` is impossible via `Math.max(0, ...)`.
55. `src/utils/static.ts:522` `[Logic(|| -> &&)]` (2nd `||`) same line
    - **Mathematically redundant:** same as #54.
56. `src/utils/static.ts:522` `[Logic(|| -> &&)]` (3rd `||`) same line
    - **Mathematically redundant:** same as #54.
57. `src/utils/static.ts:522` `[Boundary(>= -> >)]` `start >= fileSize`
    - **Mathematically redundant:** `end` is clamped to `fileSize - 1` (line 510 / 520), so `start >= fileSize` always implies `start > end`.
