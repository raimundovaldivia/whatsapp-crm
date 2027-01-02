import { useState } from 'react';
import { Trash2 } from 'lucide-react';
import { useTheme } from '../theme.js';

export default function DeleteChatMessageButton({ message, onDeleteMessage }) {
  const { colors } = useTheme();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!onDeleteMessage || !message.id || ['queued', 'processing', 'uncertain'].includes(message.outbound_queue?.state)) return null;

  const remove = async () => {
    if (!window.confirm('¿Eliminar este mensaje de Resel? La copia de WhatsApp seguirá disponible.')) return;
    setBusy(true);
    setError('');
    try {
      await onDeleteMessage(message.conversation_id, message.id);
    } catch (err) {
      setError(err.response?.data?.error || 'No se pudo eliminar el mensaje.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button type="button" aria-label="Eliminar mensaje" title="Eliminar mensaje" disabled={busy} onClick={remove}
        style={{ display: 'inline-grid', placeItems: 'center', minWidth: 24, minHeight: 24, border: 0, background: 'transparent', color: colors.textSecondary, cursor: busy ? 'wait' : 'pointer' }}>
        <Trash2 size={14} aria-hidden="true" />
      </button>
      {error && <span role="alert" style={{ color: colors.red }}>{error}</span>}
    </>
  );
}
