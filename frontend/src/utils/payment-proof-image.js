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

  const blob = await response.blob();
  if (!authSession.isCurrent(token)) throw new Error('La sesión cambió');
  if (!['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf'].includes(blob.type)) {
    throw new Error('El formato del comprobante no es compatible');
  }
  return blob;
}
