const test = require('node:test');
const assert = require('node:assert/strict');
const { AD_ID, PREVIOUS_AD_ID, resolve } = require('../src/services/diez-rios-box-ad');
const { priceItems } = require('../src/services/order-pricing');
const { PGlite } = require('@electric-sql/pglite');
const xlPricing = require('../src/services/xl-welcome-pricing');

const products = [
  { id: '1', sku: 'DR-EGG-BOX-XL-180', title: 'Huevos XL · Caja de 180', priceMin: 55000 },
  { id: '2', sku: 'DR-EGG-BOX-JUMBO-120', title: 'Huevos Jumbo · Caja de 120', priceMin: 44400 },
];
const ad = { ad_id: AD_ID, message_id: 19, provider: 'evolution', first_seen_at: '2026-11-07T20:00:00Z' };
const incoming = { pool: { query: async () => ({ rows: [] }) }, orgId: 1, isDiezRios: true,
  phone: '56911111111', destination:'56942876413', ad, inbound: {id:19}, draft:{}, products };

test('cotiza la consulta corta del anuncio en Kapso y respeta el precio de prueba solo el lunes', async () => {
  const {directPriceReply, KAPSO_EGG_AD} = require('../src/services/diez-rios-box-ad');
  const catalog = [...products, {id:'3', sku:'DR-EGG-V2-XL-30-MIXTO', title:'Huevos XL mixtos · Bandeja de 30', priceMin:11990}];
  const input = {...incoming, products:catalog, ad:{...ad,provider:'kapso',ad_id:KAPSO_EGG_AD},destination:null,
    pool:{query:async sql=>({rows:sql.includes('FROM broadcast_campaign_recipients') ? [{whatsapp_message_id:'sent'}] : []})}};
  const trial = await resolve({...input,businessDate:'2026-11-09'});
  assert.match(directPriceReply('Qué valor tiene la bandeja?',trial),/30 huevos XL mixtos: \$9\.000\. Dos bandejas \(60 huevos\): \$15\.000/);
  assert.equal(priceItems([{product_name:catalog[2].title,quantity:2}],trial.products,{specialPrices:trial.specialPrices}).total,15000);
  const regular = await resolve({...input,businessDate:'2026-11-10'});
  assert.match(directPriceReply('precio bandeja XL',regular),/9\.900.*17\.900/);
  assert.equal(directPriceReply('cuánto sale la caja XL',regular),'Caja de 180 huevos XL: $45.000.');
  assert.match(directPriceReply('Precios',regular),/120 huevos Jumbo: \$39\.000/);
  for (const message of ['Precio del queso','valor del despacho','quiero confirmar mi pedido','precio de tres bandejas XL']) {
    assert.equal(directPriceReply(message,regular),null);
  }
});

