'use server'

import { sql } from '@payloadcms/db-postgres'
import { revalidatePath } from 'next/cache'
import { errorMessage } from '../../lib/errorMessage'
import { requireUser } from '../../lib/requireUser'

import { activeRunIdForArticles } from '../../lib/activeRuns'
import { CLEARED_INFORMATION_GAIN } from '../../lib/articleReviewGate'
import { ArticleInActiveRunError } from '../../lib/createPipelineRun'
import { withPayloadTransaction, type PayloadTransaction } from '../../lib/payloadTransaction'
import {
  type IcpOption,
  loadActiveAudienceOptions,
  loadWorkspaceSetup,
} from '../../lib/loadWorkspaceReadiness'
import { gateRunReadiness, queueRunForArticles } from '../../lib/queueRunForArticles'
import { checkStageMode, runModeFromEnv, type RunMode } from '../../lib/runMode'
import { CLEARED_SCHEDULE, NULL_QA_RESULTS } from '../../lib/articleReset'

export type BriefActionResult =
  | {
      ok: true
      message: string
      /** Set when approving queued a run. */
      runId?: string
      /** What was stored: sections without a heading are gone, a swapped audience has its new line. */
      saved?: BriefEdits
      /** Sections the save left out for having no heading. */
      dropped?: number
      /** The article's `updatedAt` after the save. */
      updatedAt?: string
    }
  | { ok: false; error: string }

/** What the editor may change. Everything else on the brief is research output. */
export interface BriefEdits {
  angle: string
  audience: string
  sections: { heading: string; notes: string; source: 'template' | 'research' | 'editor' }[]
  notes: string
  /** The audience this piece is for; null leaves whatever the article already points at. */
  icpId: number | null
}

const actorOf = (user: { email?: string | null; id: number | string }) =>
  typeof user.email === 'string' && user.email ? user.email : String(user.id)

function revalidate(articleId: number) {
  // The piece itself and the board it sits on. There is no `/admin/ops/articles`
  // list any more — the content board replaced it — so revalidating that path
  // only ever refreshed a route that redirects.
  revalidatePath(`/admin/ops/articles/${articleId}`)
  revalidatePath('/admin/ops/content')
}

const cleanEdits = (edits: BriefEdits) => ({
  angle: edits.angle.trim(),
  audience: edits.audience.trim(),
  notes: edits.notes.trim(),
  sections: edits.sections
    .map((s) => ({ heading: s.heading.trim(), notes: s.notes.trim(), source: s.source }))
    .filter((s) => s.heading.length > 0),
})

const icpIdOf = (value: unknown): number | null => {
  if (typeof value === 'number') return value
  if (value && typeof value === 'object' && 'id' in value) {
    const id = (value as { id: unknown }).id
    if (typeof id === 'number') return id
  }
  return null
}

/**
 * Switching the audience rewrites the audience line — but only when nobody has
 * touched it.
 *
 * The line is derived from the ICP, so leaving the old one in place after a
 * switch would tell the writer to aim at the audience the editor just rejected.
 * An edited line is the editor's own words about this piece, though, and
 * silently replacing those is worse than a stale default. So the swap happens
 * only when the stored text is still exactly what the previous ICP derives.
 */
function resolveAudience(
  edits: ReturnType<typeof cleanEdits>,
  previousIcpId: number | null,
  nextIcpId: number | null,
  icps: IcpOption[],
): string {
  if (nextIcpId === previousIcpId) return edits.audience
  const previousLine = icps.find((icp) => icp.id === previousIcpId)?.audienceLine ?? ''
  const nextLine = icps.find((icp) => icp.id === nextIcpId)?.audienceLine ?? ''
  const untouched = edits.audience === previousLine || edits.audience === ''
  return untouched && nextLine ? nextLine : edits.audience
}

const BRIEF_CHANGED_ELSEWHERE =
  'Someone else saved this brief since you opened it. Reload to see their changes.'

