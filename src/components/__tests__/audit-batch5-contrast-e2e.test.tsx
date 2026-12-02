/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Plan 21.5 (Batch 5) — Dark-theme contrast across all 10 themes.
 *
 * Covers E2E-5.5 (M12): every text/icon drawn on an accent background
 * (`primary`, `accent`, `buttonSubmit`, `deleteAction`, `tag.add`) reaches WCAG contrast
 * (4.5:1 text, 3:1 icons) in every theme.
 */
import React from 'react';
import { render } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import { themes, type ThemeName, type CantoTheme } from '@/styles/themes';
import { ThemeContext } from '@/hooks/useTheme';
import { I18nContext } from '@/hooks/useI18n';
import { dictionaries } from '@/i18n/dictionaries';

jest.mock('@expo/vector-icons', () => {
  const { Text } = require('react-native');
  return {
    Feather: ({ name, color }: { name: string; color?: string }) => (
      <Text testID={`icon-${name}`} style={{ color }}>
        {name}
      </Text>
    ),
  };
});
jest.mock('expo-router', () => ({
  router: { replace: jest.fn(), back: jest.fn() },
  useRouter: () => ({ replace: jest.fn() }),
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('@/components/common/Logo', () => ({ Logo: () => null }));
jest.mock('@/components/common/DiagnosticsCopyButton', () => ({
  DiagnosticsCopyButton: () => null,
}));
jest.mock('@/components/journal/RecoverPagesModal', () => ({ RecoverPagesModal: () => null }));
jest.mock('@/contexts/JournalKeyContext', () => {
  const overlay = { covered: true, locked: true, locking: false };
  return {
    useJournalKeys: () => ({
      getOverlayState: () => overlay,
      subscribePrivacyCover: () => () => {},
      dismissLockScreen: jest.fn(),
    }),
  };
});

import { LockedPlaceholder } from '@/components/common/LockedPlaceholder';
import { PrivacyShield } from '@/components/common/PrivacyShield';
import { JournalIntegrityPanel } from '@/components/journal/JournalIntegrityPanel';
import { FilterModal } from '@/components/journal/FilterModal';
import { FilterBar } from '@/components/journal/FilterBar';
import { FileRow } from '@/components/page/FileRow';
import { TagEditor } from '@/components/page/TagEditor';
import Onboarding from '../../../app/onboarding';

function toRgb(color: string): [number, number, number] | null {
  const hex = color.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const h = hex[1].length === 3 ? [...hex[1]].map((c) => c + c).join('') : hex[1];
    return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
  }
  const rgb = color.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
  return rgb ? [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])] : null;
}

function luminance([r, g, b]: [number, number, number]): number {
  const [rs, gs, bs] = [r, g, b].map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * rs + 0.7152 * gs + 0.0722 * bs;
}

function contrast(a: string, b: string): number {
  const la = luminance(toRgb(a)!);
  const lb = luminance(toRgb(b)!);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

interface Failure {
  text: string;
  color: string;
  background: string;
  ratio: number;
}

/** Every host Text drawn on an accent background must be readable. */
function accentFailures(root: any, theme: CantoTheme): Failure[] {
  const accents = new Set(
    [
      theme.colors.primary,
      theme.colors.accent,
      theme.colors.buttonSubmit,
      theme.colors.deleteAction,
      theme.colors.tag.add,
    ].map((c) => toRgb(c)!.join(',')),
  );
  const failures: Failure[] = [];
  const visit = (node: any) => {
    if (node.type === 'Text') {
      const color = StyleSheet.flatten(node.props.style)?.color;
      let parent = node.parent;
      let background: string | undefined;
      while (parent && !background) {
        if (typeof parent.type === 'string') {
          const bg = StyleSheet.flatten(parent.props.style)?.backgroundColor;
          if (typeof bg === 'string' && toRgb(bg)) background = bg;
        }
        parent = parent.parent;
      }
      if (color && background && accents.has(toRgb(background)!.join(','))) {
        const ratio = contrast(String(color), background);
        const isIcon = String(node.props.testID ?? '').startsWith('icon-');
        if (ratio < (isIcon ? 3 : 4.5)) {
          failures.push({
            text: String(node.props.children),
            color: String(color),
            background,
            ratio: Math.round(ratio * 100) / 100,
          });
        }
      }
    }
    for (const child of node.children ?? []) {
      if (typeof child !== 'string') visit(child);
    }
  };
  visit(root);
  return failures;
}

const filter = {
  query: '',
  properties: {
    tags: ['tag-a'],
    hasFile: true,
    hasImage: false,
    hasComments: false,
    hasLocation: false,
  },
  dateStart: '2026-01-01',
  dateEnd: '2026-02-01',
};

const screens: [string, () => React.ReactElement][] = [
  ['LockedPlaceholder', () => <LockedPlaceholder />],
  ['PrivacyShield', () => <PrivacyShield variant="screen" />],
  [
    'JournalIntegrityPanel',
    () => (
      <JournalIntegrityPanel
        journalId="j1"
        code="CATALOG_UNREADABLE"
        onRecovered={jest.fn()}
        onBack={jest.fn()}
      />
    ),
  ],
  [
    'FilterModal',
    () => (
      <FilterModal
        visible
        filter={filter}
        availableTags={['tag-a']}
        onToggleProperty={jest.fn()}
        onToggleTag={jest.fn()}
        onClose={jest.fn()}
      />
    ),
  ],
  [
    'FilterBar',
    () => (
      <FilterBar
        filter={filter}
        isActive
        availableTags={['tag-a']}
        onSetQuery={jest.fn()}
        onSetDateStart={jest.fn()}
        onSetDateEnd={jest.fn()}
        onToggleProperty={jest.fn()}
        onToggleTag={jest.fn()}
        onClearFilters={jest.fn()}
      />
    ),
  ],
  [
    'FileRow',
    () => (
      <FileRow
        editable
        onRemove={jest.fn()}
        files={[
          {
            id: 'f',
            path: '/f.pdf',
            name: 'f.pdf',
            type: 'file',
            encrypted: false,
            deleted: false,
          },
        ]}
      />
    ),
  ],
  ['Onboarding', () => <Onboarding />],
  [
    'TagEditor',
    () => <TagEditor tags={['tag-a']} allJournalTags={['tag-a']} editable onChange={jest.fn()} />,
  ],
];

describe('Plan 21.5 Batch 5 — accent contrast (M12)', () => {
  it.each(screens)('E2E-5.5 (M12): %s is readable in every theme', (_name, element) => {
    const failures: Record<string, Failure[]> = {};
    for (const name of Object.keys(themes) as ThemeName[]) {
      const theme = themes[name];
      const screen = render(
        <ThemeContext.Provider value={{ theme, setThemeName: jest.fn(), isDark: theme.isDark }}>
          <I18nContext.Provider value={{ lang: 'en', setLang: jest.fn(), t: dictionaries.en }}>
            {element()}
          </I18nContext.Provider>
        </ThemeContext.Provider>,
      );
      const found = accentFailures(screen.UNSAFE_root, theme);
      if (found.length > 0) failures[name] = found;
      screen.unmount();
    }
    expect(failures).toEqual({});
  });
});
