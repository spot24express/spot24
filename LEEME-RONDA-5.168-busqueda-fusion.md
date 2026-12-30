# RONDA 5.168 rev C · Búsqueda fusionada — «Cargar más» que deja perder productos — CORREGIDO

**Fecha:** 2026-12-27 · Rev B: 2026-12-29 · Rev C: 2026-12-31 · Para: Erick (papá) · Editor: Visual Studio Code
**Naturaleza:** FIX de la paginación de la búsqueda en la tienda. NO se tocó el Home,
el listado por categorías, el carrito, el checkout, la API del agente, reglas,
índices ni el service worker. Si algo saliera mal, revertir el commit devuelve
la tienda a como estaba.

> **¿YA COPIASTE LA REV B?** Re-copia del ZIP solo estos **3** archivos (reemplazar):
> 1. `src/features/catalog/lib/busqueda.ts`
> 2. `src/features/catalog/services/catalog.service.ts`
> 3. `src/tests/busqueda-fusion-5168.test.ts`
>
> Después re-corre `npm test` (esperado **507**) y repite la prueba del navegador.

---

## 1 · Qué traía la rev B escondido (y cómo se encontró)

Tus números de la barra fueron la pista exacta: forro **18** (de 20), jabón **14** ✓,
aceite **16** (de 42), can **5** ✓. Con esos números se diagnosticó contra Firestore
REAL (lectura pública de la colección, sin tocar nada):

- El ancla de búsqueda (`searchTerms array-contains`) trae **TAMBIÉN los productos
  INACTIVOS**: «forro» tiene 30 docs con el token (20 activos + 10 inactivos) y
  «aceite» 57 (42 activos + 15 inactivos). El filtro de activos va EN CÓDIGO, después
  del límite de la consulta → **cada página entregaba menos de 12**.
- El cursor saltaba `página + 12` COMPLETO aunque la página entregara menos → los
  productos que quedaban después del hueco se perdían para siempre, y los código
  nuevos que la ventana creciente insertaba en medio de lo ya mostrado salían REPETIDOS.
- Por eso: forro 12 + 6 = **18** (2 perdidos), aceite **16** y luego páginas vacías
  (26 perdidos), jabón 14 ✓ (sin inactivos), can 5 ✓ (una página).
- La API del agente NO tiene este bug (no pagina) — por eso sus curls daban 20.

**El arreglo (rev C), todo en el motor de la tienda:**
1. El cursor ahora avanza SOLO lo mostrado (offset real) — jamás entierra items.
2. El camino de CÓDIGO se consulta SIEMPRE completo (tope fijo 120): la fusión de la
   página 1 es prefijo de la página 2 — cero repetidos entre páginas.
3. El tope del ancla lleva un MARGEN de inactivos (+30): las páginas llegan llenas y
   «Cargar más» converge en pocas páginas (las lecturas reales siguen siendo
   «docs con el token» — el margen nunca lee de más).
4. «Cargar más» solo sigue mientras quede algo por mostrar o la fuente pueda crecer —
   sin páginas vacías infinitas.

Verificado antes de empaquetar: typechecks OK · **524 tests en mi sandbox (507 en tu
repo)** con 5 pruebas nuevas que reproducen TU bug con los datos reales (la canaria
del «18») · simulación con Firestore vivo: **forro 12+8=20 · aceite 12+12+12+6=42 ·
jabón 14 · can 5**.

## 2 · Paso a paso en VS Code

### Paso 1 — Copiar los archivos

1. Descomprime el ZIP.
2. Arrastra la carpeta `src/` a la raíz de tu proyecto (donde está `netlify.toml`).
   VS Code pregunta si desea reemplazar: **Sí, reemplazar todo**.
3. Los 3 archivos reemplazados + el LEEME:

| Archivo del ZIP | Va en | Estado |
|---|---|---|
| `src/features/catalog/lib/busqueda.ts` | igual ruta | REEMPLAZA |
| `src/features/catalog/services/catalog.service.ts` | igual ruta | REEMPLAZA |
| `src/tests/busqueda-fusion-5168.test.ts` | igual ruta | REEMPLAZA |
| `LEEME-RONDA-5.168-busqueda-fusion.md` | raíz del proyecto | REEMPLAZA |

