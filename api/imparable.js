// =========================================================
// IMPARABLE — API (Vercel Serverless Function · Node)
// Habla con Neon (PostgreSQL). Misma "accion" que usa el frontend.
// La credencial vive en la variable de entorno DATABASE_URL (Vercel).
// =========================================================
import { neon } from '@neondatabase/serverless';
import { createHmac } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

const sql = neon(process.env.DATABASE_URL);

// Zona horaria de la sociedad (República Dominicana, UTC-4 todo el año).
// Se puede cambiar con la variable de entorno ZONA_HORARIA en Vercel.
const ZONA = process.env.ZONA_HORARIA || 'America/Santo_Domingo';
// Secreto para guardar los PINs cifrados (HMAC-SHA256). Va SOLO en Vercel,
// nunca en el código. Si falta, los PINs siguen funcionando pero se guardan
// sin cifrar (ver DEPLOY.md).
const PIN_SECRET = process.env.PIN_SECRET || '';
// PIN de directiva que venía de fábrica en schema.sql (es público en GitHub):
// mientras siga activo, la directiva puede entrar solo para cambiarlo.
const PIN_DIRECTIVA_FABRICA = '2468';
// Límite de intentos: 10 fallos seguidos bloquean ese dispositivo/red 15 minutos.
const MAX_FALLOS = 10, BLOQUEO_MIN = 15;

// Máximo de integrantes por equipo (diseño 2027: células de hasta 10).
const CAPACIDAD_MAX = 10;

const PUNTOS = { asistencia: 10, puntualidad: 10, reto: 15, visita: 15 };
const PUNTOS_LOGRO = { colaboracion: 10, dinamica: 15, proyecto: 20, actividad: 15 };
const LOGRO_LABEL = {
  colaboracion: 'Colaboración con la sociedad',
  dinamica: 'Ganaron una dinámica',
  proyecto: 'Proyecto comunitario cumplido',
  actividad: 'Actividad extendida (retiro/campamento)'
};

const pAsistencia = (p, t) => (t ? Math.round((p / t) * PUNTOS.asistencia) : 0);
const pPuntualidad = (a, t) => (t ? Math.round((a / t) * PUNTOS.puntualidad) : 0);
const pRetoInd = (c, t) => (t && c >= t ? PUNTOS.reto : 0);
const pActividad = (pct) => (pct > 50 ? PUNTOS_LOGRO.actividad : 0);
const pLogro = (l) => (l.tipo === 'actividad' ? pActividad(Number(l.porcentaje) || 0) : (PUNTOS_LOGRO[l.tipo] || 0));

