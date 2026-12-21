'use strict';

const colors = { MIXTO: 'mixtas (café y blancos)', CAFE: 'solo café', BLANCO: 'solo blancas' };
const normalize = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const itemName = item => item.product_name || item.name || item.title || '';

function boxFormat(value) {
  const title = normalize(value);
  if (!/\bcajas?\b/.test(title) || /\b(?:combo|pack)\b/.test(title)) return null;
  const calibre = title.match(/\b(?:jumbo|xl|l|m|s)\b/)?.[0];
  const trayUnits = title.match(/\bbandejas?\s+(?:de\s+)?(\d{1,2})\b/)?.[1];
  const totalUnits = title.match(/\b(?:100|120|180)\b/)?.[0];
  if (!calibre) return null;
  const grade = calibre.toUpperCase();
  if (trayUnits) return { key: `BOX-TRAYS-${grade}-${trayUnits}`, grade, units: trayUnits, kind: 'boxTrays' };
  return { key: totalUnits ? `BOX-${grade}-${totalUnits}` : null, grade, units: totalUnits, kind: 'box' };
}

function trayFormat(value) {
  const title = normalize(value);
  if (/\b(?:cajas?|pack|combo)\b/.test(title)) return null;
  const grade = title.match(/\b(?:jumbo|xl|l|m|s)\b/)?.[0]?.toUpperCase();
  const units = title.match(/\bbandeja\s+(?:de\s+)?(20|30)\b/)?.[1]
    || (/\bhuevos?\b/.test(title) ? title.match(/\(\s*(20|30)\s*\)/)?.[1] : null);
  return grade && units ? { key: grade + '-' + units, grade, units, kind: 'tray' } : null;
}

function variants(products, specialPrices) {
  const formats = new Map();
  for (const product of products) {
    const match = /^DR-EGG-V2-(S|M|L|XL|JUMBO)-(20|30)-(MIXTO|CAFE|BLANCO)$/.exec(product.sku || '');
    if (product.active === false || product.available === false || (product.inventoryQuantity != null && Number(product.inventoryQuantity) === 0)) continue;
    const color = match ? match[3] : requestedColors(normalize(product.title))[0];
    const format = match ? { key: match[1] + '-' + match[2], grade: match[1], units: match[2], kind: 'tray' }
      : boxFormat(product.title) || (product.is_business === true ? trayFormat(product.title) : null);
    if (!format?.key || !Object.hasOwn(colors, color)) continue;
    if (!formats.has(format.key)) formats.set(format.key, { ...format, options: {} });
    const { options } = formats.get(format.key);
    const current = options[color];
    const priority = candidate => Number(Number(specialPrices[candidate.id]) > 0) * 2 + Number(candidate.is_business === true);
    if (!current || priority(product) > priority(current)) options[color] = product;
  }
  return formats;
}

function itemFormat(item, formats) {
  const name = normalize(itemName(item));
  if (item.free_gift || /\b(?:pack|combo)\b/.test(name)) return null;
  const box = boxFormat(name);
  if (box) {
    if (box.key) return formats.has(box.key) ? box.key : null;
    const matches = [...formats.values()].filter(format => format.kind === 'box' && format.grade === box.grade);
    return matches.length === 1 ? matches[0].key : null;
  }
  const exact = [...formats].find(([, format]) => Object.values(format.options).some(product =>
    normalize(product.title) === name || (item.product_id != null && String(product.id) === String(item.product_id))));
  if (exact) return exact[0];
  if (!/\b(?:bandejas?|huevos?)\b/.test(name)) return null;
  const grade = name.match(/\b(?:jumbo|xl|l|m|s|primera)\b/)?.[0];
  if (!grade) return null;
  const units = name.match(/\b(?:20|30)\b/)?.[0];
  const matches = [...formats].filter(([, format]) =>
    format.kind === 'tray' && format.grade === (grade === 'primera' ? 'L' : grade.toUpperCase()) && (!units || units === format.units));
  return matches.length === 1 ? matches[0][0] : null;
}

function splitJoinedColor(text) {
  return text.replace(/\b(las?|los)(cafes?|mixt[oa]s?|blanc[oa]s?)\b/g, '$1 $2');
}

function requestedColors(text) {
  const positive = text.replace(/\b(?:no(?: quiero| prefiero)?|sin)\s+(?:(?:las?|los|solo)\s+)?(?:cafes?|mixt[oa]s?|blanc[oa]s?)\b/g, '');
  if (positive !== text) return requestedColors(positive);
  if (/\b(?:mixt[oa]s?|cafes?|blanc[oa]s?)\s+o\s+(?:solo\s+)?(?:mixt[oa]s?|cafes?|blanc[oa]s?)\b/.test(text)) return [];
  if (/\bde cada\b/.test(text)) return ['split'];
  const counts = { una: 1, un: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6 };
  const portions = [...text.matchAll(/\b(una|un|dos|tres|cuatro|cinco|seis|\d{1,3}) (?:(?:bandejas?|cajas?) )?(mixt[oa]s?|cafes?|blanc[oa]s?)\b/g)];
  if (portions.length > 1) return portions.flatMap(([, count, color]) =>
    Array.from({ length: counts[count] ?? Number(count) }, () => color.startsWith('mixt') ? 'MIXTO' : color.startsWith('cafe') ? 'CAFE' : 'BLANCO'));
  if (/\bmixt[oa]s?\b.*\by\b.*\bcafes?\b|\bcafes?\b.*\by\b.*\bmixt[oa]s?\b/.test(text)) return ['distribution_needed'];
  if (/\bmixt[oa]s?\b|\b(?:cafe(?:s)? y blanc[oa]s?|blanc[oa]s? y cafe(?:s)?)\b/.test(text)) return ['MIXTO'];
  if (/\bcafes?\b/.test(text)) return ['CAFE'];
  if (/\bblanc[oa]s?\b/.test(text)) return ['BLANCO'];
  return [];
}

