# Auditoría de diseño y usabilidad (v1 → v2)

Revisión de Lookr 0.1.0 tal como está publicado en https://mixhaaa.github.io/Lookr/, hecha el 10 de diciembre de 2026 para decidir qué cambia en la versión 2.

## Cómo se revisó

- En un navegador real (Chromium) a 375 px (móvil), 768 px (tablet) y 1440 px (escritorio), en tema claro y oscuro.
- En todos los estados: página vacía, tres archivos cargados (foto con GPS, PNG de ComfyUI con claves y WebP con Content Credentials), detalle abierto, modo «Personalizado», resultado después de limpiar y error con un archivo no compatible.
- Solo con el teclado, tabulando desde el principio de la página.
- Con axe-core 4.14 (reglas WCAG 2.0, 2.1 y 2.2 de nivel A y AA, más buenas prácticas), y midiendo el tamaño de las zonas táctiles y de la letra en móvil.
- Comparando con las guías de referencia (WCAG 2.2, Apple, Material, el sistema de diseño del DWP británico para subir archivos y la guía de Chrome sobre selectores de tema) y con otros limpiadores de metadatos que funcionan en el navegador.

## Lo que ya funciona bien

- No hay desplazamiento horizontal en ningún ancho, tampoco con el detalle abierto.
- axe no encuentra problemas de contraste ni en claro ni en oscuro.
- El foco se ve en todos los controles y el orden de tabulación sigue el de la página.
- La zona para elegir archivos se ve sin desplazarse, también en el móvil.
- Hay estados de carga, de error y de resultado. Los ejemplos dejan probar la herramienta sin usar archivos propios.
- Frente a otros limpiadores (que suelen limitarse a «quitar todo» en JPEG, PNG y WebP), Lookr enseña qué revela cada archivo, detecta prompts de IA, claves de API y Content Credentials, y comprueba que la imagen no cambia. La portada, sin embargo, no lo enseña.

## Hallazgos, por orden de importancia

### Imprescindible

1. **En el móvil la portada habla como si fuera un ordenador.** «Arrastra tus imágenes aquí» y «pégalas con Ctrl+V» no sirven en un teléfono, y la acción real («elige archivos») es un enlace en mitad de la frase.
   - **Arreglo:** con pantalla táctil, un botón grande «Elegir archivos» y ninguna mención a arrastrar ni a Ctrl+V. En el ordenador el botón también es la vía principal, y arrastrar y pegar quedan como atajos.
2. **En el iPhone, «descargar» no guarda la foto en Fotos.** La descarga va a la app Archivos, así que para guardar la copia limpia en el carrete o mandarla por WhatsApp hacen falta varios pasos más.
   - **Arreglo:** un botón «Compartir» que abre la hoja de compartir del sistema con los archivos limpios (Guardar imagen, WhatsApp, Telegram…). Con varios archivos los comparte todos a la vez, sin ZIP.
3. **En el móvil la acción principal queda muy abajo.** Con una sola foto, el botón «Limpiar y descargar» empieza a 1.166 px en una pantalla de 812 px. Delante quedan el selector de modo (con una descripción de cinco líneas), el bloque de datos sensibles y dos avisos.
   - **Arreglo:** una barra fija abajo en el móvil con la acción principal, y descripciones de modo de una línea.
4. **Hay zonas táctiles demasiado pequeñas.**
   - Por debajo del mínimo de 24 px de WCAG 2.2 (criterio 2.5.8): los enlaces de la cabecera y del pie (16–22 px de alto), «Ver 7 más» y el enlace al mapa (20 px).
   - Por debajo de lo que recomiendan Apple (44 pt) y Material (48 dp): los botones de ejemplo (32 px) y el de quitar un archivo de la lista (36 px).
   - **Arreglo:** 44 px de mínimo en pantallas táctiles y relleno suficiente en los enlaces.
5. **La letra es demasiado pequeña en el móvil.** Las etiquetas, las píldoras «Se quita», los nombres técnicos y las claves enmascaradas salen a 11,5–12,8 px.
   - **Arreglo:** 12,5–13 px como mínimo.
