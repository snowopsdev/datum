import { randomUUID } from 'node:crypto'

import { getPayload, type Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import config from '@/payload.config'
import type { GovernanceAudit } from '@/payload-types'

/**
 * The setup editors' save actions, against a real database.
 *
 * These actions exist to do two things a mocked payload cannot show: run the
 * collection and global hooks (the ICP activation gate, the single-primary
 * cascade, the evidence-bank ref counter) and write governance audit rows. So
 * only the two pieces of Next that a server action cannot have in vitest are
 * mocked — the request headers and the cache revalidation — and `getPayload`
 * hands back the real instance with `auth` stubbed to a seeded user.
 */

let payload: Payload
let user: { id: number; email: string }

const authStub = vi.fn(async () => ({ user }))

vi.mock('next/headers', () => ({ headers: vi.fn(async () => new Headers()) }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('payload', async (importOriginal) => {
  const actual = await importOriginal<typeof import('payload')>()
  return {
    ...actual,
    getPayload: async (args: Parameters<typeof actual.getPayload>[0]) => {
      const instance = await actual.getPayload(args)
      // A proxy rather than a copy: Payload's methods read `this.db`, so they
      // are bound back to the real instance and only `auth` is replaced.
      return new Proxy(instance, {
        get(target, prop, receiver) {
          if (prop === 'auth') return authStub
          const value = Reflect.get(target, prop, receiver)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    },
  }
})

const {
  activateDefaultTenantAction,
  archiveIcpAction,
  createIcpAction,
  deleteIcpDraftAction,
  saveAndActivateIcpAction,
  saveEvidenceBankAction,
  saveIcpAction,
  savePositioningAction,
  saveWorkspaceProfileAction,
} = await import('@/components/ops/tenantActions')

const { saveTemplateConfigAction } = await import('@/components/ops/templateActions')
const { evidenceSaveMessage, workspaceSaveMessage } = await import('@/components/ops/saveMessages')
const { emptyIcpContent, icpContentOf } = await import('@/lib/tenant/icp')
const { emptyPositioningContent } = await import('@/lib/tenant/positioning')
const { ICP_FIXTURE, ICP_FIXTURE_SECONDARY } = await import('@/lib/tenant/fixtures')

const createdIcpIds: number[] = []

/** A complete-enough audience: name, who, one pain, a mechanism. */
const completeIcp = (name: string) => ({
  ...emptyIcpContent(name),
  who: 'Runs content for a 60-person company with no writers.',
  pains: [
    {
      statement: 'Ships five pieces a month nobody can tell apart.',
      evidence: [],
      confidence: 'inference' as const,
    },
  ],
  solution: {
    mechanism: 'A pipeline that stops for a reviewer.',
    sampleLines: [],
    confidence: null,
  },
})

/** Re-activate the stored content, preserving edits while exercising the live endpoint. */
const saveAndActivateExisting = async (id: number, makePrimary = false) => {
  const doc = await payload.findByID({ collection: 'icps', id, depth: 0, overrideAccess: true })
  return saveAndActivateIcpAction(id, icpContentOf(doc), { makePrimary })
}

const auditRows = async (event: string) => {
  const { docs } = await payload.find({
    collection: 'governance-audit',
    where: { event: { equals: event } },
    depth: 0,
    limit: 10,
    sort: '-createdAt',
    overrideAccess: true,
  })
  return docs as GovernanceAudit[]
}

beforeAll(async () => {
  payload = await getPayload({ config })
  const email = `tenant-actions-${randomUUID().slice(0, 8)}@example.com`
  const created = await payload.create({
    collection: 'users',
    data: { email, password: randomUUID() },
    overrideAccess: true,
  })
  user = { id: created.id, email }
})

afterAll(async () => {
  for (const id of createdIcpIds) {
    await payload
      .update({
        collection: 'icps',
        id,
        data: { status: 'draft', primary: false },
        overrideAccess: true,
      })
      .catch(() => undefined)
    await payload.delete({ collection: 'icps', id, overrideAccess: true }).catch(() => undefined)
  }
  if (user) {
    await payload
      .delete({ collection: 'users', id: user.id, overrideAccess: true })
      .catch(() => undefined)
  }
})

describe('saveWorkspaceProfileAction', () => {
  it('normalises pasted URLs into bare domains, drops junk, and audits the change', async () => {
    const result = await saveWorkspaceProfileAction({
      companyName: '  Acme  ',
      targetDomain: 'https://Acme.example.com/pricing?utm=1',
      siteNotes: ' We sell to clinics. ',
      competitors: [
        { domain: 'HTTPS://Rival.example.com/', name: 'Rival' },
        { domain: 'rival.example.com', name: 'Duplicate' },
        { domain: 'localhost', name: 'Not a site' },
        { domain: 'other.example.com', name: '' },
      ],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    // What the save kept and dropped, so the editor can say so and show what was stored.
    expect(result.counts).toEqual({ competitors: 2, invalid: 1, duplicate: 1 })
    expect(workspaceSaveMessage(result.counts)).toBe(
      'Saved · 2 competitors kept, 1 invalid removed, 1 duplicate removed',
    )
    expect(result.saved).toMatchObject({
      companyName: 'Acme',
      targetDomain: 'acme.example.com',
      competitors: [
        { domain: 'rival.example.com', name: 'Rival' },
        { domain: 'other.example.com', name: 'other.example.com' },
      ],
    })
    expect(result.updatedAt).toEqual(expect.any(String))
    const doc = (await payload.findGlobal({
      slug: 'workspace-profile',
      depth: 0,
      overrideAccess: true,
    })) as {
      companyName?: string
      targetDomain?: string
      competitors?: { domain: string; name: string }[]
    }
    expect(doc.targetDomain).toBe('acme.example.com')
    expect(doc.companyName).toBe('Acme')
    expect(doc.competitors?.map((row) => row.domain)).toEqual([
      'rival.example.com',
      'other.example.com',
    ])
    // A competitor nobody named is called by its domain, so prose never has a blank.
    expect(doc.competitors?.[1]?.name).toBe('other.example.com')

    const rows = await auditRows('workspace_profile_updated')
    expect(rows.length).toBeGreaterThan(0)
    expect(rows[0].actor).toBe(user.email)
    expect(rows[0].summary).toContain('acme.example.com')
  })

  it('saves a blank form and reports against the resolved profile, not the fields', async () => {
    const result = await saveWorkspaceProfileAction({
      companyName: '',
      targetDomain: '',
      siteNotes: '',
      competitors: [],
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const doc = (await payload.findGlobal({
      slug: 'workspace-profile',
      depth: 0,
      overrideAccess: true,
    })) as { targetDomain?: string; competitors?: unknown[] }
    expect(doc.targetDomain).toBe('')
    expect(doc.competitors ?? []).toHaveLength(0)
    // Nothing is outstanding even so: the problems come from the *resolved*
    // profile, and a mock run falls back to the demo domain and competitors.
    // Clearing the fields is not the same as blocking a run.
    expect(result.problems).toEqual([])

    // Put the workspace back, because every other spec in this suite shares
    // one database and several of them resolve this global.
    await saveWorkspaceProfileAction({
      companyName: 'Acme',
      targetDomain: 'acme.example.com',
      siteNotes: '',
      competitors: [{ domain: 'rival.example.com', name: 'Rival' }],
    })
  })
})

describe('audience lifecycle', () => {
  it('creates a draft, saves it, activates, moves primary, and archives', async () => {
    const nameA = `Editor ${randomUUID().slice(0, 8)}`
    const created = await createIcpAction(completeIcp(nameA))
    expect(created.ok).toBe(true)
    if (!created.ok) return
    createdIcpIds.push(created.id)

    const saved = await saveIcpAction(created.id, {
      ...completeIcp(nameA),
      who: 'Owns content for a 60-person company.',
    })
    expect(saved).toMatchObject({ ok: true, problems: [], dropped: 0 })

    const activated = await saveAndActivateExisting(created.id)
    expect(activated.ok).toBe(true)
    const afterActivation = await payload.findByID({
      collection: 'icps',
      id: created.id,
      depth: 0,
      overrideAccess: true,
    })
    expect(afterActivation.status).toBe('active')
    expect(afterActivation.activatedBy).toBe(user.email)

    // A second audience, activated and then made primary: the cascade has to
    // move the flag rather than leave two.
    const nameB = `Founder ${randomUUID().slice(0, 8)}`
    const second = await createIcpAction(completeIcp(nameB))
    expect(second.ok).toBe(true)
    if (!second.ok) return
    createdIcpIds.push(second.id)
    expect((await saveAndActivateExisting(second.id)).ok).toBe(true)
    expect((await saveAndActivateExisting(second.id, true)).ok).toBe(true)

    const first = await payload.findByID({
      collection: 'icps',
      id: created.id,
      depth: 0,
      overrideAccess: true,
    })
    const other = await payload.findByID({
      collection: 'icps',
      id: second.id,
      depth: 0,
      overrideAccess: true,
    })
    expect(other.primary).toBe(true)
    expect(first.primary).toBe(false)

    const archived = await archiveIcpAction(second.id)
    expect(archived).toMatchObject({ ok: true })
    const afterArchive = await payload.findByID({
      collection: 'icps',
      id: second.id,
      depth: 0,
      overrideAccess: true,
    })
    expect(afterArchive.status).toBe('archived')
    expect(afterArchive.primary).toBe(false)

    expect((await auditRows('icp_activated')).length).toBeGreaterThan(0)
  })

  it('returns the audience as stored: its new id, and a blank name as Untitled audience', async () => {
    const created = await createIcpAction({ ...emptyIcpContent(''), who: 'Somebody.' })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    createdIcpIds.push(created.id)
    expect(created.saved.id).toBe(created.id)
    expect(created.saved.name).toBe('Untitled audience')

    const saved = await saveIcpAction(created.id, { ...created.saved, name: '' })
    expect(saved.ok).toBe(true)
    if (!saved.ok) return
    expect(saved.saved.name).toBe('Untitled audience')
    expect(saved.saved.id).toBe(created.id)
  })

  it('surfaces the activation gate’s own words instead of throwing', async () => {
    const created = await createIcpAction({
      ...emptyIcpContent(`Half done ${randomUUID().slice(0, 8)}`),
      who: 'Somebody.',
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    createdIcpIds.push(created.id)

    const result = await saveAndActivateExisting(created.id)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toContain('Cannot activate audience')
    expect(result.error).toContain('Add at least one pain statement')
  })

  it('deletes a draft and refuses to delete an active audience', async () => {
    const draft = await createIcpAction(completeIcp(`Throwaway ${randomUUID().slice(0, 8)}`))
    expect(draft.ok).toBe(true)
    if (!draft.ok) return
    expect(await deleteIcpDraftAction(draft.id)).toEqual({ ok: true })

    const active = await createIcpAction(completeIcp(`Kept ${randomUUID().slice(0, 8)}`))
    expect(active.ok).toBe(true)
    if (!active.ok) return
    createdIcpIds.push(active.id)
    await saveAndActivateExisting(active.id)
    const refused = await deleteIcpDraftAction(active.id)
    expect(refused.ok).toBe(false)
    if (refused.ok) return
    expect(refused.error).toContain('Only draft audiences can be deleted')
  })
})

describe('saveAndActivateIcpAction', () => {
  it('creates, activates, and marks primary in one call', async () => {
    const name = `Save-activate ${randomUUID().slice(0, 8)}`
    const saved = await saveAndActivateIcpAction(null, completeIcp(name), { makePrimary: true })
    expect(saved.ok).toBe(true)
    if (!saved.ok) return
    createdIcpIds.push(saved.id)
    expect(saved.status).toBe('active')
    expect(saved.primary).toBe(true)

    const doc = await payload.findByID({
      collection: 'icps',
      id: saved.id,
      depth: 0,
      overrideAccess: true,
    })
    expect(doc.status).toBe('active')
    expect(doc.primary).toBe(true)
    expect(
      (await auditRows('icp_activated')).some((row) => row.summary?.includes('activated')),
    ).toBe(true)
  })

  it('updates an existing draft, then activates and marks it primary', async () => {
    const name = `Save-activate update ${randomUUID().slice(0, 8)}`
    const created = await createIcpAction(completeIcp(name))
    expect(created.ok).toBe(true)
    if (!created.ok) return
    createdIcpIds.push(created.id)

    const saved = await saveAndActivateIcpAction(
      created.id,
      { ...completeIcp(name), who: 'Owns content for a 200-person company.' },
      { makePrimary: true },
    )
    expect(saved).toMatchObject({ ok: true, id: created.id, status: 'active', primary: true })

    const doc = await payload.findByID({
      collection: 'icps',
      id: created.id,
      depth: 0,
      overrideAccess: true,
    })
    expect(doc.who).toBe('Owns content for a 200-person company.')
    expect(doc.status).toBe('active')
    expect(doc.primary).toBe(true)
  })

  it('leaves primary alone when another audience already holds it and makePrimary is false', async () => {
    const alreadyActive = await createIcpAction(
      completeIcp(`Incumbent ${randomUUID().slice(0, 8)}`),
    )
    expect(alreadyActive.ok).toBe(true)
    if (!alreadyActive.ok) return
    createdIcpIds.push(alreadyActive.id)
    expect((await saveAndActivateExisting(alreadyActive.id)).ok).toBe(true)
    // Made primary explicitly rather than relying on the gate's
    // first-activation auto-primary: other specs in this file leave their
    // own audiences active, so "no other active audience" cannot be assumed.
    expect((await saveAndActivateExisting(alreadyActive.id, true)).ok).toBe(true)

    const name = `Save-activate no-primary ${randomUUID().slice(0, 8)}`
    const saved = await saveAndActivateIcpAction(null, completeIcp(name), { makePrimary: false })
    expect(saved.ok).toBe(true)
    if (!saved.ok) return
    createdIcpIds.push(saved.id)
    expect(saved.status).toBe('active')
    expect(saved.primary).toBe(false)

    const incumbent = await payload.findByID({
      collection: 'icps',
      id: alreadyActive.id,
      depth: 0,
      overrideAccess: true,
    })
    expect(incumbent.primary).toBe(true)
  })

  it('surfaces the activation gate’s error instead of throwing, and still returns the created id', async () => {
    const result = await saveAndActivateIcpAction(
      null,
      emptyIcpContent(`Half done ${randomUUID().slice(0, 8)}`),
      { makePrimary: false },
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error).toContain('Cannot activate audience')

    // The create still went through; the gate only rejects the activation
    // step, so the draft the operator was mid-typing is not lost — and its id
    // comes back so the editor can adopt it instead of creating a duplicate
    // on the next save.
    expect(result.id).toEqual(expect.any(Number))
    const savedId = result.id as number
    createdIcpIds.push(savedId)

    const doc = await payload.findByID({
      collection: 'icps',
      id: savedId,
      depth: 0,
      overrideAccess: true,
    })
    expect(doc.status).toBe('draft')
  })

  it('audits an activation and a primary-set only once across two save-and-activate calls', async () => {
    const forRecord = (rows: GovernanceAudit[], recordId: number) =>
      rows.filter((row) => row.subject?.relationTo === 'icps' && row.subject.value === recordId)

    const name = `Save-activate idempotent ${randomUUID().slice(0, 8)}`
    const first = await saveAndActivateIcpAction(null, completeIcp(name), { makePrimary: true })
    expect(first.ok).toBe(true)
    if (!first.ok) return
    createdIcpIds.push(first.id)

    expect(forRecord(await auditRows('icp_activated'), first.id)).toHaveLength(1)
    expect(forRecord(await auditRows('icp_primary_set'), first.id)).toHaveLength(1)

    // Same id, already active and already primary: pressing "Save and
    // activate" again edits the fields but must not re-audit a transition
    // that did not happen.
    const second = await saveAndActivateIcpAction(
      first.id,
      { ...completeIcp(name), who: 'Owns content for a 400-person company.' },
      { makePrimary: true },
    )
    expect(second).toMatchObject({ ok: true, id: first.id, status: 'active', primary: true })

    expect(forRecord(await auditRows('icp_activated'), first.id)).toHaveLength(1)
    expect(forRecord(await auditRows('icp_primary_set'), first.id)).toHaveLength(1)

    const doc = await payload.findByID({
      collection: 'icps',
      id: first.id,
      depth: 0,
      overrideAccess: true,
    })
    expect(doc.who).toBe('Owns content for a 400-person company.')
  })
})

/**
 * "Start with the demo workspace" fills the gaps and touches nothing else.
 *
 * The button exists so a new workspace can make its first piece without filling
 * in four forms, and an operator who has done some of that work will press it
 * for the rest. Everything it writes has to be create-only: an audience is the
 * most considered thing in the workspace, and one overwritten by a demo fixture
 * is gone.
 */
describe('activateDefaultTenantAction', () => {
  const findByName = async (name: string) => {
    const { docs } = await payload.find({
      collection: 'icps',
      where: { name: { equals: name } },
      limit: 1,
      depth: 0,
      overrideAccess: true,
    })
    return docs[0]
  }

  const removeFixtureIcps = async () => {
    for (const name of [ICP_FIXTURE.name, ICP_FIXTURE_SECONDARY.name]) {
      const doc = await findByName(name)
      if (!doc) continue
      await payload
        .update({
          collection: 'icps',
          id: doc.id,
          data: { status: 'draft', primary: false },
          overrideAccess: true,
        })
        .catch(() => undefined)
      await payload
        .delete({ collection: 'icps', id: doc.id, overrideAccess: true })
        .catch(() => undefined)
    }
  }

  it('leaves an edited audience of the same name exactly as it was', async () => {
    await removeFixtureIcps()
    // The demo audience, taken over and rewritten: same name, the operator's
    // words, and archived because they are not using it this quarter.
    const mine = await payload.create({
      collection: 'icps',
      overrideAccess: true,
      data: {
        ...completeIcp(ICP_FIXTURE.name),
        who: 'My own words about my own buyer.',
        status: 'draft',
        primary: false,
      } as never,
    })
    createdIcpIds.push(mine.id)

    // And a real, active, primary audience of their own that the cascade must
    // not be allowed to demote.
    const theirs = await createIcpAction(completeIcp(`Mine ${randomUUID().slice(0, 8)}`))
    expect(theirs.ok).toBe(true)
    if (!theirs.ok) return
    createdIcpIds.push(theirs.id)
    await saveAndActivateExisting(theirs.id)
    await saveAndActivateExisting(theirs.id, true)

    expect(await activateDefaultTenantAction()).toEqual({ ok: true })

    const after = await payload.findByID({
      collection: 'icps',
      id: mine.id,
      depth: 0,
      overrideAccess: true,
    })
    expect(after.who).toBe('My own words about my own buyer.')
    expect(after.status).toBe('draft')
    expect(after.primary).toBe(false)

    const stillPrimary = await payload.findByID({
      collection: 'icps',
      id: theirs.id,
      depth: 0,
      overrideAccess: true,
    })
    expect(stillPrimary.status).toBe('active')
    expect(stillPrimary.primary).toBe(true)

    // The audience it did create goes in as a draft, because activating it
    // would have moved `primary` off the one they chose.
    const secondary = await findByName(ICP_FIXTURE_SECONDARY.name)
    expect(secondary?.status).toBe('draft')
    expect(secondary?.primary).toBe(false)
    if (secondary) createdIcpIds.push(secondary.id)
  })

  it('creates both demo audiences, active and primary, when nothing is active', async () => {
    await removeFixtureIcps()
    // Park every audience this suite has made, so the workspace really has
    // nothing live — the state a brand-new install is in.
    const { docs: live } = await payload.find({
      collection: 'icps',
      where: { status: { equals: 'active' } },
      depth: 0,
      pagination: false,
      overrideAccess: true,
    })
    for (const doc of live) {
      await payload.update({
        collection: 'icps',
        id: doc.id,
        data: { status: 'draft', primary: false },
        overrideAccess: true,
      })
    }

    expect(await activateDefaultTenantAction()).toEqual({ ok: true })

    const primary = await findByName(ICP_FIXTURE.name)
    const secondary = await findByName(ICP_FIXTURE_SECONDARY.name)
    if (primary) createdIcpIds.push(primary.id)
    if (secondary) createdIcpIds.push(secondary.id)
    expect(primary?.status).toBe('active')
    expect(primary?.primary).toBe(true)
    expect(secondary?.status).toBe('active')
    expect(secondary?.primary).toBe(false)

    // Pressing it twice changes nothing, which is the point of create-only.
    await payload.update({
      collection: 'icps',
      id: primary!.id,
      data: { who: 'Edited after the first press.' },
      overrideAccess: true,
    })
    expect(await activateDefaultTenantAction()).toEqual({ ok: true })
    const again = await findByName(ICP_FIXTURE.name)
    expect(again?.id).toBe(primary?.id)
    expect(again?.who).toBe('Edited after the first press.')
    const { totalDocs } = await payload.find({
      collection: 'icps',
      where: { name: { equals: ICP_FIXTURE.name } },
      depth: 0,
      limit: 0,
      overrideAccess: true,
    })
    expect(totalDocs).toBe(1)
  })
})

describe('savePositioningAction', () => {
  it('saves what is written and reports the rest', async () => {
    const result = await savePositioningAction({
      ...emptyPositioningContent(),
      category: 'Content pipelines',
      activePosition: 'the pipeline with a reviewer gate',
      coreClaims: [{ claim: 'Every claim carries its evidence.', evidenceRef: '[e4]' }],
      // An empty date must reach Postgres as null, not ''.
      openRulings: [{ question: 'Agent or pipeline?', status: 'open', ruling: '', ruledAt: '' }],
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    // Nothing was left out of this one, and what comes back is what was stored.
    expect(result.dropped).toBe(0)
    expect(result.saved.category).toBe('Content pipelines')
    expect(result.saved.coreClaims[0]?.evidenceRef).toBe('E4')
    expect(result.problems).toContain('Write the customer promise')
    expect(result.problems.some((p) => p.startsWith('Write exactly three core claims'))).toBe(true)

    const doc = (await payload.findGlobal({
      slug: 'positioning',
      depth: 0,
      overrideAccess: true,
    })) as { category?: string; coreClaims?: { evidenceRef?: string }[] }
    expect(doc.category).toBe('Content pipelines')
    // The parser strips the brackets and upper-cases, so `[e4]` and `E4` are
    // the same entry however it was typed.
    expect(doc.coreClaims?.[0]?.evidenceRef).toBe('E4')
    expect((await auditRows('positioning_updated')).length).toBeGreaterThan(0)
  })
})

describe('saves that parse what they are sent report what the parser left out', () => {
  it('positioning: an empty core claim is counted and gone from what comes back', async () => {
    const result = await savePositioningAction({
      ...emptyPositioningContent(),
      category: 'Content pipelines',
      coreClaims: [
        { claim: 'Every claim carries its evidence.', evidenceRef: 'E4' },
        { claim: '   ', evidenceRef: '' },
      ],
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.dropped).toBe(1)
    expect(result.saved.coreClaims).toHaveLength(1)
  })

  it('audience: an empty pain is counted and gone from what comes back', async () => {
    const created = await createIcpAction({
      ...completeIcp(`Dropped rows ${randomUUID().slice(0, 6)}`),
      pains: [
        { statement: 'Ships five pieces a month.', evidence: [], confidence: 'inference' },
        { statement: '  ', evidence: [], confidence: 'inference' },
      ],
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    createdIcpIds.push(created.id)
    expect(created.dropped).toBe(1)
    expect(created.saved.pains).toHaveLength(1)
    expect(created.updatedAt).toEqual(expect.any(String))
  })
})

describe('saveEvidenceBankAction', () => {
  it('keeps saved refs and lets the hook mint one for a new row', async () => {
    const first = await saveEvidenceBankAction({
      verifiedClaims: [
        {
          claim: 'Reviewers approve 92% of briefs unchanged.',
          primarySource: 'Internal analytics',
          sourceUrl: '',
          sourceDate: '',
          sampleOrMethod: '412 briefs',
          verificationDepth: 'self_reported',
          limits: 'Approval, not quality.',
          clearedSurfaces: [],
          recheckAt: '',
        },
      ],
      facts: [],
      rejectedClaims: [],
    })
    expect(first.ok).toBe(true)

    const afterFirst = (await payload.findGlobal({
      slug: 'evidence-bank',
      depth: 0,
      overrideAccess: true,
    })) as { verifiedClaims?: { ref: string; claim: string }[] }
    const assigned = afterFirst.verifiedClaims?.[0]?.ref
    expect(assigned).toMatch(/^E\d+$/)

    // The saved row goes back with its ref; the new one carries none.
    const second = await saveEvidenceBankAction({
      verifiedClaims: (afterFirst.verifiedClaims ?? []).map((row) => ({
        ...row,
        primarySource: '',
        sourceUrl: '',
        sourceDate: '',
        sampleOrMethod: '',
        verificationDepth: 'self_reported' as const,
        limits: '',
        clearedSurfaces: [],
        recheckAt: '',
      })),
      facts: [
        { fact: 'Founded in 2024.', source: 'About page', owner: 'ops', lastConfirmedAt: '' },
      ],
      rejectedClaims: [],
    })
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.counts).toEqual({ claims: 1, facts: 1, rejected: 0, skipped: 0 })
    // The action hands back the saved document, which is how the editor shows
    // a just-typed row the ref a draft would cite it by.
    expect(second.saved.facts[0]?.ref).toMatch(/^F\d+$/)
    expect(second.saved.verifiedClaims[0]?.ref).toBe(assigned)

    const afterSecond = (await payload.findGlobal({
      slug: 'evidence-bank',
      depth: 0,
      overrideAccess: true,
    })) as { verifiedClaims?: { ref: string }[]; facts?: { ref: string }[] }
    expect(afterSecond.verifiedClaims?.[0]?.ref).toBe(assigned)
    const factRef = afterSecond.facts?.[0]?.ref ?? ''
    expect(factRef).toMatch(/^F\d+$/)
    // Never reused: the fact's number is past the claim's.
    expect(Number(factRef.slice(1))).toBeGreaterThan(Number((assigned ?? 'E0').slice(1)))
    expect((await auditRows('evidence_bank_updated')).length).toBeGreaterThan(0)
  })

  it('drops a row with no text rather than saving a blank claim', async () => {
    const result = await saveEvidenceBankAction({
      verifiedClaims: [],
      facts: [],
      rejectedClaims: [{ claim: '   ', status: 'rejected', reason: 'typo', replacement: '' }],
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    // ...and says so, rather than reporting a clean save.
    expect(result.counts).toEqual({ claims: 0, facts: 0, rejected: 0, skipped: 1 })
    expect(evidenceSaveMessage(result.counts)).toBe('Saved · 0 claims, 1 empty row skipped')
    const doc = (await payload.findGlobal({
      slug: 'evidence-bank',
      depth: 0,
      overrideAccess: true,
    })) as { rejectedClaims?: unknown[] }
    expect(doc.rejectedClaims ?? []).toHaveLength(0)
  })
})

describe('saveTemplateConfigAction', () => {
  // A thrown server-action error is redacted in a production build, so a write
  // Payload refuses has to come back as a value the editor can show.
  it('answers a refused write with { ok: false, error } instead of throwing', async () => {
    const result = await saveTemplateConfigAction(
      2_000_000_000,
      {
        companyMentions: 'mention',
        dos: [],
        donts: [],
        requiredSections: [],
        seoSpec: {
          titleTagMaxLength: 60,
          metaDescriptionMaxLength: 160,
          headingStructureRules: '',
          faqRequired: true,
          faqMinQuestions: 3,
          faqMaxQuestions: 6,
          ogTagsRequired: true,
        },
      },
      null,
    )
    // Payload's own refusal (no such template), not a generic fallback.
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/not found/i) })
    expect(result.ok === false && result.error.length).toBeGreaterThan(0)
  })

  it('counts the blank lines it left out and returns the stored version', async () => {
    // Its own template: CI's database is not seeded, and a seeded one is not
    // this test's to edit.
    const template = await payload.create({
      collection: 'templates',
      data: { name: `Save counts ${Date.now()}` },
      overrideAccess: true,
    })
    const input = {
      companyMentions: 'mention' as const,
      dos: ['Name the tool', '', '   '],
      donts: ['Hype'],
      requiredSections: ['', 'Verdict'],
      seoSpec: {
        titleTagMaxLength: 60,
        metaDescriptionMaxLength: 160,
        headingStructureRules: '',
        faqRequired: true,
        faqMinQuestions: 3,
        faqMaxQuestions: 6,
        ogTagsRequired: true,
      },
    }
    try {
      const result = await saveTemplateConfigAction(template.id, input, template.updatedAt)
      if (!result.ok) throw new Error(result.error)
      const stale = await saveTemplateConfigAction(
        template.id,
        { ...input, outline: 'stale edit' },
        template.updatedAt,
      )
      expect(stale).toMatchObject({ ok: false, error: expect.stringMatching(/newer version/) })
      expect(result.dropped).toBe(3)
      expect(result.updatedAt).toEqual(expect.any(String))
      // The template as stored, for the editor to show.
      expect(result.template.dos).toEqual(['Name the tool'])
      expect(result.template.requiredSections).toEqual(['Verdict'])
      expect(result.template.updatedAt).toBe(result.updatedAt)
      const saved = await payload.findByID({
        collection: 'templates',
        id: template.id,
        depth: 0,
        overrideAccess: true,
      })
      expect(saved.dos?.map((row) => row.text)).toEqual(['Name the tool'])
      expect(saved.requiredSections?.map((row) => row.heading)).toEqual(['Verdict'])
    } finally {
      await payload.delete({ collection: 'templates', id: template.id, overrideAccess: true })
    }
  })
})