function colorReplyText(message) {
  return splitJoinedColor(normalize(message))
    .replace(/^\s*(?:perdon(?:a|ame|e)?|disculp(?:a|ame|e)|me equivoque|mejor(?!\s+si\b))\b[\s,:.]+/, '');
}

function isColorOnlyReply(message) {
  const text = colorReplyText(message).replace(/\p{Extended_Pictographic}|\uFE0F/gu, '').trim();
  return /^(?:(?:en|las?|los|ambas|todos|solo|las dos)\s+)*(?:mixt[oa]s?(?:\s*[,(:-]?\s*(?:cafes? y blanc[oa]s?|blanc[oa]s? y cafes?)\)?)?|cafes?(?: y blanc[oa]s?)?|blanc[oa]s?(?: y cafes?)?)(?:[ ,]+(?:por favor|gracias))?[.!]?$/.test(text);
}

// Recover a recent customer choice only when the next reply repeated the
// same color for the same tray format before the order draft was complete.
function acknowledgedColor(history, formatKey, formats, message, now) {
  if (formats.get(formatKey)?.kind !== 'tray') return [];
  const turns = history.slice(-5);
  if (turns.at(-1)?.direction === 'inbound' && turns.at(-1).content === message) turns.pop();
  for (let index = turns.length - 2; index >= 0; index--) {
    const inbound = turns[index];
    const outbound = turns[index + 1];
    if (inbound.direction !== 'inbound') continue;
    if (!isColorOnlyReply(inbound.content)) {
      const quantityReply = normalize(inbound.content).replace(/\p{Extended_Pictographic}|\uFE0F/gu, '').trim();
      if (/^(?:solo )?(?:una|un|dos|tres|\d{1,2})(?: bandejas?)?(?:,\s*(?:gracias|vivo sol[oa]))?[.!]?$/.test(quantityReply)) continue;
      return [];
    }
    if (outbound.direction !== 'outbound') return [];
    if (inbound.created_at) {
      const age = new Date(now) - new Date(inbound.created_at);
      if (!(age >= 0 && age <= 2 * 60 * 60 * 1000)) return [];
    }
    const quote = normalize(outbound.content).split(/[\n¿?]/, 1)[0];
    const [grade, units] = formatKey.toLowerCase().split('-');
    const formatsMentioned = new Set(quote.match(/\b(?:jumbo|xl|l|m|s|primera)\b/g));
    if (formatsMentioned.size !== 1 || (!formatsMentioned.has(grade) && !(grade === 'l' && formatsMentioned.has('primera')))
      || quote.match(/\b(?:20|30)\b/)?.[0] !== units || itemFormat({ product_name: quote }, formats) !== formatKey) return [];
    const [choice] = requestedColors(colorReplyText(inbound.content));
    const quotedColors = requestedColors(quote);
    return quotedColors.length === 1 && quotedColors[0] === choice ? [choice] : [];
  }
  return [];
}

