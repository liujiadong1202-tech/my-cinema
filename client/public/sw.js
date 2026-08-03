const CACHE = 'p2p-cinema-v2';
const SCOPE = self.registration ? self.registration.scope.replace(/\/$/, '') : '';
const PROXY_PREFIX = SCOPE + '/sw-proxy/';
const ASSETS = [SCOPE + '/', SCOPE + '/index.html', SCOPE + '/manifest.webmanifest', SCOPE + '/icons/icon.svg'];

const FILE_BUFFERS = new Map();

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  console.log('[sw] message', event.data?.type, event.data?.fileId);
  const { type, fileId } = event.data || {};
  if (type === 'proxy-init') {
    FILE_BUFFERS.set(fileId, {
      chunks: [],
      totalSize: event.data.totalSize || 0,
      received: 0,
      done: false,
      mime: event.data.mime || 'video/mp4',
      controller: null,
      streamClosed: false,
      waiters: [],
    });
  } else if (type === 'proxy-chunk') {
    const buf = FILE_BUFFERS.get(fileId);
    if (!buf) return;
    buf.chunks.push(event.data.data);
    buf.received += event.data.data.byteLength;
    if (buf.controller && !buf.streamClosed) {
      try {
        buf.controller.enqueue(new Uint8Array(event.data.data));
      } catch {
        buf.streamClosed = true;
      }
    }
    if (buf.waiters.length) {
      const ws = buf.waiters.splice(0);
      ws.forEach((w) => w());
    }
  } else if (type === 'proxy-done') {
    const buf = FILE_BUFFERS.get(fileId);
    if (!buf) return;
    buf.done = true;
    if (buf.controller && !buf.streamClosed) {
      try {
        buf.controller.close();
      } catch {
        buf.streamClosed = true;
      }
    }
    if (buf.waiters.length) {
      const ws = buf.waiters.splice(0);
      ws.forEach((w) => w());
    }
  } else if (type === 'proxy-reset') {
    const buf = FILE_BUFFERS.get(fileId);
    if (buf && buf.controller && !buf.streamClosed) {
      try {
        buf.controller.close();
      } catch {
        buf.streamClosed = true;
      }
    }
    FILE_BUFFERS.delete(fileId);
  }
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin === location.origin && url.pathname.startsWith(PROXY_PREFIX)) {
    const fileId = url.pathname.slice(PROXY_PREFIX.length);
    if (fileId) {
      console.log('[sw] fetch proxy', fileId, 'range=', event.request.headers.get('Range'));
      event.respondWith(handleProxyRequest(event.request, fileId));
      return;
    }
  }

  if (event.request.method !== 'GET') return;
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        const copy = response.clone();
        if (response.ok && new URL(event.request.url).origin === location.origin) {
          caches.open(CACHE).then((cache) => cache.put(event.request, copy));
        }
        return response;
      })
      .catch(() => caches.match(event.request).then((hit) => hit || caches.match(SCOPE + '/index.html')))
  );
});

async function handleProxyRequest(request, fileId) {
  const buf = FILE_BUFFERS.get(fileId);
  if (!buf) return new Response('File not found', { status: 404 });

  const range = request.headers.get('Range');
  if (range) return handleRangeRequest(buf, range);

  const stream = new ReadableStream({
    start(controller) {
      buf.controller = controller;
      for (const chunk of buf.chunks) {
        try {
          controller.enqueue(new Uint8Array(chunk));
        } catch {
          break;
        }
      }
      if (buf.done) {
        try {
          controller.close();
        } catch {}
      }
    },
    cancel() {
      buf.streamClosed = true;
      buf.controller = null;
    }
  });

  return new Response(stream, {
    headers: {
      'Content-Type': buf.mime,
      'Content-Length': String(buf.totalSize),
      'Accept-Ranges': 'bytes',
    }
  });
}

async function handleRangeRequest(buf, rangeHeader) {
  const m = rangeHeader.match(/bytes=(\d*)-(\d*)/);
  if (!m) return new Response('Bad Range', { status: 416 });

  const start = m[1] ? parseInt(m[1]) : 0;
  const reqEnd = m[2] ? parseInt(m[2]) : buf.totalSize - 1;

  await waitForBytes(buf, start, 60000);

  if (buf.received <= start) {
    return new Response(null, { status: 503 });
  }

  const end = Math.min(reqEnd, buf.received - 1);
  const data = getBytes(buf, start, end);
  if (!data) return new Response(null, { status: 503 });

  return new Response(data, {
    status: 206,
    headers: {
      'Content-Type': buf.mime,
      'Content-Range': `bytes ${start}-${start + data.byteLength - 1}/${buf.totalSize}`,
      'Content-Length': String(data.byteLength),
      'Accept-Ranges': 'bytes',
    }
  });
}

function waitForBytes(buf, start, timeout) {
  if (buf.received > start || buf.done) return Promise.resolve();
  return new Promise((resolve) => {
    const waiter = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      const i = buf.waiters.indexOf(waiter);
      if (i >= 0) buf.waiters.splice(i, 1);
      resolve();
    }, timeout);
    buf.waiters.push(waiter);
  });
}

function getBytes(buf, start, end) {
  const out = new Uint8Array(end - start + 1);
  let offset = 0;
  let written = 0;
  for (const chunk of buf.chunks) {
    if (written >= out.length) break;
    const arr = new Uint8Array(chunk);
    if (offset + arr.length <= start) {
      offset += arr.length;
      continue;
    }
    const from = Math.max(0, start - offset);
    const to = Math.min(arr.length, end - offset + 1);
    const len = to - from;
    if (len > 0) {
      out.set(arr.subarray(from, from + len), written);
      written += len;
    }
    offset += arr.length;
  }
  if (!written) return null;
  return out.slice(0, written).buffer;
}