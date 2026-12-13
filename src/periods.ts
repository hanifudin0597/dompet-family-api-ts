import { protectedRoutes } from "./auth";
import { key, list, one, required, times, type Times } from "./db";
import { ApiError, atoi, endpoint, field, InputError, invalid, now, readBody, success, type RequestContext } from "./http";

type PeriodBody = { period: string; start_date: string; end_date: string; year: number };
export type Period = Times & PeriodBody & { id: number };

const columns = "id, period, start_date, end_date, year, created_at, updated_at";
const months = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];

export function dateOnly(text: string) {
  const date = new Date(`${text}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(date.getTime()) &&
    date.toISOString().startsWith(text);
}

export function dateParseError(text: string) {
  const format = '"2006-01-02"';
  const [year = "", month = "", day = ""] = text.split("-");
  if (!/^\d{4}/.test(year)) return `parsing time ${JSON.stringify(text)} as ${format}: cannot parse ${JSON.stringify(text)} as "2006"`;
  if (!/^\d{2}$/.test(month)) {
    return `parsing time ${JSON.stringify(text)} as ${format}: cannot parse ${JSON.stringify(text.slice(5))} as "01"`;
  }
  if (Number(month) > 12 || Number(month) === 0) return `parsing time ${JSON.stringify(text)}: month out of range`;
  if (!/^\d{2}/.test(day)) {
    return `parsing time ${JSON.stringify(text)} as ${format}: cannot parse ${JSON.stringify(text.slice(8))} as "02"`;
  }
  if (day.length > 2 || text.length > 10) {
    return `parsing time ${JSON.stringify(text)}: extra text: ${JSON.stringify(text.slice(10))}`;
  }
  return `parsing time ${JSON.stringify(text)}: day out of range`;
}

export async function findOrCreatePeriod(db: D1Database, name: string) {
  const nameKey = key(name);
  const existing = await one<Period>(db, `
    SELECT ${columns} FROM periods WHERE period_key = ? AND deleted_at IS NULL ORDER BY id LIMIT 1
  `, nameKey);
  if (existing) return existing;
  const parts = name.split(" ");
  if (parts.length !== 2) throw new InputError("invalid period format: format must be 'Month Year'");
  const year = atoi(parts[1]);
  if (!/^[+-]?\d+$/.test(parts[1]) || year < 0 || year > 9999) throw new InputError("invalid period format: invalid year");
  const month = months.indexOf(parts[0]) + 1;
  if (month === 0) throw new InputError("invalid period format: invalid month name");
  const end = new Date(0);
  end.setUTCFullYear(year, month, 0);
  const start = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-01`;
  const endDate = end.toISOString().slice(0, 10);
  const time = now();
  await db.prepare(`
    INSERT INTO periods (period, period_key, start_date, end_date, year, created_at, updated_at)
    SELECT ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (
      SELECT 1 FROM periods WHERE period_key = ? AND deleted_at IS NULL
    )
  `).bind(name, nameKey, start, endDate, year, time, time, nameKey).run();
  return required<Period>(db, `
    SELECT ${columns} FROM periods WHERE period_key = ? AND deleted_at IS NULL ORDER BY id LIMIT 1
  `, nameKey);
}

async function readPeriod(c: RequestContext) {
  const body = await readBody<PeriodBody>(c, "PeriodRequest", [
    field("period", "Period", "string", "required"), field("start_date", "StartDate", "string", "required"),
    field("end_date", "EndDate", "string", "required"), field("year", "Year", "int", "required"),
  ]);
  for (const date of [body.start_date, body.end_date]) {
    if (!dateOnly(date)) throw new InputError(dateParseError(date));
  }
  return body;
}

function periodJson(row: Period) {
  return { ...row, ...times(row) };
}

export const periods = protectedRoutes();

periods.get("/", endpoint("Failed to fetch periods", async (c) => {
  const year = atoi(c.req.query("year") ?? "0");
  const rows = await list<Period>(c.env.DB, `
    SELECT ${columns} FROM periods WHERE deleted_at IS NULL ${year > 0 ? "AND year = ?" : ""}
    ORDER BY start_date DESC
  `, ...(year > 0 ? [year] : []));
  return success(c, "Periods fetched successfully", rows.length ? rows.map(periodJson) : null);
}));

periods.post("/", endpoint("Failed to create period", async (c) => {
  const body = await readPeriod(c);
  const time = now();
  const row = await required<Period>(c.env.DB, `
    INSERT INTO periods (period, period_key, start_date, end_date, year, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING ${columns}
  `, body.period, key(body.period), body.start_date, body.end_date, body.year, time, time);
  return success(c, "Period created successfully", periodJson(row), 201);
}));

periods.get("/by-date", endpoint("Period not found for the given date", async (c) => {
  const date = c.req.query("date");
  if (!date) invalid("Date parameter is required", "missing date query parameter");
  if (!dateOnly(date)) throw new ApiError(404, "Period not found for the given date", dateParseError(date));
  const row = await required<Period>(c.env.DB, `
    SELECT ${columns} FROM periods WHERE start_date <= ? AND end_date >= ? AND deleted_at IS NULL ORDER BY id LIMIT 1
  `, date, date);
  return success(c, "Period fetched successfully", periodJson(row));
}, [404, "Period not found for the given date"]));

periods.get("/:id", endpoint("Period not found", async (c) => {
  const row = await required<Period>(c.env.DB, `
    SELECT ${columns} FROM periods WHERE id = ? AND deleted_at IS NULL
  `, atoi(c.req.param("id")));
  return success(c, "Period fetched successfully", periodJson(row));
}, [404, "Period not found"]));

periods.put("/:id", endpoint("Failed to update period", async (c) => {
  const id = atoi(c.req.param("id"));
  const body = await readPeriod(c);
  const row = await required<Period>(c.env.DB, `
    UPDATE periods SET period = ?, period_key = ?, start_date = ?, end_date = ?, year = ?, updated_at = ?
    WHERE id = ? AND deleted_at IS NULL RETURNING ${columns}
  `, body.period, key(body.period), body.start_date, body.end_date, body.year, now(), id);
  return success(c, "Period updated successfully", periodJson(row));
}, [500, "Failed to update period"]));

periods.delete("/:id", endpoint("Failed to delete period", async (c) => {
  await required(c.env.DB, "UPDATE periods SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL RETURNING id",
    now(), atoi(c.req.param("id")));
  return success(c, "Period deleted successfully");
}, [500, "Failed to delete period"]));
