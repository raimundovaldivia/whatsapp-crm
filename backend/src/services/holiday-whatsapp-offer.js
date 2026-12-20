'use strict';

const { holidayOffer, isHolidayTray } = require('./quantity-pricing');
const pricing = require('./order-pricing');
const { fold } = require('./product-identity');

const AD_SET_ID = '120252587156480010';
const CAMPAIGN_ID = '120252587156470010';
const BOX_DISCOUNT_PCT = 10;
// WhatsApp referrals can contain the ad ID without the ad set ID.
const AD_IDS = new Set(['120252587156500010', '120252587156520010', '120252587156530010']);

// Evolution also sends referrals that point to the creative instead of the ad.
const SOURCE_LINKS = new Set([
  'instagram.com/DgEINepgqsx',
  'instagram.com/DgJbm7lAJ05',
  'fb.me/8A19dQxuH',
]);

function creativeLink(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return '';
    const host = url.hostname.replace(/^www\./, '');
    const path = url.pathname.replace(/\/$/, '');
    if (host === 'instagram.com' && /^\/(?:p|reel)\/[\w-]+$/.test(path)) {
      return host + '/' + path.split('/').at(-1);
    }
    return host + path;
  } catch {
    return '';
  }
}

function isOffer(offer) {
  return offer.scope?.meta_adset_id === AD_SET_ID;
}

function isBoxOffer(offer) {
  return isOffer(offer) && offer.scope.holiday_format === 'boxes';
}

function priceOptions(products, options) {
  const eligibleIds = new Set(options.campaignDiscounts.flatMap(rule => rule.productIds || []));
  return products.filter(product => eligibleIds.has(String(product.id)) && isHolidayTray({
    title: product.title, quantity: 1,
  })).flatMap(product => {
    const [item] = pricing.priceItems([{ product_name: product.title, quantity: 1 }], products, options).items;
    return item?.matched && item.campaign_group_id != null && item.price > 0
      ? [{ title: product.title, price: item.price }] : [];
  });
}

const TRAY_GRADES = { m: 'MEDIANOS (M)', l: 'GRANDES (L)', xl: 'EXTRAGRANDES (XL)' };
const COLOR_LABELS = { blancos: '⚪ Blancos', mixtos: '🟠 Mixtos', cafes: '🟤 Cafés' };

function priceMenu(options, { productsTotal } = {}) {
  const formats = new Map();
  const otherLines = [];
  for (const { title, price } of options) {
    const name = fold(title);
    const grade = name.match(/\b(m|l|xl)\b/)?.[1];
    const units = name.match(/\bbandeja(?: de)? (\d+)\b|\b(\d+) huevos?\b/)?.slice(1).find(Boolean);
    const color = name.match(/\b(blanc[oa]s?|mixt[oa]s?|cafes?)\b/)?.[1];
    if (!grade || !units || !color) {
      otherLines.push(`${title}: *${pricing.fmt(price)}*`);
      continue;
    }

    const key = `${grade}-${units}`;
    if (!formats.has(key)) formats.set(key, { grade, units: Number(units), colors: new Map() });
    const colorKey = color.startsWith('cafe') ? 'cafes' : color.startsWith('mixt') ? 'mixtos' : 'blancos';
    formats.get(key).colors.set(colorKey, price);
  }

  const grades = Object.keys(TRAY_GRADES);
  const sections = [...formats.values()]
    .sort((a, b) => grades.indexOf(a.grade) - grades.indexOf(b.grade) || a.units - b.units)
    .map(({ grade, units, colors }) => {
      const lines = [`🥚 *${TRAY_GRADES[grade]} · ${units} huevos*`];
      for (const color of Object.keys(COLOR_LABELS)) {
        if (!colors.has(color)) continue;
        const price = colors.get(color);
        if (color === 'mixtos' && colors.get('cafes') === price) continue;
        const label = color === 'cafes' && colors.get('mixtos') === price ? '🟤 Cafés / Mixtos' : COLOR_LABELS[color];
        lines.push(`${label}: *${pricing.fmt(price)}*`);
      }
      return lines.join('\n');
    });

  return [
    '🎄 *NAVIDAD EN DIEZ RÍOS*\n🎁 *20% DE DESCUENTO*\nHasta el 1 de enero inclusive.',
    ...sections,
    otherLines.join('\n'),
    productsTotal != null ? `Total de productos: *${pricing.fmt(productsTotal)}*` : '',
    '¿Cuáles te gustaría llevar? 😊',
  ].filter(Boolean).join('\n\n');
}

