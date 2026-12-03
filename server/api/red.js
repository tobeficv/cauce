import { getNetwork, umbralesDe, AVISO_ALERTAS } from '../lib/dga.js';

// GET /api/red → estaciones fluviométricas de la DGA (catálogo) con sus umbrales oficiales
export default async function handler(req, res) {
  try {
    const net = await getNetwork();
    res.setHeader('Cache-Control', 'public, s-maxage=600, stale-while-revalidate=3600');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.status(200).json({
      fuente: 'DGA – catálogo de estaciones satelitales (DGASAT)',
      alertasOficiales: net.alertasOficiales,
      aviso: AVISO_ALERTAS,
      at: net.at,
      estaciones: net.stations.map((s) => ({ c: s.codigo, n: s.nombre, lat: s.lat, lon: s.lon, alt: s.alt, umbrales: umbralesDe(s.codigo) })),
    });
  } catch (e) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(502).json({ error: String(e.message || e) });
  }
}
