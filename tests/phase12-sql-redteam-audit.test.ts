import { describe, expect, test } from 'bun:test';
import { sqliteStore, type SqliteDatabaseLike } from '../src/utils/store';
import { createTaskApp } from '../examples/sqlite-auth-crud/server';
import { app as aiApp, seedDemoMemories } from '../examples/ai-fullstack-app/server';

async function openMemSqlite(): Promise<SqliteDatabaseLike> {
  if (typeof (globalThis as any).Bun !== 'undefined') {
    const bunSqlite = 'bun:' + 'sqlite';
    const mod = await import(bunSqlite);
    return new mod.Database(':memory:') as unknown as SqliteDatabaseLike;
  }
  const nodeSqlite = 'node:' + 'sqlite';
  const mod = await import(nodeSqlite);
  return new mod.DatabaseSync(':memory:') as unknown as SqliteDatabaseLike;
}

describe('Phase 12: SQL Blind & Red-Team Security Audit', () => {
  test('1. sqliteStore rejects invalid/SQLi tableNames, quotes reserved identifiers, and enforces case-sensitive prefix isolation', async () => {
    // Reject SQLi strings, leading digits, empty strings, and >64-char identifiers
    for (const badTable of ['', '123bad', 'users; DROP TABLE bare_kv;--', 'a-b', 'a b', 'x'.repeat(65)]) {
      const db = await openMemSqlite();
      try {
        expect(() => sqliteStore(db, { tableName: badTable })).toThrow('Invalid SQLite tableName');
      } finally {
        db.close?.();
      }
    }

    // Valid SQLite reserved keywords work safely because identifier is double-quoted
    {
      const db = await openMemSqlite();
      const store = sqliteStore(db, { tableName: 'order' });
      try {
        await store.set('k1', { ok: true });
        expect(await store.get('k1')).toEqual({ ok: true });
      } finally {
        store.close?.();
      }
    }

    // SQLite LIKE is ASCII case-insensitive by default; keys() MUST NOT leak mixed-case tenant prefixes
    {
      const db = await openMemSqlite();
      const store = sqliteStore(db);
      try {
        await store.set('tenant:Alice:s1', 'secret-Alice');
        await store.set('tenant:alice:s2', 'secret-alice');
        await store.set('tenant:ALICE:s3', 'secret-ALICE');
        await store.set('tenant:bob:s4', 'secret-bob');

        expect(await store.keys!('tenant:Alice:')).toEqual(['tenant:Alice:s1']);
        expect(await store.keys!('tenant:alice:')).toEqual(['tenant:alice:s2']);
        expect(await store.keys!('tenant:ALICE:')).toEqual(['tenant:ALICE:s3']);

        // LIKE wildcards & SQLi payloads in keys/prefixes are treated strictly as literal data
        expect(await store.keys!('tenant:%')).toEqual([]);
        expect(await store.keys!('tenant:_____:')).toEqual([]);
        const sqliKey = "x' OR 1=1 --";
        await store.set(sqliKey, { safe: true });
        expect(await store.get(sqliKey)).toEqual({ safe: true });
        expect(await store.keys!(sqliKey)).toEqual([sqliKey]);
      } finally {
        store.close?.();
      }
    }
  });

  test('2. sqlite-auth-crud resists Blind SQLi, login timing oracle, TOCTOU register race, missing JWT exp/secret, and whitespace bypass', async () => {
    // Fail-closed in production when JWT_SECRET is missing
    const prevEnv = process.env.NODE_ENV;
    const prevSecret = process.env.JWT_SECRET;
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.JWT_SECRET;
      await expect(createTaskApp({ dbPath: ':memory:' })).rejects.toThrow('JWT_SECRET');
    } finally {
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
      if (prevSecret !== undefined) process.env.JWT_SECRET = prevSecret;
    }

    const { app, close } = await createTaskApp({
      dbPath: ':memory:',
      jwtSecret: 'redteam-secret-key-at-least-32-chars!!',
      authRateLimitMax: 100
    });
    try {
      // Register Alice
      const regRes = await app.request('/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'alice@test.com', password: 'Password123!', name: 'Alice' })
      });
      expect(regRes.status).toBe(201);
      const alice = (await regRes.json()) as { token: string; user: Record<string, unknown> };
      expect(alice.user.password_hash).toBeUndefined();

      // Verify JWT contains exp claim
      const claims = JSON.parse(Buffer.from(alice.token.split('.')[1]!, 'base64url').toString('utf8')) as {
        sub: string;
        exp?: number;
      };
      expect(claims.sub).toBe('1');
      expect(typeof claims.exp).toBe('number');
      expect(claims.exp!).toBeGreaterThan(Math.floor(Date.now() / 1000));

      const authA = { authorization: `Bearer ${alice.token}` };
      await app.request('/api/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...authA },
        body: JSON.stringify({ title: 'Alice Private Task', priority: 'high' })
      });

      // Blind SQLi payloads across login, query, and path params
      for (const payload of [
        "alice@test.com' OR '1'='1",
        "alice@test.com' AND 1=1 --",
        "' OR 1=1 --",
        "alice@test.com' AND (SELECT COUNT(*) FROM users) > 0 --",
        "alice@test.com' AND randomblob(100000000) --"
      ]) {
        const res = await app.request('/auth/login', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: payload, password: 'wrong' })
        });
        expect(res.status).toBe(401);
      }

      // Path param SQLi rejected by regex param /api/tasks/:id{[0-9]+}
      expect((await app.request('/api/tasks/1%20OR%201=1', { method: 'DELETE', headers: authA })).status).toBe(404);

      // Anti-timing oracle: non-existent email still executes Argon2id/scrypt verification (no <1ms short-circuit)
      const tMissStart = performance.now();
      const missRes = await app.request('/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'nobody@test.com', password: 'WrongPassword!' })
      });
      const tMiss = performance.now() - tMissStart;
      expect(missRes.status).toBe(401);

      const tHitStart = performance.now();
      const hitRes = await app.request('/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'alice@test.com', password: 'WrongPassword!' })
      });
      const tHit = performance.now() - tHitStart;
      expect(hitRes.status).toBe(401);
      // Previously ratio was >1600x; with dummy-hash verification both paths perform full password hashing.
      expect(tMiss).toBeGreaterThan(5);
      expect(tHit / Math.max(tMiss, 1)).toBeLessThan(10);

      // Concurrent Registration TOCTOU race returns [201, 409] (never 500)
      const [r1, r2] = await Promise.all([
        app.request('/auth/register', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'race@test.com', password: 'Password123!', name: 'Race1' })
        }),
        app.request('/auth/register', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: 'race@test.com', password: 'Password123!', name: 'Race2' })
        })
      ]);
      expect([r1.status, r2.status].sort()).toEqual([201, 409]);

      // Whitespace-only inputs rejected with 400 Problem Details
      const wsTask = await app.request('/api/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...authA },
        body: JSON.stringify({ title: '     ' })
      });
      expect(wsTask.status).toBe(400);

      const wsName = await app.request('/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'valid@test.com', password: 'Password123!', name: '   ' })
      });
      expect(wsName.status).toBe(400);

      // Bounded ?limit query works cleanly
      const limited = await app.request('/api/tasks?limit=1', { headers: authA });
      expect(limited.status).toBe(200);
      expect(((await limited.json()) as { tasks: unknown[] }).tasks.length).toBe(1);
    } finally {
      close();
    }
  });

  test('3. ai-fullstack-app returns clean 400s (never 500) on whitespace inputs and oversized IDs', async () => {
    await seedDemoMemories();
    const authA = { authorization: 'Bearer demo:acme:alice' };

    const wsMem = await aiApp.request('/api/memories', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authA },
      body: JSON.stringify({ content: '    ' })
    });
    expect(wsMem.status).toBe(400);

    const longId = await aiApp.request(`/api/memories/${'a'.repeat(200)}`, {
      method: 'DELETE',
      headers: authA
    });
    expect(longId.status).toBe(400);

    const wsChat = await aiApp.request('/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authA },
      body: JSON.stringify({ prompt: '    ' })
    });
    expect(wsChat.status).toBe(400);
  });
});
