import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, describe, beforeAll, afterAll } from "bun:test";
import { chromium, type Browser } from "playwright-core";
import { BareJS, Context, securityHeaders, cors, Type } from "../src/index";
import { freePort } from './shims/free-port';

const chromiumPath = process.env.CI
  ? process.env.CHROMIUM_PATH
  : [
      process.env.CHROMIUM_PATH,
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/google-chrome"
    ].find((p): p is string => Boolean(p && existsSync(p)));

const scalarStub = readFileSync(join(import.meta.dir, "fixtures/scalar-stub.js"), "utf8");

const newOfflineContext = async (b: Browser) => {
  const context = await b.newContext();
  await context.route("**/*", (route) => {
    const url = route.request().url();
    if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(url)) return route.continue();
    if (url.startsWith("https://cdn.jsdelivr.net/npm/@scalar/api-reference")) {
      return route.fulfill({
        status: 200,
        contentType: "application/javascript; charset=utf-8",
        body: scalarStub
      });
    }
    return route.abort("blockedbyclient");
  });
  return context;
};

describe.skipIf(!process.env.CI && !chromiumPath)("Playwright Real Browser E2E & Security Tests", () => {
  let browser: Browser;
  let server: any;
  let baseUrl: string;

  beforeAll(async () => {
    const app = new BareJS();
    app.use(securityHeaders({ frameOptions: "DENY" }));
    app.use(cors());

    app.get("/app", () => {
      return new Response(
        `<!doctype html>
        <html>
          <head><title>BareJS Browser E2E</title></head>
          <body>
            <h1 id="title">BareJS Ready</h1>
            <div id="sse-out"></div>
            <div id="ws-out"></div>
          </body>
        </html>`,
        { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }
      );
    });

    app.post("/api/login", (ctx: Context) => {
      ctx.setCookie("auth_sid", "user_999", { secret: "pw_secret", httpOnly: true, sameSite: "Lax" });
      ctx.setCookie("ui_lang", "lo", { httpOnly: false, sameSite: "Lax" });
      return { loggedIn: true };
    });

    app.get("/api/check-cookie", (ctx: Context) => ({
      signedUser: ctx.getSignedCookie("auth_sid", "pw_secret"),
      lang: ctx.cookies.ui_lang
    }));

    app.post("/api/validate", {
      body: Type.Object({ name: Type.String() })
    }, (ctx: Context) => ({ hello: ctx.body.name }));

    app.get("/api/sse", (ctx: Context) =>
      ctx.sse(async (send) => {
        send("msg-1", "ping", "1");
        send("msg-2", "ping", "2");
      })
    );

    app.ws("/ws/chat", {
      open: (ws) => ws.send("ws-open"),
      message: (ws, msg) => ws.send(`ws-reply:${msg}`)
    });

    app.docs("/docs", { title: "Playwright API Docs", version: "0.1.49" });

    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    const port = await freePort();
    server = app.listen(port, "127.0.0.1", false);
    process.env.NODE_ENV = prevEnv;
    baseUrl = `http://127.0.0.1:${port}`;

    browser = await chromium.launch({
      ...(chromiumPath ? { executablePath: chromiumPath } : {}),
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox"]
    });
  }, 30_000);

  afterAll(async () => {
    await browser?.close();
    server?.stop(true);
  });

  test("Browser renders HTML, verifies security headers & HttpOnly cookie isolation", async () => {
    const context = await newOfflineContext(browser);
    const page = await context.newPage();

    const response = await page.goto(`${baseUrl}/app`);
    expect(response?.status()).toBe(200);
    expect(response?.headers()["x-content-type-options"]).toBe("nosniff");
    expect(response?.headers()["x-frame-options"]).toBe("DENY");
    expect(await page.textContent("#title")).toBe("BareJS Ready");

    // Login via browser fetch -> sets HttpOnly signed cookie + non-HttpOnly ui_lang cookie
    const loginResult = await page.evaluate(async () => {
      const r = await fetch("/api/login", { method: "POST" });
      return r.json();
    });
    expect(loginResult).toEqual({ loggedIn: true });

    // document.cookie MUST see ui_lang=lo, MUST NOT see auth_sid (HttpOnly!)
    const jsCookies = await page.evaluate(() => document.cookie);
    expect(jsCookies).toContain("ui_lang=lo");
    expect(jsCookies).not.toContain("auth_sid");

    // Server still receives HttpOnly signed cookie and verifies HMAC signature
    const checkResult = await page.evaluate(async () => {
      const r = await fetch("/api/check-cookie");
      return r.json();
    });
    expect(checkResult).toEqual({ signedUser: "user_999", lang: "lo" });

    await context.close();
  }, 30_000);

  test("Browser EventSource (SSE) and WebSocket work end-to-end", async () => {
    const context = await newOfflineContext(browser);
    const page = await context.newPage();
    await page.goto(`${baseUrl}/app`);

    // Real Browser EventSource
    const sseEvents = await page.evaluate(() => {
      return new Promise<string[]>((resolve) => {
        const es = new EventSource("/api/sse");
        const items: string[] = [];
        es.addEventListener("ping", (ev: any) => {
          items.push(ev.data);
          if (items.length === 2) {
            es.close();
            resolve(items);
          }
        });
      });
    });
    expect(sseEvents).toEqual(["msg-1", "msg-2"]);

    // Real Browser WebSocket
    const wsMessages = await page.evaluate((url) => {
      return new Promise<string[]>((resolve) => {
        const ws = new WebSocket(url);
        const items: string[] = [];
        ws.onmessage = (ev) => {
          items.push(String(ev.data));
          if (items.length === 1) ws.send("from-chromium");
          else if (items.length === 2) {
            ws.close();
            resolve(items);
          }
        };
      });
    }, `${baseUrl.replace("http://", "ws://")}/ws/chat`);
    expect(wsMessages).toEqual(["ws-open", "ws-reply:from-chromium"]);

    await context.close();
  }, 30_000);

  test("Browser loads /docs OpenAPI UI and blocks XSS/invalid JSON validation", async () => {
    const context = await newOfflineContext(browser);
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));

    await page.goto(`${baseUrl}/docs`);
    const dataUrl = await page.getAttribute("#api-reference", "data-url");
    expect(dataUrl).toBe("/docs/json");
    await page.waitForFunction(() => document.documentElement.dataset.scalarLoaded === "Playwright API Docs");
    expect(pageErrors).toEqual([]);

    // Validation check from browser
    const valRes = await page.evaluate(async () => {
      const bad = await fetch("/api/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: 123 })
      });
      return { status: bad.status, body: await bad.json() };
    });
    expect(valRes.status).toBe(400);
    expect(valRes.body.code).toBe("VALIDATION_FAILED");

    await context.close();
  }, 30_000);

  test("Documentation website: tables, links between pages, and search", async () => {
    const send = async (path: string) => {
      const file = Bun.file(path);
      return await file.exists() ? new Response(file) : new Response("Not Found", { status: 404 });
    };
    const site = new BareJS()
      .get("/llms.txt", () => send("llms.txt"))
      .get("/docs/:file", (ctx) => send(`docs/${ctx.params.file}`))
      .get("/:file", (ctx) => send(`docs/${ctx.params.file}`));
    const siteServer: any = await site.listen(await freePort(), "127.0.0.1");
    const context = await newOfflineContext(browser);
    try {
      const page = await context.newPage();
      const failures: string[] = [];
      page.on("pageerror", (e) => failures.push(String(e)));
      await page.goto(`http://127.0.0.1:${siteServer.port}/docs.html#reference`);
      await page.waitForSelector("#content table");

      const wrongRows = await page.evaluate(() => [...document.querySelectorAll("#content table")].flatMap((t) =>
        [...t.querySelectorAll("tbody tr")].filter((r) => r.children.length !== t.querySelectorAll("th").length)).length);
      expect(wrongRows).toBe(0);

      // A link of the Markdown file opens the page on the website, at its heading
      await page.click('#content a[href^="#guide/what-cache"]');
      await page.waitForFunction(() => {
        const y = document.getElementById("what-cache-stores")?.getBoundingClientRect().top ?? -1;
        return y >= 0 && y < innerHeight;
      });

      // The menu shows the headings of the open page below its entry, and smaller ones only for the section being read
      const menu = () => page.evaluate(() => {
        const toc = document.getElementById("toc-wrap")!;
        return {
          below: (toc.previousElementSibling as HTMLElement).dataset.doc,
          current: toc.querySelector("[aria-current]")?.getAttribute("href"),
          sections: [...toc.children].filter((a) => !a.classList.contains("lvl3") && !(a as HTMLElement).hidden).length,
          sub: [...toc.querySelectorAll<HTMLElement>(".lvl3:not([hidden])")].map((a) => a.getAttribute("href")),
        };
      });
      expect((await menu()).below).toBe("guide");
      await page.click('.side-link[data-doc="reference"]');
      await page.waitForSelector('#toc-wrap a[href^="#reference/"]');
      const top = await menu();
      expect(top).toMatchObject({ below: "reference", sub: [] });
      expect(top.sections).toBeGreaterThan(3);
      const section = page.locator("#toc-wrap a:not(.lvl3)").nth(1);
      const href = await section.getAttribute("href");
      await section.click();
      await page.waitForFunction((h) => document.querySelector("#toc-wrap [aria-current]")?.getAttribute("href") === h, href);
      const open = await menu();
      expect(open.sections).toBe(top.sections);
      expect(open.sub.length).toBeGreaterThan(0);

      // The last heading cannot reach the top of the window, but it is the one asked for until the reader scrolls
      const marked = (h: string | null) => page.waitForFunction((x) =>
        document.querySelector("#toc-wrap [aria-current]")?.getAttribute("href") === x, h);
      await page.setViewportSize({ width: 1280, height: 1000 }); // Higher than the last section
      await page.click('.side-link[data-doc="start"]');
      await page.waitForSelector('#toc-wrap a[href^="#start/"]');
      const last = page.locator("#toc-wrap a").last();
      const lastHref = await last.getAttribute("href");
      await last.click();
      await page.waitForFunction(() => scrollY + innerHeight >= document.documentElement.scrollHeight - 2);
      await page.evaluate(() => window.dispatchEvent(new Event("scroll")));
      await page.waitForTimeout(200);
      await marked(lastHref);
      await page.mouse.move(700, 400);
      await page.mouse.wheel(0, -100_000);
      await page.waitForFunction(() => !document.querySelector("#toc-wrap [aria-current]"));

      const search = async (query: string) => {
        await page.fill("#doc-search", query);
        await page.waitForSelector("#search-results a");
        return page.$$eval("#search-results a", (hits) => hits.map((h) => h.getAttribute("href")));
      };
      expect(await search("ctx.redirect")).toContain("#reference/1-context-ctx-reference");
      expect(failures).toEqual([]);
    } finally {
      await context.close();
      await siteServer.stop?.(true);
    }
  }, 30_000);
});

