import { useCallback, useEffect, useState } from 'react';
import { ArrowLeft, Inbox, Paperclip, RefreshCw, Search } from 'lucide-react';
import { useTheme } from '../theme.js';
import { api } from '../utils/api.js';
import './mailbox.css';

const dateFormat = new Intl.DateTimeFormat('es-CL', { dateStyle: 'short', timeStyle: 'short' });
const endpoint = '/mailbox/messages';
const sentEndpoint = '/mailbox/sent';
const emptyDraft = { subject: '', text: '' };
const errorMessage = (error, fallback) => error.response?.data?.error || fallback;

export default function MailboxPanel({ mailbox, isMobile }) {
  const { colors } = useTheme();
  const [inbox, setInbox] = useState(null);
  const [search, setSearch] = useState('');
  const [term, setTerm] = useState('');
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [page, setPage] = useState(0);
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState(null);
  const [error, setError] = useState('');
  const [folder, setFolder] = useState('inbox');
  const [composer, setComposer] = useState(null);
  const sentFolder = folder === 'sent';

  function changeFolder(next) {
    setFolder(next);
    setSelected(null);
    setInbox(null);
    setPage(0);
  }

  function forward(message) {
    setComposer({
      from: message.recipient,
      subject: (/^fwd:/i.test(message.subject) ? message.subject : 'Fwd: ' + message.subject).slice(0, 250),
      text: ('\n\n---------- Mensaje reenviado ----------\nDe: ' + message.sender
        + '\nAsunto: ' + message.subject + '\n\n' + message.body).slice(0, 20000),
    });
  }

  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  useEffect(() => {
    const controller = new AbortController();
    const load = () => api.get(sentFolder ? sentEndpoint : endpoint, {
      params: sentFolder ? { page } : { q: term, unread: unreadOnly ? '1' : '0', page },
      signal: controller.signal,
    }).then(({ data }) => {
      if (!controller.signal.aborted) {
        setInbox(data);
        setError('');
      }
    }).catch(() => {
      if (!controller.signal.aborted) setError('No se pudo actualizar la bandeja.');
    });
    load();
    const timer = setInterval(load, 30000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [term, unreadOnly, page, revision, sentFolder]);

  return (
    <section className="resel-mail" style={{
      '--mail-bg': colors.bgApp, '--mail-panel': colors.bgPanel, '--mail-input': colors.bgInput,
      '--mail-active': colors.bgAccent, '--mail-border': colors.borderStrong,
      '--mail-text': colors.textPrimary, '--mail-muted': colors.textSecondary,
      '--mail-accent': colors.green, '--mail-error': colors.red,
    }}>
      <header className="resel-mail__header">
        {isMobile && selected && (
          <button type="button" onClick={() => setSelected(null)} aria-label="Volver a la bandeja"><ArrowLeft size={19} /></button>
        )}
        <div><h1>Correos</h1><span>{mailbox.address}</span></div>
        <button type="button" onClick={refresh} aria-label="Actualizar bandeja"><RefreshCw size={18} /></button>
        {mailbox.canReply && (
          <button type="button" className="resel-mail__primary" onClick={() => setComposer(emptyDraft)}>Redactar</button>
        )}
      </header>
      <nav className="resel-mail__folders" aria-label="Carpetas de correo">
        <button type="button" onClick={() => !sentFolder || changeFolder('inbox')} aria-pressed={!sentFolder}>Recibidos</button>
        <button type="button" onClick={() => sentFolder || changeFolder('sent')} aria-pressed={sentFolder}>Enviados</button>
      </nav>
      {error && <p className="resel-mail__notice" role="alert">{error}</p>}
      {!mailbox.connected && <p className="resel-mail__notice" role="status">Recepción pendiente de configurar.</p>}
      <div className="resel-mail__columns">
        {(!isMobile || !selected) && (
          <div className="resel-mail__list" aria-label={sentFolder ? "Correos enviados" : "Bandeja de entrada"}>
            {!sentFolder && <><form className="resel-mail__search" onSubmit={(event) => {
              event.preventDefault();
              setPage(0);
              setTerm(search.trim());
            }}>
              <input aria-label="Buscar por asunto o remitente" placeholder="Buscar correos" value={search}
                onChange={(event) => { setSearch(event.target.value); if (!event.target.value) { setTerm(''); setPage(0); } }} />
              <button aria-label="Buscar"><Search size={17} /></button>
            </form>
            <label className="resel-mail__filter">
              <input type="checkbox" checked={unreadOnly} onChange={(event) => {
                setUnreadOnly(event.target.checked);
                setPage(0);
              }} />
              Solo no leídos {inbox && `(${inbox.unread})`}
            </label></>}
            {inbox?.messages.map((message) => (
              <button key={message.id} type="button" className="resel-mail__row"
                aria-pressed={selected === message.id} data-unread={!sentFolder && !message.read_at}
                onClick={() => setSelected(message.id)}>
                <span>{sentFolder ? message.recipients.join(', ') : message.sender}</span>
                <strong>{message.subject || '(Sin asunto)'}</strong>
                <time dateTime={message.sent_at || message.received_at}>{dateFormat.format(new Date(message.sent_at || message.received_at))}</time>
              </button>
            ))}
            {inbox?.messages.length === 0 && <p className="resel-mail__empty">No hay correos para mostrar.</p>}
            {!inbox && !error && <p className="resel-mail__empty">Cargando correos…</p>}
            {(page > 0 || inbox?.hasMore) && (
              <nav className="resel-mail__pager" aria-label="Páginas de correo">
                <button type="button" disabled={!page} onClick={() => setPage(page - 1)}>Anterior</button>
                <button type="button" disabled={!inbox?.hasMore} onClick={() => setPage(page + 1)}>Siguiente</button>
              </nav>
            )}
          </div>
        )}
        {selected
          ? sentFolder
            ? <SentMessage message={inbox?.messages.find((message) => message.id === selected)} />
            : <MailMessage key={selected} id={selected} canReply={mailbox.canReply} onRead={refresh} onForward={forward} />
          : !isMobile && <div className="resel-mail__placeholder"><Inbox size={28} /><p>Selecciona un correo</p></div>}
      </div>
      {composer && <NewMail mailbox={mailbox} initial={composer} onClose={() => setComposer(null)}
        onSent={() => { if (!sentFolder) changeFolder('sent'); else { setPage(0); setSelected(null); } refresh(); }} />}
    </section>
  );
}

function MailMessage({ id, canReply, onRead, onForward }) {
  const [message, setMessage] = useState(null);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState('');
  const [attempt, setAttempt] = useState(null);
  const [sending, setSending] = useState(false);
  const [busyAttachment, setBusyAttachment] = useState(null);
  const path = `${endpoint}/${id}`;

  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      const { data } = await api.get(path, { signal: controller.signal });
      if (controller.signal.aborted) return;
      setMessage(data);
      if (!data.read_at) {
        await api.patch(`${path}/read`, { read: true }, { signal: controller.signal });
        if (!controller.signal.aborted) onRead();
      }
    };
    load().catch(() => {
      if (!controller.signal.aborted) setError('No se pudo cargar el correo o actualizar su estado.');
    });
    return () => controller.abort();
  }, [path, onRead]);

  async function attachmentLink(file) {
    setError('');
    setBusyAttachment(file.id);
    try {
      const { data } = await api.get(`${path}/attachments/${file.id}`);
      window.location.assign(data.url);
    } catch {
      setError('No se pudo abrir el adjunto.');
    } finally {
      setBusyAttachment(null);
    }
  }

  async function sendReply(event) {
    event.preventDefault();
    if (sending || !draft.trim()) return;
    const requestId = attempt || crypto.randomUUID();
    setAttempt(requestId);
    setSending(true);
    setError('');
    try {
      const { data } = await api.post(`${path}/replies`, { text: draft, requestId });
      setMessage((current) => ({ ...current, replies: [...current.replies, data] }));
      setDraft('');
      setAttempt(null);
    } catch (failure) {
      setError(errorMessage(failure, 'No se pudo confirmar el envío. Puedes reintentar.'));
    } finally {
      setSending(false);
    }
  }

  return (
    <article className="resel-mail__message">
      {error && <p className="resel-mail__notice" role="alert">{error}</p>}
      {!message && !error && <p>Cargando correo…</p>}
      {message && <>
        <h2>{message.subject || '(Sin asunto)'}</h2>
        <div className="resel-mail__meta"><strong>{message.sender}</strong>
          <time dateTime={message.received_at}>{dateFormat.format(new Date(message.received_at))}</time>
        </div>
        {message.recipient && <p className="resel-mail__recipient">Para {message.recipient}</p>}
        {canReply && <button type="button" onClick={() => onForward(message)}>Reenviar</button>}
        <div className="resel-mail__body">{message.body || 'Este correo no contiene texto.'}</div>
        {message.attachments.length > 0 && <div className="resel-mail__attachments">
          {message.attachments.map((file) => (
            <button key={file.id} type="button" onClick={() => attachmentLink(file)} disabled={Boolean(busyAttachment)}>
              <Paperclip size={16} /> {file.filename}
            </button>
          ))}
        </div>}
        {message.replies.map((reply) => (
          <div key={reply.request_id} className="resel-mail__reply">
            <div className="resel-mail__meta"><strong>Respuesta enviada</strong>
              <time dateTime={reply.sent_at}>{dateFormat.format(new Date(reply.sent_at))}</time>
            </div>
            <div className="resel-mail__body">{reply.body}</div>
          </div>
        ))}
        {canReply && message.reply_to && (
          <form className="resel-mail__composer" onSubmit={sendReply}>
            <label htmlFor="resel-mail-reply">Responder a {message.reply_to}</label>
            <textarea id="resel-mail-reply" rows="4" value={draft} readOnly={Boolean(attempt)}
              onChange={(event) => setDraft(event.target.value)} maxLength={20000} required />
            <button type="submit" disabled={sending || !draft.trim()}>
              {sending ? 'Enviando…' : attempt ? 'Reintentar envío' : 'Enviar respuesta'}
            </button>
          </form>
        )}
      </>}
    </article>
  );
}

