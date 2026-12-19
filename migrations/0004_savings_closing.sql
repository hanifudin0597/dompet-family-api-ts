CREATE TABLE savings_closings (
  user_id INTEGER NOT NULL REFERENCES users(id),
  period_id INTEGER NOT NULL REFERENCES periods(id),
  period_name TEXT NOT NULL,
  period_year INTEGER NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL CHECK (end_date >= start_date),
  income_cents INTEGER NOT NULL,
  expense_cents INTEGER NOT NULL,
  withdrawn_cents INTEGER NOT NULL CHECK (withdrawn_cents >= 0),
  deposit_cents INTEGER GENERATED ALWAYS AS (MAX(0, income_cents - expense_cents + withdrawn_cents)) STORED
    CHECK (deposit_cents BETWEEN 0 AND 9007199254740991),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, period_id)
);

CREATE INDEX savings_closings_user_dates ON savings_closings(user_id, start_date, end_date);

CREATE TABLE savings_movements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  period_id INTEGER NOT NULL REFERENCES periods(id),
  period_name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('deposit', 'withdrawal', 'adjustment')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents <> 0),
  effective_date TEXT NOT NULL,
  created_at TEXT NOT NULL,
  request_id TEXT,
  UNIQUE (user_id, request_id),
  CHECK (
    (kind = 'withdrawal' AND amount_cents < 0 AND request_id IS NOT NULL) OR
    (kind = 'deposit' AND amount_cents > 0 AND request_id IS NULL) OR
    (kind = 'adjustment' AND request_id IS NULL)
  )
);

CREATE INDEX savings_movements_user_id ON savings_movements(user_id, id DESC);
CREATE INDEX savings_withdrawals_user_date ON savings_movements(user_id, effective_date) WHERE kind = 'withdrawal';

CREATE TRIGGER savings_closing_overlap BEFORE INSERT ON savings_closings
WHEN EXISTS (
  SELECT 1 FROM savings_closings saved
  WHERE saved.user_id = NEW.user_id AND saved.period_id <> NEW.period_id
    AND saved.start_date <= NEW.end_date AND saved.end_date >= NEW.start_date
)
BEGIN
  SELECT RAISE(ABORT, 'SAVINGS_CLOSING_OVERLAP');
END;

CREATE TRIGGER savings_balance_guard BEFORE INSERT ON savings_movements
BEGIN
  SELECT CASE
    WHEN balance + NEW.amount_cents < 0 THEN RAISE(ABORT, 'SAVINGS_INSUFFICIENT_BALANCE')
    WHEN balance + NEW.amount_cents > 9007199254740991 THEN RAISE(ABORT, 'SAVINGS_BALANCE_LIMIT')
  END
  FROM (SELECT COALESCE(SUM(amount_cents), 0) AS balance FROM savings_movements WHERE user_id = NEW.user_id);
END;

CREATE TRIGGER savings_closing_deposit AFTER INSERT ON savings_closings
WHEN NEW.deposit_cents > 0
BEGIN
  INSERT INTO savings_movements (user_id, period_id, period_name, kind, amount_cents, effective_date, created_at)
  VALUES (NEW.user_id, NEW.period_id, NEW.period_name, 'deposit', NEW.deposit_cents, NEW.end_date, NEW.created_at);
END;

CREATE TRIGGER savings_closing_adjustment AFTER UPDATE ON savings_closings
WHEN NEW.deposit_cents <> OLD.deposit_cents
BEGIN
  INSERT INTO savings_movements (user_id, period_id, period_name, kind, amount_cents, effective_date, created_at)
  VALUES (NEW.user_id, NEW.period_id, NEW.period_name, 'adjustment',
    NEW.deposit_cents - OLD.deposit_cents, NEW.end_date, NEW.updated_at);
END;
