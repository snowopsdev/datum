// @vitest-environment jsdom
import React from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import type { ContentPage, ContentRow } from '@/components/ops/contentListData'

const push = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ push, refresh: vi.fn() }) }))
vi.mock('@/components/ops/boardActions', () => ({
  removeTopicsAction: vi.fn(),
  runSelectedArticlesAction: vi.fn(),
}))

const { ContentList } = await import('@/components/ops/ContentList')

afterEach(cleanup)

const topic = (id: number, over: Partial<ContentRow> = {}): ContentRow => ({
  id,
  title: null,
  keyword: 'Topic ' + id,
  status: 'topic_selected',
  templateName: 'How-To',
  archived: false,
  stalled: true,
  totalCostUsd: null,
  updatedAt: '2026-01-01T12:00:00Z',
  ...over,
})

const board = (articles: ContentRow[], over: Partial<ContentPage> = {}) =>
  React.createElement(ContentList, {
    mode: 'live',
    content: {
      articles,
      latestRun: null,
      counts: { you: articles.length, working: 0, done: 0, all: articles.length, archived: 0 },
      filter: 'all',
      q: '',
      page: 1,
      totalPages: 1,
      totalDocs: articles.length,
      ...over,
    },
  })

it('keeps active topics out of bulk actions and only runs pieces with templates', () => {
  render(board([topic(1), topic(2, { stalled: false }), topic(3, { templateName: null })]))
  expect(screen.queryByLabelText('Select Topic 2')).toBeNull()
  expect(screen.getByRole('link', { name: 'Assign template' }).getAttribute('href')).toBe(
    '/admin/ops/articles/3',
  )
  fireEvent.click(screen.getByLabelText('Select Topic 3'))
  expect(screen.queryByText(/Run selected/)).toBeNull()
  fireEvent.click(screen.getByLabelText('Select Topic 1'))
  expect(screen.getByText('Run selected (1)')).toBeTruthy()
  expect(screen.getByText('Remove from content (2)')).toBeTruthy()
})

it('drops a live confirmation when selection changes or the requested piece is refreshed', () => {
  const { rerender } = render(board([topic(1), topic(2)]))
  fireEvent.click(screen.getByLabelText('Select Topic 1'))
  fireEvent.click(screen.getByText('Run selected (1)'))
  expect(screen.getByText('Confirm')).toBeTruthy()
  fireEvent.click(screen.getByLabelText('Select Topic 2'))
  expect(screen.queryByText('Confirm')).toBeNull()
  fireEvent.click(screen.getByText('Run selected (2)'))
  expect(screen.getByText('Confirm')).toBeTruthy()
  rerender(board([topic(1), topic(2, { updatedAt: '2026-01-01T12:01:00Z' })]))
  expect(screen.queryByText('Confirm')).toBeNull()
})

it('clears a failed search without leaving the archive', () => {
  render(board([], { filter: 'archived', q: 'espresso' }))
  fireEvent.click(screen.getByText('Clear search'))
  expect(push).toHaveBeenCalledWith('/admin/ops/content?filter=archived&q=&page=1', {
    scroll: false,
  })
})
