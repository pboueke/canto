import * as Location from 'expo-location';
import type { GeoLocation } from 'canto-data';

/** Page creation never waits longer than this for a GPS fix. */
export const AUTO_LOCATION_TIMEOUT_MS = 5_000;

/**
 * Current position for a journal with `autoLocation` on. Permission is
 * requested (a no-op once granted); a denial, an error, or no fix within the
 * timeout yields `undefined` so the page is simply created without one.
 */
export async function getAutoLocation(): Promise<GeoLocation | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), AUTO_LOCATION_TIMEOUT_MS);
  });
  const lookup = (async (): Promise<GeoLocation | undefined> => {
    try {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status !== 'granted') return undefined;
      const position = await Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.Balanced,
      });
      return {
        latitude: position.coords.latitude,
        longitude: position.coords.longitude,
        altitude: position.coords.altitude ?? undefined,
        accuracy: position.coords.accuracy ?? undefined,
      };
    } catch {
      return undefined;
    }
  })();
  try {
    return await Promise.race([lookup, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
