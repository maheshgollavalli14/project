export const SUPPORTED_OPTIMIZATION_LANGUAGES = ['python', 'c', 'cpp', 'java'] as const;
export type SupportedOptimizationLanguage = (typeof SUPPORTED_OPTIMIZATION_LANGUAGES)[number];

export interface OptimizationHintConfig {
  order: number;
  text: string;
  penalty: number;
}

export interface OptimizationEvaluationConfig {
  correctnessWeight?: number; // fraction in (0, 1], default 0.6
  targetRuntimeMs?: number;   // optional reference threshold for optimal performance (normalized)
}

const LANGUAGE_ALIASES: Record<string, SupportedOptimizationLanguage> = {
  python: 'python',
  py: 'python',
  python3: 'python',
  c: 'c',
  cpp: 'cpp',
  'c++': 'cpp',
  java: 'java',
};

export const LANGUAGE_LABELS: Record<SupportedOptimizationLanguage, string> = {
  python: 'Python',
  c: 'C',
  cpp: 'C++',
  java: 'Java',
};

export function normalizeLanguage(raw?: string | null): SupportedOptimizationLanguage | null {
  if (!raw || typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  return LANGUAGE_ALIASES[key] || null;
}

export function parseAllowedLanguages(
  raw?: string | string[] | null,
  fallback: readonly SupportedOptimizationLanguage[] = ['python', 'cpp', 'java']
): SupportedOptimizationLanguage[] {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
    ? raw.split(',')
    : [];

  const seen = new Set<SupportedOptimizationLanguage>();
  const result: SupportedOptimizationLanguage[] = [];
  for (const item of items) {
    const normalized = normalizeLanguage(item);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }

  return result.length > 0 ? result : [...fallback];
}

export function extractStarterCodes(
  starterCodesJson: unknown,
  fallbackInitialCode?: string | null,
  allowedLanguages: readonly SupportedOptimizationLanguage[] = SUPPORTED_OPTIMIZATION_LANGUAGES
): Record<string, string> {
  const map: Record<string, string> = {};
  const rawObj =
    starterCodesJson && typeof starterCodesJson === 'object' && !Array.isArray(starterCodesJson)
      ? (starterCodesJson as Record<string, unknown>)
      : {};

  for (const lang of allowedLanguages) {
    let found: string | null = null;
    for (const [k, v] of Object.entries(rawObj)) {
      if (normalizeLanguage(k) === lang && typeof v === 'string') {
        found = v;
        break;
      }
    }
    if (found !== null) {
      map[lang] = found;
    } else if (typeof fallbackInitialCode === 'string' && fallbackInitialCode.length > 0) {
      map[lang] = fallbackInitialCode;
    }
  }

  return map;
}

export function parseHintsConfig(rawHints: unknown): OptimizationHintConfig[] {
  if (!Array.isArray(rawHints)) return [];

  const seenOrders = new Set<number>();
  const parsed: OptimizationHintConfig[] = [];

  for (let i = 0; i < rawHints.length && parsed.length < 3; i++) {
    const item = rawHints[i] as any;
    if (!item || typeof item !== 'object') continue;
    const text = typeof item.text === 'string' ? item.text.trim() : '';
    if (!text) continue;
    const order = Number.isInteger(item.order) ? Number(item.order) : parsed.length + 1;
    if (order < 1 || order > 3 || seenOrders.has(order)) continue;
    const penaltyRaw = Number(item.penalty);
    const penalty = Number.isFinite(penaltyRaw) && penaltyRaw >= 0 ? Math.round(penaltyRaw) : 0;
    seenOrders.add(order);
    parsed.push({ order, text, penalty });
  }

  return parsed.sort((a, b) => a.order - b.order);
}
