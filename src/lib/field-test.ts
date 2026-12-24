/**
 * The engine's field test: 80 public Supabase projects from GitHub that it had not seen before,
 * each rebuilt from its own migrations, rule engine only, on 24 December 2026. Every reported way
 * in was then read against the project's own SQL. Seven did not hold up: they are left out here,
 * and the judging rules that caused five of them were corrected afterwards. The projects are not
 * named, because the open doors may still be open.
 */
export const FIELD_TEST = {
  date: "24 December 2026",
  projects: 80,
  /** Runs that ended in a report. The other project had no table that could be created. */
  finished: 79,
  tables: 1159,
  requests: 30_700,
  /** What the engine reported, before anybody looked. */
  reported: 95,
  /** What held up. Every figure below counts only these. */
  waysIn: 88,
  /** Projects with at least one way in, and with a critical one. */
  projectsOpen: 29,
  projectsCritical: 23,
  /** Ways in that work without an account. */
  waysInWithoutAccount: 69,
  /** Closed by a fix that passed all three gates. */
  closed: 84,
  medianSeconds: 1.4,
} as const;
