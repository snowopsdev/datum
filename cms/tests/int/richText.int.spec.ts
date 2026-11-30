import { randomUUID } from 'node:crypto'
import { getPayload } from 'payload'
import { describe, expect, it } from 'vitest'

import config from '@/payload.config'
import { lexicalToHtml, lexicalToMarkdown, markdownToLexical } from '@/lib/richText'

/** The converters themselves are covered in `tests/unit/richText.spec.ts`; this is the database half. */
describe('payload round trip', () => {
  it('saves a converted body through payload.update and reads it back unchanged', async () => {
    const payload = await getPayload({ config: await config })
    const body = markdownToLexical(
      [
        '## Section',
        '#### Deep',
        'Text with **bold**, *italic*, `code` and a [link](https://example.com/page).',
        '- first',
        '- second **b**',
        '1. one',
        '2. two',
        '> a quote',
        '> second line',
      ].join('\n'),
    )
    const article = await payload.create({
      collection: 'articles',
      data: { keyword: `rich text ${randomUUID()}`, title: 'Rich text', status: 'published' },
    })
    // Articles are not deleted: their audit rows are append-only.
    {
      await payload.update({
        collection: 'articles',
        id: article.id,
        data: { body: body as never },
      })
      const read = await payload.findByID({ collection: 'articles', id: article.id })
      const stored = read.body as typeof body
      expect(lexicalToHtml(stored)).toBe(lexicalToHtml(body))
      expect(lexicalToMarkdown(stored)).toBe(lexicalToMarkdown(body))
      const types = stored.root.children.map((c) => c.type)
      expect(types).toEqual(['heading', 'heading', 'paragraph', 'list', 'list', 'quote'])
      const list = stored.root.children[3] as Record<string, unknown>
      expect(list).toMatchObject({ listType: 'bullet', tag: 'ul', start: 1 })
      expect(lexicalToHtml(stored)).toContain('<a href="https://example.com/page">link</a>')
    }
  })
})
