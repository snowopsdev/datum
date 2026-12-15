import { excludeSamples, samplePublishingAllowed } from './runMode'
import { cache } from 'react'
import type { Payload, Where } from 'payload'

import type { Article } from '@/payload-types'

export type PublishedArticle = Pick<
  Article,
  | 'id'
  | 'slug'
  | 'title'
  | 'keyword'
  | 'body'
  | 'faqItems'
  | 'titleTag'
  | 'metaDescription'
  | 'ogTitle'
  | 'ogDescription'
  | 'ogImage'
  | 'publishedAt'
  | 'contentUpdatedAt'
>

const publicFields = {
  slug: true,
  title: true,
  keyword: true,
  body: true,
  faqItems: true,
  titleTag: true,
  metaDescription: true,
  ogTitle: true,
  ogDescription: true,
  ogImage: true,
  publishedAt: true,
  contentUpdatedAt: true,
} as const

/**
 * What makes a piece public: published and not archived. Archiving a published
 * article withdraws it from the site (`archiveArticleAction` purges the cache).
 * `not_equals: true` rather than `equals: false` so a row with no value counts.
 */
export const PUBLIC: Where = {
  and: [
    { status: { equals: 'published' } },
    { archived: { not_equals: true } },
    ...(samplePublishingAllowed() ? [] : [excludeSamples()]),
  ],
}

/** Resolve a published article by slug, or by numeric id when the path is an ID fallback. */
export const findPublishedArticle = cache(async function findPublishedArticle(
  payload: Payload,
  slugOrId: string,
): Promise<PublishedArticle | null> {
  const bySlug = await payload.find({
    collection: 'articles',
    select: publicFields,
    where: {
      and: [PUBLIC, { slug: { equals: slugOrId } }],
    },
    limit: 1,
    depth: 0,
    overrideAccess: true,
  })
  if (bySlug.docs[0]) return bySlug.docs[0] as PublishedArticle

  const id = /^\d+$/.test(slugOrId) ? Number(slugOrId) : NaN
  // Postgres `int4` ids: a longer run of digits is not an id, and querying it
  // would fail the request with a 500 instead of the 404 it deserves.
  if (Number.isSafeInteger(id) && id > 0 && id <= 2_147_483_647) {
    const where: Where = { and: [PUBLIC, { id: { equals: id } }] }
    const byId = await payload.find({
      collection: 'articles',
      select: publicFields,
      where,
      limit: 1,
      depth: 0,
      overrideAccess: true,
    })
    if (byId.docs[0]) return byId.docs[0] as PublishedArticle
  }

  return null
})
