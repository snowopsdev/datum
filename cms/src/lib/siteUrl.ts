/**
 * Public site origin for absolute metadata URLs (canonical, OG, etc.).
 * Localhost is only used outside production so a missing SITE_URL cannot
 * ship localhost canonicals to crawlers.
 */
export function getSiteUrl(): string | undefined {
  const configured = process.env.SITE_URL?.trim()
  if (configured) return configured.replace(/\/$/, '')
  if (process.env.NODE_ENV !== 'production') return 'http://localhost:3000'
  return undefined
}

export function getMetadataBase(): URL | undefined {
  const siteUrl = getSiteUrl()
  if (!siteUrl) return undefined
  // A malformed SITE_URL must not take every page's metadata down with it.
  try {
    return new URL(siteUrl)
  } catch {
    return undefined
  }
}

/**
 * The explicitly configured origin only. Structured data embeds absolute URLs
 * for crawlers, so unlike `getSiteUrl` it has no localhost dev fallback.
 */
export function getConfiguredSiteUrl(): string | undefined {
  const configured = process.env.SITE_URL?.trim()
  return configured ? configured.replace(/\/$/, '') : undefined
}
