/**
 * SPOT 24 · Ronda 5.168 · Fusión de la búsqueda: código + nombre, sin
 * corto-circuito, con «Cargar más» de verdad.
 *
 * El bug (hallazgo del dueño buscando «forro»): 5.95 cortaba la búsqueda
 * cuando el término casaba por CÓDIGO — 17 productos llevan códigos que
 * empiezan por FORRO, así que «forro» mostraba 12 y SIN botón, y los 3
 * FORRO CUERO (solo casan por nombre) jamás aparecían. El escaneo del
 * catálogo real halló 25 búsquedas dañadas por el mismo patrón.
 *
 * La libra es pura (sin Firebase): src/features/catalog/lib/busqueda.ts —
 * fusionarResultados + cursor offset. La orquestación vive en
 * catalog.service.ts (listadoBusqueda) y el espejo de la API del agente en
 * functions/src/apiConsulta.ts (fusionarPorId, probada allá).
 */
import { describe, expect, it } from 'vitest';
import {
  decodeCursorOffset,
  decideHasMore,
  encodeCursorOffset,
  fusionarResultados,
  MARGEN_INACTIVOS_ANCLA,
  siguienteOffset,
  TOPE_FUENTE_BUSQUEDA,
} from '../features/catalog/lib/busqueda';
import type { Product } from '../features/catalog/types';

function prod(id: string, over: Partial<Product> = {}): Product {
  return {
    id,
    slug: `slug-${id}`,
    name: 'FORRO VOLANTE SINTETICO',
    brand: 'GM',
    description: '',
    categoryId: 'cat-accesorios',
    basePriceUsd: 7.5,
    images: [],
    searchTerms: ['forro', 'volante', 'sintetico'],
    stockTotal: 2,
    variantCount: 1,
    active: true,
    createdAt: 1000,
    updatedAt: 1000,
    ...over,
  };
}

describe('fusionarResultados (5.168: código al frente, sin duplicados)', () => {
  const porCodigo = [prod('a', { createdAt: 300 }), prod('b', { createdAt: 200 })];
  const porNombre = [prod('b', { createdAt: 200 }), prod('c', { createdAt: 100 })];

  it('el código encabeza y el nombre completa, conservando su orden interno', () => {
    expect(fusionarResultados(porCodigo, porNombre).map((p) => p.id)).toEqual(['a', 'b', 'c']);
  });

  it('el que casa por código Y por nombre entra UNA sola vez (el de código)', () => {
    const fusion = fusionarResultados(porCodigo, porNombre);
    expect(fusion.filter((p) => p.id === 'b')).toHaveLength(1);
  });

  it('sin código: la fusión es el resultado por nombre tal cual', () => {
    expect(fusionarResultados([], porNombre).map((p) => p.id)).toEqual(['b', 'c']);
  });

  it('sin nada: lista vacía (la página muestra el estado «Nada por aquí»)', () => {
    expect(fusionarResultados([], [])).toEqual([]);
  });

  it('el duplicado hereda la posición del código, jamás crea huecos', () => {
    const fusion = fusionarResultados(porCodigo, porNombre);
    // 3 productos únicos aunque las fuentes sumen 4 entradas.
    expect(fusion).toHaveLength(3);
    expect(new Set(fusion.map((p) => p.id)).size).toBe(3);
  });
});

describe('cursor offset de la búsqueda fusionada (5.168)', () => {
  it('ida y vuelta exacta', () => {
    expect(encodeCursorOffset(0)).toBe('off-0');
    expect(encodeCursorOffset(24)).toBe('off-24');
    expect(decodeCursorOffset(encodeCursorOffset(24))).toBe(24);
    expect(decodeCursorOffset(encodeCursorOffset(0))).toBe(0);
  });

  it('null / ausente / basura → 0 (primera página, nunca rompe)', () => {
    expect(decodeCursorOffset(null)).toBe(0);
    expect(decodeCursorOffset(undefined)).toBe(0);
    expect(decodeCursorOffset('')).toBe(0);
    expect(decodeCursorOffset('basura')).toBe(0);
    expect(decodeCursorOffset('off-')).toBe(0);
    expect(decodeCursorOffset('off-doce')).toBe(0);
    expect(decodeCursorOffset('off-1.5')).toBe(0);
    expect(decodeCursorOffset('off--3')).toBe(0);
  });

  it('el cursor del LISTADO (base64 «createdAt|id») jamás se interpreta como offset', () => {
    const cursorListado = btoa('1729600000000|abc123');
    expect(cursorListado).not.toMatch(/^off-\d+$/);
    expect(decodeCursorOffset(cursorListado)).toBe(0);
  });

  it('el cursor offset jamás se interpreta como cursor del listado (atob falla → null)', () => {
    // El decodeCursor del servicio hace atob: con «off-24» lanza y devuelve null.
    let lanzo = false;
    try {
      atob('off-24');
    } catch {
      lanzo = true;
    }
    expect(lanzo).toBe(true); // garantiza los dos mundos separados
  });
});

