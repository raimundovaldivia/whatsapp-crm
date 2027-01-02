import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Building2, CalendarClock, CheckCircle2, ChevronDown, CircleDollarSign, RefreshCw, Search, UserRound, WalletCards, X, ZoomIn, ZoomOut } from 'lucide-react';
import { api, paymentProofsAPI } from '../utils/api.js';
import { authSession } from '../utils/browser-session.js';
import { fetchPaymentProofImage } from '../utils/payment-proof-image.js';
import { useTheme } from '../theme.js';
import './PaymentAccountsPanel.css';
import OrderPaymentDialog from './OrderPaymentDialog.jsx';
import CreditRefundDialog from './CreditRefundDialog.jsx';
import { CreditRefundReceipt, CreditRefundTable } from './CreditRefundHistory.jsx';
import PaymentProofPdf from './PaymentProofPdf.jsx';
import { collectionOrders, groupByDeliveryRoute, matchesCollectionSearch, orderPaymentEditPayload, saveCollectionPayment } from '../utils/account-collection.mjs';

const CLP = value => `$${Math.round(Number(value) || 0).toLocaleString('es-CL')}`;
const todayMonth = () => new Date().toLocaleDateString('en-CA', { year:'numeric', month:'2-digit', timeZone:'America/Santiago' }).slice(0, 7);
const monthLabel = new Intl.DateTimeFormat('es-CL', { month: 'long', timeZone: 'UTC' });
const fmtDate = value => value ? new Date(value).toLocaleDateString('es-CL', { day:'2-digit', month:'short', year:'numeric', timeZone:'America/Santiago' }) : '—';
const paymentHistoryTime = new Intl.DateTimeFormat('es-CL', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/Santiago',
});
const historyActions = { marked: 'Marcado como pagado', verified: 'Pago verificado con comprobante', reset: 'Pago restablecido' };
const historyMethods = { efectivo: 'Efectivo', transferencia: 'Transferencia', mixto: 'Mixto', otro: 'Otro', tarjeta: 'Tarjeta', tarjeta_debito: 'Tarjeta de débito', tarjeta_credito: 'Tarjeta de crédito' };
const orderKey = order => `${order.source}:${order.id}`;
const isCashOrder = order => order.payment_method === 'efectivo';
const isOtherOrder = order => ['otro', 'tarjeta', 'tarjeta_debito', 'tarjeta_credito'].includes(order.payment_method);
const reminderCount = order => Number(order.charge_request_count) || 0;
const voucherStatusLabels = { pending:'Pendiente', pre_verified:'Por revisar', verified:'Verificado', rejected:'Rechazado' };
const collectionLabels = { in_collection: 'En cobranza', proof_under_review: 'Comprobante en revisión' };
const reminderStages = ['Pedir el comprobante', 'Preguntar si vio el mensaje anterior', 'Volver a pedir el comprobante por favor'];
const dailyCollectionErrors = {
  AI_NOTICE_INVALID: 'La IA no produjo un aviso válido',
  EVOLUTION_UNAVAILABLE: 'Canal de WhatsApp no disponible',
  ia_no_disponible: 'Redacción con IA no disponible',
};
const MAX_REMINDER_ORDERS = 100;
const reminderReasons = {
  no_por_cobrar: 'El pedido ya no está habilitado para cobro.',
  voucher_por_revisar: 'El cliente tiene un comprobante por revisar.',
  envio_en_curso: 'Ya se está procesando un aviso para este cliente.',
  envio_pendiente: 'Ya hay un recordatorio pendiente.',
  envio_sin_verificar: 'El envío anterior requiere revisión.',
  cobrado_recien: 'Ya se envió un recordatorio en las últimas seis horas.',
  sin_telefono: 'El cliente no tiene un teléfono registrado.',
  NO_PHONE: 'El teléfono del cliente no es válido.',
  AI_NOTICE_INVALID: 'La IA no produjo un mensaje válido.',
  EVOLUTION_UNAVAILABLE: 'El canal Evolution no está disponible.',
  ia_no_disponible: 'El envío de avisos con IA no está habilitado para esta tienda.',
};

function compareDates(left, right, direction) {
  const a = Date.parse(left);
  const b = Date.parse(right);
  if (Number.isNaN(a)) return Number.isNaN(b) ? 0 : 1;
  if (Number.isNaN(b)) return -1;
  return (a - b) * direction;
}

function paymentStatus(order) {
  const status = String(order.status || '').toLowerCase();
  if (status === 'paid' || (order.source === 'bot' && status === 'payment_received')) return 'paid';
  if (['cancelled', 'cancelado', 'voided', 'refunded'].includes(status)) return 'closed';
  // El saldo conciliado puede ser cero antes de que el pedido figure pagado.
  return 'pending';
}

function hasPendingTransfer(order) {
  return !isCashOrder(order) && paymentStatus(order) === 'pending'
    && Number(order.balance) > 0 && Number(order.transfer_amount) > 0;
}

function canSendReminder(order) {
  // Durante un despliegue, la API anterior todavía no comprueba los vouchers de todo el cliente.
  return hasPendingTransfer(order) && Object.hasOwn(order, 'customer_reviewable_proof_id')
    && !order.evidence?.bank_movement_id && !order.customer_reviewable_proof_id
    && !['verified', 'pending', 'pre_verified'].includes(order.evidence?.voucher_status);
}

function voucherPhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  return /^9\d{8}$/.test(digits) ? `56${digits}` : digits;
}

function voucherRequestDraft(order, name, accounts) {
  if (!order.label || !hasPendingTransfer(order)) return '';

  const recipient = voucherPhone(order.customer_phone);
  const key = orderKey(order);
  const account = recipient && accounts.find(customer => customer.orders.some(item => orderKey(item) === key));
  const pending = new Map([[key, order]]);
  for (const item of account?.orders || []) {
    if (item.label && hasPendingTransfer(item) && voucherPhone(item.customer_phone) === recipient) {
      pending.set(orderKey(item), item);
    }
  }

  const customerName = name?.trim();
  const greeting = customerName ? `Hola, ${customerName}.` : 'Hola.';
  const request = 'Si ya hiciste la transferencia, ¿nos puedes enviar el comprobante por este chat para verificar el pago? ¡Gracias!';
  if (pending.size === 1) {
    return `${greeting} Tenemos un saldo pendiente de ${CLP(order.balance)} por el pedido ${order.label}. ${request}`;
  }

  const orders = [...pending.values()].sort((a, b) => compareDates(a.charge_date, b.charge_date, 1));
  const total = orders.reduce((sum, item) => sum + Number(item.balance), 0);
  const details = orders.map(item => `• ${item.label} — ${CLP(item.balance)}`).join('\n');
  return `${greeting} Estos son tus pedidos con saldo pendiente por transferencia:\n\n${details}\n\nTotal pendiente: ${CLP(total)}.\n\n${request}`;
}

function paymentDescription(order) {
  if (isOtherOrder(order)) return `${CLP(order.balance)} con medio de pago «${historyMethods[order.payment_method]}»`;
  if (order.installments?.length) return `el saldo de ${CLP(order.balance)} por transferencia`;
  if (order.payment_method === 'mixto') {
    return `${CLP(order.cash_amount)} en efectivo y ${CLP(order.transfer_amount)} por transferencia`;
  }
  return `${CLP(order.amount)} ${order.payment_method === 'efectivo' ? 'en efectivo' : 'por transferencia'}`;
}

function evidenceLabel(order) {
  const evidence = order?.evidence;
  if (isOtherOrder(order)) return order.paid
    ? { text:`${historyMethods[order.payment_method]} · Pago registrado`, color:'#22c55e' }
    : { text:`${historyMethods[order.payment_method]} · Pago pendiente`, color:'#f59e0b' };
  if (isCashOrder(order)) return order.cash_amount > 0
    ? { text:'Efectivo registrado', color:'#22c55e' }
    : { text:'Efectivo pendiente', color:'#f59e0b' };
  if (order?.payment_method === 'mixto' && !order.paid && !evidence?.bank_movement_id && evidence?.voucher_status !== 'verified') {
    return { text:'Mixto · transferencia pendiente', color:'#f59e0b' };
  }
  if (evidence?.bank_movement_id && evidence?.voucher_id) return { text:'Voucher + cartola', color:'#22c55e' };
  if (evidence?.bank_movement_id) return { text:'Verificado en cartola', color:'#38bdf8' };
  if (evidence?.voucher_status === 'installment') return { text:'Abono verificado', color:'#22c55e' };
  if (evidence?.voucher_status === 'verified') return { text:'Voucher verificado', color:'#22c55e' };
  if (evidence?.voucher_status === 'pre_verified') return { text:'Voucher por revisar', color:'#60a5fa' };
  if (evidence?.voucher_status === 'pending') return { text:'Voucher pendiente', color:'#f59e0b' };
  if (order?.customer_reviewable_proof_id) return { text:'Cliente con comprobante por revisar', color:'#f59e0b' };
  return { text:'Sin respaldo de pago', color:'#94a3b8' };
}

const todayChile = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Santiago' });

