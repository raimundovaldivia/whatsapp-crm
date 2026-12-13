import { useEffect, useRef, useState } from 'react';
import { BarChart3, Facebook, Instagram, Link2, Loader, MessageCircle, RefreshCw, Send, Unplug, Upload } from 'lucide-react';
import { conversationsAPI, metaAPI } from '../utils/api.js';
import { useTheme } from '../theme.js';
import { crmOrderLabel } from '../utils/order-reference.js';
import StoriesTab from './StoriesTab.jsx';
import { readSocialImage } from '../utils/social-image.js';
import { createSocialPublisher, SOCIAL_NAMES, socialTargets, validateSocialDraft } from '../utils/social-publish.js';

const tabs = [
  ['conexion', 'Conexión', Link2],
  ['mensajes', 'Mensajes', MessageCircle],
  ['comentarios', 'Comentarios', MessageCircle],
  ['contenido', 'Contenido', Upload],
  ['historias', 'Historias', Instagram],
  ['ads', 'Anuncios', BarChart3],
];

function Card({ children, colors, style }) {
  return <div style={{ background: colors.bgPanel, border: `1px solid ${colors.border}`, borderRadius: 12, padding: 18, ...style }}>{children}</div>;
}

function ErrorBox({ children }) {
  if (!children) return null;
  return <div style={{ padding: 10, borderRadius: 8, color: '#fca5a5', background: '#7f1d1d33', fontSize: 13 }}>{children}</div>;
}

export default function SocialPanel({ storeName = 'tu tienda' }) {
  const { colors } = useTheme();
  const [active, setActive] = useState('conexion');
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = async () => {
    setLoading(true); setError('');
    try { setStatus(await metaAPI.status()); }
    catch (e) { setError(e.response?.data?.error || e.message); }
    finally { setLoading(false); }
  };
  useEffect(() => { load(); }, []);

  const connect = async () => {
    try { window.location.assign(await metaAPI.authUrl()); }
    catch (e) { setError(e.response?.data?.error || e.message); }
  };

  return (
    <div style={{ flex: 1, overflow: 'auto', background: colors.bgApp, padding: '28px 32px' }}>
      <div style={{ maxWidth: 980, margin: '0 auto' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16, marginBottom: 22 }}>
          <div>
            <h1 style={{ margin: 0, color: colors.textPrimary, fontSize: 22 }}>Facebook e Instagram</h1>
            <p style={{ color: colors.textSecondary, margin: '5px 0 0', fontSize: 13 }}>Mensajes, publicaciones y rendimiento de anuncios de {storeName}.</p>
          </div>
          {status?.connected && <span style={{ color: colors.green, fontSize: 12 }}>● Meta conectado</span>}
        </div>

        <div style={{ display: 'flex', gap: 5, overflowX: 'auto', marginBottom: 18 }}>
          {tabs.map(([key, label, Icon]) => <button key={key} onClick={() => setActive(key)} style={{ border: `1px solid ${active === key ? colors.green : colors.border}`, background: active === key ? `${colors.green}18` : colors.bgPanel, color: active === key ? colors.green : colors.textSecondary, borderRadius: 9, padding: '9px 13px', display: 'flex', gap: 7, alignItems: 'center', cursor: 'pointer', whiteSpace: 'nowrap' }}><Icon size={15} />{label}</button>)}
        </div>

        <ErrorBox>{error}</ErrorBox>
        {loading ? <div style={{ padding: 40, color: colors.textSecondary, textAlign: 'center' }}><Loader size={22} /> Cargando…</div> : (
          <>
            {active === 'conexion' && <ConnectionTab status={status} connect={connect} reload={load} colors={colors} setError={setError} storeName={storeName} />}
            {active === 'mensajes' && <MessagesTab connected={status?.connected} connect={connect} colors={colors} />}
            {active === 'comentarios' && <CommentsTab connected={status?.connected} connect={connect} colors={colors} />}
            {active === 'contenido' && <ContentTab connected={status?.connected} connection={status?.connection} connect={connect} colors={colors} />}
            {active === 'historias' && <StoriesTab connected={status?.connected} colors={colors} />}
            {active === 'ads' && <AdsTab connected={status?.connected} connect={connect} colors={colors} />}
          </>
        )}
      </div>
    </div>
  );
}

function ConnectionTab({ status, connect, reload, colors, setError, storeName }) {
  const c = status?.connection;
  const [assets, setAssets] = useState(null);
  const [pageId, setPageId] = useState(c?.page_id || '');
  const [adAccountId, setAdAccountId] = useState(c?.ad_account_id || '');
  const [saving, setSaving] = useState(false);
  const [autoMessages, setAutoMessages] = useState(!!c?.auto_reply_messages);
  const [autoComments, setAutoComments] = useState(!!c?.auto_reply_comments);
  useEffect(() => {
    if (status?.connected) metaAPI.assets().then(setAssets).catch(e => setError(e.response?.data?.error || e.message));
  }, [status?.connected]);
  useEffect(() => {
    setAutoMessages(!!c?.auto_reply_messages);
    setAutoComments(!!c?.auto_reply_comments);
  }, [c?.auto_reply_messages, c?.auto_reply_comments]);
  const saveAssets = async () => {
    setSaving(true);
    try { await metaAPI.selectAssets({ pageId, adAccountId }); await reload(); }
    catch (e) { setError(e.response?.data?.error || e.message); }
    finally { setSaving(false); }
  };
  const disconnect = async () => {
    if (!window.confirm('¿Desconectar Facebook e Instagram de este CRM?')) return;
    try { await metaAPI.disconnect(); await reload(); }
    catch (e) { setError(e.response?.data?.error || e.message); }
  };
  const saveAutomation = async () => {
    setSaving(true);
    try { await metaAPI.automation({ autoReplyMessages: autoMessages, autoReplyComments: autoComments }); await reload(); }
    catch (e) { setError(e.response?.data?.error || e.message); }
    finally { setSaving(false); }
  };
  return <div style={{ display: 'grid', gap: 14 }}>
    <Card colors={colors}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <div style={{ display: 'flex', gap: 6 }}><Facebook color="#1877f2" /><Instagram color="#e1306c" /></div>
        <div style={{ flex: 1 }}><strong style={{ color: colors.textPrimary }}>{c?.facebook_user_name || 'Meta Business'}</strong><div style={{ color: colors.textSecondary, fontSize: 12, marginTop: 3 }}>{status?.connected ? 'Autorización activa' : `Autoriza una cuenta administradora de los activos de ${storeName}.`}</div></div>
        <button onClick={connect} style={primary(colors)}>{status?.connected ? 'Reconectar' : 'Conectar Meta'}</button>
      </div>
    </Card>
    {status?.connected && <>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(220px,1fr))', gap: 12 }}>
        <Asset colors={colors} icon={<Facebook color="#1877f2" />} title="Página de Facebook" value={c.page_name || 'No seleccionada'} />
        <Asset colors={colors} icon={<Instagram color="#e1306c" />} title="Instagram profesional" value={c.instagram_username ? `@${c.instagram_username}` : 'No vinculado a la página'} />
        <Asset colors={colors} icon={<BarChart3 color={colors.green} />} title="Cuenta publicitaria" value={c.ad_account_name || 'No seleccionada'} />
      </div>
      {assets && <Card colors={colors}>
        <strong style={{ color: colors.textPrimary, fontSize: 13 }}>Activos de {storeName}</strong>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(240px,1fr))', gap: 10, marginTop: 12 }}>
          <label style={label(colors)}>Página de Facebook<select value={pageId} onChange={e => setPageId(e.target.value)} style={{ ...input(colors), marginTop: 5 }}><option value="">Seleccionar…</option>{assets.pages.map(p => <option key={p.id} value={p.id}>{p.name}{p.instagram?.username ? ` · @${p.instagram.username}` : ''}</option>)}</select></label>
          <label style={label(colors)}>Cuenta publicitaria<select value={adAccountId} onChange={e => setAdAccountId(e.target.value)} style={{ ...input(colors), marginTop: 5 }}><option value="">Seleccionar…</option>{assets.adAccounts.map(a => <option key={a.id} value={a.id}>{a.name} · {a.id}</option>)}</select></label>
        </div>
        <button onClick={saveAssets} disabled={saving} style={{ ...primary(colors), marginTop: 12 }}>{saving ? 'Guardando…' : 'Guardar selección'}</button>
      </Card>}
      {c.last_error && <ErrorBox>{c.last_error}</ErrorBox>}
      <Card colors={colors}>
        <strong style={{ color: colors.textPrimary, fontSize: 13 }}>Atención automática con Diva</strong>
        <div style={{ color: colors.textMuted, fontSize: 11, marginTop: 4 }}>En mensajes privados, Diva cotiza, solicita nombre, dirección, ciudad y teléfono, confirma el resumen y crea el pedido dentro del CRM. En comentarios nunca solicita datos personales y deriva la compra al canal privado.</div>
        <div style={{ display: 'grid', gap: 10, marginTop: 14 }}>
          <label style={{ ...label(colors), display: 'flex', alignItems: 'center', gap: 8 }}><input type="checkbox" checked={autoMessages} onChange={e => setAutoMessages(e.target.checked)} />Responder mensajes privados automáticamente</label>
          <label style={{ ...label(colors), display: 'flex', alignItems: 'center', gap: 8 }}><input type="checkbox" checked={autoComments} onChange={e => setAutoComments(e.target.checked)} />Responder comentarios automáticamente</label>
        </div>
        <button onClick={saveAutomation} disabled={saving} style={{ ...primary(colors), marginTop: 14 }}>{saving ? 'Guardando…' : 'Guardar automatización'}</button>
      </Card>
      <PurchaseSyncCard colors={colors} setError={setError} />
      <Card colors={colors} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <div><strong style={{ color: colors.textPrimary, fontSize: 13 }}>Webhook de Meta</strong><div style={{ color: colors.textMuted, fontSize: 12, marginTop: 4 }}>Configura en Meta: <code>/meta-webhook</code> y suscribe messages, messaging_postbacks, feed y comments.</div></div>
        <button onClick={disconnect} style={{ ...secondary(colors), color: '#f87171' }}><Unplug size={14} /> Desconectar</button>
      </Card>
    </>}
  </div>;
}

