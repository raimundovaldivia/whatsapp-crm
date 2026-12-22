const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./helpers.cjs');

const {
  normalizeInboundText,
  isLikelyAutomaticReply,
  isGiftedStockReply,
  isBareLinkMessage,
  isMarketingOptOut,
  isPurchaseDecline,
} = require('../src/services/inbound-message-policy');

test('la instrucción de baja funciona en mensajes agrupados y no captura menciones casuales', () => {
  for (const value of ['SALIR', 'Salir por favor.', 'Gracias\n ¡SALIR!', 'No me envíen más publicidad', 'Quiero dejar de recibir avisos']) {
    assert.equal(isMarketingOptOut(value), true, value);
  }
  for (const value of ['¿A qué hora va a salir el reparto?', 'Si baja el precio, quiero dos', 'No quiero huevos']) {
    assert.equal(isMarketingOptOut(value), false, value);
  }
});

test('una alternativa de compra o una consulta conserva el pedido abierto', () => {
  for (const value of ['No quiero huevos XL, quiero L', 'No quiero huevos, pero quiero queso', 'No quiero huevos\nQuiero manjar', '¿Y si no quiero huevos?', 'No quiero huevos para hoy, ¿reparten mañana?']) {
    assert.equal(isPurchaseDecline(value), false, value);
  }
});

test('Evolution registra la baja aunque el chat esté en modo humano', async () => {
  const events = [];
  const conversation = { id: 12, organization_id: 7, phone_number: '56911111111', agent_mode: 'human' };
  const db = {
    upsertConversation: async () => conversation,
    saveMessage: async () => ({ id: 34 }),
    updateConversationLastMessage: async () => {},
    getConversationById: async () => conversation,
    getSetting: async () => assert.fail('La baja debe gestionarse antes de consultar la configuración del bot'),
    setContactOptOut: async (...args) => events.push(args),
    updatePipelineState: async (id, state, draft) => {
      events.push([id, state, Object.keys(draft).length]);
    },
  };
  const service = load('src/services/inbound-text.js', { '../db/database': db });
  await service.processInboundText({
    org: { id: 7 }, whatsappConfig: { provider: 'evolution' }, whatsappChannelId: 1,
    parsed: { from: conversation.phone_number, text: 'Salir', messageId: 'test-inbound-34' },
    scheduleResponse: () => assert.fail('La baja no tiene que esperar en la cola del bot'),
  });
  assert.deepEqual(events, [[7, '56911111111', true], [12, 'opted_out', 0]]);
});

test('Evolution conserva el modo humano tras un agradecimiento y una aclaración inmediata', async () => {
  const humanReplyAt = Date.now() - 7 * 60_000;
  const conversation = {
    id: 12, organization_id: 7, phone_number: '56911111111',
    agent_mode: 'human', agent_mode_changed_at: new Date(humanReplyAt),
    last_message_at: new Date(humanReplyAt), pipeline_state: 'collecting_order',
  };
  const history = [{ direction: 'outbound', content: 'Lo anotamos para hoy', sent_by: 'human' }];
  const modeChanges = [];
  const pendingReplies = [];
  let lastHumanReplyMinutes = 7;
  const db = {
    upsertConversation: async () => ({ ...conversation }),
    saveMessage: async message => {
      history.push({ direction: message.direction, content: message.content });
      return { id: history.length };
    },
    updateConversationLastMessage: async () => { conversation.last_message_at = new Date(); },
    getConversationById: async () => ({ ...conversation }),
    getLastMessages: async () => history,
    minutesSinceLastHumanReply: async () => lastHumanReplyMinutes,
    setAgentMode: async (_, mode) => {
      modeChanges.push(mode);
      conversation.agent_mode = mode;
      return true;
    },
  };
  const service = load('src/services/inbound-text.js', {
    '../db/database': db,
    './notifications': {
      notifyAdminHumanPendingReply: async (_orgId, _conversation, text) => pendingReplies.push(text),
    },
  });
  const inbound = (text, messageId) => service.processInboundText({
    org: { id: 7 }, whatsappConfig: { provider: 'evolution' }, whatsappChannelId: 1,
    parsed: { from: conversation.phone_number, text, messageId, type: 'text' },
    scheduleResponse: () => assert.fail('El bot no debe programar una respuesta'),
  });

  await inbound('Perfecto, gracias!', 'thanks');
  assert.equal(conversation.agent_mode, 'human');
  assert.deepEqual(pendingReplies, []);

  await inbound('Estaré a partir de las 18:00 en el depa', 'delivery-time');
  assert.equal(conversation.agent_mode, 'human');
  assert.deepEqual(modeChanges, []);
  assert.deepEqual(pendingReplies, ['Estaré a partir de las 18:00 en el depa']);

  const idleSince = new Date(Date.now() - 120 * 60_000);
  conversation.agent_mode_changed_at = idleSince;
  conversation.last_message_at = idleSince;
  lastHumanReplyMinutes = 120;
  await inbound('Gracias', 'thanks-after-idle');
  assert.deepEqual(modeChanges, ['ai']);
});

