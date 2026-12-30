'use client';

import { useRef } from 'react';
import Link from 'next/link';
import { gsap, ScrollTrigger, useGSAP, prefersReducedMotion } from '@/lib/gsap';
import { CLIPS, FOUNDED, type Clip } from '@/lib/film';
import { whenReady } from '@/lib/ready';
import { scrollPageTo } from '@/lib/scroll';
import FRAME_COUNTS from '@/lib/film-frames.json';
import PACK_DIRS from '@/lib/film-packs.json';
import { createSource, type FromSource, type ToSource } from '@/lib/film-source';

const FADE = 0.12;       // screen-heights over which one clip dissolves into the first frame of the next
const CARD_FADE = 0.18;  // screen-heights for a card to fade in or out
const yearsSinceFounding = () => new Date().getFullYear() - FOUNDED;

const offsets: number[] = [];
let total = 0;
for (const c of CLIPS) { offsets.push(total); total += c.weight; }
const CHAPTERS = CLIPS.map((c, i) => ({ label: c.chapter, at: offsets[i] })).filter((c) => c.label) as { label: string; at: number }[];

// The film's frames (film/encode_frames.sh). The folder is versioned because it is cached for a year.
const FRAMES_BASE = '/media/film/v3';
const SETS = {
  p: { w: 608, h: 1080, ahead: 12, behind: 3, keep: 15 },  // phones held upright: the centre of the frame
  d: { w: 1280, h: 720, ahead: 8, behind: 3, keep: 11 },   // laptops, tablets, slower connections
  hd: { w: 1920, h: 1080, ahead: 6, behind: 2, keep: 8 },  // large screens on a good connection
  // the sharp set (film/encode_sharp.sh), for screens with more pixels than the others carry
  uhd: { w: 2560, h: 1440, ahead: 5, behind: 2, keep: 7 }, // Retina laptops, 4K monitors
} as const;
type SetName = keyof typeof SETS;
// the sharp set's folder carries its own version: it was re-encoded from the upscaled clips
const SET_DIR: Record<SetName, string> = { p: 'p', d: 'd', hd: 'hd', uhd: 'uhd-v3' };
// frames are cached for a year; the painted beat has been redrawn (the phone framing of the lab painting, then a
// surgical mask in the vessel painting), so its frames carry a version
const frameUrl = (set: SetName, folder: string, f: number) => `${FRAMES_BASE}/${SET_DIR[set]}/${folder}/f_${String(f + 1).padStart(3, '0')}.webp${folder === 'painted' ? '?v=3' : ''}`;

// every frame of the film on one line: clip k owns START[k] .. START[k] + COUNT[k] - 1
const COUNT = CLIPS.map((c) => (FRAME_COUNTS as Record<string, number>)[c.frames] ?? 1);
const START: number[] = [];
let FRAMES = 0;
for (const n of COUNT) { START.push(FRAMES); FRAMES += n; }
const CLIP_OF = new Uint8Array(FRAMES);
COUNT.forEach((n, k) => CLIP_OF.fill(k, START[k], START[k] + n));

// The frames travel in packs (scripts/pack-film.mjs), each one download that streams in, so the wait
// for the server happens once per pack rather than once per frame. There are three kinds: every
// fourth frame, the ones halfway between those, and the rest. The spans match the script's.
const KINDS = [{ id: 'a', span: 96 }, { id: 'b', span: 96 }, { id: 'c', span: 48 }];
type Pack = { k: number; kind: number; from: number; to: number; file: string };
const PACKS: Pack[] = [];
COUNT.forEach((n, k) => KINDS.forEach(({ id, span }, kind) => {
  for (let s = 0; s * span < n; s++) {
    PACKS.push({ k, kind, from: START[k] + s * span, to: START[k] + Math.min(n, (s + 1) * span) - 1, file: `${id}${s}.bin` });
  }
}));
const packUrl = (set: SetName, p: Pack) => `/media/film/packs/${set}/${(PACK_DIRS as Record<SetName, Record<string, string>>)[set][CLIPS[p.k].frames]}/${p.file}`;

