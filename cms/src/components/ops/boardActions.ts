'use server'

import { revalidatePath } from 'next/cache'
import { optionalUser, requireUser } from '../../lib/requireUser'

import { activeRunIdForArticles } from '../../lib/activeRuns'
import { ActivePipelineRunError } from '../../lib/createPipelineRun'
import { errorMessage } from '../../lib/errorMessage'
import { loadWorkspaceSetup } from '../../lib/loadWorkspaceReadiness'
import { gateRunReadiness, queueRunForArticles } from '../../lib/queueRunForArticles'

import type { RunStatusDTO } from './boardTypes'
import { loadLatestRun } from './latestRun'

const BOARD_PATH = '/admin/ops/content'

export type BoardActionResult =
  | { ok: true; message: string; /** Set by the actions that queue a run. */ runId?: string }
  | { ok: false; error: string }

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/**
 * Advance the articles a person ticked on the board, and only those.
 *
 * This is the counterpart to `startContentRunAction`, which buys *new* topics
 * from Ahrefs before running anything. Both end up in `runPipeline`, but they
 * answer different questions: "find me work" versus "do this work". Keeping
 * them apart is the point — a board full of topics somebody chose deliberately
 * should never need a content-gap lookup to move.
 */
export async function runSelectedArticlesAction(input: {
  articleIds: number[]
  confirmLiveCost?: boolean
}): Promise<BoardActionResult> {
  try {
    const { payload, user } = await requireUser('Sign in to manage the content list.')
    const ids = [...new Set(input.articleIds)].filter((id) => Number.isFinite(id) && id > 0)
    if (ids.length === 0) return { ok: false, error: 'Pick at least one article to run.' }

    const setup = await loadWorkspaceSetup(payload)
    const { readiness } = setup
    const notReady = gateRunReadiness(readiness, input.confirmLiveCost)
    if (notReady) return { ok: false, error: notReady }

    const { docs } = await payload.find({
      collection: 'articles',
      where: { id: { in: ids } },
      pagination: false,
      limit: ids.length,
      depth: 0,
      user,
      overrideAccess: false,
      // Exactly what `queueRunForArticles` reads from each article; keep the two
      // in step. The rest of an article (research, draft, scorecards) is large.
      select: { status: true, archived: true, template: true, pipelineMode: true },
    })
    if (docs.length !== ids.length) return { ok: false, error: 'Those articles no longer exist.' }
    const { runId } = await queueRunForArticles(payload, user, docs, readiness)
    return {
      ok: true,
      message: `Started a run for ${plural(docs.length, 'article')}. Progress shows in the run bar.`,
      runId,
    }
  } catch (error) {
    if (error instanceof ActivePipelineRunError) {
      return { ok: false, error: `${error.message} Wait for it to finish before starting another.` }
    }
    return { ok: false, error: errorMessage(error, 'Could not start that run.') }
  }
}

/**
 * Take chosen topics off the board before anything has been spent on them.
 *
 * Archives rather than deletes. A hard delete is not available: `article-audit`
 * rows are append-only (`beforeDelete` throws) and their `article_id` is NOT
 * NULL behind an ON DELETE SET NULL foreign key, so Postgres refuses to remove
 * an article while any audit row points at it — which every article has from
 * the moment it is created. Archiving keeps that record of what was chosen and
 * dropped, and `runPipeline` skips archived articles, so the practical effect
 * is the one asked for: it leaves the board and never runs.
 *
 * Deliberately limited to `topic_selected`. Past that point an article has
 * research, a draft and cost behind it, and setting that aside is a different
 * decision than un-picking a topic — it belongs on the article's own page.
 */
export async function removeTopicsAction(articleIds: number[]): Promise<BoardActionResult> {
  try {
    const { payload, user } = await requireUser('Sign in to manage the content list.')
    const ids = [...new Set(articleIds)].filter((id) => Number.isFinite(id) && id > 0)
    if (ids.length === 0) return { ok: false, error: 'Pick at least one topic to remove.' }

    const { docs } = await payload.find({
      collection: 'articles',
      where: { id: { in: ids } },
      pagination: false,
      limit: ids.length,
      depth: 0,
      user,
      overrideAccess: false,
      select: { status: true, keyword: true },
    })
    const started = docs.filter((doc) => doc.status !== 'topic_selected')
    if (started.length > 0) {
      return {
        ok: false,
        error: `${plural(started.length, 'article')} has already been worked on and cannot be removed here. Only topics that have not started are removable.`,
      }
    }
    if (docs.length !== ids.length) return { ok: false, error: 'Those topics no longer exist.' }
    // Same refusal as `archiveArticleAction`: a topic is in a run from the
    // moment it is created, and an archived article refuses the status write
    // research finishes with, so the research would be paid for and discarded.
    if (
      await activeRunIdForArticles(
        payload,
        user,
        docs.map((doc) => doc.id),
      )
    ) {
      return {
        ok: false,
        error: `${docs.length === 1 ? 'This topic is' : 'One of these topics is'} in an active run. Wait for the run to finish before removing ${docs.length === 1 ? 'it' : 'them'}.`,
      }
    }

    for (const doc of docs) {
      await payload.update({
        collection: 'articles',
        id: doc.id,
        depth: 0,
        data: { archived: true },
        user,
        overrideAccess: false,
        context: {
          articleAudit: {
            actor: typeof user.email === 'string' ? user.email : String(user.id),
            actorType: 'user' as const,
            event: 'topic_removed_from_board',
            summary: 'Topic archived before any work was done on it',
            details: { keyword: doc.keyword },
          },
        },
      })
    }

    revalidatePath(BOARD_PATH)
    // New content, not the retired `/admin/ops/topics`: the discovery panel
    // there marks a keyword taken or removed, and archiving changes which.
    revalidatePath('/admin/ops/new')
    return {
      ok: true,
      message: `Removed ${plural(docs.length, 'topic')} from the content list. ${docs.length === 1 ? 'It is' : 'They are'} archived, not deleted — still in Article records if you want ${docs.length === 1 ? 'it' : 'them'} back.`,
    }
  } catch (error) {
    return { ok: false, error: errorMessage(error, 'Could not remove those topics.') }
  }
}

/**
 * The run the status bar should follow; see `loadLatestRun`. Polled from the
 * client on every admin page, so it stays deliberately small.
 */
export async function latestRunAction(): Promise<RunStatusDTO | null> {
  try {
    // The run bar is mounted on every admin route, the login page included,
    // and polls this. Signed out there is simply no run to show.
    const { payload, user } = await optionalUser()
    if (!user) return null
    return await loadLatestRun(payload, user)
  } catch (error) {
    // The cause, not a house-brand sentence: this is polled from every admin
    // page, and "could not load run status" on its own has sent people looking
    // at the pipeline when the answer was a closed database connection.
    throw new Error(`Could not load run status: ${errorMessage(error, 'unknown error')}`)
  }
}