function Asset({ colors, icon, title, value }) {
  return <Card colors={colors}><div style={{ display: 'flex', gap: 9, alignItems: 'center' }}>{icon}<div><div style={{ color: colors.textMuted, fontSize: 11 }}>{title}</div><strong style={{ color: colors.textPrimary, fontSize: 13 }}>{value}</strong></div></div></Card>;
}

function PurchaseSyncCard({ colors, setError }) {
  const connectWhatsapp = async () => {
    try { window.location.assign(await metaAPI.authUrl('whatsapp')); }
    catch (e) { setError(e.response?.data?.error || e.message); }
  };
  const [state, setState] = useState(null);
  const [datasetId, setDatasetId] = useState('');
  const [audienceId, setAudienceId] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [acceptedTerms, setAcceptedTerms] = useState(false);
  const [lookbackDays, setLookbackDays] = useState(90);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [message, setMessage] = useState('');
  const load = async () => {
    try {
      const next = await metaAPI.purchaseSyncStatus();
      setState(next);
      setDatasetId(next.config?.datasetId || '');
      setAudienceId(next.config?.audienceId || '');
      setEnabled(!!next.config?.enabled);
      setAcceptedTerms(!!next.config?.audienceTermsAccepted);
    } catch (error) { setError(error.response?.data?.error || error.message); }
  };
  useEffect(() => { load(); }, []);
  const save = async () => {
    setSaving(true); setMessage(''); setError('');
    try {
      await metaAPI.savePurchaseSync({
        enabled, datasetId, audienceId, lookbackDays,
        acceptCustomerAudienceTerms: acceptedTerms,
      });
      await load();
      setMessage(enabled ? 'Sincronización activada.' : 'Sincronización desactivada.');
    } catch (error) { setError(error.response?.data?.error || error.message); }
    finally { setSaving(false); }
  };
  const run = async () => {
    setRunning(true); setMessage(''); setError('');
    try {
      const result = await metaAPI.runPurchaseSync();
      await load();
      setMessage(`Proceso terminado: ${result.result.sent} envío(s), ${result.result.failed} fallido(s).`);
    } catch (error) { setError(error.response?.data?.error || error.message); }
    finally { setRunning(false); }
  };
  const counts = new Map((state?.stats || []).map(item => [`${item.destination}:${item.status}`, Number(item.count || 0)]));
  return <Card colors={colors}>
    <strong style={{ color: colors.textPrimary, fontSize: 13 }}>Compradores reales para Meta Ads</strong>
    <div style={{ color: colors.textMuted, fontSize: 11, marginTop: 4 }}>Los pagos confirmados con atribución envían Purchase. Todos los compradores con teléfono válido se agregan cifrados a la audiencia para exclusiones y públicos similares.</div>
    {datasetId && state?.config?.needsReconnect && <div style={{ marginTop: 10, color: '#f59e0b', fontSize: 12 }}>Autoriza WhatsApp para enviar eventos de compra. <button onClick={connectWhatsapp} style={secondary(colors)}>Autorizar WhatsApp</button></div>}
    {datasetId && !state?.config?.wabaConnected && <div style={{ marginTop: 10, color: '#f59e0b', fontSize: 12 }}>Activa la cuenta de WhatsApp Business para enviar eventos de compra.</div>}
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(210px,1fr))', gap: 10, marginTop: 14 }}>
      <label style={label(colors)}>Dataset de conversiones (opcional)<input value={datasetId} onChange={event => setDatasetId(event.target.value.replace(/\D/g, ''))} placeholder="ID numérico" style={{ ...input(colors), marginTop: 5 }} /></label>
      <label style={label(colors)}>Audiencia de compradores<input value={audienceId} onChange={event => setAudienceId(event.target.value.replace(/\D/g, ''))} placeholder="ID numérico" style={{ ...input(colors), marginTop: 5 }} /></label>
      <label style={label(colors)}>Histórico inicial<select value={lookbackDays} onChange={event => setLookbackDays(Number(event.target.value))} style={{ ...input(colors), marginTop: 5 }}><option value={30}>30 días</option><option value={90}>90 días</option><option value={180}>180 días</option><option value={365}>365 días</option></select></label>
    </div>
    <div style={{ display: 'grid', gap: 9, marginTop: 14 }}>
      <label style={{ ...label(colors), display: 'flex', alignItems: 'flex-start', gap: 8 }}><input type="checkbox" checked={acceptedTerms} disabled={state?.config?.audienceTermsAccepted} onChange={event => setAcceptedTerms(event.target.checked)} /><span>Confirmo que la organización tiene autorización para utilizar estos teléfonos en una audiencia de clientes de Meta.</span></label>
      <label style={{ ...label(colors), display: 'flex', alignItems: 'center', gap: 8 }}><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} />Activar sincronización automática</label>
    </div>
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 14 }}>
      <button onClick={save} disabled={saving} style={primary(colors)}>{saving ? 'Guardando…' : 'Guardar configuración'}</button>
      <button onClick={run} disabled={running || !state?.config?.enabled} style={secondary(colors)}><RefreshCw size={14} /> {running ? 'Sincronizando…' : 'Sincronizar ahora'}</button>
    </div>
    <div style={{ color: colors.textMuted, fontSize: 11, marginTop: 12 }}>Purchase enviados: {counts.get('purchase:sent') || 0} · Teléfonos agregados: {counts.get('audience:sent') || 0} · Bajas retiradas: {counts.get('audience_remove:sent') || 0} · Pendientes/fallidos: {(counts.get('purchase:pending') || 0) + (counts.get('audience:pending') || 0) + (counts.get('audience_remove:pending') || 0) + (counts.get('purchase:failed') || 0) + (counts.get('audience:failed') || 0) + (counts.get('audience_remove:failed') || 0)}</div>
    {message && <div style={{ color: colors.green, fontSize: 12, marginTop: 8 }}>{message}</div>}
  </Card>;
}

