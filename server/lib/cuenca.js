// Cuenca aguas arriba de un lugar marcado: qué ríos pueden crecer y llegar hasta ahí, y qué
// estaciones DGA quedan dentro de esa cuenca. La delimitación usa el Global Watershed Delineator
// (mghydro.com, MERIT-Hydro); las estaciones salen del catálogo DGA (data/estaciones.json).
import { readFileSync } from 'node:fs';
import { query, PARAM } from './dgasat.js';
import { getStation } from './dga.js';

const CAT = JSON.parse(readFileSync(new URL('../data/estaciones.json', import.meta.url))).estaciones
  .map(([codigo, nombre, lat, lon, tipo, alt]) => ({ codigo, nombre, lat, lon, tipo, alt }));
export const CATALOGO = new Map(CAT.map((s) => [s.codigo, s]));
// Umbrales oficiales leídos una vez del mapa SAT (server/t_u.mjs): codigo → [azul, amarillo, rojo] | null
let UMB = {};
try { UMB = JSON.parse(readFileSync(new URL('../data/umbrales.json', import.meta.url))).umbrales; } catch {}

const MG = 'https://mghydro.com/app';
const RAD = Math.PI / 180;
export function km(a, b) {
  const dLat = (b.lat - a.lat) * RAD, dLon = (b.lon - a.lon) * RAD;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(dLon / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
function rumbo(a, b) {
  const ang = (Math.atan2((b.lon - a.lon) * Math.cos(a.lat * RAD), b.lat - a.lat) / RAD + 360) % 360;
  return ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'][Math.round(ang / 45) % 8];
}

async function getJSON(url, timeout = 30e3) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { 'User-Agent': 'Cauce/1.0 (alertas de crecida, Chile)' } });
    if (!r.ok) throw new Error(`delimitador HTTP ${r.status}`);
    return await r.json();
  } finally { clearTimeout(t); }
}

// Polígonos (lista de anillos exteriores + huecos) de un GeoJSON
function rings(fc) {
  const out = [];
  for (const f of fc.features || []) {
    const g = f.geometry;
    if (g?.type === 'Polygon') out.push(g.coordinates);
    if (g?.type === 'MultiPolygon') out.push(...g.coordinates);
  }
  return out;
}
export function inside(p, polys) {
  let c = false;
  for (const poly of polys) for (const ring of poly) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if ((yi > p.lat) !== (yj > p.lat) && p.lon < ((xj - xi) * (p.lat - yi)) / (yj - yi) + xi) c = !c;
    }
  }
  return c;
}
// Versión liviana para dibujar en el celular (~400 m de detalle)
function simplify(polys) {
  return polys.map((poly) => poly.map((ring) => {
    const out = [];
    for (const [x, y] of ring) {
      const l = out[out.length - 1];
      if (!l || Math.hypot(x - l[0], y - l[1]) > 0.004) out.push([+x.toFixed(4), +y.toFixed(4)]);
    }
    if (out.length > 2) out.push(out[0]);
    return out;
  }).filter((r) => r.length > 3)).filter((p) => p.length);
}

async function delinear(lat, lon) {
  const fc = await getJSON(`${MG}/watershed_api?lat=${lat.toFixed(5)}&lng=${lon.toFixed(5)}&precision=low`).catch(async () => {
    await new Promise((r) => setTimeout(r, 1500));
    return getJSON(`${MG}/watershed_api?lat=${lat.toFixed(5)}&lng=${lon.toFixed(5)}&precision=low`);
  });
  const polys = rings(fc);
  const pr = fc.features?.[0]?.properties || {};
  const area = parseFloat(String(pr.area_km2 || '').replace(/,/g, ''));
  if (!polys.length || !(area > 0)) throw new Error('sin cuenca');
  return { pt: { lat, lon }, outlet: { lat: +pr.outlet_lat, lon: +pr.outlet_lng }, area, polys };
}