test('solo los calibres y formatos acordados usan la escala permanente por SKU', async () => {
  const catalog = [
    ['XL','mixtos',30,'MIXTO',11990], ['Jumbo','mixtos',20,'MIXTO',9990],
    ['XL','blancos',30,'BLANCO',10990], ['Jumbo','cafés',20,'CAFE',10990],
    ['XL','mixtos',20,'MIXTO',8990], ['Jumbo','mixtos',30,'MIXTO',14990],
  ].map(([size,color,units,code,price], index) => ({
    id:String(index+10), title:`Huevos ${size} ${color} · Bandeja de ${units}`,
    sku:`DR-EGG-V2-${size.toUpperCase()}-${units}-${code}`, priceMin:price,
  }));
  const promo = await resolve({...incoming, products:[...catalog, ...products]});
  const ctx = {...xlPricing.forStore({enabled:true}), adCustomerPrices:promo.specialPrices};
  const line = (product,quantity) => ({product_name:product.title, quantity});
  const quote = lines => xlPricing.applyQuote(priceItems(lines,promo.products,{specialPrices:promo.specialPrices}),ctx);
  const tiers = [[9900,17900,24900,31900,38900,45000,52500,60000],[7900,13900,18900,23400,27000,32400,37800,43200]];
  for (const [i, totals] of tiers.entries()) {
    for (const [j,total] of totals.entries()) assert.equal(quote([line(catalog[i],j+1)]).total,total,catalog[i].title);
    assert.ok(promo.reply.includes(catalog[i].title));
  }
  assert.equal(quote([line(catalog[0],1),line(catalog[0],1)]).total,17900);
  assert.equal(quote([line(catalog[0],1),line(catalog[1],1)]).total,17800);
  assert.equal(quote([line(products[0],1),line(catalog[0],1)]).total,52500);
  assert.equal(quote([line(products[1],1),line(catalog[1],1)]).total,44400);
  assert.equal(quote([line(products[1],1),line(catalog[0],1)]).total,48900);
  assert.equal(quote([line(catalog[3], 2)]).total, 13900);
  for (const other of catalog.slice(2).filter(product => product !== catalog[3])) {
    assert.equal(promo.specialPrices[other.id],undefined);
    assert.ok(!promo.reply.includes(other.title));
    const publicTotal=xlPricing.applyQuote(priceItems([line(other,2)],catalog),xlPricing.forStore({enabled:true})).total;
    assert.equal(quote([line(catalog[0],1),line(other,2)]).total,9900+publicTotal);
  }
  assert.match(xlPricing.trayCountPriceReply('¿Cuánto cuestan 3 bandejas Jumbo mixtas de 20?',[],promo.products,ctx),/18\.900/);
});

test('primera compra por anuncio mantiene los precios por unidad en el mensaje y el carrito', async () => {
  for (const input of [incoming, {...incoming, inbound:{id:20},draft:{box_ad_message_id:'19'}}]) {
    const promo = await resolve(input);
    assert.match(promo.reply,/45\.000/);
    assert.match(promo.reply,/39\.000/);
    assert.doesNotMatch(promo.reply,/55\.000|44\.400/);
    const lines = products.map(p=>({product_name:p.title,product_id:p.id,quantity:1}));
    assert.equal(priceItems(lines,promo.products,{specialPrices:promo.specialPrices}).total,84000);
    assert.equal(priceItems([{...lines[0],quantity:2}],promo.products,{specialPrices:promo.specialPrices}).total,90000);
    assert.equal(priceItems(lines, products).total,99400);
  }
});

test('la caja XL de 120 se muestra y cobra al precio del anuncio sin confundirse con Jumbo o XL de 180', async () => {
  const { directPriceReply } = require('../src/services/diez-rios-box-ad');
  const box = { id:'3', sku:'DR-EGG-BOX-XL-120', title:'CAJA XL DE 120', priceMin:39060 };
  const catalog = [...products, box];
  const promo = await resolve({...incoming, products:catalog});
  assert.match(directPriceReply('Precios', promo), /Caja de 120 huevos XL: \$29\.400/);
  assert.equal(directPriceReply('precio de la caja XL de 120', promo), 'Caja de 120 huevos XL: $29.400.');
  assert.equal(directPriceReply('precio de la caja XL de 180', promo), 'Caja de 180 huevos XL: $45.000.');
  assert.equal(directPriceReply('precio de la caja Jumbo de 120', promo), 'Caja de 120 huevos Jumbo: $39.000.');
  assert.equal(directPriceReply('precio de dos cajas XL de 120', promo), 'Dos cajas de 120 huevos XL cada una (240 huevos): $58.800 en total.');
  const line = { product_name:box.title, product_id:box.id, quantity:2 };
  const quote = priceItems([line], promo.products, {specialPrices:promo.specialPrices});
  const context = {...xlPricing.forStore({enabled:true}), adCustomerPrices:promo.specialPrices};
  assert.equal(xlPricing.applyQuote(quote, context).total, 58800);
  assert.equal(priceItems([line], catalog).total, 78120);
  const unavailable = await resolve({...incoming, products:[...products, {...box, inventoryQuantity:0}]});
  assert.equal(unavailable.specialPrices[box.id], undefined);
  assert.equal(directPriceReply('precio de la caja XL de 120', unavailable), null);
});

