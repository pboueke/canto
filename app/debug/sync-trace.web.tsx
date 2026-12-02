import { useCallback, useEffect, useState } from 'react';
import { Button, ScrollView, StyleSheet, Text } from 'react-native';
import { router } from 'expo-router';
import {
  clearSyncDebugTrace,
  isSyncDebugTraceEnabled,
  readSyncDebugTrace,
  setSyncDebugTraceEnabled,
} from '@/lib/sync/debug-trace';

function formatTrace(): string {
  return JSON.stringify(readSyncDebugTrace(), null, 2);
}

export default function SyncTracePage() {
  const [enabled, setEnabled] = useState(false);
  const [trace, setTrace] = useState('null');
  const [copyError, setCopyError] = useState<string | null>(null);

  const refresh = useCallback(() => {
    if (!__DEV__) return;
    setEnabled(isSyncDebugTraceEnabled());
    setTrace(formatTrace());
  }, []);

  useEffect(() => {
    if (!__DEV__) {
      router.replace('/');
      return;
    }
    refresh();
  }, [refresh]);

  if (!__DEV__) return null;

  const start = () => {
    setSyncDebugTraceEnabled(true);
    clearSyncDebugTrace();
    refresh();
  };

  const stop = () => {
    setSyncDebugTraceEnabled(false);
    refresh();
  };

  const copy = async () => {
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(trace);
    } catch (err) {
      setCopyError(err instanceof Error ? err.message : 'Failed to copy trace');
    }
  };

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text style={styles.title}>Temporary sync trace</Text>
      <Text style={styles.copy}>
        Captures timings, JavaScript heap samples, supported total browser-agent memory, Drive
        request method/path/status, and body sizes. It never records journal content, attachment
        names, payloads, tokens, headers, or query strings.
      </Text>
      <Button
        title={enabled ? 'Tracing enabled' : 'Start collecting trace'}
        onPress={start}
        disabled={enabled}
      />
      <Button title="Stop collecting trace" onPress={stop} disabled={!enabled} />
      <Button title="Refresh trace" onPress={refresh} />
      <Button title="Copy trace" onPress={copy} />
      {copyError && <Text style={styles.error}>{copyError}</Text>}
      <Text selectable style={styles.output}>
        {trace}
      </Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { gap: 16, padding: 24 },
  title: { fontSize: 22, fontWeight: '700' },
  copy: { lineHeight: 22 },
  error: { color: '#c00', fontSize: 13 },
  output: { fontFamily: 'monospace', fontSize: 12 },
});
