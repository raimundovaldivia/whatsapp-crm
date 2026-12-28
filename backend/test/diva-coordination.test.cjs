const { test } = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./helpers.cjs');
const conversationMode = require('../src/services/conversation-mode');

test('saludos simples y combinados nunca activan una escalación por el historial anterior', async () => {
  class Anthropic {
    constructor() {
      this.messages = { create: async () => { throw new Error('no debe consultar IA para un saludo'); } };
    }
  }
  const orchestrator = load('src/services/agents/orchestrator.js', {
    '@anthropic-ai/sdk': Anthropic,
    '../inbound-message-policy': { isBareLinkMessage: () => false },
  });
  const oldBillingContext = [
    { direction: 'inbound', content: 'Hay una factura duplicada' },
    { direction: 'outbound', content: 'Lo revisa el equipo' },
    { direction: 'inbound', content: 'Gracias' },
    { direction: 'outbound', content: 'Que tengas buen día' },
    { direction: 'inbound', content: 'Envié los respaldos' },
    { direction: 'outbound', content: 'Los revisaremos' },
    { direction: 'inbound', content: 'Ok' },
    { direction: 'outbound', content: 'Quedó pendiente' },
  ];

  for (const greeting of ['Buen dia', 'Buen día', 'Buenos días', 'Hola\nBuen dia', 'Hola, buenos días 👋']) {
    const result = await orchestrator.checkEscalation(greeting, oldBillingContext, 'idle', 1);
    assert.equal(result.escalate, false, greeting);
    assert.equal(result.reason, 'Mensaje simple', greeting);
  }
});

test('una pregunta de precio usa el catálogo aunque exista contexto antiguo pendiente', async () => {
  let modelCalls = 0;
  class Anthropic {
    constructor() {
      this.messages = { create: async () => {
        modelCalls++;
        return { content: [{ text: '{"escalate":true,"reason":"factura anterior","urgency":"medium"}' }] };
      } };
    }
  }
  const orchestrator = load('src/services/agents/orchestrator.js', {
    '@anthropic-ai/sdk': Anthropic,
    '../inbound-message-policy': { isBareLinkMessage: () => false },
  });
  const oldContext = [
    { direction: 'inbound', content: 'La factura anterior no coincide' },
    { direction: 'outbound', content: 'Lo revisará el equipo' },
    { direction: 'inbound', content: 'También envié el comprobante' },
    { direction: 'outbound', content: 'Quedó pendiente de revisión' },
    { direction: 'inbound', content: 'Ok' },
    { direction: 'outbound', content: 'Te avisaremos' },
    { direction: 'inbound', content: 'Gracias' },
    { direction: 'outbound', content: 'Hasta luego' },
  ];

  const result = await orchestrator.checkEscalation('Buen día\nPrecio de la bandeja L?', oldContext, 'template_sent', 1);

  assert.equal(result.escalate, false);
  assert.equal(result.reason, 'Consulta comercial resoluble con catálogo');
  assert.equal(modelCalls, 0);
});

test('una continuación de compra no escala por contexto antiguo y los casos duros sí', async () => {
  let modelCalls = 0;
  class Anthropic {
    constructor() {
      this.messages = { create: async () => {
        modelCalls++;
        return { content: [{ text: '{"escalate":true,"reason":"contexto viejo","urgency":"medium"}' }] };
      } };
    }
  }
  const orchestrator = load('src/services/agents/orchestrator.js', {
    '@anthropic-ai/sdk': Anthropic,
    '../inbound-message-policy': { isBareLinkMessage: () => false },
  });
  const longHistory = Array.from({ length: 10 }, (_, index) => ({
    direction: index % 2 ? 'outbound' : 'inbound',
    content: index === 0 ? 'Tuve un problema antiguo' : `Mensaje anterior ${index}`,
  }));

  const purchase = await orchestrator.checkEscalation('quiero dos bandejas XL', longHistory, 'interested', 1);
  assert.equal(purchase.escalate, false);
  assert.equal(purchase.reason, 'Continuación comercial estándar');
  assert.equal(modelCalls, 0);

  assert.equal((await orchestrator.checkEscalation('quiero hablar con una persona', longHistory, 'interested', 1)).escalate, true);
  assert.equal((await orchestrator.checkEscalation('me llegó el pedido equivocado', longHistory, 'interested', 1)).escalate, true);
  const unsafeFood = await orchestrator.checkEscalation('El queso venía malo', longHistory, 'interested', 1);
  assert.equal(unsafeFood.escalate, true);
  assert.equal(unsafeFood.urgency, 'high');
  assert.match(unsafeFood.reason, /inocuidad|mal estado/i);
});

