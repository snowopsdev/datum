'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import React, { useState, useTransition } from 'react'

import type { GovernanceBlocker } from '../../lib/workspaceReadiness'

import { ContentRunForm } from './ContentRunForm'
import { TopicDiscovery } from './TopicDiscovery'
import { announceRunQueued } from './runQueued'
import type { TopicSelection } from './topicDiscoveryTypes'
import { createTopicsAction } from './topicDiscoveryActions'
import { settle } from './settle'
import './ops.css'

export type TemplateCard = {
  id: number
  name: string
  intent: string | null
  requiredSections: number
}

/**
 * A governance blocker, plus the two things this screen can be blocked by that
 * governance does not track: a workspace with no template has no shape to make
 * a piece in, and a runtime blocker (an unset API key) stops research outright.
 *
 * `asset: null` is the runtime case. There is no setup step that fixes an
 * environment variable, so those entries are plain text — a link to a page
 * that cannot help is worse than no link.
 */
export type SetupBlocker = {
  asset: GovernanceBlocker['asset'] | 'templates' | null
  message: string
}

type Props = {
  templates: TemplateCard[]
  mode: 'mock' | 'live'
  pipelineReady: boolean
  runActive: boolean
  /** What setup is still missing, tagged by the step that fixes it. */
  blockers: SetupBlocker[]
}

/** Where each asset is edited. Keyed by the tag readiness sets. */
const FIX_HREF: Record<NonNullable<SetupBlocker['asset']>, string> = {
  voice: '/admin/ops/setup/brand-voice',
  workspace: '/admin/ops/setup/workspace',
  audiences: '/admin/ops/setup/audiences',
  templates: '/admin/ops/templates',
}

/**
 * What setup is still missing, above everything a person could press.
 *
 * The same sentences the gap panel used to show alone, each one a link to the
 * step that fixes it: a screen that offers "Create" to a workspace that cannot
 * research the result is worse than one that says so first.
 */
