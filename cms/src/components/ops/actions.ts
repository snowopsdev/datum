'use server'

import { revalidatePath } from 'next/cache'
import { requireUser } from '../../lib/requireUser'

import { sql } from '@payloadcms/db-postgres'
import { runModeFromEnv } from '@/lib/runMode'
import { withRunCreationLock } from '@/lib/createPipelineRun'
import { withPayloadTransaction } from '@/lib/payloadTransaction'
import { activeRunIncludesArticle, activeRunIdForArticles } from '@/lib/activeRuns'
import { CLEARED_INFORMATION_GAIN, OVERRIDABLE_STATUSES } from '@/lib/articleReviewGate'
import { errorMessage } from '@/lib/errorMessage'
import { loadWorkspaceSetup } from '@/lib/loadWorkspaceReadiness'
import { gateRunReadiness, queueRunForArticles } from '@/lib/queueRunForArticles'
import { revalidatePublishedArticle } from '@/lib/revalidatePublishedArticle'
import type { Article } from '@/payload-types'

import { attempt, type ActionResult } from './actionResult'
import { CLEARED_SCHEDULE, NULL_QA_RESULTS } from '../../lib/articleReset'
import { buildRegenerateRevisionNotes, type ArticleStatus } from './articleStatus'
import { isSendBackReasonCode, type SendBackReasonCode } from './sendBackReasons'

/**
 * Nulls every `informationGain` key. The group has `access.update: () =>
 * false` (see `Articles.ts`) so the scoring stage's own write — the Local
 * API's default `overrideAccess: true` — is the only caller that can ever set
 * a decision; an ordinary `overrideAccess: false` update, like every other
 * action in this file, is refused for that group even when clearing it back
 * to null. `resetToDraftedAction`, `regenerateArticleAction`, and
 * `sendBackAction` all send an article back to be reworked (or, for
 * `sendBackAction`, back for revision on editorial grounds even when
 * information-gain passed it), and a stale decision left on it would make the
 * board show a scored verdict for a draft nobody has scored — or reworked —
 * since. All three calls pass `overrideAccess: true`, and only to reach this
 * same fixed, all-null payload. `gateVerifiedStatus`/`gateReviewOverride` are
 * `beforeChange` hooks, not access checks, so they still run and still guard
 * `status` even with `overrideAccess: true`.
 *
 * The shape itself lives in `articleReviewGate.ts` because
 * `invalidateStaleInformationGain` clears the group to exactly the same nulls
 * when a content edit invalidates a decision; two hand-maintained copies would
 * drift the first time the group gains a field.
 */
const NULL_INFORMATION_GAIN = CLEARED_INFORMATION_GAIN

/**
 * Statuses where no brief has been approved, so there is no draft to redo.
 *
 * Reset writes `drafted` and regenerate writes `researched`. From either of
 * these statuses (a stale page, a direct call) that would start the writing
 * without the brief ever being approved, the one transition only approval may
 * make. Every later status has an approved brief behind it and keeps working.
 */
const NO_APPROVED_BRIEF: readonly ArticleStatus[] = ['topic_selected', 'brief_review']

const noApprovedBrief = (verb: string) =>
  `This article has no approved brief yet, so it cannot be ${verb}. Approve the brief first.`

/**
 * Reset also has nothing to act on at `researched`: the brief is approved but
 * no draft exists yet, so writing `drafted` would queue QA over an empty body.
 * Regenerate is fine there (it writes `researched`), which is why this is not
 * part of `NO_APPROVED_BRIEF`.
 */
const NOT_DRAFTED_YET = 'researched' satisfies ArticleStatus

async function requireDraftToReset(
  payload: Awaited<ReturnType<typeof requireUser>>['payload'],
  user: Awaited<ReturnType<typeof requireUser>>['user'],
  articleId: number,
): Promise<void> {
  const { status } = await payload.findByID({
    collection: 'articles',
    id: articleId,
    depth: 0,
    select: { status: true },
    overrideAccess: false,
    user,
  })
  if (NO_APPROVED_BRIEF.includes(status)) throw new Error(noApprovedBrief('reset'))
  if (status === NOT_DRAFTED_YET) {
    throw new Error(
      'This article has not been drafted yet, so there is nothing to reset. Run the next stage to write it.',
    )
  }
}

