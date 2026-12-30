/*
 * Where the film's frames come from: it downloads the packs (scripts/pack-film.mjs), keeps the
 * frames in them as files, and decodes the ones it is asked for. It runs in a background worker
 * (film.worker.ts), so neither the downloads nor the decoding ever hold up the page's scrolling;
 * where workers aren't available the page runs it itself.
 *
 * `gen` is the page's count of frame-set changes: answers about an older set are ignored there.
 */
export type ToSource =
  | { t: 'load'; i: number; url: string; start: number; urgent: boolean } // start: the clip's first frame in the film
  | { t: 'abort'; i: number }
  | { t: 'decode'; g: number }
  | { t: 'forget'; from: number; to: number }
  | { t: 'reset'; gen: number };
export type FromSource =
  | { t: 'have'; gen: number; frames: number[] }          // these frames can be decoded now
  | { t: 'done' | 'failed'; gen: number; i: number }      // a pack is all here, or didn't come
  | { t: 'frame'; gen: number; g: number; bmp?: ImageBitmap; data?: ArrayBuffer }; // data: it couldn't be decoded here

const TELL_EVERY = 40; // ms: news of arrived frames goes out in batches

export function createSource(post: (m: FromSource, transfer?: Transferable[]) => void) {
  let gen = 0;
  const files = new Map<number, Uint8Array>();
  const loads = new Map<number, AbortController>();
  let fresh: number[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tell = () => {
    clearTimeout(timer); timer = undefined;
    if (fresh.length) post({ t: 'have', gen, frames: fresh });
    fresh = [];
  };

  const load = async (i: number, url: string, start: number, urgent: boolean) => {
    const mine = gen, ctl = new AbortController();
    loads.set(i, ctl);
    const current = () => mine === gen && loads.get(i) === ctl;
    try {
      const r = await fetch(url, { signal: ctl.signal, priority: urgent ? 'high' : 'auto' } as RequestInit);
      if (!r.ok) throw new Error(String(r.status));
      let buf = new Uint8Array(1 << 18), have = 0;
      let rows: { g: number; at: number; end: number }[] | null = null;
      let next = 0;
      const room = (n: number) => { if (n > buf.length) { const b = new Uint8Array(Math.max(n, buf.length * 2)); b.set(buf.subarray(0, have)); buf = b; } };
      const take = (chunk: Uint8Array) => {
        room(have + chunk.length);
        buf.set(chunk, have); have += chunk.length;
        if (!rows) {
          const v = new DataView(buf.buffer);
          if (have < 4 || have < 4 + v.getUint32(0, true) * 8) return;
          let at = 4 + v.getUint32(0, true) * 8;
          rows = [];
          for (let p = 4; p < 4 + v.getUint32(0, true) * 8; p += 8) {
            rows.push({ g: start + v.getUint32(p, true), at, end: (at += v.getUint32(p + 4, true)) });
          }
          room(at);
        }
        for (; next < rows.length && rows[next].end <= have; next++) {
          const { g, at, end } = rows[next];
          files.set(g, buf.slice(at, end)); fresh.push(g);
        }
        if (fresh.length) timer ??= setTimeout(tell, TELL_EVERY);
      };
      if (r.body) {
        const reader = r.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (!current()) return;
          if (done) break;
          take(value);
        }
      } else {
        const whole = new Uint8Array(await r.arrayBuffer());
        if (!current()) return;
        take(whole);
      }
      const got = rows as { g: number }[] | null;
      if (!got || next < got.length) throw new Error('short pack');
      loads.delete(i); tell();
      post({ t: 'done', gen, i });
    } catch {
      if (!current()) return; // called off, not failed
      loads.delete(i); tell();
      post({ t: 'failed', gen, i });
    }
  };

  const decode = async (g: number) => {
    const mine = gen, file = files.get(g);
    if (!file) { post({ t: 'frame', gen, g }); return; }
    try {
      const bmp = await createImageBitmap(new Blob([file as BlobPart], { type: 'image/webp' }));
      post({ t: 'frame', gen: mine, g, bmp }, [bmp]);
    } catch {
      const data = file.slice().buffer;
      post({ t: 'frame', gen: mine, g, data }, [data]);
    }
  };

  return (m: ToSource) => {
    switch (m.t) {
      case 'load': void load(m.i, m.url, m.start, m.urgent); break;
      case 'abort': loads.get(m.i)?.abort(); loads.delete(m.i); break;
      case 'decode': void decode(m.g); break;
      case 'forget': for (const g of files.keys()) if (g >= m.from && g <= m.to) files.delete(g); break;
      case 'reset': gen = m.gen; loads.forEach((c) => c.abort()); loads.clear(); files.clear(); fresh = []; break;
    }
  };
}
