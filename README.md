# Lookr

**Mira qué revelan tus imágenes antes de compartirlas.**

Lookr es una página web que inspecciona y limpia los metadatos de tus imágenes (JPEG, PNG y WebP). Te enseña lo que una foto o una imagen generada con IA lleva escondido (dónde se hizo, con qué dispositivo, quién la hizo, el prompt completo, el workflow de ComfyUI… e incluso claves de API) y lo quita **sin volver a comprimir la imagen**.

Todo ocurre en tu navegador: tus imágenes no se suben a ningún sitio.

![Lookr analizando una imagen de ComfyUI que lleva claves de API dentro](docs/screenshot.png)

*[English summary below](#english-summary).*

## Qué hace

- **Inspecciona** cada archivo y agrupa lo que encuentra: ubicación GPS (con enlace al mapa), dispositivo y números de serie, autor y contacto, fechas, programas e historial de edición, títulos y descripciones, ajustes de cámara, miniaturas incrustadas (que pueden mostrar la imagen antes de recortarla) y datos escondidos (por ejemplo, el vídeo de una «foto en movimiento»).
- **Reconoce los datos de IA**: parámetros de Stable Diffusion WebUI (A1111, Forge), prompts y workflows de ComfyUI, metadatos de InvokeAI, Fooocus, SwarmUI, Draw Things, NovelAI y Midjourney, la etiqueta estándar IPTC *Digital Source Type* y las **Content Credentials (C2PA)**: quién las firmó, con qué programa, qué acciones se hicieron y de qué archivos se partió.
- **Encuentra claves y datos sensibles** dentro de los metadatos: claves de API de Google (Gemini), OpenAI, Anthropic, AWS; tokens de Hugging Face, Replicate, GitHub, Slack y Telegram; webhooks de Discord, JWT, claves privadas, contraseñas en workflows, enlaces privados de Drive o Dropbox, rutas con tu nombre de usuario, IPs de tu red y correos. En pantalla se muestran ocultas en parte.
- **Limpia sin perder calidad**: los datos de la imagen se copian byte a byte y solo se reescriben los bloques de metadatos. Las animaciones de PNG (APNG) y WebP se conservan.
- **Comprueba cada archivo limpio**: lo vuelve a analizar y verifica que los datos de la imagen y la orientación son idénticos a los del original.
- **Varios archivos a la vez**, con descarga en un ZIP.
- **Funciona sin conexión** y se puede instalar como app (PWA).

## Modos

| Modo | Quita | Mantiene |
|---|---|---|
| **Privacidad** (recomendado) | Ubicación, dispositivo, autor, fechas, programas, descripciones, miniaturas y datos ocultos | La etiqueta de IA y las Content Credentials que no contienen datos personales |
| **Proteger mi prompt** | Prompt, parámetros y workflow de generación | Todo lo demás, incluida la etiqueta de IA |
| **Quitar todo** | Todo lo que no hace falta para ver la imagen, también la etiqueta de IA y las Content Credentials | Perfil de color y orientación |
| **Personalizado** | Los tipos de datos que elijas | El resto |

Además, cualquier dato que contenga una clave, un token o una ruta con tu nombre de usuario se quita aunque el modo lo mantuviera (en «Personalizado» se puede desactivar).

### Content Credentials y la etiqueta de IA

Las Content Credentials (C2PA) van firmadas, y cualquier cambio en el archivo invalida la firma. Por eso, si hay que cambiar algo más del archivo, Lookr quita también el manifiesto C2PA (que quedaría roto) y, si la imagen estaba marcada como generada con IA, **escribe en su lugar la etiqueta estándar IPTC** (`Iptc4xmpExt:DigitalSourceType`), que no lleva datos personales. Lo mismo hace con las imágenes de Stable Diffusion, ComfyUI y similares: al quitar los parámetros, añade la etiqueta para que se siga sabiendo que son IA. Solo «Quitar todo» elimina también la etiqueta.

## Privacidad

- No hay servidor: la página es estática (GitHub Pages) y todo el análisis ocurre en tu navegador.
- La página lleva una política de seguridad (CSP) con `connect-src 'none'`: **el navegador le impide conectarse a cualquier sitio** (ni `fetch`, ni XHR, ni WebSocket, ni beacons). Puedes comprobarlo en la pestaña Red de las herramientas de desarrollo.
- Sin cuentas, sin cookies, sin analíticas, sin publicidad y sin scripts ni fuentes de terceros.
- El service worker solo guarda una copia de la propia página para que funcione sin conexión. Tus imágenes nunca pasan por él.
- El único enlace externo es «Ver en el mapa» (OpenStreetMap), y solo se abre si lo pulsas.

## Limitaciones

- **No quita marcas de agua invisibles** (Google SynthID, las de OpenAI, Adobe…): están en los propios píxeles, no son metadatos, y Lookr nunca modifica los píxeles. Por lo mismo, los datos que NovelAI esconde en los píxeles se detectan y se avisa de ellos, pero no se quitan.
- Formatos: JPEG, PNG y WebP. No admite HEIC/HEIF, AVIF, GIF, TIFF, RAW ni vídeo.
- Lee las Content Credentials pero **no comprueba su firma**.
- La detección de claves se basa en patrones: puede no encontrar alguna o marcar algo que no lo es.
- Los archivos de más de 200 MB no se procesan.

## Aviso legal

En varios lugares (por ejemplo, la Unión Europea, China o algunos estados de EE. UU.) la ley obliga o va a obligar a marcar el contenido generado con IA, y quitar esa marca para hacer pasar una imagen por real puede ser ilegal. Por eso «Privacidad» y «Proteger mi prompt» mantienen la etiqueta de IA. Usa «Quitar todo» con responsabilidad.

## Desarrollo

Necesitas Node.js 22 o superior. Las pruebas que comparan los resultados con herramientas independientes usan Python 3 con Pillow e ImageMagick; si no están instalados, esas pruebas se saltan.

```bash
npm install
```

```bash
npm run dev
```

```bash
npm test
```

```bash
npm run typecheck
```

```bash
npm run build
```

`npm run preview` sirve la carpeta `dist/` tal como quedará publicada (con la CSP y el service worker).

Las imágenes de prueba de `tests/fixtures/generated/` se regeneran con `npm run fixtures`, que necesita `pip install -r scripts/requirements.txt`. Son imágenes sintéticas con datos inventados: ninguna clave es real.

### Cómo está organizado

- `src/core/`: la librería que lee y reescribe los formatos (JPEG, PNG, WebP, EXIF, XMP, IPTC/Photoshop, C2PA/JUMBF/CBOR) y detecta claves. TypeScript sin dependencias y sin acceso al DOM.
- `src/app/`: la interfaz, hecha con Preact.
- `src/i18n/`: los textos de la interfaz (de momento, en español).
- `src/sw.js`: el service worker; al compilar se completa con la lista de archivos de la web.
- `tests/`: pruebas por cada imagen de ejemplo; propiedades que deben cumplirse en todos los modos (imagen idéntica, no queda nada que el modo debía quitar, limpiar dos veces da lo mismo); archivos truncados o dañados; y comparación de los resultados con Pillow e ImageMagick, para no depender solo del propio código.
- `scripts/`: el generador de las imágenes de prueba y el comprobador con Pillow.

## Publicar en GitHub Pages

1. Sube el repositorio a GitHub, en la rama `main`.
2. En **Settings → Pages**, en *Build and deployment*, elige **Source: GitHub Actions**.
3. Cada push a `main` ejecuta las pruebas y, si pasan, publica la web en `https://<tu-usuario>.github.io/<repositorio>/`.

El flujo `ci.yml` ejecuta también las pruebas en cada pull request, incluidas las comparaciones con Pillow e ImageMagick.

## Licencia

[MIT](LICENSE).

---

## English summary

**Lookr** shows what your images reveal before you share them, and removes it without re-encoding. Everything runs in your browser: it is a static site whose Content Security Policy (`connect-src 'none'`) stops the page from connecting anywhere, and it works offline.

- Inspects JPEG, PNG and WebP files: EXIF (GPS, serial numbers, MakerNote, thumbnails), XMP, IPTC/Photoshop, PNG text chunks, data after the end of the image (motion photos) and C2PA Content Credentials.
- Recognises AI metadata from Stable Diffusion WebUI, ComfyUI, InvokeAI, Fooocus, SwarmUI, Draw Things, NovelAI and Midjourney, the IPTC Digital Source Type label and C2PA manifests.
- Finds secrets that leaked into metadata: Google, OpenAI and Anthropic API keys, Hugging Face tokens, Discord webhooks, file paths that contain your user name, and more.
- Lossless cleaning: image data is copied byte for byte, animations are kept, and every output is re-analysed and checked against the original.
- Modes: *Privacy* (default; keeps the AI label), *Protect my prompt*, *Remove everything* and *Custom*.
- When a file has to change, its C2PA signature no longer holds, so Lookr removes the manifest and writes the standard IPTC AI label instead.
- Batch processing with ZIP download, and an installable PWA.

To develop, run `npm install`, then `npm run dev`, `npm test` or `npm run build`. To deploy, choose "GitHub Actions" as the source in the repository's Pages settings: `deploy.yml` tests and publishes every push to `main`.

The interface is in Spanish for now; its strings live in `src/i18n/`. MIT licensed.
