import { protectedRoutes } from "./auth";
import { jsonTime, list, numberQuery, one, stmt, times, type Times } from "./db";
import { endpoint, field, invalid, now, periodQuery, readBody, success } from "./http";
import { dateOnly, findOrCreatePeriod } from "./periods";

type Totals = { income: number; expense: number };
type SavedSummary = Times & {
  id: number; user_id: number; year: number; month: number;
  start_date: string; end_date: string; total_income: number; total_expense: number; balance: number;
};

function totalsQuery(active: boolean) {
  return `
    SELECT COALESCE(SUM(CASE WHEN type = 'income' THEN amount_cents ELSE 0 END), 0) AS income,
      COALESCE(SUM(CASE WHEN type = 'expense' THEN amount_cents ELSE 0 END), 0) AS expense
    FROM transactions WHERE user_id = ? AND transaction_date BETWEEN ? AND ?
    ${active ? "AND deleted_at IS NULL" : ""}
  `;
}

function totalsJson(totals: Totals | null) {
  const { income, expense } = totals ?? { income: 0, expense: 0 };
  return { total_income: income / 100, total_expense: expense / 100, balance: (income - expense) / 100 };
}

export const dashboard = protectedRoutes();

dashboard.get("/", endpoint("Failed to load dashboard summary", async (c) => {
  const { start_date: start, end_date: end, year } = await findOrCreatePeriod(c.env.DB, periodQuery(c));
  const userId = c.get("userId");
  const totals = await one<Totals>(c.env.DB, totalsQuery(true), userId, start, end);
  const categories = await list<{ category: string; total: number }>(c.env.DB, `
    SELECT c.name AS category, SUM(t.amount_cents) / 100.0 AS total
    FROM transactions t JOIN categories c ON c.id = t.category_id
    WHERE t.user_id = ? AND t.type = 'expense' AND t.transaction_date BETWEEN ? AND ? AND t.deleted_at IS NULL
    GROUP BY c.name_key ORDER BY total DESC, c.name_key LIMIT 3
  `, userId, start, end);
  return success(c, "Dashboard summary fetched successfully", {
    month: Number(start.slice(5, 7)), year, ...totalsJson(totals),
    top_expense_categories: categories.length ? categories : null,
  });
}));

export const report = protectedRoutes();

report.get("/monthly", endpoint("Failed to fetch monthly report", async (c) => {
  const { start_date: start, end_date: end } = await findOrCreatePeriod(c.env.DB, periodQuery(c));
  const totals = await one<Totals>(c.env.DB, totalsQuery(false), c.get("userId"), start, end);
  return success(c, "Monthly report fetched successfully", [{
    year: Number(end.slice(0, 4)), month: Number(end.slice(5, 7)), ...totalsJson(totals),
  }]);
}));

report.get("/category", endpoint("Failed to fetch category report", async (c) => {
  const { start_date: start, end_date: end } = await findOrCreatePeriod(c.env.DB, periodQuery(c));
  const rows = await list(c.env.DB, `
    SELECT c.name AS category, t.type, SUM(t.amount_cents) / 100.0 AS total
    FROM transactions t JOIN categories c ON c.id = t.category_id
    WHERE t.user_id = ? AND t.transaction_date BETWEEN ? AND ?
    GROUP BY c.name_key, t.type
    ORDER BY CASE t.type WHEN 'income' THEN 1 ELSE 2 END, total DESC, c.name_key
  `, c.get("userId"), start, end);
  return success(c, "Category report fetched successfully", rows.length ? rows : null);
}));

export const closing = protectedRoutes();

closing.post("/monthly", endpoint("Processing failed", async (c) => {
  const { start_date: start, end_date: end } = await readBody<{ start_date: string; end_date: string }>(
    c, "ClosingRequest", [field("start_date", "StartDate", "string", "required"), field("end_date", "EndDate", "string", "required")],
    "Invalid request body",
  );
  if (!dateOnly(start) || !dateOnly(end)) invalid("Invalid date", "invalid date format, use YYYY-MM-DD");
  if (end < start) invalid("Invalid date", "end_date must be after start_date");
  const db = c.env.DB;
  const userId = c.get("userId");
  const time = now();
  const startTime = `${start}T00:00:00.000Z`;
  const endTime = `${end}T00:00:00.000Z`;
  const existing = "SELECT id FROM monthly_summaries WHERE user_id = ? AND start_date = ? AND end_date = ? ORDER BY id LIMIT 1";
  const counts = totalsQuery(false);
  const [updated, inserted] = await db.batch<SavedSummary>([
    stmt(db, `
      UPDATE monthly_summaries SET (total_income, total_expense, balance, updated_at) = (
        SELECT income / 100.0, expense / 100.0, income / 100.0 - expense / 100.0, ? FROM (${counts})
      ) WHERE id = (${existing}) RETURNING *
    `, time, userId, start, end, userId, startTime, endTime),
    stmt(db, `
      INSERT INTO monthly_summaries (
        user_id, year, month, start_date, end_date, total_income, total_expense, balance, created_at, updated_at
      )
      SELECT ?, ?, ?, ?, ?, income / 100.0, expense / 100.0, income / 100.0 - expense / 100.0, ?, ?
      FROM (${counts}) WHERE NOT EXISTS (${existing}) RETURNING *
    `, userId, Number(start.slice(0, 4)), Number(start.slice(5, 7)), startTime, endTime, time, time,
    userId, start, end, userId, startTime, endTime),
  ]);
  const row = updated.results[0] ?? inserted.results[0];
  if (!row) throw new Error("Missing monthly summary");
  const data = { ...row, start_date: jsonTime(row.start_date), end_date: jsonTime(row.end_date), ...times(row) };
  return updated.results.length
    ? success(c, "Monthly summary updated successfully", data)
    : success(c, "Monthly summary created successfully", data, 201);
}));

closing.get("/monthly/savings", endpoint("Failed to calculate total income", async (c) => {
  const { year, month, start_date: start, end_date: end } = c.req.query();
  const filters = ["user_id = ?"];
  const params: (string | number)[] = [c.get("userId")];
  if (year) {
    filters.push("year = ?");
    params.push(numberQuery(year));
  }
  if (month) {
    filters.push("month = ?");
    params.push(numberQuery(month));
  }
  if (start && end) {
    if (!dateOnly(start) || !dateOnly(end)) invalid("Invalid date format", "invalid date format, use YYYY-MM-DD");
    filters.push("start_date >= ?", "end_date <= ?");
    params.push(`${start}T00:00:00.000Z`, `${end}T00:00:00.000Z`);
  }
  const data = await one<{ total_income: number }>(c.env.DB, `
    SELECT COALESCE(SUM(total_income), 0) AS total_income FROM monthly_summaries WHERE ${filters.join(" AND ")}
  `, ...params);
  return success(c, "Total income calculated successfully", data);
}));
