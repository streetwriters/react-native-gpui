import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { PNG } from 'pngjs';

const pixelmatch: (
  img1: Uint8Array,
  img2: Uint8Array,
  output: Uint8Array,
  width: number,
  height: number,
  options?: { threshold?: number },
) => number = require('pixelmatch');

export type Match = {
  tag: number;
  component: string;
  testID: string;
  text: string;
  role: string;
  label: string;
  frame: { x: number; y: number; width: number; height: number };
  visible: boolean;
  enabled: boolean;
  state: { disabled: boolean; selected: boolean; checked?: boolean | string };
};

type DriverResponse = {
  id: number;
  result?: unknown;
  error?: { message?: string };
};

export type LaunchOptions = {
  executable?: string;
  bundle?: string;
  /**
   * Launch with a hidden, unfocused window (faster, and it keeps the
   * developer's focus on the terminal). `RN_GPUI_TEST_HEADED=1` — set by
   * `npm run test:e2e -- --headed` — overrides this so windows are visible.
   */
  offscreen?: boolean;
  idleOptions?: IdleOptions;
  initialProps?: Record<string, unknown>;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  logFile?: string;
  disableAnimations?: boolean;
};

export type ScreenshotOptions = {
  threshold?: number;
  maxDiffPixels?: number;
};

export type Sides = {
  left: number;
  top: number;
  right: number;
  bottom: number;
};

export type TextFragmentProps = {
  text: string;
  fontFamily: string;
  fontSize: number;
  fontWeight: number;
  italic: boolean;
  /** `0xAARRGGBB`. */
  color: number;
  /** In points, `0` for the font's own. */
  lineHeight: number;
  letterSpacing: number;
  underline: boolean;
  strikethrough: boolean;
  /** 0 none, 1 uppercase, 2 lowercase, 3 capitalize. */
  textTransform: number;
};

export type NodeProps = {
  tag: number;
  component: string;
  testID: string;
  text: string;
  paragraphFragments: TextFragmentProps[];
  borderWidths: Sides;
  /** `0xAARRGGBB` per side, `0` for none. */
  borderColors: Sides;
  /** 0 solid, 1 dotted, 2 dashed, left, top, right, bottom. */
  borderStyles: number[];
  borderRadii: {
    topLeft: number;
    topRight: number;
    bottomRight: number;
    bottomLeft: number;
  };
  boxShadows: {
    offsetX: number;
    offsetY: number;
    blurRadius: number;
    spreadDistance: number;
    color: number;
    inset: boolean;
  }[];
  /** The first non-empty fragment's color, `null` for a node with no text. */
  textColor: number | null;
  textAlign: number | null;
  numberOfLines: number | null;
  outlineColor: number;
  outlineOffset: number;
  outlineWidth: number;
  opacity: number;
  /** The background it paints with, the state styles that hold applied. */
  backgroundColor: number;
  /** The background without state styles. */
  baseBackgroundColor: number;
  /** Opacity without state styles; `opacity` has them applied. */
  baseOpacity: number;
  /** The state styles that hold, in layering order: `focus`, `focusVisible`, `groupHover`, `hover`, `dragOver`, `groupActive`, `active`. */
  states: string[];
  transform: number[];
  frame: { x: number; y: number; width: number; height: number } | null;
  renderCount: number;
  imageUri: string | null;
  imageResizeMode: string | null;
  scrollStrategy: string | null;
  selection: { start: number; end: number } | null;
  inputScrollX: number | null;
  [key: string]: unknown;
};

export type ClickOptions = {
  button?: 'left' | 'right' | 'middle' | 'back' | 'forward';
  clickCount?: number;
  modifiers?: {
    control?: boolean;
    alt?: boolean;
    shift?: boolean;
    platform?: boolean;
    function?: boolean;
  };
};

export type IdleOptions = {
  timeout?: number;
  ignoreUrls?: readonly string[];
  ignore?: ReadonlyArray<
    | 'frames'
    | 'animations'
    | 'gestures'
    | 'js'
    | 'mount'
    | 'timers'
    | 'network'
    | 'images'
    | 'websockets'
    | 'modules'
  >;
};

/** The display test windows open on when there is a secondary one; the main display otherwise. */
const DEFAULT_TEST_DISPLAY = 'secondary';

/**
 * The process id of the frontmost application, or `undefined` where it cannot
 * be told (anywhere but macOS).
 */
export function frontmostApplicationPid(): number | undefined {
  if (process.platform !== 'darwin') return undefined;
  try {
    const asn = execFileSync('lsappinfo', ['front'], {
      encoding: 'utf8',
      timeout: 3000,
    }).trim();
    if (!asn) return undefined;
    const info = execFileSync('lsappinfo', ['info', '-only', 'pid', asn], {
      encoding: 'utf8',
      timeout: 3000,
    });
    const pid = /"pid"=(\d+)/u.exec(info)?.[1];
    return pid === undefined ? undefined : Number(pid);
  } catch {
    return undefined;
  }
}

function backgroundExpected(): boolean {
  if (
    process.env.RN_GPUI_TEST_HEADED === '1' ||
    process.env.RN_GPUI_TEST_REAL_FOCUS === '1'
  )
    return false;
  const value = process.env.RN_GPUI_BACKGROUND;
  return value === undefined || !['', '0', 'false', 'no'].includes(value);
}

export interface WheelOptions {
  /** Scrolls by lines, as a mouse wheel notch does, instead of pixels, as a trackpad does. */
  lines?: boolean;
  modifiers?: {
    shift?: boolean;
    control?: boolean;
    alt?: boolean;
    platform?: boolean;
  };
}

