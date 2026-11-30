import type {
  CollectionBeforeDeleteHook,
  CollectionBeforeValidateHook,
  CollectionSlug,
} from 'payload'
import { APIError } from 'payload'

import { normaliseDomain } from './informationGain'

/**
 * Normalises a `domain` field the way evidence matching does, so a row typed
 * as `https://Docs.Example.com/path` is stored as the host the scorer compares.
 * Shared by `evidence-sources` and `evidence-source-candidates`, which must
 * agree on the form or a rated domain would never match its candidate.
 */
export const normaliseDomainField: CollectionBeforeValidateHook = ({ data }) => {
  if (typeof data?.domain === 'string') {
    const d = normaliseDomain(data.domain)
    // APIError, not Error: this hook runs on a hand-edited admin form, and a
    // plain Error surfaces as a 500 instead of a field validation message.
    if (!d) throw new APIError('domain is required', 400)
    data.domain = d
  }
  return data
}

/**
 * Only drafts may be deleted from a governance collection; active and archived
 * records are history. Enforced as a hook so the rule holds from the stock
 * admin document view and the REST/local APIs, not just the ops views.
 */
export function draftOnlyDeleteHook(
  collection: Extract<CollectionSlug, 'brand-voices' | 'icps'>,
  noun: string,
): CollectionBeforeDeleteHook {
  return async ({ id, req }) => {
    const doc = await req.payload.findByID({
      collection,
      id,
      depth: 0,
      select: { status: true, name: true },
      req,
    })
    if (doc.status !== 'draft') {
      throw new APIError(
        `Only draft ${noun} can be deleted; "${doc.name}" is ${doc.status}. Archive it instead.`,
        400,
      )
    }
  }
}
