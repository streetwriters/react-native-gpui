import http from 'node:http';
import path from 'node:path';
import { PNG } from 'pngjs';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'vitest';
import { FITS_SMALL_DISPLAY, scrollIntoView } from './scroll-into-view';
import {
  launchApp,
  expect as desktopExpect,
  type DesktopApp,
} from '@react-native-gpui/testing';

let app: DesktopApp;
afterAll(() => app?.disconnect());

// Where the surface starts in the window: below the in-window menu bar when
// the host reserves room for one, at the top otherwise.
async function surfaceTop() {
  return (await app.menuBarState()).inset;
}
// The Xvfb session on Linux CI has no window manager to activate a window or
// to own the clipboard; what needs either is not verified there.
const windowActivation = process.platform !== 'linux';

async function start(offscreen: boolean) {
  app = await launchApp({
    bundle: path.resolve(
      'packages/rn-gpui-tester/desktop/build/test-e2e.bundle',
    ),
    env: {
      RN_GPUI_MODULE: 'RNGPUITester--core-components',
      RN_GPUI_DEV_PORT: '1',
      RN_GPUI_TEST_FAKE_NATIVE_UI: '1',
    },
    disableAnimations: true,
    // Pressable holds a press for 130 ms with a timer; waiting it out after
    // every click only costs time.
    idleOptions: { ignore: ['timers'] },
    offscreen,
  });
  if (!offscreen) {
    await app.focusWindow();
    // The OS activates the window on its own schedule.
    await poll(async () => (await app.windowState(1)).isFocused, 10000);
  }
  await app.setWindowSize(1900, 1000);
  await desktopExpect(
    app.getByTestId('tester-screen-core-components'),
  ).toBeVisible();
}

beforeAll(() => start(true));

