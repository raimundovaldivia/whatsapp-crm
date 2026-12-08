import { useEffect, useRef, useState } from 'react';
import { api } from '../utils/api.js';
import { useTheme } from '../theme.js';

const endpoint = '/conversations/history-import';
const maxFileBytes = 9 * 1024 * 1024;

export default function WhatsAppHistoryImport({ onClose, onImported }) {
  const { colors } = useTheme();
  const dialog = useRef(null);
  const [channels, setChannels] = useState([]);
  const [channelId, setChannelId] = useState('');
  const [file, setFile] = useState(null);
  const [preview, setPreview] = useState(null);
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    dialog.current.showModal();
    api.get(endpoint + '/channels', { signal: controller.signal }).then(({ data }) => {
      setChannels(data.channels);
      if (data.channels.length === 1) setChannelId(String(data.channels[0].id));
    }).catch(err => {
      if (!controller.signal.aborted) setError(err.response?.data?.error || 'No se pudieron cargar los canales de despacho.');
    });
    return () => controller.abort();
  }, []);

  async function submit() {
    setBusy(true);
    setError('');
    try {
      if (file.size > maxFileBytes) throw new Error('El archivo JSON supera los 9 MB.');
      let history;
      try { history = JSON.parse(await file.text()); }
      catch { throw new Error('El archivo no contiene un historial JSON válido.'); }
      const { data } = await api.post(endpoint + (preview ? '/apply' : '/preview'), {
        channelId: Number(channelId), history,
      }, { timeout: 90000 });
      if (preview) {
        setResult(data);
        onImported?.();
      } else {
        setPreview(data);
      }
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'No se pudo cargar el historial.');
    } finally {
      setBusy(false);
    }
  }

  const counts = result || preview;
  const noChanges = preview && !preview.newMessages && !preview.availableAttachments;
  return (
    <dialog ref={dialog} aria-labelledby="history-title" onCancel={event => {
      event.preventDefault();
      if (!busy) onClose();
    }} style={{
      color: colors.textPrimary, background: colors.bgPanel, border: '1px solid ' + colors.border,
      borderRadius: 12, padding: 22, width: 'min(460px, calc(100vw - 28px))', maxHeight: '90vh', boxSizing: 'border-box',
    }}>
      <h2 id="history-title" style={{ margin: '0 0 16px', fontSize: 18 }}>Importar historial de WhatsApp</h2>
      <form onSubmit={event => { event.preventDefault(); submit(); }} style={{ display: 'grid', gap: 14, fontSize: 14 }}>
        <label style={{ display: 'grid', gap: 6 }}>
          Línea de despacho
          <select required value={channelId} disabled={busy || !!result} onChange={event => {
            setChannelId(event.target.value);
            setPreview(null);
            setError('');
          }}>
            <option value="">Selecciona una línea</option>
            {channels.map(channel => (
              <option key={channel.id} value={channel.id}>{channel.name} · +{channel.phone_number}</option>
            ))}
          </select>
        </label>
        <label style={{ display: 'grid', gap: 6 }}>
          Historial y adjuntos en un archivo JSON
          <input type="file" accept=".json,application/json" required disabled={busy || !!result} onChange={event => {
            setFile(event.target.files[0] || null);
            setPreview(null);
            setError('');
          }} />
        </label>
        {counts && <div aria-live="polite" style={{ display: 'grid', gap: 5 }}>
          {result ? <>
            <strong>{result.imported} mensajes importados · {result.attachments} adjuntos guardados</strong>
            <span>{result.existingMessages} mensajes ya estaban en Resel.</span>
          </> : <>
            <strong>{preview.received} mensajes de {preview.conversations} conversaciones</strong>
            <span>{preview.newMessages} nuevos · {preview.existingMessages} ya guardados</span>
            <span>{preview.availableAttachments} adjuntos disponibles para cargar</span>
          </>}
          {!!counts.conflicts && <span>{counts.conflicts} mensajes con coincidencias en otro chat quedaron fuera.</span>}
          {!!counts.missingAttachments && <span>{counts.missingAttachments} mensajes tienen el archivo original pendiente.</span>}
        </div>}
        {error && <p role="alert" style={{ color: colors.error || '#c4433c', margin: 0 }}>{error}</p>}
        <div style={{ display: 'flex', gap: 12, justifyContent: 'flex-end' }}>
          <button type="button" disabled={busy} onClick={onClose}>Cerrar</button>
          {!result && <button type="submit" disabled={busy || !file || !channelId || !!noChanges}>
            {busy ? 'Procesando…' : preview ? 'Confirmar importación' : 'Revisar archivo'}
          </button>}
        </div>
      </form>
    </dialog>
  );
}
