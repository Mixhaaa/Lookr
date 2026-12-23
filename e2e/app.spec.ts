// Lookr in a real browser, on a computer and on a phone: the home page, the language and the theme,
// cleaning files, sharing them, receiving them from other apps, working offline, and accessibility.

import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { unzipSync } from 'fflate';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const example = (name: string) => fileURLToPath(new URL(`../src/examples/${name}`, import.meta.url));
const fixture = (name: string) => fileURLToPath(new URL(`../tests/fixtures/generated/${name}`, import.meta.url));

function contains(bytes: Uint8Array, text: string): boolean {
  return Buffer.from(bytes).includes(Buffer.from(text));
}

/** No WCAG 2.2 A/AA problems (nor best-practice ones) that axe can find. */
async function expectAccessible(page: Page) {
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice']).analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
}

async function expectNoSidewaysScroll(page: Page) {
  const { scroll, client } = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
  expect(scroll).toBeLessThanOrEqual(client);
}

/** The main action: the card's button on a computer, the bar at the bottom on a phone. */
function mainAction(page: Page, isMobile: boolean, name: string | RegExp) {
  return isMobile ? page.locator('.action-bar').getByRole('button', { name }) : page.locator('.card').first().getByRole('button', { name });
}

async function tryExamplePhoto(page: Page) {
  await page.goto('./');
  await page.getByRole('button', { name: 'Probar con esta foto' }).click();
  await expect(page.locator('.card').first().getByText('Ubicación GPS')).toBeVisible();
}

for (const colorScheme of ['light', 'dark'] as const) {
  test(`home page: accessible and within the screen (${colorScheme})`, async ({ page }) => {
    await page.emulateMedia({ colorScheme });
    await page.goto('./');
    await expect(page.locator('html')).toHaveAttribute('data-theme', colorScheme);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Mira qué revelan tus archivos antes de compartirlos');
    await expectNoSidewaysScroll(page);
    await expectAccessible(page);
  });
}

test('a phone gets a button to choose files, and no talk of dragging or Ctrl+V', async ({ page, isMobile }) => {
  await page.goto('./');
  await expect(page.getByRole('button', { name: 'Elegir archivos' })).toBeVisible();
  await expect(page.getByText(/arrástralos aquí/)).toBeVisible({ visible: !isMobile });
});

test.describe('in English', () => {
  test.use({ locale: 'en-US' });

  test('follows the browser, and the choice is kept', async ({ page }) => {
    await page.goto('./');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expect(page).toHaveTitle(/See what your files reveal/);
    await page.getByLabel('Language').selectOption('es');
    await expect(page.locator('html')).toHaveAttribute('lang', 'es');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(/Mira qué revelan/);
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('lang', 'es');
  });
});

test('the theme: chosen, kept without a flash, or the system’s', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('./');
  await page.getByRole('radio', { name: 'Oscuro' }).check();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#000000');
  // The script in the page's head applies it before anything is painted.
  const painted = page.waitForEvent('domcontentloaded');
  await page.reload({ waitUntil: 'commit' });
  await painted;
  expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
  await page.getByRole('radio', { name: 'Automático' }).check();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});

test('the example photo: cleaned, checked, and nothing personal left', async ({ page, isMobile }) => {
  await tryExamplePhoto(page);
  // The page keeps its main heading for screen readers once the home page is gone.
  await expect(page.getByRole('heading', { level: 1 })).toBeAttached();
  const download = page.waitForEvent('download');
  await mainAction(page, isMobile, 'Limpiar y descargar').click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('IMG_20260501_102030-limpia.jpg');
  const bytes = new Uint8Array(readFileSync(await file.path()));
  for (const secret of ['Canon', 'casa1234', 'María', 'ftypmp42']) expect(contains(bytes, secret), secret).toBe(false);
  const card = page.locator('.card').first();
  await expect(card.getByText(/Imagen idéntica/)).toBeVisible();
  await expect(card.getByText('No queda ningún dato personal.')).toBeVisible();
  // The warnings about what was removed are gone.
  await expect(card.getByText('Hay un vídeo escondido.')).toHaveCount(0);
});

