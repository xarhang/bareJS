/**
 * BareJS Production Example: SQLite + Argon2id/scrypt Auth + JWT + Owner-Isolated Typed CRUD
 *
 * Features:
 * - Zero external DB dependencies (uses native `bun:sqlite` on Bun, or `node:sqlite` on Node >= 22.5)
 * - Built-in `Hash` (Argon2id/scrypt) password hashing + `bareAuth` JWT authentication
 * - Single-pass response schema projection (automatically strips `password_hash` from responses)
 * - Strict IDOR protection (every task query/update/delete is scoped to `ctx.user.sub`)
 * - RFC 9457 `ctx.problem()` errors, regex params (`/api/tasks/:id{[0-9]+}`), OpenAPI 3.1 (`/docs`)
 *
 * Run:
 *   bun run examples/sqlite-auth-crud/server.ts
 */

import {
  BareJS,
  Hash,
  Type,
  bareAuth,
  cors,
  createToken,
  healthcheck,
  rateLimit,
  securityHeaders,
  tracing
} from '../../src/index';

interface SqliteStatement {
  run(...params: any[]): { changes?: number; lastInsertRowid?: number | bigint };
  get(...params: any[]): any;
  all(...params: any[]): any[];
}

interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

async function openSqlite(dbPath: string): Promise<SqliteDb> {
  if (typeof (globalThis as any).Bun !== 'undefined') {
    const bunSqlite = 'bun:' + 'sqlite';
    const mod = await import(bunSqlite);
    const db = new mod.Database(dbPath);
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    return db as unknown as SqliteDb;
  }
  const nodeSqlite = 'node:' + 'sqlite';
  const mod = await import(nodeSqlite);
  const db = new mod.DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  return db as unknown as SqliteDb;
}

const UserPublicSchema = Type.Object({
  id: Type.Integer(),
  email: Type.String(),
  name: Type.String()
});

const TaskSchema = Type.Object({
  id: Type.Integer(),
  title: Type.String(),
  priority: Type.String(),
  done: Type.Boolean(),
  created_at: Type.String()
});

