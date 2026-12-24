/**
 * Proxy rules and DNS-over-HTTPS settings of the HTTP client. The e2e runs a
 * proxy on port 38517 and a server on 38518 on the loopback address.
 *
 * @format
 */

import React, { useState } from 'react';
import { Text, TurboModuleRegistry, View } from 'react-native';
import { Network } from '@react-native-gpui/core/desktop';

type BlobWithData = Blob & { data: { blobId: string } };

const PROXY = 'http://127.0.0.1:38517';

async function get(url: string) {
  try {
    const response = await fetch(url);
    return `${response.status} ${await response.text()}`;
  } catch (error) {
    return `failed ${(error as Error).message}`;
  }
}

/** Opens a socket, closes it at its first message, and reports both. */
const talk = (url: string) =>
  new Promise<string>(resolve => {
    const socket = new WebSocket(url, ['graphql-ws', 'other'], {
      headers: { authorization: 'Bearer token' },
    });
    let received = '';
    socket.onmessage = event => {
      received = event.data;
      socket.close(4001, 'done');
    };
    socket.onerror = event => {
      received = (event as unknown as { message: string }).message;
    };
    socket.onclose = event =>
      resolve(
        `${socket.protocol} | ${received} | ${event.code} ${event.reason}`,
      );
  });

