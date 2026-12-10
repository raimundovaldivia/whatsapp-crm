import { useEffect, useState } from 'react';
import { api } from '../utils/api.js';
import { MAX_OFFERS_PER_RECIPIENT, offerProductIds } from '../utils/broadcast-drafts.mjs';

export default function PendingCampaignEditor({ campaignId, colors, onClose, onSaved, OfferFields, products,
  offersLoading, offersError, onRetryProducts, canEditOffers }) {
  const [messages, setMessages] = useState(null);
  const [index, setIndex] = useState(0);
  const [edits, setEdits] = useState({});
  const [saving, setSaving] = useState(false);
  const [findText, setFindText] = useState('');
  const [replacement, setReplacement] = useState('');
  const [error, setError] = useState('');
  const url = `/reengagement/campaigns/${campaignId}/pending-messages`;

  useEffect(() => {
    const controller = new AbortController();
    api.get(url, { signal: controller.signal })
      .then(({ data }) => setMessages(data.messages))
      .catch(error => {
        if (!controller.signal.aborted) {
          setError(error.response?.data?.error || 'No se pudieron cargar los mensajes pendientes.');
          setMessages([]);
        }
      });
    return () => controller.abort();
  }, [url]);

  const selected = messages?.[index];
  const offers = selected ? (edits[selected.id]?.offers ?? selected.offers) : [];
  const changed = (messages || []).flatMap(({ id, message, version, offers }) => {
    const edit = edits[id];
    if (!edit) return [];
    const nextMessage = (edit.message ?? message).trim();
    const offerChanged = edit.offers !== undefined && JSON.stringify(edit.offers) !== JSON.stringify(offers);
    return nextMessage !== message || offerChanged
      ? [{ id, version, message: nextMessage, ...(offerChanged ? { offers: edit.offers } : {}) }]
      : [];
  });
  const invalid = changed.some(({ message }) => !message || message.length > 4096);
  const replacements = findText ? (messages || []).filter(row => (edits[row.id]?.message ?? row.message).includes(findText)) : [];

  function editSelected(patch) {
    setEdits(current => ({ ...current, [selected.id]: { ...current[selected.id], ...patch } }));
  }
  const fieldStyle = { width: '100%', boxSizing: 'border-box', backgroundColor: colors.bgApp,
    border: `1px solid ${colors.border}`, borderRadius: 6, color: colors.textPrimary, padding: '8px 10px' };

  async function save() {
    if (saving || !changed.length || invalid) return;
    setSaving(true);
    setError('');
    try {
      const { data } = await api.patch(url, { edits: changed });
      onSaved(data.updated);
    } catch (error) {
      setError(error.response?.data?.error || 'No se pudieron guardar los cambios.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <section aria-label="Editar mensajes pendientes" style={{ padding: 10, display: 'grid', gap: 8,
      border: `1px solid ${colors.border}`, borderRadius: 8, backgroundColor: colors.bgPanel }}>
      <strong>Editar mensajes pendientes</strong>
      {messages === null && <span role="status">Cargando mensajes…</span>}
      {messages?.length === 0 && !error && <span>Ya no quedan mensajes pendientes.</span>}
      {selected && <>
        <select aria-label="Destinatario pendiente" value={index} disabled={saving} style={fieldStyle}
          onChange={event => setIndex(Number(event.target.value))}>
          {messages.map(({ id, name, phone }, position) => (
            <option key={id} value={position}>{position + 1}. {name ? `${name} · ${phone}` : phone}</option>
          ))}
        </select>
        <textarea aria-label="Mensaje pendiente" value={edits[selected.id]?.message ?? selected.message}
          onChange={event => editSelected({ message: event.target.value })}
          rows={6} maxLength={4096} disabled={saving} style={{ ...fieldStyle, resize: 'vertical' }} />
        <details>
          <summary>Reemplazar texto en varios mensajes</summary>
          <div style={{ display: 'grid', gap: 6, marginTop: 6 }}>
            <input aria-label="Texto a buscar" placeholder="Texto a buscar" style={fieldStyle}
              value={findText} onChange={event => setFindText(event.target.value)} disabled={saving} />
            <input aria-label="Texto de reemplazo" placeholder="Texto de reemplazo" style={fieldStyle}
              value={replacement} onChange={event => setReplacement(event.target.value)} disabled={saving} />
            <button type="button" disabled={saving || !replacements.length || findText === replacement} onClick={() =>
              setEdits(current => {
                const next = { ...current };
                for (const row of replacements) next[row.id] = { ...next[row.id],
                  message: (next[row.id]?.message ?? row.message).replaceAll(findText, replacement) };
                return next;
              })}>Reemplazar en {replacements.length} mensajes</button>
          </div>
        </details>
        {canEditOffers && <>
          <strong>Ofertas vinculadas</strong>
          {offersLoading && <span role="status">Cargando productos…</span>}
          {offersError && <span role="status">{offersError} <button type="button" onClick={onRetryProducts}>Reintentar</button></span>}
          {offers.map((offer, position) => (
            <div key={position} style={{ display: 'grid', gap: 6, padding: 8, border: `1px solid ${colors.border}`, borderRadius: 6 }}>
              <OfferFields offer={offer} number={position + 1} products={products}
                excludedProducts={offers.filter((_, index) => index !== position).flatMap(offerProductIds)}
                disabled={saving || offersLoading || Boolean(offersError)}
                onChange={patch => editSelected({ offers: offers.map((item, index) => index === position ? { ...item, ...patch } : item) })} />
              <label><input type="checkbox" checked={offer.margin_confirmed === true} disabled={saving}
                onChange={event => editSelected({ offers: offers.map((item, index) => index === position
                  ? { ...item, margin_confirmed: event.target.checked } : item) })} /> Confirmé el margen si no hay costo registrado</label>
              <button type="button" disabled={saving} onClick={() =>
                editSelected({ offers: offers.filter((_, index) => index !== position) })}>Quitar oferta</button>
            </div>
          ))}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" disabled={saving || offersLoading || !products.length || offers.length >= MAX_OFFERS_PER_RECIPIENT}
              onClick={() => editSelected({ offers: [...offers, { product_id: '', scope: 'all_units' }] })}>Agregar oferta</button>
            {messages.length > 1 && edits[selected.id]?.offers !== undefined && <button type="button" disabled={saving}
              onClick={() => setEdits(current => Object.fromEntries(messages.map(({ id }) =>
                [id, { ...current[id], offers }])))}>
              {offers.length ? 'Aplicar estas ofertas a todos los pendientes' : 'Quitar las ofertas de todos los pendientes'}
            </button>}
          </div>
          <span style={{ color: colors.textSecondary }}>Si cambias una oferta, revisa también el precio y el vencimiento que aparecen en el mensaje.</span>
        </>}
      </>}
      {error && <div role="alert" style={{ color: colors.red }}>{error}</div>}
      {invalid && <div role="alert" style={{ color: colors.red }}>Completa el texto de cada mensaje editado.</div>}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button type="button" onClick={save} disabled={saving || invalid || !changed.length}>
          {saving ? 'Guardando…' : changed.length ? `Guardar cambios (${changed.length})` : 'Guardar cambios'}
        </button>
        <button type="button" onClick={onClose} disabled={saving}>Cerrar edición</button>
      </div>
    </section>
  );
}
