// Evalúa una zona con mediciones DGA (caudal + lluvia cada 30 min) y pronóstico Open-Meteo.
import { query } from './dgasat.js';
import { ZONAS, plan } from './zonas.js';
import { PARAM } from './dgasat.js';

const H = 3600e3;
const STALE = 2.5 * H; // la DGA transmite cada 30–60 min
const ETIQUETAS = ['Sin riesgo', 'Precaución', 'Alerta', 'Peligro'];
const NIV = ['normal', 'azul', 'amarilla', 'roja'];
const fmt = (v) => (v >= 100 ? Math.round(v) : v >= 10 ? v.toFixed(1) : v.toFixed(2));

function sumSince(serie, ms, now) { return serie.filter(([t]) => t > now - ms).reduce((s, [, v]) => s + v, 0); }
function valueAt(serie, t, tol = 50 * 60e3) {
  let best = null;
  for (const p of serie) if (Math.abs(p[0] - t) <= tol && (!best || Math.abs(p[0] - t) < Math.abs(best[0] - t))) best = p;
  return best ? best[1] : null;
}

async function forecast(z) {
  const url = 'https://api.open-meteo.com/v1/forecast?latitude=' + z.pronostico.map((p) => p.lat).join(',') + '&longitude=' + z.pronostico.map((p) => p.lon).join(',') +
    '&hourly=precipitation,freezing_level_height&forecast_days=3&timezone=GMT&models=best_match';
  const d = await (await fetch(url)).json();
  const arr = Array.isArray(d) ? d : [d];
  const now = Date.now();
  return z.pronostico.map((p, i) => {
    const h = arr[i].hourly;
    let p24 = 0, p48 = 0, max1h = 0, fz = null, fzw = 0, primera = null;
    h.time.forEach((t, k) => {
      const ts = Date.parse(t + 'Z'), dt = (ts - now) / H, v = h.precipitation[k] || 0;
      if (dt <= 0 || dt > 48) return;
      if (dt <= 24) p24 += v;
      p48 += v; max1h = Math.max(max1h, v);
      if (v >= 0.5 && primera == null) primera = ts;
      if (v > 0 && h.freezing_level_height[k] != null) { fz = (fz || 0) + h.freezing_level_height[k] * v; fzw += v; }
    });
    return { nombre: p.nombre, elevacion: arr[i].elevation, p24: +p24.toFixed(1), p48: +p48.toFixed(1), max1h: +max1h.toFixed(1), isoterma: fzw ? Math.round(fz / fzw) : null, primeraLluvia: primera };
  });
}

