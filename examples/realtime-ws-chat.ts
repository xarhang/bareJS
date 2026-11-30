/**
 * Real-Time Parameterized WebSocket Chat + XSS-Safe HTML UI (Bun)
 * Run: bun run examples/realtime-ws-chat.ts
 */
import { BareJS, Type } from 'barejs';
import { html } from 'barejs/html';

const app = new BareJS()
  .get('/rooms/:room', (ctx) => {
    const room = ctx.params.room;
    return html`<!doctype html>
<html>
  <head><meta charset="utf-8"><title>Room: ${room}</title></head>
  <body>
    <h1>BareJS Chat — #${room}</h1>
    <pre id="log"></pre>
    <input id="msg" placeholder="Type message..." />
    <button onclick="ws.send(JSON.stringify({ text: msg.value })); msg.value = ''">Send</button>
    <script>
      const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/' + encodeURIComponent(${JSON.stringify(room)}));
      ws.onmessage = (e) => { log.textContent += e.data + '\\n'; };
    </script>
  </body>
</html>`.toResponse();
  })
  .ws('/ws/:room', {
    body: Type.Object({ text: Type.String({ minLength: 1, maxLength: 500 }) }),
    open(ws) {
      ws.subscribe(`room:${ws.data.params.room}`);
    },
    message(ws, data) {
      const payload = JSON.stringify({ room: ws.data.params.room, text: data.text, at: Date.now() });
      ws.publish(`room:${ws.data.params.room}`, payload);
      ws.send(payload);
    }
  });

app.listen(3000);
console.log('Chat room live at http://localhost:3000/rooms/general');
