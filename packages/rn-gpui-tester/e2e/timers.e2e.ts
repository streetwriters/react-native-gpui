import path from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { launchApp, type DesktopApp } from '@react-native-gpui/testing';

let app: DesktopApp;

beforeAll(async () => {
  app = await launchApp({
    bundle: path.resolve(
      'packages/rn-gpui-tester/desktop/build/test-e2e.bundle',
    ),
    env: {
      RN_GPUI_MODULE: 'RNGPUITester--timers',
      RN_GPUI_DEV_PORT: '1',
      RN_GPUI_TEST_FAKE_NATIVE_UI: '1',
    },
    disableAnimations: true,
    offscreen: true,
  });
});

afterAll(() => app?.close());

async function pace(name: string) {
  await app.getByTestId(`timers-run-${name}`).click();
  return vi.waitFor(
    async () => {
      const text = await app.getByTestId(`timers-${name}`).textContent();
      expect(text).not.toBe('');
      return Number(text);
    },
    { timeout: 5000 },
  );
}

test('timeouts take their own time, and frames come at the pace of a display', async () => {
  const zero = await pace('zero');
  const five = await pace('five');
  const frame = await pace('frame');
  console.log(`timers: 0 ms ${zero}, 5 ms ${five}, a frame ${frame}`);
  // A timeout that waited for a frame would take as long as one, however slow
  // the machine draws them.
  expect(zero).toBeLessThan(frame * 0.6);
  expect(five).toBeGreaterThanOrEqual(4.5);
  expect(five).toBeLessThan(frame * 0.75);
  expect(frame).toBeGreaterThan(14);
});
