import type { Browser, BrowserContext, Page } from '@playwright/test'
import { expect } from '@playwright/test'

export interface LoginOptions {
  dashboardPath?: '/admin' | '/admin/ops/content'
  page: Page
  user: {
    email: string
    password: string
  }
}

/**
 * Logs the user into the admin panel via the login page.
 *
 * Paths are relative so Playwright resolves them against the configured
 * `baseURL`, which is the one place that knows `TEST_BASE_URL` and `TEST_PORT`.
 */
export async function login({ dashboardPath = '/admin', page, user }: LoginOptions): Promise<void> {
  await page.goto('/admin/login')

  await page.fill('#field-email', user.email)
  await page.fill('#field-password', user.password)
  await page.click('button[type="submit"]')

  await page.waitForURL(dashboardPath)

  const dashboardArtifact = page.locator('span[title="Dashboard"]')
  await expect(dashboardArtifact).toBeVisible()
}

type Cookies = Awaited<ReturnType<BrowserContext['cookies']>>

/**
 * Signs in once, in a throwaway context, and returns the session cookies.
 *
 * For specs that want a fresh context per test (their own localStorage, no
 * leftover dialogs) without paying for a login form each time: call it from
 * `beforeAll`, then `page.context().addCookies(cookies)` in `beforeEach`.
 */
export async function signInCookies(browser: Browser, user: LoginOptions['user']): Promise<Cookies> {
  const context = await browser.newContext()
  try {
    const page = await context.newPage()
    await page.goto('/admin/login')
    await page.fill('#field-email', user.email)
    await page.fill('#field-password', user.password)
    await page.click('button[type="submit"]')
    await page.waitForURL((url) => !url.pathname.endsWith('/login'))
    return await context.cookies()
  } finally {
    await context.close()
  }
}
