#!/usr/bin/env node
/**
 * Cliente de la API de FirmaWeb para la Skill de Claude Code. Sin dependencias (Node ≥ 20).
 *
 * Toda acción que envía correos, descuenta firmas o firma por alguien primero muestra un resumen y
 * no hace nada: solo actúa si se repite con --confirmar. Las credenciales se leen de un archivo
 * (~/.config/firmaweb/credenciales, permisos 600) que escribe `configurar`; nunca se imprimen.
 *
 *   node firmaweb.mjs configurar                          (lo corre la persona, en su terminal)
 *   node firmaweb.mjs saldo
 *   node firmaweb.mjs enviar --nombre "Contrato" --pdf a.pdf --firmante "Nombres|Paterno|Materno|RUT|correo" [--confirmar]
 *   node firmaweb.mjs estado [--proceso ID]
 *   node firmaweb.mjs descargar (--documento ID | --proceso ID) [--salida carpeta]
 *   node firmaweb.mjs lote --archivo lote.json [--confirmar]
 *   node firmaweb.mjs lote-ver --lote ID
 *   node firmaweb.mjs registrados
 *   node firmaweb.mjs pendientes --rut RUT [--lote ID]
 *   node firmaweb.mjs firmar --rut RUT [--lote ID] [--codigo 123456 --confirmar]
 */
import { createHash } from 'node:crypto';
import { appendFile, chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

const DIR = process.env.FIRMAWEB_DIR ?? join(homedir(), '.config', 'firmaweb');
const CREDENCIALES = process.env.FIRMAWEB_CREDENCIALES ?? join(DIR, 'credenciales');
const REGISTRO = join(DIR, 'envios.jsonl');
const TOKEN = join(DIR, 'token.json');
const URL_POR_DEFECTO = 'https://escritorio.firmaweb.app';
/** La plataforma anterior de FirmaWeb: la Skill no le envía nada. */
const PROHIBIDOS = ['sistema.firmaweb.app', 'testing.firmaweb.app'];
const MAX_PDF = 10 * 1024 * 1024;
/** Topes de FirmaWeb para un lote. */
const MAX_PERSONAS = 1000, MAX_POR_SOLICITUD = 200, MAX_DOCS_PERSONA = 30;
/** Tope de una solicitud a /lotes, con margen bajo los 30 MB que acepta FirmaWeb (el Base64 ocupa un tercio más). */
const MAX_SOLICITUD = 26 * 1024 * 1024;

class Falla extends Error {}
const salir = (mensaje) => { throw new Falla(mensaje); };

// ---------- datos ----------

/** RUT chileno con dígito verificador (módulo 11). Acepta puntos y guion. */
function rutValido(rut) {
  const m = /^(\d{1,8})-?([\dK])$/.exec(String(rut).replace(/[.\s]/g, '').toUpperCase());
  if (!m) return false;
  let suma = 0, factor = 2;
  for (const d of [...m[1]].reverse()) { suma += Number(d) * factor; factor = factor === 7 ? 2 : factor + 1; }
  const dv = 11 - (suma % 11);
  return (dv === 11 ? '0' : dv === 10 ? 'K' : String(dv)) === m[2];
}
const normalizarRut = (rut) => String(rut).replace(/[.\s]/g, '').toUpperCase().replace(/^(\d+)-?([\dK])$/, '$1-$2');
const correoValido = (c) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(c));

/** "Nombres|Paterno|Materno|RUT|correo" (el materno puede ir vacío). */
function leerFirmante(texto) {
  const partes = String(texto).split('|').map((s) => s.trim());
  if (partes.length !== 5) salir(`Firmante mal escrito: "${texto}". Formato: "Nombres|Paterno|Materno|RUT|correo" (materno puede ir vacío).`);
  const [nombres, apellidoPaterno, apellidoMaterno, rut, email] = partes;
  if (!nombres || !apellidoPaterno) salir(`Al firmante "${texto}" le faltan nombres o apellido paterno.`);
  if (!rutValido(rut)) salir(`RUT no válido: ${rut} (${nombres} ${apellidoPaterno}).`);
  if (!correoValido(email)) salir(`Correo no válido: ${email} (${nombres} ${apellidoPaterno}).`);
  return { nombres, apellidoPaterno, apellidoMaterno: apellidoMaterno || null, rut: normalizarRut(rut), email };
}

