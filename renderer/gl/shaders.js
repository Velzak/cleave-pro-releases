// GLSL helpers: effect-pack parsing, shader assembly, program compilation. See effects/builtin-effects.glsl for the format.
import { evalValue } from '../../core/project.mjs';

export const VERT_FULLSCREEN = `#version 300 es
in vec2 a_pos; out vec2 v_uv;
void main() { v_uv = a_pos * 0.5 + 0.5; gl_Position = vec4(a_pos, 0.0, 1.0); }`;

export const VERT_LAYER = `#version 300 es
in vec2 a_pos; uniform mat3 u_mat; out vec2 v_uv;
void main() { vec3 p = u_mat * vec3(a_pos, 1.0); gl_Position = vec4(p.xy, 0.0, 1.0); v_uv = a_pos + 0.5; }`;

export const FRAG_COPY = `#version 300 es
precision highp float; in vec2 v_uv; uniform sampler2D u_tex; out vec4 o;
void main() { o = texture(u_tex, v_uv); }`;

export const FRAG_LAYER = `#version 300 es
precision highp float; in vec2 v_uv; uniform sampler2D u_tex; uniform float u_opacity; out vec4 o;
void main() { o = texture(u_tex, v_uv) * u_opacity; }`;
// Every texture here is already premultiplied (sources are uploaded premultiplied, effects write premultiplied), so opacity is a plain scale.
// This used to multiply rgb by alpha a second time, which darkened every semi-transparent edge: a 45% edge pixel came out at 20% (anti-aliased text, rings, logos).

const PRELUDE_EFFECT = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler3D;
in vec2 v_uv;
out vec4 outColor;
uniform sampler2D u_tex;
uniform vec2 u_res;
uniform float u_time;
uniform float u_progress;
vec4 src(vec2 uv) { vec4 c = texture(u_tex, uv); return c.a > 0.0001 ? vec4(c.rgb / c.a, c.a) : vec4(0.0); }
`;

const PRELUDE_TRANSITION = `#version 300 es
precision highp float;
precision highp int;
in vec2 v_uv;
out vec4 outColor;
uniform sampler2D u_from;
uniform sampler2D u_to;
uniform float progress;
uniform float ratio;
vec4 getFromColor(vec2 uv) { return texture(u_from, uv); }
vec4 getToColor(vec2 uv) { return texture(u_to, uv); }
`;

export function hexToRgb(hex) {
  if (Array.isArray(hex)) return hex;
  let h = String(hex || '#000000').replace('#', '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const n = parseInt(h.slice(0, 6), 16) || 0;
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
const toHex = (rgb) => '#' + rgb.slice(0, 3).map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0')).join('');

const slug = (s) => String(s).toLowerCase().replace(/\.[^.]+$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'effect';
function hashStr(s) { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36); }

function parseParam(rest) {
  const t = rest.split(/\s+/);
  const name = t[0], type = t[1];
  if (!/^[A-Za-z_]\w*$/.test(name || '')) return null;
  const isNum = (s) => s !== undefined && s !== '' && !isNaN(+s);
  if (type === 'float' || type === 'int') {
    const d = isNum(t[2]) ? +t[2] : 0;
    const range = isNum(t[3]) && isNum(t[4]);
    const min = range ? +t[3] : Math.min(0, d), max = range ? +t[4] : Math.max(1, d * 2);
    const raw = Math.max(1e-6, (max - min) / 200);
    return { name, type, default: type === 'int' ? Math.round(d) : d, min, max, step: type === 'int' ? 1 : Math.pow(10, Math.round(Math.log10(raw))), label: t.slice(range ? 5 : 3).join(' ') || name };
  }
  if (type === 'bool') return { name, type, default: ['1', 'true'].includes(t[2]), label: t.slice(3).join(' ') || name };
  if (type === 'color') return { name, type, default: /^#/.test(t[2] || '') ? t[2] : '#ffffff', label: t.slice(3).join(' ') || name };
  return null;
}

// GL Transitions style: `uniform float x; // = 0.5`
function addUniformParams(def) {
  const seen = new Set(def.params.map((p) => p.name));
  def.declared = new Set();
  def.fixed = [];
  const re = /uniform\s+(float|int|bool|vec2|vec3|vec4)\s+(\w+)\s*;[ \t]*(?:\/\/\s*=\s*([^\n]*))?/g;
  let m;
  while ((m = re.exec(def.code))) {
    const [, type, name, dflt] = m;
    def.declared.add(name);
    if (seen.has(name)) continue;
    seen.add(name);
    const nums = (dflt || '').match(/-?\d*\.?\d+(?:e-?\d+)?/g)?.map(Number) || [];
    if (type === 'float' || type === 'int') {
      const v = nums[0] ?? 0;
      def.params.push({ name, type, default: v, min: v < 0 ? v * 3 : 0, max: Math.max(1, Math.abs(v) * 3), step: type === 'int' ? 1 : 0.01, label: name });
    } else if (type === 'bool') def.params.push({ name, type, default: /true|1/.test(dflt || ''), label: name });
    else if ((type === 'vec3' || type === 'vec4') && /color/i.test(name)) def.params.push({ name, type: 'color', glType: type, default: toHex(nums.length >= 3 ? nums : [0, 0, 0]), label: name });
    else def.fixed.push({ name, type, value: nums });
  }
}

