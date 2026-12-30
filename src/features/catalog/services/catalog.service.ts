/**
 * Módulo catalog · Capa de servicios.
 * Único punto de acceso a Firestore para el catálogo (sección 4.3).
 * Consultas SIEMPRE con límite (7.1).
 */
import {
  collection, doc, getDoc, getDocs, getCountFromServer,
  limit as fbLimit, onSnapshot, orderBy, query, startAfter,
  where, type DocumentData, type QueryDocumentSnapshot, type Query,
} from 'firebase/firestore';
import { loadFirebase } from '@/shared/lib/firebase';
import { logger } from '@/shared/lib/logger';
import { normalizeCategoryList } from '@/shared/lib/categoryTree';
import { aMillis, dedupePorId } from '@/shared/lib/tiempos';
import {
  anclaDe,
  decideHasMore,
  decodeCursorOffset,
  encodeCursorOffset,
  fusionarResultados,
  MARGEN_INACTIVOS_ANCLA,
  pasaFiltros,
  pasaTodosLosTokens,
  siguienteOffset,
  terminosDeCodigo,
  tokensDe,
  TOPE_FUENTE_BUSQUEDA,
} from '../lib/busqueda';
import { consultaSoloActivos } from '../lib/listado';
import type { CatalogQuery, Product } from '../types';
import type { Page } from '@/shared/types';
import type { CategoryDef } from '@/shared/constants/categories';

const PRODUCTS = 'products';
const PAGE_SIZE_MAX = 48;

/* ────────────────────────── Firestore helpers ────────────────────────── */

// Ronda 5.92e: createdAt puede llegar como Timestamp de Firestore (serverTimestamp,
// usado por el importador de inventario y por el panel) o como número (Date.now()).
// Antes se castaba a number y con Timestamp el cursor encodaba NaN → decodeCursor
// devolvía null → la página 2 iba SIN startAfter y repetía la página 1 (llaves
// duplicadas de React y «Cargar más» infinito). aMillis normaliza ambos formatos.
function encodeCursor(docSnap: QueryDocumentSnapshot<DocumentData>): string {
  return btoa(`${aMillis(docSnap.get('createdAt'))}|${docSnap.id}`);
}

function decodeCursor(cursor: string): { createdAt: number; id: string } | null {
  try {
    const [createdAt, id] = atob(cursor).split('|');
    const ts = Number(createdAt);
    if (!Number.isFinite(ts) || !id) return null;
    return { createdAt: ts, id };
  } catch {
    return null;
  }
}

/**
 * Cursor de la página siguiente (ronda 5.92e). Patrones:
 *  · SNAPSHOT (preferido): startAfter(docSnapshot) incluye el __name__ como
 *    desempate implícito de Firestore — imprescindible cuando varios productos
 *    comparten el MISMO createdAt (la importación crea los 72 en un lote).
 *  · VALOR (respaldo si el doc del cursor fue borrado entre páginas):
 *    startAfter(createdAt) — 1 valor = 1 orderBy, aridad válida.
 * NUNCA startAfter(valor, id) con un solo orderBy: «Too many arguments
 * provided to startAfter()» (el bug que el fix de aMillis destapó: antes el
 * cursor era NaN→null y esta línea ni se ejecutaba).
 */
async function clausulaCursor(fb: NonNullable<Awaited<ReturnType<typeof loadFirebase>>>, c: { createdAt: number; id: string }) {
  const ds = await getDoc(doc(fb.db, PRODUCTS, c.id));
  if (ds.exists()) return startAfter(ds);
  return startAfter(c.createdAt);
}