test('detecta la autorespuesta comercial observada después de una campaña', () => {
  assert.equal(isLikelyAutomaticReply('Gracias por comunicarte con Lilabat. ¿Cómo podemos ayudarte?'), true);
});

test('tolera mayúsculas, tildes y espacios en autorespuestas conocidas', () => {
  assert.equal(isLikelyAutomaticReply('  GRACIAS POR COMUNICARTE CON TIENDA SUR.  ¿EN QUÉ PODEMOS AYUDARTE?  '), true);
  assert.equal(normalizeInboundText('¿En qué?'), '¿en que?');
});

test('no silencia respuestas humanas aunque sean breves', () => {
  for (const message of ['Hola gracias aún me quedan, le aviso', 'Gracias, sí quiero la misma caja', 'Hola, ¿cómo están?', 'Por ahora no necesito, gracias']) {
    assert.equal(isLikelyAutomaticReply(message), false, message);
  }
});

test('reconoce que el cliente recibió stock regalado', () => {
  assert.equal(isGiftedStockReply('No aún  Me regalaron huevitos...😃'), true);
  assert.equal(isGiftedStockReply('Sí, quiero una bandeja de huevos'), false);
});

test('reconoce un enlace compartido sin solicitud y tolera emojis', () => {
  assert.equal(isBareLinkMessage('https://www.instagram.com/reel/Dd4gR1qR0xo/?stkn=abc'), true);
  assert.equal(isBareLinkMessage('❤️ https://www.instagram.com/reel/Dd4gR1qR0xo/ 😊'), true);
  assert.equal(isBareLinkMessage('www.instagram.com/reel/Dd4gR1qR0xo/'), true);
});

test('no confunde un enlace acompañado de una consulta', () => {
  assert.equal(isBareLinkMessage('Mira este enlace https://example.com y dime el precio'), false);
  assert.equal(isBareLinkMessage('¿Tienen huevos jumbo?'), false);
});

test('el pipeline no responde a la autorespuesta y conserva template_sent', async () => {
  const pipeline = load('src/services/pipeline.js', {
    '../db/database': {
      getConversationById: async () => ({ id: 91, pipeline_state: 'template_sent' }),
      getPool: () => ({ query: async () => ({ rows: [] }) }),
    },
    './commercial': { consumeBotTurn: async () => {} },
    './inbound-message-policy': { isLikelyAutomaticReply, isGiftedStockReply },
  });
  const result = await pipeline.processMessage(3, 91, 'Gracias por comunicarte con Lilabat. ¿Cómo podemos ayudarte?');
  assert.deepEqual(JSON.parse(JSON.stringify(result)), { response: null, skipped: true, reason: 'AUTOMATIC_REPLY' });
});

test('el pipeline pide contexto por un enlace solo sin escalar ni cambiar la baja', async () => {
  let classifierCalled = false;
  let stateChanged = false;
  const pipeline = load('src/services/pipeline.js', {
    '../db/database': {
      getConversationById: async () => ({ id: 92, phone_number: '56911111111', pipeline_state: 'opted_out' }),
      updatePipelineState: async () => { stateChanged = true; },
    },
    './commercial': { consumeBotTurn: async () => {} },
    './inbound-message-policy': { isLikelyAutomaticReply, isGiftedStockReply, isBareLinkMessage },
    './agents/orchestrator': {
      classifyIntent: async () => { classifierCalled = true; },
      checkEscalation: async () => { classifierCalled = true; },
    },
  });

  const result = await pipeline.processMessage(3, 92, 'https://www.instagram.com/reel/Dd4gR1qR0xo/?stkn=abc');

  assert.equal(result.switchToHuman, false);
  assert.equal(result.newState, 'opted_out');
  assert.match(result.response, /Recibí el enlace/);
  assert.equal(classifierCalled, false);
  assert.equal(stateChanged, false);
});


