const test = require('node:test');
const assert = require('node:assert/strict');
const { load, handler, response, noop } = require('./helpers.cjs');

function fixture({ state = 'disconnected', upstream = { pairingCode: 'WZYEH1YY' }, phone = '56949162274' } = {}) {
  const calls = [];
  const router = load('src/routes/settings.js', {
    '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
    '../db/database': {
      normalizePhone: value => String(value ?? '').replace(/\D/g, ''),
      createWhatsappChannel: async (_org, data) => ({ id: 3, phone_number: data.phoneNumber, evolution_api_key: 'hidden', webhook_token: 'hidden' }),
    },
    '../services/evolution-connection': {
      refreshChannel: async (org, id) => {
        assert.equal(org, 1);
        assert.equal(id, 3);
        return { channel: { id, phone_number: phone }, state };
      },
    },
    '../services/evolution-whatsapp': {
      getConnectionState: async () => { throw Object.assign(new Error(), { response: { status: 404 } }); },
      normalizeConnectionState: () => 'pending',
      createInstance: async (_config, options) => { calls.push(['create', options?.number]); return { qrcode: upstream }; },
      getConnectQr: async (_config, options) => { calls.push(['connect', options?.number]); return upstream; },
    },
  });
  const post = async (path, body) => {
    const res = response();
    await handler(router, 'post', path)({ orgId: 1, params: { id: '3' }, body }, res);
    return res;
  };
  return { calls, post };
}

test('pairing uses the registered phone and returns only the code', async () => {
  const f = fixture({ upstream: { pairingCode: 'WZYEH1YY', base64: 'qr', token: 'secret' } });
  const res = await f.post('/whatsapp/channels/3/pairing-code', { phoneNumber: '56999999999' });
  assert.equal(res.code, 200);
  assert.equal(res.body.data.pairingCode, 'WZYEH1YY');
  assert.doesNotMatch(JSON.stringify(res.body), /base64|token|secret/);
  assert.deepEqual(f.calls, [['connect', '56949162274']]);
});

test('connected instances are left alone and existing channels without a phone can specify one', async () => {
  const connected = fixture({ state: 'connected' });
  const linked = await connected.post('/whatsapp/channels/3/pairing-code');
  assert.equal(linked.body.data.state, 'connected');
  assert.deepEqual(connected.calls, []);

  const legacy = fixture({ phone: null });
  assert.equal((await legacy.post('/whatsapp/channels/3/pairing-code')).code, 400);
  assert.equal((await legacy.post('/whatsapp/channels/3/pairing-code', { phoneNumber: '+56 9 4916 2274' })).code, 200);
  assert.deepEqual(legacy.calls, [['connect', '56949162274']]);
});

test('an active QR is reported without attempting to log out the instance', async () => {
  const f = fixture({ state: 'connecting', upstream: { base64: 'qr', pairingCode: null } });
  const res = await f.post('/whatsapp/channels/3/pairing-code');
  assert.equal(res.code, 409);
  assert.match(res.body.error, /espera a que expire/);
  assert.deepEqual(f.calls, [['connect', '56949162274']]);
});

test('new channels start in the selected mode and preserve QR as default', async () => {
  const f = fixture({ upstream: { pairingCode: 'WZYEH1YY', base64: 'qr' } });
  const channel = { name: 'Ventas', phoneNumber: '+56 9 4916 2274', evolutionApiUrl: 'https://evolution.example', evolutionApiKey: 'test-key', evolutionInstance: 'ventas' };
  const code = await f.post('/whatsapp/channels', { ...channel, pairingMethod: 'code' });
  assert.equal(code.code, 200);
  assert.equal(code.body.data.pairingCode, 'WZYEH1YY');
  assert.equal(code.body.data.qr, null);
  assert.doesNotMatch(JSON.stringify(code.body), /hidden/);
  const qr = await f.post('/whatsapp/channels', channel);
  assert.equal(qr.body.data.qr.base64, 'qr');
  assert.deepEqual(f.calls, [['create', '56949162274'], ['create', undefined]]);
});
