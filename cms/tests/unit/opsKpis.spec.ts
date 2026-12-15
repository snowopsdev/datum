import { summarizeCostGroups } from '@/lib/opsKpis'
import { describe, expect, it } from 'vitest'

describe('summarizeCostGroups', () => {
  it('merges stage/model groups, counting every call and sorting by spend', () => {
    const { stages, aggregate } = summarizeCostGroups([
      {
        stage: 'generate',
        model: 'A',
        calls: '3',
        input_tokens: '100',
        output_tokens: '50',
        cost_usd: '0.2',
      },
      {
        stage: 'generate',
        model: 'B',
        calls: '1',
        input_tokens: '200',
        output_tokens: '70',
        cost_usd: '0.3',
      },
      {
        stage: 'factCheck',
        model: 'A',
        calls: '1',
        input_tokens: '10',
        output_tokens: '5',
        cost_usd: '0.9',
      },
      {
        stage: null,
        model: null,
        calls: '1',
        input_tokens: '0',
        output_tokens: '0',
        cost_usd: '0',
      },
    ])
    expect(stages).toEqual([
      { stage: 'factCheck', calls: 1, inputTokens: 10, outputTokens: 5, costUsd: 0.9 },
      { stage: 'generate', calls: 4, inputTokens: 300, outputTokens: 120, costUsd: 0.5 },
      { stage: '(unknown)', calls: 1, inputTokens: 0, outputTokens: 0, costUsd: 0 },
    ])
    expect(aggregate.rowCount).toBe(6)
    expect(aggregate.totalUsd).toBeCloseTo(1.4)
    expect(aggregate.byModel).toEqual([
      { label: 'A', usd: 1.1 },
      { label: 'B', usd: 0.3 },
      { label: '(unknown)', usd: 0 },
    ])
  })

  it('returns zero spend for no rows', () => {
    expect(summarizeCostGroups([])).toEqual({
      aggregate: { rowCount: 0, totalUsd: 0, byStage: [], byModel: [] },
      stages: [],
    })
  })
})