const { isClosingAcknowledgement, isInternalSilenceResponse } = require('../src/services/inbound-message-policy');
test('approval emoji after the scheduled order acknowledgement stays silent', async () => {
  const history = [{direction:'outbound', content:'Anotado, 30 huevos XL para el viernes 9. ¡Listo! 👍'}, {direction:'inbound', content:'👌🏼'}];
  assert.equal(isClosingAcknowledgement('👌🏼', history, 'scheduled'), true);
  for (const message of ['30 XL, gracias!', '👌🏼 pero cambia la dirección', '❓', '😡']) assert.equal(isClosingAcknowledgement(message, history, 'scheduled'), false);
  assert.equal(isClosingAcknowledgement('👍', [{direction:'outbound',content:'¿Confirmas el pedido?'}], 'scheduled'), false);
  assert.equal(isClosingAcknowledgement('👍', history, 'collecting_order'), false);
  const pipeline = load('src/services/pipeline.js', {
    '../db/database': {getConversationById:async()=>({pipeline_state:'scheduled'}), getLastMessages:async()=>history},
    './inbound-message-policy': require('../src/services/inbound-message-policy'),
    './commercial': {consumeBotTurn:async()=>{}},
  });
  const result = await pipeline.processMessage(1, 1, '👌🏼');
  assert.equal(result.response, null);
  assert.equal(result.reason, 'CLOSING_ACKNOWLEDGEMENT');
});
test('internal silence explanations never become customer responses', () => {
  for (const text of ['No respondo. El cliente solo confirmó con un emoji de aprobación. La conversación está cerrada correctamente y cualquier mensaje adicional sería forzado.', '[NO_RESPONSE]', 'No es necesario responder: solo agradeció.', 'El último mensaje está incompleto. Espero el resto para responder apropiadamente.']) assert.equal(isInternalSilenceResponse(text), true, text);
  for (const text of ['No puedo confirmar la entrega todavía.', 'Anotado, 30 XL.', '¿Quieres que te avise?']) assert.equal(isInternalSilenceResponse(text), false, text);
});

test('distingue cierres reales de mensajes que todavía requieren atención', () => {
  const { isNoResponseNeeded, isTerminalConversationReply } = require('../src/services/inbound-message-policy');
  for (const text of ['Gracias', 'ok gracias', 'No gracias', 'Por ahora no necesito, gracias', 'Yo aviso', '👍']) {
    assert.equal(isNoResponseNeeded(text), true, text);
  }
  for (const text of ['Sí porfa', 'Buen día', 'Los Aromos 123', '¿Cuál es el precio?', 'Necesito 2 bandejas']) {
    assert.equal(isNoResponseNeeded(text), false, text);
  }
  assert.equal(isTerminalConversationReply('Gracias', [{ direction: 'outbound', content: 'Listo, quedó registrado.' }]), true);
  assert.equal(isTerminalConversationReply('Gracias', [{ direction: 'outbound', content: '¿Confirmas la dirección?' }]), false);
  assert.equal(isTerminalConversationReply('No gracias', [{ direction: 'outbound', content: '¿Quieres comprar?' }]), true);
});

test('silencia agradecimientos finales extensos y transcripciones de audio cerradas', () => {
  const { isNoResponseNeeded } = require('../src/services/inbound-message-policy');
  for (const text of [
    'Gracias, excelente servicio!',
    'Gracias! Aún no. Le aviso.',
    '🎤 Muchas gracias, les aviso con tiempo, ya. Chao.',
  ]) {
    assert.equal(isNoResponseNeeded(text), true, text);
  }
  for (const text of ['Gracias, ¿se paga al entregar?', 'Gracias, quiero 2 Jumbo', 'Excelente, ¿a qué hora llega?']) {
    assert.equal(isNoResponseNeeded(text), false, text);
  }
});