function revalidateOps(articleId?: number | string) {
  // No `/admin/ops/articles` list any more — the content board replaced it, so
  // revalidating that path only ever refreshed a route that redirects.
  revalidatePath('/admin/ops/content')
  revalidatePath('/admin/ops/reports')
  if (articleId != null) {
    revalidatePath(`/admin/ops/articles/${articleId}`)
  }
}

function auditContext(
  user: { email?: string | null; id: number | string },
  event: string,
  summary: string,
  details?: Record<string, unknown>,
) {
  return {
    articleAudit: {
      actor: typeof user.email === 'string' ? user.email : String(user.id),
      actorType: 'user' as const,
      event,
      summary,
      details,
    },
  }
}

/**
 * What a reviewer action did about the run that has to follow it.
 *
 * `queued: false` is a normal outcome, not a failure: the article has been
 * updated either way, and `reason` says what stopped the run so the page can
 * show it instead of leaving the reviewer to wonder why nothing is moving.
 */
export type QueuedRunResult = { queued: boolean; runId?: string; reason?: string }

/**
 * What an article became.
 *
 * Approve and publish used to end in a redirect to the board, so the page that
 * asked never needed an answer. The reviewer now stays on the article and the
 * page re-renders in place, which means the panel they see next is chosen from
 * the status the write actually landed — not from the one the button was
 * named after, which a `beforeChange` gate is free to have overridden.
 */
export type StatusResult = { status: ArticleStatus }

/**
 * Publishing also says where the piece went, so the notice can link to it. The
 * address is `/articles/${slug || id}` — the same rule `findPublishedArticle`
 * resolves with — and `slug` is null when the piece has none.
 */
export type PublishResult = StatusResult & { slug: string | null }

/**
 * `queueRun: false` for a caller that will start the run itself (or wants none
 * at all); `confirmLiveCost` for one that has told the reviewer what a live run
 * costs and had them agree. Neither is needed in the ordinary mock-mode case.
 */
export type ReviewActionOptions = { queueRun?: boolean; confirmLiveCost?: boolean }

/**
 * Send an article that has just been reworked straight back into the pipeline.
 *
 * Resetting a draft or asking for a regeneration used to leave the article
 * sitting in a runnable status with nothing running: the reviewer had to go
 * back to the board, find it, tick it and press Run. This closes that gap, and
 * deliberately reuses `queueRunForArticles` so a run queued from an article
 * page is the same run, with the same refusals, as one queued from the board.
 *
 * The readiness gate is `gateRunReadiness`, the same one the board asks, so a
 * reviewer and an operator are told the same thing about the same workspace.
 * Every refusal comes back as `reason`; nothing here throws, because the
 * update it follows has already succeeded and reporting the whole action as
 * failed would be a lie about the part that worked.
 */
async function queueRunAfterRework(
  payload: Awaited<ReturnType<typeof requireUser>>['payload'],
  user: Awaited<ReturnType<typeof requireUser>>['user'],
  article: Article,
  options?: ReviewActionOptions,
): Promise<QueuedRunResult> {
  if (options?.queueRun === false) return { queued: false }

  try {
    const { readiness } = await loadWorkspaceSetup(payload)
    const notReady = gateRunReadiness(readiness, options?.confirmLiveCost)
    if (notReady) return { queued: false, reason: notReady }

    const { runId } = await queueRunForArticles(payload, user, [article], readiness)
    return { queued: true, runId }
  } catch (error) {
    return { queued: false, reason: errorMessage(error, 'Could not start a run for this article.') }
  }
}

/** A `maxDepth: 0` relationship is an id, but a populated row may still arrive. */
function relationshipId(value: unknown): number | null {
  if (typeof value === 'number') return value
  if (value && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'number') {
    return (value as { id: number }).id
  }
  return null
}

