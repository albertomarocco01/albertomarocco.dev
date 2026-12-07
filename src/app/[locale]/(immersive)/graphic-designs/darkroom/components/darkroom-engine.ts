import * as THREE from "three";
import {
  AGITATE,
  AUTO,
  BRUSH,
  DEVELOP,
  LOOK,
  MOTION_DYE,
  PRINTS,
  SIM,
  STIR,
  UI,
  type Tier,
} from "../darkroom.config";
import type { DarkroomMode, Phase, TrayBus } from "./tray-bus";
import {
  ADVECT_FRAG,
  AGITATE_FRAG,
  BAKE_FRAG,
  COMPOSITE_FRAG,
  COVERAGE_FRAG,
  CURL_FRAG,
  DIVERGENCE_FRAG,
  EXPOSURE_FRAG,
  FULLSCREEN_VERT,
  GRADIENT_FRAG,
  PRESSURE_FRAG,
  REMAP_FRAG,
  SCALE_FRAG,
  SPLAT_FRAG,
  VORTICITY_FRAG,
} from "./shaders";

/**
 * The developing tray, as one plain class the React scene drives:
 *
 *   fluid mode — stable fluids on ping-pong half-float targets (velocity RG16F,
 *   dye R16F, pressure / divergence / curl), an exposure buffer that integrates
 *   the dye, a composite pass that develops the print through a tone curve;
 *
 *   brush mode — reduced motion, no renderable half-float, or a software
 *   rasteriser: no fluid, no timers; the pointer paints exposure directly and
 *   prints advance on request. The mode can flip on the live engine (a
 *   prefers-reduced-motion toggle) without losing the print.
 *
 * The quality `tier` (darkroom.config.ts TIER) sets the grid sizes, the
 * pressure iterations, the sub-step budget and whether the vorticity pass
 * runs; it is fixed for the life of the engine.
 *
 * Every GPU resource is created here and released in `dispose()`. Targets are
 * owned by the class rather than drei's `useFBO` so ping-pong swaps and the
 * resize remap (the developed image follows the re-fitted print) live in one
 * place.
 */

type RT = THREE.WebGLRenderTarget;
type Uniforms = Record<string, THREE.IUniform>;
/** `isReady()` (the non-blocking COMPLETION_STATUS query) is in three but not in its types. */
type Program = THREE.WebGLProgram & { isReady(): boolean };

class PingPong {
  constructor(
    public read: RT,
    public write: RT,
  ) {}
  swap() {
    const t = this.read;
    this.read = this.write;
    this.write = t;
  }
  dispose() {
    this.read.dispose();
    this.write.dispose();
  }
}

interface FluidGrids {
  velocity: PingPong;
  dye: PingPong;
  pressure: PingPong;
  divergence: RT;
  curl: RT;
  vw: number;
  vh: number;
  dw: number;
  dh: number;
}

const TWO_PI = Math.PI * 2;
const N_PRINTS = PRINTS.length;
const wrap = (i: number) => ((i % N_PRINTS) + N_PRINTS) % N_PRINTS;
const smoothstep = (x: number) => {
  const t = Math.min(1, Math.max(0, x));
  return t * t * (3 - 2 * t);
};
/** `--accent` rgba(176,120,70) as sRGB 0..1 — composited in display space like CSS would. */
const AMBER = new THREE.Vector3(176 / 255, 120 / 255, 70 / 255);

function makeTarget(w: number, h: number, format: THREE.PixelFormat, type: THREE.TextureDataType): RT {
  return new THREE.WebGLRenderTarget(w, h, {
    format,
    type,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
  });
}

function makePing(w: number, h: number, format: THREE.PixelFormat, type: THREE.TextureDataType) {
  return new PingPong(makeTarget(w, h, format, type), makeTarget(w, h, format, type));
}

function makeMaterial(fragment: string, uniforms: Uniforms, defines?: Record<string, string>) {
  return new THREE.ShaderMaterial({
    vertexShader: FULLSCREEN_VERT,
    fragmentShader: fragment,
    uniforms,
    // three warns on an explicit `defines: undefined`
    ...(defines ? { defines } : {}),
    glslVersion: THREE.GLSL3,
    depthTest: false,
    depthWrite: false,
  });
}

/** Renderable half-float targets: WebGL2 + EXT_color_buffer_(half_)float. */
export function halfFloatRenderable(gl: THREE.WebGLRenderer): boolean {
  if (!gl.capabilities.isWebGL2) return false;
  return gl.extensions.has("EXT_color_buffer_float") || gl.extensions.has("EXT_color_buffer_half_float");
}

export interface DarkroomCapabilities {
  halfFloat: boolean;
  software: boolean;
}

/** A print's texture and, for an ImageBitmap source, the bitmap under it. */
function disposeTexture(t: THREE.Texture) {
  t.dispose();
  const img = t.image as unknown;
  if (typeof ImageBitmap !== "undefined" && img instanceof ImageBitmap) img.close();
}

export class DarkroomEngine {
  private readonly gl: THREE.WebGLRenderer;
  private readonly bus: TrayBus;
  private readonly tier: Tier;
  private readonly floatOk: boolean;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.Camera();
  private readonly geometry: THREE.BufferGeometry;
  private readonly mesh: THREE.Mesh;
  private readonly prevAutoClear: boolean;
  private disposed = false;
  private _mode: DarkroomMode = "brush";
  private wakeFn: (() => void) | null = null;

  // ── sizes ──
  private width = 1;
  private height = 1;
  private dpr = 1;
  private readonly aspectN = new THREE.Vector2(1, 1);
  private readonly res = new THREE.Vector2(1, 1);
  private readonly velTexel = new THREE.Vector2(1 / 256, 1 / 256);
  private readonly dyeTexel = new THREE.Vector2(1 / 512, 1 / 512);
  private readonly rect = new THREE.Vector4(0.25, 0.25, 0.5, 0.5);

  // ── targets ──
  private fluid: FluidGrids | null = null;
  private exposure!: PingPong;
  /** the outgoing print, baked (tone, paper) at the handover while it sinks */
  private hold!: RT;
  private holdTex: THREE.Texture | null = null;
  private holdIndex = -1;
  private readonly rectOld = new THREE.Vector4(0.25, 0.25, 0.5, 0.5);
  private readonly coverageRT: RT;
  private readonly coverageBuf: Uint8Array;

  // ── materials ──
  private readonly advectVel: THREE.ShaderMaterial;
  private readonly advectDye: THREE.ShaderMaterial;
  private readonly curlMat: THREE.ShaderMaterial;
  private readonly vorticityMat: THREE.ShaderMaterial;
  private readonly splatMat: THREE.ShaderMaterial;
  private readonly agitateMat: THREE.ShaderMaterial;
  private readonly divergenceMat: THREE.ShaderMaterial;
  private readonly pressureMat: THREE.ShaderMaterial;
  private readonly gradientMat: THREE.ShaderMaterial;
  private readonly scaleMat: THREE.ShaderMaterial;
  private readonly remapMat: THREE.ShaderMaterial;
  private readonly exposureMat: THREE.ShaderMaterial;
  private readonly coverageMat: THREE.ShaderMaterial;
  private readonly bakeMat: THREE.ShaderMaterial;
  private readonly compositeMat: THREE.ShaderMaterial;

