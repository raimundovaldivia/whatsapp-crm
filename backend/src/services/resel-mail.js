const { Webhook } = require('svix');
const { convert } = require('html-to-text');

const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const isMailId = (value) => typeof value === 'string' && uuidPattern.test(value);
const cleanAddress = (value) => String(value || '').trim().toLowerCase();
const emailAddress = (value) => {
  const input = String(value || '').trim();
  const address = input.match(/<([^<>]+)>$/)?.[1] || input;
  return /^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/.test(address) ? address : null;
};

function mailboxConfig(env = process.env) {
  return {
    address: cleanAddress(env.RESEL_MAIL_ADDRESS),
    owner: cleanAddress(env.RESEL_MAIL_OWNER_EMAIL),
    aliases: [...new Set((env.RESEL_MAIL_ALIASES || '').split(',').map(cleanAddress).filter(emailAddress))],
    testRecipient: cleanAddress(env.RESEL_MAIL_TEST_RECIPIENT),
    orgSlug: env.RESEL_MAIL_ORG_SLUG?.trim(),
    key: env.RESEL_MAIL_RESEND_KEY,
    secret: env.RESEL_MAIL_WEBHOOK_SECRET,
    allowSending: env.RESEL_MAIL_SEND_ENABLED === '1',
  };
}

function verifyWebhook(rawBody, headers, secret) {
  if (!Buffer.isBuffer(rawBody)) throw new Error('Missing raw body');
  const payload = rawBody.toString('utf8');
  new Webhook(secret).verify(payload, headers);
  return JSON.parse(payload);
}

function receivingAddresses(email) {
  const recipients = Array.isArray(email.received_for) && email.received_for.length
    ? email.received_for
    : [...(email.to || []), ...(email.cc || []), ...(email.bcc || [])];
  return recipients.map((value) => cleanAddress(emailAddress(value)));
}

function normalizeReceivedEmail(email, address, testRecipient, aliases = []) {
  const recipients = receivingAddresses(email);
  const matchedAddress = [address, ...aliases].find((candidate) => candidate && recipients.includes(candidate));
  if (!matchedAddress && (!testRecipient || !recipients.includes(testRecipient))) return null;
  const attachments = (email.attachments || []).filter((file) => isMailId(file.id)).map((file) => ({
    id: file.id,
    filename: String(file.filename || 'Adjunto').slice(0, 250),
  }));
  const plainText = email.text?.trim() || convert(String(email.html || '').slice(0, 750000), {
    wordwrap: false,
    selectors: [
      { selector: 'img', format: 'skip' },
    ],
  });
  const date = new Date(email.created_at);
  const messageId = /^<[^\s<>]+>$/.test(email.message_id || '') ? email.message_id : null;
  return {
    mailboxRecipient: matchedAddress || address,
    sender: String(email.from || '').slice(0, 500),
    replyTo: emailAddress(email.reply_to?.[0]) || emailAddress(email.from),
    messageId,
    subject: String(email.subject || '').slice(0, 998),
    body: plainText.slice(0, 250000),
    attachments,
    receivedAt: Number.isNaN(date.getTime()) ? new Date() : date,
  };
}

async function resendRequest(key, path, { payload, idempotencyKey } = {}) {
  const headers = { Authorization: `Bearer ${key}` };
  if (payload) headers['Content-Type'] = 'application/json';
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const response = await fetch(`https://api.resend.com${path}`, {
    method: payload ? 'POST' : 'GET',
    headers,
    body: payload ? JSON.stringify(payload) : undefined,
    signal: AbortSignal.timeout(9000),
  });
  if (!response.ok) throw new Error(`Resend HTTP ${response.status}`);
  return response.json();
}

module.exports = { emailAddress, mailboxConfig, isMailId, verifyWebhook, normalizeReceivedEmail, resendRequest };
