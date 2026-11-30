/**
 * Production SQLite REST API Example (Bun)
 * Run: bun run examples/sqlite-rest-api.ts
 */
import { Database } from 'bun:sqlite';
import { BareJS, Type, securityHeaders, cors, tracing } from 'barejs';
import { etag } from 'barejs/etag';

const db = new Database(':memory:');
db.run(`
  CREATE TABLE items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    price REAL NOT NULL,
    internal_cost REAL NOT NULL DEFAULT 0
  )
`);

const ItemSchema = Type.Object({
  id: Type.Integer(),
  name: Type.String(),
  price: Type.Number()
});

const app = new BareJS()
  .use(securityHeaders(), cors(), tracing(), etag())
  .get('/items', {
    response: Type.Array(ItemSchema)
  }, () => db.query('SELECT * FROM items').all() as any[])
  .post('/items', {
    body: Type.Object({
      name: Type.String({ minLength: 1 }),
      price: Type.Number({ minimum: 0 })
    }),
    response: {
      201: ItemSchema
    }
  }, (ctx) => {
    const info = db
      .query('INSERT INTO items (name, price, internal_cost) VALUES (?, ?, ?) RETURNING *')
      .get(ctx.body.name, ctx.body.price, ctx.body.price * 0.4) as any;
    // `internal_cost` is automatically stripped by the declared response schema
    return ctx.status(201).json(info);
  })
  .docs('/docs', { title: 'BareJS SQLite API', version: '1.0.0' });

app.listen(3000);
console.log('SQLite REST API running at http://localhost:3000/docs');
