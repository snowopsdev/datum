import { auditActor } from './auditFields'
import { sameValue } from './sameValue'
import type { CollectionBeforeChangeHook } from 'payload'
import { APIError } from 'payload'

import { SCORE_INVALIDATED_EVENT, scoreInvalidatedSummary } from '../components/ops/auditTypes'
import type { ArticleAuditContext } from './articleAudit'
import { STATUS_META, type ArticleStatus } from './articleStatusMeta'

export const OVERRIDABLE_STATUSES = ['needs_review', 'blocked'] as const

/**
 * The only statuses a needs_review/blocked article may be moved to *without* a
 * fresh justification: genuinely backward ones that send the work back to be
 * redone, plus the review statuses themselves (re-saving in place, or moving
 * between needs_review and blocked, still leaves the article gated).
 *
 * This is deliberately an allow-list of backward targets rather than a list of
 * forward ones. Enumerating the forward targets makes every status that is not
 * on the list default to *ungated*, so each new status — or each one whose
 * meaning shifts — silently opens another detour out of review.
 * `ArticleReview.tsx` shows a read-only "Awaiting information gain" panel at
 * `qa_passed`; the allow-list exists so no client can approve a draft that has
 * not been scored. Inverting the rule makes the failure mode an unexpected 400
 * that a reviewer reports, not a bypass nobody notices.
 */
export const UNGATED_OVERRIDE_TARGETS = [
  'needs_revision',
  'drafted',
  'researched',
  'brief_review',
  'topic_selected',
  ...OVERRIDABLE_STATUSES,
] as const

/**
 * The information-gain decision already persisted on a document, or undefined
 * when it carries none.
 *
 * Only ever a fallback: the informationGain stage writes the decision and the
 * status in a *single* update, so `incomingDecision` is consulted first —
 * reading only `originalDoc` would reject the very write the gate exists to
 * permit. A hand-written decision arriving from the admin or REST is not a way
 * around that: the `informationGain` group is `access.update: () => false`, so
 * a request without `overrideAccess` never gets to persist one.
 */
function persistedDecision(doc: unknown): string | undefined {
  const group = (doc as { informationGain?: { decision?: unknown } } | null | undefined)
    ?.informationGain
  return typeof group?.decision === 'string' ? group.decision : undefined
}

/**
 * The decision this update is *writing*: the string when it carries one, `null`
 * when it explicitly clears the group, `undefined` when it does not speak about
 * the group at all.
 *
 * The three cases have to stay distinct because `invalidateStaleInformationGain`
 * runs first and clears the group in place. Collapsing its `null` into
 * `undefined` would send `gateVerifiedStatus` back to `originalDoc` and let it
 * authorise `verified` on the very PASS that was just invalidated.
 */
function incomingDecision(data: Record<string, unknown>): string | null | undefined {
  const group = data.informationGain as Record<string, unknown> | null | undefined
  if (group === undefined) return undefined
  if (group === null) return null
  if (!('decision' in group)) return undefined
  return typeof group.decision === 'string' ? group.decision : null
}

/**
 * The reviewer's fresh justification, trimmed, or null when this update does
 * not carry one. "Fresh" means different from the persisted value: the admin UI
 * submits the whole document, so a justification written for an earlier review
 * would otherwise ride along and satisfy the gate without anyone typing.
 *
 * Shared by both gates rather than re-derived, so `gateVerifiedStatus` reaches
 * the same verdict as `gateReviewOverride` no matter which order they run in.
 * It is idempotent on an already-trimmed `data`, which is what makes running
 * second harmless.
 */
export function freshJustification(
  data: Record<string, unknown>,
  originalDoc: Record<string, unknown> | undefined,
): string | null {
  const justification =
    typeof data.reviewJustification === 'string' ? data.reviewJustification.trim() : ''
  const previous =
    typeof originalDoc?.reviewJustification === 'string'
      ? originalDoc.reviewJustification.trim()
      : ''
  if (!justification || justification === previous) return null
  return justification
}

/** The decision that means the scoring stage cleared the draft on its own. */
export const PASSING_DECISION = 'PASS'

