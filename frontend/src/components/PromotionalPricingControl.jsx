import { useEffect, useId, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { api } from '../utils/api.js';

export default function PromotionalPricingControl({ phone, colors, showStatus = false }) {
  const [status, setStatus] = useState(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const endpoint = `/contacts/${encodeURIComponent(phone)}/promotional-pricing`;

  useEffect(() => {
    const controller = new AbortController();
    api.get(endpoint, { signal: controller.signal })
      .then(({ data }) => setStatus(data))
      .catch(() => {
        if (!controller.signal.aborted) setError('No se pudo consultar la promoción. Cierra y vuelve a abrir para reintentar.');
      });
    return () => controller.abort();
  }, [endpoint]);

  async function togglePromotion() {
    setSaving(true);
    setError('');
    try {
      const { data } = await api.put(endpoint, { active: !status.active });
      setStatus({ ...status, active: data.active });
    } catch (err) {
      setError(err.response?.data?.error || 'No se pudo guardar la promoción. Inténtalo de nuevo.');
    } finally {
      setSaving(false);
    }
  }

  if (status && !status.eligible) {
    return showStatus ? <p role="status">La promoción está disponible para clientes particulares de Diez Ríos.</p> : null;
  }
  if (!status && !error) {
    return showStatus ? <p role="status">Consultando precios…</p> : null;
  }
  return (
    <div style={{ borderBottom: `1px solid ${colors.border}`, paddingBottom: '12px', marginBottom: '12px' }}>
      {status && (
        <>
          <div role="status" style={{ color: colors.textPrimary, fontSize: '13px', fontWeight: 600 }}>
            {status.active ? 'Precios promocionales activos' : 'Precios promocionales por cliente'}
          </div>
          <p style={{ color: colors.textSecondary, fontSize: '12px', margin: '5px 0 10px' }}>
            Aplica a futuras cotizaciones por WhatsApp y pedidos manuales de los formatos en promoción.
          </p>
          <button
            type="button"
            disabled={saving}
            onClick={togglePromotion}
            style={{ background: colors.bgApp, color: colors.textPrimary, border: `1px solid ${colors.border}`, borderRadius: '7px', padding: '7px 10px' }}
          >
            {saving ? 'Guardando…' : status.active ? 'Quitar promoción manual' : 'Aplicar precios promocionales'}
          </button>
        </>
      )}
      {error && <p role="alert" style={{ color: colors.textPrimary, fontSize: '12px' }}>{error}</p>}
    </div>
  );
}

export function PromotionalPricingDialog({ phone, customerName, colors, onClose }) {
  const dialogRef = useRef(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog.open) dialog.showModal();
  }, []);

  return (
    <dialog
      ref={dialogRef}
      onClose={onClose}
      aria-labelledby={titleId}
      style={{
        width: 'min(420px, calc(100% - 32px))', boxSizing: 'border-box',
        padding: '16px', borderRadius: '12px', border: `1px solid ${colors.border}`,
        background: colors.bgPanel, color: colors.textPrimary,
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px' }}>
        <div>
          <h2 id={titleId} style={{ margin: 0, fontSize: '16px' }}>Precios promocionales</h2>
          <p style={{ margin: '4px 0 12px', color: colors.textSecondary, fontSize: '13px' }}>{customerName || phone}</p>
        </div>
        <button
          type="button"
          aria-label="Cerrar precios promocionales"
          onClick={() => dialogRef.current.close()}
          style={{ alignSelf: 'flex-start', background: 'none', border: 0, color: colors.textSecondary, cursor: 'pointer' }}
        >
          <X size={18} />
        </button>
      </div>
      <PromotionalPricingControl key={phone} phone={phone} colors={colors} showStatus />
    </dialog>
  );
}
