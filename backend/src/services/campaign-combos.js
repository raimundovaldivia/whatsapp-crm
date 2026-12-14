'use strict';

const normalize = value => String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const groupsOf = offer => Array.isArray(offer?.scope?.combo_groups) ? offer.scope.combo_groups : null;
const comboNameKey = offer => normalize(offer?.scope?.combo_name);
const productIds = groups => [...new Set(groups.flatMap(group => Array.isArray(group?.product_ids) ? group.product_ids : []))];
const inStock = (product, quantity) => product.stock == null || Number(product.stock) === -1 || Number(product.stock) >= quantity;
const money = value => '$' + Number(value).toLocaleString('es-CL');

function validate(offer, catalog) {
  const groups = groupsOf(offer);
  const errors = [];
  const warnings = [];
  if (!normalize(offer.scope.combo_name) || typeof offer.scope.combo_name !== 'string' || offer.scope.combo_name.length > 80) {
    errors.push('Indica un nombre para el combo de hasta 80 caracteres.');
  }
  if (offer.scope.shipping || offer.scope.product_ids || offer.scope.min_units != null || offer.scope.cap_units != null) {
    errors.push('El combo requiere su propio precio total y las cantidades de cada grupo.');
  }
  if (groups.length < 2 || groups.some(group => typeof group?.label !== 'string' || !normalize(group.label) || group.label.length > 80
    || !Number.isSafeInteger(group.quantity) || group.quantity < 1
    || !Array.isArray(group.product_ids) || !group.product_ids.length
    || group.product_ids.some(id => typeof id !== 'string' || !/^[1-9]\d*$/.test(id))
    || new Set(group.product_ids).size !== group.product_ids.length)) {
    errors.push('Configura al menos dos grupos con nombre, cantidad y productos válidos.');
    return { errors, warnings };
  }
  const ids = productIds(groups);
  if (String(offer.product_id) !== groups[0].product_ids[0]) errors.push('El primer grupo del combo cambió. Revisa la selección.');
  const matches = new Map(catalog.filter(product => product.available !== false).map(product => [String(product.product_id), product]));
  if (groups.some(group => group.product_ids.some(id => !matches.has(id) || !inStock(matches.get(id), group.quantity)))) {
    errors.push('Cada opción del combo debe estar disponible para la cantidad de su grupo.');
    return { errors, warnings };
  }
  if (new Set(ids.map(id => Boolean(matches.get(id).is_business))).size !== 1) {
    errors.push('Selecciona productos para el mismo tipo de cliente dentro del combo.');
  }
  if (!hasAvailableCombination(groups, matches)) errors.push('El stock no alcanza para completar los grupos del combo.');
  let floor = 0;
  for (const group of groups) {
    const costs = group.product_ids.map(id => {
      const product = matches.get(id);
      if (product.unit_cost != null && product.min_margin_pct != null) {
        return Math.ceil(Number(product.unit_cost) * (1 + Number(product.min_margin_pct) / 100));
      }
      const warning = 'Margen sin verificar para ' + product.title;
      if (!warnings.includes(warning)) warnings.push(warning);
      return 0;
    });
    floor += Math.max(...costs) * group.quantity;
  }
  const price = Number(offer.offer_price);
  const units = groups.reduce((total, group) => total + group.quantity, 0);
  if (offer.offer_price != null && (!Number.isSafeInteger(price) || price < units || price > 2147483647)) {
    errors.push('El precio total debe ser un entero válido que permita asignar al menos $1 por unidad.');
  } else if (price > 0 && price < floor) {
    errors.push('El precio total está bajo el mínimo con margen (' + money(floor) + ').');
  }
  return { errors, warnings };
}

function hasAvailableCombination(groups, products, chosen = {}, index = 0, used = new Map()) {
  if (index === groups.length) return true;
  const group = groups[index];
  const ids = chosen[index] ? [chosen[index]] : group.product_ids;
  return ids.some(id => {
    const quantity = (used.get(id) || 0) + group.quantity;
    if (!products.has(id) || !inStock(products.get(id), quantity)) return false;
    used.set(id, quantity);
    const available = hasAvailableCombination(groups, products, chosen, index + 1, used);
    used.set(id, quantity - group.quantity);
    return available;
  });
}

