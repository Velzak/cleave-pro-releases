// Cleave Pro built-in effects. This file is also the best reference for writing your own.
//
// Each effect starts with a "// @@@ id" line (one effect per file is fine too: then no @@@ line is needed).
// Header lines:
//   // @name Display name
//   // @category Color | Stylize | Distort | Keying | Utility
//   // @param <name> <float|int|bool|color> <default> [<min> <max>] [Label...]
//   // @uses lut        (binds a 3D colour LUT as u_lut, see the "lut" effect)
// You write:  vec4 effect(vec2 uv)
//   uv       0..1, (0,0) is the bottom-left of the clip
//   src(uv)  samples the clip (straight RGBA, 0..1)
//   u_res    clip size in project pixels      u_time      seconds since the clip started
//   u_progress  0..1 along the clip           u_<name>    each @param as a uniform

// @@@ brightness-contrast
// @name Brightness / Contrast
// @category Color
// @param brightness float 0 -1 1 Brightness
// @param contrast float 0 -1 1 Contrast
vec4 effect(vec2 uv) {
  vec4 c = src(uv);
  c.rgb += u_brightness;
  c.rgb = (c.rgb - 0.5) * (1.0 + u_contrast) + 0.5;
  return vec4(clamp(c.rgb, 0.0, 1.0), c.a);
}

// @@@ color
// @name Color
// @category Color
// @param exposure float 0 -3 3 Exposure
// @param saturation float 1 0 2 Saturation
// @param hue float 0 -180 180 Hue shift
// @param temperature float 0 -1 1 Temperature
// @param tint float 0 -1 1 Tint
vec4 effect(vec2 uv) {
  vec4 c = src(uv);
  vec3 rgb = c.rgb * exp2(u_exposure);
  rgb.r += u_temperature * 0.10;
  rgb.b -= u_temperature * 0.10;
  rgb.g -= u_tint * 0.08;
  rgb.r += u_tint * 0.04;
  rgb.b += u_tint * 0.04;
  const mat3 toYIQ = mat3(0.299, 0.596, 0.211, 0.587, -0.274, -0.523, 0.114, -0.322, 0.312);
  const mat3 fromYIQ = mat3(1.0, 1.0, 1.0, 0.956, -0.272, -1.106, 0.621, -0.647, 1.703);
  vec3 yiq = toYIQ * rgb;
  float a = radians(u_hue);
  float cs = cos(a);
  float sn = sin(a);
  yiq.yz = vec2(yiq.y * cs - yiq.z * sn, yiq.y * sn + yiq.z * cs);
  rgb = fromYIQ * yiq;
  float l = dot(rgb, vec3(0.299, 0.587, 0.114));
  rgb = mix(vec3(l), rgb, u_saturation);
  return vec4(clamp(rgb, 0.0, 1.0), c.a);
}

// @@@ lut
// @name Colour LUT (.cube)
// @category Color
// @uses lut
// @param intensity float 1 0 1 Intensity
vec4 effect(vec2 uv) {
  vec4 c = src(uv);
  vec3 l = texture(u_lut, clamp(c.rgb, 0.0, 1.0) * u_lutScale + u_lutOffset).rgb;
  return vec4(mix(c.rgb, l, u_intensity), c.a);
}

// @@@ black-white
// @name Black & White
// @category Color
// @param amount float 1 0 1 Amount
vec4 effect(vec2 uv) {
  vec4 c = src(uv);
  float l = dot(c.rgb, vec3(0.299, 0.587, 0.114));
  return vec4(mix(c.rgb, vec3(l), u_amount), c.a);
}

// @@@ sepia
// @name Sepia
// @category Color
// @param amount float 1 0 1 Amount
vec4 effect(vec2 uv) {
  vec4 c = src(uv);
  vec3 s = vec3(dot(c.rgb, vec3(0.393, 0.769, 0.189)), dot(c.rgb, vec3(0.349, 0.686, 0.168)), dot(c.rgb, vec3(0.272, 0.534, 0.131)));
  return vec4(mix(c.rgb, clamp(s, 0.0, 1.0), u_amount), c.a);
}

// @@@ tint
// @name Tint
// @category Color
// @param color color #ff7a00 Colour
// @param amount float 0.5 0 1 Amount
vec4 effect(vec2 uv) {
  vec4 c = src(uv);
  float l = dot(c.rgb, vec3(0.299, 0.587, 0.114));
  return vec4(mix(c.rgb, l * u_color * 2.0, u_amount), c.a);
}