function MessagesTab({ connected, connect, colors }) {
  const [threads, setThreads] = useState([]); const [selected, setSelected] = useState(null);
  const [messages, setMessages] = useState([]); const [text, setText] = useState(''); const [error, setError] = useState('');
  const [unansweredOnly, setUnansweredOnly] = useState(false);
  const [changingMode, setChangingMode] = useState(false);
  const refresh = async () => { try {
    const next = await metaAPI.threads();
    setThreads(next);
    setSelected(current => current ? next.find(t => t.id === current.id) || null : null);
  } catch (e) { setError(e.response?.data?.error || e.message); } };
  useEffect(() => { if (connected) refresh(); }, [connected]);
  const open = async t => { setSelected(t); setMessages(await metaAPI.messages(t.id)); };
  const send = async () => { if (!text.trim()) return; try { const m = await metaAPI.sendMessage(selected.id, text); setMessages(v => [...v, m]); setText(''); } catch (e) { setError(e.response?.data?.error || e.message); } };
  const changeMode = async () => {
    if (!selected?.crm_conversation_id || changingMode) return;
    const threadId = selected.id;
    setChangingMode(true); setError('');
    try {
      const conversation = await conversationsAPI.setAgentMode(selected.crm_conversation_id, selected.agent_mode === 'ai' ? 'human' : 'ai');
      const update = thread => thread?.id === threadId ? { ...thread, agent_mode: conversation.agent_mode } : thread;
      setSelected(update); setThreads(items => items.map(update));
    } catch (e) { setError(e.response?.data?.error || e.message); }
    finally { setChangingMode(false); }
  };
  if (!connected) return <ConnectNeeded connect={connect} colors={colors} />;
  const visibleThreads = unansweredOnly ? threads.filter(thread => thread.last_message_direction === 'inbound') : threads;
  return <Card colors={colors} style={{ padding: 0, minHeight: 520, display: 'grid', gridTemplateColumns: 'minmax(220px,32%) 1fr', overflow: 'hidden' }}>
    <div style={{ borderRight: `1px solid ${colors.border}` }}>
      <div style={{ padding: 12, borderBottom: `1px solid ${colors.border}`, display: 'grid', gap: 9, color: colors.textPrimary }}><div style={{ display: 'flex', justifyContent: 'space-between' }}><strong>Conversaciones</strong><button onClick={refresh} style={iconButton(colors)}><RefreshCw size={15} /></button></div><label style={{ ...label(colors), display: 'flex', gap: 6, alignItems: 'center' }}><input type="checkbox" checked={unansweredOnly} onChange={e => setUnansweredOnly(e.target.checked)} />Solo mensajes sin respuesta</label></div>
      {threads.length === 0 && <p style={{ color: colors.textMuted, padding: 16, fontSize: 12 }}>Los mensajes nuevos aparecerán aquí cuando el webhook esté activo.</p>}
      {visibleThreads.map(t => <button key={t.id} onClick={async () => { await open(t); setThreads(items => items.map(item => item.id === t.id ? { ...item, unread_count: 0 } : item)); }} style={{ width: '100%', textAlign: 'left', border: 0, borderBottom: `1px solid ${colors.border}`, background: selected?.id === t.id ? colors.bgHover : 'transparent', padding: 13, cursor: 'pointer' }}><strong style={{ color: colors.textPrimary, display: 'flex', justifyContent: 'space-between', gap: 8 }}>{t.contact_name || t.external_user_id}{Number(t.unread_count || 0) > 0 && <span style={{ color: '#fff', background: colors.green, borderRadius: 999, minWidth: 18, height: 18, padding: '0 5px', fontSize: 10, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>{t.unread_count}</span>}</strong><span style={{ color: colors.textMuted, fontSize: 11, display: 'block' }}>{t.channel === 'instagram' ? 'Instagram' : 'Facebook'} · {t.last_message || ''}</span>{t.order_id && <span style={{ color: colors.green, fontSize: 10, display: 'block', marginTop: 4 }}>Pedido #DR-{t.order_id} · {t.order_status}</span>}</button>)}
    </div>
    <div style={{ display: 'flex', flexDirection: 'column' }}>
      {selected?.crm_conversation_id && <div style={{ padding: '10px 14px', borderBottom: `1px solid ${colors.border}`, color: colors.textPrimary, fontSize: 12, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <span>{selected.agent_mode === 'ai' ? 'Bot activo en esta conversación' : selected.agent_mode === 'coordinating' ? 'Pendiente de atención del equipo' : 'Atención humana'}</span>
        <button onClick={changeMode} disabled={changingMode || !selected.agent_mode} style={secondary(colors)}>{changingMode ? 'Guardando…' : selected.agent_mode === 'ai' ? 'Pausar bot' : 'Reactivar bot'}</button>
        <span style={{ width: '100%', color: colors.textMuted }}>Al reactivarlo responderá al próximo mensaje del cliente. Conserva los datos del pedido y requiere que las respuestas automáticas de la tienda estén activadas.</span>
      </div>}
      {!selected ? <div style={{ margin: 'auto', color: colors.textMuted }}>Selecciona una conversación</div> : <>{selected.order_id && <div style={{ padding: '9px 14px', borderBottom: `1px solid ${colors.border}`, color: colors.green, fontSize: 12 }}>Pedido #DR-{selected.order_id} creado en el CRM · {selected.order_status}</div>}<div style={{ flex: 1, padding: 16, overflowY: 'auto' }}>{messages.map(m => <div key={m.id} style={{ maxWidth: '75%', margin: `6px ${m.direction === 'outbound' ? '0 6px auto' : 'auto 0 6px'}`, background: m.direction === 'outbound' ? (m.status === 'failed' ? '#7f1d1d' : colors.green) : colors.bgHover, color: m.direction === 'outbound' ? '#fff' : colors.textPrimary, padding: '9px 11px', borderRadius: 10, fontSize: 13 }}>{m.content}{m.status === 'failed' && <div style={{ fontSize: 10, marginTop: 4 }}>No se pudo enviar</div>}</div>)}</div><ErrorBox>{error}</ErrorBox><div style={{ padding: 12, borderTop: `1px solid ${colors.border}`, display: 'flex', gap: 8 }}><input value={text} onChange={e => setText(e.target.value)} onKeyDown={e => e.key === 'Enter' && send()} placeholder="Responder…" style={input(colors)} /><button onClick={send} style={primary(colors)}><Send size={15} /></button></div></>}
    </div>
  </Card>;
}

function CommentsTab({ connected, connect, colors }) {
  const [comments, setComments] = useState([]);
  const [unansweredOnly, setUnansweredOnly] = useState(true);
  const [drafts, setDrafts] = useState({});
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState('');
  const load = async () => {
    setError('');
    try { setComments(await metaAPI.comments(unansweredOnly)); }
    catch (e) { setError(e.response?.data?.error || e.message); }
  };
  useEffect(() => { if (connected) load(); }, [connected, unansweredOnly]);
  const reply = async comment => {
    const text = String(drafts[comment.id] || '').trim();
    if (!text) return;
    setBusy(comment.id); setError('');
    try {
      const updated = await metaAPI.replyComment(comment.id, text);
      setComments(items => unansweredOnly ? items.filter(item => item.id !== comment.id) : items.map(item => item.id === comment.id ? updated : item));
      setDrafts(values => ({ ...values, [comment.id]: '' }));
    } catch (e) { setError(e.response?.data?.error || e.message); }
    finally { setBusy(null); }
  };
  if (!connected) return <ConnectNeeded connect={connect} colors={colors} />;
  return <div style={{ display: 'grid', gap: 12 }}>
    <Card colors={colors} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
      <label style={{ ...label(colors), display: 'flex', alignItems: 'center', gap: 7 }}><input type="checkbox" checked={unansweredOnly} onChange={e => setUnansweredOnly(e.target.checked)} />Solo comentarios sin respuesta</label>
      <button onClick={load} style={secondary(colors)}><RefreshCw size={14} /> Actualizar</button>
    </Card>
    <ErrorBox>{error}</ErrorBox>
    {comments.map(comment => <Card key={comment.id} colors={colors}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'start' }}><div><strong style={{ color: colors.textPrimary, fontSize: 13 }}>{comment.author_name || comment.author_id}</strong><div style={{ color: colors.textMuted, fontSize: 10, marginTop: 3 }}>{comment.channel === 'instagram' ? 'Instagram' : 'Facebook'} · {new Date(comment.created_at).toLocaleString('es-CL')}</div></div><span style={{ color: comment.status === 'replied' ? colors.green : colors.warning, fontSize: 11 }}>{comment.status === 'replied' ? `Respondido por ${comment.replied_by === 'ai' ? 'Diva' : 'el equipo'}` : comment.status === 'error' ? 'Requiere revisión' : 'Sin respuesta'}</span></div>
      <div style={{ color: colors.textPrimary, fontSize: 13, lineHeight: 1.5, marginTop: 12 }}>{comment.content}</div>
      {comment.reply_text && <div style={{ color: colors.textSecondary, fontSize: 12, lineHeight: 1.5, marginTop: 10, paddingLeft: 10, borderLeft: `2px solid ${colors.green}` }}>{comment.reply_text}</div>}
      {comment.status !== 'replied' && <div style={{ display: 'flex', gap: 8, marginTop: 12 }}><input value={drafts[comment.id] || ''} onChange={e => setDrafts(values => ({ ...values, [comment.id]: e.target.value }))} onKeyDown={e => e.key === 'Enter' && reply(comment)} placeholder="Responder públicamente…" style={input(colors)} /><button disabled={busy === comment.id} onClick={() => reply(comment)} style={primary(colors)}>{busy === comment.id ? <Loader size={15} /> : <Send size={15} />}</button></div>}
    </Card>)}
    {comments.length === 0 && <Card colors={colors} style={{ textAlign: 'center', color: colors.textMuted }}>No hay comentarios en esta vista.</Card>}
  </div>;
}

export function ContentTab({ connected, connection, connect, colors }) {
  const [mode, setMode] = useState('now');
  const instagramReady = !!connection?.page_id && !!connection?.instagram_account_id;
  const [platform, setPlatform] = useState(instagramReady ? 'both' : 'facebook');
  const [message, setMessage] = useState('');
  const [mediaUrl, setMediaUrl] = useState('');
  const [mediaType, setMediaType] = useState('image');
  const [working, setWorking] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [notice, setNotice] = useState('');
  const [imageName, setImageName] = useState('');
  const [results, setResults] = useState({});
  const fileInput = useRef(null);
  const operation = useRef(false);
  const publisher = useRef(null);
  if (!publisher.current) publisher.current = createSocialPublisher(data => metaAPI.publish(data));
  const busy = working || uploading;
  const attempted = Object.keys(results).length > 0;
  const locked = busy || attempted;
  const targets = socialTargets(platform);
  const retryable = targets.filter(target => results[target]?.state === 'failed');
  const draft = { platform, message, mediaUrl, mediaType };
  const validation = validateSocialDraft(draft);
  const upload = async event => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || locked || operation.current) return;
    operation.current = true;
    setUploading(true); setNotice('');
    try {
      const result = await metaAPI.uploadImage(await readSocialImage(file));
      setMediaUrl(result.url); setMediaType('image'); setImageName(file.name);
    } catch (error) { setNotice(error.response?.data?.error || error.message); }
    finally { operation.current = false; setUploading(false); }
  };
  const publish = async () => {
    if (operation.current || busy || (attempted && !retryable.length)) return;
    if (validation) { setNotice(validation); return; }
    operation.current = true;
    setWorking(true); setNotice('');
    try { setResults(await publisher.current(draft, results)); }
    catch (error) { setNotice(error.response?.data?.error || error.message); }
    finally { operation.current = false; setWorking(false); }
  };
  const startNew = () => {
    if (operation.current) return;
    setResults({}); setNotice(''); setMessage(''); setMediaUrl(''); setImageName(''); setMediaType('image');
  };
  return <div style={{ display: 'grid', gap: 14 }}>
    <div style={{ display: 'flex', gap: 8 }}>
      <button disabled={busy} onClick={() => setMode('now')} style={platformButton(mode === 'now', colors)}>Publicación inmediata</button>
      <button disabled={busy} onClick={() => setMode('schedule')} style={platformButton(mode === 'schedule', colors)}>Programar publicaciones</button>
    </div>
    {mode === 'schedule' ? <StoriesTab connected={connected} colors={colors} scope="content" /> : !connected ? <ConnectNeeded connect={connect} colors={colors} /> : <Card colors={colors} style={{ display: 'grid', gap: 13 }}>
    <div role="group" aria-label="Redes donde publicar" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
      <button type="button" aria-pressed={platform === 'facebook'} disabled={locked} onClick={() => setPlatform('facebook')} style={platformButton(platform === 'facebook', colors)}><Facebook size={16} /> Facebook</button>
      <button type="button" aria-pressed={platform === 'instagram'} disabled={locked || !instagramReady} onClick={() => setPlatform('instagram')} style={platformButton(platform === 'instagram', colors)}><Instagram size={16} /> Instagram</button>
      <button type="button" aria-pressed={platform === 'both'} disabled={locked || !instagramReady} onClick={() => setPlatform('both')} style={platformButton(platform === 'both', colors)}><Facebook size={16} /><Instagram size={16} /> Facebook e Instagram</button>
    </div>
    <p style={{ color: colors.textSecondary, fontSize: 12, margin: 0 }}>{platform === 'both' ? 'El mismo texto y archivo se publicarán en ambas redes.' : 'Publicar en ' + SOCIAL_NAMES[platform] + '.'}{connection?.page_name && platform !== 'instagram' && ' Facebook: ' + connection.page_name + '.'}{connection?.instagram_username && platform !== 'facebook' && ' Instagram: @' + connection.instagram_username + '.'}</p>
    {!instagramReady && <p style={{ color: colors.textSecondary, fontSize: 12, margin: 0 }}>Para publicar en ambas redes, vincula el Instagram profesional de esta tienda en Conexión.</p>}
    <label style={label(colors)}>Texto<textarea disabled={locked} value={message} onChange={e => setMessage(e.target.value)} rows={5} style={{ ...input(colors), resize: 'vertical', marginTop: 5 }} placeholder="Escribe la publicación…" /></label>
    <div style={{ display: 'grid', gap: 8 }}>
      <input ref={fileInput} type="file" accept="image/jpeg,image/png,image/webp" aria-label="Elegir imagen para la publicación" onChange={upload} disabled={locked} style={{ display: 'none' }} />
      <button type="button" disabled={locked} onClick={() => fileInput.current?.click()} style={secondary(colors)}>{uploading ? <Loader size={15} /> : <Upload size={15} />} {uploading ? 'Subiendo imagen…' : imageName ? 'Cambiar imagen' : 'Subir imagen'}</button>
      <p style={{ color: colors.textMuted, fontSize: 12, margin: 0 }}>JPG, PNG o WebP · hasta 6 MB. La foto se prepara para Facebook e Instagram.</p>
      {imageName && <figure style={{ margin: 0, display: 'grid', gap: 8 }}>
        <img src={mediaUrl} alt="Vista previa de la publicación" style={{ width: '100%', maxWidth: 320, maxHeight: 400, objectFit: 'contain', borderRadius: 8 }} />
        <figcaption style={{ color: colors.textSecondary, fontSize: 12, overflowWrap: 'anywhere' }}>{imageName} · Lista para publicar</figcaption>
        <button type="button" disabled={locked} onClick={() => { setMediaUrl(''); setImageName(''); }} style={secondary(colors)}>Quitar imagen</button>
        <p style={{ color: colors.textMuted, fontSize: 11, margin: 0 }}>Publícala dentro de 7 días. Después tendrás que volver a subirla.</p>
      </figure>}
    </div>
    <details><summary style={{ color: colors.textSecondary, fontSize: 12, cursor: 'pointer' }}>Usar un enlace de imagen o video</summary>
      <label style={label(colors)}>URL pública de imagen o video<input disabled={locked} value={mediaUrl} onChange={e => { setMediaUrl(e.target.value); setImageName(''); }} style={{ ...input(colors), marginTop: 5 }} placeholder="https://…" /></label>
      <p style={{ color: colors.textMuted, fontSize: 11 }}>El archivo del enlace debe estar disponible públicamente.</p>
    </details>
    {<label style={label(colors)}>Formato<select disabled={locked || !!imageName} value={mediaType} onChange={e => setMediaType(e.target.value)} style={{ ...input(colors), marginTop: 5 }}><option value="image">Imagen</option><option value="video">Video</option><option value="reel">Reel</option></select></label>}
    {!attempted && platform !== 'facebook' && !mediaUrl.trim() && <p style={{ color: colors.textSecondary, fontSize: 12, margin: 0 }}>Agrega una imagen o un video para publicar en Instagram.</p>}
    {notice && <div role="alert" style={{ color: colors.dangerSoft, fontSize: 13 }}>{notice}</div>}
    {attempted && <div aria-live="polite" style={{ display: 'grid', gap: 8 }}>{targets.map(target => {
      const result = results[target];
      if (!result) return null;
      return <div key={target} role={result.state === 'published' ? 'status' : 'alert'} style={{ padding: 12, border: '1px solid ' + colors.border, borderRadius: 8, fontSize: 13, color: result.state === 'published' ? colors.green : colors.warning }}>
        <strong>{SOCIAL_NAMES[target]}: {result.state === 'published' ? 'Publicado correctamente' : result.state === 'failed' ? 'No publicado' : 'Confirmación pendiente'}</strong>
        {result.state !== 'published' && <div style={{ marginTop: 5, color: colors.textSecondary }}>{result.error}{result.state === 'unknown' && ' Revisa esa red antes de volver a publicar: el envío pudo completarse.'}</div>}
      </div>;
    })}</div>}
    {(!attempted || retryable.length > 0) && <button disabled={busy || !!validation} onClick={publish} style={primary(colors)}>{working ? <Loader size={15} /> : <Upload size={15} />} {working ? 'Publicando…' : attempted ? 'Reintentar solo ' + retryable.map(target => SOCIAL_NAMES[target]).join(' e ') : platform === 'both' ? 'Publicar en ambas redes' : 'Publicar ahora'}</button>}
    {attempted && <button disabled={busy} onClick={startNew} style={secondary(colors)}>Nueva publicación</button>}
  </Card>}
  </div>;
}

function budgetDecimals(currency) {
  const wholeUnits = ['CLP', 'COP', 'CRC', 'HUF', 'IDR', 'ISK', 'JPY', 'KRW', 'PYG', 'TWD', 'VND'];
  return wholeUnits.includes(currency) ? 0 : new Intl.NumberFormat('es-CL', {
    style: 'currency', currency,
  }).resolvedOptions().maximumFractionDigits;
}

function AdsCreation({ colors, connect }) {
  const [setup, setSetup] = useState(null);
  const [campaignId, setCampaignId] = useState('');
  const [campaignName, setCampaignName] = useState('');
  const [adSetName, setAdSetName] = useState('');
  const [budget, setBudget] = useState('');
  const [query, setQuery] = useState('');
  const [locations, setLocations] = useState([]);
  const [cities, setCities] = useState([]);
  const [busy, setBusy] = useState('');
  const [locationState, setLocationState] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const inFlight = useRef(false);

  useEffect(() => {
    let current = true;
    metaAPI.adsSetup().then(result => {
      if (current) setSetup(result);
    }).catch(error => {
      if (current) setError(error.response?.data?.error || error.message);
    });
    return () => { current = false; };
  }, []);

  const campaign = setup?.campaigns.find(item => item.id === campaignId);
  const currency = setup?.account.currency || 'CLP';
  const decimals = budgetDecimals(currency);
  const section = { display: 'grid', gap: 9, alignContent: 'start' };
  const field = { display: 'grid', gap: 4, ...label(colors) };

  async function submit(event, type) {
    event.preventDefault();
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(type);
    setError('');
    setNotice('');
    try {
      if (type === 'campaign') {
        const created = await metaAPI.createCampaign({ name: campaignName.trim() });
        setSetup(previous => ({ ...previous, campaigns: [created, ...previous.campaigns] }));
        setCampaignId(created.id);
        setCampaignName('');
        setNotice(`Campaña creada en pausa · ${created.name} · ID ${created.id}`);
      } else {
        const minorAmount = Math.round(Number(budget) * 10 ** decimals);
        const created = await metaAPI.createAdSet({
          campaignId,
          name: adSetName.trim(),
          cities: cities.map(city => city.key),
          ...(campaign.sharedBudget ? {} : { dailyBudget: minorAmount }),
        });
        setAdSetName('');
        setNotice(`Conjunto creado en pausa · ${created.name} · ID ${created.id}`);
      }
    } catch (error) {
      setError(error.response?.data?.error || 'No se pudo confirmar la creación. Revisa en Meta si apareció antes de volver a intentarlo.');
    } finally {
      inFlight.current = false;
      setBusy('');
    }
  }

  async function search() {
    if (query.trim().length < 2) return;
    setLocationState('Buscando ciudades en Meta…');
    setLocations([]);
    try {
      const result = await metaAPI.adsLocations(query.trim());
      setLocations(result);
      setLocationState(result.length ? '' : 'Meta no encontró ciudades con ese nombre.');
    } catch (error) {
      setLocationState(error.response?.data?.error || 'No se pudieron buscar ciudades.');
    }
  }

  return <Card colors={colors} style={section}>
    <strong style={{ color: colors.textPrimary }}>Crear campañas y conjuntos</strong>
    <div style={label(colors)}>Conversaciones por WhatsApp · Los elementos se crean en pausa.</div>
    <ErrorBox>{error}</ErrorBox>
    {notice && <div role="status" style={{ color: colors.green, fontSize: 13 }}>{notice}</div>}
    {!setup && !error && <div style={label(colors)}>Cargando cuenta publicitaria…</div>}
    {setup && !setup.canCreate && <div style={section}>
      <div style={label(colors)}>Reconecta Meta para conceder el permiso de administración de anuncios.</div>
      <div><button type="button" onClick={connect} style={secondary(colors)}>Reconectar Meta</button></div>
    </div>}
    {setup?.canCreate && <>
      <div style={label(colors)}>{setup.account.name || setup.account.id} · {currency}{setup.pageName && ` · ${setup.pageName}`}</div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,280px),1fr))', gap: 18 }}>
        <form onSubmit={event => submit(event, 'campaign')} style={section}>
          <strong style={{ color: colors.textPrimary }}>Nueva campaña</strong>
          <label style={field}>Nombre de campaña
            <input required maxLength={255} value={campaignName} onChange={event => setCampaignName(event.target.value)} style={input(colors)} />
          </label>
          <div><button disabled={!!busy || !campaignName.trim()} style={primary(colors)}>Crear campaña en pausa</button></div>
        </form>
        <form onSubmit={event => submit(event, 'adset')} style={section}>
          <strong style={{ color: colors.textPrimary }}>Nuevo conjunto de anuncios</strong>
          <label style={field}>Campaña
            <select required value={campaignId} onChange={event => setCampaignId(event.target.value)} style={input(colors)}>
              <option value="">Selecciona una campaña</option>
              {setup.campaigns.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label>
          <label style={field}>Nombre del conjunto
            <input required maxLength={255} value={adSetName} onChange={event => setAdSetName(event.target.value)} style={input(colors)} />
          </label>
          {campaign?.sharedBudget ? <div style={label(colors)}>Usa el presupuesto compartido de la campaña.</div> :
            <label style={field}>Presupuesto diario ({currency})
              <input type="number" min={10 ** -decimals} step={10 ** -decimals} required value={budget}
                onChange={event => setBudget(event.target.value)} style={input(colors)} />
            </label>}
          <label style={field}>Ciudades de Chile
            <input value={query} onChange={event => setQuery(event.target.value)} maxLength={100}
              onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); search(); } }}
              placeholder="Ej. La Serena" style={input(colors)} />
          </label>
          <div><button type="button" onClick={search} disabled={query.trim().length < 2} style={secondary(colors)}>Buscar ciudades</button></div>
          {locationState && <div role="status" style={label(colors)}>{locationState}</div>}
          {locations.filter(city => !cities.some(item => item.key === city.key)).map(city =>
            <button type="button" key={city.key} style={secondary(colors)} disabled={cities.length >= 25}
              onClick={() => setCities(previous => [...previous, city])}>Agregar {city.name}{city.region && ` · ${city.region}`}</button>
          )}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
            {cities.map(city => <button type="button" key={city.key} style={secondary(colors)}
              onClick={() => setCities(previous => previous.filter(item => item.key !== city.key))}>Quitar {city.name}</button>)}
          </div>
          <div><button disabled={!!busy || !campaign || !adSetName.trim() || !cities.length} style={primary(colors)}>Crear conjunto en pausa</button></div>
        </form>
      </div>
    </>}
  </Card>;
}

