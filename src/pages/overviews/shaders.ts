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
uniform float uCosmic;
uniform vec2 uParallax;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec2 hash22(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
}

float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash12(i + vec2(0.0, 0.0)), hash12(i + vec2(1.0, 0.0)), u.x),
    mix(hash12(i + vec2(0.0, 1.0)), hash12(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 4; i++) {
    v += a * valueNoise(p);
    p = p * 2.02 + vec2(13.1, 7.7);
    a *= 0.5;
  }
  return v;
}

vec3 starLayer(vec2 uv, float scale, float density, float parallaxFactor, float timeSeed) {
  vec2 p = uv * scale + uParallax * parallaxFactor;
  vec2 id = floor(p);
  vec2 gv = fract(p) - 0.5;
  vec2 rnd = hash22(id + timeSeed);
  if (rnd.x < density) return vec3(0.0);
  vec2 offset = (rnd - 0.5) * 0.72;
  float d = length(gv - offset);
  float twinkle = 0.76 + 0.24 * sin(uTime * (0.9 + rnd.y * 2.4) + rnd.x * 62.83);
  float core = smoothstep(0.065, 0.008, d) * twinkle;
  float halo = exp(-d * d * 210.0) * 0.35 * twinkle;
  vec3 tint = mix(vec3(0.76, 0.85, 1.0), vec3(1.0, 0.88, 0.66), smoothstep(0.3, 0.85, rnd.y));
  return tint * (core + halo) * (0.45 + rnd.y * 0.55);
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

  // Cosmic deep-space nebula + 3-layer parallax starfield for Timeline & Constellations.
  float cosmicWeight = uCosmic * (1.0 - uStageFocus * 0.58);
  if (cosmicWeight > 0.001) {
    vec2 nebUv1 = uv * 1.65 + uParallax * 0.055 + vec2(uTime * 0.008, -uTime * 0.005);
    vec2 nebUv2 = uv * 2.45 - uParallax * 0.035 + vec2(-uTime * 0.006, uTime * 0.004);
    float n1 = fbm(nebUv1);
    float n2 = fbm(nebUv2 + n1 * 0.55);
    vec3 deepNavy = vec3(0.043, 0.063, 0.141);
    vec3 violetDust = vec3(0.105, 0.074, 0.173);
    vec3 nebula = deepNavy * smoothstep(0.32, 0.85, n1) * 0.85
      + violetDust * smoothstep(0.38, 0.88, n2) * 0.72
      + uAccent * pow(max(0.0, n1 * n2), 2.1) * 0.24;

    // Gentle celestial horizon band along the lower-middle timeline axis.
    float horizon = exp(-pow((vUv.y - 0.36) * 4.4, 2.0));
    nebula += mix(vec3(0.12, 0.14, 0.26), uAccent * 0.22, 0.42) * horizon * 0.32;

    vec3 stars = vec3(0.0);
    stars += starLayer(uv, 16.0, 0.89, 0.035, 1.3) * 0.48;
    stars += starLayer(uv, 29.0, 0.91, 0.075, 4.7) * 0.72;
    stars += starLayer(uv, 46.0, 0.94, 0.12, 9.1) * 0.95;

    col += (nebula + stars) * cosmicWeight;
  }

  // Quiet peripheral museum vignette.
  float vig = smoothstep(1.38, 0.34, radial);
  col *= mix(0.64, 1.0, vig);

  // Fine dither prevents gradient banding on dark OLED panels.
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
uniform float uCamZ;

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
  float mask = 1.0 - smoothstep(-0.005, 0.005, dist);
  float alpha = min(1.0, mask) * vOpacity * uDim;
  if (mask < 0.25 || alpha < 0.03) discard;

  // Subtle hairline archival mat frame, illuminating softly on hover/selection.
  float edgeBand = 1.0 - smoothstep(0.0, 0.015, abs(dist + 0.0075));
  vec3 frameCol = mix(
    vec3(0.83, 0.66, 0.26) * 0.34,
    mix(vec3(0.91, 0.79, 0.42), vAccent, 0.35),
    clamp(vHover + vSelected, 0.0, 1.0)
  );

  // Cursor-reactive gallery glass sheen (Guillaume Tomasi lighting restraint).
  vec2 lightDir = normalize(vec2((uMouse.x - 0.5) * 1.4, (uMouse.y - 0.5) * 1.4) + vec2(0.001));
  float spec = pow(max(0.0, dot(normalize(vUv - 0.5 + lightDir * 0.15), lightDir)), 5.0);
  float sheen = spec * (0.04 + vHover * 0.09);

  // Camera-relative atmospheric depth fade so macro zoomed-out constellations stay crisp.
  float relDepth = vViewPos.z + uCamZ;
  float depthFade = smoothstep(-20.0, -1.5, relDepth);
  vec3 col = tex * mix(0.90, 1.06, clamp(vHover * 0.75 + vSelected * 0.4, 0.0, 1.0));
  col += sheen * mix(vec3(1.0), vAccent, 0.35);
  col = mix(col, frameCol, edgeBand * mix(0.52, 0.94, clamp(vHover + vSelected, 0.0, 1.0)));
  col = mix(vec3(0.035, 0.035, 0.058), col, mix(0.45, 1.0, depthFade));

  alpha *= mix(0.97, 1.0, uHasRealArt);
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
