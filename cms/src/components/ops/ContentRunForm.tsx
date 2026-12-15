'use client'

import { useRouter } from 'next/navigation'
import React, { useState, useTransition } from 'react'

import { startContentRunAction } from './contentRunActions'
import { announceRunQueued } from './runQueued'
import { settle } from './settle'

type Props = {
  templates: Array<{ id: number; name: string }>
  mode: 'mock' | 'live'
  pipelineReady: boolean
  runActive: boolean
  /**
   * The template the caller has already chosen — the card picked on the New
   * content screen. The picker below is replaced by a line naming it: asking
   * the same question twice invites two answers.
   */
  selectedTemplateId?: number
}

export function ContentRunForm({
  templates,
  mode,
  pipelineReady,
  runActive,
  selectedTemplateId,
}: Props) {
  const router = useRouter()
  const [templateId, setTemplateId] = useState(selectedTemplateId ?? templates[0]?.id ?? 0)
  const [count, setCount] = useState(1)
  const [confirmLiveCost, setConfirmLiveCost] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  const disabled = !pipelineReady || runActive
  // The caller's choice wins on every render, not just the first: picking a
  // different card upstairs must change what this form would queue.
  const fixed = selectedTemplateId != null ? templates.find((t) => t.id === selectedTemplateId) : undefined
  const chosenTemplateId = fixed?.id ?? templateId

  function submit(event: React.FormEvent) {
    event.preventDefault()
    if (pending || disabled || !chosenTemplateId || (mode === 'live' && !confirmLiveCost)) return
    setMessage(null)
    setConfirmLiveCost(false)
    startTransition(() =>
      settle(async () => {
        const result = await startContentRunAction({
          templateId: chosenTemplateId,
          count,
          confirmLiveCost,
        })
        setMessage(result.ok ? `Run ${result.runId.slice(0, 8)} queued.` : result.error)
        if (result.ok) {
          announceRunQueued({ runId: result.runId })
          router.refresh()
        }
      }, setMessage),
    )
  }

  return (
    <form className="datum-ops__run-form" onSubmit={submit}>
      {fixed ? (
        <p className="datum-ops__hint">
          Written as <strong>{fixed.name}</strong>, the kind of piece chosen above.
        </p>
      ) : (
        <label>
          <span>Content template</span>
          <select
            disabled={pending || disabled}
            onChange={(event) => {
              setConfirmLiveCost(false)
              setTemplateId(Number(event.target.value))
            }}
            required
            value={templateId}
          >
            {templates.length === 0 ? <option value="">Create a template first</option> : null}
            {templates.map((template) => (
              <option key={template.id} value={template.id}>
                {template.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <label>
        <span>Topics</span>
        <select
          disabled={pending || disabled}
          onChange={(event) => {
            setConfirmLiveCost(false)
            setCount(Number(event.target.value))
          }}
          value={count}
        >
          {[1, 2, 3, 4, 5].map((value) => (
            <option key={value} value={value}>
              {value}
            </option>
          ))}
        </select>
      </label>
      {mode === 'live' ? (
        <label className="datum-ops__cost-confirm">
          <input
            checked={confirmLiveCost}
            disabled={pending || disabled}
            onChange={(event) => setConfirmLiveCost(event.target.checked)}
            type="checkbox"
          />
          <span>I understand this run uses paid live providers.</span>
        </label>
      ) : null}
      <button
        className="datum-ops__primary-action"
        disabled={pending || disabled || !chosenTemplateId || (mode === 'live' && !confirmLiveCost)}
        type="submit"
      >
        {pending ? 'Queuing…' : 'Find gaps and research them'}
      </button>
      {runActive ? (
        <p className="datum-ops__hint" role="status">
          You can search for gaps when the current run finishes.
        </p>
      ) : null}
      {message ? (
        <p className="datum-ops__form-message" role="status">
          {message}
        </p>
      ) : null}
    </form>
  )
}