function AdsDelivery({ colors, onChange }) {
  const [setup, setSetup] = useState(null);
  const [campaignId, setCampaignId] = useState('');
  const [snapshot, setSnapshot] = useState(null);
  const [selected, setSelected] = useState([]);
  const [keepOtherSets, setKeepOtherSets] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const reportError = error => setError(error.response?.data?.error || error.message);
  useEffect(() => {
    metaAPI.adsSetup().then(setSetup).catch(reportError).finally(() => setBusy(false));
  }, []);

  async function inspect(id) {
    setCampaignId(id);
    setSelected([]);
    setKeepOtherSets(false);
    setSnapshot(null);
    setNotice('');
    setError('');
    if (!id) return;
    setBusy(true);
    try {
      setSnapshot(await metaAPI.adsDelivery(id));
    } catch (error) {
      reportError(error);
    } finally {
      setBusy(false);
    }
  }

  const isOpen = item => !['DELETED', 'ARCHIVED'].includes(item.status)
    && !['DELETED', 'ARCHIVED'].includes(item.effective_status);
  const currency = snapshot?.account?.currency || 'CLP';
  const formatBudget = value => new Intl.NumberFormat('es-CL', { style: 'currency', currency })
    .format(value / 10 ** budgetDecimals(currency));
  const sets = (snapshot?.adsets || []).filter(isOpen);
  const chosenSets = sets.filter(set => set.ads.some(ad => selected.includes(ad.id)));
  const amount = chosenSets.reduce((sum, set) => sum + Number(set.daily_budget || 0), 0);
  const validBudget = amount > 0 && chosenSets.every(set => Number(set.daily_budget) > 0 && !Number(set.lifetime_budget))
    && !Number(snapshot?.campaign?.daily_budget) && !Number(snapshot?.campaign?.lifetime_budget)
    && !snapshot?.campaign?.is_adset_budget_sharing_enabled;

  async function changeDelivery(pause, set) {
    const pauseSummary = keepOtherSets
      ? 'Los demás conjuntos conservarán su estado y se pausarán todos los anuncios que no estén seleccionados.'
      : 'Se pausarán los otros conjuntos y los anuncios no seleccionados de los conjuntos elegidos.';
    const message = pause
      ? `¿Pausar ${set?.name || snapshot.campaign.name}?`
      : `¿Activar ${selected.length} anuncios con un presupuesto diario configurado de ${formatBudget(amount)} ${currency}? ${pauseSummary}`;
    if (!window.confirm(message)) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = pause
        ? await metaAPI.pauseAdsDelivery(campaignId, set?.id)
        : await metaAPI.launchAdsDelivery(campaignId, { adIds: selected, currency, amount, keepOtherSets });
      setSnapshot(result);
      setNotice(pause
        ? `Meta confirmó el apagado de ${set?.name || result.campaign.name}.`
        : `Meta confirmó la activación de la campaña con ${selected.length} anuncios y ${formatBudget(amount)} ${currency} diarios. Consulta el estado de entrega de cada anuncio abajo.`);
      onChange();
    } catch (error) {
      reportError(error);
      await metaAPI.adsDelivery(campaignId).then(setSnapshot).catch(() => setSnapshot(null));
    } finally {
      setBusy(false);
    }
  }

  return <Card colors={colors}>
    <h3 style={{ margin: '0 0 12px', color: colors.textPrimary }}>Gestionar entrega en Meta</h3>
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
      <select aria-label="Campaña para gestionar" value={campaignId} disabled={busy}
        onChange={event => inspect(event.target.value)} style={secondary(colors)}>
        <option value="">Selecciona una campaña</option>
        {(setup?.campaigns || []).map(campaign => <option key={campaign.id} value={campaign.id}>{campaign.name}</option>)}
      </select>
      <button type="button" disabled={busy || !campaignId} onClick={() => inspect(campaignId)} style={secondary(colors)}>Actualizar estados</button>
    </div>
    {setup && !setup.canCreate && <p>Reconecta la cuenta de Meta con permiso para administrar anuncios.</p>}
    {busy && <p role="status">Consultando Meta…</p>}
    {error && <ErrorBox>{error}</ErrorBox>}
    {notice && <p role="status" style={{ color: colors.green }}>{notice}</p>}
    {snapshot && <>
      <p>Campaña {snapshot.campaign.status === 'PAUSED' ? 'pausada' : 'habilitada'} · {currency}</p>
      {snapshot.campaign.status === 'ACTIVE' && <button type="button" disabled={busy || !setup?.canCreate}
        onClick={() => changeDelivery(true)} style={secondary(colors)}>Pausar campaña</button>}
      <div style={{ display: 'grid', gap: 12, margin: '12px 0' }}>
        {sets.map(set => <fieldset key={set.id} style={{ border: `1px solid ${colors.border}`, borderRadius: 8 }}>
          <legend>{set.name}</legend>
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
            <span>{set.status === 'ACTIVE' ? 'Habilitado' : 'Pausado'} · {Number(set.daily_budget) > 0 ? `${formatBudget(set.daily_budget)} al día` : 'Sin presupuesto diario'}</span>
            {set.status === 'ACTIVE' && <button type="button" style={secondary(colors)} disabled={busy || !setup?.canCreate}
              onClick={() => changeDelivery(true, set)}>Pausar conjunto</button>}
          </div>
          {set.ads.filter(isOpen).map(ad => <label key={ad.id} style={{ display: 'block', marginTop: 6 }}>
            <input type="checkbox" checked={selected.includes(ad.id)}
              disabled={busy || snapshot.campaign.status !== 'PAUSED' || !setup?.canCreate}
              onChange={event => setSelected(previous => event.target.checked
                ? [...previous, ad.id] : previous.filter(id => id !== ad.id))} />
            {' '}{ad.name} · {ad.status === 'ACTIVE' ? 'Habilitado' : 'Pausado'} · {ad.effective_status || 'Sin estado de entrega'}
          </label>)}
        </fieldset>)}
      </div>
      {snapshot.campaign.status === 'PAUSED' && <div>
        <p>{selected.length} anuncios seleccionados · {formatBudget(amount)} {currency} al día</p>
        {selected.length > 0 && !validBudget && <ErrorBox>Los conjuntos elegidos deben tener presupuestos diarios independientes para activar la campaña.</ErrorBox>}
        <label style={{ display: 'block', marginBottom: 8 }}>
          <input type="checkbox" checked={keepOtherSets} disabled={busy || !setup?.canCreate}
            onChange={event => setKeepOtherSets(event.target.checked)} />
          {' '}Conservar los demás conjuntos y pausar sus anuncios
        </label>
        <button type="button" style={primary(colors)} disabled={busy || !setup?.canCreate || !selected.length || !validBudget}
          onClick={() => changeDelivery(false)}>Activar solo la selección</button>
      </div>}
    </>}
  </Card>;
}

