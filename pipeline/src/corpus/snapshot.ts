import { keywordKey } from '../../../cms/src/lib/keywordKey'
import { excludeSamples } from '../../../cms/src/lib/runMode'
/**
 * Builds — or reuses — the corpus snapshot a keyword is scored against: the
 * top-ranking pages' text, the claims extracted from them, our own published
 * articles on the same topic, and the consensus facets and gaps that fall out
 * of clustering all of it.
 *
 * A snapshot is expensive (one crawl and one LLM call per baseline document),
 * so it is keyed by (keyword, country) and shared by every article on that
 * keyword until it ages out. Reuse is the normal path; building is the
 * exception. Everything above `getOrBuildSnapshot` is pure and unit-tested —
 * the builder itself needs Payload and the network, so it is not.
 *
 * Only the fetch layer tolerates failure: a page that will not load is recorded
 * with its reason and the snapshot goes `partial`. A claim-extraction reply
 * that does not parse fails the whole snapshot, because a silently thinner
 * baseline would quietly inflate every novelty score computed against it — the
 * same reason a claim whose excerpt is not in the page is counted rather than
 * dropped (`countUnverifiedExcerpts`). A build that parses everything and still
 * ends up with no claims is recorded as `empty` for the same reason: a baseline
 * of nothing is not a baseline, and reusing it for a fortnight would let every
 * draft on that keyword score as wholly novel.
 *
 * An `empty` build is persisted and then **thrown**, not returned. The row is
 * the audit record of the attempt; the throw is what stops the article that
 * paid for it from advancing to `researched` with no facets and no baseline and
 * then being generated ungoverned. `runPipeline` catches it per article, so the
 * article keeps `topic_selected` and the next run retries it while the rest of
 * the batch carries on.
 */

import { createHash } from 'node:crypto'

import type { Article, CorpusSnapshot, Template } from '../../../cms/src/payload-types'
import type { SerpResearch } from '../ahrefs'
import { config } from '../config'
import {
  type BaselineClaim,
  type Facet,
  hostnameOf,
  type InformationGap,
  parseFacetClustering,
  parsePageClaims,
  type QueryClusterEntry,
  selectInternalCorpus,
} from '../informationGain/lib'
import { completeJSONLogged } from '../llm'
import type { StageContext } from '../stages'
import { userAgentFor } from '../tenant'

import { mapWithConcurrency } from './concurrency'
import { fetchPage, type FetchedPage } from './fetchPage'
import {
  countUnverifiedExcerpts,
  type InternalCorpusDoc,
  type InternalCorpusEntry,
  internalCorpusEntry,
} from './internalCorpus'
import {
  FACET_CLUSTERING_SYSTEM,
  facetClusteringUser,
  PAGE_CLAIM_EXTRACTION_SYSTEM,
  pageClaimUser,
} from './prompts'

/** How long a captured corpus stays good enough to score a new draft against. */
export const SNAPSHOT_REUSE_DAYS = 14

/** Ranking pages crawled per snapshot. */
export const SERP_PAGE_CAP = 10

/** Our own published articles compared against, most topically related first. */
export const INTERNAL_CORPUS_CAP = 5

/** Claims sent to the clustering call; beyond this the prompt costs more than it learns. */
export const FACET_CLAIM_CAP = 400

/**
 * The share of `FACET_CLAIM_CAP` held back for our own articles' claims. Ten
 * SERP pages can fill the whole cap on their own, and without a reserve the
 * internal claims — always pooled last — would never reach clustering.
 */
export const INTERNAL_FACET_CLAIM_RESERVE = 100

/**
 * The claims sent to facet clustering: SERP claims first, then internal ones,
 * with up to `INTERNAL_FACET_CLAIM_RESERVE` of the cap kept for the internal
 * claims whenever there are any. A reserve the internal side does not use is
 * left to the SERP claims.
 */
export function facetClusteringClaims(
  serpClaims: BaselineClaim[],
  internalClaims: BaselineClaim[],
  cap = FACET_CLAIM_CAP,
): BaselineClaim[] {
  const internal = internalClaims.slice(0, Math.min(INTERNAL_FACET_CLAIM_RESERVE, cap))
  return [...serpClaims.slice(0, cap - internal.length), ...internal]
}

