// Cauce — motor de riesgo de inundación.
// Este archivo lo usa la app (como <script>) y el Background Runner de Capacitor
// (cada 15 min, aunque la app esté cerrada). Por eso es JS plano, sin módulos.

var CAUCE = (function () {
  var FLOOD = 'https://flood-api.open-meteo.com/v1/flood';
  var METEO = 'https://api.open-meteo.com/v1/forecast';
  var LEVELS = ['Sin riesgo', 'Precaución', 'Alerta', 'Peligro'];

  // ---------- almacenamiento (KV en segundo plano, localStorage en la app) ----------
  async function sget(k) {
    try {
      if (typeof CapacitorKV !== 'undefined') {
        var r = await CapacitorKV.get(k);
        return r && typeof r === 'object' ? r.value : r;
      }
      return localStorage.getItem(k);
    } catch (e) { return null; }
  }
  async function sset(k, v) {
    try {
      if (typeof CapacitorKV !== 'undefined') await CapacitorKV.set(k, v);
      else localStorage.setItem(k, v);
    } catch (e) {}
  }
  async function getJSON(k) { var v = await sget(k); try { return v ? JSON.parse(v) : null; } catch (e) { return null; } }
  async function setJSON(k, v) { await sset(k, JSON.stringify(v)); }

  async function fetchJSON(url) {
    var r = await fetch(url);
    if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + url.split('?')[0]);
    return r.json();
  }

  function distKm(a, b, c, d) {
    var R = 6371, p = Math.PI / 180;
    var x = (d - b) * p * Math.cos(((a + c) / 2) * p), y = (c - a) * p;
    return Math.sqrt(x * x + y * y) * R;
  }
  function offset(lat, lon, km, bearingDeg) {
    var b = bearingDeg * Math.PI / 180;
    return [lat + (km * Math.cos(b)) / 111.32, lon + (km * Math.sin(b)) / (111.32 * Math.cos(lat * Math.PI / 180))];
  }
  function r4(x) { return Math.round(x * 1e4) / 1e4; }
  function fmtQ(v) { return v >= 100 ? Math.round(v) : v >= 10 ? v.toFixed(1) : v.toFixed(2); }

  // ---------- 1. Río principal cercano (celda GloFAS de ~5 km) ----------
  async function findRiver(lat, lon) {
    var lats = [], lons = [], step = 0.05;
    for (var i = -2; i <= 2; i++) for (var j = -2; j <= 2; j++) { lats.push(r4(lat + i * step)); lons.push(r4(lon + j * step)); }
    var data = await fetchJSON(FLOOD + '?latitude=' + lats.join(',') + '&longitude=' + lons.join(',') +
      '&daily=river_discharge&past_days=60&forecast_days=1');
    if (!Array.isArray(data)) data = [data];
    var best = null;
    data.forEach(function (d) {
      var q = (d.daily.river_discharge || []).filter(function (x) { return x != null; });
      if (!q.length) return;
      var mean = q.reduce(function (s, x) { return s + x; }, 0) / q.length;
      var dist = distKm(lat, lon, d.latitude, d.longitude);
      var score = mean / (1 + dist / 4); // privilegia ríos grandes, pero cercanos
      if (!best || score > best.score) best = { lat: d.latitude, lon: d.longitude, mean: mean, dist: dist, score: score };
    });
    return best;
  }

  // ---------- 2. Umbrales históricos del río (1984 → año pasado, Gumbel) ----------
  async function climatology(cell) {
    var key = 'cauce:clim:' + cell.lat.toFixed(3) + ',' + cell.lon.toFixed(3);
    var cached = await getJSON(key);
    if (cached && cached.v === 2) return cached;
    var lastYear = new Date().getFullYear() - 1;
    var d = await fetchJSON(FLOOD + '?latitude=' + cell.lat + '&longitude=' + cell.lon +
      '&daily=river_discharge&start_date=1984-01-01&end_date=' + lastYear + '-12-31');
    var t = d.daily.time, q = d.daily.river_discharge, maxima = {}, all = [];
    for (var i = 0; i < t.length; i++) {
      if (q[i] == null) continue;
      var y = t[i].slice(0, 4);
      if (maxima[y] == null || q[i] > maxima[y]) maxima[y] = q[i];
      all.push(q[i]);
    }
    var am = Object.keys(maxima).map(function (k) { return maxima[k]; });
    var n = am.length, mu = am.reduce(function (s, x) { return s + x; }, 0) / n;
    var sd = Math.sqrt(am.reduce(function (s, x) { return s + (x - mu) * (x - mu); }, 0) / (n - 1));
    var alpha = (sd * Math.sqrt(6)) / Math.PI, u = mu - 0.5772 * alpha;
    function rp(T) { return u - alpha * Math.log(-Math.log(1 - 1 / T)); }
    all.sort(function (a, b) { return a - b; });
    var res = { v: 2, years: n, mean: all.reduce(function (s, x) { return s + x; }, 0) / all.length,
      p95: all[Math.floor(all.length * 0.95)], rp2: rp(2), rp5: rp(5), rp20: rp(20), maxObs: all[all.length - 1] };
    await setJSON(key, res);
    return res;
  }

  // ---------- 3. Pronóstico de caudal (ensamble GloFAS) ----------
  async function riverForecast(cell) {
    var d = await fetchJSON(FLOOD + '?latitude=' + cell.lat + '&longitude=' + cell.lon +
      '&daily=river_discharge,river_discharge_median,river_discharge_max,river_discharge_min&past_days=5&forecast_days=10');
    return d.daily;
  }

  // ---------- 4. Lluvia local + anillo de cuenca (25 y 60 km) con isoterma 0 °C ----------
  async function rainRing(lat, lon) {
    var pts = [[lat, lon]];
    [25, 60].forEach(function (km) { for (var b = 0; b < 360; b += 45) pts.push(offset(lat, lon, km, b)); });
    var data = await fetchJSON(METEO + '?latitude=' + pts.map(function (p) { return r4(p[0]); }).join(',') +
      '&longitude=' + pts.map(function (p) { return r4(p[1]); }).join(',') +
      '&hourly=precipitation,precipitation_probability,freezing_level_height&current=precipitation,temperature_2m' +
      '&forecast_days=3&past_days=1&timezone=auto');
    if (!Array.isArray(data)) data = [data];
    var now = Date.now();
    return data.map(function (d, idx) {
      var h = d.hourly, out = { lat: d.latitude, lon: d.longitude, elev: d.elevation, ring: idx === 0 ? 0 : idx <= 8 ? 25 : 60,
        hours: [], past24: 0, next24: 0, next48: 0, maxHour: 0, warmRain48: 0, fzlDuringRain: null };
      var fzSum = 0, fzW = 0, off = d.utc_offset_seconds * 1000;
      for (var i = 0; i < h.time.length; i++) {
        var ts = Date.parse(h.time[i] + 'Z') - off, dt = (ts - now) / 3600000, p = h.precipitation[i] || 0, fz = h.freezing_level_height[i];
        if (dt > -24 && dt <= 0) out.past24 += p;
        if (dt > 0 && dt <= 48) {
          if (dt <= 24) out.next24 += p;
          out.next48 += p;
          out.maxHour = Math.max(out.maxHour, p);
          if (fz != null && p > 0) { fzSum += fz * p; fzW += p; if (fz > d.elevation + 300) out.warmRain48 += p; }
          if (idx === 0) out.hours.push({ t: ts, p: p, prob: h.precipitation_probability[i], fz: fz });
        }
      }
      out.fzlDuringRain = fzW ? fzSum / fzW : null;
      if (idx === 0) out.current = d.current;
      return out;
    });
  }

  // ---------- 5. Estaciones DGA: caudal medido + umbrales oficiales azul/amarillo/rojo ----------
  // El servidor (server/ en este repo) consulta la DGA cada 10 min y lo cachea para todos.
  var DGA_API = 'https://cauce-dga.vercel.app/api';

  async function dgaNetwork() {
    var cached = await getJSON('cauce:dganet');
    if (cached && Date.now() - cached.at < 6 * 3600000) return cached;
    try {
      var d = await fetchJSON(DGA_API + '/red');
      var net = { at: Date.now(), est: d.estaciones.map(function (e) { return [e.c, e.n, e.lat, e.lon]; }) };
      await setJSON('cauce:dganet', net);
      return net;
    } catch (e) {
      if (cached) return cached;
      throw e;
    }
  }

  // Estación más cercana + otras de la misma cuenca (código BNA: 3 primeros dígitos)
  function pickStations(net, lat, lon) {
    var all = net.est.map(function (e) { return { c: e[0], n: e[1], lat: e[2], lon: e[3], dist: distKm(lat, lon, e[2], e[3]) }; })
      .sort(function (a, b) { return a.dist - b.dist; });
    var near = all[0];
    if (!near || near.dist > 40) return { picks: [], nearest: near || null };
    var cuenca = near.c.slice(0, 3);
    var picks = all.filter(function (e) { return e.c.slice(0, 3) === cuenca && e.dist <= 150; }).slice(0, 4);
    return { picks: picks, nearest: near };
  }

  async function dgaNearby(lat, lon) {
    var net = await dgaNetwork();
    var sel = pickStations(net, lat, lon);
    if (!sel.picks.length) return { stations: [], alertas: [], nearest: sel.nearest };
    var dist = {};
    sel.picks.forEach(function (p) { dist[p.c] = p.dist; });
    var codes = sel.picks.map(function (p) { return p.c; }).sort();
    var d = await fetchJSON(DGA_API + '/estaciones?c=' + codes.join(','));
    var stations = d.estaciones.filter(function (e) { return !e.error; }).map(function (e) { e.dist = dist[e.codigo]; return e; })
      .sort(function (a, b) { return a.dist - b.dist; });
    var alertas = (d.alertas || []).map(function (a) { a.dist = distKm(lat, lon, a.lat, a.lon); return a; })
      .sort(function (a, b) { return a.dist - b.dist; });
    return { stations: stations, alertas: alertas, nearest: sel.nearest, at: d.at };
  }

  // Zona vigilada con estaciones elegidas (ej. Longotoma: cuencas Petorca y La Ligua)
  async function zonaDGA(id) {
    // id: 'longotoma' o 'lugar&d=…' (lugar marcado en el mapa, definición armada por /api/cuenca)
    var z = await fetchJSON(DGA_API + '/zona?z=' + (id.indexOf('&d=') > 0 ? id : encodeURIComponent(id)));
    if (z.error) throw new Error(z.error);
    return z;
  }

  // ---------- 6. Evaluación de riesgo ----------
  function assess(ctx) {
    var reasons = [], lvl = { river: 0, local: 0, mountain: 0 };
    var me = ctx.ring[0], c = ctx.clim, f = ctx.forecast;

    if (c && f) {
      var today = new Date().toISOString().slice(0, 10), peakMed = 0, peakMax = 0, peakDay = null;
      for (var i = 0; i < f.time.length; i++) {
        if (f.time[i] < today) continue;
        var med = f.river_discharge_median[i] != null ? f.river_discharge_median[i] : f.river_discharge[i];
        if (med > peakMed) { peakMed = med; peakDay = f.time[i]; }
        if (f.river_discharge_max[i] > peakMax) peakMax = f.river_discharge_max[i];
      }
      ctx.peak = { med: peakMed, max: peakMax, day: peakDay };
      if (peakMed >= c.rp20) { lvl.river = 3; reasons.push('Caudal pronosticado supera crecida de 20 años (' + Math.round(peakMed) + ' m³/s)'); }
      else if (peakMed >= c.rp5) { lvl.river = 2; reasons.push('Caudal pronosticado supera crecida de 5 años (' + Math.round(peakMed) + ' m³/s)'); }
      else if (peakMed >= c.rp2) { lvl.river = 1; reasons.push('Caudal sobre crecida típica anual (' + Math.round(peakMed) + ' m³/s)'); }
      else if (peakMax >= c.rp5) { lvl.river = 1; reasons.push('Algunos escenarios muestran crecida importante (hasta ' + Math.round(peakMax) + ' m³/s)'); }
    }

    if (me.next24 >= 80 || me.maxHour >= 20) lvl.local = 2;
    else if (me.next24 >= 40 || me.maxHour >= 10) lvl.local = 1;
    if (lvl.local) reasons.push('Lluvia intensa aquí: ' + Math.round(me.next24) + ' mm en 24 h, máx ' + me.maxHour.toFixed(1) + ' mm/h');

    // Cerros/cordillera cercanos: lluvia con isoterma alta = escurre todo (no se queda como nieve)
    var high = ctx.ring.filter(function (p) { return p.ring > 0 && p.elev > me.elev + 400; });
    var warm = high.reduce(function (m, p) { return Math.max(m, p.warmRain48); }, 0);
    var upRain = ctx.ring.filter(function (p) { return p.ring > 0; }).reduce(function (m, p) { return Math.max(m, p.next48); }, 0);
    if (warm >= 60) lvl.mountain = 2; else if (warm >= 30 || upRain >= 100) lvl.mountain = 1;
    if (lvl.mountain) reasons.push(warm >= 30
      ? 'Lluvia sobre la nieve en zonas altas: ' + Math.round(warm) + ' mm con isoterma alta'
      : 'Mucha lluvia en los alrededores: ' + Math.round(upRain) + ' mm en 48 h');

    // Medición oficial DGA: manda sobre el modelo
    lvl.dga = 0;
    var NIV = ['', 'azul', 'amarilla', 'roja'];
    if (ctx.dga) {
      ctx.dga.stations.forEach(function (e) {
        if (!e.vigente) return;
        var here = e.dist <= 15; // estación en tu tramo de río
        var l = here ? e.nivel : Math.min(e.nivel, 2); // aguas arriba/abajo en la cuenca: máx. "Alerta"
        if (e.nivel > 0) reasons.unshift('DGA: ' + e.nombre + ' en umbral ' + NIV[e.nivel].toUpperCase() + ' (' + fmtQ(e.valor) + ' ' + e.unidad + ', a ' + Math.round(e.dist) + ' km)');
        // Subida rápida hacia el próximo umbral oficial
        if (e.horasAlSiguiente != null && e.horasAlSiguiente <= 6 && e.cambio3h > 0.15) {
          l = Math.max(l, here ? e.nivel + 1 : 1);
          reasons.unshift('DGA: ' + e.nombre + ' sube ' + Math.round(e.cambio3h * 100) + '% en 3 h; llegaría a umbral ' + e.siguiente + ' en ~' + Math.max(1, Math.round(e.horasAlSiguiente)) + ' h');
        } else if (e.cambio3h > 0.5 && e.umbrales && e.umbrales.azul && e.valor > e.umbrales.azul * 0.4) {
          l = Math.max(l, 1);
          reasons.unshift('DGA: ' + e.nombre + ' sube rápido (+' + Math.round(e.cambio3h * 100) + '% en 3 h)');
        }
        lvl.dga = Math.max(lvl.dga, Math.min(3, l));
      });
      var stale = ctx.dga.stations.filter(function (e) { return !e.vigente; });
      if (stale.length && stale.length === ctx.dga.stations.length) reasons.push('Estaciones DGA cercanas sin datos recientes: la medición en terreno no está disponible ahora');
    }

    // Zona vigilada: mediciones DGA de los ríos y pluviómetros elegidos + umbrales oficiales
    lvl.zona = 0;
    if (ctx.zona) {
      lvl.zona = ctx.zona.nivel;
      ctx.zona.razones.filter(function (r) { return r.nivel > 0; }).reverse().forEach(function (r) { reasons.unshift(r.texto); });
    }

    // El modelo GloFAS (celda de 5 km) da falsos positivos en ríos chicos o casi secos. Si hay
    // medición oficial DGA vigente, el modelo no sube el nivel por sí solo: queda como dato.
    var measured = ctx.zona || (ctx.dga && ctx.dga.stations.some(function (e) { return e.vigente && e.dist <= 15; }));
    if (measured && lvl.river > 0) {
      var i = reasons.findIndex(function (t) { return /^Caudal|escenarios/.test(t); });
      if (i >= 0) reasons[i] = 'Modelo global de caudal (referencial): ' + reasons[i].charAt(0).toLowerCase() + reasons[i].slice(1) + ' — prevalece la medición DGA';
      lvl.river = 0;
    }

    var level = Math.max(lvl.river, lvl.local, lvl.mountain, lvl.dga, lvl.zona);
    if ((lvl.local >= 1 || lvl.mountain >= 1) && (lvl.river >= 1 || lvl.dga >= 1 || lvl.zona >= 1)) level = Math.min(3, level + 1);
    if (!reasons.length) reasons.push('Sin señales de crecida en los próximos días');
    return { level: level, label: LEVELS[level], reasons: reasons, parts: lvl };
  }

  async function evaluate(lat, lon, zona) {
    var failed = [];
    function soft(name, p) { return p.catch(function (e) { failed.push(name); return null; }); }
    var res = await Promise.all([
      soft('lluvia', rainRing(lat, lon)),
      soft('río (modelo)', findRiver(lat, lon).then(function (cell) {
        if (!cell) return null;
        return climatology(cell).then(function (clim) {
          return riverForecast(cell).then(function (f) { return { cell: cell, clim: clim, forecast: f }; });
        });
      })),
      // Con zona vigilada, sus estaciones elegidas reemplazan la búsqueda automática de estaciones
      zona ? Promise.resolve(null) : soft('DGA', dgaNearby(lat, lon)),
      zona ? soft('DGA zona', zonaDGA(zona)) : Promise.resolve(null),
    ]);
    var ring = res[0], river = res[1] || {}, dga = res[2], zonaData = res[3];
    if (!ring && !river.forecast && !dga && !zonaData) throw new Error('Sin conexión con ninguna fuente de datos');
    var ctx = { lat: lat, lon: lon, cell: river.cell || null, clim: river.clim || null, forecast: river.forecast || null,
      ring: ring || [{ lat: lat, lon: lon, elev: 0, ring: 0, hours: [], past24: 0, next24: 0, next48: 0, maxHour: 0, warmRain48: 0 }],
      dga: dga, zona: zonaData, failed: failed };
    ctx.risk = assess(ctx);
    if (failed.length) ctx.risk.reasons.push('Sin datos de: ' + failed.join(', ') + ' (se usan las demás fuentes)');
    ctx.at = Date.now();
    return ctx;
  }

  return { evaluate: evaluate, getJSON: getJSON, setJSON: setJSON, LEVELS: LEVELS };
})();

