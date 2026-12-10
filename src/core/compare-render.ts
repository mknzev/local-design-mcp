/**
 * figma_compare_render — pixel comparison of an implementation against its Figma frame.
 *
 * Renders a page in headless Chrome at exactly the frame's size, exports the
 * frame through the plugin at the same scale, and reports where they differ:
 * overall numbers, horizontal bands, and hotspots tied to the Figma layers under
 * them, with average colours on both sides and a likely pixel offset when the
 * difference is a misplaced element. Writes figma.png, render.png, diff.png and
 * side.png, and attaches the side-by-side image.
 */

import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { pathToFileURL } from "url";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createChildLogger } from "./logger.js";
import { blit, createImage, decodePng, encodePng, resize, type Rgba } from "./png.js";
import { renderWithCdp } from "./cdp-render.js";
import { decodeGif, frameAt } from "./gif.js";
import { EXPORT_ANIMATION_BODY, GET_ANIMATIONS_BODY, motionScript } from "./motion-tools.js";
import { animationsToCss, easingCss, presetLabel, type AnimNode, type MotionSpec } from "./motion-css.js";
import type { CdpRender } from "./cdp-render.js";

type PageAnim = NonNullable<CdpRender["animations"]>[number];
const camel = (p: string) => p.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
const nums = (v: string) => (v.match(/-?[\d.]+/g) || []).map(Number);
const easeKey = (e: string) => e.replace(/\s+/g, "").toLowerCase();

/** Compares the page's animation definitions with Figma's, layer by layer. Exported for tests. */
export function compareMotionSpecs(specs: Array<{ nodeId: string; name: string; anims: MotionSpec[] }>, layers: Array<{ id: string; name: string; x: number; y: number; w: number; h: number }>, pageAnims: PageAnim[]): { issues: Map<string, string[]>; extra: string[] } {
	const issues = new Map<string, string[]>();
	const used = new Set<number>();
	const iouBox = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }) => {
		const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)), iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
		return (ix * iy) / (a.w * a.h + b.w * b.h - ix * iy || 1);
	};
	for (const sp of specs) {
		const l = layers.find((x) => x.id === sp.nodeId) ?? layers.find((x) => x.name === sp.name);
		if (!l) continue;
		const mine = pageAnims.map((a, i) => ({ a, i })).filter(({ a }) => a.w !== undefined && iouBox(a, l) > 0.6);
		const list: string[] = [];
		const where = mine[0] ? `\`${mine[0].a.selector}\`` : "its element";
		if (!mine.length) {
			list.push(`Missing animation: Figma animates «${sp.name}» (${sp.anims.map((a) => `${a.prop} ${a.from} → ${a.to}, ${a.duration}s${a.delay ? ` from ${a.delay}s` : ""}`).join("; ")}) but nothing animates its element in the page.`);
		}
		for (const want of mine.length ? sp.anims : []) {
			const hit = mine.find(({ a }) => a.props[camel(want.prop)] !== undefined);
			if (!hit) { list.push(`«${sp.name}»: Figma animates ${want.prop} (${want.from} → ${want.to}) — ${where} does not.`); continue; }
			used.add(hit.i);
			const a = hit.a, p = a.props[camel(want.prop)];
			const sel = `\`${a.selector}\``;
			if (Math.abs(a.delay - want.delay) > 0.05) list.push(`animation-delay on ${sel} (${want.prop}): ${+a.delay.toFixed(3)}s → ${want.delay}s.`);
			if (Math.abs(a.duration - want.duration) > 0.05) list.push(`animation-duration on ${sel} (${want.prop}): ${+a.duration.toFixed(3)}s → ${want.duration}s.`);
			// Browsers shorten "0px 0px" to "0px" and "1 1" to "1": expand before comparing
			const expand = (v: number[], n: number) => (v.length >= n ? v : want.prop === "scale" ? [...v, ...Array(n - v.length).fill(v[0] ?? 1)] : [...v, ...Array(n - v.length).fill(0)]);
			const close = (x: string, y: string) => { const n = Math.max(nums(x).length, nums(y).length), A = expand(nums(x), n), B = expand(nums(y), n); return A.every((v, k) => Math.abs(v - B[k]) <= (want.prop === "opacity" || want.prop === "scale" ? 0.02 : 1)); };
			if (!close(p.from, want.from) || !close(p.to, want.to)) list.push(`${want.prop} values on ${sel}: ${p.from} → ${p.to}; Figma ${want.from} → ${want.to}.`);
			if (want.keyframes <= 2) {
				const got = easeKey(p.easings[0] && p.easings[0] !== "linear" ? p.easings[0] : a.easing);
				const exp = easeKey(want.easing);
				if (got !== exp && !(exp.startsWith("linear(") && got.startsWith("linear("))) {
					list.push(`easing on ${sel} (${want.prop}): ${got.startsWith("linear(") ? "linear(…)" : got} → ${want.easing.startsWith("linear(") ? "the spring curve from figma_animations_to_css (linear(…))" : want.easing}.`);
				}
			}
		}
		if (list.length) issues.set(sp.name, list);
	}
	const extra = pageAnims.filter((a, i) => !used.has(i) && a.w !== undefined && !specs.some((sp) => { const l = layers.find((x) => x.id === sp.nodeId); return l && iouBox(a, l) > 0.6; }))
		.map((a) => `Extra animation «${a.name}» on \`${a.selector}\` (${Object.keys(a.props).join(", ")}, ${a.duration}s) — Figma does not animate this layer.`);
	return { issues, extra };
}
import { auditPairs, buildTodo, diagnoseHotspot, globalFindings, scanLayers, type DiagHotspot, type LayerProps } from "./compare-diagnose.js";

/** Pixel difference inside each layer's box: mean, and the share of strongly differing pixels. */
export function layerDiffs(res: CompareResult, layers: Layer[], scale: number): Map<string, { mean: number; strong: number; count: number; peak?: number }> {
	const out = new Map<string, { mean: number; strong: number; count: number; peak?: number }>();
	if (!res.diffAt) return out;
	const W = Math.round(res.width * scale), H = Math.round(res.height * scale);
	for (const l of layers) {
		if (l.depth === 0 || l.w * l.h < 64) continue;
		// Thin layers (lines) straddle pixel rows: widen them by a pixel and look at the strongest row/column
		const thinH = l.h < 3, thinW = l.w < 3;
		const x0 = Math.max(0, Math.floor((l.x - (thinW ? 1 : 0)) * scale)), y0 = Math.max(0, Math.floor((l.y - (thinH ? 1 : 0)) * scale));
		const x1 = Math.min(W, Math.ceil((l.x + l.w + (thinW ? 1 : 0)) * scale)), y1 = Math.min(H, Math.ceil((l.y + l.h + (thinH ? 1 : 0)) * scale));
		let peak = 0;
		if (thinH || thinW) {
			const lines = thinH ? y1 - y0 : x1 - x0, len = thinH ? x1 - x0 : y1 - y0;
			for (let a = 0; a < lines; a++) { let t = 0; for (let b = 0; b < len; b++) t += thinH ? res.diffAt[(y0 + a) * W + x0 + b] : res.diffAt[(y0 + b) * W + x0 + a]; peak = Math.max(peak, t / Math.max(1, len)); }
		}
		let s = 0, n = 0, k = 0;
		for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const d = res.diffAt[y * W + x]; s += d; n++; if (d > 32) k++; }
		if (n) out.set(l.id, { mean: s / n, strong: k / n, count: k / (scale * scale), ...(peak ? { peak } : {}) });
	}
	return out;
}

