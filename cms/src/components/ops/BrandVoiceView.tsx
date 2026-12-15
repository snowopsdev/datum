import { loadSuggestionForEditor } from '../../lib/setupSuggestions/presentation'
import type { AdminViewServerProps } from 'payload'
import { DefaultTemplate } from '@payloadcms/next/templates'
import { Gutter } from '@payloadcms/ui'
import { editorId } from './editorId'
import { notFound, redirect } from 'next/navigation'

import { brandVoiceContentOf } from '../../lib/brandVoice'
import type { BrandVoice, GovernanceAudit } from '../../payload-types'
import { formatAuditTimestamp } from './articleStatus'
import { BrandVoiceEditor } from './BrandVoiceEditor'
import type { BrandVoiceAuditEntry, BrandVoiceDTO, BrandVoiceMode } from './brandVoiceTypes'

function toDTO(doc: BrandVoice): BrandVoiceDTO {
  return {
    ...brandVoiceContentOf(doc),
    id: doc.id,
    status: doc.status,
    source: doc.source,
    onboardingStep: doc.onboardingStep ?? 0,
    activatedAt: doc.activatedAt ?? null,
    activatedBy: doc.activatedBy ?? null,
    updatedAt: doc.updatedAt,
  }
}

function toAuditEntry(entry: GovernanceAudit): BrandVoiceAuditEntry {
  return {
    id: `gov-${entry.id}`,
    actor: entry.actor,
    actorType: entry.actorType,
    createdAt: entry.createdAt,
    createdAtLabel: formatAuditTimestamp(entry.createdAt),
    details: entry.details,
    event: entry.event,
    fromStatus: entry.fromStatus ?? null,
    pipelineRunId: null,
    stage: null,
    summary: entry.summary,
    toStatus: entry.toStatus ?? null,
  }
}

const MODES: BrandVoiceMode[] = ['onboarding', 'review', 'guide']

function param(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value
}

export async function BrandVoiceView(props: AdminViewServerProps) {
  const { initPageResult, params, searchParams } = props
  const { req, visibleEntities, permissions, locale } = initPageResult

  if (!req.user) {
    redirect('/admin/login')
  }

  const { docs } = await req.payload.find({
    collection: 'brand-voices',
    // Nothing here reads a relationship: the uploaded guide is not shown.
    depth: 0,
    limit: 20,
    pagination: false,
    sort: '-updatedAt',
    user: req.user,
    overrideAccess: false,
  })
  const requestedId = editorId(searchParams?.id)
  const records = docs.map(toDTO)
  const read = {
    collection: 'brand-voices',
    depth: 0,
    user: req.user,
    overrideAccess: false,
  } as const
  if (requestedId !== null && !records.some((r) => r.id === requestedId)) {
    const requested = await req.payload.findByID({ ...read, id: requestedId, disableErrors: true })
    if (!requested) notFound()
    records.push(toDTO(requested))
  }
  for (const status of ['active', 'draft'] as const) {
    if (docs.length === 20 && !records.some((r) => r.status === status)) {
      const {
        docs: [record],
      } = await req.payload.find({
        ...read,
        where: { status: { equals: status } },
        sort: '-updatedAt',
        limit: 1,
        pagination: false,
      })
      if (record) records.push(toDTO(record))
    }
  }
  const selected =
    records.find((r) => r.id === requestedId) ??
    records.find((r) => r.status === 'active') ??
    records.find((r) => r.status === 'draft') ??
    records[0] ??
    null

  let auditEntries: BrandVoiceAuditEntry[] = []
  if (selected) {
    const subjectFilter = (entry: GovernanceAudit) =>
      entry.subject?.relationTo === 'brand-voices' &&
      (typeof entry.subject.value === 'object' ? entry.subject.value.id : entry.subject.value) ===
        selected.id
    try {
      const { docs: auditDocs } = await req.payload.find({
        collection: 'governance-audit',
        where: {
          and: [
            { 'subject.value': { equals: selected.id } },
            { 'subject.relationTo': { equals: 'brand-voices' } },
          ],
        },
        depth: 0,
        limit: 100,
        sort: '-createdAt',
        user: req.user,
        overrideAccess: false,
      })
      auditEntries = (auditDocs as GovernanceAudit[]).map(toAuditEntry)
    } catch {
      // Polymorphic where unsupported by the adapter — filter the recent log in code.
      const { docs: auditDocs } = await req.payload.find({
        collection: 'governance-audit',
        depth: 0,
        limit: 100,
        sort: '-createdAt',
        user: req.user,
        overrideAccess: false,
      })
      auditEntries = (auditDocs as GovernanceAudit[]).filter(subjectFilter).map(toAuditEntry)
    }
  }

  const suggestion = await loadSuggestionForEditor(
    req.payload,
    searchParams?.suggestionId,
    'brand-voice',
  )
  const modeStr = param(searchParams?.mode)
  const initialMode = MODES.includes(modeStr as BrandVoiceMode) ? (modeStr as BrandVoiceMode) : null

  return (
    <DefaultTemplate
      i18n={req.i18n}
      locale={locale}
      params={params}
      payload={req.payload}
      permissions={permissions}
      searchParams={searchParams as Record<string, string | string[] | undefined>}
      user={req.user}
      visibleEntities={visibleEntities}
    >
      <Gutter>
        <BrandVoiceEditor
          suggestion={suggestion}
          records={records}
          selectedId={selected?.id ?? null}
          auditEntries={auditEntries}
          initialMode={initialMode}
        />
      </Gutter>
    </DefaultTemplate>
  )
}
