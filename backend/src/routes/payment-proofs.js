/**
 * payment-proofs.js — Comprobantes de pago recibidos por WhatsApp
 *
 * GET    /api/payment-proofs           → Lista comprobantes (filtrar por ?status=pending|verified|rejected)
 * GET    /api/payment-proofs/:id/image → Proxy de imagen desde WhatsApp API
 * PATCH  /api/payment-proofs/:id       → Marcar como verificado o rechazado
 */

const express       = require('express');
const router        = express.Router();
const db            = require('../db/database');
const { analyzePaymentProof } = require('../services/analyzePaymentProof');
const { getPaymentProofMedia } = require('../services/payment-proof-media');
const paymentAccounts = require('../services/payment-accounts');
const { recordCreditRefund, getRefundReceipt } = require('../services/payment-account-refunds');
const chatProofs = require('../services/chat-payment-proofs');
const { recordInstallment } = require('../services/order-installments');
const { requireAuth, requireRole } = require('../middleware/auth');

router.use(requireAuth);

// ── GET /api/payment-proofs ──────────────────────────────────────────
router.get('/', async (req, res) => {
  try {
    const proofs = await db.getPaymentProofs(req.orgId, req.query.status || null);
    res.json({ proofs });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Vista principal de Pagos: cuenta corriente mensual por cliente/empresa.
router.get('/accounts', async (req, res) => {
  try {
    const includeDeliveryRoutes = ['owner', 'admin', 'supervisor', 'coordinador'].includes(req.role);
    const canEditPayments = req.role !== 'coordinador' && includeDeliveryRoutes;
    res.json({ success: true, ...(await paymentAccounts.getAccounts(req.orgId, req.query.month, {
      includeDeliveryRoutes, canEditPayments, paymentHistoryViewer: canEditPayments ? req.userId : null,
    })) });
  } catch (err) {
    res.status(err.status || 500).json({ success: false, error: err.message });
  }
});

const canReviewProofs = requireRole('owner', 'admin', 'supervisor');

router.get('/accounts/installments/receivers', canReviewProofs, async (req, res) => {
  try {
    const users = await db.listOrgUsers(req.orgId);
    res.json({ receivers: users.map(({ id, name, email }) => ({ id, name: name?.trim() || email })) });
  } catch (err) {
    console.error('[Payments/installments/receivers]', err.message);
    res.status(500).json({ error: 'No se pudo cargar quién puede recibir abonos.' });
  }
});

router.post('/accounts/installments', canReviewProofs, async (req, res) => {
  try {
    const result = await recordInstallment(db.getPool(), req.orgId, req.userId, req.body);
    res.json({ success: true, ...result });
  } catch (err) {
    if (!err.status) console.error('[Payments/installments]', err.message);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'No se pudo registrar el abono.' });
  }
});

router.post('/accounts/refunds', canReviewProofs, async (req, res) => {
  try {
    const result = await recordCreditRefund(db.getPool(), req.orgId, req.userId, req.body);
    res.json({ success: true, ...result });
  } catch (err) {
    if (!err.status) console.error('[Payments/refunds]', err.message);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'No se pudo registrar la devolución.' });
  }
});

router.get('/accounts/refunds/:id/receipt', canReviewProofs, async (req, res) => {
  try {
    const receipt = await getRefundReceipt(db.getPool(), req.orgId, req.params.id);
    if (!receipt) return res.status(404).json({ error: 'Comprobante no encontrado.' });
    res.set({
      'Content-Type': receipt.receipt_type,
      'Content-Disposition': 'attachment',
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    }).send(receipt.receipt_data);
  } catch (err) {
    console.error('[Payments/refunds/receipt]', err.message);
    res.status(500).json({ error: 'No se pudo descargar el comprobante.' });
  }
});

// La lectura es opcional: el formulario debe abrir aunque el proveedor tarde o falle.
async function readChatVoucher(orgId, messageId, mediaId) {
  const timeout = AbortSignal.timeout(12000);
  const read = async () => {
    const stored = await db.getMessageMediaBlob(orgId, messageId);
    if (!stored && mediaId.startsWith('resel-history:')) return null;
    const media = stored
      ? { data: stored.data, contentType: stored.content_type }
      : await getPaymentProofMedia(orgId, mediaId, await db.getWhatsappConfig(orgId));
    const mime = media.contentType?.split(';')[0].trim().toLowerCase();
    if (timeout.aborted || !['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(mime)) return null;
    return analyzePaymentProof(media.data, mime);
  };

  return Promise.race([
    read().catch(() => null),
    new Promise(resolve => timeout.addEventListener('abort', () => resolve(null), { once: true })),
  ]);
}

router.get('/chat/:messageId', canReviewProofs, async (req, res) => {
  try {
    const messageId = Number(req.params.messageId);
    if (!Number.isInteger(messageId) || messageId < 1 || messageId > 2147483647) {
      return res.status(400).json({ error: 'Mensaje inválido.' });
    }
    res.set('Cache-Control', 'no-store');
    const context = await chatProofs.getContext(db.getPool(), req.orgId, messageId,
      mediaId => readChatVoucher(req.orgId, messageId, mediaId));
    res.json(context);
  } catch (err) {
    res.status(err.status || 500).json({ error: err.status ? err.message : 'No se pudieron consultar los pedidos.' });
  }
});

router.patch('/chat/:messageId', canReviewProofs, async (req, res) => {
  try {
    const messageId = Number(req.params.messageId);
    if (!Number.isInteger(messageId) || messageId < 1 || messageId > 2147483647) {
      return res.status(400).json({ error: 'Mensaje inválido.' });
    }
    const proof = await chatProofs.updateFromChat(db.getPool(), req.orgId, req.userId, messageId, req.body);
    res.json({ proof });
  } catch (err) {
    if (!err.status) console.error('[Payments/chat-proof]', err.message);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'No se pudo guardar el comprobante.' });
  }
});

