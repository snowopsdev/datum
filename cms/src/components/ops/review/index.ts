import type React from 'react'

import type { ArticleStatus } from '../../../lib/articleStatusMeta'
import { ApprovedPanel } from './panels/ApprovedPanel'
import { ArchivedPanel } from './panels/ArchivedPanel'
import { BriefPanel } from './panels/BriefPanel'
import { NeedsRevisionPanel } from './panels/NeedsRevisionPanel'
import { PublishedPanel } from './panels/PublishedPanel'
import { ReviewDecisionPanel } from './panels/ReviewDecisionPanel'
import { RunNextStagePanel } from './panels/RunNextStagePanel'
import { VerifiedPanel } from './panels/VerifiedPanel'
import type { PanelProps } from './types'

export type { PanelProps } from './types'
export type { ReviewAction } from './useReviewAction'

/** One panel per status. Archiving overrides the status and makes the article read-only. */
export const PANEL_FOR_KEY: Record<ArticleStatus | 'archived', React.ComponentType<PanelProps>> = {
  archived: ArchivedPanel,
  topic_selected: RunNextStagePanel,
  brief_review: BriefPanel,
  researched: RunNextStagePanel,
  drafted: RunNextStagePanel,
  qa_passed: RunNextStagePanel,
  verified: VerifiedPanel,
  needs_review: ReviewDecisionPanel,
  blocked: ReviewDecisionPanel,
  needs_revision: NeedsRevisionPanel,
  approved: ApprovedPanel,
  published: PublishedPanel,
}

export function panelKeyFor(article: {
  status: ArticleStatus
  archived: boolean
}): ArticleStatus | 'archived' {
  return article.archived ? 'archived' : article.status
}
