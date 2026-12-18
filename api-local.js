/* Datos de buses dentro del propio navegador, sin servidor: lee de Optibus y calcula lo mismo que server.py.
   Sustituye a las llamadas /api/* de la pagina (version web para el iPhone). La clave (uid) se pide una vez
   y se guarda solo en este dispositivo: nunca va en el codigo. */
(function (global) {
'use strict';
const OPTIBUS = 'https://api.control.optibus.co/opendata/v1/';
const REGULARES = ['A', 'B', '1', '3', '4', '5', '6', '7', '8', '9', '10', '11'];
const ESTADOS = { 1: 'parada', 0: 'pasada', 2: 'camino' };  // INCOMING_AT (0) es la parada que acaba de pasar (ver server.py)
const utf8 = new TextDecoder('utf-8');

// ---------- hora de Madrid ----------
const formato = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });

function partes(ms) {
  const o = {};
  for (const p of formato.formatToParts(ms)) o[p.type] = p.value;
  return o;
}

function mediodiaMadrid(y, m, d) {  // ms del 12:00 de ese dia en Madrid (el cambio de hora es de madrugada)
  const base = Date.UTC(y, m - 1, d, 12);
  const p = partes(base);
  const local = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return base - (local - base);
}

function redondear(x) {  // como round() de Python: la mitad va al par
  const r = Math.round(x);
  return (Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r) + 0;  // + 0: evita el -0
}

// ---------- CSV ----------
function lineaConComillas(linea) {
  const campos = [];
  let campo = '', dentro = false;
  for (let i = 0; i < linea.length; i++) {
    const c = linea[i];
    if (dentro) {
      if (c !== '"') campo += c;
      else if (linea[i + 1] === '"') { campo += '"'; i++; } else dentro = false;
    } else if (c === '"') dentro = true;
    else if (c === ',') { campos.push(campo); campo = ''; } else campo += c;
  }
  campos.push(campo);
  return campos;
}

function leerCsv(texto) {
  if (texto.charCodeAt(0) === 0xFEFF) texto = texto.slice(1);
  const filas = [];
  let pos = 0;
  while (pos < texto.length) {
    let fin = texto.indexOf('\n', pos);
    if (fin < 0) fin = texto.length;
    let linea = texto.slice(pos, fin);
    pos = fin + 1;
    if (linea.endsWith('\r')) linea = linea.slice(0, -1);
    if (linea === '') continue;
    if (linea.indexOf('"') < 0) { filas.push(linea.split(',')); continue; }
    while ((linea.split('"').length - 1) % 2 === 1 && pos < texto.length) {  // comillas sin cerrar: sigue en la linea de abajo
      let f2 = texto.indexOf('\n', pos);
      if (f2 < 0) f2 = texto.length;
      linea += '\n' + texto.slice(pos, f2).replace(/\r$/, '');
      pos = f2 + 1;
    }
    filas.push(lineaConComillas(linea));
  }
  return filas;
}

function tabla(texto) {
  const filas = leerCsv(texto);
  const col = {};
  filas.shift().forEach((n, i) => { col[n.trim()] = i; });
  return { col, filas };
}

