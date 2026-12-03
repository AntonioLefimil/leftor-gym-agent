const fs = require('fs');
const path = require('path');
const ZKTecoClient = require('./zkteco/client');
const ControlIDClient = require('./controlid/client');
const GatewayClient = require('./gateway');
const CacheManager = require('./cache');

// ─── Configurar Registro de Logs en Archivo (logs/agent.log) ──
const projectDir = fs.existsSync(path.resolve(process.cwd(), 'config.json'))
  ? process.cwd()
  : path.resolve(__dirname, '..');
const logsDir = path.resolve(projectDir, 'logs');
if (!fs.existsSync(logsDir)) {
  try {
    fs.mkdirSync(logsDir, { recursive: true });
  } catch (_) {}
}

const logFilePath = path.join(logsDir, 'agent.log');
const MAX_LOG_BYTES = 5 * 1024 * 1024; // 5 MB rotación simple
let logStream = fs.createWriteStream(logFilePath, { flags: 'a', mode: 0o600 });

function redactPii(text) {
  return String(text)
    .replace(/\b\d{1,2}\.?\d{3}\.?\d{3}-[\dkK]\b/g, '[RUT-REDACTED]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[EMAIL-REDACTED]');
}

function rotateLogIfNeeded() {
  try {
    if (fs.existsSync(logFilePath) && fs.statSync(logFilePath).size >= MAX_LOG_BYTES) {
      logStream.end();
      const backupPath = `${logFilePath}.1`;
      fs.renameSync(logFilePath, backupPath);
      logStream = fs.createWriteStream(logFilePath, { flags: 'a', mode: 0o600 });
    }
  } catch (_) {}
}

function appendLog(level, args) {
  const ts = new Date().toISOString().replace('T', ' ').substring(0, 19);
  try {
    rotateLogIfNeeded();
    const text = args
      .map((arg) => {
        if (typeof arg === 'object' && arg !== null) {
          try {
            return JSON.stringify(arg);
          } catch (_) {
            return '[Unserializable Object]';
          }
        }
        return String(arg);
      })
      .join(' ');
    logStream.write(`[${ts}] [${level}] ${redactPii(text)}\n`);
  } catch (_) {}
}

const _origLog = console.log;
const _origWarn = console.warn;
const _origError = console.error;

console.log = (...args) => {
  _origLog(...args);
  appendLog('INFO', args);
};

console.warn = (...args) => {
  _origWarn(...args);
  appendLog('WARN', args);
};

console.error = (...args) => {
  _origError(...args);
  appendLog('ERROR', args);
};

// ─── Cargar Configuración ─────────────────────────────────────
const execDir = path.dirname(process.execPath);
const candidateConfigPaths = [
  path.resolve(process.cwd(), 'config.json'),
  path.resolve(execDir, 'config.json'),
  path.resolve(__dirname, '../config.json'),
  path.resolve(__dirname, 'config.json')
];

let configPath = candidateConfigPaths.find((p) => fs.existsSync(p)) || candidateConfigPaths[0];
let config = {
  molinete: { ip: '192.168.0.100', puerto: 80 },
  servidor: { url: 'https://leftor-gym-app.onrender.com', wsNamespace: '/agent', apiKey: process.env.AGENT_API_KEY || '' },
  offline: { cachePath: path.resolve(process.cwd(), 'data/cache.json') }
};

if (fs.existsSync(configPath)) {
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    config = { ...config, ...parsed };
    console.log(`[Config] Cargada configuración desde: ${configPath}`);
  } catch (e) {
    console.error('[Config] Error leyendo config.json, usando defaults:', e.message);
  }
} else {
  console.warn(`[Config] No se encontró config.json en las rutas esperadas. Usando valores por defecto.`);
}

// Resolver ruta de caché
if (config.offline && config.offline.cachePath && !path.isAbsolute(config.offline.cachePath)) {
  config.offline.cachePath = path.resolve(process.cwd(), config.offline.cachePath);
}

const molineteIp = (config.molinete && config.molinete.ip) || '192.168.0.100';
const molinetePuerto = (config.molinete && config.molinete.puerto) || 80;
const servidorUrl = (config.servidor && config.servidor.url) || 'https://leftor-gym-app.onrender.com';
const wsNamespace = (config.servidor && config.servidor.wsNamespace) || '';
const cachePath = (config.offline && config.offline.cachePath) || path.resolve(process.cwd(), 'data/cache.json');

