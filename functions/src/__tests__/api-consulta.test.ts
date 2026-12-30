/**
 * SPOT 24 · QA ronda 5.167 — API de consulta pública «productos».
 *
 * Pruebas 100% node (patrón de la suite: sin emulador, sin red):
 *  · Doble del RepoConsulta con los PRODUCTOS REALES del export de producción
 *    (prod-products.json: bujía Denso 9091901247, jabón Johnson, Cheese Tris…)
 *    y la tasa BCV real del panel (947.40 · 2026-12-21).
 *  · Se prueba la RUTA HTTP COMPLETA (handleProductos): CORS → clave → rate
 *    limit → presupuesto → core → JSON, exactamente lo que vivirá el agente.
 *  · La inyección de deps (repo/clave/presupuesto/limitarIp) es lo que hace
 *    posible probar sin Firestore ni Netlify.
 */
import { describe, expect, it } from 'vitest';
import { HttpsError } from 'firebase-functions/v2/https';
import {
  anclaDe,
  categoriaCoincide,
  clampLimiteBusqueda,
  clampLimiteCatalogo,
  codificarCursor,
  coreApiConsulta,
  decodificarCursor,
  decidirPresupuesto,
  estimarLecturas,
  fusionarPorId,
  handleProductos,
  pasaTodosLosTokens,
  parsearParams,
  proyectarProducto,
  terminosDeCodigo,
  verificarClave,
  type DocProductoApi,
  type DocVarianteApi,
  type RepoConsulta,
} from '../apiConsulta';

/* ─────────────── Datos reales del export de producción ─────────────── */

const TASA = { usdToVes: 947.4, fechaValor: '2026-12-21' };
const CLAVE = 'CLAVE-DE-PRUEBA-43-caracteres-base64url-1234567890';

function producto(id: string, over: Partial<DocProductoApi>): DocProductoApi {
  return {
    id,
    code: '',
    name: '',
    brand: '',
    categoryId: '',
    basePriceUsd: 0,
    stockTotal: 0,
    active: true,
    searchTerms: [],
    slug: '',
    createdAt: 0,
    ...over,
  };
}

const DENSO = producto('P1', {
  code: '9091901247',
  name: 'BUJIA PUNTA IRIDIUM DENSO 4TUNNERS/.',
  brand: 'Denso',
  categoryId: 'cat-autopartes',
  basePriceUsd: 3.6,
  stockTotal: 10,
  searchTerms: ['bujia', 'punta', 'iridium', 'denso', '4tunners'],
  slug: 'bujia-punta-iridium-denso-4tunners',
  createdAt: 1000,
  descripcion: 'Bujía de punta de iridio. Aplica a motores 4Tunners (dato de prueba).',
});
const JABON = producto('P2', {
  code: '4801010560500',
  name: 'JABON JOHNSON BABY REGULAR 75G.',
  brand: 'Unilever',
  categoryId: 'cat-cuidado',
  basePriceUsd: 2.1,
  stockTotal: 8,
  searchTerms: ['jabon', 'johnson', 'baby', 'regular', '75g'],
  slug: 'jabon-johnson-baby-regular',
  createdAt: 900,
});
const TRIS = producto('P3', {
  code: '7591206000381',
  name: 'CHEESE TRIS 150G',
  brand: 'PEPSICO',
  categoryId: 'cat-snacks',
  basePriceUsd: 2.24,
  stockTotal: 21,
  searchTerms: ['cheese', 'tris', '150g'],
  slug: 'cheese-tris-150g',
  createdAt: 800,
});
const FILTRO_INACTIVO = producto('P4', {
  code: 'X25682',
  name: 'FILTRO DE AIRE MAX FIESTA/1994-2000.',
  brand: 'MAX',
  categoryId: 'cat-autopartes',
  basePriceUsd: 5,
  stockTotal: 4,
  active: false,
  searchTerms: ['filtro', 'aire', 'max'],
  slug: 'filtro-aire-max',
  createdAt: 700,
});
const CORREA_AGOTADA = producto('P5', {
  code: 'JK61032AB',
  name: 'CORREA UNICA EXPLORER 2006 A 2010.',
  brand: 'NTYOKOMOTO',
  categoryId: 'cat-autopartes',
  basePriceUsd: 16.37,
  stockTotal: 0,
  searchTerms: ['correa', 'unica', 'explorer'],
  slug: 'correa-unica-explorer',
  createdAt: 600,
});

