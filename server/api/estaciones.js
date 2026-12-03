import { getNetwork, getStation } from '../lib/dga.js';
import { summarize } from '../lib/analyze.js';

// GET /api/estaciones?c=08317001-8,08319001-9 → serie de 72 h, umbrales oficiales y tendencia (máx. 6)
export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const codes = String(req.query.c || '').split(',').map((s) => s.trim()).filter((s) => /^\d{8}-[\dK]$/i.test(s)).slice(0, 6);
  if (!codes.length) return res.status(400).json({ error: 'Parámetro c requerido (códigos DGA separados por coma)' });
  try {
    const net = await getNetwork();
    const byCode = new Map(net.stations.map((s) => [s.codigo, s]));
    const estaciones = [];
    for (const c of codes) {
      const st = byCode.get(c);
      if (!st) { estaciones.push({ codigo: c, error: 'desconocida' }); continue; }
      try {
        estaciones.push(summarize(st, await getStation(st.codigo, st.nombre)));
      } catch (e) {
        estaciones.push({ codigo: c, nombre: st.nombre, error: String(e.message || e) });
      }
    }
    res.setHeader('Cache-Control', 'public, s-maxage=600, stale-while-revalidate=1800');
    res.status(200).json({
      at: Date.now(),
      alertas: net.stations.filter((s) => s.alerta).map((s) => ({ c: s.codigo, n: s.nombre, lat: s.lat, lon: s.lon, ...s.alerta })),
      estaciones,
    });
  } catch (e) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(502).json({ error: String(e.message || e) });
  }
}
