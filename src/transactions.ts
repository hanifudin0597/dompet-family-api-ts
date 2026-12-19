import { protectedRoutes } from "./auth";
import { checkConfirmation, revision, revisionCondition, stateChanged, transactionImpacts } from "./budget-plan";
import { activeTransaction, cents, key, mysqlId, one, relationColumns, relations, required, stmt, times, type Relations, type Times } from "./db";
import { endpoint, field, invalid, meta, now, pagination, periodQuery, readBody, success, type RequestContext } from "./http";
import { dateOnly, findOrCreatePeriod } from "./periods";

type TransactionBody = { category_id: number; type: string; amount: number; note: string; transaction_date: string; confirmation_token?: unknown };
type Transaction = Times & Relations & Omit<TransactionBody, "amount" | "note"> & {
  id: number; user_id: number; amount_cents: number; note: string | null; attachment: string | null;
};

function readTransaction(c: RequestContext) {
  return readBody<TransactionBody>(c, "TransactionRequest", [
    field("category_id", "CategoryID", "uint", "required"),
    field("type", "Type", "string", "required", "oneof=income expense"),
    field("amount", "Amount", "float64", "required", "gt=0"),
    field("note", "Note"), field("transaction_date", "TransactionDate", "string", "required"),
  ], "Invalid request", ["confirmation_token"]);
}

function transactionJson(row: Transaction, amount = row.amount_cents / 100) {
  return {
    id: row.id, user_id: row.user_id, category_id: row.category_id, type: row.type, amount,
    note: row.note ?? "", transaction_date: `${row.transaction_date}T00:00:00Z`,
    attachment: row.attachment ?? "", ...times(row), ...relations(row),
  };
}

function transactionDetail(db: D1Database, id: number, userId: number) {
  return required<Transaction>(db, `
    SELECT item.*, ${relationColumns} FROM transactions item
    WHERE id = ? AND user_id = ? AND deleted_at IS NULL
  `, id, userId);
}

function validateDate(date: string) {
  if (!dateOnly(date)) invalid("Invalid date format", "Use YYYY-MM-DD");
}

const notFound = [404, "Transaction not found"] as const;
const validCategory = "EXISTS (SELECT 1 FROM categories WHERE id = ? AND created_by = ? AND type = ? AND deleted_at IS NULL)";
export const transactions = protectedRoutes();

transactions.get("/", endpoint("Failed to fetch transactions", async (c) => {
  const { page, limit, offset } = pagination(c);
  const { q, category_id: category, type, start_date: start, end_date: end } = c.req.query();
  const search = q?.trim();
  if (search && search.length > 200) invalid("Invalid search", "Search is limited to 200 characters");
  if (category !== undefined && (!/^\d+$/.test(category) || !Number.isSafeInteger(Number(category)) || Number(category) <= 0)) {
    invalid("Invalid category", "category_id must be a positive integer");
  }
  if (type !== undefined && type !== "income" && type !== "expense") invalid("Invalid type", "Use income or expense");
  if (start !== undefined) validateDate(start);
  if (end !== undefined) validateDate(end);
  if (start && end && start > end) invalid("Invalid date range", "start_date must be on or before end_date");

  const period = await findOrCreatePeriod(c.env.DB, periodQuery(c));
  const from = start && start > period.start_date ? start : period.start_date;
  const to = end && end < period.end_date ? end : period.end_date;
  const args: (number | string)[] = [c.get("userId"), from, to];
  const filters = ["item.user_id = ?", "item.transaction_date BETWEEN ? AND ?", activeTransaction];
  if (category) {
    filters.push("item.category_id = ?");
    args.push(Number(category));
  }
  if (type) {
    filters.push("item.type = ?");
    args.push(type);
  }
  if (search) {
    // instr treats wildcard characters as ordinary text.
    filters.push(`(
      instr(lower(COALESCE(item.note, '')), ?) > 0 OR instr(item.type, ?) > 0 OR
      instr(rtrim(rtrim(printf('%.2f', item.amount_cents / 100.0), '0'), '.'), ?) > 0 OR
      EXISTS (SELECT 1 FROM categories c WHERE c.id = item.category_id AND c.created_by = item.user_id
        AND instr(c.name_key, ?) > 0)
    )`);
    args.push(search.toLowerCase(), search.toLowerCase(), search, key(search) || search.toLowerCase());
  }
  const where = `FROM transactions item WHERE ${filters.join(" AND ")}`;
  const [count, rows] = await c.env.DB.batch<{ total: number } | Transaction>([
    stmt(c.env.DB, `SELECT COUNT(*) AS total ${where}`, ...args),
    stmt(c.env.DB, `SELECT item.*, ${relationColumns} ${where}
      ORDER BY item.transaction_date DESC, item.id DESC LIMIT ? OFFSET ?`, ...args, limit, offset),
  ]);
  return success(c, "Transactions fetched successfully",
    (rows.results as Transaction[]).map((row) => transactionJson(row)), 200,
    meta(page, limit, (count.results[0] as { total: number }).total));
}));