  // ── prints ──
  // ImageBitmapLoader decodes off the main thread (createImageBitmap); the
  // TextureLoader (an <img> decoded on the main thread) is the fallback.
  private readonly bitmapLoader =
    typeof createImageBitmap === "function"
      ? new THREE.ImageBitmapLoader().setOptions({ imageOrientation: "flipY", premultiplyAlpha: "none" })
      : null;
  private readonly imageLoader = this.bitmapLoader ? null : new THREE.TextureLoader();
  private readonly textures = new Map<number, THREE.Texture>();
  private readonly loading = new Set<number>();
  private readonly failures = new Map<number, number>();
  private readonly broken = new Set<number>();
  private readonly placeholder: THREE.DataTexture;
  private printTex: THREE.Texture | null = null;
  private index = 0;
  /** bumped whenever the exposure buffer's content changes owner (new print,
   *  context restore) — an async readback issued before is stale */
  private generation = 0;

  // ── state ──
  private phase: Phase = "developing";
  private phaseT = 0;
  private drainTarget = 0;
  /** the handover: 0 = the outgoing print fully in the tray, 1 = gone (and
   *  no outgoing print at all outside a handover) */
  private drain = 1;
  private dissolveDur: number = DEVELOP.dissolve;
  /** seconds since the print in the tray was bound — the paper wets through */
  private bindT = 0;
  private fixS = 0;
  private started = false;
  private idleT = 0;
  private autoOn = false;
  private autoT = 0;
  private autoPrev: { x: number; y: number } | null = null;
  private time = 0;
  private acc = 0;
  private coverage = 0;
  private coverageT = 0;
  private coverageDirty = false;
  private readPending = false;
  private hudT = 0;
  private burst = 0;
  private burstSign = 1;
  private sloshAmp = 0;
  private sloshPhase = 0;
  private readonly slosh = new THREE.Vector2();

  /** the cold start (see `warmStep`), null once a frame has drawn every pass.
   *  Set before the constructor runs: its draws already go through it. */
  private warm: { linking: boolean; deadline: number; seen: Set<string>; fresh: boolean; held: boolean } | null = {
    linking: true,
    // a driver that never reports its programs linked must not leave the tray
    // black: past this the warm passes run the old way, blocking and all
    deadline: performance.now() + 6000,
    seen: new Set(),
    fresh: false, // this frame has drawn its one new pipeline
    held: true, // and held a draw back
  };

  constructor(gl: THREE.WebGLRenderer, bus: TrayBus, tier: Tier) {
    this.gl = gl;
    this.bus = bus;
    this.tier = tier;
    this.floatOk = halfFloatRenderable(gl);
    this.prevAutoClear = gl.autoClear;
    // every pass overwrites its whole target — clearing first is wasted bandwidth
    gl.autoClear = false;

    this.geometry = new THREE.BufferGeometry();
    this.geometry.setAttribute(
      "position",
      new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3),
    );
    this.mesh = new THREE.Mesh(this.geometry);
    this.mesh.frustumCulled = false;
    this.scene.add(this.mesh);