export default function PaymentAccountsPanel({ onOpenConversation, refreshKey } = {}) {
  const { colors, isDark } = useTheme();
  const [month, setMonth] = useState(todayMonth());
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [savingPayment, setSavingPayment] = useState(null);
  const [selectedKeys, setSelectedKeys] = useState(() => new Set());
  const [paymentNotice, setPaymentNotice] = useState('');
  const batchDialogRef = useRef(null);
  const paymentRequestRef = useRef(false);
  const accountsRequestRef = useRef(0);
  const loadedMonthRef = useRef(null);
  const [onlyDebtors, setOnlyDebtors] = useState(false);
  const [statusFilter, setStatusFilter] = useState('all');
  const [methodFilter, setMethodFilter] = useState('all');
  const [clientTypeFilter, setClientTypeFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [view, setView] = useState('accounts');
  const [onlyMyPayments, setOnlyMyPayments] = useState(true);
  const [historyQuery, setHistoryQuery] = useState('');
  const viewingHistory = view === 'payment-history';
  const viewingRefunds = view === 'refunds';
  const viewingMovements = viewingHistory || viewingRefunds;
  const [refundCredit, setRefundCredit] = useState(null);
  const [refundQuery, setRefundQuery] = useState('');
  const [orderSort, setOrderSort] = useState('newest');
  const [chargeFrom, setChargeFrom] = useState('');
  const [chargeTo, setChargeTo] = useState('');
  const [deliveryFrom, setDeliveryFrom] = useState('');
  const [deliveryTo, setDeliveryTo] = useState('');
  const byDelivery = view === 'routes';
  const [from, setFrom] = byDelivery ? [deliveryFrom, setDeliveryFrom] : [chargeFrom, setChargeFrom];
  const [to, setTo] = byDelivery ? [deliveryTo, setDeliveryTo] : [chargeTo, setChargeTo];
  const [voucher, setVoucher] = useState(null);
  const [voucherImageUrl, setVoucherImageUrl] = useState(null);
  const [voucherZoom, setVoucherZoom] = useState(100);
  const voucherZoomDialogRef = useRef(null);
  const voucherZoomViewportRef = useRef(null);
  const [voucherLoading, setVoucherLoading] = useState(false);
  const [voucherError, setVoucherError] = useState('');
  const voucherRequestRef = useRef(0);
  const voucherSaveRef = useRef(false);
  const [voucherAmount, setVoucherAmount] = useState('');
  const [voucherReference, setVoucherReference] = useState('');
  const [voucherSaveError, setVoucherSaveError] = useState('');
  const [voucherNotice, setVoucherNotice] = useState('');
  const [voucherHistoryOpen, setVoucherHistoryOpen] = useState(false);
  const [voucherHistoryFilter, setVoucherHistoryFilter] = useState('all');
  const voucherHistoryOrderId = Number(voucher?.orderId || voucher?.proof?.order_id) || null;
  const voucherHistory = (voucher?.proof?.history || []).filter(item => {
    switch (voucherHistoryFilter) {
      case 'order': return (item.order_ids || [item.order_id]).includes(voucherHistoryOrderId);
      case 'available': return item.order_id == null && item.can_link;
      case 'linked': return item.order_id != null;
      case 'unlinked': return item.order_id == null;
      default: return true;
    }
  });
  const voucherOrder = voucher?.proof?.orders?.find(order => order.id === voucher.selectedOrderId);
  const selectedOrderIds = voucher?.selectedOrderIds;
  const linkedOrderIds = voucher?.proof?.order_ids || (voucher?.proof?.order_id ? [voucher.proof.order_id] : []);
  const selectedVoucherOrders = selectedOrderIds
    ? voucher.proof.orders.filter(order => selectedOrderIds.includes(order.id))
    : voucherOrder ? [voucherOrder] : [];
  const selectedBalance = selectedVoucherOrders.reduce((total, order) => total + order.balance, 0);
  const sameVoucherLinks = selectedVoucherOrders.length === linkedOrderIds.length
    && selectedVoucherOrders.every(order => linkedOrderIds.includes(order.id));
  const coveringMultiple = selectedVoucherOrders.length > 1;
  const invalidVoucherGroup = coveringMultiple && selectedVoucherOrders.some(order => order.balance <= 0);
  const canVerifyVoucher = voucher?.proof?.can_link && selectedVoucherOrders.length > 0 && sameVoucherLinks && !invalidVoucherGroup;
  const voucherOrderLabel = order =>
    `${order.label} · ${fmtDate(order.charge_date)} · ${CLP(order.amount)} · ${order.paid ? 'Pagado' : `Saldo ${CLP(order.balance)}`}`;
  const [sendingReminders, setSendingReminders] = useState(false);
  const [reminderResults, setReminderResults] = useState(null);
  const reminderDialogRef = useRef(null);
  const installmentDialogRef = useRef(null);
  const [paymentEdit, setPaymentEdit] = useState(null);
  const [recordCash, setRecordCash] = useState(false);
  const [installment, setInstallment] = useState(null);
  const [installmentReceivers, setInstallmentReceivers] = useState([]);
  const [loadingReceivers, setLoadingReceivers] = useState(false);
  const receiverRequestRef = useRef(0);
  const [installmentError, setInstallmentError] = useState('');
  const busy = savingPayment !== null || sendingReminders;

  const closeVoucher = useCallback(() => {
    if (voucherSaveRef.current) return;
    voucherRequestRef.current += 1;
    setVoucher(null);
    setVoucherImageUrl(null);
    setVoucherLoading(false);
    setVoucherError('');
    setVoucherHistoryOpen(false);
    setVoucherHistoryFilter('all');
  }, []);

  const openVoucher = useCallback(async details => {
    if (voucherSaveRef.current) return;
    const { id } = details;
    const requestId = ++voucherRequestRef.current;
    setVoucher(details);
    setVoucherAmount('');
    setVoucherReference('');
    setVoucherSaveError('');
    setVoucherNotice('');
    setVoucherImageUrl(null);
    setVoucherError('');
    setVoucherLoading(true);
    try {
      const [blob, verification] = await Promise.all([
        fetchPaymentProofImage(id),
        api.get(`/payment-proofs/${id}/account-verification`).then(({ data }) => ({ proof: data.proof }))
          .catch(err => err.response?.status === 403 ? {} : { error: 'No se pudieron cargar los pedidos del comprobante.' }),
      ]);
      const { proof, error } = verification;
      const url = URL.createObjectURL(blob);
      if (requestId !== voucherRequestRef.current) {
        URL.revokeObjectURL(url);
        return;
      }
      setVoucherAmount(proof?.extracted_amount || '');
      setVoucherReference(proof?.extracted_reference || '');
      const preferredOrderId = Number(details.orderId);
      const selectedOrderId = proof?.orders?.some(order => order.id === preferredOrderId)
        ? preferredOrderId : proof?.order_id ?? null;
      setVoucher({ ...details, proof, selectedOrderId, detailsError: error, isPdf: blob.type === 'application/pdf',
        selectedOrderIds: proof?.order_ids?.length > 1 ? proof.order_ids : null });
      setVoucherImageUrl(url);
    } catch (err) {
      if (requestId === voucherRequestRef.current) {
        setVoucherError(err.message || 'No se pudo cargar el comprobante');
      }
    } finally {
      if (requestId === voucherRequestRef.current) setVoucherLoading(false);
    }
  }, []);

  useEffect(() => () => {
    if (voucherImageUrl) URL.revokeObjectURL(voucherImageUrl);
  }, [voucherImageUrl]);

  useEffect(() => {
    if (!voucher) return undefined;
    const closeOnEscape = event => {
      if (event.key === 'Escape' && !voucherZoomDialogRef.current?.open) closeVoucher();
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [voucher, closeVoucher]);

  const load = useCallback(async ({ preserveList = false } = {}) => {
    const requestId = ++accountsRequestRef.current;
    if (!preserveList) setLoading(true);
    setError('');
    try {
      const accounts = await paymentProofsAPI.getAccounts(month);
      if (requestId !== accountsRequestRef.current) return;
      loadedMonthRef.current = month;
      setData(previous => {
        if (!preserveList || !previous) return accounts;

        // El saldo puede cambiar el orden del servidor mientras el chat está abierto.
        const remaining = new Map(accounts.accounts.map(account => [account.key, account]));
        const ordered = [];
        for (const { key } of previous.accounts) {
          if (!remaining.has(key)) continue;
          ordered.push(remaining.get(key));
          remaining.delete(key);
        }
        return { ...accounts, accounts: ordered.concat([...remaining.values()]) };
      });
      return accounts;
    } catch (err) {
      if (requestId === accountsRequestRef.current) {
        if (!preserveList) {
          loadedMonthRef.current = null;
          setData(null);
        }
        setError(err.response?.data?.error || err.message);
      }
    } finally {
      if (requestId === accountsRequestRef.current) setLoading(false);
    }
  }, [month]);
  useEffect(() => {
    load({ preserveList: loadedMonthRef.current === month });
  }, [load, month, refreshKey]);

  useEffect(() => {
    const refreshOnFocus = () => {
      if (!paymentRequestRef.current && loadedMonthRef.current === month) void load({ preserveList: true });
    };
    window.addEventListener('focus', refreshOnFocus);
    return () => window.removeEventListener('focus', refreshOnFocus);
  }, [load, month]);

  const refreshPayment = async (order, sessionToken) => {
    if (!authSession.isCurrent(sessionToken)) return null;
    const data = await load({ preserveList: true });
    if (!authSession.isCurrent(sessionToken)) return null;
    return data?.accounts.flatMap(account => account.orders).find(current => orderKey(current) === orderKey(order));
  };

  const saveVoucher = async action => {
    if (paymentRequestRef.current || loading || sendingReminders || voucherLoading || !voucherImageUrl
      || !selectedVoucherOrders.length || invalidVoucherGroup || !voucher.proof.can_link
      || (action === 'verify' && !canVerifyVoucher)) return;
    const { id, proof: currentProof } = voucher;
    const order = selectedVoucherOrders[0];
    const orderLabels = selectedVoucherOrders.map(item => item.label).join(', ');
    const useOrderIds = coveringMultiple || linkedOrderIds.length > 1;
    const sessionToken = authSession.token;
    voucherSaveRef.current = true;
    paymentRequestRef.current = true;
    setSavingPayment(new Set(selectedVoucherOrders.map(item => orderKey({ ...item, source: 'bot' }))));
    setVoucherSaveError('');
    setVoucherNotice('');
    setPaymentNotice('');
    let verified = false;
    try {
      const { data: { proof } } = await api.patch(`/payment-proofs/${id}/account-verification`, {
        action,
        ...(useOrderIds ? { orderIds: selectedVoucherOrders.map(item => item.id), expectedOrderIds: linkedOrderIds }
          : { orderId: order.id, expectedOrderId: currentProof.order_id }),
        ...(action === 'verify' && {
          amount: Number(voucherAmount), reference: voucherReference.trim(), expectedBalance: selectedBalance,
        }),
      });
      if (authSession.isCurrent(sessionToken)) {
        if (action === 'link') {
          setVoucher(previous => ({ ...previous, proof: {
            ...previous.proof, ...proof, order_ids: proof.order_ids || [proof.order_id],
            history: previous.proof.history?.map(item => item.id === Number(id) ? { ...item, ...proof, order_ids: proof.order_ids || [proof.order_id] } : item),
          } }));
          setVoucherNotice(`Comprobante vinculado a ${orderLabels}.`);
          setPaymentNotice(`Comprobante vinculado a ${orderLabels}.`);
          await load({ preserveList:true });
          return;
        }
        const notice = proof.verification_method === 'chat_installment'
          ? `Abono verificado en el pedido ${order.label}.`
          : `Comprobante verificado en ${orderLabels}.`;
        setPaymentNotice(proof.credit_amount > 0 ? `${notice} Saldo a favor de ${CLP(proof.credit_amount)}.` : notice);
        await load({ preserveList:true });
        verified = true;
      }
    } catch (err) {
      setVoucherSaveError(err.response?.data?.error || (action === 'link'
        ? 'No se pudo guardar el vínculo.' : 'No se pudo verificar el comprobante.'));
    } finally {
      voucherSaveRef.current = false;
      paymentRequestRef.current = false;
      setSavingPayment(null);
      if (verified) closeVoucher();
    }
  };

  const markPaid = async selected => {
    if (paymentRequestRef.current || loading || selected.length === 0) return;
    const keys = new Set(selected.map(orderKey));
    const sessionToken = authSession.token;

    paymentRequestRef.current = true;
    setSavingPayment(keys);
    setPaymentNotice('');
    setError('');
    const completed = new Set();
    const failures = [];
    let alreadyPaid = 0;
    try {
      // Cada pago se guarda por separado para conservar los éxitos si falla otro pedido.
      for (const order of selected) {
        if (!authSession.isCurrent(sessionToken)) {
          failures.push('La sesión cambió. Se detuvo el registro de pedidos pendientes.');
          break;
        }
        const method = order.payment_method;
        try {
          const { data: result } = await api.patch('/orders/history-payment', {
            source: order.source,
            id: order.id,
            paymentMethod: method,
            ...(method === 'mixto' && {
              paymentCashAmount: order.cash_amount,
              paymentTransferAmount: order.transfer_amount,
            }),
          });
          completed.add(orderKey(order));
          if (result.alreadyPaid) alreadyPaid += 1;
        } catch (err) {
          failures.push(`${order.label}: ${err.response?.data?.error || err.message || 'No se pudo registrar el pago.'}`);
        }
      }
      setSelectedKeys(previous => {
        const remaining = new Set(previous);
        for (const key of completed) remaining.delete(key);
        return remaining;
      });
      if (completed.size) {
        if (selected.length === 1) {
          setPaymentNotice(alreadyPaid ? `El pedido ${selected[0].label} ya estaba pagado.` : `Pago registrado en el pedido ${selected[0].label}.`);
        } else {
          const recorded = completed.size - alreadyPaid;
          setPaymentNotice(`${recorded === 1 ? '1 pago registrado.' : `${recorded} pagos registrados.`}${alreadyPaid ? ` Ya figuraban como pagados: ${alreadyPaid}.` : ''}`);
        }
      }
      if (authSession.isCurrent(sessionToken)) await load();
      if (failures.length) {
        setError(previous => [previous, ...failures].filter(Boolean).join('\n'));
      }
    } finally {
      paymentRequestRef.current = false;
      setSavingPayment(null);
    }
  };

  const savePaymentEdit = async changes => {
    if (paymentRequestRef.current || loading) return;
    const order = paymentEdit;
    const sessionToken = authSession.token;
    paymentRequestRef.current = true;
    setSavingPayment(new Set([orderKey(order)]));
    setPaymentNotice('');
    setError('');
    try {
      const saved = await saveCollectionPayment({
        order,
        canSave: current => Boolean(current.editable_payment_version),
        refresh: () => refreshPayment(order, sessionToken),
        save: current => api.patch('/orders/history-payment-method', orderPaymentEditPayload(current, changes)),
      });
      if (!authSession.isCurrent(sessionToken) || !saved) return;
      setPaymentNotice(`Pago de ${order.label} actualizado.`);
      await load({ preserveList: true });
    } finally {
      paymentRequestRef.current = false;
      setSavingPayment(null);
    }
  };

  const resetPayment = async order => {
    if (paymentRequestRef.current || loading) return;
    const effect = order.cash_reset_version
      ? `Se quitarán ${CLP(order.cash_amount)} del efectivo registrado y el saldo quedará pendiente.`
      : 'Se quitará la marcación manual del pedido.';
    if (!window.confirm(`¿Restablecer el pago de ${order.label}? ${effect}`)) return;
    const sessionToken = authSession.token;
    paymentRequestRef.current = true;
    setSavingPayment(new Set([orderKey(order)]));
    setPaymentNotice('');
    setError('');
    try {
      const sourcePath = order.source === 'shopify' ? 'shopify/' : '';
      const saved = await saveCollectionPayment({
        order,
        canSave: current => Boolean(current.can_reset_payment),
        refresh: () => refreshPayment(order, sessionToken),
        save: current => api.patch(`/orders/${sourcePath}${encodeURIComponent(current.id)}/unmark-paid`, {
          paymentMark: current.payment_mark,
          ...(current.cash_reset_version && { cashPaymentVersion: current.cash_reset_version }),
        }),
      });
      if (!authSession.isCurrent(sessionToken) || !saved) return;
      setPaymentNotice(`Se restableció el pago de ${order.label}.`);
      await load({ preserveList: true });
    } catch (err) {
      if (authSession.isCurrent(sessionToken)) {
        setError(err.response?.data?.error || 'No se pudo restablecer el pago. Actualiza Cobranza para comprobar su estado.');
      }
    } finally {
      paymentRequestRef.current = false;
      setSavingPayment(null);
    }
  };

  const sendReminders = async selection => {
    if (paymentRequestRef.current || loading || !selection.length || selection.length > MAX_REMINDER_ORDERS) return;
    const sessionToken = authSession.token;
    const labels = new Map(selection.map(order => [orderKey(order), order.label]));
    paymentRequestRef.current = true;
    setSendingReminders(true);
    setReminderResults(null);
    setPaymentNotice('');
    setError('');
    try {
      const { data: result } = await api.post('/orders/send-charge', {
        orders: selection.map(({ source, id }) => ({ source, id })),
        aiOnly: true,
      }, { timeout: 300000 });
      if (!authSession.isCurrent(sessionToken)) return;
      const completed = new Set(result.results.filter(item => item.ok).flatMap(item => (item.orders || [item]).map(orderKey)));
      setSelectedKeys(previous => new Set([...previous].filter(key => !completed.has(key))));
      setReminderResults({ ...result, failures: result.results.filter(item => !item.ok).map(item => ({
        label: item.label || labels.get(orderKey(item)),
        reason: reminderReasons[item.reason] || 'No se pudo preparar el recordatorio. Revisa el historial del cliente.',
      })) });
    } catch (error) {
      if (authSession.isCurrent(sessionToken)) {
        setError(error.response?.data?.error || 'No se pudo confirmar el resultado del lote. Revisa los chats antes de volver a enviarlo.');
      }
    } finally {
      paymentRequestRef.current = false;
      setSendingReminders(false);
    }
  };

  const orderCheckbox = order => {
    if (paymentStatus(order) !== 'pending' || isCashOrder(order)) return null;
    const key = orderKey(order);
    return <input
      className="payment-accounts__checkbox"
      type="checkbox"
      aria-label={`Seleccionar pedido ${order.label}`}
      checked={selectedKeys.has(key)}
      disabled={busy}
      onChange={event => {
        const checked = event.target.checked;
        setSelectedKeys(previous => {
          const next = new Set(previous);
          if (checked) next.add(key);
          else next.delete(key);
          return next;
        });
      }}
    />;
  };

  const filteredAccounts = useMemo(() => {
    const source = (data?.accounts || []).filter(account =>
      clientTypeFilter === 'all' || (account.client_type === 'empresa' ? 'empresa' : 'personal') === clientTypeFilter
    );
    if (statusFilter === 'all' && methodFilter === 'all') return source;
    return source
      .map(account => ({
        ...account,
        orders: account.orders.filter(order => {
          if (statusFilter !== 'all' && paymentStatus(order) !== statusFilter) return false;
          if (methodFilter === 'all') return true;
          const hasTransfer = order.payment_method === 'transferencia'
            || (order.payment_method === 'mixto' && Number(order.transfer_amount) > 0);
          if (methodFilter === 'with' || methodFilter === 'without') return hasTransfer === (methodFilter === 'with');
          return order.payment_method === methodFilter;
        }),
      }))
      .filter(account => account.orders.length > 0);
  }, [data, statusFilter, methodFilter, clientTypeFilter]);
  const accounts = useMemo(() => filteredAccounts.flatMap(account => {
    if (onlyDebtors && Number(account.closing_balance) <= 0) return [];
    if (matchesCollectionSearch(query, { name: account.customer_name, phone: account.customer_phone })) return [account];
    const orders = account.orders.filter(order => matchesCollectionSearch(query, { label: order.label, phone: order.customer_phone }));
    const credits = (account.credits || []).filter(credit => matchesCollectionSearch(query, { label: credit.order_label }));
    return orders.length ? [{ ...account, orders }] : credits.length ? [{ ...account, orders, credits }] : [];
  }), [filteredAccounts, onlyDebtors, query]);

  const orders = useMemo(() => collectionOrders(filteredAccounts, month, { query, onlyDebtors, from, to, byDelivery }), [filteredAccounts, month, query, onlyDebtors, from, to, byDelivery]);
  const selectedOrders = useMemo(() => {
    if (!selectedKeys.size) return [];
    const source = view === 'accounts' ? accounts.flatMap(account => account.orders) : orders;
    const selected = new Map();
    for (const order of source) {
      const key = orderKey(order);
      if (selectedKeys.has(key) && !isCashOrder(order) && paymentStatus(order) === 'pending') selected.set(key, order);
    }
    return [...selected.values()];
  }, [view, accounts, orders, selectedKeys]);
  const selectionTotal = selectedOrders.reduce((total, order) => total + Number(order.amount), 0);
  const visibleOrders = view === 'accounts' ? accounts.flatMap(account => account.orders) : orders;
  const chargeableOrders = visibleOrders.filter(canSendReminder);
  const reminders = chargeableOrders.filter(order => selectedKeys.has(orderKey(order)));
  const reminderTotal = reminders.reduce((total, order) => total + Number(order.balance), 0);
  const dateDirection = orderSort === 'oldest' ? 1 : -1;
  const compareCharges = (a, b) => compareDates(a.charge_date, b.charge_date, dateDirection);
  const hasPendingPayment = order => paymentStatus(order) === 'pending' && Number(order.balance) > 0;
  const compareOrders = (a, b) => {
    if (orderSort === 'pending') {
      const pendingOrder = Number(hasPendingPayment(b)) - Number(hasPendingPayment(a));
      if (pendingOrder) return pendingOrder;
    }
    return compareCharges(a, b);
  };
  const displayedAccounts = view === 'accounts' ? accounts.map(account => ({
    ...account,
    orders: [...account.orders].sort(compareOrders),
  })).sort((a, b) => {
    if (!a.orders.length) return b.orders.length ? 1 : 0;
    if (!b.orders.length) return -1;
    return compareOrders(a.orders[0], b.orders[0]);
  }) : [];
  const displayedOrders = view === 'accounts' ? [] : [...orders].sort(compareOrders);
  const groups = byDelivery ? groupByDeliveryRoute(displayedOrders) : view === 'dates' ? Object.entries(displayedOrders.reduce((result, order) => {
    (result[order.date] ||= []).push(order); return result;
  }, {})).map(([day, rows]) => ({ key: day, day, rows })) : [{ key: 'orders', rows: displayedOrders }];
  if (view === 'dates' || byDelivery) groups.sort((a, b) => {
    if (orderSort === 'pending') {
      const pendingGroup = Number(b.rows.some(hasPendingPayment)) - Number(a.rows.some(hasPendingPayment));
      if (pendingGroup) return pendingGroup;
    }
    return compareDates(a.day, b.day, dateDirection);
  });
  const views = [['accounts','Por cuentas'],['orders','Por pedidos'],['dates','Por fechas']];
  if (data?.delivery_routes_available) views.push(['routes','Por rutas']);
  if (data?.payment_history || viewingHistory) views.push(['payment-history', 'Historial de pagos']);
  if (data?.can_review_proofs || viewingRefunds) views.push(['refunds', 'Devoluciones']);
  const refundRows = useMemo(() => {
    if (!viewingRefunds) return [];
    return (data?.accounts || []).flatMap(account => (account.credits || []).flatMap(credit =>
      (credit.refunds || []).filter(refund =>
        refund.refunded_on.startsWith(month) && matchesCollectionSearch(refundQuery, {
          name: account.customer_name, phone: account.customer_phone, label: credit.order_label,
        })
      ).map(refund => ({ ...refund, customer_name: account.customer_name, order_label: credit.order_label }))
    )).sort((a, b) => b.refunded_on.localeCompare(a.refunded_on) || b.id.length - a.id.length || b.id.localeCompare(a.id));
  }, [data, month, refundQuery, viewingRefunds]);
  const historyRows = useMemo(() => {
    if (!viewingHistory) return [];
    const search = historyQuery.trim().toLowerCase();
    return (data?.payment_history || []).filter(entry =>
      (!onlyMyPayments || String(entry.actor_id) === String(data.payment_history_viewer)) &&
      (!search || [entry.order_label, entry.customer_name, entry.customer_phone, entry.actor_name]
        .some(value => String(value || '').toLowerCase().includes(search)))
    );
  }, [data, historyQuery, onlyMyPayments, viewingHistory]);
  const historyOrders = useMemo(() => new Map(viewingHistory
    ? (data?.accounts || []).flatMap(account => account.orders.map(order => [orderKey(order), order]))
    : []), [data, viewingHistory]);
  const selectChargeable = rows => setSelectedKeys(new Set(rows.slice(0, MAX_REMINDER_ORDERS).map(orderKey)));
  const inputStyle = { background: colors.bgPanel, color: colors.textPrimary, border: `1px solid ${colors.border}`, borderRadius: 8, padding: '7px 10px' };

  const voucherButtons = order => {
    if (isCashOrder(order) || isOtherOrder(order)) return null;
    const linkedId = order.evidence?.voucher_id;
    const count = order.evidence?.voucher_count ?? Number(Boolean(linkedId));
    const customerId = order.customer_reviewable_proof_id;
    const orderId = order.source === 'bot' ? order.id : null;
    const canAddVoucher = linkedId && orderId && data?.can_review_proofs;
    const style = { ...inputStyle, cursor:'pointer', whiteSpace:'nowrap' };
    const showVouchers = (id, filter, customerMatch = false) => {
      if (voucherSaveRef.current) return;
      setVoucherHistoryFilter(filter);
      setVoucherHistoryOpen(filter !== 'all');
      void openVoucher({ id, orderId, customerMatch });
    };
    return <>
      {linkedId && <button type="button" style={style}
        onClick={() => showVouchers(linkedId, count > 1 && orderId ? 'order' : 'all')}>
        {count > 1 ? `Ver vouchers (${count})` : 'Ver voucher'}
      </button>}
      {canAddVoucher && <button type="button" style={style}
        onClick={() => showVouchers(linkedId, 'available')}>Vincular otro voucher</button>}
      {!canAddVoucher && customerId && String(customerId) !== String(linkedId) && (
        <button type="button" style={style} onClick={() => showVouchers(customerId, 'all', true)}>
          Ver voucher del cliente
        </button>
      )}
    </>;
  };

  const chatButton = (order, name, phone) => order.conversation_id && onOpenConversation && (
    <button type="button" style={{ ...inputStyle, cursor:'pointer', whiteSpace:'nowrap' }}
      aria-label={`Ver chat del pedido ${order.label}`}
      onClick={() => {
        const voucherRequest = voucherRequestDraft(order, name, data?.accounts || []);
        onOpenConversation(order.conversation_id, name, phone, order.label, voucherRequest);
      }}>Ver chat</button>
  );

  const openInstallment = async order => {
    const request = ++receiverRequestRef.current;
    const sessionToken = authSession.token;
    const isCurrent = () => request === receiverRequestRef.current && authSession.isCurrent(sessionToken);
    setInstallment({ order, amount: '', method: 'transferencia', receivedOn: todayChile(), receivedBy: '', requestId: crypto.randomUUID() });
    setInstallmentError('');
    setInstallmentReceivers([]);
    setLoadingReceivers(true);
    installmentDialogRef.current.showModal();
    try {
      const { data } = await api.get('/payment-proofs/accounts/installments/receivers');
      if (!isCurrent()) return;
      setInstallmentReceivers(data.receivers);
      if (!data.receivers.length) setInstallmentError('No hay personas disponibles para recibir el abono.');
    } catch (err) {
      if (isCurrent()) setInstallmentError(err.response?.data?.error || 'No se pudo cargar el equipo. Cierra el formulario y vuelve a abrirlo.');
    } finally {
      if (isCurrent()) setLoadingReceivers(false);
    }
  };

  const updateInstallment = change => {
    setInstallment(previous => ({ ...previous, ...change, requestId: crypto.randomUUID() }));
    setInstallmentError('');
  };

  const saveInstallment = async event => {
    event.preventDefault();
    if (!installment || paymentRequestRef.current || loading || loadingReceivers) return;
    const { order, amount, method, requestId, receivedOn, receivedBy } = installment;
    if (!receivedOn || receivedOn > todayChile() || !receivedBy) {
      setInstallmentError('Selecciona quién recibió el abono e ingresa la fecha de recepción.');
      return;
    }
    const sessionToken = authSession.token;
    const pesos = Number(amount);
    if (!/^[1-9][0-9]*$/.test(amount) || !Number.isSafeInteger(pesos) || pesos > order.balance) {
      setInstallmentError(`Ingresa un monto entre $1 y ${CLP(order.balance)}.`);
      return;
    }
    paymentRequestRef.current = true;
    setSavingPayment(new Set([orderKey(order)]));
    setInstallmentError('');
    setPaymentNotice('');
    try {
      const { data: result } = await api.post('/payment-proofs/accounts/installments', {
        source: order.source, id: order.id, amount: pesos, method, requestId, receivedOn, receivedBy: Number(receivedBy),
      });
      if (!authSession.isCurrent(sessionToken)) return;
      installmentDialogRef.current.close();
      setPaymentNotice(result.paid
        ? `El pedido ${order.label} quedó pagado.`
        : `Abono de ${CLP(pesos)} registrado en ${order.label}.`);
      await load();
    } catch (err) {
      setInstallmentError(err.response?.data?.error || 'No se pudo confirmar el abono. Puedes reintentar.');
      if (err.response?.status === 409) await load();
    } finally {
      paymentRequestRef.current = false;
      setSavingPayment(null);
    }
  };

  const cashVisitDialog = useRef(null);
  const [cashVisit, setCashVisit] = useState(null);

  async function openCashVisit(order) {
    setCashVisit({ order, loading:true });
    cashVisitDialog.current.showModal();
    try {
      const { data } = await api.get('/delivery/cash-collections/options', { params:{ source:order.source, id:order.id } });
      setCashVisit({ order, ...data, routeId:'' });
    } catch (err) {
      setCashVisit({ order, error:err.response?.data?.error || 'No se pudo consultar el cobro.' });
    }
  }

  async function saveCashVisit(event) {
    event.preventDefault();
    if (!cashVisit?.destination?.trim() || cashVisit.saving) return;
    setCashVisit({ ...cashVisit, saving:true, error:'' });
    try {
      const { order, routeId, destination, routes } = cashVisit;
      await api.post('/delivery/cash-collections', { source:order.source, id:order.id, routeId:routeId || null, destination });
      cashVisitDialog.current.close();
      setPaymentNotice(routeId ? `Cobro de ${order.label} agendado en ${routes.find(route => String(route.id) === routeId).name}.`
        : `Pedido de cobro de ${order.label} guardado en Despachos.`);
    } catch (err) {
      setCashVisit({ ...cashVisit, error:err.response?.data?.error || 'No se pudo agendar el cobro.' });
    }
  }

  const orderPaymentAction = order => {
    const status = paymentStatus(order);
    const editPayment = order.editable_payment_version && <button type="button" style={inputStyle} disabled={busy || loading}
      aria-label={`Cambiar medio de pago de ${order.label}`} onClick={() => { setRecordCash(false); setPaymentEdit(order); }}>
      Cambiar medio de pago
    </button>;
    if (status === 'paid') {
      return <div style={{ display:'flex', alignItems:'center', flexWrap:'wrap', gap:6 }}>
        <span style={{ color:colors.success, whiteSpace:'nowrap' }}>✓ Pagado</span>
        {editPayment}
        {order.can_reset_payment && <button type="button" style={inputStyle} disabled={busy || loading}
          aria-label={`Restablecer pago de ${order.label}`} onClick={() => void resetPayment(order)}>
          {savingPayment?.has(orderKey(order)) ? 'Guardando…' : 'Restablecer pago'}
        </button>}
      </div>;
    }
    if (status === 'closed') return <span style={{ color:colors.textSecondary }}>Anulado o reembolsado</span>;
    const canInstallment = Array.isArray(order.installments) && ['transferencia', 'mixto'].includes(order.payment_method) && order.balance > 0;
    const cashOrder = isCashOrder(order);
    return <div style={{ display:'flex', flexWrap:'wrap', gap:6 }}>
      {editPayment}
      {canInstallment && <button type="button" disabled={busy || loading} style={inputStyle}
        onClick={() => openInstallment(order)}>Registrar abono</button>}
      {canInstallment && <button type="button" disabled={busy || loading} style={inputStyle}
        onClick={() => openCashVisit(order)}>Agendar cobro en efectivo</button>}
      <button
      type="button"
      disabled={busy || (cashOrder && !order.editable_payment_version)}
      onClick={() => {
        if (cashOrder) {
          setRecordCash(true);
          setPaymentEdit(order);
          return;
        }
        if (window.confirm(`¿Marcar el pedido ${order.label} como pagado? Se registrará ${paymentDescription(order)}.`)) {
          void markPaid([order]);
        }
      }}
      style={{ ...inputStyle, color:colors.green, borderColor:colors.green, cursor:savingPayment ? 'default' : 'pointer', whiteSpace:'nowrap' }}
      >{savingPayment?.has(orderKey(order)) ? 'Guardando…' : cashOrder ? 'Registrar efectivo' : 'Marcar pagado'}</button>
    </div>;
  };

  const card = (label, value, hint, emphasized = false) => (
    <div className={`payment-accounts__stat${emphasized ? ' payment-accounts__stat--receivable' : ''}`}>
      <div className="payment-accounts__stat-label">{label}</div>
      <strong className="payment-accounts__stat-value">{value}</strong>
      <div className="payment-accounts__stat-caption">{hint}</div>
    </div>
  );

  const collection = data?.dailyCollection;

  return (
    <div className="payment-accounts" style={{
      background: colors.bgApp,
      color: colors.textPrimary,
      colorScheme: isDark ? 'dark' : 'light',
      '--accounts-accent': colors.green,
      '--accounts-panel': colors.bgPanel,
      '--accounts-border': colors.borderStrong,
      '--accounts-secondary': colors.textSecondary,
      '--accounts-receivable': isDark ? colors.amber : '#8a5106',
      '--accounts-error': isDark ? colors.dangerSoft : '#a32736',
    }}>
      <div className="payment-accounts__overview">
        <header className="payment-accounts__header">
          <h1><WalletCards size={21} aria-hidden="true" /> Cuenta corriente</h1>
          <div className="payment-accounts__period">
            <input aria-label="Mes de la cuenta corriente" type="month" min="2026-09" max={todayMonth()} value={month} disabled={busy} onChange={e => { if (e.target.value && e.target.value !== month) { setSelectedKeys(new Set()); setReminderResults(null); setLoading(true); setMonth(e.target.value); } }} />
            <button type="button" aria-label="Actualizar cuentas" title="Actualizar cuentas" onClick={() => load()} disabled={busy || loading}>
              <RefreshCw size={17} aria-hidden="true" />
            </button>
          </div>
        </header>

        {data?.summary && <div className="payment-accounts__stats" role="group" aria-label="Resumen del período">
          {card('Por cobrar al cierre', CLP(data.summary.receivable), `${data.summary.debtors} cuentas con deuda`, true)}
          {card(`Pedidos creados en ${monthLabel.format(new Date(`${data.month || month}-01`))}`, CLP(data.summary.order_total), `${data.summary.orders} pedidos`)}
          {card('Efectivo recibido', CLP(data.summary.cash_payments), 'Registrado al entregar')}
          {card('Transferencias respaldadas', CLP(data.summary.transfer_payments), 'Voucher, cartola o ambos')}
          {card('Cuentas activas', data.summary.customers, 'Personas y empresas')}
        </div>}

        {collection && <div className="payment-accounts__collection">
          <div className="payment-accounts__collection-title">
            <CalendarClock size={17} aria-hidden="true" />
            <strong>{collection.mode === 'preview' ? 'Simulación de cobranza diaria' : 'Última cobranza diaria'}</strong>
            <time dateTime={collection.day}>{collection.day}</time>
          </div>
          <div className="payment-accounts__collection-counts">
            <span>{collection.customers} clientes y {collection.orders} pedidos elegibles</span>
            <span>{collection.queued} avisos en cola</span>
            {collection.failed > 0 && <details>
              <summary className="payment-accounts__collection-error">{collection.failed} con error · Ver motivos</summary>
              <ul>
                {Object.entries(collection.errors || {}).length
                  ? Object.entries(collection.errors).map(([reason, count]) => (
                    <li key={reason}>{count} · {dailyCollectionErrors[reason.split(':')[0]] || `Error de preparación (${reason})`}</li>
                  ))
                  : <li>Esta ejecución no guardó el motivo.</li>}
              </ul>
            </details>}
          </div>
        </div>}

        <details className="payment-accounts__notes">
          <summary>Cómo se calculan los saldos</summary>
          <p>El saldo inicial se estableció en $0 al 1 de septiembre de 2026. El saldo de cada cierre pasa al período siguiente.</p>
          <p>Total pedidos usa la fecha de creación. La cuenta corriente registra el cargo completo de cada entrega y distingue los pagos en efectivo, por transferencia y por otros medios.</p>
        </details>

        {viewingRefunds ? (
          <div className="payment-accounts__filters" role="group" aria-label="Filtros de devoluciones">
            <label className="payment-accounts__field payment-accounts__search">
              <span>Buscar devoluciones</span>
              <span className="payment-accounts__search-input">
                <Search size={16} aria-hidden="true" />
                <input type="search" value={refundQuery} onChange={e => setRefundQuery(e.target.value)} placeholder="Cliente, teléfono o pedido…" />
              </span>
            </label>
          </div>
        ) : viewingHistory ? (
          <div className="payment-accounts__filters" role="group" aria-label="Filtros del historial de pagos">
            <label className="payment-accounts__field payment-accounts__search">
              <span>Buscar en el historial</span>
              <span className="payment-accounts__search-input">
                <Search size={16} aria-hidden="true" />
                <input type="search" value={historyQuery} onChange={e => setHistoryQuery(e.target.value)} placeholder="Pedido, cliente, teléfono o usuario…" />
              </span>
            </label>
            <label className="payment-accounts__debt-filter">
              <input type="checkbox" checked={onlyMyPayments} onChange={e => setOnlyMyPayments(e.target.checked)} /> Solo mis registros
            </label>
          </div>
        ) : <div className="payment-accounts__filters" role="group" aria-label="Filtros de cuenta corriente">
          <label className="payment-accounts__field payment-accounts__search">
            <span>Buscar</span>
            <span className="payment-accounts__search-input">
              <Search size={16} aria-hidden="true" />
              <input aria-label="Buscar en cuenta corriente" type="search" value={query} onChange={e => { setQuery(e.target.value); setSelectedKeys(new Set()); }} placeholder={byDelivery ? "Buscar ruta, pedido, cliente o teléfono…" : "Buscar pedido, cliente o teléfono…"} />
            </span>
          </label>
          <label className="payment-accounts__field">
            <span>Estado</span>
            <select value={statusFilter} disabled={busy} onChange={e => {
              setStatusFilter(e.target.value);
              setSelectedKeys(new Set());
            }}>
              <option value="all">Todos los estados</option>
              <option value="pending">Pendientes de marcar</option>
              <option value="paid">Pagados</option>
              <option value="closed">Anulados o reembolsados</option>
            </select>
          </label>
          <label className="payment-accounts__field">
            <span>Medio de pago</span>
            <select value={methodFilter} disabled={busy} onChange={e => {
              setMethodFilter(e.target.value);
              setSelectedKeys(new Set());
            }}>
              <option value="all">Todos los medios</option>
              <option value="efectivo">Efectivo</option>
              <option value="transferencia">Transferencia</option>
              <option value="mixto">Mixto</option>
              <option value="tarjeta_debito">Tarjeta de débito</option>
              <option value="tarjeta_credito">Tarjeta de crédito</option>
              <option value="otro">Otro</option>
              <option value="with">Con transferencia (incluye mixto)</option>
              <option value="without">Sin transferencia</option>
            </select>
          </label>
          <label className="payment-accounts__field">
            <span>Tipo de cliente</span>
            <select value={clientTypeFilter} disabled={busy} onChange={e => {
              setClientTypeFilter(e.target.value);
              setSelectedKeys(new Set());
            }}>
              <option value="all">Todos los clientes</option>
              <option value="empresa">Empresa</option>
              <option value="personal">Particular</option>
            </select>
          </label>
          <label className="payment-accounts__debt-filter">
            <input type="checkbox" checked={onlyDebtors} onChange={e => { setOnlyDebtors(e.target.checked); setSelectedKeys(new Set()); }} /> Solo con deuda
          </label>
        </div>}
      </div>

      <div style={{ display:'flex', gap:8, flexWrap:'wrap', alignItems:'center', marginBottom:14 }}>
        {views.map(([key,label]) =>
          <button key={key} aria-pressed={view === key} disabled={busy} onClick={() => {
            if (key !== view && (key === 'routes' || byDelivery || ['payment-history', 'refunds'].includes(key) || viewingMovements)) setSelectedKeys(new Set());
            setView(key);
          }} style={{ ...inputStyle, cursor:'pointer', color:view === key ? colors.green : colors.textSecondary, borderColor:view === key ? colors.green : colors.border }}>{label}</button>)}
        {!viewingMovements && <label style={{ color:colors.textSecondary }}>
          Orden de pedidos{' '}
          <select value={orderSort} onChange={e => setOrderSort(e.target.value)} style={inputStyle}>
            <option value="newest">Más recientes</option>
            <option value="oldest">Más antiguos</option>
            <option value="pending">Pendientes de pago primero</option>
          </select>
        </label>}
        {!viewingMovements && view !== 'accounts' && <>
          <label style={{ color:colors.textSecondary }}>{byDelivery ? 'Reparto desde' : 'Cargo desde'} <input aria-label={byDelivery ? 'Reparto desde' : 'Cargo desde'} type="date" value={from} max={to || undefined} onChange={e => setFrom(e.target.value)} style={inputStyle} /></label>
          <label style={{ color:colors.textSecondary }}>Hasta <input aria-label={byDelivery ? 'Reparto hasta' : 'Cargo hasta'} type="date" value={to} min={from || undefined} onChange={e => setTo(e.target.value)} style={inputStyle} /></label>
        </>}
        {!viewingMovements && (query || statusFilter !== 'all' || methodFilter !== 'all' || clientTypeFilter !== 'all'
          || onlyDebtors || (view !== 'accounts' && (from || to))) && (
          <button type="button" style={inputStyle} disabled={busy} onClick={() => {
            setQuery('');
            setStatusFilter('all');
            setMethodFilter('all');
            setClientTypeFilter('all');
            setOnlyDebtors(false);
            if (view !== 'accounts') {
              setFrom('');
              setTo('');
            }
            setSelectedKeys(new Set());
          }}>Limpiar filtros</button>
        )}
        {!viewingMovements && !loading && chargeableOrders.length > 0 && (
          <button type="button" style={inputStyle} disabled={busy}
            onClick={() => selectChargeable(chargeableOrders)}>
            Seleccionar {chargeableOrders.length > MAX_REMINDER_ORDERS ? `primeros ${MAX_REMINDER_ORDERS} cobrables` : `${chargeableOrders.length} cobrables`}
          </button>
        )}
      </div>
      {view === 'accounts' && methodFilter !== 'all' && accounts.length > 0 && !loading && (
        <div className="payment-accounts__detail" style={{ color:colors.textSecondary, marginBottom:12 }}>
          Los saldos corresponden al total de cada cuenta. El filtro de medio de pago se aplica al detalle de pedidos.
        </div>
      )}
      {!viewingMovements && view !== 'accounts' && !loading && <div className="payment-accounts__detail" style={{ color:colors.textSecondary, marginBottom:12 }}>
        {orders.length} pedidos · Pendiente al cierre: <strong style={{ color:colors.amber }}>{CLP(orders.reduce((sum,o) => sum + o.closing_due,0))}</strong>
        <div style={{ marginTop:5 }}>{byDelivery
          ? 'Incluye pedidos de meses anteriores. Las rutas se ordenan por fecha de reparto. Los indicadores superiores corresponden al mes completo.'
          : 'Incluye pedidos de meses anteriores. Fechas según el cargo. Los indicadores superiores corresponden al mes completo.'}</div>
      </div>}
      {!viewingMovements && selectedOrders.length > 0 && <div className="payment-accounts__selection" style={{ backgroundColor:colors.bgPanel, color:colors.textPrimary, borderColor:colors.border }}>
        <strong>{selectedOrders.length} {selectedOrders.length === 1 ? 'pedido seleccionado' : 'pedidos seleccionados'} · {CLP(selectionTotal)}</strong>
        <button type="button" style={inputStyle} disabled={loading || busy} onClick={() => setSelectedKeys(new Set())}>Limpiar selección</button>
        <button type="button" style={{ ...inputStyle, color:colors.green, borderColor:colors.green }} disabled={loading || busy} onClick={() => batchDialogRef.current.showModal()}>
          {savingPayment ? 'Guardando…' : 'Marcar seleccionados como pagados'}
        </button>
        <button type="button" style={inputStyle} disabled={loading || busy || reminders.length === 0 || reminders.length > MAX_REMINDER_ORDERS}
          onClick={() => reminderDialogRef.current.showModal()}>
          {sendingReminders ? 'Preparando recordatorios…' : `Enviar recordatorios por WhatsApp (${reminders.length})`}
        </button>
        {reminders.length > MAX_REMINDER_ORDERS && <small>Selecciona hasta {MAX_REMINDER_ORDERS} pedidos para enviar recordatorios.</small>}
      </div>}
      {!viewingMovements && reminderResults && <div role="status" style={{ color:colors.textPrimary, marginBottom:12 }}>
        <strong>Recordatorios en cola: {reminderResults.queued}. Aceptados por WhatsApp: {reminderResults.sent}. Sin enviar: {reminderResults.failed}.</strong>
        {reminderResults.failures.length > 0 && <ul>{reminderResults.failures.map(({ label, reason }) =>
          <li key={label}>{label} · {reason}</li>
        )}</ul>}
      </div>}
      {paymentNotice && <div role="status" style={{ color:colors.success, marginBottom:12 }}>{paymentNotice}</div>}
      {error && <div role="alert" style={{ color:colors.dangerSoft, padding:'10px', border:`1px solid ${colors.dangerSoft}55`, borderRadius:'8px', whiteSpace:'pre-line' }}>{error}</div>}
      {viewingRefunds ? (
        <section aria-label="Devoluciones">
          {loading ? <p role="status">Cargando devoluciones…</p> :
            <CreditRefundTable rows={refundRows} colors={colors} buttonStyle={inputStyle} />}
        </section>
      ) : viewingHistory ? (
        <section aria-label="Historial de pagos">
          <p className="payment-accounts__detail" style={{ color:colors.textSecondary, marginBottom:12 }}>
            Movimientos del mes, ordenados por fecha de registro. Las marcas anteriores aparecen si conservan fecha y usuario.
          </p>
          {loading ? <p role="status">Cargando historial…</p> : !data?.payment_history ? (
            <p>El historial de pagos no está disponible.</p>
          ) : historyRows.length === 0 ? (
            <p>No hay movimientos para este mes y filtro.</p>
          ) : (
            <div style={{ overflowX:'auto', border:`1px solid ${colors.border}`, borderRadius:10 }}>
              <table className="payment-accounts__orders" style={{ width:'100%', borderCollapse:'collapse', background:colors.bgPanel }}>
                <thead><tr>{['Fecha y hora', 'Pedido', 'Cliente', 'Acción', 'Medio', 'Monto', 'Registrado por', 'Revisar'].map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
                <tbody>{historyRows.map(entry => {
                  const order = historyOrders.get(`${entry.source}:${entry.order_id}`);
                  return <tr key={entry.event_id} style={{ borderTop:`1px solid ${colors.border}` }}>
                    <td><time dateTime={entry.recorded_at}>{paymentHistoryTime.format(new Date(entry.recorded_at))}</time></td>
                    <td><strong>{entry.order_label}</strong></td>
                    <td>{entry.customer_name || 'Cliente'}{entry.customer_phone && <div className="payment-accounts__detail">{entry.customer_phone}</div>}</td>
                    <td style={{ color:entry.action === 'reset' ? colors.amber : colors.success }}>{historyActions[entry.action]}</td>
                    <td>{historyMethods[entry.method] || 'Sin medio registrado'}</td>
                    <td>{CLP(entry.amount)}</td>
                    <td>{String(entry.actor_id) === String(data.payment_history_viewer) ? 'Tú' : entry.actor_name || 'Sin nombre registrado'}</td>
                    <td>
                      {entry.proof_id && <button type="button" style={inputStyle} onClick={() => openVoucher({ id:entry.proof_id })}>Ver comprobante</button>}
                      {order && <details>
                        <summary style={{ cursor:'pointer' }}>Ver estado actual</summary>
                        <p>Saldo actual <strong>{CLP(order.balance)}</strong></p>
                        {paymentStatus(order) === 'paid' ? orderPaymentAction(order)
                          : <p>{paymentStatus(order) === 'closed' ? 'Pedido anulado o reembolsado' : 'Pendiente de marcar'}</p>}
                      </details>}
                    </td>
                  </tr>;
                })}</tbody>
              </table>
            </div>
          )}
        </section>
      ) : loading && !savingPayment ? <div style={{ color:colors.textMuted, padding:'35px', textAlign:'center' }}>Calculando cuentas…</div> : view !== 'accounts' ? (orders.length === 0 ? <div style={{ color:colors.textMuted, padding:35 }}>No hay pedidos para estos filtros.</div> : groups.map(({ key, day, name, rows }) => {
        const routeChargeable = byDelivery && day ? rows.filter(canSendReminder) : [];
        const title = day ? fmtDate(day + 'T12:00:00Z') : 'Sin ruta registrada';
        return <section key={key} style={{ marginBottom:16 }}>
        {(day || byDelivery) && <div style={{ display:'flex', alignItems:'center', flexWrap:'wrap', gap:10, marginBottom:8 }}>
          <h3 style={{ color:colors.textPrimary, fontSize:14 }}>{title}{name && ` · ${name}`} · {rows.length} {rows.length === 1 ? 'pedido' : 'pedidos'} · Pendiente {CLP(rows.reduce((sum,o) => sum + o.closing_due,0))}</h3>
          {routeChargeable.length > 0 && <button type="button" style={inputStyle} disabled={busy || loading} onClick={() => selectChargeable(routeChargeable)}>
            Seleccionar {routeChargeable.length > MAX_REMINDER_ORDERS ? `primeros ${MAX_REMINDER_ORDERS}` : routeChargeable.length} cobrables de esta ruta
          </button>}
        </div>}
        <div style={{ overflowX:'auto', border:`1px solid ${colors.border}`, borderRadius:10 }}><table className="payment-accounts__orders" style={{ width:'100%', borderCollapse:'collapse', color:colors.textPrimary, background:colors.bgPanel }}>
          <thead><tr>{['Seleccionar','Cliente / teléfono','Pedido','Fecha del cargo','Total','Pagado al cierre','Pendiente al cierre','Respaldo','Recordatorios enviados','Estado del pedido','Chat'].map(label => <th key={label}>{label}</th>)}</tr></thead>
          <tbody>{rows.map(order => { const ev = evidenceLabel(order); return <tr key={`${order.source}:${order.id}`} style={{ borderTop:`1px solid ${colors.border}` }}>
            <td>{orderCheckbox(order)}</td>
            <td><strong>{order.customer_name}</strong><div className="payment-accounts__detail" style={{ color:colors.textSecondary }}>{order.customer_phone || 'Sin teléfono'}</div></td>
            <td>{order.label}<div className="payment-accounts__detail" style={{ color:colors.textSecondary }}>{order.source === 'bot' ? 'CRM' : 'Shopify'}</div></td>
            <td>{fmtDate(order.charge_date)}</td><td>{CLP(order.amount)}</td><td>{CLP(order.closing_paid)}</td>
            <td style={{ color:order.closing_due > 0 ? colors.amber : colors.success, fontWeight:800 }}>{CLP(order.closing_due)}</td>
            <td><div style={{ display:'flex', alignItems:'center', flexWrap:'wrap', gap:8 }}>
              <span style={{ color:ev.color }}>{ev.text}</span>{voucherButtons(order)}
            </div></td>
            <td>{!isCashOrder(order) && !isOtherOrder(order) && <>
              {reminderCount(order)}{order.collection_status && <div className="payment-accounts__detail" style={{ color:colors.textSecondary }}>{collectionLabels[order.collection_status]}</div>}
            </>}</td>
            <td>{orderPaymentAction(order)}</td>
            <td>{chatButton(order, order.customer_name, order.customer_phone)}</td>
          </tr>; })}</tbody>
        </table></div>
      </section>; })) : accounts.length === 0 ? (
        <div style={{ color:colors.textMuted, padding:'35px', textAlign:'center' }}>No hay cuentas para este período y filtro.</div>
      ) : <div style={{ display:'flex', flexDirection:'column', gap:'8px' }}>
        {displayedAccounts.map(account => {
          const owing = Number(account.closing_balance) > 0;
          return <details key={account.key} style={{ backgroundColor:colors.bgPanel, border:`1px solid ${owing ? colors.amberStrong + '75' : colors.border}`, borderRadius:'12px', overflow:'hidden' }}>
            <summary className="payment-account__summary" style={{ listStyle:'none', cursor:'pointer', padding:'12px 14px', display:'grid', gridTemplateColumns:'minmax(220px,1.5fr) repeat(4,minmax(95px,.6fr)) 22px', gap:'10px', alignItems:'center' }}>
              <div style={{ display:'flex', gap:'9px', alignItems:'center', minWidth:0 }}>
                {account.client_type === 'empresa' ? <Building2 size={17} color="#93c5fd" /> : <UserRound size={17} color={colors.textMuted} />}
                <div style={{ minWidth:0 }}><div className="payment-accounts__name" style={{ color:colors.textPrimary }}>{account.customer_name}</div><div className="payment-accounts__detail" style={{ color:colors.textSecondary }}>{account.customer_phone || 'Sin teléfono'} · {account.client_type === 'empresa' ? 'Empresa' : 'Persona'}</div></div>
              </div>
              <div className="payment-account__metric"><small style={{ color:colors.textMuted }}>Saldo anterior</small><div style={{ color:colors.textSecondary, fontWeight:700 }}>{CLP(account.opening_balance)}</div></div>
              <div className="payment-account__metric"><small style={{ color:colors.textMuted }}>Cargos</small><div style={{ color:colors.textPrimary, fontWeight:700 }}>{CLP(account.charges)}</div></div>
              <div className="payment-account__metric"><small style={{ color:colors.textMuted }}>Pagos</small><div style={{ color:colors.success, fontWeight:700 }}>−{CLP(account.payments)}</div></div>
              <div className="payment-account__metric"><small style={{ color:colors.textMuted }}>Saldo final</small><div style={{ color:owing ? colors.amber : colors.success, fontSize:'15px', fontWeight:900 }}>{CLP(account.closing_balance)}</div>
                {account.credit_balance > 0 && <small style={{ color:colors.success }}>Saldo a favor {CLP(account.credit_balance)}</small>}
              </div>
              <ChevronDown size={15} color={colors.textMuted} />
            </summary>
            <div style={{ borderTop:`1px solid ${colors.border}` }}>
              {account.credits?.map(credit => (
                <div key={credit.id} style={{ borderBottom:`1px solid ${colors.border}` }}>
                  <div className="payment-account__order">
                    <CircleDollarSign size={16} color={colors.success} />
                    <div style={{ flex:'1 1 220px' }}>
                      <strong>Saldo a favor · {credit.order_label}</strong>
                      <div className="payment-accounts__detail">Original {CLP(credit.original_amount)} · {fmtDate(credit.date)}</div>
                    </div>
                    <strong style={{ color:colors.success }}>Disponible {CLP(credit.amount)}</strong>
                    <button type="button" style={inputStyle} onClick={() => {
                      setVoucherHistoryFilter('all');
                      setVoucherHistoryOpen(false);
                      void openVoucher({ id: credit.id, orderId: credit.order_id });
                    }}>Ver comprobante original</button>
                    {data.can_review_proofs && credit.amount > 0 && month === todayMonth() &&
                      <button type="button" style={inputStyle} disabled={busy || loading}
                        onClick={() => setRefundCredit({ ...credit, customerName: account.customer_name })}>
                        Registrar devolución
                      </button>}
                  </div>
                  {(credit.refunds || []).map(refund => (
                    <div className="payment-account__order" key={refund.id}>
                      <span style={{ flex:'1 1 220px' }}>
                        Devolución al cliente · {fmtDate(refund.refunded_on + 'T12:00:00Z')} · {historyMethods[refund.method]} · {refund.responsible_name}
                        <small style={{ display:'block', color:colors.textSecondary }}>{refund.reason}</small>
                      </span>
                      <strong>−{CLP(refund.amount)}</strong>
                      {data.can_review_proofs && refund.has_receipt &&
                        <CreditRefundReceipt id={refund.id} buttonStyle={inputStyle} />}
                    </div>
                  ))}
                </div>
              ))}
              {account.orders.map(order => {
                const ev = evidenceLabel(order);
                return <div className="payment-account__order" key={orderKey(order)} style={{ borderBottom:`1px solid ${colors.border}` }}>
                  {orderCheckbox(order)}
                  <CircleDollarSign size={16} color={order.paid ? colors.success : colors.amber} />
                  <div style={{ flex:'1 1 220px' }}><strong className="payment-accounts__name" style={{ color:colors.textPrimary }}>{order.label}</strong><div className="payment-accounts__detail" style={{ color:colors.textSecondary }}>Cargo {fmtDate(order.charge_date)}{order.payment_date ? ` · pago ${fmtDate(order.payment_date)}` : ''}{order.cash_amount > 0 ? ` · efectivo ${CLP(order.cash_amount)}` : ''}{order.cash_received_by?.name ? ` · Recibió ${order.cash_received_by.name}` : ''}{!isCashOrder(order) && order.transfer_amount > 0 ? ` · transferencia ${CLP(order.transfer_amount)}` : ''}</div></div>
                  {!!order.installments?.length && <details className="payment-accounts__detail" style={{ color:colors.textSecondary }}>
                    <summary>Abonado {CLP(order.installments.reduce((sum, payment) => sum + payment.amount, 0))}</summary>
                    <ul>{order.installments.map(payment => <li key={payment.id}>
                      {fmtDate(payment.date)} · {CLP(payment.amount)} · {historyMethods[payment.method] || payment.method}
                      {payment.received_by_name && ` · Recibió ${payment.received_by_name}`}
                    </li>)}</ul>
                  </details>}
                  {!isCashOrder(order) && !isOtherOrder(order) && <span className="payment-accounts__detail" style={{ color:colors.textSecondary }}>Recordatorios enviados: {reminderCount(order)}</span>}
                  {!isCashOrder(order) && !isOtherOrder(order) && order.collection_status && <span className="payment-accounts__detail" style={{ color:colors.textSecondary }}>{collectionLabels[order.collection_status]}</span>}
                  <span className="payment-accounts__detail" style={{ color:ev.color, border:`1px solid ${ev.color}55`, borderRadius:'999px', padding:'4px 8px', display:'flex', gap:'4px', alignItems:'center' }}>{order.paid && <CheckCircle2 size={13} />}{ev.text}{!isCashOrder(order) && !isOtherOrder(order) && order.evidence?.score != null ? ` · ${order.evidence.score}/100` : ''}</span>
                  {voucherButtons(order)}
                  {chatButton(order, account.customer_name, order.customer_phone || account.customer_phone)}
                  <strong style={{ color:order.balance > 0 ? colors.amber : colors.success, minWidth:'105px', textAlign:'right' }}>{order.balance > 0 ? 'Saldo' : 'Pagado'} {CLP(order.balance > 0 ? order.balance : order.amount)}</strong>
                  {orderPaymentAction(order)}
                </div>;
              })}
            </div>
          </details>;
        })}
      </div>}

      {refundCredit && <CreditRefundDialog credit={refundCredit} colors={colors} inputStyle={inputStyle} today={todayChile()}
        onClose={() => setRefundCredit(null)}
        onSaved={async result => {
          setRefundCredit(null);
          setPaymentNotice(`Devolución registrada. Saldo disponible ${CLP(result.remaining)}.`);
          await load({ preserveList: true });
        }}
        onStale={async () => {
          await load({ preserveList: true });
        }} />}

      <dialog ref={cashVisitDialog} className="payment-accounts__confirm" aria-labelledby="cash-visit-title"
        style={{ background:colors.bgPanel, color:colors.textPrimary, borderColor:colors.border }}
        onCancel={event => { if (cashVisit?.saving || cashVisit?.loading) event.preventDefault(); }}>
        {cashVisit && <form onSubmit={saveCashVisit}>
          <h3 id="cash-visit-title">Agendar cobro en efectivo · {cashVisit.order.label}</h3>
          <p>Saldo pendiente <strong>{CLP(cashVisit.balance ?? cashVisit.order.balance)}</strong></p>
          {cashVisit.loading && <p>Cargando rutas de hoy…</p>}
          {cashVisit.scheduled && <p>{cashVisit.scheduled.route_name
            ? `Ya está agendado en ${cashVisit.scheduled.route_name}.` : 'Ya está en Despachos, pendiente de ruta.'}</p>}
          {cashVisit.routes && !cashVisit.scheduled && <>
            {cashVisit.routes.length > 0 && <label style={{ display:'block', marginBottom:12 }}>Ruta de hoy
              <select style={{ ...inputStyle, display:'block', marginTop:4 }} disabled={cashVisit.saving} value={cashVisit.routeId}
                onChange={event => setCashVisit({ ...cashVisit, routeId:event.target.value })}>
                <option value="">Dejar en Despachos para asignar después</option>
                {cashVisit.routes.map(route => <option key={route.id} value={route.id}>{route.name} · {route.driver_name}</option>)}
              </select>
            </label>}
            <label style={{ display:'block' }}>Dirección o pin
              <input style={{ ...inputStyle, display:'block', marginTop:4, width:'100%' }} required maxLength={300}
                disabled={cashVisit.saving} value={cashVisit.destination}
                onChange={event => setCashVisit({ ...cashVisit, destination:event.target.value })} />
            </label>
          </>}
          {cashVisit.error && <p role="alert">{cashVisit.error}</p>}
          <div className="payment-accounts__confirm-actions">
            <button type="button" style={inputStyle} disabled={cashVisit.saving || cashVisit.loading}
              onClick={() => cashVisitDialog.current.close()}>Cerrar</button>
            {cashVisit.routes && !cashVisit.scheduled && <button type="submit" style={inputStyle}
              disabled={cashVisit.saving || !cashVisit.destination?.trim()}>
              {cashVisit.saving ? 'Guardando…' : cashVisit.routeId ? 'Agendar en la ruta' : 'Dejar en Despachos'}
            </button>}
          </div>
        </form>}
      </dialog>
      {paymentEdit && <OrderPaymentDialog order={paymentEdit} recordCash={recordCash} onSave={savePaymentEdit} onClose={() => setPaymentEdit(null)} />}
      <dialog ref={installmentDialogRef} className="payment-accounts__confirm" aria-labelledby="payment-installment-title"
        style={{ background:colors.bgPanel, color:colors.textPrimary, borderColor:colors.border }}
        onCancel={event => { if (paymentRequestRef.current) event.preventDefault(); }}>
        {installment && <form onSubmit={saveInstallment}>
          <h3 id="payment-installment-title">Registrar abono en {installment.order.label}</h3>
          <p>Saldo pendiente <strong>{CLP(installment.order.balance)}</strong></p>
          <label style={{ display:'block', marginBottom:12 }}>Monto en pesos
            <input type="text" inputMode="numeric" pattern="[1-9][0-9]*" required autoFocus disabled={busy}
              style={{ ...inputStyle, display:'block', marginTop:4 }} value={installment.amount}
              onChange={event => updateInstallment({ amount:event.target.value })} />
          </label>
          <label style={{ display:'block' }}>Medio de pago
            <select style={{ ...inputStyle, display:'block', marginTop:4 }} disabled={busy} value={installment.method}
              onChange={event => updateInstallment({ method:event.target.value })}>
              <option value="transferencia">Transferencia</option>
              <option value="efectivo">Efectivo</option>
            </select>
          </label>
          <label style={{ display:'block', marginTop:12 }}>Recibido por
            <select required disabled={busy || loadingReceivers} style={{ ...inputStyle, display:'block', marginTop:4, maxWidth:'100%' }}
              value={installment.receivedBy} onChange={event => updateInstallment({ receivedBy:event.target.value })}>
              <option value="">{loadingReceivers ? 'Cargando equipo…' : 'Selecciona una persona'}</option>
              {installmentReceivers.map(receiver => <option key={receiver.id} value={receiver.id}>{receiver.name}</option>)}
            </select>
          </label>
          <label style={{ display:'block', marginTop:12 }}>Fecha de recepción
            <input type="date" required max={todayChile()} disabled={busy} style={{ ...inputStyle, display:'block', marginTop:4 }}
              value={installment.receivedOn} onChange={event => updateInstallment({ receivedOn:event.target.value })} />
          </label>
          {installmentError && <p role="alert">{installmentError}</p>}
          <div className="payment-accounts__confirm-actions">
            <button type="button" style={inputStyle} disabled={busy} onClick={() => installmentDialogRef.current.close()}>Cancelar</button>
            <button type="submit" style={{ ...inputStyle, color:colors.green, borderColor:colors.green }} disabled={busy || loadingReceivers || !installment.receivedBy}>
              {busy ? 'Guardando…' : 'Guardar abono'}
            </button>
          </div>
        </form>}
      </dialog>
      <dialog ref={batchDialogRef} className="payment-accounts__confirm" aria-labelledby="payment-accounts-confirm-title"
        style={{ backgroundColor:colors.bgPanel, color:colors.textPrimary, borderColor:colors.border }}>
        <h3 id="payment-accounts-confirm-title">Confirmar pagos</h3>
        <p>{selectedOrders.length} {selectedOrders.length === 1 ? 'pedido' : 'pedidos'} · Total de los pedidos {CLP(selectionTotal)}</p>
        <ul>
          {selectedOrders.map(order => <li key={orderKey(order)}><strong>{order.label}</strong> · {paymentDescription(order)}</li>)}
        </ul>
        <form method="dialog" className="payment-accounts__confirm-actions">
          <button type="submit" autoFocus style={inputStyle}>Cancelar</button>
          <button type="button" style={{ ...inputStyle, color:colors.green, borderColor:colors.green }}
            disabled={!selectedOrders.length || loading || busy}
            onClick={() => { batchDialogRef.current.close(); void markPaid(selectedOrders); }}>Confirmar pagos</button>
        </form>
      </dialog>
      <dialog ref={reminderDialogRef} className="payment-accounts__confirm" aria-labelledby="payment-reminders-confirm-title"
        style={{ backgroundColor:colors.bgPanel, color:colors.textPrimary, borderColor:colors.border }}>
        <h3 id="payment-reminders-confirm-title">Confirmar recordatorios de pago</h3>
        <p>La IA redactará un recordatorio por cliente para {reminders.length} pedidos con un saldo total de {CLP(reminderTotal)}. Los mensajes se pondrán en cola por Evolution.</p>
        <ul>{reminders.map(order => <li key={orderKey(order)}>
          {order.label} · {CLP(order.balance)} · {reminderStages[Math.min(reminderCount(order), 2)]}
        </li>)}</ul>
        <form method="dialog" className="payment-accounts__confirm-actions">
          <button type="submit" style={inputStyle}>Cancelar</button>
          <button type="button" style={{ ...inputStyle, color:colors.green, borderColor:colors.green }}
            disabled={loading || busy || !reminders.length || reminders.length > MAX_REMINDER_ORDERS}
            onClick={() => { reminderDialogRef.current.close(); void sendReminders(reminders); }}>Confirmar envío</button>
        </form>
      </dialog>

      {voucher && <div
        role="dialog"
        aria-modal="true"
        aria-label={`Comprobante de pago ${voucher.id}`}
        onMouseDown={event => { if (event.target === event.currentTarget) closeVoucher(); }}
        style={{ position:'fixed', inset:0, zIndex:3000, backgroundColor:'rgba(0,0,0,.72)', display:'flex', alignItems:'center', justifyContent:'center', padding:20 }}
      >
        <div style={{ width:voucher.isPdf ? 'min(100%, 960px)' : 'min(760px, 96vw)', maxHeight:'92dvh', overflow:'auto', backgroundColor:colors.bgPanel, border:`1px solid ${colors.border}`, borderRadius:14, boxShadow:'0 24px 70px rgba(0,0,0,.5)' }}>
          <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', gap:12, padding:'13px 16px', borderBottom:`1px solid ${colors.border}` }}>
            <div>
              <strong style={{ color:colors.textPrimary }}>{voucher.customerMatch ? 'Comprobante del cliente' : 'Comprobante de pago'}</strong>
              {voucher.customerMatch && <div className="payment-accounts__detail" style={{ color:colors.textSecondary, marginTop:4 }}>
                Revisa el monto y la fecha para confirmar a qué pedido corresponde.
              </div>}
            </div>
            <button type="button" aria-label="Cerrar comprobante" disabled={voucherSaveRef.current} onClick={closeVoucher} style={{ border:'none', background:'none', color:colors.textSecondary, cursor:'pointer', display:'flex', padding:5 }}><X size={18} /></button>
          </div>
          {!voucherLoading && !voucherError && !!voucher.proof?.history?.length && (
            <details open={voucherHistoryOpen} onToggle={event => setVoucherHistoryOpen(event.currentTarget.open)}
              style={{ borderBottom:`1px solid ${colors.border}`, padding:'10px 16px' }}>
              <summary style={{ cursor:'pointer', color:colors.textPrimary }}>
                Historial de comprobantes ({voucher.proof.history.length})
              </summary>
              <label style={{ display:'flex', flexWrap:'wrap', gap:8, alignItems:'center', marginTop:10 }}>
                Asociación
                <select style={inputStyle} value={voucherHistoryFilter} disabled={busy}
                  onChange={event => setVoucherHistoryFilter(event.target.value)}>
                  <option value="all">Todos</option>
                  {voucherHistoryOrderId && <option value="order">Este pedido (#DR-{voucherHistoryOrderId})</option>}
                  <option value="available">Disponibles para vincular</option>
                  <option value="linked">Con pedido</option>
                  <option value="unlinked">Sin pedido</option>
                </select>
              </label>
              {voucherHistory.length ? (
                <ul style={{ listStyle:'none', margin:'8px 0 0', padding:0, maxHeight:'min(190px, 30vh)', overflowY:'auto' }}>
                  {voucherHistory.map(item => (
                    <li key={item.id} style={{ display:'flex', flexWrap:'wrap', gap:8, alignItems:'center',
                      justifyContent:'space-between', padding:'6px 0', borderBottom:`1px solid ${colors.border}` }}>
                      <span>
                        {fmtDate(item.created_at)} · {item.extracted_amount == null ? 'Monto sin registrar' : CLP(item.extracted_amount)}
                        {' · '}{item.order_id == null ? 'Sin pedido' : (item.order_ids || [item.order_id]).map(id => `#DR-${id}`).join(', ')}
                        {voucherStatusLabels[item.status] && ` · ${voucherStatusLabels[item.status]}`}
                      </span>
                      {item.id === Number(voucher.id) ? <strong>En pantalla</strong> : (
                        <button type="button" style={inputStyle} disabled={busy} onClick={() => openVoucher({
                          id:item.id, orderId:voucherHistoryFilter === 'order' || voucherHistoryFilter === 'available'
                            ? voucherHistoryOrderId : item.order_id,
                          customerMatch:true,
                        })}>Abrir comprobante</button>
                      )}
                    </li>
                  ))}
                </ul>
              ) : <div style={{ marginTop:8, color:colors.textSecondary }}>
                {voucherHistoryFilter === 'available'
                  ? 'No hay comprobantes pendientes sin vincular para este cliente.'
                  : 'No hay comprobantes con este filtro.'}
              </div>}
            </details>
          )}
          <div style={{ minHeight:260, padding:16, display:'flex', alignItems:'center', justifyContent:'center' }}>
            {voucherLoading ? <div style={{ color:colors.textMuted }}>Cargando comprobante…</div>
              : voucherError ? <div style={{ color:colors.dangerSoft, textAlign:'center' }}>{voucherError}<br /><button onClick={() => openVoucher(voucher)} style={{ ...inputStyle, marginTop:12, cursor:'pointer' }}>Reintentar</button></div>
              : voucherImageUrl && voucher.isPdf ? (
                <PaymentProofPdf url={voucherImageUrl} proofId={voucher.id} />
              ) : voucherImageUrl ? (
                <button type="button" className="payment-accounts__voucher-preview"
                  onClick={() => {
                    setVoucherZoom(100);
                    voucherZoomDialogRef.current.showModal();
                    voucherZoomViewportRef.current.scrollTo(0, 0);
                  }}>
                  <img src={voucherImageUrl} alt="" />
                  <span style={inputStyle}><ZoomIn size={16} aria-hidden="true" /> Ampliar comprobante</span>
                </button>
              )
              : null}
          </div>
          {voucherImageUrl && !voucher.isPdf && <dialog ref={voucherZoomDialogRef} className="payment-accounts__voucher-zoom"
            aria-label="Comprobante ampliado"
            style={{ backgroundColor:colors.bgPanel, color:colors.textPrimary, borderColor:colors.border }}>
            <div className="payment-accounts__voucher-zoom-toolbar" style={{ borderColor:colors.border }}>
              <button type="button" style={inputStyle} aria-label="Reducir zoom" disabled={voucherZoom === 100}
                onClick={() => setVoucherZoom(zoom => Math.max(100, zoom - 25))}>
                <ZoomOut size={18} aria-hidden="true" />
              </button>
              <output aria-live="polite">{voucherZoom}%</output>
              <button type="button" style={inputStyle} aria-label="Aumentar zoom" disabled={voucherZoom === 300}
                onClick={() => setVoucherZoom(zoom => Math.min(300, zoom + 25))}>
                <ZoomIn size={18} aria-hidden="true" />
              </button>
              <button type="button" style={inputStyle} aria-label="Cerrar ampliación"
                onClick={() => voucherZoomDialogRef.current.close()}>
                <X size={18} aria-hidden="true" />
              </button>
            </div>
            <div ref={voucherZoomViewportRef} className="payment-accounts__voucher-zoom-viewport" tabIndex={0}
              role="region" aria-label="Imagen desplazable del comprobante">
              <img src={voucherImageUrl} alt="Comprobante de pago" style={{ width:`${voucherZoom}%` }} />
            </div>
          </dialog>}
          {voucher.detailsError && <div role="alert" style={{ color:colors.dangerSoft, padding:'12px 16px' }}>
            {voucher.detailsError}{' '}
            <button type="button" style={inputStyle} onClick={() => openVoucher(voucher)}>Reintentar</button>
          </div>}
          {voucher.proof && (
            <form onSubmit={event => { event.preventDefault(); void saveVoucher('verify'); }}
              style={{ backgroundColor:colors.bgPanel, borderTop:`1px solid ${colors.border}`, padding:'12px 16px', display:'grid', gap:8 }}>
              <div style={{ color:colors.textPrimary }}>{linkedOrderIds.length
                ? <strong>Vinculado a {linkedOrderIds.map(id => `#DR-${id}`).join(', ')}</strong>
                : 'Sin pedido vinculado'}</div>
              {voucher.proof.can_link && (voucher.proof.orders.length ? (
                <div style={{ display:'flex', flexWrap:'wrap', alignItems:'flex-end', gap:8 }}>
                  {selectedOrderIds ? (
                    <fieldset style={{ flex:'1 1 100%', minWidth:0, maxHeight:145, overflowY:'auto', border:`1px solid ${colors.border}` }}>
                      <legend>Pedidos del cliente</legend>
                      {voucher.proof.orders.map(order => (
                        <label key={order.id} style={{ display:'flex', gap:8, alignItems:'center', padding:'4px 0' }}>
                          <input type="checkbox" checked={selectedOrderIds.includes(order.id)} disabled={busy}
                            onChange={event => {
                              const checked = event.target.checked;
                              setVoucher(previous => ({ ...previous, selectedOrderIds: checked
                                ? [...previous.selectedOrderIds, order.id]
                                : previous.selectedOrderIds.filter(id => id !== order.id) }));
                              setVoucherSaveError('');
                              setVoucherNotice('');
                            }} />
                          <span>{voucherOrderLabel(order)}</span>
                        </label>
                      ))}
                    </fieldset>
                  ) : <label style={{ display:'grid', gap:4, flex:'1 1 265px', minWidth:0 }}>
                    Pedido del cliente
                    <select style={{ ...inputStyle, width:'100%' }} value={voucherOrder?.id ?? ''} disabled={busy}
                      onChange={event => {
                        const selectedOrderId = Number(event.target.value);
                        setVoucher(previous => ({ ...previous, selectedOrderId }));
                        setVoucherSaveError('');
                        setVoucherNotice('');
                      }}>
                      <option value="">Selecciona un pedido</option>
                      {voucher.proof.orders.map(order => (
                        <option key={order.id} value={order.id}>
                          {voucherOrderLabel(order)}
                        </option>
                      ))}
                    </select>
                  </label>}
                  {(selectedOrderIds || voucher.proof.orders.length > 1) && (
                    <button type="button" style={inputStyle} disabled={busy} onClick={() => {
                      setVoucher(previous => selectedOrderIds
                        ? { ...previous, selectedOrderIds: null, selectedOrderId: selectedOrderIds.includes(previous.selectedOrderId)
                          ? previous.selectedOrderId : selectedVoucherOrders[0]?.id }
                        : { ...previous, selectedOrderIds: voucherOrder ? [voucherOrder.id] : [] });
                      setVoucherSaveError('');
                      setVoucherNotice('');
                    }}>{selectedOrderIds ? 'Elegir un pedido' : 'Elegir varios pedidos'}</button>
                  )}
                  <button type="button" style={inputStyle}
                    disabled={busy || loading || !voucherImageUrl || !selectedVoucherOrders.length || sameVoucherLinks || invalidVoucherGroup}
                    onClick={() => void saveVoucher('link')}>
                    {voucher.proof.order_id ? 'Cambiar vínculo' : 'Vincular comprobante'}
                  </button>
                </div>
              ) : <div style={{ color:colors.textSecondary }}>No hay pedidos de transferencia disponibles para este cliente.</div>)}
              {invalidVoucherGroup ? <div role="status" style={{ color:colors.textSecondary }}>
                Para vincular varios pedidos, todos deben tener saldo pendiente por transferencia.
              </div> : coveringMultiple && <div style={{ color:colors.textSecondary }}>
                {selectedVoucherOrders.length} pedidos · Saldo total {CLP(selectedBalance)}
              </div>}
              {canVerifyVoucher && selectedBalance > 0 && <div style={{ color:colors.textSecondary }}>
                {Number(voucherAmount) > selectedBalance
                  ? `El excedente de ${CLP(Number(voucherAmount) - selectedBalance)} quedará como saldo a favor del cliente.`
                  : coveringMultiple ? 'La transferencia debe cubrir el saldo de todos los pedidos seleccionados.'
                    : 'Si el monto es menor al saldo, se registrará como abono.'}
              </div>}
              {canVerifyVoucher && <div style={{ display:'flex', flexWrap:'wrap', alignItems:'flex-end', gap:8 }}>
                <label style={{ display:'grid', gap:4, flex:'1 1 135px' }}>
                  Monto transferido
                  <input style={{ ...inputStyle, width:'100%' }} type="number" min={coveringMultiple ? Math.max(1, selectedBalance) : 1} step="1"
                    max={2147483647}
                    value={voucherAmount} onChange={event => setVoucherAmount(event.target.value)} disabled={busy || voucherLoading} required />
                </label>
                <label style={{ display:'grid', gap:4, flex:'1 1 160px' }}>
                  Número de operación
                  <input style={{ ...inputStyle, width:'100%' }} minLength={4} maxLength={120}
                    value={voucherReference} onChange={event => setVoucherReference(event.target.value)} disabled={busy || voucherLoading} required />
                </label>
                <button type="submit" disabled={busy || loading || voucherLoading || !voucherImageUrl}
                  style={{ ...inputStyle, color:colors.green, borderColor:colors.green }}>
                  {voucherSaveRef.current ? 'Verificando…' : 'Verificar comprobante'}
                </button>
              </div>}
              {voucherNotice && <div role="status" style={{ color:colors.success }}>{voucherNotice}</div>}
              {voucherSaveError && <div role="alert" style={{ color:colors.dangerSoft }}>{voucherSaveError}</div>}
            </form>
          )}
        </div>
      </div>}
    </div>
  );
}