test('un pedido en recopilación evita IA salvo que supere el umbral de atasco', async () => {
  let modelCalls = 0;
  class Anthropic {
    constructor() { this.messages = { create: async () => { modelCalls++; return { content: [{ text: '{}' }] }; } }; }
  }
  const orchestrator = load('src/services/agents/orchestrator.js', {
    '@anthropic-ai/sdk': Anthropic,
    '../inbound-message-policy': { isBareLinkMessage: () => false },
  });
  const normal = Array.from({ length: 10 }, (_, index) => ({ direction: index % 2 ? 'outbound' : 'inbound', content: `Paso ${index}` }));
  assert.equal((await orchestrator.checkEscalation('Avenida del Mar 1234', normal, 'collecting_order', 1)).escalate, false);
  assert.equal(modelCalls, 0);

  const stuck = [
    ...Array.from({ length: 14 }, (_, index) => ({ direction: 'inbound', content: `Dato ${index}` })),
    ...Array.from({ length: 7 }, (_, index) => ({ direction: 'outbound', content: `Pregunta ${index}` })),
  ];
  assert.equal((await orchestrator.checkEscalation('No sé qué falta', stuck, 'collecting_order', 1)).escalate, true);
});

test('Diva coordinates safely and never sends an ambiguous admin instruction', async () => {
  let systemPrompt = '';
  class Anthropic {
    constructor() {
      this.messages = { create: async input => {
        systemPrompt = input.system;
        throw new Error('invalid model response');
      } };
    }
  }
  const secretary = load('src/services/admin-secretary.js', {
    '../db/database': {
      getConversationById: async () => ({ contact_name: 'Ana' }),
      getLastMessages: async () => [{ direction: 'inbound', content: '¿Dónde viene mi pedido?' }],
    },
    '@anthropic-ai/sdk': Anthropic,
  });

  const result = await secretary.processAdminMessage(1, 'respóndele eso', {
    id: 5,
    conversation_id: 9,
    customer_phone: '56911111111',
    context: 'Recomendación: disculparse y no volver a insistir.',
  });

  assert.match(systemPrompt, /Tu nombre es Diva/);
  assert.match(systemPrompt, /disculparse y no volver a insistir/);
  assert.equal(result.type, 'answer');
  assert.equal(result.customerMessage, '');
  assert.match(result.adminMessage, /interpretar la instrucción con seguridad/);
});

test('Diva refresca la conversación del cliente durante una coordinación activa', async () => {
  const prompts = [];
  let reads = 0;
  class Anthropic {
    constructor() {
      this.messages = { create: async input => {
        prompts.push(input.system);
        return { content: [{ text: JSON.stringify({ type: 'answer', adminMessage: 'Entendido.', customerMessage: '' }) }] };
      } };
    }
  }
  const secretary = load('src/services/admin-secretary.js', {
    '../db/database': {
      getConversationById: async () => ({ contact_name: 'Carolina' }),
      getLastMessages: async () => {
        reads++;
        return reads < 3
          ? [{ direction: 'inbound', content: '¿A qué hora llega?' }]
          : [{ direction: 'inbound', content: 'Ya no necesito cambiar la hora, gracias.' }];
      },
    },
    '@anthropic-ai/sdk': Anthropic,
  });
  const pending = { id: 12, conversation_id: 44, customer_phone: '56922222222' };

  await secretary.processAdminMessage(77, '¿Qué necesita?', pending);
  await secretary.processAdminMessage(77, '¿Y ahora?', pending);

  assert.match(prompts[1], /Ya no necesito cambiar la hora/);
  assert.doesNotMatch(prompts[1], /Cliente: ¿A qué hora llega\?/);
});

test('inactive coordinating and human chats return to Diva and pending coordination expires', async () => {
  const queries = [];
  const events = [];
  const pool = {
    query: async (sql, params) => {
      queries.push({ sql, params });
      if (sql.includes('UPDATE conversations')) {
        return { rows: [
          { id: 11, organization_id: 2 },
          { id: 12, organization_id: 2 },
        ] };
      }
      return { rows: [], rowCount: 2 };
    },
  };
  const watcher = load('src/services/conversation-mode-watch.js', {
    '../db/database': { getPool: () => pool },
    './conversation-mode': conversationMode,
  });
  const io = { to: room => ({ emit: (event, payload) => events.push({ room, event, payload }) }) };

  const rows = await watcher.sweepConversationModes(io);

  assert.equal(rows.length, 2);
  assert.match(queries[0].sql, /agent_mode = 'human'/);
  assert.match(queries[0].sql, /INTERVAL '120 minutes'/);
  assert.match(queries[0].sql, /agent_mode = 'coordinating'/);
  assert.match(queries[0].sql, /INTERVAL '1440 minutes'/);
  assert.match(queries[0].sql, /m\.sent_by = 'human'/);
  assert.match(queries[1].sql, /admin_pending_replies SET status = 'expired'/);
  assert.deepEqual(events.map(event => event.payload.mode), ['ai', 'ai']);
});