const PRODUCTOS = [DENSO, JABON, TRIS, FILTRO_INACTIVO, CORREA_AGOTADA];

/* Escenario 5.168 (bug «forro» de producción): un producto cuyo CÓDIGO
 * empieza por el término buscado y otro que SOLO casa por nombre. */
const FORRO_COD = producto('F1', {
  code: 'FORROSINT',
  name: 'FORRO VOLANTE SINTETICO NEGRO',
  brand: 'GM',
  categoryId: 'cat-autopartes',
  basePriceUsd: 7.5,
  stockTotal: 4,
  searchTerms: ['forro', 'volante', 'sintetico', 'negro'],
  slug: 'forro-volante-sintetico-negro',
  createdAt: 2000,
});
const FORRO_NOMBRE = producto('F2', {
  code: 'FCUERO03',
  name: 'FORRO CUERO NEGRO COSTURA ROJA',
  brand: 'GM',
  categoryId: 'cat-autopartes',
  basePriceUsd: 16.5,
  stockTotal: 2,
  searchTerms: ['forro', 'cuero', 'negro', 'costura', 'roja'],
  slug: 'forro-cuero-negro-costura-roja',
  createdAt: 1500,
});

const VARIANTES: Record<string, DocVarianteApi[]> = {
  P1: [{ id: 'V1', sku: '9091901247', name: 'BUJIA PUNTA IRIDIUM DENSO', priceUsd: 3.6, stock: 10, active: true }],
  P2: [{ id: 'V2', sku: '4801010560500', name: 'JABON JOHNSON BABY', priceUsd: 2.1, stock: 8, active: true }],
  P3: [{ id: 'V3', sku: '7591206000381', name: 'CHEESE TRIS', priceUsd: 2.24, stock: 21, active: true }],
  P5: [{ id: 'V5', sku: 'JK61032AB', name: 'CORREA UNICA', priceUsd: 16.37, stock: 0, active: true }],
};

const CATEGORIAS = new Map([
  ['cat-autopartes', 'Autopartes'],
  ['cat-cuidado', 'Cuidado Personal'],
  ['cat-snacks', 'Snacks'],
]);

/** Doble del repo: mismas reglas de lectura que el repo real de Firestore. */
function repoFalso(presupuestoInicial = 40_000): RepoConsulta & { restante: () => number } {
  let restante = presupuestoInicial;
  const orden = () =>
    PRODUCTOS.filter((d) => d.active).sort((a, b) =>
      b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1),
    );
  return {
    async buscarPorPrefijoCodigo(prefijo, tope) {
      return PRODUCTOS.filter((d) => (d.code ?? '').startsWith(prefijo)).slice(0, tope);
    },
    async buscarPorAncla(ancla, tope) {
      return PRODUCTOS.filter((d) => d.searchTerms.includes(ancla)).slice(0, tope);
    },
    async paginaCatalogo(tope, cursor) {
      const lista = orden();
      let desde = 0;
      if (cursor) {
        const idx = lista.findIndex((d) => d.id === cursor.id);
        desde = idx >= 0 ? idx + 1 : lista.findIndex((d) => d.createdAt < cursor.createdAt);
        if (desde < 0) desde = lista.length;
      }
      const docs = lista.slice(desde, desde + tope + 1);
      const hayMas = docs.length > tope;
      return { docs: docs.slice(0, tope), hayMas };
    },
    async variantesDe(productId) {
      return VARIANTES[productId] ?? [];
    },
    async variantePorSku(sku) {
      for (const [pid, vars] of Object.entries(VARIANTES)) {
        const v = vars.find((x) => x.sku === sku);
        const p = PRODUCTOS.find((d) => d.id === pid);
        if (v && p && p.active) return { variante: v, producto: p };
      }
      return null;
    },
    async categorias() {
      return CATEGORIAS;
    },
    async tasaBcv() {
      return TASA;
    },
    async consumirPresupuesto(estimacion) {
      const ok = restante >= estimacion;
      if (ok) restante -= estimacion;
      return { ok, restante: Math.max(0, restante) };
    },
    restante: () => restante,
  };
}

