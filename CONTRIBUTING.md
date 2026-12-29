# Contributing to BareJS

First off, thank you for considering contributing to BareJS! It's people like you who make BareJS a world-class web engine.

## 🏎️ Performance First
BareJS is built for speed. When submitting a pull request, please ensure that:
1. Your changes do not increase the latency of the core routing engine.
2. You avoid unnecessary object allocations in the "hot path" (request/response flow).
3. If you add a feature, please include a benchmark comparison if applicable.

## 🛠️ How Can I Contribute?

### Reporting Bugs
* Use the GitHub Issue Tracker.
* Describe the steps to reproduce the bug.
* Include your Bun version and OS details.

### Suggesting Enhancements
* Open an issue to discuss the idea before implementation.
* Explain why this enhancement would be useful for the "minimalist" goal of BareJS.

### Pull Requests
1. **Fork** the repository and create your branch from `main`.
2. **Install** dependencies: `bun install`.
3. **Write tests** for your new functionality.
4. **Check types and docs**: `bun run typecheck`, `bun run build` and `bun run test:docs`.
5. **Update Documentation**: If you change an API, update `README.md`, `docs/`, `llms.txt` and `CHANGELOG.md`.

## 🏗️ Development Setup
```bash
# Clone your fork
git clone https://github.com/xarhang/bareJS.git
cd bareJS

# Install Bun dependencies
bun install

# Run full tests (Bun, Node.js, Deno)
bun test
bun run test:node
bun run test:deno
# barejs/edge in the runtime of Cloudflare Workers, without an account
bun add -d --no-save miniflare && bun run test:workerd

# Run benchmarks to ensure no performance regression
bun run bench
```

## 🚀 Release & Publish Workflow
1. Set the version in `package.json`, and date its section in `CHANGELOG.md`.
2. Run `bun run build` and `bun run docs:sync`, which writes the version to `jsr.json` and the website.
3. Merge to `main`.
4. Start the workflow [`ci.yml`](./.github/workflows/ci.yml) on `main` and wait until it passes. Only a run started by hand includes macOS.
5. Start the workflow [`publish.yml`](./.github/workflows/publish.yml) on `main`. It runs the tests, publishes to npm and JSR, and creates the tag and the release page. The page gets the text of the input `notes`, or the section of `CHANGELOG.md`.
