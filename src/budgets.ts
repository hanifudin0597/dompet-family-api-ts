import { protectedRoutes } from "./auth";
import { budgetImpact, budgetStatus, checkConfirmation, loadDaily, loadPlans, revision, revisionCondition,
  stateChanged, validateAllocation, type Allocation, type BudgetPlan } from "./budget-plan";
import { cents, list, mysqlId, numberQuery, one, relationColumns, relations, required, stmt, times, type Relations, type Times } from "./db";
import { ApiError, endpoint, field, invalid, meta, now, pagination, readBody, success, type RequestContext } from "./http";

type BudgetBody = { category_id: number; month: number; year: number; limit_amount: number; periods?: unknown; confirmation_token?: unknown };
type Budget = Times & Relations & Omit<BudgetBody, "limit_amount"> & {
  id: number; user_id: number; limit_amount_cents: number;
};

function readBudget(c: RequestContext) {
  return readBody<BudgetBody>(c, "BudgetRequest", [
    field("category_id", "CategoryID", "uint", "required"),
    field("month", "Month", "int", "required", "min=1", "max=12"),
    field("year", "Year", "int", "required", "min=1", "max=9999"),
    field("limit_amount", "LimitAmount", "float64", "required", "gt=0"),
  ], "Invalid request", ["periods", "confirmation_token"]);
}

function budgetAmount(amount: unknown) {
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) {
    invalid("Invalid budget amount", "Use a non-negative number");
  }
  const value = cents(amount);
  if (value > 999999999999999) invalid("Invalid budget amount", "Amount exceeds the supported limit");
  return value;
}

function readPeriods(input: unknown): Allocation[] | undefined {
  if (input === undefined) return undefined;
  if (!Array.isArray(input) || input.length > 31) invalid("Invalid budget periods", "Expected up to 31 periods");
  return input.map(item => {
    if (!item || typeof item.start_date !== "string" || typeof item.end_date !== "string") {
      invalid("Invalid budget periods", "Each period requires a start and end date");
    }
    return { start_date: item.start_date as string, end_date: item.end_date as string,
      limit_amount_cents: budgetAmount(item.limit_amount) };
  }).sort((a, b) => a.start_date.localeCompare(b.start_date));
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

async function saveBudget(c: RequestContext, id?: number) {
  const { periods, confirmation_token, ...body } = await readBudget(c);
  const amount = budgetAmount(body.limit_amount);
  if (amount < 1) invalid("Invalid budget amount", "Monthly limit must be positive");
  const allocations = readPeriods(periods);
  const { DB: db } = c.env;
  const userId = c.get("userId");
  for (let attempt = 0; attempt < 3; attempt++) {
    const version = await revision(db, userId);
    const saved = id === undefined ? undefined : await required<Budget>(db, "SELECT * FROM budgets WHERE id = ? AND user_id = ?", id, userId);
    const category = await one<{ name: string; type: string; created_by: number; deleted_at: string | null }>(db,
      "SELECT name, type, created_by, deleted_at FROM categories WHERE id = ?", body.category_id);
    if (!category || (saved?.category_id !== body.category_id &&
        (category.type !== "expense" || category.created_by !== userId || category.deleted_at))) {
      invalid("Invalid budget category", "Select an active expense category owned by your account");
    }
    const [matching] = await loadPlans(db, userId, body, body.category_id);
    if (matching && matching.id !== id) throw new ApiError(409, "Budget already exists", "", "BUDGET_EXISTS");
    const previous = saved && (matching ?? (await loadPlans(db, userId, saved, saved.category_id)).find(plan => plan.id === id));
    const plan: BudgetPlan = {
      id: id ?? 0, category_id: body.category_id, category_name: category.created_by === userId ? category.name : "",
      year: body.year, month: body.month,
      limit_amount_cents: amount, periods: allocations ?? previous?.periods ?? [],
      daily: matching?.daily ?? await loadDaily(db, userId, body.category_id, body),
    };
    validateAllocation(plan);
    const impact = budgetImpact(matching, plan, true);
    if (impact && version !== await revision(db, userId)) continue;
    await checkConfirmation(c, ["budget", id ?? null, body, plan.periods], confirmation_token, impact ? [impact] : []);

    const token = crypto.randomUUID();
    const time = now();
    const fields = [body.category_id, body.month, body.year, amount] as const;
    const parent = id === undefined
      ? stmt(db, `INSERT INTO budgets (user_id, category_id, month, year, limit_amount_cents, created_at, updated_at, write_token)
          SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${revisionCondition} RETURNING *`, userId, ...fields, time, time, token, userId, version)
      : stmt(db, `UPDATE budgets SET category_id = ?, month = ?, year = ?, limit_amount_cents = ?, updated_at = ?, write_token = ?
          WHERE id = ? AND user_id = ? AND ${revisionCondition} RETURNING *`, ...fields, time, token, id, userId, userId, version);
    // Child writes run only if the guarded parent write succeeded in this batch.
    const parentMarker = "SELECT id FROM budgets WHERE user_id = ? AND write_token = ?";
    const [result] = await db.batch<Budget>([
      parent,
      stmt(db, `DELETE FROM budget_periods WHERE budget_id = (${parentMarker})`, userId, token),
      ...plan.periods.map(part => stmt(db, `
        INSERT INTO budget_periods (budget_id, start_date, end_date, limit_amount_cents)
        SELECT id, ?, ?, ? FROM (${parentMarker})
      `, part.start_date, part.end_date, part.limit_amount_cents, userId, token)),
    ]);
    const row = result.results[0];
    if (!row) continue;
    const data = { ...budgetJson(row), ...budgetStatus({ ...plan, id: row.id }) };
    return success(c, id === undefined ? "Budget created successfully" : "Budget updated successfully", data, id === undefined ? 201 : 200);
  }
  stateChanged();
}

budgets.post("/", endpoint("Failed to create budget", (c) => saveBudget(c)));

budgets.get("/status", endpoint("Failed to fetch budgets", async (c) => {
  const month = c.req.query("month");
  const year = c.req.query("year");
  if (!month || !year) invalid("Invalid request", "month and year are required");
  const plans = await loadPlans(c.env.DB, c.get("userId"), { month: numberQuery(month), year: numberQuery(year) });
  return success(c, "Budget status fetched successfully", plans.map(budgetStatus));
}));

budgets.get("/:id", endpoint("Budget not found", async (c) => {
  const row = await required<Budget>(c.env.DB, `SELECT item.*, ${relationColumns}
    FROM budgets item WHERE item.id = ? AND item.user_id = ?`, mysqlId(c.req.param("id")), c.get("userId"));
  const plans = await loadPlans(c.env.DB, c.get("userId"), row, row.category_id);
  const plan = plans.find(part => part.id === row.id);
  return success(c, "Budget detail fetched successfully", { ...budgetJson(row), ...(plan ? budgetStatus(plan) : { periods: [] }) });
}, notFound));

budgets.put("/:id", endpoint("Failed to update budget", (c) => saveBudget(c, mysqlId(c.req.param("id"))), notFound));

budgets.delete("/:id", endpoint("Failed to delete budget", async (c) => {
  await required(c.env.DB, "DELETE FROM budgets WHERE id = ? AND user_id = ? RETURNING id",
    mysqlId(c.req.param("id")), c.get("userId"));
  return success(c, "Budget deleted successfully");
}, notFound));
