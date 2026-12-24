import React, { useState } from 'react';
import { Image, Text, View, type ImageSourcePropType } from 'react-native';

/** Served by the spec. */
const BASE = 'http://127.0.0.1:43183';
const PAGE = 10;

const file = (name: string) => ({ uri: `${BASE}/${name}` });
const SOURCES: Record<string, ImageSourcePropType> = {
  once: file('once.png'),
  flaky: file('flaky.png'),
  private: { ...file('private.png'), headers: { Authorization: 'token é' } },
  kept: file('kept.png'),
  checked: file('checked.png'),
  unstored: file('unstored.png'),
  densities: [
    { ...file('at-1x.png'), width: 40, height: 40, scale: 1 },
    { ...file('at-2x.png'), width: 40, height: 40, scale: 2 },
  ],
};

/** Shows one image, or pages of them, and mounts and unmounts them. */
export default function ImageCacheFixture() {
  const [shown, setShown] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const [page, setPage] = useState(-1);
  const show = (name: string | null) => {
    setStatus('');
    setShown(name);
  };
  return (
    <View style={{ flex: 1, padding: 16 }}>
      {Object.keys(SOURCES).map(name => (
        <Text
          key={name}
          testID={`image-show-${name}`}
          onPress={() => show(name)}
        >
          {name}
        </Text>
      ))}
      <Text testID="image-hide" onPress={() => show(null)}>
        hide
      </Text>
      <Text testID="image-next-page" onPress={() => setPage(page + 1)}>
        next page
      </Text>
      <Text testID="image-status">{status}</Text>
      {shown && (
        <Image
          key={shown}
          testID="image"
          source={SOURCES[shown]}
          style={{ width: 40, height: 40 }}
          onLoad={() => setStatus('loaded')}
          onError={() => setStatus('failed')}
        />
      )}
      <View style={{ flexDirection: 'row' }}>
        {page >= 0 &&
          Array.from({ length: PAGE }, (_, index) => (
            <Image
              key={`${page}-${index}`}
              source={{ uri: `${BASE}/page/${page * PAGE + index}.png` }}
              style={{ width: 40, height: 40 }}
            />
          ))}
      </View>
    </View>
  );
}