test('un cliente que vuelve tras terminar el hilo reactiva a Diva en ese mismo mensaje', async () => {
  const now = new Date('2026-09-27T15:00:00Z').getTime();
  const staleHuman = {
    id: 7,
    agent_mode: 'human',
    agent_mode_changed_at: '2026-09-27T10:00:00Z',
    last_message_at: '2026-09-27T10:30:00Z',
  };
  const freshHuman = {
    ...staleHuman,
    agent_mode_changed_at: '2026-09-27T14:30:00Z',
  };
  const database = { minutesSinceLastHumanReply: async () => 300 };

  assert.equal(await conversationMode.shouldResumeDivaOnInbound(staleHuman, database, now), true);
  assert.equal(await conversationMode.shouldResumeDivaOnInbound(freshHuman, database, now), false);
});

test('coordinación pendiente conserva su ventana de 24 horas', async () => {
  const now = new Date('2026-09-27T15:00:00Z').getTime();
  const database = { minutesSinceLastHumanReply: async () => Infinity };
  const recent = {
    id: 8,
    agent_mode: 'coordinating',
    agent_mode_changed_at: '2026-09-27T14:00:00Z',
    last_message_at: '2026-09-27T14:00:00Z',
    last_escalation_at: '2026-09-27T14:00:00Z',
  };
  const stale = {
    ...recent,
    agent_mode_changed_at: '2026-09-26T10:00:00Z',
    last_message_at: '2026-09-26T10:00:00Z',
    last_escalation_at: '2026-09-26T10:00:00Z',
  };

  assert.equal(await conversationMode.shouldResumeDivaOnInbound(recent, database, now), false);
  assert.equal(await conversationMode.shouldResumeDivaOnInbound(stale, database, now), true);
});

test('un template automático reactiva a Diva para atender la respuesta', async () => {
  const changes = [];
  const database = {
    setAgentMode: async (id, mode) => changes.push({ id, mode }),
    clearLastEscalation: async id => changes.push({ cleared: id }),
  };

  await conversationMode.activateDivaForAutomatedMessage(19, database);

  assert.deepEqual(changes, [{ id: 19, mode: 'ai' }, { cleared: 19 }]);
});

test('una respuesta humana conserva el hilo en modo humano para el siguiente mensaje', async () => {
  const changes = [];
  const database = {
    setAgentMode: async (id, mode) => changes.push({ id, mode }),
    clearLastEscalation: async id => changes.push({ cleared: id }),
  };

  await conversationMode.keepHumanAfterReply(23, database);

  assert.deepEqual(changes, [{ id: 23, mode: 'human' }, { cleared: 23 }]);
});

test('Diva avisa una respuesta pendiente en modo humano sin duplicar mensajes seguidos', async () => {
  const pending = [];
  const alerts = [];
  let canNotify = true;
  const notifications = load('src/services/notifications.js', {
    '../db/database': {
      claimHumanPendingNotification: async () => {
        const result = canNotify;
        canNotify = false;
        return result;
      },
      createAdminPendingReply: async (...args) => pending.push(args),
    },
    './kapso-whatsapp': {},
    './admin-notify': {
      isWindowOpen: async () => true,
      notifyAdmin: async (orgId, options) => {
        alerts.push({ orgId, ...options });
        return { sent: true, queued: false };
      },
    },
  });
  const conversation = {
    id: 31,
    agent_mode: 'human',
    contact_name: 'José Pozo',
    phone_number: '56995979357',
  };

  await notifications.notifyAdminHumanPendingReply(4, conversation, 'Hola, quiero 2 bandejas jumbo');
  await notifications.notifyAdminHumanPendingReply(4, conversation, '¿Me confirma?');

  assert.equal(alerts.length, 1);
  assert.equal(pending.length, 1);
  assert.match(alerts[0].body, /José Pozo/);
  assert.match(alerts[0].body, /2 bandejas jumbo/);
  assert.match(alerts[0].body, /modo humano/i);
});

