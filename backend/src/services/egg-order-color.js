'use strict';

const colors = { MIXTO: 'mixtas (café y blancos)', CAFE: 'solo café', BLANCO: 'solo blancas' };
const normalize = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const itemName = item => item.product_name || item.name || item.title || '';

function variants(products) {
  const formats = new Map();
  for (const product of products) {
    const match = /^DR-EGG-V2-(S|M|L|XL|JUMBO)-(20|30)-(MIXTO|CAFE|BLANCO)$/.exec(product.sku || '');
    if (!match || product.active === false || product.available === false || (product.inventoryQuantity != null && Number(product.inventoryQuantity) === 0)) continue;
    const [, grade, units, color] = match;
    const key = grade + '-' + units;
    if (!formats.has(key)) formats.set(key, { grade, units, options: {} });
    formats.get(key).options[color] = product;
  }
  return formats;
}

function trayColorWithoutGrade(message) {
  const text = normalize(message);
  if (/[¿?]|\b(?:precio|cuanto|cotiz\w*|no quiero|cancela\w*|anula\w*|depende|pero|si (?:hay|llega))\b/u.test(text)) return null;
  const matches = [...text.matchAll(/(?:^|\n)\s*(?:(?:quiero|necesito|deme|dame|me llevo|anotame)\s+)?(una|dos|tres|[1-9]\d*)\s+bandejas?(?:\s+de\s+(20|30)(?:\s+huevos?)?)?\s+(mixt[oa]s?|cafes?|blanc[oa]s?)(?:\s+de\s+(20|30)(?:\s+huevos?)?)?\s*(?:por favor)?[.!]?(?=\n|$)/gu)];
  if (matches.length !== 1 || /\b(?:otra bandeja|cajas?|packs?|jumbo|xl|l|m|s|medianos?|grandes?|extragrandes?)\b/u.test(text)) return null;
  const [, quantity, firstUnits, color, lastUnits] = matches[0];
  return { quantity: ({ una: 1, dos: 2, tres: 3 }[quantity] || Number(quantity)), color: colorCode(color),
    units: firstUnits || lastUnits || null };
}

function trayGradeChoice(message) {
  return normalize(message).trim().match(/^(?:(?:tamano|calibre)\s+)?(jumbo|xl|l|m|s|median[oa]s?|grandes?|extragrandes?)(?:\s+de\s+(20|30))?(?:[, ]+por favor)?[.!]*$/u);
}

function resolveTrayGrade(products, selection, message, previousGrade) {
  const choice = trayGradeChoice(message);
  const gradeName = choice?.[1];
  const grade = gradeName
    ? (/^median/u.test(gradeName) ? 'M' : /^extra/u.test(gradeName) ? 'XL' : /^grande/u.test(gradeName) ? 'L' : gradeName.toUpperCase())
    : selection.grade || previousGrade;
  const units = selection.units || choice?.[2] || normalize(message).trim().match(/^(?:de )?(20|30)(?: huevos?)?[.!]*$/u)?.[1];
  const options = [...variants(products).values()].filter(format => (!selection.units || format.units === selection.units)
    && format.options[selection.color] && Number(format.options[selection.color].stock ?? -1) !== 0);
  const formats = options.filter(format => format.grade === grade && (!units || format.units === units));
  if (formats.length === 1) return { product: formats[0].options[selection.color] };
  const sizes = [...new Set(options.map(format => format.grade))];
  if (!sizes.length) return { response: 'Por ahora no tengo esa bandeja disponible en el color que pediste. ¿Te sirve otro color?' };
  if (formats.length > 1) return { grade, response: `Para el tamaño ${grade}, ¿prefieres la bandeja de 20 o la de 30 huevos?` };
  const availableSizes = sizes.length > 1 ? sizes.slice(0, -1).join(', ') + ' o ' + sizes.at(-1) : sizes[0];
  return { response: `¿Qué tamaño prefieres para tu pedido: ${availableSizes}?` };
}

