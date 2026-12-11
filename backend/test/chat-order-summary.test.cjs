const test = require('node:test');
const assert = require('node:assert/strict');
const { load, handler, response, noop } = require('./helpers.cjs');
const { addDays, todayISOChile } = require('../src/services/business-date');

const conversation = { id: 8, phone_number: '56900000000', whatsapp_channel_id: 4, contact_name: 'Cliente de prueba' };
const channel = { id: 4, provider: 'evolution' };
const item = { productId: 2, title: 'Bandeja', price: 3000, quantity: 2 };
const order = { id: 42 };

function setup(t, { queued = null, send = () => ({ key: { id: 'wa42' } }), save = message => message,
  chatChannel = channel, orderNotices } = {}) {
  const create = t.mock.fn(async () => order);
  const defer = t.mock.fn(async () => queued);
  const transport = t.mock.fn(send);
  const saveMessage = t.mock.fn(save);
  const emit = t.mock.fn();
  const io = { to: room => { assert.equal(room, 'org_3'); return { emit }; } };
  const router = load('src/routes/conversations.js', {
    '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
    './whatsapp-history-import': noop,
    '../db/database': {
      getPool: () => ({}),
      getConversationById: async () => conversation, getContact: async () => null,
      getWhatsappChannel: async (orgId, channelId) => {
        assert.deepEqual([orgId, channelId], [3, channel.id]);
        return chatChannel;
      },
      createOrder: create, saveMessage, updateConversationLastMessage: async () => {},
    },
    '../services/outbound-message-queue': { deferOutsideHours: defer },
    ...(orderNotices && { '../services/order-notices': orderNotices }),
    '../services/whatsapp-provider': load('src/services/whatsapp-provider.js', {
      './evolution-whatsapp': { sendTextMessage: transport },
    }),
  });
  router.setSocketIO(io);
  async function submit(body = {}, code = 200) {
    const res = response();
    await handler(router, 'post', '/8/orders')({
      orgId: 3, userId: 6, params: { id: '8' }, body: { items: [item], ...body },
    }, res);
    assert.equal(res.code, code);
    if (code !== 200) return res.body;
    assert.equal(res.body.success, true);
    assert.equal(res.body.order, order);
    assert.equal(create.mock.callCount(), 1);
    return res.body;
  }
  return { submit, create, defer, transport, saveMessage, emit, io };
}