describe.skipIf(!process.env.CI && !chromiumPath)("Website front page: HttpArena figures", () => {
  let browser: Browser;
  const html = readFileSync(join(import.meta.dir, "../docs/index.html"), "utf8");

  beforeAll(async () => {
    browser = await chromium.launch({
      ...(chromiumPath ? { executablePath: chromiumPath } : {}),
      args: ["--no-sandbox"]
    });
  }, 30_000);
  afterAll(async () => { await browser?.close(); });

  const figures = async (answers: { results?: string; spec?: string }) => {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/*", (route) => {
      const url = route.request().url();
      if (url === "http://site.test/") return route.fulfill({ contentType: "text/html", body: html });
      const kind = /^https:\/\/raw\.githubusercontent\.com\/http-arena\/HttpArena\/main\/site\/data\/(results|spec)\/barejs\.json$/.exec(url)?.[1] as "results" | "spec" | undefined;
      const body = kind && answers[kind];
      return body === undefined
        ? route.fulfill({ status: 404, headers: { "access-control-allow-origin": "*" }, body: "Not Found" })
        : route.fulfill({ contentType: "text/plain", headers: { "access-control-allow-origin": "*" }, body });
    });
    await page.goto("http://site.test/", { waitUntil: "networkidle" });
    const values = await page.locator(".stats .val").allTextContents();
    const spec = await page.locator(".stats .lbl").last().textContent();
    await page.close();
    expect(errors).toEqual([]);
    return [...values, spec];
  };
  const results = (rps: Record<string, unknown>) =>
    JSON.stringify({ results: Object.fromEntries(Object.entries(rps).map(([k, v]) => [k, { rps: v }])) });

  test("shows the best result of each test, without mixing up tests with similar names", async () => {
    expect(await figures({
      results: results({
        "baseline-512": 1_500_000, "baseline-4096": 3_004_999, "baseline-h2-1024": 99_000_000, "baseline-h2c-256": 9_996_000,
        "baseline-h3-64": 999_600, "echo-ws-4096": 88_000_000, "echo-ws-pipeline-512": 120_400_000, "async-db-1024": 87_654
      }),
      spec: JSON.stringify({ suites: { ws: { passed: 243, total: 244 } } })
    })).toEqual(["3.00M", "10.0M", "1.00M", "120M", "87.7k", "243/244", "WebSocket Spec (99.5%)"]);
  }, 30000);

  test("keeps the figures in the page for what is missing, broken or cannot be loaded", async () => {
    const saved = await figures({});
    expect(saved.every((v) => /^(\d[\d.]*[Mk]|\d+\/\d+|WebSocket Spec \([\d.]+%\))$/.test(v ?? ""))).toBe(true);
    expect(await figures({ results: "<html>", spec: "{}" })).toEqual(saved);
    expect(await figures({ results: results({ "baseline-4096": 5_000_000, "async-db-1024": "n/a", "baseline-h3-64": 0 }) }))
      .toEqual(["5.00M", ...saved.slice(1)]);
  }, 30000);
});
