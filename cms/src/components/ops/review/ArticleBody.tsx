'use client'

import type { BriefIcpOption } from '../BriefEditor'
import type { BoardArticle } from '../articleStatus'
import { BriefMain, ApprovedBrief } from './panels/BriefPanel'

/**
 * The draft, or the brief editor in its place.
 *
 * The prose block is `hidden` rather than unmounted at `brief_review` so the
 * body is still in the document for anything reading it, exactly as before.
 */
export function ArticleBody({
  article,
  bodyHtml,
  icps,
  mode,
}: {
  article: BoardArticle
  bodyHtml: string
  icps: BriefIcpOption[]
  mode: 'mock' | 'live'
}) {
  const isBriefReview = article.status === 'brief_review'
  const editable = !article.archived && (!article.pipelineMode || article.pipelineMode === mode)
  return (
    <>
      {isBriefReview && editable ? <BriefMain article={article} icps={icps} mode={mode} /> : null}
      {isBriefReview && !editable ? (
        <section className="datum-ops__block">
          <h3>{article.archived ? 'Archived brief' : 'Brief (read only)'}</h3>
          <p>{article.brief?.angle}</p>
          <p>{article.brief?.audience}</p>
          <ol>
            {article.brief?.sections?.map((section, index) => (
              <li key={section.id ?? index}>
                {section.heading}
                {section.notes ? ` — ${section.notes}` : ''}
              </li>
            ))}
          </ol>
          <p>{article.brief?.notes}</p>
        </section>
      ) : null}
      {!isBriefReview ? <ApprovedBrief article={article} /> : null}
      <div className="datum-ops__prose" hidden={isBriefReview && editable}>
        <h3>Article body</h3>
        {bodyHtml ? (
          <div className="datum-ops__body" dangerouslySetInnerHTML={{ __html: bodyHtml }} />
        ) : (
          <p>
            {article.metaDescription ||
              article.researchHint ||
              (article.status === 'topic_selected'
                ? 'Nothing written yet. Research runs first, then you approve a brief.'
                : 'No body yet.')}
          </p>
        )}
      </div>
    </>
  )
}
