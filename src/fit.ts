// Minimal, dependency-free reader for Garmin's original activity download (a ZIP holding one .FIT file).
// Decodes only what running splits need: lap (19) and record (20) messages.

const FIT_EPOCH_MS = Date.UTC(1989, 11, 31, 0, 0, 0);

export class FitError extends Error {}

/** Returns the .FIT bytes: unzips Garmin's download, or passes through a bare .FIT file. */
export async function extractFit(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.length > 12 && String.fromCharCode(...bytes.subarray(8, 12)) === ".FIT") return bytes;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 22 || dv.getUint32(0, true) !== 0x04034b50) throw new FitError("Download is neither a ZIP nor a FIT file");

  // Find the end-of-central-directory record, then walk the central directory for the .fit entry.
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new FitError("ZIP directory not found");
  const entries = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  for (let n = 0; n < entries; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const compSize = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (!/\.fit$/i.test(name)) continue;
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    const data = bytes.subarray(start, start + compSize);
    if (method === 0) return data;
    if (method !== 8) throw new FitError(`Unsupported ZIP compression ${method}`);
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  throw new FitError("No .FIT file in the download");
}

type Msg = Record<number, number>;
interface Def { global: number; little: boolean; fields: [number, number, number][]; devSize: number }

const SIZE: Record<number, number> = { 0x00: 1, 0x01: 1, 0x02: 1, 0x0a: 1, 0x0d: 1, 0x83: 2, 0x84: 2, 0x8b: 2, 0x85: 4, 0x86: 4, 0x8c: 4, 0x88: 4, 0x89: 8 };

function readValue(dv: DataView, off: number, base: number, little: boolean): number | null {
  switch (base) {
    case 0x00: case 0x02: case 0x0d: { const v = dv.getUint8(off); return v === 0xff ? null : v; }
    case 0x0a: { const v = dv.getUint8(off); return v === 0 ? null : v; }
    case 0x01: { const v = dv.getInt8(off); return v === 0x7f ? null : v; }
    case 0x84: { const v = dv.getUint16(off, little); return v === 0xffff ? null : v; }
    case 0x8b: { const v = dv.getUint16(off, little); return v === 0 ? null : v; }
    case 0x83: { const v = dv.getInt16(off, little); return v === 0x7fff ? null : v; }
    case 0x86: { const v = dv.getUint32(off, little); return v === 0xffffffff ? null : v; }
    case 0x8c: { const v = dv.getUint32(off, little); return v === 0 ? null : v; }
    case 0x85: { const v = dv.getInt32(off, little); return v === 0x7fffffff ? null : v; }
    case 0x88: { const v = dv.getFloat32(off, little); return Number.isFinite(v) ? v : null; }
    case 0x89: { const v = dv.getFloat64(off, little); return Number.isFinite(v) ? v : null; }
    default: return null;
  }
}

/** Decodes lap and record messages from a .FIT file. */
export function decodeFit(fit: Uint8Array): { laps: Msg[]; records: Msg[] } {
  const dv = new DataView(fit.buffer, fit.byteOffset, fit.byteLength);
  const headerSize = dv.getUint8(0);
  const end = Math.min(fit.length, headerSize + dv.getUint32(4, true));
  const defs = new Map<number, Def>();
  const laps: Msg[] = [], records: Msg[] = [];
  let lastTs = 0;
  let p = headerSize;
  while (p < end) {
    const h = dv.getUint8(p++);
    if (h & 0x80) {
      // Compressed-timestamp data message.
      const def = defs.get((h >> 5) & 0x3);
      if (!def) throw new FitError("Missing definition");
      const off = h & 0x1f;
      let ts = (lastTs & ~0x1f) + off;
      if (off < (lastTs & 0x1f)) ts += 0x20;
      lastTs = ts;
      p = readData(dv, p, def, laps, records, ts).p;
      continue;
    }
    const local = h & 0x0f;
    if (h & 0x40) {
      const little = dv.getUint8(p + 1) === 0;
      const global = dv.getUint16(p + 2, little);
      const n = dv.getUint8(p + 4);
      p += 5;
      const fields: [number, number, number][] = [];
      for (let i = 0; i < n; i++, p += 3) fields.push([dv.getUint8(p), dv.getUint8(p + 1), dv.getUint8(p + 2)]);
      let devSize = 0;
      if (h & 0x20) {
        const nd = dv.getUint8(p++);
        for (let i = 0; i < nd; i++, p += 3) devSize += dv.getUint8(p + 1);
      }
      defs.set(local, { global, little, fields, devSize });
    } else {
      const def = defs.get(local);
      if (!def) throw new FitError("Missing definition");
      const r = readData(dv, p, def, laps, records, null);
      p = r.p;
      if (r.ts != null) lastTs = r.ts;
    }
  }
  return { laps, records };
}

