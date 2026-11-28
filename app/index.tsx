import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useRouter, useFocusEffect, useLocalSearchParams } from 'expo-router';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '@/hooks/useTheme';
import { useI18n } from '@/hooks/useI18n';
import { useJournals, useCreateJournal, verifyJournalKey } from '@/hooks/useStorage';
import { useJournalKeys } from '@/contexts/JournalKeyContext';
import { Logo } from '@/components/common/Logo';
import { InfoBox } from '@/components/home/InfoBox';
import { JournalCard } from '@/components/home/JournalCard';
import { NewJournalCard } from '@/components/home/NewJournalCard';
import { NewJournalModal } from '@/components/home/NewJournalModal';
import { JournalAccessModal } from '@/components/home/JournalAccessModal';
import { AccountButton } from '@/components/home/AccountButton';
import { authenticateBiometric, getBiometricKey, storeBiometricKey } from '@/lib/biometric';
import { StorageIntegrityError } from '@/lib/storage/integrity';
import { DiagnosticsCopyButton } from '@/components/common/DiagnosticsCopyButton';
import { PrivacyShield } from '@/components/common/PrivacyShield';
import { releaseAndZeroAesKey } from '@/lib/encryption/utils';
import { ONBOARDING_KEY, isOnboardingDone, markOnboardingDone } from './onboarding';
import type { Journal } from 'canto-data';

