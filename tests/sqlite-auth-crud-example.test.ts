import { describe, expect, test } from 'bun:test';
import { bareRpc } from '../src/index';
import { createTaskApp } from '../examples/sqlite-auth-crud/server';

describe('examples/sqlite-auth-crud E2E', () => {
  test('full auth + secret stripping + CRUD + IDOR isolation via bareRpc(app)', async () => {
    const { app, close } = await createTaskApp({ dbPath: ':memory:', jwtSecret: 'test-secret-key-at-least-32-chars!!' });
    try {
      const api = bareRpc(app);

      // 1. Register Alice & verify password_hash is stripped by response schema
      const regA = await api.auth.register.post({
        body: { email: 'alice@example.com', password: 'StrongPassword123!', name: 'Alice' }
      });
      expect(regA.status).toBe(201);
      expect(regA.data?.user.email).toBe('alice@example.com');
      expect((regA.data?.user as any).password_hash).toBeUndefined();
      const tokenA = regA.data!.token;

      // 2. Duplicate email -> 409 Conflict (RFC 9457)
      const dup = await app.request('/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'alice@example.com', password: 'StrongPassword123!', name: 'Alice' })
      });
      expect(dup.status).toBe(409);
      expect(dup.headers.get('content-type')).toContain('application/problem+json');

      // 3. Login with wrong password -> 401; valid password -> 200
      const badLogin = await app.request('/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'alice@example.com', password: 'wrong' })
      });
      expect(badLogin.status).toBe(401);

      const goodLogin = await api.auth.login.post({
        body: { email: 'alice@example.com', password: 'StrongPassword123!' }
      });
      expect(goodLogin.status).toBe(200);
      expect((goodLogin.data?.user as any).password_hash).toBeUndefined();

      // 4. Unauthenticated /api/tasks -> 401
      expect((await app.request('/api/tasks')).status).toBe(401);

      // 5. Alice creates, lists, updates, and filters tasks
      const authA = { authorization: `Bearer ${tokenA}` };
      const created = await app.request('/api/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...authA },
        body: JSON.stringify({ title: 'Ship BareJS production app', priority: 'high' })
      });
      expect(created.status).toBe(201);
      const task = (await created.json()) as { id: number; title: string; priority: string; done: boolean };
      expect(task.done).toBe(false);

      const updated = await app.request(`/api/tasks/${task.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', ...authA },
        body: JSON.stringify({ done: true })
      });
      expect(updated.status).toBe(200);
      expect(((await updated.json()) as { done: boolean }).done).toBe(true);

      const doneList = await app.request('/api/tasks?done=true', { headers: authA });
      expect(((await doneList.json()) as { tasks: unknown[] }).tasks.length).toBe(1);

      // 6. IDOR protection: Register Bob and verify Bob CANNOT read, update, or delete Alice's task!
      const regB = await api.auth.register.post({
        body: { email: 'bob@example.com', password: 'BobPassword123!', name: 'Bob' }
      });
      const authB = { authorization: `Bearer ${regB.data!.token}` };

      const bobList = await app.request('/api/tasks', { headers: authB });
      expect(((await bobList.json()) as { tasks: unknown[] }).tasks).toEqual([]);

      const bobPatch = await app.request(`/api/tasks/${task.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', ...authB },
        body: JSON.stringify({ title: 'Hacked by Bob' })
      });
      expect(bobPatch.status).toBe(404);

      const bobDelete = await app.request(`/api/tasks/${task.id}`, { method: 'DELETE', headers: authB });
      expect(bobDelete.status).toBe(404);

      // 7. Alice deletes her own task -> 200
      const aliceDelete = await app.request(`/api/tasks/${task.id}`, { method: 'DELETE', headers: authA });
      expect(aliceDelete.status).toBe(200);
    } finally {
      close();
    }
  });
});
