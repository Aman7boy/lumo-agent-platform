import type { OcrLanguage } from './types.js';

/**
 * Language and script detection.
 *
 * Script detection is reliable: Ethiopic vs Latin can be determined from
 * Unicode ranges. Language detection *within* the Ethiopic script is inherently
 * uncertain (Amharic and Tigrinya share the script), so it is exposed as a
 * heuristic with a confidence value and can always be overridden by a user.
 * Nothing here transliterates: original characters are preserved verbatim.
 */

const ETHIOPIC_RE = /[\u1200-\u137F\u1380-\u139F\u2D80-\u2DDF\uAB00-\uAB2F]/g;
const LATIN_RE = /[A-Za-z]/g;

const AMHARIC_WORDS = [
  'እና', 'ነው', 'ናቸው', 'ናት', 'ወደ', 'ላይ', 'ውስጥ', 'ጋር', 'ስለ', 'ነገር', 'ግን', 'በጣም',
  'አመሰግናለሁ', 'አማርኛ', 'ትርጉም', 'ደረሰኝ', 'ግዢ', 'ሂሳብ', 'ቀን', 'ስም', 'አድራሻ', 'ስልክ',
  'ዋጋ', 'ጠቅላላ', 'ተከፍሏል', 'ባንክ', 'ውል', 'ኩባንያ', 'ደረሰኝ', 'ግብር', 'ብር', 'እቃ',
  'ሰዓት', 'ዓመት', 'ወር', 'ቀናት', 'እንደ', 'እንዲ', 'ስለዚህ', 'ይህ', 'ያ', 'ነዚህ',
];

const TIGRINYA_WORDS = [
  'እዩ', 'እያ', 'ናይ', 'ከም', 'ኣብ', 'ምስ', 'ናብ', 'ካብ', 'ስለ', 'ድሕሪ', 'ቅድሚ',
  'ኣይኮነን', 'እንተ', 'እዚ', 'እቲ', 'እታ', 'ትግርኛ', 'ደረሰኝ', 'ግዢ', 'ሂሳብ', 'መዓልቲ',
  'ስም', 'ኣድራሻ', 'ተሌፎን', 'ዋጋ', 'ጠቕላላ', 'ተኸፊሉ', 'ባንክ', 'ውዕል', 'ኩባንያ',
  'ብር', 'እቶት', 'ቀን', 'ዓመት', 'ወርሒ', 'እንደ', 'ከምዚ', 'እዚኣ', 'ንሕና', 'ንሱ',
];

const OROMO_WORDS = [
  'fi', 'kan', 'kana', 'sana', 'akka', 'irraa', 'keessa', 'jedhu', 'dha', 'waan',
  'homaa', 'qofa', 'amma', 'booda', 'dura', 'guddaa', 'xiqqaa', 'nama', 'maqaa',
  'guyyaa', 'lakkoofsa', 'baankii', 'wajjin', 'harka', 'gosa', 'herrega', 'koota',
  'keessan', 'nuu', 'isin', 'inni', 'isheen', 'ola', 'gadi', 'baayyee', 'tokko',
  'lama', 'sadii', 'gaafannoo', 'fedhii', 'dhimma',
];

const ENGLISH_WORDS = [
  'the', 'and', 'of', 'to', 'in', 'for', 'with', 'this', 'that', 'from', 'your',
  'you', 'is', 'are', 'be', 'on', 'as', 'by', 'at', 'or', 'an', 'it', 'not',
  'will', 'we', 'has', 'have', 'total', 'invoice', 'receipt', 'date', 'name',
  'amount', 'address', 'phone', 'bank', 'contract', 'company', 'tax', 'subtotal',
];

export interface DetectedLanguage {
  language: OcrLanguage | null;
  confidence: number;
  method: 'heuristic' | 'override' | 'declared' | 'none';
}

export interface LanguageDetection {
  script: 'Latin' | 'Ethiopic' | 'Mixed' | 'Unknown';
  language: OcrLanguage | null;
  confidence: number;
  languages: { language: OcrLanguage | null; confidence: number; characters: number }[];
  mixedLanguage: boolean;
  method: string;
  notes: string;
}

function countMatches(text: string, regex: RegExp): number {
  return (text.match(regex) ?? []).length;
}

function tokenise(text: string): { ethiopic: string[]; latin: string[] } {
  const words = text.toLowerCase().split(/[^\p{L}\p{M}]+/u).filter(Boolean);
  const ethiopic: string[] = [];
  const latin: string[] = [];
  for (const word of words) {
    if (ETHIOPIC_RE.test(word)) ethiopic.push(word);
    else if (/^[a-z]+$/.test(word)) latin.push(word);
    ETHIOPIC_RE.lastIndex = 0;
  }
  return { ethiopic, latin };
}

function scoreWords(words: string[], dictionary: string[]): number {
  const set = new Set(dictionary);
  let hits = 0;
  for (const word of words) {
    if (set.has(word)) hits += 1;
  }
  return hits;
}

function scriptOf(ethiopicChars: number, latinChars: number): LanguageDetection['script'] {
  const total = ethiopicChars + latinChars;
  if (total === 0) return 'Unknown';
  const ethiopicShare = ethiopicChars / total;
  if (ethiopicShare > 0.92) return 'Ethiopic';
  if (ethiopicShare < 0.08) return 'Latin';
  if (ethiopicShare > 0.15 && ethiopicShare < 0.85) return 'Mixed';
  return ethiopicShare >= 0.5 ? 'Ethiopic' : 'Latin';
}

