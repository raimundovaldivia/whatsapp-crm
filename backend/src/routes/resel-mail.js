const { createHash } = require('node:crypto');
const express = require('express');
const { getPool, getOrgById } = require('../db/database');
const { requireAuth, requireRole } = require('../middleware/auth');
const { emailAddress, mailboxConfig, isMailId, verifyWebhook, normalizeReceivedEmail, resendRequest } = require('../services/resel-mail');

const api = express.Router();
const webhook = express.Router();

const run = (handler) => async (req, res, next) => {
  try {
    await handler(req, res, next);
  } catch (error) {
    // Provider errors may include message content. Keep private inbox data out of logs.
    console.error('[Resel Mail] Request failed', error.code || error.name);
    res.status(503).json({ error: 'No se pudo completar la operación de correo. Intenta de nuevo.' });
  }
};

api.use(requireAuth, requireRole('owner', 'admin'), run(async (req, res, next) => {
  const config = mailboxConfig();
  const org = config.orgSlug && req.userEmail?.trim().toLowerCase() === config.owner
    ? await getOrgById(req.orgId)
    : null;
  if (!config.address || !org || org.slug !== config.orgSlug) {
    return res.status(403).json({ error: 'Sin acceso a esta bandeja' });
  }
  req.mailbox = config;
  res.set('Cache-Control', 'private, no-store');
  next();
}));

api.get('/status', (req, res) => {
  const { address, aliases, key, secret, allowSending } = req.mailbox;
  res.json({ address, aliases, connected: Boolean(key && secret), canReply: Boolean(key && allowSending) });
});

api.get('/messages', run(async (req, res) => {
  const page = Math.max(0, Math.min(10000, Number.parseInt(req.query.page, 10) || 0));
  const term = String(req.query.q || '').trim().slice(0, 150);
  const unreadOnly = req.query.unread === '1';
  const pool = getPool();
  const results = await Promise.all([
    pool.query(
      `SELECT provider_id AS id, sender, recipient, subject, received_at, read_at
       FROM resel_mail_messages
       WHERE organization_id = $1 AND mailbox = $2
         AND ($3 = '' OR strpos(lower(subject), lower($3)) > 0 OR strpos(lower(sender), lower($3)) > 0)
         AND (NOT $4::boolean OR read_at IS NULL)
       ORDER BY received_at DESC, provider_id DESC LIMIT 41 OFFSET $5`,
      [req.orgId, req.mailbox.address, term, unreadOnly, page * 40]
    ),
    pool.query(
      'SELECT count(*)::int AS total FROM resel_mail_messages WHERE organization_id = $1 AND mailbox = $2 AND read_at IS NULL',
      [req.orgId, req.mailbox.address]
    ),
  ]);
  const [messages, unread] = results;
  res.json({ messages: messages.rows.slice(0, 40), hasMore: messages.rows.length > 40, unread: unread.rows[0].total });
}));

async function findMessage(req) {
  if (!isMailId(req.params.id)) return null;
  const { rows } = await getPool().query(
    'SELECT * FROM resel_mail_messages WHERE organization_id = $1 AND mailbox = $2 AND provider_id = $3',
    [req.orgId, req.mailbox.address, req.params.id]
  );
  return rows[0] || null;
}

api.get('/messages/:id', run(async (req, res) => {
  const message = await findMessage(req);
  if (!message) return res.sendStatus(404);
  const { rows } = await getPool().query(
    `SELECT request_id, body, sent_at, sender FROM resel_mail_replies
     WHERE organization_id = $1 AND parent_id = $2 AND sent_at IS NOT NULL ORDER BY sent_at`,
    [req.orgId, message.provider_id]
  );
  const { sender, reply_to, recipient, subject, body, attachments, received_at, read_at } = message;
  res.json({ id: message.provider_id, sender, reply_to, recipient, subject, body, attachments, received_at, read_at, replies: rows });
}));

api.patch('/messages/:id/read', run(async (req, res) => {
  if (!isMailId(req.params.id)) return res.sendStatus(404);
  if (typeof req.body?.read !== 'boolean') return res.sendStatus(400);
  const { rowCount } = await getPool().query(
    `UPDATE resel_mail_messages SET read_at = CASE WHEN $4 THEN COALESCE(read_at, NOW()) ELSE NULL END
     WHERE organization_id = $1 AND mailbox = $2 AND provider_id = $3`,
    [req.orgId, req.mailbox.address, req.params.id, req.body.read]
  );
  res.sendStatus(rowCount ? 204 : 404);
}));

