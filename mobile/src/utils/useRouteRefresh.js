import { useCallback, useRef } from 'react';
import { AppState } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';

export function useRouteRefresh(load, paused = false) {
  const pauseRef = useRef(paused);
  pauseRef.current = paused;
  useFocusEffect(useCallback(() => {
    let running = false;
    async function refresh() {
      if (running || pauseRef.current || (AppState.currentState && AppState.currentState !== 'active')) return;
      running = true;
      try { await load(); } finally { running = false; }
    }
    refresh();
    const timer = setInterval(refresh, 15000);
    const listener = AppState.addEventListener('change', state => {
      if (state === 'active') refresh();
    });
    return () => {
      clearInterval(timer);
      listener.remove();
    };
  }, [load]));
}

