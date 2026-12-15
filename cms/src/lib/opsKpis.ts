import type { CostReport, SpendRow } from './reportTypes'

export type StageKpiRow = {
  stage: string
  calls: number
  inputTokens: number
  outputTokens: number
  costUsd: number
}

// PostgreSQL returns aggregate counts and numeric sums as strings.
export type CostGroup = {
  stage: string | null
  model: string | null
  calls: string
  cost_usd: string
  input_tokens: string
  output_tokens: string
}

/** Merge the stage/model groups returned by Postgres into the two report breakdowns. */
export function summarizeCostGroups(groups: CostGroup[]): {
  aggregate: Pick<CostReport, 'totalUsd' | 'byStage' | 'byModel' | 'rowCount'>
  stages: StageKpiRow[]
} {
  let rowCount = 0
  let totalUsd = 0
  const byModel = new Map<string, number>()
  const stages = new Map<string, StageKpiRow>()
  for (const row of groups) {
    const calls = Number(row.calls)
    const usd = Number(row.cost_usd)
    rowCount += calls
    totalUsd += usd
    const stage = row.stage ?? '(unknown)'
    const entry = stages.get(stage) ?? {
      stage,
      calls: 0,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
    }
    entry.calls += calls
    entry.costUsd += usd
    entry.inputTokens += Number(row.input_tokens)
    entry.outputTokens += Number(row.output_tokens)
    stages.set(stage, entry)
    const model = row.model ?? '(unknown)'
    byModel.set(model, (byModel.get(model) ?? 0) + usd)
  }
  const stageRows = [...stages.values()].sort((a, b) => b.costUsd - a.costUsd)
  const modelRows: SpendRow[] = [...byModel]
    .map(([label, usd]) => ({ label, usd }))
    .sort((a, b) => b.usd - a.usd)
  return {
    aggregate: {
      totalUsd,
      rowCount,
      byModel: modelRows,
      byStage: stageRows.map(({ stage, costUsd }) => ({ label: stage, usd: costUsd })),
    },
    stages: stageRows,
  }
}