/**
 * The information-gain run the article's *current* decision came from, or null
 * when it carries none.
 *
 * Resolved through `informationGain.run` rather than by taking the newest row
 * for the article, because the two diverge exactly when it matters. Every
 * send-back action nulls `informationGain`, and `invalidateStaleInformationGain`
 * nulls it again whenever scored content is edited, so an article without a
 * pointer has no live verdict — while its newest run row still sits there
 * describing a draft that has since been thrown away. Reading that row would
 * make the next regeneration chase a problem the current draft may not even
 * have, in preference to the QA failures it actually does have.
 *
 * `find` rather than `findByID` so a run row deleted since it was linked is a
 * missing verdict rather than a 404 in the reviewer's face.
 */
async function currentInformationGainRun(
  payload: Awaited<ReturnType<typeof requireUser>>['payload'],
  article: { informationGain?: { run?: unknown } | null },
  user: Awaited<ReturnType<typeof requireUser>>['user'],
) {
  const runId = relationshipId(article.informationGain?.run)
  if (runId === null) return null
  const { docs } = await payload.find({
    collection: 'information-gain-runs',
    where: { id: { equals: runId } },
    limit: 1,
    pagination: false,
    depth: 0,
    // The callers read the id and the reasons; the claims and evidence a run
    // carries are the bulk of the row.
    select: { reasons: true },
    overrideAccess: false,
    user,
  })
  return docs[0] ?? null
}

/**
 * Every action below answers `{ ok: true, ... } | { ok: false, error }` (see
 * `actionResult.ts`): a thrown server-action error is redacted in a production
 * build, and the refusals here — a gate's explanation, an active run, a missing
 * justification — are exactly what the reviewer has to read.
 */
export async function assignTemplateAction(
  articleId: number,
  templateId: number,
): Promise<ActionResult> {
  return attempt('Could not assign the template.', async () => {
    const { payload, user } = await requireUser('Unauthorized')
    await payload.update({
      collection: 'articles',
      id: articleId,
      data: { template: templateId },
      context: auditContext(user, 'template_assigned', 'Template assigned', { templateId }),
      user,
      overrideAccess: false,
    })
    revalidateOps(articleId)
    return {}
  })
}

export async function resetToDraftedAction(
  articleId: number,
  reviewNotes?: string,
  options?: ReviewActionOptions,
): Promise<ActionResult<QueuedRunResult>> {
  return attempt('Could not reset the article.', async () => {
    const { payload, user } = await requireUser('Unauthorized')
    await requireDraftToReset(payload, user, articleId)
    const updated = await payload.update({
      collection: 'articles',
      id: articleId,
      data: {
        status: 'drafted' satisfies ArticleStatus,
        reviewNotes: reviewNotes?.trim() || null,
        reviewedBy: typeof user.email === 'string' ? user.email : String(user.id),
        qaResults: NULL_QA_RESULTS,
        informationGain: NULL_INFORMATION_GAIN,
        ...CLEARED_SCHEDULE,
      },
      context: auditContext(user, 'revision_reset', 'Article reset to drafted', {
        reviewNotes: reviewNotes?.trim() || null,
        ...CLEARED_SCHEDULE,
      }),
      user,
      // See NULL_INFORMATION_GAIN above — required to clear the informationGain group.
      overrideAccess: true,
    })
    revalidateOps(articleId)
    return queueRunAfterRework(payload, user, updated, options)
  })
}

export async function approveArticleAction(
  articleId: number,
  reviewNotes?: string,
): Promise<ActionResult<StatusResult>> {
  return attempt('Could not approve the article.', async () => {
    const { payload, user } = await requireUser('Unauthorized')
    const approved = await payload.update({
      collection: 'articles',
      id: articleId,
      data: {
        status: 'approved' satisfies ArticleStatus,
        reviewNotes: reviewNotes?.trim() || null,
        reviewedBy: typeof user.email === 'string' ? user.email : String(user.id),
      },
      context: auditContext(user, 'article_approved', 'Article approved', {
        reviewNotes: reviewNotes?.trim() || null,
      }),
      user,
      overrideAccess: false,
    })
    revalidateOps(articleId)
    return { status: approved.status }
  })
}

