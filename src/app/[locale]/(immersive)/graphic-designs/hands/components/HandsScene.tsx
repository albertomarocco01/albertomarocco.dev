import { useEffect, useRef, useState, type RefObject } from "react";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import * as THREE from "three";
import { hasWebGL2 } from "@/lib/webgl-caps";
import { useTabVisible } from "@/lib/use-tab-visible";
import { CAMERA_FOV_DEG, CAMERA_Z, DPR_RANGE, FIST_CURL } from "../hands.config";
import { HandTracker, type HandState, type WorldSample } from "../engine/hand";
import { LM, type HandsInput } from "../engine/input";
import { World, type WorldEvent } from "../engine/world";
import { createCardMaterial } from "../engine/cardMaterial";
import type { HandsCopy } from "../copy";

/**
 * The stage: one R3F canvas, the world of cards inside it, the reticles
 * outside it (DOM, positioned each frame). WebGL detection up front, a
 * message on context loss, rendering only while the tab is visible.
 */

export interface ReticleHandles {
  els: (HTMLDivElement | null)[];
}

interface SceneProps {
  copy: HandsCopy;
  input: HandsInput;
  reticles: RefObject<ReticleHandles>;
  worldRef: RefObject<World | null>;
  reducedMotion: boolean;
  onEvent: (e: WorldEvent) => void;
}

/**
 * Frames to wait after the stage first commits before probing and mounting.
 * Creating a context is a synchronous round trip to the GPU process, and on a
 * browser with no shader cache that process is busy painting the page's first
 * frames: probed during render, the probe waited out the background's first
 * paint (~95 ms on an M5) and the canvas's own context then the gate's
 * (~55 ms). After the wait the two run back to back: the probe meets what is
 * left of the gate's paint (~55 ms), the canvas none.
 * shortcut: a frame count, not a signal — 10 frames cleared the gate's paint
 * too on the M5 but held the prints back ~170 ms on every visit; 4 is the
 * compromise, revisit if a slower GPU shows the probe above ~100 ms.
 */
const MOUNT_AFTER_FRAMES = 4;

export function HandsScene({ copy, input, reticles, worldRef, reducedMotion, onEvent }: SceneProps) {
  // three 0.185 is WebGL2-only: the shared probe (released right away) decides
  // between the canvas and the message, after the wait above; null until then.
  const [webgl, setWebgl] = useState<boolean | null>(null);
  useEffect(() => {
    let frames = 0;
    let id = 0;
    const tick = () => {
      if (++frames < MOUNT_AFTER_FRAMES) id = requestAnimationFrame(tick);
      else setWebgl(hasWebGL2());
    };
    id = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(id);
  }, []);
  const [contextLost, setContextLost] = useState(false);
  const [renderer, setRenderer] = useState<THREE.WebGLRenderer | null>(null);
  const visible = useTabVisible();

  // Context loss on the canvas: without preventDefault the browser drops the
  // context for good; with it the GPU can restore, and we say so meanwhile.
  // An effect (not onCreated) so the listeners leave with the component.
  useEffect(() => {
    if (!renderer) return;
    const canvas = renderer.domElement;
    const onLost = (e: Event) => {
      e.preventDefault();
      setContextLost(true);
    };
    const onRestored = () => setContextLost(false);
    canvas.addEventListener("webglcontextlost", onLost, false);
    canvas.addEventListener("webglcontextrestored", onRestored, false);
    return () => {
      canvas.removeEventListener("webglcontextlost", onLost, false);
      canvas.removeEventListener("webglcontextrestored", onRestored, false);
    };
  }, [renderer]);

  if (webgl === null) return null;
  if (!webgl) {
    return <div className="hands-fallback" role="alert">{copy.noWebgl}</div>;
  }

  return (
    <>
      <Canvas
        className="hands-canvas"
        dpr={DPR_RANGE}
        frameloop={visible && !contextLost ? "always" : "never"}
        gl={{ antialias: true, alpha: true, powerPreference: "high-performance" }}
        camera={{ fov: CAMERA_FOV_DEG, near: 0.1, far: 100, position: [0, 0, CAMERA_Z] }}
        onCreated={({ gl }) => {
          gl.setClearColor(0x000000, 0); // the stage paints the ground
          gl.toneMapping = THREE.NoToneMapping;
          setRenderer(gl);
        }}
      >
        <Field
          input={input}
          reticles={reticles}
          worldRef={worldRef}
          reducedMotion={reducedMotion}
          onEvent={onEvent}
        />
      </Canvas>
      {contextLost && <div className="hands-fallback" role="alert">{copy.contextLost}</div>}
    </>
  );
}

/* ---- the frame loop ------------------------------------------------------ */

function exposeForTests(world: World, input: HandsInput): void {
  const g = window as unknown as { __handsWorld?: World; __handsInput?: HandsInput };
  g.__handsWorld = world;
  g.__handsInput = input;
}

const NOMINAL_HAND = 0.11; // explicit hands: nominal size, fraction of the viewport height
const ORIGIN: [number, number, number] = [0, 0, 0];

