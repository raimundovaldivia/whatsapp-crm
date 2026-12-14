import { useEffect, useRef, useState } from 'react';
import { api } from '../utils/api.js';
import { MAX_OFFERS_PER_RECIPIENT, excludedOfferProductIds } from '../utils/broadcast-drafts.mjs';

export default function PendingCampaignEditor({ campaignId, colors, onClose, onSaved, OfferFields, products,
  offersLoading, offersError, onRetryProducts, canEditOffers, initialInstruction }) {
  const [messages, setMessages] = useState(null);
  const [recentExclusions, setRecentExclusions] = useState(0);
  const [index, setIndex] = useState(0);
  const [edits, setEdits] = useState({});
  const [saving, setSaving] = useState(false);
  const [instruction, setInstruction] = useState(initialInstruction || '');
  const [progress, setProgress] = useState(null);
  const [generationNotes, setGenerationNotes] = useState({});
  const [generationResult, setGenerationResult] = useState(null);
  const generation = useRef(null);
  const busy = saving || progress !== null;
  const [findText, setFindText] = useState('');
  const [replacement, setReplacement] = useState('');
  const [error, setError] = useState('');
  const url = `/reengagement/campaigns/${campaignId}/pending-messages`;

  useEffect(() => {
    const controller = new AbortController();
    api.post(`${url}/prepare`, {}, { signal: controller.signal })
      .then(({ data }) => {
        setMessages(data.messages);
        setRecentExclusions(data.excluded);
      })
      .catch(error => {
        if (!controller.signal.aborted) {
          setError(error.response?.data?.error || 'No se pudieron cargar los mensajes pendientes.');
          setMessages([]);
        }
      });
    return () => { controller.abort(); generation.current?.abort(); };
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

  const unresolved = Object.keys(generationNotes).length;
  const canGenerate = instruction.trim().length >= 10 && !busy;

  function resolveGeneration(id) {
    setGenerationNotes(current => {
      const next = { ...current };
      delete next[id];
      return next;
    });
  }

  function editSelected(patch) {
    if (patch.message?.trim()) resolveGeneration(selected.id);
    setEdits(current => ({ ...current, [selected.id]: { ...current[selected.id], ...patch } }));
  }
  const fieldStyle = { width: '100%', boxSizing: 'border-box', backgroundColor: colors.bgApp,
    border: `1px solid ${colors.border}`, borderRadius: 6, color: colors.textPrimary, padding: '8px 10px' };

  async function regenerate(rows) {
    if (!canGenerate || !rows.length || generation.current) return;
    const controller = new AbortController();
    generation.current = controller;
    setError('');
    setGenerationResult(null);
    setProgress({ done: 0, total: rows.length });
    let regenerated = 0;
    try {
      for (let start = 0; start < rows.length; start += 12) {
        const batch = rows.slice(start, start + 12);
        const targets = batch.map(({ id, version }) => ({ id, version,
          ...(edits[id]?.offers !== undefined ? { offers: edits[id].offers } : {}) }));
        let drafts;
        try {
          const { data } = await api.post(`${url}/regenerate`, { instruction, targets },
            { signal: controller.signal, timeout: 180000 });
          drafts = new Map(data.drafts.map(draft => [draft.id, draft]));
        } catch (error) {
          if (controller.signal.aborted) return;
          const reason = error.response?.data?.error || 'No se pudo regenerar este borrador.';
          drafts = new Map(batch.map(({ id }) => [id, { decision: 'skip', reason }]));
        }
        if (controller.signal.aborted) return;
        const ready = batch.map(({ id }) => ({ id, draft: drafts.get(id) }))
          .filter(({ draft }) => draft?.decision === 'draft');
        regenerated += ready.length;
        const excluded = new Set(batch.filter(({ id }) => drafts.get(id)?.decision === 'excluded').map(({ id }) => id));
        if (excluded.size) {
          setMessages(current => current.filter(({ id }) => !excluded.has(id)));
          setRecentExclusions(current => current + excluded.size);
          setIndex(0);
        }
        setEdits(current => {
          const next = { ...current };
          for (const { id, draft } of ready) next[id] = {
            ...next[id], message: draft.message, ...(draft.offers ? { offers: draft.offers } : {}),
          };
          return next;
        });
        setGenerationNotes(current => {
          const next = { ...current };
          for (const { id } of batch) {
            const draft = drafts.get(id);
            if (draft?.decision === 'draft' || excluded.has(id)) delete next[id];
            else next[id] = draft?.reason || 'La IA no devolvió un borrador para este cliente.';
          }
          return next;
        });
        setProgress({ done: Math.min(start + batch.length, rows.length), total: rows.length });
      }
      setGenerationResult({ regenerated, total: rows.length });
    } finally {
      if (!controller.signal.aborted) setProgress(null);
      generation.current = null;
    }
  }

  async function save() {
    if (busy || !changed.length || invalid || unresolved) return;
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
      {recentExclusions > 0 && <span role="status">Se omitieron {recentExclusions} destinatarios que ya recibieron una campaña reciente.</span>}
      {messages === null && <span role="status">Cargando mensajes…</span>}
      {messages?.length === 0 && !error && <span>Ya no quedan mensajes pendientes.</span>}
      {selected && <>
        <label>Instrucción para regenerar los borradores
          <textarea aria-label="Instrucción para regenerar los borradores" value={instruction}
            maxLength={6000} rows={3} onChange={event => setInstruction(event.target.value)} disabled={busy}
            style={{ ...fieldStyle, marginTop: 4, resize: 'vertical' }} />
        </label>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" disabled={!canGenerate} onClick={() => regenerate([selected])}>Regenerar este borrador</button>
          {messages.length > 1 && <button type="button" disabled={!canGenerate}
            onClick={() => regenerate(messages)}>Regenerar los {messages.length} pendientes</button>}
        </div>
        {progress && <span role="status">{progress.done} de {progress.total} revisados por la IA…</span>}
        {generationResult && !progress && <span role="status">
          {generationResult.regenerated} de {generationResult.total} borradores regenerados. Revisa los textos antes de guardar.
        </span>}
        {unresolved > 0 && <span role="status">{unresolved} borradores requieren revisión antes de guardar.</span>}
        <select aria-label="Destinatario pendiente" value={index} disabled={busy} style={fieldStyle}
          onChange={event => setIndex(Number(event.target.value))}>
          {messages.map(({ id, name, phone }, position) => (
            <option key={id} value={position}>{position + 1}. {name ? `${name} · ${phone}` : phone}{generationNotes[id] ? ' · Revisar' : ''}</option>
          ))}
        </select>
        <textarea aria-label="Mensaje pendiente" value={edits[selected.id]?.message ?? selected.message}
          onChange={event => editSelected({ message: event.target.value })}
          rows={6} maxLength={4096} disabled={busy} style={{ ...fieldStyle, resize: 'vertical' }} />
        {generationNotes[selected.id] && <div role="alert" style={{ color: colors.yellow }}>
          {generationNotes[selected.id]}{' '}
          <button type="button" disabled={busy} onClick={() => resolveGeneration(selected.id)}>Conservar este texto</button>
        </div>}
        <details>
          <summary>Reemplazar texto en varios mensajes</summary>
          <div style={{ display: 'grid', gap: 6, marginTop: 6 }}>
            <input aria-label="Texto a buscar" placeholder="Texto a buscar" style={fieldStyle}
              value={findText} onChange={event => setFindText(event.target.value)} disabled={busy} />
            <input aria-label="Texto de reemplazo" placeholder="Texto de reemplazo" style={fieldStyle}
              value={replacement} onChange={event => setReplacement(event.target.value)} disabled={busy} />
            <button type="button" disabled={busy || !replacements.length || findText === replacement} onClick={() =>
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
                excludedProducts={excludedOfferProductIds(offer, offers.filter((_, index) => index !== position))}
                disabled={busy || offersLoading || Boolean(offersError)}
                onChange={patch => editSelected({ offers: offers.map((item, index) => index === position ? { ...item, ...patch } : item) })} />
              <label><input type="checkbox" checked={offer.margin_confirmed === true} disabled={busy}
                onChange={event => editSelected({ offers: offers.map((item, index) => index === position
                  ? { ...item, margin_confirmed: event.target.checked } : item) })} /> Confirmé el margen si no hay costo registrado</label>
              <button type="button" disabled={busy} onClick={() =>
                editSelected({ offers: offers.filter((_, index) => index !== position) })}>Quitar oferta</button>
            </div>
          ))}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" disabled={busy || offersLoading || !products.length || offers.length >= MAX_OFFERS_PER_RECIPIENT}
              onClick={() => editSelected({ offers: [...offers, { product_id: '', scope: 'all_units' }] })}>Agregar oferta</button>
            {messages.length > 1 && edits[selected.id]?.offers !== undefined && <button type="button" disabled={busy}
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
        <button type="button" onClick={save} disabled={busy || invalid || unresolved > 0 || !changed.length}>
          {saving ? 'Guardando…' : changed.length ? `Guardar cambios (${changed.length})` : 'Guardar cambios'}
        </button>
        <button type="button" onClick={onClose} disabled={busy}>Cerrar edición</button>
      </div>
    </section>
  );
}