/**
 * `verified` means "information gain scored this draft and it passed". Nothing
 * else may assert it.
 *
 * Without this the whole gate is advisory: `Article.informationGain` is a
 * pipeline-written group with no field access of its own, so an admin could set
 * `decision: 'PASS'` and `status: 'verified'` in two ordinary edits and reach
 * `approved` having skipped scoring entirely. Field access alone does not close
 * it either — that stops the decision being *written*, not the status being
 * moved to `verified` beside a decision that was never earned. Both halves are
 * needed, and this is the half that owns the transition.
 *
 * Two ways in, and only two: the article carries a `PASS` decision (the stage's
 * own write, or a re-save of an article the stage already passed), or a
 * reviewer is overriding out of `needs_review`/`blocked` with a new
 * justification — the deliberate, audited human path that `gateReviewOverride`
 * governs. A re-save that leaves an already-`verified` article at `verified` is
 * not a transition and passes through.
 */
export const gateVerifiedStatus: CollectionBeforeChangeHook = ({ data, originalDoc }) => {
  if (data.status !== 'verified') return data
  const from = originalDoc?.status as string | undefined
  if (from === 'verified') return data

  if (from && OVERRIDABLE_STATUSES.includes(from as never)) {
    if (freshJustification(data, originalDoc)) return data
    throw new APIError(
      `Moving an article from ${from} to verified requires a new reviewJustification`,
      400,
    )
  }

  const incoming = incomingDecision(data)
  const decision = incoming !== undefined ? incoming : persistedDecision(originalDoc)
  if (decision !== PASSING_DECISION) {
    throw new APIError(
      'An article reaches verified only through information-gain scoring or a reviewed ' +
        `override; this one has decision ${decision ?? 'none'}${from ? ` and status ${from}` : ''}`,
      400,
    )
  }
  return data
}

/**
 * The statuses a person may move an article *from* to reach each
 * publication status.
 *
 * `verified` is the one status scoring or a reviewed override produces, so it
 * is the way in; `approved` and `published` lead to each other. The two review
 * statuses are listed because `gateReviewOverride` already demands a fresh
 * justification for a jump straight out of them, and that audited path is kept.
 */
export const PUBLICATION_PREDECESSORS = {
  approved: ['verified', 'published', ...OVERRIDABLE_STATUSES],
  published: ['verified', 'approved', ...OVERRIDABLE_STATUSES],
} as const satisfies Partial<Record<ArticleStatus, readonly ArticleStatus[]>>

/**
 * `approved` and `published` are reachable by a person only from a status that
 * review leads through.
 *
 * The other gates each watch one door: `gateVerifiedStatus` a move *to*
 * `verified`, `gateReviewOverride` a move *out of* review, `gateReadOnlyStatus`
 * content edits inside a machine status. None of them judged a move from
 * `drafted`, `qa_passed`, `needs_revision` or a brand-new document straight to
 * `approved` or `published`, so an unscored draft could be published in one
 * edit from the admin, REST or GraphQL, and a stale review page could approve a
 * draft whose score had just been invalidated.
 *
 * Only requests that carry a user are judged. A Local API call without one is
 * the application's own code (the `publish-due` job, the seed, a migration
 * script), which is the same line field access draws with `overrideAccess`.
 */
export const gatePublicationPath: CollectionBeforeChangeHook = ({ data, originalDoc, req }) => {
  if (!req.user) return data
  const to = data.status as string | undefined
  if (to !== 'approved' && to !== 'published') return data
  const from = originalDoc?.status as string | undefined
  if (from === to) return data
  if (from && (PUBLICATION_PREDECESSORS[to] as readonly string[]).includes(from)) return data
  throw new APIError(
    from
      ? `An article cannot move from ${from} to ${to}. It has to be verified first, by scoring or a reviewed override.`
      : `An article cannot be created as ${to}. It has to be verified first, by scoring or a reviewed override.`,
    400,
  )
}

/**
 * Moving a needs_review or blocked article anywhere other than backward — so to
 * qa_passed, verified, approved, or published — requires a *new*
 * reviewJustification, enforced here so REST/admin edits obey it too, not just
 * the ops UI. The admin UI submits the whole document, so a justification
 * persisted by an earlier override would otherwise ride along and satisfy the
 * gate without a reviewer typing anything; for the same reason `reviewedBy` is
 * overwritten with the current actor rather than left at whatever value the
 * submitted document carried. Sending the article back, re-saving it in place,
 * and every transition that does not start from a review state pass through
 * untouched.
 */
