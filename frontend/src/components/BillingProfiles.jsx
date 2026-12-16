import { useEffect, useState } from 'react';
import { api } from '../utils/api.js';

const fields = [
  ['rut', 'RUT'], ['legal_name', 'Razón social'], ['business_activity', 'Giro'],
  ['address', 'Dirección tributaria'], ['city', 'Comuna'], ['email', 'Correo de facturación'],
];
const blank = Object.fromEntries(fields.map(([key]) => [key, '']));
const urlFor = phone => `/contacts/${encodeURIComponent(phone)}/billing-profiles`;

export function useBillingSelection(phone) {
  const [state, setState] = useState(null);
  useEffect(() => {
    setState(null);
    if (!phone) return;
    const controller = new AbortController();
    api.get(urlFor(phone), { signal: controller.signal }).then(({ data }) => {
      if (controller.signal.aborted) return;
      setState({ phone, profiles: data.profiles, id: data.profiles.find(profile => profile.is_default)?.id ?? null });
    }).catch(error => {
      if (controller.signal.aborted) return;
      setState({ phone, error: error.response?.data?.error || 'No se pudieron cargar los perfiles de facturación.' });
    });
    return () => controller.abort();
  }, [phone]);

  const current = phone && state?.phone === phone ? state : null;
  return {
    profiles: current?.profiles || [],
    id: current?.id ?? null,
    error: current?.error,
    loading: Boolean(phone && !current),
    select: id => setState(previous => previous?.phone === phone ? { ...previous, id } : previous),
  };
}

export function OrderBillingSelect({ selection }) {
  if (selection.loading) return <p>Cargando datos de facturación…</p>;
  if (selection.error) return <p role="alert">{selection.error}</p>;
  if (!selection.profiles.length) return null;
  const selected = selection.profiles.find(profile => profile.id === selection.id);
  return (
    <section aria-label="Facturación" style={{ margin: '12px 0' }}>
      <label style={{ display: 'grid', gap: 6 }}>
        Perfil de facturación
        <select value={selection.id ?? ''} onChange={event => selection.select(Number(event.target.value) || null)}>
          <option value="">Sin datos de facturación</option>
          {selection.profiles.map(profile => (
            <option key={profile.id} value={profile.id}>{profile.legal_name} · {profile.rut}</option>
          ))}
        </select>
      </label>
      {selected && <p>{[selected.address, selected.city].join(', ')}</p>}
    </section>
  );
}

export function OrderBillingDetails({ profile }) {
  if (!profile) return null;
  return (
    <section aria-label="Datos de facturación del pedido">
      <strong>Datos de facturación</strong>
      <dl>
        {fields.filter(([key]) => profile[key]).map(([key, label]) => (
          <div key={key}><dt>{label}</dt><dd>{profile[key]}</dd></div>
        ))}
      </dl>
    </section>
  );
}

export function ExistingOrderBilling({ order }) {
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const phone = order.customer_phone;
  const selection = useBillingSelection(editing ? phone : null);
  const profile = saved || order.billing_snapshot;
  if (profile) return <OrderBillingDetails profile={profile} />;
  if (!phone || !Object.hasOwn(order, 'billing_snapshot')) return null;

  async function save(event) {
    event.preventDefault();
    if (saving || selection.loading || !selection.id) return;
    setSaving(true);
    setError('');
    try {
      const { data } = await api.patch(`/orders/${order.id}/billing-profile`, { billingProfileId: selection.id });
      setSaved(data.billing_snapshot);
      setEditing(false);
    } catch (err) {
      setError(err.response?.data?.error || 'No se pudo vincular el perfil de facturación.');
    } finally {
      setSaving(false);
    }
  }

  if (!editing) return <button type="button" onClick={() => setEditing(true)}>Vincular perfil de facturación</button>;
  return (
    <form onSubmit={save} aria-label="Vincular perfil de facturación">
      <OrderBillingSelect selection={selection} />
      {!selection.loading && !selection.error && !selection.profiles.length &&
        <p>Agrega un perfil de facturación al cliente para asociarlo al pedido.</p>}
      {error && <p role="alert">{error}</p>}
      <button type="submit" disabled={saving || !selection.id}>{saving ? 'Guardando…' : 'Vincular perfil'}</button>
      <button type="button" disabled={saving} onClick={() => { setEditing(false); setError(''); }}>Cancelar</button>
    </form>
  );
}