test('ofrece y cobra huevos de primera como bandejas L mixtas sin confundir colores, cajas o calibres', async () => {
  const { directPriceReply } = require('../src/services/diez-rios-box-ad');
  const tray = { id:'3', sku:'DR-EGG-V2-L-30-MIXTO', title:'Huevos L mixtos · Bandeja de 30', priceMin:9990 };
  const whites = { id:'4', sku:'DR-EGG-V2-L-30-BLANCO', title:'Huevos L blancos · Bandeja de 30', priceMin:9490 };
  const catalog = [...products, tray, whites];
  const promo = await resolve({...incoming, products:catalog});
  for (const query of ['Precios', '¿Cuánto cuestan los huevos de primera?', 'precio de bandeja L de 30']) {
    assert.match(directPriceReply(query, promo), /30 huevos L mixtos: \$9\.000.*\$16\.000 en total/);
  }
  for (const query of ['precio caja de primera', 'precio L blancos', 'precio de primera compra', 'precio bandeja L de 20']) {
    assert.equal(directPriceReply(query, promo), null);
  }
  assert.match(promo.reply, /Huevos L mixtos.*huevos de primera/);
  const quote = (product, quantity) => priceItems([{product_name:product.title, quantity}], promo.products, {specialPrices:promo.specialPrices});
  for (const [quantity, total] of [[1,9000],[2,16000],[3,23000],[6,43800],[7,51100]]) {
    assert.equal(quote(tray, quantity).total, total);
  }
  assert.equal(quote(whites, 1).total, 9490);
  assert.equal(quote(products[1], 1).total, 39000);
  assert.equal((await resolve({...incoming, products:[...products, {...tray, inventoryQuantity:0}]})).specialPrices[tray.id], undefined);
});

test('abre un contacto del anuncio con la promoción L y deja las consultas específicas en su flujo', async () => {
  const { openingReply, directPriceReply } = require('../src/services/diez-rios-box-ad');
  const tray = { id:'3', sku:'DR-EGG-V2-L-30-MIXTO', title:'Huevos L mixtos · Bandeja de 30', priceMin:9990 };
  const xlBox = { id:'4', sku:'DR-EGG-BOX-XL-120', title:'CAJA XL DE 120', priceMin:39060 };
  const offer = await resolve({...incoming, products:[...products, tray, xlBox]});
  for (const message of ['¡Hola! Me gustaría conseguir más información sobre esto.', 'Hola, ¿cuánto salen los huevos?']) {
    const reply = openingReply(message, offer);
    assert.match(reply, /2 bandejas de 30 huevos de primera.*60 huevos por \$16\.000/);
    assert.doesNotMatch(reply, /29\.400|39\.000|45\.000/);
  }
  for (const message of ['¿Cuánto la caja Jumbo?', 'Busco 120 huevos XL', 'Quiero pedir dos bandejas', '¿Tienen despacho en Coquimbo?', 'Quiero la lista de precios']) {
    assert.equal(openingReply(message, offer), null);
  }
  assert.match(directPriceReply('Precio caja XL de 120', offer), /29\.400/);
  assert.match(directPriceReply('Precio caja Jumbo de 120', offer), /39\.000/);
  assert.match(directPriceReply('¿Cuánto cuestan las cajas?', offer), /^Caja de 120 huevos XL: \$29\.400/);
  assert.equal(openingReply('Hola', {...offer, fresh:false}), null);
  const unavailable = await resolve({...incoming, products:[...products, {...tray, inventoryQuantity:0}, xlBox]});
  assert.doesNotMatch(openingReply('Hola', unavailable), /16\.000/);
});

