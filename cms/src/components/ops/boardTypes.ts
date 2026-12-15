/**
 * Types shared by the board's client components and its server actions.
 *
 * Separate from the actions module because `'use server'` may only export async
 * functions — the same reason `topicDiscoveryTypes.ts` exists.
 */

import {
  isRunnableStatus,
  PIPELINE_STAGE_NAMES,
  type PipelineStageName,
  STATUS_META,
} from '../../lib/articleStatusMeta'

export type RunFailureDTO = {
  articleId: number
  keyword: string
  stage: string
  message: string
}

/** One article in an active run, so the bar can say what is actually moving. */
export type RunArticleDTO = {
  id: number
  keyword: string
  status: string
}

const STAGE_LABELS: Record<PipelineStageName, string> = {
  research: 'Researching',
  generate: 'Writing the draft',
  qa: 'Running QA checks',
  informationGain: 'Scoring information gain',
}

/**
 * What each LLM call is for, in words.
 *
 * `cost-log` writes a row per call, so this is the finest-grained live signal
 * the system produces — much finer than article status, which sits unchanged
 * through the ninety seconds a `generate` call takes. `claimExtraction` appears
 * in two different stages and is labelled by the article's status, which is the
 * only thing that distinguishes them.
 */
export const CALL_LABELS: Record<string, string> = {
  generate: 'Writing the draft',
  factCheck: 'Fact-checking against live web search',
  qualitativeReview: 'Reviewing style and brand voice',
  informationGainJudge: 'Judging what is genuinely new',
  evidenceVerification: 'Hunting evidence for new claims',
  evidenceCheck: 'Checking company claims against the evidence bank',
  briefAngle: 'Proposing angles for the brief',
  brandVoiceExtract: 'Extracting a brand voice from your samples',
  setupAssist: 'Suggesting workspace setup',
  topicRelevance: 'Judging whether a topic fits your workspace',
}

/** `claimExtraction` means different work depending on where the article is. */
export function callLabel(stage: string, articleStatus: string | null): string {
  if (stage === 'claimExtraction') {
    return articleStatus === 'qa_passed'
      ? "Extracting the draft's own claims"
      : 'Reading the pages that already rank'
  }
  return CALL_LABELS[stage] ?? stage
}

/**
 * A cost-log stage for a report that adds up a whole workspace: there is no
 * article status to tell the two `claimExtraction` jobs apart, so it names both.
 */
export function costStageLabel(stage: string): string {
  return stage === 'claimExtraction' ? 'Extracting claims' : callLabel(stage, null)
}

/** LLM work recorded against a run so far — the "is it stuck?" answer. */
export type RunActivityDTO = {
  totalCalls: number
  totalCostUsd: number
  byStage: { stage: string; calls: number; costUsd: number }[]
  lastCallStage: string | null
  lastCallAtIso: string | null
}

/** Runs queued or running besides the one the bar is showing. */
export function otherActiveRuns(run: Pick<RunStatusDTO, 'runId' | 'activeRunIds'>): number {
  return run.activeRunIds.filter((id) => id !== run.runId).length
}

/**
 * Stages run in order, so show the earliest unfinished stage. A brief waiting
 * on approval is done for this run and must not hide other pieces being written.
 */
export function runProgress(articles: RunArticleDTO[]) {
  const count = PIPELINE_STAGE_NAMES.length
  let earliest: number = count
  let current: RunArticleDTO | undefined
  let completed = 0
  for (const article of articles) {
    const { status } = article
    const step = isRunnableStatus(status)
      ? PIPELINE_STAGE_NAMES.indexOf(STATUS_META[status].pickupStage)
      : count
    completed += step
    if (step < earliest) {
      earliest = step
      current = article
    }
  }
  return {
    current,
    label: current
      ? STAGE_LABELS[PIPELINE_STAGE_NAMES[earliest]]
      : articles.length
        ? 'Finishing up'
        : 'Starting',
    fraction: articles.length ? completed / (articles.length * count) : 0,
  }
}

/** The global bar and the content page describe the same outcome. */
export function runOutcome(statuses: Record<string, number>): string {
  const results = Object.entries(statuses)
    .filter(([, count]) => count > 0)
    .map(([status, count]) => {
      if (status === 'brief_review')
        return `${count} brief${count === 1 ? '' : 's'} ready to review`
      return `${count} ${status.replace(/_/g, ' ')}`
    })
  return results.join(' · ') || 'Nothing moved'
}

export type RunSummaryDTO = {
  status: 'queued' | 'running' | 'succeeded' | 'failed'
  mode: 'mock' | 'live'
  startedLabel: string
  articleCount: number
  /** `{ verified: 2, needs_revision: 1 }` — what the run actually achieved. */
  finalStatuses: Record<string, number>
  failures: RunFailureDTO[]
  errorSummary: string | null
}

export type RunStatusDTO = RunSummaryDTO & {
  runId: string
  /** When the run row was created, so the bar can tell an old run from the one just queued. */
  createdAtIso: string
  /** ISO, so the bar can tick an elapsed counter rather than a fixed string. */
  startedAtIso: string | null
  /** Populated while a run is in flight; empty once it has settled. */
  articles: RunArticleDTO[]
  /** When it actually finished — the bar lingers from this, not from page load. */
  completedAtIso: string | null
  /** Populated while in flight, so the bar can say what the model is doing. */
  activity: RunActivityDTO | null
  /**
   * Every queued or running run, oldest first. This run is one of them while it
   * is active; the rest are waiting behind it, and the bar says so and refreshes
   * the page when any of them settles.
   */
  activeRunIds: string[]
}

/**
 * `PipelineRun.warnings` is a JSON column, so anything could be in it — an older
 * row predates the shape entirely. Keep only entries that are actually usable
 * rather than letting a malformed one throw inside a render.
 */
export function toRunFailures(raw: unknown): RunFailureDTO[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return []
    const { articleId, keyword, stage, message } = entry as Record<string, unknown>
    if (typeof stage !== 'string' || typeof message !== 'string') return []
    return [
      {
        articleId: typeof articleId === 'number' ? articleId : 0,
        keyword: typeof keyword === 'string' ? keyword : 'this article',
        stage,
        message,
      },
    ]
  })
}

/** Tab order, URL validation and query filters use the same list. */
export const CONTENT_FILTERS = ['you', 'working', 'done', 'all', 'archived'] as const
export type ContentFilter = (typeof CONTENT_FILTERS)[number]

export function isContentFilter(value: unknown): value is ContentFilter {
  return typeof value === 'string' && (CONTENT_FILTERS as readonly string[]).includes(value)
}