console.log('====================================================');
console.log('🏋️   LefTor Sport Gym — Reception Agent');
console.log('====================================================');
console.log(`[Setup] Molinete IP: ${molineteIp}:${molinetePuerto}`);
console.log(`[Setup] Servidor:    ${servidorUrl}${wsNamespace}`);
console.log(`[Setup] Base Caché:  ${cachePath}`);
console.log(`[Setup] Archivo Log: ${logFilePath}`);
console.log('----------------------------------------------------\n');

const cache = new CacheManager(cachePath);

// Seleccionar cliente de hardware según puerto o tipo
const isControlID = molinetePuerto === 80 || config.molinete?.tipo === 'controlid';
const hardwareClient = isControlID
  ? new ControlIDClient(config.molinete || {})
  : new ZKTecoClient(config.molinete || {});

const gateway = new GatewayClient(config.servidor || {});

// ─── Eventos del WebSocket (Nube) ─────────────────────────────
gateway.on('connected', async () => {
  console.log('[Main] ✅ Conectado a la nube. Iniciando sincronización...');

  // 1. Sincronizar registros offline pendientes (solo limpiar si el servidor confirma ACK sin errores)
  const pendientes = cache.obtenerPendientes();
  if (pendientes.length > 0) {
    try {
      const ackPendientes = await gateway.sincronizarOffline(pendientes);
      if (ackPendientes && (!ackPendientes.errores || ackPendientes.errores === 0)) {
        cache.limpiarPendientes();
      } else {
        console.warn('[Main] ⚠️ Sincronización de cola offline sin ACK válido; se conservan pendientes para reintento.');
      }
    } catch (e) {
      console.warn('[Main] ⚠️ Error sincronizando pendientes offline; se conservan en caché:', e.message);
    }
  }

  // 2. Extraer y enviar los socios del tótem hacia la base de datos central
  if (typeof hardwareClient.obtenerUsuariosCompletos === 'function') {
    try {
      console.log('[Main] 🔄 Extrayendo usuarios del tótem para sincronizar con la nube...');
      const usuarios = await hardwareClient.obtenerUsuariosCompletos();
      if (usuarios && usuarios.length > 0) {
        gateway.sincronizarUsuariosTotem(usuarios);
      }
    } catch (e) {
      console.warn('[Main] Aviso extrayendo usuarios del tótem:', e.message);
    }
  }

  // 3. Sincronización de accesos: Carga Inicial Completa vs Delta Incremental
  const syncState = cache.getSyncState();
  if (!syncState.historicoConfirmadoPorServidor) {
    console.log('[Main] ⏳ Sincronización histórica del historial de accesos...');
    try {
      const historial = await hardwareClient.obtenerHistorialCompleto();
      if (historial && historial.length > 0) {
        console.log(`[Main] 📤 Enviando ${historial.length} eventos históricos del tótem a la base de datos central...`);
        const res = await gateway.sincronizarOffline(historial);
        if (res && (!res.errores || res.errores === 0)) {
          const maxId = Math.max(...historial.map(h => h.logId || 0));
          cache.setSyncState({
            historicoCompletado: true,
            historicoConfirmadoPorServidor: true,
            ultimoLogId: maxId,
            totalHistorico: historial.length
          });
          console.log(`[Main] ✅ Sincronización histórica completada y fijada en ID #${maxId}`);
        } else {
          console.warn('[Main] ⚠️ Sincronización histórica sin ACK confirmado; se reintentará en la próxima conexión.');
        }
      } else {
        cache.setSyncState({ historicoCompletado: true, historicoConfirmadoPorServidor: true, ultimoLogId: 0 });
      }
    } catch (e) {
      console.warn('[Main] Aviso en sincronización histórica:', e.message);
    }
  } else {
    console.log(`[Main] ⚡ Modo incremental activo (último log ID sincronizado: #${syncState.ultimoLogId || 0})`);
    try {
      const delta = await hardwareClient.obtenerHistorialDelta(syncState.ultimoLogId || 0);
      if (delta && delta.length > 0) {
        const res = await gateway.sincronizarOffline(delta);
        if (res && (!res.errores || res.errores === 0)) {
          const maxId = Math.max(...delta.map(h => h.logId || syncState.ultimoLogId));
          cache.setSyncState({ ultimoLogId: maxId });
        } else {
          console.warn('[Main] ⚠️ Delta sin ACK confirmado; se mantiene ultimoLogId para reintento.');
        }
      }
    } catch (e) {
      console.warn('[Main] Aviso en sincronización incremental:', e.message);
    }
  }
});

// Cuando se detecta un nuevo usuario enrolado en el tótem
hardwareClient.on('usersChanged', (usuarios) => {
  console.log(`[Main] 🔄 Sincronizando ${usuarios.length} usuarios del tótem con la nube...`);
  if (gateway.isConnected) {
    gateway.sincronizarUsuariosTotem(usuarios);
  }
});

