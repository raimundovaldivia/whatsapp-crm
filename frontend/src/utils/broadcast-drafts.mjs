// Forma canónica de una oferta. Debe coincidir con canonicalOffer en backend/src/services/broadcast-drafts.js:
// la huella de aprobación la calculan ambos lados.
export function canonicalOffer(offer) {
  return {
    product_id: String(offer.product_id ?? ''),
    offer_price: Number(offer.offer_price ?? 0),
    expires_at: String(offer.expires_at ?? ''),
    scope: offer.scope ?? 'all_units',
  };
}

// Lista canónica de ofertas de un destinatario, ordenada por producto (igual que en el backend).
export function canonicalOffers(offers) {
  return (Array.isArray(offers) ? offers : [])
    .map(canonicalOffer)
    .sort((a, b) => a.product_id.localeCompare(b.product_id));
}

export function offerKey(offer) {
  return offer ? JSON.stringify(offer) : null;
}

export const OFFER_FIELD_LABELS = {
  product_id: 'producto', offer_price: 'precio', expires_at: 'vencimiento',
  scope: 'alcance', recipients: 'destinatario', margin_confirmed: 'confirmación de margen',
};

export const MAX_OFFERS_PER_RECIPIENT = 5;

export function validateDraftBatch(drafts, phones) {
  const normalizePhone = value => String(value || '').replace(/\D/g, '');
  const expected = new Set(phones.map(normalizePhone));
  const seen = new Set();
  if (!Array.isArray(drafts) || drafts.length !== expected.size) throw new Error('Falta la respuesta de algún cliente. Vuelve a preparar los mensajes; no se ha enviado nada.');
  for (const draft of drafts) {
    const phone = normalizePhone(draft?.phone);
    if (!expected.has(phone) || seen.has(phone) || !['draft', 'skip'].includes(draft.decision)) {
      throw new Error('La respuesta no coincide con la selección. No se ha enviado nada.');
    }
    seen.add(phone);
  }
  return drafts;
}

export function offerCatalog(data) {
  const products = Array.isArray(data) ? data : data?.products;
  if (!Array.isArray(products)) throw new Error('No se recibió el catálogo de productos.');
  return products.filter(product => product.active && !product.deprecated_at
    && (Number(product.stock) > 0 || Number(product.stock) === -1));
}

export function offerProductsForAudience(products, audience) {
  if (audience === 'all') return products;
  return products.filter(product => (product.is_business === true) === (audience === 'empresa'));
}

export const isDiscountOffer = offer => offer?.scope != null && Object.hasOwn(offer.scope, 'discount_pct');
export const isOrderDiscount = offer => isDiscountOffer(offer) && offer.scope.discount_target === 'order';

