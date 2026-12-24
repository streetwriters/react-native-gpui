import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, expect, test } from 'vitest';
import {
  launchApp,
  expect as desktopExpect,
  type DesktopApp,
} from '@react-native-gpui/testing';

const PROXY_PORT = 38517;
const TARGET_PORT = 38518;

let app: DesktopApp;
const proxied: string[] = [];
const direct: string[] = [];
let proxy: http.Server;
let target: http.Server;
let dns: net.Server;
let secondDns: net.Server;
let connections = 0;

/** A name /etc/hosts gives to the loopback address, which only the system resolves. */
const loopbackAlias = (() => {
  try {
    for (const line of fs.readFileSync('/etc/hosts', 'utf8').split('\n')) {
      const [address, ...names] = line.replace(/#.*/u, '').trim().split(/\s+/u);
      if (address !== '127.0.0.1') continue;
      const name = names.find(
        candidate => candidate !== 'localhost' && /[a-z]/iu.test(candidate),
      );
      if (name) return name;
    }
  } catch {
    // No hosts file to read.
  }
  return undefined;
})();
let secondConnections = 0;

beforeAll(async () => {
  dns = net.createServer(socket => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>(resolve => dns.listen(38519, '127.0.0.1', resolve));
  secondDns = net.createServer(socket => {
    secondConnections += 1;
    socket.destroy();
  });
  await new Promise<void>(resolve =>
    secondDns.listen(38520, '127.0.0.1', resolve),
  );
  proxy = http.createServer((request, response) => {
    proxied.push(`${request.method} ${request.url}`);
    response.end('from-proxy');
  });
  proxy.on('connect', (request, socket) => {
    proxied.push(
      `CONNECT ${request.url} ${request.headers['proxy-authorization']}`,
    );
    if (!request.url?.startsWith('proxied.invalid')) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const upstream = net.connect(TARGET_PORT, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection established\r\n\r\n');
      upstream.pipe(socket).pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  target = http.createServer((request, response) => {
    direct.push(`${request.method} ${request.url}`);
    if (request.url?.startsWith('/redirect/')) {
      response.writeHead(Number(request.url.slice(10)), { location: '/echo' });
      response.end();
      return;
    }
    if (request.url === '/echo') {
      let body = '';
      request.on('data', part => (body += part));
      request.on('end', () => response.end(`${request.method} ${body}`.trim()));
      return;
    }
    if (request.url === '/port') {
      response.end(String(request.socket.remotePort));
      return;
    }
    if (request.url === '/stream') {
      const bytes = Buffer.from('日本語');
      response.write(bytes.subarray(0, 4));
      setTimeout(() => response.end(bytes.subarray(4)), 200);
      return;
    }
    if (request.url === '/gzip') {
      if (!request.headers['accept-encoding']?.includes('gzip')) {
        response.end('not asked for');
        return;
      }
      const packed = gzipSync('日本語'.repeat(5000));
      response.writeHead(200, {
        'content-encoding': 'gzip',
        'content-length': packed.length,
      });
      response.end(packed);
      return;
    }
    if (request.url === '/shift-jis') {
      // The second character is cut in half between the two parts.
      const bytes = Buffer.from('93fa967b8cea', 'hex');
      response.writeHead(200, {
        'content-type': 'text/plain; charset="Shift_JIS"',
      });
      response.write(bytes.subarray(0, 3));
      setTimeout(() => response.end(bytes.subarray(3)), 200);
      return;
    }
    if (request.url === '/never') return;
    if (request.url === '/large') {
      response.end(Buffer.alloc(4 << 20, 'x'));
      return;
    }
    if (request.url === '/binary') {
      const chunks: Buffer[] = [];
      request.on('data', chunk => chunks.push(chunk));
      request.on('end', () => {
        const body = Buffer.concat(chunks);
        const same = body.every((byte, index) => byte === (index * 31) % 251);
        response.end(`${body.length} ${same ? 'intact' : 'damaged'}`);
      });
      return;
    }
    response.end('from-target');
  });
  target.on('upgrade', (request, socket) => {
    const accept = createHash('sha1')
      .update(
        `${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`,
      )
      .digest('base64');
    const [protocol] = (request.headers['sec-websocket-protocol'] ?? '').split(
      ',',
    );
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        ...(protocol ? [`Sec-WebSocket-Protocol: ${protocol}`] : []),
        '\r\n',
      ].join('\r\n'),
    );
    const text = Buffer.from(request.headers.authorization ?? 'none');
    socket.write(Buffer.concat([Buffer.from([0x81, text.length]), text]));
    socket.on('error', () => {});
    socket.on('data', (frame: Buffer) => {
      if (request.url === '/dead' || (frame[0] & 0xf) !== 8) return;
      const mask = frame.subarray(2, 6);
      const payload = frame.subarray(6).map((byte, at) => byte ^ mask[at % 4]);
      socket.end(Buffer.concat([Buffer.from([0x88, payload.length]), payload]));
    });
  });
  await Promise.all([
    new Promise<void>(resolve =>
      proxy.listen(PROXY_PORT, '127.0.0.1', resolve),
    ),
    new Promise<void>(resolve =>
      target.listen(TARGET_PORT, '127.0.0.1', resolve),
    ),
  ]);
  app = await launchApp({
    bundle: path.resolve(
      'packages/rn-gpui-tester/desktop/build/test-e2e.bundle',
    ),
    env: {
      RN_GPUI_MODULE: 'NetworkFixture',
      RN_GPUI_DEV_PORT: '1',
      RN_GPUI_TEST_FAKE_NATIVE_UI: '1',
    },
    initialProps: { host: loopbackAlias },
    disableAnimations: true,
    offscreen: true,
  });
  app.allowErrors(/gpui-http/u);
  await desktopExpect(app.getByTestId('net-run-proxy')).toBeVisible();
});

afterAll(async () => {
  await app?.close();
  proxy?.close();
  target?.closeAllConnections();
  target?.close();
  dns?.close();
  secondDns?.close();
});

async function run(name: string) {
  await app.getByTestId(`net-run-${name}`).click();
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const text = await app.getByTestId(`net-result-${name}`).textContent();
    if (text) return text;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`${name} produced no result`);
}

test('a proxy URL carries a request whose host does not resolve', async () => {
  expect(await run('proxy')).toBe('200 from-proxy');
  expect(proxied).toContain('GET http://proxied.invalid/hello');
});

test('a bypassed host is requested directly, and fails here', async () => {
  const before = proxied.length;
  expect(await run('bypass')).toMatch(/^failed/);
  expect(proxied.length).toBe(before);
});

test('Chromium proxy rules pick a proxy per scheme', async () => {
  const result = await run('rules');
  expect(result).toContain('200 from-proxy');
  expect(result).toContain('https via http://127.0.0.1:1');
  expect(proxied).toContain('GET http://rules.invalid/hello');
});

test('direct sends the request straight to its server', async () => {
  const before = proxied.length;
  expect(await run('direct')).toBe('200 from-target');
  expect(direct).toContain('GET /hello');
  expect(proxied.length).toBe(before);
});

test('an ArrayBuffer body arrives as it was sent', async () => {
  expect(await run('binary')).toBe(`${1 << 20} intact`);
});

test('XMLHttpRequest.timeout is in milliseconds', async () => {
  expect(await run('timeout')).toBe('timed out');
});

test('a redirected request keeps or drops its method and body as asked', async () => {
  expect(await run('methods')).toBe(
    '200 GET, 200 POST body, 200 PUT body, 200',
  );
});

test('requests to one server share a connection', async () => {
  expect(await run('reuse')).toBe('1 connection');
});

test('streamed text arrives in whole characters, after its status', async () => {
  expect(await run('stream')).toBe('200 日, 日本語');
});

test('a compressed response arrives as it was written', async () => {
  expect(await run('gzip')).toBe('200 45000 bytes, total unknown');
});

test('text in another charset is decoded, whole, in parts and from a blob', async () => {
  expect(await run('charset')).toBe('日本語 日本語 日本語');
});

test('a WebSocket goes through the proxy, or says that it was refused', async () => {
  expect(await run('proxiedSocket')).toBe(
    'graphql-ws | Bearer token | 4001 done',
  );
  const login = Buffer.from('user:secret').toString('base64');
  expect(proxied).toContain(`CONNECT proxied.invalid:80 Basic ${login}`);
  expect(await run('refusedSocket')).toContain('403');
});

test('a WebSocket sends its protocols and headers and reports the close', async () => {
  expect(await run('socket')).toBe('graphql-ws | Bearer token | 4001 done');
});

test('closing a WebSocket whose server is gone does not block JavaScript', async () => {
  expect(await run('deadSocket')).toBe('free 1006');
});

test('a response body is freed with its Blob, and not before', async () => {
  expect(await run('blobs')).toBe(`released, held ${4 << 20}`);
});

test('invalid proxy rules and non-https DNS servers are rejected', async () => {
  expect(await run('invalid')).toContain('rejected');
  const doh = await run('doh');
  expect(doh).toContain('rejected');
  expect(doh).toContain('| https://dns.invalid/dns-query | []');
});

test('the bypass list matches hosts, suffixes, ports, networks and loopback', async () => {
  // plain, a.internal, internal, corp:8443, corp:80, 10.x, 11.x, localhost, public
  expect(await run('bypassList')).toBe('DDPDPDPDP');
});

test('a DNS-over-HTTPS server is asked to resolve names', async () => {
  // The server is not a real one, and its certificate is not trusted either, so
  // the request fails; what counts is that the client went to it for the name.
  expect(await run('dohRequest')).toMatch(/^failed/);
  expect(connections).toBeGreaterThan(0);
});

test('several DNS-over-HTTPS servers are tried in order', async () => {
  const before = [connections, secondConnections];
  expect(await run('dohFallback')).toMatch(
    /^failed.*\| 2 https:\/\/127\.0\.0\.1:38519/u,
  );
  expect(connections).toBeGreaterThan(before[0]);
  expect(secondConnections).toBeGreaterThan(before[1]);
});

test.skipIf(loopbackAlias === undefined)(
  'a name no DNS-over-HTTPS server can resolve falls back to the system',
  async () => {
    const before = connections;
    expect(await run('dohSystem')).toBe('200 from-target');
    expect(connections).toBeGreaterThan(before);
  },
);
