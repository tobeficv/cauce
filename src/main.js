import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import './style.css';
import { Capacitor } from '@capacitor/core';
import { Geolocation } from '@capacitor/geolocation';
import { LocalNotifications } from '@capacitor/local-notifications';
import { BackgroundRunner } from '@capacitor/background-runner';
import { registerPlugin } from '@capacitor/core';

// Servicio nativo de vigilancia (android/.../WatchService.java): revisa la zona cada 15 min aunque
// el celular esté en Doze, y hace sonar las alertas como alarma.
const CauceWatch = registerPlugin('CauceWatch');

const CAUCE = window.CAUCE; // motor compartido con la tarea de fondo (public/runner.js)
const native = Capacitor.isNativePlatform();
const RUNNER = 'com.felipecallejas.cauce.check';
const GIBS = 'https://gibs.earthdata.nasa.gov/wmts/epsg3857/best';
const $ = (s) => document.querySelector(s);
const MIN = 60000, HOUR = 3600000;

const state = {
  clouds: true,
  precip: 'forecast', // en Chile el radar muestra ecos falsos sobre la cordillera
  sources: {}, // clouds | radar | imerg | forecast -> [{ t, layer }]
  frames: [],
  idx: 0,
  timer: null,
  gps: null,
  watch: loadJSON('cauce:watch'),
  // Lugar marcado por el usuario: cuencas que llegan hasta ahí + estaciones DGA dentro de ellas
  lugar: loadJSON('cauce:lugar'),
  armando: null, // progreso al marcar un lugar nuevo
  // Zona vigilada con estaciones DGA (el lugar marcado o, por defecto, Longotoma: Petorca + La Ligua)
  zona: null,
  bgStatus: null,
  ctx: null,
  seq: 0,
};

const DGA_API = 'https://cauce-dga.vercel.app/api';
const zonaDeLugar = (l) => 'lugar&d=' + l.d;
const zonaNombre = () => (state.lugar ? state.lugar.nombre : 'Longotoma');
function loadJSON(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } }
function saveJSON(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)); } catch {} }
function toast(msg, ms = 2600) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove('show'), ms);
}
const fmt = (n) => (n >= 100 ? Math.round(n).toLocaleString('es-CL') : n >= 10 ? n.toFixed(0) : n.toFixed(1));

// ---------------- Mapa ----------------
const map = L.map('map', { zoomControl: false, worldCopyJump: true, minZoom: 3, maxZoom: 12 }).setView([-35.5, -71.5], 6);
for (const [name, z] of [['clouds', 250], ['precip', 350], ['labels', 450]]) {
  map.createPane(name).style.zIndex = z;
  map.getPane(name).style.pointerEvents = 'none';
}
const ESRI = 'https://server.arcgisonline.com/ArcGIS/rest/services';
L.tileLayer(`${ESRI}/World_Imagery/MapServer/tile/{z}/{y}/{x}`, {
  maxNativeZoom: 17, className: 'base-sat', attribution: 'Esri · NASA GIBS · RainViewer · Open-Meteo/GloFAS',
}).addTo(map);
L.tileLayer(`${ESRI}/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}`, { maxNativeZoom: 16, pane: 'labels' }).addTo(map);
const marks = L.layerGroup().addTo(map);
const basins = L.layerGroup().addTo(map);

// Cuencas aguas arriba del lugar marcado (celeste) y sus cauces
function drawBasins(cuencas) {
  basins.clearLayers();
  (cuencas || []).forEach((c) => {
    L.polygon(c.polys.map((poly) => poly.map((ring) => ring.map(([x, y]) => [y, x]))), {
      color: '#5ab4ff', weight: 1.5, opacity: 0.8, fillColor: '#5ab4ff', fillOpacity: 0.07, dashArray: '5 4', interactive: false,
    }).addTo(basins);
    (c.cauces || []).forEach((r) => L.polyline(r.c, { color: '#7cc4ff', weight: 0.6 + r.o * 0.55, opacity: 0.85, interactive: false }).addTo(basins));
  });
}
const pin = (p) => L.marker([p.lat, p.lon], { icon: L.divIcon({ className: '', html: '<div class="me-marker" style="background:#f5c542"></div>', iconSize: [18, 18] }) });

// Satélite geoestacionario según dónde estás (cada uno cubre una parte del planeta)
function satelliteFor(lon) {
  if (lon >= -115 && lon < -15) return 'GOES-East_ABI_Band13_Clean_Infrared';
  if (lon < -115 || lon >= 165) return 'GOES-West_ABI_Band13_Clean_Infrared';
  if (lon >= 75) return 'Himawari_AHI_Band13_Clean_Infrared';
  return null; // Europa/África: sin capa IR en GIBS; queda la lluvia satelital
}
async function gibsLatest(layer) {
  const end = new Date(), start = new Date(Date.now() - 12 * HOUR);
  const iso = (d) => d.toISOString().slice(0, 19) + 'Z';
  const r = await fetch(`${GIBS}/1.0.0/${layer}/default/GoogleMapsCompatible_Level6/all/${iso(start)}--${iso(end)}.xml`);
  const m = (await r.text()).match(/<Domain>[^<]*\/([^/<]+)\/PT\d+M<\/Domain>/);
  return m ? Date.parse(m[1]) : null;
}
function gibsLayer(layer, t, opacity) {
  const time = new Date(t).toISOString().slice(0, 19) + 'Z';
  return L.tileLayer(`${GIBS}/${layer}/default/${time}/GoogleMapsCompatible_Level6/{z}/{y}/{x}.png`, {
    maxNativeZoom: 6, maxZoom: 12, opacity: 0, pane: opacity.pane, className: 'frame', keepBuffer: 1, _op: opacity.op,
  });
}

