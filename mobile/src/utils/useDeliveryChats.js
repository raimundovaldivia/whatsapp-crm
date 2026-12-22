import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { getDeliveryChats, getSavedSession } from '../services/api';
import { listenForDeliveryMessages } from '../push';

function saveReadState(session) {
  if (!session.key) return;
  const snapshot = JSON.stringify(session.seen);
  session.write = (session.write || Promise.resolve())
    .then(() => AsyncStorage.setItem(session.key, snapshot)).catch(() => {});
}

export default function useDeliveryChats(userId) {
  const [chats, setChats] = useState([]);
  const [seen, setSeen] = useState({});
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const session = useRef(null);

  const refresh = useCallback(async function refreshInbox(manual = false, retryIfBusy = false) {
    const current = session.current;
    if (!current) return;
    if (current.request) {
      if (retryIfBusy) current.refreshPending = true;
      return;
    }
    if (manual) setRefreshing(true);
    current.request = true;
    try {
      const result = await getDeliveryChats();
      if (session.current !== current) return;
      setChats(result);
      setError('');
    } catch (err) {
      if (session.current === current && err.response?.status !== 401) {
        setError(err.response?.data?.error || 'No se pudieron cargar los chats. Revisa tu conexión.');
      }
    } finally {
      current.request = false;
      if (session.current === current) {
        setLoading(false);
        setRefreshing(false);
        if (current.refreshPending) {
          current.refreshPending = false;
          refreshInbox();
        }
      }
    }
  }, []);

  useEffect(() => {
    setChats([]);
    setSeen({});
    setError('');
    setLoading(true);
    setRefreshing(false);
    if (!userId) return;
    const current = { seen: {}, readReady: false };
    session.current = current;
    (async () => {
      try {
        const { baseUrl, user } = await getSavedSession();
        if (user?.id === userId) {
          current.key = `delivery-chats:${baseUrl}:${user.organization_id || user.organizationId || user.orgId || ''}:${userId}`;
          const saved = await AsyncStorage.getItem(current.key);
          if (session.current !== current) return;
          const pending = current.seen;
          const parsed = JSON.parse(saved || '{}');
          current.seen = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
          for (const [key, id] of Object.entries(pending)) {
            current.seen[key] = Math.max(id, current.seen[key] || 0);
          }
          if (Object.keys(pending).length) saveReadState(current);
        }
      } catch {}
      if (session.current !== current) return;
      current.readReady = true;
      setSeen(current.seen);
      refresh();
    })();

    const appState = AppState.addEventListener('change', state => { if (state === 'active') refresh(); });
    const unsubscribe = listenForDeliveryMessages(() => refresh(false, true));
    const timer = setInterval(() => { if (AppState.currentState === 'active') refresh(); }, 12000);
    return () => {
      session.current = null;
      clearInterval(timer);
      appState.remove();
      unsubscribe();
    };
  }, [userId, refresh]);

  const markRead = useCallback((key, messageId) => {
    const current = session.current;
    if (!current || !key || !messageId || messageId <= (current.seen[key] || 0)) return;
    current.seen = { ...current.seen, [key]: messageId };
    setSeen(current.seen);
    if (current.readReady) saveReadState(current);
  }, []);

  const items = chats.map(chat => ({ ...chat, unread: Number(chat.inboundId) > (seen[chat.conversationId] || 0) }));
  return { items, unread: items.filter(chat => chat.unread).length, error, loading, refreshing, refresh, markRead };
}