// ---------- ZIP (shortcut: sin zip64; el GTFS pesa 1,3 MB, hay margen de sobra) ----------
async function inflar(datos) {
  const s = new Blob([datos]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

async function leerZip(bytes) {
  if (typeof DecompressionStream === 'undefined') throw new Error('Este navegador no puede abrir el horario: actualiza iOS');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let fin = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { fin = i; break; }
  }
  if (fin < 0) throw new Error('zip no valido');
  const n = dv.getUint16(fin + 10, true);
  let p = dv.getUint32(fin + 16, true);
  const res = {};
  for (let k = 0; k < n; k++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('zip no valido');
    const metodo = dv.getUint16(p + 10, true), tam = dv.getUint32(p + 20, true);
    const nl = dv.getUint16(p + 28, true), el = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const nombre = utf8.decode(bytes.subarray(p + 46, p + 46 + nl));
    p += 46 + nl + el + cl;
    const ini = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    const datos = bytes.subarray(ini, ini + tam);
    if (metodo !== 0 && metodo !== 8) throw new Error('zip con compresion no soportada');
    res[nombre] = metodo === 0 ? datos : await inflar(datos);
  }
  return res;
}

// ---------- protobuf (solo lo que usa GTFS-Realtime) ----------
function campos(buf) {  // {numero de campo: [valores]}; tipo 2 -> Uint8Array, 0 -> BigInt, 5 -> float
  const out = {};
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let i = 0;
  const varint = () => {
    let r = 0n, s = 0n, b;
    do { b = buf[i++]; r |= BigInt(b & 0x7f) << s; s += 7n; } while (b & 0x80);
    return r;
  };
  while (i < buf.length) {
    const tag = Number(varint()), num = tag >>> 3, tipo = tag & 7;
    let v;
    if (tipo === 0) v = varint();
    else if (tipo === 2) { const len = Number(varint()); v = buf.subarray(i, i + len); i += len; }
    else if (tipo === 5) { v = dv.getFloat32(i, true); i += 4; }
    else if (tipo === 1) { v = dv.getFloat64(i, true); i += 8; }
    else throw new Error('protobuf no soportado: tipo ' + tipo);
    (out[num] = out[num] || []).push(v);
  }
  return out;
}
const entero = (c, n, defecto = 0) => (c[n] ? Number(BigInt.asIntN(64, c[n][0])) : defecto);
const texto = (c, n) => (c[n] ? utf8.decode(c[n][0]) : '');
const sub = (c, n) => (c[n] ? campos(c[n][0]) : {});

function decodificarFeed(bytes) {
  const c = campos(bytes);
  return { timestamp: entero(sub(c, 1), 3), entidades: (c[2] || []).map(campos) };
}

// ---------- horario (GTFS estatico) ----------
function construirHorario(archivos) {
  const t = n => tabla(utf8.decode(archivos[n + '.txt']));
  const h = { fechas: new Map(), viajes: new Map(), paradas: new Map(), pasos: new Map(),
              ultimo: new Map(), orden: new Map(), tiempos: new Map(), mapa: null };

  const rutas = t('routes');
  const lineas = new Map(rutas.filas.map(r => [r[rutas.col.route_id], r]));
  const st = t('stops');
  for (const r of st.filas) {
    h.paradas.set(r[st.col.stop_id], { nombre: r[st.col.stop_name], lat: +r[st.col.stop_lat], lon: +r[st.col.stop_lon] });
  }
  const tr = t('trips');
  const formas = new Map();  // route_id -> Set(shape_id)
  for (const r of tr.filas) {
    h.viajes.set(r[tr.col.trip_id], {
      linea: r[tr.col.route_id], servicio: r[tr.col.service_id], destino: r[tr.col.trip_headsign] });
    if (!formas.has(r[tr.col.route_id])) formas.set(r[tr.col.route_id], new Set());
    formas.get(r[tr.col.route_id]).add(r[tr.col.shape_id]);
  }
  const cd = t('calendar_dates');
  for (const r of cd.filas) {
    if (r[cd.col.exception_type] !== '1') continue;
    const f = r[cd.col.date];
    if (!h.fechas.has(f)) h.fechas.set(f, new Set());
    h.fechas.get(f).add(r[cd.col.service_id]);
  }

  const paradasLinea = new Map();  // route_id -> Set(stop_id)
  const sp = t('stop_times');
  const { trip_id: ct, stop_id: cs, departure_time: cdep, arrival_time: ca, stop_sequence: cq } = sp.col;
  for (const r of sp.filas) {
    const hora = (r[cdep] || r[ca]).split(':');
    const trip = r[ct], seq = +r[cq], stop = r[cs];
    const seg = +hora[0] * 3600 + +hora[1] * 60 + +hora[2];
    if (!h.pasos.has(stop)) h.pasos.set(stop, []);
    h.pasos.get(stop).push([seg, trip, seq]);
    if (!h.tiempos.has(trip)) h.tiempos.set(trip, { seqs: [], paradas: [], segs: [], clave: '' });
    const tt = h.tiempos.get(trip);
    tt.seqs.push(seq); tt.paradas.push(stop); tt.segs.push(seg);
    if (seq > (h.ultimo.get(trip) || 0)) h.ultimo.set(trip, seq);
    if (!h.orden.has(trip)) h.orden.set(trip, new Map());
    h.orden.get(trip).set(seq, stop);
    const linea = h.viajes.get(trip).linea;
    if (!paradasLinea.has(linea)) paradasLinea.set(linea, new Set());
    paradasLinea.get(linea).add(stop);
  }

  for (const tt of h.tiempos.values()) {  // paradas de cada viaje en orden; "clave" identifica el recorrido (los viajes con la misma clave son una misma ruta)
    if (tt.seqs.some((s, i) => i && s <= tt.seqs[i - 1])) {
      const idx = tt.seqs.map((_, i) => i).sort((a, b) => tt.seqs[a] - tt.seqs[b]);
      for (const c of ['seqs', 'paradas', 'segs']) tt[c] = idx.map(i => tt[c][i]);
    }
    tt.clave = tt.paradas.join('>');
  }

  const usadas = new Set([].concat(...[...formas.values()].map(s => [...s])));
  const sh = t('shapes');
  const puntos = new Map();
  for (const r of sh.filas) {
    const id = r[sh.col.shape_id];
    if (!usadas.has(id)) continue;
    if (!puntos.has(id)) puntos.set(id, []);
    puntos.get(id).push([+r[sh.col.shape_pt_sequence], +r[sh.col.shape_pt_lat], +r[sh.col.shape_pt_lon]]);
  }

  const orden = new Map(REGULARES.map((n, i) => [n, i]));
  const clave = r => [orden.has(r) ? orden.get(r) : 99, r];
  const ids = [...paradasLinea.keys()].sort((a, b) => {
    const x = clave(a), y = clave(b);
    return x[0] - y[0] || (x[1] < y[1] ? -1 : x[1] > y[1] ? 1 : 0);
  });
  const rc = rutas.col;
  h.mapa = {
    lineas: ids.map(rid => {
      const r = lineas.get(rid);
      return {
        id: rid, nombre: r[rc.route_short_name], descripcion: r[rc.route_long_name],
        color: '#' + (r[rc.route_color] || '666666'), regular: orden.has(rid),
        trazados: [...(formas.get(rid) || [])].filter(f => f).sort()
          .map(f => (puntos.get(f) || []).sort((a, b) => a[0] - b[0]).map(p => [p[1], p[2]])),
        paradas: [...paradasLinea.get(rid)].sort() };
    }),
    paradas: Object.fromEntries([...h.paradas].filter(([id]) => h.pasos.has(id)).map(([id, p]) => [id, [p.nombre, p.lat, p.lon]])),
  };
  return h;
}

// ---------- tiempo real ----------
function leerRetrasos(feed) {  // "viaje|fecha" -> {cancelado, paradas: [[secuencia, retraso, omitida]]}
  const res = new Map();
  for (const e of feed.entidades) {
    if (!e[3]) continue;
    const tu = campos(e[3][0]);
    const trip = sub(tu, 1);
    const paradas = (tu[2] || []).map(b => {
      const u = campos(b);
      const retraso = u[3] ? entero(campos(u[3][0]), 1) : entero(sub(u, 2), 1);
      return [entero(u, 1), retraso, entero(u, 5) === 1];
    });
    res.set(`${texto(trip, 1)}|${texto(trip, 3)}`, { cancelado: entero(trip, 4) === 3, paradas });
  }
  return res;
}

function describirVehiculos(posiciones, actualizaciones, h) {
  const retraso = new Map();  // viaje -> retraso (s) en su proxima parada
  for (const e of actualizaciones ? actualizaciones.entidades : []) {
    if (!e[3]) continue;
    const tu = campos(e[3][0]);
    if (tu[2]) {
      const u = campos(tu[2][0]);
      retraso.set(texto(sub(tu, 1), 1), u[3] ? entero(campos(u[3][0]), 1) : entero(sub(u, 2), 1));
    }
  }
  const res = [];
  for (const e of posiciones.entidades) {
    if (!e[4]) continue;
    const v = campos(e[4][0]);
    const trip = sub(v, 1), pos = sub(v, 2), veh = sub(v, 8);
    const tripId = texto(trip, 1);
    let estado = ESTADOS[entero(v, 4)] || '', paradaId = texto(v, 7);
    if (estado === 'pasada') {  // la parada indicada ya la ha pasado: la que viene es la siguiente del viaje
      const sig = (h.orden.get(tripId) || new Map()).get(entero(v, 3) + 1);
      if (sig) { estado = 'camino'; paradaId = sig; }
    }
    const viaje = h.viajes.get(tripId), parada = h.paradas.get(paradaId);
    res.push({
      id: texto(veh, 1), numero: texto(veh, 2), linea: texto(trip, 5),
      lat: pos[1] ? pos[1][0] : 0, lon: pos[2] ? pos[2][0] : 0, rumbo: pos[3] ? pos[3][0] : null,
      destino: viaje ? viaje.destino : '', parada: parada ? parada.nombre : '', paradaId, estado,
      retraso: retraso.has(tripId) ? redondear(retraso.get(tripId) / 60) : null });
  }
  return res;
}

function llegadas(h, parada, retrasos, ahoraMs, minutos = 90, maximo = 10) {
  const res = [];
  const hoy = partes(ahoraMs);
  for (const dias of [-1, 0, 1]) {  // ayer: viajes que pasan de las 24:00
    const f = new Date(Date.UTC(+hoy.year, +hoy.month - 1, +hoy.day + dias));
    const y = f.getUTCFullYear(), m = f.getUTCMonth() + 1, d = f.getUTCDate();
    const fecha = `${y}${String(m).padStart(2, '0')}${String(d).padStart(2, '0')}`;
    const activos = h.fechas.get(fecha);
    if (!activos) continue;
    const base = mediodiaMadrid(y, m, d) / 1000 - 43200;  // las horas GTFS cuentan desde "mediodia menos 12h"
    for (const [seg, trip, seq] of h.pasos.get(parada) || []) {
      const viaje = h.viajes.get(trip);
      if (!activos.has(viaje.servicio) || seq === h.ultimo.get(trip)) continue;
      let retraso = 0, vivo = false;
      const rt = retrasos.get(`${trip}|${fecha}`) || (dias === 0 ? retrasos.get(`${trip}|`) : undefined);
      if (rt) {
        if (rt.cancelado) continue;
        const previas = rt.paradas.filter(p => p[0] <= seq);
        if (rt.paradas.length && !previas.length) continue;  // el bus ya ha dejado atras esta parada
        if (previas.length) {
          const ult = previas.reduce((a, b) => (b[0] > a[0] || (b[0] === a[0] && (b[1] > a[1] || (b[1] === a[1] && b[2] > a[2]))) ? b : a));
          if (ult[0] === seq && ult[2]) continue;
          retraso = ult[1]; vivo = true;
        }
      }
      const falta = base + seg + retraso - ahoraMs / 1000;
      if (falta >= -30 && falta <= minutos * 60) {
        const p = partes((base + seg + retraso) * 1000);
        res.push([falta, {
          linea: viaje.linea, destino: viaje.destino, minutos: Math.max(0, Math.floor(falta / 60)),
          hora: `${p.hour}:${p.minute}`, retraso: redondear(retraso / 60), vivo }]);
      }
    }
  }
  return res.sort((a, b) => a[0] - b[0]).slice(0, maximo).map(x => x[1]);
}

// ---------- planificador de rutas (RAPTOR: cada ronda permite un bus mas) ----------
// shortcut: andar = distancia en recta x 1,3 a 4,8 km/h (no hay datos de calles); mejorable con un servicio de rutas a pie
const PLAN = { radio: 600, radioTransbordo: 300, margen: 120, viajes: 4, horizonte: 3 * 3600,
               alternativas: [0, 600, 1200], opciones: 4, andarMaximo: 1800, holgura: 1800 };
const andando = m => m * 1.3 / (4800 / 3600);  // segundos
const hhmm = s => { const p = partes(s * 1000); return `${p.hour}:${p.minute}`; };

function distancia(a, b) {  // metros; plano local, de sobra para una ciudad
  const k = Math.PI / 180;
  return 6371000 * Math.hypot((b[1] - a[1]) * k * Math.cos((a[0] + b[0]) / 2 * k), (b[0] - a[0]) * k);
}

function salidaDe(hora, ahoraMs) {  // segundos: "HH:MM" de Madrid (si ya paso, manana) o ahora
  const m = /^(\d\d):(\d\d)$/.exec(hora || '');
  if (!m) return ahoraMs / 1000;
  const p = partes(ahoraMs);
  const s = mediodiaMadrid(+p.year, +p.month, +p.day) / 1000 - 43200 + +m[1] * 3600 + +m[2] * 60;
  return s < ahoraMs / 1000 - 120 ? s + 86400 : s;  // shortcut: manana = +24 h, falla solo la noche del cambio de hora
}

function vecinos(h) {  // paradas a andar entre si (no hay transfers.txt)
  if (h.vecinos) return h.vecinos;
  const ids = [...h.pasos.keys()].filter(id => h.paradas.has(id));
  const v = new Map(ids.map(id => [id, []]));
  for (let i = 0; i < ids.length; i++) {
    const a = h.paradas.get(ids[i]);
    for (let j = i + 1; j < ids.length; j++) {
      const b = h.paradas.get(ids[j]);
      const m = distancia([a.lat, a.lon], [b.lat, b.lon]);
      if (m <= PLAN.radioTransbordo) { v.get(ids[i]).push([ids[j], m]); v.get(ids[j]).push([ids[i], m]); }
    }
  }
  return (h.vecinos = v);
}

function instancias(h, retrasos, desdeS, hastaS, ahoraS) {  // cada viaje de cada dia, con su hora real (horario + retraso en vivo), agrupados por recorrido
  const patrones = new Map();
  const ymd = f => `${f.getUTCFullYear()}${String(f.getUTCMonth() + 1).padStart(2, '0')}${String(f.getUTCDate()).padStart(2, '0')}`;
  const hoy = partes(desdeS * 1000), ahora = partes(ahoraS * 1000);
  const fechaAhora = ymd(new Date(Date.UTC(+ahora.year, +ahora.month - 1, +ahora.day)));
  for (const dias of [-1, 0, 1]) {  // ayer: viajes que pasan de las 24:00
    const f = new Date(Date.UTC(+hoy.year, +hoy.month - 1, +hoy.day + dias));
    const fecha = ymd(f), activos = h.fechas.get(fecha);
    if (!activos) continue;
    const base = mediodiaMadrid(f.getUTCFullYear(), f.getUTCMonth() + 1, f.getUTCDate()) / 1000 - 43200;
    for (const [trip, t] of h.tiempos) {
      const viaje = h.viajes.get(trip), n = t.segs.length;
      if (!activos.has(viaje.servicio) || base + t.segs[n - 1] + 3600 < desdeS || base + t.segs[0] - 3600 > hastaS) continue;
      const rt = retrasos.get(`${trip}|${fecha}`) || (fecha === fechaAhora ? retrasos.get(`${trip}|`) : undefined);
      if (rt && rt.cancelado) continue;
      const ps = rt ? [...rt.paradas].sort((a, b) => a[0] - b[0]) : [];
      const dep = new Float64Array(n), ret = new Int32Array(n), ok = new Uint8Array(n).fill(1);
      for (let i = 0, j = -1; i < n; i++) {
        while (j + 1 < ps.length && ps[j + 1][0] <= t.seqs[i]) j++;
        if (ps.length && (j < 0 || (ps[j][0] === t.seqs[i] && ps[j][2]))) ok[i] = 0;  // el bus ya la paso, o la omite
        ret[i] = j >= 0 ? ps[j][1] : 0;
        dep[i] = base + t.segs[i] + ret[i];
      }
      if (!patrones.has(t.clave)) patrones.set(t.clave, { paradas: t.paradas, inst: [] });
      patrones.get(t.clave).inst.push({ trip, fecha, linea: viaje.linea, destino: viaje.destino, vivo: ps.length > 0, dep, ret, ok, paradas: t.paradas });
    }
  }
  return patrones;
}

function primero(pat, i, lim) {  // el primer viaje del recorrido que sale de la parada i a partir de lim
  let mejor = null;
  for (const x of pat.inst) if (x.ok[i] && x.dep[i] >= lim && (!mejor || x.dep[i] < mejor.dep[i])) mejor = x;
  return mejor;
}

function buscar(h, porParada, inicio, fin, t0) {  // una opcion por cada numero de buses que mejora la llegada
  const vec = vecinos(h), mejor = new Map(), res = [];
  let ronda = new Map(), cota = Infinity;
  for (const [id, m] of inicio) {
    const l = { arr: t0 + andando(m), via: 'origen', m, parada: id, prev: null };
    ronda.set(id, l); mejor.set(id, l.arr);
  }
  let marcadas = new Set(ronda.keys());
  for (let k = 1; k <= PLAN.viajes && marcadas.size; k++) {
    const prev = ronda, act = new Map(prev), cola = new Map(), nuevas = new Set();
    for (const s of marcadas) for (const [pat, i] of porParada.get(s) || []) if (!cola.has(pat) || cola.get(pat) > i) cola.set(pat, i);
    for (const [pat, i0] of cola) {
      let cur = null, subida = 0, desde = null;
      for (let i = i0; i < pat.paradas.length; i++) {
        const s = pat.paradas[i];
        if (cur && cur.ok[i] && cur.dep[i] < (mejor.get(s) ?? Infinity) && cur.dep[i] < cota) {
          act.set(s, { arr: cur.dep[i], via: 'bus', inst: cur, de: subida, a: i, parada: s, prev: desde });
          mejor.set(s, cur.dep[i]); nuevas.add(s);
        }
        const l0 = prev.get(s);  // se sube con lo que se tenia en la ronda anterior
        if (l0) {
          const c = primero(pat, i, l0.arr + (l0.via === 'origen' ? 0 : PLAN.margen));
          if (c && (!cur || c.dep[i] < cur.dep[i])) { cur = c; subida = i; desde = l0; }
        }
      }
    }
    const recien = [...nuevas].map(p => [p, act.get(p)]);  // andar desde las paradas a las que se acaba de llegar en bus
    const andadas = new Set();
    for (const [p, lp] of recien) {
      for (const [q, m] of vec.get(p) || []) {
        const a = lp.arr + andando(m);
        if (a < (mejor.get(q) ?? Infinity) && a < cota) {
          act.set(q, { arr: a, via: 'andar', m, desde: p, parada: q, prev: lp }); mejor.set(q, a); andadas.add(q);
        }
      }
    }
    let f = null;
    for (const [s, m] of fin) {
      const l = act.get(s);
      if (l && l.via !== 'origen' && (!f || l.arr + andando(m) < f.tot)) f = { tot: l.arr + andando(m), l, m, s };
    }
    if (f && f.tot < cota) { cota = f.tot; res.push(f); }
    ronda = act;
    marcadas = new Set([...nuevas, ...andadas]);
  }
  return res;
}

function armar(h, f, origen, destino) {  // de la cadena de etapas a algo que se pueda mostrar
  const nombre = id => h.paradas.get(id).nombre, pos = id => [h.paradas.get(id).lat, h.paradas.get(id).lon];
  const tramos = [{ tipo: 'andar', m: Math.round(f.m), min: Math.ceil(andando(f.m) / 60), desde: pos(f.s), hasta: destino, a: 'el destino' }];
  let primerBus = null, ini = null;
  for (let l = f.l; l; l = l.prev) {
    if (l.via === 'bus') {
      const x = l.inst;
      primerBus = l;
      tramos.push({ tipo: 'bus', linea: x.linea, destino: x.destino, vivo: x.vivo, paradas: l.a - l.de,
        subida: { parada: nombre(x.paradas[l.de]), hora: hhmm(x.dep[l.de]), retraso: redondear(x.ret[l.de] / 60) },
        bajada: { parada: nombre(l.parada), hora: hhmm(x.dep[l.a]) },
        espera: Math.max(0, Math.round((x.dep[l.de] - l.prev.arr) / 60)), trazado: x.paradas.slice(l.de, l.a + 1).map(pos) });
    } else {
      if (l.via === 'origen') ini = l;
      tramos.push({ tipo: 'andar', m: Math.round(l.m), min: Math.ceil(andando(l.m) / 60), a: nombre(l.parada),
        desde: l.via === 'origen' ? origen : pos(l.desde), hasta: pos(l.parada) });
    }
  }
  tramos.reverse();
  const buses = tramos.filter(t => t.tipo === 'bus');
  const visibles = tramos.filter(t => t.tipo === 'bus' || t.m >= 5);  // sin tramos de andar de 0 m
  const salida = primerBus.inst.dep[primerBus.de] - andando(ini.m);  // cuando hay que salir de casa para llegar justo a la parada
  const ids = [];
  for (let l = f.l; l; l = l.prev) if (l.via === 'bus') ids.push(`${l.inst.trip}${l.inst.fecha}${l.de}`);
  return { salida, llegada: f.tot, salidaTxt: hhmm(salida), llegadaTxt: hhmm(f.tot), min: Math.round((f.tot - salida) / 60),
           transbordos: buses.length - 1, andar: visibles.filter(t => t.tipo === 'andar').reduce((s, t) => s + t.min, 0),
           clave: ids.join('+'), tramos: visibles };
}

function planificar(h, origen, destino, salidaS, retrasos, ahoraS) {
  const cerca = punto => [...h.pasos.keys()].filter(id => h.paradas.has(id))
    .map(id => [id, distancia(punto, [h.paradas.get(id).lat, h.paradas.get(id).lon])]).filter(([, m]) => m <= PLAN.radio);
  const inicio = cerca(origen), fin = cerca(destino);
  if (!inicio.length || !fin.length)
    return { opciones: [], aviso: `No hay paradas a menos de ${PLAN.radio} m ${inicio.length ? 'del destino' : 'del origen'}.` };
  const patrones = instancias(h, retrasos, salidaS, salidaS + PLAN.horizonte + Math.max(...PLAN.alternativas), ahoraS);
  const porParada = new Map();
  for (const pat of patrones.values()) pat.paradas.forEach((s, i) => {
    if (!porParada.has(s)) porParada.set(s, []);
    porParada.get(s).push([pat, i]);
  });
  const todas = new Map();  // salir a distintas horas da a veces la misma opcion
  for (const dt of PLAN.alternativas)
    for (const f of buscar(h, porParada, inicio, fin, salidaS + dt)) { const o = armar(h, f, origen, destino); todas.set(o.clave, o); }
  const m = distancia(origen, destino);
  if (andando(m) <= PLAN.andarMaximo)
    todas.set('andando', { salida: salidaS, llegada: salidaS + andando(m), salidaTxt: hhmm(salidaS), llegadaTxt: hhmm(salidaS + andando(m)),
      min: Math.ceil(andando(m) / 60), transbordos: 0, andar: Math.ceil(andando(m) / 60), clave: 'andando',
      tramos: [{ tipo: 'andar', m: Math.round(m), min: Math.ceil(andando(m) / 60), desde: origen, hasta: destino, a: 'el destino' }] });
  const todasL = [...todas.values()];
  const domina = (b, a) => b !== a && b.salida >= a.salida && b.llegada <= a.llegada &&  // sale igual o mas tarde y llega igual o antes
    (b.salida > a.salida || b.llegada < a.llegada || b.transbordos < a.transbordos);
  const utiles = todasL.filter(a => !todasL.some(b => domina(b, a)))
    .sort((a, b) => a.llegada - b.llegada || a.transbordos - b.transbordos);
  const opciones = utiles.filter(o => o.llegada <= utiles[0].llegada + PLAN.holgura).slice(0, PLAN.opciones);  // las que llegan mucho despues no sirven
  return { opciones, aviso: opciones.length ? '' : 'No hay ninguna ruta con buses en las próximas 3 horas.' };
}

const nucleo = { partes, mediodiaMadrid, redondear, leerCsv, leerZip, campos, decodificarFeed,
                 construirHorario, leerRetrasos, describirVehiculos, llegadas, distancia, salidaDe, planificar };

// ---------- pegamento del navegador ----------
function instalar() {
  const fetchReal = global.fetch.bind(global);
  let sinClaveHasta = 0;

  function clave() {
    let u = global.localStorage.getItem('optibus_uid');
    if (!u && Date.now() > sinClaveHasta) {
      u = (global.prompt('Pega tu clave de Optibus (uid). Se guarda solo en este dispositivo.') || '').trim();
      if (u) global.localStorage.setItem('optibus_uid', u);
      else sinClaveHasta = Date.now() + 60000;  // si cancela, no se le vuelve a preguntar en un minuto
    }
    return u;
  }

  async function pedir(ruta) {
    const u = clave();
    if (!u) throw new Error('falta la clave de Optibus');
    const r = await fetchReal(`${OPTIBUS}${ruta}?uid=${encodeURIComponent(u)}`);
    if (r.status === 401 || r.status === 403) {
      global.localStorage.removeItem('optibus_uid');
      throw new Error('Optibus ha rechazado la clave');
    }
    if (!r.ok) throw new Error('Optibus respondio ' + r.status);
    return new Uint8Array(await r.arrayBuffer());
  }

  let horarioP = null, horarioT = 0;
  function horario() {
    if (horarioP && Date.now() - horarioT < 6 * 3600e3) return horarioP;
    const anterior = horarioP;
    horarioT = Date.now();
    horarioP = pedir('gtfs').then(leerZip).then(construirHorario).catch(e => {
      if (!anterior) { horarioP = null; throw e; }
      horarioT = Date.now() - 5.5 * 3600e3;  // si falla la recarga, sigue con el anterior y reintenta en 30 min
      return anterior;
    });
    return horarioP;
  }

  const vivos = new Map();
  async function enVivo(ruta, maximo) {  // el feed, o null si no hay datos de los ultimos 10 minutos
    const previo = vivos.get(ruta);
    let actual = previo;
    if (!previo || Date.now() - previo.t > maximo * 1000) {
      actual = { t: Date.now(), p: pedir('gtfs-rt/' + ruta).then(decodificarFeed).catch(e => {
        console.warn(ruta + ': ' + e.message);
        return previo ? previo.p : null;
      }) };
      vivos.set(ruta, actual);
    }
    const f = await actual.p;
    return f && Date.now() / 1000 - f.timestamp <= 600 ? f : null;
  }

  const maximoDe = q => (q.has('fresco') ? 3 : 15);  // boton de refrescar: copia de 3 s como mucho
  const api = {
    mapa: async () => (await horario()).mapa,
    buses: async q => {
      const f = await enVivo('vehicle-positions', maximoDe(q));
      return f ? describirVehiculos(f, await enVivo('trip-updates', maximoDe(q)), await horario()) : null;
    },
    parada: async q => {
      const f = await enVivo('trip-updates', maximoDe(q));
      return { envivo: f !== null, llegadas: llegadas(await horario(), q.get('id') || '', f ? leerRetrasos(f) : new Map(), Date.now()) };
    },
    ruta: async q => {
      const punto = s => (s || '').split(',').map(Number);
      const de = punto(q.get('de')), a = punto(q.get('a'));
      if (de.length !== 2 || a.length !== 2 || [...de, ...a].some(x => !Number.isFinite(x))) throw new Error('puntos no validos');
      const f = await enVivo('trip-updates', maximoDe(q));
      const ahora = Date.now();
      return planificar(await horario(), de, a, salidaDe(q.get('hora'), ahora), f ? leerRetrasos(f) : new Map(), ahora / 1000);
    },
  };

  global.fetch = async (entrada, opciones) => {
    const url = new URL(typeof entrada === 'string' ? entrada : entrada.url, global.location.href);
    const m = url.pathname.match(/\/api\/(mapa|buses|parada|ruta)$/);
    if (!m) return fetchReal(entrada, opciones);
    try {
      return new Response(JSON.stringify(await api[m[1]](url.searchParams)), { headers: { 'Content-Type': 'application/json' } });
    } catch (e) {
      console.warn(e.message);
      return new Response('', { status: 502 });
    }
  };
}

if (typeof module !== 'undefined') module.exports = nucleo;
else instalar();
})(typeof window !== 'undefined' ? window : globalThis);
