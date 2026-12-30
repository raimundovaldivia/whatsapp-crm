import { Component, createRef, useState, useEffect, useRef, useSyncExternalStore } from 'react';
import { MessageSquare, Search, RefreshCw, Plus, X, Send, Flame, Loader, Stethoscope, GitMerge, RotateCcw, Upload } from 'lucide-react';
import WhatsAppHistoryImport from './WhatsAppHistoryImport.jsx';
import ConversationItem from './ConversationItem.jsx';
import { conversationsAPI, api } from '../utils/api.js';
import { useTheme } from '../theme.js';
import { comparablePhone } from '../utils/chat-channels.js';
import { groupInboxCustomers, inboxCustomerKey } from '../utils/inbox-conversations.mjs';

const recoveryReasons = {
  conversation_changed: 'El chat cambió durante la revisión',
  newer_inbound: 'Hay un mensaje posterior al período',
  delivery_pending: 'Envío pendiente de confirmación',
  human_unanswered: 'Consulta sin respuesta en atención humana',
  human_has_reply: 'Chat en atención humana con respuesta registrada',
  window_expired: 'Consulta sin respuesta con ventana de WhatsApp vencida',
  window_expired_with_reply: 'Ventana vencida con respuesta registrada',
  recent_inbound: 'Mensaje recién recibido',
  no_response_needed: 'Mensaje que no requiere respuesta',
  no_confirmed_gap: 'Sin una pregunta pendiente identificada',
  opted_out: 'Contacto dado de baja',
  duplicate: 'El bot detectó un turno repetido',
};

class ConversationList extends Component {
  listRef = createRef();

  getSnapshotBeforeUpdate(previousProps) {
    const { draftOrder, viewKey } = this.props;
    const list = this.listRef.current;
    if (previousProps.viewKey !== viewKey || list.scrollTop <= 0) return null;

    const viewport = list.getBoundingClientRect();
    const rows = list.children;
    let first = 0;
    let end = rows.length;
    while (first < end) {
      const middle = Math.floor((first + end) / 2);
      if (rows[middle].getBoundingClientRect().bottom <= viewport.top) first = middle + 1;
      else end = middle;
    }

    // Keep a neighboring row in view when a draft or a new message moves a chat.
    const anchors = [];
    for (let index = first; index < rows.length; index += 1) {
      const row = rows[index];
      const bounds = row.getBoundingClientRect();
      if (bounds.top >= viewport.bottom) break;
      const id = row.dataset.conversationId;
      if (!id || previousProps.draftOrder.get(id) !== draftOrder.get(id)) continue;

      anchors.push({ row, offset: bounds.top - viewport.top, activity: row.dataset.conversationActivity });
    }
    return anchors;
  }

  componentDidUpdate(_previousProps, _previousState, anchors) {
    const anchor = anchors?.find(({ row, activity }) =>
      row.parentElement === this.listRef.current && row.dataset.conversationActivity === activity
    );
    if (!anchor) return;
    const list = this.listRef.current;
    const offset = anchor.row.getBoundingClientRect().top - list.getBoundingClientRect().top;
    if (offset !== anchor.offset) list.scrollTop += offset - anchor.offset;
  }

  render() {
    return <div ref={this.listRef} style={{ flex: 1, overflowY: 'auto', overflowAnchor: 'none' }}>{this.props.children}</div>;
  }
}

