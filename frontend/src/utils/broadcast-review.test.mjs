import { matchesAudienceSegment, parseOrderCountRange } from './audience-segments.mjs';
import test from 'node:test';
import { matchesLeadDateRange } from './broadcast-audience.mjs';
import assert from 'node:assert/strict';
import { evolutionInstruction, recommendedEvolutionInstruction } from './evolution-instructions.mjs';
import { validateDraftBatch, approvableDraftIndices } from './broadcast-drafts.mjs';
import { summarizeDraftAudience, offerCatalog, offerProductsForAudience, offerExpiryInput, restoreDraftEntries, canApproveDrafts, setEntryOffers, setEntryOfferChecks, offersSnapshot } from './broadcast-drafts.mjs';

test('draft batches account for each selected customer exactly once, including explicit exclusions', () => {
  const phones = ['56911111111', '56922222222'];
  const rows = [{ phone: phones[0], decision: 'draft' }, { phone: phones[1], decision: 'skip', reason: 'Baja' }];
  assert.equal(validateDraftBatch(rows, phones), rows);
  assert.equal(validateDraftBatch([...rows].reverse(), phones).length, 2);
  for (const invalid of [null, [], [rows[0]], [rows[0], rows[0]], [...rows, rows[0]],
    [rows[0], { phone: '56933333333', decision: 'draft' }], [rows[0], { ...rows[1], decision: 'unknown' }], [rows[0], null]]) {
    assert.throws(() => validateDraftBatch(invalid, phones));
  }
});

test('offer catalog includes active products with stock or unlimited inventory', () => {
  const inStock = { id: 1, active: true, stock: 10 };
  const unlimited = { id: 2, active: true, stock: -1 };
  const rows = [
    inStock, unlimited,
    { id: 3, active: true, stock: 0 },
    { id: 4, active: false, stock: 10 },
    { id: 5, active: true, stock: 10, deprecated_at: '2026-10-01' },
    { id: 6, active: true, stock: null },
  ];
  assert.deepEqual(offerCatalog({ products: rows }), [inStock, unlimited]);
  assert.deepEqual(offerCatalog(rows), [inStock, unlimited]);
  assert.deepEqual(offerCatalog(rows.slice(2)), []);
  assert.throws(() => offerCatalog({ data: [] }), /catálogo/);
});

test('campaign offer products follow the configured audience and retain legacy consumer products', () => {
  const person = { id: 1, is_business: false };
  const business = { id: 2, is_business: true };
  const legacy = { id: 3 };
  const products = [person, business, legacy];
  assert.deepEqual(offerProductsForAudience(products, 'natural'), [person, legacy]);
  assert.deepEqual(offerProductsForAudience(products, 'empresa'), [business]);
  assert.deepEqual(offerProductsForAudience(products, 'all'), products);
});

test('expiry editor displays Chile time independently of host timezone', () => {
  assert.equal(offerExpiryInput('2026-10-20'), '2026-10-20T23:59:59');
  assert.equal(offerExpiryInput('2026-10-20T16:00:00Z'), '2026-10-20T13:00:00');
  assert.equal(offerExpiryInput('2026-07-20T17:00:00Z'), '2026-07-20T13:00:00');
  assert.equal(offerExpiryInput('2026-10-20T13:00'), '2026-10-20T13:00');
  assert.equal(offerExpiryInput('invalid'), '');
});

const audience = [{ phone: '56911111111', name: 'Ana' }, { phone: '56922222222', name: 'Luis' }];
const saved = { contacts: [{ phone: audience[1].phone, message: 'Consulta por Jumbo.' }, { phone: audience[0].phone, message: 'Consulta por XL.' }] };

test('restore preserves exact text and order but discards approvals, force, pricing and imported identity', () => {
  saved.contacts[0].force = true;
  saved.contacts[0].name = 'Untrusted';
  saved.contacts[0].offers = [{ product_id: '99', offer_price: 1 }];
  const entries = restoreDraftEntries(saved, audience);
  assert.equal(entries[0].item.phone, audience[1].phone);
  assert.equal(entries[0].item.message, saved.contacts[0].message);
  assert.equal(entries[0].item.contactName, 'Luis');
  assert.equal(entries[0].item.force, undefined);
  assert.deepEqual(entries[0].item.offers, []);
  assert.equal(canApproveDrafts({ entries }, new Set([0, 1])), false);
  let plan = { entries };
  for (let i = 0; i < 2; i++) {
    plan = setEntryOffers(plan, i, [{ product_id: '1', offer_price: 43500, expires_at: '2026-10-20T13:00', scope: 'all_units' }]);
    plan = setEntryOfferChecks(plan, i, [{ ok: true }], offersSnapshot(plan.entries[i]));
  }
  assert.equal(canApproveDrafts(plan, new Set()), false);
  assert.equal(canApproveDrafts(plan, new Set([0, 1])), true);
});

