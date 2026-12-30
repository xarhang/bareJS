/** What a page must not show: the source of a function, and the tools of a local `mcp()` to another site. */
import { describe, expect, it } from 'bun:test';
import { BareJS } from '../src/core/bare';
import { isJsonType } from '../src/core/json-type';
import { mayBeRebound } from '../src/core/origin';
import { html } from '../src/utils/html';
import { jsx, renderToReadableStream, renderToString } from '../src/utils/jsx';
import { mcp } from '../src/utils/mcp';

const secret = (() => 'KEY-123') as any;

describe('a function in a page', () => {
  const page = () => jsx('div', {
    id: 'a', onClick: secret, title: secret, class: secret, style: { color: secret, width: '1px' },
    children: [secret, 'x', jsx('i', { style: secret, className: 'c' })]
  } as any);
  const want = '<div id="a" style="width:1px;">x<i class="c"></i></div>';

  it('is left out by JSX', async () => {
    expect(await renderToString(page())).toBe(want);
    expect(await new Response(renderToReadableStream(page())).text()).toBe(want);
  });

  it('is left out by html``', () => {
    expect(String(html`<b title="${secret}">${secret}${['x', secret]}</b>`)).toBe('<b title="">x</b>');
  });
});

describe('GET of mcp()', () => {
  const make = (allowedOrigins?: string[]) => {
    const app = new BareJS();
    app.get('/internal/report', { detail: { summary: 'Hidden plan' } }, (ctx) => ctx.text('x'));
    app.use(mcp({ allowedOrigins, resources: [{ uri: 'x:secret', name: 'Hidden plan', read: () => 'x' }] as any }));
    return async (host?: string) => {
      const res = await app.fetch(new Request('http://localhost/mcp', { headers: host ? { host } : {} }));
      expect(res.status).toBe(200);
      return await res.text();
    };
  };

  it('does not list the tools for a name that another site can point at this server', async () => {
    const get = make();
    for (const host of ['evil.com', 'evil.com:3000', 'localhost.evil.com', '127.0.0.1.evil.com', 'evil.com.', '%']) {
      const text = await get(host);
      expect(text).not.toMatch(/Hidden|internal|secret/);
      expect(text).toContain('allowedOrigins');
    }
  });

  it('lists them for an address, localhost and the names in allowedOrigins', async () => {
    const get = make();
    for (const host of [undefined, 'localhost:3000', 'app.localhost', '127.0.0.1:3000', '10.0.0.5', '[::1]:3000', '[fd00::1]']) expect(await get(host)).toContain('Hidden plan');
    expect(await make(['https://api.test'])('api.test')).toContain('Hidden plan');
    expect(await make(['https://api.test'])('evil.com')).not.toContain('Hidden plan');
    expect(await make(['*'])('api.test')).toContain('Hidden plan');
  });

  it('compares the port of the names in allowedOrigins', () => {
    const at = (host: string) => mayBeRebound(new Request('http://localhost/', { headers: { host } }), ['http://a.test:8080']);
    expect([at('a.test:8080'), at('A.test:8080'), at('a.test'), at('a.test:81')]).toEqual([false, false, true, true]);
  });
});

it('only one valid type counts as JSON', () => {
  for (const type of ['application/json', 'Application/JSON ; charset=utf-8', 'application/problem+json', 'application/vnd.api+json;v=1', 'x/y+z+json']) expect([type, isJsonType(type)]).toEqual([type, true]);
  for (const type of ['text/plain, application/x+json', 'text/plain x/y+json', 'x y/z+json', 'multipart/form-data x/+json', 'a/b/c+json', 'application/+json', '/x+json', '+json', 'text/plain', '', null]) expect([type, isJsonType(type as any)]).toEqual([type, false]);
});
