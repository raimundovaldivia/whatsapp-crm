const test = require('node:test');
const assert = require('node:assert/strict');
const { buildProfiles, readForStore } = require('../src/services/egg-repurchase');
const { loadOrderLedger } = require('../src/services/broadcast-purchases');

const day = '2026-11-05';
const phone = '56911112222';
const order = (date, patch = {}) => ({ phone, date, name: 'Cliente', dispatch: 'entregado', total: '20000',
  items: '[{"name":"PROMO 60 XL","quantity":1}]', ...patch });
const weekly = ['2026-10-15', '2026-10-22', '2026-10-29'].map(d => order(d + 'T12:00:00Z'));
const profile = (orders, contacts = [], scheduled = [], sent = []) => buildProfiles(orders, contacts, scheduled, sent, day).profiles[0];

test('uses Chile business days, separates order count and different purchase days, and predicts without a manual refresh', () => {
  const sameDay = order('2026-10-30T02:59:00Z', { phone: '+56 9 1111 2222', items: ['25 BANDEJAS DE 30 XL'] });
  const exceptions = [
    { total: 0 }, { dispatch: 'cancelled' }, { payment: 'refunded' }, { fulfillment: 'restocked' },
    { items: [{ title: 'Queso de cabra' }] }, { items: 'invalid' }, { items: [{ name: 'Huevos XL', quantity: 0 }] },
  ].map(patch => order('2026-10-31T12:00:00Z', patch));
  const p = profile([...weekly, sameDay, ...exceptions]);
  assert.equal(p.orders, 4); assert.equal(p.purchaseDays, 3); assert.equal(p.lastDate, '2026-10-29');
  assert.equal(p.interval, 7); assert.equal(p.elapsed, 7); assert.equal(p.expected, day); assert.equal(p.due, true);
  assert.match(p.lastProduct, /BANDEJAS/);
});

test('tomorrow bookings, open orders, non-delivery and opt-outs keep due customers out of the shortlist', () => {
  for (const patch of [{ dispatch:'por_despachar' }, { dispatch:'nuevo', payment:'paid', delivery_day:'2026-11-09' },
    { dispatch:'no_entregado' }]) {
    assert.equal(profile([...weekly, order('2026-11-04T12:00:00Z', patch)]).due, false);
  }
  assert.equal(profile(weekly, [], [{phone:'911112222'}]).hasOrder, true);
  assert.equal(profile(weekly,[{phone,opt_out:true}]).due, false);
  assert.equal(profile(weekly, [], [], [{phone}]).recentOutreach, true);
  const replied = buildProfiles(weekly, [], [], [], day, [{phone:'911112222'}]).profiles[0];
  assert.equal(replied.recentReply, true); assert.equal(replied.orders, 3);
  assert.equal(profile([...weekly, order(day+'T12:00:00Z', {dispatch:'draft'})]).hasOrder,true);
});

test('limited history is identified even if the two dates imply a near-term interval', () => {
  assert.equal(profile(weekly.slice(-1)).interval, null);
  assert.equal(profile(weekly.slice(-2)).due, false);
  const historical = ['2026-03-01','2026-04-01','2026-05-01','2026-06-01','2026-09-24','2026-10-01','2026-10-08','2026-10-15','2026-10-22','2026-10-29'];
  assert.equal(profile(historical.map(d=>order(d+'T12:00:00Z'))).interval,7);
});

test('Shopify mirror reserves its ID and disabled stores never run the ledger', async () => {
  const shared = { ...weekly[0], id:'123', status:'paid', payment:'paid', dispatch:'nuevo' };
  const pool = { query: async (sql,args) => {
    assert.equal(args[0], 3);
    return { rows: sql.includes('FROM shopify_orders') ? [shared] : [{...shared, id:2, shopify_order_id:'gid://shopify/Order/123'}] };
  }};
  const rows = await loadOrderLedger(pool,3,null,true);
  assert.equal(rows.length,1); assert.equal(profile(rows).orders,1);
  const disabled = {query: async (sql,args) => {
    assert.match(sql,/FROM organizations WHERE id=\$1 AND slug=\$2/); assert.equal(args[0],4); return {rows:[]};
  }};
  assert.equal(await readForStore(disabled,4),null);
});

test('dashboard counts mature cohorts from confirmed deliveries and rechecks campaign eligibility', () => {
  const deliveries = weekly.map(entry => ({ ...entry, delivered_at: entry.date }));
  const newPhone = '56922223333';
  const paidOnly = '56922224444';
  const first = order('2026-10-01T12:00:00Z', { phone: newPhone, delivered_at: '2026-10-02T12:00:00Z' });
  const paid = order('2026-09-01T12:00:00Z', {
    phone: paidOnly, dispatch: 'paid', delivered_at: '2026-09-01T12:00:00Z',
  });
  const contacts = [{ phone: newPhone, repurchase_interval_days: 14 }];
  const ledger = [first, paid, ...deliveries];
  const report = buildProfiles(ledger, contacts, [], [], day, [], [
    { phone, at: '2026-10-24T12:00:00Z', day: '2026-10-24', result_status: 'accepted', replied: true },
  ], [{ phone: newPhone }]).dashboard;
  assert.deepEqual(report.cohort, { eligible: 1, repeated: 0 });
  assert.deepEqual(report.results, { sent: 1, replies: 1, buyers: 1 });
  assert.equal(report.queue.find(row => row.phone === phone).source, 'history');
  assert.equal(report.queue.find(row => row.phone === newPhone).holdReason, 'queued');
  assert.equal(report.queue.find(row => row.phone === newPhone).interval, 14);
  assert.equal(report.customers.some(row => row.phone === paidOnly), false);
  const contacted = buildProfiles(ledger, contacts, [], [], day, [], [
    { phone: newPhone, at: '2026-10-16T12:00:00Z', day: '2026-10-16', result_status: 'unknown' },
  ]).dashboard;
  assert.equal(contacted.queue.find(row => row.phone === newPhone).holdReason, 'already_contacted');
  const inTransit = order('2026-11-04T15:00:00Z', { phone: newPhone, dispatch: 'en_camino' });
  assert.equal(buildProfiles([...ledger, inTransit], contacts, [], [], day).dashboard.queue.find(row => row.phone === newPhone).holdReason, 'order');
});