function AdsTab({ connected, connect, colors }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [days, setDays] = useState(1);
  const [showCreation, setShowCreation] = useState(false);
  const [showDelivery, setShowDelivery] = useState(false);
  const requestId = useRef(0);
  const load = async () => {
    const id = ++requestId.current;
    setLoading(true);
    setError('');
    setData(null);
    try {
      const report = await metaAPI.adsAnalytics({ days });
      if (id === requestId.current) setData(report);
    } catch (error) {
      if (id === requestId.current) setError(error.response?.data?.error || error.message);
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  };
  useEffect(() => {
    if (connected) load();
    return () => { requestId.current++; };
  }, [connected, days]);
  if (!connected) return <ConnectNeeded connect={connect} colors={colors} />;
  const currency = data?.account?.currency || 'CLP';
  const money = value => new Intl.NumberFormat('es-CL', { style: 'currency', currency, maximumFractionDigits: currency === 'CLP' ? 0 : 2 }).format(Number(value || 0));
  const budgetLabel = budget => {
    if (!budget) return '—';
    const amount = money(budget.amount / 10 ** budgetDecimals(currency));
    const period = budget.period === 'daily' ? 'diario' : 'total';
    const scope = budget.scope === 'campaign' ? 'de campaña' : 'del conjunto';
    return `${amount} · ${period} ${scope}`;
  };
  const number = value => Number(value || 0).toLocaleString('es-CL');
  const pct = value => `${Number(value || 0).toFixed(1).replace('.', ',')}%`;
  const status = value => ({ ACTIVE: 'Activa', PAUSED: 'Pausada', ARCHIVED: 'Archivada', DELETED: 'Eliminada' }[value] || value || '—');
  const summary = data?.summary || {};
  const crm = data?.crm || {};
  const roas = summary.spend > 0 ? Number(crm.revenue || 0) / Number(summary.spend) : 0;
  const metric = (label, value, help) => <Card key={label} colors={colors}><div style={{ color: colors.textMuted, fontSize: 11 }}>{label}</div><strong style={{ color: colors.textPrimary, fontSize: 21, display: 'block', marginTop: 5 }}>{value}</strong>{help && <div style={{ color: colors.textMuted, fontSize: 10, marginTop: 5, lineHeight: 1.35 }}>{help}</div>}</Card>;
  return <div style={{ display: 'grid', gap: 14 }}>
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
      <button type="button" aria-expanded={showCreation} onClick={() => setShowCreation(value => !value)}
        style={secondary(colors)}>{showCreation ? 'Cerrar creación' : 'Crear campaña o conjunto'}</button>
      <button type="button" aria-expanded={showDelivery} onClick={() => setShowDelivery(value => !value)}
        style={secondary(colors)}>{showDelivery ? 'Cerrar gestión de entrega' : 'Gestionar entrega en Meta'}</button>
    </div>
    {showCreation && <AdsCreation colors={colors} connect={connect} />}
    {showDelivery && <AdsDelivery colors={colors} onChange={load} />}
    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap', color: colors.textSecondary, fontSize: 12 }}>
      <div><strong style={{ color: colors.textPrimary }}>{data?.account?.name || 'Cuenta publicitaria'}</strong>{data?.account?.accountId && ` · ${data.account.accountId}`}<div style={{ color: colors.textMuted, marginTop: 3 }}>{data ? `${data.since} al ${data.until} · ${currency}` : 'Cargando período…'}</div></div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>{[1, 3, 5, 7, 30, 90].map(value => <button key={value} onClick={() => setDays(value)} style={{ ...secondary(colors), borderColor: days === value ? colors.green : colors.border, color: days === value ? colors.green : colors.textSecondary }}>{value === 1 ? 'Hoy' : `${value} días`}</button>)}<button onClick={load} style={secondary(colors)}><RefreshCw size={14} /> Actualizar</button></div>
    </div>
    <ErrorBox>{error}</ErrorBox>
    {loading ? <div style={{ color: colors.textMuted }}>Cargando resultados de Meta y del CRM…</div> : data && <>
      <div>
        <div style={{ color: colors.textPrimary, fontSize: 13, fontWeight: 700, marginBottom: 9 }}>Resultados informados por Meta</div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(150px,1fr))', gap: 10 }}>
          {metric(days === 1 ? 'Gasto de hoy' : 'Inversión', money(summary.spend), days === 1 ? `Acumulado del día en Meta${data.account?.timezone ? ` · ${data.account.timezone}` : ''}` : null)}
          {metric('Conversaciones iniciadas', number(summary.conversations), 'Resultado atribuido por Meta; no equivale necesariamente a personas únicas.')}
          {metric('Costo por conversación', summary.costPerConversation == null ? '—' : money(summary.costPerConversation))}
          {metric('Clics', number(summary.clicks))}
          {metric('CTR', pct(summary.ctr))}
          {metric('Alcance', number(summary.reach))}
        </div>
      </div>
      <div>
        <div style={{ color: colors.textPrimary, fontSize: 13, fontWeight: 700, marginBottom: 9 }}>Conversión comprobada dentro del CRM</div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(150px,1fr))', gap: 10 }}>
          {metric('Chats identificados', number(crm.conversations), 'Contactos cuyo primer mensaje incluyó la referencia del anuncio.')}
          {metric('Pedidos atribuidos', number(crm.orders))}
          {metric('Conversión a pedido', pct(crm.conversionRate))}
          {metric('Ventas atribuidas', money(crm.revenue))}
          {metric('Retorno observado', `${roas.toFixed(2).replace('.', ',')}x`, 'Ventas atribuidas / inversión. No incluye pedidos sin referencia de anuncio.')}
        </div>
        {!crm.trackingSince && <div style={{ color: colors.textMuted, fontSize: 11, marginTop: 8, lineHeight: 1.45 }}>La identificación individual comienza con esta actualización. Las conversaciones históricas siguen visibles en el total de Meta, pero Meta no entrega retroactivamente sus nombres.</div>}
      </div>
      <Card colors={colors} style={{ overflowX: 'auto' }}>
        <strong style={{ color: colors.textPrimary, fontSize: 13 }}>Rendimiento por campaña</strong>
        <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: 10, fontSize: 12 }}><thead><tr>{['Campaña','Estado','Inversión','Conversaciones','Costo / conversación','Clics','CTR'].map(h => <th key={h} style={{ textAlign: 'left', color: colors.textMuted, padding: 8, borderBottom: `1px solid ${colors.border}` }}>{h}</th>)}</tr></thead><tbody>{(data.campaigns || []).map(c => <tr key={c.id}><td style={{ ...cell(colors), color: colors.textPrimary, whiteSpace: 'normal', minWidth: 220 }}>{c.name}</td><td style={cell(colors)}>{status(c.effectiveStatus || c.status)}</td><td style={cell(colors)}>{money(c.metrics?.spend)}</td><td style={cell(colors)}>{number(c.metrics?.conversations)}</td><td style={cell(colors)}>{c.metrics?.costPerConversation == null ? '—' : money(c.metrics.costPerConversation)}</td><td style={cell(colors)}>{number(c.metrics?.clicks)}</td><td style={cell(colors)}>{pct(c.metrics?.ctr)}</td></tr>)}{(data.campaigns || []).length === 0 && <tr><td colSpan="7" style={{ ...cell(colors), color: colors.textMuted }}>Sin actividad de campañas en este período.</td></tr>}</tbody></table>
      </Card>
      <Card colors={colors} style={{ overflowX: 'auto' }}>
        <strong style={{ color: colors.textPrimary, fontSize: 13 }}>Rendimiento por conjunto de anuncios</strong>
        <ErrorBox>{data.adSetsError && `No se pudieron consultar los conjuntos en Meta. ${data.adSetsError}`}</ErrorBox>
        {data.adSets && <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: 10, fontSize: 12 }}>
          <thead><tr>{['Conjunto', 'Estado', 'Presupuesto vigente', days === 1 ? 'Gasto de hoy' : 'Gasto del período', 'Alcance', 'Conversaciones', 'Costo / conversación'].map(label =>
            <th key={label} style={{ textAlign: 'left', ...cell(colors) }}>{label}</th>
          )}</tr></thead>
          <tbody>
            {data.adSets.map(item => <tr key={item.id}>
              <td style={{ ...cell(colors), whiteSpace: 'normal', minWidth: 220 }}>
                <strong>{item.name || item.id}</strong>
                <div style={{ color: colors.textMuted }}>{item.campaignName}</div>
              </td>
              <td style={cell(colors)}>{status(item.status)}</td>
              <td style={cell(colors)}>{budgetLabel(item.budget)}</td>
              <td style={cell(colors)}>{money(item.metrics.spend)}</td>
              <td style={cell(colors)}>{number(item.metrics.reach)}</td>
              <td style={cell(colors)}>{number(item.metrics.conversations)}</td>
              <td style={cell(colors)}>{item.metrics.costPerConversation == null ? '—' : money(item.metrics.costPerConversation)}</td>
            </tr>)}
            {!data.adSets.length && <tr><td colSpan={7} style={cell(colors)}>Sin conjuntos activos ni actividad en este período.</td></tr>}
          </tbody>
        </table>}
      </Card>
      <Card colors={colors} style={{ overflowX: 'auto' }}>
        <strong style={{ color: colors.textPrimary, fontSize: 13 }}>Conversaciones identificadas</strong>
        <div style={{ color: colors.textMuted, fontSize: 11, marginTop: 4 }}>Este listado permite revisar qué chat y qué pedido provino de cada anuncio.</div>
        <table style={{ width: '100%', borderCollapse: 'collapse', marginTop: 10, fontSize: 12 }}><thead><tr>{['Fecha','Contacto','Campaña / anuncio','Primer mensaje','Pedido'].map(h => <th key={h} style={{ textAlign: 'left', color: colors.textMuted, padding: 8, borderBottom: `1px solid ${colors.border}` }}>{h}</th>)}</tr></thead><tbody>{(crm.rows || []).map(row => <tr key={`${row.conversationId}-${row.attributedAt}`}><td style={cell(colors)}>{new Date(row.attributedAt).toLocaleString('es-CL')}</td><td style={{ ...cell(colors), color: colors.textPrimary }}>{row.contactName || row.phoneNumber}<div style={{ color: colors.textMuted, fontSize: 10 }}>{row.phoneNumber}</div></td><td style={{ ...cell(colors), whiteSpace: 'normal', minWidth: 180 }}>{row.campaignName || 'Campaña no resuelta'}<div style={{ color: colors.textMuted, fontSize: 10 }}>{row.adName || row.sourceId || '—'}</div></td><td style={{ ...cell(colors), whiteSpace: 'normal', minWidth: 180 }}>{row.firstMessage || '—'}</td><td style={cell(colors)}>{row.orderId ? `${crmOrderLabel(row.orderId)} · ${money(row.orderTotal)}` : 'Sin pedido'}</td></tr>)}{(crm.rows || []).length === 0 && <tr><td colSpan="5" style={{ ...cell(colors), color: colors.textMuted }}>Aún no hay conversaciones con atribución individual guardada en este período.</td></tr>}</tbody></table>
      </Card>
    </>}
  </div>;
}

