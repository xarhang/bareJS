import { BareJS, Hash, Type, bareAuth, createToken, securityHeaders, type Context } from '../src/index';

const SECRET =
  process.env.JWT_SECRET ??
  (process.env.NODE_ENV === 'production' ? '' : `${crypto.randomUUID()}${crypto.randomUUID()}`);
if (!SECRET || SECRET.length < 32) {
  throw new Error('JWT_SECRET (>= 32 random characters) must be configured');
}

const app = new BareJS()
  .useLog({ format: 'json' })
  .use(securityHeaders());

const aliceHash = await Hash.make('AlicePass123!');
const bobHash = await Hash.make('BobPass123!');
const users = [
  { id: 1, email: 'alice@example.com', role: 'admin', password_hash: aliceHash },
  { id: 2, email: 'bob@example.com', role: 'user', password_hash: bobHash }
];

app.get('/health', () => ({ ok: true }));

app.post('/auth/login', {
  body: Type.Object({
    email: Type.String({ format: 'email' }),
    password: Type.String({ minLength: 8 })
  })
}, async (ctx: Context) => {
  const user = users.find((u) => u.email === ctx.body.email);
  if (!user || !(await Hash.verify(ctx.body.password, user.password_hash))) {
    return ctx.status(401).json({ error: 'Invalid credentials' });
  }
  const token = await createToken({ sub: String(user.id), role: user.role }, SECRET, { expiresIn: '1h' });
  return ctx.json({ token });
});

app.get('/users', {
  response: Type.Array(Type.Object({
    id: Type.Number(),
    email: Type.String(),
    role: Type.String()
  }))
}, bareAuth({ secret: SECRET }), () => users);

app.docs({ title: 'BareJS Example API', version: '1.0.0' });

if (import.meta.main) {
  app.listen(Number(process.env.PORT || 3000));
}

export default app;
