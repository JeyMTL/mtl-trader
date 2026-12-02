import type { MetadataRoute } from 'next'

const BASE_URL = (process.env.NEXT_PUBLIC_APP_URL || 'https://mtlledger.com').replace(/\/$/, '')

export default function sitemap(): MetadataRoute.Sitemap {
  const lastModified = new Date()
  return [
    { url: `${BASE_URL}/`, lastModified, changeFrequency: 'weekly', priority: 1 },
    { url: `${BASE_URL}/pricing`, lastModified, changeFrequency: 'monthly', priority: 0.8 },
    // The guide pages exist to rank for the searches the homepage cannot:
    // "MT5 trading journal", "prop firm challenge tracker", "trading journal
    // for Android". Listed at the same priority as pricing because they are the
    // entry points that feed signups from search.
    { url: `${BASE_URL}/mt5-trading-journal`, lastModified, changeFrequency: 'monthly', priority: 0.8 },
    { url: `${BASE_URL}/prop-firm-challenge-tracker`, lastModified, changeFrequency: 'monthly', priority: 0.8 },
    { url: `${BASE_URL}/trading-journal-android`, lastModified, changeFrequency: 'monthly', priority: 0.7 },
    { url: `${BASE_URL}/terms`, lastModified, changeFrequency: 'yearly', priority: 0.3 },
    { url: `${BASE_URL}/privacy`, lastModified, changeFrequency: 'yearly', priority: 0.3 },
    { url: `${BASE_URL}/refunds`, lastModified, changeFrequency: 'yearly', priority: 0.3 },
    { url: `${BASE_URL}/support`, lastModified, changeFrequency: 'monthly', priority: 0.5 },
  ]
}
