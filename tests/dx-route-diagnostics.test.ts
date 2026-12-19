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
