// Cliente del sistema satelital de la DGA (snia.mop.gob.cl/sat), la misma fuente que
// usa el mapa oficial "Información hidrométrica en línea". No hay API pública:
// se replica lo que hace la página (JSF/RichFaces) y se cachea para no cargar al servidor de la DGA.

const BASE = 'https://snia.mop.gob.cl/sat/site/informes/mapas/mapas.xhtml';
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 Cauce/1.0',
  Accept: 'text/html,application/xhtml+xml',
  'Accept-Language': 'es-CL,es;q=0.9',
};
const SESSION_TTL = 15 * 60e3;
const ALERTS_TTL = 10 * 60e3;
const STATION_TTL = 10 * 60e3;

let session = null; // { id, viewState, cookie, at, stations, searched }
let queue = Promise.resolve(); // JSF no tolera peticiones paralelas en la misma vista
const cache = new Map();

function serial(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

async function fetchText(url, opts = {}, timeout = 45e3) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(url, { ...opts, signal: ctl.signal });
    if (!r.ok) throw new Error(`DGA HTTP ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    const ct = r.headers.get('content-type') || '';
    // La página principal viene en ISO-8859-1/cp1252 (Ñ, tildes); las respuestas ajax en UTF-8
    const text = new TextDecoder(/utf-8/i.test(ct) ? 'utf-8' : 'windows-1252').decode(buf);
    return { text, headers: r.headers };
  } finally {
    clearTimeout(t);
  }
}

function extractArray(text, marker) {
  const i = text.indexOf(marker);
  if (i < 0) return null;
  let depth = 0;
  for (let j = i; j < text.length; j++) {
    const c = text[j];
    if (c === '[') depth++;
    else if (c === ']' && --depth === 0) return JSON.parse(text.slice(i, j + 1));
  }
  return null;
}
const unescapeHtml = (s) => s.replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'");

// Hora de Chile (con horario de verano) → epoch ms
function chileTime(y, mo, d, h, mi, s = 0) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Santiago', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(guess)).map((p) => [p.type, p.value]));
  const asLocal = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return guess + (guess - asLocal);
}
// "16/10/2026 12:42" (marcadores, día primero)
function parseDMY(s) {
  const m = /(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})/.exec(s || '');
  return m ? chileTime(+m[3], +m[2], +m[1], +m[4], +m[5]) : null;
}
// "10/13/2026 13:09:00" (series, mes primero)
function parseMDY(s) {
  const m = /(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(s || '');
  return m ? chileTime(+m[3], +m[1], +m[2], +m[4], +m[5], +(m[6] || 0)) : null;
}

async function post(params) {
  const s = session;
  const body = new URLSearchParams({ ...params, 'javax.faces.ViewState': s.viewState, 'javax.faces.partial.ajax': 'true', 'AJAX:EVENTS_COUNT': '1' });
  const { text } = await fetchText(`${BASE};jsessionid=${s.id}`, {
    method: 'POST',
    headers: { ...HEADERS, 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'Faces-Request': 'partial/ajax', Cookie: s.cookie, Origin: 'https://snia.mop.gob.cl', Referer: BASE },
    body,
  });
  if (/<error>|ViewExpiredException/.test(text)) throw new Error('DGA: sesión expirada');
  const vs = /<update id="javax\.faces\.ViewState"><!\[CDATA\[([^\]]+)\]\]>/.exec(text);
  if (vs) s.viewState = vs[1];
  return text;
}

const searchFields = (extra) => ({
  searchForm: 'searchForm', 'searchForm:j_idt56-value': 'true', 'searchForm:regionInput': '', 'searchForm:cuencaInput': '',
  'searchForm:tipoEstacionInput': '1', 'searchForm:fuenteOrigenEstacionInput': '3', 'searchForm:parametroInput': '12',
  'searchForm:j_idt76-value': 'true', 'searchForm:j_idt80-value': 'true', ...extra,
});

async function openSession() {
  const { text, headers } = await fetchText(BASE, { headers: HEADERS }, 60e3);
  const id = /;jsessionid=([A-F0-9]+)/i.exec(text)?.[1];
  const viewState = /name="javax\.faces\.ViewState"[^>]*value="([^"]+)"/.exec(text)?.[1];
  if (!id || !viewState) throw new Error('DGA: no se pudo abrir sesión');
  const cookie = [`JSESSIONID=${id}`, ...(headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).filter((c) => !c.startsWith('JSESSIONID='))].join('; ');
  session = { id, viewState, cookie, at: Date.now(), searched: false };
  // 1) tipo de estación = fluviométricas (el servidor recalcula los parámetros)
  await post(searchFields({
    'searchForm:fuenteOrigenEstacionInput': '', 'searchForm:parametroInput': '',
    'javax.faces.source': 'searchForm:tipoEstacionInput', 'javax.faces.partial.event': 'change',
    'javax.faces.partial.execute': 'searchForm:tipoEstacionInput searchForm:tipoEstacionInput',
    'javax.faces.partial.render': 'searchForm:parametroInput', 'javax.faces.behavior.event': 'valueChange',
  }));
  // 2) buscar caudal en todas las fuentes → todas las estaciones con su estado de alerta oficial
  const res = await post(searchFields({
    'javax.faces.source': 'searchForm:buttonSearch', 'javax.faces.partial.event': 'click',
    'javax.faces.partial.execute': 'searchForm:buttonSearch @component', 'javax.faces.partial.render': '@component',
    'org.richfaces.ajax.component': 'searchForm:buttonSearch', 'searchForm:buttonSearch': 'searchForm:buttonSearch',
  }));
  const markers = extractArray(unescapeHtml(res), '[{"alerta"');
  if (!markers || markers.length < 50) throw new Error('DGA: búsqueda sin estaciones');
  session.searched = true;
  session.stations = markers.map((m) => ({
    codigo: m.codigo,
    nombre: m.nombre.trim(),
    lat: +m.latitud,
    lon: +m.longitud,
    alt: m.altitud,
    region: m.regionResponsable?.codigo,
    tipo: m.tipoEstacion,
    fuente: m.fuenteEstacion,
    alerta: m.alerta || m.nivelAlerta > 0 ? {
      nivel: m.tipoAlerta || ['', 'Azul', 'Amarilla', 'Roja'][m.nivelAlerta] || 'Alerta',
      parametro: m.parametro?.glsParametro?.trim(),
      unidad: m.parametro?.glsUnidad?.trim(),
      valor: m.valorMedicion,
      umbral: m.umbral,
      t: parseDMY(m.fecha),
    } : null,
  }));
  return session;
}

async function ensureSession() {
  if (!session || !session.searched || Date.now() - session.at > SESSION_TTL) await openSession();
  return session;
}

// Lista de estaciones fluviométricas + alertas oficiales vigentes (una sola búsqueda para todo Chile)
export function getNetwork() {
  const hit = cache.get('net');
  if (hit && Date.now() - hit.at < ALERTS_TTL) return Promise.resolve(hit.value);
  return serial(async () => {
    const again = cache.get('net');
    if (again && Date.now() - again.at < ALERTS_TTL) return again.value;
    session = null; // sesión nueva = búsqueda fresca
    const s = await ensureSession();
    const value = { at: Date.now(), stations: s.stations };
    cache.set('net', { at: Date.now(), value });
    return value;
  });
}

// Última medición + umbrales oficiales azul/amarillo/rojo de una estación

async function fetchStation(codigo, nombre) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await ensureSession();
      const text = await post({
        graficoMedicionesPopUp: 'graficoMedicionesPopUp', 'javax.faces.source': 'graficoMedicionesPopUp:j_idt158',
        'javax.faces.partial.execute': 'graficoMedicionesPopUp:j_idt158 @component', 'javax.faces.partial.render': '@component',
        param1: codigo, param2: nombre, 'org.richfaces.ajax.component': 'graficoMedicionesPopUp:j_idt158',
        'graficoMedicionesPopUp:j_idt158': 'graficoMedicionesPopUp:j_idt158',
      });
      const m = /var mediciones ='(.*?)';\s/s.exec(text);
      if (!m) throw new Error('DGA: respuesta sin mediciones');
      if (!m[1]) return { codigo, sinDatos: true };
      const list = JSON.parse(m[1]);
      const series = list.map((x) => ({
        parametro: x.parametro?.glsParametro?.trim(),
        unidad: x.parametro?.glsUnidad?.trim().replace(/[()]/g, ''),
        valor: x.medicion,
        t: parseMDY(x.fecha),
        antiguo: !!x.parametro?.datoAntiguo,
        umbrales: x.limAzulSup || x.limAmarSup || x.limRojoSup ? { azul: x.limAzulSup || null, amarilla: x.limAmarSup || null, roja: x.limRojoSup || null } : null,
      }));
      return { codigo, mediciones: series };
    } catch (e) {
      if (attempt) throw e;
      session = null; // reintenta con sesión nueva
    }
  }
}

// La DGA alterna al azar entre la serie completa (~144 puntos, 72 h) y una respuesta con un solo
// punto antiguo (probablemente servidores con cachés distintas). Esa respuesta cortada NO significa
// que la estación esté sin datos: se reintenta y, si no hay caso, se usa la última serie buena.
const incomplete = (r) => (r?.mediciones || []).length <= 2;
const lastGood = new Map(); // codigo -> { at, value }
const GOOD_TTL = 2 * 3600e3;

export function getStation(codigo, nombre) {
  const hit = cache.get(codigo);
  if (hit && Date.now() - hit.at < STATION_TTL) return Promise.resolve(hit.value);
  return serial(async () => {
    const again = cache.get(codigo);
    if (again && Date.now() - again.at < STATION_TTL) return again.value;
    let r = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      if (attempt) await new Promise((ok) => setTimeout(ok, 1200));
      r = await fetchStation(codigo, nombre);
      if (r.sinDatos || !incomplete(r)) break;
    }
    let value;
    if (!r.sinDatos && incomplete(r)) {
      const good = lastGood.get(codigo);
      value = good && Date.now() - good.at < GOOD_TTL
        ? { ...good.value, respaldo: true }
        : { codigo, sinRespuesta: true, consultado: Date.now() };
    } else {
      value = { ...r, consultado: Date.now() };
      if (!r.sinDatos) lastGood.set(codigo, { at: Date.now(), value });
    }
    cache.set(codigo, { at: Date.now(), value });
    return value;
  });
}