const SCENARIOS: Record<string, (host?: string) => Promise<string>> = {
  proxy: async () => {
    await Network.setProxy(PROXY);
    return get('http://proxied.invalid/hello');
  },
  bypass: async () => {
    await Network.setProxy({ rules: PROXY, bypass: '*.invalid' });
    return get('http://proxied.invalid/hello');
  },
  rules: async () => {
    await Network.setProxy(`http=127.0.0.1:38517;https=127.0.0.1:1`);
    const secure = await Network.proxyForUrl('https://secure.invalid/');
    const plain = await get('http://rules.invalid/hello');
    return `${plain} | https via ${secure}`;
  },
  direct: async () => {
    await Network.setProxy('direct');
    return get('http://127.0.0.1:38518/hello');
  },
  doh: async () => {
    const rejected = await Network.setDnsOverHttps('http://dns.invalid/q').then(
      () => 'accepted',
      (error: Error) => `rejected ${error.message}`,
    );
    await Network.setDnsOverHttps('https://dns.invalid/dns-query');
    const set = (await Network.getSettings()).dnsOverHttps;
    await Network.setDnsOverHttps(null);
    const cleared = (await Network.getSettings()).dnsOverHttps;
    return `${rejected} | ${set} | [${cleared}]`;
  },
  dohRequest: async () => {
    await Network.setProxy('direct');
    await Network.setDnsOverHttps('https://127.0.0.1:38519/dns-query');
    const result = await get('http://doh-name.invalid:38518/hello');
    await Network.setDnsOverHttps(null);
    return result;
  },
  dohFallback: async () => {
    await Network.setProxy('direct');
    await Network.setDnsOverHttps([
      'https://127.0.0.1:38519/dns-query',
      'https://127.0.0.1:38520/dns-query',
    ]);
    const settings = await Network.getSettings();
    const result = await get('http://doh-name.invalid:38518/hello');
    await Network.setDnsOverHttps(null);
    return `${result} | ${settings.dnsOverHttpsServers.length} ${settings.dnsOverHttps}`;
  },
  dohSystem: async host => {
    await Network.setProxy('direct');
    await Network.setDnsOverHttps(['https://127.0.0.1:38519/dns-query']);
    const result = await get(`http://${host}:38518/hello`);
    await Network.setDnsOverHttps(null);
    return result;
  },
  bypassList: async () => {
    await Network.setProxy({
      rules: 'proxy.example:3128',
      bypass: '<local>, .internal.example, *.corp.test:8443; 10.0.0.0/8',
    });
    const urls = [
      'http://plain/x',
      'http://a.internal.example/x',
      'http://internal.example/x',
      'http://x.corp.test:8443/x',
      'http://x.corp.test:80/x',
      'http://10.2.3.4/x',
      'http://11.2.3.4/x',
      'http://localhost/x',
      'http://public.example/x',
    ];
    const answers = await Promise.all(
      urls.map(url => Network.proxyForUrl(url)),
    );
    return answers.map(answer => (answer === 'DIRECT' ? 'D' : 'P')).join('');
  },
  binary: async () => {
    await Network.setProxy('direct');
    const bytes = new Uint8Array(1 << 20).map((_, index) => (index * 31) % 251);
    const response = await fetch('http://127.0.0.1:38518/binary', {
      method: 'POST',
      body: bytes.buffer,
    });
    return response.text();
  },
  timeout: async () => {
    await Network.setProxy('direct');
    return new Promise(resolve => {
      const request = new XMLHttpRequest();
      request.open('GET', 'http://127.0.0.1:38518/never');
      request.timeout = 300;
      request.ontimeout = () => resolve('timed out');
      request.onload = () => resolve('loaded');
      request.onerror = () => resolve('failed');
      request.send();
    });
  },
  blobs: async () => {
    await Network.setProxy('direct');
    const load = async () =>
      (await fetch('http://127.0.0.1:38518/large')).blob();
    const kept = await load();
    // Only the id stays, so nothing holds the first blob.
    const id = (await load().then(blob => (blob as BlobWithData).data)).blobId;
    const reader = TurboModuleRegistry.getEnforcing('FileReaderModule') as {
      readAsText(data: object, encoding: string): Promise<string>;
    };
    const available = (blobId: string) =>
      reader.readAsText({ blobId, offset: 0, size: 1 }, 'utf-8').then(
        () => true,
        () => false,
      );
    let released = false;
    for (let round = 0; round < 60 && !released; round += 1) {
      await load();
      released = !(await available(id));
    }
    const held = await available((kept as BlobWithData).data.blobId);
    return `${released ? 'released' : 'leaked'}, ${held ? 'held' : 'lost'} ${kept.size}`;
  },
  methods: async () => {
    await Network.setProxy('direct');
    const send = async (path: string, method: string) => {
      const response = await fetch(`http://127.0.0.1:38518${path}`, {
        method,
        body: method === 'HEAD' ? undefined : 'body',
      });
      return `${response.status} ${await response.text()}`.trim();
    };
    return [
      await send('/redirect/302', 'POST'),
      await send('/redirect/307', 'POST'),
      await send('/echo', 'PUT'),
      await send('/echo', 'HEAD'),
    ].join(', ');
  },
  reuse: async () => {
    await Network.setProxy('direct');
    const ports = new Set<string>();
    for (let index = 0; index < 4; index += 1) {
      const response = await fetch('http://127.0.0.1:38518/port');
      ports.add(await response.text());
    }
    return `${ports.size} connection`;
  },
  stream: async () => {
    await Network.setProxy('direct');
    return new Promise(resolve => {
      const parts: string[] = [];
      const request = new XMLHttpRequest();
      request.open('GET', 'http://127.0.0.1:38518/stream');
      request.onprogress = () =>
        parts.push(`${request.status} ${request.responseText}`);
      request.onload = () =>
        resolve(
          `${parts.length > 1 && !parts.join('').includes('\ufffd') ? parts[0] : `broken ${parts.join('|')}`}, ${request.responseText}`,
        );
      request.onerror = () => resolve('failed');
      request.send();
    });
  },
  gzip: async () => {
    await Network.setProxy('direct');
    return new Promise(resolve => {
      const request = new XMLHttpRequest();
      request.open('GET', 'http://127.0.0.1:38518/gzip');
      let total = '';
      request.onprogress = event =>
        (total = event.lengthComputable ? `${event.total}` : 'unknown');
      request.onload = () => {
        const text = request.responseText;
        const whole = text === '日本語'.repeat(5000);
        resolve(
          `${request.status} ${whole ? 45000 : 'broken'} bytes, total ${total}`,
        );
      };
      request.onerror = () => resolve('failed');
      request.send();
    });
  },
  charset: async () => {
    await Network.setProxy('direct');
    const load = (whole: boolean) =>
      new Promise<string>(resolve => {
        const request = new XMLHttpRequest();
        request.open('GET', 'http://127.0.0.1:38518/shift-jis');
        // A listener for progress makes the text arrive in parts.
        if (!whole) request.onprogress = () => {};
        request.onload = () => resolve(request.responseText);
        request.onerror = () => resolve('failed');
        request.send();
      });
    const blob = await (await fetch('http://127.0.0.1:38518/shift-jis')).blob();
    const read = await new Promise(resolve => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => resolve('failed');
      reader.readAsText(blob, 'shift_jis');
    });
    return `${await load(true)} ${await load(false)} ${read}`;
  },
  socket: () => talk('ws://127.0.0.1:38518/socket'),
  proxiedSocket: async () => {
    await Network.setProxy('http://user:secret@127.0.0.1:38517');
    return talk('ws://proxied.invalid/socket');
  },
  refusedSocket: async () => {
    await Network.setProxy(PROXY);
    return talk('ws://refused.invalid/socket');
  },
  deadSocket: () =>
    new Promise(resolve => {
      const socket = new WebSocket('ws://127.0.0.1:38518/dead');
      let blocked = 0;
      socket.onmessage = () => {
        const start = Date.now();
        socket.close();
        blocked = Date.now() - start;
      };
      socket.onclose = event =>
        resolve(`${blocked < 500 ? 'free' : 'blocked'} ${event.code}`);
    }),
  invalid: () =>
    Network.setProxy('gopher=host:1').then(
      () => 'accepted',
      (error: Error) => `rejected ${error.message}`,
    ),
};

export default function NetworkFixture({ host }: { host?: string }) {
  const [results, setResults] = useState<Record<string, string>>({});
  return (
    <View
      style={{ padding: 16, gap: 8, flexDirection: 'row', flexWrap: 'wrap' }}
    >
      {Object.keys(SCENARIOS).map(name => (
        <View key={name}>
          <Text
            testID={`net-run-${name}`}
            onPress={() =>
              SCENARIOS[name](host).then(result =>
                setResults(previous => ({ ...previous, [name]: result })),
              )
            }
          >
            {name}
          </Text>
          <Text testID={`net-result-${name}`}>{results[name] ?? ''}</Text>
        </View>
      ))}
    </View>
  );
}
