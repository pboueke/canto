interface Coordinates {
  latitude: number;
  longitude: number;
}

/** A maps link the current platform can open: Apple Maps, Android `geo:`, or Google Maps. */
export function mapsUrl({ latitude, longitude }: Coordinates, os: string): string {
  const coords = `${latitude},${longitude}`;
  if (os === 'ios') return `https://maps.apple.com/?ll=${coords}&q=${coords}`;
  if (os === 'android') return `geo:${coords}?q=${coords}`;
  return `https://www.google.com/maps?q=${coords}`;
}
