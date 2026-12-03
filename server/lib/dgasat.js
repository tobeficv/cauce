// Cliente del DGASAT (snia.mop.gob.cl/dgasat), el sistema clásico de la DGA para consultar
// valores instantáneos de sus estaciones satelitales. Es HTML simple y responde de forma
// consistente (a diferencia del mapa nuevo, que a veces entrega series cortadas).

const BASE = 'https://snia.mop.gob.cl/dgasat/pages/dgasat_param';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 Cauce/1.0';

export const PARAM = { nivel: 1, pptAcum: 3, caudal: 12, ppt: 13 };

async function req(url, jar, body, timeout = 60e3) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(url, {
      method: body ? 'POST' : 'GET',
      headers: { 'User-Agent': UA, Accept: 'text/html', ...(jar.cookie ? { Cookie: jar.cookie } : {}), ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}) },
      body,
      redirect: 'manual',
      signal: ctl.signal,
    });
    const sc = r.headers.getSetCookie?.() || [];
    for (const c of sc) {
      const kv = c.split(';')[0];
      const name = kv.split('=')[0];
      jar.cookie = [...(jar.cookie || '').split('; ').filter((x) => x && !x.startsWith(name + '=')), kv].join('; ');
    }
    const text = new TextDecoder('windows-1252').decode(await r.arrayBuffer());
    if (r.status >= 400) throw new Error(`DGASAT HTTP ${r.status}`);
    return { status: r.status, text, location: r.headers.get('location') };
  } finally {
    clearTimeout(t);
  }
}

// Fecha DD/MM/YYYY en hora de Chile
function chileDate(ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Santiago', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.day}/${p.month}/${p.year}`;
}
function chileTime(y, mo, d, h, mi) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Santiago', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(new Date(guess)).map((x) => [x.type, x.value]));
  return guess + (guess - Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute));
}

function parseTable(html) {
  const head = /<thead>([\s\S]*?)<\/thead>/.exec(html);
  if (!head) return null;
  const cols = [...head[1].matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)].map((m) => m[1].replace(/<br>/g, '|').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()).slice(2);
  const body = /<tbody>([\s\S]*?)<\/tbody>/.exec(html)?.[1] || '';
  const rows = [];
  for (const tr of body.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
    const cells = [...tr[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1].replace(/&nbsp;/g, '').replace(/<[^>]+>/g, '').trim());
    const dm = /(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2})/.exec(cells[1] || '');
    if (!dm) continue;
    rows.push({ t: chileTime(+dm[3], +dm[2], +dm[1], +dm[4], +dm[5]), v: cells.slice(2).map((c) => (c === '' ? null : parseFloat(c.replace(',', '.')))) });
  }
  const pages = +(/id="totalpag"[^>]*value="(\d+)"/.exec(html)?.[1] || 1);
  return { cols, rows, pages };
}

// Consulta hasta 3 estaciones y 6 parámetros. items: [{ codigo, param }] → { 'codigo_param': [[t, v], ...] }
export async function query(items, hours = 30, until = Date.now()) {
  const stations = [...new Set(items.map((i) => i.codigo))];
  if (stations.length > 3 || items.length > 6) throw new Error('DGASAT: máx. 3 estaciones y 6 parámetros por consulta');
  const jar = {};
  await req(`${BASE}/dgasat_param.jsp?param=1`, jar);
  const now = until;
  const form = new URLSearchParams({
    estacion1: stations[0], estacion2: stations[1] || '-1', estacion3: stations[2] || '-1',
    accion: 'refresca', param: '1', tipo: 'ANO', fechaFinGrafico: chileDate(now), hora_fin: '0', tiporep: 'I', period: 'rango',
    fechaInicioTabla: chileDate(now - hours * 3600e3), fechaFinTabla: chileDate(now), UserID: 'nobody', EsDL1: '0', EsDL2: '0', EsDL3: '0',
  });
  for (const i of items) form.append('parametros', `${i.codigo}_${i.param}_x`);
  const r = await req(`${BASE}/dgasat_param_tablas.jsp`, jar, form.toString(), 90e3);
  if (r.status !== 302 && !/datos/.test(r.text)) throw new Error('DGASAT: consulta rechazada');
  const out = {};
  items.forEach((i) => (out[`${i.codigo}_${i.param}`] = []));
  let page = 1, total = 1;
  do {
    const p = await req(`${BASE}/dgasat_param_tablas_instantaneos.jsp?pag=${page}`, jar);
    const tbl = parseTable(p.text);
    if (!tbl) {
      if (page === 1 && /no existen|sin datos|No hay/i.test(p.text)) break;
      if (page === 1) throw new Error('DGASAT: respuesta sin tabla');
      break;
    }
    total = tbl.pages;
    for (const row of tbl.rows) {
      row.v.forEach((v, k) => {
        if (v != null && items[k]) out[`${items[k].codigo}_${items[k].param}`].push([row.t, v]);
      });
    }
  } while (++page <= total && page <= 12);
  return out;
}
