/**
 * 5.164 · Precarga anticipada de fotos hospedadas (shared/lib/precargaFotos).
 * El canal que mata el goteo de fotos en iPhone: baja las portadas apenas
 * llega el lote, en fila y con tope de simultáneas, para que el <img> de la
 * tarjeta las encuentre ya en el cache del SW. Puro y sin DOM (cargador y
 * cache inyectables): verificable en node.
 */
import { describe, expect, it } from 'vitest';
import {
  esFotoHospedada,
  precargarFotos,
  reiniciarPrecargaParaTests,
} from '@/shared/lib/precargaFotos';

const OK = 'https://i.ibb.co/a.jpg';
const OK2 = 'https://iili.io/b.jpg';
const OK3 = 'https://freeimage.host/c.jpg';

describe('esFotoHospedada (5.164)', () => {
  it('acepta https de las hospederías (imgbb, respaldos)', () => {
    expect(esFotoHospedada('https://i.ibb.co/x.jpg')).toBe(true);
    expect(esFotoHospedada('https://iili.io/x.jpg')).toBe(true);
  });

  it('rechaza locales y data: (no necesitan cola de red)', () => {
    expect(esFotoHospedada('/img/products/lubricantes.svg')).toBe(false);
    expect(esFotoHospedada('data:image/jpeg;base64,AAAA')).toBe(false);
    expect(esFotoHospedada('http://insegura.com/a.jpg')).toBe(false);
  });
});

describe('precargarFotos (5.164)', () => {
  it('deduplica dentro de la lista y no repite entre llamadas de la sesión', async () => {
    reiniciarPrecargaParaTests();
    const cargadas: string[] = [];
    const registrar = async (u: string): Promise<void> => {
      cargadas.push(u);
    };
    await precargarFotos([OK, OK, OK, OK], { cargar: registrar });
    expect(cargadas).toEqual([OK]); // 4 URLs iguales → UNA sola descarga
    await precargarFotos([OK], { cargar: registrar });
    expect(cargadas).toEqual([OK]); // segunda llamada → sin re-descarga
  });

  it('reiniciarPrecargaParaTests vuelve a permitir la precarga', async () => {
    reiniciarPrecargaParaTests();
    const cargadas: string[] = [];
    await precargarFotos([OK], {
      cargar: async (u) => {
        cargadas.push(u);
      },
    });
    await precargarFotos([OK], {
      cargar: async (u) => {
        cargadas.push(u);
      },
    });
    expect(cargadas).toEqual([OK]);
    reiniciarPrecargaParaTests();
    await precargarFotos([OK], {
      cargar: async (u) => {
        cargadas.push(u);
      },
    });
    expect(cargadas).toEqual([OK, OK]); // tras el reinicio vuelve a cargar
  });

  it('respeta el tope de simultáneas aunque la lista sea grande', async () => {
    reiniciarPrecargaParaTests();
    const urls = Array.from({ length: 12 }, (_, i) => `https://cdn.example/${i}.jpg`);
    let enVuelo = 0;
    let maximo = 0;
    await precargarFotos(urls, {
      maxParalelo: 3,
      cargar: async (u) => {
        enVuelo++;
        maximo = Math.max(maximo, enVuelo);
        // Mezclador: duraciones desparejas para provocar condiciones de carrera.
        await new Promise((r) => setTimeout(r, (u.length % 4) + 1));
        enVuelo--;
      },
    });
    expect(maximo).toBeLessThanOrEqual(3);
    expect(maximo).toBeGreaterThan(0);
  });

  it('descarga en orden FIFO con tope 1 (portadas primero)', async () => {
    reiniciarPrecargaParaTests();
    const orden: string[] = [];
    await precargarFotos([OK, OK2, OK3], {
      maxParalelo: 1,
      cargar: async (u) => {
        orden.push(u);
        await new Promise((r) => setTimeout(r, 2));
      },
    });
    expect(orden).toEqual([OK, OK2, OK3]);
  });

  it('salta sin red lo que ya está en el cache del SW', async () => {
    reiniciarPrecargaParaTests();
    const cargadas: string[] = [];
    await precargarFotos([OK, OK2], {
      estaEnCache: async (u) => u === OK, // la portada ya la tiene el SW
      cargar: async (u) => {
        cargadas.push(u);
      },
    });
    expect(cargadas).toEqual([OK2]); // solo baja la que faltaba
  });

  it('traga los errores: una foto caída no frena el resto ni lanza', async () => {
    reiniciarPrecargaParaTests();
    const cargadas: string[] = [];
    await expect(
      precargarFotos([OK, OK2, OK3], {
        maxParalelo: 1,
        cargar: async (u) => {
          if (u === OK2) throw new Error('red caída');
          cargadas.push(u);
        },
      }),
    ).resolves.toBeUndefined();
    expect(cargadas).toEqual([OK, OK3]); // la cola completa pese al fallo
  });

  it('ignora vacíos, no-strings y recorta espacios; locales y data: no pasan por el cargador', async () => {
    reiniciarPrecargaParaTests();
    const cargadas: string[] = [];
    await precargarFotos(
      ['', '   ', null, undefined, '/img/local.svg', 'data:image/png;base64,AA', `  ${OK2}  `],
      {
        cargar: async (u) => {
          cargadas.push(u);
        },
      },
    );
    expect(cargadas).toEqual([OK2]); // recortada, y SOLO la hospedada
  });

  it('lista vacía o sin candidatas resuelve sin tocar nada', async () => {
    reiniciarPrecargaParaTests();
    const cargadas: string[] = [];
    await expect(precargarFotos([], { cargar: async () => undefined })).resolves.toBeUndefined();
    await expect(
      precargarFotos(['/img/a.svg'], { cargar: async () => undefined }),
    ).resolves.toBeUndefined();
    expect(cargadas).toEqual([]);
  });
});