test('neutral names hide the date in the name', async ({ page, isMobile }) => {
  await tryExamplePhoto(page);
  await page.getByRole('checkbox', { name: /nombres neutros/ }).check();
  const download = page.waitForEvent('download');
  await mainAction(page, isMobile, 'Limpiar y descargar').click();
  expect((await download).suggestedFilename()).toBe('foto-1.jpg');
  // The choice is kept on this device.
  await page.reload();
  await page.getByRole('button', { name: 'Probar con esta foto' }).click();
  await expect(page.getByRole('checkbox', { name: /nombres neutros/ })).toBeChecked();
});

for (const colorScheme of ['light', 'dark'] as const) {
  test(`the workspace, cleaned and with the details open: accessible and within the screen (${colorScheme})`, async ({ page, isMobile }) => {
    await page.emulateMedia({ colorScheme });
    await tryExamplePhoto(page);
    await page.getByRole('button', { name: 'Ver todos los datos' }).click();
    await expect(page.getByRole('heading', { name: 'Datos personales' })).toBeVisible();
    await page.getByRole('radio', { name: 'Personalizado' }).check({ force: true });
    await expectNoSidewaysScroll(page);
    await expectAccessible(page);
    const download = page.waitForEvent('download');
    await mainAction(page, isMobile, 'Limpiar y descargar').click();
    await download;
    await expect(page.locator('.card').first().getByText(/Imagen idéntica/)).toBeVisible();
    await expectNoSidewaysScroll(page);
    await expectAccessible(page);
  });
}

