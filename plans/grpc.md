# Plan: faster gRPC

Status, 28 December 2026: step 1 is built and waits for 0.90.0. The other steps are planned.

`barejs/grpc` ran on `node:http2`. The plan is to replace that layer with an HTTP/2 server of our own, written for gRPC, and to enter BareJS in the gRPC tests of [HttpArena](https://github.com/MDA2AV/HttpArena). TypeScript comes first. A Rust version follows only if the results call for it.

## Goals

- The public API of `barejs/grpc` stays the same: `grpc()`, `defineService()`, `proto`, and handlers in JavaScript.
- Reach the leading group of HttpArena's `unary-grpc` and `unary-grpc-tls` tests.
- Stay fast when headers differ from call to call, as they do for a client that sets a deadline.
- No new runtime dependency for the TypeScript version.

First place cannot be promised. In HttpArena's results of 26 December 2026 (commit `3ac680c`), the leaders sit within a few percent of each other while their servers use less than half of the 64 CPUs, so the load generator is probably the limit.

| Place | Server | Language | Requests per second | CPUs used |
| --- | --- | --- | --- | --- |
| 1 | mojo-http | Mojo | 7.50 million | 17.8 |
| 2 | cnetmod | C++ | 7.38 million | 11.5 |
| 3 | valk | Valk | 7.35 million | 13.4 |
| 9 | ntex | Rust | 7.16 million | 15.6 |
| 42 | grpc-go | Go | 0.85 million | 43.4 |

Requests are the average of the runs with 256 and 1,024 connections, and CPUs are from the run with 1,024. At 7.5 million requests per second, 64 CPUs leave about 8.5 µs for each call.

## Step 1: TypeScript

An HTTP/2 server on `Bun.listen` and `node:net`, with TLS from the runtime.

- Keep a small state for each stream instead of a stream object.
- Decode a header block once and reuse the result while the same bytes and the same HPACK table come back. Make the HPACK decoder fast as well, for headers that change.
- Gather the replies to one read and write them to the socket together.
- Compile the protobuf encoder and decoder of each message once.

It has to do everything the current server does:

- all four kinds of calls, metadata, deadlines and cancellation
- BareJS middleware before each call, and interceptors
- flow control in both directions, and slow readers without growing memory
- limits on message size, header size, streams, resets, control frames and nesting
- graceful shutdown

Before it is merged:

- [x] h2spec passes
- [x] fuzz area 18 runs against it, with damaged and cut frames
- [x] the grpc-go interop tests pass on Bun and Node.js, with and without TLS
- [x] the known HTTP/2 attacks are covered: rapid reset, CONTINUATION, SETTINGS, PING and HPACK floods
- [ ] the same input gives the same replies as the `node:http2` server
- [ ] slower than `node:http2` in no common case

## Step 2: HttpArena

Release step 1, then add `unary-grpc` and `unary-grpc-tls` to the BareJS entry. The entry uses the documented API and a released version. HttpArena's [rules](https://github.com/MDA2AV/HttpArena/blob/3ac680c/site/content/docs/add-framework/implementation-rules/frameworks/_index.md) forbid code shaped to the benchmark, in the entry and in the framework.

Ask the maintainers whether a framework may use a native addon. The rules do not mention it.

## Decision: is Rust needed?

Start step 3 if one of these holds:

- BareJS is below the leading group, and its own CPU use is the reason.
- Calls with changing headers are still too slow after the work on the HPACK decoder.

Otherwise step 3 is dropped.

## Step 3: Rust, optional

An extra package with a binary for each system. `barejs/grpc` uses it when it is installed and the TypeScript server when it is not. Both have the same features, and `barejs` itself stays complete without it.

| Part | Where |
| --- | --- |
| Sockets, TLS (rustls), HTTP/2, HPACK, deadlines, cancellation | Rust |
| Middleware, protobuf, handlers | JavaScript |
| Between them | Node-API, many calls in one crossing, through shared buffers |

Linux x64 and arm64 come first, then macOS and Windows.

### Safety

- Catch a panic at every entry from JavaScript, and close only the connection it belongs to.
- No `unsafe` in the protocol code. It is allowed only in the thin layer to JavaScript.
- Run h2spec, fuzzing and memory checks, and compare every reply with the TypeScript server.
- A memory fault in the `unsafe` layer would still end the process. The TypeScript server does not have this risk, so it stays the default.

### Order

1. HTTP/2 over plain TCP on Linux, as a trial outside this repository.
2. Compare it with the TypeScript server. Stop if it is not at least twice as fast with changing headers.
3. Add TLS, then the other systems, then the package.

## Credit

Gathering output, caching header blocks and keeping streams in slots are ideas also found in [mojo-http](https://github.com/drobertson-dev/mojo-http) (Apache-2.0 WITH LLVM-exception). No code is taken from it. If that changes, its licence and notice come with the code.
