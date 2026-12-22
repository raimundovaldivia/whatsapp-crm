import React from 'react';
import { Pressable, StyleSheet, TextInput, View } from 'react-native';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { C, R } from '../theme';

export default function PhoneSearch({ value, onChangeText, disabled }) {
  return (
    <View style={s.field}>
      <MaterialCommunityIcons name="magnify" size={22} color={C.muted} />
      <TextInput style={s.input} accessibilityLabel="Buscar despacho por teléfono"
        placeholder="Buscar por teléfono" placeholderTextColor={C.muted}
        keyboardType="phone-pad" value={value} onChangeText={onChangeText} editable={!disabled} />
      {!!value && (
        <Pressable accessibilityRole="button" accessibilityLabel="Limpiar búsqueda"
          onPress={() => onChangeText('')} style={s.clear} disabled={disabled}>
          <MaterialCommunityIcons name="close" size={20} color={C.muted} />
        </Pressable>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  field: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, borderRadius: R.md, backgroundColor: C.card, borderWidth: 1, borderColor: C.border },
  input: { flex: 1, minHeight: 48, color: C.text, fontSize: 15 },
  clear: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
});