test('pedido del chat: envía un resumen por el WhatsApp del chat y publica el mensaje confirmado', async t => {
  const { submit, defer, transport, saveMessage, emit, io } = setup(t);
  const result = await submit();
  assert.equal(result.summaryWarning, undefined);
  assert.equal(defer.mock.calls[0].arguments[0].io, io);
  assert.equal(transport.mock.callCount(), 1);
  const [phone, text, config] = transport.mock.calls[0].arguments;
  assert.equal(phone, conversation.phone_number);
  assert.equal(config, channel);
  assert.match(text, /Pedido #DR-42/);
  assert.match(text, /Bandeja x2/);
  assert.match(text, /Total: \$6\.000/);
  const message = saveMessage.mock.calls[0].arguments[0];
  assert.equal(message.content, text);
  assert.equal(message.whatsappMessageId, 'wa42');
  assert.equal(emit.mock.calls[0].arguments[0], 'new_message_3');
  assert.equal(emit.mock.calls[0].arguments[1].message, message);
});

test('pedido fuera de horario: programa un solo resumen para el canal del chat', async t => {
  const { submit, defer, transport, saveMessage, io } = setup(t, { queued: { id: 14 } });
  assert.equal((await submit()).queued, true);
  assert.equal(defer.mock.callCount(), 1);
  const input = defer.mock.calls[0].arguments[0];
  assert.equal(input.io, io);
  assert.equal(input.sendingProvider, channel.provider);
  assert.equal(input.createdBy, 6);
  assert.equal(input.conversationId, conversation.id);
  assert.match(input.text, /Pedido #DR-42/);
  assert.equal(transport.mock.callCount(), 0);
  assert.equal(saveMessage.mock.callCount(), 0);
});

test('el aviso transaccional recibe el canal y la conversación donde se creó el pedido', async t => {
  const sendNotice = t.mock.fn(async () => ({ queued: true }));
  const { submit, defer, transport } = setup(t, { orderNotices: { enabled: async () => true, send: sendNotice } });
  assert.equal((await submit()).queued, true);
  assert.equal(sendNotice.mock.callCount(), 1);
  const [orgId, recipient, options] = sendNotice.mock.calls[0].arguments;
  assert.equal(orgId, 3);
  assert.equal(recipient.phone, conversation.phone_number);
  assert.equal(options.chat.conversation, conversation);
  assert.equal(options.chat.config, channel);
  assert.equal(options.queueRef.key, 'summary:42');
  assert.equal(options.respectSendingHours, true);
  assert.match(options.details, /Total: \$6\.000/);
  assert.equal(defer.mock.callCount() + transport.mock.callCount(), 0);
});

test('si falta la línea del chat, el pedido se guarda y se informa que el resumen sigue pendiente', async t => {
  const sendNotice = t.mock.fn();
  const { submit, defer, transport } = setup(t, { chatChannel: null,
    orderNotices: { enabled: async () => true, send: sendNotice } });
  assert.match((await submit()).summaryWarning, /canal de WhatsApp de este chat/);
  assert.equal(sendNotice.mock.callCount() + defer.mock.callCount() + transport.mock.callCount(), 0);
});

test('pedido sin resumen: omite la cola y el envío', async t => {
  const { submit, defer, transport } = setup(t);
  await submit({ sendSummary: false });
  assert.equal(defer.mock.callCount(), 0);
  assert.equal(transport.mock.callCount(), 0);
});

test('la fecha programada se guarda al crear el pedido y se añade al resumen del chat', async t => {
  const deliveryDate = addDays(todayISOChile(), 3);
  const { submit, create, transport } = setup(t);
  await submit({ deliveryDate });
  assert.equal(create.mock.calls[0].arguments[0].deliveryDate, deliveryDate);
  const formattedDate = new Date(`${deliveryDate}T12:00:00Z`).toLocaleDateString('es-CL', { dateStyle: 'long', timeZone: 'UTC' });
  assert.ok(transport.mock.calls[0].arguments[1].includes(`Entrega programada para el ${formattedDate}.`));
});

test('una fecha pasada o inválida no crea un pedido', async t => {
  const { submit, create, transport } = setup(t);
  for (const deliveryDate of [addDays(todayISOChile(), -1), '2099-02-30']) {
    assert.match((await submit({ deliveryDate }, 400)).error, /fecha de entrega válida/);
  }
  assert.equal(create.mock.callCount() + transport.mock.callCount(), 0);
});

test('preparar desde el chat excluye mensajes anteriores al último pedido guardado', async t => {
  const messages = [
    { id: 1, created_at: '2026-12-10T18:00:00Z' },
    { id: 2, created_at: '2026-12-11T18:00:00Z' },
  ];
  const prepareFromChat = t.mock.fn(async () => ({ items: [] }));
  const createOrder = t.mock.fn();
  const router = load('src/routes/conversations.js', {
    '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
    './whatsapp-history-import': noop,
    '../db/database': {
      getConversationById: async () => conversation, getMessagesByConversation: async () => messages, createOrder,
      getPool: () => ({ query: async () => ({ rows: [{ created_at: '2026-12-11T16:00:00Z' }] }) }),
    },
    '../services/order-product-catalog': { getOrderProductCatalog: async () => [item] },
    '../services/manual-order-chat': { prepareFromChat },
  });
  const res = response();
  await handler(router, 'post', '/8/orders/prepare-from-chat')({ orgId: 3, params: { id: '8' } }, res);
  assert.equal(res.code, 200);
  assert.equal(prepareFromChat.mock.calls[0].arguments[0].length, 1);
  assert.equal(prepareFromChat.mock.calls[0].arguments[0][0].id, 2);
  assert.equal(createOrder.mock.callCount(), 0);
});

test('WhatsApp rechaza el resumen: confirma el pedido y avisa sin registrar un envío exitoso', async t => {
  const { submit, saveMessage } = setup(t, { send() { throw Object.assign(new Error(), { is24hWindow: true }); } });
  assert.match((await submit()).summaryWarning, /ventana de WhatsApp/);
  assert.equal(saveMessage.mock.callCount(), 0);
});

test('WhatsApp sin identificador: confirma el pedido y avisa que el envío es incierto', async t => {
  const { submit, saveMessage } = setup(t, { send: () => ({}) });
  assert.match((await submit()).summaryWarning, /confirmar el envío/);
  assert.equal(saveMessage.mock.callCount(), 0);
});

test('si falla el registro después del envío, indica que WhatsApp ya aceptó el resumen', async t => {
  const { submit, transport } = setup(t, { save() { throw new Error('sin conexión'); } });
  assert.match((await submit()).summaryWarning, /WhatsApp aceptó el resumen/);
  assert.equal(transport.mock.callCount(), 1);
});