test('la tarifa queda por teléfono y tienda; distingue compras anteriores y posteriores al anuncio', async () => {
  const pool = new PGlite();
  try {
    await pool.exec(`
      CREATE TABLE box_ad_customers(organization_id int, phone text, ad_id text, entry_message_id text, PRIMARY KEY(organization_id,phone,ad_id));
      CREATE TABLE conversations(id int, organization_id int, phone_number text, whatsapp_channel_id int);
      CREATE TABLE whatsapp_channels(id int, organization_id int, phone_number text);
      CREATE TABLE whatsapp_attributions(id int, message_id int, conversation_id int, organization_id int, ad_id text, provider text, source_type text, first_seen_at timestamptz);
      CREATE TABLE orders(id int, shopify_order_id text, conversation_id int, organization_id int, customer_phone text, created_at timestamp, items text, status text);
      CREATE TABLE shopify_orders(shopify_order_id text, organization_id int, customer_phone text, shopify_created_at timestamp, items text, crm_status text, financial_status text, delivered_at timestamp, fulfillment_status text);
      INSERT INTO whatsapp_channels VALUES(7,1,'56942876413');
      INSERT INTO conversations VALUES(3,1,'56911111111',7),(4,1,'56922222222',7);
      INSERT INTO orders(id,organization_id,customer_phone,created_at,status) VALUES
        (1,1,'56922222222','2026-11-01','paid'), (2,1,'56911111111','2026-11-08','paid');
    `);
    for (const id of [3,4]) await pool.query(`INSERT INTO whatsapp_attributions VALUES(1,19,$1,1,$2,'evolution','ad',$3)`, [id, AD_ID, ad.first_seen_at]);
    const organic = {...incoming,pool,ad:null,draft:{},inbound:{id:35},destination:null};
    assert.equal(await resolve({...organic,phone:'56922222222'}),null);
    assert.equal(await resolve({...organic,orgId:2}),null);
    assert.ok(await resolve(organic));
    await pool.exec('DELETE FROM whatsapp_attributions');
    const again = await resolve({...organic, phone:'+56 9 1111 1111', allowEnrollment:false,
      products:[...products,{id:'3',title:'Queso',priceMin:7900}]});
    assert.equal(again.fresh,false);
    assert.deepEqual(again.specialPrices,{'1':45000,'2':39000});
    assert.equal(again.products[2].priceMin,7900);
    assert.equal(await resolve({...organic,phone:'56933333333'}),null);
    assert.equal((await pool.query('SELECT * FROM box_ad_customers')).rows.length,1);
    await pool.query("INSERT INTO box_ad_customers VALUES(1,'56944444444',$1,'15')",[PREVIOUS_AD_ID]);
    assert.ok(await resolve({...organic, phone:'56944444444', allowEnrollment:false}));
    await pool.exec("INSERT INTO conversations VALUES(5,1,'56955555555',7)");
    await pool.query("INSERT INTO whatsapp_attributions VALUES(2,20,5,1,$1,'evolution','ad','2026-10-12')",['120251480763710010']);
    assert.equal(await resolve({...organic,phone:'56955555555'}),null);

    const reelCopy = { ...ad, ad_id: '120252464672320010', message_id: 21, first_seen_at: '2026-12-10T14:30:00Z' };
    const tray = { id: '4', sku: 'DR-EGG-V2-L-30-MIXTO', title: 'Huevos L mixtos · Bandeja de 30', priceMin: 9990 };
    const { openingReply, directPriceReply } = require('../src/services/diez-rios-box-ad');
    await pool.exec("INSERT INTO conversations VALUES(6,1,'56966666666',7)");
    await pool.query("INSERT INTO whatsapp_attributions VALUES(3,21,6,1,$1,'evolution','ad',$2)", [reelCopy.ad_id, reelCopy.first_seen_at]);
    const recovered = await resolve({ ...organic, phone: '56966666666', products: [tray] });
    assert.equal(recovered.messageId, '21');
    assert.match(directPriceReply('Precio de dos bandejas L', recovered), /16\.000/);
    assert.equal(priceItems([{ product_name: tray.title, quantity: 2 }], recovered.products, {
      specialPrices: recovered.specialPrices,
    }).total, 16000);
    const firstReply = await resolve({ ...incoming, pool, phone: '56966666666', ad: reelCopy,
      inbound: { id: 21 }, products: [tray] });
    assert.match(openingReply('Hola, quiero más información', firstReply), /16\.000/);
    assert.equal(await resolve({ ...incoming, pool, ad: reelCopy, inbound: { id: 21 },
      phone: '56977777777', destination: '56900000000', products: [tray] }), null);
  } finally {await pool.close();}
});

