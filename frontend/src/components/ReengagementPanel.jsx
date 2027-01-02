import './CampaignOfferFields.css';
import './ReengagementCampaign.css';
import { AUDIENCE_SEGMENTS, parseOrderCountRange, matchesAudienceSegment, audienceSegmentLabel } from '../utils/audience-segments.mjs';
import CampaignProductFilter from './CampaignProductFilter.jsx';
import PendingCampaignEditor from './PendingCampaignEditor.jsx';
import JourneyDetails from './JourneyDetails.jsx';
import WeeklyCampaignCoverage from './WeeklyCampaignCoverage.jsx';
import ConversationReviewPanel from './ConversationReviewPanel.jsx';
import { useState, useEffect, useCallback, useId, useRef } from 'react';
import {
  UserCheck, RefreshCw, Sparkles, Send, Clock,
  ShoppingBag, TrendingUp,
  CheckSquare, Square, AlertCircle, Loader, Brain, Zap,
  FileText, Download, MoreVertical, X, Check, History, Plus, Tag, Trash2,
} from 'lucide-react';

import { api, reengagementAPI } from '../utils/api.js';
import { evolutionInstruction, recommendedEvolutionInstruction, EVOLUTION_INSTRUCTIONS } from '../utils/evolution-instructions.mjs';
import { useTheme } from '../theme.js';
import { matchesLeadDateRange, matchesPurchaseAge, selectedAudience, purchaseAgeLabel, limitToMostRecent } from '../utils/broadcast-audience.mjs';
import { summarizeDraftAudience, reviewFingerprint, editReviewedEntry, canApproveDrafts, draftReady, approvableDraftIndices, offerReady, offerKey, offersList, offersSnapshot, setEntryOffers, setEntryOfferChecks, applyOfferToAll, excludedOfferProductIds, offersConflict, MAX_OFFERS_PER_RECIPIENT, OFFER_FIELD_LABELS, offerCatalog, offerProductsForAudience, groupedEggOffers, offerProductIds, isDiscountOffer, isOrderDiscount, offerExpiryInput, restoreDraftEntries, validateDraftBatch } from '../utils/broadcast-drafts.mjs';
import { crmOrderLabel } from '../utils/order-reference.js';
import { frequencyBroadcastContacts, initialEvolutionMethod, frequencyDraftRequest, FREQUENCY_FOLLOWUP_INSTRUCTION, purchaseProductLabel, selectableFrequencyCustomers } from '../utils/purchase-frequency.mjs';
import { fromChileInput, formatChile, toChileInput } from '../utils/social-schedule.mjs';

const campaignAmount = new Intl.NumberFormat('es-CL', { style: 'currency', currency: 'CLP' });
const formatCampaignAmount = value => campaignAmount.format(Number(value || 0));

function DraftAudienceSummary({ prepared, excluded = [] }) {
  const summary = summarizeDraftAudience(prepared, excluded);
  return <div role="status" aria-label="Resumen de destinatarios" style={{ margin: '8px 0', fontSize: 12 }}>
    <strong>{summary.total} seleccionados → {summary.prepared} borradores listos para revisar → {summary.excluded} excluidos</strong>
    {summary.reasons.map(reason => <div key={reason.key}>{reason.count} · {reason.label}</div>)}
    <div style={{ marginTop: 4 }}>Al enviar se vuelven a comprobar duplicados, secuencias activas y vigencia de ofertas.</div>
  </div>;
}

function consolidateVisibleCandidates(rows = []) {
  const grouped = new Map();
  for (const candidate of rows) {
    const email = String(candidate.email || '').trim().toLowerCase();
    const key = email && email.includes('@') ? `email:${email}` : `phone:${String(candidate.phone || '').replace(/\D/g, '')}`;
    const current = grouped.get(key);
    if (!current) {
      grouped.set(key, { ...candidate, recentOrders: [...(candidate.recentOrders || [])] });
      continue;
    }
    const newer = String(candidate.lastOrderDate || '') > String(current.lastOrderDate || '');
    const totalOrders = Number(current.totalOrders || 0) + Number(candidate.totalOrders || 0);
    const totalSpent = Number(current.totalSpent || 0) + Number(candidate.totalSpent || 0);
    grouped.set(key, {
      ...current,
      ...(newer ? candidate : {}),
      phone: newer ? candidate.phone : current.phone,
      name: String(candidate.name || '').length > String(current.name || '').length ? candidate.name : current.name,
      email: current.email || candidate.email,
      totalOrders,
      totalSpent,
      avgOrderVal: totalOrders ? Math.round(totalSpent / totalOrders) : 0,
      recentOrders: [...(current.recentOrders || []), ...(candidate.recentOrders || [])]
        .sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))).slice(0, 5),
    });
  }
  return [...grouped.values()];
}

async function consolidateWithShopifyProfiles(rows = []) {
  let enriched = rows;
  try {
    const response = await api.get('/clientes/all', { timeout: 15000 });
    const emailByPhone = new Map((response.data?.customers || []).map(customer => [
      String(customer.phone || '').replace(/\D/g, ''),
      String(customer.email || '').trim().toLowerCase(),
    ]));
    enriched = rows.map(candidate => ({
      ...candidate,
      email: candidate.email || emailByPhone.get(String(candidate.phone || '').replace(/\D/g, '')) || null,
    }));
  } catch (_) {
    // El filtro sigue operativo si Shopify no responde; la API de campañas
    // ya realiza la misma consolidación en el servidor.
  }
  return consolidateVisibleCandidates(enriched);
}
import * as ui from '../ui.js';
import {
  buildBodyTemplateComponent,
  getBodyComponent,
  getTemplateVariables,
  renderTemplate,
} from '../utils/template-renderer.js';

const CUSTOMER_IDENTITY_VERSION = 3;

function Tooltip({ text, children, position = 'top' }) {
  const { colors } = useTheme();
  const [show, setShow] = useState(false);
  const ref = useRef(null);

  const tipStyle = {
    position: 'absolute',
    backgroundColor: colors.bgHover,
    color: colors.textPrimary,
    fontSize: '11.5px',
    lineHeight: 1.5,
    padding: '7px 11px',
    borderRadius: '7px',
    border: `1px solid ${colors.border}`,
    boxShadow: '0 4px 14px rgba(0,0,0,0.4)',
    zIndex: 9999,
    pointerEvents: 'none',
    whiteSpace: 'normal',
    maxWidth: '200px',
    textAlign: 'center',
    ...(position === 'top'    && { bottom: 'calc(100% + 6px)', left: '50%', transform: 'translateX(-50%)' }),
    ...(position === 'bottom' && { top:    'calc(100% + 6px)', left: '50%', transform: 'translateX(-50%)' }),
    ...(position === 'left'   && { right:  'calc(100% + 6px)', top: '50%',  transform: 'translateY(-50%)' }),
    ...(position === 'right'  && { left:   'calc(100% + 6px)', top: '50%',  transform: 'translateY(-50%)' }),
  };

  return (
    <span ref={ref} style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', cursor: 'default' }}
      onMouseEnter={() => setShow(true)}
      onMouseLeave={() => setShow(false)}>
      {children}
      {show && <span style={tipStyle}>{text}</span>}
    </span>
  );
}

// Ventanas de tiempo — generadas en función del theme
const getWINDOWS = (colors) => [
  { key: 'hoy',    label: 'Hoy / Mañana', color: colors.greenLight,    bg: colors.greenTint,     desc: 'Predicción: comprarían en las próximas 24-48h' },
  { key: 'semana', label: 'Esta semana',  color: colors.green,         bg: colors.greenTint,     desc: 'Predicción: comprarían en los próximos 7 días' },
  { key: 'mes',    label: 'Este mes',     color: colors.yellow,        bg: `${colors.yellow}22`, desc: 'Predicción: comprarían en los próximos 30 días' },
  { key: 'lejano', label: '1-6 meses',    color: colors.textSecondary, bg: colors.bgSub,         desc: 'Predicción: comprarían en los próximos 31-180 días' },
];

const confColor = (conf, colors) =>
  conf >= 80 ? colors.greenLight : conf >= 60 ? colors.green : conf >= 40 ? colors.yellow : colors.textSecondary;

function CampaignPacingFields({ pacing, setPacing, manualReplies, setManualReplies, disabled, manualDisabled = disabled, colors }) {
  return <>
    <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginBottom: 8 }}>
      {[
        ['intervalSeconds', 'Espera máxima entre mensajes (segundos)', 1, 86400],
        ['batchSize', 'Máximo de mensajes por lote', 1, 5000],
        ['batchPauseSeconds', 'Espera máxima entre lotes (segundos)', 0, 86400],
      ].map(([key, label, min, max]) => <label key={key} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        {label}
        <input type="number" min={min} max={max} step="1" required value={pacing[key]} disabled={disabled}
          onChange={event => setPacing(current => ({ ...current, [key]: event.target.value === '' ? '' : Number(event.target.value) }))}
          style={{ width: 150, padding: 8, background: colors.bgCard, color: colors.textPrimary, border: `1px solid ${colors.border}`, borderRadius: 6 }} />
      </label>)}
    </div>
    <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
      <input type="checkbox" checked={manualReplies} disabled={manualDisabled}
        onChange={event => setManualReplies(event.target.checked)} />
      Dejar los chats en modo manual antes de enviar
    </label>
  </>;
}

function ActiveCampaignPacing({ campaign, colors, onSaved }) {
  const [editing, setEditing] = useState(false);
  const [pacing, setPacing] = useState(null);
  const [manualReplies, setManualReplies] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  function openEditor() {
    const settings = campaign.pacing_settings || {};
    setPacing({
      intervalSeconds: settings.intervalSeconds ?? 60,
      batchSize: settings.batchSize ?? 10,
      batchPauseSeconds: settings.batchPauseSeconds ?? 300,
    });
    setManualReplies(settings.manualReplies === true);
    setError('');
    setEditing(true);
  }

  async function save(event) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      const { data } = await api.patch(`/reengagement/campaigns/${campaign.id}/pacing`, { ...pacing, manualReplies });
      onSaved(data.pacing);
      setEditing(false);
    } catch (err) {
      setError(err.response?.data?.error || 'No se pudo guardar el ritmo de envío.');
    } finally { setSaving(false); }
  }

  if (!editing) {
    return <button type="button" style={{ marginLeft: 12 }} onClick={openEditor}>Editar ritmo de envío</button>;
  }

  return (
    <form onSubmit={save} style={{ marginTop: 12 }}>
      <CampaignPacingFields pacing={pacing} setPacing={setPacing} manualReplies={manualReplies}
        setManualReplies={setManualReplies} disabled={saving} colors={colors} />
      <p style={{ margin: '6px 0 8px', color: colors.textMuted }}>
        El servidor completará la espera ya programada. A partir de ahí usará estos valores para los envíos pendientes.
      </p>
      {error && <div role="alert" style={{ marginBottom: 8, color: colors.red }}>{error}</div>}
      <button type="submit" disabled={saving}>{saving ? 'Guardando…' : 'Guardar cambios'}</button>
      <button type="button" disabled={saving} style={{ marginLeft: 8 }} onClick={() => setEditing(false)}>Cancelar</button>
    </form>
  );
}

