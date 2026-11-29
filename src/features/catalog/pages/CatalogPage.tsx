import { useEffect, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useDocumentTitle } from '@/shared/hooks/useDocumentTitle';
import { SpeedDivider } from '@/shared/components/brand/Logo';
import { ProductGridSkeleton } from '@/shared/components/ui/Skeleton';
import { EmptyState, ErrorState } from '@/shared/components/ui/States';
import { Button } from '@/shared/components/ui/Button';
import { useCategories, useProductList } from '../hooks/useCatalog';
import { dedupePorId } from '@/shared/lib/tiempos';
import { precargarFotos } from '@/shared/lib/precargaFotos';
import { branchRootId, hasSubcategories, isTopLevel, subcategoriesOf } from '@/shared/lib/categoryTree';
import { estiloCascada } from '@/shared/lib/cascada';
import { ordenarPorPrecio, type TipoOrden } from '../lib/orden';
import { CategoryCard, SubcategoryCard } from '../components/CategoryCard';
import { ProductCard } from '../components/ProductCard';
import { SearchBar, FilterBar } from '../components/SearchBar';
import { VOICE } from '@/shared/constants/brand';

/** Listado con paginación por cursor, filtros y búsqueda (5.1).
 *  5.111 (estilo de la app de farmacia de referencia, aprobado por el dueño): cascada de entrada en las
 *  tarjetas (index.css .card-enter) y filtros en una sola fila — ordenar por
 *  precio EN CLIENTE (lib/orden.ts) + ver todo, conservando «Solo disponibles»
 *  y «Precio máx.». La navegación por categorías vive en sus tarjetas. */
