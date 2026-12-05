/**
 * Gate 3's write budget: how much the per-row cost of the workload's writes may rise. An audit
 * can bring its own (`writeBudgetPct` in the request); these are its bounds and the choices the
 * playground offers. Kept apart from the request schema so client code can import it alone.
 */
export const WRITE_BUDGET_MIN_PCT = 10;
export const WRITE_BUDGET_MAX_PCT = 200;
export const WRITE_BUDGET_CHOICES = [25, 50, 75] as const;
/** The playground's starting choice: the server's default budget (SP_WRITE_BUDGET_PCT). */
export const WRITE_BUDGET_DEFAULT_PCT = 75;
