import assert from 'node:assert/strict'
import { it } from 'node:test'

import type { Payload } from 'payload'

import {
  type CostContext,
  completeJSONLogged,
  createLlmClient,
  type LlmClient,
  type LlmSdkClients,
} from '../src/llm'

it('makes no model call, and so buys nothing, once the run signal is aborted', async () => {
  let calls = 0
  let costRows = 0
  const llm: LlmClient = {
    completeJSON: async () => {
      calls += 1
      throw new Error('must not be called')
    },
  }
  const controller = new AbortController()
  controller.abort(new Error('lease lost'))
  const ctx = {
    payload: { create: async () => (costRows += 1) } as unknown as Payload,
    runId: 'aborted',
    mode: 'mock',
    models: {},
    llm,
    signal: controller.signal,
  } as unknown as CostContext
  await assert.rejects(
    completeJSONLogged(ctx, 'generate', 1, { system: 's', user: 'u' }),
    /lease lost/,
  )
  assert.equal(calls, 0)
  assert.equal(costRows, 0)
})

it('hands the run signal to the provider SDK, so a lost lease cancels the request in flight', async () => {
  const controller = new AbortController()
  const seen: { params: { max_tokens?: number }; options?: { signal?: AbortSignal } }[] = []
  const sdk: LlmSdkClients = {
    anthropic: {
      messages: {
        create: async (params: { max_tokens?: number }, options?: { signal?: AbortSignal }) => {
          seen.push({ params, options })
          return {
            content: [{ type: 'text', text: '{"ok":true}' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1 },
          }
        },
      },
    } as unknown as LlmSdkClients['anthropic'],
    openai: {
      responses: {
        create: async (_params: unknown, options?: { signal?: AbortSignal }) => {
          seen.push({ params: {}, options })
          return { output_text: '{"ok":true}', output: [], status: 'completed', usage: {} }
        },
      },
    } as unknown as LlmSdkClients['openai'],
  }
  const client = createLlmClient('live', sdk)
  const request = { system: 's', user: 'u' }
  await client.completeJSON('generate', request, 'claude-opus-5', controller.signal)
  await client.completeJSON(
    'factCheck',
    { ...request, needWebSearch: true },
    'claude-opus-5',
    controller.signal,
  )
  await client.completeJSON('generate', request, 'gpt-5', controller.signal)
  assert.deepEqual(
    seen.map((call) => call.options?.signal === controller.signal),
    [true, true, true],
  )
  // The web-search stages get the same headroom on both providers.
  assert.deepEqual(
    seen.slice(0, 2).map((call) => call.params.max_tokens),
    [16000, 32000],
  )
})
