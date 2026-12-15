import { it, expect } from 'vitest'
import { checkStageMode, samplePublishingAllowed } from '@/lib/runMode'

it('requires an isolated mock production site to opt into sample publishing', () => {
  expect(samplePublishingAllowed({ MOCK_MODE: 'true' })).toBe(false)
  expect(samplePublishingAllowed({ NODE_ENV: 'production', ALLOW_MOCK_PUBLICATION: 'true' })).toBe(
    false,
  )
  expect(samplePublishingAllowed({ NODE_ENV: 'production', MOCK_MODE: 'true' })).toBe(false)
  expect(
    samplePublishingAllowed({
      NODE_ENV: 'production',
      MOCK_MODE: 'true',
      ALLOW_MOCK_PUBLICATION: 'true',
    }),
  ).toBe(true)
  expect(
    samplePublishingAllowed({
      NODE_ENV: 'production',
      MOCK_MODE: 'false',
      ALLOW_MOCK_PUBLICATION: 'true',
    }),
  ).toBe(false)
  expect(samplePublishingAllowed({ NODE_ENV: 'development', MOCK_MODE: 'true' })).toBe(true)
})
it('requires fresh research when switching out of mock mode', () => {
  for (const stage of ['generate', 'qa', 'informationGain'])
    expect(() => checkStageMode('mock', 'live', stage)).toThrow()
  expect(() => checkStageMode('mock', 'live', 'research')).not.toThrow()
  expect(() => checkStageMode('live', 'mock', 'research')).toThrow()
})
