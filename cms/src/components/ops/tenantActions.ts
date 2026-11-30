'use server'

import { revalidatePath } from 'next/cache'
import { completeSuggestionAfterEdit } from '../../lib/setupSuggestions/decisions'
import { governanceAuditContext } from '../../lib/governanceAudit'
import { errorMessage } from '../../lib/errorMessage'
import { requireUser } from '../../lib/requireUser'
import type { Payload, Where } from 'payload'

import { BRAND_VOICE_FIXTURE } from '../../lib/brandVoiceFixture'
import {
  evidenceBankFixtureDoc,
  ICP_FIXTURE,
  ICP_FIXTURE_SECONDARY,
  positioningFixtureDoc,
  WORKSPACE_PROFILE_FIXTURE,
} from '../../lib/tenant/fixtures'
import {
  type EvidenceBankContent,
  evidenceBankContentOf,
  type IcpContent,
  icpCompletenessProblems,
  icpContentOf,
  isEvidenceBankEmpty,
  normaliseDomain,
  type PositioningContent,
  positioningCompletenessProblems,
  positioningContentOf,
  positioningStatus,
  resolveWorkspaceProfile,
  workspaceProfileProblems,
} from '../../lib/tenant'
import { evaluateRuntimeReadiness, modeFromEnv } from '../../lib/workspaceReadiness'
import { droppedRows, type EvidenceSaveCounts, type WorkspaceSaveCounts } from './saveMessages'
import type { EvidenceBankInput, WorkspaceProfileInput } from './setupTypes'

export type TenantActionResult = { ok: true } | { ok: false; error: string }

/**
 * A save of an asset the server parses before storing. `saved` is what was
 * stored (the editor adopts it, so rows the parser dropped leave the form) and
 * `dropped` is how many rows that was.
 */
export type ParsedSaveResult<T> =
  | { ok: true; problems: string[]; saved: T; dropped: number; updatedAt: string | null }
  | { ok: false; error: string }

const versionOf = (doc: unknown): string | null =>
  doc && typeof (doc as { updatedAt?: unknown }).updatedAt === 'string'
    ? (doc as { updatedAt: string }).updatedAt
    : null

const STALE_MESSAGE = 'Someone else saved this since you opened it. Reload to see their changes.'

/**
 * Whether the stored record is no longer the version a form was opened on.
 * Any difference counts, not only a later one: two saves stamped in the same
 * millisecond, or by an instance with a slower clock, are still two saves. No
 * version on either side means the caller does not know, and then there is
 * nothing to compare: the save goes ahead.
 */
const movedOn = (stored: unknown, opened: string | null | undefined): boolean => {
  const current = versionOf(stored)
  if (!opened || !current) return false
  return Date.parse(current) !== Date.parse(opened)
}

/**
 * Update one `icps` row only if it has not been saved since `opened`.
 *
 * The check is part of the update's `where`, which narrows the window between
 * reading the version and writing to the time Payload's bulk update takes
 * between its own find and write (it does not lock the row). A bulk update reports failures in
 * `errors` rather than throwing; they are thrown here so a caller sees the same
 * rejection (the activation gate's, a validation error) a single update gives.
 */
async function updateIcpUnlessStale(
  payload: Payload,
  user: Parameters<Payload['update']>[0]['user'],
  args: { id: number; data: Record<string, unknown>; context: Record<string, unknown> },
  opened: string | null | undefined,
) {
  if (!opened) {
    return payload.update({
      collection: 'icps',
      id: args.id,
      data: args.data,
      context: args.context,
      user,
      overrideAccess: false,
    })
  }
  const where: Where = {
    and: [{ id: { equals: args.id } }, { updatedAt: { equals: opened } }],
  }
  const result = await payload.update({
    collection: 'icps',
    where,
    data: args.data,
    context: args.context,
    user,
    overrideAccess: false,
  })
  if (result.errors.length > 0) throw new Error(result.errors[0].message)
  const doc = result.docs[0]
  if (doc) return doc
  // Nothing matched: gone, or saved by someone else since.
  await payload.findByID({ collection: 'icps', id: args.id, depth: 0, user, overrideAccess: false })
  throw new Error(STALE_MESSAGE)
}

