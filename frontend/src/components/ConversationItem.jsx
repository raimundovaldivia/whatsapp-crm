import WhatsAppProfilePicture from './WhatsAppProfilePicture.jsx';
import { timeAgo } from '../utils/dates.js';
import { Bot, User, MessagesSquare, Pin, StickyNote } from 'lucide-react';
import { useTheme } from '../theme.js';
import { useConversationDraft } from '../hooks/useConversationDraft.js';

export default function ConversationItem({ conversation, draftConversationId = conversation.id, drafts, selected, onClick, now = Date.now() }) {
  const { colors } = useTheme();
  const draft = useConversationDraft(drafts, draftConversationId).trim();
  const { contact_name, phone_number, last_message, last_message_at, unread_count, agent_mode } = conversation;

  const timeAgoStr = timeAgo(last_message_at);
  const previewMessage = last_message?.replace(/^(📷 Imagen|🎤 Audio) de WhatsApp \(archivo no disponible\)$/, '$1 de WhatsApp');

  // Si el nombre es genérico, mostrar el teléfono como identificador principal
  const isDefaultName = !contact_name || contact_name === 'Cliente' || contact_name === phone_number;
  const displayName   = isDefaultName ? (phone_number || '?') : contact_name;
  const displayPhone  = isDefaultName ? null : phone_number;   // subtitle solo cuando hay nombre real

  const initials = (contact_name || phone_number || '?')
    .split(' ')
    .map(w => w[0])
    .join('')
    .substring(0, 2)
    .toUpperCase();

  const avatarColor = stringToColor(phone_number || contact_name || '');
  const qualification = qualificationView(conversation);
  const isActiveSale = ['interested', 'collecting_order'].includes(conversation.pipeline_state);
  const isVeryHot = conversation.pipeline_state === 'collecting_order';
  const holdUntil = conversation.same_day_hold_until ? new Date(conversation.same_day_hold_until).getTime() : null;
  const chileDay = value => new Date(value).toLocaleDateString('en-CA', { timeZone: 'America/Santiago' });
  const currentHold = holdUntil && chileDay(holdUntil) === chileDay(now) ? holdUntil : null;
  const holdMinutes = currentHold ? Math.max(0, Math.ceil((currentHold - now) / 60000)) : null;
  const closingLabel = isActiveSale && currentHold
    ? (currentHold > now ? `⏱ Hoy · ${holdMinutes} min` : '⚠️ Revisar despacho')
    : isActiveSale ? (isVeryHot ? '🔥 Muy caliente' : '🔥 Caliente') : null;

  return (
    <div
      data-conversation-id={conversation.id}
      data-conversation-activity={last_message_at}
      onClick={onClick}
      style={{
        display: 'flex',
        alignItems: 'center',
        padding: '10px 16px',
        gap: '12px',
        cursor: 'pointer',
        backgroundColor: selected ? colors.bgHover : 'transparent',
        borderBottom: `1px solid ${colors.border}`,
        transition: 'background 0.15s',
        position: 'relative',
      }}
      onMouseEnter={e => { if (!selected) e.currentTarget.style.backgroundColor = colors.bgSub; }}
      onMouseLeave={e => { if (!selected) e.currentTarget.style.backgroundColor = 'transparent'; }}
    >
      {/* Avatar */}
      <div style={{
        width: '46px',
        height: '46px',
        borderRadius: '50%',
        backgroundColor: avatarColor,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
        fontSize: '16px',
        fontWeight: 600,
        color: 'white',
        position: 'relative',
      }}>
        <WhatsAppProfilePicture conversation={conversation} initials={initials} />
        {/* Indicador modo agente */}
        <div style={{
          position: 'absolute',
          bottom: 0,
          right: 0,
          width: '16px',
          height: '16px',
          borderRadius: '50%',
          backgroundColor: agent_mode === 'ai' ? colors.green : agent_mode === 'coordinating' ? colors.purpleSoft : colors.yellow,
          border: `2px solid ${colors.bgApp}`,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}>
          {agent_mode === 'ai' ? <Bot size={8} color="white" />
            : agent_mode === 'coordinating' ? <MessagesSquare size={8} color="white" />
            : <User size={8} color="white" />}
        </div>
      </div>

      {/* Info */}
      <div style={{ flex: 1, overflow: 'hidden' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
          <div style={{ overflow: 'hidden' }}>
            <span style={{
              fontSize: '14px',
              fontWeight: unread_count > 0 ? 600 : 500,
              color: colors.textPrimary,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              display: 'block',
              maxWidth: '175px',
            }}>
              {displayName}
            </span>
            {displayPhone && <span style={{ fontSize: '11px', color: colors.textSecondary, display: 'block' }}>{displayPhone}</span>}
          </div>
          <div style={{ display:'flex', alignItems:'center', gap:'5px', flexShrink:0 }}>
            {conversation.contact_notes && <StickyNote size={11} color="#f59e0b" aria-label="Tiene nota" />}
            {conversation.is_pinned && <Pin size={11} color={colors.green} fill="currentColor" aria-label="Chat fijado" />}
            <span style={{ fontSize: '11px', color: unread_count > 0 ? colors.green : colors.textSecondary }}>
              {timeAgoStr}
            </span>
          </div>
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '2px' }}>
          <span style={{
            fontSize: '13px',
            color: colors.textSecondary,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            flex: 1,
            display: 'flex', alignItems: 'center', gap: '4px',
          }}>
            {draft ? <strong style={{ color: colors.red, flexShrink: 0 }}>Borrador:</strong> : agent_mode === 'ai' && last_message && (
              <Bot size={10} color={colors.green} style={{ flexShrink: 0, opacity: 0.8 }} />
            )}
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{draft || previewMessage || 'Sin mensajes'}</span>
          </span>
          {unread_count > 0 && (
            <span style={{
              backgroundColor: colors.green,
              color: 'white',
              borderRadius: '50%',
              minWidth: '20px',
              height: '20px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: '11px',
              fontWeight: 700,
              flexShrink: 0,
              marginLeft: '8px',
            }}>
              {unread_count > 99 ? '99+' : unread_count}
            </span>
          )}
        </div>
        <div style={{ marginTop: '4px', display: 'flex', alignItems: 'center', gap: '5px' }}>
          {qualification && !conversation.hot_lead_excluded && (
            <span title={qualification.title} aria-label={qualification.title} style={{
              fontSize: '10px', fontWeight: 750, padding: '2px 6px', borderRadius: '10px',
              color: qualification.color, backgroundColor: qualification.background,
              border: `1px solid ${qualification.color}55`, whiteSpace: 'nowrap',
            }}>
              {qualification.label} · {conversation.lead_score || 0}
            </span>
          )}
          {closingLabel && (
            <span style={{
              fontSize: '10px', fontWeight: 800, padding: '2px 6px', borderRadius: '10px',
              color: currentHold && currentHold <= now ? '#fecaca' : '#fed7aa',
              backgroundColor: currentHold && currentHold <= now ? '#dc262622' : '#f9731622',
              border: `1px solid ${currentHold && currentHold <= now ? '#dc262666' : '#f9731666'}`,
            }}>{closingLabel}</span>
          )}
          {conversation.attribution_first_seen_at && (
            <span title={conversation.attribution_campaign_name || conversation.attribution_headline || 'Llegó desde un anuncio'} style={{
              fontSize: '10px', fontWeight: 750, padding: '2px 6px', borderRadius: '10px',
              color: '#c4b5fd', backgroundColor: '#7c3aed22', border: '1px solid #8b5cf655',
            }}>📣 Ads</span>
          )}
          <span style={{
            fontSize: '10px', fontWeight: 700, padding: '2px 6px', borderRadius: '10px',
            color: conversation.whatsapp_provider === 'evolution' ? '#60a5fa' : colors.green,
            backgroundColor: conversation.whatsapp_provider === 'evolution' ? '#2563eb22' : `${colors.green}18`,
            border: `1px solid ${conversation.whatsapp_provider === 'evolution' ? '#3b82f655' : colors.green + '44'}`,
          }}>
            {conversation.whatsapp_provider === 'evolution' ? 'Evolution' : conversation.whatsapp_provider === 'kapso' ? 'Kapso' : 'WhatsApp oficial'}
          </span>
          <span style={{ fontSize: '10px', color: colors.textSecondary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {conversation.whatsapp_channel_phone ? `+${String(conversation.whatsapp_channel_phone).replace(/^\+/, '')}` : conversation.whatsapp_channel_name}
          </span>
        </div>
      </div>
    </div>
  );
}

function qualificationView(conversation) {
  const views = {
    exploring:  { label: 'Explorando', color: '#94a3b8', background: '#64748b18' },
    interested: { label: 'Interesado', color: '#38bdf8', background: '#0ea5e918' },
    hot:        { label: 'Caliente', color: '#fb923c', background: '#f9731618' },
    very_hot:   { label: 'Muy caliente', color: '#ef4444', background: '#ef444418' },
    future:     { label: 'Futuro', color: '#a78bfa', background: '#8b5cf618' },
    won:        { label: 'Ganado', color: '#22c55e', background: '#22c55e18' },
    discarded:  { label: 'Descartado', color: '#9ca3af', background: '#6b728018' },
  };
  const view = views[conversation.lead_temperature];
  if (!view) return null;
  let reasons = conversation.qualification_reasons;
  if (typeof reasons === 'string') {
    try { reasons = JSON.parse(reasons); } catch { reasons = []; }
  }
  const detail = Array.isArray(reasons) && reasons.length ? reasons.join(' · ') : 'Sin señales comerciales suficientes';
  return { ...view, title: `${view.label} (${conversation.lead_score || 0}/100): ${detail}` };
}

function stringToColor(str) {
  const colors = [
    '#e57373', '#f06292', '#ba68c8', '#9575cd',
    '#7986cb', '#64b5f6', '#4dd0e1', '#4db6ac',
    '#81c784', '#dce775', '#ffb74d', '#ff8a65',
  ];
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = str.charCodeAt(i) + ((hash << 5) - hash);
  }
  return colors[Math.abs(hash) % colors.length];
}
