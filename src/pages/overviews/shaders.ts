// Custom GLSL shaders for the Acuity Visual Overviews single-canvas WebGL gallery.

export const BACKDROP_VERTEX_SHADER = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.9999, 1.0);
}
`;

export const BACKDROP_FRAGMENT_SHADER = /* glsl */ `
precision highp float;
varying vec2 vUv;
uniform vec2 uResolution;
uniform vec2 uMouse;
uniform vec3 uAccent;
uniform float uTime;
uniform float uStageFocus;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

void main() {
  vec2 aspect = vec2(uResolution.x / max(1.0, uResolution.y), 1.0);
  vec2 uv = (vUv - 0.5) * aspect;
  vec2 mouse = (uMouse - 0.5) * aspect;

  // Obsidian void base matching #09090f -> #12101a
  vec3 voidBase = vec3(0.035, 0.035, 0.058);
  vec3 warmDark = vec3(0.072, 0.064, 0.095);

  float radial = length(uv);
  vec3 col = mix(warmDark, voidBase, smoothstep(0.0, 1.15, radial));

  // Subtle ambient pool drifting toward hovered/focused deck's extracted slide palette.
  vec2 lightPos = mix(mouse * 0.35, vec2(-0.18, 0.02), uStageFocus);
  float pool = exp(-dot(uv - lightPos, uv - lightPos) * mix(2.2, 1.35, uStageFocus));
  col += uAccent * pool * mix(0.085, 0.16, uStageFocus);

  // Quiet peripheral museum vignette.
  float vig = smoothstep(1.35, 0.35, radial);
  col *= mix(0.65, 1.0, vig);

  // Triangular-like fine dither prevents gradient banding on dark OLED panels.
  float grain = (hash12(gl_FragCoord.xy + fract(uTime * 0.07) * 61.0) - 0.5) / 170.0;
  col += grain;

  gl_FragColor = vec4(col, 1.0);
}
`;

export const PLATE_VERTEX_SHADER = /* glsl */ `
attribute vec4 aUvRect;
attribute float aOpacity;
attribute float aHover;
attribute float aSelected;
attribute vec3 aAccent;

uniform float uCurvature;
uniform vec2 uVelocity;
uniform float uTime;

varying vec2 vUv;
varying vec4 vUvRect;
varying float vOpacity;
varying float vHover;
varying float vSelected;
varying vec3 vAccent;
varying vec3 vViewPos;

void main() {
  vUv = uv;
  vUvRect = aUvRect;
  vOpacity = aOpacity;
  vHover = aHover;
  vSelected = aSelected;
  vAccent = aAccent;

  vec3 localPos = position;
  // Subtle elevation toward the viewer when hovered or selected.
  localPos.z += aHover * 0.09 + aSelected * 0.14;

  vec4 worldPos = modelMatrix * instanceMatrix * vec4(localPos, 1.0);
  vec4 mvPosition = viewMatrix * worldPos;

  // Unseen Studio-inspired parabolic optical barrel curvature while panning world grid.
  vec2 ndcApprox = mvPosition.xy / max(2.5, -mvPosition.z);
  float r2 = dot(ndcApprox, ndcApprox);
  float speed = clamp(length(uVelocity), 0.0, 2.5);
  mvPosition.z -= uCurvature * r2 * (0.55 + speed * 0.65);

  // Subtle kinetic lean during inertial pans.
  mvPosition.x += ndcApprox.y * uVelocity.x * 0.045;
  mvPosition.y += ndcApprox.x * uVelocity.y * 0.045;

  vViewPos = mvPosition.xyz;
  gl_Position = projectionMatrix * mvPosition;
}
`;

export const PLATE_FRAGMENT_SHADER = /* glsl */ `
precision highp float;

uniform sampler2D uMap;
uniform vec2 uMouse;
uniform float uDim;
uniform float uHasRealArt;

varying vec2 vUv;
varying vec4 vUvRect;
varying float vOpacity;
varying float vHover;
varying float vSelected;
varying vec3 vAccent;
varying vec3 vViewPos;