export async function publishArticleAction(
  articleId: number,
  reviewNotes?: string,
): Promise<ActionResult<PublishResult>> {
  return attempt('Could not publish the article.', async () => {
    const { payload, user } = await requireUser('Unauthorized')
    const published = await payload.update({
      collection: 'articles',
      id: articleId,
      data: {
        status: 'published' satisfies ArticleStatus,
        publishedAt: new Date().toISOString(),
        reviewNotes: reviewNotes?.trim() || null,
        reviewedBy: typeof user.email === 'string' ? user.email : String(user.id),
      },
      context: auditContext(user, 'article_published', 'Article published', {
        reviewNotes: reviewNotes?.trim() || null,
      }),
      user,
      overrideAccess: false,
    })
    revalidatePublishedArticle(published)
    revalidateOps(articleId)
    return { status: published.status, slug: published.slug ?? null }
  })
}

/**
 * Parks an approved article for the `publish-due` job (`jobs/publishDue.ts`)
 * to publish when the time arrives.
 *
 * Two refusals, both about not letting the page display a promise nothing will
 * keep. A date in the past would sit there reading "Scheduled for…" while the
 * job — which selects on `publishAt <= now` — published it on its very next
 * tick, five minutes later, with no scheduling having meaningfully happened.
 * And the job only ever picks up `approved`, so a date written onto any other
 * status can never fire, which makes writing one there the UI lying about what
 * it just arranged.
 *
 * The mirror of that second refusal is `CLEARED_SCHEDULE` below: a date is
 * never *set* outside `approved`, and never *survives* leaving it either.
 *
 * The stored value is normalised to an ISO instant. The `datetime-local`
 * control that feeds this has no zone of its own, so the page reads and writes
 * it as UTC and sends an explicit `Z` — the same zone every other timestamp on
 * that page is shown in, rather than a zone the reviewer has to infer.
 */
export async function scheduleArticleAction(
  articleId: number,
  publishAt: string,
): Promise<ActionResult<{ publishAt: string }>> {
  return attempt('Could not schedule the article.', async () => {
    const { payload, user } = await requireUser('Unauthorized')
    const when = new Date(publishAt)
    if (Number.isNaN(when.getTime())) {
      throw new Error('Pick a date and time to schedule this article.')
    }
    if (when.getTime() <= Date.now()) {
      throw new Error('Pick a time in the future to schedule this article.')
    }
    const article = await payload.findByID({
      collection: 'articles',
      id: articleId,
      depth: 0,
      select: { status: true },
      overrideAccess: false,
      user,
    })
    if (article.status !== 'approved') {
      throw new Error('Only an approved article can be scheduled. Approve it first.')
    }
    const iso = when.toISOString()
    await payload.update({
      collection: 'articles',
      id: articleId,
      data: { publishAt: iso },
      context: auditContext(user, 'publish_scheduled', 'Publish scheduled', { publishAt: iso }),
      user,
      overrideAccess: false,
    })
    revalidateOps(articleId)
    return { publishAt: iso }
  })
}

/**
 * Takes the date back off, leaving the article approved and unpublished.
 *
 * Answers with the date it took off so the page can offer Undo: the inverse is
 * `scheduleArticleAction` with that instant, and nothing else remembers it.
 */
export async function unscheduleArticleAction(
  articleId: number,
): Promise<ActionResult<{ previousPublishAt: string | null }>> {
  return attempt('Could not clear the schedule.', async () => {
    const { payload, user } = await requireUser('Unauthorized')
    const before = await payload.findByID({
      collection: 'articles',
      id: articleId,
      depth: 0,
      select: { publishAt: true },
      overrideAccess: false,
      user,
    })
    await payload.update({
      collection: 'articles',
      id: articleId,
      data: { publishAt: null },
      context: auditContext(user, 'publish_unscheduled', 'Publish schedule cleared'),
      user,
      overrideAccess: false,
    })
    revalidateOps(articleId)
    return { previousPublishAt: before?.publishAt ?? null }
  })
}

