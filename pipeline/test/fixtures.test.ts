import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { PIPELINE_STAGES } from '../../cms/src/lib/llmSettings'
import { isClaimComplete } from '../../cms/src/lib/tenant/evidenceBank'
import { EVIDENCE_BANK_FIXTURE } from '../../cms/src/lib/tenant/fixtures'
import { mockFixture, mockUsage } from '../src/fixtures'
import { createLlmClient } from '../src/llm'
import { parseEvidenceCheck } from '../src/qa/verdicts'

describe('createLlmClient (mock mode)', () => {
  const client = createLlmClient('mock')

  // A dropped `fixtureKey` hands the research stage the whole
  // `{ page, facets }` object, which `parsePageClaims` rejects — so every mock
  // snapshot build fails at the first page.
  it('passes fixtureKey through to the fixture lookup', async () => {
    const page = await client.completeJSON(
      'claimExtraction',
      { system: 's', user: 'u', fixtureKey: 'page' },
      'claude-opus-5',
    )
    assert.deepEqual(page.json, mockFixture('claimExtraction', 'page'))
    assert.equal((page.json as { claims: unknown[] }).claims.length, 8)

    const facets = await client.completeJSON(
      'claimExtraction',
      { system: 's', user: 'u', fixtureKey: 'facets' },
      'claude-opus-5',
    )
    assert.deepEqual(facets.json, mockFixture('claimExtraction', 'facets'))
    assert.notDeepEqual(facets.json, page.json)
  })

  it('still returns the whole fixture when no fixtureKey is asked for', async () => {
    const result = await client.completeJSON('generate', { system: 's', user: 'u' }, 'claude-opus-5')
    assert.deepEqual(result.json, mockFixture('generate'))
    assert.equal(result.provider, 'mock')
  })
})

describe('mockFixture', () => {
  it('returns the claimExtraction sub-fixture for a given fixtureKey', () => {
    const page = mockFixture('claimExtraction', 'page') as { claims: unknown[] }
    assert.equal(page.claims.length, 8)

    const draft = mockFixture('claimExtraction', 'draft') as { claims: unknown[] }
    assert.equal(draft.claims.length, 13)
    assert.notDeepEqual(draft, page)
  })

  it('returns a fresh object each call', () => {
    const first = mockFixture('claimExtraction', 'draft') as { claims: unknown[] }
    const before = first.claims.length
    first.claims.push('mutated')
    const second = mockFixture('claimExtraction', 'draft') as { claims: unknown[] }
    assert.equal(second.claims.length, before)
  })

  it('throws for an unknown fixtureKey', () => {
    assert.throws(
      () => mockFixture('claimExtraction', 'nonexistent'),
      /no mock fixture for claimExtraction\/nonexistent/,
    )
  })

  /**
   * The mock draft's one first-party claim — the demo publisher's grinder test —
   * comes back backed by E1, so a mock run shows the Evidence card working and
   * still passes. The fixture goes through the real parser here: a field the
   * parser does not read (it reads `note`) would silently vanish from the card.
   */
  it('answers the evidence check with a backed demo claim', () => {
    const fixture = mockFixture('evidenceCheck') as { claims: unknown[]; notes: string }
    assert.equal(fixture.claims.length, 1)
    assert.equal((fixture.claims[0] as {ref: string; status: string}).ref, 'E1')
    assert.equal((fixture.claims[0] as {status: string}).status, 'backed')
    assert.equal(fixture.notes, 'The testing claim is backed by E1.')
    assert.equal(parseEvidenceCheck(fixture).claims[0].note, 'Matches the test log within its limits.')
  })

  it('has a fixture and a usage row for every stage the pipeline can call', () => {
    for (const stage of PIPELINE_STAGES) {
      assert.doesNotThrow(() => mockFixture(stage), stage)
      assert.ok(mockUsage[stage], `${stage} has no mock usage row`)
    }
    // The evidence check is closed-book, so it must never claim a web search.
    assert.equal(mockUsage.evidenceCheck.webSearchRequests, 0)
  })
})

// The demo evidence bank exists to show the evidence boundaries: at least one
// claim the writer must never see (incomplete), and one cleared only for sales.
describe('EVIDENCE_BANK_FIXTURE', () => {
  it('demonstrates an incomplete claim and a sales-only claim', () => {
    assert.ok(EVIDENCE_BANK_FIXTURE.verifiedClaims.some((c) => !isClaimComplete(c)))
    assert.ok(
      EVIDENCE_BANK_FIXTURE.verifiedClaims.some((c) => c.clearedSurfaces.join() === 'sales'),
    )
  })
})
