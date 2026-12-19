import { DurableObject } from "cloudflare:workers";
import { Hono, type MiddlewareHandler } from "hono";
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
const invalidToken = new ApiError(401, "Unauthorized", "Invalid or expired token");
type Account = User & { password: string; auth_version: number };

function publicUser(user: User) {
  return { id: user.id, name: user.name, email: user.email, role: user.role ?? "" };
}

async function hasher(env: App["Bindings"], email: string) {
  const name = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key(email)));
  const digest = Array.from(new Uint8Array(name), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return env.PASSWORD_HASHER.getByName(digest);
}

export const auth = new Hono<App>();

const requireUser: MiddlewareHandler<App> = async (c, next) => {
  const header = c.req.header("Authorization");
  if (!header) return errorResponse(c, new ApiError(401, "Unauthorized", "Missing Authorization header"));

  let userId: number;
  let authVersion: number;
  try {
    const token = header.startsWith("Bearer ") ? header.slice(7) : header;
    if (!c.env.JWT_SECRET) throw new Error("JWT secret missing");
    const claims = await verify(token, c.env.JWT_SECRET, { alg: "HS256", iat: false });
    const id = claims.user_id;
    const version = claims.auth_version ?? 0;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 ||
        typeof version !== "number" || !Number.isSafeInteger(version) || version < 0) {
      return errorResponse(c, invalidToken);
    }
    userId = id;
    authVersion = version;
  } catch {
    return errorResponse(c, invalidToken);
  }

  try {
    const account = await one<{ auth_version: number }>(c.env.DB,
      "SELECT auth_version FROM users WHERE id = ? AND deleted_at IS NULL", userId);
    if (account?.auth_version !== authVersion) return errorResponse(c, invalidToken);
  } catch {
    return errorResponse(c, new ApiError(500, "Failed to verify session", "database operation failed"));
  }

  c.set("userId", userId);
  c.set("authVersion", authVersion);
  await next();
};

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
  const user = await one<Account>(c.env.DB, `
    SELECT id, name, email, password, auth_version, role, created_at, updated_at
    FROM users WHERE email_key = ? AND deleted_at IS NULL
  `, key(body.email));
  if (!user) throw loginFailure;
  const passwordHasher = await hasher(c.env, user.email);
  if (!await passwordHasher.compare(body.password, user.password)) throw loginFailure;
  const iat = Math.floor(Date.now() / 1000);
  const token = await sign({ user_id: user.id, email: user.email, name: user.name,
    auth_version: user.auth_version, iat, exp: iat + 604800 },
    c.env.JWT_SECRET, "HS256");
  return success(c, "Login successful", { token, user: publicUser(user) });
}));

auth.post("/password", requireUser, endpoint("Failed to change password", async (c) => {
  const { current_password: current, new_password: password } = await readBody<{
    current_password: string;
    new_password: string;
  }>(c, "ChangePasswordRequest", [
    field("current_password", "CurrentPassword", "string", "required"),
    field("new_password", "NewPassword", "string", "required", "min=6"),
  ]);
  if (new TextEncoder().encode(password).length > 72) {
    invalid("Invalid new password", "Password must be at most 72 bytes");
  }
  if (current === password) invalid("Invalid new password", "Choose a different password");

  const { DB: db } = c.env;
  const userId = c.get("userId");
  const version = c.get("authVersion");
  const account = await one<Pick<Account, "email" | "password">>(db,
    "SELECT email, password FROM users WHERE id = ? AND auth_version = ? AND deleted_at IS NULL", userId, version);
  if (!account) throw invalidToken;
  const passwordHasher = await hasher(c.env, account.email);
  if (new TextEncoder().encode(current).length > 72 || !await passwordHasher.compare(current, account.password)) {
    throw new ApiError(400, "Password change failed", "Current password is incorrect", "INCORRECT_CURRENT_PASSWORD");
  }
  const hash = await passwordHasher.hash(password);
  const updated = await one(db, `
    UPDATE users SET password = ?, auth_version = auth_version + 1, updated_at = ?
    WHERE id = ? AND auth_version = ? AND password = ? AND deleted_at IS NULL RETURNING id
  `, hash, now(), userId, version, account.password);
  if (!updated) throw invalidToken;
  return success(c, "Password changed successfully");
}));

export function protectedRoutes() {
  const routes = new Hono<App>();
  routes.use("*", requireUser);
  return routes;
}
