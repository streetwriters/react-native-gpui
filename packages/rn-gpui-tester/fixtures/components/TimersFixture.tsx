import React, { useState } from 'react';
import { Text, View } from 'react-native';

const ROUNDS = 30;

/** How long `ROUNDS` calls take when each starts the next, in ms per call. */
async function pace(wait: (done: () => void) => unknown) {
  const start = performance.now();
  for (let round = 0; round < ROUNDS; round += 1)
    await new Promise<void>(resolve => {
      wait(resolve);
    });
  return (performance.now() - start) / ROUNDS;
}

const WAITS: Record<string, (done: () => void) => unknown> = {
  zero: done => setTimeout(done, 0),
  five: done => setTimeout(done, 5),
  frame: done => requestAnimationFrame(done),
};

export default function TimersFixture() {
  const [paces, setPaces] = useState<Record<string, number>>({});
  return (
    <View style={{ flex: 1, padding: 16, gap: 8 }}>
      {Object.keys(WAITS).map(name => (
        <View key={name}>
          <Text
            testID={`timers-run-${name}`}
            onPress={() =>
              pace(WAITS[name]).then(result =>
                setPaces(previous => ({ ...previous, [name]: result })),
              )
            }
          >
            {name}
          </Text>
          <Text testID={`timers-${name}`}>{paces[name] ?? ''}</Text>
        </View>
      ))}
    </View>
  );
}