function landmarkSample(pts: Float32Array, vw: number, vh: number, t: number, out: WorldSample): WorldSample {
  const X = (i: number) => (pts[i * 2] - 0.5) * vw;
  const Y = (i: number) => (0.5 - pts[i * 2 + 1]) * vh;
  const d = (a: number, b: number) => Math.hypot(X(a) - X(b), Y(a) - Y(b));
  out.explicit = false;
  out.tipX = X(LM.INDEX_TIP);
  out.tipY = Y(LM.INDEX_TIP);
  out.holdX = (X(LM.INDEX_TIP) + X(LM.THUMB_TIP)) / 2;
  out.holdY = (Y(LM.INDEX_TIP) + Y(LM.THUMB_TIP)) / 2;
  out.palmX = (X(LM.WRIST) + X(LM.INDEX_MCP) + X(LM.MIDDLE_MCP) + X(LM.RING_MCP) + X(LM.PINKY_MCP)) / 5;
  out.palmY = (Y(LM.WRIST) + Y(LM.INDEX_MCP) + Y(LM.MIDDLE_MCP) + Y(LM.RING_MCP) + Y(LM.PINKY_MCP)) / 5;
  out.size = d(LM.WRIST, LM.MIDDLE_MCP);
  out.pinchDist = d(LM.THUMB_TIP, LM.INDEX_TIP);
  out.pinch = false;
  // Four fingers extended: each tip farther from the wrist than its PIP joint.
  // Four fingers curled — the fist — is the mirror: each tip nearer the wrist
  // than its PIP. The gap between the two ratios keeps them exclusive.
  const wi = d(LM.INDEX_TIP, LM.WRIST), pi = d(LM.INDEX_PIP, LM.WRIST);
  const wm = d(LM.MIDDLE_TIP, LM.WRIST), pm = d(LM.MIDDLE_PIP, LM.WRIST);
  const wr = d(LM.RING_TIP, LM.WRIST), pr = d(LM.RING_PIP, LM.WRIST);
  const wp = d(LM.PINKY_TIP, LM.WRIST), pp = d(LM.PINKY_PIP, LM.WRIST);
  out.fingersOpen = wi > pi * 1.08 && wm > pm * 1.08 && wr > pr * 1.08 && wp > pp * 1.08;
  out.fingersClosed = wi < pi * FIST_CURL && wm < pm * FIST_CURL && wr < pr * FIST_CURL && wp < pp * FIST_CURL;
  out.t = t;
  return out;
}

function explicitSample(u: number, v: number, pinch: boolean, vw: number, vh: number, t: number, out: WorldSample): WorldSample {
  const x = (u - 0.5) * vw;
  const y = (0.5 - v) * vh;
  out.explicit = true;
  out.tipX = out.holdX = out.palmX = x;
  out.tipY = out.holdY = out.palmY = y;
  out.size = NOMINAL_HAND * vh;
  out.pinchDist = pinch ? 0 : Infinity;
  out.pinch = pinch;
  out.fingersOpen = false;
  out.fingersClosed = false;
  out.t = t;
  return out;
}

/** DOM writes for a reticle, kept out of the component (imperative, per frame). */
function placeReticle(
  el: HTMLDivElement,
  h: HandState,
  rs: { on: boolean; pinch: boolean; fist: boolean },
  vw: number,
  vh: number,
  width: number,
  height: number,
): void {
  if (h.present) {
    const px = (h.tipX / vw + 0.5) * width;
    const py = (0.5 - h.tipY / vh) * height;
    el.style.transform = `translate3d(${px.toFixed(1)}px, ${py.toFixed(1)}px, 0)`;
  }
  if (rs.on !== h.present) {
    rs.on = h.present;
    el.classList.toggle("is-on", h.present);
  }
  if (rs.pinch !== h.pinching) {
    rs.pinch = h.pinching;
    el.classList.toggle("is-pinch", h.pinching);
  }
  if (rs.fist !== h.fist) {
    rs.fist = h.fist;
    el.classList.toggle("is-fist", h.fist);
  }
}

interface Rig {
  trackers: [HandTracker, HandTracker];
  states: [HandState, HandState];
}

function makeRig(): Rig {
  const trackers: [HandTracker, HandTracker] = [new HandTracker(), new HandTracker()];
  return { trackers, states: [trackers[0].state, trackers[1].state] };
}

function blankSample(): WorldSample {
  return {
    explicit: true, tipX: 0, tipY: 0, holdX: 0, holdY: 0, palmX: 0, palmY: 0,
    size: 1, pinchDist: Infinity, pinch: false, fingersOpen: false, fingersClosed: false, t: 0,
  };
}

interface FieldProps {
  input: HandsInput;
  reticles: RefObject<ReticleHandles>;
  worldRef: RefObject<World | null>;
  reducedMotion: boolean;
  onEvent: (e: WorldEvent) => void;
}