api.get('/messages/:id/attachments/:attachmentId', run(async (req, res) => {
  const message = await findMessage(req);
  if (!message?.attachments.some((file) => file.id === req.params.attachmentId)) return res.sendStatus(404);
  const attachment = await resendRequest(req.mailbox.key,
    `/emails/receiving/${message.provider_id}/attachments/${req.params.attachmentId}`);
  if (new URL(attachment.download_url).protocol !== 'https:') throw new Error('Invalid attachment URL');
  res.json({ url: attachment.download_url });
}));

api.post('/messages/:id/replies', run(async (req, res) => {
  if (!req.mailbox.key || !req.mailbox.allowSending) return res.sendStatus(403);
  const message = await findMessage(req);
  if (!message) return res.sendStatus(404);
  const { requestId } = req.body || {};
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!message.reply_to || !text || text.length > 20000 || !isMailId(requestId)) return res.sendStatus(400);
  const pool = getPool();
  await pool.query(
    `INSERT INTO resel_mail_replies (organization_id, request_id, parent_id, body)
     VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
    [req.orgId, requestId, message.provider_id, text]
  );
  const { rows: [stored] } = await pool.query(
    `SELECT parent_id, body, sent_at, request_id, created_at FROM resel_mail_replies
     WHERE organization_id = $1 AND request_id = $2`, [req.orgId, requestId]
  );
  if (stored.parent_id !== message.provider_id || stored.body !== text) return res.sendStatus(409);
  if (stored.sent_at) return res.json({ request_id: requestId, body: text, sent_at: stored.sent_at });
  if (Date.now() - new Date(stored.created_at).getTime() > 23 * 60 * 60 * 1000) {
    return res.status(409).json({ error: 'La ventana de reintento venció. Verifica el envío antes de volver a responder.' });
  }
  const from = [req.mailbox.address, ...req.mailbox.aliases].includes(message.recipient)
    ? message.recipient
    : req.mailbox.address;
  const subject = /^re:/i.test(message.subject) ? message.subject : `Re: ${message.subject}`;
  const sent = await resendRequest(req.mailbox.key, '/emails', {
    idempotencyKey: `resel-mail/${req.orgId}/${requestId}`,
    payload: {
      from,
      to: [message.reply_to],
      subject: subject.replace(/[\r\n]/g, ' ').slice(0, 998),
      text,
      ...(message.message_id ? { headers: { 'In-Reply-To': message.message_id, References: message.message_id } } : {}),
    },
  });
  if (!isMailId(sent.id)) throw new Error('Invalid provider reply');
  const { rows: [saved] } = await pool.query(
    `UPDATE resel_mail_replies SET provider_id = $3, sent_at = COALESCE(sent_at, NOW()), sender = $4
     WHERE organization_id = $1 AND request_id = $2 RETURNING request_id, body, sent_at, sender`,
    [req.orgId, requestId, sent.id, from]
  );
  res.json(saved);
}));

function recipients(value) {
  if (!Array.isArray(value) || value.length > 50) return null;
  const addresses = value.map((entry) => typeof entry === 'string' && entry.length <= 254
    && !/[\r\n]/.test(entry) && emailAddress(entry)?.toLowerCase());
  return addresses.every(Boolean) ? [...new Set(addresses)] : null;
}

function outgoingAttachments(value) {
  if (!Array.isArray(value) || value.length > 10) return null;
  let size = 0;
  for (const file of value) {
    if (typeof file?.filename !== 'string' || !file.filename.trim() || file.filename.length > 250
      || /[\r\n/\\]/.test(file.filename) || typeof file.content !== 'string'
      || !file.content || file.content.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(file.content)) return null;
    size += Buffer.byteLength(file.content, 'base64');
  }
  return size <= 6 * 1024 * 1024
    ? value.map(({ filename, content }) => ({ filename, content }))
    : null;
}

api.get('/sent', run(async (req, res) => {
  const page = Math.max(0, Math.min(10000, Number.parseInt(req.query.page, 10) || 0));
  const { rows } = await getPool().query(
    `SELECT * FROM (
       SELECT request_id AS id, sender, recipients, cc, bcc, subject, body, filenames, sent_at
       FROM resel_mail_sent WHERE organization_id = $1 AND mailbox = $2 AND sent_at IS NOT NULL
       UNION ALL
       SELECT r.request_id, COALESCE(r.sender, m.mailbox), ARRAY[m.reply_to], ARRAY[]::text[],
         ARRAY[]::text[], CASE WHEN m.subject ~* '^re:' THEN m.subject ELSE 'Re: ' || m.subject END,
         r.body, ARRAY[]::text[], r.sent_at
       FROM resel_mail_replies r JOIN resel_mail_messages m
         ON m.organization_id = r.organization_id AND m.provider_id = r.parent_id
       WHERE r.organization_id = $1 AND m.mailbox = $2 AND r.sent_at IS NOT NULL
     ) sent ORDER BY sent_at DESC, id DESC LIMIT 41 OFFSET $3`,
    [req.orgId, req.mailbox.address, page * 40]
  );
  res.json({ messages: rows.slice(0, 40), hasMore: rows.length > 40 });
}));

api.post('/sent', run(async (req, res) => {
  const { address, aliases, key, allowSending } = req.mailbox;
  if (!key || !allowSending) return res.sendStatus(403);
  const { requestId, from } = req.body || {};
  const subject = typeof req.body?.subject === 'string' ? req.body.subject.trim() : '';
  const body = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  const to = recipients(req.body?.to);
  const cc = recipients(req.body?.cc ?? []);
  const bcc = recipients(req.body?.bcc ?? []);
  const attachments = outgoingAttachments(req.body?.attachments ?? []);
  if (!isMailId(requestId) || ![address, ...aliases].includes(from) || !to?.length
    || !cc || !bcc || to.length + cc.length + bcc.length > 50 || !subject || subject.length > 250
    || /[\r\n]/.test(subject) || !attachments || body.length > 20000 || (!body && !attachments.length)) {
    return res.status(400).json({ error: 'Revisa las direcciones, el asunto y los adjuntos. El límite es de 6 MB por correo.' });
  }
  const payload = { from, to, cc, bcc, subject, text: body, attachments };
  const fingerprint = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const pool = getPool();
  await pool.query(
    `INSERT INTO resel_mail_sent
       (organization_id, request_id, mailbox, sender, recipients, cc, bcc, subject, body, filenames, fingerprint)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
    [req.orgId, requestId, address, from, to, cc, bcc, subject, body, attachments.map((file) => file.filename), fingerprint]
  );
  const { rows: [stored] } = await pool.query(
    'SELECT fingerprint, sent_at, created_at FROM resel_mail_sent WHERE organization_id = $1 AND request_id = $2',
    [req.orgId, requestId]
  );
  if (stored.fingerprint !== fingerprint) return res.sendStatus(409);
  if (stored.sent_at) return res.json({ id: requestId, sent_at: stored.sent_at });
  if (Date.now() - new Date(stored.created_at).getTime() > 23 * 60 * 60 * 1000) {
    return res.status(409).json({ error: 'La ventana de reintento venció. Verifica el envío antes de volver a enviar.' });
  }
  const sent = await resendRequest(key, '/emails', {
    idempotencyKey: `resel-compose/${req.orgId}/${requestId}`,
    payload,
  });
  if (!isMailId(sent.id)) throw new Error('Invalid provider message');
  const { rows: [saved] } = await pool.query(
    `UPDATE resel_mail_sent SET provider_id = $3, sent_at = COALESCE(sent_at, NOW())
     WHERE organization_id = $1 AND request_id = $2 RETURNING request_id AS id, sent_at`,
    [req.orgId, requestId, sent.id]
  );
  res.json(saved);
}));