const hasPhrase = (text, phrase) => phrase && (' ' + text + ' ').includes(' ' + phrase + ' ');
const formatOffer = offer => offer.scope.combo_name + ' por ' + money(offer.offer_price) + ' (' +
  groupsOf(offer).map(group => group.quantity + ' × ' + group.label).join(' + ') + ')';

function withoutItems(items = [], selected = []) {
  const remaining = new Map();
  for (const item of selected) {
    const id = String(item.product_id);
    remaining.set(id, (remaining.get(id) || 0) + item.quantity);
  }
  return items.flatMap(item => {
    const id = String(item.product_id || selected.find(choice =>
      normalize(choice.product_name) === normalize(item.product_name || item.name || item.title))?.product_id);
    const count = Math.min(item.quantity, remaining.get(id) || 0);
    if (!count) return [item];
    remaining.set(id, remaining.get(id) - count);
    return item.quantity > count ? [{ ...item, quantity: item.quantity - count }] : [];
  });
}

function choiceFor(group, products, text) {
  const options = group.product_ids.map(id => [id, normalize(products.get(id)?.title)]).filter(([, title]) => title);
  const full = options.filter(([, title]) => hasPhrase(text, title));
  if (full.length) return full.length === 1 ? full[0][0] : null;
  if (options.length < 2) return null;
  const matches = options.filter(([, title]) => title.split(' ').some(word => {
    if (word.length < 3 || !hasPhrase(text, word)) return false;
    return options.filter(([, other]) => hasPhrase(other, word)).length === 1;
  }));
  return matches.length === 1 ? matches[0][0] : null;
}

function comboMenu(offers) {
  return {
    offerMenu: offers.map(offer => String(offer.id)),
    response: 'Los combos vigentes son:\n' + offers.map((offer, index) => `${index + 1}. ${formatOffer(offer)}`).join('\n')
      + '\n\n¿Cuál te interesa? Puedes responder con el número o el nombre.',
  };
}

function offersMatchingProducts(offers, catalog, text) {
  const word = value => value.replace(/s$/, '');
  const mentioned = new Set(text.split(' ').map(word));
  const terms = offers.map(offer => new Set(groupsOf(offer).flatMap(group =>
    [group.label, ...group.product_ids.map(id => catalog.get(id)?.title)]
      .flatMap(value => normalize(value).split(' ')).filter(term => /^(?:xl|[a-z]{4,})$/.test(term)).map(word))));
  const distinctive = offers.filter((_, index) => [...terms[index]].some(term => mentioned.has(term)
    && terms.every((other, otherIndex) => index === otherIndex || !other.has(term))));
  return distinctive.length ? distinctive : offers.filter((_, index) => [...terms[index]].some(term => mentioned.has(term)));
}

