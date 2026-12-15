import type { AdminViewServerProps } from 'payload'
import { DefaultTemplate } from '@payloadcms/next/templates'
import { Gutter } from '@payloadcms/ui'
import { notFound, redirect } from 'next/navigation'

import type { InformationGainRun, Template } from '../../payload-types'
import { activeRunIncludesArticle } from '../../lib/activeRuns'
import { lexicalBodyToHtml } from '../../lib/lexicalHtml'
import { loadActiveAudienceOptions } from '../../lib/loadWorkspaceReadiness'
import { samplePublishingAllowed } from '../../lib/runMode'
import { modeFromEnv } from '../../lib/workspaceReadiness'
import { ArticleReview } from './ArticleReview'
import { readAuditPage } from './auditPage'
import { isScheduleExpired, toBoardArticle, toRunView } from './articleStatus'

export async function ArticleReviewView(props: AdminViewServerProps) {
  const { initPageResult, params, searchParams } = props
  const { req, visibleEntities, permissions, locale } = initPageResult

  if (!req.user) {
    redirect('/admin/login')
  }

  const segments = Array.isArray(params?.segments) ? params.segments : []
  const idSegment = segments[2]
  if (!idSegment || Array.isArray(idSegment)) {
    notFound()
  }

  const id = Number(idSegment)
  if (!Number.isFinite(id)) {
    notFound()
  }

  // The template picker is only offered on `topic_selected` and the audience
  // picker only on `brief_review`, so those two reads wait for the article's
  // status; everything else is read alongside it.
  const articleRead = req.payload
    .findByID({
      collection: 'articles',
      id,
      depth: 1,
      populate: { templates: { name: true }, icps: { name: true } },
      user: req.user,
      overrideAccess: false,
    })
    .catch(() => null)
  const user = req.user
  const templatesRead = articleRead.then(async (found) =>
    found?.status === 'topic_selected' && !found.archived
      ? (
          await req.payload.find({
            collection: 'templates',
            select: { name: true },
            depth: 0,
            limit: 0,
            pagination: false,
            sort: 'name',
            user,
            overrideAccess: false,
          })
        ).docs
      : [],
  )
  const audiences = articleRead.then((found) =>
    found?.status === 'brief_review' && !found.archived
      ? loadActiveAudienceOptions(req.payload, user)
      : [],
  )

  const [article, templateDocs, audit, { docs: runDocs }, icps, inActiveRun] = await Promise.all([
    articleRead,
    templatesRead,
    readAuditPage(req.payload, user, id),
    // The latest scorecard for this article. `ArticleReview` cross-checks its
    // id against `article.informationGain.run` before presenting the two as
    // one state, so a run written after the article's summary was cleared (or
    // an article re-scored since) is shown as stale rather than silently
    // merged with the article's headline numbers.
    req.payload.find({
      collection: 'information-gain-runs',
      where: { article: { equals: id } },
      depth: 0,
      limit: 1,
      pagination: false,
      sort: ['-createdAt', '-id'],
      user: req.user,
      overrideAccess: false,
    }),
    audiences,
    // Whether a run is actually carrying this piece. Its status alone only
    // says a run *would* pick it up, and the header used to read that as
    // "Datum is working" on articles nothing had touched for days.
    activeRunIncludesArticle(req.payload, req.user, id),
  ])

  if (!article) notFound()

  const latestRun = (runDocs as InformationGainRun[])[0] ?? null

  const templates = (templateDocs as Template[]).map((t) => ({ id: t.id, name: t.name }))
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
        <ArticleReview
          activeRunIncludesArticle={inActiveRun}
          article={toBoardArticle(article)}
          /* The `publish-due` job runs on a five-minute cron, so an expired
             schedule is the gap before the next tick — or a worker that is
             not running. Either way the panel has to stop reading a date the
             piece should already have gone out on as a plan. Asked here, on
             the server, so the page does not render one answer and hydrate
             another. */
          scheduleExpired={isScheduleExpired(article.publishAt ?? null)}
          mode={modeFromEnv(process.env)}
          allowSamples={samplePublishingAllowed()}
          icps={icps}
          templates={templates}
          editHref={`/admin/collections/articles/${article.id}`}
          bodyHtml={lexicalBodyToHtml(article.body)}
          auditEntries={audit.entries}
          auditTotal={audit.total}
          run={latestRun ? toRunView(latestRun) : null}
        />
      </Gutter>
    </DefaultTemplate>
  )
}
