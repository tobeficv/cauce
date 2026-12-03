// Lee una vez los umbrales oficiales (azul/amarillo/rojo) de todas las estaciones fluviométricas del catálogo
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { getStation } from './lib/dga.js';
const cat = JSON.parse(readFileSync('data/estaciones.json')).estaciones.filter((s) => s[4].includes('F'));
const out = existsSync('data/umbrales.json') ? JSON.parse(readFileSync('data/umbrales.json')).umbrales : {};
let n = 0;
for (const [codigo, nombre] of cat) {
  if (codigo in out) continue;
  let u = null, ok = false;
  for (let k = 0; k < 3 && !ok; k++) {
    try {
      const st = await getStation(codigo, nombre);
      if (st.sinRespuesta) continue;
      ok = true;
      const m = (st.mediciones || []).find((x) => /caudal/i.test(x.parametro || '') && x.umbrales);
      if (m && m.umbrales.azul && m.umbrales.amarilla && m.umbrales.roja) u = [m.umbrales.azul, m.umbrales.amarilla, m.umbrales.roja].map((v) => +(+v).toFixed(3));
    } catch (e) { await new Promise((r) => setTimeout(r, 3000)); }
  }
  if (ok) out[codigo] = u;
  if (++n % 10 === 0) { writeFileSync('data/umbrales.json', JSON.stringify({ fuente: 'DGA mapa SAT, umbrales oficiales de alerta (m³/s), ' + new Date().toISOString().slice(0, 10), umbrales: out })); console.log(n, Object.keys(out).length, Object.values(out).filter(Boolean).length); }
}
writeFileSync('data/umbrales.json', JSON.stringify({ fuente: 'DGA mapa SAT, umbrales oficiales de alerta (m³/s), ' + new Date().toISOString().slice(0, 10), umbrales: out }));
console.log('fin', Object.keys(out).length, 'con umbral', Object.values(out).filter(Boolean).length);
