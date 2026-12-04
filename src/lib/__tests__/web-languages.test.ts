import { describe, expect, it } from 'vitest'
import webPacks from '../../../public/locales/web/manifest.json'
import { WEB_LANGUAGES, isTranslatedLocale, languageFor } from '@/lib/i18n/languages'

describe('WEB_LANGUAGES', () => {
  it('lists English plus exactly the finished packs', () => {
    const codes = WEB_LANGUAGES.map((language) => language.code)

    expect(codes[0]).toBe('en')
    expect(new Set(codes).size).toBe(codes.length)
    for (const pack of webPacks.packs) {
      expect(codes.includes(pack.code), pack.code).toBe(pack.complete)
    }
  })

  it('does not resolve a language whose pack is unfinished', () => {
    const unfinished = webPacks.packs.filter((pack) => !pack.complete)

    for (const pack of unfinished) {
      expect(languageFor(pack.code), pack.code).toBeNull()
      expect(isTranslatedLocale(pack.code), pack.code).toBe(false)
    }
  })
})
