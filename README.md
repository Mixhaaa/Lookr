# Lookr

**Mira qué revelan tus archivos antes de compartirlos.**

Lookr es una página web que revisa y limpia los metadatos de tus fotos, vídeos, audios, PDF y documentos (JPEG, PNG, WebP, GIF, SVG, HEIC, AVIF, MP4, MOV, MP3, M4A, FLAC, WAV, PDF, Word, Excel, PowerPoint y LibreOffice). Te enseña lo que un archivo lleva escondido (dónde se hizo, con qué dispositivo, quién lo hizo y quién comentó, el prompt completo de una imagen de IA, el workflow de ComfyUI… e incluso claves de API) y lo quita **sin volver a comprimir la imagen ni el sonido, y sin tocar el contenido de los documentos**. De cualquier otro archivo (ZIP, Office antiguo, TIFF…) te dice qué es de verdad y qué revela, y cómo limpiarlo.

Todo ocurre en tu navegador: tus archivos no se suben a ningún sitio. Está en español y en inglés, con tema claro y oscuro.

![Portada de Lookr: una foto de ejemplo con lo que revela (ubicación, cámara, autor, un comentario con una contraseña y un vídeo escondido)](docs/screenshot.png)

<p align="center">
  <img src="docs/mobile-keys.png" width="300" alt="Lookr en el móvil: una imagen de ComfyUI con cinco datos sensibles en sus metadatos, entre ellos claves de API">
  &nbsp;
  <img src="docs/mobile-clean.png" width="300" alt="Lookr en el móvil, en tema oscuro: la foto ya limpia, lista para compartir">
</p>

