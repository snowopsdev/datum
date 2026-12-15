import { randomUUID } from 'node:crypto'
import { sql } from '@payloadcms/db-postgres'
import { createLocalReq, type Payload, type TypedUser } from 'payload'
import { beforeAll, afterAll, expect, it, vi } from 'vitest'
import { opsPayload, ensureRunReadiness, retireArticles } from '../helpers/seedContentOps'
import { loadDashboard, loadCostLedger } from '@/lib/reportQueries'
import { plainTextToLexical } from '@/lib/lexicalHtml'
import { readAuditPage } from '@/components/ops/auditPage'
import { loadWorkspaceSetup } from '@/lib/loadWorkspaceReadiness'
import { createPipelineRun } from '@/lib/createPipelineRun'
import { restartSampleAction } from '@/components/ops/actions'
import { verifyRunModels } from '../../../pipeline/src/runContext'

let payload: Payload, user: TypedUser
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/requireUser', () => ({ requireUser: async () => ({ payload, user }) }))
const ids: number[] = []
beforeAll(async () => {
  vi.stubEnv('MOCK_MODE', 'true')
  payload = await opsPayload()
  user = {
    ...(await payload.create({
      collection: 'users',
      data: { email: `${randomUUID()}@test.local`, password: 'local-datum-test' },
    })),
    collection: 'users',
  }
})
afterAll(async () => {
  vi.unstubAllEnvs()
  await retireArticles(payload, ids)
  await payload.delete({ collection: 'users', id: user.id })
})
async function create(keyword: string, template?: number) {
  const article = await payload.create({
    collection: 'articles',
    data: { keyword, template, status: 'topic_selected' },
  })
  ids.push(article.id)
  return article
}
it('keeps one keyword owner across case, whitespace, a racing insert and archive', async () => {
  const term = randomUUID()
  const results = await Promise.allSettled([
    create(`${term}   Espresso`),
    create(` ${term} ESPRESSO `),
  ])
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
  const owner = (
    await payload.find({
      collection: 'articles',
      where: { keywordKey: { equals: term + ' espresso' } },
    })
  ).docs[0]
  expect(owner).toBeTruthy()
  await payload.update({
    collection: 'articles',
    id: owner.id,
    data: { archived: true, keywordKey: 'forged' },
  })
  await expect(create(term + ' espresso')).rejects.toThrow()
})

it('advances the audit cursor across tied timestamps without repeating rows after an insert', async () => {
  const { id } = await create(randomUUID())
  await payload.db.drizzle
    .execute(sql`INSERT INTO article_audit (article_id,event,summary,actor_type,actor,created_at)
  SELECT ${id},'test','test','system','test','2020-01-01' FROM generate_series(1,112)`)
  await payload.db.drizzle
    .execute(sql`INSERT INTO cost_log(article_id,stage,pipeline_run_id,created_at)
  SELECT ${id},'generate',${randomUUID()},'2020-01-01' FROM generate_series(1,116)`)
  let page = await readAuditPage(payload, user, id)
  const expected = page.total
  expect(expected).toBeGreaterThanOrEqual(228)
  const seen = new Set(page.entries.map((row) => row.id))
  const newest = await payload.create({
    collection: 'article-audit',
    data: { article: id, event: 'new', summary: 'new', actor: 'test', actorType: 'system' },
  })
  for (let i = 0; page.more && i < 10; i++) {
    const last = page.entries.at(-1)!
    page = await readAuditPage(payload, user, id, { createdAt: last.createdAt, ...last.source })
    for (const entry of page.entries) {
      expect(seen.has(entry.id)).toBe(false)
      seen.add(entry.id)
    }
  }
  expect(seen.has(`audit-${newest.id}`)).toBe(false)
  expect(seen.size).toBe(expected)
})

it('reports pre-QA provider costs and simulated rows separately, with a bounded first page', async () => {
  const req = await createLocalReq({ user }, payload)
  const before = await loadDashboard(req, undefined, 1, 1)
  const { id } = await create(randomUUID())
  for (const [provider, costUsd] of [
    ['mock', 1.25],
    ['anthropic', 0.555],
  ] as const) {
    await payload.create({
      collection: 'cost-log',
      data: {
        article: id,
        pipelineRunId: randomUUID(),
        stage: 'claimExtraction',
        provider,
        costUsd,
      },
    })
  }
  for (let i = 0; i < 10; i++) {
    const a = await payload.create({
      collection: 'articles',
      data: { keyword: randomUUID(), status: 'needs_revision' },
    })
    ids.push(a.id)
  }
  const result = await loadDashboard(req, undefined, 1, 1)
  const cli = await loadCostLedger(payload.db)
  expect(result.ledger.unpublishedSpend).toBeCloseTo(cli.unpublishedSpend)
  expect(result.ledger.unpublishedSpend - before.ledger.unpublishedSpend).toBeCloseTo(0.555)
  expect(result.ledger.simulatedUsd - before.ledger.simulatedUsd).toBeCloseTo(1.25)
  expect(result.summary.failures).toHaveLength(8)
  expect(result.summary.failureCount - before.summary.failureCount).toBe(10)
  const next = await loadDashboard(req, undefined, 2, 1)
  expect(next.summary.failures.length).toBeGreaterThan(0)
  expect(
    next.summary.failures.every((f) => !result.summary.failures.some((r) => r.id === f.id)),
  ).toBe(true)
})

