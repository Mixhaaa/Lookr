import { describe, expect, it } from 'vitest';
import { findSecrets, maskSecrets } from '../src/core/secrets';

// All credentials below are fake: right format, made-up content. They are written in two
// pieces so that no line of this file looks like a real key to secret scanners (such as
// GitHub's push protection), while the strings the tests use are complete.
const GOOGLE = 'AIza' + 'SyFAKEkeyForLookrTests0000000000000';
const OPENAI = 'sk-' + 'proj-FAKE1234567890abcdefGHIJKLmnop';
const ANTHROPIC = 'sk-' + 'ant-api03-FAKEx9x9x9x9x9x9x9x9x9x9TESTONLY';
const HF = 'hf' + '_FakeTokenForLookrTests1234567890';
const GITHUB = 'gh' + 'p_FAKE1234567890abcdefghijklmnopqrstuv';
const AWS = 'AK' + 'IAABCDEFGHIJKLMNOP';
const WEBHOOK = 'https://discord.com/api/' + 'webhooks/123456789012345678/FAKEwebhookTokenForLookrTests_abcdef';

function types(text: string): string[] {
  return findSecrets(text).map((m) => m.type);
}

describe('findSecrets', () => {
  it('finds API keys and tokens of the common AI services', () => {
    expect(types(`{"api_key": "${GOOGLE}"}`)).toEqual(['google-api-key']);
    expect(types(`OPENAI_API_KEY=${OPENAI}`)).toEqual(['openai-key']);
    expect(types(`key: ${ANTHROPIC}`)).toEqual(['anthropic-key']);
    expect(types(`token ${HF}`)).toEqual(['huggingface-token']);
    expect(types(`git ${GITHUB}`)).toEqual(['github-token']);
    expect(types(`notify ${WEBHOOK}`)).toEqual(['discord-webhook']);
    expect(types(AWS)).toEqual(['aws-key']);
    expect(types('-----BEGIN OPENSSH PRIVATE KEY-----\nabc')).toEqual(['private-key']);
  });

  it('does not report an Anthropic key twice as an OpenAI key', () => {
    expect(types(ANTHROPIC)).toEqual(['anthropic-key']);
  });

  it('reports a key inside a JSON secret field once, with the specific type', () => {
    const found = findSecrets(`{"inputs": {"api_key": "${GOOGLE}", "prompt": "a cat"}}`);
    expect(found).toHaveLength(1);
    expect(found[0].type).toBe('google-api-key');
  });

  it('finds generic secrets in JSON but ignores placeholders', () => {
    const found = findSecrets('{"auth_token": "Zx81kq0PqLm2Rt7v", "password": "changeme", "api_key": "YOUR_API_KEY"}');
    expect(found.map((m) => [m.type, m.hint])).toEqual([['generic-secret', 'auth_token']]);
  });

  it('finds home folders that reveal a user name', () => {
    expect(types('C:\\Users\\maria\\ComfyUI\\models\\x.safetensors')).toEqual(['home-path']);
    expect(types('C:\\\\Users\\\\maria\\\\ComfyUI')).toEqual(['home-path']);
    expect(types('/Users/pablo/Pictures/out.png')).toEqual(['home-path']);
    expect(types('/home/lucia/stable-diffusion/outputs')).toEqual(['home-path']);
    expect(types('C:\\Users\\Public\\Pictures')).toEqual([]);
  });

  it('finds emails, private IPs and private links, with low or medium severity', () => {
    const found = findSecrets('contact maria@fotos-maria.invalid at 192.168.1.20, https://drive.google.com/file/d/abc123/view');
    expect(found.map((m) => [m.type, m.severity])).toEqual([
      ['private-link', 'medium'],
      ['private-ip', 'low'],
      ['email', 'low'],
    ]);
    expect(types('ns at someone@example.com')).toEqual([]);
  });

  it('never shows the whole secret', () => {
    for (const secret of [GOOGLE, OPENAI, ANTHROPIC, HF, GITHUB, WEBHOOK]) {
      const [m] = findSecrets(`x ${secret} x`);
      expect(m, secret).toBeDefined();
      expect(m.masked.length).toBeLessThan(secret.length);
      expect(m.masked).toContain('…');
      expect(secret.includes(m.masked)).toBe(false);
    }
  });

  it('reports each distinct secret once', () => {
    expect(findSecrets(`${GOOGLE} ${GOOGLE} ${GOOGLE}`)).toHaveLength(1);
  });

  it('ignores ordinary prompts and parameters', () => {
    const params =
      'a portrait of an astronaut cat, studio light\nNegative prompt: blurry\nSteps: 30, Sampler: DPM++ 2M Karras, CFG scale: 7, Seed: 1234567890, Size: 1024x768, Model hash: 31e35c80fc';
    expect(findSecrets(params)).toEqual([]);
    expect(findSecrets('sk-learn and sk-12345678901234567890 are not keys')).toEqual([]);
  });

  it('stays fast on large inputs', () => {
    const big = `${'{"a": "b", "c": [1, 2, 3], "path": "x/y/z"}, '.repeat(60_000)}`;
    const t = performance.now();
    findSecrets(big);
    expect(performance.now() - t).toBeLessThan(2000);
  });
});

describe('maskSecrets', () => {
  it('hides keys, tokens and user names inside a longer text', () => {
    const json = `{"api_key": "${GOOGLE}", "hf": "${HF}", "ckpt": "C:\\\\Users\\\\maria\\\\models\\\\a.safetensors", "url": "${WEBHOOK}"}`;
    const out = maskSecrets(json);
    for (const secret of [GOOGLE, HF, WEBHOOK, 'maria']) expect(out).not.toContain(secret);
    expect(out).toContain('"api_key": "AIza…000"');
    expect(out).toContain('a.safetensors');
    expect(out.startsWith('{"api_key"')).toBe(true);
    expect(out.endsWith('"}')).toBe(true);
  });

  it('leaves emails, private addresses and ordinary text alone', () => {
    const text = 'Contact: maria.lopez@fotos-maria.invalid, NAS at 192.168.1.20. Steps: 30, Seed: 42';
    expect(maskSecrets(text)).toBe(text);
    expect(maskSecrets('')).toBe('');
  });

  it('masks every occurrence, not only the first', () => {
    expect(maskSecrets(`${GOOGLE} and ${GOOGLE}`)).toBe('AIza…000 and AIza…000');
  });
});
