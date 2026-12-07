import React, { Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { SCENE_CONFIG } from '../config/scene.config.js';
import { VortexCamera } from './VortexCamera.jsx';
import { VortexLighting } from './VortexLighting.jsx';
import { VortexLayout } from './VortexLayout.jsx';
import { GalleryScene } from './GalleryScene.jsx';
import { CARD_MATERIAL } from './VortexCard.jsx';
import { EffectComposer, Bloom, Vignette } from '@react-three/postprocessing';
import { useReducedMotion } from '../utils/reducedMotion.js';
import { useRingStage } from '../utils/useOuterRings.js';
import { hasWebGL2 } from '@/lib/webgl-caps';

/**
 * Cold start. With no shader cache the first frames linked the composer's four
 * programs (~220 ms on an M5: three asks for the link status at once, which
 * waits for it), then the cards' two (~115 ms) in the frame the first ring
 * came in. Two stages, while the canvas is still black (no card has its
 * texture yet):
 *  1. every render only compiles, against the target set at that moment, so
 *     the variants are the ones the real frame asks for — until all are
 *     linked (KHR_parallel_shader_compile links them off the main thread);
 *  2. real frames, but one new pipeline (a program × a target type) a frame:
 *     ANGLE resolves a program and builds its GPU pipeline on its first draw.
 *     Later draws of the frame are held back, the screen's included.
 * The cards' programs are in from the start through a stand-in card (WarmUp).
 * `step()` runs at the top of a frame: true once the last frame was whole.
 * Same scheme as the Parete's (wall/components/WallScene.tsx).
 */
function warmUp(gl) {
  const render = gl.render;
  const draw = gl.renderBufferDirect;
  gl.render = (scene, camera) => void gl.compile(scene, camera);
  let linking = true;
  let programs = -1;
  const seen = new Set();
  let fresh = false; // this frame has drawn its one new pipeline
  let held = true; // and held a draw back
  // A driver that never reports its programs linked must not leave the canvas
  // black: past this the scene renders the old way, long first frames and all.
  const deadline = performance.now() + 6000;
  return {
    step() {
      if (performance.now() > deadline) return true;
      if (linking) {
        const list = gl.info.programs ?? [];
        // ready once none are new since the last frame and all are linked
        if (list.length === programs && list.every((p) => p.isReady())) {
          linking = false;
          gl.render = render;
          gl.renderBufferDirect = (camera, scene, geometry, material, object, group) => {
            const target = gl.getRenderTarget();
            const key = `${gl.properties.get(material).currentProgram?.id}:${target ? target.texture.type : 'screen'}`;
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
    stop() {
      gl.render = render;
      gl.renderBufferDirect = draw;
    },
  };
}

/**
 * Drives `warmUp`, and holds a card material the cards' textures can't
 * suspend: a zero-scale stand-in, drawn (no pixels) during the warm-up so its
 * pipelines get built, hidden after. It stays mounted so the programs it holds
 * are still there when the first card arrives.
 */
function WarmUp() {
  const gl = useThree((state) => state.gl);
  const warm = useRef(null);
  const proxyRef = useRef(null);
  const [map] = useState(() => {
    const t = new THREE.DataTexture(new Uint8Array(4), 1, 1);
    t.colorSpace = THREE.SRGBColorSpace;
    t.needsUpdate = true;
    return t;
  });
  useEffect(() => () => map.dispose(), [map]);

  // A layout effect, so the patch is in before the first frame can render.
  useLayoutEffect(() => {
    const w = warmUp(gl);
    warm.current = w;
    return () => {
      warm.current = null;
      w.stop();
    };
  }, [gl]);

  useFrame(() => {
    if (!warm.current?.step()) return;
    warm.current.stop();
    warm.current = null;
    proxyRef.current.visible = false;
  }, -1);

  return (
    <mesh ref={proxyRef} scale={0} frustumCulled={false}>
      <planeGeometry />
      <meshStandardMaterial map={map} {...CARD_MATERIAL} />
    </mesh>
  );
}

export function VortexScene({
  copy,
  phase,
  selectedCardId,
  onCardSelect,
  onCarouselImageClick,
  onSelectionComplete,
  onReturnComplete,
  galleryBackground,
  galleryCaption,
  galleryImages,
  carouselImages,
  setCarouselImages,
}) {
  const { postProcessing } = SCENE_CONFIG;
  const reduceMotion = useReducedMotion();
  const [contextLost, setContextLost] = useState(false);
  // Read here, in the DOM root, and handed down (see utils/useOuterRings.js).
  const ringStage = useRingStage(SCENE_CONFIG.rings.layers.length);

  // three r186 is WebGL2-only: the old probe accepted WebGL1 and let such a
  // browser fall through to the route's generic error page instead of this
  // message. The shared probe releases its context right away (audit B20).
  const webglSupported = useMemo(() => hasWebGL2(), []);

  if (!webglSupported) {
    return (
      <div className="vortex-fallback" role="alert">
        {copy.noWebgl}
      </div>
    );
  }

  return (
    <>
    <Canvas
      // Match the site canvas (Field.tsx). Uncapped, r3f defaults to [1, 2],
      // so a 2x display rendered 4x the pixels of the heaviest scene here.
      dpr={[1, 1.5]}
      gl={{
        antialias: SCENE_CONFIG.renderer.antialias,
        toneMapping: THREE[SCENE_CONFIG.renderer.toneMapping],
        toneMappingExposure: SCENE_CONFIG.renderer.toneMappingExposure,
      }}
      camera={{
        fov: SCENE_CONFIG.camera.fov,
        near: SCENE_CONFIG.camera.near,
        far: SCENE_CONFIG.camera.far,
        position: SCENE_CONFIG.camera.position,
      }}
      style={{
        background: SCENE_CONFIG.renderer.backgroundColor,
        width: '100%',
        height: '100%',
        display: 'block',
      }}
      onCreated={({ gl }) => {
        // Without preventDefault the browser drops the context permanently (frozen
        // black canvas); with it the GPU can restore, and we surface a message
        // meanwhile instead of leaving a dead canvas with no feedback.
        const canvas = gl.domElement;
        canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); setContextLost(true); }, false);
        canvas.addEventListener('webglcontextrestored', () => setContextLost(false), false);
      }}
    >
      {SCENE_CONFIG.renderer.fog.enabled && (
        <fog
          attach="fog"
          args={[
            SCENE_CONFIG.renderer.fog.color,
            SCENE_CONFIG.renderer.fog.near,
            SCENE_CONFIG.renderer.fog.far,
          ]}
        />
      )}

      <WarmUp />
      <VortexCamera phase={phase} />
      <VortexLighting />

      <Suspense fallback={null}>
        <VortexLayout
          phase={phase}
          selectedCardId={selectedCardId}
          ringStage={ringStage}
          onCardSelect={onCardSelect}
          onCarouselImageClick={onCarouselImageClick}
          onSelectionComplete={onSelectionComplete}
          onReturnComplete={onReturnComplete}
          carouselImages={carouselImages}
          setCarouselImages={setCarouselImages}
        />
        <GalleryScene
          phase={phase}
          backgroundImage={galleryBackground}
          floatingImages={galleryImages}
          caption={galleryCaption}
        />
      </Suspense>

      {/* Composer defaults are multisampling=8 + HalfFloat render targets —
          hundreds of MB of buffers for a Bloom and a Vignette, neither of which
          benefits from MSAA. Raise multisampling to 2 if card edges look
          stepped; it still costs a quarter of the default. */}
      {postProcessing.enabled && (
        <EffectComposer multisampling={0} frameBufferType={THREE.UnsignedByteType}>
          <Bloom
            mipmapBlur
            luminanceThreshold={postProcessing.bloom.threshold}
            luminanceSmoothing={0.9}
            intensity={reduceMotion ? 0 : postProcessing.bloom.strength}
            radius={postProcessing.bloom.radius}
          />
          <Vignette
            offset={postProcessing.vignette.offset}
            darkness={postProcessing.vignette.darkness}
          />
        </EffectComposer>
      )}
    </Canvas>
    {contextLost && (
      <div className="vortex-fallback" role="alert">
        {copy.contextLost}
      </div>
    )}
    </>
  );
}
