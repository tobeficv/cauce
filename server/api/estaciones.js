import { getNetwork, getStation, AVISO_ALERTAS } from '../lib/dga.js';
import { summarize } from '../lib/analyze.js';

// GET /api/estaciones?c=08317001-8,08319001-9 → serie de 72 h, umbrales oficiales y tendencia (máx. 6)
export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const codes = String(req.query.c || '').split(',').map((s) => s.trim()).filter((s) => /^\d{8}-[\dK]$/i.test(s)).slice(0, 6);
  if (!codes.length) return res.status(400).json({ error: 'Parámetro c requerido (códigos DGA separados por coma)' });
  try {
    const net = await getNetwork();
    const byCode = new Map(net.stations.map((s) => [s.codigo, s]));
    // Cada consulta al DGASAT tarda ~1 min: van en paralelo (cada una con su propia sesión)
    const estaciones = await Promise.all(codes.map(async (c) => {
      const st = byCode.get(c);
      if (!st) return { codigo: c, error: 'desconocida' };
      try {
        return summarize(st, await getStation(st.codigo));
      } catch (e) {
        return { codigo: c, nombre: st.nombre, error: String(e.message || e) };
      }
    }));
    res.setHeader('Cache-Control', 'public, s-maxage=600, stale-while-revalidate=1800');
    res.status(200).json({
      at: Date.now(),
      alertasOficiales: net.alertasOficiales,
      aviso: AVISO_ALERTAS,
      estaciones,
    });
  } catch (e) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(502).json({ error: String(e.message || e) });
  }
}
