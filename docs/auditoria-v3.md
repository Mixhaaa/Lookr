# Revisión de la versión 2 (v2 → v3)

Revisión de Lookr 0.2.0 tal como está publicado en https://mixhaaa.github.io/Lookr/, hecha el 11 de diciembre de 2026 para decidir qué cambia en la versión 3. La auditoría de diseño anterior está en [auditoria-v2.md](auditoria-v2.md).

## Cómo se revisó

- En un navegador real (Chromium) a 390 px (móvil), 768 px (tablet) y 1440 px (escritorio), en tema claro y oscuro, en español y en inglés.
- Esta vez no solo con los ejemplos de la portada, sino con archivos difíciles:
  - una foto cortada (los primeros 3.000 bytes de una foto con GPS, como la que deja una descarga interrumpida);
  - una nota de voz M4A con autor y ubicación;
  - un archivo vacío y un texto corto;
  - un vídeo de iPhone con datos después del final;
  - canciones MP3, FLAC y WAV con etiquetas, portada y ubicación;
  - una carta de Word, una hoja de Excel y una presentación de PowerPoint con comentarios, cambios controlados, fotos con GPS y rutas del ordenador.
- Mirando también qué anuncia la página a un lector de pantalla y qué pasa al vaciar la lista.

## Lo que ya funcionaba bien

- Las pruebas de la v2 seguían pasando en la web publicada: ningún fallo de axe, sin desplazamiento horizontal, la barra de acción fija en el móvil, zonas táctiles de 44 px y letra de 12,8 px como mínimo.
- Las fotos y los vídeos se limpiaban con la imagen y el sonido idénticos.
- La revisión de los demás archivos encontraba lo importante. En la carta de Word, por ejemplo: el autor, quién comentó, la ruta de la plantilla con el nombre de usuario y el GPS de la foto de dentro.

## Hallazgos, por orden de importancia

### Imprescindible

1. **Una foto cortada parecía limpia.** Con `rota.jpg`, la v2 enseñaba «Sin metadatos», «0 datos» y el botón «Descargar sin cambios», aunque los primeros bytes llevaban la ubicación, la cámara y el autor. Es un falso negativo de privacidad: quien se fía del aviso comparte su ubicación.
   - **Arreglo:** leer los metadatos hasta donde llegue el archivo. Si falta la imagen, el archivo se revisa con todo lo encontrado y se explica que está incompleto; si solo falta el final, se limpia y se avisa.
2. **El audio y los documentos de Office solo se podían revisar.** Lookr encontraba el autor, la ubicación, los comentarios y las rutas de un MP3, un FLAC, un WAV o un documento de Word, Excel o PowerPoint, pero para quitarlos había que buscar otro programa.
   - **Arreglo:** limpiarlos en el navegador, como las fotos y sin volver a codificar: el sonido queda igual byte a byte, y en los documentos solo cambian las partes con metadatos.

### Conviene arreglar

3. **Una nota de voz M4A se trataba como un vídeo.** Salía como «MP4», con una miniatura vacía de cuadros; el resultado decía «Vídeo idéntico: la imagen y el sonido no han cambiado», y con nombres neutros se habría guardado como `video-1.mp4`.
   - **Arreglo:** un MP4 que solo tiene sonido es audio: «M4A», su portada o el icono de audio, «Sonido idéntico», `audio-1.m4a` y el tipo `audio/mp4` al compartir.
4. **Los tamaños usaban punto decimal en español** («2.9 KB»).
   - **Arreglo:** el separador del idioma de la página («2,9 KB» en español, «2.9 KB» en inglés).
5. **Algunos nombres de tipo sonaban raros.** «Texto: Text» quedaba sin traducir, «Correo: Email» repetía lo mismo y un archivo vacío mostraba «Archivo:  · 0 B».
   - **Arreglo:** «Texto», «Correo» y «Archivo vacío».
6. **En un vídeo, el aviso de datos escondidos hablaba de «la imagen»** («El archivo sigue después del final de la imagen»).
   - **Arreglo:** «El archivo sigue después de donde termina su contenido», que vale para cualquier archivo.
7. **«Vaciar lista» no se podía deshacer.** Un toque por error (también en el logo, que vuelve a la portada) borraba todos los archivos.
   - **Arreglo:** un aviso con «Deshacer» durante 10 segundos; los archivos solo se olvidan después.
8. **El lector de pantalla no siempre anunciaba el resultado.** La zona con `role="status"` aparecía a la vez que su texto, y los lectores de pantalla no anuncian de forma fiable una región viva recién creada.
   - **Arreglo:** una región viva fija, oculta a la vista, que dice por ejemplo «foto.jpg está listo: no queda ningún dato personal».

### Detalles

9. **Las fotos HEIC no tienen vista previa en Chrome**, porque Chrome no sabe mostrar ese formato. La tarjeta enseña el icono de imagen y la limpieza funciona igual, así que se deja como está.

## Qué se hace en la v3

