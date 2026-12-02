import { useEffect, useRef } from 'react';
import { BackHandler, Platform } from 'react-native';

interface KeyTarget {
  addEventListener?: (type: 'keydown', listener: (event: { key: string }) => void) => void;
  removeEventListener?: (type: 'keydown', listener: (event: { key: string }) => void) => void;
}

/**
 * Close a full-screen panel that isn't a Modal (so it gets no
 * `onRequestClose`): Android Back, or Escape on web, calls `onDismiss`
 * instead of leaving the screen. Pass `enabled = false` while a dialog on top
 * of the panel is open, so that dialog handles Back/Escape itself.
 */
export function useDismissOnBack(enabled: boolean, onDismiss: () => void): void {
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  useEffect(() => {
    if (!enabled) return;

    if (Platform.OS === 'web') {
      const target = globalThis as KeyTarget;
      const onKey = (event: { key: string }) => {
        if (event.key === 'Escape') onDismissRef.current();
      };
      target.addEventListener?.('keydown', onKey);
      return () => target.removeEventListener?.('keydown', onKey);
    }

    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      onDismissRef.current();
      return true;
    });
    return () => subscription.remove();
  }, [enabled]);
}