test('la consulta al administrador incluye la conversación y explica qué decisión necesita', async () => {
  const alerts = [];
  const pending = [];
  const notifications = load('src/services/notifications.js', {
    '../db/database': {
      getSetting: async () => '56990000000',
      getWhatsappConfig: async () => ({ provider: 'kapso' }),
      getLastMessages: async () => [
        { direction: 'outbound', sent_by: 'ai', content: '¿Ya llegaste a La Serena?' },
        { direction: 'inbound', sent_by: 'client', content: '😵‍💫😵‍💫😵‍💫' },
      ],
      getLatestPendingAdminReply: async () => null,
      createAdminPendingReply: async (...args) => pending.push(args),
    },
    './kapso-whatsapp': {},
    './admin-notify': {
      isWindowOpen: async () => true,
      notifyAdmin: async (orgId, options) => {
        alerts.push({ orgId, ...options });
        return { sent: true };
      },
    },
  });

  await notifications.notifyAdminHelp(
    1,
    { id: 9, contact_name: 'Karina', phone_number: '56977101282' },
    'Esto lo tiene que ver alguien del equipo.',
    'La clienta mostró frustración porque no se respetó lo acordado.'
  );

  assert.equal(alerts.length, 1);
  assert.equal(pending.length, 1);
  assert.match(alerts[0].body, /Diva: ¿Ya llegaste a La Serena\?/);
  assert.match(alerts[0].body, /Cliente: 😵‍💫😵‍💫😵‍💫/);
  assert.match(alerts[0].body, /Qué necesito de ti/);
  assert.doesNotMatch(alerts[0].body, /preguntarme.*contexto/i);
  assert.match(alerts[0].body, /#msg 56977101282/);
});

test('el administrador no recibe duplicado el aviso de pago si también es agente', async () => {
  const recipients = [];
  const notifications = load('src/services/notifications.js', {
    '../db/database': {
      getWhatsappConfig: async () => ({ provider: 'kapso' }),
      getSetting: async () => '+56 9 1111 1111',
      getAgentsWithNotification: async () => [
        { whatsapp_phone: '56911111111' },
        { whatsapp_phone: '56922222222' },
      ],
    },
    './kapso-whatsapp': {
      sendTextMessage: async phone => recipients.push(phone),
    },
    './admin-notify': { notifyAdmin: async () => ({ sent: true }) },
  });

  await notifications.notifyAgentsPayment(1, 'Gloria', '56983721996', '$40.000 CLP');

  assert.deepEqual(recipients, ['56922222222']);
});

test('Diva analiza el historial y entrega una conclusión en vez de copiar toda la conversación', async () => {
  class Anthropic {
    constructor() {
      this.messages = { create: async () => ({
        content: [{ text: JSON.stringify({
          situation: 'Karina había pedido esperar hasta la próxima semana, pero Diva volvió a contactarla antes de tiempo. El equipo ya se disculpó y ella respondió con emojis de risa.',
          customerNeed: 'No está haciendo una nueva consulta; su último mensaje parece distender la situación.',
          recommendation: 'Cerrar con amabilidad y no volver a contactarla hasta que ella escriba.',
          evidence: ['Cliente: Hola, no llego hasta la próxima semana.', 'Cliente: 🤭🤭🤭'],
        }) }],
      }) };
    }
  }
  const alerts = [];
  const notifications = load('src/services/notifications.js', {
    '../db/database': {
      claimHumanPendingNotification: async () => true,
      getLastMessages: async () => [
        { direction: 'inbound', content: 'Hola, no llego hasta la próxima semana.' },
        { direction: 'outbound', sent_by: 'ai', content: '¿Ya llegaste a La Serena?' },
        { direction: 'outbound', sent_by: 'human', content: 'Mil disculpas por la desconfiguración.' },
        { direction: 'inbound', content: '🤭🤭🤭' },
      ],
      createAdminPendingReply: async () => {},
    },
    '@anthropic-ai/sdk': Anthropic,
    './kapso-whatsapp': {},
    './admin-notify': {
      isWindowOpen: async () => true,
      notifyAdmin: async (_orgId, options) => {
        alerts.push(options.body);
        return { sent: true };
      },
    },
  }, {
    process: { env: { ANTHROPIC_API_KEY: 'test-key' } },
  });

  await notifications.notifyAdminHumanPendingReply(1, {
    id: 55,
    agent_mode: 'human',
    contact_name: 'Karina',
    phone_number: '56977101282',
  }, '¿Me confirman qué harán entonces?');

  assert.match(alerts[0], /Karina había pedido esperar hasta la próxima semana/);
  assert.match(alerts[0], /Cerrar con amabilidad y no volver a contactarla/);
  assert.doesNotMatch(alerts[0], /Contexto reciente/);
});

test('Diva no consume IA para redactar el aviso si la ventana del admin está cerrada', async () => {
  let aiCalls = 0;
  class Anthropic {
    constructor() {
      this.messages = { create: async () => {
        aiCalls++;
        return { content: [{ text: '{}' }] };
      } };
    }
  }
  const alerts = [];
  const notifications = load('src/services/notifications.js', {
    '../db/database': {
      getSetting: async () => '56990000000',
      getWhatsappConfig: async () => ({ provider: 'kapso' }),
      getLastMessages: async () => [
        { direction: 'outbound', sent_by: 'ai', content: '¿Qué necesitas?' },
        { direction: 'inbound', content: 'Necesito que revisen mi despacho.' },
      ],
      createAdminPendingReply: async () => {},
    },
    '@anthropic-ai/sdk': Anthropic,
    './kapso-whatsapp': {},
    './admin-notify': {
      isWindowOpen: async () => false,
      notifyAdmin: async (_orgId, options) => {
        alerts.push(options);
        return { sent: false, queued: true, reason: 'ventana_cerrada' };
      },
    },
  }, {
    process: { env: { ANTHROPIC_API_KEY: 'test-key' } },
  });

  await notifications.notifyAdminHelp(
    1,
    { id: 77, contact_name: 'Camila', phone_number: '56912345678' },
    '',
    'La clienta pidió revisar el despacho.'
  );

  assert.equal(aiCalls, 0);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].body, /La clienta pidió revisar el despacho/);
  assert.match(alerts[0].body, /Necesito que revisen mi despacho/);
});

