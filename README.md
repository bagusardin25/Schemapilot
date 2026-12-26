# Trespass

**Break into your own Supabase app before a stranger does.**

[![Live app](https://img.shields.io/badge/Live_app-trespass--app.vercel.app-4fae7c?style=flat-square)](https://trespass-app.vercel.app)
[![CI](https://github.com/bagusardin25/trespass/actions/workflows/ci.yml/badge.svg)](https://github.com/bagusardin25/trespass/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-8fb2dc?style=flat-square)](LICENSE)

A Supabase app talks to its database straight from the browser, with a key that every visitor can see. The only thing between a stranger and your customers' data is a set of access rules, and today those rules are often written by an AI tool that nobody double-checks.

Trespass checks them by breaking in:

1. **Rebuild.** It replays your migrations in a throwaway PostgreSQL and moves in two customers who have nothing to do with each other, Alice and Sam.
2. **Break in.** As a visitor without an account, and as Sam, it really tries to read, change, delete and add Alice's rows in every table. Then it calls every database function that skips the rules.
3. **Repair.** It writes the access rules that stop what got through.
4. **Prove.** It breaks in again. The strangers have to be out, and Alice, her teammates and your server have to be able to do everything they could rightly do before.

You get a migration to run, a rollback that has been tested, and a table of who can do what, before and after. No login, and nothing ever connects to your live database.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/home-dark.png">
    <img src="docs/screenshots/home-light.png" width="900" alt="The Trespass start page. A visitor without an account asks for medical_records and gets Alice's diagnosis, prescription and allergies back. Next to it, a table shows that anyone can read, change, delete and add medical records and payments.">
  </picture>
</p>

## Try it in a minute

**In the browser:** open the [live app](https://trespass-app.vercel.app), pick an example or paste the link of a public Supabase project on GitHub.

**In the terminal**, without any API key:

```bash
git clone https://github.com/bagusardin25/trespass.git
cd trespass
npm ci
```

Save this in the same folder as `notes.sql`. It looks harmless, down to the names of its rules:

```sql
create table public.notes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id),
  body text
);
alter table public.notes enable row level security;
create policy "Users can add notes" on public.notes
  for insert with check (auth.uid() = user_id);
create policy "Users can view notes" on public.notes
  for select using (true);
```

```bash
npm run check:access -- --file notes.sql --out-sql fix.sql --out-rollback rollback.sql
```

```text
Intruder     Tried 16 requests as five different people; 2 got through as a visitor or a stranger.
Judge        1 proven problem, 0 questions.
Repairer     The rule engine wrote the rules for notes. [rule-engine]
  PASS closed: All 2 break-ins that worked before are refused now.
  PASS still_works: All 6 things the app does for the right people still work.
  PASS safe_to_ship: 2 statements, access rules only, nothing newly opened, and the rollback restores the original rules.

[high] fixed Anyone on the internet, without logging in, can read other people's notes.
  The rule "Users can view notes" is always true, so everybody gets through.
```

`fix.sql` then holds:

```sql
-- notes: This removes "Users can view notes" and lets owners keep reaching their own rows.
DROP POLICY "Users can view notes" ON public.notes;
CREATE POLICY "Owners can read their own notes" ON public.notes FOR SELECT TO authenticated USING ((SELECT auth.uid()) = user_id);
```

## Does it hold up on real projects?

On 24 December 2026 we ran it on 80 public Supabase projects from GitHub that the engine had not seen before, with the rule engine alone and no AI model. It had been tuned on five other batches of 80. Every reported way in was then compared with the project's own SQL.

| | |
| --- | --- |
| Projects that finished | 79 of 80 (the other one creates no table) |
| Ways in reported | 95 |
| Held up when compared with the SQL | **88**, in 29 projects |
| Of those, open without an account | 69 |
| Of those, closed by a fix that passed all three gates | 84 |
| Median time per project | 1.4 s on a laptop |

Seven reports were wrong. The causes of four were corrected afterwards and are now covered by [tests](tests/access-judging.test.ts). The projects are not named here, because the doors may still be open. No live database was touched.

Functions came later, so they had a test of their own. On 26 December 2026 we ran the frozen engine once on 160 other projects it had not seen, again without an AI model. 84 of them offer functions that skip the rules, 760 in total, and 659 could be called in the sandbox.

| | |
| --- | --- |
| Ways in through a function | 10, in 6 projects |
| Held up when compared with the function's code | **10** |
| Of those, open without an account | 9 |
| Of those, closed by a fix that passed all three gates | 10 |
| Projects among the 6 in which no table had a proven problem | 3 |

One report described the effect wrongly, which was corrected afterwards. 25 more functions became questions. What the run said about tables was not reviewed, so it is not counted here.

Trying beats reading. In an earlier batch, one rule looked like a proper team check. Shortened, it said `exists (… where w.id = workspace_id and wm.user_id = auth.uid())`. Inside that subquery `workspace_id` quietly meant the joined table's column, not the project's. So every customer with a workspace of their own could change everybody's projects. The rule reads correctly, and the rebuilt database still let Sam in.

## How it works

```mermaid
flowchart TD
  IN["GitHub link, pasted SQL or a folder"] --> RB["Rebuild the project in PostgreSQL, in memory"]
  RB --> PO["Move in Alice, Sam and a teammate"]
  PO --> BR["Break in: five people, every table and function"]
  BR --> JU{"Which open doors are wrong?"}
  CA(["Cartographer, AI<br/>what is each table for?"]) -.-> JU
  JU -- "not clear" --> Q["Ask the developer"]
  Q -- "close it or leave it open" --> JU
  JU -- "proven" --> RE(["Repairer, AI<br/>backed by a rule engine"])
  RE --> G{"Three gates, no AI"}
  G -- "rejected, with the reasons" --> RE
  G -- "passed" --> OUT["Migration and tested rollback"]
```

### Functions that skip the rules

A function marked `SECURITY DEFINER` runs with its creator's rights, and Supabase offers it to every visitor as `rpc('name')`. The rules on the tables do not apply to it. Trespass calls each one as a visitor and as Sam, with what a stranger can know about Alice, and compares the database before and after. What counts is what happened:

- Alice's data came back, or one of her rows changed or disappeared
- the caller gained a role or credit that they picked themselves
- something new exists in Alice's name

This check looks right, and every customer who tries it on somebody else's order is refused:

```sql
if v_owner <> auth.uid() then
  raise exception 'This is not your order';
end if;
```

Without an account `auth.uid()` is null. The comparison is then neither true nor false, nothing is raised, and the visitor gets through. Trespass finds this by being that visitor.

The code of a function is never rewritten. Either it follows the caller's rights from now on (`SECURITY INVOKER`), or fewer people may call it. If neither holds in all three gates, the report says so and names what to check in the code.

### Two AI agents with narrow jobs

A database can prove who gets in. It cannot know who should. That split decides what a model may do here.

| Agent | Job | What keeps it honest |
| --- | --- | --- |
| **Cartographer** | Reads names, columns and rules of the tables strangers can reach and says what each table is for: one person, a team, everybody, an inbox, or only the server | Its answer is merged with a rule-based reading. If it doubts that a table is private, the result is a question, not an accusation. It cannot invent an owner that the schema does not have |
| **Repairer** | Gets the proven problems and the list of things that must keep working, and writes the smallest change per table | Every statement is parsed with PostgreSQL's own grammar and has to be on a short list of access statements. Then the three gates decide |

Both answer in a fixed schema (AI SDK structured output with Zod). Everything else is plain code: rebuilding, filling, breaking in, judging the evidence and all three gates. Without an API key the rule engine does both jobs, and the proof is exactly the same.

### Three gates, and no model has a say

The fix is applied to the rebuilt project and everybody knocks again.

| Gate | What has to be true |
| --- | --- |
| `closed` | Every request that got a stranger in before fails now |
| `still_works` | Everything the owner, the teammate and the server could rightly do before still succeeds, and so does everything the developer left open on purpose |
| `safe_to_ship` | Only access rules change, no door opens that was shut, and the rollback restores the old rules exactly. It is run to find out |

A rejected draft goes back with the exact reasons, up to three times. The last try always belongs to the rule engine. If a table still fails, it is taken out and the rest is proven again. Nothing unproven is offered for download.

### Questions instead of false alarms

Some doors are open on purpose. A product list should be public, and colleagues may edit each other's rows. When the evidence points both ways, Trespass asks. You pick **Close it** or **Leave it open**, and the next run follows your answer and proves the result.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/questions-dark.png">
    <img src="docs/screenshots/questions-light.png" width="820" alt="Two questions from a report. Can anybody create an account in this app? Any signed-up user can add themselves to somebody else's organization without an invitation: close it or leave it open.">
  </picture>
</p>

### When something goes wrong

| What happens | What Trespass does |
| --- | --- |
| A model times out, runs out of quota or answers nonsense | The rule engine answers. What fails hard is skipped for the rest of the check. If you allow more than one provider, the next one is asked first |
| A model writes anything but access rules | The answer is refused before it runs |
| A migration needs something the sandbox lacks | The statement is retried once its dependencies exist, then skipped and listed in the report. If that leaves a table's rules incomplete, whatever was seen there is a question, never a proven problem |
| A rule calls itself without end | It is reported as a broken rule, and the rest of the project is still checked |
| The sandbox hangs | A watchdog stops its worker thread |
| The visitor closes the tab | The check stops and its sandbox is freed |
| Too many visitors | Two checks run at a time and twelve can wait. After ten checks an hour a visitor gets the rule engine, after forty a pause |

### State

A check lives in one request. Its database is a [PGlite](https://pglite.dev) instance (PostgreSQL compiled to WebAssembly) in its own worker thread, and it is gone when the check ends. Reports describe open doors, so the server does not store them. The browser that ran the check keeps the last ten, and answers travel behind the `#` of a link, where no server sees them.

## The report

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/report-dark.png">
    <img src="docs/screenshots/report-light.png" width="820" alt="Report for the example Clinic bookings: 6 ways in, all closed by this fix. A table shows that anyone could read, change, delete and add medical records and payments before, and only the owner or the server can after the fix.">
  </picture>
</p>

It shows who can do what in every table, the request behind each way in with the database's answer before and after, the verdict of the three gates, and the SQL to download.

## Run it yourself

You need Node.js 22.5 or newer.

```bash
npm ci
cp .env.example .env.local   # optional: every value has a default
npm run dev                  # http://localhost:3000
```

| Command | What it does |
| --- | --- |
| `npm run check:access -- --repo <github-url>` | Checks a public project. Also takes `--dir <folder>` or `--file <file.sql>`; `--help` lists the rest |
| `npm test` | 76 tests, no API key needed. Most run whole checks against a real sandbox |
| `npm run typecheck` / `npm run build` | Types and production build, as in CI |
| `npm run record:samples -- --llm` | Runs the four examples again and stores the reports shown on the site |

`check:access` exits with `0` when nothing is proven, `1` when there are proven problems and `2` when it could not run, so it can guard a pull request. [docs/examples/trespass.yml](docs/examples/trespass.yml) is a GitHub Actions workflow that does that.

### Configuration

Everything is optional. [`.env.example`](.env.example) has the full list with comments.

| Variable | Default | Purpose |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` | none | Turns the AI agents on. Both run on Claude Haiku 5.5 |
| `SP_LLM_PROVIDERS` | `anthropic` | Providers that may be used. `openai`, `google` and `deepseek` can join with a key of their own and then back each other up |
| `SP_LLM_ROUTING` | `cartographer=anthropic,repairer=anthropic` | Who leads each agent |
| `SP_LLM_MODE` | `auto` | `off` uses the rule engine only |
| `GITHUB_TOKEN` | none | Raises GitHub's limit from 60 to 5,000 requests an hour. A check from a link needs three |
| `SP_CHECKS_PER_HOUR` / `SP_AI_CHECKS_PER_HOUR` | `40` / `10` | Checks per visitor and hour, and how many of them may use AI |
| `SP_MAX_CONCURRENT_CHECKS` / `SP_MAX_QUEUED_CHECKS` | `2` / `12` | Checks at a time, and how many may wait |

### HTTP API

`POST /api/checks` takes exactly one of `repo`, `sample` (`clinic-bookings`, `online-shop`, `team-invoices`) or `sql`, and answers with the check itself as server-sent events.

```bash
curl -N -X POST http://localhost:3000/api/checks \
  -H 'content-type: application/json' \
  -d '{"sample": "online-shop"}'
```

Each event is one JSON `data:` line. The types are `accepted`, `queued`, `source`, `stage`, `note` (what an agent did), `gates`, and at the end `done` with the report or `error` with a code and a message. Closing the connection cancels the check.

Two optional fields carry what only you know: `"signup": "open" | "closed"`, and `"answers"`, for example `{"notes:leak": "close"}`. Bad input is refused before a sandbox starts, with a status code and `{"error": {"code": "…", "message": "…"}}`. `GET /api/health` reports the sandbox, the providers and the limits.

### Deploy

It is one Next.js app. On Vercel it runs on the Hobby plan: a check is a single streaming request that stops after 270 seconds, and PGlite is traced into the function by `next.config.ts`. On a long-lived server, use `npm run build` and `npm start`. Rate limits and the queue live in memory, so they count per instance.

## What it does not do

- **Not covered yet:** storage buckets, Edge Functions, and roles that an app reads from signup metadata. A clean result means that strangers stayed out of your tables, views and functions, not that the whole app is safe.
- **Some functions cannot be judged.** One that returns nothing but a total or a yes or no is left alone. One with an open-ended loop, or one that needs something the sandbox lacks, is listed as not tried.
- **It reads migrations, not your live database.** If you change rules in the dashboard, run `supabase db pull` first.
- **It can be wrong.** In the field test 7 of 95 reports were. Rows that are addressed to a role instead of a person are a known cause.
- **With AI on, schema leaves the server.** Names, columns and rules of the tables strangers can reach go to the model provider. Rows never do: all of them are made up. `SP_LLM_MODE=off` keeps everything local.
- Check projects that are yours or that you look after.

## Project structure

```text
src/
  app/                  pages, and the routes /api/checks and /api/health
  components/check/     check page, report, questions
  lib/samples/          the four example projects and their recorded reports
  server/
    access/             the engine: rebuild, populate, probes, intent, findings, repair, verify
    agents/             the Cartographer and the Repairer
    llm/                provider routing and structured output
    sandbox/            PGlite worker thread and watchdog
    sql/                PostgreSQL's own parser
    github.ts           reads the migrations of a public repository
    queue.ts            who gets a sandbox next
scripts/access-check.mts   the command line tool
tests/                     access-judging.test.ts is the place to start
```

**How it began.** All code was written during the submission window, starting on 5 December 2026. The entry began as SchemaPilot, a checker for risky database migrations, and became Trespass on 24 December. Links with the old name still lead here. Trespass kept its sandbox, SQL parser and provider routing. The rest was removed and is in the git history.

## Credits

Built on [Next.js](https://nextjs.org), [React](https://react.dev), [Tailwind CSS](https://tailwindcss.com), [Motion](https://motion.dev), [Lucide](https://lucide.dev), [clsx](https://github.com/lukeed/clsx), [tailwind-merge](https://github.com/dcastil/tailwind-merge) and [Zod](https://zod.dev) (MIT or ISC), and on the [AI SDK](https://ai-sdk.dev), [PGlite](https://pglite.dev) and TypeScript (Apache 2.0). SQL is parsed by [libpg-query](https://www.npmjs.com/package/libpg-query) (MIT), which wraps [libpg_query](https://github.com/pganalyze/libpg_query) by pganalyze (BSD) and with it PostgreSQL's own parser. Fonts: Geist, Geist Mono and Newsreader (SIL Open Font License). Claude models by Anthropic are called over its API. OpenAI, Google and DeepSeek are supported and switched off by default. The four example projects were written for this site.

Trespass is not affiliated with Supabase.

## License

[MIT](LICENSE)
