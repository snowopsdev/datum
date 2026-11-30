import type { Payload, TypedUser } from 'payload'
import { createLocalReq } from 'payload'

import { ACTIVE_RUN_STATUSES } from '../../lib/activeRuns'
import { loadReportCosts } from '../../lib/reportQueries'

import { type RunActivityDTO, type RunStatusDTO, toRunFailures } from './boardTypes'

const RUN_SELECT = {
  runId: true,
  status: true,
  mode: true,
  source: true,
  startedAt: true,
  createdAt: true,
  completedAt: true,
  articles: true,
  finalStatuses: true,
  warnings: true,
  errorSummary: true,
} as const

/**
 * Far more than can queue behind one another in practice. It bounds the read,
 * so "and N more queued" stops counting at this many active runs.
 */
const ACTIVE_RUNS_READ = 50

/**
 * The run the status bar should follow, for the content list's status panel.
 *
 * `selected` runs queue behind an active one, so the newest run is usually the
 * one that has not started. The bar follows the one that is executing: the
 * `running` run, else the oldest `queued` one (the next to start), else the
 * newest settled run. `activeRunIds` lists every active run so the bar can say
 * how many are waiting and notice when any of them settles.
 *
 * Polled from the client while a run is in flight, so it stays deliberately
 * small: no article bodies, no scorecards, just what a person needs to answer
 * "is it still going, and did it work".
 */
export async function loadLatestRun(
  payload: Payload,
  user: TypedUser,
): Promise<RunStatusDTO | null> {
  const { docs: activeRuns } = await payload.find({
    collection: 'pipeline-runs',
    where: { status: { in: [...ACTIVE_RUN_STATUSES] } },
    user,
    overrideAccess: false,
    select: RUN_SELECT,
    sort: 'createdAt',
    limit: ACTIVE_RUNS_READ,
    pagination: false,
    depth: 0,
  })
  const run =
    activeRuns.find((r) => r.status === 'running') ??
    activeRuns[0] ??
    (
      await payload.find({
        collection: 'pipeline-runs',
        user,
        overrideAccess: false,
        select: RUN_SELECT,
        sort: '-createdAt',
        limit: 1,
        pagination: false,
        depth: 0,
      })
    ).docs[0]
  if (!run) return null
  const started = run.startedAt ?? run.createdAt

  // Only while it matters: a settled run's articles are already on the
  // content list, and this action is polled from every admin page.
  const active = run.status === 'queued' || run.status === 'running'
  const ids = Array.isArray(run.articles)
    ? run.articles.flatMap((a) => (typeof a === 'number' ? [a] : a?.id ? [a.id] : []))
    : []
  const [found, totals, latest] = await Promise.all([
    active && ids.length > 0
      ? payload.find({
          collection: 'articles',
          where: { id: { in: ids } },
          pagination: false,
          limit: ids.length,
          depth: 0,
          select: { keyword: true, status: true },
          user,
          overrideAccess: false,
        })
      : null,
    // Totals come from SQL: a long run writes more cost rows than any read
    // limit, and a capped sum quietly stops rising.
    active
      ? loadReportCosts(await createLocalReq({ user }, payload), { pipelineRunId: run.runId })
      : null,
    active
      ? payload.find({
          collection: 'cost-log',
          where: { pipelineRunId: { equals: run.runId } },
          sort: '-createdAt',
          limit: 1,
          pagination: false,
          depth: 0,
          select: { stage: true, createdAt: true },
          user,
          overrideAccess: false,
        })
      : null,
  ])
  const articles =
    found?.docs.map((d) => ({ id: d.id, keyword: d.keyword, status: d.status })) ?? []

  let activity: RunActivityDTO | null = null
  if (totals) {
    const last = latest?.docs[0]
    activity = {
      totalCalls: totals.aggregate.rowCount,
      totalCostUsd: totals.aggregate.totalUsd,
      byStage: totals.stages.map(({ stage, calls, costUsd }) => ({ stage, calls, costUsd })),
      lastCallStage: last?.stage ?? null,
      lastCallAtIso: last?.createdAt ? new Date(last.createdAt).toISOString() : null,
    }
  }
  return {
    runId: run.runId,
    status: run.status,
    mode: run.mode,
    source: run.source,
    createdAtIso: new Date(run.createdAt).toISOString(),
    startedLabel: started ? new Date(started).toLocaleTimeString() : 'just now',
    startedAtIso: started ? new Date(started).toISOString() : null,
    articleCount: ids.length,
    articles,
    completedAtIso: run.completedAt ? new Date(run.completedAt).toISOString() : null,
    activity,
    activeRunIds: activeRuns.map((r) => r.runId),
    finalStatuses:
      run.finalStatuses &&
      typeof run.finalStatuses === 'object' &&
      !Array.isArray(run.finalStatuses)
        ? (run.finalStatuses as Record<string, number>)
        : {},
    failures: toRunFailures(run.warnings),
    errorSummary: run.errorSummary ?? null,
  }
}
