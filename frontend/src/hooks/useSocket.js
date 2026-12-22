import { useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import { authSession } from '../utils/browser-session.js';

const BACKEND_URL = import.meta.env.VITE_BACKEND_URL || 'http://localhost:3001';

export function useSocket(orgId, onNewMessage, onAgentModeChanged, onMessageStatus, onOrderCreated, onBotTyping, onPaymentProof, onSync, onMessageReaction, onMessageDeleted) {
  const socketRef = useRef(null);
  const handlersRef = useRef({});
  const [connected, setConnected] = useState(false);

  // Mantener los callbacks al día sin destruir y recrear el socket en cada render.
  handlersRef.current = {
    onNewMessage,
    onAgentModeChanged,
    onMessageStatus,
    onOrderCreated,
    onBotTyping,
    onPaymentProof,
    onSync,
    onMessageReaction,
    onMessageDeleted,
  };

  useEffect(() => {
    if (!orgId) return;
    let token;
    try { token = authSession.getToken(); } catch { return; }
    const deliver = (name, data) => {
      if (authSession.isCurrent(token)) handlersRef.current[name]?.(data);
    };

    const socket = io(BACKEND_URL, {
      // Polling primero permite conectar aun cuando un proxy o una red móvil
      // bloquea momentáneamente WebSocket; luego Socket.IO sube a WebSocket.
      transports: ['polling', 'websocket'],
      upgrade: true,
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 10000,
      randomizationFactor: 0.3,
      timeout: 15000,
      auth: { token },
    });
    socketRef.current = socket;

    socket.on('connect', () => {
      setConnected(true);
      // Recuperar desde la API cualquier mensaje ocurrido durante el corte.
      deliver('onSync');
    });

    socket.on('disconnect', () => setConnected(false));
    socket.on('connect_error', () => setConnected(false));

    // Escuchar eventos con prefijo de org para aislamiento multi-tenant
    socket.on(`new_message_${orgId}`,       data => deliver('onNewMessage', data));
    socket.on(`agent_mode_changed_${orgId}`, data => deliver('onAgentModeChanged', data));
    socket.on(`message_reaction_${orgId}`, data => deliver('onMessageReaction', data));
    socket.on(`message_deleted_${orgId}`, data => deliver('onMessageDeleted', data));
    socket.on(`status_update_${orgId}`,     data => deliver('onMessageStatus', data));
    socket.on(`order_created_${orgId}`,     data => deliver('onOrderCreated', data));
    socket.on(`bot_typing_${orgId}`,        data => deliver('onBotTyping', data));
    socket.on(`payment_proof_${orgId}`,     data => deliver('onPaymentProof', data));

    const reconnectIfNeeded = () => {
      if (!authSession.isCurrent(token)) { socket.disconnect(); return; }
      if (!socket.connected) socket.connect();
    };
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') reconnectIfNeeded();
    };
    window.addEventListener('online', reconnectIfNeeded);
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      window.removeEventListener('online', reconnectIfNeeded);
      document.removeEventListener('visibilitychange', handleVisibility);
      socket.disconnect();
      socketRef.current = null;
      setConnected(false);
    };
  }, [orgId]);

  return { connected };
}
