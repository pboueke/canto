import { Pressable, Switch, Text, TextInput, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { IconPicker } from '@/components/common/IconPicker';
import { KdfIterationPicker } from '@/components/common/KdfIterationPicker';
import { PasswordStrengthMeter } from '@/components/common/PasswordStrengthMeter';
import { type ThemeName, themes, THEME_DISPLAY_NAMES } from '@/styles/themes';
import { useI18n } from '@/hooks/useI18n';
import { useTheme } from '@/hooks/useTheme';
import { newJournalStyles as styles } from './styles';

export interface CreateJournalFormProps {
  title: string;
  setTitle: (title: string) => void;
  icon: string;
  setIcon: (icon: string) => void;
  themeOverride: string | undefined;
  setShowThemePicker: (visible: boolean) => void;
  password: string;
  setPassword: (password: string) => void;
  confirmPassword: string;
  setConfirmPassword: (password: string) => void;
  passwordsMatch: boolean;
  kdfIterations: number;
  setKdfIterations: (iterations: number) => void;
  biometric: boolean;
  setBiometric: (enabled: boolean) => void;
  biometricSupported: boolean;
  setShowPasswordExplain: (visible: boolean) => void;
  error: string | null;
}

/** The new-journal fields: name, icon, theme, password, and biometrics. */
export function CreateJournalForm({
  title,
  setTitle,
  icon,
  setIcon,
  themeOverride,
  setShowThemePicker,
  password,
  setPassword,
  confirmPassword,
  setConfirmPassword,
  passwordsMatch,
  kdfIterations,
  setKdfIterations,
  biometric,
  setBiometric,
  biometricSupported,
  setShowPasswordExplain,
  error,
}: CreateJournalFormProps) {
  const { theme } = useTheme();
  const { t } = useI18n();
  return (
    <>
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
        placeholder={t.home.journalName}
        placeholderTextColor={theme.colors.textSecondary}
        value={title}
        onChangeText={setTitle}
        autoFocus
      />

      {/* Icon picker */}
      <Text
        style={[
          styles.sectionLabel,
          { color: theme.colors.textSecondary, fontFamily: theme.fonts.bold },
        ]}
      >
        {t.home.selectIcon}
      </Text>
      <View
        style={[
          styles.card,
          { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
        ]}
      >
        <IconPicker selected={icon} onSelect={setIcon} />
      </View>

      {/* Theme */}
      <Text
        style={[
          styles.sectionLabel,
          { color: theme.colors.textSecondary, fontFamily: theme.fonts.bold },
        ]}
      >
        {t.journalSettings.themeOverride}
      </Text>
      <Pressable
        style={[
          styles.themeRow,
          { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
        ]}
        onPress={() => setShowThemePicker(true)}
      >
        <Text
          style={[styles.themeLabel, { color: theme.colors.text, fontFamily: theme.fonts.regular }]}
        >
          {themeOverride && themeOverride in themes
            ? (THEME_DISPLAY_NAMES[themeOverride as ThemeName] ?? themeOverride)
            : t.journalSettings.useGlobalTheme}
        </Text>
        <Feather name="chevron-right" size={18} color={theme.colors.textSecondary} />
      </Pressable>

      {/* Password */}
      <View style={styles.passwordLabelRow}>
        <Text
          style={[
            styles.sectionLabel,
            {
              color: theme.colors.textSecondary,
              fontFamily: theme.fonts.bold,
              margin: 0,
            },
          ]}
        >
          {t.home.passwordOptional}
        </Text>
        <Pressable
          style={[styles.helpButton, { backgroundColor: theme.colors.primary }]}
          onPress={() => setShowPasswordExplain(true)}
          hitSlop={8}
        >
          <Feather name="help-circle" size={14} color={theme.colors.foreground} />
        </Pressable>
      </View>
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
        value={password}
        onChangeText={setPassword}
        secureTextEntry
      />

      <PasswordStrengthMeter password={password} />

      {password.length > 0 && (
        <>
          <TextInput
            style={[
              styles.input,
              {
                color: theme.colors.text,
                borderColor: !passwordsMatch ? theme.colors.error : theme.colors.border,
                borderWidth: theme.borderWidth || 1,
                backgroundColor: theme.colors.surface,
                fontFamily: theme.fonts.regular,
              },
            ]}
            placeholder={t.home.confirmPassword}
            placeholderTextColor={theme.colors.textSecondary}
            value={confirmPassword}
            onChangeText={setConfirmPassword}
            secureTextEntry
          />
          {!passwordsMatch && confirmPassword.length > 0 && (
            <Text style={[styles.errorText, { color: theme.colors.error }]}>
              {t.home.passwordMismatch}
            </Text>
          )}
        </>
      )}

      {password.length > 0 && (
        <KdfIterationPicker value={kdfIterations} onChange={setKdfIterations} />
      )}

      {password.length > 0 && (
        <View style={styles.warningRow}>
          <Feather name="alert-triangle" size={14} color={theme.colors.error} />
          <Text
            style={[
              styles.warningText,
              { color: theme.colors.error, fontFamily: theme.fonts.regular },
            ]}
          >
            {t.home.passwordWarning}
          </Text>
        </View>
      )}

      {biometricSupported && (
        <View style={styles.biometricRow}>
          <Feather name="smartphone" size={16} color={theme.colors.text} />
          <Text
            style={[
              styles.biometricLabel,
              { color: theme.colors.text, fontFamily: theme.fonts.regular },
            ]}
          >
            {t.home.biometricLock}
          </Text>
          <Switch
            accessibilityLabel={t.home.biometricLock}
            value={biometric}
            onValueChange={setBiometric}
            trackColor={{ false: theme.colors.border, true: theme.colors.primary }}
          />
        </View>
      )}

      {error ? (
        <View style={[styles.errorBox, { borderColor: theme.colors.error }]}>
          <Feather name="alert-circle" size={14} color={theme.colors.error} />
          <Text
            style={[
              styles.errorBoxText,
              { color: theme.colors.text, fontFamily: theme.fonts.regular },
            ]}
          >
            {error}
          </Text>
        </View>
      ) : null}
    </>
  );
}
