import 'react-native-get-random-values'; // CSPRNG polyfill — must be first import
import { useCallback, useEffect, useState } from 'react';
import { I18nManager, Platform, StyleSheet, View } from 'react-native';
import { Stack } from 'expo-router';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useFonts } from 'expo-font';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { ThemeContext } from '@/hooks/useTheme';
import { I18nContext } from '@/hooks/useI18n';
import { JournalKeyProvider, useJournalKeys } from '@/contexts/JournalKeyContext';
import { AutoLockModal } from '@/components/common/AutoLockModal';
import { PrivacyShield } from '@/components/common/PrivacyShield';
import { initializePrivacy } from '@/lib/privacy';
import { GoogleAuthProvider } from '@/contexts/GoogleAuthContext';
import { SyncManagerProvider } from '@/contexts/SyncManagerContext';
import { CalendarScrollProvider } from '@/contexts/CalendarScrollContext';
import { FontPrefsContext } from '@/contexts/FontPrefsContext';
import { type CantoTheme, type ThemeName, themes, lightTheme } from '@/styles/themes';
import { type LangCode, dictionaries } from '@/i18n/dictionaries';
import { isRtlLang } from '@/i18n/locale';
import {
  type FontFamily,
  type FontSize,
  FONT_FAMILIES,
  FONT_SIZES,
  applyFontPrefs,
} from '@/lib/font';
import { scavengeAttachmentDisplayCache } from '@/lib/attachment-display';

void SplashScreen.preventAutoHideAsync().catch(() => undefined);

/** Preference writes are best-effort; a failure must never reject unhandled. */
function persistPreference(key: string, value: string): void {
  AsyncStorage.setItem(key, value).catch((err: unknown) => {
    console.warn('[Canto] Could not save preference:', err instanceof Error ? err.name : err);
  });
}

/** Right-to-left layout for Arabic: Web flips immediately, native after restart. */
function applyTextDirection(lang: LangCode): void {
  const rtl = isRtlLang(lang);
  if (Platform.OS === 'web') {
    const root = (globalThis as { document?: { documentElement?: HTMLElement } }).document
      ?.documentElement;
    if (root) {
      root.dir = rtl ? 'rtl' : 'ltr';
      root.lang = lang;
    }
    return;
  }
  if (I18nManager.isRTL !== rtl) {
    I18nManager.allowRTL(rtl);
    I18nManager.forceRTL(rtl);
  }
}

const THEME_KEY = 'canto:theme';
const LANG_KEY = 'canto:lang';
const FONT_SIZE_KEY = 'canto:fontSize';
const FONT_FAMILY_KEY = 'canto:fontFamily';

