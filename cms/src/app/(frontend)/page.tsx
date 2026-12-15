import { renderArticleIndex } from '@/components/public/ArticleIndex'

// Keep the newest page static. Archive requests use a separate cursor route.
export const revalidate = 300

export default function HomePage() {
  return renderArticleIndex()
}