function buildDef(sec, file, origin) {
  const base = sec.id || slug(file.split(/[\\/]/).pop());
  const def = { id: origin === 'user' ? `user:${base}` : base, origin, file, name: base, category: origin === 'user' ? 'Custom' : 'Other', kind: null, params: [], usesLut: false, code: '', error: null, declared: new Set(), fixed: [] };
  const code = [];
  for (const line of sec.lines) {
    const m = /^\s*\/\/\s*@(\w+)\s*(.*?)\s*$/.exec(line);
    if (!m) { code.push(line); continue; }
    code.push('');
    const [, key, rest] = m;
    if (key === 'name') def.name = rest || def.name;
    else if (key === 'category') def.category = rest || def.category;
    else if (key === 'uses') { if (/\blut\b/.test(rest)) def.usesLut = true; }
    else if (key === 'param') { const p = parseParam(rest); if (p) def.params.push(p); else def.error = `Bad @param line: ${rest}`; }
  }
  def.code = code.join('\n');
  if (/vec4\s+transition\s*\(/.test(def.code)) def.kind = 'transition';
  else if (/vec4\s+effect\s*\(/.test(def.code)) def.kind = 'effect';
  else def.error = def.error || 'Define vec4 effect(vec2 uv) or vec4 transition(vec2 uv)';
  if (def.kind === 'transition') addUniformParams(def);
  def.hash = hashStr(def.code + JSON.stringify(def.params) + def.usesLut);
  return def;
}

export function parsePack(text, { file = 'effect.glsl', origin = 'user' } = {}) {
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  const packed = lines.some((l) => /^\s*\/\/\s*@@@/.test(l));
  const sections = [];
  if (!packed) sections.push({ id: null, lines });
  else {
    let cur = null;
    for (const line of lines) {
      const m = /^\s*\/\/\s*@@@\s*([\w-]+)\s*$/.exec(line);
      if (m) { cur = { id: m[1], lines: [] }; sections.push(cur); } else if (cur) cur.lines.push(line);
    }
  }
  return sections.map((s) => buildDef(s, file, origin));
}

const glType = (t) => (t === 'color' ? 'vec3' : t);

export function buildFragment(def) {
  const isT = def.kind === 'transition';
  let pre = isT ? PRELUDE_TRANSITION : PRELUDE_EFFECT;
  for (const p of def.params) {
    if (isT && def.declared.has(p.name)) continue;
    pre += `uniform ${p.glType || glType(p.type)} ${isT ? p.name : 'u_' + p.name};\n`;
  }
  if (def.usesLut) pre += 'uniform highp sampler3D u_lut;\nuniform float u_lutScale;\nuniform float u_lutOffset;\n';
  const tail = isT ? 'void main() { outColor = transition(v_uv); }'
    : 'void main() { vec4 c = effect(v_uv); c = clamp(c, 0.0, 1.0); outColor = vec4(c.rgb * c.a, c.a); }';
  return { source: `${pre}\n${def.code}\n${tail}`, offset: pre.split('\n').length };
}

const fixLog = (log, offset) => log.replace(/ERROR:\s*\d+:(\d+)/g, (_, n) => `line ${Math.max(1, +n - offset)}`).trim();

export function compileProgram(gl, vs, fs, offset = 0) {
  const mk = (type, srcText, off) => {
    const s = gl.createShader(type);
    gl.shaderSource(s, srcText);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) { const log = gl.getShaderInfoLog(s) || 'compile error'; gl.deleteShader(s); throw new Error(fixLog(log, off)); }
    return s;
  };
  const v = mk(gl.VERTEX_SHADER, vs, 0), f = mk(gl.FRAGMENT_SHADER, fs, offset);
  const p = gl.createProgram();
  gl.attachShader(p, v); gl.attachShader(p, f);
  gl.bindAttribLocation(p, 0, 'a_pos');
  gl.linkProgram(p);
  gl.deleteShader(v); gl.deleteShader(f);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) { const log = gl.getProgramInfoLog(p); gl.deleteProgram(p); throw new Error('Link error: ' + log); }
  return p;
}

