import { paymentProofsAPI } from './api.js';
import { authSession } from './browser-session.js';

export async function fetchPaymentProofImage(proofId) {
  const token = authSession.getToken();
  const response = await fetch(paymentProofsAPI.imageUrl(proofId), {
    headers: { Authorization: `Bearer ${token}` },
  });

  if (!response.ok) {
    const payload = await response.json().catch(() => null);
    throw new Error(payload?.error || 'No se pudo cargar el comprobante');
  }

  let blob = await response.blob();
  const mime = blob.type.split(';')[0].trim().toLowerCase();
  if (['', 'application/octet-stream', 'binary/octet-stream', 'application/pdf'].includes(mime)) {
    const hasPdfSignature = await blob.slice(0, 5).text() === '%PDF-';
    if (!hasPdfSignature && mime === 'application/pdf') throw new Error('El PDF del comprobante no es válido');
    if (hasPdfSignature && blob.type !== 'application/pdf') blob = blob.slice(0, blob.size, 'application/pdf');
  }
  if (!authSession.isCurrent(token)) throw new Error('La sesión cambió');
  if (!['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf'].includes(blob.type)) {
    throw new Error('El formato del comprobante no es compatible');
  }
  return blob;
}

export async function fetchPaymentProofPage(proofId, page, signal) {
  const token = authSession.getToken();
  const response = await fetch(`${paymentProofsAPI.imageUrl(proofId)}?previewPage=${encodeURIComponent(page)}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal,
  });
  if (!response.ok) throw new Error('No se pudo generar la vista previa del comprobante');
  const preview = await response.json();
  if (!authSession.isCurrent(token)) throw new Error('La sesión cambió');
  if (preview.page !== page || !Number.isInteger(preview.pages) || preview.pages < page || !preview.png) {
    throw new Error('La vista previa del comprobante está incompleta');
  }
  return preview;
}
