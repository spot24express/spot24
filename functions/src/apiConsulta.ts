/**
 * SPOT 24 · API de consulta pública «productos» (ronda 5.167).
 *
 * PUERTA DE SOLO LECTURA para un agente de IA externo autorizado por el dueño:
 * los clientes preguntan al agente «¿tienen X? ¿cuánto cuesta?» y el agente
 * consulta el inventario real de la tienda por HTTP.
 *
 * URL pública (modo Lite / plan gratis, Netlify Functions):
 *   GET https://spot24express.netlify.app/.netlify/functions/productos?q={producto}
 *   GET ...?codigo={code} | ...?sku={sku}        → detalle de un producto
 *   GET ...?recurso=catalogo&limite=20&cursor=…  → catálogo paginado
 *   GET ...?recurso=estado                       → prueba de conexión/clave
 *
 * SEGURIDAD (contrato del dueño, aprobado 2026-12):
 *  · Llave de solo lectura por cabecera `x-api-key` (API_CONSULTA_KEY, secret
 *    de Netlify — JAMÁS en el repo). Comparación timing-safe sobre sha256.
 *  · Solo cabecera: la llave NO se acepta por querystring (quedaría en logs).
 *  · RATE LIMIT por IP: 30/min (reutiliza enforceRateLimit de 6.4).
 *  · PRESUPUESTO DIARIO de lecturas Firestore: 40 000 pre-cargadas por
 *    consulta estimada (counters/apiconsulta_dia_YYYYMMDD, fecha VE). Si el
 *    agente agota el presupuesto responde 429 y la TIENDA conserva su cupo:
 *    el peor caso de la API jamás puede matar el catálogo del día.
 *  · Campos en LISTA BLANCA: código, nombre, marca, categoría, precio USD,
 *    precio Bs (tasa rates/bcv vigente), disponible (bool) y stock (aprobado
 *    por el dueño). NUNCA salen: searchTerms, images, costos, clientes,
 *    órdenes ni campos internos.
 *  · Solo productos ACTIVOS con variantes activas. Solo lectura Firestore.
 *
 * RENDIMIENTO: < 5 s exigidos por la plataforma del integrador; respuesta
 * típica 200–500 ms (lecturas dirigidas + cache de instancia para categorías
 * 5 min y tasa BCV 60 s). Cache-Control 60 s para consultas repetidas.
 *
 * BÚSQUEDA: puerto del motor 5.95 de la tienda (terminosDeCodigo → consulta
 * prefijo sobre `code`; si no, ancla array-contains sobre searchTerms + filtro
 * de las demás palabras en código). Sin dependencia de índices compuestos
 * nuevos: usa solo índices automáticos de campo y los compuestos YA
 * desplegados (active+createdAt, ronda 5.149). La lógica vive aquí (y no se
 * importa de src/features) porque functions/tsconfig fija rootDir=./src.
 *
 * Por qué NO hay onRequest de Cloud Functions: exige plan Blaze. El shim de
 * Netlify (netlify/functions/productos.ts) es el único punto público.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import admin from 'firebase-admin';
import { HttpsError } from 'firebase-functions/v2/https';
import { enforceRateLimit } from './lib/ratelimit';
import { getAdminApp } from './lib/ctx';

/* ──────────────────────────── Constantes ──────────────────────────── */

export const VERSION_API = '5.167.0';
export const SERVICIO_API = 'spot24-api-consulta';

/** Tope de lecturas Firestore/día de la API (80% del cupo gratis de 50k;
 *  la tienda conserva el resto). Ajustable por env sin redeploy de código. */
export const PRESUPUESTO_LECTURAS_DEFAULT = 40_000;
/** Límite de resultados por búsqueda (pedido del integrador: 10–15). */
export const LIMITE_BUSQUEDA_DEFAULT = 12;
export const LIMITE_BUSQUEDA_MAX = 20;
/** Límite de la página de catálogo completo. */
export const LIMITE_CATALOGO_DEFAULT = 20;
export const LIMITE_CATALOGO_MAX = 50;
/** Over-fetch del ancla para filtrar las demás palabras en código. */
const ANCLA_TOPE_MIN = 24;
/** Cache de instancia (Netlify mantiene la función caliente). */
const CACHE_CATEGORIAS_MS = 5 * 60_000;
const CACHE_TASA_MS = 60_000;
/** Rate limit por IP (requests/minuto). */
const RATE_IP_MAX = 30;
const RATE_IP_VENTANA_MS = 60_000;

/* ────────────────────────────── Tipos ────────────────────────────── */

/** Campos MÍNIMOS de products/{id} que la API necesita (nada más viaja). */
export interface DocProductoApi {
  id: string;
  code?: string;
  name: string;
  brand: string;
  categoryId: string;
  basePriceUsd: number;
  stockTotal: number;
  active: boolean;
  searchTerms: string[];
  slug: string;
  createdAt: number;
  /** Descripción legible (opcional en la PWA); viene de `description` en Firestore. */
  descripcion?: string;
}

