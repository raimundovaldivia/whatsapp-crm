import { useEffect, useState } from 'react';
import { conversationsAPI } from '../utils/api.js';

export default function OrderChatImage({ message }) {
  const { media_id: mediaId, content } = message;
  const [src, setSrc] = useState('');
  const [failed, setFailed] = useState(false);
  const caption = /^(?:📷|📸)?\s*\[(?:Imagen|Comprobante de pago)\]$/i.test(content?.trim())
    ? '' : content;

  useEffect(() => {
    if (!mediaId) return;
    const controller = new AbortController();
    let objectUrl;

    conversationsAPI.getMedia(mediaId, { signal: controller.signal }).then(blob => {
      if (controller.signal.aborted) return;
      if (!/^image\/(?:jpeg|png|webp|gif|avif|bmp|heic|heif)$/i.test(blob.type)) {
        setFailed(true);
        return;
      }
      objectUrl = URL.createObjectURL(blob);
      setSrc(objectUrl);
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });

    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [mediaId]);

  return (
    <>
      {!mediaId || failed ? <span>Imagen no disponible</span> : src ? (
        <a href={src} target="_blank" rel="noopener noreferrer" aria-label="Abrir imagen en tamaño completo">
          <img src={src} alt="Imagen adjunta del chat" onError={() => setFailed(true)}
            style={{ display: 'block', width: '240px', maxWidth: '100%', height: '160px', objectFit: 'contain', borderRadius: '6px' }} />
        </a>
      ) : <div role="status" style={{ width: '240px', maxWidth: '100%', minHeight: '160px' }}>Cargando imagen…</div>}
      {caption && <div>{caption}</div>}
    </>
  );
}
