/**
 * shopify-api.js — Cliente directo a Shopify Admin GraphQL API
 *
 * Usa el access_token OAuth guardado en data_sources.config.accessToken.
 * No depende de raigentic. El token es permanente (offline token).
 *
 * Uso:
 *   const shopify = require('./shopify-api');
 *   const ds = await db.getPrimaryDataSource(orgId);
 *   const { shop, token } = shopify.credentialsFrom(ds);
 *   const products = await shopify.getProducts(shop, token, { limit: 50 });
 */

const axios = require('axios');

const API_VERSION = '2025-01';

// ─── Cliente base ───────────────────────────────────────────────

function graphqlClient(shop, token) {
  return axios.create({
    baseURL: `https://${shop}/admin/api/${API_VERSION}`,
    headers: {
      'X-Shopify-Access-Token': token,
      'Content-Type': 'application/json',
    },
    timeout: 30000,
  });
}

/**
 * Extrae shop y accessToken desde un data source row.
 * Lanza error si faltan credenciales.
 */
function credentialsFrom(ds) {
  if (!ds) throw new Error('No hay tienda Shopify conectada');
  const shop  = ds.config?.storeUrl;
  const token = ds.config?.accessToken;
  if (!shop)  throw new Error('Falta storeUrl en la conexión Shopify');
  if (!token) throw new Error('Falta accessToken — reconecta Shopify desde Ajustes');
  return { shop, token };
}

/**
 * Devuelve los permisos que Shopify realmente concedió al token actual.
 * Se consulta a Shopify porque las conexiones antiguas no guardaban scopes.
 */
async function getAccessScopes(shop, token) {
  const { data } = await axios.get(`https://${shop}/admin/oauth/access_scopes.json`, {
    headers: { 'X-Shopify-Access-Token': token },
    timeout: 15000,
  });
  return (data?.access_scopes || []).map(scope => scope.handle).filter(Boolean);
}

// ─── Productos ──────────────────────────────────────────────────

const PRODUCTS_QUERY = `
  query GetProducts($first: Int!, $after: String, $query: String) {
    products(first: $first, after: $after, query: $query) {
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          id
          title
          handle
          descriptionHtml
          vendor
          productType
          status
          collections(first: 5) { edges { node { title } } }
          images(first: 1) { edges { node { url altText } } }
          variants(first: 100) {
            edges {
              node {
                id
                title
                price
                compareAtPrice
                sku
                availableForSale
                inventoryQuantity
              }
            }
          }
          priceRangeV2 {
            minVariantPrice { amount currencyCode }
            maxVariantPrice { amount currencyCode }
          }
        }
      }
    }
  }
`;

/**
 * Obtiene productos de Shopify.
 * @param {string} shop
 * @param {string} token
 * @param {object} opts - { limit, cursor, search }
 */
async function getProducts(shop, token, opts = {}) {
  const { limit = 50, cursor = null, search = '' } = opts;
  const client = graphqlClient(shop, token);

  const variables = {
    first: Math.min(limit, 250),
    after: cursor || null,
    query: search ? `title:*${search}* OR product_type:*${search}*` : null,
  };

  const { data } = await client.post('/graphql.json', {
    query: PRODUCTS_QUERY,
    variables,
  });

  if (data.errors) throw new Error('Shopify GraphQL error: ' + JSON.stringify(data.errors));

  const conn     = data.data.products;
  const products = conn.edges.map(({ node }) => ({
    id:          node.id,
    title:       node.title,
    handle:      node.handle,
    description: node.descriptionHtml?.replace(/<[^>]*>/g, '').slice(0, 300) || '',
    vendor:      node.vendor,
    productType:  node.productType || node.collections?.edges?.[0]?.node?.title || null,
    collections:  node.collections?.edges?.map(e => e.node.title) || [],
    status:       node.status,
    image:        node.images?.edges?.[0]?.node?.url || null,
    imageUrl:    node.images?.edges?.[0]?.node?.url || null,
    priceMin:    parseFloat(node.priceRangeV2?.minVariantPrice?.amount || 0),
    priceMax:    parseFloat(node.priceRangeV2?.maxVariantPrice?.amount || 0),
    currency:    node.priceRangeV2?.minVariantPrice?.currencyCode || 'CLP',
    variants:    node.variants?.edges?.map(({ node: v }) => ({
      id:        v.id,
      title:     v.title,
      price:     parseFloat(v.price || 0),
      compareAt: parseFloat(v.compareAtPrice || 0) || null,
      sku:       v.sku,
      available: v.availableForSale,
      stock:     v.inventoryQuantity,
    })) || [],
  }));

  return {
    success:     true,
    products,
    total:       products.length,
    hasNextPage: conn.pageInfo.hasNextPage,
    endCursor:   conn.pageInfo.endCursor,
  };
}