function bbox(c) {
  let s = Infinity, w = Infinity, n = -Infinity, e = -Infinity;
  for (const poly of c.polys) for (const [x, y] of poly[0]) { s = Math.min(s, y); n = Math.max(n, y); w = Math.min(w, x); e = Math.max(e, x); }
  return { s, w, n, e };
}
function iou(a, b) {
  const ix = Math.max(0, Math.min(a.e, b.e) - Math.max(a.w, b.w)), iy = Math.max(0, Math.min(a.n, b.n) - Math.max(a.s, b.s));
  const area = (r) => (r.e - r.w) * (r.n - r.s);
  return (ix * iy) / (area(a) + area(b) - ix * iy);
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k]).catch(() => null); }
  }));
  return out;
}

// Descripción del río: OSM no sirve en la salida (nombra quebraditas vecinas y tarda ~45 s), así que se
// describe por distancia y tamaño, con las estaciones fluviométricas DGA que tiene aguas arriba.
function nombreRio(c, lugar) {
  const fl = CAT.filter((s) => s.tipo.includes('F') && inside(s, c.polys)).sort((a, b) => km(a, c.outlet) - km(b, c.outlet));
  const rios = [...new Set(fl.map((s) => s.nombre.replace(/\s+(en|antes|bajo|aguas|junta)\s.*$/i, '')))].slice(0, 3);
  const tipo = c.area < 50 ? 'Quebrada o estero' : c.area < 300 ? 'Estero o río' : 'Río';
  const donde = c.dist < 0.3 ? 'en el lugar' : `a ${c.dist.toFixed(1).replace('.', ',')} km al ${rumbo(lugar, c.outlet)}`;
  return { nombre: `${tipo} ${donde}`, afluentes: rios };
}

// Paso 1: cuencas que llegan al lugar. Además de la del punto exacto, revisa a 0,7 y 1,5 km:
// si marcas tu carpa a 1 km del río, el punto exacto cae en una quebradita, pero lo que
// importa es el río grande que pasa al lado.
export async function cuencasDe(lat, lon, salidas) {
  const lugar = { lat, lon };
  let pts;
  if (salidas?.length) pts = salidas; // paso 2: ya se sabe qué puntos usar
  else {
    pts = [lugar];
    for (const r of [0.7, 1.5]) for (let a = 0; a < 360; a += 45) {
      pts.push({ lat: lat + (r / 111) * Math.cos(a * RAD), lon: lon + (r / (111 * Math.cos(lat * RAD))) * Math.sin(a * RAD) });
    }
  }
  const res = (await pool(pts, 3, (p) => delinear(p.lat, p.lon))).filter(Boolean);
  if (!res.length) throw new Error('No se pudo delimitar la cuenca de este punto (¿está en el mar o fuera de un valle?)');
  const propia = res.find((c) => c.pt.lat === lat && c.pt.lon === lon) || null;
  const distintas = [];
  for (const c of [...res].sort((a, b) => b.area - a.area)) {
    c.dist = km(lugar, c.outlet);
    if (c !== propia && (c.area < 20 || c.dist > 2.5)) continue; // quebradas vecinas que no pasan por aquí
    // mismo río más arriba (o un afluente) ya incluido; el borde del polígono es aproximado, así que
    // también cuenta como el mismo río si el área casi coincide y las salidas están cerca
    if (distintas.some((d) => inside(c.outlet, d.polys) || (Math.abs(d.area - c.area) / d.area < 0.06 && km(d.outlet, c.outlet) < 4 && iou(bbox(d), bbox(c)) > 0.85))) continue;
    distintas.push(c);
  }
  return distintas.slice(0, 4).map((c) => ({ ...c, ...nombreRio(c, lugar) }));
}

// Muestra repartida: el más cercano primero y luego los más alejados entre sí
// (`fijos`: puntos ya elegidos que cuentan para la distancia pero no se devuelven)
function repartir(list, n, desde, fijos = []) {
  const rest = [...list].sort((a, b) => km(a, desde) - km(b, desde));
  const out = [];
  if (!fijos.length && rest.length) out.push(rest.shift());
  while (out.length < n && rest.length) {
    let best = 0, bd = -1;
    rest.forEach((s, i) => {
      const d = Math.min(...[...fijos, ...out].map((o) => km(o, s)));
      if (d > bd) { bd = d; best = i; }
    });
    out.push(rest.splice(best, 1)[0]);
  }
  return out;
}