export default function HomeScreen() {
  const { theme } = useTheme();
  const { t } = useI18n();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const params = useLocalSearchParams<{ fromOnboarding?: string }>();
  const { journals, loading, error, refresh } = useJournals();
  const openingRef = useRef(false);
  const recoveryCode =
    error instanceof StorageIntegrityError &&
    (error.code === 'DEVICE_KEY_UNAVAILABLE' || error.code === 'INDEX_UNREADABLE')
      ? error.code
      : null;
  const { create } = useCreateJournal();
  const {
    deriveAndCache,
    setKey,
    getKey,
    clearKey,
    clearAll,
    markReadOnly,
    markBiometricVerified,
  } = useJournalKeys();
  const [onboardingChecked, setOnboardingChecked] = useState(false);

  // Check onboarding status on mount
  useEffect(() => {
    // Check in-memory flag first (survives storage failures within a session)
    if (isOnboardingDone()) {
      setOnboardingChecked(true);
      return;
    }
    // On web, also check localStorage directly as a fallback
    if (Platform.OS === 'web') {
      try {
        if (localStorage.getItem(ONBOARDING_KEY) === 'true') {
          markOnboardingDone();
          setOnboardingChecked(true);
          return;
        }
      } catch {
        // localStorage unavailable; continue to AsyncStorage check
      }
    }
    AsyncStorage.getItem(ONBOARDING_KEY)
      .then((value) => {
        if (value !== 'true') {
          router.replace('/onboarding');
        } else {
          markOnboardingDone();
          setOnboardingChecked(true);
        }
      })
      .catch(() => {
        // If read fails, show onboarding as safe fallback
        router.replace('/onboarding');
      });
  }, [router]);

  useFocusEffect(
    useCallback(() => {
      clearAll();
      refresh();
    }, [clearAll, refresh]),
  );

  const autoOpenedRef = useRef(false);

  const [devUnlocked, setDevUnlocked] = useState(false);
  const tapCountRef = useRef(0);

  const handleLogoPress = useCallback(() => {
    if (!__DEV__) return;
    tapCountRef.current += 1;
    if (tapCountRef.current >= 7) {
      setDevUnlocked(true);
      tapCountRef.current = 0;
    }
  }, []);

  const [showNewModal, setShowNewModal] = useState(false);

  // Auto-open NewJournalModal when arriving from onboarding
  useEffect(() => {
    if (params.fromOnboarding === 'true' && !autoOpenedRef.current && onboardingChecked) {
      autoOpenedRef.current = true;
      setShowNewModal(true);
    }
  }, [params.fromOnboarding, onboardingChecked]);

  const [accessJournal, setAccessJournal] = useState<Journal | null>(null);
  const [accessError, setAccessError] = useState<string | null>(null);
  const [unlocking, setUnlocking] = useState(false);

  async function handleCreate(input: {
    title: string;
    icon: string;
    password?: string;
    biometric?: boolean;
    themeOverride?: string;
    kdfIterations?: number;
  }) {
    const journalId = await create(input, deriveAndCache);
    if (input.biometric && Platform.OS !== 'web') {
      markBiometricVerified(journalId);
      const createdKey = getKey(journalId);
      if (input.password && createdKey) {
        await storeBiometricKey(journalId, createdKey);
      }
    }
    await refresh();
    setShowNewModal(false);
    router.push(`/journal/${journalId}`);
  }

  async function handleJournalPress(journal: Journal) {
    // A second tap while the first is still unlocking/deriving must not open
    // the journal twice (or run PBKDF2 twice).
    if (openingRef.current) return;
    openingRef.current = true;
    try {
      await openJournal(journal);
    } finally {
      openingRef.current = false;
    }
  }

  async function openJournal(journal: Journal) {
    // Biometric gate: skip on web (biometric is unavailable), fall through to password.
    // For password-protected biometric journals, attempt hardware-backed SecureStore
    // key retrieval first so biometric unlock avoids redundant password re-entry.
    if (journal.biometric && !getKey(journal.id) && Platform.OS !== 'web') {
      if (journal.secure) {
        const bioKey = await getBiometricKey(journal.id);
        if (bioKey) {
          let verdict: Awaited<ReturnType<typeof verifyJournalKey>> = 'invalid';
          try {
            verdict = await verifyJournalKey(journal.id, bioKey);
          } catch {
            verdict = 'invalid';
          }
          if (verdict === 'valid') {
            setKey(journal.id, bioKey);
            markBiometricVerified(journal.id);
            router.push(`/journal/${journal.id}`);
            return;
          }
          releaseAndZeroAesKey(bioKey);
        }
      }
      const success = await authenticateBiometric(t.home.biometricReason);
      if (!success) return;
      markBiometricVerified(journal.id);
    }

    if (journal.secure && !getKey(journal.id)) {
      // Password-protected — always require password
      setAccessJournal(journal);
      setAccessError(null);
    } else if (!journal.secure && journal.salt && !getKey(journal.id)) {
      // No password but has salt — auto-derive from empty string
      setUnlocking(true);
      await new Promise((r) => setTimeout(r, 100));
      try {
        await deriveAndCache(journal.id, '', journal.salt, journal.kdfIterations);
        router.push(`/journal/${journal.id}`);
      } finally {
        setUnlocking(false);
      }
    } else {
      router.push(`/journal/${journal.id}`);
    }
  }

  async function handleUnlock(password: string) {
    if (!accessJournal?.salt) return;
    const journalId = accessJournal.id;
    let verdict: Awaited<ReturnType<typeof verifyJournalKey>>;
    let unlockedKey: Uint8Array | null = null;
    try {
      unlockedKey = await deriveAndCache(
        journalId,
        password,
        accessJournal.salt,
        accessJournal.kdfIterations,
      );
      // PBKDF2 always succeeds, so check the derived key strictly against the
      // stored records. Only a key that opens none of them is a wrong
      // password; every other failure is an integrity state the journal
      // screen shows with its recovery options.
      verdict = await verifyJournalKey(journalId, unlockedKey);
    } catch (error) {
      // A key that could not be verified is never kept: the journal screen
      // reports the integrity state without it, and nothing can be written.
      clearKey(journalId);
      if (error instanceof StorageIntegrityError) {
        setAccessJournal(null);
        setAccessError(null);
        router.push(`/journal/${journalId}`);
        return;
      }
      setAccessError(t.journalIntegrity.unreadableMessage);
      throw error;
    }
    if (verdict === 'invalid') {
      clearKey(journalId);
      setAccessError(t.home.wrongPassword);
      // Rejecting keeps the unlock rate limiter counting this attempt.
      throw new Error('Wrong password');
    }
    // 'unverifiable' (only legacy zero-key records exist) still opens, read
    // only: the journal screen shows its integrity state, recovery refuses to
    // re-encrypt, and no save can write under a possibly mistyped key.
    if (verdict === 'unverifiable') {
      markReadOnly(journalId);
    } else if (accessJournal.biometric && unlockedKey && Platform.OS !== 'web') {
      await storeBiometricKey(journalId, unlockedKey);
      markBiometricVerified(journalId);
    }
    setAccessJournal(null);
    setAccessError(null);
    router.push(`/journal/${journalId}`);
  }

  // Don't render until onboarding check completes (avoids flash before redirect)
  if (!onboardingChecked) return null;

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <View
        style={[
          styles.topSection,
          { backgroundColor: theme.colors.foreground, paddingTop: insets.top + 10 },
        ]}
      >
        <View style={styles.headerRow}>
          <View style={styles.logoSection}>
            <Pressable onPress={handleLogoPress}>
              <Logo size={170} />
            </Pressable>
          </View>
          <View style={styles.infoSection}>
            <InfoBox devUnlocked={devUnlocked} />
          </View>
        </View>
      </View>

      {loading ? (
        <View style={styles.centered}>
          <ActivityIndicator size="large" color={theme.colors.primary} />
        </View>
      ) : recoveryCode ? (
        // Non-destructive integrity/recovery state: data is preserved; the
        // library must never render as empty or reduced because an index or
        // device key could not be read.
        <ScrollView contentContainerStyle={styles.recoveryContainer}>
          <View
            style={[
              styles.recoveryCard,
              {
                backgroundColor: theme.colors.foreground,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <Text
              style={[
                styles.recoveryTitle,
                { color: theme.colors.text, fontFamily: theme.fonts.bold },
              ]}
            >
              {t.recovery.title}
            </Text>
            <Text
              style={[
                styles.recoveryText,
                { color: theme.colors.text, fontFamily: theme.fonts.regular },
              ]}
            >
              {t.recovery.message}
            </Text>
            <Text
              style={[
                styles.recoveryText,
                { color: theme.colors.textSecondary, fontFamily: theme.fonts.regular },
              ]}
            >
              {recoveryCode === 'DEVICE_KEY_UNAVAILABLE'
                ? t.recovery.deviceKeyDetail
                : t.recovery.indexDetail}
            </Text>
            <Text
              style={[
                styles.recoveryText,
                { color: theme.colors.textSecondary, fontFamily: theme.fonts.regular },
              ]}
            >
              {t.recovery.instructions}
            </Text>
            <Pressable
              onPress={refresh}
              style={[styles.recoveryRetry, { backgroundColor: theme.colors.highlight }]}
            >
              <Text
                style={[
                  styles.recoveryRetryText,
                  { color: theme.colors.text, fontFamily: theme.fonts.bold },
                ]}
              >
                {t.dataIntegrity.retry}
              </Text>
            </Pressable>
            <DiagnosticsCopyButton code={recoveryCode} />
          </View>
        </ScrollView>
      ) : error ? (
        // Any other read failure is not an empty library either.
        <View style={styles.centered}>
          <Text
            style={[
              styles.emptyText,
              { color: theme.colors.textSecondary, fontFamily: theme.fonts.regular },
            ]}
          >
            {t.home.loadError}
          </Text>
          <Pressable
            onPress={refresh}
            accessibilityRole="button"
            style={[styles.recoveryRetry, { backgroundColor: theme.colors.highlight }]}
          >
            <Text
              style={[
                styles.recoveryRetryText,
                { color: theme.colors.text, fontFamily: theme.fonts.bold },
              ]}
            >
              {t.dataIntegrity.retry}
            </Text>
          </Pressable>
        </View>
      ) : journals.length === 0 ? (
        <View style={styles.centered}>
          <Text
            style={[
              styles.emptyText,
              { color: theme.colors.textSecondary, fontFamily: theme.fonts.regular },
            ]}
          >
            {t.home.noJournals}
          </Text>
          <NewJournalCard onPress={() => setShowNewModal(true)} />
        </View>
      ) : (
        <ScrollView contentContainerStyle={styles.journalList}>
          <View style={styles.journalRow}>
            {journals.map((journal) => (
              <JournalCard
                key={journal.id}
                journal={journal}
                onPress={() => handleJournalPress(journal)}
              />
            ))}
            <NewJournalCard onPress={() => setShowNewModal(true)} />
          </View>
        </ScrollView>
      )}

      <Modal
        visible={unlocking}
        transparent
        animationType="fade"
        // Key derivation cannot be interrupted; Android back simply waits.
        onRequestClose={() => undefined}
      >
        <View style={styles.unlockingOverlay}>
          <View
            style={[
              styles.unlockingBox,
              { backgroundColor: theme.colors.background, borderColor: theme.colors.border },
            ]}
          >
            <ActivityIndicator size="large" color={theme.colors.primary} />
            <Text
              style={[
                styles.unlockingText,
                { color: theme.colors.textSecondary, fontFamily: theme.fonts.regular },
              ]}
            >
              {t.common.loading}
            </Text>
          </View>
        </View>
        <PrivacyShield />
      </Modal>

      <NewJournalModal
        visible={showNewModal}
        onClose={() => setShowNewModal(false)}
        onCreate={handleCreate}
        existingTitles={journals.map((j) => j.title)}
        existingIds={journals.map((j) => j.id)}
        onImportComplete={async (journalId) => {
          await refresh();
          router.push(`/journal/${journalId}`);
        }}
      />

      <JournalAccessModal
        visible={!!accessJournal}
        journalId={accessJournal?.id}
        journalTitle={accessJournal?.title ?? ''}
        onClose={() => setAccessJournal(null)}
        onUnlock={handleUnlock}
        error={accessError}
      />

      {/* Footer: account status */}
      <View
        style={[
          styles.footer,
          { borderTopColor: theme.colors.border, paddingBottom: insets.bottom + 8 },
        ]}
      >
        <AccountButton />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  topSection: {
    paddingHorizontal: 15,
    paddingBottom: 15,
    marginBottom: 10,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  logoSection: {
    flex: 1,
    alignItems: 'center',
  },
  infoSection: {
    flex: 1,
  },
  centered: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  recoveryContainer: {
    flexGrow: 1,
    justifyContent: 'center',
    padding: 24,
  },
  recoveryCard: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 20,
    gap: 12,
  },
  recoveryTitle: {
    fontSize: 17,
  },
  recoveryText: {
    fontSize: 14,
    lineHeight: 20,
  },
  recoveryRetry: {
    alignSelf: 'flex-start',
    paddingHorizontal: 18,
    paddingVertical: 10,
    borderRadius: 8,
    marginTop: 4,
  },
  recoveryRetryText: {
    fontSize: 14,
  },
  emptyText: {
    fontSize: 15,
    textAlign: 'center',
    marginBottom: 20,
  },
  journalList: {
    paddingHorizontal: 10,
    paddingBottom: 20,
  },
  journalRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
  },
  unlockingOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.4)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 40,
  },
  unlockingBox: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 30,
    alignItems: 'center',
    gap: 14,
  },
  unlockingText: {
    fontSize: 14,
  },
  footer: {
    borderTopWidth: 1,
    paddingTop: 8,
    alignItems: 'center',
  },
});
