import { createHash } from 'node:crypto'
import type { PipelineRun } from '../../cms/src/payload-types'
import { runModeFromEnv } from '../../cms/src/lib/runMode'
import type { Payload } from 'payload'

import { createAhrefsClient } from './ahrefs'
import { loadActiveBrandVoice } from './brandVoice'
import { loadEvidenceSources, loadInformationGainPolicy } from './informationGain/policy'
import { createLlmClient } from './llm'
import { loadStageModels } from './models'
import type { StageContext } from './stages'
import { loadStyleGuide } from './styleGuide'
import { loadTenantContext } from './tenant'

/** Resolve the run's independent workspace inputs once, before discovery. */
export async function loadStageInputs(payload: Payload, mode: 'mock' | 'live') {
  const [tenant, models, brandVoice, policy, evidenceSources] = await Promise.all([
    loadTenantContext(payload, { mode }),
    loadStageModels(payload, { env: process.env, mockMode: mode === 'mock' }),
    loadActiveBrandVoice(payload),
    loadInformationGainPolicy(payload),
    loadEvidenceSources(payload),
  ])
  return { tenant, models, brandVoice, policy, evidenceSources }
}

export function buildStageContext(
  payload: Payload,
  runId: string,
  mode: 'mock' | 'live',
  inputs: Awaited<ReturnType<typeof loadStageInputs>>,
): StageContext {
  return {
    payload,
    runId,
    mode,
    ...inputs,
    ahrefs: createAhrefsClient(mode, inputs.tenant.profile),
    styleGuide: loadStyleGuide(),
    llm: createLlmClient(mode),
  }
}

/** A live confirmation is valid only for the provider configuration the operator saw. */
export function verifyRunModels(
  queued: PipelineRun['configSnapshot'],
  ctx: Pick<StageContext, 'mode' | 'models'>,
) {
  if (ctx.mode !== 'live') return
  const rows =
    queued && typeof queued === 'object' && !Array.isArray(queued) && queued.mode === 'live'
      ? queued.models
      : null
  for (const [stage, model] of Object.entries(ctx.models)) {
    if (!Array.isArray(rows) || !rows.some((row) => row?.stage === stage && row.model === model)) {
      throw new Error(
        'Provider settings changed after queueing. Review the models and start a new run to confirm the cost.',
      )
    }
  }
}

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/** Load only the templates used by this batch. Stages share these exact revisions. */
export async function prepareExecution(
  ctx: StageContext,
  articleIds: number[],
  discoveryTemplate?: number | null,
) {
  if (runModeFromEnv(process.env) !== ctx.mode)
    throw new Error(
      'Worker and run provider modes differ. Check the deployment and queue a new run.',
    )
  const ids = new Set<number>()
  const assignments = new Map<number, number | null>()
  if (discoveryTemplate) ids.add(discoveryTemplate)
  if (articleIds.length) {
    const { docs } = await ctx.payload.find({
      collection: 'articles',
      where: { id: { in: articleIds } },
      depth: 0,
      limit: 0,
      pagination: false,
      select: { template: true },
    })
    for (const article of docs) {
      const id = typeof article.template === 'object' ? article.template?.id : article.template
      assignments.set(article.id, id ?? null)
      if (id) ids.add(id)
    }
  }
  const templates = ids.size
    ? (
        await ctx.payload.find({
          collection: 'templates',
          where: { id: { in: [...ids] } },
          depth: 0,
          limit: 0,
          pagination: false,
        })
      ).docs
    : []
  if (templates.length !== ids.size)
    throw new Error('A template is no longer available. Check the article and start a new run.')
  ctx.templateByArticle = assignments
  ctx.templates = new Map(templates.map((template) => [template.id, template]))
  return {
    capturedAt: new Date().toISOString(),
    mode: ctx.mode,
    models: { ...ctx.models },
    policyVersion: ctx.policy.version,
    policy: { ...ctx.policy.policy },
    templateByArticle: Object.fromEntries(assignments),
    templates: templates.map(({ id, name, updatedAt }) => ({ id, name, updatedAt })),
    targetDomain: ctx.tenant.profile.targetDomain,
    audiences: ctx.tenant.icps.map(({ id, name, primary }) => ({
      id: id ?? null,
      name,
      primary: primary ?? false,
    })),
    voice: ctx.brandVoice ? { name: ctx.brandVoice.name, hash: digest(ctx.brandVoice) } : null,
    workspaceHash: digest(ctx.tenant),
    styleGuideHash: digest(ctx.styleGuide.text),
    sourcesHash: digest(ctx.evidenceSources),
  }
}
