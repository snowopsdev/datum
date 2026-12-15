import type { Where } from 'payload'
import { PUBLIC } from './findPublishedArticle'

export type PublicationCursor = { id: number; publishedAt?: string | null }
export function olderHref({ publishedAt, id }: PublicationCursor) {
  return `/archive?${new URLSearchParams({ before: publishedAt ?? '', id: String(id) })}`
}

/** Postgres sorts null dates first in descending order. ID breaks every tie. */
export function archiveWhere({ publishedAt, id }: PublicationCursor): Where {
  const earlierId = { id: { less_than: id } }
  const older: Where = publishedAt
    ? {
        or: [
          { publishedAt: { less_than: publishedAt } },
          { and: [{ publishedAt: { equals: publishedAt } }, earlierId] },
        ],
      }
    : {
        or: [
          { publishedAt: { exists: true } },
          { and: [{ publishedAt: { exists: false } }, earlierId] },
        ],
      }
  return { and: [PUBLIC, older] }
}
