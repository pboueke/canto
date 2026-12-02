/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Plan 21.7 item 1: Back on the page editor's date or time picker must not
 * change the page date (which also marked the page as changed). Android
 * reports a dismissal through onChange with `event.type === 'dismissed'`.
 */
import React from 'react';
import { act, fireEvent, render } from '@testing-library/react-native';
import { Platform } from 'react-native';

const mockPickers: Record<string, Record<string, any>> = {};

jest.mock('@expo/vector-icons', () => ({ Feather: () => null }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('@/components/common/BackButton', () => ({ BackButton: () => null }));
jest.mock('@react-native-community/datetimepicker', () => ({
  __esModule: true,
  default: (props: Record<string, any>) => {
    mockPickers[props.mode] = props;
    return null;
  },
}));
jest.mock('@/hooks/useTheme', () => ({
  useTheme: () => ({
    theme: {
      colors: {
        text: '#000',
        textSecondary: '#666',
        headerBackground: '#fff',
        border: '#ccc',
      },
      fonts: { regular: 'System', fontScale: 1 },
      borderWidth: 1,
    },
  }),
}));

import { PageHeader } from '../PageHeader';

const original = new Date(2026, 10, 28, 9, 30);
const picked = new Date(2025, 0, 2, 17, 45);
const originalOS = Platform.OS;

function setup() {
  const onDateChange = jest.fn();
  const screen = render(
    <PageHeader
      date="11/28/2026"
      time="09:30"
      dateValue={original}
      isEditing
      onDateChange={onDateChange}
    />,
  );
  return { screen, onDateChange };
}

describe('PageHeader native pickers (plan 21.7 item 1)', () => {
  beforeEach(() => {
    for (const key of Object.keys(mockPickers)) delete mockPickers[key];
    Object.defineProperty(Platform, 'OS', { configurable: true, get: () => 'android' });
  });
  afterEach(() => {
    Object.defineProperty(Platform, 'OS', { configurable: true, get: () => originalOS });
  });

  it.each([
    ['date', '11/28/2026'],
    ['time', '09:30'],
  ])('Back on the %s picker closes it and leaves the page date alone', (mode, text) => {
    const { screen, onDateChange } = setup();
    fireEvent.press(screen.getByText(text));
    const props = mockPickers[mode];
    expect(props).toBeDefined();
    delete mockPickers[mode];
    act(() => props.onChange({ type: 'dismissed', nativeEvent: { timestamp: 0 } }, original));
    expect(onDateChange).not.toHaveBeenCalled();
    expect(mockPickers[mode]).toBeUndefined();
  });

  it('choosing a date keeps the time and applies the new day', () => {
    const { screen, onDateChange } = setup();
    fireEvent.press(screen.getByText('11/28/2026'));
    act(() => mockPickers.date.onChange({ type: 'set', nativeEvent: { timestamp: 0 } }, picked));
    const merged: Date = onDateChange.mock.calls[0][0];
    expect([merged.getFullYear(), merged.getMonth(), merged.getDate()]).toEqual([2025, 0, 2]);
    expect([merged.getHours(), merged.getMinutes()]).toEqual([9, 30]);
  });

  it('choosing a time keeps the day and applies the new time', () => {
    const { screen, onDateChange } = setup();
    fireEvent.press(screen.getByText('09:30'));
    act(() => mockPickers.time.onChange({ type: 'set', nativeEvent: { timestamp: 0 } }, picked));
    const merged: Date = onDateChange.mock.calls[0][0];
    expect([merged.getFullYear(), merged.getMonth(), merged.getDate()]).toEqual([2026, 10, 28]);
    expect([merged.getHours(), merged.getMinutes()]).toEqual([17, 45]);
  });
});
