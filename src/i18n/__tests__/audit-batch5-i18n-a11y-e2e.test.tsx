/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Plan 21.5 (Batch 5) — i18n and accessibility.
 *
 * Covers E2E-5.7 (Low): icon-only controls expose a localized
 * `accessibilityRole` + `accessibilityLabel`, dates follow the app language,
 * and no hardcoded English is shown for a non-English locale.
 */
import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import { Linking } from 'react-native';
import { ThemeContext } from '@/hooks/useTheme';
import { I18nContext } from '@/hooks/useI18n';
import { dictionaries, type LangCode } from '@/i18n/dictionaries';
import { lightTheme } from '@/styles/themes';

jest.mock('@expo/vector-icons', () => ({ Feather: () => null }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('@/hooks/useSafeBack', () => ({ useSafeBack: () => jest.fn() }));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }));
jest.mock('@/lib/changelog', () => ({
  loadChangelog: () => Promise.reject(new Error('offline')),
  parseVersionFromChangelog: () => '0.0.0',
}));
jest.mock('@/lib/dependencies', () => ({ loadDependencies: () => [] }));
jest.mock('@/components/home/ThemePickerModal', () => ({ ThemePickerModal: () => null }));
jest.mock('@/components/home/LanguagePickerModal', () => ({ LanguagePickerModal: () => null }));
jest.mock('@/components/home/SecuritySettingsModal', () => ({ SecuritySettingsModal: () => null }));
jest.mock('@/components/dev/DevMenu', () => ({ DevMenu: () => null }));
jest.mock('@/components/common/PrivacyShield', () => ({ PrivacyShield: () => null }));

import { BackButton } from '@/components/common/BackButton';
import { FloatingActionButton } from '@/components/common/FloatingActionButton';
import { NewJournalCard } from '@/components/home/NewJournalCard';
import { JournalCard } from '@/components/home/JournalCard';
import { CommentList } from '@/components/page/CommentList';
import { LocationTag } from '@/components/page/LocationTag';
import { JournalHeader } from '@/components/journal/JournalHeader';
import { InfoBox } from '@/components/home/InfoBox';

function wrap(element: React.ReactElement, lang: LangCode) {
  return (
    <ThemeContext.Provider value={{ theme: lightTheme, setThemeName: jest.fn(), isDark: false }}>
      <I18nContext.Provider value={{ lang, setLang: jest.fn(), t: dictionaries[lang] }}>
        {element}
      </I18nContext.Provider>
    </ThemeContext.Provider>
  );
}

function expectButton(screen: ReturnType<typeof render>, label: string) {
  const node = screen.getByLabelText(label);
  expect(node.props.accessibilityRole).toBe('button');
}

describe('Plan 21.5 Batch 5 — i18n & accessibility', () => {
  const pt = dictionaries.pt;

  it('E2E-5.7 (Low): icon-only controls have localized roles and labels', () => {
    let screen = render(wrap(<BackButton onBack={jest.fn()} />, 'pt'));
    expectButton(screen, pt.common.back);

    screen = render(
      wrap(
        <FloatingActionButton
          featherIcon="edit-2"
          onPress={jest.fn()}
          backgroundColor="#000"
          color="#fff"
          accessibilityLabel={pt.page.editPage}
        />,
        'pt',
      ),
    );
    expectButton(screen, pt.page.editPage);

    screen = render(wrap(<NewJournalCard onPress={jest.fn()} />, 'pt'));
    expectButton(screen, pt.a11y.newJournal);

    screen = render(
      wrap(
        <JournalCard
          journal={{
            id: 'j',
            title: 'Viagem',
            icon: 'book',
            date: '2026-01-01',
            secure: false,
            salt: 's',
          }}
          onPress={jest.fn()}
        />,
        'pt',
      ),
    );
    expectButton(screen, pt.a11y.openJournal.replace('{title}', 'Viagem'));

    screen = render(
      wrap(
        <JournalHeader
          journal={
            { id: 'j', title: 'Viagem', icon: 'book', date: '2026-01-01', secure: false } as any
          }
          onPressCalendar={jest.fn()}
          onPressSettings={jest.fn()}
          onPressExport={jest.fn()}
          onPressSync={jest.fn()}
        />,
        'pt',
      ),
    );
    for (const label of [
      pt.a11y.calendarView,
      pt.a11y.syncJournal,
      pt.a11y.exportJournal,
      pt.a11y.journalSettings,
    ]) {
      expectButton(screen, label);
    }

    screen = render(
      wrap(
        <CommentList
          comments={[{ id: 'c1', text: 'olá', date: new Date(2026, 4, 1, 9, 5).toISOString() }]}
          editable
          onAdd={jest.fn()}
          onEdit={jest.fn()}
          onDelete={jest.fn()}
        />,
        'pt',
      ),
    );
    expectButton(screen, pt.a11y.editComment);
    expectButton(screen, pt.a11y.deleteComment);

    screen = render(
      wrap(
        <LocationTag location={{ latitude: 1, longitude: 2 }} editable onRemove={jest.fn()} />,
        'pt',
      ),
    );
    expectButton(screen, pt.a11y.openLocation);
    expectButton(screen, pt.a11y.removeLocation);
    const openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
    fireEvent.press(screen.getByLabelText(pt.a11y.openLocation));
    expect(openURL).toHaveBeenCalledWith('https://maps.apple.com/?ll=1,2&q=1,2');
    openURL.mockRestore();
  });

  it('E2E-5.7 (Low): dates follow the app language, not the device default', () => {
    const date = new Date(2026, 4, 1, 21, 5);
    const screen = render(
      wrap(
        <CommentList
          comments={[{ id: 'c1', text: 'hallo', date: date.toISOString() }]}
          editable={false}
          onAdd={jest.fn()}
          onEdit={jest.fn()}
          onDelete={jest.fn()}
        />,
        'de',
      ),
    );
    const expected = `${date.toLocaleDateString('de-DE')} ${date.toLocaleTimeString('de-DE', {
      hour: '2-digit',
      minute: '2-digit',
    })}`;
    expect(screen.getByText(expected)).toBeTruthy();
  });

  it('E2E-5.7 (Low): no hardcoded English for a failed changelog load', async () => {
    const screen = render(wrap(<InfoBox />, 'pt'));
    fireEvent.press(screen.getByText(/^v/));
    await waitFor(() => expect(screen.getByText(pt.help.changelogLoadError)).toBeTruthy());
    expect(screen.queryByText('Failed to load changelog')).toBeNull();
  });

  // Plan 21.7 item 4: "About Canto" was hardcoded English (missed in 21.5).
  it.each(Object.keys(dictionaries) as LangCode[])('the About link is translated (%s)', (lang) => {
    const screen = render(wrap(<InfoBox />, lang));
    const label = dictionaries[lang].help.about;
    expect(label).toEqual(expect.stringContaining('Canto'));
    expect(screen.getByText(label)).toBeTruthy();
    if (lang !== 'en') expect(screen.queryByText('About Canto')).toBeNull();
  });
});
