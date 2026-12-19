'use strict';

const { holidayOffer, isHolidayTray } = require('./quantity-pricing');

const AD_SET_ID = '120252587156480010';
// WhatsApp referrals can contain the ad ID without the ad set ID.
const AD_IDS = new Set(['120252587156500010', '120252587156520010', '120252587156530010']);

function discountFor({ isDiezRios, conversation, attribution, products, now }) {
  const holiday = holidayOffer(isDiezRios, now);
  if (!holiday || (conversation.source_channel || 'whatsapp') !== 'whatsapp' ||
      !attribution?.message_id || attribution.source_type === 'manual_recovery') return null;

  const matches = attribution.adset_id
    ? String(attribution.adset_id) === AD_SET_ID
    : AD_IDS.has(String(attribution.ad_id || attribution.source_id));
  if (!matches) return null;

  const eligible = products.filter(product => product.id != null && product.is_business !== true &&
    product.active !== false && isHolidayTray({ title: product.title, quantity: 1 }));
  const productIds = [...new Set(eligible.map(product => String(product.id)))];
  if (!productIds.length) return null;

  return {
    expiresAt: holiday.endsAt,
    scope: { discount_pct: holiday.percent, discount_target: 'selected', product_ids: productIds, meta_adset_id: AD_SET_ID },
  };
}

async function enroll(pool, { orgId, conversationId, now, ...context }) {
  const discount = discountFor({ ...context, now });
  if (!discount) return;

  // Serialize grants for the same chat. The existing order transaction then
  // validates and redeems the saved offer just as it does for other campaigns.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT id FROM conversations WHERE id = $1 AND organization_id = $2 FOR UPDATE', [conversationId, orgId],
    );
    if (rows.length) {
      await client.query(`INSERT INTO campaign_offers
        (organization_id, conversation_id, product_id, offer_price, scope, expires_at, status, sent_at)
        SELECT $1, $2, $3, 0, $4::jsonb, $5::timestamptz, 'sent', $6::timestamptz
          WHERE $5::timestamptz > clock_timestamp() AND NOT EXISTS (
            SELECT 1 FROM campaign_offers WHERE organization_id = $1 AND conversation_id = $2
              AND scope->>'meta_adset_id' = $7 AND status = 'sent' AND expires_at > clock_timestamp()
          )`, [orgId, conversationId, discount.scope.product_ids[0], JSON.stringify(discount.scope),
        discount.expiresAt, now.toISOString(), AD_SET_ID]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { enroll, discountFor };
