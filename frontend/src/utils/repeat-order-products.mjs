import { eggColor } from '../components/egg-products.js';

const normalize = value => String(value || '').normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[·–—]|\s-\s/g, ' ').replace(/\s+/g, ' ').trim();

const legacyTray = /^(?:🥚\s*)?huevos de campo tamano (jumbo|xl|l|m)(?: (blancos|cafes|mixtos))? bandeja (?:de )?(20|30)(?: unidades)?(?: (blancos|cafes|mixtos))?$/u;
const catalogTray = /^huevos (jumbo|xl|l|m) (?:blancos|cafes|mixtos) bandeja de (20|30)$/;

export function repeatOrderProducts(order, products) {
  const available = products.filter(product => ![0, '0'].includes(product.stock));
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
    return { item, options };
  });
}
