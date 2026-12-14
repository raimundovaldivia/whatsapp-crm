const { normalizePhone, phoneVariants } = require('./customer-identity');
const { loadPurchases } = require('./broadcast-purchases');
const { STORE_SLUG } = require('./xl-welcome-pricing');

const AD_ID = '120251921295630010';
const FRESH_EGGS_REEL_COPY_AD_ID = '120252464672320010';
const EVOLUTION_AD_IDS = [AD_ID, FRESH_EGGS_REEL_COPY_AD_ID];
const XL_OPENING_AD_IDS = [
  '120252501329600010',
  '120252501099610010',
  '120252501286660010',
  '120252501162530010',
  '120252515537390010',
];
const XL_OPENING_PROMPT = 'ad_xl_opening:v1';
const M_FOLLOW_UP_QUESTION = '¿Te acomoda más M o XL?';
const PREVIOUS_AD_ID = '120251917404930010';
const PREVIOUS_REEL_ID = '120251480763710010';
const KAPSO_EGG_AD = '120251607371080010';
const MANUAL_SOURCE = 'manual_customer_promotion';
const AD_SOURCES = [...EVOLUTION_AD_IDS, ...XL_OPENING_AD_IDS, PREVIOUS_AD_ID, PREVIOUS_REEL_ID, KAPSO_EGG_AD];
const PROMO_SWITCH_AT = '2026-11-07T19:42:15Z';
const L_TRAY_SKU = 'DR-EGG-V2-L-30-MIXTO';
const XL_TRAY_SKU = 'DR-EGG-V2-XL-30-MIXTO';
const M_TRAY_SKU = 'DR-EGG-V2-M-30-MIXTO';
const XL_BOX_SKU = 'DR-EGG-BOX-XL-120';
const AD_TRAY_TOTALS = new Map([
  [M_TRAY_SKU, [7500, 14000]],
  [L_TRAY_SKU, [8000, 15000]],
  [XL_TRAY_SKU, [9000, 16000]],
]);
const PRICES = new Map([
  [XL_BOX_SKU, 29400],
  ['DR-EGG-BOX-XL-180', 45000],
  ['DR-EGG-BOX-L-180', 42000],
  ['DR-EGG-BOX-JUMBO-120', 39000],
  [M_TRAY_SKU, { totals: [7900, 14900, 21900, 28800, 35000, 41400] }],
  [L_TRAY_SKU, { totals: [9000, 16000, 23000, 30000, 37000, 43800] }],
  [XL_TRAY_SKU, { boxSku: 'DR-EGG-BOX-XL-180', totals: [9900, 17900, 24900, 31900, 38900, 45000] }],
  ['DR-EGG-V2-JUMBO-20-MIXTO', { boxSku: 'DR-EGG-BOX-JUMBO-120', totals: [7900, 13900, 18900, 23400, 27000] }],
]);
const mixedSku = sku => String(sku || '').replace(/-CAFE$/, '-MIXTO');
const coffeeSku = sku => sku.replace(/-MIXTO$/, '-CAFE');
const money = amount => '$' + amount.toLocaleString('es-CL');

