/**
 * UpdateStatus — Pie con la versión instalada y estado de las
 * actualizaciones OTA (expo-updates), más un botón para buscar una ahora.
 *
 * Sirve para saber, desde el teléfono, si la app está recibiendo los
 * `eas update`: muestra el canal, el ID del update que corre y cuándo se
 * publicó. Si el APK se compiló sin expo-updates, lo dice claramente en vez
 * de dejar al usuario adivinando por qué "no se actualiza".
 */
import React, { useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, ActivityIndicator, Alert } from 'react-native';
import * as Updates from 'expo-updates';
import Constants from 'expo-constants';
import { C, R } from '../theme';

function installedVersion() {
  return Constants.expoConfig?.version || Constants.manifest2?.extra?.expoClient?.version || 'desconocida';
}

function describe() {
  const channel = Updates.channel || 'sin canal';
  const id = Updates.updateId?.slice(0, 8);
  const published = Updates.createdAt?.toLocaleString('es-CL', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit',
    timeZone: 'America/Santiago',
  });
  const revision = Updates.isEnabled && !Updates.isEmbeddedLaunch && id
    ? `Revisión ${id}${published ? ` · ${published}` : ''}`
    : 'Versión original de la instalación';
  return { channel, revision };
}

export default function UpdateStatus({ style }) {
  const [busy, setBusy] = useState(false);
  const { channel, revision } = describe();
  const releaseVersion = Constants.expoConfig?.extra?.releaseVersion || installedVersion();

  async function check() {
    if (!Updates.isEnabled) {
      Alert.alert('Sin actualizaciones OTA', 'Este APK se compiló sin expo-updates. Hay que instalar un APK nuevo; después de eso las actualizaciones llegan solas.');
      return;
    }
    setBusy(true);
    try {
      const r = await Updates.checkForUpdateAsync();
      if (!r.isAvailable) {
        Alert.alert(
          'Sin actualizaciones disponibles en este canal',
          `Versión ${releaseVersion} · Canal ${channel}.\n${revision}.\n\nLa app busca actualizaciones solo en este canal.`,
        );
        return;
      }
      await Updates.fetchUpdateAsync();
      Alert.alert('Actualización lista', 'Se descargó una versión nueva. La app se va a reiniciar.', [
        { text: 'Reiniciar', onPress: () => Updates.reloadAsync() },
      ]);
    } catch (e) {
      Alert.alert('No se pudo buscar', e?.message || 'Revisa la conexión a internet e intenta de nuevo.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <View style={[s.wrap, style]}>
      <Text style={s.version}>Despachos {releaseVersion}</Text>
      <Text style={s.line}>{revision}</Text>
      <Text style={s.line}>Canal {channel}</Text>
      <TouchableOpacity onPress={check} disabled={busy} style={s.btn} activeOpacity={0.7}>
        {busy ? <ActivityIndicator size="small" color={C.green} /> : <Text style={s.btnText}>Buscar actualización</Text>}
      </TouchableOpacity>
    </View>
  );
}

const s = StyleSheet.create({
  wrap:    { alignItems: 'center', marginTop: 22, gap: 6, paddingHorizontal: 14, paddingVertical: 14, borderRadius: R.md, backgroundColor: C.bgSoft, borderWidth: 1, borderColor: C.borderSoft },
  version: { color: C.text, fontSize: 13, fontWeight: '700' },
  line:    { color: C.dim, fontSize: 12, lineHeight: 17, textAlign: 'center' },
  btn:     { marginTop: 8, paddingHorizontal: 16, paddingVertical: 9, borderRadius: R.sm, borderWidth: 1, borderColor: C.border, backgroundColor: C.cardHigh },
  btnText: { color: C.text, fontSize: 13, fontWeight: '700' },
});
