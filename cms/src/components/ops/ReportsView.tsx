import type { AdminViewServerProps } from 'payload'
import { DefaultTemplate } from '@payloadcms/next/templates'
import { Gutter } from '@payloadcms/ui'
import { redirect } from 'next/navigation'

import { loadDashboard, REPORT_PAGE_SIZE } from '../../lib/reportQueries'
import { ReportsPanel } from './ReportsPanel'
import type { CostReport } from '../../lib/reportTypes'

export async function ReportsView(props: AdminViewServerProps) {
  const { initPageResult, params, searchParams } = props
  const { req, visibleEntities, permissions, locale } = initPageResult

  if (!req.user) {
    redirect('/admin/login')
  }

  const rawPeriod = searchParams?.period
  const periodStr = Array.isArray(rawPeriod) ? rawPeriod[0] : rawPeriod
  const period: CostReport['period'] =
    periodStr === 'month' || periodStr === 'all' || periodStr === 'week' ? periodStr : 'week'

  let periodStart: string | null = null
  if (period !== 'all') {
    const days = period === 'week' ? 7 : 30
    // Period window is evaluated at request time for cost-log filtering.
    // eslint-disable-next-line react-hooks/purity -- server request boundary, not a React render impurity
    periodStart = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()
  }

  const page = (value: unknown) =>
    typeof value === 'string' && /^[1-9]\d{0,6}$/.test(value) ? Number(value) : 1
  const failurePage = page(searchParams?.failures),
    reviewPage = page(searchParams?.reviews)
  const { summary, ledger, runs, health } = await loadDashboard(
    req,
    periodStart ?? undefined,
    failurePage,
    reviewPage,
  )
  const { aggregate, stages, ...economics } = ledger
  const costs: CostReport = { period, periodStart: periodStart?.slice(0, 10) ?? null, ...aggregate }

  return (
    <DefaultTemplate
      i18n={req.i18n}
      locale={locale}
      params={params}
      payload={req.payload}
      permissions={permissions}
      searchParams={searchParams as Record<string, string | string[] | undefined>}
      user={req.user}
      visibleEntities={visibleEntities}
    >
      <Gutter>
        <ReportsPanel
          summary={summary}
          costs={costs}
          stages={stages}
          runs={runs}
          health={health}
          economics={economics}
          paging={{ failurePage, reviewPage, size: REPORT_PAGE_SIZE }}
        />
      </Gutter>
    </DefaultTemplate>
  )
}
