const { phoneVariants } = require('./customer-identity');
const { addressDetails, shippingObject, shopifyAddress, deliveryPointParam } = require('../utils/address-details');

function hasLocation(alias) {
  return `(NULLIF(BTRIM(${alias}.address1), '') IS NOT NULL
    OR NULLIF(BTRIM(${alias}.address), '') IS NOT NULL
    OR NULLIF(${alias}.manual_delivery_point, 'null'::jsonb) IS NOT NULL)`;
}

function orderLocation(source, order) {
  const shipping = source === 'shopify' ? shopifyAddress(order) : shippingObject(order.shipping_address);
  const address = [shipping.address, shipping.address1].find(value => typeof value === 'string' && value.trim());
  const city = typeof shipping.city === 'string' ? shipping.city.trim() : '';
  let pin = null;
  try {
    if (order.manual_delivery_point) pin = deliveryPointParam({ deliveryPoint: order.manual_delivery_point });
  } catch { /* An invalid legacy pin cannot be copied into the customer's profile. */ }
  return { address: address?.trim() || null, city, ...addressDetails(shipping), pin };
}

async function saveMissingCustomerLocation(client, orgId, source, order) {
  const phones = phoneVariants(order?.customer_phone);
  if (!phones.length) return false;
  const { address, city, address2, addressDescription, pin } = orderLocation(source, order);
  if (!address && !pin) return false;

  const result = await client.query(
    `INSERT INTO contacts (organization_id, phone, name, address, address1, city, address2,
                          address_description, manual_delivery_point, updated_at)
     SELECT $1, COALESCE((
         SELECT c.phone FROM contacts c
          WHERE c.organization_id = $1 AND c.phone = ANY($2::text[])
          ORDER BY (c.phone = $3) DESC, c.updated_at DESC NULLS LAST, c.phone LIMIT 1
       ), $3), $4, $5, $5, $6, $7, $8, $9::jsonb, NOW()
      WHERE NOT EXISTS (
        SELECT 1 FROM contacts c WHERE c.organization_id = $1
          AND c.phone = ANY($2::text[]) AND ${hasLocation('c')}
      )
     ON CONFLICT (organization_id, phone) DO UPDATE SET
       address = EXCLUDED.address, address1 = EXCLUDED.address1, city = EXCLUDED.city,
       address2 = EXCLUDED.address2, address_description = EXCLUDED.address_description,
       manual_delivery_point = EXCLUDED.manual_delivery_point, updated_at = NOW()
     WHERE NOT ${hasLocation('contacts')}`,
    [orgId, phones, phones[0], order.customer_name || null, address, city || null,
      address2 || null, addressDescription || null, pin]
  );
  return result.rowCount > 0;
}

function csvCell(value) {
  const text = String(value ?? '');
  const safe = /^[\s]*[=+@-]|^[\t\r\n]/.test(text) ? "'" + text : text;
  return '"' + safe.replaceAll('"', '""') + '"';
}

async function missingCustomerLocationsCsv(client, orgId) {
  const { rows } = await client.query(
    `WITH delivered AS (
       SELECT 'bot' AS source, id::text AS order_id, customer_phone, customer_name,
              COALESCE(delivered_at, updated_at, created_at) AS delivery_date,
              shipping_address, NULL AS shipping_address1, NULL AS shipping_address2,
              NULL AS shipping_address_description, NULL AS shipping_city, NULL::jsonb AS raw_json,
              manual_delivery_point
         FROM orders
        WHERE organization_id = $1 AND (delivered_at IS NOT NULL OR status = 'entregado')
          AND status NOT IN ('cancelled', 'failed') AND warehouse_sale IS NOT TRUE
       UNION ALL
       SELECT 'shopify', COALESCE(shopify_name, shopify_order_id), customer_phone, customer_name,
              COALESCE(delivered_at, updated_at, shopify_created_at),
              NULL, shipping_address1, shipping_address2, shipping_address_description,
              shipping_city, raw_json, manual_delivery_point
         FROM shopify_orders
        WHERE organization_id = $1 AND (delivered_at IS NOT NULL OR crm_status = 'entregado'
          OR UPPER(fulfillment_status) = 'FULFILLED')
          AND COALESCE(crm_status, '') NOT IN ('cancelled', 'failed')
          AND COALESCE(UPPER(financial_status), '') NOT IN ('VOIDED', 'REFUNDED')
          AND raw_json->>'cancelledAt' IS NULL
     )
     SELECT * FROM delivered ORDER BY delivery_date DESC NULLS LAST, source, order_id DESC`, [orgId]
  );
  const { rows: registered } = await client.query(
    `SELECT c.phone FROM contacts c WHERE c.organization_id = $1 AND ${hasLocation('c')}`, [orgId]
  );
  const savedPhones = new Set(registered.map(({ phone }) => phoneVariants(phone)[0]));
  const seen = new Set();
  const data = [['Cliente', 'Teléfono', 'Último pedido entregado', 'Fecha', 'Dirección en el pedido', 'Complemento', 'Comuna', 'Referencia', 'Pin en el pedido']];
  for (const order of rows) {
    const [phone] = phoneVariants(order.customer_phone);
    if (!phone || savedPhones.has(phone) || seen.has(phone)) continue;
    seen.add(phone);
    const { address, city, address2, addressDescription, pin } = orderLocation(order.source, order);
    data.push([order.customer_name, phone, order.source === 'bot' ? '#DR-' + order.order_id : order.order_id,
      order.delivery_date ? new Date(order.delivery_date).toLocaleDateString('sv-SE', { timeZone: 'America/Santiago' }) : '',
      address, address2, city, addressDescription, pin ? 'Sí' : 'No']);
  }
  return '\uFEFF' + data.map(row => row.map(csvCell).join(';')).join('\r\n') + '\r\n';
}

module.exports = { saveMissingCustomerLocation, missingCustomerLocationsCsv };
