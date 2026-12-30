/**
 * SPOT 24 · 5.95 · Búsqueda de verdad: nombre, varias palabras y CÓDIGO.
 *
 * Pedido del dueño: en la tienda se debe encontrar CUALQUIER producto — por
 * nombre, por varias palabras y POR CÓDIGO (los trabajadores y el admin buscan
 * «ES800033» o «RK641395»); sin anunciar nada al cliente: la barra se ve igual.
 *
 * Por qué no bastaba el mecanismo anterior (searchTerms array-contains):
 *  · El código NO vive en searchTerms (solo palabras del nombre): buscar un
 *    código devolvía SIEMPRE cero resultados.
 *  · Varias palabras («terminal aveo») nunca casan: array-contains exige el
 *    término COMPLETO como UN token exacto del arreglo.
 *
 * Estrategia (sin índices nuevos y sin tocar datos):
 *  · CÓDIGO → consulta de prefijo `code >= T && code <= T+\uf8ff`: usa el
 *    índice automático de un campo (un orderBy en otro campo exigiría un
 *    índice compuesto que no existe — el orden se resuelve en código).
 *  · NOMBRE → el token MÁS LARGO manda como ancla del array-contains y el
 *    resto de las palabras se exige en código dentro de la página leída. La
 *    paginación queda correcta: el índice entrega TODOS los documentos que
 *    contienen el ancla, en orden; el filtro en código solo oculta los que no
 *    cumplen las demás palabras (la página puede venir algo más vacía, jamás
 *    con huecos ni repetidos).
 *
 * Todo puro y sin dependencias de Firebase para poder probarlo en vitest.
 */

import type { Product, CatalogQuery } from '../types';