/** Refuse a whole-document global save over a newer one. */
async function globalMovedOn(
  payload: Payload,
  slug: 'positioning' | 'evidence-bank' | 'workspace-profile',
  opened: string | null | undefined,
): Promise<boolean> {
  if (!opened) return false
  const stored = await payload.findGlobal({
    slug,
    select: { updatedAt: true },
    depth: 0,
    overrideAccess: true,
  })
  return movedOn(stored, opened)
}

/** The workspace save also says how many competitors it kept and why it dropped the rest. */
export type WorkspaceSaveResult =
  | {
      ok: true
      problems: string[]
      counts: WorkspaceSaveCounts
      /** The profile as stored: domains reduced to the host, dropped rows gone. */
      saved: WorkspaceProfileInput
      updatedAt: string | null
    }
  | { ok: false; error: string }

const HUB_PATH = '/admin/ops/setup'

/** Payload rejects `''` for a date column; an unset day is null. */
const dateOrNull = (value: string | null | undefined): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null

// ---------------------------------------------------------------------------
// Workspace profile
// ---------------------------------------------------------------------------

/**
 * Save the workspace profile from the setup editor.
 *
 * Domains are normalised on the way in rather than validated: an operator
 * pastes `https://Acme.com/pricing`, and rejecting that would teach them to
 * mistrust the field instead of telling them what it wanted. A row whose
 * domain is not a domain at all is dropped, which the returned problems then
 * report as a missing competitor.
 *
 * `sitePages` is deliberately untouched — it belongs to `refreshSitePagesAction`
 * — so saving the form never silently discards a crawl.
 */
export async function saveWorkspaceProfileAction(
  input: WorkspaceProfileInput,
  openedAt?: string | null,
): Promise<WorkspaceSaveResult> {
  try {
    const { payload, user } = await requireUser('Sign in first.')
    if (await globalMovedOn(payload, 'workspace-profile', openedAt)) {
      return { ok: false, error: STALE_MESSAGE }
    }
    const competitors = input.competitors
      .map((row) => ({ domain: normaliseDomain(row.domain), name: (row.name ?? '').trim() }))
      .filter((row): row is { domain: string; name: string } => row.domain !== null)
    const invalid = input.competitors.length - competitors.length
    const seen = new Set<string>()
    const deduped = competitors.filter((row) => {
      if (seen.has(row.domain)) return false
      seen.add(row.domain)
      return true
    })
    const duplicate = competitors.length - deduped.length
    const targetDomain = normaliseDomain(input.targetDomain) ?? ''
    const data = {
      companyName: (input.companyName ?? '').trim(),
      targetDomain,
      competitors: deduped.map((row) => ({ domain: row.domain, name: row.name || row.domain })),
      siteNotes: (input.siteNotes ?? '').trim(),
    }
    const doc = await payload.updateGlobal({
      slug: 'workspace-profile',
      data,
      overrideAccess: true,
      context: governanceAuditContext(
        user,
        'workspace_profile_updated',
        targetDomain ? `Workspace set to ${targetDomain}` : 'Workspace profile saved',
      ),
    })
    revalidatePath(HUB_PATH)
    revalidatePath('/admin')
    revalidatePath('/admin/ops/setup/workspace')
    const mode = modeFromEnv(process.env)
    const profile = resolveWorkspaceProfile(doc, process.env, { mockDefault: mode === 'mock' })
    return {
      ok: true,
      problems: workspaceProfileProblems(profile, { requireCompetitors: mode === 'live' }),
      counts: { competitors: deduped.length, invalid, duplicate },
      saved: data,
      updatedAt: typeof doc.updatedAt === 'string' ? doc.updatedAt : null,
    }
  } catch (e) {
    return { ok: false, error: errorMessage(e, 'Could not save the workspace.') }
  }
}

// ---------------------------------------------------------------------------
// Audiences (ICPs)
// ---------------------------------------------------------------------------

/**
 * `IcpContent` as the collection stores it: text lists become rows, and every
 * empty date becomes null.
 *
 * `status` and `primary` are absent on purpose. They are the two fields the
 * activation gate judges, and an ordinary save that carried them would either
 * re-run the gate on an untouched status or let a form make itself primary
 * behind the cascade's back.
 */
