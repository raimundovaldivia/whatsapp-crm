const test = require('node:test');
const assert = require('node:assert/strict');
const combos = require('../src/services/campaign-combos');
const { priceItems } = require('../src/services/order-pricing');
const products = [
  { id:'1', title:'Queso fresco · pieza de 700 g', price:10000, stock:5 },
  { id:'2', title:'Huevos Jumbo cafés · Bandeja de 20', price:10990, stock:5 },
  { id:'3', title:'Huevos Jumbo blancos · Bandeja de 20', price:10990, stock:5 },
  { id:'4', title:'Huevos Jumbo mixtos · Bandeja de 20', price:10990, stock:5 },
];
const tray = { label:'Bandeja Jumbo de 20', product_ids:['2','3','4'], quantity:1 };
const first = { id:'10', message_id:5, offer_price:16500, scope:{ combo_name:'Combo queso y Jumbo', combo_groups:[{label:'Queso fresco de 700 g',product_ids:['1'],quantity:1},tray] } };
const second = { id:'11', message_id:5, offer_price:16500, scope:{ combo_name:'Combo dos bandejas Jumbo', combo_groups:[tray,tray] } };
const history = [{ id:5, direction:'outbound', content:'1) Combo queso y Jumbo: 1 queso fresco de 700 g + 1 bandeja Jumbo de 20.\n2) Combo dos bandejas Jumbo: 2 bandejas Jumbo de 20.' }];
const turn = (message, previous) => combos.turn({offers:[second,first],products,history,message,previous});
test('Leonor elige la alternativa 1 con huevos café y consulta el despacho', () => {
  const result = turn('Hola… alternativa 1 con huevos café. Cuando pasará?\nSaludos');
  assert.equal(result?.state?.id, first.id);
  assert.equal(result.state.complete, true);
  assert.deepEqual(result.items.map(i=>[i.product_id,i.quantity]),[['1',1],['2',1]]);
  const priced = priceItems(result.items,products,{campaignCombo:{offer:first,choices:result.state.choices}});
  assert.equal(priced.total,16500);
  assert.equal(combos.matchesRedemption(first,priced.items),true);
});
test('Leonor en dos mensajes: opción 1 y luego huevos café', () => {
  const selection = turn('1');
  assert.equal(selection?.state?.id,first.id);
  const complete = turn('huevos café',selection.state);
  assert.equal(complete?.state?.complete,true);
  const priced = priceItems(complete.items,products,{campaignCombo:{offer:first,choices:complete.state.choices}});
  assert.equal(priced.total,16500);
  assert.equal(combos.matchesRedemption(first,priced.items),true);
});
