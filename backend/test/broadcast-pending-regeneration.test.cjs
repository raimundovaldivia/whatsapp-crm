const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { pendingMessages, regeneratePendingMessages } = require('../src/services/broadcast-pending-edit');

test('redrafts only pending campaign recipients with their effective offers and makes no writes', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE broadcast_campaigns (
        id INT PRIMARY KEY, organization_id INT, test_mode BOOLEAN, status TEXT,
        server_managed BOOLEAN, sending_provider TEXT, pacing_settings JSONB, sending_channel_id INT,
        template_name TEXT, scheduled_for TIMESTAMPTZ
      );
      CREATE TABLE broadcast_jobs (id BIGINT PRIMARY KEY, campaign_id INT,
        organization_id INT, position INT, item JSONB, state TEXT);
      INSERT INTO broadcast_campaigns (id, organization_id, test_mode, status, server_managed, sending_provider, pacing_settings)
      VALUES (1,1,FALSE,'interrupted',TRUE,'evolution','{"generationMode":"instruction"}');
      INSERT INTO broadcast_jobs VALUES
        (1,1,1,1,'{"phone":"56911111111","message":"Enviado"}','done'),
        (2,1,1,2,'{"phone":"56922222222","message":"Salida anterior","offers":[{"product_id":"1","offer_price":8000}]}','pending'),
        (3,1,1,3,'{"phone":"56933333333","message":"Salida anterior","offers":[{"product_id":"1","offer_price":8000}]}','pending');
    `);
    const pending = await pendingMessages(db, 1, 1);
    const [first, second] = pending;
    const calls = [];
    const options = { pool: db, orgId: 1, campaignId: 1, instruction: 'Ofrece las bandejas con el nuevo precio.',
      generate: async (orgId, body) => {
        calls.push({ orgId, body });
        if (body.phones.includes(second.phone)) return { drafts: [
          { phone: second.phone, decision: 'skip', reason: 'El cliente pidió la baja.' },
        ] };
        return { drafts: [{ phone: first.phone, decision: 'draft', message: 'Bandeja a $9000.',
          offers: [{ fields: body.campaignOffers[0] }] }] };
      },
    };
    const targets = [
      { id: first.id, version: first.version, offers: [{ product_id: '1', offer_price: 9000 }] },
      { id: second.id, version: second.version },
    ];
    await assert.rejects(regeneratePendingMessages({ ...options, targets: [{ ...targets[0], id: '1' }] }), { status: 409 });
    assert.equal(calls.length, 0);
    const regenerated = await regeneratePendingMessages({ ...options, targets });
    assert.deepEqual(regenerated, [
      { id: '2', decision: 'draft', message: 'Bandeja a $9000.' },
      { id: '3', decision: 'skip', reason: 'El cliente pidió la baja.' },
    ]);
    assert.deepEqual(calls.map(({ body }) => [body.phones[0], body.campaignOffers[0].offer_price]), [
      [first.phone, 9000], [second.phone, 8000],
    ]);
    assert.deepEqual(await pendingMessages(db, 1, 1), pending);
  } finally { await db.close(); }
});

