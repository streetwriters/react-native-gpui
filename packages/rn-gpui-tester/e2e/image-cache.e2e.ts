import http from 'node:http';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, expect, test } from 'vitest';
import {
  launchApp,
  expect as desktopExpect,
  type DesktopApp,
} from '@react-native-gpui/testing';

let app: DesktopApp;
const requests = new Map<string, number>();

function picture(side: number) {
  const png = new PNG({ width: side, height: side });
  png.data.fill(200);
  return PNG.sync.write(png);
}
const small = picture(40);

const server = http.createServer((request, response) => {
  const name = request.url!;
  const count = (requests.get(name) ?? 0) + 1;
  requests.set(name, count);
  // Long enough for a second request to be made meanwhile.
  setTimeout(() => {
    if (name === '/flaky.png' && !recovered) {
      response.writeHead(503).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'image/png' }).end(small);
  }, 100);
});
let recovered = false;

beforeAll(async () => {
  await new Promise<void>(resolve =>
    server.listen(43183, '127.0.0.1', resolve),
  );
  app = await launchApp({
    bundle: path.resolve(
      'packages/rn-gpui-tester/desktop/build/test-e2e.bundle',
    ),
    env: {
      RN_GPUI_MODULE: 'RNGPUITester--image-cache',
      RN_GPUI_DEV_PORT: '1',
      RN_GPUI_TEST_FAKE_NATIVE_UI: '1',
    },
    disableAnimations: true,
    offscreen: true,
  });
  await app.setWindowSize(1024, 768);
});

afterAll(async () => {
  await app?.close();
  server.close();
});

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('an image is downloaded once', async () => {
  await app.getByTestId('image-show-once').click();
  await desktopExpect(app.getByTestId('image-status')).toHaveText('loaded');
  await app.waitForIdle();
  await pause(500);
  expect(requests.get('/once.png')).toBe(1);
});

test('an image that failed is tried again when it is next shown', async () => {
  app.allowErrors(/gpui::asset_cache/);
  await app.getByTestId('image-show-flaky').click();
  await desktopExpect(app.getByTestId('image-status')).toHaveText('failed');
  await app.getByTestId('image-hide').click();
  recovered = true;
  // Images without a view are looked at a second after the last one goes.
  await pause(1500);
  await app.getByTestId('image-show-flaky').click();
  await desktopExpect(app.getByTestId('image-status')).toHaveText('loaded');
  const shot = PNG.sync.read(await app.screenshot());
  const [image] = await app.query('testID', 'image', true);
  const scale = shot.width / 1024;
  const at =
    (Math.round((image.frame.y + 20) * scale) * shot.width +
      Math.round((image.frame.x + 20) * scale)) *
    4;
  expect(shot.data[at]).toBeLessThan(230);
});