// `id`: nombre de una zona fija (lib/zonas.js) o la zona ya armada de un lugar marcado (lib/cuenca.js)
export async function evaluarZona(id, { at } = {}) {
  const z = typeof id === 'object' ? id : ZONAS[id];
  if (!z) throw new Error('Zona desconocida');
  const now = at || Date.now(); // `at`: reevaluar un momento pasado (pruebas con eventos históricos)
  const fallas = [];
  const [series, pron] = await Promise.all([
    Promise.all(plan(z).map((g) => query(g, 30, now)
      // El DGASAT a veces responde 502 a una consulta suelta: se reintenta una vez antes de darla por perdida
      .catch(() => new Promise((ok) => setTimeout(ok, 3000)).then(() => query(g, 30, now)))
      .catch((e) => { fallas.push(e.message); return {}; }))).then((rs) => {
      // El DGASAT entrega días completos: descartar puntos posteriores a `now` (importa al reevaluar el pasado)
      const all = Object.assign({}, ...rs);
      for (const k in all) all[k] = all[k].filter(([t]) => t <= now);
      return all;
    }),
    at ? Promise.resolve(null) : forecast(z).catch((e) => { fallas.push('pronóstico: ' + e.message); return null; }),
  ]);

  const razones = [];
  let nivel = 0;
  const subir = (n, txt) => { nivel = Math.max(nivel, n); razones.push({ nivel: n, texto: txt }); };

  // --- Ríos: caudal medido vs umbrales oficiales DGA + velocidad de subida
  const rios = z.rios.map((r) => {
    const s = (series[`${r.codigo}_${PARAM.caudal}`] || []).sort((a, b) => a[0] - b[0]);
    const last = s[s.length - 1];
    if (!last) return { ...r, sinDatos: true };
    const edadMin = Math.round((now - last[0]) / 60e3);
    const vigente = now - last[0] <= STALE;
    const v3 = valueAt(s, last[0] - 3 * H), v1 = valueAt(s, last[0] - H);
    const cambio3h = v3 != null && v3 > 0 ? (last[1] - v3) / v3 : null;
    let n = 0;
    const u = r.umbrales;
    if (u) n = last[1] >= u.roja ? 3 : last[1] >= u.amarilla ? 2 : last[1] >= u.azul ? 1 : 0;
    if (vigente) {
      if (n) subir(n, `${r.nombre}: ${fmt(last[1])} m³/s, sobre umbral ${NIV[n].toUpperCase()} de la DGA`);
      // Subida brusca. Se mide en m³/s y no en %, porque estos ríos suelen estar casi secos:
      // pasar de 0 a 7 m³/s (13/06/2024 en el Petorca) es una crecida aunque el % no se pueda calcular.
      const subida = v3 != null ? last[1] - v3 : null;
      // Sin umbral DGA (Pedernal): referencia de 8 m³/s, o el doble del caudal habitual en ríos grandes
      const med = [...s.map((p) => p[1])].sort((a, b) => a - b)[Math.floor(s.length / 2)];
      const ref = u ? u.azul : Math.max(8, 2 * med);
      if (subida != null && subida >= ref * 0.25 && subida >= 1) subir(Math.max(n, 2), `${r.nombre} subió ${fmt(subida)} m³/s en 3 h (${fmt(v3)} → ${fmt(last[1])}): crecida en curso`);
      else if (subida != null && subida >= ref * 0.1 && subida >= 0.5) subir(Math.max(n, 1), `${r.nombre} sube: +${fmt(subida)} m³/s en 3 h (${fmt(v3)} → ${fmt(last[1])})`);
      else if (u && !n && last[1] >= u.azul * 0.8) subir(1, `${r.nombre} cerca del umbral azul (${fmt(last[1])} de ${fmt(u.azul)} m³/s)`);
    }
    return { ...r, valor: last[1], t: last[0], edadMin, vigente, nivel: n, cambio3h, cambio1h: v1 != null && v1 > 0 ? (last[1] - v1) / v1 : null,
      serie: s.filter(([t]) => t > now - 30 * H).map(([t, v]) => [t, v]) };
  });

  // --- Lluvia medida (pluviómetros DGA)
  const lluvia = z.lluvia.map((l) => {
    const s = (series[`${l.codigo}_${PARAM.ppt}`] || []).sort((a, b) => a[0] - b[0]);
    const last = s[s.length - 1];
    if (!last) return { ...l, sinDatos: true };
    const vigente = now - last[0] <= STALE;
    return { ...l, t: last[0], edadMin: Math.round((now - last[0]) / 60e3), vigente,
      mm1h: +sumSince(s, H + 60e3, last[0]).toFixed(1), mm3h: +sumSince(s, 3 * H + 60e3, last[0]).toFixed(1), mm24h: +sumSince(s, 24 * H + 60e3, last[0]).toFixed(1) };
  });
  const vig = lluvia.filter((l) => l.vigente);
  const max24 = vig.reduce((m, l) => (l.mm24h > m.mm24h ? l : m), { mm24h: 0 });
  const max1 = vig.reduce((m, l) => (l.mm1h > m.mm1h ? l : m), { mm1h: 0 });
  // Calibrado con los temporales de jun-2024 (53–71 mm/día en la zona → Alerta; ríos aún bajo umbral azul)
  const n60 = vig.filter((l) => l.mm24h >= 60).length;
  // Un chubasco extremo en UNA estación puede ser falla del sensor: para "Peligro" se exige que otra
  // estación muestre lluvia fuerte a la vez; si no, queda en "Alerta" con la advertencia.
  const corroborado = vig.some((l) => l !== max1 && (l.mm1h >= 8 || l.mm3h >= 20));
  if (max1.mm1h >= 25 && !corroborado && max24.mm24h < 90 && n60 < 3) {
    subir(2, `Chubasco extremo: ${fmt(max1.mm1h)} mm en 1 h en ${max1.nombre} (solo esa estación lo registra; podría ser error del sensor)`);
  } else if (max24.mm24h >= 90 || n60 >= 3 || max1.mm1h >= 25) subir(3, max1.mm1h >= 25 ? `Chubasco extremo: ${fmt(max1.mm1h)} mm en 1 h en ${max1.nombre}` : `Lluvia muy intensa en la cuenca: ${fmt(max24.mm24h)} mm en 24 h en ${max24.nombre}` + (n60 >= 3 ? ` (${n60} estaciones sobre 60 mm)` : ''));
  else if (max24.mm24h >= 40 || max1.mm1h >= 12) subir(2, max1.mm1h >= 12 ? `Chubasco intenso: ${fmt(max1.mm1h)} mm en 1 h en ${max1.nombre}` : `Lluvia fuerte: ${fmt(max24.mm24h)} mm en 24 h en ${max24.nombre}`);
  else if (max24.mm24h >= 20 || max1.mm1h >= 6) subir(1, max1.mm1h >= 6 ? `Lluvia intensa: ${fmt(max1.mm1h)} mm en 1 h en ${max1.nombre}` : `Lluvia acumulada: ${fmt(max24.mm24h)} mm en 24 h en ${max24.nombre}`);

  // --- Pronóstico (no es medición: máximo "Precaución", salvo eventos muy grandes)
  if (pron) {
    const p = pron.reduce((m, x) => (x.p24 > m.p24 ? x : m), pron[0]);
    const iso = pron.reduce((m, x) => ((x.elevacion ?? -1) > (m?.elevacion ?? -1) ? x : m), null)?.isoterma; // punto más alto = cabecera
    if (p.p24 >= 60) subir(2, `Pronóstico: ${fmt(p.p24)} mm en las próximas 24 h en ${p.nombre}`);
    else if (p.p24 >= 25 || p.max1h >= 8) subir(1, `Pronóstico: ${fmt(p.p24)} mm en las próximas 24 h en ${p.nombre}` + (p.max1h >= 8 ? `, hasta ${fmt(p.max1h)} mm/h` : ''));
    if (iso && iso > 3000 && pron.some((x) => x.p48 >= 20)) subir(1, `Lluvia pronosticada con isoterma alta (${iso} m): en la cordillera lloverá en vez de nevar`);
  }

  const sinVig = [...rios, ...lluvia].filter((x) => !x.sinDatos && !x.vigente).map((x) => x.nombre);
  const sinDatos = [...rios, ...lluvia].filter((x) => x.sinDatos).map((x) => x.nombre);
  razones.sort((a, b) => b.nivel - a.nivel);
  return {
    zona: typeof id === 'object' ? 'lugar' : id, nombre: z.nombre, lat: z.lat, lon: z.lon,
    nivel, etiqueta: ETIQUETAS[nivel],
    razones: razones.length ? razones : [{ nivel: 0, texto: 'Ríos bajo los umbrales oficiales y sin lluvia relevante medida ni pronosticada' }],
    rios, lluvia, pronostico: pron,
    avisos: [
      ...(sinVig.length ? [`Sin datos recientes de: ${sinVig.join(', ')}`] : []),
      ...(sinDatos.length ? [`Sin datos de: ${sinDatos.join(', ')}`] : []),
      ...fallas.map((f) => `Falla de consulta: ${f}`),
    ],
    calculado: now,
    fuente: 'DGA (DGASAT, datos provisionales) · Open-Meteo',
  };
}