/** Pages fetched, and pages sent for claim extraction, at a time. */
const CONCURRENCY = 3

const DAY_MS = 24 * 60 * 60 * 1000

export { keywordKey } from '../../../cms/src/lib/keywordKey'

/** A snapshot's age in days, or null when `capturedAt` is not a date we can read. */
export function snapshotAgeDays(capturedAt: string, now: Date): number | null {
  const at = Date.parse(capturedAt)
  return Number.isNaN(at) ? null : (now.getTime() - at) / DAY_MS
}

/**
 * Whether an existing snapshot can stand in for a fresh crawl. An `empty` one
 * never can — it recorded a failed crawl or a claimless one, not a baseline —
 * and neither can one whose timestamp is unreadable, since we cannot tell how
 * stale it is.
 */
export function isSnapshotReusable(
  doc: { capturedAt: string; status: string },
  now: Date,
): boolean {
  if (doc.status === 'empty') return false
  const age = snapshotAgeDays(doc.capturedAt, now)
  return age !== null && age < SNAPSHOT_REUSE_DAYS
}

/** How many recent snapshots to consider before deciding to rebuild. */
export const REUSE_LOOKBACK = 3

/**
 * The newest reusable snapshot from a newest-first list, or null.
 *
 * Looking past the first row matters: a total crawl failure writes an `empty`
 * row, and testing only the newest one would let that failure shadow a perfectly
 * good snapshot from two days ago and pay for the whole crawl again.
 */
export function pickReusable<T extends { capturedAt: string; status: string }>(
  docs: T[],
  now: Date,
): T | null {
  return docs.find((doc) => isSnapshotReusable(doc, now)) ?? null
}

/**
 * `empty` means there is no baseline to score against, for either of two
 * reasons: no page yielded text at all, or pages were read but extraction
 * produced no claims. Both are unusable — an `empty` snapshot is never reused,
 * and the build that produced it throws rather than handing it back — and the
 * stored row still tells them apart: a claimless build has
 * `baselineDocCount > 0` with `failedPageCount` counting only the pages that
 * genuinely failed, where a failed crawl has `baselineDocCount` at zero and
 * every page in `failedPageCount`. `emptySnapshotMessage` names which one it was.
 */
export function snapshotStatus(
  okPages: number,
  failedPages: number,
  claimCount: number,
): 'complete' | 'partial' | 'empty' {
  if (okPages <= 0 || claimCount <= 0) return 'empty'
  return failedPages > 0 ? 'partial' : 'complete'
}

/**
 * The diagnostic an `empty` build throws with, kept pure so it can be read at a
 * glance and asserted on in tests.
 *
 * It names both numbers that decide which kind of empty this was — a crawl that
 * brought back nothing (`okPages` at zero) versus pages that read fine but
 * yielded no claims (`okPages` above zero, `claims` at zero) — plus the id of
 * the row that was still written, so the failed attempt can be looked up.
 */
export function emptySnapshotMessage(details: {
  snapshotId: string | number
  keyword: string
  okPages: number
  crawledPages: number
  unusablePages: number
  internalDocs: number
  claims: number
}): string {
  const cause =
    details.okPages === 0
      ? 'no page could be read'
      : 'claim extraction produced no claims from the pages that were read'
  return (
    `corpus snapshot ${details.snapshotId} for "${details.keyword}" is empty: ${cause}. ` +
    `${details.okPages}/${details.crawledPages} ranking page(s) read ` +
    `(${details.unusablePages} failed or skipped), ${details.internalDocs} internal ` +
    `article(s), ${details.claims} claim(s). The row is kept as the audit record of the ` +
    'failed attempt; this article keeps its status so the next run retries it.'
  )
}

