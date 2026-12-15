import { sql } from '@payloadcms/db-postgres'
import type { TaskConfig, PayloadRequest } from 'payload'

export const queues = ['content', 'scheduled', 'webhooks'] as const
export type QueueName = (typeof queues)[number]
export function trackTask(
  queue: QueueName,
  task: string,
): Pick<TaskConfig, 'onSuccess' | 'onFail'> {
  const record = async (req: PayloadRequest, success: boolean) => {
    const field = success ? sql`last_success_at` : sql`last_failure_at`
    try {
      await req.payload.db.drizzle.execute(sql`INSERT INTO queue_activity(task,queue,${field})
       VALUES (${task},${queue},now()) ON CONFLICT (task) DO UPDATE SET ${field}=now()`)
    } catch {
      // Observability must never cause an already delivered webhook to be replayed.
      req.payload.logger.warn(`Could not record task activity for ${task}`)
    }
  }
  return { onSuccess: ({ req }) => record(req, true), onFail: ({ req }) => record(req, false) }
}
