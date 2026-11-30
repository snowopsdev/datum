/**
 * The generate stage's prompts.
 *
 * `buildPrompt` is the article brief: template, SERP research, and — once the
 * research stage has captured a corpus snapshot — the consensus facets the
 * ranking pages agree on, the gaps they leave, and the rules that keep the
 * writer from filling those gaps with invented evidence. "Be original" without
 * those rules reads as an invitation to fabricate; `gapsBlock` is where that
 * boundary is stated, and the workspace's evidence bank is what the writer is
 * allowed to reach for on the other side of it.
 */

import type { Article, Template } from '../../cms/src/payload-types'

import { brandVoiceSamplesToPrompt, brandVoiceToPrompt, type BrandVoiceContent } from './brandVoice'
import { parseBrief } from './brief'
import {
  type CompanyMentions,
  companyMentionsOf,
  evidenceBankToPrompt,
  evidenceRules,
  type IcpContent,
  icpToPrompt,
  positioningToPrompt,
  type TenantContext,
  usableClaims,
  workspaceProfileToPrompt,
} from './tenant'
import type { Facet, InformationGap } from './informationGain/lib'
import { lexicalToMarkdown, type RichText } from './richtext'

/** The surface a generated article is written for. */
const GENERATE_SURFACE = 'web'

/**
 * The approved brief, as instructions.
 *
 * This is the editor's voice in the prompt. Their notes outrank the template
 * outline where the two disagree, because the outline is generic guidance and
 * the notes are about *this* piece. Template sections stay listed even if the
 * editor cut them — structural QA enforces them regardless, and a draft that
 * omits one fails, so the writer had better know.
 */
export function briefBlock(raw: unknown): string[] {
  const brief = parseBrief(raw)
  if (!brief) return []
  const lines: string[] = []
  if (brief.angle) lines.push(`Angle: ${brief.angle}`)
  if (brief.audience) {
    lines.push(
      `Audience: ${brief.audience}\n(The editor's line for this piece. It narrows the Audience profile; where the two differ, write for this line.)`,
    )
  }
  if (brief.sections.length > 0) {
    const rows = brief.sections
      .map((s) => {
        const tag = s.source === 'template' ? ' (required section)' : ''
        return `- ${s.heading}${tag}${s.notes ? `: ${s.notes}` : ''}`
      })
      .join('\n')
    lines.push(`Sections to cover, in this order:\n${rows}`)
  }
  if (brief.mustCover.length > 0) lines.push(`Must cover: ${brief.mustCover.join('; ')}`)
  if (brief.notes) {
    lines.push(
      `Direction from the editor — follow this over the template outline where they conflict:\n${brief.notes}`,
    )
  }
  return lines.length > 0 ? [`# Brief (approved by the editor)\n${lines.join('\n\n')}`] : []
}

/** `research.facets` / `research.gaps` are JSON columns, so trust nothing about their shape. */
function jsonArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : []
}

/**
 * The information-gain half of the brief: what the baseline already covers,
 * what it leaves open, how novelty may be sourced, the workspace's own facts,
 * and — on a re-run after a failed review — what went wrong last time.
 *
 * The facets and gaps are empty when the article has no snapshot yet, which
 * keeps pre-snapshot articles generating exactly as before. The evidence rules
 * are not: they used to appear only alongside facets or gaps, which left a
 * pre-snapshot article free to invent a customer count. They are now sent
 * whenever there is anything to say about the workspace — a company name, or a
 * bank — because the first-party boundary is not a consequence of having done
 * corpus research.
 */
export function gapsBlock(
  research: Article['research'],
  tenant: TenantContext,
  revisionNotes?: string | null,
): string[] {
  const facets = jsonArray<Facet>(research?.facets)
  const gaps = jsonArray<InformationGap>(research?.gaps)
  const notes = revisionNotes?.trim() ?? ''
  const sections: string[] = []

  if (facets.length > 0) {
    const bullets = facets
      .map((facet) => {
        const coverage = facet.mustHave
          ? ' (required by template)'
          : // "baseline sources", not "ranking pages": docCount counts every
            // baseline document, our own published articles included.
            ` (covered by ${facet.docCount} baseline source${facet.docCount === 1 ? '' : 's'})`
        return `- ${facet.label}${coverage}: ${facet.description}`
      })
      .join('\n')
    sections.push(`# Consensus facets (must cover)\n${bullets}`)
  }

  if (gaps.length > 0) {
    const bullets = gaps
      .map(
        (gap) =>
          `- ${gap.label}: ${gap.description} Evidence that would settle it: ${gap.evidenceHint}`,
      )
      .join('\n')
    sections.push(`# Information gaps (opportunities)\n${bullets}`)
  }

  const bank = evidenceBankToPrompt(tenant.evidenceBank, {
    asOf: tenant.asOf,
    surface: GENERATE_SURFACE,
    companyName: tenant.profile.companyName,
  })
  const companyName = tenant.profile.companyName || tenant.profile.targetDomain || ''
  if (facets.length > 0 || gaps.length > 0 || companyName || bank) {
    sections.push(`# Evidence rules\n${evidenceRules(companyName, bank !== null)}`)
  }
  // Directly after the rules that point at it: the rules say "the Evidence bank
  // below", and a block that arrives after the revision notes makes a liar of them.
  if (bank) sections.push(bank)

  if (notes.length > 0) {
    sections.push(
      `# Revision notes (previous attempt)\n${notes}\n\nFix these before anything else.`,
    )
  }

  return sections
}