test('cierra acceso ante compra anterior, mensaje directo, otra marca, otro anuncio o atribución histórica', async () => {
  const purchased = {query:async()=>({rows:[{id:1,status:'PAID',date:'2026-11-01',phone:incoming.phone}]})};
  const international = {...incoming, phone:'+51 900 000 001'};
  assert.deepEqual((await resolve(international)).specialPrices,{'1':45000,'2':39000});
  assert.equal(await resolve({...international,ad:null}),null);
  assert.equal(await resolve({...international,pool:purchased}),null);
  for (const patch of [{pool:purchased},{ad:null},{ad:{...ad,ad_id:'999'}},{isDiezRios:false},
    {inbound:{id:20},draft:{}},{ad:{...ad,provider:'kapso'}},{ad:{...ad,first_seen_at:'2026-10-12'}},
    {ad:{...ad,ad_id:PREVIOUS_AD_ID}},{phone:''},{phone:'123456789012345@lid'},{phone:'00000001'},{destination:'56900000000'}]) {
    assert.equal(await resolve({...incoming,...patch}),null);
  }
});

test('las bandejas cafés usan la escala de su presentación mixta y conservan el color en el pedido', async () => {
  const { openingReply, directPriceReply } = require('../src/services/diez-rios-box-ad');
  const specs = [['L',30,9000,16000], ['XL',30,9900,17900], ['Jumbo',20,7900,13900]];
  const catalog = specs.flatMap(([grade, units], index) => ['MIXTO', 'CAFE'].map((color, variant) => ({
    id: String(10 + 2 * index + variant),
    sku: `DR-EGG-V2-${grade.toUpperCase()}-${units}-${color}`,
    title: `Huevos ${grade} ${color === 'CAFE' ? 'cafés' : 'mixtos'} · Bandeja de ${units}`,
    priceMin: 12990,
  })));
  const offer = await resolve({...incoming, products:catalog});
  assert.match(openingReply('Hola', offer), /mixtos o cafés.*16\.000/);
  for (const [index, [grade, units, single, pair]] of specs.entries()) {
    const [mixed, coffee] = catalog.slice(2 * index, 2 * index + 2);
    assert.deepEqual(offer.specialPrices[coffee.id], offer.specialPrices[mixed.id]);
    const reply = directPriceReply(`Precio bandeja ${grade} cafés`, offer);
    assert.match(reply, /cafés/);
    assert.ok(reply.includes(pair.toLocaleString('es-CL')));
    assert.doesNotMatch(reply, /mixtos/);
    assert.match(directPriceReply(`Precio bandeja ${grade} mixtos`, offer), /mixtos:/);
    for (const [quantity, total] of [[1,single],[2,pair]]) {
      const quote = priceItems([{ product_name: coffee.title, quantity }], offer.products, { specialPrices: offer.specialPrices });
      assert.equal(quote.total, total);
      assert.equal(quote.items[0].product_id, coffee.id);
    }
  }
  assert.equal(directPriceReply('Precio bandeja XL cafés de 20', offer), null);
  const coffeeOnly = await resolve({...incoming, products:catalog.filter(p => p.sku.endsWith('-CAFE'))});
  assert.match(openingReply('Hola', coffeeOnly), /L cafés.*16\.000/);
});

