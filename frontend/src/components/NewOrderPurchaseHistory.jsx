import { useEffect, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { ordersAPI } from '../utils/api.js';
import { crmOrderLabel } from '../utils/order-reference.js';
import { repeatOrderProducts } from '../utils/repeat-order-products.mjs';

const excludedStatuses = new Set(['CANCELLED', 'CANCELED', 'CANCELADO', 'VOIDED', 'REFUNDED', 'ANULADO']);
const orderDate = new Intl.DateTimeFormat('es-CL', { dateStyle: 'medium', timeZone: 'America/Santiago' });

function historicalItems(raw) {
  let items = raw;
  if (typeof raw === 'string') {
    try { items = JSON.parse(raw); } catch { return []; }
  }
  if (!Array.isArray(items)) return [];
  return items.flatMap(item => {
    const name = String(item?.name || item?.title || item?.product_name || '').trim();
    const variant = String(item?.variantTitle || item?.variant_title || '').trim();
    const quantity = Number(item?.quantity);
    return [{
      name: name || 'Producto sin nombre',
      catalogTitle: name && variant && variant.toLowerCase() !== 'default title' ? `${name} ${variant}` : name,
      productId: item?.product_id ?? item?.productId,
      quantity: Number.isSafeInteger(quantity) && quantity > 0 ? quantity : null,
    }];
  });
}

function recentOrders(history) {
  return [
    ...(history?.shopifyOrders || []).map(order => ({ ...order, source: 'shopify', date: order.shopify_created_at })),
    ...(history?.botOrders || []).map(order => ({ ...order, source: 'bot', date: order.created_at })),
  ].flatMap(order => {
    if ([order.financial_status, order.crm_status, order.status].some(status => excludedStatuses.has(String(status || '').toUpperCase()))) return [];
    const items = historicalItems(order.items);
    return items.length ? [{ ...order, items, timestamp: Date.parse(order.date) || 0 }] : [];
  }).sort((first, second) => second.timestamp - first.timestamp);
}

export default function NewOrderPurchaseHistory({ phone, onRepeat, products, productsLoading }) {
  const [result, setResult] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [selection, setSelection] = useState(null);

  useEffect(() => {
    if (!phone) return;
    const controller = new AbortController();
    ordersAPI.history(phone, { signal: controller.signal })
      .then(data => {
        if (!controller.signal.aborted) setResult({ phone, attempt, orders: recentOrders(data) });
      })
      .catch(() => {
        if (!controller.signal.aborted) setResult({ phone, attempt, error: true });
      });
    return () => controller.abort();
  }, [phone, attempt]);

  if (!phone) return <p className="new-order-message">El cliente no tiene teléfono asociado.</p>;
  if (result?.phone !== phone || result.attempt !== attempt) {
    return <p className="new-order-message" role="status">Cargando compras anteriores…</p>;
  }
  if (result.error) return <div className="new-order-history-error" role="alert">
    <p>No pudimos cargar las compras anteriores.</p>
    <button type="button" className="new-order-prepare" onClick={() => setAttempt(attempt + 1)}>Reintentar</button>
  </div>;
  if (!result.orders.length) return <p className="new-order-message">No hay compras anteriores con productos registrados.</p>;

  return <ul className="new-order-history" aria-label="Productos de compras anteriores">
    {result.orders.map((order, index) => {
      const label = order.source === 'bot' ? crmOrderLabel(order.id) : order.shopify_name || `#${order.id}`;
      const key = `${order.source}-${order.id || order.shopify_order_id || index}`;
      const pending = selection?.key === key ? selection : null;
      const repeat = () => {
        const lines = repeatOrderProducts(order, products);
        const needsChoice = lines.some(({ item, options }) => item.quantity && options.length > 1);
        if (needsChoice && !pending) {
          setSelection({ key, choices: {} });
          return;
        }
        onRepeat(lines.map(({ item, options }, line) => ({
          item,
          product: options.length === 1 ? options[0] : options.find(product => String(product.id) === pending?.choices[line]),
        })), label);
      };
      const choices = pending ? repeatOrderProducts(order, products)
        .map((entry, line) => ({ ...entry, line }))
        .filter(({ item, options }) => item.quantity && options.length > 1) : [];
      return (
        <li key={key}>
          <div className="new-order-history-order">
            <strong>{label}</strong>
            {order.timestamp > 0 && <time dateTime={order.date}>{orderDate.format(order.timestamp)}</time>}
          </div>
          <ul className="new-order-history-items">
            {order.items.map((item, line) => (
              <li key={line}><span>{item.name}</span>{item.quantity !== null && <span>× {item.quantity}</span>}</li>
            ))}
          </ul>
          {choices.map(({ item, options, line }) => (
            <label key={line} className="new-order-repeat-choice">
              Elige el producto para {item.name} × {item.quantity}
              <select value={pending.choices[line] || ''} onChange={event => {
                const value = event.target.value;
                setSelection(previous => ({ ...previous, choices: { ...previous.choices, [line]: value } }));
              }}>
                <option value="">Selecciona una opción</option>
                {options.map(product => <option key={product.id} value={product.id}>{product.title}</option>)}
              </select>
            </label>
          ))}
          <button type="button" className="new-order-prepare new-order-repeat"
            disabled={productsLoading || choices.some(({ line, options }) =>
              !options.some(product => String(product.id) === pending.choices[line]))}
            aria-label={`${pending ? 'Cargar productos de' : 'Repetir orden'} ${label}`} onClick={repeat}>
            <RotateCcw size={14} aria-hidden="true" /> {pending ? 'Cargar productos' : 'Repetir orden'}
          </button>
        </li>
      );
    })}
  </ul>;
}
