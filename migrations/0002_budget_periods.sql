CREATE UNIQUE INDEX budgets_user_category_month ON budgets(user_id, category_id, year, month);

CREATE TABLE budget_periods (
  budget_id INTEGER NOT NULL REFERENCES budgets(id) ON DELETE CASCADE,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL CHECK (end_date >= start_date),
  limit_amount_cents INTEGER NOT NULL CHECK (limit_amount_cents BETWEEN 0 AND 999999999999999),
  PRIMARY KEY (budget_id, start_date)
);

ALTER TABLE users ADD COLUMN budget_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE budgets ADD COLUMN write_token TEXT;

CREATE TRIGGER transactions_budget_insert AFTER INSERT ON transactions BEGIN
  UPDATE users SET budget_revision = budget_revision + 1 WHERE id = NEW.user_id;
END;
CREATE TRIGGER transactions_budget_update AFTER UPDATE ON transactions BEGIN
  UPDATE users SET budget_revision = budget_revision + 1 WHERE id = NEW.user_id;
END;
CREATE TRIGGER transactions_budget_delete AFTER DELETE ON transactions BEGIN
  UPDATE users SET budget_revision = budget_revision + 1 WHERE id = OLD.user_id;
END;

CREATE TRIGGER budgets_revision_insert AFTER INSERT ON budgets BEGIN
  UPDATE users SET budget_revision = budget_revision + 1 WHERE id = NEW.user_id;
END;
CREATE TRIGGER budgets_revision_update AFTER UPDATE ON budgets BEGIN
  UPDATE users SET budget_revision = budget_revision + 1 WHERE id = NEW.user_id;
END;
CREATE TRIGGER budgets_revision_delete AFTER DELETE ON budgets BEGIN
  UPDATE users SET budget_revision = budget_revision + 1 WHERE id = OLD.user_id;
END;

CREATE TRIGGER categories_budget_revision AFTER UPDATE OF type, deleted_at ON categories BEGIN
  UPDATE users SET budget_revision = budget_revision + 1 WHERE id = NEW.created_by;
END;
