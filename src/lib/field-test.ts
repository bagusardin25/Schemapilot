/**
 * The engine's field test: 80 public Supabase projects from GitHub that it had not seen before,
 * each rebuilt from its own migrations, rule engine only, on 24 December 2026. Every reported way
 * in was then read against the project's own SQL. Seven did not hold up: they are left out here,
 * and the judging rules that caused four of them were corrected afterwards. The projects are not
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

/**
 * The same for functions that skip the rules, once the engine could call them: 160 other public
 * projects that it had not seen before, rule engine only, on 26 December 2026. All ten reports
 * were read against the functions' own code and held up. One of them described the effect
 * wrongly, which was corrected afterwards. What it said about tables was not reviewed, so it is
 * not counted anywhere.
 */
export const FUNCTION_TEST = {
  date: "26 December 2026",
  projects: 160,
  finished: 159,
  /** Projects that offer such functions, and how many functions that is. */
  projectsOffering: 84,
  functions: 760,
  /** Could not be called in the sandbox. */
  untried: 101,
  waysIn: 10,
  projectsOpen: 6,
  /** Of those projects, the ones in which no table had a proven problem. */
  projectsOtherwiseLocked: 3,
  waysInWithoutAccount: 9,
  closed: 10,
} as const;