export default function CatalogPage() {
  useDocumentTitle('Catálogo');
  const [params, setParams] = useSearchParams();
  const cat = params.get('cat');
  const q = params.get('q') ?? undefined;
  const inStock = params.get('stock') === '1';
  const maxPrice = params.get('max') ? Number(params.get('max')) : null;
  // 5.111 · ?orden=asc|desc (estilo de la app de referencia): ordena por precio EN CLIENTE
  // (lib/orden.ts) sobre lo cargado — sin tocar la consulta de Firestore:
  // mismos índices, mismas lecturas. Ausente = «Recientes» (como siempre).
  const ordenParam = params.get('orden');
  const orden: TipoOrden = ordenParam === 'asc' || ordenParam === 'desc' ? ordenParam : null;

  const { data: categories } = useCategories();
  // Ronda 5.78c (pedido del dueño): CADA categoría muestra SOLO sus productos
  // directos. Un producto movido a una subcategoría sale ÚNICAMENTE dentro de
  // esa subcategoría — la principal ya NO lo repite (desde 5.76 la principal
  // sumaba también lo de sus hijas y el dueño lo vio como producto doble).
  // Ronda 5.81 (estilo app de conveniencia): si la categoría activa TIENE subcategorías,
  // muestra SOLO las tarjetas de subcategorías — ni productos ni vacío. Solo
  // una categoría SIN subcategorías muestra sus productos directamente.
  const catHasSubcats = Boolean(cat && categories && hasSubcategories(categories, cat));
  // 5.92f (pedido del dueño): fuera el contador «N+ productos · N en la categoría»
  // del subtítulo. Con él se retira también la consulta de conteo
  // (useCategoryCount): una lectura de Firestore menos en cada visita al catálogo.
  const filters = {
    categoryId: cat ?? undefined,
    inStockOnly: inStock,
    maxPriceUsd: maxPrice ?? undefined,
    q,
  };
  const { data, isError, error, refetch, isFetching, hasNextPage, fetchNextPage } = useProductList(
    filters,
    12,
    !catHasSubcats, // bahía con subcategorías: ni consulta de productos (cero lecturas en vano)
  );

  const category = categories?.find((c) => c.id === cat);

  // Ronda 5.77 · TARJETAS DE SUBCATEGORÍAS (ejemplo de app de farmacia, estilo pit-stop):
  // si la categoría activa —o la rama, si hay una subcategoría elegida— tiene
  // hijas, se ven como tarjetas ANTES de los productos, sin contador (5.78).
  // Así el cliente las descubre sin leer chips.
  const activeRootId = cat && categories ? branchRootId(categories, cat) : '';
  const branchRoot = categories?.find((c) => c.id === activeRootId);
  const subcats = activeRootId && categories ? subcategoriesOf(categories, activeRootId) : [];

  const patch = (p: {
    categoryId?: string | null;
    inStockOnly?: boolean;
    maxPrice?: number | null;
    orden?: 'asc' | 'desc' | null;
  }) => {
    const next = new URLSearchParams(params);
    if (p.categoryId !== undefined) {
      if (p.categoryId) next.set('cat', p.categoryId);
      else next.delete('cat');
    }
    if (p.inStockOnly !== undefined) {
      if (p.inStockOnly) next.set('stock', '1');
      else next.delete('stock');
    }
    if (p.maxPrice !== undefined) {
      if (p.maxPrice) next.set('max', String(p.maxPrice));
      else next.delete('max');
    }
    if (p.orden !== undefined) {
      if (p.orden) next.set('orden', p.orden);
      else next.delete('orden');
    }
    setParams(next, { replace: true });
  };

  // 5.92e · dedupe por id: cinturón de seguridad de la paginación infinita —
  // aunque una página se repita (cursor defectuoso), ninguna tarjeta se
  // renderiza dos veces (adiós «duplicate key» de React).
  const items = dedupePorId(data?.pages.flatMap((pg) => pg.items) ?? []);
  // 5.111 · orden por precio en cliente: recalcula sobre TODO lo cargado, así
  // «Cargar más» va acomodando el orden solo. Sin ?orden= queda tal cual.
  const visibles = ordenarPorPrecio(items, orden);

  // 5.164 · PRECARGA ANTICIPADA DE PORTADAS: mientras las tarjetas renderizan,
  // las fotos ya entran al cache del SW por un canal propio (4 a la vez,
  // portadas primero). En iPhone —donde el lazy de WebKit arranca la descarga
  // tarde y «Cargar más» goteaba— esta es la diferencia entre goteo y fotos al
  // instante; en Android/PC no cambia nada visible. El canal deduplica, salta
  // lo que ya está en cache y jamás lanza (ver shared/lib/precargaFotos):
  // si una descarga falla, la tarjeta la pide por su cuenta, como siempre.
  const portadas = useMemo(
    () => visibles.map((p) => p.images.filter(Boolean)[0] ?? ''),
    [visibles],
  );
  useEffect(() => {
    void precargarFotos(portadas);
  }, [portadas]);
  // 5.111 · la cascada escalona SOLO la primera tanda (la que llega con la
  // consulta inicial); las tarjetas de «Cargar más» entran con fundido seco
  // (escalón 0) para que nadie espere medio segundo tras el toque.
  const primeraTanda = data?.pages[0]?.items.length ?? 12;

  // Sin filtros: muestra también la grilla de categorías arriba.
  const showCategoryGrid = !cat && !q && !inStock && !maxPrice;

  return (
    <div className="spot-container py-8">
      <div className="mb-6 flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <h1 className="spot-title">
            {category
              ? `${category.code ? `${category.code} · ` : ''}${category.name}`
              : q
                ? `Búsqueda: ${q}`
                : 'Catálogo'}
          </h1>
          {/* 5.92f (pedido del dueño): el subtítulo solo acompaña mientras carga
              o en bahías con subcategorías; ya NO muestra «N+ productos». */}
          {catHasSubcats ? (
            <p className="spot-subtitle mt-1">
              Elige una subcategoría: verás solo los productos que están dentro de ella.
            </p>
          ) : !data ? (
            <p className="spot-subtitle mt-1">Cargando pit stop…</p>
          ) : null}
        </div>
        <SearchBar compact />
      </div>

      <FilterBar
        inStockOnly={inStock}
        maxPrice={maxPrice}
        orden={orden}
        mostrarVerTodo={Boolean(cat || q || inStock || maxPrice || orden)}
        onChange={(p) => patch(p)}
        onReset={() => setParams(new URLSearchParams(), { replace: true })}
      />

      {showCategoryGrid && (
        <section className="mt-8" aria-label="Categorías">
          <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
            {/* Solo principales: las subcategorías viven dentro de su bahía (tarjetas 5.77).
                5.111 · cada tarjeta entra en cascada (fundido + subida escalonada). */}
            {categories?.filter(isTopLevel).map((c, i) => (
              <div key={c.id} className="card-enter" style={estiloCascada(i)}>
                <CategoryCard category={c} />
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Ronda 5.77 · Subcategorías de la categoría activa. 5.81: si hay
          subcategorías, ESTA es toda la vista (estilo app de conveniencia): los
          productos de la bahía quedan reservados a categorías sin hijas. */}
      {subcats.length > 0 && (
        <section className="mt-8" aria-label="Subcategorías">
          <p className="spot-label mb-3">
            Subcategorías{branchRoot ? ` · ${branchRoot.code ? `${branchRoot.code} ` : ''}${branchRoot.name}` : ''}
          </p>
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
            {/* 5.111 · cascada también en las tarjetas de subcategorías */}
            {subcats.map((s, i) => (
              <div key={s.id} className="card-enter" style={estiloCascada(i)}>
                <SubcategoryCard category={s} active={s.id === cat} />
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 5.81 · sección de productos: SOLO cuando la categoría activa no tiene
          subcategorías (o no hay categoría: búsqueda/lista general). */}
      {!catHasSubcats && (
        <div className="mt-8">
          {isError ? (
            <>
              <ErrorState onRetry={() => void refetch()} />
              {/* Ronda 5.20: detalle técnico visible. Si el catálogo falla, este texto
                  dice exactamente qué consulta falló (índice faltante, permisos, etc.).
                  El error de Firestore incluye el enlace para crear el índice que falta. */}
              <p className="mt-4 break-all rounded-brand border-2 border-line bg-surface-1 p-3 text-xs text-muted">
                Detalle técnico: {error instanceof Error ? error.message : String(error ?? 'desconocido')}
              </p>
            </>
          ) : data ? (
            visibles.length ? (
              <>
                <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
                  {/* 5.111 · envoltorio con .card-enter: el article de ProductCard
                      ya es h-full (5.108b), así la hilera conserva sus alturas
                      parejas mientras las tarjetas entran en cascada. */}
                  {visibles.map((p, i) => (
                    <div
                      key={p.id}
                      className="card-enter h-full"
                      style={estiloCascada(i < primeraTanda ? i : 0)}
                    >
                      <ProductCard product={p} />
                    </div>
                  ))}
                </div>
                {hasNextPage && (
                  <div className="mt-8 flex justify-center">
                    <Button
                      variant="secondary"
                      loading={isFetching}
                      onClick={() => void fetchNextPage()}
                    >
                      Cargar más
                    </Button>
                  </div>
                )}
              </>
            ) : (
              <EmptyState
                title="Nada por aquí"
                message={q ? VOICE.emptySearch : VOICE.emptyCatalog}
                action={{
                  label: 'Ver todo el catálogo',
                  onClick: () => {
                    setParams(new URLSearchParams(), { replace: true });
                  },
                }}
              />
            )
          ) : (
            <ProductGridSkeleton />
          )}
        </div>
      )}

      <SpeedDivider className="mt-14" />
    </div>
  );
}