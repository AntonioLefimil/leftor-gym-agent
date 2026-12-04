const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CacheManager = require('../src/cache');
const GatewayClient = require('../src/gateway');
const ControlIDClient = require('../src/controlid/client');

test('CacheManager: escritura atómica, preservación de timestamp y validación offline', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leftor-cache-test-'));
  const cacheFile = path.join(tmpDir, 'cache.json');

  try {
    const cache = new CacheManager(cacheFile);

    const futuro = new Date(Date.now() + 86400000).toISOString();
    const pasado = new Date(Date.now() - 86400000).toISOString();

    cache.actualizarSocio({ id: 's1', zkId: '101', nombre: 'Activo', estado: 'ACTIVO', vencimiento: futuro });
    cache.actualizarSocio({ id: 's2', zkId: '102', nombre: 'Vencido', estado: 'ACTIVO', vencimiento: pasado });
    cache.actualizarSocio({ id: 's3', zkId: '103', nombre: 'Staff', estado: 'ACTIVO', esStaff: true, vencimiento: null });
    cache.actualizarSocio({ id: 's4', zkId: '104', nombre: 'Suspendido', estado: 'SUSPENDIDO', vencimiento: futuro });

    assert.equal(cache.validarAccesoOffline('101').permitido, true);
    assert.equal(cache.validarAccesoOffline('102').permitido, false);
    assert.equal(cache.validarAccesoOffline('102').razon, 'DENEGADO_VENCIDA');
    assert.equal(cache.validarAccesoOffline('103').permitido, true);
    assert.equal(cache.validarAccesoOffline('103').razon, 'PERMITIDO_STAFF');
    assert.equal(cache.validarAccesoOffline('104').permitido, false);
    assert.equal(cache.validarAccesoOffline('104').razon, 'DENEGADO_SUSPENDIDO');
    assert.equal(cache.validarAccesoOffline('999').razon, 'DENEGADO_NO_ENCONTRADO');

    // Preservar timestamp original del tótem al encolar evento offline
    const originalTs = '2026-12-03T10:15:30.000Z';
    cache.encolarEventoOffline({ zkId: '101', resultado: 'PERMITIDO', timestamp: originalTs });
    const pendientes = cache.obtenerPendientes();
    assert.equal(pendientes.length, 1);
    assert.equal(pendientes[0].timestamp, originalTs);
    assert.equal(pendientes[0].esOffline, true);

    // Verificar que el archivo existe y no quedó .tmp residual
    assert.equal(fs.existsSync(cacheFile), true);
    assert.equal(fs.existsSync(`${cacheFile}.tmp`), false);

    cache.limpiarPendientes();
    assert.equal(cache.obtenerPendientes().length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GatewayClient: no usa clave dev hardcodeada por defecto y lee versión de package.json', () => {
  const prevKey = process.env.AGENT_API_KEY;
  delete process.env.AGENT_API_KEY;
  try {
    const gw = new GatewayClient({ url: 'https://api.leftorsport.cl' });
    assert.equal(gw.apiKey, '');
    assert.match(gw.agentVersion, /^2\.1\.0/);
  } finally {
    if (prevKey !== undefined) process.env.AGENT_API_KEY = prevKey;
  }
});

test('ControlIDClient: no usa credenciales admin por defecto (fail-closed)', () => {
  const prevUser = process.env.CONTROLID_USER;
  const prevPass = process.env.CONTROLID_PASSWORD;
  delete process.env.CONTROLID_USER;
  delete process.env.CONTROLID_PASSWORD;
  try {
    const client = new ControlIDClient({ ip: '192.168.0.100', puerto: 80 });
    assert.equal(client.user, '');
    assert.equal(client.password, '');
  } finally {
    if (prevUser !== undefined) process.env.CONTROLID_USER = prevUser;
    if (prevPass !== undefined) process.env.CONTROLID_PASSWORD = prevPass;
  }
});