test('la bandeja M de 30 tiene su propia escala promocional y conserva la presentación', async () => {
  const { directPriceReply, openingReply } = require('../src/services/diez-rios-box-ad');
  const mixed = { id:'31', sku:'DR-EGG-V2-M-30-MIXTO', title:'Huevos M mixtos · Bandeja de 30', priceMin:8990 };
  const l = { id:'32', sku:'DR-EGG-V2-L-30-MIXTO', title:'Huevos L mixtos · Bandeja de 30', priceMin:9990 };
  const catalog = [mixed, l];
  const offer = await resolve({...incoming, products:catalog});
  assert.match(openingReply('Hola', offer), /primera.*16\.000/);
  const reply = directPriceReply('¿Cuánto cuesta la bandeja M?', offer);
  assert.match(reply, /30 huevos M mixtos: \$7\.900.*\$14\.900 en total/);
  assert.doesNotMatch(reply, /huevos L/);
  for (const [quantity, total] of [[1,7900],[2,14900],[6,41400]]) {
    const quote = priceItems([{ product_name: mixed.title, quantity }], offer.products, { specialPrices: offer.specialPrices });
    assert.equal(quote.total, total);
    assert.equal(quote.items[0].product_id, mixed.id);
  }
  assert.equal(await resolve({...incoming, ad:null, products:catalog}), null);
});

test('la caja L de 180 se cotiza a $42.000 solo con la promoción y stock disponible', async () => {
  const { directPriceReply } = require('../src/services/diez-rios-box-ad');
  const box = { id: '1800', sku: 'DR-EGG-BOX-L-180', title: 'Huevos L · Caja de 180', priceMin: 47300, inventoryQuantity: 5 };
  const items = [{ product_name: box.title, quantity: 1 }];
  const promo = await resolve({ ...incoming, products: [...products, box] });
  assert.equal(directPriceReply('Precio caja de 180 huevos L', promo), 'Caja de 180 huevos L: $42.000.');
  assert.match(directPriceReply('Precios', promo), /180 huevos L: \$42\.000/);
  assert.equal(priceItems(items, promo.products, { specialPrices: promo.specialPrices }).total, 42000);
  assert.equal(priceItems(items, [box]).total, 47300);

  const noStock = await resolve({ ...incoming, products: [...products, { ...box, inventoryQuantity: 0 }] });
  assert.equal(directPriceReply('Precio caja de 180 huevos L', noStock), null);
  assert.equal(noStock.specialPrices[box.id], undefined);
});