test('Diva no molesta al administrador por agradecimientos o cierres en modo humano', async () => {
  let claims = 0;
  let alerts = 0;
  const notifications = load('src/services/notifications.js', {
    '../db/database': {
      claimHumanPendingNotification: async () => { claims++; return true; },
    },
    './kapso-whatsapp': {},
    './admin-notify': { notifyAdmin: async () => { alerts++; } },
  });
  const conversation = { id: 88, agent_mode: 'human', contact_name: 'María', phone_number: '56911111111' };

  const thanks = await notifications.notifyAdminHumanPendingReply(1, conversation, 'Mil gracias 🙏');
  const emoji = await notifications.notifyAdminHumanPendingReply(1, conversation, '😊😊');

  assert.equal(thanks.reason, 'sin_accion');
  assert.equal(emoji.reason, 'sin_accion');
  assert.equal(claims, 0);
  assert.equal(alerts, 0);
});

test('Diva avisa al administrador incluso por un agradecimiento mientras coordina', async () => {
  const pending = [];
  const alerts = [];
  const notifications = load('src/services/notifications.js', {
    '../db/database': {
      claimHumanPendingNotification: async () => true,
      getLastMessages: async () => [
        { direction: 'outbound', sent_by: 'human', content: 'No se preocupe, coordinamos la entrega.' },
        { direction: 'inbound', content: 'Muchas gracias por gestionar ayer la entrega.' },
      ],
      createAdminPendingReply: async (...args) => pending.push(args),
    },
    './kapso-whatsapp': {},
    './admin-notify': {
      isWindowOpen: async () => true,
      notifyAdmin: async (_orgId, options) => {
        alerts.push(options);
        return { sent: true };
      },
    },
  });

  const result = await notifications.notifyAdminHumanPendingReply(1, {
    id: 89,
    agent_mode: 'coordinating',
    contact_name: 'Katherine',
    phone_number: '56948800345',
  }, 'Muchas gracias por gestionar ayer la entrega de mis huevitos mil mil gracias');

  assert.equal(result.sent, true);
  assert.equal(pending.length, 1);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].body, /Katherine/);
  assert.match(alerts[0].body, /esperando al equipo/i);
  assert.match(alerts[0].body, /Muchas gracias por gestionar ayer la entrega/);
});