function itemFormat(item, formats) {
  const name = normalize(itemName(item));
  if (item.free_gift || /\b(?:cajas?|pack|combo)\b/.test(name)) return null;
  const exact = [...formats].find(([, format]) => Object.values(format.options).some(product =>
    normalize(product.title) === name || (item.product_id != null && String(product.id) === String(item.product_id))));
  if (exact) return exact[0];
  if (!/\b(?:bandejas?|huevos?)\b/.test(name)) return null;
  const grade = name.match(/\b(?:jumbo|xl|l|m|s|primera)\b/)?.[0];
  if (!grade) return null;
  const units = name.match(/\b(?:20|30)\b/)?.[0];
  const matches = [...formats].filter(([, format]) =>
    format.grade === (grade === 'primera' ? 'L' : grade.toUpperCase()) && (!units || units === format.units));
  return matches.length === 1 ? matches[0][0] : null;
}

function splitJoinedColor(text) {
  return text.replace(/\b(las?|los)(cafes?|mixt[oa]s?|blanc[oa]s?)\b/g, '$1 $2');
}

const trailingColorRejection = /\b(cafes?|mixt[oa]s?|blanc[oa]s?)\s*[,;:]?\s+no(?=$|[\s,.!?])/g;

function colorCode(color) {
  return color.startsWith('mixt') ? 'MIXTO' : color.startsWith('cafe') ? 'CAFE' : 'BLANCO';
}

function requestedColors(text) {
  text = text.replace(trailingColorRejection, '');
  const positive = text.replace(/\b(?:no(?: quiero| prefiero)?|sin)\s+(?:(?:las?|los|solo)\s+)?(?:cafes?|mixt[oa]s?|blanc[oa]s?)\b/g, '');
  if (positive !== text) return requestedColors(positive);
  if (/\b(?:mixt[oa]s?|cafes?|blanc[oa]s?)\s+o\s+(?:solo\s+)?(?:mixt[oa]s?|cafes?|blanc[oa]s?)\b/.test(text)) return [];
  if (/\bde cada\b/.test(text)) return ['split'];
  const counts = { una: 1, un: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6 };
  const portions = [...text.matchAll(/\b(una|un|dos|tres|cuatro|cinco|seis|\d{1,3}) (?:bandejas? )?(mixt[oa]s?|cafes?|blanc[oa]s?)\b/g)];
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
    .replace(/([*_~]+)([^*_~\r\n]+)\1/g, '$2')
    .replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D]+/gu, ' ')
    .trim()
    .replace(/^(?:puede ser|le puse)\s+(?=(?:mixt[oa]s?|cafes?|blanc[oa]s?)\b)/u, '')
    .replace(/\s+para probar([.!]?)$/u, '$1')
    .replace(/^(?:perdon(?:a|ame|e)?|disculp(?:a|ame|e)|me equivoque|mejor(?!\s+si\b))\b[\s,:.]+/, '');
}

function isColorOnlyReply(message) {
  const text = colorReplyText(message);
  return /^(?:(?:en|las?|los|ambas|todos|solo|las dos)\s+)*(?:mixt[oa]s?(?:\s*[,(:-]?\s*(?:cafes? y blanc[oa]s?|blanc[oa]s? y cafes?)\)?)?|cafes?(?: y blanc[oa]s?)?|blanc[oa]s?(?: y cafes?)?)(?:[ ,]+(?:por favor|gracias))?[.!]?$/.test(text);
}

