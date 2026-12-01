const db = require('../db/database');
const { STORE_SLUG } = require('./xl-welcome-pricing');
const { todayISOChile, BUSINESS_TIME_ZONE } = require('./business-date');
const collection = require('./payment-collection');
const { groupEligibleCollections } = require('./daily-collection-policy');

const hourInChile = new Intl.DateTimeFormat('en-GB', {
  timeZone: BUSINESS_TIME_ZONE, hour: '2-digit', hourCycle: 'h23',
});

async function run({ io = null, now = new Date(), mode = process.env.RESEL_DAILY_COLLECTION_MODE || 'preview' } = {}) {
  if (!['preview', 'send'].includes(mode)) return null;
  const hour = Number(hourInChile.format(now));
  if (mode === 'send' && (hour < 11 || hour >= 18)) return null;
  const pool = db.getPool();
  const { rows: [org] } = await pool.query('SELECT id FROM organizations WHERE slug=$1', [STORE_SLUG]);
  if (!org) return null;
  const orgId = org.id;
  const day = todayISOChile(now);
  const setting = `daily_collection_last_${mode}`;
  const client = await pool.connect();
  const lock = `daily-collection:${orgId}`;
  let locked = false;
  try {
    const { rows: [lockResult] } = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [lock]);
    locked = !!lockResult?.locked;
    if (!locked) return null;
    const lastDay = await db.getSetting(orgId, setting);
    if (lastDay === day) {
      const previous = JSON.parse(await db.getSetting(orgId, 'daily_collection_latest_report') || '{}');
      // Allow one replay of a pre-diagnostics batch if it never queued an aviso.
      if (mode !== 'send' || previous.day !== day || previous.mode !== mode
        || previous.queued !== 0 || !previous.failed || previous.errors) return null;
    }
    if (!await require('./commercial').permitted(orgId, 'payments')) return null;
    const [orders, proofs, unavailable] = await Promise.all([
      collection.getPendingCharges(orgId, {}, { includeFuturePromises: true }),
      collection.getCustomerReviewableProofs(orgId),
      pool.query(`SELECT phone, 'baja_de_mensajes' AS reason FROM contacts WHERE organization_id=$1 AND opt_out
        UNION ALL
        SELECT c.phone_number, 'aviso_en_cola'
          FROM messages m JOIN conversations c ON c.id=m.conversation_id
         WHERE c.organization_id=$1 AND m.outbound_queue->>'state' IN ('queued','processing','uncertain')
           AND m.outbound_queue->'orderNotice'->'ref' ? 'charges'`, [orgId]),
    ]);
    const skip = new Map(unavailable.rows.map(row => [db.normalizePhone(row.phone), row.reason]));
    const { groups: candidates, excluded } = groupEligibleCollections(orders, proofs, db.normalizePhone, now);
    const groups = candidates.filter(group => {
      const reason = skip.get(db.normalizePhone(group[0].customer_phone));
      if (!reason) return true;
      excluded[reason] = (excluded[reason] || 0) + 1;
      return false;
    });
    const result = { day, mode, customers: groups.length, orders: groups.flat().length, excluded,
      queued: 0, skipped: 0, failed: 0, errors: {} };
    const recordFailure = (reason) => {
      result.failed++;
      result.errors[reason] = (result.errors[reason] || 0) + 1;
    };
    if (mode === 'send') {
      for (const group of groups) {
        try {
          const outcome = await collection.sendChargeGroupRequest(orgId, group, { aiOnly: true, dailyDay: day, now, io });
          if (outcome.ok) result.queued++;
          else if (['error_envio', 'AI_NOTICE_INVALID', 'EVOLUTION_UNAVAILABLE', 'ia_no_disponible'].includes(outcome.reason)) {
            recordFailure(outcome.diagnostic || outcome.reason);
          }
          else result.skipped++;
        } catch (error) {
          recordFailure(error.code || error.name);
        }
      }
    }
    await db.setSetting(orgId, 'daily_collection_latest_report', JSON.stringify(result));
    await db.setSetting(orgId, setting, day);
    console.info('[DailyCollection]', JSON.stringify(result));
    return result;
  } finally {
    if (locked) await client.query('SELECT pg_advisory_unlock(hashtext($1))', [lock]);
    client.release();
  }
}

function start(io) {
  const tick = () => run({ io }).catch(error => console.error('[DailyCollection]', error.message));
  void tick();
  const timer = setInterval(tick, 60 * 1000);
  timer.unref?.();
  return timer;
}

module.exports = { run, start };
