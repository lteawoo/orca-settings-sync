import { en, type MessageKey } from './locales/en.ts'
import { ko } from './locales/ko.ts'
import { ja } from './locales/ja.ts'
import { zhCN } from './locales/zh-CN.ts'
import { zhTW } from './locales/zh-TW.ts'
import { es } from './locales/es.ts'
import { fr } from './locales/fr.ts'
import { de } from './locales/de.ts'
import { ru } from './locales/ru.ts'
import { tr } from './locales/tr.ts'
import { ptBR } from './locales/pt-BR.ts'

export type { MessageKey }
export const SUPPORTED_LOCALES = ['en', 'ko', 'ja', 'zh-CN', 'zh-TW', 'es', 'fr', 'de', 'pt-BR', 'ru', 'tr'] as const
export type SupportedLocale = typeof SUPPORTED_LOCALES[number]

const messages: Record<SupportedLocale, Record<MessageKey, string>> = {
  en, ko, ja, 'zh-CN': zhCN, 'zh-TW': zhTW, es, fr, de, 'pt-BR': ptBR, ru, tr,
}

export function resolveLocale(tag?: string): SupportedLocale {
  const [language, ...subtags] = (tag ?? '').trim().toLowerCase().replaceAll('_', '-').split('-')
  switch (language) {
    case 'zh': {
      // A specified script takes precedence over regional defaults (e.g. zh-Hans-HK).
      for (const subtag of subtags) {
        if (subtag.length === 1) break
        if (subtag === 'hant') return 'zh-TW'
        if (subtag === 'hans') return 'zh-CN'
        if (['tw', 'hk', 'mo'].includes(subtag)) return 'zh-TW'
      }
      return 'zh-CN'
    }
    case 'pt': return 'pt-BR'
    case 'ko': case 'ja': case 'es': case 'fr': case 'de': case 'ru': case 'tr': return language
    default: return 'en'
  }
}

export function configuredLocale(language: unknown, autoLocale?: string): SupportedLocale {
  if (language === undefined || language === 'auto') return resolveLocale(autoLocale)
  return SUPPORTED_LOCALES.find(tag => tag === language) ?? 'en'
}

export function m(key: MessageKey, params: Record<string, string | number> = {}, locale?: string): string {
  const table = messages[resolveLocale(locale)]
  return table[key].replace(/\{(\w+)\}/g, (match, name: string) => Object.hasOwn(params, name) ? String(params[name]) : match)
}
