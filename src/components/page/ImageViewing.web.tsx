import { useEffect, useState } from 'react';
import { Modal, Image, Pressable, StyleSheet, View, Text } from 'react-native';
import { webModalContent } from '@/styles/web';
import { PrivacyShield } from '@/components/common/PrivacyShield';
import { useI18n } from '@/hooks/useI18n';

interface ImageSource {
  uri: string;
}

interface Props {
  images: ImageSource[];
  imageIndex: number;
  visible: boolean;
  onRequestClose: () => void;
}

interface KeyboardTarget {
  addEventListener?: (type: 'keydown', listener: (event: { key: string }) => void) => void;
  removeEventListener?: (type: 'keydown', listener: (event: { key: string }) => void) => void;
}

export default function ImageViewing({ images, imageIndex, visible, onRequestClose }: Props) {
  const { t } = useI18n();
  const [index, setIndex] = useState(imageIndex);
  const count = images.length;

  useEffect(() => {
    setIndex(imageIndex);
  }, [imageIndex, visible]);

  // Keyboard parity with the native swipe viewer: arrows move, Escape closes.
  useEffect(() => {
    if (!visible || count === 0) return;
    const target = globalThis as unknown as KeyboardTarget;
    const onKey = (event: { key: string }) => {
      if (event.key === 'ArrowRight') setIndex((i) => Math.min(count - 1, i + 1));
      else if (event.key === 'ArrowLeft') setIndex((i) => Math.max(0, i - 1));
      else if (event.key === 'Escape') onRequestClose();
    };
    target.addEventListener?.('keydown', onKey);
    return () => target.removeEventListener?.('keydown', onKey);
  }, [visible, count, onRequestClose]);

  if (!visible || count === 0) return null;
  const current = Math.min(Math.max(0, index), count - 1);
  const src = images[current];

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onRequestClose}>
      <Pressable style={styles.backdrop} onPress={onRequestClose}>
        <View style={[styles.container, webModalContent]}>
          <Pressable
            style={styles.close}
            onPress={onRequestClose}
            accessibilityRole="button"
            accessibilityLabel={t.common.close}
          >
            <Text style={styles.closeText}>✕</Text>
          </Pressable>
          {/* A click on the picture itself must not reach the backdrop. */}
          <Pressable
            testID="image-viewing-image"
            style={styles.imageWrap}
            onPress={(event) => event?.stopPropagation?.()}
            accessibilityLabel={t.a11y.imageNofM
              .replace('{n}', String(current + 1))
              .replace('{m}', String(count))}
          >
            <Image source={{ uri: src.uri }} style={styles.image} resizeMode="contain" />
          </Pressable>
          {current > 0 && (
            <Pressable
              style={[styles.nav, styles.navLeft]}
              onPress={(event) => {
                event?.stopPropagation?.();
                setIndex(current - 1);
              }}
              accessibilityRole="button"
              accessibilityLabel={t.a11y.previousImage}
            >
              <Text style={styles.closeText}>‹</Text>
            </Pressable>
          )}
          {current < count - 1 && (
            <Pressable
              style={[styles.nav, styles.navRight]}
              onPress={(event) => {
                event?.stopPropagation?.();
                setIndex(current + 1);
              }}
              accessibilityRole="button"
              accessibilityLabel={t.a11y.nextImage}
            >
              <Text style={styles.closeText}>›</Text>
            </Pressable>
          )}
        </View>
      </Pressable>
      <PrivacyShield />
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.9)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  container: {
    width: '90%',
    height: '90%',
    position: 'relative',
  },
  imageWrap: {
    width: '100%',
    height: '100%',
  },
  image: {
    width: '100%',
    height: '100%',
  },
  close: {
    position: 'absolute',
    top: 8,
    right: 8,
    zIndex: 1,
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: 'rgba(0,0,0,0.5)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  nav: {
    position: 'absolute',
    top: '50%',
    zIndex: 1,
    width: 44,
    height: 44,
    marginTop: -22,
    borderRadius: 22,
    backgroundColor: 'rgba(0,0,0,0.5)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  navLeft: {
    left: 8,
  },
  navRight: {
    right: 8,
  },
  closeText: {
    color: '#fff',
    fontSize: 18,
  },
});