/** Campos MÍNIMOS de products/{id}/variants/{vid}. */
export interface DocVarianteApi {
  id: string;
  sku: string;
  name: string;
  priceUsd: number;
  stock: number;
  active: boolean;
}

export interface TasaApi {
  usdToVes: number;
  fechaValor: string | null;
}

/**
 * Repositorio de datos: la ÚNICA puerta a Firestore. El core no conoce
 * firebase-admin y los tests inyectan un doble 100% node (patrón de los
 * demás cores de la suite: «pruebas sin Firestore»).
 */
export interface RepoConsulta {
  /** Prefijo de código (índice automático de un campo; sin más cláusulas). */
  buscarPorPrefijoCodigo(prefijo: string, tope: number): Promise<DocProductoApi[]>;
  /** Ancla searchTerms array-contains (índice automático; resto en código). */
  buscarPorAncla(ancla: string, tope: number): Promise<DocProductoApi[]>;
  /** Página del catálogo: active==true + orderBy createdAt desc (índice 5.149). */
  paginaCatalogo(
    tope: number,
    cursor: { createdAt: number; id: string } | null,
  ): Promise<{ docs: DocProductoApi[]; hayMas: boolean }>;
  /** Variantes activas de un producto (tope 10). */
  variantesDe(productId: string): Promise<DocVarianteApi[]>;
  /** Variante por sku (collectionGroup) + su producto padre, si el padre está activo. */
  variantePorSku(sku: string): Promise<{ variante: DocVarianteApi; producto: DocProductoApi } | null>;
  /** id → nombre legible de categorías activas (cache de instancia en el repo). */
  categorias(): Promise<Map<string, string>>;
  /** Tasa BCV vigente (doc rates/bcv; cache 60 s en el repo) o null si no hay. */
  tasaBcv(): Promise<TasaApi | null>;
  /** Pre-carga atómica del presupuesto diario. ok=false → 429 (queda el tope). */
  consumirPresupuesto(estimacion: number): Promise<{ ok: boolean; restante: number }>;
}

/* ──────────────────── Helpers puros (testeados) ──────────────────── */