function Field({ input, reticles, worldRef, reducedMotion, onEvent }: FieldProps) {
  const scene = useThree((s) => s.scene);
  const gl = useThree((s) => s.gl);
  const get = useThree((s) => s.get);
  const world = useRef<World | null>(null);
  // One tracker per slot; update() mutates and returns each tracker's own
  // state object, so the array the world reads is built once, with them
  // (lazily, on the first frame — a ref is not read during render).
  const rigRef = useRef<Rig | null>(null);
  const samples = useRef([blankSample(), blankSample()]);
  /** canvas size in px and the world viewport at z = 0 — refreshed on resize only */
  const layout = useRef({ w: 0, h: 0, vw: 1, vh: 1 });
  const reticleState = useRef([
    { on: false, pinch: false, fist: false },
    { on: false, pinch: false, fist: false },
  ]);
  const onEventRef = useRef(onEvent);
  useEffect(() => {
    onEventRef.current = onEvent;
  }, [onEvent]);

  useEffect(() => {
    const w = new World(Math.min(4, gl.capabilities.getMaxAnisotropy()));
    w.onEvent = (e) => onEventRef.current(e);
    // Each print goes to the GPU as it lands, one per load callback, rather
    // than all fourteen in the first frame that draws them (~31 ms at once).
    w.onTexture = (t) => gl.initTexture(t);
    world.current = w;
    worldRef.current = w;
    scene.add(w.root);
    // Size the world before any card can spawn: the textures may resolve
    // before the first frame (hidden tab, memory-cached images) and spawn
    // positions are only chosen once.
    const { size, camera, viewport } = get();
    const v = viewport.getCurrentViewport(camera, ORIGIN);
    w.resize(v.width, v.height, size.height);
    layout.current = { w: size.width, h: size.height, vw: v.width, vh: v.height };
    // Cold start: the first frame with a print used to link the card program
    // on the spot (50–90 ms on an M5 with no shader cache). A stand-in card,
    // never drawn, has it compiled off the thread (KHR_parallel_shader_compile)
    // while the prints download; they stay hidden until it is linked — they
    // fade in from nothing anyway. Its material keeps the program alive for
    // the cards. Past 6 s a driver that never says "ready" gets the old way.
    const stand = new THREE.Mesh(
      new THREE.PlaneGeometry(),
      createCardMaterial(new THREE.Texture(), 0, 0, 0.5, 0.5),
    );
    let warming = true;
    const reveal = () => {
      if (!warming) return;
      warming = false;
      w.root.visible = true;
    };
    const fallback = setTimeout(reveal, 6000);
    w.root.visible = false;
    void gl.compileAsync(stand, camera, scene).then(reveal);
    w.load();
    // Development only: let a test script read the world and drive the bus.
    if (process.env.NODE_ENV === "development") exposeForTests(w, input);
    return () => {
      warming = false;
      clearTimeout(fallback);
      stand.geometry.dispose();
      stand.material.uniforms.u_map.value.dispose();
      stand.material.dispose();
      scene.remove(w.root);
      w.dispose();
      world.current = null;
      worldRef.current = null;
    };
  }, [scene, gl, get, worldRef, input]);

  useEffect(() => {
    if (world.current) world.current.reducedMotion = reducedMotion;
  }, [reducedMotion]);

  useFrame((state, delta) => {
    const w = world.current;
    if (!w) return;
    const { size, camera, viewport } = state;
    const L = layout.current;
    if (size.width !== L.w || size.height !== L.h) {
      // getCurrentViewport allocates: only on a resize, never per frame.
      const v = viewport.getCurrentViewport(camera, ORIGIN);
      L.w = size.width;
      L.h = size.height;
      L.vw = v.width;
      L.vh = v.height;
      w.resize(v.width, v.height, size.height);
    }
    const vw = L.vw;
    const vh = L.vh;
    const now = performance.now();
    const dt = Math.min(delta, 0.1);

    // Sources → world samples → tracked hands. In focus mode the open-palm
    // sweep is the close gesture (lower threshold, no cooldown).
    const focus = w.isOpen();
    const rig = (rigRef.current ??= makeRig());
    const hands = rig.states;
    for (let i = 0; i < 2; i++) {
      const s = input.slots[i];
      let sample: WorldSample | null = null;
      if (s?.kind === "landmarks") sample = landmarkSample(s.pts, vw, vh, s.t, samples.current[i]);
      else if (s?.kind === "explicit") sample = explicitSample(s.u, s.v, s.pinch, vw, vh, s.t, samples.current[i]);
      rig.trackers[i].focus = focus;
      rig.trackers[i].update(sample, now, dt);
    }

    // The bus queues go to the world as written (viewport-normalised; it
    // converts) and are emptied in place afterwards — nothing per frame.
    w.showFocus = input.lastDevice === "keyboard";
    w.hoverEnabled = input.lastDevice !== "touch";
    w.update(now, dt, hands, input.pushes, input.taps, input.flicks, input.commands, input.kbdMove);
    input.consume();

    // Reticles: DOM rings at the index tips, contracting while pinching,
    // filled while the hand is a fist.
    const els = reticles.current?.els;
    if (els) {
      for (let i = 0; i < 2; i++) {
        const el = els[i];
        if (!el) continue;
        placeReticle(el, hands[i], reticleState.current[i], vw, vh, size.width, size.height);
      }
    }
  });

  return null;
}
