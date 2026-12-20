// WebGL2 compositor: draws the project at time t. Clips -> (effects) -> transform -> blend, transitions between touching clips.
// All intermediate images are premultiplied RGBA, stored bottom-up (v=0 is the bottom row), like every GL texture here.
import { activeItems, clamp, evalValue } from '../../core/project.mjs';
import { VERT_FULLSCREEN, VERT_LAYER, FRAG_COPY, FRAG_LAYER, compileProgram, ProgramInfo, buildFragment, setParamUniforms } from './shaders.js';

const IDENT = Object.freeze({ x: 0, y: 0, scale: 100, rotation: 0, opacity: 100 });

export class Compositor {
  constructor(canvas, { registry, pool, readText }) {
    const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: true, powerPreference: 'high-performance' });
    if (!gl) throw new Error('WebGL2 is not available on this machine');
    this.gl = gl; this.canvas = canvas; this.registry = registry; this.pool = pool; this.readText = readText;
    this.w = 0; this.h = 0; this.projW = 1920; this.projH = 1080; this.project = null;
    this.pooled = []; this.out = null; this.frameNo = 0; this.lastError = null; this.onChange = null;
    // Motion blur averages several renders in a float target. 32-bit needs EXT_float_blend to accumulate; 16-bit is the fallback.
    this.acc = null; this.fxT = null;
    this.accFormat = gl.getExtension('EXT_color_buffer_float') ? (gl.getExtension('EXT_float_blend') ? 'f32' : 'f16')
      : (gl.getExtension('EXT_color_buffer_half_float') ? 'f16' : null);
    this.srcTex = new Map(); this.text = new Map(); this.luts = new Map(); this.lutLoads = new Map(); this.programs = new Map();
    this.copy = new ProgramInfo(gl, compileProgram(gl, VERT_FULLSCREEN, FRAG_COPY));
    this.layer = new ProgramInfo(gl, compileProgram(gl, VERT_LAYER, FRAG_LAYER));
    this.vaoFull = this._quad(1); this.vaoLayer = this._quad(0.5);
    const id = new Uint8Array(2 * 2 * 2 * 4);
    for (let b = 0; b < 2; b++) for (let g = 0; g < 2; g++) for (let r = 0; r < 2; r++) id.set([r * 255, g * 255, b * 255, 255], ((b * 2 + g) * 2 + r) * 4);
    this.neutral = this._makeLut(2, id);
  }

  _quad(s) {
    const gl = this.gl, vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-s, -s, s, -s, -s, s, s, s]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    return vao;
  }

  _tex2d() {
    const gl = this.gl, tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  _newTarget() {
    const gl = this.gl, tex = this._tex2d();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, this.w, this.h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { tex, fbo };
  }
  _newAccTarget() {
    const gl = this.gl, tex = this._tex2d();
    if (this.accFormat === 'f32') gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, this.w, this.h, 0, gl.RGBA, gl.FLOAT, null);
    else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, this.w, this.h, 0, gl.RGBA, gl.HALF_FLOAT, null);
    // 32-bit float textures are not filterable without OES_texture_float_linear; the accumulation is only ever read 1:1, so sample nearest
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) { gl.deleteTexture(tex); gl.deleteFramebuffer(fbo); throw new Error('This GPU cannot render to a floating-point texture, so motion blur is not available'); }
    return { tex, fbo };
  }
  _freeTarget(t) { this.gl.deleteTexture(t.tex); this.gl.deleteFramebuffer(t.fbo); }
  acquire() { return this.pooled.pop() || this._newTarget(); }
  release(t) { this.pooled.push(t); }

  setSize(w, h) {
    w = Math.max(2, Math.round(w)); h = Math.max(2, Math.round(h));
    if (w === this.w && h === this.h) return;
    for (const t of this.pooled) this._freeTarget(t);
    this.pooled = [];
    if (this.out) this._freeTarget(this.out);
    if (this.acc) { this._freeTarget(this.acc); this.acc = null; }
    this.w = w; this.h = h; this.canvas.width = w; this.canvas.height = h;
    this.out = this._newTarget();
  }

  _bind(t) { const gl = this.gl; gl.bindFramebuffer(gl.FRAMEBUFFER, t ? t.fbo : null); gl.viewport(0, 0, this.w, this.h); }
  _clear(t, r = 0, g = 0, b = 0, a = 0) { const gl = this.gl; this._bind(t); gl.disable(gl.BLEND); gl.clearColor(r, g, b, a); gl.clear(gl.COLOR_BUFFER_BIT); }

  _blend(mode) {
    const gl = this.gl;
    if (!mode) { gl.disable(gl.BLEND); return; }
    gl.enable(gl.BLEND);
    if (mode === 'add') gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    else if (mode === 'multiply') gl.blendFuncSeparate(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    else if (mode === 'screen') gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_COLOR, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    else gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  // Draw a texture of size sw x sh into `target`. fit: scale it to sit inside the frame first. props: x,y,scale,rotation,opacity.
  _drawLayer(tex, sw, sh, props, target, blend, fit) {
    const gl = this.gl, W = this.w, H = this.h, k = W / this.projW;
    let cw = sw, ch = sh;
    if (fit) { const s = Math.min(W / sw, H / sh); cw = sw * s; ch = sh * s; }
    const sc = props.scale / 100, th = (props.rotation * Math.PI) / 180, c = Math.cos(th), s = Math.sin(th), hw = W / 2, hh = H / 2;
    const m = new Float32Array([c * cw * sc / hw, -s * cw * sc / hh, 0, s * ch * sc / hw, c * ch * sc / hh, 0, props.x * k / hw, -props.y * k / hh, 1]);
    this._bind(target);
    this._blend(blend);
    gl.useProgram(this.layer.program);
    gl.bindVertexArray(this.vaoLayer);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(this.layer.loc('u_tex'), 0);
    gl.uniformMatrix3fv(this.layer.loc('u_mat'), false, m);
    gl.uniform1f(this.layer.loc('u_opacity'), clamp(props.opacity / 100, 0, 1));
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  _upload(id, frame) {
    const gl = this.gl;
    let rec = this.srcTex.get(id);
    if (!rec) { rec = { tex: this._tex2d(), w: 0, h: 0, key: null, used: 0 }; this.srcTex.set(id, rec); }
    rec.used = this.frameNo;
    if (frame && rec.key !== frame.key) {
      gl.bindTexture(gl.TEXTURE_2D, rec.tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      if (rec.w === frame.w && rec.h === frame.h) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, frame.el);
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, frame.el);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      rec.w = frame.w; rec.h = frame.h; rec.key = frame.key;
    }
    return rec.w ? rec : null;
  }

  _source(clip) {
    if (clip.type === 'text') return this._upload(clip.id, this._textFrame(clip));
    const m = this.project.media.find((x) => x.id === clip.mediaId);
    if (!m) return null;
    return this._upload(m.kind === 'image' ? 'img:' + m.id : clip.id, this.pool.frameOf(clip, m));
  }

  _textFrame(clip) {
    const T = clip.text, key = JSON.stringify([T, this.w, this.h, this.projW]);
    let rec = this.text.get(clip.id);
    if (!rec) { rec = { canvas: document.createElement('canvas'), key: null }; this.text.set(clip.id, rec); }
    rec.used = this.frameNo;
    if (rec.key !== key) { this._drawText(rec.canvas, T); rec.key = key; }
    return { el: rec.canvas, w: this.w, h: this.h, key };
  }

  _drawText(canvas, T) {
    canvas.width = this.w; canvas.height = this.h;
    const ctx = canvas.getContext('2d'), k = this.w / this.projW, px = T.size * k;
    ctx.clearRect(0, 0, this.w, this.h);
    ctx.font = `${T.italic ? 'italic ' : ''}${T.bold ? '700' : '400'} ${px}px "${T.font}", "Segoe UI", sans-serif`;
    ctx.textBaseline = 'middle';
    const lines = String(T.text).split('\n'), lh = px * 1.2, total = lh * lines.length;
    const maxw = Math.max(1, ...lines.map((l) => ctx.measureText(l).width));
    const left = this.w / 2 - maxw / 2, y0 = this.h / 2 - total / 2 + lh / 2;
    ctx.textAlign = T.align === 'left' ? 'left' : T.align === 'right' ? 'right' : 'center';
    const x = T.align === 'left' ? left : T.align === 'right' ? left + maxw : this.w / 2;
    if (T.bg) { const pad = px * 0.3; ctx.fillStyle = T.bgColor; ctx.fillRect(left - pad, y0 - lh / 2 - pad / 2, maxw + pad * 2, total + pad); }
    if (T.shadow) { ctx.shadowColor = 'rgba(0,0,0,0.65)'; ctx.shadowBlur = px * 0.1; ctx.shadowOffsetY = px * 0.04; }
    lines.forEach((l, i) => {
      const y = y0 + i * lh;
      if (T.strokeWidth > 0) { ctx.lineWidth = T.strokeWidth * k * 2; ctx.lineJoin = 'round'; ctx.strokeStyle = T.strokeColor; ctx.strokeText(l, x, y); }
      ctx.fillStyle = T.color; ctx.fillText(l, x, y);
    });
  }

  _props(clip, lt) {
    const o = {};
    for (const k of Object.keys(IDENT)) o[k] = Number(evalValue(clip.props[k] ?? IDENT[k], lt));
    return o;
  }

  programFor(def) {
    if (def.error) return null;
    let rec = this.programs.get(def.hash);
    if (rec === undefined) {
      try {
        const { source, offset } = buildFragment(def);
        rec = new ProgramInfo(this.gl, compileProgram(this.gl, VERT_FULLSCREEN, source, offset));
        def.compileError = null;
      } catch (e) { def.compileError = e.message; rec = null; }
      this.programs.set(def.hash, rec);
    }
    return rec;
  }

  // Compile every registered effect and transition; returns [{id, error}] for the ones that fail.
  compileAll() {
    const bad = [];
    for (const d of this.registry.list()) { this.programFor(d); if (d.error || d.compileError) bad.push({ id: d.id, error: d.error || d.compileError }); }
    return bad;
  }

  _lutFor(path) {
    if (!path) return this.neutral;
    let rec = this.luts.get(path);
    if (!rec) {
      rec = this.neutral; // identity until the file has been read, so the first render after adding a LUT is ungraded
      this.luts.set(path, rec);
      this.lutLoads.set(path, Promise.resolve(this.readText(path)).then((txt) => { this.luts.set(path, this._parseCube(txt)); if (this.onChange) this.onChange(); })
        .catch((e) => { this.lastError = `LUT ${path}: ${e.message || e}`; }));
    }
    return rec;
  }

  // Resolves once every LUT an enabled effect in the project uses has finished loading. Screenshots and exports wait
  // on this so they never capture the identity placeholder.
  async whenLutsReady(project) {
    const loads = [];
    for (const c of project.clips) for (const fx of c.effects) {
      const path = fx.enabled && fx.params && fx.params.lutFile;
      if (!path) continue;
      this._lutFor(path);
      const load = this.lutLoads.get(path);
      if (load) loads.push(load);
    }
    await Promise.all(loads);
  }

  _makeLut(n, data) {
    const gl = this.gl, tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D, tex);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    for (const w of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, w, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA8, n, n, n, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
    return { tex, n };
  }

  _parseCube(text) {
    let n = 0; const vals = [];
    for (const raw of String(text).split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line[0] === '#') continue;
      const parts = line.split(/\s+/);
      if (/^LUT_1D_SIZE/i.test(parts[0])) throw new Error('1D LUTs are not supported; use a 3D .cube file');
      if (/^LUT_3D_SIZE/i.test(parts[0])) { n = parseInt(parts[1], 10); continue; }
      if (/^[A-Za-z]/.test(parts[0])) continue;
      if (parts.length >= 3) vals.push(parseFloat(parts[0]), parseFloat(parts[1]), parseFloat(parts[2]));
    }
    if (!(n >= 2 && n <= 128)) throw new Error('Not a 3D .cube file (missing LUT_3D_SIZE)');
    if (vals.length !== n * n * n * 3) throw new Error(`.cube file has ${vals.length / 3} entries, expected ${n * n * n}`);
    const data = new Uint8Array(n * n * n * 4);
    for (let i = 0; i < n * n * n; i++) {
      data[i * 4] = clamp(vals[i * 3], 0, 1) * 255 + 0.5; data[i * 4 + 1] = clamp(vals[i * 3 + 1], 0, 1) * 255 + 0.5;
      data[i * 4 + 2] = clamp(vals[i * 3 + 2], 0, 1) * 255 + 0.5; data[i * 4 + 3] = 255;
    }
    return this._makeLut(n, data);
  }

  _runEffect(def, pg, fx, A, B, lt, dur) {
    const gl = this.gl;
    this._bind(B); gl.disable(gl.BLEND);
    gl.useProgram(pg.program); gl.bindVertexArray(this.vaoFull);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, A.tex);
    gl.uniform1i(pg.loc('u_tex'), 0);
    gl.uniform2f(pg.loc('u_res'), this.projW, this.projH);
    gl.uniform1f(pg.loc('u_time'), lt);
    gl.uniform1f(pg.loc('u_progress'), clamp(lt / dur, 0, 1));
    if (def.usesLut) {
      const lut = this._lutFor(fx.params && fx.params.lutFile);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_3D, lut.tex);
      gl.uniform1i(pg.loc('u_lut'), 1);
      gl.uniform1f(pg.loc('u_lutScale'), (lut.n - 1) / lut.n); gl.uniform1f(pg.loc('u_lutOffset'), 0.5 / lut.n);
      gl.activeTexture(gl.TEXTURE0);
    }
    setParamUniforms(gl, pg, def, fx.params, lt);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  _drawClip(clip, t, target, blend) {
    const src = this._source(clip);
    if (!src) return false;
    const lt = t - clip.start, dur = (clip.out - clip.in) / clip.speed;
    const props = this._props(clip, lt);
    const ltFx = (this.fxT ?? t) - clip.start; // effects keep the time of the frame being built, so grain and animated parameters are not averaged away by motion blur
    const chain = [];
    for (const fx of clip.effects) {
      if (!fx.enabled) continue;
      const def = this.registry.get(fx.effectId);
      if (!def || def.kind !== 'effect') continue;
      const pg = this.programFor(def);
      if (pg) chain.push({ fx, def, pg });
    }
    if (!chain.length) { this._drawLayer(src.tex, src.w, src.h, props, target, blend, true); return true; }
    let A = this.acquire();
    this._clear(A);
    this._drawLayer(src.tex, src.w, src.h, IDENT, A, null, true);
    for (const { fx, def, pg } of chain) {
      const B = this.acquire();
      this._runEffect(def, pg, fx, A, B, ltFx, dur);
      this.release(A); A = B;
    }
    this._drawLayer(A.tex, this.w, this.h, props, target, blend, false);
    this.release(A);
    return true;
  }

  _drawTransition(item, t) {
    const gl = this.gl, F = this.acquire(), T = this.acquire();
    this._clear(F); this._clear(T);
    this._drawClip(item.from, t, F, 'normal');
    this._drawClip(item.to, t, T, 'normal');
    const def = this.registry.get(item.tr.effectId);
    const pg = def && def.kind === 'transition' ? this.programFor(def) : null;
    if (!pg) {
      this._drawLayer(F.tex, this.w, this.h, IDENT, this.out, 'normal', false);
      this._drawLayer(T.tex, this.w, this.h, { ...IDENT, opacity: item.progress * 100 }, this.out, 'normal', false);
    } else {
      const R = this.acquire();
      this._bind(R); gl.disable(gl.BLEND);
      gl.useProgram(pg.program); gl.bindVertexArray(this.vaoFull);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, F.tex); gl.uniform1i(pg.loc('u_from'), 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, T.tex); gl.uniform1i(pg.loc('u_to'), 1);
      gl.activeTexture(gl.TEXTURE0);
      gl.uniform1f(pg.loc('progress'), item.progress);
      gl.uniform1f(pg.loc('ratio'), this.projW / this.projH);
      setParamUniforms(gl, pg, def, item.tr.params, 0);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      this._drawLayer(R.tex, this.w, this.h, IDENT, this.out, 'normal', false);
      this.release(R);
    }
    this.release(F); this.release(T);
  }

  // Draw the project at time t into the canvas.
  // opts.present: false skips the copy to the canvas (motion-blur sub-frames). opts.fxT: the time effects see (see _drawClip).
  render(project, t, { present = true, fxT = null } = {}) {
    const gl = this.gl;
    this.project = project; this.projW = project.settings.width; this.projH = project.settings.height; this.frameNo++;
    this.fxT = fxT;
    this._clear(this.out, 0, 0, 0, 1);
    for (const it of activeItems(project, t)) {
      try {
        if (it.kind === 'clip') this._drawClip(it.clip, t, this.out, it.clip.blend || 'normal');
        else this._drawTransition(it, t);
      } catch (e) { this.lastError = e.message; }
    }
    this.fxT = null;
    if (present) this._present(this.out);
    if (this.frameNo % 120 === 0) this._gc();
  }

  _present(target) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.w, this.h);
    gl.disable(gl.BLEND);
    gl.useProgram(this.copy.program); gl.bindVertexArray(this.vaoFull);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, target.tex);
    gl.uniform1i(this.copy.loc('u_tex'), 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /**
   * Motion blur: the average of `samples` renders spread across the shutter, centred on t. `shutter` is in degrees of one frame
   * (180 = the shutter is open for half the frame time, the film look). Whatever moves on the timeline blurs: position, scale, rotation,
   * opacity, transitions. A clip's own picture is the frame already parked for t (footage keeps whatever blur it was shot or rendered with),
   * and a sample time at which a different set of clips would be on screen (a hard cut) is dropped, so cuts stay sharp.
   * Returns the number of sub-frames actually blended (1 = nothing moved or blur is unavailable, so it is a plain render).
   */
  renderBlurred(project, t, { samples = 8, shutter = 180, fps = project.settings.fps, present = true } = {}) {
    const n = clamp(Math.round(samples), 1, 64);
    if (n < 2 || !this.accFormat) { this.render(project, t, { present }); return 1; }
    const sig = (tt) => activeItems(project, tt).map((it) => (it.kind === 'clip' ? it.clip.id : it.from.id + '>' + it.to.id)).join('|');
    const key = sig(t), span = (clamp(shutter, 0, 360) / 360) / fps, times = [];
    for (let k = 0; k < n; k++) { const tt = t + ((k + 0.5) / n - 0.5) * span; if (tt >= 0 && sig(tt) === key) times.push(tt); }
    if (times.length < 2) { this.render(project, t, { present }); return 1; }
    if (!this.acc) this.acc = this._newAccTarget();
    const gl = this.gl;
    this._clear(this.acc, 0, 0, 0, 0);
    for (const tt of times) {
      this.render(project, tt, { present: false, fxT: t });
      this._drawLayer(this.out.tex, this.w, this.h, { ...IDENT, opacity: 100 / times.length }, this.acc, 'add', false);
    }
    // back into the 8-bit output (alpha stays at the opaque 1 it was cleared to)
    this._clear(this.out, 0, 0, 0, 1);
    gl.colorMask(true, true, true, false);
    this._drawLayer(this.acc.tex, this.w, this.h, IDENT, this.out, null, false);
    gl.colorMask(true, true, true, true);
    if (present) this._present(this.out);
    return times.length;
  }

  // RGBA bytes of the last frame, bottom row first.
  readPixels(buf) {
    const gl = this.gl, n = this.w * this.h * 4;
    if (!buf || buf.length !== n) buf = new Uint8Array(n);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.out.fbo);
    gl.readPixels(0, 0, this.w, this.h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    return buf;
  }

  _gc() {
    for (const [id, r] of this.srcTex) if (this.frameNo - r.used > 600) { this.gl.deleteTexture(r.tex); this.srcTex.delete(id); }
    for (const [id, r] of this.text) if (this.frameNo - r.used > 600) this.text.delete(id);
  }
}
