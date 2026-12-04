import languages from './languages.json'
import webPacks from '../../../public/locales/web/manifest.json'

export interface WebLanguage {
  code: string
  nativeName: string
  englishName: string
  rtl: boolean
}

export const DEFAULT_LOCALE = 'en'
export const LOCALE_COOKIE = 'mtl_locale'

/**
 * Codes whose web pack is finished. The manifest is written by
 * `scripts/build-glossary-packs.mjs`, so a language appears here the moment its
 * translation is complete and no earlier.
 */
const finishedPacks = new Set(
  webPacks.packs.filter((pack) => pack.complete).map((pack) => pack.code)
)

/**
 * The languages the web app offers. A pack that is still being translated is
 * left out rather than shown half in English: the picker only lists a language
 * once choosing it actually changes the words on the page.
 */
export const WEB_LANGUAGES = (languages as WebLanguage[]).filter(
  (language) => language.code === DEFAULT_LOCALE || finishedPacks.has(language.code)
)

export function languageFor(code: string | null | undefined): WebLanguage | null {
  if (!code) return null
  return WEB_LANGUAGES.find((language) => language.code === code) ?? null
}

export function isTranslatedLocale(code: string | null | undefined): boolean {
  return Boolean(code && code !== DEFAULT_LOCALE && languageFor(code))
}