async function buildProductsQuery(
  q: CatalogQuery,
  base: Query<DocumentData>,
  fb: NonNullable<Awaited<ReturnType<typeof loadFirebase>>>,
  // 5.168 · tope EXPLÍCITO: la búsqueda fusionada pide ventanas que crecen
  // con la página (offset + pageSize + 1) y no caben en el clamp del listado.
  limite: number,
): Promise<Query<DocumentData>> {
  const clauses: Parameters<typeof query>[1][] = [];
  // categoryIds (varios ids con `in`) queda como soporte GENÉRICO de la API:
  // desde 5.78c la tienda NO lo usa — cada categoría filtra solo lo suyo
  // (categoryId ==). Ningún caller lo pasa hoy.
  if (q.categoryIds?.length) clauses.push(where('categoryId', 'in', q.categoryIds.slice(0, 30)));
  else if (q.categoryId) clauses.push(where('categoryId', '==', q.categoryId));
  if (q.minPriceUsd !== undefined) clauses.push(where('basePriceUsd', '>=', q.minPriceUsd));
  if (q.maxPriceUsd !== undefined) clauses.push(where('basePriceUsd', '<=', q.maxPriceUsd));
  if (q.inStockOnly) clauses.push(where('stockTotal', '>', 0));
  if (q.q) clauses.push(where('searchTerms', 'array-contains', q.q));
  // 5.149 · El bloque de INACTIVOS a la cabeza (altas del importador «Solo
  // stock»: nacen activo=false, sin categoría y con createdAt de la
  // importación) dejaba páginas vacías tras el filtro en código: «Recién
  // llegados» vacío y «Cargar más» a ciegas. Donde el índice compuesto YA
  // existe (sin búsqueda ni precio/stock — ver consultaSoloActivos), el
  // activo va EN la consulta y cada página trae solo productos vendibles.
  // El cursor por snapshot (startAfter(doc)) sigue válido: cambia el índice,
  // no la posición. En los combos sin índice queda el filtro en código.
  if (consultaSoloActivos(q)) clauses.push(where('active', '==', true));
  clauses.push(orderBy('createdAt', 'desc'));
  if (q.cursor) {
    const c = decodeCursor(q.cursor);
    // 5.92e: cursor por snapshot (desempate por documento implícito) — ver clausulaCursor.
    if (c) clauses.push(await clausulaCursor(fb, c));
  }
  clauses.push(fbLimit(Math.max(1, limite)));
  return query(base, ...clauses);
}

function mapProduct(id: string, data: DocumentData): Product {
  return {
    id,
    slug: String(data.slug ?? id),
    name: String(data.name ?? ''),
    brand: String(data.brand ?? ''),
    description: String(data.description ?? ''),
    categoryId: String(data.categoryId ?? ''),
    basePriceUsd: Number(data.basePriceUsd ?? 0),
    images: Array.isArray(data.images) ? (data.images as string[]) : [],
    searchTerms: Array.isArray(data.searchTerms) ? (data.searchTerms as string[]) : [],
    stockTotal: Number(data.stockTotal ?? 0),
    variantCount: Number(data.variantCount ?? 0),
    active: Boolean(data.active),
    // 5.92e: acepta número epoch-ms Y Timestamp de Firestore (jamás NaN).
    createdAt: aMillis(data.createdAt),
    updatedAt: aMillis(data.updatedAt),
    // 5.98 · Vitrina que vende: unidades entregadas (punto C) y rating de
    // reseñas visibles (punto G). Campos opcionales: productos sin ellos = 0.
    vendidosTotal: data['vendidosTotal'] !== undefined ? Number(data['vendidosTotal']) : undefined,
    ratingAvg: data['ratingAvg'] !== undefined ? Number(data['ratingAvg']) : undefined,
    ratingCount: data['ratingCount'] !== undefined ? Number(data['ratingCount']) : undefined,
  };
}

/* ───────────────────────────── API pública ───────────────────────────── */

/** Mapa de un documento de categoría (compartido por lectura y vigía en vivo).
 *  code y parentId quedan afinados por normalizeCategoryList (shared/lib/categoryTree). */
