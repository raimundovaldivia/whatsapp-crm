import React, { useEffect, useRef, useState } from 'react';
import { Alert, AppState, Linking, Pressable, StyleSheet } from 'react-native';
import * as Location from 'expo-location';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { getSavedSession, getActiveRoutes, updateDriverLocation } from '../services/api';
import { createDriverLocationTracker } from '../utils/driverLocation';
import { C } from '../theme';

const messages = {
  locating: 'Obteniendo ubicación para tus clientes…',
  sharing: 'Ubicación enviada al seguimiento del cliente',
  permission: 'Permite la ubicación para mostrar el reparto a tus clientes.',
  gps_off: 'Activa el GPS del teléfono para compartir la ubicación.',
  gps_error: 'Aún no hay una ubicación reciente. Reintentaremos automáticamente.',
  connection_error: 'No pudimos enviar la ubicación. Revisa internet; volveremos a intentarlo.',
  waiting_links: 'No hay enlaces activos para compartir la ubicación de esta ruta.',
  session_error: 'Vuelve a iniciar sesión para compartir la ubicación.',
  paused: 'Ubicación pausada mientras la app está en segundo plano.',
};

export default function DriverLocationStatus({ user }) {
  const tracker = useRef(null);
  const [info, setInfo] = useState({ state: 'idle', lastSentAt: null });
  useEffect(() => {
    let alive = true;
    let current;
    setInfo({ state: 'idle', lastSentAt: null });
    getSavedSession().then(session => {
      if (!alive || !session.token || !session.user?.id || session.user.id !== user.id) return;
      current = createDriverLocationTracker({
        location: Location, user: session.user, onState: setInfo,
        getRoutes: signal => getActiveRoutes(session, signal),
        send: (id, coords, signal) => updateDriverLocation(id, coords, session, signal),
      });
      tracker.current = current;
      current.setActive(AppState.currentState === 'active');
      current.tick();
    }).catch(() => { if (alive) setInfo({ state: 'session_error' }); });
    const timer = setInterval(() => current?.tick(), 15000);
    const subscription = AppState.addEventListener('change', state => {
      current?.setActive(state === 'active');
      if (state === 'active') current?.tick();
    });
    return () => { alive = false; clearInterval(timer); subscription.remove(); current?.stop(); tracker.current = null; };
  }, [user.id, user.organization_id]);

  if (info.state === 'idle') return null;
  const sharing = info.state === 'sharing';
  const locating = info.state === 'locating';

  function openStatus() {
    const lastSent = info.lastSentAt
      ? `Último envío: ${new Date(info.lastSentAt).toLocaleTimeString('es-CL')}`
      : null;
    const openSettings = info.state === 'permission' && info.canAskAgain === false;
    const actions = [{ text: 'Cerrar', style: 'cancel' }];
    if (!sharing && !locating) {
      actions.push({
        text: openSettings ? 'Abrir permisos' : 'Reintentar',
        onPress: () => openSettings ? Linking.openSettings() : tracker.current?.tick(true),
      });
    }
    Alert.alert('Seguimiento de ubicación', [
      messages[info.state],
      lastSent,
      'Mantén Despachos abierta durante el reparto. El seguimiento se detiene al cerrar la ruta.',
    ].filter(Boolean).join('\n\n'), actions);
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Seguimiento de ubicación. ${messages[info.state]}`}
      accessibilityHint="Abre el estado y la hora del último envío"
      onPress={openStatus}
      style={styles.button}
    >
      <MaterialCommunityIcons
        name={sharing ? 'crosshairs-gps' : locating ? 'crosshairs' : 'map-marker-alert-outline'}
        size={23}
        color={sharing ? C.green : locating ? C.muted : C.orange}
      />
    </Pressable>
  );
}

const styles = StyleSheet.create({
  button: {
    width: 48,
    minHeight: 46,
    alignItems: 'center',
    justifyContent: 'center',
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: 2,
    borderColor: C.border,
  },
});
