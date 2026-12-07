import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useFrame, useThree } from "@react-three/fiber";
import { MeshReflectorMaterial, useFBO } from "@react-three/drei";
import * as THREE from "three";
import {
  LED,
  LOOP,
  REFLECTOR,
  ROOM,
  SOFTWARE,
  TOUR,
  WALL,
  WALL_CENTRE_Y,
  type Tier,
} from "../wall.config";
import { CameraRig } from "./CameraRig";
import { LoopSource } from "./loop-source";
import { LedWallMaterial } from "./wall-material";
import { backLightIntensity, initBackLight, initRoomLight } from "./room-light";
import { WallBack } from "./wall-back";
import type { WallBus } from "./wall-bus";

/**
 * The room: an endless ground, a riser, the wall — and its back. One unit is
 * one metre, so every number here is the number a client would be quoted.
 *
 * Order of work in a frame:
 *   −2  the camera rig applies the chrome's commands (a view, a station, the
 *       tour closing), the flight, the walk, the drift; a landing is `settle`d
 *   −1  drei's controls move the camera; a palette chosen in the chrome lands
 *       in the loop source, the loop is advanced and drawn into its render
 *       target (throttled to 30 Hz); a switch's front moves, the wall's
 *       material and the two lights follow; the tour's staging (a pulse of the
 *       lamps, the service light) is applied
 *    0  drei's reflector re-renders the room from under the floor
 *    1  the composer renders the room and adds the bloom
 */
/** 2:1, matching the wall. No depth: the source is one triangle. */
const TARGET = { depthBuffer: false, stencilBuffer: false };
/**
 * Ease the service light toward what the station wants: damped on the running
 * path, set outright on the still ones, where this is the only frame. A
 * module-scope helper because the light is state-held and the React compiler
 * rules forbid writing its fields from inside the component.
 */
function driveBackLight(light: THREE.Light, want: number, still: boolean, dt: number): void {
  light.intensity = still ? want : THREE.MathUtils.damp(light.intensity, want, TOUR.backLight.lambda, dt);
}
/** `isReady()` (the non-blocking COMPLETION_STATUS query) is in three but not in its types. */
type Program = THREE.WebGLProgram & { isReady(): boolean };
/**
 * Cold start. The first real frame used to link every program in the pipeline
 * — the room's, the loop's, the reflector's blur, the composer's passes — and
 * build each one's GPU pipeline, all at once: on a visit with no shader cache
 * that held the page for ~0.9 s on an M5. Two stages, the stage black meanwhile:
 *  1. every render only compiles — `compile()` hands the shaders over against
 *     the target set at that moment, so the variants are the ones the real
 *     frame asks for — until all are linked (KHR_parallel_shader_compile does
 *     it off the main thread);
 *  2. real frames, but one new pipeline (a program × a target type) a frame:
 *     its first draw costs 10–30 ms (ANGLE resolves the program and builds
 *     the pipeline). Later draws of the frame are held back, the screen's
 *     included, so nothing shows until a frame has drawn the room whole.
 * `step()` runs at the top of a frame: true once the last frame was whole.
 * Module scope for the same reason as `driveBackLight`: the renderer comes
 * from a hook.
 */
