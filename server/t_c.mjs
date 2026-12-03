import { cuencasDe, armarZona, zonaDesdeDef, geoParaApp } from './lib/cuenca.js';
const [lat, lon] = process.argv.slice(2).map(Number);
let t = Date.now();
const c = await cuencasDe(lat, lon);
console.log('paso1', (Date.now()-t)/1e3, 's');
for (const x of c) console.log(' ', x.nombre, Math.round(x.area), 'km2, a', x.dist.toFixed(1), 'km, pt', x.pt.lat.toFixed(4), x.pt.lon.toFixed(4));
console.log(' geo bytes', JSON.stringify(geoParaApp(c)).length);
if (process.argv[4] === 'full') {
  t = Date.now();
  const z = await armarZona(lat, lon, c, 'Prueba');
  console.log('paso2', (Date.now()-t)/1e3, 's', 'def len', z.def.length, 'revisadas', z.revisadas, 'en cuenca', z.enCuenca, z.fallas);
  z.rios.forEach((r) => console.log('  río', r.nombre, r.km, 'km', r.umbrales));
  z.lluvia.forEach((r) => console.log('  lluvia', r.nombre, r.km, 'km'));
  const zz = zonaDesdeDef(z.def); console.log(zz.pronostico);
}
