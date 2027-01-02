import { lazy, startTransition, useState, useCallback, useEffect, useRef } from 'react';
import AuthPage       from './components/AuthPage.jsx';
import SetupWizard    from './components/SetupWizard.jsx';
import NavBar         from './components/NavBar.jsx';
import Sidebar        from './components/Sidebar.jsx';
import ChatWindow     from './components/ChatWindow.jsx';
import EmptyState     from './components/EmptyState.jsx';
import StoreSwitcher  from './components/StoreSwitcher.jsx';
import { authSession } from './utils/browser-session.js';
const SolutionsPanel = lazy(() => import('./components/SolutionsPanel.jsx'));
const OrdersPanel = lazy(() => import('./components/OrdersPanel.jsx'));
const CatalogoPanel = lazy(() => import('./components/CatalogoPanel.jsx'));
const DashboardPanel = lazy(() => import('./components/DashboardPanel.jsx'));
const StatsPanel = lazy(() => import('./components/StatsPanel.jsx'));
const MarketingFunnelPanel = lazy(() => import('./components/MarketingFunnelPanel.jsx'));
const ClientesPanel = lazy(() => import('./components/ClientesPanel.jsx'));
const MailboxPanel = lazy(() => import('./components/MailboxPanel.jsx'));
const SettingsPanel = lazy(() => import('./components/SettingsPanel.jsx'));
const ProductsPanel = lazy(() => import('./components/ProductsPanel.jsx'));
const RepartosPanel = lazy(() => import('./components/RepartosPanel.jsx'));
const EvaluacionPanel = lazy(() => import('./components/EvaluacionPanel.jsx'));
const UsersPanel = lazy(() => import('./components/UsersPanel.jsx'));
const ReengagementPanel = lazy(() => import('./components/ReengagementPanel.jsx'));
const SocialPanel = lazy(() => import('./components/SocialPanel.jsx'));
const CampaignAttributionPanel = lazy(() => import('./components/CampaignAttributionPanel.jsx'));
const ReferralsPanel = lazy(() => import('./components/ReferralsPanel.jsx'));
import AdminAlertsBanner    from './components/AdminAlertsBanner.jsx';
import { useSocket }  from './hooks/useSocket.js';
import { conversationsAPI, authAPI, ordersAPI, paymentProofsAPI, api } from './utils/api.js';
import { DARK, LIGHT, ThemeCtx } from './theme.js';
import { deriveAttentionState } from './utils/conversation-attention.js';
import { inboxConversations } from './utils/inbox-conversations.mjs';
import { useConversationDraftStore } from './hooks/useConversationDraft.js';

function mergeMessageReactions(current, received) {
  if (!received) return current;
  const merged = { ...current };
  for (const [actor, reaction] of Object.entries(received)) {
    if (!merged[actor] || reaction.timestamp >= merged[actor].timestamp) merged[actor] = reaction;
  }
  return merged;
}