/**
 * How much the company itself may appear in this piece.
 *
 * The positioning tells the writer to lean on its core claims and the evidence
 * bank hands it facts to cite, so without a rule every piece drifts towards a
 * pitch — a how-to ends in a sales paragraph, and a ranked list quietly ranks
 * the company first. The template decides, because the kind of piece is what
 * makes a mention welcome or not. The audience and positioning still shape the
 * angle either way: this rule is only about naming the company.
 *
 * Sent to the writer and to the qualitative reviewer, worded identically, so
 * the reviewer enforces the rule the writer was given. Empty when the workspace
 * has no name to mention.
 */
export function companyMentionsBlock(policy: CompanyMentions, tenant: TenantContext): string {
  const company = tenant.profile.companyName || tenant.profile.targetDomain || ''
  if (!company) return ''
  const rule = {
    none: `Do not name ${company} or describe its product anywhere in this piece, including the title, meta fields, and FAQ. Use the Audience and Positioning to choose the angle, the examples, and what the reader is told to care about, not as material to sell from.`,
    mention: `Name ${company} at most once in the body, and only where it answers the reader's problem, usually near the end. Keep it out of the title, the meta fields, and the FAQ. The rest of the piece serves the reader: no sales copy and no pitch.`,
    feature: `${company} may be presented as an option, or as the recommendation where it fits the reader's problem, described through the positioning's core claims and backed by the Evidence bank. Treat other options fairly: every comparison must rest on the Evidence bank or a named public source.`,
  }[policy]
  return `# Company mentions
${rule}`
}

/** Non-blank secondary keywords the operator grouped into this article. */
export function secondaryKeywordsOf(article: { secondaryKeywords?: { keyword?: string | null }[] | null }): string[] {
  return (article.secondaryKeywords ?? [])
    .map((row) => row.keyword?.trim())
    .filter((k): k is string => Boolean(k))
}