/**
 * Takes a piece off the content list without destroying it — see the `archived`
 * field on `Articles.ts` for why a hard delete is not on offer.
 *
 * Refused while a `queued`/`running` run lists the article, through the same
 * `activeRunIncludesArticle` the review page and the content list resolve
 * "Datum is working on this" with. A run mid-flight writes a status, a body
 * and cost rows onto an article the reviewer has just declared dead, and the
 * pipeline's own skip (`archived` articles are passed over at selection) does
 * not help a run that already picked this one up. Nothing is written when it
 * refuses, so there is no half of the action to be honest about.
 *
 * Archiving a *published* piece also withdraws it from the public site
 * (`findPublishedArticle` and the home list skip archived rows), so the cached
 * page is purged here: ISR would otherwise keep serving it for up to five
 * minutes. `unarchiveArticleAction` purges it again on the way back.
 *
 * No reason is taken. The archive control is a one-click action with an Undo,
 * and a parameter no caller can reach is an audit field that is always null
 * pretending to be a field somebody fills in. Who archived it and when is
 * recorded either way.
 */
export async function archiveArticleAction(articleId: number): Promise<ActionResult> {
  return attempt('Could not archive the article.', async () => {
    const { payload, user } = await requireUser('Unauthorized')
    if (await activeRunIncludesArticle(payload, user, articleId)) {
      throw new Error(
        'This article is in an active run. Wait for the run to finish before archiving it.',
      )
    }
    const updated = await payload.update({
      collection: 'articles',
      id: articleId,
      data: { archived: true },
      context: auditContext(user, 'article_archived', 'Article archived'),
      user,
      overrideAccess: false,
    })
    if (updated.status === 'published') revalidatePublishedArticle(updated)
    revalidateOps(articleId)
    return {}
  })
}

/**
 * Puts an archived piece back on the content list, at the status it had when
 * it was archived (a published one is public again). `gateArchivedStatus`
 * refuses every status change and schedule while a piece is archived, so this
 * is the one door out of that state; the status panel for wherever it lands
 * takes over from there.
 */
export async function unarchiveArticleAction(articleId: number): Promise<ActionResult> {
  return attempt('Could not unarchive the article.', async () => {
    const { payload, user } = await requireUser('Unauthorized')
    const updated = await payload.update({
      collection: 'articles',
      id: articleId,
      data: { archived: false },
      context: auditContext(user, 'article_unarchived', 'Article unarchived'),
      user,
      overrideAccess: false,
    })
    if (updated.status === 'published') revalidatePublishedArticle(updated)
    revalidateOps(articleId)
    return {}
  })
}

/**
 * Sends a piece back to the writer, with a reason the writer will read.
 *
 * The reason is required: it lands in `reviewNotes` and on the failing
 * qualitative check, and a placeholder there ("Editor sent back for
 * revision.") tells the next draft nothing. The optional `reasonCode` is the
 * chip the reviewer picked; it is recorded in the audit details and is not
 * the reason itself.
 *
 * There is no Undo: the send clears the scores and the schedule, and putting
 * them back would be a fabrication. The panel arms a confirm instead.
 */
export async function sendBackAction(
  articleId: number,
  reviewNotes: string,
  reasonCode?: SendBackReasonCode,
): Promise<ActionResult> {
  return attempt('Could not send the article back.', async () => {
    const { payload, user } = await requireUser('Unauthorized')
    const note = reviewNotes.trim()
    if (!note) {
      throw new Error('Say why this is going back — the writer reads it.')
    }
    if (reasonCode !== undefined && !isSendBackReasonCode(reasonCode)) {
      throw new Error('Unknown send-back reason.')
    }
    await payload.update({
      collection: 'articles',
      id: articleId,
      data: {
        status: 'needs_revision' satisfies ArticleStatus,
        reviewNotes: note,
        reviewedBy: typeof user.email === 'string' ? user.email : String(user.id),
        qaResults: {
          structural: { passed: true, violations: [] },
          factCheck: { passed: true, notes: 'OK' },
          qualitativeReview: {
            passed: false,
            notes: note,
            voiceScore: null,
            voiceNotes: null,
            notTraitViolations: [],
          },
          // An omitted group is refilled from the stored document, so the old
          // draft's evidence verdict has to be cleared by name.
          evidenceCheck: NULL_QA_RESULTS.evidenceCheck,
        },
        informationGain: NULL_INFORMATION_GAIN,
        ...CLEARED_SCHEDULE,
      },
      context: auditContext(user, 'article_sent_back', 'Article sent back for revision', {
        reviewNotes: note,
        reasonCode: reasonCode ?? null,
        ...CLEARED_SCHEDULE,
      }),
      user,
      // See NULL_INFORMATION_GAIN above — required to clear the informationGain group.
      overrideAccess: true,
    })
    revalidateOps(articleId)
    return {}
  })
}

