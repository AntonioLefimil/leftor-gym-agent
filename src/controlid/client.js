const http = require('http');
const EventEmitter = require('events');

/**
 * Convierte el timestamp numérico devuelto por Control iD (que representa la hora local de Chile)
 * al ISO string UTC real, respetando el huso horario oficial de Chile (UTC-3 verano / UTC-4 invierno).
 */
function convertTotemTimeToISO(totemTimeSec) {
  if (!totemTimeSec) return new Date().toISOString();
  const d = new Date(totemTimeSec * 1000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dia = String(d.getUTCDate()).padStart(2, '0');
  const h = String(d.getUTCHours()).padStart(2, '0');
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  const s = String(d.getUTCSeconds()).padStart(2, '0');

  // Determinar offset dinámico exacto de Chile (America/Santiago) usando shortOffset
  let offset = '-04:00';
  try {
    const testDate = new Date(Date.UTC(y, d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()));
    const santiagoString = testDate.toLocaleString('en-US', { timeZone: 'America/Santiago', timeZoneName: 'shortOffset' });
    const match = santiagoString.match(/GMT([+-]?\d+)/);
    if (match) {
      const num = parseInt(match[1], 10);
      const sign = num >= 0 ? '+' : '-';
      offset = sign + String(Math.abs(num)).padStart(2, '0') + ':00';
    } else {
      const monthNum = d.getUTCMonth() + 1;
      offset = (monthNum >= 5 && monthNum <= 8) ? '-04:00' : '-03:00';
    }
  } catch (_) {
    const monthNum = d.getUTCMonth() + 1;
    offset = (monthNum >= 5 && monthNum <= 8) ? '-04:00' : '-03:00';
  }

  const isoChile = `${y}-${m}-${dia}T${h}:${min}:${s}${offset}`;
  return new Date(isoChile).toISOString();
}

/**
 * Formatea la fecha y hora original tal como está grabada en el hardware del molinete
 */
function formatTotemRawTime(totemTimeSec) {
  if (!totemTimeSec) return null;
  const d = new Date(totemTimeSec * 1000);
  const dia = String(d.getUTCDate()).padStart(2, '0');
  const mes = String(d.getUTCMonth() + 1).padStart(2, '0');
  const y = d.getUTCFullYear();
  const h = String(d.getUTCHours()).padStart(2, '0');
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  const s = String(d.getUTCSeconds()).padStart(2, '0');
  return `${dia}/${mes}/${y} ${h}:${min}:${s}`;
}

/**
 * Obtiene el timestamp epoch actual según el reloj local de Chile (misma escala que usa Control iD internamente)
 */
function getCurrentTotemTimeSec() {
  const ahora = new Date();
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Santiago',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    hour12: false
  });
  const parts = formatter.formatToParts(ahora);
  const getVal = (type) => parseInt((parts.find(p => p.type === type) || {}).value || '0', 10);
  let hour = getVal('hour');
  if (hour === 24) hour = 0;
  return Math.floor(Date.UTC(
    getVal('year'),
    getVal('month') - 1,
    getVal('day'),
    hour,
    getVal('minute'),
    getVal('second')
  ) / 1000);
}

/**
 * Convierte una fecha de vencimiento al epoch de cierre del día (23:59:59 en America/Santiago)
 * en la escala horaria del tótem Control iD, aplicando 0 días de tolerancia.
 */
function convertVencimientoToTotemEndTime(vencimientoInput) {
  if (!vencimientoInput) return null;
  const d = new Date(vencimientoInput);
  if (isNaN(d.getTime())) return null;

  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Santiago',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric'
  });
  const parts = formatter.formatToParts(d);
  const getVal = (type) => parseInt((parts.find(p => p.type === type) || {}).value || '0', 10);
  const year = getVal('year');
  const month = getVal('month');
  const day = getVal('day');
  if (!year || !month || !day) return null;

  return Math.floor(Date.UTC(year, month - 1, day, 23, 59, 59) / 1000);
}

/**
 * Determina el end_time que debe grabarse en Control iD (sin tolerancia):
 *  - 1: Bloqueado en el torniquete (suspendido, inactivo, sin plan activo o plan vencido)
 *  - 0: Libre acceso 24/7 exclusivamente para Staff activo
 *  - >1: Timestamp exacto de fin del último día vigente (23:59:59 hora de Chile)
 */
function calcularEndTimeSocio(socio) {
  if (!socio) return 1;
  if (socio.bloqueado === true || socio.estado === 'INACTIVO' || socio.estado === 'SUSPENDIDO') {
    return 1;
  }
  if (socio.esStaff === true) {
    return 0;
  }
  if (!socio.vencimiento) {
    return 1; // Sin plan activo -> bloqueado (0 tolerancia)
  }
  const totemEnd = convertVencimientoToTotemEndTime(socio.vencimiento);
  if (!totemEnd || totemEnd < getCurrentTotemTimeSec()) {
    return 1; // Plan ya vencido -> bloqueado (0 tolerancia)
  }
  return totemEnd;
}