/* ───────────── 5.168b · Paginación PREFIJO-ESTABLE (bug del «forro» a medias) ─────────────
 * El dueño aplicó la 5.168 y en la tienda «forro» seguía incompleto: tras
 * agotar «Cargar más» veía ~17 de 20, con tarjetas REPETIDAS. Causa: la
 * primera versión de 5.168 reordenaba el camino código por createdAt — pero
 * la paginación por offset re-consulta con ventanas que crecen (tope
 * 13 → 25 → …) y una ventana reordenada NO es prefijo de la siguiente: la
 * página 2 repetía items de la 1 y los más nuevos jamás se mostraban. La API
 * del agente nunca reordenó — por eso ella sí entregó los 20 limpios.
 *
 * Estos tests MODELAN el pipeline del servicio (ventana code-ASC + ancla
 * createdAt-desc → fusionarResultados → slice por offset) con los datos y
 * ranks reales del catálogo (caché 2026-12-27). Si se cambia el orden del
 * camino código o la fusión, aquí se ve reflejado el efecto en páginas. */

describe('paginación prefijo-estable (5.168b · bug forro: repetidos y ocultos)', () => {
  /** [código, rank de createdAt] — rank real (posición en el catálogo completo
   *  ordenado por fecha desc; menor = más reciente). Escenario real de «forro». */
  const CODIGOS: [string, number][] = [
    ['FORROCRISN', 768], ['FORROGMC', 784], ['FORROMILG', 765], ['FORROMILGM', 202],
    ['FORROSING', 781], ['FORROSINT', 792], ['FORROSINT-2', 797], ['FORROSINT-3', 772],
    ['FORROSINT-4', 806], ['FORROSINT-5', 808], ['FORROSINT-6', 778], ['FORROSINT-7', 790],
    ['FORROSINTGM', 214], ['FORROSINTGM02', 189], ['FORROSINTGM03', 197],
    ['FORROSINTGM06', 185], ['FORROSINTGM07', 213],
  ];
  const EXTRA_NOMBRE: [string, number][] = [
    ['FCUERO03', 783], ['FCUERO14', 764], ['FCUERO05', 763],
  ];
  const TODOS = [...CODIGOS, ...EXTRA_NOMBRE];
  const rankDe = new Map(TODOS);
  const porRank = [...TODOS].sort((a, b) => a[1] - b[1]).map(([c]) => c);
  const porCodigoAsc = CODIGOS.map(([c]) => c).sort();
  const PAGE = 12;

  /** Modelo fiel de listadoBusqueda: ventana código (rango code-ASC SIN
   *  orderBy, limit=tope), ventana ancla (array-contains + createdAt desc,
   *  limit=tope), fusión y recorte por offset. */
  function pagina(offset: number, pageSize: number, reordenarCodigo = false) {
    const tope = Math.min(offset + pageSize + 1, 120);
    let codigo = porCodigoAsc.slice(0, Math.min(tope, porCodigoAsc.length));
    if (reordenarCodigo) codigo = [...codigo].sort((a, b) => rankDe.get(a)! - rankDe.get(b)!);
    const ancla = porRank.slice(0, Math.min(tope, porRank.length));
    const fusion = fusionarResultados(codigo.map((c) => prod(c)), ancla.map((c) => prod(c)));
    const items = fusion.slice(offset, offset + pageSize);
    const fuenteCortada = Math.min(tope, porCodigoAsc.length) >= tope || Math.min(tope, porRank.length) >= tope;
    return { items, hasMore: fusion.length > offset + pageSize || fuenteCortada };
  }

  it('«forro»: página 1 = 12, página 2 = 8 NUEVAS, 20/20 sin repetidos ni ocultos', () => {
    const p1 = pagina(0, PAGE);
    expect(p1.items.map((x) => x.id)).toEqual(porCodigoAsc.slice(0, PAGE)); // code ASC
    expect(p1.hasMore).toBe(true); // el botón «Cargar más» aparece
    const p2 = pagina(decodeCursorOffset(encodeCursorOffset(PAGE)), PAGE);
    expect(p2.hasMore).toBe(false); // y se agota limpio
    const ids1 = new Set(p1.items.map((x) => x.id));
    for (const x of p2.items) expect(ids1.has(x.id)).toBe(false); // cero repetidos
    const unicos = new Set([...p1.items, ...p2.items].map((x) => x.id));
    expect(unicos.size).toBe(20); // 17 por código + 3 FORRO CUERO
    expect([...unicos]).toEqual(expect.arrayContaining(['FCUERO03', 'FCUERO14', 'FCUERO05']));
  });

  it('reordenar el camino código por createdAt REPRODUCE el bug (repetidos + ocultos)', () => {
    // Canaria inversa: documenta POR QUÉ el camino código no se reordena.
    const p1 = pagina(0, PAGE, true);
    const p2 = pagina(PAGE, PAGE, true);
    const ids1 = new Set(p1.items.map((x) => x.id));
    const repetidos = p2.items.filter((x) => ids1.has(x.id));
    const unicos = new Set([...p1.items, ...p2.items].map((x) => x.id));
    expect(repetidos.length).toBeGreaterThan(0); // la página 2 repite items de la 1
    expect(unicos.size).toBeLessThan(20); // y quedan productos que jamás se ven
  });

  it('dos términos de código (tal cual + pelado): prefijo-estable entre páginas', () => {
    // «es-800033» → [ES-800033, ES800033]: cada término tiene su ventana
    // creciente y la concatenación SIN reordenar mantiene página 1 ⊂ página 2.
    const fuente: [string, number][] = [
      ['ES-800033A', 50], ['ES-800033B', 40], ['ES800033C', 60], ['ES800033D', 30],
    ];
    const porAsc = fuente.map(([c]) => c).sort();
    const enTermino1 = porAsc.filter((c) => c.includes('-'));
    const enTermino2 = porAsc;
    const recogidos = (tope: number) =>
      [...enTermino1.slice(0, tope), ...enTermino2.slice(0, tope)];
    const fusion1 = fusionarResultados(recogidos(5).map((c) => prod(c)), []);
    const fusion2 = fusionarResultados(recogidos(25).map((c) => prod(c)), []);
    expect(fusion1.slice(0, PAGE)).toEqual(fusion2.slice(0, PAGE)); // misma página 1
    expect(fusion2).toHaveLength(4); // sin duplicados creciendo la ventana
  });
});