/** Quita acentos y baja a minúsculas (igual que la tienda, ronda 5.95). */
export function sinAcentos(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

export function tokensDe(q: string): string[] {
  return sinAcentos(q).trim().split(/\s+/).filter(Boolean);
}

/** Ancla del array-contains: el token más LARGO con 3+ letras; null si ninguna. */
export function anclaDe(q: string): string | null {
  const validos = tokensDe(q).filter((t) => t.length >= 3);
  if (!validos.length) return null;
  return validos.reduce((a, b) => (b.length > a.length ? b : a));
}

/** ¿El producto cumple TODAS las palabras? (subcadena de nombre/marca/código/términos/slug). */
export function pasaTodosLosTokens(p: DocProductoApi, tokens: string[]): boolean {
  const paja = sinAcentos(`${p.name} ${p.brand} ${p.code ?? ''} ${p.searchTerms.join(' ')} ${p.slug}`);
  return tokens.every((t) => t.length < 3 || paja.includes(t));
}

/** Términos de código a probar: tal cual y «pelado» (5.95). ≥2 caracteres. */
export function terminosDeCodigo(q: string): string[] {
  const base = q.trim().toUpperCase().replace(/\s+/g, ' ');
  if (base.length < 2) return [];
  const pelado = base.replace(/[^A-Z0-9]/g, '');
  if (pelado.length >= 2 && pelado !== base) return [base, pelado];
  return [base];
}

/**
 * Comparación timing-safe de la llave: se compara el sha256 de ambas para
 * que ni la longitud ni el contenido fuguen por tiempo. Constante.
 */
export function verificarClave(recibida: string | null, configurada: string | undefined): boolean {
  if (!configurada || !recibida) return false;
  const a = createHash('sha256').update(recibida.trim()).digest();
  const b = createHash('sha256').update(configurada.trim()).digest();
  return timingSafeEqual(a, b);
}

export function clampLimiteBusqueda(v: number | undefined): number {
  if (!Number.isFinite(v) || !v || v < 1) return LIMITE_BUSQUEDA_DEFAULT;
  return Math.min(Math.floor(v), LIMITE_BUSQUEDA_MAX);
}

export function clampLimiteCatalogo(v: number | undefined): number {
  if (!Number.isFinite(v) || !v || v < 1) return LIMITE_CATALOGO_DEFAULT;
  return Math.min(Math.floor(v), LIMITE_CATALOGO_MAX);
}

/**
 * Decisión pura del presupuesto: ¿cabe esta consulta con lo ya consumido?
 * Pre-carga CONSERVADORA (no hay reembolso): el sobre-coste protege el cupo.
 */
export function decidirPresupuesto(
  usadas: number,
  estimacion: number,
  presupuesto: number,
): { ok: boolean; restante: number } {
  const restante = Math.max(0, presupuesto - usadas - estimacion);
  return { ok: usadas + estimacion <= presupuesto, restante };
}

/** Estimación CONSERVADORA de lecturas por recurso (pre-carga del presupuesto). */
export function estimarLecturas(
  recurso: 'buscar' | 'catalogo' | 'producto' | 'estado',
  limite: number,
  hayAncla: boolean,
): number {
  const amortizado = 3; // tasa BCV + categorías repartidas
  switch (recurso) {
    case 'estado':
      return 0;
    case 'buscar':
      // Consultas prefijo de código (≤2 términos) + ancla si hay palabras.
      return 2 * (limite + 2) + (hayAncla ? Math.max(ANCLA_TOPE_MIN, limite * 3) : 0) + amortizado;
    case 'catalogo':
      return limite + 3 + amortizado; // +1 por el doc del cursor (patrón snapshot)
    case 'producto':
      return 8 + amortizado;
  }
}

export function redondear2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Cursor opaco base64url «createdAt|id» (mismo formato de la tienda). */
export function codificarCursor(createdAt: number, id: string): string {
  return Buffer.from(`${createdAt}|${id}`).toString('base64url');
}

export function decodificarCursor(cursor: string): { createdAt: number; id: string } | null {
  try {
    const [createdAt, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
    const ts = Number(createdAt);
    if (!Number.isFinite(ts) || !id) return null;
    return { createdAt: ts, id };
  } catch {
    return null;
  }
}

/** ¿La categoría pedida (nombre o id, sin acentos) coincide con la del doc? */
export function categoriaCoincide(idDoc: string, nombreDoc: string | undefined, pedida: string): boolean {
  const objetivo = sinAcentos(pedida);
  if (!objetivo) return true;
  if (sinAcentos(idDoc) === objetivo) return true;
  if (nombreDoc && sinAcentos(nombreDoc) === objetivo) return true;
  return false;
}

/* ─────────────────────── Proyección (whitelist) ─────────────────────── */

export interface ProductoProyectado {
  codigo: string;
  nombre: string;
  marca: string;
  categoria: string;
  /** Descripción del producto (opcional: '' si el producto no la tiene).
   *  Es el texto que el agente de IA puede citar (p. ej. «Aplica: Aveo 2006-2012»). */
  descripcion: string;
  precioUsd: number;
  precioBs: number | null;
  tasaBcv: number | null;
  fechaTasa: string | null;
  disponible: boolean;
  stock: number;
}

/** Proyección de lista blanca: NUNCA salen campos fuera de este mapa. */
export function proyectarProducto(
  p: DocProductoApi,
  precioUsd: number,
  nombreCategoria: string | undefined,
  tasa: TasaApi | null,
): ProductoProyectado {
  const disponible = p.active && p.stockTotal > 0;
  const precioBs = tasa && tasa.usdToVes > 0 ? redondear2(precioUsd * tasa.usdToVes) : null;
  return {
    codigo: p.code ?? '',
    nombre: p.name,
    marca: p.brand,
    categoria: nombreCategoria ?? '',
    descripcion: String(p.descripcion ?? '').trim(),
    precioUsd: redondear2(precioUsd),
    precioBs,
    tasaBcv: tasa ? tasa.usdToVes : null,
    fechaTasa: tasa ? tasa.fechaValor : null,
    disponible,
    stock: Math.max(0, Math.floor(p.stockTotal)),
  };
}

export interface VarianteProyectada {
  sku: string;
  nombre: string;
  precioUsd: number;
  precioBs: number | null;
  disponible: boolean;
  stock: number;
}

export function proyectarVariante(v: DocVarianteApi, tasa: TasaApi | null): VarianteProyectada {
  const precioBs = tasa && tasa.usdToVes > 0 ? redondear2(v.priceUsd * tasa.usdToVes) : null;
  return {
    sku: v.sku,
    nombre: v.name,
    precioUsd: redondear2(v.priceUsd),
    precioBs,
    disponible: v.active && v.stock > 0,
    stock: Math.max(0, Math.floor(v.stock)),
  };
}

/* ─────────────────────────── Core (negocio) ─────────────────────────── */

export interface ParamsConsulta {
  recurso: 'buscar' | 'catalogo' | 'producto' | 'estado';
  q: string;
  codigo: string;
  sku: string;
  limiteBusqueda: number;
  limiteCatalogo: number;
  soloDisponibles: boolean;
  categoria: string;
  cursor: { createdAt: number; id: string } | null;
}

/** Sanea un parámetro string (mismo control que el resto de los cores). */
function str(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);
}

function bool(v: unknown): boolean {
  return v === '1' || v === 'true' || v === true;
}

function num(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

/** Parsea y valida los parámetros (lanza invalid-argument con hint de uso). */
export function parsearParams(data: Record<string, unknown>): ParamsConsulta {
  const recursoExplicito = str(data['recurso'], 20);
  const q = str(data['q'], 80);
  const codigo = str(data['codigo'], 60);
  const sku = str(data['sku'], 60);
  // «?q=» PRESENTE pero vacío (plantilla sin llenar del integrador) → error
  // claro en vez de responder estado en silencio.
  const qPresenteVacia = 'q' in data && String(data['q'] ?? '').trim() === '';

  let recurso: ParamsConsulta['recurso'];
  if (recursoExplicito === 'estado') recurso = 'estado';
  else if (recursoExplicito === 'catalogo') recurso = 'catalogo';
  else if (recursoExplicito === 'producto') recurso = 'producto';
  else if (q) recurso = 'buscar';
  else if (codigo || sku) recurso = 'producto';
  else if (!recursoExplicito) recurso = 'estado';
  else {
    throw new HttpsError(
      'invalid-argument',
      "recurso desconocido. Usa q={producto} para buscar, codigo= o sku= para un producto, recurso=catalogo o recurso=estado.",
    );
  }

  if (
    qPresenteVacia &&
    tokensDe(q).length === 0 &&
    recursoExplicito !== 'estado' &&
    recursoExplicito !== 'catalogo'
  ) {
    throw new HttpsError('invalid-argument', 'q vacío: escribe el nombre, marca o código del producto.');
  }
  if (recurso === 'buscar' && tokensDe(q).length === 0) {
    throw new HttpsError('invalid-argument', 'q vacío: escribe el nombre, marca o código del producto.');
  }
  if (recurso === 'producto' && !codigo && !sku) {
    throw new HttpsError('invalid-argument', 'Indica codigo= o sku= del producto.');
  }

  const cursorStr = str(data['cursor'], 80);
  const cursor = cursorStr ? decodificarCursor(cursorStr) : null;
  if (cursorStr && !cursor) {
    throw new HttpsError('invalid-argument', 'cursor inválido: usa el valor entregado por la página anterior.');
  }

  return {
    recurso,
    q,
    codigo,
    sku,
    limiteBusqueda: clampLimiteBusqueda(num(data['limite'])),
    limiteCatalogo: clampLimiteCatalogo(num(data['limite'])),
    soloDisponibles: bool(data['soloDisponibles']),
    categoria: str(data['categoria'], 60),
    cursor,
  };
}

export interface RespuestaApi {
  productos?: ProductoProyectado[];
  producto?: ProductoProyectado;
  variantes?: VarianteProyectada[];
  meta: {
    recurso: string;
    total: number;
    hayMas: boolean;
    cursor: string | null;
    tasaBcv: number | null;
    fechaTasa: string | null;
    ts: number;
  };
}

/**
 * Core agnóstico: dado el repo (Firestore real en producción, doble en tests)
 * ejecuta la consulta. SOLO LECTURA: ninguna ruta escribe en products/*.
 */
export async function coreApiConsulta(
  params: ParamsConsulta,
  repo: RepoConsulta,
  ahoraMs: number = Date.now(),
): Promise<RespuestaApi> {
  // estado no toca Firestore (prueba de conexión/clave sin gastar lecturas).
  if (params.recurso === 'estado') {
    return {
      meta: {
        recurso: 'estado',
        total: 0,
        hayMas: false,
        cursor: null,
        tasaBcv: null,
        fechaTasa: null,
        ts: ahoraMs,
      },
    };
  }

  const tasa = await repo.tasaBcv();

  if (params.recurso === 'producto') {
    return await consultarProducto(params, repo, tasa, ahoraMs);
  }
  if (params.recurso === 'catalogo') {
    return await consultarCatalogo(params, repo, tasa, ahoraMs);
  }
  return await buscar(params, repo, tasa, ahoraMs);
}

/* ── buscar: puerto del motor 5.95 con la FUSIÓN 5.168 de la tienda ── */

/**
 * Fusión 5.168: los resultados por CÓDIGO van al frente y después los que
 * casan por NOMBRE, sin duplicar (un producto puede casar por ambos caminos).
 * Pura y genérica — espejo de fusionarResultados de la tienda (busqueda.ts).
 */
export function fusionarPorId<T extends { id: string }>(codigo: T[], nombre: T[]): T[] {
  const vistos = new Set<string>();
  const salida: T[] = [];
  for (const p of [...codigo, ...nombre]) {
    if (vistos.has(p.id)) continue;
    vistos.add(p.id);
    salida.push(p);
  }
  return salida;
}

async function buscar(
  params: ParamsConsulta,
  repo: RepoConsulta,
  tasa: TasaApi | null,
  ahoraMs: number,
): Promise<RespuestaApi> {
  const categorias = await repo.categorias();
  const topeDoc = params.limiteBusqueda + 2;

  // 1) CÓDIGO (5.95): prefijo tal cual + pelado. Va AL FRENTE de la fusión:
  //    el trabajador/agente que pega un código quiere su producto a la cabeza.
  //    5.168: ya NO corta — se reúnen los dos términos sin duplicar.
  const enCodigo: DocProductoApi[] = [];
  for (const termino of terminosDeCodigo(params.q)) {
    const docs = await repo.buscarPorPrefijoCodigo(termino, topeDoc);
    enCodigo.push(
      ...docs
        .filter((d) => d.active)
        .filter((d) => pasaFiltrosApi(d, categorias.get(d.categoryId), params)),
    );
  }

  // 2) NOMBRE (5.95): ancla más larga + exigencia de las demás palabras en código.
  //    5.168: corre SIEMPRE que haya ancla, aunque el código haya casado —
  //    buscar «forro» debe traer también los FORRO CUERO cuyo código no
  //    empieza por FORRO (bug del corto-circuito corregido).
  const ancla = anclaDe(params.q);
  let enAncla: DocProductoApi[] = [];
  if (ancla) {
    const topeAncla = Math.max(ANCLA_TOPE_MIN, params.limiteBusqueda * 3);
    const docs = await repo.buscarPorAncla(ancla, topeAncla);
    const tokens = tokensDe(params.q);
    enAncla = docs
      .filter((d) => d.active)
      .filter((d) => pasaTodosLosTokens(d, tokens))
      .filter((d) => pasaFiltrosApi(d, categorias.get(d.categoryId), params));
  }

  // 3) FUSIÓN 5.168 + tope del integrador (hayMas false: puede repetir con
  //    limite=20, el máximo — ver LEEME).
  const fusion = fusionarPorId(enCodigo, enAncla);
  const proyectados = fusion
    .slice(0, params.limiteBusqueda)
    .map((d) => proyectarProducto(d, d.basePriceUsd, categorias.get(d.categoryId), tasa));

  // q de <3 letras y sin código: la tienda tampoco puede buscar eso
  // (5.168: con la fusión el corto-circuito ya no esconde este camino).
  if (!ancla && fusion.length === 0) {
    throw new HttpsError('invalid-argument', 'Escribe al menos 3 letras del nombre o el código del producto.');
  }

  return respuesta('buscar', proyectados, { total: proyectados.length, hayMas: false, cursor: null, tasa, ts: ahoraMs });
}

function pasaFiltrosApi(
  d: DocProductoApi,
  nombreCategoria: string | undefined,
  params: ParamsConsulta,
): boolean {
  if (params.soloDisponibles && d.stockTotal <= 0) return false;
  if (params.categoria && !categoriaCoincide(d.categoryId, nombreCategoria, params.categoria)) return false;
  return true;
}

/* ── catalogo: página de activos ordenados por createdAt desc (índice 5.149) ── */

async function consultarCatalogo(
  params: ParamsConsulta,
  repo: RepoConsulta,
  tasa: TasaApi | null,
  ahoraMs: number,
): Promise<RespuestaApi> {
  const categorias = await repo.categorias();
  const tope = params.limiteCatalogo;
  const { docs, hayMas } = await repo.paginaCatalogo(tope + 1, params.cursor);
  const proyectados = docs
    .filter((d) => d.active) // defensa en profundidad (la consulta ya filtra)
    .filter((d) => pasaFiltrosApi(d, categorias.get(d.categoryId), params))
    .slice(0, tope)
    .map((d) => proyectarProducto(d, d.basePriceUsd, categorias.get(d.categoryId), tasa));

  const ultimo = docs[Math.min(tope, docs.length) - 1];
  const nuevoCursor = hayMas && ultimo ? codificarCursor(ultimo.createdAt, ultimo.id) : null;
  return respuesta('catalogo', proyectados, {
    total: proyectados.length,
    hayMas,
    cursor: nuevoCursor,
    tasa,
    ts: ahoraMs,
  });
}

/* ── producto: detalle por codigo o sku, con variantes ── */

async function consultarProducto(
  params: ParamsConsulta,
  repo: RepoConsulta,
  tasa: TasaApi | null,
  ahoraMs: number,
): Promise<RespuestaApi> {
  const categorias = await repo.categorias();
  let producto: DocProductoApi | null = null;

  if (params.codigo) {
    for (const termino of terminosDeCodigo(params.codigo)) {
      const docs = await repo.buscarPorPrefijoCodigo(termino, 3);
      const exacto = docs.find((d) => d.active && (d.code ?? '').toUpperCase() === termino);
      if (exacto) {
        producto = exacto;
        break;
      }
    }
    if (!producto) {
      // Prefijo tolerante: si el pegado no es exacto, acepta el único activo del prefijo.
      const termino = terminosDeCodigo(params.codigo)[0];
      if (termino) {
        const docs = (await repo.buscarPorPrefijoCodigo(termino, 3)).filter((d) => d.active);
        if (docs.length === 1) producto = docs[0]!;
      }
    }
    if (!producto) throw new HttpsError('not-found', `No hay producto con código ${params.codigo}.`);
  } else {
    const encontrado = await repo.variantePorSku(params.sku);
    if (!encontrado) throw new HttpsError('not-found', `No hay producto con sku ${params.sku}.`);
    producto = encontrado.producto;
  }

  const variantes = (await repo.variantesDe(producto.id)).filter((v) => v.active);
  const proyectado = proyectarProducto(
    producto,
    variantes.length > 0 ? variantes[0]!.priceUsd : producto.basePriceUsd,
    categorias.get(producto.categoryId),
    tasa,
  );
  const variantesProyectadas = variantes.map((v) => proyectarVariante(v, tasa));
  return {
    producto: proyectado,
    variantes: variantesProyectadas,
    meta: {
      recurso: 'producto',
      total: 1,
      hayMas: false,
      cursor: null,
      tasaBcv: tasa ? tasa.usdToVes : null,
      fechaTasa: tasa ? tasa.fechaValor : null,
      ts: ahoraMs,
    },
  };
}

interface MetaParcial {
  total: number;
  hayMas: boolean;
  cursor: string | null;
  tasa: TasaApi | null;
  ts: number;
}

function respuesta(recurso: string, productos: ProductoProyectado[], m: MetaParcial): RespuestaApi {
  return {
    productos,
    meta: {
      recurso,
      total: m.total,
      hayMas: m.hayMas,
      cursor: m.cursor,
      tasaBcv: m.tasa ? m.tasa.usdToVes : null,
      fechaTasa: m.tasa ? m.tasa.fechaValor : null,
      ts: m.ts,
    },
  };
}

/* ──────────────────── Repo real (Firestore/Admin) ──────────────────── */

/** Día de hoy en Venezuela (YYYYMMDD) — el presupuesto resetea a medianoche VE. */
function diaVenezolano(d: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Caracas' }).format(d).replace(/-/g, '');
}

/**
 * Presupuesto diario atómico (mismo patrón de counters/ que ratelimit.ts):
 * 1 lectura + 1 escritura por consulta; doc con TTL expireAt para autolimpieza.
 */
async function consumirPresupuestoReal(estimacion: number, presupuesto: number, ahora: Date) {
  const dia = diaVenezolano(ahora);
  const db = () => admin.firestore(getAdminApp());
  const ref = db().collection('counters').doc(`apiconsulta_dia_${dia}`);
  const decision = await db().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const usadas = snap.exists ? Number(snap.data()?.['lecturasUsadas'] ?? 0) : 0;
    const d = decidirPresupuesto(usadas, estimacion, presupuesto);
    if (!d.ok) return d;
    const datos: Record<string, unknown> = {
      lecturasUsadas: usadas + estimacion,
      dia,
      expireAt: new Date(ahora.getTime() + 48 * 3600 * 1000),
    };
    if (snap.exists) tx.update(ref, { lecturasUsadas: usadas + estimacion });
    else tx.set(ref, datos);
    return d;
  });
  return decision;
}

