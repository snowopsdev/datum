import assert from 'node:assert/strict'
import test from 'node:test'
import type { Payload } from 'payload'

import type { Article, Template } from '../../cms/src/payload-types'
import type { SerpResearch } from '../src/ahrefs'
// Initialise the stage registry before its circular QA dependency.
import type { StageContext } from '../src/stages'
import { FACET_CLAIM_CAP, getOrBuildSnapshot } from '../src/corpus/snapshot'
import type { LlmClient } from '../src/llm'
import { loadStyleGuide } from '../src/styleGuide'
import { emptyTenantContext } from '../src/tenant'

const article = {
  id: 1,
  keyword: 'stream games',
  title: 'Stream games',
  status: 'topic_selected',
  template: { id: 1, name: 'How-To' } as Template,
} as Article

/** `count` claims whose excerpts the mock page text need not contain: they are counted, not dropped. */
const pageReply = (count: number) => ({
  claims: Array.from({ length: count }, (_, index) => ({
    text: `Claim ${index + 1} about stream games.`,
    type: 'factual',
    excerpt: `Claim ${index + 1}.`,
    entities: [],
    values: [],
  })),
})

test('ten full SERP pages cannot crowd our own articles out of facet clustering', async () => {
  const finds: { collection: string; where?: unknown }[] = []
  let clusteringUser = ''
  const llm: LlmClient = {
    async completeJSON(_stage, request, model) {
      const reply = (json: unknown) => ({
        json,
        model,
        provider: 'mock' as const,
        usage: { inputTokens: 1, outputTokens: 1, webSearchRequests: 0 },
      })
      if (request.fixtureKey === 'facets') {
        clusteringUser = request.user
        return reply({ facets: [], gaps: [] })
      }
      // SERP pages fill the cap on their own; the internal article adds three.
      return reply(pageReply(/\nPage #\d+:/.test(request.user) ? 40 : 3))
    },
  }
  const payload = {
    async find(args: { collection: string; where?: unknown }) {
      finds.push(args)
      if (args.collection !== 'articles') return { docs: [] }
      return {
        docs: [
          { id: 10, keyword: article.keyword, title: 'Ours', updatedAt: '2026-10-06T00:00:00Z' },
        ],
      }
    },
    async create(args: { collection: string }) {
      return { id: args.collection === 'corpus-snapshots' ? 77 : 1 }
    },
  } as unknown as Payload
  const ctx = {
    payload,
    llm,
    mode: 'mock',
    runId: 'facet-budget',
    tenant: emptyTenantContext(),
    styleGuide: loadStyleGuide(),
    brandVoice: null,
    models: { claimExtraction: 'mock' },
    evidenceSources: [],
  } as unknown as StageContext
  const serp = {
    pages: Array.from({ length: 10 }, (_, index) => ({
      position: index + 1,
      url: `https://example.com/page-${index + 1}`,
      title: 'Stream games',
    })),
  } as SerpResearch

  await getOrBuildSnapshot(ctx, article, article.template as Template, serp, [])

  const sent = JSON.parse(clusteringUser.split('Baseline claims:\n')[1] ?? '[]') as {
    docId: string
  }[]
  assert.equal(sent.length, FACET_CLAIM_CAP)
  assert.equal(sent.filter((claim) => claim.docId === 'internal:10').length, 3)

  const cacheLookups = finds.filter((call) => call.collection === 'corpus-snapshots')
  assert.ok(
    cacheLookups.length >= 2,
    'both the SERP and the internal article must check their cache',
  )
  for (const { where } of cacheLookups)
    assert.match(JSON.stringify(where), /"mode":\{"equals":"mock"\}/)

  // A withdrawn article is not part of what the site says any more.
  const published = finds.find((call) => call.collection === 'articles')
  assert.deepEqual(
    (published?.where as { and: unknown[] }).and.find((clause) => 'archived' in (clause as object)),
    { archived: { not_equals: true } },
  )
})