test('restore rejects mismatched audience, duplicates, opt-outs, oversized text and placeholders', () => {
  assert.throws(() => restoreDraftEntries(saved, [audience[0]]), /seleccionados/);
  assert.throws(() => restoreDraftEntries([saved.contacts[0], saved.contacts[0]], audience), /repetido/);
  assert.throws(() => restoreDraftEntries(saved, [audience[0], { ...audience[1], opt_out: true }]), /excluido/);
  assert.throws(() => restoreDraftEntries(saved, [audience[0], { ...audience[1], identity_blocked: true }]), /excluido/);
  for (const message of ['', 'x'.repeat(1201), 'Hola {{nombre}}']) {
    assert.throws(() => restoreDraftEntries([{ phone: audience[0].phone, message }], [audience[0]]), /texto/);
  }
  assert.throws(() => restoreDraftEntries([{ phone: '56999999999', message: 'Hola' }], [audience[0]]), /selección/);
});


test('100 selected recipients are accounted for and exclusions group by stable reason', () => {
  const excluded = Array.from({ length: 10 }, (_, i) => ({ reasonCode: 'recent_campaign', reason: `Campaña hace ${i} días` }));
  excluded.push(...Array.from({ length: 10 }, () => ({ reasonCode: 'opt_out' })));
  const summary = summarizeDraftAudience(80, excluded);
  assert.equal(summary.total, 100);
  assert.equal(summary.prepared, 80);
  assert.equal(summary.excluded, 20);
  assert.deepEqual(summary.reasons.map(r => r.count), [10, 10]);
  assert.equal(summarizeDraftAudience(0, []).total, 0);
  assert.equal(summarizeDraftAudience(0, [{ reason: 'Motivo anterior sin código' }]).reasons[0].label, 'Motivo anterior sin código');
});

test('agrupa colores por calibre, presentación y cantidad, y conserva las opciones individuales', async () => {
  const { groupedEggOffers, offersConflict } = await import('./broadcast-drafts.mjs');
  const products = [
    { id: '1', title: 'Huevos XL blancos · Bandeja de 30' },
    { id: '2', title: 'Huevos XL cafés · Bandeja de 30' },
    { id: '3', title: 'Huevos XL mixtos · Bandeja de 30' },
    { id: '4', title: 'Huevos XL blancos · Caja de 120' },
    { id: '5', title: 'Huevos XL cafés · Caja de 120' },
    { id: '6', title: 'Huevos XL mixtos · Caja de 120' },
    { id: '7', title: 'Huevos XL · Caja de 120' },
    { id: '8', title: 'Huevos XL cafés · Caja de 180' },
  ];
  assert.deepEqual(groupedEggOffers(products), [
    { title: 'Bandeja XL de 30 · Todos los colores', ids: ['1', '2', '3'] },
    { title: 'Caja XL de 120 · Todos los colores', ids: ['4', '5', '6'] },
  ]);
  assert.equal(offersConflict(
    { product_id: '4', scope: { product_ids: ['4', '5', '6'], cap_units: 2 } }, { product_id: '5' },
  ), true);
});

test('permite el mismo producto en combos de nombres distintos en el editor y la revisión', async () => {
  const { applyOfferToAll, excludedOfferProductIds, offerReady, offerKey, offersConflict } = await import('./broadcast-drafts.mjs');
  const combo = (name, extra) => ({ product_id: '1', scope: { combo_name: name, combo_groups: [
    { product_ids: ['1'] }, { product_ids: [extra] },
  ] } });
  const cheese = combo('XL con queso', '2');
  const olives = combo('XL con aceitunas', '3');
  assert.deepEqual(excludedOfferProductIds(olives, [cheese]), []);
  assert.deepEqual(excludedOfferProductIds({ product_id: '1' }, [cheese]), ['1', '2']);
  assert.equal(offersConflict(cheese, combo('XL CON QUESÓ!', '3')), true);
  const plan = { entries: [{ item: { phone: '56911111111', offers: [cheese] } }] };
  const [entry] = applyOfferToAll(plan, olives).entries;
  assert.deepEqual(entry.item.offers.map(offer => offer.scope.combo_name), ['XL con queso', 'XL con aceitunas']);
  entry.offerChecks = entry.item.offers.map(offer => ({ ok: true, key: offerKey(offer) }));
  assert.equal(offerReady(entry), true);
});


