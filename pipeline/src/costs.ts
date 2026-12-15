import type { Payload, Where } from 'payload'

// After a sample is restarted, its mock calls remain in the audit ledger.
// Article estimates count only the current mode, even across the transition.
export function articleCostWhere(articleId: number, mode: 'mock' | 'live'): Where {
  return {
    article: { equals: articleId },
    provider: mode === 'mock' ? { equals: 'mock' } : { not_equals: 'mock' },
  }
}

/** Sum article spend without loading the saved model evidence. */
export async function sumArticleCost(
  payload: Payload,
  articleId: number,
  mode: 'live' | 'mock',
): Promise<number> {
  const { docs } = await payload.find({
    collection: 'cost-log',
    where: articleCostWhere(articleId, mode),
    select: { costUsd: true },
    pagination: false,
    depth: 0,
    overrideAccess: true,
  })
  return docs.reduce((sum, row) => sum + (row.costUsd ?? 0), 0)
}