/**
 * Descarga TODOS los productos paginando internamente.
 */
async function getAllProducts(shop, token) {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let all = [], cursor = null, page = 0;

  while (true) {
    page++;
    const result = await getProducts(shop, token, { limit: 250, cursor });
    all = all.concat(result.products);
    if (!result.hasNextPage || page >= 20) break;
    cursor = result.endCursor;
    await sleep(200);
  }
  return all;
}

// ─── Clientes ───────────────────────────────────────────────────

const CUSTOMERS_QUERY = `
  query GetCustomers($first: Int!, $after: String, $query: String) {
    customers(first: $first, after: $after, query: $query) {
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          id
          firstName
          lastName
          email
          phone
          numberOfOrders
          amountSpent { amount currencyCode }
          createdAt
          updatedAt
          defaultAddress {
            address1 address2 city province country zip
          }
          tags
          note
          orders(first: 1, sortKey: PROCESSED_AT, reverse: true) {
            edges {
              node {
                name
                processedAt
                totalPriceSet { shopMoney { amount } }
                lineItems(first: 5) {
                  edges { node { title quantity } }
                }
                shippingAddress {
                  address1 address2 city province country zip
                }
              }
            }
          }
        }
      }
    }
  }
`;

/**
 * Obtiene clientes de Shopify.
 * @param {string} shop
 * @param {string} token
 * @param {object} opts - { limit, cursor, query }
 */
async function getCustomers(shop, token, opts = {}) {
  const { limit = 50, cursor = null, query = '' } = opts;
  const client = graphqlClient(shop, token);

  const { data } = await client.post('/graphql.json', {
    query:     CUSTOMERS_QUERY,
    variables: { first: Math.min(limit, 250), after: cursor || null, query: query || null },
  });

  if (data.errors) throw new Error('Shopify GraphQL error: ' + JSON.stringify(data.errors));

  const conn      = data.data.customers;
  const customers = conn.edges.map(({ node }) => ({
    id:            node.id,
    firstName:     node.firstName,
    lastName:      node.lastName,
    name:          `${node.firstName || ''} ${node.lastName || ''}`.trim(),
    email:         node.email,
    phone:         node.phone,
    ordersCount:   node.numberOfOrders,
    totalSpent:    parseFloat(node.amountSpent?.amount || 0),
    currency:      node.amountSpent?.currencyCode || 'CLP',
    createdAt:     node.createdAt,
    updatedAt:     node.updatedAt,
    // Dirección: priorizar defaultAddress (perfil), fallback a shippingAddress del último pedido
    address:       (() => {
      if (node.defaultAddress) return node.defaultAddress;
      const lastOrderAddr = node.orders?.edges?.[0]?.node?.shippingAddress;
      return lastOrderAddr || null;
    })(),
    tags:          node.tags || [],
    note:          node.note || null,
    lastOrder:     (() => {
      const edge = node.orders?.edges?.[0]?.node;
      if (!edge) return null;
      return {
        name:       edge.name,
        createdAt:  edge.processedAt,
        totalPrice: parseFloat(edge.totalPriceSet?.shopMoney?.amount || 0),
        items:      (edge.lineItems?.edges || []).map(e => e.node.title),
      };
    })(),
  }));

  return {
    success:     true,
    customers,
    total:       customers.length,
    hasNextPage: conn.pageInfo.hasNextPage,
    endCursor:   conn.pageInfo.endCursor,
  };
}

/**
 * Descarga TODOS los clientes paginando internamente.
 */
