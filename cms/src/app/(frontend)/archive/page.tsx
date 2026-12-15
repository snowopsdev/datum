import { notFound, redirect } from 'next/navigation'
import { renderArticleIndex } from '@/components/public/ArticleIndex'

export default async function Archive({
  searchParams,
}: {
  searchParams: Promise<{ before?: string | string[]; id?: string | string[] }>
}) {
  const { before, id } = await searchParams
  if (before === undefined && id === undefined) redirect('/')
  if (
    typeof id !== 'string' ||
    !/^[1-9][0-9]*$/.test(id) ||
    Number(id) > 2147483647 ||
    typeof before !== 'string' ||
    (before && (!Number.isFinite(Date.parse(before)) || new Date(before).toISOString() !== before))
  )
    notFound()
  return renderArticleIndex({ publishedAt: before || null, id: Number(id) })
}
