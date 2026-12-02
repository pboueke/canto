import { useEffect, useRef } from 'react';
import { Animated, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useTheme } from '@/hooks/useTheme';
import { useI18n } from '@/hooks/useI18n';
import { BackButton } from '@/components/common/BackButton';
import type { Journal } from 'canto-data';
import type { SyncStatus } from '@/lib/sync/manager';

interface JournalHeaderProps {
  journal: Journal;
  onPressCalendar?: () => void;
  onPressSettings?: () => void;
  onPressExport?: () => void;
  onPressSync?: () => void;
  syncStatus?: SyncStatus;
  isSyncEnabled?: boolean;
  hasUnsyncedChanges?: boolean;
  hasAnniversaries?: boolean;
}

const UNSYNCED_COLOR = '#F59E0B'; // amber/orange
const SYNCED_COLOR = '#22C55E'; // green

function SyncDot({
  status,
  isSyncEnabled,
  hasUnsyncedChanges,
}: {
  status: SyncStatus;
  isSyncEnabled: boolean;
  hasUnsyncedChanges: boolean;
}) {
  const shakeAnim = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (status === 'syncing') {
      const loop = Animated.loop(
        Animated.sequence([
          Animated.timing(shakeAnim, {
            toValue: 1,
            duration: 150,
            useNativeDriver: true,
          }),
          Animated.timing(shakeAnim, {
            toValue: -1,
            duration: 150,
            useNativeDriver: true,
          }),
          Animated.timing(shakeAnim, {
            toValue: 0,
            duration: 150,
            useNativeDriver: true,
          }),
        ]),
      );
      loop.start();
      return () => loop.stop();
    } else {
      shakeAnim.setValue(0);
    }
  }, [status, shakeAnim]);

  if (!isSyncEnabled) return null;

  const dotColor =
    status === 'syncing' || status === 'error' || hasUnsyncedChanges
      ? UNSYNCED_COLOR
      : SYNCED_COLOR;

  const translateX = shakeAnim.interpolate({
    inputRange: [-1, 0, 1],
    outputRange: [-1.5, 0, 1.5],
  });

  return (
    <Animated.View
      style={[
        styles.dot,
        {
          backgroundColor: dotColor,
          transform: [{ translateX }],
        },
      ]}
    />
  );
}

export function JournalHeader({
  journal,
  onPressCalendar,
  onPressSettings,
  onPressExport,
  onPressSync,
  syncStatus = 'idle',
  isSyncEnabled = false,
  hasUnsyncedChanges = false,
  hasAnniversaries = false,
}: JournalHeaderProps) {
  const { theme } = useTheme();
  const { t } = useI18n();
  const insets = useSafeAreaInsets();

  return (
    <View
      style={[
        styles.container,
        {
          backgroundColor: theme.colors.headerBackground,
          borderBottomColor: theme.colors.border,
          borderBottomWidth: theme.borderWidth,
          paddingTop: insets.top + 5,
        },
      ]}
    >
      <BackButton />
      <Feather
        name={(journal.icon || 'book') as React.ComponentProps<typeof Feather>['name']}
        size={22}
        color={theme.colors.text}
      />
      <Text
        style={[
          styles.title,
          {
            color: theme.colors.text,
            fontFamily: theme.fonts.bold,
            fontSize: 20 * theme.fonts.fontScale,
          },
        ]}
        numberOfLines={1}
      >
        {journal.title}
      </Text>
      <View style={styles.actions}>
        {onPressCalendar && (
          <Pressable
            onPress={onPressCalendar}
            style={styles.actionButton}
            accessibilityRole="button"
            accessibilityLabel={t.a11y.calendarView}
          >
            <View>
              <Feather name="calendar" size={20} color={theme.colors.text} />
              {hasAnniversaries && (
                <View style={[styles.dot, { backgroundColor: theme.colors.primary }]} />
              )}
            </View>
          </Pressable>
        )}
        <Pressable
          onPress={onPressSync}
          style={styles.actionButton}
          accessibilityRole="button"
          accessibilityLabel={t.a11y.syncJournal}
        >
          <View>
            <Feather
              name="cloud"
              size={20}
              color={syncStatus === 'syncing' ? theme.colors.primary : theme.colors.text}
            />
            <SyncDot
              status={syncStatus}
              isSyncEnabled={isSyncEnabled}
              hasUnsyncedChanges={hasUnsyncedChanges}
            />
          </View>
        </Pressable>
        <Pressable
          onPress={onPressExport}
          style={styles.actionButton}
          accessibilityRole="button"
          accessibilityLabel={t.a11y.exportJournal}
        >
          <Feather name="archive" size={20} color={theme.colors.text} />
        </Pressable>
        <Pressable
          onPress={onPressSettings}
          style={styles.actionButton}
          accessibilityRole="button"
          accessibilityLabel={t.a11y.journalSettings}
        >
          <Feather name="settings" size={20} color={theme.colors.text} />
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 15,
    paddingBottom: 10,
    gap: 10,
  },
  title: {
    fontSize: 20,
    flex: 1,
  },
  actions: {
    flexDirection: 'row',
    gap: 15,
  },
  actionButton: {
    padding: 4,
  },
  dot: {
    position: 'absolute',
    top: -3,
    right: -3,
    width: 8,
    height: 8,
    borderRadius: 4,
  },
});
