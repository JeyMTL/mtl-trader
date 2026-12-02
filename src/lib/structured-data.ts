/**
 * JSON-LD for the marketing pages.
 *
 * Built here rather than inline in the pages for one reason: a `FAQPage` that
 * does not match the questions actually rendered is a structured-data violation,
 * and Google will ignore the markup or flag it. The pages pass the same array to
 * both the visible FAQ and `faqPage()`, so the two cannot disagree.
 *
 * `aggregateRating` is deliberately absent: nobody has rated the product yet, and
 * inventing a rating is the fastest way to lose rich results for good.
 */

const BASE_URL = (process.env.NEXT_PUBLIC_APP_URL || 'https://mtlledger.com').replace(/\/$/, '')

export interface FaqItem {
  question: string
  answer: string
}

export type JsonLdData = Record<string, unknown>

export function faqPage(items: FaqItem[]): JsonLdData {
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: items.map((item) => ({
      '@type': 'Question',
      name: item.question,
      acceptedAnswer: { '@type': 'Answer', text: item.answer },
    })),
  }
}

/**
 * The product itself. `offers` lists the price points a visitor can actually
 * choose today — the free tier and both paid plans — because a `SoftwareApplication`
 * with no offer carries no price signal at all.
 */
export function softwareApplication(params: {
  name: string
  description: string
  path: string
  operatingSystems: string[]
  offers: { name: string; price: number; description: string }[]
}): JsonLdData {
  return {
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: params.name,
    description: params.description,
    url: `${BASE_URL}${params.path}`,
    applicationCategory: 'FinanceApplication',
    operatingSystem: params.operatingSystems.join(', '),
    offers: params.offers.map((offer) => ({
      '@type': 'Offer',
      name: offer.name,
      description: offer.description,
      price: offer.price,
      priceCurrency: 'USD',
      availability: 'https://schema.org/InStock',
      url: `${BASE_URL}/pricing`,
    })),
  }
}

export function breadcrumbs(trail: { name: string; path: string }[]): JsonLdData {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: trail.map((item, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: item.name,
      item: `${BASE_URL}${item.path}`,
    })),
  }
}
