const test = require('node:test');
const assert = require('node:assert/strict');
const { load, handler, response, noop } = require('./helpers.cjs');
const evolution = require('../src/services/evolution-whatsapp');

const channel = { id: 12, provider: 'evolution', phone_number: '56923772949' };
const providerError = (status, message) => ({
  code: 'ERR_BAD_RESPONSE',
  response: { status, data: { response: { message } } },
});

function diagnostics(getConnectionState) {
  return load('src/services/evolution-send-diagnostics.js', {
    './evolution-whatsapp': { ...evolution, getConnectionState },
  });
}

test('un 500 genérico se identifica como desconexión solo si Evolution la confirma', async () => {
  for (const [state, expected] of [['close', 'EVOLUTION_DISCONNECTED'], ['open', 'EVOLUTION_SEND_UNCONFIRMED']]) {
    const { diagnoseSendError } = diagnostics(async (_config, options) => {
      assert.equal(options.timeout, 2500);
      return { instance: { state } };
    });
    const result = await diagnoseSendError(providerError(500, 'Internal Server Error'), channel);
    assert.equal(result.code, expected);
    assert.equal(result.providerStatus, 500);
    assert.match(result.message, /2949/);
  }
});

test('identifica rechazo de número, credenciales, límite y timeout sin reemplazar el diagnóstico por un chequeo de conexión', async () => {
  const { diagnoseSendError } = diagnostics(() => assert.fail('Chequeo innecesario'));
  for (const [error, code] of [
    [providerError(400, [{ exists: false, number: '56911112222' }]), 'EVOLUTION_INVALID_RECIPIENT'],
    [providerError(401, 'Unauthorized'), 'EVOLUTION_AUTH_FAILED'],
    [providerError(500, 'Connection Closed'), 'EVOLUTION_DISCONNECTED'],
    [providerError(429, 'Too Many Requests'), 'EVOLUTION_RATE_LIMITED'],
    [{ code: 'ECONNABORTED' }, 'EVOLUTION_TIMEOUT'],
  ]) {
    assert.equal((await diagnoseSendError(error, channel)).code, code);
  }
});

test('el chat devuelve una referencia común con el registro sin exponer la respuesta original ni guardar un envío fallido', async () => {
  const logs = [];
  const router = load('src/routes/conversations.js', {
    '../db/database': {
      getConversationById: async () => ({ id: 21, whatsapp_channel_id: 12, phone_number: '56911112222' }),
      getWhatsappChannel: async () => channel,
      saveMessage: () => assert.fail('Se guardó un envío fallido'),
    },
    '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
    '../services/whatsapp-provider': {
      sendTextMessage: async () => { throw providerError(500, 'detalle privado del proveedor'); },
    },
    '../services/evolution-send-diagnostics': diagnostics(async () => { throw Error('servicio inaccesible'); }),
  }, { console: { error: (_tag, record) => logs.push(JSON.parse(record)) } });
  const res = response();
  await handler(router, 'post', '/21/messages')({
    params: { id: '21' }, orgId: 1, body: { text: 'texto privado' },
  }, res);
  assert.equal(res.code, 502);
  assert.equal(res.body.error, 'EVOLUTION_SEND_UNCONFIRMED');
  assert.equal(logs[0].connectionState, 'unverified');
  assert.equal(logs[0].reference, res.body.reference);
  assert.ok(res.body.message.includes(res.body.reference));
  assert.doesNotMatch(JSON.stringify([res.body, logs]), /detalle privado|texto privado|56911112222/);
});