export const gateReviewOverride: CollectionBeforeChangeHook = ({
  data,
  originalDoc,
  req,
  context,
}) => {
  const from = originalDoc?.status as string | undefined
  const to = data.status as string | undefined
  if (!from || !OVERRIDABLE_STATUSES.includes(from as never)) return data
  // An edit that does not touch `status` is not a transition at all.
  if (!to || UNGATED_OVERRIDE_TARGETS.includes(to as never)) return data
  const justification = freshJustification(data, originalDoc)
  if (!justification) {
    throw new APIError(
      `Moving an article from ${from} to ${to} requires a new reviewJustification`,
      400,
    )
  }
  data.reviewJustification = justification
  const user = req.user as { email?: string; id?: number | string } | null | undefined
  data.reviewedBy = auditActor(user)
  const ctx = context as { articleAudit?: ArticleAuditContext }
  if (!ctx.articleAudit) {
    // The event names describe what is being audited — the override itself — so
    // a direct jump to qa_passed/approved/published reuses them and carries the
    // target status in `details` instead of inventing more event names.
    ctx.articleAudit = {
      event: from === 'blocked' ? 'block_overridden' : 'review_overridden',
      summary:
        to === 'verified'
          ? `Reviewer overrode ${from}`
          : `Reviewer overrode ${from} straight to ${to}`,
      details: { justification, targetStatus: to },
    }
  }
  return data
}

/**
 * The article fields the information-gain stage actually reads when it scores a
 * draft: the text it pulls claims out of (`title`, `body`), the query it scores
 * that text against (`keyword`), and the baseline it compares the claims to
 * (`research.snapshot`, `research.queryCluster`, `research.facets`).
 *
 * Derived from `informationGainStage.run` in
 * `pipeline/src/informationGain/index.ts` — every path here is read there, and
 * nothing read there is missing here. Keep the two in step: a field the stage
 * starts scoring but that is absent from this list is a field an editor can
 * change under a decision without invalidating it.
 *
 * The absences are deliberate, not oversights. `titleTag`, `metaDescription`,
 * and `ogTitle`/`ogDescription`/`ogImage` are checked by structural QA but
 * never reach the scorer, so editing one cannot make its verdict wrong.
 * Neither can the rest of the `research` group (`rankingPagesSummary`,
 * `commonSubtopics`, `relatedQuestions`, `gaps`), which feeds the generate
 * prompt rather than the scoring passes.
 */
export const SCORED_CONTENT_FIELDS = [
  'title',
  'body',
  'faqItems',
  'keyword',
  'research.snapshot',
  'research.queryCluster',
  'research.facets',
] as const

/**
 * The all-null `informationGain` payload. Exported so the ops actions that send
 * an article back for rework and this hook clear the group to one identical
 * shape — a group cleared field-by-field in two places drifts the moment a
 * field is added to it.
 */
export const CLEARED_INFORMATION_GAIN = {
  run: null,
  decision: null,
  policyVersion: null,
  consensusCoverage: null,
  verifiedGainUnits: null,
  verificationRatio: null,
  internalDuplicationRate: null,
  verifiedNovelClaims: null,
  scoredAt: null,
} as const

/** Whether a dotted path (such as `research.facets`) is present on `doc`. */
function hasPath(doc: Record<string, unknown> | undefined, path: string): boolean {
  let current: unknown = doc
  for (const segment of path.split('.')) {
    if (current === null || typeof current !== 'object' || !(segment in current)) return false
    current = (current as Record<string, unknown>)[segment]
  }
  return true
}

