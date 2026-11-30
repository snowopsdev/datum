# Agent instructions

## Package manager

- Use npm workspaces with Node 22.22.2+: `npm install`, `npm run dev`, `npm test`.
- `npm test --workspace cms` runs CMS unit, integration and E2E tests; `npm run test:unit --workspace cms` runs the DB-free specs (no Postgres needed), `npm run test:int --workspace cms` the Postgres-backed ones.
- CMS E2E starts an npm dev server by default. For an existing server, use `TEST_BASE_URL=http://127.0.0.1:3000 npm run test:e2e --workspace cms`.

## Project map

- `cms/`: Payload CMS 3, Next.js 16, Postgres, admin UI, and content-run jobs.
- `pipeline/`: in-process TypeScript CLI for research, generation, QA, and information gain.
- Both workspaces use `cms/src/payload.config.ts`, one database, and `cms/src/payload-types.ts`.
- Start with `README.md`; use `docs/information-gain.md` for scoring and corpus behavior, and `docs/tenant-context.md` for the workspace profile, audiences, and the setup gate.

## Commands

```bash
npm run typecheck                    # both workspaces
npm run lint                         # CMS
npm test                             # pipeline + CMS unit + CMS integration
npm run test:unit --workspace cms    # CMS specs that need no database
npm run generate:types --workspace cms
npm run jobs:run --workspace cms     # production content worker
```

## File-scoped commands

| Task | Command |
|---|---|
| CMS lint | `npm exec --workspace cms -- eslint src/path/to/file.ts` |
| CMS unit test (no DB) | `npm run test:unit --workspace cms -- tests/unit/file.spec.ts` |
| CMS integration test | `npm run test:int --workspace cms -- tests/int/file.int.spec.ts` |
| Pipeline test | `npx tsx --test pipeline/test/file.test.ts` |
| Typecheck | No reliable file-only command; use the CMS or pipeline workspace typecheck script |

## Key conventions

- Article `status` is the pipeline state machine. Its metadata lives in one shared table, `cms/src/lib/articleStatusMeta.ts`; `pipeline/test/statusAlignment.test.ts` asserts `pipeline/src/stages.ts` agrees with it.
- Research stops at `brief_review`. Only approval moves an article to `researched` and queues writing.
- `needs_revision`, `needs_review`, and `blocked` require reviewer action; pipeline runs do not pick them up.
- Route every pipeline LLM call through `completeJSONLogged()` so cost rows are written.
- Keep `cms/src/lib/brandVoice.ts` dependency-free; both workspaces import it.
- Treat `docs/style-guide.md` as runtime data. Preserve its `## Banned phrases` heading and bullet format.
- After collection schema changes, regenerate and commit `cms/src/payload-types.ts` and add a migration.
- Next loads `cms/.env`; the pipeline loads `cms/.env` then root `.env`. Shell variables win.
- Use a per-worktree database for schema work. Decline dev-push prompts that would drop another branch's tables.
- Integration tests need a migration-built database because Payload dev push is disabled under Vitest. A spec that boots Payload, touches Postgres or runs a CLI goes in `cms/tests/int/`; everything else goes in `cms/tests/unit/`.
- The CMS test suites refuse to start unless the `DATABASE_URL` database name contains `test` (e.g. `datum_test`), or `DATUM_TEST_DATABASE_OK=true` is set. They rewrite workspace state and add append-only rows, and `cms/.env` is loaded by default. Never opt in on a database you care about.
- Preserve append-only audit and information-gain records and the review gates in `articleReviewGate.ts`.
- Mock mode is the local default. Do not trigger paid APIs unless the task explicitly requires live mode.

## Commit attribution

- Follow Conventional Commits and the release rules in `CONTRIBUTING.md` and `RELEASING.md`.
- Do not edit generated release versions, `CHANGELOG.md`, tags, or GitHub releases by hand.
- AI commits MUST include:

```text
Co-Authored-By: (the agent's name and attribution byline)
```

## graphify

This project can build a local knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships. The graph is not tracked: build it with `graphify update .` after cloning (see `CONTRIBUTING.md`). A missing or dirty graphify-out/ is normal and is never committed.

When the user types `/graphify`, use the installed graphify skill or instructions before doing anything else.

Rules:
- For codebase questions, first run `graphify query "<question>"` when graphify-out/graph.json exists. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- Dirty graphify-out/ files are expected after hooks or incremental updates; dirty graph files are not a reason to skip graphify. If graph.json is missing, run `graphify update .` first. Only skip graphify if the task is about stale or incorrect graph output, or the user explicitly says not to use it.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
