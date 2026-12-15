import Link from 'next/link'

export default function NotFound() {
  return (
    <div className="datum-home__main">
      <h1>Page unavailable</h1>
      <Link href="/">All articles</Link>
    </div>
  )
}
