import { summarizeReportArticles, type ReportGroup } from './articleReportSummary'
import { queues } from './queueActivity'
import { sql } from '@payloadcms/db-postgres'
import { executeAccess, Forbidden, type Payload, type PayloadRequest } from 'payload'
import { type CostGroup, summarizeCostGroups } from './opsKpis'

/** The report's supported filters, bound as values rather than SQL fragments. */
export type ReportCostFilter = {
  createdAtFrom?: string
  pipelineRunId?: string
}

/** All admin reads, including per-run activity, go through collection access. */
export async function loadReportCosts(req: PayloadRequest, filter: ReportCostFilter) {
  const access = await executeAccess(
    { req },
    req.payload.collections['cost-log'].config.access.read,
  )
  // CostLog grants all rows to authenticated users. Fail closed if that policy
  // ever becomes row-scoped, rather than silently bypassing a new constraint.
  if (access !== true) throw new Forbidden(req.t)
  return queryCosts(req.payload.db, filter)
}

/**
 * Reports and the CLI share this ledger. Period spend and the lifetime
 * cost of published articles have different denominators. Keep workspace-only
 * calls out of both published and unpublished article spend.
 */
export async function loadCostLedger(db: Payload['db'], createdAtFrom?: string) {
  // Count articles independently of the log so zero-cost publications count once too.
  const published = sql`a.status = 'published' AND a.archived IS NOT TRUE AND a.pipeline_mode IS DISTINCT FROM 'mock'`
  const [period, lifetime] = await Promise.all([
    queryCosts(db, { createdAtFrom }),
    db.drizzle.execute<{
      workspace: string
      articles: string
      published: string
      published_count: number
      simulated_unpublished: string
      simulated_published: string
      archived: string
    }>(sql`
      SELECT
        coalesce(sum(c.cost_usd) FILTER (WHERE c.provider IS DISTINCT FROM 'mock' AND c.article_id IS NULL), 0) AS workspace,
        coalesce(sum(c.cost_usd) FILTER (WHERE c.provider IS DISTINCT FROM 'mock' AND c.article_id IS NOT NULL), 0) AS articles,
        (SELECT count(*)::int FROM ${db.tables.articles} a WHERE ${published}) AS published_count,
        coalesce(sum(c.cost_usd) FILTER (WHERE c.provider IS DISTINCT FROM 'mock' AND ${published}), 0) AS published,
        coalesce(sum(c.cost_usd) FILTER (WHERE c.provider IS DISTINCT FROM 'mock' AND a.archived IS TRUE), 0) AS archived,
        coalesce(sum(c.cost_usd) FILTER (WHERE c.provider='mock' AND a.status='published' AND a.archived IS NOT TRUE),0) AS simulated_published,
        coalesce(sum(c.cost_usd) FILTER (WHERE c.provider='mock' AND (a.status<>'published' OR a.archived IS TRUE)),0) AS simulated_unpublished
      FROM ${db.tables.cost_log} c
      LEFT JOIN ${db.tables.articles} a ON a.id = c.article_id
    `),
  ])
  const [all] = lifetime.rows
  return {
    ...period,
    workspaceSpend: Number(all.workspace),
    allTimeSpend: Number(all.articles),
    publishedCount: all.published_count,
    publishedSpend: Number(all.published),
    unpublishedSpend: Number(all.articles) - Number(all.published),
    archivedSpend: Number(all.archived ?? 0),
    simulatedUnpublished: Number(all.simulated_unpublished ?? 0),
    simulatedPublished: Number(all.simulated_published ?? 0),
  }
}

/** Only stage/model totals cross the database boundary, regardless of log size. */
async function queryCosts(db: Payload['db'], filter: ReportCostFilter) {
  const conditions = [sql`true`]
  if (filter.createdAtFrom !== undefined) {
    conditions.push(sql`created_at >= ${filter.createdAtFrom}::timestamptz`)
  }
  if (filter.pipelineRunId !== undefined) {
    conditions.push(sql`pipeline_run_id = ${filter.pipelineRunId}`)
  }
  const grouped = await db.drizzle.execute<
    CostGroup & { simulated: string; mock_calls: string }
  >(sql`
    SELECT stage, model, count(*) AS calls,
      coalesce(sum(cost_usd) FILTER (WHERE provider IS DISTINCT FROM 'mock'), 0) AS cost_usd,
      coalesce(sum(cost_usd) FILTER (WHERE provider='mock'), 0) AS simulated,
      count(*) FILTER (WHERE provider='mock') AS mock_calls,
      coalesce(sum(input_tokens), 0) AS input_tokens,
      coalesce(sum(output_tokens), 0) AS output_tokens
    FROM ${db.tables.cost_log}
    WHERE ${sql.join(conditions, sql` AND `)}
    GROUP BY stage, model
  `)

  return {
    ...summarizeCostGroups(grouped.rows),
    simulatedUsd: grouped.rows.reduce((sum, g) => sum + Number(g.simulated), 0),
    mockCalls: grouped.rows.reduce((sum, g) => sum + Number(g.mock_calls), 0),
  }
}

export const REPORT_PAGE_SIZE = 8