webhook.post('/', run(async (req, res) => {
  const config = mailboxConfig();
  if (!config.address || !config.orgSlug || !config.key || !config.secret) return res.sendStatus(503);
  let event;
  try {
    event = verifyWebhook(req.rawBody, req.headers, config.secret);
  } catch {
    return res.sendStatus(401);
  }
  if (event.type !== 'email.received') return res.sendStatus(204);
  const id = event.data?.email_id;
  if (!isMailId(id)) return res.sendStatus(400);
  const pool = getPool();
  const { rows: [org] } = await pool.query('SELECT id FROM organizations WHERE slug = $1', [config.orgSlug]);
  if (!org) return res.sendStatus(503);
  const { rowCount: exists } = await pool.query(
    'SELECT 1 FROM resel_mail_messages WHERE organization_id = $1 AND provider_id = $2', [org.id, id]
  );
  if (exists) return res.sendStatus(204);
  const email = normalizeReceivedEmail(await resendRequest(config.key, `/emails/receiving/${id}`), config.address, config.testRecipient, config.aliases);
  if (!email) return res.sendStatus(204);
  await pool.query(
    `INSERT INTO resel_mail_messages
       (organization_id, provider_id, mailbox, sender, reply_to, message_id, subject, body, attachments, received_at, recipient)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
    [org.id, id, config.address, email.sender, email.replyTo, email.messageId, email.subject,
      email.body, JSON.stringify(email.attachments), email.receivedAt, email.mailboxRecipient]
  );
  res.sendStatus(204);
}));

module.exports = { api, webhook };
