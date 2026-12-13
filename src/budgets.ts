import { protectedRoutes } from "./auth";
import { cents, list, mysqlId, numberQuery, one, relationColumns, relations, required, times, type Relations, type Times } from "./db";
import { endpoint, field, invalid, meta, now, pagination, readBody, success, type RequestContext } from "./http";

type BudgetBody = { category_id: number; month: number; year: number; limit_amount: number };
type Budget = Times & Relations & Omit<BudgetBody, "limit_amount"> & {
  id: number; user_id: number; limit_amount_cents: number;
};

function readBudget(c: RequestContext) {
  return readBody<BudgetBody>(c, "BudgetRequest", [
    field("category_id", "CategoryID", "uint", "required"),
    field("month", "Month", "int", "required", "min=1", "max=12"),
    field("year", "Year", "int", "required"),
    field("limit_amount", "LimitAmount", "float64", "required", "gt=0"),
  ]);
}

function budgetJson(row: Budget, amount = row.limit_amount_cents / 100) {
  return {
    id: row.id, user_id: row.user_id, category_id: row.category_id, month: row.month ?? 0, year: row.year ?? 0,
    limit_amount: amount, ...times(row), ...relations(row),
  };
}

const notFound = [404, "Budget not found"] as const;
export const budgets = protectedRoutes();

budgets.get("/", endpoint("Failed to fetch budgets", async (c) => {
  const { page, limit, offset } = pagination(c);
  const userId = c.get("userId");
  const count = await one<{ total: number }>(c.env.DB, "SELECT COUNT(*) AS total FROM budgets WHERE user_id = ?", userId);
  const rows = await list<Budget>(c.env.DB, `
    SELECT item.*, ${relationColumns} FROM budgets item WHERE user_id = ?
    ORDER BY year DESC, month DESC, id DESC LIMIT ? OFFSET ?
  `, userId, limit, offset);
  return success(c, "Budgets fetched successfully", rows.map((row) => budgetJson(row)), 200, meta(page, limit, count?.total ?? 0));
}));

budgets.post("/", endpoint("Failed to create budget", async (c) => {
  const body = await readBudget(c);
  const time = now();
  const row = await required<Budget>(c.env.DB, `
    INSERT INTO budgets (user_id, category_id, month, year, limit_amount_cents, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *
  `, c.get("userId"), body.category_id, body.month, body.year, cents(body.limit_amount), time, time);
  return success(c, "Budget created successfully", budgetJson(row, body.limit_amount), 201);
}));

budgets.get("/status", endpoint("Failed to fetch budgets", async (c) => {
  const month = c.req.query("month");
  const year = c.req.query("year");
  if (!month || !year) invalid("Invalid request", "month and year are required");
  const rows = await list<Budget & { spent_cents: number; category_name: string | null }>(c.env.DB, `
    SELECT b.*, c.name AS category_name, COALESCE((
      SELECT SUM(t.amount_cents) FROM transactions t
      WHERE t.user_id = b.user_id AND t.category_id = b.category_id AND t.type = 'expense'
        AND t.transaction_date >= printf('%04d-%02d-01', b.year, b.month)
        AND t.transaction_date <= printf('%04d-%02d-31', b.year, b.month)
    ), 0) AS spent_cents
    FROM budgets b LEFT JOIN categories c ON c.id = b.category_id
    WHERE b.user_id = ? AND b.month = ? AND b.year = ? ORDER BY b.id
  `, c.get("userId"), numberQuery(month), numberQuery(year));
  return success(c, "Budget status fetched successfully", rows.map((row) => {
    const limit = row.limit_amount_cents / 100;
    const spent = row.spent_cents / 100;
    const usage = limit > 0 ? (spent / limit) * 100 : 0;
    return {
      category_id: row.category_id, category_name: row.category_name ?? "",
      limit_amount: limit, spent, remaining: limit - spent,
      status: usage >= 100 ? "exceeded" : usage >= 90 ? "near_limit" : "safe",
      usage_percent: usage,
    };
  }));
}));

budgets.get("/:id", endpoint("Budget not found", async (c) => {
  const row = await required<Budget>(c.env.DB, "SELECT * FROM budgets WHERE id = ? AND user_id = ?",
    mysqlId(c.req.param("id")), c.get("userId"));
  return success(c, "Budget detail fetched successfully", budgetJson(row));
}, notFound));

budgets.put("/:id", endpoint("Failed to update budget", async (c) => {
  const body = await readBudget(c);
  const row = await required<Budget>(c.env.DB, `
    UPDATE budgets SET category_id = ?, month = ?, year = ?, limit_amount_cents = ?, updated_at = ?
    WHERE id = ? AND user_id = ? RETURNING *
  `, body.category_id, body.month, body.year, cents(body.limit_amount), now(), mysqlId(c.req.param("id")), c.get("userId"));
  return success(c, "Budget updated successfully", budgetJson(row, body.limit_amount));
}, notFound));

budgets.delete("/:id", endpoint("Failed to delete budget", async (c) => {
  await required(c.env.DB, "DELETE FROM budgets WHERE id = ? AND user_id = ? RETURNING id",
    mysqlId(c.req.param("id")), c.get("userId"));
  return success(c, "Budget deleted successfully");
}, notFound));
