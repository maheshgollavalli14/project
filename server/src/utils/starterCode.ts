import { normalizeLanguage } from './optimizationLanguages.js';

const normalize = (text?: string | null) =>
  (text || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .trim();

/** True when the code is exactly what the question handed out, so there is nothing to grade. */
export function isUnmodifiedStarter(
  question: { initialCode?: string | null; starterCodes?: unknown },
  language: string | null | undefined,
  code: string | null | undefined
): boolean {
  const submitted = normalize(code);
  if (!submitted) return false;
  if (question.initialCode && submitted === normalize(question.initialCode)) return true;
  const lang = normalizeLanguage(language);
  const starters = question.starterCodes as Record<string, unknown> | null | undefined;
  const starter = lang && starters && typeof starters === 'object' ? starters[lang] : null;
  return typeof starter === 'string' && submitted === normalize(starter);
}
