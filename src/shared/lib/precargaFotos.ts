/**
 * SPOT 24 · Precarga anticipada de fotos hospedadas (5.164).
 * ────────────────────────────────────────────────────────────────────
 * PROBLEMA (producción, 5.164): los clientes con iPhone veían las fotos
 * «entrar en goteo» al abrir el catálogo y tras «Cargar más», mientras los
 * clientes Android y PC las veían al instante. Causa: el lazy loading de
 * WebKit (iPhone) arranca la descarga de cada foto recién cuando está a
 * punto de entrar en pantalla, y con 12 tarjetas nuevas del lote las 12
 * descargas compiten de golpe por las ~6 conexiones del host. Chrome
 * (Android/PC) adelanta las descargas miles de píxeles antes — por eso
 * allí nunca se sintió.
 *
 * SOLUCIÓN: un canal aparte que baja las portadas APENAS llega el lote,
 * en fila ordenada y con tope de simultáneas. Cada descarga pasa por el
 * service worker → las reglas CacheFirst (5.75 / 5.115 / 5.162) llenan el
 * cache con las fotos; cuando la tarjeta renderiza, el <img> las encuentra
 * ya en cache y aparecen al instante, en las tres plataformas.
 *
 * GARANTÍAS (por qué no puede romper nada):
 * · Es un canal PARALELO: si una descarga falla, se traga el error y la
 *   tarjeta la pedirá por su cuenta, exactamente como hoy. Peor caso =
 *   el comportamiento actual.
 * · No duplica trabajo: un registro de sesión evita re-bajar la misma URL
 *   (el mismo mecanismo evita que el render y la precarga compitan).
 * · No toca datos, auth, Firestore, CSP ni la configuración del SW: solo
 *   baja imágenes que el propio sitio ya va a pedir.
 * · Solo se encargan URLs https hospedadas (imgbb y respaldos); las fotos
 *   locales del repo (/img/*, precache o cache-first) y los data: no
 *   necesitan red y se saltan.
 * · Testeable en node sin jsdom: el cargador y el chequeo de cache son
 *   inyectables (los default usan Image() y CacheStorage del navegador).
 */

/** Tope de descargas simultáneas: llena sin ahogar las ~6 conexiones del host. */
export const MAX_PARALELO = 4;

/** Registro de la sesión: URL gestionada una vez no vuelve a encolarse. */
const GESTIONADAS = new Set<string>();

/** Carga una imagen vía <img> fantasma: pasa por el SW y llena su cache. */
const cargarImagen = (url: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('imagen'));
    img.src = url;
  });

/** ¿La foto ya vive en algún cache del SW? (fotos ya vistas: saltar sin red). */
async function yaEnCache(url: string): Promise<boolean> {
  try {
    if (typeof caches === 'undefined') return false;
    return Boolean(await caches.match(url));
  } catch {
    return false;
  }
}

/** ¿URL de foto hospedada? Solo https: las locales y data: no necesitan cola. */
export function esFotoHospedada(url: string): boolean {
  return /^https:\/\//i.test(url);
}

/**
 * Encola fotos para precargarlas con tope de simultáneas y en orden de
 * llegada (portadas primero, como las mandan las páginas). Jamás lanza.
 * Idempotente: URLs ya gestionadas en esta sesión se ignoran.
 */
export async function precargarFotos(
  urls: readonly (string | null | undefined)[],
  opts?: {
    /** SOLO TESTS: cargador inyectable (default: <img> fantasma). */
    cargar?: (url: string) => Promise<void>;
    /** SOLO TESTS: chequeo de cache inyectable (default: CacheStorage). */
    estaEnCache?: (url: string) => Promise<boolean>;
    /** SOLO TESTS: tope de simultáneas distinto de MAX_PARALELO. */
    maxParalelo?: number;
  },
): Promise<void> {
  const cargar = opts?.cargar ?? cargarImagen;
  const estaEnCache = opts?.estaEnCache ?? yaEnCache;
  const maxParalelo = Math.max(1, opts?.maxParalelo ?? MAX_PARALELO);

  // 1 · Deduplicar (dentro de la lista y contra la sesión) y quedar solo
  //     con fotos hospedadas, en el orden de llegada.
  const candidatas: string[] = [];
  const vistas = new Set<string>();
  for (const raw of urls) {
    const url = typeof raw === 'string' ? raw.trim() : '';
    if (!url || vistas.has(url) || GESTIONADAS.has(url)) continue;
    vistas.add(url);
    if (!esFotoHospedada(url)) continue;
    candidatas.push(url);
  }

  // 2 · Las que el SW ya tiene en cache saltan sin red ni registro (si iOS
  //     la purga más adelante, siguen elegibles para una futura precarga).
  const decisiones = await Promise.all(
    candidatas.map(async (url) => !(await estaEnCache(url))),
  );
  const cola = candidatas.filter((_, i) => decisiones[i]);
  for (const url of cola) GESTIONADAS.add(url);
  if (cola.length === 0) return;

  // 3 · Corredor FIFO: N trabajadores sacan de la cola en orden. Los errores
  //     se tragan: nunca importa si una foto individual falla.
  let indice = 0;
  const trabajador = async (): Promise<void> => {
    while (indice < cola.length) {
      const url = cola[indice++]!;
      try {
        await cargar(url);
      } catch {
        /* la tarjeta la pedirá por su cuenta, como siempre */
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(maxParalelo, cola.length) }, trabajador));
}

/** SOLO TESTS · vacía el registro de la sesión para repetir escenarios. */
export function reiniciarPrecargaParaTests(): void {
  GESTIONADAS.clear();
}
