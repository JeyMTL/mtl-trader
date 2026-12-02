import type { Metadata } from 'next'
import { TRIAL_DAYS } from '@/lib/trial'

export const metadata: Metadata = {
  title: 'Pricing',
  description: `One journal, three plans. Start with a ${TRIAL_DAYS}-day free trial, then pay by card, monthly or yearly.`,
  alternates: { canonical: '/pricing' },
  openGraph: {
    title: 'MTL Ledger pricing',
    description: `Start with a ${TRIAL_DAYS}-day free trial, then pay by card, monthly or yearly.`,
    url: '/pricing',
  },
}

export default function PricingLayout({ children }: { children: React.ReactNode }) {
  return children
}