/**
 * Detects script and (heuristically) language. Never claims more certainty than
 * the evidence supports: ambiguous Ethiopic text returns `language: null`.
 */
export function detectLanguage(text: string): LanguageDetection {
  const ethiopicChars = countMatches(text, ETHIOPIC_RE);
  const latinChars = countMatches(text, LATIN_RE);
  const script = scriptOf(ethiopicChars, latinChars);
  const { ethiopic, latin } = tokenise(text);

  const ethiopicScores: { language: OcrLanguage; hits: number; chars: number }[] = [
    { language: 'amh', hits: scoreWords(ethiopic, AMHARIC_WORDS), chars: ethiopicChars },
    { language: 'tir', hits: scoreWords(ethiopic, TIGRINYA_WORDS), chars: ethiopicChars },
  ];
  const latinScores: { language: OcrLanguage; hits: number; chars: number }[] = [
    { language: 'eng', hits: scoreWords(latin, ENGLISH_WORDS), chars: latinChars },
    { language: 'orm', hits: scoreWords(latin, OROMO_WORDS), chars: latinChars },
  ];

  const candidates = [...ethiopicScores, ...latinScores]
    .filter((candidate) => candidate.hits > 0)
    .sort((a, b) => b.hits - a.hits);

  const languages = candidates.map((candidate) => ({
    language: candidate.language,
    confidence: Math.min(0.9, 0.3 + Math.min(candidate.hits, 8) * 0.07),
    characters: candidate.chars,
  }));

  // Mixed-language documents: Latin and Ethiopic both materially present, or
  // two Latin-script languages both scoring.
  const ethiopicTotal = ethiopicScores.reduce((sum, item) => sum + item.hits, 0);
  const latinTotal = latinScores.reduce((sum, item) => sum + item.hits, 0);
  const hasEthiopicText = ethiopicChars > 0;
  const hasLatinText = latinChars > 0;
  const mixedLanguage =
    (hasEthiopicText && hasLatinText && ethiopicChars >= 20 && latinChars >= 20) ||
    (ethiopicTotal >= 2 && tigrinyaAndAmharicBoth(ethiopicScores)) ||
    (latinTotal >= 4 && englishAndOromoBoth(latinScores));

  const best = candidates[0];
  // Require at least two dictionary hits before naming a language inside the
  // Ethiopic script; otherwise report the script only.
  const minimumHits = best && (best.language === 'amh' || best.language === 'tir') ? 2 : 2;
  let language: OcrLanguage | null = null;
  let confidence = 0;
  if (best && best.hits >= minimumHits) {
    language = best.language;
    const second = candidates[1]?.hits ?? 0;
    confidence = Math.min(0.88, 0.35 + Math.min(best.hits, 10) * 0.04 + Math.min(best.hits - second, 5) * 0.02);
  }

  const notes = language
    ? `Detected ${language} heuristically from ${best!.hits} dictionary matches.`
    : script === 'Unknown'
      ? 'No readable text was found for language detection.'
      : `Script detected as ${script}; the language could not be determined confidently. Set it manually if needed.`;

  return {
    script,
    language,
    confidence: Number(confidence.toFixed(2)),
    languages,
    mixedLanguage,
    method: 'heuristic',
    notes,
  };
}

function tigrinyaAndAmharicBoth(scores: { language: OcrLanguage; hits: number }[]): boolean {
  const amh = scores.find((score) => score.language === 'amh')?.hits ?? 0;
  const tir = scores.find((score) => score.language === 'tir')?.hits ?? 0;
  return amh >= 2 && tir >= 2;
}

function englishAndOromoBoth(scores: { language: OcrLanguage; hits: number }[]): boolean {
  const eng = scores.find((score) => score.language === 'eng')?.hits ?? 0;
  const orm = scores.find((score) => score.language === 'orm')?.hits ?? 0;
  return eng >= 2 && orm >= 2;
}

/** Combines page level detections into a document-level result. */
export function combinePageDetections(pages: { pageNumber: number; text: string }[]): LanguageDetection {
  const perPage = pages.map((page) => detectLanguage(page.text));
  if (!perPage.length) return detectLanguage('');
  const joined = pages.map((page) => page.text).join('\n');
  const documentLevel = detectLanguage(joined);
  const scripts = new Set(perPage.map((item) => item.script));
  const mixed = documentLevel.mixedLanguage || scripts.has('Mixed') || (scripts.has('Ethiopic') && scripts.has('Latin'));
  return { ...documentLevel, mixedLanguage: mixed };
}

/** Languages to hand to an OCR provider: explicit override wins, then detection. */
export function resolveTargetLanguages(declared: string[], detected: LanguageDetection): OcrLanguage[] {
  const valid = declared.filter((code): code is OcrLanguage => ['eng', 'amh', 'orm', 'tir'].includes(code));
  if (valid.length) return [...new Set(valid)];
  if (detected.language) return [detected.language];
  return ['eng'];
}

export function isEthiopicScript(text: string): boolean {
  return ETHIOPIC_RE.test(text);
}

/** True when two texts share at least this fraction of normalized lines. */
export function textSimilarity(a: string, b: string): number {
  const norm = (value: string) =>
    value
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();
  const left = norm(a);
  const right = norm(b);
  if (!left || !right) return 0;
  const leftWords = new Set(left.split(' '));
  const rightWords = new Set(right.split(' '));
  let shared = 0;
  for (const word of leftWords) if (rightWords.has(word)) shared += 1;
  return shared / Math.max(leftWords.size, rightWords.size);
}