function SetupNotice({ blockers }: { blockers: SetupBlocker[] }) {
  return (
    <div className="datum-ops__checklist" role="status">
      <strong>Finish setting up before making a piece.</strong>
      {blockers.length === 0 ? (
        <p className="datum-ops__hint">
          <Link href="/admin">Finish workspace setup</Link> before starting this.
        </p>
      ) : (
        <ul>
          {blockers.map((blocker) => (
            <li key={`${blocker.asset ?? 'runtime'}:${blocker.message}`}>
              {blocker.asset ? (
                <Link href={FIX_HREF[blocker.asset]}>{blocker.message}</Link>
              ) : (
                blocker.message
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/**
 * "I want to make a…" — the intent-first way in.
 *
 * Three panels revealed in order, no wizard chrome: pick the kind of piece,
 * say what it is about, create. Creating queues research on its own; the
 * next thing the editor sees is the brief. Keywords are still how research
 * and scoring key the piece, but they are a means here, not the entry point.
 */
export function NewContentFlow({ templates, mode, pipelineReady, runActive, blockers }: Props) {
  const router = useRouter()
  const [templateId, setTemplateId] = useState<number | null>(
    templates.length === 1 ? templates[0].id : null,
  )
  const [path, setPath] = useState<'suggest' | 'keyword'>('suggest')
  const [keyword, setKeyword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [existingId, setExistingId] = useState<number | null>(null)
  const [savedId, setSavedId] = useState<number | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [pending, startTransition] = useTransition()

  const chosen = templates.find((t) => t.id === templateId) ?? null

  const resetRequest = () => {
    setConfirming(false)
    setError(null)
    setSavedId(null)
    setExistingId(null)
  }
  const chooseTemplate = (id: number) => {
    resetRequest()
    setTemplateId(id)
  }

  const chooseWithKeyboard = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown')
      next = (index + 1) % templates.length
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp')
      next = (index - 1 + templates.length) % templates.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = templates.length - 1
    else return
    event.preventDefault()
    chooseTemplate(templates[next].id)
    event.currentTarget.parentElement
      ?.querySelectorAll<HTMLButtonElement>('[role="radio"]')
      [next]?.focus()
  }

  // Both entry paths create exactly one piece. Keep confirmation, navigation
  // and recovery identical whether its keywords came from search or typing.
  const create = (selection: TopicSelection, confirmed = false) => {
    if (pending || !chosen || !pipelineReady || !selection.keywords.length || savedId) return
    if (mode === 'live' && !confirmed) {
      setConfirming(true)
      return
    }
    resetRequest()
    startTransition(() =>
      settle(async () => {
        const result = await createTopicsAction({
          ...selection,
          templateId: chosen.id,
          confirmLiveCost: confirmed,
        })
        if (!result.ok) {
          setExistingId(result.existingId ?? null)
          setError(result.error)
          return
        }
        if (!result.researchQueued) {
          setSavedId(result.articleId)
          setError(
            `Saved “${result.primary}”. Research did not start. ${result.researchBlockedReason ?? ''}`,
          )
          return
        }
        announceRunQueued({ runId: result.runId })
        router.push(`/admin/ops/articles/${result.articleId}`)
      }, setError),
    )
  }

  const keywordSelection = { keywords: keyword.trim() ? [keyword.trim()] : [] }
  const renderCreate = (selection: TopicSelection) => {
    const count = selection.keywords.length
    const disabled = pending || !pipelineReady || count === 0 || savedId !== null
    const name = chosen?.name ?? 'piece'
    return confirming ? (
      <>
        <span className="datum-ops__warn" role="status">
          Research for “{selection.keywords[0]}” uses paid providers. Continue?
        </span>
        <button
          className="datum-ops__btn datum-ops__btn--primary"
          disabled={disabled}
          onClick={() => create(selection, true)}
          type="button"
        >
          Confirm
        </button>
        <button className="datum-ops__btn" onClick={resetRequest} type="button">
          Cancel
        </button>
      </>
    ) : (
      <button
        className="datum-ops__btn datum-ops__btn--primary"
        disabled={disabled}
        onClick={path === 'suggest' ? () => create(selection) : undefined}
        type={path === 'keyword' ? 'submit' : 'button'}
      >
        {pending
          ? 'Creating…'
          : count > 1
            ? `Create 1 ${name} covering ${count} searches`
            : `Create ${name}`}
      </button>
    )
  }

  return (
    <div id="ops-main" tabIndex={-1} className="datum-ops">
      <div className="datum-ops__header">
        <h1>New content</h1>
        <Link className="datum-ops__btn" href="/admin/ops/content">
          Content
        </Link>
      </div>
      <p className="datum-ops__lede">
        Choose a template and a topic. Datum researches it, then waits for you to approve the brief
        before writing.
        {mode === 'live' ? ' Research uses paid services.' : ''}
      </p>

      {pipelineReady ? null : <SetupNotice blockers={blockers} />}

      <section className="datum-ops__panel">
        <div className="datum-new__heading">
          <h2>Choose a template</h2>
          {templates.length > 0 ? <Link href="/admin/ops/templates">+ New template</Link> : null}
        </div>
        <div className="datum-ops__panel-body">
          {templates.length === 0 ? (
            <p className="datum-ops__hint">
              No templates yet. <Link href="/admin/ops/templates">Create one</Link> first — it
              decides the shape of the piece and what QA checks for.
            </p>
          ) : (
            <div className="datum-new__cards" role="radiogroup" aria-label="Kind of piece">
              {templates.map((t, index) => (
                <button
                  aria-checked={templateId === t.id}
                  className={`datum-new__card${templateId === t.id ? ' is-selected' : ''}`}
                  key={t.id}
                  disabled={pending}
                  onClick={() => chooseTemplate(t.id)}
                  onKeyDown={(event) => chooseWithKeyboard(event, index)}
                  role="radio"
                  tabIndex={templateId === t.id || (templateId === null && index === 0) ? 0 : -1}
                  type="button"
                >
                  <strong>{t.name}</strong>
                  <span>{t.intent ?? 'No description yet — add one under Templates.'}</span>
                  <em>
                    {t.requiredSections} required section{t.requiredSections === 1 ? '' : 's'}
                  </em>
                </button>
              ))}
            </div>
          )}
          {chosen?.intent ? <p className="datum-new__intent">{chosen.intent}</p> : null}
        </div>
      </section>

      {chosen ? (
        <section className="datum-ops__panel">
          <h2>Choose a topic</h2>
          <div className="datum-ops__panel-body">
            <div
              className="datum-ops__tabs datum-ops__tabs--pills"
              role="tablist"
              style={{ display: 'inline-flex', marginBottom: 12 }}
            >
              {(['suggest', 'keyword'] as const).map((tab) => (
                <button
                  key={tab}
                  aria-selected={path === tab}
                  className={path === tab ? 'is-active' : undefined}
                  disabled={pending}
                  onClick={() => {
                    resetRequest()
                    setPath(tab)
                  }}
                  role="tab"
                  type="button"
                >
                  {tab === 'suggest' ? 'Suggest topics' : 'I know the keyword'}
                </button>
              ))}
            </div>

            {path === 'suggest' ? (
              <TopicDiscovery
                mode={mode}
                creating={pending}
                onChange={resetRequest}
                renderCreate={renderCreate}
              />
            ) : (
              <form
                className="datum-new__keyword"
                onSubmit={(event) => {
                  event.preventDefault()
                  create(keywordSelection)
                }}
              >
                <label className="datum-ops__field" style={{ flex: '1 1 320px', marginBottom: 0 }}>
                  <span>Keyword the piece should rank for</span>
                  <input
                    disabled={pending}
                    onChange={(e) => {
                      resetRequest()
                      setKeyword(e.target.value)
                    }}
                    placeholder="e.g. espresso machine maintenance"
                    type="text"
                    value={keyword}
                  />
                </label>
                {renderCreate(keywordSelection)}
              </form>
            )}
            {error ? (
              <p className="datum-ops__error" role="alert">
                {error}{' '}
                {existingId && (
                  <Link href={`/admin/ops/articles/${existingId}`}>Open existing piece</Link>
                )}
                {savedId ? (
                  <Link href={`/admin/ops/articles/${savedId}`}>Open saved piece</Link>
                ) : null}
              </p>
            ) : null}
          </div>
        </section>
      ) : null}

      <details className="datum-ops__panel datum-new__auto">
        <summary>Or let Datum find gaps automatically</summary>
        <div className="datum-ops__panel-body">
          <p className="datum-ops__sub">
            Looks for keywords your competitors rank for and you do not, picks the best few, and
            researches them. Each one stops at its brief for you, like anything else.
          </p>
          <ContentRunForm
            key={chosen?.id}
            mode={mode}
            pipelineReady={pipelineReady}
            runActive={runActive}
            templates={templates}
            {...(chosen ? { selectedTemplateId: chosen.id } : {})}
          />
        </div>
      </details>
    </div>
  )
}
