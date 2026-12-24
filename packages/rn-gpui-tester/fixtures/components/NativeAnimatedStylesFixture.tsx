import React, { useRef, useState } from 'react';
import { Animated, Text, View } from 'react-native';

/** Styles the native driver animates, each from one end to the other. */
export default function NativeAnimatedStylesFixture() {
  const value = useRef(new Animated.Value(0)).current;
  const [finished, setFinished] = useState(false);
  return (
    <View style={{ flex: 1, padding: 16, backgroundColor: '#ffffff' }}>
      <Text
        testID="animate"
        onPress={() =>
          Animated.timing(value, {
            toValue: 1,
            duration: 3000,
            useNativeDriver: true,
          }).start(() => setFinished(true))
        }
      >
        animate
      </Text>
      <Text testID="animate-finished">{String(finished)}</Text>
      <Animated.View
        testID="animate-radius"
        style={{
          width: 80,
          height: 80,
          backgroundColor: '#0000ff',
          borderRadius: value.interpolate({
            inputRange: [0, 1],
            outputRange: [0, 40],
          }),
        }}
      />
      <Animated.View
        testID="animate-border"
        style={{
          width: 80,
          height: 80,
          borderWidth: 10,
          borderColor: value.interpolate({
            inputRange: [0, 1],
            outputRange: ['#0000ff', '#ff0000'],
          }),
        }}
      />
    </View>
  );
}
