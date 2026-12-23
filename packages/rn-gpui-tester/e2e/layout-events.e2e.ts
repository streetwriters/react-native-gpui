import path from 'node:path';
import { afterAll, beforeAll, test } from 'vitest';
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
      RN_GPUI_MODULE: 'RNGPUITester--layout-events',
      RN_GPUI_DEV_PORT: '1',
      RN_GPUI_TEST_FAKE_NATIVE_UI: '1',
    },
    disableAnimations: true,
    offscreen: true,
  });
  await app.setWindowSize(1024, 768);
});

afterAll(() => app?.close());

const KINDS = ['View', 'Text', 'Image', 'TextInput'];

test.each(KINDS)('%s reports its layout once when it mounts', async name => {
  await desktopExpect(app.getByTestId(`layout-${name}`)).toHaveText('1 100');
});

test('a new size is reported once', async () => {
  await app.getByTestId('layout-widen').click();
  for (const name of KINDS)
    await desktopExpect(app.getByTestId(`layout-${name}`)).toHaveText('2 150');
});
