import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import preact from '@preact/preset-vite';

// Content-Security-Policy added only to the production build (the dev server needs websockets).
// connect-src 'none': the page cannot send data anywhere (no fetch, XHR, WebSocket or beacons).
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' blob: data:",
  // Video previews of the files you choose.
  "media-src 'self' blob:",
  "font-src 'self'",
  "connect-src 'none'",
  "worker-src 'self'",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

function cspPlugin(): Plugin {
  return {
    name: 'lookr-csp',
    apply: 'build',
    transformIndexHtml: {
      // After Vite's own changes, so the hashes match the inline scripts as published (the theme script).
      order: 'post',
      handler(html) {
        const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
          (m) => `'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`,
        );
        const csp = CSP.replace("script-src 'self'", ["script-src 'self'", ...hashes].join(' '));
        return html.replace('<meta charset="UTF-8" />', `<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="${csp}" />`);
      },
    },
  };
}

// The address of the published site, for the link previews of social networks (they need absolute
// URLs). The GitHub Pages workflow sets it; a local build uses relative ones.
function siteUrlPlugin(): Plugin {
  const url = process.env.VITE_SITE_URL ? process.env.VITE_SITE_URL.replace(/\/?$/, '/') : './';
  return {
    name: 'lookr-site-url',
    transformIndexHtml(html) {
      return html.replaceAll('__SITE_URL__', url);
    },
  };
}

// Writes sw.js from src/sw.js with the list of files to keep for offline use (every file of the
// build, examples included) and a version that changes whenever any of them changes.
function serviceWorkerPlugin(): Plugin {
  let publicDir = '';
  return {
    name: 'lookr-sw',
    apply: 'build',
    enforce: 'post',
    configResolved(config) {
      publicDir = config.publicDir;
    },
    generateBundle(_options, bundle) {
      const hash = createHash('sha256');
      const files: string[] = [];
      for (const [name, out] of Object.entries(bundle)) {
        if (name.endsWith('.html')) continue;
        files.push(`./${name}`);
        hash.update(name);
        hash.update(out.type === 'chunk' ? out.code : out.source);
      }
      for (const name of publicDir ? readdirSync(publicDir) : []) {
        files.push(`./${name}`);
        hash.update(name);
        hash.update(readFileSync(join(publicDir, name)));
      }
      files.sort();
      const template = readFileSync(new URL('./src/sw.js', import.meta.url), 'utf8');
      hash.update(template);
      const source = template
        .replace("'__VERSION__'", JSON.stringify(hash.digest('hex').slice(0, 12)))
        .replace('__FILES__', JSON.stringify(files, null, 2));
      this.emitFile({ type: 'asset', fileName: 'sw.js', source });
    },
  };
}

export default defineConfig({
  // Relative paths so the site works on GitHub Pages under any repository name.
  base: './',
  plugins: [preact(), siteUrlPlugin(), cspPlugin(), serviceWorkerPlugin()],
  build: {
    target: 'es2022',
    sourcemap: false,
  },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30000,
  },
});
