/**
 * SebiMejora — Motor WebGPU en cliente PC (Fase 1 Beta)
 *
 * - Interpolación generativa de fotogramas basada en Practical-RIFE 4.25 (MIT)
 *   ejecutada en WGSL puro sobre WebGPU con pesos FP16 empaquetados (11.35 MB),
 *   más respaldo inmediato de flujo óptico piramidal WGSL mientras descarga el modelo.
 * - Mejora de calidad / reescalado en GPU:
 *   · Anime: restauración y afinado de contornos estilo Anime4K + reescalado direccional + RCAS suave.
 *   · Películas y Series: AMD FidelityFX FSR 1.0 (EASU + RCAS) en WGSL.
 * - 100 % en la GPU del navegador de PC del usuario (0 % recursos del servidor).
 */
((globalScope) => {
  const MODEL_FILE = 'rife-4.25-fp16.safetensors';
  const MODEL_CACHE_NAME = 'sebitv-sebimejora-v1';
  const MOBILE_OR_TV_UA_RE =
    /Android|iPhone|iPad|iPod|Mobile|Tablet|SmartTV|SMART-TV|Tizen|Web0S|webOS|BRAVIA|AppleTV|CrKey|PlayStation|Xbox|Nintendo|FireTV|AFT[A-Z0-9]+|Roku|Viera|NetCast|HbbTV|Oculus|Quest|QtWebEngine|JellyfinMediaPlayer|Electron/i;
  const DESKTOP_OS_UA_RE = /Windows NT|Macintosh|Mac OS X|X11|Linux|CrOS/i;

  const QUALITY_TARGETS = {
    original: null,
    '1080p': { longSide: 1920, shortSide: 1080 },
    '1440p': { longSide: 2560, shortSide: 1440 },
    '2160p': { longSide: 3840, shortSide: 2160 },
  };

  function detectPcBrowser(env = null) {
    const nav = env || (typeof navigator !== 'undefined' ? navigator : {});
    const win = env || (typeof window !== 'undefined' ? window : {});
    const ua = String(nav.userAgent || '');
    const platform = String(nav.platform || '');
    const maxTouchPoints = Number(nav.maxTouchPoints || 0);
    const hasNativeShell = Boolean(env ? env.hasNativeShell : win.NativeShell);
    const hasJmpInfo = Boolean(env ? env.hasJmpInfo : win.jmpInfo || win.jellyfinDesktop);
    const matchPointerFine =
      env && typeof env.matchPointerFine === 'boolean'
        ? env.matchPointerFine
        : typeof win.matchMedia === 'function'
          ? Boolean(win.matchMedia('(hover: hover) and (pointer: fine)').matches)
          : false;

    if (hasNativeShell || hasJmpInfo) return false;
    if (MOBILE_OR_TV_UA_RE.test(ua)) return false;
    // iPadOS en modo "sitio de escritorio" se identifica como Macintosh pero tiene pantalla táctil multi-touch
    if ((platform === 'MacIntel' || /Macintosh/i.test(ua)) && maxTouchPoints > 1 && !matchPointerFine) return false;
    return DESKTOP_OS_UA_RE.test(ua) || matchPointerFine;
  }

  function computeTargetResolution({
    videoWidth,
    videoHeight,
    quality = 'original',
    screenWidth = 1920,
    screenHeight = 1080,
    devicePixelRatio = 1,
    maxDimension = 3840,
  }) {
    const vw = Math.max(2, Math.round(Number(videoWidth) || 0));
    const vh = Math.max(2, Math.round(Number(videoHeight) || 0));
    if (!vw || !vh || quality === 'original') {
      return { width: vw, height: vh, scale: 1, upscaling: false, enhanceOnly: false };
    }
    let box = QUALITY_TARGETS[quality] || null;
    if (quality === 'screen') {
      const dpr = Math.max(1, Math.min(Number(devicePixelRatio) || 1, 3));
      const pw = Math.round((Number(screenWidth) || 1920) * dpr);
      const ph = Math.round((Number(screenHeight) || 1080) * dpr);
      box = { longSide: Math.max(pw, ph), shortSide: Math.min(pw, ph) };
    }
    if (!box) {
      return { width: vw, height: vh, scale: 1, upscaling: false, enhanceOnly: false };
    }
    const vLong = Math.max(vw, vh);
    const vShort = Math.min(vw, vh);
    const rawScale = Math.min(box.longSide / vLong, box.shortSide / vShort);
    const maxAllowedScale = Math.min(maxDimension / vLong, maxDimension / vShort);
    // Nunca degradamos por debajo de la resolución nativa del vídeo
    const scale = Math.max(1, Math.min(rawScale, Math.max(1, maxAllowedScale)));
    const width = Math.max(2, Math.round(vw * scale) & ~1);
    const height = Math.max(2, Math.round(vh * scale) & ~1);
    const upscaling = width > vw + 2 || height > vh + 2;
    return { width, height, scale, upscaling, enhanceOnly: !upscaling };
  }

  function computeFlowDimensions(videoWidth, videoHeight, maxLongSide = 384) {
    const vw = Math.max(64, Number(videoWidth) || 1920);
    const vh = Math.max(64, Number(videoHeight) || 1080);
    const aspect = vw / vh;
    let w;
    let h;
    if (aspect >= 1) {
      w = maxLongSide;
      h = Math.round(maxLongSide / aspect);
    } else {
      h = maxLongSide;
      w = Math.round(maxLongSide * aspect);
    }
    const round64 = (n) => Math.max(64, Math.round(n / 64) * 64);
    return { width: round64(w), height: round64(h) };
  }

  function f16ToF32(h) {
    const sign = (h & 0x8000) ? -1 : 1;
    const exp = (h >> 10) & 0x1f;
    const frac = h & 0x03ff;
    if (exp === 0) return sign * Math.pow(2, -14) * (frac / 1024);
    if (exp === 31) return frac ? NaN : sign * Infinity;
    return sign * Math.pow(2, exp - 15) * (1 + frac / 1024);
  }

  function f32ToF16(val) {
    const f32 = f32ToF16._f32 || (f32ToF16._f32 = new Float32Array(1));
    const u32 = f32ToF16._u32 || (f32ToF16._u32 = new Uint32Array(f32.buffer));
    f32[0] = val;
    const x = u32[0];
    const sign = (x >> 16) & 0x8000;
    let exp = ((x >> 23) & 0xff) - 127 + 15;
    let mant = x & 0x007fffff;
    if (exp <= 0) {
      if (exp < -10) return sign;
      mant = (mant | 0x00800000) >> (1 - exp);
      return sign | ((mant + 0x00001000) >> 13);
    }
    if (exp >= 31) return sign | 0x7bff;
    return sign | ((exp << 10) + ((mant + 0x00001000) >> 13));
  }

  /**
   * Analiza diferencia global y por bloques (8x6) sobre luminancia reducida (64x36)
   * para distinguir con precisión frames repetidos de anime (on twos/threes), micro-movimiento
   * (boca/ojos) y cortes de escena reales, tolerando ruido de compresión H.264/HEVC.
   */
  function analyzeFrameDiff(prevLuma, currLuma, w = 64, h = 36, category = 'anime') {
    if (!prevLuma || !currLuma || prevLuma.length !== currLuma.length || !currLuma.length) {
      return { mad: 1, peakBlockMad: 1, changedBlocksRatio: 1, isDuplicate: false, isSceneCut: false };
    }
    const cols = 8;
    const rows = 6;
    const bw = Math.max(1, Math.floor(w / cols));
    const bh = Math.max(1, Math.floor(h / rows));
    let totalDiff = 0;
    let peakBlockMad = 0;
    let changedBlocks = 0;
    let totalBlocks = 0;

    for (let by = 0; by < rows; by++) {
      const y0 = by * bh;
      const y1 = by === rows - 1 ? h : y0 + bh;
      for (let bx = 0; bx < cols; bx++) {
        const x0 = bx * bw;
        const x1 = bx === cols - 1 ? w : x0 + bw;
        let bDiff = 0;
        let bCnt = 0;
        for (let y = y0; y < y1; y++) {
          const rowOff = y * w;
          for (let x = x0; x < x1; x++) {
            const d = Math.abs(currLuma[rowOff + x] - prevLuma[rowOff + x]);
            bDiff += d;
            bCnt++;
          }
        }
        totalDiff += bDiff;
        const bMad = bCnt ? bDiff / (bCnt * 255) : 0;
        if (bMad > peakBlockMad) peakBlockMad = bMad;
        if (bMad > 0.055) changedBlocks++;
        totalBlocks++;
      }
    }

    const mad = totalDiff / (currLuma.length * 255);
    const changedBlocksRatio = totalBlocks ? changedBlocks / totalBlocks : 0;
    const isSceneCut = mad > 0.165 || (mad > 0.11 && changedBlocksRatio > 0.72);
    const isDuplicate =
      !isSceneCut &&
      (category === 'anime'
        ? mad < 0.0085 && peakBlockMad < 0.026
        : mad < 0.0032 && peakBlockMad < 0.012);

    return { mad, peakBlockMad, changedBlocksRatio, isDuplicate, isSceneCut };
  }

  /**
   * Rastreador de cadencia temporal para anime (ones/twos/threes) y cine (24/30 FPS):
   * - Evita el efecto "doble velocidad + trompicón" al extender cada transición única
   *   a lo largo de su duración real (p. ej. 83.4 ms en anime a 12 dibujos/s, 125 ms a 8 dibujos/s).
   * - Usa reloj de medios suavizado (PLL) para eliminar el jitter 3:2 pulldown de monitores de 60/144 Hz.
   */
  class AnimeCadenceTracker {
    constructor(category = 'anime') {
      this.category = category;
      this.reset();
    }

    setCategory(category) {
      this.category = category || 'movies';
    }

    reset() {
      this.initialized = false;
      this.baseFrameSec = 1 / 23.976;
      this.lastRawMediaTime = -1;
      this.lastUniqueMediaTime = -1;
      this.consecutiveDups = 0;
      this.transitionStartMedia = 0;
      this.transitionDurationSec = this.baseFrameSec;
      this.isCutHold = false;
      // Reloj continuo PLL para eliminar jitter 3:2 de rVFC
      this.pllAnchorPerf = 0;
      this.pllAnchorMedia = 0;
      this.pllRate = 1;
      this.pllActive = false;
    }

    onFrame(mediaTime, nowMs, diff, playbackRate = 1) {
      const rate = Math.max(0.25, Number(playbackRate) || 1);
      const tSec = Number.isFinite(mediaTime) && mediaTime >= 0 ? mediaTime : nowMs / 1000;
      if (this.lastRawMediaTime >= 0) {
        const rawDt = tSec - this.lastRawMediaTime;
        if (rawDt > 0.008 && rawDt < 0.085) {
          this.baseFrameSec = this.baseFrameSec * 0.88 + rawDt * 0.12;
        } else if (rawDt < -0.08 || rawDt > 2.0) {
          this.reset();
        }
      }
      this.lastRawMediaTime = tSec;

      // Sincronización PLL suave del reloj de medios (sin saltos por 3:2 pulldown)
      if (!this.pllActive || Math.abs(rate - this.pllRate) > 0.01) {
        this.pllAnchorPerf = nowMs;
        this.pllAnchorMedia = tSec;
        this.pllRate = rate;
        this.pllActive = true;
      } else {
        const predicted = this.pllAnchorMedia + ((nowMs - this.pllAnchorPerf) / 1000) * this.pllRate;
        const err = tSec - predicted;
        if (Math.abs(err) > 0.25) {
          this.pllAnchorPerf = nowMs;
          this.pllAnchorMedia = tSec;
        } else {
          // Corrección suave del 10% por frame: elimina jitter de ±8ms sin acumular deriva
          this.pllAnchorMedia = predicted + err * 0.1;
          this.pllAnchorPerf = nowMs;
        }
      }

      if (!this.initialized) {
        this.initialized = true;
        this.lastUniqueMediaTime = tSec;
        this.consecutiveDups = 0;
        this.transitionStartMedia = tSec;
        this.transitionDurationSec = this.baseFrameSec;
        this.isCutHold = true;
        return { action: 'init', cadenceFrames: 1, durationSec: this.baseFrameSec };
      }

      if (diff?.isSceneCut) {
        this.lastUniqueMediaTime = tSec;
        this.consecutiveDups = 0;
        this.transitionStartMedia = tSec;
        this.transitionDurationSec = this.baseFrameSec;
        this.isCutHold = true;
        return { action: 'cut', cadenceFrames: 1, durationSec: this.baseFrameSec };
      }

      if (diff?.isDuplicate) {
        this.consecutiveDups++;
        return { action: 'hold', cadenceFrames: this.consecutiveDups + 1, durationSec: this.transitionDurationSec };
      }

      // Nuevo fotograma único real
      let cadenceFrames = 1;
      if (this.category === 'anime') {
        if (this.consecutiveDups === 1) cadenceFrames = 2;
        else if (this.consecutiveDups === 2) cadenceFrames = 3;
        else cadenceFrames = 1; // 0 dups (pan 24fps) o >=3 dups (reanudación tras plano fijo)
      }
      const durationSec = Math.max(0.014, cadenceFrames * this.baseFrameSec);
      this.lastUniqueMediaTime = tSec;
      this.consecutiveDups = 0;
      this.transitionStartMedia = tSec;
      this.transitionDurationSec = durationSec;
      this.isCutHold = false;
      return { action: 'transition', cadenceFrames, durationSec };
    }

    getAlpha(nowMs, playbackRate = 1) {
      if (!this.initialized || this.isCutHold || !this.pllActive) return 1.0;
      const rate = Math.max(0.25, Number(playbackRate) || 1);
      const smoothMedia = this.pllAnchorMedia + ((nowMs - this.pllAnchorPerf) / 1000) * rate;
      const elapsed = smoothMedia - this.transitionStartMedia;
      return Math.max(0, Math.min(1, elapsed / Math.max(0.012, this.transitionDurationSec)));
    }
  }

  function parseSafetensors(arrayBuffer) {
    const view = new DataView(arrayBuffer);
    if (arrayBuffer.byteLength < 16) throw new Error('Archivo safetensors demasiado pequeño');
    const headerLen = Number(view.getBigUint64(0, true));
    if (!Number.isFinite(headerLen) || headerLen <= 0 || 8 + headerLen > arrayBuffer.byteLength) {
      throw new Error('Cabecera safetensors inválida');
    }
    const headerBytes = new Uint8Array(arrayBuffer, 8, headerLen);
    const header = JSON.parse(new TextDecoder('utf-8').decode(headerBytes));
    const dataOffset = 8 + headerLen;
    const tensors = new Map();
    for (const [name, info] of Object.entries(header)) {
      if (name === '__metadata__' || !info?.data_offsets) continue;
      const [start, end] = info.data_offsets;
      tensors.set(name, {
        dtype: info.dtype,
        shape: info.shape,
        byteOffset: dataOffset + start,
        byteLength: end - start,
      });
    }
    return { tensors, dataOffset, buffer: arrayBuffer };
  }

  function readTensorAsFloat32(parsed, name) {
    const meta = parsed.tensors.get(name);
    if (!meta) throw new Error(`Tensor no encontrado: ${name}`);
    if (meta.dtype === 'F32') {
      const count = meta.byteLength / 4;
      const out = new Float32Array(count);
      const src = new DataView(parsed.buffer, meta.byteOffset, meta.byteLength);
      for (let i = 0; i < count; i++) out[i] = src.getFloat32(i * 4, true);
      return { data: out, shape: meta.shape };
    }
    if (meta.dtype === 'F16') {
      const count = meta.byteLength / 2;
      const out = new Float32Array(count);
      const src = new DataView(parsed.buffer, meta.byteOffset, meta.byteLength);
      for (let i = 0; i < count; i++) out[i] = f16ToF32(src.getUint16(i * 2, true));
      return { data: out, shape: meta.shape };
    }
    throw new Error(`Tipo de tensor no soportado: ${meta.dtype} (${name})`);
  }

  /**
   * Empaqueta pesos de Conv2d [outC, inC, kH, kW] o ConvTranspose2d [inC, outC, kH, kW]
   * en formato [oc4, kH*kW, ic4, 8] de u32 (dos FP16 por u32) para lectura coalescida vec4 en WGSL.
   * Si el tensor beta existe y difiere de 1.0, lo pliega en peso y sesgo automáticamente.
   */
  function packConvLayerWeights(parsed, weightName, biasName, { betaName = null, isTranspose = false } = {}) {
    const wInfo = readTensorAsFloat32(parsed, weightName);
    const bInfo = readTensorAsFloat32(parsed, biasName);
    const beta = betaName && parsed.tensors.has(betaName) ? readTensorAsFloat32(parsed, betaName).data : null;

    const shape = wInfo.shape;
    const outC = isTranspose ? shape[1] : shape[0];
    const inC = isTranspose ? shape[0] : shape[1];
    const kH = shape[2];
    const kW = shape[3];
    const kSize = kH * kW;
    const oc4 = Math.ceil(outC / 4);
    const ic4 = Math.ceil(inC / 4);

    const packedWeights = new Uint32Array(oc4 * kSize * ic4 * 8);
    const packedBias = new Float32Array(oc4 * 4);
    for (let oc = 0; oc < outC; oc++) {
      const s = beta ? beta[oc] : 1.0;
      packedBias[oc] = bInfo.data[oc] * s;
    }

    const wData = wInfo.data;
    for (let ob = 0; ob < oc4; ob++) {
      for (let ky = 0; ky < kH; ky++) {
        for (let kx = 0; kx < kW; kx++) {
          const kIdx = ky * kW + kx;
          for (let ib = 0; ib < ic4; ib++) {
            const dstBase = (((ob * kSize + kIdx) * ic4 + ib) * 8);
            for (let oj = 0; oj < 4; oj++) {
              const oc = ob * 4 + oj;
              const s = beta && oc < outC ? beta[oc] : 1.0;
              let v0 = 0;
              let v1 = 0;
              let v2 = 0;
              let v3 = 0;
              if (oc < outC) {
                const readW = (ic) => {
                  if (ic >= inC) return 0;
                  const idx = isTranspose
                    ? (((ic * outC + oc) * kH + ky) * kW + kx)
                    : (((oc * inC + ic) * kH + ky) * kW + kx);
                  return wData[idx] * s;
                };
                v0 = readW(ib * 4 + 0);
                v1 = readW(ib * 4 + 1);
                v2 = readW(ib * 4 + 2);
                v3 = readW(ib * 4 + 3);
              }
              packedWeights[dstBase + oj * 2 + 0] = (f32ToF16(v0) & 0xffff) | ((f32ToF16(v1) & 0xffff) << 16);
              packedWeights[dstBase + oj * 2 + 1] = (f32ToF16(v2) & 0xffff) | ((f32ToF16(v3) & 0xffff) << 16);
            }
          }
        }
      }
    }

    return { inC, outC, ic4, oc4, kH, kW, packedWeights, packedBias };
  }

  /* =========================================================================
     Shaders WGSL: Captura, Detector de Escenas, RIFE 4.25, Flujo Óptico de Respaldo,
     Síntesis Continua con Advección, Anime4K y AMD FSR 1.0 (EASU + RCAS)
     ========================================================================= */

  const WGSL_VIDEO_CAPTURE = /* wgsl */ `
    @group(0) @binding(0) var extTex: texture_external;
    @group(0) @binding(1) var samp: sampler;

    struct VSOut {
      @builtin(position) pos: vec4<f32>,
      @location(0) uv: vec2<f32>,
    };

    @vertex fn vs(@builtin(vertex_index) vid: u32) -> VSOut {
      var p = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
      var out: VSOut;
      out.pos = vec4<f32>(p[vid], 0.0, 1.0);
      out.uv = vec2<f32>(p[vid].x * 0.5 + 0.5, 0.5 - p[vid].y * 0.5);
      return out;
    }

    @fragment fn fs(in: VSOut) -> @location(0) vec4<f32> {
      let c = textureSampleBaseClampToEdge(extTex, samp, in.uv);
      return vec4<f32>(c.rgb, 1.0);
    }
  `;

  // Reduce 32x18 muestras de frame0 y frame1 en GPU (0 stall CPU) para detectar cortes de escena y frames duplicados (anime)
  const WGSL_SCENE_ANALYZE = /* wgsl */ `
    struct SceneInfo {
      mad: f32,
      isSceneCut: u32,
      isDuplicate: u32,
      pad: u32,
    };
    @group(0) @binding(0) var tex0: texture_2d<f32>;
    @group(0) @binding(1) var tex1: texture_2d<f32>;
    @group(0) @binding(2) var samp: sampler;
    @group(0) @binding(3) var<storage, read_write> outInfo: SceneInfo;

    var<workgroup> partial: array<f32, 256>;

    @compute @workgroup_size(16, 16, 1)
    fn main(@builtin(local_invocation_id) lid: vec3<u32>, @builtin(local_invocation_index) lidx: u32) {
      let uv = (vec2<f32>(lid.xy) + 0.5) / vec2<f32>(16.0, 16.0);
      let c0 = textureSampleLevel(tex0, samp, uv, 0.0).rgb;
      let c1 = textureSampleLevel(tex1, samp, uv, 0.0).rgb;
      let diff = abs(c0 - c1);
      partial[lidx] = (diff.r + diff.g + diff.b) / 3.0;
      workgroupBarrier();

      var stride = 128u;
      loop {
        if (stride == 0u) { break; }
        if (lidx < stride) {
          partial[lidx] = partial[lidx] + partial[lidx + stride];
        }
        workgroupBarrier();
        stride = stride >> 1u;
      }

      if (lidx == 0u) {
        let mad = partial[0] / 256.0;
        outInfo.mad = mad;
        outInfo.isSceneCut = select(0u, 1u, mad > 0.175);
        outInfo.isDuplicate = select(0u, 1u, mad < 0.0018);
        outInfo.pad = 0u;
      }
    }
  `;

  // Convierte textura RGBA de vídeo a buffer NHWC vec4 [W_flow, H_flow, 1 vec4] (RGB + 0)
  const WGSL_TEX_TO_VEC4BUF = /* wgsl */ `
    struct Params {
      w: u32,
      h: u32,
      pad0: u32,
      pad1: u32,
    };
    @group(0) @binding(0) var srcTex: texture_2d<f32>;
    @group(0) @binding(1) var samp: sampler;
    @group(0) @binding(2) var<storage, read_write> dstBuf: array<vec4<f32>>;
    @group(0) @binding(3) var<uniform> p: Params;

    @compute @workgroup_size(8, 8, 1)
    fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
      if (gid.x >= p.w || gid.y >= p.h) { return; }
      let uv = (vec2<f32>(gid.xy) + 0.5) / vec2<f32>(f32(p.w), f32(p.h));
      let c = textureSampleLevel(srcTex, samp, uv, 0.0).rgb;
      dstBuf[gid.y * p.w + gid.x] = vec4<f32>(c, 0.0);
    }
  `;

  // Conv2d 3x3 (stride 1 o 2, padding 1, residual opcional, LeakyReLU 0.2 opcional) con pesos FP16 empaquetados
  const WGSL_CONV2D_3X3 = /* wgsl */ `
    struct ConvParams {
      inW: u32,
      inH: u32,
      outW: u32,
      outH: u32,
      ic4: u32,
      oc4: u32,
      stride: u32,
      flags: u32, // bit 0: leakyRelu(0.2), bit 1: addResidual
    };
    @group(0) @binding(0) var<storage, read> inBuf: array<vec4<f32>>;
    @group(0) @binding(1) var<storage, read> wBuf: array<u32>;
    @group(0) @binding(2) var<storage, read> bBuf: array<vec4<f32>>;
    @group(0) @binding(3) var<storage, read_write> outBuf: array<vec4<f32>>;
    @group(0) @binding(4) var<uniform> p: ConvParams;

    @compute @workgroup_size(8, 8, 1)
    fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
      let ox = gid.x;
      let oy = gid.y;
      let ob = gid.z;
      if (ox >= p.outW || oy >= p.outH || ob >= p.oc4) { return; }

      var acc = bBuf[ob];
      let baseIx = i32(ox * p.stride) - 1;
      let baseIy = i32(oy * p.stride) - 1;
      let inW = i32(p.inW);
      let inH = i32(p.inH);
      let ic4 = p.ic4;
      let wObBase = ob * 9u * ic4 * 8u;

      for (var ky = 0; ky < 3; ky = ky + 1) {
        let iy = baseIy + ky;
        if (iy < 0 || iy >= inH) { continue; }
        let rowBase = u32(iy) * p.inW;
        for (var kx = 0; kx < 3; kx = kx + 1) {
          let ix = baseIx + kx;
          if (ix < 0 || ix >= inW) { continue; }
          let kIdx = u32(ky * 3 + kx);
          let inPixBase = (rowBase + u32(ix)) * ic4;
          let wTapBase = wObBase + kIdx * ic4 * 8u;
          for (var ib = 0u; ib < ic4; ib = ib + 1u) {
            let inp = inBuf[inPixBase + ib];
            let wi = wTapBase + ib * 8u;
            let w0 = vec4<f32>(unpack2x16float(wBuf[wi + 0u]), unpack2x16float(wBuf[wi + 1u]));
            let w1 = vec4<f32>(unpack2x16float(wBuf[wi + 2u]), unpack2x16float(wBuf[wi + 3u]));
            let w2 = vec4<f32>(unpack2x16float(wBuf[wi + 4u]), unpack2x16float(wBuf[wi + 5u]));
            let w3 = vec4<f32>(unpack2x16float(wBuf[wi + 6u]), unpack2x16float(wBuf[wi + 7u]));
            acc.x = acc.x + dot(inp, w0);
            acc.y = acc.y + dot(inp, w1);
            acc.z = acc.z + dot(inp, w2);
            acc.w = acc.w + dot(inp, w3);
          }
        }
      }

      let outIdx = (oy * p.outW + ox) * p.oc4 + ob;
      if ((p.flags & 2u) != 0u) {
        acc = acc + inBuf[outIdx];
      }
      if ((p.flags & 1u) != 0u) {
        acc = select(acc * 0.2, acc, acc >= vec4<f32>(0.0));
      }
      outBuf[outIdx] = acc;
    }
  `;

  // ConvTranspose2d 4x4 stride 2 padding 1 (solo lee los 4 taps activos por píxel de salida)
  const WGSL_CONV_TRANSPOSE_4X4_S2 = /* wgsl */ `
    struct DeconvParams {
      inW: u32,
      inH: u32,
      outW: u32,
      outH: u32,
      ic4: u32,
      oc4: u32,
      pad0: u32,
      pad1: u32,
    };
    @group(0) @binding(0) var<storage, read> inBuf: array<vec4<f32>>;
    @group(0) @binding(1) var<storage, read> wBuf: array<u32>;
    @group(0) @binding(2) var<storage, read> bBuf: array<vec4<f32>>;
    @group(0) @binding(3) var<storage, read_write> outBuf: array<vec4<f32>>;
    @group(0) @binding(4) var<uniform> p: DeconvParams;

    @compute @workgroup_size(8, 8, 1)
    fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
      let ox = gid.x;
      let oy = gid.y;
      let ob = gid.z;
      if (ox >= p.outW || oy >= p.outH || ob >= p.oc4) { return; }

      var acc = bBuf[ob];
      let ic4 = p.ic4;
      let inW = i32(p.inW);
      let inH = i32(p.inH);
      let wObBase = ob * 16u * ic4 * 8u;

      let qx = i32(ox >> 1u);
      let rx = ox & 1u;
      let qy = i32(oy >> 1u);
      let ry = oy & 1u;

      // rx==0 -> kx in {1,3}, ix in {qx, qx-1}; rx==1 -> kx in {0,2}, ix in {qx+1, qx}
      let kys = select(vec2<u32>(0u, 2u), vec2<u32>(1u, 3u), ry == 0u);
      let iys = select(vec2<i32>(qy + 1, qy), vec2<i32>(qy, qy - 1), ry == 0u);
      let kxs = select(vec2<u32>(0u, 2u), vec2<u32>(1u, 3u), rx == 0u);
      let ixs = select(vec2<i32>(qx + 1, qx), vec2<i32>(qx, qx - 1), rx == 0u);

      for (var ty = 0; ty < 2; ty = ty + 1) {
        let iy = iys[ty];
        if (iy < 0 || iy >= inH) { continue; }
        let ky = kys[ty];
        let rowBase = u32(iy) * p.inW;
        for (var tx = 0; tx < 2; tx = tx + 1) {
          let ix = ixs[tx];
          if (ix < 0 || ix >= inW) { continue; }
          let kx = kxs[tx];
          let kIdx = ky * 4u + kx;
          let inPixBase = (rowBase + u32(ix)) * ic4;
          let wTapBase = wObBase + kIdx * ic4 * 8u;
          for (var ib = 0u; ib < ic4; ib = ib + 1u) {
            let inp = inBuf[inPixBase + ib];
            let wi = wTapBase + ib * 8u;
            let w0 = vec4<f32>(unpack2x16float(wBuf[wi + 0u]), unpack2x16float(wBuf[wi + 1u]));
            let w1 = vec4<f32>(unpack2x16float(wBuf[wi + 2u]), unpack2x16float(wBuf[wi + 3u]));
            let w2 = vec4<f32>(unpack2x16float(wBuf[wi + 4u]), unpack2x16float(wBuf[wi + 5u]));
            let w3 = vec4<f32>(unpack2x16float(wBuf[wi + 6u]), unpack2x16float(wBuf[wi + 7u]));
            acc.x = acc.x + dot(inp, w0);
            acc.y = acc.y + dot(inp, w1);
            acc.z = acc.z + dot(inp, w2);
            acc.w = acc.w + dot(inp, w3);
          }
        }
      }

      outBuf[(oy * p.outW + ox) * p.oc4 + ob] = acc;
    }
  `;

  // Warp exacto a resolución completa de trabajo (align_corners=True) antes de downsampling en IFBlock 1..4
  // Usa 5 storage buffers (<= límite universal WebGPU de 8 por etapa): 1 pase para (img0,f0) y 1 pase para (img1,f1)
  const WGSL_WARP_FULL = /* wgsl */ `
    struct WarpParams {
      w: u32,
      h: u32,
      useFlow1: u32,
      pad1: u32,
    };
    @group(0) @binding(0) var<storage, read> srcImg: array<vec4<f32>>;
    @group(0) @binding(1) var<storage, read> srcFeat: array<vec4<f32>>;
    @group(0) @binding(2) var<storage, read> flowBuf: array<vec4<f32>>;
    @group(0) @binding(3) var<storage, read_write> dstImg: array<vec4<f32>>;
    @group(0) @binding(4) var<storage, read_write> dstFeat: array<vec4<f32>>;
    @group(0) @binding(5) var<uniform> p: WarpParams;

    fn sampleV4(buf: ptr<storage, array<vec4<f32>>, read>, x: f32, y: f32) -> vec4<f32> {
      let cx = clamp(x, 0.0, f32(p.w - 1u));
      let cy = clamp(y, 0.0, f32(p.h - 1u));
      let x0 = u32(floor(cx));
      let y0 = u32(floor(cy));
      let x1 = min(x0 + 1u, p.w - 1u);
      let y1 = min(y0 + 1u, p.h - 1u);
      let fx = cx - f32(x0);
      let fy = cy - f32(y0);
      let v00 = (*buf)[y0 * p.w + x0];
      let v10 = (*buf)[y0 * p.w + x1];
      let v01 = (*buf)[y1 * p.w + x0];
      let v11 = (*buf)[y1 * p.w + x1];
      return mix(mix(v00, v10, fx), mix(v01, v11, fx), fy);
    }

    @compute @workgroup_size(8, 8, 1)
    fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
      if (gid.x >= p.w || gid.y >= p.h) { return; }
      let idx = gid.y * p.w + gid.x;
      let fl = flowBuf[idx];
      let fx = select(fl.x, fl.z, p.useFlow1 != 0u);
      let fy = select(fl.y, fl.w, p.useFlow1 != 0u);
      let sx = f32(gid.x) + fx;
      let sy = f32(gid.y) + fy;
      dstImg[idx] = sampleV4(&srcImg, sx, sy);
      dstFeat[idx] = sampleV4(&srcFeat, sx, sy);
    }
  `;

  // Suavizado bilateral 3x3 del campo de flujo (preserva bordes de movimiento y elimina micro-temblor neuronal)
  const WGSL_SMOOTH_FLOW = /* wgsl */ `
    struct SmoothParams {
      w: u32,
      h: u32,
      pad0: u32,
      pad1: u32,
    };
    @group(0) @binding(0) var<storage, read> inFlow: array<vec4<f32>>;
    @group(0) @binding(1) var<storage, read_write> outFlow: array<vec4<f32>>;
    @group(0) @binding(2) var<uniform> p: SmoothParams;

    @compute @workgroup_size(8, 8, 1)
    fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
      if (gid.x >= p.w || gid.y >= p.h) { return; }
      let cx = i32(gid.x);
      let cy = i32(gid.y);
      let center = inFlow[gid.y * p.w + gid.x];
      var acc = center;
      var wSum = 1.0;

      for (var dy = -1; dy <= 1; dy = dy + 1) {
        let ny = u32(clamp(cy + dy, 0, i32(p.h) - 1));
        for (var dx = -1; dx <= 1; dx = dx + 1) {
          if (dx == 0 && dy == 0) { continue; }
          let nx = u32(clamp(cx + dx, 0, i32(p.w) - 1));
          let nb = inFlow[ny * p.w + nx];
          let diff = nb - center;
          let d2 = dot(diff, diff);
          // Preservar discontinuidades reales de movimiento entre personaje y fondo
          let w = exp(-d2 * 0.45) * select(0.5, 0.75, dx == 0 || dy == 0);
          acc = acc + nb * w;
          wSum = wSum + w;
        }
      }

      var fl = acc / wSum;
      // Zona muerta subpíxel para suprimir ruido residual en zonas planas
      let mag = length(fl.xy) + length(fl.zw);
      let gate = smoothstep(0.16, 0.55, mag);
      outFlow[gid.y * p.w + gid.x] = fl * gate;
    }
  `;

  // Empaqueta y escala (align_corners=False) la entrada de cada IFBlock:
  // block0 (isFirst=1): [img0(3), img1(3), f0(4), f1(4), t(1), pad(1)] -> 4 vec4 (16 ch)
  // block1..4 (isFirst=0): [wImg0(3), wImg1(3), wf0(4), wf1(4), t(1), mask(1), feat(8), flow/scale(4)] -> 7 vec4 (28 ch)
  const WGSL_PACK_IFBLOCK_INPUT = /* wgsl */ `
    struct PackParams {
      fullW: u32,
      fullH: u32,
      outW: u32,
      outH: u32,
      scale: f32,
      timestep: f32,
      isFirst: u32,
      pad: u32,
    };
    @group(0) @binding(0) var<storage, read> img0Buf: array<vec4<f32>>;
    @group(0) @binding(1) var<storage, read> img1Buf: array<vec4<f32>>;
    @group(0) @binding(2) var<storage, read> f0Buf: array<vec4<f32>>;
    @group(0) @binding(3) var<storage, read> f1Buf: array<vec4<f32>>;
    @group(0) @binding(4) var<storage, read> flowBuf: array<vec4<f32>>;
    @group(0) @binding(5) var<storage, read> maskBuf: array<f32>;
    @group(0) @binding(6) var<storage, read> featBuf: array<vec4<f32>>; // 2 vec4 por píxel (8 ch)
    @group(0) @binding(7) var<storage, read_write> outBuf: array<vec4<f32>>;
    @group(0) @binding(8) var<uniform> p: PackParams;

    fn sampleVec4(buf: ptr<storage, array<vec4<f32>>, read>, x: f32, y: f32, w: u32, h: u32, stride: u32, off: u32) -> vec4<f32> {
      let cx = clamp(x, 0.0, f32(w - 1u));
      let cy = clamp(y, 0.0, f32(h - 1u));
      let x0 = u32(floor(cx));
      let y0 = u32(floor(cy));
      let x1 = min(x0 + 1u, w - 1u);
      let y1 = min(y0 + 1u, h - 1u);
      let fx = cx - f32(x0);
      let fy = cy - f32(y0);
      let v00 = (*buf)[(y0 * w + x0) * stride + off];
      let v10 = (*buf)[(y0 * w + x1) * stride + off];
      let v01 = (*buf)[(y1 * w + x0) * stride + off];
      let v11 = (*buf)[(y1 * w + x1) * stride + off];
      return mix(mix(v00, v10, fx), mix(v01, v11, fx), fy);
    }

    fn sampleScalar(buf: ptr<storage, array<f32>, read>, x: f32, y: f32, w: u32, h: u32) -> f32 {
      let cx = clamp(x, 0.0, f32(w - 1u));
      let cy = clamp(y, 0.0, f32(h - 1u));
      let x0 = u32(floor(cx));
      let y0 = u32(floor(cy));
      let x1 = min(x0 + 1u, w - 1u);
      let y1 = min(y0 + 1u, h - 1u);
      let fx = cx - f32(x0);
      let fy = cy - f32(y0);
      let v00 = (*buf)[y0 * w + x0];
      let v10 = (*buf)[y0 * w + x1];
      let v01 = (*buf)[y1 * w + x0];
      let v11 = (*buf)[y1 * w + x1];
      return mix(mix(v00, v10, fx), mix(v01, v11, fx), fy);
    }

    @compute @workgroup_size(8, 8, 1)
    fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
      if (gid.x >= p.outW || gid.y >= p.outH) { return; }
      let sx = (f32(gid.x) + 0.5) * p.scale - 0.5;
      let sy = (f32(gid.y) + 0.5) * p.scale - 0.5;

      let i0 = sampleVec4(&img0Buf, sx, sy, p.fullW, p.fullH, 1u, 0u);
      let i1 = sampleVec4(&img1Buf, sx, sy, p.fullW, p.fullH, 1u, 0u);
      let f0 = sampleVec4(&f0Buf, sx, sy, p.fullW, p.fullH, 1u, 0u);
      let f1 = sampleVec4(&f1Buf, sx, sy, p.fullW, p.fullH, 1u, 0u);

      if (p.isFirst != 0u) {
        let base = (gid.y * p.outW + gid.x) * 4u;
        outBuf[base + 0u] = vec4<f32>(i0.x, i0.y, i0.z, i1.x);
        outBuf[base + 1u] = vec4<f32>(i1.y, i1.z, f0.x, f0.y);
        outBuf[base + 2u] = vec4<f32>(f0.z, f0.w, f1.x, f1.y);
        outBuf[base + 3u] = vec4<f32>(f1.z, f1.w, p.timestep, 0.0);
        return;
      }

      // img0Buf/img1Buf/f0Buf/f1Buf ya están warpeados a resolución completa por WGSL_WARP_FULL (paridad 100% IFNet)
      let fl = sampleVec4(&flowBuf, sx, sy, p.fullW, p.fullH, 1u, 0u);
      let m = sampleScalar(&maskBuf, sx, sy, p.fullW, p.fullH);
      let ft0 = sampleVec4(&featBuf, sx, sy, p.fullW, p.fullH, 2u, 0u);
      let ft1 = sampleVec4(&featBuf, sx, sy, p.fullW, p.fullH, 2u, 1u);
      let flScaled = fl / p.scale;

      let base = (gid.y * p.outW + gid.x) * 7u;
      outBuf[base + 0u] = vec4<f32>(i0.x, i0.y, i0.z, i1.x);
      outBuf[base + 1u] = vec4<f32>(i1.y, i1.z, f0.x, f0.y);
      outBuf[base + 2u] = vec4<f32>(f0.z, f0.w, f1.x, f1.y);
      outBuf[base + 3u] = vec4<f32>(f1.z, f1.w, p.timestep, m);
      outBuf[base + 4u] = ft0;
      outBuf[base + 5u] = ft1;
      outBuf[base + 6u] = flScaled;
    }
  `;

  // PixelShuffle(2) de 52 canales -> 13 canales [flow(4), mask(1), feat(8)] + bilinear resize x scale + residual flow
  const WGSL_UNPACK_IFBLOCK_OUTPUT = /* wgsl */ `
    struct UnpackParams {
      inW: u32,   // ancho tras lastconv (antes de PixelShuffle)
      inH: u32,   // alto tras lastconv (antes de PixelShuffle)
      fullW: u32, // W_flow
      fullH: u32, // H_flow
      scale: f32,
      isFirst: u32,
      pad0: u32,
      pad1: u32,
    };
    @group(0) @binding(0) var<storage, read> lastBuf: array<vec4<f32>>; // 13 vec4 (52 ch) por píxel de (inW, inH)
    @group(0) @binding(1) var<storage, read_write> flowBuf: array<vec4<f32>>;
    @group(0) @binding(2) var<storage, read_write> maskBuf: array<f32>;
    @group(0) @binding(3) var<storage, read_write> featBuf: array<vec4<f32>>; // 2 vec4 por píxel
    @group(0) @binding(4) var<uniform> p: UnpackParams;

    // Lee el canal c (0..12) tras PixelShuffle(2) en coordenada entera (px, py) de [2*inW, 2*inH]
    fn readPS(px: u32, py: u32, c: u32) -> f32 {
      let sx = px >> 1u;
      let sy = py >> 1u;
      let sub = ((py & 1u) << 1u) | (px & 1u);
      // En PyTorch PixelShuffle(2), canal c en subpíxel sub viene del canal c*4 + sub
      // Como 52 canales están en 13 vec4, canal c*4 + sub es exactamente lastBuf[(sy*inW + sx)*13 + c][sub]!!
      let v = lastBuf[(sy * p.inW + sx) * 13u + c];
      return v[sub];
    }

    fn samplePS(cx: f32, cy: f32, psW: u32, psH: u32, c: u32) -> f32 {
      let x = clamp(cx, 0.0, f32(psW - 1u));
      let y = clamp(cy, 0.0, f32(psH - 1u));
      let x0 = u32(floor(x));
      let y0 = u32(floor(y));
      let x1 = min(x0 + 1u, psW - 1u);
      let y1 = min(y0 + 1u, psH - 1u);
      let fx = x - f32(x0);
      let fy = y - f32(y0);
      let v00 = readPS(x0, y0, c);
      let v10 = readPS(x1, y0, c);
      let v01 = readPS(x0, y1, c);
      let v11 = readPS(x1, y1, c);
      return mix(mix(v00, v10, fx), mix(v01, v11, fx), fy);
    }

    @compute @workgroup_size(8, 8, 1)
    fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
      if (gid.x >= p.fullW || gid.y >= p.fullH) { return; }
      let psW = p.inW * 2u;
      let psH = p.inH * 2u;
      let cx = (f32(gid.x) + 0.5) / p.scale - 0.5;
      let cy = (f32(gid.y) + 0.5) / p.scale - 0.5;

      let fd = vec4<f32>(
        samplePS(cx, cy, psW, psH, 0u),
        samplePS(cx, cy, psW, psH, 1u),
        samplePS(cx, cy, psW, psH, 2u),
        samplePS(cx, cy, psW, psH, 3u)
      ) * p.scale;
      let m = samplePS(cx, cy, psW, psH, 4u);
      let ft0 = vec4<f32>(
        samplePS(cx, cy, psW, psH, 5u),
        samplePS(cx, cy, psW, psH, 6u),
        samplePS(cx, cy, psW, psH, 7u),
        samplePS(cx, cy, psW, psH, 8u)
      );
      let ft1 = vec4<f32>(
        samplePS(cx, cy, psW, psH, 9u),
        samplePS(cx, cy, psW, psH, 10u),
        samplePS(cx, cy, psW, psH, 11u),
        samplePS(cx, cy, psW, psH, 12u)
      );

      let idx = gid.y * p.fullW + gid.x;
      if (p.isFirst != 0u) {
        flowBuf[idx] = fd;
      } else {
        flowBuf[idx] = flowBuf[idx] + fd;
      }
      maskBuf[idx] = m;
      featBuf[idx * 2u + 0u] = ft0;
      featBuf[idx * 2u + 1u] = ft1;
    }
  `;

  // Respaldo instantáneo: flujo óptico denso Lucas-Kanade por bloques en WGSL (mientras descargan los 11 MB de RIFE 4.25)
  const WGSL_FALLBACK_OPTICAL_FLOW = /* wgsl */ `
    struct FlowParams {
      w: u32,
      h: u32,
      pad0: u32,
      pad1: u32,
    };
    @group(0) @binding(0) var<storage, read> img0Buf: array<vec4<f32>>;
    @group(0) @binding(1) var<storage, read> img1Buf: array<vec4<f32>>;
    @group(0) @binding(2) var<storage, read_write> flowBuf: array<vec4<f32>>;
    @group(0) @binding(3) var<storage, read_write> maskBuf: array<f32>;
    @group(0) @binding(4) var<uniform> p: FlowParams;

    fn luma(c: vec3<f32>) -> f32 {
      return dot(c, vec3<f32>(0.299, 0.587, 0.114));
    }

    fn getLuma(buf: ptr<storage, array<vec4<f32>>, read>, x: i32, y: i32) -> f32 {
      let cx = u32(clamp(x, 0, i32(p.w) - 1));
      let cy = u32(clamp(y, 0, i32(p.h) - 1));
      return luma((*buf)[cy * p.w + cx].rgb);
    }

    @compute @workgroup_size(8, 8, 1)
    fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
      if (gid.x >= p.w || gid.y >= p.h) { return; }
      let x = i32(gid.x);
      let y = i32(gid.y);
      var sxx = 0.0;
      var syy = 0.0;
      var sxy = 0.0;
      var sxt = 0.0;
      var syt = 0.0;

      for (var dy = -2; dy <= 2; dy = dy + 1) {
        for (var dx = -2; dx <= 2; dx = dx + 1) {
          let lx0 = getLuma(&img0Buf, x + dx - 1, y + dy);
          let lx1 = getLuma(&img0Buf, x + dx + 1, y + dy);
          let ly0 = getLuma(&img0Buf, x + dx, y + dy - 1);
          let ly1 = getLuma(&img0Buf, x + dx, y + dy + 1);
          let ix = (lx1 - lx0) * 0.5;
          let iy = (ly1 - ly0) * 0.5;
          let it = getLuma(&img1Buf, x + dx, y + dy) - getLuma(&img0Buf, x + dx, y + dy);
          sxx = sxx + ix * ix;
          syy = syy + iy * iy;
          sxy = sxy + ix * iy;
          sxt = sxt + ix * it;
          syt = syt + iy * it;
        }
      }

      let reg = 0.004;
      let a = sxx + reg;
      let d = syy + reg;
      let det = a * d - sxy * sxy;
      var vx = 0.0;
      var vy = 0.0;
      if (abs(det) > 1e-6) {
        vx = clamp((-d * sxt + sxy * syt) / det, -12.0, 12.0);
        vy = clamp((sxy * sxt - a * syt) / det, -12.0, 12.0);
      }
      // Flujo desde punto medio t=0.5 hacia frame0 (-0.5*v) y frame1 (+0.5*v)
      let idx = gid.y * p.w + gid.x;
      flowBuf[idx] = vec4<f32>(-0.5 * vx, -0.5 * vy, 0.5 * vx, 0.5 * vy);
      maskBuf[idx] = 0.0; // sigmoid(0) = 0.5
    }
  `;

  // Síntesis a resolución nativa completa del vídeo con:
  // - Bloqueo de regiones estáticas por píxel (elimina el temblor de 1-2 px / "cartoon wobble" en líneas quietas)
  // - Advección temporal continua t in [0, 1] sobre el campo de flujo RIFE 4.25 suavizado
  // - Guardia anti-fantasma por consistencia de warp en contornos finos de anime
  const WGSL_SYNTHESIZE_FRAME = /* wgsl */ `
    struct SynthParams {
      outW: u32,
      outH: u32,
      flowW: u32,
      flowH: u32,
      t: f32,
      interpolate: u32,
      isAnime: u32,
      pad1: u32,
    };
    struct SceneInfo {
      mad: f32,
      isSceneCut: u32,
      isDuplicate: u32,
      pad: u32,
    };
    @group(0) @binding(0) var tex0: texture_2d<f32>;
    @group(0) @binding(1) var tex1: texture_2d<f32>;
    @group(0) @binding(2) var samp: sampler;
    @group(0) @binding(3) var<storage, read> flowBuf: array<vec4<f32>>;
    @group(0) @binding(4) var<storage, read> maskBuf: array<f32>;
    @group(0) @binding(5) var<storage, read> sceneInfo: SceneInfo;
    @group(0) @binding(6) var<uniform> p: SynthParams;

    struct VSOut {
      @builtin(position) pos: vec4<f32>,
      @location(0) uv: vec2<f32>,
    };

    @vertex fn vs(@builtin(vertex_index) vid: u32) -> VSOut {
      var pts = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
      var out: VSOut;
      out.pos = vec4<f32>(pts[vid], 0.0, 1.0);
      out.uv = vec2<f32>(pts[vid].x * 0.5 + 0.5, 0.5 - pts[vid].y * 0.5);
      return out;
    }

    fn sampleFlow(uv: vec2<f32>) -> vec4<f32> {
      let fx = clamp(uv.x * f32(p.flowW - 1u), 0.0, f32(p.flowW - 1u));
      let fy = clamp(uv.y * f32(p.flowH - 1u), 0.0, f32(p.flowH - 1u));
      let x0 = u32(floor(fx));
      let y0 = u32(floor(fy));
      let x1 = min(x0 + 1u, p.flowW - 1u);
      let y1 = min(y0 + 1u, p.flowH - 1u);
      let ax = fx - f32(x0);
      let ay = fy - f32(y0);
      let v00 = flowBuf[y0 * p.flowW + x0];
      let v10 = flowBuf[y0 * p.flowW + x1];
      let v01 = flowBuf[y1 * p.flowW + x0];
      let v11 = flowBuf[y1 * p.flowW + x1];
      return mix(mix(v00, v10, ax), mix(v01, v11, ax), ay);
    }

    fn sampleMask(uv: vec2<f32>) -> f32 {
      let fx = clamp(uv.x * f32(p.flowW - 1u), 0.0, f32(p.flowW - 1u));
      let fy = clamp(uv.y * f32(p.flowH - 1u), 0.0, f32(p.flowH - 1u));
      let x0 = u32(floor(fx));
      let y0 = u32(floor(fy));
      let x1 = min(x0 + 1u, p.flowW - 1u);
      let y1 = min(y0 + 1u, p.flowH - 1u);
      let ax = fx - f32(x0);
      let ay = fy - f32(y0);
      let v00 = maskBuf[y0 * p.flowW + x0];
      let v10 = maskBuf[y0 * p.flowW + x1];
      let v01 = maskBuf[y1 * p.flowW + x0];
      let v11 = maskBuf[y1 * p.flowW + x1];
      return mix(mix(v00, v10, ax), mix(v01, v11, ax), ay);
    }

    fn rgbDiff(a: vec3<f32>, b: vec3<f32>) -> f32 {
      let d = abs(a - b);
      return max(d.r, max(d.g, d.b));
    }

    @fragment fn fs(in: VSOut) -> @location(0) vec4<f32> {
      let u1 = textureSampleLevel(tex1, samp, in.uv, 0.0).rgb;
      if (p.interpolate == 0u || sceneInfo.isSceneCut != 0u || sceneInfo.isDuplicate != 0u) {
        return vec4<f32>(u1, 1.0);
      }
      let t = clamp(p.t, 0.0, 1.0);
      let u0 = textureSampleLevel(tex0, samp, in.uv, 0.0).rgb;
      if (t <= 0.008) {
        return vec4<f32>(u0, 1.0);
      }
      if (t >= 0.992) {
        return vec4<f32>(u1, 1.0);
      }

      // Bloqueo de píxeles estáticos: si el vecindario local no cambió entre frame0 y frame1,
      // bloqueamos el flujo a 0 para evitar el bailoteo de 1-2 píxeles en personajes quietos y contornos de anime.
      let stepUv = vec2<f32>(1.5 / f32(max(p.outW, 1u)), 1.5 / f32(max(p.outH, 1u)));
      var localDiff = rgbDiff(u0, u1);
      localDiff = max(localDiff, rgbDiff(textureSampleLevel(tex0, samp, in.uv + vec2<f32>(stepUv.x, 0.0), 0.0).rgb, textureSampleLevel(tex1, samp, in.uv + vec2<f32>(stepUv.x, 0.0), 0.0).rgb));
      localDiff = max(localDiff, rgbDiff(textureSampleLevel(tex0, samp, in.uv - vec2<f32>(stepUv.x, 0.0), 0.0).rgb, textureSampleLevel(tex1, samp, in.uv - vec2<f32>(stepUv.x, 0.0), 0.0).rgb));
      localDiff = max(localDiff, rgbDiff(textureSampleLevel(tex0, samp, in.uv + vec2<f32>(0.0, stepUv.y), 0.0).rgb, textureSampleLevel(tex1, samp, in.uv + vec2<f32>(0.0, stepUv.y), 0.0).rgb));
      localDiff = max(localDiff, rgbDiff(textureSampleLevel(tex0, samp, in.uv - vec2<f32>(0.0, stepUv.y), 0.0).rgb, textureSampleLevel(tex1, samp, in.uv - vec2<f32>(0.0, stepUv.y), 0.0).rgb));

      let fl0 = sampleFlow(in.uv);
      let fl0Mag = length(fl0.xy) + length(fl0.zw);
      let diffLo = select(0.014, 0.022, p.isAnime != 0u);
      let diffHi = select(0.045, 0.065, p.isAnime != 0u);
      let magLo = select(0.24, 0.35, p.isAnime != 0u);
      let magHi = select(0.75, 1.05, p.isAnime != 0u);
      let smallMotionGate = smoothstep(diffLo, diffHi, localDiff) * smoothstep(magLo, magHi, fl0Mag);
      let coherentFlowGate = smoothstep(1.4, 2.8, fl0Mag);
      let motionGate = max(smallMotionGate, coherentFlowGate);

      if (motionGate < 0.002) {
        // Región estática: devolvemos imagen original nítida sin warp ni temblor de líneas
        return vec4<f32>(select(u0, u1, t >= 0.5), 1.0);
      }

      let invFlow = vec2<f32>(1.0 / f32(p.flowW - 1u), 1.0 / f32(p.flowH - 1u));
      let velUv = (fl0.zw - fl0.xy) * motionGate * invFlow;
      let midUv = clamp(in.uv + (0.5 - t) * velUv, vec2<f32>(0.0), vec2<f32>(1.0));
      let fl = sampleFlow(midUv) * motionGate;
      let mLogit = sampleMask(midUv);
      let mSig = 1.0 / (1.0 + exp(-clamp(mLogit, -12.0, 12.0)));

      let uv0 = clamp(in.uv + fl.xy * (2.0 * t) * invFlow, vec2<f32>(0.0), vec2<f32>(1.0));
      let uv1 = clamp(in.uv + fl.zw * (2.0 * (1.0 - t)) * invFlow, vec2<f32>(0.0), vec2<f32>(1.0));
      let c0 = textureSampleLevel(tex0, samp, uv0, 0.0).rgb;
      let c1 = textureSampleLevel(tex1, samp, uv1, 0.0).rgb;

      // Peso de oclusión temporal con guardia anti-fantasma cuando c0 y c1 discrepan en contornos finos
      let w0Num = (1.0 - t) * mSig;
      let w1Num = t * (1.0 - mSig);
      var w0 = w0Num / max(w0Num + w1Num, 1e-5);

      let warpErr = length(c0 - c1);
      let errHi = select(0.55, 0.42, p.isAnime != 0u);
      let ghostGuard = smoothstep(0.18, errHi, warpErr);
      let crispW0 = select(0.0, 1.0, w0 >= 0.5);
      w0 = mix(w0, crispW0, ghostGuard * 0.72);

      let interpCol = mix(c1, c0, w0);
      let staticCol = select(u0, u1, t >= 0.5);
      return vec4<f32>(mix(staticCol, interpCol, motionGate), 1.0);
    }
  `;

  // Reescalado y mejora de calidad en WGSL:
  // - mode=0 (original): copia exacta
  // - mode=1 (cine/series): AMD FidelityFX FSR 1.0 EASU (12-tap directional elliptical Lanczos2 + anti-ringing)
  // - mode=2 (anime): Anime4K-inspired gradient-guided restoration + directional edge sharpening upscale
  const WGSL_UPSCALE_PASS = /* wgsl */ `
    struct UpscaleParams {
      inW: f32,
      inH: f32,
      outW: f32,
      outH: f32,
      mode: u32, // 0=passthrough, 1=FSR1-EASU (movies/series), 2=Anime4K-Edge (anime)
      sharpness: f32,
      pad0: u32,
      pad1: u32,
    };
    @group(0) @binding(0) var srcTex: texture_2d<f32>;
    @group(0) @binding(1) var samp: sampler;
    @group(0) @binding(2) var<uniform> p: UpscaleParams;

    struct VSOut {
      @builtin(position) pos: vec4<f32>,
      @location(0) uv: vec2<f32>,
    };

    @vertex fn vs(@builtin(vertex_index) vid: u32) -> VSOut {
      var pts = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
      var out: VSOut;
      out.pos = vec4<f32>(pts[vid], 0.0, 1.0);
      out.uv = vec2<f32>(pts[vid].x * 0.5 + 0.5, 0.5 - pts[vid].y * 0.5);
      return out;
    }

    fn luma(c: vec3<f32>) -> f32 {
      return dot(c, vec3<f32>(0.299, 0.587, 0.114));
    }

    fn fetchTex(ip: vec2<i32>) -> vec3<f32> {
      let c = clamp(ip, vec2<i32>(0), vec2<i32>(i32(p.inW) - 1, i32(p.inH) - 1));
      return textureLoad(srcTex, c, 0).rgb;
    }

    // Kernel aproximado Lanczos2 con lóbulo configurable (FidelityFX EASU)
    fn easuTap(
      off: vec2<f32>,
      dir: vec2<f32>,
      len: vec2<f32>,
      lob: f32,
      clp: f32,
      col: vec3<f32>,
      aC: ptr<function, vec3<f32>>,
      aW: ptr<function, f32>
    ) {
      let rx = off.x * dir.x + off.y * dir.y;
      let ry = -off.x * dir.y + off.y * dir.x;
      let vx = rx * len.x;
      let vy = ry * len.y;
      let d2 = min(vx * vx + vy * vy, clp);
      let wB = 0.4 * d2 - 1.0;
      let wA = lob * d2 - 1.0;
      let w = (wB * wB * (25.0 / 16.0) - (25.0 / 16.0 - 1.0)) * (wA * wA);
      *aC = *aC + col * w;
      *aW = *aW + w;
    }

    fn easuSet(
      f: vec2<f32>,
      w: f32,
      lA: f32, lB: f32, lC: f32, lD: f32, lE: f32,
      dir: ptr<function, vec2<f32>>,
      len: ptr<function, f32>
    ) {
      let dc = lD - lC;
      let cb = lC - lB;
      let lenX = max(abs(dc), abs(cb));
      let invLenX = select(0.0, 1.0 / lenX, lenX > 1e-5);
      let dirX = lD - lB;
      (*dir).x = (*dir).x + dirX * w;
      let lx = clamp(abs(dirX) * invLenX, 0.0, 1.0);

      let ec = lE - lC;
      let ca = lC - lA;
      let lenY = max(abs(ec), abs(ca));
      let invLenY = select(0.0, 1.0 / lenY, lenY > 1e-5);
      let dirY = lE - lA;
      (*dir).y = (*dir).y + dirY * w;
      let ly = clamp(abs(dirY) * invLenY, 0.0, 1.0);
      *len = *len + (lx * lx + ly * ly) * 0.5 * w;
    }

    fn fsrEasu(uv: vec2<f32>) -> vec3<f32> {
      let pp = uv * vec2<f32>(p.inW, p.inH) - 0.5;
      let fp = floor(pp);
      let f = pp - fp;
      let ip = vec2<i32>(fp);

      // 12-tap cruz extendida (b,c / e,f,g,h / i,j,k,l / n,o)
      let b = fetchTex(ip + vec2<i32>(0, -1));
      let c = fetchTex(ip + vec2<i32>(1, -1));
      let e = fetchTex(ip + vec2<i32>(-1, 0));
      let fCol = fetchTex(ip + vec2<i32>(0, 0));
      let g = fetchTex(ip + vec2<i32>(1, 0));
      let h = fetchTex(ip + vec2<i32>(2, 0));
      let iCol = fetchTex(ip + vec2<i32>(-1, 1));
      let j = fetchTex(ip + vec2<i32>(0, 1));
      let k = fetchTex(ip + vec2<i32>(1, 1));
      let l = fetchTex(ip + vec2<i32>(2, 1));
      let n = fetchTex(ip + vec2<i32>(0, 2));
      let o = fetchTex(ip + vec2<i32>(1, 2));

      let lb = luma(b); let lc = luma(c);
      let le = luma(e); let lf = luma(fCol); let lg = luma(g); let lh = luma(h);
      let li = luma(iCol); let lj = luma(j); let lk = luma(k); let ll = luma(l);
      let ln = luma(n); let lo = luma(o);

      var dir = vec2<f32>(0.0);
      var len = 0.0;
      easuSet(f, (1.0 - f.x) * (1.0 - f.y), lb, le, lf, lg, lj, &dir, &len);
      easuSet(f, f.x * (1.0 - f.y), lc, lf, lg, lh, lk, &dir, &len);
      easuSet(f, (1.0 - f.x) * f.y, lf, li, lj, lk, ln, &dir, &len);
      easuSet(f, f.x * f.y, lg, lj, lk, ll, lo, &dir, &len);

      let dir2 = dot(dir, dir);
      let zro = dir2 < 1e-5;
      dir = select(dir * inverseSqrt(max(dir2, 1e-8)), vec2<f32>(1.0, 0.0), zro);
      len = len * len;

      let stretch = (dir.x * dir.x + dir.y * dir.y) / max(abs(dir.x), abs(dir.y));
      let len2 = vec2<f32>(1.0 + (stretch - 1.0) * len, 1.0 - 0.5 * len);
      let lob = 0.5 + ((1.0 / 4.0 - 0.04) - 0.5) * len;
      let clp = 1.0 / lob;

      let min4 = min(min(fCol, g), min(j, k));
      let max4 = max(max(fCol, g), max(j, k));

      var aC = vec3<f32>(0.0);
      var aW = 0.0;
      easuTap(vec2<f32>(0.0, -1.0) - f, dir, len2, lob, clp, b, &aC, &aW);
      easuTap(vec2<f32>(1.0, -1.0) - f, dir, len2, lob, clp, c, &aC, &aW);
      easuTap(vec2<f32>(-1.0, 0.0) - f, dir, len2, lob, clp, e, &aC, &aW);
      easuTap(vec2<f32>(0.0, 0.0) - f, dir, len2, lob, clp, fCol, &aC, &aW);
      easuTap(vec2<f32>(1.0, 0.0) - f, dir, len2, lob, clp, g, &aC, &aW);
      easuTap(vec2<f32>(2.0, 0.0) - f, dir, len2, lob, clp, h, &aC, &aW);
      easuTap(vec2<f32>(-1.0, 1.0) - f, dir, len2, lob, clp, iCol, &aC, &aW);
      easuTap(vec2<f32>(0.0, 1.0) - f, dir, len2, lob, clp, j, &aC, &aW);
      easuTap(vec2<f32>(1.0, 1.0) - f, dir, len2, lob, clp, k, &aC, &aW);
      easuTap(vec2<f32>(2.0, 1.0) - f, dir, len2, lob, clp, l, &aC, &aW);
      easuTap(vec2<f32>(0.0, 2.0) - f, dir, len2, lob, clp, n, &aC, &aW);
      easuTap(vec2<f32>(1.0, 2.0) - f, dir, len2, lob, clp, o, &aC, &aW);

      return clamp(aC / max(aW, 1e-5), min4, max4);
    }

    // Restauración y afinado de trazos oscuros estilo Anime4K sobre EASU direccional
    fn anime4kUpscale(uv: vec2<f32>) -> vec3<f32> {
      let base = fsrEasu(uv);
      let texel = vec2<f32>(1.0 / p.inW, 1.0 / p.inH);
      let tl = textureSampleLevel(srcTex, samp, uv + vec2<f32>(-texel.x, -texel.y), 0.0).rgb;
      let tc = textureSampleLevel(srcTex, samp, uv + vec2<f32>(0.0, -texel.y), 0.0).rgb;
      let tr = textureSampleLevel(srcTex, samp, uv + vec2<f32>(texel.x, -texel.y), 0.0).rgb;
      let ml = textureSampleLevel(srcTex, samp, uv + vec2<f32>(-texel.x, 0.0), 0.0).rgb;
      let mr = textureSampleLevel(srcTex, samp, uv + vec2<f32>(texel.x, 0.0), 0.0).rgb;
      let bl = textureSampleLevel(srcTex, samp, uv + vec2<f32>(-texel.x, texel.y), 0.0).rgb;
      let bc = textureSampleLevel(srcTex, samp, uv + vec2<f32>(0.0, texel.y), 0.0).rgb;
      let br = textureSampleLevel(srcTex, samp, uv + vec2<f32>(texel.x, texel.y), 0.0).rgb;

      // Sobel de luminancia para detectar bordes de tinta en anime
      let gx = (luma(tr) + 2.0 * luma(mr) + luma(br)) - (luma(tl) + 2.0 * luma(ml) + luma(bl));
      let gy = (luma(bl) + 2.0 * luma(bc) + luma(br)) - (luma(tl) + 2.0 * luma(tc) + luma(tr));
      let grad = clamp(sqrt(gx * gx + gy * gy), 0.0, 1.0);

      // Afinado de líneas oscuras (Darken/Thinning suave inspirado en Anime4K sin halos en planos)
      let minNb = min(min(min(tl, tc), min(tr, ml)), min(min(mr, bl), min(bc, br)));
      let maxNb = max(max(max(tl, tc), max(tr, ml)), max(max(mr, bl), max(bc, br)));
      let isDarkLine = step(luma(base), (luma(minNb) + luma(maxNb)) * 0.5);
      let thinned = mix(base, min(base, minNb), grad * 0.22 * isDarkLine);
      // Desenfoque inverso sutil en contornos con anti-ringing estricto
      let avg = (tc + bc + ml + mr) * 0.25;
      let enhanced = thinned + (thinned - avg) * (0.28 * grad);
      return clamp(enhanced, min(minNb, base), max(maxNb, base));
    }

    @fragment fn fs(in: VSOut) -> @location(0) vec4<f32> {
      if (p.mode == 0u) {
        return vec4<f32>(textureSampleLevel(srcTex, samp, in.uv, 0.0).rgb, 1.0);
      }
      if (p.mode == 2u) {
        return vec4<f32>(anime4kUpscale(in.uv), 1.0);
      }
      return vec4<f32>(fsrEasu(in.uv), 1.0);
    }
  `;

  // Pase final AMD FidelityFX RCAS (Robust Contrast-Adaptive Sharpening) directo al canvas de pantalla
  const WGSL_RCAS_PRESENT = /* wgsl */ `
    struct RcasParams {
      sharpness: f32, // 0.0 = desactivado (copia), 0.25..0.65 = nitidez adaptativa
      pad0: f32,
      pad1: f32,
      pad2: f32,
    };
    @group(0) @binding(0) var srcTex: texture_2d<f32>;
    @group(0) @binding(1) var<uniform> p: RcasParams;

    struct VSOut {
      @builtin(position) pos: vec4<f32>,
      @location(0) uv: vec2<f32>,
    };

    @vertex fn vs(@builtin(vertex_index) vid: u32) -> VSOut {
      var pts = array<vec2<f32>, 3>(vec2<f32>(-1.0, -1.0), vec2<f32>(3.0, -1.0), vec2<f32>(-1.0, 3.0));
      var out: VSOut;
      out.pos = vec4<f32>(pts[vid], 0.0, 1.0);
      out.uv = vec2<f32>(pts[vid].x * 0.5 + 0.5, 0.5 - pts[vid].y * 0.5);
      return out;
    }

    @fragment fn fs(in: VSOut) -> @location(0) vec4<f32> {
      let dims = vec2<i32>(textureDimensions(srcTex, 0));
      let ip = clamp(vec2<i32>(in.uv * vec2<f32>(dims)), vec2<i32>(0), dims - vec2<i32>(1));
      let e = textureLoad(srcTex, ip, 0).rgb;
      if (p.sharpness <= 0.001) {
        return vec4<f32>(e, 1.0);
      }
      let b = textureLoad(srcTex, clamp(ip + vec2<i32>(0, -1), vec2<i32>(0), dims - vec2<i32>(1)), 0).rgb;
      let d = textureLoad(srcTex, clamp(ip + vec2<i32>(-1, 0), vec2<i32>(0), dims - vec2<i32>(1)), 0).rgb;
      let f = textureLoad(srcTex, clamp(ip + vec2<i32>(1, 0), vec2<i32>(0), dims - vec2<i32>(1)), 0).rgb;
      let h = textureLoad(srcTex, clamp(ip + vec2<i32>(0, 1), vec2<i32>(0), dims - vec2<i32>(1)), 0).rgb;

      let lumaW = vec3<f32>(0.299, 0.587, 0.114);
      let lb = dot(b, lumaW);
      let ld = dot(d, lumaW);
      let le = dot(e, lumaW);
      let lf = dot(f, lumaW);
      let lh = dot(h, lumaW);

      let min4 = min(min(lb, ld), min(lf, lh));
      let max4 = max(max(lb, ld), max(lf, lh));
      let hitMin = min(min4, le) / max(4.0 * max4, 1e-5);
      let hitMax = (1.0 - max(max4, le)) / max(4.0 * min4 - 4.0, -1e-5);
      let lobe = max(-hitMin, hitMax);
      let sharp = clamp(lobe, -0.1875, 0.0) * p.sharpness;

      // Protección contra amplificación de ruido en zonas planas
      let nz = 0.25 * (lb + ld + lf + lh) - le;
      let noiseGuard = clamp(1.0 - abs(nz) * 1.5, 0.5, 1.0);
      let w = sharp * noiseGuard;
      let outCol = (e + (b + d + f + h) * w) / (1.0 + 4.0 * w);
      return vec4<f32>(clamp(outCol, vec3<f32>(0.0), vec3<f32>(1.0)), 1.0);
    }
  `;

  /* =========================================================================
     Sondeo de Capacidades WebGPU y Gestión Compartida del Modelo RIFE 4.25
     ========================================================================= */

  let cachedCapability = null;
  let sharedDevicePromise = null;
  let sharedRifeWeightsPromise = null;
  let sharedRifeWeights = null;
  let sharedRifeStatus = 'idle'; // 'idle' | 'loading' | 'ready' | 'fallback'

  async function probeCapability() {
    if (cachedCapability) return cachedCapability;
    const isPc = detectPcBrowser();
    if (!isPc) {
      cachedCapability = {
        isPcBrowser: false,
        supported: false,
        reason: 'not-pc',
        message: '',
        adapterName: '',
        maxTextureDimension2D: 4096,
      };
      return cachedCapability;
    }

    if (typeof window !== 'undefined' && !window.isSecureContext) {
      cachedCapability = {
        isPcBrowser: true,
        supported: false,
        reason: 'insecure-context',
        message:
          'Tu navegador requiere conexión segura (HTTPS) para activar WebGPU en SebiMejora. Accede por HTTPS para habilitarlo.',
        adapterName: '',
        maxTextureDimension2D: 4096,
      };
      return cachedCapability;
    }

    if (typeof navigator === 'undefined' || !navigator.gpu) {
      cachedCapability = {
        isPcBrowser: true,
        supported: false,
        reason: 'no-webgpu',
        message:
          'Tu ordenador o navegador no es compatible con SebiMejora (requiere un navegador de PC con WebGPU, como Chrome, Edge, Brave o Firefox actualizado).',
        adapterName: '',
        maxTextureDimension2D: 4096,
      };
      return cachedCapability;
    }

    try {
      let adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter) adapter = await navigator.gpu.requestAdapter();
      if (!adapter) {
        cachedCapability = {
          isPcBrowser: true,
          supported: false,
          reason: 'no-adapter',
          message: 'Tu ordenador no dispone de una tarjeta gráfica compatible con WebGPU para activar SebiMejora.',
          adapterName: '',
          maxTextureDimension2D: 4096,
        };
        return cachedCapability;
      }
      const info = adapter.info || (typeof adapter.requestAdapterInfo === 'function'
        ? await adapter.requestAdapterInfo().catch(() => ({}))
        : {});
      const adapterName = [info.vendor, info.architecture, info.description].filter(Boolean).join(' ').trim() || 'GPU WebGPU';
      const maxDim = Math.min(Number(adapter.limits?.maxTextureDimension2D || 4096), 4096);
      cachedCapability = {
        isPcBrowser: true,
        supported: true,
        reason: 'ok',
        message: '',
        adapterName,
        maxTextureDimension2D: maxDim,
        _adapter: adapter,
      };
      return cachedCapability;
    } catch {
      cachedCapability = {
        isPcBrowser: true,
        supported: false,
        reason: 'adapter-error',
        message: 'No se ha podido inicializar WebGPU en este ordenador para SebiMejora.',
        adapterName: '',
        maxTextureDimension2D: 4096,
      };
      return cachedCapability;
    }
  }

  async function getSharedGpuDevice() {
    if (sharedDevicePromise) return sharedDevicePromise;
    sharedDevicePromise = (async () => {
      const cap = await probeCapability();
      if (!cap.supported || !cap._adapter) throw new Error(cap.message || 'WebGPU no disponible');
      const device = await cap._adapter.requestDevice();
      device.lost.then(() => {
        sharedDevicePromise = null;
        sharedRifeWeights = null;
        sharedRifeWeightsPromise = null;
        sharedRifeStatus = 'idle';
      });
      return device;
    })();
    return sharedDevicePromise;
  }

  function createGpuBuffer(device, typedArray, usage) {
    const byteLen = Math.max(4, Math.ceil(typedArray.byteLength / 4) * 4);
    const buf = device.createBuffer({ size: byteLen, usage: usage | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(buf, 0, typedArray);
    return buf;
  }

  async function fetchModelBufferWithCache(modelUrl) {
    if (typeof caches !== 'undefined') {
      try {
        const cache = await caches.open(MODEL_CACHE_NAME);
        const cached = await cache.match(modelUrl);
        if (cached && cached.ok) return cached.arrayBuffer();
        const fresh = await fetch(modelUrl, { credentials: 'same-origin' });
        if (!fresh.ok) throw new Error(`HTTP ${fresh.status}`);
        const clone = fresh.clone();
        const buf = await fresh.arrayBuffer();
        cache.put(modelUrl, clone).catch(() => {});
        return buf;
      } catch {
        // Fallback sin CacheStorage
      }
    }
    const r = await fetch(modelUrl, { credentials: 'same-origin' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.arrayBuffer();
  }

  async function ensureRifeWeights(device, apiBase) {
    if (sharedRifeWeights) return sharedRifeWeights;
    if (sharedRifeWeightsPromise) return sharedRifeWeightsPromise;

    sharedRifeStatus = 'loading';
    const modelUrl = `${String(apiBase || '').replace(/\/+$/, '')}/ui/models/${MODEL_FILE}`;
    sharedRifeWeightsPromise = (async () => {
      try {
        const arrayBuffer = await fetchModelBufferWithCache(modelUrl);
        const parsed = parseSafetensors(arrayBuffer);

        const uploadLayer = (wName, bName, opts = {}) => {
          const packed = packConvLayerWeights(parsed, wName, bName, opts);
          return {
            inC: packed.inC,
            outC: packed.outC,
            ic4: packed.ic4,
            oc4: packed.oc4,
            wBuf: createGpuBuffer(device, packed.packedWeights, GPUBufferUsage.STORAGE),
            bBuf: createGpuBuffer(device, packed.packedBias, GPUBufferUsage.STORAGE),
          };
        };

        const encode = {
          cnn0: uploadLayer('encode.cnn0.weight', 'encode.cnn0.bias'),
          cnn1: uploadLayer('encode.cnn1.weight', 'encode.cnn1.bias'),
          cnn2: uploadLayer('encode.cnn2.weight', 'encode.cnn2.bias'),
          cnn3: uploadLayer('encode.cnn3.weight', 'encode.cnn3.bias', { isTranspose: true }),
        };

        const blocks = [];
        for (let i = 0; i < 5; i++) {
          const prefix = `block${i}`;
          const convblock = [];
          for (let j = 0; j < 8; j++) {
            convblock.push(
              uploadLayer(`${prefix}.convblock.${j}.conv.weight`, `${prefix}.convblock.${j}.conv.bias`, {
                betaName: `${prefix}.convblock.${j}.beta`,
              })
            );
          }
          blocks.push({
            conv0_0: uploadLayer(`${prefix}.conv0.0.0.weight`, `${prefix}.conv0.0.0.bias`),
            conv0_1: uploadLayer(`${prefix}.conv0.1.0.weight`, `${prefix}.conv0.1.0.bias`),
            convblock,
            lastconv: uploadLayer(`${prefix}.lastconv.0.weight`, `${prefix}.lastconv.0.bias`, { isTranspose: true }),
          });
        }

        sharedRifeWeights = { encode, blocks };
        sharedRifeStatus = 'ready';
        return sharedRifeWeights;
      } catch (err) {
        sharedRifeStatus = 'fallback';
        sharedRifeWeightsPromise = null;
        console.warn('[SebiMejora] Modelo RIFE 4.25 no disponible, usando flujo óptico WebGPU de respaldo:', err?.message || err);
        return null;
      }
    })();
    return sharedRifeWeightsPromise;
  }

  /* =========================================================================
     Motor de Reproducción WebGPU por Elemento <video>
     ========================================================================= */

  class SebiMejoraPlayerEngine {
    constructor({ apiBase, onTelemetry }) {
      this.apiBase = apiBase || '';
      this.onTelemetry = typeof onTelemetry === 'function' ? onTelemetry : () => {};
      this.device = null;
      this.canvasFormat = null;
      this.pipelines = null;
      this.sampler = null;

      this.video = null;
      this.canvas = null;
      this.ctx = null;
      this.cueOverlay = null;
      this.resizeObserver = null;

      this.category = 'movies'; // 'movies' | 'series' | 'anime'
      this.fpsMode = 'original'; // 'original' | '60' | '120' | 'display'
      this.qualityMode = 'original'; // 'original' | '1080p' | '1440p' | '2160p' | 'screen'

      this.running = false;
      this.rafId = 0;
      this.rvfcId = 0;
      this.destroyed = false;

      // Recursos dependientes de resolución
      this.videoW = 0;
      this.videoH = 0;
      this.flowW = 0;
      this.flowH = 0;
      this.outW = 0;
      this.outH = 0;
      this.res = null;
      this.rifePlan = null;
      this.rifePlanBoundWeights = null;

      // Estado temporal de fotogramas y cadencia de anime (ones/twos/threes)
      this.frameIndex = 0;
      this.hasPrevFrame = false;
      this.hasCurrFrame = false;
      this.lastFrameMediaTime = -1;
      this.lastPresentMs = 0;
      this.lastSourceFrameCount = 0;
      this.flowSubmittedForPair = -1;
      this.needsRedraw = true;
      this.cadence = new AnimeCadenceTracker('movies');
      this.diffCanvas = null;
      this.diffCtx = null;
      this.prevUniqueLuma = null;
      this.currLumaScratch = new Uint8Array(64 * 36);

      // Telemetría real (nunca rebaja ni desactiva la selección del usuario)
      this.presentTimes = [];
      this.rafIntervals = [];
      this.lastRafMs = 0;
      this.estimatedDisplayHz = 60;
      this.activeSinceMs = 0;
      this.lastTelemetryEmitMs = 0;
      this.boundListeners = [];
      this.boundTracks = [];
    }

    isEffectActive() {
      return this.fpsMode !== 'original' || this.qualityMode !== 'original';
    }

    async #initGpu() {
      if (this.device && this.pipelines) return true;
      const device = await getSharedGpuDevice();
      this.device = device;
      this.canvasFormat = navigator.gpu.getPreferredCanvasFormat();
      this.sampler = device.createSampler({
        magFilter: 'linear',
        minFilter: 'linear',
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge',
      });

      const mkCompute = (code, entryPoint = 'main') =>
        device.createComputePipeline({
          layout: 'auto',
          compute: { module: device.createShaderModule({ code }), entryPoint },
        });
      const mkRender = (code, format) => {
        const mod = device.createShaderModule({ code });
        return device.createRenderPipeline({
          layout: 'auto',
          vertex: { module: mod, entryPoint: 'vs' },
          fragment: { module: mod, entryPoint: 'fs', targets: [{ format }] },
          primitive: { topology: 'triangle-list' },
        });
      };

      this.pipelines = {
        capture: mkRender(WGSL_VIDEO_CAPTURE, 'rgba8unorm'),
        sceneAnalyze: mkCompute(WGSL_SCENE_ANALYZE),
        texToVec4: mkCompute(WGSL_TEX_TO_VEC4BUF),
        warpFull: mkCompute(WGSL_WARP_FULL),
        smoothFlow: mkCompute(WGSL_SMOOTH_FLOW),
        conv3x3: mkCompute(WGSL_CONV2D_3X3),
        deconv4x4: mkCompute(WGSL_CONV_TRANSPOSE_4X4_S2),
        packBlock: mkCompute(WGSL_PACK_IFBLOCK_INPUT),
        unpackBlock: mkCompute(WGSL_UNPACK_IFBLOCK_OUTPUT),
        fallbackFlow: mkCompute(WGSL_FALLBACK_OPTICAL_FLOW),
        synth: mkRender(WGSL_SYNTHESIZE_FRAME, 'rgba8unorm'),
        upscale: mkRender(WGSL_UPSCALE_PASS, 'rgba8unorm'),
        rcasPresent: mkRender(WGSL_RCAS_PRESENT, this.canvasFormat),
      };
      return true;
    }

    async attach(video, { category = 'movies', fps = 'original', quality = 'original' } = {}) {
      if (this.video !== video) {
        this.detach();
        this.video = video;
        this.#bindVideoEvents();
      }
      this.category = category || 'movies';
      this.cadence.setCategory(this.category);
      this.fpsMode = fps || 'original';
      this.qualityMode = quality || 'original';

      if (!this.isEffectActive()) {
        this.#pauseRendering();
        this.#emitTelemetry(true);
        return;
      }

      await this.#initGpu();
      this.#ensureCanvasOverlay();
      this.#ensureResources();
      if (this.fpsMode !== 'original') {
        // Inicia carga asíncrona de RIFE 4.25 (MIT) sin bloquear la reproducción
        ensureRifeWeights(this.device, this.apiBase).then(() => {
          if (!this.destroyed && this.device && this.res) {
            this.#rebuildRifePlanIfReady();
            this.#emitTelemetry(true);
          }
        });
      }
      this.#startRendering();
      this.#emitTelemetry(true);
    }

    async updateSettings({ category, fps, quality } = {}) {
      if (category) {
        this.category = category;
        this.cadence.setCategory(this.category);
      }
      if (fps) this.fpsMode = fps;
      if (quality) this.qualityMode = quality;
      if (!this.video) return;
      if (!this.isEffectActive()) {
        this.#pauseRendering();
        this.#emitTelemetry(true);
        return;
      }
      await this.#initGpu();
      this.#ensureCanvasOverlay();
      this.#ensureResources();
      if (this.fpsMode !== 'original') {
        ensureRifeWeights(this.device, this.apiBase).then(() => {
          if (!this.destroyed && this.device && this.res) {
            this.#rebuildRifePlanIfReady();
            this.#emitTelemetry(true);
          }
        });
      }
      this.activeSinceMs = performance.now();
      this.presentTimes = [];
      this.needsRedraw = true;
      this.#startRendering();
      this.#emitTelemetry(true);
    }

    #bindVideoEvents() {
      if (!this.video) return;
      const onSeek = () => {
        this.hasPrevFrame = false;
        this.hasCurrFrame = false;
        this.lastFrameMediaTime = -1;
        this.flowSubmittedForPair = -1;
        this.prevUniqueLuma = null;
        this.cadence.reset();
        this.needsRedraw = true;
      };
      const onPauseOrPlay = () => {
        this.cadence.pllActive = false;
        this.needsRedraw = true;
      };
      const onMeta = () => {
        this.#ensureResources();
        this.#syncCanvasRect();
        this.needsRedraw = true;
      };
      const onCueSync = () => this.#syncTextTrackCues();
      const bind = (target, ev, fn) => {
        target.addEventListener(ev, fn);
        this.boundListeners.push(() => target.removeEventListener(ev, fn));
      };
      bind(this.video, 'seeking', onSeek);
      bind(this.video, 'seeked', onSeek);
      bind(this.video, 'emptied', onSeek);
      bind(this.video, 'pause', onPauseOrPlay);
      bind(this.video, 'play', onPauseOrPlay);
      bind(this.video, 'ratechange', onPauseOrPlay);
      bind(this.video, 'loadedmetadata', onMeta);
      bind(this.video, 'resize', onMeta);
      bind(window, 'resize', () => {
        this.#ensureResources();
        this.#syncCanvasRect();
      });
      bind(document, 'fullscreenchange', () => {
        setTimeout(() => {
          this.#ensureResources();
          this.#syncCanvasRect();
        }, 60);
      });

      if (this.video.textTracks) {
        bind(this.video.textTracks, 'change', onCueSync);
        bind(this.video.textTracks, 'addtrack', () => {
          this.#bindTrackCueListeners();
          onCueSync();
        });
        this.#bindTrackCueListeners();
      }

      if (typeof ResizeObserver !== 'undefined') {
        this.resizeObserver = new ResizeObserver(() => this.#syncCanvasRect());
        this.resizeObserver.observe(this.video);
      }
    }

    #bindTrackCueListeners() {
      this.boundTracks.forEach((off) => off());
      this.boundTracks = [];
      if (!this.video?.textTracks) return;
      for (const track of this.video.textTracks) {
        const fn = () => this.#syncTextTrackCues();
        track.addEventListener('cuechange', fn);
        this.boundTracks.push(() => track.removeEventListener('cuechange', fn));
      }
    }

    #ensureCanvasOverlay() {
      if (!this.video) return;
      const host = this.video.parentElement;
      if (!host) return;
      if (!this.canvas || !this.canvas.isConnected) {
        const canvas = document.createElement('canvas');
        canvas.id = 'sebitv-sebimejora-canvas';
        canvas.className = 'sebitv-sebimejora-canvas';
        canvas.setAttribute('aria-hidden', 'true');
        // Insertar justo después del <video> para que libass (.libassjs-canvas), .videoSubtitles y el OSD queden siempre por encima
        if (this.video.nextSibling) host.insertBefore(canvas, this.video.nextSibling);
        else host.appendChild(canvas);
        this.canvas = canvas;
        this.ctx = canvas.getContext('webgpu');
      }
      if (!this.cueOverlay || !this.cueOverlay.isConnected) {
        const cues = document.createElement('div');
        cues.id = 'sebitv-sebimejora-cues';
        cues.className = 'sebitv-sebimejora-cues';
        cues.setAttribute('aria-hidden', 'true');
        if (this.canvas.nextSibling) host.insertBefore(cues, this.canvas.nextSibling);
        else host.appendChild(cues);
        this.cueOverlay = cues;
      }
      this.canvas.style.display = 'block';
      this.#syncCanvasRect();
      this.#syncTextTrackCues();
    }

    #syncCanvasRect() {
      if (!this.video || !this.canvas) return;
      const vw = this.video.videoWidth || 16;
      const vh = this.video.videoHeight || 9;
      const parent = this.canvas.parentElement;
      if (!parent) return;
      const vRect = this.video.getBoundingClientRect();
      const pRect = parent.getBoundingClientRect();
      if (!vRect.width || !vRect.height) return;

      const ratio = vw / vh;
      let drawW = vRect.width;
      let drawH = drawW / ratio;
      if (drawH > vRect.height) {
        drawH = vRect.height;
        drawW = drawH * ratio;
      }
      const left = vRect.left - pRect.left + (vRect.width - drawW) / 2;
      const top = vRect.top - pRect.top + (vRect.height - drawH) / 2;
      this.canvas.style.left = `${left}px`;
      this.canvas.style.top = `${top}px`;
      this.canvas.style.width = `${drawW}px`;
      this.canvas.style.height = `${drawH}px`;

      if (this.cueOverlay) {
        this.cueOverlay.style.left = `${left}px`;
        this.cueOverlay.style.top = `${top}px`;
        this.cueOverlay.style.width = `${drawW}px`;
        this.cueOverlay.style.height = `${drawH}px`;
      }
    }

    // Espejo de pistas HTML5 WebVTT (shadow DOM del <video>) por encima del canvas WebGPU para que nunca queden tapadas
    #syncTextTrackCues() {
      if (!this.cueOverlay || !this.video) return;
      if (!this.running || !this.isEffectActive()) {
        this.cueOverlay.innerHTML = '';
        this.cueOverlay.style.display = 'none';
        return;
      }
      const lines = [];
      for (const track of this.video.textTracks || []) {
        if (track.mode !== 'showing' || !track.activeCues?.length) continue;
        for (const cue of track.activeCues) {
          const text = String(cue.text || '').replace(/<[^>]+>/g, '').trim();
          if (text) lines.push(text);
        }
      }
      if (!lines.length) {
        this.cueOverlay.innerHTML = '';
        this.cueOverlay.style.display = 'none';
        return;
      }
      const isUniform = document.documentElement.classList.contains('sebitv-uniform-captions');
      this.cueOverlay.dataset.uniform = isUniform ? '1' : '0';
      this.cueOverlay.dataset.position = document.documentElement.dataset.sebitvCaptionPosition || 'bottom';
      this.cueOverlay.style.display = 'flex';
      this.cueOverlay.replaceChildren(
        ...lines.map((txt) => {
          const span = document.createElement('span');
          span.className = 'sebitv-sebimejora-cue-line';
          span.textContent = txt;
          return span;
        })
      );
    }

    #destroyResources() {
      if (!this.res) return;
      const destroyObj = (o) => {
        if (!o) return;
        if (typeof o.destroy === 'function') o.destroy();
      };
      for (const tex of [this.res.frameA, this.res.frameB, this.res.synthTex, this.res.upscaleTex]) destroyObj(tex);
      for (const buf of [
        this.res.sceneBuf,
        this.res.img0Buf,
        this.res.img1Buf,
        this.res.f0Buf,
        this.res.f1Buf,
        this.res.wImg0Buf,
        this.res.wImg1Buf,
        this.res.wf0Buf,
        this.res.wf1Buf,
        this.res.flowBuf,
        this.res.flowSmoothBuf,
        this.res.maskBuf,
        this.res.featBuf,
        this.res.blockInBuf,
        this.res.scratchA,
        this.res.scratchB,
        this.res.synthUniform,
        this.res.upscaleUniform,
        this.res.rcasUniform,
        this.res.texToVecUniform,
        this.res.warpFull0Uniform,
        this.res.warpFull1Uniform,
        this.res.smoothFlowUniform,
        this.res.fallbackFlowUniform,
      ]) {
        destroyObj(buf);
      }
      if (this.rifePlan?.uniforms) {
        for (const u of this.rifePlan.uniforms) destroyObj(u);
      }
      this.res = null;
      this.rifePlan = null;
      this.rifePlanBoundWeights = null;
    }

    #ensureResources() {
      if (!this.device || !this.video || !this.canvas || !this.ctx) return false;
      const vw = this.video.videoWidth || 0;
      const vh = this.video.videoHeight || 0;
      if (vw < 16 || vh < 16) return false;

      const capMax = cachedCapability?.maxTextureDimension2D || 3840;
      const target = computeTargetResolution({
        videoWidth: vw,
        videoHeight: vh,
        quality: this.qualityMode,
        screenWidth: window.screen?.width || window.innerWidth || 1920,
        screenHeight: window.screen?.height || window.innerHeight || 1080,
        devicePixelRatio: window.devicePixelRatio || 1,
        maxDimension: capMax,
      });
      const flowDims = computeFlowDimensions(vw, vh, 448);

      if (
        this.res &&
        this.videoW === vw &&
        this.videoH === vh &&
        this.outW === target.width &&
        this.outH === target.height &&
        this.flowW === flowDims.width &&
        this.flowH === flowDims.height
      ) {
        return true;
      }

      this.#destroyResources();
      this.videoW = vw;
      this.videoH = vh;
      this.outW = target.width;
      this.outH = target.height;
      this.flowW = flowDims.width;
      this.flowH = flowDims.height;
      this.hasPrevFrame = false;
      this.hasCurrFrame = false;

      this.canvas.width = this.outW;
      this.canvas.height = this.outH;
      this.ctx.configure({
        device: this.device,
        format: this.canvasFormat,
        alphaMode: 'opaque',
      });

      const d = this.device;
      const mkTex = (w, h) =>
        d.createTexture({
          size: [w, h],
          format: 'rgba8unorm',
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
        });
      const mkBuf = (bytes, usage = GPUBufferUsage.STORAGE) =>
        d.createBuffer({ size: Math.max(16, Math.ceil(bytes / 16) * 16), usage: usage | GPUBufferUsage.COPY_DST });

      const frameA = mkTex(vw, vh);
      const frameB = mkTex(vw, vh);
      const synthTex = mkTex(vw, vh);
      const upscaleTex = mkTex(this.outW, this.outH);

      const flowPix = this.flowW * this.flowH;
      const sceneBuf = mkBuf(16);
      const img0Buf = mkBuf(flowPix * 16);
      const img1Buf = mkBuf(flowPix * 16);
      const f0Buf = mkBuf(flowPix * 16);
      const f1Buf = mkBuf(flowPix * 16);
      const wImg0Buf = mkBuf(flowPix * 16);
      const wImg1Buf = mkBuf(flowPix * 16);
      const wf0Buf = mkBuf(flowPix * 16);
      const wf1Buf = mkBuf(flowPix * 16);
      const flowBuf = mkBuf(flowPix * 16);
      const flowSmoothBuf = mkBuf(flowPix * 16);
      const maskBuf = mkBuf(flowPix * 4);
      const featBuf = mkBuf(flowPix * 32); // 2 vec4 = 8 ch
      // Buffer de entrada de IFBlock: máximo 28 ch (7 vec4) en block4 (scale=1)
      const blockInBuf = mkBuf(flowPix * 7 * 16);
      // Ping-pong scratch: máximo en block4.lastconv salida = (flowW/2)*(flowH/2) * 52 * 4 bytes = flowPix * 52 bytes
      const scratchBytes = Math.max(flowPix * 64, 4 * 1024 * 1024);
      const scratchA = mkBuf(scratchBytes);
      const scratchB = mkBuf(scratchBytes);

      const texToVecUniform = createGpuBuffer(d, new Uint32Array([this.flowW, this.flowH, 0, 0]), GPUBufferUsage.UNIFORM);
      const warpFull0Uniform = createGpuBuffer(d, new Uint32Array([this.flowW, this.flowH, 0, 0]), GPUBufferUsage.UNIFORM);
      const warpFull1Uniform = createGpuBuffer(d, new Uint32Array([this.flowW, this.flowH, 1, 0]), GPUBufferUsage.UNIFORM);
      const smoothFlowUniform = createGpuBuffer(d, new Uint32Array([this.flowW, this.flowH, 0, 0]), GPUBufferUsage.UNIFORM);
      const fallbackFlowUniform = createGpuBuffer(d, new Uint32Array([this.flowW, this.flowH, 0, 0]), GPUBufferUsage.UNIFORM);
      const synthUniform = mkBuf(32, GPUBufferUsage.UNIFORM);
      const upscaleUniform = mkBuf(32, GPUBufferUsage.UNIFORM);
      const rcasUniform = mkBuf(16, GPUBufferUsage.UNIFORM);

      const viewA = frameA.createView();
      const viewB = frameB.createView();
      const synthView = synthTex.createView();
      const upscaleView = upscaleTex.createView();

      const bindPair = (v0, v1) => ({
        scene: d.createBindGroup({
          layout: this.pipelines.sceneAnalyze.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: v0 },
            { binding: 1, resource: v1 },
            { binding: 2, resource: this.sampler },
            { binding: 3, resource: { buffer: sceneBuf } },
          ],
        }),
        toImg0: d.createBindGroup({
          layout: this.pipelines.texToVec4.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: v0 },
            { binding: 1, resource: this.sampler },
            { binding: 2, resource: { buffer: img0Buf } },
            { binding: 3, resource: { buffer: texToVecUniform } },
          ],
        }),
        toImg1: d.createBindGroup({
          layout: this.pipelines.texToVec4.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: v1 },
            { binding: 1, resource: this.sampler },
            { binding: 2, resource: { buffer: img1Buf } },
            { binding: 3, resource: { buffer: texToVecUniform } },
          ],
        }),
        synth: d.createBindGroup({
          layout: this.pipelines.synth.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: v0 },
            { binding: 1, resource: v1 },
            { binding: 2, resource: this.sampler },
            { binding: 3, resource: { buffer: flowSmoothBuf } },
            { binding: 4, resource: { buffer: maskBuf } },
            { binding: 5, resource: { buffer: sceneBuf } },
            { binding: 6, resource: { buffer: synthUniform } },
          ],
        }),
      });

      const warpFull0BG = d.createBindGroup({
        layout: this.pipelines.warpFull.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: img0Buf } },
          { binding: 1, resource: { buffer: f0Buf } },
          { binding: 2, resource: { buffer: flowBuf } },
          { binding: 3, resource: { buffer: wImg0Buf } },
          { binding: 4, resource: { buffer: wf0Buf } },
          { binding: 5, resource: { buffer: warpFull0Uniform } },
        ],
      });

      const warpFull1BG = d.createBindGroup({
        layout: this.pipelines.warpFull.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: img1Buf } },
          { binding: 1, resource: { buffer: f1Buf } },
          { binding: 2, resource: { buffer: flowBuf } },
          { binding: 3, resource: { buffer: wImg1Buf } },
          { binding: 4, resource: { buffer: wf1Buf } },
          { binding: 5, resource: { buffer: warpFull1Uniform } },
        ],
      });

      const smoothFlowBG = d.createBindGroup({
        layout: this.pipelines.smoothFlow.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: flowBuf } },
          { binding: 1, resource: { buffer: flowSmoothBuf } },
          { binding: 2, resource: { buffer: smoothFlowUniform } },
        ],
      });

      const fallbackFlowBG = d.createBindGroup({
        layout: this.pipelines.fallbackFlow.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: img0Buf } },
          { binding: 1, resource: { buffer: img1Buf } },
          { binding: 2, resource: { buffer: flowBuf } },
          { binding: 3, resource: { buffer: maskBuf } },
          { binding: 4, resource: { buffer: fallbackFlowUniform } },
        ],
      });

      const upscaleFromSynthBG = d.createBindGroup({
        layout: this.pipelines.upscale.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: synthView },
          { binding: 1, resource: this.sampler },
          { binding: 2, resource: { buffer: upscaleUniform } },
        ],
      });

      const rcasPresentBG = d.createBindGroup({
        layout: this.pipelines.rcasPresent.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: upscaleView },
          { binding: 1, resource: { buffer: rcasUniform } },
        ],
      });

      this.res = {
        frameA,
        frameB,
        viewA,
        viewB,
        synthTex,
        synthView,
        upscaleTex,
        upscaleView,
        sceneBuf,
        img0Buf,
        img1Buf,
        f0Buf,
        f1Buf,
        wImg0Buf,
        wImg1Buf,
        wf0Buf,
        wf1Buf,
        flowBuf,
        flowSmoothBuf,
        maskBuf,
        featBuf,
        blockInBuf,
        scratchA,
        scratchB,
        texToVecUniform,
        warpFull0Uniform,
        warpFull1Uniform,
        smoothFlowUniform,
        fallbackFlowUniform,
        synthUniform,
        upscaleUniform,
        rcasUniform,
        pairAB: bindPair(viewA, viewB),
        pairBA: bindPair(viewB, viewA),
        warpFull0BG,
        warpFull1BG,
        smoothFlowBG,
        fallbackFlowBG,
        upscaleFromSynthBG,
        rcasPresentBG,
      };

      this.#rebuildRifePlanIfReady();
      this.#syncCanvasRect();
      return true;
    }

    // Pre-construye todos los uniform buffers y bind groups de Practical-RIFE 4.25 (0 asignaciones por fotograma)
    #rebuildRifePlanIfReady() {
      if (!sharedRifeWeights || !this.res || !this.device) return;
      if (this.rifePlan && this.rifePlanBoundWeights === sharedRifeWeights) return;
      if (this.rifePlan?.uniforms) {
        for (const u of this.rifePlan.uniforms) u.destroy();
      }

      const d = this.device;
      const r = this.res;
      const w = sharedRifeWeights;
      const uniforms = [];
      const ops = [];

      const mkU = (arr) => {
        const b = createGpuBuffer(d, arr, GPUBufferUsage.UNIFORM);
        uniforms.push(b);
        return b;
      };

      const addConv = (layer, inBuf, outBuf, inW, inH, stride, flags) => {
        const outW = stride === 2 ? Math.floor((inW + 1) / 2) : inW;
        const outH = stride === 2 ? Math.floor((inH + 1) / 2) : inH;
        const u = mkU(new Uint32Array([inW, inH, outW, outH, layer.ic4, layer.oc4, stride, flags]));
        const bg = d.createBindGroup({
          layout: this.pipelines.conv3x3.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: inBuf } },
            { binding: 1, resource: { buffer: layer.wBuf } },
            { binding: 2, resource: { buffer: layer.bBuf } },
            { binding: 3, resource: { buffer: outBuf } },
            { binding: 4, resource: { buffer: u } },
          ],
        });
        ops.push({
          pipeline: this.pipelines.conv3x3,
          bg,
          gx: Math.ceil(outW / 8),
          gy: Math.ceil(outH / 8),
          gz: layer.oc4,
        });
        return { outW, outH };
      };

      const addDeconv = (layer, inBuf, outBuf, inW, inH) => {
        const outW = inW * 2;
        const outH = inH * 2;
        const u = mkU(new Uint32Array([inW, inH, outW, outH, layer.ic4, layer.oc4, 0, 0]));
        const bg = d.createBindGroup({
          layout: this.pipelines.deconv4x4.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: inBuf } },
            { binding: 1, resource: { buffer: layer.wBuf } },
            { binding: 2, resource: { buffer: layer.bBuf } },
            { binding: 3, resource: { buffer: outBuf } },
            { binding: 4, resource: { buffer: u } },
          ],
        });
        ops.push({
          pipeline: this.pipelines.deconv4x4,
          bg,
          gx: Math.ceil(outW / 8),
          gy: Math.ceil(outH / 8),
          gz: layer.oc4,
        });
        return { outW, outH };
      };

      // 1. Head encoder sobre img0 -> f0 y img1 -> f1
      const addHead = (imgBuf, featOutBuf) => {
        const s0 = addConv(w.encode.cnn0, imgBuf, r.scratchA, this.flowW, this.flowH, 2, 1);
        const s1 = addConv(w.encode.cnn1, r.scratchA, r.scratchB, s0.outW, s0.outH, 1, 1);
        const s2 = addConv(w.encode.cnn2, r.scratchB, r.scratchA, s1.outW, s1.outH, 1, 1);
        addDeconv(w.encode.cnn3, r.scratchA, featOutBuf, s2.outW, s2.outH);
      };
      addHead(r.img0Buf, r.f0Buf);
      addHead(r.img1Buf, r.f1Buf);

      // 2. 5 IFBlocks coarse-to-fine: scale_list = [16, 8, 4, 2, 1], timestep = 0.5
      const scales = [16, 8, 4, 2, 1];
      for (let i = 0; i < 5; i++) {
        const scale = scales[i];
        const bw = this.flowW / scale;
        const bh = this.flowH / scale;
        if (i > 0) {
          // Warp exacto a resolución completa de trabajo antes de downsampling (100% paridad IFNet_HDv3.py, <=5 buffers/etapa)
          ops.push({
            pipeline: this.pipelines.warpFull,
            bg: r.warpFull0BG,
            gx: Math.ceil(this.flowW / 8),
            gy: Math.ceil(this.flowH / 8),
            gz: 1,
          });
          ops.push({
            pipeline: this.pipelines.warpFull,
            bg: r.warpFull1BG,
            gx: Math.ceil(this.flowW / 8),
            gy: Math.ceil(this.flowH / 8),
            gz: 1,
          });
        }
        const packData = new ArrayBuffer(32);
        const packU32 = new Uint32Array(packData);
        const packF32 = new Float32Array(packData);
        packU32[0] = this.flowW;
        packU32[1] = this.flowH;
        packU32[2] = bw;
        packU32[3] = bh;
        packF32[4] = scale;
        packF32[5] = 0.5;
        packU32[6] = i === 0 ? 1 : 0;
        packU32[7] = 0;
        const packU = mkU(new Uint8Array(packData));
        const packBG = d.createBindGroup({
          layout: this.pipelines.packBlock.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: i === 0 ? r.img0Buf : r.wImg0Buf } },
            { binding: 1, resource: { buffer: i === 0 ? r.img1Buf : r.wImg1Buf } },
            { binding: 2, resource: { buffer: i === 0 ? r.f0Buf : r.wf0Buf } },
            { binding: 3, resource: { buffer: i === 0 ? r.f1Buf : r.wf1Buf } },
            { binding: 4, resource: { buffer: r.flowBuf } },
            { binding: 5, resource: { buffer: r.maskBuf } },
            { binding: 6, resource: { buffer: r.featBuf } },
            { binding: 7, resource: { buffer: r.blockInBuf } },
            { binding: 8, resource: { buffer: packU } },
          ],
        });
        ops.push({
          pipeline: this.pipelines.packBlock,
          bg: packBG,
          gx: Math.ceil(bw / 8),
          gy: Math.ceil(bh / 8),
          gz: 1,
        });

        const blk = w.blocks[i];
        const c0 = addConv(blk.conv0_0, r.blockInBuf, r.scratchA, bw, bh, 2, 1);
        const c1 = addConv(blk.conv0_1, r.scratchA, r.scratchB, c0.outW, c0.outH, 2, 1);
        let curIn = r.scratchB;
        let curOut = r.scratchA;
        for (let j = 0; j < 8; j++) {
          addConv(blk.convblock[j], curIn, curOut, c1.outW, c1.outH, 1, 3); // bit0=lrelu + bit1=residual
          const tmp = curIn;
          curIn = curOut;
          curOut = tmp;
        }
        const deconv = addDeconv(blk.lastconv, curIn, curOut, c1.outW, c1.outH);

        const unpackData = new ArrayBuffer(32);
        const upU32 = new Uint32Array(unpackData);
        const upF32 = new Float32Array(unpackData);
        upU32[0] = deconv.outW;
        upU32[1] = deconv.outH;
        upU32[2] = this.flowW;
        upU32[3] = this.flowH;
        upF32[4] = scale;
        upU32[5] = i === 0 ? 1 : 0;
        upU32[6] = 0;
        upU32[7] = 0;
        const unpackU = mkU(new Uint8Array(unpackData));
        const unpackBG = d.createBindGroup({
          layout: this.pipelines.unpackBlock.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: curOut } },
            { binding: 1, resource: { buffer: r.flowBuf } },
            { binding: 2, resource: { buffer: r.maskBuf } },
            { binding: 3, resource: { buffer: r.featBuf } },
            { binding: 4, resource: { buffer: unpackU } },
          ],
        });
        ops.push({
          pipeline: this.pipelines.unpackBlock,
          bg: unpackBG,
          gx: Math.ceil(this.flowW / 8),
          gy: Math.ceil(this.flowH / 8),
          gz: 1,
        });
      }

      // 3. Suavizado bilateral 3x3 final del campo de flujo (elimina micro-temblor neuronal en contornos quietos)
      ops.push({
        pipeline: this.pipelines.smoothFlow,
        bg: r.smoothFlowBG,
        gx: Math.ceil(this.flowW / 8),
        gy: Math.ceil(this.flowH / 8),
        gz: 1,
      });

      this.rifePlan = { uniforms, ops };
      this.rifePlanBoundWeights = sharedRifeWeights;
    }

    #sampleSmallLuma() {
      if (!this.video || this.video.readyState < 2) return null;
      if (!this.diffCanvas && typeof document !== 'undefined') {
        this.diffCanvas = document.createElement('canvas');
        this.diffCanvas.width = 64;
        this.diffCanvas.height = 36;
        this.diffCtx = this.diffCanvas.getContext('2d', { willReadFrequently: true });
      }
      if (!this.diffCtx) return null;
      try {
        this.diffCtx.drawImage(this.video, 0, 0, 64, 36);
        const rgba = this.diffCtx.getImageData(0, 0, 64, 36).data;
        const luma = this.currLumaScratch;
        for (let i = 0, p = 0; i < luma.length; i++, p += 4) {
          luma[i] = (rgba[p] * 77 + rgba[p + 1] * 150 + rgba[p + 2] * 29) >> 8;
        }
        return luma;
      } catch {
        return null;
      }
    }

    #captureCurrentVideoFrame(nowMs, mediaTime = null) {
      if (!this.device || !this.video || this.video.readyState < 2) return false;
      if (!this.#ensureResources()) return false;

      const mt = mediaTime != null ? mediaTime : this.video.currentTime;
      const wantFpsBoost = this.fpsMode !== 'original';
      let decision = { action: 'transition', cadenceFrames: 1 };

      if (wantFpsBoost && !this.video.paused) {
        const luma = this.#sampleSmallLuma();
        const diff =
          luma && this.prevUniqueLuma
            ? analyzeFrameDiff(this.prevUniqueLuma, luma, 64, 36, this.category)
            : { isDuplicate: false, isSceneCut: false };
        decision = this.cadence.onFrame(mt, nowMs, diff, this.video.playbackRate);
        if (decision.action === 'hold' && this.hasCurrFrame) {
          // Fotograma repetido de anime (on twos/threes): no sobrescribimos el par ni cortamos la transición
          this.lastFrameMediaTime = mt;
          return true;
        }
        if (luma) {
          if (!this.prevUniqueLuma) this.prevUniqueLuma = new Uint8Array(luma.length);
          this.prevUniqueLuma.set(luma);
        }
      } else {
        this.cadence.onFrame(mt, nowMs, { isDuplicate: false, isSceneCut: false }, this.video.playbackRate);
      }

      let extTex;
      try {
        extTex = this.device.importExternalTexture({ source: this.video });
      } catch {
        return false;
      }

      // Alternar entre frameA y frameB para conservar (prevUnique, currUnique) sin copiar texturas
      this.frameIndex = (this.frameIndex + 1) & 1;
      const targetView = this.frameIndex === 0 ? this.res.viewA : this.res.viewB;

      const capBG = this.device.createBindGroup({
        layout: this.pipelines.capture.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: extTex },
          { binding: 1, resource: this.sampler },
        ],
      });

      const encoder = this.device.createCommandEncoder();
      const pass = encoder.beginRenderPass({
        colorAttachments: [
          {
            view: targetView,
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: { r: 0, g: 0, b: 0, a: 1 },
          },
        ],
      });
      pass.setPipeline(this.pipelines.capture);
      pass.setBindGroup(0, capBG);
      pass.draw(3);
      pass.end();

      if (this.hasCurrFrame && decision.action !== 'cut') {
        this.hasPrevFrame = true;
      } else if (decision.action === 'cut') {
        this.hasPrevFrame = false;
      }
      this.hasCurrFrame = true;
      this.lastFrameMediaTime = mt;
      this.lastSourceFrameCount++;

      // Si hay par de frames únicos reales y la interpolación está activa, calculamos flujo UNA vez por transición
      if (this.hasPrevFrame && wantFpsBoost && decision.action === 'transition') {
        const pair = this.frameIndex === 0 ? this.res.pairBA : this.res.pairAB;
        const cpass = encoder.beginComputePass();
        cpass.setPipeline(this.pipelines.sceneAnalyze);
        cpass.setBindGroup(0, pair.scene);
        cpass.dispatchWorkgroups(1, 1, 1);

        cpass.setPipeline(this.pipelines.texToVec4);
        cpass.setBindGroup(0, pair.toImg0);
        cpass.dispatchWorkgroups(Math.ceil(this.flowW / 8), Math.ceil(this.flowH / 8), 1);
        cpass.setBindGroup(0, pair.toImg1);
        cpass.dispatchWorkgroups(Math.ceil(this.flowW / 8), Math.ceil(this.flowH / 8), 1);

        if (this.rifePlan) {
          for (const op of this.rifePlan.ops) {
            cpass.setPipeline(op.pipeline);
            cpass.setBindGroup(0, op.bg);
            cpass.dispatchWorkgroups(op.gx, op.gy, op.gz);
          }
        } else {
          cpass.setPipeline(this.pipelines.fallbackFlow);
          cpass.setBindGroup(0, this.res.fallbackFlowBG);
          cpass.dispatchWorkgroups(Math.ceil(this.flowW / 8), Math.ceil(this.flowH / 8), 1);
          cpass.setPipeline(this.pipelines.smoothFlow);
          cpass.setBindGroup(0, this.res.smoothFlowBG);
          cpass.dispatchWorkgroups(Math.ceil(this.flowW / 8), Math.ceil(this.flowH / 8), 1);
        }
        cpass.end();
        this.flowSubmittedForPair = this.lastSourceFrameCount;
      }

      this.device.queue.submit([encoder.finish()]);
      this.needsRedraw = true;
      return true;
    }

    #presentFrame(nowMs) {
      if (!this.device || !this.res || !this.ctx || !this.hasCurrFrame) return;

      const hasValidFlow =
        this.hasPrevFrame && !this.cadence.isCutHold && this.flowSubmittedForPair === this.lastSourceFrameCount;
      const wantInterp = this.fpsMode !== 'original' && hasValidFlow && !this.video.paused && !this.video.ended;
      if (this.video.paused && !this.needsRedraw) return;
      this.needsRedraw = false;
      const alpha = wantInterp ? this.cadence.getAlpha(nowMs, this.video.playbackRate) : 1.0;

      const synthData = new ArrayBuffer(32);
      const sU32 = new Uint32Array(synthData);
      const sF32 = new Float32Array(synthData);
      sU32[0] = this.videoW;
      sU32[1] = this.videoH;
      sU32[2] = this.flowW;
      sU32[3] = this.flowH;
      sF32[4] = alpha;
      sU32[5] = wantInterp ? 1 : 0;
      sU32[6] = this.category === 'anime' ? 1 : 0;
      this.device.queue.writeBuffer(this.res.synthUniform, 0, synthData);

      const upMode = this.qualityMode === 'original' ? 0 : this.category === 'anime' ? 2 : 1;
      const upData = new ArrayBuffer(32);
      const uF32 = new Float32Array(upData);
      const uU32 = new Uint32Array(upData);
      uF32[0] = this.videoW;
      uF32[1] = this.videoH;
      uF32[2] = this.outW;
      uF32[3] = this.outH;
      uU32[4] = upMode;
      uF32[5] = upMode === 2 ? 0.35 : 0.45;
      this.device.queue.writeBuffer(this.res.upscaleUniform, 0, upData);

      const rcasSharp = this.qualityMode === 'original' ? 0.0 : this.category === 'anime' ? 0.32 : 0.48;
      this.device.queue.writeBuffer(this.res.rcasUniform, 0, new Float32Array([rcasSharp, 0, 0, 0]));

      const pair = this.frameIndex === 0 ? this.res.pairBA : this.res.pairAB;
      const canvasTex = this.ctx.getCurrentTexture();
      const encoder = this.device.createCommandEncoder();

      const p1 = encoder.beginRenderPass({
        colorAttachments: [
          { view: this.res.synthView, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } },
        ],
      });
      p1.setPipeline(this.pipelines.synth);
      p1.setBindGroup(0, pair.synth);
      p1.draw(3);
      p1.end();

      const p2 = encoder.beginRenderPass({
        colorAttachments: [
          { view: this.res.upscaleView, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } },
        ],
      });
      p2.setPipeline(this.pipelines.upscale);
      p2.setBindGroup(0, this.res.upscaleFromSynthBG);
      p2.draw(3);
      p2.end();

      const p3 = encoder.beginRenderPass({
        colorAttachments: [
          { view: canvasTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } },
        ],
      });
      p3.setPipeline(this.pipelines.rcasPresent);
      p3.setBindGroup(0, this.res.rcasPresentBG);
      p3.draw(3);
      p3.end();

      this.device.queue.submit([encoder.finish()]);

      this.presentTimes.push(nowMs);
      const cutoff = nowMs - 1000;
      while (this.presentTimes.length && this.presentTimes[0] < cutoff) this.presentTimes.shift();
    }

    #scheduleVideoFrame() {
      if (!this.running || !this.video) return;
      if (typeof this.video.requestVideoFrameCallback === 'function') {
        this.rvfcId = this.video.requestVideoFrameCallback((now, meta) => {
          this.rvfcId = 0;
          if (!this.running) return;
          this.#captureCurrentVideoFrame(now, meta?.mediaTime);
          this.#scheduleVideoFrame();
        });
      }
    }

    #startRendering() {
      if (this.running) return;
      this.running = true;
      this.activeSinceMs = performance.now();
      this.lastPresentMs = 0;
      this.presentTimes = [];
      if (this.canvas) this.canvas.style.display = 'block';
      this.#syncTextTrackCues();
      // Capturar el primer fotograma de inmediato (útil incluso en pausa)
      this.#captureCurrentVideoFrame(performance.now());
      this.#scheduleVideoFrame();

      const tick = (now) => {
        if (!this.running) return;
        this.rafId = requestAnimationFrame(tick);

        if (this.lastRafMs > 0) {
          const dt = now - this.lastRafMs;
          if (dt > 2 && dt < 50) {
            this.rafIntervals.push(dt);
            if (this.rafIntervals.length > 45) this.rafIntervals.shift();
            const avg = this.rafIntervals.reduce((a, b) => a + b, 0) / this.rafIntervals.length;
            this.estimatedDisplayHz = Math.round(1000 / avg);
          }
        }
        this.lastRafMs = now;

        // Respaldo para navegadores sin requestVideoFrameCallback
        if (typeof this.video?.requestVideoFrameCallback !== 'function' && this.video) {
          if (this.video.currentTime !== this.lastFrameMediaTime) {
            this.#captureCurrentVideoFrame(now, this.video.currentTime);
          }
        }

        // Control de cadencia: 60 FPS, 120 FPS o Hz de pantalla
        let targetFps = 0;
        if (this.fpsMode === '60') targetFps = 60;
        else if (this.fpsMode === '120') targetFps = 120;
        else if (this.fpsMode === 'original') targetFps = 60;

        if (targetFps > 0 && this.lastPresentMs > 0) {
          const minStep = 1000 / targetFps - 1.4;
          if (now - this.lastPresentMs < minStep) return;
        }
        this.lastPresentMs = now;
        this.#presentFrame(now);

        if (now - this.lastTelemetryEmitMs >= 500) {
          this.lastTelemetryEmitMs = now;
          this.#emitTelemetry(false);
        }
      };
      this.rafId = requestAnimationFrame(tick);
    }

    #pauseRendering() {
      this.running = false;
      if (this.rafId) {
        cancelAnimationFrame(this.rafId);
        this.rafId = 0;
      }
      if (this.rvfcId && this.video && typeof this.video.cancelVideoFrameCallback === 'function') {
        try {
          this.video.cancelVideoFrameCallback(this.rvfcId);
        } catch {}
        this.rvfcId = 0;
      }
      if (this.canvas) this.canvas.style.display = 'none';
      if (this.cueOverlay) {
        this.cueOverlay.innerHTML = '';
        this.cueOverlay.style.display = 'none';
      }
    }

    getTelemetry() {
      const active = this.isEffectActive() && this.running;
      const measuredFps = active ? this.presentTimes.length : 0;
      const baseSec = this.cadence?.baseFrameSec || 1 / 23.976;
      const sourceFps = baseSec > 0 ? Math.round((1 / baseSec) * 10) / 10 : 0;
      const displayHz = this.estimatedDisplayHz || 60;
      let targetFps = sourceFps;
      if (this.fpsMode === '60') targetFps = Math.min(60, displayHz);
      else if (this.fpsMode === '120') targetFps = Math.min(120, displayHz);
      else if (this.fpsMode === 'display') targetFps = displayHz;

      const warmedUp = active && performance.now() - this.activeSinceMs > 2500 && !this.video?.paused;
      const gpuStruggling = Boolean(
        warmedUp && this.fpsMode !== 'original' && targetFps >= 45 && measuredFps > 0 && measuredFps < targetFps * 0.78
      );

      return {
        active,
        category: this.category,
        fpsMode: this.fpsMode,
        qualityMode: this.qualityMode,
        measuredFps,
        targetFps: Math.round(targetFps),
        sourceFps,
        displayHz,
        videoWidth: this.videoW,
        videoHeight: this.videoH,
        outWidth: this.outW,
        outHeight: this.outH,
        modelStatus: this.fpsMode === 'original' ? 'idle' : sharedRifeStatus,
        upscalerName:
          this.qualityMode === 'original'
            ? 'Original'
            : this.category === 'anime'
              ? 'Anime4K + RCAS'
              : 'FSR 1.0 (EASU + RCAS)',
        adapterName: cachedCapability?.adapterName || '',
        gpuStruggling,
      };
    }

    #emitTelemetry(force) {
      if (force) this.lastTelemetryEmitMs = performance.now();
      this.onTelemetry(this.getTelemetry());
    }

    detach() {
      this.#pauseRendering();
      this.boundListeners.forEach((off) => off());
      this.boundListeners = [];
      this.boundTracks.forEach((off) => off());
      this.boundTracks = [];
      if (this.resizeObserver) {
        this.resizeObserver.disconnect();
        this.resizeObserver = null;
      }
      if (this.canvas?.parentElement) this.canvas.remove();
      if (this.cueOverlay?.parentElement) this.cueOverlay.remove();
      this.canvas = null;
      this.ctx = null;
      this.cueOverlay = null;
      this.video = null;
      this.#destroyResources();
    }

    destroy() {
      this.destroyed = true;
      this.detach();
    }
  }

  const api = {
    MODEL_FILE,
    detectPcBrowser,
    computeTargetResolution,
    computeFlowDimensions,
    analyzeFrameDiff,
    AnimeCadenceTracker,
    f16ToF32,
    f32ToF16,
    parseSafetensors,
    packConvLayerWeights,
    probeCapability,
    createEngine: (opts) => new SebiMejoraPlayerEngine(opts),
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    globalScope.SebiMejora = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window);