float roundedBoxSdf(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + vec2(r);
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

void main() {
  // Flip V inside packed canvas/WebP top-left atlas coordinates cleanly.
  vec2 sampleUv = vec2(
    vUvRect.x + vUv.x * vUvRect.z,
    vUvRect.y + (1.0 - vUv.y) * vUvRect.w
  );
  vec3 tex = texture2D(uMap, sampleUv).rgb;

  // Crisp SDF rounded corners in widescreen 16:9 space.
  vec2 aspect = vec2(1.7778, 1.0);
  vec2 p = (vUv - 0.5) * aspect;
  float dist = roundedBoxSdf(p, aspect * 0.5, 0.032);
  float mask = 1.0 - smoothstep(-0.008, 0.008, dist);
  if (mask < 0.01) discard;

  // Subtle hairline archival mat frame, illuminating softly on hover/selection.
  float edgeBand = 1.0 - smoothstep(0.0, 0.014, abs(dist + 0.007));
  vec3 frameCol = mix(vec3(0.83, 0.66, 0.26) * 0.28, mix(vec3(0.91, 0.79, 0.42), vAccent, 0.35), clamp(vHover + vSelected, 0.0, 1.0));

  // Cursor-reactive gallery glass sheen (Guillaume Tomasi lighting restraint).
  vec2 lightDir = normalize(vec2((uMouse.x - 0.5) * 1.4, (uMouse.y - 0.5) * 1.4) + vec2(0.001));
  float spec = pow(max(0.0, dot(normalize(vUv - 0.5 + lightDir * 0.15), lightDir)), 5.0);
  float sheen = spec * (0.04 + vHover * 0.09);

  // Subtle depth atmospheric fade keeps distant cards quiet behind the focal stage.
  float depthFade = smoothstep(-28.0, -5.0, vViewPos.z);
  vec3 col = tex * mix(0.88, 1.06, clamp(vHover * 0.75 + vSelected * 0.4, 0.0, 1.0));
  col += sheen * mix(vec3(1.0), vAccent, 0.35);
  col = mix(col, frameCol, edgeBand * mix(0.45, 0.92, clamp(vHover + vSelected, 0.0, 1.0)));
  col = mix(vec3(0.035, 0.035, 0.058), col, mix(0.38, 1.0, depthFade));

  float alpha = mask * vOpacity * uDim;
  // Slightly accentuate real captured slides on hover with zero muddy haze.
  alpha *= mix(0.96, 1.0, uHasRealArt);
  if (alpha < 0.01) discard;

  gl_FragColor = vec4(col, alpha);
}
`;

export const STAGE_VERTEX_SHADER = /* glsl */ `
varying vec2 vUv;
uniform vec2 uTilt;

void main() {
  vUv = uv;
  vec3 pos = position;
  pos.z += (vUv.x - 0.5) * uTilt.x * 0.08 + (vUv.y - 0.5) * uTilt.y * 0.06;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(pos, 1.0);
}
`;

export const STAGE_FRAGMENT_SHADER = /* glsl */ `
precision highp float;

uniform sampler2D uTexA;
uniform sampler2D uTexB;
uniform vec4 uUvRectA;
uniform vec4 uUvRectB;
uniform float uMix;
uniform float uDir;
uniform float uOpacity;
uniform vec2 uMouse;
uniform vec3 uAccent;

varying vec2 vUv;

float roundedBoxSdf(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + vec2(r);
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

void main() {
  vec2 aspect = vec2(1.7778, 1.0);
  vec2 p = (vUv - 0.5) * aspect;
  float dist = roundedBoxSdf(p, aspect * 0.5, 0.024);
  float mask = 1.0 - smoothstep(-0.004, 0.004, dist);
  if (mask < 0.01) discard;

  // Subtle Qiqi-style directional wipe + slight zoom breath during chapter scrub.
  float sweepCoord = uDir >= 0.0 ? vUv.x : (1.0 - vUv.x);
  float wipe = smoothstep(sweepCoord - 0.18, sweepCoord + 0.18, uMix * 1.36 - 0.18);
  float zoomA = 1.0 + uMix * 0.025;
  float zoomB = 1.0 + (1.0 - uMix) * 0.025;

  vec2 uvA = clamp((vUv - 0.5) / zoomA + 0.5, 0.0, 1.0);
  vec2 uvB = clamp((vUv - 0.5) / zoomB + 0.5, 0.0, 1.0);

  vec2 sampleA = vec2(uvA.x, 1.0 - uvA.y);
  vec2 sampleB = vec2(uvB.x, 1.0 - uvB.y);
  vec3 colA = texture2D(uTexA, uUvRectA.xy + sampleA * uUvRectA.zw).rgb;
  vec3 colB = texture2D(uTexB, uUvRectB.xy + sampleB * uUvRectB.zw).rgb;
  vec3 col = mix(colA, colB, clamp(mix(uMix, wipe, 0.65), 0.0, 1.0));

  // Soft hairline border & specular gallery sheen.
  float edge = 1.0 - smoothstep(0.0, 0.009, abs(dist + 0.0045));
  vec2 lightDir = normalize(vec2(uMouse.x - 0.5, uMouse.y - 0.5) + vec2(0.001));
  float spec = pow(max(0.0, dot(normalize(vUv - 0.5), lightDir)), 6.0) * 0.045;
  col += spec * mix(vec3(1.0), uAccent, 0.25);
  col = mix(col, mix(vec3(0.87, 0.74, 0.42), uAccent, 0.25), edge * 0.55);

  gl_FragColor = vec4(col, mask * uOpacity);
}
`;