const icpFields = (icp: IcpContent) => ({
  name: icp.name,
  who: icp.who,
  pains: icp.pains.map((pain) => ({
    statement: pain.statement,
    evidence: pain.evidence.map((row) => ({ ref: row.ref, note: row.note })),
    confidence: pain.confidence,
  })),
  motivation: { ...icp.motivation },
  solution: {
    mechanism: icp.solution.mechanism,
    sampleLines: icp.solution.sampleLines.map((text) => ({ text })),
    confidence: icp.solution.confidence,
  },
  competition: icp.competition.map((row) => ({
    competitor: row.competitor,
    claim: row.claim,
    claimedAt: dateOrNull(row.claimedAt),
    source: row.source,
    confidence: row.confidence,
  })),
  whyUs: { ...icp.whyUs },
  channels: icp.channels.map((row) => ({ ...row })),
  churnTriggers: icp.churnTriggers.map((text) => ({ text })),
  notOurUser: icp.notOurUser.map((text) => ({ text })),
})

function revalidateIcps(id?: number | string) {
  revalidatePath(HUB_PATH)
  revalidatePath('/admin')
  revalidatePath('/admin/ops/setup/audiences')
  if (id != null) revalidatePath(`/admin/ops/setup/audiences/${id}`)
}

export async function createIcpAction(
  input: IcpContent,
): Promise<
  | { ok: true; id: number; saved: IcpContent; dropped: number; updatedAt: string | null }
  | { ok: false; error: string }
> {
  try {
    const { payload, user } = await requireUser('Sign in first.')
    const content = icpContentOf(input)
    const doc = await payload.create({
      collection: 'icps',
      data: { ...icpFields(content), name: content.name || 'Untitled audience', status: 'draft' },
      context: governanceAuditContext(user, 'icp_created', 'Audience drafted'),
      user,
      overrideAccess: false,
    })
    revalidateIcps(doc.id)
    return {
      ok: true,
      id: doc.id,
      // As stored, and as the page reads it: the new id, a blank name as
      // "Untitled audience".
      saved: icpContentOf(doc),
      dropped: droppedRows(input, content),
      updatedAt: versionOf(doc),
    }
  } catch (e) {
    return { ok: false, error: errorMessage(e, 'Could not create the audience.') }
  }
}

/**
 * `openedAt` is the `updatedAt` the form was loaded or last saved at; when the
 * stored audience is newer the save is refused rather than overwriting it.
 */
export async function saveIcpAction(
  id: number,
  input: IcpContent,
  openedAt?: string | null,
): Promise<ParsedSaveResult<IcpContent>> {
  try {
    const { payload, user } = await requireUser('Sign in first.')
    const content = icpContentOf(input)
    const doc = await updateIcpUnlessStale(
      payload,
      user,
      {
        id,
        data: { ...icpFields(content), name: content.name || 'Untitled audience' },
        context: governanceAuditContext(user, 'icp_updated', `Audience "${content.name}" saved`),
      },
      openedAt,
    )
    revalidateIcps(id)
    return {
      ok: true,
      problems: icpCompletenessProblems(content),
      saved: icpContentOf(doc),
      dropped: droppedRows(input, content),
      updatedAt: versionOf(doc),
    }
  } catch (e) {
    return { ok: false, error: errorMessage(e, 'Could not save the audience.') }
  }
}

/**
 * Save, activate, and (optionally) make primary in one round trip.
 *
 * The editor's review step used to need three separate actions — persist,
 * activate, make primary — each its own network call before the next could
 * fire. This does the same three writes on one `requireUser()` session
 * instead of composing the standalone actions (which would each re-authenticate
 * on their own), and each write still carries its own audit context
 * (`icp_created`/`icp_updated`, `icp_activated`, `icp_primary_set`) exactly as
 * a person clicking the old three buttons in sequence would leave behind —
 * except that the activate and make-primary writes are skipped entirely when
 * the record is already in that state, so re-pressing this on an
 * already-active, already-primary audience persists the edited fields without
 * re-auditing a transition that did not happen.
 *
 * `primary` in the result is read back from the record rather than echoing
 * `options.makePrimary`: the activation gate makes the very first audience
 * primary on its own (see `gateIcpActivation`), so a caller that asked for
 * `makePrimary: false` can still get back `primary: true`.
 *
 * On failure, `id` is still returned when the create/update step already
 * landed — an activation the gate rejects (incomplete audience) must not
 * strand that saved draft as an id the caller has no way to find again; the
 * editor adopts it so the next Save updates the same record instead of
 * creating a duplicate.
 */
