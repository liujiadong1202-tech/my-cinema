let swRegistration = null;

async function getSwReg() {
  if (swRegistration) return swRegistration;
  if (!navigator.serviceWorker) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  swRegistration = reg;
  return reg;
}

function sendMessage(type, payload) {
  if (!navigator.serviceWorker.controller) return false;
  navigator.serviceWorker.controller.postMessage({ type, ...payload });
  return true;
}

const dbg = (name, ...args) => {
  window.__p2pDebug = window.__p2pDebug || {};
  window.__p2pDebug.sw = window.__p2pDebug.sw || {};
  window.__p2pDebug.sw[name] = (window.__p2pDebug.sw[name] || 0) + 1;
  console.log(`[swProxy] ${name}`, ...args);
};

export function swProxyInit(fileId, totalSize, mime) {
  dbg('init', fileId, totalSize, mime);
  sendMessage('proxy-init', { fileId, totalSize, mime });
}

export function swProxyChunk(fileId, data) {
  sendMessage('proxy-chunk', { fileId, data });
}

export function swProxyDone(fileId) {
  dbg('done', fileId);
  sendMessage('proxy-done', { fileId });
}

export function swProxyReset(fileId) {
  dbg('reset', fileId);
  sendMessage('proxy-reset', { fileId });
}

export function swProxyUrl(fileId) {
  if (import.meta.env.DEV) {
    const origin = window.location.origin;
    return `${origin}/sw-proxy/${fileId}`;
  }
  return `/sw-proxy/${fileId}`;
}

export async function waitSwProxyReady(timeout = 5000) {
  if (!navigator.serviceWorker) return false;
  try {
    const reg = await navigator.serviceWorker.ready;
    dbg('ready-reg-active', reg.active ? 'yes' : 'no');
    const start = Date.now();
    while (!navigator.serviceWorker.controller) {
      if (Date.now() - start > timeout) return false;
      await new Promise((r) => setTimeout(r, 50));
    }
    dbg('ready-controller', 'yes');
    return true;
  } catch (e) {
    dbg('ready-error', e?.message || e);
    return false;
  }
}