const isComboOffer = offer => Array.isArray(offer.scope?.combo_groups);
const comboNameKey = offer => String(offer.scope?.combo_name ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export function offerProductIds(offer) {
  if (isComboOffer(offer)) {
    return [...new Set(offer.scope.combo_groups.flatMap(group => group.product_ids))];
  }
  return offer.scope?.product_ids ?? (offer.product_id ? [String(offer.product_id)] : []);
}

export function groupedEggOffers(products) {
  const groups = new Map();
  for (const product of products) {
    const title = String(product.title || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const match = /^huevos (m|l|xl|jumbo) (blancos|cafes|mixtos) · (bandeja|caja) de ([1-9]\d*)$/.exec(title);
    if (!match) continue;
    const [, size, color, pack, units] = match;
    const key = [size, pack, units].join(':');
    if (!groups.has(key)) {
      const label = (pack === 'caja' ? 'Caja' : 'Bandeja') + ' ' + (size === 'jumbo' ? 'Jumbo' : size.toUpperCase()) + ' de ' + units;
      groups.set(key, { title: label + ' · Todos los colores', colors: new Map() });
    }
    const { colors } = groups.get(key);
    if (!colors.has(color)) colors.set(color, []);
    colors.get(color).push(String(product.id));
  }
  return [...groups.values()].filter(group => group.colors.size > 1 && [...group.colors.values()].every(ids => ids.length === 1))
    .map(({ title, colors }) => ({ title, ids: [...colors.values()].flat().sort() }));
}

export function offerExpiryInput(value) {
  if (!value) return '';
  const raw = String(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return `${raw}T23:59:59`;
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/.test(raw)) return raw;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return '';
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Santiago', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map(part => [part.type, part.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
}

// Restore text only into the current filtered audience. Never trust approvals,
// channel IDs, pricing, force flags, or contact metadata supplied by a file.
export function restoreDraftEntries(data, audience) {
  const rows = Array.isArray(data) ? data : data?.contacts;
  if (!Array.isArray(rows) || !rows.length || rows.length > 100) throw new Error('Carga entre 1 y 100 borradores.');
  const phoneOf = value => String(value || '').replace(/\D/g, '');
  const chosen = new Map(audience.map(contact => [phoneOf(contact.phone), contact]));
  if (rows.length !== chosen.size) throw new Error('Los borradores deben coincidir con todos los contactos seleccionados.');
  const seen = new Set();
  return rows.map(row => {
    const phone = phoneOf(row.phone);
    const contact = chosen.get(phone);
    if (!/^\d{8,15}$/.test(phone) || !contact || seen.has(phone) || contact.opt_out || contact.identity_blocked) {
      throw new Error('Hay un destinatario repetido, excluido o fuera de la selección.');
    }
    if (typeof row.message !== 'string' || !row.message.trim() || row.message.length > 1200 || /\{\{|\}\}/.test(row.message)) {
      throw new Error(`Revisa el texto para ${phone}: debe tener entre 1 y 1.200 caracteres y no usar variables.`);
    }
    seen.add(phone);
    const message = row.message.trim();
    return {
      contact, reason: 'Borrador guardado recuperado para revisión. Verifica su texto y completa las ofertas.',
      previewText: message, offerChecks: [], requireOffer: true,
      item: { phone: contact.phone, originalPhone: contact.phone, contactName: contact.name, message, previewText: message, offers: [] },
    };
  });
}

export function offersList(entry) {
  return Array.isArray(entry?.item?.offers) ? entry.item.offers : [];
}

export function reviewPayload(entries) {
  return entries.map(entry => ({
    phone: String(entry.item.phone).replace(/\D/g, ''),
    message: String(entry.item.message || '').trim(),
    offers: canonicalOffers(offersList(entry)),
  }));
}

export async function reviewFingerprint(entries) {
  const bytes = new TextEncoder().encode(JSON.stringify(reviewPayload(entries)));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export function editReviewedEntry(plan, index, message) {
  return { ...plan, entries: plan.entries.map((entry, i) => i === index ? {
    ...entry, previewText: message, item: { ...entry.item, message, previewText: message },
  } : entry) };
}

function shareCampaignLimit(offer, other) {
  const left = offer.scope?.shipping;
  const right = other.scope?.shipping;
  return isComboOffer(offer) !== isComboOffer(other) && left?.max_units != null
    && ['max_units', 'city', 'fee', 'free_from_units'].every(key => left[key] === right?.[key]);
}

export function excludedOfferProductIds(offer, otherOffers, sharingConfigured = false) {
  return otherOffers.filter(other => {
    if (isComboOffer(offer) && isComboOffer(other)) return false;
    return !(shareCampaignLimit(offer, other) || (sharingConfigured && isComboOffer(offer) !== isComboOffer(other)));
  }).flatMap(offerProductIds);
}

export function offersConflict(offer, other) {
  if (isOrderDiscount(offer) || isOrderDiscount(other)) return true;
  if (isComboOffer(offer) && isComboOffer(other)) {
    const name = comboNameKey(offer);
    return name !== '' && name === comboNameKey(other);
  }
  if (shareCampaignLimit(offer, other)) return false;
  const ids = offerProductIds(other);
  return offerProductIds(offer).some(id => ids.includes(id));
}

// Una oferta solo está lista si cada una fue validada tal como está escrita ahora.
export function offerReady(entry) {
  const offers = offersList(entry);
  if (entry.requireOffer && !offers.length) return false;
  if (!offers.length) return true;
  if (offers.some((offer, index) => offers.slice(index + 1).some(other => offersConflict(offer, other)))) return false;
  const checks = entry.offerChecks || [];
  return offers.every((offer, i) => checks[i]?.ok === true && checks[i].key === offerKey(offer));
}

export function draftReady(entry) {
  const message = entry.item.message;
  return typeof message === 'string' && message.trim().length > 0 && message.length <= 1200
    && !/\{\{|\}\}/.test(message) && offerReady(entry);
}

export function approvableDraftIndices(entries, reviewed) {
  return entries.flatMap((entry, index) => !reviewed.has(index) && draftReady(entry) ? [index] : []);
}

export function canApproveDrafts(plan, reviewed) {
  return !!plan?.entries?.length && plan.entries.every((entry, index) => reviewed.has(index) && draftReady(entry));
}

// Reemplaza la lista de ofertas de un destinatario y pide validarla de nuevo.
export function setEntryOffers(plan, index, offers) {
  return { ...plan, entries: plan.entries.map((entry, i) => i === index
    ? { ...entry, item: { ...entry.item, offers }, offerChecks: [] } : entry) };
}

export function offersSnapshot(entry) {
  return JSON.stringify(offersList(entry));
}

// Guarda resultados de validación solo si la lista no cambió mientras se validaba.
export function setEntryOfferChecks(plan, index, results, snapshot) {
  return { ...plan, entries: plan.entries.map((entry, i) => i === index && offersSnapshot(entry) === snapshot
    ? { ...entry, offerChecks: offersList(entry).map((offer, k) => ({
      ...(results[k] || { ok: false, missing: ['validación'], errors: [] }), key: offerKey(offer),
    })) } : entry) };
}

// Reemplaza las ofertas incompatibles cada vez que se aplica una oferta a todo el público.
export function applyOfferToAll(plan, fields, matchesAudience = () => true) {
  return { ...plan, entries: plan.entries.map(entry => {
    if (!matchesAudience(entry.contact)) return entry;
    const others = offersList(entry).filter(offer => !offersConflict(offer, fields));
    const offers = [...others, { ...fields, recipients: [entry.item.phone] }];
    return { ...entry, item: { ...entry.item, offers }, offerChecks: [] };
  }) };
}

// Códigos estables agrupan exclusiones aunque el detalle incluya días o nombres.
export function summarizeDraftAudience(prepared, excluded = []) {
  const labels = {
    unavailable: 'Contacto no disponible', opt_out: 'Baja o contacto excluido', purchase_details: 'Revisar productos y cantidades de la última compra',
    offer_audience: 'Sin oferta para este tipo de cliente', audience: 'Fuera del público elegido', recent_decline: 'Rechazo en las últimas 48 horas',
    recent_issue: 'Reclamo o gestión sensible reciente', recent_campaign: 'Campaña reciente sin respuesta',
    instruction: 'Exclusión según la instrucción', manual: 'Excluido durante la revisión',
  };
  const groups = new Map();
  for (const item of excluded) {
    const key = item.reasonCode || item.reason || 'Sin motivo informado';
    const group = groups.get(key) || { key, label: labels[key] || item.reason || key, count: 0 };
    group.count++;
    groups.set(key, group);
  }
  return { total: prepared + excluded.length, prepared, excluded: excluded.length, reasons: [...groups.values()] };
}