const PETICION = (url: string, headers: Record<string, string> = {}) =>
  new Request(`http://localhost/.netlify/functions/productos${url}`, { headers });

const DEPS = (repo: RepoConsulta, over: Record<string, unknown> = {}) => ({
  repo,
  clave: CLAVE,
  limitarIp: async () => {},
  ...over,
});

/* ────────────────────── Unidades puras ────────────────────── */

describe('llave (verificarClave)', () => {
  it('acepta la clave correcta', () => {
    expect(verificarClave(CLAVE, CLAVE)).toBe(true);
  });
  it('rechaza clave incorrecta, vacía o sin configuración', () => {
    expect(verificarClave('otra-clave', CLAVE)).toBe(false);
    expect(verificarClave(null, CLAVE)).toBe(false);
    expect(verificarClave(CLAVE, undefined)).toBe(false);
    expect(verificarClave('', CLAVE)).toBe(false);
  });
  it('rechaza un prefijo de la clave (comparación exacta, no parcial)', () => {
    expect(verificarClave(CLAVE.slice(0, 20), CLAVE)).toBe(false);
  });
});

describe('ayudantes de búsqueda (puerto 5.95)', () => {
  it('ancla: la palabra más larga manda; null si ninguna llega a 3 letras', () => {
    expect(anclaDe('terminal aveo')).toBe('terminal');
    expect(anclaDe('jabon johnson baby')).toBe('johnson');
    expect(anclaDe('ab cd')).toBeNull();
  });
  it('términos de código: tal cual + pelado', () => {
    expect(terminosDeCodigo('es-800033')).toEqual(['ES-800033', 'ES800033']);
    expect(terminosDeCodigo('9091901247')).toEqual(['9091901247']);
    expect(terminosDeCodigo('a')).toEqual([]);
  });
  it('pasaTodosLosTokens exige TODAS las palabras', () => {
    expect(pasaTodosLosTokens(JABON, ['jabon', 'johnson'])).toBe(true);
    expect(pasaTodosLosTokens(JABON, ['jabon', 'tris'])).toBe(false);
  });
  it('categoriaCoincide por id o por nombre sin acentos', () => {
    expect(categoriaCoincide('cat-snacks', 'Snacks', 'snacks')).toBe(true);
    expect(categoriaCoincide('cat-cuidado', 'Cuidado Personal', 'cuidado personal')).toBe(true);
    expect(categoriaCoincide('cat-snacks', 'Snacks', 'Autopartes')).toBe(false);
    expect(categoriaCoincide('cat-snacks', 'Snacks', '')).toBe(true); // sin filtro
  });
  it('fusionarPorId (5.168): código al frente, nombre después, sin duplicados', () => {
    // FORRO_COD está en ambos caminos → entra UNA vez, por el de código.
    expect(fusionarPorId([FORRO_COD, FORRO_COD], [])).toHaveLength(1);
    expect(fusionarPorId([FORRO_COD], [FORRO_COD, FORRO_NOMBRE])).toEqual([FORRO_COD, FORRO_NOMBRE]);
    expect(fusionarPorId([], [])).toEqual([]);
    expect(fusionarPorId([], [FORRO_NOMBRE])).toEqual([FORRO_NOMBRE]);
  });
});

