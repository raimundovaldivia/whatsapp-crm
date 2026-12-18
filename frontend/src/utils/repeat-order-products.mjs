import { eggColor } from '../components/egg-products.js';

const normalize = value => String(value || '').normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[·–—]|\s-\s/g, ' ').replace(/\s+/g, ' ').trim();

const legacyTray = /^(?:🥚\s*)?huevos de campo tamano (jumbo|xl|l|m)(?: (blancos|cafes|mixtos))? bandeja (?:de )?(20|30)(?: unidades)?(?: (blancos|cafes|mixtos))?$/u;
const catalogTray = /^huevos (jumbo|xl|l|m) (?:blancos|cafes|mixtos) bandeja de (20|30)$/;

const legacyBusinessBox = /^b2b huevos (cafe(?:s)?|blancos?|mixtos?) (jumbo|xl|l|m|s)(?: caja (?:de )?(\d{2,3}))?$/;
const catalogBox = /^huevos (jumbo|xl|l|m|s) (?:cafes?|blancos?|mixtos?) caja de (\d{2,3})(?: huevos)?$/;

export function historicalItems(raw) {
  let items = raw;
  if (typeof raw === 'string') {
    try { items = JSON.parse(raw); } catch { return []; }
  }
  if (!Array.isArray(items)) return [];
  return items.flatMap(item => {
    const name = String(item?.name || item?.title || item?.product_name || '').trim();
    const variant = String(item?.variantTitle || item?.variant_title || '').trim();
    const quantity = Number(item?.quantity);
    return [{
      name: name || 'Producto sin nombre',
      catalogTitle: name && variant && variant.toLowerCase() !== 'default title' ? `${name} ${variant}` : name,
      productId: item?.product_id ?? item?.productId,
      quantity: Number.isSafeInteger(quantity) && quantity > 0 ? quantity : null,
    }];
  });
}

export function repeatOrderProducts(order, products) {
  const available = products.filter(product => product.active !== false && ![0, '0'].includes(product.stock));
  return order.items.map(item => {
    const title = normalize(item.catalogTitle);
    const exact = title ? available.filter(product => normalize(product.title) === title) : [];
    const sameProduct = order.source === 'bot' && exact.find(product => String(product.id) === String(item.productId));
    let options = sameProduct ? [sameProduct] : exact;

    const legacy = !options.length && title.match(legacyTray);
    if (legacy) {
      const [, size, colorBefore, units, colorAfter] = legacy;
      const color = colorBefore || colorAfter;
      if (colorBefore && colorAfter && colorBefore !== colorAfter) return { item, options };
      options = available.filter(product => {
        const format = normalize(product.title).match(catalogTray);
        return format?.[1] === size && format[2] === units &&
          (!color || eggColor(product) === (color === 'cafes' ? 'cafe' : color));
      });
    }
    const businessBox = !options.length && title.match(legacyBusinessBox);
    if (businessBox) {
      const [, colorName, size, units] = businessBox;
      const color = eggColor({ title: colorName });
      options = available.filter(product => {
        if (!product.is_business && !(product.customer_type === 'empresa' && product.special_price)) return false;
        const format = normalize(product.title).match(catalogBox);
        return format?.[1] === size && eggColor(product) === color && (!units || format[2] === units);
      });

      const sameBox = order.source === 'bot' && options.find(product => String(product.id) === String(item.productId));
      if (sameBox) return { item, options: [sameBox] };

      // El nombre anterior no indica cuántos huevos trae la caja.
      if (!units && options.length) return { item, options, confirmFormat: true };
    }
    return { item, options };
  });
}