export async function saveAndActivateIcpAction(
  id: number | null,
  input: IcpContent,
  options: { makePrimary: boolean; openedAt?: string | null },
): Promise<
  | {
      ok: true
      id: number
      status: 'active'
      primary: boolean
      saved: IcpContent
      dropped: number
      updatedAt: string | null
    }
  | {
      ok: false
      error: string
      id?: number
      /** Set when the content write landed before the refusal: the form's new baseline. */
      saved?: IcpContent
      updatedAt?: string | null
    }
> {
  let savedId: number | undefined
  let landed: Parameters<typeof icpContentOf>[0] | undefined
  try {
    const { payload, user } = await requireUser('Sign in first.')
    const content = icpContentOf(input)

    let doc =
      id == null
        ? await payload.create({
            collection: 'icps',
            data: {
              ...icpFields(content),
              name: content.name || 'Untitled audience',
              status: 'draft',
            },
            context: governanceAuditContext(user, 'icp_created', 'Audience drafted'),
            user,
            overrideAccess: false,
          })
        : await updateIcpUnlessStale(
            payload,
            user,
            {
              id,
              data: { ...icpFields(content), name: content.name || 'Untitled audience' },
              context: governanceAuditContext(
                user,
                'icp_updated',
                `Audience "${content.name}" saved`,
              ),
            },
            options.openedAt,
          )
    savedId = doc.id
    landed = doc

    if (doc.status !== 'active') {
      doc = await payload.update({
        collection: 'icps',
        id: savedId,
        data: { status: 'active' },
        context: governanceAuditContext(user, 'icp_activated', 'Audience activated'),
        user,
        overrideAccess: false,
      })
    }

    let primary = doc.primary === true
    if (options.makePrimary && !primary) {
      doc = await payload.update({
        collection: 'icps',
        id: savedId,
        data: { primary: true },
        context: governanceAuditContext(user, 'icp_primary_set', 'Audience made primary'),
        user,
        overrideAccess: false,
      })
      primary = doc.primary === true
    }

    revalidateIcps(savedId)
    return {
      ok: true,
      id: savedId,
      status: 'active',
      primary,
      saved: icpContentOf(doc),
      dropped: droppedRows(input, content),
      updatedAt: versionOf(doc),
    }
  } catch (e) {
    // The save may well have landed before the activation was refused, and the
    // caller is handed its id to keep editing — so the list and the editor have
    // to show the record that now exists, not the one they last rendered.
    if (savedId != null) revalidateIcps(savedId)
    return {
      ok: false,
      error: errorMessage(e, 'Could not save and activate the audience.'),
      id: savedId,
      // The content write moved `updatedAt`; without the new version the
      // editor's next Save would be refused as stale against its own write.
      ...(landed ? { saved: icpContentOf(landed), updatedAt: versionOf(landed) } : {}),
    }
  }
}

export async function archiveIcpAction(
  id: number,
): Promise<{ ok: true; updatedAt: string | null } | { ok: false; error: string }> {
  try {
    const { payload, user } = await requireUser('Sign in first.')
    const doc = await payload.update({
      collection: 'icps',
      id,
      // Cleared with the same write: an archived record must never stay the
      // pointer every new piece is created against.
      data: { status: 'archived', primary: false },
      context: governanceAuditContext(user, 'icp_archived', 'Audience archived'),
      user,
      overrideAccess: false,
    })
    revalidateIcps(id)
    return { ok: true, updatedAt: versionOf(doc) }
  } catch (e) {
    return { ok: false, error: errorMessage(e, 'Could not archive the audience.') }
  }
}

export async function deleteIcpDraftAction(id: number): Promise<TenantActionResult> {
  try {
    const { payload, user } = await requireUser('Sign in first.')
    await payload.delete({ collection: 'icps', id, user, overrideAccess: false })
    revalidateIcps()
    return { ok: true }
  } catch (e) {
    return { ok: false, error: errorMessage(e, 'Could not delete the draft.') }
  }
}

// ---------------------------------------------------------------------------
// Positioning
// ---------------------------------------------------------------------------