/* ───────────── 5.168c · Página incompleta + inactivos (forro 18/20, aceite 16/42) ─────────────
 * El dueño aplicó la rev B y en la tienda «forro» terminaba en 18 de 20 y
 * «aceite» en 16 (esperado 42), con «Cargar más» agotado. Diagnóstico contra
 * Firestore REAL: el ancla trae TAMBIÉN inactivos (searchTerms array-contains
 * sin filtro active — el índice compuesto con active no existe) y el filtro
 * en código los descarta DESPUÉS del limit → cada página entrega menos de
 * pageSize. Y el cursor saltaba offset+pageSize COMPLETO aunque la página
 * entregara menos, con dos efectos: los items después del hueco se perdían y
 * los código nuevos que la ventana creciente insertaba en medio de lo ya
 * mostrado salían REPETIDOS.  ·  forro: 30 docs con token (20 activos + 10
 * inactivos): pág 1 entregó 12, pág 2 repetía 2 y traía 6 → 18 vistos.
 * aceite: 57 docs (42 activos + 15 inactivos): fusiones 8→16→26→38→42 contra
 * offsets 12→24→36→48 → 16 vistos y páginas vacías al final.
 * Arreglo 5.168c: (1) cursor con OFFSET REAL (solo lo mostrado); (2) código
 * SIEMPRE completo (tope fijo — fusión prefijo-monótona, jamás inserta en
 * medio); (3) margen de inactivos en el tope del ancla (páginas llenas);
 * (4) hasMore que solo sigue mientras la fuente pueda aportar. */

