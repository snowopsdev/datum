'use client'

import { useAuth } from '@payloadcms/ui'
import { useEffect, useMemo, useRef, useState } from 'react'

import { stableStringify } from '../../lib/tenant/evidenceBankDiff'

import {
  changedKeys,
  type CountChanges,
  clearLocalCopy,
  guardedAnchor,
  LOCAL_WRITE_DEBOUNCE_MS,
  ownedKey,
  readLocalCopy,
  restoreDecision,
  sameValue,
  writeLocalCopy,
} from './dirtyGuardCore'

/** What a successful save hands back so the hook can take it as the new baseline. */
export type SavedResult<T> = {
  /** The form as the server now holds it. Anything left different stays unsaved. */
  saved: T
  /** The record's new `updatedAt`, when the save knows it. Else the next page load supplies it. */
  version?: string | null
  /** Set when the save changed which record this form is (a create gets its id). */
  key?: string
}

export type DirtyGuardOptions<T> = {
  /** One per record: `template:12`, `evidence`, `icp:new`. Storage and restore are keyed on it. */
  formKey: string
  /** The form as it is now. */
  value: T
  /** The saved form for this key; read on mount and whenever `formKey` changes. */
  initial: T
  /** The record's `updatedAt`, so a copy made on an older version is not put back over a newer one. */
  version?: string | null
  /** Put a whole form value back into the editor's state. */
  onReset: (value: T) => void
  /** The editor's own count of changes; it also decides whether the form is dirty at all. */
  countChanges?: CountChanges<T>
  /** Human names for top-level keys, for the leave dialog. */
  labels?: Record<string, string>
  /**
   * Save; null means it failed and has already said why. Needed for "Save and leave".
   * `version` is the record's `updatedAt` this form is based on, for a save that
   * refuses to overwrite a newer one.
   */
  save?: (baseline: T, version: string | null) => Promise<SavedResult<T> | null>
  /**
   * `save` threw instead of answering: offline, a 5xx, an action id gone stale
   * after a deploy. Without this the failure would show nothing at all.
   */
  onError?: (message: string) => void
}

export type RestoreState<T> =
  | { kind: 'restored'; at: number }
  | { kind: 'stale'; at: number; value: T }

export type LeaveRequest = {
  proceed: () => void
  opener: HTMLElement | null
}

export type DirtyGuard<T> = {
  dirty: boolean
  /** The form as last saved. */
  saved: T
  /** The record's `updatedAt` this form is based on. */
  version: string | null
  changeCount: number
  /** Top-level fields that differ from what is saved. */
  changed: string[]
  labels: Record<string, string>
  savedAt: Date | null
  saving: boolean
  /** Run the editor's save and take its result as the new baseline. */
  submit: () => Promise<boolean>
  markSaved: (next: T, extra?: { version?: string | null; key?: string }) => void
  /** Take a new `updatedAt` for the same saved form (the record changed without its content changing). */
  adoptVersion: (version: string | null) => void
  discard: () => void
  restore: RestoreState<T> | null
  /** Keep the older local edit over the newer saved record. */
  keepMine: () => void
  dismissRestore: () => void
  /** Ask first when dirty; run `proceed` straight away when not. Returns whether it ran now. */
  guardLeave: (proceed: () => void, opener?: HTMLElement | null) => boolean
  leave: LeaveRequest | null
  leaveSaving: boolean
  confirmLeave: () => void
  saveAndLeave: () => Promise<void>
  stay: () => void
}

/**
 * Unsaved-change tracking for one editor.
 *
 * Dirty is a comparison of the current form with the last saved one, not "the
 * person touched it": typing a letter and deleting it is clean again. While
 * dirty the hook mirrors the form to localStorage (debounced), stops in-app
 * link clicks with a leave dialog and registers `beforeunload`.
 *
 * Next 16 has no route-change event, so `router.push` and the browser's Back
 * button are not covered; the local copy is what keeps an edit in that case.
 */
