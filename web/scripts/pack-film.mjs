// Bundles the film's frames into packs, so a phone asks for a few dozen files instead of thousands.
//
// Each frame used to be its own download, and each download waits for a round trip to the server
// (0.2 to 0.5 seconds on a phone), so frames arrived slower than the film plays. A pack carries
// many frames in one streamed file: the wait happens once, and frames are usable as they arrive.
//
// Every clip is cut into packs of three kinds, each covering a stretch of the film (KINDS, below):
//   a0, a1 ...  every fourth frame, and the clip's last
//   b0, b1 ...  the frames halfway between those
//   c0, c1 ...  the rest
//
// Runs before `next build` and `next dev`. The packs are build output (not in git); their address
// carries a hash of the frames, so they can be cached for good. src/lib/film-packs.json lists them.
//
// Pack layout, little-endian: count (u32), then per frame its number in the clip and its size in
// bytes (u32, u32), then the frames' WebP files one after another in the same order.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(root, 'public/media/film/v3');
const OUT = join(root, 'public/media/film/packs');
const LIST = join(root, 'src/lib/film-packs.json');
const COUNTS = JSON.parse(readFileSync(join(root, 'src/lib/film-frames.json'), 'utf8'));
const SETS = { p: 'p', d: 'd', hd: 'hd', uhd: 'uhd-v3' };
const kindOf = (f, count) => (f % 4 === 0 || f === count - 1 ? 'a' : f % 4 === 2 ? 'b' : 'c');
const KINDS = { a: 96, b: 96, c: 48 }; // frames of film per pack; the same numbers are in components/FilmStage.tsx
const LAYOUT = `2/${JSON.stringify(KINDS)}`; // part of the hash: change it when the pack layout changes

function pack(frames, files) {
  const head = Buffer.alloc(4 + frames.length * 8);
  head.writeUInt32LE(frames.length, 0);
  frames.forEach((f, i) => { head.writeUInt32LE(f, 4 + i * 8); head.writeUInt32LE(files[f].length, 8 + i * 8); });
  return Buffer.concat([head, ...frames.map((f) => files[f])]);
}

const began = Date.now();
const list = {};
let made = 0;
for (const [set, dir] of Object.entries(SETS)) {
  list[set] = {};
  mkdirSync(join(OUT, set), { recursive: true });
  for (const [clip, count] of Object.entries(COUNTS)) {
    const files = Array.from({ length: count }, (_, f) => readFileSync(join(SRC, dir, clip, `f_${String(f + 1).padStart(3, '0')}.webp`)));
    const hash = createHash('sha256').update(LAYOUT);
    for (const b of files) hash.update(b);
    const name = `${clip}-${hash.digest('hex').slice(0, 10)}`;
    list[set][clip] = name;
    const to = join(OUT, set, name);
    if (existsSync(to)) continue;
    // written beside and moved into place, so a stopped run never leaves half a clip
    const tmp = `${to}.tmp`;
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp);
    const all = Array.from({ length: count }, (_, f) => f);
    for (const [kind, span] of Object.entries(KINDS)) {
      for (let s = 0; s * span < count; s++) {
        // a stretch at the very end may have no frames of a kind: its pack is empty, not missing
        writeFileSync(join(tmp, `${kind}${s}.bin`), pack(all.filter((f) => kindOf(f, count) === kind && Math.floor(f / span) === s), files));
      }
    }
    renameSync(tmp, to);
    made++;
  }
  // packs of frames that have since been redrawn
  const keep = new Set(Object.values(list[set]));
  for (const d of readdirSync(join(OUT, set))) if (!keep.has(d)) rmSync(join(OUT, set, d), { recursive: true, force: true });
}
const json = `${JSON.stringify(list, null, 1)}\n`;
if (!existsSync(LIST) || readFileSync(LIST, 'utf8').replace(/\r\n/g, '\n') !== json) writeFileSync(LIST, json);
console.log(`film packs: ${made} clip(s) packed, ${((Date.now() - began) / 1000).toFixed(1)} s`);
