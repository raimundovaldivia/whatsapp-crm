/**
 * SettingsPanel — Ajustes del CRM
 * Tabs: Shopify · WhatsApp · IA
 */

import { useState, useEffect, useRef } from 'react';
import {
  CheckCircle, AlertCircle, ExternalLink, Loader,
  ShoppingBag, RefreshCw, MessageCircle, Phone, Brain,
  Eye, EyeOff, Save, Zap, FileText, ChevronRight,
  Sparkles, ArrowRight, Clock, MapPin, DollarSign, CreditCard,
  Bot, X, Send, RotateCcw, FlaskConical, Store, LayoutGrid,
  QrCode, Plus, Radio,
} from 'lucide-react';
import { setupAPI, api, storeSettingsAPI, settingsAPI, metaAPI } from '../utils/api.js';
import TemplateManager from './TemplateManager.jsx';
import InstagramKeywordOffers from './InstagramKeywordOffers.jsx';
import { useTheme } from '../theme.js';
import * as ui from '../ui.js';

const TABS = [
  { key: 'shopify',   label: 'Shopify',    icon: ShoppingBag },
  { key: 'whatsapp',  label: 'WhatsApp',   icon: MessageCircle },
  { key: 'ia',        label: 'IA & Bot',   icon: Brain },
  { key: 'templates', label: 'Templates',  icon: FileText },
  { key: 'transferencia', label: 'Transferencia', icon: CreditCard },
  { key: 'cobranza',  label: 'Cobranza',   icon: DollarSign },
  { key: 'modulos',   label: 'Módulos',    icon: LayoutGrid },
];