test('los anuncios de Meta comienzan con dos bandejas XL y conservan las ofertas anteriores', async () => {
  const { XL_OPENING_AD_IDS, openingReply, directPriceReply } = require('../src/services/diez-rios-box-ad');
  const box = { id: '3', sku: 'DR-EGG-BOX-XL-120', title: 'Caja de 120 huevos XL', priceMin: 39060 };
  const tray = { id: '4', sku: 'DR-EGG-V2-L-30-MIXTO', title: 'Huevos L mixtos · Bandeja de 30', priceMin: 9990 };
  const xlTray = { id: '5', sku: 'DR-EGG-V2-XL-30-MIXTO', title: 'Huevos XL mixtos · Bandeja de 30', priceMin: 11990 };
  const xlCoffee = { ...xlTray, id: '6', sku: 'DR-EGG-V2-XL-30-CAFE', title: 'Huevos XL cafés · Bandeja de 30' };
  const mTray = { id: '7', sku: 'DR-EGG-V2-M-30-MIXTO', title: 'Huevos M mixtos · Bandeja de 30', priceMin: 8990 };
  assert.equal(XL_OPENING_AD_IDS.length, 5);
  assert.ok(XL_OPENING_AD_IDS.includes('120252515537390010'));
  for (const adId of XL_OPENING_AD_IDS) {
    const input = { ...incoming, ad: { ...ad, ad_id: adId }, products: [...products, box, tray, xlTray, xlCoffee, mTray] };
    const offer = await resolve(input);
    assert.match(openingReply('Hola, me interesa', offer), /2 bandejas XL.*30 huevos.*por \$16\.000/);
    assert.equal(priceItems([{ product_name: xlTray.title, product_id: xlTray.id, quantity: 2 }], offer.products, {
      specialPrices: offer.specialPrices,
    }).total, 16000);
    const lines = [xlTray, xlCoffee].map(product => ({ product_name: product.title, product_id: product.id, quantity: 1 }));
    const options = { specialPrices: offer.specialPrices };
    const { shippingForStore, withShipping } = require('../src/services/quantity-pricing');
    const shipping = shippingForStore({ fee: 2000, freeFrom: 18000 }, true);
    for (const [items, total] of [[lines.slice(0, 1), 9000], [lines, 16000]]) {
      const quote = withShipping(priceItems(items, offer.products, options), shipping);
      assert.equal(quote.total, total);
      assert.equal(quote.deliveryFee, 0);
    }
    assert.equal(openingReply('¿Tienen queso?', offer), null);
    assert.match(directPriceReply('precio de dos bandejas L', offer), /\$8\.000.*\$15\.000/);
    assert.match(directPriceReply('precio de dos bandejas M', offer), /\$7\.500.*\$14\.000/);
    for (const [product, totals] of [[tray, [8000, 15000]], [mTray, [7500, 14000]]]) {
      for (const quantity of [1, 2]) {
        const quote = withShipping(priceItems([{ product_name: product.title, product_id: product.id, quantity }],
          offer.products, options), shipping);
        assert.equal(quote.total, totals[quantity - 1]);
        assert.equal(quote.deliveryFee, 0);
      }
    }
    assert.equal(priceItems([{ product_name: box.title, product_id: box.id, quantity: 1 }], offer.products, {
      specialPrices: offer.specialPrices,
    }).total, 29400);

    const followup = await resolve({ ...input, inbound: { id: 20 }, draft: { box_ad_message_id: '19' } });
    assert.equal(openingReply('Hola', followup), null);
    assert.match(directPriceReply('precio de bandejas XL', followup), /\$9\.000.*\$16\.000/);
    assert.match(directPriceReply('precio de la caja XL de 120', followup), /\$29\.400/);
    assert.equal(await resolve({ ...input, ad: { ...input.ad, source_type: 'manual_recovery' } }), null);

    const noStock = await resolve({ ...input, products: [{ ...xlTray, available: false }, tray] });
    assert.equal(openingReply('Hola', noStock), null);
  }
});

test('retargeting ofrece los precios en el chat atribuido sin inscribir permanentemente a un comprador previo', async () => {
  const { XL_OPENING_AD_IDS, openingReply } = require('../src/services/diez-rios-box-ad');
  const writes = [];
  const pool = {
    query: async sql => {
      if (/INSERT INTO/.test(sql)) writes.push(sql);
      return { rows: sql.includes('FROM orders') ? [
        { id: 2, date: '2026-11-01', phone: incoming.phone, status: 'PAID' },
      ] : [] };
    },
  };
  const xlTray = { id: '5', sku: 'DR-EGG-V2-XL-30-MIXTO', title: 'Huevos XL mixtos · Bandeja de 30', priceMin: 11990 };
  const input = { ...incoming, pool, ad: { ...ad, ad_id: XL_OPENING_AD_IDS[3] }, products: [xlTray] };
  const offer = await resolve(input);
  assert.match(openingReply('Hola', offer), /\$16\.000/);
  assert.deepEqual(writes, []);
  assert.equal(await resolve({ ...input, ad: null }), null);
});
