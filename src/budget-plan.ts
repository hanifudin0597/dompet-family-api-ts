import { list, required } from "./db";
import { ApiError, invalid, type RequestContext } from "./http";
import { dateOnly } from "./periods";

export type CalendarMonth = { year: number; month: number };
export type Allocation = { start_date: string; end_date: string; limit_amount_cents: number };
export type BudgetPlan = CalendarMonth & {
  id: number;
  category_id: number;
  category_name: string;
  limit_amount_cents: number;
  periods: Allocation[];
  daily: [date: string, cents: number][];
};
export type Entry = { category_id: number; type: string; transaction_date: string; amount_cents: number };

export function calendarMonth(date: string): CalendarMonth {
  return { year: Number(date.slice(0, 4)), month: Number(date.slice(5, 7)) };
}

export function validMonth({ year, month }: CalendarMonth) {
  return Number.isInteger(year) && year >= 1 && year <= 9999 &&
    Number.isInteger(month) && month >= 1 && month <= 12;
}

export function monthRange({ year, month }: CalendarMonth) {
  const last = new Date(0);
  last.setUTCFullYear(year, month, 0);
  const end = last.toISOString().slice(0, 10);
  return { start_date: end.slice(0, 8) + "01", end_date: end };
}

export function validateAllocation(plan: CalendarMonth & { limit_amount_cents: number; periods: Allocation[] }) {
  if (!plan.periods.length) return;
  const { start_date, end_date } = monthRange(plan);
  let next = start_date;
  let total = 0;
  for (const part of plan.periods) {
    if (!dateOnly(part.start_date) || !dateOnly(part.end_date) || part.start_date !== next ||
        part.end_date < part.start_date || part.end_date > end_date) {
      invalid("Invalid budget periods", "Periods must cover the full month without gaps or overlaps");
    }
    total += part.limit_amount_cents;
    const end = new Date(part.end_date + "T00:00:00Z");
    end.setUTCDate(end.getUTCDate() + 1);
    next = end.toISOString().split("T")[0];
  }
  if (plan.periods.at(-1)?.end_date !== end_date || total !== plan.limit_amount_cents) {
    invalid("Invalid budget periods", "Periods must cover the full month and match the monthly limit");
  }
}

export async function loadPlans(db: D1Database, userId: number, month: CalendarMonth, categoryId?: number) {
  if (!validMonth(month)) return [];
  const range = monthRange(month);
  const rows = await list<Omit<BudgetPlan, "periods" | "daily"> & { periods: string; daily: string }>(db, `
    SELECT b.id, b.category_id, b.year, b.month, b.limit_amount_cents, COALESCE(c.name, '') AS category_name,
      (SELECT json_group_array(json_object('start_date', p.start_date, 'end_date', p.end_date,
        'limit_amount_cents', p.limit_amount_cents))
       FROM (SELECT * FROM budget_periods WHERE budget_id = b.id ORDER BY start_date) p) AS periods,
      (SELECT json_group_array(json_array(d.transaction_date, d.spent))
       FROM (SELECT t.transaction_date, SUM(t.amount_cents) AS spent FROM transactions t
         WHERE t.user_id = b.user_id AND t.category_id = b.category_id AND t.type = 'expense'
           AND t.deleted_at IS NULL AND t.transaction_date BETWEEN ? AND ?
         GROUP BY t.transaction_date ORDER BY t.transaction_date) d) AS daily
    FROM budgets b LEFT JOIN categories c ON c.id = b.category_id AND c.created_by = b.user_id
    WHERE b.user_id = ? AND b.year = ? AND b.month = ? ${categoryId === undefined ? "" : "AND b.category_id = ?"}
    ORDER BY b.id
  `, range.start_date, range.end_date, userId, month.year, month.month, ...(categoryId === undefined ? [] : [categoryId]));
  return rows.map(row => ({ ...row, periods: JSON.parse(row.periods) as Allocation[], daily: JSON.parse(row.daily) as BudgetPlan["daily"] }));
}

