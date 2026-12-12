const test = require('node:test');
const assert = require('node:assert/strict');
const { loadAudienceCatalog, catalogPurchaseMatcher, audiencePurchaseMatcher, productTypeOptions } = require('../src/services/audience-products');

const catalog = [
  { id: 4, title: 'Huevos M · Bandeja de 30', sku: 'M-30' },
  { id: 5, title: 'Huevos XL · Bandeja de 30', sku: 'XL-30' },
  { id: 6, title: 'Queso de cabra' },
  { id: 7, title: 'Bandeja antigua M', active: false, replacement_product_id: 4 },
];

test('una selección múltiple une compras y respeta el calibre e identificadores del catálogo', () => {
  const match = catalogPurchaseMatcher(catalog, ['4', '6']);
  assert.ok(match({ productId: 4, name: 'Título anterior' }, false));
  assert.ok(match({ name: 'QUESO DE CABRA' }, true));
  assert.ok(match({ sku: 'm-30', name: 'Título de Shopify' }, true));
  assert.ok(match({ product_id: 7 }, false));
  assert.ok(match({ title: 'Bandeja antigua M' }, true));
  assert.equal(match({ product_id: 5, name: catalog[0].title }, false), false);
  assert.equal(match({ title: catalog[1].title }, true), false);
  assert.equal(match({ title: 'Combo queso de cabra y huevos M' }, true), false);
  assert.equal(match({ productId: 4, title: 'Otro producto' }, true), false);
  assert.equal(match({ product_id: 4, _deliveryExtra: true }, false), false);
  assert.equal(catalogPurchaseMatcher(catalog, ['999']), null);
});

test('incluye productos inactivos y mayoristas de la organización y admite los ID de Shopify', async () => {
  const db = {
    getSetting: async id => id === 1 ? 'local' : 'shopify',
    getProducts: async (id, onlyActive) => { assert.equal(id, 1); assert.ok(!onlyActive); return catalog; },
    getCachedProducts: async id => {
      assert.equal(id, 2);
      return [{ id: 88, external_id: 'gid://shopify/Product/120', title: 'Manjar', is_business: true }];
    },
  };
  assert.deepEqual(await loadAudienceCatalog(db, 1), catalog);
  const cached = await loadAudienceCatalog(db, 2);
  assert.ok(cached[0].is_business);
  const match = catalogPurchaseMatcher(cached, ['gid://shopify/Product/120']);
  assert.ok(match({ productId: '120' }, true));
});