function mapCategory(id: string, c: DocumentData): CategoryDef {
  return {
    id,
    code: '',
    name: String(c.name ?? ''),
    tagline: String(c.tagline ?? ''),
    imageUrl: typeof c.imageUrl === 'string' && c.imageUrl ? c.imageUrl : undefined,
    active: c.active !== false,
    parentId: typeof c.parentId === 'string' && c.parentId ? c.parentId : '',
  };
}

/**
 * Categorías desde Firestore (gestionadas por el admin).
 * SIN respaldo demo: si la colección está vacía o aún no hay conexión, se
 * devuelve [] y la tienda muestra solo el chip «Todas» hasta que el admin
 * cree sus categorías reales.
 */
export async function listCategories(): Promise<CategoryDef[]> {
  try {
    const fb = await loadFirebase();
    if (!fb) return [];
    const snap = await getDocs(
      query(collection(fb.db, 'categories'), orderBy('createdAt', 'asc'), fbLimit(60)),
    );
    if (snap.empty) return [];
    return normalizeCategoryList(
      snap.docs
        .map((d) => mapCategory(d.id, d.data()))
        .filter((c) => c.name && c.active !== false),
    );
  } catch {
    return [];
  }
}

/**
 * Conteo de productos activos de una rama: la categoría + sus subcategorías
 * (ronda 5.76). La consulta usa `in` con la misma forma que el listado.
 */
export async function countByCategory(categoryId: string, extraIds: string[] = []): Promise<number> {
  const fb = await loadFirebase();
  if (!fb) return 0;
  const ids = [...new Set([categoryId, ...extraIds])].slice(0, 30);
  const snap = await getCountFromServer(
    query(collection(fb.db, PRODUCTS), where('categoryId', 'in', ids), where('active', '==', true)),
  );
  return snap.data().count;
}

/**
 * 5.95 · Búsqueda por CÓDIGO (prefijo): «ES800033», «es-800033» o «es800».
 * Consulta de rango sobre `code` SIN orderBy (índice automático de un campo;
 * un orderBy en otro campo exigiría un índice compuesto que no existe — el
 * orden se resuelve aquí). Respeta los filtros activos (categoría, stock,
 * precio) filtrando en código.
 *
 * 5.168 · Ya NO decide el resultado final (eso lo hace la fusión de
 * listadoBusqueda) y ya NO corta al primer término con coincidencias: reúne
 * los dos términos (tal cual + pelado) sin duplicar, con tope explícito y
 * devolviendo el conteo RAW de Firestore para el hasMore conservador.
 *
 * 5.168b · El orden de salida es el DEL ÍNDICE (code ASC) y DEBE serlo: la
 * paginación por offset re-consulta con ventanas que crecen (13 → 25 → …) y
 * la página 1 solo es prefijo de la página 2 si la secuencia NO se reordena
 * en el medio. Ver el comentario del return (bug «forro»: reordenar por
 * createdAt reshuffleaba cada página → repetidos y productos ocultos).
 */
async function buscarPorCodigo(
  fb: NonNullable<Awaited<ReturnType<typeof loadFirebase>>>,
  term: string,
  filtros: CatalogQuery,
  tope: number,
): Promise<{ items: Product[]; raw: number }> {
  let raw = 0;
  const recogidos: Product[] = [];
  for (const t of terminosDeCodigo(term)) {
    try {
      const snap = await getDocs(query(
        collection(fb.db, PRODUCTS),
        where('code', '>=', t),
        where('code', '<=', `${t}\uf8ff`),
        fbLimit(tope),
      ));
      raw = Math.max(raw, snap.docs.length);
      recogidos.push(
        ...snap.docs
          .map((d) => mapProduct(d.id, d.data()))
          .filter((p) => p.active && pasaFiltros(p, filtros)),
      );
    } catch (e) {
      // Caída al camino por tokens: jamás debe romper la búsqueda normal.
      logger.warn('búsqueda por código falló', e);
    }
  }
  return {
    // 5.168b · SIN reordenar. La ventana de Firestore (rango code ASC, sin
    // orderBy, limit tope) es PREFIJO de la ventana siguiente (tope crece
    // 13 → 25 → …); reordenar por createdAt aquí —como en la primera versión
    // de 5.168— cambiaba la secuencia entre páginas: la página 2 repetía
    // items de la 1 y los más nuevos del prefijo jamás se mostraban (el dueño
    // veía 17 de 20 forros tras agotar «Cargar más»). La API del agente nunca
    // reordenó su camino código — por eso ella sí entregó los 20 limpios.
    // El orden visible queda: coincidencias por código en orden alfabético de
    // código (mismo orden que la API) + los de nombre al final por fecha.
    items: dedupePorId(recogidos),
    raw,
  };
}

