import { protectedRoutes } from "./auth";
import { checkConfirmation, revision, revisionCondition, stateChanged, transactionImpacts } from "./budget-plan";
import { cents, list, mysqlId, one, relationColumns, relations, required, times, type Relations, type Times } from "./db";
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
export const transactions = protectedRoutes();

transactions.get("/", endpoint("Failed to fetch transactions", async (c) => {
  const { page, limit, offset } = pagination(c);
  const period = await findOrCreatePeriod(c.env.DB, periodQuery(c));
  const args = [c.get("userId"), period.start_date, period.end_date] as const;
  const where = "user_id = ? AND transaction_date BETWEEN ? AND ? AND deleted_at IS NULL";
  const count = await one<{ total: number }>(c.env.DB, `SELECT COUNT(*) AS total FROM transactions WHERE ${where}`, ...args);
  const rows = await list<Transaction>(c.env.DB, `
    SELECT item.*, ${relationColumns} FROM transactions item WHERE ${where}
    ORDER BY transaction_date DESC, id DESC LIMIT ? OFFSET ?
  `, ...args, limit, offset);
  return success(c, "Transactions fetched successfully", rows.map((row) => transactionJson(row)), 200, meta(page, limit, count?.total ?? 0));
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
    const impacts = await transactionImpacts(db, userId, existing, { ...body, amount_cents: amount });
    if (impacts.length && version !== await revision(db, userId)) continue;
    await checkConfirmation(c, ["transaction", id ?? null, existing?.updated_at, body], confirmation_token, impacts);
    const time = now();
    const args = [body.category_id, body.type, amount, body.note, body.transaction_date] as const;
    const row = id === undefined
      ? await one<Transaction>(db, `
          INSERT INTO transactions (user_id, category_id, type, amount_cents, note, transaction_date, attachment, created_at, updated_at)
          SELECT ?, ?, ?, ?, ?, ?, '', ?, ? WHERE ${revisionCondition} RETURNING *
        `, userId, ...args, time, time, userId, version)
      : await one<Transaction>(db, `
          UPDATE transactions SET category_id = ?, type = ?, amount_cents = ?, note = ?, transaction_date = ?, updated_at = ?
          WHERE id = ? AND user_id = ? AND deleted_at IS NULL AND ${revisionCondition} RETURNING *
        `, ...args, time, id, userId, userId, version);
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