export function buildPrompt(
  article: Article,
  template: Template,
  brandVoice: BrandVoiceContent | null,
  tenant: TenantContext,
): string {
  const outline = template.outline ? lexicalToMarkdown(template.outline as RichText) : '(none)'
  const dos = template.dos?.map((d) => `- ${d.text}`).join('\n') || '(none)'
  const donts = template.donts?.map((d) => `- ${d.text}`).join('\n') || '(none)'
  // A worked piece in the template's own shape. Omitted entirely when unset, so
  // templates without one send no empty heading. It is a shape-and-register
  // reference: its subject is a different article, and copying its facts would
  // put unsourced claims into the draft for the information-gain stage to block.
  const example = template.example ? lexicalToMarkdown(template.example as RichText).trim() : ''
  const research = article.research
  const subtopics = research?.commonSubtopics?.map((s) => `- ${s.text}`).join('\n') || '(none)'
  const questions = research?.relatedQuestions?.map((q) => `- ${q.text}`).join('\n') || '(none)'
  const samples = brandVoice ? brandVoiceSamplesToPrompt(brandVoice) : null
  // Something the writer may actually cite on this surface today. A bank of
  // only expired, rejected, or unfinished rows renders no citable entry, so
  // asking for refs would only invite invented ones.
  const citableClaims = usableClaims(tenant.evidenceBank, {
    asOf: tenant.asOf,
    surface: GENERATE_SURFACE,
  })
  const hasCitableEvidence =
    citableClaims.length > 0 || (tenant.evidenceBank?.facts.length ?? 0) > 0
  // Structural QA fails a draft missing any of these, whatever the brief says,
  // so they are stated even when the editor cut them or there is no brief.
  const requiredSections = (template.requiredSections ?? [])
    .map((section) => section.heading.trim())
    .filter((heading) => heading.length > 0)
  return [
    `Write a complete article targeting the keyword: "${article.keyword}".`,
    // One article is expected to cover the whole group the operator picked, so
    // the secondaries have to reach the writer — otherwise they only ever
    // affect scoring, and the draft never earns the coverage they represent.
    ...(secondaryKeywordsOf(article).length > 0
      ? [
          `It must also cover these related searches, each with its own section or clearly addressed passage: ${secondaryKeywordsOf(article)
            .map((k) => `"${k}"`)
            .join(', ')}.`,
        ]
      : []),
    `# Template: ${template.name}`,
    `## Outline\n${outline}`,
    `## Dos\n${dos}`,
    `## Don'ts\n${donts}`,
    `## SEO spec\n${JSON.stringify(template.seoSpec ?? {}, null, 2)}`,
    ...(requiredSections.length > 0
      ? [
          `## Required sections\nThe body must contain each of these as an ## heading, worded exactly as given:\n${requiredSections.map((heading) => `- ${heading}`).join('\n')}`,
        ]
      : []),
    ...(example
      ? [
          `## Example\nA finished piece in this template's shape, about a different subject. Follow its structure, section order, and register. Do not reuse its wording, and do not carry over any of its facts — they belong to that article, not this one.\n\n${example}`,
        ]
      : []),
    ...(samples ? [samples] : []),
    `# SERP research`,
    `## Ranking pages\n${research?.rankingPagesSummary || '(none)'}`,
    `## Common subtopics\n${subtopics}`,
    `## Related questions\n${questions}`,
    ...briefBlock(article.brief),
    ...gapsBlock(research, tenant, article.revisionNotes),
    companyMentionsBlock(companyMentionsOf(template), tenant),
    `# Output`,
    `Return a JSON object with exactly these keys: title, slug, titleTag, metaDescription, ogTitle, ogDescription, faqItems (array of {question, answer}), bodyMarkdown.`,
    `bodyMarkdown uses ## for sections and ### for subsections, never # (the title is the page H1). Respect the SEO spec limits and the outline's section headings.`,
    'In bodyMarkdown use only this markdown, because it is all the page renders: paragraphs (one per line, blank line between), ## and ### headings, bullet lists (lines starting with "- "), numbered lists ("1. "), quotes ("> "), **bold**, *italic*, `code`, and links as [descriptive anchor](https://example.com) with an http(s) or site-relative / URL. No tables, images, HTML, horizontal rules or nested lists; they would print as raw text.',
    ...(brandVoice ? ['Every field must follow the brand voice, not only bodyMarkdown.'] : []),
    // Only when there is a bank to cite. Asking for refs a workspace has no
    // entries for teaches the model to invent them, and an invented ref is a
    // fabricated citation dressed up as a checked one.
    ...(hasCitableEvidence
      ? [
          'Put an evidence ref in square brackets at the end of any sentence that states a first-party fact, e.g. [E3].',
        ]
      : []),
  ]
    .filter((block) => block.length > 0)
    .join('\n\n')
}

/**
 * The `# Audience` block, saying which description of the reader wins.
 *
 * The brand voice describes everyone the brand talks to, and the audience
 * profile describes the one group this piece is aimed at. Both reach the same
 * prompt, so without this line the writer averages them. The writer and the
 * qualitative reviewer both use this function, so they get the same block.
 */
export function audienceToPrompt(
  brandVoice: BrandVoiceContent | null,
  icp: IcpContent | null,
): string {
  // The same fields that make `brandVoiceToPrompt` render that section.
  const voice = brandVoice?.audience
  const voiceHasAudience = Boolean(
    voice && (voice.description || voice.languageLevel || voice.interests || voice.needs),
  )
  return icpToPrompt(icp, {
    scope: voiceHasAudience
      ? 'This is the reader for this piece. It narrows "Who we are talking to" in the brand voice; where the two differ, write for this reader.'
      : undefined,
  })
}

/**
 * The system prompt: the platform style guide, then everything about the
 * tenant that governs how the piece is written.
 *
 * The order is deliberate and is what the golden tests pin. Style guide first
 * because it is the floor every workspace shares. Then the workspace — who the
 * company is — because the later blocks are statements about *its* market.
 * Then the brand voice, which decides the words. Then the audience, which
 * decides what those words have to land with. Then the positioning, which is
 * read as a constraint on how the company may be described to that audience.
 * A block that renders empty is omitted rather than sent as a bare heading.
 */
export function buildSystemPrompt(
  styleGuideText: string,
  brandVoice: BrandVoiceContent | null,
  tenant: TenantContext,
  icp: IcpContent | null,
): string {
  return [
    `You are a senior content writer. Follow this style guide exactly:\n\n${styleGuideText}`,
    workspaceProfileToPrompt(tenant.profile),
    brandVoice ? brandVoiceToPrompt(brandVoice) : '',
    audienceToPrompt(brandVoice, icp),
    positioningToPrompt(tenant.positioning),
  ]
    .filter((block) => block.trim().length > 0)
    .join('\n\n')
}