/**
 * 5.168 · Ancla de NOMBRE con tope explícito y conteo RAW. Misma consulta de
 * siempre (array-contains + filtros EN la consulta + orderBy createdAt desc —
 * ver buildProductsQuery), pero sin el límite del listado: la fusión pide
 * ventanas que crecen con la página.
 */
async function buscarPorAnclaTienda(
  fb: NonNullable<Awaited<ReturnType<typeof loadFirebase>>>,
  filtros: CatalogQuery,
  tokens: string[],
  tope: number,
): Promise<{ items: Product[]; raw: number }> {
  const base = collection(fb.db, PRODUCTS);
  const snap = await getDocs(await buildProductsQuery({ ...filtros, cursor: undefined }, base, fb, tope));
  const docs = snap.docs;
  let items = docs.map((d) => mapProduct(d.id, d.data())).filter((p) => p.active);
  if (tokens.length > 1) items = items.filter((p) => pasaTodosLosTokens(p, tokens));
  return { items, raw: docs.length };
}

/**
 * 5.168 · BÚSQUEDA FUSIONADA: CÓDIGO (prefijo) y NOMBRE (ancla) combinados.
 *
 * El bug: 5.95 cortaba la búsqueda cuando el código casaba («forro» → 17
 * productos con código FORRO… → 12 mostrados, sin «Cargar más», y los 3
 * FORRO CUERO —que solo casan por nombre— jamás aparecían).
 *
 * Ahora: dos consultas → fusión sin duplicados (código al frente) → página
 * por OFFSET REAL en código sobre la lista fusionada (5.168c: el cursor solo
 * avanza lo MOSTRADO — las ventanas de Firestore traen inactivos que el filtro
 * en código descarta y saltar pageSize completo enterraba items: «forro»
 * terminaba en 18 de 20 y «aceite» en 16 de 42 tras agotar «Cargar más»).
 * 5.168c · CÓDIGO SIEMPRE completo (tope fijo): la fusión de la página 1 es
 * prefijo de la página 2 — sin repetidos ni huecos. ANCLA con tope creciente
 * + margen de inactivos: las páginas llegan llenas y «Cargar más» convergen
 * en pocas páginas. hasMore (5.168c): quedan items por mostrar O el ancla
 * llegó a su tope crudo Y aún puede crecer (patrón 5.149).
 * Costo de lecturas por página: código = docs que EXISTEN en el rango (techo
 * 120) + ancla = docs con el token (techo offset+pageSize+1+30) — el limit
 * nunca lee de más.
 */
