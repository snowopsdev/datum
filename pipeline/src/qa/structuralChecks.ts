import type { Article, Template } from '../../../cms/src/payload-types'

import { extractHeadings, type HeadingInfo, lexicalToPlainText, type RichText } from '../richtext'
import type { StyleGuide } from '../styleGuide'

export type HeadingProblem = 'multiple_h1' | 'skipped_level' | 'missing_section'

export type Violation =
  | { code: 'TITLE_TAG_TOO_LONG'; limit: number; actual: number; titleTag: string }
  | { code: 'META_DESCRIPTION_TOO_LONG'; limit: number; actual: number; metaDescription: string }
  | { code: 'HEADING_STRUCTURE'; problem: HeadingProblem; heading: string; detail: string }
  | { code: 'FAQ_COUNT_OUT_OF_RANGE'; min: number; max: number | null; actual: number }
  | { code: 'OG_TAGS_MISSING'; missing: ('ogTitle' | 'ogDescription')[] }
  | { code: 'READING_LEVEL_TOO_HIGH'; limit: number; actual: number }
  | {
      code: 'BANNED_PHRASE'
      phrase: string
      field: string
      context: string
      /** `platform` = docs/style-guide.md, `brand` = the tenant's active brand voice. */
      source: 'platform' | 'brand'
    }

export interface StructuralCheckOptions {
  /** Lower-cased tenant banned words from the active brand voice. */
  brandBannedWords?: string[]
  /** The body as plain text, when the caller already has it; derived from `article.body` otherwise. */
  bodyText?: string
  /** The body's headings, when the caller already has them; derived from `article.body` otherwise. */
  headings?: HeadingInfo[]
}

const READING_GRADE_LIMIT = 11

function countSyllables(word: string): number {
  const w = word.toLowerCase().replace(/[^a-z]/g, '')
  if (!w) return 0
  const groups = w.match(/[aeiouy]+/g)?.length ?? 0
  let syllables = groups
  if (w.endsWith('e') && !w.endsWith('le') && groups > 1) syllables -= 1
  return Math.max(1, syllables)
}