async function saveTransaction(c: RequestContext, id?: number) {
  const { confirmation_token, ...body } = await readTransaction(c);
  const { DB: db } = c.env;
  const userId = c.get("userId");
  if (id !== undefined && !dateOnly(body.transaction_date)) {
    await required(db, "SELECT id FROM transactions WHERE id = ? AND user_id = ? AND deleted_at IS NULL", id, userId);
  }
  validateDate(body.transaction_date);
  const amount = cents(body.amount);
  if (amount > 999999999999999) invalid("Invalid amount", "Transaction amount exceeds the supported limit");
  for (let attempt = 0; attempt < 3; attempt++) {
    const version = await revision(db, userId);
    const existing = id === undefined ? undefined : await required<Transaction>(db,
      "SELECT * FROM transactions WHERE id = ? AND user_id = ? AND deleted_at IS NULL", id, userId);
    const changingCategory = existing?.category_id !== body.category_id || existing?.type !== body.type;
    const categoryArgs = [body.category_id, userId, body.type] as const;
    if (changingCategory && !await one(db, `SELECT 1 WHERE ${validCategory}`, ...categoryArgs)) {
      invalid("Invalid category", "Choose one of your active categories that matches the transaction type");
    }
    const impacts = await transactionImpacts(db, userId, existing, { ...body, amount_cents: amount });
    if (impacts.length && version !== await revision(db, userId)) continue;
    await checkConfirmation(c, ["transaction", id ?? null, existing?.updated_at, body], confirmation_token, impacts);
    const time = now();
    const args = [body.category_id, body.type, amount, body.note, body.transaction_date] as const;
    const row = id === undefined
      ? await one<Transaction>(db, `
          INSERT INTO transactions (user_id, category_id, type, amount_cents, note, transaction_date, attachment, created_at, updated_at)
          SELECT ?, ?, ?, ?, ?, ?, '', ?, ? WHERE ${revisionCondition} AND ${validCategory} RETURNING *
        `, userId, ...args, time, time, userId, version, ...categoryArgs)
      : await one<Transaction>(db, `
          UPDATE transactions SET category_id = ?, type = ?, amount_cents = ?, note = ?, transaction_date = ?, updated_at = ?
          WHERE id = ? AND user_id = ? AND deleted_at IS NULL AND ${revisionCondition}
          ${changingCategory ? `AND ${validCategory}` : ""} RETURNING *
        `, ...args, time, id, userId, userId, version, ...(changingCategory ? categoryArgs : []));
    if (!row) continue;
    if (id === undefined) return success(c, "Transaction created successfully", transactionJson(row, body.amount), 201);
    return success(c, "Transaction updated successfully", transactionJson(await transactionDetail(db, id, userId)));
  }
  stateChanged();
}

transactions.post("/", endpoint("Failed to save transaction", (c) => saveTransaction(c)));

transactions.get("/:id", endpoint("Transaction not found", async (c) => {
  const row = await transactionDetail(c.env.DB, mysqlId(c.req.param("id")), c.get("userId"));
  return success(c, "Transaction detail fetched successfully", transactionJson(row));
}, notFound));

transactions.put("/:id", endpoint("Failed to update transaction", (c) =>
  saveTransaction(c, mysqlId(c.req.param("id"))), notFound));

transactions.delete("/:id", endpoint("Failed to delete transaction", async (c) => {
  await required(c.env.DB, `
    UPDATE transactions SET deleted_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL RETURNING id
  `, now(), mysqlId(c.req.param("id")), c.get("userId"));
  return success(c, "Transaction deleted successfully");
}, notFound));