describe('límites y presupuesto', () => {
  it('clamp de límites (integrador pide 10–15; tope de seguridad)', () => {
    expect(clampLimiteBusqueda(undefined)).toBe(12);
    expect(clampLimiteBusqueda(999)).toBe(20);
    expect(clampLimiteBusqueda(0)).toBe(12);
    expect(clampLimiteBusqueda(5)).toBe(5);
    expect(clampLimiteCatalogo(999)).toBe(50);
  });
  it('decidirPresupuesto: frontera exacta pasa, un read más NO', () => {
    expect(decidirPresupuesto(39_980, 20, 40_000)).toEqual({ ok: true, restante: 0 });
    expect(decidirPresupuesto(39_981, 20, 40_000)).toEqual({ ok: false, restante: 0 });
  });
  it('estimaciones conservadoras por recurso', () => {
    expect(estimarLecturas('estado', 12, false)).toBe(0);
    expect(estimarLecturas('buscar', 12, false)).toBe(2 * 14 + 3);
    expect(estimarLecturas('buscar', 12, true)).toBe(2 * 14 + 36 + 3);
    expect(estimarLecturas('catalogo', 20, false)).toBe(20 + 3 + 3);
    expect(estimarLecturas('producto', 12, false)).toBe(11);
  });
  it('cursor opaco ida y vuelta; basura → null', () => {
    const c = codificarCursor(1000, 'P1');
    expect(decodificarCursor(c)).toEqual({ createdAt: 1000, id: 'P1' });
    expect(decodificarCursor('!!no-es-base64!!')).toBeNull();
  });
});

describe('parsearParams', () => {
  it('q → buscar; codigo/sku → producto; vacío → estado', () => {
    expect(parsearParams({ q: 'aceite' }).recurso).toBe('buscar');
    expect(parsearParams({ codigo: 'X' }).recurso).toBe('producto');
    expect(parsearParams({ sku: 'Y' }).recurso).toBe('producto');
    expect(parsearParams({}).recurso).toBe('estado');
  });
  it('recurso explícito', () => {
    expect(parsearParams({ recurso: 'catalogo' }).recurso).toBe('catalogo');
    expect(parsearParams({ recurso: 'estado' }).recurso).toBe('estado');
  });
  it('errores claros', () => {
    expect(() => parsearParams({ recurso: 'zzz' })).toThrow(HttpsError);
    expect(() => parsearParams({ q: '   ' })).toThrow(HttpsError);
    expect(() => parsearParams({ recurso: 'producto' })).toThrow(HttpsError);
    expect(() => parsearParams({ recurso: 'catalogo', cursor: 'basura' })).toThrow(HttpsError);
  });
  it('sanea control chars y respeta el tope', () => {
    const p = parsearParams({ q: 'aceite\u0000 20w', limite: '500' });
    expect(p.q).toBe('aceite 20w');
    expect(p.limiteBusqueda).toBe(20);
  });
});

describe('proyección (lista blanca)', () => {
  it('solo los campos aprobados, precio Bs con la tasa real', () => {
    const p = proyectarProducto(DENSO, 3.6, 'Autopartes', TASA);
    expect(p).toEqual({
      codigo: '9091901247',
      nombre: 'BUJIA PUNTA IRIDIUM DENSO 4TUNNERS/.',
      marca: 'Denso',
      categoria: 'Autopartes',
      descripcion: 'Bujía de punta de iridio. Aplica a motores 4Tunners (dato de prueba).',
      precioUsd: 3.6,
      precioBs: 3410.64, // 3.6 × 947.40
      tasaBcv: 947.4,
      fechaTasa: '2026-12-21',
      disponible: true,
      stock: 10,
    });
  });
  it('la descripción es opcional: producto sin ella → descripcion ""', () => {
    const p = proyectarProducto(JABON, 2.1, 'Cuidado Personal', TASA);
    expect(p.descripcion).toBe('');
    expect(p.nombre).toBe('JABON JOHNSON BABY REGULAR 75G.');
  });
  it('agotado → disponible false, stock 0; tasa ausente → precioBs null', () => {
    const p = proyectarProducto(CORREA_AGOTADA, 16.37, 'Autopartes', null);
    expect(p.disponible).toBe(false);
    expect(p.stock).toBe(0);
    expect(p.precioBs).toBeNull();
  });
});