const logger = createChildLogger({ component: "compare-render" });

export interface Layer {
	id: string;
	name: string;
	type: string;
	x: number;
	y: number;
	w: number;
	h: number;
	depth: number;
	/** id of the parent layer (absent for direct children of the frame) */
	parent?: string;
	/** Design properties used to explain hotspots (fill, text style, radius, shadow…) */
	props?: LayerProps;
}

export interface Hotspot extends Omit<DiagHotspot, "layer" | "likelyOffset"> {
	/**
	 * shift: the same picture, misplaced (see likelyOffset)
	 * color: the area's average colour differs (fill, gradient, opacity, blur, blend)
	 * detail: same average colour, different edges — text rendering, font size/weight, thin lines
	 */
	kind: "shift" | "color" | "detail";
	/** Box in frame coordinates (1x) */
	x: number;
	y: number;
	width: number;
	height: number;
	meanDiff: number;
	figmaColor: string;
	renderColor: string;
	layer?: { id: string; name: string; type: string; path: string };
	/** Moving the render by this much (1x px) makes the area match much better */
	likelyOffset?: { dx: number; dy: number; meanDiffAfter: number };
	/** Luminance spread inside the box: ~0 means a flat area (nothing drawn there) */
	figmaContrast?: number;
	renderContrast?: number;
}

export interface CompareResult {
	/** Per-pixel difference (0–255), width×height at the compared scale — for layer scans, not serialised */
	diffAt?: Float32Array;
	width: number;
	height: number;
	scale: number;
	meanDiff: number;
	differingPixelsPct: number;
	sizeMismatch?: string;
	bands: Array<{ y: number; height: number; meanDiff: number }>;
	hotspots: Hotspot[];
	diff: Rgba;
}

const hex = (r: number, g: number, b: number) => "#" + [r, g, b].map((v) => Math.round(v).toString(16).padStart(2, "0")).join("").toUpperCase();

/** Composites RGBA over white so transparent Figma areas compare like a browser canvas. */
function rgbAt(img: Rgba, x: number, y: number): [number, number, number] {
	const i = (y * img.width + x) * 4, a = img.data[i + 3] / 255;
	return [img.data[i] * a + 255 * (1 - a), img.data[i + 1] * a + 255 * (1 - a), img.data[i + 2] * a + 255 * (1 - a)];
}

function pixelDiff(a: Rgba, b: Rgba, ax: number, ay: number, bx: number, by: number): number {
	const p = rgbAt(a, ax, ay), q = rgbAt(b, bx, by);
	return (Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]) + Math.abs(p[2] - q[2])) / 3;
}

/** Real ancestor chain (last three) — siblings that merely overlap are not ancestors. */
function layerPath(layer: Layer, layers: Layer[]): string {
	const byId = new Map(layers.map((l) => [l.id, l]));
	const chain: string[] = [layer.name];
	for (let p = layer.parent ? byId.get(layer.parent) : undefined; p && chain.length < 4; p = p.parent ? byId.get(p.parent) : undefined) chain.unshift(p.name);
	return chain.join(" › ");
}

/** The smallest visible layer that contains the point (deepest wins on ties). */
export function layerAt(layers: Layer[], x: number, y: number): Layer | undefined {
	let best: Layer | undefined;
	for (const l of layers) {
		if (x < l.x || y < l.y || x > l.x + l.w || y > l.y + l.h) continue;
		if (!best || l.w * l.h < best.w * best.h || (l.w * l.h === best.w * best.h && l.depth > best.depth)) best = l;
	}
	return best;
}

