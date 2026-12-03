const fs = require('fs');
const path = require('path');

class CacheManager {
  constructor(filePath) {
    this.filePath = path.resolve(filePath || './data/cache.json');
    this.dirPath = path.dirname(this.filePath);
    this.data = {
      socios: {}, // zkId -> { rut, nombre, estado, vencimiento }
      eventosPendientes: [] // accesos registrados offline para sincronizar
    };
    this.init();
  }

  init() {
    try {
      if (!fs.existsSync(this.dirPath)) {
        fs.mkdirSync(this.dirPath, { recursive: true });
      }
      if (fs.existsSync(this.filePath)) {
        const raw = fs.readFileSync(this.filePath, 'utf-8');
        this.data = JSON.parse(raw);
      } else {
        this.guardar();
      }
    } catch (err) {
      console.error('[Cache] Error al inicializar caché local:', err.message);
    }
  }

  guardar() {
    try {
      const tmpPath = `${this.filePath}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(this.data, null, 2), { encoding: 'utf-8', mode: 0o600 });
      fs.renameSync(tmpPath, this.filePath);
    } catch (err) {
      console.error('[Cache] Error guardando caché local:', err.message);
    }
  }

  actualizarSocio(socio) {
    if (!socio || !socio.zkId) return;
    this.data.socios[socio.zkId] = {
      id: socio.id,
      rut: socio.rut,
      nombre: socio.nombre,
      estado: socio.estadoOriginal || socio.estado,
      esStaff: Boolean(socio.esStaff),
      bloqueado: Boolean(socio.bloqueado),
      vencimiento: socio.vencimiento ? new Date(socio.vencimiento).toISOString() : null,
      actualizadoEn: new Date().toISOString()
    };
    this.guardar();
    console.log(`[Cache] Socio ${socio.nombre} (${socio.zkId}) actualizado en caché local.`);
  }

  actualizarSociosMasivo(socios = []) {
    if (!Array.isArray(socios) || socios.length === 0) return;
    const ahoraIso = new Date().toISOString();
    let count = 0;
    for (const socio of socios) {
      if (!socio || !socio.zkId) continue;
      this.data.socios[socio.zkId] = {
        id: socio.id,
        rut: socio.rut,
        nombre: socio.nombre,
        estado: socio.estadoOriginal || socio.estado,
        esStaff: Boolean(socio.esStaff),
        bloqueado: Boolean(socio.bloqueado),
        vencimiento: socio.vencimiento ? new Date(socio.vencimiento).toISOString() : null,
        actualizadoEn: ahoraIso
      };
      count++;
    }
    this.guardar();
    console.log(`[Cache] ${count} socios sincronizados en caché local offline.`);
  }

  validarAccesoOffline(zkId) {
    const socio = this.data.socios[zkId];
    if (!socio) {
      return { permitido: false, razon: 'DENEGADO_NO_ENCONTRADO' };
    }
    if (socio.estado === 'SUSPENDIDO' || socio.estado === 'INACTIVO') {
      return { permitido: false, socio, razon: 'DENEGADO_SUSPENDIDO' };
    }
    if (socio.esStaff) {
      return { permitido: true, socio, razon: 'PERMITIDO_STAFF' };
    }
    if (socio.bloqueado || !socio.vencimiento) {
      return { permitido: false, socio, razon: 'DENEGADO_VENCIDA' };
    }
    const venc = new Date(socio.vencimiento);
    if (isNaN(venc.getTime()) || venc < new Date()) {
      return { permitido: false, socio, razon: 'DENEGADO_VENCIDA' };
    }
    return { permitido: true, socio };
  }

  encolarEventoOffline(evento) {
    this.data.eventosPendientes.push({
      ...evento,
      timestamp: evento.timestamp || new Date().toISOString(),
      esOffline: true
    });
    this.guardar();
    console.log(`[Cache] Evento encolado en modo offline. Total pendientes: ${this.data.eventosPendientes.length}`);
  }

  obtenerPendientes() {
    return [...this.data.eventosPendientes];
  }

  limpiarPendientes() {
    this.data.eventosPendientes = [];
    this.guardar();
  }

  getSyncState() {
    return this.data.syncState || {
      historicoCompletado: false,
      ultimoLogId: 0,
      ultimoSync: null
    };
  }

  setSyncState(state) {
    this.data.syncState = { ...this.getSyncState(), ...state, ultimoSync: new Date().toISOString() };
    this.guardar();
  }
}

module.exports = CacheManager;
