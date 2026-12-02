import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import { ThemeProvider } from "@/lib/theme";
import { ToastProvider } from "@/components/toast";
import { TranslationLayer } from "@/components/translation-layer";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

const APP_URL = (process.env.NEXT_PUBLIC_APP_URL || 'https://mtlledger.com').replace(/\/$/, '')

export const metadata: Metadata = {
  metadataBase: new URL(APP_URL),
  title: {
    default: 'MTL Ledger - Professional Trading Journal',
    template: '%s — MTL Ledger',
  },
  description: "A journal for recording your own trades: analytics, a live market view and MT5 sync, in the browser and on Android, with 30+ languages in the app.",
  applicationName: 'MTL Ledger',
  // Every page that is not the homepage must set `alternates.canonical` itself.
  // This global value is why `/terms`, `/privacy`, `/refunds`, `/support` and
  // `/delete-account` were each declaring themselves a duplicate of `/` — Google
  // reads that as "do not index this copy" and leaves them out of the index.
  alternates: { canonical: '/' },
  openGraph: {
    type: 'website',
    siteName: 'MTL Ledger',
    title: 'MTL Ledger - Professional Trading Journal',
    description: 'Log every fill, read the decisions behind the P&L, and let the journal find your edge.',
    url: '/',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'MTL Ledger - Professional Trading Journal',
    description: 'Log every fill, read the decisions behind the P&L, and let the journal find your edge.',
  },
  icons: {
    icon: '/favicon.svg',
  },
  manifest: '/manifest.webmanifest',
  // Used when the app is opened from a phone browser / home-screen shortcut;
  // inside the Capacitor shell the native config takes over.
  appleWebApp: {
    capable: true,
    title: 'MTL Ledger',
    statusBarStyle: 'black-translucent',
  },
  formatDetection: { telephone: false },
};

// `viewportFit: cover` plus the safe-area CSS in globals.css is what lets the
// app draw under the notch and home indicator instead of floating above it.
export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: [
    { media: '(prefers-color-scheme: dark)', color: '#08090c' },
    { media: '(prefers-color-scheme: light)', color: '#f6f4ef' },
  ],
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
    >
      <head>
        {/* Hide the English server-rendered copy until a selected pack has been
            applied. With no cookie this is a no-op, so English never flashes. */}
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){try{var m=document.cookie.match(/(?:^|; )mtl_locale=([^;]+)/);if(m&&decodeURIComponent(m[1])!=='en'){document.documentElement.setAttribute('data-i18n-pending','1')}}catch(e){}})();`,
          }}
        />
      </head>
      <body className="min-h-dvh flex flex-col bg-background text-foreground">
        <ThemeProvider>
          <ToastProvider>
            <TranslationLayer />
            {children}
          </ToastProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