- **Los hallazgos 1 a 8.**
- **Audio:** MP3 (ID3v2, ID3v1, APE y Lyrics3), M4A, FLAC (comentarios Vorbis y portadas) y WAV (LIST INFO, bext, iXML, ID3 y XMP). El sonido se copia byte a byte. Las pruebas comprueban con ffmpeg que se oye igual (el MD5 del sonido decodificado coincide) y que no quedan etiquetas.
- **Word, Excel y PowerPoint** (`.docx`, `.xlsx` y `.pptx`, también con macros y las plantillas):
  - Se quitan las propiedades del documento, las propiedades personalizadas, las etiquetas de confidencialidad, la miniatura, las firmas digitales (cualquier cambio las rompería) y las partes que el documento ya no usa, como una foto borrada del texto que seguía dentro del archivo.
  - Los comentarios y los cambios controlados se mantienen, pero firmados por «Author» y sin su fecha. Se quitan también las cuentas de Microsoft de quien comentó.
  - Se quitan la carpeta donde se guardó una hoja de cálculo, «Reservado por», la ruta de la plantilla y la de los archivos enlazados, que se queda solo con el nombre del archivo.
  - Las fotos y los documentos que hay dentro se limpian con las mismas reglas.
  - El texto, las celdas, las diapositivas y las macros no se tocan. Si hay macros, se avisa. Si en el propio contenido hay una clave o una ruta con tu nombre (por ejemplo, en una celda), se enseña aparte, en «En el contenido: limpiar no lo quita».
  - Las pruebas abren cada documento limpio con python-docx, openpyxl y python-pptx, que leen el mismo texto, las mismas celdas y las mismas diapositivas, y LibreOffice dibuja las mismas páginas, píxel a píxel.
- **Textos:** la portada nombra los formatos nuevos, y «Quitar todo», «Miniaturas» y «Técnico» ya no hablan solo de imágenes. Los datos nuevos tienen nombres legibles («Autores de comentarios», «Fechas de cambios», «Reservado por», «Etiqueta de confidencialidad»…).

## Resultado

Los mismos archivos en la v2 publicada y en la v3 compilada, en el escritorio:

| | v2 | v3 |
|---|---|---|
| Foto cortada (`rota.jpg`) | «Sin metadatos», 0 datos, «Descargar sin cambios» | Se revisa: 45 datos, con la ubicación y el autor, y se explica que está incompleta |
| Nota de voz (`nota.m4a`) | «MP4»; «Vídeo idéntico» | «M4A»; «Sonido idéntico» |
| MP3, FLAC y WAV de prueba | Solo revisar | Limpios: 3,9 → 2,1 KB, 13 → 12 KB y 9,4 → 9,3 KB, con el sonido idéntico |
| Word, Excel y PowerPoint de prueba | Solo revisar | Limpios: 97 → 64 KB, 26 → 19 KB y 47 → 38 KB, con el contenido idéntico y ningún dato personal |
| Tamaños en español | «2.9 KB» | «2,9 KB» |
| Texto y archivo vacío | «Texto: Text», «Archivo:  · 0 B» | «Texto», «Archivo vacío» |
| Vaciar la lista | Sin vuelta atrás | «Deshacer» durante 10 s |
| Pruebas automáticas | 337 de la librería y 28 en el navegador | 409 de la librería y 30 en el navegador |

En los documentos, la v3 encuentra muchos más datos que la v2 (181 frente a 33 en la carta de Word) porque cuenta también los de las fotos y del libro de Excel que lleva dentro, que la v2 no abría.

En la revisión final salieron y se arreglaron tres detalles más:

- En Excel, al cambiar el autor de un comentario, si `</author>` iba justo antes de `</authors>` se perdía la etiqueta de cierre. Lookr volvía a leer el archivo sin problema, pero openpyxl no podía abrirlo (y Excel habría pedido repararlo). Lo detectaron las pruebas con openpyxl.
- Una foto girada dentro de un documento hacía que el resultado dijera «Orientación conservada». Ahora solo se dice en fotos y vídeos.
- En la portada, la lista de formatos dejaba «archivo.» sola en la última línea. Ahora se reparte en tres líneas iguales.

## Pendiente de comprobar en un teléfono real

- Compartir audio desde la hoja de compartir de Android e iOS. Chrome para Android no comparte documentos de Office: Lookr los descarga, como ya hacía con los `.mov`.
- Abrir los documentos limpios en Word, Excel y PowerPoint de verdad (las pruebas usan LibreOffice y las librerías de Python).
- El aviso «Deshacer» con el dedo y lo que anuncian TalkBack y VoiceOver.
- La vista previa de una foto HEIC y la portada de un M4A en un iPhone.

## Fuentes

- [ARIA live regions](https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Guides/Live_regions), MDN. La región viva tiene que estar en la página antes de que cambie su contenido.
- [ECMA-376, Office Open XML File Formats](https://ecma-international.org/publications-and-standards/standards/ecma-376/), Ecma International. El formato de Word, Excel y PowerPoint.
- [Remove hidden data and personal information by inspecting documents, presentations, or workbooks](https://support.microsoft.com/en-us/office/remove-hidden-data-and-personal-information-by-inspecting-documents-presentations-or-workbooks-356b7b5d-77af-44fe-a07f-9aa4d085966f), Microsoft. Lo que el Inspector de documento de Office considera información personal.
- [RFC 9639: Free Lossless Audio Codec (FLAC)](https://www.rfc-editor.org/rfc/rfc9639), IETF.
