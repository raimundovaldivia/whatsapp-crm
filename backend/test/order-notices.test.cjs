const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./helpers.cjs');

function fixture({ compose, defer, pool, account } = {}) {
  const requests = [];
  const sends = []; // Avisos preparados para la cola; el transporte se prueba con PostgreSQL.
  const notices = load('src/services/order-notices.js', {
    '../db/database': {
      normalizePhone: value => value.replace(/\D/g, ''),
      getEvolutionWhatsappChannel: async () => ({ id: 5, status: 'connected', provider: 'evolution' }),
      upsertConversation: async () => ({ id: 20 }),
      getPool: () => pool || ({ query: async sql => ({ rows: sql.includes('INSERT INTO web_order_notice_wordings') ? [{ wording_hash: 'ok' }] : [] }) }),
      saveMessage: async record => record, updateConversationLastMessage: async () => {},
    },
    './ai-provider': {
      modelFor: () => 'modelo-prueba',
      client: { messages: { create: async request => { requests.push(request); return compose(request); } } },
      responseText: result => result,
    },
    './transfer-details': { getTransferDetails: async orgId => {
      assert.equal(orgId, 1);
      return account;
    } },
    './order-notice-queue': { existing: async () => null, enqueue: async input => {
      if (defer) await defer(input);
      sends.push(input.text);
      return { queued: true, sent: false, provider: 'evolution', text: input.text, conversationId: input.conversationId };
    } },
  });
  return { notices, requests, sends };
}

test('un solo aviso de entrega incluye el saldo, la cuenta y la solicitud de comprobante', async () => {
  const account = 'Titular de prueba\n76.123.456-7\nBanco de prueba\nCuenta Vista\n123456\npagos@example.test';
  const { notices, requests, sends } = fixture({ account, compose: () => 'Registramos la entrega de PEDIDO.' });
  const stop = { phone: '56911112222', orderName: '#DR-10' };

  for (const [method, label] of [['transferencia', 'transferencia'], ['mixto', 'efectivo y transferencia']]) {
    const { text } = await notices.send(1, stop, { kind: 'entregado', paymentMethod: method, transferBalance: 8000 });
    assert.equal(text, `Registramos la entrega de #DR-10.\nMedio de pago registrado: ${label}\nMonto a pagar por transferencia: $8.000\n\n${account}\n\nPor favor, envíanos el comprobante de la transferencia por este chat.`);
  }
  assert.equal(sends.length, 2);
  assert.doesNotMatch(JSON.stringify(requests), /8000|123456|example\.test/);

  for (const [paymentMethod, transferBalance] of [['efectivo', 8000], ['transferencia', 0], [null, 0]]) {
    const result = await notices.send(1, stop, { kind: 'entregado', paymentMethod, transferBalance });
    assert.doesNotMatch(result.text, /Monto a pagar|Cuenta Vista|comprobante/);
  }
});

test('una entrega prepagada confirma la entrega y agradece sin solicitar el pago', async () => {
  const { notices, requests, sends } = fixture();
  await notices.send(1, { phone: '56911112222', customerName: 'Ana Soto', orderName: '#DR-42' }, {
    kind: 'entregado', prepaid: true, paymentMethod: 'transferencia', transferBalance: 9000,
  });
  assert.deepEqual(sends, ['Hola, Ana 😊 Confirmamos la entrega de tu pedido #DR-42. ¡Gracias por comprar en Diez Ríos! 🥚']);
  assert.equal(requests.length, 0);
});

