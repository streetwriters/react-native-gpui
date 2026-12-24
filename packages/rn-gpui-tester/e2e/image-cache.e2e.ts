import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import {
  launchApp,
  expect as desktopExpect,
  type DesktopApp,
} from '@react-native-gpui/testing';

let app: DesktopApp;
const requests = new Map<string, number>();

function picture(side: number) {
  const png = new PNG({ width: side, height: side });
  for (let at = 0; at < png.data.length; at++) {
    png.data[at] = at % 4 === 3 ? 255 : 200;
  }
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
    if (
      name === '/private.png' &&
      Buffer.from(request.headers.authorization ?? '', 'latin1').toString() !==
        'token é'
    ) {
      response.writeHead(401).end();
      return;
    }
    if (request.headers['if-none-match'] === '"one"') {
      response.writeHead(304).end();
      return;
    }
    const rules: Record<string, http.OutgoingHttpHeaders> = {
      '/kept.png': { 'cache-control': 'max-age=3600' },
      '/checked.png': { etag: '"one"' },
      '/unstored.png': { 'cache-control': 'no-store', etag: '"one"' },
    };
    response
      .writeHead(200, { 'content-type': 'image/png', ...rules[name] })
      .end(small);
  }, 100);
});
let recovered = false;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn-gpui-image-cache-'));

async function launch() {
  const launched = await launchApp({
    bundle: path.resolve(
      'packages/rn-gpui-tester/desktop/build/test-e2e.bundle',
    ),
    env: {
      RN_GPUI_MODULE: 'RNGPUITester--image-cache',
      RN_GPUI_DEV_PORT: '1',
      RN_GPUI_TEST_FAKE_NATIVE_UI: '1',
      RN_GPUI_APP_DATA_DIR: dataDir,
    },
    disableAnimations: true,
    offscreen: true,
  });
  await launched.setWindowSize(1024, 768);
  return launched;
}

beforeAll(async () => {
  await new Promise<void>(resolve =>
    server.listen(43183, '127.0.0.1', resolve),
  );
  app = await launch();
});

afterAll(async () => {
  await app?.close();
  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function expectDrawn() {
  await vi.waitFor(async () => {
    const shot = PNG.sync.read(await app.screenshot());
    const [image] = await app.query('testID', 'image', true);
    const scale = shot.width / 1024;
    const at =
      (Math.round((image.frame.y + 20) * scale) * shot.width +
        Math.round((image.frame.x + 20) * scale)) *
      4;
    expect(shot.data[at]).toBe(200);
  });
}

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
  await expectDrawn();
});

test('an image is asked for and drawn with its headers', async () => {
  await app.getByTestId('image-show-private').click();
  await desktopExpect(app.getByTestId('image-status')).toHaveText('loaded');
  await expectDrawn();
  expect(requests.get('/private.png')).toBe(1);
});

test('the source for the screen density is the only one loaded', async () => {
  await app.getByTestId('image-show-densities').click();
  await desktopExpect(app.getByTestId('image-status')).toHaveText('loaded');
  await expectDrawn();
  expect(requests.get('/at-2x.png')).toBe(1);
  expect(requests.has('/at-1x.png')).toBe(false);
});

test('images stay on disk between launches as far as the server allows', async () => {
  const names = ['kept', 'checked', 'unstored'];
  const showAll = async () => {
    for (const name of names) {
      await app.getByTestId(`image-show-${name}`).click();
      await desktopExpect(app.getByTestId('image-status')).toHaveText('loaded');
      await expectDrawn();
    }
  };
  const counts = () => names.map(name => requests.get(`/${name}.png`));
  await showAll();
  expect(counts()).toEqual([1, 1, 1]);
  await app.close();
  app = await launch();
  await showAll();
  expect(counts()).toEqual([1, 2, 2]);
  await app.close();
  // Without the server, only what may be kept is shown.
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  app = await launch();
  app.allowErrors(/gpui::asset_cache/);
  for (const [name, status] of [
    ['kept', 'loaded'],
    ['checked', 'loaded'],
    ['unstored', 'failed'],
  ]) {
    await app.getByTestId(`image-show-${name}`).click();
    await desktopExpect(app.getByTestId('image-status')).toHaveText(status);
  }
});