async function poll(check: () => Promise<boolean>, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for the condition: ${check}`);
}

// The screen is taller than the window: scroll its own scroll view until the
// element can be reached.
async function reveal(testID: string) {
  const [root] = await app.query(
    'testID',
    'tester-screen-core-components',
    true,
  );
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const [match] = await app.query('testID', testID, true);
    // Clicks land on the middle of the node, so that has to be in the window,
    // not just the first row.
    if (
      match?.visible &&
      match.frame.y + Math.min(match.frame.height, 160) <=
        root.frame.y + root.frame.height
    ) {
      return;
    }
    await app.scroll(root.tag, 0, -100);
  }
  throw new Error(`${testID} could not be scrolled into view`);
}

async function scrollToTop() {
  const [root] = await app.query(
    'testID',
    'tester-screen-core-components',
    true,
  );
  await app.scroll(root.tag, 0, 5000);
}

afterEach(async () => {
  // Keep every test starting from the top of the screen.
  try {
    await scrollToTop();
  } catch {
    // The app may have been closed by the test.
  }
});

async function text(testID: string) {
  return (await app.getByTestId(testID).textContent()) ?? '';
}

/** The RGBA of the pixel at a fraction of an element's box in its screenshot. */
async function pixel(testID: string, x: number, y: number) {
  const image = PNG.sync.read(await app.getByTestId(testID).screenshot());
  const px = Math.min(image.width - 1, Math.round(image.width * x));
  const py = Math.min(image.height - 1, Math.round(image.height * y));
  const offset = (py * image.width + px) * 4;
  return Array.from(image.data.subarray(offset, offset + 4));
}

describe('Switch', () => {
  test('is measured natively and clicking a controlled switch flips it', async () => {
    const [node] = await app.query('testID', 'switch-controlled', true);
    expect(node.frame.width).toBeGreaterThan(30);
    expect(node.frame.height).toBeGreaterThan(15);
    expect(await text('switch-value')).toBe('false');
    const checked = async () =>
      (await app.query('testID', 'switch-controlled', true))[0].state.checked;
    expect(await checked()).toBe(false);
    await app.getByTestId('switch-controlled').click();
    await poll(async () => (await text('switch-value')) === 'true');
    await poll(async () => (await checked()) === true);
    expect(await text('switch-changes')).toBe('1');
    await app.getByTestId('switch-controlled').click();
    await poll(async () => (await text('switch-value')) === 'false');
  });

  test('Space toggles a focused switch', async () => {
    await app.getByTestId('switch-controlled').press('space');
    await poll(async () => (await text('switch-value')) === 'true');
    await app.getByTestId('switch-controlled').press('space');
    await poll(async () => (await text('switch-value')) === 'false');
  });

  test('a switch whose value JS never updates springs back', async () => {
    const before = await pixel('switch-refusing', 0.25, 0.5);
    await app.getByTestId('switch-refusing').click();
    await poll(async () => Number(await text('switch-changes')) >= 100);
    await app.waitForIdle();
    // The thumb is back on the left, so the left quarter is thumb-white as before.
    expect(await pixel('switch-refusing', 0.25, 0.5)).toEqual(before);
    expect(await pixel('switch-refusing', 0.75, 0.5)).not.toEqual([
      255, 255, 255, 255,
    ]);
  });

  test('a disabled switch ignores clicks', async () => {
    const changes = await text('switch-changes');
    const [{ frame }] = await app.query('testID', 'switch-disabled', true);
    const middle = {
      x: frame.x + frame.width / 2,
      y: frame.y + frame.height / 2 + (await surfaceTop()),
    };
    await app.mouseDown(middle);
    await app.mouseUp(middle);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(await text('switch-changes')).toBe(changes);
  });

  test('draws the track in the colours it was given, on and off', async () => {
    // Near the left edge and the right edge of the track, away from the thumb.
    const on = await pixel('switch-colored', 0.1, 0.5);
    expect(on.slice(0, 3)).toEqual([0xe9, 0x1e, 0x63]);
    const thumb = await pixel('switch-colored', 0.78, 0.5);
    expect(thumb.slice(0, 3)).toEqual([0xff, 0xeb, 0x3b]);
    const off = await pixel('switch-colored-off', 0.75, 0.5);
    expect(off.slice(0, 3)).toEqual([0xff, 0x98, 0x00]);
  });
});

describe('ActivityIndicator', () => {
  async function drawn(testID: string) {
    const image = PNG.sync.read(await app.getByTestId(testID).screenshot());
    for (let index = 3; index < image.data.length; index += 4) {
      if (image.data[index] !== 0 && image.data[index - 3] < 250) return true;
    }
    return false;
  }

  test('draws while animating and the size follows the prop', async () => {
    expect(await drawn('indicator-small')).toBe(true);
    const [small] = await app.query('testID', 'indicator-small', true);
    const [large] = await app.query('testID', 'indicator-large', true);
    expect(large.frame.width).toBeGreaterThan(small.frame.width);
  });

  test('a stopped indicator hides, unless hidesWhenStopped is false', async () => {
    expect(await drawn('indicator-visible')).toBe(true);
    await app.getByTestId('indicator-toggle').click();
    await poll(async () => (await text('indicator-toggle')) === 'start');
    await app.waitForIdle();
    expect(await drawn('indicator-small')).toBe(false);
  });

  test('a stopped indicator leaves the app idle: it requests no frames', async () => {
    await app.waitForIdle({ timeout: 3000 });
    const status = await app.idleStatus();
    expect(status.idle).toBe(true);
    expect(status.busySources).toEqual([]);
  });
});

describe('TextInput props', () => {
  test('placeholderTextColor colours the placeholder', async () => {
    await reveal('input-placeholder');
    const image = PNG.sync.read(
      await app.getByTestId('input-placeholder').screenshot(),
    );
    let red = 0;
    for (let index = 0; index < image.data.length; index += 4) {
      if (
        image.data[index] > 200 &&
        image.data[index + 1] < 90 &&
        image.data[index + 2] < 90
      ) {
        red += 1;
      }
    }
    expect(red).toBeGreaterThan(20);
  });

  test('caretHidden draws no caret while the input is focused', async () => {
    async function frames(testID: string) {
      await reveal(testID);
      await app.getByTestId(testID).click();
      const seen = new Set<string>();
      for (let sample = 0; sample < 8; sample += 1) {
        seen.add(
          (await app.getByTestId(testID).screenshot()).toString('base64'),
        );
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      return seen.size;
    }
    expect(await frames('input-caret-hidden')).toBe(1);
    // The same input with a caret blinks, so the frames differ.
    expect(await frames('input-placeholder')).toBeGreaterThan(1);
  });

  test('single-line text is centred vertically in a taller input', async () => {
    await reveal('input-select-on-focus');
    const image = PNG.sync.read(
      await app.getByTestId('input-select-on-focus').screenshot(),
    );
    let top = image.height;
    let bottom = -1;
    // Inside the 1 px border, where the text is the only dark ink.
    const border = Math.round(image.height / 32);
    for (let y = border; y < image.height - border; y += 1) {
      for (let x = border; x < image.width - border; x += 1) {
        if (image.data[(y * image.width + x) * 4] < 100) {
          top = Math.min(top, y);
          bottom = Math.max(bottom, y);
        }
      }
    }
    expect(bottom).toBeGreaterThan(top);
    const above = top - border;
    const below = image.height - border - 1 - bottom;
    expect(Math.abs(above - below)).toBeLessThanOrEqual(
      Math.ceil(image.height / 8),
    );
    expect(above).toBeGreaterThan(image.height / 8);
  });

  test('maxLength limits typed and replaced text', async () => {
    await reveal('input-max-length');
    await app.getByTestId('input-max-length').click();
    await app.getByTestId('input-max-length').type('abcdefgh');
    await poll(
      async () => (await text('input-max-length-value')) === '[abcde]',
    );
    await app.getByTestId('input-max-length').type('x');
    await app.getByTestId('input-max-length').press('backspace');
    await app.getByTestId('input-max-length').type('yz');
    await poll(
      async () => (await text('input-max-length-value')) === '[abcdy]',
    );
  });

  test('readOnly selects text but rejects edits and draws no caret', async () => {
    await reveal('input-read-only');
    const before = await text('input-event-log');
    await app.getByTestId('input-read-only').click();
    await app.getByTestId('input-read-only').press('mod-a');
    await poll(async () => (await text('input-read-only-selection')) === '0-9');
    await app.getByTestId('input-read-only').press('x');
    await app.getByTestId('input-read-only').press('backspace');
    await app.waitForIdle();
    expect(await text('input-event-log')).toBe(before);
    const seen = new Set<string>();
    await app.getByTestId('input-read-only').press('right');
    for (let sample = 0; sample < 8; sample += 1) {
      seen.add(
        (await app.getByTestId('input-read-only').screenshot()).toString(
          'base64',
        ),
      );
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    expect(seen.size).toBe(1);
  });

  test('right click opens a text menu, which contextMenuHidden suppresses', async () => {
    await reveal('input-menu');
    await app.getByTestId('input-menu').rightClick();
    const menu = await app.getContextMenu();
    const ids = ((menu?.items ?? []) as { id?: string }[]).map(item => item.id);
    expect(ids).toEqual(
      expect.arrayContaining(['cut', 'copy', 'paste', 'selectAll']),
    );
    expect(await app.selectContextMenuItem('selectAll')).toBe(true);
    await poll(async () => (await text('input-menu-selection')) === '0-11');
    const shownBefore = (await app.getContextMenu())?.shown;
    await reveal('input-menu-hidden');
    await app.getByTestId('input-menu-hidden').rightClick();
    expect((await app.getContextMenu())?.shown).toBe(shownBefore);
  });

  test('numberOfLines sizes a multiline input, which scrolls and reports it', async () => {
    const shot = PNG.sync.read(
      await app.getByTestId('input-multi').screenshot(),
    );
    expect(shot.height / shot.width).toBeCloseTo(60 / 200, 2);
    await app.getByTestId('input-multi').click();
    await app.getByTestId('input-multi').type('!');
    await poll(async () => (await text('input-multi-sizes')).includes('x200,'));
    await app.getByTestId('input-multi').type('\n');
    await poll(async () => (await text('input-multi-sizes')).includes('x220,'));
    // The wheel scrolls the content, and onScroll reports the offset.
    await app.getByTestId('input-multi').scroll(0, -100);
    await poll(async () => Number(await text('input-multi-scroll')) > 0);
    const down = Number(await text('input-multi-scroll'));
    await app.getByTestId('input-multi').scroll(0, 40);
    await poll(async () => Number(await text('input-multi-scroll')) < down);
  });

  test('onKeyPress reports each key before it is applied', async () => {
    await reveal('input-keys');
    await app.getByTestId('input-keys').click();
    await app.getByTestId('input-keys').press('a');
    await app.getByTestId('input-keys').press('backspace');
    await app.getByTestId('input-keys').press('tab');
    await poll(async () => (await text('input-key-log')).includes('[Tab]'));
    const log = await text('input-key-log');
    expect(log.indexOf('[a]')).toBeGreaterThanOrEqual(0);
    expect(log.indexOf('[a]')).toBeLessThan(log.indexOf('[Backspace]'));
    expect(log.indexOf('[Backspace]')).toBeLessThan(log.indexOf('[Tab]'));
  });

  test('submitBehavior submit keeps focus after Enter', async () => {
    const count = (log: string) => log.split('keep-end,').length - 1;
    await reveal('input-submit-keeps-focus');
    await app.getByTestId('input-submit-keeps-focus').click();
    await new Promise(resolve => setTimeout(resolve, 200));
    const before = count(await text('input-event-log'));
    await app.getByTestId('input-submit-keeps-focus').press('enter');
    await poll(async () => (await text('input-event-log')).includes('keep,'));
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(count(await text('input-event-log'))).toBe(before);
  });
});

describe('Transforms', () => {
  test('a rotated box is drawn and hit where it was turned to', async () => {
    await reveal('rot-count');
    const image = PNG.sync.read(await app.getByTestId('rot-area').screenshot());
    const scale = image.width / 100;
    const red = (x: number, y: number) => {
      const at =
        (Math.round(y * scale) * image.width + Math.round(x * scale)) * 4;
      return (
        image.data[at] > 200 &&
        image.data[at + 1] < 60 &&
        image.data[at + 2] < 60
      );
    };
    // 60 x 30 about (50, 50), turned a quarter: 30 wide, 60 tall.
    expect(red(50, 50)).toBe(true);
    expect(red(50, 25)).toBe(true);
    expect(red(50, 75)).toBe(true);
    expect(red(70, 50)).toBe(false);
    expect(red(30, 50)).toBe(false);
    const [area] = await app.query('testID', 'rot-area', true);
    const click = async (x: number, y: number) => {
      const at = {
        x: area.frame.x + x,
        y: area.frame.y + y + (await surfaceTop()),
      };
      await app.mouseDown(at);
      await app.mouseUp(at);
      await app.waitForIdle();
    };
    // Inside the turned shape but outside the box as it was laid out.
    await click(50, 28);
    await poll(async () => (await text('rot-count')) === '1');
    // 22 along the turned box's long side from its centre, on its axis.
    const [x, y] = (await text('rot-location')).split(',').map(Number);
    expect(y).toBe(15);
    expect([8, 52]).toContain(x);
    // Inside the box as laid out but outside the turned shape.
    await click(75, 50);
    await app.waitForIdle();
    expect(await text('rot-count')).toBe('1');
  });
});

describe('Transforms, more shapes', () => {
  async function paint(testID: string) {
    await reveal(testID);
    // `reveal` stops at the first sight of the node; the screenshot needs all of it.
    const [root] = await app.query(
      'testID',
      'tester-screen-core-components',
      true,
    );
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const [node] = await app.query('testID', testID, true);
      if (
        node.frame.y + node.frame.height <=
        root.frame.y + root.frame.height
      ) {
        break;
      }
      await app.scroll(root.tag, 0, -100);
    }
    const image = PNG.sync.read(await app.getByTestId(testID).screenshot());
    const scale = image.width / 100;
    return (x: number, y: number) => {
      const at =
        (Math.round(y * scale) * image.width + Math.round(x * scale)) * 4;
      return [image.data[at], image.data[at + 1], image.data[at + 2]];
    };
  }
  const isRed = ([r, g, b]: number[]) => r > 200 && g < 60 && b < 60;
  const isBlue = ([r, g, b]: number[]) => b > 200 && r < 60 && g < 60;

  test('backfaceVisibility hides a node turned to face away', async () => {
    const hidden = await paint('backface-hidden');
    expect(isRed(hidden(50, 50))).toBe(false);
    const visible = await paint('backface-visible');
    expect(isRed(visible(50, 50))).toBe(true);
  });

  test('a box turned 45 degrees is a diamond with antialiased edges', async () => {
    const at = await paint('rot-diamond-area');
    // 40 px square about (50, 50): corners 28 from the centre along the axes.
    expect(isRed(at(50, 50))).toBe(true);
    expect(isRed(at(50, 26))).toBe(true);
    expect(isRed(at(74, 50))).toBe(true);
    // The square's own corners lie outside the diamond.
    expect(isRed(at(31, 31))).toBe(false);
    expect(isRed(at(69, 69))).toBe(false);
  });

  test('scaleX of minus one mirrors the box', async () => {
    const at = await paint('flip-area');
    // The blue half was on the left; mirrored it is on the right.
    expect(isRed(at(35, 50))).toBe(true);
    expect(isBlue(at(65, 50))).toBe(true);
  });

  test('skewX shears the box', async () => {
    const at = await paint('skew-area');
    // 40 x 20, skewed 45° about its centre: the top edge moves left by 10 and
    // the bottom edge right by 10.
    expect(isRed(at(50, 50))).toBe(true);
    expect(isRed(at(34, 42))).toBe(true);
    expect(isRed(at(66, 42))).toBe(false);
    expect(isRed(at(66, 58))).toBe(true);
    expect(isRed(at(34, 58))).toBe(false);
  });

  test('a turned parent clips its children to the turned rectangle', async () => {
    const at = await paint('clip-area');
    // A 60 x 30 clip, turned a quarter: 30 wide, 60 tall. Its child is a
    // 60 x 60 red square, so only the turned strip shows.
    expect(isRed(at(50, 50))).toBe(true);
    expect(isRed(at(50, 25))).toBe(true);
    expect(isRed(at(70, 50))).toBe(false);
  });
});

describe('Filters', () => {
  async function centre(testID: string) {
    await reveal(testID);
    const image = PNG.sync.read(await app.getByTestId(testID).screenshot());
    const at = ((image.height >> 1) * image.width + (image.width >> 1)) * 4;
    return [image.data[at], image.data[at + 1], image.data[at + 2]];
  }

  test('grayscale takes the colour out of a red box', async () => {
    const [r, g, b] = await centre('filter-gray');
    expect(Math.abs(r - 54)).toBeLessThan(8);
    expect(Math.abs(g - 54)).toBeLessThan(8);
    expect(Math.abs(b - 54)).toBeLessThan(8);
  });

  test('invert turns red to cyan', async () => {
    const [r, g, b] = await centre('filter-invert');
    expect(r).toBeLessThan(40);
    expect(g).toBeGreaterThan(215);
    expect(b).toBeGreaterThan(215);
  });

  test('opacity lets the white behind show through', async () => {
    const [r, g, b] = await centre('filter-half');
    expect(r).toBeGreaterThan(240);
    expect(Math.abs(g - 128)).toBeLessThan(12);
    expect(Math.abs(b - 128)).toBeLessThan(12);
  });
});

describe('Blur and drop shadow', () => {
  async function pixels(testID: string) {
    await reveal(testID);
    const image = PNG.sync.read(await app.getByTestId(testID).screenshot());
    // The capture is in device pixels; the view is 100 points wide.
    const scale = image.width / 100;
    return (x: number, y: number) => {
      const i =
        (Math.round(y * scale) * image.width + Math.round(x * scale)) * 4;
      return [image.data[i], image.data[i + 1], image.data[i + 2]];
    };
  }

  test('blur softens the edge of a black box on white', async () => {
    const at = await pixels('filter-blur');
    expect(at(50, 50)[0]).toBeLessThan(12);
    // On the box's edge the blur is half way.
    expect(Math.abs(at(30, 50)[0] - 128)).toBeLessThan(30);
    // Just outside it has begun; far away it has not.
    const outside = at(26, 50)[0];
    expect(outside).toBeGreaterThan(150);
    expect(outside).toBeLessThan(250);
    expect(at(8, 50)[0]).toBeGreaterThan(250);
  });

  test('a drop shadow is drawn beneath the box, offset', async () => {
    const at = await pixels('filter-shadow');
    const [r, g, b] = at(40, 40);
    expect(r).toBeGreaterThan(245);
    expect(g).toBeLessThan(12);
    expect(b).toBeLessThan(12);
    // Past the box's corner, the shadow shows in its colour.
    const [sr, sg, sb] = at(68, 68);
    expect(sr).toBeLessThan(30);
    expect(sg).toBeLessThan(30);
    expect(sb).toBeGreaterThan(220);
    expect(at(8, 8)).toEqual([255, 255, 255]);
  });
});

describe('Blend modes', () => {
  async function centre(testID: string) {
    await reveal(testID);
    const image = PNG.sync.read(await app.getByTestId(testID).screenshot());
    // The view is 100 points square and may be cut off by the window, so the
    // middle is found from its width.
    const middle = image.width >> 1;
    const at = (middle * image.width + middle) * 4;
    return [image.data[at], image.data[at + 1], image.data[at + 2]];
  }

  function near(actual: number[], expected: number[]) {
    actual.forEach((channel, index) =>
      expect(Math.abs(channel - expected[index])).toBeLessThan(14),
    );
  }

  test('multiply darkens the backdrop it is drawn on', async () => {
    near(await centre('blend-multiply'), [128, 64, 0]);
  });

  test('difference subtracts the backdrop', async () => {
    near(await centre('blend-difference'), [127, 0, 128]);
  });

  test('an isolated parent keeps a child from blending with what is behind it', async () => {
    near(await centre('blend-isolated'), [255, 128, 0]);
  });
});

describe('Effects in a scroll view', () => {
  async function pixels() {
    await reveal('effects-scroll');
    const image = PNG.sync.read(
      await app.getByTestId('effects-scroll').screenshot(),
    );
    const scale = image.width / 100;
    return (x: number, y: number) => {
      const i =
        (Math.round(y * scale) * image.width + Math.round(x * scale)) * 4;
      return [image.data[i], image.data[i + 1], image.data[i + 2]];
    };
  }

  test('an opacity group and a blur keep their pictures as the content scrolls', async () => {
    await reveal('effects-scroll');
    const scroller = app.getByTestId('effects-scroll');
    await scroller.scroll(0, -100);
    let at = await pixels();
    // The faded view is at 20..100; its children overlap at 40..60 by 50..70.
    expect(at(20, 30)[0]).toBeGreaterThan(245);
    expect(Math.abs(at(20, 30)[1] - 128)).toBeLessThan(12);
    expect(Math.abs(at(50, 60)[0] - 128)).toBeLessThan(12);
    expect(Math.abs(at(50, 60)[1] - 128)).toBeLessThan(12);
    expect(at(50, 60)[2]).toBeGreaterThan(245);
    await scroller.scroll(0, -100);
    at = await pixels();
    // The blurred box is now at 40..80 over 30..70.
    expect(at(50, 60)[0]).toBeLessThan(16);
    expect(Math.abs(at(30, 60)[0] - 128)).toBeLessThan(30);
    expect(at(8, 60)[0]).toBeGreaterThan(250);
  });
});

describe('hitSlop and pressRetentionOffset', () => {
  // All of the area, not just its middle, so that every point of it can be
  // pressed.
  async function area() {
    const [root] = await app.query(
      'testID',
      'tester-screen-core-components',
      true,
    );
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const [node] = await app.query('testID', 'slop-area', true);
      if (
        node?.visible &&
        node.frame.y + node.frame.height <= root.frame.y + root.frame.height
      ) {
        return node.frame;
      }
      await app.scroll(root.tag, 0, -100);
    }
    throw new Error('slop-area could not be scrolled into view');
  }

  async function click(frame: { x: number; y: number }, x: number, y: number) {
    const at = { x: frame.x + x, y: frame.y + y + (await surfaceTop()) };
    await app.mouseDown(at);
    await app.mouseUp(at);
    await app.waitForIdle();
  }

  async function drag(
    frame: { x: number; y: number },
    from: [number, number],
    to: [number, number],
  ) {
    const top = await surfaceTop();
    const start = { x: frame.x + from[0], y: frame.y + from[1] + top };
    const end = { x: frame.x + to[0], y: frame.y + to[1] + top };
    await app.mouseDown(start);
    await app.mouseMove(end, { button: 'left' });
    await app.mouseUp(end);
    await app.waitForIdle();
  }

  test('a press in the slop around a view reaches it, and one past it does not', async () => {
    const frame = await area();
    // The blue box is 60 to 100 across, 20 to 60 down, with 20 points of slop.
    await click(frame, 50, 40);
    await poll(async () => (await text('slop-count')) === '1');
    await click(frame, 80, 75);
    await poll(async () => (await text('slop-count')) === '2');
    await click(frame, 30, 40);
    await click(frame, 80, 85);
    expect(await text('slop-count')).toBe('2');
    // The orange view below has no slop.
    await click(frame, 50, 130);
    expect(await text('slop-default-count')).toBe('0');
  });

  test('the pointer entering the slop around a view enters it, and past the slop does not', async () => {
    const frame = await area();
    const top = await surfaceTop();
    const move = async (x: number, y: number) => {
      await app.mouseMove({ x: frame.x + x, y: frame.y + y + top });
      await app.waitForIdle();
    };
    await move(100, 100);
    expect(await text('slop-enter-count')).toBe('0');
    await move(112, 35);
    expect(await text('slop-enter-count')).toBe('0');
    await move(120, 35);
    await poll(async () => (await text('slop-enter-count')) === '1');
    await move(100, 100);
    await move(140, 55);
    await poll(async () => (await text('slop-enter-count')) === '2');
    await move(140, 65);
    await move(140, 35);
    await poll(async () => (await text('slop-enter-count')) === '3');
  });

  test('dragging out of a view keeps the press only as far as pressRetentionOffset', async () => {
    const frame = await area();
    // The green view retains 80 points: released 60 past its edge it presses.
    await drag(frame, [80, 220], [160, 220]);
    await poll(async () => (await text('slop-retained-count')) === '1');
    // The orange one retains the default 20: released 60 past, it does not.
    await drag(frame, [80, 130], [160, 130]);
    expect(await text('slop-default-count')).toBe('0');
    // Released 15 past its edge, it does.
    await drag(frame, [80, 130], [115, 130]);
    await poll(async () => (await text('slop-default-count')) === '1');
  });
});

describe('Group opacity', () => {
  test('overlapping children fade as one picture', async () => {
    await reveal('group-opacity');
    const image = PNG.sync.read(
      await app.getByTestId('group-opacity').screenshot(),
    );
    // The capture is in device pixels; the view is 100 points wide.
    const scale = image.width / 100;
    const at = (x: number, y: number) => {
      const i =
        (Math.round(y * scale) * image.width + Math.round(x * scale)) * 4;
      return [image.data[i], image.data[i + 1], image.data[i + 2]];
    };
    // Blue over red at half strength on white: the red leaves no trace in the
    // overlap, as it would if each child faded on its own.
    const [r, g, b] = at(55, 55);
    expect(Math.abs(r - 128)).toBeLessThan(10);
    expect(Math.abs(g - 128)).toBeLessThan(10);
    expect(b).toBeGreaterThan(245);
    const [rr, rg, rb] = at(25, 25);
    expect(rr).toBeGreaterThan(245);
    expect(Math.abs(rg - 128)).toBeLessThan(10);
    expect(Math.abs(rb - 128)).toBeLessThan(10);
  });
});

describe('Platform colors', () => {
  async function centre(testID: string) {
    await reveal(testID);
    const image = PNG.sync.read(await app.getByTestId(testID).screenshot());
    const at = ((image.height >> 1) * image.width + (image.width >> 1)) * 4;
    return [image.data[at], image.data[at + 1], image.data[at + 2]];
  }

  test('PlatformColor and DynamicColorIOS resolve to real colours', async () => {
    await reveal('color-scheme');
    const dark = (await text('color-scheme')) === 'dark';
    expect(await centre('color-platform')).toEqual(
      dark ? [255, 69, 58] : [255, 59, 48],
    );
    expect(await centre('color-fallback')).toEqual(
      dark ? [10, 132, 255] : [0, 122, 255],
    );
    expect(await centre('color-dynamic')).toEqual(
      dark ? [255, 0, 255] : [0, 255, 0],
    );
  });
});

describe('RefreshControl', () => {
  test('a refreshing RefreshControl shows its indicator inside the ScrollView', async () => {
    const present = async () =>
      (await app.query('testID', 'refresh-control-indicator', true)).length > 0;
    await reveal('refresh-toggle');
    expect(await present()).toBe(false);
    await app.getByTestId('refresh-toggle').click();
    await poll(present);
    await app.getByTestId('refresh-toggle').click();
    await poll(async () => !(await present()));
  });
});

describe('Text', () => {
  function pixels(
    image: PNG,
    match: (r: number, g: number, b: number) => boolean,
  ) {
    let count = 0;
    let top = image.height;
    let bottom = -1;
    for (let y = 0; y < image.height; y += 1) {
      for (let x = 0; x < image.width; x += 1) {
        const index = (y * image.width + x) * 4;
        if (
          match(image.data[index], image.data[index + 1], image.data[index + 2])
        ) {
          count += 1;
          top = Math.min(top, y);
          bottom = Math.max(bottom, y);
        }
      }
    }
    return { count, extent: bottom - top };
  }

  test('textShadow* paints a shadow behind the text', async () => {
    const red = (r: number, g: number, b: number) =>
      r > 200 && g < 90 && b < 90;
    await reveal('shadow-plain');
    const plain = pixels(
      PNG.sync.read(await app.getByTestId('shadow-plain').screenshot()),
      red,
    );
    await reveal('shadow-hard');
    const shadow = pixels(
      PNG.sync.read(await app.getByTestId('shadow-hard').screenshot()),
      red,
    );
    expect(plain.count).toBe(0);
    expect(shadow.count).toBeGreaterThan(50);

    // A blurred shadow fades out through many grey levels instead of stacking
    // a few copies of the text.
    await reveal('shadow-soft');
    const soft = PNG.sync.read(
      await app.getByTestId('shadow-soft').screenshot(),
    );
    const levels = new Set<number>();
    for (let index = 0; index < soft.data.length; index += 4) {
      const grey = soft.data[index];
      if (grey > 20 && grey < 235) levels.add(grey);
    }
    expect(levels.size).toBeGreaterThan(40);
  });

  async function box(testID: string) {
    const [match] = await app.query('testID', testID, true);
    return match.frame;
  }

  test.runIf(windowActivation)(
    'selectable text selects by drag, word and line, and copies',
    async () => {
      await reveal('select-text');
      const frame = await box('select-text');
      const y = frame.y + frame.height / 2 + (await surfaceTop());
      await app.setClipboardText('');
      await app.mouseDown({ x: frame.x + 1, y });
      await app.mouseMove(
        { x: frame.x + frame.width - 1, y },
        { button: 'left' },
      );
      await app.mouseUp({ x: frame.x + frame.width - 1, y });
      await app.getByTestId('select-text').rightClick();
      expect((await app.getContextMenu())?.items).toBeTruthy();
      expect(await app.selectContextMenuItem('copy')).toBe(true);
      await poll(
        async () => (await app.clipboardText()) === 'alpha beta gamma',
      );
      await app.setClipboardText('');
      await app.getByTestId('select-text').doubleClick();
      await app.getByTestId('select-text').rightClick();
      expect(await app.selectContextMenuItem('copy')).toBe(true);
      await poll(async () => (await app.clipboardText()) === 'beta');
      // Shift and a click grow it by words, as a drag does.
      const start = { x: frame.x + 8, y };
      await app.mouseDown(start, { modifiers: { shift: true } });
      await app.mouseUp(start, { modifiers: { shift: true } });
      await app.getByTestId('select-text').rightClick();
      expect(await app.selectContextMenuItem('copy')).toBe(true);
      await poll(async () => (await app.clipboardText()) === 'alpha beta');
    },
  );

  test('onTextLayout reports each wrapped line with its text', async () => {
    await reveal('text-layout');
    await poll(async () => (await text('text-layout-log')) !== 'none');
    const [count, joined] = (await text('text-layout-log')).split(':');
    expect(Number(count)).toBeGreaterThan(2);
    expect(joined.split('|').join(' ')).toBe(
      'one two three four five six seven eight',
    );
  });

  test.runIf(windowActivation)(
    'userSelect text selects like selectable',
    async () => {
      await reveal('select-user');
      await app.setClipboardText('');
      await app.getByTestId('select-user').doubleClick();
      await app.getByTestId('select-user').rightClick();
      expect(await app.selectContextMenuItem('copy')).toBe(true);
      await poll(async () => (await app.clipboardText()) === 'beta');
    },
  );

  test.runIf(process.platform === 'win32')(
    'a fontFamily list draws with the first installed family and falls back to the next',
    async () => {
      const pictures: string[] = [];
      for (const index of [0, 1, 2]) {
        await reveal(`font-list-${index}`);
        const picture = await app
          .getByTestId(`font-list-${index}`)
          .screenshot();
        pictures.push(picture.toString('base64'));
      }
      expect(pictures[0]).not.toBe(pictures[1]);
      expect(pictures[2]).toBe(pictures[1]);
    },
  );

  test('text without selectable offers no selection', async () => {
    await reveal('select-text-off');
    await app.setClipboardText('');
    await app.getByTestId('select-text-off').doubleClick();
    await app.getByTestId('select-text-off').rightClick();
    await app.waitForIdle();
    expect((await app.clipboardText()) ?? '').toBe('');
  });

  test('textTransform and fontVariant change how the text is shaped', async () => {
    const width = async (testID: string) => (await box(testID)).width;
    expect(await width('transform-upper')).toBeGreaterThan(
      (await width('transform-plain')) * 1.08,
    );
    // Some fonts' digits are tabular already, which leaves nothing to widen.
    const tabular = await width('digits-tabular');
    const plain = await width('digits-plain');
    if (process.platform === 'darwin') expect(tabular).toBeGreaterThan(plain);
    else expect(tabular).toBeGreaterThanOrEqual(plain);
  });

  test('backgroundImage draws linear and radial gradients', async () => {
    const at = (image: PNG, x: number, y: number) => {
      const index = (y * image.width + x) * 4;
      return [image.data[index], image.data[index + 1], image.data[index + 2]];
    };
    await reveal('gradient-linear');
    const linear = PNG.sync.read(
      await app.getByTestId('gradient-linear').screenshot(),
    );
    const y = linear.height >> 1;
    const left = at(linear, 3, y);
    const right = at(linear, linear.width - 4, y);
    expect(left[0]).toBeGreaterThan(200);
    expect(left[2]).toBeLessThan(60);
    expect(right[2]).toBeGreaterThan(200);
    expect(right[0]).toBeLessThan(60);

    await reveal('gradient-multi');
    const multi = PNG.sync.read(
      await app.getByTestId('gradient-multi').screenshot(),
    );
    const middle = at(multi, multi.width >> 1, multi.height >> 1);
    expect(middle[1]).toBeGreaterThan(200);

    await reveal('gradient-radial');
    const radial = PNG.sync.read(
      await app.getByTestId('gradient-radial').screenshot(),
    );
    const centre = at(radial, radial.width >> 1, radial.height >> 1);
    const edge = at(radial, radial.width - 3, radial.height >> 1);
    expect(centre[0]).toBeGreaterThan(200);
    expect(edge[2]).toBeGreaterThan(200);
  });

  test('adjustsFontSizeToFit shrinks text that would not fit on its lines', async () => {
    const dark = (r: number, g: number, b: number) =>
      r < 90 && g < 90 && b < 90;
    await reveal('fit-off');
    const off = pixels(
      PNG.sync.read(await app.getByTestId('fit-off').screenshot()),
      dark,
    );
    await reveal('fit-on');
    const on = pixels(
      PNG.sync.read(await app.getByTestId('fit-on').screenshot()),
      dark,
    );
    expect(on.extent).toBeLessThan(off.extent * 0.9);
  });
});

describe('Pressable', () => {
  test('hover calls onHoverIn and onHoverOut, after delayHoverIn when set', async () => {
    await app.getByTestId('hover-target').hover();
    await poll(async () => (await text('hover-log')).includes('in,'));
    await app.getByTestId('hover-delayed').hover();
    await poll(async () => (await text('hover-log')).includes('out,'));
    await poll(async () => (await text('hover-log')).includes('delayed-in,'));
  });

  test('pointer enter and leave reach a Pressable without hover handlers', async () => {
    await app.getByTestId('hover-pointer').hover();
    await poll(async () => (await text('hover-log')).includes('pointer-in,'));
    await app.getByTestId('hover-target').hover();
    await poll(async () => (await text('hover-log')).includes('pointer-out,'));
  });

  test('Space and Enter activate a focused Pressable', async () => {
    await app.getByTestId('press-key').press('enter');
    await poll(async () => (await text('key-presses')) === '1');
    await app.getByTestId('press-key').press('space');
    await poll(async () => (await text('key-presses')) === '2');
  });
});

describe('Image events', () => {
  let server: http.Server;
  const methods = new Set<string>();
  const body = (() => {
    const png = new PNG({ width: 400, height: 400 });
    for (let index = 0; index < png.data.length; index += 1) {
      png.data[index] = index % 4 === 3 ? 255 : Math.floor(Math.random() * 256);
    }
    return PNG.sync.write(png);
  })();

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      methods.add(request.method ?? '');
      if (request.method !== 'GET') {
        response.writeHead(405).end();
        return;
      }
      response.writeHead(200, {
        'content-type': 'image/png',
        'content-length': body.length,
      });
      let offset = 0;
      const send = () => {
        if (offset >= body.length) {
          response.end();
          return;
        }
        response.write(body.subarray(offset, offset + 65536));
        offset += 65536;
        setTimeout(send, 40);
      };
      send();
    });
    await new Promise<void>(resolve =>
      server.listen(18765, '127.0.0.1', resolve),
    );
    app.allowErrors(/gpui::asset_cache/);
    await reveal('image-show');
    await app.getByTestId('image-show').click();
  });
  afterAll(() => server?.close());

  test('onLoadStart, onLoad with the size and onLoadEnd fire in order', async () => {
    await poll(async () => (await text('image-log')).includes('end,'));
    const log = await text('image-log');
    expect(log.indexOf('start,')).toBeLessThan(log.indexOf('load:2x3,'));
    expect(log.indexOf('load:2x3,')).toBeLessThan(log.indexOf('end,'));
  });

  test('onError fires for an image that cannot load', async () => {
    await poll(async () => (await text('image-log')).includes('error,'));
  });

  test('onProgress reports the bytes loaded of the total', async () => {
    await poll(async () => /^\d+\/\d+$/.test(await text('image-progress-log')));
    const [loaded, total] = (await text('image-progress-log'))
      .split('/')
      .map(Number);
    expect(total).toBe(body.length);
    expect(loaded).toBeGreaterThan(0);
  });

  test('a remote image is requested with GET', () => {
    expect([...methods]).toEqual(['GET']);
  });

  test('Image.getSize and prefetch resolve for a loadable image', async () => {
    await reveal('image-size-run');
    await app.getByTestId('image-size-run').click();
    await poll(async () => (await text('image-size')) !== 'none');
    expect(await text('image-size')).toBe('2x3');
    await poll(async () => (await text('image-prefetch')) !== 'none');
    expect(await text('image-prefetch')).toBe('true');
  });
});

describe('VirtualView', () => {
  test('reports a row as visible, prerender or hidden as the scroll view moves', async () => {
    await reveal('virtual-scroll');
    const [node] = await app.query('testID', 'virtual-scroll', true);
    // Twelve rows of 100 points in a 100 point viewport: with the first in view,
    // the next five are prerendered and the rest hidden.
    await poll(async () => {
      await app.waitForIdle();
      return (await text('virtual-modes')).includes('11:2');
    });
    const first = await text('virtual-modes');
    expect(first).toContain('0:0');
    expect(first).toContain('3:1');
    // Scrolled to row 8, row 0 is far behind and row 8 is in view.
    await app.scroll(node.tag, 0, -800);
    await poll(async () => {
      await app.waitForIdle();
      return (await text('virtual-modes')).includes('8:0');
    });
    expect(await text('virtual-modes')).toContain('0:2');
  });
});

describe('scrollEventThrottle', () => {
  test('events more than a frame apart carry the offset they had when they went out', async () => {
    await reveal('throttled-scroll');
    const [node] = await app.query('testID', 'throttled-scroll', true);
    // Forty deltas of 5 points, 15 ms apart: 600 ms of scrolling, 200 points.
    // Driven as a mouse wheel would, so no momentum follows.
    const started = Date.now();
    // A wheel that stops for SCROLL_REST_REPORT_DELAY (150 ms) sends the offset
    // once more when it comes to rest, past the throttle, as it should. Each
    // delta is a driver round trip, and on a busy runner some of them take that
    // long. The app handled delta k after its call went out and delta k + 1
    // before that call came back, so the gap between the two in the app is at
    // most the time from the first's send to the second's return: count every
    // such span of 150 ms or more as a pause that may have added an event.
    let pauses = 0;
    let previousSent = 0;
    for (let step = 0; step < 40; step += 1) {
      const sent = Date.now();
      await app.scroll(node.tag, 0, -5);
      if (step > 0 && Date.now() - previousSent >= 150) pauses += 1;
      previousSent = sent;
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    const scrolling = Date.now() - started;
    let last = '';
    for (let attempt = 0; attempt < 30; attempt += 1) {
      await app.waitForIdle();
      const now = await text('throttled-state');
      if (now === last && now.endsWith('|200')) break;
      last = now;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    const [count, offset] = (await text('throttled-state')).split('|');
    // While the deltas arrive: the first, then one per 300 ms, plus one per
    // pause above. After them: at most one throttled event that was waiting
    // for its slot, and one more when the wheel comes to rest, which carries
    // where the scroll ended.
    expect(Number(count)).toBeGreaterThanOrEqual(2);
    expect(Number(count)).toBeLessThanOrEqual(
      Math.floor(scrolling / 300) + 3 + pauses,
    );
    expect(Number(offset)).toBe(200);
  });
});

describe('Touchpad momentum', () => {
  // macOS sends the momentum of a flick itself; the other platforms carry on.
  const flick = async (testID: string) => {
    await reveal(testID);
    const [node] = await app.query('testID', testID, true);
    // Twelve deltas of 14 points, 8 ms apart: about 1.75 points a millisecond.
    await app.scroll(node.tag, 0, -14, 12, undefined, 8);
    try {
      await poll(async () => {
        // The page only hears the events once the frames that carry them run.
        await app.waitForIdle();
        return (await text(`${testID}-state`)).endsWith('|end');
      }, 8000);
    } catch (error) {
      throw new Error(
        `${testID} did not end its momentum; state ${await text(`${testID}-state`)}: ${error}`,
      );
    }
    // The last scroll events are still on their way to the page; wait for the
    // offset to stop changing.
    let offset = -1;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await app.waitForIdle();
      const now = Number((await text(`${testID}-state`)).split('|')[0]);
      if (now === offset) break;
      offset = now;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    return offset;
  };

  test.skipIf(process.platform === 'darwin')(
    'a flick carries on after the pointer goes quiet, and `fast` stops sooner',
    async () => {
      const normal = await flick('flick-normal');
      // The flick itself was 12 x 14 = 168 points.
      expect(normal).toBeGreaterThan(300);
      const fast = await flick('flick-fast');
      expect(fast).toBeGreaterThan(168);
      expect(fast).toBeLessThan(normal * 0.7);
    },
  );
});

describe('ScrollView', () => {
  // The scrolls above can leave the screen's own scroll view moved.
  afterAll(async () => {
    const [root] = await app.query(
      'testID',
      'tester-screen-core-components',
      true,
    );
    await app.scroll(root.tag, 0, 5000);
  });

  // The window only draws when the driver asks, so each check asks first.
  async function settled(testID: string, expected: string) {
    let last = '';
    try {
      await poll(async () => {
        await app.waitForIdle();
        last = await text(testID);
        return last === expected;
      }, 8000);
    } catch {
      throw new Error(
        `${testID} was ${JSON.stringify(last)}, not ${JSON.stringify(expected)}`,
      );
    }
  }

  test('a trackpad drag reports drag and momentum, and paging rests on a page', async () => {
    const pager = app.getByTestId('scroll-paged');
    const tag = (await app.query('testID', 'scroll-paged', true))[0].tag;
    await app.scroll(tag, 0, -30, 1, 'started');
    await app.scroll(tag, 0, -40, 1, 'moved');
    await app.scroll(tag, 0, 0, 1, 'ended');
    // Moved events after the fingers lift are the system's momentum.
    await app.scroll(tag, 0, -3, 1, 'moved');
    await app.scroll(tag, 0, -2, 1, 'moved');
    await settled('scroll-log', 'begin,end,mbegin,mend,');
    await settled('scroll-offset', '100');
    await desktopExpect(pager).toBeVisible();
  });

  test('scrollTo and scrollToEnd move the offset and report it', async () => {
    await reveal('scroll-command-to');
    await app.getByTestId('scroll-command-to').click();
    await settled('scroll-command-offset', '150');
    await reveal('scroll-command-end');
    await app.getByTestId('scroll-command-end').click();
    // Five 80 px items in a 100 px viewport.
    await settled('scroll-command-offset', '300');
  });

  test('maintainVisibleContentPosition keeps the visible items put when items are added above', async () => {
    await reveal('scroll-keep-to');
    await app.getByTestId('scroll-keep-to').click();
    await settled('scroll-keep-offset', '100');
    await reveal('scroll-keep-prepend');
    await app.getByTestId('scroll-keep-prepend').click();
    // One 80 px item was added before the visible ones.
    await settled('scroll-keep-offset', '180');
  });

  test('snapToInterval rests on an interval', async () => {
    await reveal('scroll-interval');
    const tag = (await app.query('testID', 'scroll-interval', true))[0].tag;
    await app.scroll(tag, 0, -75, 1, 'started');
    await app.scroll(tag, 0, 0, 1, 'ended');
    await settled('scroll-interval-offset', '80');
  });

  test('a mouse wheel snaps once it stops', async () => {
    const tag = (await app.query('testID', 'scroll-paged', true))[0].tag;
    await app.scroll(tag, 0, -60);
    await settled('scroll-offset', '200');
  });
});

describe('Modal', () => {
  test('Escape asks to close and the modal stays until JS hides it', async () => {
    await app.getByTestId('modal-open').click();
    await desktopExpect(app.getByTestId('modal-body')).toBeVisible();
    await app.getByTestId('modal-body').press('escape');
    await poll(async () => (await text('modal-requests')) === '1');
    await desktopExpect(app.getByTestId('modal-body')).toBeVisible();
    await app.getByTestId('modal-close').click();
    await poll(async () => {
      try {
        await app.getByTestId('modal-body').textContent();
        return false;
      } catch {
        return true;
      }
    });
  });
});

describe('Modal and the window close button', () => {
  test('the close button asks the shown modal to close, and none shown asks nothing', async () => {
    expect(await app.modalCloseRequest()).toBe(false);
    const before = Number(await text('modal-requests'));
    await app.getByTestId('modal-open').click();
    await desktopExpect(app.getByTestId('modal-body')).toBeVisible();
    expect(await app.modalCloseRequest()).toBe(true);
    await poll(async () => {
      await app.waitForIdle();
      return Number(await text('modal-requests')) === before + 1;
    });
    await desktopExpect(app.getByTestId('modal-body')).toBeVisible();
    await app.getByTestId('modal-close').click();
  });
});

describe('font scale', () => {
  let scaled: DesktopApp;
  beforeAll(async () => {
    scaled = await launchApp({
      bundle: path.resolve(
        'packages/rn-gpui-tester/desktop/build/test-e2e.bundle',
      ),
      env: {
        RN_GPUI_MODULE: 'RNGPUITester--core-components',
        RN_GPUI_DEV_PORT: '1',
        RN_GPUI_TEST_FONT_SCALE: '2',
      },
      disableAnimations: true,
      offscreen: true,
    });
    await scaled.setWindowSize(1900, FITS_SMALL_DISPLAY ?? 1000);
    await desktopExpect(
      scaled.getByTestId('tester-screen-core-components'),
    ).toBeVisible();
  });
  afterAll(() => scaled?.disconnect());

  async function width(testID: string) {
    await scrollIntoView(scaled, 'core-components-fixture', testID);
    return PNG.sync.read(await scaled.getByTestId(testID).screenshot()).width;
  }

  test('allowFontScaling and maxFontSizeMultiplier bound the system text scale', async () => {
    const fixed = await width('font-fixed');
    const capped = await width('font-capped');
    const full = await width('font-default');
    expect(capped / fixed).toBeGreaterThan(1.4);
    expect(capped / fixed).toBeLessThan(1.6);
    expect(full / fixed).toBeGreaterThan(1.9);
    expect(full / fixed).toBeLessThan(2.1);
  });
});

// Focus and blur events only fire in a window that can be active. Such a
// window is as tall as the screen allows, so it lives only for these tests.
describe.runIf(windowActivation)('with an active window', () => {
  beforeAll(async () => {
    await app.close();
    await start(false);
  });
  afterAll(async () => {
    await app.close();
    await start(true);
  });
  beforeEach(async () => {
    await app.setWindowActive(1, true);
    await app.waitForIdle();
  });

  test('selectTextOnFocus selects all the text on focus', async () => {
    await reveal('input-select-on-focus');
    expect(await text('input-selection')).toBe('none');
    await app.getByTestId('input-select-on-focus').click();
    await poll(async () => (await text('input-selection')) === '0-9');
  });

  test('Enter submits and blurs by default, and onEndEditing follows the blur', async () => {
    await reveal('input-keys');
    await app.getByTestId('input-keys').click();
    await new Promise(resolve => setTimeout(resolve, 200));
    await app.getByTestId('input-keys').press('enter');
    // The blur is delivered on a frame, which the window draws when asked.
    await poll(async () => {
      await app.waitForIdle();
      const log = await text('input-event-log');
      return log.includes('submit,') && log.includes('end,');
    }, 15000);
  });

  test('Keyboard.dismiss blurs the focused input', async () => {
    await reveal('input-dismiss');
    await app.getByTestId('input-dismiss').click();
    await new Promise(resolve => setTimeout(resolve, 200));
    await app.getByTestId('input-dismiss').press('enter');
    await poll(async () => {
      await app.waitForIdle();
      return (await text('input-event-log')).includes('dismiss-end,');
    }, 15000);
  });
});

describe('Image box', () => {
  const reddish = ([r, g, b]: number[]) => r > 150 && g < 130 && b < 130;
  const blue = ([r, g, b]: number[]) => r < 60 && g < 60 && b > 200;

  beforeAll(async () => {
    app.allowErrors(/gpui::asset_cache/);
    await reveal('image-show');
    await app.getByTestId('image-show').click();
  });

  test('fills the border box inside its border and radius', async () => {
    await reveal('image-boxed');
    const [node] = await app.query('testID', 'image-boxed', true);
    expect(node.frame.width).toBe(60);
    expect(node.frame.height).toBe(60);
    expect(reddish(await pixel('image-boxed', 0.5, 0.5))).toBe(true);
    expect(blue(await pixel('image-boxed', 0.04, 0.5))).toBe(true);
    expect(reddish(await pixel('image-boxed', 0.16, 0.5))).toBe(true);
  });

  test('follows a size that changes at runtime', async () => {
    await reveal('image-resized');
    expect(reddish(await pixel('image-resized', 0.95, 0.5))).toBe(true);
    await app.getByTestId('image-widen').click();
    await poll(async () => {
      const [node] = await app.query('testID', 'image-resized', true);
      return node.frame.width === 80;
    });
    expect(reddish(await pixel('image-resized', 0.95, 0.5))).toBe(true);
    expect(reddish(await pixel('image-resized', 0.05, 0.5))).toBe(true);
  });
});