class ControlIDClient extends EventEmitter {
  constructor(config = {}) {
    super();
    this.ip = process.env.CONTROLID_IP || config.ip || '192.168.0.100';
    this.port = Number(process.env.CONTROLID_PORT || config.puerto || 80);
    this.user = process.env.CONTROLID_USER || config.login || config.user || '';
    this.password = process.env.CONTROLID_PASSWORD || config.password || '';
    if (!this.user || !this.password) {
      console.warn('[ControlID] ⚠️ Credenciales del tótem no configuradas (molinete.user / molinete.password o CONTROLID_USER / CONTROLID_PASSWORD).');
    }
    this.session = null;
    this.isConnected = false;
    this.pollInterval = null;
    this.lastLogId = null;
    this.isPolling = false;
    this.isPollingUsers = false;
    this.lastUserSignature = null;
    this._userSyncChain = Promise.resolve();
    this._createdZkBySocioId = new Map();
    this._defaultAccessRuleId = 1;
  }

  // ─── Garantizar grupo 1 y regla de acceso 24/7 directa para un usuario específico ───
  async _asegurarPermisosUsuario(userId) {
    const idNum = parseInt(userId, 10);
    if (!idNum || isNaN(idNum)) return;
    const ruleId = this._defaultAccessRuleId || 1;
    try {
      const [ugRes, uarRes] = await Promise.all([
        this._request(`/load_objects.fcgi?session=${this.session}`, 'POST', {
          object: 'user_groups',
          where: { user_groups: { user_id: idNum } }
        }).catch(() => null),
        this._request(`/load_objects.fcgi?session=${this.session}`, 'POST', {
          object: 'user_access_rules',
          where: { user_access_rules: { user_id: idNum } }
        }).catch(() => null)
      ]);

      const grupos = ugRes?.data?.user_groups || [];
      if (!grupos.some(g => Number(g.group_id) === 1)) {
        await this._request(`/create_objects.fcgi?session=${this.session}`, 'POST', {
          object: 'user_groups',
          values: [{ user_id: idNum, group_id: 1 }]
        }).catch(() => null);
      }

      const reglas = uarRes?.data?.user_access_rules || [];
      if (!reglas.some(r => Number(r.access_rule_id) === Number(ruleId))) {
        await this._request(`/create_objects.fcgi?session=${this.session}`, 'POST', {
          object: 'user_access_rules',
          values: [{ user_id: idNum, access_rule_id: ruleId }]
        }).catch(() => null);
      }
    } catch (e) {
      console.warn(`[Control iD] Aviso asegurando permisos para usuario #${idNum}:`, e.message);
    }
  }

