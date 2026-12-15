'use server'

import { requireUser } from '../../lib/requireUser'
import { readAuditPage, type AuditCursor } from './auditPage'
import config from '@payload-config'
import { headers } from 'next/headers'
import { getPayload } from 'payload'
import { readAuditDetails } from '../../lib/readAuditDetails'
import type { AuditSource, AuditDetailResult } from './auditTypes'

export async function auditDetailsAction(
  input: AuditSource & { articleId: number },
): Promise<AuditDetailResult> {
  try {
    const payload = await getPayload({ config })
    const { user } = await payload.auth({ headers: await headers() })
    if (!user) return { ok: false, error: 'Sign in to read evidence.' }
    return await readAuditDetails(payload, user, input)
  } catch {
    return { ok: false, error: 'Could not load evidence. Try again.' }
  }
}

export async function olderAuditAction(id: number, cursor: AuditCursor) {
  if (
    !Number.isSafeInteger(id) ||
    id < 1 ||
    !cursor ||
    !Number.isSafeInteger(cursor.recordId) ||
    cursor.recordId < 1 ||
    !['audit', 'cost'].includes(cursor.kind) ||
    typeof cursor.createdAt !== 'string' ||
    !Number.isFinite(Date.parse(cursor.createdAt))
  )
    throw new Error('Invalid history position.')
  const { payload, user } = await requireUser('Sign in to read history.')
  const { entries, more } = await readAuditPage(payload, user, id, cursor)
  return { entries, more }
}