export class DesktopApp {
  readonly logs: string[];
  readonly logFile: string;
  /**
   * Display scale factor reported by the window (`hello` handshake). Screenshot
   * baselines are rasterized at this scale, so they are stored per scale: the
   * same window captures twice as many pixels on a Retina display as it does on
   * a 1x display.
   */
  scale = 1;
  /**
   * Whether the driver's platform backend implements `render_to_image`,
   * reported by the `hello` handshake. Falls back to the Apple-only check for
   * older binaries that do not send the field.
   */
  capture = process.platform === 'darwin';
  private readonly process: ChildProcess;
  private readonly socket: WebSocket;
  private readonly token: string;
  private idleOptions: IdleOptions = {};
  private readonly allowedErrors: RegExp[] = [
    // A virtual X11 display has no mouse.
    /Found no xinput mouse pointers/u,
  ];
  /** Byte offset of the log already judged by `assertNoErrors`. */
  private assertedLogLength: number | undefined;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  private constructor(
    process: ChildProcess,
    socket: WebSocket,
    token: string,
    logs: string[],
    logFile: string,
  ) {
    this.process = process;
    this.socket = socket;
    this.token = token;
    this.logs = logs;
    this.logFile = logFile;
    socket.addEventListener('message', event => {
      const response = JSON.parse(String(event.data)) as DriverResponse;
      const pending = this.pending.get(response.id);
      if (!pending) return;
      this.pending.delete(response.id);
      clearTimeout(pending.timer);
      if (response.error) pending.reject(new Error(response.error.message));
      else if (
        response.result &&
        typeof response.result === 'object' &&
        'error' in response.result
      ) {
        pending.reject(new Error(String(response.result.error)));
      } else pending.resolve(response.result);
    });
    socket.addEventListener('close', () => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error('GPUI test-driver connection closed'));
      }
      this.pending.clear();
    });
  }

  get pid(): number | undefined {
    return this.process.pid;
  }

  /**
   * Whether the platform backend implements `render_to_image` (capture is used
   * by visual baselines and screenshot smoke checks). The driver reports this
   * in the `hello` handshake.
   */
  get captureSupported(): boolean {
    return this.capture;
  }

  /**
   * Whether native accessibility nodes can be resolved by testID. macOS uses
   * the AppKit probe; on Linux the AT-SPI bus has to be enabled, which the e2e
   * runner does and reports through `RN_GPUI_TEST_NATIVE_A11Y`; on Windows the
   * AccessKit UIA adapter activates by itself when a client asks for the tree,
   * and the runner reports the same variable.
   */
  get nativeA11ySupported(): boolean {
    if (process.platform === 'darwin') return true;
    if (process.platform === 'linux')
      return process.env.RN_GPUI_TEST_NATIVE_A11Y !== '0';
    if (process.platform === 'win32')
      return process.env.RN_GPUI_TEST_NATIVE_A11Y !== '0';
    return false;
  }

  static async launch(options: LaunchOptions): Promise<DesktopApp> {
    options = {
      ...options,
      bundle: options.bundle ?? process.env.RN_GPUI_TEST_BUNDLE,
    };
    const token = randomBytes(24).toString('hex');
    const logFile =
      options.logFile ??
      path.join(
        os.tmpdir(),
        `rn-gpui-test-${randomBytes(6).toString('hex')}.log`,
      );
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const logDescriptor = fs.openSync(logFile, 'w');
    const executable = options.executable ?? process.env.RN_GPUI_TEST_BINARY;
    if (!executable) {
      fs.closeSync(logDescriptor);
      throw new Error(
        'Provide executable or RN_GPUI_TEST_BINARY; build with run-desktop --features test-driver --no-launch',
      );
    }
    const bundlePath =
      options.bundle ??
      options.env?.RN_GPUI_BUNDLE ??
      process.env.RN_GPUI_BUNDLE;
    const frontmostBefore = frontmostApplicationPid();
    // RN_GPUI_TEST_TIMING=1 prints where each launch spends its time, to find
    // slow phases on a CI runner without a profiler.
    const phases: [string, number][] = [];
    const launchStart = performance.now();
    const mark = (phase: string) =>
      phases.push([phase, Math.round(performance.now() - launchStart)]);
    const child = spawn(executable, options.args ?? [], {
      env: {
        ...process.env,
        ...(bundlePath
          ? {
              RN_GPUI_BUNDLE: path.resolve(bundlePath),
              RN_GPUI_ASSETS_DIR: path.join(
                path.dirname(path.resolve(bundlePath)),
                'assets/assets',
              ),
            }
          : {}),
        ...(bundlePath && !process.env.RN_GPUI_DEV_PORT
          ? { RN_GPUI_DEV_PORT: '1' }
          : {}),
        ...options.env,
        ...(options.initialProps
          ? { RN_GPUI_TEST_INITIAL_PROPS: JSON.stringify(options.initialProps) }
          : {}),
        ...(options.offscreen && process.env.RN_GPUI_TEST_HEADED !== '1'
          ? { RN_GPUI_TEST_OFFSCREEN: '1' }
          : {}),
        RN_GPUI_TEST_DRIVER: '1',
        RN_GPUI_TEST_DRIVER_TOKEN: token,
        ...(process.env.RN_GPUI_TEST_DISPLAY === undefined &&
        options.env?.RN_GPUI_TEST_DISPLAY === undefined
          ? { RN_GPUI_TEST_DISPLAY: DEFAULT_TEST_DISPLAY }
          : {}),
        ...(process.env.RN_GPUI_TEST_SCALE_FACTOR === undefined &&
        options.env?.RN_GPUI_TEST_SCALE_FACTOR === undefined
          ? { RN_GPUI_TEST_SCALE_FACTOR: '2' }
          : {}),
        ...((process.env.RN_GPUI_TEST_HEADED === '1' ||
          process.env.RN_GPUI_TEST_REAL_FOCUS === '1') &&
        process.env.RN_GPUI_BACKGROUND === undefined
          ? { RN_GPUI_BACKGROUND: '0' }
          : {}),
      },
      detached: true,
      stdio: ['ignore', logDescriptor, logDescriptor],
    });
    fs.closeSync(logDescriptor);
    child.unref();
    const logs: string[] = [];
    const timeout = options.timeout ?? 30_000;
    let port: number;
    try {
      port = await waitForPort(
        child,
        () => fs.readFileSync(logFile, 'utf8'),
        logs,
        timeout,
      );
    } catch (error) {
      child.kill('SIGTERM');
      throw error;
    }
    mark('port');
    let socket: WebSocket;
    try {
      socket = await connect(port, timeout);
    } catch (error) {
      child.kill('SIGTERM');
      throw error;
    }
    logs.push(fs.readFileSync(logFile, 'utf8'));
    const app = new DesktopApp(child, socket, token, logs, logFile);
    let hello: { protocol?: number; scale?: number; capture?: boolean };
    try {
      hello = (await app.request('hello')) as {
        protocol?: number;
        scale?: number;
        capture?: boolean;
      };
    } catch (error) {
      await app.close();
      throw error;
    }
    if (hello.protocol !== 1) {
      await app.close();
      throw new Error(
        `GPUI test-driver protocol mismatch (received ${hello.protocol ?? 'none'}); rebuild the app with --features test-driver`,
      );
    }
    mark('hello');
    app.scale =
      typeof hello.scale === 'number' && hello.scale > 0 ? hello.scale : 1;
    if (typeof hello.capture === 'boolean') app.capture = hello.capture;
    if (options.idleOptions) app.setIdleOptions(options.idleOptions);
    if (options.disableAnimations) await app.setAnimationsEnabled(false);
    try {
      await app.waitForIdle({ timeout });
    } catch (error) {
      await app.close();
      throw error;
    }
    mark('idle');
    if (process.env.RN_GPUI_TEST_TIMING === '1')
      console.log(
        `[launch timing] ${phases.map(([name, ms]) => `${name}=${ms}ms`).join(' ')}`,
      );
    if (backgroundExpected() && child.pid !== undefined) {
      const frontmost = frontmostApplicationPid();
      if (frontmost !== undefined && frontmost === child.pid) {
        await app.close();
        throw new Error(
          `the test app became the frontmost application (pid ${child.pid}; it was ${frontmostBefore ?? 'unknown'} before the launch). A test run must stay in the background.`,
        );
      }
    }
    (
      globalThis as typeof globalThis & {
        __RN_GPUI_REGISTER_TEST_APP__?: (app: DesktopApp) => void;
      }
    ).__RN_GPUI_REGISTER_TEST_APP__?.(app);
    return app;
  }

  private request<T = unknown>(
    method: string,
    params: object = {},
    timeoutMs = 10_000,
  ): Promise<T> {
    if (this.socket.readyState !== WebSocket.OPEN)
      return Promise.reject(new Error('GPUI test-driver connection is closed'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: value => resolve(value as T),
        reject,
        timer: setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`GPUI test-driver request timed out: ${method}`));
        }, timeoutMs),
      });
      this.socket.send(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          method,
          params: { ...params, token: this.token },
        }),
      );
    });
  }

  getByTestId(testID: string): Locator {
    return new Locator(this, 'testID', testID, true);
  }

  getByText(text: string, options: { exact?: boolean } = {}): Locator {
    return new Locator(this, 'text', text, options.exact ?? true);
  }

  getByRole(role: string, options: { name?: string } = {}): Locator {
    return new Locator(this, 'role', role, true, options.name);
  }

  getByLabel(label: string): Locator {
    return new Locator(this, 'label', label, true);
  }

  async tree(): Promise<unknown> {
    return this.request('tree');
  }

  async screenshot(tag?: number): Promise<Buffer> {
    const result = await this.request<{ png: string; error?: string }>(
      'screenshot',
      tag === undefined ? {} : { tag },
    );
    if (result.error) throw new Error(result.error);
    return Buffer.from(result.png, 'base64');
  }

  /**
   * The window as the compositor shows it, native views included (macOS). The
   * window must be on screen, so launch without `offscreen`. `png` is in pixels;
   * `scale` converts the viewport's logical size to it.
   */
  async compositeScreenshot(): Promise<{
    png: Buffer;
    width: number;
    height: number;
    scale: number;
    viewport: { width: number; height: number };
  }> {
    const result = await this.request<{
      png: string;
      width: number;
      height: number;
      scale: number;
      viewport: { width: number; height: number };
      error?: string;
    }>('compositeCapture', {});
    if (result.error) throw new Error(result.error);
    return { ...result, png: Buffer.from(result.png, 'base64') };
  }

  setIdleOptions(options: IdleOptions): void {
    this.idleOptions = options;
  }

  /**
   * The performance counters: how much work host
   * components and native surfaces cost, as counts a test can assert exactly.
   * `reset` zeroes them after reading, so a test measures a single action.
   */
  async hostCounters(options: { reset?: boolean } = {}): Promise<{
    /** Lookups in the Rust registry: one per host component node created. */
    hostRegistryLookups: number;
    /**
     * Lookups in the C++ table: one per mount op, once any host component is
     * registered. A lock-free search of a few entries; reported, not zero.
     */
    hostEntryLookups: number;
    nativeSurfaceWalkNodes: number;
    hostPropsBytesCopied: number;
    hostUpdateCalls: number;
    hostReportsDelivered: number;
    /** Operations applied to native trees, and the microseconds spent applying them and building their elements. */
    nativeOpsApplied: number;
    nativeApplyMicros: number;
    nativeRenderMicros: number;
    /** Native components made by `create`, and taken from the pool of removed ones instead. */
    nativeInstancesCreated: number;
    nativeInstancesRecycled: number;
  }> {
    return this.request('hostCounters', { reset: options.reset ?? false });
  }

  /**
   * The OS views hosted by `nativeSurface` components that have been painted:
   * the bounds core last gave each one, in logical pixels, whether it is
   * shown, and (macOS) what the view itself reports.
   */
  async nativeSurfaces(): Promise<
    Array<{
      tag: number;
      testID: string;
      visible: boolean;
      /** Scene operations painted onto the GPUI surface above this view. */
      aboveOps: number;
      /** Scene operations painted onto the base surface, below every view. */
      baseOps: number;
      bounds: { x: number; y: number; width: number; height: number } | null;
      view: {
        width: number;
        height: number;
        attached: boolean;
        hidden: boolean;
        /** The layer's background as RGBA components, empty when unset. */
        background: number[];
      } | null;
    }>
  > {
    const { surfaces } = await this.request<{ surfaces: never[] }>(
      'nativeSurfaces',
      {},
    );
    return surfaces;
  }

  /** How many GPUI surfaces the window composes: two, plus one per native view. */
  async compositionLayerCount(): Promise<number> {
    const { count } = await this.request<{ count: number }>(
      'compositionLayers',
      {},
    );
    return count;
  }

  async idleStatus(
    options: Pick<IdleOptions, 'ignore' | 'ignoreUrls'> = {},
  ): Promise<{
    idle: boolean;
    stableFrames: number;
    busySources: Array<{ source: string; detail: string }>;
    trackedSources: string[];
    untrackedSources: string[];
  }> {
    return this.request('idleStatus', {
      ignore: options.ignore ?? this.idleOptions.ignore ?? [],
      ignoreUrls: options.ignoreUrls ?? this.idleOptions.ignoreUrls ?? [],
    });
  }

  async waitForIdle(options: IdleOptions = {}): Promise<void> {
    const timeout = options.timeout ?? this.idleOptions.timeout ?? 5_000;
    const ignore = options.ignore ?? this.idleOptions.ignore ?? [];
    const ignoreUrls = options.ignoreUrls ?? this.idleOptions.ignoreUrls ?? [];
    let result: {
      idle: boolean;
      stableFrames: number;
      busySources: Array<{ source: string; detail: string }>;
      untrackedSources: string[];
    };
    try {
      result = await this.request(
        'waitForIdle',
        { timeout, ignore, ignoreUrls },
        Math.min(35_000, timeout + 1_000),
      );
    } catch (error) {
      if (!String(error).includes('timed out')) throw error;
      throw new Error(
        `${(error as Error).message}; ${await this.describeStall(ignore, ignoreUrls)}`,
      );
    }
    if (!result.idle)
      throw new Error(
        `GPUI did not become idle after ${timeout} ms; busy: ${
          (result.busySources ?? [])
            .map(source => `${source.source}: ${source.detail}`)
            .join(', ') || `${result.stableFrames ?? 0}/2 stable frames`
        }; untracked: ${(result.untrackedSources ?? []).join(', ')}`,
      );
  }

  /** What the app was doing when it did not answer a request: its idle status if it answers one now, and the end of its log. */
  private async describeStall(
    ignore: readonly string[],
    ignoreUrls: readonly string[],
  ): Promise<string> {
    let status: string;
    try {
      const idle = await this.request<{
        busySources?: Array<{ source: string; detail: string }>;
        stableFrames?: number;
      }>('idleStatus', { ignore, ignoreUrls }, 3_000);
      status = `idleStatus answers; busy: ${
        (idle.busySources ?? [])
          .map(source => `${source.source}: ${source.detail}`)
          .join(', ') || `${idle.stableFrames ?? 0}/2 stable frames`
      }`;
    } catch {
      status = 'idleStatus does not answer either (the main thread is stalled)';
    }
    const tail = this.readLogs().trimEnd().split('\n').slice(-12).join('\n');
    return `${status}\nlast app log lines:\n${tail}`;
  }

  async setAnimationsEnabled(enabled: boolean): Promise<void> {
    await this.request('setAnimationsEnabled', { enabled });
  }

  async setWindowSize(width: number, height: number): Promise<void> {
    await this.request('setWindowSize', { width, height });
  }

  async getWindowBounds(): Promise<{
    x: number;
    y: number;
    width: number;
    height: number;
    hidden: boolean;
  }> {
    return this.request('getWindowBounds');
  }

  async getWindowSize(): Promise<{ width: number; height: number }> {
    return this.request('getWindowSize');
  }

  async reload(): Promise<void> {
    const reply = (await this.request('reload')) as {
      generation?: number;
    } | null;
    // The driver reports the React instance a tree belongs to, so the wait can
    // be for *that* instance rather than for a shape of tree. The old code
    // waited for the tree to go empty and then refill; a reload that tore down
    // and remounted between two polls skipped the first step, so the loop ran to
    // its 30-second deadline before going on. A fast machine is where that
    // happens, which is exactly where it is least acceptable.
    const before = reply?.generation;
    if (typeof before !== 'number') {
      // A driver that predates the field. Fall back to the old bracket, but
      // bounded: if the tree never goes empty there is nothing to wait for, and
      // 30 seconds of silence tells a caller nothing.
      await this.waitForReloadWithoutGeneration();
      return;
    }
    await this.waitForGenerationAfter(before);
    await this.waitForIdle({ timeout: 30000 });
  }

  /**
   * Waits until the tree reports a React instance newer than `generation` and is
   * non-empty. The generation changes when the replacement instance is created,
   * which happens before anything it mounts, so a non-empty tree observed
   * afterwards cannot be the old instance's.
   */
  private async waitForGenerationAfter(generation: number): Promise<void> {
    const deadline = Date.now() + 30_000;
    let lastSeen = generation;
    while (Date.now() < deadline) {
      const tree = (await this.tree()) as {
        generation?: number;
        children?: unknown[];
      } | null;
      if (typeof tree?.generation === 'number') {
        lastSeen = tree.generation;
        if (tree.generation > generation && tree.children?.length) {
          return;
        }
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(
      `the app did not mount a new React instance within 30s after reload ` +
        `(generation stayed at ${lastSeen}, expected above ${generation})`,
    );
  }

  /**
   * The pre-generation fallback: wait for the tree to empty and then refill,
   * both within a short bound so a reload that is simply fast does not stall.
   */
  private async waitForReloadWithoutGeneration(): Promise<void> {
    const deadline = Date.now() + 5_000;
    let sawTeardown = false;
    while (Date.now() < deadline) {
      const tree = (await this.tree()) as { children?: unknown[] } | null;
      if (!tree?.children?.length) {
        sawTeardown = true;
      } else if (sawTeardown) {
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    await this.waitForIdle({ timeout: 30000 });
  }

  /** Delivers `url` as if the OS had opened one of the app's URL schemes. */
  async openUrl(url: string): Promise<void> {
    await this.request('openUrl', { url });
  }

  /** Whether the macOS share picker is on screen. */
  async shareOpen(): Promise<boolean> {
    const result = (await this.request('shareOpen')) as { open: boolean };
    return result.open;
  }

  /** The view rectangle the share sheet was last shown relative to. */
  async shareAnchor(): Promise<{
    x: number;
    y: number;
    width: number;
    height: number;
    flipped: boolean;
  } | null> {
    const result = (await this.request('shareOpen')) as {
      anchor: {
        x: number;
        y: number;
        width: number;
        height: number;
        flipped: boolean;
      } | null;
    };
    return result.anchor;
  }

  /**
   * Makes the share picker report what the OS reports: the service chosen, by
   * its `NSSharingServiceName`, or a dismissal when `service` is omitted.
   */
  async shareChoose(service?: string): Promise<boolean> {
    const result = (await this.request('shareChoose', { service })) as {
      sent: boolean;
    };
    return result.sent;
  }

  /** The alert on screen, or `null`. On macOS this is the native sheet unless
   * `RN_GPUI_ALERT_DIALOG` is set; elsewhere it is the app's dialog window. */
  async alertState(): Promise<{
    title: string;
    buttons: string[];
    fields: string[];
  } | null> {
    return this.request('alertState');
  }

  /** Types `texts` into the alert's fields and presses button `button`. */
  async alertRespond(button: number, texts: string[] = []): Promise<boolean> {
    const result = (await this.request('alertRespond', { button, texts })) as {
      responded: boolean;
    };
    return result.responded;
  }

  /** Sends Escape to the native alert. */
  async alertEscape(): Promise<boolean> {
    const result = (await this.request('alertEscape')) as { sent: boolean };
    return result.sent;
  }

  /**
   * Makes a window active or inactive as far as the app can tell, without
   * asking the operating system, so a test does not depend on which application
   * is in front. The window ignores real activation changes afterwards.
   */
  /**
   * Makes scrollers legacy (always shown, taking room from the content) or
   * overlay, as a change of the system's scroller style does.
   */
  async setScrollerStyle(style: 'legacy' | 'overlay'): Promise<void> {
    await this.request('setScrollerStyle', { legacy: style === 'legacy' });
  }

  async setWindowActive(windowId: number, active = true): Promise<void> {
    await this.request('setWindowActive', { windowId, active });
  }

  async focusWindow(): Promise<void> {
    await this.request('focusWindow');
  }

  /** The foreground, active and focus windows next to this app's window; null off Windows. */
  async focusReadout(): Promise<Record<string, unknown> | null> {
    return (await this.request('focusReadout')) as Record<
      string,
      unknown
    > | null;
  }

  async a11yTree(): Promise<unknown> {
    return this.request('a11yTree');
  }

  async getAppMenu(): Promise<{
    appName: string;
    userSet: boolean;
    items: unknown[];
  }> {
    return this.request('getAppMenu');
  }

  async triggerMenuItem(id: string): Promise<void> {
    await this.request('triggerMenuItem', { id });
    await this.waitForIdle();
  }

  /**
   * Open the Dev Menu. `idle` is passed through, because the menu can
   * be opened while the Perf Monitor is keeping the app from going idle.
   */
  async showDevMenu(idle: IdleOptions = {}): Promise<void> {
    await this.request('showDevMenu');
    await this.waitForIdle(idle);
  }

  async closeDevMenu(): Promise<void> {
    await this.request('closeDevMenu');
    await this.waitForIdle();
  }

  async devMenuState(): Promise<{
    installed: boolean;
    open: boolean;
    items: unknown[];
  }> {
    return this.request('devMenuState');
  }

  async getDevMenu(): Promise<{ items: unknown[] }> {
    return this.request('getDevMenu');
  }

  async devMenuPerform(id: string, idle: IdleOptions = {}): Promise<void> {
    await this.request('devMenuPerform', { id });
    await this.waitForIdle(idle);
  }

  async menuBarState(): Promise<{
    enabled: boolean;
    inset: number;
    titles: string[];
  }> {
    return this.request('menuBarState');
  }

  /** macOS: the titles of the system menu bar's items that show an image. */
  async menuBarIcons(): Promise<string[]> {
    const result = await this.request<{ titles: string[] }>('menuBarIcons');
    return result.titles;
  }

  async openMenuBarMenu(title: string): Promise<boolean> {
    const result = await this.request<{ opened: boolean }>('openMenuBarMenu', {
      title,
    });
    await this.waitForIdle();
    return result.opened;
  }

  async clipboardText(): Promise<string | null> {
    const result = await this.request<{ text: string | null }>('clipboardText');
    return result.text;
  }

  async setClipboardText(text: string): Promise<void> {
    await this.request('setClipboardText', { text });
  }

  async contextMenuPresenter(): Promise<{ presenter: string }> {
    return this.request('contextMenuPresenter');
  }

  async gpuiMenuState(): Promise<{ open: boolean; items?: unknown[] }> {
    return this.request('gpuiMenuState');
  }

  async selectGpuiMenuItem(id: string): Promise<boolean> {
    const result = await this.request<{ selected: boolean }>(
      'selectGpuiMenuItem',
      { id },
    );
    await this.waitForIdle();
    return result.selected;
  }

  async dismissGpuiMenu(): Promise<boolean> {
    const result = await this.request<{ dismissed: boolean }>(
      'dismissGpuiMenu',
    );
    await this.waitForIdle();
    return result.dismissed;
  }

  async trayInstall(options: Record<string, unknown> = {}): Promise<unknown> {
    return this.request('trayInstall', options);
  }

  async trayState(): Promise<{
    installed: boolean;
    id?: string;
    popover?: number | null;
    clicks?: number;
    hasMenu?: boolean;
    menuItems?: unknown[];
    title?: string | null;
    icon?: { width: number; height: number; template: boolean } | null;
  }> {
    return this.request('trayState');
  }

  async trayClick(
    rect: {
      x?: number;
      y?: number;
      width?: number;
      height?: number;
      button?: string;
    } = {},
  ): Promise<unknown> {
    return this.request('trayClick', rect);
  }

  /**
   * One window's state, by the id `listWindows` or `trayState` gives it. Bounds
   * are in points, like the main window's.
   */
  /** The displays the operating system has, in the app's coordinates, main first. */
  async displays(): Promise<
    {
      primary: boolean;
      bounds: { x: number; y: number; width: number; height: number };
      visibleBounds: { x: number; y: number; width: number; height: number };
      /** Device pixels per point, `null` where the platform cannot say. */
      scaleFactor: number | null;
    }[]
  > {
    return this.request('displays');
  }

  /**
   * The work the window's layout and paint did since `reset` was last passed:
   * frames, layout nodes created and reused, style writes, measurements, lines
   * shaped, views built and reused, scroll layer repaints and dirtied tiles,
   * and the time each phase took in milliseconds. The times are zero until the
   * first call with `reset: true`; pass it again to start the next interval.
   */
  async layoutStats(
    options: { reset?: boolean } = {},
  ): Promise<Record<string, number>> {
    return this.request('layoutStats', options);
  }

  /** The main window's opacity (macOS), which is 0 while a window that was hidden is revealed. */
  async windowAlpha(): Promise<number | null> {
    return (await this.windowReveal()).alpha;
  }

  /** The opacity, and what made the window opaque after it was shown: `frame` (its first frame was drawn) or `timeout` (no frame came in time), `null` before that. */
  async windowReveal(): Promise<{
    alpha: number | null;
    revealedBy: 'frame' | 'timeout' | null;
  }> {
    return this.request('windowAlpha');
  }

  /**
   * The tooltip the window has set up for the view under the pointer: its text,
   * the view and its frame in the window, and the text of a tooltip the app
   * draws itself once it shows (`mode` is `native` when the system draws it).
   */
  async tooltip(): Promise<{
    mode: 'native' | 'drawn';
    tag: number | null;
    text: string | null;
    rect: [number, number, number, number] | null;
    drawn: string | null;
    ownerText: string | null;
    trackingAreas: number;
  }> {
    return this.request('tooltip');
  }

  /** The titles of the Dock menu's items (macOS). */
  async dockMenu(): Promise<string[]> {
    return (await this.request<{ titles: string[] }>('dockMenu')).titles;
  }

  /** Chooses an item of the Dock menu by its position, as a click would (macOS). */
  async pressDockMenuItem(index: number): Promise<void> {
    await this.request('dockMenuPress', { index });
  }

  async windowState(windowId: number): Promise<{
    windowId: number;
    bounds: { x: number; y: number; width: number; height: number };
    isMaximized: boolean;
    isFullscreen: boolean;
    isFocused: boolean;
    isMinimized: boolean;
    isVisible: boolean;
    title: string;
    zoomFactor: number;
    scaleFactor: number;
    /**
     * The OS's own frame for the window, in physical pixels — what a user sees,
     * where `bounds` is what GPUI believes. Windows only; `null` elsewhere.
     */
    nativeFrame: {
      left: number;
      top: number;
      right: number;
      bottom: number;
      visible: boolean;
    } | null;
  }> {
    return this.request('windowState', { windowId });
  }

  async trayHide(): Promise<unknown> {
    return this.request('trayHide');
  }

  async trayDestroy(): Promise<unknown> {
    return this.request('trayDestroy');
  }

  async getPerfMonitor(): Promise<{
    enabled: boolean;
    uiFps: number;
    jsFps: number;
    memoryBytes: number;
    mountedViews: number;
    lastMountMs: number;
  }> {
    return this.request('getPerfMonitor');
  }

  async getContextMenu(): Promise<{
    items: unknown[];
    x: number;
    y: number;
    shown: number;
  } | null> {
    return this.request('getContextMenu');
  }

  /**
   * Choose an item in the fake context menu. `idle` is passed through, because
   * an item can turn on something that keeps the app from going idle (the Perf
   * Monitor).
   */
  async selectContextMenuItem(
    id: string,
    idle: IdleOptions = {},
  ): Promise<boolean> {
    const result = await this.request<{ selected: boolean }>(
      'selectContextMenuItem',
      { id },
    );
    await this.waitForIdle(idle);
    return result.selected;
  }

  async dismissContextMenu(): Promise<boolean> {
    const result = await this.request<{ dismissed: boolean }>(
      'dismissContextMenu',
    );
    await this.waitForIdle();
    return result.dismissed;
  }

  async windowClose(
    windowId: number,
    force = false,
    idle: IdleOptions = {},
  ): Promise<void> {
    await this.request('windowClose', { windowId, force });
    await this.waitForIdle(idle);
  }

  /**
   * Close a window the way the platform's close button does: the registry entry
   * goes away, the surface stops and `windowClosed` fires, but the veto path is
   * skipped (the OS already decided).
   */
  /**
   * Does what the window's close button does first when a Modal is shown:
   * asks the Modal to close, as `onRequestClose`. Whether one was shown.
   */
  async modalCloseRequest(): Promise<boolean> {
    const result = await this.request<{ handled: boolean }>(
      'modalCloseRequest',
    );
    return result.handled;
  }

  async osCloseWindow(windowId: number): Promise<boolean> {
    const result = await this.request<{ closed: boolean }>('osCloseWindow', {
      windowId,
    });
    await this.waitForIdle();
    return result.closed;
  }

  /**
   * What clicking the Dock icon does on macOS: bring back a hidden window, or
   * open the main component again when every window was closed.
   */
  async reopen(): Promise<{
    windows: { windowId: number; component: string; role: string }[];
  }> {
    const result = await this.request<{
      windows: { windowId: number; component: string; role: string }[];
    }>('appReopen');
    await this.waitForIdle();
    return result;
  }

  async listWindows(): Promise<{
    windows: { windowId: number; component: string; role: string }[];
  }> {
    return this.request('listWindows');
  }

  async a11yNode(identifier: string): Promise<{
    name: string;
    role: string;
    hint: string;
    enabled: boolean;
  } | null> {
    await this.a11yTree();
    return this.request('a11yNode', { identifier });
  }

  /**
   * What the renderer has for a node: its text and the style of each fragment,
   * border widths, colors, styles and radii per side, box shadows, outline,
   * opacity, background and text color, and its frame. Colors are `0xAARRGGBB`
   * numbers, `0` for none. See the package README.
   */
  async getProps(tag: number): Promise<NodeProps> {
    return this.request('getProps', { tag });
  }

  allowErrors(pattern: RegExp): void {
    this.allowedErrors.push(pattern);
  }

  readLogs(): string {
    return fs.readFileSync(this.logFile, 'utf8');
  }

  /**
   * Fails when the app logged an error line since the previous check.
   *
   * The whole log is read every time, but only the tail added since the last
   * call is judged. The e2e harness keeps one `DesktopApp` per file and checks
   * it after every test, and an app's shutdown writes its last lines after the
   * test that closed it finished; comparing the whole file would attribute
   * those lines to whichever unrelated test ran next. Errors from the first
   * lines — before any check — are still reported, so nothing is hidden.
   */
  assertNoErrors(): void {
    const text = this.readLogs();
    const start = this.assertedLogLength ?? 0;
    this.assertedLogLength = text.length;
    const errors = text
      .slice(start)
      .split('\n')
      .filter(
        line =>
          /\bERROR\b|console\.error|\[error\]/u.test(line) &&
          !this.allowedErrors.some(pattern => {
            pattern.lastIndex = 0;
            return pattern.test(line);
          }),
      );
    if (errors.length)
      throw new Error(`App logged unexpected errors:\n${errors.join('\n')}`);
  }

  async saveArtifacts(directory: string): Promise<void> {
    fs.mkdirSync(directory, { recursive: true });
    fs.copyFileSync(this.logFile, path.join(directory, 'app.log'));
    for (const [name, capture] of [
      [
        'tree.json',
        async () => Buffer.from(JSON.stringify(await this.tree(), null, 2)),
      ],
      [
        'a11y.json',
        async () => Buffer.from(JSON.stringify(await this.a11yTree(), null, 2)),
      ],
      ['screenshot.png', () => this.screenshot()],
    ] as const) {
      try {
        fs.writeFileSync(path.join(directory, name), await capture());
      } catch (error) {
        fs.writeFileSync(
          path.join(directory, name + '.error.txt'),
          String(error),
        );
      }
    }
  }

  async close(): Promise<void> {
    this.socket.close();
    if (this.process.exitCode !== null || this.process.signalCode !== null)
      return;
    this.process.kill('SIGTERM');
    await new Promise<void>(resolve => {
      const timeout = setTimeout(() => {
        this.process.kill('SIGKILL');
        resolve();
      }, 3000);
      this.process.once('exit', () => {
        clearTimeout(timeout);
        resolve();
      });
    });
  }

  disconnect(): void {
    this.socket.close();
    this.process.unref();
  }

  async query(
    by: string,
    value: string,
    exact = false,
    name?: string,
    within?: number,
  ): Promise<Match[]> {
    return this.request<Match[]>('query', { by, value, exact, name, within });
  }

  async click(tag: number, options: ClickOptions = {}): Promise<void> {
    await this.request('click', { tag, ...options });
  }

  async hover(tag: number): Promise<void> {
    await this.request('hover', { tag });
  }

  /**
   * Scrolls the node under its centre. `drawMs` is how long the frame after the
   * scroll took to draw, `renderedViews` how many node views it rebuilt and
   * `renderedViewsTotal` how many it rebuilt over every one of the `repeat`
   * frames. `repeat` scrolls that many times on consecutive frames; the single
   * frame numbers are the last frame's. `intervalMs` spaces the repeats that far
   * apart, as a touchpad's events are: repeat k goes out `k * intervalMs` after
   * the first, however long the frames in between take to draw (at most 200).
   * The app's timers do not run until the last repeat has gone out.
   */
  async scroll(
    tag: number,
    dx = 0,
    dy = 0,
    repeat = 1,
    phase?: 'started' | 'moved' | 'ended',
    intervalMs = 0,
    options: WheelOptions = {},
  ): Promise<{
    drawMs: number;
    renderedViews: number;
    renderedViewsTotal: number;
    a11yActive: boolean;
  }> {
    const result = (await this.request('scroll', {
      tag,
      dx,
      dy,
      repeat,
      phase,
      intervalMs,
      ...options,
    })) as {
      drawMs?: number;
      renderedViews?: number;
      renderedViewsTotal?: number;
    };
    return {
      drawMs: result?.drawMs ?? 0,
      renderedViews: result?.renderedViews ?? 0,
      renderedViewsTotal: result?.renderedViewsTotal ?? 0,
      a11yActive: (result as { a11yActive?: boolean })?.a11yActive ?? false,
    };
  }

  /**
   * A trackpad pinch over the node's centre: `delta` is the magnification
   * change, as the platform reports it (0.1 is a 10% zoom in), and `phase`
   * brackets the gesture.
   */
  async pinch(
    tag: number,
    delta: number,
    phase?: 'started' | 'moved' | 'ended',
    modifiers: WheelOptions['modifiers'] = {},
  ): Promise<void> {
    await this.request('pinch', { tag, delta, phase, modifiers });
  }

  async mouseDown(
    position: { x: number; y: number },
    options: ClickOptions = {},
  ): Promise<void> {
    await this.request('mouseDown', { ...position, ...options });
  }
  async mouseUp(
    position: { x: number; y: number },
    options: ClickOptions = {},
  ): Promise<void> {
    await this.request('mouseUp', { ...position, ...options });
  }
  async mouseMove(
    position: { x: number; y: number },
    options: ClickOptions = {},
  ): Promise<void> {
    await this.request('mouseMove', { ...position, ...options });
  }
  /**
   * Starts dragging files in from the operating system over a window position,
   * or moves a drag that has started.
   */
  async dragFiles(
    paths: string[],
    position: { x: number; y: number },
  ): Promise<void> {
    await this.request('dragFiles', { paths, ...position });
  }

  /** Drops the files being dragged over a window position. */
  async dropFiles(position: { x: number; y: number }): Promise<void> {
    await this.request('dropFiles', position);
  }

  /** Drags the files off the window without dropping them. */
  async dragFilesExit(): Promise<void> {
    await this.request('dragFilesExit');
  }

  async focus(tag: number): Promise<void> {
    await this.request('focus', { tag });
  }

  async press(key: string): Promise<void> {
    await this.request('press', { key });
  }

  /**
   * Runs an input method's steps on a text input: `{ mark }` shows text being
   * composed, `{ commit }` replaces what is composed with final text. Dead keys,
   * Japanese or Chinese composition and the emoji picker all arrive this way.
   */
  async compose(
    tag: number,
    steps: Array<{ mark: string } | { commit: string }>,
  ): Promise<void> {
    const result = await this.request<{ composed: boolean }>('ime', {
      tag,
      steps,
    });
    if (!result.composed) throw new Error('GPUI test driver did not compose');
  }

  async typeText(tag: number, text: string): Promise<void> {
    const result = await this.request<{ typed: boolean }>('type', {
      tag,
      text,
    });
    if (!result.typed) throw new Error('GPUI test driver did not type text');
  }

  async drag(
    fromTag: number,
    toTag: number,
    options: { steps?: number; duration?: number } = {},
  ): Promise<void> {
    const result = await this.request<{ dragged: boolean; steps: number }>(
      'drag',
      { fromTag, toTag, ...options },
    );
    if (!result.dragged)
      throw new Error('GPUI test driver did not complete drag');
  }
}

export class Locator {
  private readonly index?: number;

  constructor(
    readonly app: DesktopApp,
    private readonly by: string,
    private readonly value: string,
    private readonly exact = false,
    private readonly name?: string,
    index?: number,
    private readonly scope?: Locator,
  ) {
    this.index = index;
  }

  first(): Locator {
    return this.nth(0);
  }

  nth(index: number): Locator {
    if (!Number.isInteger(index) || index < 0)
      throw new Error('Locator index must be a non-negative integer');
    return new Locator(
      this.app,
      this.by,
      this.value,
      this.exact,
      this.name,
      index,
      this.scope,
    );
  }

  async all(): Promise<Match[]> {
    const root = this.scope ? await this.scope.firstMatch() : undefined;
    return this.app.query(
      this.by,
      this.value,
      this.exact,
      this.name,
      root?.tag,
    );
  }

  within(scope: Locator): Locator {
    if (scope.app !== this.app)
      throw new Error('within requires locators in the same app');
    return new Locator(
      this.app,
      this.by,
      this.value,
      this.exact,
      this.name,
      this.index,
      scope,
    );
  }

  async count(): Promise<number> {
    return (await this.all()).length;
  }

  async click(options: ClickOptions = {}): Promise<void> {
    const match = await this.actionableMatch();
    await this.app.click(match.tag, options);
    await this.app.waitForIdle();
  }

  async doubleClick(): Promise<void> {
    return this.click({ clickCount: 2 });
  }

  async rightClick(): Promise<void> {
    return this.click({ button: 'right' });
  }

  async clear(): Promise<void> {
    await this.click();
    await this.app.press('mod-a');
    await this.app.press('backspace');
    await this.app.waitForIdle();
  }

  async hover(): Promise<void> {
    const match = await this.actionableMatch();
    await this.app.hover(match.tag);
    await this.app.waitForIdle();
  }

  async scroll(dx = 0, dy = 0): Promise<void> {
    const match = await this.actionableMatch();
    await this.app.scroll(match.tag, dx, dy);
    await this.app.waitForIdle();
  }

  async press(key: string): Promise<void> {
    const match = await this.firstMatch();
    if (!match.visible) throw new Error(`${this} is not visible`);
    if (!match.enabled) throw new Error(`${this} is disabled`);
    await this.app.focus(match.tag);
    await this.app.press(key);
    await this.app.waitForIdle();
  }

  async type(text: string): Promise<void> {
    const match = await this.actionableMatch();
    await this.app.click(match.tag);
    await this.app.waitForIdle();
    await this.app.typeText(match.tag, text);
    await this.app.waitForIdle();
  }

  async dragTo(
    target: Locator,
    options: { steps?: number; duration?: number } = {},
  ): Promise<void> {
    if (this.app !== target.app)
      throw new Error(
        'dragTo requires both locators to belong to the same app',
      );
    const sourceMatch = await this.actionableMatch();
    const targetMatch = await target.actionableMatch();
    await this.app.drag(sourceMatch.tag, targetMatch.tag, options);
    await this.app.waitForIdle();
  }

  async isVisible(): Promise<boolean> {
    const matches = await this.all();
    const match = this.index === undefined ? matches[0] : matches[this.index];
    return Boolean(match?.visible);
  }

  async textContent(): Promise<string> {
    return (await this.firstMatch()).text;
  }

  async screenshot(): Promise<Buffer> {
    const match = await this.firstMatch();
    if (!match.visible) throw new Error(`${this} is not visible`);
    return this.app.screenshot(match.tag);
  }

  async toBeVisible(timeout = 5000): Promise<void> {
    await retry(async () => {
      const matches = await this.all();
      const match = this.index === undefined ? matches[0] : matches[this.index];
      if (!match?.visible) throw new Error(`${this} is not visible`);
    }, timeout);
  }

  async toHaveText(expected: string, timeout = 5000): Promise<void> {
    await retry(async () => {
      const matches = await this.all();
      const match = this.index === undefined ? matches[0] : matches[this.index];
      if (!match || match.text !== expected)
        throw new Error(`${this} text was ${JSON.stringify(match?.text)}`);
    }, timeout);
  }

  async assertAccessibility(
    property: 'name' | 'role',
    expected: string,
    timeout = 5000,
  ): Promise<void> {
    await retry(async () => {
      const match = await this.firstMatch();
      if (!match.testID)
        throw new Error(
          'Native accessibility assertions require a testID locator',
        );
      const node = await this.app.a11yNode(match.testID);
      const value =
        property === 'role'
          ? normalizeAccessibleRole(node?.role ?? '')
          : node?.name;
      if (property === 'role') expected = normalizeAccessibleRole(expected);
      if (value !== expected)
        throw new Error(
          `${this} native accessible ${property} was ${JSON.stringify(value)}, expected ${JSON.stringify(expected)}`,
        );
    }, timeout);
  }

  async assertMatch(
    predicate: (match: Match | undefined, count: number) => boolean,
    description: string,
    timeout = 5000,
  ): Promise<void> {
    await retry(async () => {
      const matches = await this.all();
      const match = this.index === undefined ? matches[0] : matches[this.index];
      if (!predicate(match, matches.length))
        throw new Error(
          `${this} ${description}; received ${JSON.stringify(match)}`,
        );
    }, timeout);
  }

  /**
   * Resolves the node an action targets.
   *
   * A reload tears the React instance down and mounts a new one, and the store's
   * tree is empty in between. That gap is not reported as busy, so an action
   * issued right after a reload can land in it. An empty *tree* is always
   * transient, so it is waited out; a locator that matches nothing inside a
   * populated tree is a real miss and still fails immediately, so a wrong
   * `testID` does not pay a timeout before reporting itself.
   */
  private async firstMatch(): Promise<Match> {
    const deadline = Date.now() + 10_000;
    for (;;) {
      let matches = await this.all();
      if (matches.length === 0 && (await this.treeIsEmpty())) {
        if (Date.now() >= deadline) throw new Error(`${this} matched no nodes`);
        await new Promise(resolve => setTimeout(resolve, 50));
        continue;
      }
      if (this.index === undefined) {
        const visible = matches.filter(match => match.visible);
        // Navigation retains inactive screens. Actions resolve the exposed
        // screen; explicit nth()/all() still address the complete store query.
        if (visible.length) matches = visible;
      }
      if (matches.length === 0) throw new Error(`${this} matched no nodes`);
      if (this.index !== undefined) {
        if (!matches[this.index]) throw new Error(`${this} matched no nodes`);
        return matches[this.index];
      }
      if (matches.length > 1)
        throw new Error(
          `${this} matched ${matches.length} nodes; narrow the locator`,
        );
      return matches[0];
    }
  }

  /** True when the store has no tree at all, i.e. no React instance is mounted. */
  private async treeIsEmpty(): Promise<boolean> {
    try {
      const tree = (await this.app.tree()) as { children?: unknown[] } | null;
      return !tree?.children?.length;
    } catch {
      return false;
    }
  }

  private async actionableMatch(): Promise<Match> {
    await this.app.waitForIdle();
    const first = await this.firstMatch();
    if (!first.visible) throw new Error(`${this} is not visible`);
    if (!first.enabled) throw new Error(`${this} is disabled`);
    await this.app.waitForIdle();
    const second = await this.firstMatch();
    if (!second.visible) throw new Error(`${this} became hidden`);
    if (!second.enabled) throw new Error(`${this} became disabled`);
    const frameStable = (key: keyof Match['frame']) =>
      Math.abs(first.frame[key] - second.frame[key]) <= 0.5;
    if (
      first.tag !== second.tag ||
      !Object.keys(first.frame).every(key =>
        frameStable(key as keyof Match['frame']),
      )
    ) {
      throw new Error(`${this} is moving; retry the action after it settles`);
    }
    return second;
  }

  toString(): string {
    return `getBy${this.by}(${JSON.stringify(this.value)})`;
  }
}

export async function launchApp(options: LaunchOptions): Promise<DesktopApp> {
  return DesktopApp.launch(options);
}

export function expect(target: Locator | DesktopApp) {
  const check = (
    predicate: (match: Match | undefined, count: number) => boolean,
    description: string,
    timeout?: number,
  ) => {
    if (!(target instanceof Locator))
      throw new Error(`${description} expects a locator`);
    return target.assertMatch(predicate, description, timeout);
  };
  return {
    toHaveAccessibleName: (name: string, timeout?: number) => {
      if (!(target instanceof Locator)) throw new Error('Expected locator');
      return target.assertAccessibility('name', name, timeout);
    },
    toHaveAccessibleRole: (role: string, timeout?: number) => {
      if (!(target instanceof Locator)) throw new Error('Expected locator');
      return target.assertAccessibility('role', role.toLowerCase(), timeout);
    },
    toBeHidden: (timeout?: number) =>
      check(m => !m?.visible, 'must be hidden', timeout),
    toBeEnabled: (timeout?: number) =>
      check(m => !!m?.enabled, 'must be enabled', timeout),
    toBeDisabled: (timeout?: number) =>
      check(m => !!m && !m.enabled, 'must be disabled', timeout),
    toBeSelected: (timeout?: number) =>
      check(m => !!m?.state.selected, 'must be selected', timeout),
    toBeChecked: (timeout?: number) =>
      check(m => m?.state.checked === true, 'must be checked', timeout),
    toContainText: (text: string, timeout?: number) =>
      check(
        m => !!m?.text.includes(text),
        `must contain ${JSON.stringify(text)}`,
        timeout,
      ),
    toHaveCount: (count: number, timeout?: number) =>
      check((_, n) => n === count, `must match ${count} nodes`, timeout),
    toBeVisible: (timeout?: number) => {
      if (!(target instanceof Locator))
        throw new Error('toBeVisible expects a locator');
      return target.toBeVisible(timeout);
    },
    toHaveText: (text: string, timeout?: number) => {
      if (!(target instanceof Locator))
        throw new Error('toHaveText expects a locator');
      return target.toHaveText(text, timeout);
    },
    toHaveValue: (value: string, timeout?: number) => {
      if (!(target instanceof Locator))
        throw new Error('toHaveValue expects a locator');
      return target.toHaveText(value, timeout);
    },
    toMatchScreenshot: (name: string, options?: ScreenshotOptions) => {
      const scale = target instanceof Locator ? target.app.scale : target.scale;
      return target
        .screenshot()
        .then(buffer => matchScreenshot(buffer, name, options, scale));
    },
  };
}

function normalizeAccessibleRole(role: string): string {
  const value = role.replace(/^AX/u, '').toLowerCase();
  return (
    (
      {
        textfield: 'textbox',
        textinput: 'textbox',
        statictext: 'text',
        checkbox: 'checkbox',
        radiobutton: 'radio',
        popupbutton: 'combobox',
      } as Record<string, string>
    )[value] ?? value
  );
}

export async function expectNoA11yViolations(app: DesktopApp): Promise<void> {
  const tree = (await app.a11yTree()) as {
    nodes?: Record<
      string,
      { children?: string[]; aria?: { role?: string; label?: string } }
    >;
  };
  if (!tree?.nodes)
    throw new Error('The native accessibility tree is unavailable');
  const nodes = tree.nodes;
  const name = (key: string, visited = new Set<string>()): string => {
    if (visited.has(key)) return '';
    visited.add(key);
    const node = nodes[key];
    return (
      node?.aria?.label ??
      node?.children?.map(child => name(child, visited)).join(' ') ??
      ''
    );
  };
  const violations: string[] = [];
  const interactive = new Set([
    'Button',
    'DefaultButton',
    'Link',
    'TextInput',
    'CheckBox',
    'RadioButton',
    'Switch',
    'ComboBox',
    'MenuItem',
    'Tab',
  ]);
  for (const [key, node] of Object.entries(nodes)) {
    if (
      (interactive.has(node.aria?.role ?? '') || node.aria?.role === 'Image') &&
      !name(key).trim()
    )
      violations.push(
        `Native ${node.aria?.role} accesskit_id=${key} has no accessible name`,
      );
  }
  const ids = new Set<string>();
  const walk = (node: { testID?: string; children?: unknown[] }) => {
    if (node.testID) ids.add(node.testID);
    for (const child of node.children ?? []) walk(child as typeof node);
  };
  walk((await app.tree()) as Parameters<typeof walk>[0]);
  for (const id of ids) {
    const visible = (await app.query('testID', id, true)).filter(
      node => node.visible,
    );
    for (let index = 0; index < Math.min(visible.length, 1); index++) {
      // Resolve author IDs through the native provider, so diagnostics identify
      // the React Native testID rather than only an ephemeral AccessKit ID.
      const native = await app.a11yNode(id);
      if (
        native &&
        !native.name.trim() &&
        /^(button|link|textbox|checkbox|radio|switch|combobox|menuitem|tab|image)$/u.test(
          normalizeAccessibleRole(native.role),
        )
      ) {
        violations.push(
          `Native ${native.role} testID=${JSON.stringify(id)} has no accessible name`,
        );
      }
    }
    if (visible.length > 1)
      violations.push(
        `Duplicate visible testID ${JSON.stringify(id)} (${visible.length} nodes)`,
      );
  }
  if (violations.length)
    throw new Error(`Accessibility violations:\n${violations.join('\n')}`);
}

export async function matchScreenshot(
  actualBuffer: Buffer,
  name: string,
  options: ScreenshotOptions = {},
  scale = 1,
): Promise<void> {
  const testPath = getCurrentTestPath();
  // Baselines are rasterized at the window's display scale, so a machine whose
  // main display is 1x captures different pixels (and dimensions) than a Retina
  // one. Keying the directory by scale keeps both exact instead of loosening
  // the comparison.
  const scaleSuffix = `@${scale}x`;
  const baselineRoot = path.join(
    path.dirname(testPath),
    '__screenshots__',
    'gpui',
    `${process.platform}-${process.arch}${scaleSuffix}`,
  );
  const snapshotName = name.endsWith('.png') ? name : `${name}.png`;
  const baselinePath = path.resolve(baselineRoot, snapshotName);
  if (!baselinePath.startsWith(`${baselineRoot}${path.sep}`))
    throw new Error(
      'Screenshot snapshot name must stay inside __screenshots__/gpui',
    );
  const update =
    process.argv.includes('-u') ||
    process.argv.includes('--update') ||
    process.env.RN_GPUI_UPDATE_SNAPSHOTS === '1';

  if (update || !fs.existsSync(baselinePath)) {
    if (!update)
      throw new Error(
        `Screenshot baseline is missing: ${baselinePath}. Run Vitest with --update to create it.`,
      );
    fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
    fs.writeFileSync(baselinePath, actualBuffer);
    return;
  }

  const expectedBuffer = fs.readFileSync(baselinePath);
  const actual = PNG.sync.read(actualBuffer);
  const expected = PNG.sync.read(expectedBuffer);
  const artifactDir = path.resolve(
    '.local/test-artifacts',
    path.basename(testPath),
  );
  fs.mkdirSync(artifactDir, { recursive: true });
  const actualPath = path.join(artifactDir, `${name}.actual.png`);
  fs.writeFileSync(actualPath, actualBuffer);
  if (actual.width !== expected.width || actual.height !== expected.height) {
    throw new Error(
      `Screenshot size differs for ${name}: expected ${expected.width}x${expected.height}, received ${actual.width}x${actual.height}. Actual: ${actualPath}`,
    );
  }

  const diff = new PNG({ width: actual.width, height: actual.height });
  const diffPixels = pixelmatch(
    expected.data,
    actual.data,
    diff.data,
    actual.width,
    actual.height,
    { threshold: options.threshold ?? 0.1 },
  );
  const maxDiffPixels = options.maxDiffPixels ?? 0;
  if (diffPixels > maxDiffPixels) {
    const diffPath = path.join(artifactDir, `${name}.diff.png`);
    fs.writeFileSync(diffPath, PNG.sync.write(diff));
    throw new Error(
      `Screenshot ${name} differs by ${diffPixels} pixels (maximum ${maxDiffPixels}). Actual: ${actualPath}; diff: ${diffPath}`,
    );
  }
}

function getCurrentTestPath(): string {
  const runtimeExpect = (
    globalThis as typeof globalThis & {
      expect?: { getState?: () => { testPath?: string } };
    }
  ).expect;
  const testPath = runtimeExpect?.getState?.().testPath;
  return testPath
    ? path.resolve(testPath)
    : path.join(process.cwd(), 'screenshot.test.ts');
}

async function retry(
  action: () => Promise<void>,
  timeout: number,
): Promise<void> {
  const end = Date.now() + timeout;
  let lastError: unknown;
  while (Date.now() < end) {
    try {
      await action();
      return;
    } catch (error) {
      lastError = error;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  throw lastError;
}

async function waitForPort(
  child: ChildProcess,
  getOutput: () => string,
  logs: string[],
  timeout: number,
): Promise<number> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const match = getOutput().match(/RN_GPUI_TEST_DRIVER_PORT=(\d+)/u);
    if (match) return Number(match[1]);
    if (child.exitCode !== null || child.signalCode !== null)
      throw new Error(
        `GPUI test app exited before starting the driver:\n${logs.join('')}`,
      );
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  child.kill('SIGTERM');
  throw new Error(
    `Timed out waiting for the GPUI test-driver port:\n${logs.join('')}`,
  );
}

async function connect(port: number, timeout: number): Promise<WebSocket> {
  const socket = new WebSocket(
    `ws://127.0.0.1:${port}`,
  ) as unknown as WebSocket;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('WebSocket connect timed out')),
      timeout,
    );
    socket.addEventListener(
      'open',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
    socket.addEventListener(
      'error',
      () => {
        clearTimeout(timer);
        reject(
          new Error('Could not connect to the GPUI test-driver WebSocket'),
        );
      },
      { once: true },
    );
  });
  return socket;
}