/** Serialize saves and approvals before reading the version either one replaces. */
async function readLockedBrief(
  { db, req }: PayloadTransaction,
  articleId: number,
  mode: RunMode,
  loadedUpdatedAt?: string | null,
) {
  await db.execute(sql`SELECT id FROM articles WHERE id = ${articleId} FOR NO KEY UPDATE`)
  const article = await req.payload.findByID({
    collection: 'articles',
    id: articleId,
    req,
    overrideAccess: false,
    depth: 0,
    select: {
      status: true,
      archived: true,
      pipelineMode: true,
      template: true,
      brief: true,
      icp: true,
      updatedAt: true,
    },
  })
  if (article.archived) throw new Error('Unarchive this piece before editing its brief.')
  if (article.status !== 'brief_review') {
    throw new Error('This brief has already been approved or the piece has moved on.')
  }
  checkStageMode(article.pipelineMode, mode, 'generate')
  if (loadedUpdatedAt && Date.parse(article.updatedAt) !== Date.parse(loadedUpdatedAt)) {
    throw new Error(BRIEF_CHANGED_ELSEWHERE)
  }
  return article
}

/** Use the same editing rules when saving a draft and when approving it in one step. */
function applyEdits(
  article: Awaited<ReturnType<typeof readLockedBrief>>,
  edits: BriefEdits,
  icps: IcpOption[],
) {
  const next = cleanEdits(edits)
  const previousIcpId = icpIdOf(article.icp)
  const nextIcpId = edits.icpId ?? previousIcpId
  next.audience = resolveAudience(next, previousIcpId, nextIcpId, icps)
  return {
    saved: { ...next, icpId: nextIcpId },
    data: {
      brief: { ...(article.brief ?? {}), ...next },
      ...(nextIcpId !== previousIcpId ? { icp: nextIcpId } : {}),
    },
  }
}

export async function saveBriefAction(
  articleId: number,
  edits: BriefEdits,
  loadedUpdatedAt: string | null,
): Promise<BriefActionResult> {
  try {
    const { payload, user } = await requireUser('Sign in to work on a brief.')
    const icps = edits.icpId == null ? [] : await loadActiveAudienceOptions(payload, user)
    const { saved, updatedAt } = await withPayloadTransaction(payload, user, async (tx) => {
      const article = await readLockedBrief(
        tx,
        articleId,
        runModeFromEnv(process.env),
        loadedUpdatedAt,
      )
      const { saved, data } = applyEdits(article, edits, icps)
      const updated = await payload.update({
        collection: 'articles',
        id: articleId,
        data,
        req: tx.req,
        depth: 0,
        user,
        overrideAccess: false,
        context: {
          articleAudit: {
            actor: actorOf(user),
            actorType: 'user' as const,
            event: 'brief_edited',
            summary: 'Brief edited before approval',
            details: {
              sections: saved.sections.length,
              hasNotes: saved.notes.length > 0,
              ...(data.icp !== undefined ? { icp: data.icp } : {}),
            },
          },
        },
      })
      return { saved, updatedAt: updated.updatedAt }
    })
    revalidate(articleId)
    const dropped = edits.sections.length - saved.sections.length
    return {
      ok: true,
      message: dropped
        ? `Brief saved · ${dropped} section${dropped === 1 ? '' : 's'} with no heading removed`
        : 'Brief saved.',
      saved,
      dropped,
      updatedAt,
    }
  } catch (e) {
    return { ok: false, error: errorMessage(e, 'Could not save the brief.') }
  }
}

