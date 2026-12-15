import { randomUUID } from 'node:crypto'
import { test, expect } from '@playwright/test'
import type { Payload } from 'payload'
import type { Page } from '@playwright/test'
import { opsPayload, retireArticles, seedArticle } from '../helpers/seedContentOps'

/**
 * Navigate and wait for the admin to hydrate before interacting. Input before
 * hydration is lost on a cold dev server: a controlled checkbox is reset, a
 * search field has no change handler yet, a button has no click handler.
 */
async function gotoHydrated(page: Page, url: string) {
  const response = await page.goto(url)
  await expect(page.locator('aside.nav')).toHaveClass(/nav--nav-hydrated/)
  return response
}

const marker = `pagination-${randomUUID()}`
// Deliberately does not contain `marker`: the pagination test searches
// `q=${marker}` and counts every row that matches, so a fixture whose keyword
// shared that substring would silently inflate its counts.
const overflowMarker = `overflow-${randomUUID()}`
const user = { email: `${marker}@test.local`, password: 'test-password' }
const ids: number[] = []
let payload: Payload
let overflowArticleId: number

test.beforeAll(async () => {
  payload = await opsPayload()
  await payload.create({ collection: 'users', data: user })
  for (let i = 0; i < 56; i++) {
    const article = await seedArticle(payload, {
      keyword: `${marker} topic ${i}`,
      title: `${marker} title ${i}`,
      status: 'topic_selected',
    })
    ids.push(article.id)
  }
  await payload.create({
    collection: 'cost-log',
    overrideAccess: true,
    data: {
      article: ids[0],
      pipelineRunId: marker,
      stage: 'generate',
      request: { prompt: 'DEFERRED_EVIDENCE_SENTINEL' },
      response: { text: 'Full model response' },
    },
  })
  // A review page with a body (so the "SEO / research" block renders) and an
  // unbroken long URL in the research hint — the measured cause of the
  // 390px-viewport overflow on the article review page.
  const overflowArticle = await seedArticle(payload, {
    keyword: `${overflowMarker} subject`,
    title: `${overflowMarker} title`,
    status: 'needs_revision',
    body: {
      root: {
        type: 'root',
        direction: 'ltr',
        format: '',
        indent: 0,
        version: 1,
        children: [
          {
            type: 'paragraph',
            version: 1,
            children: [
              { type: 'text', version: 1, text: 'Body content so the research block renders.' },
            ],
          },
        ],
      },
    } as never,
    research: { rankingPagesSummary: `https://example.com/${'overflow-check-'.repeat(50)}` },
  })
  overflowArticleId = overflowArticle.id
  ids.push(overflowArticle.id)
})
test.afterAll(async () => {
  await retireArticles(payload, ids)
  await payload.delete({ collection: 'users', where: { email: { equals: user.email } } })
})
test.beforeEach(async ({ page }) => {
  const result = await page.request.post('/api/users/login', { data: user })
  expect(result.ok()).toBe(true)
})

test('content pagination, search, selection, and browser history', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  await gotoHydrated(page, `/admin/ops/content?filter=all&q=${marker}&page=1`)
  await expect(page.locator('.datum-content__row')).toHaveCount(50)
  const firstRow = page.locator('.datum-content__row').first()
  await expect(firstRow.getByRole('link', { name: 'Assign template' })).toBeVisible()
  await expect(firstRow.getByRole('button', { name: 'Run' })).toHaveCount(0)
  const checkbox = page.getByRole('checkbox').first()
  await checkbox.check()
  await expect(page.getByText('1 topic selected')).toBeVisible()
  await page.getByRole('button', { name: 'Next', exact: true }).click()
  await expect(page).toHaveURL(/page=2/)
  await expect(page.locator('.datum-content__row')).toHaveCount(6)
  await expect(page.getByRole('checkbox', { checked: true })).toHaveCount(0)
  await page.goBack()
  await expect(page).toHaveURL(/page=1/)
  await expect(page.locator('.datum-content__row')).toHaveCount(50)
  const search = page.getByRole('searchbox', { name: 'Search content' })
  await search.fill(`${marker} topic 0`)
  await expect(page.locator('.datum-content__row')).toHaveCount(1)
  await expect(page.locator('.datum-content__row')).toContainText(`${marker} title 0`)
  await page.goBack()
  await expect(search).toHaveValue(marker)
  await expect(page.locator('.datum-content__row')).toHaveCount(50)
  await page.goForward()
  await expect(search).toHaveValue(`${marker} topic 0`)
  await expect(page.locator('.datum-content__row')).toHaveCount(1)
  expect(errors).toEqual([])
})

