/**
 * BareJS Example: 1-Line MCP Server + Live Visual DevTools UI
 * Run: bun run examples/mcp-and-devtools.ts
 * Open: http://localhost:3000/__bare (DevTools) & http://localhost:3000/mcp (MCP Streamable HTTP)
 */
import { BareJS, Type } from '../src/index';
import { mcp } from '../src/utils/mcp';
import { devtools } from '../src/utils/devtools';

const notes: Array<{ id: number; title: string; body: string }> = [
  { id: 1, title: 'Welcome', body: 'Try calling this API from Claude or Cursor via /mcp!' }
];

const app = new BareJS()
  .use(devtools({ path: '/__bare' }))
  .get('/notes', { detail: { summary: 'List all notes' } }, () => ({ notes }))
  .post('/notes', {
    body: Type.Object({ title: Type.String({ minLength: 1 }), body: Type.String() }),
    detail: { summary: 'Create a new note' }
  }, (ctx) => {
    const note = { id: notes.length + 1, ...ctx.body };
    notes.push(note);
    return ctx.status(201).json(note);
  })
  .use(mcp({ path: '/mcp', name: 'notes-mcp' }));

app.listen(3000);
