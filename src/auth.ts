import { DurableObject } from "cloudflare:workers";
import { Hono } from "hono";
import { sign, verify } from "hono/jwt";
import { compareSync, hashSync } from "bcryptjs";
import { key, one, required, type User } from "./db";
import { ApiError, endpoint, errorResponse, field, invalid, now, readBody, success, type App } from "./http";

export class PasswordHasher extends DurableObject {
  hash(password: string) {
    return hashSync(password, 10);
  }

  compare(password: string, hash: string) {
    try {
      return compareSync(password, hash);
    } catch {
      return false;
    }
  }
}

const email = field("email", "Email", "string", "required", "email");
const loginFailure = new ApiError(401, "Login failed", "invalid email or password");

function publicUser(user: User) {
  return { id: user.id, name: user.name, email: user.email, role: user.role ?? "" };
}

async function hasher(env: App["Bindings"], email: string) {
  const name = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key(email)));
  const digest = Array.from(new Uint8Array(name), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return env.PASSWORD_HASHER.getByName(digest);
}

export const auth = new Hono<App>();

auth.post("/register", endpoint("Registration failed", async (c) => {
  const body = await readBody<{ name: string; email: string; password: string; role: string }>(c, "RegisterRequest", [
    field("name", "Name", "string", "required"), email,
    field("password", "Password", "string", "required", "min=6"), field("role", "Role"),
  ]);
  if (new TextEncoder().encode(body.password).length > 72) {
    invalid("Registration failed", "bcrypt: password length exceeds 72 bytes");
  }
  const hash = await (await hasher(c.env, body.email)).hash(body.password);
  const time = now();
  let user: User;
  try {
    user = await required<User>(c.env.DB, `
      INSERT INTO users (name, email, email_key, password, role, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id, name, email, role, created_at, updated_at
    `, body.name, body.email, key(body.email), hash, body.role || "lainnya", time, time);
  } catch (error) {
    if (error instanceof Error && /constraint failed/i.test(error.message)) {
      invalid("Registration failed", "email already exists or invalid data");
    }
    throw error;
  }
  return success(c, "Registration successful", publicUser(user), 201);
}));

auth.post("/login", endpoint("Login failed", async (c) => {
  const body = await readBody<{ email: string; password: string }>(c, "LoginRequest", [
    email, field("password", "Password", "string", "required"),
  ]);
  const user = await one<User & { password: string }>(c.env.DB, `
    SELECT id, name, email, password, role, created_at, updated_at
    FROM users WHERE email_key = ? AND deleted_at IS NULL
  `, key(body.email));
  if (!user) throw loginFailure;
  const passwordHasher = await hasher(c.env, user.email);
  if (!await passwordHasher.compare(body.password, user.password)) throw loginFailure;
  const iat = Math.floor(Date.now() / 1000);
  const token = await sign({ user_id: user.id, email: user.email, name: user.name, iat, exp: iat + 604800 },
    c.env.JWT_SECRET, "HS256");
  return success(c, "Login successful", { token, user: publicUser(user) });
}));

export function protectedRoutes() {
  const routes = new Hono<App>();
  routes.use("*", async (c, next) => {
    const header = c.req.header("Authorization");
    if (!header) return errorResponse(c, new ApiError(401, "Unauthorized", "Missing Authorization header"));
    try {
      const token = header.startsWith("Bearer ") ? header.slice(7) : header;
      if (!c.env.JWT_SECRET) throw new Error("JWT secret missing");
      const claims = await verify(token, c.env.JWT_SECRET, { alg: "HS256", iat: false });
      const userId = claims.user_id ?? 0;
      if (typeof userId !== "number" || !Number.isSafeInteger(userId) || userId < 0) throw new Error("Invalid user ID");
      c.set("userId", userId);
    } catch {
      return errorResponse(c, new ApiError(401, "Unauthorized", "Invalid or expired token"));
    }
    await next();
  });
  return routes;
}
