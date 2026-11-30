const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const test = require('node:test');
const { PGlite } = require('@electric-sql/pglite');
const { Webhook } = require('svix');
const { normalizeReceivedEmail, verifyWebhook } = require('../src/services/resel-mail');

test('verifies the unchanged signed payload and rejects a stale replay', () => {
  const secret = `whsec_${Buffer.alloc(32, 42).toString('base64')}`;
  const webhook = new Webhook(secret);
  const payload = '{"type":"email.received", "data":{}}';
  const id = 'msg_resel_sample';
  const now = new Date();
  const makeHeaders = (date) => ({
    'svix-id': id,
    'svix-timestamp': String(Math.floor(date.getTime() / 1000)),
    'svix-signature': webhook.sign(id, date, payload),
  });

  assert.equal(verifyWebhook(Buffer.from(payload), makeHeaders(now), secret).type, 'email.received');
  assert.throws(() => verifyWebhook(Buffer.from(payload.replace(' ', '')), makeHeaders(now), secret));
  assert.throws(() => verifyWebhook(Buffer.from(payload), makeHeaders(new Date(Date.now() - 360000)), secret));
});

test('uses the envelope recipient and displays HTML-only email as plain text', () => {
  const address = 'rai@diezrios.com';
  const email = {
    to: [address], received_for: ['other@diezrios.com'],
    html: '<p>Tu código es <strong>123456</strong></p><img src="https://example.com/pixel"><a href="https://example.com/verify">Verifica</a>',
    from: 'Empresa <contact@example.com>', reply_to: ['Support <support@example.com>'],
    attachments: [{ id: randomUUID(), filename: 'factura.pdf' }, { id: '../oops' }],
  };
  assert.equal(normalizeReceivedEmail(email, address), null);
  const normalized = normalizeReceivedEmail({ ...email, to: [], received_for: [address] }, address);
  assert.match(normalized.body, /Tu código es 123456/);
  assert.match(normalized.body, /https:\/\/example.com\/verify/);
  assert.doesNotMatch(normalized.body, /pixel|<strong>/);
  assert.equal(normalized.replyTo, 'support@example.com');
  assert.equal(normalized.attachments.length, 1);
});

test('mailbox schema can be rerun and keeps replies within their organization', async () => {
  const db = new PGlite();
  try {
    const schema = await readFile(join(__dirname, '../src/db/resel-mailbox.sql'), 'utf8');
    await db.exec('CREATE TABLE organizations (id INTEGER PRIMARY KEY); INSERT INTO organizations VALUES (1),(2)');
    await db.exec(schema);
    await db.exec(schema);
    const id = randomUUID();
    await db.query(
      `INSERT INTO resel_mail_messages (organization_id, provider_id, mailbox, sender, subject, body, received_at)
       VALUES (1, $1, 'rai@diezrios.com', 'sender@example.com', 'Prueba', 'Mensaje', NOW())`, [id]
    );
    const insertReply = (org) => db.query(
      'INSERT INTO resel_mail_replies (organization_id, request_id, parent_id, body) VALUES ($1, $2, $3, $4)',
      [org, randomUUID(), id, 'Respuesta']
    );
    await assert.rejects(insertReply(2), { code: '23503' });
    await insertReply(1);
  } finally {
    await db.close();
  }
});