// @@@ invert
// @name Invert
// @category Color
// @param amount float 1 0 1 Amount
vec4 effect(vec2 uv) {
  vec4 c = src(uv);
  return vec4(mix(c.rgb, 1.0 - c.rgb, u_amount), c.a);
}

// @@@ posterize
// @name Posterize
// @category Stylize
// @param levels int 6 2 16 Levels
vec4 effect(vec2 uv) {
  vec4 c = src(uv);
  float n = float(u_levels);
  return vec4(floor(c.rgb * n) / (n - 1.0), c.a);
}

// @@@ blur
// @name Blur
// @category Stylize
// @param radius float 8 0 60 Radius (px)
vec4 effect(vec2 uv) {
  if (u_radius < 0.01) return src(uv);
  vec4 acc = vec4(0.0);
  const int N = 40;
  for (int i = 0; i < N; i++) {
    float r = sqrt((float(i) + 0.5) / float(N));
    float a = float(i) * 2.39996323;
    acc += src(uv + vec2(cos(a), sin(a)) * r * u_radius / u_res);
  }
  return acc / float(N);
}

// @@@ zoom-blur
// @name Zoom Blur
// @category Stylize
// @param amount float 0.3 0 1 Amount
// @param centerx float 0.5 0 1 Centre X
// @param centery float 0.5 0 1 Centre Y
vec4 effect(vec2 uv) {
  vec2 c = vec2(u_centerx, u_centery);
  vec4 acc = vec4(0.0);
  const int N = 24;
  for (int i = 0; i < N; i++) {
    float k = 1.0 - u_amount * 0.25 * float(i) / float(N);
    acc += src((uv - c) * k + c);
  }
  return acc / float(N);
}

// @@@ sharpen
// @name Sharpen
// @category Stylize
// @param amount float 0.6 0 3 Amount
vec4 effect(vec2 uv) {
  vec2 px = 1.0 / u_res;
  vec4 c = src(uv);
  vec3 n = src(uv + vec2(px.x, 0.0)).rgb + src(uv - vec2(px.x, 0.0)).rgb + src(uv + vec2(0.0, px.y)).rgb + src(uv - vec2(0.0, px.y)).rgb;
  return vec4(clamp(c.rgb + (c.rgb * 4.0 - n) * u_amount, 0.0, 1.0), c.a);
}

// @@@ vignette
// @name Vignette
// @category Stylize
// @param amount float 0.6 0 1 Amount
// @param softness float 0.6 0.05 1 Softness
vec4 effect(vec2 uv) {
  vec4 c = src(uv);
  vec2 asp = vec2(u_res.x / u_res.y, 1.0);
  float d = length((uv - 0.5) * asp) / (0.5 * length(asp));
  float v = smoothstep(1.0 - u_softness, 1.0, d);
  return vec4(c.rgb * (1.0 - v * u_amount), c.a);
}

// @@@ grain
// @name Film Grain
// @category Stylize
// @param amount float 0.2 0 1 Amount
// @param size float 1 1 6 Grain size
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
vec4 effect(vec2 uv) {
  vec4 c = src(uv);
  float frame = floor(u_time * 24.0);
  float n = hash(floor(uv * u_res / u_size) + frame * 17.0) - 0.5;
  return vec4(clamp(c.rgb + n * u_amount, 0.0, 1.0), c.a);
}

// @@@ glow
// @name Glow
// @category Stylize
// @param threshold float 0.7 0 1 Threshold
// @param intensity float 0.8 0 2 Intensity
// @param radius float 14 1 60 Radius (px)
vec4 effect(vec2 uv) {
  vec4 c = src(uv);
  vec3 acc = vec3(0.0);
  const int N = 32;
  for (int i = 0; i < N; i++) {
    float r = sqrt((float(i) + 0.5) / float(N));
    float a = float(i) * 2.39996323;
    vec3 s = src(uv + vec2(cos(a), sin(a)) * r * u_radius / u_res).rgb;
    acc += s * smoothstep(u_threshold, 1.0, dot(s, vec3(0.299, 0.587, 0.114)));
  }
  acc /= float(N);
  return vec4(c.rgb + acc * u_intensity * 2.0, c.a);
}