export function compareImages(
	ref: Rgba,
	got: Rgba,
	opts: { scale?: number; threshold?: number; cell?: number; layers?: Layer[]; maxHotspots?: number } = {},
): CompareResult {
	const scale = opts.scale ?? 1;
	const threshold = opts.threshold ?? 24;
	const cell = Math.max(2, Math.round((opts.cell ?? 8) * scale));
	const w = Math.min(ref.width, got.width), h = Math.min(ref.height, got.height);
	const diff = createImage(w, h);
	let sum = 0, over = 0;
	const diffAt = new Float32Array(w * h);
	for (let y = 0; y < h; y++) {
		for (let x = 0; x < w; x++) {
			const d = pixelDiff(ref, got, x, y, x, y);
			diffAt[y * w + x] = d; sum += d;
			if (d > threshold) over++;
			// heat map: the Figma image dimmed, differences painted red
			const [r, g, b] = rgbAt(ref, x, y), o = (y * w + x) * 4, k = Math.min(1, d / 64);
			diff.data[o] = r * 0.25 * (1 - k) + 255 * k; diff.data[o + 1] = g * 0.25 * (1 - k); diff.data[o + 2] = b * 0.25 * (1 - k);
		}
	}

	const bandH = Math.max(1, Math.round(h / 12));
	const bands: CompareResult["bands"] = [];
	for (let y0 = 0; y0 < h; y0 += bandH) {
		let s = 0, n = 0;
		for (let y = y0; y < Math.min(h, y0 + bandH); y++) for (let x = 0; x < w; x++) { s += diffAt[y * w + x]; n++; }
		bands.push({ y: Math.round(y0 / scale), height: Math.round(Math.min(bandH, h - y0) / scale), meanDiff: +(s / n).toFixed(1) });
	}

	// Grid of cells -> clusters of differing cells
	const cols = Math.ceil(w / cell), rows = Math.ceil(h / cell);
	const cellMean = new Float32Array(cols * rows);
	for (let cy = 0; cy < rows; cy++) for (let cx = 0; cx < cols; cx++) {
		let s = 0, n = 0;
		for (let y = cy * cell; y < Math.min(h, (cy + 1) * cell); y++) for (let x = cx * cell; x < Math.min(w, (cx + 1) * cell); x++) { s += diffAt[y * w + x]; n++; }
		cellMean[cy * cols + cx] = s / n;
	}
	const seen = new Uint8Array(cols * rows);
	const clusters: number[][] = [];
	for (let i = 0; i < cellMean.length; i++) {
		if (seen[i] || cellMean[i] <= threshold) continue;
		const stack = [i], cl: number[] = []; seen[i] = 1;
		while (stack.length) {
			const c = stack.pop()!; cl.push(c);
			const cx = c % cols, cy = (c - cx) / cols;
			for (const [nx, ny] of [[cx + 1, cy], [cx - 1, cy], [cx, cy + 1], [cx, cy - 1]]) {
				if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
				const j = ny * cols + nx;
				if (!seen[j] && cellMean[j] > threshold) { seen[j] = 1; stack.push(j); }
			}
		}
		clusters.push(cl);
	}

	const hotspots: Hotspot[] = clusters
		.map((cl) => {
			let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, s = 0;
			for (const c of cl) { const cx = c % cols, cy = (c - cx) / cols; x0 = Math.min(x0, cx); y0 = Math.min(y0, cy); x1 = Math.max(x1, cx); y1 = Math.max(y1, cy); s += cellMean[c]; }
			const box = { x: x0 * cell, y: y0 * cell, x2: Math.min(w, (x1 + 1) * cell), y2: Math.min(h, (y1 + 1) * cell) };
			return { cl, box, mean: s / cl.length, weight: s };
		})
		.sort((a, b) => b.weight - a.weight)
		.slice(0, opts.maxHotspots ?? 40)
		.map(({ box, mean }) => {
			const fc = [0, 0, 0], rc = [0, 0, 0]; let n = 0;
			let fl = 0, fl2 = 0, rl = 0, rl2 = 0;
			for (let y = box.y; y < box.y2; y += 2) for (let x = box.x; x < box.x2; x += 2) {
				const p = rgbAt(ref, x, y), q = rgbAt(got, x, y);
				for (let k = 0; k < 3; k++) { fc[k] += p[k]; rc[k] += q[k]; }
				const lp = 0.299 * p[0] + 0.587 * p[1] + 0.114 * p[2], lq = 0.299 * q[0] + 0.587 * q[1] + 0.114 * q[2];
				fl += lp; fl2 += lp * lp; rl += lq; rl2 += lq * lq;
				n++;
			}
			const sd = (s1: number, s2: number) => +Math.sqrt(Math.max(0, s2 / n - (s1 / n) ** 2)).toFixed(1);
			// Colours present on one side only (quantised to 16 levels per channel, ±1 level tolerance)
			const q = (c: number[]) => (Math.min(15, c[0] >> 4) << 8) | (Math.min(15, c[1] >> 4) << 4) | Math.min(15, c[2] >> 4);
			const near = (set: Map<number, number>, k: number) => {
				const r = k >> 8, g = (k >> 4) & 15, b = k & 15;
				for (let dr = -1; dr <= 1; dr++) for (let dg = -1; dg <= 1; dg++) for (let db = -1; db <= 1; db++) {
					const rr = r + dr, gg = g + dg, bb = b + db;
					if (rr < 0 || gg < 0 || bb < 0 || rr > 15 || gg > 15 || bb > 15) continue;
					if (set.has((rr << 8) | (gg << 4) | bb)) return true;
				}
				return false;
			};
			const fp = new Map<number, number>(), rp = new Map<number, number>();
			for (let y = box.y; y < box.y2; y += 2) for (let x = box.x; x < box.x2; x += 2) {
				const a = q(rgbAt(ref, x, y)), b = q(rgbAt(got, x, y));
				fp.set(a, (fp.get(a) || 0) + 1); rp.set(b, (rp.get(b) || 0) + 1);
			}
			const rgbOf = (k: number) => [((k >> 8) << 4) + 8, (((k >> 4) & 15) << 4) + 8, ((k & 15) << 4) + 8];
			// Antialiased edges produce in-between shades of two colours of the other side — not new content
			const isBlend = (k: number, other: Map<number, number>) => {
				const c = rgbOf(k), top = [...other.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([kk]) => rgbOf(kk));
				for (let i = 0; i < top.length; i++) for (let j = i + 1; j < top.length; j++) {
					const a = top[i], b = top[j], ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
					const len = ab[0] ** 2 + ab[1] ** 2 + ab[2] ** 2 || 1;
					const t = Math.max(0, Math.min(1, ((c[0] - a[0]) * ab[0] + (c[1] - a[1]) * ab[1] + (c[2] - a[2]) * ab[2]) / len));
					const d = Math.max(Math.abs(a[0] + ab[0] * t - c[0]), Math.abs(a[1] + ab[1] * t - c[1]), Math.abs(a[2] + ab[2] * t - c[2]));
					if (d <= 24) return true;
				}
				return false;
			};
			const onlyIn = (mine: Map<number, number>, other: Map<number, number>) => {
				let count = 0, best = -1, bestN = 0;
				for (const [k, c] of mine) if (!near(other, k) && !isBlend(k, other)) { count += c; if (c > bestN) { best = k; bestN = c; } }
				return count / n > 0.12 && best >= 0 ? hex(...(rgbOf(best) as [number, number, number])) : undefined;
			};
			const newColor = onlyIn(rp, fp), lostColor = onlyIn(fp, rp);
			const colorGap = Math.max(...[0, 1, 2].map((k) => Math.abs(fc[k] - rc[k]) / n));
			const spot: Hotspot = {
				kind: colorGap > 10 ? "color" : "detail",
				x: Math.round(box.x / scale), y: Math.round(box.y / scale),
				width: Math.round((box.x2 - box.x) / scale), height: Math.round((box.y2 - box.y) / scale),
				meanDiff: +mean.toFixed(1), figmaColor: hex(fc[0] / n, fc[1] / n, fc[2] / n), renderColor: hex(rc[0] / n, rc[1] / n, rc[2] / n),
				figmaContrast: sd(fl, fl2), renderContrast: sd(rl, rl2),
				...(newColor ? { newColor } : {}), ...(lostColor ? { lostColor } : {}),
			};
			if (opts.layers?.length) {
				const l = layerAt(opts.layers, (box.x + box.x2) / 2 / scale, (box.y + box.y2) / 2 / scale);
				if (l) spot.layer = { id: l.id, name: l.name, type: l.type, path: layerPath(l, opts.layers) };
			}
			// Is it the same picture, just moved? Try offsets up to 12px (1x).
			const area = (box.x2 - box.x) * (box.y2 - box.y);
			const maxShift = Math.round(12 * scale), step = Math.max(1, Math.round(scale), Math.ceil(Math.sqrt(area / 20000)));
			const sample = (dx: number, dy: number) => {
				let s = 0, k = 0;
				for (let y = box.y; y < box.y2; y += step) for (let x = box.x; x < box.x2; x += step) {
					const gx = x + dx, gy = y + dy;
					if (gx < 0 || gy < 0 || gx >= got.width || gy >= got.height) continue;
					s += pixelDiff(ref, got, x, y, gx, gy); k++;
				}
				return k ? s / k : Infinity;
			};
			const base = sample(0, 0);
			let best = { dx: 0, dy: 0, d: base };
			for (let dy = -maxShift; dy <= maxShift; dy += step) for (let dx = -maxShift; dx <= maxShift; dx += step) {
				if (!dx && !dy) continue;
				const d = sample(dx, dy);
				if (d < best.d) best = { dx, dy, d };
			}
			if ((best.dx || best.dy) && best.d < base * 0.5 && best.d < threshold) {
				// the render must move by -offset to line up with Figma
				spot.likelyOffset = { dx: Math.round(-best.dx / scale), dy: Math.round(-best.dy / scale), meanDiffAfter: +best.d.toFixed(1) };
				spot.kind = "shift";
			}
			return spot;
		});

	return {
		width: Math.round(w / scale), height: Math.round(h / scale), scale,
		meanDiff: +(sum / (w * h)).toFixed(2),
		differingPixelsPct: +((over / (w * h)) * 100).toFixed(2),
		...(ref.width !== got.width || ref.height !== got.height ? { sizeMismatch: `Figma ${ref.width}×${ref.height}px vs render ${got.width}×${got.height}px — compared the overlapping area` } : {}),
		bands, hotspots, diff, diffAt,
	};
}

export function sideBySide(ref: Rgba, got: Rgba, diff: Rgba, maxSide = 1568): Rgba {
	const gap = 8, h = Math.max(ref.height, got.height);
	let out = createImage(ref.width + got.width + diff.width + gap * 2, h, [24, 24, 32, 255]);
	blit(out, ref, 0, 0); blit(out, got, ref.width + gap, 0); blit(out, diff, ref.width + got.width + gap * 2, 0);
	const k = maxSide / Math.max(out.width, out.height);
	if (k < 1) out = resize(out, Math.max(1, Math.round(out.width * k)), Math.max(1, Math.round(out.height * k)));
	return out;
}

