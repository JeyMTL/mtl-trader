import Link from 'next/link'
import { Logo } from '@/components/logo'

/**
 * The shell for the search landing pages (`/mt5-trading-journal` and friends).
 *
 * It carries a real navigation and a footer that links every guide and the
 * pricing page. Those links are the internal-linking signal those pages need —
 * a page Google can reach only through the sitemap is a page Google crawls
 * rarely and ranks accordingly.
 */
export default function GuidesLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-background">
      <header className="border-b border-border">
        <div className="mx-auto flex h-16 max-w-5xl items-center justify-between px-4">
          <Link href="/" className="flex items-center gap-2" aria-label="MTL Ledger home">
            <Logo size="sm" />
          </Link>
          <nav className="flex items-center gap-4 text-xs text-gray-400 sm:text-sm">
            <Link href="/mt5-trading-journal" className="hidden hover:text-white sm:inline">
              MT5 journal
            </Link>
            <Link href="/prop-firm-challenge-tracker" className="hover:text-white">
              Prop tracker
            </Link>
            <Link href="/trading-journal-android" className="hidden hover:text-white sm:inline">
              Android
            </Link>
            <Link href="/pricing" className="hover:text-white">
              Pricing
            </Link>
            <Link
              href="/auth/signup"
              className="rounded-lg bg-primary px-3 py-1.5 font-medium text-white transition-colors hover:bg-primary-dark"
            >
              Get started
            </Link>
          </nav>
        </div>
      </header>

      <main>{children}</main>

      <footer className="border-t border-border py-10">
        <div className="mx-auto flex max-w-5xl flex-col gap-4 px-4 text-xs text-gray-500 sm:flex-row sm:items-center sm:justify-between">
          <p>&copy; 2026 MTL Ledger. All rights reserved.</p>
          <div className="flex flex-wrap gap-4">
            <Link href="/mt5-trading-journal" className="hover:text-white">
              MT5 trading journal
            </Link>
            <Link href="/prop-firm-challenge-tracker" className="hover:text-white">
              Prop firm tracker
            </Link>
            <Link href="/trading-journal-android" className="hover:text-white">
              Android journal
            </Link>
            <Link href="/pricing" className="hover:text-white">
              Pricing
            </Link>
            <Link href="/support" className="hover:text-white">
              Support
            </Link>
            <Link href="/" className="hover:text-white">
              Home
            </Link>
          </div>
        </div>
      </footer>
    </div>
  )
}
