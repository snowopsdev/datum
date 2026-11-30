import { config } from './config'
import { resolveWorkspaceProfile, type ResolvedWorkspaceProfile } from './tenant'

export interface GapKeyword {
  keyword: string
  volume: number
  difficulty: number
  bestCompetitorPosition: number
}

/** One organic SERP result, structured so the corpus builder can fetch it. */
export interface SerpPage {
  position: number
  title: string | null
  url: string
  domainRating: number | null
}

export interface SerpResearch {
  rankingPagesSummary: string
  /**
   * The same organic results `rankingPagesSummary` renders, as data. The
   * summary is prompt text; `pages` is what the information-gain corpus
   * snapshot crawls, so the two must never drift apart.
   */
  pages: SerpPage[]
  commonSubtopics: string[]
  relatedQuestions: string[]
}

export interface AhrefsClient {
  /**
   * Keywords competitors rank for in positions 1-20 (volume >= 100) that the
   * target domain does not rank for. Ahrefs API v3 has no dedicated content-gap
   * endpoint, so this is organic-keywords per competitor minus the target's own
   * organic keywords.
   */
  contentGapKeywords(): Promise<GapKeyword[]>
  serpResearch(keyword: string): Promise<SerpResearch>
  /**
   * Keywords related to a seed phrase the operator typed, for the topic
   * discovery panel. Unlike `contentGapKeywords` this is not scoped to what
   * competitors rank for — it answers "what else could we write about X",
   * which is the question someone has when they arrive with a subject rather
   * than a gap report.
   */
  discoverKeywords(seed: string, limit?: number): Promise<DiscoveredKeyword[]>
}

/** One candidate topic offered to the operator, before any article exists. */
export interface DiscoveredKeyword {
  keyword: string
  volume: number
  difficulty: number
  /** volume ÷ difficulty — the same ranking `fetchTopics` sorts gap keywords by. */
  opportunity: number
}

/** Shared so the discovery panel and `fetchTopics` rank candidates identically. */
export const opportunityScore = (volume: number, difficulty: number): number =>
  volume / Math.max(difficulty, 1)

const API_BASE = 'https://api.ahrefs.com/v3'

/** How long one Ahrefs API call may take before it is abandoned. */
const AHREFS_TIMEOUT_MS = 30_000

interface MatchingTermRow {
  keyword: string | null
  volume: number | null
  difficulty: number | null
}

interface OrganicKeywordRow {
  keyword: string | null
  volume: number | null
  keyword_difficulty: number | null
  best_position: number | null
}

interface SerpPositionRow {
  position: number
  title: string | null
  url: string | null
  type: string[]
  domain_rating: number | null
}

/** Everything the real client needs from the workspace, resolved before it is built. */
export interface AhrefsClientOptions {
  apiKey: string
  country: string
  targetDomain: string | null
  competitorDomains: string[]
}

class RealAhrefsClient implements AhrefsClient {
  private readonly apiKey: string
  private readonly country: string
  private readonly targetDomain: string | null
  private readonly competitorDomains: string[]

  // Injected rather than read from `config` at call time: the domain and the
  // competitor list come from the `workspace-profile` global now, so the client
  // has to be told which workspace it is working for.
  constructor(options: AhrefsClientOptions) {
    this.apiKey = options.apiKey
    this.country = options.country
    this.targetDomain = options.targetDomain
    this.competitorDomains = options.competitorDomains
  }

