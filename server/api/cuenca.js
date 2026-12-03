import { cuencasDe, armarZona, geoParaApp, riosDibujo } from '../lib/cuenca.js';

// GET /api/cuenca?lat=&lon= → ríos aguas arriba del lugar (polígonos y cauces para el mapa). ~5 s.
// GET /api/cuenca?lat=&lon=&paso=2&o=lat,lon;lat,lon&n=Nombre → además confirma en la DGA qué estaciones
// de esas cuencas transmiten y arma la zona a vigilar (`def`, para /api/zona?d=). ~1–2 min.
export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const lat = parseFloat(req.query.lat), lon = parseFloat(req.query.lon);
  if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) return res.status(400).json({ error: 'lat/lon inválidos' });
  try {
    const o = req.query.o ? String(req.query.o).split(';').slice(0, 4).map((x) => x.split(',').map(Number)).filter(([a, b]) => Math.abs(a) <= 90 && Math.abs(b) <= 180).map(([a, b]) => ({ lat: a, lon: b })) : null;
    const cuencas = await cuencasDe(lat, lon, o);
    if (req.query.paso !== '2') {
      const rios = await Promise.all(cuencas.map(riosDibujo));
      res.setHeader('Cache-Control', 'public, s-maxage=86400');
      return res.status(200).json({ cuencas: geoParaApp(cuencas).map((c, i) => ({ ...c, cauces: rios[i] })) });
    }
    const zona = await armarZona(lat, lon, cuencas, req.query.n);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ ...zona, cuencas: cuencas.map((c) => ({ nombre: c.nombre, afluentes: c.afluentes, area: Math.round(c.area) })) });
  } catch (e) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(502).json({ error: String(e.message || e) });
  }
}