/** Reads a dotted path such as `research.facets`, ignoring storage-only FAQ row IDs. */
function valueAt(doc: Record<string, unknown> | undefined, path: string): unknown {
  let current: unknown = doc
  for (const segment of path.split('.')) {
    if (current === null || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  if (path === 'faqItems' && Array.isArray(current)) {
    return current.map((item) => {
      const row = item as { question?: unknown; answer?: unknown } | null | undefined
      return { question: row?.question, answer: row?.answer }
    })
  }
  return current
}

/**
 * A decision describes one specific draft. Change that draft and the decision
 * stops being about anything that exists, so this clears it.
 *
 * Both gates above fire only on status *transitions*, which leaves the whole
 * other half of the surface open: editing the body of an already-`verified`
 * article is not a transition, so it kept a `PASS` earned by text nobody can
 * read any more — and `gateVerifiedStatus` would happily spend that same PASS
 * to authorise a later move back to `verified`. Clearing here closes the gate's
 * blind spot at its source rather than adding another transition rule.
 *
 * Clearing is possible from a collection `beforeChange` hook even though the
 * group is `access.update: () => false`, because Payload enforces *field*
 * access during the beforeValidate-fields phase, which runs before collection
 * `beforeChange` (see `payload/dist/collections/operations/utilities/update.js`
 * — beforeValidate fields → beforeValidate collection → beforeChange collection
 * → beforeChange fields). By the time this runs, a denied group has already
 * been reverted to its persisted value and nothing re-checks what we write. The
 * same phase order is why `data` is a *complete* document here: Payload fills
 * every field the request omitted with a clone of the persisted value, so a
 * partial REST update compares equal on everything it did not send.
 *
 * A `verified` article that stays `verified` (or is being pushed on to
 * `approved`/`published`) also goes back to `drafted`. Clearing the decision
 * alone would not be enough: `gateVerifiedStatus` never fires on a re-save at
 * `verified`, and nothing gates `verified → approved`, so unscored text could
 * still walk to publication — just without a verdict beside it. `drafted` is
 * the status the pipeline can converge from on its own: `qaStage` picks it up,
 * and a pass there feeds it straight back into scoring at `qa_passed`. An edit
 * that already sends the article backwards keeps the status it asked for.
 * `approved` is demoted the same way: an approved piece whose scored text
 * changed is no longer the piece that was approved, and it would otherwise be
 * published on schedule. Archived articles cannot have their scored content
 * edited while archived (`gateArchivedStatus` refuses those writes first).
 */
/**
 * Hygraph-style read-only step: while a status the table marks `readOnly`
 * holds the article (`drafted`, `qa_passed` — a run is about to read or
 * overwrite it), human edits to the scored content fields are rejected instead
 * of silently lost to the next stage's output or a decision invalidation.
 *
 * Three shapes of write stay open, in the order they are checked:
 * pipeline/system updates (the machine owning the article is the point);
 * status transitions (a person pulling it out of the machine state — send
 * back, reset — may also carry notes and QA payloads); and writes that touch
 * none of the scored fields (archiving, review notes).
 *
 * `SCORED_CONTENT_FIELDS` is deliberately the fence: those are exactly the
 * fields whose mid-run edits corrupt or invalidate work already paid for.
 *
 * A person also cannot move an article *into* `qa_passed`. That status means
 * "QA passed, ready to score", and scoring picks articles up by status alone, so
 * a hand-set `qa_passed` skips QA even when no scored field changes. The one
 * human path in is the justified override out of `needs_review`/`blocked`,
 * which `gateReviewOverride` audits. `drafted` stays reachable: it is where
 * send-backs, resets, and the invalidation demotion land.
 */
export const gateReadOnlyStatus: CollectionBeforeChangeHook = ({
  context,
  data,
  operation,
  originalDoc,
  req,
}) => {
  const supplied = (context as { articleAudit?: ArticleAuditContext } | undefined)?.articleAudit
  if (supplied?.actorType === 'pipeline' || supplied?.actorType === 'system') return data
  // A create has no status to leave, but an authenticated caller still cannot
  // create an article straight into `qa_passed` and bypass QA.
  if (!originalDoc || operation === 'create') {
    if (data.status === 'qa_passed' && req?.user) {
      throw new APIError(
        'An article reaches qa_passed only through the QA stage; it cannot be created in qa_passed.',
        400,
      )
    }
    return data
  }
  const status = originalDoc.status as ArticleStatus
  // Only transitions *into a human-owned status* are exempt from the content
  // fence. Exempting any status change would let one update smuggle content
  // edits through a jump between machine statuses (`drafted` → `qa_passed`
  // skips QA entirely, and scoring picks articles up by status alone).
  const target = typeof data.status === 'string' ? (data.status as ArticleStatus) : status
  if (STATUS_META[status]?.readOnly && (target === status || STATUS_META[target]?.readOnly)) {
    const original = originalDoc as Record<string, unknown>
    const touched = SCORED_CONTENT_FIELDS.filter(
      (path) => !sameValue(valueAt(data, path), valueAt(original, path)),
    )
    if (touched.length > 0) {
      throw new APIError(
        `This article is ${STATUS_META[status].label} ("${status}") and its content is read-only until the run finishes. ` +
          `Blocked fields: ${touched.join(', ')}. Send it back for revision to edit it.`,
        400,
      )
    }
  }
  if (
    target === 'qa_passed' &&
    status !== 'qa_passed' &&
    !OVERRIDABLE_STATUSES.includes(status as never)
  ) {
    throw new APIError(
      `An article reaches qa_passed only through the QA stage; it cannot be moved there from ${status}.`,
      400,
    )
  }
  return data
}

export const invalidateStaleInformationGain: CollectionBeforeChangeHook = ({
  context,
  data,
  operation,
  originalDoc,
}) => {
  // A create has nothing scored to invalidate.
  if (!originalDoc || operation === 'create') return data
  const original = originalDoc as Record<string, unknown>
  const hasDecision = persistedDecision(originalDoc) !== undefined
  const demotable = original.status === 'verified' || original.status === 'approved'
  if (!hasDecision && !demotable) return data
  // A write that authors a *new* verdict owns the group outright — that is the
  // scoring stage re-scoring the draft. Merely carrying a decision is not
  // enough to qualify: Payload refills every field the request omitted from the
  // persisted document, so the group the admin panel submits on an ordinary
  // save is byte-for-byte the one already stored.
  if (
    typeof incomingDecision(data) === 'string' &&
    !sameValue(data.informationGain, original.informationGain)
  ) {
    return data
  }

  const changed = SCORED_CONTENT_FIELDS.filter(
    (path) => hasPath(data, path) && !sameValue(valueAt(data, path), valueAt(original, path)),
  )
  if (changed.length === 0) return data

  if (hasDecision) data.informationGain = { ...CLEARED_INFORMATION_GAIN }
  if (demotable && !UNGATED_OVERRIDE_TARGETS.includes(data.status as never)) {
    data.status = 'drafted'
    // Why the article moved, for the audit trail and for the notice the review
    // page shows above "Run next stage". Without it `auditArticleChange` falls
    // back to a bare `status_changed`, which records that the piece went back
    // to Writing but not that the editor's own save is what sent it there.
    //
    // Deliberately scoped to the demotion. This hook runs *first*, and both
    // `gateReadOnlyStatus` (which exempts a write whose context claims
    // actorType pipeline/system) and `gateReviewOverride` (which writes its own
    // reason only into an empty context) read the same slot afterwards. The
    // demotion branch requires `verified` or `approved`, so it cannot collide with either —
    // and no `actorType` is claimed here, so no exemption is opened.
    const ctx = context as { articleAudit?: ArticleAuditContext }
    if (!ctx.articleAudit) {
      ctx.articleAudit = {
        event: SCORE_INVALIDATED_EVENT,
        summary: scoreInvalidatedSummary(changed),
        details: { changedFields: [...changed] },
      }
    }
  }
  return data
}

/**
 * An archived article is off limits, not just off the board.
 *
 * Archiving only hides a piece; nothing used to stop the writes that move it:
 * the review page rendered its status panel as before, so an archived approved
 * piece could still be published and an archived runnable one could queue a
 * run the pipeline would skip. This refuses every status change and every
 * schedule while `archived` holds, from every writer at once — the ops
 * actions, the raw doc view and the API — so the promise "archived means
 * nothing happens to it" is kept by the collection rather than by each screen.
 *
 * Unarchiving is the one way out, and a write that unarchives may also carry a
 * status in the same request (a reviewer restoring a piece straight into
 * revision). Everything else — notes, a same-status re-save, the archiving
 * write itself — passes.
 */
export const gateArchivedStatus: CollectionBeforeChangeHook = ({ data, originalDoc }) => {
  if (!originalDoc || originalDoc.archived !== true) return data
  if (data.archived === false) return data
  const status = originalDoc.status as string | undefined
  const original = originalDoc as Record<string, unknown>
  const changesStatus = typeof data.status === 'string' && data.status !== status
  const schedules = data.publishAt != null && data.publishAt !== originalDoc.publishAt
  const changesScored = SCORED_CONTENT_FIELDS.some(
    (path) => hasPath(data, path) && !sameValue(valueAt(data, path), valueAt(original, path)),
  )
  if (!changesStatus && !schedules && !changesScored) return data
  throw new APIError(
    'This article is archived. Unarchive it before editing its content, changing its status, or scheduling it.',
    400,
  )
}