router.post('/chat/:messageId/pdf', canReviewProofs, async (req, res) => {
  try {
    const messageId = Number(req.params.messageId);
    if (!Number.isInteger(messageId) || messageId < 1 || messageId > 2147483647) {
      return res.status(400).json({ error: 'Mensaje inválido.' });
    }
    if (!await require('../services/commercial').permitted(req.orgId, 'payments')) {
      return res.status(403).json({ error: 'Pagos no está habilitado.' });
    }
    const proof = await require('../services/pdf-payment-proof').processPdfMessage(req.orgId, messageId);
    if (!proof) return res.status(422).json({ error: 'No se pudo identificar un comprobante de transferencia en el PDF.' });
    res.set('Cache-Control', 'no-store').json({ proof });
  } catch (err) {
    if (!err.status) console.warn('[Payments] No se pudo reprocesar el PDF.');
    res.status(err.status || 502).json({ error: err.status ? err.message : 'No se pudo leer el PDF. Intenta nuevamente.' });
  }
});

router.get('/:id/account-verification', canReviewProofs, async (req, res) => {
  try {
    const proof = await chatProofs.getAccountProofDetails(db.getPool(), req.orgId, Number(req.params.id));
    res.set('Cache-Control', 'no-store');
    res.json({ proof });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.status ? err.message : 'No se pudieron leer los datos del comprobante.' });
  }
});

router.patch('/:id/account-verification', canReviewProofs, async (req, res) => {
  try {
    const proof = await chatProofs.verifyFromAccounts(db.getPool(), req.orgId, req.userId, Number(req.params.id), req.body);
    res.json({ proof });
  } catch (err) {
    if (!err.status) console.error('[Payments/account-proof]', err.message);
    res.status(err.status || 500).json({ error: err.status ? err.message : 'No se pudo guardar el comprobante.' });
  }
});

// ── GET /api/payment-proofs/:id/image ───────────────────────────────
// Descarga y retransmite la imagen desde WhatsApp/Kapso. Los comprobantes
// nuevos guardan la URL directa firmada que llega en el webhook; los antiguos
// pueden guardar un media ID. El proxy debe aceptar ambos formatos.

router.get('/:id/image', async (req, res) => {
  try {
    const previewPage = req.query?.previewPage;
    const pageNumber = Number(previewPage);
    if (previewPage !== undefined && (typeof previewPage !== 'string' || !Number.isSafeInteger(pageNumber) || pageNumber < 1)) {
      return res.status(400).json({ error: 'Página del comprobante inválida.' });
    }
    const proofs = await db.getPaymentProofs(req.orgId);
    const proof  = proofs.find(p => p.id === parseInt(req.params.id));
    if (!proof) return res.status(404).json({ error: 'Comprobante no encontrado' });

    const wc = await db.getWhatsappConfig(req.orgId);
    if (!/^(evolution|resel-pdf):/.test(String(proof.media_id || '')) && (!wc || wc.provider !== 'kapso')) {
      return res.status(400).json({ error: 'Configuración de WhatsApp no disponible' });
    }

    const { data, contentType } = await getPaymentProofMedia(req.orgId, proof.media_id, wc);
    if (previewPage !== undefined) {
      const preview = await require('../services/pdf-payment-proof').renderPaymentProofPage(Buffer.from(data), pageNumber);
      if (!preview) return res.status(422).json({ error: 'No se pudo generar la vista previa de esta página.' });
      res.setHeader('Cache-Control', 'private, no-store');
      return res.json(preview);
    }

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', contentType);
    if (contentType === 'application/pdf') res.attachment('comprobante.pdf');
    res.setHeader('Cache-Control', 'private, max-age=3600'); // caché 1h en el browser
    res.send(Buffer.from(data));
  } catch (err) {
    console.error('[PaymentProofs] Error al obtener imagen:', err.message, '| status:', err.response?.status);
    res.status(404).json({ error: 'La imagen del comprobante no está disponible. Intenta nuevamente o revisa el mensaje original.' });
  }
});

// ── PATCH /api/payment-proofs/:id ───────────────────────────────────
router.patch('/:id', requireRole('owner', 'admin', 'supervisor'), async (req, res) => {
  try {
    const { status, notes } = req.body;
    if (!['verified', 'rejected', 'pending'].includes(status)) {
      return res.status(400).json({ error: 'Estado inválido. Usa: verified, rejected o pending' });
    }
    const proof = await db.updatePaymentProof(parseInt(req.params.id), { status, notes }, req.orgId);
    if (!proof) return res.status(404).json({ error: 'Comprobante no encontrado' });

    res.json({ proof });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

module.exports = router;
