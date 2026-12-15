// @vitest-environment jsdom
import React from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

/**
 * The create buttons name the template the piece will be written as, so the
 * operator can see what they are about to make without reading the card above.
 */
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }))
vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) =>
    React.createElement('a', { href }, children),
}))
vi.mock('@/components/ops/topicDiscoveryActions', () => ({
  createTopicsAction: vi.fn(),
  discoverTopicsAction: vi.fn(async (seed: string) => ({
    ok: true,
    seed,
    candidates: [
      {
        keyword: 'espresso machine',
        volume: 1200,
        difficulty: 12,
        opportunity: 100,
        alreadyTaken: false,
        archived: false,
      },
      {
        keyword: 'home espresso machine',
        volume: 800,
        difficulty: 10,
        opportunity: 90,
        alreadyTaken: false,
        archived: false,
      },
    ],
    cached: false,
    fetchedAt: new Date().toISOString(),
  })),
  recentSearchesAction: vi.fn(async () => []),
}))
vi.mock('@/components/ops/ContentRunForm', () => ({ ContentRunForm: () => null }))

const { NewContentFlow } = await import('@/components/ops/NewContentFlow')
const { createTopicsAction } = await import('@/components/ops/topicDiscoveryActions')

const templates = [
  { id: 1, name: 'Listicle', intent: null, requiredSections: 2 },
  { id: 2, name: 'How-To', intent: null, requiredSections: 3 },
]

afterEach(cleanup)

it('names the chosen template on the keyword create button', () => {
  render(
    React.createElement(NewContentFlow, {
      templates,
      mode: 'mock',
      pipelineReady: true,
      runActive: false,
      blockers: [],
    }),
  )

  fireEvent.click(screen.getAllByRole('radio')[1])
  fireEvent.click(screen.getByRole('tab', { name: 'I know the keyword' }))

  expect(screen.getByRole('button', { name: 'Create How-To' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Create how-to' })).toBeNull()
})

async function pickTopics(mode: 'mock' | 'live' = 'mock') {
  const view = render(
    React.createElement(NewContentFlow, {
      templates,
      mode,
      pipelineReady: true,
      runActive: false,
      blockers: [],
    }),
  )
  fireEvent.click(screen.getAllByRole('radio')[1])
  fireEvent.change(screen.getByLabelText('Subject'), { target: { value: 'espresso' } })
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Find topics' }))
  })
  fireEvent.click(await screen.findByRole('checkbox', { name: 'Select home espresso machine' }))
  return view
}

it('uses the chosen card and keeps the strongest topic first, even when picked last', async () => {
  const { container } = await pickTopics()
  expect(container.querySelector('label label')).toBeNull()
  expect(screen.queryByLabelText('Write these as')).toBeNull()
  expect(screen.getByRole('button', { name: 'Create How-To' })).toBeTruthy()
  fireEvent.click(screen.getByRole('checkbox', { name: 'Select espresso machine' }))
  vi.mocked(createTopicsAction).mockResolvedValueOnce({
    ok: true,
    primary: 'espresso machine',
    covered: 2,
    skipped: 0,
    articleId: 42,
    researchQueued: false,
    researchBlockedReason: 'Queue unavailable',
  })
  fireEvent.click(screen.getByRole('button', { name: 'Create 1 How-To covering 2 searches' }))
  expect((await screen.findByRole('alert')).textContent).toContain('Queue unavailable')
  expect(screen.getByRole('link', { name: 'Open saved piece' }).getAttribute('href')).toBe(
    '/admin/ops/articles/42',
  )
  expect(createTopicsAction).toHaveBeenCalledWith(
    expect.objectContaining({
      keywords: ['espresso machine', 'home espresso machine'],
      templateId: 2,
    }),
  )
})

it('disarms a paid request when the editor changes topics, template or entry path', async () => {
  await pickTopics('live')
  const arm = (name: string) => {
    fireEvent.click(screen.getByRole('button', { name }))
    expect(screen.getByRole('button', { name: 'Confirm' })).toBeTruthy()
  }
  const disarmed = () => expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull()
  arm('Create How-To')
  fireEvent.click(screen.getByRole('checkbox', { name: 'Select espresso machine' }))
  disarmed()
  arm('Create 1 How-To covering 2 searches')
  fireEvent.click(screen.getAllByRole('radio')[0])
  disarmed()
  arm('Create 1 Listicle covering 2 searches')
  fireEvent.click(screen.getByRole('tab', { name: 'I know the keyword' }))
  disarmed()
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'espresso' } })
  arm('Create Listicle')
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'cold brew' } })
  disarmed()
})