/** Quita acentos y baja a minúsculas (igual que normalizeSearchTerm). */
export function sinAcentos(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

/** Palabras del término ya normalizado (sin acentos, separadas por espacio). */
export function tokensDe(q: string): string[] {
  return sinAcentos(q).trim().split(/\s+/).filter(Boolean);
}

/**
 * Ancla del array-contains: el token más LARGO con 3+ letras (los tokens de
 * searchTerms son palabras de 3+ caracteres). null si ninguna palabra llega a
 * 3 — entonces la búsqueda por nombre no puede aportar nada.
 */
export function anclaDe(q: string): string | null {
  const validos = tokensDe(q).filter((t) => t.length >= 3);
  if (!validos.length) return null;
  return validos.reduce((a, b) => (b.length > a.length ? b : a));
}

/**
 * ¿El producto cumple TODAS las palabras de la búsqueda? (la del ancla viene
 * garantizada por el índice; aquí se exigen las demás). Se busca como subcadena
 * del nombre, marca, código, términos y slug — sin acentos.
 */
export function pasaTodosLosTokens(p: Product, tokens: string[]): boolean {
  const paja = sinAcentos(
    `${p.name} ${p.brand} ${p.code ?? ''} ${p.searchTerms.join(' ')} ${p.slug}`,
  );
  return tokens.every((t) => t.length < 3 || paja.includes(t));
}

/**
 * Términos de código a probar, en orden: tal cual (respeta guiones, porque el
 * código guardado puede traerlos) y «pelado» (solo letras y números, para
 * «es-800033» escrito sin el guion). Menos de 2 caracteres → nada que buscar.
 */
export function terminosDeCodigo(q: string): string[] {
  const base = q.trim().toUpperCase().replace(/\s+/g, ' ');
  if (base.length < 2) return [];
  const pelado = base.replace(/[^A-Z0-9]/g, '');
  if (pelado.length >= 2 && pelado !== base) return [base, pelado];
  return [base];
}

/**
 * Filtros del catálogo aplicados en código (para los resultados por código,
 * que llegan de una consulta SIN orderBy y sin cláusulas combinadas).
 */
export function pasaFiltros(p: Product, f: CatalogQuery): boolean {
  if (f.categoryIds?.length) {
    if (!f.categoryIds.includes(p.categoryId)) return false;
  } else if (f.categoryId && p.categoryId !== f.categoryId) {
    return false;
  }
  if (f.inStockOnly && p.stockTotal <= 0) return false;
  if (f.minPriceUsd !== undefined && p.basePriceUsd < f.minPriceUsd) return false;
  if (f.maxPriceUsd !== undefined && p.basePriceUsd > f.maxPriceUsd) return false;
  return true;
}

/* ────────────────── 5.168 · Fusión de la búsqueda: código + nombre ──────────────────
 * Bug corregido: desde 5.95, si el término casaba por CÓDIGO la búsqueda se
 * CORTABA ahí («if (porCodigo.length) return …; hasMore: false»). Con el
 * catálogo real eso ocultaba resultados en 25 búsquedas: «forro» mostraba 12
 * de 20 (17 productos tienen código que empieza por FORRO; los 3 FORRO CUERO
 * solo casan por nombre) y SIN «Cargar más». Ahora código y nombre se
 * combinan, sin duplicados y con paginación propia por offset. */

/** Tope de seguridad por fuente (código / ancla) en la búsqueda fusionada. */
export const TOPE_FUENTE_BUSQUEDA = 120;

/**
 * 5.168c · Margen de INACTIVOS que se suma al tope del ancla en cada página.
 * Entre los docs que Firestore entrega (array-contains, sin filtro active —
 * exige índice compuesto que no existe) hay inactivos que el filtro en código
 * descarta: sin margen cada página entrega menos de pageSize y «Cargar más»
 * se dispara muchas veces (el dueño lo vio: «aceite» pedía 17 clics).
 * Lecturas reales: min(docs con el token, tope) — el margen nunca lee de más.
 */
export const MARGEN_INACTIVOS_ANCLA = 30;

/**
 * 5.168c · Offset REAL para el cursor: solo lo que se MOSTRÓ. La ventana de
 * Firestore trae inactivos que el filtro en código descarta, así que una página
 * puede entregar menos de pageSize; si el cursor saltara offset+pageSize
 * completo, los items que quedaban después del hueco se perdían para siempre
 * («forro» terminaba en 18 de 20 y «aceite» en 16 de 42 con «Cargar más»
 * agotado). Con el offset real la página siguiente retoma EXACTAMENTE donde
 * quedó la pantalla: cero huecos y cero repetidos.
 */
export function siguienteOffset(offset: number, entregados: number): number {
  return offset + Math.max(0, Math.floor(entregados));
}

/**
 * 5.168c · «Cargar más»: quedan items por mostrar O la fuente del ancla llegó
 * a su tope crudo y AÚN puede crecer (raw >= tope con tope < topeMax — activos
 * ocultos tras inactivos, patrón 5.149). Con el tope ya clampado a topeMax la
 * fuente no puede aportar más: corta de una vez y jamás hay «Cargar más»
 * infinito con páginas vacías.
 */
export function decideHasMore(
  fusionTotal: number,
  offset: number,
  entregados: number,
  rawAncla: number,
  topeAncla: number,
  topeMax = TOPE_FUENTE_BUSQUEDA,
): boolean {
  const fin = offset + Math.max(0, Math.floor(entregados));
  if (fusionTotal > fin) return true;
  return rawAncla >= topeAncla && topeAncla < topeMax;
}

/**
 * Cursor de la búsqueda fusionada: offset en código («off-24»).
 * NUNCA choca con el cursor del listado «createdAt|id» en base64: el
 * decodeCursor del servicio usa atob y con «off-24» lanza → null; y aquí el
 * formato ^off-\d+$ no matchea base64 de ese estilo. Dos mundos separados.
 */
export function encodeCursorOffset(offset: number): string {
  return `off-${Math.max(0, Math.floor(offset))}`;
}

/** null / basura / cursor del listado → 0 (primera página). Puro. */
export function decodeCursorOffset(cursor: string | null | undefined): number {
  const m = /^off-(\d+)$/.exec(cursor ?? '');
  return m ? Number(m[1]) : 0;
}

/**
 * Fusión 5.168: los resultados por CÓDIGO van al frente (precisión del
 * trabajador que pega un código: su producto encabeza) y después los que
 * casan por NOMBRE, sin duplicar: un producto cuyo código empieza por el
 * término Y cuyo nombre lo lleva solo entra una vez (el de código).
 * Cada lista llega ya filtrada y ordenada; se conserva el orden interno.
 * Pura y genérica: la usa la tienda (Product) y es el patrón que replica la
 * API del agente (fusionarPorId en apiConsulta.ts).
 */
export function fusionarResultados<T extends { id: string }>(codigo: T[], nombre: T[]): T[] {
  const vistos = new Set<string>();
  const salida: T[] = [];
  for (const p of [...codigo, ...nombre]) {
    if (vistos.has(p.id)) continue;
    vistos.add(p.id);
    salida.push(p);
  }
  return salida;
}
