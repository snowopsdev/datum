import { ARTICLE_STATUSES } from './articleStatusMeta'
import {
  CHECK_LABEL,
  qaFailures,
  type BoardArticle,
  type QaFailure,
} from '../components/ops/articleStatus'

export type ReportArticle = Pick<
  BoardArticle,
  'id' | 'title' | 'keyword' | 'status' | 'templateName' | 'qaResults' | 'informationGain'
> & {
  /** Archived pieces are out of the waiting and queue lists; their spend still counts. */
  archived?: boolean | null
}

/** `QaFailure.check` is the QA-result field name; `CHECK_LABEL` is keyed by the rollup's names. */
const CHECK_OF: Record<QaFailure['check'], keyof typeof CHECK_LABEL> = {
  structural: 'structural',
  factCheck: 'factCheck',
  qualitativeReview: 'qualitative',
  evidenceCheck: 'evidence',
}
const CHECK_ORDER: (keyof typeof CHECK_LABEL)[] = [
  'structural',
  'factCheck',
  'qualitative',
  'evidence',
]

/**
 * Which checks failed, and what each said, in the words the review page uses.
 *
 * Failures come from `qaFailures` so a violation reads as its description, not
 * `HEADING_STRUCTURE`, and the check names come from `CHECK_LABEL`. A check the
 * model marked failed without writing anything down has no `qaFailures` entry
 * but is still named, so the card never says "no check named" for a failure.
 */
/**
 * QA's own rule for the qualitative check (`decideQualitative` in the pipeline):
 * the model's `passed`, and no quoted breach of a "what we are NOT" trait. A
 * draft can carry `passed: true` and still have failed on a breach.
 */
function qualitativePassed(qa: ReportArticle['qaResults']): boolean | null {
  const review = qa?.qualitativeReview
  if (review?.passed == null) return null
  const breaches = review.notTraitViolations
  return review.passed === true && !(Array.isArray(breaches) && breaches.length > 0)
}

function failureDetails(a: ReportArticle): { fails: string[]; details: string[] } {
  const qa = a.qaResults
  const described = qaFailures(a)
  const failed = new Set<keyof typeof CHECK_LABEL>()
  for (const f of described) failed.add(CHECK_OF[f.check])
  if (qa?.structural?.passed === false) failed.add('structural')
  if (qa?.factCheck?.passed === false) failed.add('factCheck')
  if (qualitativePassed(qa) === false) failed.add('qualitative')
  if (qa?.evidenceCheck?.passed === false) failed.add('evidence')
  return {
    fails: CHECK_ORDER.filter((check) => failed.has(check)).map((check) => CHECK_LABEL[check]),
    details: described.map((f) => f.what),
  }
}

type IgDecision = 'PASS' | 'REVISE' | 'HUMAN_REVIEW' | 'BLOCK'

export const IG_DECISIONS: IgDecision[] = ['PASS', 'REVISE', 'HUMAN_REVIEW', 'BLOCK']

export const IG_DECISION_LABEL: Record<IgDecision, string> = {
  PASS: 'Pass',
  REVISE: 'Revise',
  HUMAN_REVIEW: 'Human review',
  BLOCK: 'Block',
}

export type ReportGroup = {
  status: ReportArticle['status']
  archived: boolean | null
  decision: IgDecision | null
  structural: boolean | null
  fact: boolean | null
  qualitative: boolean | null
  evidence: boolean | null
  n: number
}

function asGroup(a: ReportArticle): ReportGroup {
  return {
    status: a.status,
    archived: a.archived ?? null,
    decision: a.informationGain?.decision ?? null,
    structural: a.qaResults?.structural?.passed ?? null,
    fact: a.qaResults?.factCheck?.passed ?? null,
    qualitative: qualitativePassed(a.qaResults),
    evidence: a.qaResults?.evidenceCheck?.passed ?? null,
    n: 1,
  }
}

/** Totals come from grouped counts. Only the requested pages carry article text. */
export function summarizeReportArticles(
  articles: ReportArticle[],
  groups: ReportGroup[] = articles.map(asGroup),
) {
  const byStatus = Object.fromEntries(ARTICLE_STATUSES.map((s) => [s, 0])) as Record<string, number>
  const ig = {
    counts: Object.fromEntries(IG_DECISIONS.map((d) => [d, 0])) as Record<IgDecision, number>,
    scored: 0,
  }
  const st = { p: 0, t: 0 },
    fc = { p: 0, t: 0 },
    qu = { p: 0, t: 0 },
    ev = { p: 0, t: 0 }
  let articleCount = 0,
    failureCount = 0,
    reviewCount = 0,
    igAwaitingScoreCount = 0
  const add = (rate: typeof st, value: boolean | null, n: number) => {
    if (value != null) rate.t += n
    if (value) rate.p += n
  }
  for (const g of groups) {
    const { n, status, decision } = g
    articleCount += n
    byStatus[status] = (byStatus[status] ?? 0) + n
    add(st, g.structural, n)
    add(fc, g.fact, n)
    add(qu, g.qualitative, n)
    add(ev, g.evidence, n)
    if (decision && IG_DECISIONS.includes(decision)) {
      ig.counts[decision] += n
      ig.scored += n
    }
    if (g.archived) continue
    if (status === 'qa_passed') igAwaitingScoreCount += n
    if (status === 'needs_revision') failureCount += n
    if (status === 'needs_review' || status === 'blocked') reviewCount += n
  }
  const live = articles.filter((a) => !a.archived)
  const failures = live.filter((a) => a.status === 'needs_revision')
  const igReviewQueue = live.filter((a) => a.status === 'needs_review' || a.status === 'blocked')
  return {
    articleCount,
    byStatus,
    withQaCount: st.t,
    st,
    fc,
    qu,
    ev,
    failureCount,
    reviewCount,
    failures: failures.map((a) => ({
      id: a.id,
      title: a.title,
      keyword: a.keyword,
      templateName: a.templateName,
      ...failureDetails(a),
    })),
    ig,
    igReviewQueue: igReviewQueue.map((a) => ({
      id: a.id,
      title: a.title,
      keyword: a.keyword,
      status: a.status,
      informationGain: a.informationGain?.decision
        ? { decision: a.informationGain.decision }
        : null,
    })),
    igAwaitingScoreCount,
  }
}
export type ArticleReportSummary = ReturnType<typeof summarizeReportArticles>
