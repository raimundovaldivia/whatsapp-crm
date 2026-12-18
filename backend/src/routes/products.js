/**
 * products.js — CRUD de productos propios (independiente de Shopify)
 *
 * GET    /api/products              → listar productos
 * POST   /api/products              → crear producto
 * PUT    /api/products/:id          → actualizar producto
 * DELETE /api/products/:id          → eliminar producto
 * POST   /api/products/import-shopify → importar desde Shopify
 */

const express    = require('express');
const router     = express.Router();
const db         = require('../db/database');
const shopifyApi = require('../services/shopify-api');
const r2         = require('../services/r2-storage');
const manualPricing = require('../services/manual-order-pricing');
const { getOrderProductCatalog, phoneVariants } = require('../services/order-product-catalog');
const { getFavoriteCounts } = require('../services/product-favorites');
const { requireAuth, requireRole } = require('../middleware/auth');

router.use(requireAuth);

// Catálogo contextual para operaciones: misma organización del usuario,
// cliente seleccionado y sin productos históricos/deprecados.
router.get('/order-options', requireRole('owner', 'admin', 'supervisor'), async (req, res) => {
  try {
    const availablePrices = req.query.view === 'available-prices';
    if (availablePrices && (typeof req.query.phone !== 'string' || !req.query.phone.trim())) {
      return res.status(400).json({ error: 'Este cliente necesita un teléfono para consultar sus precios.' });
    }
    if (availablePrices) res.set('Cache-Control', 'no-store');
    const products = await manualPricing.orderOptions(db, req.orgId, req.query.phone, { availablePrices });
    res.json({ products });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.post('/order-quote', requireRole('owner', 'admin', 'supervisor'), async (req, res) => {
  try {
    const quote = await manualPricing.quoteOrder(db, req.orgId, req.body.phone, req.body);
    res.json(quote);
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
  }
});

router.use(requireRole('owner', 'admin'));

router.put('/order-options/:id/customer-price', async (req, res) => {
  try {
    const { phone, price } = req.body;
    if (typeof phone !== 'string' || !phone.trim() || !Number.isSafeInteger(price) || price < 0) {
      return res.status(400).json({ error: 'Ingresa un teléfono y un precio válido en pesos.' });
    }

    const pool = db.getPool();
    const catalog = await getOrderProductCatalog(pool, req.orgId, phone, { includeSpecialPriceId: true });
    const product = catalog.find(item => String(item.id) === req.params.id);
    if (!product || (!product.special_price_id && !(product.customer_type === 'empresa' && product.is_business))) {
      return res.status(404).json({ error: 'El producto no está disponible para asignar un precio especial a este cliente.' });
    }

    if (!product.special_price_id) {
      const [normalizedPhone] = phoneVariants(phone);
      const { rows: [saved] } = await pool.query(
        `INSERT INTO contact_price_overrides
           (organization_id, phone, product_id, product_title, custom_price)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (organization_id, phone, product_id) DO UPDATE
           SET custom_price = EXCLUDED.custom_price, product_title = EXCLUDED.product_title, updated_at = NOW()
         RETURNING custom_price`,
        [req.orgId, normalizedPhone, String(product.id), product.title, price]
      );
      return res.json({ price: saved.custom_price });
    }

    const { rows: [updated] } = await pool.query(
      `UPDATE contact_price_overrides
          SET custom_price = $1, updated_at = NOW()
        WHERE id = $2 AND organization_id = $3
        RETURNING custom_price`,
      [price, product.special_price_id, req.orgId]
    );
    if (!updated) {
      return res.status(404).json({ error: 'El precio especial ya no está disponible. Vuelve a abrir la orden.' });
    }
    res.json({ price: updated.custom_price });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// ── GET /api/products ──────────────────────────────────────────────
router.get('/', async (req, res) => {
  try {
    const products = await db.getProducts(req.orgId);
    const counts = await getFavoriteCounts(db.getPool(), req.orgId);
    res.json({ products: products.map(product => ({ ...product, favorite_count: counts.get(Number(product.id)) || 0 })) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/products ─────────────────────────────────────────────
router.post('/', async (req, res) => {
  try {
    const { title, description, price, comparePrice, sku, stock, imageUrl, active, position, category, isBusiness, bulkPrice, bulkMinQty } = req.body;
    if (!title || price == null) return res.status(400).json({ error: 'title y price son requeridos' });
    const product = await db.createProduct(req.orgId, { title, description, price, comparePrice, sku, stock, imageUrl, active, position, category, isBusiness, bulkPrice, bulkMinQty });
    res.status(201).json({ product });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── PUT /api/products/:id ──────────────────────────────────────────
router.put('/:id', async (req, res) => {
  try {
    const { title, description, price, compare_price, comparePrice, sku, stock, image_url, imageUrl, active, position, category, isBusiness, is_business, bulkPrice, bulk_price, bulkMinQty, bulk_min_qty, unitCost, unit_cost, minMarginPct, min_margin_pct } = req.body;
    const updates = {};
    if (title       !== undefined) updates.title         = title;
    if (description !== undefined) updates.description   = description;
    if (price       !== undefined) updates.price         = price;
    if ((comparePrice ?? compare_price) !== undefined) updates.compare_price = comparePrice ?? compare_price;
    if (sku         !== undefined) updates.sku           = sku;
    if (stock       !== undefined) updates.stock         = stock;
    if ((imageUrl ?? image_url) !== undefined) updates.image_url = imageUrl ?? image_url;
    if (active      !== undefined) updates.active        = active;
    if (position    !== undefined) updates.position      = position;
    if (category    !== undefined) updates.category      = category;
    if ((isBusiness ?? is_business) !== undefined) updates.is_business = isBusiness ?? is_business;
    if ((bulkPrice  ?? bulk_price)  !== undefined) updates.bulk_price  = (bulkPrice ?? bulk_price)  || null;
    if ((bulkMinQty ?? bulk_min_qty) !== undefined) updates.bulk_min_qty = (bulkMinQty ?? bulk_min_qty) || null;
    if ((unitCost ?? unit_cost) !== undefined) {
      const cost = unitCost ?? unit_cost;
      if (cost !== null && cost !== '' && (!Number.isInteger(Number(cost)) || Number(cost) < 0)) return res.status(400).json({ error: 'El costo debe ser un entero mayor o igual a cero' });
      updates.unit_cost = cost === null || cost === '' ? null : Number(cost);
    }
    if ((minMarginPct ?? min_margin_pct) !== undefined) {
      const margin = minMarginPct ?? min_margin_pct;
      if (margin !== null && margin !== '' && (!Number.isFinite(Number(margin)) || Number(margin) < 0 || Number(margin) >= 100)) return res.status(400).json({ error: 'El margen mínimo debe estar entre 0 y 100' });
      updates.min_margin_pct = margin === null || margin === '' ? null : Number(margin);
    }

    const product = await db.updateProduct(req.orgId, parseInt(req.params.id), updates);
    if (!product) return res.status(404).json({ error: 'Producto no encontrado' });
    res.json({ product });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── DELETE /api/products/:id ───────────────────────────────────────
router.delete('/:id', async (req, res) => {
  try {
    const deleted = await db.deleteProduct(req.orgId, parseInt(req.params.id));
    if (!deleted) return res.status(404).json({ error: 'Producto no encontrado' });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── POST /api/products/import-shopify ─────────────────────────────
// Copia todos los productos de Shopify a la tabla products propia.
// Los productos existentes (mismo SKU o título) se actualizan.
router.post('/import-shopify', async (req, res) => {
  try {
    const ds = await db.getPrimaryDataSource(req.orgId);
    if (!ds?.config?.accessToken) {
      return res.status(400).json({ error: 'No hay conexión con Shopify configurada' });
    }

    const { shop, token } = shopifyApi.credentialsFrom(ds);

    // Traer TODOS los productos con paginación completa
    const shopifyProducts = await shopifyApi.getAllProducts(shop, token);

    let imported = 0, updated = 0;
    const existing = await db.getProducts(req.orgId);
    const existingTitles = new Map(existing.map(p => [p.title.toLowerCase(), p]));

    for (const sp of shopifyProducts) {
      // El objeto ya viene procesado por shopify-api.js (GraphQL)
      const variant     = sp.variants?.[0] || {};
      const price       = parseFloat(variant.price || sp.priceMin || 0);
      const comparePrice = parseFloat(variant.compareAt || 0) || null;
      const title       = sp.title || '';
      const description = sp.description || '';
      const sku         = variant.sku || null;
      const stock       = variant.stock ?? variant.inventoryQuantity ?? -1;
      const active      = sp.status === 'ACTIVE' || sp.status === 'active';
      const category    = sp.productType || null;

      // imageUrl viene directamente como URL (GraphQL) — no como { src }
      const shopifyImageUrl = sp.imageUrl || sp.image || null;

      // Si R2 está configurado, migrar la imagen para independencia de Shopify
      let imageUrl = shopifyImageUrl;
      if (shopifyImageUrl && r2.isConfigured()) {
        try {
          imageUrl = await r2.uploadFromUrl(shopifyImageUrl, 'products');
        } catch (imgErr) {
          console.warn(`[Products] No se pudo subir imagen a R2 (usando link Shopify): ${imgErr.message}`);
          imageUrl = shopifyImageUrl; // fallback al link de Shopify
        }
      }

      const existingProduct = existingTitles.get(title.toLowerCase());
      if (existingProduct?.deprecated_at) continue;
      if (existingProduct) {
        await db.updateProduct(req.orgId, existingProduct.id, {
          price, compare_price: comparePrice, image_url: imageUrl,
          description, sku, stock, active, category,
        });
        updated++;
      } else {
        await db.createProduct(req.orgId, {
          title, description, price, comparePrice, sku, stock, imageUrl, active, category,
        });
        imported++;
      }
    }

    res.json({ success: true, imported, updated, total: imported + updated, imagesHostedOnR2: r2.isConfigured() });
  } catch (err) {
    console.error('[Products] Error importando desde Shopify:', err.message);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
