// Zonas vigiladas con estaciones elegidas a mano. Umbrales de caudal: oficiales de la DGA
// (azul/amarillo/rojo del sistema de alertas hidrometeorológicas, obtenidos el 16/10/2026).
import { PARAM } from './dgasat.js';

export const ZONAS = {
  longotoma: {
    nombre: 'Longotoma (desembocadura Petorca – La Ligua)',
    lat: -32.393, lon: -71.372,
    rios: [
      { codigo: '05110002-6', nombre: 'Río Petorca en Hierro Viejo', cuenca: 'Petorca', km: 40, umbrales: { azul: 61.128, amarilla: 79.155, roja: 98.356 } },
      { codigo: '05100001-3', nombre: 'Río Sobrante en Piñadero', cuenca: 'Petorca', km: 66, umbrales: { azul: 7.794, amarilla: 10.765, roja: 12.86 } },
      { codigo: '05101001-9', nombre: 'Río Pedernal en Tejada', cuenca: 'Petorca', km: 69, umbrales: null },
      { codigo: '05200001-7', nombre: 'Río Alicahue en Colliguay', cuenca: 'La Ligua', km: 61, umbrales: { azul: 4.741, amarilla: 8.899, roja: 12.108 } },
    ],
    lluvia: [
      { codigo: '05120006-3', nombre: 'Longotoma', cuenca: 'Petorca', km: 2 },
      { codigo: '05101006-K', nombre: 'Chalaco', cuenca: 'Petorca', km: 61 },
      { codigo: '05110002-6', nombre: 'Hierro Viejo (río Petorca)', cuenca: 'Petorca', km: 40 },
      { codigo: '05100006-4', nombre: 'El Sobrante Hacienda', cuenca: 'Petorca', km: 59 },
      { codigo: '05120004-7', nombre: 'Las Colmenas', cuenca: 'Petorca', km: 15 },
      { codigo: '05200006-8', nombre: 'Alicahue', cuenca: 'La Ligua', km: 60 },
      { codigo: '05210002-K', nombre: 'La Viña', cuenca: 'La Ligua', km: 45 },
      { codigo: '05220006-7', nombre: 'Chacrilla', cuenca: 'La Ligua', km: 31 },
      { codigo: '05221005-4', nombre: 'Valle Hermoso', cuenca: 'La Ligua', km: 19 },
    ],
    // Puntos para el pronóstico de lluvia (Open-Meteo): costa, valles y cabeceras
    pronostico: [
      { nombre: 'Longotoma', lat: -32.393, lon: -71.372 },
      { nombre: 'Petorca', lat: -32.25, lon: -70.93 },
      { nombre: 'Chalaco', lat: -32.18, lon: -70.79 },
      { nombre: 'Cabildo', lat: -32.43, lon: -71.07 },
      { nombre: 'Alicahue', lat: -32.34, lon: -70.75 },
      { nombre: 'Cabecera Sobrante', lat: -32.19, lon: -70.48 },
    ],
  },
};

// Arma las consultas al DGASAT: máx. 3 estaciones y 6 parámetros cada una
export function plan(z) {
  const items = [
    ...z.rios.map((r) => ({ codigo: r.codigo, param: PARAM.caudal })),
    ...z.lluvia.map((l) => ({ codigo: l.codigo, param: PARAM.ppt })),
  ];
  const groups = [];
  for (const it of items) {
    let g = groups.find((g) => g.length < 6 && (new Set([...g.map((x) => x.codigo), it.codigo]).size <= 3));
    if (!g) groups.push((g = []));
    g.push(it);
  }
  return groups;
}