/** Commit the approved brief, its audit event, the run and the job together. */
export async function approveBriefAction(
  articleId: number,
  edits?: BriefEdits,
  options?: { confirmLiveCost?: boolean; loadedUpdatedAt?: string | null },
): Promise<BriefActionResult> {
  try {
    const { payload, user } = await requireUser('Sign in to work on a brief.')
    const { readiness, icps } = await loadWorkspaceSetup(payload)
    const refusal = gateRunReadiness(readiness, options?.confirmLiveCost)
    if (refusal) return { ok: false, error: refusal }

    const { runId } = await withPayloadTransaction(payload, user, async (tx) => {
      const article = await readLockedBrief(tx, articleId, readiness.mode, options?.loadedUpdatedAt)
      if (!article.template) throw new Error('Assign a template before approving the brief.')
      const data = edits ? applyEdits(article, edits, icps).data : { brief: article.brief }
      const brief = {
        ...data.brief,
        approvedAt: new Date().toISOString(),
        approvedBy: actorOf(user),
      }
      const approved = await payload.update({
        collection: 'articles',
        id: articleId,
        data: { ...data, status: 'researched', brief },
        req: tx.req,
        depth: 0,
        user,
        overrideAccess: false,
        context: {
          articleAudit: {
            actor: actorOf(user),
            actorType: 'user' as const,
            event: 'brief_approved',
            summary: 'Brief approved and writing queued',
            details: {
              sections: data.brief?.sections?.length ?? 0,
              hasNotes: Boolean(data.brief?.notes),
            },
          },
        },
      })
      return queueRunForArticles(payload, user, [approved], readiness, tx)
    })

    revalidate(articleId)
    revalidatePath('/admin')
    return { ok: true, message: 'Brief approved. Writing is queued.', runId }
  } catch (e) {
    if (e instanceof ArticleInActiveRunError) {
      return {
        ok: false,
        error: 'Research is still finishing. Approve the brief again when the run finishes.',
      }
    }
    return { ok: false, error: errorMessage(e, 'Could not approve the brief.') }
  }
}

/** Where a draft can be sent back to its brief from: a reviewer is already the one acting. */
const REVISITABLE_STATUSES = ['needs_revision', 'needs_review', 'blocked'] as const

/**
 * Send a piece back to its brief. For when the draft is wrong because the
 * *angle* was wrong — rewriting against the same brief would repeat it.
 *
 * Only from the three statuses that wait on a reviewer, and never while a run
 * is carrying the piece (it would write over the reopened brief). The draft is
 * going to be rewritten after the brief is approved, so everything that
 * described it goes too: the schedule, the regeneration notes, the QA
 * verdicts and the information-gain decision. `informationGain` is an
 * access-guarded group, hence `overrideAccess: true` — the same fixed all-null
 * payload `actions.ts` writes, and the status gates still run.
 */
export async function revisitBriefAction(articleId: number): Promise<BriefActionResult> {
  try {
    const { payload, user } = await requireUser('Sign in to work on a brief.')
    const article = await payload.findByID({
      collection: 'articles',
      id: articleId,
      depth: 0,
      select: { status: true, brief: true },
    })
    if (article.status === 'brief_review') return { ok: true, message: 'Already at the brief.' }
    if (article.status === 'topic_selected') {
      return { ok: false, error: 'Research has not run yet, so there is no brief to revisit.' }
    }
    if (article.status === 'published') {
      return { ok: false, error: 'A published piece cannot go back to its brief.' }
    }
    if (!(REVISITABLE_STATUSES as readonly string[]).includes(article.status)) {
      return {
        ok: false,
        error: 'Only a draft that is waiting for a reviewer can go back to its brief.',
      }
    }
    if (await activeRunIdForArticles(payload, user, [articleId])) {
      return {
        ok: false,
        error:
          'This article is in an active run. Wait for the run to finish before revisiting its brief.',
      }
    }
    await payload.update({
      collection: 'articles',
      id: articleId,
      data: {
        status: 'brief_review',
        brief: { ...(article.brief ?? {}), approvedAt: null, approvedBy: null },
        revisionNotes: null,
        qaResults: NULL_QA_RESULTS,
        informationGain: CLEARED_INFORMATION_GAIN,
        ...CLEARED_SCHEDULE,
      },
      user,
      overrideAccess: true,
      context: {
        articleAudit: {
          actor: actorOf(user),
          actorType: 'user' as const,
          event: 'brief_reopened',
          summary: `Sent back to the brief from ${article.status}`,
          // What a revisit clears, so the trail says the schedule and the
          // old verdicts went with it.
          details: {
            from: article.status,
            publishAt: null,
            revisionNotes: null,
            qaResults: null,
            informationGain: null,
          },
        },
      },
    })
    revalidate(articleId)
    return { ok: true, message: 'Back at the brief. Edit it and approve to write again.' }
  } catch (e) {
    return { ok: false, error: errorMessage(e, 'Could not reopen the brief.') }
  }
}
