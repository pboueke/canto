import { useState, useCallback, useEffect } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { useTheme } from '@/hooks/useTheme';
import { useI18n } from '@/hooks/useI18n';
import {
  useDeleteJournal,
  useSaveJournal,
  getEncryptionService,
  getLocalStore,
  listDrafts,
  tryLoadJournal,
  verifyJournalKey,
} from '@/hooks/useStorage';
import { deriveKey, DEFAULT_KDF_ITERATIONS, journalKdfIterations } from '@/lib/encryption/password';
import { createUnlockRateLimiter } from '@/lib/encryption/ratelimit';
import { base64ToUint8, releaseAndZeroAesKey } from '@/lib/encryption/utils';
import { useJournalKeys } from '@/contexts/JournalKeyContext';
import { useDismissOnBack } from '@/hooks/useDismissOnBack';
import { useSyncManager } from '@/contexts/SyncManagerContext';
import { IconPicker } from '@/components/common/IconPicker';
import { ThemePickerModal } from '@/components/home/ThemePickerModal';
import { ConfirmDeleteModal } from './ConfirmDeleteModal';
import { ChangePasswordModal, type ReencryptionProgress } from './ChangePasswordModal';
import { RecoverPagesModal } from './RecoverPagesModal';
import {
  authenticateBiometric,
  clearBiometricKey,
  isBiometricAvailable,
  storeBiometricKey,
} from '@/lib/biometric';
import type { ReencryptionResult } from '@/lib/storage/types';
import { type ThemeName, themes, getContrastText, THEME_DISPLAY_NAMES } from '@/styles/themes';
import { localeFor } from '@/i18n/locale';
import { notify } from '@/lib/dialogs';
import type { JournalContent, JournalSettings as JournalSettingsType } from 'canto-data';
import { webModalContent } from '@/styles/web';
import { PrivacyShield } from '@/components/common/PrivacyShield';

interface JournalSettingsProps {
  journal: Omit<JournalContent, 'pages'>;
  pageCount: number;
  derivedKey: Uint8Array | null;
  onClose: () => void;
  onJournalChanged: () => void;
}

type SortOrder = JournalSettingsType['sort'];
const SORT_OPTIONS: SortOrder[] = ['descending', 'ascending', 'none'];