describe('paginación con inactivos (5.168c · bug forro 18/20 y aceite 16/42)', () => {
  const PAGE = 12;

  /** Los 30 docs con token «forro» en el orden createdAt DESC REAL (posición
   *  1-17 traía 7 activos; FCUERO03/05/14 en posiciones 17/18/24 — «FORRO
   *  CUERO» son de los MÁS VIEJOS y quedaban fuera del tope de la pág 2). */
  const FECHA_FORRO: [string, boolean][] = [
    ['ZT-CPT007', false], ['FORROSINTGM06', true], ['ZT-CPT008', false], ['FORMUCAR', false],
    ['FORROSINTGM07', true], ['ZT-CR02', false], ['FORROSINTGM04', false], ['FORROGMCHE', false],
    ['FORROSINGM', false], ['FORROSINTGM', true], ['ZT-CPT006', false], ['FORROSINTGM05', false],
    ['FORROSINTGM02', true], ['FORROSINTGM03', true], ['FORROSINT-6', true], ['FCUERO03', true],
    ['FCUERO05', true], ['FORROSINT-7', true], ['FORROCRISN', true], ['FORROCRISNE', false],
    ['FORROGMC', true], ['FORROMILG', true], ['FORROMILGM', true], ['FCUERO14', true],
    ['FORROSING', true], ['FORROSINT', true], ['FORROSINT-2', true], ['FORROSINT-3', true],
    ['FORROSINT-4', true], ['FORROSINT-5', true],
  ];
  const ALFABETICO_FORRO = FECHA_FORRO.filter(([c]) => c.startsWith('FORRO')).map(([c]) => c).sort(); // rango code ≥ FORRO: jamás trae los FCUERO
  const ACTIVOS_FORRO = ALFABETICO_FORRO.filter((c) => FECHA_FORRO.find(([x, a]) => x === c && a)); // 17 activos del rango
  const activosDe = (docs: string[]) => docs.filter((c) => FECHA_FORRO.find(([x, a]) => x === c && a));
  const ventanaFecha = (tope: number) => FECHA_FORRO.slice(0, tope).map(([c]) => c);
  const ventanaCodigo = (tope: number) => ALFABETICO_FORRO.slice(0, Math.min(tope, ALFABETICO_FORRO.length));

  /** Modelo de las DOS fases del motor sobre el mismo catálogo. */
  function motor(esquema: 'revB' | '5.168c') {
    const vistos = new Set<string>();
    let offset = 0;
    const paginas: number[] = [];
    for (let n = 1; n <= 25; n++) {
      const topeAncla = esquema === 'revB'
        ? Math.min(offset + PAGE + 1, TOPE_FUENTE_BUSQUEDA)
        : Math.min(offset + PAGE + 1 + MARGEN_INACTIVOS_ANCLA, TOPE_FUENTE_BUSQUEDA);
      const topeCodigo = esquema === 'revB' ? topeAncla : TOPE_FUENTE_BUSQUEDA;
      const brutosAncla = ventanaFecha(topeAncla);
      const brutosCodigo = ventanaCodigo(topeCodigo);
      const fusion = fusionarResultados(activosDe(brutosCodigo).map((c) => prod(c)), activosDe(brutosAncla).map((c) => prod(c)));
      const items = fusion.slice(offset, offset + PAGE);
      paginas.push(items.length);
      items.forEach((p) => vistos.add(p.id));
      const siguiente = esquema === 'revB' ? offset + PAGE : siguienteOffset(offset, items.length);
      const hasMore = esquema === 'revB'
        ? fusion.length > offset + PAGE || brutosCodigo.length >= topeCodigo || brutosAncla.length >= topeAncla
        : decideHasMore(fusion.length, offset, items.length, brutosAncla.length, topeAncla);
      if (!hasMore) break;
      offset = siguiente;
    }
    return { vistos, paginas };
  }

  it('siguienteOffset avanza SOLO lo mostrado (la página incompleta no entierra items)', () => {
    expect(siguienteOffset(0, 12)).toBe(12);
    expect(siguienteOffset(12, 8)).toBe(20); // entregó 8 → retoma en 20, NO en 24
    expect(siguienteOffset(20, 0)).toBe(20); // página vacía no mueve nada
    expect(siguienteOffset(5, -3)).toBe(5); // blindaje
  });

  it('decideHasMore: items pendientes → true; agotado sin fuente creciente → false (sin «Cargar más» infinito)', () => {
    expect(decideHasMore(42, 24, 12, 10, 43)).toBe(true); // quedan items (fin 36 < 42)
    expect(decideHasMore(16, 12, 4, 25, 25)).toBe(true); // agotado PERO raw cortó en el tope → crece
    expect(decideHasMore(16, 16, 0, 30, 37)).toBe(false); // fuente agotada (30 < 37) → corta
    expect(decideHasMore(20, 20, 0, 22, 37)).toBe(false); // nada pendiente → corta
    expect(decideHasMore(20, 20, 0, 120, 120)).toBe(false); // tope clampado: no puede crecer → sin bucle
    expect(decideHasMore(200, 120, 12, 120, 120)).toBe(true); // con items pendientes sí sigue
  });

  it('«forro» con el catálogo real: 20/20 en 2 páginas, sin repetidos, FCUERO incluidos', () => {
    const fix = motor('5.168c');
    expect(fix.vistos.size).toBe(20); // 17 por código + 3 FORRO CUERO
    expect(fix.paginas).toEqual([12, 8]);
    for (const cuero of ['FCUERO03', 'FCUERO05', 'FCUERO14']) expect(fix.vistos.has(cuero)).toBe(true);
    // el código encabeza: la página 1 son los 12 primeros activos del rango code ASC
    expect([...fix.vistos].slice(0, 12)).toEqual(ACTIVOS_FORRO.slice(0, 12));
  });

  it('CANARIA del bug: el esquema rev B sobre el mismo catálogo entrega 18 con perdidos', () => {
    const revB = motor('revB');
    expect(revB.vistos.size).toBe(18); // lo que el dueño vio en la tienda
    expect(revB.paginas).toEqual([12, 8, 0]); // y una página vacía antes de cortar
    const faltan = ACTIVOS_FORRO.filter((c) => !revB.vistos.has(c));
    expect(faltan.length).toBeGreaterThan(0); // productos que jamás se muestran
  });

  it('«aceite» (42 activos + 15 inactivos intercalados): 42/42 sin repetidos con el fix', () => {
    // Distribución real: inactivos RECIENTES arriba (comen ranuras del ancla).
    const fecha: string[] = [];
    let inactivos = 0;
    for (let i = 1; i <= 42; i++) {
      fecha.push(`ACT-${String(i).padStart(2, '0')}`);
      if (i % 2 === 1 && inactivos < 15) { fecha.push(`INA-${String(inactivos).padStart(2, '0')}`); inactivos++; }
    }
    const esActivo = (c: string) => c.startsWith('ACT');
    const activosDeA = (docs: string[]) => docs.filter(esActivo);
    const motorAceite = (esquema: 'revB' | '5.168c') => {
      const vistos = new Set<string>();
      let offset = 0;
      for (let n = 1; n <= 30; n++) {
        const topeAncla = esquema === 'revB' ? Math.min(offset + PAGE + 1, TOPE_FUENTE_BUSQUEDA) : Math.min(offset + PAGE + 1 + MARGEN_INACTIVOS_ANCLA, TOPE_FUENTE_BUSQUEDA);
        const brutosAncla = fecha.slice(0, topeAncla); // sin código: 0 docs en el rango ACEITE*
        const fusion = fusionarResultados([], activosDeA(brutosAncla).map((c) => prod(c)));
        const items = fusion.slice(offset, offset + PAGE);
        items.forEach((p) => vistos.add(p.id));
        const siguiente = esquema === 'revB' ? offset + PAGE : siguienteOffset(offset, items.length);
        const hasMore = esquema === 'revB'
          ? fusion.length > offset + PAGE || brutosAncla.length >= topeAncla
          : decideHasMore(fusion.length, offset, items.length, brutosAncla.length, topeAncla);
        if (!hasMore) break;
        offset = siguiente;
      }
      return vistos;
    };
    const revB = motorAceite('revB');
    const fix = motorAceite('5.168c');
    expect(fix.size).toBe(42); // TODOS los activos, con «Cargar más» normal
    expect(revB.size).toBeLessThan(35); // el esquema viejo deja > 7 sin ver
    for (const c of revB) expect(esActivo(c)).toBe(true); // jamás muestra inactivos
  });
});
