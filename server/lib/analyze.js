// Resume la serie de una estación: último valor, antigüedad, nivel oficial y tendencia.
const LEVELS = ['normal', 'azul', 'amarilla', 'roja'];
export const STALE_MIN = 3 * 60; // la DGA transmite cada 30–60 min; más de 3 h sin datos = no confiable

export function summarize(station, detail, now = Date.now()) {
  const out = { codigo: station.codigo, nombre: station.nombre, lat: station.lat, lon: station.lon, alerta: station.alerta };
  if (detail?.sinRespuesta) return { ...out, sinRespuesta: true }; // la DGA no entregó la serie (no es falta de datos)
  const all = (detail?.mediciones || []).filter((m) => m.valor != null && m.t);
  if (!all.length) return { ...out, sinDatos: true };
  // Preferimos caudal; si la estación solo mide nivel, usamos nivel
  const param = all.some((m) => /caudal/i.test(m.parametro)) ? all.filter((m) => /caudal/i.test(m.parametro)) : all;
  const series = param.sort((a, b) => a.t - b.t);
  const last = series[series.length - 1];
  const u = last.umbrales || series.find((m) => m.umbrales)?.umbrales || null;
  const edadMin = Math.round((now - last.t) / 60e3);

  let nivel = 0;
  if (u) {
    if (u.roja && last.valor >= u.roja) nivel = 3;
    else if (u.amarilla && last.valor >= u.amarilla) nivel = 2;
    else if (u.azul && last.valor >= u.azul) nivel = 1;
  }
  // Tendencia: cambio en las últimas 3 h y 24 h
  const at = (h) => {
    const target = last.t - h * 3600e3;
    let best = null;
    for (const m of series) if (Math.abs(m.t - target) < 45 * 60e3 && (!best || Math.abs(m.t - target) < Math.abs(best.t - target))) best = m;
    return best;
  };
  const v3 = at(3), v24 = at(24);
  const cambio3h = v3 && v3.valor > 0 ? (last.valor - v3.valor) / v3.valor : null;
  const cambio24h = v24 && v24.valor > 0 ? (last.valor - v24.valor) / v24.valor : null;
  // Si sube, ¿en cuántas horas alcanzaría el próximo umbral a este ritmo? (estimación lineal, solo orientativa)
  let horasAlSiguiente = null, siguiente = null;
  if (u && v3 && last.valor > v3.valor) {
    const next = [u.azul, u.amarilla, u.roja].find((x) => x && x > last.valor);
    if (next) {
      const rate = (last.valor - v3.valor) / 3;
      horasAlSiguiente = Math.round(((next - last.valor) / rate) * 10) / 10;
      siguiente = LEVELS[[u.azul, u.amarilla, u.roja].indexOf(next) + 1];
    }
  }
  return {
    ...out,
    parametro: last.parametro,
    unidad: last.unidad,
    valor: last.valor,
    t: last.t,
    edadMin,
    respaldo: !!detail.respaldo,
    consultado: detail.consultado,
    vigente: edadMin <= STALE_MIN,
    umbrales: u,
    nivel,
    nivelNombre: LEVELS[nivel],
    cambio3h,
    cambio24h,
    horasAlSiguiente,
    siguiente,
    // serie compacta: [minutos desde el primer dato, valor]
    t0: series[0].t,
    serie: series.map((m) => [Math.round((m.t - series[0].t) / 60e3), Math.round(m.valor * 1000) / 1000]),
  };
}
