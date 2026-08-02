const MODULE_URL = typeof __AC3_MODULE_URL__ !== 'undefined' ? __AC3_MODULE_URL__ : '/ac3-mod.mjs';

let shared = null;

async function loadModule() {
  if (shared) return shared;
  const m = await import(/* @vite-ignore */ MODULE_URL);
  const mod = await m.default();
  shared = {
    mod,
    initDecoder: mod.cwrap('init_decoder', 'number', ['number']),
    configureDecodePacket: mod.cwrap('configure_decode_packet', 'number', ['number', 'number']),
    decodePacket: mod.cwrap('decode_packet', 'number', ['number', 'number']),
    getFormat: mod.cwrap('get_decoded_format', 'number', ['number']),
    getPlanePtr: mod.cwrap('get_decoded_plane_ptr', 'number', ['number', 'number']),
    getChannels: mod.cwrap('get_decoded_channels', 'number', ['number']),
    getSampleRate: mod.cwrap('get_decoded_sample_rate', 'number', ['number']),
    getSampleCount: mod.cwrap('get_decoded_sample_count', 'number', ['number']),
    getPts: mod.cwrap('get_decoded_pts', 'number', ['number']),
    closeDecoder: mod.cwrap('close_decoder', null, ['number'])
  };
  return shared;
}

function extractF32(mod, getPlane, ctx, format, channels, sampleCount) {
  const total = channels * sampleCount;
  const out = new Float32Array(total);
  const heap = mod.HEAPU8;
  switch (format) {
    case 3:
      out.set(new Float32Array(heap.buffer, getPlane(ctx, 0), total));
      break;
    case 8:
      for (let c = 0; c < channels; c++) {
        out.set(new Float32Array(heap.buffer, getPlane(ctx, c), sampleCount), c * sampleCount);
      }
      break;
    case 6:
      for (let c = 0; c < channels; c++) {
        const plane = new Int16Array(heap.buffer, getPlane(ctx, c), sampleCount);
        const off = c * sampleCount;
        for (let i = 0; i < sampleCount; i++) out[off + i] = plane[i] / 32768;
      }
      break;
    case 7:
      for (let c = 0; c < channels; c++) {
        const plane = new Int32Array(heap.buffer, getPlane(ctx, c), sampleCount);
        const off = c * sampleCount;
        for (let i = 0; i < sampleCount; i++) out[off + i] = plane[i] / 2147483648;
      }
      break;
    case 1: {
      const raw = new Int16Array(heap.buffer, getPlane(ctx, 0), total);
      for (let i = 0; i < total; i++) out[i] = raw[i] / 32768;
      break;
    }
    case 2: {
      const raw = new Int32Array(heap.buffer, getPlane(ctx, 0), total);
      for (let i = 0; i < total; i++) out[i] = raw[i] / 2147483648;
      break;
    }
    default:
      throw new Error(`unsupported sample format ${format}`);
  }
  return out;
}

export const codecToId = (codec) => (codec === 'ac-3' || codec === 'ac3' ? 0 : 1);

export class Ac3Decoder {
  constructor(codecId, timescale) {
    this.codecId = codecId;
    this.timescale = timescale || 48000;
    this.api = null;
    this.ctx = 0;
  }

  async open() {
    const api = await loadModule();
    this.api = api;
    this.ctx = api.initDecoder(this.codecId);
    if (!this.ctx) throw new Error('AC-3 解码器初始化失败');
  }

  decode(esBytes, ptsSec) {
    const api = this.api;
    const ptr = api.configureDecodePacket(this.ctx, esBytes.byteLength);
    if (!ptr) throw new Error('configure_decode_packet 失败');
    api.mod.HEAPU8.set(esBytes, ptr);
    const ret = api.decodePacket(this.ctx, BigInt(Math.round(ptsSec * this.timescale)));
    if (ret !== 0) throw new Error(`AC-3 解码失败 code=${ret}`);
    const format = api.getFormat(this.ctx);
    const channels = api.getChannels(this.ctx);
    const sampleRate = api.getSampleRate(this.ctx);
    const sampleCount = api.getSampleCount(this.ctx);
    const pts = Number(api.getPts(this.ctx));
    const pcm = extractF32(api.mod, api.getPlanePtr, this.ctx, format, channels, sampleCount);
    return { pcm, channels, sampleRate, sampleCount, pts };
  }

  close() {
    if (this.ctx) {
      try {
        this.api?.closeDecoder(this.ctx);
      } catch {
        // ignore
      }
    }
    this.ctx = 0;
    this.api = null;
  }
}