function Field({ label: lbl, hint: h, type = 'text', value, onChange, placeholder, password, colors }) {
  const [show, setShow] = useState(false);
  const inp = {
    width: '100%', backgroundColor: colors.bgApp, border: `1px solid ${colors.borderStrong}`,
    borderRadius: '8px', padding: '10px 14px', color: colors.textPrimary, fontSize: '14px',
    outline: 'none', boxSizing: 'border-box',
  };
  const labelStyle = { fontSize: '12px', color: colors.textSecondary, marginBottom: '5px', display: 'block' };
  const hintStyle  = { fontSize: '11px', color: colors.textMuted, margin: '4px 0 0' };
  return (
    <div>
      <label style={labelStyle}>{lbl}</label>
      <div style={{ position: 'relative' }}>
        <input
          style={{ ...inp, paddingRight: password ? '40px' : '14px' }}
          type={password && !show ? 'password' : 'text'}
          value={value}
          onChange={e => onChange(e.target.value)}
          placeholder={placeholder}
        />
        {password && (
          <button onClick={() => setShow(s => !s)}
            style={{ position: 'absolute', right: '10px', top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', cursor: 'pointer', color: colors.textSecondary, padding: 0 }}>
            {show ? <EyeOff size={15} /> : <Eye size={15} />}
          </button>
        )}
      </div>
      {h && <p style={hintStyle}>{h}</p>}
    </div>
  );
}

function Badge({ ok, colors }) {
  return ok
    ? <span style={{ marginLeft: 'auto', backgroundColor: colors.bgAccent, color: colors.green, fontSize: '11px', padding: '3px 10px', borderRadius: '20px', border: `1px solid ${colors.green}55` }}>✓ Conectado</span>
    : <span style={{ marginLeft: 'auto', backgroundColor: '#2d1a1a', color: colors.red, fontSize: '11px', padding: '3px 10px', borderRadius: '20px', border: '1px solid #5c262655' }}>Sin configurar</span>;
}

function Alert({ type, msg, colors }) {
  const isErr = type === 'error';
  return (
    <div style={{ backgroundColor: isErr ? '#2d1a1a' : colors.bgAccent, border: `1px solid ${isErr ? '#5c2626' : colors.green}`, borderRadius: '8px', padding: '10px 14px', color: isErr ? colors.red : colors.green, fontSize: '13px', display: 'flex', gap: '8px', alignItems: 'flex-start' }}>
      {isErr ? <AlertCircle size={14} style={{ flexShrink: 0, marginTop: '1px' }} /> : <CheckCircle size={14} style={{ flexShrink: 0, marginTop: '1px' }} />}
      {msg}
    </div>
  );
}

function SaveBtn({ loading, onClick, label: lbl = 'Guardar cambios', colors }) {
  return (
    <button onClick={onClick} disabled={loading}
      style={{ padding: '11px', borderRadius: '8px', fontSize: '14px', fontWeight: 600, backgroundColor: loading ? colors.borderStrong : colors.green, color: 'white', border: 'none', cursor: loading ? 'not-allowed' : 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px', width: '100%' }}>
      {loading ? <Loader size={15} style={{ animation: 'spin 1s linear infinite' }} /> : <Save size={15} />}
      {loading ? 'Guardando...' : lbl}
    </button>
  );
}

/* ══════════════════════════════════════════════
   TAB SHOPIFY
══════════════════════════════════════════════ */
function ShopifyTab() {
  const { colors } = useTheme();
  const [status, setStatus]       = useState(null);
  const [statusLoading, setStatusLoading] = useState(true);   // ← mientras carga el estado real
  const [shopInput, setShopInput] = useState('');
  const [loading, setLoading]     = useState(false);
  const [error, setError]         = useState('');
  const [success, setSuccess]     = useState('');
  const [syncing, setSyncing]     = useState(false);
  const [historySyncing, setHistorySyncing] = useState(false);
  const [shopifyAuthUrl, setShopifyAuthUrl] = useState('');

  const card = ui.card(colors, { backgroundColor: colors.bgPanel, borderRadius: '14px', overflow: 'hidden', padding: undefined });
  const inp = {
    width: '100%', backgroundColor: colors.bgApp, border: `1px solid ${colors.borderStrong}`,
    borderRadius: '8px', padding: '10px 14px', color: colors.textPrimary, fontSize: '14px',
    outline: 'none', boxSizing: 'border-box',
  };

  useEffect(() => {
    setupAPI.shopifyStatus().then(r => {
      setStatus(r);
      const connectedShop = r.shop || r.storeUrl || '';
      if (connectedShop) setShopInput(connectedShop.replace('.myshopify.com', ''));
    }).catch(() => {}).finally(() => setStatusLoading(false));

    // Detectar retorno del OAuth de Shopify
    const params = new URLSearchParams(window.location.search);
    if (params.get('shopify_success') === '1') {
      const shop = params.get('shop') || '';
      const historical = params.get('historical') === '1';
      window.history.replaceState({}, '', window.location.pathname);
      setSuccess(historical
        ? '✅ Shopify autorizó la reconexión. Estamos importando el historial completo de pedidos.'
        : `✅ Shopify conectado: ${shop}`);
      setupAPI.shopifyStatus().then(setStatus).catch(() => {});
    }
    if (params.get('shopify_error')) {
      const oauthError = decodeURIComponent(params.get('shopify_error'));
      window.history.replaceState({}, '', window.location.pathname);
      setError(oauthError === 'historical_scope_not_granted'
        ? 'Shopify mantuvo la conexión para pedidos recientes, pero no concedió acceso a pedidos de más de 60 días. Primero hay que solicitar a Shopify la aprobación del permiso “Leer todos los pedidos” para esta aplicación.'
        : 'Error conectando Shopify: ' + oauthError);
    }
  }, []);

  const connectOAuth = async (historical = false) => {
    if (!shopInput.trim()) { setError('Ingresa el dominio de tu tienda'); return; }
    setLoading(true); setError(''); setSuccess(''); setShopifyAuthUrl('');
    try {
      const { api } = await import('../utils/api.js');
      const shop = shopInput.trim().replace(/^https?:\/\//, '').replace(/\.myshopify\.com.*/, '').replace(/\/$/, '');
      const { data } = await api.get('/shopify-oauth/auth-url', { params: { shop, historical: historical ? 1 : undefined } });
      if (data.url) {
        setShopifyAuthUrl(data.url);
        setSuccess('La autorización está preparada. Pulsa “Continuar en Shopify” para aprobar el acceso al historial.');
      } else {
        setError(data.error || 'No se pudo generar la URL de Shopify');
      }
    } catch (err) {
      setError(err.response?.data?.error || 'Error al conectar con Shopify');
    } finally {
      setLoading(false);
    }
  };

  const disconnect = async () => {
    if (!window.confirm('¿Desconectar Shopify? El bot dejará de tener acceso a productos y clientes.')) return;
    try {
      const { api } = await import('../utils/api.js');
      await api.delete('/shopify-oauth/disconnect');
      setStatus({ connected: false });
      setSuccess('Shopify desconectado.');
    } catch (err) {
      setError('Error al desconectar: ' + (err.response?.data?.error || err.message));
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      <div style={card}>
        <div style={{ padding: '16px 22px', borderBottom: `1px solid ${colors.border}`, display: 'flex', alignItems: 'center', gap: '10px' }}>
          <ShoppingBag size={17} color={colors.green} />
          <span style={{ color: colors.textPrimary, fontSize: '15px', fontWeight: 600 }}>Tienda Shopify</span>
          {!statusLoading && <Badge ok={status?.connected} colors={colors} />}
        </div>
        <div style={{ padding: '20px 22px', display: 'flex', flexDirection: 'column', gap: '14px' }}>

          {/* Cargando estado */}
          {statusLoading ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '14px 0', color: colors.textSecondary, fontSize: '13px' }}>
              <Loader size={15} style={{ animation: 'spin 1s linear infinite', flexShrink: 0 }} />
              Verificando conexión con Shopify...
            </div>
          ) : /* Conectado */ status?.connected ? (
            <>
              <div style={{ backgroundColor: colors.bgAccent, borderRadius: '8px', padding: '12px 16px', border: `1px solid ${colors.green}`, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <CheckCircle size={16} color={colors.green} />
                  <div>
                    <div style={{ color: colors.green, fontSize: '13px', fontWeight: 600 }}>Shopify conectado</div>
                    <div style={{ color: colors.textSecondary, fontSize: '12px', marginTop: '1px' }}>{status.shop || status.storeUrl}</div>
                  </div>
                </div>
                <button
                  onClick={disconnect}
                  style={{ backgroundColor: colors.bgHover, color: colors.textSecondary, border: `1px solid ${colors.borderStrong}`, borderRadius: '6px', padding: '5px 12px', fontSize: '12px', cursor: 'pointer' }}>
                  Desconectar
                </button>
              </div>
              {/* Botón sincronizar clientes */}
              <button
                onClick={async () => {
                  setSyncing(true); setError(''); setSuccess('');
                  try {
                    const { data } = await api.post('/shopify-oauth/sync-customers');
                    setSuccess(`✅ ${data.synced} clientes importados desde Shopify (${data.skipped} sin teléfono omitidos)`);
                  } catch (err) {
                    setError(err.response?.data?.error || 'Error sincronizando clientes');
                  } finally { setSyncing(false); }
                }}
                disabled={syncing}
                style={{ padding: '10px 16px', borderRadius: '8px', border: `1px solid ${colors.border}`,
                  backgroundColor: 'transparent', color: syncing ? colors.textMuted : colors.textPrimary,
                  cursor: syncing ? 'not-allowed' : 'pointer', fontSize: '13px', fontWeight: 600,
                  display: 'flex', alignItems: 'center', gap: '8px' }}>
                {syncing ? '⏳ Sincronizando...' : '🔄 Sincronizar clientes desde Shopify'}
              </button>
              <div style={{ backgroundColor: colors.bgApp, borderRadius: '8px', padding: '12px 14px', fontSize: '12px', color: colors.textSecondary, lineHeight: 1.7 }}>
                Esto importa todos los clientes de Shopify a tu CRM para que el bot los reconozca automáticamente. También se hace en automático al conectar Shopify.
              </div>

              <div style={{ border: `1px solid ${status.historicalOrders ? colors.green + '66' : colors.yellow + '66'}`, backgroundColor: status.historicalOrders ? `${colors.green}10` : `${colors.yellow}10`, borderRadius: 10, padding: '14px 16px' }}>
                <div style={{ color: colors.textPrimary, fontSize: 13, fontWeight: 750 }}>
                  {status.historicalOrders ? '✓ Historial completo habilitado' : 'Historial antiguo pendiente'}
                </div>
                <div style={{ color: colors.textSecondary, fontSize: 12, lineHeight: 1.55, marginTop: 4 }}>
                  {status.historicalOrders
                    ? `Shopify permite importar pedidos antiguos. Actualmente hay ${status.orderCoverage?.count || 0} pedidos sincronizados${status.orderCoverage?.oldestOrderAt ? ` desde ${new Date(status.orderCoverage.oldestOrderAt).toLocaleDateString('es-CL')}` : ''}.`
                    : 'La conexión actual sólo permite consultar el período reciente de Shopify. Activa el permiso histórico para recuperar compradores antiguos y segmentarlos por producto.'}
                </div>
                <button
                  onClick={async () => {
                    if (!status.historicalOrders) return connectOAuth(true);
                    setHistorySyncing(true); setError(''); setSuccess('');
                    try {
                      const { data } = await api.post('/shopify-oauth/sync-history', {}, { timeout: 600000 });
                      const refreshed = await setupAPI.shopifyStatus();
                      setStatus(refreshed);
                      setSuccess(`✅ ${data.synced} pedidos históricos importados desde Shopify.`);
                    } catch (err) {
                      setError(err.response?.data?.error || 'No se pudo importar el historial de pedidos');
                    } finally { setHistorySyncing(false); }
                  }}
                  disabled={loading || historySyncing}
                  style={{ marginTop: 10, padding: '9px 13px', borderRadius: 8, border: 'none', backgroundColor: status.historicalOrders ? colors.green : colors.yellow, color: '#fff', fontSize: 12, fontWeight: 750, cursor: loading || historySyncing ? 'not-allowed' : 'pointer', opacity: loading || historySyncing ? 0.65 : 1 }}>
                  {historySyncing ? 'Importando historial…' : status.historicalOrders ? 'Importar historial completo ahora' : 'Habilitar historial completo'}
                </button>
              </div>
            </>
          ) : (
            /* No conectado — flujo OAuth */
            <>
              <div style={{ backgroundColor: colors.bgApp, borderRadius: '8px', padding: '12px 14px', fontSize: '12px', color: colors.textSecondary, lineHeight: 1.7 }}>
                🔐 Conexión segura vía Shopify OAuth — sin tokens manuales. El acceso no expira salvo que lo revoques desde tu panel de Shopify.
              </div>
              <div>
                <label style={{ fontSize: '13px', color: colors.textPrimary, fontWeight: 500, marginBottom: '6px', display: 'block' }}>
                  Dominio de tu tienda
                </label>
                <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                  <input
                    style={{ flex: 1, backgroundColor: colors.bgApp, border: `1px solid ${colors.borderStrong}`, borderRadius: '8px', padding: '10px 14px', color: colors.textPrimary, fontSize: '14px', outline: 'none', boxSizing: 'border-box' }}
                    value={shopInput}
                    onChange={e => setShopInput(e.target.value)}
                    placeholder="mi-tienda"
                    onKeyDown={e => e.key === 'Enter' && connectOAuth(false)}
                  />
                  <span style={{ color: colors.textMuted, fontSize: '13px', whiteSpace: 'nowrap', flexShrink: 0 }}>.myshopify.com</span>
                </div>
              </div>
              <button
                onClick={() => connectOAuth(false)}
                disabled={loading || !shopInput.trim()}
                style={{ padding: '12px', borderRadius: '9px', fontSize: '14px', fontWeight: 600, backgroundColor: (!shopInput.trim() || loading) ? colors.borderStrong : colors.green, color: 'white', cursor: (!shopInput.trim() || loading) ? 'not-allowed' : 'pointer', border: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px' }}>
                🛍️ Conectar con Shopify
                <ExternalLink size={14} />
              </button>
            </>
          )}

          {error   && <Alert type="error"   msg={error}   colors={colors} />}
          {success && <Alert type="success" msg={success} colors={colors} />}
          {shopifyAuthUrl && (
            <a
              href={shopifyAuthUrl}
              style={{
                padding: '11px 14px', borderRadius: 8, backgroundColor: colors.green,
                color: '#fff', textDecoration: 'none', fontSize: 13, fontWeight: 750,
                display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8,
              }}>
              <ExternalLink size={15} />
              Continuar en Shopify
            </a>
          )}
        </div>
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════
   KAPSO RECONNECT PANEL
══════════════════════════════════════════════ */
function KapsoReconnectPanel({ colors }) {
  const [connecting,    setConnecting]    = useState(false);
  const [reregistering, setReregistering] = useState(false);
  const [error,         setError]         = useState('');
  const [webhookOk,     setWebhookOk]     = useState('');

  const reconnect = async () => {
    setConnecting(true); setError(''); setWebhookOk('');
    try {
      const r = await api.post('/setup/kapso/connect');
      if (r.data?.setupUrl) {
        window.location.href = r.data.setupUrl;
      } else {
        setError(r.data?.error || 'No se pudo generar el link de Kapso');
        setConnecting(false);
      }
    } catch (err) {
      setError(err.response?.data?.error || 'Error al conectar con Kapso. ¿Está KAPSO_API_KEY configurada?');
      setConnecting(false);
    }
  };

  const reregisterWebhook = async () => {
    setReregistering(true); setError(''); setWebhookOk('');
    try {
      const r = await api.post('/settings/kapso/reregister-webhook');
      if (r.data?.success) {
        setWebhookOk(`✅ Webhook registrado → ${r.data.data?.webhookUrl}`);
      } else {
        setError(r.data?.error || 'No se pudo registrar el webhook');
      }
    } catch (err) {
      setError(err.response?.data?.error || 'Error registrando webhook');
    } finally {
      setReregistering(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
      <div style={{ backgroundColor: colors.bgAccent, borderRadius: '8px', padding: '14px 16px', border: `1px solid ${colors.green}33` }}>
        <p style={{ color: colors.green, fontSize: '13px', margin: '0 0 8px', fontWeight: 600 }}>
          🚀 Conexión automática — sin escribir datos
        </p>
        <p style={{ color: colors.textSecondary, fontSize: '12px', margin: 0, lineHeight: 1.7 }}>
          Haz clic en el botón para reconectar o cambiar tu número de WhatsApp a través de Kapso. El proceso toma ~5 minutos con login de Facebook.
        </p>
      </div>

      <button
        onClick={reconnect}
        disabled={connecting || reregistering}
        style={{
          width: '100%', padding: '14px', borderRadius: '9px', fontSize: '14px', fontWeight: 700,
          backgroundColor: (connecting || reregistering) ? colors.borderStrong : colors.green,
          color: 'white', cursor: (connecting || reregistering) ? 'not-allowed' : 'pointer',
          border: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '10px',
        }}>
        {connecting
          ? <><Loader size={16} style={{ animation: 'spin 1s linear infinite' }} /> Abriendo Kapso...</>
          : <><Zap size={16} /> Reconectar WhatsApp con Kapso <ExternalLink size={14} /></>
        }
      </button>

      {/* Re-registrar webhook — para cuando el bot no responde */}
      <div style={{ backgroundColor: colors.bgApp, borderRadius: '8px', padding: '12px 14px', border: `1px solid ${colors.border}` }}>
        <p style={{ color: colors.textSecondary, fontSize: '12px', margin: '0 0 8px', lineHeight: 1.5 }}>
          <strong style={{ color: colors.textPrimary }}>¿El bot no responde?</strong> El webhook puede no estar apuntando al servidor correcto.
          Haz clic para re-registrarlo automáticamente.
        </p>
        <button
          onClick={reregisterWebhook}
          disabled={reregistering || connecting}
          style={{
            padding: '8px 14px', borderRadius: '7px', fontSize: '12px', fontWeight: 600,
            backgroundColor: (reregistering || connecting) ? colors.borderStrong : colors.bgHover,
            color: (reregistering || connecting) ? colors.textMuted : colors.textPrimary,
            border: `1px solid ${colors.border}`,
            cursor: (reregistering || connecting) ? 'not-allowed' : 'pointer',
            display: 'flex', alignItems: 'center', gap: '6px',
          }}>
          {reregistering
            ? <><Loader size={13} style={{ animation: 'spin 1s linear infinite' }} /> Registrando...</>
            : '🔗 Re-registrar webhook'}
        </button>
        {webhookOk && <div style={{ color: colors.greenLight, fontSize: '12px', marginTop: '8px' }}>{webhookOk}</div>}
      </div>

      {error && <Alert type="error" msg={error} colors={colors} />}

      <p style={{ color: colors.textMuted, fontSize: '11px', textAlign: 'center', margin: 0 }}>
        Requiere <code style={{ color: colors.textMuted }}>KAPSO_API_KEY</code> y <code style={{ color: colors.textMuted }}>PUBLIC_URL</code> en variables de entorno del backend.
      </p>
    </div>
  );
}

/* ══════════════════════════════════════════════
   TAB WHATSAPP
══════════════════════════════════════════════ */
function EvolutionChannelsPanel({ colors }) {
  const [channels, setChannels] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [qr, setQr] = useState(null);
  const [qrChannelId, setQrChannelId] = useState(null);
  const [pairingCode, setPairingCode] = useState(null);
  const [pairingRequest, setPairingRequest] = useState(null);
  const [pairingPhone, setPairingPhone] = useState('');
  const [linking, setLinking] = useState(false);
  const [pairingMethod, setPairingMethod] = useState('qr');
  const [form, setForm] = useState({
    name: '', phoneNumber: '', evolutionApiUrl: '', evolutionApiKey: '', evolutionInstance: '', isDefault: false,
  });

  const load = async () => {
    try {
      const r = await api.get('/settings/whatsapp/channels');
      setChannels(r.data?.data || []);
    } catch (err) {
      setError(err.response?.data?.error || 'No se pudieron cargar los números');
    } finally { setLoading(false); }
  };
  useEffect(() => { load(); }, []);

  useEffect(() => {
    let stopped = false;
    let pending = false;
    const timer = setInterval(async () => {
      if (pending) return;
      pending = true;
      try {
        const response = await api.get('/settings/whatsapp/channels', { timeout: 20000 });
        if (stopped) return;
        const latest = response.data?.data || [];
        setChannels(latest);
      } catch {
        if (!stopped) setError('No se pudo actualizar la conexión de WhatsApp. Reintenta la consulta.');
      } finally { pending = false; }
    }, 15000);
    return () => { stopped = true; clearInterval(timer); };
  }, []);

  useEffect(() => {
    const connected = channels.find(channel => channel.id === qrChannelId && channel.status === 'connected');
    if (connected && (qr || pairingCode)) {
      setQr(null);
      setPairingCode(null);
      setSuccess(connected.connection_warning || 'WhatsApp conectado y recepción de respuestas configurada.');
    }
  }, [channels, qr, qrChannelId, pairingCode]);

  const qrImage = (value) => {
    const raw = value?.base64 || value?.qrcode?.base64 || value?.code || null;
    if (!raw || typeof raw !== 'string') return null;
    return raw.startsWith('data:image/') ? raw : `data:image/png;base64,${raw}`;
  };

  const add = async () => {
    setSaving(true); setError(''); setSuccess(''); setQr(null); setPairingCode(null); setPairingRequest(null);
    try {
      const r = await api.post('/settings/whatsapp/channels', { ...form, pairingMethod }, { timeout: 30000 });
      const { channel, qr, pairingCode, state } = r.data.data;
      setQrChannelId(channel.id);
      setQr(qr || null);
      setPairingCode(pairingCode || null);
      setSuccess(r.data.warning || 'Número agregado.');
      if (pairingMethod === 'code' && state !== 'connected' && !pairingCode) {
        setError('Evolution aún no entregó el código. Pulsa Vincular por código junto al número para volver a pedirlo.');
      }
      setForm({ name: '', phoneNumber: '', evolutionApiUrl: form.evolutionApiUrl, evolutionApiKey: form.evolutionApiKey, evolutionInstance: '', isDefault: false });
      await load();
    } catch (err) {
      setError(err.response?.data?.error || 'No se pudo agregar el número');
    } finally { setSaving(false); }
  };

  const requestQr = async (id) => {
    setLinking(true); setError(''); setSuccess(''); setQr(null); setPairingCode(null); setPairingRequest(null);
    try {
      const r = await api.get(`/settings/whatsapp/channels/${id}/qr`, { timeout: 20000 });
      setQrChannelId(id);
      setQr(r.data?.data?.qr || null);
      if (r.data?.warning) setError(r.data.warning);
      if (r.data?.data?.state === 'connected') setSuccess('El número ya está conectado.');
      await load();
    } catch (err) { setError(err.response?.data?.error || 'No se pudo obtener el QR'); }
    finally { setLinking(false); }
  };

  const requestCode = async (channel, phoneNumber) => {
    setError(''); setSuccess(''); setQr(null); setPairingCode(null);
    if (!channel.phone_number && !phoneNumber) {
      setPairingRequest(channel);
      setPairingPhone('');
      return;
    }
    setLinking(true);
    try {
      const r = await api.post(`/settings/whatsapp/channels/${channel.id}/pairing-code`, { phoneNumber }, { timeout: 30000 });
      setQrChannelId(channel.id);
      setPairingCode(r.data.data.pairingCode || null);
      setPairingRequest(null);
      if (r.data.warning) setError(r.data.warning);
      if (r.data.data.state === 'connected') {
        setSuccess('El número ya está conectado.');
        await load();
      }
    } catch (err) { setError(err.response?.data?.error || 'No se pudo generar el código'); }
    finally { setLinking(false); }
  };

  const makeDefault = async (id) => {
    try {
      await api.patch(`/settings/whatsapp/channels/${id}/default`);
      setSuccess('Número predeterminado actualizado.');
      await load();
    } catch (err) { setError(err.response?.data?.error || 'No se pudo cambiar el número predeterminado'); }
  };

  const card = ui.card(colors, { backgroundColor: colors.bgPanel, borderRadius: '14px', overflow: 'hidden', padding: undefined });
  return (
    <div style={card}>
      <div style={{ padding: '16px 22px', borderBottom: `1px solid ${colors.border}`, display: 'flex', alignItems: 'center', gap: '10px' }}>
        <Radio size={17} color={colors.green} />
        <span style={{ color: colors.textPrimary, fontSize: '15px', fontWeight: 600 }}>Números libres · Evolution API</span>
        <span style={{ color: colors.textMuted, fontSize: '11px', marginLeft: 'auto' }}>Varios números</span>
      </div>
      <div style={{ padding: '18px 22px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
        <p style={{ color: colors.textSecondary, fontSize: '12px', lineHeight: 1.6, margin: 0 }}>
          Cada número es un canal independiente. Las respuestas salen siempre por el mismo número que recibió la conversación. El predeterminado se usa al iniciar chats nuevos.
        </p>

        {!loading && channels.map(ch => (
          <div key={ch.id} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '12px', backgroundColor: colors.bgApp, border: `1px solid ${ch.is_default ? colors.green : colors.border}`, borderRadius: '9px', padding: '11px 13px' }}>
            <MessageCircle size={17} color={ch.status === 'connected' ? colors.green : colors.yellow} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ color: colors.textPrimary, fontSize: '13px', fontWeight: 600 }}>{ch.name}{ch.is_default ? ' · Predeterminado' : ''}</div>
              <div style={{ color: colors.textMuted, fontSize: '11px' }}>{ch.phone_number || ch.evolution_instance} · {ch.status === 'unverified' ? 'Conexión sin verificar' : ch.status}</div>
              {ch.connection_warning && <div role="alert" style={{ color: colors.yellow, fontSize: '11px', marginTop: 4 }}>{ch.connection_warning}</div>}
            </div>
            {!ch.is_default && <button onClick={() => makeDefault(ch.id)} style={{ background: 'none', color: colors.green, border: `1px solid ${colors.green}55`, borderRadius: '6px', padding: '6px 8px', cursor: 'pointer', fontSize: '11px' }}>Usar por defecto</button>}
            {ch.provider === 'evolution' && ch.status !== 'connected' && <button onClick={() => requestCode(ch)} disabled={saving || linking} style={{ background: 'none', color: colors.green, border: `1px solid ${colors.green}55`, borderRadius: '6px', padding: '6px 8px', fontSize: '11px' }}>Vincular por código</button>}
            <button onClick={() => requestQr(ch.id)} disabled={saving || linking} title="Conectar o revisar estado" style={{ background: colors.bgSub, color: colors.textSecondary, border: `1px solid ${colors.border}`, borderRadius: '6px', padding: '6px', cursor: 'pointer' }}><QrCode size={15} /></button>
          </div>
        ))}
        {pairingRequest && <form onSubmit={event => { event.preventDefault(); requestCode(pairingRequest, pairingPhone.trim()); }} style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <Field label={`WhatsApp de ${pairingRequest.name}`} value={pairingPhone} onChange={setPairingPhone} placeholder="56912345678" colors={colors} />
          <button type="submit" disabled={linking || saving || !pairingPhone.trim()} style={{ alignSelf: 'flex-start' }}>Generar código</button>
        </form>}

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', paddingTop: '6px' }}>
          <Field label="Nombre del número *" value={form.name} onChange={v => setForm(f => ({ ...f, name: v }))} placeholder="Ventas" colors={colors} />
          <Field label={pairingMethod === 'code' ? 'Número con código de país *' : 'Número (opcional)'} value={form.phoneNumber} onChange={v => setForm(f => ({ ...f, phoneNumber: v }))} placeholder="56912345678" colors={colors} />
          <Field label="URL de Evolution *" value={form.evolutionApiUrl} onChange={v => setForm(f => ({ ...f, evolutionApiUrl: v }))} placeholder="https://evolution.midominio.com" colors={colors} />
          <Field label="Nombre de instancia *" value={form.evolutionInstance} onChange={v => setForm(f => ({ ...f, evolutionInstance: v }))} placeholder="ventas-principal" colors={colors} />
          <div style={{ gridColumn: '1 / -1' }}><Field label="API Key (opcional)" value={form.evolutionApiKey} onChange={v => setForm(f => ({ ...f, evolutionApiKey: v }))} placeholder="Vacío = clave global del servidor" password colors={colors} /></div>
        </div>
        <label style={{ display: 'flex', gap: '8px', alignItems: 'center', color: colors.textSecondary, fontSize: '12px' }}>
          Vincular número nuevo con
          <select value={pairingMethod} onChange={event => setPairingMethod(event.target.value)} style={{ color: colors.textPrimary, background: colors.bgSub, border: `1px solid ${colors.border}`, borderRadius: '6px', padding: '5px' }}>
            <option value="qr">QR</option>
            <option value="code">Código en el teléfono</option>
          </select>
        </label>
        <label style={{ display: 'flex', gap: '8px', alignItems: 'center', color: colors.textSecondary, fontSize: '12px' }}>
          <input type="checkbox" checked={form.isDefault} onChange={e => setForm(f => ({ ...f, isDefault: e.target.checked }))} /> Usar como número predeterminado
        </label>
        <button onClick={add} disabled={saving || linking} style={{ alignSelf: 'flex-start', display: 'flex', alignItems: 'center', gap: '7px', border: 'none', borderRadius: '8px', padding: '9px 14px', backgroundColor: colors.green, color: 'white', cursor: saving ? 'not-allowed' : 'pointer', fontWeight: 600 }}>
          {saving ? <Loader size={15} style={{ animation: 'spin 1s linear infinite' }} /> : <Plus size={15} />} Agregar número
        </button>
        {qrImage(qr) && <div style={{ textAlign: 'center' }}><img src={qrImage(qr)} alt="QR para vincular WhatsApp" style={{ width: '240px', maxWidth: '100%', background: 'white', padding: '10px', borderRadius: '10px' }} /><p style={{ color: colors.textSecondary, fontSize: '12px' }}>Escanéalo desde WhatsApp → Dispositivos vinculados.</p></div>}
        {pairingCode && <div role="status" style={{ textAlign: 'center', color: colors.textPrimary }}>
          <code style={{ fontSize: '26px', fontWeight: 700, letterSpacing: '0.1em' }}>{pairingCode.replace('-', '').replace(/^(....)/, '$1-')}</code>
          <p style={{ color: colors.textSecondary, fontSize: '12px' }}>Ingresa el código en WhatsApp → Dispositivos vinculados → Vincular dispositivo → Vincular con el número de teléfono.</p>
        </div>}
        {error && <Alert type="error" msg={error} colors={colors} />}
        {success && <Alert type="success" msg={success} colors={colors} />}
      </div>
    </div>
  );
}

function WhatsAppTab() {
  const { colors } = useTheme();
  const [provider,     setProvider]     = useState('meta');
  const [savedProvider, setSavedProvider] = useState(null); // proveedor activo en DB
  const [loading,      setLoading]      = useState(true);
  const [saving,       setSaving]       = useState(false);
  const [testing,      setTesting]      = useState(false);
  const [error,        setError]        = useState('');
  const [success,      setSuccess]      = useState('');
  const [testResult,   setTestResult]   = useState(null); // { ok, msg }

  // Meta fields
  const [phoneNumberId,      setPhoneNumberId]      = useState('');
  const [businessAccountId,  setBusinessAccountId]  = useState('');
  const [accessToken,        setAccessToken]        = useState('');
  const [webhookVerifyToken, setWebhookVerifyToken] = useState('');
  const [webhookBaseUrl,     setWebhookBaseUrl]     = useState('');
  const [metaStatus,         setMetaStatus]         = useState(null);
  const [metaAssets,         setMetaAssets]         = useState(null);
  const [metaWabaId,         setMetaWabaId]         = useState('');
  const [metaPhoneId,        setMetaPhoneId]        = useState('');
  const [metaLoading,        setMetaLoading]        = useState(true);
  const [metaActivating,     setMetaActivating]     = useState(false);
  const [metaActivation,     setMetaActivation]     = useState(null);

  // Twilio fields
  const [twilioSid,   setTwilioSid]   = useState('');
  const [twilioToken, setTwilioToken] = useState('');
  const [twilioPhone, setTwilioPhone] = useState('');

  // Kapso fields
  const [kapsoApiKey,     setKapsoApiKey]     = useState('');
  const [kapsoPhoneId,    setKapsoPhoneId]    = useState('');
  const [kapsoWabaId,     setKapsoWabaId]     = useState('');  // WABA ID para templates
  const [webhookSecret,   setWebhookSecret]   = useState('');
  const [displayPhone,    setDisplayPhone]    = useState('');
  const [savingDisplayPhone, setSavingDisplayPhone] = useState(false);
  const [savingWabaId,    setSavingWabaId]    = useState(false);
  const [wabaIdSuccess,   setWabaIdSuccess]   = useState('');

  const card = ui.card(colors, { backgroundColor: colors.bgPanel, borderRadius: '14px', overflow: 'hidden', padding: undefined });
  const metaSelect = {
    width: '100%', backgroundColor: colors.bgSub, border: `1px solid ${colors.borderStrong}`,
    borderRadius: '7px', padding: '8px 10px', color: colors.textPrimary,
    fontSize: '12px', outline: 'none', boxSizing: 'border-box',
  };

  const loadConfig = () => {
    api.get('/settings/whatsapp').then(r => {
      const d = r.data?.data;
      if (!d) return;
      setProvider(d.provider || 'meta');
      setSavedProvider(d.provider || null);
      setPhoneNumberId(d.phoneNumberId || '');
      setBusinessAccountId(d.businessAccountId || '');
      setAccessToken(d.accessToken || '');
      setWebhookVerifyToken(d.webhookVerifyToken || '');
      setWebhookBaseUrl(d.webhookBaseUrl || '');
      setTwilioSid(d.twilioAccountSid || '');
      setTwilioToken(d.twilioAuthToken || '');
      setTwilioPhone(d.twilioPhoneNumber || '');
      setKapsoApiKey(d.kapsoApiKey || '');
      setKapsoPhoneId(d.phoneNumberId || '');  // Kapso también usa phone_number_id
      setKapsoWabaId(d.businessAccountId || '');  // WABA ID para templates
      setWebhookSecret(d.webhookSecret || '');
      setDisplayPhone(d.displayPhoneNumber || '');
    }).catch(() => {}).finally(() => setLoading(false));
  };

  useEffect(() => { loadConfig(); }, []);

  const loadMetaConnection = async () => {
    setMetaLoading(true);
    try {
      const status = await metaAPI.status();
      setMetaStatus(status);
      if (status.connected) setMetaAssets(await metaAPI.assets());
      else setMetaAssets(null);
    } catch (err) {
      setError(err.response?.data?.error || 'No se pudo consultar la conexión de Meta');
    } finally { setMetaLoading(false); }
  };

  useEffect(() => { loadMetaConnection(); }, []);

  useEffect(() => {
    const accounts = metaAssets?.whatsappAccounts || [];
    if (!accounts.length) return;
    setMetaWabaId(current => current || businessAccountId || String(accounts[0].id));
  }, [metaAssets, businessAccountId]);

  useEffect(() => {
    const account = (metaAssets?.whatsappAccounts || []).find(item => String(item.id) === String(metaWabaId));
    const phones = account?.phone_numbers || [];
    if (!phones.some(item => String(item.id) === String(metaPhoneId))) {
      const saved = phones.find(item => String(item.id) === String(phoneNumberId));
      setMetaPhoneId(saved ? String(saved.id) : (phones[0] ? String(phones[0].id) : ''));
    }
  }, [metaAssets, metaWabaId, metaPhoneId, phoneNumberId]);

  const connectMeta = async () => {
    setError('');
    try { window.location.assign(await metaAPI.authUrl('whatsapp')); }
    catch (err) { setError(err.response?.data?.error || 'No se pudo iniciar la autorización de Meta'); }
  };

  const activateMetaWhatsApp = async () => {
    setMetaActivating(true); setError(''); setSuccess(''); setMetaActivation(null);
    try {
      const result = await metaAPI.activateWhatsApp({ businessAccountId: metaWabaId, phoneNumberId: metaPhoneId });
      const data = result.data || {};
      setBusinessAccountId(data.businessAccountId || metaWabaId);
      setPhoneNumberId(data.phoneNumberId || metaPhoneId);
      setDisplayPhone(String(data.displayPhoneNumber || '').replace(/\D/g, ''));
      setSavedProvider('meta');
      setProvider('meta');
      setMetaActivation(data);
      setSuccess(`✅ ${result.message}`);
      await loadConfig();
    } catch (err) {
      setError(err.response?.data?.error || 'No se pudo activar WhatsApp Business');
    } finally { setMetaActivating(false); }
  };

  const save = async () => {
    setSaving(true); setError(''); setSuccess(''); setTestResult(null);
    try {
      const body = provider === 'twilio'
        ? { provider: 'twilio', twilioAccountSid: twilioSid, twilioAuthToken: twilioToken, twilioPhoneNumber: twilioPhone }
        : provider === 'kapso'
        ? { provider: 'kapso', kapsoApiKey, phoneNumberId: kapsoPhoneId, webhookSecret, businessAccountId: kapsoWabaId || null, displayPhoneNumber: displayPhone }
        : { provider: 'meta', phoneNumberId, businessAccountId, accessToken, webhookVerifyToken, displayPhoneNumber: displayPhone };
      const r = await api.put('/settings/whatsapp', body);
      if (r.data.success) {
        setSuccess('✅ ' + r.data.message);
        setSavedProvider(provider);
      } else {
        setError(r.data.error);
      }
    } catch (err) {
      setError(err.response?.data?.error || 'Error al guardar');
    } finally { setSaving(false); }
  };

  // Guarda solo el WABA ID para Kapso (sin tocar el resto de la config)
  const saveWabaId = async () => {
    setSavingWabaId(true); setWabaIdSuccess(''); setError('');
    try {
      const r = await api.put('/settings/whatsapp', {
        provider: 'kapso',
        kapsoApiKey,
        phoneNumberId: kapsoPhoneId,
        webhookSecret,
        businessAccountId: kapsoWabaId || null,
        displayPhoneNumber: displayPhone,
      });
      if (r.data.success) {
        setWabaIdSuccess('✅ Datos del número oficial guardados');
        setSavedProvider('kapso');
        setTimeout(() => setWabaIdSuccess(''), 3000);
      } else {
        setError(r.data.error);
      }
    } catch (err) {
      setError(err.response?.data?.error || 'Error al guardar');
    } finally { setSavingWabaId(false); }
  };

  const saveDisplayPhone = async () => {
    setSavingDisplayPhone(true); setError(''); setSuccess('');
    try {
      await api.patch('/settings/whatsapp/display-phone', { displayPhoneNumber: displayPhone });
      setSuccess('✅ Número visible guardado');
    } catch (err) {
      setError(err.response?.data?.error || 'No se pudo guardar el número');
    } finally { setSavingDisplayPhone(false); }
  };

  // Prueba enviando un GET al webhook propio para ver si responde
  const testConnection = async () => {
    setTesting(true); setTestResult(null);
    try {
      const r = await api.get('/settings/whatsapp/test');
      setTestResult({ ok: r.data.success, msg: r.data.message || r.data.error });
    } catch (err) {
      setTestResult({ ok: false, msg: err.response?.data?.error || 'No se pudo conectar al backend' });
    } finally { setTesting(false); }
  };

  if (loading) return (
    <div style={{ textAlign: 'center', padding: '60px', color: colors.textSecondary }}>
      <Loader size={24} style={{ animation: 'spin 1s linear infinite', margin: '0 auto' }} />
    </div>
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>

      <EvolutionChannelsPanel colors={colors} />

      {/* Estado actual */}
      {savedProvider && (
        <div style={{ backgroundColor: colors.bgAccent, border: `1px solid ${colors.green}33`, borderRadius: '10px', padding: '12px 16px', display: 'flex', alignItems: 'center', gap: '10px' }}>
          <CheckCircle size={16} color={colors.green} />
          <span style={{ color: colors.green, fontSize: '13px', fontWeight: 600 }}>
            Proveedor activo: {savedProvider === 'kapso' ? 'Kapso WhatsApp 🚀' : savedProvider === 'meta' ? 'WhatsApp Business (Meta)' : 'Twilio WhatsApp'}
          </span>
          <button onClick={testConnection} disabled={testing}
            style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: '6px', backgroundColor: colors.bgSub, border: `1px solid ${colors.green}55`, borderRadius: '7px', padding: '5px 12px', color: colors.green, fontSize: '12px', cursor: testing ? 'not-allowed' : 'pointer' }}>
            {testing ? <Loader size={12} style={{ animation: 'spin 1s linear infinite' }} /> : <Zap size={12} />}
            {testing ? 'Probando...' : 'Probar conexión'}
          </button>
        </div>
      )}

      {/* Resultado del test */}
      {testResult && (
        <Alert type={testResult.ok ? 'success' : 'error'} msg={testResult.ok ? '✅ ' + testResult.msg : '❌ ' + testResult.msg} colors={colors} />
      )}

      {/* Selector de proveedor */}
      <div style={card}>
        <div style={{ padding: '16px 22px', borderBottom: `1px solid ${colors.border}`, display: 'flex', alignItems: 'center', gap: '10px' }}>
          <MessageCircle size={17} color={colors.green} />
          <span style={{ color: colors.textPrimary, fontSize: '15px', fontWeight: 600 }}>Proveedor de mensajería</span>
          <span style={{ color: colors.textMuted, fontSize: '11px', marginLeft: 'auto' }}>Solo uno puede estar activo</span>
        </div>
        <div style={{ padding: '20px 22px' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '10px' }}>
            {[
              { key: 'kapso',  icon: Zap,           title: 'Kapso',             desc: 'Sin proceso Meta · más fácil' },
              { key: 'meta',   icon: MessageCircle, title: 'WhatsApp Business', desc: 'API oficial de Meta' },
              { key: 'twilio', icon: Phone,         title: 'Twilio',            desc: 'Sandbox o número propio' },
            ].map(opt => (
              <button key={opt.key} onClick={() => setProvider(opt.key)}
                style={{
                  display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '5px',
                  padding: '14px', borderRadius: '10px', cursor: 'pointer', textAlign: 'left',
                  backgroundColor: provider === opt.key ? colors.bgAccent : colors.bgApp,
                  border: `2px solid ${provider === opt.key ? colors.green : colors.border}`,
                  transition: 'all 0.15s', position: 'relative',
                }}>
                {savedProvider && (
                  <span style={{
                    position: 'absolute', top: '7px', right: '7px',
                    fontSize: '9px', fontWeight: 700, padding: '2px 5px', borderRadius: '4px',
                    backgroundColor: savedProvider === opt.key ? `${colors.green}22` : '#2d1a1a',
                    color: savedProvider === opt.key ? colors.green : colors.red,
                  }}>
                    {savedProvider === opt.key ? 'ACTIVO' : 'INACTIVO'}
                  </span>
                )}
                <div style={{ display: 'flex', alignItems: 'center', gap: '7px' }}>
                  <opt.icon size={15} color={provider === opt.key ? colors.green : colors.textSecondary} />
                  <span style={{ color: provider === opt.key ? colors.green : colors.textPrimary, fontWeight: 600, fontSize: '12px' }}>
                    {opt.title}
                  </span>
                  {opt.key === 'kapso' && (
                    <span style={{ backgroundColor: `${colors.green}22`, color: colors.green, fontSize: '9px', padding: '1px 5px', borderRadius: '4px' }}>
                      Nuevo
                    </span>
                  )}
                </div>
                <span style={{ color: colors.textSecondary, fontSize: '10px', lineHeight: 1.4 }}>{opt.desc}</span>
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Campos según proveedor */}
      <div style={card}>
        <div style={{ padding: '16px 22px', borderBottom: `1px solid ${colors.border}`, display: 'flex', alignItems: 'center', gap: '10px' }}>
          {provider === 'kapso'
            ? <><Zap size={17} color={colors.green} /><span style={{ color: colors.textPrimary, fontSize: '15px', fontWeight: 600 }}>Configuración Kapso</span></>
            : provider === 'meta'
            ? <><MessageCircle size={17} color={colors.green} /><span style={{ color: colors.textPrimary, fontSize: '15px', fontWeight: 600 }}>Configuración Meta WhatsApp</span></>
            : <><Phone size={17} color={colors.green} /><span style={{ color: colors.textPrimary, fontSize: '15px', fontWeight: 600 }}>Configuración Twilio</span></>
          }
        </div>
        <div style={{ padding: '20px 22px', display: 'flex', flexDirection: 'column', gap: '14px' }}>

          {provider === 'kapso' ? (
            <>
              <KapsoReconnectPanel colors={colors} />

              <Field label="Número visible del WhatsApp oficial" value={displayPhone} onChange={setDisplayPhone}
                placeholder="56912345678" hint="Se mostrará en la bandeja y en la cabecera del chat para distinguirlo de Evolution." colors={colors} />
              <button onClick={saveDisplayPhone} disabled={savingDisplayPhone} style={{
                alignSelf: 'flex-start', backgroundColor: colors.bgAccent, color: colors.green,
                border: `1px solid ${colors.green}55`, borderRadius: '7px', padding: '7px 12px',
                fontSize: '12px', fontWeight: 700, cursor: savingDisplayPhone ? 'wait' : 'pointer',
              }}>
                {savingDisplayPhone ? 'Guardando...' : 'Guardar número visible'}
              </button>

              {/* WABA ID — necesario para enviar templates */}
              <div style={{
                marginTop: '4px', backgroundColor: colors.bgApp, borderRadius: '9px', padding: '14px 16px',
                border: kapsoWabaId ? `1px solid ${colors.border}` : `1.5px solid ${colors.yellow}88`,
                boxShadow: kapsoWabaId ? 'none' : `0 0 0 3px ${colors.yellow}11`,
              }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '6px' }}>
                  {!kapsoWabaId && <span style={{ fontSize: '14px' }}>⚠️</span>}
                  <span style={{ color: colors.textPrimary, fontSize: '13px', fontWeight: 600 }}>WABA ID — para Templates WhatsApp</span>
                  <span style={{ backgroundColor: '#1a4060', color: colors.infoSoft, fontSize: '10px', padding: '1px 6px', borderRadius: '4px', fontWeight: 600 }}>Templates</span>
                </div>
                {!kapsoWabaId && (
                  <div style={{ backgroundColor: `${colors.yellow}18`, border: `1px solid ${colors.yellow}44`, borderRadius: '6px', padding: '8px 10px', marginBottom: '10px', fontSize: '12px', color: colors.yellow, lineHeight: 1.5 }}>
                    Sin el WABA ID no podrás usar templates ni enviar mensajes masivos. Agrégalo abajo para habilitarlos.
                  </div>
                )}
                <p style={{ color: colors.textSecondary, fontSize: '11px', margin: '0 0 10px', lineHeight: 1.6 }}>
                  El WhatsApp Business Account ID es necesario para listar y enviar templates cuando la ventana de 24h ha expirado.
                  Encuéntralo en <a href="https://app.kapso.ai" target="_blank" rel="noreferrer" style={{ color: colors.infoSoft }}>app.kapso.ai</a> → tu número → Account ID.
                </p>
                <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                  <input
                    value={kapsoWabaId}
                    onChange={e => setKapsoWabaId(e.target.value)}
                    placeholder="123456789012345"
                    style={{
                      flex: 1, backgroundColor: colors.bgSub, color: colors.textPrimary,
                      border: `1px solid ${colors.border}`, borderRadius: '7px',
                      padding: '8px 12px', fontSize: '13px', outline: 'none',
                      fontFamily: 'monospace',
                    }}
                  />
                  <button
                    onClick={saveWabaId}
                    disabled={savingWabaId}
                    style={{
                      backgroundColor: '#1a4060', color: colors.infoSoft,
                      border: '1px solid #1e5a80', borderRadius: '7px',
                      padding: '8px 14px', fontSize: '12px', fontWeight: 600,
                      cursor: savingWabaId ? 'not-allowed' : 'pointer',
                      flexShrink: 0, opacity: savingWabaId ? 0.7 : 1,
                      whiteSpace: 'nowrap',
                    }}>
                    {savingWabaId ? 'Guardando...' : 'Guardar datos'}
                  </button>
                </div>
                {wabaIdSuccess && <div style={{ color: colors.greenLight, fontSize: '12px', marginTop: '6px' }}>{wabaIdSuccess}</div>}
                {kapsoWabaId && (
                  <div style={{ color: colors.textMuted, fontSize: '11px', marginTop: '6px' }}>
                    ✓ WABA ID configurado — los templates están disponibles
                  </div>
                )}
              </div>
            </>
          ) : provider === 'meta' ? (
            <>
              <div style={{ backgroundColor: colors.bgApp, border: `1px solid ${metaStatus?.connected ? colors.green + '55' : colors.border}`, borderRadius: '10px', padding: '14px 16px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                  <MessageCircle size={18} color={metaStatus?.connected ? colors.green : colors.textSecondary} />
                  <div style={{ flex: 1, minWidth: '190px' }}>
                    <div style={{ color: colors.textPrimary, fontSize: '13px', fontWeight: 700 }}>Conectar con la cuenta de Meta</div>
                    <div style={{ color: colors.textSecondary, fontSize: '11px', marginTop: '3px' }}>
                      {metaLoading ? 'Comprobando autorización…' : metaStatus?.connected
                        ? `Meta autorizado como ${metaStatus.connection?.facebook_user_name || 'administrador'}`
                        : 'Autoriza Facebook, Instagram y WhatsApp Business en un solo acceso.'}
                    </div>
                  </div>
                  <button onClick={connectMeta} disabled={metaLoading}
                    style={{ backgroundColor: metaStatus?.connected ? colors.bgSub : colors.green, color: metaStatus?.connected ? colors.green : 'white', border: `1px solid ${colors.green}66`, borderRadius: '7px', padding: '8px 12px', fontSize: '12px', fontWeight: 700, cursor: metaLoading ? 'wait' : 'pointer' }}>
                    {metaStatus?.connected ? 'Reautorizar Meta' : 'Conectar Meta'}
                  </button>
                </div>

                {metaStatus?.connected && (metaAssets?.whatsappAccounts || []).length > 0 && (
                  <div style={{ marginTop: '14px', display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(220px,1fr))', gap: '10px' }}>
                    <label style={{ fontSize: '11px', color: colors.textSecondary }}>
                      Cuenta de WhatsApp Business
                      <select value={metaWabaId} onChange={e => setMetaWabaId(e.target.value)} style={{ ...metaSelect, marginTop: '5px' }}>
                        {(metaAssets.whatsappAccounts || []).map(account => <option key={account.id} value={account.id}>{account.name || account.id}</option>)}
                      </select>
                    </label>
                    <label style={{ fontSize: '11px', color: colors.textSecondary }}>
                      Número de WhatsApp
                      <select value={metaPhoneId} onChange={e => setMetaPhoneId(e.target.value)} style={{ ...metaSelect, marginTop: '5px' }}>
                        {((metaAssets.whatsappAccounts || []).find(account => String(account.id) === String(metaWabaId))?.phone_numbers || []).map(phone => (
                          <option key={phone.id} value={phone.id}>{phone.verified_name || 'WhatsApp'} · {phone.display_phone_number || phone.id}</option>
                        ))}
                      </select>
                    </label>
                    <button onClick={activateMetaWhatsApp} disabled={metaActivating || !metaPhoneId}
                      style={{ gridColumn: '1 / -1', justifySelf: 'start', backgroundColor: colors.green, color: 'white', border: 'none', borderRadius: '8px', padding: '9px 14px', fontSize: '12px', fontWeight: 700, cursor: metaActivating || !metaPhoneId ? 'not-allowed' : 'pointer', opacity: metaActivating || !metaPhoneId ? 0.65 : 1 }}>
                      {metaActivating ? 'Activando…' : 'Activar WhatsApp Business en la app'}
                    </button>
                  </div>
                )}

                {metaStatus?.connected && !metaLoading && (metaAssets?.whatsappAccounts || []).length === 0 && (
                  <div style={{ marginTop: '12px', padding: '9px 11px', borderRadius: '7px', backgroundColor: `${colors.yellow}14`, color: colors.yellow, fontSize: '11px', lineHeight: 1.5 }}>
                    No encontramos una cuenta de WhatsApp Business autorizada. Pulsa “Reautorizar Meta” para aceptar los permisos de WhatsApp; si aún no aparece, agrega primero el número en WhatsApp Manager.
                    {metaAssets?.whatsappError ? <div style={{ marginTop: 4, color: colors.textMuted }}>{metaAssets.whatsappError}</div> : null}
                  </div>
                )}

                {metaActivation && (
                  <div style={{ marginTop: '12px', padding: '10px 12px', borderRadius: '7px', backgroundColor: `${colors.green}12`, border: `1px solid ${colors.green}44`, color: colors.textSecondary, fontSize: '11px', lineHeight: 1.6 }}>
                    <strong style={{ color: colors.green }}>Número activado.</strong> Webhook: <code>{metaActivation.webhookUrl}</code><br />
                    Token de verificación: <code>{metaActivation.webhookVerifyToken}</code>
                  </div>
                )}
              </div>

              <div style={{ backgroundColor: colors.bgApp, borderRadius: '8px', padding: '12px 14px', fontSize: '12px', color: colors.textSecondary, lineHeight: 1.7 }}>
                Configuración manual de respaldo. Obtén estos datos en{' '}
                <a href="https://developers.facebook.com/apps" target="_blank" rel="noreferrer" style={{ color: colors.green }}>Meta for Developers</a>
                {' '}→ tu app → WhatsApp → Configuración de la API.
              </div>
              <Field label="Phone Number ID *" value={phoneNumberId} onChange={setPhoneNumberId} placeholder="123456789012345" hint="ID numérico del número de WhatsApp registrado" colors={colors} />
              <Field label="Business Account ID" value={businessAccountId} onChange={setBusinessAccountId} placeholder="123456789012345" hint="ID de tu cuenta de WhatsApp Business (requerido)" colors={colors} />
              <Field label="Access Token *" value={accessToken} onChange={setAccessToken} placeholder="EAAxxxxx..." hint="Token de acceso permanente (usuario del sistema recomendado)" password colors={colors} />
              <Field label="Webhook Verify Token *" value={webhookVerifyToken} onChange={setWebhookVerifyToken} placeholder="mi_token_secreto" hint="Cadena que usas para verificar el webhook en Meta" password colors={colors} />
            </>
          ) : (
            <>
              <div style={{ backgroundColor: colors.bgApp, borderRadius: '8px', padding: '12px 14px', fontSize: '12px', color: colors.textSecondary, lineHeight: 1.7 }}>
                Obtén estos datos en{' '}
                <a href="https://console.twilio.com" target="_blank" rel="noreferrer" style={{ color: colors.green }}>console.twilio.com</a>
                {' '}→ Account Info. El número debe tener WhatsApp habilitado.
              </div>
              <Field label="Account SID *" value={twilioSid} onChange={setTwilioSid} placeholder="ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" hint="Empieza con AC — en tu panel principal de Twilio" colors={colors} />
              <Field label="Auth Token *" value={twilioToken} onChange={setTwilioToken} placeholder="xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" hint="Token de autenticación de tu cuenta Twilio" password colors={colors} />
              <Field label="Número WhatsApp Twilio *" value={twilioPhone} onChange={setTwilioPhone} placeholder="+14155238886" hint="Número con formato E.164 (+1 para sandbox, o tu número propio)" colors={colors} />
            </>
          )}

          {provider !== 'kapso' && <SaveBtn loading={saving} onClick={save} colors={colors} />}
          {error   && <Alert type="error"   msg={error}   colors={colors} />}
          {success && <Alert type="success" msg={success} colors={colors} />}
        </div>
      </div>

      {/* Info webhook — Meta y Twilio */}
      {(provider === 'meta' || provider === 'twilio') && (
        <div style={card}>
          <div style={{ padding: '16px 22px', borderBottom: `1px solid ${colors.border}`, display: 'flex', alignItems: 'center', gap: '10px' }}>
            <Zap size={17} color={colors.yellow} />
            <span style={{ color: colors.textPrimary, fontSize: '15px', fontWeight: 600 }}>URL del Webhook</span>
          </div>
          <div style={{ padding: '16px 22px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <p style={{ color: colors.textSecondary, fontSize: '12px', margin: 0 }}>
              {provider === 'meta'
                ? 'Configura esta URL en Meta for Developers → Webhooks → Suscripción al número:'
                : 'Configura esta URL en Twilio Dashboard → Messaging → Sandbox Settings → When a message comes in:'}
            </p>
            <div style={{ backgroundColor: colors.bgApp, borderRadius: '8px', padding: '10px 14px', fontFamily: 'monospace', fontSize: '12px', color: colors.green, wordBreak: 'break-all' }}>
              {webhookBaseUrl ? `${webhookBaseUrl}${provider === 'twilio' ? '/twilio-webhook' : '/webhook'}` : 'Configura la URL pública del backend para obtener el webhook.'}
            </div>
            {provider === 'meta' && (
              <p style={{ color: colors.textMuted, fontSize: '11px', margin: 0 }}>
                Suscribirse a: <strong style={{ color: colors.textSecondary }}>messages</strong>
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/* ══════════════════════════════════════════════
   WIZARD DE PERSONALIDAD DEL BOT
══════════════════════════════════════════════ */

const PERSONALITY_QUESTIONS = [
  {
    key: 'tone',
    question: '¿Cómo te gustaría que hablara con tus clientes?',
    options: [
      { value: 'casual',       label: 'Muy casual 🤙',     desc: 'Como un amigo del barrio. Emojis, tuteo, directo al grano.' },
      { value: 'warm',         label: 'Cercano y cálido 😊', desc: 'Amigable y profesional. Hace sentir bien al cliente sin ser informal.' },
      { value: 'professional', label: 'Formal y serio 🎩',  desc: 'Sin emojis, muy correcto. Ideal para públicos más exigentes.' },
    ],
  },
  {
    key: 'pressure',
    question: 'Cuando el cliente duda en comprar, ¿qué hace?',
    options: [
      { value: 'persuade',     label: 'Lo convence suavemente 💪', desc: 'Menciona stock limitado, beneficios y crea urgencia real.' },
      { value: 'wait',         label: 'Respeta su ritmo 🌿',       desc: 'Informa sin presionar. Deja que el cliente decida solo.' },
      { value: 'alternatives', label: 'Ofrece opciones 🔄',        desc: 'Si no le convence uno, sugiere otro tamaño o producto.' },
    ],
  },
  {
    key: 'unknown',
    question: 'Cuando no sabe algo, ¿qué hace?',
    options: [
      { value: 'honest',    label: 'Es honesto 🙋',         desc: '"No tengo esa info, pero te averiguo de inmediato."' },
      { value: 'delegate',  label: 'Lo deriva al dueño 👤', desc: 'Pasa la consulta a un asesor humano sin improvisar.' },
      { value: 'creative',  label: 'Responde con lo que sabe 💡', desc: 'Usa contexto disponible para dar la mejor respuesta posible.' },
    ],
  },
  {
    key: 'emojis',
    question: '¿Cuántos emojis usa?',
    options: [
      { value: 'many', label: 'Bastantes 🎉🥳✅', desc: 'Hace el chat más vivo y dinámico.' },
      { value: 'some', label: 'Algunos 😊',       desc: 'Uno o dos por mensaje, sin exagerar.' },
      { value: 'none', label: 'Sin emojis',       desc: 'Más serio y directo.' },
    ],
  },
  {
    key: 'intro',
    question: '¿Cómo se presenta al inicio?',
    options: [
      { value: 'named',   label: 'Con nombre propio',   desc: 'Ej: "Hola! Soy Valentina de [tu tienda] 👋"' },
      { value: 'team',    label: 'Como parte del equipo', desc: 'Ej: "Hola! Te escribimos desde [tu tienda]"' },
      { value: 'nodesc',  label: 'Sin presentación',     desc: 'Va directo al cliente sin nombrar quién es.' },
    ],
  },
];

function buildPromptFromPersonality(answers) {
  const lines = [];

  const tone = {
    casual:       'Habla de forma muy casual y amigable, como un amigo. Tutea siempre, usa expresiones cotidianas y emojis generosamente.',
    warm:         'Habla de forma cálida y cercana, siendo amigable pero profesional. Usa emojis con moderación.',
    professional: 'Habla de forma formal y seria. Usa "usted". No uses emojis. Sé muy correcto y educado en todo momento.',
  };
  const pressure = {
    persuade:     'Cuando el cliente duda, persuade suavemente: menciona disponibilidad limitada, los beneficios del producto y crea cierta urgencia natural sin ser agresivo.',
    wait:         'Respeta siempre el ritmo del cliente. Informa con claridad pero nunca presiones ni insistas si ya respondió.',
    alternatives: 'Cuando el cliente duda, ofrece alternativas: otro tamaño, otra presentación, otro producto complementario.',
  };
  const unknown = {
    honest:   'Si no sabes algo, sé honesto: "No tengo esa información ahora mismo, pero te la averiguo". No inventes.',
    delegate: 'Si no sabes algo, deriva al equipo: "Te voy a pasar con alguien que te puede ayudar mejor con eso".',
    creative: 'Si no sabes algo exacto, usa el contexto disponible para dar la mejor respuesta posible y aclara que confirmarás si es necesario.',
  };
  const emojis = {
    many: 'Usa emojis libremente en tus respuestas (varios por mensaje).',
    some: 'Usa emojis con moderación (uno o dos por mensaje).',
    none: 'No uses emojis bajo ninguna circunstancia.',
  };
  const intro = {
    named:  'Al iniciar una conversación, preséntate con un nombre amigable y el nombre de la tienda. Ejemplo: "Hola! Soy [nombre] de [tienda] 👋"',
    team:   'Al iniciar, identifícate como parte del equipo de la tienda. Ejemplo: "Hola! Te escribimos desde [tienda]"',
    nodesc: 'No te presentes formalmente. Ve directo a atender al cliente.',
  };

  if (answers.tone)     lines.push(tone[answers.tone]);
  if (answers.pressure) lines.push(pressure[answers.pressure]);
  if (answers.unknown)  lines.push(unknown[answers.unknown]);
  if (answers.emojis)   lines.push(emojis[answers.emojis]);
  if (answers.intro)    lines.push(intro[answers.intro]);

  return lines.join('\n');
}

function parsePersonalityFromPrompt(prompt) {
  // Detecta selecciones previas a partir del prompt guardado
  const answers = {};
  if (!prompt) return answers;
  if (prompt.includes('muy casual'))      answers.tone = 'casual';
  else if (prompt.includes('cálida y cercana')) answers.tone = 'warm';
  else if (prompt.includes('forma formal'))    answers.tone = 'professional';

  if (prompt.includes('persuade suavemente'))  answers.pressure = 'persuade';
  else if (prompt.includes('ritmo del cliente')) answers.pressure = 'wait';
  else if (prompt.includes('ofrece alternativas')) answers.pressure = 'alternatives';

  if (prompt.includes('sé honesto'))    answers.unknown = 'honest';
  else if (prompt.includes('deriva al equipo')) answers.unknown = 'delegate';
  else if (prompt.includes('contexto disponible')) answers.unknown = 'creative';

  if (prompt.includes('libremente'))    answers.emojis = 'many';
  else if (prompt.includes('moderación')) answers.emojis = 'some';
  else if (prompt.includes('ninguna circunstancia')) answers.emojis = 'none';

  if (prompt.includes('nombre amigable'))   answers.intro = 'named';
  else if (prompt.includes('parte del equipo')) answers.intro = 'team';
  else if (prompt.includes('directo a atender')) answers.intro = 'nodesc';

  return answers;
}

function PersonalityWizard({ value, onChange, colors, labelStyle, hintStyle, inp }) {
  const [answers, setAnswers]   = useState(() => parsePersonalityFromPrompt(value));
  const [showRaw, setShowRaw]   = useState(false);

  const handleSelect = (key, val) => {
    const newAnswers = { ...answers, [key]: val };
    setAnswers(newAnswers);
    onChange(buildPromptFromPersonality(newAnswers));
  };

  const totalAnswered = Object.keys(answers).length;
  const totalQuestions = PERSONALITY_QUESTIONS.length;

  return (
    <div>
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '10px' }}>
        <div>
          <label style={labelStyle}>Personalidad del agente</label>
          <p style={{ ...hintStyle, margin: 0 }}>
            Si fueras a contratar a alguien para manejar tu WhatsApp, ¿cómo te gustaría que fuera?
          </p>
        </div>
        {totalAnswered > 0 && (
          <span style={{ fontSize: '11px', color: colors.green, fontWeight: 700, flexShrink: 0 }}>
            {totalAnswered}/{totalQuestions} definidas
          </span>
        )}
      </div>

      {/* Preguntas */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        {PERSONALITY_QUESTIONS.map(q => (
          <div key={q.key}>
            <p style={{ fontSize: '13px', fontWeight: 600, color: colors.textPrimary, margin: '0 0 8px' }}>
              {q.question}
            </p>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              {q.options.map(opt => {
                const selected = answers[q.key] === opt.value;
                return (
                  <button key={opt.value} onClick={() => handleSelect(q.key, opt.value)}
                    style={{
                      flex: '1 1 0', minWidth: '120px', padding: '10px 12px',
                      borderRadius: '10px', cursor: 'pointer', textAlign: 'left',
                      border: `1.5px solid ${selected ? colors.green : colors.border}`,
                      backgroundColor: selected ? `${colors.green}14` : colors.bgApp,
                      transition: 'all 0.15s',
                    }}>
                    <div style={{ fontSize: '12px', fontWeight: 700, color: selected ? colors.green : colors.textPrimary, marginBottom: '3px' }}>
                      {opt.label}
                    </div>
                    <div style={{ fontSize: '11px', color: colors.textMuted, lineHeight: 1.35 }}>
                      {opt.desc}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      {/* Toggle para ver/editar el prompt raw */}
      <div style={{ marginTop: '12px' }}>
        <button onClick={() => setShowRaw(v => !v)}
          style={{ background: 'none', border: 'none', cursor: 'pointer', color: colors.textMuted,
            fontSize: '11px', padding: 0, display: 'flex', alignItems: 'center', gap: '4px' }}>
          {showRaw ? '▲' : '▼'} {showRaw ? 'Ocultar prompt generado' : 'Ver / editar prompt avanzado'}
        </button>
        {showRaw && (
          <textarea
            value={value}
            onChange={e => { onChange(e.target.value); setAnswers(parsePersonalityFromPrompt(e.target.value)); }}
            rows={5}
            style={{ ...inp, resize: 'vertical', lineHeight: 1.55, fontFamily: 'inherit', marginTop: '8px' }}
            placeholder="El prompt se genera automáticamente al responder las preguntas. También puedes editarlo aquí directamente."
          />
        )}
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════
   TAB IA & BOT
══════════════════════════════════════════════ */
function IATab({ onSwitchTab }) {
  const { colors, isDark } = useTheme();

  // Estado de conexiones (para tarjetas de acceso rápido)
  const [setupStatus,    setSetupStatus]    = useState(null);
  const [templateCount] = useState(null);

  // Configuración del bot
  const [aiEnabled,     setAiEnabled]     = useState(true);
  const [storeContext,  setStoreContext]   = useState('');
  const [extraPrompt,   setExtraPrompt]   = useState('');

  // Info de entrega estructurada
  const [schedule,       setSchedule]       = useState('');
  const [cutoffTime, setCutoffTime] = useState('');
  const [zone,           setZone]           = useState('');
  const [minimum,        setMinimum]        = useState('');
  const [paymentMethods, setPaymentMethods] = useState('');
  const [deliverySaved,  setDeliverySaved]  = useState(false);
  const [salesEnabled, setSalesEnabled] = useState(true);
  const [botReadiness, setBotReadiness] = useState(null);

  // Modo de pago: 'link' (link Shopify) | 'cod' (despacho por pagar)
  const [paymentMode, setPaymentMode] = useState('cod');

  // Teléfono del admin para alertas de modo humano
  const [adminAlertPhone, setAdminAlertPhone] = useState('');

  // Template de despacho para pedidos agendados
  const [dispatchTemplate, setDispatchTemplate] = useState('');
  const [driverSell, setDriverSell] = useState(false);

  // Test bot
  const [testOpen,         setTestOpen]         = useState(false);
  const [testMessages,     setTestMessages]     = useState([]);
  const [testInput,        setTestInput]        = useState('');
  const [testState,        setTestState]        = useState('exploring');
  const [testDraft,        setTestDraft]        = useState({});
  const [testLoading,      setTestLoading]      = useState(false);
  const testChatRef = useRef(null);
  const deliveryTimer = useRef(null);

  const [loading,    setLoading]   = useState(true);
  const [syncing,    setSyncing]   = useState(false);
  const [syncMsg,    setSyncMsg]   = useState('');   // mensaje inline junto al botón
  const [ctxSaved,   setCtxSaved]  = useState(false);
  const [saving,     setSaving]    = useState(false);
  const [success,    setSuccess]   = useState('');
  const [error,      setError]     = useState('');
  const saveTimer  = useRef(null);
  const syncMsgTimer = useRef(null);

  const card = ui.card(colors, { backgroundColor: colors.bgPanel, borderRadius: '14px', overflow: 'hidden', padding: undefined });
  const inp = {
    width: '100%', backgroundColor: colors.bgApp, border: `1px solid ${colors.borderStrong}`,
    borderRadius: '8px', padding: '10px 14px', color: colors.textPrimary, fontSize: '14px',
    outline: 'none', boxSizing: 'border-box',
  };
  const labelStyle = { fontSize: '12px', fontWeight: 600, color: colors.textSecondary, marginBottom: '6px', display: 'block', textTransform: 'uppercase', letterSpacing: '0.4px' };
  const hintStyle  = { fontSize: '11px', color: colors.textMuted, margin: '5px 0 0', lineHeight: 1.5 };

  useEffect(() => {
    Promise.all([
      api.get('/settings'),
      storeSettingsAPI.getStoreContext(),
      setupAPI.shopifyStatus().catch(() => null),
      setupAPI.whatsappStatus().catch(() => null),
      storeSettingsAPI.getDeliveryInfo().catch(() => ({ info: {} })),
      api.get('/settings/bot-readiness').catch(() => null),
    ]).then(([settings, ctx, shopify, whatsapp, delivery, readiness]) => {
      const d = settings.data?.data;
      if (d) {
        setAiEnabled(d.ai_enabled_global !== false);
        setSalesEnabled(d.bot_sales_enabled !== false);
        setExtraPrompt(d.ai_system_prompt_extra || '');
      }
      setStoreContext(ctx.context || '');
      setBotReadiness(readiness?.data || null);
      setSetupStatus({ shopify, whatsapp });
      const di = delivery.info || {};
      setSchedule(di.schedule || '');
      setCutoffTime(di.cutoffTime || '');
      setZone(di.zone || '');
      setMinimum(di.minimum || '');
      setPaymentMethods(di.paymentMethods || '');
      if (d?.payment_mode) setPaymentMode(d.payment_mode);
      if (d?.admin_alert_phone) setAdminAlertPhone(d.admin_alert_phone);
      if (d?.scheduled_dispatch_template !== undefined) setDispatchTemplate(d.scheduled_dispatch_template || '');
      setDriverSell(d?.driver_sell_enabled === true);
    }).catch(() => setError('No se pudo cargar la configuración del bot. Recarga antes de guardar.')).finally(() => setLoading(false));
  }, []);

  // Auto-guardar contexto en DB con debounce 1.5s
  const handleContextChange = (val) => {
    setStoreContext(val);
    setCtxSaved(false);
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(async () => {
      try { await storeSettingsAPI.saveStoreContext(val); setCtxSaved(true); setTimeout(() => setCtxSaved(false), 2500); }
      catch (err) { setError(err.response?.data?.error || 'No se pudo guardar el contexto de la tienda.'); }
    }, 1500);
  };

  // Auto-guardar delivery info con debounce 1s
  const handleDeliveryChange = (field, val) => {
    const setters = { schedule: setSchedule, zone: setZone, minimum: setMinimum, paymentMethods: setPaymentMethods, cutoffTime: setCutoffTime };
    setters[field]?.(val);
    setDeliverySaved(false);
    if (deliveryTimer.current) clearTimeout(deliveryTimer.current);
    deliveryTimer.current = setTimeout(async () => {
      const current = { schedule, zone, minimum, paymentMethods, cutoffTime, [field]: val };
      try {
        await storeSettingsAPI.saveDeliveryInfo(current);
        setDeliverySaved(true);
        setTimeout(() => setDeliverySaved(false), 2500);
      } catch (err) { setError(err.response?.data?.error || 'No se pudieron guardar las condiciones de entrega.'); }
    }, 1000);
  };

  const showSyncMsg = (msg, isErr = false) => {
    if (syncMsgTimer.current) clearTimeout(syncMsgTimer.current);
    setSyncMsg({ text: msg, err: isErr });
    syncMsgTimer.current = setTimeout(() => setSyncMsg(''), 4000);
  };

  const syncFromShopify = async () => {
    setSyncing(true);
    setSyncMsg('');
    try {
      const res = await storeSettingsAPI.syncStoreContext();
      // Always update textarea — even if empty, so the user sees sync ran
      setStoreContext(res.context ?? '');
      if (res.context) {
        showSyncMsg('✓ Contexto actualizado desde Shopify');
      } else {
        showSyncMsg('Shopify no devolvió contenido — verifica que tengas páginas publicadas', true);
      }
    } catch (err) {
      const detail = err.response?.data?.error || err.message || 'Error desconocido';
      showSyncMsg(`Error: ${detail}`, true);
      setError(`Error sincronizando desde Shopify: ${detail}`);
    } finally {
      setSyncing(false);
    }
  };

  const resetTest = () => {
    setTestMessages([]);
    setTestState('exploring');
    setTestDraft({});
    setTestInput('');
  };

  const sendTestMessage = async () => {
    const msg = testInput.trim();
    if (!msg || testLoading) return;

    const userMsg = { role: 'user', content: msg };
    const newHistory = [...testMessages, userMsg];
    setTestMessages(newHistory);
    setTestInput('');
    setTestLoading(true);

    setTimeout(() => {
      if (testChatRef.current) testChatRef.current.scrollTop = testChatRef.current.scrollHeight;
    }, 50);

    try {
      const res = await settingsAPI.testBot({
        message:       msg,
        history:       testMessages,
        orderDraft:    testDraft,
        pipelineState: testState,
      });
      const botMsg = { role: 'bot', content: res.response, agentType: res.agentType };
      setTestMessages(prev => [...prev, botMsg]);
      setTestState(res.newState || 'exploring');
      setTestDraft(res.orderDraft || {});
    } catch (err) {
      const errMsg = !err.response
        ? '📶 Sin conexión a internet.'
        : err.response?.data?.error || 'Algo salió mal, intenta de nuevo.';
      setTestMessages(prev => [...prev, { role: 'bot', content: `⚠️ ${errMsg}`, agentType: 'error' }]);
    } finally {
      setTestLoading(false);
      setTimeout(() => {
        if (testChatRef.current) testChatRef.current.scrollTop = testChatRef.current.scrollHeight;
      }, 100);
    }
  };

  const save = async () => {
    setSaving(true); setError(''); setSuccess('');
    clearTimeout(saveTimer.current);
    clearTimeout(deliveryTimer.current);
    try {
      await storeSettingsAPI.saveDeliveryInfo({ schedule, zone, minimum, paymentMethods, cutoffTime });
      await storeSettingsAPI.saveStoreContext(storeContext);
      // Aplicar la activación solo después de guardar sus condiciones.
      await api.put('/settings', { ai_enabled_global: aiEnabled, bot_sales_enabled: salesEnabled, ai_system_prompt_extra: extraPrompt, payment_mode: paymentMode, admin_alert_phone: adminAlertPhone, scheduled_dispatch_template: dispatchTemplate, driver_sell_enabled: driverSell });
      const readiness = await api.get('/settings/bot-readiness');
      setBotReadiness(readiness.data);
      setSuccess('✅ Configuración guardada correctamente');
    } catch (err) {
      setError(err.response?.data?.error || 'Error al guardar');
    } finally { setSaving(false); }
  };

  if (loading) return (
    <div style={{ textAlign: 'center', padding: '60px', color: colors.textSecondary }}>
      <Loader size={24} style={{ animation: 'spin 1s linear infinite', margin: '0 auto' }} />
    </div>
  );

  const shopifyOk = setupStatus?.shopify?.connected;
  const waOk      = setupStatus?.whatsapp?.connected;

  /* ── Tarjetas de acceso rápido ─────────────────────────────── */
  const quickCards = [
    {
      key:   'shopify',
      icon:  ShoppingBag,
      label: 'Tienda Shopify',
      desc:  shopifyOk ? (setupStatus?.shopify?.storeName || setupStatus?.shopify?.storeUrl || 'Conectada') : 'Sin conectar',
      ok:    shopifyOk,
      color: '#96bf48',
    },
    {
      key:   'whatsapp',
      icon:  MessageCircle,
      label: 'WhatsApp',
      desc:  waOk ? (setupStatus?.whatsapp?.provider ? `via ${setupStatus.whatsapp.provider}` : 'Conectado') : 'Sin conectar',
      ok:    waOk,
      color: '#25d366',
    },
    {
      key:   'templates',
      icon:  FileText,
      label: 'Templates',
      desc:  templateCount !== null ? `${templateCount} aprobado${templateCount !== 1 ? 's' : ''}` : 'Ver templates',
      ok:    templateCount > 0,
      color: colors.purple,
    },
  ];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>

      {/* ── Acceso rápido ─────────────────────────────────────── */}
      <div style={card}>
        <div style={{ padding: '14px 20px', borderBottom: `1px solid ${colors.border}`, display: 'flex', alignItems: 'center', gap: '8px' }}>
          <Zap size={15} color={colors.yellow} />
          <span style={{ color: colors.textPrimary, fontSize: '14px', fontWeight: 600 }}>Configuración rápida</span>
          <span style={{ marginLeft: 4, color: colors.textMuted, fontSize: '12px' }}>— conecta los servicios que necesita el agente</span>
        </div>
        <div style={{ padding: '16px 20px', display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '10px' }}>
          {quickCards.map(c => (
            <button key={c.key} onClick={() => onSwitchTab(c.key)}
              style={{
                backgroundColor: colors.bgApp, border: `1px solid ${c.ok ? c.color + '55' : colors.border}`,
                borderRadius: '12px', padding: '14px 12px', cursor: 'pointer', textAlign: 'left',
                display: 'flex', flexDirection: 'column', gap: '8px',
                transition: 'border-color 0.15s, box-shadow 0.15s',
              }}
              onMouseEnter={e => { e.currentTarget.style.borderColor = c.color; e.currentTarget.style.boxShadow = `0 0 0 3px ${c.color}22`; }}
              onMouseLeave={e => { e.currentTarget.style.borderColor = c.ok ? c.color + '55' : colors.border; e.currentTarget.style.boxShadow = 'none'; }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ width: '30px', height: '30px', borderRadius: '8px', backgroundColor: c.color + '22', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                  <c.icon size={15} color={c.color} />
                </div>
                {c.ok !== null && c.ok !== undefined && (
                  <span style={{ fontSize: '10px', fontWeight: 700, padding: '2px 7px', borderRadius: '20px',
                    backgroundColor: c.ok ? colors.bgAccent : isDark ? '#2d1a1a' : '#fff3f3',
                    color: c.ok ? colors.green : colors.red, border: `1px solid ${c.ok ? colors.green + '44' : colors.red + '44'}` }}>
                    {c.ok ? '✓ OK' : '!'}
                  </span>
                )}
              </div>
              <div>
                <div style={{ fontSize: '13px', fontWeight: 600, color: colors.textPrimary, marginBottom: '2px', display: 'flex', alignItems: 'center', gap: '4px' }}>
                  {c.label} <ArrowRight size={11} color={colors.textMuted} />
                </div>
                <div style={{ fontSize: '11px', color: colors.textMuted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{c.desc}</div>
              </div>
            </button>
          ))}
        </div>
      </div>

      {/* ── Agente IA ──────────────────────────────────────────── */}
      <div style={card}>
        <div style={{ padding: '14px 20px', borderBottom: `1px solid ${colors.border}`, display: 'flex', alignItems: 'center', gap: '8px' }}>
          <Brain size={15} color={colors.green} />
          <span style={{ color: colors.textPrimary, fontSize: '14px', fontWeight: 600 }}>Agente IA</span>
        </div>
        <div style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '18px' }}>

          <InstagramKeywordOffers colors={colors} />
          {/* Toggle IA global */}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', backgroundColor: colors.bgApp, borderRadius: '10px', padding: '14px 16px' }}>
            <div>
              <div style={{ color: colors.textPrimary, fontSize: '14px', fontWeight: 600 }}>{aiEnabled ? 'Bot activado' : 'Bot apagado'}</div>
              <div style={{ color: colors.textSecondary, fontSize: '12px', marginTop: '2px' }}>El bot responde automáticamente a nuevos mensajes de WhatsApp</div>
            </div>
            <button role="switch" aria-label="Activar bot" aria-checked={aiEnabled} onClick={() => setAiEnabled(v => !v)}
              style={{ width: '44px', height: '24px', borderRadius: '12px', border: 'none', cursor: 'pointer',
                backgroundColor: aiEnabled ? colors.green : colors.borderStrong,
                position: 'relative', transition: 'background-color 0.2s', flexShrink: 0 }}>
              <span style={{ position: 'absolute', top: '2px', left: aiEnabled ? '22px' : '2px',
                width: '20px', height: '20px', borderRadius: '50%', backgroundColor: 'white', transition: 'left 0.2s' }} />
            </button>
          </div>

          {/* ── Info de entrega estructurada ──────────────────────── */}
          <div style={{ backgroundColor: colors.bgApp, borderRadius: '12px', padding: '16px', border: `1px solid ${colors.border}` }}>
            <label style={{ display: 'flex', gap: '10px', color: colors.textPrimary }}>
              <input type="checkbox" checked={salesEnabled} onChange={e => setSalesEnabled(e.target.checked)} />
              Permitir crear pedidos desde el bot
            </label>
            <p style={hintStyle}>Al desactivarlo, el bot puede atender consultas pero no cerrar pedidos. Guarda la configuración para aplicar el cambio.</p>
            {botReadiness ? <>
              <p style={{ color: colors.textSecondary, fontSize: '13px' }}>{botReadiness.activeProducts} productos activos para el bot</p>
              {botReadiness.warnings?.length > 0
                ? <ul style={{ color: colors.textSecondary, fontSize: '13px', paddingLeft: '20px' }}>{botReadiness.warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>
                : <p style={hintStyle}>Catálogo y condiciones cargados. Verifica que sus valores estén aprobados antes de vender.</p>}
            </> : <p style={hintStyle}>No se pudo comprobar el catálogo y las condiciones. Vuelve a cargar la configuración.</p>}
          </div>

          <div style={{ backgroundColor: colors.bgApp, borderRadius: '12px', padding: '16px', border: `1px solid ${colors.border}` }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '14px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '7px' }}>
                <span style={{ fontSize: '13px' }}>🚚</span>
                <span style={{ color: colors.textPrimary, fontSize: '13px', fontWeight: 700 }}>Información de entrega</span>
              </div>
              {deliverySaved && (
                <span style={{ fontSize: '11px', color: colors.green }}>✓ Guardado</span>
              )}
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
              {/* Horarios */}
              <div>
                <label style={{ ...labelStyle, display: 'flex', alignItems: 'center', gap: '5px' }}>
                  <Clock size={11} color={colors.textMuted} /> Horarios de entrega
                </label>
                <input
                  value={schedule}
                  onChange={e => handleDeliveryChange('schedule', e.target.value)}
                  placeholder="Lun–Vie 9am–6pm, Sáb 9am–1pm"
                  style={{ ...inp, borderColor: schedule ? `${colors.green}44` : colors.borderStrong }}
                />
              </div>
              <div>
                <label style={labelStyle} htmlFor="bot-order-cutoff">Hora límite para pedir (Chile)</label>
                <input id="bot-order-cutoff" type="time" value={cutoffTime} onChange={e => handleDeliveryChange('cutoffTime', e.target.value)} style={inp} />
                <p style={hintStyle}>Incluye ese minuto. Después, el bot solicita el próximo reparto o una revisión del equipo.</p>
              </div>
              {/* Zona */}
              <div>
                <label style={{ ...labelStyle, display: 'flex', alignItems: 'center', gap: '5px' }}>
                  <MapPin size={11} color={colors.textMuted} /> Zona de reparto
                </label>
                <input
                  value={zone}
                  onChange={e => handleDeliveryChange('zone', e.target.value)}
                  placeholder="Santiago centro, Providencia, Ñuñoa"
                  style={{ ...inp, borderColor: zone ? `${colors.green}44` : colors.borderStrong }}
                />
              </div>
              {/* Mínimo */}
              <div>
                <label style={{ ...labelStyle, display: 'flex', alignItems: 'center', gap: '5px' }}>
                  <DollarSign size={11} color={colors.textMuted} /> Pedido mínimo
                </label>
                <input
                  value={minimum}
                  onChange={e => handleDeliveryChange('minimum', e.target.value)}
                  placeholder="$15.000 o sin mínimo"
                  style={{ ...inp, borderColor: minimum ? `${colors.green}44` : colors.borderStrong }}
                />
              </div>
              {/* Métodos de pago */}
              <div>
                <label style={{ ...labelStyle, display: 'flex', alignItems: 'center', gap: '5px' }}>
                  <CreditCard size={11} color={colors.textMuted} /> Métodos de pago
                </label>
                <input
                  value={paymentMethods}
                  onChange={e => handleDeliveryChange('paymentMethods', e.target.value)}
                  placeholder="Transferencia, efectivo, Webpay"
                  style={{ ...inp, borderColor: paymentMethods ? `${colors.green}44` : colors.borderStrong }}
                />
              </div>
            </div>
            <p style={{ ...hintStyle, marginTop: '10px' }}>
              El bot usa estos datos para responder preguntas de clientes sobre entregas y pagos. Se guardan automáticamente.
            </p>
          </div>

          <button type="button" onClick={() => onSwitchTab('transferencia')} style={{ color: colors.tealSoft, background: 'none', border: 0, padding: 0, cursor: 'pointer', textAlign: 'left' }}>
            Editar datos de transferencia
          </button>

          {/* Modo de pago */}
          <div>
            <label style={labelStyle}>Modo de cobro al confirmar pedido</label>
            <div style={{ display: 'flex', gap: '10px' }}>
              {[
                { value: 'link',  icon: '💳', title: 'Link de pago',        desc: 'Shopify genera un link de pago que el bot envía al cliente' },
                { value: 'cod',   icon: '💵', title: 'Despacho por pagar',  desc: 'El bot confirma el pedido sin link. El cliente paga al recibir' },
              ].map(opt => {
                const active = paymentMode === opt.value;
                return (
                  <button key={opt.value} onClick={() => setPaymentMode(opt.value)}
                    style={{
                      flex: 1, padding: '12px 14px', borderRadius: '10px', cursor: 'pointer', textAlign: 'left',
                      border: `1.5px solid ${active ? colors.green : colors.border}`,
                      backgroundColor: active ? `${colors.green}12` : colors.bgApp,
                      transition: 'all 0.15s',
                    }}>
                    <div style={{ fontSize: '15px', marginBottom: '4px' }}>{opt.icon}</div>
                    <div style={{ fontSize: '13px', fontWeight: 700, color: active ? colors.green : colors.textPrimary, marginBottom: '3px' }}>{opt.title}</div>
                    <div style={{ fontSize: '11px', color: colors.textMuted, lineHeight: 1.4 }}>{opt.desc}</div>
                  </button>
                );
              })}
            </div>
            <p style={{ ...hintStyle, marginTop: '8px' }}>
              {paymentMode === 'cod'
                ? '✓ El bot enviará confirmación del pedido sin link de pago. Ideal para tiendas con pago contra entrega.'
                : '✓ El bot generará un link de pago de Shopify al confirmar el pedido.'}
            </p>
          </div>

          {/* Alerta al admin cuando cambia a modo humano */}
          <div>
            <label style={labelStyle}>📲 WhatsApp de alerta al administrador</label>
            <input
              value={adminAlertPhone}
              onChange={e => setAdminAlertPhone(e.target.value.replace(/\D/g, ''))}
              placeholder="56912345678"
              style={{
                width: '100%', boxSizing: 'border-box',
                backgroundColor: colors.bgApp, border: `1px solid ${colors.borderStrong}`,
                borderRadius: '8px', padding: '10px 14px',
                color: colors.textPrimary, fontSize: '14px', outline: 'none',
                fontFamily: 'monospace',
              }}
            />
            <p style={{ ...hintStyle, marginTop: '6px' }}>
              Cuando una conversación pase a modo humano (por el bot o manualmente), este número recibirá un WhatsApp de alerta. Sin código +, con código de país (ej: 56912345678).
            </p>
          </div>

          {/* Template de despacho para pedidos agendados */}
          <div>
            <label style={labelStyle}>📅 Template de despacho (pedidos agendados)</label>
            <input
              value={dispatchTemplate}
              onChange={e => setDispatchTemplate(e.target.value.trim())}
              placeholder="nombre_de_tu_template"
              style={{
                width: '100%', boxSizing: 'border-box',
                backgroundColor: colors.bgApp, border: `1px solid ${colors.borderStrong}`,
                borderRadius: '8px', padding: '10px 14px',
                color: colors.textPrimary, fontSize: '14px', outline: 'none',
                fontFamily: 'monospace',
              }}
            />
            <p style={{ ...hintStyle, marginTop: '6px' }}>
              Nombre del template aprobado por Meta que se enviará automáticamente el día que corresponde despachar un pedido agendado. El template debe tener {'{{1}}'} = nombre del cliente y {'{{2}}'} = producto.
            </p>
          </div>

          {/* Toggle: venta en ruta (bandejas extras) */}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', backgroundColor: colors.bgApp, borderRadius: '10px', padding: '14px 16px' }}>
            <div>
              <div style={{ color: colors.textPrimary, fontSize: '14px', fontWeight: 600 }}>🥚 Venta en ruta (bandejas extras)</div>
              <div style={{ color: colors.textSecondary, fontSize: '12px', marginTop: '2px' }}>El repartidor puede vender productos extra desde tu catálogo al entregar. Se suma a lo que cobra y queda registrado en el reparto.</div>
            </div>
            <button onClick={() => setDriverSell(v => !v)}
              style={{ width: '44px', height: '24px', borderRadius: '12px', border: 'none', cursor: 'pointer',
                backgroundColor: driverSell ? colors.green : colors.borderStrong,
                position: 'relative', transition: 'background-color 0.2s', flexShrink: 0 }}>
              <span style={{ position: 'absolute', top: '2px', left: driverSell ? '22px' : '2px',
                width: '20px', height: '20px', borderRadius: '50%', backgroundColor: 'white', transition: 'left 0.2s' }} />
            </button>
          </div>

          {/* Contexto de la tienda */}
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
              <label style={labelStyle}>Contexto de la tienda</label>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                {ctxSaved && !syncMsg && <span style={{ fontSize: '11px', color: colors.green }}>✓ Guardado</span>}
                {syncMsg && (
                  <span style={{ fontSize: '11px', color: syncMsg.err ? colors.red : colors.green, maxWidth: '260px', textAlign: 'right' }}>
                    {syncMsg.text}
                  </span>
                )}
                <button onClick={syncFromShopify} disabled={syncing}
                  style={{ background: 'none', border: `1px solid ${colors.border}`, borderRadius: '6px', padding: '4px 9px',
                    cursor: syncing ? 'not-allowed' : 'pointer', color: syncing ? colors.textMuted : colors.textSecondary,
                    fontSize: '11px', display: 'flex', alignItems: 'center', gap: '4px', opacity: syncing ? 0.7 : 1,
                    whiteSpace: 'nowrap', flexShrink: 0 }}>
                  <RefreshCw size={11} style={{ animation: syncing ? 'spin 1s linear infinite' : 'none' }} />
                  {syncing ? 'Sincronizando...' : 'Recargar desde Shopify'}
                </button>
              </div>
            </div>
            <textarea
              value={storeContext}
              onChange={e => handleContextChange(e.target.value)}
              rows={8}
              placeholder="Carga el contexto desde Shopify con el botón de arriba, o escribe aquí información sobre tu tienda: nombre, productos, horarios de entrega, zona de reparto, mínimo de pedido, formas de pago..."
              style={{ ...inp, resize: 'vertical', lineHeight: 1.55, fontFamily: 'inherit',
                borderColor: storeContext.trim() ? colors.green + '55' : colors.borderStrong }}
            />
            <p style={hintStyle}>
              El agente usa este contexto para responder preguntas sobre tu tienda, productos, políticas y entregas.
              Se sincroniza automáticamente desde tus páginas de Shopify (Sobre nosotros, FAQ, Políticas de envío, etc.)
            </p>
          </div>

          {/* Personalidad del bot — wizard de preguntas */}
          <PersonalityWizard
            value={extraPrompt}
            onChange={setExtraPrompt}
            colors={colors}
            labelStyle={labelStyle}
            hintStyle={hintStyle}
            inp={inp}
          />

          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <SaveBtn loading={saving} onClick={save} colors={colors} />
            <button
              onClick={() => setTestOpen(true)}
              style={{
                display: 'flex', alignItems: 'center', gap: '7px',
                padding: '10px 18px', borderRadius: '9px', cursor: 'pointer',
                border: `1.5px solid ${colors.green}55`,
                backgroundColor: `${colors.green}12`,
                color: colors.green, fontSize: '14px', fontWeight: 600,
              }}
            >
              <FlaskConical size={15} />
              Probar bot
            </button>
          </div>
          {error   && <Alert type="error"   msg={error}   colors={colors} />}
          {success && <Alert type="success" msg={success} colors={colors} />}
        </div>
      </div>

      {/* ── Panel de prueba del bot ── */}
      {testOpen && (
        <div style={{
          position: 'fixed', inset: 0, zIndex: 1000,
          display: 'flex', alignItems: 'flex-end', justifyContent: 'flex-end',
          padding: '20px',
          pointerEvents: 'none',
        }}>
          <div style={{
            width: '380px', height: '580px',
            backgroundColor: colors.bgPanel,
            border: `1px solid ${colors.border}`,
            borderRadius: '16px',
            boxShadow: `0 20px 60px ${isDark ? 'rgba(0,0,0,0.6)' : 'rgba(0,0,0,0.18)'}`,
            display: 'flex', flexDirection: 'column',
            overflow: 'hidden',
            pointerEvents: 'all',
          }}>
            {/* Header */}
            <div style={{
              padding: '14px 16px', borderBottom: `1px solid ${colors.border}`,
              display: 'flex', alignItems: 'center', gap: '10px',
              backgroundColor: colors.bgApp,
            }}>
              <div style={{
                width: '34px', height: '34px', borderRadius: '50%',
                backgroundColor: `${colors.green}22`,
                display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
              }}>
                <Bot size={16} color={colors.green} />
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: '13px', fontWeight: 700, color: colors.textPrimary }}>Probar bot</div>
                <div style={{ fontSize: '11px', color: colors.textMuted }}>Modo prueba · no se guardan datos</div>
              </div>
              <button onClick={resetTest} title="Reiniciar conversación"
                style={{ background: 'none', border: 'none', cursor: 'pointer', color: colors.textMuted, padding: '4px', borderRadius: '6px' }}>
                <RotateCcw size={14} />
              </button>
              <button onClick={() => setTestOpen(false)}
                style={{ background: 'none', border: 'none', cursor: 'pointer', color: colors.textMuted, padding: '4px', borderRadius: '6px' }}>
                <X size={16} />
              </button>
            </div>

            {/* Mensajes */}
            <div ref={testChatRef} style={{
              flex: 1, overflowY: 'auto', padding: '16px',
              display: 'flex', flexDirection: 'column', gap: '10px',
            }}>
              {testMessages.length === 0 && (
                <div style={{ textAlign: 'center', color: colors.textMuted, fontSize: '12px', marginTop: '40px', lineHeight: 1.6 }}>
                  <div style={{ fontSize: '28px', marginBottom: '12px' }}>👋</div>
                  <div style={{ fontWeight: 600, color: colors.textSecondary, marginBottom: '6px' }}>Escribe como si fueras un cliente</div>
                  <div>Prueba cómo responde el bot con tu catálogo y configuración actual.</div>
                </div>
              )}
              {testMessages.map((m, i) => (
                <div key={i} style={{
                  display: 'flex',
                  justifyContent: m.role === 'user' ? 'flex-end' : 'flex-start',
                }}>
                  <div style={{
                    maxWidth: '82%',
                    padding: '9px 13px',
                    borderRadius: m.role === 'user' ? '14px 14px 2px 14px' : '14px 14px 14px 2px',
                    backgroundColor: m.role === 'user' ? colors.green : colors.bgApp,
                    color: m.role === 'user' ? '#fff' : colors.textPrimary,
                    fontSize: '13px', lineHeight: 1.5,
                    border: m.role === 'bot' ? `1px solid ${colors.border}` : 'none',
                    whiteSpace: 'pre-wrap', wordBreak: 'break-word',
                  }}>
                    {m.content}
                    {m.agentType && m.role === 'bot' && (
                      <div style={{ fontSize: '10px', color: m.role === 'user' ? 'rgba(255,255,255,0.6)' : colors.textMuted, marginTop: '4px' }}>
                        {m.agentType === 'sales' ? '🛒 ventas' : m.agentType === 'orders' ? '📦 pedidos' : m.agentType === 'error' ? '⚠️' : m.agentType}
                      </div>
                    )}
                  </div>
                </div>
              ))}
              {testLoading && (
                <div style={{ display: 'flex', justifyContent: 'flex-start' }}>
                  <div style={{
                    padding: '10px 14px', borderRadius: '14px 14px 14px 2px',
                    backgroundColor: colors.bgApp, border: `1px solid ${colors.border}`,
                    display: 'flex', gap: '5px', alignItems: 'center',
                  }}>
                    {[0, 0.3, 0.6].map((d, i) => (
                      <span key={i} style={{
                        width: '6px', height: '6px', borderRadius: '50%',
                        backgroundColor: colors.textMuted,
                        animation: `typing-dot 1.2s ease-in-out ${d}s infinite`,
                        display: 'inline-block',
                      }} />
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Input */}
            <div style={{
              padding: '12px 14px', borderTop: `1px solid ${colors.border}`,
              display: 'flex', gap: '8px', alignItems: 'flex-end',
            }}>
              <textarea
                value={testInput}
                onChange={e => setTestInput(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendTestMessage(); } }}
                placeholder="Escribe un mensaje..."
                disabled={testLoading || testState === 'test_complete'}
                rows={1}
                style={{
                  flex: 1, resize: 'none', padding: '9px 12px',
                  backgroundColor: colors.bgApp, border: `1px solid ${colors.borderStrong}`,
                  borderRadius: '10px', color: colors.textPrimary, fontSize: '13px',
                  outline: 'none', fontFamily: 'inherit', lineHeight: 1.4,
                  maxHeight: '80px', overflowY: 'auto',
                  opacity: (testLoading || testState === 'test_complete') ? 0.5 : 1,
                }}
              />
              <button
                onClick={sendTestMessage}
                disabled={testLoading || !testInput.trim() || testState === 'test_complete'}
                style={{
                  width: '36px', height: '36px', borderRadius: '50%', flexShrink: 0,
                  backgroundColor: (!testInput.trim() || testLoading || testState === 'test_complete') ? colors.borderStrong : colors.green,
                  border: 'none', cursor: 'pointer',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  transition: 'background-color 0.15s',
                }}
              >
                <Send size={14} color="white" />
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/* ══════════════════════════════════════════════
   TAB MI TIENDA
══════════════════════════════════════════════ */
function TiendaTab() {
  const { colors } = useTheme();
  const [loading,  setLoading]  = useState(true);
  const [saving,   setSaving]   = useState(false);
  const [error,    setError]    = useState('');
  const [success,  setSuccess]  = useState('');
  const [form, setForm] = useState({
    store_name:          '',
    store_logo:          '',
    store_color:         '#22c55e',
    store_announcement:  '',
    store_hero_title:    '',
    store_hero_subtitle: '',
    store_hero_tags:     '',   // CSV string para edición
    store_whatsapp_phone: '',
    store_free_shipping: '10000',
    admin_alert_phone:   '',
    campaign_recent_outreach_days: '7',
  });

  const card = ui.card(colors, { backgroundColor: colors.bgPanel, borderRadius: '14px', overflow: 'hidden', marginBottom: '16px', padding: undefined });
  const cardHeader = {
    padding: '14px 20px', borderBottom: `1px solid ${colors.border}`,
    display: 'flex', alignItems: 'center', gap: '10px',
  };
  const cardBody = { padding: '18px 20px', display: 'flex', flexDirection: 'column', gap: '14px' };
  const inp = {
    width: '100%', backgroundColor: colors.bgApp, border: `1px solid ${colors.borderStrong}`,
    borderRadius: '8px', padding: '9px 13px', color: colors.textPrimary, fontSize: '14px',
    outline: 'none', boxSizing: 'border-box',
  };
  const lbl = { fontSize: '12px', color: colors.textSecondary, marginBottom: '5px', display: 'block' };
  const hint = { fontSize: '11px', color: colors.textMuted, marginTop: '3px' };

  const set = (key) => (val) => setForm(f => ({ ...f, [key]: val }));

  useEffect(() => {
    api.get('/store-settings')
      .then(({ data }) => {
        const s = data.settings || {};
        // heroTags viene como JSON array, mostrar como CSV
        let tagsStr = '';
        try { tagsStr = JSON.parse(s.store_hero_tags || '[]').join(', '); } catch { tagsStr = s.store_hero_tags || ''; }
        setForm({
          store_name:          s.store_name          || '',
          store_logo:          s.store_logo          || '',
          store_color:         s.store_color         || '#22c55e',
          store_announcement:  s.store_announcement  || '',
          store_hero_title:    s.store_hero_title    || '',
          store_hero_subtitle: s.store_hero_subtitle || '',
          store_hero_tags:     tagsStr,
          store_whatsapp_phone: s.store_whatsapp_phone || '',
          store_free_shipping: s.store_free_shipping || '10000',
          admin_alert_phone:   s.admin_alert_phone   || '',
          campaign_recent_outreach_days: s.campaign_recent_outreach_days || '7',
        });
      })
      .catch(err => setError(err.response?.data?.error || 'Error cargando configuración'))
      .finally(() => setLoading(false));
  }, []);

  const save = async () => {
    setSaving(true); setError(''); setSuccess('');
    try {
      // Convertir tags CSV → JSON array
      const tagsArray = form.store_hero_tags
        .split(',').map(t => t.trim()).filter(Boolean);
      await api.put('/store-settings', {
        ...form,
        store_hero_tags: JSON.stringify(tagsArray),
        store_free_shipping: String(parseInt(form.store_free_shipping) || 0),
      });
      setSuccess('✅ Configuración guardada');
    } catch (err) {
      setError(err.response?.data?.error || 'Error guardando');
    } finally { setSaving(false); }
  };

  if (loading) return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '32px 0', color: colors.textSecondary, fontSize: 13 }}>
      <Loader size={15} style={{ animation: 'spin 1s linear infinite' }} /> Cargando configuración...
    </div>
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>

      {error   && <Alert type="error" msg={error}   colors={colors} />}
      {success && <Alert type="ok"    msg={success} colors={colors} />}

      {/* Identidad */}
      <div style={card}>
        <div style={cardHeader}>
          <Store size={16} color={colors.green} />
          <span style={{ color: colors.textPrimary, fontSize: '15px', fontWeight: 600 }}>Identidad de la tienda</span>
        </div>
        <div style={cardBody}>
          <div><label style={lbl}>Nombre de la tienda</label>
            <input style={inp} value={form.store_name} onChange={e => set('store_name')(e.target.value)} placeholder="Diezrios" />
          </div>
          <div><label style={lbl}>URL del logo (imagen)</label>
            <input style={inp} value={form.store_logo} onChange={e => set('store_logo')(e.target.value)} placeholder="https://..." />
            <p style={hint}>Sube la imagen a un hosting (ej: Cloudinary, R2) y pega la URL</p>
          </div>
          <div><label style={lbl}>Color principal</label>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <input type="color" value={form.store_color} onChange={e => set('store_color')(e.target.value)}
                style={{ width: 48, height: 38, borderRadius: 8, border: `1px solid ${colors.borderStrong}`, cursor: 'pointer', padding: 2, backgroundColor: colors.bgApp }} />
              <input style={{ ...inp, flex: 1 }} value={form.store_color} onChange={e => set('store_color')(e.target.value)} placeholder="#22c55e" />
            </div>
          </div>
        </div>
      </div>

      {/* Banner y hero */}
      <div style={card}>
        <div style={cardHeader}>
          <Sparkles size={16} color={colors.green} />
          <span style={{ color: colors.textPrimary, fontSize: '15px', fontWeight: 600 }}>Contenido de la portada</span>
        </div>
        <div style={cardBody}>
          <div><label style={lbl}>Texto del banner superior</label>
            <input style={inp} value={form.store_announcement} onChange={e => set('store_announcement')(e.target.value)} placeholder="🚚 Delivery gratis en compras sobre $10.000" />
          </div>
          <div><label style={lbl}>Título principal</label>
            <input style={inp} value={form.store_hero_title} onChange={e => set('store_hero_title')(e.target.value)} placeholder="Productos frescos directo al hogar" />
          </div>
          <div><label style={lbl}>Subtítulo</label>
            <input style={inp} value={form.store_hero_subtitle} onChange={e => set('store_hero_subtitle')(e.target.value)} placeholder="Sin intermediarios. Animales criados en libertad..." />
          </div>
          <div><label style={lbl}>Tags / etiquetas (separados por coma)</label>
            <input style={inp} value={form.store_hero_tags} onChange={e => set('store_hero_tags')(e.target.value)} placeholder="🥚 Huevos libres, 🫒 Aceitunas, 🧀 Quesos" />
            <p style={hint}>Aparecen como pills debajo del subtítulo</p>
          </div>
        </div>
      </div>

      {/* Entrega y contacto */}
      <div style={card}>
        <div style={cardHeader}>
          <Phone size={16} color={colors.green} />
          <span style={{ color: colors.textPrimary, fontSize: '15px', fontWeight: 600 }}>Entrega y contacto</span>
        </div>
        <div style={cardBody}>
          <div><label style={lbl}>Umbral envío gratis ($)</label>
            <input style={inp} type="number" min="0" value={form.store_free_shipping} onChange={e => set('store_free_shipping')(e.target.value)} placeholder="10000" />
            <p style={hint}>Pon 0 para desactivar el progreso de envío gratis</p>
          </div>
          <div><label style={lbl}>WhatsApp de contacto (botón flotante)</label>
            <input style={inp} value={form.store_whatsapp_phone} onChange={e => set('store_whatsapp_phone')(e.target.value)} placeholder="56912345678" />
            <p style={hint}>Si está vacío, el botón flotante no aparece</p>
          </div>
          <div><label style={lbl}>Teléfono admin (alertas de pedidos)</label>
            <input style={inp} value={form.admin_alert_phone} onChange={e => set('admin_alert_phone')(e.target.value)} placeholder="56912345678" />
            <p style={hint}>Recibe un mensaje de WhatsApp cada vez que entra un pedido</p>
          </div>
        </div>
      </div>

      {/* Mensajería comercial */}
      <div style={card}>
        <div style={cardHeader}>
          <Phone size={16} color={colors.green} />
          <span style={{ color: colors.textPrimary, fontSize: '15px', fontWeight: 600 }}>Mensajería comercial</span>
        </div>
        <div style={cardBody}>
          <div><label style={lbl}>Días de espera antes de volver a contactar</label>
            <input style={inp} type="number" min="1" max="30" value={form.campaign_recent_outreach_days} onChange={e => set('campaign_recent_outreach_days')(e.target.value)} />
            <p style={hint}>1 evita repetir una campaña el mismo día y permite volver a contactar desde el día siguiente.</p>
          </div>
        </div>
      </div>

      <SaveBtn loading={saving} onClick={save} label="Guardar configuración de tienda" colors={colors} />

      <div style={{ marginTop: 8, fontSize: 12, color: colors.textMuted, textAlign: 'center' }}>
        Los cambios se reflejan de inmediato en la tienda pública
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════
   TAB COBRANZA
   Mensaje de cobro para los pedidos entregados por transferencia
   que todavía no tienen comprobante.
══════════════════════════════════════════════ */

const PLACEHOLDERS = [
  { tag: '{nombre}',      desc: 'primer nombre del cliente' },
  { tag: '{pedido}',      desc: 'número del pedido y fecha de entrega' },
  { tag: '{fecha_entrega}', desc: 'fecha en que se entregó' },
  { tag: '{total}',       desc: 'monto a cobrar' },
  { tag: '{datos_banco}', desc: 'tus datos de transferencia' },
];

// Datos ficticios para la previsualización
const SAMPLE = { nombre: 'María', pedido: '#1042 (entregado el 24 de septiembre de 2026)', fecha_entrega: '24 de septiembre de 2026', total: '$40.000' };

const MODULOS_SECCIONES = [
  { key: 'stats',      title: 'Estadísticas',       desc: 'Panel de métricas y ventas.',            Icon: Zap },
  { key: 'orders',     title: 'Pedidos',             desc: 'Gestión de pedidos y cobros.',           Icon: ShoppingBag },
  { key: 'repartos',   title: 'Repartos',            desc: 'Rutas, despachos y app del repartidor.',  Icon: MapPin },
  { key: 'pagos',      title: 'Pagos',               desc: 'Comprobantes de transferencia.',          Icon: CreditCard },
  { key: 'clientes',   title: 'Clientes',            desc: 'Base de clientes y contactos.',           Icon: Phone },
  { key: 'mensajeria', title: 'Mensajería IA',      desc: 'Envíos masivos y re-enganche con IA.',   Icon: MessageCircle },
  { key: 'productos',  title: 'Mi Tienda',           desc: 'Catálogo y tienda pública.',            Icon: Store },
  { key: 'evaluacion', title: 'Evaluación del bot',  desc: 'Análisis y mejora del bot con IA.',      Icon: FlaskConical },
];
const MODULOS_FUNCIONES = [
  { key: 'cobranza', title: 'Cobranza automática', desc: 'Prepara y envía a aprobación el template de cobro por transferencia automáticamente. Al activarlo no tienes que crear templates a mano.', Icon: DollarSign },
  { key: 'edit_delivered_items', title: 'Editar productos entregados', desc: 'Permite corregir productos y monto real de un pedido al entregar (en Despachos y en la app del repartidor).', Icon: FileText },
];

function ModulosToggle({ on, colors }) {
  return (
    <div style={{
      width: '42px', height: '24px', borderRadius: '999px', flexShrink: 0,
      backgroundColor: on ? colors.green : colors.borderStrong,
      position: 'relative', transition: 'background-color 0.15s',
    }}>
      <span style={{
        position: 'absolute', top: '3px', left: on ? '21px' : '3px',
        width: '18px', height: '18px', borderRadius: '50%',
        backgroundColor: '#fff', transition: 'left 0.15s',
        boxShadow: '0 1px 2px rgba(0,0,0,0.3)',
      }} />
    </div>
  );
}

function ModulosCard({ mod, on, busy, onToggle, colors }) {
  const Icon = mod.Icon;
  return (
    <div
      onClick={() => !busy && onToggle(mod.key, !on)}
      style={{
        ...ui.card(colors, { backgroundColor: colors.bgCard }),
        display: 'flex', alignItems: 'flex-start', gap: '12px',
        cursor: busy ? 'default' : 'pointer', opacity: busy ? 0.6 : 1,
        minWidth: '260px', flex: '1 1 260px',
      }}>
      <div style={{
        width: '34px', height: '34px', borderRadius: '8px', flexShrink: 0,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        backgroundColor: on ? colors.green + '22' : colors.bgApp,
        color: on ? colors.green : colors.textMuted,
      }}>
        <Icon size={17} />
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ color: colors.textPrimary, fontWeight: 700, fontSize: '13px', marginBottom: '2px' }}>{mod.title}</div>
        <div style={{ color: colors.textSecondary, fontSize: '11px', lineHeight: 1.4 }}>{mod.desc}</div>
      </div>
      <ModulosToggle on={on} colors={colors} />
    </div>
  );
}

function ModulosTab() {
  const { colors } = useTheme();
  const [modules, setModules] = useState({});
  const [loading, setLoading] = useState(true);
  const [error,   setError]   = useState('');
  const [busyKey, setBusyKey] = useState(null);

  useEffect(() => {
    (async () => {
      try {
        const res = await api.get('/settings/modules');
        setModules({ ...(res.data?.defaults || {}), ...(res.data?.modules || {}) });
      } catch (err) {
        setError(err.response?.data?.error || 'No se pudieron cargar los módulos');
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  const toggle = async (key, val) => {
    setError('');
    const prev = modules;
    setModules(m => ({ ...m, [key]: val }));
    setBusyKey(key);
    try {
      const res = await api.put('/settings/modules', { modules: { [key]: val } });
      if (res.data?.modules) setModules(m => ({ ...m, ...res.data.modules }));
      window.dispatchEvent(new Event('commercial-changed'));
    } catch (err) {
      setModules(prev);
      setError(err.response?.data?.error || 'No se pudo guardar el cambio');
    } finally {
      setBusyKey(null);
    }
  };

  const card = ui.card(colors, { backgroundColor: colors.bgPanel });

  if (loading) {
    return (
      <div style={{ ...card, padding: '40px', textAlign: 'center', color: colors.textMuted }}>
        <Loader size={16} style={{ animation: 'spin 1s linear infinite' }} />
      </div>
    );
  }

  const group = (title, list) => (
    <div>
      <div style={{ ...ui.sectionTitle(colors), marginBottom: '10px' }}>{title}</div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px' }}>
        {list.map(mod => (
          <ModulosCard
            key={mod.key}
            mod={mod}
            on={!!modules[mod.key]}
            busy={busyKey === mod.key}
            onToggle={toggle}
            colors={colors}
          />
        ))}
      </div>
    </div>
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      <div>
        <h2 style={{ color: colors.textPrimary, fontSize: '17px', fontWeight: 700, margin: '0 0 4px' }}>Módulos</h2>
        <p style={{ color: colors.textSecondary, fontSize: '13px', margin: 0 }}>Configura las funciones de tus módulos contratados. Para ampliar tu acceso, visita Mis soluciones.</p>
      </div>
      {error && <Alert type="error" msg={error} colors={colors} />}
      {group('Secciones', MODULOS_SECCIONES)}
      {group('Funciones', MODULOS_FUNCIONES)}
    </div>
  );
}

function TransferDetailsTab() {
  const { colors } = useTheme();
  const [details, setDetails] = useState(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState(null);

  useEffect(() => {
    const controller = new AbortController();
    api.get('/settings/transfer-details', { signal: controller.signal })
      .then(({ data }) => setDetails(data.details))
      .catch(() => {
        if (!controller.signal.aborted) {
          setFeedback({ type: 'error', message: 'No se pudieron cargar los datos de transferencia.' });
        }
      });
    return () => controller.abort();
  }, []);

  async function save() {
    setSaving(true);
    setFeedback(null);
    try {
      const { data } = await api.put('/settings/transfer-details', { details });
      setDetails(data.details);
      setFeedback({ type: 'success', message: 'Datos de transferencia guardados.' });
    } catch (err) {
      setFeedback({ type: 'error', message: err.response?.data?.error || 'No se pudieron guardar los datos.' });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div style={{ display: 'grid', gap: '12px' }}>
      <label htmlFor="transfer-details" style={{ color: colors.textPrimary, fontWeight: 600 }}>Datos de transferencia</label>
      <p style={{ color: colors.textSecondary, fontSize: '13px', margin: 0 }}>
        Diva, el chat y los cobros usan estos datos para indicar dónde transferir.
      </p>
      {feedback && <Alert type={feedback.type} msg={feedback.message} colors={colors} />}
      {details !== null && (
        <>
          <textarea id="transfer-details" rows={7} maxLength={2000} value={details} disabled={saving}
            onChange={e => { setDetails(e.target.value); setFeedback(null); }}
            placeholder="Titular, RUT, banco, tipo y número de cuenta, correo"
            style={{ padding: '10px 14px', resize: 'vertical', lineHeight: 1.5, color: colors.textPrimary, backgroundColor: colors.bgApp, border: `1px solid ${colors.borderStrong}`, borderRadius: '8px' }}
          />
          <SaveBtn loading={saving} onClick={save} label="Guardar datos de transferencia" colors={colors} />
        </>
      )}
    </div>
  );
}

function CobranzaTab({ onOpenTemplates, onOpenTransferDetails }) {
  const { colors } = useTheme();
  const [loading,     setLoading]     = useState(true);
  const [saving,      setSaving]      = useState(false);
  const [error,       setError]       = useState('');
  const [success,     setSuccess]     = useState('');
  const [template,    setTemplate]    = useState('');
  const [bankDetails, setBankDetails] = useState('');
  const [autoSend,    setAutoSend]    = useState(false);
  const [waTemplate,  setWaTemplate]  = useState('');
  const [tplStatus,   setTplStatus]   = useState(null);   // PENDING | APPROVED | REJECTED | MISSING | null
  const [tplReason,   setTplReason]   = useState(null);
  const [tplBusy,     setTplBusy]     = useState(false);
  const [defaultTpl,  setDefaultTpl]  = useState('');
  const templateRef = useRef(null);

  useEffect(() => {
    (async () => {
      try {
        const res = await api.get('/settings/charge-settings');
        const s = res.data?.settings || {};
        setTemplate(s.template || '');
        setBankDetails(s.bankDetails || '');
        setAutoSend(!!s.autoSendOnTransfer);
        setWaTemplate(s.waTemplate || '');
        setTplStatus(s.waTemplateStatus || null);
        setTplReason(s.waTemplateReason || null);
        setDefaultTpl(res.data?.defaultTemplate || '');
        // Si está pendiente, preguntarle a Meta si ya lo aprobó
        if (s.waTemplate && s.waTemplateStatus !== 'APPROVED') {
          api.get('/settings/charge-settings/template-status')
            .then(r => { if (r.data?.status) { setTplStatus(r.data.status); setTplReason(r.data.reason || null); } })
            .catch(() => {});
        }
      } catch (err) {
        setError(err.response?.data?.error || 'No se pudo cargar la configuración de cobranza');
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  const submitTemplate = async (resubmit = false) => {
    setTplBusy(true); setError(''); setSuccess('');
    try {
      const r = await api.post('/settings/charge-settings/template', { resubmit });
      setWaTemplate(r.data.name); setTplStatus(r.data.status); setTplReason(r.data.reason || null);
      setSuccess(r.data.status === 'APPROVED'
        ? `Template "${r.data.name}" ya está aprobado en Meta.`
        : `Template "${r.data.name}" enviado a aprobación de Meta. Suele tardar minutos u horas.`);
    } catch (err) {
      setError(err.response?.data?.error || 'No se pudo enviar el template a Meta');
    } finally { setTplBusy(false); }
  };

  const refreshTemplateStatus = async () => {
    setTplBusy(true); setError('');
    try {
      const r = await api.get('/settings/charge-settings/template-status');
      setTplStatus(r.data.status); setTplReason(r.data.reason || null);
    } catch (err) {
      setError(err.response?.data?.error || 'No se pudo consultar el estado en Meta');
    } finally { setTplBusy(false); }
  };

  const save = async () => {
    setSaving(true);
    setError('');
    setSuccess('');
    try {
      const res = await api.post('/settings/charge-settings', {
        template,
        autoSendOnTransfer: autoSend,
      });
      const st = res.data?.settings || {};
      setWaTemplate(st.waTemplate || '');
      setTplStatus(st.waTemplateStatus || null);
      setTplReason(st.waTemplateReason || null);
      const sub = res.data?.templateSubmission;
      if (sub?.ok) setSuccess(`Configuración guardada. Template "${sub.name}" enviado a aprobación de Meta.`);
      else if (sub && !sub.ok) setError(`Guardado, pero no se pudo enviar el template a Meta: ${sub.error}`);
      else setSuccess('Configuración de cobranza guardada');
      setTimeout(() => setSuccess(''), 3000);
    } catch (err) {
      setError(err.response?.data?.error || 'Error guardando');
    } finally {
      setSaving(false);
    }
  };

  /** Inserta un placeholder donde está el cursor del textarea. */
  const insertPlaceholder = (tag) => {
    const el = templateRef.current;
    if (!el) { setTemplate(t => t + tag); return; }
    const start = el.selectionStart ?? template.length;
    const end   = el.selectionEnd   ?? template.length;
    setTemplate(template.slice(0, start) + tag + template.slice(end));
    // Dejar el cursor justo después del placeholder insertado
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + tag.length, start + tag.length);
    });
  };

  // Previsualización con los mismos reemplazos que hace el backend
  const preview = (() => {
    let msg = (template || '')
      .replace(/\{nombre\}/g,      SAMPLE.nombre)
      .replace(/\{pedido\}/g,      SAMPLE.pedido)
      .replace(/\{fecha_entrega\}/g, SAMPLE.fecha_entrega)
      .replace(/\{total\}/g,       SAMPLE.total)
      .replace(/\{datos_banco\}/g, bankDetails || '(sin datos bancarios configurados)');
    if (bankDetails && !/\{datos_banco\}/.test(template || '')) msg += `\n\n${bankDetails}`;
    return msg.trim();
  })();

  const card = ui.card(colors, { backgroundColor: colors.bgPanel, overflow: 'hidden', padding: undefined });
  const inp = {
    width: '100%', backgroundColor: colors.bgApp, border: `1px solid ${colors.borderStrong}`,
    borderRadius: '8px', padding: '10px 14px', color: colors.textPrimary, fontSize: '14px',
    outline: 'none', boxSizing: 'border-box', fontFamily: 'inherit',
  };
  const labelStyle = { fontSize: '12px', color: colors.textSecondary, marginBottom: '5px', display: 'block' };
  const hintStyle  = { fontSize: '11px', color: colors.textMuted, margin: '4px 0 0' };

  if (loading) {
    return (
      <div style={{ ...card, padding: '40px', textAlign: 'center', color: colors.textMuted }}>
        <Loader size={16} style={{ animation: 'spin 1s linear infinite' }} />
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>

      {error   && <Alert type="error"   msg={error}   colors={colors} />}
      {success && <Alert type="success" msg={success} colors={colors} />}

      <div style={card}>
        <div style={{ padding: '14px 20px', borderBottom: `1px solid ${colors.border}`, display: 'flex', alignItems: 'center', gap: '8px' }}>
          <DollarSign size={15} color={colors.green} />
          <span style={{ color: colors.textPrimary, fontSize: '14px', fontWeight: 600 }}>Cobranza por transferencia</span>
        </div>

        <div style={{ padding: '20px', display: 'flex', flexDirection: 'column', gap: '18px' }}>

          <p style={{ fontSize: '12px', color: colors.textSecondary, margin: 0, lineHeight: 1.6 }}>
            Cuando el repartidor marca un pedido como pagado por transferencia, queda en el tab{' '}
            <strong style={{ color: colors.textPrimary }}>💸 Por cobrar</strong> de Pedidos hasta que llegue
            el comprobante. Acá defines el mensaje que se le envía al cliente.
          </p>

          {/* Envío automático */}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', backgroundColor: colors.bgApp, borderRadius: '10px', padding: '14px 16px' }}>
            <div style={{ paddingRight: '14px' }}>
              <div style={{ color: colors.textPrimary, fontSize: '14px', fontWeight: 600 }}>Enviar el cobro automáticamente</div>
              <div style={{ color: colors.textSecondary, fontSize: '12px', marginTop: '2px', lineHeight: 1.5 }}>
                {autoSend
                  ? 'El mensaje sale solo, en el momento en que el repartidor marca transferencia. Nadie lo revisa antes.'
                  : 'Apagado: los cobros se envían a mano desde el tab Por cobrar, con selección múltiple.'}
              </div>
            </div>
            <button onClick={() => setAutoSend(v => !v)}
              style={{ width: '44px', height: '24px', borderRadius: '12px', border: 'none', cursor: 'pointer',
                backgroundColor: autoSend ? colors.green : colors.borderStrong,
                position: 'relative', transition: 'background-color 0.2s', flexShrink: 0 }}>
              <span style={{ position: 'absolute', top: '2px', left: autoSend ? '22px' : '2px',
                width: '20px', height: '20px', borderRadius: '50%', backgroundColor: 'white', transition: 'left 0.2s' }} />
            </button>
          </div>

          {autoSend && (
            <div style={{ fontSize: '12px', color: colors.amber, backgroundColor: '#2a1f08', border: '1px solid #78350f', borderRadius: '8px', padding: '10px 14px', lineHeight: 1.5 }}>
              Con el envío automático activado, revisa bien el texto: sale tal cual, sin que nadie lo lea antes.
              Igual se respeta la espera de 6 horas entre dos cobros al mismo pedido.
            </div>
          )}

          {/* Template del mensaje */}
          <div>
            <label style={labelStyle}>Mensaje de cobro</label>
            <textarea
              ref={templateRef}
              value={template}
              onChange={e => setTemplate(e.target.value)}
              rows={6}
              placeholder="Hola {nombre}, nos quedó pendiente el comprobante de tu pedido {pedido} por {total}..."
              style={{ ...inp, resize: 'vertical', lineHeight: 1.5 }}
            />
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', marginTop: '8px', alignItems: 'center' }}>
              <span style={{ fontSize: '11px', color: colors.textMuted }}>Insertar:</span>
              {PLACEHOLDERS.map(p => (
                <button key={p.tag} onClick={() => insertPlaceholder(p.tag)} title={p.desc}
                  style={{ fontSize: '11px', fontFamily: 'monospace', padding: '3px 8px', borderRadius: '5px',
                    border: `1px solid ${colors.borderStrong}`, backgroundColor: colors.bgApp,
                    color: colors.tealSoft, cursor: 'pointer' }}>
                  {p.tag}
                </button>
              ))}
              {defaultTpl && template !== defaultTpl && (
                <button onClick={() => setTemplate(defaultTpl)}
                  style={{ fontSize: '11px', padding: '3px 8px', borderRadius: '5px', border: 'none',
                    background: 'none', color: colors.textMuted, cursor: 'pointer', marginLeft: 'auto',
                    display: 'flex', alignItems: 'center', gap: '4px' }}>
                  <RotateCcw size={10} /> Texto por defecto
                </button>
              )}
            </div>
          </div>

          <div>
            <button type="button" onClick={onOpenTransferDetails} style={{ color: colors.tealSoft, background: 'none', border: 0, padding: 0, cursor: 'pointer' }}>
              Editar datos de transferencia
            </button>
            <p style={hintStyle}>
              Los datos se insertan en <code>{'{datos_banco}'}</code> o al final del mensaje.
            </p>
          </div>

          {/* Template de Meta — respaldo fuera de la ventana de 24 h (lo crea el CRM) */}
          <div>
            <label style={labelStyle}>Cobro fuera de 24 h (template aprobado por Meta)</label>
            <p style={hintStyle}>
              Si el cliente lleva más de 24 h sin escribir, WhatsApp bloquea el mensaje de arriba. Para ese caso el CRM
              usa un template de categoría <b>Utilidad</b> (el más barato) que Meta tiene que aprobar una vez.
              Al activar el envío automático se manda solo; también puedes enviarlo desde aquí.
            </p>
            {(() => {
              const STATUS = {
                APPROVED: { label: '✅ Aprobado por Meta — operativo', color: colors.green,  bg: '#0f2a1a' },
                PENDING:  { label: '⏳ Pendiente de aprobación en Meta', color: colors.amber, bg: '#2a1f08' },
                REJECTED: { label: '❌ Rechazado por Meta',                color: colors.dangerSoft, bg: '#3a1515' },
                MISSING:  { label: '⚠️ No existe en Meta',                color: colors.dangerSoft, bg: '#3a1515' },
              };
              const st = waTemplate ? (STATUS[tplStatus] || STATUS.PENDING) : null;
              return (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '6px' }}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' }}>
                    <span style={{ fontSize: '12px', color: colors.textSecondary }}>La selección automática ahora se administra en un solo lugar.</span>
                    <button onClick={onOpenTemplates}
                      style={{ fontSize: '11px', padding: '5px 10px', borderRadius: '6px', border: `1px solid ${colors.borderStrong}`, backgroundColor: colors.bgApp, color: colors.greenLight, cursor: 'pointer', fontWeight: 700 }}>
                      Ir a Templates → Automatizaciones
                    </button>
                  </div>
                  {st ? (
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px', padding: '10px 12px', borderRadius: '8px', backgroundColor: st.bg, border: `1px solid ${st.color}44` }}>
                      <span style={{ fontFamily: 'monospace', fontSize: '12px', color: colors.textPrimary }}>{waTemplate}</span>
                      <span style={{ fontSize: '12px', fontWeight: 600, color: st.color }}>{st.label}</span>
                      {tplReason && <span style={{ fontSize: '11px', color: colors.textMuted, width: '100%' }}>Motivo: {tplReason}</span>}
                      <div style={{ marginLeft: 'auto', display: 'flex', gap: '6px' }}>
                        <button onClick={refreshTemplateStatus} disabled={tplBusy}
                          style={{ fontSize: '11px', padding: '4px 9px', borderRadius: '6px', border: `1px solid ${colors.borderStrong}`, backgroundColor: colors.bgApp, color: colors.textSecondary, cursor: 'pointer' }}>
                          {tplBusy ? '…' : '🔄 Actualizar estado'}
                        </button>
                        {(tplStatus === 'REJECTED' || tplStatus === 'MISSING') && (
                          <button onClick={() => submitTemplate(true)} disabled={tplBusy}
                            style={{ fontSize: '11px', padding: '4px 9px', borderRadius: '6px', border: 'none', backgroundColor: colors.green, color: '#fff', cursor: 'pointer', fontWeight: 600 }}>
                            📤 Volver a enviar
                          </button>
                        )}
                      </div>
                    </div>
                  ) : (
                    <button onClick={() => submitTemplate(false)} disabled={tplBusy}
                      style={{ alignSelf: 'flex-start', fontSize: '12px', padding: '8px 14px', borderRadius: '8px', border: 'none', backgroundColor: colors.green, color: '#fff', cursor: 'pointer', fontWeight: 600 }}>
                      {tplBusy ? 'Enviando a Meta…' : '📤 Crear template y enviar a aprobación'}
                    </button>
                  )}
                  <div style={{ backgroundColor: colors.bgApp, border: `1px solid ${colors.borderStrong}`, borderRadius: '8px',
                    padding: '10px 12px', fontSize: '12px', fontFamily: 'monospace', whiteSpace: 'pre-wrap', lineHeight: 1.5, color: colors.textMuted }}>
{`Hola {{1}}, te entregamos tu pedido {{2}} por {{3}} y quedó pendiente el comprobante de la transferencia. Datos: {{4}}. Cuando lo tengas, mándalo por este chat y listo. ¡Gracias!`}
                  </div>
                  <p style={hintStyle}>
                    {'{{1}}'} nombre · {'{{2}}'} pedido · {'{{3}}'} total · {'{{4}}'} tus datos de transferencia en una línea. Texto fijo: es lo que Meta aprueba.
                  </p>
                </div>
              );
            })()}
          </div>

          {/* Previsualización */}
          <div>
            <label style={labelStyle}>Así le llega al cliente</label>
            <div style={{ backgroundColor: '#075e54', color: '#fff', borderRadius: '10px', padding: '12px 14px',
              fontSize: '13px', lineHeight: 1.5, whiteSpace: 'pre-wrap', minHeight: '40px' }}>
              {preview || <span style={{ opacity: 0.6 }}>(mensaje vacío)</span>}
            </div>
            <p style={hintStyle}>
              Ejemplo con datos ficticios: {SAMPLE.nombre}, pedido {SAMPLE.pedido}, {SAMPLE.total}.
            </p>
          </div>

          <SaveBtn loading={saving} onClick={save} colors={colors} />
        </div>
      </div>

      <div style={{ fontSize: '11px', color: colors.textMuted, textAlign: 'center', lineHeight: 1.6 }}>
        Si el cliente no escribe hace más de 24 horas, WhatsApp no permite mensajes de texto libre.
        Esos cobros no se envían y quedan marcados en el tab Por cobrar para mandarlos con un template aprobado.
      </div>
    </div>
  );
}

/* ══════════════════════════════════════════════
   PANEL PRINCIPAL
══════════════════════════════════════════════ */
export default function SettingsPanel({ successMessage, onClearMessage }) {
  const { colors } = useTheme();
  const [activeTab, setActiveTab] = useState('shopify');

  useEffect(() => {
    if (successMessage) onClearMessage?.();
  }, [successMessage]);

  return (
    <div style={{ flex: 1, backgroundColor: colors.bgApp, overflowY: 'auto', padding: '28px 32px' }}>
      <div style={{ maxWidth: '640px', margin: '0 auto' }}>

        {/* Título */}
        <div style={{ marginBottom: '24px' }}>
          <h1 style={{ color: colors.textPrimary, fontSize: '20px', fontWeight: 700, margin: 0 }}>⚙️ Ajustes</h1>
          <p style={{ color: colors.textSecondary, fontSize: '13px', marginTop: '4px' }}>Configura las conexiones y el comportamiento del CRM</p>
        </div>

        {/* Tabs */}
        <div style={{ display: 'flex', backgroundColor: colors.bgApp, borderRadius: '10px', padding: '4px', marginBottom: '24px', gap: '2px', flexWrap: 'wrap' }}>
          {TABS.map(t => (
            <button key={t.key} onClick={() => setActiveTab(t.key)}
              style={{
                flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '7px',
                padding: '9px', borderRadius: '8px', border: 'none', cursor: 'pointer',
                backgroundColor: activeTab === t.key ? colors.bgPanel : 'transparent',
                color: activeTab === t.key ? colors.textPrimary : colors.textSecondary,
                fontSize: '13px', fontWeight: activeTab === t.key ? 600 : 400,
                transition: 'all 0.15s',
              }}>
              <t.icon size={14} />
              {t.label}
            </button>
          ))}
        </div>

        {/* Contenido del tab */}
        {activeTab === 'shopify'   && <ShopifyTab />}
        {activeTab === 'whatsapp'  && <WhatsAppTab />}
        {activeTab === 'ia'        && <IATab onSwitchTab={setActiveTab} />}
        {activeTab === 'templates' && (
          <div style={{ padding: '20px 24px' }}>
            <div style={{ marginBottom: '16px' }}>
              <h2 style={{ color: colors.textPrimary, fontSize: '17px', fontWeight: 700, margin: '0 0 4px' }}>
                WhatsApp Templates
              </h2>
              <p style={{ color: colors.textSecondary, fontSize: '12px', margin: 0 }}>
                Crea y gestiona templates pre-aprobados por Meta. Son la única forma de contactar clientes cuya ventana de 24h ha expirado.
              </p>
            </div>
            <TemplateManager />
          </div>
        )}
        {activeTab === 'transferencia' && <TransferDetailsTab />}
        {activeTab === 'cobranza'  && <CobranzaTab onOpenTemplates={() => setActiveTab('templates')} onOpenTransferDetails={() => setActiveTab('transferencia')} />}
        {activeTab === 'modulos'   && <ModulosTab />}
      </div>

      <style>{`@keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }`}</style>
    </div>
  );
}