function readData(dv: DataView, p: number, def: Def, laps: Msg[], records: Msg[], ts: number | null): { p: number; ts: number | null } {
  const keep = def.global === 19 || def.global === 20;
  const m: Msg = {};
  let own: number | null = null;
  for (const [num, size, base] of def.fields) {
    const b = base & 0x9f;
    const s = SIZE[b];
    if (num === 253 && size === 4) own = readValue(dv, p, 0x86, def.little);
    if (keep && s && size >= s) { const v = readValue(dv, p, b, def.little); if (v != null) m[num] = v; }
    p += size;
  }
  p += def.devSize;
  if (keep) {
    if (ts != null && m[253] == null) m[253] = ts;
    (def.global === 19 ? laps : records).push(m);
  }
  return { p, ts: own };
}

const r1 = (x: number) => Math.round(x * 10) / 10;
const r2 = (x: number) => Math.round(x * 100) / 100;
const altOf = (m: Msg) => (m[78] != null ? m[78] / 5 - 500 : m[2] != null ? m[2] / 5 - 500 : null);

/** Laps as recorded by the watch, plus per-km splits computed from every record. */
// Garmin stamina in record messages (undocumented, verified against activity summaries): 138 = available stamina (%), 137 = potential stamina (%).
const ST_NOW = 138, ST_POT = 137;
// Running dynamics (HRM 600 / HRM-Pro / RD pod). Record fields: 39 vertical oscillation (mm×10), 41 ground contact time (ms×10),
// 83 vertical ratio (%×100), 84 GCT balance (% left ×100), 85 step length (mm×10). Lap averages: 77, 79, 118, 119, 120.
// Also verified against Garmin Connect charts: 146 step speed loss (cm/s×100), 147 step speed loss % (×100), 90 performance condition.
const RD = { vo: 39, gct: 41, vr: 83, bal: 84, step: 85, ssl: 146, sslp: 147, pc: 90 } as const;
const RD_LAP = { vo: 77, gct: 79, vr: 118, bal: 119, step: 120 } as const; // no verified lap fields for ssl/pc: averaged from records
type RdAcc = Record<keyof typeof RD, number[]>;
const rdNew = (): RdAcc => ({ vo: [0, 0], gct: [0, 0], vr: [0, 0], bal: [0, 0], step: [0, 0], ssl: [0, 0], sslp: [0, 0], pc: [0, 0] });
function rdExtra(get: (k: keyof typeof RD) => number | null) {
  const s = get("ssl"), p = get("sslp"), pc = get("pc");
  return {
    ssl: s != null ? r1(s / 100) : null,                       // cm/s
    sslPct: p != null ? r2(p / 100) : null,                    // %
    perfCond: pc != null ? Math.round(pc) : null,              // about % of VO2max, 0 = normal
  };
}
// Performance condition can be 0 or negative; the other fields use 0 for "no reading".
const rdValid = (k: string, v: number | undefined): v is number => v != null && (k === "pc" || v > 0);
function rdOut(get: (k: keyof typeof RD) => number | null) {
  const vo = get("vo"), gct = get("gct"), vr = get("vr"), bal = get("bal"), st = get("step");
  if (vo == null && gct == null && vr == null && bal == null) return { gct: null, gctBal: null, vo: null, vr: null, strideCm: st != null ? r1(st / 100) : null };
  return {
    gct: gct != null ? Math.round(gct / 10) : null,            // ms
    gctBal: bal != null ? r1(bal / 100) : null,                // % left foot
    vo: vo != null ? r1(vo / 100) : null,                      // cm
    vr: vr != null ? r1(vr / 100) : null,                      // %
    strideCm: st != null ? r1(st / 100) : null,                // cm
  };
}
const INTENSITY: Record<number, string> = { 0: "active", 1: "rest", 2: "warmup", 3: "cooldown", 4: "recovery", 5: "interval", 6: "other" };

/** Per-field stats over record messages, to verify undocumented fields such as stamina. */
function probeRecords(recs: Msg[]) {
  const st: Record<number, { n: number; first: number; last: number; min: number; max: number }> = {};
  for (const r of recs) for (const k in r) {
    const v = r[+k]; const f = st[+k];
    if (!f) st[+k] = { n: 1, first: v, last: v, min: v, max: v };
    else { f.n++; f.last = v; if (v < f.min) f.min = v; if (v > f.max) f.max = v; }
  }
  return st;
}

