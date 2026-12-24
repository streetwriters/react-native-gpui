import path from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, beforeEach, expect, test } from 'vitest';
import {
  launchApp,
  expect as desktopExpect,
  type DesktopApp,
} from '@react-native-gpui/testing';

let app: DesktopApp;

beforeEach(async () => {
  await app?.close();
  app = await launchApp({
    bundle: path.resolve(
      'packages/rn-gpui-tester/desktop/build/test-e2e.bundle',
    ),
    env: {
      RN_GPUI_MODULE: 'RNGPUITester--text-editing',
      RN_GPUI_DEV_PORT: '1',
      RN_GPUI_TEST_FAKE_NATIVE_UI: '1',
    },
    disableAnimations: true,
    offscreen: true,
  });
  await app.setWindowSize(1024, 768);
  await desktopExpect(app.getByTestId('edit-upper')).toBeVisible();
});

afterAll(() => app?.close());

const input = (name: string) => app.getByTestId(`edit-${name}`);

async function picture(name: string) {
  return (await input(name).screenshot()).toString('base64');
}

async function tag(name: string) {
  return (await input(name).all())[0].tag;
}

test('an input shows the value JS answers an edit with', async () => {
  await input('upper').type('ab');
  await desktopExpect(input('upper')).toHaveValue('AB');
  await input('upper').type('c');
  await desktopExpect(input('upper')).toHaveValue('ABC');
  await input('fixed').type('x');
  await desktopExpect(input('fixed')).toHaveValue('fixed');
});

test('the caret stays after the typed text when JS formats it', async () => {
  for (const digit of '12345') {
    await input('grouped').type(digit);
    await app.waitForIdle();
  }
  await desktopExpect(input('grouped')).toHaveValue('12,345');
});

test('an input JS clears shows its placeholder from the start', async () => {
  const empty = await picture('message');
  await input('message').type('a message that is wider than its input is');
  await input('message').press('enter');
  await desktopExpect(input('message')).toHaveValue('');
  await input('upper').click();
  await app.waitForIdle();
  expect(await picture('message')).toBe(empty);
});

test('typing goes on after JS sets a text of wider characters', async () => {
  await app.getByTestId('edit-replace').click();
  await desktopExpect(input('replaced')).toHaveValue('日本');
  await input('replaced').press('end');
  await input('replaced').type('x');
  await desktopExpect(input('replaced')).toHaveValue('日本x');
});

test('a text JS sets during a composition waits for its end', async () => {
  await app.compose(await tag('upper'), [{ mark: 'n' }]);
  await app.waitForIdle();
  await app.compose(await tag('upper'), [{ mark: 'ni' }]);
  await app.waitForIdle();
  await desktopExpect(input('upper')).toHaveValue('ni');
  await app.compose(await tag('upper'), [{ commit: 'nib' }]);
  await desktopExpect(input('upper')).toHaveValue('NIB');
});

test('a composition ends when its input loses the focus', async () => {
  await app.compose(await tag('caret-hidden'), [{ mark: 'ka' }]);
  await input('upper').click();
  await input('caret-hidden').press('home');
  await input('caret-hidden').type('x');
  expect(await input('caret-hidden').textContent()).toContain('ka');
});

test('caretHidden hides the caret and nothing else', async () => {
  await input('caret-hidden').press('end');
  await input('caret-hidden').type('!');
  await desktopExpect(input('caret-hidden')).toHaveValue('no caret!');
  const plain = await picture('caret-hidden');
  await input('caret-hidden').press('mod-a');
  expect(await picture('caret-hidden')).not.toBe(plain);
});

test('a read-only input shows its selection', async () => {
  await input('read-only').click();
  const plain = await picture('read-only');
  await input('read-only').press('mod-a');
  expect(await picture('read-only')).not.toBe(plain);
});

async function caretAt(expected: string) {
  await desktopExpect(app.getByTestId('edit-caret')).toHaveText(expected);
}

test('Backspace and the arrows take a whole character', async () => {
  await input('plain').type('a👩‍👩‍👧🇵🇰');
  await input('plain').press('left');
  await caretAt('9-9');
  await input('plain').press('end');
  await input('plain').press('backspace');
  await desktopExpect(input('plain')).toHaveValue('a👩‍👩‍👧');
  await input('plain').press('backspace');
  await desktopExpect(input('plain')).toHaveValue('a');
});

const word = process.platform === 'darwin' ? 'alt' : 'ctrl';

test('words move, select and delete with the modifier keys', async () => {
  await input('plain').type('one two three');
  await input('plain').press(`${word}-left`);
  await caretAt('8-8');
  await input('plain').press(`${word}-shift-left`);
  await caretAt('4-8');
  await input('plain').press(`${word}-shift-left`);
  await caretAt('0-8');
  await input('plain').press('end');
  await input('plain').press(`${word}-backspace`);
  await desktopExpect(input('plain')).toHaveValue('one two ');
});

