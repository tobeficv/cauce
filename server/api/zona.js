import { evaluarZona } from '../lib/evaluar.js';
import { zonaDesdeDef } from '../lib/cuenca.js';

// GET /api/zona?z=longotoma → nivel de riesgo de la zona con mediciones DGA y pronóstico.
// GET /api/zona?z=lugar&d=… → lo mismo para un lugar marcado (d = definición de /api/cuenca).
// La consulta al DGASAT tarda 1–3 min: la CDN entrega el último resultado y refresca en segundo plano.
const memo = new Map();

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const d = req.query.d ? String(req.query.d) : null;
  const id = d ? 'd:' + d : String(req.query.z || 'longotoma');
  try {
    const hit = memo.get(id);
    const data = hit && Date.now() - hit.calculado < 5 * 60e3 ? hit : await evaluarZona(d ? zonaDesdeDef(d) : id);
    // Sin NINGUNA medición (DGA caída o lenta) no hay que responder como si fuera una revisión válida:
    // los celulares lo cuentan como falla y, si dura más de 1 h, avisan "sin datos" en vez de callar.
    if (data.rios.every((x) => x.sinDatos) || [...data.rios, ...data.lluvia].every((x) => x.sinDatos)) { // sin ningún río = sin lo esencial
      res.setHeader('Cache-Control', 'no-store');
      return res.status(502).json({ error: 'La DGA no entregó mediciones de caudal (sin respuesta del DGASAT)', avisos: data.avisos });
    }
    memo.set(id, data);
    if (memo.size > 200) memo.delete(memo.keys().next().value);
    // ?simular=2 → mismos datos reales, nivel forzado y marcado como simulacro (para probar la alarma)
    const sim = parseInt(req.query.simular, 10);
    if (sim >= 1 && sim <= 3) {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ ...data, nivel: sim, etiqueta: ['Sin riesgo', 'Precaución', 'Alerta', 'Peligro'][sim], simulacro: true,
        razones: [{ nivel: sim, texto: 'SIMULACRO: esto es una prueba, no hay riesgo real' }, ...data.razones] });
    }
    res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=1500');
    res.status(200).json(data);
  } catch (e) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(/inválida/.test(e.message) ? 400 : 502).json({ error: String(e.message || e) });
  }
}