/** Repo con caches de instancia (categorías 5 min, tasa 60 s). */
export function crearRepoConsulta(presupuesto: number): RepoConsulta {
  let cacheCategorias: { mapa: Map<string, string>; ts: number } | null = null;
  let cacheTasa: { tasa: TasaApi | null; ts: number } | null = null;

  return {
    async buscarPorPrefijoCodigo(prefijo, tope) {
      const db = admin.firestore(getAdminApp());
      const snap = await db
        .collection('products')
        .where('code', '>=', prefijo)
        .where('code', '<=', prefijo + '\uf8ff')
        .limit(tope)
        .get();
      return snap.docs.map((d) => productoDe(d.id, d.data()));
    },
    async buscarPorAncla(ancla, tope) {
      const db = admin.firestore(getAdminApp());
      const snap = await db
        .collection('products')
        .where('searchTerms', 'array-contains', ancla)
        .limit(tope)
        .get();
      return snap.docs.map((d) => productoDe(d.id, d.data()));
    },
    async paginaCatalogo(tope, cursor) {
      const db = admin.firestore(getAdminApp());
      let q = db
        .collection('products')
        .where('active', '==', true)
        .orderBy('createdAt', 'desc')
        .limit(tope + 1);
      if (cursor) {
        // PATRÓN 5.92e de la tienda: cursor por SNAPSHOT (el __name__ entra
        // como desempate implícito de Firestore y los lazos de createdAt de
        // los lotes de importación NO se pierden ni se duplican). Si el doc
        // del cursor fue borrado, respaldo por valor (1 orderBy = 1 valor).
        const docCursor = await db.collection('products').doc(cursor.id).get();
        q = docCursor.exists ? q.startAfter(docCursor) : q.startAfter(cursor.createdAt);
      }
      const snap = await q.get();
      const docs = snap.docs.map((d) => productoDe(d.id, d.data()));
      // Se pidieron tope+1: si vinieron todos, hay página siguiente.
      const hayMas = docs.length > tope;
      return { docs: docs.slice(0, tope), hayMas };
    },
    async variantesDe(productId) {
      const db = admin.firestore(getAdminApp());
      const snap = await db.collection(`products/${productId}/variants`).limit(10).get();
      return snap.docs.map((d) => varianteDe(d.id, d.data()));
    },
    async variantePorSku(sku) {
      const db = admin.firestore(getAdminApp());
      for (const intento of [sku, sku.toUpperCase()]) {
        const snap = await db.collectionGroup('variants').where('sku', '==', intento).limit(3).get();
        for (const d of snap.docs) {
          const padreRef = d.ref.parent.parent;
          if (!padreRef) continue;
          const padre = await padreRef.get();
          if (!padre.exists || padre.data()?.['active'] !== true) continue;
          return {
            variante: varianteDe(d.id, d.data()),
            producto: productoDe(padre.id, padre.data() ?? {}),
          };
        }
      }
      return null;
    },
    async categorias() {
      if (cacheCategorias && Date.now() - cacheCategorias.ts < CACHE_CATEGORIAS_MS) return cacheCategorias.mapa;
      const db = admin.firestore(getAdminApp());
      const snap = await db.collection('categories').where('active', '==', true).limit(200).get();
      const mapa = new Map<string, string>();
      snap.docs.forEach((d) => mapa.set(d.id, String(d.data()['name'] ?? '')));
      cacheCategorias = { mapa, ts: Date.now() };
      return mapa;
    },
    async tasaBcv() {
      if (cacheTasa && Date.now() - cacheTasa.ts < CACHE_TASA_MS) return cacheTasa.tasa;
      const db = admin.firestore(getAdminApp());
      const snap = await db.doc('rates/bcv').get();
      const usd = Number(snap.data()?.['usdToVes'] ?? 0);
      const tasa: TasaApi | null =
        snap.exists && usd > 0
          ? { usdToVes: usd, fechaValor: String(snap.data()?.['fechaValor'] ?? '') || null }
          : null;
      cacheTasa = { tasa, ts: Date.now() };
      return tasa;
    },
    async consumirPresupuesto(estimacion) {
      return consumirPresupuestoReal(estimacion, presupuesto, new Date());
    },
  };
}

