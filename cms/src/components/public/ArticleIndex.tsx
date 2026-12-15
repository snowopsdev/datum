import Link from 'next/link'
import { getPayload } from 'payload'

import config from '@/payload.config'
import { AdminLink } from '@/components/public/AdminLink'
import { formatArticleDate } from '@/lib/articleReader'
import { PUBLIC } from '@/lib/findPublishedArticle'

import { archiveWhere, type PublicationCursor, olderHref } from '@/lib/articleArchive'

export async function renderArticleIndex(cursor?: PublicationCursor) {
  const payloadConfig = await config
  const payload = await getPayload({ config: payloadConfig })

  const [{ docs: published }, profile] = await Promise.all([
    payload.find({
      collection: 'articles',
      select: {
        title: true,
        keyword: true,
        slug: true,
        metaDescription: true,
        publishedAt: true,
      },
      where: cursor ? archiveWhere(cursor) : PUBLIC,
      limit: 13,
      pagination: false,
      depth: 0,
      sort: ['-publishedAt', '-id'],
      overrideAccess: true,
    }),
    payload.findGlobal({
      slug: 'workspace-profile',
      select: { companyName: true },
      depth: 0,
      overrideAccess: true,
    }),
  ])

  const companyName = profile.companyName?.trim()

  return (
    <div className="datum-home">
      <header className="datum-home__top">
        <div className="datum-home__logo">Datum</div>
        {/* Readers get no sign-in link; editors go straight to /admin. */}
        <AdminLink href={`${payloadConfig.routes.admin}/ops/content`} />
      </header>
      {/* The layout already wraps every page in <main>; a second one is invalid. */}
      <div className="datum-home__main">
        {cursor && <Link href="/">Newest articles</Link>}
        <h1>{cursor ? 'Article archive' : 'Published articles'}</h1>
        {/* No lede without a company name: the fallback repeated the heading
            word for word, which reads as a rendering bug rather than a
            subtitle. An unnamed workspace gets the heading alone. */}
        {companyName ? <p className="datum-home__lede">Articles from {companyName}</p> : null}
        {published.length === 0 ? (
          <p className="datum-home__empty">No published articles yet.</p>
        ) : (
          <ul className="datum-home__list">
            {published.slice(0, 12).map((a) => {
              const date = formatArticleDate(a.publishedAt)
              return (
                <li key={a.id}>
                  <Link href={`/articles/${a.slug || a.id}`}>
                    <span className="datum-home__item-title">{a.title || a.keyword}</span>
                    {a.metaDescription ? (
                      <span className="datum-home__item-dek">{a.metaDescription}</span>
                    ) : null}
                    {date ? (
                      <time className="datum-home__item-date" dateTime={a.publishedAt ?? undefined}>
                        {date}
                      </time>
                    ) : null}
                  </Link>
                </li>
              )
            })}
          </ul>
        )}
        {published.length > 12 && (
          <Link className="datum-home__older" href={olderHref(published[11])}>
            Older articles
          </Link>
        )}
      </div>
    </div>
  )
}
