import type { Payload } from 'payload'
import { lexicalToPlainText } from '../lexicalHtml'
import { brandVoiceContentOf, type BrandVoiceContent } from '../brandVoice'
import { evidenceBankContentOf, type EvidenceBankContent } from '../tenant/evidenceBank'
import {
  removedPhrases,
  recurringNotTraits,
  recurringUnbackedClaims,
  recurringRejectedRefs,
} from './signals'
import type { QaObservation, PublishedComparison, SuggestionCandidate } from './types'
import { loadStyleGuide } from '../../../../pipeline/src/styleGuide'
import type { SetupSuggestion } from '../../payload-types'
const object = (raw: unknown): Record<string, unknown> =>
  raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
const text = (raw: unknown): string => (typeof raw === 'string' ? raw : '')
const normalized = (s: string) => s.trim().toLowerCase()
export async function suggestionAssets(payload: Payload) {
  const [voices, doc] = await Promise.all([
    payload.find({
      collection: 'brand-voices',
      where: { status: { equals: 'active' } },
      limit: 1,
      depth: 0,
      overrideAccess: true,
    }),
    payload.findGlobal({ slug: 'evidence-bank', overrideAccess: true, depth: 0 }),
  ])
  return {
    voice: voices.docs[0] ?? null,
    bankDoc: doc,
    voiceContent: voices.docs[0] ? brandVoiceContentOf(voices.docs[0]) : null,
    bank: evidenceBankContentOf(doc),
  }
}
export function suggestionSatisfied(
  row: Pick<SetupSuggestion, 'kind' | 'proposal'>,
  voice: BrandVoiceContent | null,
  bank: EvidenceBankContent,
): boolean {
  const p = object(row.proposal)
  if (row.kind === 'banned_word')
    return !!voice?.bannedWords.some((w) => normalized(w.word) === normalized(text(p.phrase)))
  if (row.kind === 'not_trait') {
    const trait = voice?.notTraits.find((t) => normalized(t.trait) === normalized(text(p.trait)))
    return !!trait?.boundaryNote.trim() && trait.boundaryNote !== p.previousBoundaryNote
  }
  if (row.kind === 'unbacked_claim')
    return [
      ...bank.verifiedClaims.map((c) => c.claim),
      ...bank.rejectedClaims.map((c) => c.claim),
    ].some((c) => normalized(c) === normalized(text(p.claim)))
  if (row.kind === 'rejected_ref')
    return !!bank.rejectedClaims.find((c) => c.ref === p.ref)?.replacement.trim()
  return false
}
function outputText(output: Record<string, unknown>): string {
  return [
    lexicalToPlainText(output.body as never),
    ...['title', 'titleTag', 'metaDescription', 'ogTitle', 'ogDescription'].map((k) =>
      text(output[k]),
    ),
  ]
    .filter(Boolean)
    .join('\n')
}
export async function collectSetupSuggestions(
  payload: Payload,
): Promise<{ created: number; updated: number; obsolete: number }> {
  const result = { created: 0, updated: 0, obsolete: 0 }
  const assets = await suggestionAssets(payload)
  const [state, latest, current] = await Promise.all([
    payload.findGlobal({ slug: 'setup-suggestion-scan', overrideAccess: true }),
    payload.find({
      collection: 'article-audit',
      sort: ['-createdAt', '-id'],
      limit: 1,
      select: { createdAt: true },
      depth: 0,
      overrideAccess: true,
    }),
    payload.find({
      collection: 'setup-suggestions',
      pagination: false,
      limit: 0,
      depth: 0,
      overrideAccess: true,
    }),
  ])
  const last = latest.docs[0]
  const changed = last && (last.createdAt !== state.auditCursor || last.id !== state.auditCursorId)
  if (changed) {
    const [history, published] = await Promise.all([
      // Only the two events the signals read. Every stage stores its full
      // output on its audit row, so an unfiltered read pulls research corpora
      // and information-gain runs into memory for nothing.
      payload.find({
        collection: 'article-audit',
        where: { event: { in: ['generate_completed', 'qa_completed'] } },
        sort: ['createdAt', 'id'],
        select: { article: true, event: true, createdAt: true, details: true },
        pagination: false,
        limit: 0,
        depth: 0,
        overrideAccess: true,
      }),
      payload.find({
        collection: 'articles',
        where: { status: { equals: 'published' }, archived: { not_equals: true } },
        // The comparison reads the keyword and the published text fields only.
        select: {
          keyword: true,
          title: true,
          body: true,
          titleTag: true,
          metaDescription: true,
          ogTitle: true,
          ogDescription: true,
        },
        pagination: false,
        limit: 0,
        depth: 0,
        overrideAccess: true,
      }),
    ])
    const generated = new Map<number, { output: Record<string, unknown>; at: string }>()
    const qa: QaObservation[] = []
    for (const audit of history.docs) {
      const id = typeof audit.article === 'object' ? audit.article.id : audit.article
      const details = object(audit.details)
      const output = object(details.output)
      if (audit.event === 'generate_completed') generated.set(id, { output, at: audit.createdAt })
      if (audit.event === 'qa_completed')
        qa.push({
          articleId: id,
          at: audit.createdAt,
          ...object(output.qaResults ?? details.qaResults),
        } as QaObservation)
    }
    const comparisons: PublishedComparison[] = published.docs.flatMap((article) => {
      const gen = generated.get(article.id)
      return gen
        ? [
            {
              articleId: article.id,
              keyword: article.keyword,
              generatedText: outputText(gen.output),
              publishedText: outputText(article as unknown as Record<string, unknown>),
              at: gen.at,
            },
          ]
        : []
    })
    const candidates: SuggestionCandidate[] = [
      ...removedPhrases(comparisons, [
        ...loadStyleGuide().bannedPhrases,
        ...(assets.voiceContent?.bannedWords.map((w) => w.word) ?? []),
      ]),
      ...recurringNotTraits(qa),
      ...recurringUnbackedClaims(qa),
      ...recurringRejectedRefs(qa),
    ]
    // A full aggregation is the whole truth about which signals exist now. An
    // open suggestion it no longer produces — the articles were regenerated,
    // unpublished, or a piece kept the wording after all — is obsolete; left
    // open it would keep a stale count on the setup checklist forever.
    const produced = new Set(candidates.map((candidate) => candidate.signature))
    for (const row of current.docs) {
      if (row.status !== 'open' || (row.signature && produced.has(row.signature))) continue
      await payload.update({
        collection: 'setup-suggestions',
        id: row.id,
        depth: 0,
        overrideAccess: true,
        data: { status: 'obsolete' },
      })
      row.status = 'obsolete'
      result.obsolete++
    }
    const bySignature = new Map<string, SetupSuggestion>()
    for (const row of current.docs) if (row.signature) bySignature.set(row.signature, row)
    for (const candidate of candidates) {
      const existing = bySignature.get(candidate.signature)
      if (candidate.kind === 'not_trait')
        candidate.proposal.previousBoundaryNote = existing
          ? object(existing.proposal).previousBoundaryNote
          : (assets.voiceContent?.notTraits.find(
              (t) => normalized(t.trait) === normalized(text(candidate.proposal.trait)),
            )?.boundaryNote ?? '')
      if (suggestionSatisfied(candidate, assets.voiceContent, assets.bank)) continue
      const dates = candidate.occurrences.map((o) => o.at).sort()
      const data = {
        ...candidate,
        occurrences: candidate.occurrences.slice(-10),
        count: candidate.occurrences.length,
        lastSeenAt: dates.at(-1),
        firstSeenAt: dates[0],
      }
      if (existing) {
        // `signature` is unique, so a suggestion that went obsolete (its count
        // dipped under the threshold once) can never be created again: it has
        // to reopen here or it is gone for good. Only obsolete reopens; a
        // person's accept or dismiss stands.
        const reopening = existing.status === 'obsolete'
        if (!reopening && existing.count === data.count && existing.lastSeenAt === data.lastSeenAt)
          continue
        await payload.update({
          collection: 'setup-suggestions',
          id: existing.id,
          depth: 0,
          overrideAccess: true,
          data: reopening ? { ...data, status: 'open' } : data,
        })
        result.updated++
      } else {
        await payload.create({
          collection: 'setup-suggestions',
          depth: 0,
          overrideAccess: true,
          data: { ...data, status: 'open' },
        })
        result.created++
      }
    }
    await payload.updateGlobal({
      slug: 'setup-suggestion-scan',
      depth: 0,
      overrideAccess: true,
      data: { auditCursor: last.createdAt, auditCursorId: last.id },
    })
  }
  for (const row of current.docs)
    if (row.status === 'open' && suggestionSatisfied(row, assets.voiceContent, assets.bank)) {
      await payload.update({
        collection: 'setup-suggestions',
        id: row.id,
        depth: 0,
        overrideAccess: true,
        data: { status: 'obsolete' },
      })
      result.obsolete++
    }
  return result
}
