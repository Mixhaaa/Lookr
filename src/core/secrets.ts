// Finds credentials and other sensitive data inside metadata text.
// Patterns are bounded to avoid slow backtracking on large workflow JSON.

import type { SecretMatch, SecretType, Severity } from './types';

interface Detector {
  type: SecretType;
  severity: Severity;
  re: RegExp;
  /** Index of the capture group to report (default 0 = whole match). */
  group?: number;
  /** Return false to discard a match (placeholders, false positives). */
  accept?: (m: RegExpExecArray) => boolean;
  mask?: (value: string) => string;
}

const PLACEHOLDER = /^(?:x+|\*+|\.+|your[_-]?(?:api[_-]?)?key|none|null|undefined|test|example|changeme|placeholder)$/i;

function maskMiddle(v: string, keepStart = 4, keepEnd = 3): string {
  if (v.length <= keepStart + keepEnd + 2) return v.slice(0, 2) + '…';
  return `${v.slice(0, keepStart)}…${v.slice(-keepEnd)}`;
}

function maskEmail(v: string): string {
  const at = v.indexOf('@');
  if (at <= 0) return maskMiddle(v);
  return `${v[0]}…${v.slice(at)}`;
}

function maskPath(v: string): string {
  // Keep the structure, hide most of the user name.
  return v.replace(/((?:Users|home|Documents and Settings)[\\/]+)([^\\/]+)/i, (_m, a: string, name: string) => {
    return a + (name.length > 2 ? `${name.slice(0, 2)}…` : name);
  });
}

function hasLettersAndDigits(s: string): boolean {
  return /[A-Za-z]/.test(s) && /\d/.test(s);
}