test('risk thresholds distinguish a regular buyer from a wide range of intervals', () => {
  const dates = (gaps) => gaps.reduce((days, gap) => [...days, new Date(Date.parse(days.at(-1)) + gap * 86400000).toISOString().slice(0, 10)], ['2026-01-01']);
  const variable = '56922225555';
  const regular = dates([7, 7, 7, 7, 7, 7, 7, 10, 11]);
  const long = dates([7, 7, 7, 7, 7, 7, 7, 10, 20]);
  const records = (series, number) => series.map(date => order(date + 'T12:00:00Z', { phone: number, delivered_at: date + 'T12:00:00Z' }));
  const report = buildProfiles([...records(regular, phone), ...records(long, variable)], [], [], [], '2026-03-30').dashboard;
  assert.equal(report.queue.find(row => row.phone === phone).risk, 'high');
  assert.equal(report.queue.find(row => row.phone === variable).risk, 'due');
});

test('reads tenant-scoped Evolution jobs and campaign outcomes from SQL', async () => {
  const { PGlite } = require('@electric-sql/pglite');
  const { load } = require('./helpers.cjs');
  const { todayISOChile, addDays } = require('../src/services/business-date');
  const pool = new PGlite();
  try {
    const delivered = addDays(todayISOChile(), -16) + 'T15:00:00Z';
    await pool.exec([
      'CREATE TABLE organizations (id integer, slug text)',
      "INSERT INTO organizations VALUES (1, 'diez-rios-mrs96z69'), (2, 'other')",
      'CREATE TABLE contacts (organization_id integer, phone text, name text, email text, address text, address1 text, city text, shopify_id text, last_order_at timestamp, opt_out boolean, repurchase_interval_days integer)',
      'CREATE TABLE scheduled_orders (organization_id integer, phone text, status text, desired_date date)',
      'CREATE TABLE conversations (id integer, organization_id integer, phone_number text, whatsapp_channel_id integer)',
      'CREATE TABLE whatsapp_channels (id integer, organization_id integer, assigned_user_id integer)',
      'CREATE TABLE messages (conversation_id integer, direction text, created_at timestamptz, status text)',
      'CREATE TABLE broadcast_campaigns (id integer, organization_id integer, pacing_settings jsonb, test_mode boolean, status text)',
      'CREATE TABLE broadcast_campaign_recipients (campaign_id integer, organization_id integer, destination_phone text, created_at timestamptz, result_status text, template_name text)',
      'CREATE TABLE broadcast_jobs (organization_id integer, campaign_id integer, state text, item jsonb)',
      "INSERT INTO contacts (organization_id, phone, repurchase_interval_days) VALUES (1,'56911112222',7)",
      "INSERT INTO broadcast_campaigns VALUES (10,1,jsonb_build_object('purpose','repurchase'),false,'processing'), (11,2,jsonb_build_object('purpose','repurchase'),false,'processing')",
      "INSERT INTO broadcast_jobs VALUES (1,10,'pending',jsonb_build_object('phone','56911112222'))",
      "INSERT INTO broadcast_campaign_recipients VALUES (11,2,'56911112222',NOW()-interval '4 days','accepted',NULL)",
    ].join(';'));
    const service = load('src/services/egg-repurchase.js', {
      './repurchase-dashboard': require('../src/services/repurchase-dashboard'),
      './product-identity': require('../src/services/product-identity'),
      './broadcast-purchases': {
      loadOrderLedger: async (_pool, orgId) => {
        assert.equal(orgId, 1);
        return [order(delivered, { delivered_at: delivered })];
      },
    } });
    assert.equal(await service.readForStore(pool, 2), null);
    const result = await service.readForStore(pool, 1, { refresh: true });
    assert.equal(result.dashboard.queue[0].holdReason, 'queued');
    assert.equal(result.dashboard.results.sent, 0);
    await pool.exec("INSERT INTO broadcast_campaign_recipients VALUES (10,1,'56911112222',NOW()-interval '4 days','accepted',NULL)");
    const updated = await service.readForStore(pool, 1, { refresh: true });
    assert.equal(updated.dashboard.queue[0].holdReason, 'already_contacted');
    assert.equal(updated.dashboard.results.sent, 1);
  } finally {
    await pool.close();
  }
});