export default function RootLayout() {
  const [baseTheme, setBaseTheme] = useState<CantoTheme>(lightTheme);
  const [lang, setLangState] = useState<LangCode>('en');
  const [fontSize, setFontSizeState] = useState<FontSize>('default');
  const [fontFamily, setFontFamilyState] = useState<FontFamily>('default');
  const [prefsLoaded, setPrefsLoaded] = useState(false);

  const [fontsLoaded, fontError] = useFonts({
    'Lato-Regular': require('@/assets/fonts/Lato-Regular.ttf'),
    'Lato-Bold': require('@/assets/fonts/Lato-Bold.ttf'),
    'Lato-Light': require('@/assets/fonts/Lato-Light.ttf'),
    'Lato-Italic': require('@/assets/fonts/Lato-Italic.ttf'),
    'Merriweather-Regular': require('@/assets/fonts/Merriweather-Regular.ttf'),
    'Merriweather-Bold': require('@/assets/fonts/Merriweather-Bold.ttf'),
    'OpenDyslexic-Regular': require('@/assets/fonts/OpenDyslexic-Regular.otf'),
    'OpenDyslexic-Bold': require('@/assets/fonts/OpenDyslexic-Bold.otf'),
    'OpenDyslexic-Italic': require('@/assets/fonts/OpenDyslexic-Italic.otf'),
    'Lora-Regular': require('@/assets/fonts/Lora-Regular.ttf'),
    'Lora-Bold': require('@/assets/fonts/Lora-Bold.ttf'),
    'Lora-Italic': require('@/assets/fonts/Lora-Italic.ttf'),
  });

  useEffect(() => {
    scavengeAttachmentDisplayCache();
    void initializePrivacy();
  }, []);

  useEffect(() => {
    const loadPreferences = async () => {
      try {
        const [savedTheme, savedLang, savedFontSize, savedFontFamily] = await Promise.all([
          AsyncStorage.getItem(THEME_KEY),
          AsyncStorage.getItem(LANG_KEY),
          AsyncStorage.getItem(FONT_SIZE_KEY),
          AsyncStorage.getItem(FONT_FAMILY_KEY),
        ]);
        if (savedTheme && savedTheme in themes) {
          setBaseTheme(themes[savedTheme as ThemeName]);
        }
        if (savedLang && savedLang in dictionaries) {
          setLangState(savedLang as LangCode);
        }
        if (savedFontSize && (FONT_SIZES as string[]).includes(savedFontSize)) {
          setFontSizeState(savedFontSize as FontSize);
        }
        if (savedFontFamily && (FONT_FAMILIES as string[]).includes(savedFontFamily)) {
          setFontFamilyState(savedFontFamily as FontFamily);
        }
      } catch (err) {
        // Defaults are always usable; a storage failure must not keep the
        // splash screen up forever.
        console.warn('[Canto] Could not load preferences:', err instanceof Error ? err.name : err);
      } finally {
        setPrefsLoaded(true);
      }
    };
    void loadPreferences();
  }, []);

  // A font that fails to load falls back to the system font; it still
  // counts as settled so the splash screen hides.
  const fontsSettled = fontsLoaded || !!fontError;

  useEffect(() => {
    if (fontsSettled && prefsLoaded) {
      void SplashScreen.hideAsync().catch(() => undefined);
    }
  }, [fontsSettled, prefsLoaded]);

  useEffect(() => {
    applyTextDirection(lang);
  }, [lang]);

  const setThemeName = useCallback((name: ThemeName) => {
    const next = themes[name];
    if (next) {
      setBaseTheme(next);
      persistPreference(THEME_KEY, name);
    }
  }, []);

  const setLang = useCallback((newLang: LangCode) => {
    setLangState(newLang);
    persistPreference(LANG_KEY, newLang);
  }, []);

  const setFontSize = useCallback((size: FontSize) => {
    setFontSizeState(size);
    persistPreference(FONT_SIZE_KEY, size);
  }, []);

  const setFontFamily = useCallback((family: FontFamily) => {
    setFontFamilyState(family);
    persistPreference(FONT_FAMILY_KEY, family);
  }, []);

  if (!fontsSettled || !prefsLoaded) return null;

  const theme = applyFontPrefs(baseTheme, fontFamily, fontSize);
  const isDark = theme.isDark;

  return (
    <ThemeContext.Provider value={{ theme, setThemeName, isDark }}>
      <I18nContext.Provider value={{ lang, setLang, t: dictionaries[lang] }}>
        <FontPrefsContext.Provider value={{ fontSize, fontFamily, setFontSize, setFontFamily }}>
          <GoogleAuthProvider>
            <JournalKeyProvider>
              <SyncManagerProvider>
                <CalendarScrollProvider>
                  <AppContent theme={theme} isDark={isDark} />
                </CalendarScrollProvider>
              </SyncManagerProvider>
            </JournalKeyProvider>
          </GoogleAuthProvider>
        </FontPrefsContext.Provider>
      </I18nContext.Provider>
    </ThemeContext.Provider>
  );
}

function AppContent({ theme, isDark }: { theme: CantoTheme; isDark: boolean }) {
  const { touchActivity } = useJournalKeys();

  return (
    <View
      style={[layoutStyles.outer, { backgroundColor: isDark ? '#1a1a1a' : '#e8e8e8' }]}
      onStartShouldSetResponderCapture={() => {
        touchActivity();
        return false;
      }}
    >
      <View
        style={[
          layoutStyles.inner,
          Platform.OS === 'web' && layoutStyles.innerWeb,
          { backgroundColor: theme.colors.background },
        ]}
      >
        <Stack
          screenOptions={{
            headerStyle: { backgroundColor: theme.colors.headerBackground },
            headerTintColor: theme.colors.text,
            contentStyle: { backgroundColor: theme.colors.background },
          }}
        >
          <Stack.Screen name="onboarding" options={{ headerShown: false }} />
          <Stack.Screen name="index" options={{ headerShown: false }} />
          <Stack.Screen
            name="journal/[id]/index"
            options={{
              headerShown: false,
            }}
          />
          <Stack.Screen
            name="journal/[id]/calendar"
            options={{
              headerShown: false,
            }}
          />
          <Stack.Screen
            name="page/[id]"
            options={{
              headerShown: false,
            }}
          />
        </Stack>
      </View>
      <StatusBar style={isDark ? 'light' : 'dark'} />
      <PrivacyShield />
      <AutoLockModal />
    </View>
  );
}

const MAX_APP_WIDTH = 1200;

const layoutStyles = StyleSheet.create({
  outer: {
    flex: 1,
    alignItems: Platform.OS === 'web' ? 'center' : undefined,
  },
  inner: {
    flex: 1,
    width: '100%',
    maxWidth: Platform.OS === 'web' ? MAX_APP_WIDTH : undefined,
  },
  innerWeb: {
    boxShadow: '0 0 20px rgba(0, 0, 0, 0.15)',
  },
});
