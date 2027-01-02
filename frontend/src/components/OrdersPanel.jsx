import { OrderBillingSelect, ExistingOrderBilling, useBillingSelection } from './BillingProfiles.jsx';
import ManualOrderPricing, { useManualOrderPricing } from './ManualOrderPricing.jsx';
import ReturnsPanel from './ReturnsPanel.jsx';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { formatDateTime } from '../utils/dates.js';
import { orderDay, orderPanelTotals } from '../utils/order-panel-totals.js';
import {
  ShoppingBag, RefreshCw, ExternalLink, Send, RotateCcw,
  CheckCircle, Clock, XCircle, Package, DollarSign, Store, Calendar, Download,
  Plus, Trash2, X, MessageSquare, CalendarClock, BanIcon, Truck, ChevronDown, Pencil,
} from 'lucide-react';

import { ordersAPI, api, conversationsAPI } from '../utils/api.js';
import { authSession } from '../utils/browser-session.js';
import { orderPaymentEditPayload, orderPaymentResetPayload, saveCollectionPayment } from '../utils/account-collection.mjs';
import { comparablePhone, paymentChatChannels } from '../utils/chat-channels.js';
import ConciliacionPanel from './ConciliacionPanel.jsx';
import PaymentProofsPanel from './PaymentProofsPanel.jsx';
import PaymentAccountsPanel from './PaymentAccountsPanel.jsx';
import OrderPaymentDialog from './OrderPaymentDialog.jsx';
import OrderChatImage from './OrderChatImage.jsx';
import OrderChatVoucher from './OrderChatVoucher.jsx';
import MessageStatusIcon from './MessageStatusIcon.jsx';
import DeleteChatMessageButton from './DeleteChatMessageButton.jsx';
import ClientAddressFields, { addressDetails } from './ClientAddressFields.jsx';
import { useTheme } from '../theme.js';
import * as ui from '../ui.js';
import { alertOrderEditNotification } from '../utils/order-edit-notification.js';
import { crmOrderLabel } from '../utils/order-reference.js';
import { historicalItems, repeatOrderProducts } from '../utils/repeat-order-products.mjs';
import './OrdersPanel.css';

const MAX_DELIVERY_FOLLOW_UP_ORDERS = 20;
const DELIVERY_FOLLOW_UP_ERRORS = {
  ORDER_UNAVAILABLE: 'El pedido cambió o ya no admite seguimiento.',
  NO_PHONE: 'El pedido no tiene un teléfono válido.',
  AI_NOTICE_INVALID: 'La IA no pudo redactar un aviso válido.',
  EVOLUTION_UNAVAILABLE: 'Evolution no está disponible para esta tienda.',
  NOTICE_REQUIRES_REVIEW: 'Revisa el aviso anterior en el chat.',
};

// ─── Normalización ────────────────────────────────────────────────
function normalizeChargePhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return /^9\d{8}$/.test(digits) ? `56${digits}` : digits;
}

function toPaymentEditOrder(source, id, label, order) {
  const cashPending = order.payment_method === 'efectivo' && order.payment_record_source === 'collection_cash_reset';
  const status = cashPending ? 'pending' : String(source === 'bot' ? order.status : order.financial_status).toLowerCase();
  return { ...order, source, id, label, status, payment_date: cashPending ? null : order.payment_marked_at };
}

function normalizeBotOrder(o) {
  return {
    _key:         `bot-${o.id}`,
    source:       'bot',
    rawId:        o.id,
    orderName:    crmOrderLabel(o.id),
    customerName: o.customer_name || o.contact_name || 'Cliente',
    phone:        o.customer_phone || o.phone_number || '—',
    date:         new Date(o.created_at),
    total:        Number(o.total_price || 0),
    botStatus:    o.status,
    items:        (Array.isArray(o.items) ? o.items : []).map(i => ({ title: i.title || i.name || i.product_name, quantity: i.quantity, price: i.price })),
    raw:          o,
  };
}

function normalizeShopifyOrder(o) {
  // Formato DB: columnas snake_case, items ya como array parseado
  const items = Array.isArray(o.items)
    ? o.items.map(i => ({ title: i.name || i.title, quantity: i.quantity, price: i.price }))
    : [];
  return {
    _key:             `shopify-${o.shopify_order_id || o.id}`,
    source:           'shopify',
    rawId:            o.shopify_order_id || o.id,
    dbId:             o.id,
    customerName:     o.customer_name || 'Cliente desconocido',
    phone:            o.customer_phone || '—',
    date:             o.shopify_created_at ? new Date(o.shopify_created_at) : new Date(0),
    total:            Number(o.total_price || 0),
    shopifyName:      o.shopify_name,
    financialStatus:  (o.financial_status || '').toUpperCase(),
    fulfillmentStatus:(o.fulfillment_status || '').toUpperCase(),
    crmStatus:        o.crm_status || 'nuevo',
    items,
    raw:              o,
  };
}

// ─── Filtros de fecha ─────────────────────────────────────────────
function filterByDate(orders, dateFilter, customDate) {
  if (dateFilter === 'all') return orders;
  const now = new Date();
  if (dateFilter === 'today' || (dateFilter === 'custom' && customDate)) {
    const day = dateFilter === 'today' ? orderDay(now) : customDate;
    return orders.filter(order => orderDay(order.date) === day);
  }
  const cutoffs = {
    week:  new Date(now - 7  * 24 * 60 * 60 * 1000),
    month: new Date(now - 30 * 24 * 60 * 60 * 1000),
  };
  const cutoff = cutoffs[dateFilter];
  return cutoff ? orders.filter(o => o.date >= cutoff) : orders;
}

function filterBySource(orders, sourceFilter) {
  if (sourceFilter === 'all') return orders;
  return orders.filter(o => o.source === sourceFilter);
}

// ─── Estados CRM unificados ──────────────────────────────────────
const CRM_STATUSES = [
  { key: 'nuevo',         label: 'Nuevo',          color: '#a78bfa', bg: '#1e1030' },
  { key: 'por_despachar', label: 'Por despachar',  color: '#fb923c', bg: '#2e1500' },
  { key: 'asignado_ruta',label: 'Asignado a ruta', color: '#a78bfa', bg: '#211b36' },
  { key: 'en_camino',     label: 'En camino',      color: '#38bdf8', bg: '#0c2030' },
  { key: 'no_entregado',  label: 'No entregado',   color: '#fb923c', bg: '#321b0d' },
  { key: 'entregado',     label: 'Entregado',      color: '#2dd4bf', bg: '#07231f' },
  { key: 'paid',          label: 'Pagado',          color: '#22c55e', bg: '#052010' },
  { key: 'cancelled',     label: 'Cancelado',      color: '#f87171', bg: '#2d1a1a' },
];

function getCrmStatusStyle(status) {
  return CRM_STATUSES.find(s => s.key === status)
    || { label: status || 'Nuevo', color: '#a78bfa', bg: '#1e1030' };
}

// ─── Estado bot → label/color ─────────────────────────────────────
function getBotStatusStyle(status, colors) {
  const crm = getCrmStatusStyle(status);
  return {
    draft:            { label: 'Nuevo',          color: colors.purpleSoft, bg: '#1e1030' },
    sent:             { label: 'Nuevo',          color: colors.purpleSoft, bg: '#1e1030' },
    payment_received: { label: 'Pago recibido',  color: colors.info, bg: '#0c2030' },
    nuevo:            crm,
    por_despachar:    crm,
    asignado_ruta:    crm,
    en_camino:        crm,
    no_entregado:     { label: 'No entregado', color: '#fb923c', bg: '#321b0d' },
    entregado:        crm,
    paid:             { label: 'Pagado',         color: colors.success, bg: '#052010' },
    cancelled:        { label: 'Cancelado',      color: colors.dangerSoft, bg: '#2d1a1a' },
    failed:           { label: 'Fallido',        color: colors.dangerSoft, bg: '#2d1a1a' },
  }[status] || { label: status, color: colors.textSecondary, bg: colors.bgHover };
}

function getShopifyFinancialStyle(status, colors) {
  return {
    PAID:               { label: 'Pagado',        color: colors.green,         bg: colors.bgAccent },
    PENDING:            { label: 'Pendiente',     color: colors.yellow,        bg: '#2e2100' },
    REFUNDED:           { label: 'Reembolsado',   color: colors.textSecondary, bg: colors.bgHover },
    PARTIALLY_REFUNDED: { label: 'Rem. parcial',  color: colors.textSecondary, bg: colors.bgHover },
    VOIDED:             { label: 'Anulado',       color: colors.red,           bg: '#2d1a1a' },
    AUTHORIZED:         { label: 'Autorizado',    color: colors.tealSoft,            bg: '#0d2929' },
  }[status] || { label: status || '—', color: colors.textSecondary, bg: colors.bgHover };
}

function getShopifyFulfillmentStyle(status, colors) {
  return {
    FULFILLED:   { label: 'Enviado',    color: colors.green },
    UNFULFILLED: { label: 'Sin enviar', color: colors.yellow },
    PARTIAL:     { label: 'Parcial',    color: colors.yellow },
    RESTOCKED:   { label: 'Devuelto',   color: colors.textSecondary },
    IN_PROGRESS: { label: 'En proceso', color: colors.tealSoft },
  }[status] || { label: status || '—', color: colors.textSecondary };
}

