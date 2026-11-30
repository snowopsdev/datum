import type { AdminViewServerProps } from 'payload'
import { DefaultTemplate } from '@payloadcms/next/templates'
import { Gutter } from '@payloadcms/ui'
import { notFound, redirect } from 'next/navigation'
import React from 'react'

import type { InformationGainRun, Template } from '../../payload-types'
import { activeRunIncludesArticle } from '../../lib/activeRuns'
import { lexicalBodyToHtml } from '../../lib/lexicalHtml'
import { loadActiveAudienceOptions } from '../../lib/loadWorkspaceReadiness'
import { modeFromEnv } from '../../lib/workspaceReadiness'
import { ArticleReview } from './ArticleReview'
import type { AuditSummary } from './auditTypes'
import { formatAuditTimestamp, isScheduleExpired, toBoardArticle, toRunView } from './articleStatus'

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
    found?.status === 'topic_selected'
      ? (
          await req.payload.find({
            collection: 'templates',
            select: { name: true },
            depth: 0,
            limit: 50,
            pagination: false,
            sort: 'name',
            user,
            overrideAccess: false,
          })
        ).docs
      : [],
  )
  const audiences = articleRead.then((found) =>
    found?.status === 'brief_review' ? loadActiveAudienceOptions(req.payload, user) : [],
  )

  const [
    article,
    templateDocs,
    { docs: auditDocs },
    { docs: costDocs },
    { docs: runDocs },
    icps,
    inActiveRun,
  ] = await Promise.all([
    articleRead,
    templatesRead,
    req.payload.find({
      collection: 'article-audit',
      select: {
        actor: true,
        actorType: true,
        createdAt: true,
        event: true,
        fromStatus: true,
        pipelineRunId: true,
        stage: true,
        summary: true,
        toStatus: true,
      },
      where: { article: { equals: id } },
      depth: 0,
      limit: 100,
      sort: '-createdAt',
      user: req.user,
      overrideAccess: false,
    }),
    req.payload.find({
      collection: 'cost-log',
      select: {
        provider: true,
        model: true,
        costUsd: true,
        createdAt: true,
        pipelineRunId: true,
        stage: true,
      },
      where: { article: { equals: id } },
      depth: 0,
      limit: 100,
      sort: '-createdAt',
      user: req.user,
      overrideAccess: false,
    }),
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
      sort: '-createdAt',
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
  const auditEntries: AuditSummary[] = [
    ...auditDocs.map((entry): AuditSummary => ({
      id: `audit-${entry.id}`,
      actor: entry.actor,
      actorType: entry.actorType,
      createdAt: entry.createdAt,
      createdAtLabel: formatAuditTimestamp(entry.createdAt),
      source: { kind: 'audit', recordId: entry.id },
      event: entry.event,
      fromStatus: entry.fromStatus ?? null,
      pipelineRunId: entry.pipelineRunId ?? null,
      stage: entry.stage ?? null,
      summary: entry.summary,
      toStatus: entry.toStatus ?? null,
    })),
    ...costDocs.map((entry): AuditSummary => ({
      id: `cost-${entry.id}`,
      actor: [entry.provider, entry.model].filter(Boolean).join(' / ') || 'model',
      actorType: 'pipeline' as const,
      createdAt: entry.createdAt,
      createdAtLabel: formatAuditTimestamp(entry.createdAt),
      costUsd: entry.costUsd ?? 0,
      source: { kind: 'cost', recordId: entry.id },
      event: 'model_call_completed',
      fromStatus: null,
      pipelineRunId: entry.pipelineRunId,
      stage: entry.stage ?? null,
      summary: `${entry.stage ?? 'Model'} call completed`,
      toStatus: null,
    })),
  ].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))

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
          icps={icps}
          templates={templates}
          editHref={`/admin/collections/articles/${article.id}`}
          bodyHtml={lexicalBodyToHtml(article.body)}
          auditEntries={auditEntries}
          run={latestRun ? toRunView(latestRun) : null}
        />
      </Gutter>
    </DefaultTemplate>
  )
}
