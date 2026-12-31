/**
 * App de despachos — punto de entrada.
 *
 * Flujo: Login → Rutas (lista de rutas asignadas) → Ruta (mapa + paradas) → Parada.
 *
 * La sesión se valida contra el backend al arrancar: si el token expiró (dura
 * 7 días) o el usuario ya no existe, se vuelve al login en vez de mostrar
 * errores en cada pantalla.
 */
import 'react-native-gesture-handler';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  NavigationContainer, DefaultTheme, createNavigationContainerRef, createNavigatorFactory,
  useNavigationBuilder, StackActions, TabRouter,
} from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { StatusBar } from 'expo-status-bar';
import { View, ActivityIndicator, Keyboard, Pressable, StyleSheet, Text } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaInsetsContext, SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import * as Updates from 'expo-updates';
import DriverLocationStatus from './src/components/DriverLocationStatus';

import LoginScreen   from './src/screens/LoginScreen';
import OrdersScreen  from './src/screens/OrdersScreen';
import RouteScreen   from './src/screens/RouteScreen';
import RouteMapScreen from './src/screens/RouteMapScreen';
import HistoryScreen from './src/screens/HistoryScreen';
import ReturnsScreen from './src/screens/ReturnsScreen';
import ExpensesScreen from './src/screens/ExpensesScreen';
import StopScreen    from './src/screens/StopScreen';
import CustomerChatScreen from './src/screens/CustomerChatScreen';
import DeliveryChatsScreen from './src/screens/DeliveryChatsScreen';
import useDeliveryChats from './src/utils/useDeliveryChats';
import { logout, getSavedSession, validateSession, onSessionExpired } from './src/services/api';
import { registerForPush, unregisterForPush, listenForRouteNotifications } from './src/push';
import { C } from './src/theme';

const Stack = createNativeStackNavigator();
const ChatStack = createNativeStackNavigator();
const navigationRef = createNavigationContainerRef();

function DeliveryTabs({ children, unread, user }) {
  const insets = useSafeAreaInsets();
  const { state, navigation, descriptors, NavigationContent } = useNavigationBuilder(TabRouter, {
    children, initialRouteName: 'Repartos', backBehavior: 'initialRoute',
  });
  const active = state.routes[state.index];
  return (
    <NavigationContent>
      <View style={[s.tabs, { paddingTop: insets.top }]}>
        <View style={s.tabList} accessibilityRole="tablist">
          {state.routes.map(tab => {
            const isChat = tab.name === 'Chats';
            const selected = tab.key === active.key;
            const color = selected ? C.green : C.muted;
            const label = tab.name;
            const count = isChat ? unread : 0;
            return (
              <Pressable key={tab.key} accessibilityRole="tab" accessibilityState={{ selected }}
                accessibilityLabel={count ? `${label}, ${count} conversaciones sin leer` : label}
                onPress={() => {
                  Keyboard.dismiss();
                  if (isChat && tab.state?.index > 0) {
                    navigation.dispatch({ ...StackActions.popToTop(), target: tab.state.key });
                  }
                  navigation.navigate(tab.name);
                }} style={[s.tab, selected && s.selectedTab]}>
                <MaterialCommunityIcons name={isChat ? 'message-text-outline' : 'truck-outline'} size={20} color={color} />
                <Text style={[s.tabLabel, { color }]}>{label}</Text>
                {count > 0 && <View accessibilityLiveRegion="polite" style={s.badge}>
                  <Text style={s.badgeText}>{count > 99 ? '99+' : count}</Text>
                </View>}
              </Pressable>
            );
          })}
        </View>
        <DriverLocationStatus user={user} />
      </View>
      <SafeAreaInsetsContext.Provider value={{ ...insets, top: 0 }}>
        {state.routes.map(tab => (
          <View key={tab.key} style={tab.key === active.key ? s.appRoot : s.hidden}>
            {descriptors[tab.key].render()}
          </View>
        ))}
      </SafeAreaInsetsContext.Provider>
    </NavigationContent>
  );
}

const Tabs = createNavigatorFactory(DeliveryTabs)();

const navTheme = {
  ...DefaultTheme,
  dark: true,
  colors: { ...DefaultTheme.colors, background: C.bg, card: C.card, text: C.text, border: C.borderSoft, primary: C.green },
};

const stackOptions = {
  headerStyle:      { backgroundColor: C.card },
  headerShadowVisible: false,
  headerTintColor:  C.text,
  headerTitleStyle: { fontWeight: '800', fontSize: 17 },
  headerBackButtonDisplayMode: 'minimal',
  contentStyle:     { backgroundColor: C.bg },
  animation:        'slide_from_right',
};

