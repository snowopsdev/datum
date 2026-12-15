import { createLocalReq, type Payload, type PayloadRequest, type TypedUser } from 'payload'

export type SqlExecutor = {
  execute: (query: unknown) => Promise<{ rows: Array<Record<string, unknown>> }>
}

export type PayloadTransaction = { req: PayloadRequest; db: SqlExecutor }

/**
 * Keep SQL locks and Payload operations (including hooks and jobs) on the same
 * Postgres connection. Only the outer operation owns commit and rollback.
 */
export async function withPayloadTransaction<T>(
  payload: Payload,
  user: TypedUser | null,
  work: (tx: PayloadTransaction) => Promise<T>,
): Promise<T> {
  const transactionID = await payload.db.beginTransaction({ isolationLevel: 'read committed' })
  if (transactionID == null) throw new Error('The database could not start a transaction.')
  try {
    const db = (payload.db as typeof payload.db & { sessions: Record<string, { db: SqlExecutor }> })
      .sessions[String(transactionID)]?.db
    if (!db) throw new Error('The database transaction session is unavailable.')
    const req = await createLocalReq({ req: { transactionID }, user: user ?? undefined }, payload)
    const value = await work({ db, req })
    await payload.db.commitTransaction(transactionID)
    return value
  } catch (error) {
    await payload.db.rollbackTransaction(transactionID)
    throw error
  }
}
