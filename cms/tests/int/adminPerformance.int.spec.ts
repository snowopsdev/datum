import { loadNewContentData, loadWorkspaceSetup } from '@/lib/loadWorkspaceReadiness'
import { loadSetupChecklistData } from '@/components/ops/setupChecklistData'
import { loadSourceReviewArticles } from '@/components/ops/sourceReviewData'
import { randomUUID } from 'node:crypto'
import {
  createLocalReq,
  getPayload,
  type Payload,
  type PayloadRequest,
  type TypedUser,
} from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import config from '@/payload.config'
import { loadContentPage } from '@/components/ops/contentListData'
import { readAuditDetails } from '@/lib/readAuditDetails'
import { loadCostLedger, loadReportCosts } from '@/lib/reportQueries'
import { summarizeReportArticles } from '@/lib/articleReportSummary'

let payload: Payload
let req: PayloadRequest
let user: TypedUser
const prefix = `perf-${randomUUID()}`
const ids: number[] = []
let costId: number
let auditId: number

beforeAll(async () => {
  payload = await getPayload({ config })
  const doc = await payload.create({
    collection: 'users',
    data: { email: `${prefix}@test.local`, password: 'test-password' },
  })
  user = { ...doc, collection: 'users' }
  req = await createLocalReq({ user }, payload)
  for (let i = 0; i < 65; i++) {
    const article = await payload.create({
      collection: 'articles',
      data: {
        status: 'topic_selected',
        keyword: `${prefix} ${i}`,
        title: i === 0 ? `${prefix} Distant Needle` : `${prefix} row ${i}`,
        research: { rankingPagesSummary: 'UNUSED_RESEARCH_MARKER' },
        archived: i === 64,
      },
    })
    ids.push(article.id)
  }
  const audit = await payload.create({
    collection: 'article-audit',
    overrideAccess: true,
    data: {
      article: ids[0],
      actor: 'test',
      actorType: 'system',
      event: 'performance_test',
      summary: 'test',
      details: { evidence: 'audit detail' },
    },
  })
  auditId = audit.id
  const cost = await payload.create({
    collection: 'cost-log',
    overrideAccess: true,
    data: {
      article: ids[0],
      pipelineRunId: prefix,
      stage: 'generate',
      costUsd: 0.25,
      inputTokens: 2,
      outputTokens: 1,
      request: { prompt: 'detail request' },
      response: { answer: 'detail response' },
    },
  })
  costId = cost.id
}, 60000)

afterAll(async () => {
  for (const id of ids)
    await payload.update({ collection: 'articles', id, data: { archived: true } })
  if (user) await payload.delete({ collection: 'users', id: user.id })
})