function turn({ offers, previous, offerMenu, products, message, affirmative = false, campaignReply = false }) {
  const text = normalize(message);
  const comboMention = /\bcombos?\b/.test(text);
  const named = offers.filter(offer => hasPhrase(text, comboNameKey(offer)))
    .filter((offer, _, matches) => !matches.some(other => comboNameKey(other) !== comboNameKey(offer)
      && hasPhrase(comboNameKey(other), comboNameKey(offer))));
  const menuNumber = Number(/^(?:la )?(?:opcion )?(\d+)(?: por favor)?$/.exec(text)?.[1]);
  const numberedOffer = menuNumber && offerMenu?.length
    ? offers.find(offer => String(offer.id) === offerMenu[menuNumber - 1]) : null;
  const pending = previous && offers.find(offer => String(offer.id) === String(previous.id));
  const declines = /^(?:(?:hola|buenas) )?no (?:quiero|gracias|me interesa|el combo)|\b(?:cancelar|sin|quita|quitar) (?:el )?combo\b/.test(text);
  if (previous && declines) return { clear: true, response: 'De acuerdo, dejo el combo fuera del pedido.' };
  if (offerMenu?.length && declines) return { offerMenu: [], response: 'De acuerdo, dejamos los combos por ahora.' };
  if (declines) return null;
  const comboReference = comboMention || /\b(?:el|la) (?:de|con)\b/.test(text);
  const termsRequested = comboReference || campaignReply || (offerMenu?.length && !menuNumber);
  if (!pending && !previous && !termsRequested && !named.length && !affirmative && !(offerMenu?.length && menuNumber)) return null;
  if (!offers.length) return {
    ...(previous && { clear: true }), offerMenu: [], response: 'No encuentro un combo vigente en esta conversación.',
  };
  const catalog = new Map(products.filter(product => !product.deprecated_at && product.active !== false && product.available !== false)
    .map(product => [String(product.id ?? product.product_id), product]));
  const matches = (!pending || offerMenu?.length || comboMention) && !named.length && termsRequested && !/\b(?:sin|no quiero)\b/.test(text)
    ? offersMatchingProducts(offers, catalog, text) : [];
  if (!pending && !previous && !comboReference && !named.length && !matches.length && !affirmative && !menuNumber) return null;
  const addressed = named.length ? named : matches.length ? matches : offers;
  const query = /\b(?:precio|cuanto|valor|incluye|trae|cuales|opciones|que combos?)\b/.test(text)
    && !/\b(?:quiero|llevo|dame|mandame|llevar)\b/.test(text);
  if (query && (!pending || comboMention || named.length)) return comboMenu(addressed);
  if ((offerMenu?.length && menuNumber && !numberedOffer) || named.length > 1 || matches.length > 1
      || /\b(?:otro combo|cambiar de combo)\b/.test(text)
      || (!pending && !numberedOffer && addressed.length !== 1)) return comboMenu(addressed);
  if (previous && !pending && !numberedOffer && !named.length) {
    return { clear: true, response: 'Ese combo ya no está disponible. Si quieres, puedo cotizarte los productos por separado.' };
  }

  const offer = numberedOffer || named[0] || matches[0] || pending || addressed[0];
  const current = String(previous?.id) === String(offer.id) ? previous : null;
  const groups = groupsOf(offer);
  const choices = { ...(current?.choices || {}) };
  for (const [index, id] of Object.entries(choices)) {
    if (!groups[index]?.product_ids.includes(id) || !catalog.has(id) || !inStock(catalog.get(id), groups[index].quantity)) delete choices[index];
  }
  const indexBeingAsked = groups.findIndex((_, index) => !choices[index]);
  const numberedChoice = menuNumber && !numberedOffer && current?.menu?.index === indexBeingAsked
    ? current.menu.options?.[menuNumber - 1] : null;
  const negate = /\b(?:sin|no quiero|no me pongas|quita|quitar)\b/.test(text);
  const correction = /\b(?:cambia|cambiar|mejor|corrige|prefiero|en vez)\b/.test(text);
  groups.forEach((group, index) => {
    const available = group.product_ids.filter(id => catalog.has(id) && inStock(catalog.get(id), group.quantity));
    if (choices[index] && !correction) return;
    const id = (index === indexBeingAsked && available.includes(numberedChoice) ? numberedChoice : null)
      || (!negate && choiceFor(group, catalog, text))
      || (group.product_ids.length === 1 ? available[0] : null);
    if (!id || !available.includes(id)) return;
    // A single mention cannot pick two overlapping groups. Repeated groups are
    // still supported through successive choices in their individual menus.
    if (groups.some((other, otherIndex) => otherIndex !== index && choices[otherIndex] === id
        && other.product_ids.includes(id)) && group.product_ids.length > 1
        && !(index === indexBeingAsked && (numberedChoice === id || current?.menu?.index === index))) return;
    const next = { ...choices, [index]: id };
    if (hasAvailableCombination(groups, catalog, next)) choices[index] = id;
  });
  if (!hasAvailableCombination(groups, catalog, choices)) return { response: 'Ahora no hay stock para completar ese combo.' };
  const missing = groups.findIndex((_, index) => !choices[index]);
  const state = { id: offer.id, choices };
  if (missing === -1) {
    if (current?.complete && !correction) return numberedOffer ? { offerMenu: [], response: 'Ese combo ya está anotado en tu pedido.' } : null;
    return {
      state: { ...state, complete: true },
      items: groups.map((group, index) => ({
        product_name: catalog.get(choices[index]).title, quantity: group.quantity, product_id: choices[index],
      })),
      intro: formatOffer(offer),
    };
  }
  const group = groups[missing];
  const options = group.product_ids.filter(id => hasAvailableCombination(groups, catalog, { ...choices, [missing]: id }));
  return {
    state: { ...state, menu: { index: missing, options } },
    response: (current ? '' : formatOffer(offer) + '.\n\n') +
      '¿Qué opción prefieres para ' + group.label + ' (' + group.quantity + ')?\n' +
      options.map((id, index) => (index + 1) + '. ' + catalog.get(id).title).join('\n') +
      '\nPuedes responder con el número o el nombre.',
  };
}