export default function Sidebar({
  conversations, drafts, selectedId, onSelect, loading, inboxLoadFailed, onRefresh, isMobile,
  inboundRange, setInboundRange, canImportHistory,
  providerFilter = 'all', setProviderFilter, evolutionPhone = '', setEvolutionPhone,
}) {
  const { colors } = useTheme();
  const [showHistoryImport, setShowHistoryImport] = useState(false);
  const draftOrder = useSyncExternalStore(drafts.subscribeOrder, drafts.getOrder);
  const [dateFields, setDateFields] = useState(inboundRange || { from: '', to: '' });
  const [rangeResult, setRangeResult] = useState(null);
  const [copyStatus, setCopyStatus] = useState('');
  const [exportStatus, setExportStatus] = useState('');
  const [exporting, setExporting] = useState(false);
  const rangeLoading = Boolean(inboundRange && rangeResult?.range !== inboundRange);
  const inboundIds = !rangeLoading && inboundRange ? rangeResult.ids : null;

  useEffect(() => {
    if (!inboundRange) return;
    const controller = new AbortController();
    api.get('/conversations/inbound-range', { params: inboundRange, signal: controller.signal })
      .then(({ data }) => {
        if (!controller.signal.aborted) setRangeResult({ range: inboundRange, ids: new Set(data.data.map(String)) });
      })
      .catch(() => {
        if (!controller.signal.aborted) setRangeResult({ range: inboundRange, ids: new Set(), error: true });
      });
    return () => controller.abort();
  }, [inboundRange]);

  const [search, setSearch]           = useState('');
  const [msgResults, setMsgResults]   = useState([]); // resultados de búsqueda en mensajes
  const [msgLoading, setMsgLoading]   = useState(false);
  const msgTimerRef                   = useRef(null);
  const [activeTab, setActiveTab]     = useState('all');
  const lineFilter = providerFilter === 'evolution' ? evolutionPhone : '';
  const [clockNow, setClockNow] = useState(Date.now());
  const [showModal, setShowModal] = useState(false);
  const [phone, setPhone]         = useState('');
  const [retrying, setRetrying]   = useState(false);
  const [retryResult, setRetryResult] = useState(null);
  const [showRecovery, setShowRecovery] = useState(false);
  const [recoveryScope, setRecoveryScope] = useState(null);
  const [recoveryContext, setRecoveryContext] = useState('');
  const [recoveryDates, setRecoveryDates] = useState(() => {
    const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Santiago' }).format(new Date());
    return { from: today, to: today };
  });

  useEffect(() => {
    const timer = setInterval(() => setClockNow(Date.now()), 30 * 1000);
    return () => clearInterval(timer);
  }, []);

  function openRecovery(scope = null) {
    setRetryResult(null);
    setRecoveryScope(scope);
    if (scope) setRecoveryDates({ ...inboundRange });
    setShowRecovery(true);
  }

  async function handleRetryUnanswered(event) {
    event.preventDefault();
    if (retrying) return;
    setRetrying(true);
    const totals = { sent: 0, reviewed: 0, failed: 0, reasons: {}, manual: [] };
    setRetryResult(totals);
    try {
      let afterId = 0;
      do {
        const { data } = await api.post('/conversations/retry-unanswered', {
          ...recoveryDates, afterId, recoveryContext,
          ...(recoveryScope && { conversationIds: recoveryScope }),
        }, { timeout: 120000 });
        totals.reviewed += data.retried || 0;
        totals.sent += data.sent || 0;
        for (const item of data.results) {
          if (item.success) continue;
          if (item.failed) totals.failed += 1;
          const label = item.failed ? 'Error al procesar' : recoveryReasons[item.reason] || 'El bot no generó respuesta';
          totals.reasons[label] = (totals.reasons[label] || 0) + 1;
          if (item.needsReview) totals.manual.push({ ...item, label });
        }
        afterId = data.nextAfterId;
        setRetryResult({ ...totals, reasons: { ...totals.reasons }, manual: [...totals.manual] });
      } while (afterId != null);
    } catch (err) {
      setRetryResult({ ...totals, error: err.response?.data?.error || 'La recuperación se interrumpió. Revisa las respuestas registradas antes de volver a ejecutar.' });
    } finally {
      if (totals.sent > 0) onRefresh?.();
      setRetrying(false);
    }
  }
  const [name, setName]           = useState('');
  const [text, setText]           = useState('');
  const [sending, setSending]     = useState(false);
  const [error, setError]         = useState('');
  const [scanning, setScanning]   = useState(false);
  const [channels, setChannels]   = useState([]);
  const [channelId, setChannelId] = useState('');

  useEffect(() => {
    if (!showModal) return;
    api.get('/settings/whatsapp/channels').then(r => {
      const list = r.data?.data || [];
      setChannels(list);
      const preferred = list.find(c => c.is_default) || list[0];
      setChannelId(preferred ? String(preferred.id) : '');
    }).catch(() => setChannels([]));
  }, [showModal]);

  // Diagnóstico de número
  const [showDiagModal, setShowDiagModal]   = useState(false);
  const [diagPhone, setDiagPhone]           = useState('');
  const [diagResults, setDiagResults]       = useState(null);
  const [diagLoading, setDiagLoading]       = useState(false);
  const [diagError, setDiagError]           = useState('');
  const [mergingId, setMergingId]           = useState(null);
  const [mergingAll, setMergingAll]         = useState(false);
  const [mergeAllResult, setMergeAllResult] = useState(null);

  // Búsqueda de mensajes con debounce
  useEffect(() => {
    clearTimeout(msgTimerRef.current);
    if (search.trim().length < 2) { setMsgResults([]); setMsgLoading(false); return; }
    setMsgResults([]);
    setMsgLoading(true);
    const controller = new AbortController();
    msgTimerRef.current = setTimeout(async () => {
      try {
        const res = await api.get('/conversations/search-messages', {
          params: { q: search.trim(), ...inboundRange, ...(lineFilter && { evolutionPhone: lineFilter }) },
          signal: controller.signal,
        });
        if (!controller.signal.aborted) setMsgResults(res.data.data || []);
      } catch {
        if (!controller.signal.aborted) setMsgResults([]);
      } finally {
        if (!controller.signal.aborted) setMsgLoading(false);
      }
    }, 450);
    return () => { clearTimeout(msgTimerRef.current); controller.abort(); };
  }, [search, inboundRange, lineFilter]);

  const HOT_TEMPERATURES = ['hot', 'very_hot'];
  const HOT_STATES = ['interested', 'collecting_order'];
  const CLOSED_STATES = new Set(['done', 'delivered', 'scheduled', 'confirmed', 'awaiting_payment', 'opted_out', 'template_sent']);
  const now          = clockNow;
  const h2           = 2 * 60 * 60 * 1000;
  const h22          = 22 * 60 * 60 * 1000;
  const isStalled    = c => {
    const last = new Date(c.last_message_at).getTime();
    const age = now - last;
    return Boolean(c.last_message) && !CLOSED_STATES.has(c.pipeline_state)
      && c.agent_mode === 'ai' && c.last_message_direction === 'outbound'
      && HOT_STATES.includes(c.pipeline_state)
      && Number(c.follow_up_count || 0) < 2
      && (!c.follow_up_stage || c.follow_up_stage !== c.pipeline_state)
      && c.attention_state !== 'no_response_needed' && age >= h2 && age <= h22;
  };
  const hotPriority = c => c.pipeline_state === 'collecting_order' ? 2 : c.pipeline_state === 'interested' ? 1 : 0;

  const customers = groupInboxCustomers(conversations);
  const customerCount = predicate => new Set(conversations.filter(predicate).map(inboxCustomerKey)).size;
  const aiCount    = customerCount(c => c.agent_mode === 'ai');
  const coordinatingCount = customerCount(c => c.agent_mode === 'coordinating' && c.attention_state === 'requires_human');
  const humanCount = customerCount(c => c.agent_mode === 'human');
  const humanUnread = customerCount(c => c.agent_mode === 'human' && c.unread_count > 0);
  const unreadCount = customerCount(c => c.unread_count > 0);
  const attentionCount = customerCount(c => ['requires_human', 'bot_unanswered'].includes(c.attention_state));
  const hotCount    = customerCount(c => HOT_TEMPERATURES.includes(c.lead_temperature) && !c.hot_lead_excluded && c.attention_state !== 'no_response_needed');
  const stalledCount = customerCount(isStalled);
  const isEvolution = c => c?.whatsapp_provider === 'evolution';
  const isMeta = c => c?.whatsapp_provider === 'meta' || c?.whatsapp_provider === 'kapso';
  const matchesChannel = c => providerFilter === 'all'
    || (providerFilter === 'evolution' && isEvolution(c)
      && (!lineFilter || comparablePhone(c.whatsapp_channel_phone) === lineFilter))
    || (providerFilter === 'meta' && isMeta(c));
  const evolutionLines = new Map();
  for (const conversation of conversations) {
    if (!isEvolution(conversation)) continue;
    const phone = comparablePhone(conversation.whatsapp_channel_phone);
    if (/^[1-9]\d{7,14}$/.test(phone)) {
      evolutionLines.set(phone, conversation.whatsapp_channel_name);
    }
  }
  if (lineFilter && !evolutionLines.has(lineFilter)) evolutionLines.set(lineFilter, '');
  const metaCount = customerCount(isMeta);
  const evolutionCount = customerCount(isEvolution);

  const matchesFilters = c => {
    if (!matchesChannel(c) || (inboundRange && !inboundIds?.has(String(c.id)))) return false;
    if (activeTab === 'ai'     && c.agent_mode !== 'ai')    return false;
    if (activeTab === 'coordinating' && (c.agent_mode !== 'coordinating' || c.attention_state !== 'requires_human')) return false;
    if (activeTab === 'human'  && c.agent_mode !== 'human') return false;
    if (activeTab === 'unread' && !(c.unread_count > 0))    return false;
    if (activeTab === 'attention' && !['requires_human', 'bot_unanswered'].includes(c.attention_state)) return false;
    if (activeTab === 'hot'     && (!HOT_TEMPERATURES.includes(c.lead_temperature) || c.hot_lead_excluded || c.attention_state === 'no_response_needed')) return false;
    if (activeTab === 'stalled' && !isStalled(c))                          return false;
    return true;
  };
  const filtered = conversations.filter(c => {
    if (!matchesFilters(c)) return false;
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return (
      c.contact_name?.toLowerCase().includes(q) ||
      c.phone_number?.includes(q) ||
      (!inboundRange && c.last_message?.toLowerCase().includes(q))
    );
  }).sort((a, b) => {
    const draftPriority = (draftOrder.get(String(b.id)) || 0) - (draftOrder.get(String(a.id)) || 0);
    if (draftPriority) return draftPriority;
    const pinOrder = Number(!!b.is_pinned) - Number(!!a.is_pinned);
    if (pinOrder) return pinOrder;
    if (a.is_pinned && b.is_pinned) {
      const pinnedOrder = new Date(b.pinned_at || 0).getTime() - new Date(a.pinned_at || 0).getTime();
      if (pinnedOrder) return pinnedOrder;
    }
    if (activeTab === 'hot') {
      const temperatureOrder = hotPriority(b) - hotPriority(a);
      if (temperatureOrder) return temperatureOrder;
      const aHold = new Date(a.same_day_hold_until || 8640000000000000).getTime();
      const bHold = new Date(b.same_day_hold_until || 8640000000000000).getTime();
      if (aHold !== bHold) return aHold - bHold;
    }
    return new Date(b.last_message_at || 0).getTime() - new Date(a.last_message_at || 0).getTime();
  });
  const matchingConversations = inboundRange ? conversations.filter(matchesFilters) : [];
  const matchingById = new Map(matchingConversations.map(c => [String(c.id), c]));
  const visibleMessageResults = inboundRange
    ? msgResults.filter(r => matchingById.has(String(r.id)))
    : msgResults.filter(r => matchesChannel(conversations.find(c => String(c.id) === String(r.id)) || r));
  const filteredCustomers = groupInboxCustomers(filtered);
  const conversationById = new Map(conversations.map(c => [String(c.id), c]));
  const selectedLine = conversationById.get(String(selectedId));
  const selectedCustomerKey = selectedLine ? inboxCustomerKey(selectedLine) : null;
  const shownCustomers = new Set(filteredCustomers.keys());
  const additionalMessageResults = visibleMessageResults.filter(result => {
    const key = inboxCustomerKey(conversationById.get(String(result.id)) || result);
    if (shownCustomers.has(key)) return false;
    shownCustomers.add(key);
    return true;
  });
  const visibleRangeConversations = inboundRange
    ? [...filtered, ...visibleMessageResults.map(r => matchingById.get(String(r.id)))]
    : [];
  const visibleRangeIds = [...new Set(visibleRangeConversations.map(c => Number(c.id)))];
  const phones = new Set(visibleRangeConversations
    .map(c => String(c.phone_number || '').trim())
    .filter(phone => /^\+?\d[\d ()-]*$/.test(phone))
    .map(phone => phone.replace(/\D/g, '').replace(/^9\d{8}$/, number => '56' + number)));

  async function copyPhones() {
    try {
      await navigator.clipboard.writeText([...phones].sort().join('\n'));
      setCopyStatus('Números copiados');
    } catch {
      setCopyStatus('No se pudieron copiar los números.');
    }
  }

  async function exportDay() {
    const date = dateFields.from;
    if (!date || exporting) return;
    setExporting(true);
    setExportStatus('');
    try {
      const { data } = await api.get('/conversations/export-day', {
        params: { date },
        responseType: 'blob',
      });
      const url = URL.createObjectURL(data);
      const link = document.createElement('a');
      link.href = url;
      link.download = `resel-chats-${date}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setExportStatus(`Descarga iniciada para ${date}.`);
    } catch {
      setExportStatus('No se pudieron exportar los chats. Intenta nuevamente.');
    } finally {
      setExporting(false);
    }
  }

  function applyInboundRange(range) {
    setCopyStatus('');
    setExportStatus('');
    setMsgResults([]);
    setInboundRange(range);
  }

  const [triggering, setTriggering] = useState(false);

  const handleScanHotLeads = async () => {
    setScanning(true);
    try {
      const result = await api.post('/conversations/scan-hot-leads', { limit: 200 });
      const summary = result.data?.summary || {};
      alert(`Evaluación guardada sin cambiar conversaciones.\n\nHot anterior: ${summary.legacyHot || 0}\nCaliente propuesto: ${summary.hot || 0}\nMuy caliente propuesto: ${summary.very_hot || 0}\n\nID: ${result.data?.runId || '—'}`);
    } catch (e) { console.error(e); }
    finally { setScanning(false); }
  };

  const handleTriggerFollowUp = async () => {
    setTriggering(true);
    try {
      const r = await api.post('/conversations/trigger-follow-up');
      onRefresh();
      setActiveTab('stalled');
      if (r.data?.sent > 0) alert(`✅ Bot envió ${r.data.sent} mensaje(s) de seguimiento`);
      else alert('Sin conversaciones que necesiten seguimiento ahora mismo');
    } catch (e) { console.error(e); }
    finally { setTriggering(false); }
  };

  const openModal  = () => { setPhone(''); setName(''); setText(''); setError(''); setShowModal(true); };
  const closeModal = () => { if (!sending) setShowModal(false); };

  const handleSend = async () => {
    if (!phone.trim() || !text.trim()) { setError('Número y mensaje son requeridos'); return; }
    setSending(true); setError('');
    try {
      const result = await conversationsAPI.startConversation({ phone: phone.trim(), name: name.trim(), text: text.trim(), channelId: channelId || null });
      if (result.success) { setShowModal(false); onRefresh(); onSelect(result.data.conversationId); }
    } catch (err) {
      setError(err.response?.data?.message || err.response?.data?.error || 'No se pudo confirmar el envío. Revisa el chat antes de reenviar.');
    } finally { setSending(false); }
  };

  const handleMergeAllDuplicates = async () => {
    if (!window.confirm('¿Fusionar TODOS los duplicados? Esto busca todos los números guardados en distintos formatos (sin 56, con +, etc.) y los une en una sola conversación. No se pueden deshacer los cambios.')) return;
    setMergingAll(true); setMergeAllResult(null);
    try {
      const r = await api.post('/conversations/merge-duplicates');
      setMergeAllResult(r.data);
      onRefresh();
      // Refrescar diagnóstico si hay número buscado
      if (diagPhone.trim()) {
        const r2 = await api.get(`/conversations/search-by-phone?phone=${encodeURIComponent(diagPhone.trim())}`);
        setDiagResults(r2.data);
      }
    } catch (e) { alert('Error: ' + (e.response?.data?.error || e.message)); }
    finally { setMergingAll(false); }
  };

  const handleDiagSearch = async () => {
    if (!diagPhone.trim()) return;
    setDiagLoading(true); setDiagError(''); setDiagResults(null);
    try {
      const r = await api.get(`/conversations/search-by-phone?phone=${encodeURIComponent(diagPhone.trim())}`);
      setDiagResults(r.data);
    } catch (e) { setDiagError(e.response?.data?.error || e.message); }
    finally { setDiagLoading(false); }
  };

  const handleMergeInto = async (targetId, sourceId) => {
    if (!window.confirm('¿Fusionar esa conversación en esta? Los mensajes del número anterior quedarán aquí y esa conversación se borrará.')) return;
    setMergingId(sourceId);
    try {
      await api.post(`/conversations/merge-into/${targetId}`, { sourceId });
      // Refrescar resultados del diagnóstico
      const r = await api.get(`/conversations/search-by-phone?phone=${encodeURIComponent(diagPhone.trim())}`);
      setDiagResults(r.data);
      onRefresh();
    } catch (e) { alert('Error: ' + (e.response?.data?.error || e.message)); }
    finally { setMergingId(null); }
  };

  const inp = {
    width: '100%', backgroundColor: colors.bgHover, border: `1px solid ${colors.borderStrong}`,
    borderRadius: '8px', padding: '10px 12px', color: colors.textPrimary,
    fontSize: '14px', outline: 'none', boxSizing: 'border-box',
  };

  const fmtDate = (d) => d ? new Date(d).toLocaleDateString('es-CL', { day:'2-digit', month:'2-digit', year:'2-digit', hour:'2-digit', minute:'2-digit' }) : '—';

  return (
    <>
    {showRecovery && (
      <div style={{ position: 'fixed', inset: 0, backgroundColor: 'rgba(0,0,0,0.6)', display: 'grid', placeItems: 'center', zIndex: 2000 }}>
        <form onSubmit={handleRetryUnanswered} role="dialog" aria-modal="true" aria-labelledby="recover-bot-title"
          style={{ backgroundColor: colors.bgPanel, color: colors.textPrimary, border: `1px solid ${colors.border}`, borderRadius: 14, padding: 24, width: 'min(460px, 90vw)', maxHeight: '90vh', overflowY: 'auto', display: 'grid', gap: 14 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong id="recover-bot-title">{recoveryScope ? 'Responder chats filtrados' : 'Recuperar respuestas del bot'}</strong>
            <button type="button" aria-label="Cerrar" disabled={retrying} onClick={() => setShowRecovery(false)}><X size={16} /></button>
          </div>
          <p style={{ margin: 0, fontSize: 13 }}>
            {recoveryScope
              ? `Se recorrerán ${recoveryScope.length} chats del filtro activo, uno por uno. El bot enviará respuestas a las consultas pendientes que pueda atender. Mantén esta vista abierta hasta que termine.`
              : 'Usa esta acción después de una caída. Se revisarán hasta ocho mensajes alrededor de la consulta de cada chat de WhatsApp en el período seleccionado. Como contexto anterior se usan solo mensajes de las 24 horas previas. El bot responderá solo las consultas pendientes y omitirá los chats en modo humano.'}
          </p>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <label>Desde <input required type="date" value={recoveryDates.from} max={recoveryDates.to} disabled={retrying || Boolean(recoveryScope)}
              onChange={event => setRecoveryDates(dates => ({ ...dates, from: event.target.value }))} /></label>
            <label>Hasta <input required type="date" value={recoveryDates.to} min={recoveryDates.from} disabled={retrying || Boolean(recoveryScope)}
              onChange={event => setRecoveryDates(dates => ({ ...dates, to: event.target.value }))} /></label>
          </div>
          <label style={{ display: 'grid', gap: 5 }}>
            Contexto para clientes interesados (opcional)
            <textarea rows={3} maxLength={300} disabled={retrying} value={recoveryContext}
              onChange={event => setRecoveryContext(event.target.value)}
              placeholder="Por ejemplo: Hoy estamos despachando huevitos, aceitunas y manjar." />
            <small>Escribe el mensaje como quieres que lo reciba el cliente. El bot lo añade si encaja con la consulta de compra.</small>
          </label>
          <button type="submit" disabled={retrying}>{retrying ? 'Recuperando respuestas…' : 'Analizar y responder'}</button>
          {retryResult && (
            <div role="status" style={{ fontSize: 13 }}>
              <div>{retryResult.reviewed}{recoveryScope ? ` de ${recoveryScope.length}` : ''} revisados · {retryResult.sent} enviados · {retryResult.reviewed - retryResult.sent - retryResult.failed} omitidos · {retryResult.failed} con error</div>
              {Object.keys(retryResult.reasons).length > 0 && (
                <details>
                  <summary>Motivos de omisión o error</summary>
                  <ul>{Object.entries(retryResult.reasons).map(([reason, count]) => <li key={reason}>{count} · {reason}</li>)}</ul>
                </details>
              )}
              {retryResult.manual.length > 0 && (
                <details open>
                  <summary>{retryResult.manual.length} chats requieren revisión</summary>
                  <ul>{retryResult.manual.map(item => (
                    <li key={item.conversationId}>
                      <button type="button" disabled={retrying} onClick={() => {
                        const conversation = conversations.find(candidate => Number(candidate.id) === Number(item.conversationId));
                        if (conversation) { onSelect(conversation.id); setShowRecovery(false); }
                      }}>{item.name || item.phone}</button>
                      {' · '}{item.label}
                    </li>
                  ))}</ul>
                </details>
              )}
              {retryResult.error && <div style={{ color: colors.dangerSoft }}>{retryResult.error}</div>}
            </div>
          )}
        </form>
      </div>
    )}

    {/* Modal diagnóstico de número */}
    {showDiagModal && (
      <div style={{ position: 'fixed', inset: 0, backgroundColor: 'rgba(0,0,0,0.6)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 2000 }}
        onClick={() => setShowDiagModal(false)}>
        <div onClick={e => e.stopPropagation()}
          style={{ backgroundColor: colors.bgPanel, borderRadius: '14px', padding: '24px', width: '480px', maxWidth: '95vw',
            maxHeight: '80vh', display: 'flex', flexDirection: 'column', gap: '14px', boxShadow: '0 20px 60px rgba(0,0,0,0.4)',
            border: `1px solid ${colors.border}`, overflowY: 'auto' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Stethoscope size={18} color={colors.green} />
              <span style={{ fontWeight: 700, fontSize: '16px', color: colors.textPrimary }}>Diagnosticar número</span>
            </div>
            <button onClick={() => setShowDiagModal(false)} style={{ background: 'none', border: 'none', cursor: 'pointer', color: colors.textSecondary }}><X size={18} /></button>
          </div>
          <p style={{ margin: 0, fontSize: '13px', color: colors.textSecondary }}>
            Busca todas las conversaciones de un número en cualquier formato (+56, 56, sin prefijo). Si hay duplicados, podés fusionarlos aquí.
          </p>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '10px 12px',
            backgroundColor: colors.bgApp, borderRadius: '8px', border: `1px solid ${colors.border}` }}>
            <div style={{ flex: 1, fontSize: '12px', color: colors.textSecondary }}>
              <strong style={{ color: colors.textPrimary }}>Fusión masiva</strong> — une todos los duplicados de la org de una vez (9-digit sin 56, con +, etc.)
            </div>
            <button onClick={handleMergeAllDuplicates} disabled={mergingAll}
              style={{ flexShrink: 0, padding: '6px 12px', borderRadius: '7px', border: `1px solid ${colors.amberStrong}`,
                backgroundColor: 'transparent', color: mergingAll ? colors.textMuted : '#d97706',
                fontSize: '12px', fontWeight: 600, cursor: mergingAll ? 'not-allowed' : 'pointer',
                display: 'flex', alignItems: 'center', gap: '5px' }}>
              {mergingAll ? <Loader size={12} style={{ animation: 'spin 1s linear infinite' }} /> : <GitMerge size={12} />}
              {mergingAll ? 'Fusionando...' : 'Fusionar todos'}
            </button>
          </div>
          {mergeAllResult && (
            <div style={{ padding: '8px 12px', borderRadius: '8px', backgroundColor: colors.bgAccent || colors.success + '18',
              border: `1px solid ${colors.success}44`, fontSize: '12px', color: colors.green, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              ✅ Se fusionaron {mergeAllResult.mergedConversations} conversación(es) duplicada(s)
              <button onClick={() => setMergeAllResult(null)} style={{ background: 'none', border: 'none', cursor: 'pointer', color: colors.green }}><X size={12} /></button>
            </div>
          )}
          <div style={{ display: 'flex', gap: '8px' }}>
            <input
              type="tel" placeholder="56987249069 ó 987249069 ó +56987249069" value={diagPhone}
              onChange={e => setDiagPhone(e.target.value)}
              onKeyDown={e => e.key === 'Enter' && handleDiagSearch()}
              style={{ flex: 1, padding: '9px 12px', borderRadius: '8px', border: `1px solid ${colors.borderStrong}`,
                backgroundColor: colors.bgApp, color: colors.textPrimary, fontSize: '14px', outline: 'none' }}
              autoFocus />
            <button onClick={handleDiagSearch} disabled={diagLoading}
              style={{ padding: '9px 16px', borderRadius: '8px', border: 'none', backgroundColor: colors.green,
                color: 'white', fontWeight: 600, fontSize: '13px', cursor: diagLoading ? 'not-allowed' : 'pointer',
                display: 'flex', alignItems: 'center', gap: '6px' }}>
              {diagLoading ? <Loader size={14} style={{ animation: 'spin 1s linear infinite' }} /> : <Search size={14} />}
              Buscar
            </button>
          </div>
          {diagError && <div style={{ padding: '10px 12px', borderRadius: '8px', backgroundColor: '#2d1a1a', color: colors.dangerSoft, fontSize: '13px' }}>{diagError}</div>}

          {diagResults && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <div style={{ fontSize: '13px', color: colors.textSecondary }}>
                Variantes buscadas: {diagResults.variants.map(v => <code key={v} style={{ marginLeft: 4, fontSize: '11px', backgroundColor: colors.bgApp, padding: '1px 5px', borderRadius: '4px' }}>{v}</code>)}
              </div>
              {diagResults.conversations.length === 0 ? (
                <div style={{ textAlign: 'center', padding: '20px', color: colors.textMuted, fontSize: '13px' }}>No se encontraron conversaciones para este número.</div>
              ) : (
                <>
                  {diagResults.conversations.length > 1 && (
                    <div style={{ padding: '8px 12px', borderRadius: '8px', backgroundColor: colors.amberStrong + '18', border: `1px solid ${colors.amberStrong}44`, fontSize: '12px', color: '#d97706' }}>
                      ⚠️ Se encontraron {diagResults.conversations.length} conversaciones — hay duplicados. Fusioná las más antiguas en la más nueva.
                    </div>
                  )}
                  {diagResults.conversations.map((conv, idx) => (
                    <div key={conv.id} style={{ border: `1px solid ${idx === 0 ? colors.green : colors.border}`,
                      borderRadius: '10px', padding: '12px 14px', backgroundColor: colors.bgApp }}>
                      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '8px' }}>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontWeight: 600, fontSize: '14px', color: colors.textPrimary }}>
                            {conv.contact_name && conv.contact_name !== 'Cliente' ? conv.contact_name : '(sin nombre)'}
                            {idx === 0 && <span style={{ marginLeft: 6, fontSize: '10px', backgroundColor: colors.green + '22', color: colors.green, borderRadius: '20px', padding: '1px 7px', fontWeight: 700 }}>MÁS RECIENTE</span>}
                          </div>
                          <div style={{ fontSize: '11px', color: colors.textSecondary, marginTop: '2px' }}>
                            📱 {conv.phone_number} · ID #{conv.id}
                          </div>
                          <div style={{ fontSize: '11px', color: colors.textSecondary, marginTop: '2px', display: 'flex', gap: '10px' }}>
                            <span>💬 {conv.message_count} mensajes</span>
                            <span>📅 {fmtDate(conv.first_message_at)} → {fmtDate(conv.last_message_at)}</span>
                          </div>
                        </div>
                        {idx > 0 && (
                          <button
                            onClick={() => handleMergeInto(diagResults.conversations[0].id, conv.id)}
                            disabled={mergingId === conv.id}
                            title={`Fusionar en conversación #${diagResults.conversations[0].id}`}
                            style={{ flexShrink: 0, padding: '6px 10px', borderRadius: '7px', border: `1px solid ${colors.amberStrong}`,
                              backgroundColor: 'transparent', color: '#d97706', fontSize: '11px', fontWeight: 600,
                              cursor: mergingId === conv.id ? 'not-allowed' : 'pointer',
                              display: 'flex', alignItems: 'center', gap: '4px' }}>
                            {mergingId === conv.id ? <Loader size={11} style={{ animation: 'spin 1s linear infinite' }} /> : <GitMerge size={11} />}
                            {mergingId === conv.id ? 'Fusionando...' : 'Fusionar aquí'}
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </>
              )}
            </div>
          )}
          <style>{`@keyframes spin{to{transform:rotate(360deg)}}`}</style>
        </div>
      </div>
    )}

    {/* Modal nueva conversación */}
    {showModal && (
      <div style={{
        position: 'fixed', inset: 0, backgroundColor: 'rgba(0,0,0,0.5)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000,
      }} onClick={closeModal}>
        <div style={{
          backgroundColor: colors.bgPanel, borderRadius: '12px', padding: '24px',
          width: '360px', boxShadow: '0 20px 60px rgba(0,0,0,0.3)',
          border: `1px solid ${colors.border}`,
        }} onClick={e => e.stopPropagation()}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '20px' }}>
            <span style={{ fontWeight: 600, fontSize: '16px', color: colors.textPrimary }}>Nueva conversación</span>
            <button onClick={closeModal} style={{ background: 'none', border: 'none', color: colors.textSecondary, cursor: 'pointer', padding: '4px' }}>
              <X size={18} />
            </button>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div>
              {channels.length > 0 && <>
                <label style={{ fontSize: '12px', color: colors.textSecondary, marginBottom: '6px', display: 'block' }}>Enviar desde *</label>
                <select value={channelId} onChange={e => setChannelId(e.target.value)} style={inp}>
                  {channels.map(ch => <option key={ch.id} value={ch.id}>{ch.name}{ch.phone_number ? ` · ${ch.phone_number}` : ''}{ch.is_default ? ' · predeterminado' : ''}</option>)}
                </select>
              </>}
            </div>
            <div>
              <label style={{ fontSize: '12px', color: colors.textSecondary, marginBottom: '6px', display: 'block' }}>Número de teléfono *</label>
              <input type="tel" placeholder="56912345678" value={phone} onChange={e => setPhone(e.target.value)} style={inp} autoFocus />
              <span style={{ fontSize: '11px', color: colors.textSecondary, marginTop: '4px', display: 'block' }}>Con código de país, sin + (ej: 56912345678)</span>
            </div>
            <div>
              <label style={{ fontSize: '12px', color: colors.textSecondary, marginBottom: '6px', display: 'block' }}>Nombre (opcional)</label>
              <input type="text" placeholder="Juan Pérez" value={name} onChange={e => setName(e.target.value)} style={inp} />
            </div>
            <div>
              <label style={{ fontSize: '12px', color: colors.textSecondary, marginBottom: '6px', display: 'block' }}>Mensaje *</label>
              <textarea placeholder="Escribe el mensaje..." value={text} onChange={e => setText(e.target.value)} rows={3}
                style={{ ...inp, resize: 'vertical', fontFamily: 'inherit' }}
                onKeyDown={e => { if (e.key === 'Enter' && e.ctrlKey) handleSend(); }} />
              <span style={{ fontSize: '11px', color: colors.textSecondary, marginTop: '4px', display: 'block' }}>Ctrl+Enter para enviar</span>
            </div>
            {error && (
              <div style={{ backgroundColor: colors.bgApp, border: `1px solid ${colors.red}66`, borderRadius: '8px', padding: '10px 12px', color: colors.red, fontSize: '13px' }}>
                {error}
              </div>
            )}
            <button onClick={handleSend} disabled={sending}
              style={{
                backgroundColor: sending ? colors.bgHover : colors.green, color: 'white',
                border: 'none', borderRadius: '8px', padding: '12px', fontSize: '14px', fontWeight: 600,
                cursor: sending ? 'not-allowed' : 'pointer',
                display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px',
              }}>
              <Send size={16} />
              {sending ? 'Enviando...' : 'Enviar mensaje'}
            </button>
          </div>
        </div>
      </div>
    )}

    <div style={{
      width: isMobile ? '100%' : '320px',
      minWidth: isMobile ? 'unset' : '260px',
      height: '100%',
      backgroundColor: colors.bgSub, borderRight: isMobile ? 'none' : `1px solid ${colors.border}`,
      display: 'flex', flexDirection: 'column', flexShrink: 0,
    }}>
      {/* Header */}
      <div style={{
        padding: '12px 16px', backgroundColor: colors.bgPanel,
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        minHeight: '52px', borderBottom: `1px solid ${colors.border}`,
      }}>
        <span style={{ fontWeight: 600, fontSize: '15px', color: colors.textPrimary }}>Conversaciones</span>
        <div style={{ display: 'flex', gap: '4px' }}>
          <button onClick={openModal}
            style={{ background: 'none', color: colors.textSecondary, padding: '6px', borderRadius: '50%', display: 'flex', alignItems: 'center', border: 'none', cursor: 'pointer' }}
            onMouseEnter={e => { e.currentTarget.style.background = colors.bgHover; e.currentTarget.style.color = colors.textPrimary; }}
            onMouseLeave={e => { e.currentTarget.style.background = 'none'; e.currentTarget.style.color = colors.textSecondary; }}
            title="Nueva conversación"><Plus size={18} /></button>
          <button onClick={() => { setShowDiagModal(true); setDiagPhone(''); setDiagResults(null); setDiagError(''); }}
            style={{ background: 'none', color: colors.textSecondary, padding: '6px', borderRadius: '50%', display: 'flex', alignItems: 'center', border: 'none', cursor: 'pointer' }}
            onMouseEnter={e => { e.currentTarget.style.background = colors.bgHover; e.currentTarget.style.color = colors.textPrimary; }}
            onMouseLeave={e => { e.currentTarget.style.background = 'none'; e.currentTarget.style.color = colors.textSecondary; }}
            title="Diagnosticar número (chats perdidos)"><Stethoscope size={16} /></button>
          {canImportHistory && <button type="button" onClick={() => setShowHistoryImport(true)}
            aria-label="Importar historial de WhatsApp" title="Importar historial de WhatsApp"
            style={{ background: 'none', color: colors.textSecondary, padding: '6px', border: 'none', cursor: 'pointer', display: 'flex' }}>
            <Upload size={16} />
          </button>}
          {showHistoryImport && <WhatsAppHistoryImport onClose={() => setShowHistoryImport(false)} onImported={onRefresh} />}
          <button type="button" onClick={() => openRecovery()}
            aria-label="Recuperar respuestas del bot" title="Recuperar respuestas del bot"
            style={{ background: 'none', color: colors.textSecondary, padding: '6px', border: 'none', cursor: 'pointer', display: 'flex' }}>
            <RotateCcw size={16} />
          </button>
          <button onClick={() => {
            onRefresh();
            if (inboundRange) applyInboundRange({ ...inboundRange });
          }}
            style={{ background: 'none', color: colors.textSecondary, padding: '6px', borderRadius: '50%', display: 'flex', alignItems: 'center', border: 'none', cursor: 'pointer' }}
            onMouseEnter={e => { e.currentTarget.style.background = colors.bgHover; e.currentTarget.style.color = colors.textPrimary; }}
            onMouseLeave={e => { e.currentTarget.style.background = 'none'; e.currentTarget.style.color = colors.textSecondary; }}
            title="Actualizar"><RefreshCw size={16} /></button>
        </div>
      </div>

      {/* Buscador */}
      <div style={{ padding: '8px 12px 4px', backgroundColor: colors.bgSub }}>
        <div style={{ backgroundColor: colors.bgPanel, borderRadius: '8px', display: 'flex', alignItems: 'center', padding: '8px 12px', gap: '8px', border: `1px solid ${colors.border}` }}>
          {msgLoading ? <Loader size={16} color={colors.textSecondary} style={{ animation: 'spin 1s linear infinite', flexShrink: 0 }} /> : <Search size={16} color={colors.textSecondary} />}
          <input type="text" placeholder="Buscar conversación o mensaje..." value={search} onChange={e => setSearch(e.target.value)}
            style={{ background: 'none', border: 'none', color: colors.textPrimary, fontSize: '14px', flex: 1, outline: 'none' }} />
          {search && <button onClick={() => setSearch('')} style={{ background: 'none', border: 'none', cursor: 'pointer', color: colors.textSecondary, padding: '0', display: 'flex' }}><X size={14} /></button>}
        </div>
      </div>

      <details open={inboundRange ? true : undefined} style={{ padding: '4px 12px', color: colors.textSecondary, fontSize: '12px' }}>
        <summary style={{ cursor: 'pointer' }}>Mensajes entrantes por fecha</summary>
        <form style={{ display: 'grid', gap: '6px', paddingTop: '6px' }} onSubmit={event => {
          event.preventDefault();
          applyInboundRange({ ...dateFields });
        }}>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <label>Desde<br /><input type="date" required max={dateFields.to || undefined} value={dateFields.from}
              onChange={event => setDateFields({ ...dateFields, from: event.target.value })} /></label>
            <label>Hasta<br /><input type="date" required min={dateFields.from || undefined} value={dateFields.to}
              onChange={event => setDateFields({ ...dateFields, to: event.target.value })} /></label>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
            <button type="submit" disabled={!dateFields.from || !dateFields.to || dateFields.from > dateFields.to}>Aplicar</button>
            {inboundRange && <button type="button" onClick={() => {
              setDateFields({ from: '', to: '' });
              applyInboundRange(null);
            }}>Quitar filtro</button>}
            {inboundRange && !loading && !msgLoading && visibleRangeIds.length > 0 && (
              <button type="button" disabled={retrying} onClick={() => openRecovery(visibleRangeIds)}>
                Responder chats filtrados ({visibleRangeIds.length})
              </button>
            )}
            {inboundRange && !loading && !msgLoading && phones.size > 0 && <button type="button" onClick={copyPhones}>Copiar {phones.size} números</button>}
          </div>
          <div>
            <button type="button" onClick={exportDay} disabled={!dateFields.from || exporting}>
              {exporting ? 'Exportando…' : 'Exportar día (Desde)'}
            </button>
          </div>
          {exportStatus && <div role="status">{exportStatus}</div>}
          {inboundRange && <div role="status">{rangeLoading ? 'Consultando mensajes entrantes…'
            : rangeResult.error ? 'No se pudo consultar el período. Pulsa Aplicar para reintentar.'
            : copyStatus || `${inboundIds.size} chats en el período · hora de Chile`}</div>}
        </form>
      </details>

      {/* Filtro por proveedor de WhatsApp — se combina con los filtros de estado */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: '6px',
        padding: '4px 12px 2px', backgroundColor: colors.bgSub,
      }}>
        <span style={{ fontSize: '10px', fontWeight: 700, color: colors.textMuted, textTransform: 'uppercase', letterSpacing: '0.04em', marginRight: '2px' }}>
          Canal
        </span>
        {[
          { key: 'all', label: 'Todos', count: customers.size },
          { key: 'meta', label: 'Meta', count: metaCount },
          { key: 'evolution', label: 'Evolution', count: evolutionCount },
        ].map(provider => {
          const active = providerFilter === provider.key;
          const accent = provider.key === 'evolution' ? '#3b82f6' : colors.green;
          return (
            <button key={provider.key} onClick={() => setProviderFilter(provider.key)}
              aria-pressed={active}
              style={{
                padding: '4px 9px', borderRadius: '14px',
                border: `1px solid ${active ? accent : colors.border}`,
                backgroundColor: active ? `${accent}22` : colors.bgPanel,
                color: active ? accent : colors.textSecondary,
                fontSize: '11px', fontWeight: active ? 700 : 500,
                cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '4px',
              }}>
              <span>{provider.label}</span>
              <span style={{ fontSize: '9px', opacity: 0.85 }}>{provider.count}</span>
            </button>
          );
        })}
      </div>

      {providerFilter === 'evolution' && (
        <div style={{ padding: '4px 12px', backgroundColor: colors.bgSub }}>
          <select
            aria-label="Número de WhatsApp de Evolution"
            value={evolutionPhone}
            onChange={event => {
              setEvolutionPhone(event.target.value);
              setCopyStatus('');
            }}
            style={{
              width: '100%', padding: '4px 8px', borderRadius: '8px',
              border: `1px solid ${colors.border}`, backgroundColor: colors.bgPanel,
              color: colors.textSecondary, fontSize: '12px',
            }}
          >
            <option value="">Todos los números de Evolution</option>
            {[...evolutionLines.keys()].sort().map(phone => {
              const name = evolutionLines.get(phone);
              return <option key={phone} value={phone}>+{phone}{name ? ` · ${name}` : ''}</option>;
            })}
          </select>
        </div>
      )}

      {/* Chips de filtro — scrollable horizontal, estilo WhatsApp */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: '6px',
        padding: '6px 12px 8px', overflowX: 'auto',
        backgroundColor: colors.bgSub,
        scrollbarWidth: 'none', msOverflowStyle: 'none',
      }}>
        {[
          { key: 'all',     label: 'Todos',      count: customers.size, color: colors.green,   dot: null },
          { key: 'attention', label: '⚠️ Requiere atención', count: attentionCount, color: '#dc2626', dot: attentionCount > 0 },
          { key: 'unread',  label: 'No leídos',  count: unreadCount,          color: colors.dangerSoft,      dot: null },
          { key: 'hot',     label: '🔥 Hot',     count: hotCount,             color: '#f97316',      dot: null },
          { key: 'stalled', label: '⏳ Seguimiento', count: stalledCount,      color: colors.purpleSoft,      dot: null },
          { key: 'ai',      label: '✨ Diva',    count: aiCount,              color: colors.green,   dot: null },
          { key: 'coordinating', label: '💬 Coordinando', count: coordinatingCount, color: colors.purpleSoft, dot: coordinatingCount > 0 },
          { key: 'human',   label: '👤 Humano',  count: humanCount,           color: colors.yellow,  dot: humanUnread > 0 },
        ].map(tab => {
          const active = activeTab === tab.key;
          return (
            <button key={tab.key} onClick={() => setActiveTab(tab.key)}
              style={{
                flexShrink: 0,
                padding: '5px 12px', borderRadius: '20px',
                border: active ? 'none' : `1px solid ${colors.border}`,
                backgroundColor: active ? tab.color : colors.bgPanel,
                color: active ? '#fff' : colors.textSecondary,
                fontSize: '12px', fontWeight: active ? 700 : 400,
                cursor: 'pointer', position: 'relative',
                display: 'flex', alignItems: 'center', gap: '5px',
                transition: 'all 0.15s', whiteSpace: 'nowrap',
                boxShadow: active ? `0 2px 8px ${tab.color}44` : 'none',
              }}>
              <span>{tab.label}</span>
              {tab.count > 0 && (
                <span style={{
                  backgroundColor: active ? 'rgba(255,255,255,0.3)' : colors.bgHover,
                  color: active ? '#fff' : colors.textSecondary,
                  borderRadius: '10px', padding: '0 5px',
                  fontSize: '10px', fontWeight: 700, minWidth: '16px', textAlign: 'center',
                }}>{tab.count}</span>
              )}
              {tab.dot && (
                <span style={{ position: 'absolute', top: '-2px', right: '-2px', width: '7px', height: '7px', borderRadius: '50%', backgroundColor: colors.danger, border: `1px solid ${colors.bgSub}` }} />
              )}
            </button>
          );
        })}

        {/* Botones de acción IA — solo visibles en el tab correspondiente */}
        {activeTab === 'hot' && (
          <button onClick={handleScanHotLeads} disabled={scanning}
            style={{ flexShrink: 0, padding: '5px 10px', borderRadius: '20px', border: `1px solid #f97316`, backgroundColor: 'transparent', color: scanning ? colors.textMuted : '#f97316', fontSize: '11px', fontWeight: 600, cursor: scanning ? 'not-allowed' : 'pointer', display: 'flex', alignItems: 'center', gap: '4px' }}>
            {scanning ? <Loader size={10} /> : <Flame size={10} />}
            {scanning ? 'Evaluando...' : 'Evaluar 200'}
          </button>
        )}
        {activeTab === 'stalled' && (
          <button onClick={handleTriggerFollowUp} disabled={triggering}
            style={{ flexShrink: 0, padding: '5px 10px', borderRadius: '20px', border: `1px solid ${colors.purpleSoft}`, backgroundColor: 'transparent', color: triggering ? colors.textMuted : colors.purpleSoft, fontSize: '11px', fontWeight: 600, cursor: triggering ? 'not-allowed' : 'pointer', display: 'flex', alignItems: 'center', gap: '4px' }}>
            {triggering ? <Loader size={10} /> : <span style={{fontSize:'10px'}}>🤖</span>}
            {triggering ? 'Enviando...' : 'Bot seguimiento'}
          </button>
        )}
      </div>

      {/* Lista */}
      <ConversationList draftOrder={draftOrder} viewKey={JSON.stringify([providerFilter, lineFilter, activeTab, search, inboundRange?.from, inboundRange?.to])}>
        {(loading && conversations.length === 0) || rangeLoading ? (
          <div style={{ textAlign: 'center', padding: '40px', color: colors.textSecondary, fontSize: '14px' }}>Cargando...</div>
        ) : filtered.length === 0 && visibleMessageResults.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '40px', color: colors.textSecondary }}>
            <MessageSquare size={40} color={colors.textMuted} style={{ marginBottom: '12px' }} />
            <div style={{ fontSize: '14px' }}>{rangeResult?.error && inboundRange ? 'Consulta no disponible' : search || inboundRange || lineFilter ? 'Sin resultados' : 'Sin conversaciones aún'}</div>
          </div>
        ) : (
          <>
            {[...filteredCustomers].map(([key, { latest, conversations: matchingLines }]) => {
              const { unreadCount } = customers.get(key);
              const draftLine = matchingLines.find(line => draftOrder.has(String(line.id)));
              return (
                <ConversationItem
                  key={key}
                  conversation={{ ...latest, is_pinned: matchingLines.some(line => line.is_pinned), unread_count: unreadCount }}
                  draftConversationId={draftLine?.id}
                  drafts={drafts}
                  now={clockNow}
                  selected={key === selectedCustomerKey}
                  onClick={() => onSelect(latest.id)}
                />
              );
            })}

            {/* Resultados de búsqueda en mensajes */}
            {search.trim().length >= 2 && (
              <>
                {/* Separador solo si hay resultados de conversaciones arriba */}
                {filtered.length > 0 && additionalMessageResults.length > 0 && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '8px 14px 4px' }}>
                    <div style={{ flex: 1, height: '1px', backgroundColor: colors.border }} />
                    <span style={{ fontSize: '10px', color: colors.textMuted, fontWeight: 600, textTransform: 'uppercase', whiteSpace: 'nowrap' }}>Mensajes</span>
                    <div style={{ flex: 1, height: '1px', backgroundColor: colors.border }} />
                  </div>
                )}
                {/* Mostrar resultados de mensajes que no aparecen ya en la lista normal */}
                {additionalMessageResults.map(r => {
                    const q = search.trim().toLowerCase();
                    const content = r.matched_content || '';
                    const idx = content.toLowerCase().indexOf(q);
                    let snippet = content;
                    if (idx >= 0) {
                      const start = Math.max(0, idx - 30);
                      const end   = Math.min(content.length, idx + q.length + 50);
                      snippet = (start > 0 ? '...' : '') + content.slice(start, end) + (end < content.length ? '...' : '');
                    }
                    const parts = snippet.split(new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi'));
                    const name = r.contact_name && r.contact_name !== r.phone_number ? r.contact_name : r.phone_number;
                    const initials = name.split(' ').map(w => w[0]).join('').substring(0, 2).toUpperCase();
                    const resultCustomerKey = inboxCustomerKey(conversationById.get(String(r.id)) || r);
                    const isSelected = resultCustomerKey === selectedCustomerKey;
                    return (
                      <div key={resultCustomerKey} data-conversation-id={r.id} onClick={() => onSelect(r.id)}
                        style={{ padding: '10px 14px', cursor: 'pointer', borderBottom: `1px solid ${colors.border}`,
                          backgroundColor: isSelected ? colors.bgHover : 'transparent',
                          transition: 'background 0.1s',
                        }}
                        onMouseEnter={e => { if (!isSelected) e.currentTarget.style.backgroundColor = colors.bgHover; }}
                        onMouseLeave={e => { if (!isSelected) e.currentTarget.style.backgroundColor = 'transparent'; }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                          <div style={{ width: '36px', height: '36px', borderRadius: '50%', backgroundColor: colors.tealSoft, flexShrink: 0,
                            display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 600, color: 'white', fontSize: '12px' }}>
                            {initials}
                          </div>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ fontWeight: 600, fontSize: '13px', color: colors.textPrimary,
                              whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{name}</div>
                            <div style={{ fontSize: '11px', color: colors.textSecondary, marginTop: '2px', lineHeight: '1.4',
                              display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
                              {r.direction === 'inbound' ? '← ' : '→ '}
                              {parts.map((p, i) =>
                                p.toLowerCase() === q
                                  ? <mark key={i} style={{ backgroundColor: colors.amberStrong + '55', color: colors.textPrimary, borderRadius: '2px', padding: '0 1px' }}>{p}</mark>
                                  : <span key={i}>{p}</span>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                {visibleMessageResults.filter(r => !filtered.find(f => f.id === r.id)).length === 0 && filtered.length === 0 && !msgLoading && (
                  <div style={{ textAlign: 'center', padding: '30px', color: colors.textSecondary }}>
                    <MessageSquare size={32} color={colors.textMuted} style={{ marginBottom: '8px' }} />
                    <div style={{ fontSize: '13px' }}>Sin resultados</div>
                  </div>
                )}
              </>
            )}
          </>
        )}
      </ConversationList>

      {/* Footer */}
      <div style={{
        padding: '8px 16px', backgroundColor: colors.bgPanel,
        borderTop: `1px solid ${colors.border}`, fontSize: '11px',
        color: colors.textSecondary, textAlign: 'center',
      }}>
        {inboxLoadFailed ? (
          <button type="button" onClick={onRefresh} style={{ border: 0, background: 'none', color: colors.textSecondary, cursor: 'pointer' }}>
            Reintentar carga de conversaciones
          </button>
        ) : loading && customers.size > 0 ? 'Cargando más conversaciones…' : (
          <>{customers.size} {customers.size === 1 ? 'cliente' : 'clientes'}</>
        )}
      </div>
    </div>
    </>
  );
}