function chooseColors({ products, previous, draft, message, affirmative, history = [], deliveryFollowup = false, now, specialPrices = {} }) {
  const formats = variants(products, specialPrices);
  if (!formats.size) return null;
  const text = colorReplyText(message);
  const pending = previous._egg_color_pending;
  const isColorReply = isColorOnlyReply(message)
    || Boolean(pending && /\b(?:para|el)\s+(?:hoy|manana|lunes|martes|miercoles|jueves|viernes|sabado|domingo)\s+(?:solo\s+)?(?:cafes?|mixt[oa]s?|blanc[oa]s?)(?:\s+gracias)?[.!]?\s*$/.test(text))
    || /^\s*(?:(?:en|las?|los|ambas|todos|solo|las dos|una|1|dos|2)\s+)*(?:cafes?|mixt[oa]s?|blanc[oa]s?)\b/.test(text)
    || /\b(?:bandejas?|cajas?|huevos?|prefiero|quiero|dejame|anotame|de cada)\b/.test(text)
    || /^\s*(?:jumbo|xl|l|m|s|primera)\s+(?:en\s+)?(?:cafes?|mixt[oa]s?|blanc[oa]s?)\s*[.!]?\s*$/.test(text);
  const requested = isColorReply ? requestedColors(text) : [];
  const indifferent = /\b(?:me da (?:lo )?mismo|cualquiera|la que tengan|lo que tengan)\b/.test(text);
  const namedGrades = new Set(text.match(/\b(?:jumbo|xl|l|m|s|primera)\b/g));
  const namedGrade = [...namedGrades][0];
  const namedBox = boxFormat(text);
  const namedUnits = namedBox?.units || text.match(/\b(?:15|20|30|100|120|180)\b/)?.[0];
  const preserveItems = (pending || isColorOnlyReply(message)) && !namedGrade && !namedUnits && !/\b(?:agrega\w*|quita\w*|elimina\w*|caja|en vez)\b/.test(text)
    && (requested.length || indifferent || affirmative || !draft.items?.length);
  const items = preserveItems ? previous.items : draft.items;
  const groups = new Map();
  for (const [index, item] of (items || []).entries()) {
    const key = itemFormat(item, formats);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ item, index });
  }
  const targeted = [...groups.keys()].filter(key => {
    const { grade, units, kind } = formats.get(key);
    return (!namedGrade || grade === (namedGrade === 'primera' ? 'L' : namedGrade.toUpperCase()))
      && (!namedBox || kind === namedBox.kind) && (!namedUnits || units === namedUnits);
  });
  const target = namedGrades.size > 1 ? null
    : pending && targeted.includes(pending) && !namedGrade && !namedUnits ? pending
      : targeted.length === 1 ? targeted[0] : null;
  const choices = {};
  const replaced = new Map();
  let unresolved;
  for (const [key, entries] of groups) {
    const { grade, units, kind, options } = formats.get(key);
    const available = Object.keys(colors).filter(color => options[color]);
    const quantity = entries.reduce((sum, { item }) => sum + (Number(item.quantity) || 1), 0);
    const previousEntries = (previous.items || []).filter(item => itemFormat(item, formats) === key);
    const previousColors = previousEntries.map(item => {
      const product = products.find(candidate => item.product_id != null && String(item.product_id) === String(candidate.id)
        && normalize(itemName(item)) === normalize(candidate.title));
      return product && requestedColors(normalize(product.title)).find(color => available.includes(color));
    });
    const remembered = pending !== key && previousColors.length === 1 && previousColors[0] ? previousColors : null;
    let selected = previous._egg_color_choices?.[key] || remembered;
    if (!selected && !pending && groups.size === 1 && !requested.length && deliveryFollowup) {
      const acknowledged = acknowledgedColor(history, key, formats, message, now);
      if (acknowledged.length) selected = acknowledged;
    }
    if (key === target) {
      if (requested[0] === 'split') selected = quantity === 2 && options.MIXTO && options.CAFE ? ['MIXTO', 'CAFE'] : null;
      else if (requested.length) selected = requested;
      else if (pending === key && (indifferent || affirmative && available.length === 1)) selected = [available[0]];
    }
    if (selected?.length > 1 && selected.length !== quantity) selected = null;
    const valid = selected?.length && selected.every(color => options[color]);
    if (!valid) {
      if (!unresolved) {
        const label = grade === 'JUMBO' ? 'Jumbo' : grade;
        const boxes = quantity === 1 ? 'la caja' : `las ${quantity} cajas`;
        const presentation = kind === 'boxTrays' ? `${boxes} ${label} en bandejas de ${units}`
          : kind === 'box' ? `${boxes} de ${units} huevos ${label}`
            : `${quantity === 1 ? 'la bandeja' : 'las ' + quantity + ' bandejas'} de ${units} huevos ${label}`;
        const labels = available.map(color => colors[color]);
        const reply = labels.length === 1 ? `Para ${presentation}, tenemos ${labels[0]}. ¿Te sirve esa presentación?`
          : `Para ${presentation}, ¿prefieres ${labels.join(' o ')}?`;
        unresolved = { key, reply: key === target && requested.length > 1
          ? `Para ${presentation}, ¿cuántas quieres de cada presentación? Tenemos ${labels.join(' y ')}.`
          : key === target && requested.length === 1 && colors[requested[0]] && !options[requested[0]]
            ? `Esa presentación no está disponible para este formato. ${reply}`
            : reply };
      }
      continue;
    }
    choices[key] = selected;
    const first = entries[0].item;
    replaced.set(entries[0].index, selected.map(color => {
      const product = options[color];
      const same = normalize(itemName(first)) === normalize(product.title) && entries.length === 1;
      const item = { ...(same ? first : {}), product_name: product.title, product_id: product.id,
        quantity: selected.length === 1 ? quantity : 1 };
      if (Number(specialPrices[product.id]) > 0) delete item.locked_quote;
      return item;
    }));
    for (const { index } of entries.slice(1)) replaced.set(index, []);
  }
  draft.items = (items || []).flatMap((item, index) => replaced.get(index) || [item]);
  if (Object.keys(choices).length) draft._egg_color_choices = choices;
  else delete draft._egg_color_choices;
  if (unresolved) {
    draft._egg_color_pending = unresolved.key;
    delete draft._reviewed_order;
    return unresolved.reply;
  }
  delete draft._egg_color_pending;
  return null;
}

module.exports = { chooseColors, splitJoinedColor, isColorOnlyReply };
