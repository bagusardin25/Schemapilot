/**
 * The engine's field test: 80 public Supabase projects from GitHub that it had never been tuned
 * on, each rebuilt from its own migrations, rule engine only, on 24 December 2026. The projects
 * are not named here, because the open doors may still be open.
 */
export const FIELD_TEST = {
  date: "24 December 2026",
  projects: 80,
  /** Runs that ended in a report instead of an error. */
  finished: 80,
  tables: 1478,
  requests: 26_700,
  /** Projects with at least one proven way in, and with a critical one. */
  projectsOpen: 16,
  projectsCritical: 11,
  waysIn: 44,
  /** Of those, the ones that work without an account. */
  waysInWithoutAccount: 31,
  /** Closed by a fix that passed all three gates. */
  closed: 42,
  medianSeconds: 1.7,
} as const;