async function leerPdf(ruta) {
  const contenido = await readFile(ruta).catch(() => salir(`No encuentro el archivo: ${ruta}`));
  if (contenido.subarray(0, 5).toString('latin1') !== '%PDF-') salir(`No es un PDF: ${ruta}`);
  if (contenido.length > MAX_PDF) salir(`Pesa más de 10 MB: ${ruta}`);
  return { nombre: basename(ruta), contenido };
}

const kb = (n) => (n < 1024 * 1024 ? `${Math.ceil(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
const nombreCompleto = (f) => [f.nombres, f.apellidoPaterno, f.apellidoMaterno].filter(Boolean).join(' ');

// ---------- conexión ----------

async function credenciales() {
  const archivo = await readFile(CREDENCIALES, 'utf8').catch(() => '');
  const valores = Object.fromEntries(archivo.split('\n').map((l) => /^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(l)).filter(Boolean).map((m) => [m[1], m[2]]));
  const usuario = process.env.FIRMAWEB_APIUSER ?? valores.APIUSER;
  const clave = process.env.FIRMAWEB_APIKEY ?? valores.APIKEY;
  const url = (process.env.FIRMAWEB_URL ?? valores.FIRMAWEB_URL ?? URL_POR_DEFECTO).replace(/\/+$/, '');
  if (!usuario || !clave) salir(`Faltan las credenciales de API. Pídele a la persona que corra en su terminal:\n  node "${process.argv[1]}" configurar`);
  return { usuario, clave, url: urlPermitida(url) };
}

function urlPermitida(url) {
  let u;
  try { u = new URL(url); } catch { salir(`FIRMAWEB_URL no es una dirección: ${url}`); }
  if (PROHIBIDOS.includes(u.hostname)) salir(`${u.hostname} es la plataforma anterior de FirmaWeb: la Skill no le envía nada. Usa ${URL_POR_DEFECTO}.`);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !local) salir('FIRMAWEB_URL debe usar https.');
  return u.origin;
}

class Api {
  constructor({ usuario, clave, url }) { this.url = url; this.usuario = usuario; this.clave = clave; this.token = null; }

  /**
   * FirmaWeb da 5 tokens por minuto y cada uno dura 15: se guarda (600) y se reutiliza entre comandos,
   * que la Skill corre uno tras otro.
   */
  async autenticar(nuevo = false) {
    const guardado = await readFile(TOKEN, 'utf8').then(JSON.parse).catch(() => null);
    if (!nuevo && guardado?.url === this.url && guardado.usuario === this.usuario && guardado.expira - Date.now() / 1000 > 60) {
      this.token = guardado.token;
      return;
    }
    const credencial = Buffer.from(`${this.usuario}:${this.clave}`).toString('base64');
    const r = await fetch(`${this.url}/apifw/v1/token`, { method: 'POST', headers: { Authorization: `Bearer ${credencial}` } })
      .catch((e) => salir(`No pude conectarme con ${this.url}: ${e.cause?.code ?? e.message}`));
    const j = await r.json().catch(() => ({}));
    if (r.status === 429) salir('Demasiados intentos de ingreso: espera unos minutos.');
    if (j.Estado !== 1 || !j.Token) salir(r.status === 423 ? 'La clave de API está bloqueada: revísala en la consola (Administrar → Clave de API).'
      : 'FirmaWeb rechazó las credenciales de API. Revisa APIUSER y APIKEY (Administrar → Clave de API).');
    this.token = j.Token;
    await mkdir(DIR, { recursive: true, mode: 0o700 });
    await writeFile(TOKEN, JSON.stringify({ url: this.url, usuario: this.usuario, token: j.Token, expira: j.Expira_en }), { mode: 0o600 });
  }

  async pedir(metodo, ruta, cuerpo, reintento = false) {
    if (!this.token) await this.autenticar();
    const r = await fetch(`${this.url}${ruta}`, {
      method: metodo,
      headers: { Authorization: `Bearer ${this.token}`, ...(cuerpo === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo),
    }).catch((e) => salir(`No pude conectarme con ${this.url}: ${e.cause?.code ?? e.message}`));
    // Token guardado que FirmaWeb ya no acepta (revocado o vencido antes de tiempo): uno nuevo, una vez.
    if (r.status === 401 && !reintento) {
      await r.body?.cancel();
      await this.autenticar(true);
      return this.pedir(metodo, ruta, cuerpo, true);
    }
    return r;
  }

  /** /apifw/v1 responde HTTP 200 con `Estado ≠ 1` en casi todo error de negocio. */
  async v1(ruta, cuerpo = {}) {
    const r = await this.pedir('POST', `/apifw/v1${ruta}`, cuerpo);
    const j = await r.json().catch(() => salir(`Respuesta inesperada de ${ruta} (HTTP ${r.status}).`));
    if (j.Estado !== 1) salir(`${ruta}: ${j.Mensaje ?? j.error ?? `HTTP ${r.status}`}`);
    return j;
  }

  /** /apifw/v2: errores con su código HTTP y `{ error, mensaje }`. */
  async v2(metodo, ruta, cuerpo, aceptados = []) {
    const r = await this.pedir(metodo, `/apifw/v2${ruta}`, cuerpo);
    if (r.status === 204) return { status: 204, j: null };
    const j = await r.json().catch(() => ({}));
    if (r.ok || aceptados.includes(r.status)) return { status: r.status, j };
    const filas = Array.isArray(j.filas) ? '\n' + j.filas.map((f) => `  fila ${f.fila}${f.referencia ? ` (${f.referencia})` : ''}: ${f.error}`).join('\n') : '';
    salir(`${j.mensaje ?? `HTTP ${r.status}`}${filas}`);
  }

  async saldo() { return (await this.v2('GET', '/saldo')).j.fes; }
}

async function registrar(envio) {
  await mkdir(DIR, { recursive: true, mode: 0o700 });
  await appendFile(REGISTRO, JSON.stringify(envio) + '\n', { mode: 0o600 });
}
async function envios(url) {
  const texto = await readFile(REGISTRO, 'utf8').catch(() => '');
  return texto.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.url === url);
}

// ---------- comandos ----------

async function configurar() {
  if (!process.stdin.isTTY) salir('`configurar` se corre en una terminal: la clave no debe pasar por el chat.');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const preguntar = (p) => new Promise((ok) => rl.question(p, ok));
  console.log('Credenciales de la API de FirmaWeb (consola → Administrar → Clave de API).');
  const url = (await preguntar(`Dirección [${URL_POR_DEFECTO}]: `)).trim() || URL_POR_DEFECTO;
  urlPermitida(url);
  const usuario = (await preguntar('APIUSER: ')).trim();
  // La clave no se muestra mientras se escribe.
  const escribir = rl._writeToOutput;
  rl._writeToOutput = (s) => { if (s.includes('APIKEY')) escribir.call(rl, s); };
  const clave = (await preguntar('APIKEY (no se ve al escribir): ')).trim();
  rl._writeToOutput = escribir;
  rl.close();
  console.log();
  if (!usuario || !clave) salir('Faltó APIUSER o APIKEY: no guardé nada.');
  const api = new Api({ usuario, clave, url: urlPermitida(url) });
  await api.autenticar();
  await mkdir(DIR, { recursive: true, mode: 0o700 });
  await writeFile(CREDENCIALES, `FIRMAWEB_URL=${url}\nAPIUSER=${usuario}\nAPIKEY=${clave}\n`, { mode: 0o600 });
  await chmod(CREDENCIALES, 0o600);
  console.log(`Listo: credenciales válidas, guardadas en ${CREDENCIALES} (solo tú puedes leerlas). Firmas disponibles: ${await api.saldo()}.`);
}

async function enviar(api, a) {
  if (!a.nombre) salir('Falta --nombre (el nombre del proceso, lo ven los firmantes).');
  if (!a.pdf?.length) salir('Falta al menos un --pdf.');
  if (!a.firmante?.length) salir('Falta al menos un --firmante.');
  const documentos = [];
  for (const ruta of a.pdf) documentos.push(await leerPdf(ruta));
  const firmantes = a.firmante.map(leerFirmante);
  const ruts = new Set(firmantes.map((f) => f.rut));
  if (ruts.size !== firmantes.length) salir('Hay un RUT repetido entre los firmantes.');
  const horas = a.horas === undefined ? null : Number(a.horas);
  if (horas !== null && !(Number.isInteger(horas) && horas > 0)) salir('--horas debe ser un número entero de horas.');

  const costo = firmantes.length * documentos.length;
  const saldo = await api.saldo();
  console.log(`Proceso: ${a.nombre}`);
  console.log(`Documentos (${documentos.length}): ${documentos.map((d) => `${d.nombre} (${kb(d.contenido.length)})`).join(', ')}`);
  console.log('Firmantes, en el orden en que firman:');
  firmantes.forEach((f, i) => console.log(`  ${i + 1}. ${nombreCompleto(f)} · ${f.rut} · ${f.email}`));
  console.log(`Aviso: ${a['sin-correo'] ? 'sin correo (se entregan los enlaces aquí)' : 'FirmaWeb le envía el correo a cada firmante cuando le toca'}`);
  if (horas) console.log(`Plazo de cada enlace: ${horas} horas`);
  console.log(`Costo: ${costo} firma(s) · disponibles: ${saldo}`);
  if (costo > saldo) salir(`No alcanzan las firmas: faltan ${costo - saldo}. No se envió nada.`);
  if (!a.confirmar) { console.log('\nREVISIÓN: no se envió nada. Para enviar, repite el mismo comando con --confirmar.'); return; }

  const p = await api.v1('/crear_proceso', { nombre: a.nombre, notificar: a['sin-correo'] ? 2 : 1, hojaFinal: 1 });
  const base = { idProceso: p.IdProceso, idGrupo: p.IdGrupo };
  const docs = [];
  for (const d of documentos) {
    const r = await api.v1('/agregar_documento', { ...base, nombre: d.nombre, documento: d.contenido.toString('base64') });
    docs.push({ idDocumento: r.IdDocumento, nombre: d.nombre });
  }
  // Después de los documentos: cada firmante queda asociado a los documentos que ya tiene el proceso.
  for (const f of firmantes) {
    await api.v1('/agregar_firmante', { ...base, nombre: f.nombres, apellidoPaterno: f.apellidoPaterno, apellidoMaterno: f.apellidoMaterno, rut: f.rut, email: f.email });
  }
  const i = await api.v1('/iniciar_proceso', {
    idProceso: p.IdProceso,
    urlCorrecto: process.env.FIRMAWEB_URL_CORRECTO ?? 'https://www.firmaweb.app',
    urlCancelado: process.env.FIRMAWEB_URL_CANCELADO ?? 'https://www.firmaweb.app',
    // v1 exige urlNotifica. Sin una propia, los avisos van a una página de FirmaWeb que no los recibe y se abandonan.
    urlNotifica: process.env.FIRMAWEB_URL_AVISOS ?? `${api.url}/ayuda`,
    ...(horas ? { horasCaduca: horas } : {}),
  });
  await registrar({ fecha: new Date().toISOString(), url: api.url, idProceso: p.IdProceso, nombre: a.nombre, costo, documentos: docs,
    firmantes: firmantes.map((f) => ({ nombre: nombreCompleto(f), rut: f.rut, email: f.email })) });
  console.log(`\nENVIADO. Proceso ${p.IdProceso} · documentos ${docs.map((d) => d.idDocumento).join(', ')} · ${costo} firma(s) descontada(s).`);
  if (a['sin-correo']) {
    // Llega un enlace por documento, pero cualquiera de ellos firma todos los del firmante: basta uno por persona.
    // Cada uno sirve recién cuando le toca a esa persona (firmaron los anteriores).
    const vistos = new Set();
    console.log('Enlaces de firma (mándalos tú; cada uno sirve cuando le toca a esa persona):');
    for (const f of i.Firmantes ?? []) if (!vistos.has(f.Email)) { vistos.add(f.Email); console.log(`  ${f.Email}: ${f.Url}`); }
  }
  else console.log(`El correo le llega primero a ${firmantes[0].email}; los demás lo reciben cuando les toca.`);
}

/** Estado de un documento: el PDF firmado solo existe cuando firmaron todos. */
async function estadoDocumento(api, id) {
  const r = await api.pedir('GET', `/apifw/v2/documentos/${id}`);
  await r.body?.cancel();
  return r.status === 200 ? 'firmado' : r.status === 409 ? 'faltan firmas' : r.status === 404 ? 'no existe' : `HTTP ${r.status}`;
}

async function estado(api, a) {
  let lista = await envios(api.url);
  if (a.proceso) lista = lista.filter((e) => String(e.idProceso) === String(a.proceso));
  else lista = lista.slice(-10);
  if (!lista.length) salir(a.proceso ? `No tengo registrado el proceso ${a.proceso} en este equipo. Si conoces el número de documento, usa --documento con "descargar".`
    : 'No hay envíos registrados desde este equipo.');
  for (const e of lista) {
    const estados = [];
    for (const d of e.documentos) estados.push(await estadoDocumento(api, d.idDocumento));
    const completo = estados.every((s) => s === 'firmado');
    console.log(`Proceso ${e.idProceso} · ${e.nombre} · enviado ${e.fecha.slice(0, 10)} · ${completo ? 'COMPLETO' : 'en firma (o vencido)'}`);
    e.documentos.forEach((d, i) => console.log(`  doc ${d.idDocumento} ${d.nombre}: ${estados[i]}`));
    console.log(`  firmantes: ${e.firmantes.map((f) => f.nombre).join(' → ')}`);
  }
}

async function descargarUno(api, id, carpeta) {
  const r = await api.pedir('GET', `/apifw/v2/documentos/${id}`);
  if (r.status !== 200) {
    const j = await r.json().catch(() => ({}));
    salir(`Documento ${id}: ${j.mensaje ?? `HTTP ${r.status}`}`);
  }
  const m = /filename\*=UTF-8''([^;]+)/i.exec(r.headers.get('content-disposition') ?? '');
  const nombre = (m ? decodeURIComponent(m[1]) : `documento-${id}.pdf`).replace(/[/\\]/g, '_').replace(/\.pdf$/i, '') + ' (firmado).pdf';
  const destino = join(carpeta, nombre);
  await mkdir(carpeta, { recursive: true });
  await writeFile(destino, Buffer.from(await r.arrayBuffer()));
  console.log(`Descargado: ${destino}`);
}

async function descargar(api, a) {
  const carpeta = resolve(a.salida ?? '.');
  if (a.documento) return descargarUno(api, a.documento, carpeta);
  if (!a.proceso) salir('Indica --documento ID o --proceso ID.');
  const e = (await envios(api.url)).find((x) => String(x.idProceso) === String(a.proceso));
  if (!e) salir(`No tengo registrado el proceso ${a.proceso} en este equipo: descarga cada documento con --documento.`);
  for (const d of e.documentos) await descargarUno(api, d.idDocumento, carpeta);
}

/**
 * Lote (firma masiva, /apifw/v2/lotes) desde un JSON con rutas a los PDF en vez de Base64:
 * { "nombre", "referencia"?, "firmantesComunes"?: [RUT], "personas": [{ "referencia"?, "nombres", "apellidoPaterno",
 *   "apellidoMaterno"?, "rut", "email", "documentos": [{ "pdf": "ruta.pdf", "nombre"? }] }] }
 */
async function lote(api, a) {
  if (!a.archivo) salir('Falta --archivo lote.json.');
  const ruta = resolve(a.archivo);
  let l;
  try { l = JSON.parse(await readFile(ruta, 'utf8')); } catch (e) { salir(`No pude leer ${a.archivo} como JSON: ${e.message}`); }
  if (!l.nombre) salir('El lote necesita "nombre".');
  if (!Array.isArray(l.personas) || !l.personas.length) salir('El lote necesita "personas" (al menos una).');
  if (l.personas.length > MAX_PERSONAS) salir(`Un lote admite hasta ${MAX_PERSONAS} personas: divídelo en varios.`);
  const comunes = (l.firmantesComunes ?? []).map(normalizarRut);
  const errores = [];
  const personas = [];
  const vistos = new Set();
  for (const [i, p] of l.personas.entries()) {
    const fila = `persona ${i + 1}${p.referencia ? ` (${p.referencia})` : ''}`;
    if (!p.nombres || !p.apellidoPaterno) errores.push(`${fila}: faltan nombres o apellidoPaterno`);
    if (!rutValido(p.rut)) errores.push(`${fila}: RUT no válido (${p.rut})`);
    else if (vistos.has(normalizarRut(p.rut))) errores.push(`${fila}: RUT repetido; junta sus documentos en una sola persona`);
    else if (comunes.includes(normalizarRut(p.rut))) errores.push(`${fila}: es también firmante común`);
    vistos.add(normalizarRut(p.rut));
    if (!correoValido(p.email)) errores.push(`${fila}: correo no válido (${p.email})`);
    if (!Array.isArray(p.documentos) || !p.documentos.length) { errores.push(`${fila}: sin documentos`); continue; }
    if (p.documentos.length > MAX_DOCS_PERSONA) errores.push(`${fila}: más de ${MAX_DOCS_PERSONA} documentos`);
    const documentos = [];
    for (const d of p.documentos) {
      try {
        const pdf = await leerPdf(resolve(dirname(ruta), d.pdf));
        documentos.push({ nombre: d.nombre ?? pdf.nombre, pdf: pdf.contenido.toString('base64') });
      } catch (e) { errores.push(`${fila}: ${e.message}`); }
    }
    personas.push({ referencia: p.referencia, nombres: p.nombres, apellidoPaterno: p.apellidoPaterno, apellidoMaterno: p.apellidoMaterno,
      rut: normalizarRut(p.rut), email: p.email, documentos });
  }
  if (errores.length) salir(`No se envió nada: hay ${errores.length} error(es) por corregir.\n  ${errores.join('\n  ')}`);

  // Los documentos de una persona viajan juntos: si no caben en una solicitud, no hay cómo subirla.
  const pesada = personas.find((p) => Buffer.byteLength(JSON.stringify({ personas: [p] })) > MAX_SOLICITUD);
  if (pesada) salir(`No se envió nada: los documentos de ${nombreCompleto(pesada)} pesan demasiado juntos (máximo ~19 MB por persona). Divídelos en dos lotes.`);
  const documentos = personas.reduce((t, p) => t + p.documentos.length, 0);
  const costo = documentos * (1 + comunes.length);
  // Sin referencia, una derivada del contenido: repetir el mismo lote nunca lo crea ni lo cobra dos veces.
  const referencia = l.referencia ?? `claude-${createHash('sha256').update(JSON.stringify([l.nombre, comunes, personas])).digest('hex').slice(0, 16)}`;
  const saldo = await api.saldo();
  console.log(`Lote: ${l.nombre} · referencia ${referencia}`);
  console.log(`${personas.length} persona(s), ${documentos} documento(s)${comunes.length ? `, firmante(s) común(es): ${comunes.join(', ')}` : ''}`);
  personas.slice(0, 5).forEach((p) => console.log(`  ${nombreCompleto(p)} · ${p.rut} · ${p.email} · ${p.documentos.map((d) => d.nombre).join(', ')}`));
  if (personas.length > 5) console.log(`  … y ${personas.length - 5} más`);
  console.log(`Costo: ${costo} firma(s) · disponibles: ${saldo}`);
  if (costo > saldo) salir(`No alcanzan las firmas: faltan ${costo - saldo}. No se envió nada.`);
  if (!a.confirmar) { console.log('\nREVISIÓN: no se envió nada. Para enviar, repite el mismo comando con --confirmar.'); return; }

  const cabecera = { nombre: l.nombre, referencia, ...(comunes.length ? { firmantesComunes: comunes } : {}) };
  const tamano = (x) => Buffer.byteLength(JSON.stringify(x));
  let r;
  if (personas.length <= MAX_POR_SOLICITUD && tamano({ ...cabecera, personas }) <= MAX_SOLICITUD) {
    r = (await api.v2('POST', '/lotes', { ...cabecera, enviar: true, personas })).j;
  } else {
    // Muy grande para una solicitud: borrador, personas por tandas (hasta 200 y 26 MB cada una) y luego enviar.
    r = (await api.v2('POST', '/lotes', cabecera)).j;
    if (r.estado === 'borrador') {
      const ya = new Set((r.personas ?? []).map((p) => normalizarRut(p.rut)));
      let tanda = [];
      const subir = async () => { if (tanda.length) await api.v2('POST', `/lotes/${r.idLote}/personas`, { personas: tanda }); tanda = []; };
      for (const p of personas.filter((x) => !ya.has(x.rut))) {
        if (tanda.length && (tanda.length >= MAX_POR_SOLICITUD || tamano({ personas: [...tanda, p] }) > MAX_SOLICITUD)) await subir();
        tanda.push(p);
      }
      await subir();
      r = (await api.v2('POST', `/lotes/${r.idLote}/enviar`)).j;
    }
  }
  if (r.repetido && r.estado !== 'borrador') console.log(`\nEse lote ya existía (misma referencia): no se creó ni cobró otro.`);
  console.log(`\nLote ${r.idLote} · ${r.estado} · ${r.resumen.personas} persona(s), ${r.resumen.documentos} documento(s).`);
  console.log(`Consulta el avance con: lote-ver --lote ${r.idLote}`);
}

async function loteVer(api, a) {
  if (!a.lote) salir('Falta --lote ID.');
  const { j } = await api.v2('GET', `/lotes/${a.lote}`);
  const s = j.resumen;
  console.log(`Lote ${j.idLote} · ${j.nombre} · ${j.estado}`);
  console.log(`Personas ${s.personas} · en firma ${s.enFirma} (esperan a la persona ${s.faltaPersona ?? '-'}, al firmante común ${s.faltaFirmanteComun ?? '-'}) · completados ${s.completados} · anulados ${s.anulados}`);
  for (const p of j.personas ?? []) {
    const firmaron = p.firmantes.filter((f) => f.firmo).length;
    console.log(`  ${p.nombre} · ${p.rut} · ${p.estado} · firmaron ${firmaron}/${p.firmantes.length} · docs ${p.documentos.map((d) => d.idDocumento).join(', ')}`);
  }
}

async function registrados(api) {
  const { j } = await api.v2('GET', '/firmantes_registrados');
  if (!j.firmantes.length) return console.log('La cuenta no tiene firmantes registrados (consola → Administrar → Firmantes registrados).');
  for (const f of j.firmantes) console.log(`${f.nombre} · ${f.rut} · ${f.email}`);
}

async function pendientesDe(api, rut, idLote) {
  if (!rut) salir('Falta --rut del firmante registrado.');
  const q = new URLSearchParams({ rutFirmante: rut, ...(idLote ? { idLote } : {}) });
  return (await api.v2('GET', `/firmas_pendientes?${q}`)).j;
}

async function pendientes(api, a) {
  const j = await pendientesDe(api, a.rut, a.lote);
  console.log(`${j.firmante.nombre} (${j.firmante.rut}) tiene ${j.total} proceso(s), ${j.documentos} documento(s) por firmar.`);
  console.log('Para firmar desde aquí necesita el código de 6 dígitos de su aplicación de autenticación.');
  for (const p of j.procesos) console.log(`  proceso ${p.idProceso} · ${p.nombre} · ${p.documentos} doc(s)${p.idLote ? ` · lote ${p.idLote}` : ''}`);
}

/**
 * Desde la Skill se firma siempre con el código del firmante, aunque haya dado la autorización
 * permanente: así ninguna instrucción escondida en un documento o correo puede hacer que Claude
 * firme por alguien sin que esa persona lo haga en ese momento. La revisión va sin código (dura
 * segundos: se pide justo antes de confirmar).
 */
async function firmar(api, a) {
  if (a.confirmar && !a.codigo) salir('Falta --codigo: el código de 6 dígitos que muestra ahora la aplicación de autenticación del firmante. Desde aquí siempre se firma con código.');
  if (a.codigo && !/^\d{6}$/.test(a.codigo)) salir('El código son 6 dígitos.');
  const j = await pendientesDe(api, a.rut, a.lote);
  console.log(`${j.firmante.nombre} (${j.firmante.rut}): ${j.total} proceso(s), ${j.documentos} documento(s) por firmar.`);
  for (const p of j.procesos) console.log(`  proceso ${p.idProceso} · ${p.nombre} · ${p.documentos} doc(s)`);
  if (!j.total) return console.log('No hay nada que firmar.');
  if (!a.confirmar) { console.log('\nREVISIÓN: no se firmó nada. Para firmar, pide al firmante el código de su aplicación y repite con --codigo 123456 --confirmar.'); return; }
  const { j: r } = await api.v2('POST', '/firmar', { rutFirmante: a.rut, codigo: a.codigo, ...(a.lote ? { idLote: Number(a.lote) } : {}) });
  console.log(`\nFIRMADO: ${r.firmados.length} proceso(s), con el código del firmante.`);
  for (const p of r.noFirmados) console.log(`  no se firmó el proceso ${p.idProceso}: ${p.error}`);
  if (r.quedan) console.log(`Quedan ${r.quedan}: repite la firma con un código nuevo.`);
}

// ---------- entrada ----------

const AYUDA = `Uso: node firmaweb.mjs <comando> [opciones]
  configurar                      guarda las credenciales de API (en una terminal)
  saldo                           firmas disponibles
  enviar   --nombre N --pdf A [--pdf B] --firmante "Nombres|Paterno|Materno|RUT|correo" [...] [--horas H] [--sin-correo] [--confirmar]
  estado   [--proceso ID]         estado de los envíos hechos desde este equipo
  descargar (--documento ID | --proceso ID) [--salida carpeta]
  lote     --archivo lote.json [--confirmar]        firma masiva
  lote-ver --lote ID
  registrados                     firmantes registrados de la cuenta
  pendientes --rut RUT [--lote ID]
  firmar   --rut RUT [--lote ID]  (revisión) · firmar --rut RUT --codigo 123456 --confirmar   firma desatendida`;

const { values: a, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    nombre: { type: 'string' }, pdf: { type: 'string', multiple: true }, firmante: { type: 'string', multiple: true },
    horas: { type: 'string' }, 'sin-correo': { type: 'boolean' }, confirmar: { type: 'boolean' },
    proceso: { type: 'string' }, documento: { type: 'string' }, salida: { type: 'string' },
    archivo: { type: 'string' }, lote: { type: 'string' }, rut: { type: 'string' }, codigo: { type: 'string' },
    ayuda: { type: 'boolean', short: 'h' },
  },
});

const comandos = { saldo: async (api) => console.log(`Firmas disponibles: ${await api.saldo()}`), enviar, estado, descargar, lote, 'lote-ver': loteVer, registrados, pendientes, firmar };
const comando = positionals[0];
try {
  if (!comando || a.ayuda) console.log(AYUDA);
  else if (comando === 'configurar') await configurar();
  else if (!comandos[comando]) salir(`Comando desconocido: ${comando}\n\n${AYUDA}`);
  else await comandos[comando](new Api(await credenciales()), a);
} catch (e) {
  if (!(e instanceof Falla)) throw e;
  console.error(`ERROR: ${e.message}`);
  process.exit(1);
}