/* ────────────────────── Ruta HTTP completa ────────────────────── */

describe('handleProductos (ruta real del endpoint)', () => {
  it('OPTIONS: preflight con CORS abierto', async () => {
    const req = new Request('http://localhost/.netlify/functions/productos', {
      method: 'OPTIONS',
      headers: { Origin: 'https://otro.site' },
    });
    const res = await handleProductos(req, DEPS(repoFalso()));
    expect(res.status).toBe(204);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(res.headers.get('Access-Control-Allow-Headers')).toContain('x-api-key');
  });

  it('sin x-api-key → 401 unauthenticated', async () => {
    const res = await handleProductos(PETICION('?recurso=estado'), DEPS(repoFalso()));
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('unauthenticated');
  });

  it('clave errónea → 403 permission-denied', async () => {
    const res = await handleProductos(
      PETICION('?recurso=estado', { 'x-api-key': 'clave-erronea' }),
      DEPS(repoFalso()),
    );
    expect(res.status).toBe(403);
  });

  it('sin clave configurada en el servidor → 400 con instrucción accionable', async () => {
    const res = await handleProductos(
      PETICION('?recurso=estado', { 'x-api-key': 'cualquiera' }),
      DEPS(repoFalso(), { clave: undefined }),
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toContain('API_CONSULTA_KEY');
  });

  it('estado: prueba de conexión sin gastar lecturas', async () => {
    const repo = repoFalso();
    const res = await handleProductos(
      PETICION('?recurso=estado', { 'x-api-key': CLAVE }),
      DEPS(repo),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=60');
    const body = (await res.json()) as { result: { ok: boolean; servicio: string; lecturasRestantes: number } };
    expect(body.result.ok).toBe(true);
    expect(body.result.servicio).toBe('spot24-api-consulta');
    expect(body.result.lecturasRestantes).toBe(40_000);
    expect(repo.restante()).toBe(40_000);
  });

  it('búsqueda por CÓDIGO de barras con datos reales', async () => {
    const res = await handleProductos(
      PETICION('?q=9091901247', { 'x-api-key': CLAVE }),
      DEPS(repoFalso()),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { productos: Array<Record<string, unknown>>; meta: Record<string, unknown> } };
    const p = body.result.productos[0]!;
    expect(p.codigo).toBe('9091901247');
    expect(p.nombre).toBe('BUJIA PUNTA IRIDIUM DENSO 4TUNNERS/.');
    expect(p.marca).toBe('Denso');
    expect(p.categoria).toBe('Autopartes');
    expect(p.precioUsd).toBe(3.6);
    expect(p.precioBs).toBe(3410.64);
    expect(p.tasaBcv).toBe(947.4);
    expect(p.disponible).toBe(true);
    expect(p.stock).toBe(10);
    // LISTA BLANCA: ningún campo interno se filtra jamás.
    const jsonP = JSON.stringify(p);
    expect(jsonP).not.toContain('searchTerms');
    expect(jsonP).not.toContain('images');
    expect(jsonP).not.toContain('slug');
    expect(jsonP).not.toContain('categoryId');
    expect(body.result.meta.tasaBcv).toBe(947.4);
  });

  it('búsqueda por varias palabras (ancla + filtro en código)', async () => {
    const res = await handleProductos(
      PETICION('?q=jabon%20johnson', { 'x-api-key': CLAVE }),
      DEPS(repoFalso()),
    );
    const body = (await res.json()) as { result: { productos: Array<{ codigo: string }> } };
    expect(body.result.productos).toHaveLength(1);
    expect(body.result.productos[0]!.codigo).toBe('4801010560500');
  });

  it('productos INACTIVOS jamás aparecen', async () => {
    const res = await handleProductos(
      PETICION('?q=X25682', { 'x-api-key': CLAVE }),
      DEPS(repoFalso()),
    );
    const body = (await res.json()) as { result: { productos: unknown[] } };
    expect(body.result.productos).toEqual([]);
  });

  it('agotado: disponible false y stock 0; con soloDisponibles se excluye', async () => {
    const res1 = await handleProductos(PETICION('?q=correa', { 'x-api-key': CLAVE }), DEPS(repoFalso()));
    const b1 = (await res1.json()) as { result: { productos: Array<{ disponible: boolean; stock: number }> } };
    expect(b1.result.productos[0]!.disponible).toBe(false);
    expect(b1.result.productos[0]!.stock).toBe(0);

    const res2 = await handleProductos(
      PETICION('?q=correa&soloDisponibles=1', { 'x-api-key': CLAVE }),
      DEPS(repoFalso()),
    );
    const b2 = (await res2.json()) as { result: { productos: unknown[] } };
    expect(b2.result.productos).toEqual([]);
  });

  it('filtro por categoría (nombre legible, sin acentos)', async () => {
    const res = await handleProductos(
      PETICION('?q=tris&categoria=snacks', { 'x-api-key': CLAVE }),
      DEPS(repoFalso()),
    );
    const ok = (await res.json()) as { result: { productos: Array<{ nombre: string }> } };
    expect(ok.result.productos[0]!.nombre).toBe('CHEESE TRIS 150G');

    const res2 = await handleProductos(
      PETICION('?q=tris&categoria=autopartes', { 'x-api-key': CLAVE }),
      DEPS(repoFalso()),
    );
    const vacio = (await res2.json()) as { result: { productos: unknown[] } };
    expect(vacio.result.productos).toEqual([]);
  });

  it('detalle por codigo con variantes', async () => {
    const res = await handleProductos(
      PETICION('?codigo=7591206000381', { 'x-api-key': CLAVE }),
      DEPS(repoFalso()),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { producto: { codigo: string; precioUsd: number; disponible: boolean }; variantes: Array<{ sku: string; stock: number }> } };
    expect(body.result.producto.codigo).toBe('7591206000381');
    expect(body.result.producto.precioUsd).toBe(2.24);
    expect(body.result.producto.disponible).toBe(true);
    expect(body.result.variantes[0]!.sku).toBe('7591206000381');
    expect(body.result.variantes[0]!.stock).toBe(21);
  });

  it('detalle por sku (collectionGroup)', async () => {
    const res = await handleProductos(
      PETICION('?sku=4801010560500', { 'x-api-key': CLAVE }),
      DEPS(repoFalso()),
    );
    const body = (await res.json()) as { result: { producto: { nombre: string } } };
    expect(body.result.producto.nombre).toBe('JABON JOHNSON BABY REGULAR 75G.');
  });

  it('producto inexistente → 404 con mensaje claro', async () => {
    const res = await handleProductos(
      PETICION('?codigo=NO-EXISTE-99', { 'x-api-key': CLAVE }),
      DEPS(repoFalso()),
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('not-found');
  });

  it('catalogo paginado: cursor recorre TODO sin duplicados ni pérdidas', async () => {
    const repo = repoFalso();
    const paginas: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const qs = cursor ? `?recurso=catalogo&limite=2&cursor=${encodeURIComponent(cursor)}` : '?recurso=catalogo&limite=2';
      const res = await handleProductos(PETICION(qs, { 'x-api-key': CLAVE }), DEPS(repo));
      const body = (await res.json()) as { result: { productos: Array<{ codigo: string }>; meta: { hayMas: boolean; cursor: string | null } } };
      paginas.push(...body.result.productos.map((p) => p.codigo));
      if (!body.result.meta.hayMas) break;
      cursor = body.result.meta.cursor;
      expect(cursor).toBeTruthy();
    }
    // 4 activos en páginas de 2, orden createdAt desc, SIN duplicados.
    expect(paginas).toEqual(['9091901247', '4801010560500', '7591206000381', 'JK61032AB']);
  });

  it('presupuesto diario agotado → 429 (la tienda conserva su cupo)', async () => {
    const res = await handleProductos(
      PETICION('?q=bujia', { 'x-api-key': CLAVE }),
      DEPS(repoFalso(5), { presupuesto: 40_000 }),
    );
    expect(res.status).toBe(429);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('resource-exhausted');
    expect(body.error.message).toContain('Presupuesto');
  });

  it('rate limit por IP → 429', async () => {
    const res = await handleProductos(
      PETICION('?recurso=estado', { 'x-api-key': CLAVE }),
      DEPS(repoFalso(), {
        limitarIp: async () => {
          throw new HttpsError('resource-exhausted', 'rate-limit');
        },
      }),
    );
    expect(res.status).toBe(429);
  });

  it('POST y recurso desconocido → 400', async () => {
    const post = await handleProductos(
      new Request('http://localhost/.netlify/functions/productos', { method: 'POST' }),
      DEPS(repoFalso(), { clave: CLAVE }),
    );
    expect(post.status).toBe(400);

    const bad = await handleProductos(PETICION('?recurso=zzz', { 'x-api-key': CLAVE }), DEPS(repoFalso()));
    expect(bad.status).toBe(400);
  });
});

/* ────────────────────── Core directo (sin HTTP) ────────────────────── */

describe('coreApiConsulta', () => {
  it('estado no consulta el repo', async () => {
    const repo = repoFalso();
    const r = await coreApiConsulta(parsearParams({ recurso: 'estado' }), repo, 1234);
    expect(r.meta.ts).toBe(1234);
    expect(r.productos).toBeUndefined();
    expect(repo.restante()).toBe(40_000);
  });

  it('buscar devuelve meta completa (tasa, hayMas false)', async () => {
    const r = await coreApiConsulta(parsearParams({ q: 'denso' }), repoFalso(), 1);
    expect(r.meta.recurso).toBe('buscar');
    expect(r.meta.hayMas).toBe(false);
    expect(r.meta.tasaBcv).toBe(947.4);
    expect(r.productos?.[0]!.nombre).toContain('DENSO');
  });

  it('5.168 · fusión: código al frente y TAMBIÉN el que solo casa por nombre', async () => {
    // El bug de producción: con el corto-circuito de 5.95, q=forro devolvía
    // SOLO FORRO_COD (casó por código) y FORRO_NOMBRE jamás aparecía.
    const repo: RepoConsulta = {
      ...repoFalso(),
      async buscarPorPrefijoCodigo(prefijo, tope) {
        return [FORRO_COD, FORRO_NOMBRE].filter((d) => (d.code ?? '').startsWith(prefijo)).slice(0, tope);
      },
      async buscarPorAncla(ancla, tope) {
        return [FORRO_COD, FORRO_NOMBRE].filter((d) => d.searchTerms.includes(ancla)).slice(0, tope);
      },
    };
    const r = await coreApiConsulta(parsearParams({ q: 'forro', limite: '20' }), repo, 1);
    const codigos = r.productos!.map((p) => p.codigo);
    expect(codigos).toEqual(['FORROSINT', 'FCUERO03']); // ambos, código primero
    expect(r.meta.hayMas).toBe(false);
  });

  it('5.168 · fusión con varias palabras: solo pasan las que llevan TODAS', async () => {
    const repo: RepoConsulta = {
      ...repoFalso(),
      async buscarPorPrefijoCodigo(prefijo, tope) {
        return [FORRO_COD, FORRO_NOMBRE].filter((d) => (d.code ?? '').startsWith(prefijo)).slice(0, tope);
      },
      async buscarPorAncla(ancla, tope) {
        return [FORRO_COD, FORRO_NOMBRE].filter((d) => d.searchTerms.includes(ancla)).slice(0, tope);
      },
    };
    // «forro volante»: sin código que empiece así, ancla = «volante» (la más
    // larga) → FORRO_COD pasa (lleva forro y volante); FORRO_NOMBRE no lleva
    // «volante» → fuera. El dedup de la fusión quedó probado en el test anterior.
    const r = await coreApiConsulta(parsearParams({ q: 'forro volante', limite: '20' }), repo, 1);
    const codigos = r.productos!.map((p) => p.codigo);
    expect(codigos).toEqual(['FORROSINT']);
  });
});