function puntosPronostico(cuencas, lugar, n = 6) {
  const all = cuencas.flatMap((c) => c.polys);
  let s = Infinity, w = Infinity, no = -Infinity, e = -Infinity;
  for (const poly of all) for (const [x, y] of poly[0]) { s = Math.min(s, y); no = Math.max(no, y); w = Math.min(w, x); e = Math.max(e, x); }
  const step = Math.max(0.03, Math.max(no - s, e - w) / 14);
  const grid = [];
  for (let y = s + step / 2; y < no; y += step) for (let x = w + step / 2; x < e; x += step) if (inside({ lat: y, lon: x }, all)) grid.push({ lat: +y.toFixed(3), lon: +x.toFixed(3) });
  return [{ lat: +lugar.lat.toFixed(3), lon: +lugar.lon.toFixed(3) }, ...repartir(grid.filter((p) => km(p, lugar) > 4), n - 1, lugar, [lugar])];
}
export function nombrePunto(p, lugar) {
  const d = km(p, lugar);
  if (d < 2) return 'El lugar marcado';
  const st = CAT.filter((s) => km(s, p) < 6).sort((a, b) => km(a, p) - km(b, p))[0];
  return st ? `Cerca de ${st.nombre.replace(/^R[íi]o .* en /i, '')}` : `${Math.round(d)} km al ${rumbo(lugar, p)}`;
}

// Paso 2: confirma en el DGASAT qué estaciones transmiten caudal o lluvia de verdad, y lee los
// umbrales oficiales azul/amarillo/rojo. Devuelve la definición compacta de la zona.
export async function armarZona(lat, lon, cuencas, nombre) {
  const lugar = { lat, lon };
  const all = cuencas.flatMap((c) => c.polys);
  const dentro = CAT.filter((s) => inside(s, all) || km(s, lugar) <= 3);
  const fl = dentro.filter((s) => s.tipo.includes('F')).sort((a, b) => km(a, lugar) - km(b, lugar)).slice(0, 7);
  const me = repartir(dentro.filter((s) => s.tipo.includes('M') && !fl.includes(s)), Math.max(0, 21 - fl.length), lugar);
  const cand = [...fl, ...me];
  const grupos = [];
  for (let i = 0; i < cand.length; i += 3) grupos.push(cand.slice(i, i + 3).flatMap((s) => [{ codigo: s.codigo, param: PARAM.caudal }, { codigo: s.codigo, param: PARAM.ppt }]));
  const fallas = [], t0 = Date.now();
  const res = await Promise.all(grupos.map((g) => query(g, 8).catch(() => null)));
  // El DGASAT a veces no responde a tiempo: se reintenta una vez y, si sigue fallando, esas
  // estaciones se incluyen igual según el catálogo (mejor un aviso de "sin datos" que dejarlas fuera)
  for (let i = 0; i < grupos.length; i++) {
    if (res[i] || Date.now() - t0 > 170e3) continue;
    res[i] = await query(grupos[i], 8).catch((e) => { fallas.push(e.message); return null; });
  }
  const series = Object.assign({}, ...res.filter(Boolean));
  const dudosas = new Set(grupos.filter((g, i) => !res[i]).flatMap((g) => g.map((x) => x.codigo)));
  const tiene = (s, p) => (series[`${s.codigo}_${p}`] || []).length > 0 || (dudosas.has(s.codigo) && s.tipo.includes(p === PARAM.caudal ? 'F' : 'M'));
  const rios = cand.filter((s) => tiene(s, PARAM.caudal)).slice(0, 5);
  const lluvia = repartir(cand.filter((s) => tiene(s, PARAM.ppt)), 9, lugar);
  // Umbrales oficiales (mapa SAT; puede fallar → se vigila igual por la velocidad de subida)
  const umbrales = await Promise.all(rios.map(async (s) => {
    if (s.codigo in UMB) return UMB[s.codigo];
    try {
      const st = await getStation(s.codigo, s.nombre);
      const u = (st.mediciones || []).find((m) => /caudal/i.test(m.parametro || '') && m.umbrales)?.umbrales;
      return u && u.azul && u.amarilla && u.roja ? [u.azul, u.amarilla, u.roja] : null;
    } catch { return null; }
  }));
  const def = {
    v: 1, n: String(nombre || 'Lugar marcado').slice(0, 40), la: +lat.toFixed(4), lo: +lon.toFixed(4),
    r: rios.map((s, i) => [s.codigo, ...(umbrales[i] || [])]),
    l: lluvia.map((s) => s.codigo),
    p: puntosPronostico(cuencas, lugar).map((p) => [p.lat, p.lon]),
  };
  return {
    def: Buffer.from(JSON.stringify(def)).toString('base64url'),
    rios: rios.map((s, i) => ({ codigo: s.codigo, nombre: s.nombre, lat: s.lat, lon: s.lon, km: Math.round(km(s, lugar)), umbrales: umbrales[i] })),
    lluvia: lluvia.map((s) => ({ codigo: s.codigo, nombre: s.nombre, lat: s.lat, lon: s.lon, km: Math.round(km(s, lugar)) })),
    revisadas: cand.length, enCuenca: dentro.length, sinConfirmar: [...dudosas], fallas,
  };
}