// @@@ letterbox
// @name Cinematic Bars
// @category Stylize
// @param ratio float 2.39 1 3 Aspect ratio
vec4 effect(vec2 uv) {
  vec4 c = src(uv);
  float visible = min(1.0, (u_res.x / u_res.y) / u_ratio);
  float edge = (1.0 - visible) * 0.5;
  float inside = step(edge, uv.y) * step(uv.y, 1.0 - edge);
  return vec4(c.rgb * inside, mix(1.0, c.a, inside));
}

// @@@ chromatic-aberration
// @name Chromatic Aberration
// @category Distort
// @param amount float 4 0 30 Amount (px)
vec4 effect(vec2 uv) {
  vec2 o = (uv - 0.5) * u_amount / u_res.x * 2.0;
  vec4 g = src(uv);
  return vec4(src(uv + o).r, g.g, src(uv - o).b, g.a);
}

// @@@ pixelate
// @name Pixelate
// @category Distort
// @param size float 16 2 128 Block size (px)
vec4 effect(vec2 uv) {
  vec2 grid = u_res / u_size;
  return src((floor(uv * grid) + 0.5) / grid);
}

// @@@ glitch
// @name Glitch
// @category Distort
// @param amount float 0.5 0 1 Amount
// @param speed float 1 0.1 4 Speed
float hash(float n) { return fract(sin(n) * 43758.5453123); }
vec4 effect(vec2 uv) {
  float t = floor(u_time * 12.0 * u_speed);
  float band = floor(uv.y * 24.0);
  float on = step(1.0 - 0.5 * u_amount, hash(band * 13.37 + t * 7.13));
  float shift = (hash(band + t * 3.1) - 0.5) * 0.4 * on * u_amount;
  float split = 0.024 * on * u_amount;
  vec2 o = vec2(shift, 0.0);
  vec4 g = src(uv + o);
  return vec4(src(uv + o + vec2(split, 0.0)).r, g.g, src(uv + o - vec2(split, 0.0)).b, g.a);
}

// @@@ shake
// @name Camera Shake
// @category Distort
// @param amount float 10 0 60 Amount (px)
// @param speed float 8 0 30 Speed
vec4 effect(vec2 uv) {
  float t = u_time * u_speed;
  vec2 o = vec2(sin(t * 13.1) + 0.6 * sin(t * 7.3 + 1.7), cos(t * 11.7) + 0.6 * sin(t * 5.9 + 0.4));
  return src(uv + o * u_amount / u_res * 0.5);
}

// @@@ flip
// @name Flip
// @category Distort
// @param horizontal bool 1 Flip horizontally
// @param vertical bool 0 Flip vertically
vec4 effect(vec2 uv) {
  if (u_horizontal) uv.x = 1.0 - uv.x;
  if (u_vertical) uv.y = 1.0 - uv.y;
  return src(uv);
}

// @@@ crop
// @name Crop
// @category Utility
// @param left float 0 0 100 Left %
// @param right float 0 0 100 Right %
// @param top float 0 0 100 Top %
// @param bottom float 0 0 100 Bottom %
vec4 effect(vec2 uv) {
  vec4 c = src(uv);
  float m = step(u_left / 100.0, uv.x) * step(uv.x, 1.0 - u_right / 100.0) * step(u_bottom / 100.0, uv.y) * step(uv.y, 1.0 - u_top / 100.0);
  return vec4(c.rgb, c.a * m);
}

// @@@ chroma-key
// @name Chroma Key (green screen)
// @category Keying
// @param key color #00ff00 Key colour
// @param similarity float 0.25 0 0.8 Similarity
// @param smoothness float 0.08 0 0.5 Smoothness
// @param spill float 0.5 0 1 Spill removal
vec2 cbcr(vec3 c) { return vec2(-0.168736 * c.r - 0.331264 * c.g + 0.5 * c.b, 0.5 * c.r - 0.418688 * c.g - 0.081312 * c.b); }
vec4 effect(vec2 uv) {
  vec4 c = src(uv);
  float d = distance(cbcr(c.rgb), cbcr(u_key));
  float m = smoothstep(u_similarity, u_similarity + max(u_smoothness, 0.001), d);
  float l = dot(c.rgb, vec3(0.299, 0.587, 0.114));
  vec3 rgb = mix(mix(c.rgb, vec3(l), u_spill), c.rgb, m);
  return vec4(rgb, c.a * m);
}
