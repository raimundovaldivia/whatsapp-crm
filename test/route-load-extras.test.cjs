const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { addLoadExtras, reviewLoadExtras } = require('../backend/src/services/route-load-extras');
const mobile = createRequire(path.join(__dirname, '../mobile/package.json'));
const babel = mobile('@babel/core');

const order = (id, quantity, name = 'Bandeja L') => ({
  source: 'bot', id, orderName: '#DEMO-' + id, customerName: 'Cliente ficticio ' + id,
  items: [{ name, quantity }], lat: -29.9, lng: -71.2, stopNumber: id,
});
const first = order(1, 5);
const second = order(2, 3, 'Bandeja XL');
const sameProduct = order(3, 2);
const later = order(4, 1, 'Bandeja M');
const initialChecklist = { 'Bandeja L': true, 'Bandeja XL': false };
const afterAddition = addLoadExtras(initialChecklist, ['bot_3'], 'batch-1');
const afterLater = addLoadExtras(afterAddition, ['bot_4'], 'batch-2');
const active = new Set(['bot_3', 'bot_4']);
const review = [{ key: 'bot_3', revision: 'batch-1' }];
const grouped = { ...first, visitOrders: [first, sameProduct] };

function route(status, checklist, orders = [first, second, sameProduct]) {
  const groupedStops = orders.includes(sameProduct) ? [grouped, ...orders.filter(o => o !== first && o !== sameProduct)] : orders;
  return { id: 71, status, name: 'Ruta ficticia', orders, delivery_stops: groupedStops, load_checklist: checklist };
}

function importLocal(file, modules) {
  const code = babel.transformFileSync(path.join(__dirname, '../mobile/src', file), {
    babelrc: false,
    configFile: false,
    plugins: [mobile.resolve('@babel/plugin-transform-react-jsx'), mobile.resolve('@babel/plugin-transform-modules-commonjs')],
  }).code;
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, require: key => {
    assert.ok(Object.hasOwn(modules, key), 'Unexpected import ' + key);
    return modules[key];
  } }, { filename: file });
  return module.exports;
}

function screen(file, data, reviewCalls = []) {
  let firstUse = true;
  const unexpectedWrite = () => assert.fail('Orders and customer messages must not be sent during testing');
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useCallback: fn => fn,
    useMemo: fn => fn(),
    useRef: initial => ({ current: initial }),
    useState: initial => {
      const value = firstUse ? data : initial;
      firstUse = false;
      return [value, () => {}];
    },
  };
  const rn = new Proxy({ StyleSheet: { create: s => s } }, { get: (obj, key) => obj[key] ?? key });
  return importLocal(file, {
    react: React,
    'react-native': rn,
    '@react-navigation/native': { useFocusEffect() {} },
    'react-native-safe-area-context': { useSafeAreaInsets: () => ({ bottom: 0 }) },
    'react-native-webview': { WebView: 'WebView' },
    'react-native-draggable-flatlist': 'DraggableFlatList',
    'expo-image-picker': {},
    '../theme': { C: {}, R: {} },
    '../services/api': {
      getRoute: async () => data,
      reviewRouteLoadExtras: async (...args) => reviewCalls.push(args),
      updateLoadChecklist: unexpectedWrite,
      startRoute: unexpectedWrite,
      createExpense: unexpectedWrite,
      reorderRouteStops: unexpectedWrite,
      resolveCashCollection: unexpectedWrite,
    },
    '../utils/routeMap': importLocal('utils/routeMap.js', {}),
    '../utils/stopLabel': { stopLabel: String },
    '../utils/expenseQueue': {},
    '../components/RouteLoadSummary': { __esModule: true, default: 'RouteLoadSummary', loadCount: String },
    '../components/PhoneSearch': 'PhoneSearch',
    '../utils/phoneSearch.mjs': mobile('./src/utils/phoneSearch.mjs'),
    '../utils/routeLoad.mjs': mobile('./src/utils/routeLoad.mjs'),
    '../utils/routeLoadExtras.mjs': mobile('./src/utils/routeLoadExtras.mjs'),
    '../utils/useRouteRefresh': { useRouteRefresh() {} },
  }).default({ route: { params: { routeId: 71 } }, navigation: { setOptions() {} } });
}

