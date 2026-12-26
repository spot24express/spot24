# RONDA 5.167 · API de consulta pública «productos» para agente de IA

**Fecha:** 2026-12-24 · **Autor:** Z (con aprobación del dueño)
**Alcance:** SOLO ADITIVO. No se tocó el frontend, ni el service worker, ni reglas de
Firestore, ni netlify.toml, ni funciones existentes. Tres archivos nuevos + 1 línea
documental en `.env.example`.

---

## 1 · Qué se construyó

Una **API HTTP de SOLO LECTURA** para que el agente de IA externo (contratado por el
dueño) consulte **disponibilidad y precio** de los productos de la tienda. Los clientes
preguntan al agente «¿tienen X? ¿cuánto cuesta?» y el agente consulta el inventario real.

**URL pública (Netlify, plan gratis — Cloud Functions exige Blaze y NO se usa):**

```
GET https://spot24express.netlify.app/.netlify/functions/productos?q={producto}
GET https://spot24express.netlify.app/.netlify/functions/productos?codigo={code}
GET https://spot24express.netlify.app/.netlify/functions/productos?sku={sku}
GET https://spot24express.netlify.app/.netlify/functions/productos?recurso=catalogo&limite=20&cursor=...
GET https://spot24express.netlify.app/.netlify/functions/productos?recurso=estado
```

**Cabecera obligatoria (la llave NUNCA va en la URL):** `x-api-key: <API_CONSULTA_KEY>`

**Respuesta (200, JSON, `Cache-Control: public, max-age=60`):**

```json
{ "result": {
    "productos": [{
      "codigo": "9091901247", "nombre": "BUJIA PUNTA IRIDIUM DENSO 4TUNNERS/.",
      "marca": "Denso", "categoria": "Autopartes",
      "descripcion": "Aplica a motores 4Tunners. Punta de iridio.",
      "precioUsd": 3.60, "precioBs": 3410.64, "tasaBcv": 947.40,
      "fechaTasa": "2026-12-21", "disponible": true, "stock": 10 }],
    "meta": { "recurso": "buscar", "total": 1, "hayMas": false, "cursor": null,
              "tasaBcv": 947.40, "fechaTasa": "2026-12-21", "ts": 1766550000000 } } }
```

`descripcion` es OPCIONAL en la PWA: los productos sin descripción salen con `""`.
Es el texto que el equipo carga en el panel: ahí viven los «Aplica: Aveo 2006-2012»
de los repuestos — el agente de IA puede citarlo tal cual.

`recurso=producto` añade `variantes: [{sku, nombre, precioUsd, precioBs, disponible, stock}]`.
`recurso=estado` responde `{"result":{"ok":true,"servicio":"spot24-api-consulta",...,"uso":{...}}}`
sin gastar lecturas: es la prueba de conexión/clave del integrador.
Errores: `{ "error": { "code": "...", "message": "..." } }` con 400/401/403/404/429/500.

**Búsqueda:** puerto del motor 5.95 de la tienda — por CÓDIGO (prefijo, sirve códigos de
barras y códigos internos tipo «ES800033») y por NOMBRE/MARCA (ancla + resto de palabras
en código). Máximo 12 resultados por defecto (`limite` hasta 20), solo productos ACTIVOS.

**Parámetros extra:** `limite`, `soloDisponibles=1`, `categoria=<nombre o id>`.

## 2 · Seguridad (decisión del dueño, aprobada 2026-12)

| Capa | Detalle |
|---|---|
| Llave | `x-api-key` → env `API_CONSULTA_KEY` (32 bytes base64url). Comparación timing-safe sobre sha256. **Solo cabecera** (por URL queda en logs). |
| Rate limit | 30 req/min por IP — reutiliza `enforceRateLimit` (6.4, counters/). |
| Presupuesto diario | **40 000 lecturas Firestore/día** pre-cargadas de forma CONSERVADORA por consulta (`counters/apiconsulta_dia_YYYYMMDD`, fecha VE, TTL 48 h). Al agotarse → 429. La tienda SIEMPRE conserva su cupo: el peor caso de la API no puede matar el catálogo. Ajustable con env `API_PRESUPUESTO_LECTURAS`. |
| Lista blanca | Solo salen: codigo, nombre, marca, categoria, descripcion, precioUsd, precioBs, tasaBcv, fechaTasa, disponible, stock, variantes. NUNCA: searchTerms, images, costos, clientes, órdenes, campos internos. |
| Solo lectura | El core no contiene ni una escritura sobre `products/*`. Solo productos activos con variantes activas. |
| Sin App Check | Deliberado: un agente externo no puede pasarlo. La llave + rate limit + presupuesto son la puerta. Documentado aquí como decisión. |
| CORS | `Access-Control-Allow-Origin: *` + preflight OPTIONS (solo lectura; no expone nada que la tienda no muestre a cualquier visitante). |

