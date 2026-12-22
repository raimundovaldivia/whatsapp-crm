import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { formatTime } from '../utils/dates.js';
import { Bot, User, Check, CheckCheck, AlertCircle, Clock, FileText, Image, SmilePlus, Reply, MapPin, Trash2, X } from 'lucide-react';
import { useTheme } from '../theme.js';
import { API_BASE, conversationsAPI } from '../utils/api.js';
import { authSession } from '../utils/browser-session.js';

/** URL autenticada para media (imagen/audio) — requiere _token en query param.
 *  El mediaId puede ser un WhatsApp media ID o una URL directa de Kapso.
 *  Se codifica en base64url para que sea seguro en el path. */
export function mediaUrl(mediaId) {
  if (!mediaId) return '';
  const token = authSession.token || '';
  // Base64url encode: permite embeber cualquier string (incluyendo URLs) sin romper el routing
  const encoded = btoa(mediaId).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${API_BASE}/api/conversations/media/${encoded}?_token=${encodeURIComponent(token)}`;
}

/** Detecta si el contenido es un template y separa nombre + body */
function parseTemplateContent(content) {
  if (!content?.startsWith('[Template:')) return null;
  const nameMatch = content.match(/^\[Template:\s*([^\]]+)\]/);
  if (!nameMatch) return null;
  const name = nameMatch[1].trim();
  const rest = content.slice(nameMatch[0].length).trim();
  return { name, body: rest || null };
}

function ChatImage({ src, alt, onError, style }) {
  const [open, setOpen] = useState(false);
  const dialog = useRef(null);
  useEffect(() => {
    if (open) dialog.current?.showModal();
  }, [open]);

  return (
    <>
      <button type="button" aria-label={`Ampliar ${alt.toLowerCase()}`} onClick={() => setOpen(true)}
        style={{ display: 'block', maxWidth: '100%', padding: 0, border: 0, background: 'transparent', cursor: 'zoom-in' }}>
        <img src={src} alt={alt} style={style} onError={onError} />
      </button>
      {open && createPortal(
        <dialog ref={dialog} aria-label={alt} onClose={() => setOpen(false)}
          onClick={event => { if (event.target === event.currentTarget) dialog.current?.close(); }}
          style={{ width: '100vw', height: '100dvh', maxWidth: 'none', maxHeight: 'none', margin: 0,
            padding: 0, border: 0, background: 'rgba(8, 12, 20, 0.92)' }}>
          <button type="button" aria-label="Cerrar imagen" autoFocus onClick={() => dialog.current?.close()}
            style={{ position: 'absolute', top: '16px', right: '16px', display: 'grid', placeItems: 'center',
              width: '44px', height: '44px', border: 0, borderRadius: '50%', background: '#252a34', color: '#fff', cursor: 'pointer' }}>
            <X size={23} />
          </button>
          <div style={{ position: 'absolute', inset: '68px 16px 24px', display: 'grid', placeItems: 'center', pointerEvents: 'none' }}>
            <img src={src} alt={alt} style={{ maxWidth: '100%', maxHeight: '100%', minHeight: 0, objectFit: 'contain', pointerEvents: 'auto' }} />
          </div>
        </dialog>,
        document.body
      )}
    </>
  );
}

const QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏', '🙌'];

export default function MessageBubble({ message, conversation, onReact, onReply, onDelete }) {
  const { colors, isDark } = useTheme();
  const [mediaFailed, setMediaFailed] = useState(false);
  const [queueError, setQueueError] = useState('');
  const [queueBusy, setQueueBusy] = useState(false);
  const [showReactions, setShowReactions] = useState(false);
  const [sendingReaction, setSendingReaction] = useState(false);
  const [reactionError, setReactionError] = useState('');
  const [showDeleteOptions, setShowDeleteOptions] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const requestDelete = async (scope) => {
    setDeleting(true);
    setDeleteError('');
    try {
      await onDelete(message.conversation_id || conversation.id, message.id, scope);
    } catch (error) {
      setDeleteError(error.response?.data?.error || 'No se pudo borrar el mensaje.');
    } finally {
      setDeleting(false);
    }
  };
  const ownReaction = message.reactions?.business?.emoji;
  const customerReaction = message.reactions?.customer?.emoji;
  const react = async (emoji) => {
    setSendingReaction(true);
    setReactionError('');
    try {
      await onReact(message.conversation_id || conversation.id, message.id, emoji);
      setShowReactions(false);
    } catch (error) {
      setReactionError(error.response?.data?.error || 'No se pudo enviar la reacción');
    } finally {
      setSendingReaction(false);
    }
  };
  const queue = message.outbound_queue;
  const canReleaseReply = queue?.state === 'queued' && message.sent_by === 'human' && message.type === 'text'
    && JSON.parse(localStorage.getItem('crm_org') || '{}')?.slug === 'diez-rios-mrs96z69';
  const waiting = queue && queue.state !== 'sent';
  const due = queue?.dueAt ? new Date(queue.dueAt).toLocaleString('es-CL', { timeZone: 'America/Santiago', dateStyle: 'short', timeStyle: 'short' }) : '';
  const queuedLabel = queue?.orderNotice ? 'En cola de avisos · un WhatsApp cada 2 minutos'
    : `En cola · envío desde ${due}, hora de Chile (08:30–21:00)`;
  const cancelQueued = async () => {
    setQueueBusy(true); setQueueError('');
    try { await conversationsAPI.cancelQueuedMessage(conversation.id, message.id); }
    catch (error) { setQueueError(error.response?.data?.error || 'No se pudo cancelar'); }
    finally { setQueueBusy(false); }
  };
  const sendQueuedReply = async () => {
    setQueueBusy(true); setQueueError('');
    try { await conversationsAPI.sendQueuedReply(message.conversation_id || conversation.id, message.id); }
    catch (error) { setQueueError(error.response?.data?.error || 'No se pudo verificar el envío'); }
    finally { setQueueBusy(false); }
  };
  const isOutbound = message.direction === 'outbound';
  const isAI = message.sent_by === 'ai';
  const driverName = message.agent_type?.startsWith('driver:')
    ? message.agent_type.slice('driver:'.length).trim()
    : '';

  const time = message.created_at ? formatTime(message.created_at) : '';

  const StatusIcon = ({ status }) => {
    if (status === 'failed') return <AlertCircle size={14} aria-label="No enviado" style={{ color: colors.red }} />;
    if (status === 'pending' || !status) return <Clock size={14} aria-label="Pendiente de confirmación" style={{ color: colors.textSecondary }} />;
    if (status === 'read')      return <CheckCheck size={14} style={{ color: '#53bdeb' }} />;
    if (status === 'delivered') return <CheckCheck size={14} style={{ color: colors.textSecondary }} />;
    return <Check size={14} style={{ color: colors.textSecondary }} />;
  };

  const getOutboundBg = () => {
    if (isAI) return isDark ? colors.bgAccent : colors.greenTint;
    return isDark ? colors.bgAccent2 : '#dce8ff';
  };

  const templateData = parseTemplateContent(message.content);
  const location = /^📍 (Ubicación compartida|Ubicación en tiempo real): (https:\/\/www\.google\.com\/maps\/search\/\?api=1&query=-?\d+(?:\.\d+)?,-?\d+(?:\.\d+)?)$/.exec(message.content || '');
  const provider = message.whatsapp_provider || conversation?.whatsapp_provider;
  const canDelete = onDelete && !['queued', 'processing'].includes(queue?.state);
  const canDeleteForEveryone = provider === 'evolution' && isOutbound && message.whatsapp_message_id
    && message.status !== 'failed' && Date.now() - new Date(message.created_at).getTime() < 48 * 60 * 60 * 1000;
  const canReact = onReact && provider === 'evolution' && message.whatsapp_message_id && message.status !== 'failed';
  const canReply = onReply && provider === 'evolution' && message.type === 'text'
    && message.whatsapp_message_id && message.status !== 'failed' && message.content?.trim();
  const businessPhone = message.business_phone_number || conversation?.whatsapp_channel_phone;
  const channelName = message.whatsapp_channel_name || conversation?.whatsapp_channel_name;
  const channelLabel = `${provider === 'evolution' ? 'Evolution' : provider === 'kapso' ? 'Kapso' : 'WhatsApp oficial'}${businessPhone ? ` · +${String(businessPhone).replace(/^\+/, '')}` : channelName ? ` · ${channelName}` : ''}`;

  if (message.type === 'deleted') {
    return (
      <div style={{ display: 'flex', justifyContent: isOutbound ? 'flex-end' : 'flex-start', marginBottom: '2px' }}>
        <span style={{ padding: '7px 12px', borderRadius: '7px', background: colors.bgPanel, color: colors.textSecondary, fontSize: '13px', fontStyle: 'italic' }}>
          Mensaje eliminado <small>{time}</small>
        </span>
      </div>
    );
  }

  return (
    <div style={{
      display: 'flex',
      justifyContent: isOutbound ? 'flex-end' : 'flex-start',
      marginBottom: '2px',
    }}>
      <div style={{
        maxWidth: templateData ? '85%' : '65%',
        display: 'flex',
        flexDirection: 'column',
        alignItems: isOutbound ? 'flex-end' : 'flex-start',
      }}>
        {/* Label del remitente */}
        {isOutbound && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '4px', marginBottom: '2px', paddingRight: '4px' }}>
            {isAI ? (
              <><Bot size={11} color={colors.green} /><span style={{ fontSize: '11px', color: colors.green }}>Agente IA</span></>
            ) : driverName ? (
              <><User size={11} color={colors.blue || '#38bdf8'} /><span style={{ fontSize: '11px', color: colors.blue || '#38bdf8' }}>Repartidor · {driverName}</span></>
            ) : (
              <><User size={11} color={colors.yellow} /><span style={{ fontSize: '11px', color: colors.yellow }}>Tú</span></>
            )}
          </div>
        )}
        <div style={{ fontSize: '9px', color: colors.textSecondary, marginBottom: '2px', padding: '0 4px', opacity: 0.9 }}>
          {isOutbound ? `${waiting ? 'Preparado para' : 'Enviado por'} ${channelLabel}` : `Recibido en ${channelLabel}`}
        </div>

        {isOutbound && message.status === 'failed' && !waiting && (
          <div role="alert" style={{ color: colors.red, fontSize: '12px', marginBottom: '4px', maxWidth: '420px' }}>
            No enviado. {String(message.delivery_error?.code) === '131042'
              ? 'Meta informó un problema de pago o elegibilidad. Revisa la facturación y el método de pago de WhatsApp.'
              : message.delivery_error?.message || 'WhatsApp informó que el envío falló.'}
            {message.delivery_error?.code && ` (Código ${message.delivery_error.code})`}
          </div>
        )}
        {isOutbound && waiting && (
          <div style={{ color: colors.textSecondary, fontSize: '12px', marginBottom: '4px', maxWidth: '420px' }}>
            {queue.state === 'queued' ? queuedLabel
              : queue.state === 'processing' ? 'Procesando envío'
              : queue.state === 'cancelled' ? 'Envío cancelado'
              : queue.state === 'uncertain' ? 'Envío sin confirmar · revisar antes de reenviar'
              : `Pendiente de revisión · ${queue.reason || 'El chat cambió'}`}
            {canReleaseReply && <button onClick={sendQueuedReply} disabled={queueBusy} style={{ marginLeft: '8px' }}>Enviar ahora</button>}
            {queue.state === 'queued' && <button onClick={cancelQueued} disabled={queueBusy} style={{ marginLeft: '8px' }}>Cancelar envío</button>}
            {queueError && <div role="alert">{queueError}</div>}
          </div>
        )}
        {isOutbound && message.status === 'pending' && !waiting && (
          <div style={{ color: colors.textSecondary, fontSize: '11px', marginBottom: '4px' }}>Aceptado por WhatsApp · pendiente de confirmación de envío</div>
        )}
        {/* Burbuja */}
        <div style={{
          backgroundColor: isOutbound ? getOutboundBg() : colors.bgPanel,
          color: colors.textPrimary,
          padding: templateData ? '0' : '7px 12px 6px',
          borderRadius: isOutbound ? '7px 7px 0px 7px' : '0px 7px 7px 7px',
          position: 'relative',
          boxShadow: '0 1px 2px rgba(0,0,0,0.3)',
          border: isOutbound && !templateData
            ? (isAI ? 'none' : `1px solid ${isDark ? colors.border : colors.borderStrong}`)
            : templateData ? `1px solid ${colors.purple}33` : 'none',
          overflow: 'hidden',
          minWidth: templateData ? '200px' : undefined,
        }}>

          {location ? (
            <div style={{ padding: '5px 0', minWidth: '165px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '7px', fontWeight: 600, fontSize: '14px' }}>
                <MapPin size={18} color={colors.green} /> {location[1]}
              </div>
              <a href={location[2]} target="_blank" rel="noopener noreferrer"
                style={{ display: 'inline-block', marginTop: '6px', color: colors.textPrimary, fontSize: '13px' }}>
                Abrir en Google Maps
              </a>
              <div style={{ color: colors.textSecondary, textAlign: 'right', marginTop: '4px', fontSize: '11px' }}>{time}</div>
            </div>
          ) : message.type === 'sticker' ? (
            message.media_id && !mediaFailed
              ? <img src={mediaUrl(message.media_id)} alt="Sticker de WhatsApp" loading="lazy"
                  onError={() => setMediaFailed(true)} style={{ display:'block', width:'128px', height:'128px', objectFit:'contain' }} />
              : <span>Sticker no disponible</span>
          ) : message.type === 'image' && message.media_id && message.content !== '📸 [Comprobante de pago]' ? (
            /* ── Imagen real ── */
            <div style={{ padding: '4px 4px 0' }}>
              {mediaFailed ? (
                <div role="alert" style={{ padding:'12px', color:colors.textSecondary, fontSize:'12px', maxWidth:'220px' }}>
                  Esta imagen antigua ya no está disponible.
                </div>
              ) : (
                <ChatImage
                  src={mediaUrl(message.media_id)}
                  alt="Imagen de WhatsApp"
                  style={{ maxWidth: '240px', maxHeight: '280px', borderRadius: '8px', display: 'block', cursor: 'pointer', objectFit: 'cover' }}
                  onError={() => setMediaFailed(true)}
                />
              )}
              {message.content && !['📷 [Imagen]', '📷 Imagen', '📷 Foto'].includes(message.content) && (
                <p style={{ fontSize:'13px', lineHeight:1.4, margin:'6px 7px 2px', color:colors.textPrimary, whiteSpace:'pre-wrap' }}>{message.content}</p>
              )}
              <div style={{ display: 'flex', justifyContent: 'flex-end', padding: '2px 4px 4px' }}>
                <span style={{ fontSize: '11px', color: colors.textSecondary }}>{time}</span>
              </div>
            </div>
          ) : message.type === 'document' && message.media_id ? (
            <div style={{ padding:'8px 10px 6px', minWidth:'220px' }}>
              <a href={mediaUrl(message.media_id)} target="_blank" rel="noreferrer" download
                style={{ display:'flex', alignItems:'center', gap:'9px', color:colors.textPrimary, textDecoration:'none', padding:'8px', borderRadius:'7px', backgroundColor:colors.bgHover }}>
                <FileText size={22} color={colors.purple} />
                <span style={{ fontSize:'13px', fontWeight:600, overflowWrap:'anywhere' }}>{String(message.content || '📎 Archivo').split('\n')[0].replace(/^📎\s*/, '')}</span>
              </a>
              {String(message.content || '').includes('\n') && <p style={{ margin:'6px 3px 0', fontSize:'12px', color:colors.textSecondary, whiteSpace:'pre-wrap' }}>{String(message.content).split('\n').slice(1).join('\n')}</p>}
              <div style={{ display:'flex', alignItems:'center', gap:'3px', justifyContent:'flex-end', marginTop:'5px' }}><span style={{ fontSize:'11px', color:colors.textSecondary }}>{time}</span>{isOutbound && <StatusIcon status={message.status} />}</div>
            </div>
          ) : message.type === 'video' && message.media_id ? (
            /* ── Video recibido ── */
            <div style={{ padding:'6px 6px 4px', minWidth:'220px' }}>
              {mediaFailed ? (
                <div role="alert" style={{ padding:'12px', color:colors.textSecondary, fontSize:'12px' }}>
                  Este video antiguo ya no está disponible.
                </div>
              ) : (
                <video
                  controls
                  playsInline
                  preload="metadata"
                  src={mediaUrl(message.media_id)}
                  onError={() => setMediaFailed(true)}
                  style={{ width:'100%', maxWidth:'360px', maxHeight:'420px', display:'block', borderRadius:'8px', backgroundColor:'#000' }}
                >
                  Tu navegador no puede reproducir este video.
                </video>
              )}
              {message.content && message.content !== '🎥 [Video]' && (
                <p style={{ fontSize:'12px', margin:'6px 3px 0', color:colors.textSecondary, whiteSpace:'pre-wrap' }}>{message.content}</p>
              )}
              <div style={{ display:'flex', alignItems:'center', gap:'3px', justifyContent:'flex-end', marginTop:'4px' }}>
                <span style={{ fontSize:'11px', color:colors.textSecondary }}>{time}</span>
                {isOutbound && <StatusIcon status={message.status} />}
              </div>
            </div>
          ) : message.type === 'audio' && message.media_id ? (
            /* ── Audio con player ── */
            <div style={{ padding: '8px 10px 6px', minWidth: '220px' }}>
              <audio controls style={{ width: '100%', height: '36px', display: 'block', borderRadius: '6px' }}
                src={mediaUrl(message.media_id)} />
              {message.content && message.content !== '🎤 [Audio]' && (
                <p style={{ fontSize: '12px', margin: '5px 0 0', color: colors.textSecondary, fontStyle: 'italic', lineHeight: 1.4 }}>
                  {message.content.replace(/^🎤\s*/, '')}
                </p>
              )}
              <div style={{ display: 'flex', alignItems: 'center', gap: '3px', justifyContent: 'flex-end', marginTop: '3px' }}>
                <span style={{ fontSize: '11px', color: colors.textSecondary }}>{time}</span>
                {isOutbound && <StatusIcon status={message.status} />}
              </div>
            </div>
          ) : message.type === 'image' ? (
            /* ── Comprobante de pago ── */
            <div style={{ padding: '4px 4px 0' }}>
              {message.media_id && !mediaFailed && (
                <ChatImage
                  src={mediaUrl(message.media_id)}
                  alt="Comprobante de pago"
                  style={{ maxWidth: '240px', maxHeight: '280px', borderRadius: '8px 8px 0 0', display: 'block', cursor: 'pointer', objectFit: 'cover', width: '100%' }}
                  onError={() => setMediaFailed(true)}
                />
              )}
              <div style={{
                display: 'flex', alignItems: 'center', gap: '8px',
                padding: '8px 10px',
                backgroundColor: isDark ? `${colors.yellow}18` : `${colors.yellow}15`,
                border: `1px solid ${colors.yellow}44`,
                borderRadius: message.media_id ? '0 0 6px 6px' : '8px',
                marginTop: message.media_id ? '0' : '0',
              }}>
                <Image size={16} color={colors.yellow} />
                <div>
                  <div style={{ fontSize: '12px', fontWeight: 600, color: colors.textPrimary }}>Comprobante de pago</div>
                  <div style={{ fontSize: '10px', color: colors.textSecondary }}>Ver en Pagos → Comprobantes</div>
                </div>
              </div>
              <div style={{ display: 'flex', justifyContent: 'flex-end', padding: '2px 4px 4px' }}>
                <span style={{ fontSize: '11px', color: colors.textSecondary }}>{time}</span>
              </div>
            </div>
          ) : templateData ? (

            /* ── Renderizado especial para templates ── */
            <>
              {/* Header del template card */}
              <div style={{
                display: 'flex', alignItems: 'center', gap: '7px',
                padding: '8px 12px 7px',
                backgroundColor: isDark ? `${colors.purple}18` : `${colors.purple}12`,
                borderBottom: `1px solid ${colors.purple}28`,
              }}>
                <FileText size={13} color={colors.purple} />
                <span style={{ fontSize: '11px', fontWeight: 700, color: colors.purple, letterSpacing: '0.3px' }}>
                  Template de WhatsApp
                </span>
                <span style={{
                  marginLeft: 'auto', fontSize: '10px', color: colors.textMuted,
                  fontFamily: 'monospace', opacity: 0.8,
                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  maxWidth: '120px',
                }}>
                  {templateData.name}
                </span>
              </div>

              {/* Cuerpo del template */}
              <div style={{ padding: '9px 12px 6px' }}>
                {templateData.body ? (
                  <p style={{
                    fontSize: '14px', lineHeight: '1.5', whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word', margin: 0, color: colors.textPrimary,
                  }}>
                    {templateData.body}
                  </p>
                ) : (
                  <p style={{
                    fontSize: '13px', fontStyle: 'italic', color: colors.textSecondary,
                    margin: 0, lineHeight: 1.4,
                  }}>
                    Template enviado — el cliente recibirá el mensaje aprobado por Meta.
                  </p>
                )}

                {/* Timestamp */}
                <div style={{ display: 'flex', alignItems: 'center', gap: '3px', justifyContent: 'flex-end', marginTop: '4px' }}>
                  <span style={{ fontSize: '11px', color: colors.textSecondary }}>{time}</span>
                  {isOutbound && <StatusIcon status={message.status} />}
                </div>
              </div>
            </>
          ) : (
            /* ── Mensaje normal ── */
            <>
              {message.reply_quote && (
                <div style={{ borderLeft: `3px solid ${colors.green}`, background: colors.bgPanel, borderRadius: '5px', padding: '5px 8px', marginBottom: '5px', fontSize: '12px', overflowWrap: 'anywhere' }}>
                  <strong>{message.reply_quote.direction === 'outbound' ? 'Equipo' : conversation?.contact_name || 'Cliente'}</strong>
                  <div style={{ color: colors.textSecondary, display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden', whiteSpace: 'pre-wrap' }}>{message.reply_quote.content}</div>
                </div>
              )}
              <p style={{
                fontSize: '14px', lineHeight: '1.5', whiteSpace: 'pre-wrap',
                wordBreak: 'break-word', margin: 0,
              }}>
                {message.content}
              </p>
              <div style={{ display: 'flex', alignItems: 'center', gap: '3px', justifyContent: 'flex-end', marginTop: '4px' }}>
                <span style={{ fontSize: '11px', color: colors.textSecondary }}>{time}</span>
                {isOutbound && <StatusIcon status={message.status} />}
              </div>
            </>
          )}
        </div>
        {(canReply || canReact || canDelete || ownReaction || customerReaction) && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '4px', marginTop: '3px' }}>
            {customerReaction && (
              <span role="img" title="Reacción del cliente" aria-label={`Cliente: ${customerReaction}`} style={{ padding: '1px 5px', borderRadius: '10px', background: colors.bgPanel }}>
                {customerReaction}
              </span>
            )}
            {ownReaction && (
              <span role="img" title="Nuestra reacción" aria-label={`Nuestra reacción: ${ownReaction}`} style={{ padding: '1px 5px', borderRadius: '10px', background: colors.bgAccent }}>
                {ownReaction}
              </span>
            )}
            {canDelete && (
              <button
                type="button" title="Borrar mensaje" aria-label="Borrar mensaje" aria-expanded={showDeleteOptions}
                disabled={deleting}
                onClick={() => { setDeleteError(''); setShowDeleteOptions(open => !open); }}
                style={{ display: 'grid', placeItems: 'center', width: '28px', height: '28px', border: 0, borderRadius: '6px', color: colors.textSecondary, background: 'transparent', cursor: 'pointer' }}
              >
                <Trash2 size={15} />
              </button>
            )}
            {canReply && (
              <button
                type="button" title="Responder" aria-label="Responder"
                onClick={() => onReply(message)}
                style={{ display: 'grid', placeItems: 'center', width: '28px', height: '28px', border: 0, borderRadius: '6px', color: colors.textSecondary, background: 'transparent', cursor: 'pointer' }}
              >
                <Reply size={16} />
              </button>
            )}
            {canReact && (
              <button
                type="button" title="Reaccionar" aria-label="Reaccionar" aria-expanded={showReactions}
                onClick={() => setShowReactions(open => !open)}
                style={{ display: 'grid', placeItems: 'center', width: '28px', height: '28px', border: 0, borderRadius: '6px', color: colors.textSecondary, background: 'transparent', cursor: 'pointer' }}
              >
                <SmilePlus size={15} />
              </button>
            )}
          </div>
        )}
        {canDelete && showDeleteOptions && (
          <div role="group" aria-label="Opciones para borrar el mensaje" style={{ padding: '8px', borderRadius: '7px', background: colors.bgPanel, color: colors.textPrimary, fontSize: '12px' }}>
            <div style={{ marginBottom: '6px' }}>¿Dónde quieres borrar este mensaje?</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
              <button type="button" disabled={deleting} onClick={() => requestDelete('resel')}>Borrar de Resel</button>
              {canDeleteForEveryone && <button type="button" disabled={deleting} onClick={() => requestDelete('everyone')}>Borrar para todos en WhatsApp</button>}
              <button type="button" disabled={deleting} onClick={() => setShowDeleteOptions(false)}>Cancelar</button>
            </div>
            {deleteError && <div role="alert" style={{ marginTop: '6px', color: colors.red }}>{deleteError}</div>}
          </div>
        )}
        {canReact && showReactions && (
          <div role="group" aria-label="Elige una reacción" style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', padding: '4px 0' }}>
            {QUICK_REACTIONS.map(emoji => (
              <button
                key={emoji} type="button" disabled={sendingReaction} aria-pressed={emoji === ownReaction}
                title={emoji === ownReaction ? 'Quitar reacción' : `Reaccionar con ${emoji}`}
                aria-label={emoji === ownReaction ? `Quitar reacción ${emoji}` : `Reaccionar con ${emoji}`}
                onClick={() => react(emoji === ownReaction ? '' : emoji)}
                style={{ minWidth: '32px', minHeight: '32px', fontSize: '16px', borderRadius: '6px', border: `1px solid ${colors.border}`, background: emoji === ownReaction ? colors.bgAccent : colors.bgPanel, cursor: 'pointer' }}
              >
                {emoji}
              </button>
            ))}
            {ownReaction && !QUICK_REACTIONS.includes(ownReaction) && (
              <button type="button" disabled={sendingReaction} onClick={() => react('')}>Quitar reacción</button>
            )}
          </div>
        )}
        {reactionError && <span role="alert" style={{ color: colors.red, fontSize: '12px' }}>{reactionError}</span>}
      </div>
    </div>
  );
}
