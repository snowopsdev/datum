import type { MetadataRoute } from 'next'
import { getPayload } from 'payload'
import config from '@/payload.config'
import { getMetadataBase } from '@/lib/siteUrl'
import { PUBLIC } from '@/lib/findPublishedArticle'

export const revalidate = 300
export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const base = getMetadataBase()
  if (!base) return []
  const payload = await getPayload({ config })
  const entries: MetadataRoute.Sitemap = [{ url: base.href }]
  let lastId = 0
  for (;;) {
    const { docs } = await payload.find({
      collection: 'articles',
      depth: 0,
      sort: 'id',
      limit: 1000,
      pagination: false,
      select: { slug: true, publishedAt: true, contentUpdatedAt: true },
      where: { and: [PUBLIC, { id: { greater_than: lastId } }] },
    })
    for (const article of docs) {
      entries.push({
        url: new URL(`/articles/${article.slug || article.id}`, base).href,
        lastModified: article.contentUpdatedAt ?? article.publishedAt ?? undefined,
      })
    }
    if (docs.length < 1000) return entries
    lastId = docs[docs.length - 1].id
  }
}
