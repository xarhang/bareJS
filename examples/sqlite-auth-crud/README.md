# BareJS Production Example: SQLite + JWT Auth + IDOR-Safe CRUD

A zero-external-dependency production backend template featuring:

- **Native SQLite** (`bun:sqlite` on Bun, `node:sqlite` on Node.js `>= 22.5`)
- **Password Hashing & JWT Auth** (`Hash.make` / `Hash.verify` Argon2id/scrypt + `bareAuth`)
- **Automatic Secret Stripping** (response schemas strip `password_hash` automatically)
- **IDOR Protection** (every task read/update/delete enforces `WHERE id = ? AND user_id = ?`)
- **RFC 9457 Problem Details** (`ctx.problem(409/401/404, ...)`) + **OpenAPI 3.1 Scalar UI** (`/docs`)

## Quick Start

```bash
bun run examples/sqlite-auth-crud/server.ts
```

Open `http://localhost:3000/docs` to test `/auth/register`, `/auth/login`, and `/api/tasks` interactively.