function openingReply(message, offer) {
  if (!offer?.fresh) return null;
  const text = String(message || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (offer.xlFirst) {
    if (/\b(?:factura|mayorista|mayor|comprobante|reclamo|anular|cancelar|estado del pedido|modificar|cambiar)\b/.test(text)) return null;
    if (/\b(?:jumbo|quesos?|manjar|aceitunas?|leche|cajas?|180|120|100)\b/.test(text)
      || /\b(?:[3-9]|\d{2,}|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\s+bandejas?\b/.test(text)) return null;
    const asksMixed = /\bmixt[oa]s?\b/.test(text);
    const asksCoffee = /\bcafes?\b/.test(text);
    if (/\bblanc[oa]s?\b/.test(text)) return null;
    const trays = offer.offers.filter(product => mixedSku(product.sku) === XL_TRAY_SKU
      && (asksMixed === asksCoffee || (asksMixed ? product.sku === XL_TRAY_SKU : product.sku === coffeeSku(XL_TRAY_SKU))));
    if (!trays.length) return null;
    const color = trays.length > 1 ? 'mixtos o cafés' : trays[0].sku === XL_TRAY_SKU ? 'mixtos' : 'cafés';
    const total = offer.specialPrices[trays[0].id].totals[1];
    return `¡Hola! Somos Diez Ríos. 2 bandejas XL (30 huevos ${color} c/u) por ${money(total)}. ¿En qué sector estás?`;
  }
  if (/\b(?:cajas?|bandejas?|xl|extra(?:s)?|jumbo|primera|l|m|ques\w*|aceitunas?|leche|manjar|despach\w*|repart\w*|envio|mayor|factura|blanc\w*|cafe\w*|mixt\w*|pedid\w*|pedir|comprar|confirm\w*|manana|todos?|todas?|lista|catalogo|formatos?|\d+)\b/.test(text)) return null;
  if (!/\b(?:hola|buenas|buenos|info(?:rmacion)?|precios?|valores?|cuanto|huevos?|huevitos|ofertas?|promocion|promo)\b/.test(text)) return null;

  const trays = offer.offers.filter(product => mixedSku(product.sku) === L_TRAY_SKU);
  if (!trays.length) return directPriceReply('Precios', offer) || offer.reply;
  const color = trays.length > 1 ? 'mixtos o cafés' : trays[0].sku === L_TRAY_SKU ? 'mixtos' : 'cafés';
  const total = offer.specialPrices[trays[0].id].totals[1];
  return `¡Hola! Somos Diez Ríos 👋 Nuestra promo es de 2 bandejas de 30 huevos de primera (L ${color}), 60 huevos por ${money(total)}. ¿En qué sector te gustaría recibirlos?`;
}

function singleXlTrayPrice() {
  return money(AD_TRAY_TOTALS.get(XL_TRAY_SKU)[0]);
}

function mFollowUpReply(products) {
  const available = products.some(product => mixedSku(product.sku || '') === M_TRAY_SKU
    && product.active !== false && product.available !== false && !product.special_price
    && (product.inventoryQuantity == null || Number(product.inventoryQuantity) >= 2));
  if (!available) return null;
  return `También tenemos 2 bandejas M (30 huevos c/u) por ${money(AD_TRAY_TOTALS.get(M_TRAY_SKU)[1])}. ${M_FOLLOW_UP_QUESTION}`;
}

function offerLine(product, prices) {
  const price = prices.get(product.sku);
  if (!price.totals) return product.title + ' por ' + money(price);
  const totals = price.totals;
  const choices = totals.map((total, i) => (i + 1) + ' por ' + money(total));
  const extra = totals.at(-1) / totals.length;
  const title = mixedSku(product.sku) === L_TRAY_SKU ? product.title + ' (huevos de primera)' : product.title;
  return title + ' (totales por cantidad)\n' + choices.join(' · ') +
    '\nDesde ' + totals.length + ' bandejas, ' + money(extra) + ' por bandeja.' +
    (price.boxSku ? ' Si llevas la caja completa del mismo calibre, cada bandeja adicional de esta presentación cuesta ' + money(extra) + '.' : '');
}

function promotionPhone(phone) {
  const normalized = normalizePhone(phone);
  return /^[+\d ().-]+$/.test(phone || '') && /^[1-9]\d{7,14}$/.test(normalized || '') ? normalized : null;
}

async function manualPricingContact(pool, orgId, phone) {
  const normalized = promotionPhone(phone);
  if (!normalized) return null;
  const { rows: [customer] } = await pool.query(
    `SELECT EXISTS (
       SELECT 1 FROM box_ad_customers
       WHERE organization_id = $1 AND phone = $2 AND ad_id = $4
     ) AS active
     FROM organizations
     WHERE id = $1 AND slug = $5
       AND NOT EXISTS (
         SELECT 1 FROM contacts WHERE organization_id = $1 AND phone = ANY($3::text[]) AND client_type = 'empresa'
       )
       AND (
         EXISTS (SELECT 1 FROM contacts WHERE organization_id = $1 AND phone = ANY($3::text[]))
         OR EXISTS (SELECT 1 FROM orders WHERE organization_id = $1 AND customer_phone = ANY($3::text[]))
         OR EXISTS (SELECT 1 FROM shopify_orders WHERE organization_id = $1 AND customer_phone = ANY($3::text[]))
       )`,
    [orgId, normalized, phoneVariants(normalized), MANUAL_SOURCE, STORE_SLUG]);
  return customer ? { phone: normalized, active: customer.active } : null;
}

async function promotionalPricingPhones(pool, orgId) {
  const { rows } = await pool.query(
    `SELECT DISTINCT member.phone
     FROM box_ad_customers member
     JOIN organizations org ON org.id = member.organization_id
     WHERE member.organization_id = $1 AND org.slug = $2
       AND member.entry_message_id <> ''
       AND (member.ad_id = ANY($3::text[]) OR (
         member.ad_id = $4 AND NOT EXISTS (
           SELECT 1 FROM contacts c
           WHERE c.organization_id = member.organization_id AND c.client_type = 'empresa'
             AND c.phone IN (member.phone, '+' || member.phone,
               CASE WHEN member.phone ~ '^569[0-9]{8}$' THEN substr(member.phone, 3) END,
               CASE WHEN member.phone ~ '^569[0-9]{8}$' THEN '+' || substr(member.phone, 3) END)
         )
       ))`,
    [orgId, STORE_SLUG, AD_SOURCES, MANUAL_SOURCE]);
  return rows.map(row => row.phone);
}

async function setManualPricing(pool, orgId, phone, active) {
  if (active) {
    await pool.query(
      `INSERT INTO box_ad_customers (organization_id, phone, ad_id, entry_message_id)
       VALUES ($1, $2, $3, $3) ON CONFLICT (organization_id, phone, ad_id) DO NOTHING`,
      [orgId, phone, MANUAL_SOURCE]);
  } else {
    await pool.query('DELETE FROM box_ad_customers WHERE organization_id = $1 AND phone = $2 AND ad_id = $3',
      [orgId, phone, MANUAL_SOURCE]);
  }
}

async function resolve({ pool, orgId, isDiezRios, phone, destination, ad, inbound, draft, products, businessDate, allowEnrollment = true, allowManual = true }) {
  const normalized = promotionPhone(phone);
  if (!isDiezRios || !normalized) return null;
  const sources = allowManual ? [...AD_SOURCES, MANUAL_SOURCE] : AD_SOURCES;
  const {rows: [member]} = await pool.query(
    'SELECT ad_id, entry_message_id FROM box_ad_customers WHERE organization_id=$1 AND phone=$2 AND ad_id=ANY($3::text[]) ORDER BY (ad_id=$4) DESC, ad_id LIMIT 1',
    [orgId, normalized, sources, MANUAL_SOURCE]);
  const manual = member?.ad_id === MANUAL_SOURCE;
  const kapsoAd = ad?.ad_id === KAPSO_EGG_AD && ad.provider === 'kapso';
  const directAd = EVOLUTION_AD_IDS.includes(ad?.ad_id) && ad.provider === 'evolution' &&
    new Date(ad.first_seen_at) >= new Date(PROMO_SWITCH_AT) && normalizePhone(destination) === '56942876413';
  const xlOpeningAd = XL_OPENING_AD_IDS.includes(ad?.ad_id);
  const matchingAd = (kapsoAd || directAd || xlOpeningAd) && ad.source_type !== 'manual_recovery' && ad.message_id != null;
  const canOpen = xlOpeningAd ? allowEnrollment : !manual;
  const fresh = Boolean(canOpen && matchingAd && inbound?.id != null && String(inbound.id) === String(ad.message_id));
  let entryMessageId = member?.entry_message_id;
  // A delivered follow-up can be answered on a different sales line than the original ad.
  let trial = null;
  if (!manual && businessDate === '2026-11-09' && allowEnrollment) {
    const {rows} = await pool.query(`SELECT r.whatsapp_message_id FROM broadcast_campaign_recipients r
      JOIN broadcast_campaigns b ON b.organization_id=r.organization_id AND b.id=r.campaign_id
      WHERE r.organization_id=$1 AND r.destination_phone=ANY($2::text[]) AND b.template_name=$3
      AND r.result_status='accepted' AND r.whatsapp_message_id IS NOT NULL LIMIT 1`,
      [orgId, phoneVariants(normalized), 'prueba-huevos-xl-20261109']);
    trial = rows[0]?.whatsapp_message_id;
  }
  if (!entryMessageId && !trial) {
    if (!allowEnrollment) return null;
    const currentEntry = matchingAd && (fresh || kapsoAd || draft?.box_ad_message_id === String(ad.message_id)) ? ad : null;
    // Recover earlier entries even when a different ad was clicked later.
    const {rows} = await pool.query(`SELECT a.ad_id, a.message_id, a.first_seen_at
        FROM whatsapp_attributions a
        JOIN conversations c ON c.id=a.conversation_id AND c.organization_id=a.organization_id
        JOIN whatsapp_channels w ON w.id=c.whatsapp_channel_id AND w.organization_id=c.organization_id
        WHERE a.organization_id=$1 AND a.provider='evolution' AND a.message_id IS NOT NULL
          AND ((a.ad_id=ANY($2::text[]) AND a.first_seen_at >= $5::timestamptz)
            OR (a.ad_id=$6 AND a.first_seen_at < $5::timestamptz))
          AND a.source_type IS DISTINCT FROM 'manual_recovery'
          AND w.phone_number=ANY($3::text[]) AND c.phone_number=ANY($4::text[])
        ORDER BY a.first_seen_at, a.id LIMIT 1`,
        [orgId, EVOLUTION_AD_IDS, phoneVariants('56942876413'), phoneVariants(normalized), PROMO_SWITCH_AT, PREVIOUS_AD_ID]);
    const entry = xlOpeningAd && currentEntry ? currentEntry : rows[0] || currentEntry;
    if (!entry?.message_id) return null;
    const purchases = await loadPurchases(pool, orgId, [normalized]);
    const orderedBeforeAd = purchases.some(order => !entry.first_seen_at || new Date(order.date) <= new Date(entry.first_seen_at));
    if (orderedBeforeAd && !(xlOpeningAd && currentEntry)) return null;
    entryMessageId = String(entry.message_id);
    if (!orderedBeforeAd) {
      await pool.query(`INSERT INTO box_ad_customers (organization_id,phone,ad_id,entry_message_id)
        VALUES ($1,$2,$3,$4) ON CONFLICT (organization_id,phone,ad_id) DO NOTHING`, [orgId, normalized, entry.ad_id, entryMessageId]);
    }
  }
  const prices = new Map(PRICES);
  if ((xlOpeningAd && matchingAd) || XL_OPENING_AD_IDS.includes(member?.ad_id)) {
    for (const [sku, totals] of AD_TRAY_TOTALS) {
      const standard = prices.get(sku);
      prices.set(sku, { ...standard, totals: [...totals, ...standard.totals.slice(totals.length)], pairGroup: sku });
    }
  } else if (trial) {
    entryMessageId ||= trial;
    const standard = prices.get(XL_TRAY_SKU);
    prices.set(XL_TRAY_SKU, { ...standard, totals: [9000, 15000, ...standard.totals.slice(2)] });
  }
  for (const [sku, rule] of prices) {
    if (sku.endsWith('-MIXTO')) prices.set(coffeeSku(sku), rule);
  }
  const offers = products.filter(p => prices.has(p.sku) && p.active !== false && (!p.special_price || manual) &&
    (p.inventoryQuantity == null || p.inventoryQuantity > 0) && (!xlOpeningAd || p.available !== false));
  const specialPrices = Object.fromEntries(offers.map(product => {
    const rule = prices.get(product.sku);
    if (!rule.totals) return [product.id, rule];
    const box = offers.find(p => p.sku === rule.boxSku);
    return [product.id, { totals: rule.totals, boxProductId: box?.id, ...(rule.pairGroup && { pairGroup: rule.pairGroup }) }];
  }));
  return {
    messageId: xlOpeningAd && fresh ? String(ad.message_id) : entryMessageId,
    fresh, xlFirst: xlOpeningAd && fresh, trialEligible: xlOpeningAd && matchingAd, manual, offers, specialPrices,
    salesGuidance: 'Responde primero lo que pidió el cliente. Si busca mayor cantidad o pregunta por cajas en general, recomienda la caja XL de 120 cuando figure disponible. Si busca los huevos más grandes o pide Jumbo, ofrece el formato Jumbo disponible. Usa los precios indicados y conserva el formato que el cliente elija.',
    products: products.map(product => {
      const rule = prices.get(product.sku);
      if (!rule) return product;
      const price = rule.totals?.[0] ?? rule;
      return { ...product, price, priceMin: price, priceMax: price, description: '',
        compare_price: null, bulk_price: null, quantity_prices: [] };
    }),
    reply: offers.length ? 'Estos son tus precios de cliente para huevos de gallinas libres:\n\n' +
      offers.map(p => offerLine(p, prices)).join('\n\n') +
      '\n\n¿Qué formato y cantidad necesitas?' : 'En este momento no hay formatos disponibles para esta promoción.',
  };
}

// Keep checkout, mixed product questions and delivery questions in their own flows.
function directPriceReply(message, offer) {
  if (!offer) return null;
  const text = String(message || '').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
  if (!/\b(?:precios?|valor(?:es)?|cuant[oa]s?|cuest\w*|a como|a cuanto|cotiz\w*)\b/.test(text) ||
      /\b(?:ques\w*|aceitunas?|leche|despacho|envio|mayor|factura|blanc\w*|pedido|confirm\w*|manana)\b/.test(text) ||
      /\bprimera\s+(?:compra|vez|entrega)\b/.test(text)) return null;
  const asksCoffee = /\bcafes?\b/.test(text);
  const asksMixed = /\bmixt[oa]s?\b/.test(text);
  const box = /\b(?:cajas?|120|180)\b/.test(text);
  const tray = /\b(?:bandejas?|20|30|60)\b/.test(text);
  const boxSizes = text.match(/\b(?:120|180)\b/g);
  const kinds = [
    [/\bm\b/, 'M'],
    [/\b(?:l|primera)\b/, 'L'],
    [/\b(?:xl|extras?)\b/, 'XL'],
    [/\bjumbo\b/, 'JUMBO'],
  ].filter(([pattern]) => pattern.test(text)).map(([, kind]) => kind);
  const traySizes = text.match(/\b(?:20|30|60)\b/g);
  // Specific multi-pack quantities go through the existing quantity calculator.
  if (/\b(?:[3-9]|\d{2,}|tres|cuatro|cinco|seis|siete|ocho|nueve|diez)\s+(?:bandejas?|cajas?)\b/.test(text)) return null;
  const offeredProducts = box && !tray && !boxSizes && !kinds.length
    ? [...offer.offers.filter(p => p.sku === XL_BOX_SKU), ...offer.offers.filter(p => p.sku !== XL_BOX_SKU)]
    : offer.offers;
  const lines = offeredProducts.flatMap(p => {
    // Box and tray SKUs share the caliber and size positions after DR-EGG.
    const [, , type, grade, count, color] = p.sku.split('-');
    const isBox = type === 'BOX';
    if ((box !== tray && isBox !== box) || (kinds.length && !kinds.includes(grade))) return [];
    const units = Number(count);
    if (isBox && boxSizes && !boxSizes.includes(String(units))) return [];
    if (!isBox && traySizes && !traySizes.some(size => Number(size) === units || Number(size) === units * 2)) return [];
    const kind = grade === 'JUMBO' ? 'Jumbo' : grade;
    const price = offer.specialPrices[p.id];
    if (isBox && /\b(?:dos|2)\s+cajas?\b/.test(text)) return [`Dos cajas de ${units} huevos ${kind} cada una (${2*units} huevos): ${money(price*2)} en total.`];
    if (isBox) return [`Caja de ${units} huevos ${kind}: ${money(price)}.`];
    const hasMixed = offer.offers.some(product => product.sku === mixedSku(p.sku));
    const hasCoffee = offer.offers.some(product => product.sku === coffeeSku(p.sku));
    if (asksCoffee && !asksMixed && color !== 'CAFE') return [];
    if (asksMixed && !asksCoffee && color !== 'MIXTO') return [];
    if (asksCoffee === asksMixed && color === 'CAFE' && hasMixed) return [];
    const colorLabel = asksCoffee === asksMixed && color === 'MIXTO' && hasCoffee ? 'mixtos o cafés'
      : color === 'CAFE' ? 'cafés' : 'mixtos';
    return [`Bandeja de ${units} huevos ${kind} ${colorLabel}: ${money(price.totals[0])}. Dos bandejas (${units*2} huevos): ${money(price.totals[1])} en total.`];
  });
  return lines.length ? lines.join('\n') : null;
}

function concernsBoxes(message, draft, offer) {
  if (draft?.box_ad_message_id || /\b(?:cajas?|mixt[oa]s?|180|120|100|promo(?:ci[oó]n)?)\b/iu.test(message)) return true;
  return (draft?.items || []).some(item => offer.specialPrices[item.product_id] != null ||
    offer.offers.some(product => product.title === (item.product_name || item.name)));
}

module.exports = { AD_ID, EVOLUTION_AD_IDS, XL_OPENING_AD_IDS, XL_OPENING_PROMPT, M_FOLLOW_UP_QUESTION, mFollowUpReply, singleXlTrayPrice, PREVIOUS_AD_ID, KAPSO_EGG_AD, resolve, concernsBoxes, directPriceReply, openingReply, manualPricingContact, setManualPricing, promotionalPricingPhones };