6. **La página se queda sin título principal al cargar archivos.** El `h1` está en la portada y desaparece con ella (axe: *page-has-heading-one*); quien usa un lector de pantalla pierde la referencia.
   - **Arreglo:** mantener siempre un `h1`, aunque sea oculto a la vista.
7. **Un archivo no compatible es un callejón sin salida.** Solo se lee «Formato no compatible», sin nada que hacer después.
   - **Arreglo (v2):** cualquier archivo se puede revisar (su tipo real, si la extensión engaña, claves y rutas personales en su interior) y se dice con claridad si Lookr lo puede limpiar.

### Conviene arreglar

8. **No se puede elegir entre tema claro y oscuro.** La página solo sigue la preferencia del sistema.
   - **Arreglo:** un selector Automático / Claro / Oscuro en la cabecera. La elección se guarda en el dispositivo y se aplica antes de pintar la página, para que no parpadee. El color de la barra del navegador también cambia con el tema.
9. **La portada parece una plantilla.** Tiene titular, zona para soltar, cuatro tarjetas idénticas con icono y el mensaje de privacidad repetido tres veces (insignia de la cabecera, entradilla y nota final). Nada enseña lo que hace la herramienta.
   - **Arreglo:** una vista previa del producto en la portada: una «radiografía» de una foto con lo que revela.
   - Un «Cómo funciona» en tres pasos en lugar de las cuatro tarjetas.
   - Un único bloque de privacidad con pruebas: no puede conectarse a internet (CSP), funciona sin conexión y el código es abierto.
10. **La entradilla es larga.** Ocupa seis líneas en el móvil.
    - **Arreglo:** dejarla en dos o tres líneas.
11. **Con varios archivos, las tarjetas se hacen muy largas.** Tres archivos ocupan 3.700 px en el móvil por varios motivos:
    - Los avisos informativos se repiten en cada tarjeta.
    - Un correo electrónico (gravedad leve) ocupa un bloque entero.
    - La etiqueta «Datos ocultos» y el aviso «Hay un vídeo escondido» dicen lo mismo.
    - **Arreglo:** el bloque de datos sensibles solo para los graves e importantes; los leves, en el detalle. Los avisos informativos, plegados en «Más información». Texto más compacto.
12. **El resultado asusta y deja a la vista el «antes».** «Quedan 14 datos: Técnico ×14» parece un fallo de limpieza, y los avisos de vídeo y miniaturas siguen visibles después de haberlos quitado.
    - **Arreglo:** decir «No queda ningún dato personal; solo los 14 datos técnicos necesarios para ver la imagen igual» y ocultar los avisos ya resueltos.
13. **En el escritorio hay líneas demasiado largas.** Las descripciones de modo, los avisos y la nota de privacidad llegan a 130–150 caracteres por línea.
    - **Arreglo:** un ancho máximo de unos 70 caracteres.
14. **El foco cambia la forma de los elementos.** La regla `:focus-visible` fija `border-radius: 6px`, así que la zona para soltar y los botones cambian de esquinas al recibir el foco.
    - **Arreglo:** quitar ese `border-radius`; el contorno ya sigue la forma del elemento.
15. **El enlace no tiene vista previa al compartirlo.** Faltan `og:title`, `og:description`, `og:image` y `twitter:card`.
    - **Arreglo:** una imagen social de 1200×630 y esas etiquetas.
16. **La página solo está en español.**
    - **Arreglo:** añadir inglés, con detección del idioma del navegador y un selector.

### Detalles

17. **Cada fila del detalle lleva una píldora roja «Se quita».** Es mucho rojo para lo que es el caso normal.
    - **Arreglo:** un estilo más neutro para «Se quita» y resaltar lo que se mantiene o se añade.
18. **La miniatura de 76 px en el escritorio** hace difícil reconocer la foto.
    - **Arreglo:** 96 px.
19. **Falta un modo «Solo ubicación»** para quien quiere conservar los datos de la cámara (fotógrafos, foros de fotografía).
20. **El color de la barra del navegador y del manifiesto es verde también en tema oscuro.**

## Qué se hace en la v2