/** `openedAt`: the `updatedAt` the form was opened on; a newer stored one refuses the save. */
export async function savePositioningAction(
  input: PositioningContent,
  openedAt?: string | null,
): Promise<ParsedSaveResult<PositioningContent>> {
  try {
    const { payload, user } = await requireUser('Sign in first.')
    if (await globalMovedOn(payload, 'positioning', openedAt)) {
      return { ok: false, error: STALE_MESSAGE }
    }
    const content = positioningContentOf(input)
    const doc = await payload.updateGlobal({
      slug: 'positioning',
      data: {
        ...content,
        openRulings: content.openRulings.map((row) => ({
          ...row,
          ruledAt: dateOrNull(row.ruledAt),
        })),
      },
      overrideAccess: true,
      context: governanceAuditContext(
        user,
        'positioning_updated',
        content.activePosition
          ? `Positioning saved: "${content.activePosition}"`
          : 'Positioning saved',
      ),
    })
    revalidatePath(HUB_PATH)
    revalidatePath('/admin')
    revalidatePath('/admin/ops/setup/positioning')
    return {
      ok: true,
      problems: positioningCompletenessProblems(content),
      saved: positioningContentOf(doc),
      dropped: droppedRows(input, content),
      updatedAt: versionOf(doc),
    }
  } catch (e) {
    return { ok: false, error: errorMessage(e, 'Could not save the positioning.') }
  }
}

// ---------------------------------------------------------------------------
// Evidence bank
// ---------------------------------------------------------------------------

/**
 * Save the bank, letting the global's hook mint refs for anything new.
 *
 * Rows are not run through `parseEvidenceBankContent` on the way in: that
 * parser drops any row without a ref, which is every row the operator just
 * typed. So the shaping is done here — trim, dates to null, an existing ref
 * preserved exactly, a missing one left off entirely for the hook.
 */
export async function saveEvidenceBankAction(
  input: EvidenceBankInput,
  suggestionId?: number,
  openedAt?: string | null,
): Promise<
  | { ok: true; saved: EvidenceBankContent; counts: EvidenceSaveCounts; updatedAt: string | null }
  | { ok: false; error: string }
> {
  try {
    const { payload, user } = await requireUser('Sign in first.')
    if (await globalMovedOn(payload, 'evidence-bank', openedAt)) {
      return { ok: false, error: STALE_MESSAGE }
    }
    const ref = (value: string | undefined) =>
      typeof value === 'string' && value.trim() ? { ref: value.trim() } : {}
    const data = {
      verifiedClaims: input.verifiedClaims
        .filter((row) => (row.claim ?? '').trim())
        .map((row) => ({
          ...ref(row.ref),
          claim: row.claim.trim(),
          primarySource: row.primarySource ?? '',
          sourceUrl: row.sourceUrl ?? '',
          sourceDate: dateOrNull(row.sourceDate),
          sampleOrMethod: row.sampleOrMethod ?? '',
          verificationDepth: row.verificationDepth || null,
          limits: row.limits ?? '',
          clearedSurfaces: row.clearedSurfaces ?? [],
          recheckAt: dateOrNull(row.recheckAt),
        })),
      facts: input.facts
        .filter((row) => (row.fact ?? '').trim())
        .map((row) => ({
          ...ref(row.ref),
          fact: row.fact.trim(),
          source: row.source ?? '',
          owner: row.owner ?? '',
          lastConfirmedAt: dateOrNull(row.lastConfirmedAt),
        })),
      rejectedClaims: input.rejectedClaims
        .filter((row) => (row.claim ?? '').trim())
        .map((row) => ({
          ...ref(row.ref),
          claim: row.claim.trim(),
          status: row.status === 'expired' ? ('expired' as const) : ('rejected' as const),
          reason: row.reason ?? '',
          replacement: row.replacement ?? '',
        })),
    }
    const sent = input.verifiedClaims.length + input.facts.length + input.rejectedClaims.length
    const kept = data.verifiedClaims.length + data.facts.length + data.rejectedClaims.length
    const doc = await payload.updateGlobal({
      slug: 'evidence-bank',
      data,
      overrideAccess: true,
      context: governanceAuditContext(
        user,
        'evidence_bank_updated',
        `Evidence bank saved: ${data.verifiedClaims.length} claim(s), ${data.facts.length} fact(s), ${data.rejectedClaims.length} rejected`,
      ),
    })
    revalidatePath(HUB_PATH)
    revalidatePath('/admin')
    revalidatePath('/admin/ops/setup/evidence')
    await completeSuggestionAfterEdit(payload, user, suggestionId, 'evidence-bank')
    // The saved document, not the input: the hook has just minted refs for the
    // new rows, and the editor needs them to show what a draft would cite.
    return {
      ok: true,
      saved: evidenceBankContentOf(doc),
      counts: {
        claims: data.verifiedClaims.length,
        facts: data.facts.length,
        rejected: data.rejectedClaims.length,
        skipped: sent - kept,
      },
      updatedAt: typeof doc.updatedAt === 'string' ? doc.updatedAt : null,
    }
  } catch (e) {
    return { ok: false, error: errorMessage(e, 'Could not save the evidence bank.') }
  }
}

