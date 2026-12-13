const test = require('node:test');
const assert = require('node:assert/strict');
const { launchDelivery } = require('../src/services/meta-ad-delivery');

function fixture({ fail, alterLive } = {}) {
  const state = {
    account: { currency: 'CLP' },
    campaign: { id: 'campaign', status: 'PAUSED' },
    adsets: [
      { id: 'legacy', name: 'Conjunto antiguo', status: 'ACTIVE', daily_budget: 30000, ads: [] },
      { id: 'capture', status: 'ACTIVE', daily_budget: '180000', ads: [
        { id: 'capture-photo', status: 'ACTIVE' },
        { id: 'capture-reel', status: 'PAUSED' },
        { id: 'other', status: 'ACTIVE' },
      ] },
      { id: 'retarget', status: 'PAUSED', daily_budget: '20000', ads: [
        { id: 'retarget-photo', status: 'ACTIVE' },
        { id: 'retarget-reel', status: 'ACTIVE' },
      ] },
    ],
  };
  const calls = [];
  return {
    state,
    calls,
    read: async () => structuredClone(state),
    update: async (id, status) => {
      calls.push([id, status]);
      if (fail === id) throw new Error('Meta rechazó el apagado');
      const item = [state.campaign, ...state.adsets, ...state.adsets.flatMap(set => set.ads)]
        .find(item => item.id === id);
      item.status = status;
      if (alterLive && id === 'campaign' && status === 'ACTIVE') state.adsets[0].status = 'ACTIVE';
    },
  };
}

const selection = { adIds: ['capture-photo', 'capture-reel', 'retarget-photo', 'retarget-reel'], amount: 200000, currency: 'CLP' };

test('pauses unselected delivery and verifies the four chosen ads before enabling the campaign', async () => {
  const graph = fixture();
  const live = await launchDelivery(graph, selection);
  assert.equal(live.campaign.status, 'ACTIVE');
  assert.deepEqual(graph.calls, [
    ['legacy', 'PAUSED'], ['other', 'PAUSED'],
    ['capture-reel', 'ACTIVE'], ['retarget', 'ACTIVE'],
    ['campaign', 'ACTIVE'],
  ]);
});

test('a rejected legacy pause prevents any activation', async () => {
  const graph = fixture({ fail: 'legacy' });
  await assert.rejects(launchDelivery(graph, selection), /Conjunto antiguo.*no se activó/);
  assert.equal(graph.state.campaign.status, 'PAUSED');
  assert.ok(graph.calls.every(([, status]) => status === 'PAUSED'));
});

test('changed budgets and ads from another campaign never write', async () => {
  const graph = fixture();
  await assert.rejects(launchDelivery(graph, { ...selection, amount: 170000 }), /presupuesto/);
  await assert.rejects(launchDelivery(graph, { ...selection, adIds: ['foreign'] }), /no están disponibles/);
  assert.deepEqual(graph.calls, []);
});

test('an unexpected enabled entity in the activation readback pauses the campaign', async () => {
  const graph = fixture({ alterLive: true });
  await assert.rejects(launchDelivery(graph, selection), /Meta confirmó que la campaña quedó pausada/);
  assert.equal(graph.state.campaign.status, 'PAUSED');
  assert.deepEqual(graph.calls.slice(-2), [['campaign', 'ACTIVE'], ['campaign', 'PAUSED']]);
});

test('can retain old ad sets while pausing all their ads before launch', async () => {
  const graph = fixture({ fail: 'legacy' });
  graph.state.adsets[0].ads.push({ id: 'old-ad', status: 'ACTIVE' });
  const live = await launchDelivery(graph, { ...selection, keepOtherSets: true });
  assert.equal(live.campaign.status, 'ACTIVE');
  assert.equal(live.adsets[0].status, 'ACTIVE');
  assert.equal(live.adsets[0].ads[0].status, 'PAUSED');
  assert.deepEqual(graph.calls, [
    ['old-ad', 'PAUSED'], ['other', 'PAUSED'],
    ['capture-reel', 'ACTIVE'], ['retarget', 'ACTIVE'], ['campaign', 'ACTIVE'],
  ]);
});

test('retaining old sets cannot bypass a failed pause on an old ad', async () => {
  const graph = fixture({ fail: 'old-ad' });
  graph.state.adsets[0].ads.push({ id: 'old-ad', name: 'Anuncio antiguo', status: 'ACTIVE' });
  await assert.rejects(launchDelivery(graph, { ...selection, keepOtherSets: true }), /Anuncio antiguo.*no se activó/);
  assert.equal(graph.state.campaign.status, 'PAUSED');
  assert.ok(graph.calls.every(([, status]) => status === 'PAUSED'));
});