// Recover a recent customer choice only when the next reply repeated the
// same color for the same tray format before the order draft was complete.
function acknowledgedColor(history, formatKey, formats, message, now) {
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

function chooseColors({ products, previous, draft, message, affirmative, history = [], deliveryFollowup = false, now }) {
  const formats = variants(products);
  if (!formats.size) return null;
  const text = colorReplyText(message);
  const pending = previous._egg_color_pending;
  const isColorReply = isColorOnlyReply(message)
    || Boolean(pending && /\b(?:para|el)\s+(?:hoy|manana|lunes|martes|miercoles|jueves|viernes|sabado|domingo)\s+(?:solo\s+)?(?:cafes?|mixt[oa]s?|blanc[oa]s?)(?:\s+gracias)?[.!]?\s*$/.test(text))
    || /^\s*(?:(?:en|las?|los|ambas|todos|solo|las dos|una|1|dos|2)\s+)*(?:cafes?|mixt[oa]s?|blanc[oa]s?)\b/.test(text)
    || /\b(?:bandejas?|huevos?|prefiero|quiero|dejame|anotame|de cada)\b/.test(text)
    || /^(?:(?:\d{1,3}|una?|dos|tres|cuatro|cinco|seis)\s+)?(?:jumbo|xl|l|m|s|primera)\s+(?:en\s+)?(?:cafes?|mixt[oa]s?|blanc[oa]s?)(?:\s+(?:de\s+)?(?:20|30))?(?:[ ,]+(?:porfa|por favor|gracias))?[.!]?$/.test(text);
  const rejected = new Set([...text.matchAll(trailingColorRejection)].map(([, color]) => colorCode(color)));
  const requested = isColorReply ? requestedColors(text) : [];
  const rejectsOnlyColor = rejected.size > 0 && !requested.length
    && !text.replace(trailingColorRejection, '').replace(/\b(?:las?|los|gracias|por favor)\b|[\s,.!?]/g, '');
  const indifferent = /\b(?:me da (?:lo )?mismo|cualquiera|la que tengan|lo que tengan)\b/.test(text);
  const namedGrades = new Set(text.match(/\b(?:jumbo|xl|l|m|s|primera)\b/g));
  const namedGrade = [...namedGrades][0];
  const namedUnits = text.match(/\b(?:20|30)\b/)?.[0];
  const preserveItems = (pending || isColorOnlyReply(message)) && !namedGrade && !namedUnits && !/\b(?:agrega\w*|quita\w*|elimina\w*|caja|en vez)\b/.test(text)
    && (requested.length || indifferent || affirmative || !draft.items?.length);
  const items = (preserveItems || rejectsOnlyColor) && previous.items?.length ? previous.items : draft.items;
  const groups = new Map();
  for (const [index, item] of (items || []).entries()) {
    const key = itemFormat(item, formats);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ item, index });
  }
  const targeted = [...groups.keys()].filter(key => {
    const { grade, units } = formats.get(key);
    return (!namedGrade || grade === (namedGrade === 'primera' ? 'L' : namedGrade.toUpperCase())) && (!namedUnits || units === namedUnits);
  });
  const target = namedGrades.size > 1 ? null
    : pending && targeted.includes(pending) && !namedGrade && !namedUnits ? pending
      : targeted.length === 1 ? targeted[0] : null;
  const choices = {};
  const replaced = new Map();
  let unresolved;
  for (const [key, entries] of groups) {
    const { grade, units, options } = formats.get(key);
    const available = Object.keys(colors).filter(color => options[color]);
    const quantity = entries.reduce((sum, { item }) => sum + (Number(item.quantity) || 1), 0);
    const previousEntries = (previous.items || []).filter(item => itemFormat(item, formats) === key);
    const previousColors = previousEntries.map(item => available.find(color => {
      const product = options[color];
      return item.product_id != null && String(item.product_id) === String(product.id)
        && normalize(itemName(item)) === normalize(product.title);
    }));
    const remembered = previousColors.length === 1 && previousColors[0] ? previousColors : null;
    let selected = previous._egg_color_choices?.[key] || remembered;
    if (!selected && !pending && groups.size === 1 && !requested.length && deliveryFollowup) {
      const acknowledged = acknowledgedColor(history, key, formats, message, now);
      if (acknowledged.length) selected = acknowledged;
    }
    if (key === target) {
      if (requested[0] === 'split') selected = quantity === 2 && options.MIXTO && options.CAFE ? ['MIXTO', 'CAFE'] : null;
      else if (requested.length) selected = requested;
      else if (selected?.some(color => rejected.has(color))) selected = null;
      else if (pending === key && (indifferent || affirmative && available.length === 1)) selected = [available[0]];
    }
    if (selected?.length > 1 && selected.length !== quantity) selected = null;
    const valid = selected?.length && selected.every(color => options[color]);
    if (!valid) {
      if (!unresolved) {
        const label = grade === 'JUMBO' ? 'Jumbo' : grade;
        const presentation = `${quantity === 1 ? 'la bandeja' : 'las ' + quantity + ' bandejas'} de ${units} huevos ${label}`;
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
      return { ...(same ? first : {}), product_name: product.title, product_id: product.id,
        quantity: selected.length === 1 ? quantity : 1 };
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

function recentTrayOffer(history, message, now) {
  const turns = history.slice(-8);
  if (turns.at(-1)?.direction === 'inbound' && turns.at(-1).content === message) turns.pop();
  const offer = turns.at(-1);
  if (offer?.direction !== 'outbound' || !offer.created_at
      || !(new Date(now) - new Date(offer.created_at) >= 0 && new Date(now) - new Date(offer.created_at) <= 2 * 60 * 60 * 1000)) return null;
  return offer.content;
}

function recentTrayQuote(history, products, message, now) {
  const content = recentTrayOffer(history, message, now);
  if (!content) return null;
  const text = normalize(content).replace(/[*_]/g, '');
  const formats = variants(products);
  const [details, ...questions] = text.split(/\n\s*\n|¿/u);
  const asksQuantity = questions.some(question => /\bte preparo una o dos\?/u.test(question));
  const quantityReply = asksQuantity && normalize(message).trim().match(/^(?:solo )?(una|un|dos|1|2)(?: bandejas?)?(?: de (20|30|veinte|treinta)(?: huevos?)?)?[.!]*$/u);
  if ((!quantityReply && !questions.some(question => /\b(?:te (?:la|lo) (?:pido|preparo|reservo|anoto)|a cual de tus direcciones)\b/u.test(question)))
      || !/\$\s*\d/u.test(details) || /\b(?:cajas?|pack|combo)\b/u.test(details)) return null;
  const grades = new Set(details.match(/\b(?:jumbo|xl|l|m|s)\b/g));
  const units = new Set([...details.matchAll(/\bbandejas? de (20|30)\b|\b(20|30)\s+(?:huevos?|unidades?)\b/gu)]
    .map(([, afterTray, beforeEggs]) => afterTray || beforeEggs));
  const selected = requestedColors(details);
  if (grades.size !== 1 || units.size !== 1 || selected.length !== 1) return null;
  const quantityMatch = details.split(/\.\s+(?:y\s+)?con\s+/u)[0].match(/\b(una|un|dos|tres|[1-9]\d*)\s+bandejas?\b/u);
  if (!quantityMatch && (!/\b(?:la bandeja|bandeja de (?:20|30))\b/u.test(details) || /\bbandejas\b/u.test(details))) return null;
  const selectedUnits = quantityReply && ({ veinte: '20', treinta: '30' }[quantityReply[2]] || quantityReply[2]);
  if (selectedUnits && !units.has(selectedUnits)) return null;
  const quantity = quantityReply ? (/^(?:dos|2)$/u.test(quantityReply[1]) ? 2 : 1) : quantityMatch ? ({ un: 1, una: 1, dos: 2, tres: 3 }[quantityMatch[1]] ?? Number(quantityMatch[1])) : 1;
  const key = [...grades][0].toUpperCase() + '-' + [...units][0];
  const product = formats.get(key)?.options[selected[0]];
  if (!product) return null;
  return { items: [{ product_name: product.title, product_id: product.id, quantity }], _egg_color_choices: { [key]: selected }, ...(quantityReply ? { quantityChosen: true } : {}) };
}

function pendingTrayColor(history, products, message, now, affirmative) {
  const offer = recentTrayOffer(history, message, now);
  if (!offer) return null;
  const [details, question] = normalize(offer).replace(/[*_]/g, '').split(/¿(?=[^¿]*\?\s*$)/u);
  const colorList = question?.match(/^(?:(?:que color prefieres|prefieres)[:,]?\s+)?((?:cafes?|mixt[oa]s?|blanc[oa]s?)(?:(?:,\s*| o )(?:cafes?|mixt[oa]s?|blanc[oa]s?)){1,2})\?\s*$/u)?.[1];
  if (!colorList || /\b(?:cajas?|pack|combo)\b/u.test(details)) return null;
  const grades = [...new Set(details.match(/\b(?:jumbo|xl|l|m|s)\b/gu))];
  const units = [...new Set([...details.matchAll(/\bbandeja de (20|30)\b|\b(20|30)\s+huevos?\b/gu)].map(match => match[1] || match[2]))];
  if (grades.length !== 1 || units.length !== 1 || !/\bbandeja\b/u.test(details)) return null;
  const grade = grades[0].toUpperCase();
  const format = variants(products).get(grade + '-' + units[0]);
  if (!format) return null;
  const choices = colorList.match(/cafes?|mixt[oa]s?|blanc[oa]s?/gu).map(colorCode)
    .filter(color => format.options[color]);
  if (choices.length < 2) return null;
  const reply = normalize(message).trim().replace(/[.!]+$/u, '');
  const repeatsGrade = reply.replace(/^(?:tamano|calibre|talla)\s+/u, '') === grades[0];
  const selected = isColorOnlyReply(message) ? requestedColors(colorReplyText(message)) : [];
  const labels = { CAFE: 'cafés', MIXTO: 'mixtos', BLANCO: 'blancos' };
  if (selected.length === 1 && choices.includes(selected[0])) return { product: format.options[selected[0]] };
  if (!repeatsGrade && !affirmative) return null;
  const options = choices.map(color => labels[color]);
  return { response: `Perfecto, una bandeja de ${units[0]} huevos tamaño ${grade}. ¿${options.slice(0, -1).join(', ')} o ${options.at(-1)}?` };
}

function trayAvailability(message, products, draft) {
  const text = normalize(message).trim();
  const inquiry = text.match(/^[¿\s]*(?:tienes?|tienen|hay|queda[n]?|venden)\s+(?:huevos?\s+|bandejas?\s+de\s+)?(jumbo|xl|l|m|s)(?:\s+(blanc[oa]s?|mixt[oa]s?|cafes?))?[?!.\s]*$/u);
  if (!inquiry) return null;
  const formats = variants(products);
  const [, grade, color] = inquiry;
  const item = draft?.items?.length === 1 ? draft.items[0] : null;
  const current = item && itemFormat(item, formats);
  const [currentGrade, currentUnits] = current?.split('-') || [];
  const selection = draft?._egg_color_choices?.[current];
  const existingColor = selection?.length === 1 ? selection[0] : availableColor(item, formats.get(current));
  const options = [...formats.values()].filter(format => format.grade === grade.toUpperCase() && (!currentUnits || format.units === currentUnits))
    .flatMap(format => (color ? [format.options[colorCode(color)]] : Object.values(format.options)).filter(Boolean));
  const sameColor = !color && existingColor && options.filter(product => product.sku.endsWith('-' + existingColor));
  return { grade: grade.toUpperCase(), options: sameColor?.length ? sameColor : options, canChange: Boolean(currentGrade && currentGrade !== grade.toUpperCase()) };
}

function availableColor(item, format) {
  if (!item || !format) return null;
  return Object.keys(format.options).find(color => String(format.options[color].id) === String(item.product_id)
    || normalize(format.options[color].title) === normalize(itemName(item)));
}

function trayColorPriceOptions(message, products, draft) {
  const text = normalize(message).replace(/[¿?¡!.,]/g, ' ').replace(/\s+/g, ' ').trim();
  const generic = /^(?:y )?(?:cambia (?:el )?(?:precio|valor)|(?:el )?(?:precio|valor) cambia|cuestan? (?:lo )?mismo|(?:es|son) (?:el )?mismo (?:precio|valor))(?: (?:segun|por|dependiendo de) (?:el )?color)?$/u.test(text);
  const byColor = /\b(?:precio|valor|cuestan?)\b.*\b(?:(?:segun|por) (?:el )?color|dependiendo de(?:l)? color)\b/u.test(text)
    && !/\b(?:cajas?|agrega\w*|cambia(?:la|lo)|quiero|necesito)\b/u.test(text);
  if (!generic && !byColor || !draft?._egg_color_pending && !byColor) return [];
  const formats = variants(products);
  const key = draft._egg_color_pending || (draft.items?.length === 1 && itemFormat(draft.items[0], formats));
  const format = formats.get(key);
  return format ? Object.values(format.options) : [];
}

module.exports = { chooseColors, trayColorWithoutGrade, trayGradeChoice, resolveTrayGrade, splitJoinedColor, isColorOnlyReply, recentTrayQuote, pendingTrayColor, trayAvailability, trayColorPriceOptions };
