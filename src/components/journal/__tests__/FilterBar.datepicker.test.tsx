/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Plan 21.7 item 1: dismissing the native date picker with Back must not
 * apply a date. On Android the picker reports a dismissal through onChange
 * with `event.type === 'dismissed'` and the current value as the date.
 */
import React from 'react';
import { act, fireEvent, render } from '@testing-library/react-native';

const mockPickerProps: { current: Record<string, any> | null } = { current: null };

jest.mock('@expo/vector-icons', () => ({ Feather: () => null }));
jest.mock('@react-native-community/datetimepicker', () => ({
  __esModule: true,
  default: (props: Record<string, any>) => {
    mockPickerProps.current = props;
    return null;
  },
}));
jest.mock('@/hooks/useTheme', () => ({
  useTheme: () => ({
    theme: {
      colors: {
        text: '#000',
        textSecondary: '#666',
        primary: '#007AFF',
        surface: '#fff',
        border: '#ccc',
        filterRow: '#f5f5f5',
        error: '#ff0000',
        tag: { active: '#007AFF' },
      },
      fonts: { regular: 'System', bold: 'System-Bold', light: 'System-Light' },
    },
  }),
}));
jest.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({
    lang: 'en',
    t: {
      filterBar: { searchPlaceholder: 'Search...', from: 'From', to: 'To' },
      a11y: { searchPages: 'Search pages', clearSearch: 'Clear search', filterButton: 'Filter' },
    },
  }),
}));
jest.mock('@/styles/web', () => ({ webModalContent: {} }));
jest.mock('../FilterModal', () => ({ FilterModal: () => null }));

import { FilterBar } from '../FilterBar';
import type { Filter } from 'canto-data';

const filter: Filter = {
  query: '',
  dateStart: undefined,
  dateEnd: undefined,
  properties: { hasFile: false, hasImage: false, hasComments: false, hasLocation: false, tags: [] },
};

function setup() {
  const onSetDateStart = jest.fn();
  const onSetDateEnd = jest.fn();
  const screen = render(
    <FilterBar
      filter={filter}
      isActive={false}
      availableTags={[]}
      onSetQuery={jest.fn()}
      onSetDateStart={onSetDateStart}
      onSetDateEnd={onSetDateEnd}
      onToggleProperty={jest.fn()}
      onToggleTag={jest.fn()}
      onClearFilters={jest.fn()}
    />,
  );
  return { screen, onSetDateStart, onSetDateEnd };
}

const picked = new Date(2026, 10, 20);

describe('FilterBar native date pickers (plan 21.7 item 1)', () => {
  beforeEach(() => {
    mockPickerProps.current = null;
  });

  it.each([
    ['From', 'onSetDateStart'],
    ['To', 'onSetDateEnd'],
  ] as const)('Back on the %s picker closes it without applying a date', (label, handler) => {
    const { screen, ...handlers } = setup();
    fireEvent.press(screen.getByText(label));
    expect(mockPickerProps.current).not.toBeNull();
    const props = mockPickerProps.current!;
    mockPickerProps.current = null;
    act(() => props.onChange({ type: 'dismissed', nativeEvent: {} }, picked));
    expect(handlers[handler]).not.toHaveBeenCalled();
    // The picker unmounted (it re-renders only while shown).
    expect(mockPickerProps.current).toBeNull();
  });

  it.each([
    ['From', 'onSetDateStart'],
    ['To', 'onSetDateEnd'],
  ] as const)('choosing a date on the %s picker applies it', (label, handler) => {
    const { screen, ...handlers } = setup();
    fireEvent.press(screen.getByText(label));
    const props = mockPickerProps.current!;
    act(() => props.onChange({ type: 'set', nativeEvent: {} }, picked));
    expect(handlers[handler]).toHaveBeenCalledWith(picked.toISOString());
  });
});
