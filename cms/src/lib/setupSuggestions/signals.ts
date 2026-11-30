import { meaningfulTokens, phraseNgrams, removedWording, wordsOf } from './ngrams'
import { claimSignature } from './signature'
import {
  THRESHOLDS,
  type PublishedComparison,
  type QaObservation,
  type SuggestionCandidate,
  type Occurrence,
} from './types'

const distinct = (rows: Occurrence[]): Occurrence[] => [
  ...new Map(rows.map((r) => [r.articleId, r])).values(),
]
const candidate = (
  kind: SuggestionCandidate['kind'],
  signature: string,
  proposal: Record<string, unknown>,
  occurrences: Occurrence[],
): SuggestionCandidate => ({
  kind,
  signature,
  proposal,
  occurrences: distinct(occurrences),
  target: kind === 'banned_word' || kind === 'not_trait' ? 'brand-voice' : 'evidence-bank',
})
export function removedPhrases(
  articles: PublishedComparison[],
  banned: readonly string[] = [],
): SuggestionCandidate[] {
  const grouped = new Map<string, { removed: Occurrence[]; kept: boolean }>()
  const group = (phrase: string) => {
    const existing = grouped.get(phrase) ?? { removed: [], kept: false }
    grouped.set(phrase, existing)
    return existing
  }
  const runsByArticle = new Map<number, string[][]>()
  for (const article of articles) {
    const removed = removedWording(article.generatedText, article.publishedText, {
      keyword: article.keyword,
      banned,
    })
    runsByArticle.set(
      article.articleId,
      removed.runs.map((run) => run.words),
    )
    // Kept anywhere a reviewer left it standing, even if they cut it in one place.
    const published = new Set(phraseNgrams(article.publishedText).keys())
    for (const phrase of phraseNgrams(article.generatedText, [article.keyword]).keys()) {
      if (published.has(phrase)) group(phrase).kept = true
    }
    for (const [phrase, excerpt] of removed.phrases) {
      group(phrase).removed.push({ articleId: article.articleId, excerpt, at: article.at })
    }
  }
  const qualifying = [...grouped].flatMap(([phrase, g]) =>
    !g.kept && distinct(g.removed).length >= THRESHOLDS.removedPhrase
      ? [{ words: phrase.split(' '), occurrences: distinct(g.removed) }]
      : [],
  )
  return collapseFragments(qualifying, runsByArticle).map(({ words, occurrences }) => {
    const phrase = words.join(' ')
    return candidate('banned_word', `banned_word:${phrase}`, { phrase }, occurrences)
  })
}

interface Fragment {
  words: string[]
  occurrences: Occurrence[]
}

/**
 * A fragment's article set and a canonical key for it, computed once per
 * fragment: `collapseFragments` compares every pair of fragments on every
 * pass, and rebuilding the sets inside that loop dominated its cost.
 */
const fragmentArticles = new WeakMap<Fragment, { set: Set<number>; key: string }>()
const articlesOf = (f: Fragment) => {
  let entry = fragmentArticles.get(f)
  if (!entry) {
    const set = new Set(f.occurrences.map((o) => o.articleId))
    entry = { set, key: [...set].sort((a, b) => a - b).join(',') }
    fragmentArticles.set(f, entry)
  }
  return entry
}
const articleSet = (f: Fragment): Set<number> => articlesOf(f).set
const sameArticles = (a: Fragment, b: Fragment): boolean => articlesOf(a).key === articlesOf(b).key

/** True when `inner` appears as a contiguous run inside `outer`. */
const containsRun = (outer: string[], inner: string[]): boolean =>
  outer.some((_, i) => inner.every((word, j) => outer[i + j] === word))

/**
 * One removed phrase, not one suggestion per fragment of it.
 *
 * N-grams stop at three words, so deleting "looks like warm honey" from three
 * articles qualifies "looks", "like", "warm honey", "looks like warm", and
 * every other piece of it. Offered separately, an operator would be one click
 * from banning "like" and failing QA on nearly every future draft.
 *
 * Two passes. Fragments removed from exactly the same articles that overlap
 * by all but one word are chained back into the longer wording — but only when
 * the chained wording sits inside one removed run in every one of those
 * articles. Matching article sets do not prove adjacency: "red blue" cut from
 * one sentence and "blue green" from another must not become "red blue green",
 * a phrase nobody wrote and accepting would ban. Then a fragment is dropped
 * when a longer suggestion contains it and covers every article it was removed
 * from; one removed from more articles than that is a separate habit and stays.
 */