async function listadoBusqueda(
  fb: NonNullable<Awaited<ReturnType<typeof loadFirebase>>>,
  q: CatalogQuery,
  pageSize: number,
): Promise<Page<Product>> {
  const term = q.q ?? '';
  // 5.168c · offset del cursor, blindado a 2×tope (el cursor lo genera este
  // mismo código: off-0..240; basura ajena → 0 por decodeCursorOffset).
  const offset = Math.min(decodeCursorOffset(q.cursor), TOPE_FUENTE_BUSQUEDA * 2);

  // 1) CÓDIGO con tope FIJO (completo): la fusión de la página 1 queda como
  //    PREFIJO de la fusión de cualquier página siguiente — requisito del
  //    paginado por offset (sin repetidos ni huecos entre páginas). Si el
  //    tope creciera página a página, los código nuevos se insertaban en
  //    medio de lo ya mostrado (bug de la rev A en otra forma). Lecturas
  //    reales = docs que EXISTEN en el rango: el limit es techo, no meta.
  const porCodigo = await buscarPorCodigo(fb, term, q, TOPE_FUENTE_BUSQUEDA);

  // 2) NOMBRE: ancla + resto de palabras exigidas en código. Sin ancla (todas
  //    las palabras <3 letras) la búsqueda por nombre no aporta nada.
  //    5.168c · tope creciente + MARGEN de inactivos: la ventana de Firestore
  //    trae inactivos que el filtro en código descarta y sin margen las
  //    páginas salen medio vacías («forro» pág 1 traía 4 activos de 13).
  const tokens = tokensDe(term);
  const ancla = anclaDe(term);
  let porAncla: Product[] = [];
  let rawAncla = 0;
  if (ancla) {
    const topeAncla = Math.min(offset + pageSize + 1 + MARGEN_INACTIVOS_ANCLA, TOPE_FUENTE_BUSQUEDA);
    const r = await buscarPorAnclaTienda(fb, { ...q, q: ancla }, tokens, topeAncla);
    porAncla = r.items;
    rawAncla = r.raw;

    // 3) FUSIÓN + ventana por offset REAL.
    const fusion = fusionarResultados(porCodigo.items, porAncla);
    const items = fusion.slice(offset, offset + pageSize);
    const siguiente = siguienteOffset(offset, items.length);
    const hasMore = decideHasMore(fusion.length, offset, items.length, rawAncla, topeAncla);
    return {
      items,
      cursor: hasMore ? encodeCursorOffset(siguiente) : null,
      hasMore,
    };
  }

  // Sin ancla: solo el camino de código, misma ventana por offset real.
  const fusion = fusionarResultados(porCodigo.items, []);
  const items = fusion.slice(offset, offset + pageSize);
  const siguiente = siguienteOffset(offset, items.length);
  const hasMore = fusion.length > siguiente;
  return {
    items,
    cursor: hasMore ? encodeCursorOffset(siguiente) : null,
    hasMore,
  };
}

/**
 * Página por cursor (default 12, máximo 48).
 * 5.95 · Con término de búsqueda: CÓDIGO (prefijo) y NOMBRE (ancla + resto de
 * palabras exigidas en código).
 * 5.168 · SIN el corto-circuito de 5.95: código y nombre se FUSIONAN (código
 * al frente, sin duplicados) y la búsqueda pagina por offset con «Cargar más»
 * real — ver listadoBusqueda. Sin término: listado de siempre, cursor snapshot.
 */
export async function listProducts(q: CatalogQuery): Promise<Page<Product>> {
  const pageSize = Math.min(Math.max(q.pageSize || 12, 1), PAGE_SIZE_MAX);

  const fb = await loadFirebase();
  if (!fb) return { items: [], cursor: null, hasMore: false };

  // 5.168 · Con término de búsqueda: FUSIÓN código + nombre con paginación
  // propia por offset (antes: corto-circuito por código que ocultaba resultados).
  if (q.q) return await listadoBusqueda(fb, q, pageSize);

  const base = collection(fb.db, PRODUCTS);
  const snap = await getDocs(await buildProductsQuery({ ...q, pageSize }, base, fb, pageSize));
  const docs = snap.docs;
  // El catálogo público solo muestra activos (se filtra en código para no exigir
  // índices compuestos nuevos; la paginación por cursor no se ve afectada).
  const items = docs.map((d) => mapProduct(d.id, d.data())).filter((p) => p.active);
  const last = docs[docs.length - 1];
  return {
    items,
    cursor: snap.docs.length === pageSize && last ? encodeCursor(last) : null,
    hasMore: snap.docs.length === pageSize,
  };
}