export default function App() {
  const [user,    setUser]    = useState(null);
  const [loading, setLoading] = useState(true);
  const pendingRoute = useRef(null);
  const inbox = useDeliveryChats(user?.id);

  const openPushDestination = useCallback(destination => {
    if (destination?.kind === 'delivery_chat') {
      navigationRef.navigate('Chats', { screen: 'CustomerChat', initial: false, params: destination });
      return;
    }
    navigationRef.navigate('Repartos', { screen: 'Route', initial: false, params: destination });
  }, []);

  // Restaurar sesión guardada y validarla contra el backend
  useEffect(() => {
    (async () => {
      try {
        const saved = await getSavedSession();
        if (!saved.token) { setUser(null); return; }
        // Mostrar la app con el usuario guardado de inmediato; validar en paralelo.
        setUser(saved.user || { name: '' });
        try {
          const fresh = await validateSession();
          if (fresh) setUser(fresh);
        } catch (err) {
          // Sin red: mantener la sesión local. Un 401 ya la limpió vía interceptor.
          if (err.response?.status === 401) setUser(null);
        }
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  // Cuando cualquier llamada devuelve 401 → volver al login
  useEffect(() => onSessionExpired(() => setUser(null)), []);

  useEffect(() => {
    if (!user) return;
    registerForPush();
    return listenForRouteNotifications(route => {
      if (navigationRef.isReady()) openPushDestination(route);
      else pendingRoute.current = route;
    });
  }, [user, openPushDestination]);

  // Actualización OTA al abrir: si hay una versión nueva publicada con
  // `eas update`, se descarga y la app se reinicia sola (tarda 1-3 s con
  // buena señal). Sin esto había que cerrar y abrir dos veces, y nadie sabía
  // si la actualización había llegado. Si falla (sin red, APK sin
  // expo-updates), se sigue con lo que hay — nunca bloquea el arranque.
  useEffect(() => {
    if (!Updates.isEnabled || __DEV__) return;
    let cancelled = false;
    (async () => {
      try {
        const r = await Updates.checkForUpdateAsync();
        if (cancelled || !r.isAvailable) return;
        await Updates.fetchUpdateAsync();
        if (!cancelled) await Updates.reloadAsync();
      } catch (e) {
        console.log('[OTA] sin actualización aplicable:', e?.message);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const handleLogout = useCallback(async () => {
    await unregisterForPush();
    await logout();
    setUser(null);
  }, []);

  if (loading) {
    return (
      <View style={s.splash}>
        <ActivityIndicator size="large" color={C.green} />
        <StatusBar style="light" />
      </View>
    );
  }

  return (
    <GestureHandlerRootView style={s.appRoot}>
      <SafeAreaProvider>
        <StatusBar style="light" />
        {!user ? (
          <LoginScreen onLogin={(data) => setUser(data.user || { name: '' })} />
        ) : (
          <View style={{ flex: 1 }}>
          <NavigationContainer ref={navigationRef} theme={navTheme} onReady={() => {
            if (pendingRoute.current) {
              openPushDestination(pendingRoute.current);
              pendingRoute.current = null;
            }
          }}>
            <Tabs.Navigator unread={inbox.unread} user={user}>
              <Tabs.Screen name="Repartos">
                {() => (
                  <Stack.Navigator screenOptions={stackOptions}>
                  <Stack.Screen name="Orders" options={{ headerShown: false }}>
                    {props => <OrdersScreen {...props} user={user} onLogout={handleLogout} />}
                  </Stack.Screen>

                  <Stack.Screen
                    name="History"
                    component={HistoryScreen}
                    options={{ title: 'Rutas anteriores', headerBackTitle: 'Rutas' }}
                  />

                  <Stack.Screen name="Returns" component={ReturnsScreen} options={{ title: 'Cambios y devoluciones', headerBackTitle: 'Rutas' }} />
                  <Stack.Screen
                    name="Expenses"
                    component={ExpensesScreen}
                    options={{ title: 'Mis gastos', headerBackTitle: 'Rutas' }}
                  />

                  <Stack.Screen
                    name="Route"
                    component={RouteScreen}
                    options={({ route }) => ({
                      title: route.params?.routeName || 'Ruta',
                      headerBackTitle: 'Rutas',
                    })}
                  />

                  <Stack.Screen
                    name="Stop"
                    component={StopScreen}
                    options={({ route }) => ({
                      title: route.params?.stop?.customerName || 'Parada',
                      headerBackTitle: 'Ruta',
                    })}
                  />

                  <Stack.Screen
                    name="CustomerChat"
                    options={({ route }) => ({
                      title: route.params?.stop?.customerName || 'Chat del cliente',
                      headerBackTitle: 'Parada',
                    })}
                  >
                    {props => <CustomerChatScreen {...props} onRead={inbox.markRead} />}
                  </Stack.Screen>

                  <Stack.Screen
                    name="RouteMap"
                    component={RouteMapScreen}
                    options={{ title: 'Mapa de la ruta', headerBackTitle: 'Ruta' }}
                  />

                  </Stack.Navigator>
                )}
              </Tabs.Screen>
              <Tabs.Screen name="Chats">
                {() => (
                  <ChatStack.Navigator screenOptions={stackOptions}>
                    <ChatStack.Screen name="DeliveryChats" options={{ headerShown: false }}>
                      {props => <DeliveryChatsScreen {...props} inbox={inbox} />}
                    </ChatStack.Screen>
                    <ChatStack.Screen name="CustomerChat"
                      getId={({ params }) => `${params?.routeId}:${params?.stopKey}:${params?.line || ''}`}
                      options={({ route }) => ({ title: route.params?.stop?.customerName || 'Chat del cliente' })}>
                      {props => <CustomerChatScreen {...props} onRead={inbox.markRead} />}
                    </ChatStack.Screen>
                  </ChatStack.Navigator>
                )}
              </Tabs.Screen>
            </Tabs.Navigator>
          </NavigationContainer>
          </View>
        )}
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const s = StyleSheet.create({
  appRoot: { flex: 1 },
  splash: { flex: 1, backgroundColor: C.bg, alignItems: 'center', justifyContent: 'center' },
  hidden: { display: 'none' },
  tabList: { flex: 1, flexDirection: 'row' },
  tabs: { flexDirection: 'row', backgroundColor: C.card },
  tab: { minHeight: 46, flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7, borderBottomWidth: 2, borderBottomColor: C.border },
  selectedTab: { backgroundColor: C.cardHigh, borderBottomColor: C.green },
  tabLabel: { fontSize: 13, fontWeight: '800', textTransform: 'uppercase' },
  badge: { minWidth: 20, height: 20, borderRadius: 10, backgroundColor: C.green, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 4 },
  badgeText: { color: C.inkOnAccent, fontSize: 11, fontWeight: '800' },
});