export default function App() {
  const [appState, setAppState] = useState('loading');
  const [user, setUser]         = useState(null);
  const [org, setOrg]           = useState(null);
  const drafts = useConversationDraftStore(org?.id, user?.id);
  const [view, setView]         = useState('chats');
  const [switchingStore, setSwitchingStore] = useState(false);

  // Responsive
  const [isMobile, setIsMobile] = useState(() => window.innerWidth <= 768);
  useEffect(() => {
    const handler = () => setIsMobile(window.innerWidth <= 768);
    window.addEventListener('resize', handler);
    return () => window.removeEventListener('resize', handler);
  }, []);

  // Theme
  const [theme, setTheme] = useState(() => localStorage.getItem('crm_theme') || 'dark');
  const colors = theme === 'dark' ? DARK : LIGHT;
  const toggleTheme = () => {
    const n = theme === 'dark' ? 'light' : 'dark';
    setTheme(n);
    localStorage.setItem('crm_theme', n);
  };

  // CRM state
  const [conversations, setConversations] = useState([]);
  const [inboundRange, setInboundRange] = useState(null);
  const [providerFilter, setProviderFilter] = useState('all');
  const [evolutionPhone, setEvolutionPhone] = useState('');
  const [selectedId, setSelectedId]       = useState(null);
  const [messages, setMessages]           = useState({});
  const [messageLoad, setMessageLoad] = useState(null);
  const [loadingConvs, setLoadingConvs] = useState(true);
  const [inboxLoadFailed, setInboxLoadFailed] = useState(false);
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const inboxRequest = useRef(null);
  const inboxLoaded = useRef(false);
  const conversationsRef = useRef(conversations);
  useEffect(() => { conversationsRef.current = conversations; }, [conversations]);
  const [pendingOrders, setPendingOrders]   = useState(0);
  const [pendingProofs, setPendingProofs]   = useState(0);
  const [mailboxAccess, setMailboxAccess] = useState(null);
  const [modules, setModules] = useState(null);   // feature flags de módulos (null = aún no cargado → todo activo)
  const [botTypingConvs, setBotTypingConvs] = useState(new Set());

  // Deduplicar mensajes entre optimistic update y socket event
  const seenMessageIds = useRef(new Set());
  // Conversaciones cuyo historial ya fue cargado desde la API (evita saltear fetch por mensajes de socket)
  const loadedConvIds = useRef(new Set());
  const selectedIdRef = useRef(null);
  const messageRequest = useRef(null);
  const viewRef = useRef('chats');
  const syncInFlight = useRef(false);

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  useEffect(() => {
    viewRef.current = view;
  }, [view]);

  // ── Verificar sesión al inicio ──────────────────────────────────
  useEffect(() => {
    const token = authSession.token;
    if (!token) { setAppState('auth'); return; }
    authAPI.me()
      .then(data => {
        setUser(data.user);
        setOrg(data.organization);
        if (!data.organization.setup_done) setView('solutions');
        else if (data.user.role === 'coordinador') setView('repartos');
        setAppState('crm');
      })
      .catch(error => { if (error.code !== 'ERR_CANCELED' && error.code !== 'SESSION_CHANGED') { authSession.clear(token); setAppState('auth'); } });
  }, []);

  const handleAuth = useCallback((data) => {
    setUser(data.user);
    setOrg(data.organization);
    if (!data.organization.setup_done) setView('solutions');
    else if (data.user.role === 'coordinador') setView('repartos');
    setAppState('crm');
  }, []);

  const handleSetupComplete = useCallback(() => {
    setOrg(o => ({ ...o, setup_done: 1 }));
    setView('chats');
  }, []);

  // ── Retorno de OAuth (Kapso / Shopify) ────────────────────────
  useEffect(() => {
    if (appState !== 'crm') return;
    const params = new URLSearchParams(window.location.search);

    // Kapso WhatsApp
    if (params.get('kapso_success') === '1') {
      const phoneNumberId      = params.get('phone_number_id');
      const displayPhoneNumber = params.get('display_phone_number');
      const businessAccountId  = params.get('business_account_id');
      window.history.replaceState({}, '', window.location.pathname);
      if (phoneNumberId) {
        api.post('/setup/kapso/save', { phoneNumberId, displayPhoneNumber, businessAccountId })
          .then(() => {
            // Si está en onboarding → volver al asistente para continuar el flujo
            setOrg(o => ({ ...o, display_phone_number: displayPhoneNumber }));
            setView('settings');
          })
          .catch(console.error);
      }
    }
    if (params.get('kapso_error') === '1') {
      window.history.replaceState({}, '', window.location.pathname);
      setView('settings');
    }

    // Shopify OAuth
    if (params.get('shopify_success') === '1') {
      window.history.replaceState({}, '', window.location.pathname);
      setView('settings');
    }
    if (params.get('shopify_error')) {
      window.history.replaceState({}, '', window.location.pathname);
      setView('settings');
    }
    if (params.get('meta_success') === '1' || params.get('meta_error')) {
      window.history.replaceState({}, '', window.location.pathname);
      setView('social');
    }
  }, [appState]);

  // ── Cargar conversaciones ───────────────────────────────────────
  const loadConversations = useCallback(() => {
    if (appState !== 'crm') return;
    if (inboxRequest.current) return inboxRequest.current.promise;

    const controller = new AbortController();
    const initialLoad = !inboxLoaded.current;
    const previousRows = new Map(conversationsRef.current.map(row => [row.id, row]));
    if (initialLoad) setLoadingConvs(true);
    setInboxLoadFailed(false);

    const request = { controller, promise: null };
    const readPages = async () => {
      const rows = new Map();
      let cursor = null;
      do {
        const page = await conversationsAPI.getInboxPage(cursor ? 160 : 40, cursor, controller.signal);
        if (controller.signal.aborted) return;
        page.data.forEach(row => rows.set(row.id, row));
        if (initialLoad) {
          setConversations(current => {
            const merged = new Map(current.map(row => [row.id, row]));
            for (const row of page.data) {
              if (merged.get(row.id) === previousRows.get(row.id)) merged.set(row.id, row);
            }
            return [...merged.values()];
          });
        }
        cursor = page.nextCursor;
      } while (cursor);

      // Preserve realtime updates and read states changed during the fetch.
      setConversations(current => {
        const merged = new Map(rows);
        for (const row of current) {
          if (row !== previousRows.get(row.id)) merged.set(row.id, row);
        }
        return [...merged.values()];
      });
      inboxLoaded.current = true;
    };
    inboxRequest.current = request;
    request.promise = readPages().catch(error => {
      if (!controller.signal.aborted) {
        console.error('[Chats] No se pudo cargar la bandeja completa:', error.message);
        if (initialLoad) setInboxLoadFailed(true);
      }
    }).finally(() => {
      if (inboxRequest.current !== request) return;
      inboxRequest.current = null;
      if (initialLoad) setLoadingConvs(false);
    });
    return request.promise;
  }, [appState]);

  // Sincronización de respaldo: recupera eventos que pudieron ocurrir mientras
  // el socket estaba reconectando, la pestaña estaba suspendida o hubo un deploy.
  // Es silenciosa para no bloquear ni hacer parpadear la interfaz.
  const syncConversations = useCallback(async () => {
    if (appState !== 'crm' || syncInFlight.current) return;
    syncInFlight.current = true;
    try {
      await loadConversations();

      const activeId = viewRef.current === 'chats' ? selectedIdRef.current : null;
      if (activeId) {
        const { messages: freshMessages } = await conversationsAPI.getMessages(activeId);
        loadedConvIds.current.add(activeId);
        setMessages(prev => {
          const localMessages = prev[activeId] || [];
          const byId = new Map(localMessages.map(message => [message.id, message]));
          for (const message of freshMessages) {
            const existing = byId.get(message.id);
            if (message.hidden_from_chat_at || existing?.hidden_from_chat_at) {
              byId.set(message.id, message.hidden_from_chat_at ? message : existing);
              continue;
            }
            byId.set(message.id, { ...existing, ...message, reactions: mergeMessageReactions(existing?.reactions, message.reactions) });
          }
          const merged = [...byId.values()].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
          return { ...prev, [activeId]: merged };
        });
        setConversations(prev => prev.map(conversation => (
          conversation.id === activeId ? { ...conversation, unread_count: 0 } : conversation
        )));
      }
    } catch (err) {
      // Un corte breve no debe interrumpir al usuario; el próximo ciclo reintenta.
      console.warn('[Chats] No se pudo completar la sincronización automática:', err.message);
    } finally {
      syncInFlight.current = false;
    }
  }, [appState, loadConversations]);

  const loadOrderStats = useCallback(async () => {
    try {
      const stats = await ordersAPI.getStats();
      setPendingOrders(stats.pending || 0);
    } catch { /* silencioso */ }
  }, []);

  const loadProofStats = useCallback(async () => {
    try {
      const [pending, preVerified] = await Promise.all([
        paymentProofsAPI.getAll('pending'),
        paymentProofsAPI.getAll('pre_verified'),
      ]);
      setPendingProofs((pending?.length || 0) + (preVerified?.length || 0));
    } catch { /* silencioso */ }
  }, []);

  useEffect(() => {
    if (appState === 'crm') {
      loadConversations();
      loadOrderStats();
      loadProofStats();
    }
  }, [appState]);

  const applyHiddenMessage = useCallback(message => {
    const conversationId = message.conversation_id;
    setMessages(previous => {
      const list = previous[conversationId] || [];
      const updated = list.some(item => item.id === message.id)
        ? list.map(item => item.id === message.id ? message : item)
        : [...list, message].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
      return { ...previous, [conversationId]: updated };
    });
  }, []);

  const handleDeleteMessage = useCallback(async (conversationId, messageId) => {
    applyHiddenMessage(await conversationsAPI.deleteMessage(conversationId, messageId));
  }, [applyHiddenMessage]);

  // ── Socket.io ───────────────────────────────────────────────────
  const handleNewMessage = useCallback(({ message, conversation }) => {
    setConversations(prev => {
      const exists = prev.find(c => c.id === conversation.id);
      const updated = exists
        ? prev.map(c => c.id === conversation.id ? conversation : c)
        : [conversation, ...prev];
      return updated.sort((a, b) => new Date(b.last_message_at) - new Date(a.last_message_at));
    });
    if (message?.hidden_from_chat_at) {
      applyHiddenMessage(message);
      return;
    }
    if (message) {
      if (message.outbound_queue) {
        setMessages(prev => {
          const existing = prev[conversation.id] || [];
          return { ...prev, [conversation.id]: existing.some(m => m.id === message.id)
            ? existing.map(m => m.id === message.id ? { ...m, ...message } : m) : [...existing, message] };
        });
        return;
      }
      if (seenMessageIds.current.has(message.id)) {
        seenMessageIds.current.delete(message.id);
        return;
      }
      seenMessageIds.current.add(message.id);
      setMessages(prev => {
        const existing = prev[conversation.id] || [];
        if (existing.some(m => m.id === message.id)) return prev;
        return { ...prev, [conversation.id]: [...existing, message] };
      });
    }
  }, [applyHiddenMessage]);

  const handleAgentModeChanged = useCallback(({ conversationId, mode }) => {
    setConversations(prev => prev.map(c => {
      if (c.id !== conversationId) return c;
      const next = { ...c, agent_mode: mode };
      return { ...next, attention_state: deriveAttentionState(next) };
    }));
  }, []);

  const handleMessageStatus = useCallback(({ messageId, status, error }) => {
    setMessages(prev => {
      const updated = {};
      for (const [id, msgs] of Object.entries(prev)) {
        updated[id] = msgs.map(m => m.whatsapp_message_id === messageId ? { ...m, status, delivery_error: error || null } : m);
      }
      return updated;
    });
  }, []);

  const handleOrderCreated = useCallback(() => {
    setPendingOrders(n => n + 1);
  }, []);

  const handleBotTyping = useCallback(({ conversationId, typing }) => {
    setBotTypingConvs(prev => {
      const n = new Set(prev);
      typing ? n.add(conversationId) : n.delete(conversationId);
      return n;
    });
  }, []);

  const handlePaymentProof = useCallback(() => {
    setPendingProofs(n => n + 1);
  }, []);

  const realtimeOrgId = ['owner', 'admin', 'supervisor', 'agent'].includes(user?.role) ? org?.id : null;
  const handleMessageReaction = useCallback(update => {
    if (!update) return;
    const { conversationId, messageId, reactions } = update;
    setMessages(prev => {
      const list = prev[conversationId];
      if (!list?.some(message => message.id === messageId)) return prev;
      return {
        ...prev,
        [conversationId]: list.map(message => message.id === messageId
          ? { ...message, reactions: mergeMessageReactions(message.reactions, reactions) }
          : message),
      };
    });
  }, []);

  const handleReact = useCallback(async (conversationId, messageId, emoji) => {
    handleMessageReaction(await conversationsAPI.setReaction(conversationId, messageId, emoji));
  }, [handleMessageReaction]);

  const { connected } = useSocket(realtimeOrgId, handleNewMessage, handleAgentModeChanged, handleMessageStatus, handleOrderCreated, handleBotTyping, handlePaymentProof, syncConversations, handleMessageReaction);

  // Socket entrega los cambios al instante. Este ciclo liviano es una red de
  // seguridad para navegadores móviles y pestañas suspendidas que pierden eventos.
  useEffect(() => {
    if (!realtimeOrgId || appState !== 'crm') return;
    const syncWhenVisible = () => {
      if (document.visibilityState === 'visible') syncConversations();
    };
    const timer = window.setInterval(syncWhenVisible, 60000);
    window.addEventListener('focus', syncWhenVisible);
    window.addEventListener('online', syncWhenVisible);
    document.addEventListener('visibilitychange', syncWhenVisible);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', syncWhenVisible);
      window.removeEventListener('online', syncWhenVisible);
      document.removeEventListener('visibilitychange', syncWhenVisible);
    };
  }, [realtimeOrgId, appState, syncConversations]);

  // En móvil, volver al sidebar limpiando la selección
  const handleBackToSidebar = useCallback(() => setSelectedId(null), []);

  // ── Seleccionar conversación ────────────────────────────────────
  const handleSelectConversation = useCallback(async (id) => {
    const request = {};
    messageRequest.current = request;
    setView('chats');
    setSelectedId(id);
    setMessageLoad({ id, pending: true });
    if (isMobile) window.scrollTo({ top: 0, left: 0, behavior: 'auto' });
    // Siempre re-fetchear al seleccionar para no perder mensajes que llegaron
    // mientras el socket estaba caído o la conversación no estaba abierta.
    // Conservamos los mensajes que llegaron por socket mientras se cargaba el historial.
    try {
      const { messages: msgs, conversation } = await conversationsAPI.getMessages(id);
      if (messageRequest.current !== request) return;
      loadedConvIds.current.add(id);
      setMessages(prev => {
        const existing = prev[id] || [];
        if (!existing.length) return { ...prev, [id]: msgs };
        // Incorporar mensajes nuevos y sincronizar las reacciones de los que ya están en pantalla.
        const byId = new Map(existing.map(message => [message.id, message]));
        for (const message of msgs) {
          const cached = byId.get(message.id);
          if (message.hidden_from_chat_at) {
            byId.set(message.id, message);
            continue;
          }
          byId.set(message.id, cached
            ? { ...cached, reactions: mergeMessageReactions(cached.reactions, message.reactions) }
            : message);
        }
        const merged = [...byId.values()].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
        return { ...prev, [id]: merged };
      });
      setConversations(prev => {
        if (prev.some(c => c.id === id)) return prev.map(c => c.id === id ? { ...c, unread_count: 0 } : c);
        return conversation ? [...prev, { ...conversation, unread_count: 0 }] : prev;
      });
      setMessageLoad(null);
    } catch (err) {
      if (messageRequest.current !== request) return;
      console.error(err);
      setMessageLoad({ id, pending: false });
    }
  }, [isMobile]);

  const loadOrderChatMessages = useCallback(async (conversationId, options) => {
    const beforeLoad = new Map((messagesRef.current[conversationId] || []).map(message => [message.id, message]));
    const data = await conversationsAPI.getMessages(conversationId, options);
    setMessages(previous => {
      const byId = new Map((previous[conversationId] || []).map(message => [message.id, message]));
      for (const message of data.messages) {
        const cached = byId.get(message.id);
        if (message.hidden_from_chat_at || cached?.hidden_from_chat_at) {
          byId.set(message.id, message.hidden_from_chat_at ? message : cached);
          continue;
        }
        // Preserve any socket update received while the preview request was in flight.
        byId.set(message.id, cached && cached !== beforeLoad.get(message.id)
          ? { ...message, ...cached }
          : { ...cached, ...message });
      }
      return { ...previous, [conversationId]: [...byId.values()] };
    });
    return data;
  }, []);

  const handleSendMessage = useCallback(async (convId, text, replyToMessageId) => {
    const msg = await conversationsAPI.sendMessage(convId, text, replyToMessageId);
    seenMessageIds.current.add(msg.id);
    setMessages(prev => {
      const existing = prev[convId] || [];
      if (existing.some(m => m.id === msg.id)) return prev;
      return { ...prev, [convId]: [...existing, msg] };
    });
    if (msg.outbound_queue) return;
    setConversations(prev =>
      prev.map(c => c.id === convId ? { ...c, last_message: text, last_message_at: new Date().toISOString() } : c)
        .sort((a, b) => new Date(b.last_message_at) - new Date(a.last_message_at))
    );
  }, []);

  const handleToggleAgentMode = useCallback(async (convId, currentMode, requestedMode = null) => {
    const newMode = requestedMode || (currentMode === 'human' ? 'ai' : 'human');
    await conversationsAPI.setAgentMode(convId, newMode);
    setConversations(prev => prev.map(c => c.id === convId ? { ...c, agent_mode: newMode } : c));
  }, []);

  const handleLogout = useCallback(() => {
    authSession.clear();
    inboxRequest.current?.controller.abort();
    inboxRequest.current = null;
    inboxLoaded.current = false;
    messageRequest.current = null;
    setMessageLoad(null);
    setSwitchingStore(false);
    setAppState('auth');
    setUser(null); setOrg(null);
    setConversations([]); setMessages({}); setSelectedId(null);
  }, []);

  // Qué vistas puede ver cada rol
  const ROLE_VIEWS = {
    owner:      new Set(['chats', 'stats', 'marketing', 'orders', 'repartos', 'pagos', 'clientes', 'mensajeria', 'campaigns', 'social', 'referidos', 'productos', 'evaluacion', 'settings', 'dashboard', 'users', 'solutions', 'mailbox']),
    admin:      new Set(['chats', 'stats', 'marketing', 'orders', 'repartos', 'pagos', 'clientes', 'mensajeria', 'campaigns', 'social', 'referidos', 'productos', 'evaluacion', 'settings', 'dashboard', 'users', 'solutions', 'mailbox']),
    supervisor: new Set(['chats', 'orders', 'repartos', 'pagos']),
    coordinador: new Set(['repartos']),
    agent:      new Set(['chats']),
  };
  const userRole = user?.role || 'agent';
  const deleteChatMessage = ['owner', 'admin'].includes(userRole) ? handleDeleteMessage : undefined;
  const allowedViews = ROLE_VIEWS[userRole] || ROLE_VIEWS.agent;
  const mailbox = mailboxAccess?.userId === user?.id && mailboxAccess?.orgId === org?.id
    ? mailboxAccess?.config : null;
  useEffect(() => {
    if (org?.slug !== 'diez-rios-mrs96z69' || !['owner', 'admin'].includes(user?.role)) return;
    const controller = new AbortController();
    api.get('/mailbox/status', { signal: controller.signal }).then(({ data }) => {
      if (!controller.signal.aborted) setMailboxAccess({ userId: user.id, orgId: org.id, config: data });
    }).catch(() => {
      if (!controller.signal.aborted) setMailboxAccess(null);
    });
    return () => controller.abort();
  }, [org?.id, org?.slug, user?.id, user?.role]);
  const canManagePromotionalPricing = org?.slug === 'diez-rios-mrs96z69' && ['owner', 'admin'].includes(userRole);

  // Cargar módulos activos de la organización (una vez que hay sesión)
  useEffect(() => {
    if (!user) return;
    const refreshModules = () => api.get('/settings/modules').then(r => setModules(r.data?.modules || {})).catch(() => setModules({ stats: false, orders: false, repartos: false, pagos: false, clientes: false, mensajeria: false, campaigns: false, social: false, referidos: false, productos: false, evaluacion: false }));
    refreshModules();
    window.addEventListener('focus', refreshModules);
    window.addEventListener('commercial-changed', refreshModules);
    const timer = setInterval(refreshModules, 60000);
    return () => { clearInterval(timer); window.removeEventListener('focus', refreshModules); window.removeEventListener('commercial-changed', refreshModules); };
  }, [user]);

  // Un módulo de sección está activo salvo que esté explícitamente en false.
  const moduleOn = (k) => !modules || modules[k] !== false;
  const ALWAYS_ON_VIEWS = new Set(['chats', 'settings', 'users', 'catalogo', 'solutions']);

  // Si la vista actual pertenece a un módulo desactivado, volver a Chats.
  useEffect(() => {
    if (modules && !ALWAYS_ON_VIEWS.has(view) && modules[view] === false) setView('chats');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modules, view]);

  // ── Cambiar vista ───────────────────────────────────────────────
  const handleChangeView = useCallback((newView) => {
    const allowed = ROLE_VIEWS[user?.role] || ROLE_VIEWS.agent;
    if (newView === 'mailbox' && !mailbox) return;
    if (!allowed.has(newView)) return; // silently block unauthorized navigation
    if (modules && !ALWAYS_ON_VIEWS.has(newView) && modules[newView] === false) return; // módulo desactivado
    // Las vistas secundarias se descargan la primera vez que se abren. Mantener
    // la vista actual evita que el Suspense global reemplace todo el CRM por
    // una pantalla de "Cargando…" durante ese instante.
    if (isMobile && newView === 'chats') setSelectedId(null);
    startTransition(() => setView(newView));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.role, modules, isMobile, mailbox]);

  // ── Render ──────────────────────────────────────────────────────
  if (appState === 'loading') return (
    <ThemeCtx.Provider value={{ colors, isDark: theme === 'dark', toggle: toggleTheme }}>
      <div style={{
        height: '100vh', width: '100vw',
        display: 'flex', flexDirection: 'column',
        alignItems: 'center', justifyContent: 'center',
        backgroundColor: colors.bgApp, gap: '28px',
      }}>
        {/* Logo / ícono */}
        <div style={{
          width: '64px', height: '64px', borderRadius: '18px',
          backgroundColor: `${colors.green}18`,
          border: `1.5px solid ${colors.green}44`,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
        }}>
          <svg width="32" height="32" viewBox="0 0 32 32" fill="none">
            <path d="M16 2C8.268 2 2 8.268 2 16c0 2.4.625 4.656 1.72 6.613L2 30l7.613-1.72A13.94 13.94 0 0016 30c7.732 0 14-6.268 14-14S23.732 2 16 2z" fill={colors.green} opacity="0.15"/>
            <path d="M16 3.5C9.096 3.5 3.5 9.096 3.5 16c0 2.22.574 4.307 1.584 6.12L3.5 28.5l6.38-1.584A12.44 12.44 0 0016 28.5c6.904 0 12.5-5.596 12.5-12.5S22.904 3.5 16 3.5z" stroke={colors.green} strokeWidth="1.5" fill="none"/>
            <path d="M11 13.5c0-.828.672-1.5 1.5-1.5h7c.828 0 1.5.672 1.5 1.5v.5H11v-.5zM11 16.5h10M11 19.5h7" stroke={colors.green} strokeWidth="1.5" strokeLinecap="round"/>
          </svg>
        </div>

        {/* Nombre */}
        <div style={{ textAlign: 'center', lineHeight: 1.4 }}>
          <div style={{ color: colors.textPrimary, fontSize: '20px', fontWeight: 700, letterSpacing: '-0.3px' }}>
            WhatsApp CRM
          </div>
          <div style={{ color: colors.textMuted, fontSize: '12px', marginTop: '4px' }}>
            Agentes IA para ventas y atención
          </div>
        </div>

        {/* Spinner animado */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          {[0, 0.2, 0.4].map((delay, i) => (
            <div key={i} style={{
              width: '7px', height: '7px', borderRadius: '50%',
              backgroundColor: colors.green,
              animation: `loading-pulse 1.2s ease-in-out ${delay}s infinite`,
              opacity: 0.4,
            }} />
          ))}
        </div>

        <style>{`
          @keyframes loading-pulse {
            0%, 80%, 100% { transform: scale(0.7); opacity: 0.3; }
            40% { transform: scale(1); opacity: 1; }
          }
        `}</style>
      </div>
    </ThemeCtx.Provider>
  );

  if (appState === 'auth')  return (
    <ThemeCtx.Provider value={{ colors, isDark: theme === 'dark', toggle: toggleTheme }}>
      <AuthPage onAuth={handleAuth} />
    </ThemeCtx.Provider>
  );
  // setup state ya no existe — el asistente maneja el onboarding desde el CRM

  // Un repartidor no tiene vistas en el CRM web: su herramienta es la app.
  // Sin esto caería en 'chats' y vería puros errores 403.
  if (user?.role === 'repartidor') return (
    <ThemeCtx.Provider value={{ colors, isDark: theme === 'dark', toggle: toggleTheme }}>
      <div style={{ height: '100vh', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', backgroundColor: colors.bgApp, padding: '24px', textAlign: 'center', gap: '14px' }}>
        <div style={{ fontSize: '56px' }}>🚚</div>
        <h2 style={{ color: colors.textPrimary, margin: 0, fontSize: '20px', fontWeight: 700 }}>Hola {user?.name?.split(' ')[0] || ''}, tu cuenta es de repartidor</h2>
        <p style={{ color: colors.textSecondary, margin: 0, maxWidth: '420px', lineHeight: 1.6, fontSize: '14px' }}>
          Las rutas se ven y se marcan desde la app <strong>Despachos</strong> en tu teléfono, con este mismo correo y contraseña.
          Si necesitas entrar al CRM, pídele al administrador que te cambie el rol.
        </p>
        <button onClick={handleLogout} style={{ marginTop: '8px', padding: '10px 20px', borderRadius: '10px', border: `1px solid ${colors.border}`, background: 'none', color: colors.textSecondary, cursor: 'pointer', fontSize: '13px' }}>
          Cerrar sesión
        </button>
        <button onClick={() => setSwitchingStore(true)} style={{ padding: '10px 20px', borderRadius: 10, cursor: 'pointer' }}>Cambiar tienda</button>
        {switchingStore && <StoreSwitcher user={user} organization={org} onClose={() => setSwitchingStore(false)} />}
      </div>
    </ThemeCtx.Provider>
  );

  const visibleConversations = inboxConversations(conversations);
  const selectedConv = visibleConversations.find(c => c.id === selectedId);
  const selectedMsgs = messages[selectedId] || [];
  const totalUnread  = visibleConversations.reduce((sum, c) => sum + (c.unread_count || 0), 0);

  // En móvil: mostrar sidebar solo si no hay conversación seleccionada
  const showSidebar = !isMobile || (isMobile && !selectedId);
  const showChat    = !isMobile || (isMobile && !!selectedId);

  return (
    <ThemeCtx.Provider value={{ colors, isDark: theme === 'dark', toggle: toggleTheme }}>
    <div style={{
      display: 'flex', height: isMobile ? '100dvh' : '100vh', width: '100vw',
      minHeight: 0,
      overflow: 'hidden', backgroundColor: colors.bgApp,
      flexDirection: isMobile ? 'column' : 'row',
      paddingBottom: isMobile ? 'calc(60px + env(safe-area-inset-bottom, 0px))' : 0,
      boxSizing: 'border-box',
    }}>

      {/* Control de alertas al admin en cola (tarjeta flotante; se autooculta si no hay nada).
          Solo para roles con acceso de gestión. */}
      {/* Tarjeta de avisos al admin oculta a pedido del usuario */}

      {/* Barra de navegación (lateral desktop / inferior móvil) */}
      <NavBar
        view={view}
        onChangeView={handleChangeView}
        orgName={org?.name}
        connected={connected}
        onLogout={handleLogout}
        onSwitchStore={() => setSwitchingStore(true)}
        unreadCount={totalUnread}
        pendingOrders={pendingOrders}
        pendingProofs={pendingProofs}
        colors={colors}
        isMobile={isMobile}
        userRole={userRole}
        modules={{ ...modules, mailbox: Boolean(mailbox) }}
      />
      {switchingStore && <StoreSwitcher user={user} organization={org} onClose={() => setSwitchingStore(false)} />}

      {/* Vista Chats */}
      {view === 'chats' && (
        <div style={{ display: 'flex', flex: 1, overflow: 'hidden', height: isMobile ? '100%' : '100vh' }}>
          {showSidebar && (
            <Sidebar
              drafts={drafts}
              conversations={visibleConversations}
              providerFilter={providerFilter}
              setProviderFilter={setProviderFilter}
              evolutionPhone={evolutionPhone}
              setEvolutionPhone={setEvolutionPhone}
              inboundRange={inboundRange}
              setInboundRange={setInboundRange}
              selectedId={selectedId}
              onSelect={handleSelectConversation}
              loading={loadingConvs}
              inboxLoadFailed={inboxLoadFailed}
              onRefresh={loadConversations}
              canImportHistory={['owner', 'admin'].includes(userRole)}
              isMobile={isMobile}
            />
          )}
          {showChat && (
            selectedConv ? (
              <ChatWindow
                key={selectedConv.id}
                drafts={drafts}
                conversation={selectedConv}
                messages={selectedMsgs}
                messagesLoading={messageLoad?.id === selectedId && messageLoad.pending}
                messagesFailed={messageLoad?.id === selectedId && !messageLoad.pending}
                availableConversations={visibleConversations}
                onSendMessage={handleSendMessage}
                onReact={handleReact}
                onDeleteMessage={deleteChatMessage}
                onToggleAgentMode={handleToggleAgentMode}
                onRefresh={loadConversations}
                botTyping={botTypingConvs.has(selectedId)}
                canManagePromotionalPricing={canManagePromotionalPricing}
                canPrepareOrders={['owner', 'admin', 'supervisor'].includes(userRole)}
                onEscalationFeedback={async (convId, feedback) => {
                  await conversationsAPI.sendEscalationFeedback(convId, feedback);
                }}
                currentUserEmail={user?.email}
                onBack={handleBackToSidebar}
                isMobile={isMobile}
                onDeleteMessages={async (convId) => {
                  await conversationsAPI.deleteMessages(convId);
                  setMessages(prev => ({ ...prev, [convId]: [] }));
                  setConversations(prev => prev.map(row => row.id === convId
                    ? { ...row, last_message: null, last_message_direction: null, last_message_created_at: null, unread_count: 0 }
                    : row));
                  await loadConversations();
                }}
                onConversationUpdated={(updatedConv) => {
                  setConversations(prev => prev.map(c => c.id === updatedConv.id ? { ...c, ...updatedConv } : c));
                }}
                onSelectConversation={handleSelectConversation}
                onAlternateConversationStarted={async (data) => {
                  if (!data?.conversationId) return;
                  if (data.conversation) {
                    setConversations(prev => [
                      data.conversation,
                      ...prev.filter(item => item.id !== data.conversation.id),
                    ]);
                  }
                  if (data.message) {
                    seenMessageIds.current.add(data.message.id);
                    setMessages(prev => ({
                      ...prev,
                      [data.conversationId]: [
                        ...(prev[data.conversationId] || []).filter(item => item.id !== data.message.id),
                        data.message,
                      ],
                    }));
                  }
                  await handleSelectConversation(data.conversationId);
                  loadConversations();
                }}
              />
            ) : !isMobile ? (
              <EmptyState orgName={org?.name} onChangeView={handleChangeView} />
            ) : null
          )}
        </div>
      )}

      {/* Vista Catálogo */}
      {view === 'catalogo' && <CatalogoPanel />}

      {/* Vista CRM (pedidos) */}
      {view === 'orders' && (
        <OrdersPanel
          canRemoveRouteOrder={['owner', 'admin', 'supervisor', 'coordinador'].includes(userRole)}
          chatMessages={messages}
          onLoadChatMessages={loadOrderChatMessages}
          onDeleteChatMessage={deleteChatMessage}
          onSelectConversation={(id) => { handleSelectConversation(id); setView('chats'); }}
          onOrderPaid={() => setPendingOrders(n => Math.max(0, n - 1))}
          onOrderUnpaid={loadOrderStats}
        />
      )}

      {/* Vista Clientes */}
      {view === 'clientes' && (
        <ClientesPanel
          key={org?.id}
          showEggRepurchase={org?.slug === 'diez-rios-mrs96z69' && ['owner', 'admin', 'supervisor'].includes(user?.role)}
          canManagePromotionalPricing={canManagePromotionalPricing}
          canSendFollowup={allowedViews.has('mensajeria') && Boolean(modules) && modules.mensajeria !== false}
          onOpenConversation={(id) => { handleSelectConversation(id); setView('chats'); }}
        />
      )}

      {/* Vista Mensajería Masiva */}
      {view === 'mensajeria' && allowedViews.has('mensajeria') && (
        <ReengagementPanel onNavigateToSettings={() => handleChangeView('settings')} />
      )}

      {view === 'campaigns' && allowedViews.has('campaigns') && (
        <CampaignAttributionPanel onOpenConversation={(id) => { handleSelectConversation(id); setView('chats'); }} />
      )}

      {view === 'referidos' && allowedViews.has('referidos') && <ReferralsPanel />}

      {/* Vista Dashboard */}
      {view === 'dashboard' && <DashboardPanel onChangeView={setView} />}

      {/* Vista Estadísticas */}
      {view === 'stats' && <StatsPanel />}
      {view === 'marketing' && allowedViews.has('marketing') && (
        <MarketingFunnelPanel key={org?.id} initialPeriod={org?.slug === 'diez-rios-mrs96z69' ? 'week' : undefined}
          showRepurchase={org?.slug === 'diez-rios-mrs96z69'}
          showCustomerStatistics={org?.slug === 'diez-rios-mrs96z69' && moduleOn('stats')}
          canSendFollowup={allowedViews.has('mensajeria') && Boolean(modules) && modules.mensajeria !== false} />
      )}

      {/* Vista Comprobantes de pago */}
      {view === 'pagos' && (
        <OrdersPanel
          paymentsMode
          chatMessages={messages}
          onLoadChatMessages={loadOrderChatMessages}
          onDeleteChatMessage={deleteChatMessage}
          onSendChatReply={handleSendMessage}
          onSelectConversation={(id) => { handleSelectConversation(id); setView('chats'); }}
          onOrderPaid={() => setPendingOrders(n => Math.max(0, n - 1))}
          onOrderUnpaid={loadOrderStats}
        />
      )}

      {/* Vista Repartos */}
      {view === 'repartos' && <RepartosPanel />}

      {/* Vista Evaluación del bot */}
      {view === 'evaluacion' && <EvaluacionPanel />}

      {/* Vista Mi Tienda (gestión de productos + tienda pública) */}
      {view === 'productos' && <ProductsPanel orgSlug={org?.slug} />}

      {/* Vista Ajustes */}
      {view === 'mailbox' && mailbox && <MailboxPanel key={org.id} mailbox={mailbox} isMobile={isMobile} />}
      {view === 'settings' && <SettingsPanel />}
      {view === 'social' && <SocialPanel storeName={org?.name} />}
      {view === 'solutions' && ['owner','admin'].includes(userRole) && <SolutionsPanel />}

      {/* Vista Equipo (admin/owner only) */}
      {view === 'users' && allowedViews.has('users') && <UsersPanel />}

    </div>
    </ThemeCtx.Provider>
  );
}