const DETECTORS: Detector[] = [
  {
    type: 'private-key',
    severity: 'high',
    re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/g,
    mask: (v) => v,
  },
  { type: 'google-api-key', severity: 'high', re: /\bAIza[0-9A-Za-z_\-]{35}(?![0-9A-Za-z_\-])/g },
  {
    type: 'anthropic-key',
    severity: 'high',
    re: /\bsk-ant-[A-Za-z0-9_\-]{20,200}/g,
    mask: (v) => maskMiddle(v, 10, 3),
  },
  {
    type: 'openai-key',
    severity: 'high',
    re: /\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_\-]{20,200}/g,
    accept: (m) => hasLettersAndDigits(m[0].slice(3)),
    mask: (v) => maskMiddle(v, 7, 3),
  },
  { type: 'huggingface-token', severity: 'high', re: /\bhf_[A-Za-z0-9]{30,64}\b/g, mask: (v) => maskMiddle(v, 5, 3) },
  {
    type: 'github-token',
    severity: 'high',
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{40,255})\b/g,
    mask: (v) => maskMiddle(v, 6, 3),
  },
  { type: 'replicate-token', severity: 'high', re: /\br8_[A-Za-z0-9]{30,50}\b/g, mask: (v) => maskMiddle(v, 5, 3) },
  { type: 'aws-key', severity: 'high', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { type: 'slack-token', severity: 'high', re: /\bxox[abposr]-[A-Za-z0-9-]{10,200}/g, mask: (v) => maskMiddle(v, 6, 3) },
  {
    type: 'discord-webhook',
    severity: 'high',
    re: /https?:\/\/(?:canary\.|ptb\.)?discord(?:app)?\.com\/api\/webhooks\/\d{5,30}\/[A-Za-z0-9_\-]{20,120}/g,
    mask: (v) => v.replace(/(webhooks\/\d{3})\d+\/(.{3}).*$/, '$1…/$2…'),
  },
  {
    type: 'telegram-token',
    severity: 'high',
    re: /\b\d{8,10}:AA[A-Za-z0-9_\-]{33}\b/g,
    mask: (v) => maskMiddle(v, 6, 3),
  },
  {
    type: 'jwt',
    severity: 'medium',
    re: /\beyJ[A-Za-z0-9_\-]{10,2000}\.eyJ[A-Za-z0-9_\-]{10,4000}\.[A-Za-z0-9_\-]{10,2000}/g,
    mask: (v) => maskMiddle(v, 6, 3),
  },
  {
    // "api_key": "…", "token": "…" in JSON (e.g. ComfyUI API-format prompts).
    type: 'generic-secret',
    severity: 'medium',
    re: /"([A-Za-z0-9_\-]{0,40}(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|password|passwd|bearer))"\s*:\s*"([^"\\\s]{12,300})"/gi,
    group: 2,
    accept: (m) => !PLACEHOLDER.test(m[2]) && hasLettersAndDigits(m[2]),
    mask: (v) => maskMiddle(v),
  },
  {
    type: 'private-link',
    severity: 'medium',
    re: /https?:\/\/(?:drive|docs)\.google\.com\/[^\s"'<>\\]{5,300}|https?:\/\/(?:www\.)?dropbox\.com\/(?:s|scl)\/[^\s"'<>\\]{5,300}/g,
    mask: (v) => v.replace(/^(https?:\/\/[^/]+\/[^/]*\/?).{4,}$/, '$1…'),
  },
  {
    type: 'home-path',
    severity: 'medium',
    re: /\b[A-Za-z]:(?:\\{1,2}|\/)(?:Users|Documents and Settings)(?:\\{1,2}|\/)[^\\/"'\s<>:*?|]{1,64}|\/(?:Users|home)\/[^/"'\s<>:]{1,64}/g,
    accept: (m) => !/[\\/](?:Shared|Public|Default|All Users|runner|USERNAME|<user>|\$USER|\$\{USER\})$/i.test(m[0]),
    mask: maskPath,
  },
  {
    type: 'private-ip',
    severity: 'low',
    re: /\b(?:10\.(?:\d{1,3}\.){2}\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g,
    mask: (v) => v,
  },
  {
    type: 'email',
    severity: 'low',
    re: /\b[A-Za-z0-9._%+\-]{1,64}@[A-Za-z0-9.\-]{1,190}\.[A-Za-z]{2,24}\b/g,
    accept: (m) => !/@(?:example\.(?:com|org|net)|test\.com|ns\.adobe\.com)$/i.test(m[0]) && !/\.(?:png|jpe?g|webp|gif)$/i.test(m[0]),
    mask: maskEmail,
  },
];

const MAX_SCAN = 8 * 1024 * 1024;

interface Hit {
  d: Detector;
  m: RegExpExecArray;
  value: string;
  start: number;
  end: number;
}

function maskOf(d: Detector, value: string): string {
  return (d.mask ?? ((v: string) => maskMiddle(v)))(value);
}

/** Every match in the text, with its position. Overlaps go to the first (more specific) detector. */
function scan(text: string): Hit[] {
  if (!text || text.length < 6) return [];
  const s = text.length > MAX_SCAN ? text.slice(0, MAX_SCAN) : text;
  const hits: Hit[] = [];
  for (const d of DETECTORS) {
    d.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    let guard = 0;
    while ((m = d.re.exec(s)) && guard++ < 500) {
      if (d.accept && !d.accept(m)) continue;
      const value = m[d.group ?? 0];
      const start = m.index + (d.group ? m[0].indexOf(value) : 0);
      const end = start + value.length;
      if (hits.some((h) => start < h.end && end > h.start)) continue;
      hits.push({ d, m, value, start, end });
    }
  }
  return hits;
}

/** Scans text for sensitive data. Returns each distinct match once. */
export function findSecrets(text: string): SecretMatch[] {
  const out: SecretMatch[] = [];
  const seen = new Set<string>();
  for (const { d, m, value } of scan(text)) {
    const key = `${d.type}:${value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      type: d.type,
      severity: d.severity,
      masked: maskOf(d, value),
      hint: d.type === 'generic-secret' ? m[1] : undefined,
    });
  }
  return out;
}

/**
 * The text with every high or medium severity match replaced by its masked form, so that
 * showing a value on screen (or in a screenshot) does not show the key itself.
 * Emails and private addresses stay readable.
 */
export function maskSecrets(text: string): string {
  const hits = scan(text)
    .filter((h) => h.d.severity !== 'low')
    .sort((a, b) => a.start - b.start);
  if (!hits.length) return text;
  let out = '';
  let at = 0;
  for (const h of hits) {
    out += text.slice(at, h.start) + maskOf(h.d, h.value);
    at = h.end;
  }
  return out + text.slice(at);
}

export function worstSeverity(matches: SecretMatch[]): Severity | undefined {
  if (matches.some((m) => m.severity === 'high')) return 'high';
  if (matches.some((m) => m.severity === 'medium')) return 'medium';
  if (matches.length) return 'low';
  return undefined;
}