export function JournalSettings({
  journal,
  pageCount,
  derivedKey,
  onClose,
  onJournalChanged,
}: JournalSettingsProps) {
  const { theme } = useTheme();
  const { t, lang } = useI18n();
  const insets = useSafeAreaInsets();
  const { deleteJournal } = useDeleteJournal();
  const { saveJournalMetadata } = useSaveJournal();
  const { deriveAndCache, setKey, clearKey, touchActivity } = useJournalKeys();
  const { manager } = useSyncManager();

  const [settings, setSettings] = useState<JournalSettingsType>({ ...journal.settings });
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [showRecoverModal, setShowRecoverModal] = useState(false);
  const [showPasswordModal, setShowPasswordModal] = useState(false);
  const [showIconPicker, setShowIconPicker] = useState(false);
  const [showNameInput, setShowNameInput] = useState(false);
  const [newName, setNewName] = useState(journal.title);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [passwordProgress, setPasswordProgress] = useState<ReencryptionProgress | null>(null);
  const [passwordError, setPasswordError] = useState('');
  const [passwordResult, setPasswordResult] = useState<ReencryptionResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [biometricSupported, setBiometricSupported] = useState(false);
  const [showThemePicker, setShowThemePicker] = useState(false);

  useEffect(() => {
    isBiometricAvailable().then(setBiometricSupported);
  }, []);

  // Settings replaces the journal screen rather than opening as a Modal, so
  // Android Back (Escape on web) would otherwise leave the whole journal. While
  // a dialog is open on top, it handles Back/Escape itself.
  const dialogOpen =
    showDeleteModal ||
    showRecoverModal ||
    showPasswordModal ||
    showIconPicker ||
    showThemePicker ||
    passwordProgress !== null ||
    passwordResult !== null;
  useDismissOnBack(!dialogOpen, onClose);

  const createdDate = new Date(journal.date).toLocaleDateString(localeFor(lang));

  const sortLabel = (sort: SortOrder) => {
    switch (sort) {
      case 'ascending':
        return t.journalSettings.ascending;
      case 'descending':
        return t.journalSettings.descending;
      case 'none':
        return t.journalSettings.none;
    }
  };

  const reportError = useCallback(
    (err: unknown) => notify(t.common.error, err instanceof Error ? err.message : String(err)),
    [t],
  );

  const updateSetting = useCallback(
    async <K extends keyof JournalSettingsType>(key: K, value: JournalSettingsType[K]) => {
      const previous = settings;
      const updated = { ...settings, [key]: value };
      setSettings(updated);
      try {
        await saveJournalMetadata({ ...journal, settings: updated }, derivedKey ?? undefined);
        onJournalChanged();
      } catch (err) {
        // The toggle must reflect what is actually stored.
        setSettings(previous);
        reportError(err);
      }
    },
    [settings, journal, derivedKey, saveJournalMetadata, onJournalChanged, reportError],
  );

  const toggleSort = useCallback(() => {
    const currentIdx = SORT_OPTIONS.indexOf(settings.sort);
    const next = SORT_OPTIONS[(currentIdx + 1) % SORT_OPTIONS.length];
    updateSetting('sort', next);
  }, [settings.sort, updateSetting]);

  const handleIconChange = useCallback(
    async (icon: string) => {
      setShowIconPicker(false);
      try {
        await saveJournalMetadata({ ...journal, icon }, derivedKey ?? undefined);
        onJournalChanged();
      } catch (err) {
        reportError(err);
      }
    },
    [journal, derivedKey, saveJournalMetadata, onJournalChanged, reportError],
  );

  const handleNameChange = useCallback(async () => {
    const trimmed = newName.trim();
    if (!trimmed || trimmed === journal.title) {
      setShowNameInput(false);
      return;
    }
    setSaving(true);
    try {
      await saveJournalMetadata({ ...journal, title: trimmed }, derivedKey ?? undefined);
      onJournalChanged();
      setShowNameInput(false);
    } catch (err) {
      // Keep the dialog open with the typed name so the user can retry.
      reportError(err);
    } finally {
      setSaving(false);
    }
  }, [newName, journal, derivedKey, saveJournalMetadata, onJournalChanged, reportError]);

  const handleDelete = useCallback(
    async (password?: string) => {
      setDeleteError(null);
      if (journal.secure) {
        if (!password || !journal.salt) {
          setDeleteError(t.home.wrongPassword);
          return;
        }
        const limiter = createUnlockRateLimiter(journal.id);
        if (!(await limiter.attempt())) {
          setDeleteError(t.home.tooManyAttempts);
          return;
        }
        const trialKey = await deriveKey(
          password,
          base64ToUint8(journal.salt),
          journalKdfIterations(journal.kdfIterations),
        );
        let verdict: Awaited<ReturnType<typeof verifyJournalKey>>;
        try {
          verdict = await verifyJournalKey(journal.id, trialKey);
        } finally {
          releaseAndZeroAesKey(trialKey);
        }
        if (verdict !== 'valid') {
          setDeleteError(t.home.wrongPassword);
          return;
        }
        await limiter.reset();
      }
      try {
        manager?.cancelSync(journal.id);
        clearKey(journal.id);
        await clearBiometricKey(journal.id);
        await deleteJournal(journal.id);
        // Clear sync state (lastSync, lastRemoteSalt) so a later recreate/re-import
        // doesn't inherit stale data.
        if (manager) {
          await manager.forgetJournal(journal.id);
        }
        setShowDeleteModal(false);
        router.replace('/');
      } catch (err) {
        setDeleteError(err instanceof Error ? err.message : String(err));
      }
    },
    [journal, deleteJournal, clearKey, manager, t],
  );

  const handleChangePassword = useCallback(
    async (currentPwd: string | undefined, newPwd: string | undefined, kdfIterations?: number) => {
      // Password rotation can legitimately take longer than the foreground
      // inactivity timeout for a large journal. It remains a user-initiated,
      // active operation, while background/resume auto-lock behavior is left
      // unchanged by JournalKeyProvider.
      touchActivity();
      const activityTimer = setInterval(touchActivity, 10_000);
      let oldKeyCopy: Uint8Array | undefined;
      let newKey: Uint8Array | undefined;
      let newKeyCommitted = false;
      try {
        setPasswordError('');
        setPasswordResult(null);
        setPasswordProgress({ label: t.journalSettings.reencrypting });

        const encryption = getEncryptionService();
        const store = await getLocalStore();

        // Encrypted unsaved drafts are tied to the current password; refuse
        // rather than lose them. The user saves or discards them first.
        if ((await listDrafts(journal.id)).length > 0) {
          throw new Error(t.journalSettings.draftsPending);
        }

        // Step 1: Verify the current password with a trial key that is never
        // cached, so a wrong password can't replace the working key.
        // (PBKDF2 always succeeds regardless of password — must actually try to decrypt)
        if (journal.secure) {
          if (!currentPwd || !journal.salt) throw new Error(t.home.wrongPassword);
          const limiter = createUnlockRateLimiter(journal.id);
          if (!(await limiter.attempt())) {
            throw new Error(t.home.tooManyAttempts);
          }
          const trialKey = await deriveKey(
            currentPwd,
            base64ToUint8(journal.salt),
            journalKdfIterations(journal.kdfIterations),
          );
          let verdict: Awaited<ReturnType<typeof verifyJournalKey>>;
          try {
            verdict = await verifyJournalKey(journal.id, trialKey);
          } finally {
            releaseAndZeroAesKey(trialKey);
          }
          if (verdict !== 'valid') throw new Error(t.home.wrongPassword);
          await limiter.reset();
        }

        // Step 2: Always rotate salt on any password change (add, change, or removal)
        // so remote sync reliably distinguishes key transitions across devices.
        const saltBytes = encryption.generateSalt();
        const binary = Array.from(saltBytes, (b) => String.fromCharCode(b)).join('');
        const newSalt = btoa(binary);

        // Derive the new key locally WITHOUT caching it yet — caching before
        // reencryptJournal would let an auto-lock zero it in place mid-loop.
        if (newPwd) {
          newKey = await deriveKey(newPwd, saltBytes, kdfIterations ?? DEFAULT_KDF_ITERATIONS);
        }

        // Clone oldKey into a private buffer so a concurrent lock cannot zero it mid-read.
        if (derivedKey) {
          oldKeyCopy = new Uint8Array(derivedKey);
        }

        // Step 3: Build updated journal
        // Password rotation is an explicitly confirmed, full-data operation.
        // Settings itself opens from metadata + catalog without this scan.
        const fullJournal = await tryLoadJournal(journal.id, oldKeyCopy);
        if (!fullJournal) throw new Error(t.sync.syncError);
        const updatedJournal: JournalContent = {
          ...fullJournal,
          secure: !!newPwd,
          salt: newSalt,
          kdfIterations: newPwd ? kdfIterations : undefined,
          settings: { ...fullJournal.settings },
        };

        // Step 4: Re-encrypt with progress (cancel any active sync first so it
        // never races a key transition).
        manager?.cancelSync(journal.id);
        let result: ReencryptionResult;
        try {
          result = await store.reencryptJournal(
            updatedJournal,
            oldKeyCopy,
            newKey,
            (current, total) => {
              setPasswordProgress({
                label: t.journalSettings.reencryptProgress
                  .replace('{current}', String(current))
                  .replace('{total}', String(total)),
                current,
                total,
              });
            },
          );
        } catch (err) {
          setPasswordProgress(null);
          throw new Error(
            `Re-encryption failed: ${err instanceof Error ? err.message : String(err)}. ` +
              `Your journal data is unchanged — the original password still works.`,
          );
        }

        // Step 5: Commit the new key to JournalKeyContext only AFTER storage
        // re-encryption succeeded. When removing a password, derive and cache
        // the empty-password sync key without firing onJournalLocked so
        // JournalScreen keeps ChangePasswordModal mounted to show results and
        // skippedAttachments.
        // The data is now under the new key: commit it before any optional
        // step, so a biometric failure can never leave the old key cached.
        if (newPwd && newKey) {
          setKey(journal.id, newKey);
          newKeyCommitted = true;
          if (journal.biometric) {
            try {
              await storeBiometricKey(journal.id, newKey);
            } catch (err) {
              console.warn(
                '[Canto] Biometric unlock key could not be updated:',
                err instanceof Error ? err.name : err,
              );
            }
          }
        } else {
          await deriveAndCache(journal.id, '', newSalt, undefined);
          try {
            await clearBiometricKey(journal.id);
          } catch (err) {
            console.warn(
              '[Canto] Biometric unlock key could not be cleared:',
              err instanceof Error ? err.name : err,
            );
          }
        }

        setPasswordProgress(null);
        onJournalChanged();
        setPasswordResult(result);
        return result;
      } finally {
        clearInterval(activityTimer);
        if (oldKeyCopy) releaseAndZeroAesKey(oldKeyCopy);
        if (newKey && !newKeyCommitted) releaseAndZeroAesKey(newKey);
      }
    },
    [journal, derivedKey, deriveAndCache, setKey, manager, touchActivity, onJournalChanged, t],
  );

  const renderToggle = (
    label: string,
    key: keyof Pick<
      JournalSettingsType,
      'use24h' | 'previewTags' | 'previewThumbnail' | 'previewIcons' | 'filterBar' | 'autoLocation'
    >,
  ) => (
    <View style={styles.settingRow}>
      <Text
        style={[styles.settingLabel, { color: theme.colors.text, fontFamily: theme.fonts.regular }]}
      >
        {label}
      </Text>
      <Switch
        accessibilityLabel={label}
        value={settings[key]}
        onValueChange={(val) => updateSetting(key, val)}
        trackColor={{ false: theme.colors.border, true: theme.colors.primary }}
      />
    </View>
  );

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      {/* Header */}
      <View
        style={[
          styles.header,
          { borderBottomColor: theme.colors.border, paddingTop: insets.top + 12 },
        ]}
      >
        <Pressable
          onPress={onClose}
          style={styles.backBtn}
          accessibilityRole="button"
          accessibilityLabel={t.common.back}
        >
          <Feather name="arrow-left" size={22} color={theme.colors.text} />
        </Pressable>
        <Text
          style={[styles.headerTitle, { color: theme.colors.text, fontFamily: theme.fonts.bold }]}
        >
          {t.journalSettings.title}
        </Text>
        <View style={{ width: 30 }} />
      </View>

      <ScrollView style={styles.body} contentContainerStyle={styles.bodyContent}>
        {/* Statistics */}
        <Text
          style={[
            styles.sectionTitle,
            { color: theme.colors.textSecondary, fontFamily: theme.fonts.bold },
          ]}
        >
          {t.journalSettings.stats}
        </Text>
        <View
          style={[
            styles.card,
            { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
          ]}
        >
          <View style={styles.statRow}>
            <Text
              style={[
                styles.statLabel,
                { color: theme.colors.textSecondary, fontFamily: theme.fonts.regular },
              ]}
            >
              {t.journalSettings.pageCount}
            </Text>
            <Text
              style={[styles.statValue, { color: theme.colors.text, fontFamily: theme.fonts.bold }]}
            >
              {pageCount}
            </Text>
          </View>
          <View style={styles.statRow}>
            <Text
              style={[
                styles.statLabel,
                { color: theme.colors.textSecondary, fontFamily: theme.fonts.regular },
              ]}
            >
              {t.journalSettings.createdOn}
            </Text>
            <Text
              style={[styles.statValue, { color: theme.colors.text, fontFamily: theme.fonts.bold }]}
            >
              {createdDate}
            </Text>
          </View>
        </View>

        {/* Display settings */}
        <Text
          style={[
            styles.sectionTitle,
            { color: theme.colors.textSecondary, fontFamily: theme.fonts.bold },
          ]}
        >
          {t.journalSettings.displaySettings}
        </Text>
        <View
          style={[
            styles.card,
            { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
          ]}
        >
          {renderToggle(t.journalSettings.use24h, 'use24h')}
          {renderToggle(t.journalSettings.previewTags, 'previewTags')}
          {renderToggle(t.journalSettings.previewThumbnail, 'previewThumbnail')}
          {renderToggle(t.journalSettings.previewIcons, 'previewIcons')}
          {renderToggle(t.journalSettings.filterBarToggle, 'filterBar')}
          {renderToggle(t.journalSettings.autoLocation, 'autoLocation')}

          {/* Sort order */}
          <Pressable style={styles.settingRow} onPress={toggleSort}>
            <Text
              style={[
                styles.settingLabel,
                { color: theme.colors.text, fontFamily: theme.fonts.regular },
              ]}
            >
              {t.journalSettings.sortOrder}
            </Text>
            <View style={styles.sortPicker}>
              <Feather name="chevron-left" size={16} color={theme.colors.textSecondary} />
              <Text
                style={[
                  styles.sortValue,
                  { color: theme.colors.primary, fontFamily: theme.fonts.bold },
                ]}
              >
                {sortLabel(settings.sort)}
              </Text>
              <Feather name="chevron-right" size={16} color={theme.colors.textSecondary} />
            </View>
          </Pressable>

          {/* Theme override */}
          <Pressable style={styles.settingRow} onPress={() => setShowThemePicker(true)}>
            <Text
              style={[
                styles.settingLabel,
                { color: theme.colors.text, fontFamily: theme.fonts.regular },
              ]}
            >
              {t.journalSettings.themeOverride}
            </Text>
            <Text
              style={[
                styles.sortValue,
                { color: theme.colors.primary, fontFamily: theme.fonts.bold },
              ]}
            >
              {settings.themeOverride && settings.themeOverride in themes
                ? THEME_DISPLAY_NAMES[settings.themeOverride as ThemeName]
                : t.journalSettings.useGlobalTheme}
            </Text>
          </Pressable>
        </View>

        {/* Change icon */}
        <Text
          style={[
            styles.sectionTitle,
            { color: theme.colors.textSecondary, fontFamily: theme.fonts.bold },
          ]}
        >
          {t.journalSettings.changeIcon}
        </Text>
        <View
          style={[
            styles.card,
            { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
          ]}
        >
          <Pressable style={styles.iconRow} onPress={() => setShowIconPicker(true)}>
            <Feather
              name={(journal.icon || 'book') as React.ComponentProps<typeof Feather>['name']}
              size={24}
              color={theme.colors.primary}
            />
            <Text
              style={[
                styles.settingLabel,
                { color: theme.colors.text, fontFamily: theme.fonts.regular },
              ]}
            >
              {t.journalSettings.changeIcon}
            </Text>
            <Feather name="chevron-right" size={18} color={theme.colors.textSecondary} />
          </Pressable>
        </View>

        {/* Biometric toggle */}
        {biometricSupported && (
          <View
            style={[
              styles.card,
              {
                backgroundColor: theme.colors.surface,
                borderColor: theme.colors.border,
                marginTop: 16,
              },
            ]}
          >
            <View style={styles.settingRow}>
              <Text
                style={[
                  styles.settingLabel,
                  { color: theme.colors.text, fontFamily: theme.fonts.regular },
                ]}
              >
                {t.home.biometricLock}
              </Text>
              <Switch
                accessibilityLabel={t.home.biometricLock}
                value={!!journal.biometric}
                onValueChange={async (val) => {
                  // Require biometric re-authentication before disabling or enabling
                  const authenticated = await authenticateBiometric(t.home.biometricReason);
                  if (!authenticated) return;
                  if (val && journal.secure && derivedKey) {
                    await storeBiometricKey(journal.id, derivedKey);
                  } else if (!val) {
                    await clearBiometricKey(journal.id);
                  }
                  const updated = { ...journal, biometric: val };
                  await saveJournalMetadata(updated, derivedKey ?? undefined);
                  onJournalChanged();
                }}
                trackColor={{ false: theme.colors.border, true: theme.colors.primary }}
              />
            </View>
          </View>
        )}

        {/* Sync settings */}
        {journal.settings.remoteSync && (
          <>
            <Text
              style={[
                styles.sectionTitle,
                { color: theme.colors.textSecondary, fontFamily: theme.fonts.bold },
              ]}
            >
              {t.sync.sync}
            </Text>
            <View
              style={[
                styles.card,
                { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
              ]}
            >
              <View style={styles.settingRow}>
                <Text
                  style={[
                    styles.statLabel,
                    { color: theme.colors.textSecondary, fontFamily: theme.fonts.regular },
                  ]}
                >
                  {journal.settings.syncProvider === 'gdrive' ? 'Google Drive' : '-'}
                </Text>
              </View>
              <View style={styles.settingRow}>
                <Text
                  style={[
                    styles.settingLabel,
                    { color: theme.colors.text, fontFamily: theme.fonts.regular },
                  ]}
                >
                  {t.sync.autoSync}
                </Text>
                <Switch
                  accessibilityLabel={t.sync.autoSync}
                  value={settings.autoSync}
                  onValueChange={(val) => updateSetting('autoSync', val)}
                  trackColor={{ false: theme.colors.border, true: theme.colors.primary }}
                />
              </View>
            </View>
          </>
        )}

        {/* Danger zone */}
        <Text
          style={[styles.sectionTitle, { color: theme.colors.error, fontFamily: theme.fonts.bold }]}
        >
          {t.journalSettings.dangerZone}
        </Text>
        <View
          style={[
            styles.card,
            { backgroundColor: theme.colors.surface, borderColor: theme.colors.error },
          ]}
        >
          <Pressable
            style={styles.dangerRow}
            onPress={() => {
              setNewName(journal.title);
              setShowNameInput(true);
            }}
          >
            <Feather name="edit-3" size={18} color={theme.colors.text} />
            <Text
              style={[
                styles.settingLabel,
                { color: theme.colors.text, fontFamily: theme.fonts.regular },
              ]}
            >
              {t.journalSettings.changeName}
            </Text>
          </Pressable>

          <Pressable style={styles.dangerRow} onPress={() => setShowPasswordModal(true)}>
            <Feather name="lock" size={18} color={theme.colors.text} />
            <Text
              style={[
                styles.settingLabel,
                { color: theme.colors.text, fontFamily: theme.fonts.regular },
              ]}
            >
              {t.journalSettings.changePassword}
            </Text>
          </Pressable>

          <Pressable style={styles.dangerRow} onPress={() => setShowRecoverModal(true)}>
            <Feather name="refresh-cw" size={18} color={theme.colors.text} />
            <Text
              style={[
                styles.settingLabel,
                { color: theme.colors.text, fontFamily: theme.fonts.regular },
              ]}
            >
              {t.journalSettings.recoverLocalPages}
            </Text>
          </Pressable>

          <Pressable style={styles.dangerRow} onPress={() => setShowDeleteModal(true)}>
            <Feather name="trash-2" size={18} color={theme.colors.error} />
            <Text
              style={[
                styles.settingLabel,
                { color: theme.colors.error, fontFamily: theme.fonts.regular },
              ]}
            >
              {t.journalSettings.deleteJournal}
            </Text>
          </Pressable>
        </View>

        <View style={{ height: 40 }} />
      </ScrollView>

      {/* Icon picker modal */}
      <Modal
        visible={showIconPicker}
        animationType="slide"
        transparent
        onRequestClose={() => setShowIconPicker(false)}
      >
        <View style={styles.modalOverlay}>
          <View style={[styles.modalContent, { backgroundColor: theme.colors.background }]}>
            <View style={styles.modalHeader}>
              <Text
                style={[
                  styles.modalTitle,
                  { color: theme.colors.text, fontFamily: theme.fonts.bold },
                ]}
              >
                {t.journalSettings.changeIcon}
              </Text>
              <Pressable
                onPress={() => setShowIconPicker(false)}
                accessibilityRole="button"
                accessibilityLabel={t.common.close}
              >
                <Feather name="x" size={22} color={theme.colors.text} />
              </Pressable>
            </View>
            <ScrollView contentContainerStyle={styles.iconPickerContainer}>
              <IconPicker selected={journal.icon} onSelect={handleIconChange} />
            </ScrollView>
          </View>
        </View>
        <PrivacyShield />
      </Modal>

      {/* Name change modal */}
      <Modal
        visible={showNameInput}
        animationType="fade"
        transparent
        onRequestClose={() => setShowNameInput(false)}
      >
        <View style={styles.modalOverlay}>
          <View
            style={[
              styles.nameModalContent,
              webModalContent,
              { backgroundColor: theme.colors.background, borderColor: theme.colors.border },
            ]}
          >
            <Text
              style={[
                styles.modalTitle,
                { color: theme.colors.text, fontFamily: theme.fonts.bold },
              ]}
            >
              {t.journalSettings.changeName}
            </Text>
            <TextInput
              style={[
                styles.nameInput,
                {
                  color: theme.colors.text,
                  backgroundColor: theme.colors.surface,
                  borderColor: theme.colors.border,
                  fontFamily: theme.fonts.regular,
                },
              ]}
              value={newName}
              onChangeText={setNewName}
              placeholder={t.journalSettings.newName}
              placeholderTextColor={theme.colors.textSecondary}
              autoFocus
            />
            <View style={styles.nameButtons}>
              <Pressable
                style={[styles.nameBtn, { backgroundColor: theme.colors.buttonCancel }]}
                onPress={() => setShowNameInput(false)}
              >
                <Text
                  style={[
                    styles.nameBtnText,
                    { color: theme.colors.text, fontFamily: theme.fonts.bold },
                  ]}
                >
                  {t.common.cancel}
                </Text>
              </Pressable>
              <Pressable
                style={[styles.nameBtn, { backgroundColor: theme.colors.buttonSubmit }]}
                onPress={handleNameChange}
                disabled={saving}
              >
                {saving ? (
                  <ActivityIndicator
                    size="small"
                    color={getContrastText(theme.colors.buttonSubmit)}
                  />
                ) : (
                  <Text
                    style={[
                      styles.nameBtnText,
                      {
                        color: getContrastText(theme.colors.buttonSubmit),
                        fontFamily: theme.fonts.bold,
                      },
                    ]}
                  >
                    {t.common.save}
                  </Text>
                )}
              </Pressable>
            </View>
          </View>
        </View>
        <PrivacyShield />
      </Modal>

      <RecoverPagesModal
        visible={showRecoverModal}
        journal={journal}
        derivedKey={derivedKey}
        onClose={() => setShowRecoverModal(false)}
        onRecovered={onJournalChanged}
      />

      <ConfirmDeleteModal
        visible={showDeleteModal}
        journalName={journal.title}
        isSecure={journal.secure}
        onConfirm={handleDelete}
        onCancel={() => {
          setShowDeleteModal(false);
          setDeleteError(null);
        }}
        error={deleteError}
      />

      <ChangePasswordModal
        visible={showPasswordModal}
        isSecure={journal.secure}
        currentKdfIterations={journal.kdfIterations}
        onSubmit={handleChangePassword}
        onCancel={() => {
          setShowPasswordModal(false);
          setPasswordError('');
          setPasswordProgress(null);
          setPasswordResult(null);
        }}
        progress={passwordProgress}
        error={passwordError}
        result={passwordResult}
      />

      <ThemePickerModal
        visible={showThemePicker}
        onClose={() => setShowThemePicker(false)}
        showGlobalOption
        selectedTheme={
          settings.themeOverride && settings.themeOverride in themes
            ? (settings.themeOverride as ThemeName)
            : undefined
        }
        onSelect={(name) => {
          updateSetting('themeOverride', name ?? undefined);
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 15,
    paddingVertical: 12,
    borderBottomWidth: 1,
  },
  backBtn: {
    padding: 4,
  },
  headerTitle: {
    fontSize: 18,
  },
  body: {
    flex: 1,
  },
  bodyContent: {
    padding: 16,
  },
  sectionTitle: {
    fontSize: 13,
    textTransform: 'uppercase',
    marginTop: 20,
    marginBottom: 8,
    marginLeft: 4,
  },
  card: {
    borderRadius: 12,
    borderWidth: 1,
    overflow: 'hidden',
  },
  statRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  statLabel: {
    fontSize: 14,
  },
  statValue: {
    fontSize: 14,
  },
  settingRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  settingLabel: {
    fontSize: 14,
    flex: 1,
  },
  sortPicker: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  sortValue: {
    fontSize: 14,
    minWidth: 100,
    textAlign: 'center',
  },
  iconRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  dangerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  modalOverlay: {
    flex: 1,
    justifyContent: 'flex-end',
    backgroundColor: 'rgba(0,0,0,0.4)',
  },
  modalContent: {
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    maxHeight: '60%',
    paddingBottom: 30,
  },
  modalHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingTop: 20,
    paddingBottom: 10,
  },
  modalTitle: {
    fontSize: 18,
    marginBottom: 12,
  },
  iconPickerContainer: {
    padding: 20,
  },
  nameModalContent: {
    position: 'absolute',
    top: '30%',
    left: 30,
    right: 30,
    borderRadius: 16,
    padding: 24,
    borderWidth: 1,
  },
  nameInput: {
    height: 44,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    fontSize: 14,
    marginBottom: 16,
  },
  nameButtons: {
    flexDirection: 'row',
    gap: 12,
    justifyContent: 'flex-end',
  },
  nameBtn: {
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 8,
  },
  nameBtnText: {
    fontSize: 14,
  },
});
