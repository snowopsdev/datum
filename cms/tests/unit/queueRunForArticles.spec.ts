import { beforeEach, describe, expect, it, vi } from 'vitest'

import { resolveWorkspaceProfile } from '@/lib/tenant'
import { evaluateWorkspaceReadiness, type WorkspaceReadiness } from '@/lib/workspaceReadiness'

/**
 * The one way to queue a run for articles that already exist. Both the board's
 * Run button and the reviewer's reset/regenerate actions go through it, so the
 * refusals it makes are the refusals everyone sees — and it is called here
 * directly, with no server action in front of it, because it deliberately
 * lives outside that surface.
 *
 * `createPipelineRun` is stubbed: it opens a Postgres transaction and takes an
 * advisory lock, neither of which this function decides anything about.
 */
const { createPipelineRunMock } = vi.hoisted(() => ({ createPipelineRunMock: vi.fn() }))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/createPipelineRun', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/createPipelineRun')>()
  return { ...actual, createPipelineRun: createPipelineRunMock }
})

/** Enough of `WorkspaceReadiness` to reach `createPipelineRun`; it reads the rest. */
const readiness = (overrides: Record<string, unknown> = {}) =>
  ({
    mode: 'mock',
    runtime: { ready: true, missing: [], blockers: [] },
    governance: { ready: true, activeVoiceId: 1, problems: [] },
    ...overrides,
  }) as unknown as WorkspaceReadiness

const { revalidatePath } = await import('next/cache')
const { gateRunReadiness, queueRunForArticles } = await import('@/lib/queueRunForArticles')
const { ActivePipelineRunError, ArticleInActiveRunError } = await import('@/lib/createPipelineRun')

const find = vi.fn()
const payload = { find } as never
const user = { id: 7, email: 'reviewer@example.com' } as never

beforeEach(() => {
  vi.clearAllMocks()
  createPipelineRunMock.mockResolvedValue(undefined)
  find.mockResolvedValue({ docs: [] })
})

