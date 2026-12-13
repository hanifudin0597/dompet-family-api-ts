# Budget API

Budgets are scoped to the authenticated account, category, and calendar month.

- `POST /api/budgets/` and `PUT /api/budgets/:id` accept the existing fields and an optional `periods` array. Each entry has `start_date`, `end_date` (inclusive ISO calendar dates), and `limit_amount`. An empty array selects a monthly-only budget. Omission on update keeps the saved allocation and validates it against the new monthly fields.
- `GET /api/budgets/status?month=10&year=2026` retains the monthly status fields and adds the budget ID, dated periods, and transfers. `GET /api/budgets/:id` adds the same metrics to the budget details. A zero effective limit has `usage_percent: null` on the period.
- Budget and transaction create/update can return HTTP 409 with `code: BUDGET_CONFIRMATION_REQUIRED`. The write has not occurred. `data` includes `confirmation_token` and `impacts` with category, date range, projected overage, and before/after transfers. Resubmit the same payload with `confirmation_token` after the user confirms. A changed impact produces a fresh confirmation. `BUDGET_STATE_CHANGED` signals a concurrent change and the client can retry.
- The budget write returns `BUDGET_EXISTS` for a duplicate account/category/month. New budgets and category changes require an active expense category owned by the account.

Apply migration 0002 before enabling this Worker. Check legacy duplicates on the target first:

```sql
SELECT user_id, category_id, year, month, COUNT(*) AS count
FROM budgets
WHERE year IS NOT NULL AND month IS NOT NULL
GROUP BY user_id, category_id, year, month
HAVING COUNT(*) > 1;
```

Review duplicate budgets with their owners before applying the migration. The unique index stops the migration if duplicates remain. Existing budgets without period data continue to show monthly usage. Mobile builds predating this contract cannot handle a confirmation response. Roll out the updated mobile client before using weekly budgets with those accounts.
