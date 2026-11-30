'use client'

import React, { useEffect, useState } from 'react'

/**
 * The home header's "Admin" link, shown only to a signed-in editor. A client
 * island for the same reason as `EditorBar`: the home page is ISR-cached, so
 * the server cannot read cookies to decide. Readers get no sign-in link at all.
 */
export function AdminLink({ href }: { href: string }) {
  const [signedIn, setSignedIn] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    fetch('/api/users/me', { credentials: 'same-origin', signal: controller.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { user?: unknown } | null) => setSignedIn(Boolean(data?.user)))
      .catch(() => setSignedIn(false))
    return () => controller.abort()
  }, [])

  if (!signedIn) return null

  return (
    <nav className="datum-home__nav">
      <a href={href}>Admin</a>
    </nav>
  )
}