const MAX_FETCH = 3;     // packs downloading at once
// Frames decoding at once. Safari answers a worker slowly but takes many at a time: ten at once decode
// 250 frames a second there, one at a time 20. On the page itself each one holds up scrolling, so few.
const MAX_DECODE = 10, MAX_DECODE_HERE = 3;
const FAST = 45;         // frames a second beyond which the in-between frames go by unseen

/**
 * The whole film in one pinned stage, drawn on one canvas. Scrolling moves a playhead along the
 * film's frames; the canvas shows the two frames either side of it, blended, so slow camera moves
 * stay smooth, and each clip dissolves into the first frame of the next (the frames match, so the
 * joins don't show). Cards fade in and out over the picture.
 *
 * Frames are stills rather than video because scrubbing a video depends on the browser's decoder:
 * seeks stall on Android and in Safari, and browsers cap how many videos may decode at once.
 * Frames download in packs, nearest the playhead first and coarse before fine, so a jump always
 * has something close to show. A background worker downloads and decodes them (lib/film-source.ts),
 * so scrolling never waits for a picture, and only the few around the playhead are held decoded.
 * It plays on every device; with reduced motion its cards fade in place rather than rise.
 */
export function FilmStage() {
  const root = useRef<HTMLElement>(null);

  useGSAP(() => {
    const el = root.current!;
    const years = el.querySelector<HTMLElement>('.heritage-years');
    if (years) years.textContent = String(yearsSinceFounding());
    const layers = gsap.utils.toArray<HTMLElement>('.film-layer', el);

    // The film plays on scroll on every device. Asking for less motion (which many phones, laptops
    // and in-app browsers report by default) only makes it gentler: cards fade in place instead of
    // rising, since the picture itself only ever moves as far as the visitor scrolls it.
    const gentle = prefersReducedMotion();

    const canvas = el.querySelector<HTMLCanvasElement>('.film-canvas')!;
    const poster = el.querySelector<HTMLImageElement>('.film-poster');
    const scrimLight = el.querySelector<HTMLElement>('.film-scrim-light');
    const scrimDark = el.querySelector<HTMLElement>('.film-scrim:not(.film-scrim-light)');
    const ctx = canvas.getContext('2d', { alpha: false });
    // no canvas: the opening still stays, and the cards still play over it

    const net = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    let capped = 0; // how many steps down the connection has forced: 1 no sharp set, 2 not full HD either
    const LIGHTER: Partial<Record<SetName, SetName>> = { uhd: 'hd', hd: 'd' };
    const pickSet = (): SetName => {
      const w = window.innerWidth, px = w * window.devicePixelRatio;
      const slow = net?.saveData || ['slow-2g', '2g', '3g'].includes(net?.effectiveType ?? '');
      const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8;
      if (w < 820 && window.innerHeight > w) return 'p';
      if (capped >= 2 || w < 1100 || px < 1700 || slow || memory < 4) return 'd';
      return !capped && px >= 2400 && memory >= 8 ? 'uhd' : 'hd';
    };

    type Frame = { img: CanvasImageSource; close: () => void };
    let set = pickSet();
    let gen = 0;                                 // bumped when the frame set changes; stale results are dropped
    const state = new Uint8Array(FRAMES);        // 0 not here, 2 downloaded, 3 can't be decoded
    const packState = new Uint8Array(PACKS.length); // 0 not loaded, 1 downloading, 2 downloaded, 3 failed
    const tries = new Uint8Array(PACKS.length);
    const loads = new Set<number>();             // the packs downloading now
    const cache = new Map<number, Frame>();      // decoded frames around the playhead
    const decoding = new Map<number, number>();  // frames being decoded, and when each was asked for
    let decodeTime = 0.05;                       // seconds a decoded frame takes to come back, lately
    let head = 0;        // the playhead, in frames along the whole film (fractional)
    let dir = 1;         // which way it last moved
    let clip = 0;        // the clip the playhead is in
    let fade = 0;        // 0-1: how far this clip has dissolved into the next
    let started = false; // the visitor has scrolled
    let awake = true;    // the stage is on screen
    let dirty = true;
    let lastKey = '';
    let painted = false;
    let speed = 0;       // how fast the playhead is moving, in frames a second
    let movedAt = 0;     // when it last moved
    let snap = 1;        // 0 while moving (frames blend), 1 at rest (one crisp frame)
    let idle = true;     // the loader has been told the playhead stopped
    const arrivals: number[] = []; // when the last second's frames arrived

    canvas.width = SETS[set].w; canvas.height = SETS[set].h;
    let slowSince = 0;

    const frameOf = (bmp: ImageBitmap): Frame => ({ img: bmp, close: () => bmp.close() });
    // browsers without createImageBitmap, or that can't use it on this image
    const viaImage = async (data: ArrayBuffer): Promise<Frame> => {
      const url = URL.createObjectURL(new Blob([data], { type: 'image/webp' }));
      const img = new Image();
      img.decoding = 'async';
      img.src = url;
      try { await img.decode(); } catch (e) { URL.revokeObjectURL(url); throw e; }
      return { img, close: () => URL.revokeObjectURL(url) };
    };
    const arrived = (g: number, mine: number, fr: Frame | null) => {
      if (mine !== gen) { fr?.close(); return; }
      decodeTime = decodeTime * 0.8 + Math.min(0.6, (performance.now() - (decoding.get(g) ?? performance.now())) / 1000) * 0.2;
      decoding.delete(g);
      if (!fr) state[g] = 3; // its neighbours stand in for it
      else if (!awake) { fr.close(); return; }
      else { cache.get(g)?.close(); cache.set(g, fr); dirty = true; }
      decodeNear();
    };
    const onNews = (m: FromSource) => {
      if (m.gen !== gen) { if (m.t === 'frame') m.bmp?.close(); return; }
      if (m.t === 'frame') {
        if (m.bmp) arrived(m.g, m.gen, frameOf(m.bmp));
        else if (m.data) viaImage(m.data).then((fr) => arrived(m.g, m.gen, fr), () => arrived(m.g, m.gen, null));
        else { decoding.delete(m.g); if (state[m.g] === 2) state[m.g] = 0; }
      } else if (m.t === 'have') {
        const now = performance.now();
        for (const g of m.frames) { if (state[g] === 0 && !gone(CLIP_OF[g])) state[g] = 2; arrivals.push(now); }
        decodeNear();
      } else if (loads.delete(m.i)) {
        packState[m.i] = m.t === 'done' ? 2 : 3;
        // try again shortly, a few times; a dropped connection gets a fresh start when it returns
        const { i } = m, mine = gen;
        if (m.t === 'failed' && ++tries[i] < 4) window.setTimeout(() => { if (mine === gen && packState[i] === 3) { packState[i] = 0; pump(); } }, 1000 * tries[i]);
        pump();
      }
    };
    let worker: Worker | null = null;
    let here: ((m: ToSource) => void) | null = null;
    // no worker, or it wouldn't start: the page does the work itself, from the top
    const goLocal = () => {
      worker?.terminate(); worker = null;
      here = createSource(onNews);
      const had = loads.size > 0;
      restart();
      if (had) pump();
    };
    const ask = (m: ToSource) => { if (here) here(m); else worker?.postMessage(m); };

    const releaseDecoded = () => { cache.forEach((f) => f.close()); cache.clear(); };

    // Decode the frames either side of the playhead, more ahead of it than behind. It works from
    // the frames that have arrived, however far apart: early on only every eighth may be there,
    // and the two nearest still bracket the playhead, so the picture can be blended between them.
    const decodeNear = () => {
      if (!awake || !ctx) return;
      const { ahead, behind, keep } = SETS[set];
      const have = (g: number) => state[g] === 2 || cache.has(g);
      const pick: number[] = [];
      // a fast playhead passes frames quicker than they decode: then only every second, fourth or
      // eighth is decoded, as many as this device keeps up with
      const moving = performance.now() - movedAt > 250 ? 0 : speed;
      const most = here ? MAX_DECODE_HERE : MAX_DECODE;
      let skip = moving > FAST ? 2 : 1;
      while (skip < 8 && moving * decodeTime > most * skip * 0.8) skip *= 2;
      // and it aims at where the playhead will be when the frames come back, or they'd arrive too late
      const aim = Math.min(FRAMES - 1, Math.max(0, head + dir * Math.min(72, moving * decodeTime)));
      const scan = (from: number, step: number, n: number) => {
        for (let g = from, d = 0; n > 0 && d < 240 && g >= 0 && g < FRAMES; g += step, d++) {
          if (have(g) && (skip === 1 || (g - START[CLIP_OF[g]]) % skip === 0 || cache.has(g))) { pick.push(g); n--; }
        }
      };
      const base = Math.floor(aim);
      if (dir >= 0) { scan(base + 1, 1, ahead); scan(base, -1, behind); }
      else { scan(base, -1, ahead); scan(base + 1, 1, behind); }
      pick.sort((a, b) => Math.abs(a - aim) - Math.abs(b - aim));
      // let go of frames the playhead has left behind, but never the nearest one: on a fast scroll
      // it is all there is to show until closer frames arrive
      let nearest = -1;
      for (const g of cache.keys()) if (nearest < 0 || Math.abs(g - head) < Math.abs(nearest - head)) nearest = g;
      for (const g of cache.keys()) if (g !== nearest && !pick.includes(g) && Math.abs(g - head) > keep) { cache.get(g)!.close(); cache.delete(g); }
      const want = pick.filter((g) => !cache.has(g) && !decoding.has(g));
      for (const g of want) {
        if (decoding.size >= most) break;
        decoding.set(g, performance.now());
        ask({ t: 'decode', g });
      }
    };

    // change frame set: everything loaded so far is dropped; the canvas keeps its picture until
    // the first frame of the new set is drawn
    const restart = () => {
      gen++;
      loads.clear(); releaseDecoded(); decoding.clear(); arrivals.length = 0; slowSince = 0;
      state.fill(0); packState.fill(0); tries.fill(0);
      ask({ t: 'reset', gen });
    };
    const useSet = (next: SetName) => {
      if (next === set) return;
      set = next;
      restart();
      lastKey = ''; dirty = true;
      pump();
    };

    // Download packs for the clip on screen, the one behind and those ahead: the ones the playhead is
    // in or about to reach first, and the coarse ones well ahead of the fine ones, so a jump or a fast
    // scroll has an even spread of frames at once and the gaps fill in after.
    const frugal = !!net?.saveData || ['slow-2g', '2g'].includes(net?.effectiveType ?? '');
    const pump = () => {
      if (!ctx) return;
      const now = performance.now();
      const v = now - movedAt > 250 ? 0 : speed;
      while (arrivals.length && now - arrivals[0] > 1000) arrivals.shift();
      // a heavy set that keeps arriving too slowly while the visitor scrolls: drop to the next lighter one
      const waiting = PACKS.some((p, i) => packState[i] === 1 && head >= p.from && head <= p.to);
      if (LIGHTER[set] && v > 0 && waiting && arrivals.length < 14) {
        if (!slowSince) slowSince = now;
        else if (now - slowSince > 1500) { capped += set === 'hd' ? 2 : 1; useSet(LIGHTER[set]!); return; }
      } else slowSince = 0;

      // frames are arriving slower than the film is being scrolled: get well ahead with every fourth
      // frame before filling in between them
      const starved = v > 0 && arrivals.length < v * 0.75;
      // how soon a pack is needed; Infinity when it isn't
      const need = (p: Pack) => {
        if (!started) return p.k === 0 && p.from === START[0] && !(p.kind && frugal) ? p.kind : Infinity;
        if (p.k < clip - 1 || p.k > clip + 3 - p.kind) return Infinity;
        const off = head < p.from ? (p.from - head) * dir : head > p.to ? (p.to - head) * dir : 0; // frames ahead (+) or behind (-)
        const d = off >= 0 ? off : -off * 2 + 60;
        if (p.kind === 0) return d / 4;
        if (p.kind === 1) return d / 1.5 + (starved ? 80 : 10);
        // the last quarter of the way to every frame: only near the playhead, and only when it is
        // slow enough for them to be seen
        return v > FAST || starved || d > 150 || frugal ? Infinity : d + 30;
      };
      // downloads for a part of the film the visitor has since left make way
      if (started) loads.forEach((i) => { const k = PACKS[i].k; if (k < clip - 1 || k > clip + 3) { loads.delete(i); packState[i] = 0; ask({ t: 'abort', i }); } });
      while (loads.size < MAX_FETCH) {
        let best = -1, bestNeed = Infinity;
        for (let i = 0; i < PACKS.length; i++) {
          if (packState[i] !== 0) continue;
          const n = need(PACKS[i]);
          if (n < bestNeed) { bestNeed = n; best = i; }
        }
        if (best < 0) return;
        const p = PACKS[best];
        loads.add(best); packState[best] = 1;
        ask({ t: 'load', i: best, url: new URL(packUrl(set, p), window.location.href).href, start: START[p.k], urgent: head >= p.from && head <= p.to });
      }
    };
    const onOnline = () => { for (let i = 0; i < PACKS.length; i++) if (packState[i] === 3) { packState[i] = 0; tries[i] = 0; } pump(); };

    // frames of clips far from the playhead are let go (the browser's cache still has their packs)
    const gone = (k: number) => k < clip - 2 || k > clip + 4;
    const forgetFar = () => {
      for (let k = 0; k < CLIPS.length; k++) {
        if (!gone(k)) continue;
        const from = START[k], to = from + COUNT[k] - 1;
        for (let g = from; g <= to; g++) if (state[g] === 2) state[g] = 0;
        ask({ t: 'forget', from, to });
      }
      PACKS.forEach((p, i) => { if (gone(p.k) && packState[i] === 2) packState[i] = 0; });
    };

    try {
      worker = new Worker(new URL('../lib/film.worker.ts', import.meta.url));
      worker.onmessage = (e: MessageEvent<FromSource>) => onNews(e.data);
      worker.onerror = goLocal;
    } catch { goLocal(); }

    const ease = (x: number) => x * x * (3 - 2 * x);
    const draw = () => {
      if (!ctx || !awake) return;
      const { w, h } = SETS[set];
      // the nearest decoded frames at or below the playhead and above it, within this clip
      const k0 = START[clip], k1 = k0 + COUNT[clip] - 1;
      let a = -1, b = -1, other = -1;
      for (const g of cache.keys()) {
        if (g < k0 || g > k1) { if (other < 0 || Math.abs(g - head) < Math.abs(other - head)) other = g; continue; }
        if (g <= head) { if (g > a) a = g; } else if (b < 0 || g < b) b = g;
      }
      let alpha = 0;
      if (a >= 0 && b >= 0) {
        // while the playhead moves, the picture is the two frames either side of it, mixed by how
        // far between them it is (at 24 frames a second the two are nearly alike, so this reads
        // as motion, not as a double image); once it rests, the picture settles on the nearer
        // frame alone, so a still picture is never a mix of two
        const x = (head - a) / (b - a);
        alpha = Math.round((x + ((x < 0.5 ? 0 : 1) - x) * snap) * 32) / 32;
      } else if (a < 0) { a = b >= 0 ? b : other; b = -1; }
      if (a < 0) return;
      if (alpha === 0) b = -1;
      else if (alpha === 1) { a = b; b = -1; alpha = 0; }
      const next = fade > 0 && clip < CLIPS.length - 1 && cache.has(START[clip + 1]) ? START[clip + 1] : -1;
      const over = next < 0 ? 0 : Math.round(ease(fade) * 32) / 32;
      const key = `${a}/${b}/${alpha}/${next}/${over}`;
      if (key === lastKey) return;
      try {
        // after a change of frame set the canvas is resized here, in the same step as the first
        // new frame is drawn, so the picture never blanks
        if (canvas.width !== w) { canvas.width = w; canvas.height = h; }
        ctx.globalAlpha = 1;
        ctx.drawImage(cache.get(a)!.img, 0, 0, w, h);
        if (b >= 0 && alpha > 0) { ctx.globalAlpha = alpha; ctx.drawImage(cache.get(b)!.img, 0, 0, w, h); }
        if (over > 0) { ctx.globalAlpha = over; ctx.drawImage(cache.get(next)!.img, 0, 0, w, h); }
        ctx.globalAlpha = 1;
        lastKey = key;
        if (!painted) {
          painted = true;
          canvas.style.visibility = 'visible';
          if (poster) poster.style.visibility = 'hidden';
        }
      } catch {
        // a frame that can't be drawn: leave what is on the canvas
      }
    };
    const tick = () => {
      const rest = performance.now() - movedAt;
      if (rest > 160 && snap < 1) { snap = Math.min(1, snap + 0.1); dirty = true; }
      if (rest > 300 && !idle) { idle = true; decodeNear(); pump(); } // stopped: fill in the frames that were skipped
      if (dirty) { dirty = false; draw(); }
    };
    gsap.ticker.add(tick);

    // t: the film's time, in screen-heights of scroll
    let light = -1;
    const setTime = (t: number) => {
      let k = 0;
      while (k < offsets.length - 1 && t >= offsets[k + 1]) k++;
      const c = CLIPS[k];
      const play = Math.min(1, Math.max(0, (t - offsets[k]) / (c.weight * (c.playShare ?? 1))));
      const to = START[k] + play * (COUNT[k] - 1);
      const whole = Math.round(to) !== Math.round(head);
      if (to !== head) {
        const now = performance.now();
        dir = to > head ? 1 : -1;
        speed = Math.min(240, speed * 0.7 + (Math.abs(to - head) / Math.max(8, now - movedAt)) * 1000 * 0.3);
        movedAt = now; snap = 0; idle = false;
      }
      head = to;
      fade = k < CLIPS.length - 1 ? Math.min(1, Math.max(0, (t - (offsets[k + 1] - FADE)) / FADE)) : 0;
      // the scrim under the cards follows the picture: dark frames get a dark one, bright frames a pale one
      const l = (c.light ? 1 : 0) * (1 - fade) + (CLIPS[k + 1]?.light ? 1 : 0) * fade;
      if (l !== light && scrimLight && scrimDark) {
        light = l;
        scrimLight.style.opacity = String(Math.round(l * 100) / 100);
        scrimDark.style.opacity = String(Math.round((1 - l) * 100) / 100);
      }
      if (t > 0.01) started = true; // a reload part-way down the film counts as having scrolled
      if (k !== clip) { clip = k; forgetFar(); pump(); }
      dirty = true;
      if (whole) { decodeNear(); pump(); }
    };

    const sleep = () => { awake = false; releaseDecoded(); };
    const wake = () => { if (awake) return; awake = true; lastKey = ''; dirty = true; decodeNear(); pump(); };

    // The film's time follows the scroll through two gentle lags in a row, so its speed changes
    // gradually as well as its position: nothing lurches when the scroll starts, stops or is
    // nudged. (An eased tween restarted on every scroll update, which is what a scrubbed
    // timeline does, pulses instead.) It is driven by the clock, so it feels the same on a
    // 60 Hz phone and a 165 Hz monitor.
    const tl = gsap.timeline({ paused: true, defaults: { ease: 'none' }, onUpdate: () => setTime(tl.time()) });
    const LAG = window.matchMedia('(pointer: coarse)').matches ? 0.09 : 0.1; // seconds, for each of the two lags
    let goal = 0, mid = 0, now = 0, clock = performance.now();
    const follow = () => {
      const t = performance.now();
      const dt = Math.min(0.1, (t - clock) / 1000);
      clock = t;
      if (Math.abs(goal - now) < 0.0002 && Math.abs(goal - mid) < 0.0002) { if (now !== goal) { now = mid = goal; tl.time(now); } return; }
      const k = 1 - Math.exp(-dt / LAG);
      mid += (goal - mid) * k;
      now += (mid - now) * k;
      tl.time(now);
    };
    gsap.ticker.add(follow, false, true); // ahead of the draw, so each frame is drawn at its own time
    ScrollTrigger.create({
      id: 'film', trigger: el, start: 'top top', end: () => `+=${window.innerHeight * total}`,
      pin: el.querySelector('.film-stage'), anticipatePin: 1,
      onUpdate: (self) => { goal = self.progress * total; },
      onRefresh: (self) => { goal = mid = now = self.progress * total; tl.time(now); },
      // past the film, its decoded frames are let go; the canvas keeps the last picture
      onLeave: sleep, onEnterBack: wake,
    });
    tl.set({}, {}, total); // the timeline spans the whole film

    layers.forEach((layer, i) => {
      const c = CLIPS[i];
      const o = offsets[i];
      const w = c.weight;

      layer.querySelectorAll<HTMLElement>('.card').forEach((card) => {
        const a = o + parseFloat(card.dataset.in ?? '0') * w;
        const b = o + parseFloat(card.dataset.out ?? '1') * w;
        if (a > o || i > 0) {
          gsap.set(card, { autoAlpha: 0 });
          tl.fromTo(card, { autoAlpha: 0, y: gentle ? 0 : 28 }, { autoAlpha: 1, y: 0, duration: CARD_FADE, ease: 'power2.out' }, Math.max(0, a));
        }
        if (!CLIPS[i].cards?.[Array.from(layer.querySelectorAll('.card')).indexOf(card)]?.hold) {
          tl.to(card, { autoAlpha: 0, y: gentle ? 0 : -18, duration: CARD_FADE, ease: 'power2.in' }, b - CARD_FADE);
        }
      });

      // 1921: the heritage type arrives one line at a time over the manuscripts, then the years count up
      if (c.heritage) {
        const lines = layer.querySelectorAll<HTMLElement>('.heritage-year, .heritage-lines li');
        const span = w * 0.8;
        const step = span / (lines.length + 1);
        const panel = layer.querySelector('.heritage');
        gsap.set(panel, { autoAlpha: 0 });
        tl.fromTo(panel, { autoAlpha: 0 }, { autoAlpha: 1, duration: CARD_FADE }, o);
        gsap.set(lines, { autoAlpha: 0, y: gentle ? 0 : 24 });
        lines.forEach((li, k) => tl.to(li, { autoAlpha: 1, y: 0, duration: step * 0.8, ease: 'power2.out' }, o + 0.1 + k * step));
        const count = { n: 0 };
        tl.to(count, {
          n: yearsSinceFounding(), duration: step * 1.2, ease: 'power1.out',
          onUpdate: () => { if (years) years.textContent = String(Math.round(count.n)); },
        }, o + 0.1 + (lines.length - 1) * step);
        tl.to(panel, { autoAlpha: 0, duration: CARD_FADE }, o + w - CARD_FADE);
      }
    });

    setTime(0);

    // The opening frames wait for the first-load veil to lift, so they never compete with the
    // page's own first paint; everything else waits for the first scroll or touch.
    const cancelReady = whenReady(pump);
    const onFirstInteraction = () => { started = true; pump(); };
    window.addEventListener('scroll', onFirstInteraction, { passive: true, once: true });
    window.addEventListener('touchstart', onFirstInteraction, { passive: true, once: true });
    window.addEventListener('pointerdown', onFirstInteraction, { passive: true, once: true });

    // a hidden tab gives its decoded frames back (phones close tabs that hold too much)
    const onVisibility = () => {
      if (document.hidden) sleep();
      else if (ScrollTrigger.getById('film')?.isActive || window.scrollY < window.innerHeight) wake();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', onOnline);

    // turning a phone, or resizing across a threshold, switches to the frame set that fits
    let resizeTimer = 0;
    const onResize = () => {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => useSet(pickSet()), 250);
    };
    window.addEventListener('resize', onResize);

    // arriving on a chapter link (/#leaf, say) goes straight to that chapter
    const hash = window.location.hash.slice(1);
    if (hash && hash !== 'destinations' && hash !== 'enquire') requestAnimationFrame(() => goToChapter(hash, false));

    return () => {
      gen++;
      ask({ t: 'reset', gen });
      worker?.terminate();
      cancelReady();
      gsap.ticker.remove(tick);
      gsap.ticker.remove(follow);
      window.clearTimeout(resizeTimer);
      window.removeEventListener('scroll', onFirstInteraction);
      window.removeEventListener('touchstart', onFirstInteraction);
      window.removeEventListener('pointerdown', onFirstInteraction);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibility);
      releaseDecoded();
    };
  }, { scope: root });

  const first = CLIPS[0].frames;
  return (
    <section className="film" id="film" aria-label="The Golden Thread, a film about AVVVS" ref={root}>
      <div className="film-stage">
        <div className="film-screen">
          {/* the film's first frame, in the page's HTML: it is what paints first, and the canvas takes over from the same picture */}
          <picture>
            <source media="(max-width: 819px) and (orientation: portrait)" srcSet={frameUrl('p', first, 0)} width={608} height={1080} />
            <source media="(min-width: 1100px)" srcSet={frameUrl('hd', first, 0)} width={1920} height={1080} />
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className="film-poster" src={frameUrl('d', first, 0)} width={1280} height={720} alt={CLIPS[0].alt} fetchPriority="high" decoding="async" />
          </picture>
          <canvas className="film-canvas" aria-hidden="true" />
          <div className="film-scrim" />
          <div className="film-scrim film-scrim-light" />
        </div>
        {/* first in the film's tab order: a way past all 27 screens of it, to the five ways to work with AVVVS */}
        <button type="button" className="film-skip" onClick={skipFilm}>Skip the film <span aria-hidden="true">↓</span></button>
        {CLIPS.map((clip) => <Layer key={clip.id} clip={clip} />)}
      </div>
    </section>
  );
}