/** Proyección DEFENSIVA del doc de Firestore: solo campos conocidos, tipados. */
function productoDe(id: string, data: Record<string, unknown>): DocProductoApi {
  return {
    id,
    code: typeof data['code'] === 'string' ? data['code'] : undefined,
    name: String(data['name'] ?? ''),
    brand: String(data['brand'] ?? ''),
    categoryId: String(data['categoryId'] ?? ''),
    basePriceUsd: Number(data['basePriceUsd'] ?? 0),
    stockTotal: Number(data['stockTotal'] ?? 0),
    active: data['active'] === true,
    searchTerms: Array.isArray(data['searchTerms']) ? data['searchTerms'].map(String) : [],
    slug: String(data['slug'] ?? ''),
    createdAt: Number(data['createdAt'] ?? 0),
    descripcion: String(data['description'] ?? ''),
  };
}

function varianteDe(id: string, data: Record<string, unknown>): DocVarianteApi {
  return {
    id,
    sku: String(data['sku'] ?? ''),
    name: String(data['name'] ?? ''),
    priceUsd: Number(data['priceUsd'] ?? 0),
    stock: Number(data['stock'] ?? 0),
    active: data['active'] !== false,
  };
}

/* ─────────────────────────── Capa HTTP ─────────────────────────── */

