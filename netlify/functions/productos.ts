/**
 * SPOT 24 · GET|OPTIONS /.netlify/functions/productos (ronda 5.167)
 * API de consulta pública de SOLO LECTURA para el agente de IA externo
 * autorizado por el dueño: disponibilidad y precio de los productos.
 *
 *  · Llave por cabecera: x-api-key (Netlify env API_CONSULTA_KEY).
 *  · La implementación vive en functions/src/apiConsulta.ts (así
 *    firebase-admin resuelve desde functions/node_modules en el typecheck
 *    y en el bundling de Netlify, igual que los demás shims).
 *  · Sin App Check ni sesión: el agente externo no puede pasarlos; la
 *    llave + rate limit por IP + presupuesto diario de lecturas son la
 *    puerta (decisión documentada en LEEME-RONDA-5.167-API-consulta.md).
 *  · Solo lectura Firestore: ninguna ruta del core escribe en products/*.
 */
import { handleProductos } from '../../functions/src/apiConsulta';

export default async (req: Request): Promise<Response> => handleProductos(req);
