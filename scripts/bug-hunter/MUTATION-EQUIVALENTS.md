# Mutants that no test catches

`bun run test:mutate --target=<name> --max-mutants=all` prints every surviving mutant with its line. This page says why the survivors of each target are accepted. It quotes the code and not line numbers, because those move.

**A mutant is equivalent only when no input gives another answer, another error or a clearly different time.** Show it: run the changed code against the real one on many inputs, and for a race swap the file at the exact moment (`tests/mutation-gaps.test.ts` shows how). "A later check also stops it" was wrong many times: a forged JWT signature, a file swapped for a symlink and an email without a dot in its domain were all called redundant and were not.

The tests of a target must pass in the copy that the mutation run makes, or every mutant looks killed. The run checks this first.

| Target | Score | Threshold |
| --- | ---: | ---: |
| `rate-limit`, `rate-table` | 100% | 90 |
| `cookie-text` | 80% (8 of 10) | 80 |
| `revoked` | 93.3% | 90 |
| `auth` | 94.4% | 90 |
| `jwt-algs` | 92.9% | 90 |
| `context` | 90.7% | 90 |
| `queue` | 92.2% | 90 |
| `mcp` | 90.1% | 90 |
| `validators` | 93.1% | 90 |
| `native-schema` | 91.9% | 90 |
| `accept-encoding` | 100% | 90 |
| `open-inside` | 90% (as root) | 86 |
| `static` | 84% (as root) | 82 |
| `response-projector` | 72.4% | 71 |

`static` and `response-projector` stay under 90%: what is left is mostly fast paths and caches with the same answer, and `src/` is not changed only for a score.

## `revoked`, `auth`, `jwt-algs`
- `revokedTokens.size === 0`, and the check before `getEcdsaTwinToken()`: skip work when nothing is revoked.
- `/^[A-Za-z0-9_-]+$/.test(sigB64)`: the signature is encoded again and compared afterwards.
- `firstDot === -1 || secondDot === -1`: without a second dot, the third search starts at 0 and finds the first one.
- `d1 <= 0`, `!key || typeof key === 'string'`: the parser or the key check after it gives the same `null`.
- `stripProtoKeys()` and the checks before it: it looks at each value again when it takes it off the stack.
- `validateCryptoKeyForAlg(imported, alg)`: `importKey()` was already told the algorithm. Second line of defence.
- `Array.isArray(body?.keys)`: a reply without `keys` throws one line later, into the same `catch`.
- `err?.message || err` in the message for old runtimes.

## `cookie-text`, `context`
- `<` against `<=` in loops over characters: one more round over nothing.
- Fast paths: `contentType === "application/json"`, `typeof peeked === "string"`, a reply without headers.
- Checks on `BODY_BYTES`: only on Node.js, where the Vitest suite covers them.

## `validators`
- `if (isCtx) ctx.body = ...`: `ctx.jsonBody()` has set it.
- `code >= 100 && code <= 599`: `isStatusResponseMap()` has checked the keys.
- `!node`, `!cur`, `Object.hasOwn(out, k)`, `HEADER_FORBIDDEN_KEYS.has(dk)`: a value like that is refused one step before or after.
- `isZodBody`: Zod errors are caught in `compileSingleSchema()`.
- `root && isNativeRefSchema(root)`: TypeBox throws on such a `$ref`, and the same fallback runs.
- Real gaps, not equivalent: `FormatRegistry.Has(name)`, `schema.type` in `validate()`, and `root !== schema` for a schema that refers to itself.

## `queue`
- `unref()` of the timer of `restore()`, and waiters of `drain()` that stay in the list after a timeout: only kept a little longer.
- `>` against `>=` where the work would be on nothing.

## `mcp`
- `__proto__`, `constructor` and `prototype` are left out by the JSON parser and again from the arguments: each check alone is enough.
- The second search for path parameters: OpenAPI has found them already.
- The size of a body without a stream: no engine gives such a request a body.
- `origin !== 'http://localhost'`: the parts of the path are encoded before. Second line of defence.

## `native-schema`
- The ranges of month and day: `Date.UTC()` and back gives another date.
- The first checks of an IPv6 address: groups are counted and matched afterwards.
- `state.rare`, a stored token: skip work, same answer.
- Type checks on keywords that a valid schema always has as an object.

## `response-projector`
- Stored results and the choice between compiled and interpreted code: same reply. That a stored result keeps deep `$ref` schemas fast is tested.
- Not equivalent and not tested one by one: combinations of `const`, `enum`, `additionalProperties`, `patternProperties` and `items` inside `anyOf` and `oneOf`, in `acceptsUnnamed()`, `pickNarrowed()` and `projectUncached()`. 180,000 random replies with secret fields showed no leak in the real code.

## `static`, `open-inside`
- `openVariantFirst()`, `openPlain()`, `first`, `plain`, `existsSync()`: fast paths. Without them the full check runs and gives the same reply.
- `sep !== '/'` and the rest of that line: `resolve()` gives the same path.
- The checks of a range after `/^\d+$/` and `Math.max(0, ...)`.
- macOS, Windows and file systems that ignore case: covered by the CI jobs there, not by this run on Linux.
- As root, the test of a file without read permission does nothing.
