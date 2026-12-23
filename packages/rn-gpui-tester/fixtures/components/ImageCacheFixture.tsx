import React, { useState } from 'react';
import { Image, Text, View } from 'react-native';

/** Served by the spec. */
const BASE = 'http://127.0.0.1:43183';
const PAGE = 10;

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
      <Text testID="image-show-once" onPress={() => show('once.png')}>
        once
      </Text>
      <Text testID="image-show-flaky" onPress={() => show('flaky.png')}>
        flaky
      </Text>
      <Text testID="image-hide" onPress={() => show(null)}>
        hide
      </Text>
      <Text testID="image-next-page" onPress={() => setPage(page + 1)}>
        next page
      </Text>
      <Text testID="image-status">{status}</Text>
      {shown && (
        <Image
          testID="image"
          source={{ uri: `${BASE}/${shown}` }}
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
