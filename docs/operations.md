# Operations

The documented operational contracts of a running Datum instance: queues, limits, event delivery, caching, and scheduling. If a number or behavior here drifts from the code, the code wins — file the drift as a bug against this page.

## Database upgrade

Pause old writers and workers. Back up the database and run `npm run payload --workspace cms -- migrate` against the deployment database before switching the web process, CLI and all three queues together.

Migration `20261215_021010_execution_integrity` normalizes primary keywords by trimming, lowercasing and collapsing whitespace. Each key belongs to one article in this workspace, including archived articles. If a keyword is empty or several records share a key, the migration stops, rolls back and lists the affected IDs for up to ten groups. Use the prior editor to give each record a distinct primary topic, then retry. Keep the audit, cost and scoring history intact. Archiving a duplicate keeps its keyword reserved.

The migration identifies prior samples from model and pipeline audit records. Records with no evidence of a pipeline origin keep their manual status. Review legacy publications of uncertain origin before exposing a demo database to readers. Historical search and corpus entries with no recorded mode cannot supply a live run.

## Job queues

All background work runs on Payload's jobs queue. In development every queue auto-runs (`payload.config.ts` `jobs.autoRun`); in production nothing runs in-process — an external scheduler must invoke each queue:

| Queue | Invocation | Cadence | What runs |
|---|---|---|---|
| `content` | `npm run jobs:run --workspace cms` (`payload jobs:run --queue content --limit 1`) | your call (each invocation processes one job) | `content-run`: a full pipeline run |
| `webhooks` | `npm run jobs:webhooks --workspace cms` (`payload jobs:run --queue webhooks`) | every minute or faster | `webhook-deliver`: signed status-event POSTs |
| `scheduled` | `npm run jobs:scheduled --workspace cms` (`payload jobs:run --queue scheduled --handle-schedules --limit 5`) | every minute or faster | `publish-due`: publishes due `approved` articles (cron-scheduled every 5 minutes). `recover-stale-runs`: fails runs whose worker stopped responding (every 5 minutes; see [Stuck runs](#stuck-runs)). `collect-setup-suggestions`: the daily 03:00 scan behind the setup suggestions (see [setup-suggestions.md](setup-suggestions.md)). `--handle-schedules` is what enqueues the next occurrence of each |

Invoke the npm scripts, or set `NODE_ENV=production` yourself if you call `payload jobs:run` directly. The Payload CLI does not set it, and without it the Postgres adapter runs its development schema push against the database on every invocation, outside migrations. The three scripts set `DISABLE_DEV_PUSH=true` so they are safe either way.

**Reports → Queue activity** shows due jobs, jobs processing, failed jobs and the oldest waiting creation time for each consumer. Future retries are excluded from the waiting count. Expand task history to distinguish publication, recovery and suggestions. The most recent success and failure timestamps survive deletion of completed jobs. An idle queue alone cannot establish that a worker is running. A growing backlog without completions calls for checking the scheduler. For work in progress, check the run heartbeat first.

### Content runs

`configSnapshot` preserves what the operator requested. At claim time the worker checks provider mode and compares the live model IDs with that confirmation. Changed live models require a new confirmed run. `executionSnapshot` records the effective models, policy, template revisions, audience IDs, voice and workspace fingerprints used by the stages. Retrying creates a new run and leaves earlier records intact. The CLI freezes its article list before processing. An empty list advances nothing.

- **One active run at a time.** `createPipelineRun` takes a `read committed` transaction plus a Postgres advisory lock (`pg_advisory_xact_lock(424242, 434343)`); a second concurrent launch gets `ActivePipelineRunError`. Runs from the `selected` source are exempt from the one-active-run rule.
- `content-run` has `retries: 0` and concurrency key `content-pipeline`: a failed run stays failed (its articles keep their statuses and the next run retries them), and two runs never execute concurrently.
- One article's failure never fails its batch; it keeps its status and is retried by the next run. A run that advanced nothing and had failures is recorded `failed` with a redacted `errorSummary` on its `pipeline-runs` row.

### Stuck runs

A run holds a lease on its `pipeline-runs` row while it is `running`. Whatever executes it — the `content-run` worker or `npm run pipeline:run` — writes `heartbeatAt` when it claims the row and every 60 seconds after that. Elapsed time alone never ends a run: a long run whose process is alive keeps refreshing its lease.

- **Recovery.** `recover-stale-runs` (on the `scheduled` queue, every 5 minutes) fails any `running` run whose `heartbeatAt` — or `startedAt`, for a row with no heartbeat — is more than **15 minutes** old. It also releases the `content-run` job the dead worker left `processing`, by marking it failed (`hasError`), which frees the `content-pipeline` concurrency key so queued runs start again; the job is not re-run. A job that a worker took but never started (its run still `queued`) is released after the same 15 minutes, and its run is failed with it.
- **What an operator sees.** The run turns `failed` in the run bar and in Reports, with the summary "The worker stopped responding: no heartbeat since …". Its articles keep the status they last saved, and the next run picks them up again. No article or audit row is written by recovery. Worst case, from the process dying to the next run starting, is 15 minutes plus one 5-minute tick plus your scheduler cadence.
- **Fencing.** Every write a run makes to its own row after claiming it is conditional on the row still being `running`, and each article write (every topic discovery creates, and every write the stage loop commits) happens in one transaction with a lock on the run row, only while that row is still this run's and `running`. A process that was only stalled (not dead) and comes back after recovery finds its row failed: its next article write is refused and the run stops, model calls stop at the next step once its heartbeat notices, its final write is refused, and the recovered state stands. A worker that fails before it has claimed its run fails the run only if it is still `queued`.
- **Interrupting the CLI.** Ctrl-C (SIGINT) or SIGTERM marks a CLI run failed straight away. A CLI that is killed outright (SIGKILL, a lost machine) is recovered like a dead worker.

### Scheduled publishing

- An `approved` article with a `publishAt` in the past is published by the next `publish-due` occurrence: same update path as a manual publish, so gates, the audit row (`scheduled_publish`, actor `scheduler`), the status webhook, and the cache purge all fire.
- Selection is by state (`approved` + due + not archived); reruns converge and never double-publish. Publishing, by the job or by hand, clears `publishAt` and stamps `publishedAt` in a collection hook, so a piece approved a second time waits for a new schedule.
- Worst-case publish latency is one cron interval (5 minutes) plus your scheduler cadence.

## Webhooks

Configured in the admin **Webhooks** global, each field falling back to `WEBHOOK_URL` / `WEBHOOK_SECRET`; nothing sends until both a URL and a secret resolve, and the global's `enabled` checkbox is a kill switch that also silences already-queued deliveries.

- **Event**: every article status transition (creates included, as `from: null`) queues one `article.status_changed` delivery. Body: `event`, `articleId`, `slug`, `previousSlug`, `from`, `to`, `actor`, `actorType`, `pipelineRunId` (when a run caused it), `occurredAt`.
- **Delivery contract**: POST, `content-type: application/json`, 3-second timeout, 5 attempts total (4 retries). Headers:
  - `x-datum-event` — the event name
  - `x-datum-timestamp` — milliseconds since epoch, signed
  - `x-datum-signature` — `sha256=` + hex HMAC-SHA256 of `` `${timestamp}.${rawBody}` `` with the shared secret
- **Verification** (receiver side): recompute the HMAC over the exact raw body, compare constant-time, and reject timestamps older than a few minutes. `verifyWebhookSignature` in `cms/src/jobs/webhookDeliver.ts` is the reference implementation.
- Queueing the event is part of the save: if the queue write fails, the failure is logged and the status transition is aborted, so no article commits a status without its event. Delivery is separate and retried by the `webhooks` queue; a failed delivery never affects the article.

## Cache and revalidation

- The public article route (`/articles/[slug]`, id fallback `/articles/[id]`) is ISR with `revalidate = 300`. Invalidation is per path — per article — so draft churn never purges reader-facing cache.
- Publishing from the admin purges immediately. Worker-side publishes purge through `POST /hooks/revalidate`: point the webhook URL at `<SITE_URL>/hooks/revalidate` and it verifies the signature, then purges on transitions into or out of `published` (anything else is acknowledged and ignored). Responses: `200 {revalidated}` on a verified delivery, `401` for missing/bad signature or a timestamp older than 5 minutes, `400` for an unparseable body.
- Editing an already-published article without a status change is served stale for at most 300 seconds.

## Modes and money

- Mock mode is the default whenever no LLM provider key is present (`MOCK_MODE` can force it); mock runs make no outbound LLM or Ahrefs calls but still write cost-log rows, so reports work locally.
- Every pipeline LLM call goes through `completeJSONLogged()` and writes an append-only `cost-log` row (provider, model, tokens, USD). Ahrefs live mode requires `AHREFS_API_KEY`; without it, topic discovery and research fail with a message naming the key (the admin's readiness check lists it as missing before a run can start). Live runs never fall back to the demo SERP.

Production hides sample articles and refuses manual or scheduled sample publishing. Only an isolated demo using `MOCK_MODE=true` can opt in with `ALLOW_MOCK_PUBLICATION=true`. Use consistent settings on web and workers. For a sample in a live workspace, **Restart sample** keeps its topic, template, audience and history and clears the demo brief, draft, schedule and verdicts. For an archived publication, restarting returns the topic to the content list without republishing. Starting fresh research requires a separate cost confirmation. Approve the resulting brief before generation.

Reports and the CLI use the same cost ledger. Period spend includes provider costs for workspace and article calls during the interval. Lifetime cost per published article counts unarchived live and manual publications, including those with no recorded cost. Sample publications are excluded from both the provider spend and the publication count for this metric. Other article spend includes provider charges on samples, in-progress drafts and archived articles, even before QA. Workspace-only calls stay separate. Mock rows contribute to call counts and simulated estimates only.

## Fixed limits worth knowing

| Limit | Value | Where |
|---|---|---|
| Content-run retries | 0 | `cms/src/jobs/contentRun.ts` |
| Webhook timeout / attempts | 3 s / 5 | `cms/src/jobs/webhookDeliver.ts` |
| Revalidate signature window | 5 min | `cms/src/app/hooks/revalidate/route.ts` |
| Publish-due cron | every 5 min | `cms/src/jobs/publishDue.ts` |
| Public page ISR window | 300 s | `cms/src/app/(frontend)/articles/[slug]/page.tsx` |
| Content page | 50 articles; search and tab counts cover all non-archived articles | `cms/src/components/ops/contentListData.ts` |
| Reports queries | Postgres aggregates with 8 cards per failure or review page and 5 recent failed runs | `cms/src/lib/reportQueries.ts` |
| Article audit timeline | 50 events per cursor page, including model calls. Details load on demand | `cms/src/components/ops/auditPage.ts` |
| Run status polling | 3 seconds active, 15 seconds idle, measured after each response; paused in hidden tabs | `cms/src/components/ops/runPolling.ts` |
| Rendered scorecard claims | 60 | `cms/src/components/ops/articleStatus.ts` |
| Read-only statuses | `drafted`, `qa_passed` | `cms/src/lib/articleStatusMeta.ts` |