function ConnectNeeded({ connect, colors }) { return <Card colors={colors} style={{ textAlign: 'center', padding: 42 }}><p style={{ color: colors.textSecondary }}>Conecta Meta para habilitar esta función.</p><button onClick={connect} style={primary(colors)}><Link2 size={15} /> Conectar Meta</button></Card>; }
const primary = colors => ({ border: 0, borderRadius: 8, padding: '9px 13px', background: colors.green, color: '#fff', cursor: 'pointer', display: 'inline-flex', gap: 7, alignItems: 'center', justifyContent: 'center', fontWeight: 600 });
const secondary = colors => ({ border: `1px solid ${colors.border}`, borderRadius: 8, padding: '8px 11px', background: colors.bgApp, color: colors.textSecondary, cursor: 'pointer', display: 'inline-flex', gap: 7, alignItems: 'center' });
const iconButton = colors => ({ border: 0, background: 'transparent', color: colors.textSecondary, cursor: 'pointer' });
const input = colors => ({ width: '100%', boxSizing: 'border-box', padding: '10px 11px', borderRadius: 8, border: `1px solid ${colors.border}`, background: colors.bgApp, color: colors.textPrimary, outline: 'none' });
const label = colors => ({ color: colors.textSecondary, fontSize: 12 });
const platformButton = (active, colors) => ({ ...secondary(colors), color: active ? colors.green : colors.textSecondary, borderColor: active ? colors.green : colors.border });
const cell = colors => ({ padding: 8, borderBottom: `1px solid ${colors.border}`, color: colors.textSecondary, whiteSpace: 'nowrap' });