// ---------------------------------------------------------------------------
// The demo workspace, and the two things the runtime banner and hub need
// ---------------------------------------------------------------------------

/**
 * Fill the workspace profile from the fixture, but only where the operator
 * has left a field blank. Somebody who has already typed their own domain and
 * then clicks "start with the demo workspace" for the audiences must not have
 * it overwritten.
 */
async function upsertWorkspaceProfile(payload: Payload, operator: Operator): Promise<void> {
  const current = (await payload.findGlobal({
    slug: 'workspace-profile',
    depth: 0,
    // Only the editable fields are compared; the crawled pages can be large.
    select: { sitePages: false },
    overrideAccess: true,
  })) as unknown as Record<string, unknown>
  const blank = (value: unknown) => typeof value !== 'string' || value.trim() === ''
  const data: Record<string, unknown> = {}
  if (blank(current.companyName)) data.companyName = WORKSPACE_PROFILE_FIXTURE.companyName
  if (blank(current.targetDomain)) data.targetDomain = WORKSPACE_PROFILE_FIXTURE.targetDomain
  if (blank(current.siteNotes)) data.siteNotes = WORKSPACE_PROFILE_FIXTURE.siteNotes
  if (!Array.isArray(current.competitors) || current.competitors.length === 0) {
    data.competitors = WORKSPACE_PROFILE_FIXTURE.competitors
  }
  if (Object.keys(data).length === 0) return
  await payload.updateGlobal({
    slug: 'workspace-profile',
    data,
    overrideAccess: true,
    context: demoAudit(operator, 'Demo workspace profile applied'),
  })
}

/** The signed-in operator, as `requireUser` returns them. */
type Operator = Awaited<ReturnType<typeof requireUser>>['user']

/**
 * Governance audit context for one write of the demo workspace, so its rows
 * name the operator who pressed the button rather than `system`.
 */
const demoAudit = (operator: Operator, summary: string) =>
  governanceAuditContext(operator, 'demo_workspace_applied', summary)

/** The fixture as the `icps` collection stores it: arrays of rows, not bare strings. */
const icpDocData = (icp: IcpContent, opts: { active: boolean; primary: boolean }) => ({
  ...icpFields(icp),
  status: opts.active ? ('active' as const) : ('draft' as const),
  primary: opts.primary,
})

/**
 * Create the fixture audience, and never touch one that is already there.
 *
 * The name is the identity here, and an operator who took the demo audience and
 * rewrote it into their own — same name, every field theirs — must be able to
 * press "start with the demo workspace" again for the parts they have not done
 * without losing the part they have. So this creates or does nothing: no update,
 * no re-activation, no change of `primary`. Anything else would silently
 * overwrite the most expensive thing in the workspace to write.
 */
async function createIcpIfMissing(
  payload: Payload,
  operator: Operator,
  icp: IcpContent,
  opts: { active: boolean; primary: boolean },
): Promise<boolean> {
  const existing = await payload.find({
    collection: 'icps',
    where: { name: { equals: icp.name } },
    limit: 1,
    depth: 0,
    overrideAccess: true,
  })
  if (existing.docs[0]) return false
  await payload.create({
    collection: 'icps',
    data: icpDocData(icp, opts),
    context: demoAudit(operator, `Demo audience "${icp.name}" added`),
    user: operator,
    overrideAccess: true,
  })
  return true
}

