# BareJS AI-Native Full-Stack Demo

A zero-config, single-command full-stack AI application showcasing:

- **Zero-Config Local Demo Mode** — works out of the box with **no API key required**
- **Optional Real LLM Mode** — set `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` to automatically switch to `openaiModel()` / `anthropicModel()` in `barejs/agent`
- **Multilingual Agent Memory (`barejs/memory`)** — powered by `Intl.Segmenter` BM25 across English, Lao (`ລາວ`), Thai (`ไทย`), Chinese (`中文`), Japanese (`日本語`), and Vietnamese
- **Strict Tenant/User Isolation** — switch between `acme / alice` and `acme / bob` in the UI to verify zero cross-tenant leakage
- **Vercel AI SDK Data Stream v1 (`barejs/ai`)** — real-time token + tool-call streaming on `POST /api/chat`
- **OAuth 2.1 / RFC 9728 MCP Server (`barejs/mcp`)** — Streamable HTTP MCP at `POST /mcp` and discovery at `/.well-known/oauth-protected-resource`
- **Browser-Only Typed RPC (`barejs/client`, 3.5 KB gz)** — served at `/client.js`

## Quick Start

```bash
# 1. Zero-config local demo (no API key needed!)
bun run examples/ai-fullstack-app/server.ts

# 2. Optional: connect OpenAI or Anthropic
OPENAI_API_KEY=sk-... bun run examples/ai-fullstack-app/server.ts
ANTHROPIC_API_KEY=sk-ant-... bun run examples/ai-fullstack-app/server.ts
```

Open `http://localhost:3000` in your browser.
