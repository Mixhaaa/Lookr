// Recognizes metadata written by AI image generators.

import type { AiSignal } from './types';

export const IPTC_DST_PREFIX = 'http://cv.iptc.org/newscodes/digitalsourcetype/';

/**
 * IPTC digital source types that say the content was generated or changed by an algorithm.
 * Ordered from the most to the least AI-specific: when several apply, the first one is kept as the label.
 */
export const SYNTHETIC_SOURCE_TYPES = [
  'trainedAlgorithmicMedia',
  'compositeWithTrainedAlgorithmicMedia',
  'compositeSynthetic',
  'algorithmicMedia',
  'algorithmicallyEnhanced',
];

/** The ones that mean generative AI (a model trained on sampled data). */
const TRAINED_SOURCE_TYPES = ['trainedAlgorithmicMedia', 'compositeWithTrainedAlgorithmicMedia'];

export const CAPTURE_SOURCE_TYPES = ['digitalCapture', 'computationalCapture', 'compositeCapture'];

/** Returns the term (e.g. `trainedAlgorithmicMedia`) of an IPTC digital source type URI. */
export function sourceTypeTerm(uri: string): string {
  const v = uri.trim();
  const i = v.lastIndexOf('/');
  return i >= 0 ? v.slice(i + 1) : v;
}

/** Generated or changed by an algorithm (AI or not): worth keeping as a label. */
export function isSyntheticSourceType(uri: string | undefined): boolean {
  return !!uri && SYNTHETIC_SOURCE_TYPES.includes(sourceTypeTerm(uri));
}

/** Generated (fully or partly) with generative AI. */
export function isAiSourceType(uri: string | undefined): boolean {
  return !!uri && TRAINED_SOURCE_TYPES.includes(sourceTypeTerm(uri));
}

export function isCaptureSourceType(uri: string | undefined): boolean {
  return !!uri && CAPTURE_SOURCE_TYPES.includes(sourceTypeTerm(uri));
}

export function normalizeSourceType(uri: string): string {
  const term = sourceTypeTerm(uri);
  return IPTC_DST_PREFIX + term;
}

/** Picks the most AI-specific synthetic source type among several. */
export function strongestSourceType(values: Array<string | undefined>): string | undefined {
  let best: string | undefined;
  let bestRank = Infinity;
  for (const v of values) {
    if (!v) continue;
    const rank = SYNTHETIC_SOURCE_TYPES.indexOf(sourceTypeTerm(v));
    if (rank >= 0 && rank < bestRank) {
      bestRank = rank;
      best = normalizeSourceType(v);
    }
  }
  return best;
}

const TRAINED = IPTC_DST_PREFIX + 'trainedAlgorithmicMedia';