// ─── Componente principal ─────────────────────────────────────────
export default function OrdersPanel({ canRemoveRouteOrder = false, onSelectConversation, onOrderPaid, onOrderUnpaid, paymentsMode = false, chatMessages, onLoadChatMessages, onDeleteChatMessage, onSendChatReply }) {
  const [returnOrder,setReturnOrder]=useState(null);
  const { colors, isDark } = useTheme();
  const orderCardTheme = {
    '--order-panel': colors.bgPanel, '--order-sub': colors.bgSub, '--order-hover': colors.bgHover,
    '--order-border': colors.border, '--order-border-strong': colors.borderStrong,
    '--order-text': colors.textPrimary, '--order-muted': colors.textSecondary,
    '--order-accent': colors.green, '--order-danger': colors.red,
    '--order-repeat-bg': colors.bgAccent, '--order-repeat-text': isDark ? colors.teal : '#075b47',
    colorScheme: isDark ? 'dark' : 'light',
  };
  const [botOrders,        setBotOrders]        = useState([]);
  const unmarkingPayment = useRef(false);
  const [paymentEdit, setPaymentEdit] = useState(null);
  const [shopifyOrders,    setShopifyOrders]    = useState([]);
  const [scheduledOrders,  setScheduledOrders]  = useState([]);
  const [loading,          setLoading]          = useState(true);
  const [ordersLoaded,     setOrdersLoaded]     = useState(false);
  const [shopifyLoaded,    setShopifyLoaded]    = useState(false);
  const [toast,            setToast]            = useState(null);
  const [syncing,          setSyncing]          = useState(null);
  const [activeTab,        setActiveTab]        = useState(paymentsMode ? 'accounts' : 'orders');
  const [syncingAll,    setSyncingAll]    = useState(false);
  const [lastSync,      setLastSync]      = useState(null);

  // Cobranza: pedidos entregados con pago por transferencia y sin comprobante
  const [charges,        setCharges]        = useState([]);
  const [chargeSettings, setChargeSettings] = useState(null);
  const [chargeSel,      setChargeSel]      = useState(new Set()); // Set de `${source}:${id}`
  const [sendingCharge,  setSendingCharge]  = useState(false);
  const [chargePreview,  setChargePreview]  = useState(null);      // pedido cuyo mensaje se está mirando
  const [chargeResults,  setChargeResults]  = useState(null);      // resumen del último envío
  const [chargeSearch,   setChargeSearch]   = useState('');
  const [chargeFilter,   setChargeFilter]   = useState('all');     // all | urgent | proof | uncontacted
  const [chargeClientType, setChargeClientType] = useState('all'); // all | empresa | personal
  const [chargeFrom,     setChargeFrom]     = useState('');
  const [chargeTo,       setChargeTo]       = useState('');

  // Nuevo pedido manual
  const [newOrder, setNewOrder] = useState(null);
  const [removingRouteOrder, setRemovingRouteOrder] = useState(null);

  // Selección masiva
  const [selected,       setSelected]      = useState(new Set()); // Set de _key
  const [bulkStatus,     setBulkStatus]    = useState('');
  const [applyingBulk,   setApplyingBulk]  = useState(false);
  const [exportingDispatch, setExportingDispatch] = useState(false);
  const [exportingMissingAddresses, setExportingMissingAddresses] = useState(false);

  // Drawer de conversación
  const [convDrawer,     setConvDrawer]     = useState(null);
  const [drawerConversationId, setDrawerConversationId] = useState(null);
  const [drawerChannels, setDrawerChannels] = useState([]);
  const [drawerChannelsStatus, setDrawerChannelsStatus] = useState('');
  const [drawerChannelsRetry, setDrawerChannelsRetry] = useState(0);
  const [drawerMsgs,     setDrawerMsgs]     = useState([]);
  const [drawerLoading,  setDrawerLoading]  = useState(false);
  const [drawerError,    setDrawerError]    = useState(false);
  const [drawerDrafts, setDrawerDrafts] = useState({});
  const [drawerSendError, setDrawerSendError] = useState('');
  const [drawerSending, setDrawerSending] = useState(false);
  const [drawerTransferLoading, setDrawerTransferLoading] = useState(false);
  const drawerSendLock = useRef(false);
  const drawerRequestRef = useRef(0);
  const [accountsRefresh, setAccountsRefresh] = useState(0);
  const drawerEndRef = useRef(null);
  const drawerReplyRef = useRef(null);

  const closeConvDrawer = useCallback(() => {
    drawerRequestRef.current += 1;
    setConvDrawer(null);
  }, []);

  const loadDrawerMessages = useCallback(async (convId) => {
    const requestId = ++drawerRequestRef.current;
    setDrawerConversationId(convId);
    setDrawerMsgs([]);
    setDrawerError(false);
    setDrawerSendError('');
    setDrawerLoading(true);
    try {
      const data = await (onLoadChatMessages
        ? onLoadChatMessages(convId, { preview: paymentsMode })
        : conversationsAPI.getMessages(convId, { preview: paymentsMode }));
      if (requestId !== drawerRequestRef.current) return;
      // getMessages devuelve { conversation, messages } — extraer solo el array
      const msgs = Array.isArray(data) ? data : (data?.messages || []);
      setDrawerMsgs(msgs);
    } catch {
      if (requestId === drawerRequestRef.current) setDrawerError(true);
    } finally {
      if (requestId === drawerRequestRef.current) setDrawerLoading(false);
    }
  }, [onLoadChatMessages, paymentsMode]);

  const openConvDrawer = useCallback((convId, name, phone, orderLabel, voucherRequest) => {
    if (!convId) return;
    setConvDrawer({ convId, name, phone, orderLabel, voucherRequest, accountsRefresh });
    setDrawerDrafts({});
    setDrawerChannels([]);
    setDrawerChannelsStatus('');
    loadDrawerMessages(convId);
  }, [accountsRefresh, loadDrawerMessages]);

  useEffect(() => {
    const phone = comparablePhone(convDrawer?.phone);
    if (!paymentsMode || !phone || !convDrawer?.convId) return;
    let cancelled = false;
    setDrawerChannelsStatus('loading');
    conversationsAPI.getByPhone(phone).then(rows => {
      if (cancelled) return;
      setDrawerChannels(paymentChatChannels(convDrawer.convId, phone, rows));
      setDrawerChannelsStatus('');
    }).catch(() => {
      if (!cancelled) setDrawerChannelsStatus('error');
    });
    return () => { cancelled = true; };
  }, [paymentsMode, convDrawer, drawerChannelsRetry]);

  useEffect(() => {
    if (!convDrawer) return;
    const closeOnEscape = event => { if (event.key === 'Escape') closeConvDrawer(); };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [convDrawer, closeConvDrawer]);

  const drawerLiveMsgs = chatMessages?.[drawerConversationId];
  const visibleDrawerMsgs = useMemo(() => {
    if (!drawerLiveMsgs?.length) return drawerMsgs;
    const byId = new Map(drawerMsgs.map(message => [message.id, message]));
    for (const message of drawerLiveMsgs) {
      byId.set(message.id, message.hidden_from_chat_at ? message : { ...byId.get(message.id), ...message });
    }
    return [...byId.values()].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
  }, [drawerMsgs, drawerLiveMsgs]);

  const lastDrawerMessageId = visibleDrawerMsgs.at(-1)?.id;
  useEffect(() => {
    if (!drawerLoading && lastDrawerMessageId != null) {
      drawerEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    }
  }, [drawerLoading, drawerConversationId, lastDrawerMessageId]);

  const drawerDraft = drawerDrafts[drawerConversationId] || '';
  const drawerCanReply = Boolean(onSendChatReply && drawerConversationId && !drawerLoading && !drawerError);
  const drawerSendDisabled = !drawerCanReply || drawerSending || drawerTransferLoading || !drawerDraft.trim();
  const drawerShortcutDisabled = !drawerCanReply || drawerSending || drawerTransferLoading || Boolean(drawerDraft.trim());
  const currentVoucherRequest = convDrawer?.accountsRefresh === accountsRefresh ? convDrawer.voucherRequest : '';
  const drawerVoucherRequest = currentVoucherRequest
    || 'Si ya hiciste la transferencia, ¿nos puedes enviar el comprobante por este chat para revisarlo? ¡Gracias!';

  const insertDrawerReply = text => {
    setDrawerDrafts(drafts => drafts[drawerConversationId]?.trim() ? drafts : {
      ...drafts,
      [drawerConversationId]: text,
    });
    drawerReplyRef.current?.focus();
  };

  const insertTransferDetails = async () => {
    if (drawerShortcutDisabled) return;
    const requestId = drawerRequestRef.current;
    setDrawerTransferLoading(true);
    setDrawerSendError('');
    try {
      const { text } = await conversationsAPI.getPaymentOptions(drawerConversationId, { params: { view: 'transfer' } });
      if (requestId !== drawerRequestRef.current) return;
      if (text.length > 4096) {
        setDrawerSendError('Los datos de transferencia superan los 4096 caracteres. Revisa el texto en Ajustes.');
        return;
      }
      insertDrawerReply(text);
    } catch (error) {
      if (requestId !== drawerRequestRef.current) return;
      setDrawerSendError(error.response?.status === 409
        ? error.response.data?.error || 'Configura primero los datos de transferencia en Ajustes.'
        : 'No se pudieron cargar los datos de transferencia. Intenta de nuevo.');
    } finally {
      setDrawerTransferLoading(false);
    }
  };

  const refreshDrawerAccounts = () => {
    if (currentVoucherRequest) {
      setDrawerDrafts(drafts => Object.fromEntries(
        Object.entries(drafts).filter(([, text]) => text !== currentVoucherRequest),
      ));
    }
    setAccountsRefresh(value => value + 1);
  };
  const sendDrawerReply = async event => {
    event.preventDefault();
    const text = drawerDraft.trim();
    if (drawerSendDisabled || drawerSendLock.current) return;
    const conversationId = drawerConversationId;
    const requestId = drawerRequestRef.current;
    drawerSendLock.current = true;
    setDrawerSending(true);
    setDrawerSendError('');
    try {
      await onSendChatReply(conversationId, text);
      if (requestId === drawerRequestRef.current) {
        setDrawerDrafts(drafts => ({ ...drafts, [conversationId]: '' }));
      }
    } catch (error) {
      if (requestId === drawerRequestRef.current) {
        const detail = error.response?.data;
        setDrawerSendError(detail?.message || detail?.error || 'No se pudo confirmar el envío. Revisa el historial antes de volver a intentarlo.');
      }
    } finally {
      drawerSendLock.current = false;
      setDrawerSending(false);
    }
  };

  // Filtros
  const [searchQuery,  setSearchQuery]  = useState('');
  const [dateFilter,   setDateFilter]   = useState('all');
  const [customDate,   setCustomDate]   = useState('');
  const [sourceFilter, setSourceFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [zoneFilter, setZoneFilter] = useState('all');
  const [deliveryZones, setDeliveryZones] = useState([]);
  const [savingZone, setSavingZone] = useState(false);
  const [deliveryFilter, setDeliveryFilter] = useState('all');
  const [sendingDeliveryFollowUp, setSendingDeliveryFollowUp] = useState(false);
  const [deliveryFollowUpResults, setDeliveryFollowUpResults] = useState(null);
  const [page,         setPage]         = useState(1);
  const PAGE_SIZE = 50;

  const showToast = (msg, type = 'success') => {
    setToast({ msg, type });
    setTimeout(() => setToast(null), 3000);
  };

  const load = useCallback(async ({ keepList = false } = {}) => {
    if (!keepList) setLoading(true);
    try {
      const [botRes, shopifyRes, scheduledRes] = await Promise.all([
        api.get('/orders'),
        api.get('/orders/shopify').catch(() => null),
        api.get('/orders/scheduled').catch(() => ({ data: { orders: [] } })),
      ]);
      const currentOrders = botRes.data?.data || [];
      setBotOrders(currentOrders);
      setDeliveryZones(botRes.data?.deliveryZones || []);
      setOrdersLoaded(true);
      setScheduledOrders(scheduledRes.data?.orders || []);
      setShopifyLoaded(Boolean(shopifyRes));
      const currentShopifyOrders = shopifyRes?.data?.orders || [];
      if (shopifyRes) {
        setShopifyOrders(currentShopifyOrders);
        if (shopifyRes.data?.lastSync) setLastSync(new Date(shopifyRes.data.lastSync));
      } else {
        showToast('No se pudieron cargar los pedidos de Shopify. Los totales están pendientes.', 'error');
      }
      return { bot: currentOrders, shopify: currentShopifyOrders };
    } catch {
      setOrdersLoaded(false);
      showToast('Error cargando pedidos', 'error');
    } finally {
      if (!keepList) setLoading(false);
    }
  }, []);

  // ─── Cobranza ───────────────────────────────────────────────────
  const saveDeliveryZone = async (order, zoneId) => {
    setSavingZone(true);
    try {
      await api.patch('/orders/delivery-zone', {
        source: order.source,
        id: order.raw.id,
        zoneId: zoneId || null,
      });
      await load({ keepList: true });
    } catch (error) {
      showToast(error.response?.data?.error || 'No se pudo guardar la zona', 'error');
    } finally {
      setSavingZone(false);
    }
  };

  const hasReviewableProof = o => ['pending', 'pre_verified'].includes(o?.proof_status);

  const loadCharges = useCallback(async () => {
    if (chargeFrom && chargeTo && chargeFrom > chargeTo) {
      setCharges([]);
      showToast('La fecha Desde no puede ser posterior a Hasta', 'error');
      return;
    }
    try {
      const res = await api.get('/orders/pending-charge', {
        params: {
          ...(chargeFrom ? { from: chargeFrom } : {}),
          ...(chargeTo ? { to: chargeTo } : {}),
        },
      });
      setCharges(res.data?.orders || []);
      setChargeSettings(res.data?.settings || null);
      // Limpiar de la selección lo que ya no está por cobrar
      setChargeSel(prev => {
        const validKeys = new Set((res.data?.orders || []).filter(o => !hasReviewableProof(o)).map(o => `${o.source}:${o.id}`));
        return new Set([...prev].filter(k => validKeys.has(k)));
      });
    } catch {
      setCharges([]);
    }
  }, [chargeFrom, chargeTo]);

  useEffect(() => { loadCharges(); }, [loadCharges]);

  const chargeKey = (o) => `${o.source}:${o.id}`;

  const toggleCharge = (o) => {
    if (hasReviewableProof(o)) return;
    setChargeSel(prev => {
      const next = new Set(prev);
      const k = chargeKey(o);
      next.has(k) ? next.delete(k) : next.add(k);
      return next;
    });
  };

  const toggleAllCharges = () => {
    const chargeable = charges.filter(o => !hasReviewableProof(o));
    setChargeSel(prev =>
      prev.size === chargeable.length ? new Set() : new Set(chargeable.map(chargeKey))
    );
  };

  const sendCharges = async (mode = 'charge') => {
    const selection = charges
      .filter(o => chargeSel.has(chargeKey(o)) && !hasReviewableProof(o))
      .map(o => ({ source: o.source, id: o.id }));
    if (selection.length === 0) return;

    const selectedOrders = charges.filter(o => chargeSel.has(chargeKey(o)) && !hasReviewableProof(o));
    const clients = new Set(selectedOrders.map(o => normalizeChargePhone(o.customer_phone) || `${o.source}:${o.id}`)).size;
    const action = mode === 'voucher' ? 'solicitud de comprobante' : 'cobro';
    if (!window.confirm(`¿Enviar ${action} por WhatsApp a ${clients} cliente${clients === 1 ? '' : 's'} por ${selection.length} pedido${selection.length === 1 ? '' : 's'}? Cada cliente recibirá un solo mensaje.`)) return;

    setSendingCharge(true);
    setChargeResults(null);
    try {
      const res = await api.post('/orders/send-charge', { orders: selection, mode });
      const { sent = 0, sentOrders = 0, queued = 0, failed = 0, results = [] } = res.data || {};
      setChargeResults(results);
      if (queued) showToast(`En cola: ${queued}. Aceptados por WhatsApp: ${sent}. Fallidos: ${failed}.`, failed ? 'error' : 'success');
      else if (failed === 0) showToast(`${sent} cliente${sent === 1 ? '' : 's'} · ${sentOrders} pedido${sentOrders === 1 ? '' : 's'} aceptados; pendientes de entrega`);
      else if (sent === 0) showToast(`No se pudo enviar ninguno de los ${failed}`, 'error');
      else showToast(`${sent} cliente${sent === 1 ? '' : 's'} aceptados, ${failed} sin enviar`, 'error');
      setChargeSel(new Set());
      await loadCharges();
    } catch (err) {
      showToast(err.response?.data?.error || 'Error enviando los cobros', 'error');
    } finally {
      setSendingCharge(false);
    }
  };

  const cancelScheduled = async (id) => {
    if (!window.confirm('¿Cancelar este pedido agendado?')) return;
    try {
      await api.patch(`/orders/scheduled/${id}/cancel`);
      showToast('Pedido agendado cancelado');
      await load();
    } catch (err) {
      showToast(err.response?.data?.error || 'Error al cancelar', 'error');
    }
  };

  const handleSyncAll = async () => {
    setSyncingAll(true);
    try {
      const res = await api.post('/orders/shopify/sync');
      showToast(`✅ Sincronizadas ${res.data.synced} órdenes de Shopify`);
      await load();
    } catch (err) {
      showToast(err.response?.data?.error || 'Error sincronizando con Shopify', 'error');
    } finally {
      setSyncingAll(false);
    }
  };

  useEffect(() => { load(); }, [load]);

  // Normalizar y mezclar
  const allNormalized = [
    ...botOrders.map(normalizeBotOrder),
    ...shopifyOrders.map(normalizeShopifyOrder),
  ].sort((a, b) => b.date - a.date);

  // Aplicar filtros
  let filtered = statusFilter === 'upcoming' ? allNormalized : filterByDate(allNormalized, dateFilter, customDate);
  filtered = filterBySource(filtered, sourceFilter);
  if (zoneFilter !== 'all') {
    filtered = filtered.filter(order => (order.raw.delivery_zone?.id || 'unassigned') === zoneFilter);
  }
  if (deliveryFilter !== 'all') {
    filtered = filtered.filter(({ raw: { delivery_follow_up: delivery } }) =>
      deliveryFilter === 'issues' ? delivery?.repeated || delivery?.pending : delivery?.[deliveryFilter]
    );
  }
  if (statusFilter !== 'all') {
    filtered = filtered.filter(o => {
      // Estado CRM unificado: bot usa botStatus, Shopify usa crmStatus
      const crmKey = o.source === 'bot' ? o.botStatus : o.crmStatus;
      // Mapeos legacy bot → CRM (payment_received = pagado pero pendiente envío)
      const legacyMap = { draft: 'nuevo', sent: 'nuevo', payment_received: 'por_despachar' };
      const effective = legacyMap[crmKey] || crmKey;
      if (statusFilter === 'entregado' && o.raw.warehouse_sale && o.raw.delivered_at && crmKey === 'paid') return true;
      if (statusFilter === 'upcoming') return String(o.raw.delivery_date || '').slice(0, 10) > orderDay(new Date()) && !['cancelled', 'entregado'].includes(effective);
      return effective === statusFilter;
    });
  }
  if (searchQuery.trim()) {
    const q = searchQuery.trim().toLowerCase();
    const crmReference = /^#?\s*dr\s*-?\s*(\d+)$/.exec(q);
    if (crmReference) {
      const label = crmOrderLabel(crmReference[1]);
      filtered = filtered.filter(order => order.orderName === label);
    } else {
      const qDigits = q.replace(/\D/g, '');
      filtered = filtered.filter(o =>
        (o.customerName || '').toLowerCase().includes(q) ||
        (o.raw.warehouse_payment_receiver_name || '').toLowerCase().includes(q) ||
        (o.raw.warehouse_sale && !o.raw.customer_name?.trim() && 'cliente sin identificar'.includes(q)) ||
        (qDigits && (o.phone || '').replace(/\D/g, '').includes(qDigits)) ||
        String(o.rawId || '').toLowerCase().includes(q) ||
        (o.shopifyName || '').toLowerCase().includes(q)
      );
    }
  }

  const totalPages  = Math.ceil(filtered.length / PAGE_SIZE);
  const paginated   = filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  const { pending, salesVisible, salesMonth } = orderPanelTotals(allNormalized, filtered);
  const totalsAvailable = ordersLoaded && shopifyLoaded;
  const formatSales = amount => totalsAvailable ? `$${amount.toLocaleString('es-CL')}` : '—';

  const dateFilterLabel = {
    all:    'Ventas en vista',
    today:  'Ventas hoy',
    week:   'Ventas 7 días',
    month:  'Ventas 30 días',
    custom: customDate ? `Ventas ${new Date(customDate + 'T12:00:00').toLocaleDateString('es-CL', { day: 'numeric', month: 'short' })}` : 'Ventas día',
  }[dateFilter] || 'Ventas';

  // Reset página + selección si el filtro cambia
  const setSearchQueryR  = v => { setSearchQuery(v); setPage(1); setSelected(new Set()); };
  const setDateFilterR   = v => { setDateFilter(v); if (v !== 'custom') setCustomDate(''); setPage(1); setSelected(new Set()); };
  const setSourceFilterR = v => { setSourceFilter(v); setPage(1); setSelected(new Set()); };
  const setStatusFilterR = v => { setStatusFilter(v); setPage(1); setSelected(new Set()); };

  // Selección
  const toggleSelect = key => setSelected(prev => {
    const next = new Set(prev);
    next.has(key) ? next.delete(key) : next.add(key);
    return next;
  });
  const selectAll   = () => setSelected(new Set(filtered.map(o => o._key)));
  const deselectAll = () => setSelected(new Set());
  const allSelected = filtered.length > 0 && filtered.every(o => selected.has(o._key));

  const getSelOrders = () => filtered.filter(o => selected.has(o._key));
  const followUpOrders = getSelOrders().filter(o => o.raw.delivery_follow_up?.canSend);

  const sendDeliveryFollowUp = async () => {
    if (sendingDeliveryFollowUp || !followUpOrders.length || followUpOrders.length > MAX_DELIVERY_FOLLOW_UP_ORDERS) return;
    const orders = followUpOrders.map(({ source, rawId }) => ({ source, id: String(rawId) }));
    if (!window.confirm(`¿Encolar un seguimiento de entrega por WhatsApp para los clientes de ${orders.length} pedidos seleccionados? La IA redactará un aviso por cliente.`)) return;
    setSendingDeliveryFollowUp(true);
    setDeliveryFollowUpResults(null);
    try {
      const { data } = await api.post('/orders/delivery-follow-up', { orders }, { timeout: 180000 });
      setDeliveryFollowUpResults({ entries: data.results });
    } catch (error) {
      setDeliveryFollowUpResults({ error: error.response?.data?.error || 'No se pudo obtener el resultado. Revisa los chats antes de repetir el envío.' });
    } finally {
      setSendingDeliveryFollowUp(false);
    }
  };

  // Aplicar cambio masivo de estado
  const handleBulkApply = async () => {
    if (!bulkStatus || selected.size === 0) return;
    const selOrders  = getSelOrders();
    const botIds     = selOrders.filter(o => o.source === 'bot').map(o => o.rawId);
    const shopifyIds = selOrders.filter(o => o.source === 'shopify').map(o => String(o.rawId));
    setApplyingBulk(true);
    try {
      const res = await api.patch('/orders/bulk-status', { status: bulkStatus, botIds, shopifyIds });
      showToast(`✅ ${res.data.updated} órdenes → "${CRM_STATUSES.find(s=>s.key===bulkStatus)?.label || bulkStatus}"`);
      setSelected(new Set()); setBulkStatus(''); await load();
    } catch (err) { showToast(err.response?.data?.error || 'Error al actualizar', 'error'); }
    finally { setApplyingBulk(false); }
  };

  // Anular masivo
  const handleBulkCancel = async () => {
    if (selected.size === 0) return;
    const selOrders  = getSelOrders();
    const botIds     = selOrders.filter(o => o.source === 'bot').map(o => o.rawId);
    const shopifyIds = selOrders.filter(o => o.source === 'shopify').map(o => String(o.rawId));
    setApplyingBulk(true);
    try {
      const res = await api.patch('/orders/bulk-status', { status: 'cancelled', botIds, shopifyIds });
      showToast(`🚫 ${res.data.updated} órdenes anuladas`);
      setSelected(new Set()); await load();
    } catch (err) { showToast(err.response?.data?.error || 'Error al anular', 'error'); }
    finally { setApplyingBulk(false); }
  };

  // Eliminar masivo
  const handleBulkDelete = async () => {
    if (selected.size === 0) return;
    if (!window.confirm(`¿Eliminar ${selected.size} pedido(s) permanentemente?`)) return;
    const selOrders  = getSelOrders();
    const botIds     = selOrders.filter(o => o.source === 'bot').map(o => o.rawId);
    const shopifyIds = selOrders.filter(o => o.source === 'shopify').map(o => String(o.rawId));
    setApplyingBulk(true);
    try {
      const res = await api.delete('/orders/bulk', { data: { botIds, shopifyIds } });
      showToast(`🗑️ ${res.data.deleted} órdenes eliminadas`);
      setSelected(new Set()); await load();
    } catch (err) { showToast(err.response?.data?.error || 'Error al eliminar', 'error'); }
    finally { setApplyingBulk(false); }
  };

  // ─── Export para despacho ─────────────────────────────────────────
  const exportMissingAddresses = async () => {
    setExportingMissingAddresses(true);
    try {
      const { data } = await api.get('/orders/reports/customers-without-address', { responseType: 'blob' });
      const url = URL.createObjectURL(data);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'clientes_entregados_sin_direccion.csv';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      showToast('No se pudo descargar el listado de clientes sin dirección', 'error');
    } finally {
      setExportingMissingAddresses(false);
    }
  };

  const handleExportXlsx = async () => {
    setExportingDispatch(true);
    try {
      // La selección del listado general puede incluir historial. El archivo de
      // despacho siempre usa la misma cola validada que el módulo de Rutas.
      const { data } = await api.get('/delivery/orders');
      const dispatchOrders = Array.isArray(data?.orders) ? data.orders : [];
      if (dispatchOrders.length === 0) {
        showToast('No hay pedidos pendientes de despacho', 'error');
        return;
      }

      const XLSX = await import('xlsx');
      const HEADERS = [
        'Título* Requerido', 'Dirección completa* Requerida', 'Carga',
        'Hora inicial', 'Hora final', 'Tiempo de servicio', 'Notas',
        'Latitud', 'Longitud', 'ID de referencia', 'Habilidades requeridas',
        'Habilidades opcionales', 'Persona de contacto', 'Teléfono de contacto',
        'Hora inicial 2', 'Hora final 2', 'Carga 2', 'Carga 3', 'Prioridad',
        'SMS', 'Correo electrónico de contacto', 'Carga pick', 'Carga pick 2',
        'Carga pick 3', 'Fecha programada', 'Tipo de visita',
      ];

      const dataRows = dispatchOrders.map(order => {
        const row = new Array(26).fill('');
        row[0] = `${order.orderName || `#${order.id}`}${order.customerName || 'Cliente'}`;
        row[1] = [order.fullAddress || (order.lat != null && order.lng != null ? `${order.lat}, ${order.lng}` : ''), order.address2, order.addressDescription].filter(Boolean).join(' · ');
        row[7] = order.lat ?? '';
        row[8] = order.lng ?? '';

        const itemsText = (order.items || []).map(i => {
          const name = i.name || i.title || i.product_name || '?';
          const price = i.price ? ` - $${Number(i.price).toLocaleString('es-CL')}` : '';
          return `${i.quantity}x ${name}${price}`;
        }).join(', ');
        const total = Number(order.totalPrice) || 0;
        row[6] = itemsText + (total ? ` | Total: $${total.toLocaleString('es-CL')}` : '');

        const phone = (order.phone || '').replace(/\D/g, '').replace(/^56/, '');
        if (phone) row[13] = Number(phone);
        return row;
      });

      const ws = XLSX.utils.aoa_to_sheet([HEADERS, ...dataRows]);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, 'Hoja 91');
      const fecha = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Santiago', year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(new Date());
      XLSX.writeFile(wb, `despacho_${fecha}.xlsx`);
      showToast(`Despacho exportado: ${dispatchOrders.length} pedidos`);
    } catch (err) {
      showToast(err.response?.data?.error || 'No se pudo exportar el despacho', 'error');
    } finally {
      setExportingDispatch(false);
    }
  };

  const handleRemoveRouteOrder = async order => {
    if (removingRouteOrder) return;
    const label = order.source === 'bot' ? crmOrderLabel(order.rawId) : order.shopifyName;
    if (!window.confirm(`¿Quitar ${label} de la ruta? El pedido quedará por despachar.`)) return;
    setRemovingRouteOrder(order._key);
    try {
      await api.delete(`/delivery/orders/${encodeURIComponent(`${order.source}_${order.rawId}`)}/route`);
      await load({ keepList: true });
      showToast('Pedido quitado de la ruta');
    } catch (error) {
      showToast(error.response?.data?.error || 'No se pudo quitar el pedido de la ruta', 'error');
    } finally {
      setRemovingRouteOrder(null);
    }
  };

  const handleStatusChange = async (orderId, newStatus) => {
    try {
      const order = botOrders.find(item => item.id === orderId);
      if (newStatus === 'paid' && order?.payment_record_source === 'collection_cash_reset') {
        await api.patch('/orders/history-payment', { source: 'bot', id: orderId, paymentMethod: 'efectivo' });
        await load({ keepList: true });
      } else {
        const updated = await ordersAPI.setStatus(orderId, newStatus);
        setBotOrders(prev => prev.map(o => o.id === orderId ? { ...o, status: updated.status } : o));
      }
      if (newStatus === 'paid') onOrderPaid?.();
      showToast('Estado actualizado');
    } catch { showToast('Error actualizando estado', 'error'); }
  };

  const handleUnmarkPaid = async order => {
    if (unmarkingPayment.current || !window.confirm('¿Quitar la marca de pago de este pedido?')) return;
    const sessionToken = authSession.token;
    unmarkingPayment.current = true;
    try {
      const saved = await saveCollectionPayment({
        order,
        canSave: current => current.status === 'paid',
        refresh: async () => {
          if (!authSession.isCurrent(sessionToken)) return null;
          const orders = await load({ keepList: true });
          return authSession.isCurrent(sessionToken) ? orders?.bot.find(current => current.id === order.id) : null;
        },
        save: async current => {
          const { data } = await api.patch(`/orders/${current.id}/unmark-paid`, orderPaymentResetPayload(current));
          if (authSession.isCurrent(sessionToken)) {
            setBotOrders(previous => previous.map(item => item.id === current.id ? { ...item, ...data.data } : item));
          }
        },
      });
      if (!saved || !authSession.isCurrent(sessionToken)) return;
      onOrderUnpaid?.();
      showToast('Marca de pago quitada');
      await load({ keepList: true });
    } catch (err) {
      if (authSession.isCurrent(sessionToken)) {
        showToast(err.response?.data?.error || 'No se pudo quitar la marca de pago', 'error');
      }
    } finally {
      unmarkingPayment.current = false;
    }
  };

  const savePaymentEdit = async changes => {
    const order = paymentEdit;
    const sessionToken = authSession.token;
    const saved = await saveCollectionPayment({
      order,
      canSave: current => current.can_edit_payment_method,
      refresh: async () => {
        if (!authSession.isCurrent(sessionToken)) return null;
        const lists = await load({ keepList: true });
        if (!authSession.isCurrent(sessionToken)) return null;
        const current = lists?.[order.source].find(row => String(order.source === 'bot' ? row.id : row.shopify_order_id) === String(order.id));
        return current && toPaymentEditOrder(order.source, order.id, order.label, current);
      },
      save: current => api.patch('/orders/history-payment-method', orderPaymentEditPayload(current, changes)),
    });
    if (!saved || !authSession.isCurrent(sessionToken)) return;
    if (order.status === 'paid' && order.payment_method === 'efectivo' && changes.method === 'transferencia') onOrderUnpaid?.();
    showToast('Medio de pago actualizado');
    await load({ keepList: true });
  };

  const handleDispatch = async (source, id, paymentMethod, details) => {
    const { data } = await api.patch('/orders/mark-dispatched', { source, id, paymentMethod, ...details });
    if (source === 'bot') {
      setBotOrders(prev => prev.map(order => order.id === id ? { ...order, ...data.data } : order));
    } else {
      setShopifyOrders(prev => prev.map(order => (order.shopify_order_id || order.id) === id
        ? { ...order, ...data.data } : order));
    }
    const paid = data.data.status === 'paid' || data.data.financial_status?.toUpperCase() === 'PAID';
    if (paid && !details?.updateDetails) onOrderPaid?.();
    showToast(details?.updateDetails ? 'Datos del despacho actualizados'
      : !paid && data.data.payment_method === 'transferencia'
        ? 'Despacho registrado · Transferencia pendiente de confirmación' : 'Despacho registrado');
    await load({ keepList: true });
  };

  const handleResendLink = async (orderId) => {
    try {
      await ordersAPI.resendLink(orderId);
      showToast('Link de pago reenviado ✅');
    } catch (err) { showToast(err.response?.data?.error || 'Error reenviando link', 'error'); }
  };

  const handleSyncShopify = async (orderId) => {
    setSyncing(orderId);
    try {
      const result = await ordersAPI.syncShopify(orderId);
      setBotOrders(prev => prev.map(o => o.id === orderId ? { ...o, status: result.localStatus } : o));
      showToast(`Shopify: ${result.shopifyStatus} → ${result.localStatus}`);
    } catch (err) { showToast(err.response?.data?.error || 'Error sincronizando', 'error'); }
    finally { setSyncing(null); }
  };

  return (
    <>
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', height: '100vh', backgroundColor: colors.bgApp, overflow: 'hidden' }}>

      {/* Header */}
      <div style={{ padding: '14px clamp(12px, 3vw, 24px)', backgroundColor: colors.bgPanel, borderBottom: `1px solid ${colors.border}`, display: 'flex', alignItems: 'center', gap: '12px', flexWrap:'wrap' }}>
        {paymentsMode ? <DollarSign size={20} color={colors.green} /> : <ShoppingBag size={20} color={colors.green} />}
        <h1 style={{ color: colors.textPrimary, fontSize: '17px', fontWeight: 600 }}>{paymentsMode ? 'Pagos' : 'Pedidos'}</h1>
        {/* Tabs */}
        <div style={{ display:'flex', gap:'4px', backgroundColor: colors.bgSecondary, borderRadius:'8px', padding:'3px', overflowX:'auto', maxWidth:'100%' }}>
          {(paymentsMode ? [
            { key: 'accounts', label: '📒 Cuentas y pedidos' },
            { key: 'charge', label: `💸 Por cobrar${charges.length ? ` (${charges.length})` : ''}` },
            { key: 'recon',  label: '🏦 Conciliación' },
            { key: 'proofs', label: '📎 Evidencias / vouchers' },
          ] : [
            { key: 'orders', label: 'Todos' },
            { key: 'scheduled', label: `📅 Agendados${scheduledOrders.filter(o=>o.status==='pending').length ? ` (${scheduledOrders.filter(o=>o.status==='pending').length})` : ''}` },
          ]).map(({ key, label }) => (
            <button key={key} onClick={() => setActiveTab(key)} style={{
              padding: '4px 12px', borderRadius: '6px', fontSize: '12px', fontWeight: 600, border: 'none', cursor: 'pointer',
              backgroundColor: activeTab === key ? colors.bgPanel : 'transparent',
              color: activeTab === key ? colors.textPrimary : colors.textMuted,
              boxShadow: activeTab === key ? `0 1px 3px rgba(0,0,0,0.2)` : 'none',
            }}>{label}</button>
          ))}
        </div>
        <div style={{ flex: 1 }} />
        {!paymentsMode && <button onClick={exportMissingAddresses} disabled={exportingMissingAddresses}
          style={{ display: 'flex', alignItems: 'center', gap: '6px', backgroundColor: colors.bgSecondary, color: colors.textPrimary, padding: '6px 12px', borderRadius: '8px', fontSize: '12px', border: '1px solid ' + colors.border, cursor: exportingMissingAddresses ? 'wait' : 'pointer' }}>
          <Download size={13} /> {exportingMissingAddresses ? 'Generando listado…' : 'Entregados sin dirección en ficha'}
        </button>}
        {!paymentsMode && <button onClick={() => setNewOrder({})}
          style={{ display: 'flex', alignItems: 'center', gap: '6px', backgroundColor: colors.green, color: 'white', padding: '6px 14px', borderRadius: '8px', fontSize: '12px', fontWeight: 600, border: 'none', cursor: 'pointer' }}>
          <Plus size={13} /> Nuevo pedido
        </button>}
        {!paymentsMode && lastSync && (
          <span style={{ fontSize: '11px', color: colors.textSecondary }}>
            Shopify: {lastSync.toLocaleString('es-CL', { day:'2-digit', month:'2-digit', hour:'2-digit', minute:'2-digit' })}
          </span>
        )}
        {!paymentsMode && <button onClick={handleSyncAll} disabled={syncingAll}
          style={{ display: 'flex', alignItems: 'center', gap: '6px', backgroundColor: syncingAll ? colors.bgHover : '#0d2929', color: colors.tealSoft, padding: '6px 14px', borderRadius: '8px', fontSize: '12px', fontWeight: 500, border: '1px solid #1a4040', cursor: syncingAll ? 'not-allowed' : 'pointer', opacity: syncingAll ? 0.7 : 1 }}>
          <RefreshCw size={12} style={{ animation: syncingAll ? 'spin 1s linear infinite' : 'none' }} />
          {syncingAll ? 'Sincronizando...' : 'Sync Shopify'}
        </button>}
        {!paymentsMode && <button onClick={load} style={{ background: 'none', color: colors.textSecondary, padding: '6px', borderRadius: '50%', display: 'flex', border: 'none', cursor: 'pointer' }}>
          <RefreshCw size={15} />
        </button>}
      </div>

      {activeTab === 'proofs' && <PaymentProofsPanel onOpenConversation={onSelectConversation} onProofUpdated={loadCharges} />}
      {activeTab === 'accounts' && <PaymentAccountsPanel onOpenConversation={openConvDrawer} refreshKey={accountsRefresh} />}

      {/* ── Vista Agendados ── */}
      {activeTab === 'recon' && <ConciliacionPanel colors={colors} />}

      {activeTab === 'scheduled' && (
        <div style={{ flex: 1, overflowY: 'auto', padding: '20px 24px' }}>
          {loading ? (
            <div style={{ textAlign:'center', padding:'40px', color: colors.textMuted }}>Cargando...</div>
          ) : scheduledOrders.length === 0 ? (
            <div style={{ textAlign:'center', padding:'40px', color: colors.textMuted }}>
              <CalendarClock size={32} style={{ marginBottom:'12px', opacity:0.4 }} />
              <div>Sin pedidos agendados</div>
            </div>
          ) : (
            <div style={{ display:'flex', flexDirection:'column', gap:'10px' }}>
              {scheduledOrders.map(o => {
                const isPending   = o.status === 'pending';
                const isSent      = o.status === 'sent';
                const isCancelled = o.status === 'cancelled';
                // desired_date puede llegar como objeto Date (pg lo parsea) o string ISO
                const rawDate     = o.desired_date;
                const parsedDate  = rawDate ? new Date(rawDate instanceof Date ? rawDate : String(rawDate).slice(0, 10) + 'T12:00:00') : null;
                const dateStr     = parsedDate && !isNaN(parsedDate)
                  ? parsedDate.toLocaleDateString('es-CL', { weekday:'long', day:'numeric', month:'long' })
                  : '—';
                const isOverdue   = isPending && parsedDate && !isNaN(parsedDate) && parsedDate < new Date();
                const statusColor = isPending ? (isOverdue ? colors.dangerSoft : colors.purpleSoft) : isSent ? colors.success : colors.textMuted;
                const statusLabel = isPending ? (isOverdue ? '⚠️ Vencido' : '📅 Pendiente') : isSent ? '✓ Enviado' : 'Cancelado';
                return (
                  <div key={o.id} style={{ backgroundColor: colors.bgPanel, borderRadius:'12px', border:`1px solid ${isPending ? '#a78bfa30' : colors.border}`, padding:'14px 16px', display:'flex', gap:'12px', alignItems:'flex-start' }}>
                    <div style={{ flex:1 }}>
                      <div style={{ display:'flex', alignItems:'center', gap:'8px', marginBottom:'4px' }}>
                        <span style={{ fontWeight:600, color:colors.textPrimary, fontSize:'14px' }}>{o.customer_name || o.contact_name || o.phone}</span>
                        <span style={{ fontSize:'11px', color:colors.textMuted }}>{o.phone}</span>
                        <span style={{ marginLeft:'auto', fontSize:'11px', fontWeight:600, color:statusColor }}>{statusLabel}</span>
                      </div>
                      <div style={{ fontSize:'13px', color:colors.textSecondary, marginBottom:'4px' }}>
                        📦 {o.product_notes || 'Sin detalle de producto'}
                      </div>
                      <div style={{ display:'flex', gap:'12px', fontSize:'12px', color:colors.textMuted }}>
                        <span>📅 {dateStr}</span>
                        <span>Creado: {new Date(o.created_at).toLocaleDateString('es-CL')}</span>
                      </div>
                    </div>
                    <div style={{ display:'flex', gap:'6px', flexShrink:0 }}>
                      {o.conversation_id && (
                        <button
                          onClick={() => openConvDrawer(o.conversation_id, o.customer_name || o.contact_name, o.phone)}
                          title="Ver conversación"
                          style={{ padding:'5px 10px', borderRadius:'6px', border:`1px solid ${colors.border}`, background:'none', color:colors.tealSoft, fontSize:'11px', cursor:'pointer', display:'flex', alignItems:'center', gap:'4px' }}>
                          <MessageSquare size={12} /> Chat
                        </button>
                      )}
                      {isPending && (
                        <button
                          onClick={() => cancelScheduled(o.id)}
                          title="Cancelar pedido agendado"
                          style={{ padding:'5px 10px', borderRadius:'6px', border:'1px solid ' + colors.danger + '40', background:'none', color:colors.dangerSoft, fontSize:'11px', cursor:'pointer', display:'flex', alignItems:'center', gap:'4px' }}>
                          <BanIcon size={12} /> Cancelar
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* ── Vista Por cobrar ── */}
      {activeTab === 'charge' && (() => {
        const totalDeuda    = charges.reduce((s, o) => s + (o.total_price || 0), 0);
        const selCount      = chargeSel.size;
        const selTotal      = charges.filter(o => chargeSel.has(chargeKey(o)))
                                     .reduce((s, o) => s + (o.total_price || 0), 0);
        const fmt = n => `$${Math.round(n || 0).toLocaleString('es-CL')}`;
        const customerKey = o => {
          const phone = normalizeChargePhone(o.customer_phone);
          return phone ? `phone:${phone}` : `name:${String(o.customer_name || o.id).trim().toLowerCase()}`;
        };
        const groupMap = new Map();
        charges.forEach(o => {
          const key = customerKey(o);
          const current = groupMap.get(key) || {
            key, name: o.customer_name || 'Cliente sin nombre', phone: o.customer_phone || '',
            conversationId: o.conversation_id || null, orders: [], total: 0, oldestHours: 0,
            proofsPending: 0, proofsRejected: 0,
            clientType: o.client_type === 'empresa' ? 'empresa' : 'personal',
            taxDocumentType: o.tax_document_type === 'factura' ? 'factura' : 'boleta',
          };
          current.orders.push(o);
          current.total += Number(o.total_price) || 0;
          current.oldestHours = Math.max(current.oldestHours, Number(o.hours_owed) || 0);
          current.proofsPending += Number(o.proofs_pending) || 0;
          current.proofsRejected += Number(o.proofs_rejected) || 0;
          if (o.client_type === 'empresa') {
            current.clientType = 'empresa';
            current.taxDocumentType = 'factura';
          }
          if (!current.conversationId && o.conversation_id) current.conversationId = o.conversation_id;
          groupMap.set(key, current);
        });
        const allGroups = [...groupMap.values()].sort((a, b) => b.oldestHours - a.oldestHours || b.total - a.total);
        const search = chargeSearch.trim().toLowerCase();
        const visibleGroups = allGroups.filter(group => {
          const matchesSearch = !search || `${group.name} ${group.phone} ${group.orders.map(o => o.order_label).join(' ')}`.toLowerCase().includes(search);
          if (!matchesSearch) return false;
          if (chargeClientType !== 'all' && group.clientType !== chargeClientType) return false;
          if (chargeFilter === 'urgent') return group.oldestHours >= 48;
          if (chargeFilter === 'proof') return group.proofsPending > 0 || group.proofsRejected > 0;
          if (chargeFilter === 'uncontacted') return group.orders.some(o => !o.charge_requested_at);
          return true;
        });
        const visibleCharges = visibleGroups.flatMap(group => group.orders);
        const visibleChargeable = visibleCharges.filter(o => !hasReviewableProof(o));
        const urgentGroups = allGroups.filter(group => group.oldestHours >= 48).length;
        const proofGroups = allGroups.filter(group => group.proofsPending > 0).length;
        const uncontactedGroups = allGroups.filter(group => group.orders.some(o => !o.charge_requested_at)).length;
        const companyGroups = allGroups.filter(group => group.clientType === 'empresa');
        const personalGroups = allGroups.filter(group => group.clientType !== 'empresa');
        const companyDebt = companyGroups.reduce((sum, group) => sum + group.total, 0);
        const personalDebt = personalGroups.reduce((sum, group) => sum + group.total, 0);

        return (
          <div style={{ flex: 1, overflowY: 'auto', padding: '20px clamp(12px, 3vw, 24px)', display: 'flex', flexDirection: 'column', gap: '14px' }}>

            {/* Resumen + acción */}
            <div style={{ display:'flex', alignItems:'center', gap:'16px', backgroundColor: colors.bgPanel, border:`1px solid ${colors.border}`, borderRadius:'12px', padding:'14px 18px', flexWrap:'wrap' }}>
              <div>
                <div style={{ fontSize:'11px', color: colors.textMuted, fontWeight:600, textTransform:'uppercase', letterSpacing:'0.04em' }}>Por cobrar</div>
                <div style={{ fontSize:'22px', fontWeight:700, color:colors.amber }}>{fmt(totalDeuda)}</div>
                <div style={{ fontSize:'12px', color: colors.textMuted }}>
                  {allGroups.length} cliente{allGroups.length === 1 ? '' : 's'} · {charges.length} pedido{charges.length === 1 ? '' : 's'} sin pago confirmado
                </div>
              </div>

              <div style={{ flex: 1 }} />

              {selCount > 0 && (
                <div style={{ fontSize:'12px', color: colors.textSecondary, textAlign:'right' }}>
                  <div style={{ fontWeight:600, color: colors.textPrimary }}>{selCount} seleccionado{selCount === 1 ? '' : 's'}</div>
                  <div>{fmt(selTotal)}</div>
                </div>
              )}

              <button
                onClick={() => sendCharges('charge')}
                disabled={selCount === 0 || sendingCharge}
                style={{
                  display:'flex', alignItems:'center', gap:'7px',
                  backgroundColor: selCount === 0 ? colors.bgHover : colors.amberStrong,
                  color: selCount === 0 ? colors.textMuted : '#1c1206',
                  padding:'9px 16px', borderRadius:'8px', fontSize:'13px', fontWeight:700,
                  border:'none', cursor: selCount === 0 || sendingCharge ? 'not-allowed' : 'pointer',
                }}>
                <Send size={14} />
                {sendingCharge ? 'Enviando...' : 'Enviar cobro'}
              </button>

              <button
                onClick={() => sendCharges('voucher')}
                disabled={selCount === 0 || sendingCharge}
                style={{
                  display:'flex', alignItems:'center', gap:'7px',
                  backgroundColor: selCount === 0 ? colors.bgHover : colors.bgSecondary,
                  color: selCount === 0 ? colors.textMuted : colors.textPrimary,
                  padding:'9px 16px', borderRadius:'8px', fontSize:'13px', fontWeight:700,
                  border:`1px solid ${selCount === 0 ? colors.border : colors.tealSoft}`,
                  cursor: selCount === 0 || sendingCharge ? 'not-allowed' : 'pointer',
                }}>
                <MessageSquare size={14} />
                Pedir voucher
              </button>

              <button onClick={loadCharges} title="Recargar"
                style={{ background:'none', color: colors.textSecondary, padding:'7px', borderRadius:'50%', display:'flex', border:'none', cursor:'pointer' }}>
                <RefreshCw size={15} />
              </button>
            </div>

            <div style={{ display:'flex', alignItems:'end', gap:'9px', flexWrap:'wrap', padding:'11px 12px', backgroundColor:colors.bgSecondary, border:`1px solid ${colors.border}`, borderRadius:'10px' }}>
              <label style={{ display:'flex', flexDirection:'column', gap:'4px', color:colors.textMuted, fontSize:'10px', fontWeight:700, textTransform:'uppercase' }}>
                Desde
                <input type="date" value={chargeFrom} max={chargeTo || undefined} onChange={e => setChargeFrom(e.target.value)}
                  style={{ padding:'8px 10px', borderRadius:'7px', border:`1px solid ${colors.border}`, backgroundColor:colors.bgPanel, color:colors.textPrimary, colorScheme:'dark' }} />
              </label>
              <label style={{ display:'flex', flexDirection:'column', gap:'4px', color:colors.textMuted, fontSize:'10px', fontWeight:700, textTransform:'uppercase' }}>
                Hasta
                <input type="date" value={chargeTo} min={chargeFrom || undefined} onChange={e => setChargeTo(e.target.value)}
                  style={{ padding:'8px 10px', borderRadius:'7px', border:`1px solid ${colors.border}`, backgroundColor:colors.bgPanel, color:colors.textPrimary, colorScheme:'dark' }} />
              </label>
              {(chargeFrom || chargeTo) && <button onClick={() => { setChargeFrom(''); setChargeTo(''); }} style={{ padding:'8px 10px', borderRadius:'7px', border:`1px solid ${colors.border}`, background:'none', color:colors.textSecondary, cursor:'pointer', fontSize:'11px' }}>
                Limpiar fechas
              </button>}
              <span style={{ color:colors.textMuted, fontSize:'11px', marginLeft:'auto' }}>
                Se usa la fecha de entrega del pedido en America/Santiago.
              </span>
            </div>

            {/* Resumen de cartera: la unidad principal es el cliente, no el pedido. */}
            <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fit, minmax(150px, 1fr))', gap:'9px' }}>
              {[
                ['all', 'Clientes con deuda', allGroups.length, fmt(totalDeuda), colors.amber],
                ['urgent', 'Más de 48 horas', urgentGroups, 'prioridad alta', colors.dangerSoft],
                ['proof', 'Comprobante pendiente', proofGroups, 'requiere revisión', '#60a5fa'],
                ['uncontacted', 'Sin aviso de cobro', uncontactedGroups, 'contactar', colors.textPrimary],
              ].map(([key, label, value, detail, color]) => (
                <button key={key} onClick={() => setChargeFilter(key)} style={{
                  textAlign:'left', padding:'12px 14px', borderRadius:'10px', cursor:'pointer',
                  backgroundColor: chargeFilter === key ? colors.bgHover : colors.bgPanel,
                  border:`1px solid ${chargeFilter === key ? color : colors.border}`,
                }}>
                  <div style={{ color:colors.textMuted, fontSize:'10px', textTransform:'uppercase', fontWeight:700 }}>{label}</div>
                  <div style={{ color, fontSize:'20px', fontWeight:800, marginTop:'3px' }}>{value}</div>
                  <div style={{ color:colors.textMuted, fontSize:'11px' }}>{detail}</div>
                </button>
              ))}
            </div>

            <div style={{ display:'flex', gap:'9px', alignItems:'center', flexWrap:'wrap' }}>
              <input value={chargeSearch} onChange={e => setChargeSearch(e.target.value)}
                placeholder="Buscar cliente, teléfono o pedido…"
                style={{ flex:'1 1 260px', minWidth:0, padding:'9px 12px', borderRadius:'8px', border:`1px solid ${colors.border}`, backgroundColor:colors.bgSecondary, color:colors.textPrimary, fontSize:'12px', outline:'none' }} />
              <span style={{ color:colors.textMuted, fontSize:'11px' }}>
                Mostrando {visibleGroups.length} de {allGroups.length} clientes
              </span>
            </div>

            <div style={{ display:'flex', alignItems:'center', gap:'8px', flexWrap:'wrap', padding:'10px 12px', backgroundColor:colors.bgSecondary, border:`1px solid ${colors.border}`, borderRadius:'10px' }}>
              <span style={{ color:colors.textMuted, fontSize:'10px', fontWeight:800, textTransform:'uppercase', letterSpacing:'0.04em', marginRight:'2px' }}>Segmento</span>
              {[
                ['all', 'Todos', allGroups.length, totalDeuda],
                ['empresa', 'Empresas', companyGroups.length, companyDebt],
                ['personal', 'Personas', personalGroups.length, personalDebt],
              ].map(([key, label, count, amount]) => (
                <button key={key} onClick={() => setChargeClientType(key)} style={{
                  padding:'7px 10px', borderRadius:'999px', cursor:'pointer', fontSize:'11px', fontWeight:700,
                  color:chargeClientType === key ? colors.textPrimary : colors.textSecondary,
                  backgroundColor:chargeClientType === key ? colors.bgHover : 'transparent',
                  border:`1px solid ${chargeClientType === key ? colors.tealSoft : colors.border}`,
                }}>
                  {label} · {count} · {fmt(amount)}
                </button>
              ))}
              <span style={{ marginLeft:'auto', color:colors.textMuted, fontSize:'10px' }}>
                Preparado para automatizar por segmento, antigüedad y documento tributario
              </span>
            </div>

            {/* Aviso de envío automático */}
            {chargeSettings && !chargeSettings.autoSendOnTransfer && charges.length > 0 && (
              <div style={{ fontSize:'12px', color: colors.textMuted, backgroundColor: colors.bgSecondary, border:`1px solid ${colors.border}`, borderRadius:'8px', padding:'9px 13px' }}>
                El envío automático al marcar transferencia está <strong>apagado</strong>. Se activa en Ajustes → Cobranza.
              </div>
            )}

            {proofGroups > 0 && (
              <div style={{ fontSize:'12px', color:'#bfdbfe', backgroundColor:'#172554', border:'1px solid #3b82f680', borderRadius:'8px', padding:'10px 13px' }}>
                <strong>{proofGroups} cliente{proofGroups === 1 ? '' : 's'} enviaron un voucher.</strong>{' '}
                Esos pedidos siguen en Por cobrar hasta que revises y apruebes el comprobante. Mientras esté pendiente no se enviará otro aviso de cobro.
              </div>
            )}

            {/* Resultado del último envío */}
            {chargeResults?.some(r => !r.ok) && (
              <div style={{ fontSize:'12px', backgroundColor:'#3f1d1d', border:'1px solid #7f1d1d', borderRadius:'8px', padding:'10px 13px', color:'#fca5a5' }}>
                <div style={{ fontWeight:700, marginBottom:'5px' }}>No se pudieron enviar:</div>
                {chargeResults.filter(r => !r.ok).map((r, i) => (
                  <div key={i}>
                    {r.label || r.id} — {
                      r.reason === 'ventana_24h'     ? 'pasaron más de 24h desde su último mensaje: hay que usar un template aprobado'
                      : r.reason === 'sin_telefono'  ? 'el pedido no tiene teléfono'
                      : r.reason === 'cobrado_recien'? `ya se le cobró hace ${r.hoursAgo}h`
                      : r.reason === 'voucher_por_revisar' ? 'tiene un voucher pendiente de revisión'
                      : r.reason === 'no_por_cobrar' ? 'ya no está por cobrar'
                      : r.error || r.reason
                    }
                  </div>
                ))}
              </div>
            )}

            {/* Lista */}
            {charges.length === 0 ? (
              <div style={{ textAlign:'center', padding:'48px', color: colors.textMuted }}>
                <CheckCircle size={32} style={{ marginBottom:'12px', opacity:0.4 }} />
                <div>Nada por cobrar</div>
                <div style={{ fontSize:'12px', marginTop:'6px' }}>
                  Acá aparecen los pedidos que el repartidor marcó como transferencia y todavía no tienen comprobante.
                </div>
              </div>
            ) : visibleGroups.length === 0 ? (
              <div style={{ textAlign:'center', padding:'36px', color:colors.textMuted, border:`1px dashed ${colors.border}`, borderRadius:'10px' }}>
                No hay clientes que coincidan con este filtro.
              </div>
            ) : (
              <>
                <label style={{ display:'flex', alignItems:'center', gap:'8px', fontSize:'12px', color: colors.textSecondary, cursor:'pointer', paddingLeft:'4px' }}>
                  <input type="checkbox"
                    checked={visibleChargeable.length > 0 && visibleChargeable.every(o => chargeSel.has(chargeKey(o)))}
                    disabled={visibleChargeable.length === 0}
                    onChange={() => setChargeSel(prev => {
                      const next = new Set(prev);
                      const allSelected = visibleChargeable.every(o => next.has(chargeKey(o)));
                      visibleChargeable.forEach(o => allSelected ? next.delete(chargeKey(o)) : next.add(chargeKey(o)));
                      return next;
                    })}
                    style={{ cursor:visibleChargeable.length ? 'pointer' : 'not-allowed' }} />
                  Seleccionar los {visibleChargeable.length} pedidos cobrables visibles
                </label>

                <div style={{ display:'flex', flexDirection:'column', gap:'12px' }}>
                  {visibleGroups.map(group => {
                    const chargeableOrders = group.orders.filter(o => !hasReviewableProof(o));
                    const groupSelected = chargeableOrders.length > 0 && chargeableOrders.every(o => chargeSel.has(chargeKey(o)));
                    const days = Math.floor(group.oldestHours / 24);
                    return (
                      <div key={group.key} style={{ backgroundColor:colors.bgPanel, border:`1px solid ${group.oldestHours >= 48 ? colors.amberStrong + '70' : colors.border}`, borderRadius:'12px', overflow:'hidden' }}>
                        <div style={{ padding:'12px 15px', display:'flex', alignItems:'center', gap:'11px', backgroundColor:groupSelected ? colors.bgHover : colors.bgSecondary, flexWrap:'wrap' }}>
                          <input type="checkbox" checked={groupSelected} disabled={chargeableOrders.length === 0} onChange={() => setChargeSel(prev => {
                            const next = new Set(prev);
                            chargeableOrders.forEach(o => groupSelected ? next.delete(chargeKey(o)) : next.add(chargeKey(o)));
                            return next;
                          })} style={{ cursor:chargeableOrders.length ? 'pointer' : 'not-allowed' }} />
                          <div style={{ flex:'1 1 220px', minWidth:0 }}>
                            <div style={{ display:'flex', alignItems:'center', gap:'7px', flexWrap:'wrap' }}>
                              <span style={{ color:colors.textPrimary, fontWeight:800, fontSize:'14px' }}>{group.name}</span>
                              <span style={{ padding:'2px 6px', borderRadius:'999px', fontSize:'9px', fontWeight:800, textTransform:'uppercase', color:group.clientType === 'empresa' ? '#93c5fd' : colors.textMuted, border:`1px solid ${group.clientType === 'empresa' ? '#3b82f650' : colors.border}` }}>
                                {group.clientType === 'empresa' ? 'Empresa' : 'Persona'}
                              </span>
                              <span title="La emisión tributaria se integrará en una próxima etapa" style={{ padding:'2px 6px', borderRadius:'999px', fontSize:'9px', fontWeight:700, color:colors.textMuted, border:`1px dashed ${colors.border}` }}>
                                {group.taxDocumentType === 'factura' ? 'Factura' : 'Boleta'} · próxima etapa
                              </span>
                            </div>
                            <div style={{ color:colors.textMuted, fontSize:'11px', marginTop:'2px' }}>{group.phone || 'Sin teléfono'} · {group.orders.length} pedido{group.orders.length === 1 ? '' : 's'}</div>
                          </div>
                          {group.oldestHours > 0 && <span style={{ color:group.oldestHours >= 48 ? colors.amber : colors.textMuted, fontSize:'11px', fontWeight:group.oldestHours >= 48 ? 700 : 400 }}>
                            ⏱ {days >= 1 ? `${days} día${days === 1 ? '' : 's'}` : `${group.oldestHours} h`} pendiente
                          </span>}
                          <div style={{ color:colors.amber, fontWeight:800, fontSize:'17px' }}>{fmt(group.total)}</div>
                          {group.conversationId && <button onClick={() => openConvDrawer(group.conversationId, group.name, group.phone)}
                            style={{ padding:'6px 9px', borderRadius:'7px', border:`1px solid ${colors.border}`, background:'none', color:colors.textSecondary, cursor:'pointer', display:'flex', alignItems:'center', gap:'4px', fontSize:'11px' }}>
                            <MessageSquare size={12} /> Ver conversación
                          </button>}
                        </div>

                        <div style={{ display:'flex', flexDirection:'column' }}>
                          {group.orders.map(o => {
                            const k = chargeKey(o);
                            const isSel = chargeSel.has(k);
                            const reviewProof = hasReviewableProof(o);
                            const productText = (o.items || []).map(i => `${i.quantity || 1}x ${i.name || i.title || i.product_name || 'Producto'}`).join(', ');
                            const chargeLabel = !o.charge_requested_at ? 'Sin aviso de cobro'
                              : o.charge_status === 'failed' ? 'Cobro falló · reintentar'
                              : ['delivered','read'].includes(o.charge_status) ? 'Aviso recibido por el cliente'
                              : ['pending','sent'].includes(o.charge_status) ? 'Aviso enviado · pendiente de entrega'
                              : 'Aviso enviado · estado sin confirmar';
                            return (
                              <div key={k} onClick={() => { if (!reviewProof) toggleCharge(o); }} style={{ padding:'10px 15px 10px 42px', display:'flex', alignItems:'center', gap:'10px', borderTop:`1px solid ${colors.border}`, backgroundColor:isSel ? colors.bgHover : reviewProof ? '#17255455' : 'transparent', cursor:reviewProof ? 'default' : 'pointer', flexWrap:'wrap' }}>
                                <input type="checkbox" checked={isSel} disabled={reviewProof} onChange={() => toggleCharge(o)} onClick={e => e.stopPropagation()} style={{ cursor:reviewProof ? 'not-allowed' : 'pointer' }} />
                                <div style={{ flex:'1 1 260px', minWidth:0 }}>
                                  <div style={{ display:'flex', gap:'7px', alignItems:'center', flexWrap:'wrap' }}>
                                    <strong style={{ color:colors.textPrimary, fontSize:'12px' }}>{o.order_label}</strong>
                                    <span style={{ color:getCrmStatusStyle(o.order_status).color, fontSize:'10px', fontWeight:700 }}>
                                      Estado: {getCrmStatusStyle(o.order_status).label}
                                    </span>
                                    <span style={{ color:o.charge_status === 'failed' || !o.charge_requested_at ? colors.amber : colors.textMuted, fontSize:'10px' }}>{chargeLabel}</span>
                                    {reviewProof && <span style={{ color:'#60a5fa', fontSize:'10px', fontWeight:700 }}>📎 {o.proof_status === 'pre_verified' ? 'Voucher pre-verificado: falta aprobar' : 'Voucher recibido: revisar'}</span>}
                                    {o.proofs_rejected > 0 && <span style={{ color:colors.dangerSoft, fontSize:'10px' }}>Comprobante rechazado</span>}
                                  </div>
                                  {productText && <div style={{ color:colors.textMuted, fontSize:'11px', marginTop:'3px', overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap' }}>{productText}</div>}
                                </div>
                                <strong style={{ color:colors.amber, fontSize:'13px' }}>{fmt(o.total_price)}</strong>
                                <button onClick={e => {
                                  e.stopPropagation();
                                  if (reviewProof) {
                                    setActiveTab('proofs');
                                  } else {
                                    setChargePreview(o);
                                  }
                                }}
                                  style={{ padding:'5px 8px', borderRadius:'6px', border:`1px solid ${reviewProof ? '#3b82f6' : colors.border}`, background:reviewProof ? '#1d4ed622' : 'none', color:reviewProof ? '#93c5fd' : colors.textSecondary, fontSize:'10px', cursor:'pointer', fontWeight:reviewProof ? 700 : 400 }}>
                                  {reviewProof ? 'Revisar voucher' : 'Ver cobro'}
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </>
            )}

            {/* Preview del mensaje */}
            {chargePreview && (
              <div onClick={() => setChargePreview(null)}
                style={{ position:'fixed', inset:0, backgroundColor:'rgba(0,0,0,0.6)', display:'flex', alignItems:'center', justifyContent:'center', zIndex:60, padding:'20px' }}>
                <div onClick={e => e.stopPropagation()}
                  style={{ backgroundColor: colors.bgPanel, border:`1px solid ${colors.border}`, borderRadius:'14px', padding:'20px', maxWidth:'460px', width:'100%' }}>
                  <div style={{ display:'flex', alignItems:'center', gap:'10px', marginBottom:'14px' }}>
                    <span style={{ fontSize:'14px', fontWeight:700, color: colors.textPrimary }}>
                      Mensaje para {chargePreview.customer_name || chargePreview.customer_phone}
                    </span>
                    <div style={{ flex:1 }} />
                    <button onClick={() => setChargePreview(null)}
                      style={{ background:'none', border:'none', color: colors.textMuted, cursor:'pointer', display:'flex' }}>
                      <X size={17} />
                    </button>
                  </div>
                  <div style={{ backgroundColor:'#075e54', color:'#fff', borderRadius:'10px', padding:'12px 14px', fontSize:'13px', lineHeight:1.5, whiteSpace:'pre-wrap' }}>
                    {chargePreview.preview}
                  </div>
                  <div style={{ fontSize:'11px', color: colors.textMuted, marginTop:'10px' }}>
                    El texto se edita en Ajustes → Cobranza.
                  </div>
                </div>
              </div>
            )}
          </div>
        );
      })()}

      {activeTab === 'orders' && (
      <div style={{ flex: 1, overflowY: 'auto', padding: '20px 24px', display: 'flex', flexDirection: 'column', gap: '16px' }}>

        {/* Stats */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '12px' }}>
          {[
            { icon: <Package size={18} color={colors.textSecondary} />, label: 'En vista',        value: ordersLoaded ? filtered.length : '—',                                    color: colors.textPrimary },
            { icon: <Clock size={18} color={colors.yellow} />,          label: 'Sin despachar',   value: totalsAvailable ? pending : '—',                                   color: colors.yellow },
            { icon: <DollarSign size={18} color={colors.green} />,      label: dateFilterLabel,   value: formatSales(salesVisible),      color: colors.green },
            { icon: <DollarSign size={18} color={colors.tealSoft} />,           label: 'Ventas este mes', value: formatSales(salesMonth),       color: colors.tealSoft },
          ].map(({ icon, label, value, color }) => (
            <div key={label} style={{ backgroundColor: colors.bgPanel, borderRadius: '12px', padding: '14px 16px', border: `1px solid ${colors.border}` }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px' }}>{icon}<span style={{ fontSize: '11px', color: colors.textSecondary }}>{label}</span></div>
              <div style={{ fontSize: '20px', fontWeight: 700, color }}>{value}</div>
            </div>
          ))}
        </div>

        {/* Buscador */}
        <div style={{ position: 'relative', maxWidth: '320px' }}>
          <input
            type="text"
            value={searchQuery}
            onChange={e => setSearchQueryR(e.target.value)}
            placeholder="Buscar por nombre, teléfono o #pedido..."
            style={{
              width: '100%', padding: '8px 32px 8px 36px', borderRadius: '10px',
              border: `1px solid ${searchQuery ? colors.green : colors.border}`,
              backgroundColor: colors.bgPanel, color: colors.textPrimary,
              fontSize: '13px', outline: 'none', boxSizing: 'border-box',
            }}
          />
          <span style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: colors.textSecondary, pointerEvents: 'none', fontSize: '14px' }}>🔍</span>
          {searchQuery && (
            <button onClick={() => setSearchQueryR('')}
              style={{ position: 'absolute', right: '8px', top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', cursor: 'pointer', color: colors.textSecondary, padding: '2px', display: 'flex', alignItems: 'center' }}>
              <X size={14} />
            </button>
          )}
        </div>

        {/* Filtros */}
        <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', alignItems: 'center' }}>
          {/* Fecha */}
          <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
            <Calendar size={13} color={colors.textSecondary} />
            {[
              { key: 'all',   label: 'Todo' },
              { key: 'today', label: 'Hoy' },
              { key: 'week',  label: '7 días' },
              { key: 'month', label: '30 días' },
            ].map(({ key, label }) => (
              <button key={key} onClick={() => setDateFilterR(key)}
                style={{ padding: '5px 12px', borderRadius: '20px', fontSize: '12px', fontWeight: 500, border: `1px solid ${dateFilter === key ? colors.green : colors.border}`, backgroundColor: dateFilter === key ? colors.green : colors.bgPanel, color: dateFilter === key ? 'white' : colors.textSecondary, cursor: 'pointer' }}>
                {label}
              </button>
            ))}
            <input
              type="date"
              value={customDate}
              onChange={e => {
                setCustomDate(e.target.value);
                setDateFilter('custom');
                setPage(1);
                setSelected(new Set());
              }}
              style={{ padding: '4px 8px', borderRadius: '8px', fontSize: '12px', border: `1px solid ${dateFilter === 'custom' ? colors.green : colors.border}`, backgroundColor: colors.bgPanel, color: dateFilter === 'custom' ? colors.green : colors.textSecondary, cursor: 'pointer', outline: 'none' }}
            />
          </div>

          <div style={{ width: 1, height: 20, backgroundColor: colors.border }} />

          {/* Fuente */}
          {[
            { key: 'all',     label: 'Todos',   icon: null },
            { key: 'bot',     label: 'DR',       icon: null },
            { key: 'shopify', label: '🛍️ Shopify', icon: null },
          ].map(({ key, label }) => (
            <button key={key} onClick={() => setSourceFilterR(key)}
              style={{ padding: '5px 12px', borderRadius: '20px', fontSize: '12px', fontWeight: 500, border: `1px solid ${sourceFilter === key ? colors.tealSoft : colors.border}`, backgroundColor: sourceFilter === key ? '#0d2929' : colors.bgPanel, color: sourceFilter === key ? colors.tealSoft : colors.textSecondary, cursor: 'pointer' }}>
              {label}
            </button>
          ))}

          <div style={{ width: 1, height: 20, backgroundColor: colors.border }} />

          {/* Estado CRM */}
          {[{ key: 'all', label: 'Todos', color: colors.textSecondary, bg: colors.bgPanel },
            { key: 'upcoming', label: '📅 Próximos', color: '#c4b5fd', bg: '#251a3d' },
            ...CRM_STATUSES.map(s => ({ key: s.key, label: s.label, color: s.color, bg: s.bg })),
          ].map(({ key, label, color, bg }) => (
            <button key={key} onClick={() => setStatusFilterR(key)}
              style={{ padding: '5px 12px', borderRadius: '20px', fontSize: '12px', fontWeight: 500,
                border: `1px solid ${statusFilter === key ? color : colors.border}`,
                backgroundColor: statusFilter === key ? bg : colors.bgPanel,
                color: statusFilter === key ? color : colors.textSecondary, cursor: 'pointer' }}>
              {label}
            </button>
          ))}
        </div>

        <label style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 13, color: colors.textSecondary }}>
          Seguimiento de entrega
          <select value={deliveryFilter} onChange={e => {
            setDeliveryFilter(e.target.value);
            setPage(1);
            setSelected(new Set());
          }} style={{ padding: '6px 10px', borderRadius: 8, border: `1px solid ${colors.border}`, background: colors.bgPanel, color: colors.textPrimary }}>
            <option value="all">Todos los pedidos</option>
            <option value="issues">Pendientes o con dos o más salidas</option>
            <option value="repeated">Dos o más salidas a reparto</option>
            <option value="pending">Entrega pendiente tras una incidencia</option>
          </select>
        </label>

        {deliveryZones.length > 0 && (
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
            Zona de despacho
            <select value={zoneFilter} onChange={event => {
              setZoneFilter(event.target.value);
              setPage(1);
              setSelected(new Set());
            }}>
              <option value="all">Todas las zonas</option>
              <option value="unassigned">Sin zona</option>
              {deliveryZones.map(({ name, sectors }) => (
                <optgroup key={name} label={name}>
                  {sectors.map(sector => <option key={sector.id} value={sector.id}>{sector.name}</option>)}
                </optgroup>
              ))}
            </select>
          </label>
        )}

        {/* Barra de selección masiva */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          <button onClick={allSelected ? deselectAll : selectAll}
            style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '6px 14px', borderRadius: '8px', border: `1px solid ${allSelected ? colors.green : colors.border}`, backgroundColor: allSelected ? colors.green : colors.bgPanel, color: allSelected ? 'white' : colors.textSecondary, cursor: 'pointer', fontSize: '12px', fontWeight: 500 }}>
            <span style={{ width: 14, height: 14, borderRadius: 3, border: `2px solid ${allSelected ? 'white' : colors.border}`, backgroundColor: allSelected ? 'white' : 'transparent', display: 'inline-block', flexShrink: 0 }} />
            {allSelected ? `Deseleccionar todos (${filtered.length})` : `Seleccionar todos (${filtered.length})`}
          </button>

          {selected.size > 0 && (
            <>
              <span style={{ fontSize: '12px', color: colors.textSecondary }}>{selected.size} seleccionada{selected.size !== 1 ? 's' : ''}</span>
              <button onClick={deselectAll} style={{ background: 'none', border: 'none', color: colors.textSecondary, cursor: 'pointer', fontSize: '12px', textDecoration: 'underline' }}>Limpiar</button>
              {followUpOrders.length > 0 && (
                <>
                  <button type="button" onClick={sendDeliveryFollowUp}
                    disabled={sendingDeliveryFollowUp || followUpOrders.length > MAX_DELIVERY_FOLLOW_UP_ORDERS}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '6px 10px', borderRadius: 8, border: `1px solid ${colors.border}`, background: colors.bgHover, color: colors.textPrimary }}>
                    <Send size={14} />
                    {sendingDeliveryFollowUp ? 'Redactando avisos…' : `Enviar seguimiento con IA (${followUpOrders.length})`}
                  </button>
                  {followUpOrders.length > MAX_DELIVERY_FOLLOW_UP_ORDERS &&
                    <span style={{ fontSize: 12, color: colors.warning }}>Selecciona hasta {MAX_DELIVERY_FOLLOW_UP_ORDERS} pedidos por envío.</span>}
                </>
              )}
              <div style={{ width: 1, height: 20, backgroundColor: colors.border }} />
              <select value={bulkStatus} onChange={e => setBulkStatus(e.target.value)}
                style={{ padding: '6px 10px', borderRadius: '8px', border: `1px solid ${colors.border}`, backgroundColor: colors.bgHover, color: colors.textPrimary, fontSize: '12px', cursor: 'pointer' }}>
                <option value=''>Cambiar estado a…</option>
                {CRM_STATUSES.map(s => <option key={s.key} value={s.key}>{s.label}</option>)}
              </select>
              <button onClick={handleBulkApply} disabled={!bulkStatus || applyingBulk}
                style={{ padding: '6px 16px', borderRadius: '8px', border: 'none', backgroundColor: bulkStatus ? colors.green : colors.bgHover, color: bulkStatus ? 'white' : colors.textSecondary, cursor: bulkStatus ? 'pointer' : 'not-allowed', fontSize: '12px', fontWeight: 600, opacity: applyingBulk ? 0.7 : 1 }}>
                {applyingBulk ? 'Aplicando...' : 'Aplicar'}
              </button>

              <div style={{ width: 1, height: 20, backgroundColor: colors.border }} />

              <button onClick={handleBulkCancel} disabled={applyingBulk}
                style={{ padding: '6px 14px', borderRadius: '8px', border: '1px solid ' + colors.warning + '44', backgroundColor: '#2e1500', color: colors.warning, cursor: 'pointer', fontSize: '12px', fontWeight: 500, opacity: applyingBulk ? 0.7 : 1 }}>
                🚫 Anular
              </button>

              <button onClick={handleBulkDelete} disabled={applyingBulk}
                style={{ padding: '6px 14px', borderRadius: '8px', border: '1px solid ' + colors.dangerSoft + '44', backgroundColor: '#2d1a1a', color: colors.dangerSoft, cursor: 'pointer', fontSize: '12px', fontWeight: 500, opacity: applyingBulk ? 0.7 : 1 }}>
                🗑️ Eliminar
              </button>

            </>
          )}

          <button onClick={handleExportXlsx} disabled={exportingDispatch}
            title="Exporta la misma lista pendiente que aparece en Rutas"
            style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '6px 14px', borderRadius: '8px', border: '1px solid ' + colors.success + '44', backgroundColor: '#052010', color: colors.successSoft, cursor: exportingDispatch ? 'wait' : 'pointer', fontSize: '12px', fontWeight: 500, opacity: exportingDispatch ? 0.65 : 1 }}>
            <Download size={12} /> {exportingDispatch ? 'Preparando despacho...' : 'Exportar pedidos en despacho'}
          </button>
        </div>

        {paymentEdit && <OrderPaymentDialog order={paymentEdit} onSave={savePaymentEdit} onClose={() => setPaymentEdit(null)} />}
        {returnOrder && <div style={{position:'fixed',inset:0,zIndex:100,background:'#0009',display:'flex',justifyContent:'center',padding:24}}><div style={{background:colors.bgPanel,width:'min(900px,100%)',borderRadius:14,overflow:'hidden',display:'flex',flexDirection:'column'}}><button onClick={()=>setReturnOrder(null)} style={{alignSelf:'end',padding:12,cursor:'pointer'}}>Cerrar</button><ReturnsPanel colors={colors} order={returnOrder}/></div></div>}
        {deliveryFollowUpResults && (
          <div role="status" style={{ padding: 12, border: `1px solid ${colors.border}`, borderRadius: 8, color: colors.textPrimary, fontSize: 13 }}>
            {deliveryFollowUpResults.error || (
              <>
                <div>{deliveryFollowUpResults.entries.filter(result => result.queued).length} en cola · {deliveryFollowUpResults.entries.filter(result => result.sent).length} ya enviados</div>
                {deliveryFollowUpResults.entries.filter(result => result.reason).map(({ label, reason }, index) => (
                  <div key={index} style={{ color: colors.warning }}>{label} · {DELIVERY_FOLLOW_UP_ERRORS[reason] || 'No se pudo preparar el aviso.'}</div>
                ))}
              </>
            )}
          </div>
        )}
        {/* Lista unificada */}
        {loading ? (
          <EmptyMsg icon={<Package size={40} />} text="Cargando pedidos..." />
        ) : filtered.length === 0 ? (
          <EmptyMsg icon={<ShoppingBag size={40} />} text="Sin pedidos para estos filtros" sub="Prueba cambiando los filtros de pedidos" />
        ) : (
          <>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {paginated.map(order => {
                const cardActions = {
                  onReturn: () => setReturnOrder(order),
                  removeRouteAction: canRemoveRouteOrder && (order.botStatus || order.crmStatus) === 'asignado_ruta' && !order.raw.delivered_at ? (
                    <button type="button" className="order-card__button order-card__button--small"
                      disabled={removingRouteOrder !== null}
                      onClick={event => { event.stopPropagation(); handleRemoveRouteOrder(order); }}>
                      {removingRouteOrder === order._key ? 'Quitando…' : 'Quitar de la ruta'}
                    </button>
                  ) : null,
                  onEditPayment: order.raw.can_edit_payment_method && order.raw.payment_version
                    ? () => setPaymentEdit(toPaymentEditOrder(order.source, order.rawId, order.orderName || order.shopifyName, order.raw))
                    : undefined,
                  onRepeat: paymentsMode ? undefined : () => setNewOrder({ repeatFrom: order }),
                  deliveryZone: deliveryZones.length > 0 && !order.raw.warehouse_sale ? (
                    <label className="order-card__zone">
                      Zona de despacho
                      <select
                        aria-label={`Zona de despacho del pedido ${order.orderName || order.shopifyName || order.rawId}`}
                        value={order.raw.delivery_zone_override || ''}
                        disabled={savingZone}
                        onChange={event => saveDeliveryZone(order, event.target.value)}
                      >
                        <option value="">
                          {order.raw.delivery_zone_override ? 'Usar zona de la dirección' : order.raw.delivery_zone?.name || 'Sin zona'}
                        </option>
                        {deliveryZones.map(({ name, sectors }) => (
                          <optgroup key={name} label={name}>
                            {sectors.map(sector => <option key={sector.id} value={sector.id}>{sector.name}</option>)}
                          </optgroup>
                        ))}
                      </select>
                    </label>
                  ) : null,
                };
                const followUp = order.raw.delivery_follow_up;
                return (
                  <div key={order._key} style={orderCardTheme}>
                    {order.source === 'bot'
                      ? <BotOrderCard order={order.raw}
                          {...cardActions}
                          onStatusChange={handleStatusChange}
                          onUnmarkPaid={handleUnmarkPaid}
                          onDispatch={handleDispatch}
                          onResendLink={handleResendLink}
                          onSyncShopify={handleSyncShopify}
                          onGoToConversation={(convId) => openConvDrawer(convId, order.raw?.customer_name || order.raw?.contact_name, order.raw?.customer_phone || order.raw?.phone_number)}
                          syncing={syncing === order.rawId}
                          selected={selected.has(order._key)}
                          onToggleSelect={() => toggleSelect(order._key)}
                          onItemsUpdated={load}
                        />
                      : <ShopifyOrderCard order={order}
                          {...cardActions}
                          selected={selected.has(order._key)}
                          onToggleSelect={() => toggleSelect(order._key)}
                          onAddressUpdated={load}
                          onDispatch={handleDispatch}
                        />}
                    {(followUp?.repeated || followUp?.pending) && (
                      <div className="order-row__notice" style={{ color: colors.warning }}>
                        {[
                          followUp.repeated && `${order.raw.dispatch_count} salidas a reparto`,
                          followUp.pending && 'Entrega pendiente',
                        ].filter(Boolean).join(' · ')}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Paginación */}
            {totalPages > 1 && (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '12px', padding: '16px 0' }}>
                <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page === 1}
                  style={{ padding: '6px 16px', borderRadius: '8px', border: `1px solid ${colors.border}`, backgroundColor: colors.bgPanel, color: page === 1 ? colors.textSecondary : colors.textPrimary, cursor: page === 1 ? 'not-allowed' : 'pointer', fontSize: '13px' }}>
                  ← Anterior
                </button>
                <span style={{ fontSize: '13px', color: colors.textSecondary }}>
                  Página <strong style={{ color: colors.textPrimary }}>{page}</strong> de {totalPages}
                  <span style={{ marginLeft: '8px', opacity: 0.6 }}>({filtered.length} total)</span>
                </span>
                <button onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page === totalPages}
                  style={{ padding: '6px 16px', borderRadius: '8px', border: `1px solid ${colors.border}`, backgroundColor: colors.bgPanel, color: page === totalPages ? colors.textSecondary : colors.textPrimary, cursor: page === totalPages ? 'not-allowed' : 'pointer', fontSize: '13px' }}>
                  Siguiente →
                </button>
              </div>
            )}
          </>
        )}
      </div>

      )}  {/* cierre activeTab === 'orders' */}

      {toast && <Toast toast={toast} />}

      {newOrder && (
        <NewOrderModal
          colors={colors}
          repeatFrom={newOrder.repeatFrom}
          onClose={() => setNewOrder(null)}
          onSaved={warehouseSale => { setNewOrder(null); load(); showToast(warehouseSale ? 'Venta en bodega registrada' : 'Pedido creado'); }}
        />
      )}

      <style>{`@keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }`}</style>
    </div>

    {/* ── Drawer lateral de conversación ── */}
    {convDrawer && (
      <div style={{ position: 'fixed', inset: 0, zIndex: 500, display: 'flex', pointerEvents: 'none' }}>
        {/* Overlay semitransparente */}
        <div onClick={closeConvDrawer}
          style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.35)', pointerEvents: 'all' }} />

        {/* Panel */}
        <div role="dialog" aria-modal="true" aria-label="Chat con el cliente" style={{ width: '420px', maxWidth: '92vw', backgroundColor: colors.bgPanel, borderLeft: `1px solid ${colors.border}`, display: 'flex', flexDirection: 'column', pointerEvents: 'all', boxShadow: '-8px 0 32px rgba(0,0,0,0.4)' }}>
          {/* Header */}
          <div style={{ padding: '14px 18px', borderBottom: `1px solid ${colors.border}`, display: 'flex', alignItems: 'center', gap: '10px' }}>
            <MessageSquare size={16} color={colors.green} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ color: colors.textPrimary, fontWeight: 700, fontSize: '14px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {convDrawer.name || convDrawer.phone}
              </div>
              <div style={{ color: colors.textSecondary, fontSize: '11px' }}>{[convDrawer.phone, convDrawer.orderLabel].filter(Boolean).join(' · ')}</div>
            </div>
            <button type="button" aria-label="Cerrar chat" onClick={closeConvDrawer} style={{ background: 'none', border: 'none', cursor: 'pointer', color: colors.textSecondary, padding: '4px' }}>
              <X size={18} />
            </button>
          </div>

          {paymentsMode && (drawerChannels.length > 1 || drawerChannelsStatus) && (
            <div style={{ padding: '8px 18px', borderBottom: `1px solid ${colors.border}`, fontSize: '12px', color: colors.textSecondary }}>
              {drawerChannelsStatus === 'loading' ? (
                <span role="status">Buscando números con historial…</span>
              ) : drawerChannelsStatus === 'error' ? (
                <span role="alert">No se pudieron cargar los números. <button type="button" onClick={() => setDrawerChannelsRetry(value => value + 1)}>Reintentar</button></span>
              ) : drawerChannels.length > 1 ? (
                <label style={{ display: 'grid', gap: '4px' }}>
                  Número de WhatsApp
                  <select value={String(drawerConversationId)} disabled={drawerSending} onChange={event => loadDrawerMessages(event.target.value)}
                    style={{ width: '100%', padding: '5px 7px', border: `1px solid ${colors.border}`, borderRadius: 6, color: colors.textPrimary, backgroundColor: colors.bgPanel }}>
                    {drawerChannels.map(channel => {
                      const number = comparablePhone(channel.whatsapp_channel_phone);
                      const label = [channel.whatsapp_channel_name, number && `+${number}`].filter(Boolean).join(' · ') || 'Chat del pedido';
                      return <option key={channel.id} value={String(channel.id)}>{label}</option>;
                    })}
                  </select>
                </label>
              ) : null}
            </div>
          )}

          {/* Mensajes */}
          <div style={{ flex: 1, overflowY: 'auto', padding: '14px 16px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {drawerLoading ? (
              <div style={{ textAlign: 'center', padding: '40px', color: colors.textSecondary }}>Cargando...</div>
            ) : drawerError ? (
              <div role="alert" style={{ textAlign: 'center', padding: '40px', color: colors.textSecondary }}>
                No se pudo cargar el chat. <button type="button" onClick={() => loadDrawerMessages(drawerConversationId)}>Reintentar</button>
              </div>
            ) : visibleDrawerMsgs.length === 0 ? (
              <div style={{ textAlign: 'center', padding: '40px', color: colors.textSecondary }}>Sin mensajes</div>
            ) : visibleDrawerMsgs.map((msg, i) => {
              const isOut = msg.direction === 'outbound';
              if (msg.hidden_from_chat_at) {
                return (
                  <div key={msg.id} style={{ textAlign: isOut ? 'right' : 'left', color: colors.textSecondary, fontSize: '12px' }}>
                    <em>Mensaje eliminado</em> · {formatDateTime(msg.created_at)}
                  </div>
                );
              }
              return (
                <div key={msg.id ?? i} style={{ display: 'flex', justifyContent: isOut ? 'flex-end' : 'flex-start' }}>
                  <div style={{ maxWidth: '80%', backgroundColor: isOut ? colors.green + '22' : colors.bgSub, border: `1px solid ${isOut ? colors.green + '44' : colors.border}`, borderRadius: isOut ? '12px 12px 2px 12px' : '12px 12px 12px 2px', padding: '8px 12px' }}>
                    <div style={{ color: colors.textPrimary, fontSize: '13px', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                      {msg.type === 'image' ? <OrderChatImage key={msg.media_id} message={msg} /> : msg.content}
                      {paymentsMode && !isOut && msg.type === 'image' && msg.id && msg.media_id && (
                        <OrderChatVoucher messageId={msg.id} onUpdated={refreshDrawerAccounts} />
                      )}
                    </div>
                    <div style={{ color: colors.textSecondary, fontSize: '10px', marginTop: '4px', display: 'flex', alignItems: 'center', gap: '4px', justifyContent: isOut ? 'flex-end' : 'flex-start' }}>
                      <DeleteChatMessageButton message={msg} onDeleteMessage={onDeleteChatMessage} />
                      <span>{formatDateTime(msg.created_at)}</span>
                      {isOut && (msg.outbound_queue?.state === 'queued' && (!msg.status || msg.status === 'pending')
                        ? <span>· En cola</span>
                        : <MessageStatusIcon status={msg.status} size={12} />)}
                    </div>
                  </div>
                </div>
              );
            })}
            <div ref={drawerEndRef} />
          </div>

          {paymentsMode && onSendChatReply && (
            <form onSubmit={sendDrawerReply} style={{ flexShrink: 0, padding: '12px 16px', backgroundColor: colors.bgPanel, borderTop: `1px solid ${colors.border}` }}>
              {drawerSendError && <div role="alert" style={{ color: colors.red, fontSize: '12px', marginBottom: '8px' }}>{drawerSendError}</div>}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginBottom: '8px' }}>
                <button type="button" onClick={insertTransferDetails} disabled={drawerShortcutDisabled}
                  aria-busy={drawerTransferLoading} style={ui.btn(colors, 'secondary')}>
                  {drawerTransferLoading ? 'Cargando datos…' : 'Datos de transferencia'}
                </button>
                <button type="button" onClick={() => insertDrawerReply(drawerVoucherRequest)}
                  disabled={drawerShortcutDisabled} style={ui.btn(colors, 'secondary')}>
                  Pedir comprobante
                </button>
              </div>
              <div style={{ display: 'flex', alignItems: 'flex-end', gap: '8px' }}>
                <textarea
                  ref={drawerReplyRef}
                  aria-label="Respuesta al cliente"
                  placeholder="Escribe una respuesta..."
                  value={drawerDraft}
                  onChange={event => {
                    const value = event.target.value;
                    setDrawerDrafts(drafts => ({ ...drafts, [drawerConversationId]: value }));
                  }}
                  disabled={!drawerCanReply || drawerSending}
                  rows={2}
                  maxLength={4096}
                  style={{ flex: 1, minWidth: 0, resize: 'vertical', maxHeight: '25vh', padding: '8px 10px', borderRadius: '8px', border: `1px solid ${colors.border}`, backgroundColor: colors.bgSub, color: colors.textPrimary, font: 'inherit', fontSize: '14px' }}
                />
                <button type="submit" disabled={drawerSendDisabled} style={ui.btn(colors, 'primary', { opacity: drawerSendDisabled ? 0.55 : 1 })}>
                  <Send size={14} aria-hidden="true" />
                  {drawerSending ? 'Enviando...' : 'Enviar'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    )}
    </>
  );
}

// ─── Checkbox reutilizable ────────────────────────────────────────
function SelectBox({ checked, onChange, colors, label = 'Seleccionar pedido' }) {
  return <input type="checkbox" aria-label={label} checked={checked} onChange={onChange}
    onClick={event => event.stopPropagation()}
    style={{ width: 16, height: 16, accentColor: colors.green, flexShrink: 0, cursor: 'pointer' }} />;
}

// ─── Card pedido Bot ──────────────────────────────────────────────
function BotOrderCard({ order, onDispatch, onStatusChange, onUnmarkPaid, onResendLink, onSyncShopify, onGoToConversation, syncing, selected, onToggleSelect, onItemsUpdated, onRepeat, onReturn, onEditPayment, deliveryZone, removeRouteAction }) {
  const { colors } = useTheme();
  const [expanded,   setExpanded]   = useState(false);
  const [editMode,   setEditMode]   = useState(false);
  const [editItems,  setEditItems]  = useState([]);
  const [paidEdit, setPaidEdit] = useState(null);
  const [products,   setProducts]   = useState([]);
  const [productsLoading, setProductsLoading] = useState(false);
  const [saving,     setSaving]     = useState(false);
  const [editErr,    setEditErr]    = useState('');
  const [addrEdit,   setAddrEdit]   = useState(false);
  const [details, setDetails] = useState(addressDetails);
  const [addrStreet, setAddrStreet] = useState('');
  const [addrCity,   setAddrCity]   = useState('');
  const [addrSaving, setAddrSaving] = useState(false);
  const [addrErr,    setAddrErr]    = useState('');

  const status = getBotStatusStyle(order.status, colors);
  const items  = Array.isArray(order.items) ? order.items : [];
  const addr   = order.shipping_address || {};
  const deliveryFee = Number(addr.delivery_fee) || 0;
  const isPaid = ['paid', 'payment_received'].includes(order.status);
  const customerName = order.customer_name?.trim() || order.contact_name?.trim();
  const warehouseWithoutName = order.warehouse_sale && !customerName;
  const paymentReceiver = order.warehouse_payment_receiver_name;

  useEffect(() => {
    if (!editMode) return undefined;

    let cancelled = false;
    const phone = String(order.customer_phone || order.phone_number || '').trim();
    setProductsLoading(true);
    api.get('/products/order-options', { params: { phone } })
      .then(({ data }) => {
        if (!cancelled) setProducts(data?.products || []);
      })
      .catch(() => {
        if (!cancelled) setProducts([]);
      })
      .finally(() => {
        if (!cancelled) setProductsLoading(false);
      });

    return () => { cancelled = true; };
  }, [editMode, order.customer_phone, order.phone_number]);

  const startAddrEdit = (e) => {
    e.stopPropagation();
    setAddrStreet(addr.address || addr.address1 || '');
    setAddrCity(addr.city || '');
    setDetails(addressDetails({ ...addr, manual_delivery_point: order.manual_delivery_point }));
    setAddrErr('');
    setAddrEdit(true);
  };
  const cancelAddrEdit = () => { setAddrEdit(false); setAddrErr(''); };
  const saveAddr = async () => {
    if (!addrStreet.trim()) { setAddrErr('Ingresa la dirección'); return; }
    setAddrSaving(true); setAddrErr('');
    try {
      const { data } = await api.patch(`/orders/${order.id}/address`, { address: addrStreet.trim(), city: addrCity.trim(), ...details });
      alertOrderEditNotification(data.notification);
      setAddrEdit(false);
      onItemsUpdated?.();
    } catch (err) {
      setAddrErr(err?.response?.data?.error || 'Error al guardar');
    } finally { setAddrSaving(false); }
  };

  const startEdit = (e) => {
    e.stopPropagation();
    setEditItems(items.map(i => ({ ...(isPaid ? i : {}), name: i.name || i.title || i.product_name || '', quantity: Number(i.quantity) || 1, price: Number(i.price) || 0 })));
    const total = Number(order.total_price);
    const itemsTotal = items.reduce((sum, item) => sum + Number(item.price || 0) * Number(item.quantity || 0), 0);
    setPaidEdit(isPaid ? {
      updatedAt: order.updated_at ?? null,
      total,
      adjustment: total - itemsTotal,
      cash: order.payment_method === 'efectivo' ? String(order.payment_cash_amount ?? total) : null,
    } : null);
    setEditErr('');
    setEditMode(true);
  };

  const cancelEdit = () => { setEditMode(false); setEditErr(''); };

  const setItemField = (idx, field, val) =>
    setEditItems(prev => prev.map((it, i) => i === idx ? { ...it, [field]: val } : it));

  const removeItem = (idx) => setEditItems(prev => prev.filter((_, i) => i !== idx));

  const addItem = () => setEditItems(prev => [...prev, { name: '', quantity: 1, price: 0 }]);

  const selectProduct = (idx, productId) => {
    if (!productId) return;
    const p = products.find(p => String(p.id) === productId);
    if (p) setEditItems(prev => prev.map((it, i) => i === idx ? { quantity: it.quantity, name: p.title, price: Number(p.price) || 0 } : it));
  };

  const saveItems = async () => {
    if (editItems.some(i => !i.name.trim())) { setEditErr('Completa el nombre de todos los items'); return; }
    setSaving(true); setEditErr('');
    try {
      const payload = { items: editItems };
      if (paidEdit) payload.paidEdit = {
        updatedAt: paidEdit.updatedAt,
        cash: paidEdit.cash === null ? null : Number(paidEdit.cash),
      };
      const { data } = await api.patch(`/orders/${order.id}/items`, payload);
      if (!paidEdit) alertOrderEditNotification(data.notification);
      setEditMode(false);
      onItemsUpdated?.();
    } catch (err) {
      setEditErr(err?.response?.data?.error || 'Error al guardar');
    } finally { setSaving(false); }
  };

  const editTotal = editItems.reduce((s, i) => s + (Number(i.price) * Number(i.quantity)), 0) + (paidEdit?.adjustment ?? deliveryFee);
  const paidAmount = paidEdit?.cash ?? paidEdit?.total;
  const balance = paidEdit ? editTotal - Number(paidAmount) : 0;
  const canSave = !paidEdit || (editTotal > 0 && paidAmount !== '' && balance === 0);

  const orderLabel = crmOrderLabel(order.id);
  const [deliveryYear, deliveryMonth, deliveryDay] = String(order.delivery_date || '').slice(0, 10).split('-');
  const scheduled = deliveryYear && !order.delivered_at && order.status !== 'entregado';
  const productSummary = items.map(item => `${item.name || item.title || item.product_name || '?'} ×${item.quantity}`).join(', ');

  return (
    <article className={`order-card${selected ? ' is-selected' : ''}`}>
      <header className="order-card__header">
        <SelectBox checked={!!selected} onChange={onToggleSelect} colors={colors} label={`Seleccionar ${orderLabel}`} />
        <button type="button" className="order-card__toggle" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
          <span className="order-card__identity">
            <span className="order-card__customer">
              {warehouseWithoutName && paymentReceiver ? `${paymentReceiver} (despachador)` : customerName || 'Cliente sin identificar'}
            </span>
            {warehouseWithoutName && paymentReceiver && <span className="order-card__meta">Cliente sin identificar</span>}
            <span className="order-card__badges">
              <span className="order-card__badge"><Package size={11} /> {orderLabel}</span>
              {!removeRouteAction && <span className="order-card__badge" style={{ color: status.color, background: status.bg }}>{status.label}</span>}
              {scheduled && <span className="order-card__badge" title={order.delivery_note || undefined}>
                <Calendar size={11} /> Entregar el {deliveryDay}/{deliveryMonth}
              </span>}
              {['draft', 'sent'].includes(order.status) && (
                <span className="order-card__badge" style={{ color: colors.yellow, background: '#2e2100' }}>Pendiente</span>
              )}
              {(order.raw?.delivery_modified || order.delivery_modified) && <span className="order-card__badge">Modificado en reparto</span>}
              {(order.raw?.customer_modified || order.customer_modified) && <span className="order-card__badge">Modificado por el cliente</span>}
            </span>
            <span className="order-card__meta">{order.customer_phone || order.phone_number || '—'} · {formatDateTime(order.created_at)}</span>
            {order.warehouse_sale && <span className="order-card__meta">
              {[order.status === 'paid' ? 'Entregado en bodega' : 'Venta en bodega',
                DISPATCH_PAYMENT_LABELS[order.payment_method],
                paymentReceiver && !warehouseWithoutName && `Recibió el pago: ${paymentReceiver}`,
                order.warehouse_note && !expanded && 'Con nota interna'].filter(Boolean).join(' · ')}
            </span>}
          </span>
          <span className="order-card__summary" title={productSummary}>{productSummary || '—'}</span>
          <span className="order-card__total">{order.total_price == null ? '—' : `$${Number(order.total_price).toLocaleString('es-CL')}`}</span>
          <ChevronDown size={16} aria-hidden="true" className="order-card__chevron" />
        </button>
        {removeRouteAction && (
          <div style={{ gridColumn: 2, display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
            <span className="order-card__badge" style={{ color: status.color, background: status.bg }}>{status.label}</span>
            {removeRouteAction}
          </div>
        )}
      </header>

      {expanded && (
        <div className="order-card__body">
          <div className="order-card__details">
            <section className="order-card__section">
              <div className="order-card__section-header">
                <h3>Productos</h3>
                {!editMode && !['cancelled', 'failed'].includes(order.status) && (
                  <button type="button" onClick={startEdit} className="order-card__button order-card__button--small">
                    <Pencil size={11} /> {isPaid ? 'Editar pedido pagado' : 'Editar'}
                  </button>
                )}
              </div>

              {editMode ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  {editItems.map((item, idx) => (
                    <div key={idx} style={{ display: 'flex', flexDirection: 'column', gap: '4px', padding: '8px', borderRadius: '8px', border: `1px solid ${colors.border}`, backgroundColor: colors.bgSub }}>
                      {/* Selector de producto */}
                      {productsLoading ? (
                        <div style={{ color: colors.textSecondary, fontSize: '11px' }}>Cargando productos del cliente…</div>
                      ) : products.length > 0 && (
                        <select onChange={e => selectProduct(idx, e.target.value)}
                          style={{ backgroundColor: colors.bgPanel, color: colors.textSecondary, border: `1px solid ${colors.border}`, borderRadius: '6px', padding: '4px 6px', fontSize: '11px' }}>
                          <option value="">— Elegir producto —</option>
                          {products.map(p => <option key={p.id} value={String(p.id)}>{p.title}</option>)}
                        </select>
                      )}
                      {/* Nombre */}
                      <input value={item.name} onChange={e => setItemField(idx, 'name', e.target.value)} placeholder="Nombre del producto"
                        style={{ backgroundColor: colors.bgPanel, color: colors.textPrimary, border: `1px solid ${colors.border}`, borderRadius: '6px', padding: '4px 8px', fontSize: '12px' }} />
                      {/* Cantidad y precio */}
                      <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                        <button onClick={() => setItemField(idx, 'quantity', Math.max(1, item.quantity - 1))}
                          style={{ width: 26, height: 26, borderRadius: '6px', border: `1px solid ${colors.border}`, backgroundColor: colors.bgPanel, color: colors.textPrimary, cursor: 'pointer', fontSize: '14px', lineHeight: 1 }}>−</button>
                        <span style={{ color: colors.textPrimary, fontSize: '13px', minWidth: '24px', textAlign: 'center' }}>{item.quantity}</span>
                        <button onClick={() => setItemField(idx, 'quantity', item.quantity + 1)}
                          style={{ width: 26, height: 26, borderRadius: '6px', border: `1px solid ${colors.border}`, backgroundColor: colors.bgPanel, color: colors.textPrimary, cursor: 'pointer', fontSize: '14px', lineHeight: 1 }}>+</button>
                        <span style={{ color: colors.textSecondary, fontSize: '12px', marginLeft: '4px' }}>Precio:</span>
                        <input type="number" value={item.price} onChange={e => setItemField(idx, 'price', Number(e.target.value))} min="0"
                          style={{ width: '80px', backgroundColor: colors.bgPanel, color: colors.textPrimary, border: `1px solid ${colors.border}`, borderRadius: '6px', padding: '4px 6px', fontSize: '12px' }} />
                        <button onClick={() => removeItem(idx)}
                          style={{ marginLeft: 'auto', background: 'none', border: 'none', color: colors.red, cursor: 'pointer', padding: '2px' }}>
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>
                  ))}

                  {/* Agregar item */}
                  <button onClick={addItem} style={{ display: 'flex', alignItems: 'center', gap: '5px', background: 'none', border: `1px dashed ${colors.border}`, color: colors.textSecondary, borderRadius: '8px', padding: '6px 10px', fontSize: '12px', cursor: 'pointer' }}>
                    <Plus size={12} /> Agregar producto
                  </button>

                  {/* Total en edición */}
                  <div style={{ color: colors.green, fontSize: '13px', fontWeight: 600, textAlign: 'right' }}>
                    Total: ${editTotal.toLocaleString('es-CL')}
                  </div>

                  {paidEdit && (
                    <div style={{ display: 'grid', gap: '6px', color: colors.textPrimary, fontSize: '12px' }}>
                      {paidEdit.cash !== null ? (
                        <label>
                          Efectivo recibido{' '}
                          <input type="number" min="0" step="1" value={paidEdit.cash}
                            onChange={event => setPaidEdit({ ...paidEdit, cash: event.target.value })}
                            style={{ width: '100px', backgroundColor: colors.bgPanel, color: colors.textPrimary, border: `1px solid ${colors.border}`, borderRadius: '6px', padding: '4px 6px' }} />
                        </label>
                      ) : <span>Pago registrado: ${Number(paidAmount).toLocaleString('es-CL')}</span>}
                      <span aria-live="polite">Diferencia entre total y pago: ${balance.toLocaleString('es-CL')}</span>
                      {!canSave && <span>El total y el pago deben coincidir para conservar el estado pagado.</span>}
                    </div>
                  )}
                  {editErr && <div role="alert" style={{ color: colors.red, fontSize: '12px' }}>{editErr}</div>}

                  {/* Botones guardar/cancelar */}
                  <div style={{ display: 'flex', gap: '8px' }}>
                    <button onClick={saveItems} disabled={saving || !canSave} style={{ flex: 1, padding: '7px', borderRadius: '8px', border: 'none', backgroundColor: colors.green, color: '#000', fontSize: '12px', fontWeight: 600, cursor: saving ? 'not-allowed' : 'pointer', opacity: saving ? 0.7 : 1 }}>
                      {saving ? 'Guardando...' : '✓ Guardar cambios'}
                    </button>
                    <button onClick={cancelEdit} style={{ padding: '7px 12px', borderRadius: '8px', border: `1px solid ${colors.border}`, backgroundColor: 'transparent', color: colors.textSecondary, fontSize: '12px', cursor: 'pointer' }}>
                      Cancelar
                    </button>
                  </div>
                </div>
              ) : (
                items.length > 0 ? items.map((item, i) => (
                  <div key={i} className="order-card__lot">
                    <span>{item.name || item.title || item.product_name}</span>
                    <span style={{ color: colors.textSecondary }}>× {item.quantity}{item.price ? ` · $${Number(item.price).toLocaleString('es-CL')}` : ''}</span>
                  </div>
                )) : <div style={{ color: colors.textSecondary, fontSize: '13px' }}>Sin detalle</div>
              )}
              {deliveryFee > 0 && <div style={{ color: colors.textSecondary, fontSize: '13px', paddingTop: '6px' }}>
                Despacho · ${deliveryFee.toLocaleString('es-CL')}
              </div>}
            </section>
            <section className="order-card__section">
              <div className="order-card__section-header">
                <h3>Envío</h3>
                {!addrEdit && (
                  <button type="button" onClick={startAddrEdit} className="order-card__button order-card__button--small">
                    <Pencil size={11} /> {addr.address || addr.address1 ? 'Editar' : 'Agregar'}
                  </button>
                )}
              </div>
              {addrEdit ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  <ClientAddressFields phone={order.customer_phone || order.phone_number} address={addrStreet} city={addrCity}
                    details={details} onDetailsChange={setDetails} onAddressChange={setAddrStreet} onCityChange={setAddrCity} colors={colors} compact />
                  {addrErr && <div style={{ color: colors.red, fontSize: '11px' }}>{addrErr}</div>}
                  <div style={{ display: 'flex', gap: '6px' }}>
                    <button onClick={saveAddr} disabled={addrSaving} style={{ flex: 1, padding: '5px', borderRadius: '6px', border: 'none', backgroundColor: colors.green, color: '#000', fontSize: '11px', fontWeight: 600, cursor: addrSaving ? 'not-allowed' : 'pointer', opacity: addrSaving ? 0.7 : 1 }}>
                      {addrSaving ? 'Guardando...' : '✓ Guardar'}
                    </button>
                    <button onClick={cancelAddrEdit} style={{ padding: '5px 10px', borderRadius: '6px', border: `1px solid ${colors.border}`, backgroundColor: 'transparent', color: colors.textSecondary, fontSize: '11px', cursor: 'pointer' }}>
                      Cancelar
                    </button>
                  </div>
                </div>
              ) : (
                <div style={{ color: addr.address || addr.address1 ? colors.textPrimary : colors.textSecondary, fontSize: '13px', lineHeight: '1.7', fontStyle: addr.address || addr.address1 ? 'normal' : 'italic' }}>
                  {addr.address || addr.address1 || 'Sin dirección'}<br />
                  {addr.address2 && <>{addr.address2}<br /></>}{addr.addressDescription && <>{addr.addressDescription}<br /></>}
                        {addr.city}{addr.zip ? ` · CP ${addr.zip}` : ''}
                </div>
              )}
              {deliveryZone}
            </section>
            <ExistingOrderBilling order={order} className="order-card__billing" />
          </div>

          {order.warehouse_sale && order.warehouse_note && <div className="order-card__note">
            <div style={{ color: colors.textSecondary, fontSize: '11px', textTransform: 'uppercase', letterSpacing: '0.5px', marginBottom: 6 }}>Nota interna</div>
            <div style={{ color: colors.textPrimary, fontSize: 13, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{order.warehouse_note}</div>
          </div>}
          <div className="order-card__actions">
            {order.invoice_url && (
              <a href={order.invoice_url} target="_blank" rel="noreferrer" style={{ display: 'flex', alignItems: 'center', gap: '5px', backgroundColor: colors.bgAccent, color: colors.green, padding: '7px 12px', borderRadius: '8px', fontSize: '12px', textDecoration: 'none', border: `1px solid ${colors.green}33` }}>
                <ExternalLink size={12} /> Ver en Shopify
              </a>
            )}
            {order.invoice_url && order.status === 'sent' && (
              <button onClick={() => onResendLink(order.id)} style={{ display: 'flex', alignItems: 'center', gap: '5px', backgroundColor: colors.bgHover, color: colors.textPrimary, padding: '7px 12px', borderRadius: '8px', fontSize: '12px', border: 'none', cursor: 'pointer' }}>
                <Send size={12} /> Reenviar link
              </button>
            )}
            {order.shopify_draft_id && (
              <button onClick={() => onSyncShopify(order.id)} disabled={syncing} style={{ display: 'flex', alignItems: 'center', gap: '5px', backgroundColor: colors.bgHover, color: colors.textSecondary, padding: '7px 12px', borderRadius: '8px', fontSize: '12px', border: 'none', cursor: 'pointer', opacity: syncing ? 0.6 : 1 }}>
                <RotateCcw size={12} style={{ animation: syncing ? 'spin 1s linear infinite' : 'none' }} />
                {syncing ? 'Sincronizando...' : 'Sincronizar'}
              </button>
            )}
            {!order.delivered_at && !['cancelled', 'entregado', 'en_camino', 'asignado_ruta'].includes(order.status) && (
              <DeliverySchedule source="bot" id={order.id} currentDate={order.delivery_date} onSaved={onItemsUpdated} />
            )}
            {/* Botones logísticos en cadena según estado */}
            {['sent', 'nuevo', 'draft', 'payment_received'].includes(order.status) && (
              <button onClick={() => onStatusChange(order.id, 'por_despachar')} style={{ display: 'flex', alignItems: 'center', gap: '5px', backgroundColor: '#2e1500', color: colors.warning, padding: '7px 12px', borderRadius: '8px', fontSize: '12px', border: '1px solid ' + colors.warning + '33', cursor: 'pointer' }}>
                <Package size={12} /> Por despachar
              </button>
            )}
            {order.status === 'por_despachar' && (
              <button onClick={() => onStatusChange(order.id, 'en_camino')} style={{ display: 'flex', alignItems: 'center', gap: '5px', backgroundColor: '#0c2030', color: colors.info, padding: '7px 12px', borderRadius: '8px', fontSize: '12px', border: '1px solid ' + colors.info + '33', cursor: 'pointer' }}>
                <Truck size={12} /> Marcar enviado
              </button>
            )}
            {order.status === 'no_entregado' && (
              <button onClick={() => onStatusChange(order.id, 'por_despachar')} style={{ display: 'flex', alignItems: 'center', gap: '5px', backgroundColor: '#321b0d', color: '#fb923c', padding: '7px 12px', borderRadius: '8px', fontSize: '12px', border: '1px solid #fb923c55', cursor: 'pointer' }}>
                <RotateCcw size={12} /> Volver a despacho
              </button>
            )}
            <DispatchAction source="bot" id={order.id} order={order} onDispatch={onDispatch} />
            {onEditPayment && <button type="button" className="order-card__button" onClick={onEditPayment}>
              <Pencil size={12} /> Cambiar medio de pago
            </button>}
            {!['paid', 'cancelled', 'failed'].includes(order.status) && (
              <button type="button" onClick={() => onStatusChange(order.id, 'paid')} style={{ display: 'flex', alignItems: 'center', gap: '5px', backgroundColor: colors.bgHover, color: colors.textPrimary, padding: '7px 12px', borderRadius: '8px', fontSize: '12px', border: `1px solid ${colors.border}`, cursor: 'pointer' }}>
                <CheckCircle size={12} /> {order.payment_method === 'transferencia' ? 'Registrar transferencia recibida' : 'Registrar pago recibido'}
              </button>
            )}
            {order.status === 'paid' && (
              <button type="button" onClick={() => onUnmarkPaid(order)} style={{ display: 'flex', alignItems: 'center', gap: '5px', backgroundColor: colors.bgHover, color: colors.warning, padding: '7px 12px', borderRadius: '8px', fontSize: '12px', border: `1px solid ${colors.warning}33`, cursor: 'pointer' }}>
                <RotateCcw size={12} /> Marcar como no pagado
              </button>
            )}
            <div className="order-card__actions-aside">
              {onRepeat && items.length > 0 && <RepeatOrderButton onClick={onRepeat} />}
              <RegisterReturnButton onClick={onReturn} />
              <button type="button" className="order-card__button" onClick={() => onGoToConversation?.(order.conversation_id)}>
                <MessageSquare size={12} /> Ver conversación
              </button>
              {!['cancelled', 'paid', 'entregado'].includes(order.status) && (
                <button type="button" className="order-card__button order-card__button--danger" onClick={() => onStatusChange(order.id, 'cancelled')}>
                  <XCircle size={12} /> Cancelar
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </article>
  );
}

function RepeatOrderButton({ onClick }) {
  return <button type="button" className="order-card__button order-card__button--repeat" onClick={onClick}>
    <RotateCcw size={13} /> Repetir pedido
  </button>;
}

function RegisterReturnButton({ onClick }) {
  return <button type="button" className="order-card__button" onClick={onClick}>
    <RotateCcw size={12} aria-hidden="true" /> Registrar devolución o cambio
  </button>;
}

const DISPATCH_PAYMENT_LABELS = { transferencia: 'Transferencia', efectivo: 'Efectivo', mixto: 'Mixto', otro: 'Otro', tarjeta: 'Tarjeta', tarjeta_debito: 'Tarjeta de débito', tarjeta_credito: 'Tarjeta de crédito' };

function DispatchAction({ source, id, order, onDispatch }) {
  const { colors } = useTheme();
  const [choosing, setChoosing] = useState(false);
  const status = source === 'bot' ? order.status : order.crm_status;
  const financialStatus = String(order.financial_status || '').toUpperCase();
  const paid = (source === 'bot' ? status === 'paid' : financialStatus === 'PAID')
    && order.payment_record_source !== 'collection_cash_reset';
  const recordedMethod = DISPATCH_PAYMENT_LABELS[order.payment_method];
  const delivered = Boolean(order.delivered_at || status === 'entregado' || String(order.fulfillment_status || '').toUpperCase() === 'FULFILLED');

  if (['cancelled', 'failed'].includes(status) || order.last_attempt_status === 'cancelado_definitivo' ||
      ['VOIDED', 'REFUNDED'].includes(financialStatus) || order.raw_json?.cancelledAt || order.cancelled_at) return null;

  const pendingTransfer = order.payment_method === 'transferencia' && !paid;
  const details = order.dispatch_details;
  const receiver = paid && order.payment_method === 'efectivo' && order.payment_marked_at &&
    details?.cashPaymentAt === new Date(order.payment_marked_at).toISOString() ? details.cashReceivedBy : null;
  return <>
    {delivered ? <div style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, fontSize: 12 }}>
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: colors.teal }}>
        <CheckCircle size={13} /> {order.warehouse_sale ? 'Entregado en bodega' : 'Despachado'}
        {recordedMethod && !pendingTransfer ? ' · ' + recordedMethod : ''}
      </span>
      {pendingTransfer && <span style={{ color: colors.warning }}>
        {status === 'payment_received' ? 'Transferencia por verificar' : 'Transferencia pendiente'}
      </span>}
      {details?.dispatchedBy && <span style={{ color: colors.textSecondary }}>
        {new Date(order.delivered_at).toLocaleDateString('es-CL', { timeZone: 'America/Santiago' })} · Despachó {details.dispatchedBy.name}
      </span>}
      {receiver && <span style={{ color: colors.textSecondary }}>
        {new Date(order.payment_marked_at).toLocaleDateString('es-CL', { timeZone: 'America/Santiago' })} · Recibió {receiver.name}
      </span>}
      {!order.warehouse_sale && order.payment_version && <button type="button" className="order-card__button"
        onClick={() => setChoosing(true)}><Pencil size={12} /> {details ? 'Editar despacho' : 'Completar despacho'}</button>}
    </div> : <button type="button" className="order-card__button" onClick={() => setChoosing(true)}>
      <Truck size={13} /> Marcar como despachado
    </button>}
    {choosing && <DispatchDetailsDialog order={order} paid={paid} delivered={delivered} receiver={receiver}
      onSave={(method, values) => onDispatch(source, id, method, values)}
      onClose={() => setChoosing(false)} />}
  </>;
}

function DispatchDetailsDialog({ order, paid, delivered, receiver, onSave, onClose }) {
  const { colors } = useTheme();
  const dialog = useRef(null);
  const saving = useRef(false);
  const today = orderDay(new Date());
  const [deliveredOn, setDeliveredOn] = useState(order.delivered_at ? orderDay(new Date(order.delivered_at)) : today);
  const [dispatchedBy, setDispatchedBy] = useState(String(order.dispatch_details?.dispatchedBy?.id ?? ''));
  const [receivedOn, setReceivedOn] = useState(paid && order.payment_marked_at ? orderDay(new Date(order.payment_marked_at)) : today);
  const [receivedBy, setReceivedBy] = useState(String(receiver?.id ?? ''));
  const lockedMethod = delivered || (paid && Boolean(order.payment_method));
  const [method, setMethod] = useState(() => lockedMethod || ['efectivo', 'transferencia', 'tarjeta_debito', 'tarjeta_credito'].includes(order.payment_method)
    ? order.payment_method || '' : '');
  const [team, setTeam] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const needsCash = method === 'efectivo' && (!delivered || paid);
  const title = delivered ? 'Datos del despacho' : 'Registrar despacho';
  const fieldStyle = { display: 'block', marginTop: 4, background: colors.bgInput, color: colors.textPrimary,
    border: '1px solid ' + colors.border, borderRadius: 8, padding: '7px 9px' };

  useEffect(() => {
    let active = true;
    if (!dialog.current.open) dialog.current.showModal();
    api.get('/payment-proofs/accounts/installments/receivers').then(({ data }) => {
      if (active) setTeam(data.receivers || []);
    }).catch(err => {
      if (active) { setTeam([]); setError(err.response?.data?.error || 'No se pudo cargar el equipo de despacho.'); }
    });
    return () => { active = false; };
  }, []);

  const submit = async event => {
    event.preventDefault();
    if (saving.current) return;
    saving.current = true;
    setBusy(true);
    setError('');
    try {
      await onSave(lockedMethod ? null : method || null, {
        updateDetails: delivered, paymentVersion: order.payment_version,
        dispatchDetails: {
          deliveredOn, dispatchedBy: Number(dispatchedBy),
          ...(needsCash && { receivedOn, receivedBy: Number(receivedBy) }),
        },
      });
      onClose();
    } catch (err) {
      setError(err.response?.data?.error || 'No se pudo guardar el despacho.');
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };
  const personOptions = <>
    <option value="">{team ? 'Selecciona una persona' : 'Cargando equipo…'}</option>
    {team?.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}
  </>;
  return <dialog ref={dialog} aria-label={title} className="payment-accounts__confirm"
    style={{ backgroundColor: colors.bgPanel, color: colors.textPrimary, borderColor: colors.border }}
    onCancel={event => { event.preventDefault(); if (!saving.current) onClose(); }}>
    <form onSubmit={submit} style={{ display: 'grid', gap: 12 }}>
      <h3 style={{ margin: 0 }}>{title}</h3>
      <label>Fecha de despacho
        <input required type="date" max={today} value={deliveredOn} onChange={event => setDeliveredOn(event.target.value)} disabled={busy} style={fieldStyle} />
      </label>
      <label>Quién despachó
        <select required value={dispatchedBy} onChange={event => setDispatchedBy(event.target.value)} disabled={busy || !team?.length} style={fieldStyle}>
          {personOptions}
        </select>
      </label>
      {lockedMethod ? method && <span>Medio de pago · {DISPATCH_PAYMENT_LABELS[method] || method}</span> : <label>Medio de pago
        <select required={!(paid && order.financial_status)} value={method} onChange={event => setMethod(event.target.value)} disabled={busy} style={fieldStyle}>
          <option value="">{paid && order.financial_status ? 'Mantener pago registrado' : 'Selecciona un medio'}</option>
          <option value="efectivo">Efectivo</option>
          <option value="transferencia">Transferencia</option>
          <option value="tarjeta_debito">Tarjeta de débito</option>
          <option value="tarjeta_credito">Tarjeta de crédito</option>
        </select>
      </label>}
      {needsCash && <>
        <label>Quién recibió el efectivo
          <select required value={receivedBy} onChange={event => setReceivedBy(event.target.value)} disabled={busy || !team?.length} style={fieldStyle}>
            {personOptions}
          </select>
        </label>
        <label>Fecha de recepción del efectivo
          <input required type="date" max={today} value={receivedOn} onChange={event => setReceivedOn(event.target.value)} disabled={busy} style={fieldStyle} />
        </label>
      </>}
      {error && <p role="alert" style={{ color: colors.red }}>{error}</p>}
      <div className="payment-accounts__confirm-actions">
        <button type="button" className="order-card__button" disabled={busy} onClick={onClose}>Cancelar</button>
        <button type="submit" className="order-card__button" disabled={busy || !team?.length}>{busy ? 'Guardando…' : 'Guardar despacho'}</button>
      </div>
    </form>
  </dialog>;
}

function DeliverySchedule({ source, id, currentDate, onSaved }) {
  const { colors } = useTheme();
  const [open, setOpen] = useState(false);
  const [date, setDate] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const today = orderDay(new Date());
  const style = { padding: '7px 12px', borderRadius: 8, background: colors.bgHover, color: colors.textPrimary, border: `1px solid ${colors.border}` };
  const save = async () => {
    setBusy(true); setError('');
    try {
      await api.patch('/orders/schedule-delivery', { source, id, date });
      setOpen(false);
      await onSaved?.();
    } catch (err) { setError(err.response?.data?.error || 'No se pudo guardar la fecha.'); }
    finally { setBusy(false); }
  };
  return <div>
    <button style={{ ...style, cursor: 'pointer', color: '#c4b5fd' }} onClick={() => { setDate(String(currentDate || today).slice(0, 10)); setError(''); setOpen(!open); }}>
      📅 {currentDate ? 'Cambiar fecha' : 'Programar entrega'}
    </button>
    {open && <div style={{ padding: 12, display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
      <label>Entrega el <input aria-label="Fecha de entrega" type="date" min={today} value={date} onChange={e => setDate(e.target.value)} disabled={busy} style={style} /></label>
      <button style={style} disabled={busy || !date || date < today} onClick={save}>{busy ? 'Guardando…' : 'Guardar fecha'}</button>
      <button style={style} disabled={busy} onClick={() => setOpen(false)}>Cerrar</button>
      <small style={{ width: '100%', color: colors.textSecondary }}>Si eliges una fecha futura, quedará en Próximos y estará disponible para despacho desde ese día.</small>
      {error && <span role="alert" style={{ color: colors.red }}>{error}</span>}
    </div>}
  </div>;
}

// ─── Card pedido Shopify ──────────────────────────────────────────
function ShopifyOrderCard({ order, selected, onToggleSelect, onAddressUpdated, onDispatch, onRepeat, onReturn, onEditPayment, deliveryZone, removeRouteAction }) {
  const { colors } = useTheme();
  const [expanded, setExpanded]     = useState(false);
  const [editingAddr, setEditingAddr] = useState(false);
  const [details, setDetails] = useState(addressDetails);
  const [addrStreet, setAddrStreet]   = useState('');
  const [addrCity,   setAddrCity]     = useState('');
  const [savingAddr, setSavingAddr]   = useState(false);
  const crmStyle    = getCrmStatusStyle(order.raw?.crm_status || 'nuevo');
  const financial   = getShopifyFinancialStyle(order.financialStatus, colors);
  const fulfillment = getShopifyFulfillmentStyle(order.fulfillmentStatus, colors);

  const displayAddr  = order.raw?.shipping_address1 || order.raw?.shipping_city || null;
  const displayCity  = order.raw?.shipping_city || null;

  function openEditAddr() {
    setAddrStreet(order.raw?.shipping_address1 || '');
    setAddrCity(order.raw?.shipping_city || '');
    setDetails({ address2: order.raw?.shipping_address2 || '', addressDescription: order.raw?.shipping_address_description || '',
      deliveryPoint: order.raw?.manual_delivery_point });
    setEditingAddr(true);
  }

  async function saveAddr() {
    if (!addrStreet.trim()) return;
    setSavingAddr(true);
    try {
      const { data } = await api.patch(`/orders/shopify/${order.dbId}/address`, { address1: addrStreet.trim(), city: addrCity.trim(), ...details });
      alertOrderEditNotification(data.notification);
      setEditingAddr(false);
      onAddressUpdated?.();
    } catch (e) {
      alert('Error guardando dirección');
    } finally {
      setSavingAddr(false);
    }
  }

  return (
    <div style={{ backgroundColor: colors.bgPanel, borderRadius: '12px', border: `2px solid ${selected ? colors.green : colors.border}`, overflow: 'hidden', transition: 'border-color .15s' }}
      onMouseEnter={e => { if (!selected) e.currentTarget.style.borderColor = colors.borderStrong; }}
      onMouseLeave={e => { if (!selected) e.currentTarget.style.borderColor = colors.border; }}>

      <div onClick={() => setExpanded(!expanded)} style={{ padding: '13px 18px', display: 'flex', alignItems: 'center', gap: '12px', cursor: 'pointer' }}>
        <SelectBox checked={!!selected} onChange={onToggleSelect} colors={colors} />

        {/* Badge fuente — Shopify */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '4px', padding: '3px 8px', borderRadius: '6px', backgroundColor: '#0d2020', border: '1px solid #1a3d3d', fontSize: '11px', fontWeight: 600, color: colors.tealSoft, flexShrink: 0 }}>
          <Store size={10} /> Shopify
        </div>

        {/* Badge estado CRM */}
        <div style={{ backgroundColor: crmStyle.bg, color: crmStyle.color, borderRadius: '20px', padding: '3px 10px', fontSize: '11px', fontWeight: 500, border: `1px solid ${crmStyle.color}44`, flexShrink: 0 }}>
          {crmStyle.label}
        </div>

        {removeRouteAction}

        {/* Badge estado pago Shopify */}
        <div style={{ backgroundColor: financial.bg, color: financial.color, borderRadius: '20px', padding: '3px 10px', fontSize: '11px', fontWeight: 500, border: `1px solid ${financial.color}33`, flexShrink: 0 }}>
          {financial.label}
        </div>

        {/* Badge: modificado/vendido en reparto */}
        {(order.raw?.delivery_modified || order.delivery_modified) && (
          <div style={{ backgroundColor: '#2a1a3d', color: colors.purpleSofter, borderRadius: '20px', padding: '3px 10px', fontSize: '11px', fontWeight: 600, border: '1px solid #8b5cf655', flexShrink: 0 }}>
            🛒 Modificado en reparto
          </div>
        )}
        {/* Badge: el cliente cambió su pedido desde WhatsApp (modify_order del bot) */}
        {(order.raw?.customer_modified || order.customer_modified) && (
          <div style={{ backgroundColor: '#1a2a3d', color: '#93c5fd', borderRadius: '20px', padding: '3px 10px', fontSize: '11px', fontWeight: 600, border: '1px solid #3b82f655', flexShrink: 0 }}>
            ✏️ Modificado por el cliente
          </div>
        )}
        {/* Badge: el cliente pidió que se le entregue otro día */}
        {order.raw?.delivery_date && (() => {
          const iso = String(order.raw.delivery_date).slice(0, 10);
          const [y, m, d] = iso.split('-');
          return (
            <div title={order.raw.delivery_note || ''} style={{ backgroundColor: '#251a3d', color: colors.purpleSofter, borderRadius: '20px', padding: '3px 10px', fontSize: '11px', fontWeight: 600, border: '1px solid ' + colors.purpleSoft + '55', flexShrink: 0 }}>
              📅 Entregar el {d}/{m}
            </div>
          );
        })()}

        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ color: colors.textPrimary, fontSize: '14px', fontWeight: 500 }}>{order.customerName}</div>
          <div style={{ color: colors.textSecondary, fontSize: '12px', marginTop: '1px' }}>
            {order.shopifyName} · {formatDateTime(order.date)}
            {order.phone !== '—' && ` · ${order.phone}`}
          </div>
        </div>

        <div style={{ color: colors.textSecondary, fontSize: '12px', textAlign: 'right', flexShrink: 0, maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {order.items.map(i => `${i.title} ×${i.quantity}`).join(', ') || '—'}
        </div>

        <div style={{ color: colors.green, fontSize: '15px', fontWeight: 700, flexShrink: 0, minWidth: '80px', textAlign: 'right' }}>
          ${order.total.toLocaleString('es-CL')}
        </div>

        <div style={{ color: colors.textSecondary, fontSize: '11px', flexShrink: 0 }}>
          {fulfillment.label && <span style={{ color: fulfillment.color, fontSize: '11px' }}>{fulfillment.label}</span>}
        </div>

        <div style={{ color: colors.textSecondary, fontSize: '11px' }}>{expanded ? '▲' : '▼'}</div>
      </div>

      {expanded && (
        <div style={{ borderTop: `1px solid ${colors.border}`, padding: '14px 18px', display: 'flex', gap: '24px' }}>
          <div style={{ flex: 1 }}>
            <div style={{ color: colors.textSecondary, fontSize: '11px', textTransform: 'uppercase', letterSpacing: '0.5px', marginBottom: '8px' }}>Productos</div>
            {order.items.map((item, i) => (
              <div key={i} style={{ display: 'flex', justifyContent: 'space-between', padding: '4px 0', borderBottom: `1px solid ${colors.bgSub}`, fontSize: '13px' }}>
                <span style={{ color: colors.textPrimary }}>{item.title} ×{item.quantity}</span>
                {item.price && <span style={{ color: colors.textSecondary }}>${Number(item.price * item.quantity).toLocaleString('es-CL')}</span>}
              </div>
            ))}
          </div>
          <div style={{ minWidth: '200px' }}>
            <div style={{ color: colors.textSecondary, fontSize: '11px', textTransform: 'uppercase', letterSpacing: '0.5px', marginBottom: '8px' }}>Detalles</div>
            <div style={{ fontSize: '12px', color: colors.textSecondary, lineHeight: '1.8' }}>
              <div>📅 {formatDateTime(order.date)}</div>
              {order.raw?.customer_email && <div>✉️ {order.raw.customer_email}</div>}
              {order.raw?.customer_phone && <div>📞 {order.raw.customer_phone}</div>}

              {/* Dirección */}
              {editingAddr ? (
                <div style={{ marginTop: '6px' }}>
                  <ClientAddressFields phone={order.phone} address={addrStreet} city={addrCity}
                    details={details} onDetailsChange={setDetails} onAddressChange={setAddrStreet} onCityChange={setAddrCity} colors={colors} compact />
                  <div style={{ display: 'flex', gap: '6px' }}>
                    <button onClick={saveAddr} disabled={savingAddr} style={{ flex: 1, padding: '4px', borderRadius: '6px', border: 'none', background: colors.green, color: '#fff', fontSize: '11px', cursor: 'pointer' }}>
                      {savingAddr ? '...' : 'Guardar'}
                    </button>
                    <button onClick={() => setEditingAddr(false)} style={{ flex: 1, padding: '4px', borderRadius: '6px', border: `1px solid ${colors.border}`, background: 'transparent', color: colors.textSecondary, fontSize: '11px', cursor: 'pointer' }}>
                      Cancelar
                    </button>
                  </div>
                </div>
              ) : (
                <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginTop: '2px' }}>
                  <span style={{ color: displayAddr ? colors.textSecondary : colors.textMuted, fontStyle: displayAddr ? 'normal' : 'italic' }}>
                    📍 {displayAddr ? [displayAddr, order.raw?.shipping_address2, displayCity, order.raw?.shipping_address_description].filter(Boolean).join(', ') : 'Sin dirección'}
                  </span>
                  <button onClick={openEditAddr} style={{ background: 'none', border: 'none', cursor: 'pointer', color: colors.textSecondary, fontSize: '10px', padding: '0 2px', lineHeight: 1 }}>
                    ✏️
                  </button>
                </div>
              )}

              {deliveryZone}
              <div style={{ color: colors.tealSoft }}>🛍️ Canal: Shopify</div>
              {!order.raw.delivered_at && !['cancelled', 'entregado', 'en_camino', 'asignado_ruta'].includes(order.crmStatus) && order.fulfillmentStatus !== 'FULFILLED' && !order.raw?.cancelled_at && (
                <DeliverySchedule source="shopify" id={order.rawId} currentDate={order.raw?.delivery_date} onSaved={onAddressUpdated} />
              )}
              <DispatchAction source="shopify" id={order.rawId} order={order.raw} onDispatch={onDispatch} />
            {onEditPayment && <button type="button" className="order-card__button" onClick={onEditPayment}>
              <Pencil size={12} /> Cambiar medio de pago
            </button>}
              <div className="order-card__actions-aside">
                {onRepeat && order.items.length > 0 && <RepeatOrderButton onClick={onRepeat} />}
                <RegisterReturnButton onClick={onReturn} />
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ─── Modal nuevo pedido manual ────────────────────────────────────
function NewOrderModal({ colors, repeatFrom, onClose, onSaved }) {
  const EMPTY_ITEM = { productId: '', name: '', quantity: 1, price: '' };
  const [form, setForm] = useState(() => {
    const raw = repeatFrom?.raw;
    const shipping = raw?.shipping_address || {};
    const address = shipping.address || shipping.address1 || raw?.shipping_address1 || '';
    return {
      customerName: raw?.customer_name || raw?.contact_name || '',
      phone: String(raw?.customer_phone || raw?.phone_number || ''),
      address,
      city: shipping.city || raw?.shipping_city || '',
      ...addressDetails({
        address2: shipping.address2 ?? raw?.shipping_address2,
        addressDescription: shipping.addressDescription ?? shipping.address_description ?? raw?.shipping_address_description,
        manual_delivery_point: raw?.manual_delivery_point,
      }),
      status: 'nuevo',
    };
  });
  const [saleType, setSaleType] = useState('delivery');
  const [paymentMethod, setPaymentMethod] = useState('');
  const [warehouseNote, setWarehouseNote] = useState('');
  const [receiverId, setReceiverId] = useState('');
  const [receivers, setReceivers] = useState([]);
  const [receiverStatus, setReceiverStatus] = useState('loading');
  const receiverValid = receiverStatus === 'ready' && receivers.some(driver => String(driver.id) === receiverId);
  const warehouseSale = saleType === 'warehouse';
  const phoneDigits = form.phone.replace(/\D/g, '');
  const warehousePhoneValid = !form.phone.trim()
    || (/^\+?[\d\s().-]+$/.test(form.phone.trim()) && /^\d{8,15}$/.test(phoneDigits));
  const pricingPhone = warehouseSale ? (phoneDigits.replace(/^9\d{8}$/, '56$&') || null) : form.phone;
  const [items, setItems] = useState(() => repeatFrom ? [] : [{ ...EMPTY_ITEM }]);
  const repeatPending = useRef(Boolean(repeatFrom));
  const repeatLabel = repeatFrom && (repeatFrom.orderName || repeatFrom.shopifyName || `#${repeatFrom.rawId}`);
  const [products, setProducts] = useState([]);
  const [productsLoading, setProductsLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [lookingUp, setLookingUp] = useState(false);
  // Autocompletar cliente por nombre o teléfono
  const [suggestions, setSuggestions] = useState([]);
  const [suggestFor, setSuggestFor]   = useState(null); // 'customerName' | 'phone' | null
  const suggestTimer = useRef(null);
  const suggestSeq   = useRef(0);
  const productsSeq  = useRef(0);

  const setField = (k, v) => setForm(f => ({ ...f, [k]: v }));

  useEffect(() => {
    if (!warehouseSale) return;
    let active = true;
    setReceiverStatus('loading');
    api.get('/delivery/drivers')
      .then(({ data }) => {
        if (!active) return;
        setReceivers(data.drivers || []);
        setReceiverStatus('ready');
      })
      .catch(() => { if (active) setReceiverStatus('error'); });
    return () => { active = false; };
  }, [warehouseSale]);

  useEffect(() => {
    const seq = ++productsSeq.current;
    let cancelled = false;
    const applyCatalog = catalog => {
      if (cancelled || seq !== productsSeq.current) return;
      setProducts(catalog);
      if (!repeatPending.current) return;
      repeatPending.current = false;
      const originalItems = historicalItems(repeatFrom.raw.items);
      const lines = repeatOrderProducts({ source: repeatFrom.source, items: originalItems }, catalog);
      setItems(lines.map(({ item, options, confirmFormat }) => {
        const product = options.length === 1 && !confirmFormat ? options[0] : null;
        return {
          productId: product ? String(product.id) : '',
          name: product?.title ?? item.catalogTitle,
          quantity: item.quantity ?? '',
          price: product ? String(product.promotion_price ?? product.price ?? '') : '',
        };
      }));
    };
    const timer = setTimeout(async () => {
      setProductsLoading(true);
      try {
        const phone = form.phone.replace(/\D/g, '').length >= 9 ? form.phone.trim() : '';
        const res = await api.get('/products/order-options', { params: { phone } });
        applyCatalog(res.data?.products || []);
      } catch (_) {
        applyCatalog([]);
      } finally {
        if (!cancelled && seq === productsSeq.current) setProductsLoading(false);
      }
    }, form.phone.trim() ? 250 : 0);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [form.phone, repeatFrom]);

  const fetchSuggestions = (field, text) => {
    clearTimeout(suggestTimer.current);
    const q = (text || '').trim();
    if (q.length < 2) { setSuggestions([]); setSuggestFor(null); return; }
    suggestTimer.current = setTimeout(async () => {
      const seq = ++suggestSeq.current;
      try {
        const res = await api.get(`/contacts/suggest?q=${encodeURIComponent(q)}`);
        if (seq !== suggestSeq.current) return;   // llegó una respuesta vieja
        setSuggestions(res.data?.data || []);
        setSuggestFor(field);
      } catch (_) { setSuggestions([]); }
    }, 220);
  };

  const pickContact = (c) => {
    setForm(f => ({
      ...f,
      customerName: c.name || f.customerName,
      phone:        c.phone || f.phone,
      address:      c.address1 || c.address || '',
      ...addressDetails(c),
      city:         c.city || '',
    }));
    setSuggestions([]); setSuggestFor(null);
  };

  const SuggestList = ({ field }) => (suggestFor === field && suggestions.length > 0) ? (
    <div style={{ position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 20, marginTop: '4px',
      backgroundColor: colors.bgPanel, border: `1px solid ${colors.border}`, borderRadius: '8px',
      boxShadow: '0 8px 24px rgba(0,0,0,0.35)', overflow: 'hidden', maxHeight: '220px', overflowY: 'auto' }}>
      {suggestions.map(c => (
        <div key={c.phone} onMouseDown={e => { e.preventDefault(); pickContact(c); }}
          style={{ padding: '8px 10px', cursor: 'pointer', borderBottom: `1px solid ${colors.border}`, display: 'flex', flexDirection: 'column', gap: '2px' }}
          onMouseEnter={e => e.currentTarget.style.backgroundColor = colors.bgHover}
          onMouseLeave={e => e.currentTarget.style.backgroundColor = 'transparent'}>
          <span style={{ fontSize: '13px', color: colors.textPrimary, fontWeight: 600 }}>
            {c.name || '(sin nombre)'}
            {c.client_type === 'empresa' && <span style={{ marginLeft: '6px', fontSize: '10px', color: '#93c5fd' }}>EMPRESA</span>}
          </span>
          <span style={{ fontSize: '11px', color: colors.textSecondary }}>
            {c.phone}{c.address ? ` · ${[c.address, c.city].filter(Boolean).join(', ')}` : ''}{c.total_orders ? ` · ${c.total_orders} pedidos` : ''}
          </span>
        </div>
      ))}
    </div>
  ) : null;

  const lookupContact = async (phone) => {
    if (!phone.trim()) return;
    setLookingUp(true);
    try {
      const res = await api.get(`/contacts/by-phone?phone=${encodeURIComponent(phone.trim())}`);
      const c = res.data?.contact;
      if (c) {
        setForm(f => ({
          ...f,
          customerName: f.customerName || c.name || f.customerName,
          address: f.address || c.address1 || c.address || '',
          ...(!f.address ? addressDetails(c) : {}),
          city: f.city || c.city || f.city,
        }));
      }
    } catch (_) {}
    finally { setLookingUp(false); }
  };

  const updateItem = (idx, changes) => setItems(prev => prev.map((item, i) => i === idx ? { ...item, ...changes } : item));

  const addItem = () => setItems(prev => [...prev, { ...EMPTY_ITEM }]);
  const removeItem = idx => setItems(prev => prev.filter((_, i) => i !== idx));

  const selectProduct = (idx, productId) => {
    const product = products.find(p => String(p.id) === productId);
    updateItem(idx, { productId: product ? productId : '', unitPriceEdited: false, discount: '', discountType: 'percent', name: product?.title || '', price: product ? String(product.promotion_price ?? product.price) : '' });
  };

  const pricingItems = items.map(item => ({
    productId: item.productId, name: item.name, quantity: item.quantity,
    ...(!item.productId || item.unitPriceEdited ? { unitPrice: item.price } : {}),
    discount: item.discount, discountType: item.discountType,
  }));
  const ready = items.length > 0 && items.every(item => item.name.trim() && String(item.price).trim() !== '' && Number(item.quantity) > 0);
  const pricing = useManualOrderPricing(pricingPhone, pricingItems, ready && (!warehouseSale || warehousePhoneValid), !warehouseSale);
  const billing = useBillingSelection(!warehouseSale && /^[+\d\s().-]+$/.test(form.phone) && /^\d{9,15}$/.test(form.phone.replace(/\D/g, '')) ? form.phone : null);

  const handleSave = async () => {
    if (saving) return;
    if (warehouseSale && (!warehousePhoneValid || !paymentMethod)) {
      setError(!warehousePhoneValid ? 'Corrige el teléfono o deja el campo vacío.' : 'Selecciona efectivo o tarjeta.');
      return;
    }
    if (warehouseSale && !receiverValid) {
      setError('Selecciona al despachador que recibió el pago.');
      return;
    }
    if (!warehouseSale && !form.customerName.trim()) { setError('El nombre del cliente es requerido'); return; }
    if (items.some(i => !i.name.trim())) { setError('Completa el nombre de todos los productos'); return; }
    if (items.some(i => !Number.isSafeInteger(Number(i.quantity)) || Number(i.quantity) < 1)) {
      setError('Ingresa una cantidad entera mayor que cero para cada producto'); return;
    }
    if (items.some(i => i.price.trim() === '' || !Number.isFinite(Number(i.price)) || Number(i.price) < 0)) {
      setError('Ingresa el precio de cada producto. Puedes escribir 0 si es gratis.'); return;
    }
    if (!pricing.quote) { setError('Revisa los precios antes de crear el pedido.'); return; }
    setSaving(true); setError('');
    try {
      await api.post('/orders', {
        ...form, ...pricing.orderBody, billingProfileId: billing.id,
        ...(warehouseSale ? { saleType, paymentMethod, receiverId: Number(receiverId), warehouseNote } : {}),
      });
      onSaved(warehouseSale);
    } catch (err) {
      if (err.response?.status === 409) pricing.refresh();
      setError(err.response?.data?.error || 'Error creando pedido');
      setSaving(false);
    }
  };

  const inp = ui.input(colors, {
    padding: '8px 10px', backgroundColor: colors.bgHover,
    width: '100%', boxSizing: 'border-box',
  });

  return (
    <div style={{ position: 'fixed', inset: 0, backgroundColor: 'rgba(0,0,0,0.6)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: '20px' }}>
      <div role="dialog" aria-modal="true" aria-labelledby="manual-order-title"
        style={{ backgroundColor: colors.bgPanel, borderRadius: '16px', width: '100%', maxWidth: '520px', maxHeight: '90dvh', display: 'flex', flexDirection: 'column', border: `1px solid ${colors.border}` }}>

        {/* Header */}
        <div style={{ padding: '18px 20px', borderBottom: `1px solid ${colors.border}`, display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <h2 id="manual-order-title" style={{ margin: 0, fontSize: '16px', fontWeight: 700, color: colors.textPrimary }}>
            {repeatLabel ? `Repetir pedido ${repeatLabel}` : 'Nuevo pedido'}
          </h2>
          <button onClick={onClose} disabled={saving} aria-label="Cerrar nuevo pedido" style={{ background: 'none', border: 'none', color: colors.textSecondary, cursor: 'pointer', padding: '4px' }}><X size={18} /></button>
        </div>

        {/* Body */}
        <div style={{ overflowY: 'auto', padding: '20px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
          {repeatLabel && <p style={{ margin: 0, fontSize: '13px', color: colors.textSecondary }}>
            Revisa la dirección, las cantidades y los precios vigentes antes de crear el pedido.
          </p>}
          <div>
            <label htmlFor="new-order-sale-type" style={{ fontSize: '11px', color: colors.textSecondary, display: 'block', marginBottom: '5px' }}>Tipo de pedido</label>
            <select id="new-order-sale-type" style={inp} value={saleType} onChange={e => { setSaleType(e.target.value); setError(''); }}>
              <option value="delivery">Pedido para despacho</option>
              <option value="warehouse">Venta directa en bodega</option>
            </select>
            {warehouseSale && <p style={{ margin: '6px 0 0', fontSize: '12px', color: colors.textSecondary }}>La venta quedará entregada y pagada al registrarla.</p>}
          </div>

          {/* Cliente */}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
            <div style={{ position: 'relative' }}>
              <label htmlFor="new-order-customer-name" style={{ fontSize: '11px', color: colors.textSecondary, display: 'block', marginBottom: '5px' }}>Nombre cliente{warehouseSale ? ' (opcional)' : ' *'}</label>
              <input id="new-order-customer-name" required={!warehouseSale} style={inp} value={form.customerName}
                onChange={e => { setField('customerName', e.target.value); fetchSuggestions('customerName', e.target.value); }}
                onBlur={() => setTimeout(() => setSuggestFor(null), 150)}
                placeholder="Escribe para buscar…" autoComplete="off" />
              <SuggestList field="customerName" />
              {warehouseSale && !form.customerName.trim() && <p style={{ margin: '6px 0 0', fontSize: '12px', color: colors.textSecondary }}>
                Si lo dejas vacío, Pedidos mostrará al despachador y la etiqueta «Cliente sin identificar».
              </p>}
            </div>
            <div style={{ position: 'relative' }}>
              <label htmlFor="new-order-phone" style={{ fontSize: '11px', color: colors.textSecondary, display: 'block', marginBottom: '5px' }}>
                Teléfono{warehouseSale ? ' (opcional)' : ''} {lookingUp && <span style={{ color: colors.textSecondary, fontStyle: 'italic' }}>buscando...</span>}
              </label>
              <input id="new-order-phone" type="tel" style={inp} value={form.phone}
                onChange={e => { setField('phone', e.target.value); fetchSuggestions('phone', e.target.value); }}
                onBlur={e => { setTimeout(() => setSuggestFor(null), 150); lookupContact(e.target.value); }}
                placeholder="56987654321" autoComplete="off" />
              <SuggestList field="phone" />
              {warehouseSale && !warehousePhoneValid && <p style={{ margin: '6px 0 0', fontSize: '12px', color: colors.red }}>Corrige el teléfono o deja el campo vacío.</p>}
            </div>
          </div>

          <OrderBillingSelect selection={billing} />
          {warehouseSale ? (<>
            <div>
              <label htmlFor="new-order-payment-method" style={{ fontSize: '11px', color: colors.textSecondary, display: 'block', marginBottom: '5px' }}>Medio de pago *</label>
              <select id="new-order-payment-method" required style={inp} value={paymentMethod} onChange={e => setPaymentMethod(e.target.value)}>
                <option value="">Selecciona el medio de pago</option>
                <option value="efectivo">Efectivo</option>
                <option value="tarjeta_debito">Tarjeta de débito</option>
                <option value="tarjeta_credito">Tarjeta de crédito</option>
              </select>
            </div>
            <div>
              <label htmlFor="new-order-payment-receiver" style={{ fontSize: '11px', color: colors.textSecondary, display: 'block', marginBottom: '5px' }}>Despachador que recibió el pago *</label>
              <select id="new-order-payment-receiver" required style={inp} value={receiverId} onChange={e => setReceiverId(e.target.value)} disabled={receiverStatus !== 'ready'}>
                <option value="">{receiverStatus === 'loading' ? 'Cargando despachadores…' : 'Selecciona un despachador'}</option>
                {receivers.map(driver => <option key={driver.id} value={String(driver.id)}>{driver.name || driver.email}</option>)}
              </select>
              {receiverStatus === 'error' && <p role="alert" style={{ fontSize: '12px', color: colors.red }}>No se pudo cargar la lista. Vuelve a seleccionar Venta directa en bodega para reintentar.</p>}
              {receiverStatus === 'ready' && receivers.length === 0 && <p style={{ fontSize: '12px', color: colors.textSecondary }}>No hay despachadores disponibles en esta tienda.</p>}
            </div>
            <div>
              <label htmlFor="new-order-warehouse-note" style={{ fontSize: '11px', color: colors.textSecondary, display: 'block', marginBottom: '5px' }}>Nota interna (opcional)</label>
              <textarea id="new-order-warehouse-note" rows={2} maxLength={1000} style={{ ...inp, resize: 'vertical' }}
                value={warehouseNote} onChange={e => setWarehouseNote(e.target.value)} />
            </div>
          </>) : <>
          <div>
            <label style={{ fontSize: '11px', color: colors.textSecondary, display: 'block', marginBottom: '5px' }}>Dirección</label>
            <ClientAddressFields phone={form.phone} address={form.address} city={form.city}
              details={form} onDetailsChange={value => setForm(f => ({ ...f, ...addressDetails(value) }))}
              onAddressChange={value => setField('address', value)} onCityChange={value => setField('city', value)} colors={colors} />
          </div>

          <div>
            <label style={{ fontSize: '11px', color: colors.textSecondary, display: 'block', marginBottom: '5px' }}>Estado inicial</label>
            <select style={{ ...inp, cursor: 'pointer' }} value={form.status} onChange={e => setField('status', e.target.value)}>
              <option value="nuevo">Nuevo</option>
              <option value="por_despachar">Por despachar</option>
              <option value="paid">Pagado</option>
            </select>
          </div>
          </>}

          {/* Productos */}
          <div>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '8px' }}>
              <label style={{ fontSize: '11px', color: colors.textSecondary }}>Productos *</label>
              <button onClick={addItem} disabled={Boolean(repeatLabel && productsLoading && !items.length)} style={{ display: 'flex', alignItems: 'center', gap: '4px', background: 'none', border: `1px solid ${colors.border}`, borderRadius: '6px', padding: '3px 8px', color: colors.textSecondary, cursor: 'pointer', fontSize: '11px' }}>
                <Plus size={11} /> Agregar
              </button>
            </div>
            {repeatLabel && productsLoading && !items.length && (
              <p role="status" style={{ fontSize: 12, color: colors.textSecondary }}>Buscando los productos en el catálogo…</p>
            )}
            {repeatLabel && items.some(item => !item.productId && item.price === '') && (
              <p role="status" style={{ fontSize: 12, color: colors.warning }}>
                Revisa los productos sin precio. Selecciona una opción del catálogo o ingresa el precio manualmente.
              </p>
            )}

            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {items.map((item, idx) => (
                <div key={idx} style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                  {/* Selector de producto */}
                  <div style={{ flex: 2, minWidth: 0 }}>
                    {productsLoading ? (
                      <div style={{ ...inp, color: colors.textSecondary, fontSize: '12px' }}>Cargando productos del cliente…</div>
                    ) : products.length > 0 ? (
                      <select style={{ ...inp, width: '100%' }}
                        aria-label={`Producto de la línea ${idx + 1}`} value={item.productId}
                        onChange={e => selectProduct(idx, e.target.value)}>
                        <option value="">— Seleccionar o escribir —</option>
                        {products.map(p => (
                          <option key={p.id} value={String(p.id)}>{p.title} · ${Number(p.promotion_price ?? p.price).toLocaleString('es-CL')}{p.promotion_price != null ? ' · Precio promocional' : p.special_price ? ' · Precio especial' : ''}</option>
                        ))}
                      </select>
                    ) : null}
                    <input style={{ ...inp, marginTop: products.length > 0 ? '4px' : '0' }}
                      value={item.name}
                      onChange={e => updateItem(idx, { name: e.target.value, productId: '' })}
                      placeholder="Nombre del producto" />
                  </div>
                  {/* Cantidad */}
                  <input style={{ ...inp, width: '56px', textAlign: 'center', flexShrink: 0 }}
                    type="number" min="1" aria-label={`Cantidad de la línea ${idx + 1}`} value={item.quantity}
                    onChange={e => updateItem(idx, { quantity: e.target.value })} />
                  {/* Precio */}
                  <input style={{ ...inp, width: '90px', flexShrink: 0 }}
                    type="number" min="0" aria-label={`Precio unitario de la línea ${idx + 1}`} value={item.productId && !item.unitPriceEdited ? (products.find(p => String(p.id) === item.productId)?.promotion_price ?? products.find(p => String(p.id) === item.productId)?.price ?? item.price) : item.price}
                    onChange={e => updateItem(idx, { price: e.target.value, unitPriceEdited: true })}
                    placeholder="Precio" />
                  {items.length > 1 && (
                    <button aria-label={`Quitar producto de la línea ${idx + 1}`} onClick={() => removeItem(idx)} style={{ background: 'none', border: 'none', color: colors.red, cursor: 'pointer', padding: '4px', flexShrink: 0 }}>
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>

          {items.some(item => item.name.trim()) && !ready && <span style={{ color: colors.textSecondary, fontSize: 12 }}>Completa el nombre, la cantidad y el precio de cada producto para calcular el total.</span>}
          <ManualOrderPricing colors={colors} pricing={pricing} items={pricingItems} onLineChange={updateItem} allowDeliveryFee={!warehouseSale} />
          {/* Total */}
          <div style={{ textAlign: 'right', fontSize: '15px', fontWeight: 700, color: colors.green }}>
            Total: {pricing.quote ? '$' + pricing.quote.total.toLocaleString('es-CL') : '—'}
          </div>

          {error && <div style={{ padding: '8px 12px', backgroundColor: `${colors.red}22`, borderRadius: '8px', color: colors.red, fontSize: '13px' }}>{error}</div>}
        </div>

        {/* Footer */}
        <div style={{ padding: '14px 20px', borderTop: `1px solid ${colors.border}`, display: 'flex', gap: '10px', justifyContent: 'flex-end' }}>
          <button onClick={onClose} disabled={saving} style={{ padding: '8px 18px', borderRadius: '8px', border: `1px solid ${colors.border}`, background: 'none', color: colors.textSecondary, cursor: 'pointer', fontSize: '13px' }}>
            Cancelar
          </button>
          <button onClick={handleSave} disabled={saving || billing.loading || !pricing.quote || (warehouseSale
            && (!warehousePhoneValid || !paymentMethod || !receiverValid))}
            style={{ padding: '8px 20px', borderRadius: '8px', border: 'none', backgroundColor: colors.green, color: 'white', fontWeight: 700, fontSize: '13px', cursor: saving ? 'not-allowed' : 'pointer', opacity: saving ? 0.7 : 1 }}>
            {saving ? 'Guardando...' : warehouseSale ? 'Registrar venta en bodega' : 'Crear pedido'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Helpers ──────────────────────────────────────────────────────
function EmptyMsg({ icon, text, sub, color }) {
  const { colors } = useTheme();
  return (
    <div style={{ textAlign: 'center', padding: '60px', color: color || colors.textSecondary }}>
      <div style={{ marginBottom: '12px', opacity: 0.3 }}>{icon}</div>
      <div style={{ fontSize: '15px', fontWeight: 500 }}>{text}</div>
      {sub && <div style={{ fontSize: '13px', marginTop: '6px', opacity: 0.6 }}>{sub}</div>}
    </div>
  );
}

function Toast({ toast }) {
  const { colors } = useTheme();
  return (
    <div style={{
      position: 'fixed', bottom: '24px', right: '24px', zIndex: 1000,
      backgroundColor: toast.type === 'error' ? '#2d1a1a' : colors.bgAccent,
      border: `1px solid ${toast.type === 'error' ? '#5c2626' : colors.green}`,
      color: toast.type === 'error' ? colors.red : colors.green,
      padding: '12px 18px', borderRadius: '10px', fontSize: '13px', fontWeight: 500,
      boxShadow: '0 4px 12px rgba(0,0,0,0.4)',
    }}>
      {toast.msg}
    </div>
  );
}