  // ─── Petición HTTP auxiliar (con auto-renovación ante Invalid session) ───
  async _request(path, method = 'POST', data = null, isRetry = false) {
    const res = await new Promise((resolve, reject) => {
      const payload = data ? JSON.stringify(data) : '{}';
      const options = {
        hostname: this.ip,
        port: this.port,
        path: path,
        method: method,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(payload)
        },
        timeout: 5000
      };

      const req = http.request(options, (httpRes) => {
        let body = '';
        httpRes.on('data', chunk => body += chunk);
        httpRes.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}');
            resolve({ status: httpRes.statusCode, data: parsed });
          } catch (e) {
            resolve({ status: httpRes.statusCode, raw: body });
          }
        });
      });

      req.on('error', (err) => reject(err));
      req.on('timeout', () => {
        req.destroy();
        reject(new Error('Timeout de conexión a Control iD'));
      });

      req.write(payload);
      req.end();
    });

    if (!isRetry && !path.startsWith('/login.fcgi') && res.data && res.data.error === 'Invalid session') {
      await this.login();
      const refreshedPath = path.replace(/session=[^&]+/, `session=${this.session}`);
      return this._request(refreshedPath, method, data, true);
    }

    return res;
  }

  // ─── Iniciar Sesión ─────────────────────────────────────────
  async login() {
    try {
      const res = await this._request('/login.fcgi', 'POST', {
        login: this.user,
        password: this.password
      });

      if (res.data && res.data.session) {
        this.session = res.data.session;
        return this.session;
      }
      throw new Error(res.data?.error || 'No se obtuvo sesión en login.fcgi');
    } catch (e) {
      this.session = null;
      throw e;
    }
  }

  // ─── Conectar y Monitorear ──────────────────────────────────
  async conectar() {
    console.log(`[Control iD] Conectando a terminal en http://${this.ip}:${this.port}...`);
    try {
      await this.login();
      this.isConnected = true;
      console.log(`[Control iD] ✅ Conectado con éxito a terminal iDFace en http://${this.ip}:${this.port}`);
      this.emit('connected');

      // Garantizar horario 00:00 a 23:59 (24/7) para todos los usuarios en el tótem
      await this.asegurarHorarioTotal().catch(err => {
        console.warn('[Control iD] Aviso configurando horario 24/7:', err.message);
      });

      // Sincronizar reloj interno del tótem con la hora exacta de America/Santiago
      await this.sincronizarHoraTotem().catch(err => {
        console.warn('[Control iD] Aviso sincronizando reloj del tótem:', err.message);
      });

      // Inicializar el último ID de log para no reaccionar a accesos antiguos
      await this._inicializarUltimoLog();

      // Iniciar sondeo en tiempo real de nuevos accesos cada 1 segundo
      this._iniciarSondeo();
    } catch (err) {
      this.isConnected = false;
      console.error(`[Control iD] ❌ Error conectando a terminal:`, err.message);
      this.emit('disconnected');
      setTimeout(() => this.conectar(), 5000);
    }
  }

  async _inicializarUltimoLog() {
    try {
      const res = await this._request(`/load_objects.fcgi?session=${this.session}`, 'POST', {
        object: 'access_logs',
        order: ['time', 'descending'],
        limit: 1
      });

      if (res.data && res.data.access_logs && res.data.access_logs.length > 0) {
        this.lastLogId = res.data.access_logs[0].id;
        console.log(`[Control iD] 📋 Último log registrado en el tótem: ID #${this.lastLogId}`);
      }
    } catch (e) {
      console.warn(`[Control iD] Aviso al obtener último log inicial:`, e.message);
    }
  }

  _iniciarSondeo() {
    if (this.pollInterval) clearInterval(this.pollInterval);
    this.pollInterval = setInterval(() => this._pollNuevosLogs(), 1000);

    // Sondeo periódico de nuevos usuarios enrolados en el tótem cada 5 segundos
    if (this.userPollInterval) clearInterval(this.userPollInterval);
    this.userPollInterval = setInterval(() => this._pollNuevosUsuarios(), 5000);
  }

  _buildUsersSignature(users = []) {
    return users
      .map(u => `${u.id}:${(u.registration || '').trim()}:${(u.name || '').trim()}`)
      .sort()
      .join('|');
  }

  async _pollNuevosUsuarios() {
    if (this.isPollingUsers || !this.isConnected || !this.session) return;
    this.isPollingUsers = true;
    try {
      const res = await this._request(`/load_objects.fcgi?session=${this.session}`, 'POST', {
        object: 'users'
      });
      const users = res.data?.users || [];
      const sig = this._buildUsersSignature(users);

      if (this.lastKnownUserCount === undefined || this.lastUserSignature === null) {
        this.lastKnownUserCount = users.length;
        this.lastUserSignature = sig;
        return;
      }

      if (sig !== this.lastUserSignature) {
        const countChanged = users.length !== this.lastKnownUserCount;
        console.log(`[Control iD] 🆕 Cambio detectado en padrón del tótem (${this.lastKnownUserCount} -> ${users.length}). Reconciliando con la nube...`);
        this.lastKnownUserCount = users.length;
        this.lastUserSignature = sig;

        if (countChanged) {
          await this.asegurarHorarioTotal().catch(err => {
            console.warn('[Control iD] Aviso auto-asignando horario 24/7:', err.message);
          });
        }

        // Enviar únicamente metadatos livianos (~15 KB) sin fotos Base64 para no exceder el límite de 1 MB de Socket.IO
        const cleanUsers = users.map(u => ({
          id: u.id,
          name: u.name,
          registration: u.registration,
          begin_time: u.begin_time,
          end_time: u.end_time,
          last_access: u.last_access
        }));

        this.emit('usersChanged', cleanUsers);
      }
    } catch (e) {
      // Error silencioso en polling de usuarios
    } finally {
      this.isPollingUsers = false;
    }
  }

  async _pollNuevosLogs() {
    if (this.isPolling || !this.isConnected) return;
    this.isPolling = true;

    try {
      const res = await this._request(`/load_objects.fcgi?session=${this.session}`, 'POST', {
        object: 'access_logs',
        order: ['time', 'descending'],
        limit: 5
      });

      // Si la sesión expiró, renovar sesión
      if (res.data && res.data.error === 'Invalid session') {
        console.log('[Control iD] Sesión expirada, renovando login...');
        await this.login();
        this.isPolling = false;
        return;
      }

      const logs = res.data?.access_logs || [];
      if (logs.length > 0) {
        // Filtrar solo los logs nuevos que sean posteriores a lastLogId
        const nuevos = [];
        for (const log of logs) {
          if (this.lastLogId === null || log.id > this.lastLogId) {
            nuevos.push(log);
          } else {
            break;
          }
        }

        if (nuevos.length > 0) {
          // Actualizar cursor del último log visto
          this.lastLogId = Math.max(...nuevos.map(l => l.id));

          // Procesar en orden cronológico (más antiguo a más nuevo)
          nuevos.reverse().forEach(log => {
            // event 7 = Identificado/Autorizado, event 6 = Acceso Denegado, event 3 = Desconocido
            const userId = String(log.user_id || log.card_value || '0');
            const timestamp = log.time ? convertTotemTimeToISO(log.time) : new Date().toISOString();
            const horaTotem = formatTotemRawTime(log.time);
            console.log(`[Control iD] 🔔 Evento detectado: ID #${log.id} — Usuario ZK: ${userId} (evento: ${log.event}) — Hora Tótem: ${horaTotem}`);
            this.emit('verify', userId, timestamp, horaTotem, log.event);
          });
        }
      }
    } catch (e) {
      // Error silencioso en sondeo para no saturar consola, reintentará en el próximo segundo
    } finally {
      this.isPolling = false;
    }
  }

  // ─── Abrir Molinete / Relé ──────────────────────────────────
  async abrirMolinete() {
    console.log(`[Control iD] 🔓 Enviando comando de apertura al relé del molinete (SecBox)...`);
    try {
      if (!this.session) await this.login();

      const res = await this._request(`/execute_actions.fcgi?session=${this.session}`, 'POST', {
        actions: [
          { action: 'sec_box', parameters: 'id=65793, reason=1' },
          { action: 'door', parameters: 'door=1' }
        ]
      });

      if (res.data && res.data.actions && res.data.actions.some(a => a.status === 'allowed')) {
        console.log(`[Control iD] ✅ Molinete destrabado con éxito (Relé SecBox activado)`);
        return true;
      } else {
        console.warn(`[Control iD] ⚠️ Respuesta de apertura:`, JSON.stringify(res.data));
        return false;
      }
    } catch (e) {
      console.error(`[Control iD] ❌ Error enviando apertura al molinete:`, e.message);
      return false;
    }
  }

  denegarAcceso() {
    console.log(`[Control iD] ⛔ Acceso no autorizado (no se activa relé)`);
    return true;
  }

  // ─── Obtener Historial Completo para Sincronización Masiva ────
  async obtenerHistorialCompleto(maxTotal = 20000) {
    try {
      if (!this.session) await this.login();
      const allLogs = [];
      let offset = 0;
      const batchSize = 500;

      console.log(`[Control iD] 🔄 Extrayendo historial completo de accesos desde el tótem...`);

      while (offset < maxTotal) {
        const res = await this._request(`/load_objects.fcgi?session=${this.session}`, 'POST', {
          object: 'access_logs',
          order: ['time', 'ascending'],
          limit: batchSize,
          offset: offset
        });

        const logs = res.data?.access_logs || [];
        if (logs.length === 0) break;

        allLogs.push(...logs);
        offset += logs.length;
        console.log(`[Control iD] 📥 Descargados ${allLogs.length} logs acumulados...`);

        if (logs.length < batchSize) break;
      }

      console.log(`[Control iD] 📋 Total de eventos históricos extraídos del tótem: ${allLogs.length}`);
      return allLogs.map(l => ({
        logId: l.id,
        zkId: String(l.user_id || l.card_value || '0'),
        event: l.event,
        timestamp: convertTotemTimeToISO(l.time),
        horaTotem: formatTotemRawTime(l.time)
      }));
    } catch (e) {
      console.error(`[Control iD] Error obteniendo historial completo:`, e.message);
      return [];
    }
  }

  async obtenerHistorialReciente(limite = 50) {
    return this.obtenerHistorialCompleto();
  }

  // ─── Obtener Historial Delta (Solo eventos nuevos desde ultimoLogId) ───
  async obtenerHistorialDelta(ultimoLogId = 0) {
    try {
      if (!this.session) await this.login();
      const res = await this._request(`/load_objects.fcgi?session=${this.session}`, 'POST', {
        object: 'access_logs',
        order: ['time', 'descending'],
        limit: 100
      });

      const logs = res.data?.access_logs || [];
      const delta = logs.filter(l => l.id > ultimoLogId);

      if (delta.length > 0) {
        console.log(`[Control iD] 📥 Sincronización incremental: ${delta.length} nuevos eventos desde ID #${ultimoLogId}`);
      }

      return delta.reverse().map(l => ({
        logId: l.id,
        zkId: String(l.user_id || l.card_value || '0'),
        event: l.event,
        timestamp: convertTotemTimeToISO(l.time),
        horaTotem: formatTotemRawTime(l.time)
      }));
    } catch (e) {
      console.warn(`[Control iD] Aviso en obtenerHistorialDelta:`, e.message);
      return [];
    }
  }

  // ─── Obtener Todos los Usuarios del Tótem ───────────────────
  async obtenerUsuariosCompletos() {
    try {
      if (!this.session) await this.login();
      const res = await this._request(`/load_objects.fcgi?session=${this.session}`, 'POST', {
        object: 'users'
      });
      return res.data?.users || [];
    } catch (e) {
      console.error(`[Control iD] Error obteniendo usuarios del tótem:`, e.message);
      return [];
    }
  }

  // ─── Crear o Actualizar Socio desde la Web en el Tótem (Serializado con Mutex) ──────
  async crearOActualizarUsuario(socio) {
    const runTask = () => this._crearOActualizarUsuarioInterno(socio);
    const next = this._userSyncChain.then(runTask, runTask);
    this._userSyncChain = next.catch(() => null);
    return next;
  }

  async _crearOActualizarUsuarioInterno(socio) {
    try {
      if (!this.session) await this.login();

      const nombreCompleto = `${socio.nombre || ''} ${socio.apellido || ''}`.trim() || 'Socio';
      const registration = socio.rut || '';

      // CRÍTICO: begin_time debe ser siempre 0. Un timestamp de Date.now() en UTC (+3h vs hora de Chile)
      // hace que el tótem compare su reloj local con una hora futura y rechace al socio con "Acesso Negado".
      const beginTime = 0;
      const endTime = calcularEndTimeSocio(socio);
      const etiquetaVigencia = endTime === 1
        ? 'BLOQUEADO (end_time=1)'
        : (endTime === 0 ? 'LIBRE STAFF (end_time=0)' : `VIGENTE hasta ${formatTotemRawTime(endTime)}`);

      const zkEnMemoria = (!socio.zkId && socio.id && this._createdZkBySocioId.has(socio.id))
        ? this._createdZkBySocioId.get(socio.id)
        : null;
      let userIdEnTotem = socio.zkId ? parseInt(socio.zkId, 10) : zkEnMemoria;

      // Cargar padrón actual del tótem para validar existencia real y evitar colisiones
      const allUsersRes = await this._request(`/load_objects.fcgi?session=${this.session}`, 'POST', {
        object: 'users',
      });
      const users = allUsersRes.data?.users || [];
      const normRut = (r) => String(r || '').replace(/[.\-\s]/g, '').toUpperCase().trim();
      const normName = (str) => String(str || '')
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/\b(visita|totem)\b/g, ' ')
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

      // Si venía con zkId pero ese ID fue borrado físicamente en el tótem:
      if (userIdEnTotem && !users.some(u => Number(u.id) === Number(userIdEnTotem))) {
        if (!socio.id || String(registration).startsWith('FUSED-') || String(registration).startsWith('NO-WEB-')) {
          // Ficha archivada o ya inexistente en tótem: nada que recrear
          return { id: userIdEnTotem, skipped: true, endTime };
        }
        userIdEnTotem = null;
      }

      // Buscar por RUT / registration normalizado (nunca para fichas archivadas FUSED-)
      if (!userIdEnTotem && registration && !String(registration).startsWith('FUSED-') && !String(registration).startsWith('NO-WEB-')) {
        const regClean = normRut(registration);
        const matchRut = users.find(u => {
          if (!u.registration) return false;
          return u.registration.trim().toUpperCase() === registration.trim().toUpperCase()
            || (regClean.length >= 7 && normRut(u.registration) === regClean);
        });
        if (matchRut) {
          userIdEnTotem = matchRut.id;
        }
      }

      // Buscar únicamente por coincidencia EXACTA de nombre completo (>= 2 palabras), NUNCA substring parcial
      if (!userIdEnTotem && nombreCompleto && !String(registration).startsWith('FUSED-') && !String(registration).startsWith('NO-WEB-')) {
        const target = normName(nombreCompleto);
        const targetWords = target.split(' ').filter(Boolean);
        if (targetWords.length >= 2) {
          const matchesNombre = users.filter(u => normName(u.name) === target);
          if (matchesNombre.length === 1) {
            userIdEnTotem = matchesNombre[0].id;
            console.log(`[Control iD] 🔗 Vinculación exacta: '${nombreCompleto}' vinculado con usuario #${userIdEnTotem} en el tótem.`);
          }
        }
      }

      if (userIdEnTotem) {
        if (socio.id) {
          this._createdZkBySocioId.set(socio.id, userIdEnTotem);
        }
        const esSoloBloqueo = !socio.id || String(registration).startsWith('FUSED-') || String(registration).startsWith('NO-WEB-');
        const valuesUpdate = esSoloBloqueo
          ? { begin_time: beginTime, end_time: endTime }
          : {
              name: nombreCompleto,
              registration: registration,
              begin_time: beginTime,
              end_time: endTime
            };

        console.log(`[Control iD] 🔄 Actualizando socio en tótem #${userIdEnTotem} (${nombreCompleto}) -> ${etiquetaVigencia}...`);
        await this._request(`/modify_objects.fcgi?session=${this.session}`, 'POST', {
          object: 'users',
          values: valuesUpdate,
          where: { users: { id: userIdEnTotem } }
        });

        // Garantizar grupo 1 y regla de acceso 24/7 directa cuando el usuario queda habilitado (vital para Pase Diario / reactivaciones con rostro)
        if (endTime !== 1) {
          await this._asegurarPermisosUsuario(userIdEnTotem);
        }

        const updatedUsers = users.map(u => Number(u.id) === Number(userIdEnTotem) ? { ...u, ...valuesUpdate } : u);
        this.lastKnownUserCount = updatedUsers.length;
        this.lastUserSignature = this._buildUsersSignature(updatedUsers);

        console.log(`[Control iD] ✅ Socio #${userIdEnTotem} actualizado (${etiquetaVigencia}).`);
        return { id: userIdEnTotem, updated: true, endTime };
      } else {
        if (!socio.id || String(registration).startsWith('FUSED-') || String(registration).startsWith('NO-WEB-')) {
          return false;
        }
        // Crear nuevo usuario en el tótem
        console.log(`[Control iD] ➕ Creando nuevo socio en el tótem: ${nombreCompleto} (RUT: ${registration}) -> ${etiquetaVigencia}...`);
        const crearRes = await this._request(`/create_objects.fcgi?session=${this.session}`, 'POST', {
          object: 'users',
          values: [
            {
              name: nombreCompleto,
              registration: registration,
              begin_time: beginTime,
              end_time: endTime
            }
          ]
        });

        const newId = crearRes.data?.ids?.[0];
        if (newId) {
          this._createdZkBySocioId.set(socio.id, newId);
          // Asignar al grupo 1 y regla de acceso 24/7 directa (garantiza reconocimiento facial inmediato en Pase Diario y socios nuevos)
          await this._asegurarPermisosUsuario(newId);

          const updatedUsers = [...users, { id: newId, name: nombreCompleto, registration, begin_time: beginTime, end_time: endTime }];
          this.lastKnownUserCount = updatedUsers.length;
          this.lastUserSignature = this._buildUsersSignature(updatedUsers);

          console.log(`[Control iD] ✅ Socio #${newId} creado en el molinete (${etiquetaVigencia}).`);
          return { id: newId, created: true, endTime };
        }
      }
    } catch (e) {
      console.error(`[Control iD] ❌ Error creando/actualizando socio en tótem:`, e.message);
      return false;
    }
  }

  // ─── Bloquear inmediatamente a un usuario por su ID en el tótem (end_time = 1) ───
  async bloquearUsuarioPorId(userId) {
    const idNum = parseInt(userId, 10);
    if (!idNum || isNaN(idNum)) return false;
    try {
      if (!this.session) await this.login();
      await this._request(`/modify_objects.fcgi?session=${this.session}`, 'POST', {
        object: 'users',
        values: { begin_time: 0, end_time: 1 },
        where: { users: { id: idNum } }
      });
      console.log(`[Control iD] 🔒 Bloqueo inmediato (end_time=1) aplicado en tótem a usuario #${idNum}.`);
      return true;
    } catch (e) {
      console.warn(`[Control iD] Aviso bloqueando usuario #${idNum}:`, e.message);
      return false;
    }
  }

  // ─── Sincronización Masiva Eficiente de Vigencias y Bloqueos (Diff en 1 consulta) ───
  async sincronizarVigenciasMasivas(socios = [], opts = {}) {
    try {
      if (!this.session) await this.login();
      const res = await this._request(`/load_objects.fcgi?session=${this.session}`, 'POST', {
        object: 'users'
      });
      const users = (res.data && res.data.users) ? res.data.users : [];
      if (users.length === 0) {
        return { revisados: 0, actualizados: 0, bloqueados: 0, habilitados: 0, huerfanosBloqueados: 0 };
      }

      const byId = new Map();
      const byReg = new Map();
      const matchedTotemIds = new Set();
      const idsProtegidos = new Set(Array.isArray(opts.idsTotemProtegidos) ? opts.idsTotemProtegidos.map(Number) : []);
      const normRut = (r) => String(r || '').replace(/[.\-\s]/g, '').toUpperCase();

      for (const u of users) {
        byId.set(Number(u.id), u);
        if (u.registration) {
          byReg.set(normRut(u.registration), u);
        }
      }

      let revisados = 0;
      let actualizados = 0;
      let bloqueados = 0;
      let habilitados = 0;
      let huerfanosBloqueados = 0;

      for (const socio of socios) {
        const target = (socio.zkId && byId.get(Number(socio.zkId)))
          || (socio.rut && !String(socio.rut).startsWith('TOTEM-') && !String(socio.rut).startsWith('FUSED-') && byReg.get(normRut(socio.rut)));
        if (!target) continue;

        matchedTotemIds.add(Number(target.id));
        revisados++;
        const desiredBegin = 0;
        const desiredEnd = calcularEndTimeSocio(socio);

        if (desiredEnd === 1) bloqueados++;
        else habilitados++;

        const currentBegin = Number(target.begin_time || 0);
        const currentEnd = Number(target.end_time || 0);

        if (currentBegin !== desiredBegin || currentEnd !== desiredEnd) {
          await this._request(`/modify_objects.fcgi?session=${this.session}`, 'POST', {
            object: 'users',
            values: {
              begin_time: desiredBegin,
              end_time: desiredEnd
            },
            where: { users: { id: target.id } }
          }).catch(() => null);
          if (desiredEnd !== 1 && currentEnd === 1) {
            await this._asegurarPermisosUsuario(target.id);
          }
          actualizados++;
        }
      }

      // Bloquear en el molinete (end_time = 1) cualquier ID creado directo en pantalla que no exista en la Web (protegiendo IDs explícitamente exentos por backend)
      if (opts.bloquearNoRegistradosWeb !== false) {
        for (const u of users) {
          const idNum = Number(u.id);
          if (matchedTotemIds.has(idNum)) continue;
          const esProtegido = idsProtegidos.has(idNum);
          if (esProtegido) continue;

          if (Number(u.end_time) !== 1 || Number(u.begin_time || 0) !== 0) {
            await this._request(`/modify_objects.fcgi?session=${this.session}`, 'POST', {
              object: 'users',
              values: { begin_time: 0, end_time: 1 },
              where: { users: { id: idNum } }
            }).catch(() => null);
            huerfanosBloqueados++;
            actualizados++;
          }
        }
      }

      console.log(`[Control iD] 🛡️ Vigencias reconciliadas en tótem: ${revisados} revisados, ${actualizados} modificados (${habilitados} activos, ${bloqueados} bloqueados BD, ${huerfanosBloqueados} no-Web bloqueados).`);
      return { revisados, actualizados, bloqueados, habilitados, huerfanosBloqueados };
    } catch (e) {
      console.error(`[Control iD] ⚠️ Error en sincronizarVigenciasMasivas:`, e.message);
      return { revisados: 0, actualizados: 0, bloqueados: 0, habilitados: 0, huerfanosBloqueados: 0, error: e.message };
    }
  }

  // ─── Subir Foto Facial al Tótem ─────────────────────────────
  async subirFotoFacial(userId, imageBuffer) {
    try {
      if (!this.session) await this.login();
      const timestamp = Math.floor(Date.now() / 1000);
      const reqPath = `/user_set_image.fcgi?user_id=${userId}&timestamp=${timestamp}&match=0&session=${this.session}`;

      return new Promise((resolve) => {
        const options = {
          hostname: this.ip,
          port: this.port,
          path: reqPath,
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': imageBuffer.length
          },
          timeout: 6000
        };

        const req = http.request(options, (res) => {
          let body = '';
          res.on('data', chunk => body += chunk);
          res.on('end', () => {
            console.log(`[Control iD] ✅ Foto facial subida para socio #${userId}`);
            resolve(true);
          });
        });

        req.on('error', (err) => {
          console.error(`[Control iD] ❌ Error subiendo foto facial:`, err.message);
          resolve(false);
        });

        req.write(imageBuffer);
        req.end();
      });
    } catch (e) {
      console.error(`[Control iD] Error en subirFotoFacial:`, e.message);
      return false;
    }
  }

  // ─── Obtener Foto Facial del Tótem ─────────────────────────
  async obtenerFotoUsuario(userId) {
    try {
      if (!this.session) await this.login();
      return new Promise((resolve) => {
        const options = {
          hostname: this.ip,
          port: this.port,
          path: `/user_get_image.fcgi?user_id=${userId}&session=${this.session}`,
          method: 'GET',
          timeout: 4000
        };

        const req = http.request(options, (res) => {
          if (res.statusCode !== 200) {
            resolve(null);
            return;
          }
          const chunks = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('end', () => {
            const buffer = Buffer.concat(chunks);
            if (buffer.length > 500) {
              const base64 = buffer.toString('base64');
              resolve(`data:image/jpeg;base64,${base64}`);
            } else {
              resolve(null);
            }
          });
        });

        req.on('error', () => resolve(null));
        req.on('timeout', () => {
          req.destroy();
          resolve(null);
        });
        req.end();
      });
    } catch (e) {
      return null;
    }
  }

  // ─── Configurar Horario Total 24/7 (00:00 - 23:59) en Control iD ──
  async asegurarHorarioTotal() {
    try {
      if (!this.session) await this.login();
      console.log(`[Control iD] ⏰ Configurando y asegurando horario 00:00 - 23:59 (24/7) para todos los usuarios...`);

      // 1. Asegurar Time Zone 24 Horas
      let timeZoneId = 1;
      const tzRes = await this._request(`/load_objects.fcgi?session=${this.session}`, 'POST', {
        object: 'time_zones'
      });
      const timeZones = tzRes.data?.time_zones || [];
      const tz24 = timeZones.find(tz => tz.name && (tz.name.includes('24') || tz.name.includes('00:00')));
      
      if (tz24) {
        timeZoneId = tz24.id;
      } else if (timeZones.length > 0) {
        timeZoneId = timeZones[0].id;
      } else {
        const createTz = await this._request(`/create_objects.fcgi?session=${this.session}`, 'POST', {
          object: 'time_zones',
          values: [{ name: 'Horario Completo (00:00 - 23:59)' }]
        });
        if (createTz.data?.ids?.[0]) timeZoneId = createTz.data.ids[0];
      }

      // 2. Asegurar que TODOS los Time Spans del tótem estén configurados en 00:00 - 23:59
      const allTsRes = await this._request(`/load_objects.fcgi?session=${this.session}`, 'POST', {
        object: 'time_spans'
      });
      const allTimeSpans = allTsRes.data?.time_spans || [];

      if (allTimeSpans.length === 0) {
        // Crear time_span 00:00 a 23:59
        await this._request(`/create_objects.fcgi?session=${this.session}`, 'POST', {
          object: 'time_spans',
          values: [{
            time_zone_id: timeZoneId,
            start: 0,
            end: 86399,
            sun: 1, mon: 1, tue: 1, wed: 1, thu: 1, fri: 1, sat: 1, hol1: 1, hol2: 1, hol3: 1
          }]
        });
      } else {
        // Modificar cada time_span existente para que cubra 24/7
        for (const ts of allTimeSpans) {
          if (ts.start !== 0 || ts.end < 86390 || ts.mon !== 1 || ts.sun !== 1) {
            await this._request(`/modify_objects.fcgi?session=${this.session}`, 'POST', {
              object: 'time_spans',
              values: {
                start: 0,
                end: 86399,
                sun: 1, mon: 1, tue: 1, wed: 1, thu: 1, fri: 1, sat: 1, hol1: 1, hol2: 1, hol3: 1
              },
              where: { time_spans: { id: ts.id } }
            }).catch(() => null);
          }
        }
      }

      // 3. Asegurar Regla de Acceso asociada a esta zona horaria
      const arRes = await this._request(`/load_objects.fcgi?session=${this.session}`, 'POST', {
        object: 'access_rules'
      });
      const accessRules = arRes.data?.access_rules || [];
      let accessRuleId = 1;
      if (accessRules.length === 0) {
        const createAr = await this._request(`/create_objects.fcgi?session=${this.session}`, 'POST', {
          object: 'access_rules',
          values: [{ name: 'Regla 24/7 (00:00 - 23:59)', type: 0, priority: 0 }]
        });
        if (createAr.data?.ids?.[0]) accessRuleId = createAr.data.ids[0];
      } else {
        accessRuleId = accessRules[0].id;
      }
      this._defaultAccessRuleId = accessRuleId;

      // Vincular regla de acceso con time zone
      try {
        await this._request(`/create_objects.fcgi?session=${this.session}`, 'POST', {
          object: 'access_rule_time_zones',
          values: [{ access_rule_id: accessRuleId, time_zone_id: timeZoneId }]
        });
      } catch (_) {}

      // Vincular grupo 1 con la regla de acceso
      try {
        await this._request(`/create_objects.fcgi?session=${this.session}`, 'POST', {
          object: 'group_access_rules',
          values: [{ group_id: 1, access_rule_id: accessRuleId }]
        });
      } catch (_) {}

      // Vincular portal 1 con la regla de acceso
      try {
        await this._request(`/create_objects.fcgi?session=${this.session}`, 'POST', {
          object: 'portal_access_rules',
          values: [{ portal_id: 1, access_rule_id: accessRuleId }]
        });
      } catch (_) {}

      // 4. Asignación universal a TODOS los usuarios del tótem
      const usersRes = await this._request(`/load_objects.fcgi?session=${this.session}`, 'POST', {
        object: 'users'
      });
      const users = usersRes.data?.users || [];

      // A) user_groups: Grupo 1
      const ugRes = await this._request(`/load_objects.fcgi?session=${this.session}`, 'POST', {
        object: 'user_groups'
      });
      const userGroups = ugRes.data?.user_groups || [];
      const userIdsInGroup1 = new Set(userGroups.filter(ug => ug.group_id === 1).map(ug => ug.user_id));

      const missingUserGroups = users
        .filter(u => !userIdsInGroup1.has(u.id))
        .map(u => ({ user_id: u.id, group_id: 1 }));

      if (missingUserGroups.length > 0) {
        console.log(`[Control iD] 👥 Asignando ${missingUserGroups.length} usuarios al Grupo 1 (Horario 00:00 - 23:59)...`);
        await this._request(`/create_objects.fcgi?session=${this.session}`, 'POST', {
          object: 'user_groups',
          values: missingUserGroups
        }).catch(() => null);
      }

      // B) user_access_rules: Regla 1 directa (para usuarios creados desde la pantalla táctil)
      try {
        const uarRes = await this._request(`/load_objects.fcgi?session=${this.session}`, 'POST', {
          object: 'user_access_rules'
        });
        const userAccessRules = uarRes.data?.user_access_rules || [];
        const userIdsWithRule = new Set(userAccessRules.map(r => r.user_id));
        const missingUserRules = users
          .filter(u => !userIdsWithRule.has(u.id))
          .map(u => ({ user_id: u.id, access_rule_id: accessRuleId }));

        if (missingUserRules.length > 0) {
          console.log(`[Control iD] 📋 Asignando regla 24/7 directa a ${missingUserRules.length} usuarios...`);
          await this._request(`/create_objects.fcgi?session=${this.session}`, 'POST', {
            object: 'user_access_rules',
            values: missingUserRules
          }).catch(() => null);
        }
      } catch (_) {}

      // C) Limpiar únicamente fechas de inicio futuras (begin_time > 0) sin tocar jamás end_time (vigencia/bloqueo de planes)
      let corregidos = 0;
      for (const u of users) {
        if (u.begin_time && u.begin_time > 0) {
          corregidos++;
          await this._request(`/modify_objects.fcgi?session=${this.session}`, 'POST', {
            object: 'users',
            values: { begin_time: 0 },
            where: { users: { id: u.id } }
          }).catch(() => null);
        }
      }
      if (corregidos > 0) {
        console.log(`[Control iD] 🔓 ${corregidos} usuarios con begin_time bloqueante corregidos a begin_time: 0 (manteniendo end_time intacto).`);
      }

      console.log(`[Control iD] ✅ Horario 00:00 a 23:59 (24/7) garantizado para los ${users.length} usuarios del tótem.`);
      return true;
    } catch (e) {
      console.error(`[Control iD] ⚠️ Error asegurando horario total:`, e.message);
      return false;
    }
  }

  // ─── Sincronizar Reloj Interno a America/Santiago (Chile) ────────
  async sincronizarHoraTotem() {
    try {
      if (!this.session) await this.login();
      const ahora = new Date();

      // Formatear hora exacta según la zona horaria oficial de Chile
      const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Santiago',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
        hour12: false
      });

      const parts = formatter.formatToParts(ahora);
      const getVal = (type) => parseInt(parts.find(p => p.type === type)?.value || '0', 10);

      const year = getVal('year');
      const month = getVal('month');
      const day = getVal('day');
      let hour = getVal('hour');
      if (hour === 24) hour = 0;
      const minute = getVal('minute');
      const second = getVal('second');

      // 1. Configurar NTP a UTC-3 (Zona horaria de Chile continental en horario de verano)
      try {
        console.log('[Control iD] 🌐 Configurando NTP del tótem en UTC-3 (servidor: cl.pool.ntp.org)...');
        await this._request(`/set_configuration.fcgi?session=${this.session}`, 'POST', {
          ntp: {
            enabled: "1",
            timezone: "UTC-3",
            server: "cl.pool.ntp.org"
          }
        });
      } catch (_) {}

      // 2. Ajustar reloj manual al segundo exacto en America/Santiago
      console.log(`[Control iD] 🕒 Sincronizando reloj del tótem a America/Santiago: ${String(day).padStart(2, '0')}/${String(month).padStart(2, '0')}/${year} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}...`);
      await this._request(`/set_system_time.fcgi?session=${this.session}`, 'POST', {
        day, month, year, hour, minute, second
      });

      console.log(`[Control iD] ✅ Reloj y zona horaria del tótem sincronizados exitosamente`);
      return true;
    } catch (e) {
      console.error(`[Control iD] ⚠️ Error sincronizando reloj del tótem:`, e.message);
      return false;
    }
  }
}

module.exports = ControlIDClient;