const uid = (p) => `${p}-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
/* ---------- Fecha y hora en la zona de la sociedad ---------- */
function partesZona(d = new Date()) {
  const p = {};
  new Intl.DateTimeFormat('en-CA', { timeZone: ZONA, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' })
    .formatToParts(d).forEach(x => { p[x.type] = x.value; });
  return p;
}
const todayISO = () => { const p = partesZona(); return `${p.year}-${p.month}-${p.day}`; };
function nowHora() {
  const p = partesZona(); let h = Number(p.hour); const m = p.minute;
  const ap = h >= 12 ? 'pm' : 'am'; h = h % 12 || 12;
  return `${h}:${m}${ap}`;
}
const DOW = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
// Resta días a una fecha 'YYYY-MM-DD' sin depender de la zona del servidor.
function restarDias(iso, n) {
  const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - n); return d.toISOString().slice(0, 10);
}
const isoDe = (f) => (f instanceof Date ? f.toISOString().slice(0, 10) : String(f || '').slice(0, 10));

// IP de quien llama, aislada por petición (para el límite de intentos).
const als = new AsyncLocalStorage();
const ctx = { get ip() { return (als.getStore() || {}).ip || 'desconocida'; } };

export default async function handler(req, res) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'desconocida').split(',')[0].trim();
  return als.run({ ip }, () => manejar(req, res));
}

async function manejar(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    if (req.method === 'GET') {
      const accion = req.query.accion;
      switch (accion) {
        case 'snapshot':              return res.json(await snapshot());
        case 'ranking':               return res.json(await ranking(req.query.tipo || 'acumulado'));
        case 'equipos':               return res.json(await equiposPublicos());
        case 'reto_vigente':          return res.json(await retoVigente());
        case 'pendientes_validacion': return res.json(await registrosPorEstado('pendiente'));
        case 'revisados':             return res.json(await registrosPorEstado('validado'));
        case 'historial':             return res.json(await historialList());
        case 'feedback':              return res.json(await feedbackList());
        default:                      return res.json({ ok: true, msg: 'IMPARABLE API' });
      }
    }
    if (req.method === 'POST') {
      const b = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
      switch (b.accion) {
        // ---- Públicas ----
        case 'enviar_feedback':         return res.json(await enviarFeedback(b));
        case 'crear_equipo':            return res.json(await crearEquipo(b));
        // ---- Login (cuentan para el límite de intentos) ----
        case 'verificar_pin_equipo':    return res.json(await verificarPinEquipo(b.pin));
        case 'verificar_pin_lider':     return res.json(await verificarPinLider(b.pin));
        case 'verificar_pin_validador': return res.json(await loginDirectiva(b.pin));
        // ---- Líder (su código; el servidor deduce su grupo) ----
        case 'interacciones_lider':     return res.json(await interaccionesLider(b.pin));
        case 'registrar_interaccion':   return res.json(await registrarInteraccion(b));
        case 'actualizar_interaccion':  return res.json(await actualizarInteraccion(b));
        case 'registrar_actividad':     return res.json(await registrarActividad(b));
        case 'eliminar_actividad':      return res.json(await eliminarActividad(b));
        case 'fijar_hora_oracion':      return res.json(await fijarHoraOracion(b));
        // ---- Secretario (PIN del equipo; el servidor deduce el equipo) ----
        case 'registrar_secretario': {
          const eq = await equipoPorPin(b.pin_auth);
          if (eq.error) return res.json(eq);
          return res.json(await registrarSecretario({ ...b, equipo_id: eq.id }));
        }
        // ---- Directiva: cambiar su PIN (permitido aunque siga el de fábrica) ----
        case 'cambiar_pin_directiva':   return res.json(await cambiarPinDirectiva(b));
        case 'interacciones_directiva': {
          const auth = await exigirDirectiva(b.pin);
          return res.json(auth.error ? auth : await interaccionesDirectiva(b.pin));
        }
      }
      // ---- Directiva (PIN de directiva obligatorio, en "pin_auth" para no
      //      confundirlo con el PIN de equipo que se está editando) ----
      const SOLO_DIRECTIVA = {
        actualizar_equipo: () => actualizarEquipo(b),
        validar_punto: () => validarPunto(b),
        confirmar_logro: () => confirmarLogro(b),
        deshacer_punto: () => deshacerPunto(b),
        deshacer_logro: () => deshacerLogro(b),
        finalizar_validacion: () => finalizarValidacion(b.registro_id),
        reabrir_registro: () => reabrirRegistro(b.registro_id),
        otorgar_punto_extra: () => otorgarPuntoExtra(b),
        crear_reto: () => crearReto(b)
      };
      if (!SOLO_DIRECTIVA[b.accion]) return res.json({ error: 'accion desconocida: ' + b.accion });
      const auth = await exigirDirectiva(b.pin_auth);
      if (auth.error) return res.json(auth);
      return res.json(await SOLO_DIRECTIVA[b.accion]());
    }
    return res.status(405).json({ error: 'método no permitido' });
  } catch (err) {
    return res.status(200).json({ error: String(err && err.message || err) });
  }
}

/* ===================== Lecturas ===================== */
function mapRegistro(r) {
  return {
    id: r.id, equipo_id: r.equipo_id,
    fecha: r.fecha instanceof Date ? r.fecha.toISOString().slice(0, 10) : r.fecha,
    hora: r.hora, estado: r.estado,
    asistencia: { presentes: r.asis_presentes, total: r.asis_total, validada: r.asis_validada, puntos: r.asis_puntos },
    puntualidad: { a_tiempo: r.punt_a_tiempo, total: r.punt_total, validada: r.punt_validada, puntos: r.punt_puntos },
    reto: { tipo: r.reto_tipo, cumplidos: r.reto_cumplidos, total: r.reto_total, cumplido: r.reto_cumplido, validada: r.reto_validada, puntos: r.reto_puntos },
    visita: { nombre: r.visita_nombre || '', validada: r.visita_validada, puntos: r.visita_puntos },
    logros: Array.isArray(r.logros) ? r.logros : [],
    detalle: r.detalle && typeof r.detalle === 'object' ? r.detalle : {},
    total_puntos_semana: r.total_puntos
  };
}

async function snapshot() {
  const [eq, mi, regs, ret, ext, fb, hist] = await Promise.all([
    sql`SELECT id,nombre,inicial,color,color_text,capacidad_max,activo,grito,versiculo,lider_nombre,
               (COALESCE(pin_lider,'') <> '') AS tiene_pin_lider FROM equipos`,
    sql`SELECT equipo_id,nombre,es_visita,veces_visita FROM miembros`,
    sql`SELECT * FROM registros`,
    sql`SELECT id,descripcion,tipo,fecha,activo FROM retos ORDER BY fecha`,
    sql`SELECT id,equipo_id,tipo,descripcion,puntos,fecha,otorgado_por FROM puntos_extra`,
    sql`SELECT id,rating,comentario,fecha FROM feedback ORDER BY creado DESC`,
    sql`SELECT id,registro_id,equipo_id,equipo,concepto,puntos,aprobado_por,fecha,hora FROM historial ORDER BY creado DESC`
  ]);
  const miembros = {};
  for (const m of mi) (miembros[m.equipo_id] = miembros[m.equipo_id] || []).push(m.nombre);
  const visitas = {};
  for (const m of mi) if (m.es_visita) visitas[m.nombre] = m.veces_visita;
  const retosActivos = ret.filter(r => r.activo);
  return {
    config: {},
    equipos: eq,
    miembros,
    base_puntos: {},
    reto_vigente: retosActivos.length ? retosActivos[retosActivos.length - 1] : null,
    retos_historial: ret.filter(r => !r.activo).reverse(),
    registros: regs.map(mapRegistro),
    visitas_conteo: visitas,
    puntos_extra: ext,
    feedback: fb,
    historial: hist
  };
}

async function equiposPublicos() {
  const eq = await sql`SELECT id,nombre,inicial,color,color_text,grito,versiculo FROM equipos WHERE activo = TRUE`;
  const counts = await sql`SELECT equipo_id, COUNT(*)::int AS n FROM miembros GROUP BY equipo_id`;
  const map = {}; counts.forEach(c => map[c.equipo_id] = c.n);
  return eq.map(e => ({ ...e, miembros: map[e.id] || 0 }));
}
async function retoVigente() {
  const r = await sql`SELECT id,descripcion,tipo,fecha,activo FROM retos WHERE activo = TRUE ORDER BY fecha DESC LIMIT 1`;
  return r[0] || null;
}
async function registrosPorEstado(estado) {
  const r = await sql`SELECT * FROM registros WHERE estado = ${estado}`;
  return r.map(mapRegistro);
}
async function historialList() {
  return sql`SELECT id,registro_id,equipo_id,equipo,concepto,puntos,aprobado_por,fecha,hora FROM historial ORDER BY creado DESC`;
}
async function feedbackList() {
  return sql`SELECT id,rating,comentario,fecha FROM feedback ORDER BY creado DESC`;
}

async function ranking(tipo) {
  const equipos = await equiposPublicos();
  const regs = await sql`SELECT equipo_id, total_puntos, fecha FROM registros WHERE estado = 'validado'`;
  const ext = await sql`SELECT equipo_id, puntos, fecha FROM puntos_extra`;
  // Ventanas en la zona de la sociedad: la semana empieza el domingo.
  const hoy = todayISO();
  let desde = '2000-01-01';
  if (tipo === 'semanal') desde = restarDias(hoy, DOW[partesZona().weekday] || 0);
  else if (tipo === 'mensual') desde = hoy.slice(0, 8) + '01';
  const inWin = (f) => isoDe(f) >= desde;
  const tabla = equipos.map(e => {
    let pts = 0;
    regs.forEach(r => { if (r.equipo_id === e.id && inWin(r.fecha)) pts += (r.total_puntos || 0); });
    ext.forEach(x => { if (x.equipo_id === e.id && inWin(x.fecha)) pts += (x.puntos || 0); });
    return { id: e.id, nombre: e.nombre, inicial: e.inicial, color: e.color, color_text: e.color_text, miembros: e.miembros, puntos: pts };
  });
  tabla.sort((a, b) => b.puntos - a.puntos);
  tabla.forEach((f, i) => f.pos = i + 1);
  return tabla;
}

/* ===================== PIN y permisos =====================
   El navegador NO decide quién puede qué: cada acción que escribe manda su PIN
   y aquí se comprueba el rol. Los PINs se guardan cifrados (HMAC con PIN_SECRET)
   y los fallos seguidos bloquean temporalmente el dispositivo/red. */
const formatoPin = (pin) => /^\d{4,8}$/.test(String(pin == null ? '' : pin));
const cifrar = (pin) => (PIN_SECRET ? 'h1$' + createHmac('sha256', PIN_SECRET).update(String(pin)).digest('hex') : String(pin));
// Valores con los que un PIN puede estar guardado: cifrado, o en texto plano (datos antiguos).
const formasPin = (pin) => [...new Set([cifrar(pin), String(pin)])];
const dosFormas = (pin) => [cifrar(pin), String(pin)];

let intentosLista = false;
async function ensureIntentos() {
  if (intentosLista) return;
  await sql`CREATE TABLE IF NOT EXISTS intentos_login (ip TEXT PRIMARY KEY, fallos INT DEFAULT 0, ultimo TIMESTAMPTZ DEFAULT now())`;
  intentosLista = true;
}
async function bloqueado() {
  await ensureIntentos();
  const r = (await sql`SELECT fallos, ultimo FROM intentos_login WHERE ip = ${ctx.ip} LIMIT 1`)[0];
  if (!r) return false;
  const minutos = (Date.now() - new Date(r.ultimo).getTime()) / 60000;
  if (minutos >= BLOQUEO_MIN) { await sql`DELETE FROM intentos_login WHERE ip = ${ctx.ip}`; return false; }
  return r.fallos >= MAX_FALLOS;
}
async function registrarFallo() {
  await ensureIntentos();
  await sql`INSERT INTO intentos_login (ip, fallos, ultimo) VALUES (${ctx.ip}, 1, now())
            ON CONFLICT (ip) DO UPDATE SET fallos = intentos_login.fallos + 1, ultimo = now()`;
}
async function limpiarFallos() { await ensureIntentos(); await sql`DELETE FROM intentos_login WHERE ip = ${ctx.ip}`; }
const MSG_BLOQUEO = { error: `Demasiados intentos fallidos. Espera ${BLOQUEO_MIN} minutos e inténtalo de nuevo.`, bloqueado: true };

// Comprueba un PIN con límite de intentos. `buscar` devuelve el resultado o null.
async function conLimite(pin, buscar) {
  if (await bloqueado()) return MSG_BLOQUEO;
  const r = formatoPin(pin) ? await buscar(String(pin)) : null;
  if (!r) { await registrarFallo(); return null; }
  await limpiarFallos();
  return r;
}

async function equipoConPin(pin, columna) {
  const [a, b] = dosFormas(pin);
  const r = columna === 'pin_lider'
    ? await sql`SELECT * FROM equipos WHERE (pin_lider = ${a} OR pin_lider = ${b}) AND activo = TRUE LIMIT 1`
    : await sql`SELECT * FROM equipos WHERE (pin = ${a} OR pin = ${b}) AND activo = TRUE LIMIT 1`;
  const eq = r[0]; if (!eq) return null;
  // Migración silenciosa: si estaba en texto plano y hay secreto, se guarda cifrado.
  if (PIN_SECRET && eq[columna] === String(pin)) {
    if (columna === 'pin_lider') await sql`UPDATE equipos SET pin_lider = ${cifrar(pin)} WHERE id = ${eq.id}`;
    else await sql`UPDATE equipos SET pin = ${cifrar(pin)} WHERE id = ${eq.id}`;
  }
  return eq;
}
const publicoEquipo = (e) => ({ id: e.id, nombre: e.nombre, inicial: e.inicial, color: e.color, color_text: e.color_text, grito: e.grito, versiculo: e.versiculo, lider_nombre: e.lider_nombre });

async function verificarPinEquipo(pin) {
  const eq = await conLimite(pin, (p) => equipoConPin(p, 'pin'));
  if (eq && eq.error) return eq;
  return eq ? { ok: true, equipo: publicoEquipo(eq) } : { ok: false };
}
async function verificarPinLider(pin) {
  const eq = await conLimite(pin, (p) => equipoConPin(p, 'pin_lider'));
  if (eq && eq.error) return eq;
  return eq ? { ok: true, equipo: publicoEquipo(eq) } : { ok: false };
}
// Para acciones del secretario: devuelve el equipo o un error.
async function equipoPorPin(pin) {
  const eq = await conLimite(pin, (p) => equipoConPin(p, 'pin'));
  if (eq && eq.error) return eq;
  return eq || { error: 'PIN del equipo inválido. Vuelve a entrar.' };
}

// PIN de directiva: true/false sin contar intentos (uso interno).
async function pinDirectivaCorrecto(pin) {
  if (!formatoPin(pin)) return false;
  const r = (await sql`SELECT valor FROM config WHERE clave = 'pin_validador' LIMIT 1`)[0];
  if (!r) return false;
  const ok = formasPin(pin).includes(String(r.valor));
  if (ok && PIN_SECRET && String(r.valor) === String(pin))
    await sql`UPDATE config SET valor = ${cifrar(pin)} WHERE clave = 'pin_validador'`;
  return ok;
}
const esPinFabrica = (pin) => String(pin) === PIN_DIRECTIVA_FABRICA;
const verificarPinValidador = pinDirectivaCorrecto; // nombre usado por el resto del archivo

async function loginDirectiva(pin) {
  const ok = await conLimite(pin, async (p) => (await pinDirectivaCorrecto(p)) || null);
  if (ok && ok.error) return ok;
  return { ok: !!ok, debe_cambiar: !!ok && esPinFabrica(pin) };
}
async function exigirDirectiva(pin) {
  const ok = await conLimite(pin, async (p) => (await pinDirectivaCorrecto(p)) || null);
  if (ok && ok.error) return ok;
  if (!ok) return { error: 'PIN de directiva inválido. Vuelve a entrar.' };
  if (esPinFabrica(pin)) return { error: 'Primero cambia el PIN de directiva (el de fábrica es público).', debe_cambiar: true };
  return { ok: true };
}
async function cambiarPinDirectiva(b) {
  const ok = await conLimite(b.pin, async (p) => (await pinDirectivaCorrecto(p)) || null);
  if (ok && ok.error) return ok;
  if (!ok) return { error: 'El PIN actual no es correcto' };
  const nuevo = String(b.nuevo || '');
  if (!/^\d{6,8}$/.test(nuevo)) return { error: 'El nuevo PIN de directiva debe tener de 6 a 8 dígitos' };
  if (esPinFabrica(nuevo) || /^(\d)\1+$/.test(nuevo) || '0123456789'.includes(nuevo) || '9876543210'.includes(nuevo))
    return { error: 'Ese PIN es demasiado fácil de adivinar, elige otro' };
  if (await pinEnUso(nuevo)) return { error: 'Ese PIN ya lo usa un equipo o líder, elige otro' };
  await sql`UPDATE config SET valor = ${cifrar(nuevo)} WHERE clave = 'pin_validador'`;
  return { ok: true };
}

// Un PIN identifica a UNA persona/rol: no puede repetirse entre secretarios, líderes ni la directiva.
async function pinEnUso(pin) {
  pin = String(pin);
  if (await pinDirectivaCorrecto(pin)) return true;
  const [a, b] = dosFormas(pin);
  const r = await sql`SELECT 1 FROM equipos WHERE pin = ${a} OR pin = ${b} OR pin_lider = ${a} OR pin_lider = ${b} LIMIT 1`;
  return r.length > 0;
}

/* ===================== Escrituras ===================== */
// Cualquiera puede proponer un equipo desde la pantalla del secretario, pero
// queda INACTIVO (no sale en el ranking ni puede registrar) hasta que la
// directiva lo active.
async function crearEquipo(b) {
  if (!String(b.nombre || '').trim()) return { error: 'Ponle un nombre al equipo' };
  if (!formatoPin(b.pin)) return { error: 'El PIN debe tener de 4 a 8 dígitos' };
  if (await pinEnUso(b.pin)) return { error: 'Ese PIN ya está en uso, elige otro' };
  const id = uid('eq');
  const nombre = String(b.nombre).trim().slice(0, 40);
  const inicial = nombre.charAt(0).toUpperCase();
  const miembros = (Array.isArray(b.miembros) ? b.miembros : []).map(n => String(n || '').trim().slice(0, 60)).filter(Boolean).slice(0, CAPACIDAD_MAX);
  await sql`INSERT INTO equipos (id,nombre,inicial,color,color_text,pin,capacidad_max,activo,grito,versiculo,creado_secretario)
            VALUES (${id}, ${nombre}, ${inicial}, ${b.color || '#1A3A8F'}, NULL, ${cifrar(b.pin)}, ${CAPACIDAD_MAX}, FALSE, ${String(b.grito || '').slice(0, 80)}, ${String(b.versiculo || '').slice(0, 60)}, TRUE)`;
  for (const n of miembros) {
    await sql`INSERT INTO miembros (id,equipo_id,nombre,es_visita,veces_visita,fecha_union) VALUES (${uid('mb')}, ${id}, ${n}, FALSE, 0, ${todayISO()})`;
  }
  return { ok: true, id, pendiente_activacion: true };
}
async function actualizarEquipo(b) {
  const cur = (await sql`SELECT * FROM equipos WHERE id = ${b.id} LIMIT 1`)[0];
  if (!cur) return { error: 'equipo no encontrado' };
  const v = (k, d) => (b[k] != null ? b[k] : d);
  if (b.pin != null && !formatoPin(b.pin)) return { error: 'El PIN del secretario debe tener de 4 a 8 dígitos' };
  if (b.pin_lider != null && !formatoPin(b.pin_lider)) return { error: 'El código del líder debe tener de 4 a 8 dígitos' };
  if (b.pin != null && b.pin_lider != null && String(b.pin) === String(b.pin_lider)) return { error: 'El secretario y el líder necesitan códigos distintos' };
  if (b.pin != null && !formasPin(b.pin).includes(cur.pin || '') && await pinEnUso(b.pin))
    return { error: 'Ese PIN ya está en uso, elige otro' };
  if (b.pin_lider != null && !formasPin(b.pin_lider).includes(cur.pin_lider || '') && await pinEnUso(b.pin_lider))
    return { error: 'Ese código ya está en uso, elige otro' };
  await sql`UPDATE equipos SET
              nombre = ${v('nombre', cur.nombre)},
              color = ${v('color', cur.color)},
              grito = ${v('grito', cur.grito)},
              versiculo = ${v('versiculo', cur.versiculo)},
              pin = ${b.pin != null ? cifrar(b.pin) : cur.pin},
              pin_lider = ${b.pin_lider != null ? cifrar(b.pin_lider) : cur.pin_lider},
              lider_nombre = ${v('lider_nombre', cur.lider_nombre)},
              activo = ${b.activo != null ? !!b.activo : cur.activo}
            WHERE id = ${b.id}`;
  return { ok: true };
}

async function registrarSecretario(b) {
  const reto = await retoVigente();
  const id = uid('reg');
  // Quién estuvo, quién llegó a tiempo y quién cumplió el reto (base de los indicadores del líder).
  const lista = (x) => (Array.isArray(x) ? x.map(String) : []);
  const detalle = JSON.stringify({ presentes: lista(b.detalle && b.detalle.presentes), a_tiempo: lista(b.detalle && b.detalle.a_tiempo), reto: lista(b.detalle && b.detalle.reto), miembros: lista(b.detalle && b.detalle.miembros) });
  const logros = JSON.stringify((b.logros || []).map(l => ({ tipo: l.tipo, descripcion: l.descripcion || '', porcentaje: l.porcentaje, confirmado: false })));
  await sql`INSERT INTO registros
    (id,equipo_id,fecha,hora,estado,
     asis_presentes,asis_total,asis_validada,
     punt_a_tiempo,punt_total,punt_validada,
     reto_tipo,reto_cumplidos,reto_total,reto_cumplido,reto_validada,
     visita_nombre,visita_validada, logros, detalle)
    VALUES
    (${id}, ${b.equipo_id}, ${todayISO()}, ${nowHora()}, 'pendiente',
     ${b.presentes}, ${b.total}, FALSE,
     ${b.a_tiempo}, ${b.presentes}, FALSE,
     ${(reto && reto.tipo) || b.reto_tipo}, ${b.reto_cumplidos || 0}, ${b.total}, ${!!b.reto_cumplido}, FALSE,
     ${b.visita_nombre || ''}, FALSE, ${logros}::jsonb, ${detalle}::jsonb)`;
  return { ok: true, id };
}

async function getReg(id) { return (await sql`SELECT * FROM registros WHERE id = ${id} LIMIT 1`)[0]; }

async function validarPunto(b) {
  const r = await getReg(b.registro_id); if (!r) return { error: 'no encontrado' };
  const aj = b.valor_ajustado;
  if (b.criterio === 'asistencia') {
    const pr = aj != null ? aj : r.asis_presentes;
    await sql`UPDATE registros SET asis_presentes = ${pr}, asis_validada = TRUE, asis_puntos = ${pAsistencia(pr, r.asis_total)} WHERE id = ${r.id}`;
  } else if (b.criterio === 'puntualidad') {
    const a = aj != null ? aj : r.punt_a_tiempo;
    await sql`UPDATE registros SET punt_a_tiempo = ${a}, punt_validada = TRUE, punt_puntos = ${pPuntualidad(a, r.punt_total)} WHERE id = ${r.id}`;
  } else if (b.criterio === 'reto') {
    let pts;
    if (r.reto_tipo === 'grupal') { pts = r.reto_cumplido ? PUNTOS.reto : 0; await sql`UPDATE registros SET reto_validada = TRUE, reto_puntos = ${pts} WHERE id = ${r.id}`; }
    else { const c = aj != null ? aj : r.reto_cumplidos; pts = pRetoInd(c, r.reto_total); await sql`UPDATE registros SET reto_cumplidos = ${c}, reto_validada = TRUE, reto_puntos = ${pts} WHERE id = ${r.id}`; }
  } else if (b.criterio === 'visita') {
    const pts = await puntosVisitaAuto(r.visita_nombre, r.equipo_id);
    await sql`UPDATE registros SET visita_validada = TRUE, visita_puntos = ${pts} WHERE id = ${r.id}`;
  }
  return { ok: true };
}
async function deshacerPunto(b) {
  const map = { asistencia: ['asis_validada', 'asis_puntos'], puntualidad: ['punt_validada', 'punt_puntos'], reto: ['reto_validada', 'reto_puntos'], visita: ['visita_validada', 'visita_puntos'] };
  const c = map[b.criterio]; if (!c) return { error: 'criterio inválido' };
  if (b.criterio === 'asistencia') await sql`UPDATE registros SET asis_validada=FALSE, asis_puntos=NULL WHERE id=${b.registro_id}`;
  else if (b.criterio === 'puntualidad') await sql`UPDATE registros SET punt_validada=FALSE, punt_puntos=NULL WHERE id=${b.registro_id}`;
  else if (b.criterio === 'reto') await sql`UPDATE registros SET reto_validada=FALSE, reto_puntos=NULL WHERE id=${b.registro_id}`;
  else await sql`UPDATE registros SET visita_validada=FALSE, visita_puntos=NULL WHERE id=${b.registro_id}`;
  return { ok: true };
}
async function confirmarLogro(b) {
  const r = await getReg(b.registro_id); if (!r) return { error: 'no encontrado' };
  const logros = Array.isArray(r.logros) ? r.logros : [];
  const l = logros[b.indice]; if (!l) return { error: 'logro no encontrado' };
  if (b.porcentaje != null) l.porcentaje = b.porcentaje;
  l.confirmado = true; l.cumplido = b.cumplido !== false; l.puntos = l.cumplido ? pLogro(l) : 0;
  await sql`UPDATE registros SET logros = ${JSON.stringify(logros)}::jsonb WHERE id = ${r.id}`;
  return { ok: true };
}
async function deshacerLogro(b) {
  const r = await getReg(b.registro_id); if (!r) return { error: 'no encontrado' };
  const logros = Array.isArray(r.logros) ? r.logros : [];
  if (!logros[b.indice]) return { error: 'logro no encontrado' };
  logros[b.indice].confirmado = false; delete logros[b.indice].puntos; delete logros[b.indice].cumplido;
  await sql`UPDATE registros SET logros = ${JSON.stringify(logros)}::jsonb WHERE id = ${r.id}`;
  return { ok: true };
}

async function puntosVisitaAuto(nombre, equipoId) {
  if (!nombre) return 0;
  const m = (await sql`SELECT veces_visita FROM miembros WHERE equipo_id = ${equipoId} AND nombre = ${nombre} AND es_visita = TRUE LIMIT 1`)[0];
  const veces = m ? m.veces_visita : 0;
  return veces < 3 ? PUNTOS.visita : 0;
}
async function incrementarVisita(nombre, equipoId) {
  const m = (await sql`SELECT id,veces_visita FROM miembros WHERE equipo_id = ${equipoId} AND nombre = ${nombre} LIMIT 1`)[0];
  if (m) await sql`UPDATE miembros SET veces_visita = ${(m.veces_visita || 0) + 1}, es_visita = TRUE WHERE id = ${m.id}`;
  else await sql`INSERT INTO miembros (id,equipo_id,nombre,es_visita,veces_visita,fecha_union) VALUES (${uid('mb')}, ${equipoId}, ${nombre}, TRUE, 1, ${todayISO()})`;
}
async function decrementarVisita(nombre, equipoId) {
  const m = (await sql`SELECT id,veces_visita FROM miembros WHERE equipo_id = ${equipoId} AND nombre = ${nombre} LIMIT 1`)[0];
  if (m) await sql`UPDATE miembros SET veces_visita = ${Math.max(0, (m.veces_visita || 0) - 1)} WHERE id = ${m.id}`;
}

async function finalizarValidacion(id) {
  const r = await getReg(id); if (!r) return { error: 'no encontrado' };
  const logros = Array.isArray(r.logros) ? r.logros : [];
  const ok = r.asis_validada && r.punt_validada && r.reto_validada &&
             (r.visita_nombre ? r.visita_validada : true) && logros.every(l => l.confirmado);
  if (!ok) return { error: 'faltan criterios por confirmar' };
  const base = (r.asis_puntos || 0) + (r.punt_puntos || 0) + (r.reto_puntos || 0);
  const totalLogros = logros.reduce((s, l) => s + (Number(l.puntos) || 0), 0);
  const total = base + (r.visita_puntos || 0) + totalLogros;
  await sql`UPDATE registros SET estado='validado', total_puntos=${total}, validado_en=now() WHERE id=${r.id}`;
  if (r.visita_nombre && (r.visita_puntos || 0) > 0) await incrementarVisita(r.visita_nombre, r.equipo_id);

  const eqName = (await sql`SELECT nombre FROM equipos WHERE id = ${r.equipo_id} LIMIT 1`)[0]?.nombre || r.equipo_id;
  const baseConcepto = 'Registro semanal (asistencia, puntualidad, reto)';
  await sql`INSERT INTO historial (id,registro_id,equipo_id,equipo,concepto,puntos,aprobado_por,fecha,hora) VALUES (${uid('h')}, ${r.id}, ${r.equipo_id}, ${eqName}, ${baseConcepto}, ${base}, 'Directiva', ${todayISO()}, ${nowHora()})`;
  if (r.visita_nombre && (r.visita_puntos || 0) > 0)
    await sql`INSERT INTO historial (id,registro_id,equipo_id,equipo,concepto,puntos,aprobado_por,fecha,hora) VALUES (${uid('h')}, ${r.id}, ${r.equipo_id}, ${eqName}, ${'Visita: ' + r.visita_nombre}, ${r.visita_puntos}, 'Directiva', ${todayISO()}, ${nowHora()})`;
  for (const l of logros) {
    if (l.confirmado && (Number(l.puntos) || 0) > 0)
      await sql`INSERT INTO historial (id,registro_id,equipo_id,equipo,concepto,puntos,aprobado_por,fecha,hora) VALUES (${uid('h')}, ${r.id}, ${r.equipo_id}, ${eqName}, ${LOGRO_LABEL[l.tipo] || l.tipo}, ${l.puntos}, 'Directiva', ${todayISO()}, ${nowHora()})`;
  }
  return { ok: true, total_puntos_semana: total };
}

async function reabrirRegistro(id) {
  const r = await getReg(id); if (!r || r.estado !== 'validado') return { error: 'no se puede reabrir' };
  if (r.visita_nombre && (r.visita_puntos || 0) > 0) await decrementarVisita(r.visita_nombre, r.equipo_id);
  await sql`DELETE FROM historial WHERE registro_id = ${id}`;
  await sql`UPDATE registros SET estado='pendiente', total_puntos=NULL, validado_en=NULL WHERE id=${id}`;
  return { ok: true };
}

async function otorgarPuntoExtra(b) {
  const pts = b.tipo === 'actividad' ? pActividad(Number(b.porcentaje) || 0) : (PUNTOS_LOGRO[b.tipo] || 0);
  const desc = b.descripcion || LOGRO_LABEL[b.tipo];
  await sql`INSERT INTO puntos_extra (id,equipo_id,tipo,descripcion,puntos,fecha,otorgado_por) VALUES (${uid('ext')}, ${b.equipo_id}, ${b.tipo}, ${desc}, ${pts}, ${todayISO()}, ${b.otorgado_por || 'Directiva'})`;
  const eqName = (await sql`SELECT nombre FROM equipos WHERE id = ${b.equipo_id} LIMIT 1`)[0]?.nombre || b.equipo_id;
  const concepto = (LOGRO_LABEL[b.tipo] || b.tipo) + (b.descripcion ? ' · ' + b.descripcion : '');
  await sql`INSERT INTO historial (id,registro_id,equipo_id,equipo,concepto,puntos,aprobado_por,fecha,hora) VALUES (${uid('h')}, NULL, ${b.equipo_id}, ${eqName}, ${concepto}, ${pts}, ${b.otorgado_por || 'Directiva'}, ${todayISO()}, ${nowHora()})`;
  return { ok: true, puntos: pts };
}

async function crearReto(b) {
  await sql`UPDATE retos SET activo = FALSE WHERE activo = TRUE`;
  const id = uid('reto');
  await sql`INSERT INTO retos (id,descripcion,tipo,fecha,activo) VALUES (${id}, ${b.descripcion}, ${b.tipo}, ${todayISO()}, TRUE)`;
  return { ok: true, id };
}

async function enviarFeedback(b) {
  const rating = Math.round(Number(b.rating));
  if (!(rating >= 1 && rating <= 5)) return { error: 'Elige de 1 a 5 estrellas' };
  const comentario = String(b.comentario || '').trim().slice(0, 1000);
  await sql`INSERT INTO feedback (id,rating,comentario,fecha) VALUES (${uid('fb')}, ${rating}, ${comentario}, ${todayISO()})`;
  return { ok: true };
}

/* ===================== Seguimiento del líder (privado) =====================
   Visitas, contactos y necesidades por integrante, y las actividades internas del
   equipo (oración diaria en grupo y estudio/actividad de crecimiento semanal).
   NO forma parte del snapshot público: solo se lee con el código del líder
   (su grupo) o el PIN de directiva. */
const TIPOS_INTERACCION = ['visita', 'contacto', 'necesidad'];
let interaccionesLista = false;
async function ensureInteracciones() {
  if (interaccionesLista) return;
  await sql`CREATE TABLE IF NOT EXISTS interacciones (
    id TEXT PRIMARY KEY, equipo_id TEXT, miembro TEXT, tipo TEXT,
    nota TEXT, ayuda TEXT, estado TEXT, fecha DATE, lider TEXT,
    atendida_en DATE, creado TIMESTAMPTZ DEFAULT now())`;
  await sql`CREATE TABLE IF NOT EXISTS actividades_equipo (
    id TEXT PRIMARY KEY, equipo_id TEXT, tipo TEXT, subtipo TEXT, descripcion TEXT,
    fecha DATE, participantes JSONB DEFAULT '[]'::jsonb, creado TIMESTAMPTZ DEFAULT now())`;
  await sql`ALTER TABLE equipos ADD COLUMN IF NOT EXISTS hora_oracion TEXT`;
  interaccionesLista = true;
}
function mapInteraccion(r) {
  const f = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : d);
  return { id: r.id, equipo_id: r.equipo_id, miembro: r.miembro, tipo: r.tipo, nota: r.nota || '', ayuda: r.ayuda || '',
           estado: r.estado || '', fecha: f(r.fecha), lider: r.lider || '', atendida_en: f(r.atendida_en) };
}
function mapActividad(r) {
  return { id: r.id, equipo_id: r.equipo_id, tipo: r.tipo, subtipo: r.subtipo || '', descripcion: r.descripcion || '',
           fecha: r.fecha instanceof Date ? r.fecha.toISOString().slice(0, 10) : r.fecha,
           participantes: Array.isArray(r.participantes) ? r.participantes : [] };
}
async function equipoDeLider(pin) {
  if (!pin) return null;
  await ensureInteracciones();
  const eq = await conLimite(pin, (p) => equipoConPin(p, 'pin_lider'));
  return eq && !eq.error ? eq : null;
}
async function interaccionesLider(pin) {
  const eq = await equipoDeLider(pin); if (!eq) return { error: 'código de líder inválido' };
  await ensureInteracciones();
  const [r, a] = await Promise.all([
    sql`SELECT * FROM interacciones WHERE equipo_id = ${eq.id} ORDER BY fecha DESC, creado DESC`,
    sql`SELECT * FROM actividades_equipo WHERE equipo_id = ${eq.id} ORDER BY fecha DESC, creado DESC`
  ]);
  return { ok: true, interacciones: r.map(mapInteraccion), actividades: a.map(mapActividad), hora_oracion: eq.hora_oracion || '' };
}
async function interaccionesDirectiva(pin) {
  if (!(await verificarPinValidador(pin))) return { error: 'PIN de directiva inválido' };
  await ensureInteracciones();
  const [r, a, h] = await Promise.all([
    sql`SELECT * FROM interacciones ORDER BY fecha DESC, creado DESC`,
    sql`SELECT * FROM actividades_equipo ORDER BY fecha DESC, creado DESC`,
    sql`SELECT id, hora_oracion FROM equipos`
  ]);
  const horas = {}; h.forEach(e => { if (e.hora_oracion) horas[e.id] = e.hora_oracion; });
  return { ok: true, interacciones: r.map(mapInteraccion), actividades: a.map(mapActividad), horas_oracion: horas };
}
async function registrarInteraccion(b) {
  const eq = await equipoDeLider(b.pin); if (!eq) return { error: 'código de líder inválido' };
  if (!TIPOS_INTERACCION.includes(b.tipo)) return { error: 'tipo de seguimiento inválido' };
  const esMiembro = await sql`SELECT 1 FROM miembros WHERE equipo_id = ${eq.id} AND nombre = ${b.miembro} LIMIT 1`;
  if (!esMiembro.length) return { error: 'esa persona no es parte de tu grupo' };
  if (b.tipo === 'necesidad' && !String(b.nota || '').trim()) return { error: 'describe la necesidad' };
  const fecha = /^\d{4}-\d{2}-\d{2}$/.test(b.fecha || '') ? b.fecha : todayISO();
  await ensureInteracciones();
  await sql`INSERT INTO interacciones (id,equipo_id,miembro,tipo,nota,ayuda,estado,fecha,lider)
            VALUES (${uid('int')}, ${eq.id}, ${b.miembro}, ${b.tipo}, ${String(b.nota || '').trim()}, ${String(b.ayuda || '').trim()},
                    ${b.tipo === 'necesidad' ? 'abierta' : ''}, ${fecha}, ${eq.lider_nombre || 'Líder'})`;
  return interaccionesLider(b.pin);
}
// Marcar una necesidad como atendida (o reabrirla). Puede hacerlo el líder del grupo o la directiva.
async function actualizarInteraccion(b) {
  await ensureInteracciones();
  const it = (await sql`SELECT * FROM interacciones WHERE id = ${b.id} LIMIT 1`)[0];
  if (!it) return { error: 'registro no encontrado' };
  const eq = await equipoDeLider(b.pin);
  const esDirectiva = !eq && !!(await exigirDirectiva(b.pin)).ok;
  if (!esDirectiva && !(eq && eq.id === it.equipo_id)) return { error: 'sin permiso' };
  const estado = b.estado === 'atendida' ? 'atendida' : 'abierta';
  await sql`UPDATE interacciones SET estado = ${estado}, atendida_en = ${estado === 'atendida' ? todayISO() : null} WHERE id = ${it.id}`;
  return esDirectiva ? interaccionesDirectiva(b.pin) : interaccionesLider(b.pin);
}

// Oración diaria (una por día: volver a registrarla el mismo día la reemplaza)
// o estudio/actividad de crecimiento (pueden ser varias por semana).
async function registrarActividad(b) {
  const eq = await equipoDeLider(b.pin); if (!eq) return { error: 'código de líder inválido' };
  if (!['oracion', 'crecimiento'].includes(b.tipo)) return { error: 'tipo de actividad inválido' };
  const subtipo = b.tipo === 'crecimiento' ? (b.subtipo === 'estudio' ? 'estudio' : 'actividad') : '';
  if (b.tipo === 'crecimiento' && !String(b.descripcion || '').trim()) return { error: 'describe la actividad' };
  const nombres = (await sql`SELECT nombre FROM miembros WHERE equipo_id = ${eq.id}`).map(m => m.nombre);
  const participantes = (Array.isArray(b.participantes) ? b.participantes : []).filter(n => nombres.includes(n));
  const fecha = /^\d{4}-\d{2}-\d{2}$/.test(b.fecha || '') ? b.fecha : todayISO();
  if (b.tipo === 'oracion') await sql`DELETE FROM actividades_equipo WHERE equipo_id = ${eq.id} AND tipo = 'oracion' AND fecha = ${fecha}`;
  await sql`INSERT INTO actividades_equipo (id,equipo_id,tipo,subtipo,descripcion,fecha,participantes)
            VALUES (${uid('act')}, ${eq.id}, ${b.tipo}, ${subtipo}, ${String(b.descripcion || '').trim()}, ${fecha}, ${JSON.stringify(participantes)}::jsonb)`;
  return interaccionesLider(b.pin);
}
async function eliminarActividad(b) {
  const eq = await equipoDeLider(b.pin); if (!eq) return { error: 'código de líder inválido' };
  await sql`DELETE FROM actividades_equipo WHERE id = ${b.id} AND equipo_id = ${eq.id}`;
  return interaccionesLider(b.pin);
}
async function fijarHoraOracion(b) {
  const eq = await equipoDeLider(b.pin); if (!eq) return { error: 'código de líder inválido' };
  const hora = /^\d{2}:\d{2}$/.test(b.hora || '') ? b.hora : '';
  await sql`UPDATE equipos SET hora_oracion = ${hora} WHERE id = ${eq.id}`;
  return interaccionesLider(b.pin);
}