test('la ruta recupera compras del CRM y Shopify, consolida teléfonos y aísla tiendas', async () => {
  const { PGlite } = require('@electric-sql/pglite');
  const { load, handler, response, noop } = require('./helpers.cjs');
  const pool = new PGlite();
  try {
    await pool.exec(`
      CREATE TABLE conversations (id int, organization_id int, phone_number text);
      CREATE TABLE orders (organization_id int, customer_phone text, conversation_id int, status text, items text);
      CREATE TABLE shopify_orders (organization_id int, customer_phone text, items jsonb, crm_status text,
        financial_status text, raw_json jsonb, shopify_created_at timestamp);
      CREATE TABLE contacts (organization_id int, phone text, name text, email text, address text,
        address1 text, city text, shopify_id text, last_order_at timestamp);

      INSERT INTO conversations VALUES (1, 1, '911111111'), (2, 2, '955555555'), (3, 1, '900000000');
      INSERT INTO orders VALUES
        (1, '', 1, 'entregado', '[{"productId":4},{"productId":6}]'),
        (1, null, 2, 'entregado', '[{"productId":6}]'),
        (1, null, 3, 'entregado', '[{"productId":6}]'),
        (2, '966666666', null, 'entregado', '[{"productId":6}]'),
        (1, '933333333', null, 'entregado', '[{"productId":5}]'),
        (1, '977777777', null, 'draft', '[{"productId":6}]'),
        (1, '911000000', null, 'entregado', 'historial sin detalle');
      INSERT INTO shopify_orders VALUES
        (1, '+56 9 1111 1111', '[{"name":"Queso de cabra"}]', 'nuevo', 'paid', '{}', '2026-01-01'),
        (1, '922222222', '[{"name":"Queso de cabra"}]', 'nuevo', 'paid', '{}', '2026-01-01'),
        (1, '988888888', '[{"name":"Queso fresco de vaca"}]', 'nuevo', 'paid', '{}', '2026-01-01'),
        (1, '999999999', '[{"name":"Queso de cabra"}]', 'nuevo', 'paid', '{"cancelled_at":"2026-01-02"}', '2026-01-01');
      INSERT INTO contacts (organization_id, phone, email, last_order_at) VALUES
        (1, '911111111', 'buyer@example.test', '2026-01-01'),
        (1, '944444444', 'buyer@example.test', '2026-02-01'),
        (2, '955555555', 'buyer@example.test', '2026-03-01');
    `);
    const db = { getPool: () => pool, getSetting: async () => 'local', getProducts: async () => catalog,
      getPrimaryDataSource: async () => ({ config: { scopes: ['read_all_orders'] } }) };
    const router = load('src/routes/contacts.js', {
      '../db/database': db, '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
      '../services/audience-products': require('../src/services/audience-products'),
      '../services/customer-identity': require('../src/services/customer-identity'),
      '../services/product-identity': require('../src/services/product-identity'),
    });
    const post = async body => {
      const res = response();
      await handler(router, 'post', '/by-product')({ orgId: 1, method: 'POST', query: {}, body }, res);
      return res;
    };
    const exact = await post({ productIds: ['4', '6'] });
    assert.equal(exact.code, 200, exact.body.error);
    assert.deepEqual(Array.from(exact.body.phones).sort(), ['56900000000', '56922222222', '56944444444']);
    assert.equal(exact.body.historyComplete, true);

    const byType = await post({ productTypes: ['quesos'] });
    assert.equal(byType.code, 200, byType.body.error);
    assert.deepEqual(Array.from(byType.body.phones).sort(), ['56900000000', '56922222222', '56944444444', '56988888888']);
    const invalid = await post({ productTypes: ['inventado'] });
    assert.equal(invalid.code, 400);
  } finally {
    await pool.close();
  }
});

test('el producto exacto reconoce la presentación histórica equivalente de queso de cabra', () => {
  const match = catalogPurchaseMatcher([{ id: 1, title: 'Queso de cabra pieza 900 g' }], ['1']);
  assert.ok(match({ name: 'Queso fresco de cabra 800 gramos' }, true));
  assert.ok(match({ name: 'Pieza familiar', productTitle: 'Queso de cabra', variantTitle: '800gr' }, true));
  assert.equal(match({ name: 'Queso de cabra 450 g' }, true), false);
  assert.equal(match({ name: 'Combo queso de cabra y huevos 900 g' }, true), false);
});

test('los tipos incluyen nombres históricos sin ficha y categorías de catálogo', () => {
  const options = [...catalog, { id: 10, title: 'Pieza artesanal', category: 'QUESOS' },
    { id: 11, title: 'Frasco familiar', category: 'Conservas' }];
  assert.ok(productTypeOptions(options).some(type => type.id === 'conservas'));
  const match = audiencePurchaseMatcher(options, ['4'], ['quesos', 'conservas']);
  assert.ok(match({ title: 'Queso de vaca 500 g' }, true));
  assert.ok(match({ name: 'Pieza de campo', productTitle: 'Queso fresco orgánico' }, true));
  assert.ok(match({ productId: 10 }, false));
  assert.ok(match({ productId: 11 }, false));
  assert.ok(match({ productId: 4 }, false));
  assert.equal(match({ productId: 5 }, false), false);
  assert.equal(match({ title: 'Queso', _deliveryExtra: true }, false), false);
});
