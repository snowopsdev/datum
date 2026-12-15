import { APIError, type CollectionBeforeChangeHook } from 'payload'
import { samplePublishingAllowed, checkStageMode } from './runMode'
import { keywordKey } from './keywordKey'

/** Derive both protected fields here. Neither is accepted from a document edit. */
export const enforceArticleOrigin: CollectionBeforeChangeHook = ({
  data,
  originalDoc,
  context,
}) => {
  const keyword = data.keyword ?? originalDoc?.keyword
  if (typeof keyword === 'string') {
    const key = keywordKey(keyword)
    if (!key) throw new APIError('A primary keyword cannot be blank.', 400)
    data.keywordKey = key
  }
  const previous = originalDoc?.pipelineMode ?? null
  const origin = context.pipelineMode
  if (origin === 'mock' || origin === 'live') {
    checkStageMode(
      previous,
      origin,
      (context.articleAudit as { stage?: string } | undefined)?.stage ?? '',
    )
    if (
      previous === 'mock' &&
      origin === 'live' &&
      (originalDoc.body || originalDoc.research?.snapshot || originalDoc.brief?.approvedAt)
    ) {
      throw new APIError(
        'Restart the sample from the article review page before running live research.',
        409,
      )
    }
    data.pipelineMode = origin
  } else data.pipelineMode = previous
  if (data.pipelineMode === 'mock' && !samplePublishingAllowed()) {
    const publishing =
      (data.status ?? originalDoc?.status) === 'published' &&
      (originalDoc?.status !== 'published' || (originalDoc.archived && data.archived === false))
    if (publishing || (data.publishAt && data.publishAt !== originalDoc?.publishAt)) {
      throw new APIError(
        'Sample content cannot be published here. Restart from research with live providers and review the new draft.',
        409,
      )
    }
  }
  return data
}
