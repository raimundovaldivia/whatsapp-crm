const { transferBalanceSQL } = require('./order-installments');

const transferReviewMessage = 'Transferencia en revisión. No cobrar en efectivo.';

// The alias c refers to an organization-scoped delivery_cash_collections row.
const cashCollectionJson = `(to_jsonb(c) || CASE WHEN c.status = 'pending' THEN jsonb_build_object(
  'status', CASE WHEN cash_collection_transfer_under_review(c.organization_id, c.source, c.order_id)
    THEN 'transfer_review' ELSE c.status END,
  'scheduled_balance', COALESCE(
    CASE WHEN c.source = 'bot' THEN (
      SELECT ${transferBalanceSQL('o', 'bot')} FROM orders o
      WHERE o.organization_id = c.organization_id AND o.id = c.order_id::integer
    ) ELSE (
      SELECT ${transferBalanceSQL('o', 'shopify')} FROM shopify_orders o
      WHERE o.organization_id = c.organization_id AND o.shopify_order_id = c.order_id
    ) END, c.scheduled_balance)
) ELSE '{}'::jsonb END)`;

async function transferUnderReview(client, orgId, source, orderId) {
  const { rows: [row] } = await client.query(
    'SELECT cash_collection_transfer_under_review($1, $2, $3) AS pending', [orgId, source, orderId]);
  return row.pending;
}

function finishTransferCashRoutes(client, orgId) {
  return client.query('SELECT finish_transfer_cash_routes($1)', [orgId]);
}

module.exports = { cashCollectionJson, transferUnderReview, transferReviewMessage, finishTransferCashRoutes };