export function textHash(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * A fingerprint of the crawled corpus: which URLs, and what each one said.
 * Sorted, so re-crawling the same pages in a different SERP order produces the
 * same hash and a rebuild can be recognised as "nothing actually changed".
 */
export function snapshotHash(pages: { url: string; textHash: string }[]): string {
  return textHash(
    pages
      .map((page) => `${page.url}|${page.textHash}`)
      .sort()
      .join('\n'),
  )
}

/** One row of the snapshot's `pages` array, built from a SERP result plus its fetch. */
type PageRow = NonNullable<CorpusSnapshot['pages']>[number]

/** The snapshot fields the research stage reads back; a reused row is loaded with only these. */
export type ResolvedSnapshot = Pick<
  CorpusSnapshot,
  'id' | 'capturedAt' | 'status' | 'facets' | 'gaps' | 'baselineDocCount'
>

/**
 * The corpus snapshot for this article's keyword: an existing one when it is
 * fresh enough, otherwise a newly crawled, extracted, and clustered one.
 *
 * `queryCluster` is passed in rather than derived here because the research
 * stage builds it from the same SERP response and stores it on the article too;
 * deriving it twice is how the two copies drift.
 *
 * Every snapshot this resolves to is usable: a build that comes out `empty` is
 * written for the audit trail and then thrown (`emptySnapshotMessage`), never
 * returned, so no caller has to defend against a baseline of nothing.
 */
export async function getOrBuildSnapshot(
  ctx: StageContext,
  article: Article,
  template: Template,
  serp: SerpResearch,
  queryCluster: QueryClusterEntry[],
): Promise<ResolvedSnapshot> {
  const now = new Date()
  const key = keywordKey(article.keyword)
  const country = config.ahrefsCountry

  const { docs: existing } = await ctx.payload.find({
    collection: 'corpus-snapshots',
    where: {
      and: [
        { mode: { equals: ctx.mode } },
        { keywordKey: { equals: key } },
        { country: { equals: country } },
      ],
    },
    sort: '-capturedAt',
    limit: REUSE_LOOKBACK,
    // Reuse needs only these; the full row carries every page's text and claim.
    select: { capturedAt: true, status: true, facets: true, gaps: true, baselineDocCount: true },
    depth: 0,
  })
  const previous = pickReusable(existing, now)
  if (previous) {
    const ageDays = Math.floor(snapshotAgeDays(previous.capturedAt, now) ?? 0)
    console.log(`[research] reusing corpus snapshot ${previous.id} (${ageDays}d old)`)
    return previous
  }

  // Crawl the ranking pages.
  const serpPages = serp.pages.slice(0, SERP_PAGE_CAP)
  // The crawler identifies itself with the workspace's own domain so a site
  // owner who sees the hit has somewhere to complain to.
  const userAgent = userAgentFor(ctx.tenant.profile.targetDomain)
  const fetched = await mapWithConcurrency(serpPages, CONCURRENCY, (page) =>
    // The run's mode, not the process default: a mock run must never crawl.
    fetchPage(page.url, { userAgent, mock: ctx.mode === 'mock', signal: ctx.signal }),
  )
  const crawled = serpPages.map((page, index) => ({
    page,
    fetched: fetched[index] as FetchedPage,
  }))
  const okPages = crawled.filter((entry) => entry.fetched.status === 'ok')
  // A skipped page (a PDF, say) is as unusable as a failed one for the baseline.
  const unusablePages = crawled.length - okPages.length

  const unverifiedByPosition = new Map<number, number>()
  const pageRowsFor = (claimCountFor: (docId: string) => number): PageRow[] =>
    crawled.map(({ page, fetched }) => ({
      position: page.position,
      url: page.url,
      title: fetched.title ?? page.title,
      domain: hostnameOf(page.url),
      domainRating: page.domainRating,
      fetchStatus: fetched.status,
      failureReason: fetched.reason,
      chars: fetched.chars,
      textHash: fetched.status === 'ok' ? textHash(fetched.text) : null,
      text: fetched.status === 'ok' ? fetched.text : null,
      claimCount: claimCountFor(`serp:${page.position}`),
      unverifiedExcerptCount: unverifiedByPosition.get(page.position) ?? null,
    }))

  // Nothing readable on the SERP: the snapshot is `empty` whatever else we
  // could add, so record the failed crawl and stop before paying for internal
  // corpus extraction and clustering that cannot rescue it.
  if (okPages.length === 0) {
    const created = await ctx.payload.create({
      collection: 'corpus-snapshots',
      overrideAccess: true,
      depth: 0,
      data: {
        keyword: article.keyword,
        keywordKey: key,
        mode: ctx.mode,
        country,
        capturedAt: now.toISOString(),
        status: 'empty',
        pipelineRunId: ctx.runId,
        snapshotHash: snapshotHash([]),
        models: { claimExtraction: ctx.models.claimExtraction },
        queryCluster,
        pages: pageRowsFor(() => 0),
        internalCorpus: [],
        baselineClaims: [],
        facets: [],
        gaps: [],
        baselineDocCount: 0,
        failedPageCount: unusablePages,
      },
    })
    console.log(
      `[research] built corpus snapshot ${created.id} for "${article.keyword}": ` +
        `0/${crawled.length} pages read; skipped internal corpus and clustering`,
    )
    throw new Error(
      emptySnapshotMessage({
        snapshotId: created.id,
        keyword: article.keyword,
        okPages: 0,
        crawledPages: crawled.length,
        unusablePages,
        internalDocs: 0,
        claims: 0,
      }),
    )
  }

  const extractSerpClaims = () =>
    mapWithConcurrency(okPages, CONCURRENCY, async ({ page, fetched }) => {
      const { json } = await completeJSONLogged(ctx, 'claimExtraction', article.id, {
        system: PAGE_CLAIM_EXTRACTION_SYSTEM,
        user: pageClaimUser(article.keyword, page, fetched.text),
        fixtureKey: 'page',
      })
      const claims = parsePageClaims(json, {
        docId: `serp:${page.position}`,
        sourceKind: 'serp',
        idPrefix: `b${page.position}`,
        url: page.url,
      })
      const unverified = countUnverifiedExcerpts(claims, fetched.text)
      if (unverified > 0) {
        console.warn(
          `[research] page ${page.position}: ${unverified}/${claims.length} claim excerpts ` +
            `not found in the fetched text`,
        )
      }
      return { position: page.position, claims, unverified }
    })

  // The SERP extraction and the internal corpus are independent, so they run
  // side by side. Both settle before either error is raised, so no paid call
  // is still in flight — or missing its cost row — when the build fails.
  const [serpResult, internalResult] = await Promise.allSettled([
    extractSerpClaims(),
    loadInternalCorpus(ctx, article),
  ])
  if (serpResult.status === 'rejected') throw serpResult.reason
  if (internalResult.status === 'rejected') throw internalResult.reason
  const serpClaims = serpResult.value
  const internalEntries = internalResult.value

  const serpBaseline = serpClaims.flatMap((entry) => entry.claims)
  const internalBaseline = internalEntries.flatMap((entry) => entry.claims)
  const claims: BaselineClaim[] = [...serpBaseline, ...internalBaseline]
  const baselineDocCount = okPages.length + internalEntries.length

  // Cluster the pooled claims into consensus facets and the gaps they leave.
  const hints = (template.requiredSections ?? []).map((section) => section.heading)
  let facets: Facet[] = []
  let gaps: InformationGap[] = []
  if (claims.length > 0) {
    const { json } = await completeJSONLogged(ctx, 'claimExtraction', article.id, {
      system: FACET_CLUSTERING_SYSTEM,
      user: facetClusteringUser(
        article.keyword,
        queryCluster,
        hints,
        facetClusteringClaims(serpBaseline, internalBaseline).map((claim) => ({
          id: claim.id,
          text: claim.text,
          docId: claim.source.docId,
        })),
      ),
      fixtureKey: 'facets',
    })
    const clustered = parseFacetClustering(json, claims, hints, baselineDocCount)
    facets = clustered.facets
    gaps = clustered.gaps
    for (const claim of claims) claim.facetId = clustered.claimFacet.get(claim.id) ?? null
  }

  const claimCountFor = (docId: string): number =>
    claims.filter((claim) => claim.source.docId === docId).length

  for (const entry of serpClaims) unverifiedByPosition.set(entry.position, entry.unverified)
  const pageRows = pageRowsFor(claimCountFor)

  const status = snapshotStatus(okPages.length, unusablePages, claims.length)

  const created = await ctx.payload.create({
    collection: 'corpus-snapshots',
    overrideAccess: true,
    depth: 0,
    data: {
      keyword: article.keyword,
      keywordKey: key,
      mode: ctx.mode,
      country,
      capturedAt: now.toISOString(),
      status,
      pipelineRunId: ctx.runId,
      snapshotHash: snapshotHash(
        pageRows.flatMap((row) => (row.textHash ? [{ url: row.url, textHash: row.textHash }] : [])),
      ),
      models: { claimExtraction: ctx.models.claimExtraction },
      queryCluster,
      pages: pageRows,
      internalCorpus: internalEntries.map((entry) => ({
        article: entry.doc.id,
        articleUpdatedAt: entry.doc.updatedAt,
        claimCount: entry.claims.length,
      })),
      baselineClaims: claims,
      facets,
      gaps,
      baselineDocCount,
      failedPageCount: unusablePages,
    },
  })
  console.log(
    `[research] built corpus snapshot ${created.id} for "${article.keyword}": ` +
      `${okPages.length}/${crawled.length} pages, ${internalEntries.length} internal ` +
      `(${internalEntries.filter((entry) => entry.cached).length} from cache), ` +
      `${claims.length} claims, ${facets.length} facets, ${gaps.length} gaps`,
  )
  // The row above is the audit record of the failed attempt and is kept; what
  // must not happen is this article carrying on with it. Throwing leaves the
  // article at `topic_selected` for the next run to retry, and `runPipeline`'s
  // per-article catch turns it into a logged failure and a non-zero exit.
  if (status === 'empty') {
    throw new Error(
      emptySnapshotMessage({
        snapshotId: created.id,
        keyword: article.keyword,
        okPages: okPages.length,
        crawledPages: crawled.length,
        unusablePages,
        internalDocs: internalEntries.length,
        claims: claims.length,
      }),
    )
  }
  return created
}

/**
 * Our own published articles on the same topic, with their claims: ranked on
 * small rows first, then bodies read only for the selected documents. A
 * withdrawn (archived) article is not part of what the site says any more.
 */
async function loadInternalCorpus(
  ctx: StageContext,
  article: Article,
): Promise<InternalCorpusEntry[]> {
  const { docs: published } = await ctx.payload.find({
    collection: 'articles',
    where: {
      and: [
        { status: { equals: 'published' } },
        { archived: { not_equals: true } },
        { id: { not_equals: article.id } },
        ...(ctx.mode === 'live' ? [excludeSamples()] : []),
      ],
    },
    depth: 0,
    // Most-recently-touched first, so once the site passes 200 published
    // articles the window we score against is at least the current content
    // rather than an arbitrary slice.
    sort: '-updatedAt',
    limit: 200,
    select: { keyword: true, updatedAt: true },
  })
  const internalDocs = selectInternalCorpus(
    article.keyword,
    published as InternalCorpusDoc[],
    INTERNAL_CORPUS_CAP,
  )
  const { docs: selectedDocs } =
    internalDocs.length > 0
      ? await ctx.payload.find({
          collection: 'articles',
          where: { id: { in: internalDocs.map((doc) => doc.id) } },
          select: {
            keyword: true,
            updatedAt: true,
            title: true,
            body: true,
            faqItems: true,
          },
          depth: 0,
          pagination: false,
        })
      : { docs: [] }
  const byId = new Map(selectedDocs.map((doc) => [doc.id, doc]))
  const orderedDocs = internalDocs.flatMap((doc) => {
    const selected = byId.get(doc.id)
    return selected ? [selected] : []
  })
  // Cache checks and extraction both benefit from bounded concurrency.
  return mapWithConcurrency(orderedDocs, CONCURRENCY, (doc) =>
    internalCorpusEntry(ctx, article.id, article.keyword, doc),
  )
}