// Definición compacta (?d=) → zona en el formato de lib/zonas.js
export function zonaDesdeDef(d) {
  const o = JSON.parse(Buffer.from(String(d), 'base64url').toString('utf8'));
  const okCod = (c) => typeof c === 'string' && CATALOGO.has(c);
  if (o.v !== 1 || !Array.isArray(o.r) || !Array.isArray(o.l) || !Array.isArray(o.p) || o.r.length > 8 || o.l.length > 12 || o.p.length > 8) throw new Error('Definición de zona inválida');
  const lugar = { lat: +o.la, lon: +o.lo };
  if (!(Math.abs(lugar.lat) <= 90 && Math.abs(lugar.lon) <= 180)) throw new Error('Definición de zona inválida');
  return {
    nombre: String(o.n || 'Lugar marcado').slice(0, 40), lat: lugar.lat, lon: lugar.lon,
    rios: o.r.filter((x) => okCod(x[0])).map(([c, az, am, ro]) => {
      const s = CATALOGO.get(c);
      return { codigo: c, nombre: s.nombre, km: Math.round(km(s, lugar)), umbrales: az > 0 && am > 0 && ro > 0 ? { azul: +az, amarilla: +am, roja: +ro } : null };
    }),
    lluvia: o.l.filter(okCod).map((c) => { const s = CATALOGO.get(c); return { codigo: c, nombre: s.nombre, km: Math.round(km(s, lugar)) }; }),
    pronostico: o.p.map(([la, lo]) => ({ lat: +la, lon: +lo, nombre: nombrePunto({ lat: +la, lon: +lo }, lugar) })),
  };
}

export function geoParaApp(cuencas) {
  return cuencas.map((c) => ({ nombre: c.nombre, afluentes: c.afluentes, area: Math.round(c.area), dist: +c.dist.toFixed(1), salida: c.outlet, pt: c.pt, polys: simplify(c.polys) }));
}
export async function riosDibujo(c) {
  try {
    const fc = await getJSON(`${MG}/upstream_rivers_api?lat=${c.pt.lat.toFixed(5)}&lng=${c.pt.lon.toFixed(5)}&precision=low`);
    return (fc.features || []).filter((f) => (f.properties?.sorder || 0) >= 2 || fc.features.length < 30)
      .map((f) => ({ o: f.properties?.sorder || 1, c: f.geometry.coordinates.map(([x, y]) => [+y.toFixed(4), +x.toFixed(4)]) }));
  } catch { return []; }
}