test('el aviso general no duplica el caso que ya está en coordinación humana', async () => {
  let lookups = 0;
  let sends = 0;
  const notifications = load('src/services/notifications.js', {
    '../db/database': {
      getWhatsappConfig: async () => ({ provider: 'kapso' }),
      getAgentsWithNotification: async () => { lookups++; return [{ whatsapp_phone: '56911111111' }]; },
    },
    './kapso-whatsapp': { sendTextMessage: async () => { sends++; } },
    './admin-notify': { notifyAdmin: async () => ({ sent: true }) },
    './delivery-inbound-notifications': { notifyAssignedDriversForInbound: async () => {} },
  });

  await notifications.notifyAgentsNewMessage(1, { id: 4, agent_mode: 'human' }, 'Necesito ayuda');
  assert.equal(lookups, 0);
  assert.equal(sends, 0);
});

test('derivación de ventas distingue preferencias, cantidades y pedidos explícitos de atención', async () => {
  const agent = load('src/services/agents/orchestrator.js', {
    '../inbound-message-policy': { isBareLinkMessage: () => false },
  });
  const history = Array.from({ length: 10 }, (_, i) => ({
    direction: i % 2 ? 'outbound' : 'inbound',
    content: i % 2 ? 'Voy a conectarte con el equipo' : 'Gracias',
  }));
  for (const text of ['¿Cuánto sale la XL? Quiero hablar con un asesor', 'Quiero precio, el queso llegó en mal estado', '¿Cuál era el precio? Me cobraron dos veces']) {
    assert.equal((await agent.checkEscalation(text, history, 'interested')).escalate, true, text);
  }
  for (const text of ['El domingo no me sirve', 'Compro harto queso', '¿Y por dos?', 'Necesito 30 huevos Jumbo y 2 quesos', 'Si no es para hoy, no gracias']) {
    assert.equal((await agent.checkEscalation(text, [], 'exploring')).escalate, false, text);
  }
});

test('el recordatorio de una derivación pendiente llega únicamente al equipo', async () => {
  let notified = 0;
  const updates = [];
  const c = { id: 7, organization_id: 1, last_escalation_at: '2026-11-22T14:00:00Z' };
  const watcher = load('src/services/escalation-watch.js', {
    '../db/database': { getPool: () => ({ query: async (sql,args) => {
      if (sql.includes('SELECT c.id')) return { rows: [c] };
      updates.push(args);
      return { rowCount: 1 };
    } }) },
    './outbound-policy': { isCustomerMessagingHour: () => true },
    './notifications': { getAdminConversationBrief: async () => ({}), formatConversationBrief: () => 'Caso pendiente' },
    './admin-notify': { isWindowOpen: async () => true, notifyAdmin: async () => { notified++; return { queued: true }; } },
  });
  await watcher.sweepEscalations(new Date('2026-11-22T17:00:00Z'));
  assert.equal(notified, 1);
  assert.deepEqual(Array.from(updates[0]), [1,7,c.last_escalation_at]);
});

test('la pausa explícita no vence por inactividad y un chat humano temporal sí', async t => {
  const { PGlite } = require('@electric-sql/pglite');
  const engine = new PGlite();
  t.after(() => engine.close());
  await engine.exec(`
    CREATE TABLE conversations (
      id INT, organization_id INT, agent_mode TEXT, campaign_manual_hold BOOLEAN,
      agent_mode_changed_at TIMESTAMP, last_message_at TIMESTAMP, created_at TIMESTAMP,
      last_escalation_trigger TEXT, last_escalation_reason TEXT, last_escalation_at TIMESTAMP,
      escalation_reminder_at TIMESTAMP, updated_at TIMESTAMP
    );
    CREATE TABLE messages (conversation_id INT, created_at TIMESTAMP, direction TEXT, sent_by TEXT);
    CREATE TABLE admin_pending_replies (conversation_id INT, status TEXT);
    INSERT INTO conversations (id, organization_id, agent_mode, campaign_manual_hold, created_at)
      VALUES (1, 7, 'human', TRUE, NOW() - INTERVAL '4 hours'),
             (2, 7, 'human', FALSE, NOW() - INTERVAL '4 hours');
  `);
  const db = { getPool: () => engine };
  const watcher = load('src/services/conversation-mode-watch.js', { '../db/database': db });
  const rows = await watcher.sweepConversationModes();
  assert.deepEqual(rows.map(row => row.id), [2]);
  const { rows: chats } = await engine.query('SELECT agent_mode FROM conversations ORDER BY id');
  assert.deepEqual(chats.map(row => row.agent_mode), ['human', 'ai']);
  const conversation = { id: 1, agent_mode: 'human', campaign_manual_hold: true };
  assert.equal(await conversationMode.shouldResumeDivaOnInbound(conversation, db), false);
});
