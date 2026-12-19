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
