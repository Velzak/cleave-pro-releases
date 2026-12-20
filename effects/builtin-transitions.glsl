// Cleave Pro built-in transitions. Same pack format as builtin-effects.glsl.
// You write:  vec4 transition(vec2 uv)
//   getFromColor(uv) / getToColor(uv)   the outgoing / incoming clip (premultiplied RGBA)
//   progress   0..1 across the transition        ratio   width / height of the frame
// This follows the GL Transitions convention, so most community transitions
// (gl-transitions.com) can be dropped in as-is: "uniform float x; // = 0.5" lines become parameters.

// @@@ crossfade
// @name Crossfade
vec4 transition(vec2 uv) {
  return mix(getFromColor(uv), getToColor(uv), progress);
}

// @@@ dip-to-color
// @name Dip to colour
// @param color color #000000 Colour
vec4 transition(vec2 uv) {
  vec4 f = getFromColor(uv);
  vec4 t = getToColor(uv);
  vec4 c = vec4(color, 1.0);
  return progress < 0.5 ? mix(f, c, progress * 2.0) : mix(c, t, (progress - 0.5) * 2.0);
}

// @@@ wipe
// @name Wipe
// @param angle float 0 0 360 Direction (deg)
// @param softness float 0.1 0 0.5 Softness
vec4 transition(vec2 uv) {
  float a = radians(angle);
  vec2 dir = vec2(cos(a), sin(a));
  float pos = dot(uv - 0.5, dir) / (abs(dir.x) + abs(dir.y)) + 0.5;
  float edge = progress * (1.0 + softness);
  float m = 1.0 - smoothstep(edge - softness, edge, pos);
  return mix(getFromColor(uv), getToColor(uv), m);
}

// @@@ slide
// @name Slide (push)
// @param angle float 180 0 360 Direction (deg)
vec4 transition(vec2 uv) {
  float a = radians(angle);
  vec2 dir = vec2(cos(a), sin(a));
  vec2 uf = uv - dir * progress;
  vec2 ut = uv - dir * (progress - 1.0);
  bool inF = uf.x >= 0.0 && uf.x <= 1.0 && uf.y >= 0.0 && uf.y <= 1.0;
  return inF ? getFromColor(uf) : getToColor(ut);
}

// @@@ zoom
// @name Zoom
// @param strength float 0.6 0 2 Strength
vec4 transition(vec2 uv) {
  vec2 c = uv - 0.5;
  vec4 f = getFromColor(c / (1.0 + progress * strength) + 0.5);
  vec4 t = getToColor(c / (1.0 + (1.0 - progress) * strength) + 0.5);
  return mix(f, t, smoothstep(0.0, 1.0, progress));
}

// @@@ circle-open
// @name Circle open
// @param softness float 0.05 0 0.5 Softness
vec4 transition(vec2 uv) {
  vec2 p = (uv - 0.5) * vec2(ratio, 1.0);
  float d = length(p) / (0.5 * length(vec2(ratio, 1.0)));
  float edge = progress * (1.0 + softness);
  float m = 1.0 - smoothstep(edge - softness, edge, d);
  return mix(getFromColor(uv), getToColor(uv), m);
}

// @@@ clock-wipe
// @name Clock wipe
// @param softness float 0.02 0 0.3 Softness
vec4 transition(vec2 uv) {
  vec2 d = uv - 0.5;
  float t = fract(atan(d.x, d.y) / 6.2831853);
  float edge = progress * (1.0 + softness);
  float m = 1.0 - smoothstep(edge - softness, edge, t);
  return mix(getFromColor(uv), getToColor(uv), m);
}

// @@@ pixelate-transition
// @name Pixelate
// @param steps float 24 4 100 Block count
vec4 transition(vec2 uv) {
  float k = 1.0 - abs(2.0 * progress - 1.0);
  float cells = mix(2000.0, steps, k);
  vec2 g = vec2(cells * ratio, cells);
  vec2 q = (floor(uv * g) + 0.5) / g;
  return mix(getFromColor(q), getToColor(q), smoothstep(0.35, 0.65, progress));
}

// @@@ glitch-transition
// @name Glitch
float hash(float n) { return fract(sin(n) * 43758.5453123); }
vec4 transition(vec2 uv) {
  float k = 1.0 - abs(2.0 * progress - 1.0);
  float band = floor(uv.y * 30.0);
  float t = floor(progress * 18.0);
  float shift = (hash(band * 9.7 + t * 3.3) - 0.5) * 0.35 * k;
  vec2 u = vec2(fract(uv.x + shift), uv.y);
  float sw = step(hash(band + t * 5.1), progress);
  vec4 col = mix(getFromColor(u), getToColor(u), sw);
  vec2 u2 = u + vec2(0.02 * k, 0.0);
  col.r = mix(getFromColor(u2).r, getToColor(u2).r, sw);
  return col;
}
