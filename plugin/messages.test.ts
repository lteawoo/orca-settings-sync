import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { de } from './locales/de.ts'
import { en, type MessageKey } from './locales/en.ts'
import { es } from './locales/es.ts'
import { fr } from './locales/fr.ts'
import { ja } from './locales/ja.ts'
import { ko } from './locales/ko.ts'
import { ru } from './locales/ru.ts'
import { tr } from './locales/tr.ts'
import { ptBR } from './locales/pt-BR.ts'
import { zhCN } from './locales/zh-CN.ts'
import { zhTW } from './locales/zh-TW.ts'
import { m, resolveLocale, SUPPORTED_LOCALES } from './messages.ts'

test('every supported language defines all messages with the same placeholders', () => {
  const dictionaries = { en, ko, ja, 'zh-CN': zhCN, 'zh-TW': zhTW, es, fr, de, 'pt-BR': ptBR, ru, tr }
  assert.deepEqual([...SUPPORTED_LOCALES].sort(), Object.keys(dictionaries).sort())
  const manifest = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
  const setting = manifest.contributes.settings.find((entry: { key: string }) => entry.key === 'language')
  assert.equal(setting.default, 'auto')
  assert.deepEqual(setting.enum, ['auto', ...SUPPORTED_LOCALES])
  const keys = (Object.keys(en) as MessageKey[]).sort()
  const placeholders = (value: string) => (value.match(/\{\w+\}/g) ?? []).sort()
  for (const locale of SUPPORTED_LOCALES) {
    const dictionary = dictionaries[locale]
    assert.deepEqual(Object.keys(dictionary).sort(), keys, locale)
    for (const key of keys) {
      const value = dictionary[key]
      assert.ok(value.trim(), `${locale}.${key} is empty`)
      assert.deepEqual(placeholders(value), placeholders(en[key]), `${locale}.${key}`)
      assert.equal(m(key, {}, locale), value)
    }
    assert.ok(m('approvalTitle', { name: 'My Plugin' }, locale).includes('My Plugin'))
  }
})

test('Orca locale tags resolve to a supported language and Chinese script', () => {
  const cases = {
    'ko-KR': 'ko', 'ja-JP': 'ja', 'zh-Hans-CN': 'zh-CN', 'zh-CN': 'zh-CN', 'zh-SG': 'zh-CN',
    zh: 'zh-CN', 'zh-Hant-TW': 'zh-TW', 'zh-TW': 'zh-TW', 'zh-HK': 'zh-TW', 'zh-MO': 'zh-TW',
    'zh_Hant_HK': 'zh-TW', 'zh_Hans_TW': 'zh-CN', 'zh-CN-u-ca-chinese': 'zh-CN',
    'zh-Hans-HK': 'zh-CN', 'ZH-hant-CN': 'zh-TW', 'es-MX': 'es', 'fr-CA': 'fr', 'de-DE': 'de',
    pt: 'pt-BR', 'pt-PT': 'pt-BR', 'pt-BR': 'pt-BR', 'en-US': 'en', 'ru-RU': 'ru', 'tr-TR': 'tr', 'it-IT': 'en', unknown: 'en',
  }
  for (const [tag, expected] of Object.entries(cases)) assert.equal(resolveLocale(tag), expected, tag)
  assert.equal(resolveLocale(undefined), 'en')
})
