import React, { useState } from 'react';
import {
  Image,
  Text,
  TextInput,
  View,
  type LayoutChangeEvent,
} from 'react-native';

const PIXEL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const KINDS = ['View', 'Text', 'Image', 'TextInput'];

/** Counts the `onLayout` events of each kind of view, with the last width. */
export default function LayoutEventsFixture() {
  const [width, setWidth] = useState(100);
  const [events, setEvents] = useState<Record<string, string>>({});
  const report = (name: string) => (event: LayoutChangeEvent) => {
    const { layout } = event.nativeEvent;
    setEvents(previous => {
      const count = Number(previous[name]?.split(' ')[0] ?? 0) + 1;
      return { ...previous, [name]: `${count} ${layout.width}` };
    });
  };
  const style = { width, height: 20 };
  return (
    <View style={{ flex: 1, padding: 16 }}>
      <View style={style} onLayout={report('View')} />
      <Text style={style} onLayout={report('Text')}>
        text
      </Text>
      <Image style={style} source={{ uri: PIXEL }} onLayout={report('Image')} />
      <TextInput style={style} onLayout={report('TextInput')} />
      <Text testID="layout-widen" onPress={() => setWidth(150)}>
        widen
      </Text>
      {KINDS.map(name => (
        <Text key={name} testID={`layout-${name}`}>
          {events[name] ?? ''}
        </Text>
      ))}
    </View>
  );
}
