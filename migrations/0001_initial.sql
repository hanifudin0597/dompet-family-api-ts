CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL CHECK (length(name) <= 100),
  email TEXT NOT NULL CHECK (length(email) <= 100),
  email_key TEXT NOT NULL UNIQUE,
  password TEXT NOT NULL,
  role TEXT DEFAULT 'lainnya' CHECK (role IN ('admin', 'ayah', 'ibu', 'anak', 'lainnya')),
  created_at TEXT,
  updated_at TEXT,
  deleted_at TEXT
);

CREATE TABLE categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL CHECK (length(name) <= 100),
  name_key TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('income', 'expense')),
  icon TEXT CHECK (length(icon) <= 100),
  color TEXT CHECK (length(color) <= 20),
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT,
  updated_at TEXT,
  deleted_at TEXT
);

CREATE TABLE periods (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  period TEXT NOT NULL CHECK (length(period) <= 50),
  period_key TEXT NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  year INTEGER NOT NULL,
  created_at TEXT,
  updated_at TEXT,
  deleted_at TEXT
);

CREATE TABLE transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  category_id INTEGER NOT NULL REFERENCES categories(id),
  type TEXT NOT NULL CHECK (type IN ('income', 'expense')),
  amount_cents INTEGER NOT NULL CHECK (abs(amount_cents) <= 999999999999999),
  note TEXT,
  transaction_date TEXT NOT NULL,
  attachment TEXT CHECK (length(attachment) <= 255),
  created_at TEXT,
  updated_at TEXT,
  deleted_at TEXT
);

CREATE TABLE budgets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  category_id INTEGER NOT NULL REFERENCES categories(id),
  month INTEGER,
  year INTEGER,
  limit_amount_cents INTEGER NOT NULL CHECK (abs(limit_amount_cents) <= 999999999999999),
  created_at TEXT,
  updated_at TEXT
);

CREATE TABLE monthly_summaries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id),
  year INTEGER,
  month INTEGER,
  start_date TEXT,
  end_date TEXT,
  total_income REAL,
  total_expense REAL,
  balance REAL,
  created_at TEXT,
  updated_at TEXT
);

CREATE INDEX categories_owner_active ON categories(created_by, deleted_at);
CREATE INDEX categories_active_created ON categories(deleted_at, created_at DESC);
CREATE INDEX periods_name_active ON periods(period_key, deleted_at);
CREATE INDEX periods_year_active ON periods(year, deleted_at, start_date DESC);
CREATE INDEX transactions_user_date ON transactions(user_id, transaction_date DESC, deleted_at);
CREATE INDEX transactions_budget ON transactions(user_id, category_id, type, transaction_date);
CREATE INDEX budgets_user_period ON budgets(user_id, year DESC, month DESC);
CREATE INDEX monthly_summaries_user_dates ON monthly_summaries(user_id, start_date, end_date);
