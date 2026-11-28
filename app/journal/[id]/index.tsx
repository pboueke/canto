import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { usePagination } from '@/hooks/usePagination';
import { useLocalSearchParams, router, useFocusEffect } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ThemeContext, useTheme } from '@/hooks/useTheme';
import { useI18n } from '@/hooks/useI18n';
import { localeFor } from '@/i18n/locale';
import { useJournalOverview, useCreatePage, listDrafts } from '@/hooks/useStorage';
import { useJournalKeys } from '@/contexts/JournalKeyContext';
import { useKeyLease } from '@/hooks/useKeyLease';
import { useBiometricGate } from '@/hooks/useBiometricGate';
import { useFilter } from '@/hooks/useFilter';
import { JournalHeader } from '@/components/journal/JournalHeader';
import { PageListItem } from '@/components/journal/PageListItem';
import { FilterBar } from '@/components/journal/FilterBar';
import { JournalSettings } from '@/components/journal/JournalSettings';
import { ExportJournalModal } from '@/components/journal/ExportJournalModal';
import { SyncModal } from '@/components/journal/SyncModal';
import { FloatingActionButton } from '@/components/common/FloatingActionButton';
import { LockedPlaceholder } from '@/components/common/LockedPlaceholder';
import { JournalIntegrityPanel } from '@/components/journal/JournalIntegrityPanel';
import { StorageIntegrityError } from '@/lib/storage/integrity';
import { notify } from '@/lib/dialogs';
import { getAutoLocation } from '@/lib/auto-location';
import { useGoogleAuth } from '@/contexts/GoogleAuthContext';
import { useSyncManager, useSyncState } from '@/contexts/SyncManagerContext';
import { type ThemeName, themes } from '@/styles/themes';
import { useFontPrefs } from '@/contexts/FontPrefsContext';
import { applyFontPrefs } from '@/lib/font';
import { getAnniversaryPages } from '@/lib/calendar';

