import React, { useCallback, useState } from 'react';
import {
  ActivityIndicator, FlatList, Pressable, RefreshControl, StyleSheet, Text, TextInput, View,
} from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { useFocusEffect } from '@react-navigation/native';
import { C, R } from '../theme';
import { matchesPhone, phoneDigits } from '../utils/phoneSearch.mjs';

function activityLabel(value) {
  if (!value) return '';
  const date = new Date(value);
  const zone = { timeZone: 'America/Santiago' };
  return date.toLocaleDateString('es-CL', zone) === new Date().toLocaleDateString('es-CL', zone)
    ? date.toLocaleTimeString('es-CL', { ...zone, hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString('es-CL', { ...zone, day: 'numeric', month: 'short' });
}

export default function DeliveryChatsScreen({ inbox, navigation }) {
  const [search, setSearch] = useState('');
  const [onlyUnread, setOnlyUnread] = useState(false);
  const { refresh } = inbox;
  useFocusEffect(useCallback(() => { refresh(); }, [refresh]));
  const needle = search.trim().toLocaleLowerCase('es-CL');
  const digits = phoneDigits(needle);
  const items = inbox.items.filter(chat => (!onlyUnread || chat.unread) && (
    chat.customerName.toLocaleLowerCase('es-CL').includes(needle)
    || (digits && !/\p{L}/u.test(needle) && matchesPhone(chat.phone, digits))
  )).sort((a, b) => Number(b.unread) - Number(a.unread) || new Date(b.at || 0) - new Date(a.at || 0));

  function openChat(chat) {
    navigation.navigate('CustomerChat', {
      routeId: chat.routeId, stopKey: chat.stopKey, line: chat.line,
      stop: { customerName: chat.customerName, phone: chat.phone },
    });
  }

  return (
    <View style={s.screen}>
      <View style={s.search}>
        <MaterialCommunityIcons name="magnify" size={22} color={C.muted} />
        <TextInput accessibilityLabel="Buscar chat" value={search} onChangeText={setSearch}
          style={s.input} placeholder="Buscar por nombre o teléfono" placeholderTextColor={C.muted} />
        {!!search && <Pressable accessibilityRole="button" accessibilityLabel="Limpiar búsqueda" onPress={() => setSearch('')} hitSlop={8}>
          <MaterialCommunityIcons name="close" size={20} color={C.muted} />
        </Pressable>}
      </View>
      <View style={s.filters}>
        {[false, true].map(filter => (
          <Pressable key={String(filter)} accessibilityRole="button" accessibilityState={{ selected: onlyUnread === filter }}
            onPress={() => setOnlyUnread(filter)} style={[s.filter, onlyUnread === filter && s.filterSelected]}>
            <Text style={[s.filterText, onlyUnread === filter && s.selectedText]}>{filter ? 'No leídos' : 'Todos'}</Text>
          </Pressable>
        ))}
      </View>
      {!!inbox.error && <Pressable onPress={() => inbox.refresh(true)} style={s.error} accessibilityRole="button">
        <Text style={s.errorText}>{inbox.error} · Reintentar</Text>
      </Pressable>}
      {inbox.loading ? <ActivityIndicator style={s.loading} color={C.green} /> : (
        <FlatList data={items} keyExtractor={chat => String(chat.conversationId)} keyboardShouldPersistTaps="handled"
          refreshControl={<RefreshControl refreshing={inbox.refreshing} onRefresh={() => inbox.refresh(true)} tintColor={C.green} />}
          ListEmptyComponent={!inbox.error && <Text style={s.empty}>{needle ? 'No hay chats que coincidan.' : onlyUnread
            ? 'Estás al día con tus mensajes.' : 'Aquí aparecerán los chats de tus repartos en curso.'}</Text>}
          renderItem={({ item }) => (
            <Pressable accessibilityRole="button" accessibilityLabel={`${item.customerName}${item.unread ? ', mensaje sin leer' : ''}`}
              onPress={() => openChat(item)} style={({ pressed }) => [s.row, pressed && s.pressed]}>
              <View style={s.avatar}><Text style={s.avatarText}>{item.customerName.trim().charAt(0).toUpperCase() || 'C'}</Text></View>
              <View style={s.details}>
                <Text numberOfLines={1} style={s.name}>{item.customerName}</Text>
                <Text style={s.lineLabel}>{item.line === 'primary' ? 'Principal · 6413' : 'Repartidor'}</Text>
                <Text numberOfLines={1} style={[s.preview, item.unread && s.unread]}>{item.preview || 'Sin mensajes'}</Text>
              </View>
              <View style={s.activity}>
                <Text style={[s.time, item.unread && s.selectedText]}>{activityLabel(item.at)}</Text>
                {item.unread && <View style={s.dot} />}
              </View>
            </Pressable>
          )} />
      )}
    </View>
  );
}

const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: C.bg },
  lineLabel: { color: C.green, fontSize: 11, fontWeight: '700' },
  search: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: C.card, borderRadius: R.md, marginHorizontal: 18, marginTop: 16, paddingHorizontal: 12 },
  input: { color: C.text, flex: 1, minHeight: 48, fontSize: 15 },
  filters: { flexDirection: 'row', marginHorizontal: 18, marginVertical: 14, gap: 8 },
  filter: { borderRadius: R.pill, backgroundColor: C.card, paddingVertical: 9, paddingHorizontal: 14 },
  filterSelected: { backgroundColor: C.green + '26' },
  filterText: { color: C.textSoft, fontSize: 14, fontWeight: '700' },
  selectedText: { color: C.green },
  row: { minHeight: 74, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 18, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: C.border },
  pressed: { backgroundColor: C.card },
  avatar: { backgroundColor: C.cardHigh, width: 46, height: 46, borderRadius: 23, alignItems: 'center', justifyContent: 'center' },
  avatarText: { color: C.green, fontSize: 20, fontWeight: '800' },
  details: { flex: 1, gap: 4 },
  name: { color: C.text, fontSize: 16, fontWeight: '800' },
  preview: { color: C.muted, fontSize: 14 },
  unread: { color: C.textSoft, fontWeight: '700' },
  activity: { alignItems: 'flex-end', gap: 6 },
  time: { color: C.muted, fontSize: 12 },
  dot: { width: 9, height: 9, borderRadius: 5, backgroundColor: C.green },
  error: { padding: 14, marginHorizontal: 18, backgroundColor: C.card, borderRadius: R.md },
  errorText: { color: C.orange },
  loading: { marginTop: 24 },
  empty: { color: C.muted, margin: 24, textAlign: 'center' },
});