/** Aggregate queries require unrestricted read access to every underlying collection. */
export async function loadDashboard(
  req: PayloadRequest,
  from: string | undefined,
  failurePage: number,
  reviewPage: number,
) {
  const { payload, user } = req
  if (!user) throw new Forbidden(req.t)
  for (const slug of ['articles', 'cost-log', 'pipeline-runs', 'queue-activity'] as const) {
    if ((await executeAccess({ req }, payload.collections[slug].config.access.read)) !== true)
      throw new Forbidden(req.t)
  }
  const db = payload.db
  const period = from ? sql`created_at >= ${from}::timestamptz` : sql`true`
  const cards = (page: number, statuses: string[]) =>
    payload.find({
      collection: 'articles',
      select: {
        title: true,
        keyword: true,
        status: true,
        template: true,
        archived: true,
        qaResults: {
          structural: { passed: true, violations: true },
          factCheck: { passed: true, notes: true },
          qualitativeReview: { passed: true, notes: true, notTraitViolations: true },
          evidenceCheck: { passed: true, notes: true },
        },
        informationGain: { decision: true },
      },
      where: { and: [{ archived: { not_equals: true } }, { status: { in: statuses } }] },
      populate: { templates: { name: true } },
      depth: 1,
      sort: ['-updatedAt', '-id'],
      limit: REPORT_PAGE_SIZE,
      page,
      user,
      overrideAccess: false,
    })
  const [groups, failures, reviews, ledger, statuses, latest, activity, pending] =
    await Promise.all([
      db.drizzle
        .execute<ReportGroup>(sql`SELECT status,archived,information_gain_decision AS decision,
      qa_results_structural_passed AS structural,qa_results_fact_check_passed AS fact,
      CASE WHEN qa_results_qualitative_review_passed IS TRUE AND
        jsonb_typeof(qa_results_qualitative_review_not_trait_violations)='array' AND
        qa_results_qualitative_review_not_trait_violations <> '[]'::jsonb THEN false
        ELSE qa_results_qualitative_review_passed END AS qualitative,
      qa_results_evidence_check_passed AS evidence,count(*)::int AS n
      FROM articles GROUP BY 1,2,3,4,5,6,7`),
      cards(failurePage, ['needs_revision']),
      cards(reviewPage, ['needs_review', 'blocked']),
      loadCostLedger(db, from),
      db.drizzle.execute<{ status: string; n: number }>(
        sql`SELECT status,count(*)::int AS n FROM pipeline_runs WHERE ${period} GROUP BY status`,
      ),
      payload.find({
        collection: 'pipeline-runs',
        select: { runId: true, errorSummary: true, completedAt: true },
        where: {
          status: { equals: 'failed' },
          ...(from ? { createdAt: { greater_than_equal: from } } : {}),
        },
        sort: ['-createdAt', '-id'],
        depth: 0,
        limit: 5,
        pagination: false,
        user,
        overrideAccess: false,
      }),
      payload.find({
        collection: 'queue-activity',
        depth: 0,
        limit: 0,
        pagination: false,
        user,
        overrideAccess: false,
      }),
      // No job input, delivery URL, payload or error text crosses this boundary.
      db.drizzle.execute<{
        queue: string
        n: number
        running: number
        oldest: string | null
        failed: number
      }>(sql`
    SELECT queue,
      count(*) FILTER (WHERE processing IS NOT TRUE AND has_error IS NOT TRUE AND (wait_until IS NULL OR wait_until<=now()))::int AS n,
      count(*) FILTER (WHERE processing IS TRUE)::int AS running,
      min(created_at) FILTER (WHERE processing IS NOT TRUE AND has_error IS NOT TRUE AND (wait_until IS NULL OR wait_until<=now())) AS oldest,
      count(*) FILTER(WHERE has_error IS TRUE)::int AS failed
    FROM payload_jobs WHERE completed_at IS NULL AND queue IN ('content','scheduled','webhooks') GROUP BY queue`),
    ])
  const summary = summarizeReportArticles(
    [...failures.docs, ...reviews.docs].map((doc) => ({
      ...doc,
      qaResults: doc.qaResults,
      informationGain: doc.informationGain,
      title: doc.title ?? null,
      templateName: typeof doc.template === 'object' && doc.template ? doc.template.name : null,
    })),
    groups.rows,
  )
  const counts = new Map(statuses.rows.map((row) => [row.status, row.n]))
  const succeeded = counts.get('succeeded') ?? 0,
    failed = counts.get('failed') ?? 0
  const active = (counts.get('running') ?? 0) + (counts.get('queued') ?? 0)
  const runs = {
    succeeded,
    failed,
    active,
    total: succeeded + failed + active,
    recentFailures: latest.docs,
  }
  const health = queues.map((queue) => {
    const row = pending.rows.find((r) => r.queue === queue)
    const tasks = activity.docs.filter((t) => t.queue === queue)
    const success = tasks
      .map((t) => t.lastSuccessAt)
      .filter((v): v is string => !!v)
      .sort()
      .at(-1)
    const lastFailure = tasks
      .filter((t) => t.lastFailureAt)
      .sort((a, b) => String(b.lastFailureAt).localeCompare(String(a.lastFailureAt)))[0]
    return {
      queue,
      tasks: tasks.map(({ task, lastSuccessAt, lastFailureAt }) => ({
        task,
        lastSuccessAt,
        lastFailureAt,
      })),
      waiting: row?.n ?? 0,
      running: row?.running ?? 0,
      failed: row?.failed ?? 0,
      oldest: row?.oldest ? new Date(row.oldest).toISOString() : null,
      lastSuccess: success ?? null,
      lastFailure: lastFailure?.lastFailureAt ?? null,
      failedTask: lastFailure?.task ?? null,
    }
  })
  return { summary, runs, ledger, health }
}
export type Dashboard = Awaited<ReturnType<typeof loadDashboard>>