export default function JournalScreen() {
  const params = useLocalSearchParams<{
    id: string;
    anniversary?: string;
    dateStart?: string;
    dateEnd?: string;
  }>();
  const { id } = params;
  const { theme: globalTheme, setThemeName } = useTheme();
  const { t, lang } = useI18n();
  const { fontFamily, fontSize } = useFontPrefs();
  const { getKey, deriveAndCache, onAutoLock, onJournalLocked } = useJournalKeys();
  const insets = useSafeAreaInsets();

  // URL params are read once on mount to seed the filter.
  const initialFilter = useRef({
    anniversary: params.anniversary === '1',
    dateStart: params.dateStart,
    dateEnd: params.dateEnd,
  }).current;

  const derivedKey = id ? getKey(id) : null;
  // Auto-lock write capability: revoked before clearKey/clearAll zeroes key
  // material, so the new-page action can never create a page with a zeroed key.
  const { locked } = useKeyLease(id);
  const {
    overview,
    loading,
    error: overviewError,
    status: overviewStatus,
    migrationProgress,
    refresh,
  } = useJournalOverview(id, derivedKey);
  const journal = overview?.metadata ?? null;
  const { biometricPending } = useBiometricGate({
    journalId: id,
    biometric: journal?.biometric,
    secure: journal?.secure,
  });
  // An integrity state after a verified unlock is shown in place, never
  // mistaken for a missing journal (which would bounce back home).
  const storageError = overviewError instanceof StorageIntegrityError ? overviewError : null;
  // Without a key in memory (web reload, deep link, auto-lock), a password
  // layer that does not open means "locked", not "damaged": send the user
  // home to unlock, exactly like a missing journal.
  const needsUnlock =
    !derivedKey &&
    !!storageError &&
    (storageError.causeLayer === 'PASSWORD_DECRYPT_FAILED' ||
      storageError.code === 'LEGACY_ZERO_KEY');
  const integrityError = needsUnlock ? null : storageError;
  const [revoked, setRevoked] = useState(false);
  const [draftPageIds, setDraftPageIds] = useState<string[]>([]);

  useEffect(() => {
    if (!id) return;
    return onJournalLocked(id, () => setRevoked(true));
  }, [id, onJournalLocked]);

  // An auto-lock hides decrypted content immediately, before keys are zeroed
  // (the lease is revoked only once the lock completes).
  const [locking, setLocking] = useState(false);
  useEffect(() => onAutoLock(() => setLocking(true)), [onAutoLock]);

  useFocusEffect(
    useCallback(() => {
      if (!id) return;
      let active = true;
      void listDrafts(id)
        .then((ids) => {
          if (!active) return;
          setDraftPageIds((current) =>
            current.length === ids.length && current.every((pageId, i) => pageId === ids[i])
              ? current
              : ids,
          );
        })
        .catch(() => undefined);
      return () => {
        active = false;
      };
    }, [id]),
  );
  const [showSettings, setShowSettings] = useState(false);
  const settingsJournalRef = useRef<Omit<NonNullable<typeof overview>['metadata'], never> | null>(
    null,
  );
  const settingsPageCountRef = useRef(0);
  if (journal) {
    settingsJournalRef.current = journal;
  }
  if (revoked && locked) {
    settingsJournalRef.current = null;
  }
  const [showExportModal, setShowExportModal] = useState(false);
  const [showSyncModal, setShowSyncModal] = useState(false);
  const { create: createPage } = useCreatePage(id, derivedKey);
  const { isSignedIn } = useGoogleAuth();
  const { syncJournal } = useSyncManager();
  const syncState = useSyncState(id ?? '');

  const lastSyncedModified = useRef<number | null>(null);

  // A visible chunked source is never used for a list thumbnail. Sync is held
  // until every eligible initial thumbnail has actually entered its loader.
  const thumbnailStarts = useRef(new Set<string>());
  const [thumbnailStartVersion, setThumbnailStartVersion] = useState(0);
  const onThumbnailLoadStart = useCallback((pageId: string) => {
    if (!thumbnailStarts.current.has(pageId)) {
      thumbnailStarts.current.add(pageId);
      setThumbnailStartVersion((version) => version + 1);
    }
  }, []);

  useEffect(() => {
    if (journal && journal.salt && !journal.secure && !getKey(journal.id)) {
      deriveAndCache(journal.id, '', journal.salt, journal.kdfIterations);
    }
  }, [journal, getKey, deriveAndCache]);

  useEffect(() => {
    if (!loading && !journal && !integrityError && !revoked) {
      router.replace('/');
    }
  }, [loading, journal, integrityError, revoked]);

  const overrideName = journal?.settings.themeOverride as ThemeName | undefined;
  const overrideRawTheme = overrideName && overrideName in themes ? themes[overrideName] : null;
  const theme = overrideRawTheme
    ? applyFontPrefs(overrideRawTheme, fontFamily, fontSize)
    : globalTheme;
  const isDark = theme.isDark;

  const pages = useMemo(() => {
    if (!journal || !overview) return [];
    const sorted = overview.pages
      .filter((p) => !p.deleted)
      .sort((a, b) => {
        if (journal.settings.sort === 'ascending') {
          return new Date(a.date).getTime() - new Date(b.date).getTime();
        }
        if (journal.settings.sort === 'descending') {
          return new Date(b.date).getTime() - new Date(a.date).getTime();
        }
        return 0;
      });
    return sorted;
  }, [overview, journal?.settings.sort]);

  if (journal) {
    settingsPageCountRef.current = pages.length;
  }

  // Pages with an encrypted unsaved draft, so a draft stored by an auto-lock
  // can be found again after unlocking.
  // Includes pages deleted elsewhere (sync): their unsaved draft is still the
  // user's work, and opening it can restore the page.
  const draftPages = useMemo(() => {
    const ids = new Set(draftPageIds);
    return (overview?.pages ?? []).filter((page) => ids.has(page.id));
  }, [overview, draftPageIds]);

  const hasAnniversaries = useMemo(
    () => getAnniversaryPages(pages, new Date()).length > 0,
    [pages],
  );

  const availableTags = useMemo(() => {
    return overview?.tags ?? [];
  }, [overview]);

  const {
    filter,
    anniversary,
    filteredPages,
    isActive: filterIsActive,
    setQuery,
    setDateStart,
    setDateEnd,
    toggleProperty,
    toggleTag,
    clearFilters,
  } = useFilter(pages, initialFilter);

  const { visiblePages, loadMore, hasMore } = usePagination(filteredPages, 15, (page) => page.id);
  const initialThumbnailIds = useMemo(
    () =>
      visiblePages
        .filter(
          (page) =>
            !page.thumbnail &&
            !!page.firstImage &&
            !page.firstImageChunked &&
            (journal?.settings.previewThumbnail ?? true),
        )
        .map((page) => page.id),
    [visiblePages, journal?.settings.previewThumbnail],
  );

  useFocusEffect(
    useCallback(() => {
      if (!journal?.settings.autoSync || !journal.settings.remoteSync || !isSignedIn) return;
      // Do not race a queued InteractionManager callback. Every initially
      // visible legacy thumbnail has called into its actual loader first.
      if (!initialThumbnailIds.every((pageId) => thumbnailStarts.current.has(pageId))) return;

      const latestModified = overview?.latestModified ?? 0;
      if (lastSyncedModified.current === latestModified) return;
      lastSyncedModified.current = latestModified;
      void (async () => {
        const outcome = await syncJournal(journal.id, derivedKey ?? undefined);
        if (outcome.kind === 'completed') {
          // Sync writes remote pages directly through LocalStore, bypassing the
          // hook mutation helpers that normally invalidate this overview.
          // Reload it now so newly downloaded entries appear without leaving
          // and reopening the journal.
          const refreshed = await refresh();
          if (refreshed) lastSyncedModified.current = refreshed.latestModified;
        }
        if (outcome.kind === 'failed' && outcome.errorCode === 'password-changed-elsewhere') {
          setShowSyncModal(true);
        }
      })();
    }, [
      journal?.settings.autoSync,
      journal?.settings.remoteSync,
      journal?.settings.previewThumbnail,
      journal?.id,
      overview?.latestModified,
      isSignedIn,
      initialThumbnailIds,
      thumbnailStartVersion,
      derivedKey,
      syncJournal,
      refresh,
    ]),
  );

  const themeContextValue = useMemo(
    () => ({ theme, setThemeName, isDark }),
    [theme, setThemeName, isDark],
  );

  if (locking || (revoked && locked) || biometricPending) {
    return (
      <ThemeContext.Provider value={themeContextValue}>
        <LockedPlaceholder />
      </ThemeContext.Provider>
    );
  }

  // Keep JournalSettings (and its ChangePasswordModal result/warnings) mounted
  // across the brief key-change overview reload when the journal was NOT locked.
  const activeSettingsJournal = journal ?? settingsJournalRef.current;
  if (showSettings && activeSettingsJournal) {
    return (
      <ThemeContext.Provider value={themeContextValue}>
        <JournalSettings
          journal={activeSettingsJournal}
          pageCount={journal ? pages.length : settingsPageCountRef.current}
          derivedKey={derivedKey}
          onClose={() => setShowSettings(false)}
          onJournalChanged={refresh}
        />
      </ThemeContext.Provider>
    );
  }

  if (integrityError && !journal && id) {
    return (
      <ThemeContext.Provider value={themeContextValue}>
        <View style={[styles.container, { paddingTop: insets.top }]}>
          <JournalIntegrityPanel
            journalId={id}
            code={integrityError.code}
            derivedKey={derivedKey}
            onRecovered={refresh}
            onBack={() => router.replace('/')}
          />
        </View>
      </ThemeContext.Provider>
    );
  }

  if (loading && !journal) {
    return (
      <ThemeContext.Provider value={themeContextValue}>
        <View
          style={[
            styles.container,
            styles.centered,
            { backgroundColor: theme.colors.background, paddingTop: insets.top },
          ]}
        >
          <ActivityIndicator size="large" color={theme.colors.primary} />
          {overviewStatus === 'migrating' && migrationProgress && (
            <Text style={[styles.optimizing, { color: theme.colors.textSecondary }]}>
              {t.common.loading} {migrationProgress.current}/{migrationProgress.total}
            </Text>
          )}
        </View>
      </ThemeContext.Provider>
    );
  }

  if (!journal) {
    return (
      <ThemeContext.Provider value={themeContextValue}>
        <View
          style={[
            styles.container,
            styles.centered,
            { backgroundColor: theme.colors.background, paddingTop: insets.top },
          ]}
        >
          <ActivityIndicator size="large" color={theme.colors.primary} />
        </View>
      </ThemeContext.Provider>
    );
  }

  return (
    <ThemeContext.Provider value={themeContextValue}>
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
        <JournalHeader
          journal={journal}
          onPressCalendar={() => router.push(`/journal/${journal.id}/calendar`)}
          onPressSettings={() => setShowSettings(true)}
          onPressExport={() => setShowExportModal(true)}
          onPressSync={() => setShowSyncModal(true)}
          syncStatus={syncState.status}
          isSyncEnabled={journal.settings.syncProvider === 'gdrive'}
          hasUnsyncedChanges={
            syncState.lastSynced == null || (overview?.latestModified ?? 0) > syncState.lastSynced
          }
          hasAnniversaries={hasAnniversaries}
        />

        {journal.settings.filterBar && (
          <FilterBar
            filter={filter}
            isActive={filterIsActive}
            availableTags={availableTags}
            onSetQuery={setQuery}
            onSetDateStart={setDateStart}
            onSetDateEnd={setDateEnd}
            onToggleProperty={toggleProperty}
            onToggleTag={toggleTag}
            onClearFilters={clearFilters}
          />
        )}

        {anniversary && (
          <View style={[styles.anniversaryBanner, { backgroundColor: theme.colors.primary }]}>
            <Text style={[styles.anniversaryText, { fontFamily: theme.fonts.bold }]}>
              {t.journal.anniversary}
            </Text>
          </View>
        )}

        {draftPages.map((page) => (
          <Pressable
            key={page.id}
            testID={`draft-row-${page.id}`}
            accessibilityRole="button"
            onPress={() => {
              const themeParam = overrideName ? `&themeOverride=${overrideName}` : '';
              router.push(`/page/${page.id}?journalId=${journal.id}&edit=true${themeParam}`);
            }}
            style={[
              styles.draftRow,
              { backgroundColor: theme.colors.highlight, borderColor: theme.colors.border },
            ]}
          >
            <Text
              style={[
                styles.draftRowText,
                { color: theme.colors.text, fontFamily: theme.fonts.bold },
              ]}
            >
              {t.privacy.unsavedDraft}
            </Text>
            <Text
              style={[
                styles.draftRowText,
                { color: theme.colors.textSecondary, fontFamily: theme.fonts.regular },
              ]}
            >
              {new Date(page.date).toLocaleDateString(localeFor(lang))}
            </Text>
          </Pressable>
        ))}

        {filteredPages.length === 0 ? (
          <View style={styles.emptyContainer}>
            <Text style={[styles.empty, { color: theme.colors.textSecondary }]}>
              {filterIsActive ? `${t.journal.filter}: 0` : t.journal.noPages}
            </Text>
          </View>
        ) : (
          <FlatList
            data={visiblePages}
            initialNumToRender={15}
            maxToRenderPerBatch={10}
            windowSize={5}
            removeClippedSubviews
            keyExtractor={(item) => item.id}
            contentContainerStyle={styles.list}
            onEndReached={loadMore}
            onEndReachedThreshold={0.5}
            ListFooterComponent={
              hasMore ? (
                <ActivityIndicator
                  size="small"
                  color={theme.colors.primary}
                  style={styles.loadingMore}
                />
              ) : null
            }
            renderItem={({ item }) => (
              <PageListItem
                page={item}
                journalId={journal.id}
                settings={journal.settings}
                onThumbnailLoadStart={onThumbnailLoadStart}
              />
            )}
          />
        )}

        <FloatingActionButton
          icon="+"
          accessibilityLabel={t.journal.newPage}
          onPress={async () => {
            // A revoked lease (auto-lock) must reject the new-page mutation
            // instead of writing with a revoked key; the journal returns to
            // its locked state until it is unlocked again.
            if (locked) {
              notify(t.page.unlockRequired);
              return;
            }
            try {
              // Fails silently (no location) when permission is denied.
              const location = journal.settings.autoLocation ? await getAutoLocation() : undefined;
              const pageId = await createPage({ location });
              if (pageId) {
                const themeParam = overrideName ? `&themeOverride=${overrideName}` : '';
                router.push(`/page/${pageId}?journalId=${journal.id}&edit=true${themeParam}`);
              }
            } catch (err) {
              // Handler error boundary: never leave an unhandled promise
              // rejection from a locked/recovery page creation.
              const message = err instanceof Error ? err.message : String(err);
              notify(t.page.unlockRequired, message);
            }
          }}
          backgroundColor={theme.colors.popAction.new.background}
          color={theme.colors.popAction.new.text}
        />

        <ExportJournalModal
          visible={showExportModal}
          journal={journal}
          derivedKey={derivedKey}
          onClose={() => setShowExportModal(false)}
        />

        <SyncModal
          visible={showSyncModal}
          journal={journal}
          derivedKey={derivedKey}
          onClose={() => setShowSyncModal(false)}
          onJournalChanged={refresh}
        />
      </View>
    </ThemeContext.Provider>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  centered: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  list: {
    padding: 10,
    paddingBottom: 100,
  },
  emptyContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  empty: {
    fontSize: 16,
    textAlign: 'center',
  },
  loadingMore: {
    paddingVertical: 20,
  },
  optimizing: {
    marginTop: 12,
    fontSize: 14,
  },
  anniversaryBanner: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    alignItems: 'center',
  },
  anniversaryText: {
    color: '#fff',
    fontSize: 13,
  },
  draftRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginHorizontal: 10,
    marginTop: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 8,
    borderWidth: 1,
  },
  draftRowText: {
    fontSize: 14,
  },
});
