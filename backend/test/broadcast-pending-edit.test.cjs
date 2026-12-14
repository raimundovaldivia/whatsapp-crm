const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { pendingMessages, savePendingMessages, excludeRecentCampaigns } = require('../src/services/broadcast-pending-edit');

test('only stopped pending recipients take revised text and offers, with atomic conflict handling', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE broadcast_campaigns (
        id INT PRIMARY KEY, organization_id INT, test_mode BOOLEAN DEFAULT FALSE, status TEXT,
        server_managed BOOLEAN, sending_provider TEXT, pacing_settings JSONB,
        sending_channel_id INT DEFAULT 12, template_name TEXT DEFAULT 'Recompra', scheduled_for TIMESTAMPTZ
      );
      CREATE TABLE broadcast_jobs (id BIGINT PRIMARY KEY, campaign_id INT, organization_id INT,
        position INT, item JSONB, state TEXT, result JSONB);
      CREATE TABLE whatsapp_channels (id INT, organization_id INT, assigned_user_id INT);
      CREATE TABLE broadcast_campaign_recipients (
        campaign_id INT, organization_id INT, destination_phone TEXT, original_phone TEXT,
        contact_name TEXT, result_status TEXT, error_message TEXT, error_detail JSONB,
        template_name TEXT, created_at TIMESTAMPTZ DEFAULT NOW()
      );
      INSERT INTO broadcast_campaigns (id, organization_id, status, server_managed, sending_provider, pacing_settings)
        VALUES (1,1,'interrupted',TRUE,'evolution','{"generationMode":"instruction","approval":{"fingerprint":"original"}}');
      INSERT INTO broadcast_jobs VALUES
        (1,1,1,1, '{"phone":"56911111111","message":"Oferta $8000","offers":[{"offer_price":8000}],"campaignOfferIds":[80]}','done'),
        (2,1,1,2, '{"phone":"56922222222","message":"Oferta $8000","offers":[{"offer_price":8000}],"campaignOfferIds":[81]}','pending'),
        (3,1,1,3, '{"phone":"56933333333","message":"Otro borrador","offers":[],"campaignOfferIds":[]}','pending'),
        (4,1,1,4, '{"phone":"56944444444","message":"En revisión","offers":[],"campaignOfferIds":[]}','unknown');
    `);
    const pool = { query: (...args) => db.query(...args),
      connect: async () => ({ query: (...args) => db.query(...args), release() {} }) };
    const senderChecks = [];
    const save = (edits, settings) => savePendingMessages({ pool, orgId: 1, campaignId: 1, userId: 5, edits, settings,
      resolveSender: async (orgId, provider, channelId) => {
        senderChecks.push([orgId, provider, channelId]);
        if (channelId !== 13) throw Object.assign(new Error('Sin conexión'), { status: 409 });
      },
      validatePacing: timings => timings,
      getProducts: async () => ['Bandeja', 'Queso', 'Aceitunas'].map((title, index) => ({
        id: index + 1, title, unit_cost: 1000, min_margin_pct: 20,
      })),
      getContact: async () => ({ client_type: 'personal' }),
    });
    const [pending, other] = await pendingMessages(pool, 1, 1);
    assert.deepEqual([pending.id, other.id], ['2', '3']);
    await assert.rejects(pendingMessages(pool, 2, 1), { status: 404 });
    const update = { id: pending.id, version: pending.version, message: 'Oferta $9000',
      offers: [{ product_id: '1', offer_price: 9000, expires_at: '2099-12-30', scope: 'all_units' }] };
    const otherUpdate = { id: other.id, version: other.version, message: 'Otro borrador editado' };

    await assert.rejects(save([update, { ...otherUpdate, id: '1' }]), { status: 409 });
    await assert.rejects(save([update, { ...otherUpdate, offers: [{ ...update.offers[0], offer_price: 1 }] }]), { status: 400 });
    assert.equal((await pendingMessages(pool, 1, 1))[0].message, pending.message);
    await db.exec("UPDATE broadcast_jobs SET state = 'processing' WHERE id = 3");
    await assert.rejects(save([update]), { status: 409 });
    await db.exec("UPDATE broadcast_jobs SET state = 'pending' WHERE id = 3; UPDATE broadcast_campaigns SET status = 'processing'");
    await assert.rejects(save([update]), { status: 409 });
    await db.exec("UPDATE broadcast_campaigns SET status = 'interrupted'");
    assert.equal(await save([update, otherUpdate]), 2);
    await assert.rejects(save([update]), { status: 409 });

    const { rows } = await db.query('SELECT item FROM broadcast_jobs ORDER BY id');
    assert.deepEqual(rows[0].item, {
      phone: '56911111111', message: 'Oferta $8000', offers: [{ offer_price: 8000 }], campaignOfferIds: [80],
    });
    assert.equal(rows[1].item.message, 'Oferta $9000');
    assert.equal(rows[1].item.offers[0].offer_price, 9000);
    assert.deepEqual(rows[1].item.offers[0].recipients, ['56922222222']);
    assert.deepEqual(rows[1].item.campaignOfferIds, []);
    assert.equal(rows[3].item.message, 'En revisión');
    const { rows: [campaign] } = await db.query('SELECT * FROM broadcast_campaigns');
    assert.equal(campaign.status, 'interrupted');
    assert.equal(campaign.pacing_settings.approval.fingerprint, 'original');

    const [revised] = await pendingMessages(pool, 1, 1);
    const makeCombo = (label, productId, price) => ({
      product_id: '1', offer_price: price, expires_at: '2099-12-30', scope: {
        combo_name: `XL con ${label}`, combo_groups: [
          { label: 'Bandeja', quantity: 1, product_ids: ['1'] },
          { label, quantity: 1, product_ids: [productId] },
        ],
      },
    });
    const combos = [makeCombo('Queso', '2', 13900), makeCombo('Aceitunas', '3', 10900)];
    assert.equal(await save([{ id: revised.id, version: revised.version, message: 'Elige tu combo', offers: combos }]), 1);
    const [withCombos] = await pendingMessages(pool, 1, 1);
    assert.deepEqual(withCombos.offers.map(offer => [offer.scope.combo_name, offer.offer_price]),
      [['XL con Queso', 13900], ['XL con Aceitunas', 10900]]);

    const { campaign: prepared, messages } = await excludeRecentCampaigns(pool, 1, 1);
    assert.equal(prepared.channelId, 12);
    const settings = { version: prepared.version, channelId: 13, name: 'Combos del domingo',
      scheduledFor: new Date(Date.now() + 3600000).toISOString(), manualReplies: true,
      includeActiveOrders: false, instruction: 'Ofrece los dos combos confirmados',
      pacing: { intervalSeconds: 60, batchSize: 3, batchPauseSeconds: 0 } };
    const target = messages.find(row => row.id === '3');
    const omit = { id: target.id, version: target.version, exclude: true };
    await assert.rejects(save([omit], settings), /sin confirmar/);
    assert.equal(senderChecks.length, 0);
    await db.exec("UPDATE broadcast_jobs SET state = 'done' WHERE id = 4");
    await db.exec(`UPDATE broadcast_jobs SET item = item || '{"campaignOfferIds":[82]}' WHERE id = 2;
      INSERT INTO broadcast_campaign_recipients (campaign_id, organization_id, destination_phone, result_status, error_detail)
      VALUES (1, 1, '56911111111', 'accepted', '{"savedContent":"Oferta $8000"}');`);
    await assert.rejects(save([omit], { ...settings, channelId: 14 }), /Sin conexión/);
    assert.deepEqual((await pendingMessages(pool, 1, 1)).map(row => row.id), ['2', '3']);
    assert.equal(await save([omit], settings), 0);
    assert.deepEqual(senderChecks, [[1, 'evolution', 14], [1, 'evolution', 13]]);
    await assert.rejects(save([], settings), /otra ventana/);

    const { rows: [modified] } = await db.query('SELECT * FROM broadcast_campaigns');
    assert.equal(modified.sending_channel_id, 13);
    assert.equal(modified.template_name, 'Combos del domingo');
    assert.equal(new Date(modified.scheduled_for).toISOString(), settings.scheduledFor);
    assert.equal(modified.status, 'interrupted');
    assert.equal(modified.pacing_settings.approval.fingerprint, 'original');
    assert.equal(modified.pacing_settings.batchPauseSeconds, 0);
    assert.equal(modified.pacing_settings.instruction, settings.instruction);
    assert.equal(modified.pacing_settings.includeActiveOrders, false);
    const { rows: jobs } = await db.query('SELECT item, state, result FROM broadcast_jobs ORDER BY id');
    assert.deepEqual(jobs[0].item.campaignOfferIds, [80]);
    assert.equal(jobs[1].item.campaignOfferIds, undefined);
    assert.equal(jobs[1].item.offers.length, 2);
    assert.equal(jobs[2].state, 'done');
    assert.equal(jobs[2].result.skipped, true);
    const { rows: audit } = await db.query('SELECT result_status, error_detail FROM broadcast_campaign_recipients ORDER BY destination_phone');
    assert.deepEqual(audit, [{ result_status: 'accepted', error_detail: { channelId: 12, savedContent: 'Oferta $8000' } },
      { result_status: 'skipped', error_detail: null }]);
  } finally { await db.close(); }
});