/**
 * Overrides a `needs_review`/`blocked` article straight to `verified` on the
 * reviewer's judgment rather than a `PASS` decision. `gateReviewOverride`
 * (`articleReviewGate.ts`) requires the submitted `reviewJustification` to be
 * different from whatever is already persisted — a stale justification left
 * over from an earlier review must not silently re-satisfy the gate — and
 * `gateVerifiedStatus` requires that same freshness before it will allow
 * `verified` for an article that never earned a `PASS`. Neither hook is
 * bypassed by anything here: this call uses `overrideAccess: false`, same as
 * every other reviewer action. The hooks' `APIError` is returned as
 * `{ ok: false, error }` with its message intact — re-wording it would strip
 * the explanation of *why* the override was refused (e.g. a stale or missing
 * justification), which is the one thing the reviewer needs to see.
 */
export async function overrideReviewAction(
  articleId: number,
  justification: string,
): Promise<ActionResult> {
  return attempt('Could not override this decision.', async () => {
    const { payload, user } = await requireUser('Unauthorized')
    const trimmed = justification.trim()
    if (!trimmed) {
      throw new Error('A justification is required to override this decision')
    }
    const article = await payload.findByID({
      collection: 'articles',
      id: articleId,
      depth: 0,
      select: { status: true, informationGain: { run: true } },
      overrideAccess: false,
      user,
    })
    const from = article.status
    // The gates only judge a move out of these two statuses. From anywhere else
    // (a stale page on an article someone already overrode, say) they let the
    // write through, and the audit row below would record an override that did
    // not happen.
    if (!OVERRIDABLE_STATUSES.includes(from as (typeof OVERRIDABLE_STATUSES)[number])) {
      throw new Error('Only an article in Needs review or Blocked can be overridden.')
    }
    const runId = (await currentInformationGainRun(payload, article, user))?.id ?? null
    await payload.update({
      collection: 'articles',
      id: articleId,
      data: {
        status: 'verified' satisfies ArticleStatus,
        reviewJustification: trimmed,
        reviewedBy: typeof user.email === 'string' ? user.email : String(user.id),
      },
      context: auditContext(
        user,
        from === 'blocked' ? 'block_overridden' : 'review_overridden',
        from === 'blocked'
          ? 'Reviewer overrode blocked to verified'
          : 'Reviewer overrode needs_review to verified',
        { justification: trimmed, runId },
      ),
      user,
      overrideAccess: false,
    })
    revalidateOps(articleId)
    return {}
  })
}

/**
 * Sends an article back to `researched` to regenerate with the reasons the
 * article's current information-gain run (or, when it carries none, QA) found — `revisionNotes` is
 * injected into the next `generate` prompt verbatim (see
 * `docs/information-gain.md`'s gap-fed generation section). Nulls `qaResults`
 * and `informationGain` for the same reason `resetToDraftedAction` does: a
 * stale decision must not linger next to a draft nobody has re-scored yet, so
 * this call also needs `overrideAccess: true` — see `NULL_INFORMATION_GAIN`.
 */
