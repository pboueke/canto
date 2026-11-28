import Constants from 'expo-constants';

/** The running app's version (app.json `expo.version`), recorded in backups. */
export function getAppVersion(): string {
  return Constants.expoConfig?.version ?? 'unknown';
}
