const test = require('node:test');
const assert = require('node:assert/strict');

const {
  chileTimeParts,
  isCustomerMessagingHour,
  isChatMessagingHour,
  shouldSkipAutomatedFollowUp,
  customerPausedFollowUp,
  pausedSalesReply,
} = require('../src/services/outbound-policy');

test('usa la zona America/Santiago y bloquea las 05:15', () => {
  const earlyMorning = new Date('2026-09-28T08:15:00.000Z');
  assert.equal(chileTimeParts(earlyMorning).hour, '05');
  assert.equal(isCustomerMessagingHour(earlyMorning), false);
});

test('permite desde las 09:00 hasta las 20:59 y bloquea desde las 21:00', () => {
  assert.equal(isCustomerMessagingHour(new Date('2026-09-28T12:00:00.000Z')), true);
  assert.equal(isCustomerMessagingHour(new Date('2026-09-28T23:59:00.000Z')), true);
  assert.equal(isCustomerMessagingHour(new Date('2026-09-29T00:00:00.000Z')), false);
});

test('cola del chat abre a las 08:30 con horario chileno de verano e invierno', () => {
  for (const offset of ['-03:00', '-04:00']) {
    const day = offset === '-03:00' ? '2026-10-24' : '2026-06-10';
    assert.equal(isChatMessagingHour(new Date(`${day}T08:29:59${offset}`)), false);
    assert.equal(isChatMessagingHour(new Date(`${day}T08:30:00${offset}`)), true);
    assert.equal(isChatMessagingHour(new Date(`${day}T20:59:59${offset}`)), true);
    assert.equal(isChatMessagingHour(new Date(`${day}T21:00:00${offset}`)), false);
    assert.equal(isCustomerMessagingHour(new Date(`${day}T08:30:00${offset}`)), false);
  }
});

test('no insiste cuando el cliente ya postergó la compra', () => {
  assert.equal(shouldSkipAutomatedFollowUp([
    { direction: 'inbound', content: 'Si tengo un familiar proveedor por ahora gracias !!' },
    { direction: 'outbound', content: 'Entendido María, aquí estamos.' },
    { direction: 'inbound', content: 'Eso les encargo cuando pueda!!' },
  ]), true);
});

test('no insiste después de un rechazo breve y explícito', () => {
  for (const text of ['No gracias', 'No gracias 🙏', 'No voy a querer', 'Yo aviso 👍']) {
    assert.equal(shouldSkipAutomatedFollowUp([
      { direction: 'outbound', content: '¿Quieres que prepare tu pedido?' },
      { direction: 'inbound', content: text },
    ]), true, text);
  }
});

test('no persigue a quien dijo que aún tiene huevos porque se los regalaron', () => {
  assert.equal(shouldSkipAutomatedFollowUp([
    { direction: 'outbound', content: '¿Te preparamos tu pedido?' },
    { direction: 'inbound', content: 'No aún  Me regalaron huevitos...😃' },
  ]), true);
});

test('no reactiva seguimientos después de rechazar o comprar en otro lugar', () => {
  for (const content of [
    'Por el momento no lo tomaré',
    'Ya no necesito, ya compré por otro medio',
  ]) {
    assert.equal(shouldSkipAutomatedFollowUp([
      { direction: 'outbound', content: '¿Cuántas bandejas necesitas?' },
      { direction: 'inbound', content },
    ]), true);
  }
});

test('no reabre un hilo que Diva ya cerró', () => {
  assert.equal(shouldSkipAutomatedFollowUp([
    { direction: 'inbound', content: 'Gracias' },
    { direction: 'outbound', content: '¡Hasta pronto! 😊' },
  ]), true);
});

test('permite seguimiento cuando hay interés pendiente real', () => {
  assert.equal(shouldSkipAutomatedFollowUp([
    { direction: 'inbound', content: 'Cuánto cuesta la bandeja?' },
    { direction: 'outbound', content: 'La bandeja cuesta $6.000. ¿Cuántas necesitas?' },
  ]), false);
});

test('un pedido nuevo posterior vuelve a habilitar la conversación', () => {
  assert.equal(shouldSkipAutomatedFollowUp([
    { direction: 'inbound', content: 'Por ahora gracias' },
    { direction: 'outbound', content: 'Aquí estaremos cuando lo necesites.' },
    { direction: 'inbound', content: 'Ahora sí, quiero dos bandejas' },
    { direction: 'outbound', content: 'Perfecto, ¿confirmas la dirección?' },
  ]), false);
});

test('respeta que el cliente avisará, aunque lo diga al final del mensaje', () => {
  for (const content of [
    'Sii pero no podre hoy ...veré si puedo mañana',
    'No mada solo le decía que le aviso',
    'No sé todavía, después te aviso',
    'Quiero comprar, pero yo les aviso cuando pueda',
  ]) {
    assert.equal(shouldSkipAutomatedFollowUp([
      { direction: 'inbound', content },
      { direction: 'outbound', content: 'Perfecto, quedo atento entonces. Que tengas buen día 🙌' },
    ]), true, content);
    assert.match(pausedSalesReply(content, false), /pendiente de tu mensaje/);
  }
});

test('aclara una confusión sin volver a pedir datos y permite una compra posterior', () => {
  const history = [
    { direction: 'inbound', content: 'Le aviso' },
    { direction: 'outbound', content: '¿Confirmamos tu pedido para hoy?' },
    { direction: 'inbound', content: '¿Qué pedido?' },
  ];
  assert.equal(customerPausedFollowUp(history), true);
  assert.equal(shouldSkipAutomatedFollowUp(history), true);
  assert.match(pausedSalesReply('¿Qué pedido?', false), /no hay un pedido en curso/);
  assert.match(pausedSalesReply('Jajaja ..nose cr4o que te equivocaste', true), /Me adelanté/);
  assert.equal(pausedSalesReply('¿Usas respuestas con IA?', true), 'Sí, soy el asistente virtual de Diez Ríos 😊');
  assert.equal(pausedSalesReply('Gracias', true), '');
  assert.equal(pausedSalesReply('¿Cuánto cuesta una caja XL?', true), null);
  assert.equal(pausedSalesReply('Quiero dos bandejas para mañana', true), null);
  assert.equal(shouldSkipAutomatedFollowUp([
    ...history,
    { direction: 'inbound', content: 'Quiero dos bandejas para mañana' },
  ]), false);
});

test('distingue al cliente que avisará de una solicitud de aviso o un dato nuevo', () => {
  for (const content of ['¿Me avisas si hay reparto mañana?', 'Te aviso que ya transferí']) {
    assert.equal(pausedSalesReply(content, false), null);
    assert.equal(shouldSkipAutomatedFollowUp([{ direction: 'inbound', content }]), false);
  }
});