- **Todos los puntos de «Imprescindible» y de «Conviene arreglar»:**
  - Botón «Elegir archivos» y textos según el tipo de pantalla.
  - Compartir con la hoja del sistema.
  - Barra de acción fija en el móvil.
  - 44 px en pantallas táctiles y letra de 12,5 px como mínimo.
  - `h1` permanente.
  - Revisión de cualquier archivo.
  - Selector de tema sin parpadeo.
  - Portada con vista previa del producto y «Cómo funciona».
  - Tarjetas compactas.
  - Resultado claro.
  - Ancho de línea limitado.
  - Foco corregido.
  - Etiquetas para redes sociales.
  - Inglés.
- **De los detalles:** píldoras más discretas, miniatura de 96 px, modo «Solo ubicación» y color de la barra del navegador según el tema.
- **Pruebas automáticas en el navegador** (Playwright y axe) en cada cambio: comprueban que no hay desplazamiento horizontal, que no hay fallos de accesibilidad, que el tema y el idioma funcionan y que la página sigue funcionando sin conexión.

## Resultado

Medido sobre la versión 2 compilada, con los mismos archivos y los mismos anchos que la versión publicada:

| | v1 | v2 |
|---|---|---|
| Fallos de axe (portada y archivos cargados, claro y oscuro, móvil y escritorio) | 1 (falta el `h1`) | 0 |
| Desplazamiento horizontal a 375, 768 y 1440 px | No | No |
| Acción principal con una foto, en un móvil de 812 px de alto | A 1.166 px: hay que desplazarse | En la barra fija, siempre a la vista |
| Página con tres archivos (foto con GPS, ComfyUI y C2PA) en el móvil | 3.671 px | 2.782 px (−24 %) |
| Entradilla en el móvil | 6 líneas | 4 líneas |
| Línea de texto más larga en el escritorio | 130–150 caracteres | unos 74 caracteres |
| Zona táctil más pequeña / letra más pequeña en el móvil (sin contar enlaces dentro de una frase) | 22 px / 11,5 px | 44 px / 12,8 px |

Las pruebas en el navegador (`e2e/app.spec.ts`) comprueban en cada cambio las filas de axe, del desplazamiento horizontal, de la barra fija y de las zonas táctiles y la letra.

En la revisión final, al hacer las capturas, salieron y se arreglaron cuatro detalles más:

- En el móvil, los nombres de archivo largos se partían en mitad de la extensión («…102030.j» / «pg»). Ahora se parten después de «_» o «-».
- La línea de datos de cada tarjeta podía separar «66» de «datos». Ahora solo se parte entre un dato y el siguiente.
- Después de limpiar, el botón principal seguía diciendo «Limpiar y compartir». Ahora dice «Compartir» o «Descargar», porque la copia limpia ya está hecha.
- En tema oscuro, la opción elegida del selector de tema era más oscura que las demás y apenas se distinguía. Ahora es más clara.

## Fuentes

- [Understanding SC 2.5.8: Target Size (Minimum)](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html), W3C.
- [Getting to the bottom of minimum WCAG-conformant interactive element size](https://smashingmagazine.com/2024/07/getting-bottom-minimum-wcag-conformant-interactive-element-size/), Smashing Magazine. Resume las medidas de Apple (44 pt) y Material (48 dp).
- [File upload: making it discoverable](https://design-system.dwp.gov.uk/research/file-upload/discoverable), DWP Design System. Arrastrar y soltar como mejora, y el botón siempre visible.
- [File upload](https://design.visa.com/patterns/file-upload), Visa Product Design System. Solo botón en el móvil.
- [Dark mode toggles](https://developer.chrome.com/docs/modern-web-guidance/guides/ui-components/dark-mode-toggle), Chrome for Developers. Tres estados, el del sistema por defecto, y aplicar el tema antes de pintar.
- [prefers-color-scheme: Hello darkness, my old friend](https://web.dev/articles/prefers-color-scheme), web.dev.
- Otros limpiadores revisados: [W3Schools EXIF Remover](https://www.w3schools.com/tools/tool_exif_remover.php), [ByeByeEXIF](https://addons.mozilla.org/addon/byebyeexif/) y [ExifPurge](https://chromewebstore.google.com/detail/exifpurge-drag-drop-metad/cmelainjaglfmoccnchnhpmicgdikkmk).
