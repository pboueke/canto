/**
 * Plan 21.7 item 7: importing an unencrypted backup from a password-protected
 * journal asked for an optional password, but said "This backup is encrypted."
 */
import React from 'react';
import { render } from '@testing-library/react-native';
import { ThemeContext } from '@/hooks/useTheme';
import { I18nContext } from '@/hooks/useI18n';
import { dictionaries, type LangCode } from '@/i18n/dictionaries';
import { lightTheme } from '@/styles/themes';
import { ZipImportFlow } from '../ZipImportFlow';

function renderFlow(importPasswordOptional: boolean, lang: LangCode = 'en') {
  return render(
    <ThemeContext.Provider value={{ theme: lightTheme, setThemeName: jest.fn(), isDark: false }}>
      <I18nContext.Provider value={{ lang, setLang: jest.fn(), t: dictionaries[lang] }}>
        <ZipImportFlow
          importNeedsPassword
          setImportNeedsPassword={jest.fn()}
          importPassword=""
          setImportPassword={jest.fn()}
          importPasswordOptional={importPasswordOptional}
          importRenameNeeded={false}
          setImportRenameNeeded={jest.fn()}
          importNewTitle=""
          setImportNewTitle={jest.fn()}
          setPendingCloudRemote={jest.fn()}
          resetImportState={jest.fn()}
          handleImportPasswordSkip={jest.fn()}
          handleImportPasswordSubmit={jest.fn()}
          handleImportRenameSubmit={jest.fn()}
        />
      </I18nContext.Provider>
    </ThemeContext.Provider>,
  );
}

describe('ZipImportFlow password prompt (plan 21.7 item 7)', () => {
  const t = dictionaries.en;

  it('an unencrypted backup does not claim to be encrypted', () => {
    const screen = renderFlow(true);
    expect(screen.getByText(t.backup.importPasswordOptional)).toBeTruthy();
    expect(screen.queryByText(t.backup.importPassword)).toBeNull();
    expect(screen.getByText(t.common.skip)).toBeTruthy();
  });

  it('an encrypted backup keeps the encrypted wording and has no Skip', () => {
    const screen = renderFlow(false);
    expect(screen.getByText(t.backup.importPassword)).toBeTruthy();
    expect(screen.queryByText(t.backup.importPasswordOptional)).toBeNull();
    expect(screen.queryByText(t.common.skip)).toBeNull();
  });

  it.each(Object.keys(dictionaries) as LangCode[])(
    'has distinct optional wording in %s',
    (lang) => {
      const d = dictionaries[lang];
      expect(d.backup.importPasswordOptional).toBeTruthy();
      expect(d.backup.importPasswordOptional).not.toBe(d.backup.importPassword);
      if (lang !== 'en') {
        expect(d.backup.importPasswordOptional).not.toBe(t.backup.importPasswordOptional);
      }
    },
  );
});
