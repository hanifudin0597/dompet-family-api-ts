import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

const port = Number(process.argv[2] ?? 8787);
assert(Number.isInteger(port) && port > 0 && port <= 65535, "Use a valid local Wrangler port");
const api = `http://127.0.0.1:${port}/api`;
const fixture = randomUUID().slice(0, 8);
const password = "savings-local-fixture-only";

async function request(path, { token, method = "GET", body, status = 200 } = {}) {
  const response = await fetch(api + path, {
    method,
    headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(body && { "Content-Type": "application/json" }) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const result = await response.json();
  assert([status].flat().includes(response.status), `${method} ${path}: ${response.status} ${result.message ?? ""} ${result.error ?? ""}`);
  return { status: response.status, code: result.code, data: result.data };
}

async function account(label) {
  const email = `savings-${label}-${fixture}@example.com`;
  await request("/auth/register", { method: "POST", status: 201, body: { name: label, email, password } });
  return (await request("/auth/login", { method: "POST", body: { email, password } })).data.token;
}

async function category(token, type) {
  return (await request("/categories/", { method: "POST", status: 201, token, body: { name: `Savings ${type}`, type } })).data.id;
}

async function transaction(token, categoryId, date, type, amount) {
  return (await request("/transactions/", {
    method: "POST", status: 201, token,
    body: { category_id: categoryId, transaction_date: date, type, amount, note: "Local savings test" },
  })).data;
}

const savings = async (token, query = "") => (await request("/closing/savings" + query, { token })).data;
const preview = async (token, id) => (await request(`/closing/periods/${id}`, { token })).data;
const save = (token, row, status = 200) =>
  request(`/closing/periods/${row.id}`, { token, method: "POST", status, body: { version: row.version } });
const withdrawal = (token, period, amount, requestId, status) => request("/closing/withdrawals", {
  token, method: "POST", status, body: { period_id: period, amount, request_id: requestId },
});

await request("/closing/savings", { status: 401 });
const owner = await account("Owner");
const other = await account("Other");
const initial = await savings(owner);
const today = initial.today;
const day = offset => new Date(Date.parse(today + "T00:00:00Z") + offset * 86400000).toISOString().slice(0, 10);
const period = async (label, start, end) => (await request("/periods/", {
  token: owner,
  method: "POST",
  status: 201,
  body: { period: `${label} ${fixture}`, start_date: day(start), end_date: day(end), year: Number(day(start).slice(0, 4)) },
})).data;

const funding = await period("Funding", -25, -15);
const overlap = await period("Overlap", -22, -17);
const deficit = await period("Deficit", -14, -10);
const future = await period("Future", 2, 4);
const current = await period("Current", -5, 0);
const income = await category(owner, "income");
const expense = await category(owner, "expense");
const otherIncome = await category(other, "income");

const oldIncome = await transaction(owner, income, day(-25), "income", 3_000_000);
await transaction(owner, expense, day(-15), "expense", 2_400_000);
await request("/closing/monthly", {
  token: owner, method: "POST", status: 201, body: { start_date: funding.start_date, end_date: funding.end_date },
});
assert.equal((await savings(owner)).balance, 0, "Legacy summaries must not fund the new ledger");
const stale = await preview(owner, funding.id);
const extra = await transaction(owner, income, day(-20), "income", 20_000);
assert.equal((await save(owner, stale, 409)).code, "SAVINGS_PREVIEW_CHANGED");
await request(`/transactions/${extra.id}`, { token: owner, method: "DELETE" });

const first = await preview(owner, funding.id);
assert.deepEqual([first.income, first.expense, first.remainder, first.deposit], [3_000_000, 2_400_000, 600_000, 600_000]);
await Promise.all([save(owner, first), save(owner, first)]);
assert.equal((await savings(owner)).movements.length, 1);
await save(owner, await preview(owner, funding.id));
assert.equal((await savings(owner)).balance, 600_000);
assert.equal((await save(owner, await preview(owner, overlap.id), 409)).code, "SAVINGS_CLOSING_OVERLAP");
assert.equal((await save(owner, await preview(owner, future.id), 409)).code, "SAVINGS_PERIOD_OPEN");
await transaction(owner, expense, day(-13), "expense", 15_000);
const zero = await preview(owner, deficit.id);
assert.equal(zero.remainder, -15_000);
assert.equal((await save(owner, zero)).data.deposit, 0);
assert.equal((await savings(owner)).movements.length, 1);
assert.equal((await savings(other)).balance, 0);
assert.equal((await preview(other, funding.id)).saved_deposit, null);

const open = (await savings(owner)).withdrawal_period;
assert(open, "Start the test on an isolated local D1 with no overlapping current periods");
assert.deepEqual([open.start_date, open.end_date], [current.start_date, current.end_date]);
const requestId = randomUUID();
const duplicate = await Promise.all([
  withdrawal(owner, open.id, 200_000, requestId, [200, 201]),
  withdrawal(owner, open.id, 200_000, requestId, [200, 201]),
]);
assert.deepEqual(duplicate.map(result => result.status).sort(), [200, 201]);
assert.equal(duplicate[0].data.id, duplicate[1].data.id);
assert.equal((await withdrawal(owner, open.id, 200_001, requestId, 409)).code, "SAVINGS_REQUEST_CONFLICT");
await withdrawal(owner, open.id, 0.001, randomUUID(), 400);
assert.equal((await savings(owner)).balance, 400_000);

await transaction(owner, income, day(-2), "income", 1_000_000);
await transaction(owner, expense, today, "expense", 1_150_000);
const finalPeriod = await preview(owner, open.id);
assert.deepEqual([finalPeriod.withdrawn, finalPeriod.remainder, finalPeriod.deposit], [200_000, 50_000, 50_000]);
const dashboard = (await request(`/dashboard/?period=${encodeURIComponent(open.period)}`, { token: owner })).data;
assert.deepEqual([dashboard.total_income, dashboard.total_expense, dashboard.balance], [1_000_000, 1_150_000, -150_000]);
await save(owner, finalPeriod);
assert.equal((await savings(owner)).balance, 450_000);
assert.equal((await savings(owner)).withdrawal_period, null);
assert.equal((await withdrawal(owner, open.id, 1, randomUUID(), 409)).code, "SAVINGS_PERIOD_UNAVAILABLE");
await withdrawal(owner, open.id, 200_000, requestId, 200);

await request(`/transactions/${oldIncome.id}`, { token: owner, method: "DELETE" });
const overdrawnCorrection = await preview(owner, funding.id);
assert.equal(overdrawnCorrection.adjustment, -600_000);
assert.equal((await save(owner, overdrawnCorrection, 409)).code, "SAVINGS_CORRECTION_BALANCE");
assert.equal((await preview(owner, funding.id)).saved_deposit, 600_000);
assert.equal((await savings(owner)).balance, 450_000);

await transaction(owner, income, day(-25), "income", 2_850_000);
const correction = await preview(owner, funding.id);
assert.equal(correction.adjustment, -150_000);
await save(owner, correction);
const history = await savings(owner);
assert.equal(history.balance, 300_000);
assert.deepEqual(history.movements.map(row => [row.kind, row.amount]), [
  ["adjustment", -150_000], ["deposit", 50_000], ["withdrawal", -200_000], ["deposit", 600_000],
]);
assert.equal((await savings(owner, `?before=${history.movements[0].id}`)).movements.length, 3);

await transaction(other, otherIncome, day(-25), "income", 600_000);
await save(other, await preview(other, funding.id));
const otherOpen = (await savings(other)).withdrawal_period;
assert(otherOpen);
const simultaneous = await Promise.all([
  withdrawal(other, otherOpen.id, 400_000, randomUUID(), [201, 409]),
  withdrawal(other, otherOpen.id, 400_000, randomUUID(), [201, 409]),
]);
assert.deepEqual(simultaneous.map(result => result.status).sort(), [201, 409]);
assert.equal(simultaneous.find(result => result.status === 409).code, "SAVINGS_INSUFFICIENT_BALANCE");
assert.equal((await savings(other)).balance, 200_000);
assert.equal((await savings(owner)).balance, 300_000);

await request(`/periods/${funding.id}`, { token: owner, method: "DELETE" });
const archived = await preview(owner, funding.id);
assert.equal(archived.saved_deposit, 450_000);
assert.equal(archived.start_date, funding.start_date);
const periods = (await request(`/closing/periods?year=${funding.year}`, { token: owner })).data;
assert(periods.some(row => row.id === funding.id && row.closed_at));
console.log("Savings regression passed: closing, reconciliation, history, withdrawal retries and concurrency, and account isolation.");