// ---------- Tarea en segundo plano ----------
// La app pregunta cuándo fue la última revisión (el KV del runner no es el localStorage de la app)
addEventListener('status', async function (resolve) {
  resolve({ last: await CAUCE.getJSON('cauce:lastcheck'), notif: await CAUCE.getJSON('cauce:notif') });
});

addEventListener('checkFlood', async function (resolve, reject, args) {
  try {
    var loc = null;
    if (args && 'watch' in args) await CAUCE.setJSON('cauce:watch', args.watch);
    if (args && 'zona' in args) await CAUCE.setJSON('cauce:zona', args.zona);
    // Con una zona vigilada por el servicio nativo, esta tarea no avisa: solo suenan las alarmas de esa cuenca
    if (args && 'silencio' in args) await CAUCE.setJSON('cauce:silencio', !!args.silencio);
    if (args && args.lat != null) loc = { lat: args.lat, lon: args.lon };
    else {
      try {
        var p = await CapacitorGeolocation.getCurrentPosition();
        if (p && p.latitude != null) loc = { lat: p.latitude, lon: p.longitude };
      } catch (e) {}
    }
    if (loc) await CAUCE.setJSON('cauce:loc', loc); else loc = await CAUCE.getJSON('cauce:loc');
    if (!loc) { resolve(); return; }

    // Si el usuario eligió vigilar otro lugar (ej. la casa de sus papás), se evalúa ese punto.
    var watch = await CAUCE.getJSON('cauce:watch');
    if (watch) loc = watch;
    var zona = await CAUCE.getJSON('cauce:zona');
    var ctx = await CAUCE.evaluate(loc.lat, loc.lon, zona);
    var st = (await CAUCE.getJSON('cauce:notif')) || { level: 0, at: 0 };
    var lvl = ctx.risk.level, now = Date.now(), notify = null;

    if (lvl > st.level) notify = lvl >= 2 ? '⚠️ ' + ctx.risk.label + ' de crecida en tu sector' : 'Precaución: posible aumento de caudal';
    else if (lvl >= 2 && now - st.at > 6 * 3600000) notify = '⚠️ Sigue el riesgo de crecida: ' + ctx.risk.label;
    else if (lvl === 0 && st.level >= 2) notify = 'El riesgo de crecida bajó';

    // Si la zona vigilada lleva más de 1 h sin poder consultarse, avisar: un silencio no es "todo bien"
    if (zona) {
      var ok = (await CAUCE.getJSON('cauce:zonaok')) || { at: now, warned: false };
      if (ctx.zona) ok = { at: now, warned: false };
      else if (now - ok.at > 3600000 && !ok.warned) {
        CapacitorNotifications.schedule([{ id: 77777, title: 'Cauce: sin datos de la DGA hace más de 1 hora', body: 'No se pudo consultar las estaciones de tu zona. Revisa el estado de los ríos por otro medio (SENAPRED, radio local).' }]);
        ok.warned = true;
      }
      await CAUCE.setJSON('cauce:zonaok', ok);
    }

    if (notify && (await CAUCE.getJSON('cauce:silencio'))) notify = null;
    if (args && args.test) notify = 'Prueba: ' + ctx.risk.label + ' en tu sector';
    if (notify) {
      // Sin scheduleAt: el plugin interpreta la hora UTC como hora local (en Chile llegaba 3 h tarde)
      CapacitorNotifications.schedule([{ id: Math.floor(now / 1000) % 100000, title: notify, body: ctx.risk.reasons.join(' · ') }]);
      if (!(args && args.test)) st = { level: lvl, at: now };
    } else if (lvl < st.level) st.level = lvl;
    await CAUCE.setJSON('cauce:notif', st);
    await CAUCE.setJSON('cauce:lastcheck', { at: now, level: lvl, failed: ctx.failed, bg: !(args && args.lat != null) });
    resolve({ level: lvl });
  } catch (e) {
    reject(e);
  }
});
