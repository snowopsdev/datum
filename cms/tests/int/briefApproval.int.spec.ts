import { randomUUID } from 'node:crypto'
import { getPayload, type Payload, type TypedUser } from 'payload'
import { beforeAll, expect, it, vi } from 'vitest'

import { approveBriefAction, saveBriefAction } from '@/components/ops/briefActions'
import { resolveWorkspaceProfile } from '@/lib/tenant'
import { evaluateWorkspaceReadiness } from '@/lib/workspaceReadiness'
import config from '@/payload.config'

let payload: Payload
let templateId: number
const user = { collection: 'users', id: 1, email: 'brief@test.local' } as TypedUser
const edits = { angle: 'New angle', notes: '', audience: 'Editors', icpId: null, sections: [] }

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/requireUser', () => ({ requireUser: async () => ({ payload, user }) }))
vi.mock('@/lib/loadWorkspaceReadiness', () => ({
  loadWorkspaceSetup: async () => ({
    icps: [],
    readiness: evaluateWorkspaceReadiness({
      env: { MOCK_MODE: 'true' },
      models: null,
      activeVoice: { id: 1, updatedAt: new Date(0).toISOString() },
      templates: [{ id: templateId, name: 'Guide', updatedAt: new Date(0).toISOString() }],
      profile: resolveWorkspaceProfile(null, {}, { mockDefault: true }),
      icps: [{ id: 5, updatedAt: new Date(0).toISOString(), name: 'Demo', primary: true }],
      positioning: { content: null, updatedAt: null },
      evidenceBank: { content: null, updatedAt: null },
    }),
  }),
}))

beforeAll(async () => {
  payload = await getPayload({ config })
  const template = await payload.create({
    collection: 'templates',
    data: { name: `Brief ${randomUUID()}` },
  })
  templateId = template.id
})

const makeBrief = () =>
  payload.create({
    collection: 'articles',
    data: {
      keyword: randomUUID(),
      template: templateId,
      status: 'brief_review',
      brief: { angle: 'Original' },
    },
  })

it('rolls back the approval, audit and run on queue failure, then lets the editor retry', async () => {
  const article = await makeBrief()
  const approve = () =>
    approveBriefAction(article.id, edits, { loadedUpdatedAt: article.updatedAt })
  const read = () => payload.findByID({ collection: 'articles', id: article.id, depth: 0 })
  const audits = () =>
    payload.count({
      collection: 'article-audit',
      where: {
        and: [{ article: { equals: article.id } }, { event: { equals: 'brief_approved' } }],
      },
    })
  const runs = () =>
    payload.count({ collection: 'pipeline-runs', where: { articles: { in: [article.id] } } })
  const queue = vi
    .spyOn(payload.jobs, 'queue')
    .mockRejectedValueOnce(new Error('Queue unavailable'))
  try {
    expect(await approve()).toEqual({ ok: false, error: 'Queue unavailable' })
  } finally {
    queue.mockRestore()
  }
  expect(await read()).toMatchObject({ status: 'brief_review', brief: { angle: 'Original' } })
  expect((await audits()).totalDocs).toBe(0)
  expect((await runs()).totalDocs).toBe(0)

  const result = await approve()
  if (!result.ok || !result.runId) throw new Error(result.ok ? 'Missing run id' : result.error)
  const where = { 'input.runId': { equals: result.runId } }
  try {
    expect(await read()).toMatchObject({ status: 'researched', brief: { angle: edits.angle } })
    expect((await audits()).totalDocs).toBe(1)
    expect((await runs()).totalDocs).toBe(1)
    expect((await payload.count({ collection: 'payload-jobs', where })).totalDocs).toBe(1)
  } finally {
    await payload.delete({ collection: 'payload-jobs', where })
    await payload.delete({
      collection: 'pipeline-runs',
      where: { runId: { equals: result.runId } },
    })
  }
})

it('accepts exactly one concurrent save for a given version of a brief', async () => {
  const article = await makeBrief()
  const results = await Promise.all(
    ['A', 'B'].map((angle) => saveBriefAction(article.id, { ...edits, angle }, article.updatedAt)),
  )
  expect(results.filter((result) => result.ok)).toHaveLength(1)
  expect(results).toContainEqual({ ok: false, error: expect.stringContaining('Reload') })
})