test('Undo and Redo go back and forth over edits', async () => {
  await input('plain').type('one');
  await app.setClipboardText('\r\ntwo\n');
  await input('plain').press('mod-v');
  await desktopExpect(input('plain')).toHaveValue('one two');
  await input('plain').press('mod-z');
  await desktopExpect(input('plain')).toHaveValue('one');
  await input('plain').press('mod-z');
  await desktopExpect(input('plain')).toHaveValue('');
  await input('plain').press('mod-shift-z');
  await input('plain').press('mod-shift-z');
  await desktopExpect(input('plain')).toHaveValue('one two');
});

test('a double click takes a word', async () => {
  await input('plain').type('hello wonderful world');
  await input('plain').doubleClick();
  await caretAt('6-15');
});

test('a drag after a double click selects whole words', async () => {
  await input('plain').type('hello wonderful world');
  const [{ frame }] = await input('plain').all();
  if (!frame) throw new Error('the input has no frame');
  const y = frame.y + frame.height / 2 + (await app.menuBarState()).inset;
  const middle = { x: frame.x + frame.width / 2, y };
  await app.mouseDown(middle, { clickCount: 2 });
  await app.mouseMove({ x: frame.x + 12, y }, { button: 'left' });
  await app.mouseUp({ x: frame.x + 12, y });
  await caretAt('0-15');
});

test('the caret follows the wrapped rows of a multiline input', async () => {
  await input('wrapped').type('aaaa bbbb cccc dddd eeee');
  // On macOS, Home goes to the start of the text.
  await input('wrapped').press(
    process.platform === 'darwin' ? 'mod-left' : 'home',
  );
  const caret = app.getByTestId('edit-caret');
  const lastRow = Number((await caret.textContent()).split('-')[0]);
  expect(lastRow).toBeGreaterThan(9);
  await input('wrapped').press('up');
  const rowAbove = Number((await caret.textContent()).split('-')[0]);
  expect(rowAbove).toBeLessThan(lastRow);
  await input('wrapped').press('down');
  await caretAt(`${lastRow}-${lastRow}`);
  await input('wrapped').press('mod-a');
  const height = Number(await app.getByTestId('edit-height').textContent());
  // Two rows or more; a row is 1.19 to 1.5 times the font size.
  expect(height).toBeGreaterThan(2 * 16 * 1.1);
});

test('a blank line is as tall as the others', async () => {
  const [lines] = await app.query('testID', 'edit-blank-lines', true);
  expect(lines.frame.height).toBeGreaterThan(3 * 16);
});

test('a press goes to the nested Text under it', async () => {
  const pressed = app.getByTestId('edit-pressed');
  await app.getByTestId('edit-link-text').click();
  await desktopExpect(pressed).toHaveText('link');
});

test('a secure input draws bullets and keeps its text off the clipboard', async () => {
  await input('secure').type('iiii');
  await input('secure-other').type('WWWW');
  await input('upper').click();
  await app.waitForIdle();
  const secure = await picture('secure');
  expect(secure).toBe(await picture('secure-other'));

  await app.setClipboardText('before');
  await input('secure').press('mod-a');
  await input('secure').press('mod-c');
  await input('secure').press('mod-x');
  expect(await app.clipboardText()).toBe('before');
  await desktopExpect(input('secure')).toHaveValue('iiii');

  await app.getByTestId('edit-secure-toggle').click();
  await input('upper').click();
  await app.waitForIdle();
  expect(await picture('secure')).not.toBe(secure);
  await app.getByTestId('edit-secure-toggle').click();
  await input('upper').click();
  await app.waitForIdle();
  expect(await picture('secure')).toBe(secure);
});

test('setSelection selects a part of the text', async () => {
  await input('plain').type('a日本語b');
  await input('select').click();
  await desktopExpect(app.getByTestId('edit-caret')).toHaveText('1-3');
  await input('plain').press('backspace');
  await desktopExpect(input('plain')).toHaveValue('a語b');
});

test('TextInput.State knows the focused input', async () => {
  await input('select').click();
  await app.waitForIdle();
  await input('focused').click();
  await desktopExpect(input('focused')).toHaveText('focused plain');
});

test('an underline is drawn in its own colour', async () => {
  const shot = PNG.sync.read(await input('link-text').screenshot());
  let red = 0;
  for (let at = 0; at < shot.data.length; at += 4) {
    const [r, g, b] = shot.data.subarray(at, at + 3);
    if (r > 200 && g < 100 && b < 100) red += 1;
  }
  expect(red).toBeGreaterThan(50);
});