test('several files: the ones Lookr cleans go in one ZIP, the others are inspected', async ({ page }) => {
  await page.goto('./');
  await page
    .locator('input[type=file]')
    .first()
    .setInputFiles([example('camera.jpg'), example('ai-comfyui.png'), example('informe.pdf'), fixture('other/protected.pdf'), fixture('other/letter.odt')]);
  await expect(page.locator('.card')).toHaveCount(5);
  await expect(page.locator('.card.reading')).toHaveCount(0);
  // An encrypted PDF cannot be cleaned: it is inspected, and the card says why.
  const locked = page.locator('.card.inspect');
  await expect(locked).toHaveCount(1);
  await expect(locked).toContainText('protected.pdf');
  await expect(locked.getByText('Solo revisar')).toBeVisible();
  await expect(locked.getByText(/Está cifrado/)).toHaveCount(1);
  await expect(locked.getByText(/Cómo limpiarlo/)).toBeVisible();
  const pdf = page.locator('.card', { hasText: 'informe.pdf' });
  await expect(pdf.getByText('Autor', { exact: true }).first()).toBeVisible();
  const download = page.waitForEvent('download');
  const letter = page.locator('.card', { hasText: 'letter.odt' });
  await letter.getByRole('button', { name: 'Ver todos los datos' }).click();
  await expect(letter.getByText('Impresora', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Limpiar 4 y descargar ZIP' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('archivos-limpios.zip');
  const files = unzipSync(new Uint8Array(readFileSync(await file.path())));
  expect(Object.keys(files).sort()).toEqual(['ai-comfyui-limpia.png', 'camera-limpia.jpg', 'informe-limpia.pdf', 'letter-limpia.odt']);
  // The clean letter is still an OpenDocument package: its mimetype first, and no signature.
  const odt = unzipSync(files['letter-limpia.odt']);
  expect(Object.keys(odt)[0]).toBe('mimetype');
  expect(Object.keys(odt)).not.toContain('META-INF/documentsignatures.xml');
  expect(contains(files['camera-limpia.jpg'], 'Canon')).toBe(false);
  expect(contains(files['ai-comfyui-limpia.png'], 'AIza')).toBe(false);
  for (const secret of ['Canon', 'Old Producer', 'Juan P', 'MARIA-PC']) expect(contains(files['informe-limpia.pdf'], secret), secret).toBe(false);
  await expect(pdf.getByText(/Contenido idéntico/)).toBeVisible();
  await expect(letter.getByText(/Contenido idéntico/)).toBeVisible();
  await expectAccessible(page);
});

test('a PDF with Content Credentials: they are shown, removed, and the AI label is written in their place', async ({ page, isMobile }) => {
  await page.goto('./');
  await page.locator('input[type=file]').first().setInputFiles([fixture('other/c2pa.pdf')]);
  const card = page.locator('.card').first();
  await expect(card.getByText('Content Credentials', { exact: true })).toBeVisible();
  await expect(card.getByText('Hecha con IA', { exact: true })).toBeVisible();
  await card.getByRole('button', { name: 'Ver todos los datos' }).click();
  await expect(card.getByText('Lookr Test Docs Inc.')).toBeVisible();
  await expect(card.getByText('folleto-exposicion.pdf')).toBeVisible();
  const download = page.waitForEvent('download');
  await mainAction(page, isMobile, 'Limpiar y descargar').click();
  const file = await download;
  expect(file.suggestedFilename()).toBe('c2pa-limpia.pdf');
  const bytes = new Uint8Array(readFileSync(await file.path()));
  for (const secret of ['C2PA_Manifest', 'application#2Fc2pa', 'Content Credentials', 'María']) expect(contains(bytes, secret), secret).toBe(false);
  await expect(card.getByText(/Contenido idéntico/)).toBeVisible();
  await expect(card.getByText('Se ha escrito la etiqueta estándar «Generada con IA» para que el archivo siga declarando su origen.')).toBeVisible();
  await expectAccessible(page);
});

test('a song and a spreadsheet are cleaned; a path written in a cell is shown, and kept', async ({ page }) => {
  await page.goto('./');
  await page.locator('input[type=file]').first().setInputFiles([fixture('other/accounts.xlsx'), fixture('other/song.mp3')]);
  await expect(page.locator('.card')).toHaveCount(2);
  await expect(page.locator('.card.reading')).toHaveCount(0);
  await expect(page.locator('.card.inspect')).toHaveCount(0);
  const sheet = page.locator('.card', { hasText: 'accounts.xlsx' });
  await expect(sheet.getByText('Autor', { exact: true })).toBeVisible();
  const kept = sheet.locator('.section.secrets', { hasText: 'En el contenido: limpiar no lo quita' });
  await expect(kept).toContainText('xl/worksheets/sheet2.xml');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Limpiar 2 y descargar ZIP' }).click();
  const files = unzipSync(new Uint8Array(readFileSync(await (await download).path())));
  expect(Object.keys(files).sort()).toEqual(['accounts-limpia.xlsx', 'song-limpia.mp3']);
  const parts = unzipSync(files['accounts-limpia.xlsx']);
  for (const [name, bytes] of Object.entries(parts)) for (const secret of ['María', 'maria.lopez', 'absPath']) expect(contains(bytes, secret), `${secret} in ${name}`).toBe(false);
  for (const secret of ['Grabaciones', 'Lavf']) expect(contains(files['song-limpia.mp3'], secret), secret).toBe(false);
  await expect(sheet.getByText(/Contenido idéntico/)).toBeVisible();
  // A rotated photo inside the workbook is no reason to talk about orientation.
  await expect(sheet.getByText('Orientación conservada.')).toHaveCount(0);
  await expect(page.locator('.card', { hasText: 'song.mp3' }).getByText(/Sonido idéntico/)).toBeVisible();
  // What is written in the cells is still there, and the card still says so.
  await expect(kept).toBeVisible();
  await expectAccessible(page);
});

test.describe('sharing (phone)', () => {
  test.skip(({ isMobile }) => !isMobile, 'the share sheet is the main action on touch screens');

  test('the share sheet gets the clean file', async ({ page }) => {
    await page.addInitScript(() => {
      navigator.canShare = () => true;
      navigator.share = async (data?: ShareData) => {
        (window as unknown as { shared: string[] }).shared = (data?.files ?? []).map((f) => `${f.name} ${f.type}`);
      };
    });
    await tryExamplePhoto(page);
    const bar = page.locator('.action-bar');
    await bar.getByRole('button', { name: 'Limpiar y compartir' }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { shared?: string[] }).shared)).toEqual(['IMG_20260501_102030-limpia.jpg image/jpeg']);
    // The clean copy is made: the bar now only shares it again.
    await expect(bar.getByRole('button', { name: 'Compartir', exact: true })).toBeVisible();
  });

  test('a file the share sheet does not take is downloaded instead', async ({ page }) => {
    await page.addInitScript(() => {
      // Shares the browser's test picture only, like Android with a type it does not share.
      navigator.canShare = (data?: ShareData) => (data?.files ?? []).every((f) => f.name === 'x.jpg');
      navigator.share = async () => {
        throw new Error('should not be called');
      };
    });
    await tryExamplePhoto(page);
    const download = page.waitForEvent('download');
    await page.locator('.action-bar').getByRole('button', { name: 'Limpiar y compartir' }).click();
    expect((await download).suggestedFilename()).toBe('IMG_20260501_102030-limpia.jpg');
  });
});

