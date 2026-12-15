import type { Payload, PayloadRequest, TypedUser } from 'payload'
import type { PipelineRun } from '../payload-types'

/**
 * Which articles a pipeline run is actually carrying right now.
 *
 * "Datum is working on this" is a claim about a `pipeline-runs` row, not about
 * the article's status: a status like `researched` only means a run *would*
 * pick the piece up. Both screens that make that claim — the content list and
 * the article review page — resolve it here so they cannot disagree, and so
 * "active" has one definition.
 */

/** A run that has not settled: the job is waiting or executing. */
export const ACTIVE_RUN_STATUSES = ['queued', 'running'] as const

/** The board needs every active run for membership. Only the live bar caps its preview. */
export async function loadActiveRuns(payload: Payload, user: TypedUser | null, limit = 0) {
  const { docs } = await payload.find({
    collection: 'pipeline-runs',
    where: { status: { in: [...ACTIVE_RUN_STATUSES] } },
    select: {
      runId: true,
      status: true,
      mode: true,
      startedAt: true,
      createdAt: true,
      articles: true,
    },
    sort: 'createdAt',
    pagination: false,
    limit,
    depth: 0,
    user: user ?? undefined,
    overrideAccess: false,
  })
  return docs
}

/** Payload relationships may be ids or populated documents. */
export function activeRunArticleIds(runs: Pick<PipelineRun, 'articles'>[]): Set<number> {
  const ids = new Set<number>()
  for (const run of runs) {
    if (!Array.isArray(run.articles)) continue
    for (const article of run.articles) {
      const id = typeof article === 'number' ? article : article?.id
      if (typeof id === 'number') ids.add(id)
    }
  }
  return ids
}

/**
 * The id of an active run that lists any of these articles, or null.
 *
 * What `queueRunForArticles` asks before queueing: the UI hides its run
 * controls on the same fact (`activeRunIncludesArticle`), and this is the
 * refusal behind it for a stale page or a direct call. Creation also passes
 * its locked transaction request so this check and the insert are atomic.
 */
export async function activeRunIdForArticles(
  payload: Payload,
  user: TypedUser | null,
  articleIds: number[],
  req?: PayloadRequest,
): Promise<string | null> {
  const { docs } = await payload.find({
    collection: 'pipeline-runs',
    where: {
      and: [{ status: { in: [...ACTIVE_RUN_STATUSES] } }, { articles: { in: articleIds } }],
    },
    req,
    select: { runId: true },
    pagination: false,
    limit: 1,
    depth: 0,
    user: user ?? undefined,
    overrideAccess: false,
  })
  return docs[0]?.runId ?? null
}

/**
 * Whether an active run lists this one article.
 *
 * A count rather than loading all active runs: the review page asks
 * about a single article, and pushing the predicate into the query keeps it
 * O(1) rows however many runs the workspace has accumulated.
 */
export async function activeRunIncludesArticle(
  payload: Payload,
  user: TypedUser | null,
  articleId: number,
): Promise<boolean> {
  const { totalDocs } = await payload.count({
    collection: 'pipeline-runs',
    where: {
      and: [{ status: { in: [...ACTIVE_RUN_STATUSES] } }, { articles: { in: [articleId] } }],
    },
    user: user ?? undefined,
    overrideAccess: false,
  })
  return totalDocs > 0
}
