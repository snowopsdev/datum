import { sql } from '@payloadcms/db-postgres'
import type { PayloadTransaction } from './payloadTransaction'

/** Read the revision under the same lock and transaction as the subsequent Payload write. */
export async function lockEditorRevision(
  { db, req }: PayloadTransaction,
  collection: 'templates' | 'brand-voices',
  id: number,
  openedAt: string | null,
) {
  const table = collection === 'templates' ? sql`templates` : sql`brand_voices`
  await db.execute(sql`SELECT id FROM ${table} WHERE id = ${id} FOR NO KEY UPDATE`)
  const stored = await req.payload.findByID({
    collection,
    id,
    req,
    select: { updatedAt: true },
    depth: 0,
    overrideAccess: false,
  })
  if (!openedAt || stored.updatedAt !== openedAt) {
    throw new Error(
      'Another editor saved a newer version. Your edits are still here. Open the latest version in a new tab to compare before reapplying them.',
    )
  }
}