async function getAllCustomers(shop, token, searchQuery = '') {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let all = [], cursor = null, page = 0;

  while (true) {
    page++;
    const result = await getCustomers(shop, token, { limit: 250, cursor, query: searchQuery });
    all = all.concat(result.customers);
    if (!result.hasNextPage || page >= 50) break; // máx 12.500 clientes
    cursor = result.endCursor;
    await sleep(300);
  }
  return all;
}

/**
 * Busca un cliente por teléfono.
 */
async function getCustomerByPhone(shop, token, phone) {
  try {
    const normalize = p => (p || '').replace(/\D/g, '').slice(-9);
    const target = normalize(phone);
    if (!target || target.length < 8) return null;

    const result = await getCustomers(shop, token, { limit: 10, query: `phone:${phone}` });
    const match  = result.customers.find(c => normalize(c.phone) === target);
    return match || result.customers[0] || null;
  } catch (err) {
    console.warn('[ShopifyAPI] getCustomerByPhone error:', err.message);
    return null;
  }
}

// ─── Órdenes ────────────────────────────────────────────────────

const ORDERS_QUERY = `
  query GetOrders($first: Int!, $after: String, $query: String) {
    orders(first: $first, after: $after, query: $query) {
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          id
          name
          createdAt
          displayFinancialStatus
          displayFulfillmentStatus
          totalPriceSet { shopMoney { amount currencyCode } }
          customer {
            id firstName lastName email phone
          }
          shippingAddress {
            firstName lastName address1 address2 city province zip country phone
          }
          billingAddress {
            firstName lastName address1 address2 city province zip country phone
          }
          lineItems(first: 50) {
            edges {
              node {
                title
                sku
                quantity
                variant {
                  id
                  title
                  product { id title }
                }
                originalUnitPriceSet { shopMoney { amount } }
              }
            }
          }
        }
      }
    }
  }
`;

/**
 * Obtiene órdenes de Shopify.
 * @param {string} shop
 * @param {string} token
 * @param {object} opts - { limit, cursor, status }
 */
async function getOrders(shop, token, opts = {}) {
  const { limit = 50, cursor = null, status = 'any' } = opts;
  const client = graphqlClient(shop, token);

  // Siempre excluir órdenes canceladas — no aportan al historial de compras
  // financial_status filter adicional si se pasa uno específico
  const baseFilter = '-status:cancelled';
  const query = (status && status !== 'any')
    ? `${baseFilter} financial_status:${status}`
    : baseFilter;

  const { data } = await client.post('/graphql.json', {
    query:     ORDERS_QUERY,
    variables: { first: Math.min(limit, 250), after: cursor || null, query },
  });

  if (data.errors) throw new Error('Shopify GraphQL error: ' + JSON.stringify(data.errors));

  const conn   = data.data.orders;
  const orders = conn.edges.map(({ node }) => ({
    id:                node.id,
    name:              node.name,
    createdAt:         node.createdAt,
    financialStatus:   node.displayFinancialStatus,
    fulfillmentStatus: node.displayFulfillmentStatus,
    totalPrice:        parseFloat(node.totalPriceSet?.shopMoney?.amount || 0),
    currency:          node.totalPriceSet?.shopMoney?.currencyCode || 'CLP',
    customer:          node.customer ? {
      id:        node.customer.id,
      name:      `${node.customer.firstName || ''} ${node.customer.lastName || ''}`.trim(),
      email:     node.customer.email,
      phone:     node.customer.phone,
    } : null,
    shippingAddress:   node.shippingAddress ? {
      firstName: node.shippingAddress.firstName,
      lastName:  node.shippingAddress.lastName,
      address1:  node.shippingAddress.address1,
      address2:  node.shippingAddress.address2,
      city:      node.shippingAddress.city,
      province:  node.shippingAddress.province,
      zip:       node.shippingAddress.zip,
      country:   node.shippingAddress.country,
      phone:     node.shippingAddress.phone,
    } : null,
    billingAddress:    node.billingAddress ? {
      firstName: node.billingAddress.firstName,
      lastName:  node.billingAddress.lastName,
      address1:  node.billingAddress.address1,
      city:      node.billingAddress.city,
      phone:     node.billingAddress.phone,
    } : null,
    items: node.lineItems?.edges?.map(({ node: li }) => ({
      title:    li.title,
      quantity: li.quantity,
      price:    parseFloat(li.originalUnitPriceSet?.shopMoney?.amount || 0),
      sku:      li.sku || null,
      variantId: li.variant?.id || null,
      variantTitle: li.variant?.title || null,
      productId: li.variant?.product?.id || null,
      productTitle: li.variant?.product?.title || null,
    })) || [],
  }));

  return {
    success:     true,
    orders,
    hasNextPage: conn.pageInfo.hasNextPage,
    endCursor:   conn.pageInfo.endCursor,
  };
}