function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  return tree && typeof tree === 'object' ? [tree, ...nodes(tree.children)] : [];
}
function button(tree, label) {
  return nodes(tree).find(node => node.type === 'TouchableOpacity' &&
    nodes(node.children).some(child => child.children.includes(label)));
}

test('preserves checked and unchecked lines and totals just the additional quantity', async () => {
  const calls = [];
  const tree = screen('screens/RouteScreen.js', route('sent', afterAddition), calls);
  const all = nodes(tree);
  const labels = all.flatMap(node => node.children.filter(child => typeof child === 'string'));
  assert.ok(labels.includes('1/2') || all.some(node => node.children.join('') === '1/2'));
  assert.ok(labels.includes('1 de 2 productos iniciales por revisar'));
  const summaries = all.filter(node => node.type === 'RouteLoadSummary');
  assert.equal(summaries[0].props.load.totalPackages, 10);
  assert.equal(summaries[1].props.load.totalPackages, 2);
  assert.deepEqual(summaries[1].props.load.other.map(row => row.quantity), [2]);
  await button(tree, 'Marcar adicionales como revisados').props.onPress();
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [[71, review]]);
});

test('keeps the completed initial checklist and highlights an additional order in an existing stop', () => {
  const checklist = { ...afterAddition, 'Bandeja XL': true };
  const starting = screen('screens/RouteScreen.js', route('sent', checklist));
  assert.equal(button(starting, 'Revisa los productos extra').props.disabled, true);
  const current = screen('screens/RouteScreen.js', route('in_progress', checklist));
  const list = nodes(current).find(node => node.type === 'DraggableFlatList');
  const row = list.props.renderItem({ item: grouped, drag() {}, isActive: false });
  assert.ok(nodes(row).some(node => node.children.includes('Nuevo')));
  const map = screen('screens/RouteMapScreen.js', route('in_progress', checklist));
  const html = nodes(map).find(node => node.type === 'WebView').props.source.html;
  const pins = JSON.parse(html.match(/const points=(\[.*\]);/)[1]);
  assert.equal(pins.length, 2);
  assert.equal(pins[0].isNew, true);
  assert.equal(pins[0].orders.length, 2);
  assert.equal(pins[1].isNew, false);
  const reviewed = reviewLoadExtras(checklist, review, active);
  const nextMap = screen('screens/RouteMapScreen.js', route('in_progress', reviewed));
  const updatedPins = JSON.parse(nodes(nextMap).find(node => node.type === 'WebView').props.source.html.match(/const points=(\[.*\]);/)[1]);
  assert.equal(updatedPins[0].isNew, false);
  const ready = screen('screens/RouteScreen.js', route('sent', reviewed));
  const start = nodes(ready).find(node => node.type === 'TouchableOpacity' &&
    nodes(node.children).some(child => child.children.some(value => typeof value === 'string' && value.includes('Iniciar reparto'))));
  assert.equal(start.props.disabled, false);
});

test('a later batch stays pending when a stale screen acknowledges the first batch', () => {
  const reviewed = reviewLoadExtras(afterLater, review, active);
  assert.equal(reviewed.__routeLoadExtras.bot_3.reviewed, true);
  assert.equal(reviewed.__routeLoadExtras.bot_4.reviewed, false);
  assert.deepEqual(reviewLoadExtras(reviewed, review, active), reviewed);
  assert.equal(reviewLoadExtras(addLoadExtras(afterLater, ['bot_3'], 're-added'), review, active), null);
  assert.equal(reviewLoadExtras(afterLater, review, new Set(['bot_4'])), null);
  const current = screen('screens/RouteScreen.js', route('in_progress', reviewed, [first, second, sameProduct, later]));
  const list = nodes(current).find(node => node.type === 'DraggableFlatList');
  const extra = nodes(list.props.ListHeaderComponent).find(node => node.type === 'RouteLoadSummary');
  assert.equal(extra.props.load.totalPackages, 1);
  assert.equal(extra.props.load.other[0].name, 'Bandeja M');
});