export async function loadDaily(db: D1Database, userId: number, categoryId: number, month: CalendarMonth) {
  const range = monthRange(month);
  const rows = await list<{ transaction_date: string; spent: number }>(db, `
    SELECT transaction_date, SUM(amount_cents) AS spent FROM transactions
    WHERE user_id = ? AND category_id = ? AND type = 'expense' AND deleted_at IS NULL
      AND transaction_date BETWEEN ? AND ?
    GROUP BY transaction_date ORDER BY transaction_date
  `, userId, categoryId, range.start_date, range.end_date);
  return rows.map(row => [row.transaction_date, row.spent] satisfies BudgetPlan["daily"][number]);
}

function usage(spent: number, limit: number) {
  return limit > 0 ? (spent / limit) * 100 : null;
}

function project(plan: BudgetPlan) {
  const periods = plan.periods.map(part => ({
    ...part,
    spent: plan.daily.reduce((sum, [date, amount]) =>
      date >= part.start_date && date <= part.end_date ? sum + amount : sum, 0),
    incoming: 0, outgoing: 0,
  }));
  const transfers: { from_start: string; from_end: string; to_start: string; to_end: string; amount: number }[] = [];
  for (const [index, target] of periods.entries()) {
    let shortage = target.spent - target.limit_amount_cents;
    for (let later = index + 1; later < periods.length && shortage > 0; later++) {
      const source = periods[later];
      const move = Math.min(shortage, Math.max(0, source.limit_amount_cents - source.spent - source.outgoing));
      if (!move) continue;
      source.outgoing += move;
      target.incoming += move;
      shortage -= move;
      transfers.push({ from_start: source.start_date, from_end: source.end_date,
        to_start: target.start_date, to_end: target.end_date, amount: move / 100 });
    }
  }
  return {
    transfers,
    periods: periods.map(part => {
      const effective = part.limit_amount_cents + part.incoming - part.outgoing;
      return {
        start_date: part.start_date, end_date: part.end_date, limit_amount: part.limit_amount_cents / 100,
        effective_limit: effective / 100, spent: part.spent / 100, remaining: (effective - part.spent) / 100,
        incoming: part.incoming / 100, outgoing: part.outgoing / 100,
        uncovered: Math.max(0, part.spent - effective) / 100,
        usage_percent: usage(part.spent, effective),
      };
    }),
  };
}

export function budgetStatus(plan: BudgetPlan) {
  const spent = plan.daily.reduce((sum, [, amount]) => sum + amount, 0);
  const percentage = usage(spent, plan.limit_amount_cents) ?? 0;
  return {
    id: plan.id, category_id: plan.category_id, category_name: plan.category_name,
    month: plan.month, year: plan.year, limit_amount: plan.limit_amount_cents / 100,
    spent: spent / 100, remaining: (plan.limit_amount_cents - spent) / 100,
    usage_percent: percentage, status: percentage >= 100 ? "exceeded" : percentage >= 90 ? "near_limit" : "safe",
    ...project(plan),
  };
}