/**
 * Obtiene TODAS las órdenes de Shopify paginando automáticamente.
 * @param {string} shop
 * @param {string} token
 * @param {object} opts - { status, maxPages }
 */
async function getAllOrders(shop, token, opts = {}) {
  const { status = 'any', maxPages = 40 } = opts; // hasta 40 × 250 = 10.000 órdenes
  let all = [], cursor = null, page = 0;
  do {
    const result = await getOrders(shop, token, { limit: 250, cursor, status });
    all = all.concat(result.orders);
    if (!result.hasNextPage || page >= maxPages) break;
    cursor = result.endCursor;
    page++;
  } while (true);
  console.log(`[ShopifyAPI] getAllOrders: ${all.length} órdenes en ${page + 1} páginas`);
  return all;
}

// ─── Draft Orders (crear pedido desde el bot) ───────────────────

const CREATE_DRAFT_ORDER_MUTATION = `
  mutation DraftOrderCreate($input: DraftOrderInput!) {
    draftOrderCreate(input: $input) {
      draftOrder {
        id
        name
        invoiceUrl
        totalPrice
        status
      }
      userErrors { field message }
    }
  }
`;

/**
 * Crea un Draft Order en Shopify y devuelve el link de pago.
 *
 * @param {string} shop
 * @param {string} token
 * @param {object} customer  - { name, phone, email? }
 * @param {Array}  items     - [{ variantId, quantity }]
 * @param {string} note      - nota opcional (ej: dirección)
 */
async function createDraftOrder(shop, token, customer, items, note = '', { deliveryFee } = {}) {
  const client = graphqlClient(shop, token);

  // Normalizar teléfono a E.164 (+56XXXXXXXXX) — Shopify rechaza sin prefijo +
  const normalizePhone = (p) => {
    if (!p) return undefined;
    const digits = String(p).replace(/\D/g, '');
    if (!digits) return undefined;
    return digits.startsWith('+') ? p : `+${digits}`;
  };

  // Construir shippingAddress si tenemos datos
  const shippingAddress = (customer.address1 || customer.city)
    ? {
        address1:  customer.address1  || '',
        ...(customer.address2 ? { address2: customer.address2 } : {}),
        city:      customer.city      || '',
        country:   customer.country   || 'CL',
        firstName: (customer.name || '').split(' ')[0] || '',
        lastName:  (customer.name || '').split(' ').slice(1).join(' ') || '',
        phone:     normalizePhone(customer.phone),
      }
    : undefined;

  const input = {
    lineItems: items.map(item => {
      if (item.variantId) {
        // Producto Shopify real — linkea al catálogo
        return {
          variantId: item.variantId,
          quantity:  parseInt(item.quantity) || 1,
        };
      }
      // Custom line item — cuando no se encontró variantId por nombre
      const unitPrice = parseFloat(item.price) || 0;
      return {
        title:             item.title || 'Producto',
        originalUnitPrice: unitPrice.toFixed(2),
        quantity:          parseInt(item.quantity) || 1,
        requiresShipping:  true,
        taxable:           false,
      };
    }),
    note:            note || undefined,
    ...(Number.isSafeInteger(deliveryFee) && deliveryFee >= 0 ? {
      shippingLine: { title: 'Despacho', priceWithCurrency: { amount: String(deliveryFee), currencyCode: 'CLP' } },
    } : {}),
    shippingAddress: shippingAddress,
    email:           customer.email  || undefined,
    phone:           normalizePhone(customer.phone),
    ...(customer.customerId ? { customerId: customer.customerId } : {}),
    customAttributes: [
      { key: 'whatsapp_crm', value: 'true' },
      { key: 'customer_name', value: customer.name || '' },
    ],
  };

  const { data } = await client.post('/graphql.json', {
    query:     CREATE_DRAFT_ORDER_MUTATION,
    variables: { input },
  });

  if (data.errors) throw new Error('Shopify GraphQL error: ' + JSON.stringify(data.errors));

  const result     = data.data.draftOrderCreate;
  const userErrors = result.userErrors || [];
  if (userErrors.length) throw new Error('Error creando pedido: ' + userErrors.map(e => e.message).join(', '));

  const draft = result.draftOrder;
  return {
    success:     true,
    orderId:     draft.id,
    orderNumber: draft.name,
    invoiceUrl:  draft.invoiceUrl,
    totalPrice:  draft.totalPrice,
    status:      draft.status,
  };
}