test.describe('installed app', () => {
  test.skip(({ isMobile }) => isMobile, 'the service worker is the same on every screen');

  test('files shared from another app arrive in the list', async ({ page, context, baseURL }) => {
    await page.goto('./');
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
    // What Android does when a file is shared to the installed app (the manifest's share_target).
    const sender = await context.newPage();
    await sender.setContent(`<form method="post" enctype="multipart/form-data" action="${baseURL}share-target"><input type="file" name="files" multiple /></form>`);
    await sender.locator('input').setInputFiles([example('camera.jpg'), example('informe.pdf')]);
    await sender.evaluate(() => document.forms[0].submit());
    await expect(sender.locator('.card')).toHaveCount(2);
    await expect(sender.locator('.card').first()).toContainText('camera.jpg');
    await expect(sender).toHaveURL(baseURL!);
    expect(await sender.evaluate(() => caches.has('lookr-inbox'))).toBe(false);
  });

  test('works offline once opened', async ({ page, context }) => {
    await page.goto('./');
    await page.evaluate(() => navigator.serviceWorker.ready.then(() => undefined));
    await context.setOffline(true);
    await page.reload();
    await page.getByRole('button', { name: 'Probar con esta foto' }).click();
    await expect(page.locator('.card').first().getByText('Ubicación GPS')).toBeVisible();
  });
});

test.describe('touch screens', () => {
  test.skip(({ isMobile }) => !isMobile, 'sizes for fingers');

  for (const state of ['home', 'workspace'] as const) {
    test(`targets of 44 px and text of 12.5 px at least (${state})`, async ({ page }) => {
      if (state === 'home') await page.goto('./');
      else {
        await tryExamplePhoto(page);
        await page.getByRole('button', { name: 'Ver todos los datos' }).click();
      }
      const problems = await page.evaluate(() => {
        const out: string[] = [];
        const visible = (el: Element) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden' && !el.closest('.sr-only');
        };
        for (const el of document.querySelectorAll('button, a[href], select, summary, label.seg, .theme-switch label, .lang-switch')) {
          if (!visible(el)) continue;
          // A link inside a sentence is exempt (WCAG 2.5.8): its size is the text's.
          if (el.matches('a') && getComputedStyle(el).display === 'inline') continue;
          const r = el.getBoundingClientRect();
          if (r.height < 44 || r.width < 44) out.push(`target ${Math.round(r.width)}×${Math.round(r.height)}: ${el.textContent?.trim().slice(0, 30) || el.getAttribute('aria-label')}`);
        }
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          const el = walker.currentNode.parentElement!;
          if (!walker.currentNode.textContent?.trim() || !visible(el)) continue;
          const size = parseFloat(getComputedStyle(el).fontSize);
          if (size < 12.5) out.push(`text ${size}px: ${walker.currentNode.textContent.trim().slice(0, 30)}`);
        }
        return out;
      });
      expect(problems).toEqual([]);
    });
  }

  test('the main action stays at the bottom of the screen', async ({ page }) => {
    await tryExamplePhoto(page);
    const bar = page.locator('.action-bar');
    await expect(bar).toBeInViewport();
    await page.mouse.wheel(0, 2000);
    await expect(bar.getByRole('button', { name: 'Limpiar y descargar' })).toBeInViewport();
    // With one file, the bar does what the card's own button would: no second button.
    await expect(page.locator('.card .main-action')).toBeHidden();
  });
});

// The bars are frosted glass: what scrolls under them is blurred, not shown through.
test('the bars that stay on screen blur what is under them', async ({ page, isMobile }) => {
  await tryExamplePhoto(page);
  const bar = page.locator(isMobile ? '.action-bar' : '.top');
  expect(await bar.evaluate((el) => getComputedStyle(el).backdropFilter)).toContain('blur(20px)');
});

test('the keyboard reaches everything, with a visible focus', async ({ page, isMobile }) => {
  test.skip(isMobile, 'no keyboard');
  await page.goto('./');
  const choose = page.getByRole('button', { name: 'Elegir archivos' });
  for (let i = 0; i < 8 && !(await choose.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press('Tab');
  await expect(choose).toBeFocused();
  expect(await choose.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe('solid');
});