### Paso 2 — Probar TODO antes de subir (tu flujo de siempre)

```bash
# Tests del frontend (esperado: 507 passed — antes 502)
npm test

# Tests del backend: SIN CAMBIOS en esta rev (esperado igual: 276 total)
cd functions
npm test
cd ..

# Typechecks y build
npm run typecheck
npm run typecheck:netlify
npm run build
```

### Paso 3 — Probar en el navegador (netlify dev, 2 terminales)

Terminal 1: `netlify dev`. Terminal 2 (la API NO cambió en esta rev — verificación opcional):

```powershell
$KEY = "ZTWo4CWQt0A4Fqi984FRIHw8LeFYFgGbx-Z5pJvqn2k"
curl.exe -s -H "x-api-key: $KEY" "http://localhost:8888/.netlify/functions/productos?q=forro&limite=20"
curl.exe -s -H "x-api-key: $KEY" "http://localhost:8888/.netlify/functions/productos?q=9091901247"
```

En la TIENDA (`http://localhost:8888`) con la barra de la pantalla principal:

1. **forro** → página 1 con 12 (FORROCRISN, FORROGMC, …) + «Cargar más» → página 2 con
   **8 nuevas** (FORROSINT-6, FORROSINT-7, los 4 SINTGM y los 3 FORRO CUERO al final) →
   **20 de 20, sin repetidos** y el botón desaparece limpio.
2. **aceite** → **42 en 4 páginas** (12 + 12 + 12 + 6) → el total debe terminar en 42.
3. **jabon** → 14 · **can** → 5.
4. Sanity check: entra a una categoría normal y confirma que las páginas y «Cargar más»
   se ven EXACTAMENTE igual que siempre (ese camino no se tocó).

> NOTA: con términos que tienen muchos inactivos mezclados puede llegar una página con
> menos de 12 tarjetas y el botón sigue — es normal (el «Cargar más» trae el resto).
> Lo que NO debe pasar: botón desaparecido con productos faltantes o tarjetas repetidas.

### Paso 4 — Subir el código (el commit de la 5.168 completo, incluida esta rev)

```bash
git add src/features/catalog/lib/busqueda.ts src/features/catalog/services/catalog.service.ts src/tests/busqueda-fusion-5168.test.ts functions/src/apiConsulta.ts functions/src/__tests__/api-consulta.test.ts LEEME-RONDA-5.168-busqueda-fusion.md
git commit -m "5.168: busqueda fusionada codigo+nombre (bug forro: sin resultados ocultos, Cargar mas real)"
git push
```

NO van al commit: `.gitignore`, `LEEME-RESPALDO.txt`, `respaldo-imgbb.mjs` (ronda de
respaldo aparte). Netlify despliega solo; espera el deploy verde (2-4 min).

### Paso 5 — Verificación en producción

Cuando el deploy esté **Published**: teléfono en https://spot24express.netlify.app →
buscar **forro** → 12 + Cargar más → **20/20** → **aceite** → 42 en 4 páginas.

## 3 · Si algo falla

| Síntoma | Causa | Arreglo |
|---|---|---|
| Tests frontend ≠ 507 | El test quedó viejo o falta reemplazar un archivo | Re-copiar el ZIP completo (los 3 archivos) |
| «forro» sigue en 18 | `catalog.service.ts` no se reemplazó | Re-copiar y re-probar (y un hard-refresh: Ctrl+Shift+R) |
| La API devuelve 17 en `q=forro&limite=20` | `apiConsulta.ts` quedó viejo de la rev B | Re-copiar ese archivo del ZIP de la rev B |
| La tienda se ve rara en categorías | NO debería pasar (ese camino no se tocó) | `git revert <commit>` + push, y me avisas |

## 4 · Lo que NO se tocó

Home, categorías, producto, carrito, checkout, promos, service worker, manifest,
reglas e índices de Firestore, `netlify.toml`, funciones Cloud existentes, variables
de entorno y **la API del agente (apiConsulta.ts)**. El fix de imágenes azules de
imgbb sigue pendiente de tu aprobación, como ronda aparte. La lista de duplicados
(`duplicados-spot24.csv`) es limpieza de datos desde tu panel — sin código.
