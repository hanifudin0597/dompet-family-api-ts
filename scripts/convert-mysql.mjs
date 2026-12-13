import { readFileSync, writeFileSync } from "node:fs";

const tables = {
  users: "id name email password role created_at updated_at deleted_at",
  categories: "id name type icon color created_by created_at updated_at deleted_at",
  periods: "id period start_date end_date year created_at updated_at deleted_at",
  transactions: "id user_id category_id type amount note transaction_date attachment created_at updated_at deleted_at",
  budgets: "id user_id category_id month year limit_amount created_at updated_at",
  monthly_summaries: "id user_id year month start_date end_date total_income total_expense balance created_at updated_at",
};

const textColumns = new Set([
  "name", "email", "password", "role", "type", "icon", "color", "period", "note", "attachment",
  "transaction_date", "start_date", "end_date", "created_at", "updated_at", "deleted_at",
]);
const fullDates = new Set(["created_at", "updated_at", "deleted_at"]);
const escaped = { "0": "\0", b: "\b", n: "\n", r: "\r", t: "\t", Z: "\x1a" };

function collationKey(text) {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
    .replace(/ß/g, "ss").replace(/æ/g, "ae").replace(/œ/g, "oe").replace(/ø/g, "o").replace(/ł/g, "l");
}

function sqlText(value) {
  return value.includes("\0")
    ? `CAST(X'${Buffer.from(value).toString("hex")}' AS TEXT)`
    : `'${value.replace(/'/g, "''")}'`;
}

function money(value) {
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(value);
  if (!match) throw new Error("Invalid DECIMAL(15,2) field");
  const [, sign, whole, fraction = ""] = match;
  return String(BigInt(`${sign}${whole}${fraction.padEnd(2, "0")}`));
}

function normaliseTime(value) {
  if (!/^\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?)?$/.test(value)) {
    throw new Error("Invalid MySQL date or DATETIME value");
  }
  if (value.startsWith("0000-00-00")) return null;
  const time = value.length === 10 ? `${value}T00:00:00` : value.replace(" ", "T");
  const [seconds, fraction = ""] = time.split(".");
  if (fraction.length > 3 && /[1-9]/.test(fraction.slice(3))) throw new Error("MySQL precision exceeds DATETIME(3)");
  return `${seconds}.${fraction.slice(0, 3).padEnd(3, "0")}Z`;
}

function normalize(column, table, value) {
  if (value === null) return "NULL";
  if (column === "amount" || column === "limit_amount") return money(value);
  if (fullDates.has(column) || (table === "monthly_summaries" && (column === "start_date" || column === "end_date"))) {
    const time = normaliseTime(value);
    return time === null ? "NULL" : sqlText(time);
  }
  if (textColumns.has(column)) return sqlText(value);
  if (!/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)) throw new Error(`Invalid numeric field ${table}.${column}`);
  if (column === "id" || column.endsWith("_id") || column === "created_by") {
    if (!Number.isSafeInteger(Number(value)) || Number(value) <= 0) throw new Error(`Unrepresentable ID in ${table}.${column}`);
  }
  return value;
}

function readRows(source, cursor, storeRow) {
  const atomPattern = /NULL|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/iy;

  function space() {
    while (/\s/.test(source[cursor] ?? "")) cursor++;
  }
  function token(expected) {
    space();
    if (source[cursor++] !== expected) throw new Error("Malformed MySQL VALUES statement");
  }
  function value() {
    space();
    if (source[cursor] !== "'") {
      atomPattern.lastIndex = cursor;
      const atom = atomPattern.exec(source);
      if (!atom) throw new Error("Expected a quoted MySQL string, numeric value, or NULL");
      cursor += atom[0].length;
      return atom[0].toUpperCase() === "NULL" ? null : atom[0];
    }
    cursor++;
    let text = "";
    while (cursor < source.length) {
      const char = source[cursor++];
      if (char === "\\") {
        const next = source[cursor++];
        text += escaped[next] ?? next;
      } else if (char === "'") {
        if (source[cursor] !== "'") return text;
        text += source[cursor++];
      } else {
        text += char;
      }
    }
    throw new Error("Unterminated MySQL string");
  }
  for (;;) {
    token("(");
    const values = [value()];
    space();
    while (source[cursor] === ",") {
      cursor++;
      values.push(value());
      space();
    }
    token(")");
    storeRow(values);
    space();
    if (source[cursor] !== ",") break;
    cursor++;
  }
  token(";");
  return cursor;
}

const [input, output] = process.argv.slice(2);
if (!input || !output || !output.endsWith(".d1-import.sql")) {
  throw new Error("Usage: npm run db:convert -- <snapshot.sql> <output.d1-import.sql>");
}

const source = readFileSync(input, "utf8");
const statements = new Map(Object.keys(tables).map((table) => [table, []]));
const nextIds = [...source.matchAll(/^CREATE TABLE `?(\w+)`?[\s\S]*?^\) ENGINE[^;]*?AUTO_INCREMENT\s*=\s*(\d+)/gm)];
let lastTransaction = "";
const inserts = /^INSERT INTO\s+`?(\w+)`?\s*(?:\(([^)]+)\)\s*)?VALUES\s*/gim;
for (let match; (match = inserts.exec(source));) {
  const [, table, explicitColumns] = match;
  const tableDefinition = Object.hasOwn(tables, table) ? tables[table] : undefined;
  if (!tableDefinition) throw new Error(`Unexpected table in MySQL dump: ${table}`);
  const defaults = tableDefinition.split(" ");
  const columns = explicitColumns ? explicitColumns.split(",").map((name) => name.trim().replace(/^`|`$/g, "")) : defaults;
  if (columns.length !== defaults.length || new Set(columns).size !== defaults.length || columns.some((column) => !defaults.includes(column))) {
    throw new Error(`Unexpected columns for ${table}`);
  }
  const computed = ({ users: "email", categories: "name", periods: "period" })[table];
  const destination = columns.map((column) => column === "amount" || column === "limit_amount" ? `${column}_cents` : column);
  if (computed) destination.push(`${computed}_key`);
  inserts.lastIndex = readRows(source, inserts.lastIndex, (values) => {
    if (values.length !== columns.length) throw new Error(`Unexpected row width for ${table}`);
    const row = values.map((value, index) => normalize(columns[index], table, value));
    if (computed) row.push(sqlText(collationKey(values[columns.indexOf(computed)])));
    if (table === "transactions") {
      const date = values[columns.indexOf("transaction_date")];
      if (date > lastTransaction) lastTransaction = date;
    }
    const statement = `INSERT INTO ${table} (${destination.join(", ")}) VALUES (${row.join(", ")});`;
    if (Buffer.byteLength(statement) > 100_000) throw new Error(`A row in ${table} exceeds D1's SQL statement limit`);
    statements.get(table).push(statement);
  });
}

if (!statements.get("users").length) throw new Error("Snapshot contains no user rows");
const sequences = nextIds.filter(([, table]) => Object.hasOwn(tables, table)).map(([, table, next]) => {
  const previous = BigInt(next) - 1n;
  return `UPDATE sqlite_sequence SET seq = max(seq, ${previous}) WHERE name = '${table}';\nINSERT INTO sqlite_sequence (name, seq) SELECT '${table}', ${previous} WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = '${table}');`;
});
writeFileSync(output, [...statements.values()].flat().concat(sequences, "").join("\n"), { flag: "wx", mode: 0o600 });
console.log(JSON.stringify({ rows: Object.fromEntries([...statements].map(([table, rows]) => [table, rows.length])), lastTransaction }, null, 2));