test('review loads model evidence once on expansion', async ({ page }) => {
  const response = await gotoHydrated(page, `/admin/ops/articles/${ids[0]}`)
  expect(await response?.text()).not.toContain('DEFERRED_EVIDENCE_SENTINEL')
  // `onToggle` is attached by React, so a click before hydration opens the
  // <details> natively and never asks for the evidence (`gotoHydrated` waits).
  // Only the evidence action's own requests count. The run bar also polls by
  // POST (a server action) every 15 s, and any POST counted here would make
  // the test fail whenever a poll lands inside it. That action's arguments
  // carry the article id; the poll's do not.
  const evidenceRequests: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'POST' && (request.postData() ?? '').includes('"articleId"')) {
      evidenceRequests.push(request.postData() ?? '')
    }
  })
  const entry = page
    .locator('.datum-ops__timeline-item')
    .filter({ hasText: 'generate call completed' })
  await entry.getByText('Evidence', { exact: true }).click()
  await expect(entry.locator('pre')).toContainText('DEFERRED_EVIDENCE_SENTINEL')
  // The filter above does match the evidence request: without this, a filter
  // that matched nothing would make the zero below prove nothing.
  expect(evidenceRequests).toHaveLength(1)
  await entry.getByText('Evidence', { exact: true }).click()
  await entry.getByText('Evidence', { exact: true }).click()
  await expect(entry.locator('pre')).toContainText('Full model response')
  // Give a re-fetch on re-open time to start before asserting there was none.
  await page.waitForTimeout(500)
  expect(evidenceRequests).toHaveLength(1)
})

