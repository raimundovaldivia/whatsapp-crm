import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { C, R } from '../theme';

const COLORS = {
  blancos: { label: 'Blancos', swatch: '#FFFDF6' },
  cafe: { label: 'Cafés', swatch: '#B97B50' },
  mixtos: { label: 'Mixtos', swatch: '#FFFDF6', second: '#B97B50' },
};
const PACKS = { bandeja: 'Bandeja', caja: 'Caja', maple: 'Maple' };
const numberFormat = new Intl.NumberFormat('es-CL');
export const loadCount = value => numberFormat.format(value);

function eggFormat({ pack, units }) {
  const label = PACKS[pack];
  if (units) return label ? label + ' de ' + units : units + ' por envase';
  return label ? label + ' sin cantidad' : 'Formato sin indicar';
}

export default function RouteLoadSummary({ load, embedded = false, title }) {
  const { eggs, other, totalPackages, totalEggs, unknownEggPackages } = load;
  if (!totalPackages) return null;

  return (
    <View style={[s.summary, embedded ? s.embedded : s.card]}>
      <Text accessibilityRole="header" style={s.title}>{title || (embedded ? 'Carga pendiente' : 'Carga para preparar')}</Text>
      {eggs.length > 0 && (
        <>
          <Text style={s.total}>{loadCount(totalEggs)} huevos {unknownEggPackages ? 'contabilizados' : 'en total'}</Text>
          {unknownEggPackages > 0 && (
            <Text style={s.warning}>
              {loadCount(unknownEggPackages)} envases de huevos con cantidad por confirmar
            </Text>
          )}
          {eggs.map(row => {
            const color = COLORS[row.color];
            return (
              <View key={row.key} style={s.row}>
                <View style={s.item}>
                  <View style={s.group}>
                    {color && (
                      <View accessible={false} style={[s.swatch, { backgroundColor: color.swatch }]}>
                        {color.second && <View style={[s.halfSwatch, { backgroundColor: color.second }]} />}
                      </View>
                    )}
                    <Text style={s.label}>{color?.label || 'Color sin indicar'} · {row.size || 'Calibre sin indicar'}</Text>
                  </View>
                  <Text style={s.detail}>{eggFormat(row)}</Text>
                  {!row.units && <Text style={s.detail}>{row.name}</Text>}
                </View>
                <View style={s.counts}>
                  <Text style={s.label}>{loadCount(row.quantity)} {row.quantity === 1 ? 'bulto' : 'bultos'}</Text>
                  <Text style={row.units ? s.detail : s.warning}>{row.units ? loadCount(row.units * row.quantity) + ' huevos' : 'Por confirmar'}</Text>
                </View>
              </View>
            );
          })}
        </>
      )}
      {other.length > 0 && (
        <>
          <Text accessibilityRole="header" style={s.otherTitle}>Otros productos</Text>
          {other.map(row => (
            <View key={row.key} style={s.row}>
              <Text style={[s.label, s.item]}>{row.name}</Text>
              <Text style={s.label}>{loadCount(row.quantity)}</Text>
            </View>
          ))}
        </>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  summary: { paddingHorizontal: 14, paddingVertical: 12 },
  card: { backgroundColor: C.card, borderRadius: R.lg, borderWidth: 1, borderColor: C.borderSoft, marginTop: 10 },
  embedded: { borderTopWidth: 1, borderTopColor: C.border },
  title: { color: C.text, fontSize: 16, fontWeight: '800' },
  total: { color: C.green, fontSize: 17, fontWeight: '800', marginTop: 4 },
  warning: { color: C.orange, fontSize: 12, marginTop: 3 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: C.border },
  item: { flex: 1 },
  counts: { alignItems: 'flex-end', flexShrink: 0 },
  group: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  swatch: { height: 10, width: 10, borderRadius: 5, overflow: 'hidden', flexShrink: 0, alignItems: 'flex-end' },
  halfSwatch: { width: '50%', height: '100%' },
  label: { color: C.text, fontSize: 14, fontWeight: '700', flexShrink: 1 },
  detail: { color: C.muted, fontSize: 12, marginTop: 2 },
  otherTitle: { color: C.textSoft, fontSize: 13, fontWeight: '700', marginTop: 10 },
});