describe('queueRunForArticles', () => {
  it('queues one selected run and returns its id', async () => {
    const { runId } = await queueRunForArticles(
      payload,
      user,
      [{ id: 1, status: 'drafted', template: 3 }] as never,
      readiness(),
    )
    expect(runId).toEqual(expect.any(String))
    expect(createPipelineRunMock).toHaveBeenCalledWith(
      payload,
      user,
      expect.objectContaining({
        runId,
        source: 'selected',
        templateId: 3,
        count: 1,
        articleIds: [1],
        requestedBy: 'reviewer@example.com',
      }),
    )
    // The board and the dashboard both show the run, wherever it was queued from.
    expect(revalidatePath).toHaveBeenCalledWith('/admin/ops/content')
    expect(revalidatePath).toHaveBeenCalledWith('/admin')
  })

  it('takes the run row template from the first article of a mixed selection', async () => {
    await queueRunForArticles(
      payload,
      user,
      [
        { id: 1, status: 'drafted', template: { id: 5, name: 'Guide' } },
        { id: 2, status: 'researched', template: 9 },
      ] as never,
      readiness(),
    )
    expect(createPipelineRunMock).toHaveBeenCalledWith(
      payload,
      user,
      expect.objectContaining({ templateId: 5, count: 2, articleIds: [1, 2] }),
    )
  })

  it('refuses a status no stage waits on rather than reporting a run that does nothing', async () => {
    await expect(
      queueRunForArticles(
        payload,
        user,
        [{ id: 1, status: 'approved', template: 3 }] as never,
        readiness(),
      ),
    ).rejects.toThrow('1 article cannot be advanced by a run')
    expect(createPipelineRunMock).not.toHaveBeenCalled()
  })

  it('refuses an article with no template, which the pipeline would skip', async () => {
    await expect(
      queueRunForArticles(
        payload,
        user,
        [{ id: 1, status: 'drafted', template: null }] as never,
        readiness(),
      ),
    ).rejects.toThrow('Assign a template to 1 article first')
    expect(createPipelineRunMock).not.toHaveBeenCalled()
  })

  it('refuses an archived article, which the pipeline would skip', async () => {
    await expect(
      queueRunForArticles(
        payload,
        user,
        [{ id: 1, status: 'drafted', template: 3, archived: true }] as never,
        readiness(),
      ),
    ).rejects.toThrow('1 article is archived')
    expect(createPipelineRunMock).not.toHaveBeenCalled()
  })

  it('passes on the refusal createPipelineRun makes under its lock for an article already in a run', async () => {
    // The overlap check lives only in `createPipelineRun`, under the creation
    // lock; an unlocked pre-check here would race it.
    createPipelineRunMock.mockRejectedValue(new ArticleInActiveRunError('busy-run', 2))
    const articles = [
      { id: 1, status: 'drafted', template: 3 },
      { id: 2, status: 'drafted', template: 3 },
    ] as never
    await expect(queueRunForArticles(payload, user, articles, readiness())).rejects.toThrow(
      'Some of those articles are already in run busy-run.',
    )
    expect(find).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('raises the refusal as an active-run error so callers that tolerate one still do', async () => {
    createPipelineRunMock.mockRejectedValue(new ArticleInActiveRunError('busy-run', 1))
    await expect(
      queueRunForArticles(
        payload,
        user,
        [{ id: 1, status: 'drafted', template: 3 }] as never,
        readiness(),
      ),
    ).rejects.toBeInstanceOf(ActivePipelineRunError)
  })

  it('refuses an empty selection', async () => {
    await expect(queueRunForArticles(payload, user, [], readiness())).rejects.toThrow(
      'Those articles no longer exist.',
    )
  })
})

/**
 * The one gate every entry point asks. The board's Run button and the
 * reviewer's reset/regenerate actions both refuse with these sentences, so
 * they are asserted here once rather than copied into each caller's spec.
 */
describe('gateRunReadiness', () => {
  it('lets a ready mock-mode workspace through', () => {
    expect(gateRunReadiness(readiness())).toBeNull()
  })

  it('names the environment variables the runtime is missing', () => {
    expect(
      gateRunReadiness(
        readiness({
          runtime: {
            ready: false,
            missing: ['OPENAI_API_KEY'],
            blockers: ['OPENAI_API_KEY', 'an Ahrefs key'],
          },
        }),
      ),
    ).toBe('Configure the required environment variables: OPENAI_API_KEY, an Ahrefs key.')
  })

  it('names every governance problem, not just the brand voice', () => {
    expect(
      gateRunReadiness(
        readiness({
          governance: {
            ready: false,
            activeVoiceId: 1,
            problems: ['Set the target domain', 'Add and activate at least one audience (ICP)'],
          },
        }),
      ),
    ).toBe(
      'Finish setup before running the pipeline: Set the target domain; Add and activate at least one audience (ICP).',
    )
  })

  it('holds a live run until someone confirms the cost, then lets it through', () => {
    expect(gateRunReadiness(readiness({ mode: 'live' }))).toBe(
      'Confirm the live provider cost before starting this run.',
    )
    expect(gateRunReadiness(readiness({ mode: 'live' }), false)).toBe(
      'Confirm the live provider cost before starting this run.',
    )
    expect(gateRunReadiness(readiness({ mode: 'live' }), true)).toBeNull()
  })

  // Runtime first: a workspace missing both would otherwise be told to finish
  // setup when the run could not have started anyway.
  it('reports the runtime before governance when both are unmet', () => {
    expect(
      gateRunReadiness(
        readiness({
          runtime: { ready: false, missing: [], blockers: ['a model we cannot serve'] },
          governance: { ready: false, activeVoiceId: null, problems: ['Activate a brand voice'] },
        }),
      ),
    ).toBe('Configure the required environment variables: a model we cannot serve.')
  })

  // One rule for the hub, the editor and this gate: a live workspace with no
  // competitor is refused with the Workspace step, never a bare env var name.
  it('names the Workspace step when a live workspace has no competitor', () => {
    const env = {
      MOCK_MODE: 'false',
      AHREFS_API_KEY: 'configured',
      ANTHROPIC_API_KEY: 'configured',
      OPENAI_API_KEY: 'configured',
    }
    const live = evaluateWorkspaceReadiness({
      env,
      models: null,
      activeVoice: { id: 1, updatedAt: '2026-01-01T00:00:00.000Z' },
      templates: [{ id: 1, name: 'Listicle', updatedAt: '2026-01-01T00:00:00.000Z' }],
      profile: resolveWorkspaceProfile({ targetDomain: 'acme.example' }, env),
      icps: [{ id: 1, updatedAt: '2026-01-01T00:00:00.000Z', name: 'Ops lead', primary: true }],
      positioning: { content: null, updatedAt: null },
      evidenceBank: { content: null, updatedAt: null, asOf: '2026-01-01' },
    })

    expect(gateRunReadiness(live, true)).toBe(
      'Finish setup before running the pipeline: Add at least one competitor.',
    )
  })
})