function isHolidayBox(product) {
  const title = fold(product.title);
  if (/\b(?:bandejas?|combo|pack|promo|promocion|regalo)\b/u.test(title) || !/\bhuevos?\b/u.test(title)) return false;
  const units = Number(title.match(/\bcaja(?: (?:m|l|xl|jumbo|de)){0,2} (\d{2,3})\b/u)?.[1]
    || title.match(/\b(\d{3}) huevos?\b/u)?.[1]);
  return units >= 100 && !(units === 100 && /\b(?:xl|jumbo)\b/u.test(title));
}

function discountsFor({ isDiezRios, conversation, attribution, products, now }) {
  const holiday = holidayOffer(isDiezRios, now);
  if (!holiday || (conversation.source_channel || 'whatsapp') !== 'whatsapp' ||
      !attribution?.message_id || attribution.source_type === 'manual_recovery' ||
      (attribution.campaign_id && String(attribution.campaign_id) !== CAMPAIGN_ID)) return [];

  const matches = attribution.adset_id
    ? String(attribution.adset_id) === AD_SET_ID
    : [attribution.ad_id, attribution.source_id].some(id => AD_IDS.has(String(id))) ||
      SOURCE_LINKS.has(creativeLink(attribution.source_url));
  if (!matches) return [];

  const eligible = products.filter(product => product.id != null && product.is_business !== true && product.active !== false);
  return [
    { format: 'trays', percent: holiday.percent, products: eligible.filter(product => isHolidayTray({ title: product.title, quantity: 1 })) },
    { format: 'boxes', percent: BOX_DISCOUNT_PCT, products: eligible.filter(isHolidayBox) },
  ].flatMap(({ format, percent, products }) => {
    const productIds = [...new Set(products.map(product => String(product.id)))];
    return productIds.length ? [{
      expiresAt: holiday.endsAt,
      scope: { discount_pct: percent, discount_target: 'selected', product_ids: productIds, meta_adset_id: AD_SET_ID, holiday_format: format },
    }] : [];
  });
}

async function enroll(pool, { orgId, conversationId, now, ...context }) {
  const discounts = discountsFor({ ...context, now });
  if (!discounts.length) return;

  // Serialize grants for the same chat. The existing order transaction then
  // validates and redeems the saved offer just as it does for other campaigns.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      'SELECT id FROM conversations WHERE id = $1 AND organization_id = $2 FOR UPDATE', [conversationId, orgId],
    );
    for (const discount of rows.length ? discounts : []) {
      await client.query(`INSERT INTO campaign_offers
        (organization_id, conversation_id, product_id, offer_price, scope, expires_at, status, sent_at)
        SELECT $1, $2, $3, 0, $4::jsonb, $5::timestamptz, 'sent', $6::timestamptz
          WHERE $5::timestamptz > clock_timestamp() AND NOT EXISTS (
            SELECT 1 FROM campaign_offers WHERE organization_id = $1 AND conversation_id = $2
              AND scope->>'meta_adset_id' = $7 AND status = 'sent' AND expires_at > clock_timestamp()
              AND COALESCE(scope->>'holiday_format', 'trays') = $8
          )`, [orgId, conversationId, discount.scope.product_ids[0], JSON.stringify(discount.scope),
        discount.expiresAt, now.toISOString(), AD_SET_ID, discount.scope.holiday_format]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { enroll, discountsFor, isOffer, isBoxOffer, BOX_DISCOUNT_PCT, priceOptions, priceMenu };