function allocate(items, offer, choices, repriceRemainder) {
  const groups = groupsOf(offer);
  if (!groups || !choices) return items;
  const remaining = items.map(item => item.quantity);
  const allocations = groups.map((group, index) => {
    const selected = choices[index];
    if (!group.product_ids.includes(selected)) return null;
    let needed = group.quantity;
    const sources = [];
    for (let line = 0; line < items.length && needed > 0; line++) {
      const item = items[line];
      if (!item.matched || item.locked_quote || item.free_gift || item.campaign_group_id != null
        || String(item.product_id) !== selected) continue;
      const quantity = Math.min(remaining[line], needed);
      if (!quantity) continue;
      remaining[line] -= quantity;
      needed -= quantity;
      sources.push({ item, quantity });
    }
    return needed === 0 ? sources : null;
  });
  if (allocations.some(sources => !sources)) return items;
  const units = groups.reduce((sum, group) => sum + group.quantity, 0);
  const unitPrice = Math.floor(Number(offer.offer_price) / units);
  let remainder = Number(offer.offer_price) % units;
  const discounted = allocations.flatMap((sources, index) => sources.flatMap(({ item, quantity }) => {
    const promoted = { ...item, campaign_group_id: offer.id, campaign_combo_group: index,
      unit_source: 'promocion', promotion_offer: true };
    const higher = Math.min(remainder, quantity);
    remainder -= higher;
    return [
      ...(higher ? [{ ...promoted, quantity: higher, price: unitPrice + 1 }] : []),
      ...(quantity > higher ? [{ ...promoted, quantity: quantity - higher, price: unitPrice }] : []),
    ];
  }));
  return [...discounted, ...items.flatMap((item, index) =>
    !remaining[index] ? [] : remaining[index] === item.quantity ? [item] : repriceRemainder(item, remaining[index]))];
}

function matchesRedemption(offer, lines) {
  const groups = groupsOf(offer);
  const totals = groups.map(() => 0);
  let price = 0;
  for (const line of lines) {
    const group = groups[line.campaign_combo_group];
    const quantity = Number(line.quantity);
    const unitPrice = Number(line.price);
    if (!group?.product_ids.includes(String(line.product_id)) || !Number.isSafeInteger(quantity) || quantity < 1
      || !Number.isSafeInteger(unitPrice) || unitPrice < 1) return false;
    totals[line.campaign_combo_group] += quantity;
    price += quantity * unitPrice;
  }
  return groups.every((group, index) => group.quantity === totals[index]) && price === Number(offer.offer_price);
}

module.exports = { groupsOf, comboNameKey, productIds, validate, turn, allocate, matchesRedemption, withoutItems };