describe('admin queries against Postgres', () => {
  it('never loads site-page text into workspace setup', async () => {
    const previous = await payload.findGlobal({ slug: 'workspace-profile', depth: 0 })
    await payload.updateGlobal({
      slug: 'workspace-profile',
      overrideAccess: true,
      data: { sitePages: [{ url: 'https://local.test', text: 'UNUSED_SITEPAGE_MARKER' }] },
    })
    const findGlobal = vi.spyOn(payload, 'findGlobal')
    try {
      await loadWorkspaceSetup(payload)
      const index = findGlobal.mock.calls.findIndex(
        ([options]) => options.slug === 'workspace-profile',
      )
      expect(index).toBeGreaterThanOrEqual(0)
      const loaded = await findGlobal.mock.results[index].value
      expect(JSON.stringify(loaded)).not.toContain('UNUSED_SITEPAGE_MARKER')
    } finally {
      findGlobal.mockRestore()
      await payload.updateGlobal({
        slug: 'workspace-profile',
        data: { sitePages: previous.sitePages },
      })
    }
  })

  it('counts site pages for the setup hub without loading their text', async () => {
    const previous = await payload.findGlobal({ slug: 'workspace-profile', depth: 0 })
    await payload.updateGlobal({
      slug: 'workspace-profile',
      overrideAccess: true,
      data: {
        sitePages: [
          { url: 'https://local.test/a', text: 'UNUSED_SITEPAGE_MARKER' },
          { url: 'https://local.test/b', text: 'UNUSED_SITEPAGE_MARKER' },
          { url: 'https://local.test/c', text: 'UNUSED_SITEPAGE_MARKER' },
        ],
      },
    })
    const findGlobal = vi.spyOn(payload, 'findGlobal')
    try {
      const data = await loadSetupChecklistData(payload)
      expect(data.workspace.sitePages).toBe(3)
      const loaded = await Promise.all(findGlobal.mock.results.map((result) => result.value))
      expect(JSON.stringify(loaded)).not.toContain('UNUSED_SITEPAGE_MARKER')
    } finally {
      findGlobal.mockRestore()
      await payload.updateGlobal({
        slug: 'workspace-profile',
        data: { sitePages: previous.sitePages },
      })
    }
  })

  it('shares template reads and detects an active run even after a newer one settled', async () => {
    const makeRun = (status: 'queued' | 'succeeded') =>
      payload.create({
        collection: 'pipeline-runs',
        data: {
          runId: `${prefix}-${status}`,
          source: 'cli',
          status,
          mode: 'mock',
          requestedCount: 1,
          articles: status === 'queued' ? [ids[0]] : [],
          configFingerprint: prefix,
          configSnapshot: {},
          requestedBy: 'perf-test',
        },
      })
    const queued = await makeRun('queued')
    const settled = await makeRun('succeeded')
    const find = vi.spyOn(payload, 'find')
    try {
      const setup = await loadWorkspaceSetup(payload)
      expect(find.mock.calls.some(([options]) => options.collection === 'pipeline-runs')).toBe(
        false,
      )
      find.mockClear()
      const data = await loadNewContentData(payload, user)
      expect(data.runActive).toBe(true)
      expect(data.readiness.configFingerprint).toBe(setup.readiness.configFingerprint)
      expect(
        find.mock.calls.filter(([options]) => options.collection === 'templates'),
      ).toHaveLength(1)
      find.mockClear()
      const board = await loadContentPage(req, { filter: 'working', q: prefix })
      expect(board.articles).toMatchObject([{ id: ids[0], stalled: false }])
      expect(board.latestRun).toMatchObject({ status: 'queued', articleCount: 1 })
      expect(board.latestRun).not.toHaveProperty('activity')
      expect(
        find.mock.calls.filter(([options]) => options.collection === 'pipeline-runs'),
      ).toHaveLength(1)
      expect(find.mock.calls.some(([options]) => options.collection === 'cost-log')).toBe(false)
    } finally {
      find.mockRestore()
      await payload.delete({
        collection: 'pipeline-runs',
        where: { id: { in: [queued.id, settled.id] } },
      })
    }
  })

  it('never loads article research for the source-review lookup', async () => {
    const find = vi.spyOn(payload, 'find')
    try {
      const lookup = await loadSourceReviewArticles(payload, user, [ids[0]])
      expect(lookup.get(ids[0])?.keyword).toContain(prefix)
      const loaded = await find.mock.results[0].value
      expect(JSON.stringify(loaded)).not.toContain('UNUSED_RESEARCH_MARKER')
    } finally {
      find.mockRestore()
    }
  })

  it('returns only 50 small rows and searches past the first page', async () => {
    const first = await loadContentPage(req, { filter: 'all', q: prefix })
    expect(first.articles).toHaveLength(50)
    expect(first.totalDocs).toBe(64)
    expect(first.totalPages).toBe(2)
    expect(JSON.stringify(first)).not.toContain('UNUSED_RESEARCH_MARKER')
    expect(Object.keys(first.articles[0]).sort()).toEqual([
      'archived',
      'id',
      'keyword',
      'pipelineMode',
      'stalled',
      'status',
      'templateName',
      'title',
      'totalCostUsd',
      'updatedAt',
    ])
    const second = await loadContentPage(req, { filter: 'all', q: prefix, page: '2' })
    expect(second.articles).toHaveLength(14)
    expect(new Set([...first.articles, ...second.articles].map((a) => a.id)).size).toBe(64)
    const search = await loadContentPage(req, { filter: 'all', q: `${prefix} distant needle` })
    expect(search.articles.map((a) => a.id)).toEqual([ids[0]])
    expect(search.counts).toEqual(first.counts)
    expect((await loadContentPage(req, { filter: 'all', q: prefix, page: '99999' })).page).toBe(2)
    expect((await loadContentPage(req, { filter: 'all', q: prefix, page: '-1' })).page).toBe(1)
  })

  /**
   * Archiving is this workspace's delete, so the one thing it must not do is
   * make a piece unreachable: it comes off the four working tabs and lands on
   * the Archived one, where it is readable and carries no Run affordance a
   * run would refuse.
   */
  it('keeps archived pieces off every tab but the Archived one', async () => {
    const all = await loadContentPage(req, { filter: 'all', q: prefix })
    expect(all.articles.map((a) => a.id)).not.toContain(ids[64])
    // The counts are workspace-wide (they never take `q`), so the assertion
    // that matters is the partition: no row is on both sides of it.
    expect(all.counts.all).toBe(all.counts.you + all.counts.working + all.counts.done)
    expect(all.counts.archived).toBeGreaterThanOrEqual(1)
    expect(all.totalDocs).toBe(64)

    const archived = await loadContentPage(req, { filter: 'archived', q: prefix })
    expect(archived.filter).toBe('archived')
    expect(archived.articles.map((a) => a.id)).toEqual([ids[64]])
    expect(archived.articles[0]).toMatchObject({ archived: true, stalled: false })
    // The tab counts describe the same workspace whichever tab is open.
    expect(archived.counts).toEqual(all.counts)
  })

  it('returns evidence only for the requested article and event kind', async () => {
    expect(
      await readAuditDetails(payload, user, {
        articleId: ids[0],
        kind: 'audit',
        recordId: auditId,
      }),
    ).toEqual({ ok: true, details: { evidence: 'audit detail' } })
    const result = await readAuditDetails(payload, user, {
      articleId: ids[0],
      kind: 'cost',
      recordId: costId,
    })
    expect(result.ok).toBe(true)
    expect(JSON.stringify(result)).toContain('detail request')
    expect(
      (await readAuditDetails(payload, user, { articleId: ids[1], kind: 'cost', recordId: costId }))
        .ok,
    ).toBe(false)
    expect(
      (
        await readAuditDetails(payload, user, {
          articleId: ids[1],
          kind: 'audit',
          recordId: auditId,
        })
      ).ok,
    ).toBe(false)
  })

  it('aggregates all cost rows beyond 5,000 without hydrating individual logs', async () => {
    // Real inserts exercise Payload's stored numeric types and pagination.
    for (let offset = 0; offset < 5025; offset += 25) {
      await Promise.all(
        Array.from({ length: 25 }, () =>
          payload.create({
            collection: 'cost-log',
            overrideAccess: true,
            data: {
              pipelineRunId: prefix,
              article: ids[0],
              stage: 'generate',
              costUsd: 0.25,
              inputTokens: 2,
              outputTokens: 1,
              request: { prompt: 'UNUSED_COST_REQUEST' },
            },
          }),
        ),
      )
    }
    // Totals must remain correct without transferring thousands of Payload
    // documents into the report request, regardless of machine speed.
    const find = vi.spyOn(payload, 'find')
    try {
      const result = await loadReportCosts(req, { pipelineRunId: prefix })
      expect(result.aggregate.rowCount).toBe(5026)
      expect(result.aggregate.totalUsd).toBe(5026 * 0.25)
      expect(result.stages[0]).toMatchObject({
        calls: 5026,
        inputTokens: 10052,
        outputTokens: 5026,
      })
      const since = new Date(0).toISOString()
      const cli = await loadCostLedger(payload.db, since)
      const admin = await loadReportCosts(req, { createdAtFrom: since })
      expect(cli.aggregate).toEqual(admin.aggregate)
      expect(cli.aggregate.rowCount).toBeGreaterThanOrEqual(5026)
      expect(JSON.stringify(result)).not.toContain('UNUSED_COST_REQUEST')
      expect(find.mock.calls.filter(([options]) => options.collection === 'cost-log')).toHaveLength(
        0,
      )
    } finally {
      find.mockRestore()
    }
    const empty = await loadReportCosts(req, { pipelineRunId: `${prefix}-empty` })
    expect(empty.aggregate.rowCount).toBe(0)
  }, 120000)

  it('keeps lifetime article and workspace spend separate from the CLI reporting period', async () => {
    const future = '2100-01-01T00:00:00Z'
    const before = await loadCostLedger(payload.db, future)
    const published = await payload.create({
      collection: 'articles',
      data: { keyword: prefix + ' published', title: prefix, status: 'published' },
    })
    ids.push(published.id)
    const sample = await payload.create({
      collection: 'articles',
      data: { keyword: prefix + ' sample', status: 'published' },
      context: { pipelineMode: 'mock' },
    })
    ids.push(sample.id)
    for (const [article, costUsd] of [
      [published.id, 3],
      [sample.id, 4],
      [ids[0], 2],
      [null, 1],
    ] as const) {
      await payload.create({
        collection: 'cost-log',
        data: { pipelineRunId: prefix + '-lifetime', stage: 'generate', article, costUsd },
      })
    }
    const after = await loadCostLedger(payload.db, future)
    expect(after.aggregate.rowCount).toBe(0)
    expect(after.publishedCount - before.publishedCount).toBe(1)
    expect(after.publishedSpend - before.publishedSpend).toBeCloseTo(3)
    expect(after.allTimeSpend - before.allTimeSpend).toBeCloseTo(9)
    expect(after.workspaceSpend - before.workspaceSpend).toBeCloseTo(1)
  })

  it('preserves stage/model totals, null buckets, and inclusive period filters', async () => {
    const pipelineRunId = `${prefix}-quoted'run`
    const rows = [
      {
        stage: 'generate' as const,
        model: 'alpha',
        costUsd: 0.5,
        inputTokens: 5,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      { stage: 'generate' as const, model: 'alpha', costUsd: 0.25, outputTokens: 2 },
      { stage: 'factCheck' as const, model: 'beta', costUsd: 1, inputTokens: 8, outputTokens: 3 },
      {},
      { model: '(unknown)', costUsd: 0.125 },
    ]
    for (const row of rows) {
      await payload.create({
        collection: 'cost-log',
        overrideAccess: true,
        data: { pipelineRunId, createdAt: '2026-02-01T00:00:00.000Z', ...row },
      })
    }
    const all = await loadReportCosts(req, { pipelineRunId })
    expect(all.aggregate).toEqual({
      rowCount: 5,
      totalUsd: 1.875,
      byStage: [
        { label: 'factCheck', usd: 1 },
        { label: 'generate', usd: 0.75 },
        { label: '(unknown)', usd: 0.125 },
      ],
      byModel: [
        { label: 'beta', usd: 1 },
        { label: 'alpha', usd: 0.75 },
        { label: '(unknown)', usd: 0.125 },
      ],
    })
    expect(all.stages).toEqual([
      { stage: 'factCheck', calls: 1, costUsd: 1, inputTokens: 8, outputTokens: 3 },
      { stage: 'generate', calls: 2, costUsd: 0.75, inputTokens: 5, outputTokens: 2 },
      { stage: '(unknown)', calls: 2, costUsd: 0.125, inputTokens: 0, outputTokens: 0 },
    ])
    const recent = await loadReportCosts(req, {
      pipelineRunId,
      createdAtFrom: '2026-02-01T00:00:00.000Z',
    })
    expect(recent.aggregate.rowCount).toBe(4)
    expect(recent.aggregate.totalUsd).toBe(1.375)
    const empty = await loadReportCosts(req, {
      pipelineRunId,
      createdAtFrom: '2026-03-01T00:00:00.000Z',
    })
    expect(empty.aggregate).toEqual({ rowCount: 0, totalUsd: 0, byStage: [], byModel: [] })
    expect(empty.stages).toEqual([])
  })
})

it('report summaries preserve missing decisions, QA denominators, and spend', () => {
  const base = {
    id: 1,
    title: null,
    keyword: 'topic',
    templateName: null,
    totalCostUsd: 2,
    qaResults: undefined,
    informationGain: undefined,
  }
  const summary = summarizeReportArticles([
    {
      ...base,
      status: 'published',
      informationGain: { decision: 'PASS' },
      qaResults: { structural: { passed: true } },
    },
    {
      ...base,
      id: 2,
      status: 'needs_revision',
      qaResults: { structural: { passed: false, violations: ['bad heading'] } },
    },
    { ...base, id: 3, status: 'blocked' },
  ])
  expect(summary.articleCount).toBe(3)
  expect(summary.st).toEqual({ t: 2, p: 1 })
  expect(summary.ig.scored).toBe(1)
  expect(summary.failureCount).toBe(summary.failures.length)
  expect(summary.reviewCount).toBe(summary.igReviewQueue.length)
  expect(summary.failures[0].details).toEqual(['bad heading'])
  expect(summary.igReviewQueue[0].informationGain).toBeNull()
})
