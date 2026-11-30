const MARKET_DEFAULT_LANGUAGE_MAP: Record<string, string> = {
  // Seeded Southeast Asia markets
  PH: "en",
  TH: "th",
  MY: "ms",
  VN: "vi",
  SG: "en",
  ID: "id",
  // Common global e-commerce markets
  US: "en",
  GB: "en",
  UK: "en",
  AU: "en",
  CA: "en",
  NZ: "en",
  IE: "en",
  IN: "en",
  CN: "zh",
  TW: "zh",
  HK: "zh",
  MO: "zh",
  JP: "ja",
  KR: "ko",
  DE: "de",
  AT: "de",
  CH: "de",
  FR: "fr",
  BE: "fr",
  ES: "es",
  MX: "es",
  CO: "es",
  CL: "es",
  AR: "es",
  PE: "es",
  BR: "pt",
  PT: "pt",
  IT: "it",
  NL: "nl",
  PL: "pl",
  RU: "ru",
  TR: "tr",
  SA: "ar",
  AE: "ar",
  EG: "ar",
  SE: "sv"
};

export const FALLBACK_DEFAULT_LANGUAGE = "en";

export function resolveDefaultLanguageForMarket(market: string): string {
  const normalized = market.trim().toUpperCase();
  if (!normalized) {
    return FALLBACK_DEFAULT_LANGUAGE;
  }
  return MARKET_DEFAULT_LANGUAGE_MAP[normalized] ?? FALLBACK_DEFAULT_LANGUAGE;
}
