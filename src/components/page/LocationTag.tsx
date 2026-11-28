import { Linking, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { notify } from '@/lib/dialogs';
import { Feather } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import { useTheme } from '@/hooks/useTheme';
import { getContrastText } from '@/styles/themes';
import { mapsUrl } from '@/lib/maps';
import { useI18n } from '@/hooks/useI18n';
import type { GeoLocation } from 'canto-data';

interface LocationTagProps {
  location: GeoLocation;
  editable: boolean;
  onRemove?: () => void;
}

export function LocationTag({ location, editable, onRemove }: LocationTagProps) {
  const { theme } = useTheme();
  const { t } = useI18n();

  const coordText = `${location.latitude.toFixed(4)}, ${location.longitude.toFixed(4)}`;

  const handlePress = () => {
    Linking.openURL(mapsUrl(location, Platform.OS)).catch(() => {
      notify(t.common.error, t.page.locationError);
    });
  };

  const handleLongPress = async () => {
    await Clipboard.setStringAsync(`${location.latitude},${location.longitude}`);
    notify(t.page.locationCopied);
  };

  return (
    <View style={styles.container}>
      <Pressable
        onPress={handlePress}
        onLongPress={handleLongPress}
        accessibilityRole="button"
        accessibilityLabel={t.a11y.openLocation}
        style={[
          styles.tag,
          {
            backgroundColor: theme.colors.location.background,
            borderColor: theme.colors.border,
            borderWidth: theme.borderWidth,
          },
        ]}
      >
        <Feather name="map-pin" size={14} color={theme.colors.location.text} />
        <Text
          style={[
            styles.text,
            { color: theme.colors.location.text, fontFamily: theme.fonts.regular },
          ]}
        >
          {coordText}
        </Text>
        <Feather name="external-link" size={12} color={theme.colors.location.text} />
        {editable && (
          <Pressable
            onPress={onRemove}
            accessibilityRole="button"
            accessibilityLabel={t.a11y.removeLocation}
            style={[styles.removeButton, { backgroundColor: theme.colors.deleteAction }]}
          >
            <Feather name="x" size={10} color={getContrastText(theme.colors.deleteAction)} />
          </Pressable>
        )}
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    alignItems: 'center',
    marginTop: 10,
  },
  tag: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderRadius: 20,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  text: {
    fontSize: 13,
  },
  removeButton: {
    width: 18,
    height: 18,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: 2,
  },
});