test('la sugerencia de primera compra usa las ofertas y el despacho configurados', () => {
  assert.equal(recommendedEvolutionInstruction('lead', false), 'first');
  assert.equal(recommendedEvolutionInstruction('repeat', false), 'repeat');
  assert.equal(recommendedEvolutionInstruction('lead', true), 'delivery');
  const prompt = evolutionInstruction('first', {
    segment: 'lead', audienceType: 'natural',
    products: [{ id: 1, title: 'Huevos M – Bandeja de 30' }],
    offers: [{ product_id: '1', offer_price: 5500, scope: { min_units: 1 } }],
    shipping: { fee: '1500', freeFrom: '2' },
  });
  assert.match(prompt, /personas sin compras/);
  assert.match(prompt, /Bandeja de 30 a \$5\.500 por unidad, desde 1 unidad/);
  assert.match(prompt, /La Serena y Coquimbo.*\$1\.500.*gratis desde 2 bandejas/);
  assert.doesNotMatch(evolutionInstruction('inquiry', {}), /\$1\.500/);
});

test('la aprobación en lote salta borradores incompletos y los que ya fueron aprobados', () => {
  const entries = [
    { item: { message: 'Hola Vecina' } },
    { item: { message: 'Hola {{nombre}}' } },
    { item: { message: 'Hola, revisa esta oferta' }, requireOffer: true },
    { item: { message: '¿Te gustaría pedir?' } },
  ];
  const reviewed = new Set([0]);
  assert.deepEqual(approvableDraftIndices(entries, reviewed), [3]);
  assert.equal(canApproveDrafts({ entries }, new Set([0, 3])), false);
  assert.equal(canApproveDrafts({ entries: [entries[0], entries[3]] }, new Set([0, 1])), true);
});

test('los segmentos por pedidos respetan límites inclusivos y se combinan con un rango personalizado', () => {
  const matching = (segment, range) => Array.from({ length: 23 }, (_, count) => count)
    .filter(total_orders => matchesAudienceSegment({ total_orders }, segment, range));
  assert.deepEqual(matching('two'), [2]);
  assert.deepEqual(matching('three'), [3]);
  assert.deepEqual(matching('four'), [4]);
  assert.deepEqual(matching('fiveToNine'), [5, 6, 7, 8, 9]);
  assert.deepEqual(matching('tenToNineteen'), [10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  assert.deepEqual(matching('twentyPlus'), [20, 21, 22]);
  const range = parseOrderCountRange({ min: '8', max: '10' });
  assert.deepEqual(matching('custom', range), [8, 9, 10]);
  assert.deepEqual(matching('custom', parseOrderCountRange({ min: '21', max: '' })), [21, 22]);
  assert.deepEqual(matching('custom', parseOrderCountRange({ min: '', max: '2' })), [0, 1, 2]);
  for (const input of [{}, { min: 10, max: 5 }, { min: -1 }, { max: 2.5 }]) {
    assert.deepEqual(matching('custom', parseOrderCountRange(input)), []);
  }
  assert.equal(matchesAudienceSegment({ contact_type: 'customer', total_orders: 0 }, 'lead'), false);
  assert.equal(recommendedEvolutionInstruction('custom', false, range), 'repeat');
  assert.match(evolutionInstruction('repeat', { segment: 'custom', orderCountRange: range }), /8 a 10 pedidos/);
});

test('lead date includes the cutoff and excludes older, undated and converted leads', () => {
  const cutoff = '2026-12-20';
  const lead = { contact_type: 'lead', total_orders: 0 };
  assert.equal(matchesLeadDateRange({ ...lead, first_inbound_date: '2026-12-19' }, cutoff), false);
  assert.equal(matchesLeadDateRange({ ...lead, first_inbound_date: cutoff }, cutoff), true);
  assert.equal(matchesLeadDateRange({ ...lead, first_inbound_date: '2026-12-31' }, cutoff), true);
  assert.equal(matchesLeadDateRange(lead, cutoff), false);
  assert.equal(matchesLeadDateRange({ ...lead, first_inbound_date: cutoff, total_orders: 1 }, cutoff), false);
  assert.equal(matchesLeadDateRange({ ...lead, first_inbound_date: cutoff, contact_type: 'customer' }, cutoff), false);
  assert.equal(matchesLeadDateRange(lead, ''), true);
});

test('lead date range includes both endpoints and allows a cutoff with only an end date', () => {
  const lead = { contact_type: 'lead', total_orders: 0 };
  const since = '2026-12-21';
  const until = '2026-12-27';
  const matches = (date, start, end) => matchesLeadDateRange({ ...lead, first_inbound_date: date }, start, end);
  assert.equal(matches('2026-12-20', since, until), false);
  assert.equal(matches(since, since, until), true);
  assert.equal(matches(until, since, until), true);
  assert.equal(matches('2026-12-28', since, until), false);
  assert.equal(matches('2026-12-20', '', until), true);
  assert.equal(matches('2026-12-28', '', until), false);
  assert.equal(matches(undefined, '', until), false);
  assert.equal(matches(since, since, since), true);
  assert.equal(matches(since, until, since), false);
});
