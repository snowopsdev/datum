'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useEffect, useRef, useState, useTransition } from 'react'

import type { ContentPage, ContentRow } from './contentListData'
import { CONTENT_FILTERS, type ContentFilter as Filter, isContentFilter } from './boardTypes'
import { OWNER_LABEL, STAGE_LABEL, stageOf } from './articleStatus'
import { removeTopicsAction, runSelectedArticlesAction } from './boardActions'
import { announceRunQueued } from './runQueued'
import { RunStatusPanel } from './RunStatusPanel'
import { PipelineStepper } from './PipelineStepper'
import { settle } from './settle'
import './ops.css'

type Props = {
  content: ContentPage
  mode: 'mock' | 'live'
}

const canRun = (a: ContentRow) => a.stalled && !a.archived && a.templateName != null
const canRemove = (a: ContentRow) => a.stalled && !a.archived && a.status === 'topic_selected'

function ageLabel(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime()
  const hours = Math.max(0, Math.floor(ms / 3_600_000))
  if (hours < 1) return 'just now'
  if (hours < 48) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

const FILTER_LABEL: Record<Filter, string> = {
  you: 'Needs you',
  working: 'In progress',
  done: 'Done',
  all: 'All',
  archived: 'Archived',
}

/**
 * The primary content screen: every piece, where it is, and who it is waiting
 * on. One row per piece, a stepper instead of ten status columns, and the
 * first tab is the work that needs a person — because that is what someone
 * opening this page is here to find.
 */
export function ContentList({ content, mode }: Props) {
  const router = useRouter()
  const { articles, counts, filter, q, page, totalDocs, totalPages } = content
  const [query, setQuery] = useState(q)
  const [requestedFilter, setRequestedFilter] = useState(filter)
  const [picked, setPicked] = useState<Set<number>>(new Set())
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  /** Articles a live-mode run is waiting on a cost confirmation for. */
  const [pendingRun, setPendingRun] = useState<ContentRow[] | null>(null)
  const [pending, startTransition] = useTransition()
  const [navigating, startNavigation] = useTransition()
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const stateKey = `${filter}:${q}:${page}`
  // Responses commit separately from typing. A response to our own search must
  // not replace a draft the editor has continued typing in the meantime.
  const [requestedQueries, setRequestedQueries] = useState<string[]>([])
  const [committed, setCommitted] = useState({ key: stateKey, external: false })
  if (committed.key !== stateKey) {
    const requestIndex = requestedQueries.indexOf(q)
    const external = requestIndex < 0
    setCommitted({ key: stateKey, external })
    if (external) {
      setQuery(q)
      setRequestedFilter(filter)
    }
    setRequestedQueries(external ? [] : requestedQueries.slice(requestIndex + 1))
    setPicked(new Set())
    setPendingRun(null)
  }
  useEffect(() => {
    if (committed.external && timer.current) clearTimeout(timer.current)
  }, [committed])
  useEffect(() => {
    const onHistory = () => {
      if (timer.current) clearTimeout(timer.current)
      const restored = new URLSearchParams(window.location.search)
      const restoredQuery = restored.get('q') ?? ''
      const restoredFilter = restored.get('filter')
      setRequestedFilter(
        isContentFilter(restoredFilter) ? restoredFilter : counts.you > 0 ? 'you' : 'all',
      )
      setQuery(restoredQuery)
      setRequestedQueries([restoredQuery.trim()])
      setPicked(new Set())
      setPendingRun(null)
    }
    window.addEventListener('popstate', onHistory)
    return () => window.removeEventListener('popstate', onHistory)
  }, [counts.you])
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current)
    },
    [],
  )
  const navigate = (nextFilter: Filter, nextQuery: string, nextPage: number) => {
    if (timer.current) clearTimeout(timer.current)
    setPicked(new Set())
    setPendingRun(null)
    setRequestedFilter(nextFilter)
    setRequestedQueries((queries) => [...queries, nextQuery.trim()])
    const params = new URLSearchParams({
      filter: nextFilter,
      q: nextQuery.trim(),
      page: String(nextPage),
    })
    startNavigation(() => router.push(`/admin/ops/content?${params}`, { scroll: false }))
  }
  const search = (value: string) => {
    setQuery(value)
    setPicked(new Set())
    setPendingRun(null)
    if (timer.current) clearTimeout(timer.current)
    timer.current = setTimeout(() => navigate(requestedFilter, value, 1), 300)
  }
  const selected = articles.filter((a) => picked.has(a.id) && (canRemove(a) || canRun(a)))
  const removable = selected.filter(canRemove)
  const runnable = selected.filter(canRun)
  // A run finishing in another tab can refresh the rows while Confirm is open.
  const confirming = pendingRun?.every((requested) =>
    articles.some((a) => a.id === requested.id && a.updatedAt === requested.updatedAt && canRun(a)),
  )
    ? pendingRun
    : null

  const showError = (text: string) => setMessage({ ok: false, text })

  const remove = () => {
    setPendingRun(null)
    setMessage(null)
    startTransition(() =>
      settle(async () => {
        const result = await removeTopicsAction(removable.map((a) => a.id))
        setMessage({ ok: result.ok, text: result.ok ? result.message : result.error })
        if (result.ok) {
          setPicked(new Set())
          router.refresh()
        }
      }, showError),
    )
  }

  const run = (rows: ContentRow[], confirmLiveCost: boolean) => {
    setMessage(null)
    setPendingRun(null)
    startTransition(() =>
      settle(async () => {
        const result = await runSelectedArticlesAction({
          articleIds: rows.map((a) => a.id),
          confirmLiveCost,
        })
        setMessage({ ok: result.ok, text: result.ok ? result.message : result.error })
        if (result.ok) {
          announceRunQueued({ runId: result.runId })
          setPicked(new Set())
          router.refresh()
        }
      }, showError),
    )
  }

  /**
   * In live mode the run spends money, so it is one question away rather than
   * one click: `runSelectedArticlesAction` refuses without the confirmation
   * anyway, and asking here means the refusal is never what an operator sees.
   */
  const requestRun = (rows: ContentRow[]) => {
    if (rows.length === 0) return
    setMessage(null)
    if (mode === 'live') setPendingRun(rows)
    else run(rows, false)
  }

  return (
    <div id="ops-main" tabIndex={-1} className="datum-ops" aria-busy={navigating}>
      <div className="datum-ops__header">
        <h1>Content</h1>
        <Link className="datum-ops__btn datum-ops__btn--primary" href="/admin/ops/new">
          New content
        </Link>
      </div>
      <p className="datum-ops__lede">
        Every piece, where it is, and who it is waiting on. <strong>Needs you</strong> is the work
        only a person can move; <strong>In progress</strong> is Datum working and updates on its
        own.
      </p>

      <RunStatusPanel initial={content.latestRun} />

      <div className="datum-content__toolbar">
        <div className="datum-ops__tabs datum-ops__tabs--pills" role="tablist">
          {CONTENT_FILTERS.map((f) => (
            <button
              aria-selected={requestedFilter === f}
              className={requestedFilter === f ? 'is-active' : undefined}
              key={f}
              onClick={() => navigate(f, query, 1)}
              role="tab"
              type="button"
            >
              {FILTER_LABEL[f]} <span className="datum-content__count">{counts[f]}</span>
            </button>
          ))}
        </div>
        <input
          aria-label="Search content"
          className="datum-content__search"
          onChange={(e) => search(e.target.value)}
          placeholder="Search by title or keyword"
          type="search"
          value={query}
        />
      </div>

      <p role="status" aria-live="polite">
        {navigating
          ? 'Loading content…'
          : `${totalDocs} matching piece${totalDocs === 1 ? '' : 's'} · Page ${page} of ${totalPages}`}
      </p>
      {selected.length > 0 ? (
        <div className="datum-content__bulk">
          <span>
            {selected.length} {selected.length === removable.length ? 'topic' : 'piece'}
            {selected.length === 1 ? '' : 's'} selected
          </span>
          {runnable.length > 0 ? (
            <button
              className="datum-ops__btn datum-ops__btn--primary"
              disabled={pending || navigating}
              onClick={() => requestRun(runnable)}
              type="button"
            >
              Run selected ({runnable.length})
            </button>
          ) : null}
          {/* The hint explains the button beside it, so it goes when the
              button does: with two stalled drafts picked there is nothing to
              remove and nothing the sentence would be answering. */}
          {removable.length > 0 ? (
            <>
              <button
                className="datum-ops__btn datum-ops__btn--danger"
                disabled={pending || navigating}
                onClick={remove}
                type="button"
              >
                Remove from content ({removable.length})
              </button>
              <span className="datum-ops__hint">
                Only topics research has not started can be removed.
              </span>
            </>
          ) : null}
        </div>
      ) : null}
      {confirming ? (
        <div className="datum-content__bulk">
          <span role="status">
            {confirming.length === 1
              ? `Run “${confirming[0].title || confirming[0].keyword}”`
              : `Run ${confirming.length} pieces`}{' '}
            with paid providers?
          </span>
          <button
            className="datum-ops__btn datum-ops__btn--primary"
            disabled={pending}
            onClick={() => run(confirming, true)}
            type="button"
          >
            Confirm
          </button>
          <button
            className="datum-ops__btn"
            disabled={pending}
            onClick={() => setPendingRun(null)}
            type="button"
          >
            Cancel
          </button>
        </div>
      ) : null}
      {message ? (
        <p className={message.ok ? 'datum-ops__ok' : 'datum-ops__error'} role="status">
          {message.text}
        </p>
      ) : null}

      {articles.length === 0 ? (
        <div className="datum-content__empty">
          {q ? (
            <p>
              No pieces match “{q}” in {FILTER_LABEL[filter]}.{' '}
              <button
                className="datum-ops__link-btn"
                type="button"
                onClick={() => {
                  setQuery('')
                  navigate(filter, '', 1)
                }}
              >
                Clear search
              </button>
            </p>
          ) : filter === 'archived' ? (
            <p>Nothing is archived.</p>
          ) : counts.all === 0 ? (
            <>
              <h2>Nothing here yet</h2>
              <p>
                Start with <Link href="/admin/ops/new">New content</Link>: pick the kind of piece,
                pick a topic, and Datum researches it while you wait.
              </p>
            </>
          ) : filter === 'you' ? (
            <>
              <h2>Nothing needs you right now</h2>
              <p>
                {counts.working > 0
                  ? `Datum is working on ${counts.working} piece${counts.working === 1 ? '' : 's'}. You will see them here when a brief is ready or a draft needs a decision.`
                  : 'Everything is either done or waiting to be started.'}
              </p>
            </>
          ) : (
            <p>No pieces match.</p>
          )}
        </div>
      ) : (
        <ul className="datum-content__list">
          {articles.map((a) => {
            const info = stageOf(a.status)
            const href = `/admin/ops/articles/${a.id}`
            // A stalled piece is waiting on a person to press Run, so it wears
            // the Needs-you colour rather than claiming Datum is working.
            const tone = a.stalled ? 'stalled' : info.owner
            return (
              <li
                className={`datum-content__row datum-content__row--${a.stalled ? 'you' : info.owner}`}
                key={a.id}
              >
                {canRemove(a) || canRun(a) ? (
                  <input
                    aria-label={`Select ${a.title || a.keyword}`}
                    checked={picked.has(a.id)}
                    className="datum-content__pick"
                    disabled={pending || navigating}
                    onChange={() => {
                      setPendingRun(null)
                      setPicked((prev) => {
                        const next = new Set(prev)
                        if (next.has(a.id)) next.delete(a.id)
                        else next.add(a.id)
                        return next
                      })
                    }}
                    type="checkbox"
                  />
                ) : (
                  <span className="datum-content__pick" aria-hidden="true" />
                )}
                <div className="datum-content__main">
                  <Link className="datum-content__title" href={href} prefetch={false}>
                    {a.title || a.keyword}
                  </Link>
                  <p className="datum-content__meta">
                    {a.templateName ?? 'No template'}
                    {!a.templateName && a.stalled ? ' · assign one to continue' : ''} ·{' '}
                    {ageLabel(a.updatedAt)}
                    {a.pipelineMode === 'mock' ? ' · Sample' : ''}
                    {a.totalCostUsd != null
                      ? ` · $${a.totalCostUsd.toFixed(2)}${a.pipelineMode === 'mock' ? ' simulated' : ''}`
                      : ''}
                  </p>
                </div>
                <div className="datum-content__stage">
                  <PipelineStepper current={info} />
                  <span className="datum-content__stage-label">
                    {STAGE_LABEL[info.stage]} · {info.label}
                  </span>
                </div>
                <span className={`datum-content__owner datum-content__owner--${tone}`}>
                  {a.archived
                    ? `Archived · ${info.label}`
                    : a.stalled
                      ? `Stalled · ${info.label}`
                      : OWNER_LABEL[info.owner]}
                </span>
                <div className="datum-content__action">
                  {canRun(a) ? (
                    <button
                      className="datum-ops__btn datum-ops__btn--primary"
                      disabled={pending || navigating}
                      onClick={() => requestRun([a])}
                      type="button"
                    >
                      Run
                    </button>
                  ) : canRemove(a) ? (
                    <Link className="datum-ops__btn" href={href} prefetch={false}>
                      Assign template
                    </Link>
                  ) : !a.archived && info.action ? (
                    <Link
                      className={`datum-ops__btn${info.owner === 'you' ? ' datum-ops__btn--primary' : ''}`}
                      href={href}
                      prefetch={false}
                    >
                      {info.action}
                    </Link>
                  ) : (
                    <Link className="datum-ops__link-btn" href={href} prefetch={false}>
                      Open
                    </Link>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}
      <nav aria-label="Content pages" className="datum-ops__actions">
        <button
          className="datum-ops__btn"
          type="button"
          disabled={navigating || page <= 1}
          onClick={() => navigate(filter, query, page - 1)}
        >
          Previous
        </button>
        <span>
          Page {page} of {totalPages}
        </span>
        <button
          className="datum-ops__btn"
          type="button"
          disabled={navigating || page >= totalPages}
          onClick={() => navigate(filter, query, page + 1)}
        >
          Next
        </button>
      </nav>
      {mode === 'live' ? (
        <p className="datum-ops__hint" style={{ marginTop: 16 }}>
          Live mode: writing, checks and scoring call paid providers. Approving a brief is what
          starts that.
        </p>
      ) : null}
    </div>
  )
}