function fleschKincaidGrade(text: string): number | null {
  const words = text.split(/\s+/).filter((w) => /[a-zA-Z]/.test(w))
  if (words.length === 0) return null
  const sentences = Math.max(1, (text.match(/[.!?]+(?=\s|$)/g) ?? []).length)
  const syllables = words.reduce((sum, w) => sum + countSyllables(w), 0)
  return 0.39 * (words.length / sentences) + 11.8 * (syllables / words.length) - 15.59
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

type BannedPattern = { phrase: string; pattern: RegExp; source: 'platform' | 'brand' }

/** One whole-word, case-insensitive pattern per phrase, built once for every field. */
function bannedPatterns(phrases: string[], source: 'platform' | 'brand'): BannedPattern[] {
  return phrases.map((phrase) => ({
    phrase,
    pattern: new RegExp(`(?<![a-zA-Z0-9])${escapeRegex(phrase)}(?![a-zA-Z0-9])`, 'gi'),
    source,
  }))
}

function bannedPhraseViolations(
  field: string,
  text: string,
  patterns: BannedPattern[],
): Violation[] {
  const violations: Violation[] = []
  for (const { phrase, pattern, source } of patterns) {
    // `matchAll` works on a copy of the regex, so a shared global pattern is safe.
    for (const match of text.matchAll(pattern)) {
      const start = Math.max(0, (match.index ?? 0) - 30)
      const end = Math.min(text.length, (match.index ?? 0) + phrase.length + 30)
      violations.push({
        code: 'BANNED_PHRASE',
        phrase,
        field,
        context: `…${text.slice(start, end).replace(/\n/g, ' ')}…`,
        source,
      })
    }
  }
  return violations
}

function headingViolations(
  article: Article,
  template: Template,
  precomputed?: HeadingInfo[],
): Violation[] {
  const violations: Violation[] = []
  if (!article.body) return violations
  const headings = precomputed ?? extractHeadings(article.body as RichText)

  // The article title renders as the page's H1, so any h1 inside the body
  // makes more than one H1 on the page.
  const bodyH1s = headings.filter((h) => h.level === 1)
  const totalH1s = bodyH1s.length + (article.title ? 1 : 0)
  if (totalH1s > 1) {
    violations.push({
      code: 'HEADING_STRUCTURE',
      problem: 'multiple_h1',
      heading: bodyH1s[0]?.text ?? article.title ?? '',
      detail: `${totalH1s} H1s found (title counts as the page H1); expected exactly one`,
    })
  }

  let previousLevel = 1 // title-as-h1 baseline
  for (const heading of headings) {
    if (heading.level > previousLevel + 1) {
      violations.push({
        code: 'HEADING_STRUCTURE',
        problem: 'skipped_level',
        heading: heading.text,
        detail: `h${heading.level} "${heading.text}" follows level h${previousLevel}, skipping h${previousLevel + 1}`,
      })
    }
    previousLevel = heading.level
  }

  // The outline is prose guidance and may contain instructional placeholders;
  // only the template's explicit requiredSections are enforced.
  const bodyH2s = new Set(headings.filter((h) => h.level === 2).map((h) => h.text.toLowerCase()))
  for (const section of template.requiredSections ?? []) {
    // A stray space in the template's heading is not a different section.
    if (!bodyH2s.has(section.heading.trim().toLowerCase())) {
      violations.push({
        code: 'HEADING_STRUCTURE',
        problem: 'missing_section',
        heading: section.heading,
        detail: `required section "${section.heading}" has no matching H2 in the body`,
      })
    }
  }
  return violations
}

/**
 * Pure, deterministic, zero-LLM checks against the template's SEO spec, the
 * platform style guide, and (optionally) the tenant brand voice's banned words.
 */
export function runStructuralChecks(
  article: Article,
  template: Template,
  styleGuide: StyleGuide,
  options: StructuralCheckOptions = {},
): Violation[] {
  const violations: Violation[] = []
  const seo = template.seoSpec ?? {}

  const titleTagLimit = seo.titleTagMaxLength ?? 60
  if (article.titleTag && article.titleTag.length > titleTagLimit) {
    violations.push({
      code: 'TITLE_TAG_TOO_LONG',
      limit: titleTagLimit,
      actual: article.titleTag.length,
      titleTag: article.titleTag,
    })
  }

  const metaLimit = seo.metaDescriptionMaxLength ?? 160
  if (article.metaDescription && article.metaDescription.length > metaLimit) {
    violations.push({
      code: 'META_DESCRIPTION_TOO_LONG',
      limit: metaLimit,
      actual: article.metaDescription.length,
      metaDescription: article.metaDescription,
    })
  }

  violations.push(...headingViolations(article, template, options.headings))

  if (seo.faqRequired) {
    const min = seo.faqMinQuestions ?? 1
    const max = seo.faqMaxQuestions ?? null
    const actual = article.faqItems?.length ?? 0
    if (actual < min || (max !== null && actual > max)) {
      violations.push({ code: 'FAQ_COUNT_OUT_OF_RANGE', min, max, actual })
    }
  }

  if (seo.ogTagsRequired) {
    // `ogImage` is deliberately not required, and the two halves of that
    // decision have to agree: `generate.ts` treats it as optional because the
    // model has no hosted image to point at, and there is no tenant default to
    // fall back on. Demanding it here made the check unwinnable — every draft
    // failed structural QA on a field nothing could ever fill, and no amount of
    // regenerating could fix it. The sharing text is still enforced, because
    // the writer can and does produce it.
    const missing: ('ogTitle' | 'ogDescription')[] = []
    if (!article.ogTitle) missing.push('ogTitle')
    if (!article.ogDescription) missing.push('ogDescription')
    if (missing.length > 0) violations.push({ code: 'OG_TAGS_MISSING', missing })
  }

  const bodyText =
    options.bodyText ?? (article.body ? lexicalToPlainText(article.body as RichText) : '')
  if (bodyText) {
    const grade = fleschKincaidGrade(bodyText)
    if (grade !== null && grade > READING_GRADE_LIMIT) {
      violations.push({
        code: 'READING_LEVEL_TOO_HIGH',
        limit: READING_GRADE_LIMIT,
        actual: Math.round(grade * 10) / 10,
      })
    }
  }

  // Every generated text field is governed, so every one is scanned.
  const textFields: [string, string | null | undefined][] = [
    ['body', bodyText],
    ['title', article.title],
    ['titleTag', article.titleTag],
    ['metaDescription', article.metaDescription],
    ['ogTitle', article.ogTitle],
    ['ogDescription', article.ogDescription],
    ['faqItems', article.faqItems?.map((f) => `${f.question} ${f.answer}`).join('\n')],
  ]
  // A word banned by both platform and brand is reported once, as platform.
  const platformLower = new Set(styleGuide.bannedPhrases.map((p) => p.toLowerCase()))
  const brandWords = (options.brandBannedWords ?? []).filter(
    (w) => w && !platformLower.has(w.toLowerCase()),
  )
  const patterns = [
    ...bannedPatterns(styleGuide.bannedPhrases, 'platform'),
    ...bannedPatterns(brandWords, 'brand'),
  ]
  for (const [field, text] of textFields) {
    if (!text) continue
    violations.push(...bannedPhraseViolations(field, text, patterns))
  }

  return violations
}