function collapseFragments(
  fragments: Fragment[],
  runsByArticle: Map<number, string[][]>,
): Fragment[] {
  const removedTogether = (words: string[], articles: Set<number>): boolean =>
    [...articles].every((id) =>
      (runsByArticle.get(id) ?? []).some((run) => containsRun(run, words)),
    )
  let rows = [...fragments]
  for (let merged = true; merged;) {
    merged = false
    const phrases = new Set(rows.map((r) => r.words.join(' ')))
    outer: for (const a of rows) {
      for (const b of rows) {
        if (a === b || b.words.length < 2 || !sameArticles(a, b)) continue
        const overlap = b.words.length - 1
        if (a.words.length < overlap) continue
        if (a.words.slice(-overlap).join(' ') !== b.words.slice(0, overlap).join(' ')) continue
        const next = {
          words: [...a.words, b.words[b.words.length - 1]],
          occurrences: a.occurrences,
        }
        if (phrases.has(next.words.join(' '))) continue
        if (!removedTogether(next.words, articleSet(a))) continue
        rows = [...rows.filter((r) => r !== a && r !== b), next]
        merged = true
        break outer
      }
    }
  }
  return rows.filter((inner) => {
    const innerArticles = articleSet(inner)
    return !rows.some((outer) => {
      if (outer === inner || outer.words.length <= inner.words.length) return false
      if (!containsRun(outer.words, inner.words)) return false
      const outerArticles = articleSet(outer)
      return [...innerArticles].every((id) => outerArticles.has(id))
    })
  })
}
export function recurringNotTraits(rows: QaObservation[]): SuggestionCandidate[] {
  const groups = new Map<string, { trait: string; occurrences: Occurrence[] }>()
  for (const row of rows)
    for (const finding of row.qualitativeReview?.notTraitViolations ?? []) {
      if (!finding.trait?.trim() || !finding.excerpt?.trim()) continue
      const key = finding.trait.trim().toLowerCase()
      const g = groups.get(key) ?? { trait: finding.trait.trim(), occurrences: [] }
      g.occurrences.push({ articleId: row.articleId, excerpt: finding.excerpt, at: row.at })
      groups.set(key, g)
    }
  return [...groups].flatMap(([key, g]) =>
    distinct(g.occurrences).length >= THRESHOLDS.notTrait
      ? [candidate('not_trait', `not_trait:${key}`, { trait: g.trait }, g.occurrences)]
      : [],
  )
}
export function recurringUnbackedClaims(rows: QaObservation[]): SuggestionCandidate[] {
  const groups: {
    tokens: Set<string>
    numbers: string
    excerpt: string
    occurrences: Occurrence[]
  }[] = []
  for (const row of rows)
    for (const claim of row.evidenceCheck?.claims ?? []) {
      if (claim.kind !== 'first_party' || claim.status !== 'unbacked' || !claim.excerpt?.trim())
        continue
      const tokens = new Set(meaningfulTokens(claim.excerpt))
      if (!tokens.size) continue
      const numbers = wordsOf(claim.excerpt)
        .filter((t) => /\d/.test(t))
        .sort()
        .join(' ')
      let group = groups.find(
        (g) =>
          g.numbers === numbers &&
          [...tokens].filter((t) => g.tokens.has(t)).length /
            new Set([...tokens, ...g.tokens]).size >=
            0.6,
      )
      if (!group) {
        group = { tokens, numbers, excerpt: claim.excerpt, occurrences: [] }
        groups.push(group)
      }
      group.occurrences.push({ articleId: row.articleId, excerpt: claim.excerpt, at: row.at })
    }
  return groups.flatMap((g) =>
    distinct(g.occurrences).length >= THRESHOLDS.unbackedClaim
      ? [
          candidate(
            'unbacked_claim',
            claimSignature([...g.tokens]),
            { claim: g.excerpt },
            g.occurrences,
          ),
        ]
      : [],
  )
}
export function recurringRejectedRefs(rows: QaObservation[]): SuggestionCandidate[] {
  const groups = new Map<string, Occurrence[]>()
  for (const row of rows)
    for (const claim of row.evidenceCheck?.claims ?? []) {
      const ref = claim.ref?.trim().toUpperCase()
      if (claim.status !== 'rejected' || !ref || !/^R\d+$/.test(ref) || !claim.excerpt?.trim())
        continue
      groups.set(ref, [
        ...(groups.get(ref) ?? []),
        { articleId: row.articleId, excerpt: claim.excerpt, at: row.at },
      ])
    }
  return [...groups].flatMap(([ref, occurrences]) =>
    distinct(occurrences).length >= THRESHOLDS.rejectedRef
      ? [candidate('rejected_ref', `rejected_ref:${ref}`, { ref }, occurrences)]
      : [],
  )
}