  private async get<T>(path: string, params: Record<string, string>): Promise<T> {
    const url = new URL(`${API_BASE}${path}`)
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        Accept: 'application/json',
      },
      // A stalled API call must not hold a run (and its lease) open indefinitely.
      signal: AbortSignal.timeout(AHREFS_TIMEOUT_MS),
    })
    if (!response.ok) {
      const body = await response.text()
      throw new Error(`Ahrefs API ${path} failed (${response.status}): ${body.slice(0, 300)}`)
    }
    return (await response.json()) as T
  }

  private async organicKeywords(target: string, where?: string): Promise<OrganicKeywordRow[]> {
    const today = new Date().toISOString().slice(0, 10)
    const { keywords } = await this.get<{ keywords: OrganicKeywordRow[] }>(
      '/site-explorer/organic-keywords',
      {
        target,
        date: today,
        country: this.country,
        select: 'keyword,volume,keyword_difficulty,best_position',
        order_by: 'volume:desc',
        limit: '200',
        ...(where ? { where } : {}),
      },
    )
    return keywords
  }

  async contentGapKeywords(): Promise<GapKeyword[]> {
    const competitorFilter = JSON.stringify({
      and: [
        { field: 'best_position', is: ['gte', 1] },
        { field: 'best_position', is: ['lte', 20] },
        { field: 'volume', is: ['gte', 100] },
      ],
    })
    if (!this.targetDomain) {
      // Without it every competitor keyword looks like a gap, which is worse
      // than no report at all.
      throw new Error(
        'A target domain is required to find content gaps. Set it on the Workspace global or in TARGET_DOMAIN.',
      )
    }
    // No competitor, no gap: skip the target's own (billed) keyword pull.
    if (this.competitorDomains.length === 0) return []
    const [ownRows, ...competitorRows] = await Promise.all([
      this.organicKeywords(this.targetDomain),
      ...this.competitorDomains.map((competitor) =>
        this.organicKeywords(competitor, competitorFilter),
      ),
    ])
    const targetKeywords = new Set(
      ownRows.map((row) => row.keyword?.toLowerCase()).filter((k): k is string => Boolean(k)),
    )
    const gaps = new Map<string, GapKeyword>()
    // Merge in competitor order so tied rankings retain the first seen row.
    for (const rows of competitorRows) {
      for (const row of rows) {
        if (!row.keyword || row.best_position === null) continue
        const key = row.keyword.toLowerCase()
        if (targetKeywords.has(key)) continue
        const existing = gaps.get(key)
        if (!existing || row.best_position < existing.bestCompetitorPosition) {
          gaps.set(key, {
            keyword: row.keyword,
            volume: row.volume ?? 0,
            difficulty: row.keyword_difficulty ?? 0,
            bestCompetitorPosition: row.best_position,
          })
        }
      }
    }
    return [...gaps.values()]
  }

  async discoverKeywords(seed: string, limit = 25): Promise<DiscoveredKeyword[]> {
    const { keywords } = await this.get<{ keywords: MatchingTermRow[] }>(
      '/keywords-explorer/matching-terms',
      {
        country: this.country,
        keywords: seed,
        select: 'keyword,volume,difficulty',
        order_by: 'volume:desc',
        limit: String(Math.min(Math.max(limit, 1), 100)),
        match_mode: 'terms',
      },
    )
    return (keywords ?? [])
      .flatMap((row) => {
        const keyword = row.keyword?.trim()
        if (!keyword) return []
        const volume = row.volume ?? 0
        const difficulty = row.difficulty ?? 0
        return [
          {
            keyword,
            volume,
            difficulty,
            opportunity: opportunityScore(volume, difficulty),
          },
        ]
      })
      .sort((a, b) => b.opportunity - a.opportunity)
  }

  async serpResearch(keyword: string): Promise<SerpResearch> {
    const { positions } = await this.get<{ positions: SerpPositionRow[] }>(
      '/serp-overview/serp-overview',
      {
        keyword,
        country: this.country,
        select: 'position,title,url,type,domain_rating',
        top_positions: '10',
      },
    )
    const organic = positions.filter((p) => p.type.includes('organic')).slice(0, 10)
    const rankingPagesSummary = organic
      .map(
        (p) =>
          `#${p.position} ${p.title ?? '(untitled)'} — ${p.url ?? ''} (DR ${p.domain_rating ?? '?'})`,
      )
      .join('\n')
    // A result with no URL is not fetchable, so it cannot join the corpus.
    const pages: SerpPage[] = organic
      .flatMap((p) =>
        p.url
          ? [
              {
                position: p.position,
                title: p.title?.trim() || null,
                url: p.url,
                domainRating: p.domain_rating ?? null,
              },
            ]
          : [],
      )
      .sort((a, b) => a.position - b.position)
      .slice(0, 10)
    // Titles of ranking pages double as the observable subtopic signal at this
    // boundary; "People also ask" rows arrive as positions of type "question".
    const commonSubtopics = [
      ...new Set(organic.map((p) => p.title?.trim()).filter((t): t is string => Boolean(t))),
    ].slice(0, 8)
    const relatedQuestions = [
      ...new Set(
        positions
          .filter((p) => p.type.includes('question'))
          .map((p) => p.title?.trim())
          .filter((t): t is string => Boolean(t)),
      ),
    ].slice(0, 8)
    return { rankingPagesSummary, pages, commonSubtopics, relatedQuestions }
  }
}

class MockAhrefsClient implements AhrefsClient {
  async contentGapKeywords(): Promise<GapKeyword[]> {
    return [
      {
        keyword: 'best espresso grinder under 300',
        volume: 5400,
        difficulty: 42,
        bestCompetitorPosition: 3,
      },
      {
        keyword: 'how to dial in espresso',
        volume: 1300,
        difficulty: 18,
        bestCompetitorPosition: 5,
      },
      {
        keyword: 'espresso machine descaling schedule',
        volume: 880,
        difficulty: 12,
        bestCompetitorPosition: 7,
      },
      {
        keyword: 'breville bambino vs gaggia classic',
        volume: 720,
        difficulty: 35,
        bestCompetitorPosition: 4,
      },
    ]
  }