function tryJson(text: string): unknown {
  const t = text.trim();
  if (!(t.startsWith('{') || t.startsWith('['))) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

function isComfyPrompt(json: unknown): boolean {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return false;
  const values = Object.values(json as Record<string, unknown>);
  return values.some((v) => !!v && typeof v === 'object' && 'class_type' in (v as object));
}

function isComfyWorkflow(json: unknown): boolean {
  return !!json && typeof json === 'object' && 'nodes' in (json as object) && 'links' in (json as object);
}

const A1111_RE = /(?:^|\n)Steps: \d+,.*(?:Sampler|CFG scale|Seed):/s;
const MIDJOURNEY_RE = /(?:Job ID:\s*[0-9a-f-]{36}|\s--(?:ar|v|niji|stylize|chaos|weird|sref|cref|style|q|s|p)\s+[\w.:]+)/i;

/**
 * Looks at a text value (PNG text chunk, EXIF comment, XMP description…) and says whether it
 * holds AI generation data. `key` is the PNG keyword or the metadata property name.
 */
export function detectGenerationText(key: string, text: string): AiSignal | undefined {
  const k = key.toLowerCase();
  const t = text.slice(0, 200_000);
  if (k === 'parameters' || A1111_RE.test(t) || /(?:^|\n)Negative prompt: /.test(t)) {
    const json = tryJson(t) as Record<string, unknown> | undefined;
    if (json && typeof json === 'object' && 'sui_image_params' in json) return { source: 'params', tool: 'SwarmUI', digitalSourceType: TRAINED };
    if (/Fooocus/i.test(t)) return { source: 'params', tool: 'Fooocus', digitalSourceType: TRAINED };
    if (k === 'parameters' || A1111_RE.test(t)) {
      const tool = /Version: f\d/.test(t) ? 'Stable Diffusion WebUI Forge' : 'Stable Diffusion WebUI';
      return { source: 'params', tool, digitalSourceType: TRAINED };
    }
    return { source: 'params', tool: 'Stable Diffusion', digitalSourceType: TRAINED };
  }
  if (k === 'prompt' || k === 'workflow') {
    const json = tryJson(t);
    if (isComfyPrompt(json) || isComfyWorkflow(json)) return { source: 'params', tool: 'ComfyUI', digitalSourceType: TRAINED };
    if (k === 'prompt' && t.trim()) return { source: 'params', digitalSourceType: TRAINED };
  }
  if (k.startsWith('invokeai') || k === 'sd-metadata' || k === 'dream') return { source: 'params', tool: 'InvokeAI', digitalSourceType: TRAINED };
  if (k === 'fooocus_scheme') return { source: 'params', tool: 'Fooocus', digitalSourceType: TRAINED };
  if (k === 'comment' || k === 'description' || k === 'usercomment' || k === 'imagedescription' || k.endsWith(':description') || k.endsWith(':usercomment')) {
    const json = tryJson(t) as Record<string, unknown> | undefined;
    // Draw Things writes {"c": prompt, "uc": negative, "sampler", "seed"…}; NovelAI {"prompt", "uc", "steps"…}.
    if (json && typeof json === 'object' && 'c' in json && ('sampler' in json || 'seed' in json)) {
      return { source: 'params', tool: 'Draw Things', digitalSourceType: TRAINED };
    }
    if (json && typeof json === 'object' && ('steps' in json || 'sampler' in json) && ('prompt' in json || 'uc' in json || 'seed' in json)) {
      return { source: 'params', tool: /novelai/i.test(t) || 'uc' in json ? 'NovelAI' : undefined, digitalSourceType: TRAINED };
    }
    if (MIDJOURNEY_RE.test(t)) return { source: 'description', tool: 'Midjourney', digitalSourceType: TRAINED };
    if (A1111_RE.test(t)) return { source: 'params', tool: 'Stable Diffusion', digitalSourceType: TRAINED };
  }
  if ((k === 'software' || k === 'source') && /novelai/i.test(t)) return { source: 'software', tool: 'NovelAI', digitalSourceType: TRAINED };
  return undefined;
}

const TOOL_PATTERNS: Array<[RegExp, string]> = [
  [/midjourney/i, 'Midjourney'],
  [/dall[·\-\s]?e/i, 'DALL·E'],
  [/chatgpt|gpt-image|gpt-4o/i, 'ChatGPT'],
  [/\bopenai\b/i, 'OpenAI'],
  [/firefly/i, 'Adobe Firefly'],
  [/stable[\s-]?diffusion|\bsdxl\b|automatic1111/i, 'Stable Diffusion'],
  [/comfyui/i, 'ComfyUI'],
  [/novelai/i, 'NovelAI'],
  [/invokeai/i, 'InvokeAI'],
  [/fooocus/i, 'Fooocus'],
  [/leonardo\.?ai/i, 'Leonardo.Ai'],
  [/ideogram/i, 'Ideogram'],
  [/google imagen|\bimagen \d/i, 'Google Imagen'],
  [/gemini|nano[\s-]?banana/i, 'Google Gemini'],
  [/black forest labs|\bflux\.\d|\bflux[\s-](?:pro|dev|schnell|kontext)/i, 'FLUX'],
  [/bing image creator|microsoft designer|copilot/i, 'Microsoft Copilot'],
  [/draw things/i, 'Draw Things'],
  [/dreamina|jimeng/i, 'Dreamina'],
  [/runway(?:ml)?\b/i, 'Runway'],
  [/\bkrea\b/i, 'Krea'],
  [/recraft/i, 'Recraft'],
  [/grok/i, 'Grok'],
  [/image playground/i, 'Apple Image Playground'],
  [/\bsora\b/i, 'Sora'],
  [/\bveo\b/i, 'Google Veo'],
  // Music and voices.
  [/\bsuno\b/i, 'Suno'],
  [/\budio\b/i, 'Udio'],
  [/eleven\s?labs/i, 'ElevenLabs'],
  [/stable audio/i, 'Stable Audio'],
  [/musicgen|audiocraft/i, 'MusicGen'],
];

/** Recognizes AI tools in a software / generator name. */
export function detectAiTool(text: string): string | undefined {
  for (const [re, name] of TOOL_PATTERNS) if (re.test(text)) return name;
  return undefined;
}
