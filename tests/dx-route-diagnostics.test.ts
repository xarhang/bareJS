import { describe, expect, test } from "bun:test";
import { BareJS } from "../src/index";

describe("DX: route inspection & diagnostics", () => {
  test("listRoutes returns method+path snapshot", () => {
    const app = new BareJS().get("/", () => "a").post("/users/:id", () => "b");
    expect(app.listRoutes()).toEqual([
      { method: "GET", path: "/" },
      { method: "POST", path: "/users/:id" },
    ]);
  });

  test("findRouteIssues: clean app has no issues", () => {
    const app = new BareJS().get("/a", () => "a").get("/u/:id", () => "b").post("/u/:id", () => "c");
    expect(app.findRouteIssues()).toEqual([]);
  });

  test("findRouteIssues: duplicate route", () => {
    const app = new BareJS().get("/a", () => "1").get("/a", () => "2");
    const issues = app.findRouteIssues();
    expect(issues.length).toBe(1);
    expect(issues[0]).toContain('Duplicate route "GET /a"');
  });

  test("findRouteIssues: param name conflict", () => {
    const app = new BareJS().get("/u/:id", () => "1").get("/u/:userId/x", () => "2");
    const issues = app.findRouteIssues();
    expect(issues.length).toBe(1);
    expect(issues[0]).toContain(':id" vs ":userId');
  });
});

describe("DX: 404 hints", () => {
  const mk = () => new BareJS().get("/users", () => "u").post("/login", () => "l");
  test("suggestRoute: method mismatch and typo", () => {
    const app = mk();
    expect(app.suggestRoute("GET", "/login")).toContain("exists for POST");
    expect(app.suggestRoute("GET", "/usres")).toBe('Did you mean "GET /users"?');
    expect(app.suggestRoute("GET", "/zzzzzzzz")).toBeUndefined();
  });
  test("404 body carries hint only in development", async () => {
    const prev = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "development";
      const dev = mk();
      const r = await dev.fetch(new Request("http://x/usres"));
      expect(r.status).toBe(404);
      expect((await r.json()).hint).toBe('Did you mean "GET /users"?');
      process.env.NODE_ENV = "production";
      const prod = mk();
      const r2 = await prod.fetch(new Request("http://x/usres"));
      expect(await r2.json()).toEqual({ status: 404, message: "Route not found" });
    } finally {
      if (prev === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prev;
    }
  });
});

describe("DX: param-aware hints, BareEdge parity, --routes", () => {
  test("suggestRoute handles :param routes and method mismatch", () => {
    const app = new BareJS().get("/users/:id/posts", () => "p").post("/users/:id", () => "u");
    expect(app.suggestRoute("GET", "/users/5/psots")).toBe('Did you mean "GET /users/:id/posts"?');
    expect(app.suggestRoute("GET", "/users/5")).toContain("exists for POST");
    expect(app.suggestRoute("GET", "/totally/other/thing/here")).toBeUndefined();
  });

  test("BareEdge exposes listRoutes/findRouteIssues/suggestRoute and dev 404 hint", async () => {
    const { BareEdge } = await import("../src/edge");
    const edge = new BareEdge().get("/users", () => new Response("u")).post("/login", () => new Response("l")).get("/users", () => new Response("dup"));
    expect(edge.listRoutes().map((r) => `${r.method} ${r.path}`)).toEqual(["GET /users", "POST /login", "GET /users"]);
    expect(edge.findRouteIssues()[0]).toContain('Duplicate route "GET /users"');
    expect(edge.suggestRoute("GET", "/usres")).toBe('Did you mean "GET /users"?');
    const prev = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "development";
      const r = await edge.fetch(new Request("http://x/usres"));
      expect(r.status).toBe(404);
      expect((await r.json()).hint).toBe('Did you mean "GET /users"?');
      process.env.NODE_ENV = "production";
      const r2 = await edge.fetch(new Request("http://x/usres"));
      expect(await r2.json()).toEqual({ status: 404, message: "Not Found" });
    } finally {
      if (prev === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prev;
    }
  });

  test("listen() enables 404 hints without NODE_ENV=development", async () => {
    const prev = process.env.NODE_ENV;
    const log = console.log;
    try {
      delete process.env.NODE_ENV;
      console.log = () => {};
      const app = new BareJS().get("/users", () => "u");
      const server: any = await app.listen(0, "127.0.0.1", false);
      if (server.ready) await server.ready;
      const res = await fetch(`http://127.0.0.1:${server.port}/usres`);
      expect((await res.json()).hint).toBe('Did you mean "GET /users"?');
      await server.stop(true);
    } finally {
      console.log = log;
      if (prev !== undefined) process.env.NODE_ENV = prev;
    }
  });

  const bunOnly = typeof (globalThis as any).Bun?.spawn !== "function" || typeof (globalThis as any).Bun?.file !== "function" ? test.skip : test;
  bunOnly("--routes prints table and exits without serving", async () => {
    const dir = import.meta.dir + "/../.tmp-routes-fixture.ts";
    await Bun.write(dir, `import { BareJS } from "./src/index"; new BareJS().get("/a", () => "a").post("/b/:id", () => "b").listen(0);`);
    try {
      const p = Bun.spawn(["bun", dir, "--routes"], { cwd: import.meta.dir + "/..", stdout: "pipe", stderr: "pipe" });
      const out = await new Response(p.stdout).text();
      expect(await p.exited).toBe(0);
      expect(out).toContain("GET     /a");
      expect(out).toContain("POST    /b/:id");
    } finally {
      await Bun.file(dir).delete?.().catch(() => {});
    }
  });
});

describe("DX: diagnostics edge cases & DoS protection", () => {
  test("regex-constrained param :id{[0-9]+} does not trigger false param conflict with :id", () => {
    const app = new BareJS()
      .get("/users/:id{[0-9]+}", () => "num")
      .delete("/users/:id", () => "del");
    expect(app.findRouteIssues()).toEqual([]);
  });

  test("duplicate route message matches actual overwrite semantics", async () => {
    const app = new BareJS().get("/dup", () => "first").get("/dup", () => "second");
    expect(await (await app.request("/dup")).text()).toBe("second");
    const issues = app.findRouteIssues();
    expect(issues.length).toBe(1);
    expect(issues[0]).toContain("earlier");
    expect(issues[0]).not.toContain("later registration is unreachable");
  });

  test("suggestRoute respects regex-constrained param patterns", () => {
    const app = new BareJS().post("/items/:id{[0-9]+}", () => "ok");
    expect(app.suggestRoute("GET", "/items/abc")).toBeUndefined();
    expect(app.suggestRoute("GET", "/items/123")).toContain("exists for POST");
  });

  test("suggestRoute completes fast on very long 404 paths (DoS bound)", () => {
    const app = new BareJS();
    for (let i = 0; i < 30; i++) app.get("/route-endpoint-number-" + i, () => "ok");
    const t0 = performance.now();
    const hint = app.suggestRoute("GET", "/" + "a".repeat(20_000));
    const elapsedMs = performance.now() - t0;
    expect(hint).toBeUndefined();
    expect(elapsedMs).toBeLessThan(50);
  });
});
