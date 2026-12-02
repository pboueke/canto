/**
 * Plan 21.7 item 5: the filter chips showed `28/11` while the page list
 * showed `11/28/2026`. Chips now use the page list's locale-aware format.
 */
import React from 'react';
import { render } from '@testing-library/react-native';
import { ThemeContext } from '@/hooks/useTheme';
import { I18nContext } from '@/hooks/useI18n';
import { dictionaries, type LangCode } from '@/i18n/dictionaries';
import { localeFor } from '@/i18n/locale';
import { lightTheme } from '@/styles/themes';
import type { Filter } from 'canto-data';

jest.mock('@expo/vector-icons', () => ({ Feather: () => null }));
jest.mock('@react-native-community/datetimepicker', () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock('@/styles/web', () => ({ webModalContent: {} }));
jest.mock('../FilterModal', () => ({ FilterModal: () => null }));

import { FilterBar } from '../FilterBar';

const start = new Date(2026, 10, 28, 12);
const end = new Date(2026, 11, 3, 12);

function renderBar(lang: LangCode) {
  const filter: Filter = {
    query: '',
    dateStart: start.toISOString(),
    dateEnd: end.toISOString(),
    properties: {
      hasFile: false,
      hasImage: false,
      hasComments: false,
      hasLocation: false,
      tags: [],
    },
  };
  return render(
    <ThemeContext.Provider value={{ theme: lightTheme, setThemeName: jest.fn(), isDark: false }}>
      <I18nContext.Provider value={{ lang, setLang: jest.fn(), t: dictionaries[lang] }}>
        <FilterBar
          filter={filter}
          isActive
          availableTags={[]}
          onSetQuery={jest.fn()}
          onSetDateStart={jest.fn()}
          onSetDateEnd={jest.fn()}
          onToggleProperty={jest.fn()}
          onToggleTag={jest.fn()}
          onClearFilters={jest.fn()}
        />
      </I18nContext.Provider>
    </ThemeContext.Provider>,
  );
}

describe('FilterBar date chips (plan 21.7 item 5)', () => {
  it.each(['en', 'pt', 'de'] as LangCode[])('formats chips like the page list for %s', (lang) => {
    const screen = renderBar(lang);
    const locale = localeFor(lang);
    // Same call PageListItem uses for its date line.
    expect(screen.getByText(start.toLocaleDateString(locale))).toBeTruthy();
    expect(screen.getByText(end.toLocaleDateString(locale))).toBeTruthy();
    expect(screen.queryByText('28/11')).toBeNull();
  });
});
