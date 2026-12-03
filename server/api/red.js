import { getNetwork } from '../lib/dga.js';

// GET /api/red → todas las estaciones fluviométricas de la DGA con su alerta oficial vigente
export default async function handler(req, res) {
  try {
    const net = await getNetwork();
    res.setHeader('Cache-Control', 'public, s-maxage=600, stale-while-revalidate=3600');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.status(200).json({
      fuente: 'DGA – Información hidrométrica en línea (datos provisionales)',
      at: net.at,
      estaciones: net.stations.map((s) => ({ c: s.codigo, n: s.nombre, lat: s.lat, lon: s.lon, alt: s.alt, alerta: s.alerta })),
    });
  } catch (e) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(502).json({ error: String(e.message || e) });
  }
}