export default function ReengagementPanel({ filterPhone = null, onClearFilter = null, testPhone = null, onNavigateToSettings = null }) {
  const { colors } = useTheme();
  const WINDOWS = getWINDOWS(colors);
  const [mainTab, setMainTab] = useState('masivo'); // 'ia' | 'masivo'

  const [candidates, setCandidates]   = useState([]);
  const [loading, setLoading]         = useState(true);
  const [loadingStep, setLoadingStep] = useState('');
  const [error, setError]             = useState(null);
  const [fromCache, setFromCache]     = useState(false);
  const [cacheDate, setCacheDate]     = useState(null);
  const [cacheSource, setCacheSource] = useState(null);
  const [calibration, setCalibration] = useState(null);
  const [calibrating, setCalibrating] = useState(false);
  const [activeWindow, setActiveWindow] = useState('hoy');
  const [selected, setSelected]       = useState(new Set());
  const [sending, setSending]         = useState(new Set());
  const [sendingBulk, setSendingBulk] = useState(false);
  const [toast, setToast]             = useState(null);
  const [minConf, setMinConf]         = useState(50);
  const [testMode, setTestMode]       = useState(false);
  const [menuOpen, setMenuOpen]       = useState(false);
  const TEST_PHONE = testPhone || '56954565558';

  // ── Templates ─────────────────────────────────────────────────
  const [templates, setTemplates]           = useState([]);
  const [templatesLoading, setTemplatesLoading] = useState(false);
  const [templatesError, setTemplatesError] = useState(null);


  // Estado por cliente: IA eligió template + variables + preview
  // { [phone]: { templateName, languageCode, vars, previewText, reason, loading } }
  const [clientPicks, setClientPicks]       = useState({});
  const [pickingAll, setPickingAll]         = useState(false);

  const showToast = (msg, type = 'success') => {
    setToast({ msg, type });
    setTimeout(() => setToast(null), type === 'info' ? 8000 : 4000);
  };

  const pollRef = useRef(null);
  const stopPolling = () => { if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null; } };

  const load = useCallback(async (forceRefresh = false) => {
    setLoading(true);
    setError(null);
    setSelected(new Set());
    stopPolling();
    setLoadingStep(forceRefresh
      ? 'Iniciando análisis en segundo plano...'
      : 'Cargando análisis predictivo...');

    try {
      const res = await api.get(
        `/reengagement/candidates?identityVersion=${CUSTOMER_IDENTITY_VERSION}${forceRefresh ? '&refresh=true' : ''}`,
        { timeout: 30000 }
      );

      if (res.data.refreshing) {
        setCandidates(await consolidateWithShopifyProfiles(res.data.data || []));
        setFromCache(res.data.fromCache || false);
        setCacheDate(res.data.cacheDate || null);
        setCacheSource(res.data.cacheSource || null);
        setLoading(false);
        setLoadingStep('');
        showToast('Actualizando identidades e historial en segundo plano. La lista se renovará automáticamente.', 'info');
        pollRef.current = setInterval(async () => {
          try {
            const poll = await api.get(`/reengagement/candidates?identityVersion=${CUSTOMER_IDENTITY_VERSION}`, { timeout: 15000 });
            if (!poll.data.refreshing && poll.data.data?.length > 0) {
              stopPolling();
              setCandidates(await consolidateWithShopifyProfiles(poll.data.data));
              setFromCache(poll.data.fromCache || false);
              setCacheDate(poll.data.cacheDate || null);
              setCacheSource(poll.data.cacheSource || null);
              showToast(`Análisis completado: ${poll.data.total} clientes`, 'success');
            }
          } catch (_) {}
        }, 15000);
        return;
      }

      setCandidates(await consolidateWithShopifyProfiles(res.data.data || []));
      setFromCache(res.data.fromCache || false);
      setCacheDate(res.data.cacheDate || null);
      setCacheSource(res.data.cacheSource || null);
      try {
        const calRes = await reengagementAPI.getCalibration();
        setCalibration(calRes.data);
      } catch (_) {}
      const data = res.data.data || [];
      if (data.some(c => c.buyWindow === 'hoy')) setActiveWindow('hoy');
      else if (data.some(c => c.buyWindow === 'semana')) setActiveWindow('semana');
      else setActiveWindow('mes');
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'Error de conexión');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(false); return stopPolling; }, []);

  const loadTemplates = useCallback(async () => {
    setTemplatesLoading(true);
    setTemplatesError(null);
    try {
      const res = await reengagementAPI.getTemplates();
      let tpls = res.data || [];
      // Fallback: si no vienen templates del endpoint de reengagement, usar /api/templates
      if (tpls.length === 0) {
        const r2 = await api.get('/api/templates').catch(() => ({ data: { data: [] } }));
        tpls = (r2.data.data || []).filter(t => !t.status || t.status === 'APPROVED' || t.status === 'approved');
      }
      setTemplates(tpls);
    } catch (err) {
      // Si falla completamente, intentar fallback
      try {
        const r2 = await api.get('/api/templates');
        const tpls = (r2.data.data || []).filter(t => !t.status || t.status === 'APPROVED' || t.status === 'approved');
        setTemplates(tpls);
      } catch {
        setTemplatesError(err.response?.data?.error || err.message);
      }
    } finally {
      setTemplatesLoading(false);
    }
  }, []);

  // Cargar templates al montar
  useEffect(() => { loadTemplates(); }, []);

  const parseTemplateVars = (tpl) => {
    return getTemplateVariables(getBodyComponent(tpl)?.text || '');
  };

  // Construir components para envío usando el pick de IA
  const buildComponents = (candidate) => {
    const pick = clientPicks[candidate.phone];
    if (!pick?.vars) return [];
    const tpl = templates.find(t => t.name === pick.templateName);
    if (!tpl) return [];
    return buildBodyTemplateComponent(getBodyComponent(tpl)?.text || '', pick.vars);
  };

  const getPreviewText = (candidate) => {
    const pick = clientPicks[candidate?.phone];
    const tpl = templates.find(t => t.name === pick?.templateName);
    const body = getBodyComponent(tpl)?.text || '';
    return body ? renderTemplate(body, pick?.vars || {}) : '';
  };

  // IA elige template + rellena variables para un cliente
  const aiPickForOne = async (phone) => {
    if (templates.length === 0) { showToast('No hay templates disponibles', 'error'); return; }
    setClientPicks(prev => ({ ...prev, [phone]: { ...prev[phone], loading: true } }));
    try {
      const res = await reengagementAPI.aiPickTemplate(phone, templates);
      if (res.success) {
        setClientPicks(prev => ({ ...prev, [phone]: {
          templateName: res.templateName,
          languageCode: res.languageCode,
          vars:         res.vars,
          previewText:  res.previewText,
          reason:       res.reason,
          loading:      false,
        }}));
        setSelected(prev => new Set(prev).add(phone));
      }
    } catch (err) {
      showToast('Error: ' + (err.response?.data?.error || err.message), 'error');
      setClientPicks(prev => { const n = { ...prev }; if (n[phone]) n[phone] = { ...n[phone], loading: false }; return n; });
    }
  };

  // IA elige para todos (seleccionados o todos visibles)
  const aiPickForAll = async () => {
    if (templates.length === 0) { showToast('No hay templates disponibles', 'error'); return; }
    const targets = selected.size > 0
      ? visible.filter(c => selected.has(c.phone))
      : visible;
    setPickingAll(true);
    let done = 0;
    for (const c of targets) {
      await aiPickForOne(c.phone);
      done++;
      await new Promise(r => setTimeout(r, 400));
    }
    setPickingAll(false);
    showToast(`✅ IA eligió y personalizó templates para ${done} clientes`);
  };

  const relevanceScore = (c) => {
    const overdueBonus = c.predictedDays <= 0 ? 100 + Math.abs(c.predictedDays) * 2 : 0;
    const urgencyBonus = c.predictedDays <= 1 ? 30 : c.predictedDays <= 3 ? 15 : 0;
    const proximityPenalty = Math.max(0, c.predictedDays) * 0.4;
    return c.confidence + overdueBonus + urgencyBonus - proximityPenalty;
  };

  const byWindow = (window) => candidates
    .filter(c => c.buyWindow === window && c.confidence >= minConf && (!filterPhone || c.phone === filterPhone))
    .sort((a, b) => relevanceScore(b) - relevanceScore(a));

  const visible = byWindow(activeWindow);

  const toggleSelect = (phone) => setSelected(prev => {
    const n = new Set(prev);
    n.has(phone) ? n.delete(phone) : n.add(phone);
    return n;
  });

  // Todos los del tab actual seleccionados → desmarcar solo los del tab actual.
  // Alguno o ninguno → agregar los del tab actual a la selección existente.
  const toggleAll = () => {
    const visiblePhones = visible.map(c => c.phone);
    const allVisible = visiblePhones.every(p => selected.has(p));
    setSelected(prev => {
      const n = new Set(prev);
      if (allVisible) visiblePhones.forEach(p => n.delete(p));
      else            visiblePhones.forEach(p => n.add(p));
      return n;
    });
  };

  const sendOne = async (phone) => {
    const candidate = candidates.find(c => c.phone === phone);
    const pick = clientPicks[phone];
    const tpl = templates.find(t => t.name === pick?.templateName);
    if (!tpl) { showToast('Primero usa "IA elige template" para este cliente', 'error'); return; }
    const destPhone = testMode ? TEST_PHONE : phone;
    setSending(prev => new Set(prev).add(phone));
    try {
      await reengagementAPI.send({
        phone:         destPhone,
        templateName:  tpl.name,
        languageCode:  tpl.language,
        components:    buildComponents(candidate),
        previewText:   getPreviewText(candidate),
      });
      showToast(testMode ? `🧪 Enviado a tu número (${TEST_PHONE})` : 'Plantilla aceptada · pendiente de confirmación');
      if (!testMode) {
        setCandidates(prev => prev.filter(c => c.phone !== phone));
        setSelected(prev => { const n = new Set(prev); n.delete(phone); return n; });
        setClientPicks(prev => { const n = { ...prev }; delete n[phone]; return n; });
      }
    } catch (err) {
      showToast(err.response?.data?.error || 'Error enviando template', 'error');
    } finally {
      setSending(prev => { const n = new Set(prev); n.delete(phone); return n; });
    }
  };

  const sendBulk = async () => {
    const targets = selected.size > 0
      ? visible.filter(c => selected.has(c.phone))
      : visible;
    if (!targets.length) { showToast('Selecciona al menos un cliente', 'error'); return; }
    // Verificar que todos tengan template asignado
    const sinTemplate = targets.filter(c => {
      const pick = clientPicks[c.phone];
      return !templates.find(t => t.name === pick?.templateName);
    });
    if (sinTemplate.length > 0) {
      showToast(`${sinTemplate.length} cliente(s) sin template — usa "IA elige" primero`, 'error'); return;
    }
    const items = targets.map(c => {
      const pick = clientPicks[c.phone];
      const tpl = templates.find(t => t.name === pick?.templateName);
      return {
        phone:        testMode ? TEST_PHONE : c.phone,
        templateName: tpl.name,
        languageCode: tpl.language,
        components:   buildComponents(c),
        previewText:  getPreviewText(c),
        ...(testMode ? { force: true } : {}),
      };
    });
    setSendingBulk(true);
    try {
      const res = await reengagementAPI.sendBulk(items);
      if (testMode) {
        showToast(`🧪 ${res.sent} solicitudes aceptadas para tu número (${TEST_PHONE})`);
      } else {
        const skippedMsg = res.skipped > 0 ? ` · ${res.skipped} omitidos (ya enviado hoy)` : '';
        const failedMsg  = res.failed  > 0 ? ` · ${res.failed} fallaron` : '';
        showToast(`✅ ${res.sent} aceptados por WhatsApp${skippedMsg}${failedMsg}`);
        const sent = new Set(res.results.filter(r => r.success).map(r => r.phone));
        setCandidates(prev => prev.filter(c => !sent.has(c.phone)));
        setSelected(new Set());
      }
    } catch (err) {
      showToast(err.response?.data?.error || 'Error en envío masivo', 'error');
    } finally {
      setSendingBulk(false);
    }
  };

  // Clientes seleccionados que tienen template listo para enviar
  const selectedWithTemplate = visible.filter(c => {
    if (!selected.has(c.phone)) return false;
    const pick = clientPicks[c.phone];
    return !!templates.find(t => t.name === pick?.templateName);
  }).length;
  const totalCandidates  = candidates.length;
  const filteredTotal    = candidates.filter(c => c.confidence >= minConf).length;
  const hiddenByFilter   = totalCandidates - filteredTotal;

  const exportToExcel = async () => {
    if (!candidates.length) return;
    const XLSX = await import('xlsx');

    const windowLabel = { hoy: 'Hoy-Mañana', semana: 'Esta semana', mes: 'Este mes', lejano: '1-6 meses', desconocido: 'Desconocido' };

    const mainRows = candidates.map(c => ({
      'Nombre':              c.name || '—',
      'Teléfono':            c.phone,
      'Email':               c.email || '—',
      'Ventana':             windowLabel[c.buyWindow] || c.buyWindow,
      'Días estimados':      c.predictedDays ?? '—',
      'Confianza (%)':       c.confidence ?? '—',
      'Fuente predict.':     c.predSource === 'ai' ? 'IA' : 'Matemático',
      'Razón IA':            c.aiReason || '—',
      'Días inactivo':       c.daysInactive,
      'Última compra':       c.lastOrderDate || '—',
      'Últimos productos':   c.lastProducts || '—',
      'N° pedidos':          c.totalOrders,
      'Total gastado ($)':   c.totalSpent,
      'Ticket promedio ($)': c.avgOrderVal,
      'Frec. compra (días)': c.avgFreqDays ?? '—',
      'Día favorito':        c.favDay || '—',
      'Tendencia gasto':     c.spendTrend || '—',
    }));

    const wb = XLSX.utils.book_new();
    const ws1 = XLSX.utils.json_to_sheet(mainRows);
    ws1['!cols'] = [
      { wch: 22 }, { wch: 16 }, { wch: 28 }, { wch: 14 }, { wch: 14 },
      { wch: 14 }, { wch: 14 }, { wch: 30 }, { wch: 13 }, { wch: 13 },
      { wch: 30 }, { wch: 10 }, { wch: 16 }, { wch: 16 }, { wch: 18 },
      { wch: 13 }, { wch: 14 },
    ];
    XLSX.utils.book_append_sheet(wb, ws1, 'Todos');

    const windows = ['hoy', 'semana', 'mes', 'lejano'];
    for (const w of windows) {
      const grupo = candidates.filter(c => c.buyWindow === w);
      if (!grupo.length) continue;
      const rows = grupo.map(c => ({
        'Nombre':            c.name || '—',
        'Teléfono':          c.phone,
        'Días estimados':    c.predictedDays ?? '—',
        'Confianza (%)':     c.confidence ?? '—',
        'Razón IA':          c.aiReason || '—',
        'Días inactivo':     c.daysInactive,
        'Última compra':     c.lastOrderDate || '—',
        'Últimos productos': c.lastProducts || '—',
        'N° pedidos':        c.totalOrders,
        'Total gastado ($)': c.totalSpent,
      }));
      const ws = XLSX.utils.json_to_sheet(rows);
      ws['!cols'] = [{ wch: 22 }, { wch: 16 }, { wch: 14 }, { wch: 13 }, { wch: 30 }, { wch: 13 }, { wch: 13 }, { wch: 30 }, { wch: 10 }, { wch: 16 }];
      XLSX.utils.book_append_sheet(wb, ws, windowLabel[w]);
    }

    const fecha = new Date().toISOString().slice(0, 10);
    XLSX.writeFile(wb, `reenganche_${fecha}.xlsx`);
    showToast(`Excel generado: ${candidates.length} clientes`, 'success');
  };

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', height: '100vh', backgroundColor: colors.bgApp, overflow: 'hidden' }}>

      {/* Header — fila única */}
      <div style={{
        padding: '12px 20px', backgroundColor: colors.bgPanel,
        borderBottom: `1px solid ${colors.border}`,
        display: 'flex', alignItems: 'center', gap: '10px',
      }}>
        {/* Título + badges */}
        <UserCheck size={18} color={colors.green} style={{ flexShrink: 0 }} />
        <span style={{ color: colors.textPrimary, fontSize: '16px', fontWeight: 700 }}>Re-enganche</span>

        <span style={{
          backgroundColor: colors.greenTint, color: colors.green,
          borderRadius: '5px', padding: '2px 7px', fontSize: '10px', fontWeight: 700,
          border: `1px solid ${colors.green}33`, display: 'flex', alignItems: 'center', gap: '3px',
          flexShrink: 0,
        }}>
          <Brain size={10} /> IA
        </span>

        {/* Stats inline compactos */}
        {!loading && totalCandidates > 0 && (
          <span style={{ color: colors.textMuted, fontSize: '12px' }}>
            {totalCandidates} clientes
            {hiddenByFilter > 0 && (
              <Tooltip text={`${hiddenByFilter} ocultos por confianza < ${minConf}%`} position="bottom">
                <span style={{ color: colors.borderStrong }}> · {hiddenByFilter} ocultos</span>
              </Tooltip>
            )}
            {fromCache && <span style={{ color: colors.borderStrong }}> · {cacheDate || ''}</span>}
          </span>
        )}

        {calibration && !loading && (
          <Tooltip text={`Acierto histórico de fecha de recompra; no es probabilidad de comprar hoy. ${calibration.totalPredictions} predicciones · factor ${calibration.calibrationFactor}`} position="bottom">
            <span style={{
              backgroundColor: calibration.accuracyRate >= 0.70 ? colors.greenTint : calibration.accuracyRate >= 0.50 ? `${colors.yellow}22` : `${colors.red}22`,
              color: calibration.accuracyRate >= 0.70 ? colors.green : calibration.accuracyRate >= 0.50 ? colors.yellow : colors.red,
              border: `1px solid currentColor`,
              borderRadius: '5px', padding: '2px 7px', fontSize: '10px', fontWeight: 700,
              cursor: 'default', flexShrink: 0,
            }}>
              {Math.round((calibration.accuracyRate||0)*100)}% acierto de fecha
            </span>
          </Tooltip>
        )}

        {testMode && (
          <span style={{
            backgroundColor: `${colors.yellow}22`, color: colors.yellow,
            border: `1px solid ${colors.yellow}44`,
            borderRadius: '5px', padding: '2px 7px', fontSize: '10px', fontWeight: 700,
            flexShrink: 0,
          }}>
            🧪 Prueba ON
          </span>
        )}

        {/* Spacer */}
        <div style={{ flex: 1 }} />

        {/* Selector de modo principal — solo Envío masivo visible */}
        <div style={{ display: 'flex', backgroundColor: colors.bgApp, borderRadius: colors.radiusMd, padding: '2px', border: `1px solid ${colors.border}`, gap: '2px', flexShrink: 0 }}>
          {[
            { key: 'masivo', label: '📢 Envío masivo' },
            { key: 'review', label: 'Revisar chats' },
          ].map(({ key, label }) => (
            <button key={key} onClick={() => setMainTab(key)} style={{
              padding: '5px 12px', borderRadius: colors.radiusSm, border: 'none', cursor: 'pointer',
              fontSize: '12px', fontWeight: 600, transition: 'all 0.15s',
              backgroundColor: mainTab === key ? colors.green : 'transparent',
              color: mainTab === key ? '#fff' : colors.textSecondary,
            }}>{label}</button>
          ))}
        </div>

        {/* Botón principal (solo en modo IA) */}
        {mainTab === 'ia' && <button onClick={() => load(true)} disabled={loading}
          style={{
            display: 'flex', alignItems: 'center', gap: '5px',
            padding: '7px 14px', borderRadius: colors.radiusMd,
            backgroundColor: colors.green, color: 'white',
            border: 'none', cursor: loading ? 'not-allowed' : 'pointer',
            fontSize: '12px', fontWeight: 600, opacity: loading ? 0.6 : 1,
            flexShrink: 0,
          }}>
          <RefreshCw size={13} style={{ animation: loading ? 'spin 1s linear infinite' : 'none' }} />
          {loading ? 'Analizando...' : 'Nuevo análisis'}
        </button>}

        {/* Menú ⋮ */}
        <div style={{ position: 'relative', flexShrink: 0 }}>
          <button
            onClick={() => setMenuOpen(o => !o)}
            style={{
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              width: '34px', height: '34px', borderRadius: colors.radiusMd,
              backgroundColor: menuOpen ? colors.bgHover : 'transparent',
              border: `1px solid ${colors.border}`,
              color: colors.textSecondary, cursor: 'pointer',
            }}>
            <MoreVertical size={15} />
          </button>
          {menuOpen && (
            <div style={{
              position: 'absolute', right: 0, top: 'calc(100% + 6px)', zIndex: 200,
              backgroundColor: colors.bgPanel, borderRadius: '10px',
              border: `1px solid ${colors.border}`,
              boxShadow: '0 8px 24px rgba(0,0,0,0.3)',
              minWidth: '200px', overflow: 'hidden',
            }}
            onMouseLeave={() => setMenuOpen(false)}>

              <button onClick={() => { setMenuOpen(false); load(true); }} disabled={loading}
                style={{ width: '100%', display: 'flex', alignItems: 'center', gap: '10px', padding: '10px 14px', background: 'none', border: 'none', color: loading ? colors.textMuted : colors.textPrimary, fontSize: '13px', cursor: loading ? 'not-allowed' : 'pointer', textAlign: 'left' }}
                onMouseEnter={e => { if (!loading) e.currentTarget.style.backgroundColor = colors.bgHover; }}
                onMouseLeave={e => e.currentTarget.style.backgroundColor = 'transparent'}>
                <RefreshCw size={14} color={colors.green} /> Actualizar análisis
              </button>

              <button onClick={() => { exportToExcel(); setMenuOpen(false); }} disabled={loading || !candidates.length}
                style={{ width: '100%', display: 'flex', alignItems: 'center', gap: '10px', padding: '10px 14px', background: 'none', border: 'none', color: (!candidates.length || loading) ? colors.textMuted : colors.textPrimary, fontSize: '13px', cursor: (!candidates.length || loading) ? 'not-allowed' : 'pointer', textAlign: 'left' }}
                onMouseEnter={e => { if (candidates.length && !loading) e.currentTarget.style.backgroundColor = colors.bgHover; }}
                onMouseLeave={e => e.currentTarget.style.backgroundColor = 'transparent'}>
                <Download size={14} color={colors.green} /> Exportar Excel
              </button>

              <button onClick={async () => {
                  setMenuOpen(false); setCalibrating(true);
                  try {
                    const res = await reengagementAPI.calibrate();
                    if (res.success) { setCalibration(res.data); showToast(`✅ Calibración: ${Math.round((res.data.accuracyRate||0)*100)}% accuracy`); load(true); }
                  } catch (err) { showToast('Error: ' + (err.response?.data?.error || err.message), 'error'); }
                  finally { setCalibrating(false); }
                }}
                disabled={calibrating || loading}
                style={{ width: '100%', display: 'flex', alignItems: 'center', gap: '10px', padding: '10px 14px', background: 'none', border: 'none', color: (calibrating || loading) ? colors.textMuted : colors.textPrimary, fontSize: '13px', cursor: (calibrating || loading) ? 'not-allowed' : 'pointer', textAlign: 'left' }}
                onMouseEnter={e => { if (!calibrating && !loading) e.currentTarget.style.backgroundColor = colors.bgHover; }}
                onMouseLeave={e => e.currentTarget.style.backgroundColor = 'transparent'}>
                {calibrating ? <><Loader size={14} style={{ animation: 'spin 1s linear infinite' }} /> Calibrando...</> : <>⚖️ {calibration ? 'Recalibrar IA' : 'Calibrar IA'}</>}
              </button>

              <div style={{ height: '1px', backgroundColor: colors.border, margin: '2px 0' }} />

              <button onClick={() => { setTestMode(t => !t); setMenuOpen(false); }}
                style={{ width: '100%', display: 'flex', alignItems: 'center', gap: '10px', padding: '10px 14px', background: 'none', border: 'none', color: testMode ? colors.yellow : colors.textSecondary, fontSize: '13px', fontWeight: testMode ? 600 : 400, cursor: 'pointer', textAlign: 'left' }}
                onMouseEnter={e => e.currentTarget.style.backgroundColor = colors.bgHover}
                onMouseLeave={e => e.currentTarget.style.backgroundColor = 'transparent'}>
                🧪 {testMode ? 'Desactivar prueba' : 'Modo prueba'}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* ── Modo Envío Masivo ── */}
      {mainTab === 'masivo' && (
        <BroadcastPanel colors={colors} testPhone={testPhone} parentTemplates={templates} />
      )}
      {mainTab === 'review' && <ConversationReviewPanel />}

      {/* ── Modo IA Predictiva ── */}
      {mainTab === 'ia' && <>

      {/* Tabs + filtro de confianza */}
      {!loading && !error && totalCandidates > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', backgroundColor: colors.bgApp, borderBottom: `1px solid ${colors.border}`, padding: '0 20px' }}>
          {/* Tabs */}
          <div style={{ display: 'flex', flex: 1 }}>
            {WINDOWS.map(w => {
              const count   = byWindow(w.key).length;
              const isActive = activeWindow === w.key;
              return (
                <button key={w.key} onClick={() => setActiveWindow(w.key)}
                  style={{
                    display: 'flex', alignItems: 'center', gap: '6px',
                    padding: '10px 16px', background: 'none', border: 'none', cursor: 'pointer',
                    borderBottom: isActive ? `2px solid ${w.color}` : '2px solid transparent',
                    color: isActive ? w.color : colors.textSecondary, fontSize: '13px', fontWeight: isActive ? 600 : 400,
                    transition: 'all 0.15s', whiteSpace: 'nowrap',
                  }}>
                  {w.key === 'hoy' && <Zap size={12} />}
                  {w.label}
                  {count > 0 && (
                    <span style={{ backgroundColor: isActive ? w.bg : colors.bgHover, color: isActive ? w.color : colors.textSecondary, borderRadius: '10px', padding: '1px 6px', fontSize: '11px', fontWeight: 700 }}>
                      {count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {/* Filtro confianza — al lado derecho de los tabs */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '4px', paddingLeft: '12px', borderLeft: `1px solid ${colors.border}` }}>
            <span style={{ color: colors.textMuted, fontSize: '11px', whiteSpace: 'nowrap' }}>Mín.</span>
            {[50, 65, 75, 85].map(val => (
              <button key={val} onClick={() => setMinConf(val)}
                style={{
                  padding: '3px 8px', borderRadius: '5px', fontSize: '11px', fontWeight: 700,
                  cursor: 'pointer', border: 'none',
                  backgroundColor: minConf === val ? colors.green : 'transparent',
                  color: minConf === val ? '#fff' : colors.textMuted,
                  transition: 'all 0.15s',
                }}>
                {val}%
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Descripción de la ventana activa */}
      {!loading && !error && visible.length > 0 && (
        <div style={{ padding: '8px 24px', backgroundColor: colors.bgApp, borderBottom: `1px solid ${colors.border}` }}>
          <span style={{ color: colors.textSecondary, fontSize: '12px', fontStyle: 'italic' }}>
            {WINDOWS.find(w => w.key === activeWindow)?.desc}
          </span>
        </div>
      )}

      {/* Panel de templates (siempre visible) */}
      {/* Banner modo prueba */}
      {testMode && (
        <div style={{
          backgroundColor: `${colors.yellow}18`, borderBottom: `1px solid ${colors.yellow}44`,
          padding: '8px 24px', display: 'flex', alignItems: 'center', gap: '8px',
        }}>
          <span style={{ fontSize: '14px' }}>🧪</span>
          <span style={{ color: colors.yellow, fontSize: '12px', fontWeight: 600 }}>
            Modo prueba activo — todos los envíos irán a {TEST_PHONE} en vez del cliente real
          </span>
          <button onClick={() => setTestMode(false)} style={{ marginLeft: 'auto', background: 'none', border: 'none', color: colors.yellow, cursor: 'pointer', fontSize: '12px', textDecoration: 'underline' }}>
            Desactivar
          </button>
        </div>
      )}

      {/* Banner de templates */}
      {!loading && (
        <div style={{ backgroundColor: colors.bgSub, borderBottom: `1px solid ${colors.border}`, padding: '10px 24px' }}>
          {templatesLoading ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: colors.textSecondary, fontSize: '13px' }}>
              <Loader size={14} style={{ animation: 'spin 1s linear infinite' }} /> Cargando templates...
            </div>
          ) : templatesError ? (
            templatesError.toLowerCase().includes('waba') ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                <AlertCircle size={14} color={colors.yellow} style={{ flexShrink: 0 }} />
                <span style={{ color: colors.textPrimary, fontSize: '13px', fontWeight: 600 }}>Falta configurar el WABA ID</span>
                <span style={{ color: colors.textSecondary, fontSize: '12px' }}>
                  Para enviar templates necesitas ingresar tu WhatsApp Business Account ID.
                </span>
                {onNavigateToSettings ? (
                  <button
                    onClick={onNavigateToSettings}
                    style={{
                      display: 'flex', alignItems: 'center', gap: '5px',
                      backgroundColor: colors.green, color: 'white',
                      padding: '5px 12px', borderRadius: '7px',
                      border: 'none', cursor: 'pointer',
                      fontSize: '12px', fontWeight: 600, flexShrink: 0,
                    }}
                  >
                    Ir a Configuración → WhatsApp
                  </button>
                ) : null}
              </div>
            ) : (
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <AlertCircle size={14} color={colors.red} />
                <span style={{ color: colors.red, fontSize: '12px' }}>{templatesError}</span>
                <button onClick={loadTemplates} style={{ color: colors.green, fontSize: '12px', background: 'none', border: 'none', cursor: 'pointer' }}>Reintentar</button>
              </div>
            )
          ) : templates.length === 0 ? (
            <span style={{ color: colors.textSecondary, fontSize: '12px' }}>
              No hay templates aprobados. Créalos en la sección Templates.
            </span>
          ) : (
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', color: colors.textSecondary, fontSize: '12px' }}>
              <Brain size={13} color={colors.green} />
              <span>La IA elegirá el mejor template y lo personalizará por cliente</span>
              <span style={{ color: colors.textMuted }}>·</span>
              <span style={{ color: colors.textMuted }}>{templates.length} template{templates.length !== 1 ? 's' : ''} disponible{templates.length !== 1 ? 's' : ''}</span>
            </div>
          )}
        </div>
      )}

      {/* Barra de acciones */}
      {visible.length > 0 && !loading && (
        <div style={{ padding: '8px 24px', backgroundColor: colors.bgApp, borderBottom: `1px solid ${colors.border}`, display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
          <button onClick={toggleAll}
            style={{ display: 'flex', alignItems: 'center', gap: '6px', background: 'none', border: 'none', cursor: 'pointer', color: colors.textSecondary, fontSize: '13px' }}>
            {visible.every(c => selected.has(c.phone)) && visible.length > 0
              ? <CheckSquare size={16} color={colors.green} />
              : <Square size={16} />}
            {visible.every(c => selected.has(c.phone)) && visible.length > 0
              ? `Deseleccionar este tab (${visible.length})`
              : `Seleccionar este tab (${visible.length})`}
          </button>
          {selected.size > 0 && (
            <span style={{ fontSize: '12px', color: colors.green, fontWeight: 600 }}>
              {selected.size} seleccionados en total
            </span>
          )}
          {selected.size > 0 && (
            <button onClick={() => setSelected(new Set())}
              style={{ fontSize: '12px', color: colors.textSecondary, background: 'none', border: 'none', cursor: 'pointer', textDecoration: 'underline' }}>
              Limpiar
            </button>
          )}

          <div style={{ flex: 1 }} />

          {/* Botón principal: IA elige + personaliza en masa */}
          <button
            onClick={aiPickForAll}
            disabled={pickingAll || templates.length === 0}
            style={{
              display: 'flex', alignItems: 'center', gap: '6px',
              backgroundColor: colors.bgAccent2, color: colors.green,
              padding: '7px 16px', borderRadius: colors.radiusMd, fontSize: '13px', fontWeight: 600,
              border: `1px solid ${colors.green}44`,
              cursor: (pickingAll || templates.length === 0) ? 'not-allowed' : 'pointer',
              opacity: pickingAll ? 0.7 : 1,
            }}>
            {pickingAll
              ? <><Loader size={14} style={{ animation: 'spin 1s linear infinite' }} /> Analizando...</>
              : <><Sparkles size={14} /> IA elige + personaliza {selected.size > 0 ? `(${selected.size})` : `(${visible.length})`}</>}
          </button>

          <button onClick={sendBulk}
            disabled={sendingBulk || selectedWithTemplate === 0}
            style={{
              display: 'flex', alignItems: 'center', gap: '6px',
              backgroundColor: selectedWithTemplate > 0 ? colors.green : colors.bgHover,
              color: selectedWithTemplate > 0 ? 'white' : colors.textSecondary,
              padding: '7px 14px', borderRadius: colors.radiusMd, fontSize: '13px', fontWeight: 500,
              border: 'none',
              cursor: selectedWithTemplate > 0 ? 'pointer' : 'not-allowed',
              opacity: sendingBulk ? 0.7 : 1,
            }}>
            {sendingBulk ? <Loader size={14} style={{ animation: 'spin 1s linear infinite' }} /> : <Send size={14} />}
            {sendingBulk ? 'Enviando...' : `Enviar a ${selectedWithTemplate} clientes`}
          </button>
        </div>
      )}

      {/* Banner filtro por teléfono */}
      {filterPhone && (
        <div style={{
          backgroundColor: `${colors.green}12`, borderBottom: `1px solid ${colors.green}33`,
          padding: '8px 24px', display: 'flex', alignItems: 'center', gap: '10px',
        }}>
          <UserCheck size={13} color={colors.green} />
          <span style={{ color: colors.green, fontSize: '12px', fontWeight: 500 }}>
            Filtrado por cliente: <strong>{filterPhone}</strong>
          </span>
          {onClearFilter && (
            <button onClick={onClearFilter} style={{
              display: 'flex', alignItems: 'center', gap: '4px', marginLeft: 'auto',
              background: 'none', border: `1px solid ${colors.green}44`, borderRadius: colors.radiusSm,
              color: colors.green, fontSize: '11px', cursor: 'pointer', padding: '2px 8px',
            }}>
              <X size={11} /> Ver todos
            </button>
          )}
        </div>
      )}

      {/* Contenido */}
      <div style={{ flex: 1, overflowY: 'auto', padding: '14px 20px' }}>

        {loading ? (
          <div style={{ textAlign: 'center', padding: '80px 40px', color: colors.textSecondary }}>
            <div style={{ width: '40px', height: '40px', border: `3px solid ${colors.border}`, borderTop: `3px solid ${colors.green}`, borderRadius: '50%', animation: 'spin 1s linear infinite', margin: '0 auto 20px' }} />
            <div style={{ fontSize: '15px', fontWeight: 500, color: colors.textPrimary, marginBottom: '8px' }}>{loadingStep}</div>
            <div style={{ fontSize: '12px', opacity: 0.6, lineHeight: 1.6 }}>
              Claude analiza frecuencias, patrones semanales y tendencias de gasto<br/>para predecir cuándo comprará cada cliente
            </div>
          </div>
        ) : error ? (
          <div style={{ textAlign: 'center', padding: '60px', color: colors.red }}>
            <AlertCircle size={40} style={{ marginBottom: '12px', opacity: 0.7 }} />
            <div style={{ fontSize: '14px', marginBottom: '16px', maxWidth: '400px', margin: '0 auto 16px', lineHeight: 1.5 }}>{error}</div>
            <button onClick={() => load(true)} style={{ backgroundColor: `${colors.green}22`, color: colors.green, border: `1px solid ${colors.green}33`, borderRadius: colors.radiusMd, padding: '8px 16px', fontSize: '13px', cursor: 'pointer' }}>
              Reintentar
            </button>
          </div>
        ) : totalCandidates === 0 ? (
          <div style={{ textAlign: 'center', padding: '80px', color: colors.textSecondary }}>
            <Brain size={48} style={{ marginBottom: '16px', opacity: 0.2 }} />
            <div style={{ fontSize: '15px', fontWeight: 500 }}>Sin datos suficientes</div>
            <div style={{ fontSize: '13px', marginTop: '8px', opacity: 0.7 }}>
              No se encontraron órdenes con teléfono registrado en Shopify
            </div>
          </div>
        ) : visible.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '60px', color: colors.textSecondary }}>
            <UserCheck size={40} style={{ marginBottom: '12px', opacity: 0.3 }} />
            <div style={{ fontSize: '14px' }}>
              La IA no predice compras para esta ventana de tiempo
            </div>
            <div style={{ fontSize: '12px', marginTop: '8px', opacity: 0.7 }}>
              Prueba otra pestaña
            </div>
          </div>
        ) : (
          visible.map(c => (
            <div key={c.phone} style={{ marginBottom: '8px' }}>
              <CandidateCard
                candidate={c}
                isSelected={selected.has(c.phone)}
                isSending={sending.has(c.phone)}
                pick={clientPicks[c.phone] || null}
                onToggleSelect={() => toggleSelect(c.phone)}
                onAiPick={() => aiPickForOne(c.phone)}
                onSend={() => sendOne(c.phone)}
              />
            </div>
          ))
        )}
      </div>

      {toast && (
        <div style={{
          position: 'fixed', bottom: '24px', right: '24px', zIndex: 1000,
          backgroundColor: toast.type === 'error' ? `${colors.red}22` : toast.type === 'info' ? colors.bgHover : colors.greenTint,
          border: `1px solid ${toast.type === 'error' ? `${colors.red}44` : toast.type === 'info' ? `${colors.purple}44` : colors.green}`,
          color: toast.type === 'error' ? colors.red : toast.type === 'info' ? colors.purple : colors.green,
          padding: '12px 18px', borderRadius: '10px', fontSize: '13px', fontWeight: 500,
          boxShadow: '0 4px 12px rgba(0,0,0,0.3)',
        }}>
          {toast.msg}
        </div>
      )}

      <style>{`@keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }`}</style>
    </>}

    </div>
  );
}

function CandidateCard({ candidate: c, isSelected, isSending, pick, onToggleSelect, onAiPick, onSend }) {
  const { colors } = useTheme();

  const conf    = c.confidence || 0;
  const isPickLoading = pick?.loading;
  const cColor  = confColor(conf, colors);
  const overdue = c.avgFreqDays && c.daysInactive > c.avgFreqDays;

  // ¿Ya se le envió un template hoy?
  const sentToday = (() => {
    if (!c.last_template_sent_at) return null;
    const sent = new Date(c.last_template_sent_at);
    const now  = new Date();
    if (sent.toDateString() !== now.toDateString()) return null;
    const h = sent.getHours(), m = String(sent.getMinutes()).padStart(2, '0');
    return `${h}:${m}`;
  })();

  const predDays  = c.predictedDays ?? 0;
  const predLabel = predDays < 0
    ? `vencido hace ${Math.abs(predDays)}d`
    : predDays === 0 ? 'compraría hoy'
    : predDays === 1 ? 'compraría mañana'
    : `en ~${predDays}d`;

  const predColor = predDays <= 0 ? colors.red : predDays <= 1 ? colors.greenLight : predDays <= 7 ? colors.green : colors.yellow;
  const predBg    = predDays <= 0 ? `${colors.red}22` : predDays <= 1 ? colors.greenTint : predDays <= 7 ? colors.greenTint : `${colors.yellow}22`;

  return (
    <div style={{
      backgroundColor: isSelected ? colors.bgAccent : colors.bgSub,
      border: `1px solid ${isSelected ? colors.green : colors.border}`,
      borderLeft: `3px solid ${predColor}`,
      borderRadius: '10px',
      overflow: 'hidden',
      transition: 'border-color 0.15s',
    }}>

      {/* ── FILA 1: cabecera ── */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '12px 14px 0' }}>

        {/* Checkbox */}
        <button onClick={onToggleSelect}
          style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0, flexShrink: 0 }}>
          {isSelected
            ? <CheckSquare size={15} color={colors.green} />
            : <Square size={15} color={colors.borderStrong} />}
        </button>

        {/* Avatar */}
        <div style={{
          width: '36px', height: '36px', borderRadius: '50%', flexShrink: 0,
          backgroundColor: colors.bgHover,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          fontSize: '14px', fontWeight: 700, color: cColor,
          border: `2px solid ${cColor}55`,
        }}>
          {(c.name?.[0] || '?').toUpperCase()}
        </div>

        {/* Nombre */}
        <span style={{ color: colors.textPrimary, fontWeight: 700, fontSize: '14px', flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {c.name}
        </span>

        {/* Badge predicción */}
        <Tooltip text={predDays <= 0
          ? `Lleva ${Math.abs(predDays)}d más de lo normal sin comprar. Su ciclo habitual es ~${c.avgFreqDays}d.`
          : predDays <= 1 ? 'La IA predice que comprará hoy o mañana según su patrón de compras.'
          : `La IA estima que comprará en aproximadamente ${predDays} días, basado en su ciclo habitual.`}>
          <span style={{
            backgroundColor: predBg, color: predColor,
            borderRadius: colors.radiusSm, padding: '3px 10px',
            fontSize: '12px', fontWeight: 700,
            border: `1px solid ${predColor}44`,
            flexShrink: 0,
          }}>
            {predLabel}
          </span>
        </Tooltip>

        {/* Badge "Enviado hoy" */}
        {sentToday && (
          <Tooltip text={`Ya se le envió un template hoy a las ${sentToday}. El backend lo omitirá si intentas enviarlo de nuevo.`}>
            <span style={{
              backgroundColor: colors.amberStrong + '22', color: colors.amberStrong,
              borderRadius: colors.radiusSm, padding: '3px 8px',
              fontSize: '11px', fontWeight: 700, flexShrink: 0,
              border: `1px solid ${colors.amberStrong}44`,
            }}>
              📬 {sentToday}
            </span>
          </Tooltip>
        )}

        {/* Confianza */}
        <Tooltip text={`Confianza de la predicción. ${conf >= 80 ? 'Alta — patrón de compra muy regular.' : conf >= 60 ? 'Media — patrón moderadamente consistente.' : 'Baja — pocos datos o compras irregulares.'}`}>
          <span style={{
            backgroundColor: colors.bgHover, color: cColor,
            borderRadius: colors.radiusSm, padding: '3px 8px',
            fontSize: '11px', fontWeight: 700, flexShrink: 0,
          }}>
            {conf}%
          </span>
        </Tooltip>
      </div>

      {/* ── FILA 2: tags secundarios ── */}
      {(overdue || (c.spendTrend && c.spendTrend !== 'estable')) && (
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', padding: '6px 14px 0 55px' }}>
          {overdue && (
            <Tooltip text={`Lleva ${c.daysInactive - c.avgFreqDays} días más de lo habitual sin comprar. Su ciclo normal es cada ~${c.avgFreqDays} días.`} position="bottom">
              <span style={{ backgroundColor: `${colors.red}22`, color: colors.red, borderRadius: '5px', padding: '2px 8px', fontSize: '11px', fontWeight: 600 }}>
                ⚠ {c.daysInactive - c.avgFreqDays}d fuera de ciclo
              </span>
            </Tooltip>
          )}
          {c.spendTrend && c.spendTrend !== 'estable' && (
            <Tooltip text={c.spendTrend === 'creciente' ? 'Este cliente gasta más en sus compras recientes que en las anteriores.' : 'Este cliente gasta menos en sus compras recientes que antes.'} position="bottom">
              <span style={{ backgroundColor: colors.bgHover, color: c.spendTrend === 'creciente' ? colors.greenLight : colors.red, borderRadius: '5px', padding: '2px 8px', fontSize: '11px', fontWeight: 600 }}>
                {c.spendTrend === 'creciente' ? '↑' : '↓'} gasto {c.spendTrend}
              </span>
            </Tooltip>
          )}
        </div>
      )}

      {/* ── FILA 3: razón / fuente de predicción ── */}
      {c.aiReason && (
        <div style={{ margin: '8px 14px 0', backgroundColor: colors.bgInput, borderRadius: '7px', padding: '7px 10px', display: 'flex', alignItems: 'flex-start', gap: '7px' }}>
          {c.predSource === 'heuristic'
            ? <Zap size={13} color={colors.yellow} style={{ flexShrink: 0, marginTop: '1px' }} />
            : <Brain size={13} color={colors.green} style={{ flexShrink: 0, marginTop: '1px' }} />}
          <span style={{ color: colors.textSecondary, fontSize: '12px', fontStyle: 'italic', lineHeight: 1.45 }}>
            {c.aiReason}
            {c.predSource === 'heuristic' && (
              <span style={{ marginLeft: '6px', color: colors.textMuted, fontSize: '10px', fontStyle: 'normal' }}>(matemático)</span>
            )}
          </span>
        </div>
      )}

      {/* ── FILA 4: stats ── */}
      <div style={{ display: 'flex', gap: '18px', flexWrap: 'wrap', alignItems: 'center', padding: '8px 14px' }}>
        <Tooltip text={`Días desde su última compra (${c.lastOrderDate || '—'}). ${overdue ? `Su ciclo habitual es ~${c.avgFreqDays}d, lleva ${c.daysInactive - c.avgFreqDays}d de retraso.` : ''}`}>
          <span style={{ color: colors.textSecondary, fontSize: '12px', display: 'flex', alignItems: 'center', gap: '4px' }}>
            <Clock size={11} />
            <strong style={{ color: overdue ? colors.red : colors.textPrimary }}>{c.daysInactive}d</strong>
            <span style={{ color: colors.textMuted }}>inactivo</span>
          </span>
        </Tooltip>

        <Tooltip text="Total de pedidos realizados en la tienda. Más pedidos = predicción más precisa.">
          <span style={{ color: colors.textSecondary, fontSize: '12px', display: 'flex', alignItems: 'center', gap: '4px' }}>
            <ShoppingBag size={11} />
            <strong style={{ color: colors.textPrimary }}>{c.totalOrders}</strong>
            <span style={{ color: colors.textMuted }}>pedido{c.totalOrders !== 1 ? 's' : ''}</span>
          </span>
        </Tooltip>

        {c.avgFreqDays && (
          <Tooltip text={`Frecuencia promedio de compra. Normalmente compra cada ~${c.avgFreqDays} días.`}>
            <span style={{ color: colors.textSecondary, fontSize: '12px' }}>
              🔁 <strong style={{ color: colors.textPrimary }}>~{c.avgFreqDays}d</strong>
            </span>
          </Tooltip>
        )}

        {c.favDay && (
          <Tooltip text={`Día de la semana en que más compra. Ideal para contactar los días ${c.favDay}.`}>
            <span style={{ color: colors.textSecondary, fontSize: '12px' }}>
              📅 <strong style={{ color: colors.textPrimary }}>{c.favDay}</strong>
            </span>
          </Tooltip>
        )}

        <Tooltip text={`Total gastado histórico en la tienda. Ticket promedio: $${Math.round((c.avgOrderVal || 0)).toLocaleString('es-CL')}`}>
          <span style={{ color: colors.green, fontSize: '12px', fontWeight: 700, display: 'flex', alignItems: 'center', gap: '4px' }}>
            <TrendingUp size={11} />
            ${Math.round(c.totalSpent || 0).toLocaleString('es-CL')}
          </span>
        </Tooltip>

        {c.lastProducts && (
          <Tooltip text={`Últimos productos comprados: ${c.lastProducts}`}>
            <span style={{ color: colors.borderStrong, fontSize: '11px', fontStyle: 'italic', maxWidth: '180px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {c.lastProducts}
            </span>
          </Tooltip>
        )}
      </div>

      {/* ── FILA 5: IA pick + envío ── */}
      <div style={{ display: 'flex', gap: '8px', padding: '0 14px 12px', alignItems: 'flex-end' }}>

        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '5px' }}>

          {/* Resultado del pick de IA */}
          {pick && !pick.loading && (
            <div style={{
              backgroundColor: colors.bgAccent2, borderRadius: colors.radiusMd,
              border: `1px solid ${colors.green}33`,
              padding: '7px 10px',
            }}>
              {/* Template elegido + razón */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '4px', flexWrap: 'wrap' }}>
                <FileText size={11} color={colors.green} />
                <span style={{ fontSize: '11px', fontWeight: 700, color: colors.green }}>{pick.templateName}</span>
                {pick.reason && (
                  <span style={{ fontSize: '11px', color: colors.textSecondary, fontStyle: 'italic' }}>
                    — {pick.reason}
                  </span>
                )}
              </div>
              {/* Preview del mensaje */}
              <p style={{
                fontSize: '12px', color: colors.textPrimary, margin: 0,
                lineHeight: 1.45, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
              }}>
                {pick.previewText?.slice(0, 140)}{(pick.previewText?.length || 0) > 140 ? '…' : ''}
              </p>
            </div>
          )}

          {/* Botón IA elige */}
          <button
            onClick={onAiPick}
            disabled={isPickLoading}
            style={{
              display: 'flex', alignItems: 'center', gap: '5px',
              backgroundColor: pick && !pick.loading ? colors.bgHover : colors.bgAccent2,
              color: pick && !pick.loading ? colors.textSecondary : colors.green,
              padding: '5px 10px', borderRadius: colors.radiusSm, fontSize: '11px', fontWeight: 500,
              border: `1px solid ${pick && !pick.loading ? colors.border : `${colors.green}44`}`,
              cursor: isPickLoading ? 'not-allowed' : 'pointer',
              opacity: isPickLoading ? 0.6 : 1, alignSelf: 'flex-start',
            }}>
            {isPickLoading
              ? <><Loader size={11} style={{ animation: 'spin 1s linear infinite' }} /> Analizando...</>
              : pick
              ? <><Sparkles size={11} /> Re-analizar</>
              : <><Sparkles size={11} /> IA elige template</>}
          </button>
        </div>

        <button onClick={onSend} disabled={isSending || !pick || pick.loading}
          style={{
            display: 'flex', alignItems: 'center', gap: '6px',
            backgroundColor: (pick && !pick.loading) ? colors.green : colors.bgHover,
            color: (pick && !pick.loading) ? 'white' : colors.textMuted,
            padding: '7px 18px', borderRadius: '7px', fontSize: '12px', fontWeight: 600,
            border: 'none',
            cursor: (isSending || !pick || pick.loading) ? 'not-allowed' : 'pointer',
            opacity: isSending ? 0.7 : 1, flexShrink: 0,
          }}>
          {isSending
            ? <Loader size={13} style={{ animation: 'spin 1s linear infinite' }} />
            : <Send size={13} />}
          {isSending ? 'Enviando...' : 'Enviar'}
        </button>
      </div>
    </div>
  );
}

// ─── Componente: Envío Masivo ────────────────────────────────────────────────

function toTitleCase(s) {
  const LOWER = new Set(['de','del','la','las','los','y','e','el','en','con','por','a']);
  return (s || '').trim().split(/\s+/).filter(Boolean).map((w, i) => {
    const wl = w.toLowerCase();
    return (i === 0 || !LOWER.has(wl)) ? wl.charAt(0).toUpperCase() + wl.slice(1) : wl;
  }).join(' ');
}

function formatDaysSince(dateValue) {
  if (!dateValue) return '';
  const timestamp = new Date(dateValue).getTime();
  if (!Number.isFinite(timestamp)) return '';
  const days = Math.max(0, Math.floor((Date.now() - timestamp) / (24 * 60 * 60 * 1000)));
  if (days === 0) return 'menos de un día';
  if (days === 1) return '1 día';
  if (days < 14) return `${days} días`;
  if (days < 60) {
    const weeks = Math.floor(days / 7);
    return `${weeks} ${weeks === 1 ? 'semana' : 'semanas'}`;
  }
  if (days < 730) {
    const months = Math.floor(days / 30);
    return `${months} ${months === 1 ? 'mes' : 'meses'}`;
  }
  const years = Math.floor(days / 365);
  return `${years} ${years === 1 ? 'año' : 'años'}`;
}

function formatOrderDate(dateValue) {
  if (!dateValue) return '';
  const date = new Date(dateValue);
  if (!Number.isFinite(date.getTime())) return '';
  return new Intl.DateTimeFormat('es-CL', { day: 'numeric', month: 'long', year: 'numeric' }).format(date);
}

function templatePreviewParts(templateBody = '') {
  const body = String(templateBody);
  const parts = [];
  let cursor = 0;
  for (const match of body.matchAll(/\{\{(\d+)\}\}/g)) {
    if (match.index > cursor) parts.push({ type: 'text', value: body.slice(cursor, match.index) });
    parts.push({ type: 'variable', number: String(Number(match[1])) });
    cursor = match.index + match[0].length;
  }
  if (cursor < body.length) parts.push({ type: 'text', value: body.slice(cursor) });
  return parts;
}

function FixedTextPreviewEditor({ number, value, onChange, colors }) {
  const fieldRef = useRef(null);

  useEffect(() => {
    const field = fieldRef.current;
    if (!field) return;
    field.style.height = 'auto';
    field.style.height = `${Math.max(52, field.scrollHeight)}px`;
  }, [value]);

  return (
    <span style={{ display: 'block', margin: '6px 0', padding: '7px 8px 8px', borderRadius: 8, border: `1px dashed ${colors.blue}`, backgroundColor: `${colors.blue}0d` }}>
      <span style={{ display: 'block', color: colors.blue, fontSize: 10, fontWeight: 800, marginBottom: 5 }}>
        Texto fijo {`{{${number}}}`} · editable en la vista previa
      </span>
      <textarea
        ref={fieldRef}
        value={value}
        rows={1}
        onChange={event => onChange(event.target.value)}
        placeholder="Escribe aquí el texto fijo"
        aria-label={`Editar texto fijo de la variable ${number}`}
        style={{
          display: 'block', width: '100%', minHeight: 52, boxSizing: 'border-box', overflow: 'hidden', resize: 'vertical',
          padding: '8px 9px', borderRadius: 6, border: `1px solid ${colors.border}`, outlineColor: colors.blue,
          backgroundColor: colors.bgApp, color: colors.textPrimary, font: 'inherit', fontSize: 13, lineHeight: 1.5,
        }}
      />
    </span>
  );
}

function campaignOfferTheme(colors) {
  return {
    '--offer-surface': colors.bgSub,
    '--offer-panel': colors.bgPanel,
    '--offer-input': colors.bgInput,
    '--offer-border': colors.borderStrong,
    '--offer-text': colors.textPrimary,
    '--offer-muted': colors.textSecondary,
    '--offer-accent': colors.green,
    '--offer-error': colors.red,
  };
}

function ComboGroupFields({ group, index, products, disabled, onChange, onRemove }) {
  const [search, setSearch] = useState('');
  const [formatsOpen, setFormatsOpen] = useState(false);
  const formatListId = useId();
  const formatButton = useRef(null);
  const normalize = value => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const visible = products.filter(product => normalize(product.title).includes(normalize(search.trim())));
  const visibleIds = visible.map(product => String(product.id));
  const eggGroups = ['natural', 'empresa'].flatMap(type => groupedEggOffers(offerProductsForAudience(products, type)));
  const toggle = id => onChange({ product_ids: group.product_ids.includes(id)
    ? group.product_ids.filter(current => current !== id)
    : [...group.product_ids, id] });
  return (
    <fieldset className="campaign-combo-group">
      <legend>Grupo {index + 1}</legend>
      <div className="campaign-offer-grid">
        <label className="campaign-offer-field campaign-offer-product">
          <span>Nombre del grupo</span>
          <input maxLength={80} value={group.label} placeholder="Ej. Aceitunas de 250 g"
            onChange={event => onChange({ label: event.target.value })} />
        </label>
        <label className="campaign-offer-field">
          <span>Cantidad</span>
          <input type="number" min="1" step="1" value={group.quantity ?? ''}
            onChange={event => onChange({ quantity: event.target.value ? Number(event.target.value) : null })} />
        </label>
        {eggGroups.length > 0 && <div className="campaign-offer-field campaign-offer-product">
          <span>Añadir todos los colores de un calibre y formato</span>
          <button type="button" ref={formatButton} className="campaign-offer-add" disabled={disabled}
            aria-expanded={formatsOpen} aria-controls={formatListId} onClick={() => setFormatsOpen(!formatsOpen)}>
            {formatsOpen ? 'Ocultar calibres y formatos' : 'Seleccionar calibre y formato'}
          </button>
        </div>}
      </div>
      {eggGroups.length > 0 && <div id={formatListId} hidden={!formatsOpen}>
        <div className="campaign-combo-actions">
          {eggGroups.map(format => {
            const included = format.ids.every(id => group.product_ids.includes(id));
            return <button type="button" key={format.ids.join(',')} className="campaign-offer-add"
              disabled={disabled || included} onClick={() => {
                onChange({
                  label: group.label || format.title.split(' · ')[0],
                  product_ids: [...new Set([...group.product_ids, ...format.ids])],
                });
                setFormatsOpen(false);
                formatButton.current?.focus();
              }}>
              {format.title}{included ? ' (incluido)' : ''}
            </button>;
          })}
        </div>
      </div>}
      <label className="campaign-offer-field">
        <span>Opciones de este grupo</span>
        <input type="search" placeholder="Busca queso, aceituna o un formato" value={search} onChange={event => setSearch(event.target.value)} />
      </label>
      <div className="campaign-combo-options">
        {visible.map(product => {
          const id = String(product.id);
          return <label key={id} className="campaign-offer-margin">
            <input type="checkbox" checked={group.product_ids.includes(id)} onChange={() => toggle(id)} />
            {product.title}
          </label>;
        })}
        {!visible.length && <p className="campaign-offer-note">No hay productos que coincidan con la búsqueda.</p>}
      </div>
      <div className="campaign-combo-actions">
        <button type="button" className="campaign-offer-add" disabled={disabled || !visibleIds.length}
          onClick={() => onChange({ product_ids: [...new Set([...group.product_ids, ...visibleIds])] })}>Incluir todos los visibles</button>
        <span className="campaign-offer-note" role="status">{group.product_ids.length} opciones incluidas</span>
        {onRemove && <button type="button" className="campaign-offer-remove" onClick={onRemove}>Quitar grupo</button>}
      </div>
    </fieldset>
  );
}

const emptyComboGroup = () => ({ label: '', quantity: 1, product_ids: [] });

function CampaignComboFields({ offer, number, products, excludedProducts, disabled, onChange }) {
  const { colors, isDark } = useTheme();
  const groups = offer.scope.combo_groups;
  const selected = offerProductIds(offer);
  const active = products.filter(product => selected.includes(String(product.id)) || !excludedProducts.includes(String(product.id)));
  const anchor = active.find(product => String(product.id) === offer.product_id);
  const available = anchor ? active.filter(product => Boolean(product.is_business) === Boolean(anchor.is_business)) : active;
  const update = (next, name = offer.scope.combo_name) => onChange({
    product_id: next[0]?.product_ids[0] || '',
    scope: { combo_name: name, combo_groups: next },
    margin_confirmed: false,
  });
  return (
    <fieldset className="campaign-offer-fields campaign-combo-fields" disabled={disabled}
      style={{ ...campaignOfferTheme(colors), colorScheme: isDark ? 'dark' : 'light' }}>
      <div className="campaign-offer-grid">
        <CampaignOfferType value="combo" disabled={disabled} onChange={onChange} />
        <label className="campaign-offer-field campaign-offer-product">
          <span>Nombre del combo</span>
          <input maxLength={80} placeholder="Ej. Combo de campo" value={offer.scope.combo_name} onChange={event => update(groups, event.target.value)} />
        </label>
        <label className="campaign-offer-field">
          <span>Precio total del combo ($)</span>
          <input type="number" min="1" step="1" value={offer.offer_price ?? ''}
            onChange={event => onChange({ offer_price: event.target.value ? Number(event.target.value) : null, margin_confirmed: false })} />
        </label>
        <label className="campaign-offer-field">
          <span>Vence</span>
          <input type="datetime-local" step="1" aria-label={'Vencimiento de oferta ' + number + ' (hora de Chile)'}
            value={offerExpiryInput(offer.expires_at)} onChange={event => onChange({ expires_at: event.target.value || null })} />
          <small>Hora de Chile</small>
        </label>
      </div>
      {groups.map((group, index) => <ComboGroupFields key={index} index={index} group={group} products={available}
        disabled={disabled} onChange={patch => update(groups.map((current, i) => i === index ? { ...current, ...patch } : current))}
        onRemove={groups.length > 2 ? () => update(groups.filter((_, i) => i !== index)) : null} />)}
      <button type="button" className="campaign-offer-add" onClick={() => update([...groups, emptyComboGroup()])}>
        <Plus size={16} aria-hidden="true" /> Agregar grupo
      </button>
    </fieldset>
  );
}

function CampaignOfferType({ value, disabled, onChange }) {
  const scopes = {
    product: 'all_units',
    combo: { combo_name: '', combo_groups: [emptyComboGroup(), emptyComboGroup()] },
    discount: { discount_target: 'order', discount_pct: null },
  };
  return <label className="campaign-offer-field campaign-offer-product">
    <span>Tipo de oferta</span>
    <select value={value} disabled={disabled} onChange={event => onChange({
      product_id: '', offer_price: null, scope: scopes[event.target.value], margin_confirmed: false,
    })}>
      <option value="product">Precio por producto</option><option value="combo">Combo</option>
      <option value="discount">Descuento porcentual</option>
    </select>
  </label>;
}

function CampaignDiscountFields({ offer, number, products, excludedProducts, disabled, onChange }) {
  const { colors, isDark } = useTheme();
  const { discount_target: target, discount_pct: pct } = offer.scope;
  const ids = offerProductIds(offer);
  function update(target, pct, ids) {
    const scope = { discount_target: target, discount_pct: pct, ...(target === 'selected' && { product_ids: ids }) };
    onChange({ product_id: target === 'selected' ? ids[0] || '' : '', scope, margin_confirmed: false });
  }
  return <fieldset className="campaign-offer-fields campaign-combo-fields" disabled={disabled}
    style={{ ...campaignOfferTheme(colors), colorScheme: isDark ? 'dark' : 'light' }}>
    <div className="campaign-offer-grid">
      <CampaignOfferType value="discount" disabled={disabled} onChange={onChange} />
      <label className="campaign-offer-field">
        <span>Descuento (%)</span>
        <input type="number" min="1" max="99" step="1" value={pct ?? ''}
          onChange={event => update(target, event.target.value === '' ? null : Number(event.target.value), ids)} />
      </label>
      <label className="campaign-offer-field">
        <span>Aplica a</span>
        <select value={target} onChange={event => update(event.target.value, pct, [])}>
          <option value="order">Todo el pedido (todos los productos)</option>
          <option value="selected">Productos seleccionados</option>
        </select>
      </label>
      <label className="campaign-offer-field">
        <span>Vence</span>
        <input type="datetime-local" step="1" aria-label={'Vencimiento de oferta ' + number + ' (hora de Chile)'}
          value={offerExpiryInput(offer.expires_at)} onChange={event => onChange({ expires_at: event.target.value || null })} />
        <small>Hora de Chile</small>
      </label>
    </div>
    {target === 'selected' && <fieldset className="campaign-offer-card">
      <legend>Productos con descuento</legend>
      {products.filter(product => ids.includes(String(product.id)) || !excludedProducts.includes(String(product.id))).map(product => {
        const id = String(product.id);
        return <label key={id} className="campaign-offer-margin">
          <input type="checkbox" checked={ids.includes(id)} onChange={event =>
            update(target, pct, event.target.checked ? [...ids, id] : ids.filter(selected => selected !== id))} />
          {product.title}
        </label>;
      })}
    </fieldset>}
    <p className="campaign-offer-note">El descuento se calcula sobre el precio vigente de cada cliente, incluido su precio promocional o pactado si corresponde. El despacho se calcula por separado.</p>
  </fieldset>;
}

function CampaignOfferFields(props) {
  if (isDiscountOffer(props.offer)) return <CampaignDiscountFields {...props} />;
  return Array.isArray(props.offer.scope?.combo_groups) ? <CampaignComboFields {...props} /> : <CampaignProductOfferFields {...props} />;
}

function CampaignProductOfferFields({ offer, number, products, excludedProducts, disabled, onChange }) {
  const { colors, isDark } = useTheme();
  const currentIds = offerProductIds(offer);
  const available = products.filter(product => currentIds.includes(String(product.id)) || !excludedProducts.includes(String(product.id)));
  const cap = offer.scope?.cap_units ?? null;
  const groupIds = offer.scope?.product_ids;
  const minimum = offer.scope?.min_units ?? null;
  const makeScope = (ids, limit, min) => {
    if (!ids && limit == null && min == null && !offer.scope?.shipping) return 'all_units';
    return {
      ...(ids ? { product_ids: ids } : {}),
      ...(limit != null ? { cap_units: limit } : {}),
      ...(min != null ? { min_units: min } : {}),
      ...(offer.scope?.shipping ? { shipping: offer.scope.shipping } : {}),
    };
  };
  const productValue = groupIds ? `grupo:${groupIds.join(',')}` : offer.product_id || '';
  function changeProduct(value) {
    const ids = value.startsWith('grupo:') ? value.slice(6).split(',') : null;
    onChange({ product_id: ids?.[0] || value, scope: makeScope(ids, cap, minimum), margin_confirmed: false });
  }
  const invalidMinimum = minimum != null && cap != null && minimum > cap;
  return (
    <div className="campaign-offer-fields" style={{ ...campaignOfferTheme(colors), colorScheme: isDark ? 'dark' : 'light' }}>
      <div className="campaign-offer-grid">
        <CampaignOfferType value="product" disabled={disabled} onChange={onChange} />
        <label className="campaign-offer-field campaign-offer-product">
          <span>Producto</span>
          <select value={productValue} disabled={disabled} onChange={event => changeProduct(event.target.value)}>
            <option value="">Selecciona un producto</option>
            {[['natural', 'Personas naturales'], ['empresa', 'Empresas']].map(([type, label]) => {
              const group = offerProductsForAudience(available, type);
              const groups = groupedEggOffers(offerProductsForAudience(products, type))
                .filter(({ ids }) => ids.every(id => !excludedProducts.includes(id)));
              return group.length > 0 && (
                <optgroup key={type} label={label}>
                  {groups.map(({ title, ids }) => (
                    <option key={ids.join(',')} value={`grupo:${ids.join(',')}`}>{title}</option>
                  ))}
                  {group.map(product => <option key={product.id} value={String(product.id)}>{product.title}</option>)}
                </optgroup>
              );
            })}
          </select>
        </label>
        <label className="campaign-offer-field">
          <span>Precio por unidad ($)</span>
          <input type="number" min="1" step="1" disabled={disabled} value={offer.offer_price ?? ''} onChange={event => onChange({ offer_price: event.target.value === '' ? null : Number(event.target.value), margin_confirmed: false })} />
        </label>
        <label className="campaign-offer-field">
          <span>Vence</span>
          <input type="datetime-local" step="1" aria-label={`Vencimiento de oferta ${number} (hora de Chile)`} disabled={disabled} value={offerExpiryInput(offer.expires_at)} onChange={event => onChange({ expires_at: event.target.value || null })} />
          <small>Hora de Chile</small>
        </label>
        <label className="campaign-offer-field campaign-offer-minimum">
          <span>Compra mínima</span>
          <input type="number" min="1" step="1" placeholder="1" aria-invalid={invalidMinimum || undefined} disabled={disabled} value={minimum ?? ''} onChange={event => onChange({ scope: makeScope(groupIds, cap, event.target.value === '' ? null : Number(event.target.value)) })} />
          <small>Unidades para activar el precio</small>
        </label>
        <label className="campaign-offer-field">
          <span>Tope por cliente</span>
          <input type="number" min="1" step="1" placeholder="Sin tope" aria-invalid={invalidMinimum || undefined} disabled={disabled} value={cap ?? ''} onChange={event => onChange({ scope: makeScope(groupIds, event.target.value ? Number(event.target.value) : null, minimum) })} />
          <small>Máximo de unidades con oferta</small>
        </label>
      </div>
      {groupIds && <p className="campaign-offer-note">Puedes combinar colores. El mínimo y el tope cuentan entre todos.</p>}
      {offer.scope?.shipping && <p className="campaign-offer-note">
        {offer.scope.shipping.city} · Despacho ${offer.scope.shipping.fee.toLocaleString('es-CL')} · Gratis desde {offer.scope.shipping.free_from_units} bandejas de la campaña
      </p>}
      {invalidMinimum && <p className="campaign-offer-error" role="status">La compra mínima debe ser igual o menor al tope.</p>}
    </div>
  );
}

export function BroadcastPanel({ colors, testPhone, parentTemplates = [], frequencyAudience = null, repurchase = false, onBack = null }) {
  const [contacts,       setContacts]       = useState([]);
  const [sources,        setSources]        = useState(null);
  const [loading,        setLoading]        = useState(true);
  const [audienceError, setAudienceError] = useState('');
  const [audienceRefresh, setAudienceRefresh] = useState(0);
  const [search,         setSearch]         = useState('');
  const [detailJourneyId, setDetailJourneyId] = useState(null);
  const [purchaseAge, setPurchaseAge] = useState('all');
  const [leadSince, setLeadSince] = useState('');
  const [leadUntil, setLeadUntil] = useState('');
  const hasLeadDates = Boolean(leadSince || leadUntil);
  const invalidLeadDates = Boolean(leadSince && leadUntil && leadSince > leadUntil);
  const [customPurchaseDays, setCustomPurchaseDays] = useState('45');
  const [audienceType, setAudienceType] = useState('all');
  const [includeActiveOrders, setIncludeActiveOrders] = useState(false);
  const [purchaseDueToday, setPurchaseDueToday] = useState(null);
  const allowActiveOrders = includeActiveOrders && !purchaseDueToday;
  const [activeOrderPhones, setActiveOrderPhones] = useState(null);
  const [activeOrdersError, setActiveOrdersError] = useState(false);
  const [activeOrdersRetry, setActiveOrdersRetry] = useState(0);
  const checkingActiveOrders = !allowActiveOrders && activeOrderPhones === null;
  const [audienceSegment, setAudienceSegment] = useState('all');
  const [customOrderCount, setCustomOrderCount] = useState({ min: '', max: '' });
  const orderCountRange = audienceSegment === 'custom' ? parseOrderCountRange(customOrderCount) : null;
  const invalidOrderCountRange = audienceSegment === 'custom' && !orderCountRange;
  const [promotionalPricing, setPromotionalPricing] = useState('all');
  const [promotionalPricingPhones, setPromotionalPricingPhones] = useState(null);
  const [promotionalPricingError, setPromotionalPricingError] = useState(false);
  const [promotionalPricingRetry, setPromotionalPricingRetry] = useState(0);
  const checkingPromotionalPricing = promotionalPricing !== 'all' && promotionalPricingPhones === null;
  const [phoneListText, setPhoneListText] = useState('');
  const [limitCount, setLimitCount] = useState('');
  const [selected,       setSelected]       = useState(new Set());
  const [weeklyLeadPhones, setWeeklyLeadPhones] = useState(null);
  const [weeklyLeadSelection, setWeeklyLeadSelection] = useState(new Set());
  const [loadingWeeklyLeads, setLoadingWeeklyLeads] = useState(false);
  const [templates,      setTemplates]      = useState(parentTemplates);
  const [tplLoading,     setTplLoading]     = useState(parentTemplates.length === 0);
  const [selTpl,         setSelTpl]         = useState(parentTemplates[0] || null);
  const [previewIdx,     setPreviewIdx]     = useState(0);
  const [favMap,  setFavMap]  = useState({});    // telefono -> producto favorito
  const [varMap,  setVarMap]  = useState([]);    // fuente de datos por variable
  const [varText, setVarText] = useState([]);    // texto fijo por variable
  const [varPrefix, setVarPrefix] = useState([]); // texto fijo antes del dato dinámico
  const [varSuffix, setVarSuffix] = useState([]); // texto fijo después del dato dinámico
  const [varFallback, setVarFallback] = useState([]); // valor si el contacto no tiene el dato
  const [sendProgress, setSendProgress] = useState({ done: 0, total: 0 });
  const [sending,        setSending]        = useState(false);
  const [resumingCampaign, setResumingCampaign] = useState(null);
  const [editingCampaign, setEditingCampaign] = useState(null);
  const [excludeOrdersOnResume, setExcludeOrdersOnResume] = useState(true);
  const sendingRef = useRef(false);
  const stopSendingRef = useRef(false);
  const [sendingMethods, setSendingMethods] = useState([]);
  const [methodsLoading, setMethodsLoading] = useState(true);
  const [methodsError, setMethodsError] = useState('');
  const methodsRequestRef = useRef(false);
  const [sendingMethodKey, setSendingMethodKey] = useState(frequencyAudience ? 'evolution:pending' : 'kapso');
  const [directPacing, setDirectPacing] = useState({ intervalSeconds: 60, batchSize: 10, batchPauseSeconds: 300 });
  const [scheduledFor, setScheduledFor] = useState('');
  const scheduleLabel = (() => {
    try { return scheduledFor ? formatChile(fromChileInput(scheduledFor)) : ''; }
    catch { return 'Fecha u hora inválida'; }
  })();
  const [directMode, setDirectMode] = useState(frequencyAudience && !repurchase ? 'frequency' : 'instruction');
  const [manualReplies, setManualReplies] = useState(false);
  const [directInstruction, setDirectInstruction] = useState(frequencyAudience ? 'Redacta un seguimiento breve y cercano para consultar si necesita reponer su pedido. Usa su historial sin afirmar que ya se le acabó el producto ni inventar precios, descuentos, disponibilidad o fechas de entrega.' : '');
  const [campaignOffers, setCampaignOffers] = useState([]);
  const [campaignShippingEnabled, setCampaignShippingEnabled] = useState(false);
  const [campaignDeliveryFee, setCampaignDeliveryFee] = useState('1500');
  const [campaignFreeFrom, setCampaignFreeFrom] = useState('2');
  const [campaignMaxTrays, setCampaignMaxTrays] = useState('');
  const [drafting, setDrafting] = useState(false);
  const [draftProgress, setDraftProgress] = useState({ done: 0, total: 0 });
  const [draftReport, setDraftReport] = useState(null);
  const [draftPreview, setDraftPreview] = useState(null);
  const draftRunRef = useRef(0);
  const isDirect = sendingMethodKey.startsWith('evolution:');
  const isFrequency = isDirect && directMode === 'frequency';
  const canConfigureOffers = isDirect && !isFrequency && !repurchase;
  const messageReady = isDirect ? isFrequency || directInstruction.trim().length >= 10
    || (canConfigureOffers && campaignOffers.length > 0) : !!selTpl;
  const [waitSeconds, setWaitSeconds] = useState(0);
  const selectedMethod = sendingMethods.find(m => (m.channelId ? `evolution:${m.channelId}` : 'kapso') === sendingMethodKey);
  const loadSendingMethods = useCallback(async (background = false) => {
    if (methodsRequestRef.current) return;
    methodsRequestRef.current = true;
    if (!background) setMethodsLoading(true);
    setMethodsError('');
    try {
      const { data } = await api.get('/reengagement/sending-methods');
      setSendingMethods(data.methods || []);
      // Auto-select only an unambiguous Evolution connection, never fall back
      // to the official provider or silently switch an already chosen channel.
      if (frequencyAudience) setSendingMethodKey(current => current === 'evolution:pending' ? initialEvolutionMethod(data.methods || []) : current);
    } catch (error) {
      setMethodsError(error.response?.data?.error || 'No se pudieron cargar las conexiones.');
      setSendingMethods(current => current.map(method => ({ ...method, available: false })));
    } finally {
      methodsRequestRef.current = false;
      setMethodsLoading(false);
    }
  }, [frequencyAudience]);
  useEffect(() => {
    loadSendingMethods();
    const timer = setInterval(() => loadSendingMethods(true), 15000);
    return () => { clearInterval(timer); stopSendingRef.current = true; };
  }, [loadSendingMethods]);
  async function waitForNextSend(seconds) {
    for (let remaining = Math.ceil(seconds); remaining > 0 && !stopSendingRef.current; remaining--) {
      setWaitSeconds(remaining);
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    setWaitSeconds(0);
  }
  const [reviewPlan,     setReviewPlan]     = useState(null);
  const [reviewIdx,      setReviewIdx]      = useState(0);
  const [guidedReview,   setGuidedReview]   = useState(false);
  const [reviewedItems,  setReviewedItems]  = useState(new Set());

  const [offerProducts, setOfferProducts] = useState([]);
  const [offerProductsError, setOfferProductsError] = useState('');
  const [offerProductsLoading, setOfferProductsLoading] = useState(false);
  const campaignOfferProducts = offerProductsForAudience(offerProducts, audienceType);
  const reviewEntry = reviewPlan?.entries?.[reviewIdx];
  const reviewSnapshot = reviewEntry ? offersSnapshot(reviewEntry) : null;
  const reviewNeedsCheck = reviewEntry ? offersList(reviewEntry).some((offer, k) => !offerCheckAt(reviewEntry, k)) : false;
  async function loadOfferProducts() {
    setOfferProductsLoading(true);
    setOfferProductsError('');
    try {
      const { data } = await api.get('/products');
      setOfferProducts(offerCatalog(data));
    } catch (error) {
      setOfferProducts([]);
      setOfferProductsError(error.response?.data?.error || 'No se pudo cargar el catálogo. Reintenta antes de autorizar.');
    } finally { setOfferProductsLoading(false); }
  }
  useEffect(() => {
    if (canConfigureOffers || reviewPlan?.sendingProvider === 'evolution' || editingCampaign !== null) loadOfferProducts();
  }, [canConfigureOffers, reviewPlan?.sendingProvider, editingCampaign]);
  // Valida en tiempo real las ofertas del mensaje que se está revisando (mismas reglas que el envío).
  useEffect(() => {
    if (!reviewNeedsCheck) return undefined;
    const idx = reviewIdx;
    const snapshot = reviewSnapshot;
    const offers = offersList(reviewEntry);
    const timer = setTimeout(async () => {
      let results;
      try {
        const { data } = await api.post('/reengagement/offers/validate', { offers });
        results = data.results || [];
      } catch {
        results = offers.map(() => ({ ok: false, missing: [], errors: ['No se pudo validar la oferta. Reintenta.'], warnings: [] }));
      }
      setReviewPlan(plan => plan ? setEntryOfferChecks(plan, idx, results, snapshot) : plan);
    }, 350);
    return () => clearTimeout(timer);
  }, [reviewSnapshot, reviewIdx, reviewNeedsCheck]);

  function offerCheckAt(entry, k) {
    const check = entry.offerChecks?.[k];
    return check && check.key === offerKey(offersList(entry)[k]) ? check : null;
  }

  function updateEntryOffer(idx, k, patch) {
    invalidateDraftApproval(idx);
    setReviewPlan(plan => {
      const offers = offersList(plan.entries[idx]).map((offer, n) => n === k ? { ...offer, ...patch } : offer);
      return setEntryOffers(plan, idx, offers);
    });
  }

  function addEntryOffer(idx) {
    invalidateDraftApproval(idx);
    setReviewPlan(plan => {
      const entry = plan.entries[idx];
      const offers = offersList(entry);
      if (offers.length >= MAX_OFFERS_PER_RECIPIENT) return plan;
      return setEntryOffers(plan, idx, [...offers, { product_id: '', offer_price: null, expires_at: null, scope: 'all_units', recipients: [entry.item.phone], margin_confirmed: false }]);
    });
  }

  function removeEntryOffer(idx, k) {
    invalidateDraftApproval(idx);
    setReviewPlan(plan => setEntryOffers(plan, idx, offersList(plan.entries[idx]).filter((_, n) => n !== k)));
  }

  function invalidateDraftApproval(index) {
    setReviewedItems(previous => {
      const next = new Set(previous);
      next.delete(index);
      return next;
    });
  }

  // Valida todas las ofertas del plan en bloques de 500 (límite del servidor) y guarda cada resultado.
  async function validatePlanOffers(plan) {
    const jobs = plan.entries.map((entry, idx) => ({ idx, snapshot: offersSnapshot(entry), offers: offersList(entry) })).filter(job => job.offers.length);
    const flat = jobs.flatMap(job => job.offers.map((offer, k) => ({ idx: job.idx, k, offer })));
    const byEntry = {};
    for (let start = 0; start < flat.length; start += 500) {
      const chunk = flat.slice(start, start + 500);
      const { data } = await api.post('/reengagement/offers/validate', { offers: chunk.map(c => c.offer) });
      chunk.forEach((c, n) => {
        if (!byEntry[c.idx]) byEntry[c.idx] = [];
        byEntry[c.idx][c.k] = data.results?.[n] || { ok: false, missing: [], errors: ['Sin respuesta de validación'], warnings: [] };
      });
    }
    setReviewPlan(current => current ? jobs.reduce((p, job) => setEntryOfferChecks(p, job.idx, byEntry[job.idx] || [], job.snapshot), current) : current);
  }

  async function applyOfferEverywhere(idx, k) {
    const fields = offersList(reviewPlan.entries[idx])[k];
    if (!fields) return;
    const product = offerProducts.find(item => String(item.id) === String(fields.product_id));
    const broad = isOrderDiscount(fields);
    if (!broad && !product) return;
    const business = broad ? reviewPlan.entries[idx].contact?.client_type === 'empresa' : product.is_business === true;
    const next = applyOfferToAll(reviewPlan, fields, contact => business === (contact?.client_type === 'empresa'));
    setReviewPlan(next);
    setReviewedItems(previous => new Set([...previous].filter(index => next.entries[index] === reviewPlan.entries[index])));
    try {
      await validatePlanOffers(next);
      showToast('Oferta aplicada a los destinatarios del mismo tipo', 'success');
    } catch {
      showToast('No se pudo validar la oferta para los destinatarios', 'error');
    }
  }

  function offerStatusText(entry, k) {
    const check = offerCheckAt(entry, k);
    if (!check) return 'Validando…';
    if (check.ok) return '✓ Oferta válida';
    const missing = (check.missing || []).filter(f => f !== 'margin_confirmed' || !(check.warnings || []).length).map(f => OFFER_FIELD_LABELS[f] || f);
    const parts = [];
    if (missing.length) parts.push(`Faltan: ${missing.join(', ')}`);
    if ((check.errors || []).length) parts.push(check.errors.join('; '));
    return parts.join(' · ') || 'Oferta incompleta';
  }
  const [results,        setResults]        = useState(null);
  const [toast,          setToast]          = useState(null);
  const [testMode,       setTestMode]       = useState(false);
  const [testPhoneInput, setTestPhoneInput] = useState(testPhone || '');
  const TEST_PHONE = testPhoneInput.trim();
  const [campaigns, setCampaigns] = useState([]);
  const [campaignsLoading, setCampaignsLoading] = useState(true);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyDate, setHistoryDate] = useState('');
  const [campaignExclusion, setCampaignExclusion] = useState(null);
  const campaignExclusionBlocked = Boolean(campaignExclusion && !campaignExclusion.phones);
  const selectingCampaignExclusion = campaignExclusionBlocked && !campaignExclusion.error;
  const campaignExclusionButton = ui.btn(colors, 'secondary', { padding: '5px 9px', fontSize: 12, whiteSpace: 'normal' });
  const [salesStatus, setSalesStatus] = useState({});
  const campaignRequest = useRef(0);
  const [expandedCampaign, setExpandedCampaign] = useState(null);
  const [campaignRecipients, setCampaignRecipients] = useState([]);
  const [paymentRetryPhones, setPaymentRetryPhones] = useState(new Set());
  const [followUpPreview, setFollowUpPreview] = useState(null);
  const [followUpBusy, setFollowUpBusy] = useState(false);
  const [statusCheckCampaign, setStatusCheckCampaign] = useState(null);
  const [filterProducts, setFilterProducts] = useState([]);
  const [filterProductTypes, setFilterProductTypes] = useState([]);
  const [prodTerm, setProdTerm] = useState(''); // Búsqueda libre propuesta por el planificador.
  const [prodPhones, setProdPhones] = useState(null);
  const productLabels = [...filterProductTypes.map(type => type.label), ...filterProducts.map(p => p.title)];
  const productLabel = productLabels.join(', ') || prodTerm;
  const [deliveryPhones, setDeliveryPhones] = useState(null); // no entregados en la ruta de ayer
  const [deliveryCases, setDeliveryCases] = useState(new Map());
  const [deliveryBusy, setDeliveryBusy] = useState(false);
  const [journeyOpen, setJourneyOpen] = useState(false);
  const [journeyBusy, setJourneyBusy] = useState(false);
  const [journeys, setJourneys] = useState([]);
  const [journeyName, setJourneyName] = useState('');
  const [journeyObjective, setJourneyObjective] = useState('promocion');
  const [journeyCooldown, setJourneyCooldown] = useState(48);
  const [journeySteps, setJourneySteps] = useState([]);
  const [journeyPrompt, setJourneyPrompt] = useState('');
  const [journeyPlanning, setJourneyPlanning] = useState(false);
  const [journeyPlanInfo, setJourneyPlanInfo] = useState(null);
  const [contactOrders, setContactOrders] = useState(null);
  const [contactOrdersLoading, setContactOrdersLoading] = useState(false);
  const [contactOrdersError, setContactOrdersError] = useState('');

  const showToast = (msg, type = 'success') => {
    setToast({ msg, type });
    setTimeout(() => setToast(null), 5000);
  };

  useEffect(() => () => { draftRunRef.current++; }, []);

  // A change in audience, instruction or sender invalidates in-flight drafts.
  useEffect(() => {
    draftRunRef.current++;
    setDrafting(false);
    setDraftReport(null);
    setDraftPreview(null);
    setReviewPlan(null);
    setReviewedItems(new Set());
  }, [directInstruction, directMode, selected, search, audienceType, audienceSegment, customOrderCount, purchaseAge, leadSince, leadUntil,
    customPurchaseDays, prodPhones, deliveryPhones, sendingMethodKey, testMode, testPhoneInput, includeActiveOrders,
    promotionalPricing, promotionalPricingPhones, purchaseDueToday, campaignOffers, campaignShippingEnabled,
    campaignDeliveryFee, campaignFreeFrom, campaignMaxTrays, weeklyLeadPhones, weeklyLeadSelection, campaignExclusion]);

  async function openContactOrders(event, contact) {
    event.stopPropagation();
    setContactOrders({ contact, data: null });
    setContactOrdersLoading(true);
    setContactOrdersError('');
    try {
      const response = await api.get(`/orders/history/${encodeURIComponent(contact.phone)}`);
      setContactOrders({ contact, data: response.data?.data || null });
    } catch (error) {
      setContactOrdersError(error.response?.data?.error || 'No se pudieron cargar los pedidos.');
    } finally {
      setContactOrdersLoading(false);
    }
  }

  useEffect(() => {
    if (!contactOrders) return undefined;
    const closeOnEscape = event => {
      if (event.key === 'Escape') setContactOrders(null);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [contactOrders]);

  const loadCampaigns = useCallback(() => {
    const request = ++campaignRequest.current;
    setCampaignsLoading(true);
    return api.get('/reengagement/campaigns', { params: {
      limit: historyOpen && historyDate ? 100 : 50,
      includeSales: historyOpen ? 'true' : undefined,
      date: historyOpen && historyDate ? historyDate : undefined,
    } })
      .then(res => {
        const rows = res.data.campaigns || [];
        if (request === campaignRequest.current) {
          setCampaigns(rows);
          setSalesStatus({ windowHours: res.data.salesWindowHours, unavailable: res.data.salesUnavailable });
        }
        return rows;
      })
      .catch(() => {
        if (request === campaignRequest.current && historyOpen) setSalesStatus({ unavailable: true });
      })
      .finally(() => {
        if (request === campaignRequest.current) setCampaignsLoading(false);
      });
  }, [historyOpen, historyDate]);

  useEffect(() => { loadCampaigns(); }, [loadCampaigns]);

  const templateVariableModes = useCallback((templateName) => {
    const template = templates.find(item => item.name === templateName);
    const body = getBodyComponent(template)?.text || '';
    return getTemplateVariables(body).map(() => 'first_name');
  }, [templates]);

  const loadJourneys = useCallback(async () => {
    try {
      const { data } = await api.get('/reengagement/journeys');
      setJourneys(data.journeys || []);
    } catch { setJourneys([]); }
  }, []);

  async function selectCampaignExclusion(campaign) {
    setHistoryOpen(false);
    setCampaignExclusion({ campaign, phones: null });
    setPreviewIdx(0);
    try {
      const { data } = await api.get(`/reengagement/campaigns/${campaign.id}/excluded-phones`);
      if (!Array.isArray(data.phones)) throw new Error('Respuesta inválida');
      setCampaignExclusion({ campaign, phones: new Set(data.phones) });
    } catch {
      setCampaignExclusion({ campaign, phones: null, error: true });
    }
  }

  function isExcludedByCampaign(phone) {
    const digits = String(phone || '').trim().split('@')[0].split(':')[0].replace(/\D/g, '').replace(/^00(?=[1-9])/, '');
    return campaignExclusion?.phones?.has(normPhone(digits)) ?? false;
  }

  function openJourneyBuilder() {
    const firstTemplate = selTpl?.name || templates[0]?.name || '';
    setJourneyName('');
    setJourneyObjective('promocion');
    setJourneyCooldown(48);
    setJourneyPrompt('');
    setJourneyPlanInfo(null);
    setJourneySteps(firstTemplate ? [{
      templateName: firstTemplate, waitHours: 0, triggerCondition: 'always',
      variableModes: templateVariableModes(firstTemplate),
    }] : []);
    setJourneyOpen(true);
    loadJourneys();
  }

  function matchesPromotionalPricing(contact) {
    return promotionalPricing === 'all' || (promotionalPricingPhones !== null &&
      promotionalPricingPhones.has(normPhone(contact.phone)) === (promotionalPricing === 'with'));
  }

  function contactMatchesPlan(contact, planAudience, productPhones = null, incidentPhones = null) {
    if (!matchesLeadDateRange(contact, leadSince, leadUntil)) return false;
    if (!matchesPurchaseDueToday(contact)) return false;
    if (!matchesPromotionalPricing(contact)) return false;
    if (planAudience.type === 'natural' && contact.client_type === 'empresa') return false;
    if (planAudience.type === 'empresa' && contact.client_type !== 'empresa') return false;
    if (!matchesAudienceSegment(contact, planAudience.segment, planAudience.orderCountRange)) return false;
    if (planAudience.purchaseDays && !matchesPurchaseAge(contact, String(planAudience.purchaseDays))) return false;
    if (productPhones && !productPhones.has(normPhone(contact.phone))) return false;
    if (incidentPhones && !incidentPhones.has(normPhone(contact.phone))) return false;
    return true;
  }

  async function generateJourneyPlan() {
    if (journeyPrompt.trim().length < 10) {
      showToast('Describe la campaña con un poco más de detalle', 'error');
      return;
    }
    setJourneyPlanning(true);
    try {
      const { data } = await api.post('/reengagement/journeys/plan', {
        instruction: journeyPrompt.trim(),
        currentAudience: {
          type: audienceType, segment: audienceSegment,
          ...(orderCountRange && { orderCountRange }),
          purchaseDays: purchaseAge === 'all' ? null : Number(purchaseDays),
          product: prodTerm || null, products: productLabels,
          deliveryIncidentsOnly: !!deliveryPhones,
          selectedCount: audience.length,
        },
      });
      const plan = data.plan;
      if (hasLeadDates) {
        plan.audience = { ...plan.audience, segment: 'lead', purchaseDays: null, orderCountRange: null };
      }
      const keepProducts = plan.audience.keepSelectedProducts && productLabels.length > 0;
      let plannedProductPhones = keepProducts ? prodPhones : null;
      if (!keepProducts && plan.audience.product) {
        const productResult = await api.get(`/contacts/by-product?q=${encodeURIComponent(plan.audience.product)}`);
        plannedProductPhones = new Set((productResult.data.phones || []).map(normPhone));
      }
      let plannedDeliveryPhones = null;
      let plannedDeliveryCases = new Map();
      if (plan.audience.deliveryIncidentsOnly) {
        const deliveryResult = await api.get('/contacts/delivery-audience?scope=yesterday');
        plannedDeliveryCases = new Map();
        for (const incident of deliveryResult.data.incidents || []) {
          const phone = normPhone(incident.phone);
          if (!phone) continue;
          const current = plannedDeliveryCases.get(phone) || { reason: incident.reason, orderLabels: [], incidents: [] };
          if (incident.order_label && !current.orderLabels.includes(incident.order_label)) current.orderLabels.push(incident.order_label);
          current.incidents.push(incident);
          plannedDeliveryCases.set(phone, current);
        }
        plannedDeliveryPhones = new Set(plannedDeliveryCases.keys());
      }

      setJourneyName(plan.name);
      setJourneyObjective(plan.objective);
      setJourneyCooldown(plan.cooldownHours);
      setJourneySteps(plan.steps);
      setAudienceType(plan.audience.type);
      setAudienceSegment(plan.audience.segment);
      if (plan.audience.segment === 'custom') {
        setCustomOrderCount({
          min: String(plan.audience.orderCountRange?.min ?? ''),
          max: String(plan.audience.orderCountRange?.max ?? ''),
        });
      }
      setPurchaseAge(plan.audience.purchaseDays ? 'custom' : 'all');
      if (plan.audience.purchaseDays) setCustomPurchaseDays(String(plan.audience.purchaseDays));
      if (!keepProducts) {
        setFilterProducts([]);
        setFilterProductTypes([]);
      }
      setProdTerm(keepProducts ? '' : plan.audience.product || '');
      setProdPhones(plannedProductPhones);
      setDeliveryPhones(plannedDeliveryPhones);
      setDeliveryCases(plannedDeliveryCases);
      const plannedContacts = contacts.filter(contact => contactMatchesPlan(contact, plan.audience, plannedProductPhones, plannedDeliveryPhones));
      setSelected(new Set(plannedContacts.map(contact => contact.phone)));
      setPreviewIdx(0);
      setJourneyPlanInfo({ ...plan, calculatedAudience: plannedContacts.length });
      showToast(`Propuesta preparada para ${plannedContacts.length} contacto(s). Revísala antes de activarla.`);
    } catch (error) {
      showToast(error.response?.data?.error || 'No se pudo preparar la campaña con IA', 'error');
    } finally {
      setJourneyPlanning(false);
    }
  }

  function updateJourneyStep(index, patch) {
    setJourneySteps(current => current.map((step, stepIndex) => stepIndex === index ? { ...step, ...patch } : step));
  }

  function changeJourneyTemplate(index, templateName) {
    updateJourneyStep(index, { templateName, variableModes: templateVariableModes(templateName) });
  }

  function addJourneyStep() {
    const templateName = templates[0]?.name || '';
    setJourneySteps(current => [...current, {
      templateName, waitHours: 24, triggerCondition: 'no_reply', variableModes: templateVariableModes(templateName),
    }]);
  }

  function updateJourneyVariable(stepIndex, variableIndex, value) {
    setJourneySteps(current => current.map((step, index) => {
      if (index !== stepIndex) return step;
      const modes = [...(step.variableModes || [])];
      modes[variableIndex] = value;
      return { ...step, variableModes: modes };
    }));
  }

  async function saveJourney(activate = false) {
    if (!checkPurchaseDueDate()) return;
    if (!journeyName.trim()) { showToast('Ponle un nombre a la secuencia', 'error'); return; }
    if (!journeySteps.length || journeySteps.some(step => !step.templateName)) { showToast('Cada paso necesita un template', 'error'); return; }
    if (journeySteps.some(step => (step.variableModes || []).some(mode => typeof mode === 'object' && mode.mode === 'fixed' && !String(mode.value || '').trim()))) {
      showToast('Completa las variables marcadas como texto fijo antes de guardar', 'error'); return;
    }
    if (!audience.length) { showToast('Selecciona el público antes de crear la secuencia', 'error'); return; }
    setJourneyBusy(true);
    try {
      const payload = {
        name: journeyName.trim(), objective: journeyObjective, cooldownHours: Number(journeyCooldown) || 0,
        audienceFilters: {
          purchaseAge, purchaseDays, audienceType, audienceSegment, promotionalPricing, product: productLabel || null,
          ...(leadSince ? { leadSince } : {}),
          ...(leadUntil ? { leadUntil } : {}),
          ...(orderCountRange && { orderCountRange }),
          products: filterProducts.map(({ id, title }) => ({ id, title })),
          productTypes: filterProductTypes,
          excludeCompanies: audienceType === 'natural', deliveryIncidentsOnly: !!deliveryPhones,
          ...(purchaseDueToday ? { purchaseDueDate: purchaseDueToday.asOf } : {}),
          selectedCount: audience.length,
        },
        recipients: audience.map(contact => ({ phone: contact.phone, name: contact.name })),
        steps: journeySteps,
        stopOnReply: true, stopOnOrder: true, stopOnHuman: true,
      };
      const { data } = await api.post('/reengagement/journeys', payload);
      if (activate) {
        const activated = await api.post(`/reengagement/journeys/${data.journey.id}/activate`, {});
        const excluded = Number(activated.data.excluded || 0);
        showToast(`Secuencia activada para ${activated.data.active} contacto(s)${excluded ? ` · ${excluded} excluidos por seguridad` : ''}`);
      } else {
        showToast('Secuencia guardada como borrador');
      }
      await loadJourneys();
      setJourneyOpen(false);
    } catch (error) {
      showToast(error.response?.data?.error || 'No se pudo guardar la secuencia', 'error');
    } finally { setJourneyBusy(false); }
  }

  async function changeJourneyStatus(journey, action, retryExcluded = false) {
    try {
      const { data } = await api.post(`/reengagement/journeys/${journey.id}/${action}`, { retryExcluded });
      showToast(action === 'pause' ? 'Secuencia pausada' : `Secuencia activada para ${data.active || journey.active_count || 0} contacto(s)`);
      await loadJourneys();
    } catch (error) { showToast(error.response?.data?.error || 'No se pudo cambiar la secuencia', 'error'); }
  }

  useEffect(() => {
    if (!historyOpen) return undefined;
    const closeOnEscape = event => {
      if (event.key === 'Escape') setHistoryOpen(false);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [historyOpen]);

  useEffect(() => {
    if (!historyOpen && !campaigns.some(c => c.server_managed && c.status === 'processing')) return undefined;
    const timer = setInterval(() => { loadCampaigns(); }, 10000);
    return () => clearInterval(timer);
  }, [historyOpen, campaigns.some(c => c.server_managed && c.status === 'processing'), loadCampaigns]);

  async function stopServerCampaign(campaign, edit = false) {
    try {
      const { data } = await api.post(`/reengagement/campaigns/${campaign.id}/stop`);
      const campaigns = await loadCampaigns();
      if (edit && data.campaign.status === 'interrupted'
        && campaigns?.some(row => row.id === campaign.id && Number(row.queue_pending_count) > 0)) setEditingCampaign(campaign.id);
      showToast('Pendientes detenidos. Un mensaje que ya estaba en envío puede terminar.');
    } catch (error) { showToast(error.response?.data?.error || 'No se pudo detener el lote', 'error'); }
  }

  async function resumeServerCampaign(campaign) {
    if (resumingCampaign !== null) return;
    setResumingCampaign(campaign.id);
    try {
      const { data } = await api.post(`/reengagement/campaigns/${campaign.id}/resume`, {
        excludeOrdersThisWeek: excludeOrdersOnResume,
        leaveUncertain: Number(campaign.queue_unknown_count) > 0,
      });
      const held = data.heldForReview ? ` ${data.heldForReview} quedan por revisar.` : '';
      showToast(data.alreadyRunning ? 'La campaña ya está en curso.' : `Campaña reanudada: ${data.pending} pendientes.${held}${excludeOrdersOnResume ? ' Se excluirán los pedidos de esta semana.' : ''}`);
      await loadCampaigns();
    } catch (error) { showToast(error.response?.data?.error || 'No se pudo reanudar la campaña', 'error'); }
    finally { setResumingCampaign(null); }
  }

  async function toggleCampaignDetails(campaign) {
    const campaignId = campaign.id;
    if (String(expandedCampaign) === String(campaignId)) {
      setExpandedCampaign(null);
      setCampaignRecipients([]);
      setFollowUpPreview(null);
      return;
    }
    setExpandedCampaign(campaignId);
    setCampaignRecipients([]);
    setFollowUpPreview(null);
    try {
      if (campaign.status === 'paused_payment' && Number(campaign.accepted_count || 0) > 0) {
        setStatusCheckCampaign(campaignId);
        try {
          const { data: verified } = await api.post(`/reengagement/campaigns/${campaignId}/reconcile-statuses`, {});
          if (verified.checked > 0) {
            showToast(`Estados verificados con Meta: ${verified.checked}${verified.failed ? ` · ${verified.failed} fallidos confirmados` : ''}.`);
            await loadCampaigns();
          }
        } catch (error) {
          showToast(error.response?.data?.error || 'No se pudieron verificar todos los estados con Meta', 'error');
        } finally {
          setStatusCheckCampaign(null);
        }
      }
      const { data } = await api.get(`/reengagement/campaigns/${campaignId}`);
      setCampaignRecipients(data.recipients || []);
    } catch {
      showToast('No se pudo cargar el detalle de esta campaña', 'error');
    }
  }

  async function preparePaymentRetry(campaign) {
    setFollowUpBusy(true);
    try {
      const { data } = await api.get(`/reengagement/campaigns/${campaign.id}/payment-retry-preview`);
      const retryItems = data.items || [];
      const template = parentTemplates.find(item => item.name === campaign.template_name) || data.template;
      if (!retryItems.length) throw new Error('No encontramos destinatarios 131042 con variables recuperables para reintentar');
      if (!template) throw new Error(`El template ${campaign.template_name} ya no está disponible en Meta`);
      setSelTpl(template);
      const retryPhones = new Set(retryItems.map(item => normPhone(item.phone)));
      setSelected(new Set(contacts.filter(contact => retryPhones.has(normPhone(contact.phone))).map(contact => contact.phone)));
      setPaymentRetryPhones(retryPhones);
      setReviewIdx(0);
      setGuidedReview(false);
      setReviewedItems(new Set());
      setReviewPlan({
        templateName: campaign.template_name,
        entries: retryItems.map(item => ({
          contact: contacts.find(contact => normPhone(contact.phone) === normPhone(item.phone))
            || { phone: item.phone, name: item.contactName || 'Cliente' },
          values: {},
          previewText: item.previewText,
          item,
        })),
        testMode: false,
        testPhone: null,
        paymentRetry: true,
        sendingProvider: sendingMethods.find(m => ['meta', 'kapso'].includes(m.provider) && m.available)?.provider || campaign.sending_provider,
        sendingChannelId: null,
        sendingLabel: 'WhatsApp · API oficial',
        sourceCampaignId: campaign.id,
        createdAt: Date.now(),
      });
      setHistoryOpen(false);
      const excluded = data.excluded?.length || 0;
      showToast(`${retryItems.length} fallido${retryItems.length === 1 ? '' : 's'} por pago preparados con su mensaje original${excluded ? ` · ${excluded} requieren revisión manual` : ''}.`);
    } catch (error) {
      showToast(error.response?.data?.error || error.message || 'No se pudo preparar el reintento', 'error');
    } finally {
      setFollowUpBusy(false);
    }
  }

  async function previewFollowUp(campaignId) {
    setFollowUpBusy(true);
    try {
      const { data } = await api.get(`/reengagement/campaigns/${campaignId}/follow-up-preview`);
      setFollowUpPreview({ campaignId, ...data });
    } catch (error) {
      showToast(error.response?.data?.error || 'No se pudo evaluar el seguimiento', 'error');
    } finally { setFollowUpBusy(false); }
  }

  function prepareSegmentedFollowUp(campaign, segment, templateName) {
    const template = templates.find(item => item.name === templateName);
    if (!template) {
      showToast(`No está disponible el template aprobado ${templateName}`, 'error');
      return;
    }
    const kapsoMethod = sendingMethods.find(method => ['kapso', 'meta'].includes(method.provider) && method.available);
    if (!kapsoMethod) {
      showToast('WhatsApp oficial no está conectado para revisar esta campaña', 'error');
      return;
    }
    const recipients = (followUpPreview?.recipients || [])
      .filter(item => item.eligible && item.recencySegment === segment);
    if (!recipients.length) {
      showToast('No hay clientes en este grupo', 'error');
      return;
    }

    const bodyComp = getBodyComponent(template);
    const variableNumbers = getTemplateVariables(bodyComp?.text || '');
    const modes = templateName === 'producto_favorito_repeticion' ? ['name', 'fav'] : ['name'];
    const entries = recipients.map(recipient => {
      const contact = contacts.find(item => normPhone(item.phone) === normPhone(recipient.phone)) || {
        phone: recipient.phone,
        name: recipient.contactName || 'Cliente',
        last_order_at: recipient.lastOrderAt,
      };
      const values = Object.fromEntries(variableNumbers.map((number, index) => {
        const mode = modes[index] || 'name';
        if (mode === 'fav') return [number, favProduct(contact.phone) || 'tu producto habitual'];
        return [number, toTitleCase((contact.name || recipient.contactName || 'Cliente').split(' ')[0])];
      }));
      const components = buildBodyTemplateComponent(bodyComp?.text || '', values);
      const previewText = renderTemplate(bodyComp?.text || '', values);
      return {
        contact,
        values,
        previewText,
        item: {
          phone: recipient.phone,
          originalPhone: recipient.phone,
          templateName: template.name,
          languageCode: template.language || 'es',
          components,
          contactName: contact.name || recipient.contactName || 'Cliente',
          previewText,
        },
      };
    });

    setSelected(new Set(entries.map(entry => entry.contact.phone)));
    setReviewIdx(0);
    setGuidedReview(false);
    setReviewedItems(new Set());
    setReviewPlan({
      templateName: template.name,
      entries,
      sendingProvider: kapsoMethod.provider,
      sendingChannelId: kapsoMethod.channelId || null,
      sendingLabel: kapsoMethod.label,
      audienceLabel: segment === 'over_30'
        ? 'Leyeron, no respondieron ni compraron · última compra hace 30 días o más'
        : 'Leyeron, no respondieron ni compraron · última compra hace 7–29 días',
      sourceCampaignId: campaign.id,
      testMode: false,
      testPhone: null,
      createdAt: Date.now(),
    });
    setHistoryOpen(false);
  }

  async function scheduleFollowUp(campaign) {
    setFollowUpBusy(true);
    try {
      const { data } = await api.post(`/reengagement/campaigns/${campaign.id}/follow-up`, {
        templateName: campaign.template_name,
        languageCode: 'es',
      });
      const when = new Date(data.job.scheduled_for).toLocaleString('es-CL', { dateStyle: 'short', timeStyle: 'short' });
      showToast(`Seguimiento programado para ${data.eligible} personas · ${when}`);
      setFollowUpPreview(previous => previous ? { ...previous, scheduled: true, job: data.job } : previous);
    } catch (error) {
      showToast(error.response?.data?.error || 'No se pudo programar el seguimiento', 'error');
    } finally { setFollowUpBusy(false); }
  }

  useEffect(() => {
    const controller = new AbortController();
    setActiveOrdersError(false);
    api.get('/reengagement/active-order-phones', { signal: controller.signal }).then(({ data }) => {
      if (controller.signal.aborted) return;
      if (!Array.isArray(data?.phones)) throw new Error('No se recibió la lista de pedidos vigentes');
      setActiveOrderPhones(new Set(data.phones));
    }).catch(() => {
      if (!controller.signal.aborted) setActiveOrdersError(true);
    });
    return () => controller.abort();
  }, [activeOrdersRetry]);

  const filterByPromotionalPricing = promotionalPricing !== 'all';
  useEffect(() => {
    if (!filterByPromotionalPricing) return;
    const controller = new AbortController();
    setPromotionalPricingError(false);
    setPromotionalPricingPhones(null);
    api.get('/reengagement/promotional-pricing-phones', { signal: controller.signal }).then(({ data }) => {
      if (controller.signal.aborted) return;
      if (!Array.isArray(data?.phones)) throw new Error('No se recibió la lista de precios promocionales');
      setPromotionalPricingPhones(new Set(data.phones.map(normPhone)));
    }).catch(() => {
      if (!controller.signal.aborted) setPromotionalPricingError(true);
    });
    return () => controller.abort();
  }, [filterByPromotionalPricing, promotionalPricingRetry, audienceRefresh]);

  // Cargar contactos y templates en paralelo
  useEffect(() => {
    if (frequencyAudience) {
      const controller = new AbortController();
      setLoading(true);
      setAudienceError('');
      setContacts([]);
      setSelected(new Set());
      api.get(repurchase ? '/dashboard/repurchase' : '/clientes/all', { params: repurchase ? undefined : { view: 'frequency' }, signal: controller.signal, timeout: 60000 })
        .then(({ data }) => {
          if (controller.signal.aborted) return;
          const chosen = new Set(frequencyAudience);
          const list = repurchase
            ? data.data.queue.filter(row => !row.holdReason && chosen.has(row.phone)).map(row => ({ ...row, contact_type: 'customer', opt_out: false, total_orders: row.orders, last_order_at: row.deliveryAt, source: 'recompra' }))
            : frequencyBroadcastContacts(data.customers, frequencyAudience);
          if (!repurchase && (!data.success || !Array.isArray(data.customers))) throw new Error('Respuesta invalida');
          setContacts(list);
          setSelected(new Set(list.map(contact => contact.phone)));
        })
        .catch(() => { if (!controller.signal.aborted) setAudienceError('No se pudo verificar la selección. Reintenta antes de preparar el envío.'); })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
      return () => controller.abort();
    }
    // Dedup + backfill + normalizar nombres, luego cargar la lista
    api.post('/contacts/dedup-phones').catch(() => {});
    api.post('/contacts/backfill-shopify').catch(() => {});
    api.post('/contacts/normalize-names')
      .catch(() => {})
      .finally(() => {
        api.get('/contacts/broadcast')
          .then(res => {
            const list = res.data.contacts || [];
            setContacts(list);
            setSources(res.data.sources || null);
            setSelected(new Set(list.map(c => c.phone)));
          })
          .catch(() => setContacts([]))
          .finally(() => setLoading(false));
      });

    // Solo cargar templates si el padre no los pasó
    if (parentTemplates.length === 0) {
      // Intentar /reengagement/templates primero; si falla o devuelve vacío, usar /api/templates
      const loadTpls = () =>
        api.get('/reengagement/templates')
          .then(r => {
            const tpls = r.data.data || r.data.templates || [];
            if (tpls.length > 0) return tpls;
            // fallback: traer todos los templates y filtrar APPROVED
            return api.get('/api/templates').then(r2 =>
              (r2.data.data || []).filter(t => !t.status || t.status === 'APPROVED' || t.status === 'approved')
            ).catch(() => []);
          })
          .catch(() =>
            // fallback directo si el primer endpoint falla
            api.get('/api/templates').then(r2 =>
              (r2.data.data || []).filter(t => !t.status || t.status === 'APPROVED' || t.status === 'approved')
            ).catch(() => [])
          );

      loadTpls().then(tpls => {
        setTemplates(tpls);
        if (tpls.length > 0) setSelTpl(tpls[0]);
      }).finally(() => setTplLoading(false));
    }
    // si ya vienen del padre, tplLoading ya es false
  }, [frequencyAudience, repurchase, audienceRefresh]);

  // Producto favorito por cliente (para rellenar variables de template)
  useEffect(() => {
    api.get('/contacts/favorite-products').then(r => setFavMap(r.data?.favorites || {})).catch(() => {});
  }, []);

  const tplBody = getBodyComponent(selTpl);
  const tplVars = getTemplateVariables(tplBody?.text || '');
  const tplVarCount = tplVars.length;

  // Al cambiar de template, resetear el mapeo de variables (1=Nombre, resto=Producto favorito)
  useEffect(() => {
    setVarMap(Array.from({ length: tplVarCount }, (_, i) => (i === 0 ? 'name' : 'fav')));
    setVarText(Array.from({ length: tplVarCount }, () => ''));
    setVarPrefix(Array.from({ length: tplVarCount }, () => ''));
    setVarSuffix(Array.from({ length: tplVarCount }, () => ''));
    setVarFallback(Array.from({ length: tplVarCount }, () => ''));
    setReviewPlan(null);
    setGuidedReview(false);
    setReviewedItems(new Set());
  }, [selTpl?.name, tplVarCount]);

  function favProduct(phone) { return favMap[normPhone(phone)] || ''; }
  function defaultFallback(mode) {
    if (mode === 'name' || mode === 'full_name') return 'Cliente';
    if (mode === 'fav') return 'tu producto habitual';
    if (mode === 'since_order') return 'un tiempo';
    if (mode === 'last_order_date') return 'hace un tiempo';
    if (mode === 'orders_count') return '0';
    if (mode === 'delivery_reason') return 'no pudimos completar la entrega';
    if (mode === 'delivery_order') return 'tu pedido';
    return '';
  }
  function varValue(i, contact) {
    const mode = varMap[i] || (i === 0 ? 'name' : 'fav');
    let v;
    if (mode === 'name') v = toTitleCase((contact?.name || 'Cliente').split(' ')[0]);
    else if (mode === 'full_name') v = toTitleCase(contact?.name || 'Cliente');
    else if (mode === 'fav') v = favProduct(contact?.phone);
    else if (mode === 'since_order') v = formatDaysSince(contact?.last_order_at);
    else if (mode === 'last_order_date') v = formatOrderDate(contact?.last_order_at);
    else if (mode === 'orders_count') v = contact?.total_orders ?? '';
    else if (mode === 'city') v = contact?.city || '';
    else if (mode === 'phone') v = contact?.phone || '';
    else if (mode === 'delivery_reason') v = deliveryCases.get(normPhone(contact?.phone))?.reason || '';
    else if (mode === 'delivery_order') v = deliveryCases.get(normPhone(contact?.phone))?.orderLabels?.join(', ') || '';
    else if (mode === 'text') v = varText[i] || '';
    else v = '';
    v = String(v ?? '').trim();
    if (!v && mode !== 'text') v = String(varFallback[i] || defaultFallback(mode)).trim();
    if (!v) return '';
    return `${varPrefix[i] || ''}${v}${varSuffix[i] || ''}`;
  }

  function updateFixedText(index, value) {
    setVarText(current => {
      const next = [...current];
      while (next.length < tplVarCount) next.push('');
      next[index] = value;
      return next;
    });
  }

  const purchaseDays = purchaseAge === 'custom' ? customPurchaseDays : purchaseAge;
  const weeklyLeadsOnly = weeklyLeadPhones !== null;
  const currentSelection = weeklyLeadsOnly ? weeklyLeadSelection : selected;
  const setCurrentSelection = weeklyLeadsOnly ? setWeeklyLeadSelection : setSelected;
  const leadDateLabel = [
    leadSince && `desde ${leadSince.split('-').reverse().join('/')}`,
    leadUntil && `hasta ${leadUntil.split('-').reverse().join('/')}`,
  ].filter(Boolean).join(' ');
  const audienceLabel = hasLeadDates ? `Leads ${leadDateLabel}${weeklyLeadsOnly ? ' · sin campaña esta semana' : ''}`
    : frequencyAudience ? 'Clientes seleccionados por frecuencia de compra'
    : weeklyLeadsOnly ? 'Leads sin campaña esta semana'
      : purchaseDueToday ? 'Compra prevista hoy' : purchaseAgeLabel(purchaseDays);
  // Lista de números pegada a mano: solo esos números, y los que no están en contactos entran como leads.
  const listPhones = !frequencyAudience && phoneListText.trim()
    ? new Set(phoneListText.split(/[\s,;]+/).map(normPhone).filter(p => /^569\d{8}$/.test(p)))
    : null;
  const knownPhones = new Set(contacts.map(c => normPhone(c.phone)));
  const listExtras = listPhones
    ? [...listPhones].filter(p => !knownPhones.has(p)).map(p => ({ phone: p, name: '', contact_type: 'lead', client_type: 'personal', total_orders: 0, opt_out: false, last_order_at: null, has_pending_scheduled: false, source: 'lista' }))
    : [];
  const contactsByPhone = weeklyLeadsOnly ? new Map(contacts.map(contact => [
    normPhone(String(contact.phone).split('@')[0].split(':')[0]).replace(/^00(?=[1-9])/, ''), contact,
  ])) : null;
  const pool = weeklyLeadsOnly
    ? [...weeklyLeadPhones].map(phone => ({
      client_type: 'personal', total_orders: 0, source: 'whatsapp',
      ...contactsByPhone.get(phone), phone, contact_type: 'lead', opt_out: false,
    }))
    : listPhones ? [...contacts, ...listExtras] : contacts;
  const matchingAudience = pool.filter(c => {
    if (!matchesLeadDateRange(c, leadSince, leadUntil)) return false;
    if (!matchesPurchaseDueToday(c)) return false;
    if (!matchesPromotionalPricing(c)) return false;
    if (!allowActiveOrders && (!activeOrderPhones || activeOrderPhones.has(normPhone(c.phone)))) return false;
    if (listPhones && !listPhones.has(normPhone(c.phone))) return false;
    if (search) {
      const q = search.toLowerCase();
      if (!(c.name || '').toLowerCase().includes(q) && !(c.phone || '').includes(q)) return false;
    }
    if (!matchesPurchaseAge(c, purchaseDays)) return false;
    if (audienceType === 'natural' && c.client_type === 'empresa') return false;
    if (audienceType === 'empresa' && c.client_type !== 'empresa') return false;
    if (!matchesAudienceSegment(c, audienceSegment, orderCountRange)) return false;
    if (prodPhones && !prodPhones.has(normPhone(c.phone))) return false;
    if (deliveryPhones && !deliveryPhones.has(normPhone(c.phone))) return false;
    return true;
  });

  const filtered = campaignExclusion?.phones
    ? matchingAudience.filter(contact => !isExcludedByCampaign(contact.phone))
    : matchingAudience;
  const campaignExcludedCount = matchingAudience.length - filtered.length;
  const audienceAll = selectedAudience(filtered, currentSelection);
  // Límite opcional: se envía solo a las N personas con compra más reciente de la selección.
  const audience = limitCount ? limitToMostRecent(audienceAll, limitCount) : audienceAll;
  const selectedCount = audience.length;

  function toggleAll() {
    if (audienceAll.length === filtered.length) {
      setCurrentSelection(new Set());
    } else {
      setCurrentSelection(new Set(filtered.map(c => c.phone)));
    }
  }

  function toggleOne(phone) {
    setCurrentSelection(prev => {
      const n = new Set(prev);
      n.has(phone) ? n.delete(phone) : n.add(phone);
      return n;
    });
  }

  async function toggleWeeklyLeadAudience() {
    if (weeklyLeadsOnly) {
      setWeeklyLeadPhones(null);
      setPreviewIdx(0);
      return;
    }
    setLoadingWeeklyLeads(true);
    try {
      const { data } = await api.get('/reengagement/campaigns/weekly-coverage', { params: { audience: 'leads' } });
      if (!Array.isArray(data.phones)) throw new Error('Respuesta de cobertura semanal inválida');
      const phones = new Set(data.phones);
      setWeeklyLeadPhones(phones);
      setWeeklyLeadSelection(phones);
      setPreviewIdx(0);
    } catch (error) {
      showToast(error.response?.data?.error || 'No se pudieron consultar los leads sin campaña esta semana.', 'error');
    } finally {
      setLoadingWeeklyLeads(false);
    }
  }

  // Normaliza el teléfono igual que el backend (569XXXXXXXX) para poder cruzar.
  function normPhone(p) {
    const n = String(p || '').replace(/\D/g, '');
    if (/^9\d{8}$/.test(n)) return '56' + n;
    return n;
  }

  function matchesPurchaseDueToday(contact) {
    return !purchaseDueToday || Boolean(!contact.opt_out && purchaseDueToday.phones?.has(normPhone(contact.phone)));
  }

  async function loadPurchaseDueToday() {
    setPurchaseDueToday({ loading: true });
    setPreviewIdx(0);
    try {
      const { data } = await api.get('/clientes/all', { params: { view: 'frequency' }, timeout: 60000 });
      if (!data?.success || !data.asOf || !Array.isArray(data.customers)) throw new Error('Frecuencia de compra no disponible');
      const phones = selectableFrequencyCustomers(data.customers)
        .filter(customer => customer.nextPurchase === data.asOf)
        .map(customer => normPhone(customer.phone));
      setPurchaseDueToday({ asOf: data.asOf, phones: new Set(phones) });
    } catch {
      setPurchaseDueToday({ error: true });
    }
  }

  function checkPurchaseDueDate() {
    if (!purchaseDueToday || purchaseDueToday.asOf === toChileInput(Date.now()).slice(0, 10)) return true;
    if (!purchaseDueToday.loading) {
      showToast('Actualizando la compra prevista para hoy. Revisa la selección antes de continuar.', 'error');
      loadPurchaseDueToday();
    }
    return false;
  }

  async function applyProducts(products, productTypes) {
    const { data } = await api.post('/contacts/by-product', {
      productIds: products.map(p => p.id),
      productTypes: productTypes.map(type => type.id),
    });
    const phones = new Set(data.phones.map(normPhone));
    setFilterProducts(products);
    setFilterProductTypes(productTypes);
    setProdTerm('');
    setProdPhones(phones);
    setSelected(new Set(contacts.filter(c => phones.has(normPhone(c.phone))).map(c => c.phone)));
    setPreviewIdx(0);
    if (!data.historyComplete) {
      const since = data.orderCoverage?.oldestOrderAt
        ? ` desde ${new Date(data.orderCoverage.oldestOrderAt).toLocaleDateString('es-CL')}` : '';
      showToast(`${phones.size} coincidencias en el historial disponible${since}. Falta habilitar el historial completo de Shopify.`, 'error');
    } else {
      showToast(`${phones.size} coincidencias en el historial. La lista aplica también los demás filtros de público.`);
    }
  }

  function clearProduct() {
    setFilterProducts([]);
    setFilterProductTypes([]);
    setProdTerm('');
    setProdPhones(null);
    setPreviewIdx(0);
  }

  async function toggleDeliveryAudience() {
    if (deliveryPhones) {
      setDeliveryPhones(null);
      setDeliveryCases(new Map());
      setSelected(new Set(contacts.map(contact => contact.phone)));
      return;
    }
    setDeliveryBusy(true);
    try {
      const { data } = await api.get('/contacts/delivery-audience?scope=yesterday');
      const grouped = new Map();
      for (const incident of data.incidents || []) {
        const phone = normPhone(incident.phone);
        if (!phone) continue;
        const current = grouped.get(phone) || { reason: incident.reason, orderLabels: [], incidents: [] };
        if (incident.order_label && !current.orderLabels.includes(incident.order_label)) current.orderLabels.push(incident.order_label);
        current.incidents.push(incident);
        grouped.set(phone, current);
      }
      const phones = new Set(grouped.keys());
      setDeliveryCases(grouped);
      setDeliveryPhones(phones);
      setSelected(new Set(contacts.filter(contact => phones.has(normPhone(contact.phone))).map(contact => contact.phone)));
      showToast(phones.size
        ? `${phones.size} cliente${phones.size === 1 ? '' : 's'} con entrega no completada ayer`
        : 'No hay entregas pendientes de ayer');
    } catch (error) {
      showToast(error.response?.data?.error || 'No se pudo cargar la lista de entregas pendientes', 'error');
    } finally {
      setDeliveryBusy(false);
    }
  }

  function applyDraftSuggestion(type) {
    setDirectInstruction(evolutionInstruction(type, {
      segment: audienceSegment,
      orderCountRange,
      audienceType,
      offers: campaignOffers,
      products: campaignOfferProducts,
      shipping: campaignShippingEnabled ? {
        fee: campaignDeliveryFee, freeFrom: campaignFreeFrom,
      } : null,
    }));
  }

  async function prepareInstructionReview({ previewOnly = false } = {}) {
    const offerShipping = canConfigureOffers && campaignShippingEnabled;
    const fee = Number(campaignDeliveryFee);
    const freeFrom = Number(campaignFreeFrom);
    const maxTrays = campaignMaxTrays === '' ? null : Number(campaignMaxTrays);
    if (offerShipping && maxTrays != null && (!Number.isSafeInteger(maxTrays) || maxTrays < freeFrom)) {
      showToast('El máximo por cliente debe ser igual o mayor al mínimo para despacho gratis.', 'error');
      return;
    }
    if (offerShipping && (!campaignOffers.some(offer => !isDiscountOffer(offer) && !Array.isArray(offer.scope?.combo_groups)) || campaignDeliveryFee === '' || !Number.isSafeInteger(fee) || fee < 0 || !Number.isSafeInteger(freeFrom) || freeFrom < 2)) {
      showToast('Agrega las ofertas y define un costo válido y un mínimo de 2 bandejas para despacho gratis.', 'error');
      return;
    }
    const offersForDrafts = offerShipping ? campaignOffers.map(offer => {
      if (isDiscountOffer(offer)) return offer;
      const combo = Array.isArray(offer.scope?.combo_groups);
      const trayIds = combo ? offerProductIds(offer).filter(id => campaignOfferProducts.some(product =>
        String(product.id) === id && /\bbandeja\b/i.test(product.title))) : [];
      if (combo && !trayIds.length) return offer;
      return {
        ...offer,
        scope: {
          ...(typeof offer.scope === 'object' ? offer.scope : {}),
          shipping: { city: 'La Serena y Coquimbo', fee, free_from_units: freeFrom,
            ...(maxTrays == null ? {} : { max_units: maxTrays }),
            ...(combo ? { tray_product_ids: trayIds } : {}) },
        },
      };
    }) : campaignOffers;
    if (campaignOffers.length && (offerProductsLoading || campaignOffers.some(offer =>
      !isOrderDiscount(offer) && (!offer.product_id || !offerProductIds(offer).every(id => campaignOfferProducts.some(product => String(product.id) === id)))))) {
      showToast('Revisa que cada oferta tenga un producto disponible para el público seleccionado.', 'error');
      return;
    }
    if (!previewOnly && selectedCount > 5000) { showToast('Acota la selección a un máximo de 5.000 clientes para revisar sus borradores.', 'error'); return; }
    const run = ++draftRunRef.current;
    const previewIndex = previewOnly ? ((draftPreview?.index ?? -1) + 1) % audience.length : 0;
    const chosen = previewOnly ? audience.slice(previewIndex, previewIndex + 1) : testMode ? audience.slice(0, 1) : [...audience];
    setDraftPreview(null);
    const instruction = isFrequency ? FREQUENCY_FOLLOWUP_INSTRUCTION : (directInstruction.trim() || 'Presenta las ofertas configuradas y pregunta si quiere hacer un pedido.');
    setDrafting(true);
    setDraftProgress({ done: 0, total: chosen.length });
    if (!previewOnly) setDraftReport(null);
    const drafts = [];
    try {
      const batchSize = 12;
      for (let i = 0; i < chosen.length; i += batchSize) {
        const phones = chosen.slice(i, i + batchSize).map(contact => contact.phone);
        const { data } = await api.post('/reengagement/generate', isFrequency ? frequencyDraftRequest(phones) : {
          instruction, phones, audienceType, ...(canConfigureOffers ? { campaignOffers: offersForDrafts } : {}), ...(repurchase ? { contextSource: 'repurchase_ai' } : {}),
        }, { timeout: 180000 });
        if (run !== draftRunRef.current) return;
        drafts.push(...validateDraftBatch(data.drafts, phones));
        setDraftProgress({ done: drafts.length, total: chosen.length });
      }
      if (previewOnly) {
        setDraftPreview({ index: previewIndex, draft: drafts[0] });
        return;
      }
      const excluded = drafts.filter(draft => draft.decision !== 'draft');
      const entries = drafts.filter(draft => draft.decision === 'draft').map(draft => {
        const contact = chosen.find(person => normPhone(person.phone) === normPhone(draft.phone));
        if (!contact) throw new Error('El borrador no corresponde a la selección.');
        const offerList = (draft.offers || []).map(o => o.fields);
        return { contact, reason: draft.reason, evidence: draft.evidence, previewText: draft.message,
          offerChecks: (draft.offers || []).map((o, k) => ({ ok: o.ok, missing: o.missing, errors: o.errors, warnings: o.warnings, key: offerKey(offerList[k]) })),
          item: { phone: testMode ? TEST_PHONE : contact.phone, originalPhone: contact.phone,
            contactName: contact.name, message: draft.message, previewText: draft.message, offers: offerList,
            ...(repurchase ? { repurchaseDeliveryAt: draft.repurchaseDeliveryAt } : {}) } };
      });
      setDraftReport({ excluded, total: chosen.length, prepared: entries.length });
      if (!entries.length) { showToast('No hay mensajes listos. Revisa los motivos de exclusión antes de continuar.', 'error'); return; }
      setReviewIdx(0);
      setGuidedReview(true);
      setReviewedItems(new Set());
      setReviewPlan({ templateName: repurchase ? 'Recompra · Evolution' : isFrequency ? 'Seguimiento por frecuencia · Evolution' : 'Redacción individual · Evolution', entries,
        generationMode: 'instruction', instruction, excluded,
        sendingProvider: selectedMethod.provider, sendingChannelId: selectedMethod.channelId,
      sendingLabel: selectedMethod.label, audienceLabel,
        ...directPacing, manualReplies, testMode, testPhone: TEST_PHONE, createdAt: Date.now() });
    } catch (error) {
      if (run === draftRunRef.current) showToast(error.response?.data?.error || error.message || 'No se pudieron preparar los borradores. No se envió nada.', 'error');
    } finally { if (run === draftRunRef.current) setDrafting(false); }
  }

  async function restorePromotionDrafts(event) {
    const input = event.target;
    const file = input.files?.[0];
    if (!file || sending || drafting || reviewPlan || loadingWeeklyLeads || campaignExclusionBlocked) return;
    if (!isDirect || testMode || !selectedMethod?.available) { showToast('Selecciona Evolution conectado, sin modo prueba.', 'error'); input.value = ''; return; }
    if (file.size > 1000000) { showToast('El archivo de borradores supera 1 MB.', 'error'); input.value = ''; return; }
    const run = ++draftRunRef.current;
    const chosen = [...audience];
    setDrafting(true);
    try {
      const data = JSON.parse(await file.text());
      if (run !== draftRunRef.current) return;
      const entries = restoreDraftEntries(data, chosen);
      setReviewIdx(0);
      setGuidedReview(true);
      setReviewedItems(new Set());
      setDraftReport({ excluded: [], total: entries.length, prepared: entries.length });
      setReviewPlan({ templateName: 'Redacción individual · Evolution', entries,
        generationMode: 'instruction', instruction: directInstruction.trim() || 'Revisar los textos guardados y completar sus ofertas antes de autorizar.', excluded: [],
        sendingProvider: selectedMethod.provider, sendingChannelId: selectedMethod.channelId,
      sendingLabel: selectedMethod.label, audienceLabel,
        ...directPacing, manualReplies, testMode: false, testPhone: '', createdAt: Date.now() });
      showToast('Borradores recuperados. Completa las ofertas y revisa cada mensaje; no se ha enviado nada.');
    } catch (error) {
      if (run === draftRunRef.current) showToast(error.message || 'No se pudieron recuperar los borradores.', 'error');
    } finally {
      input.value = '';
      if (run === draftRunRef.current) setDrafting(false);
    }
  }

  function prepareReview({ previewOnly = false } = {}) {
    if (drafting || sending || reviewPlan || loadingWeeklyLeads || campaignExclusionBlocked) return;
    if (!checkPurchaseDueDate()) return;
    if (loading || audienceError || checkingActiveOrders || checkingPromotionalPricing) { showToast('Espera a que se verifique la selección.', 'error'); return; }
    if (!previewOnly && selectedCount > 5000) { showToast('Selecciona hasta 5.000 clientes por envío.', 'error'); return; }
    if (frequencyAudience && selectedMethod?.provider !== 'evolution') { showToast('Selecciona una conexión Evolution.', 'error'); return; }
    try { if (!previewOnly && scheduledFor) fromChileInput(scheduledFor); }
    catch (error) { showToast(error.message, 'error'); return; }
    if (!previewOnly && isDirect && !Object.entries(directPacing).every(([key, value]) => Number.isInteger(Number(value)) && Number(value) >= (key === 'batchPauseSeconds' ? 0 : 1) && Number(value) <= (key === 'batchSize' ? 5000 : 86400))) { showToast('Revisa los tiempos y el tamaño del lote', 'error'); return; }
    if (!selectedMethod?.available) { showToast('Selecciona un método de envío conectado', 'error'); return; }
    if (!messageReady) { showToast(isDirect ? 'Escribe la instrucción primero' : 'Selecciona un template primero', 'error'); return; }
    if (audience.length === 0) { showToast('Selecciona al menos un contacto', 'error'); return; }
    if (!previewOnly && testMode && !TEST_PHONE) { showToast('Ingresa un número de prueba antes de enviar', 'error'); return; }
    if (isDirect) { prepareInstructionReview({ previewOnly }); return; }

    const bodyComp = getBodyComponent(selTpl);
    const variableNumbers = getTemplateVariables(bodyComp?.text || '');

    // El modo prueba valida UN mensaje. Antes se conservaba toda la audiencia
    // seleccionada y cada variante se redirigía al mismo teléfono de prueba,
    // provocando cientos de copias y una pantalla cargando durante minutos.
    const contactsToPrepare = testMode ? audience.slice(0, 1) : audience;
    const entries = contactsToPrepare.map(contact => {
      const phone = contact.phone;
      const nombre = toTitleCase((contact?.name || 'Cliente').split(' ')[0]); // primer nombre, formateado

      const values = Object.fromEntries(variableNumbers.map((number, index) => [number, varValue(index, contact)]));
      const components = buildBodyTemplateComponent(bodyComp?.text || '', values);
      const previewText = bodyComp?.text ? renderTemplate(bodyComp.text, values) : null;

      return {
        contact,
        values,
        previewText,
        item: {
          phone: testMode && TEST_PHONE ? TEST_PHONE : phone,
          originalPhone: phone,
          templateName: selTpl.name,
          languageCode: selTpl.language || 'es',
          components,
          contactName: nombre,
          previewText,
          ...((testMode && TEST_PHONE) || paymentRetryPhones.has(normPhone(phone)) ? { force: true } : {}),
        },
      };
    });

    const missing = entries.flatMap(entry => variableNumbers
      .filter(number => !String(entry.values[number] || '').trim())
      .map(number => `${toTitleCase(entry.contact?.name) || entry.contact?.phone}: {{${number}}}`));
    if (missing.length) {
      showToast(`Completa las variables vacías antes de revisar (${missing.slice(0, 3).join(', ')})`, 'error');
      return;
    }

    setReviewIdx(0);
    setGuidedReview(false);
    setReviewedItems(new Set());
    setReviewPlan({
      templateName: selTpl.name,
      entries,
      sendingProvider: selectedMethod.provider,
      sendingChannelId: selectedMethod.channelId,
      sendingLabel: selectedMethod.label,
      audienceLabel,
      ...directPacing,
      manualReplies: isDirect && manualReplies,
      testMode,
      testPhone: TEST_PHONE,
      createdAt: Date.now(),
    });
  }

  // En la revisión detallada, todo mensaje que se muestra (con flechas o con
  // "Revisado · siguiente") cuenta como revisado. Antes, recorrer con flechas no
  // contaba y el botón de envío quedaba desactivado sin explicación clara.
  useEffect(() => {
    if (!guidedReview || !reviewPlan?.entries?.length || reviewPlan.generationMode === 'instruction') return;
    setReviewedItems(current => current.has(reviewIdx) ? current : new Set(current).add(reviewIdx));
  }, [guidedReview, reviewIdx, reviewPlan]);

  function startGuidedReview() {
    setGuidedReview(true);
    setReviewIdx(0);
    setReviewedItems(new Set());
  }

  function markReviewedAndContinue() {
    const entry = reviewPlan?.entries[reviewIdx];
    if (!entry || (reviewPlan.generationMode === 'instruction' && !draftReady(entry))) return;
    setReviewedItems(previous => {
      const next = new Set(previous);
      next.add(reviewIdx);
      return next;
    });
    if (reviewIdx < reviewPlan.entries.length - 1) setReviewIdx(reviewIdx + 1);
  }

  async function confirmSend() {
    if (!reviewPlan?.entries?.length || sendingRef.current || campaignExclusionBlocked) return;
    if (campaignExclusion && reviewPlan.entries.some(({ item }) => isExcludedByCampaign(item.originalPhone || item.phone))) {
      showToast('Vuelve a preparar los mensajes con la exclusión de campaña aplicada.', 'error');
      return;
    }
    if (!checkPurchaseDueDate()) return;
    if (hasLeadDates && reviewPlan.entries.some(({ contact }) => !matchesLeadDateRange(contact, leadSince, leadUntil))) {
      showToast('Vuelve a preparar los mensajes con el rango de fechas de los leads aplicado.', 'error');
      return;
    }
    if (weeklyLeadsOnly && reviewPlan.entries.some(({ item }) => !weeklyLeadPhones.has(normPhone(item.originalPhone || item.phone)))) {
      showToast('Vuelve a preparar los mensajes con el filtro de leads sin campaña.', 'error');
      return;
    }
    if (purchaseDueToday && reviewPlan.entries.some(({ item }) => !purchaseDueToday.phones.has(normPhone(item.originalPhone || item.phone)))) {
      showToast('Revisa que los destinatarios tengan compra prevista hoy o desactiva el filtro.', 'error');
      return;
    }
    if (frequencyAudience && (reviewPlan.sendingProvider !== 'evolution' || reviewPlan.entries.some(entry =>
      !frequencyAudience.includes(entry.item.originalPhone || entry.item.phone)
      || (!reviewPlan.testMode && entry.item.phone !== (entry.item.originalPhone || entry.item.phone))))) {
      showToast('El envío debe corresponder a los clientes seleccionados en frecuencia de compra.', 'error'); return;
    }
    if (reviewPlan.generationMode === 'instruction' && !canApproveDrafts(reviewPlan, reviewedItems)) {
      showToast('Aprueba los borradores válidos y corrige o excluye los pendientes antes de enviar.', 'error'); return;
    }
    sendingRef.current = true;
    stopSendingRef.current = false;
    const direct = reviewPlan.sendingProvider === 'evolution';
    const serverManaged = direct || ['kapso', 'meta'].includes(reviewPlan.sendingProvider) || Boolean(scheduledFor);
    const items = reviewPlan.entries.map(entry => entry.item);
    let campaignId = null;
    let handedToServer = false;
    let campaignStatus = 'completed';
    setSending(true);
    setResults(null);
    try {
      const approval = reviewPlan.generationMode === 'instruction'
        ? { confirmed: true, fingerprint: await reviewFingerprint(reviewPlan.entries) } : undefined;
      const scheduledAt = scheduledFor ? fromChileInput(scheduledFor) : null;
      const created = await api.post('/reengagement/campaigns', {
        templateName: reviewPlan.templateName,
        total: items.length,
        testMode: reviewPlan.testMode,
        testPhone: reviewPlan.testPhone || null,
        includeActiveOrders: allowActiveOrders,
        ...(weeklyLeadsOnly ? { weeklyLeadsOnly: true } : {}),
        ...(campaignExclusion && !reviewPlan.testMode ? { excludedCampaignId: campaignExclusion.campaign.id } : {}),
        sendingProvider: reviewPlan.sendingProvider,
        sendingChannelId: reviewPlan.sendingChannelId,
        pacingSettings: { intervalSeconds: Number(reviewPlan.intervalSeconds), batchSize: Number(reviewPlan.batchSize), batchPauseSeconds: Number(reviewPlan.batchPauseSeconds) },
        ...(scheduledAt ? { scheduledFor: scheduledAt } : {}),
        ...(direct && reviewPlan.manualReplies ? { manualReplies: true } : {}),
        ...(approval ? { generationMode: 'instruction', instruction: reviewPlan.instruction } : {}),
        ...(repurchase ? { purpose: 'repurchase' } : {}),
      });
      campaignId = created.data.campaign.id;
      if (serverManaged) {
        handedToServer = true;
        const { data } = await api.post(`/reengagement/campaigns/${campaignId}/start`,
          { items, ...(approval ? { approval } : {}) }, { timeout: 45000 });
        setReviewPlan(null);
        setHistoryOpen(true);
        if (data.excludedQueued > 0 || data.excludedWeekly > 0 || data.excludedPrevious > 0) {
          showToast([
            `${data.enqueued} en cola.`,
            data.excludedQueued > 0 && `${data.excludedQueued} omitidos por estar en otra cola.`,
            data.excludedWeekly > 0 && `${data.excludedWeekly} ya no cumplen el filtro semanal.`,
            data.excludedPrevious > 0 && `${data.excludedPrevious} ya recibieron la campaña seleccionada.`,
          ].filter(Boolean).join(' '));
        } else {
          showToast(scheduledFor
            ? `Campaña programada para ${formatChile(scheduledAt)}. Puedes cerrar el navegador.`
            : 'Campaña iniciada en el servidor. Puedes cerrar el navegador; continuará enviando.');
        }
        return;
      }
      let sent = 0, failed = 0, skipped = 0, pending = 0, chatsPending = 0;
      const failureReasons = [];
      setSendProgress({ done: 0, total: items.length, sent: 0, skipped: 0, pending: 0, failed: 0 });
      // Tanto la prueba como el envío real usan la ruta individual que ya
      // confirma correctamente con Meta. En campañas se ejecutan varios
      // destinatarios en paralelo, cada uno con auditoría independiente.
      const concurrency = direct || reviewPlan.testMode ? 1 : Math.min(6, items.length);
      let nextIndex = 0;
      let completed = 0;
      let stopRequested = false;
      let paymentBlocked = false;
      const workers = Array.from({ length: concurrency }, async () => {
        while (true) {
          if (stopRequested || stopSendingRef.current) return;
          const index = nextIndex++;
          if (index >= items.length) return;
          const item = items[index];
          let processed = false;
          let nextSendDelaySeconds = 0;
          try {
            let res;
            while (!stopSendingRef.current) {
              try {
                res = await api.post('/reengagement/send-bulk', { items: [item], campaignId }, { timeout: 45000 });
                break;
              } catch (error) {
                if (direct && error.response?.status === 429 && error.response?.data?.rateLimited) {
                  await waitForNextSend(error.response.data.retryAfterSeconds || 60);
                } else throw error;
              }
            }
            if (!res) return;
            processed = true;
            const result = (res.data.results || [])[0];
            if (direct && !result?.success && !result?.skipped) {
              stopRequested = true;
              campaignStatus = 'interrupted';
            }
            if (result?.persistencePending) {
              chatsPending++;
              stopRequested = true;
              campaignStatus = 'interrupted';
              showToast(result.warning, 'error');
              if (!failureReasons.includes(result.warning)) failureReasons.push(result.warning);
            }
            if (res.data.campaignPaused || result?.campaignPaused) {
              stopRequested = true;
              paymentBlocked = true;
              campaignStatus = 'paused_payment';
            }
            nextSendDelaySeconds = res.data.nextSendDelaySeconds || 0;
            if (result?.success) sent++;
            else if (result?.skipped) skipped++;
            else if (result?.pending) pending++;
            else failed++;
            if (result && !result.success) {
              const reason = result.error || (result.skipped ? 'Envío omitido' : 'WhatsApp rechazó el mensaje');
              if (!failureReasons.includes(reason)) failureReasons.push(reason);
            }
          } catch (error) {
            processed = true;
            if (direct) stopRequested = true;
            const pausedByPayment = error.response?.data?.campaignPaused
              || String(error.response?.data?.errorCode || '') === '131042';
            if (pausedByPayment) {
              stopRequested = true;
              paymentBlocked = true;
              campaignStatus = 'paused_payment';
            } else {
              campaignStatus = 'interrupted';
            }
            const timedOut = error.code === 'ECONNABORTED';
            if (timedOut) pending++;
            else if (!pausedByPayment) failed++;
            const reason = error.response?.data?.error || (timedOut
              ? 'La confirmación demoró demasiado. No reenvíes: el historial verificará el resultado.'
              : error.message || 'No se pudo procesar este destinatario');
            if (!failureReasons.includes(reason)) failureReasons.push(reason);
          } finally {
            if (processed) completed++;
            setSendProgress({ done: completed, total: items.length, sent, skipped, pending, failed, lastReason: failureReasons.at(-1) });
          }
          // Da tiempo a que llegue el webhook de Meta antes de tomar el
          // siguiente destinatario. Así un fallo de pago detiene el lote con
          // un máximo aproximado equivalente a los envíos ya simultáneos.
          if (!stopRequested && index < items.length - 1) {
            if (direct && nextSendDelaySeconds > 0) await waitForNextSend(nextSendDelaySeconds);
            else if (!direct) await new Promise(resolve => setTimeout(resolve, 800));
          }
        }
      });
      await Promise.all(workers);
      const stopped = Math.max(items.length - completed, 0);
      if (stopSendingRef.current) campaignStatus = 'interrupted';
      setResults({ sent, failed, skipped, pending, stopped, paymentBlocked, reasons: failureReasons });
      if (paymentBlocked) {
        showToast(`🛑 Campaña detenida por pago de Meta. ${completed} procesados · ${stopped} no se enviaron.`, 'error');
        setReviewPlan(null);
      } else if (chatsPending > 0) {
        campaignStatus = 'interrupted';
        showToast('Lote detenido: WhatsApp aceptó el mensaje, pero falta registrarlo en el chat. No lo reenvíes; revisa Historial.', 'error');
        setReviewPlan(null);
      } else if (pending > 0) {
        campaignStatus = 'interrupted';
        showToast(`⏳ ${pending} mensaje${pending === 1 ? '' : 's'} por confirmar. No reenvíes; revisaremos el estado automáticamente.`);
        setReviewPlan(null);
      } else if (stopSendingRef.current) {
        showToast(`Lote detenido: ${sent} aceptados · ${skipped} omitidos · ${failed} fallidos · ${stopped} pendientes cancelados.`);
      } else if (sent === 0) {
        campaignStatus = 'interrupted';
        showToast(`No se envió ningún mensaje: ${failureReasons[0] || 'WhatsApp no confirmó el envío'}`, 'error');
      } else {
        showToast(`✅ ${sent} aceptados por WhatsApp${skipped ? ` · ${skipped} omitidos` : ''}${failed ? ` · ${failed} fallidos` : ''}`);
        setPaymentRetryPhones(new Set());
        setReviewPlan(null);
      }
    } catch (err) {
      campaignStatus = 'interrupted';
      const reason = handedToServer ? 'No pudimos confirmar el inicio. Revisa Historial antes de crear otro lote.' : (err.response?.data?.error || err.message || 'No se pudo confirmar el envío con WhatsApp');
      if (handedToServer) setHistoryOpen(true);
      setResults({
        sent: 0,
        failed: err.deliveryUnconfirmed ? 0 : 1,
        skipped: 0,
        pending: err.deliveryUnconfirmed ? (err.pendingCount || 1) : 0,
        reasons: [reason],
      });
      showToast('Error: ' + reason, 'error');
    } finally {
      // Liberar la interfaz inmediatamente. El cierre auditable y la recarga
      // del historial pueden continuar sin dejar el botón girando.
      setReviewPlan(null);
      setSending(false);
      sendingRef.current = false;
      setSendProgress({ done: 0, total: 0 });
      if (campaignId && !handedToServer) {
        await api.post(`/reengagement/campaigns/${campaignId}/finish`, { status: campaignStatus }).catch(() => {});
      }
      await loadCampaigns();
    }
  }

  const allChecked  = filtered.length > 0 && filtered.every(c => currentSelection.has(c.phone));
  const someChecked = filtered.some(c => currentSelection.has(c.phone));

  return (
    <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      <div role="region" aria-label="Configuración y contactos de la campaña" tabIndex={0}
        style={{ flex: 1, minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain', scrollbarGutter: 'stable' }}>

      {frequencyAudience && <section aria-label="Seguimiento por frecuencia de compra" style={{ padding: '12px 20px', background: colors.bgPanel, color: colors.textPrimary, borderBottom: `1px solid ${colors.border}`, flexShrink: 0 }}>
        <button onClick={onBack} disabled={sending || drafting} style={{ background: 'transparent', border: 0, color: colors.green, cursor: 'pointer', padding: '0 0 8px' }}>← Volver a frecuencia de compra</button>
        <h2 style={{ margin: '0 0 6px', fontSize: 18 }}>Seguimiento por WhatsApp · Evolution</h2>
        <div style={{ fontSize: 12 }}>{loading ? 'Verificando los clientes seleccionados…' : `${contacts.length} de ${frequencyAudience.length} clientes disponibles para seguimiento.`} Revisa el texto y confirma para iniciar el envío automático.</div>
        {!loading && !audienceError && contacts.length < frequencyAudience.length && <p role="status" style={{ fontSize: 12 }}>Se excluyeron {frequencyAudience.length - contacts.length} clientes dados de baja o que ya no aparecen en la lista de esta tienda.</p>}
        {audienceError && <div role="alert">{audienceError} <button onClick={() => setAudienceRefresh(value => value + 1)}>Reintentar selección</button></div>}
      </section>}

      {/* Toast */}
      {toast && (
        <div style={{
          position: 'fixed', top: '70px', right: '20px', zIndex: 9999,
          backgroundColor: toast.type === 'error' ? colors.dangerSoft : colors.success,
          color: '#fff', padding: '10px 18px', borderRadius: '10px',
          fontSize: '13px', fontWeight: 600, boxShadow: '0 4px 16px rgba(0,0,0,0.3)',
        }}>{toast.msg}</div>
      )}

      {journeyOpen && (
        <div role="dialog" aria-modal="true" aria-label="Crear secuencia automática"
          onMouseDown={event => { if (event.target === event.currentTarget && !journeyBusy) setJourneyOpen(false); }}
          style={{ position: 'fixed', inset: 0, zIndex: 10020, backgroundColor: 'rgba(3,10,15,.76)', backdropFilter: 'blur(3px)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
          <div style={{ width: 'min(880px, 98vw)', maxHeight: '94dvh', overflowY: 'auto', borderRadius: 15, border: `1px solid ${colors.border}`, backgroundColor: colors.bgPanel, boxShadow: '0 24px 80px rgba(0,0,0,.5)' }}>
            <div style={{ position: 'sticky', top: 0, zIndex: 2, padding: '16px 18px', borderBottom: `1px solid ${colors.border}`, backgroundColor: colors.bgPanel, display: 'flex', alignItems: 'center', gap: 11 }}>
              <div style={{ width: 38, height: 38, borderRadius: 10, backgroundColor: `${colors.green}1c`, color: colors.green, display: 'flex', alignItems: 'center', justifyContent: 'center' }}><Zap size={19} /></div>
              <div style={{ flex: 1 }}>
                <div style={{ color: colors.textPrimary, fontSize: 16, fontWeight: 850 }}>Secuencia automática</div>
                <div style={{ color: colors.textMuted, fontSize: 11, marginTop: 3 }}>Un solo hilo comercial con pasos relacionados y salida automática al responder o comprar.</div>
              </div>
              <button onClick={() => setJourneyOpen(false)} disabled={journeyBusy} aria-label="Cerrar" style={{ border: 'none', background: 'none', color: colors.textMuted, cursor: 'pointer' }}><X size={19} /></button>
            </div>

            <div style={{ padding: 18 }}>
              <div style={{ padding: 14, borderRadius: 12, border: `1px solid ${colors.green}55`, background: `linear-gradient(135deg, ${colors.green}12, ${colors.blue}0c)` }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: colors.textPrimary, fontSize: 13, fontWeight: 850 }}>
                  <Sparkles size={16} color={colors.green} /> Describe la campaña en lenguaje natural
                </div>
                <div style={{ color: colors.textMuted, fontSize: 11, marginTop: 4, lineHeight: 1.45 }}>
                  Indica qué quieres lograr, para quién, cuándo y qué debe pasar si no responden. La IA preparará una propuesta, pero no enviará nada.
                </div>
                <textarea value={journeyPrompt} disabled={journeyPlanning}
                  onChange={event => setJourneyPrompt(event.target.value)}
                  onKeyDown={event => { if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') generateJourneyPlan(); }}
                  placeholder="Ej: Reactiva a personas naturales que compraron huevos XL y llevan más de 45 días sin pedir. Envía la promoción hoy y, si leen pero no responden, recuérdales mañana."
                  rows={4}
                  style={{ width: '100%', boxSizing: 'border-box', marginTop: 10, padding: '10px 11px', resize: 'vertical', minHeight: 88, borderRadius: 9, border: `1px solid ${colors.border}`, outlineColor: colors.green, backgroundColor: colors.bgApp, color: colors.textPrimary, font: 'inherit', fontSize: 12, lineHeight: 1.5 }} />
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
                  {[
                    ['Reactivar inactivos', 'Reactiva a personas naturales que llevan más de 60 días sin comprar. Envía una promoción ahora y un recordatorio mañana solamente si leyeron y no respondieron.'],
                    ['Seguimiento de promoción', 'Haz seguimiento a los clientes seleccionados que recibieron la promoción. Envía el primer mensaje ahora y otro en 24 horas solo si no respondieron.'],
                    ['Cobranza empresas', 'Crea una secuencia de cobranza para empresas: aviso inicial ahora y recordatorio en 48 horas si no responden.'],
                  ].map(([label, example]) => <button key={label} type="button" onClick={() => setJourneyPrompt(example)} disabled={journeyPlanning}
                    style={{ padding: '5px 8px', borderRadius: 99, border: `1px solid ${colors.border}`, backgroundColor: colors.bgCard, color: colors.textSecondary, fontSize: 10, cursor: 'pointer' }}>{label}</button>)}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap', marginTop: 9 }}>
                  <button onClick={generateJourneyPlan} disabled={journeyPlanning || invalidOrderCountRange || journeyPrompt.trim().length < 10}
                    style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '8px 12px', border: 'none', borderRadius: 8, backgroundColor: colors.green, color: '#fff', fontWeight: 800, cursor: journeyPlanning ? 'wait' : 'pointer', opacity: journeyPrompt.trim().length < 10 ? .55 : 1 }}>
                    {journeyPlanning ? <Loader size={14} className="spin" /> : <Sparkles size={14} />}
                    {journeyPlanning ? 'Preparando propuesta…' : 'Crear propuesta con IA'}
                  </button>
                  <span style={{ color: colors.textMuted, fontSize: 10 }}>Ctrl + Enter para generar</span>
                </div>
              </div>

              {journeyPlanInfo && <div style={{ marginTop: 12, display: 'grid', gap: 7 }}>
                {journeyPlanInfo.summary && <div style={{ padding: '10px 12px', borderRadius: 9, border: `1px solid ${colors.blue}35`, backgroundColor: `${colors.blue}0d`, color: colors.textSecondary, fontSize: 11, lineHeight: 1.5 }}>
                  <strong style={{ color: colors.textPrimary }}>Propuesta:</strong> {journeyPlanInfo.summary}
                </div>}
                {journeyPlanInfo.assumptions?.length > 0 && <div style={{ padding: '10px 12px', borderRadius: 9, border: `1px solid ${colors.yellow}35`, backgroundColor: `${colors.yellow}0d`, color: colors.textSecondary, fontSize: 11, lineHeight: 1.55 }}>
                  <strong style={{ color: colors.yellow }}>Suposiciones para revisar:</strong> {journeyPlanInfo.assumptions.join(' · ')}
                </div>}
                {[...(journeyPlanInfo.warnings || []), ...(journeyPlanInfo.missingInfo || [])].length > 0 && <div style={{ padding: '10px 12px', borderRadius: 9, border: `1px solid ${colors.red}45`, backgroundColor: `${colors.red}0c`, color: colors.textSecondary, fontSize: 11, lineHeight: 1.55 }}>
                  <strong style={{ color: colors.red }}>Necesita revisión:</strong> {[...(journeyPlanInfo.warnings || []), ...(journeyPlanInfo.missingInfo || [])].join(' · ')}
                </div>}
              </div>}

              <div style={{ marginTop: 14, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 10 }}>
                <label style={{ color: colors.textSecondary, fontSize: 11 }}>Nombre del hilo
                  <input value={journeyName} onChange={event => setJourneyName(event.target.value)} placeholder="Ej: Recuperación clientes inactivos"
                    style={{ width: '100%', boxSizing: 'border-box', marginTop: 5, padding: '9px 10px', borderRadius: 8, border: `1px solid ${colors.border}`, backgroundColor: colors.bgCard, color: colors.textPrimary }} />
                </label>
                <label style={{ color: colors.textSecondary, fontSize: 11 }}>Objetivo
                  <select value={journeyObjective} onChange={event => setJourneyObjective(event.target.value)} style={{ width: '100%', marginTop: 5, padding: '9px 10px', borderRadius: 8, border: `1px solid ${colors.border}`, backgroundColor: colors.bgCard, color: colors.textPrimary }}>
                    <option value="promocion">Promoción</option><option value="reactivacion">Reactivación</option>
                    <option value="seguimiento">Seguimiento</option><option value="cobranza">Cobranza</option>
                    <option value="despacho">Despacho</option><option value="informativo">Informativo</option>
                  </select>
                </label>
                <label style={{ color: colors.textSecondary, fontSize: 11 }}>Descanso entre campañas
                  <select value={journeyCooldown} onChange={event => setJourneyCooldown(Number(event.target.value))} style={{ width: '100%', marginTop: 5, padding: '9px 10px', borderRadius: 8, border: `1px solid ${colors.border}`, backgroundColor: colors.bgCard, color: colors.textPrimary }}>
                    <option value={24}>24 horas</option><option value={48}>48 horas</option><option value={72}>3 días</option><option value={168}>7 días</option>
                  </select>
                </label>
              </div>

              <div style={{ marginTop: 14, padding: '11px 13px', borderRadius: 10, backgroundColor: `${colors.blue}10`, border: `1px solid ${colors.blue}2d`, color: colors.textSecondary, fontSize: 12 }}>
                <strong style={{ color: colors.textPrimary }}>Público actual: {audience.length} contacto(s).</strong>{' '}
                Se guarda una fotografía exacta de los seleccionados y de estos filtros: {audienceType === 'natural' ? 'personas naturales' : audienceType === 'empresa' ? 'empresas' : 'personas y empresas'} · {audienceSegment === 'all' ? 'todos los segmentos' : audienceSegmentLabel(audienceSegment, orderCountRange).toLowerCase()} · {hasLeadDates ? audienceLabel : purchaseAgeLabel(purchaseDays)}{promotionalPricing === 'with' ? ' · con precio promocional' : promotionalPricing === 'without' ? ' · sin precio promocional' : ''}{productLabel ? ` · productos: ${productLabel}` : ''}{deliveryPhones ? ' · no entregados ayer' : ''}.
              </div>

              <div style={{ marginTop: 16, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                <div><div style={{ color: colors.textPrimary, fontSize: 13, fontWeight: 800 }}>Pasos del hilo</div><div style={{ color: colors.textMuted, fontSize: 11, marginTop: 2 }}>Cada paso conserva el contexto del anterior.</div></div>
                <button onClick={addJourneyStep} disabled={journeySteps.length >= 10} style={{ padding: '7px 10px', borderRadius: 7, border: `1px solid ${colors.green}55`, backgroundColor: `${colors.green}15`, color: colors.green, cursor: 'pointer', fontWeight: 750 }}>+ Agregar paso</button>
              </div>

              <div style={{ display: 'grid', gap: 10, marginTop: 10 }}>
                {journeySteps.map((step, index) => {
                  const stepTemplate = templates.find(template => template.name === step.templateName);
                  const templateBody = getBodyComponent(stepTemplate)?.text || '';
                  const variableNumbers = getTemplateVariables(templateBody);
                  return <div key={`${index}-${step.templateName}`} style={{ padding: 13, borderRadius: 11, border: `1px solid ${colors.border}`, backgroundColor: colors.bgCard }}>
                    <div style={{ display: 'flex', gap: 9, alignItems: 'flex-end', flexWrap: 'wrap' }}>
                      <div style={{ width: 27, height: 27, borderRadius: 14, display: 'flex', alignItems: 'center', justifyContent: 'center', backgroundColor: colors.green, color: '#fff', fontSize: 12, fontWeight: 850, alignSelf: 'center' }}>{index + 1}</div>
                      <label style={{ flex: '2 1 260px', color: colors.textSecondary, fontSize: 11 }}>Template
                        <select value={step.templateName} onChange={event => changeJourneyTemplate(index, event.target.value)} style={{ width: '100%', marginTop: 4, padding: '8px 9px', borderRadius: 7, border: `1px solid ${colors.border}`, backgroundColor: colors.bgApp, color: colors.textPrimary }}>
                          {templates.map(template => <option key={template.name} value={template.name}>{template.name}</option>)}
                        </select>
                      </label>
                      <label style={{ flex: '0 1 120px', color: colors.textSecondary, fontSize: 11 }}>Esperar
                        <select value={step.waitHours} onChange={event => updateJourneyStep(index, { waitHours: Number(event.target.value) })} style={{ width: '100%', marginTop: 4, padding: '8px 9px', borderRadius: 7, border: `1px solid ${colors.border}`, backgroundColor: colors.bgApp, color: colors.textPrimary }}>
                          <option value={0}>Ahora</option><option value={6}>6 horas</option><option value={24}>1 día</option><option value={48}>2 días</option><option value={72}>3 días</option><option value={168}>7 días</option>
                        </select>
                      </label>
                      <label style={{ flex: '1 1 190px', color: colors.textSecondary, fontSize: 11 }}>Continuar si
                        <select value={step.triggerCondition} disabled={index === 0} onChange={event => updateJourneyStep(index, { triggerCondition: event.target.value })} style={{ width: '100%', marginTop: 4, padding: '8px 9px', borderRadius: 7, border: `1px solid ${colors.border}`, backgroundColor: colors.bgApp, color: colors.textPrimary }}>
                          {index === 0 && <option value="always">Inicio del hilo</option>}
                          <option value="no_reply">No respondió</option><option value="read_no_reply">Leyó y no respondió</option><option value="delivered_no_reply">Se entregó y no respondió</option>
                        </select>
                      </label>
                      {journeySteps.length > 1 && <button onClick={() => setJourneySteps(current => current.filter((_, itemIndex) => itemIndex !== index))} aria-label={`Eliminar paso ${index + 1}`} style={{ border: 'none', background: `${colors.red}15`, color: colors.red, borderRadius: 7, padding: 8, cursor: 'pointer' }}><X size={15} /></button>}
                    </div>
                    {variableNumbers.length > 0 && <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10, paddingTop: 10, borderTop: `1px solid ${colors.border}` }}>
                      {variableNumbers.map((number, variableIndex) => {
                        const mode = step.variableModes?.[variableIndex] ?? 'first_name';
                        const modeKey = typeof mode === 'object' ? mode.mode : mode;
                        return <div key={number} style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                          <span style={{ color: colors.textMuted, fontSize: 11 }}>{`{{${number}}}`}</span>
                          <select value={modeKey} onChange={event => updateJourneyVariable(index, variableIndex, event.target.value === 'fixed' ? { mode: 'fixed', value: '' } : event.target.value)} style={{ padding: '6px 7px', borderRadius: 6, border: `1px solid ${colors.border}`, backgroundColor: colors.bgApp, color: colors.textPrimary, fontSize: 11 }}>
                            <option value="first_name">Primer nombre</option><option value="full_name">Nombre completo</option><option value="city">Ciudad</option><option value="phone">Teléfono</option><option value="fixed">Texto fijo</option>
                          </select>
                          {modeKey === 'fixed' && <input value={typeof mode === 'object' ? mode.value : ''} onChange={event => updateJourneyVariable(index, variableIndex, { mode: 'fixed', value: event.target.value })} placeholder="Valor" style={{ width: 120, padding: '6px 7px', borderRadius: 6, border: `1px solid ${colors.border}`, backgroundColor: colors.bgApp, color: colors.textPrimary, fontSize: 11 }} />}
                        </div>;
                      })}
                    </div>}
                    {templateBody && <div style={{ marginTop: 10, padding: '9px 10px', borderRadius: 7, backgroundColor: colors.bgApp, border: `1px solid ${colors.border}`, color: colors.textSecondary, fontSize: 11, lineHeight: 1.45, whiteSpace: 'pre-wrap', maxHeight: 125, overflowY: 'auto' }}>{templateBody}</div>}
                  </div>;
                })}
              </div>

              <div style={{ marginTop: 14, padding: 12, borderRadius: 10, border: `1px solid ${colors.yellow}35`, backgroundColor: `${colors.yellow}0c`, color: colors.textSecondary, fontSize: 11, lineHeight: 1.55 }}>
                Protección automática: se excluyen bajas, pedidos activos, atención humana, contactos dentro del descanso y personas incluidas en otra secuencia. El hilo se detiene al responder o comprar.
              </div>

              {journeys.length > 0 && <div style={{ marginTop: 18 }}>
                <div style={{ color: colors.textPrimary, fontSize: 13, fontWeight: 800, marginBottom: 8 }}>Secuencias existentes</div>
                <div style={{ display: 'grid', gap: 6 }}>{journeys.map(journey => <div key={journey.id} style={{ padding: '9px 11px', borderRadius: 8, backgroundColor: colors.bgCard, border: `1px solid ${colors.border}`, display: 'flex', alignItems: 'center', gap: 8 }}>
                  <div style={{ flex: 1, minWidth: 0 }}><div style={{ color: colors.textPrimary, fontSize: 12, fontWeight: 750 }}>{journey.name}</div><div style={{ color: colors.textMuted, fontSize: 10, marginTop: 2 }}>{journey.step_count} pasos · {journey.audience_count} personas · {journey.active_count} activas · {journey.completed_count} completadas</div></div>
                  <span style={{ fontSize: 10, fontWeight: 800, color: journey.status === 'active' ? colors.green : journey.status === 'paused' ? colors.yellow : colors.textMuted }}>{({ draft: 'Borrador', active: 'Activa', paused: 'Pausada', completed: 'Finalizada', cancelled: 'Cancelada' })[journey.status] || journey.status}</span>
                  <button onClick={() => setDetailJourneyId(journey.id)} style={{ border: `1px solid ${colors.border}`, background: 'transparent', color: colors.textPrimary, borderRadius: 6, padding: '5px 7px', cursor: 'pointer' }}>Ver detalles</button>
                  {journey.status === 'completed' && <button onClick={() => changeJourneyStatus(journey, 'activate', true)} style={{ border: `1px solid ${colors.border}`, color: colors.green, background: 'transparent', padding: '5px 7px', borderRadius: 6 }}>Reprocesar excluidos · descanso 24 h</button>}
                  {journey.status === 'active' && <button onClick={() => changeJourneyStatus(journey, 'pause')} style={{ border: `1px solid ${colors.border}`, background: 'transparent', color: colors.textSecondary, borderRadius: 6, padding: '5px 7px', cursor: 'pointer' }}>Pausar</button>}
                  {['draft', 'paused'].includes(journey.status) && <button onClick={() => changeJourneyStatus(journey, 'activate')} style={{ border: `1px solid ${colors.green}55`, background: `${colors.green}15`, color: colors.green, borderRadius: 6, padding: '5px 7px', cursor: 'pointer' }}>Activar</button>}
                </div>)}</div>
              </div>}
            </div>

            <div style={{ position: 'sticky', bottom: 0, padding: '13px 18px', borderTop: `1px solid ${colors.border}`, backgroundColor: colors.bgPanel, display: 'flex', justifyContent: 'flex-end', gap: 9 }}>
              <button onClick={() => setJourneyOpen(false)} disabled={journeyBusy} style={{ padding: '8px 13px', borderRadius: 8, border: `1px solid ${colors.border}`, background: 'transparent', color: colors.textSecondary }}>Cancelar</button>
              <button onClick={() => saveJourney(false)} disabled={journeyBusy} style={{ padding: '8px 13px', borderRadius: 8, border: `1px solid ${colors.green}55`, background: `${colors.green}12`, color: colors.green, fontWeight: 750 }}>{journeyBusy ? 'Guardando…' : 'Guardar borrador'}</button>
              <button onClick={() => saveJourney(true)} disabled={journeyBusy} style={{ padding: '8px 14px', borderRadius: 8, border: 'none', background: colors.green, color: '#fff', fontWeight: 800 }}>{journeyBusy ? 'Activando…' : `Crear y activar para ${audience.length}`}</button>
            </div>
          </div>
        </div>
      )}

      {detailJourneyId && <JourneyDetails id={detailJourneyId} onClose={() => setDetailJourneyId(null)} onSaved={loadJourneys} />}

      <div className="reengagement-campaign" style={{
        '--campaign-panel': colors.bgPanel, '--campaign-card': colors.bgCard,
        '--campaign-border': colors.border, '--campaign-text': colors.textPrimary,
        '--campaign-muted': colors.textSecondary, '--campaign-accent': colors.green,
      }}>
        <section className="reengagement-campaign__section" aria-labelledby="campaign-channel">
          <div className="reengagement-campaign__heading">
            <h3 id="campaign-channel">Canal de envío</h3>
            {!sending && !reviewPlan && <button type="button" onClick={() => loadSendingMethods()} disabled={methodsLoading}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6, background: 'transparent', border: `1px solid ${colors.border}`, color: colors.textSecondary, borderRadius: 6, padding: '7px 10px', cursor: 'pointer' }}>
              <RefreshCw size={13} aria-hidden="true" />
              {methodsLoading ? 'Cargando…' : 'Actualizar conexiones'}
            </button>}
          </div>
          <div className="reengagement-campaign__channels" role="group" aria-label="Elegir canal">
            {(sendingMethods.length ? [
              ...sendingMethods,
              ...(!sendingMethods.some(method => method.provider === 'evolution')
                ? [{ provider: 'evolution', channelId: null, label: 'Directo · Evolution', available: false }] : []),
            ] : [
              { provider: 'kapso', label: 'Kapso · API oficial', available: false },
              { provider: 'evolution', label: 'Directo · Evolution', available: false },
            ]).filter(method => !frequencyAudience || method.provider === 'evolution').map(method => {
              const methodKey = method.provider === 'evolution' ? `evolution:${method.channelId}` : 'kapso';
              const isSelected = sendingMethodKey === methodKey && method.available;
              return <button key={methodKey} type="button" aria-pressed={isSelected}
                disabled={!method.available || methodsLoading || sending || !!reviewPlan}
                onClick={() => setSendingMethodKey(methodKey)}
                style={{ minWidth: 0, textAlign: 'left', padding: '8px 12px', borderRadius: 8,
                  border: `1px solid ${isSelected ? colors.green : colors.border}`,
                  backgroundColor: isSelected ? `${colors.green}22` : colors.bgCard, color: colors.textPrimary,
                  cursor: method.available && !sending && !reviewPlan ? 'pointer' : 'default' }}>
                <div style={{ fontSize: 13, fontWeight: 800 }}>{isSelected ? '✓ ' : ''}{method.label}</div>
                <div style={{ fontSize: 11, marginTop: 4, color: colors.textSecondary }}>
                  {methodsLoading ? 'Consultando conexión…' : !method.available
                    ? (method.warning || (methodsError ? 'Conexión sin verificar' : 'No conectado · revisar Ajustes'))
                    : method.provider === 'evolution' ? 'Lotes y pausas configurables' : 'Plantillas de WhatsApp'}
                </div>
              </button>;
            })}
          </div>
          {methodsError && <div role="alert" style={{ width: '100%', color: colors.red, fontSize: 12 }}>{methodsError}</div>}
          {frequencyAudience && !methodsLoading && !selectedMethod && <div role="status" style={{ width: '100%', fontSize: 12 }}>Elige una conexión Evolution disponible. Si no hay ninguna, conéctala en Ajustes.</div>}
          {reviewPlan && <div style={{ width: '100%', fontSize: 12 }}>Cierra la revisión para cambiar el método de envío.</div>}
          {!isDirect && <div className="reengagement-campaign__template">
            {tplLoading ? (
              <span style={{ color: colors.textMuted, fontSize: '13px' }}>Cargando templates...</span>
            ) : templates.length === 0 ? (
              <span style={{ color: colors.red, fontSize: '13px' }}>Sin templates aprobados</span>
            ) : (
              <select
                aria-label="Plantilla de WhatsApp"
                value={selTpl?.name || ''}
                onChange={e => setSelTpl(templates.find(t => t.name === e.target.value) || null)}
                style={{ padding: '7px 10px', borderRadius: colors.radiusMd, border: `1px solid ${colors.border}`, backgroundColor: colors.bgCard, color: colors.textPrimary, fontSize: '13px', cursor: 'pointer' }}>
                {templates.map(t => (
                  <option key={t.name} value={t.name}>{t.name}</option>
                ))}
              </select>
            )}
          </div>}
        </section>

        {selectedMethod && <section className="reengagement-campaign__section" aria-labelledby="campaign-schedule">
          <div className="reengagement-campaign__heading">
            <h3 id="campaign-schedule">Programación</h3>
            {isDirect && <span className="reengagement-campaign__hours">
              <Clock size={14} aria-hidden="true" /> {selectedMethod.sendWindowLabel || '08:00–21:00'} · Hora de Chile
            </span>}
          </div>
          <div className="reengagement-campaign__schedule">
            <label className="reengagement-campaign__date">
              Inicio programado (opcional)
              <input type="datetime-local" value={scheduledFor} disabled={sending || !!reviewPlan}
                onChange={event => setScheduledFor(event.target.value)} />
            </label>
            {isDirect && <div className="reengagement-campaign__pacing">
              <CampaignPacingFields pacing={directPacing} setPacing={setDirectPacing} manualReplies={manualReplies}
                setManualReplies={setManualReplies} disabled={sending || !!reviewPlan}
                manualDisabled={sending || drafting || !!reviewPlan} colors={colors} />
            </div>}
          </div>
          <p className="reengagement-campaign__note">
            {isDirect
              ? 'Fuera de horario, los mensajes pendientes se reanudan automáticamente en la siguiente ventana.'
              : 'La campaña oficial comienza a la hora programada.'}
            {' '}Puedes cerrar el navegador después de confirmar.
          </p>
        </section>}

        <section className="reengagement-campaign__section" aria-labelledby="campaign-audience">
          <div className="reengagement-campaign__heading">
            <h3 id="campaign-audience">Destinatarios <span>{selectedCount.toLocaleString('es-CL')} seleccionados</span></h3>
            <div className="reengagement-campaign__row">
              <button
                onClick={() => {
                  setHistoryOpen(true);
                  loadCampaigns();
                }}
                style={{
                  display: 'flex', alignItems: 'center', gap: 6, padding: '6px 10px',
                  borderRadius: 7, border: `1px solid ${colors.border}`,
                  backgroundColor: colors.bgCard, color: colors.textSecondary,
                  fontSize: 12, fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap',
                }}
                title="Ver campañas anteriores y el estado de cada envío"
              >
                <History size={14} />
                Historial
                {campaigns.length > 0 && (
                  <span style={{ minWidth: 18, height: 18, padding: '0 5px', borderRadius: 9, backgroundColor: `${colors.blue}22`, color: colors.blue, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: 10, fontWeight: 800 }}>
                    {campaigns.length}
                  </span>
                )}
              </button>

              {!frequencyAudience && <button
                onClick={openJourneyBuilder}
                disabled={contacts.length === 0 || templates.length === 0}
                style={{
                  display: 'flex', alignItems: 'center', gap: 6, padding: '6px 10px',
                  borderRadius: 7, border: `1px solid ${colors.green}66`,
                  backgroundColor: `${colors.green}16`, color: colors.green,
                  fontSize: 12, fontWeight: 750, cursor: contacts.length && templates.length ? 'pointer' : 'not-allowed',
                  whiteSpace: 'nowrap', opacity: contacts.length && templates.length ? 1 : 0.5,
                }}
                title="Crear una secuencia automática con el público seleccionado"
              >
                <Zap size={14} /> Secuencia
              </button>}
            </div>
          </div>
          <div className="reengagement-campaign__row">
            {!frequencyAudience && <>
            <input
              value={search}
              onChange={e => setSearch(e.target.value)}
              aria-label="Buscar destinatarios"
              placeholder="Buscar por nombre o teléfono..."
              style={{ flex: 1, minWidth: 180, padding: '7px 12px', borderRadius: colors.radiusMd, border: `1px solid ${colors.border}`, backgroundColor: colors.bgCard, color: colors.textPrimary, fontSize: 13 }}
            />
            <label style={{ fontSize: 12, color: colors.textSecondary, display: 'flex', alignItems: 'center', gap: 6 }}>
              <input type="checkbox" checked={weeklyLeadsOnly}
                disabled={loading || loadingWeeklyLeads || sending || drafting || !!reviewPlan || journeyPlanning}
                onChange={toggleWeeklyLeadAudience} />
              {loadingWeeklyLeads ? 'Consultando leads…' : 'Leads sin campaña esta semana'}
              {weeklyLeadsOnly && <span role="status">· {weeklyLeadPhones.size} disponibles · {selectedCount} seleccionados</span>}
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 13 }}>
              Limitar a
              <input type="number" min="1" step="1" value={limitCount} placeholder="Todos" title="Prioriza a los clientes con compras más recientes"
                onChange={e => setLimitCount(e.target.value)}
                style={{ width: 90, padding: '7px 10px', borderRadius: colors.radiusMd, border: `1px solid ${colors.border}`, backgroundColor: colors.bgCard, color: colors.textPrimary, fontSize: '13px' }} />
              destinatarios
            </label>

            <label style={{ fontSize: 12, color: colors.textSecondary, display: 'flex', alignItems: 'center', gap: 6 }}>
              <input type="checkbox" checked={allowActiveOrders} disabled={Boolean(purchaseDueToday) || sending || drafting || !!reviewPlan || journeyPlanning}
                onChange={event => { setIncludeActiveOrders(event.target.checked); setPreviewIdx(0); }} />
              Incluir clientes con pedidos vigentes
            </label>

            <CampaignProductFilter products={filterProducts} productTypes={filterProductTypes} term={prodTerm}
              disabled={sending || !!reviewPlan || journeyPlanning} onApply={applyProducts} onClear={clearProduct} />

            <label style={{ fontSize: 12, color: colors.textSecondary, display: 'flex', alignItems: 'center', gap: 6 }}>
              Público
              <select aria-label="Tipo de público" value={audienceType} disabled={sending || !!reviewPlan}
                onChange={event => {
                  const type = event.target.value;
                  setAudienceType(type);
                  const allowed = new Set(offerProductsForAudience(offerProducts, type).map(product => String(product.id)));
                  setCampaignOffers(current => current.filter(offer => offerProductIds(offer).every(id => allowed.has(id))));
                  setPreviewIdx(0);
                }}
                style={{ padding: '7px 10px', borderRadius: 7, backgroundColor: colors.bgCard, color: colors.textPrimary, border: `1px solid ${colors.border}` }}>
                <option value="all">Personas y empresas</option>
                <option value="natural">Personas naturales</option>
                <option value="empresa">Empresas</option>
              </select>
            </label>

            <label style={{ fontSize: 12, color: colors.textSecondary, display: 'flex', alignItems: 'center', gap: 6 }}>
              Segmento
              <select aria-label="Segmento del público" value={audienceSegment} disabled={hasLeadDates || sending || drafting || !!reviewPlan || journeyPlanning}
                onChange={event => {
                  setAudienceSegment(event.target.value);
                  // "Sin compras" no tiene fecha de último pedido: el filtro de fecha quedaría vacío.
                  if (event.target.value === 'lead') setPurchaseAge('all');
                  setPreviewIdx(0);
                }}
                style={{ padding: '7px 10px', borderRadius: 7, backgroundColor: colors.bgCard, color: colors.textPrimary, border: `1px solid ${colors.border}` }}>
                {Object.entries(AUDIENCE_SEGMENTS).map(([value, { label }]) =>
                  <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
            <div role="group" aria-label="Fecha del primer mensaje del lead"
              style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, fontSize: 12, color: colors.textSecondary }}>
              {[
                { label: 'Leads desde', value: leadSince, setValue: setLeadSince, max: leadUntil },
                { label: 'Hasta', value: leadUntil, setValue: setLeadUntil, min: leadSince },
              ].map(({ label, value, setValue, min, max }) => (
                <label key={label} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  {label}
                  <input type="date" value={value} min={min || undefined} max={max || undefined}
                    title="Fecha del primer mensaje que nos envió el lead, inclusive, en hora de Chile"
                    aria-invalid={invalidLeadDates}
                    disabled={sending || drafting || !!reviewPlan || journeyPlanning}
                    onChange={event => {
                      const date = event.target.value;
                      setValue(date);
                      if (date) {
                        setAudienceSegment('lead');
                        setPurchaseAge('all');
                      }
                      setPreviewIdx(0);
                    }}
                    style={{ padding: '7px 10px', borderRadius: 7, backgroundColor: colors.bgCard, color: colors.textPrimary, border: `1px solid ${colors.border}` }} />
                </label>
              ))}
              {hasLeadDates && <button type="button" aria-label="Limpiar fechas de leads"
                disabled={sending || drafting || !!reviewPlan || journeyPlanning}
                onClick={() => { setLeadSince(''); setLeadUntil(''); setPreviewIdx(0); }}
                style={{ padding: '7px 10px', borderRadius: 7, backgroundColor: colors.bgCard, color: colors.textSecondary, border: `1px solid ${colors.border}` }}>
                Limpiar fechas
              </button>}
              {invalidLeadDates && <span role="status">La fecha final debe ser igual o posterior a la inicial.</span>}
            </div>
            {audienceSegment === 'custom' && (
              <div role="group" aria-label="Rango de cantidad de pedidos" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, fontSize: 12, color: colors.textSecondary }}>
                {[['min', 'Mínimo'], ['max', 'Máximo']].map(([field, label]) => (
                  <label key={field} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    {label}
                    <input type="number" min="0" step="1" aria-label={`${label} de pedidos`}
                      placeholder={field === 'min' ? '0' : 'Sin tope'} value={customOrderCount[field]}
                      aria-invalid={invalidOrderCountRange} disabled={sending || drafting || !!reviewPlan || journeyPlanning}
                      onChange={event => {
                        setCustomOrderCount({ ...customOrderCount, [field]: event.target.value });
                        setPreviewIdx(0);
                      }}
                      style={{ width: 76, padding: 7, backgroundColor: colors.bgCard, color: colors.textPrimary, border: `1px solid ${colors.border}`, borderRadius: 7 }} />
                  </label>
                ))}
                {invalidOrderCountRange && <span role="status">Indica un mínimo o máximo válido de pedidos.</span>}
              </div>
            )}

            <label style={{ fontSize: 12, color: colors.textSecondary, display: 'flex', alignItems: 'center', gap: 6 }}>
              Precio promocional
              <select value={promotionalPricing} disabled={sending || drafting || !!reviewPlan || journeyPlanning}
                onChange={event => {
                  if (!filterByPromotionalPricing) {
                    setPromotionalPricingPhones(null);
                    setPromotionalPricingError(false);
                  }
                  setPromotionalPricing(event.target.value);
                  setPreviewIdx(0);
                }}
                style={{ padding: '7px 10px', borderRadius: 7, backgroundColor: colors.bgCard, color: colors.textPrimary, border: `1px solid ${colors.border}` }}>
                <option value="all">Todos</option>
                <option value="with">Con precio promocional</option>
                <option value="without">Sin precio promocional</option>
              </select>
            </label>

            <label style={{ fontSize: 12, color: colors.textSecondary, display: 'flex', alignItems: 'center', gap: 6 }}>
              Último pedido
              <select aria-label="Tiempo sin pedir" value={purchaseAge} disabled={hasLeadDates || sending || !!reviewPlan}
                onChange={e => {
                  setPurchaseAge(e.target.value);
                  // Sin compras y fecha de último pedido son excluyentes: elegir una fecha quita "Sin compras".
                  if (e.target.value !== 'all' && audienceSegment === 'lead') setAudienceSegment('all');
                  setPreviewIdx(0);
                }}
                style={{ padding: '7px 10px', borderRadius: 7, backgroundColor: colors.bgCard, color: colors.textPrimary, border: `1px solid ${colors.border}` }}>
                <option value="all">Cualquier fecha</option>
                <option value="range_7_29">Entre 7 y 29 días</option>
                <option value="range_30_60">Entre 30 y 60 días</option>
                {[7, 15, 30, 60, 90].map(days => <option key={days} value={String(days)}>Hace más de {days} días</option>)}
                <option value="custom">Otra cantidad de días</option>
              </select>
              {purchaseAge === 'custom' && <input aria-label="Días sin pedir" type="number" min="1" max="3650" step="1"
                value={customPurchaseDays} disabled={sending || !!reviewPlan} onChange={e => setCustomPurchaseDays(e.target.value)}
                style={{ width: 65, padding: 7, backgroundColor: colors.bgCard, color: colors.textPrimary, border: `1px solid ${colors.border}`, borderRadius: 7 }} />}
            </label>
            {purchaseAge !== 'all' && <span style={{ fontSize: 11, color: colors.textMuted }}>
              Sólo clientes con fecha de pedido registrada. Se envía únicamente a los seleccionados de este grupo.
            </span>}

            <button type="button" aria-pressed={Boolean(purchaseDueToday)}
              disabled={purchaseDueToday?.loading || sending || drafting || !!reviewPlan || journeyPlanning || journeyBusy}
              onClick={() => {
                if (purchaseDueToday) {
                  setPurchaseDueToday(null);
                  setPreviewIdx(0);
                } else loadPurchaseDueToday();
              }}
              title="Próxima compra estimada para hoy según el historial, en hora de Chile. Excluye pedidos vigentes y contactos dados de baja."
              style={{
                padding: '6px 11px', borderRadius: 7, fontSize: 12, fontWeight: 700, whiteSpace: 'nowrap',
                border: `1px solid ${purchaseDueToday ? colors.green : colors.border}`,
                backgroundColor: purchaseDueToday ? `${colors.green}18` : 'transparent',
                color: purchaseDueToday ? colors.green : colors.textSecondary,
              }}>
              {purchaseDueToday?.loading ? 'Calculando compra prevista…' : 'Compra prevista hoy'}
              {purchaseDueToday?.phones && !loading && !checkingActiveOrders && !checkingPromotionalPricing && ` (${filtered.length})`}
            </button>

            <button onClick={toggleDeliveryAudience} disabled={deliveryBusy}
              title="Pedidos que salieron a ruta ayer y no quedaron entregados"
              style={{
                padding:'6px 11px', borderRadius:'7px', fontSize:'12px', fontWeight:700,
                cursor:deliveryBusy ? 'wait' : 'pointer', whiteSpace:'nowrap', flexShrink:0,
                border:`1px solid ${deliveryPhones ? '#fb923c' : colors.border}`,
                backgroundColor:deliveryPhones ? '#fb923c22' : 'transparent',
                color:deliveryPhones ? '#fb923c' : colors.textMuted,
              }}>
              {deliveryBusy ? 'Revisando ruta…' : `${deliveryPhones ? '✓ ' : ''}No entregados ayer${deliveryPhones ? ` (${deliveryPhones.size})` : ''}`}
            </button>
            </>}

          </div>
          {!frequencyAudience && <details className="reengagement-campaign__phones">
            <summary>{listPhones ? `Números pegados (${listPhones.size})` : 'Pegar números de WhatsApp'}</summary>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 8 }}>
              <textarea
                value={phoneListText}
                onChange={e => setPhoneListText(e.target.value)}
                placeholder="Pega números para enviar solo a esos (uno por línea o separados por coma). Ej: 56912345678"
                aria-label="Números de WhatsApp"
                rows={2}
                style={{ width: '100%', padding: '7px 12px', borderRadius: colors.radiusMd, border: `1px solid ${colors.border}`, backgroundColor: colors.bgCard, color: colors.textPrimary, fontSize: '13px', fontFamily: 'inherit', resize: 'vertical' }}
              />
              {listPhones && <div style={{ fontSize: 12, color: colors.textSecondary }}>
                {listPhones.size} números válidos pegados · {listExtras.length} no están en contactos (entran como leads)
              </div>}
            </div>

          </details>}
          <div className="reengagement-campaign__row" style={{ marginTop: 10, fontSize: 12, color: colors.textSecondary }}>
            <button type="button" style={campaignExclusionButton} disabled={sending || drafting || !!reviewPlan || selectingCampaignExclusion}
              onClick={() => setHistoryOpen(true)}>
              {campaignExclusion ? 'Cambiar campaña de referencia' : 'Excluir destinatarios de una campaña'}
            </button>
            {campaignExclusion && <>
              <span role="status">
                {campaignExclusion.campaign.template_name} · #{campaignExclusion.campaign.id}
                {campaignExclusion.phones ? ` · ${campaignExcludedCount.toLocaleString('es-CL')} excluidos del público`
                  : campaignExclusion.error ? ' · No se pudo cargar la exclusión' : ' · Consultando destinatarios…'}
              </span>
              {campaignExclusion.error && <button type="button" style={campaignExclusionButton}
                onClick={() => selectCampaignExclusion(campaignExclusion.campaign)}>Reintentar</button>}
              {(campaignExclusion.phones || campaignExclusion.error) && <button type="button" style={campaignExclusionButton}
                disabled={sending || drafting || !!reviewPlan}
                onClick={() => { setCampaignExclusion(null); setPreviewIdx(0); }}>Quitar filtro</button>}
            </>}
          </div>
        </section>

        {canConfigureOffers && (
          <fieldset className="campaign-offer-section" disabled={sending || drafting || !!reviewPlan} style={campaignOfferTheme(colors)}>
            <legend className="campaign-offer-legend"><Tag size={16} aria-hidden="true" /> Ofertas para esta campaña</legend>
            <div className="campaign-offer-section-bar">
              <p>Al enviar, cada chat queda vinculado a las ofertas que le corresponden.</p>
              <button className="campaign-offer-add" type="button" disabled={offerProductsLoading || !campaignOfferProducts.length || campaignOffers.length >= MAX_OFFERS_PER_RECIPIENT}
                onClick={() => setCampaignOffers(current => [...current, { product_id: '', offer_price: null, expires_at: null, scope: 'all_units', margin_confirmed: false }])}>
                <Plus size={16} aria-hidden="true" /> Agregar oferta
              </button>
            </div>
            <div className="campaign-offer-card">
              <label className="campaign-offer-margin">
                <input type="checkbox" checked={campaignShippingEnabled} onChange={event => setCampaignShippingEnabled(event.target.checked)} />
                Despacho especial en La Serena y Coquimbo
              </label>
              {campaignShippingEnabled && <div className="campaign-offer-fields">
                <div className="campaign-offer-grid">
                  <label className="campaign-offer-field">
                    <span>Costo por pedido ($)</span>
                    <input type="number" min="0" step="1" value={campaignDeliveryFee} onChange={event => setCampaignDeliveryFee(event.target.value)} />
                  </label>
                  <label className="campaign-offer-field">
                    <span>Despacho gratis desde</span>
                    <input type="number" min="2" step="1" value={campaignFreeFrom} onChange={event => setCampaignFreeFrom(event.target.value)} />
                    <small>Bandejas de esta campaña</small>
                  </label>
                  <label className="campaign-offer-field">
                    <span>Máximo total por cliente</span>
                    <input type="number" min="2" step="1" value={campaignMaxTrays} placeholder="Sin máximo total"
                      onChange={event => setCampaignMaxTrays(event.target.value)} />
                    <small>Suma todos los calibres y colores de esta campaña</small>
                  </label>
                </div>
                <p className="campaign-offer-note">Se suman las bandejas promocionadas de distintos calibres y colores. Aplica dentro de la cobertura de ambas comunas.</p>
              </div>}
            </div>
            {offerProductsLoading && <p className="campaign-offer-note" role="status">Cargando productos.</p>}
            {offerProductsError && <p className="campaign-offer-error" role="alert">{offerProductsError} <button type="button" onClick={loadOfferProducts}>Reintentar</button></p>}
            {!offerProductsLoading && !offerProductsError && !campaignOfferProducts.length && <p className="campaign-offer-note" role="status">No hay productos disponibles para este público.</p>}
            {campaignOffers.map((offer, index) => {
              const productsInOffer = isOrderDiscount(offer) ? campaignOfferProducts : campaignOfferProducts.filter(p => offerProductIds(offer).includes(String(p.id)));
              const updateOffer = patch => setCampaignOffers(current => current.map((item, k) => k === index
                ? { ...item, ...patch, ...(('product_id' in patch || 'offer_price' in patch) ? { margin_confirmed: false } : {}) }
                : item));
              return (
                <div key={index} className="campaign-offer-card">
                  <CampaignOfferFields offer={offer} number={index + 1} products={campaignOfferProducts}
                    disabled={offerProductsLoading}
                    excludedProducts={excludedOfferProductIds(offer, campaignOffers.filter((_, k) => k !== index),
                      campaignShippingEnabled && Boolean(campaignMaxTrays))}
                    onChange={updateOffer} />
                  <div className="campaign-offer-footer">
                    {productsInOffer.some(product => product.unit_cost == null || product.min_margin_pct == null) && (
                      <label className="campaign-offer-margin">
                        <input type="checkbox" checked={offer.margin_confirmed} onChange={event => updateOffer({ margin_confirmed: event.target.checked })} />
                        Confirmo el margen de los productos de esta oferta
                      </label>
                    )}
                    <button className="campaign-offer-remove" type="button" onClick={() => setCampaignOffers(current => current.filter((_, k) => k !== index))}>
                      <Trash2 size={14} aria-hidden="true" /> Quitar oferta
                    </button>
                  </div>
                </div>
              );
            })}
          </fieldset>
        )}

        <div className="reengagement-campaign__actions">
          {!repurchase && <button onClick={() => setTestMode(t => !t)} style={{
            padding: '6px 10px', borderRadius: '7px', border: `1px solid ${testMode ? colors.yellow + '66' : colors.border}`,
            backgroundColor: testMode ? colors.yellow + '22' : 'transparent',
            color: testMode ? colors.yellow : colors.textMuted,
            fontSize: '12px', fontWeight: 600, cursor: 'pointer',
          }}>
            🧪 Prueba
          </button>}

          {/* Enviar */}
          <button onClick={() => prepareReview()} disabled={sending || drafting || loading || loadingWeeklyLeads || campaignExclusionBlocked || !!audienceError || checkingActiveOrders || checkingPromotionalPricing || !selectedMethod?.available || selectedCount === 0 || !messageReady} style={{
            display: 'flex', alignItems: 'center', gap: '6px',
            padding: '7px 16px', borderRadius: colors.radiusMd, border: 'none',
            backgroundColor: (selectedCount > 0 && messageReady) ? colors.green : colors.bgHover,
            color: (selectedCount > 0 && messageReady) ? '#fff' : colors.textMuted,
            fontSize: '13px', fontWeight: 700, cursor: (sending || selectedCount === 0 || !messageReady) ? 'not-allowed' : 'pointer',
            opacity: sending ? 0.7 : 1,
          }}>
            <Send size={14} />
            {drafting ? `Redactando ${draftProgress.done}/${draftProgress.total}…` : sending ? (sendProgress.total ? `Enviando ${sendProgress.done}/${sendProgress.total}…` : 'Enviando…') : isFrequency ? `Generar ${testMode ? 1 : selectedCount} mensajes personalizados` : isDirect ? `Preparar ${testMode ? 1 : selectedCount} borradores` : (testMode ? 'Revisar 1 mensaje de prueba' : `Revisar envío a ${selectedCount}`)}
          </button>
        </div>
      </div>

      {/* Test mode banner */}
      {testMode && (
        <div style={{ backgroundColor: `${colors.yellow}18`, borderBottom: `1px solid ${colors.yellow}44`, padding: '8px 20px', display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          <span style={{ fontSize: '12px', color: colors.yellow, fontWeight: 600, flexShrink: 0 }}>🧪 Número de prueba:</span>
          <input
            value={testPhoneInput}
            onChange={e => setTestPhoneInput(e.target.value)}
            placeholder="+56912345678"
            style={{ padding: '4px 10px', borderRadius: colors.radiusSm, border: `1px solid ${colors.yellow}66`, backgroundColor: colors.bgCard, color: colors.textPrimary, fontSize: '12px', width: '160px', outline: 'none' }}
          />
          {TEST_PHONE
            ? <span style={{ fontSize: '12px', color: colors.yellow }}>Se enviará una sola muestra a <strong>{TEST_PHONE}</strong></span>
            : <span style={{ fontSize: '12px', color: colors.red, fontWeight: 600 }}>⚠️ Ingresa un número para activar el modo prueba</span>
          }
        </div>
      )}

      {/* Resultado */}
      {results && (
        <div style={{ padding: '10px 20px', backgroundColor: results.paymentBlocked ? `${colors.red}18` : (results.sent ? `${colors.green}18` : `${colors.red}14`), borderBottom: `1px solid ${results.paymentBlocked ? colors.red : (results.sent ? colors.green : colors.red)}33`, display: 'flex', gap: '16px', alignItems: 'center', flexWrap: 'wrap' }}>
          {results.paymentBlocked && <span style={{ color: colors.red, fontWeight: 850, fontSize: '13px' }}>🛑 Campaña detenida por pago de Meta</span>}
          <span style={{ color: results.sent ? colors.green : colors.red, fontWeight: 700, fontSize: '13px' }}>{results.sent ? '↗' : '⚠️'} {results.sent} aceptados por WhatsApp</span>
          {results.failed > 0 && <span style={{ color: colors.red, fontWeight: 600, fontSize: '13px' }}>❌ {results.failed} fallidos</span>}
          {results.skipped > 0 && <span style={{ color: colors.yellow, fontWeight: 600, fontSize: '13px' }}>⏭ {results.skipped} omitidos</span>}
          {results.pending > 0 && <span style={{ color: colors.yellow, fontWeight: 700, fontSize: '13px' }}>⏳ {results.pending} por confirmar</span>}
          {results.stopped > 0 && <span style={{ color: colors.textPrimary, fontWeight: 750, fontSize: '13px' }}>✓ {results.stopped} detenidos antes de enviar</span>}
          <button onClick={() => setHistoryOpen(true)}>Ver detalle en Historial</button>
          {results.reasons?.length > 0 && <span style={{ color: colors.textSecondary, fontSize: '12px' }}>{results.reasons.join(' · ')}</span>}
        </div>
      )}

      {/* El historial vive en un panel independiente para no desplazar el flujo de envío. */}
      {historyOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Historial de envíos"
          onMouseDown={event => { if (event.target === event.currentTarget) { setEditingCampaign(null); setHistoryOpen(false); } }}
          style={{ position: 'fixed', inset: 0, zIndex: 10000, backgroundColor: 'rgba(3, 10, 15, 0.7)', display: 'flex', justifyContent: 'flex-end', backdropFilter: 'blur(2px)' }}
        >
          <aside style={{ width: 'min(720px, 100vw)', height: '100dvh', backgroundColor: colors.bgPanel, borderLeft: `1px solid ${colors.border}`, boxShadow: '-18px 0 55px rgba(0,0,0,0.38)', display: 'flex', flexDirection: 'column' }}>
            <div style={{ padding: '18px 20px', borderBottom: `1px solid ${colors.border}`, display: 'flex', alignItems: 'center', gap: 12, backgroundColor: colors.bgPanel }}>
              <div style={{ width: 38, height: 38, borderRadius: 10, backgroundColor: `${colors.blue}18`, color: colors.blue, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                <History size={19} />
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ color: colors.textPrimary, fontSize: 16, fontWeight: 850 }}>Historial de envíos</div>
                <div style={{ color: colors.textMuted, fontSize: 11, marginTop: 3 }}>Consulta el avance, los errores y los destinatarios de cada campaña.</div>
              </div>
              <button onClick={loadCampaigns} disabled={campaignsLoading} style={{ border: `1px solid ${colors.border}`, borderRadius: 8, backgroundColor: colors.bgCard, color: colors.textSecondary, padding: '7px 10px', cursor: campaignsLoading ? 'wait' : 'pointer', display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 700 }}>
                <RefreshCw size={13} className={campaignsLoading ? 'spin' : ''} /> <span className="hide-mobile">Actualizar</span>
              </button>
              <button onClick={() => { setEditingCampaign(null); setHistoryOpen(false); }} aria-label="Cerrar historial" style={{ width: 34, height: 34, border: `1px solid ${colors.border}`, borderRadius: 8, backgroundColor: 'transparent', color: colors.textSecondary, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <X size={17} />
              </button>
            </div>
            <div style={{ padding: '14px 20px', borderBottom: `1px solid ${colors.border}`, backgroundColor: colors.bgApp, color: colors.textSecondary, fontSize: 11, lineHeight: 1.45 }}>
              <strong style={{ color: colors.textPrimary }}>Cómo leer los estados:</strong> “Aceptado” sólo confirma que Meta recibió la solicitud; aún puede cambiar a entregado, leído o fallido.
            </div>
            <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '14px 20px 24px', backgroundColor: colors.bgApp }}>
        <WeeklyCampaignCoverage colors={colors} />
        {salesStatus.unavailable && <div role="status" style={{ color: colors.yellow, fontSize: 12, marginBottom: 10 }}>No se pudieron consultar las ventas. Usa Actualizar para volver a intentarlo.</div>}
        {!salesStatus.unavailable && salesStatus.windowHours && (
          <div style={{ color: colors.textSecondary, fontSize: 11, marginBottom: 10 }}>
            Un canje vincula el pedido con la oferta. Los demás pedidos de Resel se muestran como compras posteriores al último envío aceptado dentro de {salesStatus.windowHours} horas.
          </div>
        )}
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, marginBottom: 12, color: colors.textSecondary, fontSize: 12 }}>
          Fecha de campaña
          <input type="date" value={historyDate} onChange={event => {
            setHistoryDate(event.target.value);
            setExpandedCampaign(null);
          }} />
        </label>
        {!campaignsLoading && !salesStatus.unavailable && campaigns.length === 0 && (
          <div style={{ color: colors.textMuted, fontSize: 12, padding: '36px 20px', textAlign: 'center', border: `1px dashed ${colors.border}`, borderRadius: 10 }}>{historyDate ? 'No hay campañas registradas para esta fecha.' : 'Las próximas campañas quedarán registradas aquí.'}</div>
        )}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {campaigns.map(campaign => {
            const accepted = Number(campaign.accepted_count || 0);
            const delivered = Number(campaign.delivered_count || 0);
            const read = Number(campaign.read_count || 0);
            const confirmedSent = read + delivered;
            const failed = Number(campaign.failed_count || 0);
            const skipped = Number(campaign.skipped_count || 0);
            const pending = Number(campaign.pending_count || 0);
            const uncertain = Number(campaign.unknown_count || 0);
            const sales = campaign.sales;
            const conversion = sales?.contacted > 0
              ? (100 * sales.direct_buyers / sales.contacted).toLocaleString('es-CL', { maximumFractionDigits: 1 })
              : null;
            const isOpen = String(expandedCampaign) === String(campaign.id);
            const repliedRecipients = isOpen ? campaignRecipients.filter(recipient => recipient.replied_at) : [];
            return (
              <div key={campaign.id} style={{ border: `1px solid ${(failed || campaign.status === 'paused_payment') ? colors.red + '55' : colors.border}`, borderRadius: 9, backgroundColor: colors.bgCard, overflow: 'hidden' }}>
                <button onClick={() => toggleCampaignDetails(campaign)} style={{ width: '100%', border: 'none', background: 'transparent', color: colors.textPrimary, padding: '10px 12px', cursor: 'pointer', textAlign: 'left' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 8 }}>
                    <div>
                      <div style={{ fontSize: 12, fontWeight: 800 }}>{campaign.template_name}{campaign.test_mode ? ' · 🧪 Prueba' : ''} · {campaign.sending_provider === 'evolution' ? 'Directo · Evolution' : 'Kapso'}</div>
                      <div style={{ color: colors.textMuted, fontSize: 10, marginTop: 3 }}>{new Date(campaign.created_at).toLocaleString('es-CL', { timeZone: 'America/Santiago' })} · {campaign.total_count} seleccionados</div>
                      {campaign.status === 'paused_payment' && <div style={{ color: colors.red, fontSize: 10, fontWeight: 850, marginTop: 4 }}>🛑 Detenida automáticamente por pago de Meta · código {campaign.pause_code || '131042'}</div>}
                      {String(statusCheckCampaign) === String(campaign.id) && <div style={{ color: colors.blue, fontSize: 10, fontWeight: 750, marginTop: 4 }}>↻ Verificando cada envío con Meta…</div>}
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, fontSize: 11, fontWeight: 700 }}>
                      {confirmedSent > 0 && <span title="Mensajes que Meta confirmó como entregados o leídos" style={{ color: colors.textPrimary }}>📤 {confirmedSent} enviados confirmados</span>}
                      {repliedRecipients.length > 0 && <span title="Clientes que respondieron durante las 24 horas posteriores al envío" style={{ color: colors.blue }}>💬 {repliedRecipients.length} respondieron</span>}
                      {read > 0 && <span style={{ color: colors.green }}>👁 {read} leídos</span>}
                      {delivered > 0 && <span style={{ color: colors.green }}>✓ {delivered} entregados</span>}
                      {accepted > 0 && <span style={{ color: colors.blue }}>↗ {accepted} aceptados</span>}
                      {uncertain > 0 && <span style={{ color: colors.yellow }}>⏳ {uncertain} por confirmar</span>}
                      {pending > 0 && <span style={{ color: colors.yellow }}>◷ {pending} sin procesar</span>}
                      {skipped > 0 && <span style={{ color: colors.textMuted }}>⊘ {skipped} omitidos</span>}
                      {failed > 0 && <span style={{ color: colors.red }}>✕ {failed} fallidos</span>}
                    </div>
                  </div>
                  {sales && (
                    <div style={{ display: 'flex', gap: '4px 14px', flexWrap: 'wrap', marginTop: 8, color: colors.textSecondary, fontSize: 11 }}>
                      <span><strong style={{ color: colors.textPrimary }}>{sales.direct_orders || 0} pedidos por canje</strong> · {formatCampaignAmount(sales.direct_amount)}</span>
                      {(sales.direct_orders || 0) > 0 && <span>{sales.completed_direct_orders || 0} pagados o entregados</span>}
                      <span>{sales.later_orders || 0} pedidos posteriores · {formatCampaignAmount(sales.later_amount)}</span>
                      {conversion !== null && <span title={`${sales.direct_buyers} compradores por canje de ${sales.contacted} contactos con envío aceptado`}>{conversion}% convirtió por canje</span>}
                    </div>
                  )}
                  {(campaign.reasons || []).slice(0, 2).map((reason, idx) => (
                    <div key={`${reason.error_code || 'reason'}-${idx}`} style={{ color: reason.result_status === 'failed' ? colors.red : (reason.result_status === 'unknown' ? colors.yellow : colors.textSecondary), fontSize: 11, marginTop: 6 }}>
                      {reason.total} {reason.result_status === 'failed' ? 'fallidos' : (reason.result_status === 'unknown' ? 'por confirmar' : 'omitidos')}: {reason.error_message || 'Sin detalle'}{reason.error_code ? ` (código ${reason.error_code})` : ''}
                    </div>
                  ))}
                </button>
                {!campaign.test_mode && <div style={{ padding: '0 12px 8px' }}>
                  <button type="button" style={campaignExclusionButton} disabled={sending || drafting || !!reviewPlan || selectingCampaignExclusion}
                    onClick={() => selectCampaignExclusion(campaign)}>
                    Excluir sus destinatarios del próximo envío
                  </button>
                </div>}
                {campaign.server_managed && <div style={{ padding: '8px 12px', fontSize: 12 }}>
                  {campaign.status === 'processing' ? 'Enviando desde el servidor · puedes cerrar el navegador' : campaign.status === 'completed' ? 'Envío finalizado' : 'Envío detenido'}
                  {Number(campaign.queue_unknown_count) > 0 && <div style={{ color: colors.yellow }}>{campaign.queue_unknown_count} mensajes siguen por confirmar y quedarán fuera de la reanudación.</div>}
                  {campaign.status === 'processing' && <button style={{ marginLeft: 12 }} onClick={() => stopServerCampaign(campaign)}>Detener pendientes</button>}
                  {campaign.status === 'processing' && campaign.sending_provider === 'evolution'
                    && campaign.pacing_settings?.generationMode === 'instruction' && Number(campaign.queue_pending_count) > 0 && (
                    <button type="button" style={{ marginLeft: 8 }} disabled={editingCampaign !== null || resumingCampaign !== null}
                      onClick={() => stopServerCampaign(campaign, true)}>Detener y editar campaña</button>
                  )}
                  {campaign.status === 'processing' && campaign.sending_provider === 'evolution' && Number(campaign.queue_pending_count) > 0 && (
                    <ActiveCampaignPacing campaign={campaign} colors={colors} onSaved={pacing => {
                      setCampaigns(current => current.map(row => row.id === campaign.id ? { ...row, pacing_settings: pacing } : row));
                      showToast('Ritmo de envío actualizado para los pendientes.');
                      loadCampaigns();
                    }} />
                  )}
                  {campaign.status === 'interrupted' && Number(campaign.queue_pending_count) > 0 && (
                    <div style={{ marginTop: 8, display: 'grid', gap: 6 }}>
                      {campaign.sending_provider === 'evolution' && campaign.pacing_settings?.generationMode === 'instruction' && (
                        String(editingCampaign) === String(campaign.id)
                          ? Number(campaign.queue_processing_count) > 0
                            ? <span role="status">Esperando a que termine el mensaje en envío…</span>
                            : <PendingCampaignEditor key={campaign.id} campaignId={campaign.id} colors={colors}
                              initialInstruction={campaign.pacing_settings?.instruction}
                              sendingMethods={sendingMethods} onRefreshMethods={loadSendingMethods} methodsLoading={methodsLoading}
                              OfferFields={CampaignOfferFields} products={offerProducts} offersLoading={offerProductsLoading}
                              offersError={offerProductsError} onRetryProducts={loadOfferProducts}
                              canEditOffers={campaign.pacing_settings?.purpose !== 'repurchase'} onClose={() => { setEditingCampaign(null); loadCampaigns(); }} onSaved={(excluded, refreshed) => {
                                setEditingCampaign(null);
                                if (refreshed) setExcludeOrdersOnResume(true);
                                showToast(refreshed ? `${refreshed.pending} pendientes actualizados y ${refreshed.recovered} recuperados. La campaña sigue detenida.` : excluded ? `Cambios guardados. ${excluded} destinatarios omitidos. La campaña sigue detenida.`
                                  : 'Cambios guardados. La campaña sigue detenida.');
                                loadCampaigns();
                              }} />
                          : <button type="button" disabled={editingCampaign !== null || resumingCampaign !== null || Number(campaign.queue_processing_count) > 0}
                              onClick={() => setEditingCampaign(campaign.id)}>Editar campaña</button>
                      )}
                      <label><input type="checkbox" checked={excludeOrdersOnResume}
                        disabled={resumingCampaign !== null}
                        onChange={event => setExcludeOrdersOnResume(event.target.checked)} /> Excluir pedidos de esta semana (Chile)</label>
                      <button onClick={() => resumeServerCampaign(campaign)}
                        disabled={editingCampaign !== null || resumingCampaign !== null || Number(campaign.queue_processing_count) > 0}>
                        {String(resumingCampaign) === String(campaign.id) ? 'Reanudando…' : `Reanudar ${campaign.queue_pending_count} pendientes`}
                      </button>
                      <span style={{ color: colors.textMuted }}>Conserva el avance. No reenvía aceptados, fallidos ni omitidos.</span>
                      {Number(campaign.queue_processing_count) > 0 && <span>Espera a que termine el mensaje que estaba en envío.</span>}
                    </div>
                  )}
                </div>}
                {isOpen && (
                  <div style={{ borderTop: `1px solid ${colors.border}`, padding: 10, maxHeight: 240, overflowY: 'auto' }}>
                    {repliedRecipients.length > 0 && (
                      <div style={{ border: `1px solid ${colors.blue}55`, borderRadius: 8, padding: 9, marginBottom: 9, backgroundColor: `${colors.blue}0d`, color: colors.textSecondary, fontSize: 11, lineHeight: 1.45 }}>
                        <strong style={{ color: colors.blue }}>💬 Respondieron ({repliedRecipients.length}):</strong>{' '}
                        {repliedRecipients.map(recipient => recipient.contact_name || recipient.original_phone || recipient.destination_phone).join(' · ')}
                      </div>
                    )}
                    {!frequencyAudience && (campaign.reasons || []).some(reason => String(reason.error_code || '') === '131042') && (
                      <div style={{ border: `1px solid ${colors.red}66`, borderRadius: 8, padding: 9, marginBottom: 9, backgroundColor: `${colors.red}0d` }}>
                        <div style={{ color: colors.textPrimary, fontSize: 11, fontWeight: 800 }}>Envíos bloqueados por facturación de Meta</div>
                        <div style={{ color: colors.textMuted, fontSize: 10, marginTop: 3, lineHeight: 1.4 }}>
                          Corrige el método de pago en WhatsApp Manager. Después selecciona sólo estos fallidos, revisa el contenido y confirma el reenvío. Los entregados y leídos no se incluirán.
                        </div>
                        <button onClick={() => preparePaymentRetry(campaign)} disabled={followUpBusy}
                          style={{ marginTop: 7, border: 'none', borderRadius: 6, background: colors.red, color: '#fff', padding: '6px 9px', cursor: followUpBusy ? 'wait' : 'pointer', fontSize: 11, fontWeight: 800 }}>
                          {followUpBusy ? 'Preparando…' : 'Revisar y reintentar fallidos por pago'}
                        </button>
                      </div>
                    )}
                    {!frequencyAudience && campaign.sending_provider !== 'evolution' && !campaign.test_mode && read > 0 && (
                      <div style={{ border: `1px solid ${colors.border}`, borderRadius: 8, padding: 9, marginBottom: 9, backgroundColor: colors.bgApp }}>
                        <div style={{ color: colors.textPrimary, fontSize: 11, fontWeight: 800 }}>Seguimiento inteligente para mañana</div>
                        <div style={{ color: colors.textMuted, fontSize: 10, marginTop: 3 }}>
                          Sólo quienes leyeron, no respondieron, no hicieron pedido, no recibieron otro template y no están dados de baja.
                        </div>
                        {String(followUpPreview?.campaignId) !== String(campaign.id) ? (
                          <button onClick={() => previewFollowUp(campaign.id)} disabled={followUpBusy}
                            style={{ marginTop: 7, border: `1px solid ${colors.blue}`, borderRadius: 6, background: 'transparent', color: colors.blue, padding: '5px 8px', cursor: 'pointer', fontSize: 11, fontWeight: 700 }}>
                            {followUpBusy ? 'Evaluando…' : 'Revisar quiénes califican'}
                          </button>
                        ) : (
                          <div style={{ marginTop: 7 }}>
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, color: colors.textSecondary, fontSize: 11 }}>
                              <span>👁 {followUpPreview.summary.read} leyeron</span>
                              <span style={{ color: colors.green, fontWeight: 800 }}>✓ {followUpPreview.summary.eligible} califican</span>
                              <span>⊘ {followUpPreview.summary.excluded} excluidos</span>
                              <span style={{ color: colors.green, fontWeight: 800 }}>
                                💰 ${Math.round(Number(followUpPreview.summary.attributedRevenue24h || 0)).toLocaleString('es-CL')} en ventas (24 h)
                              </span>
                            </div>
                            {Object.entries(followUpPreview.summary.reasons || {}).length > 0 && (
                              <div style={{ color: colors.textMuted, fontSize: 10, marginTop: 4 }}>
                                {Object.entries(followUpPreview.summary.reasons).map(([reason, total]) => `${total} ${({ respondio: 'respondieron', hizo_pedido: 'hicieron pedido', recibio_otro_template: 'recibieron otro template', opt_out: 'dados de baja' })[reason] || reason}`).join(' · ')}
                              </div>
                            )}
                            {!followUpPreview.scheduled && followUpPreview.summary.eligible > 0 && (
                              <div style={{ display: 'grid', gap: 7, marginTop: 8 }}>
                                <div style={{ padding: 8, borderRadius: 7, border: `1px solid ${colors.green}55`, backgroundColor: `${colors.green}0d` }}>
                                  <div style={{ color: colors.textPrimary, fontSize: 11, fontWeight: 800 }}>
                                    {followUpPreview.summary.recency?.over_30 || 0} · 30 días o más sin comprar
                                  </div>
                                  <div style={{ color: colors.textMuted, fontSize: 10, marginTop: 2 }}>
                                    Template aprobado: oferta_exclusiva_urgencia
                                  </div>
                                  <button onClick={() => prepareSegmentedFollowUp(campaign, 'over_30', 'oferta_exclusiva_urgencia')}
                                    disabled={!followUpPreview.summary.recency?.over_30}
                                    style={{ marginTop: 6, border: 'none', borderRadius: 6, background: colors.green, color: '#fff', padding: '6px 9px', cursor: 'pointer', fontSize: 11, fontWeight: 800 }}>
                                    Revisar oferta para este grupo
                                  </button>
                                </div>
                                <div style={{ padding: 8, borderRadius: 7, border: `1px solid ${colors.blue}55`, backgroundColor: `${colors.blue}0d` }}>
                                  <div style={{ color: colors.textPrimary, fontSize: 11, fontWeight: 800 }}>
                                    {followUpPreview.summary.recency?.days_7_29 || 0} · Compraron hace 7–29 días
                                  </div>
                                  <div style={{ color: colors.textMuted, fontSize: 10, marginTop: 2 }}>
                                    Template aprobado: producto_favorito_repeticion
                                  </div>
                                  <button onClick={() => prepareSegmentedFollowUp(campaign, 'days_7_29', 'producto_favorito_repeticion')}
                                    disabled={!followUpPreview.summary.recency?.days_7_29}
                                    style={{ marginTop: 6, border: `1px solid ${colors.blue}`, borderRadius: 6, background: 'transparent', color: colors.blue, padding: '6px 9px', cursor: 'pointer', fontSize: 11, fontWeight: 800 }}>
                                    Revisar reposición para este grupo
                                  </button>
                                </div>
                                <div style={{ color: colors.textMuted, fontSize: 10 }}>
                                  Excluidos por seguridad: {followUpPreview.summary.recency?.days_0_6 || 0} compraron hace menos de 7 días · {followUpPreview.summary.recency?.unknown || 0} sin fecha confiable.
                                </div>
                              </div>
                            )}
                            {followUpPreview.scheduled && <div style={{ color: colors.green, fontSize: 11, fontWeight: 800, marginTop: 6 }}>✓ Seguimiento programado</div>}
                          </div>
                        )}
                      </div>
                    )}
                    {campaignRecipients.length === 0 ? (
                      <div style={{ color: colors.textMuted, fontSize: 11 }}>Cargando detalle o sin destinatarios registrados.</div>
                    ) : campaignRecipients.map(recipient => (
                      <div key={recipient.id} style={{ display: 'grid', gridTemplateColumns: 'minmax(130px, 1fr) minmax(90px, auto)', gap: 8, padding: '6px 2px', borderBottom: `1px solid ${colors.border}`, fontSize: 11 }}>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ color: colors.textPrimary, fontWeight: 650, overflow: 'hidden', textOverflow: 'ellipsis' }}>{recipient.contact_name || recipient.original_phone || recipient.destination_phone}</div>
                          {(recipient.display_error_message || recipient.error_message || recipient.delivery_error) && <div style={{ color: colors.red, marginTop: 2 }}>{recipient.display_error_message || recipient.error_message || 'WhatsApp informó un fallo de entrega'}{(recipient.display_error_code || recipient.error_code) ? ` (código ${recipient.display_error_code || recipient.error_code})` : ''}</div>}
                        </div>
                        <div style={{ textAlign: 'right' }}>
                          <div style={{ color: ['read','delivered'].includes(recipient.current_status) ? colors.green : recipient.current_status === 'failed' ? colors.red : colors.textSecondary, fontWeight: 700 }}>
                            {({ read: 'Leído', delivered: 'Entregado', sent: 'Aceptado', pending: 'Aceptado', accepted: 'Aceptado', failed: 'Fallido', skipped: 'Omitido' })[recipient.current_status] || recipient.current_status}
                          </div>
                          {recipient.replied_at && <div style={{ color: colors.blue, fontWeight: 800, marginTop: 2 }}>💬 Respondió</div>}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
            </div>
          </aside>
        </div>
      )}

      {/* Mapeo de variables del template */}
      {isDirect && <section aria-label="Redactar mensaje para Evolution" style={{ padding: '14px 20px', borderBottom: `1px solid ${colors.border}` }}>
        <label style={{ color: colors.textPrimary, fontSize: 14, fontWeight: 800 }}>Redacción para Evolution
          <select aria-label="Cómo redactar los mensajes" value={directMode} disabled={sending || drafting || !!reviewPlan}
            onChange={event => setDirectMode(event.target.value)} style={{ marginLeft: 12, padding: 6, background: colors.bgCard, color: colors.textPrimary }}>
            {frequencyAudience && !repurchase && <option value="frequency">Automático según última compra y frecuencia</option>}
            <option value="instruction">{repurchase ? 'Redacción individual con IA' : 'Dar una instrucción a la IA'}</option>
          </select>
        </label>
          {isFrequency ? <p style={{ fontSize: 13, color: colors.textSecondary, lineHeight: 1.6 }}>Prepara mensajes breves y conversacionales, con saludos y cierres variados para cada cliente. Conserva los productos, presentaciones y cantidades de la última compra. La frecuencia solo adapta la pregunta, sin suponer gustos, consumo ni necesidad de reponer. Si faltan datos, se excluye el borrador para revisión. No necesitas escribir una instrucción.</p> : <>
          <p style={{ fontSize: 12, color: colors.textSecondary }}>{repurchase ? 'La IA prepara un mensaje por cliente usando su última entrega de huevos y su conversación. Revisa los borradores antes de autorizar.' : 'Indica qué quieres lograr, cuándo se puede despachar y a quiénes excluir. Puedes revisar cada mensaje antes de autorizarlo.'}</p>
          {!repurchase && (
            <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 7, margin: '10px 0' }}>
              <button type="button" onClick={() => applyDraftSuggestion(recommendedEvolutionInstruction(audienceSegment, !!deliveryPhones, orderCountRange))}
                disabled={sending || drafting || !!reviewPlan}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '6px 9px', borderRadius: 7, border: `1px solid ${colors.green}`, background: colors.bgCard, color: colors.textPrimary, fontSize: 12, fontWeight: 700 }}>
                <Sparkles size={14} /> Sugerir instrucción
              </button>
              {EVOLUTION_INSTRUCTIONS.map(option => (
                <button type="button" key={option.id} onClick={() => applyDraftSuggestion(option.id)}
                  disabled={sending || drafting || !!reviewPlan}
                  style={{ padding: '6px 9px', borderRadius: 7, border: `1px solid ${colors.border}`, background: colors.bgCard, color: colors.textPrimary, fontSize: 12, fontWeight: option.id === recommendedEvolutionInstruction(audienceSegment, !!deliveryPhones, orderCountRange) ? 750 : 500 }}>
                  {option.label}
                </button>
              ))}
            </div>
          )}
          <textarea id="evolution-instruction" aria-label="Instrucción para redactar mensajes" value={directInstruction} readOnly={repurchase} maxLength={6000}
            disabled={sending || drafting || !!reviewPlan} onChange={event => setDirectInstruction(event.target.value)} rows={5}
            placeholder="Ofrece despacho para mañana y pide que respondan indicando qué caja quieren."
            style={{ width: '100%', boxSizing: 'border-box', resize: 'vertical', padding: 12, borderRadius: 8, border: `1px solid ${colors.border}`, backgroundColor: colors.bgCard, color: colors.textPrimary, font: 'inherit', fontSize: 13, lineHeight: 1.5 }} />
          </>}
          {!repurchase && (
            <button type="button" style={{ marginTop: 8 }}
              disabled={sending || drafting || !!reviewPlan || loading || !!audienceError || checkingActiveOrders || checkingPromotionalPricing || !selectedMethod?.available || selectedCount === 0 || !messageReady}
              onClick={() => prepareReview({ previewOnly: true })}>
              {draftPreview ? 'Ver otro borrador' : 'Vista previa de 1 borrador'}
            </button>
          )}
          {draftPreview && (
            <div aria-live="polite" style={{ marginTop: 10, padding: 12, borderRadius: 8, border: `1px solid ${colors.border}`, backgroundColor: colors.bgCard, color: colors.textPrimary, fontSize: 13 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <strong>Vista previa{draftPreview.draft.name ? ` · ${draftPreview.draft.name}` : ''}</strong>
                <button type="button" onClick={() => setDraftPreview(null)}>Cerrar vista previa</button>
              </div>
              {draftPreview.draft.decision === 'draft'
                ? <p style={{ whiteSpace: 'pre-wrap', marginTop: 8 }}>{draftPreview.draft.message}</p>
                : <p style={{ marginTop: 8 }}>{draftPreview.draft.reason || 'No se preparó un mensaje para este contacto.'}</p>}
            </div>
          )}
          <div style={{ color: colors.textMuted, fontSize: 11, marginTop: 6 }}>Preparar borradores no envía mensajes. Se evalúa solamente el público seleccionado. Los precios y compromisos deben revisarse antes de autorizar.</div>
          {!isFrequency && !repurchase && <details style={{ marginTop: 12, color: colors.textSecondary, fontSize: 12 }}>
            <summary>Recuperar borradores de promoción guardados</summary>
            <p>Carga los textos guardados de los contactos seleccionados. Conserva su orden, pero exige completar las ofertas y revisar todo de nuevo. No recupera autorizaciones ni envía mensajes.</p>
            <input type="file" accept=".json,application/json" aria-label="Archivo de borradores de promoción" disabled={sending || drafting || !!reviewPlan || testMode} onChange={restorePromotionDrafts} />
          </details>}
          {drafting && <button onClick={() => { draftRunRef.current++; setDrafting(false); }} style={{ marginTop: 8 }}>Cancelar preparación</button>}
          {draftReport && <div style={{ marginTop: 10, color: colors.textSecondary, fontSize: 12 }}>
            <DraftAudienceSummary prepared={draftReport.prepared} excluded={draftReport.excluded} />
            {draftReport.excluded.map(draft => <div key={draft.phone}>{draft.name || draft.phone}: {draft.reason}</div>)}
          </div>}
      </section>}
      {!isDirect && !loading && selTpl && tplVarCount > 0 && (
        <div style={{ padding: '8px 20px', borderBottom: `1px solid ${colors.border}`, backgroundColor: colors.bgApp, display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
          <span style={{ color: colors.textSecondary, fontSize: 12, fontWeight: 700 }}>Variables del mensaje:</span>
          {tplVars.map((number, i) => {
            const mode = varMap[i] || (i === 0 ? 'name' : 'fav');
            return (
            <span key={number} style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 4, padding: '5px 7px', border: `1px solid ${colors.border}`, borderRadius: colors.radiusMd }}>
              <span style={{ color: colors.textMuted, fontSize: 12 }}>{`{{${number}}}`}</span>
              <select value={mode}
                onChange={e => {
                  const nextMode = e.target.value;
                  setVarMap(m => { const n = [...m]; while (n.length < tplVarCount) n.push('fav'); n[i] = nextMode; return n; });
                  if (nextMode === 'text') {
                    setVarPrefix(current => { const next = [...current]; next[i] = ''; return next; });
                    setVarSuffix(current => { const next = [...current]; next[i] = ''; return next; });
                    setVarFallback(current => { const next = [...current]; next[i] = ''; return next; });
                  }
                }}
                style={{ padding: '3px 6px', borderRadius: colors.radiusSm, background: colors.bgCard, color: colors.textPrimary, border: `1px solid ${colors.border}`, fontSize: 12 }}>
                <option value="name">Primer nombre</option>
                <option value="full_name">Nombre completo</option>
                <option value="fav">Producto favorito</option>
                <option value="since_order">Tiempo sin comprar</option>
                <option value="last_order_date">Fecha última compra</option>
                <option value="orders_count">Cantidad de pedidos</option>
                <option value="city">Ciudad</option>
                <option value="phone">Teléfono</option>
                <option value="delivery_order">Pedido no entregado</option>
                <option value="delivery_reason">Motivo de no entrega</option>
                <option value="text">Texto fijo</option>
              </select>
              {mode === 'text' ? (
                <textarea value={varText[i] || ''} rows={2}
                  onChange={e => updateFixedText(i, e.target.value)}
                  placeholder="Texto, también puede tener varias líneas"
                  style={{ width: 210, minHeight: 46, resize: 'vertical', whiteSpace: 'pre-wrap', padding: '5px 7px', borderRadius: colors.radiusSm, background: colors.bgCard, color: colors.textPrimary, border: `1px solid ${colors.border}`, fontSize: 12 }} />
              ) : (
                <>
                  <input value={varPrefix[i] || ''}
                    onChange={e => setVarPrefix(t => { const n = [...t]; while (n.length < tplVarCount) n.push(''); n[i] = e.target.value; return n; })}
                    placeholder="Texto antes (opcional)"
                    title="Se agrega dentro de la misma variable, antes del dato"
                    style={{ width: 145, padding: '4px 6px', borderRadius: colors.radiusSm, background: colors.bgCard, color: colors.textPrimary, border: `1px solid ${colors.border}`, fontSize: 12 }} />
                  <input value={varSuffix[i] || ''}
                    onChange={e => setVarSuffix(t => { const n = [...t]; while (n.length < tplVarCount) n.push(''); n[i] = e.target.value; return n; })}
                    placeholder="Texto después (opcional)"
                    title="Se agrega dentro de la misma variable, después del dato"
                    style={{ width: 155, padding: '4px 6px', borderRadius: colors.radiusSm, background: colors.bgCard, color: colors.textPrimary, border: `1px solid ${colors.border}`, fontSize: 12 }} />
                  <input value={varFallback[i] || ''}
                    onChange={e => setVarFallback(t => { const n = [...t]; while (n.length < tplVarCount) n.push(''); n[i] = e.target.value; return n; })}
                    placeholder={`Si falta: ${defaultFallback(mode) || 'texto alternativo'}`}
                    title="Texto predeterminado cuando el contacto no tiene este dato"
                    style={{ width: 170, padding: '4px 6px', borderRadius: colors.radiusSm, background: colors.bgCard, color: colors.textPrimary, border: `1px solid ${colors.border}`, fontSize: 12 }} />
                </>
              )}
            </span>
          );})}
        </div>
      )}

      {/* Vista previa del mensaje */}
      {!loading && !isDirect && selTpl && (() => {
        const sel = audience;
        if (!sel.length) return null;
        const idx = Math.min(previewIdx, sel.length - 1);
        const c = sel[idx];
        const bodyComp = getBodyComponent(selTpl);
        const values = Object.fromEntries(tplVars.map((number, index) => [number, varValue(index, c)]));
        const text = bodyComp?.text ? renderTemplate(bodyComp.text, values) : '(Este template no tiene cuerpo de texto para previsualizar)';
        const previewParts = bodyComp?.text ? templatePreviewParts(bodyComp.text) : [];
        const variableIndexes = new Map(tplVars.map((number, index) => [number, index]));
        return (
          <div style={{ padding: '10px 20px', borderBottom: `1px solid ${colors.border}`, backgroundColor: colors.bgApp }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6, gap: 8 }}>
              <span style={{ color: colors.textSecondary, fontSize: 12, fontWeight: 700 }}>
                Vista previa{sel.length > 1 ? ` (${idx + 1}/${sel.length})` : ''} · {toTitleCase(c?.name) || c?.phone}
              </span>
              {sel.length > 1 && (
                <span style={{ display: 'flex', gap: 6 }}>
                  <button onClick={() => setPreviewIdx(i => Math.max(0, Math.min(i, sel.length - 1) - 1))} disabled={idx === 0}
                    style={{ background: 'none', border: `1px solid ${colors.border}`, borderRadius: colors.radiusSm, color: colors.textSecondary, padding: '2px 10px', cursor: idx === 0 ? 'default' : 'pointer', opacity: idx === 0 ? 0.5 : 1 }}>←</button>
                  <button onClick={() => setPreviewIdx(i => Math.min(sel.length - 1, Math.min(i, sel.length - 1) + 1))} disabled={idx >= sel.length - 1}
                    style={{ background: 'none', border: `1px solid ${colors.border}`, borderRadius: colors.radiusSm, color: colors.textSecondary, padding: '2px 10px', cursor: idx >= sel.length - 1 ? 'default' : 'pointer', opacity: idx >= sel.length - 1 ? 0.5 : 1 }}>→</button>
                </span>
              )}
            </div>
            <div style={{ whiteSpace: 'pre-wrap', background: colors.bgCard, border: `1px solid ${colors.border}`, borderRadius: 10, padding: '10px 12px', color: colors.textPrimary, fontSize: 13, lineHeight: 1.5 }}>
              {previewParts.length ? previewParts.map((part, partIndex) => {
                if (part.type === 'text') return <span key={`text-${partIndex}`}>{part.value}</span>;
                const variableIndex = variableIndexes.get(part.number);
                const mode = varMap[variableIndex] || (variableIndex === 0 ? 'name' : 'fav');
                if (mode === 'text') {
                  return (
                    <FixedTextPreviewEditor
                      key={`variable-${part.number}-${partIndex}`}
                      number={part.number}
                      value={varText[variableIndex] || ''}
                      onChange={value => updateFixedText(variableIndex, value)}
                      colors={colors}
                    />
                  );
                }
                return <span key={`variable-${part.number}-${partIndex}`}>{values[part.number] ?? `{{${part.number}}}`}</span>;
              }) : text}
            </div>
            <div style={{ color: colors.textMuted, fontSize: 11, marginTop: 6 }}>
              Así llega el mensaje. Puedes editar aquí los campos de texto fijo. Las demás variables cambian según cada cliente.{testMode && TEST_PHONE ? ` En modo prueba se enviará una sola muestra a ${TEST_PHONE}.` : ''}
            </div>
          </div>
        );
      })()}

      {/* Select all bar */}
      {!loading && filtered.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '8px 20px', backgroundColor: colors.bgApp, borderBottom: `1px solid ${colors.border}` }}>
          <button onClick={toggleAll} style={{ display: 'flex', alignItems: 'center', gap: '6px', background: 'none', border: 'none', cursor: 'pointer', color: colors.textSecondary, fontSize: '13px', padding: 0 }}>
            <div style={{ width: '16px', height: '16px', borderRadius: '4px', border: `2px solid ${allChecked ? colors.green : colors.border}`, backgroundColor: allChecked ? colors.green : someChecked ? colors.green + '44' : 'transparent', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
              {allChecked && <Check size={10} color="#fff" strokeWidth={3} />}
              {!allChecked && someChecked && <span style={{ width: '8px', height: '2px', backgroundColor: colors.green, display: 'block' }} />}
            </div>
            {allChecked ? 'Deseleccionar todos' : 'Seleccionar todos'}
          </button>
          <span style={{ color: colors.textMuted, fontSize: '12px', marginLeft: 'auto' }}>
            {selectedCount} de {filtered.length} seleccionados
            {contacts.length > filtered.length && (
              <span style={{ marginLeft: '8px', color: colors.yellow, fontWeight: 600 }}>
                · {contacts.length - filtered.length} fuera de los filtros
              </span>
            )}
            {sources && <span style={{ marginLeft: '10px', opacity: 0.7 }}>· 💬 {sources.whatsapp} WhatsApp · 🛒 {sources.shopify} Shopify</span>}
          </span>
        </div>
      )}

      {/* Lista de contactos */}
      <div>
        {checkingActiveOrders && activeOrdersError ? (
          <div role="alert" style={{ padding: '24px', textAlign: 'center', color: colors.textSecondary }}>
            No se pudieron verificar los pedidos vigentes. <button type="button" onClick={() => setActiveOrdersRetry(value => value + 1)}>Reintentar</button>
          </div>
        ) : checkingPromotionalPricing && promotionalPricingError ? (
          <div role="alert" style={{ padding: '24px', textAlign: 'center', color: colors.textSecondary }}>
            No se pudieron verificar los precios promocionales. <button type="button" onClick={() => setPromotionalPricingRetry(value => value + 1)}>Reintentar</button>
          </div>
        ) : purchaseDueToday?.error ? (
          <div role="alert" style={{ padding: '24px', textAlign: 'center', color: colors.textSecondary }}>
            No se pudo calcular la compra prevista. <button type="button" onClick={loadPurchaseDueToday}>Reintentar</button>
          </div>
        ) : loading || checkingActiveOrders || checkingPromotionalPricing || purchaseDueToday?.loading ? (
          <div role="status" style={{ padding: '60px', textAlign: 'center', color: colors.textMuted }}>
            {checkingActiveOrders ? 'Verificando pedidos vigentes…' : checkingPromotionalPricing ? 'Verificando precios promocionales…' : purchaseDueToday?.loading ? 'Calculando compra prevista para hoy…' : 'Cargando contactos…'}
          </div>
        ) : filtered.length === 0 ? (
          <div style={{ padding: '60px', textAlign: 'center', color: colors.textMuted }}>
            {search ? 'Sin resultados para esa búsqueda' : purchaseDueToday ? 'No hay clientes con compra prevista hoy que coincidan con los filtros.' : 'No hay contactos que coincidan con los filtros'}
          </div>
        ) : filtered.map(c => {
          const checked = currentSelection.has(c.phone);
          return (
            <div key={c.phone} onClick={() => toggleOne(c.phone)}
              style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '11px 20px', cursor: 'pointer', borderBottom: `1px solid ${colors.border}`, backgroundColor: checked ? `${colors.green}06` : 'transparent', transition: 'background 0.1s' }}>
              <div style={{ width: '16px', height: '16px', borderRadius: '4px', border: `2px solid ${checked ? colors.green : colors.border}`, backgroundColor: checked ? colors.green : 'transparent', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, transition: 'all 0.1s' }}>
                {checked && <Check size={10} color="#fff" strokeWidth={3} />}
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ color: colors.textPrimary, fontWeight: 600, fontSize: '13px' }}>{toTitleCase(c.name) || 'Sin nombre'}</div>
                <div style={{ color: colors.textMuted, fontSize: '12px' }}>{c.phone}</div>
                {deliveryCases.has(normPhone(c.phone)) && (
                  <div style={{ color:'#fb923c', fontSize:'11px', marginTop:'3px', fontWeight:650 }}>
                    🚚 No entregado ayer · {deliveryCases.get(normPhone(c.phone)).orderLabels.join(', ') || 'Pedido'} · {deliveryCases.get(normPhone(c.phone)).reason}
                  </div>
                )}
              </div>
              {c.total_orders > 0 && (
                <button type="button" onClick={event => openContactOrders(event, c)} title="Ver pedidos de esta persona"
                  style={{ color: colors.green, fontSize: '11px', fontWeight: 700, backgroundColor: `${colors.green}18`, borderRadius: colors.radiusSm, padding: '3px 8px', border: `1px solid ${colors.green}33`, cursor: 'pointer', whiteSpace: 'nowrap' }}>
                  {c.total_orders} pedidos
                </button>
              )}
              <span style={{ fontSize: '10px', fontWeight: 600, padding: '2px 7px', borderRadius: '5px', backgroundColor: c.contact_type === 'customer' ? `${colors.green}22` : `${colors.blue}22`, color: c.contact_type === 'customer' ? colors.green : colors.blue }}>
                {c.contact_type === 'customer' ? 'Cliente' : 'Lead'}
              </span>
              <span style={{ fontSize: '10px', fontWeight: 600, padding: '2px 7px', borderRadius: '5px', backgroundColor: c.source === 'shopify' ? '#f97316' + '22' : '#25d366' + '22', color: c.source === 'shopify' ? '#f97316' : '#25d366' }}>
                {c.source === 'shopify' ? '🛒' : '💬'}
              </span>
            </div>
          );
        })}
      </div>
      </div>

      {contactOrders && (
        <div role="dialog" aria-modal="true" aria-label={`Pedidos de ${contactOrders.contact.name || contactOrders.contact.phone}`}
          onClick={() => setContactOrders(null)}
          style={{ position: 'fixed', inset: 0, zIndex: 10020, backgroundColor: 'rgba(0,0,0,0.72)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 18 }}>
          <div onClick={event => event.stopPropagation()}
            style={{ width: 'min(760px, 96vw)', maxHeight: '88vh', overflow: 'hidden', display: 'flex', flexDirection: 'column', backgroundColor: colors.bgPanel, border: `1px solid ${colors.border}`, borderRadius: 14, boxShadow: '0 22px 70px rgba(0,0,0,0.55)' }}>
            <div style={{ padding: '15px 18px', borderBottom: `1px solid ${colors.border}`, display: 'flex', alignItems: 'center', gap: 10 }}>
              <ShoppingBag size={18} color={colors.green} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ color: colors.textPrimary, fontSize: 15, fontWeight: 800 }}>Pedidos de {toTitleCase(contactOrders.contact.name) || 'esta persona'}</div>
                <div style={{ color: colors.textMuted, fontSize: 11, marginTop: 2 }}>{contactOrders.contact.phone} · Vista de solo lectura</div>
              </div>
              <button type="button" onClick={() => setContactOrders(null)} aria-label="Cerrar pedidos"
                style={{ border: 'none', background: 'transparent', color: colors.textMuted, cursor: 'pointer', padding: 5 }}><X size={19} /></button>
            </div>

            <div style={{ overflowY: 'auto', padding: 16 }}>
              {contactOrdersLoading ? (
                <div style={{ minHeight: 180, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, color: colors.textSecondary }}>
                  <Loader size={18} style={{ animation: 'spin 1s linear infinite' }} /> Cargando pedidos…
                </div>
              ) : contactOrdersError ? (
                <div role="alert" style={{ padding: 14, color: colors.red, backgroundColor: `${colors.red}12`, border: `1px solid ${colors.red}44`, borderRadius: 9 }}>{contactOrdersError}</div>
              ) : (() => {
                const data = contactOrders.data || {};
                const orders = [
                  ...(data.shopifyOrders || []).map(order => ({ ...order, source: 'Shopify', date: order.shopify_created_at, status: order.financial_status, deliveryStatus: order.delivered_at ? 'ENTREGADO' : (order.crm_status || order.fulfillment_status) })),
                  ...(data.botOrders || []).map(order => ({ ...order, source: 'DR', date: order.created_at, status: order.status, deliveryStatus: order.delivered_at || String(order.status || '').toUpperCase() === 'PAID' ? 'ENTREGADO' : order.status })),
                ].sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
                const total = orders.reduce((sum, order) => sum + Number(order.total_price || 0), 0);
                const statusText = value => {
                  const key = String(value || '').toUpperCase();
                  return ({ PAID: 'Pagado', PAYMENT_RECEIVED: 'Pago recibido', PENDING: 'Pago pendiente', REFUNDED: 'Reembolsado', VOIDED: 'Anulado', FULFILLED: 'Entregado', PARTIALLY_FULFILLED: 'Entrega parcial', UNFULFILLED: 'Pendiente de entrega', ENTREGADO: 'Entregado', EN_CAMINO: 'En camino', POR_DESPACHAR: 'Por despachar', NUEVO: 'Nuevo', SENT: 'Enviado', DRAFT: 'Borrador', CANCELLED: 'Cancelado' })[key]
                    || (key ? key.replaceAll('_', ' ').toLowerCase().replace(/^./, char => char.toUpperCase()) : 'Sin información');
                };
                const parseItems = raw => {
                  try {
                    const value = Array.isArray(raw) ? raw : JSON.parse(raw || '[]');
                    return Array.isArray(value) ? value : [];
                  } catch { return []; }
                };
                if (!orders.length) return <div style={{ padding: 50, textAlign: 'center', color: colors.textMuted }}>No hay pedidos registrados para esta persona.</div>;
                return <>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0,1fr))', gap: 8, marginBottom: 14 }}>
                    {[
                      ['Pedidos visibles', orders.length],
                      ['Total registrado', `$${Math.round(total).toLocaleString('es-CL')}`],
                      ['Último pedido', orders[0]?.date ? new Date(orders[0].date).toLocaleDateString('es-CL') : '—'],
                    ].map(([label, value]) => <div key={label} style={{ padding: 10, borderRadius: 9, border: `1px solid ${colors.border}`, backgroundColor: colors.bgApp }}>
                      <div style={{ color: colors.textMuted, fontSize: 10 }}>{label}</div>
                      <div style={{ color: colors.textPrimary, fontSize: 14, fontWeight: 800, marginTop: 3 }}>{value}</div>
                    </div>)}
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {orders.map((order, index) => {
                      const items = parseItems(order.items);
                      const payment = statusText(order.status);
                      const delivery = statusText(order.deliveryStatus);
                      const paid = ['PAID', 'PAYMENT_RECEIVED'].includes(String(order.status || '').toUpperCase());
                      const delivered = ['FULFILLED', 'ENTREGADO', 'PAID'].includes(String(order.deliveryStatus || '').toUpperCase());
                      return <div key={`${order.source}_${order.id || order.shopify_order_id || index}`} style={{ padding: '12px 13px', borderRadius: 10, border: `1px solid ${colors.border}`, backgroundColor: colors.bgApp }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                          <div>
                            <span style={{ color: colors.textPrimary, fontSize: 12, fontWeight: 800 }}>{order.shopify_name || `Pedido ${crmOrderLabel(order.id)}`}</span>
                            <span style={{ color: colors.textMuted, fontSize: 10, marginLeft: 7 }}>{order.source} · {order.date ? new Date(order.date).toLocaleDateString('es-CL') : 'Sin fecha'}</span>
                          </div>
                          <strong style={{ color: colors.textPrimary, fontSize: 13 }}>${Number(order.total_price || 0).toLocaleString('es-CL')}</strong>
                        </div>
                        {items.length > 0 && <div style={{ color: colors.textSecondary, fontSize: 11, marginTop: 7 }}>{items.map(item => `${item.quantity || 1}× ${item.name || item.title || 'Producto'}`).join(' · ')}</div>}
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
                          <span style={{ fontSize: 10, fontWeight: 750, color: paid ? colors.green : colors.yellow, backgroundColor: paid ? `${colors.green}16` : `${colors.yellow}16`, borderRadius: 999, padding: '3px 7px' }}>Pago: {payment}</span>
                          <span style={{ fontSize: 10, fontWeight: 750, color: delivered ? colors.green : colors.blue, backgroundColor: delivered ? `${colors.green}16` : `${colors.blue}16`, borderRadius: 999, padding: '3px 7px' }}>Entrega: {delivery}</span>
                        </div>
                      </div>;
                    })}
                  </div>
                </>;
              })()}
            </div>
          </div>
        </div>
      )}

      {/* Confirmación intermedia: esta instantánea es exactamente la que se enviará. */}
      {reviewPlan && (() => {
        const idx = Math.min(reviewIdx, reviewPlan.entries.length - 1);
        const entry = reviewPlan.entries[idx];
        const reviewedCount = reviewedItems.size;
        const individual = reviewPlan.generationMode === 'instruction';
        const blockedCount = individual ? reviewPlan.entries.filter(entry => !draftReady(entry)).length : 0;
        const pendingApprovals = guidedReview ? (individual
          ? approvableDraftIndices(reviewPlan.entries, reviewedItems)
          : reviewPlan.entries.flatMap((_, i) => reviewedItems.has(i) ? [] : [i])) : [];
        const guidedComplete = guidedReview && (individual ? canApproveDrafts(reviewPlan, reviewedItems) : reviewedCount === reviewPlan.entries.length);
        return (
          <div role="dialog" aria-modal="true" aria-label="Revisar envío masivo" style={{ position: 'fixed', inset: 0, zIndex: 10000, backgroundColor: 'rgba(0,0,0,0.72)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }}>
            <div style={{ width: 'min(760px, 96vw)', maxHeight: '90vh', overflowY: 'auto', backgroundColor: colors.bgPanel, border: `1px solid ${colors.border}`, borderRadius: 14, boxShadow: '0 18px 60px rgba(0,0,0,0.5)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '16px 18px', borderBottom: `1px solid ${colors.border}` }}>
                <CheckSquare size={19} color={colors.green} />
                <div style={{ flex: 1 }}>
                  <div style={{ color: colors.textPrimary, fontWeight: 800, fontSize: 15 }}>Revisa antes de enviar</div>
                  <div style={{ color: colors.textSecondary, fontSize: 12, marginTop: 5 }}>
                    {reviewPlan.sendingLabel}
                    {reviewPlan.audienceLabel && <div style={{ marginTop: 4 }}>Destinatarios: {reviewPlan.audienceLabel}</div>}
                    {scheduledFor && <div style={{ marginTop: 4 }}>Inicio programado: {scheduleLabel} · Hora de Chile</div>}
                    {reviewPlan.manualReplies && <div style={{ marginTop: 4 }}>Los chats quedarán en modo manual hasta que reactives la IA en cada uno.</div>}
                    {reviewPlan.sendingProvider === 'evolution' && <>
                      {' · '}Lotes aleatorios de hasta {reviewPlan.batchSize} mensajes, con esperas de hasta {reviewPlan.intervalSeconds} s entre mensajes.
                      {reviewPlan.batchPauseSeconds > 0 && ` Pausa aleatoria de hasta ${reviewPlan.batchPauseSeconds} s entre lotes.`}
                      {' '}Sólo texto. El servidor guarda el lote y continúa aunque cierres el navegador.
                    </>}
                  </div>
                  {sending && <div style={{ marginTop: 8, color: colors.textPrimary }}>
                    {sendProgress.done} de {sendProgress.total} procesados
                    {waitSeconds > 0 && ` · Próximo envío en ${Math.floor(waitSeconds / 60)}:${String(waitSeconds % 60).padStart(2, '0')}`}
                    {' '}<button onClick={() => { stopSendingRef.current = true; }}>Detener pendientes</button>
                    <div style={{ marginTop: 6, fontSize: 12 }}>
                      {sendProgress.sent || 0} aceptados por WhatsApp · {sendProgress.skipped || 0} omitidos · {sendProgress.pending || 0} por confirmar · {sendProgress.failed || 0} fallidos
                    </div>
                    {sendProgress.lastReason && <div style={{ marginTop: 4, fontSize: 12, color: colors.yellow }}>{sendProgress.lastReason}</div>}
                  </div>}
                  <div style={{ color: colors.textMuted, fontSize: 12, marginTop: 2 }}>Esta vista usa exactamente los mensajes preparados que se enviarán.</div>
                  {individual && <DraftAudienceSummary prepared={reviewPlan.entries.length} excluded={reviewPlan.excluded} />}
                  {guidedReview && (
                    <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
                      <strong aria-live="polite">{reviewedCount} de {reviewPlan.entries.length} {individual ? 'aprobados' : 'revisados'}</strong>
                      {blockedCount > 0 && <span>{blockedCount} por corregir o excluir</span>}
                      {pendingApprovals.length > 0 && (
                        <button type="button" disabled={sending} onClick={() => setReviewedItems(previous => new Set([...previous, ...pendingApprovals]))}
                          style={{ border: `1px solid ${colors.green}`, borderRadius: 6, background: `${colors.green}18`, color: colors.textPrimary, fontWeight: 700, padding: '6px 10px' }}>
                          {individual ? `Aprobar ${pendingApprovals.length} ${pendingApprovals.length === 1 ? 'borrador' : 'borradores'}` : 'Marcar todos como revisados'}
                        </button>
                      )}
                    </div>
                  )}
                  {individual && <details style={{ marginTop: 8, color: colors.textSecondary, fontSize: 12 }}><summary>Instrucción y exclusiones</summary>
                    <p style={{ whiteSpace: 'pre-wrap' }}>{reviewPlan.instruction}</p>
                    {(reviewPlan.excluded || []).map(draft => <p key={draft.phone}>{draft.name || draft.phone}: {draft.reason}</p>)}
                  </details>}
                </div>
                <button onClick={() => setReviewPlan(null)} disabled={sending} aria-label="Cerrar revisión" style={{ border: 'none', background: 'none', color: colors.textMuted, cursor: sending ? 'not-allowed' : 'pointer', padding: 4 }}><X size={18} /></button>
              </div>

              <div style={{ padding: '14px 18px', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 8 }}>
                <div style={{ padding: 10, borderRadius: 8, backgroundColor: colors.bgCard }}><div style={{ color: colors.textMuted, fontSize: 11 }}>{reviewPlan.sendingProvider === 'evolution' ? 'Mensaje' : 'Template'}</div><div style={{ color: colors.textPrimary, fontSize: 13, fontWeight: 700, wordBreak: 'break-word' }}>{reviewPlan.templateName}</div></div>
                <div style={{ padding: 10, borderRadius: 8, backgroundColor: colors.bgCard }}><div style={{ color: colors.textMuted, fontSize: 11 }}>Mensajes</div><div style={{ color: colors.textPrimary, fontSize: 13, fontWeight: 700 }}>{reviewPlan.entries.length}</div></div>
                <div style={{ padding: 10, borderRadius: 8, backgroundColor: colors.bgCard }}><div style={{ color: colors.textMuted, fontSize: 11 }}>Destino</div><div style={{ color: reviewPlan.testMode ? colors.yellow : colors.textPrimary, fontSize: 13, fontWeight: 700 }}>{reviewPlan.testMode ? `Prueba: ${reviewPlan.testPhone}` : 'Clientes seleccionados'}</div></div>
              </div>

              <div style={{ padding: '0 18px 16px' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 7 }}>
                  <span style={{ color: colors.textSecondary, fontSize: 12, fontWeight: 700 }}>
                    Mensaje {idx + 1} de {reviewPlan.entries.length} · {toTitleCase(entry.contact?.name) || entry.contact?.phone}
                    {guidedReview && reviewedItems.has(idx) && <span style={{ color: colors.green, marginLeft: 7 }}>✓ Revisado</span>}
                  </span>
                  {reviewPlan.entries.length > 1 && <span style={{ display: 'flex', gap: 6 }}>
                    <button onClick={() => setReviewIdx(i => Math.max(0, i - 1))} disabled={idx === 0 || sending} style={{ background: 'none', border: `1px solid ${colors.border}`, borderRadius: colors.radiusSm, color: colors.textSecondary, padding: '3px 12px', cursor: idx === 0 ? 'default' : 'pointer', opacity: idx === 0 ? 0.5 : 1 }}>←</button>
                    <button onClick={() => setReviewIdx(i => Math.min(reviewPlan.entries.length - 1, i + 1))} disabled={idx === reviewPlan.entries.length - 1 || sending} style={{ background: 'none', border: `1px solid ${colors.border}`, borderRadius: colors.radiusSm, color: colors.textSecondary, padding: '3px 12px', cursor: idx === reviewPlan.entries.length - 1 ? 'default' : 'pointer', opacity: idx === reviewPlan.entries.length - 1 ? 0.5 : 1 }}>→</button>
                  </span>}
                </div>
                {individual ? <>
                  <div style={{ color: colors.textSecondary, fontSize: 12, marginBottom: 8 }}>
                    {entry.reason}
                    {entry.evidence && <div style={{ marginTop: 5 }}>Última compra: {entry.evidence.ultimaCompra || 'sin registro'} · Intervalo entre compras: {entry.evidence.intervaloMedianoDias ? `${entry.evidence.intervaloMedianoDias} días (estimado)` : 'sin frecuencia suficiente'}</div>}
                    {entry.evidence?.pedidos?.[0]?.productos?.length > 0 && <div style={{ marginTop: 5 }}>Productos y cantidades de la última compra: {entry.evidence.pedidos[0].productos.map(purchaseProductLabel).join(' · ')}</div>}
                    {entry.evidence?.regularidad && <div style={{ marginTop: 5 }}>Historial: {({ regular: 'regular', variable: 'variable', insufficient: 'limitado' })[entry.evidence.regularidad]}{entry.evidence.proximaCompraEstimada ? ` · Próxima compra estimada: ${entry.evidence.proximaCompraEstimada}` : ''}</div>}
                  </div>
                  <textarea aria-label={`Mensaje para ${entry.contact?.name || entry.contact?.phone}`} value={entry.previewText} rows={6} maxLength={1200} disabled={sending}
                    onChange={event => {
                      setReviewPlan(plan => editReviewedEntry(plan, idx, event.target.value));
                      invalidateDraftApproval(idx);
                    }} style={{ width: '100%', boxSizing: 'border-box', whiteSpace: 'pre-wrap', backgroundColor: colors.bgCard, border: `1px solid ${colors.border}`, borderRadius: 10, padding: '12px 14px', color: colors.textPrimary, fontSize: 13, lineHeight: 1.55 }} />
                  <button disabled={sending} onClick={() => {
                    const entries = reviewPlan.entries.filter((_, i) => i !== idx);
                    const excluded = [...(reviewPlan.excluded || []), { phone: entry.contact.phone, name: entry.contact.name, reasonCode: 'manual', reason: 'Excluido durante la revisión.' }];
                    setDraftReport(previous => ({ ...previous, excluded, prepared: entries.length }));
                    setReviewPlan(entries.length ? { ...reviewPlan, entries, excluded } : null);
                    setReviewIdx(Math.max(0, Math.min(idx, entries.length - 1)));
                    setReviewedItems(new Set([...reviewedItems].filter(i => i !== idx).map(i => i > idx ? i - 1 : i)));
                  }} style={{ marginTop: 7 }}>Excluir a esta persona</button>
                </> : <div style={{ whiteSpace: 'pre-wrap', backgroundColor: colors.bgCard, border: `1px solid ${colors.border}`, borderRadius: 10, padding: '12px 14px', color: colors.textPrimary, fontSize: 13, lineHeight: 1.55 }}>{entry.previewText || '(Template sin cuerpo de texto)'}</div>}
                {reviewPlan.sendingProvider === 'evolution' && (() => {
                  const offers = offersList(entry);
                  const conflicts = offers.map((offer, index) => offers.some((other, k) => k !== index && offersConflict(offer, other)));
                  const recipientProducts = offerProductsForAudience(offerProducts, entry.contact?.client_type === 'empresa' ? 'empresa' : 'natural');
                  return (
                  <div style={{ marginTop: 12, padding: 12, borderRadius: 10, border: `1px solid ${colors.border}`, backgroundColor: colors.bgCard }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                      <strong style={{ fontSize: 12, color: colors.textPrimary }}>Ofertas de campaña ({offers.length}/{MAX_OFFERS_PER_RECIPIENT})</strong>
                      <button type="button" disabled={sending || !recipientProducts.length || offers.length >= MAX_OFFERS_PER_RECIPIENT} onClick={() => addEntryOffer(idx)} style={{ fontSize: 12 }}>Agregar oferta</button>
                    </div>
                    {offerProductsLoading && <div role="status" style={{ fontSize: 12 }}>Cargando productos…</div>}
                    {offerProductsError && <div role="alert" style={{ fontSize: 12 }}>
                      {offerProductsError} <button type="button" disabled={offerProductsLoading} onClick={loadOfferProducts}>Reintentar productos</button>
                    </div>}
                    {!offerProductsLoading && !offerProductsError && !recipientProducts.length && <div style={{ fontSize: 12 }}>No hay productos disponibles para este tipo de cliente.</div>}
                    {entry.requireOffer && !offers.length && <div style={{ fontSize: 12, color: colors.textSecondary }}>Completa las ofertas de este borrador recuperado antes de marcarlo revisado.</div>}
                    {conflicts.some(Boolean) && <div style={{ fontSize: 12, color: colors.red || '#c0392b', marginBottom: 8 }}>Usa un nombre distinto para cada combo. Si un producto tiene oferta individual, debe quedar fuera de las demás ofertas.</div>}
                    {offers.length === 0 && <div style={{ fontSize: 12, color: colors.textSecondary }}>Sin oferta para este destinatario.</div>}
                    {offers.map((offer, k) => {
                      const usedElsewhere = excludedOfferProductIds(offer, offers.filter((_, n) => n !== k));
                      const check = offerCheckAt(entry, k);
                      const ready = !!check?.ok && !conflicts[k];
                      return (
                      <div key={k} style={{ marginTop: k ? 12 : 0, paddingTop: k ? 12 : 0, borderTop: k ? `1px solid ${colors.border}` : 'none' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                          <span style={{ fontSize: 12, color: colors.textSecondary }}>Oferta {k + 1}</span>
                          <button type="button" disabled={sending} onClick={() => removeEntryOffer(idx, k)} style={{ fontSize: 12 }}>Quitar</button>
                        </div>
                        <CampaignOfferFields offer={offer} number={k + 1} products={recipientProducts}
                          excludedProducts={usedElsewhere} disabled={sending} onChange={patch => updateEntryOffer(idx, k, patch)} />
                        {(check?.warnings || []).some(w => w.includes('margen')) && (
                          <label style={{ fontSize: 12, display: 'flex', gap: 6, marginTop: 8 }}>
                            <input type="checkbox" checked={offer.margin_confirmed === true} disabled={sending} onChange={event => updateEntryOffer(idx, k, { margin_confirmed: event.target.checked })} />
                            Confirmo el margen de los productos con datos de costo o margen pendientes
                          </label>
                        )}
                        <div style={{ marginTop: 8, fontSize: 12, color: ready ? colors.green : colors.textSecondary }}>{offerStatusText(entry, k)}</div>
                        <button type="button" disabled={sending || !ready || (!isOrderDiscount(offer) && !recipientProducts.some(product => String(product.id) === String(offer.product_id)))} onClick={() => applyOfferEverywhere(idx, k)} style={{ marginTop: 8, fontSize: 12 }}>
                          Aplicar al mismo tipo de cliente
                        </button>
                      </div>
                      );
                    })}
                  </div>
                  );
                })()}
                <div style={{ color: colors.textMuted, fontSize: 11, marginTop: 7 }}>Destino real: {entry.item.phone} · Puedes recorrer todos los mensajes antes de confirmar.</div>
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', flexWrap: 'wrap', gap: 10, padding: '13px 18px', borderTop: `1px solid ${colors.border}`, backgroundColor: colors.bgApp }}>
                {!guidedReview ? (
                  <button onClick={startGuidedReview} disabled={sending} style={{ marginRight: 'auto', display: 'flex', alignItems: 'center', gap: 7, padding: '8px 15px', borderRadius: 8, border: `1px solid ${colors.green}66`, backgroundColor: `${colors.green}18`, color: colors.green, fontWeight: 750, cursor: sending ? 'not-allowed' : 'pointer' }}>
                    <CheckSquare size={14} /> Revisar uno por uno
                  </button>
                ) : (
                  <div style={{ marginRight: 'auto', display: 'flex', gap: 8 }}>
                    <button onClick={() => setReviewIdx(i => Math.max(0, i - 1))} disabled={idx === 0 || sending} style={{ padding: '8px 13px', borderRadius: 8, border: `1px solid ${colors.border}`, backgroundColor: 'transparent', color: colors.textSecondary, cursor: idx === 0 || sending ? 'not-allowed' : 'pointer', opacity: idx === 0 ? 0.5 : 1 }}>Anterior</button>
                    <button onClick={markReviewedAndContinue} disabled={sending || (individual && !draftReady(entry))} style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '8px 14px', borderRadius: 8, border: `1px solid ${colors.green}66`, backgroundColor: colors.green, color: '#fff', fontWeight: 750, cursor: sending ? 'not-allowed' : 'pointer' }}>
                      <Check size={14} /> {idx < reviewPlan.entries.length - 1 ? 'Revisado · siguiente' : 'Marcar último revisado'}
                    </button>
                  </div>
                )}
                <button onClick={() => setReviewPlan(null)} disabled={sending} style={{ padding: '8px 15px', borderRadius: 8, border: `1px solid ${colors.border}`, backgroundColor: 'transparent', color: colors.textSecondary, cursor: sending ? 'not-allowed' : 'pointer' }}>Volver y corregir</button>
                <button onClick={confirmSend} disabled={sending || (guidedReview && !guidedComplete) || reviewPlan.entries.some(e => !offerReady(e))} style={{ display: 'flex', alignItems: 'center', gap: 7, padding: '8px 16px', borderRadius: 8, border: 'none', backgroundColor: guidedReview && !guidedComplete ? colors.bgHover : colors.green, color: guidedReview && !guidedComplete ? colors.textMuted : '#fff', fontWeight: 800, cursor: sending || (guidedReview && !guidedComplete) ? 'not-allowed' : 'pointer', opacity: sending ? 0.75 : 1 }}>
                  {sending ? <Loader size={14} style={{ animation: 'spin 1s linear infinite' }} /> : <Send size={14} />}
                  {sending ? `Enviando ${sendProgress.done}/${sendProgress.total}…` : guidedReview && !guidedComplete ? (individual ? 'Aprueba los borradores para enviar' : 'Revisa y completa cada mensaje') : reviewPlan.entries.some(e => !offerReady(e)) ? 'Completa las ofertas para autorizar' : `${individual ? 'Enviar' : 'Confirmar y enviar'} ${reviewPlan.entries.length} mensajes`}
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}