test('reports render summaries and switch period', async ({ page }) => {
  await gotoHydrated(page, '/admin/ops/reports?period=all')
  await expect(page.getByRole('heading', { name: 'Reports', exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Spend by stage' })).toBeVisible()
  await page.getByRole('button', { name: 'Month', exact: true }).click()
  await expect(page).toHaveURL(/period=month/)
  await expect(page.getByRole('heading', { name: 'Pipeline runs' })).toBeVisible()
})

test('typing survives an older search response and Back cancels pending debounce', async ({
  page,
}) => {
  await gotoHydrated(page, `/admin/ops/content?filter=all&q=${marker}&page=1`)
  const search = page.getByRole('searchbox', { name: 'Search content' })
  const firstQuery = `${marker} topic 1`
  const newerQuery = `${marker} topic 12`
  let release: () => void = () => {
    throw new Error('Search request not intercepted')
  }
  let intercepted: () => void = () => {}
  const requestStarted = new Promise<void>((resolve) => {
    intercepted = resolve
  })
  await page.route('**/admin/ops/content?**', async (route) => {
    if (new URL(route.request().url()).searchParams.get('q') !== firstQuery) return route.continue()
    const response = await route.fetch()
    await new Promise<void>((resolve) => {
      release = resolve
      intercepted()
    })
    await route.fulfill({ response })
  })
  await search.fill(firstQuery)
  await requestStarted
  await search.fill(newerQuery)
  release()
  await expect(search).toHaveValue(newerQuery)
  await expect(page).toHaveURL(
    new RegExp('q=' + encodeURIComponent(newerQuery).replace(/%20/g, '\\+')),
  )
  await expect(page.locator('.datum-content__row')).toHaveCount(1)
  await page.unrouteAll({ behavior: 'wait' })
  await search.fill('abandoned search')
  await page.goBack()
  const restoredURL = page.url()
  await expect(search).not.toHaveValue('abandoned search')
  // Observe beyond the debounce window: it must not create a new history entry.
  await page.waitForTimeout(500)
  expect(page.url()).toBe(restoredURL)
})

test('search keeps the requested tab while its response is delayed', async ({ page }) => {
  await gotoHydrated(page, `/admin/ops/content?filter=all&q=${marker}&page=1`)
  let release: () => void = () => {
    throw new Error('Tab request not intercepted')
  }
  let intercepted: () => void = () => {}
  const requestStarted = new Promise<void>((resolve) => {
    intercepted = resolve
  })
  await page.route('**/admin/ops/content?**', async (route) => {
    const params = new URL(route.request().url()).searchParams
    if (params.get('filter') !== 'done' || params.get('q') !== marker) return route.continue()
    const response = await route.fetch()
    await new Promise<void>((resolve) => {
      release = resolve
      intercepted()
    })
    await route.fulfill({ response })
  })
  await page.getByRole('tab', { name: /Done/ }).click()
  await requestStarted
  const query = `${marker} new search`
  await page.getByRole('searchbox', { name: 'Search content' }).fill(query)
  try {
    await expect(page).toHaveURL(
      (url) => url.searchParams.get('filter') === 'done' && url.searchParams.get('q') === query,
    )
    await expect(page.getByRole('tab', { name: /Done/ })).toHaveAttribute('aria-selected', 'true')
  } finally {
    release()
    await page.unrouteAll({ behavior: 'wait' })
  }
})

test('no horizontal overflow at 390px on the key screens', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  for (const path of [
    '/admin/ops/setup',
    '/admin/ops/content',
    `/admin/ops/articles/${overflowArticleId}`,
  ]) {
    await page.goto(path)
    const w = await page.evaluate(() => document.documentElement.scrollWidth)
    expect(w, path).toBeLessThanOrEqual(390)
  }
})

test('a template beyond the first 50 opens by ID and refuses a stale tab', async ({ page }) => {
  test.setTimeout(90_000)
  const templates: number[] = []
  const second = await page.context().newPage()
  try {
    let name = ''
    for (let i = 1; i <= 52; i++) {
      name = `ZZ ${marker} ${String(i).padStart(2, '0')}`
      const doc = await payload.create({ collection: 'templates', data: { name } })
      templates.push(doc.id)
    }
    const id = templates.at(-1)!
    const url = `/admin/ops/templates?id=${id}`
    await gotoHydrated(page, url)
    await gotoHydrated(second, url)
    for (const tab of [page, second]) {
      await expect(tab.locator('.datum-ops__tpl-editor h2')).toContainText(name)
    }
    await page.locator('#outline').fill('Saved from A')
    await second.locator('#outline').fill('Unsaved in B')
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByRole('button', { name: /^Saved ·/ })).toBeDisabled()
    await expect
      .poll(async () =>
        JSON.stringify((await payload.findByID({ collection: 'templates', id })).outline),
      )
      .toContain('Saved from A')
    await second.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(second.getByText(/Another editor saved a newer version/).first()).toBeVisible()
    await expect(second.locator('#outline')).toHaveValue('Unsaved in B')
    const saved = await payload.findByID({ collection: 'templates', id })
    expect(JSON.stringify(saved.outline)).toContain('Saved from A')
    expect(JSON.stringify(saved.outline)).not.toContain('Unsaved in B')
    await page.goto('/admin/ops/templates?id=1999999999')
    await expect(page.locator('#outline')).toHaveCount(0)
  } finally {
    await second.close()
    if (templates.length)
      await payload.delete({ collection: 'templates', where: { id: { in: templates } } })
  }
})

test('model settings have unique names and support keyboard selection', async ({ page }) => {
  await gotoHydrated(page, '/admin/globals/llm-settings')
  const inputs = page.locator('.datum-setting').getByRole('combobox')
  await expect(inputs).toHaveCount(11)
  const names = new Set<string>()
  for (const control of await inputs.all()) {
    await expect(control).toHaveAccessibleName(/\S/)
    names.add(
      await control.evaluate((el) => (el as HTMLSelectElement).labels?.[0]?.textContent ?? ''),
    )
  }
  expect(names.size).toBe(11)
  const generate = page.getByRole('combobox', { name: 'Generate', exact: true })
  await generate.focus()
  const initial = await generate.inputValue()
  await generate.press(initial ? 'Home' : 'ArrowDown')
  await expect(generate).not.toHaveValue(initial)
  await generate.selectOption(initial)
})
