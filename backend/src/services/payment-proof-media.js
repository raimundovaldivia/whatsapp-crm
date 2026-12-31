const kapsoService = require('./kapso-whatsapp');
const mediaCache = require('./media-cache');

/**
 * Obtiene los bytes de un comprobante. Kapso puede entregar una URL directa
 * firmada o un media ID; ambos formatos existen en registros reales.
 */
async function getPaymentProofMedia(orgId, mediaRef, whatsappConfig) {
  const ref = String(mediaRef || '').trim();
  if (!ref) throw new Error('El comprobante no tiene imagen asociada');
  const pdf = /^resel-pdf:(\d+)$/.exec(ref);
  if (pdf) {
    const blob = await require('../db/database').getMessageMediaBlob(orgId, Number(pdf[1]));
    if (!blob || blob.content_type !== 'application/pdf') throw new Error('No se encontró el PDF original');
    return { data: blob.data, contentType: blob.content_type };
  }
  const cacheKey = `${orgId}:${ref}`;
  const cached = mediaCache.get(cacheKey);
  if (cached) return cached;

  if (ref.startsWith('evolution:')) {
    const media = await require('./evolution-whatsapp').downloadMediaReference(orgId, ref);
    mediaCache.set(cacheKey, media.data, media.contentType);
    return media;
  }

  const service = whatsappConfig?.provider === 'meta' ? require('./whatsapp') : kapsoService;
  const mediaUrl = ref.startsWith('https://')
    ? ref
    : (await service.getMediaUrl(ref, whatsappConfig)).url;
  if (!mediaUrl) throw new Error('Kapso no entregó una URL para la imagen');
  const media = await service.downloadMedia(mediaUrl, whatsappConfig);
  mediaCache.set(cacheKey, media.data, media.contentType);
  return media;
}

module.exports = { getPaymentProofMedia };
