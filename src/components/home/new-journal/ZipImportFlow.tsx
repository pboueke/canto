import { Pressable, Text, TextInput, View } from 'react-native';
import type { RemoteJournalMeta } from '@/lib/sync';
import { useI18n } from '@/hooks/useI18n';
import { useTheme } from '@/hooks/useTheme';
import { newJournalStyles as styles } from './styles';

export interface ZipImportFlowProps {
  importNeedsPassword: boolean;
  setImportNeedsPassword: (visible: boolean) => void;
  importPassword: string;
  setImportPassword: (password: string) => void;
  importPasswordOptional: boolean;
  importRenameNeeded: boolean;
  setImportRenameNeeded: (visible: boolean) => void;
  importNewTitle: string;
  setImportNewTitle: (title: string) => void;
  setPendingCloudRemote: (remote: RemoteJournalMeta | null) => void;
  resetImportState: () => void;
  handleImportPasswordSkip: () => void;
  handleImportPasswordSubmit: () => void;
  handleImportRenameSubmit: () => void;
}

/**
 * The backup-import prompts: the archive password (also used for an
 * encrypted cloud journal) and the rename step for a title conflict.
 */
export function ZipImportFlow({
  importNeedsPassword,
  setImportNeedsPassword,
  importPassword,
  setImportPassword,
  importPasswordOptional,
  importRenameNeeded,
  setImportRenameNeeded,
  importNewTitle,
  setImportNewTitle,
  setPendingCloudRemote,
  resetImportState,
  handleImportPasswordSkip,
  handleImportPasswordSubmit,
  handleImportRenameSubmit,
}: ZipImportFlowProps) {
  const { theme } = useTheme();
  const { t } = useI18n();
  return (
    <>
      {/* Import password prompt */}
      {importNeedsPassword && (
        <View style={styles.explainOverlay}>
          <View
            style={[
              styles.explainContent,
              { backgroundColor: theme.colors.background, borderColor: theme.colors.border },
            ]}
          >
            <Text
              style={[
                styles.explainTitle,
                { color: theme.colors.text, fontFamily: theme.fonts.bold },
              ]}
            >
              {t.backup.importFromBackup}
            </Text>
            <Text
              style={[
                styles.explainBody,
                {
                  color: theme.colors.textSecondary,
                  fontFamily: theme.fonts.regular,
                  marginBottom: 16,
                },
              ]}
            >
              {importPasswordOptional ? t.backup.importPasswordOptional : t.backup.importPassword}
            </Text>
            <TextInput
              style={[
                styles.input,
                {
                  color: theme.colors.text,
                  borderColor: theme.colors.border,
                  borderWidth: theme.borderWidth || 1,
                  backgroundColor: theme.colors.surface,
                  fontFamily: theme.fonts.regular,
                },
              ]}
              placeholder={t.home.password}
              placeholderTextColor={theme.colors.textSecondary}
              value={importPassword}
              onChangeText={setImportPassword}
              secureTextEntry
              autoFocus
              onSubmitEditing={handleImportPasswordSubmit}
            />
            <View style={styles.footer}>
              <Pressable
                onPress={() => {
                  setImportNeedsPassword(false);
                  setPendingCloudRemote(null);
                  resetImportState();
                }}
                style={[styles.button, { backgroundColor: theme.colors.highlight }]}
              >
                <Text
                  style={[
                    styles.buttonText,
                    { color: theme.colors.text, fontFamily: theme.fonts.regular },
                  ]}
                >
                  {t.common.cancel}
                </Text>
              </Pressable>
              {importPasswordOptional && (
                <Pressable
                  onPress={handleImportPasswordSkip}
                  style={[styles.button, { backgroundColor: theme.colors.highlight }]}
                >
                  <Text
                    style={[
                      styles.buttonText,
                      { color: theme.colors.text, fontFamily: theme.fonts.regular },
                    ]}
                  >
                    {t.common.skip}
                  </Text>
                </Pressable>
              )}
              <Pressable
                onPress={handleImportPasswordSubmit}
                disabled={!importPassword}
                style={[
                  styles.button,
                  {
                    backgroundColor: importPassword ? theme.colors.primary : theme.colors.highlight,
                    opacity: importPassword ? 1 : 0.5,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.buttonText,
                    {
                      color: importPassword ? theme.colors.foreground : theme.colors.textSecondary,
                      fontFamily: theme.fonts.bold,
                    },
                  ]}
                >
                  {t.common.confirm}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      )}

      {/* Import rename prompt */}
      {importRenameNeeded && (
        <View style={styles.explainOverlay}>
          <View
            style={[
              styles.explainContent,
              { backgroundColor: theme.colors.background, borderColor: theme.colors.border },
            ]}
          >
            <Text
              style={[
                styles.explainTitle,
                { color: theme.colors.text, fontFamily: theme.fonts.bold },
              ]}
            >
              {t.backup.importRename}
            </Text>
            <Text
              style={[
                styles.explainBody,
                {
                  color: theme.colors.textSecondary,
                  fontFamily: theme.fonts.regular,
                  marginBottom: 16,
                },
              ]}
            >
              {t.backup.importConflict}
            </Text>
            <TextInput
              style={[
                styles.input,
                {
                  color: theme.colors.text,
                  borderColor: theme.colors.border,
                  borderWidth: theme.borderWidth || 1,
                  backgroundColor: theme.colors.surface,
                  fontFamily: theme.fonts.regular,
                },
              ]}
              value={importNewTitle}
              onChangeText={setImportNewTitle}
              autoFocus
              onSubmitEditing={handleImportRenameSubmit}
            />
            <View style={styles.footer}>
              <Pressable
                onPress={() => {
                  setImportRenameNeeded(false);
                  resetImportState();
                }}
                style={[styles.button, { backgroundColor: theme.colors.highlight }]}
              >
                <Text
                  style={[
                    styles.buttonText,
                    { color: theme.colors.text, fontFamily: theme.fonts.regular },
                  ]}
                >
                  {t.common.cancel}
                </Text>
              </Pressable>
              <Pressable
                onPress={handleImportRenameSubmit}
                disabled={!importNewTitle.trim()}
                style={[
                  styles.button,
                  {
                    backgroundColor: importNewTitle.trim()
                      ? theme.colors.primary
                      : theme.colors.highlight,
                    opacity: importNewTitle.trim() ? 1 : 0.5,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.buttonText,
                    {
                      color: importNewTitle.trim()
                        ? theme.colors.foreground
                        : theme.colors.textSecondary,
                      fontFamily: theme.fonts.bold,
                    },
                  ]}
                >
                  {t.common.confirm}
                </Text>
              </Pressable>
            </View>
          </View>
        </View>
      )}
    </>
  );
}