// straight past the film to what follows it (a jump, not a glide: gliding would play the whole film)
function skipFilm() {
  const next = document.getElementById('destinations');
  if (!next) return;
  scrollPageTo(next.getBoundingClientRect().top + window.scrollY, false);
  next.setAttribute('tabindex', '-1');
  next.focus({ preventScroll: true });
}

function Layer({ clip }: { clip: Clip }) {
  return (
    <div className={`film-layer${clip.light ? ' film-layer-light' : ''}`} id={chapterId(clip)} data-clip={clip.id}>
      <div className="film-cards">
        {clip.cards?.map((c, k) => (
          <div key={k} className={['card', c.variant === 'hero' && 'card-hero', c.variant === 'center' && 'card-center', c.variant === 'right' && 'card-right'].filter(Boolean).join(' ')}
            data-in={c.in} data-out={c.out ?? 1}>
            {c.content}
          </div>
        ))}
        {clip.heritage && <HeritageType />}
      </div>
    </div>
  );
}

const chapterId = (clip: Clip) => ({ forest: 'forest', s03: 'leaf', s05: 'knowledge', s06: 'heritage', thread: 'thread', s09: 'medicine', factory: 'precision' } as Record<string, string>)[clip.id];

// The film keeps only the moment: the year, the family, the years since. The full story is on /our-history.
function HeritageType() {
  return (
    <div className="heritage" role="group" aria-labelledby="heritage-title">
      <h2 id="heritage-title" className="heritage-year"><span>1921</span> <span className="heritage-place">Kozhikode, Kerala</span></h2>
      <ol className="heritage-lines">
        <li><p>Founded by Kaloor Neelakandan Vaidyar as a vaidyasala for the people of Kozhikode, and carried by his family for four generations.</p></li>
        <li className="milestones">
          <span><b className="heritage-years" suppressHydrationWarning>{yearsSinceFounding()}</b> years of AVVVS</span>
          <Link className="heritage-more" href="/our-history">Our history</Link>
        </li>
      </ol>
    </div>
  );
}

const CHAPTER_IDS: Record<string, string> = { 'The forest': 'forest', 'The leaf': 'leaf', 'The manuscripts': 'knowledge', 'Since 1921': 'heritage', 'The formula': 'thread', 'The medicine': 'medicine', 'The standard': 'precision' };

/**
 * Scroll to a chapter of the pinned film by its id (#heritage etc). A plain anchor can't do this:
 * every chapter lives inside the one pinned stage. Returns false when the film isn't on this page.
 */
export function goToChapter(id: string, smooth = true): boolean {
  const st = ScrollTrigger.getById('film');
  const ch = CHAPTERS.find((c) => CHAPTER_IDS[c.label] === id);
  if (!st || !ch) return false;
  scrollPageTo(st.start + (ch.at / total) * (st.end - st.start) + 2, smooth);
  return true;
}
