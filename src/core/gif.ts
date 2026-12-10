/**
 * Minimal animated-GIF decoder: frames as full RGBA images with their start time.
 * Used to read Figma Motion exports at a given moment (the plugin API cannot move
 * the playhead, but it can export the timeline as a GIF).
 */

import type { Rgba } from "./png.js";

export interface GifFrame { time: number; delay: number; image: Rgba }

function lzw(data: Uint8Array, minCode: number, pixels: number): Uint8Array {
	const out = new Uint8Array(pixels);
	const clear = 1 << minCode, end = clear + 1;
	let size = minCode + 1, next = end + 1;
	const prefix = new Int32Array(4096), suffix = new Uint8Array(4096), lengths = new Int32Array(4096);
	for (let i = 0; i < clear; i++) { prefix[i] = -1; suffix[i] = i; lengths[i] = 1; }
	let bits = 0, acc = 0, pos = 0, prev = -1, o = 0;
	const stack = new Uint8Array(4097);
	while (o < pixels) {
		while (bits < size) { if (pos >= data.length) return out; acc |= data[pos++] << bits; bits += 8; }
		const code = acc & ((1 << size) - 1);
		acc >>>= size; bits -= size;
		if (code === clear) { size = minCode + 1; next = end + 1; prev = -1; continue; }
		if (code === end) break;
		let c = code, sp = 0;
		if (code >= next) { if (prev < 0) break; c = prev; } // KwKwK case: emit prev + first(prev)
		while (c >= 0 && sp < 4096) { stack[sp++] = suffix[c]; c = prefix[c]; }
		const first = stack[sp - 1];
		if (code >= next) { for (let i = sp; i > 0; i--) stack[i] = stack[i - 1]; stack[0] = first; sp++; }
		for (let i = sp - 1; i >= 0 && o < pixels; i--) out[o++] = stack[i];
		if (prev >= 0 && next < 4096) { prefix[next] = prev; suffix[next] = first; lengths[next] = lengths[prev] + 1; next++; if (next === 1 << size && size < 12) size++; }
		prev = code;
	}
	return out;
}

export function decodeGif(buf: Uint8Array): GifFrame[] {
	const b = buf;
	const sig = String.fromCharCode(...b.subarray(0, 6));
	if (sig !== "GIF89a" && sig !== "GIF87a") throw new Error("Not a GIF file");
	const W = b[6] | (b[7] << 8), H = b[8] | (b[9] << 8);
	const flags = b[10];
	let p = 13;
	let global: Uint8Array | null = null;
	if (flags & 0x80) { const n = 3 * (1 << ((flags & 7) + 1)); global = b.subarray(p, p + n); p += n; }
	const canvas = new Uint8Array(W * H * 4);
	const frames: GifFrame[] = [];
	let delay = 0, transparent = -1, disposal = 0, time = 0;
	while (p < b.length) {
		const block = b[p++];
		if (block === 0x3b) break; // trailer
		if (block === 0x21) {
			const label = b[p++];
			if (label === 0xf9) { const f = b[p + 1]; disposal = (f >> 2) & 7; delay = (b[p + 2] | (b[p + 3] << 8)) * 10; transparent = f & 1 ? b[p + 4] : -1; }
			while (b[p] !== 0) p += b[p] + 1; // skip sub-blocks
			p++;
			continue;
		}
		if (block !== 0x2c) break;
		const x = b[p] | (b[p + 1] << 8), y = b[p + 2] | (b[p + 3] << 8), w = b[p + 4] | (b[p + 5] << 8), h = b[p + 6] | (b[p + 7] << 8), f = b[p + 8];
		p += 9;
		let table = global;
		if (f & 0x80) { const n = 3 * (1 << ((f & 7) + 1)); table = b.subarray(p, p + n); p += n; }
		const interlaced = !!(f & 0x40);
		const minCode = b[p++];
		const chunks: number[] = [];
		while (b[p] !== 0) { const n = b[p++]; for (let i = 0; i < n; i++) chunks.push(b[p + i]); p += n; }
		p++;
		const before = disposal === 3 ? canvas.slice() : null;
		const idx = lzw(Uint8Array.from(chunks), minCode, w * h);
		const rows = interlaced ? [...range(0, h, 8), ...range(4, h, 8), ...range(2, h, 4), ...range(1, h, 2)] : range(0, h, 1);
		for (let r = 0; r < h; r++) {
			const yy = y + rows[r];
			if (yy >= H) continue;
			for (let c = 0; c < w; c++) {
				const xx = x + c, k = idx[r * w + c];
				if (xx >= W || k === transparent || !table) continue;
				const o = (yy * W + xx) * 4;
				canvas[o] = table[k * 3]; canvas[o + 1] = table[k * 3 + 1]; canvas[o + 2] = table[k * 3 + 2]; canvas[o + 3] = 255;
			}
		}
		frames.push({ time: time / 1000, delay: delay / 1000, image: { width: W, height: H, data: canvas.slice() } });
		time += delay;
		if (disposal === 2) for (let r = 0; r < h; r++) canvas.fill(0, ((y + r) * W + x) * 4, ((y + r) * W + x + w) * 4);
		else if (disposal === 3 && before) canvas.set(before);
		delay = 0; transparent = -1; disposal = 0;
	}
	return frames;
}

function range(start: number, end: number, step: number): number[] {
	const out: number[] = [];
	for (let i = start; i < end; i += step) out.push(i);
	return out;
}

/** The frame on screen at time t (seconds). */
export function frameAt(frames: GifFrame[], t: number): GifFrame {
	let f = frames[0];
	for (const fr of frames) if (fr.time <= t + 1e-6) f = fr;
	return f;
}
