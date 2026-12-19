import { notFound, zeroTime } from "./http";

type Params = (string | number | null)[];

export function stmt(db: D1Database, sql: string, ...params: Params) {
  return db.prepare(sql).bind(...params);
}

export async function one<T>(db: D1Database, sql: string, ...params: Params) {
  return stmt(db, sql, ...params).first<T>();
}

export async function required<T>(db: D1Database, sql: string, ...params: Params) {
  const row = await one<T>(db, sql, ...params);
  if (!row) throw new Error(notFound);
  return row;
}

export async function list<T>(db: D1Database, sql: string, ...params: Params) {
  return (await stmt(db, sql, ...params).all<T>()).results;
}

export function key(text: string) {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/ß/g, "ss").replace(/æ/g, "ae").replace(/œ/g, "oe").replace(/ø/g, "o").replace(/ł/g, "l");
}

export function cents(amount: number) {
  const [decimal, exponent = "0"] = amount.toString().split("e");
  const [whole, fraction = ""] = decimal.split(".");
  const places = 2 + Number(exponent) - fraction.length;
  const digits = BigInt(whole + fraction);
  const scale = 10n ** BigInt(Math.abs(places));
  const rounded = places >= 0 ? digits * scale : (digits + scale / 2n) / scale;
  return Number(rounded);
}

export function numberQuery(value: string) {
  const prefix = value.trimStart().match(/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/);
  const parsed = Number(prefix?.[0] ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function mysqlId(value: string | undefined) {
  return numberQuery(value ?? "");
}

export type Times = { created_at: string | null; updated_at: string | null };
export type User = Times & { id: number; name: string; email: string; role: string | null };
export type Category = Times & {
  id: number; name: string; type: string; icon: string | null; color: string | null; created_by: number;
};

export function times(row: Times) {
  return { created_at: jsonTime(row.created_at), updated_at: jsonTime(row.updated_at) };
}

export function jsonTime(value: string | null) {
  return value?.replace(/(\.\d*?[1-9])0+Z$/, "$1Z").replace(/\.0+Z$/, "Z") ?? zeroTime;
}

export function userJson(user?: User | null) {
  return {
    id: user?.id ?? 0, name: user?.name ?? "", email: user?.email ?? "", role: user?.role ?? "",
    ...times(user ?? { created_at: null, updated_at: null }),
    Categories: null, Transactions: null, Budgets: null, MonthlySummaries: null,
  };
}

export function categoryJson(row?: Category | null) {
  return {
    id: row?.id ?? 0, name: row?.name ?? "", type: row?.type ?? "", icon: row?.icon ?? "",
    color: row?.color ?? "", created_by: row?.created_by ?? 0,
    ...times(row ?? { created_at: null, updated_at: null }), Transactions: null, Budgets: null,
  };
}

export const categoryColumns = "id, name, type, icon, color, created_by, created_at, updated_at";

export const activeTransaction = "item.deleted_at IS NULL";
export const transactionTotals = `
  COALESCE(SUM(CASE WHEN item.type = 'income' THEN item.amount_cents ELSE 0 END), 0) AS income,
  COALESCE(SUM(CASE WHEN item.type = 'expense' THEN item.amount_cents ELSE 0 END), 0) AS expense
`;

export const relationColumns = `
  (SELECT json_object('id', u.id, 'name', u.name, 'email', u.email, 'role', u.role,
    'created_at', u.created_at, 'updated_at', u.updated_at)
    FROM users u WHERE u.id = item.user_id AND u.deleted_at IS NULL) AS user_json,
  (SELECT json_object('id', c.id, 'name', c.name, 'type', c.type, 'icon', c.icon,
    'color', c.color, 'created_by', c.created_by, 'created_at', c.created_at, 'updated_at', c.updated_at)
    FROM categories c WHERE c.id = item.category_id AND c.created_by = item.user_id) AS category_json
`;

export type Relations = { user_json?: string | null; category_json?: string | null };

export function relations(row: Relations) {
  return {
    user: userJson(row.user_json ? JSON.parse(row.user_json) as User : null),
    category: categoryJson(row.category_json ? JSON.parse(row.category_json) as Category : null),
  };
}