export class ProgramInfo {
  constructor(gl, program) { this.gl = gl; this.program = program; this.locs = new Map(); }
  loc(name) {
    if (!this.locs.has(name)) this.locs.set(name, this.gl.getUniformLocation(this.program, name));
    return this.locs.get(name);
  }
}

// Evaluate a param (number | bool | #hex | keyframed) for an effect instance at clip-local time t.
export function paramValue(p, raw, t) {
  let v = evalValue(raw === undefined ? p.default : raw, t);
  if (p.type === 'float') v = Number(v);
  else if (p.type === 'int') v = Math.round(Number(v));
  else if (p.type === 'bool') v = !!v;
  else if (p.type === 'color') v = hexToRgb(v);
  return v;
}

export function setParamUniforms(gl, pi, def, params, t) {
  const isT = def.kind === 'transition';
  for (const p of def.params) {
    const loc = pi.loc(isT ? p.name : 'u_' + p.name);
    if (loc === null) continue;
    const v = paramValue(p, params ? params[p.name] : undefined, t);
    if (p.type === 'float') gl.uniform1f(loc, v);
    else if (p.type === 'int' || p.type === 'bool') gl.uniform1i(loc, v ? (p.type === 'bool' ? 1 : v) : 0);
    else if (p.glType === 'vec4') gl.uniform4f(loc, v[0], v[1], v[2], 1);
    else gl.uniform3f(loc, v[0], v[1], v[2]);
  }
  for (const f of def.fixed || []) {
    const loc = pi.loc(f.name);
    if (loc === null) continue;
    const n = f.value;
    if (f.type === 'vec2') gl.uniform2f(loc, n[0] ?? 0, n[1] ?? 0);
    else if (f.type === 'vec3') gl.uniform3f(loc, n[0] ?? 0, n[1] ?? 0, n[2] ?? 0);
    else gl.uniform4f(loc, n[0] ?? 0, n[1] ?? 0, n[2] ?? 0, n[3] ?? 0);
  }
}

export class EffectRegistry {
  constructor() { this.defs = new Map(); }
  addPack(text, opts) {
    const defs = parsePack(text, opts);
    for (const d of defs) {
      const old = this.defs.get(d.id);
      if (old) { d.error = `Duplicate id "${d.id}" (already defined in ${old.file}). Rename the "// @@@" line.`; this.defs.set(`${d.id}#dup${this.defs.size}`, d); }
      else this.defs.set(d.id, d);
    }
    return defs;
  }
  get(id) { return this.defs.get(id); }
  remove(id) { this.defs.delete(id); }
  list(kind) { return [...this.defs.values()].filter((d) => !kind || d.kind === kind); }
}

export function describeDef(d) {
  return { id: d.id, name: d.name, kind: d.kind, category: d.category, origin: d.origin, usesLut: d.usesLut, error: d.error || d.compileError || null,
    params: d.params.map((p) => ({ name: p.name, type: p.type, default: p.default, min: p.min, max: p.max, label: p.label })) };
}
