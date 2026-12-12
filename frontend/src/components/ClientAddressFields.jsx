import { useEffect, useState } from 'react';
import { api } from '../utils/api.js';

export function addressDetails(source = {}) {
  return { address2: source?.address2 ?? '', addressDescription: source?.addressDescription ?? source?.address_description ?? '' };
}

export function AddressDetailFields({ details, onChange, style, disabled = false }) {
  return <>
    <input aria-label="Casa / Depto." placeholder="Casa / Depto. (opcional)" autoComplete="address-line2"
      maxLength={150} value={details.address2 || ''} disabled={disabled} style={style}
      onChange={event => onChange({ ...details, address2: event.target.value })} />
    <textarea aria-label="Descripción de la dirección" placeholder="Descripción o referencia para llegar (opcional)"
      rows={2} maxLength={500} value={details.addressDescription || ''} disabled={disabled} style={{ ...style, resize: 'vertical' }}
      onChange={event => onChange({ ...details, addressDescription: event.target.value })} />
  </>;
}

export default function ClientAddressFields({
  phone,
  address,
  city,
  onAddressChange,
  onCityChange,
  details, onDetailsChange,
  colors,
  compact = false,
  verifyWithMaps = false,
}) {
  const [options, setOptions] = useState([]);
  const [editingAddress, setEditingAddress] = useState(false);
  const [verification, setVerification] = useState(null);
  const street = String(address || '').trim();
  const commune = String(city || '').trim();
  const lookupKey = JSON.stringify([street, commune]);

  useEffect(() => {
    if (!verifyWithMaps || editingAddress || street.length < 5 || commune.length < 3) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setVerification({ key: lookupKey, status: 'loading' });
      api.post('/orders/verify-delivery-address', { address: street, commune }, { signal: controller.signal })
        .then(({ data }) => {
          if (!controller.signal.aborted) setVerification({ ...data, key: lookupKey });
        }).catch(() => {
          if (!controller.signal.aborted) setVerification({ key: lookupKey, status: 'unavailable' });
        });
    }, 300);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [verifyWithMaps, editingAddress, street, commune, lookupKey]);

  const check = verification?.key === lookupKey ? verification : null;
  const verificationMessage = {
    loading: 'Verificando dirección y comuna…',
    verified: check?.zoneConflict ? 'Dirección verificada. Revisa la zona de reparto.' : 'La dirección coincide con la comuna.',
    review: 'Revisa la calle, el número y la comuna.',
    unavailable: 'Verificación temporalmente no disponible.',
  }[check?.status];

  useEffect(() => {
    let alive = true;
    const cleanPhone = String(phone || '').trim();
    if (!cleanPhone) { setOptions([]); return () => { alive = false; }; }
    setOptions([]);
    api.get(`/contacts/${encodeURIComponent(cleanPhone)}/addresses`)
      .then(response => { if (alive) setOptions(response.data?.data || []); })
      .catch(() => { if (alive) setOptions([]); });
    return () => { alive = false; };
  }, [phone]);

  const inputStyle = {
    minWidth: 0,
    width: '100%',
    boxSizing: 'border-box',
    padding: compact ? '5px 8px' : '9px 10px',
    borderRadius: compact ? '6px' : '8px',
    border: `1px solid ${colors.border}`,
    backgroundColor: compact ? colors.bgPanel : colors.bg,
    color: colors.textPrimary,
    fontSize: compact ? '12px' : undefined,
  };

  return (
    <div style={{ display:'flex', flexDirection:'column', gap: compact ? '6px' : '8px' }}>
      {options.length > 0 && (
        <select
          value=""
          onChange={event => {
            const option = options[Number(event.target.value)];
            if (!option) return;
            onAddressChange(option.address);
            onCityChange(option.city || '');
            onDetailsChange(addressDetails(option));
          }}
          style={inputStyle}>
          <option value="">Elegir una dirección conocida ({options.length})</option>
          {options.map((option, index) => <option key={`${option.address}_${option.city}_${index}`} value={index}>{option.label}</option>)}
        </select>
      )}
      <div onFocus={() => setEditingAddress(true)}
        onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setEditingAddress(false); }}
        style={{ display:'grid', gridTemplateColumns:'minmax(0,2fr) minmax(110px,1fr)', gap: compact ? '6px' : '8px' }}>
        <input value={address} onChange={event => onAddressChange(event.target.value)} placeholder="Calle y número" style={inputStyle} />
        <input value={city} onChange={event => onCityChange(event.target.value)} placeholder="Ciudad / Comuna" style={inputStyle} />
      </div>
      {verificationMessage && <div role="status" style={{ fontSize: '12px', color: colors.textSecondary }}>
        {verificationMessage}{check.zone && ` Zona sugerida: ${check.zone}.`}
        {' '}<span translate="no" style={{ whiteSpace: 'nowrap', color: colors.textPrimary }}>Google Maps</span>
      </div>}
      <AddressDetailFields details={details} onChange={onDetailsChange} style={inputStyle} />
    </div>
  );
}
