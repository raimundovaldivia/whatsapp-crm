const { normalize, selections } = require('./live-product-catalog');

const EGG = /\b(?:huev[oa]s?|huevitos?)\b/;
const CHEESE = /\bquesos?\b/;
const NUMBERS = ['una|uno|un', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve', 'diez'];
const QUANTITY = new RegExp('^(\\d{1,3}|' + NUMBERS.join('|') + ')\\b');
const LABELS = { format: 'formato', grade: 'calibre', color: 'color', pack: 'cantidad de huevos por envase', milk: 'tipo de leche', type: 'tipo', weight: 'presentación' };
const CHEESE_MILK = /\b(cabra|oveja|vaca)\b/;
const ORDER_INTRO = /^(?:(?:si|hola|buenos dias|buenas tardes|bien|perfecto|ya|entonces|y|tambien)\s+)*(?:(?:quiero|queremos|necesito|necesitamos|quisiera|quisieramos|me gustaria|nos gustaria|deme|dame|vendame|mandame|enviame|agrega|agregame|suma|sumame|anota|anotame|me llevas|me das|me interesa|prefiero|dejame|serian|la|el|los|las)\s+)*/;

function categoryOf(text) {
  const egg = EGG.test(text);
  const cheese = CHEESE.test(text);
  return egg === cheese ? null : egg ? 'eggs' : 'cheese';
}

function details(category, text) {
  if (category === 'cheese') {
    const milk = text.match(CHEESE_MILK)?.[1];
    const type = text.match(/\b(fresco|maduro|mantecoso|chanco|gauda|gouda)s?\b/)?.[1];
    const weight = text.match(/\b(\d{2,4})\s*(?:g|gr|gramos?)\b/)?.[1];
    return { ...(milk && { milk }), ...(type && { type }), ...(weight && { weight }) };
  }
  const label = text.match(/\b(cajas?|bandejas?|docenas?)\b/)?.[1];
  const format = label?.replace(/s$/, '');
  const grade = text.match(/\b(jumbo|xl|l|m|s)\b/)?.[1];
  const color = text.match(/\b(cafes?|blanc[oa]s?|mixt[oa]s?)\b/)?.[1]
    ?.replace(/blanc[oa]s?/, 'blancos').replace(/mixt[oa]s?/, 'mixtos').replace(/cafes?/, 'cafés');
  const pack = text.match(/\b(12|20|30|100|120|180)\b/)?.[1] || (format === 'docena' ? '12' : null);
  return { ...(format && { format }), ...(grade && { grade }), ...(color && { color }), ...(pack && { pack }) };
}

function parse(message, pending) {
  if (/[¿?]/.test(message)) return null;
  const input = normalize(message).replace(/\bquesitos?\b/g, 'queso')
    .replace(ORDER_INTRO, '').replace(/\b(?:por favor|porfa|gracias)$/, '').trim();
  const mentioned = categoryOf(input);
  const category = mentioned || pending?.category;
  if (!category || (EGG.test(input) && CHEESE.test(input))) return null;
  const quantityToken = input.match(QUANTITY)?.[1];
  // A bare pack size while we're awaiting presentation is a pack, not a count.
  const lonePack = category === 'eggs' && !pending?.awaitingQuantity && /^(?:12|20|30|100|120|180)$/.test(input);
  const hasQuantity = quantityToken && !lonePack
    && !/^\d+\s*(?:g|gr|gramos?)\b/.test(input)
    && !/^\d{2,3}\s+huevos?\b/.test(input);
  const body = hasQuantity ? input.slice(quantityToken.length).trim() : input;
  const fields = details(category, body);
  const allowed = category === 'eggs'
    ? /^(?:huev[oa]s?|huevitos?|de|del|la|el|campo|gallinas?|libres?|para|casa|cajas?|bandejas?|docenas?|jumbo|xl|l|m|s|cafes?|blanc[oa]s?|mixt[oa]s?|solo|tamano|calibre|formato|unidades?|12|20|30|100|120|180)$/
    : /^(?:quesos?|de|del|la|el|leche|piezas?|unidades?|cabra|frescos?|maduros?|mantecosos?|chancos?|gaudas?|goudas?|oveja|vaca|g|gr|gramos?|\d{2,4})$/;
  if (body && !body.split(' ').every(word => allowed.test(word))) return null;
  if (!mentioned && !pending) return null;
  if (!mentioned && !Object.keys(fields).length && !hasQuantity) return null;
  const quantity = hasQuantity ? (Number(quantityToken) || NUMBERS.findIndex(value => new RegExp('^(?:' + value + ')$').test(quantityToken)) + 1) : undefined;
  if (hasQuantity && !quantity) return null;
  return { category, fields, quantity, mentioned };
}

function itemName(item) {
  return item.product_name || item.name || item.title;
}

function label(field, value) {
  if (field === 'grade') return value.toUpperCase();
  if (field === 'weight') return value + ' g';
  return value;
}

function selectCategory(message, draft, products) {
  const previous = draft._catalog_category_pending;
  const request = parse(message, previous);
  if (!request) return null;
  const { category, mentioned } = request;
  const catalog = selections(products).filter(item => categoryOf(normalize(item.title)) === category);
  const startsNew = !previous || previous.category !== category;
  const items = (draft.items || []).filter(item => {
    const itemCategory = parse(itemName(item), null);
    return itemCategory?.category !== category || Object.keys(itemCategory.fields).length > 0;
  });
  if (startsNew && mentioned && items.some(item => categoryOf(normalize(itemName(item))) === category)
      && !/\b(?:agrega(?:me)?|suma(?:me)?|tambien)\b/.test(normalize(message))) return null;
  // Fully-specified new order lines keep the original order, promo and colour handling.
  if (startsNew && request.quantity && (category === 'eggs' ? request.fields.grade && request.fields.pack : request.fields.type)) {
    const exact = catalog.some(item => Object.entries(request.fields).every(([key, value]) => details(category, normalize(item.title))[key] === value));
    if (exact) return null;
  }
  const previousFields = { ...(!startsNew && previous.fields) };
  if (category === 'cheese' && CHEESE_MILK.test(previousFields.type || '')) {
    previousFields.milk = previousFields.type;
    delete previousFields.type;
  }
  const fields = { ...previousFields, ...request.fields };
  const quantity = request.quantity ?? (!startsNew ? previous.quantity : undefined);
  const draftForSelection = { ...draft, items };
  delete draftForSelection._reviewed_order;
  delete draftForSelection._catalog_category_pending;
  const choices = catalog.map(item => ({ item, fields: details(category, normalize(item.title)) }))
    .filter(choice => Object.entries(fields).every(([key, value]) => choice.fields[key] === value));
  if (!choices.length) {
    const name = category === 'eggs' ? 'huevos' : ['queso', fields.type, fields.milk && 'de ' + fields.milk].filter(Boolean).join(' ');
    const options = [...new Set(catalog.map(item => item.title))].slice(0, 4);
    const response = options.length
      ? 'Esa opción de ' + name + ' no está disponible. ¿Te sirve ' + options.join(' o ') + '?'
      : 'Por ahora no tenemos ' + (name === 'queso' ? 'quesos' : name) + ' disponibles.';
    if (options.length) draftForSelection._catalog_category_pending = { category, fields: {}, quantity };
    return { draft: draftForSelection, response };
  }
  if (choices.length === 1 && quantity) {
    const { item } = choices[0];
    return { draft: { ...draftForSelection, items: [...items, {
      product_name: item.title, product_id: item.product_id, variant_id: item.variant_id, quantity,
    }] } };
  }
  const dimension = (category === 'eggs' ? ['format', 'grade', 'pack', 'color'] : ['type', 'milk', 'weight'])
    .map(field => ({ field, values: [...new Set(choices.map(choice => choice.fields[field]).filter(Boolean))] }))
    .find(({ values }) => values.length > 1);
  const awaitingQuantity = choices.length === 1 && !quantity;
  draftForSelection._catalog_category_pending = { category, fields, quantity, awaitingQuantity };
  if (awaitingQuantity) {
    return { draft: draftForSelection, response: 'Tenemos ' + choices[0].item.title + '. ¿Cuántas unidades quieres?' };
  }
  if (dimension) {
    const { field, values } = dimension;
    return { draft: draftForSelection,
      response: '¿Qué ' + LABELS[field] + ' prefieres para ' + (category === 'eggs' ? 'los huevos' : 'el queso') + ': '
        + values.map(value => label(field, value)).join(' o ') + '?' };
  }
  return { draft: draftForSelection, response: '¿Cuál prefieres: ' + choices.map(choice => choice.item.title).join(' o ') + '?' };
}

module.exports = { parse, selectCategory, details, categoryOf };
