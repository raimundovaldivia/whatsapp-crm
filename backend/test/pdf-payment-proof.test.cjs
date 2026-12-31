const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readPdfPaymentProof, isPdfAttachment, renderPaymentProofPage } = require('../src/services/pdf-payment-proof');

function fixture(stream) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let result = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => {
    const offset = result.length;
    result += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = result.length;
  result += `xref\n0 6\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10,'0')} 00000 n \n`).join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(result);
}

const details = ['Empresa de prueba', '76.123.456-7', 'Banco de prueba', 'Cuenta corriente', '123456789', 'test@example.com'].join('\n');
const fields = { is_payment_proof: true, amount: 17597, currency: 'CLP', date: '2026-12-30',
  bank: 'Banco emisor', reference: '00123456', confidence: 'high', recipient_rut: '76123456-7' };
const reply = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

test('text PDF extracts data, preserves operation zeros and validates the destination', async () => {
  const data = fixture(`BT /F1 10 Tf 20 250 Td (Monto de la transferencia 17597. ${'Datos de prueba. '.repeat(26)}) Tj ET`);
  const proof = await readPdfPaymentProof(data, details, async request => {
    assert.ok(request.messages[0].content.some(block => block.text?.includes('Monto de la transferencia 17597')));
    return reply(fields);
  });
  assert.equal(proof.amount, 17597);
  assert.equal(proof.reference, '00123456');
  assert.equal(proof.recipientMatches, true);
  assert.equal((await readPdfPaymentProof(data, details, async () => reply({ ...fields, recipient_rut:'76100000-2' }))).recipientMatches, false);
  assert.equal((await readPdfPaymentProof(data, details, async () => reply({ ...fields, currency:'USD' }))).amount, null);
  assert.equal(await readPdfPaymentProof(data, details, async () => reply({ is_payment_proof: false })), null);
});

test('PDF without a text layer is rasterized for the vision model', async () => {
  const data = fixture('q 0 0 0 rg 20 20 25 25 re f Q');
  const proof = await readPdfPaymentProof(data, details, async request => {
    const page = request.messages[0].content.find(block => block.type === 'image');
    assert.equal(page?.source.media_type, 'image/png');
    assert.equal(Buffer.from(page.source.data, 'base64').subarray(1, 4).toString(), 'PNG');
    return reply(fields);
  });
  assert.equal(proof.amount, 17597);
});

test('renamed attachments must still have a real PDF signature', async () => {
  assert.equal(isPdfAttachment({ type: 'document', fileName: 'Voucher.PDF' }), true);
  assert.equal(isPdfAttachment({ type: 'document', mimeType: 'application/pdf; charset=binary' }), true);
  assert.equal(isPdfAttachment({ type: 'document', fileName: 'archivo.xlsx' }), false);
  assert.equal(await readPdfPaymentProof(Buffer.from('texto'), details, assert.fail), null);
});

test('the preview renders a text PDF as PNG independently of the browser viewer', async () => {
  const data = fixture('BT /F1 12 Tf 20 220 Td (Comprobante de prueba) Tj ET');
  const result = await renderPaymentProofPage(data, 1);
  assert.equal(result.page, 1);
  assert.equal(result.pages, 1);
  assert.deepEqual(Buffer.from(result.png, 'base64').subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  assert.equal(await renderPaymentProofPage(data, 2), null);
  assert.equal(await renderPaymentProofPage(Buffer.from('not a PDF'), 1), null);
});

test('PDF preview only renders an accessible proof and leaves the original download route intact', async () => {
  const { load, handler, response, noop } = require('./helpers.cjs');
  const data = fixture('BT /F1 12 Tf 20 220 Td (Comprobante de prueba) Tj ET');
  let reads = 0;
  const route = load('src/routes/payment-proofs.js', {
    '../middleware/auth': { requireAuth: noop, requireRole: () => noop },
    '../db/database': {
      getPaymentProofs: async orgId => orgId === 1 ? [{ id: 7, media_id: 'resel-pdf:7' }] : [],
      getWhatsappConfig: async () => null,
    },
    '../services/payment-proof-media': { getPaymentProofMedia: async () => {
      reads += 1;
      return { data, contentType: 'application/pdf' };
    } },
    '../services/pdf-payment-proof': { renderPaymentProofPage },
  });
  const get = handler(route, 'get', '/7/image');
  const request = async (orgId, query) => {
    const res = response();
    res.setHeader = () => {};
    res.attachment = () => {};
    await get({ orgId, params: { id: '7' }, query }, res);
    return res;
  };
  assert.equal((await request(2, { previewPage: '1' })).code, 404);
  assert.equal((await request(1, { previewPage: '-1' })).code, 400);
  assert.equal(reads, 0);
  assert.equal((await request(1, { previewPage: '1' })).body.pages, 1);
  assert.equal((await request(1, { previewPage: '2' })).code, 422);
  assert.deepEqual((await request(1, {})).body, data);
});

test('Evolution sends an inbound PDF to payment-proof handling with the scoped media reference', async () => {
  const { load, handler, response } = require('./helpers.cjs');
  const evolution = require('../src/services/evolution-whatsapp');
  const channel = { id: 9, provider: 'evolution', webhook_token: 'token' };
  const routed = [];
  const route = load('src/routes/evolution-webhook.js', {
    '../db/database': { getOrgById: async () => ({ id: 1 }), getWhatsappChannel: async () => channel },
    '../services/evolution-whatsapp': evolution,
    '../services/webhook-inbox': { durableWebhook: (_provider, callback) => callback },
    '../services/pdf-payment-proof': { isPdfAttachment },
    './kapso-webhook': { handlePaymentProof: async (...args) => routed.push(args) },
  });
  await handler(route, 'post', '/1/9/token')({ params: { orgId: '1', channelId: '9' },
    body: { event: 'MESSAGES_UPSERT', data: {
      key: { id: 'PDF1', remoteJid: '56911112222@s.whatsapp.net', fromMe: false },
      message: { documentMessage: { mimetype: 'application/pdf', fileName: 'voucher.pdf' } },
    } },
  }, response());
  assert.equal(routed.length, 1);
  assert.equal(routed[0][0].id, 1);
  assert.equal(routed[0][2].type, 'document');
  assert.equal(routed[0][2].fileName, 'voucher.pdf');
  assert.match(routed[0][2].mediaId, /^evolution:9:/);
});