function clearSource(name) {
  (state.sources[name] || []).forEach((f) => map.removeLayer(f.layer));
  delete state.sources[name];
}
function addFrames(name, frames) {
  clearSource(name);
  frames.forEach((f) => f.layer.addTo(map));
  state.sources[name] = frames;
}

async function loadClouds() {
  clearSource('clouds');
  if (!state.clouds) return;
  const sat = satelliteFor(map.getCenter().wrap().lng);
  if (!sat) return;
  const end = await gibsLatest(sat).catch(() => null);
  if (!end) return;
  const frames = [];
  for (let i = 11; i >= 0; i--) {
    const t = end - i * 10 * MIN;
    frames.push({ t, layer: gibsLayer(sat, t, { pane: 'clouds', op: 0.75 }) });
  }
  addFrames('clouds', frames);
}

async function loadRadar() {
  const d = await (await fetch('https://api.rainviewer.com/public/weather-maps.json')).json();
  addFrames('radar', d.radar.past.map((p) => ({
    t: p.time * 1000,
    layer: L.tileLayer(`${d.host}${p.path}/256/{z}/{x}/{y}/2/1_1.png`, { maxNativeZoom: 7, maxZoom: 12, opacity: 0, pane: 'precip', _op: 0.85 }),
  })));
}

async function loadImerg() {
  const layer = 'IMERG_Precipitation_Rate_30min';
  const end = await gibsLatest(layer);
  const frames = [];
  for (let i = 9; i >= 0; i--) {
    const t = end - i * 30 * MIN;
    frames.push({ t, layer: gibsLayer(layer, t, { pane: 'precip', op: 0.9 }) });
  }
  addFrames('imerg', frames);
}