test('un comprobante en revisión se reconoce en el aviso de entrega sin pedir otro ni confirmar el pago', async () => {
  const { notices, requests, sends } = fixture();
  await notices.send(1, { phone: '56911112222', orderName: '#DR-42' }, {
    kind: 'entregado', receiptUnderReview: true, paymentMethod: 'transferencia', transferBalance: 9000,
  });
  assert.match(sends[0], /entrega de tu pedido #DR-42/);
  assert.match(sends[0], /Recibimos un comprobante y lo estamos revisando/);
  assert.doesNotMatch(sends[0], /Monto a pagar|Cuenta Vista|envíanos|pago confirmado|\$9\.000/i);
  assert.equal(requests.length, 0);
});

test('un solo aviso de entrega prepagada identifica todos los pedidos de una parada', async () => {
  const { notices, sends } = fixture();
  await notices.send(1, { phone: '56911112222', orderName: '#DR-42 · #DR-43' }, {
    kind: 'entregado', prepaid: true, orderCount: 2,
  });
  assert.match(sends[0], /entrega de tus pedidos #DR-42 · #DR-43/);
  assert.doesNotMatch(sends[0], /comprobante|Monto a pagar/i);
});

test('una entrega parcial con comprobante en revisión conserva el aviso de lo pendiente y omite el cobro', async () => {
  const { notices, sends } = fixture({ compose: () => 'Entregamos parte de PEDIDO. Lo pendiente quedó para FECHA.' });
  await notices.send(1, { phone: '56911112222', orderName: '#DR-42' }, {
    kind: 'partial', receiptUnderReview: true, paymentMethod: 'transferencia',
    transferBalance: 9000, fields: { FECHA: '03-02-2099' },
  });
  assert.match(sends[0], /Entregamos parte de #DR-42.*03-02-2099/);
  assert.doesNotMatch(sends[0], /Confirmamos la entrega|Monto a pagar|envíanos el comprobante/i);
});

test('la IA redacta el cobro y los datos de transferencia y el importe se insertan del registro', async () => {
  const { notices, sends, requests } = fixture({ compose: () => 'NOMBRE, ¿nos ayudas a verificar el pago de PEDIDO por TOTAL?' });
  const { text } = await notices.send(1, { phone: '56911112222', customerName: 'Ana Soto', orderName: '#DR-828' },
    { kind: 'charge', fields: { TOTAL: '$19.000' }, details: 'Cuenta de prueba 123456' });
  assert.deepEqual(sends, ['Ana, ¿nos ayudas a verificar el pago de #DR-828 por $19.000?\nCuenta de prueba 123456']);
  assert.equal(text, sends[0]);
  assert.doesNotMatch(JSON.stringify(requests), /19\.000|123456|828|Ana Soto|56911112222/);
});

test('un recordatorio con varias etapas identifica los pedidos en un solo aviso y exige «por favor» en la tercera', async () => {
  const firstDraft = '¿Nos compartes el comprobante de PRIMERA? ¿Alcanzaste a ver el mensaje por SEGUNDA? Envíanos el comprobante de TERCERA.';
  const validDraft = '¿Nos compartes el comprobante de PRIMERA? ¿Alcanzaste a ver el mensaje por SEGUNDA? Envíanos, por favor, el comprobante de TERCERA.';
  let attempts = 0;
  const { notices, requests, sends } = fixture({ compose: () => attempts++ === 0 ? firstDraft : validDraft });
  const result = await notices.send(1, { phone: '56911112222' }, {
    kind: 'charge_reminder',
    fields: { PRIMERA: '#DR-321, #DR-324', SEGUNDA: '#DR-533', TERCERA: '#DR-699' },
  });
  assert.equal(result.queued, true);
  assert.equal(requests.length, 2);
  assert.equal(sends.length, 1);
  assert.match(sends[0], /comprobante de #DR-321, #DR-324\?/);
  assert.match(sends[0], /ver el mensaje por #DR-533\?/);
  assert.match(sends[0], /por favor, el comprobante de #DR-699/);
  assert.doesNotMatch(JSON.stringify(requests), /#DR-|56911112222/);
});

test('la cobranza diaria usa el texto alternativo tras cuatro borradores inválidos', async () => {
  const queued = [];
  const { notices, requests } = fixture({
    compose: () => 'Paga $19.000 aquí.',
    defer: async input => { queued.push(input); },
  });
  const ref = { key: 'daily-charge:2026-12-15', dailyDay: '2026-12-15' };
  const result = await notices.send(1, { phone: '56911112222', customerName: 'Ana Soto' }, {
    kind: 'charge_reminder',
    fields: { PRIMERA: '#DR-321, #DR-324', SEGUNDA: '#DR-533', TERCERA: '#DR-699' },
    queueRef: ref,
    respectSendingHours: true,
  });
  assert.equal(requests.length, 4);
  assert.equal(result.queued, true);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].respectSendingHours, true);
  assert.equal(queued[0].ref.key, ref.key);
  assert.match(result.text, /^Hola, Ana\. ¿Nos compartes el comprobante de transferencia para #DR-321, #DR-324\?/);
  assert.match(result.text, /mensaje anterior sobre el comprobante de #DR-533\?/);
  assert.match(result.text, /por favor, el comprobante de #DR-699\./);
  assert.doesNotMatch(result.text, /\$|\bpaga\b/i);
});

test('un recordatorio manual conserva la validación de redacción', async () => {
  const { notices, sends } = fixture({ compose: () => 'Borrador sin los marcadores.' });
  await assert.rejects(notices.send(1, { phone: '56911112222' }, {
    kind: 'charge_reminder',
    fields: { PRIMERA: '#DR-321' },
  }), { code: 'AI_NOTICE_INVALID' });
  assert.equal(sends.length, 0);
});

test('el resumen de compra generado conserva el horario de envío y el canal Evolution al encolar', async () => {
  const queued = [];
  const { notices, sends } = fixture({ compose: () => 'Registramos tu pedido PEDIDO.', defer: async args => { queued.push(args); return { id: 9 }; } });
  const result = await notices.send(1, { phone: '56911112222', orderName: '#DR-20' }, {kind: 'order_summary', respectSendingHours: true, details: '2 bandejas — $14.000'});
  assert.equal(result.queued, true);
  assert.equal(result.sent, false);
  assert.equal(queued[0].conversationId, 20);
  assert.equal(queued[0].respectSendingHours, true);
  assert.equal(result.provider, 'evolution');
  assert.ok(queued[0].text.endsWith('2 bandejas — $14.000'));
  assert.equal(sends.length, 1);
});

test('ningún identificador de redes sociales se transforma en un número de cliente', async () => {
  const { notices, sends, requests } = fixture();
  await assert.rejects(notices.send(1, { phone: 'instagram:1234567890' }, { kind: 'entregado' }), { code: 'NO_PHONE' });
  assert.equal(sends.length + requests.length, 0);
});

test('el resumen conserva el chat original aunque la tienda tenga otra línea predeterminada', async () => {
  const queued = [];
  const { notices } = fixture({ compose: () => 'Registramos tu pedido PEDIDO.', defer: input => queued.push(input) });
  await notices.send(1, { phone: '56911112222', orderName: '#DR-42' }, {
    kind: 'order_summary',
    chat: { conversation: { id: 21 }, config: { id: 6, provider: 'evolution' } },
  });
  assert.equal(queued.length, 1);
  assert.equal(queued[0].conversationId, 21);
  assert.equal(queued[0].channelId, 6);
});

test('si falla la redacción, el resumen del chat usa los datos del pedido guardado', async () => {
  const { notices } = fixture({ compose: () => { throw new Error('IA no disponible'); } });
  const result = await notices.send(1, { phone: '56911112222', orderName: '#DR-42' }, {
    kind: 'order_summary', details: 'Total: $14.000',
    chat: { conversation: { id: 21 }, config: { id: 6, provider: 'evolution' } },
  });
  assert.equal(result.conversationId, 21);
  assert.match(result.text, /pedido #DR-42/);
  assert.match(result.text, /Total: \$14\.000/);
});

async function noticeDatabase(t) {
  const { PGlite } = require('@electric-sql/pglite');
  const engine = new PGlite();
  t.after(() => engine.close());
  class Pool {
    async connect() { return { query: sql => engine.exec(sql), release() {} }; }
    async end() {}
  }
  await load('src/db/setup.js', { pg: { Pool } }).setupDatabase();
  await engine.exec("INSERT INTO organizations (id, name, slug) VALUES (1, 'Diez Ríos', 'diez-rios')");
  return engine;
}

test('dos compras web simultáneas reservan redacciones distintas incluso con otros nombres y pedidos', async t => {
  const engine = await noticeDatabase(t);
  const original = 'NOMBRE, recibimos tu compra PEDIDO.';
  const revised = '¡Gracias por tu pedido PEDIDO, NOMBRE! Te confirmaremos el despacho.';
  const candidates = [original, '¡NOMBRE! Recibimos tu compra PEDIDO ✅', revised];
  const { notices, sends, requests } = fixture({ pool: engine, compose: () => candidates.shift() || original });
  const send = (phone, customerName, orderName) => notices.send(1, { phone, customerName, orderName },
    { kind: 'web_order', details: 'Total: $14.000' });
  const results = await Promise.all([
    send('56911112222', 'Ana Soto', '#DR-10'),
    send('56933334444', 'Luis Vera', '#DR-11'),
  ]);
  assert.ok(results.every(result => result.queued && !result.sent));
  assert.equal(sends.filter(text => /recibimos tu compra/i.test(text)).length, 1);
  assert.equal(sends.filter(text => /Gracias por tu pedido/.test(text)).length, 1);
  assert.match(requests.at(-1).messages[0].content, /redacciones ya usadas/);
  await assert.rejects(send('56955556666', 'Luz Mora', '#DR-12'), { code: 'AI_NOTICE_INVALID' });
  assert.equal(sends.length, 2);
  assert.doesNotMatch(JSON.stringify(requests), /Ana|Luis|Luz|DR-1|14\.000|56911112222/);
});

test('las entregas por transferencia y sus avisos de cobro requieren redacción nueva para cada cliente', async t => {
  const pool = await noticeDatabase(t);
  const cases = [
    ['entregado', 'transferencia', {}, 'NOMBRE, registramos la entrega de PEDIDO.'],
    ['partial', 'mixto', { FECHA: '03-02-2099' }, 'NOMBRE, entregamos parte de PEDIDO. Lo pendiente quedó para FECHA.'],
    ['charge', null, { TOTAL: '$14.000' }, 'NOMBRE, ¿nos ayudas a verificar TOTAL por PEDIDO?'],
    ['voucher', null, { TOTAL: '$14.000' }, 'NOMBRE, ¿tienes el comprobante de PEDIDO por TOTAL?'],
  ];
  for (const [kind, paymentMethod, fields, original] of cases) {
    const candidates = [original, original, 'Gracias por escribirnos. ' + original];
    const { notices, sends, requests } = fixture({ pool, compose: () => candidates.shift() || original });
    const options = { kind, paymentMethod, fields };
    const one = { phone: '56911112222', customerName: 'Ana', orderName: '#DR-10' };
    const two = { phone: '56933334444', customerName: 'Luis', orderName: '#DR-11' };
    await notices.send(1, one, options);
    await notices.send(1, two, { ...options, fields: fields.TOTAL ? { TOTAL: '$18.000' } : fields });
    assert.equal(requests.length, 3, kind);
    assert.match(sends[1], /^Gracias por escribirnos/);
    if (paymentMethod) assert.ok(sends[1].endsWith(paymentMethod === 'mixto'
      ? 'Medio de pago registrado: efectivo y transferencia' : 'Medio de pago registrado: transferencia'));
    if (fields.TOTAL) assert.ok(sends[1].includes('$18.000'));
    await assert.rejects(notices.send(1, one, options), { code: 'AI_NOTICE_INVALID' });
    assert.equal(sends.length, 2);
  }
});

test('el aviso de consolidación descarta la frase reportada y reserva las nuevas redacciones entre clientes', async t => {
  const pool = await noticeDatabase(t);
  const original = 'Hola NOMBRE, el repartidor ya tiene tu PEDIDO. Responde por este chat para coordinar la entrega.';
  const first = 'NOMBRE, nuestro repartidor lleva tu pedido PEDIDO. Puedes escribirnos aquí para coordinar.';
  const next = 'Para coordinar la entrega del pedido PEDIDO, NOMBRE, puedes responder aquí. Ya lo tiene el repartidor.';
  const candidates = [original, first, first, next];
  const { notices, sends } = fixture({ pool, compose: () => candidates.shift() || first });
  const options = { kind: 'delivery_consolidated', trackingUrl: 'https://example.test/seguimiento/prueba' };
  await notices.send(1, { phone: '56911112222', customerName: 'Berta', orderName: '#DR-836' }, options);
  await notices.send(1, { phone: '56933334444', customerName: 'Ana', orderName: '#DR-837' }, options);
  assert.equal(sends.length, 2);
  assert.match(sends[0], /nuestro repartidor lleva tu pedido #DR-836/);
  assert.match(sends[1], /Para coordinar la entrega del pedido #DR-837/);
  assert.ok(sends.every(text => text.endsWith(options.trackingUrl)));
});