*[English summary below](#english-summary).*

## Qué hace

- **Inspecciona** cada archivo y agrupa lo que encuentra: ubicación GPS (con enlace al mapa), dispositivo y números de serie, autor y contacto, fechas, programas e historial de edición, títulos y descripciones, ajustes de cámara, miniaturas incrustadas (que pueden mostrar la imagen antes de recortarla) y datos escondidos (por ejemplo, el vídeo de una «foto en movimiento»). Avisa también si el nombre del archivo revela la fecha.
- **Reconoce los datos de IA**: parámetros de Stable Diffusion WebUI (A1111, Forge), prompts y workflows de ComfyUI, metadatos de InvokeAI, Fooocus, SwarmUI, Draw Things, NovelAI y Midjourney, la etiqueta estándar IPTC *Digital Source Type* y las **Content Credentials (C2PA)**: quién las firmó, con qué programa, qué acciones se hicieron y de qué archivos se partió.
- **Encuentra claves y datos sensibles** dentro de los metadatos: claves de API de Google (Gemini), OpenAI, Anthropic, AWS; tokens de Hugging Face, Replicate, GitHub, Slack y Telegram; webhooks de Discord, JWT, claves privadas, contraseñas en workflows, enlaces privados de Drive o Dropbox, rutas con tu nombre de usuario, IPs de tu red y correos. En pantalla se muestran ocultas en parte.
- **Limpia sin perder calidad**: los datos de la imagen y del sonido se copian byte a byte y solo se reescriben los bloques de metadatos. Las animaciones de GIF, PNG (APNG) y WebP se conservan. Los vídeos se leen por partes, así que no hace falta que quepan en memoria.
- **Audio**: en MP3, M4A, FLAC y WAV quita las etiquetas (título, artista, álbum, comentarios, ubicación, programa de grabación, portada) en todos sus formatos (ID3v1 y v2, APE, Lyrics3, Vorbis, LIST INFO, bext, iXML, XMP…).
- **Word, Excel y PowerPoint** (`.docx`, `.xlsx`, `.pptx`, también con macros y las plantillas): quita las propiedades del documento (autor, empresa, fechas, tiempo de edición, plantilla, propiedades personalizadas, etiquetas de confidencialidad), quién escribió cada comentario y cada cambio controlado y cuándo (los comentarios y los cambios se mantienen, firmados por «Author»), las cuentas de Microsoft, la carpeta donde se guardó una hoja de cálculo, las rutas de tu ordenador en plantillas y archivos enlazados, la miniatura, las partes que ya no se usan (por ejemplo, una foto borrada del texto que sigue dentro del archivo) y los metadatos de las fotos y documentos que lleva dentro. El texto, las celdas, las diapositivas y las macros no se tocan. Si en el propio contenido hay una clave o una ruta con tu nombre, te lo enseña aparte, porque limpiar los metadatos no lo quita.
- **LibreOffice y OpenDocument** (`.odt`, `.ods`, `.odp` y sus plantillas): lo mismo que en Word, Excel y PowerPoint. Quita las propiedades (autor, quién lo guardó por última vez e imprimió, fechas, tiempo de edición, veces que se guardó, programa, plantilla, propiedades personalizadas), los autores y fechas de comentarios y cambios controlados (se mantienen, firmados por «Author»), el nombre de la impresora, la miniatura, las firmas digitales, las imágenes que ya no se usan y los metadatos de las fotos de dentro, también los de los gráficos y objetos incrustados.
- **PDF**: quita las propiedades (autor, programa, fechas, título…) y el XMP del documento, de las páginas y de las imágenes; las versiones anteriores que quedan guardadas dentro del archivo cuando se edita y se guarda encima; las miniaturas de las páginas; los datos privados de los programas (PieceInfo); los objetos que ya no se usan; quién escribió cada comentario y cuándo (los comentarios se mantienen, firmados por «Author»); las fechas de los adjuntos y los metadatos de las fotos que lleva dentro, GPS incluido. También las **Content Credentials (C2PA)**, que en un PDF van como un archivo adjunto especial: las enseña igual que en una foto y, al quitarlas, no deja ni el manifiesto ni lo que apunta a él (la lista de archivos asociados, el árbol de adjuntos o el icono escondido en la página), ni las que una versión anterior dejó dentro del archivo. Las páginas, el texto, los enlaces, los formularios, los marcadores y los demás adjuntos no cambian, y se comprueba. Los PDF cifrados o firmados solo se revisan (también sus Content Credentials): limpiarlos rompería la contraseña o la firma.
- **Comprueba cada archivo limpio**: lo vuelve a analizar y verifica que la imagen, el sonido, el contenido y la orientación son idénticos a los del original.
- **Archivos cortados**: si una foto llegó a medias, enseña lo que lleva (el GPS suele estar al principio) en lugar de darla por limpia.
- **Revisa cualquier otro archivo**, solo para leer: su tipo real (aunque la extensión engañe, o sea un programa disfrazado), autor, empresa, programas, fechas y comentarios de documentos de Office antiguos y de los PDF cifrados o firmados, macros, etiquetas y ubicación de otros audios y vídeos, el contenido de ZIP, TAR y GZIP (nombres, fechas, propietario, datos de macOS), y claves o rutas con tu nombre dentro del contenido (por ejemplo, en un `.env`). Explica cómo limpiarlo con el programa adecuado.
- **Nombres neutros**: si lo eliges, las copias limpias se guardan como `foto-1.jpg`, `video-1.mp4`, `audio-1.mp3`, `documento-1.docx`… en lugar de `IMG_20260501_102030.jpg`, que revela cuándo se hizo.
- **Compartir en el móvil**: el botón principal abre la hoja de compartir del sistema (Guardar imagen, WhatsApp, Telegram…) con la copia limpia. En el ordenador, la descarga.
- **Varios archivos a la vez**: se comparten todos juntos o se descargan en un ZIP (sin comprimir otra vez y con la misma fecha, 1 de enero de 1980, en todos: no dice nada de ti). Vaciar la lista se puede deshacer durante unos segundos.
- **Funciona sin conexión** y se puede instalar como app (PWA). En Android, una vez instalada, aparece en el menú «Compartir» de las demás apps.

## Modos

| Modo | Quita | Mantiene |
|---|---|---|
| **Privacidad** (recomendado) | Ubicación, dispositivo, autor, fechas, programas, descripciones, miniaturas y datos ocultos | La etiqueta de IA y las Content Credentials que no contienen datos personales |
| **Solo ubicación** | La ubicación (GPS, ciudad, país) | La cámara, los ajustes, las fechas y el autor (útil para fotógrafos) |
| **Proteger mi prompt** | Prompt, parámetros y workflow de generación | Todo lo demás, incluida la etiqueta de IA |
| **Quitar todo** | Todo lo que no hace falta para ver, oír o abrir el archivo igual, también la etiqueta de IA y las Content Credentials | Lo técnico: perfil de color, orientación, formato del sonido, idioma del documento… |
| **Personalizado** | Los tipos de datos que elijas | El resto |

Además, cualquier dato que contenga una clave, un token o una ruta con tu nombre de usuario se quita aunque el modo lo mantuviera (en «Personalizado» se puede desactivar).

### Content Credentials y la etiqueta de IA

Las Content Credentials (C2PA) van firmadas, y cualquier cambio en el archivo invalida la firma. Por eso, si hay que cambiar algo más del archivo, Lookr quita también el manifiesto C2PA (que quedaría roto) y, si el archivo estaba marcado como generado con IA, **escribe en su lugar la etiqueta estándar IPTC** (`Iptc4xmpExt:DigitalSourceType`), que no lleva datos personales. En los PDF la escribe en el XMP del documento, y si no tiene, le añade uno solo con la etiqueta. Lo mismo hace con las imágenes de Stable Diffusion, ComfyUI y similares: al quitar los parámetros, añade la etiqueta para que se siga sabiendo que son IA. Solo «Quitar todo» elimina también la etiqueta.

## Privacidad

- No hay servidor: la página es estática (GitHub Pages) y todo el análisis ocurre en tu navegador.
- La página lleva una política de seguridad (CSP) con `connect-src 'none'`: **el navegador le impide conectarse a cualquier sitio** (ni `fetch`, ni XHR, ni WebSocket, ni beacons). Puedes comprobarlo en la pestaña Red de las herramientas de desarrollo.
- Sin cuentas, sin cookies, sin analíticas, sin publicidad y sin scripts ni fuentes de terceros.
- El service worker guarda una copia de la propia página para que funcione sin conexión. Tus archivos solo pasan por él cuando los compartes con Lookr desde otra app (Android): los deja en el almacenamiento del propio sitio, en tu dispositivo, hasta que la página los recoge y los borra.
- Lo único que se guarda en el dispositivo son tus elecciones (tema, idioma, modo y nombres neutros).
- El único enlace externo es «Ver en el mapa» (OpenStreetMap), y solo se abre si lo pulsas.

## Limitaciones

- **No quita marcas de agua invisibles** (Google SynthID, las de OpenAI, Adobe…): están en los propios píxeles, no son metadatos, y Lookr nunca modifica los píxeles. Por lo mismo, los datos que NovelAI esconde en los píxeles se detectan y se avisa de ellos, pero no se quitan.
- Limpia JPEG, PNG, WebP, GIF, SVG, HEIC/HEIF, AVIF, MP4, MOV, MP3, M4A, FLAC, WAV, PDF, los documentos de Word, Excel y PowerPoint en formato moderno (`.docx`, `.xlsx`, `.pptx` y sus variantes con macros y plantillas) y los de LibreOffice (`.odt`, `.ods`, `.odp` y sus plantillas). Los demás archivos solo se revisan:
  - **Office antiguo** (`.doc`, `.xls`, `.ppt`) y `.xlsb`: el autor también está dentro del contenido binario, así que una limpieza a medias daría una falsa seguridad. Guárdalos como `.docx`, `.xlsx` o `.pptx`.
  - **TIFF y RAW**: se comparten poco tal cual; expórtalos a JPEG.
  - **OGG/Opus y MKV/WebM**: suelen llevar solo el programa y la fecha, y limpiarlos exige reescribir sus índices.
  - **Dibujos de LibreOffice** (`.odg`), EPUB, ZIP y correos.
  - **PDF cifrados o firmados**: limpiarlos rompería la contraseña o la firma.
- En los documentos **no cambia el contenido**: si un párrafo, una celda o una diapositiva lleva tu nombre, una ruta o una clave, sigue ahí (Lookr lo enseña para que lo borres tú). Lo mismo en los PDF: el texto de las páginas y de los comentarios no cambia. Las macros se mantienen, con un aviso. Las firmas digitales de Word, Excel, PowerPoint y LibreOffice se quitan, porque cualquier cambio las rompería.
- Una foto cortada antes de llegar a la imagen solo se revisa.
- Lee las Content Credentials pero **no comprueba su firma**.
- La detección de claves se basa en patrones: puede no encontrar alguna o marcar algo que no lo es.
- Las imágenes de más de 200 MB solo se revisan; los vídeos se limpian tengan el tamaño que tengan.
- Compartir depende del navegador: si no acepta un tipo de archivo (en Android, Chrome no comparte por ejemplo los vídeos `.mov`), Lookr lo descarga.

## Aviso legal

En varios lugares (por ejemplo, la Unión Europea, China o algunos estados de EE. UU.) la ley obliga o va a obligar a marcar el contenido generado con IA, y quitar esa marca para hacer pasar una imagen por real puede ser ilegal. Por eso «Privacidad» y «Proteger mi prompt» mantienen la etiqueta de IA. Usa «Quitar todo» con responsabilidad.

## Desarrollo

Necesitas Node.js 22 o superior. Las pruebas que comparan los resultados con herramientas independientes usan Python 3 con Pillow, python-docx, openpyxl, python-pptx, pypdf y pdfminer.six (`pip install -r scripts/requirements.txt`), ImageMagick, ffmpeg, poppler (pdftoppm, pdftotext, pdfimages…) y, para comparar cómo se ven los documentos, LibreOffice; si no están instalados, esas pruebas se saltan.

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

Las pruebas en el navegador (Playwright con Chromium, como ordenador y como móvil) compilan la web y comprueban la accesibilidad con axe en tema claro y oscuro, que no haya desplazamiento horizontal, el tamaño de las zonas táctiles y de la letra, que las barras fijas difuminen lo que pasa por debajo, el tema y el idioma, limpiar, compartir, el ZIP, los archivos compartidos desde otra app y el uso sin conexión:

```bash
npx playwright install chromium
```

```bash
npm run e2e
```

Los archivos de prueba de `tests/fixtures/generated/` y los ejemplos de la portada (`src/examples/`) se regeneran con `npm run fixtures`, que necesita `pip install -r scripts/requirements.txt`, ffmpeg y LibreOffice (`npm run fixtures -- pdf` o `npm run fixtures -- odf` regeneran solo los PDF o los documentos de LibreOffice). Son archivos sintéticos con datos inventados (la foto de ejemplo es un dibujo hecho por el propio script): ninguna clave es real.

### Cómo está organizado

- `src/core/`: la librería que lee y reescribe los formatos (JPEG, PNG, WebP, GIF, SVG, HEIF/AVIF, MP4/MOV/M4A, MP3, FLAC, WAV, PDF, Word, Excel, PowerPoint y OpenDocument, EXIF, XMP, IPTC/Photoshop, C2PA/JUMBF/CBOR), revisa los demás archivos (Office antiguo, otros audios, Matroska, ZIP, TAR, GZIP, correo…) y detecta claves. TypeScript sin acceso al DOM; su única dependencia es fflate, para comprimir y descomprimir.
- `src/app/`: la interfaz, hecha con Preact.
- `src/i18n/`: los textos de la interfaz, en español (`es.ts`) e inglés (`en.ts`). Para añadir un idioma, copia uno, traduce los valores y añádelo en `index.ts`.
- `src/sw.js`: el service worker; al compilar se completa con la lista de archivos de la web.
- `tests/`: pruebas por cada archivo de ejemplo; propiedades que deben cumplirse en todos los modos (imagen idéntica, no queda nada que el modo debía quitar, limpiar dos veces da lo mismo); archivos truncados o dañados; y comparación de los resultados con Pillow, ImageMagick, ffmpeg (el sonido decodificado), python-docx, openpyxl, python-pptx, LibreOffice (las páginas dibujadas), poppler, pypdf y pdfminer (las páginas, el texto, las imágenes y los adjuntos de los PDF), para no depender solo del propio código.
- `e2e/`: las pruebas en el navegador.
- `scripts/`: el generador de los archivos de prueba y los comprobadores con Pillow y ffmpeg.
- `docs/`: la revisión de cada versión ([v2](docs/auditoria-v2.md), [v3](docs/auditoria-v3.md)) y el [diseño de la v4](docs/diseno-v4.md), con capturas de antes y después.

## Publicar en GitHub Pages

1. Sube el repositorio a GitHub, en la rama `main`.
2. En **Settings → Pages**, en *Build and deployment*, elige **Source: GitHub Actions**.
3. Cada push a `main` ejecuta las pruebas (también las del navegador) y, si pasan, publica la web en `https://<tu-usuario>.github.io/<repositorio>/`.

El flujo `ci.yml` ejecuta también las pruebas en cada pull request, incluidas las comparaciones con Pillow, ImageMagick y ffmpeg y las pruebas en el navegador.

## Licencia

[MIT](LICENSE).

---

## English summary

**Lookr** shows what your files reveal before you share them, and removes it from photos, videos, audio, PDFs and Office and LibreOffice documents without re-encoding. Everything runs in your browser: it is a static site whose Content Security Policy (`connect-src 'none'`) stops the page from connecting anywhere, and it works offline. The interface is in Spanish and English, with light and dark themes.

- Cleans JPEG, PNG, WebP, GIF, SVG, HEIC/HEIF, AVIF, MP4 and MOV: EXIF (GPS, serial numbers, MakerNote, thumbnails), XMP, IPTC/Photoshop, PNG text chunks, QuickTime/MP4 metadata, data after the end of the image (motion photos) and C2PA Content Credentials.
- Cleans MP3, M4A, FLAC and WAV tags (ID3v1/v2, APE, Lyrics3, Vorbis comments, LIST INFO, bext, iXML, XMP, cover art) with the sound left byte for byte the same.
- Cleans Word, Excel and PowerPoint files (`.docx`, `.xlsx`, `.pptx`, macro-enabled files and templates): document properties, comment and tracked-change authors and dates (kept as "Author"), Microsoft accounts, the folder a workbook was saved in, local paths in templates and links, thumbnails, sensitivity labels, parts no longer used and the metadata of the pictures inside. Text, cells, slides and macros are not touched; secrets written in the content itself are shown separately, because cleaning does not remove them.
- Cleans LibreOffice/OpenDocument files (`.odt`, `.ods`, `.odp` and templates) the same way: properties, comment and tracked-change authors and dates, the printer name, thumbnails, signatures, unused pictures and the metadata of the pictures, charts and objects inside.
- Cleans PDFs: document, page and image metadata (Info and XMP), earlier versions kept inside after incremental saves, page thumbnails, private application data (PieceInfo), unused objects, comment authors and dates (kept as "Author"), attachment dates and the metadata of the photos inside, GPS included. C2PA Content Credentials, which a PDF carries as a special attachment, are shown as in a photo and removed with everything that points to them (the associated files, the attachment tree, the hidden icon on the page), along with those an earlier save left in the file. Pages, text, links, forms, bookmarks and other attachments stay the same, and that is checked. Encrypted or signed PDFs are only inspected (their Content Credentials too).
- Inspects any other file, read only: its real type (even with a misleading extension), document metadata (legacy Office, encrypted or signed PDFs), macros, other audio and video tags, archive contents and secrets inside the content, with advice on how to clean it. A photo cut short is inspected instead of being called clean.
- Recognises AI metadata from Stable Diffusion WebUI, ComfyUI, InvokeAI, Fooocus, SwarmUI, Draw Things, NovelAI and Midjourney, the IPTC Digital Source Type label and C2PA manifests.
- Finds secrets that leaked into metadata: Google, OpenAI and Anthropic API keys, Hugging Face tokens, Discord webhooks, file paths that contain your user name, and more.
- Lossless cleaning: image and sound data are copied byte for byte, animations are kept, and every output is re-analysed and checked against the original.
- Modes: *Privacy* (default; keeps the AI label), *Location only*, *Protect my prompt*, *Remove everything* and *Custom*. Optional neutral file names (`photo-1.jpg`, `audio-1.mp3`, `document-1.docx`).
- When a file has to change, its C2PA signature no longer holds, so Lookr removes the manifest and writes the standard IPTC AI label instead (in a PDF, in the document's XMP, which it adds if there is none).
- On phones the main button opens the share sheet; batches are shared together or downloaded as a ZIP. Installable PWA that, on Android, receives files shared from other apps.

To develop, run `npm install`, then `npm run dev`, `npm test`, `npm run e2e` (browser tests; run `npx playwright install chromium` first) or `npm run build`. To deploy, choose "GitHub Actions" as the source in the repository's Pages settings: `deploy.yml` tests and publishes every push to `main`.

The interface strings live in `src/i18n/` (`es.ts`, `en.ts`). MIT licensed.