export function useDirtyGuard<T>(options: DirtyGuardOptions<T>): DirtyGuard<T> {
  const { value, initial, version = null } = options
  // Every key below is this user's: see `ownedKey`.
  const { user } = useAuth()
  const owner = user?.id ?? null
  const formKey = ownedKey(owner, options.formKey)
  const optionsRef = useRef(options)

  const [core, setCore] = useState<{ key: string; saved: T; version: string | null }>({
    key: formKey,
    saved: initial,
    version,
  })
  // A different record: take its saved form now, in this render, so there is
  // never a frame comparing the new form with the old record's baseline.
  const live = core.key === formKey ? core : { key: formKey, saved: initial, version }
  if (core.key !== formKey) setCore(live)
  // The version follows the page's `updatedAt`, but only together with the
  // content it belongs to. After this editor's own save or a site fetch the
  // refreshed record matches the baseline, so the new version is taken. When
  // someone else saved (a finished run refreshes every admin page), a clean
  // form takes their record whole, so it never shows, or later saves over,
  // what is no longer there. A dirty one keeps its old version and baseline,
  // so a copy made now still asks before it is put back.
  const [seenVersion, setSeenVersion] = useState(version)
  if (seenVersion !== version) {
    setSeenVersion(version)
    const clean = options.countChanges
      ? options.countChanges(value, live.saved) <= 0
      : sameValue(value, live.saved)
    if (sameValue(initial, live.saved)) {
      setCore({ ...live, version })
    } else if (clean) {
      setCore({ ...live, saved: initial, version })
      // This component's own state, so it may be set while rendering.
      options.onReset(initial)
    }
  }

  const [savedAt, setSavedAt] = useState<Date | null>(null)
  const [saving, setSaving] = useState(false)
  const [restore, setRestore] = useState<RestoreState<T> | null>(null)
  const [leave, setLeave] = useState<LeaveRequest | null>(null)
  const [leaveSaving, setLeaveSaving] = useState(false)

  // Runs on every keystroke, so the form is serialized once per render and the
  // baseline once per save; per-field differences are only worked out when
  // the two differ. Same answers as `changeCountOf` and `sameValue`.
  const valueJson = stableStringify(value)
  const savedJson = useMemo(() => stableStringify(live.saved), [live.saved])
  const differs = valueJson !== savedJson
  const keys = useMemo(
    () => (differs ? changedKeys(value, live.saved) : []),
    [differs, value, live.saved],
  )
  const changeCount = options.countChanges
    ? Math.max(0, options.countChanges(value, live.saved))
    : keys.length
  const dirty = options.countChanges ? changeCount > 0 : differs
  const changed = dirty ? keys : []
  const dirtyRef = useRef(dirty)
  const versionRef = useRef(live.version)
  const waitingRef = useRef(false)
  const savedRef = useRef(live.saved)
  const keyRef = useRef(live.key)
  // Set while an anchor click is being replayed after the person chose to
  // leave, so the capture listener lets that one through.
  const replaying = useRef(false)
  // A confirmed hard navigation must not also trigger the browser's own prompt.
  const hardLeaving = useRef(false)
  // A key `markSaved` has just moved this form to: that is the same form, saved.
  const adoptedKey = useRef<string | null>(null)

  // Handlers and listeners read the latest render's values through refs.
  useEffect(() => {
    optionsRef.current = options
    dirtyRef.current = dirty
    versionRef.current = live.version
    savedRef.current = live.saved
    keyRef.current = live.key
  })

  /** Mirror the form now: leaving cannot wait for the debounce. */
  const flush = () => {
    if (!dirtyRef.current || waitingRef.current) return
    writeLocalCopy(keyRef.current, {
      value: optionsRef.current.value,
      savedAt: versionRef.current,
      at: Date.now(),
    })
  }
  const flushRef = useRef(flush)
  useEffect(() => {
    flushRef.current = flush
  })

  // Leaving the editor by any route, including ones no click listener sees
  // (router.push, a redirect), keeps what was typed.
  useEffect(() => () => flushRef.current(), [])

  // On load and on switching record: put back an edit that was never saved.
  useEffect(() => {
    if (adoptedKey.current === formKey) {
      adoptedKey.current = null
      return
    }
    setLeave(null)
    setSavedAt(null)
    const copy = readLocalCopy<T>(formKey)
    const decision = restoreDecision(copy, savedRef.current, live.version)
    if (!copy || decision === 'none') {
      if (copy) clearLocalCopy(formKey)
      setRestore(null)
      return
    }
    if (decision === 'apply') {
      optionsRef.current.onReset(copy.value)
      setRestore({ kind: 'restored', at: copy.at })
    } else {
      setRestore({ kind: 'stale', at: copy.at, value: copy.value })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a different record re-runs this
  }, [formKey])

  // Mirror the form while it differs from what is saved; drop the copy once it
  // does not. A copy waiting on the person's answer is left alone.
  const waiting = restore?.kind === 'stale'
  useEffect(() => {
    waitingRef.current = waiting
  })
  useEffect(() => {
    if (waiting) return
    const timer = setTimeout(() => {
      if (dirtyRef.current) {
        writeLocalCopy(keyRef.current, {
          value: optionsRef.current.value,
          savedAt: live.version,
          at: Date.now(),
        })
      } else {
        clearLocalCopy(keyRef.current)
      }
    }, LOCAL_WRITE_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [formKey, valueJson, dirty, live.version, waiting])

  const markSaved: DirtyGuard<T>['markSaved'] = (next, extra) => {
    const key = extra?.key ? ownedKey(owner, extra.key) : keyRef.current
    if (key !== keyRef.current) adoptedKey.current = key
    clearLocalCopy(keyRef.current)
    clearLocalCopy(key)
    // Now, not on the next render: "Save and leave" navigates straight after
    // this, and the unload and unmount flushes read these refs. Still dirty,
    // they would write the pre-save copy back.
    dirtyRef.current = false
    savedRef.current = next
    keyRef.current = key
    if (extra?.version !== undefined) versionRef.current = extra.version
    setCore((current) => ({
      key,
      saved: next,
      version: extra?.version === undefined ? current.version : extra.version,
    }))
    setSavedAt(new Date())
    setRestore(null)
  }

  const adoptVersion: DirtyGuard<T>['adoptVersion'] = (next) => {
    versionRef.current = next
    setCore((current) => ({ ...current, version: next }))
  }

  // A save already running is the save: a second click, or "Save and leave"
  // pressed during it, waits for it instead of submitting again (which would
  // create a second draft for a new record).
  const inFlight = useRef<Promise<boolean> | null>(null)
  const submit = (): Promise<boolean> => {
    if (inFlight.current) return inFlight.current
    const run = optionsRef.current.save
    if (!run) return Promise.resolve(false)
    setSaving(true)
    const attempt = (async () => {
      try {
        const result = await run(savedRef.current, versionRef.current)
        if (!result) return false
        markSaved(result.saved, { version: result.version, key: result.key })
        return true
      } catch (e) {
        optionsRef.current.onError?.(
          e instanceof Error && e.message
            ? `Could not save: ${e.message}`
            : 'Could not save. Check your connection and try again.',
        )
        return false
      } finally {
        inFlight.current = null
        setSaving(false)
      }
    })()
    inFlight.current = attempt
    return attempt
  }

  const discard = () => {
    optionsRef.current.onReset(savedRef.current)
    clearLocalCopy(keyRef.current)
    setRestore(null)
  }

  const guardLeave: DirtyGuard<T>['guardLeave'] = (proceed, opener) => {
    if (!dirtyRef.current || replaying.current) {
      proceed()
      return true
    }
    flush()
    const active = typeof document === 'undefined' ? null : document.activeElement
    setLeave({
      proceed,
      opener: opener ?? (active instanceof HTMLElement && active !== document.body ? active : null),
    })
    return false
  }
  const guardLeaveRef = useRef(guardLeave)
  useEffect(() => {
    guardLeaveRef.current = guardLeave
  })

  const confirmLeaveWith = (request: LeaveRequest) => {
    setLeave(null)
    replaying.current = true
    try {
      request.proceed()
    } finally {
      replaying.current = false
    }
  }

  const confirmLeave = () => {
    if (leave) confirmLeaveWith(leave)
  }

  const stay = () => {
    const opener = leave?.opener
    setLeave(null)
    // After the dialog has unmounted, so its own focus handling is not racing this.
    setTimeout(() => {
      if (opener?.isConnected) opener.focus()
    }, 0)
  }

  const saveAndLeave = async () => {
    if (!leave) return
    setLeaveSaving(true)
    const ok = await submit()
    setLeaveSaving(false)
    // A failed save stays on the page, where the editor's inline error is.
    if (ok) confirmLeaveWith(leave)
    else stay()
  }
  // Only while there is something to lose: a form that is clean adds no
  // listeners, so it never gets a browser prompt for a page with nothing in it.
  useEffect(() => {
    if (!dirty) return
    const onClick = (event: MouseEvent) => {
      if (replaying.current) return
      const anchor = guardedAnchor(event, {
        href: window.location.href,
        origin: window.location.origin,
      })
      if (!anchor) return
      event.preventDefault()
      event.stopImmediatePropagation()
      guardLeaveRef.current(() => {
        // Only a link can unload the page, so only a link silences the
        // browser's own prompt behind the dialog. A record switch inside the
        // editor stays on the page, and a reload after it must still warn.
        hardLeaving.current = true
        setTimeout(() => {
          hardLeaving.current = false
        }, 2000)
        if (anchor.isConnected) anchor.click()
        else window.location.assign(anchor.href)
      }, anchor)
    }
    const onUnload = (event: BeforeUnloadEvent) => {
      // A confirmed leave has already flushed (Leave) or saved (Save and leave).
      if (hardLeaving.current) return
      flushRef.current()
      event.preventDefault()
      event.returnValue = ''
    }
    document.addEventListener('click', onClick, true)
    window.addEventListener('beforeunload', onUnload)
    return () => {
      document.removeEventListener('click', onClick, true)
      window.removeEventListener('beforeunload', onUnload)
    }
  }, [dirty])

  return {
    dirty,
    saved: live.saved,
    version: live.version,
    changeCount,
    changed,
    labels: options.labels ?? {},
    savedAt,
    saving,
    submit,
    markSaved,
    adoptVersion,
    discard,
    restore,
    keepMine: () => {
      if (restore?.kind !== 'stale') return
      optionsRef.current.onReset(restore.value)
      setRestore(null)
    },
    dismissRestore: () => {
      clearLocalCopy(keyRef.current)
      setRestore(null)
    },
    guardLeave,
    leave,
    leaveSaving,
    confirmLeave,
    saveAndLeave,
    stay,
  }
}