/** Locates a Chrome/Chromium/Edge binary. */
export function findChrome(): string | null {
	const env = process.env.FIGMA_COMPARE_CHROME || process.env.CHROME_PATH;
	if (env && fs.existsSync(env)) return env;
	const candidates = process.platform === "darwin"
		? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium",
			"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
			path.join(os.homedir(), "Applications/Google Chrome.app/Contents/MacOS/Google Chrome")]
		: process.platform === "win32"
			? [`${process.env.PROGRAMFILES}\\Google\\Chrome\\Application\\chrome.exe`, `${process.env["PROGRAMFILES(X86)"]}\\Google\\Chrome\\Application\\chrome.exe`,
				`${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`, `${process.env["PROGRAMFILES(X86)"]}\\Microsoft\\Edge\\Application\\msedge.exe`]
			: [];
	for (const c of candidates) if (c && fs.existsSync(c)) return c;
	if (process.platform !== "win32") {
		for (const bin of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"]) {
			try { const p = execFileSync("which", [bin], { encoding: "utf8" }).trim(); if (p) return p; } catch { /* not installed */ }
		}
	}
	return null;
}

export function toPageUrl(target: string): string {
	if (/^(https?|file):\/\//i.test(target)) return target;
	// Local paths may carry a query or hash for page states: ~/site/index.html?state=open
	const m = /^([^?#]*)([?#].*)?$/.exec(target)!;
	const abs = path.resolve(m[1].replace(/^~(?=\/)/, os.homedir()));
	if (!fs.existsSync(abs)) throw new Error(`File not found: ${abs}`);
	return pathToFileURL(abs).href + (m[2] || "");
}

export const LAYERS_SCRIPT = (nodeId: string) => `
const root = await figma.getNodeByIdAsync(${JSON.stringify(nodeId)});
if (!root) throw new Error('Node not found: ${nodeId.replace(/'/g, "")}');
const rb = root.absoluteBoundingBox; const out = [];
const hex = (c) => '#' + [c.r, c.g, c.b].map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
const props = (n) => {
  const p = {};
  try {
    const f = (n.fills || []).filter((f) => f.visible !== false);
    if (f.length) {
      const s = f[f.length - 1];
      if (s.type === 'SOLID') { p.fill = hex(s.color); if (s.opacity < 1) p.fillOpacity = +s.opacity.toFixed(2); }
      else if (s.type.startsWith('GRADIENT')) {
        p.gradient = s.gradientStops.map((g) => hex(g.color));
        if (s.type === 'GRADIENT_LINEAR') {
          // Handles in node space: inverse of gradientTransform applied to (0,.5) and (1,.5); CSS angle 0deg = up, clockwise
          const [[a, b, c], [d, e, f]] = s.gradientTransform; const det = a * e - b * d;
          const inv = (x, y) => [(e * (x - c) - b * (y - f)) / det, (-d * (x - c) + a * (y - f)) / det];
          const p0 = inv(0, 0.5), p1 = inv(1, 0.5);
          const dx = (p1[0] - p0[0]) * n.width, dy = (p1[1] - p0[1]) * n.height;
          p.gradientAngle = Math.round(((Math.atan2(dy, dx) * 180 / Math.PI) + 90 + 360) % 360);
        }
      }
      else if (s.type === 'IMAGE') p.image = true;
    }
  } catch (e) {}
  if (typeof n.cornerRadius === 'number' && n.cornerRadius) p.radius = n.cornerRadius;
  try {
    const fx = (n.effects || []).filter((e) => e.visible !== false);
    const sh = fx.find((e) => e.type === 'DROP_SHADOW');
    if (sh) p.shadow = { x: sh.offset.x, y: sh.offset.y, blur: sh.radius, spread: sh.spread || 0, color: hex(sh.color), alpha: +sh.color.a.toFixed(2) };
    const ins = fx.find((e) => e.type === 'INNER_SHADOW');
    if (ins) p.innerShadow = { x: ins.offset.x, y: ins.offset.y, blur: ins.radius, spread: ins.spread || 0, color: hex(ins.color), alpha: +ins.color.a.toFixed(2) };
    const bb = fx.find((e) => e.type === 'BACKGROUND_BLUR'); if (bb) p.backgroundBlur = bb.radius;
    const lb = fx.find((e) => e.type === 'LAYER_BLUR'); if (lb) p.layerBlur = lb.radius;
  } catch (e) {}
  try {
    const st = (n.strokes || []).filter((s) => s.visible !== false && s.type === 'SOLID');
    if (st.length && typeof n.strokeWeight === 'number' && n.strokeWeight > 0) p.stroke = { color: hex(st[0].color), opacity: +(st[0].opacity ?? 1).toFixed(2), weight: n.strokeWeight, align: n.strokeAlign };
  } catch (e) {}
  if (typeof n.rotation === 'number' && Math.abs(n.rotation) > 0.1) p.rotation = +n.rotation.toFixed(1);
  if (n.clipsContent) p.clips = true;
  if (typeof n.opacity === 'number' && n.opacity < 1) p.opacity = +n.opacity.toFixed(2);
  if (n.type === 'TEXT') {
    try {
      const lh = n.lineHeight, ls = n.letterSpacing;
      p.text = { chars: n.characters.slice(0, 80), family: n.fontName.family, style: n.fontName.style, weight: n.fontWeight, size: n.fontSize,
        lineHeight: lh.unit === 'PIXELS' ? lh.value : lh.unit === 'PERCENT' ? +(n.fontSize * lh.value / 100).toFixed(2) : 'AUTO',
        letterSpacing: ls.unit === 'PIXELS' ? +ls.value.toFixed(2) : +(n.fontSize * ls.value / 100).toFixed(2), autoResize: n.textAutoResize, align: n.textAlignHorizontal };
      if (n.textCase && n.textCase !== 'ORIGINAL' && n.textCase !== figma.mixed) p.text.textCase = n.textCase;
      if (n.textDecoration && n.textDecoration !== 'NONE' && n.textDecoration !== figma.mixed) p.text.decoration = n.textDecoration;
    } catch (e) {}
    // Mixed styles: the main style comes from the longest run; every run is listed for span checks
    try {
      if (n.fontName === figma.mixed || n.fills === figma.mixed || n.fontSize === figma.mixed) {
        const segs = n.getStyledTextSegments(['fontName', 'fontSize', 'fontWeight', 'fills']);
        const main = segs.slice().sort((a, b) => (b.end - b.start) - (a.end - a.start))[0];
        const fillOf = (s) => { const f = (s.fills || []).find((x) => x.type === 'SOLID' && x.visible !== false); return f ? hex(f.color) : undefined; };
        p.text = Object.assign(p.text || {}, { chars: n.characters.slice(0, 80), family: main.fontName.family, style: main.fontName.style, weight: main.fontWeight, size: main.fontSize });
        p.fill = fillOf(main) || p.fill;
        p.text.segments = segs.map((s) => ({ chars: s.characters, family: s.fontName.family, style: s.fontName.style, weight: s.fontWeight, size: s.fontSize, fill: fillOf(s) }));
      }
    } catch (e) {}
  }
  if ('findAll' in n && n.type !== 'TEXT') {
    try { const t = n.findAll((c) => c.type === 'TEXT' && c.visible !== false).map((c) => c.characters).join(' ').replace(/\s+/g, ' ').trim(); if (t) p.allText = t.slice(0, 160); } catch (e) {}
  }
  if (n.layoutMode && n.layoutMode !== 'NONE') p.layout = { mode: n.layoutMode.toLowerCase(), gap: n.itemSpacing, padding: [n.paddingTop, n.paddingRight, n.paddingBottom, n.paddingLeft], wrap: n.layoutWrap === 'WRAP', ...(n.primaryAxisAlignItems === 'SPACE_BETWEEN' ? { between: true } : {}) };
  try { if (n.layoutSizingHorizontal && n.layoutSizingVertical && (n.children || n.layoutMode)) p.sizing = { w: n.layoutSizingHorizontal, h: n.layoutSizingVertical }; } catch (e) {}
  return p;
};
out.push({ id: root.id, name: root.name, type: root.type, x: 0, y: 0, w: root.width, h: root.height, depth: 0, props: props(root) });
const walk = (n, d, parent) => {
  if (n.visible === false || out.length > 4000) return;
  const b = n.absoluteBoundingBox;
  if (b) {
    const L = { id: n.id, name: n.name, type: n.type, x: b.x - rb.x, y: b.y - rb.y, w: b.width, h: b.height, depth: d, parent, props: props(n) };
    // Lines have no height in Figma; give them their stroke thickness, centred like the stroke
    if (n.type === 'LINE') { const sw = typeof n.strokeWeight === 'number' ? n.strokeWeight : 1; if (L.h < sw) { L.y -= (sw - L.h) / 2; L.h = sw; } if (L.w < sw) { L.x -= (sw - L.w) / 2; L.w = sw; } }
    if (n.type === 'ELLIPSE' && n.arcData) { const a = n.arcData, sweep = (a.endingAngle - a.startingAngle) * 180 / Math.PI; if (a.innerRadius > 0 || Math.abs(sweep) < 359.9) L.props.arc = { sweep: Math.round(sweep), inner: +a.innerRadius.toFixed(2) }; }
    out.push(L);
  }
  if ('children' in n) for (const c of n.children) walk(c, d + 1, n.id);
};
if ('children' in root) for (const c of root.children) walk(c, 1, root.id);
const rr = root.absoluteRenderBounds;
// Effects (shadows, blurs) make the export larger than the frame: remember by how much.
const bleed = rr && rb ? { left: Math.max(0, rb.x - rr.x), top: Math.max(0, rb.y - rr.y), right: Math.max(0, rr.x + rr.width - rb.x - rb.width), bottom: Math.max(0, rr.y + rr.height - rb.y - rb.height) } : null;
return { width: root.width, height: root.height, bleed, layers: out };`;

/** Frame-by-frame comparison of the page's animations with the Figma Motion timeline. */
export async function compareMotion(connector: any, nodeId: string, layers: Layer[], frames: Array<{ t: number; image: Rgba; animations: number }>, rest: Rgba, scale: number, dir: string, pageRest?: Rgba, pageAnims: PageAnim[] = [], fileKey?: string) {
	const videoScale = [0.5, 0.75, 1, 1.5, 2, 3, 4].includes(scale) ? scale : 1;
	const exp = await connector.executeCodeViaUI(motionScript({ nodeId, format: "GIF", fps: 30, scale: videoScale, loopCount: 0 }, EXPORT_ANIMATION_BODY), 180000, fileKey);
	if (!exp?.success) throw new Error(`Could not export the Figma animation: ${exp?.error || "unknown error"}. The frame needs Motion animations (figma_apply_animation).`);
	const gif = decodeGif(Buffer.from(exp.result.base64, "base64"));
	const anim = await connector.executeCodeViaUI(motionScript({ nodeId, includeDescendants: true, limit: 500 }, GET_ANIMATIONS_BODY), 30000, fileKey);
	const animNodes: AnimNode[] = anim?.success ? [anim.result.node, ...(anim.result.descendants || [])].filter((n: AnimNode) => n.animationStyles?.length || n.keyframeTracks?.length) : [];
	const shortEasing = (e: any) => !e ? "" : e.bezier ? easingCss(e) : e.bounce !== undefined || /SPRING|GENTLE|QUICK|BOUNCY|SLOW/.test(e.type || "") ? `${(e.type || "spring").toLowerCase()} spring${e.bounce !== undefined ? ` (bounce ${e.bounce})` : ""}` : easingCss(e);
	const starts = (n: AnimNode) => Math.min(...n.animationStyles.map((s) => (s.timelineOffset ?? 0) + (s.props?.delay ?? 0)), ...n.keyframeTracks.map((t) => Math.min(...t.keyframes.map((k) => k.time))));
	const ends = (n: AnimNode) => Math.max(...n.animationStyles.map((s) => (s.timelineOffset ?? 0) + (s.props?.delay ?? 0) + (s.duration ?? s.props?.duration ?? 0.5)), ...n.keyframeTracks.map((t) => Math.max(...t.keyframes.map((k) => k.time))));
	const describe = (n: AnimNode) => [
		...n.animationStyles.map((s) => { const p = s.props || {}; const d = (s.timelineOffset ?? 0) + (p.delay ?? 0); return `${presetLabel(s.name)}${p.type ? ` ${p.type}` : ""} ${s.duration ?? p.duration ?? 0.5}s${d ? ` from ${d}s` : ""}${p.easing ? `, ${shortEasing(p.easing)}` : ""}`; }),
		...n.keyframeTracks.map((t) => `${t.target.property ?? "paint"} keyframes at ${t.keyframes.map((k) => `${k.time}s`).join(", ")}`),
	].join("; ");
	const layerOf = (n: AnimNode) => layers.find((x) => x.id === n.id) ?? layers.find((x) => x.name === n.name);
	const byId = new Map(layers.map((l) => [l.id, l]));
	const isAncestor = (a: Layer, l: Layer) => { for (let p = l.parent ? byId.get(l.parent) : undefined; p; p = p.parent ? byId.get(p.parent) : undefined) if (p.id === a.id) return true; return false; };

	// GIF colours are quantised: how far is Figma's own GIF from its PNG at rest?
	const last = gif[gif.length - 1].image;
	const noise = compareImages(rest, last, { scale }).meanDiff;
	const lim = noise + 6;
	const restPer = pageRest ? layerDiffs(compareImages(rest, pageRest, { scale, maxHotspots: 0 }), layers, scale) : new Map();
	const step = gif.length > 1 ? gif[1].time - gif[0].time : 1 / 30;
	const ld = (a: Rgba, b: Rgba) => layerDiffs(compareImages(a, b, { scale, maxHotspots: 0 }), layers, scale);

	type Row = { t: number; meanDiff: number; pageAnimations: number; figmaTime: number; drifting: Array<{ layer: string; meanDiff: number }> };
	const out: Row[] = [];
	const findings = new Map<string, { times: number[]; max: number; kinds: Set<string> }>();
	const windows = new Map<string, { fig: number[]; page: number[] }>(); // when each layer is in motion, per side
	const offsets: number[] = [];
	const strips: Rgba[] = [];
	for (const f of frames) {
		const candidates = gif.filter((g) => Math.abs(g.time - f.t) <= 0.3 + 1e-6);
		const scored = candidates.map((g) => ({ g, d: compareImages(g.image, f.image, { scale, maxHotspots: 0 }).meanDiff }));
		const near = scored.filter((x) => Math.abs(x.g.time - f.t) <= step + 1e-6).sort((a, b) => a.d - b.d)[0] ?? { g: frameAt(gif, f.t), d: 0 };
		const far = [...scored].sort((a, b) => a.d - b.d)[0];
		if (far && far.d < near.d - 1.5) offsets.push(far.g.time - f.t);
		const c = compareImages(near.g.image, f.image, { scale, maxHotspots: 0 });
		// Each layer against its best Figma frame within ±1.5 frames (steep moments change fast)
		const neighbours = gif.filter((g) => Math.abs(g.time - f.t) <= step * 1.5 + 1e-6);
		const perFrame = neighbours.map((g) => (g === near.g ? layerDiffs(c, layers, scale) : ld(g.image, f.image)));
		// How much does each layer move in Figma around this moment, and is it moving at all (vs its rest)?
		const prev = frameAt(gif, Math.max(0, f.t - step)).image, next = frameAt(gif, f.t + step).image;
		const speed = ld(prev, next), figMoving = ld(near.g.image, last), pageMoving = pageRest ? ld(f.image, pageRest) : new Map();
		const row: Row["drifting"] = [];
		const drifted = new Set<string>();
		for (const n of animNodes) {
			const l = layerOf(n);
			if (!l) continue;
			const w = windows.get(n.name) ?? { fig: [], page: [] };
			if ((figMoving.get(l.id)?.mean ?? 0) > lim) w.fig.push(f.t);
			if ((pageMoving.get(l.id)?.mean ?? 0) > lim) w.page.push(f.t);
			windows.set(n.name, w);
		}
		for (const n of animNodes) {
			const l = layerOf(n);
			if (!l) continue;
			const best = Math.min(...perFrame.map((pf) => pf.get(l.id)?.mean ?? 0));
			const tol = Math.max(lim, (restPer.get(l.id)?.mean ?? 0) + 4, (speed.get(l.id)?.mean ?? 0) * 0.6);
			if (best > tol) { row.push({ layer: n.name, meanDiff: +best.toFixed(1) }); drifted.add(l.id); }
		}
		for (const n of animNodes) {
			const l = layerOf(n);
			if (!l || !drifted.has(l.id)) continue;
			// A child moving with a drifting animated parent is not the cause
			if (animNodes.some((m) => { const a = layerOf(m); return a && a !== l && drifted.has(a.id) && isAncestor(a, l); })) continue;
			const fm = (figMoving.get(l.id)?.mean ?? 0) > lim, pm = (pageMoving.get(l.id)?.mean ?? 0) > lim;
			const kind = fm && !pm ? "static-in-page" : !fm && pm ? (f.t < starts(n) ? "early" : f.t > ends(n) ? "late" : "moving") : "different";
			const e = findings.get(n.name) ?? { times: [], max: 0, kinds: new Set<string>() };
			e.times.push(f.t); e.max = Math.max(e.max, row.find((r) => r.layer === n.name)!.meanDiff); e.kinds.add(kind);
			findings.set(n.name, e);
		}
		out.push({ t: f.t, meanDiff: c.meanDiff, pageAnimations: f.animations, figmaTime: +near.g.time.toFixed(3), drifting: row.sort((a, b) => b.meanDiff - a.meanDiff) });
		strips.push(sideBySide(near.g.image, f.image, c.diff, 4000));
	}

	const todo: string[] = [];
	// Definitions first: exact delay/duration/easing/value mismatches, then pixel evidence for the rest
	const specCheck = compareMotionSpecs(animationsToCss(animNodes).specs, layers, pageAnims);
	for (const [name, list] of specCheck.issues) {
		const e = findings.get(name);
		for (const i of list) todo.push(i.startsWith("«") || i.startsWith("Missing") ? i : `[${name}] ${i}`);
		if (e) todo.push(`[${name}] (pixels differ at ${e.times.map((t) => `${t}s`).join(", ")}, up to ${e.max}/255)`);
		findings.delete(name);
	}
	todo.push(...specCheck.extra);
	for (const [name, e] of [...findings.entries()].sort((a, b) => b[1].max - a[1].max)) {
		const n = animNodes.find((x) => x.name === name)!;
		const when = e.times.map((t) => `${t}s`).join(", ");
		// Compare when the layer is in motion on each side (sampled moments only)
		const w = windows.get(name) ?? { fig: [], page: [] };
		const span = (a: number[]) => (a.length ? `${Math.min(...a)}–${Math.max(...a)}s` : "never");
		if (pageAnims.length) {
			// Moving inside an animated parent that already has an instruction: that instruction explains it
			const l = layerOf(n);
			if (l && [...specCheck.issues.keys()].some((pn) => { const pl = layers.find((x) => x.name === pn); return pl && isAncestor(pl, l); })) continue;
			todo.push(`Minor: [${name}] differs from Figma at ${e.times.map((t) => `${t}s`).join(", ")} (up to ${e.max}/255) although its animation definition matches — usually the same curve rendered slightly differently by Figma and the browser. Figma: ${describe(n)}.`);
			continue;
		}
		const cause = !w.page.length && w.fig.length ? `it does not move in the page while Figma animates it (${span(w.fig)}) — the animation is missing or not applied to this element`
			: w.page.length && w.fig.length && Math.min(...w.page) < Math.min(...w.fig) - step ? `it starts too early: the page moves it at ${span(w.page)}, Figma at ${span(w.fig)} (starts ${starts(n)}s) — add or fix the delay`
			: w.page.length && w.fig.length && Math.min(...w.page) > Math.min(...w.fig) + step ? `it starts too late: the page moves it at ${span(w.page)}, Figma at ${span(w.fig)} (starts ${starts(n)}s) — shorten the delay`
			: w.page.length && w.fig.length && Math.max(...w.page) > Math.max(...w.fig) + step ? `it keeps moving after Figma stops: the page at ${span(w.page)}, Figma until ${Math.max(...w.fig)}s (ends ${ends(n)}s) — the duration is too long`
			: w.page.length && !w.fig.length ? `it moves in the page at ${span(w.page)} although Figma keeps it still at these moments — check the delay and duration`
			: `it moves at the right time but along a different path — check easing and start/end values`;
		todo.push(`[${name}] differs from Figma at ${when} (up to ${e.max}/255): ${cause}. Figma: ${describe(n)}.`);
	}
	if (offsets.length >= Math.max(2, frames.length / 2)) {
		const med = offsets.sort((a, b) => a - b)[Math.floor(offsets.length / 2)];
		if (Math.abs(med) > step * 1.5) todo.unshift(`Timing: the page looks like Figma ${Math.round(Math.abs(med) * 1000)}ms ${med > 0 ? "later" : "earlier"} — the page's animations run ${med > 0 ? "ahead of" : "behind"} Figma. Check animation-delay / duration (Figma timeline offsets and preset delays).`);
	}
	if (frames.every((f) => f.animations === 0)) todo.unshift("The page has no running CSS/Web animations at load — add them (see figma_animations_to_css), or start them on load rather than on a click.");

	const rowH = Math.max(...strips.map((s) => s.height)), sheetW = Math.max(...strips.map((s) => s.width));
	let sheet = createImage(sheetW, rowH * strips.length + 8 * (strips.length - 1), [24, 24, 32, 255]);
	strips.forEach((st, i) => blit(sheet, st, 0, i * (rowH + 8)));
	const k = 1568 / Math.max(sheet.width, sheet.height);
	if (k < 1) sheet = resize(sheet, Math.round(sheet.width * k), Math.round(sheet.height * k));
	fs.writeFileSync(path.join(dir, "motion.png"), encodePng(sheet));
	return { gifNoise: +noise.toFixed(1), frames: out, todo, sheet: "motion.png", animatedLayers: animNodes.map((n) => ({ name: n.name, animation: describe(n) })) };
}

/**
 * Figma exports a frame together with its effects (a drop shadow adds its blur
 * on every side), while the page is rendered at exactly the frame size. Cut the
 * export back to the frame's own box so both images start at the same pixel.
 */
export function cropToFrame(img: Rgba, bleed: { left: number; top: number } | null | undefined, width: number, height: number, scale: number): Rgba {
	const w = Math.round(width * scale), h = Math.round(height * scale);
	const x0 = Math.round((bleed?.left ?? 0) * scale), y0 = Math.round((bleed?.top ?? 0) * scale);
	if (img.width === w && img.height === h) return img;
	if (x0 + w > img.width || y0 + h > img.height) return img;
	const data = new Uint8Array(w * h * 4);
	for (let y = 0; y < h; y++) data.set(img.data.subarray(((y0 + y) * img.width + x0) * 4, ((y0 + y) * img.width + x0 + w) * 4), y * w * 4);
	return { width: w, height: h, data };
}

export function registerCompareRenderTool(server: McpServer, getDesktopConnector: () => Promise<any>): void {
	server.registerTool(
		"figma_compare_render",
		{
			description: "Compare an implementation (local HTML file or URL) against its Figma frame and get concrete fixes — use it after building UI from a design and repeat until `todo` is empty. Renders the page in headless Chrome at exactly the frame size (viewport = frame width × height), exports the frame from Figma, diffs the pixels, and also reads the page itself: every element's box and computed styles and the font Chrome actually used. Each Figma layer is paired with the element that renders it and checked property by property (text, font family really rendered, font-size/weight/line-height/letter-spacing, colour, background, gradient direction, border-radius, box-shadow, opacity, padding, size, position); cascades are collapsed (children that moved with their parent, auto-layout gap drift, missing siblings). Returns `todo` — ordered instructions naming the Figma layer, the CSS selector and the target value, e.g. \"font-size on `p.amount`: 28px → 32px\", \"Gap: … the page's gap is about 18px; set it to 10px\", \"Missing: Figma «Row · Salary» … add it\" — plus meanDiff and the paths of figma.png / render.png / diff.png / side.png. The default answer is compact (a few hundred tokens); detail: 'full' adds per-hotspot evidence and attaches side.png. Local Mode only; needs Chrome, Chromium, Edge or Brave (or FIGMA_COMPARE_CHROME). Requires the Desktop Bridge plugin.",
			inputSchema: z.object({
			nodeId: z.string().describe("Figma frame/node to compare against, e.g. '68:7199'."),
			url: z.string().describe("The implementation: http(s) URL, file:// URL, or a local file path (e.g. ~/project/index.html). Query strings and hashes work for all of them (e.g. '~/site/index.html?state=open')."),
			scale: z.number().min(0.5).max(3).optional().default(1).describe("Pixel density for both sides (default 1). Use 2 to check fine details like 1px borders."),
			waitMs: z.number().min(0).max(20000).optional().default(500).describe("Extra wait after the page's load event and fonts are ready, for animations or late scripts (default 500)."),
			threshold: z.number().min(1).max(255).optional().default(24).describe("Per-pixel difference (0–255 average of RGB) that counts as 'differs' and marks hotspot cells (default 24)."),
			outDir: z.string().optional().describe("Where to write the images (default: a new folder in the system temp dir)."),
			fileKey: z.string().optional().describe("Run against this connected file (see figma_list_open_files) instead of the active one. Use it when several files are connected."),
			ignore: z.array(z.string()).max(100).optional().describe("Known, accepted differences to leave out: Figma layer ids or exact layer names (their children too), or CSS selector fragments of page elements. Their area is excluded from the pixel diff and they get no todo items. Pass the same list every round."),
			ignoreText: z.boolean().optional().describe("Layout check for pages whose data differ from the mockup (other names, numbers, row texts): text areas are excluded from the pixel diff, and text content, text widths and sizes that follow their content (text layers, hug boxes) are not reported. Fonts, colours, spacing, positions and fixed sizes are still checked."),
			detail: z.enum(["todo", "full"]).optional().default("todo").describe('"todo" (default): verdict, the fix list, scores and image paths — a few hundred tokens. "full": also every hotspot with Figma values, the matched element and its issues, plus the side-by-side image inline. Use full only when a todo item is unclear.'),
			image: z.boolean().optional().describe("Attach side.png (Figma | page | diff) to the result. Default: only with detail \"full\". The files are always written to outDir."),
			atTime: z.union([z.number().min(0), z.array(z.number().min(0)).min(1).max(12)]).optional().describe("Animation check: moment(s) in seconds since load, e.g. [0, 0.2, 0.5, 1]. Figma's frame comes from its Motion timeline (exported as a GIF), the page is paused with every CSS/Web animation seeked to the same time. Returns a per-moment diff and which animated layers drift, with their Figma animation (preset, duration, delay, easing). JS-driven (requestAnimationFrame) animation cannot be seeked."),
			}),
		},
		async ({ nodeId, url, scale = 1, waitMs = 500, threshold = 24, outDir, atTime, fileKey, detail = "todo", image, ignore, ignoreText = false }) => {
			try {
				const chrome = findChrome();
				if (!chrome) throw new Error("No Chrome, Chromium, Edge or Brave found. Install one, or set FIGMA_COMPARE_CHROME to the browser binary.");
				const pageUrl = toPageUrl(url);
				const connector = await getDesktopConnector();

				const layersRes = await connector.executeCodeViaUI(LAYERS_SCRIPT(nodeId), 15000, fileKey);
				if (layersRes && layersRes.success === false) throw new Error(layersRes.error || "Could not read the frame's layers");
				const info = layersRes?.result ?? layersRes;
				const width = Math.round(info.width), height = Math.round(info.height);

				const shot = await connector.captureScreenshot(nodeId, { format: "PNG", scale, fullResolution: true, fileKey });
				if (!shot?.success || !shot.image?.base64) throw new Error(shot?.error || "Figma export failed");
				const ref = cropToFrame(decodePng(Buffer.from(shot.image.base64, "base64")), info.bleed, width, height, scale);

				const dir = path.resolve(outDir ? outDir.replace(/^~(?=\/)/, os.homedir()) : path.join(os.tmpdir(), "figma-compare", `${nodeId.replace(/[^\w]+/g, "_")}-${Date.now()}`));
				fs.mkdirSync(dir, { recursive: true });
				const work = fs.mkdtempSync(path.join(os.tmpdir(), "figma-compare-chrome-"));
				const times = atTime === undefined ? undefined : (Array.isArray(atTime) ? atTime : [atTime]);
				let page;
				try {
					page = await renderWithCdp(chrome, pageUrl, width, height, scale, waitMs, work, { times });
				} finally {
					fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
				}
				const got = page.image;
				// Hotspots are picked against child layers; the frame itself is the background fallback
				const childLayers = info.layers.filter((l: Layer) => l.depth > 0);
				const skip = ignoreRules(info.layers, page.elements, ignore ?? [], ignoreText);
				const res = compareImages(ref, skip.boxes.length ? maskBoxes(ref, got, skip.boxes, scale) : got, { scale, threshold, layers: childLayers });
				const elements = [{ i: -1, selector: "body", tag: "body", x: 0, y: 0, w: width, h: height, depth: 0, style: page.bodyStyle }, ...page.elements].filter((e) => e.style);
				const audit = auditPairs(info.layers, elements as any);
				for (const h of res.hotspots) diagnoseHotspot(h as any, info.layers, elements as any, audit);
				scanLayers(audit, info.layers, layerDiffs(res, info.layers, scale), res.hotspots as any);
				const global = globalFindings(info.layers, page.elements, page.consoleErrors, page.failedRequests);
				const todo = buildTodo(global, res.hotspots as any, 12, audit, info.layers, skip.keep);
				const side = sideBySide(ref, got, res.diff);
				fs.writeFileSync(path.join(dir, "figma.png"), encodePng(ref));
				fs.writeFileSync(path.join(dir, "render.png"), encodePng(got));
				fs.writeFileSync(path.join(dir, "diff.png"), encodePng(res.diff));
				const sidePng = encodePng(side);
				fs.writeFileSync(path.join(dir, "side.png"), sidePng);

				const motion = times && page.frames ? await compareMotion(connector, nodeId, info.layers, page.frames, ref, scale, dir, got, page.animations, fileKey) : undefined;
				const { diff: _diff, diffAt: _diffAt, hotspots, ...report } = res;
				const real = hotspots.filter((h) => !h.minor).slice(0, 12);
				const actionable = todo.filter((t) => !t.startsWith("Text width"));
				const verdict = !actionable.length ? (todo.length ? "matches (only a font-version note)" : res.meanDiff < 3 ? "matches" : "matches except antialiasing (minor hotspots only)")
					: res.meanDiff < 8 ? "close — apply the todo list" : "differs noticeably — apply the todo list, top first";
				const attach = image ?? detail === "full";
				const imageBlock = attach ? [{ type: "image" as const, data: sidePng.toString("base64"), mimeType: "image/png" }] : [];
				if (detail !== "full") {
					return {
						content: [
							{
								type: "text" as const,
								text: JSON.stringify({
									verdict,
									todo,
									...(motion ? { motion: { todo: motion.todo, frames: motion.frames.map((f: any) => ({ t: f.t, meanDiff: f.meanDiff })), sheet: path.join(dir, motion.sheet) } } : {}),
									...(skip.summary ? { ignored: skip.summary } : {}),
									meanDiff: report.meanDiff,
									differingPixelsPct: report.differingPixelsPct,
									size: `${width}x${height}@${scale}x`,
									images: { side: path.join(dir, "side.png"), figma: path.join(dir, "figma.png"), render: path.join(dir, "render.png"), diff: path.join(dir, "diff.png") },
									how_to_read: "Apply `todo` top first ([Figma layer] property on `selector`: current → target), then re-run. Fonts: first means nothing else can match until the font loads. Empty todo = done. Re-run with detail: \"full\" for per-hotspot evidence if an item is unclear; images are on disk — hand their paths to a subagent rather than pasting them.",
								}),
							},
							...imageBlock,
						],
					};
				}
				// Full detail: drop advice that only repeats issues
				const slim = (h: any) => {
					const { advice, ...rest } = h;
					return advice && Array.isArray(h.issues) && h.issues.length && advice === h.issues.join(" ") ? rest : h;
				};
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								nodeId, url: pageUrl, verdict,
								todo,
								...(motion ? { motion } : {}),
								...report,
								hotspots: [...real, ...hotspots.filter((h) => h.minor).slice(0, 4)].map(slim),
								pageElements: page.elements.length,
								outDir: dir,
								files: ["figma.png", "render.png", "diff.png", "side.png"],
								how_to_read: "Start with `todo`: concrete fixes, most important first, each naming the Figma layer [in brackets] and the CSS property to change with the target value. Then re-run this tool. Each hotspot has: kind (shift = right element, wrong place; color = average colour differs; detail = same colour, different edges), the Figma layer and its design values (`figma`), the page element that renders it (`element`: selector, box, the font Chrome actually used), and `issues`. Hotspots with minor: true are text antialiasing only — ignore them. If `todo` starts with Fonts:, fix fonts first; nothing else will match until the right font renders.",
							}),
						},
						...imageBlock,
					],
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				logger.error({ error }, "Compare render failed");
				return { content: [{ type: "text" as const, text: JSON.stringify({ error: message, hint: "Needs Local Mode, a Chrome-family browser, and the Desktop Bridge plugin connected." }) }], isError: true };
			}
		},
	);
}