export function runSplits(fit: Uint8Array, opts: { timeline?: boolean; step?: number; probe?: boolean } = {}) {
  const { laps, records } = decodeFit(fit);

  const lapAvg = (i: number) => {
    const from = laps[i][2], to = laps[i + 1]?.[2] ?? Infinity;
    const inLap = from == null ? [] : records.filter((r) => r[253] >= from && r[253] < to);
    return (k: keyof typeof RD) => {
      const v = inLap.map((r) => r[RD[k]]).filter((x) => rdValid(k, x));
      return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
    };
  };
  const lapOut = laps.map((l, i) => {
    const dist = (l[9] ?? 0) / 100, t = (l[8] ?? l[7] ?? 0) / 1000;
    const sp = l[110] ?? l[13];
    return {
      lap: i + 1,
      km: r2(dist / 1000),
      timeS: Math.round(t),
      paceS: dist > 0 ? Math.round(t / (dist / 1000)) : sp ? Math.round(1e6 / sp) : null,
      hr: l[15] ?? null, maxHr: l[16] ?? null,
      power: l[19] ?? null,
      cadence: l[17] != null ? l[17] * 2 : null,
      ascent: l[21] ?? null,
      temp: l[50] ?? null,
      start: l[2] != null ? new Date(FIT_EPOCH_MS + l[2] * 1000).toISOString() : null,
      // Workout structure: lap intensity (FIT field 23) and the workout step it belongs to (field 71).
      intensity: l[23] != null ? (INTENSITY[l[23]] ?? String(l[23])) : null,
      stepIndex: l[71] ?? null,
      ...rdOut((k) => l[RD_LAP[k as keyof typeof RD_LAP]] ?? null),
      ...rdExtra(lapAvg(i)),
    };
  });

  // Per-km splits from records, time-weighted. Gaps over 30 s count as pauses.
  const recs = records.filter((r) => r[253] != null && r[5] != null).sort((a, b) => a[253] - b[253]);
  const km: Record<string, number | string | null>[] = [];
  let seg = { t: 0, d0: recs.length ? recs[0][5] / 100 : 0, hr: [0, 0], pw: [0, 0], cad: [0, 0], tmp: [0, 0], up: 0, st0: null as number | null, st1: null as number | null, pot1: null as number | null, rd: rdNew() };
  let next = 1000;
  const add = (acc: number[], v: number | undefined, w: number) => { if (v != null) { acc[0] += v * w; acc[1] += w; } };
  const avg = (acc: number[]) => (acc[1] ? acc[0] / acc[1] : null);
  const close = (dEnd: number, label: string) => {
    const d = dEnd - seg.d0;
    if (d < 50 || seg.t <= 0) return;
    const hr = avg(seg.hr), pw = avg(seg.pw), cad = avg(seg.cad), tmp = avg(seg.tmp);
    km.push({
      km: label, distKm: r2(d / 1000), timeS: Math.round(seg.t), paceS: Math.round(seg.t / (d / 1000)),
      hr: hr != null ? Math.round(hr) : null, power: pw != null ? Math.round(pw) : null,
      cadence: cad != null ? Math.round(cad * 2) : null, temp: tmp != null ? r1(tmp) : null, ascent: Math.round(seg.up),
      staminaStart: seg.st0, staminaEnd: seg.st1, potentialEnd: seg.pot1,
      ...rdOut((k) => avg(seg.rd[k])),
      ...rdExtra((k) => avg(seg.rd[k])),
    });
  };
  const addRd = (acc: RdAcc, r: Msg, w: number) => { for (const k in RD) { const v = r[RD[k as keyof typeof RD]]; if (rdValid(k, v)) add(acc[k as keyof typeof RD], v, w); } };
  for (let i = 1; i < recs.length; i++) {
    const a = recs[i - 1], b = recs[i];
    const dt = b[253] - a[253];
    if (dt <= 0) continue;
    const moving = dt <= 30;
    const da = a[5] / 100, db = b[5] / 100;
    const altA = altOf(a), altB = altOf(b);
    let tA = 0;
    // A record pair may cross one or more km marks: split its time at each crossing.
    while (db >= next && next > da) {
      const f = (next - da) / (db - da);
      const w = moving ? dt * f - tA : 0;
      seg.t += w; add(seg.hr, b[3], w); add(seg.pw, b[7], w); add(seg.cad, b[4], w); add(seg.tmp, b[13], w); addRd(seg.rd, b, w);
      tA += w;
      if (b[ST_NOW] != null) { if (seg.st0 == null) seg.st0 = a[ST_NOW] ?? b[ST_NOW]; seg.st1 = b[ST_NOW]; }
      if (b[ST_POT] != null) seg.pot1 = b[ST_POT];
      close(next, String(next / 1000));
      seg = { t: 0, d0: next, hr: [0, 0], pw: [0, 0], cad: [0, 0], tmp: [0, 0], up: 0, st0: b[ST_NOW] ?? null, st1: null, pot1: null, rd: rdNew() };
      next += 1000;
    }
    const w = moving ? dt - tA : 0;
    if (b[ST_NOW] != null) { if (seg.st0 == null) seg.st0 = a[ST_NOW] ?? b[ST_NOW]; seg.st1 = b[ST_NOW]; }
    if (b[ST_POT] != null) seg.pot1 = b[ST_POT];
    seg.t += w; add(seg.hr, b[3], w); add(seg.pw, b[7], w); add(seg.cad, b[4], w); add(seg.tmp, b[13], w); addRd(seg.rd, b, w);
    if (altA != null && altB != null && altB > altA) seg.up += altB - altA;
  }
  if (recs.length) {
    const last = recs[recs.length - 1][5] / 100;
    close(last, r2(last / 1000).toString());
  }

  const temps = recs.map((r) => r[13]).filter((v): v is number => v != null);
  const timeline = opts.timeline ? buildTimeline(recs, opts.step ?? 10) : undefined;
  const sNow = recs.map((r) => r[ST_NOW]).filter((v): v is number => v != null);
  const sPot = recs.map((r) => r[ST_POT]).filter((v): v is number => v != null);
  return {
    ...(timeline ? { timeline } : {}),
    ...(opts.probe ? { probe: probeRecords(recs) } : {}),
    stamina: sNow.length ? { start: sNow[0], end: sNow[sNow.length - 1], min: Math.min(...sNow), potentialEnd: sPot.length ? sPot[sPot.length - 1] : null } : null,
    laps: lapOut,
    kmSplits: km,
    temperature: temps.length ? { min: Math.min(...temps), max: Math.max(...temps), avg: r1(temps.reduce((x, y) => x + y, 0) / temps.length) } : null,
    note: "paceS is seconds per km. kmSplits come from every record (km marks by distance); laps are the watch's own laps (intensity = warmup/active/rest/cooldown, stepIndex = workout step). timeline rows are [km, tInKm s, paceS, hr, power, cadence spm, temp, stamina %], one per step seconds of moving time. staminaStart/End are Garmin stamina (%) at the start/end of each km. Running dynamics (laps and kmSplits, needs HRM 600/HRM-Pro/RD pod, else null): gct = ground contact time ms, gctBal = % on left foot (50 = even), vo = vertical oscillation cm, vr = vertical ratio %, strideCm = stride length cm, ssl = step speed loss cm/s, sslPct = step speed loss % of speed (lower is better), perfCond = average performance condition (0 = normal, about % of VO2max; null in the first ~6 min).",
  };
}