/**
 * Put the demo audiences in, without disturbing a workspace that has its own.
 *
 * Creating an active, primary audience is not a neutral act: the collection's
 * single-primary cascade would move `primary` off whatever the operator made
 * primary, and their pipeline would start writing for somebody else. So the
 * demo rows only claim `active` and `primary` when nothing is active — that is,
 * when there is nothing of the operator's to move the flag away from.
 */
async function fillDemoIcps(payload: Payload, operator: Operator): Promise<void> {
  const active = await payload.find({
    collection: 'icps',
    where: { status: { equals: 'active' } },
    limit: 1,
    depth: 0,
    overrideAccess: true,
  })
  const nothingActive = active.docs.length === 0
  // Primary first: the single-primary cascade clears the others, so the
  // secondary must not be able to claim the flag on the way past.
  const createdPrimary = await createIcpIfMissing(payload, operator, ICP_FIXTURE, {
    active: nothingActive,
    primary: nothingActive,
  })
  await createIcpIfMissing(payload, operator, ICP_FIXTURE_SECONDARY, {
    active: nothingActive,
    primary: false,
  })
  if (!createdPrimary || !nothingActive) return
  // Belt and braces: a run that meant to leave an active primary behind has to
  // have left one, or the button did not do what it says it does.
  const stillNone = await payload.find({
    collection: 'icps',
    where: { status: { equals: 'active' } },
    limit: 1,
    depth: 0,
    overrideAccess: true,
  })
  if (stillNone.docs.length > 0) return
  const created = await payload.find({
    collection: 'icps',
    where: { name: { equals: ICP_FIXTURE.name } },
    limit: 1,
    depth: 0,
    overrideAccess: true,
  })
  const id = created.docs[0]?.id
  if (id === undefined) return
  await payload.update({
    collection: 'icps',
    id,
    data: { status: 'active', primary: true },
    context: demoAudit(operator, `Demo audience "${ICP_FIXTURE.name}" activated`),
    user: operator,
    overrideAccess: true,
  })
}

/**
 * Fill the positioning global, but only when nothing has been saved at all.
 *
 * Unlike the workspace profile this is not merged field by field: a position is
 * one argument, and half the demo brand's position mixed into half of yours is
 * a position nobody holds. An operator who has started writing their own keeps
 * every word of it.
 */
async function upsertPositioning(payload: Payload, operator: Operator): Promise<void> {
  const current = await payload.findGlobal({
    slug: 'positioning',
    depth: 0,
    overrideAccess: true,
  })
  if (positioningStatus(positioningContentOf(current)) !== 'missing') return
  await payload.updateGlobal({
    slug: 'positioning',
    data: positioningFixtureDoc(),
    overrideAccess: true,
    context: demoAudit(operator, 'Demo positioning applied'),
  })
}

/**
 * Fill the evidence bank, but only when it is completely empty.
 *
 * Merging is worse than useless here. Demo claims about a company that is not
 * yours are exactly the rows the writer is told it may state as fact, and an
 * operator who has entered one real claim must not find two invented ones
 * filed beside it.
 */
async function upsertEvidenceBank(payload: Payload, operator: Operator): Promise<void> {
  const current = await payload.findGlobal({
    slug: 'evidence-bank',
    depth: 0,
    overrideAccess: true,
  })
  if (!isEvidenceBankEmpty(evidenceBankContentOf(current))) return
  await payload.updateGlobal({
    slug: 'evidence-bank',
    data: evidenceBankFixtureDoc(),
    overrideAccess: true,
    context: demoAudit(operator, 'Demo evidence bank applied'),
  })
}

/**
 * Put the demo brand voice in so a new workspace can make its first piece
 * without writing a voice guide first.
 *
 * Create-only, for the same reason the audiences are: a voice carrying the
 * fixture's name may be one the operator rewrote word by word, and overwriting
 * it with the demo copy would throw away the most considered writing in the
 * workspace. It is also only created *active* when nothing else is — the
 * collection archives the previous active record when a new one activates, so
 * an unconditional active create would silently retire the operator's voice
 * mid-pipeline. With a voice already governing runs, the demo goes in as a
 * draft the operator can promote from the Brand voice page.
 */
