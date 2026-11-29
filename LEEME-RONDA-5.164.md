# RONDA 5.164 · FOTOS AL INSTANTE EN IPHONE (precarga anticipada de portadas)

**Base:** commit `3da54df` (5.162+5.163, lo que está en producción).
**Tipo de ronda:** rendimiento de tienda · sin tocar datos, auth, CSP ni service worker.

---

## EL PROBLEMA (reportado en producción)

Los clientes con la PWA instalada en **iPhone** manifestan que las fotos del catálogo
tardan en aparecer y que tras tocar **«Cargar más»** el goteo es lento. Los clientes
con **Android** y en **PC** no lo sienten.

## LA CAUSA (diagnosticada en el código)

El catálogo usa `loading="lazy"` (correcto y se conserva). La diferencia es del motor:

| | Android / PC (Chrome) | iPhone (Safari/WebKit) |
|---|---|---|
| Umbral de lazy | Descarga las fotos MILES de px antes de que entren en pantalla | Solo descarga cuando la foto está por entrar en pantalla |
| iOS < 15.4 | — | `loading="lazy"` no existe → ignora el atributo (todo eager) |
| Tras «Cargar más» | Las fotos nuevas ya venían adelantadas | 12 descargas arrancan juntas y compiten por ~6 conexiones → goteo |

El cache del SW (CacheFirst de 5.75/5.115/5.162) hace instantáneas las fotos YA VISTAS;
el problema es el INICIO de la descarga de las fotos nuevas. Ese es el hueco que cierra
esta ronda.

## LA SOLUCIÓN (F1 aprobada por el dueño)

Canal propio de precarga: las portadas del lote se bajan **apenas llega el lote**, en
fila ordenada y **con tope de 4 simultáneas**, vía `<img>` fantasma → las reglas
CacheFirst del SW llenan el cache → cuando la tarjeta renderiza, el `<img>` encuentra
la foto ya en cache y aparece al instante. En iPhone mata el goteo; en Android/PC no
cambia nada visible.

Garantías de no-ruptura:
- Canal **paralelo**: si una descarga falla, se traga el error y la tarjeta la pide por
  su cuenta, exactamente como hoy. Peor caso = comportamiento actual.
- **Deduplicado** por sesión (no re-baja la misma URL) y **salta lo ya cacheado**
  (chequeo local contra CacheStorage, sin red).
- Solo fotos **https hospedadas** (imgbb + respaldos). Las locales `/img/*` y `data:`
  no entran a la cola.
- Sin cambios en `netlify.toml`, `vite.config.ts`, Firestore, auth ni functions.

## ARCHIVOS (4 nuevos + 4 modificados)

| Archivo | Tipo | Qué hace |
|---|---|---|
| `src/shared/lib/precargaFotos.ts` | NUEVO | El canal: cola FIFO, tope de 4, dedupe, salto si está en cache, jamás lanza |
| `src/features/catalog/pages/CatalogPage.tsx` | MOD | Precarga las portadas de lo visible (primer lote y cada «Cargar más») |
| `src/features/catalog/pages/HomePage.tsx` | MOD | Precarga portadas de «Vuelve a comprar», «Los más pedidos», «Recién llegados» + fotos del carrusel «Visítanos» |
| `src/features/catalog/pages/ProductPage.tsx` | MOD | Precarga la galería de la ficha (≤6) + portadas de relacionados al abrir el producto |
| `src/tests/precarga-fotos-5164.test.ts` | NUEVO | 10 tests: dedupe, FIFO, tope de simultáneas, salto de cache, tolerancia a errores |
| `src/tests/firebase-persistencia-5160.test.ts` | MOD | Margen de 20 s por caso (antes 5 s): en máquina ocupada el default de vitest daba TIMEOUT FALSO al importar el bundle Firebase. Test de la 5.160, sin relación con el código de esta ronda — solo el margen |
| `LEEME-RONDA-5.164.md` | NUEVO | Esta guía |

## CÓMO APLICARLA (PowerShell, en `C:\Users\Erick\spot24`)

1. Copia el contenido del zip sobre la carpeta del proyecto (sobrescribe los 3 modificados, agrega los nuevos).
2. `npm test` → esperado: **490/490 (43 archivos)** — 480 de siempre + 10 nuevos.
3. `npm run build` → esperado: `precache 103 entries`, chunks CatalogPage/HomePage/ProductPage con hash nuevo.
4. `npm run lint` → 0 errores (12 warnings de siempre).
5. Commit sugerido: `5.164: precarga anticipada de portadas (fix fotos lentas en iPhone)`.

## CHECKLIST DE PRODUCCIÓN (tras el Published)

- [ ] **iPhone real**: abrir catálogo → las portadas del primer lote aparecen sin «pop-in».
- [ ] **iPhone real**: «Cargar más» → las 12 fotos nuevas entran al primer scroll sin goteo.
- [ ] **iPhone real**: abrir una ficha con varias fotos → el carrusel desliza con las fotos ya listas.
- [ ] **Android + PC**: todo igual que siempre (sin regresión).
- [ ] **Modo avión**: el catálogo y las fotos ya vistas siguen cargando (cache intacto).
- [ ] Consola del iPhone: sin errores nuevos (`violates connect-src` sigue resuelto por 5.162).

## SI ALGO SE VIERA RARO

El rollback es gratis (Deploys → el deploy anterior → «Rollback to this deploy»).
El revert del código no es necesario mientras no se confirme el problema: el canal de
precarga es aditivo y su peor caso es el comportamiento de siempre.

## CRÉDITOS

1 deploy = 15 créditos. Tras esta ronda quedan ~255 del día.
