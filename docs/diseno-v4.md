# Nuevo diseño (v4)

Lookr 0.4.0 cambia de aspecto: más sobrio, al estilo de las apps de Apple, para que no parezca «una app de IA». Lo que hace no cambia: los mismos botones y textos, español e inglés, tema claro y oscuro, y las vistas de móvil, tablet y ordenador.

## Qué cambia

- **Colores.** Los grises neutros de Apple (fondo `#f5f5f7`, texto `#1d1d1f`) y un solo color para actuar: el azul del sistema. En el tema oscuro, fondo negro y tarjetas gris oscuro, como en iOS. Sin degradados ni brillos: el color fuerte queda para lo que importa (datos sensibles en rojo, avisos en naranja, IA en morado).
- **Letra.** La del sistema: San Francisco en Apple, Segoe UI en Windows y Roboto en Android. Los títulos son más grandes y más apretados.
- **Botones en forma de cápsula.** Azul el principal, gris los demás, y enlaces azules para lo secundario («Ver todos los datos», «Vaciar lista»).
- **Listas como en Ajustes.** En el ordenador, los modos son una lista con una marca en el elegido. Los tipos de datos del modo personalizado son una lista agrupada con círculos de selección. «Guardar con nombres neutros» es un interruptor.
- **El ejemplo de la portada.** Se parece al panel de información de una foto en el iPhone: un alfiler rojo como en Mapas y cada dato con su icono de color.
- **Barras de cristal.** La barra de arriba (en el ordenador) y la de abajo (en el móvil) difuminan lo que pasa por debajo.
- **Icono nuevo.** El ojo en un cuadro grafito (blanco en el tema oscuro). Cambia también en la app instalada y en la imagen que se ve al compartir el enlace.

## Antes y después

Capturas de la v3 publicada y de la v4, con el mismo ejemplo.

![Portada en el ordenador, tema claro: antes y después](v4/escritorio-claro-portada.jpg)

![Una foto cargada en el ordenador, tema oscuro: antes y después](v4/escritorio-oscuro-archivo.jpg)

![Portada en el móvil, tema claro: antes y después](v4/movil-claro-portada.jpg)

![Una foto cargada en el móvil, tema oscuro: antes y después](v4/movil-oscuro-archivo.jpg)

## Cómo se comprobó

- Las pruebas en el navegador de siempre, en ordenador y en móvil:
  - ningún fallo de accesibilidad (axe) en tema claro ni oscuro, en la portada y con archivos;
  - sin desplazamiento horizontal;
  - zonas táctiles de 44 px y letra de 12,5 px como mínimo;
  - todo se alcanza con el teclado, con el foco visible;
  - la barra de acción se queda abajo en el móvil.
- Una prueba nueva: las barras fijas difuminan de verdad lo que tienen debajo. El minificador de CSS dejaba solo `-webkit-backdrop-filter`, que Chrome no entiende, así que en la v3 la barra del móvil no se difuminaba fuera de Safari. Ahora se escriben las dos versiones, la estándar al final.
- Una revisión de las capturas a 390, 820 y 1440 px, en claro y en oscuro. Se miraron la portada, varios archivos a la vez, los que solo se pueden revisar, todos los datos abiertos, el modo personalizado y el resultado.

## Para mirar en un teléfono de verdad

- Que la barra de abajo se vea esmerilada al desplazar. En las capturas del navegador de pruebas el difuminado no sale entero.
- El interruptor de nombres neutros y los círculos del modo personalizado, con el dedo.
- El icono al añadir Lookr a la pantalla de inicio, en iPhone y en Android.