async function activateDefaultBrandVoice(
  payload: Payload,
  operator: Operator,
): Promise<TenantActionResult> {
  try {
    const existing = await payload.find({
      collection: 'brand-voices',
      where: { name: { equals: BRAND_VOICE_FIXTURE.name } },
      limit: 1,
      depth: 0,
    })
    if (!existing.docs[0]) {
      const active = await payload.find({
        collection: 'brand-voices',
        where: { status: { equals: 'active' } },
        limit: 1,
        depth: 0,
      })
      // Same shape the seed writes; `source`/`onboardingStep` are what the
      // collection type requires beyond the voice content itself.
      await payload.create({
        collection: 'brand-voices',
        data: {
          ...BRAND_VOICE_FIXTURE,
          status: active.docs.length === 0 ? ('active' as const) : ('draft' as const),
          source: 'onboarding' as const,
          onboardingStep: 9,
        },
        context: demoAudit(operator, 'Demo brand voice added'),
        user: operator,
      })
    }
    revalidatePath('/admin')
    revalidatePath(HUB_PATH)
    revalidatePath('/admin/ops/setup/brand-voice')
    return { ok: true }
  } catch (e) {
    return { ok: false, error: errorMessage(e, 'Could not activate the default voice.') }
  }
}

/** What the runtime banner needs: live mode that cannot run, and why. */
export async function runtimeStatusAction(): Promise<{
  mode: 'mock' | 'live'
  /** False when a live run would fail. The banner shows nothing otherwise. */
  ready: boolean
  /** Environment variable names. */
  missing: string[]
  /** Everything else unmet, already phrased as an instruction. */
  problems: string[]
}> {
  // Mock mode never calls a provider, so there is nothing it could be missing
  // and the banner never shows: answer without reading anything.
  if (modeFromEnv(process.env) === 'mock') {
    return { mode: 'mock', ready: true, missing: [], problems: [] }
  }
  try {
    const { payload } = await requireUser('Sign in first.')
    const [models, profile] = await Promise.all([
      payload.findGlobal({ slug: 'llm-settings', depth: 0 }),
      payload.findGlobal({ slug: 'workspace-profile', select: { sitePages: false }, depth: 0 }),
    ])
    const readiness = evaluateRuntimeReadiness({
      env: process.env,
      models,
      profile: resolveWorkspaceProfile(profile, process.env, {
        mockDefault: modeFromEnv(process.env) === 'mock',
      }),
    })
    return {
      mode: readiness.mode,
      ready: readiness.runtime.ready,
      missing: readiness.runtime.missing,
      problems: readiness.runtime.problems,
    }
  } catch {
    // Nothing could be read, so nothing can be claimed: the banner stays away
    // rather than accusing a deploy it never saw.
    return { mode: 'mock', ready: true, missing: [], problems: [] }
  }
}

/**
 * One click from "nothing set up" to "can make a piece".
 *
 * Slice 2 gates content runs on a target domain and an active audience, which
 * would strand every existing workspace behind two forms it has never seen.
 * This writes the demo workspace instead: the profile where it is still blank,
 * the audience fixtures that are not there yet, the position when there is
 * none, the evidence bank when it is empty, and the default brand voice.
 * Everything it writes is an ordinary record the operator can edit or archive,
 * and nothing it writes replaces anything they have already written — the
 * button fills gaps, and pressing it twice is safe.
 */
export async function activateDefaultTenantAction(): Promise<TenantActionResult> {
  try {
    const { payload, user } = await requireUser('Sign in first.')
    // Four separate records, none of which reads another: filled together.
    await Promise.all([
      upsertWorkspaceProfile(payload, user),
      fillDemoIcps(payload, user),
      upsertPositioning(payload, user),
      upsertEvidenceBank(payload, user),
    ])
    // Reused rather than copied: the single-active cascade means two upserts
    // that disagreed about the fixture would keep archiving each other.
    const voice = await activateDefaultBrandVoice(payload, user)
    if (!voice.ok) return voice
    revalidatePath('/admin')
    revalidatePath(HUB_PATH)
    revalidatePath('/admin/ops/setup/workspace')
    revalidatePath('/admin/ops/setup/audiences')
    revalidatePath('/admin/ops/setup/positioning')
    revalidatePath('/admin/ops/setup/evidence')
    revalidatePath('/admin/ops/setup/brand-voice')
    return { ok: true }
  } catch (e) {
    return { ok: false, error: errorMessage(e, 'Could not set up the demo workspace.') }
  }
}
