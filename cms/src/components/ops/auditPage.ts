import type { Payload, TypedUser, Where } from 'payload'
import { formatAuditTimestamp } from './articleStatus'
import type { AuditSummary, AuditSource } from './auditTypes'

export const AUDIT_BATCH = 50
export type AuditCursor = AuditSource & { createdAt: string }

/** Newest timestamp first, audit before cost, then descending id. No offsets to shift under appends. */
export async function readAuditPage(
  payload: Payload,
  user: TypedUser,
  id: number,
  cursor?: AuditCursor,
) {
  const before = (kind: AuditSource['kind']): Where => {
    const article = { article: { equals: id } }
    if (!cursor) return article
    const or: Where[] = [{ createdAt: { less_than: cursor.createdAt } }]
    if (cursor.kind === kind) {
      or.push({
        and: [{ createdAt: { equals: cursor.createdAt } }, { id: { less_than: cursor.recordId } }],
      })
    } else if (kind === 'cost') or.push({ createdAt: { equals: cursor.createdAt } })
    return { and: [article, { or }] }
  }
  const [{ docs: auditDocs }, { docs: costDocs }] = await Promise.all([
    payload.find({
      collection: 'article-audit',
      select: {
        actor: true,
        actorType: true,
        createdAt: true,
        event: true,
        fromStatus: true,
        pipelineRunId: true,
        stage: true,
        summary: true,
        toStatus: true,
      },
      where: before('audit'),
      depth: 0,
      limit: AUDIT_BATCH + 1,
      pagination: false,
      sort: ['-createdAt', '-id'],
      user: user,
      overrideAccess: false,
    }),
    payload.find({
      collection: 'cost-log',
      select: {
        provider: true,
        model: true,
        costUsd: true,
        createdAt: true,
        pipelineRunId: true,
        stage: true,
      },
      where: before('cost'),
      depth: 0,
      limit: AUDIT_BATCH + 1,
      pagination: false,
      sort: ['-createdAt', '-id'],
      user: user,
      overrideAccess: false,
    }),
  ])
  const auditEntries: AuditSummary[] = [
    ...auditDocs.map((entry): AuditSummary => ({
      id: `audit-${entry.id}`,
      actor: entry.actor,
      actorType: entry.actorType,
      createdAt: entry.createdAt,
      createdAtLabel: formatAuditTimestamp(entry.createdAt),
      source: { kind: 'audit', recordId: entry.id },
      event: entry.event,
      fromStatus: entry.fromStatus ?? null,
      pipelineRunId: entry.pipelineRunId ?? null,
      stage: entry.stage ?? null,
      summary: entry.summary,
      toStatus: entry.toStatus ?? null,
    })),
    ...costDocs.map((entry): AuditSummary => ({
      id: `cost-${entry.id}`,
      actor: [entry.provider, entry.model].filter(Boolean).join(' / ') || 'model',
      actorType: 'pipeline' as const,
      createdAt: entry.createdAt,
      createdAtLabel: formatAuditTimestamp(entry.createdAt),
      costUsd: entry.costUsd ?? 0,
      source: { kind: 'cost', recordId: entry.id },
      event: 'model_call_completed',
      fromStatus: null,
      pipelineRunId: entry.pipelineRunId,
      stage: entry.stage ?? null,
      summary: `${entry.stage ?? 'Model'} call completed`,
      toStatus: null,
    })),
  ].sort(
    (a, b) =>
      Date.parse(b.createdAt) - Date.parse(a.createdAt) ||
      (a.source.kind === b.source.kind
        ? b.source.recordId - a.source.recordId
        : a.source.kind === 'audit'
          ? -1
          : 1),
  )

  const page = auditEntries.slice(0, AUDIT_BATCH)
  let total = auditEntries.length
  if (!cursor && auditEntries.length > AUDIT_BATCH) {
    const counts = await Promise.all(
      (['article-audit', 'cost-log'] as const).map((collection) =>
        payload.count({
          collection,
          where: { article: { equals: id } },
          overrideAccess: false,
          user,
        }),
      ),
    )
    total = counts[0].totalDocs + counts[1].totalDocs
  }
  return { entries: page, total, more: auditEntries.length > AUDIT_BATCH }
}