const STATUS_BY_CODE: Record<string, number> = {
  'invalid-argument': 400,
  'failed-precondition': 400,
  'unauthenticated': 401,
  'permission-denied': 403,
  'not-found': 404,
  'already-exists': 409,
  'resource-exhausted': 429,
  'internal': 500,
  'unavailable': 503,
};

function json(status: number, body: unknown, cacheSegundos: number | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': cacheSegundos ? `public, max-age=${cacheSegundos}` : 'no-store',
      'Access-Control-Allow-Origin': '*',
    },
  });
}

function errorResponse(e: unknown): Response {
  const code = e instanceof HttpsError ? e.code : 'internal';
  const message = e instanceof Error && code !== 'internal' ? e.message : 'Error interno.';
  const status = STATUS_BY_CODE[code] ?? 500;
  if (status >= 500) console.error('[apiConsulta]', (e as Error)?.message ?? e);
  return json(status, { error: { code, message } }, null);
}

export interface DepsApiConsulta {
  repo: RepoConsulta;
  /** Llave configurada (en producción: env API_CONSULTA_KEY). */
  clave: string | undefined;
  /** Rate limit por IP (default enforceRateLimit; los tests lo anulan). */
  limitarIp: (ip: string) => Promise<void>;
}

/** Repo por defecto (UNA instancia por función caliente → caches vivos). */
let repoInstancia: RepoConsulta | null = null;
function repoPorDefecto(): RepoConsulta {
  if (!repoInstancia) {
    const presupuesto = Number(process.env['API_PRESUPUESTO_LECTURAS'] ?? '') || PRESUPUESTO_LECTURAS_DEFAULT;
    repoInstancia = crearRepoConsulta(presupuesto);
  }
  return repoInstancia;
}