## 3 · Costo en plan gratuito (catálogo real: 1 255 productos · 766 activos)

- **Netlify:** 1 invocación por consulta. Cupo gratis 125 000/mes → sobra el 97 %.
- **Firestore:** búsqueda típica 15–25 lecturas; página catálogo ≤ 53; pre-carga
  conservadora garantiza el tope. Peor caso teórico: ~1 900 búsquedas/día o
  ~780 páginas/día SIN costo. Cache de instancia: categorías 5 min, tasa BCV 60 s.
- **Escrituras:** 2 por consulta (rate limit + presupuesto) → 20 000/día gratis.

## 4 · Archivos

| Archivo | Rol |
|---|---|
| `functions/src/apiConsulta.ts` | Core agnóstico + repo Firestore (caches) + capa HTTP `handleProductos`. Los helpers puros se prueban sin emulador. |
| `netlify/functions/productos.ts` | Shim público (mismo patrón que los demás fn-*.ts). |
| `functions/src/__tests__/api-consulta.test.ts` | 37 pruebas 100 % node con los productos reales del export (Denso 9091901247, jabón Johnson, Cheese Tris) y tasa 947.40: clave, whitelist, búsqueda por código/nombre, inactivos, agotados, categoría, sku, cursor sin duplicados, presupuesto 429, rate limit, CORS, errores. |
| `.env.example` | Documentación de `API_CONSULTA_KEY` (y `API_PRESUPUESTO_LECTURAS` opcional). |

**Verificación ejecutada:** `functions`: tsc OK + **259 tests** (37 nuevos) ·
raíz: `typecheck` OK · `typecheck:netlify` OK · **507 tests frontend** · `build:only` OK
(PWA 106 entradas). Sin cambios en `index.ts`, `netlify.toml`, reglas ni índices.

**Por qué NO hay onRequest de Cloud Functions:** exige plan Blaze. El shim de Netlify
es el único punto público (modo Lite, como todo el backend en producción).

## 5 · Despliegue (guía del dueño)

1. **Pegar la llave en Netlify:** Netlify → *Site configuration* → *Environment
   variables* → *Add a variable* → Scope: **Functions** (y Builds si se desea) →
   Key: `API_CONSULTA_KEY` → Value: (la llave de 43 caracteres entregada por el asistente)
   → *Create variable*.
2. **Subir el código:** commit + push a `main` (Netlify despliega solo).
3. **Verificar el deploy:** Functions tab → debe aparecer `productos`.
4. **Prueba con la llave (ver sección 6).** Si responde 400 «API_CONSULTA_KEY no
   configurada», faltó el redeploy DESPUÉS de crear la variable.

**Rotación de llave:** generar otra (`node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`),
reemplazar el valor en Netlify → redeploy. Hay un corte de hasta el tiempo del deploy;
si algún día se necesita rotación sin corte, se añade `API_CONSULTA_KEY_OLD` (fase 2).

## 6 · Pruebas con curl (tras el deploy)

```bash
# Prueba de conexión (sin gastar lecturas):
curl -H "x-api-key: $KEY" "https://spot24express.netlify.app/.netlify/functions/productos?recurso=estado"

# Búsqueda como el agente:
curl -H "x-api-key: $KEY" "https://spot24express.netlify.app/.netlify/functions/productos?q=aceite%2020w50"

# Detalle por código de barras:
curl -H "x-api-key: $KEY" "https://spot24express.netlify.app/.netlify/functions/productos?codigo=4801010560500"

# Sin clave → 401 · clave errónea → 403 · ráfaga >30/min → 429
```

## 7 · Pendiente / decisiones futuras

- Claves por agente con contador por llave (fase 2, solo si hay varios integradores).
- Rotación sin corte (`API_CONSULTA_KEY_OLD`).
- El fix de las imágenes azules de imgbb sigue pendiente de aprobación (ronda aparte,
  no fue tocado aquí).