function SentMessage({ message }) {
  if (!message) return null;
  return (
    <article className="resel-mail__message">
      <h2>{message.subject || '(Sin asunto)'}</h2>
      <div className="resel-mail__meta">
        <strong>{message.sender}</strong>
        <time dateTime={message.sent_at}>{dateFormat.format(new Date(message.sent_at))}</time>
      </div>
      <p>Para {message.recipients.join(', ')}</p>
      {message.cc.length > 0 && <p>CC {message.cc.join(', ')}</p>}
      {message.bcc.length > 0 && <p>CCO {message.bcc.join(', ')}</p>}
      <div className="resel-mail__body">{message.body}</div>
      {message.filenames.length > 0 && <p>Adjuntos: {message.filenames.join(', ')}</p>}
    </article>
  );
}

const splitRecipients = (text) => text.split(/[,;\s]+/).filter(Boolean);

function encodeAttachment(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ filename: file.name, content: String(reader.result).split(',')[1] });
    reader.onerror = () => reject(new Error('No se pudo leer el adjunto.'));
    reader.readAsDataURL(file);
  });
}

function NewMail({ mailbox, initial, onClose, onSent }) {
  const addresses = [mailbox.address, ...(mailbox.aliases || [])];
  const [from, setFrom] = useState(addresses.includes(initial.from) ? initial.from : mailbox.address);
  const [to, setTo] = useState('');
  const [cc, setCc] = useState('');
  const [bcc, setBcc] = useState('');
  const [showCopies, setShowCopies] = useState(false);
  const [subject, setSubject] = useState(initial.subject);
  const [body, setBody] = useState(initial.text);
  const [files, setFiles] = useState([]);
  const [attempt, setAttempt] = useState(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');

  async function send(event) {
    event.preventDefault();
    if (sending) return;
    setError('');
    if (files.length > 10 || files.some((file) => !file.size)
      || files.reduce((size, file) => size + file.size, 0) > 6 * 1024 * 1024) {
      setError('Puedes adjuntar hasta 10 archivos no vacíos y 6 MB en total.');
      return;
    }
    setSending(true);
    try {
      const request = attempt || {
        requestId: crypto.randomUUID(), from, to: splitRecipients(to), cc: splitRecipients(cc),
        bcc: splitRecipients(bcc), subject, text: body,
        attachments: await Promise.all(files.map(encodeAttachment)),
      };
      setAttempt(request);
      await api.post(sentEndpoint, request);
      onSent();
      onClose();
    } catch (failure) {
      if (failure.response?.status === 400) setAttempt(null);
      setError(errorMessage(failure, 'No se pudo confirmar el envío. Puedes reintentar.'));
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="resel-mail__overlay">
      <form className="resel-mail__compose" onSubmit={send} role="dialog" aria-modal="true" aria-labelledby="resel-mail-new-title">
        <div className="resel-mail__meta"><h2 id="resel-mail-new-title">Nuevo correo</h2>
          <button type="button" onClick={onClose} disabled={sending}>Cerrar</button>
        </div>
        {error && <p className="resel-mail__notice" role="alert">{error}</p>}
        <fieldset disabled={Boolean(attempt) || sending}>
          <label>De <select value={from} onChange={(event) => setFrom(event.target.value)}>
            {addresses.map((address) => <option key={address}>{address}</option>)}
          </select></label>
          <label>Para <input autoFocus required value={to} onChange={(event) => setTo(event.target.value)}
            placeholder="correo@ejemplo.com" /></label>
          <button type="button" onClick={() => setShowCopies(!showCopies)} aria-expanded={showCopies}>CC y CCO</button>
          {showCopies && <>
            <label>CC <input value={cc} onChange={(event) => setCc(event.target.value)} /></label>
            <label>CCO <input value={bcc} onChange={(event) => setBcc(event.target.value)} /></label>
          </>}
          <label>Asunto <input required maxLength={250} value={subject}
            onChange={(event) => setSubject(event.target.value)} /></label>
          <label>Mensaje <textarea rows="8" maxLength={20000} value={body}
            onChange={(event) => setBody(event.target.value)} /></label>
          <label>Adjuntos <input type="file" multiple onChange={(event) => setFiles(Array.from(event.target.files))} /></label>
        </fieldset>
        <button className="resel-mail__primary" type="submit" disabled={sending || (!body.trim() && !files.length)}>
          {sending ? 'Enviando…' : attempt ? 'Reintentar envío' : 'Enviar correo'}
        </button>
      </form>
    </div>
  );
}