function warmUp(gl: THREE.WebGLRenderer) {
  const render = gl.render;
  const draw = gl.renderBufferDirect;
  gl.render = (scene, camera) => void gl.compile(scene, camera);
  let linking = true;
  let programs = -1;
  const seen = new Set<string>();
  let fresh = false; // this frame has drawn its one new pipeline
  let held = true; // and held a draw back
  // A driver that never reports its programs linked must not leave the stage
  // black: past this the room renders the old way, blocking first frame and all.
  const deadline = performance.now() + 6000;
  return {
    step(): boolean {
      if (performance.now() > deadline) return true;
      if (linking) {
        const list = (gl.info.programs ?? []) as Program[];
        // ready once none are new since the last frame and all are linked
        if (list.length === programs && list.every((p) => p.isReady())) {
          linking = false;
          gl.render = render;
          gl.renderBufferDirect = (camera, scene, geometry, material, object, group) => {
            const target = gl.getRenderTarget();
            const { currentProgram } = gl.properties.get(material) as { currentProgram?: THREE.WebGLProgram };
            const key = `${currentProgram?.id}:${target ? target.texture.type : "screen"}`;
            const isNew = !seen.has(key);
            if ((isNew && fresh) || (!target && held)) {
              held = true;
              return;
            }
            if (isNew) {
              fresh = true;
              seen.add(key);
            }
            draw(camera, scene, geometry, material, object, group);
          };
        }
        programs = list.length;
        return false;
      }
      if (!held) return true;
      fresh = held = false;
      return false;
    },
    stop(): void {
      gl.render = render;
      gl.renderBufferDirect = draw;
    },
  };
}
export function WallScene({
  reduced,
  software,
  tier,
  bus,
}: {
  reduced: boolean;
  software: boolean;
  /** picked once at mount: the mirror's size, the bloom's depth, the service light's kind */
  tier: Tier;
  bus: WallBus;
}) {
  // both paths mean the same thing to the scene: no clock, no crossfade, and a
  // room that repaints only when the visitor moves it
  const still = reduced || software;
  const gl = useThree((state) => state.gl);
  const invalidate = useThree((state) => state.invalidate);

  // two targets: the loop draws into one, and at a switch the other holds the
  // frame that was on the wall while the front crosses it (see loop-source.ts)
  const fbo = useFBO(LOOP.fboWidth, LOOP.fboHeight, TARGET);
  const held = useFBO(LOOP.fboWidth, LOOP.fboHeight, TARGET);
  const [loop] = useState(() => new LoopSource([fbo, held], bus.loop()));
  /** the last palette command applied — the constructor took the current one */
  const seenLoop = useRef(bus.loopSeq());
  const [material] = useState(() => new LedWallMaterial(loop.texture, loop.snapshot));
  const [light] = useState(() => initRoomLight());
  const [backLight] = useState(() => initBackLight(tier.backLight));
  /** the service light's usual intensity — the tour's "behind" station doubles it */
  const backBase = backLightIntensity(tier.backLight);
  const [back] = useState(() => new WallBack());
  /** seconds into the pitch station's pulse of the lamps; −1 when none runs */
  const pulseAt = useRef(-1);
  /** the cold start, until the room has drawn whole once (see `warmUp`) */
  const warm = useRef<ReturnType<typeof warmUp> | null>(null);

  // A layout effect, so the patch is in before the first frame can render.
  useLayoutEffect(() => {
    const w = warmUp(gl);
    warm.current = w;
    return () => {
      warm.current = null;
      w.stop();
    };
  }, [gl]);

  useEffect(
    () => () => {
      loop.dispose();
      material.dispose();
      back.dispose();
    },
    [loop, material, back],
  );

  // One wake channel. Any input stamps the bus; on the still paths (reduced
  // motion, a CPU rasteriser) the frameloop is `demand`, so the stamp also has
  // to buy the frame in which the camera actually moves — otherwise a preset
  // change flips the HUD while the canvas keeps showing the old view.
  useEffect(() => {
    bus.registerWake(invalidate);
    return () => bus.registerWake(null);
  }, [bus, invalidate]);

  // A restored context comes back with an empty render target: three re-creates
  // the GPU objects but not their contents, and on a throttled or frozen loop
  // nothing would ever repaint the wall. Ask for one paint, and a frame to do
  // it in.
  useEffect(() => {
    const canvas = gl.domElement;
    const onRestore = () => {
      loop.markDirty();
      invalidate();
    };
    canvas.addEventListener("webglcontextrestored", onRestore);
    return () => canvas.removeEventListener("webglcontextrestored", onRestore);
  }, [gl, loop, invalidate]);

  // The pitch station: once the camera has landed at 0.9 m, the lamps
  // dissolve into a flat surface and resolve again — one beat, to show what
  // the pitch is. "Landed" is the rig's own `settle`, the same signal the card
  // waits for: a timer of `flightSeconds` fired early whenever frames ran long
  // (the flight advances by a clamped dt, so on a slow CPU it takes longer
  // than its nominal length) and the lamps dissolved with the camera still
  // in the air. Not on the still paths: those get no continuous motion.
  useEffect(() => {
    if (still) return;
    return bus.addSettle((station) => {
      if (station === TOUR.pulseStation) pulseAt.current = 0;
    });
  }, [bus, still]);

  useFrame((state, delta) => {
    const dt = Math.min(delta, 0.1);
    if (warm.current) {
      if (warm.current.step()) {
        warm.current.stop();
        warm.current = null;
      } else {
        invalidate(); // the still paths run on demand: keep frames coming until the room is whole
        loop.markDirty(); // a warming frame may not have painted the loop; the whole one must
      }
    }
    // a palette chosen in the chrome lands here, in the frame it was asked for
    if (bus.loopSeq() !== seenLoop.current) {
      seenLoop.current = bus.loopSeq();
      loop.setVariant(bus.loop(), still, bus.loopSweep());
    }
    loop.update(state.gl, dt, still);
    material.setLoop(loop.texture, loop.snapshot, loop.wipe, loop.wipeDirection);
    const hot = loop.hot;
    light.color.copy(hot);
    backLight.color.copy(hot);

    const tour = bus.tour();
    // leaving the pitch station — a step, a view, a close — puts the lamps back
    if (pulseAt.current >= 0 && tour !== TOUR.pulseStation) {
      pulseAt.current = -1;
      material.setContrast(LED.contrast);
    }
    if (pulseAt.current >= 0) {
      pulseAt.current += dt;
      const t = pulseAt.current / TOUR.pulse.seconds;
      if (t >= 1) {
        pulseAt.current = -1;
        material.setContrast(LED.contrast);
      } else {
        material.setContrast(LED.contrast + (TOUR.pulse.contrastLow - LED.contrast) * Math.sin(Math.PI * t));
      }
    }

    // the "behind" station lifts the service light
    const boost = tour === TOUR.backLightStation ? TOUR.backLight.boost : 1;
    driveBackLight(backLight, backBase * boost, still, dt);
  }, -1);

  return (
    <>
      <color attach="background" args={["#000000"]} />
      {/* the world ends in black, not at an edge: linear fog on every standard
          material. The wall's own shaders are not opted in, so the face stays
          bright at any distance while the ground under it fades away. */}
      <fog attach="fog" args={["#000000", ROOM.fog.near, ROOM.fog.far]} />

      {/* a flat bounce, so the floor has something for the reflection to sit in */}
      <ambientLight intensity={ROOM.ambient} />

      {/*
        The wall as what it physically is: a 6 × 3 m area light. It is the main
        source in the room, it carries the loop's colour, and it is what puts a
        pool of light on the floor. Rotated a half turn because a RectAreaLight
        shines along its local −Z.
      */}
      {ROOM.wallLight.enabled && (
        <primitive
          object={light}
          position={[0, WALL_CENTRE_Y, ROOM.wallLight.offset]}
          rotation={[0, Math.PI, 0]}
        />
      )}
      {/* the service light: behind the wall, shining at its back — an area light
          of the same size on the desktop tier, a point light on the mobile one */}
      {ROOM.wallLight.enabled && (
        <primitive
          object={backLight}
          position={[0, WALL_CENTRE_Y, -WALL.bodyDepth - ROOM.backLight.distance]}
          rotation={[0, Math.PI, 0]}
        />
      )}

      {/* the floor — the glow it carries is the whole point of the room */}
      <mesh rotation={[-Math.PI / 2, 0, 0]}>
        <planeGeometry args={[ROOM.floorSize, ROOM.floorSize]} />
        <MeshReflectorMaterial
          resolution={software ? SOFTWARE.reflectorResolution : tier.reflector.resolution}
          blur={software ? SOFTWARE.reflectorBlur : tier.reflector.blur}
          mixBlur={REFLECTOR.mixBlur}
          mixStrength={REFLECTOR.mixStrength}
          mirror={REFLECTOR.mirror}
          mixContrast={REFLECTOR.mixContrast}
          color={ROOM.floorColor}
          roughness={REFLECTOR.roughness}
          metalness={REFLECTOR.metalness}
        />
      </mesh>

      {/* the riser the wall stands on */}
      <mesh position={[0, WALL.riserHeight / 2, -WALL.bodyDepth / 2]}>
        <boxGeometry
          args={[WALL.width + 2 * WALL.riserOverhang, WALL.riserHeight, WALL.riserDepth]}
        />
        <meshStandardMaterial color={ROOM.riserColor} roughness={0.95} metalness={0} />
      </mesh>

      {/* the 72 cabinets behind the face, their cabling, the support, the processor */}
      <primitive object={back.group} />

      {/* the LED surface */}
      <mesh position={[0, WALL_CENTRE_Y, WALL.faceOffset]}>
        <planeGeometry args={[WALL.width, WALL.height]} />
        <primitive object={material} attach="material" />
      </mesh>

      <CameraRig reduced={still} bus={bus} />
    </>
  );
}