export async function regenerateArticleAction(
  articleId: number,
  note?: string,
  options?: ReviewActionOptions,
): Promise<ActionResult<QueuedRunResult>> {
  return attempt('Could not regenerate the article.', async () => {
    const { payload, user } = await requireUser('Unauthorized')
    const article = await payload.findByID({
      collection: 'articles',
      id: articleId,
      depth: 0,
      select: {
        status: true,
        qaResults: true,
        revisionCount: true,
        informationGain: { run: true },
      },
      overrideAccess: false,
      user,
    })
    if (NO_APPROVED_BRIEF.includes(article.status)) {
      throw new Error(noApprovedBrief('regenerated'))
    }
    const run = await currentInformationGainRun(payload, article, user)
    const revisionNotes = buildRegenerateRevisionNotes(run, article, note)
    const updated = await payload.update({
      collection: 'articles',
      id: articleId,
      data: {
        status: 'researched' satisfies ArticleStatus,
        revisionNotes,
        revisionCount: (article.revisionCount ?? 0) + 1,
        qaResults: NULL_QA_RESULTS,
        informationGain: NULL_INFORMATION_GAIN,
        ...CLEARED_SCHEDULE,
      },
      context: auditContext(
        user,
        'article_regenerate_requested',
        'Article sent back for regeneration',
        { note: note?.trim() || null, runId: run?.id ?? null, ...CLEARED_SCHEDULE },
      ),
      user,
      // See NULL_INFORMATION_GAIN above — required to clear the informationGain group.
      overrideAccess: true,
    })
    revalidateOps(articleId)
    return queueRunAfterRework(payload, user, updated, options)
  })
}

/** Explicitly discard a sample before fresh research. This does not enqueue paid work. */
export async function restartSampleAction(
  id: number,
  openedAt: string,
): Promise<ActionResult<StatusResult>> {
  return attempt('Could not restart this sample.', async () => {
    const { payload, user } = await requireUser('Sign in to restart this sample.')
    if (runModeFromEnv(process.env) !== 'live')
      throw new Error('Switch to live providers before restarting a sample.')
    const article = await withPayloadTransaction(payload, user, (tx) =>
      withRunCreationLock(
        payload,
        user,
        async (req) => {
          await tx.db.execute(sql`SELECT id FROM articles WHERE id=${id} FOR NO KEY UPDATE`)
          const sample = await payload.findByID({
            collection: 'articles',
            id,
            req,
            depth: 0,
            overrideAccess: false,
          })
          if (sample.pipelineMode !== 'mock' || sample.updatedAt !== openedAt)
            throw new Error('This sample has changed. Reload the article before restarting.')
          if (await activeRunIdForArticles(payload, user, [id], req))
            throw new Error('Wait for the active run to finish.')
          await payload.update({
            collection: 'articles',
            id,
            req,
            depth: 0,
            overrideAccess: true,
            data: {
              status: 'topic_selected',
              archived: false,
              title: sample.keyword,
              body: null,
              faqItems: [],
              evidenceCitations: null,
              titleTag: null,
              metaDescription: null,
              ogTitle: null,
              ogDescription: null,
              ogImage: null,
              brief: {
                angle: null,
                angleOptions: null,
                audience: null,
                sections: [],
                mustCover: null,
                opportunities: null,
                notes: null,
                approvedAt: null,
                approvedBy: null,
              },
              research: {
                rankingPagesSummary: null,
                commonSubtopics: [],
                relatedQuestions: [],
                snapshot: null,
                queryCluster: null,
                facets: null,
                gaps: null,
              },
              totalCostUsd: null,
              qaModels: null,
              qaResults: NULL_QA_RESULTS,
              informationGain: NULL_INFORMATION_GAIN,
              reviewNotes: null,
              reviewJustification: null,
              reviewedBy: null,
              revisionNotes: null,
              ...CLEARED_SCHEDULE,
              publishedAt: null,
            },
            context: auditContext(
              user,
              'sample_restarted',
              'Cleared sample content for live research',
              { from: sample.status, wasArchived: sample.archived },
            ),
          })
          return sample
        },
        tx,
      ),
    )
    if (article.status === 'published') revalidatePublishedArticle(article)
    revalidateOps(id)
    return { status: 'topic_selected' as const }
  })
}
