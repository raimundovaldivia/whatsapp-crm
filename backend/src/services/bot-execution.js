const BOT_EXECUTION_SCHEMA = `CREATE TABLE IF NOT EXISTS bot_message_executions (
  message_id      INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  organization_id INTEGER NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  provider        TEXT NOT NULL,
  events          JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_bot_message_executions_org_updated
  ON bot_message_executions (organization_id, updated_at DESC);`;

function createBotExecution(db, organizationId, messageId, whatsappMessageId) {
  let stage = 'received';
  const decisions = { steps: [] };
  const logger = {
    step: name => decisions.steps.push(name),
    intent: (name, confidence) => { decisions.intent = { name, confidence }; },
    agent: name => { decisions.agent = name; },
    context: () => {},
    escalation: () => {},
    error: name => { decisions.failedStep = name; },
  };

  async function record(nextStage, data) {
    const event = { stage: nextStage, at: new Date().toISOString(), ...data };
    stage = nextStage;
    try {
      const result = await db.getPool().query(`UPDATE bot_message_executions
        SET events = events || $3::jsonb, updated_at = clock_timestamp()
        WHERE organization_id = $1 AND message_id = $2 RETURNING provider`,
      [organizationId, messageId, JSON.stringify([event])]);
      console.log('[BotExecution]', JSON.stringify({ organizationId, messageId,
        inboundWhatsAppId: whatsappMessageId, provider: result?.rows?.[0]?.provider, stored: result?.rowCount === 1, ...event }));
    } catch (error) {
      console.warn('[BotExecution] No se pudo guardar el evento', { organizationId, messageId, stage, code: error.code });
    }
  }

  function result(value) {
    return record('decision', {
      ...decisions,
      agent: value.agentType || decisions.agent,
      nextState: value.newState,
      reason: value.reason,
      responsePrepared: Boolean(value.response),
      escalated: Boolean(value.switchToHuman),
      orderCreatedId: value.orderCreated?.orderId,
      orderUpdatedId: value.orderUpdated?.orderId,
      orderCancelledId: value.orderCancelled?.orderId,
    });
  }

  function failed(error) {
    const rawCode = String(error.code || error.response?.status || '');
    const code = /^[A-Z0-9_]{2,32}$/.test(rawCode) ? rawCode : undefined;
    return record('failed', { atStage: stage, code, ...decisions });
  }

  async function run(action) {
    try {
      return await action();
    } catch (error) {
      await failed(error);
      throw error;
    }
  }

  return { record, result, run, failed, logger };
}

module.exports = { BOT_EXECUTION_SCHEMA, createBotExecution };