it('executes a selected job with traceable model revisions and rejects a changed live confirmation', async () => {
  await ensureRunReadiness(payload)
  const template = await payload.create({ collection: 'templates', data: { name: randomUUID() } })
  const article = await create(randomUUID(), template.id)
  const runId = randomUUID()
  const settings = await payload.findGlobal({ slug: 'llm-settings' })
  const { readiness } = await loadWorkspaceSetup(payload)
  expect(readiness.mode).toBe('mock')
  const original = readiness.content.models.find((m) => m.stage === 'claimExtraction')!.model
  const model = original === 'claude-haiku-4-5' ? 'claude-opus-5' : 'claude-haiku-4-5'
  try {
    await createPipelineRun(payload, user, {
      runId,
      source: 'selected',
      templateId: template.id,
      requestedBy: user.email,
      articleIds: [article.id],
      count: 1,
      readiness,
    })
    const job = (
      await payload.find({
        collection: 'payload-jobs',
        where: { 'input.runId': { equals: runId } },
        limit: 1,
      })
    ).docs[0]
    const queued = await loadDashboard(await createLocalReq({ user }, payload), undefined, 1, 1)
    expect(queued.health.find((h) => h.queue === 'content')?.waiting).toBeGreaterThan(0)
    await payload.updateGlobal({ slug: 'llm-settings', data: { claimExtractionModel: model } })
    await payload.jobs.runByID({ id: job.id, silent: true })
    const run = (
      await payload.find({ collection: 'pipeline-runs', where: { runId: { equals: runId } } })
    ).docs[0]
    expect(run.status, run.errorSummary ?? 'job failed').toBe('succeeded')
    expect(run.configSnapshot).toMatchObject({
      models: expect.arrayContaining([
        expect.objectContaining({ stage: 'claimExtraction', model: original }),
      ]),
    })
    expect(run.executionSnapshot).toMatchObject({
      models: { claimExtraction: model },
      templates: [{ id: template.id, updatedAt: template.updatedAt }],
    })
    const calls = await payload.find({
      collection: 'cost-log',
      where: { pipelineRunId: { equals: runId }, stage: { equals: 'claimExtraction' } },
    })
    expect(calls.docs.length).toBeGreaterThan(0)
    expect(calls.docs.every((c) => c.model === model && c.provider === 'mock')).toBe(true)
    const dashboard = await loadDashboard(await createLocalReq({ user }, payload), undefined, 1, 1)
    expect(dashboard.health.find((h) => h.queue === 'content')?.lastSuccess).toBeTruthy()
    const effective = { mode: 'live' as const, models: { claimExtraction: model } as never }
    const liveIntent = { mode: 'live', models: [{ stage: 'claimExtraction', model: original }] }
    expect(() => verifyRunModels(liveIntent, effective)).toThrow(/changed after queueing/)
    expect(() =>
      verifyRunModels({ mode: 'live', models: [{ stage: 'claimExtraction', model }] }, effective),
    ).not.toThrow()
    expect(() => verifyRunModels(run.configSnapshot, effective)).toThrow(/changed after queueing/)
    const stored = await payload.findByID({ collection: 'articles', id: article.id })
    expect(stored.pipelineMode).toBe('mock')
    expect(stored.status).toBe('brief_review')
  } finally {
    await payload.updateGlobal({
      slug: 'llm-settings',
      data: { claimExtractionModel: settings.claimExtractionModel ?? null },
    })
    await payload.delete({
      collection: 'payload-jobs',
      where: { 'input.runId': { equals: runId } },
    })
    await payload.delete({ collection: 'pipeline-runs', where: { runId: { equals: runId } } })
  }
}, 30000)

it('recovers an archived demo publication without making it public again', async () => {
  const { id } = await payload.create({
    collection: 'articles',
    data: {
      keyword: randomUUID(),
      title: 'Demo',
      status: 'published',
      body: plainTextToLexical('Sample draft') as never,
    },
    context: { pipelineMode: 'mock' },
  })
  ids.push(id)
  const archived = await payload.update({ collection: 'articles', id, data: { archived: true } })
  vi.stubEnv('MOCK_MODE', 'false')
  try {
    await expect(
      payload.update({ collection: 'articles', id, data: { archived: false } }),
    ).rejects.toThrow(/Sample content/)
    expect(await restartSampleAction(id, archived.updatedAt)).toEqual({
      ok: true,
      status: 'topic_selected',
    })
    expect(await payload.findByID({ collection: 'articles', id })).toMatchObject({
      archived: false,
      status: 'topic_selected',
      body: null,
      publishedAt: null,
      pipelineMode: 'mock',
    })
  } finally {
    vi.stubEnv('MOCK_MODE', 'true')
  }
})

it('cannot publish, schedule or relabel a sample after switching to live mode', async () => {
  const sample = await payload.create({
    collection: 'articles',
    data: { keyword: randomUUID(), status: 'approved' },
    context: { pipelineMode: 'mock' },
  })
  ids.push(sample.id)
  vi.stubEnv('MOCK_MODE', 'false')
  try {
    const id = sample.id
    const edited = await payload.update({
      collection: 'articles',
      id,
      data: { pipelineMode: 'live' },
    })
    expect(edited.pipelineMode).toBe('mock')
    for (const data of [
      { status: 'published' as const },
      { publishAt: new Date(Date.now() + 3600000).toISOString() },
    ]) {
      await expect(payload.update({ collection: 'articles', id, data })).rejects.toThrow(
        /Sample content/,
      )
    }
    const restarted = await restartSampleAction(id, edited.updatedAt)
    expect(restarted).toEqual({ ok: true, status: 'topic_selected' })
    const reset = await payload.findByID({ collection: 'articles', id })
    expect(reset.pipelineMode).toBe('mock')
    expect(reset.status).toBe('topic_selected')
    expect(reset.publishAt).toBeNull()
  } finally {
    vi.stubEnv('MOCK_MODE', 'true')
  }
})