gateway.on('socioUpdated', async (socio) => {
  console.log(`[Main] 📢 Notificación recibida: Socio ${socio.nombre} actualizado en la web`);
  if (socio && socio.zkId && socio.id) {
    cache.actualizarSocio(socio);
  }

  // Enviar inmediatamente al tótem (crear o actualizar en Control iD)
  if (typeof hardwareClient.crearOActualizarUsuario === 'function') {
    const res = await hardwareClient.crearOActualizarUsuario(socio);
    if (res && res.id) {
      const zkAsignado = String(res.id);
      if (socio.id) {
        cache.actualizarSocio({ ...socio, zkId: socio.zkId || zkAsignado });
      }
      if (socio.id && (!socio.zkId || String(socio.zkId) !== zkAsignado) && !res.skipped) {
        gateway.sincronizarZkId(socio.id, zkAsignado);
      }
    }
  }
});

let modoPasoLibreHasta = null;

gateway.on('manualOpen', (data) => {
  console.log(`[Main] 🔓 Orden de apertura manual recibida desde recepción/panel web`);
  hardwareClient.abrirMolinete();
});

gateway.on('freePassage', (data) => {
  const minutos = data?.duracionMinutos || 15;
  modoPasoLibreHasta = Date.now() + (minutos * 60 * 1000);
  console.log(`[Main] ⏱️ Modo Paso Libre activado por ${minutos} minutos (hasta ${new Date(modoPasoLibreHasta).toLocaleTimeString()})`);
  hardwareClient.abrirMolinete();
});

gateway.on('configurarTotem', async (data, ack) => {
  console.log('[Main] ⏰ Configurando horario 00:00 - 23:59 y reloj en el tótem por orden del backend...');
  try {
    if (typeof hardwareClient.asegurarHorarioTotal === 'function') {
      await hardwareClient.asegurarHorarioTotal();
    }
    if (typeof hardwareClient.sincronizarHoraTotem === 'function') {
      await hardwareClient.sincronizarHoraTotem();
    }
    console.log('[Main] ✅ Configuración del tótem completada exitosamente.');
    if (typeof ack === 'function') {
      ack({ ok: true, mensaje: 'Horario 00:00 - 23:59 y hora America/Santiago sincronizados exitosamente en el tótem.' });
    }
  } catch (err) {
    console.error('[Main] ❌ Error configurando tótem:', err.message);
    if (typeof ack === 'function') {
      ack({ ok: false, mensaje: err.message });
    }
  }
});

gateway.on('syncTotemVigencias', async (data, ack) => {
  if (typeof ack === 'function') {
    ack({ ok: true, accepted: true });
  }
  const lista = (data && Array.isArray(data.socios)) ? data.socios : [];
  try {
    if (typeof cache.actualizarSociosMasivo === 'function') {
      cache.actualizarSociosMasivo(lista);
    }
    if (typeof hardwareClient.sincronizarVigenciasMasivas === 'function') {
      await hardwareClient.sincronizarVigenciasMasivas(lista, {
        bloquearNoRegistradosWeb: data ? data.bloquearNoRegistradosWeb !== false : true,
        idsTotemProtegidos: data && data.idsTotemProtegidos
      });
    }
  } catch (err) {
    console.error('[Main] ❌ Error sincronizando vigencias en tótem:', err.message);
  }
});

