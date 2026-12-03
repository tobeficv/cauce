// Red de estaciones y mediciones de la DGA, armadas sobre el DGASAT (snia.mop.gob.cl/dgasat).
//
// Antes esto se leía del mapa SAT nuevo (sat/site/informes/mapas), pero desde fines de 2026 ese
// mapa exige una verificación anti-bots (Cloudflare Turnstile). No se intenta saltarla: la red sale
// del catálogo local (data/estaciones.json), los umbrales oficiales de data/umbrales.json (leídos del
// mapa cuando era accesible) y las mediciones del DGASAT, que sigue respondiendo sin verificación.
// Lo que se pierde son las alertas oficiales masivas del mapa: se informa como no disponible.
import { readFileSync } from 'node:fs';
import { query, PARAM } from './dgasat.js';

const read = (f) => JSON.parse(readFileSync(new URL(`../data/${f}`, import.meta.url)));
const CAT = read('estaciones.json').estaciones.map(([codigo, nombre, lat, lon, tipo, alt]) => ({ codigo, nombre, lat, lon, tipo, alt }));
let UMB = {};
try { UMB = read('umbrales.json').umbrales; } catch {}

const BY_CODE = new Map(CAT.map((s) => [s.codigo, s]));
const STATION_TTL = 10 * 60e3;
const HOURS = 72; // misma ventana que mostraba el mapa
const cache = new Map(); // codigo -> { at, value }
const pending = new Map(); // codigo -> Promise (evita consultas duplicadas simultáneas)

export const ALERTAS_OFICIALES = false;
export const AVISO_ALERTAS = 'Las alertas oficiales del mapa DGA no están disponibles (el mapa exige verificación humana). Cauce evalúa con mediciones del DGASAT y umbrales oficiales guardados.';

export const umbralesDe = (codigo) => {
  const u = UMB[codigo];
  return u && u[0] && u[1] && u[2] ? { azul: u[0], amarilla: u[1], roja: u[2] } : null;
};

// Estaciones fluviométricas (miden caudal o nivel), como entregaba antes el mapa SAT
export function getNetwork() {
  const stations = CAT.filter((s) => s.tipo.includes('F')).map((s) => ({ ...s, alerta: null }));
  return Promise.resolve({ at: Date.now(), stations, alertasOficiales: ALERTAS_OFICIALES });
}

export function stationInfo(codigo) {
  return BY_CODE.get(codigo) || null;
}

// Últimas 72 h de caudal y nivel de una estación + umbrales oficiales (mismo formato que antes)
export function getStation(codigo) {
  const hit = cache.get(codigo);
  if (hit && Date.now() - hit.at < STATION_TTL) return Promise.resolve(hit.value);
  if (pending.has(codigo)) return pending.get(codigo);
  const run = (async () => {
    let series = null;
    for (let attempt = 0; attempt < 2 && !series; attempt++) {
      try {
        series = await query([{ codigo, param: PARAM.caudal }, { codigo, param: PARAM.nivel }], HOURS);
      } catch (e) {
        if (attempt) throw e;
      }
    }
    const u = umbralesDe(codigo);
    const mediciones = [
      ...(series[`${codigo}_${PARAM.caudal}`] || []).map(([t, valor]) => ({ parametro: 'Caudal', unidad: 'm3/s', valor, t, umbrales: u })),
      ...(series[`${codigo}_${PARAM.nivel}`] || []).map(([t, valor]) => ({ parametro: 'Nivel', unidad: 'm', valor, t, umbrales: null })),
    ];
    const value = mediciones.length ? { codigo, mediciones, consultado: Date.now() } : { codigo, sinDatos: true, consultado: Date.now() };
    cache.set(codigo, { at: Date.now(), value });
    return value;
  })().finally(() => pending.delete(codigo));
  pending.set(codigo, run);
  return run;
}
