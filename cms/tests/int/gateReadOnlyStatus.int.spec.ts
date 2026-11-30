import { randomUUID } from 'node:crypto'

import config from '@/payload.config'
import { getPayload, type Payload } from 'payload'
import { beforeAll, describe, expect, it } from 'vitest'

let payload: Payload

const makeArticle = (data: Record<string, unknown>) =>
  payload.create({
    collection: 'articles',
    overrideAccess: true,
    data: { keyword: `readonly gate ${randomUUID()}`, ...data } as never,
  })

describe('gateReadOnlyStatus', () => {
  beforeAll(async () => {
    payload = await getPayload({ config: await config })
  })

  it('rejects a body edit while the machine owns the article', async () => {
    const article = await makeArticle({ status: 'qa_passed', title: 'before' })
    await expect(
      payload.update({
        collection: 'articles',
        id: article.id,
        overrideAccess: true,
        data: { title: 'sneaky edit mid-run' },
      }),
    ).rejects.toThrow(/read-only until the run finishes/)
  })

  it('lets the pipeline write during its own statuses', async () => {
    const article = await makeArticle({ status: 'drafted' })
    const updated = await payload.update({
      collection: 'articles',
      id: article.id,
      overrideAccess: true,
      data: { title: 'draft output', status: 'qa_passed' },
      context: {
        articleAudit: {
          actor: 'pipeline',
          actorType: 'pipeline',
          event: 'qa_completed',
          stage: 'qa',
        },
      },
    })
    expect(updated.title).toBe('draft output')
  })

  it('rejects content edits smuggled into a jump between machine statuses', async () => {
    const article = await makeArticle({ status: 'drafted', title: 'draft' })
    await expect(
      payload.update({
        collection: 'articles',
        id: article.id,
        overrideAccess: true,
        data: { status: 'qa_passed', title: 'tampered, never QA-checked' },
      }),
    ).rejects.toThrow(/read-only until the run finishes/)
  })

  it('rejects a person moving an article into qa_passed even with no content edits', async () => {
    // Scoring picks articles up by status alone, so a bare status flip would
    // skip QA. Only the QA stage (or a reviewed override) reaches qa_passed.
    const article = await makeArticle({ status: 'drafted', title: 'draft' })
    await expect(
      payload.update({
        collection: 'articles',
        id: article.id,
        overrideAccess: true,
        data: { status: 'qa_passed' },
      }),
    ).rejects.toThrow(/reaches qa_passed only through the QA stage/)
  })

  it('rejects an authenticated create straight into qa_passed, while allowing pipeline creates', async () => {
    const user = await payload.create({
      collection: 'users',
      overrideAccess: true,
      data: { email: `qa-create-${randomUUID()}@test.local`, password: 'test-password' },
    })
    try {
      await expect(
        payload.create({
          collection: 'articles',
          user,
          overrideAccess: false,
          data: { keyword: `qa create ${randomUUID()}`, status: 'qa_passed' },
        }),
      ).rejects.toThrow(/cannot be created in qa_passed/)

      const trusted = await payload.create({
        collection: 'articles',
        user,
        overrideAccess: false,
        data: { keyword: `qa create pipeline ${randomUUID()}`, status: 'qa_passed' },
        context: {
          articleAudit: {
            actor: 'pipeline',
            actorType: 'pipeline',
            event: 'qa_completed',
            stage: 'qa',
          },
        },
      })
      expect(trusted.status).toBe('qa_passed')
    } finally {
      await payload.delete({ collection: 'users', id: user.id, overrideAccess: true })
    }
  })

  it('rejects faqItems edits while the machine owns the article', async () => {
    const article = await makeArticle({
      status: 'qa_passed',
      faqItems: [{ question: 'Original?', answer: 'Yes.' }],
    })
    await expect(
      payload.update({
        collection: 'articles',
        id: article.id,
        overrideAccess: true,
        data: { faqItems: [{ question: 'Original?', answer: 'Edited mid-run.' }] },
      }),
    ).rejects.toThrow(/Blocked fields: faqItems/)
  })

  it('lets a person pull the article out of a machine status, notes included', async () => {
    const article = await makeArticle({ status: 'qa_passed' })
    const updated = await payload.update({
      collection: 'articles',
      id: article.id,
      overrideAccess: true,
      data: { status: 'needs_revision', reviewNotes: 'redo this' },
    })
    expect(updated.status).toBe('needs_revision')
  })

  it('allows edits that touch none of the scored fields', async () => {
    const article = await makeArticle({ status: 'drafted' })
    const updated = await payload.update({
      collection: 'articles',
      id: article.id,
      overrideAccess: true,
      data: { archived: true },
    })
    expect(updated.archived).toBe(true)
  })

  it('leaves human-owned statuses editable', async () => {
    const article = await makeArticle({ status: 'needs_revision', title: 'old' })
    const updated = await payload.update({
      collection: 'articles',
      id: article.id,
      overrideAccess: true,
      data: { title: 'reviewer fix' },
    })
    expect(updated.title).toBe('reviewer fix')
  })
})