type Box = { x: number; y: number; w: number; h: number };

/**
 * What to leave out of a comparison: listed layers (by id or exact name, with
 * their descendants), listed selector fragments, and with ignoreText the text
 * areas of both sides. Returns the boxes to blank in the pixel diff and the
 * filter for todo items.
 */
export function ignoreRules(layers: Layer[], elements: Array<{ selector: string; x: number; y: number; w: number; h: number; text?: string; textBox?: Box }>, entries: string[], ignoreText: boolean): { boxes: Box[]; keep?: (issue: string, layerId?: string) => boolean; summary?: string } {
	const ids = new Set<string>();
	for (const l of layers) if (l.depth > 0 && (entries.includes(l.id) || entries.includes(l.name))) ids.add(l.id);
	for (let grew = ids.size > 0; grew;) {
		grew = false;
		for (const l of layers) if (l.parent && ids.has(l.parent) && !ids.has(l.id)) { ids.add(l.id); grew = true; }
	}
	const selectors = entries.filter((e) => !layers.some((l) => l.id === e || l.name === e));
	const names = new Set(layers.filter((l) => ids.has(l.id)).map((l) => l.name));
	const byId = new Map(layers.map((l) => [l.id, l]));
	const matchesSelector = (sel: string) => selectors.some((f) => sel.includes(f));

	const boxes: Box[] = layers.filter((l) => ids.has(l.id) && l.w > 0 && l.h > 0).map((l) => ({ x: l.x, y: l.y, w: l.w, h: l.h }));
	for (const e of elements) if (selectors.length && matchesSelector(e.selector)) boxes.push({ x: e.x, y: e.y, w: e.w, h: e.h });
	if (ignoreText) {
		for (const l of layers) if (l.type === "TEXT" && l.w > 0 && l.h > 0) boxes.push({ x: l.x, y: l.y, w: l.w, h: l.h });
		for (const e of elements) if (e.text && e.textBox) boxes.push(e.textBox);
	}
	if (!ids.size && !selectors.length && !ignoreText) return { boxes };

	const keep = (issue: string, layerId?: string): boolean => {
		if (layerId && ids.has(layerId)) return false;
		const named = /Figma «([^»]+)»/.exec(issue)?.[1];
		if (named && names.has(named)) return false;
		if (selectors.length) for (const m of issue.matchAll(/`([^`]+)`/g)) if (matchesSelector(m[1])) return false;
		if (ignoreText) {
			if (/^(Text differs|Text width)/.test(issue)) return false;
			const l = layerId ? byId.get(layerId) : undefined;
			if (/^(Size|Text box height|width on|height on)/.test(issue.replace(/^\[[^\]]*\] /, ""))) {
				if (l?.type === "TEXT") return false;
				const sz = l?.props?.sizing;
				if (sz && (sz.w === "HUG" || sz.h === "HUG")) return false;
			}
		}
		return true;
	};
	const parts = [
		ids.size ? `${ids.size} layer(s)` : null,
		selectors.length ? `elements matching ${selectors.map((x) => `«${x}»`).join(", ")}` : null,
		ignoreText ? "text content and content-sized boxes" : null,
	].filter(Boolean);
	return { boxes, keep, summary: `Left out of the diff and the todo: ${parts.join("; ")}.` };
}

/** A copy of `got` with each box replaced by the reference pixels, so it adds nothing to the diff. */
export function maskBoxes(ref: Rgba, got: Rgba, boxes: Box[], scale: number): Rgba {
	const out = { width: got.width, height: got.height, data: new Uint8Array(got.data) };
	const w = Math.min(ref.width, got.width), h = Math.min(ref.height, got.height);
	for (const b of boxes) {
		const x0 = Math.max(0, Math.floor(b.x * scale)), y0 = Math.max(0, Math.floor(b.y * scale));
		const x1 = Math.min(w, Math.ceil((b.x + b.w) * scale)), y1 = Math.min(h, Math.ceil((b.y + b.h) * scale));
		for (let y = y0; y < y1; y++) {
			const rs = (y * ref.width + x0) * 4, gs = (y * got.width + x0) * 4;
			out.data.set(ref.data.subarray(rs, rs + (x1 - x0) * 4), gs);
		}
	}
	return out;
}
