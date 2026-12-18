import { useEffect, useRef, useState } from 'react';
import { conversationsAPI } from '../utils/api.js';

export default function WhatsAppProfilePicture({ conversation, initials }) {
  const anchor = useRef(null);
  const [picture, setPicture] = useState(null);
  const { id, organization_id, whatsapp_channel_id, whatsapp_provider, source_channel } = conversation;
  const canLoad = id && source_channel === 'whatsapp' && whatsapp_provider === 'evolution';
  const identity = JSON.stringify([organization_id, id, whatsapp_channel_id, conversation.phone_number]);

  useEffect(() => {
    if (!canLoad) return;
    const controller = new AbortController();
    const load = () => {
      conversationsAPI.getProfilePicture(id, { signal: controller.signal })
        .then(url => {
          if (url && !controller.signal.aborted) setPicture({ identity, url });
        })
        .catch(() => {});
    };

    let observer;
    if (typeof IntersectionObserver === 'function') {
      observer = new IntersectionObserver(entries => {
        if (!entries.some(entry => entry.isIntersecting)) return;
        observer.disconnect();
        load();
      });
      observer.observe(anchor.current);
    } else {
      load();
    }

    return () => {
      observer?.disconnect();
      controller.abort();
    };
  }, [canLoad, id, identity]);

  const visiblePicture = canLoad && picture?.identity === identity ? picture : null;
  return (
    <>
      <span ref={anchor}>{initials}</span>
      {visiblePicture && (
        <img
          src={visiblePicture.url}
          alt=""
          referrerPolicy="no-referrer"
          onError={() => setPicture(current => current === visiblePicture ? null : current)}
          style={{
            position: 'absolute', inset: 0, width: '100%', height: '100%',
            borderRadius: '50%', objectFit: 'cover', pointerEvents: 'none',
          }}
        />
      )}
    </>
  );
}