/**
 * Manejador HTTP completo del endpoint público:
 * CORS → clave → rate limit por IP → presupuesto diario → core → JSON.
 */
export async function handleProductos(
  req: Request,
  deps?: Partial<DepsApiConsulta>,
): Promise<Response> {
  const clave = deps?.clave ?? process.env['API_CONSULTA_KEY'];
  const repo = deps?.repo ?? repoPorDefecto();
  // Por defecto, el rate limit reutiliza enforceRateLimit (ratelimit.ts, 6.4),
  // que usa admin.firestore() SIN argumento (app por defecto). En el resto de
  // las funciones eso funciona porque el core ya pasó por getAdminApp(); aquí
  // el rate limit es lo PRIMERO que toca Firestore tras validar la clave →
  // hay que inicializar el Admin SDK ANTES (getAdminApp() es idempotente y
  // cachea la instancia). Los tests siempre inyectan limitarIp → no lo
  // ejecutan (100% node, sin credenciales). Descubierto en netlify dev
  // 2026-12-24: sin esta línea, toda llamada con clave válida respondía 500
  // «The default Firebase app does not exist» antes de llegar a las lecturas.
  const limitarIp =
    deps?.limitarIp ??
    (async (ip: string) => {
      getAdminApp();
      await enforceRateLimit({
        bucket: 'apiconsulta',
        identity: ip,
        max: RATE_IP_MAX,
        windowMs: RATE_IP_VENTANA_MS,
      });
    });

  try {
    if (req.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'Access-Control-Allow-Headers': 'x-api-key, content-type',
          'Access-Control-Max-Age': '86400',
        },
      });
    }
    if (req.method !== 'GET') {
      throw new HttpsError('invalid-argument', 'Método no permitido: usa GET.');
    }

    // 1) LLAVE (solo cabecera; jamás querystring para no quedar en logs).
    const recibida = req.headers.get('x-api-key');
    if (!recibida) {
      throw new HttpsError('unauthenticated', 'Falta la cabecera x-api-key.');
    }
    if (!clave) {
      // Fail closed con mensaje accionable (mismo espíritu que crypto.ts).
      throw new HttpsError(
        'failed-precondition',
        'API_CONSULTA_KEY no configurada: Netlify → Site configuration → Environment variables → añade API_CONSULTA_KEY → redeploy.',
      );
    }
    if (!verificarClave(recibida, clave)) {
      throw new HttpsError('permission-denied', 'Clave inválida.');
    }

    // 2) RATE LIMIT por IP (30/min; mismo patrón counters/ de 6.4).
    const ip =
      req.headers.get('x-nf-client-connection-ip') ??
      req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
      'anon';
    await limitarIp(ip);

    // 3) PARÁMETROS.
    const url = new URL(req.url);
    const data: Record<string, unknown> = {};
    url.searchParams.forEach((v, k) => {
      data[k] = v;
    });
    const params = parsearParams(data);

    // 4) PRESUPUESTO diario de lecturas (pre-carga conservadora).
    const hayAncla = params.recurso === 'buscar' ? anclaDe(params.q) !== null : false;
    const limiteEst = params.recurso === 'catalogo' ? params.limiteCatalogo : params.limiteBusqueda;
    const estimacion = estimarLecturas(params.recurso, limiteEst, hayAncla);
    const presupuestoRes = await repo.consumirPresupuesto(estimacion);
    if (!presupuestoRes.ok) {
      throw new HttpsError(
        'resource-exhausted',
        'Presupuesto diario de consultas agotado: la tienda protege su cupo. Intenta mañana.',
      );
    }

    // 5) CORE (solo lectura) y respuesta.
    const resultado = await coreApiConsulta(params, repo);
    if (params.recurso === 'estado') {
      // La prueba de conexión no gasta lecturas y explica el uso del endpoint.
      return json(
        200,
        {
          result: {
            ok: true,
            servicio: SERVICIO_API,
            version: VERSION_API,
            ts: resultado.meta.ts,
            lecturasRestantes: presupuestoRes.restante,
            uso: {
              buscar: '?q={nombre|marca|codigo}&limite=12',
              producto: '?codigo={code} | ?sku={sku}',
              catalogo: '?recurso=catalogo&limite=20&cursor={del meta}',
            },
          },
        },
        60,
      );
    }
    return json(200, { result: resultado }, 60);
  } catch (e) {
    return errorResponse(e);
  }
}