// ─── Completar Draft Order → Orden real (COD) ──────────────────

const COMPLETE_DRAFT_ORDER_MUTATION = `
  mutation DraftOrderComplete($id: ID!, $paymentPending: Boolean) {
    draftOrderComplete(id: $id, paymentPending: $paymentPending) {
      draftOrder {
        id
        order {
          id
          name
          displayFinancialStatus
          displayFulfillmentStatus
        }
      }
      userErrors { field message }
    }
  }
`;

/**
 * Convierte un draft order en orden real.
 * paymentPending=true → orden con estado "Pago pendiente" (COD).
 *
 * @param {string} shop
 * @param {string} token
 * @param {string} draftOrderId  - GID: gid://shopify/DraftOrder/xxxxx
 */
async function completeDraftOrder(shop, token, draftOrderId) {
  const client = graphqlClient(shop, token);

  const { data } = await client.post('/graphql.json', {
    query:     COMPLETE_DRAFT_ORDER_MUTATION,
    variables: { id: draftOrderId, paymentPending: true },
  });

  if (data.errors) throw new Error('Shopify GraphQL error: ' + JSON.stringify(data.errors));

  const result     = data.data.draftOrderComplete;
  const userErrors = result.userErrors || [];
  if (userErrors.length) throw new Error('Error completando pedido: ' + userErrors.map(e => e.message).join(', '));

  const order = result.draftOrder?.order;
  return {
    success:           true,
    orderId:           order?.id,
    orderName:         order?.name,
    financialStatus:   order?.displayFinancialStatus,
    fulfillmentStatus: order?.displayFulfillmentStatus,
  };
}

// ─── Formato para el agente IA ──────────────────────────────────

/**
 * Formatea el catálogo para enviarlo al contexto del agente IA.
 * @param {Array} products
 * @param {string} shop
 */