export default function BillingProfilesModal({ contact, colors, onClose }) {
  const [profiles, setProfiles] = useState([]);
  const [form, setForm] = useState(blank);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const url = urlFor(contact.phone);

  useEffect(() => {
    const controller = new AbortController();
    api.get(url, { signal: controller.signal })
      .then(({ data }) => { if (!controller.signal.aborted) setProfiles(data.profiles); })
      .catch(err => {
        if (!controller.signal.aborted) setError(err.response?.data?.error || 'No se pudieron cargar los perfiles.');
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [url]);

  async function save(event) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      const { data: { profile } } = form.id ? await api.put(`${url}/${form.id}`, form) : await api.post(url, form);
      setProfiles(previous => [
        profile,
        ...previous.filter(item => item.id !== profile.id)
          .map(item => profile.is_default ? { ...item, is_default: false } : item),
      ].sort((a, b) => Number(b.is_default) - Number(a.is_default) || a.legal_name.localeCompare(b.legal_name, 'es')));
      setForm(blank);
    } catch (err) {
      setError(err.response?.data?.error || 'No se pudo guardar el perfil.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div style={{ position: 'fixed', inset: 0, display: 'grid', placeItems: 'center', background: '#0009', zIndex: 1100 }}>
      <section role="dialog" aria-modal="true" aria-label="Perfiles de facturación"
        style={{ width: 'min(540px, 94vw)', maxHeight: '90dvh', overflow: 'auto', padding: 20, borderRadius: 12, background: colors.bgPanel, color: colors.textPrimary }}>
        <header style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
          <div><strong>Perfiles de facturación</strong><div>{contact.name}</div></div>
          <button type="button" onClick={onClose} disabled={saving}>Cerrar</button>
        </header>
        {error && <p role="alert" style={{ color: colors.danger }}>{error}</p>}
        {loading && <p>Cargando perfiles…</p>}
        {profiles.map(profile => (
          <div key={profile.id} style={{ display: 'flex', gap: 8, alignItems: 'center', margin: '10px 0' }}>
            <span>{profile.legal_name} · {profile.rut}{profile.is_default && ' · Predeterminado'}</span>
            <button type="button" disabled={saving} onClick={() => setForm(profile)}>Editar</button>
          </div>
        ))}
        <form onSubmit={save} style={{ display: 'grid', gap: 8, marginTop: 14 }}>
          <strong>{form.id ? 'Editar perfil' : 'Agregar perfil'}</strong>
          {fields.map(([key, label]) => (
            <label key={key} style={{ display: 'grid', gap: 4 }}>
              {label}
              <input value={form[key] || ''} type={key === 'email' ? 'email' : 'text'} maxLength={250}
                required={key !== 'email'} disabled={saving} onChange={event => setForm({ ...form, [key]: event.target.value })} />
            </label>
          ))}
          <label>
            <input type="checkbox" checked={Boolean(form.is_default || (!loading && profiles.length === 0))}
              disabled={loading || saving || profiles.some(profile => profile.id === form.id && profile.is_default) || profiles.length === 0}
              onChange={event => setForm({ ...form, is_default: event.target.checked })} />
            Usar como predeterminado
          </label>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="submit" disabled={loading || saving}>{saving ? 'Guardando…' : 'Guardar perfil'}</button>
            {form.id && <button type="button" disabled={saving} onClick={() => setForm(blank)}>Cancelar edición</button>}
          </div>
        </form>
      </section>
    </div>
  );
}
