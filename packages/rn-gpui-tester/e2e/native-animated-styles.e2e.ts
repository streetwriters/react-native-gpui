import path from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import {
  launchApp,
  expect as desktopExpect,
  type DesktopApp,
} from '@react-native-gpui/testing';

let app: DesktopApp;

beforeAll(async () => {
  app = await launchApp({
    bundle: path.resolve(
      'packages/rn-gpui-tester/desktop/build/test-e2e.bundle',
    ),
    env: {
      RN_GPUI_MODULE: 'RNGPUITester--native-animated-styles',
      RN_GPUI_DEV_PORT: '1',
      RN_GPUI_TEST_FAKE_NATIVE_UI: '1',
    },
    disableAnimations: false,
    offscreen: true,
  });
  await app.setWindowSize(1024, 768);
});

afterAll(() => app?.close());

/** The colour at a point of a view, in points from its top left corner. */
async function colors() {
  const shot = PNG.sync.read(await app.screenshot());
  const scale = shot.width / 1024;
  const at = async (testID: string, x: number, y: number) => {
    const [view] = await app.query('testID', testID, true);
    const column = Math.round((view.frame.x + x) * scale);
    const row = Math.round((view.frame.y + y) * scale);
    const index = (row * shot.width + column) * 4;
    return [...shot.data.subarray(index, index + 3)];
  };
  return {
    corner: await at('animate-radius', 3, 3),
    border: await at('animate-border', 5, 40),
  };
}

test('the native driver animates radii and border colours', async () => {
  const blue = [0, 0, 255];
  expect(await colors()).toEqual({ corner: blue, border: blue });
  app.setIdleOptions({ ignore: ['animations', 'frames', 'mount', 'timers'] });
  await app.getByTestId('animate').click();
  // React commits the last values itself, so look while it runs.
  await vi.waitFor(
    async () => {
      const now = await colors();
      expect(now.corner).toEqual([255, 255, 255]);
      expect(now.border[0]).toBeGreaterThan(60);
      expect(now.border[2]).toBeGreaterThan(20);
    },
    { timeout: 2800, interval: 50 },
  );
  await desktopExpect(app.getByTestId('animate-finished')).toHaveText('false');
});