function formatProductsForAI(products, shop = null, tiendaUrl = null) {
  if (!products?.length) return 'No hay productos disponibles en este momento.';

  return products.map(p => {
    const priceMin = p.priceMin ?? Number(p.price) ?? 0;
    const priceMax = p.priceMax ?? Number(p.price) ?? 0;

    // Precio base (puede ser rango si hay variantes)
    const precioBase = priceMin === priceMax
      ? `$${Number(priceMin).toLocaleString('es-CL')}`
      : `$${Number(priceMin).toLocaleString('es-CL')} – $${Number(priceMax).toLocaleString('es-CL')}`;

    // Descuento: si compare_price > price, mostrar precio original tachado
    const comparePrice = p.compareAtPrice ?? p.compare_price ?? p.comparePrice ?? null;
    const compareNum   = comparePrice ? Number(comparePrice) : 0;
    const hasDiscount  = compareNum > 0 && compareNum > priceMin;
    const pctDescuento = hasDiscount ? Math.round((1 - priceMin / compareNum) * 100) : 0;
    const precioConDescuento = hasDiscount
      ? `~~$${compareNum.toLocaleString('es-CL')}~~ → ${precioBase} (−${pctDescuento}% descuento)`
      : precioBase;

    // Descuento por volumen (solo tabla products propia, no variantes Shopify)
    const bulkPrice  = p.bulkPrice  ?? p.bulk_price  ?? null;
    const bulkMinQty = p.bulkMinQty ?? p.bulk_min_qty ?? null;
    const bulkLine   = bulkPrice && bulkMinQty && Number(bulkPrice) > 0 && Number(bulkMinQty) > 1
      ? `  🧾 Precio por volumen: comprando ${bulkMinQty}+ unidades → $${Number(bulkPrice).toLocaleString('es-CL')}/u`
      : '';

    // Preferir URL de la tienda propia; fallback a Shopify
    const productLink = tiendaUrl && p.handle
      ? `  🔗 ${tiendaUrl}#product-${p.handle}`
      : shop && p.handle
        ? `  🔗 https://${shop}/products/${p.handle}`
        : '';

    // Stock a nivel de variante si existen, o a nivel de producto si no
    const topStockInfo = !p.variants?.length && p.inventoryQuantity != null
      ? ` (stock: ${p.inventoryQuantity})`
      : '';
    const variantes = p.variants?.length > 0
      ? p.variants.map(v => {
          const stockInfo  = v.stock != null ? ` (stock: ${v.stock})` : '';
          const agotado    = v.available === false ? ' ❌ agotado' : (v.stock === 0 ? ' ❌ agotado' : '');
          return `  · ${v.title}: $${Number(v.price).toLocaleString('es-CL')}${stockInfo}${agotado}`;
        }).join('\n')
      : '';

    return [
      `• ${p.title} | ${precioConDescuento}${topStockInfo}`,
      p.vendor      ? `  Marca: ${p.vendor}` : '',
      p.productType ? `  Categoría: ${p.productType}` : '',
      p.description ? `  ${p.description.slice(0, 250)}` : '',
      bulkLine,
      require('./quantity-pricing').aiText(p),
      variantes,
      productLink,
    ].filter(Boolean).join('\n');
  }).join('\n\n');
}

// ─── Información de la tienda (REST) ───────────────────────────

