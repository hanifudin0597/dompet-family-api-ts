import { Hono } from "hono";
import { activeTransaction, cents, list, one, stmt, transactionTotals } from "./db";
import { ApiError, atoi, endpoint, field, invalid, now, readBody, success, type App } from "./http";

type PeriodChoice = { id: number; period: string; start_date: string; end_date: string };
type Preview = PeriodChoice & {
  period_year: number;
  income: number;
  expense: number;
  withdrawn: number;
  deposit: number;
  saved_deposit: number | null;
  created_at: string | null;
  updated_at: string | null;
  needs_update: number;
  issue: "SAVINGS_PERIOD_OPEN" | "SAVINGS_CLOSING_OVERLAP" | "SAVINGS_PERIOD_INVALID" | "SAVINGS_BALANCE_LIMIT" | null;
  version: string;
};
type Movement = {
  id: number; period_id: number; period_name: string;
  kind: "deposit" | "withdrawal" | "adjustment";
  amount_cents: number; effective_date: string; created_at: string;
};
type ClosingSnapshot = { period_id: number; deposit_cents: number; updated_at: string };

const issues = {
  SAVINGS_PERIOD_OPEN: "Periode masih berjalan. Tutup buku tersedia pada tanggal akhir periode.",
  SAVINGS_PERIOD_INVALID: "Rentang tanggal periode tidak valid.",
  SAVINGS_CLOSING_OVERLAP: "Rentang tanggal ini bertumpang tindih dengan periode yang sudah ditutup.",
  SAVINGS_BALANCE_LIMIT: "Nominal melebihi batas saldo yang didukung.",
  SAVINGS_INSUFFICIENT_BALANCE: "Saldo tabungan tidak cukup.",
  SAVINGS_CORRECTION_BALANCE: "Saldo tabungan tidak cukup untuk koreksi setoran.",
  SAVINGS_PREVIEW_CHANGED: "Perhitungan berubah. Periksa kembali pratinjau sebelum menyimpan.",
  SAVINGS_PERIOD_UNAVAILABLE: "Penarikan memerlukan periode berjalan yang masih terbuka.",
  SAVINGS_REQUEST_CONFLICT: "Permintaan penarikan sudah digunakan untuk nominal atau periode lain.",
} as const;

function conflict(code: keyof typeof issues): never {
  throw new ApiError(409, "Savings conflict", issues[code], code);
}

