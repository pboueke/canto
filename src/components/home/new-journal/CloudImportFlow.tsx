import { Pressable, ScrollView, Text, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import type { RemoteJournalMeta } from '@/lib/sync';
import { useI18n } from '@/hooks/useI18n';
import { useTheme } from '@/hooks/useTheme';
import { newJournalStyles as styles } from './styles';

export interface CloudImportFlowProps {
  showCloudImport: boolean;
  setShowCloudImport: (visible: boolean) => void;
  cloudJournals: RemoteJournalMeta[];
  cloudLocalIds: Set<string>;
  handleCloudJournalSelect: (remote: RemoteJournalMeta) => void;
}

/** The Google Drive journal picker; journals already on this device are disabled. */
export function CloudImportFlow({
  showCloudImport,
  setShowCloudImport,
  cloudJournals,
  cloudLocalIds,
  handleCloudJournalSelect,
}: CloudImportFlowProps) {
  const { theme } = useTheme();
  const { t } = useI18n();
  return (
    <>
      {/* Cloud import picker */}
      {showCloudImport && (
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
              {t.sync.importFromCloud}
            </Text>
            {cloudJournals.length === 0 ? (
              <Text
                style={[
                  styles.explainBody,
                  { color: theme.colors.textSecondary, fontFamily: theme.fonts.regular },
                ]}
              >
                {t.sync.noCloudJournals}
              </Text>
            ) : (
              <ScrollView style={styles.explainScroll}>
                {cloudJournals.map((rj) => {
                  const isLocal = cloudLocalIds.has(rj.id);
                  return (
                    <Pressable
                      key={rj.id}
                      onPress={() => !isLocal && handleCloudJournalSelect(rj)}
                      disabled={isLocal}
                      style={[
                        styles.importButton,
                        {
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface,
                          opacity: isLocal ? 0.5 : 1,
                          paddingHorizontal: 14,
                          justifyContent: 'flex-start',
                        },
                      ]}
                    >
                      <Feather
                        name={isLocal ? 'check-circle' : 'book'}
                        size={16}
                        color={isLocal ? theme.colors.textSecondary : theme.colors.text}
                      />
                      <Text
                        style={[
                          styles.importText,
                          {
                            color: isLocal ? theme.colors.textSecondary : theme.colors.text,
                            fontFamily: theme.fonts.regular,
                            flex: 1,
                          },
                        ]}
                      >
                        {rj.title}
                      </Text>
                      {isLocal && (
                        <Text
                          style={{
                            color: theme.colors.textSecondary,
                            fontFamily: theme.fonts.regular,
                            fontSize: 12,
                          }}
                        >
                          {t.sync.journalAlreadyLocal}
                        </Text>
                      )}
                    </Pressable>
                  );
                })}
              </ScrollView>
            )}
            <Pressable
              style={[styles.explainCloseBtn, { backgroundColor: theme.colors.highlight }]}
              onPress={() => setShowCloudImport(false)}
            >
              <Text
                style={[
                  styles.explainCloseBtnText,
                  { color: theme.colors.text, fontFamily: theme.fonts.regular },
                ]}
              >
                {t.common.close}
              </Text>
            </Pressable>
          </View>
        </View>
      )}
    </>
  );
}