/** Quita etiquetas HTML y decodifica entidades básicas */
function stripHtml(html) {
  if (!html) return '';
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<\/li>/gi, '\n')
    .replace(/<\/h[1-6]>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function restClient(shop, token) {
  return axios.create({
    baseURL: `https://${shop}/admin/api/${API_VERSION}`,
    headers: { 'X-Shopify-Access-Token': token },
    timeout: 20000,
  });
}

/**
 * Obtiene información básica de la tienda.
 * Incluye: nombre, email, descripción, dirección, moneda.
 */
async function getShopInfo(shop, token) {
  try {
    const res = await restClient(shop, token).get('/shop.json');
    const s = res.data?.shop || {};
    return {
      name:        s.name        || '',
      email:       s.email       || s.customer_email || '',
      description: s.description || '',
      address:     [s.address1, s.city, s.country].filter(Boolean).join(', '),
      phone:       s.phone       || '',
      currency:    s.currency    || '',
      domain:      s.myshopify_domain || shop,
    };
  } catch (e) {
    console.warn('[shopify-api] getShopInfo error:', e.message);
    return {};
  }
}

/**
 * Detecta si un texto es una plantilla genérica de Shopify sin personalizar.
 * Criterios: contiene variables Liquid ({{ }}), es muy corto o es texto boilerplate.
 */
function isBoilerplateContent(text) {
  if (!text || text.length < 30) return true;
  // Contiene variables Liquid sin reemplazar → es plantilla genérica de Shopify
  if (/\{\{[^}]+\}\}/.test(text)) return true;
  // Contiene tags Liquid
  if (/\{%-?\s*(if|for|assign|unless|endif|endfor)\s/.test(text)) return true;
  return false;
}

/**
 * Obtiene páginas personalizadas publicadas (About, FAQ, etc.)
 * Filtra plantillas genéricas de Shopify sin contenido real.
 */
async function getPages(shop, token) {
  try {
    const res = await restClient(shop, token).get('/pages.json', {
      params: { limit: 50, published_status: 'published' },
    });
    return (res.data?.pages || [])
      .map(p => ({ title: p.title || '', content: stripHtml(p.body_html || '') }))
      .filter(p => p.content.length > 50 && !isBoilerplateContent(p.content));
  } catch (e) {
    console.warn('[shopify-api] getPages error:', e.message);
    return [];
  }
}

/**
 * Obtiene políticas de la tienda (envío, devolución, etc.)
 * Excluye políticas que son plantillas genéricas sin personalizar.
 */
async function getPolicies(shop, token) {
  try {
    const res = await restClient(shop, token).get('/policies.json');
    // Excluir la política de privacidad genérica de Shopify (casi siempre boilerplate)
    const SKIP_TITLES = ['privacy policy', 'política de privacidad', 'privacy'];
    return (res.data?.policies || [])
      .map(p => ({ title: p.title || '', content: stripHtml(p.body || '') }))
      .filter(p => {
        if (p.content.length < 50) return false;
        if (isBoilerplateContent(p.content)) return false;
        // Saltar políticas de privacidad — suelen ser texto legal genérico inútil para el bot
        if (SKIP_TITLES.some(s => p.title.toLowerCase().includes(s))) return false;
        return true;
      });
  } catch (e) {
    console.warn('[shopify-api] getPolicies error:', e.message);
    return [];
  }
}

/**
 * Construye un contexto completo de la tienda combinando:
 * shop info + productos + páginas reales + políticas relevantes.
 * Filtra automáticamente contenido genérico de Shopify.
 */
async function buildFullStoreContext(shop, token, orgName = '') {
  const [shopInfo, pages, policies, productsRes] = await Promise.all([
    getShopInfo(shop, token),
    getPages(shop, token),
    getPolicies(shop, token),
    getProducts(shop, token, { limit: 20 }).catch(() => ({ products: [] })),
  ]);

  const displayName = orgName || shopInfo.name || shop.replace('.myshopify.com', '');
  const parts = [];

  // ── Info básica ──────────────────────────────────────────────────
  parts.push(`Tienda: ${displayName}`);
  if (shopInfo.description && !isBoilerplateContent(shopInfo.description))
    parts.push(`Descripción: ${shopInfo.description}`);
  if (shopInfo.address)  parts.push(`Dirección: ${shopInfo.address}`);
  if (shopInfo.phone)    parts.push(`Teléfono: ${shopInfo.phone}`);
  if (shopInfo.email)    parts.push(`Email de contacto: ${shopInfo.email}`);
  if (shopInfo.currency) parts.push(`Moneda: ${shopInfo.currency}`);

  // ── Instrucciones para el agente (sugeridas) ─────────────────────
  parts.push(`\n[Completa esta sección con instrucciones para el bot:]`);
  parts.push(`Horarios de entrega: `);
  parts.push(`Zona de despacho: `);
  parts.push(`Pedido mínimo: `);
  parts.push(`Formas de pago: `);

  // ── Productos ────────────────────────────────────────────────────
  const productList = (productsRes.products || []).slice(0, 15);
  if (productList.length) {
    const lines = productList.map(p => {
      const price = p.priceMin > 0 ? ` ($${p.priceMin.toLocaleString('es-CL')} ${p.currency || ''})` : '';
      return `  - ${p.title}${price}`;
    });
    parts.push(`\nProductos del catálogo:\n${lines.join('\n')}`);
  }

  // ── Páginas personalizadas (solo contenido real) ─────────────────
  if (pages.length) {
    for (const page of pages) {
      parts.push(`\n--- ${page.title} ---\n${page.content.slice(0, 1200)}`);
    }
  }

  // ── Políticas relevantes (sin boilerplate) ───────────────────────
  if (policies.length) {
    for (const pol of policies) {
      parts.push(`\n--- ${pol.title} ---\n${pol.content.slice(0, 600)}`);
    }
  }

  return parts.join('\n');
}

module.exports = {
  credentialsFrom, getAccessScopes,
  getProducts,
  getAllProducts,
  getCustomers,
  getAllCustomers,
  getCustomerByPhone,
  getOrders, getAllOrders,
  createDraftOrder,
  completeDraftOrder,
  formatProductsForAI,
  getShopInfo,
  getPages,
  getPolicies,
  buildFullStoreContext,
  stripHtml,
};