    this.placeholder = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1);
    this.placeholder.needsUpdate = true;

    const n = DEVELOP.coverageSize;
    this.coverageRT = makeTarget(n, n, THREE.RGBAFormat, THREE.UnsignedByteType);
    this.coverageBuf = new Uint8Array(n * n * 4);

    const tex = { value: null as THREE.Texture | null };
    this.advectVel = makeMaterial(
      ADVECT_FRAG,
      {
        u_velocity: { ...tex },
        u_source: { ...tex },
        u_velTexel: { value: this.velTexel },
        u_texel: { value: this.velTexel },
        u_dt: { value: SIM.dt },
        u_dissipation: { value: SIM.velocityDissipation },
        u_viscosity: { value: SIM.viscosity },
      },
      { VELOCITY: "" },
    );
    this.advectDye = makeMaterial(
      ADVECT_FRAG,
      {
        u_velocity: { ...tex },
        u_source: { ...tex },
        u_velTexel: { value: this.velTexel },
        u_texel: { value: this.dyeTexel },
        u_dt: { value: SIM.dt },
        u_dissipation: { value: SIM.dyeDissipation },
        u_motionRate: { value: MOTION_DYE.rate },
        u_motionLow: { value: MOTION_DYE.speedLow },
        u_motionHigh: { value: MOTION_DYE.speedHigh },
        u_accept: { value: 1 },
      },
      { DYE: "" },
    );
    this.curlMat = makeMaterial(CURL_FRAG, { u_velocity: { ...tex }, u_texel: { value: this.velTexel } });
    this.vorticityMat = makeMaterial(VORTICITY_FRAG, {
      u_velocity: { ...tex },
      u_curl: { ...tex },
      u_texel: { value: this.velTexel },
      u_strength: { value: SIM.vorticity },
      u_dt: { value: SIM.dt },
    });
    this.splatMat = makeMaterial(SPLAT_FRAG, {
      u_target: { ...tex },
      u_point: { value: new THREE.Vector2() },
      u_add: { value: new THREE.Vector3() },
      u_set: { value: new THREE.Vector3() },
      u_blend: { value: 0 },
      u_radius: { value: STIR.radius },
      u_aspectN: { value: this.aspectN },
      u_clamp: { value: 0 },
    });
    this.agitateMat = makeMaterial(AGITATE_FRAG, {
      u_velocity: { ...tex },
      u_aspectN: { value: this.aspectN },
      u_radial: { value: 0 },
      u_swirl: { value: 0 },
      u_shear: { value: 0 },
      u_phase: { value: 0 },
      u_dt: { value: SIM.dt },
    });
    this.divergenceMat = makeMaterial(DIVERGENCE_FRAG, { u_velocity: { ...tex }, u_texel: { value: this.velTexel } });
    this.pressureMat = makeMaterial(PRESSURE_FRAG, {
      u_pressure: { ...tex },
      u_divergence: { ...tex },
      u_texel: { value: this.velTexel },
    });
    this.gradientMat = makeMaterial(GRADIENT_FRAG, {
      u_pressure: { ...tex },
      u_velocity: { ...tex },
      u_texel: { value: this.velTexel },
    });
    this.scaleMat = makeMaterial(SCALE_FRAG, {
      u_source: { ...tex },
      u_scale: { value: 1 },
      u_add: { value: 0 },
      u_clamp: { value: 0 },
    });
    this.remapMat = makeMaterial(REMAP_FRAG, {
      u_source: { ...tex },
      u_from: { value: new THREE.Vector4(0, 0, 1, 1) },
      u_to: { value: new THREE.Vector4(0, 0, 1, 1) },
    });
    this.exposureMat = makeMaterial(EXPOSURE_FRAG, {
      u_exposure: { ...tex },
      u_dye: { ...tex },
      u_rate: { value: DEVELOP.rate },
      u_dt: { value: SIM.dt },
      u_accept: { value: 1 },
      u_fix: { value: 0 },
    });
    this.coverageMat = makeMaterial(COVERAGE_FRAG, {
      u_exposure: { ...tex },
      u_print: { value: this.placeholder },
      u_rect: { value: this.rect },
      u_size: { value: n },
    });
    const c = LOOK.curve;
    const curve = new THREE.Vector4(c.lift, c.kneeMin, c.kneeMax, c.dmax);
    this.bakeMat = makeMaterial(BAKE_FRAG, {
      u_print: { value: this.placeholder },
      u_exposure: { ...tex },
      u_rect: { value: this.rect },
      u_res: { value: this.res },
      u_seed: { value: 0 },
      u_grain: { value: LOOK.grain },
      u_paperTex: { value: LOOK.paperTexture },
      u_paperWhite: { value: LOOK.paperWhite },
      u_curve: { value: curve },
    });
    this.compositeMat = makeMaterial(COMPOSITE_FRAG, {
      u_print: { value: this.placeholder },
      u_exposure: { ...tex },
      u_hold: { ...tex },
      u_velocity: { ...tex },
      u_dye: { ...tex },
      u_res: { value: this.res },
      u_aspectN: { value: this.aspectN },
      u_rect: { value: this.rect },
      u_velTexel: { value: this.velTexel },
      u_drain: { value: 1 },
      u_sink: { value: LOOK.sinkDepth },
      u_seed: { value: 0 },
      u_fluid: { value: 0 },
      u_slosh: { value: this.slosh },
      u_refraction: { value: LOOK.refraction },
      u_specular: { value: LOOK.specular },
      u_specularSpeed: { value: LOOK.specularSpeed },
      u_grain: { value: LOOK.grain },
      u_paperTex: { value: LOOK.paperTexture },
      u_paperWhite: { value: LOOK.paperWhite },
      u_safeAlpha: { value: LOOK.safelightAlpha },
      u_safeRadius: { value: LOOK.safelightRadius },
      u_vignette: { value: LOOK.vignette },
      u_dyeShade: { value: LOOK.dyeShade },
      u_curve: { value: curve },
      u_amber: { value: AMBER },
    });

    const size = gl.getSize(new THREE.Vector2());
    this.allocate(size.x, size.y, gl.getPixelRatio());
    this.warmBrush();

    this.bus.publish({ index: 0, count: N_PRINTS, coverage: 0, phase: "developing", started: false });
    this.requestPrint(0);
    this.requestPrint(1);
  }

  get mode(): DarkroomMode {
    return this._mode;
  }

  /** Dye and exposure are taken while developing — and through a handover,
   *  so the incoming print answers the hand from its first frame. */
  private get accepting() {
    return this.phase === "developing" || this.phase === "dissolving";
  }

  /** Fluid or brush, switchable on the live engine (a reduced-motion toggle).
   *  `wake` is registered on the bus in brush mode so an input renders a frame. */
  setMode(mode: DarkroomMode, wake: (() => void) | null) {
    if (this.disposed) return;
    this.wakeFn = wake;
    this.bus.wake = mode === "brush" ? wake : null;
    if (mode !== this._mode) {
      this._mode = mode;
      this.compositeMat.uniforms.u_fluid.value = mode === "fluid" ? 1 : 0;
      if (mode === "fluid") {
        this.allocateFluid();
        this.warmFluid();
      } else {
        this.disposeFluid();
        this.autoOn = false;
        this.burst = 0;
        this.sloshAmp = 0;
        this.slosh.set(0, 0);
        // brush mode has no timers: settle whatever timed phase was running
        if (this.phase === "fixing") this.fixNow();
        else if (this.phase === "dissolving") {
          this.drain = 1;
          this.compositeMat.uniforms.u_drain.value = 1;
          if (this.printTex) this.settle();
        }
      }
    }
    this.wakeFn?.();
  }

  // ── sizing ──────────────────────────────────────────────────────────────

  /** Aspect-corrected grid for a given short side, long side capped (an
   *  extreme viewport must not ask for a texture wider than the GPU allows). */
  private fluidGrid(short: number): [number, number] {
    let w: number;
    let h: number;
    if (this.width >= this.height) {
      h = short;
      w = Math.round((short * this.width) / this.height);
    } else {
      w = short;
      h = Math.round((short * this.height) / this.width);
    }
    const cap = Math.min(SIM.gridLongMax, this.gl.capabilities.maxTextureSize);
    const long = Math.max(w, h);
    if (long > cap) {
      const s = cap / long;
      w = Math.max(8, Math.round(w * s));
      h = Math.max(8, Math.round(h * s));
    }
    return [w, h];
  }

  /** Create the fluid grids for the current size; carry the liquid over from
   *  the old grids (a window drag must not still the tray mid-gesture). */
  private allocateFluid() {
    const [vw, vh] = this.fluidGrid(this.tier.velocityShort);
    const [dw, dh] = this.fluidGrid(this.tier.dyeShort);
    const old = this.fluid;
    if (old && old.vw === vw && old.vh === vh && old.dw === dw && old.dh === dh) return;
    this.velTexel.set(1 / vw, 1 / vh);
    this.dyeTexel.set(1 / dw, 1 / dh);
    const hf = THREE.HalfFloatType;
    const next: FluidGrids = {
      velocity: makePing(vw, vh, THREE.RGFormat, hf),
      dye: makePing(dw, dh, THREE.RedFormat, hf),
      pressure: makePing(vw, vh, THREE.RedFormat, hf),
      divergence: makeTarget(vw, vh, THREE.RedFormat, hf),
      curl: makeTarget(vw, vh, THREE.RedFormat, hf),
      vw,
      vh,
      dw,
      dh,
    };
    if (old) {
      this.blit(old.velocity.read.texture, next.velocity.read, 1, 0, false);
      this.blit(old.dye.read.texture, next.dye.read, 1, 0, true);
      this.blit(old.pressure.read.texture, next.pressure.read, 1, 0, false);
      this.disposeFluidGrids(old);
    } else {
      this.clear(next.velocity.read, next.dye.read, next.pressure.read);
    }
    this.clear(next.velocity.write, next.dye.write, next.pressure.write);
    this.fluid = next;
  }

  private disposeFluidGrids(f: FluidGrids) {
    f.velocity.dispose();
    f.dye.dispose();
    f.pressure.dispose();
    f.divergence.dispose();
    f.curl.dispose();
  }

  private disposeFluid() {
    if (this.fluid) this.disposeFluidGrids(this.fluid);
    this.fluid = null;
  }

  private allocate(width: number, height: number, dpr: number) {
    const oldRect = this.rect.clone();
    const oldRectOld = this.rectOld.clone();
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    this.dpr = dpr;
    const short = Math.min(this.width, this.height);
    this.aspectN.set(this.width / short, this.height / short);
    this.res.set(Math.round(this.width * dpr), Math.round(this.height * dpr));
    this.fitRect(this.printTex, this.rect);
    this.fitRect(this.holdTex, this.rectOld);

    if (this._mode === "fluid") this.allocateFluid();

    // exposure at display resolution, long side capped; brush mode without
    // half-float support falls back to RGBA8 (the brush adds coarse steps, so
    // 8 bits are enough there)
    const long = Math.max(this.width, this.height) * dpr;
    const scale = Math.min(1, Math.min(this.tier.exposureLong, this.gl.capabilities.maxTextureSize) / long);
    const ew = Math.max(2, Math.round(this.width * dpr * scale));
    const eh = Math.max(2, Math.round(this.height * dpr * scale));
    const format = this.floatOk ? THREE.RedFormat : THREE.RGBAFormat;
    const type = this.floatOk ? THREE.HalfFloatType : THREE.UnsignedByteType;
    const old = this.exposure as PingPong | undefined;
    const sameSize = old !== undefined && old.read.width === ew && old.read.height === eh;
    if (!sameSize || !oldRect.equals(this.rect)) {
      const next = makePing(ew, eh, format, type);
      if (old) {
        // the developed image follows the re-fitted print: remap in print space
        // (old rect → new rect), so a rotation keeps the development on the paper
        this.remap(old.read.texture, oldRect, this.rect, next.read);
        old.dispose();
      } else {
        this.clear(next.read);
      }
      this.clear(next.write);
      this.exposure = next;
    }
    // the sinking print (baked: tone, paper) follows its own rect the same way, mid-handover
    const oldHold = this.hold as RT | undefined;
    if (!sameSize || !oldRectOld.equals(this.rectOld)) {
      const next = makeTarget(ew, eh, this.floatOk ? THREE.RGFormat : THREE.RGBAFormat, type);
      if (oldHold && this.drain < 1) this.remap(oldHold.texture, oldRectOld, this.rectOld, next);
      else this.clear(next);
      oldHold?.dispose();
      this.hold = next;
      this.compositeMat.uniforms.u_hold.value = next.texture;
    }
  }

  /** A print, aspect-fit inside the tray with LOOK.printMargin on each axis. */
  private fitRect(tex: THREE.Texture | null, out: THREE.Vector4) {
    const img = tex?.image as { naturalWidth?: number; width?: number; naturalHeight?: number; height?: number } | undefined;
    const iw = img?.naturalWidth || img?.width || 4;
    const ih = img?.naturalHeight || img?.height || 5;
    const m = LOOK.printMargin;
    const boxW = this.width * (1 - 2 * m);
    const boxH = this.height * (1 - 2 * m);
    const s = Math.min(boxW / iw, boxH / ih);
    const w = (iw * s) / this.width;
    const h = (ih * s) / this.height;
    out.set(0.5 - w / 2, 0.5 - h / 2, w, h);
  }

  resize(width: number, height: number, dpr: number) {
    if (this.disposed) return;
    if (width === this.width && height === this.height && dpr === this.dpr) return;
    this.allocate(width, height, dpr);
    this.wakeFn?.();
  }

  // ── warm-up: compile every program before the first visible frame ───────

  /**
   * Cold start. The warm passes used to link all fifteen programs and build
   * their GPU pipelines inside the mount: with no shader cache that held the
   * page ~0.8 s on an M5. Now, the tray black meanwhile:
   *  1. every `draw` only compiles (the constructor's and `setMode`'s warm
   *     passes hand the shaders over against their real targets) until all
   *     are linked — KHR_parallel_shader_compile does it off the main thread;
   *  2. each frame reruns the warm passes drawing one new pipeline (a program
   *     × a target format, 10–60 ms the first time); the rest are held back,
   *     the screen too while an earlier pass of the frame is. Every buffer is
   *     still blank, so a composite that does draw is the whole tray at rest.
   * No input is consumed meanwhile, so a held draw loses nothing; the frame
   * that draws every pass ends it. True while the frame belongs to the warm-up.
   */
  private warmStep(): boolean {
    const w = this.warm!;
    if (w.linking) {
      if (performance.now() > w.deadline) {
        this.warm = null;
        this.warmBrush();
        if (this._mode === "fluid") this.warmFluid();
        return false;
      }
      if (!((this.gl.info.programs ?? []) as Program[]).every((p) => p.isReady())) {
        this.wakeFn?.();
        return true;
      }
      w.linking = false;
    }
    w.fresh = w.held = false;
    this.warmBrush();
    if (this._mode === "fluid") this.warmFluid();
    if (w.held) this.wakeFn?.();
    else this.warm = null;
    return true;
  }

  private warmBrush() {
    this.brush(0.5, 0.5, 0.01, 0);
    this.coverageMat.uniforms.u_exposure.value = this.exposure.read.texture;
    this.draw(this.coverageMat, this.coverageRT);
    this.blit(this.exposure.read.texture, this.exposure.write, 1, 0, false);
    this.remap(this.exposure.read.texture, this.rect, this.rect, this.exposure.write);
    this.bake();
    this.clear(this.hold);
    this.composite();
  }

  private warmFluid() {
    const f = this.fluid;
    if (!f) return;
    // one silent step (no forces) plus the force pass with zero strength
    this.simStep(SIM.dt);
    const a = this.agitateMat.uniforms;
    a.u_radial.value = 0;
    a.u_swirl.value = 0;
    a.u_shear.value = 0;
    a.u_velocity.value = f.velocity.read.texture;
    this.draw(this.agitateMat, f.velocity.write);
    f.velocity.swap();
    this.composite();
  }

  // ── prints ──────────────────────────────────────────────────────────────

  private requestPrint(i: number) {
    const idx = wrap(i);
    if (this.textures.has(idx) || this.loading.has(idx) || this.broken.has(idx)) return;
    this.loading.add(idx);
    const onLoad = (tex: THREE.Texture) => {
      this.loading.delete(idx);
      if (this.disposed) {
        disposeTexture(tex);
        return;
      }
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.wrapS = THREE.ClampToEdgeWrapping;
      tex.wrapT = THREE.ClampToEdgeWrapping;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.needsUpdate = true;
      this.textures.set(idx, tex);
      this.onPrintReady(idx);
    };
    const onError = () => {
      this.loading.delete(idx);
      if (this.disposed) return;
      const n = (this.failures.get(idx) ?? 0) + 1;
      this.failures.set(idx, n);
      if (n < 2) {
        this.requestPrint(idx); // one retry
      } else {
        this.broken.add(idx);
        this.onPrintBroken(idx);
      }
    };
    if (this.bitmapLoader) {
      // flipY is baked into the bitmap (the loader's imageOrientation): a
      // WebGL upload ignores UNPACK_FLIP_Y for ImageBitmap sources
      this.bitmapLoader.load(
        PRINTS[idx],
        (bitmap) => {
          const tex = new THREE.CanvasTexture(bitmap);
          tex.flipY = false;
          onLoad(tex);
        },
        undefined,
        onError,
      );
    } else {
      this.imageLoader!.load(PRINTS[idx], onLoad, undefined, onError);
    }
  }

  /** The first print, or the one the tray is showing as a black placeholder
   *  while it loads (a handover on a slow network): the texture goes in under
   *  whatever has been developed meanwhile — the strokes are kept, remapped
   *  from the placeholder's rect onto the print's own. */
  private onPrintReady(idx: number) {
    if (idx !== this.index || this.printTex) return;
    const first = !this.started && this.phase === "developing";
    this.swapPrintTexture(idx);
    if (first) this.settle();
    else if (this.phase === "dissolving" && this.drain >= 1) this.settle();
  }

  /** Bind a late texture to the print already in the tray, keeping its exposure. */
  private swapPrintTexture(idx: number) {
    const tex = this.textures.get(idx) ?? null;
    if (!tex) return;
    const oldRect = this.rect.clone();
    this.printTex = tex;
    this.compositeMat.uniforms.u_print.value = tex;
    this.coverageMat.uniforms.u_print.value = tex;
    this.fitRect(tex, this.rect);
    if (!oldRect.equals(this.rect)) {
      // the placeholder was 4:5 — the strokes follow the paper's real shape
      this.remap(this.exposure.read.texture, oldRect, this.rect, this.exposure.write);
      this.exposure.swap();
    }
    this.coverageDirty = true;
    this.publish(true);
    this.wakeFn?.();
  }

  /** A print that will never load must not leave the tray waiting: skip it. */
  private onPrintBroken(idx: number) {
    if (this.phase === "dissolving") {
      if (idx !== this.drainTarget) return;
      this.drainTarget = this.nextAvailable(idx + 1, 1);
      this.requestPrint(this.drainTarget);
      this.bindPrint(this.drainTarget);
      if (this.drain >= 1 && this.printTex) this.settle();
    } else if (!this.printTex && idx === this.index) {
      this.index = this.nextAvailable(idx + 1, 1);
      // the replacement may already be resident (print 1 is prefetched)
      if (this.textures.has(this.index)) {
        this.bindPrint(this.index);
        this.settle();
      } else {
        this.requestPrint(this.index);
        this.publish(true);
      }
    }
  }

  /** The first print at or after `start` (walking `dir`) that is not broken. */
  private nextAvailable(start: number, dir: 1 | -1): number {
    for (let k = 0; k < N_PRINTS; k++) {
      const idx = wrap(start + k * dir);
      if (!this.broken.has(idx)) return idx;
    }
    return wrap(start);
  }

  /** Keep only the current print, its neighbours and the sinking one on the GPU. */
  private evict() {
    const keep = new Set([this.index, wrap(this.index + 1), wrap(this.index - 1), this.drainTarget, this.holdIndex]);
    for (const [i, t] of this.textures) {
      if (!keep.has(i)) {
        disposeTexture(t);
        this.textures.delete(i);
      }
    }
  }

  /** The next print goes into the tray: bound (the placeholder until it has
   *  loaded), its exposure and the developer dye blank. The liquid itself keeps
   *  moving — a handover is not a still tray. */
  private bindPrint(idx: number) {
    this.generation++;
    this.index = idx;
    this.printTex = this.textures.get(idx) ?? null;
    this.compositeMat.uniforms.u_print.value = this.printTex ?? this.placeholder;
    this.coverageMat.uniforms.u_print.value = this.printTex ?? this.placeholder;
    this.compositeMat.uniforms.u_seed.value = idx * 17.13 + 3.7;
    this.fitRect(this.printTex, this.rect);
    this.clear(this.exposure.read, this.exposure.write);
    const f = this.fluid;
    if (f) this.clear(f.dye.read, f.dye.write);
    this.bindT = 0;
    this.fixS = 0;
    this.coverage = 0;
    this.coverageT = 0;
    this.coverageDirty = false;
    this.publish(true);
    this.requestPrint(idx + 1);
    this.evict();
    this.wakeFn?.();
  }

  /** The handover is over: the tray is the new print's — idle clock from
   *  zero, the current allowed again, the sinking print released. */
  private settle() {
    this.phase = "developing";
    this.phaseT = 0;
    this.idleT = 0;
    this.autoOn = false;
    this.autoT = 0;
    this.drain = 1;
    this.compositeMat.uniforms.u_drain.value = 1;
    this.holdTex = null;
    this.holdIndex = -1;
    this.publish(true);
    this.wakeFn?.();
  }

  /** The handover: the print in the tray (finished or abandoned) sinks while
   *  the next one comes up under it. Its exposure is frozen into the hold and
   *  the tray's buffers are reset for the next print at once, so the new print
   *  answers the hand from the first frame; the composite blends the two on
   *  `drain` over `dur` seconds. A command mid-handover re-targets the incoming
   *  print; the sinking one is unaffected. Brush mode cuts. A print that has
   *  not loaded yet leaves the tray black until it lands — never a stall. */
  private handover(dir: 1 | -1, dur: number) {
    const target = this.nextAvailable(this.index + dir, dir);
    if (this.phase !== "dissolving") {
      if (this._mode === "fluid") {
        // the outgoing print's developed look, baked once: the composite then
        // develops one print a frame, not two, while it sinks
        this.bake();
        this.holdTex = this.printTex;
        this.holdIndex = this.index;
        this.rectOld.copy(this.rect);
        this.compositeMat.uniforms.u_drain.value = 0;
        this.drain = 0;
        this.dissolveDur = dur;
      } else {
        this.drain = 1;
      }
      this.phase = "dissolving";
      this.phaseT = 0;
      this.autoOn = false;
    }
    this.drainTarget = target;
    this.requestPrint(target);
    this.bindPrint(target);
    if (this.drain >= 1 && this.printTex) this.settle();
  }

  /** Context restored: three rebuilt the GL objects blank — start the print over. */
  recover() {
    if (this.disposed) return;
    this.generation++;
    this.readPending = false;
    this.bindPrint(this.index);
    this.settle();
  }

  // ── the frame ───────────────────────────────────────────────────────────

  step(delta: number) {
    if (this.disposed) return;
    if (this.warm && this.warmStep()) return;
    const dt = Math.min(Math.max(delta, 0), 0.1);
    this.time += dt;

    const bus = this.bus;
    if (bus.input) {
      bus.input = false;
      this.started = true;
      this.autoOn = false;
      this.idleT = 0;
    }
    while (bus.commands.length) {
      const c = bus.commands.shift();
      this.handover(c === "prev" ? -1 : 1, DEVELOP.dissolveManual);
    }

    if (this._mode === "fluid" && this.fluid) this.stepFluid(dt);
    else this.stepBrush(dt);

    this.composite();
    this.publish(false);
  }

  private stepFluid(dt: number) {
    const bus = this.bus;

    // fixed timestep, sub-stepped on long frames; a backlog is dropped, not
    // caught up, and a slow GPU (a frame over 50 ms) gets one step per frame so
    // the sub-stepping cannot spiral
    this.acc += dt;
    const budget = dt > 0.05 ? 1 : this.tier.maxSubsteps;
    let steps = 0;
    while (this.acc >= SIM.dt && steps < budget) {
      this.acc -= SIM.dt;
      steps++;
    }
    if (this.acc > SIM.dt) this.acc = 0;

    for (const p of bus.pointers.values()) p.dtAcc += dt;
    this.bindT += dt;
    if (steps > 0) {
      this.derivePointerVelocities();
      for (let i = 0; i < steps; i++) this.simStep(SIM.dt);
      if (this.accepting) this.exposePointers();
      for (const [id, p] of bus.pointers) {
        if (p.ended) {
          bus.pointers.delete(id); // its last segment has just been used
          continue;
        }
        p.px = p.x;
        p.py = p.y;
        p.dirty = false;
        p.dtAcc = 0;
      }
    }

    // the development clock — and the stall guard: after AUTO.idleDelay
    // without input the current starts or resumes, touched print or not, and
    // runs until the print is fixed or the next input cancels it
    if (this.phase === "developing") {
      this.idleT += dt;
      if (!this.autoOn && this.idleT >= AUTO.idleDelay) {
        this.autoOn = true;
        this.autoT = 0;
        this.autoPrev = null;
        this.started = true;
      }
      this.coverageT += dt;
      if (this.coverageT >= DEVELOP.coverageInterval) {
        this.coverageT = 0;
        this.measureCoverage();
      }
    } else if (this.phase === "fixing") {
      this.phaseT += dt;
      if (this.phaseT >= DEVELOP.fixEase) {
        this.phase = "fixed";
        this.phaseT = 0;
        this.coverage = 1;
        this.publish(true);
      }
    } else if (this.phase === "fixed") {
      this.phaseT += dt;
      if (this.phaseT >= DEVELOP.fixedHold) this.handover(1, DEVELOP.dissolve);
    } else if (this.phase === "dissolving") {
      this.phaseT += dt;
      this.drain = smoothstep(this.phaseT / this.dissolveDur);
      this.compositeMat.uniforms.u_drain.value = this.drain;
      // the next print may still be loading: then the tray waits, black
      if (this.drain >= 1 && this.printTex) this.settle();
    }
  }

  /** A pass over the paper develops it directly, scaled by the travel since
   *  the last frame so speed does not matter; the dye and its wake add the
   *  liquid's character on top. */
  private exposePointers() {
    for (const p of this.bus.pointers.values()) {
      if (!p.dirty) continue;
      const travel = Math.hypot((p.x - p.px) * this.aspectN.x, (p.y - p.py) * this.aspectN.y);
      if (travel <= 0) continue;
      const amount = Math.min(STIR.exposeMax, travel * STIR.exposeGain) * (p.down ? STIR.pressMultiplier : 1);
      this.brush(p.x, p.y, STIR.exposeRadius, amount);
    }
  }

  private derivePointerVelocities() {
    for (const p of this.bus.pointers.values()) {
      if (p.fresh) {
        p.fresh = false;
        p.px = p.x;
        p.py = p.y;
        p.vx = 0;
        p.vy = 0;
        p.dirty = false;
        p.dtAcc = 0;
        continue;
      }
      const t = Math.max(p.dtAcc, 1e-3);
      const vx = (p.x - p.px) / t;
      const vy = (p.y - p.py) / t;
      // smoothed over two frames
      p.vx = (p.vx + vx) * 0.5;
      p.vy = (p.vy + vy) * 0.5;
    }
  }

  private simStep(dt: number) {
    const f = this.fluid!;
    const vel = f.velocity;
    const dye = f.dye;
    const pressure = f.pressure;
    const accept = this.accepting;

    // 1. advect velocity
    this.advectVel.uniforms.u_velocity.value = vel.read.texture;
    this.advectVel.uniforms.u_source.value = vel.read.texture;
    this.draw(this.advectVel, vel.write);
    vel.swap();

    // 2. vorticity confinement (low — developer, not smoke; the mobile tier skips it)
    if (this.tier.vorticity) {
      this.curlMat.uniforms.u_velocity.value = vel.read.texture;
      this.draw(this.curlMat, f.curl);
      this.vorticityMat.uniforms.u_velocity.value = vel.read.texture;
      this.vorticityMat.uniforms.u_curl.value = f.curl.texture;
      this.draw(this.vorticityMat, vel.write);
      vel.swap();
    }

    // 3. forces: pointer, agitation, autonomous current
    this.injectPointers(dt, accept);
    this.agitate(dt, accept);
    if (this.autoOn) this.autonomous(dt, accept);

    // 4. projection
    this.divergenceMat.uniforms.u_velocity.value = vel.read.texture;
    this.draw(this.divergenceMat, f.divergence);
    this.blit(pressure.read.texture, pressure.write, SIM.pressureCarry, 0, false);
    pressure.swap();
    for (let i = 0; i < this.tier.pressureIterations; i++) {
      this.pressureMat.uniforms.u_pressure.value = pressure.read.texture;
      this.pressureMat.uniforms.u_divergence.value = f.divergence.texture;
      this.draw(this.pressureMat, pressure.write);
      pressure.swap();
    }
    this.gradientMat.uniforms.u_pressure.value = pressure.read.texture;
    this.gradientMat.uniforms.u_velocity.value = vel.read.texture;
    this.draw(this.gradientMat, vel.write);
    vel.swap();

    // 5. the developer: advected, and laid down where the liquid moved — on a
    //    fresh print only as the paper wets through (DEVELOP.wetIn)
    this.advectDye.uniforms.u_velocity.value = vel.read.texture;
    this.advectDye.uniforms.u_source.value = dye.read.texture;
    this.advectDye.uniforms.u_accept.value = accept ? smoothstep(this.bindT / DEVELOP.wetIn) : 0;
    this.draw(this.advectDye, dye.write);
    dye.swap();

    // 6. exposure integrates the dye; the fixing ease brings the rest to 1
    let fix = 0;
    if (this.phase === "fixing") {
      const s = smoothstep((this.phaseT + dt) / DEVELOP.fixEase);
      fix = this.fixS >= 0.999 ? 1 : Math.min(1, Math.max(0, (s - this.fixS) / (1 - this.fixS)));
      this.fixS = s;
    }
    this.exposureMat.uniforms.u_exposure.value = this.exposure.read.texture;
    this.exposureMat.uniforms.u_dye.value = dye.read.texture;
    this.exposureMat.uniforms.u_accept.value = accept ? 1 : 0;
    this.exposureMat.uniforms.u_fix.value = fix;
    this.draw(this.exposureMat, this.exposure.write);
    this.exposure.swap();

    // the slosh — a purely visual wobble of the refraction after a rock
    this.sloshAmp *= Math.exp(-dt / LOOK.sloshDecay);
    if (this.bus.spaceHeld) this.sloshAmp = Math.max(this.sloshAmp, LOOK.slosh * 0.5);
    this.sloshPhase += dt * TWO_PI * LOOK.sloshFreq;
    this.slosh.set(
      (this.sloshAmp * Math.sin(this.sloshPhase)) / this.aspectN.x,
      (this.sloshAmp * 0.6 * Math.cos(this.sloshPhase * 0.8)) / this.aspectN.y,
    );
  }

  /** Pointer / touch: the liquid is dragged toward the finger's velocity, and developer follows. */
  private injectPointers(dt: number, accept: boolean) {
    const f = this.fluid!;
    const vel = f.velocity;
    const dye = f.dye;
    const simW = 1 / this.velTexel.x;
    const simH = 1 / this.velTexel.y;
    const blend = 1 - Math.exp(-dt * STIR.blendRate);
    const u = this.splatMat.uniforms;
    for (const p of this.bus.pointers.values()) {
      if (!p.dirty) continue;
      const mult = p.down ? STIR.pressMultiplier : 1;
      let tx = p.vx * simW * STIR.velocityGain * mult;
      let ty = p.vy * simH * STIR.velocityGain * mult;
      const speed = Math.hypot(tx, ty);
      if (speed < 1) continue;
      if (speed > STIR.velocityMax) {
        tx *= STIR.velocityMax / speed;
        ty *= STIR.velocityMax / speed;
      }
      (u.u_point.value as THREE.Vector2).set(p.x, p.y);
      u.u_radius.value = STIR.radius;
      // velocity: relax toward the pointer's velocity
      (u.u_add.value as THREE.Vector3).set(0, 0, 0);
      (u.u_set.value as THREE.Vector3).set(tx, ty, 0);
      u.u_blend.value = blend;
      u.u_clamp.value = 0;
      u.u_target.value = vel.read.texture;
      this.draw(this.splatMat, vel.write);
      vel.swap();
      if (!accept) continue;
      // developer at the pointer: the rate follows the speed, so a pass
      // deposits the same amount however fast the hand moves
      const rate = Math.min(STIR.dyeMax, Math.hypot(p.vx * simW, p.vy * simH) * STIR.dyeGain) * mult;
      u.u_radius.value = STIR.dyeRadius;
      (u.u_add.value as THREE.Vector3).set(rate * dt, 0, 0);
      (u.u_set.value as THREE.Vector3).set(0, 0, 0);
      u.u_blend.value = 0;
      u.u_clamp.value = 1;
      u.u_target.value = dye.read.texture;
      this.draw(this.splatMat, dye.write);
      dye.swap();
    }
  }

  /** Space: rock the tray. A press bursts (alternating swirl), held keeps it moving. */
  private agitate(dt: number, accept: boolean) {
    const bus = this.bus;
    if (bus.spacePresses > 0) {
      bus.spacePresses = 0;
      this.burst = AGITATE.burst;
      this.burstSign = -this.burstSign;
      this.sloshAmp = LOOK.slosh;
    }
    this.burst *= Math.exp(-dt / AGITATE.burstDecay);
    const held = bus.spaceHeld;
    if (this.burst < 1 && !held) return;

    const f = this.fluid!;
    const t = this.time;
    const u = this.agitateMat.uniforms;
    u.u_radial.value = this.burst * 0.35;
    u.u_swirl.value =
      this.burstSign * this.burst * 0.65 + (held ? AGITATE.holdSwirl * Math.sin((TWO_PI * t) / AGITATE.rockPeriod) : 0);
    u.u_shear.value = (held ? AGITATE.holdRock : 0) + this.burst * 0.25;
    u.u_phase.value = (TWO_PI * t) / (AGITATE.rockPeriod * 1.7);
    u.u_velocity.value = f.velocity.read.texture;
    this.draw(this.agitateMat, f.velocity.write);
    f.velocity.swap();

    if (!accept) return;
    // a rocked tray develops evenly: a little developer everywhere
    const add = ((held ? AGITATE.holdDye : 0) + (this.burst / AGITATE.burst) * AGITATE.burstDye) * dt;
    if (add > 0) {
      this.blit(f.dye.read.texture, f.dye.write, 1, add, true);
      f.dye.swap();
    }
  }

  /** Idle: a slow current orbits the print and develops it by itself — gently
   *  at first, at full strength after AUTO.rampTime, so any print finishes in
   *  bounded time once the visitor stops. */
  private autonomous(dt: number, accept: boolean) {
    const f = this.fluid!;
    this.autoT += dt;
    const strength = AUTO.strength + (1 - AUTO.strength) * smoothstep(this.autoT / AUTO.rampTime);
    const theta = (TWO_PI * this.autoT) / AUTO.orbitPeriod;
    const breathe = 0.5 + 0.5 * Math.sin((TWO_PI * this.autoT) / AUTO.breathePeriod);
    // an ellipse on the print's own extents, breathing from the inside out, so
    // a tall print's top and bottom get their turn as well as its middle
    const k = AUTO.orbitMin + (AUTO.orbitMax - AUTO.orbitMin) * breathe;
    const hw = (this.rect.z / 2) * this.aspectN.x; // half extents, short-side units
    const hh = (this.rect.w / 2) * this.aspectN.y;
    const px = 0.5 + (hw * k * Math.cos(theta)) / this.aspectN.x;
    const py = 0.5 + (hh * k * Math.sin(theta)) / this.aspectN.y;
    const tx = -hw * Math.sin(theta);
    const ty = hh * Math.cos(theta);
    const tl = Math.hypot(tx, ty) || 1;
    const speed = AUTO.speed * strength;
    const u = this.splatMat.uniforms;
    (u.u_point.value as THREE.Vector2).set(px, py);
    u.u_radius.value = AUTO.radius;
    (u.u_add.value as THREE.Vector3).set(0, 0, 0);
    (u.u_set.value as THREE.Vector3).set((tx / tl) * speed, (ty / tl) * speed, 0);
    u.u_blend.value = 1 - Math.exp(-dt * STIR.blendRate);
    u.u_clamp.value = 0;
    u.u_target.value = f.velocity.read.texture;
    this.draw(this.splatMat, f.velocity.write);
    f.velocity.swap();
    if (!accept) return;
    (u.u_add.value as THREE.Vector3).set(AUTO.dye * strength * dt, 0, 0);
    (u.u_set.value as THREE.Vector3).set(0, 0, 0);
    u.u_blend.value = 0;
    u.u_clamp.value = 1;
    u.u_target.value = f.dye.read.texture;
    this.draw(this.splatMat, f.dye.write);
    f.dye.swap();
    // and the same direct footprint a hand gets, along the current's path
    const travel = this.autoPrev
      ? Math.hypot((px - this.autoPrev.x) * this.aspectN.x, (py - this.autoPrev.y) * this.aspectN.y)
      : 0;
    if (travel > 0) this.brush(px, py, AUTO.exposeRadius, Math.min(STIR.exposeMax, travel * AUTO.exposeGain * strength));
    this.autoPrev = { x: px, y: py };
  }

  // ── brush mode (reduced motion / no half-float / software) ──────────────

  private stepBrush(delta: number) {
    // frames come on demand here, so a long gap must not read as a long hold
    const dt = Math.min(delta, 1 / 30);
    const bus = this.bus;
    const accept = this.phase === "developing";
    if (accept) {
      for (const [id, p] of bus.pointers) {
        if (p.ended) bus.pointers.delete(id); // after this, its last segment
        if (p.fresh) {
          p.fresh = false;
          p.px = p.x;
          p.py = p.y;
          p.dirty = false;
          continue;
        }
        if (!p.dirty) continue;
        const travel = Math.hypot((p.x - p.px) * this.aspectN.x, (p.y - p.py) * this.aspectN.y);
        p.px = p.x;
        p.py = p.y;
        p.dirty = false;
        const amount = Math.min(BRUSH.max, travel * BRUSH.gain) * (p.down ? STIR.pressMultiplier : 1);
        if (amount <= 0) continue;
        this.brush(p.x, p.y, BRUSH.radius, amount);
        this.coverageDirty = true;
      }
      // Space develops the whole print evenly — the keyboard path here too
      let even = bus.spacePresses * BRUSH.spacePress + (bus.spaceHeld ? BRUSH.spaceHold * dt : 0);
      bus.spacePresses = 0;
      if (even > 0) {
        even = Math.min(even, BRUSH.max);
        this.brush(0.5, 0.5, 1.4, even);
        this.coverageDirty = true;
      }
      // every stroke gets measured: now, or as soon as the pending read lands
      if (this.coverageDirty && !this.readPending) this.measureCoverage();
    } else {
      bus.spacePresses = 0;
      for (const [id, p] of bus.pointers) {
        if (p.ended) {
          bus.pointers.delete(id);
          continue;
        }
        p.px = p.x;
        p.py = p.y;
        p.dirty = false;
        p.fresh = false;
      }
    }
  }

  private brush(x: number, y: number, radius: number, amount: number) {
    const u = this.splatMat.uniforms;
    (u.u_point.value as THREE.Vector2).set(x, y);
    u.u_radius.value = radius;
    (u.u_add.value as THREE.Vector3).set(amount, 0, 0);
    (u.u_set.value as THREE.Vector3).set(0, 0, 0);
    u.u_blend.value = 0;
    u.u_clamp.value = 1;
    u.u_target.value = this.exposure.read.texture;
    this.draw(this.splatMat, this.exposure.write);
    this.exposure.swap();
  }

  /** Brush mode fixes without an ease: the print is simply fixed. */
  private fixNow() {
    this.exposureMat.uniforms.u_exposure.value = this.exposure.read.texture;
    this.exposureMat.uniforms.u_dye.value = this.placeholder;
    this.exposureMat.uniforms.u_accept.value = 0;
    this.exposureMat.uniforms.u_fix.value = 1;
    this.draw(this.exposureMat, this.exposure.write);
    this.exposure.swap();
    this.phase = "fixed";
    this.phaseT = 0;
    this.coverage = 1;
    this.publish(true);
    this.wakeFn?.();
  }

  // ── coverage (GPU downsample + one small async readback) ───────────────

  private measureCoverage() {
    if (this.readPending || !this.printTex) return;
    this.coverageDirty = false;
    this.coverageMat.uniforms.u_exposure.value = this.exposure.read.texture;
    this.draw(this.coverageMat, this.coverageRT);
    this.gl.setRenderTarget(null);
    this.readPending = true;
    const gen = this.generation;
    const n = DEVELOP.coverageSize;
    this.gl
      .readRenderTargetPixelsAsync(this.coverageRT, 0, 0, n, n, this.coverageBuf)
      .then(() => {
        this.readPending = false;
        if (this.disposed) return;
        // a read issued for a previous print (or before a context restore) says
        // nothing about this one — but a stroke that landed on the new print
        // while it was in flight still has to be measured
        if (gen === this.generation) {
          let sum = 0;
          let w = 0;
          const b = this.coverageBuf;
          for (let i = 0; i < b.length; i += 4) {
            const weight = b[i + 1] / 255;
            sum += (b[i] / 255) * weight;
            w += weight;
          }
          this.onCoverage(w > 0 ? sum / w : 0);
        }
        if (this.coverageDirty && this.phase === "developing") this.measureCoverage();
      })
      .catch(() => {
        this.readPending = false;
      });
  }

  private onCoverage(value: number) {
    if (this.phase !== "developing") return;
    this.coverage = value;
    // brush mode renders on demand: the HUD would otherwise wait for the next input
    this.publish(true);
    if (value >= DEVELOP.fixThreshold) {
      if (this._mode === "fluid") {
        this.phase = "fixing";
        this.phaseT = 0;
        this.fixS = 0;
        this.autoOn = false;
        this.publish(true);
      } else {
        this.fixNow();
      }
    }
  }

  // ── output ──────────────────────────────────────────────────────────────

  /** The print in the tray, developed as it stands, into the hold (tone, paper). */
  private bake() {
    const u = this.bakeMat.uniforms;
    u.u_print.value = this.printTex ?? this.placeholder;
    u.u_exposure.value = this.exposure.read.texture;
    u.u_seed.value = this.compositeMat.uniforms.u_seed.value;
    this.draw(this.bakeMat, this.hold);
  }

  private composite() {
    const u = this.compositeMat.uniforms;
    u.u_exposure.value = this.exposure.read.texture;
    u.u_velocity.value = this.fluid?.velocity.read.texture ?? this.placeholder;
    u.u_dye.value = this.fluid?.dye.read.texture ?? this.placeholder;
    this.draw(this.compositeMat, null);
  }

  private publish(force: boolean) {
    this.hudT += force ? UI.hudInterval : 0;
    if (!force) {
      this.hudT += SIM.dt;
      if (this.hudT < UI.hudInterval) return;
    }
    this.hudT = 0;
    this.bus.publish({
      index: this.index,
      count: N_PRINTS,
      coverage: Math.round(this.coverage * 100) / 100,
      phase: this.phase,
      started: this.started,
    });
  }

  // ── GPU helpers ─────────────────────────────────────────────────────────

  private draw(material: THREE.ShaderMaterial, target: RT | null) {
    this.mesh.material = material;
    this.gl.setRenderTarget(target);
    const w = this.warm;
    if (w) {
      // the program key follows the target set above (output colour space)
      if (w.linking) return void this.gl.compile(this.scene, this.camera);
      const key = `${material.uuid}:${target ? `${target.texture.format}/${target.texture.type}` : "screen"}`;
      const isNew = !w.seen.has(key);
      if ((isNew && w.fresh) || (!target && w.held)) {
        w.held = true;
        return;
      }
      if (isNew) {
        w.fresh = true;
        w.seen.add(key);
      }
    }
    this.gl.render(this.scene, this.camera);
  }

  /** target = source × scale + add (clamped to 1 when asked). */
  private blit(source: THREE.Texture, target: RT, scale: number, add: number, clamp: boolean) {
    const u = this.scaleMat.uniforms;
    u.u_source.value = source;
    u.u_scale.value = scale;
    u.u_add.value = add;
    u.u_clamp.value = clamp ? 1 : 0;
    this.draw(this.scaleMat, target);
  }

  /** target = source resampled so that the print rect `from` lands on `to`. */
  private remap(source: THREE.Texture, from: THREE.Vector4, to: THREE.Vector4, target: RT) {
    const u = this.remapMat.uniforms;
    u.u_source.value = source;
    (u.u_from.value as THREE.Vector4).copy(from);
    (u.u_to.value as THREE.Vector4).copy(to);
    this.draw(this.remapMat, target);
  }

  private clear(...targets: RT[]) {
    this.gl.setClearColor(0x000000, 0);
    for (const t of targets) {
      this.gl.setRenderTarget(t);
      this.gl.clear(true, false, false);
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.bus.clear();
    this.disposeFluid();
    this.exposure.dispose();
    this.hold.dispose();
    this.coverageRT.dispose();
    for (const m of [
      this.advectVel,
      this.advectDye,
      this.curlMat,
      this.vorticityMat,
      this.splatMat,
      this.agitateMat,
      this.divergenceMat,
      this.pressureMat,
      this.gradientMat,
      this.scaleMat,
      this.remapMat,
      this.exposureMat,
      this.coverageMat,
      this.bakeMat,
      this.compositeMat,
    ]) {
      m.dispose();
    }
    this.geometry.dispose();
    for (const t of this.textures.values()) disposeTexture(t);
    this.textures.clear();
    this.placeholder.dispose();
    this.gl.setRenderTarget(null);
    this.gl.autoClear = this.prevAutoClear;
  }
}
