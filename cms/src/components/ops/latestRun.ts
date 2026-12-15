import type { Payload, TypedUser } from 'payload'
import { createLocalReq } from 'payload'

import { activeRunArticleIds, loadActiveRuns } from '../../lib/activeRuns'
import { loadReportCosts } from '../../lib/reportQueries'

import type { PipelineRun } from '../../payload-types'
import {
  type RunActivityDTO,
  type RunStatusDTO,
  type RunSummaryDTO,
  toRunFailures,
} from './boardTypes'

type RunRecord = Pick<
  PipelineRun,
  | 'runId'
  | 'status'
  | 'mode'
  | 'createdAt'
  | 'startedAt'
  | 'articles'
  | 'completedAt'
  | 'finalStatuses'
  | 'warnings'
  | 'errorSummary'
>

/** Follow the executing run, then the oldest queued one, then the latest result. */
export async function currentRun(
  payload: Payload,
  user: TypedUser | null,
  activeRuns: RunRecord[],
): Promise<RunRecord | null> {
  if (activeRuns.length) return activeRuns.find((r) => r.status === 'running') ?? activeRuns[0]
  const { docs } = await payload.find({
    collection: 'pipeline-runs',
    user: user ?? undefined,
    overrideAccess: false,
    select: {
      runId: true,
      status: true,
      mode: true,
      startedAt: true,
      createdAt: true,
      articles: true,
      completedAt: true,
      finalStatuses: true,
      warnings: true,
      errorSummary: true,
    },
    sort: ['-createdAt', '-id'],
    limit: 1,
    pagination: false,
    depth: 0,
  })
  return docs[0] ?? null
}

/** The board panel has no use for per-article progress or model activity. */
export function runSummary(run: RunRecord): RunSummaryDTO {
  const started = run.startedAt ?? run.createdAt
  return {
    status: run.status,
    mode: run.mode,
    startedLabel: new Date(started).toLocaleTimeString(),
    articleCount: run.articles?.length ?? 0,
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

/** Only the global run bar polls for progress. Bound the queue preview, not board membership. */
export async function loadLatestRun(
  payload: Payload,
  user: TypedUser,
): Promise<RunStatusDTO | null> {
  const activeRuns = await loadActiveRuns(payload, user, 50)
  const run = await currentRun(payload, user, activeRuns)
  if (!run) return null
  const active = run.status === 'queued' || run.status === 'running'
  const ids = active ? [...activeRunArticleIds([run])] : []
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
      ? createLocalReq({ user }, payload).then((req) =>
          loadReportCosts(req, { pipelineRunId: run.runId }),
        )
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
    ...runSummary(run),
    runId: run.runId,
    createdAtIso: new Date(run.createdAt).toISOString(),
    startedAtIso: run.startedAt ? new Date(run.startedAt).toISOString() : null,
    articles,
    completedAtIso: run.completedAt ? new Date(run.completedAt).toISOString() : null,
    activity,
    activeRunIds: activeRuns.map((r) => r.runId),
  }
}