// Pronóstico: grilla de Open-Meteo sobre lo que estás mirando, 48 h hacia adelante
function rainColor(mm) {
  const stops = [[0.1, [120, 190, 255, 0]], [0.3, [120, 190, 255, 140]], [1, [60, 140, 255, 190]], [3, [40, 200, 120, 210]],
    [6, [250, 220, 60, 225]], [10, [255, 140, 40, 235]], [20, [255, 60, 70, 245]], [40, [220, 60, 220, 255]]];
  if (mm < stops[0][0]) return [0, 0, 0, 0];
  for (let i = 1; i < stops.length; i++) {
    if (mm <= stops[i][0]) {
      const [a, ca] = stops[i - 1], [b, cb] = stops[i], k = (mm - a) / (b - a);
      return ca.map((v, j) => v + (cb[j] - v) * k);
    }
  }
  return stops[stops.length - 1][1];
}
async function loadForecast() {
  const b = map.getBounds().pad(0.15), N = 14;
  const s = Math.max(b.getSouth(), -85), n = Math.min(b.getNorth(), 85);
  const w = Math.max(b.getWest(), map.getCenter().lng - 179), e = Math.min(b.getEast(), map.getCenter().lng + 179);
  const lats = [], lons = [];
  for (let i = 0; i < N; i++) for (let j = 0; j < N; j++) {
    lats.push((n - ((i + 0.5) * (n - s)) / N).toFixed(3));
    lons.push((((w + ((j + 0.5) * (e - w)) / N + 540) % 360) - 180).toFixed(3));
  }
  const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lats}&longitude=${lons}&hourly=precipitation&forecast_hours=48&timezone=GMT`);
  const data = await r.json();
  if (!Array.isArray(data)) throw new Error(data.reason || 'pronóstico');
  const times = data[0].hourly.time.map((t) => Date.parse(t + 'Z'));
  const cv = document.createElement('canvas'); cv.width = N; cv.height = N;
  const g = cv.getContext('2d');
  const bounds = [[s, w], [n, e]];
  addFrames('forecast', times.map((t, h) => {
    const img = g.createImageData(N, N);
    data.forEach((d, k) => { const c = rainColor(d.hourly.precipitation[h] || 0); img.data.set(c.map(Math.round), k * 4); });
    g.putImageData(img, 0, 0);
    return { t, layer: L.imageOverlay(cv.toDataURL(), bounds, { opacity: 0, pane: 'precip', _op: 0.85 }) };
  }));
}

// ---------------- Línea de tiempo ----------------
function primary() {
  const p = state.sources[state.precip];
  return p && p.length ? p : state.sources.clouds || [];
}
function rebuildTimeline(keepLatest = true) {
  state.frames = primary().map((f) => f.t);
  const s = $('#slider');
  s.max = Math.max(0, state.frames.length - 1);
  if (keepLatest) state.idx = state.precip === 'forecast' ? 0 : state.frames.length - 1;
  state.idx = Math.min(state.idx, s.max);
  s.value = state.idx;
  showFrame(state.idx);
}
function showFrame(i) {
  state.idx = i;
  const t = state.frames[i];
  if (t == null) { $('#time').textContent = '--:--'; return; }
  for (const [name, frames] of Object.entries(state.sources)) {
    const visible = name === 'clouds' ? state.clouds : name === state.precip;
    let best = -1, bd = Infinity;
    frames.forEach((f, k) => { const d = Math.abs(f.t - t); if (d < bd) { bd = d; best = k; } });
    frames.forEach((f, k) => f.layer.setOpacity(visible && k === best && bd < 3 * HOUR ? f.layer.options._op : 0));
  }
  const d = new Date(t), diff = Math.round((t - Date.now()) / HOUR);
  const hhmm = d.toLocaleString('es-CL', { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  $('#time').textContent = state.precip === 'forecast' ? `${hhmm} (${diff <= 0 ? 'ahora' : '+' + diff + ' h'})` : hhmm;
}
$('#slider').addEventListener('input', (e) => { stop(); showFrame(+e.target.value); });
function stop() { clearInterval(state.timer); state.timer = null; $('#play').textContent = '▶'; }
$('#play').addEventListener('click', () => {
  if (state.timer) return stop();
  $('#play').textContent = '❚❚';
  state.timer = setInterval(() => {
    const next = (state.idx + 1) % state.frames.length;
    $('#slider').value = next; showFrame(next);
  }, state.precip === 'forecast' ? 350 : 500);
});

async function loadPrecip() {
  for (const k of ['radar', 'imerg', 'forecast']) if (k !== state.precip) clearSource(k);
  try {
    if (state.precip === 'radar') await loadRadar();
    if (state.precip === 'imerg') await loadImerg();
    if (state.precip === 'forecast') await loadForecast();
  } catch (e) {
    console.warn(e); toast('No se pudo cargar la capa de lluvia');
  }
}
async function reloadLayers() {
  await Promise.all([loadClouds().catch(console.warn), loadPrecip()]);
  rebuildTimeline();
}

$('#layers').addEventListener('click', async (e) => {
  const btn = e.target.closest('button'); if (!btn) return;
  stop();
  if (btn.dataset.layer === 'clouds') {
    state.clouds = !state.clouds; btn.classList.toggle('on', state.clouds);
    await loadClouds(); rebuildTimeline(false);
  } else {
    const p = btn.dataset.precip;
    state.precip = state.precip === p ? null : p;
    document.querySelectorAll('[data-precip]').forEach((b) => b.classList.toggle('on', b.dataset.precip === state.precip));
    if (p === 'imerg' && state.precip) toast('Lluvia medida por satélite (NASA), con ~5 h de retraso. Cubre todo el planeta.');
    if (p === 'radar' && state.precip) toast('Ojo: en Chile el radar tiene poca cobertura y muestra ecos falsos sobre la cordillera. Para lluvia real, mira los pluviómetros DGA.', 5000);
    await loadPrecip(); rebuildTimeline();
  }
});
let moveT;
map.on('moveend', () => {
  clearTimeout(moveT);
  moveT = setTimeout(async () => {
    if (state.precip === 'forecast') { await loadPrecip(); rebuildTimeline(false); }
    const sat = satelliteFor(map.getCenter().wrap().lng);
    if (state.clouds && sat !== state.sat) { state.sat = sat; await loadClouds(); rebuildTimeline(false); }
  }, 700);
});

// ---------------- Ubicación y riesgo ----------------
const target = () => state.watch || state.gps;

async function getPosition() {
  try {
    if (native) await Geolocation.requestPermissions();
    const p = await Geolocation.getCurrentPosition({ enableHighAccuracy: false, timeout: 15000, maximumAge: 5 * MIN });
    return { lat: p.coords.latitude, lon: p.coords.longitude };
  } catch {
    return loadJSON('cauce:loc') || { lat: -33.45, lon: -70.66, fallback: true };
  }
}

async function placeName(lat, lon) {
  try {
    const d = await (await fetch(`https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lon}&localityLanguage=es`)).json();
    return [d.locality || d.city, d.principalSubdivision].filter(Boolean).join(', ');
  } catch { return ''; }
}
async function riverName(cell) {
  const key = `cauce:rname:${cell.lat.toFixed(3)},${cell.lon.toFixed(3)}`;
  const cached = localStorage.getItem(key);
  if (cached != null) return cached;
  try {
    const q = `[out:json][timeout:8];way(around:4000,${cell.lat},${cell.lon})[waterway=river][name];out tags 30;`;
    const ctl = new AbortController(); setTimeout(() => ctl.abort(), 8000);
    const d = await (await fetch('https://overpass-api.de/api/interpreter?data=' + encodeURIComponent(q), { signal: ctl.signal })).json();
    const count = {};
    d.elements.forEach((el) => { count[el.tags.name] = (count[el.tags.name] || 0) + 1; });
    const name = Object.keys(count).sort((a, b) => count[b] - count[a])[0] || '';
    localStorage.setItem(key, name);
    return name;
  } catch { return ''; }
}

async function evaluate() {
  const loc = target(); if (!loc) return;
  const seq = ++state.seq; // si llega una ubicación nueva, el cálculo viejo se descarta
  $('#top').dataset.level = '';
  $('#risk-label').textContent = 'Calculando…';
  try {
    const [ctx, place] = await Promise.all([CAUCE.evaluate(loc.lat, loc.lon, state.zona), placeName(loc.lat, loc.lon)]);
    if (seq !== state.seq) return;
    // En un lugar marcado manda su cuenca: la lluvia fuera de ella no cambia el nivel
    if (state.lugar && ctx.zona) {
      const z = ctx.zona, rz = z.razones.filter((x) => x.nivel > 0);
      ctx.risk = { level: z.nivel, label: z.etiqueta, reasons: (rz.length ? rz : z.razones).map((x) => x.texto) };
    }
    ctx.place = place;
    state.ctx = ctx;
    await refreshBgStatus();
    renderRisk(); renderMarks();
    // El nombre del río es solo cosmético: llega después, sin bloquear la alerta
    if (ctx.cell) riverName(ctx.cell).then((name) => { if (name && state.ctx === ctx) { ctx.river = name; renderRisk(); renderMarks(); } });
  } catch (e) {
    console.warn(e);
    if (seq !== state.seq) return;
    $('#risk-label').textContent = 'Sin conexión';
    $('#place').textContent = 'No se pudieron cargar los datos';
  }
}

function renderMarks() {
  marks.clearLayers();
  const c = state.ctx; if (!c) return;
  if (state.gps) L.marker([state.gps.lat, state.gps.lon], { icon: L.divIcon({ className: '', html: '<div class="me-marker"></div>', iconSize: [18, 18] }) }).addTo(marks);
  if (state.watch) L.marker([state.watch.lat, state.watch.lon], { icon: L.divIcon({ className: '', html: '<div class="me-marker" style="background:#f5c542"></div>', iconSize: [18, 18] }) }).addTo(marks);
  c.ring.slice(1).forEach((p) => {
    const mm = p.next48;
    L.circleMarker([p.lat, p.lon], { radius: 4 + Math.min(10, mm / 8), color: '#fff', weight: 1, opacity: 0.5,
      fillColor: mm >= 60 ? '#ff4d5e' : mm >= 30 ? '#ff8a3d' : mm >= 10 ? '#f5c542' : '#5ab4ff', fillOpacity: 0.7 })
      .bindTooltip(`${fmt(mm)} mm en 48 h · ${Math.round(p.elev)} m`, { className: 'ring-label', direction: 'top' }).addTo(marks);
  });
  if (c.zona) {
    const COL = ['#3ecf8e', '#5ab4ff', '#f5c542', '#ff4d5e'];
    c.zona.rios.forEach((r) => {
      const st = coordsOf(r.codigo); if (!st) return;
      L.marker(st, { icon: L.divIcon({ className: '', html: `<div class="river-marker" style="border-color:${r.vigente ? COL[r.nivel] : '#8a99a8'}">💧</div>`, iconSize: [26, 26] }) })
        .bindTooltip(`${r.nombre}: ${r.valor != null ? fmt(r.valor) + ' m³/s' : 'sin datos'}`, { className: 'ring-label', direction: 'top' }).addTo(marks);
    });
    c.zona.lluvia.forEach((l) => {
      const st = coordsOf(l.codigo); if (!st || c.zona.rios.some((r) => r.codigo === l.codigo)) return;
      const mm = l.mm24h || 0;
      L.circleMarker(st, { radius: 6, color: '#fff', weight: 1.5, fillColor: !l.vigente ? '#8a99a8' : mm >= 40 ? '#ff4d5e' : mm >= 20 ? '#ff8a3d' : mm >= 5 ? '#f5c542' : '#3ecf8e', fillOpacity: 0.9 })
        .bindTooltip(`☔ ${l.nombre}: ${l.vigente ? fmt(mm) + ' mm en 24 h' : 'sin datos recientes'}`, { className: 'ring-label', direction: 'top' }).addTo(marks);
    });
  }
  if (c.cell && !c.zona) {
    L.marker([c.cell.lat, c.cell.lon], { icon: L.divIcon({ className: '', html: '<div class="river-marker">🌊</div>', iconSize: [26, 26] }) })
      .bindTooltip(c.river || 'Río vigilado', { className: 'ring-label', direction: 'top' }).addTo(marks);
  }
}

function renderRisk() {
  const c = state.ctx, r = c.risk;
  $('#top').dataset.level = r.level;
  $('#risk-label').textContent = r.label + (r.level ? ' de crecida' : '');
  $('#place').textContent = (state.watch ? '📍 Vigilando: ' : '') + (c.place || 'Tu ubicación') + (target().fallback ? ' (ubicación no disponible)' : '');
  const me = c.ring[0], peak = c.peak, cl = c.clim;
  const updated = new Date(c.at).toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit' });
  $('#sheet-body').innerHTML = `
    <div class="banner b${r.level}"><b>${r.label}</b><span class="muted">${c.place || ''} · actualizado ${updated}</span></div>
    <ul class="reasons">${r.reasons.map((x) => `<li>${x}</li>`).join('')}</ul>
    ${zoneSection(c)}

    <h3>Lluvia aquí · próximas 48 h</h3>
    <div class="stats">
      <div class="stat"><b>${fmt(me.next24)} mm</b><small>próx. 24 h</small></div>
      <div class="stat"><b>${fmt(me.maxHour)} mm/h</b><small>hora más intensa</small></div>
      <div class="stat"><b>${me.fzlDuringRain ? fmt(me.fzlDuringRain) + ' m' : '—'}</b><small>isoterma 0° al llover</small></div>
    </div>
    ${rainChart(me.hours)}

    <h3>${c.river || 'Río más cercano'} ${c.cell ? `· a ${fmt(c.cell.dist)} km` : ''}</h3>
    ${c.forecast && cl ? `
      <div class="stats">
        <div class="stat"><b>${fmt(todayQ(c.forecast))}</b><small>m³/s hoy</small></div>
        <div class="stat"><b>${fmt(peak.med)}</b><small>m³/s máx. esperado${peak.day ? ' · ' + new Date(peak.day + 'T12:00').toLocaleDateString('es-CL', { weekday: 'short', day: 'numeric' }) : ''}</small></div>
        <div class="stat"><b>${fmt(cl.rp2)}</b><small>m³/s crecida anual típica</small></div>
      </div>
      ${riverChart(c.forecast, cl)}` : '<p class="muted">Sin datos de caudal para este punto.</p>'}

    <h3>Alrededores (25 y 60 km)</h3>
    <p class="muted">Cada círculo del mapa es lluvia pronosticada en 48 h. Si llueve fuerte en zonas altas con isoterma alta, el agua baja por los ríos aunque aquí no llueva.</p>

    <div class="actions">
      <button id="b-lugar" class="${state.lugar ? '' : 'primary'}">📍 ${state.lugar ? 'Marcar otro lugar' : 'Marcar lugar a vigilar'}</button>
      <button id="b-zona">${state.zona ? 'Dejar de vigilar ' + zonaNombre() : 'Vigilar zona Longotoma'}</button>
      ${state.watch && !state.lugar ? '<button id="b-mine" class="primary">Usar mi ubicación</button>' : ''}
      <button id="b-test">Probar alerta</button>
      <button id="b-refresh">Actualizar</button>
      <a href="https://senapred.cl" target="_blank" rel="noopener">SENAPRED ↗</a>
    </div>
    <p class="note">Caudal: GloFAS (Copernicus) vía Open-Meteo, celda de ~5 km; no ve quebradas pequeñas ni aluviones repentinos. Las alertas revisan cada ~15 min en segundo plano. Esta app no reemplaza las alertas oficiales de SENAPRED: ante una evacuación, sigue sus instrucciones.</p>`;
  $('#b-lugar').addEventListener('click', marcarLugar);
  $('#b-mine')?.addEventListener('click', () => setWatch(null));
  $('#b-test').addEventListener('click', testAlert);
  $('#b-refresh').addEventListener('click', () => { evaluate(); reloadLayers(); });
  $('#b-cancel')?.addEventListener('click', () => { state.armando = null; renderRisk(); });
  $('#b-zona').addEventListener('click', () => {
    if (state.lugar) return olvidarLugar();
    state.zona = state.zona ? null : 'longotoma';
    localStorage.setItem('cauce:zona', state.zona ? 'longotoma' : 'off');
    if (state.zona) map.flyTo([-32.33, -71.05], 9);
    syncWatch().then(() => evaluate());
  });
  $('#b-battery')?.addEventListener('click', async () => {
    await CauceWatch.requestBatteryExemption();
    toast('Elige "Permitir" para que Android no frene la vigilancia', 4000);
  });
  fitSheet();
}

// Coordenadas de las estaciones de la zona (para el mapa)
const ZONE_COORDS = {
  '05110002-6': [-32.27861, -70.98889], '05100001-3': [-32.229443, -70.71667], '05101001-9': [-32.07528, -70.75833], '05200001-7': [-32.330833, -70.73778],
  '05120006-3': [-32.393055, -71.371666], '05101006-K': [-32.17889, -70.7875], '05100006-4': [-32.229443, -70.79472], '05120004-7': [-32.310276, -71.25861],
  '05200006-8': [-32.34083, -70.75166], '05210002-K': [-32.43222, -70.91194], '05220006-7': [-32.427223, -71.060555], '05221005-4': [-32.44361, -71.199165],
};
function coordsOf(codigo) {
  if (ZONE_COORDS[codigo]) return ZONE_COORDS[codigo];
  const s = state.lugar && [...state.lugar.rios, ...state.lugar.lluvia].find((x) => x.codigo === codigo);
  return s ? [s.lat, s.lon] : null;
}
const cuencaRow = (c) => `<p class="zreason">🌊 <b>${c.nombre}</b> · cuenca de ${fmt(c.area)} km²${c.afluentes?.length ? '<br><small class="muted">aguas arriba: ' + c.afluentes.join(', ') + '</small>' : ''}</p>`;
const ago = (min) => (min < 60 ? `hace ${min} min` : `hace ${Math.floor(min / 60)} h${min % 60 ? ' ' + (min % 60) + ' min' : ''}`);

function armandoSection() {
  const a = state.armando;
  if (a.error) return `<h3>Lugar marcado</h3><p class="warn">⚠️ ${a.error}</p><div class="actions"><button id="b-cancel">Cerrar</button></div>`;
  return `<h3>Lugar marcado</h3>
    ${a.paso === 1 ? '<p class="muted">⏳ Buscando qué ríos bajan hasta este punto…</p>' : `
      <p>Estos ríos pueden crecer y llegar hasta aquí (área celeste en el mapa):</p>${a.cuencas.map(cuencaRow).join('')}
      <p class="muted">⏳ Revisando qué estaciones DGA de esas cuencas están transmitiendo y sus umbrales oficiales (1–3 min)…</p>`}`;
}

function zoneSection(c) {
  if (state.armando) return armandoSection();
  if (!state.zona) return '';
  const z = c.zona;
  const w = state.watchStatus;
  const bgLine = !native ? '' : w?.active
    ? (w.lastCheck ? `vigilancia activa, última revisión ${ago(Math.round((Date.now() - w.lastCheck) / 60e3))}` : 'vigilancia activa')
    : '⚠️ vigilancia automática apagada';
  const battery = native && w && !w.batteryExempt
    ? `<p class="warn">⚠️ Android puede frenar la vigilancia para ahorrar batería. <button id="b-battery" class="linkbtn">Permitir en segundo plano</button></p>` : '';
  if (!z) return `<h3>Zona vigilada · ${zonaNombre()}</h3>${battery}<p class="warn">⚠️ No se pudo consultar la DGA ahora. Se reintenta en la próxima revisión.</p>`;
  const COL = ['var(--l0)', 'var(--l1)', 'var(--l2)', 'var(--l3)'];
  const NIV = ['normal', 'azul', 'amarilla', 'roja'];
  const rios = z.rios.map((r) => {
    if (r.sinDatos) return `<div class="zrow"><span>${r.nombre}</span><span class="muted">sin datos</span></div>`;
    const u = r.umbrales, pct = u ? Math.min(100, (r.valor / u.roja) * 100) : null;
    const arrow = r.cambio3h == null ? '' : r.cambio3h > 0.1 ? ' ↑' : r.cambio3h < -0.1 ? ' ↓' : ' →';
    return `<div class="zrow">
      <div><b>${r.nombre}</b><small class="muted"> · ${r.cuenca ? r.cuenca + ', ' : ''}a ${r.km} km</small><br>
        <small class="${r.vigente ? 'muted' : 'warn'}">${r.vigente ? '' : '⚠️ '}medido ${ago(r.edadMin)}${r.cambio3h != null ? ` · ${r.cambio3h >= 0 ? '+' : ''}${Math.round(r.cambio3h * 100)}% en 3 h` : ''}</small></div>
      <div class="zval"><b style="color:${COL[r.nivel]}">${fmt(r.valor)}${arrow}</b><small>m³/s · ${u ? 'nivel ' + NIV[r.nivel] : 'sin umbral DGA'}</small></div>
      ${u ? `<div class="zbar"><i style="width:${pct}%;background:${COL[r.nivel]}"></i><em style="left:${(u.azul / u.roja) * 100}%"></em><em style="left:${(u.amarilla / u.roja) * 100}%"></em></div>
        <small class="muted zthr">Umbrales DGA: azul ${fmt(u.azul)} · amarillo ${fmt(u.amarilla)} · rojo ${fmt(u.roja)} m³/s</small>` : ''}
    </div>`;
  }).join('');
  const lluvia = z.lluvia.map((l) => `<tr${l.vigente ? '' : ' class="muted"'}><td>${l.nombre}</td><td>${l.sinDatos ? '—' : fmt(l.mm1h)}</td><td>${l.sinDatos ? '—' : fmt(l.mm3h)}</td><td><b>${l.sinDatos ? '—' : fmt(l.mm24h)}</b></td><td><small>${l.sinDatos ? 'sin datos' : ago(l.edadMin)}</small></td></tr>`).join('');
  const pron = (z.pronostico || []).map((p) => `<tr><td>${p.nombre}</td><td>${fmt(p.p24)}</td><td>${fmt(p.p48)}</td><td>${fmt(p.max1h)}</td></tr>`).join('');
  return `
    <h3>Zona vigilada · ${zonaNombre()}</h3>
    <div class="banner b${z.nivel}" style="margin-bottom:8px"><b>${z.etiqueta}</b>
      <span class="muted">${state.lugar ? 'Cuencas que llegan a este punto' : 'Ríos Petorca y La Ligua'} · datos DGA ${ago(Math.max(0, Math.round((Date.now() - z.calculado) / 60e3)))}${bgLine ? ' · ' + bgLine : ''}</span></div>
    ${battery}
    ${z.razones.map((x) => `<p class="zreason">${x.nivel ? '⚠️ ' : '✅ '}${x.texto}</p>`).join('')}
    ${z.avisos.map((a) => `<p class="warn">ℹ️ ${a}</p>`).join('')}
    ${state.lugar ? `<h3>Ríos que llegan a este punto</h3>${state.lugar.cuencas.map(cuencaRow).join('')}` : ''}
    <h3>Ríos · caudal medido por la DGA</h3>${rios || '<p class="muted">No hay estaciones de caudal DGA transmitiendo en estas cuencas: se vigila con la lluvia medida y pronosticada.</p>'}
    <h3>Lluvia medida (mm)</h3>
    ${lluvia ? `<table class="ztable"><tr><th></th><th>1 h</th><th>3 h</th><th>24 h</th><th></th></tr>${lluvia}</table>`
      : '<p class="warn">⚠️ No hay pluviómetros DGA transmitiendo dentro de estas cuencas: la lluvia se vigila solo con el pronóstico, que no detecta bien chubascos locales.</p>'}
    <h3>Lluvia pronosticada (mm)</h3>
    <table class="ztable"><tr><th></th><th>24 h</th><th>48 h</th><th>máx/h</th></tr>${pron}</table>
    <p class="note">Mediciones: red satelital DGA (datos provisionales, cada 30–60 min). Umbrales azul/amarillo/rojo: los oficiales de la DGA para cada estación. ${state.lugar
      ? 'Solo cuentan la lluvia y los ríos de las cuencas que llegan a este punto (área celeste): la lluvia fuera de ellas no hace sonar la alarma. Una subida en las estaciones de más arriba es tu aviso anticipado. Cuencas: MERIT-Hydro vía mghydro.com.'
      : 'El agua que sube en Hierro Viejo o Alicahue tarda horas en llegar a la costa: una subida ahí es tu aviso anticipado.'}</p>`;
}

async function refreshBgStatus() {
  if (!native) return;
  try { state.watchStatus = await CauceWatch.status(); } catch {}
}

// Enciende/apaga el servicio nativo según la zona elegida
async function syncWatch() {
  if (!native) return;
  try {
    state.watchStatus = state.zona ? await CauceWatch.start({ zona: state.zona, nombre: zonaNombre() }) : await CauceWatch.stop();
  } catch (e) { console.warn('watch', e); }
  syncRunner();
}

function todayQ(f) {
  const today = new Date().toISOString().slice(0, 10), i = f.time.indexOf(today);
  return f.river_discharge[i >= 0 ? i : f.time.length - 1] || 0;
}

function rainChart(hours) {
  const W = 340, H = 90, n = hours.length || 1, bw = W / n;
  const top = Math.max(4, ...hours.map((h) => h.p));
  const bars = hours.map((h, i) => {
    const bh = (h.p / top) * (H - 18), c = rainColor(Math.max(h.p, 0.3));
    return `<rect x="${(i * bw).toFixed(1)}" y="${(H - 14 - bh).toFixed(1)}" width="${(bw - 1).toFixed(1)}" height="${bh.toFixed(1)}" rx="1" fill="rgba(${c[0]},${c[1]},${c[2]},.95)"/>`;
  }).join('');
  const ticks = hours.map((h, i) => (i % 12 === 0 ? `<text x="${i * bw}" y="${H - 2}">${new Date(h.t).toLocaleString('es-CL', { weekday: 'short', hour: '2-digit' })}</text>` : '')).join('');
  return `<svg class="chart" viewBox="0 0 ${W} ${H}"><line x1="0" x2="${W}" y1="${H - 14}" y2="${H - 14}" stroke="rgba(255,255,255,.15)"/>${bars}${ticks}<text x="${W}" y="10" text-anchor="end">${fmt(top)} mm/h</text></svg>`;
}

function riverChart(f, cl) {
  const W = 340, H = 140, P = 16, n = f.time.length;
  const vals = f.river_discharge_max.concat(f.river_discharge).filter((x) => x != null);
  const ymax = Math.max(cl.rp2 * 1.15, ...vals) * 1.05;
  const x = (i) => (i / (n - 1)) * W, y = (v) => H - P - (v / ymax) * (H - P - 6);
  const today = new Date().toISOString().slice(0, 10), ti = Math.max(0, f.time.indexOf(today));
  const line = (arr, from, to) => arr.slice(from, to + 1).map((v, k) => `${k ? 'L' : 'M'}${x(from + k).toFixed(1)},${y(v ?? 0).toFixed(1)}`).join('');
  const band = f.river_discharge_max.slice(ti).map((v, k) => `${k ? 'L' : 'M'}${x(ti + k).toFixed(1)},${y(v).toFixed(1)}`).join('') +
    f.river_discharge_min.slice(ti).map((v, k, a) => `L${x(ti + a.length - 1 - k).toFixed(1)},${y(a[a.length - 1 - k]).toFixed(1)}`).join('') + 'Z';
  const med = f.river_discharge_median.map((v, i) => v ?? f.river_discharge[i]);
  const thr = [[cl.rp2, 'var(--l1)', 'crecida anual'], [cl.rp5, 'var(--l2)', '5 años'], [cl.rp20, 'var(--l3)', '20 años']]
    .filter(([v]) => v < ymax)
    .map(([v, c, l]) => `<line x1="0" x2="${W}" y1="${y(v)}" y2="${y(v)}" stroke="${c}" stroke-dasharray="4 4" stroke-width="1"/><text x="4" y="${y(v) - 3}" style="fill:${c}">${l} · ${fmt(v)}</text>`).join('');
  const days = f.time.map((d, i) => (i % 3 === 0 ? `<text x="${x(i)}" y="${H - 2}" text-anchor="${i ? 'middle' : 'start'}">${new Date(d + 'T12:00').toLocaleDateString('es-CL', { day: 'numeric', month: 'short' })}</text>` : '')).join('');
  return `<svg class="chart" viewBox="0 0 ${W} ${H}">
    ${thr}
    <path d="${band}" fill="rgba(90,180,255,.18)"/>
    <path d="${line(f.river_discharge, 0, ti)}" fill="none" stroke="#e8eef4" stroke-width="2"/>
    <path d="${line(med, ti, n - 1)}" fill="none" stroke="var(--accent)" stroke-width="2"/>
    <line x1="${x(ti)}" x2="${x(ti)}" y1="0" y2="${H - P}" stroke="rgba(255,255,255,.3)"/>
    <text x="${x(ti) + 3}" y="10">hoy</text>${days}</svg>
    <p class="note" style="margin-top:4px">Línea blanca: últimos días. Azul: pronóstico probable. Sombra: rango de escenarios.</p>`;
}

// ---------------- Acciones ----------------
async function getJSON(url) {
  const d = await (await fetch(url)).json();
  if (d.error) throw new Error(d.error);
  return d;
}

// Marcar un lugar: 1) qué ríos bajan hasta ahí (~5 s), 2) qué estaciones DGA de esas cuencas
// transmiten y sus umbrales (1–3 min). Luego el servicio nativo vigila solo esas cuencas.
function marcarLugar() {
  $('#sheet').classList.add('collapsed'); fitSheet();
  toast('Toca el mapa justo donde vas a estar (carpa, casa)', 5000);
  map.once('click', async (e) => {
    const p = { lat: +e.latlng.lat.toFixed(5), lon: +e.latlng.wrap().lng.toFixed(5) };
    const seq = (state.armandoSeq = (state.armandoSeq || 0) + 1);
    const vigente = () => seq === state.armandoSeq && state.armando;
    state.armando = { paso: 1, p };
    basins.clearLayers(); pin(p).addTo(basins);
    map.flyTo([p.lat, p.lon], 10);
    $('#sheet').classList.remove('collapsed');
    renderRisk(); $('#sheet').scrollTop = 0;
    try {
      const r1 = await getJSON(`${DGA_API}/cuenca?lat=${p.lat}&lon=${p.lon}`);
      if (!vigente()) return;
      if (!r1.cuencas.length) throw new Error('no se encontró ningún río que llegue a este punto');
      drawBasins(r1.cuencas); pin(p).addTo(basins);
      const b = L.latLngBounds([[p.lat, p.lon]]);
      basins.eachLayer((l) => l.getBounds && b.extend(l.getBounds()));
      map.fitBounds(b, { padding: [20, 20] });
      state.armando = { paso: 2, p, cuencas: r1.cuencas };
      renderRisk();
      const nombre = (await placeName(p.lat, p.lon)).split(',')[0] || 'Lugar marcado';
      const o = r1.cuencas.map((c) => `${c.pt.lat.toFixed(5)},${c.pt.lon.toFixed(5)}`).join(';');
      const r2 = await getJSON(`${DGA_API}/cuenca?lat=${p.lat}&lon=${p.lon}&paso=2&o=${o}&n=${encodeURIComponent(nombre)}`);
      if (!vigente()) return;
      state.lugar = { ...p, nombre, d: r2.def, cuencas: r1.cuencas, rios: r2.rios, lluvia: r2.lluvia, at: Date.now() };
      saveJSON('cauce:lugar', state.lugar);
      state.armando = null;
      state.zona = zonaDeLugar(state.lugar);
      state.watch = { lat: p.lat, lon: p.lon }; saveJSON('cauce:watch', state.watch);
      await syncWatch();
      await evaluate();
      toast(`Listo: vigilando ${nombre} (${r2.rios.length} ríos y ${r2.lluvia.length} pluviómetros DGA)`, 5000);
    } catch (err) {
      if (!vigente()) return;
      state.armando = { error: `No se pudo preparar este lugar: ${err.message}. La vigilancia anterior sigue igual.` };
      if (state.lugar) { drawBasins(state.lugar.cuencas); pin(state.lugar).addTo(basins); } else basins.clearLayers();
      renderRisk();
    }
  });
}
async function olvidarLugar() {
  state.lugar = null; saveJSON('cauce:lugar', null);
  basins.clearLayers();
  state.zona = null; localStorage.setItem('cauce:zona', 'off');
  await syncWatch();
  setWatch(null);
}
async function setWatch(w) {
  state.watch = w; saveJSON('cauce:watch', w);
  const t = target(); map.flyTo([t.lat, t.lon], 9);
  await evaluate(); syncRunner();
}

async function testAlert() {
  const title = '⚠️ Prueba de alerta de crecida', body = 'Así te avisará Cauce si sube el riesgo en tu sector.';
  if (native && state.zona) {
    await LocalNotifications.requestPermissions();
    await CauceWatch.test();
    toast('Simulacro en curso: en unos segundos sonará la alarma de prueba', 4000);
    return;
  }
  if (native) {
    await LocalNotifications.requestPermissions();
    toast('Revisando en segundo plano… llegará una notificación');
    try {
      // Pasa por la misma tarea que corre cada 15 min: prueba la cadena completa
      await BackgroundRunner.dispatchEvent({ label: RUNNER, event: 'checkFlood', details: { ...(state.gps || {}), watch: state.watch, zona: null, test: true } });
    } catch (e) {
      await LocalNotifications.schedule({ notifications: [{ id: 1, title, body, schedule: { at: new Date(Date.now() + 1000) } }] });
    }
  } else if ('Notification' in window && (await Notification.requestPermission()) === 'granted') {
    new Notification(title, { body });
  } else toast(body);
}

// Le pasa la ubicación a la tarea de fondo y la ejecuta una vez
async function syncRunner() {
  if (!native) return;
  try {
    // La zona la vigila el servicio nativo; la tarea de fondo solo cubre tu ubicación (evita avisos dobles)
    await BackgroundRunner.dispatchEvent({ label: RUNNER, event: 'checkFlood', details: { ...(state.gps || {}), watch: state.watch, zona: null, silencio: !!state.zona } });
  } catch (e) { console.warn('runner', e); }
}

// ---------------- Hoja inferior ----------------
function fitSheet() {
  requestAnimationFrame(() => document.documentElement.style.setProperty('--sheet-h', $('#sheet').getBoundingClientRect().height + 'px'));
}
$('.grip').addEventListener('click', () => { $('#sheet').classList.toggle('collapsed'); fitSheet(); });
$('#risk').addEventListener('click', () => { $('#sheet').classList.remove('collapsed'); $('#sheet').scrollTop = 0; fitSheet(); });
new ResizeObserver(fitSheet).observe($('#sheet'));
$('#locate').addEventListener('click', async () => {
  state.gps = await getPosition(); saveJSON('cauce:loc', state.gps);
  if (state.watch) return setWatch(null);
  map.flyTo([state.gps.lat, state.gps.lon], 9); evaluate();
});

// ---------------- Inicio ----------------
async function start() {
  $('#sheet').classList.add('collapsed');
  state.zona = state.lugar ? zonaDeLugar(state.lugar) : localStorage.getItem('cauce:zona') === 'off' ? null : 'longotoma';
  if (state.lugar) { drawBasins(state.lugar.cuencas); pin(state.lugar).addTo(basins); }
  // Parte al tiro con la última ubicación conocida; el GPS la corrige cuando llegue
  state.gps = loadJSON('cauce:loc') || { lat: -33.45, lon: -70.66, fallback: true };
  const t = target();
  map.setView([t.lat, t.lon], state.gps.fallback && !state.watch ? 6 : 8);
  state.sat = satelliteFor(t.lon);
  reloadLayers();
  if (!state.gps.fallback || state.watch) evaluate();
  const loc = await getPosition();
  if (loc.fallback) { if (!state.ctx) evaluate(); }
  else {
    const prev = state.gps;
    state.gps = loc; saveJSON('cauce:loc', loc);
    const moved = prev.fallback || Math.hypot(loc.lat - prev.lat, (loc.lon - prev.lon) * Math.cos(loc.lat * Math.PI / 180)) * 111 > 3;
    if (!state.watch && moved) { map.setView([loc.lat, loc.lon], 8); evaluate(); } else renderMarks();
  }
  // Los permisos van uno tras otro: Android no muestra dos diálogos a la vez
  if (native) {
    try {
      await LocalNotifications.requestPermissions();
      await BackgroundRunner.requestPermissions({ apis: ['notifications', 'geolocation'] });
    } catch (e) { console.warn(e); }
    await syncWatch(); // arranca (o mantiene) la vigilancia nativa de la zona
    if (state.ctx) renderRisk();
  }

  // Se adapta mientras te mueves: si te alejas más de 3 km, recalcula todo
  try {
    await Geolocation.watchPosition({ enableHighAccuracy: false, maximumAge: 2 * MIN }, (p) => {
      if (!p) return;
      const loc = { lat: p.coords.latitude, lon: p.coords.longitude };
      const prev = state.gps;
      state.gps = loc; saveJSON('cauce:loc', loc);
      const moved = !prev || prev.fallback || Math.hypot(loc.lat - prev.lat, (loc.lon - prev.lon) * Math.cos(loc.lat * Math.PI / 180)) * 111 > 3;
      if (moved && !state.watch) { evaluate(); syncRunner(); }
    });
  } catch {}

  setInterval(() => { evaluate(); reloadLayers(); }, 15 * MIN);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.ctx && Date.now() - state.ctx.at > 10 * MIN) { evaluate(); reloadLayers(); }
  });
}
start();
