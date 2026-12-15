import type { Payload } from 'payload'

/** The primary topic reserved by an article, even if archived. */
export function keywordKey(keyword: string): string {
  return keyword.trim().toLowerCase().replace(/\s+/g, ' ')
}

/** A concurrent create may have won since the availability check. */
export async function keywordOwner(payload: Payload, keyword: string) {
  const { docs } = await payload.find({
    collection: 'articles',
    where: { keywordKey: { equals: keywordKey(keyword) } },
    depth: 0,
    limit: 1,
    pagination: false,
    select: { keyword: true },
  })
  return docs[0]?.id
}