function jakartaDate(time: string) {
  return new Date(Date.parse(time) + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

const periodSource = `
  SELECT p.id, COALESCE(saved.period_name, p.period) AS period,
    COALESCE(saved.period_year, p.year) AS period_year,
    COALESCE(saved.start_date, p.start_date) AS start_date,
    COALESCE(saved.end_date, p.end_date) AS end_date,
    saved.created_at, saved.updated_at, saved.deposit_cents AS saved_deposit,
    saved.income_cents AS saved_income, saved.expense_cents AS saved_expense, saved.withdrawn_cents AS saved_withdrawn
  FROM periods p
  LEFT JOIN savings_closings saved ON saved.user_id = ?1 AND saved.period_id = p.id
  WHERE (p.deleted_at IS NULL OR saved.period_id IS NOT NULL)
`;

const previewQuery = `
  WITH target AS (${periodSource} AND p.id = ?2),
  totals AS (
    SELECT ${transactionTotals}
    FROM target JOIN transactions item ON item.user_id = ?1
      AND item.transaction_date BETWEEN target.start_date AND target.end_date AND ${activeTransaction}
  ),
  withdrawals AS (
    SELECT -COALESCE(SUM(m.amount_cents), 0) AS withdrawn
    FROM target JOIN savings_movements m ON m.user_id = ?1 AND m.kind = 'withdrawal'
      AND m.effective_date BETWEEN target.start_date AND target.end_date
  ),
  preview AS (
    SELECT target.*, income, expense, withdrawn, MAX(0, income - expense + withdrawn) AS deposit,
      (saved_income IS NOT income OR saved_expense IS NOT expense OR saved_withdrawn IS NOT withdrawn) AS needs_update,
      CASE
        WHEN target.end_date < target.start_date THEN 'SAVINGS_PERIOD_INVALID'
        WHEN target.end_date > ?3 THEN 'SAVINGS_PERIOD_OPEN'
        WHEN EXISTS (
          SELECT 1 FROM savings_closings closed WHERE closed.user_id = ?1 AND closed.period_id <> target.id
            AND closed.start_date <= target.end_date AND closed.end_date >= target.start_date
        ) THEN 'SAVINGS_CLOSING_OVERLAP'
        WHEN MAX(ABS(income), ABS(expense), withdrawn, ABS(income - expense + withdrawn)) > 9007199254740991
          THEN 'SAVINGS_BALANCE_LIMIT'
      END AS issue,
      json_array(period, start_date, end_date, income, expense, withdrawn) AS version
    FROM target CROSS JOIN totals CROSS JOIN withdrawals
  )
`;

const withdrawalPeriodQuery = `
  SELECT p.id, p.period, p.start_date, p.end_date
  FROM periods p WHERE p.deleted_at IS NULL AND ?2 BETWEEN p.start_date AND p.end_date
    AND NOT EXISTS (
      SELECT 1 FROM savings_closings saved WHERE saved.user_id = ?1
        AND saved.start_date <= p.end_date AND saved.end_date >= p.start_date
    )
  ORDER BY p.id LIMIT 1
`;

function periodId(id: string | undefined) {
  const value = atoi(id);
  if (value <= 0) invalid("Invalid period", "ID periode tidak valid.");
  return value;
}

async function previewFor(db: D1Database, userId: number, id: number, today: string) {
  const row = await one<Preview>(db, `${previewQuery} SELECT * FROM preview`, userId, id, today);
  if (!row) throw new ApiError(404, "Period not found", "Periode tidak ditemukan.");
  return row;
}

function movementJson({ amount_cents, ...row }: Movement) {
  return { ...row, amount: amount_cents / 100 };
}

function handleSavingsWriteError(error: unknown, correction = false): never {
  const message = error instanceof Error ? error.message : "";
  if (message.includes("SAVINGS_INSUFFICIENT_BALANCE")) {
    conflict(correction ? "SAVINGS_CORRECTION_BALANCE" : "SAVINGS_INSUFFICIENT_BALANCE");
  }
  if (message.includes("SAVINGS_CLOSING_OVERLAP")) conflict("SAVINGS_CLOSING_OVERLAP");
  if (message.includes("SAVINGS_BALANCE_LIMIT")) conflict("SAVINGS_BALANCE_LIMIT");
  throw error;
}

export const savings = new Hono<App>();

savings.get("/periods", endpoint("Failed to load closing periods", async c => {
  const value = c.req.query("year");
  const year = value === undefined ? Number(jakartaDate(now()).slice(0, 4)) : atoi(value);
  if (year < 1 || year > 9999) invalid("Invalid year", "Tahun periode tidak valid.");
  const rows = await list<PeriodChoice & { closed_at: string | null }>(c.env.DB, `
    SELECT id, period, start_date, end_date, created_at AS closed_at
    FROM (${periodSource}) WHERE period_year = ?2 ORDER BY start_date DESC, id DESC
  `, c.get("userId"), year);
  return success(c, "Closing periods fetched successfully", rows);
}));

savings.get("/periods/:id", endpoint("Failed to preview closing", async c => {
  const preview = await previewFor(c.env.DB, c.get("userId"), periodId(c.req.param("id")), jakartaDate(now()));
  return success(c, "Closing preview fetched successfully", {
    id: preview.id, period: preview.period, start_date: preview.start_date, end_date: preview.end_date,
    income: preview.income / 100, expense: preview.expense / 100, withdrawn: preview.withdrawn / 100,
    remainder: (preview.income - preview.expense + preview.withdrawn) / 100,
    deposit: preview.deposit / 100,
    saved_deposit: preview.saved_deposit === null ? null : preview.saved_deposit / 100,
    adjustment: (preview.deposit - (preview.saved_deposit ?? 0)) / 100,
    closed_at: preview.created_at, updated_at: preview.updated_at,
    needs_update: preview.created_at !== null && preview.needs_update === 1,
    restriction: preview.issue ? issues[preview.issue] : null,
    version: preview.version,
  });
}));

savings.post("/periods/:id", endpoint("Failed to save closing", async c => {
  const id = periodId(c.req.param("id"));
  const { version } = await readBody<{ version: string }>(c, "SavingsClosingRequest", [
    field("version", "Version", "string", "required", "max=512"),
  ]);
  const db = c.env.DB;
  const userId = c.get("userId");
  const time = now();
  const today = jakartaDate(time);
  let saved: ClosingSnapshot | null;
  try {
    saved = await one<ClosingSnapshot>(db, `
      ${previewQuery}
      INSERT INTO savings_closings (
        user_id, period_id, period_name, period_year, start_date, end_date,
        income_cents, expense_cents, withdrawn_cents, created_at, updated_at
      )
      SELECT ?1, id, period, period_year, start_date, end_date, income, expense, withdrawn, ?5, ?5
      FROM preview WHERE issue IS NULL AND version = ?4
      ON CONFLICT (user_id, period_id) DO UPDATE SET
        income_cents = excluded.income_cents,
        expense_cents = excluded.expense_cents,
        withdrawn_cents = excluded.withdrawn_cents,
        updated_at = excluded.updated_at
      WHERE savings_closings.income_cents <> excluded.income_cents
        OR savings_closings.expense_cents <> excluded.expense_cents
        OR savings_closings.withdrawn_cents <> excluded.withdrawn_cents
      RETURNING period_id, deposit_cents, updated_at
    `, userId, id, today, version, time);
  } catch (error) {
    handleSavingsWriteError(error, true);
  }
  if (saved) {
    return success(c, "Closing saved successfully", {
      period_id: saved.period_id, deposit: saved.deposit_cents / 100, updated_at: saved.updated_at,
    });
  }
  const current = await previewFor(db, userId, id, today);
  if (current.issue) conflict(current.issue);
  if (current.version !== version || current.needs_update || current.saved_deposit === null) conflict("SAVINGS_PREVIEW_CHANGED");
  return success(c, "Closing already up to date", {
    period_id: id, deposit: current.saved_deposit / 100, updated_at: current.updated_at,
  });
}));

savings.get("/savings", endpoint("Failed to fetch savings", async c => {
  const db = c.env.DB;
  const userId = c.get("userId");
  const today = jakartaDate(now());
  const cursor = c.req.query("before");
  const before = cursor === undefined ? null : atoi(cursor);
  if (before !== null && before <= 0) invalid("Invalid cursor", "Penanda riwayat tidak valid.");
  const pageSize = 15;
  const [balance, period, movements] = await db.batch<{ balance: number } | PeriodChoice | Movement>([
    stmt(db, "SELECT COALESCE(SUM(amount_cents), 0) AS balance FROM savings_movements WHERE user_id = ?", userId),
    stmt(db, withdrawalPeriodQuery, userId, today),
    stmt(db, `
      SELECT id, period_id, period_name, kind, amount_cents, effective_date, created_at
      FROM savings_movements WHERE user_id = ? ${before === null ? "" : "AND id < ?"}
      ORDER BY id DESC LIMIT ?
    `, userId, ...(before === null ? [] : [before]), pageSize + 1),
  ]);
  const rows = movements.results.slice(0, pageSize) as Movement[];
  return success(c, "Savings fetched successfully", {
    balance: (balance.results[0] as { balance: number }).balance / 100,
    today, withdrawal_period: (period.results[0] as PeriodChoice | undefined) ?? null,
    movements: rows.map(movementJson),
    next_before: movements.results.length > pageSize ? rows[rows.length - 1].id : null,
  });
}));

savings.post("/withdrawals", endpoint("Failed to withdraw savings", async c => {
  const body = await readBody<{ period_id: number; amount: number; request_id: string }>(c, "SavingsWithdrawalRequest", [
    field("period_id", "PeriodID", "uint", "required"),
    field("amount", "Amount", "float64", "required", "gt=0"),
    field("request_id", "RequestID", "string", "required"),
  ]);
  if (!/^[A-Za-z\d_-]{16,80}$/.test(body.request_id)) invalid("Invalid request ID", "ID permintaan penarikan tidak valid.");
  if (body.amount > 9_999_999_999_999.99) invalid("Invalid amount", "Nominal penarikan melewati batas yang didukung.");
  const amount = cents(body.amount);
  if (amount <= 0 || amount / 100 !== body.amount) invalid("Invalid amount", "Nominal penarikan harus memakai maksimal dua desimal.");
  const db = c.env.DB;
  const userId = c.get("userId");
  const time = now();
  const today = jakartaDate(time);
  let movement: Movement | null;
  try {
    movement = await one<Movement>(db, `
      WITH open_period AS (${withdrawalPeriodQuery})
      INSERT INTO savings_movements (user_id, period_id, period_name, kind, amount_cents, effective_date, created_at, request_id)
      SELECT ?1, id, period, 'withdrawal', -?3, ?2, ?4, ?5 FROM open_period
      WHERE id = ?6 AND NOT EXISTS (SELECT 1 FROM savings_movements WHERE user_id = ?1 AND request_id = ?5)
      RETURNING id, period_id, period_name, kind, amount_cents, effective_date, created_at
    `, userId, today, amount, time, body.request_id, body.period_id);
  } catch (error) {
    handleSavingsWriteError(error);
  }
  if (movement) return success(c, "Savings withdrawn successfully", movementJson(movement), 201);

  const prior = await one<Movement>(db, `
    SELECT id, period_id, period_name, kind, amount_cents, effective_date, created_at
    FROM savings_movements WHERE user_id = ? AND request_id = ?
  `, userId, body.request_id);
  if (!prior) conflict("SAVINGS_PERIOD_UNAVAILABLE");
  if (prior.amount_cents !== -amount || prior.period_id !== body.period_id) conflict("SAVINGS_REQUEST_CONFLICT");
  return success(c, "Withdrawal already recorded", movementJson(prior));
}));
