import type { LangCode } from './dictionaries';

/** BCP 47 locale used for dates and times in each app language. */
export const LOCALE_MAP: Record<LangCode, string> = {
  en: 'en-US',
  pt: 'pt-BR',
  es: 'es-ES',
  de: 'de-DE',
  fr: 'fr-FR',
  ru: 'ru-RU',
  zh: 'zh-CN',
  it: 'it-IT',
  ja: 'ja-JP',
  ko: 'ko-KR',
  ar: 'ar-SA',
  hi: 'hi-IN',
  tr: 'tr-TR',
  nl: 'nl-NL',
  pl: 'pl-PL',
  sv: 'sv-SE',
  vi: 'vi-VN',
  th: 'th-TH',
  id: 'id-ID',
  uk: 'uk-UA',
};

export function localeFor(lang: LangCode | string | undefined): string {
  return (lang && LOCALE_MAP[lang as LangCode]) || 'en-US';
}

/** Right-to-left app languages. */
export function isRtlLang(lang: LangCode | string | undefined): boolean {
  return lang === 'ar';
}