/** Moving-time samples every `step` seconds, tagged with the km they fall in and time since that km began. */
function buildTimeline(recs: Msg[], step: number): (number | null)[][] {
  const out: (number | null)[][] = [];
  let bin = { t: 0, d: 0, hr: [0, 0], pw: [0, 0], cad: [0, 0], tmp: [0, 0], st: null as number | null };
  let kmIdx = 1, kmStart = 0, tMoving = 0;
  const add = (acc: number[], v: number | undefined, w: number) => { if (v != null) { acc[0] += v * w; acc[1] += w; } };
  const avg = (acc: number[]) => (acc[1] ? Math.round(acc[0] / acc[1]) : null);
  const flush = () => {
    if (bin.t <= 0) return;
    out.push([kmIdx, Math.round(tMoving - kmStart), bin.d > 0 ? Math.round(bin.t / (bin.d / 1000)) : null,
      avg(bin.hr), avg(bin.pw), bin.cad[1] ? Math.round((bin.cad[0] / bin.cad[1]) * 2) : null, avg(bin.tmp), bin.st]);
    bin = { t: 0, d: 0, hr: [0, 0], pw: [0, 0], cad: [0, 0], tmp: [0, 0], st: null };
  };
  for (let i = 1; i < recs.length; i++) {
    const a = recs[i - 1], b = recs[i];
    const dt = b[253] - a[253];
    if (dt <= 0 || dt > 30) continue;
    const dd = Math.max(0, (b[5] - a[5]) / 100);
    const k = Math.floor((b[5] / 100) / 1000) + 1;
    if (k !== kmIdx) { flush(); kmIdx = k; kmStart = tMoving; }
    bin.t += dt; bin.d += dd; tMoving += dt;
    add(bin.hr, b[3], dt); add(bin.pw, b[7], dt); add(bin.cad, b[4], dt); add(bin.tmp, b[13], dt);
    if (b[ST_NOW] != null) bin.st = b[ST_NOW];
    if (bin.t >= step) flush();
  }
  flush();
  return out;
}
