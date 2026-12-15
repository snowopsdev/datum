'use client'

import { restartSampleAction } from './actions'
import { unwrap } from './actionResult'
import type { BriefIcpOption } from './BriefEditor'
import { scoreInvalidationNotice, type AuditSummary } from './auditTypes'
import type { BoardArticle, InformationGainRunView, TemplateOption } from './articleStatus'
import { PANEL_FOR_KEY, panelKeyFor } from './review'
import { ArticleBody } from './review/ArticleBody'
import { AuditTrail } from './review/AuditTrail'
import { ReviewHeader, ReviewTitle } from './review/ReviewHeader'
import { Scorecard } from './review/Scorecard'
import { SeoResearch } from './review/SeoResearch'
import { noticeText, useReviewAction } from './review/useReviewAction'
import './ops.css'

type Props = {
  article: BoardArticle
  /**
   * Whether a `queued`/`running` pipeline run lists this article. Without it a
   * runnable status is indistinguishable from work actually in flight, which
   * is what made the header claim "Datum is working" on pieces nothing was
   * touching.
   */
  activeRunIncludesArticle: boolean
  /**
   * Whether the article's `publishAt` had already passed when the page was
   * rendered. Resolved on the server rather than here: "is this date in the
   * past" is a reading of the clock, and a component that takes one during
   * render renders differently on the server than it does a moment later in
   * the browser. It goes stale the way every other value on this page goes
   * stale, and `router.refresh()` is what renews it.
   */
  scheduleExpired: boolean
  mode: 'mock' | 'live'
  /** Active audiences the brief may switch between. */
  icps: BriefIcpOption[]
  templates: TemplateOption[]
  editHref: string
  bodyHtml: string
  auditEntries: AuditSummary[]
  allowSamples?: boolean
  auditTotal?: number
  run: InformationGainRunView | null
}

/**
 * The review page: one article, the evidence for a decision on the left, the
 * controls for it on the right.
 *
 * Composition only. Every block here is a component in `review/`, and the
 * aside's controls are whichever panel `PANEL_FOR_KEY` names — so "what can
 * a reviewer do at this status" is answered by one lookup table rather than by
 * nine status checks reading around each other's state.
 */
export function ArticleReview({
  article,
  activeRunIncludesArticle,
  scheduleExpired,
  mode,
  icps,
  templates,
  editHref,
  bodyHtml,
  auditEntries,
  auditTotal,
  allowSamples,
  run,
}: Props) {
  const action = useReviewAction()
  const summaryRun = article.informationGain?.run
  const summaryRunId = typeof summaryRun === 'number' ? summaryRun : (summaryRun?.id ?? null)
  const runIsCurrent = run != null && summaryRunId === run.id
  const sample = article.pipelineMode === 'mock'
  const restart =
    sample &&
    mode === 'live' &&
    (!article.archived || article.status === 'published') &&
    !activeRunIncludesArticle &&
    article.status !== 'topic_selected'
  const lockedBrief =
    article.pipelineMode === 'live' && mode === 'mock' && article.status === 'brief_review'
  const hiddenPublication = sample && !allowSamples && article.status === 'published'
  const StatusPanel = PANEL_FOR_KEY[panelKeyFor(article)]

  return (
    <div id="ops-main" tabIndex={-1} className="datum-ops">
      <ReviewHeader
        activeRunIncludesArticle={activeRunIncludesArticle}
        article={article}
        readOnly={restart || lockedBrief || hiddenPublication}
      />

      <div className="datum-ops__review">
        <div className="datum-ops__review-main">
          <ReviewTitle article={article} />
          <ArticleBody article={article} bodyHtml={bodyHtml} icps={icps} mode={mode} />
          <SeoResearch article={article} bodyHtml={bodyHtml} />
          {run ? (
            <Scorecard isCurrent={runIsCurrent} run={run} summaryRunId={summaryRunId} />
          ) : null}
        </div>

        <aside className="datum-ops__review-aside">
          {article.pipelineMode === 'mock' && (
            <p className="datum-ops__warn" role="note">
              <strong>Sample content</strong> · Generated in mock mode. Use only on a demo site.
              Live publication requires fresh research and review.
            </p>
          )}
          {/* Errors are announced and stay beside the action that failed; the
              toast region is polite-only and gone in seconds. */}
          {action.error ? (
            <p className="datum-ops__error" role="alert">
              {action.error}
            </p>
          ) : null}
          {action.notice ? (
            <p className="datum-ops__ok" role="status">
              {noticeText(action.notice)}
              {typeof action.notice !== 'string' && action.notice.href ? (
                <>
                  {' '}
                  <a href={action.notice.href} rel="noreferrer noopener" target="_blank">
                    {action.notice.hrefLabel ?? 'View it'}
                  </a>
                </>
              ) : null}
              {action.undo ? (
                <>
                  {' '}
                  <button
                    type="button"
                    className="datum-ops__link-btn"
                    data-notice-undo=""
                    disabled={action.pending}
                    onClick={action.runUndo}
                  >
                    {action.undo.label}
                  </button>
                </>
              ) : null}
            </p>
          ) : null}

          {restart ? (
            <section className="datum-ops__panel">
              <h2>Restart with live research</h2>
              <div className="datum-ops__panel-body">
                <p>
                  {article.archived &&
                    'This returns the topic to the content list without republishing it. '}
                  Keep the topic, template, audience and audit history. Restarting removes the
                  sample brief, draft, checks, approvals and publication schedule. You confirm
                  provider costs separately before research starts.
                </p>
                {action.armed === 'restart-sample' ? (
                  <>
                    <button
                      type="button"
                      className="datum-ops__btn datum-ops__btn--danger"
                      data-confirm-go="restart-sample"
                      disabled={action.pending}
                      onClick={() =>
                        action.runAction(async () => {
                          unwrap(await restartSampleAction(article.id, article.updatedAt))
                          action.setNotice(
                            'Sample cleared. Run the next stage to start fresh research.',
                          )
                        })
                      }
                    >
                      Confirm restart
                    </button>
                    <button
                      type="button"
                      className="datum-ops__btn"
                      disabled={action.pending}
                      onClick={action.disarm}
                    >
                      Cancel
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="datum-ops__btn"
                    data-confirm-trigger="restart-sample"
                    onClick={() => action.arm('restart-sample')}
                  >
                    Restart sample
                  </button>
                )}
              </div>
            </section>
          ) : hiddenPublication ? (
            <p>This sample is hidden from readers. Switch to live providers to restart it.</p>
          ) : lockedBrief && !article.archived ? (
            <p>Switch back to live providers to edit or approve this brief.</p>
          ) : sample && !allowSamples && article.status === 'approved' && !article.archived ? (
            <p>Sample publication and scheduling are disabled on this site.</p>
          ) : (
            <StatusPanel
              action={action}
              activeRunIncludesArticle={activeRunIncludesArticle}
              article={article}
              editHref={editHref}
              mode={mode}
              run={run}
              runIsCurrent={runIsCurrent}
              scheduleExpired={scheduleExpired}
              scoreInvalidatedBy={scoreInvalidationNotice(article.status, auditEntries)}
              templates={templates}
            />
          )}

          <AuditTrail
            key={`${article.id}-${auditEntries[0]?.id}`}
            articleId={article.id}
            entries={auditEntries}
            total={auditTotal}
          />
        </aside>
      </div>
    </div>
  )
}
