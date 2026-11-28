/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Plan 21.7 item 2: a full-screen panel (Journal Settings) closes on Android
 * Back or, on web, on Escape, instead of letting the router leave the screen.
 */
import React from 'react';
import { render } from '@testing-library/react-native';
import { BackHandler, Platform } from 'react-native';
import { useDismissOnBack } from '../useDismissOnBack';

const originalOS = Platform.OS;
function setOS(os: string) {
  Object.defineProperty(Platform, 'OS', { configurable: true, get: () => os });
}

function Probe({ enabled, onDismiss }: { enabled: boolean; onDismiss: () => void }) {
  useDismissOnBack(enabled, onDismiss);
  return null;
}

describe('useDismissOnBack', () => {
  afterEach(() => {
    setOS(originalOS);
    jest.restoreAllMocks();
  });

  it('handles Android Back while enabled and consumes the event', () => {
    setOS('android');
    const remove = jest.fn();
    let listener: (() => boolean | null | undefined) | undefined;
    jest.spyOn(BackHandler, 'addEventListener').mockImplementation((_event, fn) => {
      listener = fn;
      return { remove };
    });
    const onDismiss = jest.fn();
    const screen = render(<Probe enabled onDismiss={onDismiss} />);
    expect(listener?.()).toBe(true);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    screen.unmount();
    expect(remove).toHaveBeenCalled();
  });

  it('does not subscribe while disabled, so Back reaches the open dialog or router', () => {
    setOS('android');
    const add = jest.spyOn(BackHandler, 'addEventListener');
    render(<Probe enabled={false} onDismiss={jest.fn()} />);
    expect(add).not.toHaveBeenCalled();
  });

  it('closes on Escape on web and ignores other keys', () => {
    setOS('web');
    const listeners: Record<string, (event: { key: string }) => void> = {};
    const target = globalThis as any;
    const originalAdd = target.addEventListener;
    const originalRemove = target.removeEventListener;
    target.addEventListener = (type: string, fn: (event: { key: string }) => void) => {
      listeners[type] = fn;
    };
    target.removeEventListener = (type: string) => {
      delete listeners[type];
    };
    const add = jest.spyOn(BackHandler, 'addEventListener');
    try {
      const onDismiss = jest.fn();
      const screen = render(<Probe enabled onDismiss={onDismiss} />);
      listeners.keydown({ key: 'Enter' });
      expect(onDismiss).not.toHaveBeenCalled();
      listeners.keydown({ key: 'Escape' });
      expect(onDismiss).toHaveBeenCalledTimes(1);
      expect(add).not.toHaveBeenCalled();
      screen.unmount();
      expect(listeners.keydown).toBeUndefined();
    } finally {
      target.addEventListener = originalAdd;
      target.removeEventListener = originalRemove;
    }
  });
});
