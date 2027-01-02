/**
 * RepartosPanel.jsx
 * Panel admin para gestión de repartos:
 *   - Tab "Nuevo reparto": seleccionar pedidos → optimizar → asignar repartidor → enviar
 *   - Tab "Historial": ver rutas enviadas/en progreso/completadas
 */
import { useState, useEffect, useCallback, useRef } from 'react';
import L from 'leaflet';
import ReturnsPanel from './ReturnsPanel.jsx';
import CajaRepartos from './CajaRepartos.jsx';
import RouteDispatchControls from './RouteDispatchControls.jsx';
import DeliveryLocationEditor, { DeliveryLocationDialog } from './DeliveryLocationEditor.jsx';
import { readCoordinates } from './LocationPinMap.jsx';
import { api, API_BASE } from '../utils/api.js';
import { authSession } from '../utils/browser-session.js';
import { useTheme } from '../theme.js';
import * as ui from '../ui.js';
import { Truck, Package, RotateCcw, Send, Check, X, MapPin, ChevronDown, ChevronRight, Phone, Download } from 'lucide-react';
import { alertOrderEditNotification } from '../utils/order-edit-notification.js';
import { buildManifestDetails, buildRouteManifest, summarizeRouteLoad } from '../utils/route-load-summary.js';

function uniqueOrders(list) {
  const seen = new Set();
  return (Array.isArray(list) ? list : []).filter(order => {
    const key = order?.source && order?.id != null ? `${order.source}_${order.id}` : null;
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function validCoveragePoints(warehouse) {
  return Array.isArray(warehouse?.coveragePoints)
    ? warehouse.coveragePoints.filter(point => point && typeof point === 'object')
    : [];
}

function mapCoordinates(point) {
  if (point?.lat === null || point?.lat === '' || point?.lng === null || point?.lng === '') return null;
  const lat = Number(point?.lat);
  const lng = Number(point?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180 || (lat === 0 && lng === 0)) return null;
  return [lat, lng];
}

function cashCollectionMapPoint(visit) {
  if (visit.status === 'paid_by_transfer') return null;
  const coordinates = readCoordinates(visit.destination || '');
  if (!coordinates) return null;
  const [lat, lng] = coordinates;
  return {
    lat, lng, name: visit.customer_name, address: visit.destination,
    cashCollection: true, orderLabel: visit.order_label, editKey: visit.id,
    transferReview: visit.status === 'transfer_review',
  };
}

function CashCollectionCard({ visit, colors, children }) {
  const payment = visit.status === 'collected'
    ? `${CLP(visit.collected_amount)} recibido`
    : visit.status === 'paid_by_transfer' ? 'Pagado por transferencia'
      : visit.status === 'transfer_review' ? 'Transferencia en revisión · No cobrar'
        : visit.status === 'not_collected' ? 'Sin cobro' : `${CLP(visit.scheduled_balance)} por cobrar`;
  return <article style={{ display: 'grid', gap: 6, padding: '10px 12px', border: `1px solid ${colors.border}`, borderRadius: 9, background: colors.bgCard }}>
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 10px' }}>
      <strong>{visit.customer_name} · {visit.order_label}</strong>
      <span style={ui.chip(colors, visit.status === 'paid_by_transfer' ? colors.green : '#f59e0b')}>$ Visita de cobro</span>
      <strong>{payment}</strong>
    </div>
    {visit.route_name && <div style={{ color: colors.textSecondary, fontSize: 12 }}>
      {[visit.route_name, visit.driver_name].filter(Boolean).join(' · ')}
    </div>}
    <a href={`https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(visit.destination)}`}
      target="_blank" rel="noreferrer" style={{ color: colors.blue }}>{visit.destination}</a>
    {children}
  </article>;
}

function deliveryStopKey(stop) {
  return `${stop.source}_${stop.id}`;
}

function locationOptimizationNotice(optimization) {
  return optimization?.optimized
    ? { kind: 'success', message: 'Ubicación guardada. El recorrido se recalculó automáticamente.' }
    : { kind: 'error', message: `Ubicación guardada. ${optimization?.error || 'No se pudo confirmar el nuevo recorrido.'}` };
}

function editableDeliveryStop(stop) {
  return ['bot', 'shopify', 'return'].includes(stop.source);
}

// ─── Mapa (Leaflet + OpenStreetMap) ────
//
// Pinta los puntos de reparto. `ordered` dibuja además la línea de la ruta en
// el orden recibido. Usa divIcon (HTML) para los pines numerados, evitando los
// assets de icono de Leaflet que suelen romperse con los bundlers.

function RouteMap({ routes, points = [], ordered = false, warehouse, colors, height = '100%', onEditLocation }) {
  const elRef    = useRef(null);
  const mapRef   = useRef(null);
  const layerRef = useRef(null);
  const editLocation = useRef(onEditLocation);
  editLocation.current = onEditLocation;

  // Normalizar a lista de rutas: cada una { points, color, ordered }
  const routeList = routes && routes.length
    ? routes
    : [{ points, color: '#22c55e', ordered }];

  useEffect(() => {
    if (!elRef.current) return;

    if (!mapRef.current) {
      mapRef.current = L.map(elRef.current);
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
        maxZoom: 19, referrerPolicy: 'origin',
      })
        .addTo(mapRef.current);
      layerRef.current = L.layerGroup().addTo(mapRef.current);
    }
    const map   = mapRef.current;
    const layer = layerRef.current;
    layer.clearLayers();

    const allLatLngs = [];

    // Bodega (origen/destino) con un pin distinto
    const warehouseCoords = mapCoordinates(warehouse);
    if (warehouseCoords) {
      const wIcon = L.divIcon({
        className: '',
        html: `<div style="background:#1e293b;color:#fff;width:30px;height:30px;border-radius:8px;display:flex;align-items:center;justify-content:center;font-size:15px;border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,.5)">🏠</div>`,
        iconSize: [30, 30], iconAnchor: [15, 15],
      });
      L.marker(warehouseCoords, { icon: wIcon }).addTo(layer).bindPopup('<b>Bodega</b>');
      allLatLngs.push(warehouseCoords);
    }
    const coverageCenters = [
      ...(warehouseCoords ? [{ name: 'Bodega', coords: warehouseCoords }] : []),
      ...(validCoveragePoints(warehouse).map(point => ({ name: point.name || 'Punto de cobertura', coords: mapCoordinates(point) })).filter(point => point.coords)),
    ];
    if (warehouse?.coverageEnabled && Number(warehouse.coverageRadiusKm) > 0) {
      coverageCenters.forEach((center, index) => {
        L.circle(center.coords, {
          radius: Number(warehouse.coverageRadiusKm) * 1000,
          color: '#38bdf8', fillColor: '#38bdf8', fillOpacity: 0.05, weight: 1, dashArray: '5 5',
        }).addTo(layer);
        if (index > 0) {
          const centerIcon = L.divIcon({
            className: '',
            html: '<div style="background:#0ea5e9;color:#fff;width:24px;height:24px;border-radius:7px;display:flex;align-items:center;justify-content:center;border:2px solid #fff">◎</div>',
            iconSize: [24, 24], iconAnchor: [12, 12],
          });
          L.marker(center.coords, { icon: centerIcon }).addTo(layer).bindPopup(`<b>${center.name.replace(/</g, '')}</b><br>Punto de cobertura`);
        }
        allLatLngs.push(center.coords);
      });
    }

    routeList.forEach(rt => {
      const color = rt.color || '#22c55e';
      const pts = (rt.points || []).map(point => ({ point, coords: mapCoordinates(point) })).filter(entry => entry.coords);
      pts.forEach(({ point: p, coords: ll }) => {
        allLatLngs.push(ll);
        const label = p.cashCollection ? '$' : p.label != null ? String(p.label) : '';
        const coverageColor = p.coverageStatus === 'outside' ? '#ef4444' : color;
        const pinColor = p.cashCollection ? '#a16207' : p.delivered ? '#0f766e' : coverageColor;
        const icon = L.divIcon({
          className: '',
          html: `<div style="background:${pinColor};color:#fff;width:26px;height:26px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:${p.delivered ? 16 : 12}px;border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,.4)">${p.delivered ? '✓' : label || '●'}</div>`,
          iconSize: [26, 26], iconAnchor: [13, 13],
        });
        const popup = document.createElement('div');
        const name = document.createElement('strong');
        name.textContent = p.name || '';
        const address = document.createElement('div');
        address.textContent = p.address || '';
        popup.append(name, address);
        const markerOptions = { icon };
        if (p.cashCollection) {
          const status = document.createElement('div');
          status.textContent = [
            p.transferReview ? 'Transferencia en revisión · No cobrar' : 'Cobro en efectivo',
            p.orderLabel,
          ].filter(Boolean).join(' · ');
          popup.append(status);
          markerOptions.title = [p.name, status.textContent].filter(Boolean).join(' · ');
          markerOptions.zIndexOffset = 1000;
        }
        if (p.delivered) {
          const status = document.createElement('div');
          status.textContent = `Parada ${label} · Entregada`;
          popup.append(status);
          markerOptions.title = status.textContent;
          markerOptions.zIndexOffset = -1000;
        }
        const marker = L.marker(ll, markerOptions).addTo(layer).bindPopup(popup);
        if (p.editKey) {
          const edit = document.createElement('button');
          edit.type = 'button';
          edit.textContent = 'Editar ubicación';
          edit.style.marginTop = '6px';
          edit.addEventListener('click', () => {
            marker.closePopup();
            editLocation.current?.(p.editKey);
          });
          popup.append(edit);
        }
      });
      // Mostrar el trazado real devuelto por Google. Si no existe, dejamos
      // solamente los puntos: una línea recta entre domicilios sería engañosa.
      const roadPath = (rt.path || []).map(mapCoordinates).filter(Boolean);
      if (rt.ordered && roadPath.length >= 2) {
        L.polyline(roadPath, { color, weight: 4, opacity: 0.8 }).addTo(layer);
      }
    });

    if (allLatLngs.length === 0) {
      map.setView([-29.9027, -71.2519], 12); // La Serena por defecto
    } else {
      map.fitBounds(allLatLngs, { padding: [40, 40], maxZoom: 15 });
    }
    const resize = setTimeout(() => map.invalidateSize(), 60);
    return () => clearTimeout(resize);
  }, [JSON.stringify(routeList), JSON.stringify(warehouse)]);

  // Destruir el mapa al desmontar
  useEffect(() => () => {
    if (mapRef.current) { mapRef.current.remove(); mapRef.current = null; }
  }, []);

  return <div ref={elRef} style={{ width: '100%', height, minHeight: '200px', boxSizing: 'border-box', borderRadius: '12px', overflow: 'hidden', border: `1px solid ${colors.border}` }} />;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

const STATUS_META = {
  draft:       { label: 'Borrador',     color: '#94a3b8' },
  sent:        { label: 'Preparar carga', color: '#38bdf8' },
  in_progress: { label: 'En progreso',  color: '#fb923c' },
  completed:   { label: 'Completada',   color: '#22c55e' },
  cancelled:   { label: 'Cancelada',    color: '#f87171' },
};

function fmt(n) { return new Intl.NumberFormat('es-CL', { style: 'currency', currency: 'CLP', maximumFractionDigits: 0 }).format(n); }

// ─── Editor de bodega (origen/destino de las rutas) ──────────────────────────

function WarehouseEditor({ colors, warehouse, onSaved }) {
  const [editing, setEditing] = useState(false);
  const [draft,   setDraft]   = useState('');
  const [radiusDraft, setRadiusDraft] = useState('50');
  const [pointsDraft, setPointsDraft] = useState('');
  const [saving,  setSaving]  = useState(false);
  const [msg,     setMsg]     = useState(null);

  const start = () => {
    setDraft(warehouse?.address || '');
    setRadiusDraft(String(warehouse?.coverageRadiusKm || 50));
    setPointsDraft(validCoveragePoints(warehouse).map(p => `${p.name || 'Punto'} | ${p.address || ''}`).join('\n'));
    setEditing(true);
    setMsg(null);
  };

  const save = async () => {
    setSaving(true); setMsg(null);
    try {
      const coveragePoints = pointsDraft.split('\n').map((line, index) => {
        const parts = line.split('|');
        const address = (parts.length > 1 ? parts.slice(1).join('|') : parts[0]).trim();
        const name = (parts.length > 1 ? parts[0] : `Punto ${index + 2}`).trim();
        return { name, address };
      }).filter(point => point.address);
      const r = await api.post('/settings/warehouse', {
        address: draft.trim(),
        coverageRadiusKm: radiusDraft,
        coveragePoints,
      });
      onSaved(r.data.warehouse);
      setEditing(false);
      if (r.data.warning) setMsg(r.data.warning);
    } catch (e) {
      setMsg(e.response?.data?.error || 'Error al guardar');
    } finally {
      setSaving(false);
    }
  };

  if (editing) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
        <label style={{ fontSize: '11px', color: colors.textMuted }}>Bodega / punto principal</label>
        <input
          autoFocus
          value={draft}
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') save(); if (e.key === 'Escape') setEditing(false); }}
          placeholder="Dirección de la bodega, ej: Av. Balmaceda 1234, La Serena"
          style={{ ...inputStyle(colors), fontSize: '13px' }}
        />
        <label style={{ fontSize: '11px', color: colors.textMuted }}>Radio máximo desde cada punto (km)</label>
        <input
          type="number" min="1" max="1000" step="1"
          value={radiusDraft}
          onChange={e => setRadiusDraft(e.target.value)}
          style={{ ...inputStyle(colors), fontSize: '13px' }}
        />
        <label style={{ fontSize: '11px', color: colors.textMuted }}>Otros puntos de cobertura (opcional, uno por línea)</label>
        <textarea
          value={pointsDraft}
          onChange={e => setPointsDraft(e.target.value)}
          placeholder={'Sucursal Coquimbo | Av. Ejemplo 123, Coquimbo\nPunto Ovalle | Dirección 456, Ovalle'}
          style={{ ...inputStyle(colors), minHeight: '58px', resize: 'vertical', fontSize: '11px' }}
        />
        <div style={{ display: 'flex', gap: '6px' }}>
          <button onClick={save} disabled={saving}
            style={{ flex: 1, background: colors.green, color: '#fff', border: 'none', borderRadius: '7px', padding: '7px', fontSize: '12px', fontWeight: 700, cursor: 'pointer' }}>
            {saving ? 'Guardando...' : 'Guardar cobertura'}
          </button>
          <button onClick={() => setEditing(false)}
            style={{ background: 'none', border: `1px solid ${colors.border}`, borderRadius: '7px', padding: '7px 12px', color: colors.textMuted, fontSize: '12px', cursor: 'pointer' }}>
            Cancelar
          </button>
        </div>
        {msg && <div style={{ fontSize: '11px', color: '#fbbf24' }}>{msg}</div>}
      </div>
    );
  }

  if (!warehouse?.address) {
    return (
      <div style={{ fontSize: '11px', color: '#fbbf24', backgroundColor: '#2a1f08', border: '1px solid #78350f', borderRadius: '8px', padding: '8px 10px', lineHeight: 1.4 }}>
        ⚠️ Sin bodega configurada. Las rutas salen y vuelven de ahí.{' '}
        <button onClick={start} style={{ background: 'none', border: 'none', color: '#fcd34d', textDecoration: 'underline', cursor: 'pointer', padding: 0, fontSize: '11px' }}>Configurar bodega</button>
      </div>
    );
  }

  return (
    <div style={{ fontSize: '11px', color: colors.textMuted, display: 'flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap' }}>
      <span>🏠</span>
      <span style={{ color: colors.textSecondary, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {warehouse.address}{!warehouse.geocoded ? ' (sin ubicar)' : ''}
      </span>
      <button onClick={start} style={{ background: 'none', border: 'none', color: colors.blue, cursor: 'pointer', padding: 0, fontSize: '11px' }}>editar</button>
      <div style={{ width: '100%', paddingLeft: 20, color: warehouse.coverageEnabled ? colors.textMuted : '#fbbf24' }}>
        {warehouse.coverageEnabled
          ? `Cobertura: ${warehouse.coverageRadiusKm} km desde ${validCoveragePoints(warehouse).filter(p => p.geocoded).length + 1} punto(s)`
          : !warehouse.geocoded ? '⚠️ Falta ubicar la bodega en el mapa para activar la cobertura'
            : '⚠️ Configura el radio para detectar direcciones fuera de ruta'}
      </div>
      {msg && <div role="alert" style={{ width: '100%', paddingLeft: 20, color: '#fbbf24' }}>{msg}</div>}
    </div>
  );
}

// Un color por vehículo, para distinguir las rutas en el mapa y la lista
const VEHICLE_COLORS = ['#22c55e', '#38bdf8', '#f59e0b', '#a78bfa', '#f87171', '#2dd4bf', '#fb923c', '#e879f9'];
const vehicleColor = (i) => VEHICLE_COLORS[i % VEHICLE_COLORS.length];

const LOAD_EGG_COLORS = {
  blancos: { label: 'Blancos', swatch: '#fffdf6' },
  cafe: { label: 'Cafés', swatch: '#b97b50' },
  mixtos: { label: 'Mixtos', swatch: 'linear-gradient(90deg, #fffdf6 50%, #b97b50 50%)' },
};
const LOAD_PACK_LABELS = { bandeja: 'Bandeja', caja: 'Caja', maple: 'Maple' };
const loadNumber = number => number.toLocaleString('es-CL');

function RouteManifest({ stops, colors, title, accent, showVehicleNote, style }) {
  const { eggs, other, totalPackages, totalEggs, unknownEggPackages } = buildRouteManifest(stops);
  if (!totalPackages) return null;

  const cell = { padding: '8px 10px', borderBottom: `1px solid ${colors.border}` };
  const numberCell = { ...cell, textAlign: 'right', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' };
  return (
    <section aria-label={title} style={{ padding: '14px', backgroundColor: colors.bgCard, ...style }}>
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px 8px', marginBottom: '10px' }}>
        <Package size={16} color={accent} aria-hidden="true" />
        <strong style={{ color: colors.textPrimary, fontSize: '14px' }}>{title}</strong>
        <span style={{ marginLeft: 'auto', color: colors.textSecondary, fontSize: '12px' }}>{loadNumber(totalPackages)} bultos/piezas</span>
      </div>
      {eggs.length > 0 && (
        <>
          <div style={{ marginBottom: '8px', color: colors.textPrimary, fontWeight: 800, fontSize: '16px' }}>
            {loadNumber(totalEggs)} huevos {unknownEggPackages ? 'contabilizados' : 'en total'}
          </div>
          {unknownEggPackages > 0 && (
            <div style={{ marginBottom: '8px', color: colors.textSecondary, fontSize: '12px' }}>
              Falta confirmar cuántos huevos trae cada envase en {loadNumber(unknownEggPackages)} de los bultos.
            </div>
          )}
          <div style={{ overflowX: 'auto' }}>
            <table aria-label="Huevos por color, calibre y formato" style={{ width: '100%', minWidth: '450px', borderCollapse: 'collapse', textAlign: 'left', fontSize: '13px', color: colors.textPrimary }}>
              <thead style={{ color: colors.textSecondary }}>
                <tr>
                  <th scope="col" style={cell}>Color</th>
                  <th scope="col" style={cell}>Calibre</th>
                  <th scope="col" style={cell}>Formato</th>
                  <th scope="col" style={numberCell}>Bultos</th>
                  <th scope="col" style={numberCell}>Huevos</th>
                </tr>
              </thead>
              <tbody>
                {eggs.map(row => {
                  const color = LOAD_EGG_COLORS[row.color];
                  const pack = LOAD_PACK_LABELS[row.pack];
                  const format = row.units ? (pack ? `${pack} de ${row.units}` : `${row.units} por envase`)
                    : (pack ? `${pack} sin cantidad` : 'Sin especificar');
                  return (
                    <tr key={row.key}>
                      <td style={cell}>
                        <span style={{ display: 'inline-flex', gap: '6px', alignItems: 'center' }}>
                          {color && <span aria-hidden="true" style={{ width: '10px', height: '10px', borderRadius: '50%', border: `1px solid ${colors.border}`, background: color.swatch }} />}
                          {color?.label || 'Sin indicar'}
                        </span>
                      </td>
                      <td style={cell}>{row.size || 'Sin indicar'}</td>
                      <td style={cell}>
                        {format}
                        {!row.units && <small style={{ display: 'block', color: colors.textSecondary }}>{row.name}</small>}
                      </td>
                      <td style={numberCell}><strong>{loadNumber(row.quantity)}</strong></td>
                      <td style={numberCell}>{row.units ? loadNumber(row.units * row.quantity) : 'Por confirmar'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
      {other.length > 0 && (
        <div style={{ marginTop: eggs.length ? '12px' : '0', fontSize: '13px' }}>
          <strong style={{ color: colors.textPrimary }}>Otros productos</strong>
          {other.map(row => (
            <div key={row.key} style={{ display: 'flex', justifyContent: 'space-between', gap: '10px', padding: '6px 0', color: colors.textSecondary }}>
              <span>{row.name}</span>
              <strong style={{ color: colors.textPrimary }}>{loadNumber(row.quantity)}</strong>
            </div>
          ))}
        </div>
      )}
      {showVehicleNote && (
        <p style={{ margin: '10px 0 0', fontSize: '12px', color: colors.textSecondary }}>Cada ruta muestra su propia lista de carga más abajo.</p>
      )}
    </section>
  );
}

// ─── Componente principal ────────────────────────────────────────────────────

const REPARTO_SECTIONS = [
  { key: 'nuevo', label: '+ Nuevo reparto' },
  {
    key: 'despachos',
    label: '📦 Despachos',
    views: [{ key: 'despachos', label: 'Pedidos' }, { key: 'historial', label: 'Rutas' }],
  },
  {
    key: 'caja',
    label: '💵 Caja',
    views: [{ key: 'caja', label: 'Resumen de caja' }, { key: 'gastos', label: 'Gastos' }],
  },
  { key: 'returns', label: '↩ Cambios y devoluciones' },
];

export default function RepartosPanel() {
  const { colors } = useTheme();
  const [tab, setTab] = useState('nuevo');
  const section = REPARTO_SECTIONS.find(item => item.key === tab || item.views?.some(view => view.key === tab));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, overflow: 'hidden', backgroundColor: colors.bgPanel }}>
      <div style={{ padding: '20px 24px 0', borderBottom: `1px solid ${colors.border}` }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16 }}>
          <Truck size={22} color={colors.green} />
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700, color: colors.textPrimary }}>Repartos</h2>
        </div>
        <nav aria-label="Secciones de repartos" style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
          {REPARTO_SECTIONS.map(({ key, label }) => (
            <button key={key} type="button" aria-current={section.key === key ? 'true' : undefined}
              onClick={() => { if (section.key !== key) setTab(key); }} style={{
                padding: '8px 16px', borderRadius: '8px 8px 0 0', border: 'none', cursor: 'pointer',
                fontWeight: 600, fontSize: 13,
                backgroundColor: section.key === key ? colors.bgCard : 'transparent',
                color: section.key === key ? colors.green : colors.textSecondary,
                borderBottom: section.key === key ? `2px solid ${colors.green}` : '2px solid transparent',
              }}>
              {label}
            </button>
          ))}
        </nav>
      </div>

      {section.views && (
        <nav aria-label={section.key === 'caja' ? 'Vistas de caja' : 'Vistas de despachos'}
          style={{ display: 'flex', flexWrap: 'wrap', gap: 6, padding: '7px 12px', borderBottom: `1px solid ${colors.border}` }}>
          {section.views.map(({ key, label }) => (
            <button key={key} type="button" aria-current={tab === key ? 'page' : undefined}
              onClick={() => setTab(key)} style={{
                ...ui.btn(colors, 'secondary'), padding: '5px 10px', fontSize: 12,
                color: tab === key ? colors.green : colors.textSecondary,
                borderColor: tab === key ? colors.green : colors.border,
              }}>
              {label}
            </button>
          ))}
        </nav>
      )}

      <div style={{ flex: 1, minHeight: 0, overflow: 'hidden' }}>
        {tab === 'nuevo' && <NuevoReparto colors={colors} />}
        {tab === 'despachos' && <DespachosRepartos colors={colors} onBuildRoute={() => setTab('nuevo')} />}
        {tab === 'historial' && <HistorialRepartos colors={colors} />}
        {tab === 'returns' && <ReturnsPanel colors={colors} />}
        {tab === 'gastos' && <GastosRepartos colors={colors} />}
        {tab === 'caja' && <CajaRepartos colors={colors} onShowExpenses={() => setTab('gastos')} />}
      </div>
    </div>
  );
}

// ─── Tab: Nuevo reparto ──────────────────────────────────────────────────────

const STEPS = ['select', 'optimize', 'assign', 'done'];

function NuevoReparto({ colors }) {
  const [step,           setStep]           = useState('select');
  const [cashCollections, setCashCollections] = useState([]);
  const [loadingCashCollections, setLoadingCashCollections] = useState(true);
  const [cashAssignments, setCashAssignments] = useState({});
  const [orders,         setOrders]         = useState([]);
  const [loadingOrders,  setLoadingOrders]  = useState(true);
  const [selected,       setSelected]       = useState(new Set());
  const [optimizing,     setOptimizing]     = useState(false);
  const [optimizedRoute, setOptimizedRoute] = useState(null);
  const [driverName,     setDriverName]     = useState('');
  const [driverPhone,    setDriverPhone]    = useState('');
  const [drivers,        setDrivers]        = useState([]);     // usuarios con rol repartidor
  const [driverUserId,   setDriverUserId]   = useState('');     // '' = escribir a mano
  const [sending,        setSending]        = useState(false);
  const [sentRoute,      setSentRoute]      = useState(null);
  const [error,          setError]          = useState(null);

  // Multi-vehículo
  const [vehicles,      setVehicles]      = useState(1);        // cuántos vehículos
  const [warehouse,     setWarehouse]     = useState(null);     // { address, lat, lng, geocoded }
  const [optRoutes,     setOptRoutes]     = useState([]);       // rutas optimizadas (una por vehículo)
  const [routeDrivers,  setRouteDrivers]  = useState({});       // vehicleIndex → driverUserId
  const [reschedId,     setReschedId]     = useState(null);     // `${source}_${id}` con el selector de fecha abierto
  const [reschedDate,   setReschedDate]   = useState('');       // YYYY-MM-DD elegida
  const [locationOrder, setLocationOrder] = useState(null);
  const [cashLocation, setCashLocation] = useState(null);
  const [reviewOnly, setReviewOnly] = useState(false);
  const [locationNotice, setLocationNotice] = useState('');

  const loadCashCollections = useCallback(() => {
    setLoadingCashCollections(true);
    api.get('/delivery/cash-collections/pending').then(response => setCashCollections(response.data.collections || []))
      .catch(err => setError(err.response?.data?.error || 'No se pudieron cargar los cobros pendientes.'))
      .finally(() => setLoadingCashCollections(false));
  }, []);

  useEffect(() => {
    loadCashCollections();
    setLoadingOrders(true);
    api.get('/delivery/orders')
      .then(r => {
        const clean = uniqueOrders(r.data.orders);
        setOrders(clean);
        setSelected(new Set(clean
          .filter(o => !['outside', 'unlocated'].includes(o.coverage?.status))
          .map(o => `${o.source}_${o.id}`)));
      })
      .catch(e => setError(e.response?.data?.error || e.message))
      .finally(() => setLoadingOrders(false));

    // Repartidores con cuenta (rol 'repartidor'). Si hay uno solo, preseleccionarlo.
    api.get('/delivery/drivers')
      .then(r => {
        const list = r.data.drivers || [];
        setDrivers(list);
        if (list.length === 1) selectDriver(String(list[0].id), list);
      })
      .catch(() => setDrivers([]));

    // Bodega (origen/destino de las rutas)
    api.get('/settings/warehouse')
      .then(r => setWarehouse(r.data.warehouse || null))
      .catch(() => setWarehouse(null));
  }, [loadCashCollections]);

  function selectDriver(value, list = drivers) {
    setDriverUserId(value);
    const d = list.find(x => String(x.id) === String(value));
    if (d) {
      setDriverName(d.name || d.email || '');
      setDriverPhone(d.whatsapp_phone || '');
    } else {
      setDriverName('');
      setDriverPhone('');
    }
  }

  function reloadOrders() {
    setLoadingOrders(true);
    api.get('/delivery/orders')
      .then(r => {
        const clean = uniqueOrders(r.data.orders);
        const available = new Set(clean.map(o => `${o.source}_${o.id}`));
        setOrders(clean);
        setSelected(prev => new Set([...prev].filter(key => available.has(key) || /^[0-9a-f-]{36}$/i.test(key))));
      })
      .catch(e => setError(e.response?.data?.error || e.message))
      .finally(() => setLoadingOrders(false));
  }

  async function saveReschedule(o) {
    if (!reschedDate) return;
    try {
      const { data } = await api.patch('/orders/reschedule', { source: o.source, id: o.id, date: reschedDate });
      alertOrderEditNotification(data.notification);
      setReschedId(null); setReschedDate('');
      reloadOrders();
    } catch (e) { alert(e.response?.data?.error || e.message); }
  }

  function toggleStop(key) {
    setSelected(previous => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  const selectedOrders = orders.filter(o => selected.has(`${o.source}_${o.id}`));
  const selectableCashCollections = cashCollections.filter(visit => visit.status !== 'transfer_review');
  const selectedCashCollections = selectableCashCollections.filter(collection => selected.has(collection.id));
  const cashMapPoints = selectedCashCollections.map(cashCollectionMapPoint).filter(Boolean);
  const selectedCount = selectedOrders.length + selectedCashCollections.length;
  const pendingCount = orders.length + cashCollections.length;
  const selectableCount = orders.length + selectableCashCollections.length;
  const allSelected = selectableCount > 0 && selectedCount === selectableCount;
  const selectionBusy = loadingOrders || optimizing || sending || step !== 'select';

  function toggleAllStops() {
    setSelected(allSelected
      ? new Set()
      : new Set([...orders.map(deliveryStopKey), ...selectableCashCollections.map(visit => visit.id)]));
  }

  const pendingLoad = summarizeRouteLoad(orders);
  const selectedLoad = selectedOrders.length === orders.length
    ? pendingLoad
    : summarizeRouteLoad(selectedOrders);
  const outsideOrders = orders.filter(o => o.coverage?.status === 'outside');
  const reviewOrders = orders.filter(o => ['outside', 'unlocated'].includes(o.coverage?.status));
  const selectedForReview = reviewOrders.filter(o => selected.has(deliveryStopKey(o))).length;
  const showingReview = reviewOnly && reviewOrders.length > 0;
  const visibleOrders = showingReview ? reviewOrders : orders;

  async function handleOptimize(routeOrders = selectedOrders, addressChanged = false) {
    if ((!routeOrders.length && !selectedCashCollections.length) || optimizing) return;
    const selectedOutside = routeOrders.filter(o => o.coverage?.status === 'outside');
    if (!addressChanged && selectedOutside.length && !window.confirm(`${selectedOutside.length} pedido(s) están fuera del rango configurado. ¿Ya verificaste sus direcciones y quieres incluirlos igualmente?`)) return;
    setOptimizing(true);
    setError(null);
    setLocationNotice('');
    try {
      const r = routeOrders.length
        ? await api.post('/delivery/optimize', { orders: routeOrders, vehicles }, { timeout: 90000 })
        : { data: { routes: [{ vehicle:1, stops:[] }] } };
      const routes = r.data.routes || (r.data.route ? [{ vehicle: 1, stops: r.data.route }] : []);
      if (!addressChanged) setCashAssignments(Object.fromEntries(selectedCashCollections.map(visit => [visit.id, routes[0]?.vehicle])));
      setOptRoutes(routes);
      setOptimizedRoute(r.data);        // conserva warning/optimized/warehouse
      if (r.data.warehouse) setWarehouse(r.data.warehouse);
      // Preasignar repartidor: si hay tantos choferes como rutas, uno por ruta;
      // si hay uno solo, ese a todas.
      const preset = {};
      routes.forEach((rt, i) => {
        if (drivers.length === routes.length) preset[rt.vehicle] = String(drivers[i].id);
        else if (drivers.length === 1)        preset[rt.vehicle] = String(drivers[0].id);
      });
      setRouteDrivers(addressChanged ? { ...preset, ...routeDrivers } : preset);
      setStep('assign');
      if (addressChanged && r.data.optimized) setLocationNotice('Ubicación guardada. El recorrido se recalculó automáticamente.');
    } catch (e) {
      const message = e.response?.data?.error || e.message;
      setError(addressChanged ? `Ubicación guardada. No se pudo recalcular el recorrido. ${message}` : message);
    } finally {
      setOptimizing(false);
    }
  }

  async function handleSend(notifyDriver) {
    setSending(true);
    setError(null);
    const sentVehicles = [];
    try {
      if (selectedCashCollections.some(visit => !routeDrivers[cashAssignments[visit.id]])) {
        throw new Error('Asigna un repartidor a cada ruta que tiene cobros.');
      }
      let sentCount = 0;
      let sentStops = 0;
      let skippedAll = [];
      for (const rt of optRoutes) {
        const drvId = routeDrivers[rt.vehicle] ? parseInt(routeDrivers[rt.vehicle], 10) : null;
        const drv   = drivers.find(d => String(d.id) === String(drvId));
        const name  = optRoutes.length > 1
          ? `Reparto ${new Date().toLocaleDateString('es-CL')} — Vehículo ${rt.vehicle}`
          : `Reparto ${new Date().toLocaleDateString('es-CL')}`;
        const { data } = await api.post('/delivery/routes', {
          name,
          orders:         rt.stops,
          cashCollectionIds: selectedCashCollections.filter(visit => cashAssignments[visit.id] === rt.vehicle).map(visit => visit.id),
          optimizedRoute: rt.stops,
          totalDistance:  rt.totalDistance,
          totalDuration:  rt.totalDuration,
          mapsUrl:        rt.mapsUrl,
          driverName:     drv?.name || null,
          driverPhone:    drv?.whatsapp_phone || null,
          driverUserId:   drvId,
          send:           true,
          notifyDriver,
        }, { timeout: 60000 });
        if (Array.isArray(data?.skipped)) skippedAll = skippedAll.concat(data.skipped);
        sentCount++;
        sentStops += data?.visitCount ?? (rt.visits || rt.stops || []).length;
        sentVehicles.push(rt.vehicle);
      }
      // Avisar si el backend omitió pedidos ya entregados/pagados/cancelados
      setSentRoute({ count: sentCount, stops: sentStops, skipped: skippedAll });
      setStep('done');
    } catch (e) {
      if (sentVehicles.length) {
        // Las rutas anteriores ya existen y sus pedidos quedaron reservados.
        // Quitarlas de este intento evita repetirlas al presionar nuevamente.
        setOptRoutes(previous => previous.filter(route => !sentVehicles.includes(route.vehicle)));
        setError(`${sentVehicles.length} ruta${sentVehicles.length === 1 ? '' : 's'} ya ${sentVehicles.length === 1 ? 'fue enviada' : 'fueron enviadas'} y no se repetirá${sentVehicles.length === 1 ? '' : 'n'}. Quedaron solamente las rutas pendientes: ${e.response?.data?.error || e.message}`);
      } else {
        setError(e.response?.data?.error || e.message);
      }
    } finally {
      setSending(false);
    }
  }

  function applyLocation(updated) {
    const key = `${updated.source}_${updated.id}`;
    setOrders(prev => prev.map(order => `${order.source}_${order.id}` === key ? { ...order, ...updated } : order));
    setSelected(prev => {
      const next = new Set(prev);
      if (['outside', 'unlocated'].includes(updated.coverage?.status)) next.delete(key);
      else if (updated.coverage?.status === 'inside') next.add(key);
      return next;
    });
  }

  function openLocation(key) {
    const collection = cashCollections.find(visit => visit.id === key);
    if (collection) {
      setCashLocation(collection);
      return;
    }
    setLocationOrder(orders.find(order => deliveryStopKey(order) === key) || null);
  }

  function saveOptimizedLocation(updated) {
    applyLocation(updated);
    const routeOrders = optRoutes.flatMap(route => route.stops || []);
    const key = deliveryStopKey(updated);
    if (!routeOrders.some(order => deliveryStopKey(order) === key)) return;
    setStep('select');
    if (['outside', 'unlocated'].includes(updated.coverage?.status)) {
      setLocationNotice('Ubicación guardada. Revisa la cobertura de este pedido antes de continuar.');
      return;
    }
    const updatedOrders = routeOrders.map(stop => {
      const order = orders.find(item => deliveryStopKey(item) === deliveryStopKey(stop)) || stop;
      return deliveryStopKey(order) === key ? { ...order, ...updated } : order;
    });
    void handleOptimize(updatedOrders, true);
  }

  async function handleExportXlsx() {
    if (selectedOrders.length === 0) return;
    const XLSX = await import('xlsx');

    // ── Hoja 1: Despacho (formato software externo) ──────────────
    const HEADERS = [
      'Título* Requerido', 'Dirección completa* Requerida', 'Carga',
      'Hora inicial', 'Hora final', 'Tiempo de servicio', 'Notas',
      'Latitud', 'Longitud', 'ID de referencia', 'Habilidades requeridas',
      'Habilidades opcionales', 'Persona de contacto', 'Teléfono de contacto',
      'Hora inicial 2', 'Hora final 2', 'Carga 2', 'Carga 3', 'Prioridad',
      'SMS', 'Correo electrónico de contacto', 'Carga pick', 'Carga pick 2',
      'Carga pick 3', 'Fecha programada', 'Tipo de visita',
    ];

    const despachoRows = selectedOrders.map(o => {
      const row = new Array(26).fill('');
      // Col A: #IDNombre
      row[0] = `${o.orderName}${o.customerName}`;
      // Col B: Dirección
      row[1] = [o.fullAddress || mapCoordinates(o)?.join(', '), o.address2, o.addressDescription].filter(Boolean).join(' · ');
      row[7] = o.lat ?? '';
      row[8] = o.lng ?? '';
      // Col G: Notas (items)
      row[6] = (o.items || []).map(i => {
        const name  = i.name || i.title || i.product_name || '?';
        const price = i.price ? ` - $${Number(i.price).toLocaleString('es-CL')}` : '';
        return `${i.quantity}x ${name}${price}`;
      }).join(', ');
      // Col N: Teléfono — solo dígitos, sin 56 ni +56
      const phone = (o.phone || '').replace(/\D/g, '').replace(/^56/, '');
      if (phone) row[13] = Number(phone);
      return row;
    });

    const ws1 = XLSX.utils.aoa_to_sheet([HEADERS, ...despachoRows]);

    // ── Hoja 2: Resumen de productos ──────────────────────────────
    const totals = {};
    for (const o of selectedOrders) {
      for (const i of (o.items || [])) {
        const name  = i.name || i.title || i.product_name || 'Sin nombre';
        const price = Number(i.price) || 0;
        const qty   = Number(i.quantity) || 0;
        if (!totals[name]) totals[name] = { qty: 0, price };
        totals[name].qty   += qty;
        totals[name].price  = price; // último precio visto
      }
    }
    const resumenHeaders = ['Producto', 'Cantidad Total', 'Precio Unitario', 'Total'];
    const resumenRows = Object.entries(totals)
      .sort((a, b) => b[1].qty - a[1].qty)
      .map(([name, { qty, price }]) => [
        name, qty,
        price ? `$${price.toLocaleString('es-CL')}` : '—',
        price ? `$${(qty * price).toLocaleString('es-CL')}` : '—',
      ]);

    const ws2 = XLSX.utils.aoa_to_sheet([resumenHeaders, ...resumenRows]);

    // ── Generar archivo ───────────────────────────────────────────
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws1, 'Hoja 91');
    XLSX.utils.book_append_sheet(wb, ws2, 'Resumen productos');
    XLSX.writeFile(wb, `despacho_${new Date().toISOString().slice(0, 10)}.xlsx`);
  }

  function reset() {
    setStep('select');
    setOptimizedRoute(null);
    setOptRoutes([]);
    setRouteDrivers({});
    setSentRoute(null);
    setError(null);
    // Recargar pedidos
    loadCashCollections();
    setCashAssignments({});
    setReviewOnly(false);
    setLoadingOrders(true);
    api.get('/delivery/orders')
      .then(r => {
        const clean = uniqueOrders(r.data.orders);
        setOrders(clean);
        setSelected(new Set(clean
          .filter(o => !['outside', 'unlocated'].includes(o.coverage?.status))
          .map(o => `${o.source}_${o.id}`)));
      })
      .finally(() => setLoadingOrders(false));
  }

  const s = panelStyles(colors);

  // ── Step done ───────────────────────────────────────────────────
  if (step === 'done' && sentRoute) {
    const n = sentRoute.count || 1;
    return (
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%', gap: '16px' }}>
        <div style={{ fontSize: '56px' }}>✅</div>
        <h3 style={{ color: colors.textPrimary, margin: 0, fontSize: '20px', fontWeight: 800 }}>
          {n > 1 ? `${n} rutas enviadas` : 'Ruta enviada'}
        </h3>
        <p style={{ color: colors.textSecondary, margin: 0, textAlign: 'center' }}>
          {n > 1 ? `${n} vehículos · ` : ''}{selectedCount - (sentRoute.skipped?.length || 0)} paradas en total
        </p>
        {sentRoute.skipped?.length > 0 && (
          <div style={{ maxWidth: 420, padding: '12px 14px', backgroundColor: `${colors.orange || '#e8a33d'}18`, border: `1px solid ${colors.orange || '#e8a33d'}55`, borderRadius: '10px', color: colors.textSecondary, fontSize: '13px' }}>
            <div style={{ fontWeight: 700, color: colors.textPrimary, marginBottom: 6 }}>
              ⏭️ {sentRoute.skipped.length} pedido{sentRoute.skipped.length > 1 ? 's' : ''} no disponible{sentRoute.skipped.length > 1 ? 's' : ''} para despachar hoy — no se enviaron
            </div>
            {sentRoute.skipped.slice(0, 12).map((o, i) => (
              <div key={i}>• {o.customerName || o.orderName || o.id}</div>
            ))}
          </div>
        )}
        <button onClick={reset} style={{ ...s.btn, marginTop: '8px' }}>
          Crear otro reparto
        </button>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', height: '100%', overflow: 'hidden' }}>
      {/* Columna izquierda: selección de pedidos */}
      <div style={{ width: 'min(360px, 100%)', borderRight: `1px solid ${colors.border}`, display: 'flex', flexDirection: 'column', flexShrink: 0 }}>
        <div style={{ padding: '16px', borderBottom: `1px solid ${colors.border}`, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ color: colors.textPrimary, fontWeight: 700, fontSize: '14px' }}>
            Pedidos pendientes {loadingOrders ? '' : `(${pendingCount})`}
          </span>
          <span aria-live="polite" style={{ color: colors.textSecondary, fontSize: '12px' }}>
            {selectedCount} seleccionados
          </span>
        </div>

        {!loadingOrders && pendingCount > 0 && (
          <div style={{ padding: '8px 16px', borderBottom: `1px solid ${colors.border}` }}>
            <button type="button" disabled={selectionBusy || loadingCashCollections} onClick={toggleAllStops}
              style={{ ...ui.btn(colors, 'secondary'), fontSize: 12, minHeight: 34 }}>
              {allSelected ? 'Deseleccionar todo' : 'Seleccionar todo'}
            </button>
          </div>
        )}

        {!loadingOrders && orders.length > 0 && (
          <div aria-live="polite" style={{ padding: '9px 16px', borderBottom: `1px solid ${colors.border}`, fontSize: '12px', display: 'grid', gap: '5px' }}>
            {[
              { label: 'Total pendiente', load: pendingLoad, color: colors.textPrimary },
              { label: 'Para despachar', load: selectedLoad, color: colors.green },
            ].map(({ label, load, color }) => (
              <div key={label}>
                <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '2px 8px', color }}>
                  <span>{label}</span>
                  <strong>{fmt(load.totalAmount)} · {loadNumber(load.totalEggs)} huevos{load.unknownEggPackages > 0 ? ' contabilizados' : ''}</strong>
                </div>
                {load.unknownEggPackages > 0 && (
                  <div style={{ color: colors.textSecondary, fontSize: '11px', marginTop: '2px' }}>
                    Envases de huevos con formato por confirmar ({loadNumber(load.unknownEggPackages)})
                  </div>
                )}
              </div>
            ))}
          </div>
        )}

        <div style={{ padding: '8px 16px', color: colors.textMuted, fontSize: '11px', borderBottom: `1px solid ${colors.border}` }}>
          Pedidos nuevos del bot, pedidos marcados Por despachar y reintentos pendientes. Los pedidos nuevos con fecha futura aparecen el día programado.
        </div>

        {reviewOrders.length > 0 && (
          <div style={{ margin: '10px 12px 0', padding: '9px 11px', backgroundColor: '#3a180d', border: '1px solid #ef444466', borderRadius: '9px', color: '#fecaca', fontSize: '11px', lineHeight: 1.45 }}>
            <strong>📍 {reviewOrders.length} dirección{reviewOrders.length === 1 ? '' : 'es'} por revisar.</strong>{' '}
            {outsideOrders.length ? `${outsideOrders.length} fuera del rango configurado. ` : ''}{selectedForReview} de {reviewOrders.length} seleccionadas para despacho.
            <div style={{ marginTop: 5 }}>
              <button type="button" disabled={selectionBusy} onClick={() => setReviewOnly(value => !value)}
                style={{ ...ui.btn(colors, 'secondary'), fontSize: 12, minHeight: 32 }}>
                {showingReview ? 'Ver todos los pedidos' : 'Revisar direcciones'}
              </button>
            </div>
          </div>
        )}

        {error && (
          <div style={{ margin: '12px', padding: '10px 14px', backgroundColor: `${colors.red}18`, borderRadius: '8px', color: colors.red, fontSize: '13px' }}>
            {error}
          </div>
        )}

        {loadingOrders ? (
          <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: colors.textMuted, fontSize: '14px' }}>
            Cargando pedidos...
          </div>
        ) : orders.length === 0 && cashCollections.length === 0 ? (
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '10px', color: colors.textMuted }}>
            <Package size={40} opacity={0.4} />
            <p style={{ margin: 0, fontSize: '14px' }}>No hay pedidos pendientes</p>
          </div>
        ) : (
          <div style={{ flex: 1, overflowY: 'auto' }}>
            {!showingReview && cashCollections.map(visit => (
              <div key={visit.id} style={{ padding: '12px 16px', borderBottom: `1px solid ${colors.border}`, color: colors.textPrimary }}>
                <label style={{ display: 'flex', alignItems: 'flex-start', gap: 10, cursor: selectionBusy ? 'default' : 'pointer' }}>
                  <input type="checkbox" checked={selected.has(visit.id) && visit.status !== 'transfer_review'} disabled={selectionBusy || visit.status === 'transfer_review'}
                    aria-label={`Seleccionar cobro de ${visit.customer_name}`}
                    onChange={() => toggleStop(visit.id)} style={{ marginTop: 4 }} />
                  <span>
                    <strong style={{ fontSize: 13 }}>{visit.customer_name} · {CLP(visit.scheduled_balance)}</strong>
                    <span style={{ display: 'block', color: colors.textSecondary, fontSize: 12 }}>
                      {visit.status === 'transfer_review' ? 'Transferencia en revisión · No cobrar' : 'Cobro en efectivo'} · {visit.order_label}
                    </span>
                  </span>
                </label>
                <div style={{ paddingLeft: 24 }}>
                  <DeliveryLocationEditor order={{ fullAddress: visit.destination, customerName: visit.customer_name }}
                    colors={colors} disabled={selectionBusy} onEdit={() => setCashLocation(visit)} />
                  {selected.has(visit.id) && !readCoordinates(visit.destination || '') &&
                    <div style={{ color: colors.textSecondary, fontSize: 12 }}>Marca la ubicación del cobro desde Editar dirección.</div>}
                </div>
              </div>
            ))}
            {visibleOrders.map(o => {
              const k       = `${o.source}_${o.id}`;
              const checked = selected.has(k);
              return (
                <div key={k} onClick={() => { if (!selectionBusy) toggleStop(k); }} style={{
                  display: 'flex', alignItems: 'flex-start', gap: '10px',
                  padding: '12px 16px', cursor: 'pointer',
                  borderBottom: `1px solid ${colors.border}`,
                  backgroundColor: o.coverage?.status === 'outside' ? '#3a180d55' : checked ? `${colors.green}08` : 'transparent',
                  borderLeft: o.coverage?.status === 'outside' ? '3px solid #ef4444' : '3px solid transparent',
                  transition: 'background 0.1s',
                }}>
                  {/* Checkbox */}
                  <div style={{
                    width: '18px', height: '18px', borderRadius: '5px', flexShrink: 0, marginTop: '2px',
                    border: `2px solid ${checked ? colors.green : colors.border}`,
                    backgroundColor: checked ? colors.green : 'transparent',
                    display: 'flex', alignItems: 'center', justifyContent: 'center',
                    transition: 'all 0.1s',
                  }}>
                    {checked && <Check size={11} color="#fff" strokeWidth={3} />}
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
                      <span style={{ color: colors.textPrimary, fontWeight: 600, fontSize: '13px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {o.customerName}
                      </span>
                      <span style={{ color: colors.green, fontSize: '12px', fontWeight: 700, flexShrink: 0 }}>
                        {o.totalPrice > 0 ? fmt(o.totalPrice) : '—'}
                      </span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', marginTop: '3px' }}>
                      <MapPin size={11} color={o.fullAddress || o.manualLocation ? colors.textMuted : colors.red} />
                      <DeliveryLocationEditor order={o} colors={colors} disabled={optimizing || sending}
                        onSaved={step === 'assign' ? saveOptimizedLocation : applyLocation} />
                    </div>
                    {o.coverage?.status === 'outside' && (
                      <div style={{ marginTop: 5, color: '#fca5a5', fontSize: '11px', fontWeight: 800 }}>
                        ⚠ Fuera de cobertura · {o.coverage.distanceKm} km de {o.coverage.centerName} (máx. {o.coverage.radiusKm} km)
                      </div>
                    )}
                    {o.coverage?.status === 'unlocated' && (
                      <div style={{ marginTop: 5, color: '#fbbf24', fontSize: '11px', fontWeight: 700 }}>⚠ Ubicación sin confirmar en el mapa · revisar antes de despachar</div>
                    )}
                    <span style={{ color: colors.textMuted, fontSize: '11px' }}>{o.orderName}</span>
                    {o.isReturn && (
                      <span style={{ marginLeft: '8px', fontSize: '11px', fontWeight: 800, color: '#c4b5fd' }}>
                        ↩ Parada de cambio/devolución
                      </span>
                    )}
                    {o.dispatchCount > 0 && (
                      <span
                        title={o.lastAttemptStatus === 'fallido' ? 'Ya salió antes y no se pudo entregar' : o.lastAttemptStatus === 'reprogramado' ? 'Reprogramado por el cliente' : 'Ya salió a reparto antes'}
                        style={{ marginLeft: '8px', fontSize: '11px', fontWeight: 700, color: '#fb923c' }}>
                        🔁 {o.dispatchCount + 1}º intento{o.lastAttemptStatus === 'fallido' ? ' · falló' : ''}
                      </span>
                    )}
                    {!o.isReturn && o.deliveryDate && (() => {
                      const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Santiago' });
                      const future = o.deliveryDate > today;
                      const [y, m, d] = o.deliveryDate.split('-');
                      return (
                        <span title={o.deliveryNote || ''} style={{ marginLeft: '8px', fontSize: '11px', fontWeight: 600, color: future ? '#c4b5fd' : '#fbbf24' }}>
                          📅 {future ? `Entregar el ${d}/${m}` : `Pedido para el ${d}/${m}`}
                        </span>
                      );
                    })()}
                    {!o.isReturn && <div onClick={e => e.stopPropagation()} style={{ marginTop: '4px' }}>
                      {reschedId === `${o.source}_${o.id}` ? (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                          <input
                            type="date"
                            autoFocus
                            value={reschedDate}
                            min={new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Santiago' })}
                            onChange={e => setReschedDate(e.target.value)}
                            style={{ fontSize: '11px', padding: '2px 6px', borderRadius: '5px', border: `1px solid ${colors.border}`, backgroundColor: colors.bgCard, color: colors.textPrimary, outline: 'none' }}
                          />
                          <button onClick={() => saveReschedule(o)} disabled={!reschedDate}
                            style={{ background: '#a78bfa', border: 'none', borderRadius: '4px', color: '#fff', fontSize: '11px', padding: '2px 8px', cursor: reschedDate ? 'pointer' : 'not-allowed', fontWeight: 700, opacity: reschedDate ? 1 : 0.5 }}>Reprogramar</button>
                          <button onClick={() => { setReschedId(null); setReschedDate(''); }}
                            style={{ background: 'none', border: 'none', color: colors.textMuted, cursor: 'pointer', fontSize: '12px' }}>✕</button>
                        </div>
                      ) : (
                        <button
                          onClick={() => { setReschedId(`${o.source}_${o.id}`); setReschedDate(o.deliveryDate || ''); }}
                          style={{ background: 'none', border: 'none', cursor: 'pointer', color: '#a78bfa', fontSize: '11px', fontWeight: 600, padding: 0 }}>
                          📅 Reprogramar a otro día
                        </button>
                      )}
                    </div>}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Botones acción */}
        <div style={{ padding: '14px 16px', borderTop: `1px solid ${colors.border}`, display: 'flex', flexDirection: 'column', gap: '8px' }}>

          {/* Bodega (origen y destino de las rutas) */}
          <WarehouseEditor colors={colors} warehouse={warehouse} onSaved={setWarehouse} />

          {/* Número de vehículos */}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' }}>
            <span style={{ fontSize: '12px', color: colors.textSecondary, fontWeight: 600 }}>🚚 Vehículos</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: '2px' }}>
              <button onClick={() => setVehicles(v => Math.max(1, v - 1))}
                style={{ width: '28px', height: '28px', borderRadius: '7px', border: `1px solid ${colors.border}`, background: colors.bgCard, color: colors.textPrimary, cursor: 'pointer', fontWeight: 700, fontSize: '16px' }}>−</button>
              <span style={{ width: '34px', textAlign: 'center', color: colors.textPrimary, fontWeight: 700, fontSize: '15px' }}>{vehicles}</span>
              <button onClick={() => setVehicles(v => Math.min(8, v + 1))}
                style={{ width: '28px', height: '28px', borderRadius: '7px', border: `1px solid ${colors.border}`, background: colors.bgCard, color: colors.textPrimary, cursor: 'pointer', fontWeight: 700, fontSize: '16px' }}>+</button>
            </div>
          </div>

          <button
            onClick={() => handleOptimize()}
            disabled={selectedCount === 0 || optimizing}
            style={{
              ...s.btn,
              width: '100%',
              opacity: selectedCount === 0 ? 0.4 : 1,
              gap: '8px',
            }}>
            {optimizing ? 'Optimizando...'
              : !selectedOrders.length ? 'Preparar ruta de cobro'
              : vehicles > 1
                ? `Optimizar en ${vehicles} rutas (${selectedCount})`
                : `Optimizar ruta (${selectedCount})`}
          </button>
          <button
            onClick={handleExportXlsx}
            disabled={selectedOrders.length === 0}
            style={{
              display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px',
              width: '100%', padding: '9px 18px', borderRadius: '10px', fontWeight: 600,
              fontSize: '13px', cursor: selectedOrders.length === 0 ? 'not-allowed' : 'pointer',
              border: '1px solid #22c55e44', backgroundColor: '#052010', color: '#4ade80',
              opacity: selectedOrders.length === 0 ? 0.4 : 1,
            }}>
            <Download size={14} /> Exportar despacho ({selectedOrders.length})
          </button>
        </div>
      </div>

      {/* Panel derecho: resultado de optimización + formulario */}
      <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        {locationNotice && <div role="status" style={{ color: colors.textPrimary, padding: '12px 16px', fontSize: 13 }}>{locationNotice}</div>}
        {step === 'select' && !optimizing && (() => {
          const pts = selectedOrders.map(o => ({
            lat: o.lat, lng: o.lng, name: o.customerName, address: o.fullAddress, coverageStatus: o.coverage?.status,
            editKey: editableDeliveryStop(o) ? deliveryStopKey(o) : undefined,
          }));
          const locatedCount = pts.filter(mapCoordinates).length + cashMapPoints.length;
          const unlocatedCount = selectedCount - locatedCount;
          return (
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
              <div style={{ flex: 1, minHeight: 0, padding: '16px' }}>
                <RouteMap points={[...pts, ...cashMapPoints]} warehouse={warehouse} colors={colors} onEditLocation={openLocation} />
              </div>
              <div style={{ padding: '0 16px 14px', color: colors.textMuted, fontSize: '12px' }}>
                {selectedCount > 0
                  ? <>📍 {locatedCount} de {selectedCount} paradas ubicadas en el mapa.{unlocatedCount > 0 ? ` ${unlocatedCount} pendientes de ubicar.` : ''}</>
                  : 'Selecciona pedidos o cobros para verlos en el mapa.'}
              </div>
            </div>
          );
        })()}

        {optimizing && (
          <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '12px' }}>
            <div style={{ fontSize: '36px', animation: 'spin 1s linear infinite' }}>🗺</div>
            <p style={{ color: colors.textSecondary, margin: 0 }}>Calculando ruta optimizada...</p>
          </div>
        )}

        {step === 'assign' && optRoutes.length > 0 && (
          <div style={{ flex: 1, overflowY: 'auto', padding: '20px' }}>

            {optimizedRoute?.warning && (
              <div style={{ fontSize: '12px', color: '#fbbf24', backgroundColor: '#2a1f08', border: '1px solid #78350f', borderRadius: '8px', padding: '10px 12px', marginBottom: '16px', lineHeight: 1.4 }}>
                {optimizedRoute.warning}
              </div>
            )}

            <RouteManifest
              stops={optRoutes.flatMap(rt => rt.stops || [])}
              colors={colors}
              title="Carga para preparar"
              accent={colors.green}
              showVehicleNote={optRoutes.length > 1}
              style={{ border: `1px solid ${colors.border}`, borderRadius: '12px', marginBottom: '20px' }}
            />

            {/* Mapa general con todas las rutas (una por color) */}
            {optRoutes.some(rt => (rt.visits || rt.stops || []).some(mapCoordinates)
              || cashMapPoints.some(point => cashAssignments[point.editKey] === rt.vehicle)) && (
              <div style={{ height: '300px', marginBottom: '20px' }}>
                <RouteMap
                  colors={colors}
                  warehouse={warehouse}
                  onEditLocation={openLocation}
                  routes={optRoutes.map((rt, i) => ({
                    color: vehicleColor(i),
                    ordered: true,
                    path: rt.path || [],
                    points: [
                      ...(rt.visits || rt.stops || []).map(s => ({
                        lat: s.lat, lng: s.lng, label: s.stopNumber, name: s.customerName, address: s.fullAddress, coverageStatus: s.coverage?.status,
                        editKey: !sending && editableDeliveryStop(s) ? deliveryStopKey(s) : undefined,
                      })),
                      ...cashMapPoints.filter(point => cashAssignments[point.editKey] === rt.vehicle)
                        .map(point => sending ? { ...point, editKey: undefined } : point),
                    ],
                  }))}
                />
              </div>
            )}

            {selectedCashCollections.length > 0 && <div style={{ display:'grid', gap:8, marginBottom:16 }}>
              <strong style={{ color:colors.textPrimary }}>Cobros en efectivo</strong>
              {selectedCashCollections.map(visit => <label key={visit.id} style={{ color:colors.textSecondary }}>
                {visit.customer_name} · {visit.order_label} · {CLP(visit.scheduled_balance)}
                <select aria-label={`Ruta de cobro de ${visit.customer_name}`} style={{ ...inputStyle(colors), marginLeft:8 }}
                  value={cashAssignments[visit.id] ?? ''} disabled={sending}
                  onChange={event => setCashAssignments(previous => ({ ...previous, [visit.id]: Number(event.target.value) }))}>
                  {optRoutes.map(route => <option key={route.vehicle} value={route.vehicle}>{optRoutes.length > 1 ? `Vehículo ${route.vehicle}` : 'Ruta'}</option>)}
                </select>
              </label>)}
            </div>}
            {/* Una tarjeta por vehículo */}
            {optRoutes.map((rt, i) => {
              const color = vehicleColor(i);
              return (
                <div key={rt.vehicle} style={{ border: `1px solid ${colors.border}`, borderLeft: `4px solid ${color}`, borderRadius: '12px', marginBottom: '16px', overflow: 'hidden' }}>
                  {/* Cabecera del vehículo */}
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '12px 14px', backgroundColor: colors.bgCard }}>
                    <span style={{ width: '24px', height: '24px', borderRadius: '6px', backgroundColor: color, color: '#fff', fontWeight: 800, fontSize: '13px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{rt.vehicle}</span>
                    <span style={{ color: colors.textPrimary, fontWeight: 700, fontSize: '14px' }}>
                      {optRoutes.length > 1 ? `Vehículo ${rt.vehicle}` : 'Ruta'}
                    </span>
                    <span style={{ marginLeft: 'auto', color: colors.textMuted, fontSize: '12px' }}>
                      {(rt.visits || rt.stops || []).length} paradas{rt.totalDistance ? ` · ${rt.totalDistance}` : ''}{rt.totalDuration ? ` · ${rt.totalDuration}` : ''}
                    </span>
                  </div>

                  {optRoutes.length > 1 && (
                    <RouteManifest stops={rt.stops} colors={colors} title="Carga de este vehículo" accent={color} />
                  )}

                  {/* Selector de repartidor de esta ruta */}
                  {drivers.length > 0 && (
                    <div style={{ padding: '10px 14px', borderTop: `1px solid ${colors.border}` }}>
                      <select
                        value={routeDrivers[rt.vehicle] || ''}
                        onChange={e => setRouteDrivers(prev => ({ ...prev, [rt.vehicle]: e.target.value }))}
                        style={{ ...inputStyle(colors), width: '100%', cursor: 'pointer' }}>
                        <option value="">— Sin asignar (la ve cualquier repartidor) —</option>
                        {drivers.map(d => (
                          <option key={d.id} value={d.id}>{d.name || d.email}</option>
                        ))}
                      </select>
                    </div>
                  )}

                  {/* Paradas en orden */}
                  <div>
                    {(rt.visits || rt.stops || []).map((stop, idx) => (
                      <div key={`${stop.source}_${stop.id}`} style={{
                        display: 'flex', alignItems: 'center', gap: '12px',
                        padding: '9px 14px', borderTop: `1px solid ${colors.border}`,
                      }}>
                        <div style={{ width: '24px', height: '24px', borderRadius: '12px', backgroundColor: color, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                          <span style={{ color: '#fff', fontSize: '11px', fontWeight: 800 }}>{stop.stopNumber || idx + 1}</span>
                        </div>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ color: colors.textPrimary, fontWeight: 600, fontSize: '13px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{stop.customerName}</div>
                          <div style={{ color: colors.textMuted, fontSize: '12px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{[stop.fullAddress || mapCoordinates(stop)?.join(', ') || 'Sin dirección', stop.address2, stop.addressDescription].filter(Boolean).join(' · ')}</div>
                        </div>
                        {editableDeliveryStop(stop) && <button type="button" disabled={sending} style={ui.btn(colors, 'secondary')}
                          onClick={() => openLocation(deliveryStopKey(stop))}>Editar ubicación</button>}
                        {stop.visitOrders?.length > 1 && <span>{stop.visitOrders.length} pedidos · {stop.orderName}</span>}
                        {stop.durationText && (
                          <span style={{ color: colors.textMuted, fontSize: '11px', flexShrink: 0 }}>{stop.durationText}</span>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              );
            })}

            {drivers.length === 0 && (
              <p style={{ color: colors.textMuted, fontSize: '12px', margin: '0 0 14px', lineHeight: 1.5 }}>
                No hay usuarios con rol Repartidor. Créalos en Ajustes → Usuarios para asignar cada ruta; mientras tanto quedan sin asignar y las ve cualquier repartidor que entre.
              </p>
            )}

            {error && (
              <div style={{ padding: '10px 14px', backgroundColor: `${colors.red}18`, borderRadius: '8px', color: colors.red, fontSize: '13px', marginBottom: '16px' }}>
                {error}
              </div>
            )}

            <div style={{ display: 'flex', gap: '10px' }}>
              <button onClick={() => setStep('select')} disabled={sending}
                style={{ padding: '14px 18px', borderRadius: '10px', border: `1px solid ${colors.border}`, background: 'none', color: colors.textSecondary, cursor: 'pointer', fontSize: '14px', fontWeight: 600 }}>
                Volver
              </button>
              <button onClick={() => handleSend(false)} disabled={sending}
                style={{ padding: '14px 18px', borderRadius: '10px', border: `1px solid ${colors.border}`, background: 'none', color: colors.textSecondary, cursor: 'pointer', fontSize: '14px', fontWeight: 600 }}>
                Asignar sin notificar
              </button>
              <button onClick={() => handleSend(true)} disabled={sending} style={{ ...s.btn, flex: 1, gap: '8px', fontSize: '15px', padding: '14px' }}>
                <Send size={16} />
                {sending ? 'Enviando...' : optRoutes.length > 1 ? `Enviar ${optRoutes.length} rutas` : 'Enviar al repartidor'}
              </button>
            </div>
          </div>
        )}
      </div>
      {locationOrder && <DeliveryLocationDialog order={locationOrder} colors={colors}
        onSaved={step === 'assign' ? saveOptimizedLocation : applyLocation} onClose={() => setLocationOrder(null)} />}
      {cashLocation && <DeliveryLocationDialog cashCollectionId={cashLocation.id} colors={colors}
        order={{ fullAddress: cashLocation.destination, customerName: cashLocation.customer_name }}
        onSaved={collection => setCashCollections(previous => previous.map(visit => visit.id === collection.id ? collection : visit))}
        onClose={() => setCashLocation(null)} />}
    </div>
  );
}

// ─── Tab: Historial de rutas ─────────────────────────────────────────────────

// ─── DESPACHOS: qué entregó el repartidor, por día ───────────────────────────
//
// Una fila por parada: estado que dejó el repartidor, hora, medio de pago y
// situación de cobranza. Agrupado por día con totales. Filtros por rango,
// repartidor, medio de pago y estado. Exporta CSV.

const CLP = n => `$${Math.round(Number(n) || 0).toLocaleString('es-CL')}`;

const CHARGE_TEMPLATE_NAMES = new Set(['cobro_transferencia']);
const deliveryDateLabel = row => row?.day
  ? new Date(`${row.day}T12:00:00`).toLocaleDateString('es-CL', { day: 'numeric', month: 'long', year: 'numeric' })
  : 'fecha no registrada';
const chargeOrderReference = row => `${row?.order_label || `#${row?.order_id}`} (entregado el ${deliveryDateLabel(row)})`;

// Rellena el cuerpo (BODY) del template de cobranza aprobado con los datos
// reales. {{2}} lleva pedido + fecha, sin cambiar el template aprobado en Meta.
function fillTemplateBody(tpl, row, bank) {
  const body = (tpl?.components || []).find(c => String(c.type || '').toUpperCase() === 'BODY');
  const text = body?.text || '';
  if (!text) return '(Este template no tiene texto de cuerpo para previsualizar.)';
  const rawFirst = String(row?.customer_name || '').trim().split(/\s+/)[0];
  const first = rawFirst ? (rawFirst.charAt(0).toUpperCase() + rawFirst.slice(1).toLowerCase()) : 'Hola';
  const vals = { '1': first, '2': chargeOrderReference(row), '3': CLP(row?.total || 0), '4': bank || '-' };
  return text.replace(/\{\{(\d+)\}\}/g, (_, n) => (vals[n] != null ? vals[n] : `{{${n}}}`));
}
const isoDay = d => new Date(d).toLocaleDateString('sv-SE', { timeZone: 'America/Santiago' });
const PERIOD_VIEWS = [
  { key: 'day', label: 'Día' },
  { key: 'week', label: 'Semana' },
  { key: 'month', label: 'Mes' },
  { key: 'year', label: 'Año' },
];

function localDate(day) {
  return new Date(`${day}T12:00:00`);
}

function dateISO(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function weekStart(date) {
  const result = new Date(date);
  const weekday = result.getDay() || 7;
  result.setDate(result.getDate() - weekday + 1);
  return result;
}

function rangeForView(view, now = new Date()) {
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12);
  const start = new Date(end);
  if (view === 'day') start.setDate(start.getDate() - 6);
  if (view === 'week') {
    start.setTime(weekStart(end).getTime());
    start.setDate(start.getDate() - 11 * 7);
  }
  if (view === 'month') start.setFullYear(start.getFullYear() - 1, start.getMonth() + 1, 1);
  if (view === 'year') start.setFullYear(start.getFullYear() - 4, 0, 1);
  return { from: dateISO(start), to: dateISO(end) };
}

function periodForDay(day, view) {
  const date = localDate(day);
  if (view === 'week') {
    const start = weekStart(date);
    const end = new Date(start); end.setDate(end.getDate() + 6);
    return { key: dateISO(start), start: dateISO(start), end: dateISO(end) };
  }
  if (view === 'month') {
    const start = new Date(date.getFullYear(), date.getMonth(), 1, 12);
    const end = new Date(date.getFullYear(), date.getMonth() + 1, 0, 12);
    return { key: dateISO(start).slice(0, 7), start: dateISO(start), end: dateISO(end) };
  }
  const start = new Date(date.getFullYear(), 0, 1, 12);
  const end = new Date(date.getFullYear(), 11, 31, 12);
  return { key: String(date.getFullYear()), start: dateISO(start), end: dateISO(end) };
}

function periodLabel(period, view) {
  const start = localDate(period.start);
  if (view === 'week') {
    const end = localDate(period.end);
    const left = start.toLocaleDateString('es-CL', { day: 'numeric', month: 'short' });
    const right = end.toLocaleDateString('es-CL', { day: 'numeric', month: 'short', year: 'numeric' });
    return `Semana ${left} – ${right}`;
  }
  if (view === 'month') return start.toLocaleDateString('es-CL', { month: 'long', year: 'numeric' });
  return `Año ${start.getFullYear()}`;
}
const PAY_META = {
  prepaid:       { label: 'Pagado antes de la entrega', icon: '✓', color: '#22c55e' },
  efectivo:      { label: 'Efectivo',      icon: '💵', color: '#22c55e' },
  transferencia: { label: 'Transferencia', icon: '🏦', color: '#38bdf8' },
  mixto:         { label: 'Efectivo + transferencia', icon: '💵🏦', color: '#a78bfa' },
  tarjeta_debito:  { label: 'Tarjeta de débito', icon: '💳', color: '#a78bfa' },
  tarjeta_credito: { label: 'Tarjeta de crédito', icon: '💳', color: '#a78bfa' },
  otro:          { label: 'Otro',          icon: '💳', color: '#a78bfa' },
};
const STOP_META = {
  entregado: { label: 'Entregado',    color: '#2dd4bf' },
  partial:   { label: 'Entrega parcial', color: '#f59e0b' },
  cancelled: { label: 'Cancelado',    color: '#f87171' },
  postponed: { label: 'Reprogramado', color: '#a78bfa' },
  not_delivered: { label: 'Sin entrega', color: '#38bdf8' },
  pending:   { label: 'Pendiente',    color: '#fb923c' },
};

function chargeInfo(row) {
  if (!['entregado', 'partial'].includes(row.status)) return null;
  if (row.paid) return { label: 'Pagado', color: '#22c55e', icon: '✅' };
  if (row.cash_balance > 0) return { label: `Saldo pendiente ${CLP(row.cash_balance)}`, color: '#fbbf24', icon: '💵' };
  if (row.payment_method === 'efectivo') return { label: 'Efectivo al entregar', color: '#22c55e', icon: '💵' };
  if (!['transferencia', 'mixto'].includes(row.payment_method)) return null;
  if (['pending', 'pre_verified'].includes(row.proof_status)) {
    return { label: 'Transferencia por verificar', color: '#a78bfa', icon: '🔎' };
  }
  const state = row.charge?.status;
  if (state === 'failed') return { label: `Cobro no enviado${row.charge.error?.code ? ` (${row.charge.error.code})` : ''} — reintentar`, color: '#f87171', icon: '⚠️' };
  if (state === 'pending' || state === 'sent') return { label: 'Cobro pendiente de entrega', color: '#fbbf24', icon: '⏳' };
  if (state === 'unknown') return { label: 'Envío anterior sin verificar', color: '#fbbf24', icon: '⚠️' };
  if (state === 'delivered' || state === 'read') return { label: `Avisado ${row.charge?.count || 1} ${(row.charge?.count || 1) === 1 ? 'vez' : 'veces'} · pago sin confirmar`, color: '#38bdf8', icon: '💬' };
  if (row.charge?.pending) return { label: 'Cobro NO enviado — por cobrar', color: '#f87171', icon: '⚠️' };
  return { label: 'Transferencia', color: '#38bdf8', icon: '🏦' };
}

function DispatchCashDialog({ order, colors, today, onClose, onSaved }) {
  const dialog = useRef(null);
  const saving = useRef(false);
  const total = Number(order.total) + (order.status === 'partial' ? Number(order.extra_total || 0) : 0);
  const [amount, setAmount] = useState(String(order.payment_cash_amount ?? total));
  const [date, setDate] = useState(order.cash_paid_on || order.day);
  const [receiver, setReceiver] = useState(String(order.cash_receiver_id || order.driver_user_id || ''));
  const [receivers, setReceivers] = useState([]);
  const [agreedPrice, setAgreedPrice] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const cash = Number(amount);
  const valid = /^[0-9]+$/.test(amount) && Number.isSafeInteger(cash) && cash <= total
    && (!agreedPrice || cash > 0) && receiver && date && reason.trim();
  useEffect(() => {
    dialog.current.showModal();
    let active = true;
    api.get('/payment-proofs/accounts/installments/receivers').then(({ data }) => {
      if (active) setReceivers(data.receivers || []);
    }).catch(() => { if (active) setError('No se pudo cargar el equipo. Cierra el formulario e inténtalo de nuevo.'); });
    return () => { active = false; };
  }, []);

  async function save(event) {
    event.preventDefault();
    if (!valid || saving.current) return;
    saving.current = true;
    setBusy(true);
    setError('');
    try {
      await api.patch(`/delivery/routes/${order.route_id}/correct-stop-payment`, {
        stopKey: order.stop_key, paymentMethod: 'efectivo', previousPaymentMethod: order.payment_method,
        paymentCashAmount: cash, expectedTotal: total, cashPaidOn: date,
        receivedBy: Number(receiver), agreedPrice, reason,
      });
      onSaved();
    } catch (err) {
      setError(err.response?.data?.error || 'No se pudo guardar la corrección.');
      saving.current = false;
      setBusy(false);
    }
  }

  return <dialog ref={dialog} aria-labelledby="dispatch-cash-title"
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}
    style={{ padding: 20, borderRadius: 12, width: 'min(420px, 95vw)', border: `1px solid ${colors.border}`, background: colors.bgPanel, color: colors.textPrimary }}>
    <form onSubmit={save} style={{ display: 'grid', gap: 12 }}>
      <h3 id="dispatch-cash-title">Corregir efectivo {order.order_label}</h3>
      <p>{order.customer_name} · Total actual {CLP(total)}</p>
      <label>Efectivo recibido <input disabled={busy} required inputMode="numeric" pattern="[0-9]+"
        value={amount} onChange={e => setAmount(e.target.value)} /></label>
      <label>Fecha de recepción <input disabled={busy} required type="date" max={today}
        value={date} onChange={e => setDate(e.target.value)} /></label>
      <label>Recibido por <select disabled={busy} required value={receiver} onChange={e => setReceiver(e.target.value)}>
        <option value="">Selecciona una persona</option>
        {receivers.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}
      </select></label>
      {order.status === 'entregado' && <label><input disabled={busy} type="checkbox"
        checked={agreedPrice} onChange={e => setAgreedPrice(e.target.checked)} /> El efectivo recibido era el precio acordado</label>}
      <label>Motivo <input disabled={busy} required maxLength={300} value={reason} onChange={e => setReason(e.target.value)} /></label>
      <p>Total final {CLP(agreedPrice ? cash : total)} · Saldo pendiente {CLP(agreedPrice ? 0 : Math.max(0, total - cash))}</p>
      {error && <p role="alert">{error}</p>}
      <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
        <button type="button" disabled={busy} onClick={onClose}>Cancelar</button>
        <button type="submit" disabled={busy || !valid || !receivers.some(person => String(person.id) === receiver)}>
          {busy ? 'Guardando…' : 'Guardar corrección'}
        </button>
      </div>
    </form>
  </dialog>;
}

function DespachosRepartos({ colors, onBuildRoute }) {
  const [scheduledCashVisits, setScheduledCashVisits] = useState([]);
  const [pendingCashVisits, setPendingCashVisits] = useState([]);
  const today = isoDay(new Date());
  const weekAgo = isoDay(Date.now() - 6 * 86400000);
  const [viewMode, setViewMode] = useState('day');
  const [from,    setFrom]    = useState(weekAgo);
  const [to,      setTo]      = useState(today);
  const [driver,  setDriver]  = useState('');
  const [pay,     setPay]     = useState('');
  const [status,  setStatus]  = useState('');
  const [drivers, setDrivers] = useState([]);
  const [rows,    setRows]    = useState([]);
  const [expenses, setExpenses] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error,   setError]   = useState(null);
  const [openDays, setOpenDays] = useState({});
  const [openPeriods, setOpenPeriods] = useState({});
  const [debtTooltip, setDebtTooltip] = useState(null);
  const [charging, setCharging] = useState('');   // día que está enviando cobros
  const [chargeMsg, setChargeMsg] = useState(null);
  const [locationNotices, setLocationNotices] = useState({});
  const [chargeModal, setChargeModal] = useState(null);   // { day, rows } — modal de cobro
  const [chargeTpls,  setChargeTpls]  = useState([]);     // templates aprobados
  const [chargeTpl,   setChargeTpl]   = useState('');     // template elegido
  const [chargeBank,  setChargeBank]  = useState('');     // datos bancarios ({{4}})
  const [chargeIdx,   setChargeIdx]   = useState(0);      // destinatario en la vista previa
  const [chargeSel,   setChargeSel]   = useState(new Set());  // stop_keys a los que SI se cobra
  const [cashOrder, setCashOrder] = useState(null);
  const [payBusy,     setPayBusy]     = useState('');     // stop_key cuyo medio de pago se está guardando
  const [editTot,     setEditTot]     = useState(null);   // stop_key con el total en edición
  const [editTotVal,  setEditTotVal]  = useState('');
  const [canEditItems, setCanEditItems] = useState(false);  // módulo edit_delivered_items
  const [itemsModal, setItemsModal] = useState(null);  // { source, id, name, label }
  const [itemRows,   setItemRows]   = useState(null);  // null = cargando
  const [itemsBusy,  setItemsBusy]  = useState(false);
  const [itemsCatalog, setItemsCatalog] = useState([]);
  const [itemsDeliveryFee, setItemsDeliveryFee] = useState(0);
  const [itemsLoadError, setItemsLoadError] = useState('');

  useEffect(() => {
    api.get('/delivery/drivers').then(r => setDrivers(r.data.drivers || [])).catch(() => {});
    api.get('/settings/modules').then(r => setCanEditItems(!!(r.data?.modules?.edit_delivered_items))).catch(() => {});
  }, []);

  async function verifyCharges(d, ev) {
    ev.stopPropagation(); setCharging(d.day);
    const selection = d.rows.filter(r => r.charge?.pending && ['unknown','pending','sent'].includes(r.charge?.status)).map(r => ({ source: r.source, id: r.order_id }));
    const unique = [...new Map(selection.map(o => [`${o.source}_${o.id}`,o])).values()];
    let results = [];
    try {
      for (let i=0; i<unique.length; i+=5) {
        const {data} = await api.post('/orders/verify-charges', {orders: unique.slice(i,i+5)}, {timeout:60000});
        results = results.concat(data.results || []);
        if (data.results?.some(r => r.error)) break;
      }
      const failed = results.filter(r => r.status === 'failed').length;
      const delivered = results.filter(r => ['delivered','read'].includes(r.status)).length;
      setChargeMsg({day:d.day,text:`Verificados: ${failed} fallidos listos para reintentar, ${delivered} entregados. Los demás siguen sin confirmación. No se envió ningún mensaje.`,ok:true});
      load();
    } catch(e) { setChargeMsg({day:d.day,text:e.response?.data?.error || 'No se pudo verificar. No se reenvió.',ok:false}); }
    finally { setCharging(''); }
  }

  // Abre el modal de cobro: elige template y muestra la vista previa antes de enviar.
  async function openChargeModal(d, ev) {
    ev?.stopPropagation?.();
    const pend = (d.rows || []).filter(r =>
      ['entregado', 'partial'].includes(r.status) && ['transferencia', 'mixto'].includes(r.payment_method) && r.charge?.actionable
    );
    if (!pend.length) return;
    setChargeModal({ day: d.day, rows: pend });
    setChargeIdx(0); setChargeMsg(null);
    setChargeSel(new Set(pend.map(r => r.stop_key)));
    try {
      const [tplRes, cfgRes] = await Promise.all([
        api.get('/templates').catch(() => ({ data: { data: [] } })),
        api.get('/settings/charge-settings').catch(() => ({ data: {} })),
      ]);
      const all = tplRes.data?.data || tplRes.data || [];
      // Otros templates aprobados (promos, reenganche, etc.) tienen variables
      // incompatibles y no deben poder elegirse por accidente para cobranza.
      const approved = all.filter(t => t.status === 'APPROVED' && CHARGE_TEMPLATE_NAMES.has(t.name));
      setChargeTpls(approved);
      const cfg = cfgRes.data?.settings || cfgRes.data?.data || cfgRes.data || {};
      setChargeBank(cfg.bankDetails || '');
      const def = cfg.waTemplate && approved.some(t => t.name === cfg.waTemplate)
        ? cfg.waTemplate : (approved[0]?.name || '');
      setChargeTpl(def);
    } catch { /* si falla, el modal igual permite enviar con el template de Ajustes */ }
  }

  // Envía el cobro con el template elegido (o el de Ajustes si no hay lista).
  async function doCharge() {
    if (!chargeModal) return;
    const day = chargeModal.day;
    const orders = (chargeModal.rows || [])
      .filter(r => chargeSel.has(r.stop_key))
      .map(r => ({ source: r.source, id: r.order_id }));
    if (!orders.length) { setChargeMsg({ day, text: 'Selecciona al menos un cliente', ok: false }); return; }
    setCharging(day);
    try {
      const { data } = await api.post('/orders/send-charge', { orders, template: chargeTpl || undefined });
      const sent = data.sent || 0, failed = data.failed || 0;
      setChargeMsg({ day, text: failed === 0 ? `${sent} solicitud(es) aceptada(s); pendientes de confirmación de entrega` : `${sent} aceptados, ${failed} no enviados. ${data.results?.find(r => r.error)?.error || 'Revisa el estado de cada cobro.'}`, ok: failed === 0 });
      load();
    } catch (e) {
      setChargeMsg({ day, text: e.response?.data?.error || 'Error enviando los cobros', ok: false });
    } finally { setCharging(''); setChargeModal(null); }
  }

  // Cambiar a mano el medio de pago de un pedido desde la tabla (corrige si el
  // repartidor se equivocó). Refresca para recalcular pagos y cobranza.
  async function changePay(r, method) {
    if (['tarjeta_debito', 'tarjeta_credito'].includes(method) &&
        !window.confirm('¿La transacción con tarjeta fue aprobada?')) return;
    const total = Math.round(Number(r.total) || 0);
    let paymentCashAmount = method === 'efectivo' ? total : 0;
    let paymentTransferAmount = method === 'transferencia' ? total : 0;
    if (method === 'mixto') {
      const entered = window.prompt(`Total ${CLP(total)}. ¿Cuánto pagó en efectivo? La diferencia quedará como transferencia.`, String(r.payment_cash_amount || ''));
      if (entered === null) return;
      paymentCashAmount = Math.round(Number(String(entered).replace(/[^0-9]/g, '')));
      paymentTransferAmount = total - paymentCashAmount;
      if (paymentCashAmount <= 0 || paymentTransferAmount <= 0) {
        alert('El monto en efectivo debe ser mayor a $0 y menor que el total del pedido.');
        return;
      }
    }
    setPayBusy(r.stop_key);
    try {
      // El pago que se ve en Despachos viene de la ruta (stop_payments), no de
      // la tabla orders. Hay que actualizar la parada de la ruta y además
      // reconciliar el pedido (estado de pago / cobranza).
      const payload = { paymentMethod: method, paymentCashAmount, paymentTransferAmount };
      await api.patch('/orders/payment-method', { source: r.source, id: r.order_id, ...payload });
      if (r.route_id) {
        await api.patch(`/delivery/routes/${r.route_id}/stop-payment`, { stopKey: r.stop_key, ...payload });
      }
      load();
    } catch (e) {
      alert(e.response?.data?.error || 'No se pudo cambiar el medio de pago');
    } finally { setPayBusy(''); }
  }

  // Corrige el monto real del pedido (lo entregado != lo pedido). Afecta el cobro y los totales.
  async function saveTotal(r) {
    const v = Math.round(Number(editTotVal));
    setEditTot(null);
    if (!Number.isFinite(v) || v < 0 || v === Math.round(r.total || 0)) return;
    try {
      const { data } = await api.patch('/orders/adjust-total', { source: r.source, id: r.order_id, total: v });
      alertOrderEditNotification(data.notification);
      load();
    } catch (e) {
      alert(e.response?.data?.error || 'No se pudo corregir el monto');
    }
  }

  // Editor de productos entregados (recalcula total). Bajo el modulo edit_delivered_items.
  function openItems(r) {
    if (!canEditItems || !r.can_edit_products) return;
    setItemRows(null);
    setItemsCatalog([]);
    setItemsDeliveryFee(0);
    setItemsLoadError('');
    setItemsModal({ source: r.source, id: r.order_id, name: r.customer_name || 'cliente', label: r.order_label || '' });
  }

  useEffect(() => {
    if (!itemsModal) return undefined;

    let cancelled = false;
    const { source, id } = itemsModal;
    api.get('/orders/order-items', { params: { source, id, includeCatalog: '1' } })
      .then(({ data }) => {
        if (cancelled) return;
        setItemsCatalog(data.products || []);
        setItemsDeliveryFee(Number(data.deliveryFee) || 0);
        setItemRows(data.items || []);
      })
      .catch(error => {
        if (!cancelled) setItemsLoadError(error.response?.data?.error || 'No se pudo cargar el pedido y su catálogo.');
      });

    return () => { cancelled = true; };
  }, [itemsModal]);

  const setItem = (i, patch) => setItemRows(prev => prev.map((it, k) => k === i ? { ...it, ...patch } : it));
  function selectItemProduct(index, productId) {
    const product = itemsCatalog.find(option => String(option.id) === productId);
    if (product) setItem(index, { name: product.title, price: Number(product.price) || 0 });
  }
  const removeItem = (i) => setItemRows(prev => prev.filter((_, k) => k !== i));
  const addItem = () => setItemRows(prev => [...(prev || []), { name: '', quantity: 1, price: 0, extra: true }]);
  async function saveItems() {
    if (!itemsModal || !itemRows) return;
    setItemsBusy(true);
    try {
      const { data } = await api.patch('/orders/set-items', { source: itemsModal.source, id: itemsModal.id, items: itemRows });
      alertOrderEditNotification(data.notification);
      if (data.checklistReset) alert(`Se actualizaron ${data.syncedRoutes} ruta(s) sin iniciar y se reinició su checklist de carga.`);
      setItemsModal(null); setItemRows(null); load();
    } catch (e) {
      alert(e.response?.data?.error || 'No se pudo guardar');
      if (e.response?.status === 409) {
        setItemsModal(null);
        setItemRows(null);
        load();
      }
    } finally { setItemsBusy(false); }
  }

  const load = useCallback(() => {
    setLoading(true); setError(null);
    const q = new URLSearchParams({ from, to });
    if (driver) q.set('driver', driver);
    Promise.all([
      api.get(`/delivery/dispatches?${q.toString()}`),
      api.get(`/delivery/expenses?from=${from}&to=${to}`).catch(() => ({ data: { expenses: [] } })),
      api.get('/delivery/cash-collections/pending'),
    ])
      .then(([disp, exp, cashVisits]) => {
        setRows(disp.data.rows || []);
        setScheduledCashVisits(disp.data.cashCollections || []);
        setExpenses(exp.data.expenses || []);
        setPendingCashVisits(cashVisits.data.collections || []);
      })
      .catch(e => setError(e.response?.data?.error || e.message))
      .finally(() => setLoading(false));
  }, [from, to, driver]);

  useEffect(() => { load(); }, [load]);

  function changeViewMode(next) {
    const range = rangeForView(next);
    setViewMode(next);
    setFrom(range.from);
    setTo(range.to);
    setOpenPeriods({});
    setOpenDays({});
  }

  function showDay(day) {
    setViewMode('day');
    setFrom(day);
    setTo(day);
    setOpenDays({ [day]: true });
  }

  const filtered = rows.filter(r =>
    (!pay    || r.payment_method === pay) &&
    (!status || r.status === status)
  );

  const visibleCashVisits = (!pay || pay === 'efectivo')
    ? scheduledCashVisits.filter(visit => !status || (status === 'pending' && visit.status === 'pending'))
    : [];

  // Agrupar por día (más reciente primero) con totales
  const days = [];
  const byDay = {};
  for (const r of filtered) {
    if (!byDay[r.day]) { byDay[r.day] = { day: r.day, rows: [], entregados: 0, parciales: 0, cancelados: 0, sinEntrega: 0, reprogramados: 0, pendientes: 0, efectivo: 0, transferencia: 0, tarjeta: 0, pagado: 0, porVerificar: 0, otro: 0, cobrosEnviados: 0, cobrosPendientes: 0, cobrosSinConfirmar: 0, sinPagoConfirmado: 0, cobrosAccionables: 0, extras: 0, deudaEmpresa: 0, deudaPersonal: 0, deudoresEmpresa: [], deudoresPersonal: [] }; days.push(byDay[r.day]); }
    const d = byDay[r.day];
    d.rows.push(r);
    if (['entregado', 'partial'].includes(r.status)) {
      if (r.status === 'partial') d.parciales++;
      else d.entregados++;
      // El total del pedido ya incorpora las ventas extra guardadas en reparto.
      const amount = (Number(r.total) || 0) + (r.status === 'partial' ? (Number(r.extra_total) || 0) : 0);
      const cashAmount = Number(r.payment_cash_amount ?? (r.payment_method === 'efectivo' ? amount : 0));
      const transferAmount = Number(r.payment_transfer_amount) || (r.payment_method === 'transferencia' ? amount : 0);
      if (r.payment_method === 'efectivo' || r.payment_method === 'mixto') d.efectivo += cashAmount;
      if (r.payment_method === 'transferencia' || r.payment_method === 'mixto') d.transferencia += transferAmount;
      if (['tarjeta_debito', 'tarjeta_credito'].includes(r.payment_method) && r.paid) d.tarjeta += amount;
      if (r.payment_method === 'otro') d.otro += amount;
      // "Pagado" en este informe corresponde solo a transferencias ya
      // confirmadas. El efectivo tiene su propia columna y no se mezcla aquí.
      if (['transferencia', 'mixto'].includes(r.payment_method) && r.paid) d.pagado += transferAmount;
      if (['transferencia', 'mixto'].includes(r.payment_method) && !r.paid && ['pending', 'pre_verified'].includes(r.proof_status)) d.porVerificar += transferAmount;
      if (['transferencia', 'mixto'].includes(r.payment_method)) {
        if (r.charge?.pending) d.sinPagoConfirmado++;
        if (r.charge?.actionable) d.cobrosAccionables++;
        if (['delivered', 'read'].includes(r.charge?.status)) d.cobrosEnviados++;
        else if (r.charge?.retryable) d.cobrosPendientes++;
        else if (['unknown','pending','sent'].includes(r.charge?.status)) d.cobrosSinConfirmar++;
        if (!r.paid) {
          const debt = transferAmount;
          const debtor = { name: r.customer_name || 'Sin nombre', order: r.order_label, amount: debt, phone: r.phone || '' };
          if (r.client_type === 'empresa') {
            d.deudaEmpresa += debt;
            d.deudoresEmpresa.push(debtor);
          } else {
            d.deudaPersonal += debt;
            d.deudoresPersonal.push(debtor);
          }
        }
      }
      d.extras += r.extra_total || 0;
    } else if (r.status === 'cancelled') d.cancelados++;
    else if (r.status === 'not_delivered') d.sinEntrega++;
    else if (r.status === 'postponed') d.reprogramados++;
    else d.pendientes++;
  }

  // ── Gastos del repartidor por día (mismo rango y filtro de repartidor) ──
  const clDay = ts => { try { return new Date(ts).toLocaleDateString('sv-SE', { timeZone: 'America/Santiago' }); } catch { return String(ts || '').slice(0, 10); } };
  const gastosByDay = {};
  let gastosTotal = 0;
  for (const e of expenses) {
    if (driver && String(e.driver_user_id) !== String(driver)) continue;   // respeta el filtro de repartidor
    const day = clDay(e.created_at);
    const amt = Number(e.amount) || 0;
    gastosByDay[day] = (gastosByDay[day] || 0) + amt;
    gastosTotal += amt;
  }
  for (const d of days) d.gastos = gastosByDay[d.day] || 0;

  const periods = [];
  if (viewMode !== 'day') {
    const byPeriod = {};
    for (const d of days) {
      const identity = periodForDay(d.day, viewMode);
      if (!byPeriod[identity.key]) {
        byPeriod[identity.key] = {
          ...identity, days: [], rows: 0, entregados: 0, parciales: 0, cancelados: 0, sinEntrega: 0,
          reprogramados: 0, pendientes: 0, efectivo: 0, transferencia: 0, tarjeta: 0, pagado: 0, porVerificar: 0,
          cobrosEnviados: 0, cobrosPendientes: 0, deudaEmpresa: 0, deudaPersonal: 0,
          extras: 0, gastos: 0,
        };
        periods.push(byPeriod[identity.key]);
      }
      const p = byPeriod[identity.key];
      p.days.push(d);
      p.rows += d.rows.length;
      for (const field of ['entregados','parciales','cancelados','sinEntrega','reprogramados','pendientes','efectivo','transferencia','tarjeta','pagado','porVerificar','cobrosEnviados','cobrosPendientes','deudaEmpresa','deudaPersonal','extras','gastos']) {
        p[field] += Number(d[field]) || 0;
      }
    }
  }

  const totals = days.reduce((t, d) => ({
    entregados: t.entregados + d.entregados, parciales: t.parciales + d.parciales, cancelados: t.cancelados + d.cancelados, sinEntrega: t.sinEntrega + d.sinEntrega,
    efectivo: t.efectivo + d.efectivo, transferencia: t.transferencia + d.transferencia, tarjeta: t.tarjeta + d.tarjeta, pagado: t.pagado + d.pagado, porVerificar: t.porVerificar + d.porVerificar,
    cobrosEnviados: t.cobrosEnviados + d.cobrosEnviados, cobrosPendientes: t.cobrosPendientes + d.cobrosPendientes,
    deudaEmpresa: t.deudaEmpresa + d.deudaEmpresa, deudaPersonal: t.deudaPersonal + d.deudaPersonal,
    sinPagoConfirmado: t.sinPagoConfirmado + d.sinPagoConfirmado,
  }), { entregados: 0, parciales: 0, cancelados: 0, sinEntrega: 0, efectivo: 0, transferencia: 0, tarjeta: 0, pagado: 0, porVerificar: 0, cobrosEnviados: 0, cobrosPendientes: 0, deudaEmpresa: 0, deudaPersonal: 0, sinPagoConfirmado: 0 });
  totals.gastos = gastosTotal;
  // La venta se reconoce al entregar el pedido, no al verificar el pago.
  // Incluye personas y empresas; solo separa el medio de pago.
  totals.ingresoTotal = totals.efectivo + totals.transferencia + totals.tarjeta;
  totals.cuentasPorCobrar = totals.deudaEmpresa + totals.deudaPersonal;
  totals.cobradoConfirmado = totals.efectivo + totals.pagado;
  totals.netoEfectivo = totals.efectivo - gastosTotal;   // efectivo recaudado menos lo que gastó el repartidor

  const dayLabel = day => new Date(day + 'T12:00:00').toLocaleDateString('es-CL', { weekday: 'long', day: 'numeric', month: 'long' });
  const timeOf = r => new Date(r.at).toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Santiago' });

  function exportCSV() {
    const head = ['Fecha', 'Hora', 'Repartidor', 'Ruta', 'Pedido', 'Cliente', 'Tipo de cliente', 'Teléfono', 'Dirección', 'Casa / Depto.', 'Descripción o referencia', 'Entregado', 'Pendiente', 'Próxima entrega', 'Estado', 'Medio de pago', 'Efectivo', 'Transferencia', 'Total entregado', 'Extras', 'Cobro', 'Nota'];
    const lines = filtered.map(r => [
      r.day, r.time_is_exact ? timeOf(r) : '', r.driver_name || '', r.route_name, r.order_label, r.customer_name || '', r.client_type === 'empresa' ? 'Empresa' : 'Persona natural', r.phone || '',
      r.address || '', r.address2 || '', r.addressDescription || '', (r.items || []).map(i => `${i.quantity}x ${i.name}`).join(' | '),
      (r.pending_items || []).map(i => `${i.quantity}x ${i.name}`).join(' | '), r.remainder_delivery_date || '',
      STOP_META[r.status]?.label || r.status, PAY_META[r.payment_method]?.label || '',
      Math.round(r.payment_cash_amount || 0), Math.round(r.payment_transfer_amount || 0),
      Math.round(r.total || 0), Math.round(r.extra_total || 0), chargeInfo(r)?.label || '', r.note || '',
    ].map(v => `"${String(v).replace(/"/g, '""')}"`).join(';'));
    const blob = new Blob(['﻿' + [head.join(';'), ...lines].join('\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = `despachos_${from}_${to}.csv`; a.click();
    URL.revokeObjectURL(a.href);
  }

  const inp = ui.input(colors, { padding: '6px 9px', backgroundColor: colors.bgCard, fontSize: '12px' });
  const chip = (text, color) => (
    <span style={ui.chip(colors, color)}>{text}</span>
  );
  const debtAmount = (total, company, personal) => {
    const hasDebt = total > 0;
    return (
      <span
        onMouseEnter={event => {
          if (!hasDebt) return;
          const rect = event.currentTarget.getBoundingClientRect();
          const above = rect.bottom + 92 > window.innerHeight;
          setDebtTooltip({
            company, personal,
            left: Math.max(10, Math.min(rect.right - 210, window.innerWidth - 220)),
            top: above ? Math.max(10, rect.top - 82) : rect.bottom + 7,
          });
        }}
        onMouseLeave={() => setDebtTooltip(null)}
        style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', cursor: hasDebt ? 'help' : 'default', borderBottom: hasDebt ? '1px dotted currentColor' : 'none' }}>
        {CLP(total)}{hasDebt && <span style={{ fontSize: '9px', opacity: 0.75 }}>ⓘ</span>}
      </span>
    );
  };

  return (
    <div style={{ flex: 1, minHeight: 0, height: '100%', overflowY: 'auto', padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
      <ReturnsPanel colors={colors} dispatch/>
      {/* Vista y período sugerido */}
      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
        <span style={{ fontSize: '12px', color: colors.textSecondary, fontWeight: 700 }}>Ver por</span>
        <div style={{ display: 'inline-flex', padding: '3px', border: `1px solid ${colors.border}`, borderRadius: '9px', background: colors.bgCard }}>
          {PERIOD_VIEWS.map(option => {
            const active = viewMode === option.key;
            return (
              <button key={option.key} onClick={() => changeViewMode(option.key)}
                style={{ border: 'none', borderRadius: '7px', padding: '6px 12px', cursor: 'pointer', fontSize: '12px', fontWeight: active ? 800 : 600, background: active ? colors.green : 'transparent', color: active ? '#06281f' : colors.textSecondary }}>
                {option.label}
              </button>
            );
          })}
        </div>
        <span style={{ color: colors.textMuted, fontSize: '11px' }}>
          {viewMode === 'day' && 'Últimos 7 días'}
          {viewMode === 'week' && 'Últimas 12 semanas'}
          {viewMode === 'month' && 'Últimos 12 meses'}
          {viewMode === 'year' && 'Últimos 5 años'}
        </span>
      </div>

      {/* Filtros */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
        <label style={{ fontSize: '11px', color: colors.textMuted }}>Desde</label>
        <input type="date" value={from} max={to} onChange={e => setFrom(e.target.value)} style={inp} />
        <label style={{ fontSize: '11px', color: colors.textMuted }}>Hasta</label>
        <input type="date" value={to} min={from} max={today} onChange={e => setTo(e.target.value)} style={inp} />
        <select value={driver} onChange={e => setDriver(e.target.value)} style={inp}>
          <option value="">Todos los repartidores</option>
          {drivers.map(d => <option key={d.id} value={d.id}>{d.name || d.email}</option>)}
        </select>
        <select value={pay} onChange={e => setPay(e.target.value)} style={inp}>
          <option value="">Todo medio de pago</option>
          <option value="efectivo">💵 Efectivo</option>
          <option value="transferencia">🏦 Transferencia</option>
          <option value="mixto">💵🏦 Efectivo + transferencia</option>
          <option value="tarjeta_debito">Tarjeta de débito</option>
          <option value="tarjeta_credito">Tarjeta de crédito</option>
          <option value="otro">Otro</option>
        </select>
        <select value={status} onChange={e => setStatus(e.target.value)} style={inp}>
          <option value="">Todos los estados</option>
          <option value="entregado">Entregado</option>
          <option value="partial">Entrega parcial</option>
          <option value="cancelled">Cancelado</option>
          <option value="postponed">Reprogramado</option>
          <option value="not_delivered">Sin entrega</option>
          <option value="pending">Pendiente</option>
        </select>
        <div style={{ flex: 1 }} />
        <button onClick={load} title="Actualizar" style={{ ...inp, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '4px' }}><RotateCcw size={12} /></button>
        <button onClick={exportCSV} disabled={!filtered.length} style={{ ...inp, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: '5px', color: colors.green }}><Download size={12} /> CSV</button>
      </div>

      {pendingCashVisits.length > 0 && <section aria-label="Pedidos de cobro pendientes" style={{ display:'grid',
        gap:8, border:`1px solid ${colors.border}`, borderRadius:10, padding:12, color:colors.textPrimary }}>
        <div style={{ display:'flex', gap:10, justifyContent:'space-between', alignItems:'center' }}>
          <strong>Pedidos de cobro pendientes</strong>
          <button type="button" style={ui.btn(colors, 'secondary')} onClick={onBuildRoute}>Armar reparto</button>
        </div>
        {pendingCashVisits.map(visit => <div key={visit.id} style={{ display:'grid', gap:3 }}>
          <span>{visit.customer_name} · {visit.order_label} · <strong>{CLP(visit.scheduled_balance)}</strong></span>
          <span style={{ color:colors.textSecondary, fontSize:12 }}>{visit.status === 'transfer_review' ? 'Transferencia en revisión · No cobrar' : 'Cobro en efectivo · Pendiente de ruta'} · {visit.destination}</span>
        </div>)}
      </section>}
      {visibleCashVisits.length > 0 && <section aria-label="Cobros en efectivo en repartos" style={{ display: 'grid', gap: 8, color: colors.textPrimary }}>
        <strong>Cobros en efectivo en repartos ({visibleCashVisits.length})</strong>
        {visibleCashVisits.map(visit => <CashCollectionCard key={visit.id} visit={visit} colors={colors} />)}
      </section>}
      {/* Totales del período */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
        {chip(`${totals.entregados} entregados`, '#2dd4bf')}
        {totals.parciales > 0 && chip(`${totals.parciales} entregas parciales`, '#f59e0b')}
        {totals.cancelados > 0 && chip(`${totals.cancelados} cancelados`, '#f87171')}
        {totals.sinEntrega > 0 && chip(`${totals.sinEntrega} sin entrega`, '#38bdf8')}
        {totals.tarjeta > 0 && chip(`💳 ${CLP(totals.tarjeta)} tarjeta`, '#a78bfa')}
        {chip(`📈 ${CLP(totals.ingresoTotal)} ingreso total`, '#10b981')}
        {chip(`💵 ${CLP(totals.efectivo)} efectivo`, '#22c55e')}
        {chip(`🏦 ${CLP(totals.transferencia)} transferencia`, '#38bdf8')}
        {chip(`✅ ${CLP(totals.cobradoConfirmado)} cobrado confirmado`, '#2dd4bf')}
        {chip(`🏦 ${CLP(totals.pagado)} transferencias confirmadas`, '#2dd4bf')}
        {totals.porVerificar > 0 && chip(`🔎 ${CLP(totals.porVerificar)} con comprobante por verificar`, '#a78bfa')}
        {chip(`💸 ${CLP(totals.cuentasPorCobrar)} cuentas por cobrar`, '#fbbf24')}
        {chip(`💸 ${totals.cobrosEnviados} avisos de cobro entregados`, '#fbbf24')}
        {totals.cobrosPendientes > 0 && chip(`⚠️ ${totals.cobrosPendientes} sin aviso de cobro`, '#f87171')}
        {totals.deudaEmpresa > 0 && chip(`🏢 ${CLP(totals.deudaEmpresa)} deben empresas`, '#a78bfa')}
        {totals.deudaPersonal > 0 && chip(`👤 ${CLP(totals.deudaPersonal)} deben personas`, '#f59e0b')}
        {totals.sinPagoConfirmado > 0 && chip(`⚠️ ${totals.sinPagoConfirmado} sin pago confirmado`, '#f87171')}
        {totals.gastos > 0 && chip(`🧾 ${CLP(totals.gastos)} gastos`, '#fb923c')}
        {totals.gastos > 0 && chip(`💰 ${CLP(totals.netoEfectivo)} neto efectivo`, totals.netoEfectivo >= 0 ? '#22c55e' : '#f87171')}
      </div>

      {loading && <div style={{ color: colors.textMuted, fontSize: '13px' }}>Cargando despachos…</div>}
      {error && <div style={{ color: colors.red, fontSize: '13px' }}>{error}</div>}
      {!loading && !error && days.length === 0 && (
        <div style={{ color: colors.textMuted, fontSize: '13px', padding: '30px 0', textAlign: 'center' }}>Sin despachos en este período.</div>
      )}

      {/* Resumen semanal, mensual o anual en formato contable. */}
      {!loading && !error && viewMode !== 'day' && periods.length > 0 && (
        <div style={{ overflowX: 'auto', border: `1px solid ${colors.border}`, borderRadius: '10px', background: colors.bgCard }}>
          <table style={{ width: '100%', minWidth: '1280px', tableLayout: 'fixed', borderCollapse: 'collapse', fontSize: '12px' }}>
            <colgroup>
              <col style={{ width: '14%' }} /><col style={{ width: '11%' }} /><col style={{ width: '6%' }} /><col style={{ width: '6%' }} />
              <col style={{ width: '8%' }} /><col style={{ width: '9%' }} /><col style={{ width: '10%' }} /><col style={{ width: '8%' }} />
              <col style={{ width: '9%' }} /><col style={{ width: '9%' }} /><col style={{ width: '5%' }} /><col style={{ width: '5%' }} />
            </colgroup>
            <thead>
              <tr style={{ color: colors.textMuted, textTransform: 'uppercase', letterSpacing: '0.04em', fontSize: '10px', background: colors.bgPanel }}>
                {['Período', 'Actividad', 'Entregados', 'Incidencias', 'Efectivo', 'Transferencias', 'Ingreso total', 'Transf. confirmadas', 'Por verificar', 'Cuentas por cobrar', 'Gastos', 'Detalle'].map(label => (
                  <th key={label || 'actions'} title={label === 'Ingreso total' ? 'Efectivo, tarjetas y transferencias de los pedidos entregados, sean empresas o personas y estén pagados o pendientes' : label === 'Transf. confirmadas' ? 'Transferencias confirmadas como pagadas' : label === 'Por verificar' ? 'Transferencias con comprobante recibido, pendientes de confirmación' : label === 'Cuentas por cobrar' ? 'Pedidos entregados cuyo pago todavía no está confirmado' : ''} style={{ padding: '10px 12px', textAlign: label === 'Período' ? 'left' : 'right', fontWeight: 700, borderBottom: `1px solid ${colors.border}`, whiteSpace: 'nowrap' }}>{label}</th>
                ))}
              </tr>
            </thead>
            {periods.map((period, index) => {
              const open = openPeriods[period.key] ?? index === 0;
              const income = period.efectivo + period.transferencia + period.tarjeta;
              const receivable = period.deudaEmpresa + period.deudaPersonal;
              const incidents = period.cancelados + period.sinEntrega + period.reprogramados;
              const cell = { padding: '11px 12px', textAlign: 'right', borderBottom: `1px solid ${colors.border}`, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' };
              return (
                <tbody key={period.key}>
                  <tr onClick={() => setOpenPeriods(current => ({ ...current, [period.key]: !open }))}
                    style={{ color: colors.textPrimary, cursor: 'pointer', background: open ? colors.bgHover : colors.bgCard }}>
                    <td style={{ ...cell, textAlign: 'left', fontWeight: 800, textTransform: 'capitalize' }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                        {open ? <ChevronDown size={14} color={colors.textMuted} /> : <ChevronRight size={14} color={colors.textMuted} />}
                        {periodLabel(period, viewMode)}
                      </span>
                    </td>
                    <td style={{ ...cell, color: colors.textSecondary }}>{period.days.length} días · {period.rows} paradas</td>
                    <td style={{ ...cell, color: '#2dd4bf', fontWeight: 800 }}>{period.entregados}{period.parciales ? ` + ${period.parciales} parc.` : ''}</td>
                    <td style={{ ...cell, color: incidents ? '#f87171' : colors.textMuted }}>{incidents || '—'}</td>
                    <td style={{ ...cell, color: '#22c55e', fontWeight: 700 }}>{CLP(period.efectivo)}</td>
                    <td style={{ ...cell, color: '#38bdf8', fontWeight: 700 }}>{CLP(period.transferencia)}</td>
                    <td style={{ ...cell, color: '#10b981', fontWeight: 800 }}>{CLP(income)}</td>
                    <td style={{ ...cell, color: period.pagado ? '#2dd4bf' : colors.textMuted, fontWeight: 800 }}>{CLP(period.pagado)}</td>
                    <td title={period.porVerificar ? 'Hay comprobantes recibidos que todavía debes confirmar en Pagos → Comprobantes.' : ''} style={{ ...cell, color: period.porVerificar ? '#a78bfa' : colors.textMuted, fontWeight: 700 }}>{CLP(period.porVerificar)}</td>
                    <td style={{ ...cell, color: receivable ? '#fbbf24' : colors.textMuted, fontWeight: 800 }}>{debtAmount(receivable, period.deudaEmpresa, period.deudaPersonal)}</td>
                    <td style={{ ...cell, color: period.gastos ? '#fb923c' : colors.textMuted }}>{CLP(period.gastos)}</td>
                    <td style={cell}>{open ? 'Ocultar' : 'Ver días'}</td>
                  </tr>
                  {open && (
                    period.days.map(d => {
                      const dayIncome = d.efectivo + d.transferencia + d.tarjeta;
                      const dayReceivable = d.deudaEmpresa + d.deudaPersonal;
                      const dayIncidents = d.cancelados + d.sinEntrega + d.reprogramados;
                      return (
                        <tr key={d.day} style={{ borderTop: `1px solid ${colors.border}`, background: colors.bgPanel, fontSize: '11px' }}>
                          <td style={{ ...cell, textAlign: 'left', paddingLeft: '34px', color: colors.textPrimary, fontWeight: 700, textTransform: 'capitalize' }}>{dayLabel(d.day)}</td>
                          <td style={{ ...cell, color: colors.textSecondary }}>{d.rows.length} paradas</td>
                          <td style={{ ...cell, color: '#2dd4bf', fontWeight: 700 }}>{d.entregados}{d.parciales ? ` + ${d.parciales} parc.` : ''}</td>
                          <td style={{ ...cell, color: dayIncidents ? '#f87171' : colors.textMuted }}>{dayIncidents || '—'}</td>
                          <td style={{ ...cell, color: '#22c55e' }}>{CLP(d.efectivo)}</td>
                          <td style={{ ...cell, color: '#38bdf8' }}>{CLP(d.transferencia)}</td>
                          <td style={{ ...cell, color: '#10b981', fontWeight: 700 }}>{CLP(dayIncome)}</td>
                          <td style={{ ...cell, color: d.pagado ? '#2dd4bf' : colors.textMuted, fontWeight: 700 }}>{CLP(d.pagado)}</td>
                          <td title={d.porVerificar ? 'Comprobantes recibidos pendientes de confirmación.' : ''} style={{ ...cell, color: d.porVerificar ? '#a78bfa' : colors.textMuted }}>{CLP(d.porVerificar)}</td>
                          <td style={{ ...cell, color: dayReceivable ? '#fbbf24' : colors.textMuted, fontWeight: 700 }}>{debtAmount(dayReceivable, d.deudaEmpresa, d.deudaPersonal)}</td>
                          <td style={{ ...cell, color: d.gastos ? '#fb923c' : colors.textMuted }}>{CLP(d.gastos)}</td>
                          <td style={cell}>
                            <button onClick={() => showDay(d.day)}
                              style={{ border: `1px solid ${colors.border}`, background: colors.bgCard, color: colors.green, borderRadius: '7px', padding: '5px 9px', fontSize: '11px', fontWeight: 800, cursor: 'pointer', whiteSpace: 'nowrap' }}>
                              Ver detalle
                            </button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              );
            })}
          </table>
        </div>
      )}

      {/* Por día */}
      {viewMode === 'day' && days.map(d => {
        const open = openDays[d.day] !== false; // abiertos por defecto
        return (
          <div key={d.day} style={{ border: `1px solid ${colors.border}`, borderRadius: '10px', overflow: 'hidden', flexShrink: 0 }}>
            <div onClick={() => setOpenDays(o => ({ ...o, [d.day]: !open }))}
              style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '10px 14px', backgroundColor: colors.bgCard, cursor: 'pointer', flexWrap: 'wrap' }}>
              {open ? <ChevronDown size={14} color={colors.textMuted} /> : <ChevronRight size={14} color={colors.textMuted} />}
              <span style={{ fontWeight: 700, fontSize: '13px', color: colors.textPrimary, textTransform: 'capitalize' }}>{dayLabel(d.day)}</span>
              <span style={{ fontSize: '11px', color: colors.textMuted }}>{d.rows.length} paradas</span>
              <div style={{ flex: 1 }} />
              {chip(`${d.entregados} ✓`, '#2dd4bf')}
              {d.parciales > 0 && chip(`${d.parciales} parciales`, '#f59e0b')}
              {d.cancelados > 0 && chip(`${d.cancelados} cancelados`, '#f87171')}
              {d.sinEntrega > 0 && chip(`${d.sinEntrega} sin entrega`, '#38bdf8')}
              {d.reprogramados > 0 && chip(`📅 ${d.reprogramados} reprog.`, '#a78bfa')}
              {d.pendientes > 0 && chip(`${d.pendientes} pend.`, '#fb923c')}
              {d.tarjeta > 0 && chip(`💳 ${CLP(d.tarjeta)} tarjeta`, '#a78bfa')}
              {chip(`📈 ${CLP(d.efectivo + d.transferencia + d.tarjeta)} ingreso`, '#10b981')}
              {chip(`💵 ${CLP(d.efectivo)}`, '#22c55e')}
              {chip(`🏦 ${CLP(d.transferencia)}`, '#38bdf8')}
              {(d.deudaEmpresa + d.deudaPersonal) > 0 && chip(`💸 ${CLP(d.deudaEmpresa + d.deudaPersonal)} cuentas por cobrar`, '#fbbf24')}
              {d.transferencia > 0 && chip(`💬 ${d.cobrosEnviados} avisos entregados`, '#38bdf8')}
              {d.cobrosSinConfirmar > 0 && chip(`⚠️ ${d.cobrosSinConfirmar} sin confirmar`, '#fbbf24')}
              {d.deudaEmpresa > 0 && chip(`🏢 Deben ${CLP(d.deudaEmpresa)}`, '#a78bfa')}
              {d.deudaPersonal > 0 && chip(`👤 Deben ${CLP(d.deudaPersonal)}`, '#f59e0b')}
              {d.cobrosSinConfirmar > 0 && <button disabled={!!charging} onClick={ev => verifyCharges(d, ev)} style={{cursor:'pointer',borderRadius:'999px',padding:'4px 12px',border:`1px solid ${colors.border}`,background:colors.bgPanel,color:colors.textPrimary}}>{charging === d.day ? 'Verificando…' : 'Verificar envíos'}</button>}
              {d.extras > 0 && chip(`🥚 +${CLP(d.extras)} extras`, '#c4b5fd')}
              {d.gastos > 0 && chip(`🧾 ${CLP(d.gastos)} gastos`, '#fb923c')}
              {d.cobrosAccionables > 0 && (
                <button
                  onClick={(ev) => openChargeModal(d, ev)}
                  disabled={charging === d.day}
                  style={{ backgroundColor: '#fbbf24', color: '#231a02', border: 'none', borderRadius: '999px', padding: '4px 12px', fontSize: '11px', fontWeight: 800, cursor: 'pointer', opacity: charging === d.day ? 0.6 : 1 }}>
                  {charging === d.day ? 'Enviando…' : `💸 Recordar pago a ${d.cobrosAccionables}`}
                </button>
              )}
            </div>
            {chargeMsg?.day === d.day && (
              <div style={{ padding: '6px 14px', fontSize: '12px', color: chargeMsg.ok ? '#22c55e' : '#f87171', backgroundColor: colors.bgCard, borderTop: `1px solid ${colors.border}` }}>
                {chargeMsg.text}
              </div>
            )}
            {open && (
              <div>
                {(d.deudoresEmpresa.length > 0 || d.deudoresPersonal.length > 0) && (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '10px', padding: '12px 14px', background: colors.bgPanel, borderTop: `1px solid ${colors.border}` }}>
                    {[
                      { title: '🏢 Empresas', total: d.deudaEmpresa, rows: d.deudoresEmpresa, color: '#a78bfa' },
                      { title: '👤 Personas naturales', total: d.deudaPersonal, rows: d.deudoresPersonal, color: '#f59e0b' },
                    ].filter(group => group.rows.length > 0).map(group => (
                      <div key={group.title} style={{ border: `1px solid ${group.color}55`, borderRadius: '9px', overflow: 'hidden', background: colors.bgCard }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', padding: '9px 11px', color: group.color, fontWeight: 800, fontSize: '12px' }}>
                          <span>{group.title}</span><span>{CLP(group.total)}</span>
                        </div>
                        {group.rows.map(debtor => (
                          <div key={`${debtor.order}_${debtor.phone}`} style={{ display: 'flex', justifyContent: 'space-between', gap: '10px', padding: '7px 11px', borderTop: `1px solid ${colors.border}`, fontSize: '11px' }}>
                            <span style={{ color: colors.textPrimary }}>{debtor.name} <span style={{ color: colors.textMuted }}>{debtor.order}</span></span>
                            <span style={{ color: group.color, fontWeight: 800, whiteSpace: 'nowrap' }}>{CLP(debtor.amount)}</span>
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                )}
                <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px', minWidth: '860px' }}>
                  <thead>
                    <tr style={{ color: colors.textMuted, fontSize: '10.5px', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                      {['Hora', 'Repartidor', 'Cliente', 'Productos', 'Estado', 'Pago', 'Total', 'Cobranza'].map(h => (
                        <th key={h} style={{ textAlign: 'left', padding: '8px 12px', borderBottom: `1px solid ${colors.border}`, fontWeight: 600 }}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {d.rows.map(r => {
                      const sm = STOP_META[r.status] || STOP_META.pending;
                      const pm = PAY_META[r.payment_method];
                      const ci = chargeInfo(r);
                      return (
                        <tr key={`${r.route_id}_${r.stop_key}`} style={{ borderBottom: `1px solid ${colors.border}` }}>
                          <td style={{ padding: '8px 12px', color: colors.textSecondary, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                            {r.time_is_exact ? timeOf(r) : <span title="Ruta anterior al registro de hora por parada" style={{ opacity: 0.5 }}>~{timeOf(r)}</span>}
                          </td>
                          <td style={{ padding: '8px 12px', color: colors.textSecondary, whiteSpace: 'nowrap' }}>{r.driver_name || '—'}<div style={{ fontSize: '10px', opacity: 0.7 }}>{r.route_name}</div></td>
                          <td style={{ padding: '8px 12px' }}>
                            <div style={{ color: colors.textPrimary, fontWeight: 600 }}>{r.customer_name || '—'} <span style={{ color: colors.textMuted, fontWeight: 400 }}>{r.order_label}</span></div>
                            {r.status === 'pending' && ['sent', 'in_progress'].includes(r.route_status) && ['bot', 'shopify', 'return'].includes(r.source)
                              ? <DeliveryLocationEditor routeId={r.route_id} colors={colors} onSaved={(_, optimization) => {
                                  const key = `${r.route_id}_${r.stop_key}`;
                                  setLocationNotices(current => ({ ...current, [key]: locationOptimizationNotice(optimization) }));
                                  load();
                                }}
                                  order={{ source: r.source, id: r.order_id, customerName: r.customer_name, address: r.street, city: r.city, address2: r.address2, addressDescription: r.addressDescription, fullAddress: r.address,
                                    lat: r.lat, lng: r.lng, manualLocation: r.manualLocation }} />
                              : <div style={{ color: colors.textMuted, fontSize: '11px' }}>{[r.address, r.address2, r.addressDescription].filter(Boolean).join(' · ')}</div>}
                            {locationNotices[`${r.route_id}_${r.stop_key}`] && <div role="status" style={{ color: colors.textSecondary, fontSize: 12 }}>
                              {locationNotices[`${r.route_id}_${r.stop_key}`].message}
                            </div>}
                            {r.note && <div style={{ color: '#fbbf24', fontSize: '11px' }}>📝 {r.note}</div>}
                          </td>
                          <td style={{ padding: '8px 12px', color: colors.textSecondary }}>
                            {r.status === 'partial' && <div style={{ color: '#2dd4bf', fontSize: '10px', fontWeight: 800, textTransform: 'uppercase' }}>Entregado</div>}
                            {(r.items || []).map((i, k) => <div key={k}>{i.quantity}x {i.name}</div>)}
                            {(r.extras || []).map((e, k) => <div key={'x' + k} style={{ color: '#c4b5fd' }}>+ {e.quantity}x {e.name}</div>)}
                            {(r.pending_items || []).length > 0 && (
                              <div style={{ marginTop: 5, paddingTop: 5, borderTop: `1px solid ${colors.border}`, color: '#fbbf24' }}>
                                <div style={{ fontSize: '10px', fontWeight: 800, textTransform: 'uppercase' }}>Pendiente {r.remainder_delivery_date ? `· ${r.remainder_delivery_date}` : ''}</div>
                                {(r.pending_items || []).map((item, index) => <div key={`p${index}`}>{item.quantity}x {item.name}</div>)}
                                {r.remainder_order?.orderName && <div style={{ color: colors.textMuted, fontSize: '10px' }}>{r.remainder_order.orderName}</div>}
                              </div>
                            )}
                          </td>
                          <td style={{ padding: '8px 12px' }}>{chip(sm.label, sm.color)}</td>
                          <td style={{ padding: '8px 12px', whiteSpace: 'nowrap' }}>
                            <select value={r.payment_method || ''} disabled={payBusy === r.stop_key || r.payment_method === 'prepaid'}
                              onChange={e => changePay(r, e.target.value || null)}
                              title="Cambiar medio de pago"
                              style={{ fontSize: '11px', padding: '3px 6px', borderRadius: '6px', background: colors.bgInput, color: colors.textPrimary, border: `1px solid ${colors.border}`, cursor: payBusy === r.stop_key ? 'wait' : 'pointer', opacity: payBusy === r.stop_key ? 0.6 : 1 }}>
                              <option value="">—</option>
                              {r.payment_method === 'prepaid' && <option value="prepaid">Pagado antes de la entrega</option>}
                              <option value="efectivo">💵 Efectivo</option>
                              <option value="transferencia">🏦 Transferencia</option>
                              <option value="mixto">💵🏦 Efectivo + transferencia</option>
                              <option value="tarjeta_debito">Tarjeta de débito</option>
                              <option value="tarjeta_credito">Tarjeta de crédito</option>
                              <option value="otro">Otro</option>
                            </select>
                            {r.payment_method === 'efectivo' && ['entregado', 'partial'].includes(r.status) && (
                              <button type="button" onClick={() => setCashOrder(r)}
                                style={{ display: 'block', marginTop: 4, color: colors.blue }}>
                                Corregir efectivo
                              </button>
                            )}
                            {r.payment_method === 'mixto' && (
                              <div style={{ marginTop: 4, fontSize: 10, color: colors.textMuted }}>
                                💵 {CLP(r.payment_cash_amount)} · 🏦 {CLP(r.payment_transfer_amount)}
                              </div>
                            )}
                          </td>
                          <td style={{ padding: '8px 12px', color: colors.textPrimary, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                            {canEditItems && r.can_edit_products ? (
                              <button type="button" onClick={() => openItems(r)} title="Editar productos y monto"
                                aria-label={`Editar productos de ${r.order_label}`}
                                style={{ background: 'none', color: colors.textPrimary, border: 0, padding: 0, cursor: 'pointer', borderBottom: `1px dashed ${colors.blue}` }}>
                                {CLP(r.total)} <span aria-hidden="true" style={{ color: colors.blue, fontSize: '11px' }}>✎</span>
                              </button>
                            ) : (
                              ['entregado', 'partial'].includes(r.status) ? CLP(r.total || 0) : <span style={{ color: colors.textMuted }}>{CLP(r.total)}</span>
                            )}
                          </td>
                          <td style={{ padding: '8px 12px', fontSize: '11px', color: ci?.color || colors.textMuted, whiteSpace: 'nowrap' }}>{ci ? `${ci.icon} ${ci.label}` : '—'}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                </div>
              </div>
            )}
          </div>
        );
      })}

      {cashOrder && <DispatchCashDialog key={cashOrder.stop_key} order={cashOrder} colors={colors}
        today={today} onClose={() => setCashOrder(null)} onSaved={() => { setCashOrder(null); load(); }} />}
      {debtTooltip && (
        <div style={{ position: 'fixed', zIndex: 2500, left: debtTooltip.left, top: debtTooltip.top, width: '210px', padding: '9px 11px', borderRadius: '8px', border: `1px solid ${colors.border}`, background: colors.bgInput, color: colors.textPrimary, boxShadow: '0 8px 24px rgba(0,0,0,.45)', fontSize: '11px', lineHeight: 1.7, pointerEvents: 'none' }}>
          <div style={{ color: colors.textMuted, fontWeight: 700, marginBottom: '2px' }}>Por cobrar</div>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: '14px' }}><span>🏢 Empresas</span><strong style={{ color: '#a78bfa' }}>{CLP(debtTooltip.company)}</strong></div>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: '14px' }}><span>👤 Personas naturales</span><strong style={{ color: '#f59e0b' }}>{CLP(debtTooltip.personal)}</strong></div>
        </div>
      )}

      {chargeModal && (() => {
        const rowsM = chargeModal.rows || [];
        const selCount = rowsM.filter(r => chargeSel.has(r.stop_key)).length;
        const allSel = rowsM.length > 0 && selCount === rowsM.length;
        const idx = Math.min(chargeIdx, rowsM.length - 1);
        const row = rowsM[idx];
        const tpl = chargeTpls.find(t => t.name === chargeTpl);
        const preview = chargeTpls.length === 0
          ? '(No está disponible el template cobro_transferencia. Solo se podrá enviar texto normal dentro de la ventana de 24 h.)'
          : (tpl ? fillTemplateBody(tpl, row, chargeBank) : 'Elige un template para ver la vista previa.');
        return (
          <div onClick={() => { if (!charging) setChargeModal(null); }}
            style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: 16 }}>
            <div onClick={e => e.stopPropagation()}
              style={{ background: colors.bgPanel, border: `1px solid ${colors.border}`, borderRadius: 14, padding: 18, width: 'min(560px, 96vw)', maxHeight: '90vh', overflowY: 'auto' }}>
              <div style={{ color: colors.textPrimary, fontWeight: 800, fontSize: 16 }}>
                Recordar pago de {rowsM.length} pedido{rowsM.length === 1 ? '' : 's'} sin pago confirmado
              </div>
              <div style={{ color: colors.textMuted, fontSize: 12, marginBottom: 14 }}>{dayLabel(chargeModal.day)}</div>

              <div style={{ color: colors.textSecondary, fontSize: 12, fontWeight: 700, marginBottom: 4 }}>Template a enviar</div>
              {chargeTpls.length === 0 ? (
                <div style={{ color: colors.yellow, fontSize: 12, marginBottom: 12 }}>
                  No está disponible el template de cobranza <b>cobro_transferencia</b>. Los clientes que escribieron hace menos de 24 h pueden recibir texto normal; el resto no se enviará.
                </div>
              ) : (
                <select value={chargeTpl} onChange={e => setChargeTpl(e.target.value)}
                  style={{ width: '100%', margin: '0 0 14px', padding: '9px 10px', borderRadius: 8, background: colors.bgInput, color: colors.textPrimary, border: `1px solid ${colors.border}`, fontSize: 13 }}>
                  {chargeTpls.map(t => <option key={t.name} value={t.name}>{t.name}</option>)}
                </select>
              )}

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
                <span style={{ color: colors.textSecondary, fontSize: 12, fontWeight: 700 }}>Destinatarios ({selCount}/{rowsM.length})</span>
                <button onClick={() => setChargeSel(allSel ? new Set() : new Set(rowsM.map(r => r.stop_key)))}
                  style={{ background: 'none', border: 'none', color: colors.blue, fontSize: 12, fontWeight: 700, cursor: 'pointer' }}>
                  {allSel ? 'Ninguno' : 'Todos'}
                </button>
              </div>
              <div style={{ maxHeight: 160, overflowY: 'auto', border: `1px solid ${colors.border}`, borderRadius: 10, marginBottom: 14 }}>
                {rowsM.map((r, i) => {
                  const on = chargeSel.has(r.stop_key);
                  return (
                    <div key={r.stop_key}
                      style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 10px', borderBottom: i < rowsM.length - 1 ? `1px solid ${colors.border}` : 'none', background: i === idx ? colors.bgHover : 'transparent' }}>
                      <input type="checkbox" checked={on}
                        onChange={() => setChargeSel(prev => { const n = new Set(prev); n.has(r.stop_key) ? n.delete(r.stop_key) : n.add(r.stop_key); return n; })}
                        style={{ cursor: 'pointer' }} />
                      <div onClick={() => setChargeIdx(i)} style={{ flex: 1, minWidth: 0, cursor: 'pointer' }}>
                        <div style={{ color: colors.textPrimary, fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.customer_name || 'cliente'}</div>
                        <div style={{ color: colors.textMuted, fontSize: 11 }}>{r.order_label} · entregado el {deliveryDateLabel(r)} · {CLP(r.total || 0)}</div>
                        {r.charge?.count > 0 && <div style={{ color: colors.yellow, fontSize: 10.5 }}>Ya avisado {r.charge.count} {r.charge.count === 1 ? 'vez' : 'veces'}; continúa sin pago confirmado</div>}
                      </div>
                      <button onClick={() => setChargeIdx(i)} title="Ver vista previa"
                        style={{ background: 'none', border: 'none', color: i === idx ? colors.green : colors.textMuted, fontSize: 11, fontWeight: 700, cursor: 'pointer' }}>ver</button>
                    </div>
                  );
                })}
              </div>

              <div style={{ color: colors.textSecondary, fontSize: 12, fontWeight: 700, marginBottom: 6 }}>
                Vista previa{rowsM.length > 1 ? ` (${idx + 1}/${rowsM.length})` : ''} · {row?.customer_name || 'cliente'} · {row?.order_label || ''} · entrega {deliveryDateLabel(row)}
              </div>
              <div style={{ whiteSpace: 'pre-wrap', background: colors.bgInput, border: `1px solid ${colors.border}`, borderRadius: 10, padding: 12, color: colors.textPrimary, fontSize: 13, minHeight: 60 }}>
                {preview}
              </div>
              {rowsM.length > 1 && (
                <div style={{ display: 'flex', gap: 8, justifyContent: 'center', marginTop: 8 }}>
                  <button onClick={() => setChargeIdx(i => Math.max(0, i - 1))} disabled={idx === 0}
                    style={{ background: 'none', border: `1px solid ${colors.border}`, borderRadius: 8, color: colors.textSecondary, padding: '4px 12px', cursor: idx === 0 ? 'default' : 'pointer', opacity: idx === 0 ? 0.5 : 1 }}>← Anterior</button>
                  <button onClick={() => setChargeIdx(i => Math.min(rowsM.length - 1, i + 1))} disabled={idx >= rowsM.length - 1}
                    style={{ background: 'none', border: `1px solid ${colors.border}`, borderRadius: 8, color: colors.textSecondary, padding: '4px 12px', cursor: idx >= rowsM.length - 1 ? 'default' : 'pointer', opacity: idx >= rowsM.length - 1 ? 0.5 : 1 }}>Siguiente →</button>
                </div>
              )}

              <div style={{ color: colors.textMuted, fontSize: 11, marginTop: 12 }}>
                A quienes te escribieron hace menos de 24 h les llega el mismo detalle como mensaje normal; a los demás, este template.
              </div>

              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16 }}>
                <button onClick={() => setChargeModal(null)} disabled={charging === chargeModal.day}
                  style={{ background: 'none', border: `1px solid ${colors.border}`, borderRadius: 8, color: colors.textSecondary, padding: '9px 14px', cursor: 'pointer', fontWeight: 700 }}>Cancelar</button>
                <button onClick={doCharge} disabled={charging === chargeModal.day || selCount === 0 || (chargeTpls.length > 0 && !chargeTpl)}
                  style={{ background: '#fbbf24', color: '#231a02', border: 'none', borderRadius: 8, padding: '9px 16px', cursor: (selCount === 0 ? 'not-allowed' : 'pointer'), fontWeight: 800, opacity: (charging === chargeModal.day || selCount === 0) ? 0.6 : 1 }}>
                  {charging === chargeModal.day ? 'Enviando…' : `Enviar a ${selCount}`}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {itemsModal && (() => {
        const rows = itemRows || [];
        const itTotal = rows.reduce((sum, i) => sum + (Number(i.price) || 0) * (Number(i.quantity) || 0), itemsDeliveryFee);
        return (
          <div onClick={() => { if (!itemsBusy) { setItemsModal(null); setItemRows(null); } }}
            style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000, padding: 16 }}>
            <div onClick={e => e.stopPropagation()}
              style={{ background: colors.bgPanel, border: `1px solid ${colors.border}`, borderRadius: 14, padding: 18, width: 'min(560px, 96vw)', maxHeight: '90vh', overflowY: 'auto' }}>
              <div style={{ color: colors.textPrimary, fontWeight: 800, fontSize: 16 }}>Editar productos</div>
              <div style={{ color: colors.textMuted, fontSize: 12, marginBottom: 14 }}>{itemsModal.name} · {itemsModal.label}</div>

              {itemsLoadError ? (
                <div role="alert" style={{ color: colors.dangerSoft, fontSize: 13, padding: '20px 0' }}>{itemsLoadError}</div>
              ) : itemRows === null ? (
                <div role="status" style={{ color: colors.textMuted, fontSize: 13, padding: '20px 0' }}>Cargando productos…</div>
              ) : rows.length === 0 ? (
                <div style={{ color: colors.textMuted, fontSize: 13, padding: '10px 0' }}>Este pedido no tiene productos con detalle. Puedes agregar uno.</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {rows.map((it, i) => (
                    <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 8, border: `1px solid ${colors.border}`, borderRadius: 10, padding: '8px 10px' }}>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        {itemsCatalog.length > 0 && (
                          <select value="" onChange={e => selectItemProduct(i, e.target.value)}
                            aria-label={`Producto del catálogo ${i + 1}`}
                            style={ui.input(colors, { width: '100%', padding: '5px 8px', fontSize: 13, marginBottom: 4 })}>
                            <option value="">Elegir producto del catálogo</option>
                            {itemsCatalog.map(product => (
                              <option key={product.id} value={String(product.id)}>
                                {product.title} · {CLP(product.price)}
                              </option>
                            ))}
                          </select>
                        )}
                        <input value={it.name} onChange={e => setItem(i, { name: e.target.value })} placeholder="Producto"
                          style={ui.input(colors, { width: '100%', padding: '5px 8px', fontSize: 13, marginBottom: 4 })} />
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span style={{ color: colors.textMuted, fontSize: 11 }}>$</span>
                          <input type="number" value={it.price} onChange={e => setItem(i, { price: e.target.value })}
                            style={ui.input(colors, { width: 90, padding: '4px 6px', fontSize: 12 })} />
                          <span style={{ color: colors.textMuted, fontSize: 11, marginLeft: 6 }}>c/u</span>
                        </div>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                        <button onClick={() => setItem(i, { quantity: Math.max(0, (Number(it.quantity) || 0) - 1) })}
                          style={{ ...ui.btn(colors, 'secondary'), padding: '2px 9px', fontSize: 15 }}>−</button>
                        <input type="number" value={it.quantity} onChange={e => setItem(i, { quantity: e.target.value })}
                          style={ui.input(colors, { width: 48, padding: '4px 6px', fontSize: 13, textAlign: 'center' })} />
                        <button onClick={() => setItem(i, { quantity: (Number(it.quantity) || 0) + 1 })}
                          style={{ ...ui.btn(colors, 'secondary'), padding: '2px 9px', fontSize: 15 }}>+</button>
                      </div>
                      <div style={{ width: 74, textAlign: 'right', color: colors.textPrimary, fontSize: 13, fontVariantNumeric: 'tabular-nums' }}>
                        {CLP((Number(it.price) || 0) * (Number(it.quantity) || 0))}
                      </div>
                      <button onClick={() => removeItem(i)} title="Quitar"
                        style={{ background: 'none', border: 'none', color: colors.dangerSoft, cursor: 'pointer', fontSize: 15, fontWeight: 800 }}>✕</button>
                    </div>
                  ))}
                </div>
              )}

              {itemRows !== null && (
                <button onClick={addItem}
                  style={{ ...ui.btn(colors, 'ghost'), color: colors.blue, padding: '6px 0', marginTop: 8 }}>+ Agregar producto</button>
              )}

              {itemsDeliveryFee > 0 && (
                <div style={{ marginTop: 10, color: colors.textMuted, fontSize: 12 }}>Despacho {CLP(itemsDeliveryFee)}</div>
              )}
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 14, paddingTop: 12, borderTop: `1px solid ${colors.border}` }}>
                <span style={{ color: colors.textSecondary, fontSize: 13, fontWeight: 700 }}>Total</span>
                <span style={{ color: colors.textPrimary, fontSize: 18, fontWeight: 800 }}>{CLP(itTotal)}</span>
              </div>

              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16 }}>
                <button onClick={() => { setItemsModal(null); setItemRows(null); }} disabled={itemsBusy}
                  style={{ ...ui.btn(colors, 'secondary'), padding: '9px 14px' }}>Cancelar</button>
                <button onClick={saveItems} disabled={itemsBusy || itemRows === null}
                  style={{ background: colors.green, color: '#fff', border: 'none', borderRadius: 8, padding: '9px 16px', cursor: 'pointer', fontWeight: 800, opacity: itemsBusy ? 0.6 : 1 }}>
                  {itemsBusy ? 'Guardando…' : 'Guardar'}
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
}

function HistorialRepartos({ colors }) {
  const [routes,   setRoutes]   = useState([]);
  const [loading,  setLoading]  = useState(true);
  const [expanded, setExpanded] = useState(null);
  const [error,    setError]    = useState(null);
  // ── Agregar pedido a una ruta existente ──
  const [addFor,   setAddFor]   = useState(null);   // id de ruta en modo "agregar"
  const [addPool,  setAddPool]  = useState([]);     // pedidos pendientes para elegir
  const [addSel,   setAddSel]   = useState(new Set());
  const [addBusy,  setAddBusy]  = useState(false);
  const [removingOrder, setRemovingOrder] = useState(null);
  const [loadBusy, setLoadBusy] = useState('');
  const [loadBreakdown, setLoadBreakdown] = useState({});
  const [cloneBusy, setCloneBusy] = useState(null);
  const [reoptimizeBusy, setReoptimizeBusy] = useState(null);
  const [reoptimizeResult, setReoptimizeResult] = useState({});
  const [editLocation, setEditLocation] = useState(null);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    return api.get('/delivery/routes', { params: { includeFirstPurchases: '1' } })
      .then(r => setRoutes(r.data.routes || []))
      .catch(e => setError(e.response?.data?.error || e.message))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => { load(); }, []);

  const [cashVisitBusy, setCashVisitBusy] = useState(false);
  async function resolveCashVisit(event, visit) {
    event.preventDefault();
    if (cashVisitBusy) return;
    const amount = Number(new FormData(event.currentTarget).get('collected'));
    const description = amount ? `registrar ${CLP(amount)} para ${visit.customer_name}` : 'cerrar la visita sin cobro';
    if (!window.confirm(`¿Confirmas ${description}?`)) return;
    setCashVisitBusy(true);
    try {
      const { data } = await api.patch(`/delivery/cash-collections/${visit.id}`, { amount });
      setRoutes(previous => previous.map(route => route.id === visit.route_id ? {
        ...route, cash_collections:route.cash_collections.map(item => item.id === visit.id ? data.collection : item),
      } : route));
    } catch (err) {
      window.alert(err.response?.data?.error || 'No se pudo guardar la visita.');
    } finally {
      setCashVisitBusy(false);
    }
  }

  async function openAdd(route) {
    setAddFor(route.id); setAddSel(new Set()); setAddPool([]);
    try {
      const r = await api.get('/delivery/orders');
      const inRoute = new Set((Array.isArray(route.orders) ? route.orders : []).map(o => `${o.source}_${o.id}`));
      setAddPool((r.data.orders || []).filter(o => !inRoute.has(`${o.source}_${o.id}`)));
    } catch (e) { alert(e.response?.data?.error || e.message); setAddFor(null); }
  }
  async function confirmAdd(route) {
    const chosen = addPool.filter(o => addSel.has(`${o.source}_${o.id}`));
    if (!chosen.length) { setAddFor(null); return; }
    if (route.status === 'in_progress' && !window.confirm(
      `La ruta ya está en reparto. Se agregarán ${chosen.length} parada${chosen.length === 1 ? '' : 's'} al final y el checklist de carga quedará desactivado. ¿Continuar?`
    )) return;
    setAddBusy(true);
    try {
      const { data } = await api.post(`/delivery/routes/${route.id}/orders`, { orders: chosen });
      setAddFor(null); setAddSel(new Set());
      await new Promise(r => setTimeout(r, 150));
      load();
      if (data?.added) alert(`✅ ${data.added} parada${data.added > 1 ? 's' : ''} agregada${data.added > 1 ? 's' : ''} a la ruta.${data.checklistInvalidated ? '\n\nEl checklist de carga quedó desactivado porque el reparto ya había comenzado.' : ''}`);
    } catch (e) { alert(e.response?.data?.error || e.message); }
    finally { setAddBusy(false); }
  }

  async function removeRouteOrder(route, order) {
    const key = `${order.source}_${order.id}`;
    const label = order.orderName || order.customerName || key;
    if (removingOrder || !window.confirm(`¿Quitar ${label} de esta ruta? El pedido quedará pendiente de despacho.`)) return;
    setRemovingOrder(key);
    try {
      await api.delete(`/delivery/routes/${route.id}/orders/${encodeURIComponent(key)}`);
      setAddFor(null);
      setReoptimizeResult(previous => ({ ...previous, [route.id]: null }));
      await load();
    } catch (error) {
      window.alert(error.response?.data?.error || 'No se pudo quitar el pedido de la ruta.');
    } finally {
      setRemovingOrder(null);
    }
  }

  async function handleCancel(id) {
    if (!window.confirm('¿Cancelar esta ruta?')) return;
    try {
      await api.patch(`/delivery/routes/${id}`, { status: 'cancelled' });
      load();
    } catch (e) {
      alert(e.response?.data?.error || e.message);
    }
  }

  async function handleFinish(route) {
    const statuses = route.stop_statuses && typeof route.stop_statuses === 'object' ? route.stop_statuses : {};
    const resolved = ['entregado', 'partial', 'cancelled', 'postponed', 'not_delivered'];
    const total = parseInt(route.order_count) || 0;
    const resolvedCount = Object.values(statuses).filter(v => resolved.includes(v)).length;
    const pending = Math.max(0, total - resolvedCount);
    const msg = pending > 0
      ? 'Quedan ' + pending + ' parada' + (pending === 1 ? '' : 's') + ' sin resultado. Al terminar la ruta, esos pedidos se marcan como no entregados. ¿Terminar la ruta igual?'
      : '¿Dar por terminada esta ruta?';
    if (!window.confirm(msg)) return;
    try {
      await api.post('/delivery/routes/' + route.id + '/finish');
      load();
    } catch (e) {
      alert(e.response?.data?.error || e.message);
    }
  }

  async function handleRelease(id) {
    if (!window.confirm('¿Devolver los pedidos de esta ruta a "por despachar"?')) return;
    try {
      const { data } = await api.post(`/delivery/routes/${id}/release`);
      alert(`${data.restored || 0} pedido(s) devueltos a por despachar.`);
      load();
    } catch (e) {
      alert(e.response?.data?.error || e.message);
    }
  }

  async function handleDelete(id) {
    if (!window.confirm('¿Eliminar esta ruta?')) return;
    try {
      await api.delete(`/delivery/routes/${id}`);
      load();
    } catch (e) {
      alert(e.response?.data?.error || e.message);
    }
  }

  async function handleTestClone(route) {
    if (!window.confirm(`Se creará una ruta activa de prueba con las ${route.order_count || 0} direcciones y productos, sin nombres ni teléfonos de clientes. ¿Continuar?`)) return;
    setCloneBusy(route.id);
    try {
      const { data } = await api.post(`/delivery/routes/${route.id}/test-clone`);
      await load();
      setExpanded(data.route?.id || null);
      alert(`✅ Ruta de prueba creada para la app móvil.${data.warning ? `\n\n${data.warning}` : ''}`);
    } catch (e) {
      alert(e.response?.data?.error || e.message);
    } finally {
      setCloneBusy(null);
    }
  }

  function applyRouteLocation(routeId, updated, optimization) {
    const replace = stops => Array.isArray(stops) ? stops.map(stop =>
      deliveryStopKey(stop) === deliveryStopKey(updated) ? { ...stop, ...updated } : stop) : stops;
    setRoutes(current => current.map(route => route.id === routeId ? {
      ...route,
      ...(optimization?.route || {
        orders: replace(route.orders), optimized_route: replace(route.optimized_route),
        maps_url: null, total_distance: null, total_duration: null,
      }),
    } : route));
    setReoptimizeResult(current => ({ ...current, [routeId]: locationOptimizationNotice(optimization) }));
  }

  async function handleReoptimize(route) {
    const inProgress = route.status === 'in_progress';
    const prompt = inProgress
      ? 'La ruta ya comenzó. Se conservarán las paradas atendidas y solo se reordenarán las pendientes. ¿Reoptimizar ahora?'
      : 'Se volverá a calcular el orden de todas las paradas pendientes. ¿Continuar?';
    if (!window.confirm(prompt)) return;

    setExpanded(route.id);
    setReoptimizeBusy(route.id);
    setReoptimizeResult(current => ({ ...current, [route.id]: { kind: 'working', message: 'Calculando una nueva ruta…' } }));
    try {
      const { data } = await api.post(`/delivery/routes/${route.id}/reoptimize`, {}, { timeout: 90000 });
      const updated = data.route || {};
      setRoutes(current => current.map(item => item.id === route.id ? {
        ...item,
        orders: updated.orders || item.orders,
        optimized_route: updated.optimized_route || item.optimized_route,
        total_distance: updated.total_distance,
        total_duration: updated.total_duration,
        maps_url: updated.maps_url,
      } : item));
      const detail = data.changed
        ? `${data.pendingStops} parada${data.pendingStops === 1 ? '' : 's'} pendiente${data.pendingStops === 1 ? '' : 's'} reordenada${data.pendingStops === 1 ? '' : 's'}`
        : data.pendingStops === 1
          ? 'La única parada pendiente ya estaba correctamente ubicada'
          : `El orden de las ${data.pendingStops} paradas pendientes ya era el óptimo`;
      const preserved = data.preservedStops
        ? ` · ${data.preservedStops} atendida${data.preservedStops === 1 ? '' : 's'} sin cambios`
        : '';
      setReoptimizeResult(current => ({
        ...current,
        [route.id]: { kind: 'success', message: `Optimización correcta: ${detail}${preserved}.` },
      }));
    } catch (e) {
      setReoptimizeResult(current => ({
        ...current,
        [route.id]: { kind: 'error', message: e.response?.data?.error || 'No se pudo reoptimizar la ruta. El orden anterior se mantuvo.' },
      }));
    } finally {
      setReoptimizeBusy(null);
    }
  }

  async function toggleRouteLoad(route, itemName) {
    if (route.status !== 'sent' || loadBusy) return;
    const checklist = route.load_checklist && typeof route.load_checklist === 'object' ? route.load_checklist : {};
    const checked = !checklist[itemName];
    const busyKey = `${route.id}:${itemName}`;
    setLoadBusy(busyKey);
    setRoutes(current => current.map(r => r.id === route.id
      ? { ...r, load_checklist: { ...(r.load_checklist || {}), [itemName]: checked } }
      : r));
    try {
      const { data } = await api.patch(`/delivery/routes/${route.id}/load-checklist`, { itemName, checked });
      setRoutes(current => current.map(r => r.id === route.id
        ? { ...r, load_checklist: data.loadChecklist || {} }
        : r));
    } catch (e) {
      setRoutes(current => current.map(r => r.id === route.id
        ? { ...r, load_checklist: { ...(r.load_checklist || {}), [itemName]: !checked } }
        : r));
      alert(e.response?.data?.error || 'No se pudo guardar la revisión de carga');
    } finally {
      setLoadBusy('');
    }
  }

  const s = panelStyles(colors);

  if (loading) return <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: colors.textMuted, fontSize: '14px' }}>Cargando historial...</div>;
  if (error)   return <div style={{ padding: '24px', color: colors.red, fontSize: '14px' }}>{error} <button onClick={load} style={{ marginLeft: '8px', color: colors.blue, background: 'none', border: 'none', cursor: 'pointer' }}>Reintentar</button></div>;
  if (routes.length === 0) return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '12px', color: colors.textMuted }}>
      <Truck size={48} opacity={0.3} />
      <p style={{ margin: 0 }}>Todavía no hay rutas creadas</p>
    </div>
  );

  return (
    <div style={{ overflowY: 'auto', width: '100%', maxWidth: 1360, height: '100%', margin: '0 auto', padding: 12, boxSizing: 'border-box' }}>
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 8 }}>
        <button onClick={load} style={{ display: 'flex', alignItems: 'center', gap: '6px', background: 'none', border: `1px solid ${colors.border}`, borderRadius: '8px', padding: '6px 12px', color: colors.textSecondary, cursor: 'pointer', fontSize: '12px' }}>
          <RotateCcw size={12} /> Actualizar
        </button>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {routes.map(route => {
          const meta    = STATUS_META[route.status] || { label: route.status, color: '#fff' };
          const isExp   = expanded === route.id;
          const total   = parseInt(route.order_count) || 0;
          const routeOpen = ['draft', 'sent', 'in_progress'].includes(route.status);
          const cashVisits = (route.cash_collections || []).filter(visit => !routeOpen || visit.status !== 'paid_by_transfer');
          const pendingCashCount = cashVisits.filter(visit => visit.status === 'pending').length;
          const cashPoints = cashVisits.map(visit => cashCollectionMapPoint(visit)).filter(Boolean)
            .map(point => ({ ...point, editKey: undefined }));
          const statuses = route.stop_statuses || {};
          const canEditStops = ['draft', 'sent', 'in_progress'].includes(route.status);
          const routeStops = route.optimized_route?.length ? route.optimized_route : (route.orders || []);
          const editableStops = canEditStops ? routeStops.filter(stop => editableDeliveryStop(stop)
            && (statuses[deliveryStopKey(stop)] || 'pending') === 'pending') : [];
          const done    = Object.values(statuses).filter(v => v === 'entregado').length;
          const partial = Object.values(statuses).filter(v => v === 'partial').length;
          const failed  = Object.values(statuses).filter(v => v === 'cancelled' || v === 'not_delivered').length;

          return (
            <div key={route.id} style={{ backgroundColor: colors.bgCard, borderRadius: '12px', border: `1px solid ${colors.border}`, overflow: 'hidden' }}>
              {/* Header de la ruta */}
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px 12px', padding: '8px 12px' }}>
                <button type="button" aria-expanded={isExp} aria-controls={isExp ? `route-details-${route.id}` : undefined}
                  onClick={() => setExpanded(isExp ? null : route.id)}
                  style={{ display: 'flex', alignItems: 'center', gap: 8, flex: '1 1 280px', minWidth: 0, background: 'none', border: 0, padding: '3px 0', color: colors.textPrimary, textAlign: 'left', cursor: 'pointer' }}>
                  <span aria-hidden="true" style={{ display: 'flex', flexShrink: 0, color: colors.textSecondary }}>
                    {isExp ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                  </span>
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <span style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '3px 8px', marginBottom: 3 }}>
                      <span style={{ color: colors.textPrimary, fontWeight: 700, fontSize: '14px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {route.name}
                      </span>
                      <span style={{ backgroundColor: `${meta.color}22`, color: meta.color, border: `1px solid ${meta.color}55`, borderRadius: '6px', padding: '2px 8px', fontSize: '11px', fontWeight: 700, flexShrink: 0 }}>
                        {meta.label}
                      </span>
                    </span>
                    <span style={{ display: 'flex', flexWrap: 'wrap', gap: '3px 10px', color: colors.textSecondary, fontSize: 12 }}>
                      <span>{(route.delivery_stops?.length ?? total) + cashVisits.length} paradas</span>
                       {cashVisits.length > 0 && <span>{cashVisits.length} {cashVisits.length === 1 ? 'cobro' : 'cobros'} en efectivo</span>}
                      {route.firstPurchases && (
                        <span style={{ color: colors.textPrimary, fontWeight: 600 }}>
                          {route.firstPurchases.count} {route.firstPurchases.count === 1 ? 'primera compra' : 'primeras compras'}
                          {route.firstPurchases.unverified > 0 && ` · ${route.firstPurchases.unverified} sin verificar`}
                        </span>
                      )}
                      {route.firstPurchasesUnavailable && <span>Primeras compras sin verificar</span>}
                      {done > 0    && <span style={{ color: '#22c55e' }}>✓ {done}</span>}
                      {partial > 0 && <span style={{ color: '#f59e0b' }}>◐ {partial}</span>}
                      {failed > 0  && <span style={{ color: '#f87171' }}>✕ {failed}</span>}
                      {route.driver_name && <span>👤 {route.driver_name}</span>}
                      {route.total_distance && <span>{route.total_distance}</span>}
                    </span>
                  </span>
                </button>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {route.status === 'completed' && (
                    <button onClick={e => { e.stopPropagation(); handleTestClone(route); }}
                      disabled={cloneBusy === route.id}
                      title="Copia direcciones y productos con clientes ficticios para probar la app móvil"
                      style={{ background: '#38bdf818', border: '1px solid #38bdf866', borderRadius: '6px', padding: '4px 8px', cursor: cloneBusy === route.id ? 'wait' : 'pointer', color: '#38bdf8', fontSize: '12px', whiteSpace: 'nowrap', opacity: cloneBusy === route.id ? 0.6 : 1 }}>
                      {cloneBusy === route.id ? 'Creando…' : '🧪 Probar en móvil'}
                    </button>
                  )}
                  {route.status === 'draft' && (
                    <button onClick={e => { e.stopPropagation(); handleDelete(route.id); }}
                      title="Eliminar borrador"
                      style={{ background: 'none', border: `1px solid ${colors.border}`, borderRadius: '6px', padding: '4px 8px', cursor: 'pointer', color: colors.red, fontSize: '12px' }}>
                      <X size={13} />
                    </button>
                  )}
                  {canEditStops && routeStops.length > 0 && (
                      <button onClick={e => { e.stopPropagation(); handleReoptimize(route); }}
                        disabled={reoptimizeBusy !== null}
                        title={route.status === 'in_progress' ? 'Conserva las paradas atendidas y reordena solamente las pendientes' : 'Vuelve a calcular el orden de las paradas'}
                        style={{ display: 'flex', alignItems: 'center', gap: '5px', background: '#38bdf818', border: '1px solid #38bdf866', borderRadius: '6px', padding: '4px 8px', cursor: reoptimizeBusy !== null ? 'wait' : 'pointer', color: '#38bdf8', fontSize: '12px', whiteSpace: 'nowrap', opacity: reoptimizeBusy !== null ? 0.65 : 1 }}>
                        <RotateCcw size={12} /> {reoptimizeBusy === route.id ? 'Reoptimizando…' : 'Reoptimizar'}
                      </button>
                  )}
                  {(route.status === 'sent' || route.status === 'in_progress') && (
                    <>
                      <button onClick={e => { e.stopPropagation(); handleFinish(route); }}
                        title="Dar por terminada la ruta"
                        style={{ background: '#22c55e18', border: '1px solid #22c55e66', borderRadius: '6px', padding: '4px 8px', cursor: 'pointer', color: '#22c55e', fontSize: '12px', whiteSpace: 'nowrap' }}>
                        ✓ Terminar ruta
                      </button>
                      <button onClick={e => { e.stopPropagation(); handleCancel(route.id); }}
                        title="Cancelar ruta"
                        style={{ background: 'none', border: `1px solid ${colors.border}`, borderRadius: '6px', padding: '4px 8px', cursor: 'pointer', color: colors.red, fontSize: '12px' }}>
                        Cancelar
                      </button>
                    </>
                  )}
                  {route.status === 'cancelled' && (
                    <button onClick={e => { e.stopPropagation(); handleRelease(route.id); }}
                      title="Devolver los pedidos a por despachar"
                      style={{ background: 'none', border: `1px solid ${colors.border}`, borderRadius: '6px', padding: '4px 8px', cursor: 'pointer', color: colors.textSecondary, fontSize: '12px', whiteSpace: 'nowrap' }}>
                      ↩ Devolver pedidos
                    </button>
                  )}
                </div>
              </div>

              {/* Detalle expandido */}
              {isExp && (
                <div id={`route-details-${route.id}`} style={{ borderTop: `1px solid ${colors.border}`, padding: '10px 12px' }}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 14px', marginBottom: 10, color: colors.textSecondary, fontSize: 12 }}>
                    {(route.driver_name || route.driver_phone) && (
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                        <Phone size={12} aria-hidden="true" /> {route.driver_name} {route.driver_phone}
                      </span>
                    )}
                    {route.created_at && <span>Creada: {new Date(route.created_at).toLocaleString('es-CL')}</span>}
                    {route.sent_at    && <span>Enviada: {new Date(route.sent_at).toLocaleString('es-CL')}</span>}
                    {route.started_at && <span>Iniciada: {new Date(route.started_at).toLocaleString('es-CL')}</span>}
                    {route.completed_at && <span>Completada: {new Date(route.completed_at).toLocaleString('es-CL')}</span>}
                  </div>
                  {reoptimizeResult[route.id] && (
                    <div role="status" style={{
                      marginBottom: '12px', padding: '9px 11px', borderRadius: '8px', fontSize: '12px', lineHeight: 1.4,
                      color: reoptimizeResult[route.id].kind === 'error' ? '#fca5a5' : reoptimizeResult[route.id].kind === 'success' ? '#86efac' : colors.textSecondary,
                      backgroundColor: reoptimizeResult[route.id].kind === 'error' ? '#ef444418' : reoptimizeResult[route.id].kind === 'success' ? '#22c55e18' : colors.bg,
                      border: `1px solid ${reoptimizeResult[route.id].kind === 'error' ? '#ef444455' : reoptimizeResult[route.id].kind === 'success' ? '#22c55e55' : colors.border}`,
                    }}>
                      {reoptimizeResult[route.id].message}
                    </div>
                  )}
                  {((canEditStops && routeStops.length > 0) || cashPoints.length > 0) && (
                    <section aria-label="Ubicaciones de la ruta" style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginBottom: 12 }}>
                      {editableStops.length > 0 && (
                        <div style={{ flex: '1 1 410px', minWidth: 0, backgroundColor: colors.bg, border: `1px solid ${colors.border}`, borderRadius: 10 }}>
                          <h3 id={`route-locations-${route.id}`} style={{ margin: 0, padding: '8px 10px', fontSize: 12, color: colors.textPrimary, borderBottom: `1px solid ${colors.border}` }}>
                            Ubicaciones editables ({editableStops.length})
                          </h3>
                          <div role="region" aria-labelledby={`route-locations-${route.id}`} tabIndex={0}
                            style={{ maxHeight: 214, overflowY: 'auto' }}>
                            {editableStops.map(stop => {
                              const address = [...new Set([stop.fullAddress, stop.address2, stop.addressDescription]
                                .map(value => String(value ?? '').trim()).filter(Boolean))].join(' · ');
                              return (
                                <div key={deliveryStopKey(stop)} style={{ display: 'flex', gap: 8, justifyContent: 'space-between', alignItems: 'center',
                                  padding: '6px 10px', borderBottom: `1px solid ${colors.border}`, fontSize: 12 }}>
                                  <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                                    <strong style={{ color: colors.textPrimary }}>{stop.customerName || stop.orderName}</strong>
                                    <div style={{ color: colors.textSecondary, lineHeight: 1.35 }}>{address || 'Sin dirección'}</div>
                                  </div>
                                  <button type="button" disabled={reoptimizeBusy !== null}
                                    style={{ ...ui.btn(colors, 'secondary'), flexShrink: 0, padding: '5px 7px', fontSize: 11 }}
                                    onClick={() => setEditLocation({ routeId: route.id, order: stop })}>Editar ubicación</button>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}
                      {(routeStops.some(mapCoordinates) || cashPoints.length > 0) && (
                        <div style={{ flex: '1 1 360px', minWidth: 0, maxWidth: editableStops.length ? undefined : 640 }}>
                          <RouteMap colors={colors} height={248}
                            points={[...routeStops.map((stop, index) => ({
                              lat: stop.lat, lng: stop.lng, label: index + 1, name: stop.customerName, address: stop.fullAddress,
                              delivered: statuses[deliveryStopKey(stop)] === 'entregado',
                              coverageStatus: stop.coverage?.status,
                              editKey: reoptimizeBusy === null && editableStops.includes(stop) ? deliveryStopKey(stop) : undefined,
                            })), ...cashPoints]}
                            onEditLocation={key => setEditLocation({ routeId: route.id, order: editableStops.find(stop => deliveryStopKey(stop) === key) })} />
                        </div>
                      )}
                    </section>
                  )}
                  {/* Carga consolidada y auditoría por parada. El administrador
                      puede marcarla aquí antes de que el chofer inicie la ruta. */}
                  {(() => {
                    const stops = Array.isArray(route.optimized_route) && route.optimized_route.length
                      ? route.optimized_route
                      : (Array.isArray(route.orders) ? route.orders : []);
                    if (!stops.length && cashVisits.length) return null;
                    const details = buildManifestDetails(stops);
                    const { totalAmount, totalEggs, unknownEggPackages } = summarizeRouteLoad(stops);
                    if (!details.length) return (
                      <div style={{ marginBottom: '14px', padding: '12px', border: `1px solid ${colors.border}`, borderRadius: '10px', color: colors.red, fontSize: '12px' }}>
                        <div style={{ color: colors.textPrimary, fontWeight: 700 }}>Monto de la ruta {CLP(totalAmount)}</div>
                        Esta ruta no tiene productos detallados. Revisa los pedidos antes de iniciar el reparto.
                      </div>
                    );
                    const checklist = route.load_checklist && typeof route.load_checklist === 'object' ? route.load_checklist : {};
                    const checklistInvalidated = checklist.__invalidated === true;
                    const reviewed = details.filter(item => checklist[item.name] === true).length;
                    const canCheck = route.status === 'sent';
                    const showBreakdown = !!loadBreakdown[route.id];
                    const totalUnits = details.reduce((sum, item) => sum + item.quantity, 0);
                    return (
                      <div style={{ marginBottom: '16px', border: `1px solid ${checklistInvalidated ? '#f59e0b88' : colors.border}`, borderRadius: '12px', overflow: 'hidden', backgroundColor: colors.bg }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '11px 12px', borderBottom: `1px solid ${colors.border}` }}>
                          <Package size={16} color={colors.green} />
                          <div style={{ flex: 1 }}>
                            <div style={{ color: colors.textPrimary, fontWeight: 800, fontSize: '13px' }}>Carga de esta ruta</div>
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 18px', marginTop: '4px', color: colors.textPrimary, fontSize: '14px', fontWeight: 700 }}>
                              <span>Monto de la ruta {CLP(totalAmount)}</span>
                              <span>{totalEggs.toLocaleString('es-CL')} huevos{unknownEggPackages > 0 ? ' contabilizados' : ' en total'}</span>
                            </div>
                            {unknownEggPackages > 0 && (
                              <div style={{ color: colors.textSecondary, fontSize: '11px', marginTop: '2px' }}>
                                Formato sin confirmar en {unknownEggPackages.toLocaleString('es-CL')} envases de huevos.
                              </div>
                            )}
                            <div style={{ color: colors.textMuted, fontSize: '11px', marginTop: '2px' }}>
                              {totalUnits} unidades · {checklistInvalidated ? 'checklist desactivado' : `${reviewed}/${details.length} productos revisados`}
                            </div>
                          </div>
                          {checklistInvalidated && (
                            <span style={{ color: '#fbbf24', backgroundColor: '#f59e0b18', border: '1px solid #f59e0b55', borderRadius: '999px', padding: '4px 8px', fontSize: '10px', fontWeight: 800 }}>
                              Desactivado
                            </span>
                          )}
                          <button onClick={() => setLoadBreakdown(current => ({ ...current, [route.id]: !showBreakdown }))}
                            style={{ background: 'none', border: `1px solid ${colors.border}`, borderRadius: '7px', padding: '5px 9px', color: colors.blue, cursor: 'pointer', fontSize: '11px', fontWeight: 700 }}>
                            {showBreakdown ? 'Ocultar cálculo' : 'Ver cálculo por cliente'}
                          </button>
                        </div>
                        {details.map(item => {
                          const checked = checklist[item.name] === true;
                          const busy = loadBusy === `${route.id}:${item.name}`;
                          return (
                            <div key={item.name} style={{ borderBottom: `1px solid ${colors.border}` }}>
                              <button type="button" onClick={() => toggleRouteLoad(route, item.name)} disabled={!canCheck || !!loadBusy}
                                title={canCheck ? 'Marcar producto como revisado físicamente' : 'La carga solo se modifica antes de iniciar el reparto'}
                                style={{ width: '100%', display: 'flex', alignItems: 'center', gap: '10px', padding: '9px 12px', background: 'none', border: 'none', color: colors.textPrimary, cursor: canCheck ? 'pointer' : 'default', textAlign: 'left', opacity: busy || checklistInvalidated ? 0.55 : 1 }}>
                                <span style={{ width: '20px', height: '20px', borderRadius: '5px', border: `2px solid ${checked ? colors.green : colors.border}`, backgroundColor: checked ? colors.green : 'transparent', color: '#052e16', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontWeight: 900, flexShrink: 0 }}>{checked ? '✓' : ''}</span>
                                <span style={{ flex: 1, fontSize: '13px', textDecoration: checked ? 'line-through' : 'none', color: checked ? colors.textMuted : colors.textPrimary }}>{item.name}</span>
                                <span style={{ minWidth: '42px', textAlign: 'center', padding: '3px 8px', borderRadius: '999px', backgroundColor: `${colors.green}20`, color: colors.green, fontWeight: 800, fontSize: '13px' }}>{item.quantity}</span>
                              </button>
                              {showBreakdown && (
                                <div style={{ padding: '0 12px 9px 42px', display: 'flex', flexDirection: 'column', gap: '3px' }}>
                                  {item.stops.map((stop, index) => (
                                    <div key={`${stop.stopNumber}-${stop.customer}-${index}`} style={{ display: 'flex', justifyContent: 'space-between', gap: '12px', color: colors.textMuted, fontSize: '11px' }}>
                                      <span>{stop.stopNumber}. {stop.customer}</span>
                                      <strong style={{ color: colors.textSecondary }}>× {stop.quantity}</strong>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        })}
                        <div style={{ padding: '8px 12px', color: colors.textMuted, fontSize: '11px', lineHeight: 1.4 }}>
                          {checklistInvalidated
                            ? 'Checklist desactivado: se agregó una parada después de iniciar el reparto. La lista muestra la carga actual, pero ya no certifica la revisión inicial.'
                            : canCheck
                            ? 'Marca cada fila después de contar físicamente la carga. El mismo avance aparecerá en la app del repartidor.'
                            : 'Esta es la carga registrada al preparar la ruta. El checklist queda en modo consulta después de iniciar.'}
                        </div>
                      </div>
                    );
                  })()}
                  {['sent', 'in_progress', 'completed'].includes(route.status) && <RouteDispatchControls
                    route={route} colors={colors}
                    loadReady={(() => {
                      const details = buildManifestDetails(route.optimized_route?.length ? route.optimized_route : route.orders);
                      if (!routeStops.length) return pendingCashCount > 0;
                      return details.length > 0 && details.every(item => route.load_checklist?.[item.name] === true);
                    })()}
                    onUpdated={updated => setRoutes(previous => previous.map(item => item.id === route.id ? { ...item, ...updated } : item))}
                  />}
                  {route.cash_collections?.length > 0 && <div style={{ display:'grid', gap:8, marginBottom:12 }}>
                    <strong>Cobros en efectivo</strong>
                    {cashVisits.map(visit => <CashCollectionCard key={visit.id} visit={visit} colors={colors}>
                      {visit.status === 'pending' && ['sent','in_progress','completed'].includes(route.status) &&
                        <form onSubmit={event => resolveCashVisit(event, visit)} style={{ display:'flex', flexWrap:'wrap', gap:8 }}>
                          <label>Monto recibido <input name="collected" type="number" min="0" step="1" max={visit.scheduled_balance}
                            required placeholder="0 si no cobró" style={{ width:130 }} /></label>
                          <button disabled={cashVisitBusy} type="submit">Confirmar visita</button>
                        </form>}
                    </CashCollectionCard>)}
                  </div>}
                  {/* Paradas de la ruta (compacto). El detalle de pagos, notas,
                      ventas extra y cobranza vive en 📦 Despachos — aquí solo
                      qué lleva la ruta y su estado, para operar sobre ella. */}
                  {(() => {
                    const ordersList = Array.isArray(route.orders) ? route.orders : [];
                    if (ordersList.length === 0) return null;
                    return (
                      <>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
                          <span style={{ fontSize: '11px', color: colors.textMuted, textTransform: 'uppercase', letterSpacing: '0.5px' }}>Pedidos ({ordersList.length})</span>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                            <span style={{ fontSize: '11px', color: colors.textMuted }}>El detalle y la cobranza están en 📦 Despachos</span>
                            {['draft', 'sent', 'in_progress'].includes(route.status) && addFor !== route.id && (
                              <button onClick={() => openAdd(route)}
                                title={route.status === 'in_progress' ? 'Agregar al final de la ruta y desactivar el checklist de carga' : 'Agregar una parada a esta ruta'}
                                style={{ display: 'flex', alignItems: 'center', gap: '6px', background: route.status === 'in_progress' ? '#f59e0b18' : 'none', border: `1px solid ${route.status === 'in_progress' ? '#f59e0b66' : colors.border}`, borderRadius: '8px', padding: '6px 10px', color: route.status === 'in_progress' ? '#fbbf24' : colors.blue, cursor: 'pointer', fontSize: '12px', fontWeight: 700, whiteSpace: 'nowrap' }}>
                                + Agregar parada
                              </button>
                            )}
                          </div>
                        </div>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                          {ordersList.map((o, idx) => {
                            const key = `${o.source}_${o.id}`;
                            const st  = statuses[key] || 'pending';
                            const col = st === 'entregado' ? '#22c55e' : st === 'partial' ? '#f59e0b' : st === 'cancelled' ? '#f87171' : st === 'not_delivered' ? '#38bdf8' : '#fb923c';
                            return (
                              <span key={key} title={st === 'entregado' ? 'Entregado' : st === 'partial' ? 'Entrega parcial' : st === 'cancelled' ? 'Cancelado' : st === 'not_delivered' ? 'Sin entrega' : st === 'postponed' ? 'Reprogramado' : 'Pendiente'}
                                style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', color: colors.textSecondary, backgroundColor: colors.bg, border: `1px solid ${colors.border}`, borderRadius: '999px', padding: '3px 10px', maxWidth: '220px' }}>
                                <span style={{ width: '8px', height: '8px', borderRadius: '50%', backgroundColor: col, flexShrink: 0 }} />
                                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{idx + 1}. {o.customerName || key}</span>
                                {['draft', 'sent'].includes(route.status) && ['bot', 'shopify'].includes(o.source) && st === 'pending' && (
                                  <button type="button" disabled={removingOrder !== null}
                                    onClick={() => removeRouteOrder(route, o)}
                                    aria-label={`Quitar de la ruta: ${o.orderName || o.customerName || key}`}
                                    style={{ flexShrink: 0, border: 0, padding: '2px 0', background: 'none', color: '#f87171', cursor: removingOrder ? 'wait' : 'pointer', fontSize: '11px' }}>
                                    {removingOrder === key ? 'Quitando…' : 'Quitar'}
                                  </button>
                                )}
                              </span>
                            );
                          })}
                        </div>
                      </>
                    );
                  })()}

                  {/* ── Agregar pedido a esta ruta ── */}
                  {['draft', 'sent', 'in_progress'].includes(route.status) && addFor === route.id && (
                    <div style={{ marginTop: '12px', borderTop: `1px dashed ${colors.border}`, paddingTop: '12px' }}>
                      <div style={{ backgroundColor: colors.bg, borderRadius: '10px', border: `1px solid ${colors.border}`, padding: '10px' }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                            <span style={{ color: colors.textPrimary, fontWeight: 700, fontSize: '13px' }}>Pedidos pendientes</span>
                            <button onClick={() => setAddFor(null)} style={{ background: 'none', border: 'none', color: colors.textMuted, cursor: 'pointer', fontSize: '12px' }}>✕ cerrar</button>
                          </div>
                          {addPool.length === 0 ? (
                            <div style={{ color: colors.textMuted, fontSize: '12px', padding: '8px 0' }}>No hay pedidos pendientes para agregar.</div>
                          ) : (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', maxHeight: '220px', overflowY: 'auto' }}>
                              {addPool.map(o => {
                                const key = `${o.source}_${o.id}`;
                                const on = addSel.has(key);
                                return (
                                  <label key={key} style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '6px 8px', borderRadius: '6px', cursor: 'pointer', backgroundColor: on ? `${colors.blue}18` : 'transparent' }}>
                                    <input type="checkbox" checked={on} onChange={() => {
                                      setAddSel(prev => { const n = new Set(prev); n.has(key) ? n.delete(key) : n.add(key); return n; });
                                    }} />
                                    <span style={{ flex: 1, minWidth: 0, fontSize: '12px', color: colors.textPrimary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                      {o.customerName || o.orderName}
                                      <span style={{ color: colors.textMuted }}> · {[o.fullAddress || mapCoordinates(o)?.join(', ') || 'sin dirección', o.address2, o.addressDescription].filter(Boolean).join(' · ')}</span>
                                      {o.dispatchCount > 0 && <span style={{ color: '#fb923c', fontWeight: 700 }}> · 🔁 {o.dispatchCount + 1}º</span>}
                                    </span>
                                    <span style={{ fontSize: '12px', fontWeight: 700, color: colors.green }}>${Number(o.totalPrice || 0).toLocaleString('es-CL')}</span>
                                  </label>
                                );
                              })}
                            </div>
                          )}
                          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '10px' }}>
                            <button disabled={addBusy || addSel.size === 0} onClick={() => confirmAdd(route)}
                              style={{ background: addSel.size ? colors.blue : colors.border, color: '#fff', border: 'none', borderRadius: '8px', padding: '7px 14px', cursor: addSel.size ? 'pointer' : 'default', fontSize: '12px', fontWeight: 700, opacity: addBusy ? 0.6 : 1 }}>
                              {addBusy ? 'Agregando...' : `Agregar ${addSel.size || ''}`}
                            </button>
                          </div>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
      {editLocation?.order && <DeliveryLocationDialog order={editLocation.order} routeId={editLocation.routeId} colors={colors}
        onSaved={(updated, optimization) => applyRouteLocation(editLocation.routeId, updated, optimization)} onClose={() => setEditLocation(null)} />}
    </div>
  );
}

// ─── Gastos rendidos por los repartidores ───────────────────────────────────
function GastosRepartos({ colors }) {
  const today = isoDay(new Date());
  const monthStart = `${today.slice(0, 8)}01`;
  const [expenses, setExpenses] = useState([]);
  const [loading, setLoading]   = useState(true);
  const [total, setTotal]       = useState(0);
  const [count, setCount]       = useState(0);
  const [byDay, setByDay]       = useState([]);
  const [from, setFrom]         = useState(monthStart);
  const [to, setTo]             = useState(today);
  const [draftFrom, setDraftFrom] = useState(monthStart);
  const [draftTo, setDraftTo]     = useState(today);
  const [rangeError, setRangeError] = useState('');
  const [photo, setPhoto]       = useState(null); // url en modal

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (from) params.set('from', from);
      if (to) params.set('to', to);
      const r = await api.get(`/delivery/expenses${params.size ? `?${params}` : ''}`);
      setExpenses(r.data.expenses || []);
      setTotal(r.data.total || 0);
      setCount(r.data.count ?? (r.data.expenses || []).length);
      setByDay(r.data.byDay || []);
    } catch {
      setExpenses([]);
      setTotal(0);
      setCount(0);
      setByDay([]);
    }
    finally { setLoading(false); }
  }, [from, to]);
  useEffect(() => { load(); }, [load]);

  const token = authSession.token || '';
  const photoUrl = id => `${API_BASE}/api/delivery/expenses/${id}/photo?_token=${encodeURIComponent(token)}`;
  const clp = n => `$${Math.round(Number(n) || 0).toLocaleString('es-CL')}`;
  const average = count ? total / count : 0;

  const shiftDay = (date, delta) => {
    const [year, month, day] = date.split('-').map(Number);
    const shifted = new Date(Date.UTC(year, month - 1, day + delta));
    return shifted.toISOString().slice(0, 10);
  };

  const setPreset = (preset) => {
    let nextFrom = '';
    let nextTo = '';
    if (preset === 'today') nextFrom = nextTo = today;
    if (preset === 'week') { nextFrom = shiftDay(today, -6); nextTo = today; }
    if (preset === 'month') { nextFrom = monthStart; nextTo = today; }
    setDraftFrom(nextFrom);
    setDraftTo(nextTo);
    setRangeError('');
    setFrom(nextFrom);
    setTo(nextTo);
  };

  const applyRange = () => {
    if (draftFrom && draftTo && draftFrom > draftTo) {
      setRangeError('La fecha inicial no puede ser posterior a la fecha final.');
      return;
    }
    setRangeError('');
    setFrom(draftFrom);
    setTo(draftTo);
  };

  const rangeLabel = !from && !to
    ? 'Todos los registros'
    : from === to
      ? new Date(`${from}T12:00:00`).toLocaleDateString('es-CL')
      : `${from ? new Date(`${from}T12:00:00`).toLocaleDateString('es-CL') : 'Inicio'} – ${to ? new Date(`${to}T12:00:00`).toLocaleDateString('es-CL') : 'Hoy'}`;

  async function del(id) {
    try { await api.delete(`/delivery/expenses/${id}`); load(); } catch {}
  }

  return (
    <div style={{ height: '100%', minHeight: 0, overflowY: 'auto', padding: '20px', boxSizing: 'border-box' }}>
      <div style={{ position: 'sticky', top: '-20px', zIndex: 4, backgroundColor: colors.bgPanel, padding: '20px 0 14px', marginTop: '-20px' }}>
        <div style={{ display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: '16px', flexWrap: 'wrap', marginBottom: '12px' }}>
          <div>
            <div style={{ color: colors.textPrimary, fontWeight: 800, fontSize: '17px' }}>Gastos rendidos</div>
            <div style={{ color: colors.textMuted, fontSize: '12px', marginTop: '3px' }}>{rangeLabel}</div>
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            {[
              ['today', 'Hoy'],
              ['week', '7 días'],
              ['month', 'Este mes'],
              ['all', 'Todo'],
            ].map(([key, label]) => (
              <button key={key} onClick={() => setPreset(key)} style={{
                padding: '7px 11px', borderRadius: '8px', cursor: 'pointer', fontSize: '12px', fontWeight: 650,
                border: `1px solid ${colors.border}`, backgroundColor: 'transparent', color: colors.textSecondary,
              }}>{label}</button>
            ))}
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'flex-end', gap: '10px', flexWrap: 'wrap', padding: '12px', borderRadius: '12px', backgroundColor: colors.bgCard, border: `1px solid ${colors.border}` }}>
          <DateField label="Desde" value={draftFrom} onChange={setDraftFrom} colors={colors} />
          <DateField label="Hasta" value={draftTo} onChange={setDraftTo} colors={colors} />
          <button onClick={applyRange} disabled={loading} style={{
            padding: '9px 16px', height: '38px', border: 'none', borderRadius: '8px', cursor: loading ? 'wait' : 'pointer',
            backgroundColor: colors.green, color: '#fff', fontSize: '13px', fontWeight: 750, opacity: loading ? 0.65 : 1,
          }}>{loading ? 'Filtrando…' : 'Aplicar filtro'}</button>
          {rangeError && <span style={{ color: colors.red, fontSize: '12px', width: '100%' }}>{rangeError}</span>}
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '10px', marginBottom: '12px' }}>
        <SummaryCard label="Total del período" value={clp(total)} accent={colors.green} colors={colors} />
        <SummaryCard label="Gastos registrados" value={count.toLocaleString('es-CL')} colors={colors} />
        <SummaryCard label="Promedio por gasto" value={clp(average)} colors={colors} />
      </div>

      {byDay.length > 0 && <DailyExpenseChart data={byDay} clp={clp} colors={colors} />}

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', margin: '18px 0 10px' }}>
        <span style={{ color: colors.textPrimary, fontWeight: 700, fontSize: '14px' }}>Detalle ({count})</span>
        {count > expenses.length && <span style={{ color: colors.textMuted, fontSize: '11px' }}>Mostrando los últimos {expenses.length}</span>}
      </div>

      {loading && expenses.length === 0 ? (
        <div style={{ padding: '50px', textAlign: 'center', color: colors.textMuted, fontSize: '14px' }}>Cargando gastos…</div>
      ) : expenses.length === 0 ? (
        <p style={{ color: colors.textMuted, fontSize: '14px' }}>Aún no hay gastos rendidos. El repartidor los agrega desde la app (💸 Gasto en la ruta).</p>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          {expenses.map(e => (
            <div key={e.id} style={{ display: 'flex', alignItems: 'center', gap: '12px', backgroundColor: colors.bgCard, border: `1px solid ${colors.border}`, borderRadius: '10px', padding: '12px 14px' }}>
              {e.has_photo ? (
                <img src={photoUrl(e.id)} alt="boleta" onClick={() => setPhoto(photoUrl(e.id))}
                  style={{ width: '48px', height: '48px', borderRadius: '8px', objectFit: 'cover', cursor: 'pointer', flexShrink: 0 }} />
              ) : (
                <div style={{ width: '48px', height: '48px', borderRadius: '8px', backgroundColor: colors.bgApp, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, color: colors.textMuted, fontSize: '18px' }}>🧾</div>
              )}
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ color: colors.textPrimary, fontWeight: 700, fontSize: '14px' }}>
                  {e.category || 'Gasto'} · {clp(e.amount)}
                </div>
                <div style={{ color: colors.textSecondary, fontSize: '12px' }}>
                  {e.driver_name || 'Repartidor'} · {new Date(e.created_at).toLocaleDateString('es-CL')} {new Date(e.created_at).toLocaleTimeString('es-CL', { hour: '2-digit', minute: '2-digit' })}
                  {e.note ? ` · ${e.note}` : ''}
                </div>
              </div>
              <button onClick={() => del(e.id)} style={{ background: 'none', border: 'none', color: colors.textMuted, cursor: 'pointer', fontSize: '13px' }}>Eliminar</button>
            </div>
          ))}
        </div>
      )}

      {photo && (
        <div onClick={() => setPhoto(null)} style={{ position: 'fixed', inset: 0, zIndex: 60, backgroundColor: 'rgba(0,0,0,0.8)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '30px' }}>
          <img src={photo} alt="boleta" style={{ maxWidth: '90%', maxHeight: '90%', borderRadius: '8px' }} />
        </div>
      )}
    </div>
  );
}

function DateField({ label, value, onChange, colors }) {
  return (
    <label style={{ display: 'flex', flexDirection: 'column', gap: '5px', minWidth: '155px' }}>
      <span style={{ color: colors.textSecondary, fontSize: '11px', fontWeight: 650 }}>{label}</span>
      <input type="date" value={value} onChange={event => onChange(event.target.value)} style={{
        height: '38px', boxSizing: 'border-box', padding: '0 10px', borderRadius: '8px',
        border: `1px solid ${colors.borderStrong}`, backgroundColor: colors.bgInput,
        color: colors.textPrimary, colorScheme: 'dark', fontSize: '13px', outline: 'none',
      }} />
    </label>
  );
}

function SummaryCard({ label, value, accent, colors }) {
  return (
    <div style={{ padding: '14px 16px', backgroundColor: colors.bgCard, border: `1px solid ${colors.border}`, borderRadius: '11px' }}>
      <div style={{ color: colors.textSecondary, fontSize: '11px', marginBottom: '5px' }}>{label}</div>
      <div style={{ color: accent || colors.textPrimary, fontSize: '20px', fontWeight: 800 }}>{value}</div>
    </div>
  );
}

function DailyExpenseChart({ data, clp, colors }) {
  const max = Math.max(...data.map(item => Number(item.total) || 0), 1);
  return (
    <div style={{ backgroundColor: colors.bgCard, border: `1px solid ${colors.border}`, borderRadius: '11px', padding: '14px 16px' }}>
      <div style={{ color: colors.textPrimary, fontWeight: 700, fontSize: '13px', marginBottom: '12px' }}>Total por día</div>
      <div style={{ display: 'flex', alignItems: 'flex-end', gap: '8px', height: '112px', overflowX: 'auto', paddingBottom: '3px' }}>
        {data.map(item => {
          const amount = Number(item.total) || 0;
          const date = new Date(`${String(item.day).slice(0, 10)}T12:00:00`);
          return (
            <div key={item.day} title={`${date.toLocaleDateString('es-CL')}: ${clp(amount)} · ${item.count} gasto${item.count === 1 ? '' : 's'}`}
              style={{ minWidth: '54px', height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'flex-end', alignItems: 'center', gap: '5px' }}>
              <span style={{ color: colors.textSecondary, fontSize: '10px', whiteSpace: 'nowrap' }}>{clp(amount)}</span>
              <div style={{ width: '30px', height: `${Math.max(7, Math.round((amount / max) * 64))}px`, borderRadius: '6px 6px 2px 2px', backgroundColor: colors.green, opacity: 0.85 }} />
              <span style={{ color: colors.textMuted, fontSize: '10px', whiteSpace: 'nowrap' }}>{date.toLocaleDateString('es-CL', { day: '2-digit', month: '2-digit' })}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ─── Estilos compartidos ─────────────────────────────────────────────────────

function panelStyles(colors) {
  return {
    btn: {
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      backgroundColor: colors.green, color: '#fff',
      border: 'none', borderRadius: '10px', padding: '10px 18px',
      fontWeight: 700, fontSize: '14px', cursor: 'pointer',
    },
  };
}

function inputStyle(colors) {
  return {
    flex: 1, padding: '10px 12px', borderRadius: '8px',
    border: `1px solid ${colors.border}`,
    backgroundColor: colors.bgCard,
    color: colors.textPrimary, fontSize: '14px',
    outline: 'none',
  };
}