function deaccentLocal(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

/** Normaliza término de búsqueda al token esperado por searchTerms. */
export function normalizeSearchTerm(input: string): string {
  return deaccentLocal(input.trim()).replace(/\s+/g, ' ');
}

export async function getProductBySlug(slug: string): Promise<Product | null> {
  const fb = await loadFirebase();
  if (!fb) return null;
  const snap = await getDocs(
    query(collection(fb.db, PRODUCTS), where('slug', '==', slug), fbLimit(1)),
  );
  const first = snap.docs[0];
  // Producto inactivo = inexistente para el público (enlace directo/indexado no filtra).
  const p = first ? mapProduct(first.id, first.data()) : null;
  return p && p.active ? p : null;
}

export async function getVariants(productId: string): Promise<import('../types').ProductVariant[]> {
  const fb = await loadFirebase();
  if (!fb) return [];
  const snap = await getDocs(
    query(collection(fb.db, PRODUCTS, productId, 'variants'), orderBy('priceUsd', 'asc'), fbLimit(24)),
  );
  return snap.docs.map((d) => {
    const v = d.data();
    return {
      id: d.id,
      name: String(v.name ?? ''),
      sku: String(v.sku ?? ''),
      priceUsd: Number(v.priceUsd ?? 0),
      stock: Number(v.stock ?? 0),
      active: v.active !== false,
    };
  });
}

/** Suscripción en vivo al stock del producto (página de detalle). */
export function subscribeProduct(
  productId: string,
  cb: (p: Product | null) => void,
): () => void {
  let unsub: (() => void) | null = null;
  let cancelled = false;
  void loadFirebase().then((fb) => {
    if (!fb || cancelled) return;
    unsub = onSnapshot(
      doc(fb.db, PRODUCTS, productId),
      (snap) => cb(snap.exists() ? mapProduct(snap.id, snap.data()) : null),
      () => cb(null),
    );
  });
  return () => {
    cancelled = true;
    unsub?.();
  };
}

/**
 * 5.98 (punto C) · «Los más pedidos»: consulta orderBy('vendidosTotal','desc')
 * SIN where (índice automático de un campo — sin índices compuestos nuevos).
 * Los docs SIN el campo quedan FUERA del resultado de Firestore: con cero
 * ventas la consulta devuelve vacío y el Home oculta la sección (arranque
 * desde cero, decisión del dueño — sin histórico precargado).
 * El filtro de activos va en código (mismo criterio del resto del catálogo).
 */
export async function listTopSellers(max = 8): Promise<Product[]> {
  const fb = await loadFirebase();
  if (!fb) return [];
  const snap = await getDocs(
    query(collection(fb.db, PRODUCTS), orderBy('vendidosTotal', 'desc'), fbLimit(max + 8)),
  );
  return snap.docs
    .map((d) => mapProduct(d.id, d.data()))
    .filter((p) => p.active && (p.vendidosTotal ?? 0) > 0)
    .slice(0, max);
}

/** Productos relacionados: misma categoría, máx. 4, sin límites libres. */
export async function getRelated(product: Product, max = 4): Promise<Product[]> {
  const fb = await loadFirebase();
  if (!fb) return [];
  // Sin where(active) en la consulta: exige índice compuesto extra; el filtro
  // se aplica en código con el mismo resultado (índice categoryId+createdAt basta).
  const snap = await getDocs(
    query(
      collection(fb.db, PRODUCTS),
      where('categoryId', '==', product.categoryId),
      orderBy('createdAt', 'desc'),
      fbLimit(max + 6),
    ),
  );
  return snap.docs
    .map((d) => mapProduct(d.id, d.data()))
    .filter((p) => p.active && p.id !== product.id)
    .slice(0, max);
}

/* ───────────────────── Vigías en vivo (cambios del admin) ─────────────────────
 * onSnapshot con firma comparada: disparan el callback SOLO cuando el contenido
 * cambió de verdad (el primer disparo de Firestore entrega el estado inicial y
 * se ignora). Cero coste extra de lecturas más allá del propio listener. */

/** Vigía de categorías: altas, edición de nombre/imagen y activar/desactivar. */
export function subscribeCategoryChanges(cb: () => void): () => void {
  let unsub: (() => void) | null = null;
  let cancelled = false;
  let prev: string | null = null;
  void loadFirebase().then((fb) => {
    if (!fb || cancelled) return;
    unsub = onSnapshot(
      query(collection(fb.db, 'categories'), orderBy('createdAt', 'asc'), fbLimit(60)),
      (snap) => {
        const sig = JSON.stringify(snap.docs.map((d) => mapCategory(d.id, d.data())));
        if (prev !== null && sig !== prev) cb();
        prev = sig;
      },
      (err) => logger.warn('vigía categorías detenido', err),
    );
  });
  return () => {
    cancelled = true;
    unsub?.();
  };
}

/** Pulso del catálogo de productos: dos vigías de 1 documento — el último
 *  EDITADO (updatedAt) y el más RECIENTE (createdAt). Altas, ediciones de
 *  datos/imagen/precio/stock y borrados relevantes mueven una cabeza y
 *  disparan el callback. Coste mínimo: 2 lecturas por cambio. */
export function subscribeCatalogPulse(cb: () => void): () => void {
  let cancelled = false;
  let unsubs: Array<() => void> | null = null;
  const heads: { u: string | null; c: string | null } = { u: null, c: null };
  let prev: string | null = null;
  const evaluate = () => {
    if (heads.u === null || heads.c === null) return; // estado inicial incompleto
    const pair = `${heads.u}~${heads.c}`;
    if (prev !== null && pair !== prev) cb();
    prev = pair;
  };
  void loadFirebase().then((fb) => {
    if (!fb || cancelled) return;
    const u1 = onSnapshot(
      query(collection(fb.db, PRODUCTS), orderBy('updatedAt', 'desc'), fbLimit(1)),
      (snap) => {
        const d = snap.docs[0];
        heads.u = d ? `${d.id}|${String(d.get('updatedAt') ?? '')}` : '';
        evaluate();
      },
      (err) => logger.warn('vigía pulso updatedAt detenido', err),
    );
    const u2 = onSnapshot(
      query(collection(fb.db, PRODUCTS), orderBy('createdAt', 'desc'), fbLimit(1)),
      (snap) => {
        const d = snap.docs[0];
        heads.c = d ? `${d.id}|${String(d.get('createdAt') ?? '')}` : '';
        evaluate();
      },
      (err) => logger.warn('vigía pulso createdAt detenido', err),
    );
    unsubs = [u1, u2];
  });
  return () => {
    cancelled = true;
    unsubs?.forEach((u) => u());
  };
}

/**
 * Lectura puntual de productos por id (ronda 5e): repara los snapshots de las
 * líneas del carrito (marca/nombre viejos congelados al agregar) con los datos
 * vigentes. Máximo 30 ids por llamada (un carrito real queda muy por debajo;
 * el tope del carrito es 50 líneas). Devuelve solo los productos que siguen
 * existiendo: los borrados no se reparan y la línea se muestra con su snapshot.
 */
export async function getProductsByIds(ids: string[]): Promise<Product[]> {
  const wanted = [...new Set(ids)].slice(0, 30);
  if (wanted.length === 0) return [];
  const fb = await loadFirebase();
  if (!fb) return [];
  const snaps = await Promise.all(wanted.map((id) => getDoc(doc(fb.db, PRODUCTS, id))));
  return snaps
    .filter((s) => s.exists())
    .map((s) => mapProduct(s.id, s.data()));
}

/* Re-export para uso interno de los hooks */
export { decodeCursor as __decodeCursor };