export async function createTaskApp(
  options: { dbPath?: string; jwtSecret?: string; authRateLimitMax?: number } = {}
) {
  const dbPath = options.dbPath ?? ':memory:';
  const resolvedSecret = options.jwtSecret ?? process.env.JWT_SECRET;
  if (!resolvedSecret && process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET environment variable is required in production');
  }
  const jwtSecret = resolvedSecret ?? 'barejs-dev-secret-change-me-in-production-32bytes!';

  const db = await openSqlite(dbPath);

  // Precompute dummy hash once so /auth/login runs Argon2id/scrypt even when the email does not exist (anti-timing oracle).
  const dummyPasswordHash = await Hash.make('barejs-constant-time-dummy-password');

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      priority TEXT NOT NULL DEFAULT 'medium',
      done INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
  `);

  const insertUser = db.prepare('INSERT INTO users (email, name, password_hash) VALUES (?, ?, ?)');
  const findUserByEmail = db.prepare('SELECT id, email, name, password_hash FROM users WHERE email = ?');
  const listTasks = db.prepare(
    'SELECT id, title, priority, done, created_at FROM tasks WHERE user_id = ? ORDER BY id DESC LIMIT ?'
  );
  const listTasksByDone = db.prepare(
    'SELECT id, title, priority, done, created_at FROM tasks WHERE user_id = ? AND done = ? ORDER BY id DESC LIMIT ?'
  );
  const findTaskOwned = db.prepare('SELECT id, title, priority, done, created_at FROM tasks WHERE id = ? AND user_id = ?');
  const insertTask = db.prepare('INSERT INTO tasks (user_id, title, priority) VALUES (?, ?, ?)');
  const updateTaskOwned = db.prepare(
    'UPDATE tasks SET title = ?, priority = ?, done = ? WHERE id = ? AND user_id = ?'
  );
  const deleteTaskOwned = db.prepare('DELETE FROM tasks WHERE id = ? AND user_id = ?');

  const toTask = (row: any) => ({
    id: Number(row.id),
    title: String(row.title),
    priority: String(row.priority),
    done: Boolean(row.done),
    created_at: String(row.created_at)
  });

  const requireAuth = bareAuth({ secret: jwtSecret });
  const authLimiter = rateLimit({ max: options.authRateLimitMax ?? 20, windowMs: 60_000 });

  const app = new BareJS()
    .use(
      securityHeaders(),
      cors(),
      tracing(),
      healthcheck({ path: '/health', readyPath: '/ready', version: '1.0.0' })
    )
    .docs('/docs', {
      title: 'BareJS SQLite Auth CRUD API',
      version: '1.0.0',
      description: 'Production-ready SQLite + Argon2id/scrypt JWT Auth + IDOR-safe CRUD API'
    })
    .post(
      '/auth/register',
      authLimiter,
      {
        detail: { summary: 'Register a new user', tags: ['Auth'] },
        body: Type.Object({
          email: Type.String({ minLength: 3, maxLength: 128 }),
          password: Type.String({ minLength: 8, maxLength: 128 }),
          name: Type.String({ minLength: 1, maxLength: 80 })
        }),
        response: {
          201: Type.Object({
            user: UserPublicSchema,
            token: Type.String()
          })
        }
      },
      async (ctx) => {
        const email = ctx.body.email.trim().toLowerCase();
        const name = ctx.body.name.trim();
        if (!email || !email.includes('@') || !name) {
          return ctx.problem(400, {
            code: 'INVALID_INPUT',
            detail: 'Valid email and non-empty name are required'
          });
        }
        if (findUserByEmail.get(email)) {
          return ctx.problem(409, {
            code: 'EMAIL_EXISTS',
            detail: 'An account with this email already exists'
          });
        }
        const password_hash = await Hash.make(ctx.body.password);
        let res: { lastInsertRowid?: number | bigint };
        try {
          res = insertUser.run(email, name, password_hash);
        } catch (err: any) {
          const msg = String(err?.message ?? '');
          if (msg.includes('UNIQUE') || err?.code === 'SQLITE_CONSTRAINT_UNIQUE' || err?.errcode === 2067) {
            return ctx.problem(409, {
              code: 'EMAIL_EXISTS',
              detail: 'An account with this email already exists'
            });
          }
          throw err;
        }
        const id = Number(res.lastInsertRowid);
        const token = await createToken({ sub: String(id), email }, jwtSecret, { expiresIn: '24h' });
        ctx.status(201);
        // password_hash is intentionally included here to demonstrate automatic response-schema stripping!
        return {
          user: { id, email, name, password_hash },
          token
        };
      }
    )
    .post(
      '/auth/login',
      authLimiter,
      {
        detail: { summary: 'Authenticate and receive a JWT', tags: ['Auth'] },
        body: Type.Object({
          email: Type.String({ minLength: 3, maxLength: 128 }),
          password: Type.String({ minLength: 1, maxLength: 128 })
        }),
        response: {
          200: Type.Object({
            user: UserPublicSchema,
            token: Type.String()
          })
        }
      },
      async (ctx) => {
        const email = ctx.body.email.trim().toLowerCase();
        const row = findUserByEmail.get(email);
        // Constant-time anti-enumeration: always verify against a real Argon2id/scrypt hash.
        const valid = await Hash.verify(ctx.body.password, row ? row.password_hash : dummyPasswordHash);
        if (!row || !valid) {
          return ctx.problem(401, {
            code: 'INVALID_CREDENTIALS',
            detail: 'Invalid email or password'
          });
        }
        const token = await createToken({ sub: String(row.id), email: row.email }, jwtSecret, { expiresIn: '24h' });
        return {
          user: { id: Number(row.id), email: row.email, name: row.name, password_hash: row.password_hash },
          token
        };
      }
    )
    .get(
      '/api/tasks',
      requireAuth,
      {
        detail: { summary: 'List tasks owned by the authenticated user', tags: ['Tasks'] },
        response: { 200: Type.Object({ tasks: Type.Array(TaskSchema) }) }
      },
      (ctx) => {
        const userId = Number((ctx.user as any).sub);
        const parsedLimit = Number(ctx.query.limit ?? 100);
        const limit = Number.isFinite(parsedLimit) ? Math.min(200, Math.max(1, Math.floor(parsedLimit))) : 100;
        const doneParam = ctx.query.done;
        const rows =
          doneParam === 'true' || doneParam === 'false'
            ? listTasksByDone.all(userId, doneParam === 'true' ? 1 : 0, limit)
            : listTasks.all(userId, limit);
        return { tasks: rows.map(toTask) };
      }
    )
    .post(
      '/api/tasks',
      requireAuth,
      {
        detail: { summary: 'Create a task for the authenticated user', tags: ['Tasks'] },
        body: Type.Object({
          title: Type.String({ minLength: 1, maxLength: 200 }),
          priority: Type.Optional(Type.Union([Type.Literal('low'), Type.Literal('medium'), Type.Literal('high')]))
        }),
        response: { 201: TaskSchema }
      },
      (ctx) => {
        const userId = Number((ctx.user as any).sub);
        const title = ctx.body.title.trim();
        if (!title) {
          return ctx.problem(400, { code: 'INVALID_INPUT', detail: 'Task title must be non-empty' });
        }
        const priority = ctx.body.priority ?? 'medium';
        const res = insertTask.run(userId, title, priority);
        const created = findTaskOwned.get(Number(res.lastInsertRowid), userId);
        ctx.status(201);
        return toTask(created);
      }
    )
    .patch(
      '/api/tasks/:id{[0-9]+}',
      requireAuth,
      {
        detail: { summary: 'Update a task owned by the authenticated user', tags: ['Tasks'] },
        params: Type.Object({ id: Type.Integer() }),
        body: Type.Object({
          title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
          priority: Type.Optional(Type.Union([Type.Literal('low'), Type.Literal('medium'), Type.Literal('high')])),
          done: Type.Optional(Type.Boolean())
        }),
        response: { 200: TaskSchema }
      },
      (ctx) => {
        const userId = Number((ctx.user as any).sub);
        const id = Number(ctx.params.id);
        const existing = findTaskOwned.get(id, userId);
        if (!existing) {
          return ctx.problem(404, { code: 'TASK_NOT_FOUND', detail: 'Task not found' });
        }
        const nextTitle = ctx.body.title !== undefined ? ctx.body.title.trim() : existing.title;
        if (!nextTitle) {
          return ctx.problem(400, { code: 'INVALID_INPUT', detail: 'Task title must be non-empty' });
        }
        const nextPriority = ctx.body.priority ?? existing.priority;
        const nextDone = ctx.body.done !== undefined ? (ctx.body.done ? 1 : 0) : existing.done;
        updateTaskOwned.run(nextTitle, nextPriority, nextDone, id, userId);
        return toTask(findTaskOwned.get(id, userId));
      }
    )
    .delete(
      '/api/tasks/:id{[0-9]+}',
      requireAuth,
      {
        detail: { summary: 'Delete a task owned by the authenticated user', tags: ['Tasks'] },
        params: Type.Object({ id: Type.Integer() }),
        response: { 200: Type.Object({ deleted: Type.Boolean(), id: Type.Integer() }) }
      },
      (ctx) => {
        const userId = Number((ctx.user as any).sub);
        const id = Number(ctx.params.id);
        const res = deleteTaskOwned.run(id, userId);
        if (!res.changes) {
          return ctx.problem(404, { code: 'TASK_NOT_FOUND', detail: 'Task not found' });
        }
        return { deleted: true, id };
      }
    );

  return {
    app,
    db,
    close: () => db.close()
  };
}

export type TaskApp = Awaited<ReturnType<typeof createTaskApp>>['app'];

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 3000);
  const dbPath = process.env.DB_PATH ?? 'tasks.sqlite';
  const { app } = await createTaskApp({ dbPath });
  app.listen(port);
  console.log(`🔥 BareJS SQLite Auth CRUD API running on http://localhost:${port}`);
  console.log(`   OpenAPI Docs: http://localhost:${port}/docs`);
  console.log(`   SQLite DB:    ${dbPath}`);
}