test('review endpoint scopes the route to the organization and driver and writes only the checklist', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../backend/src/routes/delivery.js'), 'utf8');
  const handlerSource = source.slice(source.indexOf("router.patch('/routes/:id/load-extras'"), source.indexOf("router.patch('/routes/:id/start'"));
  for (const scenario of ['unauthorized', 'authorized']) {
    const sql = [];
    const result = {};
    const client = { release() {}, async query(query, params) {
      sql.push(query);
      if (!query.startsWith('SELECT')) {
        if (query.startsWith('UPDATE')) {
          assert.equal(scenario, 'authorized');
          assert.deepEqual(Array.from(params).slice(0, 2), [71, 9]);
          assert.equal(JSON.parse(params[2]).__routeLoadExtras.bot_4.reviewed, false);
          assert.match(query, /SET load_checklist =/);
        }
        return { rows: [] };
      }
      assert.match(query, /organization_id = \$2/);
      assert.match(query, /driver_user_id = \$3/);
      assert.deepEqual(Array.from(params), [71, 9, 5]);
      return { rows: scenario === 'authorized' ? [route('in_progress', afterLater, [first, second, sameProduct, later])] : [] };
    } };
    let handler;
    vm.runInNewContext(handlerSource, {
      router: { patch: (_path, _roles, fn) => { handler = fn; } },
      requireRole: () => {},
      getPool: () => ({ connect: async () => client }),
      jsonList: value => value,
      orderKey: o => o.source + '_' + o.id,
      reviewLoadExtras,
    });
    const res = { status: code => { result.status = code; return res; }, json: payload => { result.payload = payload; } };
    await handler({ params: { id: '71' }, orgId: 9, userId: 5, role: 'repartidor', body: { orders: review } }, res);
    assert.equal(result.status, scenario === 'authorized' ? undefined : 404);
    assert.equal(sql.at(-1), scenario === 'authorized' ? 'COMMIT' : 'ROLLBACK');
  }
});


test('starting a route with unreviewed additions rolls back before any dispatch or notification', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../backend/src/routes/delivery.js'), 'utf8');
  const from = source.indexOf("router.patch('/routes/:id/start'");
  const to = source.indexOf('\n});', from);
  const queries = [];
  const result = {};
  const stored = route('sent', afterAddition);
  const client = {
    release() {},
    async query(sql) {
      queries.push(sql);
      if (sql.startsWith('SELECT * FROM delivery_routes')) return { rows: [stored] };
      assert.ok(sql === 'BEGIN' || sql === 'ROLLBACK', 'unexpected write: ' + sql);
      return { rows: [] };
    },
  };
  let handler;
  const unsupported = () => assert.fail('Should not send notices or mutate order state');
  vm.runInNewContext(source.slice(from, to + 4), {
    router: { patch: (_path, _roles, fn) => { handler = fn; } },
    requireRole: () => {},
    getPool: () => ({ connect: async () => client }),
    hydrateRouteItems: async (_client, value) => value,
    jsonList: value => value,
    orderKey: o => o.source + '_' + o.id,
    partitionDispatchable: async () => ({ skip: [] }),
    lockDeliveryAssignments: async () => {},
    rejectOtherDeliveryVisits: async () => {},
    includeCustomerOrders: async (_client, _org, orders) => orders,
    routeLoadExtras: require('../backend/src/services/route-load-extras').routeLoadExtras,
    markOrdersEnRoute: unsupported,
    notifyConsolidatedRouteCustomers: unsupported,
  });
  const res = { status: code => { result.status = code; return res; }, json: payload => { result.payload = payload; } };
  await handler({ params: { id: '71' }, orgId: 9, userId: 5, role: 'repartidor' }, res);
  assert.equal(result.status, 409);
  assert.match(result.payload.error, /productos adicionales/);
  assert.equal(queries.at(-1), 'ROLLBACK');
});

