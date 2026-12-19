import type { Context, Handler } from "hono";
import type { PasswordHasher } from "./auth";

export type App = {
  Bindings: {
    DB: D1Database;
    JWT_SECRET: string;
    PASSWORD_HASHER: DurableObjectNamespace<PasswordHasher>;
  };
  Variables: { userId: number; authVersion: number };
};

export type RequestContext = Context<App>;
type Status = 200 | 201 | 400 | 401 | 404 | 409 | 500;

export class ApiError extends Error {
  constructor(readonly status: Status, readonly title: string, detail: string, readonly code?: string, readonly data?: unknown) {
    super(detail);
  }
}

export const notFound = "record not found";
export const zeroTime = "0001-01-01T00:00:00Z";

export function now() {
  return new Date().toISOString();
}

function responseTime() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function success(c: RequestContext, message: string, data?: unknown, status: 200 | 201 = 200, meta?: object) {
  return c.json({ success: true, message, data, meta, timestamp: responseTime() }, status);
}

export function errorResponse(c: RequestContext, error: ApiError) {
  return c.json({
    success: false,
    message: error.title,
    error: error.message || undefined,
    code: error.code,
    data: error.data,
    timestamp: responseTime(),
  }, error.status);
}

export function invalid(title: string, detail: string): never {
  throw new ApiError(400, title, detail);
}

export function endpoint(failure: string, handler: Handler<App>, missing?: readonly [Status, string]): Handler<App> {
  return async (c, next) => {
    try {
      return await handler(c, next);
    } catch (error) {
      if (error instanceof ApiError) {
        return error.status === 500 && !error.title ? c.body(null, 500) : errorResponse(c, error);
      }
      if (error instanceof Error && error.message === notFound && missing) {
        return errorResponse(c, new ApiError(missing[0], missing[1], notFound));
      }
      if (error instanceof InputError) {
        return errorResponse(c, new ApiError(500, failure, error.message));
      }
      console.error("Database or application failure", c.req.method, c.req.path);
      return errorResponse(c, new ApiError(500, failure, "database operation failed"));
    }
  };
}

export class InputError extends Error {}

type Field = {
  key: string;
  name: string;
  type: "string" | "int" | "uint" | "float64";
  rules?: string[];
};

export function field(key: string, name: string, type: Field["type"] = "string", ...rules: string[]): Field {
  return { key, name, type, rules };
}

function invalidCharacter(char: string, context: string) {
  const code = char.charCodeAt(0);
  const escaped = code < 32 ? `\\x${code.toString(16).padStart(2, "0")}` : char.replace(/['\\]/g, "\\$&");
  return `invalid character '${escaped}' ${context}`;
}

function decodeBody(raw: string): unknown {
  if (!raw.trim()) throw new InputError("EOF");
  try {
    return JSON.parse(raw);
  } catch (error) {
    const message = error instanceof SyntaxError ? error.message : "";
    const index = message.match(/at position (\d+)/)?.[1];
    const char = index === undefined ? undefined : raw[Number(index)];
    // Gin's streaming decoder consumes the first complete JSON value.
    if (index && message.startsWith("Unexpected non-whitespace character after JSON")) {
      return JSON.parse(raw.slice(0, Number(index)));
    }
    if (message.includes("Unexpected end of JSON input") ||
      message.startsWith("Unterminated string") || (index && char === undefined)) {
      throw new InputError("unexpected EOF");
    }
    if (char !== undefined) {
      if (/property name/.test(message)) throw new InputError(invalidCharacter(char, "looking for beginning of object key string"));
      if (/after property value/.test(message)) throw new InputError(invalidCharacter(char, "after object key:value pair"));
      if (/Bad control character/.test(message)) throw new InputError(invalidCharacter(char, "in string literal"));
      if (/Bad escaped character/.test(message)) throw new InputError(invalidCharacter(char, "in string escape code"));
    }
    const token = message.match(/^Unexpected token '([^']+)',/)?.[1];
    if (token?.length === 1) throw new InputError(invalidCharacter(token, "looking for beginning of value"));
    throw new InputError("invalid JSON");
  }
}

export async function readBody<T>(c: RequestContext, model: string, fields: Field[], title = "Invalid request", additional: readonly string[] = []): Promise<T> {
  const raw = await c.req.text();
  let value: unknown;
  try {
    value = decodeBody(raw);
  } catch (error) {
    invalid(title, error instanceof InputError ? error.message : "invalid JSON");
  }
  if (value !== null && (typeof value !== "object" || Array.isArray(value))) {
    const kind = Array.isArray(value) ? "array" : typeof value === "boolean" ? "bool" : typeof value;
    invalid(title, `json: cannot unmarshal ${kind} into Go value of type dto.${model}`);
  }
  const entries = Object.entries(value ?? {});
  const body: Record<string, unknown> = {};
  for (const key of additional) body[key] = entries.findLast(([name]) => name.toLowerCase() === key)?.[1];
  const errors: string[] = [];
  for (const spec of fields) {
    const entry = entries.findLast(([key]) => key.toLowerCase() === spec.key);
    const item = entry?.[1] ?? (spec.type === "string" ? "" : 0);
    if (spec.type === "string" ? typeof item !== "string" :
      typeof item !== "number" || !Number.isFinite(item) ||
      (spec.type !== "float64" && !Number.isSafeInteger(item)) || (spec.type === "uint" && item < 0)) {
      const kind = Array.isArray(item) ? "array" : typeof item === "boolean" ? "bool" :
        typeof item === "number" && spec.type !== "string" ? `number ${item}` : typeof item;
      invalid(title, `json: cannot unmarshal ${kind} into Go struct field ${model}.${spec.key} of type ${spec.type}`);
    }
    body[spec.key] = item;
    const length = typeof item === "string" ? [...item].length : item;
    const broken = spec.rules?.find((rule) => {
      const [test, param] = rule.split("=");
      switch (test) {
        case "required": return item === "" || item === 0;
        case "email": return typeof item !== "string" || !/^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/.test(item);
        case "min": return length < Number(param);
        case "max": return length > Number(param);
        case "gt": return length <= Number(param);
        case "oneof": return !param.split(" ").includes(String(item));
        default: return false;
      }
    });
    if (broken) errors.push(`Key: '${model}.${spec.name}' Error:Field validation for '${spec.name}' failed on the '${broken.split("=")[0]}' tag`);
  }
  if (errors.length) invalid(title, errors.join("\n"));
  return body as T;
}

export function atoi(value: string | undefined) {
  return value !== undefined && /^[+-]?\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : 0;
}

export function pagination(c: RequestContext) {
  const page = atoi(c.req.query("page") ?? "1");
  const limit = atoi(c.req.query("limit") ?? "10");
  return { page, limit, offset: Math.max(0, (page - 1) * limit) };
}

export function meta(page: number, limit: number, total: number) {
  if (limit === 0) throw new ApiError(500, "", "");
  return { page, limit, total, total_pages: Math.trunc((total + limit - 1) / limit) };
}

export function periodQuery(c: RequestContext) {
  const period = c.req.query("period");
  if (!period) invalid("Invalid request", "period is required");
  return period;
}