  async discoverKeywords(seed: string, limit = 25): Promise<DiscoveredKeyword[]> {
    const base = seed.trim() || 'topic'
    // Shaped like real matching-terms output: the seed itself is highest
    // volume and hardest, modifiers get progressively easier.
    const rows = [
      { suffix: '', volume: 74000, difficulty: 71 },
      { suffix: ' pricing', volume: 12000, difficulty: 44 },
      { suffix: ' alternatives', volume: 8600, difficulty: 38 },
      { suffix: ' vs competitors', volume: 3200, difficulty: 29 },
      { suffix: ' for beginners', volume: 2400, difficulty: 17 },
      { suffix: ' checklist', volume: 1100, difficulty: 11 },
    ]
    if (/espresso/i.test(base)) rows.push({suffix: ' wholesale', volume: 90000, difficulty: 8})
    return rows
      .slice(0, Math.min(Math.max(limit, 1), rows.length))
      .map(({ suffix, volume, difficulty }) => ({
        keyword: `${base}${suffix}`,
        volume,
        difficulty,
        opportunity: opportunityScore(volume, difficulty),
      }))
      .sort((a, b) => b.opportunity - a.opportunity)
  }

  async serpResearch(keyword: string): Promise<SerpResearch> {
    const slug = keyword.replace(/\s+/g, '-')
    // Hosts here must match the ones `corpus/mockPages.ts` has text for,
    // otherwise a mock snapshot crawls three copies of the generic page.
    const pages: SerpPage[] = [
      {
        position: 1,
        title: `The complete guide to ${keyword}`,
        url: `https://competitor-one.com/blog/${slug}`,
        domainRating: 78,
      },
      {
        position: 2,
        title: `${keyword}: what actually works in 2026`,
        url: `https://competitor-two.com/${slug}`,
        domainRating: 71,
      },
      {
        position: 3,
        title: `10 lessons from doing ${keyword} the hard way`,
        url: 'https://industry-mag.example.com/lessons',
        domainRating: 66,
      },
    ]
    return {
      rankingPagesSummary: pages
        .map((p) => `#${p.position} ${p.title} — ${p.url} (DR ${p.domainRating})`)
        .join('\n'),
      pages,
      commonSubtopics: [
        `What ${keyword} means in practice`,
        'Costs and typical budgets',
        'Step-by-step process overview',
        'Common mistakes and how to avoid them',
      ],
      relatedQuestions: [
        `How long does ${keyword} take?`,
        `How much does ${keyword} cost?`,
        `Can I do ${keyword} without a consultant?`,
      ],
    }
  }
}

/** What a live run gets when `AHREFS_API_KEY` is unset: every call says so. */
class UnconfiguredAhrefsClient implements AhrefsClient {
  private refuse(): never {
    throw new Error(
      'AHREFS_API_KEY is required for keyword and SERP research in live mode. Set it, or run in mock mode.',
    )
  }
  async contentGapKeywords(): Promise<GapKeyword[]> {
    return this.refuse()
  }
  async serpResearch(): Promise<SerpResearch> {
    return this.refuse()
  }
  async discoverKeywords(): Promise<DiscoveredKeyword[]> {
    return this.refuse()
  }
}

/** The slice of the workspace profile the factory needs; the whole profile satisfies it. */
export type AhrefsProfile = Pick<ResolvedWorkspaceProfile, 'targetDomain' | 'competitors'>

/**
 * Run-scoped, like `createLlmClient(mode)`: the caller says which mode this
 * run is in instead of the factory reading the module-global `config.mockMode`,
 * so a queued run's mode comes from its `pipeline-runs` row. A live request
 * without a key gets a client that refuses every call: the mock SERP is demo
 * data on real, registrable hostnames, and a live run would crawl those hosts
 * and pay to extract claims from whatever they serve. Refusing per call, not
 * here, keeps the stages that never touch Ahrefs (writing, QA, scoring)
 * running for articles that are already researched.
 *
 * `profile` says which workspace the client works for. Callers that have a
 * `payload` load it from the `workspace-profile` global; omitting it falls back
 * to the env vars alone, which is what keeps unit tests and one-off scripts
 * working without a database.
 */
export function createAhrefsClient(mode: 'mock' | 'live', profile?: AhrefsProfile): AhrefsClient {
  if (mode === 'mock') return new MockAhrefsClient()
  if (!config.ahrefsApiKey) return new UnconfiguredAhrefsClient()
  // Only live runs reach here, so there is no mock default to fall back to:
  // an env-only workspace with no TARGET_DOMAIN gets a null domain and
  // `contentGapKeywords` says so rather than researching the wrong site.
  const resolved = profile ?? resolveWorkspaceProfile(null, process.env)
  return new RealAhrefsClient({
    apiKey: config.ahrefsApiKey,
    country: config.ahrefsCountry,
    targetDomain: resolved.targetDomain,
    competitorDomains: resolved.competitors.map((competitor) => competitor.domain),
  })
}
