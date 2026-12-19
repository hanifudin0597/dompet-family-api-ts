import { Hono } from "hono";
import { auth } from "./auth";
import { budgets } from "./budgets";
import { categories } from "./categories";
import type { App } from "./http";
import { periods } from "./periods";
import { closing, dashboard, report } from "./reports";
import { savings } from "./savings";
import { transactions } from "./transactions";

export { PasswordHasher } from "./auth";

const app = new Hono<App>({ strict: false });
app.route("/api/auth", auth);
app.route("/api/categories", categories);
app.route("/api/budgets", budgets);
app.route("/api/periods", periods);
app.route("/api/transactions", transactions);
app.route("/api/dashboard", dashboard);
app.route("/api/report", report);
app.route("/api/closing", closing.route("/", savings));
app.notFound((c) => c.text("404 page not found", 404));

const slashRoots = new Set(["/api/categories", "/api/budgets", "/api/periods", "/api/transactions", "/api/dashboard"]);
const registered = app.routes.filter((route) => route.method !== "ALL").map((route) => ({
  method: route.method,
  path: new RegExp(`^${route.path.replace(/\/$/, "").replace(/:[^/]+/g, "[^/]+")}$`),
}));

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;
    const input = pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
    if (registered.some((route) => route.method === request.method && route.path.test(input))) {
      const canonical = slashRoots.has(input) ? `${input}/` : input;
      if (pathname !== canonical) {
        const status = request.method === "GET" ? 301 : 307;
        const location = canonical + url.search;
        const response = request.method === "GET" ? `<a href="${location.replace(/&/g, "&amp;").replace(/"/g, "&#34;")}">Moved Permanently</a>.\n\n` : null;
        return new Response(response, {
          status,
          headers: response ? { location, "content-type": "text/html; charset=utf-8" } : { location },
        });
      }
    } else {
      return new Response("404 page not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
    }
    return app.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<App["Bindings"]>;