// ─── Eventos del Molinete (Hardware Local) ────────────────────
hardwareClient.on('verify', async (userId, timestamp, horaTotem, totemEvent) => {
  console.log(`\n----------------------------------------------------`);
  console.log(`🔍 [Lector Molinete] Verificación detectada para: ${userId} — Hora Tótem: ${horaTotem || 'N/A'}`);

  // Si está activo el modo paso libre temporal, abrir de inmediato
  if (modoPasoLibreHasta && Date.now() < modoPasoLibreHasta) {
    console.log(`[Main] ⏱️ Paso Libre Temporal activo — Destrabando torniquete sin restricciones`);
    hardwareClient.abrirMolinete();
    return;
  }

  let accesoPermitido = false;
  let socioInfo = null;
  let validadoOnline = false;

  // 1. Intentar validar en la nube en tiempo real
  if (gateway.isConnected) {
    try {
      const resp = await gateway.verificarAcceso(userId, timestamp, horaTotem);
      if (resp && resp.online) {
        validadoOnline = true;
        accesoPermitido = Boolean(resp.permitido);
        socioInfo = resp.socio || { nombre: `Usuario ${userId}` };
        console.log(`[Main] Validación Online: ${accesoPermitido ? '✅ PERMITIDO' : '❌ DENEGADO'} (Razón: ${resp.razon || resp.resultado || 'OK'})`);
      }
    } catch (e) {
      console.warn(`[Main] Error en consulta online, recurriendo a caché local:`, e.message);
    }
  }

  // 2. Si no hay conexión o falló la consulta a la nube, validar contra la caché SQLite/JSON local
  if (!validadoOnline) {
    console.log(`[Main] ⚠️ Sin conexión online. Validando contra caché local offline...`);
    const offlineCheck = cache.validarAccesoOffline(userId);
    accesoPermitido = offlineCheck.permitido;
    socioInfo = offlineCheck.socio || { nombre: `Usuario ${userId}` };
    console.log(`[Main] Validación Offline: ${accesoPermitido ? '✅ PERMITIDO' : '❌ DENEGADO'} (Razón: ${offlineCheck.razon || 'OK'})`);

    // Encolar evento para cuando regrese internet
    cache.encolarEventoOffline({
      zkId: userId,
      socioId: socioInfo && socioInfo.id ? socioInfo.id : null,
      resultado: accesoPermitido ? 'PERMITIDO' : (offlineCheck.razon || 'DENEGADO_NO_ENCONTRADO'),
      timestamp: timestamp || new Date().toISOString()
    });
  }

  // 3. Ejecutar acción física en el molinete (evitar doble pulso de relé si Control iD ya autorizó localmente con event === 7)
  const nombreDisplay = (socioInfo && socioInfo.nombre) ? socioInfo.nombre : userId;
  if (accesoPermitido) {
    console.log(`[Main] ✅ ACCESO AUTORIZADO — ${nombreDisplay}`);
    if (totemEvent !== 7) {
      hardwareClient.abrirMolinete();
    }
  } else {
    console.log(`[Main] ❌ ACCESO DENEGADO — ${nombreDisplay}`);
    hardwareClient.denegarAcceso();
    // Auto-corrección inmediata: si el tótem tenía permiso residual y el sistema rechazó al usuario, bloquearlo en el hardware (end_time = 1)
    if (userId && userId !== '0' && typeof hardwareClient.bloquearUsuarioPorId === 'function') {
      hardwareClient.bloquearUsuarioPorId(userId).catch(() => null);
    }
  }
  console.log(`----------------------------------------------------\n`);
});

// ─── Iniciar conexiones ───────────────────────────────────────
hardwareClient.conectar();
gateway.conectar();

// ─── Tareas Periódicas de Mantenimiento y Sincronización ──────
let deltaSyncInProgress = false;
let usersReconcileInProgress = false;

// 1. Sincronización Delta de accesos cada 2 minutos
const deltaTimer = setInterval(async () => {
  if (deltaSyncInProgress) return;
  if (gateway.isConnected && typeof hardwareClient.obtenerHistorialDelta === 'function') {
    const syncState = cache.getSyncState();
    if (syncState.historicoCompletado) {
      deltaSyncInProgress = true;
      try {
        const delta = await hardwareClient.obtenerHistorialDelta(syncState.ultimoLogId || 0);
        if (delta && delta.length > 0) {
          const res = await gateway.sincronizarOffline(delta);
          if (res && (!res.errores || res.errores === 0)) {
            const maxId = Math.max(...delta.map(h => h.logId || syncState.ultimoLogId));
            cache.setSyncState({ ultimoLogId: maxId });
          }
        }
      } catch (_) {}
      finally {
        deltaSyncInProgress = false;
      }
    }
  }
}, 120000); // 2 minutos

// 2. Reconciliación de integridad de socios cada 15 minutos
const reconcileTimer = setInterval(async () => {
  if (usersReconcileInProgress) return;
  if (gateway.isConnected && typeof hardwareClient.obtenerUsuariosCompletos === 'function') {
    usersReconcileInProgress = true;
    console.log('[Main] 🩺 [15 min] Ejecutando reconciliación periódica de socios con la nube...');
    try {
      const usuarios = await hardwareClient.obtenerUsuariosCompletos();
      if (usuarios && usuarios.length > 0) {
        gateway.sincronizarUsuariosTotem(usuarios);
      }
    } catch (_) {}
    finally {
      usersReconcileInProgress = false;
    }
  }
}, 900000); // 15 minutos

// Cierre ordenado ante SIGINT/SIGTERM
function shutdown(signal) {
  console.log(`[Main] Señal ${signal} recibida. Cerrando agente de forma limpia...`);
  clearInterval(deltaTimer);
  clearInterval(reconcileTimer);
  try {
    if (gateway.socket) gateway.socket.disconnect();
  } catch (_) {}
  try {
    logStream.end(() => process.exit(0));
  } catch (_) {
    process.exit(0);
  }
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

