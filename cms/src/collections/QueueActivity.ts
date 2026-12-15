import type { CollectionConfig } from 'payload'

/** One small row per task survives Payload's deletion of successful jobs. */
export const QueueActivity: CollectionConfig = {
  slug: 'queue-activity',
  admin: { hidden: true, group: false },
  timestamps: false,
  access: {
    read: ({ req }) => Boolean(req.user),
    create: () => false,
    update: () => false,
    delete: () => false,
  },
  fields: [
    { name: 'task', type: 'text', required: true, unique: true },
    { name: 'queue', type: 'text', required: true },
    { name: 'lastSuccessAt', type: 'date' },
    { name: 'lastFailureAt', type: 'date' },
  ],
}