export function budgetImpact(before: BudgetPlan | undefined, after: BudgetPlan, changingPlan = false) {
  const old = before ? project(before) : { periods: [], transfers: [] };
  const current = project(after);
  const periods = current.periods.flatMap(part => {
    const previous = old.periods.find(row => row.start_date === part.start_date && row.end_date === part.end_date);
    const baseline = changingPlan || !previous ? part.limit_amount : previous.effective_limit;
    const overage = Math.max(0, Math.round((part.spent - baseline) * 100)) / 100;
    const oldOverage = !previous ? 0 : changingPlan ?
      Math.max(0, Math.round((previous.spent - previous.limit_amount) * 100)) / 100 :
      Math.max(0, Math.round((previous.spent - baseline) * 100)) / 100;
    if (overage <= oldOverage) return [];
    return [{ start_date: part.start_date, end_date: part.end_date,
      spent: part.spent, overage, uncovered: part.uncovered }];
  });
  if (changingPlan && !after.periods.length) {
    const spent = after.daily.reduce((sum, [, amount]) => sum + amount, 0);
    const previousSpent = before?.daily.reduce((sum, [, amount]) => sum + amount, 0) ?? 0;
    const overage = Math.max(0, spent - after.limit_amount_cents);
    const priorOverage = before ? Math.max(0, previousSpent - before.limit_amount_cents) : 0;
    if (overage > priorOverage) {
      periods.push({ ...monthRange(after), spent: spent / 100, overage: overage / 100, uncovered: overage / 100 });
    }
  }
  const changed = JSON.stringify(old.transfers) !== JSON.stringify(current.transfers);
  const increases = current.transfers.some(item => item.amount > (old.transfers.find(previous =>
    previous.from_start === item.from_start && previous.from_end === item.from_end &&
    previous.to_start === item.to_start && previous.to_end === item.to_end)?.amount ?? 0));
  if (!periods.length && !(changingPlan ? changed : increases)) return undefined;
  return {
    category_id: after.category_id, category_name: after.category_name, year: after.year, month: after.month,
    periods, previous_transfers: old.transfers, transfers: current.transfers,
    uncovered: current.periods.length ? current.periods.reduce((sum, part) => sum + part.uncovered, 0) :
      periods.reduce((sum, part) => sum + part.uncovered, 0),
  };
}

export async function transactionImpacts(db: D1Database, userId: number, before: Entry | undefined, after: Entry) {
  const entries = [before, after].filter((entry): entry is Entry => entry?.type === "expense");
  const scopes = new Map(entries.map(entry => [entry.category_id + ":" + entry.transaction_date.slice(0, 7), entry]));
  const plans = await Promise.all([...scopes.values()].map(entry =>
    loadPlans(db, userId, calendarMonth(entry.transaction_date), entry.category_id)));
  return plans.flat().flatMap(plan => {
    if (!plan.periods.length) return [];
    const daily = new Map(plan.daily);
    const { start_date, end_date } = monthRange(plan);
    for (const [entry, sign] of [[before, -1], [after, 1]] as const) {
      if (entry?.type !== "expense" || entry.category_id !== plan.category_id ||
          entry.transaction_date < start_date || entry.transaction_date > end_date) continue;
      daily.set(entry.transaction_date, (daily.get(entry.transaction_date) ?? 0) + sign * entry.amount_cents);
    }
    const impact = budgetImpact(plan, { ...plan, daily: [...daily] });
    return impact ? [impact] : [];
  });
}

export const revision = async (db: D1Database, userId: number) =>
  (await required<{ budget_revision: number }>(db, "SELECT budget_revision FROM users WHERE id = ?", userId)).budget_revision;

export const revisionCondition = "(SELECT budget_revision FROM users WHERE id = ?) = ?";

export function stateChanged(): never {
  throw new ApiError(409, "Budget state changed. Retry the save.", "", "BUDGET_STATE_CHANGED");
}

export async function checkConfirmation(c: RequestContext, identity: unknown, token: unknown,
  impacts: NonNullable<ReturnType<typeof budgetImpact>>[]) {
  if (token !== undefined && typeof token !== "string") invalid("Invalid confirmation token", "Expected a string");
  if (!impacts.length) {
    if (token) stateChanged();
    return;
  }
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(c.env.JWT_SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(JSON.stringify([c.get("userId"), identity, impacts])));
  const confirmation = Array.from(new Uint8Array(signature), value => value.toString(16).padStart(2, "0")).join("");
  if (confirmation !== token) {
    throw new ApiError(409, "Budget confirmation required", "", "BUDGET_CONFIRMATION_REQUIRED",
      { confirmation_token: confirmation, impacts });
  }
}
