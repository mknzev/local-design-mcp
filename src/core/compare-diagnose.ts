/**
 * Turns a pixel comparison into concrete instructions.
 *
 * 1. Pair every Figma layer with the page element that renders it (box overlap + text).
 * 2. Audit each pair property by property — text, the font Chrome really used,
 *    size/weight/line-height/letter-spacing, colours, gradient direction, radius,
 *    shadow, opacity, size and position — independent of how many pixels changed,
 *    so subtle mistakes (a 6px radius, a missing soft shadow) are still caught.
 * 3. Collapse cascades: children that moved with their parent are not reported;
 *    auto-layout children drifting by k, 2k, 3k px become one "gap" instruction.
 * 4. Explain pixel hotspots that the audit cannot see (extra/missing content,
 *    pseudo-elements, images) using colours that exist on one side only.
 * The result is `todo`: short, ordered, each line naming the layer, the CSS
 * selector and the target value.
 */

import type { DomElement } from "./cdp-render.js";

export interface LayerProps {
	fill?: string;
	fillOpacity?: number;
	gradient?: string[];
	/** CSS angle of a linear gradient (0deg = to top, clockwise) */
	gradientAngle?: number;
	image?: boolean;
	radius?: number;
	shadow?: { x: number; y: number; blur: number; spread: number; color: string; alpha: number };
	innerShadow?: { x: number; y: number; blur: number; spread: number; color: string; alpha: number };
	backgroundBlur?: number;
	layerBlur?: number;
	stroke?: { color: string; opacity: number; weight: number; align: string };
	rotation?: number;
	clips?: boolean;
	opacity?: number;
	text?: {
		chars: string; family: string; style: string; weight: number; size: number; lineHeight?: number | "AUTO"; letterSpacing?: number;
		autoResize?: string; align?: string; textCase?: string; decoration?: string;
		segments?: Array<{ chars: string; family: string; style: string; weight: number; size: number; fill?: string }>;
		/** Set on synthetic layers that stand for one styled run of a mixed-style text */
		segmentOf?: string;
	};
	layout?: { mode: string; gap: number; padding: number[]; wrap?: boolean; between?: boolean };
	/** Auto-layout sizing per axis: FILL stretches with the parent, HUG follows the content */
	sizing?: { w: "FIXED" | "HUG" | "FILL"; h: "FIXED" | "HUG" | "FILL" };
	/** Partial ellipse (ring / pie): sweep in degrees and inner radius ratio */
	arc?: { sweep: number; inner: number };
	/** Text of all descendant text layers (frames/groups), used to match containers */
	allText?: string;
}

export interface DiagLayer {
	id: string;
	name: string;
	type: string;
	x: number;
	y: number;
	w: number;
	h: number;
	depth: number;
	parent?: string;
	props?: LayerProps;
}

export interface DiagHotspot {
	kind: string;
	x: number;
	y: number;
	width: number;
	height: number;
	figmaColor: string;
	renderColor: string;
	figmaContrast?: number;
	renderContrast?: number;
	/** A colour that covers part of the render but does not occur in Figma's version of the area */
	newColor?: string;
	/** A colour from Figma's version of the area that the render lacks */
	lostColor?: string;
	likelyOffset?: { dx: number; dy: number };
	layer?: { id: string; name: string; type: string; path: string };
	figma?: Record<string, unknown>;
	element?: { selector: string; box: string; text?: string; renderedFont?: string };
	issues?: string[];
	advice?: string;
	minor?: boolean;
}

type Rgb = [number, number, number, number];
type Box = { x: number; y: number; w: number; h: number };
const fromHex = (h: string): Rgb => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16), 1];
const parseCss = (c: string | undefined): Rgb | null => {
	if (!c) return null;
	const m = /rgba?\(([^)]+)\)/.exec(c);
	if (!m) return c.startsWith("#") ? fromHex(c) : null;
	const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
	return [p[0], p[1], p[2], p.length > 3 ? p[3] : 1];
};
const toHex = (c: Rgb) => "#" + c.slice(0, 3).map((v) => Math.round(v).toString(16).padStart(2, "0")).join("").toUpperCase();
const dist = (a: Rgb, b: Rgb) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
const px = (v: string | undefined): number | null => (v && /^-?[\d.]+px$/.test(v) ? parseFloat(v) : v === "normal" ? null : v && !isNaN(parseFloat(v)) ? parseFloat(v) : null);
const r1 = (n: number) => Math.round(n * 10) / 10;
const norm = (s: string) => s.replace(/[\s ]+/g, " ").replace(/[−–]/g, "-").trim().toLowerCase();
const fontKey = (f: string) => f.replace(/["']/g, "").replace(/\s+(Display|Text|Variable|VF)$/i, "").trim().toLowerCase();
const fmtBox = (b: Box) => `${r1(b.w)}×${r1(b.h)} at ${r1(b.x)},${r1(b.y)}`;
const GENERIC = /^(vector|rectangle|ellipse|group|frame|line|union|subtract|path|shape|polygon|star)(\s*\d+)?$/i;

function iou(a: Box, b: Box): number {
	const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
	const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
	const inter = ix * iy;
	return inter / (a.w * a.h + b.w * b.h - inter || 1);
}

/** A readable name: generic layer names ("Vector", "Rectangle 12") borrow their named parent's. */
export function displayName(layer: DiagLayer, layers: DiagLayer[]): string {
	if (!GENERIC.test(layer.name.trim())) return `«${layer.name}»`;
	const parent = layers.find((l) => l.id === layer.parent);
	return parent && parent.depth > 0 && !GENERIC.test(parent.name.trim()) ? `«${parent.name}» (${layer.name})` : `«${layer.name}»`;
}

function fontFallbackOf(layer: DiagLayer, el: DomElement): string | null {
	const T = layer.props?.text, f = el.renderedFonts?.[0];
	if (!T || !f) return null;
	return fontKey(f) === fontKey(T.family) || fontKey(f).startsWith(fontKey(T.family)) ? null : f;
}

/** Smallest layer containing the point; falls back to layers whose drop shadow reaches it. */
export function pickLayer(layers: DiagLayer[], x: number, y: number): { layer?: DiagLayer; viaShadow?: boolean } {
	let best: DiagLayer | undefined;
	for (const l of layers) {
		if (x < l.x || y < l.y || x > l.x + l.w || y > l.y + l.h) continue;
		if (!best || l.w * l.h < best.w * best.h || (l.w * l.h === best.w * best.h && l.depth > best.depth)) best = l;
	}
	if (!best || best.depth === 0) {
		for (const l of layers) {
			const s = l.props?.shadow;
			if (!s || l.depth === 0) continue;
			const reach = s.blur + Math.abs(s.spread);
			if (x >= l.x + s.x - reach && x <= l.x + l.w + s.x + reach && y >= l.y + s.y - reach && y <= l.y + l.h + s.y + reach) return { layer: l, viaShadow: true };
		}
	}
	return { layer: best };
}

/** Share of words in common (Jaccard), for matching containers by their text. */
export function textSimilarity(a: string, b: string): number {
	const A = new Set(norm(a).split(" ")), B = new Set(norm(b).split(" "));
	let inter = 0;
	for (const w of A) if (B.has(w)) inter++;
	return inter / (A.size + B.size - inter || 1);
}

function matchScore(layer: DiagLayer, e: DomElement, figmaTexts?: Set<string>): number {
	const chars = layer.props?.text?.chars;
	// A styled run of mixed text matches only the element (span) that holds exactly that run
	if (layer.props?.text?.segmentOf) return e.text && norm(e.text) === norm(chars!) && iou(e, layer) > 0 ? 1 : 0;
	// Same-size boxes a few px apart are the same thing moved: small elements lose all overlap quickly
	const sizeSim = Math.min(e.w, layer.w) / Math.max(e.w, layer.w, 1) * (Math.min(e.h, layer.h) / Math.max(e.h, layer.h, 1));
	const cdist = Math.hypot(e.x + e.w / 2 - (layer.x + layer.w / 2), e.y + e.h / 2 - (layer.y + layer.h / 2));
	const proximity = sizeSim > 0.8 ? sizeSim * Math.max(0, 1 - cdist / (Math.max(layer.w, layer.h) * 1.5 + 4)) : 0;
	const overlap = Math.max(iou(e, layer), proximity * 0.9);
	let score = overlap;
	// Containers: compare all the text inside (a list row is identified by its text, not just its box)
	const lt = layer.props?.allText, et = e.allText;
	if (!chars && lt && et && layer.depth > 0) {
		const sim = textSimilarity(lt, et);
		score += sim >= 0.95 ? 0.4 : sim >= 0.5 ? 0.1 : sim < 0.25 ? -0.5 : 0;
	}
	// An element showing another layer's text is that layer displaced, not this one with new text
	if (chars && e.text && figmaTexts && norm(e.text) !== norm(chars) && !(e.allText && norm(e.allText) === norm(chars)) && figmaTexts.has(norm(e.text))) return -1;
	if (chars) {
		if (e.text) {
			const a = norm(e.text), b = norm(chars);
			const whole = e.allText && norm(e.allText) === b; // text split into styled spans
			if (a === b || whole) score += 0.6; else if (a.includes(b) || b.includes(a)) score += 0.3; else if (overlap > 0.2) score += 0.05;
			if (e.textBox) score = Math.max(score, iou(e.textBox, layer) + (a === b ? 0.6 : 0));
		} else score -= 0.15;
	} else if (e.text && layer.type !== "FRAME" && layer.type !== "INSTANCE" && layer.type !== "COMPONENT") score -= 0.1;
	// Boxes of the same size (a full-screen overlay over the page, a card on its backdrop) are told
	// apart by what they paint
	const fill = layer.props?.fill, bg = !chars && fill && !layer.props?.image && !layer.props?.gradient ? parseCss(e.style?.background) : null;
	if (bg && bg[3] > 0.05) score += dist(bg, fromHex(fill!)) <= 12 ? 0.15 : -0.15;
	return score;
}

/** The page element that renders this layer, if any. */
export function matchElement(layer: DiagLayer, elements: DomElement[], spot?: Box): DomElement | undefined {
	return matchElementWith(layer, elements, spot);
}

function matchElementWith(layer: DiagLayer, elements: DomElement[], spot?: Box, figmaTexts?: Set<string>): DomElement | undefined {
	let best: DomElement | undefined, bestScore = 0;
	for (const e of elements) {
		let score = matchScore(layer, e, figmaTexts);
		if (spot && iou(e, spot) === 0 && iou(e, layer) < 0.5) score -= 0.2;
		if (score > bestScore) { best = e; bestScore = score; }
	}
	return bestScore >= 0.35 ? best : undefined;
}

/**
 * Which Figma layer's box the element's box should be compared with. Text often
 * sits directly in a padded element (chip, button, avatar) that Figma draws as a
 * separate frame/shape: compare the box with that shape, the type with the text.
 */
function geometryLayer(layer: DiagLayer, el: DomElement, layers: DiagLayer[]): DiagLayer {
	if (!layer.props?.text || layer.props.text.segmentOf) return layer;
	// The element is a padded box around its own text (chip, button): Figma draws that box as the text's parent frame
	const padded = el.textBox && (el.w - el.textBox.w > 8 || el.h - el.textBox.h > 6);
	const parent = layers.find((l) => l.id === layer.parent);
	if (padded && parent && parent.depth > 0 && !parent.props?.text && (parent.props?.layout || parent.props?.fill) && Math.abs(parent.w - el.w) < parent.w * 0.5 && Math.abs(parent.h - el.h) < 8
		// a text that stretches inside a wider row (a name next to badges) is still the text, not the row
		&& Math.abs(parent.w - el.w) < Math.abs(layer.w - el.w)) return parent;
	const own = el.textBox ? iou(el.textBox, layer) : iou(el, layer);
	if (iou(el, layer) > 0.7) return layer;
	let best = layer, bestIou = iou(el, layer);
	for (const l of layers) {
		if (l === layer || l.depth === 0 || l.props?.text) continue;
		const v = iou(el, l);
		if (v > bestIou + 0.2 && v > 0.5) { best = l; bestIou = v; }
	}
	return best === layer && own > 0 ? layer : best;
}

/** Splits a computed box-shadow list into drop and inset shadows. */
function splitShadows(v: string | undefined): { drop: string[]; inset: string[] } {
	const parts: string[] = [];
	let depth = 0, cur = "";
	for (const ch of v || "") { if (ch === "(") depth++; if (ch === ")") depth--; if (ch === "," && !depth) { parts.push(cur.trim()); cur = ""; } else cur += ch; }
	if (cur.trim()) parts.push(cur.trim());
	return { drop: parts.filter((p) => !/\binset\b/.test(p)), inset: parts.filter((p) => /\binset\b/.test(p)) };
}

function shadowCss(s: NonNullable<LayerProps["shadow"]>): string {
	const [r, g, b] = fromHex(s.color);
	return `${s.x}px ${s.y}px ${s.blur}px${s.spread ? ` ${s.spread}px` : ""} rgba(${r},${g},${b},${s.alpha})`;
}

interface PairInfo {
	layer: DiagLayer;
	el: DomElement;
	geo: DiagLayer;
	/** Element box minus layer box (position delta), after alignment for text */
	dx: number;
	dy: number;
}

/** Position delta for a pair; for text, the edge that lines up best (left/right/centre). */
function delta(layer: DiagLayer, el: DomElement, geo: DiagLayer): { dx: number; dy: number; textW?: number } {
	const T = geo === layer ? layer.props?.text : undefined;
	if (!T) return { dx: el.x - geo.x, dy: el.y - geo.y };
	const autoW = T.autoResize === "WIDTH_AND_HEIGHT";
	const tb = el.textBox && autoW ? { x: el.textBox.x, w: el.textBox.w } : { x: el.x, w: el.w };
	let dx = tb.x - geo.x;
	for (const d of [tb.x + tb.w - (geo.x + geo.w), tb.x + tb.w / 2 - (geo.x + geo.w / 2)]) if (Math.abs(d) < Math.abs(dx)) dx = d;
	return { dx, dy: el.y - geo.y, textW: autoW ? tb.w : undefined };
}

/** Property checks for a matched pair. Geometry can be suppressed (cascades). */
export function pairIssues(p: PairInfo, layers: DiagLayer[], opts: { geometry: boolean; fontsBroken?: boolean; insideRotation?: boolean }): string[] {
	const { layer, el, geo } = p;
	const issues: string[] = [];
	const P = layer.props || {};
	const S = el.style;
	const sel = `\`${el.selector}\``;
	const name = displayName(layer, layers), gname = geo === layer ? name : displayName(geo, layers);
	const isText = !!P.text;
	const fallback = fontFallbackOf(layer, el);

	// A wrong rotation changes the bounding box: report the rotation, not the box it produces
	const rotWrong = Math.abs((geo.props?.rotation ? -geo.props.rotation : 0) - (S.rotation ?? 0)) >= 1;
	// A fallback font distorts the text box, not the padded box around it (chip, avatar)
	if ((!fallback || geo !== layer) && !P.text?.segmentOf && !rotWrong && !opts.insideRotation) {
		const { dx, dy, textW } = delta(layer, el, geo);
		if (opts.geometry && (Math.abs(dx) >= 1.5 || Math.abs(dy) >= 1.5)) issues.push(`Position: ${sel} is ${r1(-dx) > 0 ? r1(-dx) + "px left of" : r1(dx) > 0 ? r1(dx) + "px right of" : "at the x of"} and ${dy > 0 ? r1(dy) + "px below" : dy < 0 ? r1(-dy) + "px above" : "level with"} Figma ${gname} (${r1(geo.x)},${r1(geo.y)}) — move it by ${r1(-dx)}, ${r1(-dy)} px.`.replace(" and level with", "").replace("at the x of and ", ""));
		if (geo !== layer || !isText) {
			const GL = geo.props?.layout;
			// A padded box around text (chip, button): the padding explains the size
			if (GL && el.textBox && Math.abs(el.w - geo.w) >= 1.5) {
				const padX = el.textBox.x - el.x, want = GL.padding[3];
				// Only a box that hugs its text is sized by its padding. A stretched (fill) or
				// centred box insets its text by more than the declared padding — there the
				// width is the cause, and the size/gap checks report it.
				const textChild = layers.find((l) => l.parent === geo.id && l.props?.text);
				const figmaInset = textChild ? textChild.x - geo.x : want;
				if (Math.abs(figmaInset - want) < 1.5 && Math.abs(padX - want) >= 1.5) issues.push(`padding-left/right on ${sel}: ${r1(padX)}px → ${want}px (Figma auto layout padding ${GL.padding.join(" ")}).`);
			}
			// Flex/grid gap read straight from the page's computed style
			if (GL && (GL.mode === "horizontal" || GL.mode === "vertical") && S.gap !== undefined && !GL.wrap) {
				const sameAxis = (GL.mode === "horizontal") === (S.flexDirection === "row");
				if (sameAxis && Math.abs(S.gap - GL.gap) >= 1) issues.push(`gap on ${sel}: ${r1(S.gap)}px → ${GL.gap}px (Figma ${GL.mode} auto layout spacing).`);
			}
			// A box sized by its text may differ by a few % with another font build; a box sized
			// from outside (fixed, or filling its parent) may not
			const hugW = !geo.props?.sizing || geo.props.sizing.w === "HUG";
			const textSized = !!el.allText && hugW && (opts.fontsBroken || (!!GL && Math.abs(el.w - geo.w) <= Math.max(3, geo.w * 0.05) && Math.abs(el.h - geo.h) <= 1.5));
			const paddingExplains = issues.some((i) => i.startsWith("padding"));
			if (!textSized && !paddingExplains && (Math.abs(el.w - geo.w) >= 1.5 || Math.abs(el.h - geo.h) >= 1.5)) {
				// A box that fills its row in Figma but came out bigger: a flex item grew with its content
				const pl = layers.find((l) => l.id === geo.parent)?.props?.layout;
				const sz = geo.props?.sizing;
				const grewW = sz?.w === "FILL" && el.w - geo.w >= 4 && pl?.mode === "horizontal", grewH = sz?.h === "FILL" && el.h - geo.h >= 4 && pl?.mode === "vertical";
				const hint = grewW || grewH ? ` In Figma it fills the free space of its ${grewW ? "row" : "column"}; a flex item that grew with its content needs ${grewW ? "min-width" : "min-height"}: 0 (and overflow: hidden / text-overflow: ellipsis on what is too long).` : "";
				issues.push(`Size: ${sel} is ${r1(el.w)}×${r1(el.h)}; Figma ${gname} is ${r1(geo.w)}×${r1(geo.h)}.${hint}`);
			}
		} else {
			const lhWrong = typeof P.text!.lineHeight === "number" && Math.abs((px(S.lineHeight) ?? -99) - (P.text!.lineHeight as number)) >= 1;
			const fixedW = P.text!.autoResize === "HEIGHT" || P.text!.autoResize === "NONE";
			if (fixedW && !S.inline && Math.abs(el.w - geo.w) >= 2) issues.push(`width on ${sel}: ${r1(el.w)}px → ${r1(geo.w)}px (Figma text box has a fixed width${Math.abs(el.h - geo.h) >= 2 ? `; it wraps to ${Math.round(el.h / (px(S.lineHeight) || el.h))} lines instead of ${Math.round(geo.h / (typeof P.text!.lineHeight === "number" ? P.text!.lineHeight : geo.h))}` : ""}).`);
			else if (Math.abs(el.h - geo.h) >= 2 && !lhWrong && !S.inline) issues.push(`Text box height: ${sel} is ${r1(el.h)}px; Figma ${r1(geo.h)}px — line-height or the text wraps.`);
			if (textW !== undefined && Math.abs(textW - geo.w) > Math.max(3, geo.w * 0.03)) issues.push(`Text width: ${sel} text is ${r1(textW)}px wide; Figma ${r1(geo.w)}px (${r1(((textW - geo.w) / geo.w) * 100)}%). If font-size, weight and letter-spacing already match, the font file differs from Figma's (another version of ${P.text!.family}) — use the same version or accept it.`);
		}
	}

	if (isText) {
		const T = P.text!;
		const mixed = (T.segments?.length || 0) > 1; // checked run by run on the spans instead
		const shown = el.allText && norm(el.allText) === norm(T.chars) ? el.allText : el.text;
		if (shown && norm(shown) !== norm(T.chars)) issues.push(`Text differs: Figma «${T.chars}», page «${shown}».`);
		const tt = S.textTransform || "none";
		if (T.segmentOf) { /* runs carry font + colour only */ } else {
		if (T.textCase === "UPPER" && tt !== "uppercase") issues.push(`text-transform on ${sel}: ${tt} → uppercase.`);
		if (T.textCase === "LOWER" && tt !== "lowercase") issues.push(`text-transform on ${sel}: ${tt} → lowercase.`);
		if (T.textCase === "TITLE" && tt !== "capitalize") issues.push(`text-transform on ${sel}: ${tt} → capitalize.`);
		if (!T.textCase && tt !== "none") issues.push(`text-transform on ${sel}: ${tt} → none (Figma shows the text as typed).`);
		const deco = S.textDecoration || "none";
		if (T.decoration === "UNDERLINE" && !deco.includes("underline")) issues.push(`text-decoration on ${sel}: ${deco} → underline.`);
		if (T.decoration === "STRIKETHROUGH" && !deco.includes("line-through")) issues.push(`text-decoration on ${sel}: ${deco} → line-through.`);
		if (!T.decoration && deco !== "none") issues.push(`text-decoration on ${sel}: ${deco} → none.`);
		if (T.align && T.autoResize !== "WIDTH_AND_HEIGHT" && S.textAlign) {
			const want = { LEFT: "left", CENTER: "center", RIGHT: "right", JUSTIFIED: "justify" }[T.align];
			const got = S.textAlign === "start" ? "left" : S.textAlign === "end" ? "right" : S.textAlign;
			if (want && got !== want) issues.push(`text-align on ${sel}: ${got} → ${want}.`);
		}
		}
		if (fallback && !mixed) {
			const declared = S.fontFamily.toLowerCase().includes(T.family.toLowerCase());
			issues.push(declared
				? `Font fallback: Figma uses ${T.family} ${T.style}; Chrome drew «${fallback}» because ${T.family} is not available to the page — load it (@font-face with the font file, or Google Fonts).`
				: `Font: Figma uses ${T.family} ${T.style}; ${sel} declares font-family: ${S.fontFamily} (Chrome drew «${fallback}») — set font-family: "${T.family}".`);
		}
		const fs = px(S.fontSize);
		if (!mixed && fs !== null && Math.abs(fs - T.size) >= 0.5) issues.push(`font-size on ${sel}: ${fs}px → ${T.size}px.`);
		if (!mixed && T.weight && Number(S.fontWeight) !== T.weight) issues.push(`font-weight on ${sel}: ${S.fontWeight} → ${T.weight} (${T.style}).`);
		const lh = px(S.lineHeight);
		if (T.letterSpacing === undefined) T.letterSpacing = 0;
		if (!T.segmentOf && typeof T.lineHeight === "number" && (lh === null || Math.abs(lh - T.lineHeight) >= 1)) issues.push(`line-height on ${sel}: ${S.lineHeight} → ${T.lineHeight}px.`);
		const ls = S.letterSpacing === "normal" ? 0 : px(S.letterSpacing);
		if (!T.segmentOf && ls !== null && Math.abs(ls - (T.letterSpacing ?? 0)) >= 0.2) issues.push(`letter-spacing on ${sel}: ${r1(ls)}px → ${T.letterSpacing}px.`);
		const c = parseCss(S.color);
		if (!mixed && P.fill && c && dist(c, fromHex(P.fill)) > 4) issues.push(`color on ${sel}: ${toHex(c)} → ${P.fill}.`);
	}

	if (!isText || geo !== layer) {
		const G = geo.props || {};
		const bg = parseCss(S.background);
		const drawsOwnBox = !["svg", "path", "img", "g", "circle", "rect", "line", "polyline", "polygon"].includes(el.tag);
		if (G.fill && !G.image && drawsOwnBox) {
			if (bg && bg[3] > 0.05 && dist(bg, fromHex(G.fill)) > 4) issues.push(`background on ${sel}: ${toHex(bg)} → ${G.fill}${G.fillOpacity ? ` at ${G.fillOpacity * 100}% opacity` : ""}.`);
			else if ((!bg || bg[3] <= 0.05) && !S.backgroundImage) issues.push(`background on ${sel}: none → ${G.fill}.`);
		}
		if (geo.type === "LINE" && G.stroke) {
			const want = fromHex(G.stroke.color), drawn = bg && bg[3] > 0.05 ? bg : parseCss(S.border);
			if (!drawn) issues.push(`Line ${sel} draws nothing: give it background ${G.stroke.color} (${G.stroke.weight}px tall) or a border.`);
			else if (dist(drawn, want) > 8) issues.push(`Line colour on ${sel}: ${toHex(drawn)} → ${G.stroke.color}.`);
		} else if (!G.fill && !G.gradient && !G.image && drawsOwnBox && geo.depth > 0 && bg && bg[3] > 0.05) {
			const covered = layers.some((l) => l !== geo && l.props?.fill && iou(l, el) > 0.8 && dist(fromHex(l.props.fill), bg) <= 12);
			if (!covered) issues.push(`Extra background on ${sel}: ${toHex(bg)} → transparent (Figma ${gname} has no fill).`);
		}
		if (G.gradient && drawsOwnBox) {
			const stops = (S.backgroundImage?.match(/rgba?\([^)]+\)/g) || []).map((s) => parseCss(s)!);
			const want = G.gradient.map(fromHex);
			if (!stops.length) issues.push(`background on ${sel}: Figma has a gradient ${G.gradient.join(" → ")}; the page has none.`);
			else if (stops.length >= 2 && dist(stops[0], want[want.length - 1]) <= 12 && dist(stops[stops.length - 1], want[0]) <= 12 && dist(stops[0], want[0]) > 12) issues.push(`Gradient on ${sel} is reversed: Figma runs ${G.gradient.join(" → ")}; the page runs ${stops.map(toHex).join(" → ")}.`);
			else if (stops.length >= 2 && (dist(stops[0], want[0]) > 12 || dist(stops[stops.length - 1], want[want.length - 1]) > 12)) issues.push(`Gradient colours on ${sel}: ${stops.map(toHex).join(" → ")} → ${G.gradient.join(" → ")}.`);
		}
		if (drawsOwnBox) {
			// Radii larger than half the box all look the same: compare what is drawn
			const half = Math.min(el.w, el.h) / 2, halfG = Math.min(geo.w, geo.h) / 2;
			const rad = Math.min(px(S.borderRadius) ?? 0, half);
			if (G.radius !== undefined && Math.abs(rad - Math.min(G.radius, halfG)) >= 1) issues.push(`border-radius on ${sel}: ${r1(px(S.borderRadius) ?? 0)}px → ${G.radius}px.`);
			if (G.radius === undefined && rad >= 1 && geo.type !== "ELLIPSE") issues.push(`border-radius on ${sel}: ${r1(rad)}px → 0 (Figma corners are square).`);
			const sh = splitShadows(S.boxShadow);
			const ring = (d: string) => /\b0px 0px 0px\b/.test(d); // spread-only rings stand in for OUTSIDE strokes / focus rings
			const drops = sh.drop.filter((d) => !ring(d) || (G.shadow && G.shadow.blur === 0));
			if (G.shadow && !drops.length && !(G.shadow.blur === 0 && sh.drop.some(ring))) issues.push(`Missing shadow on ${sel}: box-shadow: ${shadowCss(G.shadow)};`);
			if (!G.shadow && drops.length && geo.depth > 0) issues.push(`Extra shadow on ${sel} (Figma ${gname} has none): ${drops.join(", ")}.`);
			if (G.gradientAngle !== undefined && S.backgroundImage) {
				const m = /linear-gradient\((-?[\d.]+)deg/.exec(S.backgroundImage);
				const named: Record<string, number> = { "to top": 0, "to right": 90, "to bottom": 180, "to left": 270 };
				const got = m ? parseFloat(m[1]) : Object.entries(named).find(([k]) => S.backgroundImage!.includes(`linear-gradient(${k}`))?.[1] ?? (S.backgroundImage.startsWith("linear-gradient(rgb") ? 180 : undefined);
				if (got !== undefined) {
					const diff = Math.abs(((got - G.gradientAngle + 540) % 360) - 180);
					if (diff > 8 && diff < 172) issues.push(`Gradient angle on ${sel}: ${got}deg → ${G.gradientAngle}deg.`);
				}
			}
		}
	}
	if (!isText || geo !== layer) {
		const G = geo.props || {};
		const drawsOwnBox = !["svg", "path", "img", "g", "circle", "rect", "line", "polyline", "polygon"].includes(el.tag);
		if (drawsOwnBox) {
			// Strokes: INSIDE ≈ border with box-sizing: border-box (or inset box-shadow), OUTSIDE ≈ outline / spread shadow
			if (G.stroke && geo.type !== "LINE") {
				const want = fromHex(G.stroke.color); want[3] = G.stroke.opacity;
				const css = `${G.stroke.weight}px solid ${G.stroke.opacity < 1 ? `rgba(${want[0]},${want[1]},${want[2]},${G.stroke.opacity})` : G.stroke.color}`;
				const rings = [S.border, S.outline].filter(Boolean) as string[];
				const ringShadow = [...splitShadows(S.boxShadow).drop, ...splitShadows(S.boxShadow).inset].some((d) => { const n = (d.match(/-?[\d.]+px/g) || []).map(parseFloat); return n.length >= 4 && n[0] === 0 && n[1] === 0 && n[2] === 0 && n[3] > 0; });
				if (!rings.length && !ringShadow) issues.push(`Missing border on ${sel}: ${G.stroke.align === "OUTSIDE" ? `outline: ${css}` : `border: ${css}`} (Figma stroke ${G.stroke.weight}px ${G.stroke.align.toLowerCase()}).`);
				else if (rings.length) {
					const w = parseFloat(rings[0]), c = parseCss(rings[0]);
					const snapped = G.stroke.weight % 1 !== 0 && (w === Math.floor(G.stroke.weight) || w === Math.ceil(G.stroke.weight)); // Chrome rounds fractional borders to device pixels
					if (Math.abs(w - G.stroke.weight) >= 0.5 && !snapped) issues.push(`border width on ${sel}: ${w}px → ${G.stroke.weight}px.`);
					if (c && (dist(c, want) > 8 || Math.abs((c[3] ?? 1) - G.stroke.opacity) > 0.08)) issues.push(`border colour on ${sel}: ${toHex(c)}${c[3] < 1 ? ` at ${Math.round(c[3] * 100)}%` : ""} → ${G.stroke.color}${G.stroke.opacity < 1 ? ` at ${Math.round(G.stroke.opacity * 100)}%` : ""}.`);
				}
			}
			if (!G.stroke && S.border && geo.depth > 0) issues.push(`Extra border on ${sel} (Figma ${gname} has no stroke): ${S.border}.`);
			if (G.innerShadow && !splitShadows(S.boxShadow).inset.length) {
				const i = G.innerShadow, [r, g, b] = fromHex(i.color);
				issues.push(`Missing inner shadow on ${sel}: box-shadow: inset ${i.x}px ${i.y}px ${i.blur}px${i.spread ? ` ${i.spread}px` : ""} rgba(${r},${g},${b},${i.alpha});`);
			}
			if (G.backgroundBlur) {
				const m = /blur\(([\d.]+)px\)/.exec(S.backdropFilter || ""), want = G.backgroundBlur / 2;
				if (!m) issues.push(`Missing backdrop-filter on ${sel}: backdrop-filter: blur(${want}px) (Figma background blur ${G.backgroundBlur} = CSS blur(${want}px)). Nothing in this element or its parents may use mix-blend-mode, or the blur silently turns off.`);
				else if (Math.abs(parseFloat(m[1]) - want) > 1) issues.push(`backdrop-filter on ${sel}: blur(${m[1]}px) → blur(${want}px) (Figma radius ${G.backgroundBlur} / 2).`);
			} else if (S.backdropFilter && geo.depth > 0) issues.push(`Extra backdrop-filter on ${sel} (Figma has no background blur): ${S.backdropFilter}.`);
		}
		if (G.layerBlur) {
			const m = /blur\(([\d.]+)px\)/.exec(S.filter || ""), want = G.layerBlur / 2;
			if (!m) issues.push(`Missing blur on ${sel}: filter: blur(${want}px) (Figma layer blur ${G.layerBlur} / 2).`);
			else if (Math.abs(parseFloat(m[1]) - want) > 1.5) issues.push(`filter on ${sel}: blur(${m[1]}px) → blur(${want}px) (Figma radius ${G.layerBlur} / 2).`);
		}
		// Figma rotation is counter-clockwise; CSS rotate() is clockwise
		const wantRot = G.rotation ? -G.rotation : 0, gotRot = S.rotation ?? 0;
		if (Math.abs(wantRot - gotRot) >= 1) issues.push(`rotation on ${sel}: ${gotRot ? `rotate(${gotRot}deg)` : "none"} → ${wantRot ? `transform: rotate(${wantRot}deg)` : "none"}${G.rotation ? ` (Figma ${G.rotation}° is counter-clockwise; CSS turns clockwise)` : ""}.`);
		if (G.clips && geo.depth > 0) {
			const kids = layers.filter((l) => l.parent === geo.id);
			const spills = kids.some((k) => k.x < geo.x - 1 || k.y < geo.y - 1 || k.x + k.w > geo.x + geo.w + 1 || k.y + k.h > geo.y + geo.h + 1);
			if (spills && (!S.overflow || S.overflow === "visible")) issues.push(`overflow on ${sel}: visible → hidden (Figma ${gname} clips its content, and some children reach outside it).`);
		}
	}
	const op = parseFloat(S.opacity), want = P.opacity ?? 1;
	if (!isNaN(op) && Math.abs(op - want) > 0.05) issues.push(`opacity on ${sel}: ${op} → ${want}.`);
	// "Different font version" only holds when the type settings themselves match
	if (issues.some((i) => /^(Font|font-|letter-spacing|Text differs)/.test(i))) return issues.filter((i) => !i.startsWith("Text width"));
	return issues;
}

export interface Audit {
	pairs: Map<string, PairInfo>;
	gapContainers: Set<string>;
	figmaTexts: Set<string>;
	fontsBroken: boolean;
	/** False when the layer's offset is explained by its parent (cascade) or by an auto-layout gap drift */
	reportGeometry: (layer: DiagLayer, dx: number, dy: number) => boolean;
	/** Layer id → issues */
	issues: Map<string, string[]>;
	/** Drift findings for auto-layout containers */
	layout: string[];
	missing: DiagLayer[];
	/** The page elements the pairs were chosen from */
	elements?: DomElement[];
}

/**
 * Pairs layers with elements and audits them. Geometry is reported only where
 * a layer moved relative to its parent — children that moved with the parent
 * are a cascade of the same mistake.
 */
export function auditPairs(layersIn: DiagLayer[], elements: DomElement[]): Audit {
	const layers = [...layersIn];
	for (const l of layersIn) {
		const segs = l.props?.text?.segments;
		if (!segs || segs.length < 2) continue;
		segs.forEach((sg, i) => {
			if (!sg.chars.trim()) return;
			layers.push({ id: `${l.id}#${i}`, name: `${l.name} «${sg.chars.trim()}»`, type: "TEXT", x: l.x, y: l.y, w: l.w, h: l.h, depth: l.depth + 1, parent: l.id,
				props: { fill: sg.fill, text: { chars: sg.chars.trim(), family: sg.family, style: sg.style, weight: sg.weight, size: sg.size, segmentOf: l.id } } });
		});
	}
	const pairs = new Map<string, PairInfo>();
	const missing: DiagLayer[] = [];
	const figmaTexts = new Set(layers.filter((l) => !l.props?.text?.segmentOf).map((l) => l.props?.text?.chars).filter(Boolean).map((t) => norm(t!)));
	// One element renders one box layer (it may also carry that box's text): assign best pairs first
	const scored: Array<{ layer: DiagLayer; e: DomElement; s: number }> = [];
	for (const layer of layers) {
		if (layer.w < 1 || layer.h < 1) continue;
		for (const e of elements) {
			if (e.i === -1 && layer.depth > 0) continue; // <body> stands for the frame only
			let sc = matchScore(layer, e, figmaTexts);
			// The frame itself: <body> and the page's own wrapper (.card filling the viewport) cover the same box.
			// Prefer the element that paints it (background, radius, shadow), then any real element over <body>.
			if (layer.depth === 0 && e.i !== -1 && sc > 0.3) {
				const painted = !!parseCss(e.style?.background)?.[3] || (px(e.style?.borderRadius) ?? 0) > 0 || !!e.style?.boxShadow;
				sc += painted ? 0.1 : 0.01; // a few px of height (fallback font) must not hand the frame back to <body>
			}
			if (sc > 0.3) scored.push({ layer, e, s: sc });
		}
	}
	scored.sort((a, b) => b.s - a.s);
	const chosen = new Map<string, { e: DomElement; s: number }>();
	const boxTaken = new Set<number>(), textTaken = new Set<number>();
	for (const c of scored) {
		if (chosen.has(c.layer.id)) continue;
		const isText = !!c.layer.props?.text;
		const taken = isText ? textTaken : boxTaken;
		if (taken.has(c.e.i) && c.layer.depth > 0 && !c.layer.props?.text?.segmentOf) continue;
		chosen.set(c.layer.id, { e: c.e, s: c.s });
		if (c.layer.depth > 0) taken.add(c.e.i);
	}
	for (const layer of layers) {
		if (layer.w < 1 || layer.h < 1) continue;
		const ch = chosen.get(layer.id);
		const best = ch?.e, bestScore = ch?.s ?? 0;
		const exactText = !!layer.props?.text && !!best?.text && norm(best.text) === norm(layer.props.text.chars);
		// A container whose whole text matches is the same block even if it moved
		const exactBlock = !layer.props?.text && !!layer.props?.allText && !!best?.allText && textSimilarity(layer.props.allText, best.allText) >= 0.95;
		const strict = layer.depth === 0 ? 0.5 : exactBlock ? 0.35 : layer.props?.text ? (exactText ? 0.6 : 0.75) : 0.6;
		if (best && bestScore >= strict) {
			const geo = geometryLayer(layer, best, layers);
			const { dx, dy } = delta(layer, best, geo);
			pairs.set(layer.id, { layer, el: best, geo, dx, dy });
		} else if (layer.depth > 0 && !layer.props?.text?.segmentOf && (layer.props?.text || ["VECTOR", "INSTANCE", "FRAME", "RECTANGLE", "ELLIPSE", "BOOLEAN_OPERATION", "LINE"].includes(layer.type))) {
			missing.push(layer);
		}
	}

	// Second pass: an unmatched child of a matched parent is usually that parent's element's child of
	// the same size (a toggle knob moved further than its own size)
	const byIdEarly = new Map(layers.map((l) => [l.id, l]));
	for (const m of [...missing]) {
		const pp = m.parent ? pairs.get(m.parent) : undefined;
		if (!pp || m.props?.text) continue;
		const kids = elements.filter((e) => e.parent === pp.el.i && !e.text && Math.abs(e.w - m.w) <= m.w * 0.2 + 1 && Math.abs(e.h - m.h) <= m.h * 0.2 + 1);
		const taken = new Set([...pairs.values()].map((p) => p.el.i));
		const cand = kids.filter((k) => !taken.has(k.i)).sort((a, b) => Math.hypot(a.x - m.x, a.y - m.y) - Math.hypot(b.x - m.x, b.y - m.y))[0];
		if (cand) { const { dx, dy } = delta(m, cand, m); pairs.set(m.id, { layer: m, el: cand, geo: m, dx, dy }); missing.splice(missing.indexOf(m), 1); }
	}
	void byIdEarly;

	const byId = new Map(layers.map((l) => [l.id, l]));
	const parentDelta = (l: DiagLayer): { dx: number; dy: number } | null => {
		for (let p = l.parent ? byId.get(l.parent) : undefined; p; p = p.parent ? byId.get(p.parent) : undefined) {
			const pp = pairs.get(p.id);
			if (pp && pp.geo === pp.layer) return { dx: pp.dx, dy: pp.dy };
		}
		return null;
	};

	// Auto-layout drift: children offset by k, 2k, 3k… along the main axis → the gap is off by k
	const layout: string[] = [];
	const driftExplained = new Set<string>();
	const missingIds = new Set(missing.map((m) => m.id));
	const gapContainers = new Set<string>();
	for (const container of layers) {
		const L = container.props?.layout;
		if (!L) continue;
		const vertical = L.mode === "vertical";
		const kidsAll = layers.filter((l) => l.parent === container.id);
		// Wrapped layouts: each visual row is its own run
		const runs: DiagLayer[][] = [];
		if (!L.wrap) runs.push(kidsAll);
		else for (const l of kidsAll) {
			const key = vertical ? l.x : l.y;
			const run = runs.find((r) => Math.abs((vertical ? r[0].x : r[0].y) - key) < 2);
			run ? run.push(l) : runs.push([l]);
		}
		const driftK: number[] = [];
		// space-between: children sit where the container's size puts them — no gap to fix
		if (L.between) {
			const cp = pairs.get(container.id);
			if (cp && Math.abs(vertical ? cp.el.h - container.h : cp.el.w - container.w) >= 1.5) for (const l of kidsAll) if (pairs.has(l.id)) driftExplained.add(l.id);
			continue;
		}
		for (const all of runs) {
		// Expected offset of each child from what happened before it: siblings that grew/shrank or are missing
		let carried = 0;
		const rows: Array<{ p: PairInfo; residual: number }> = [];
		for (const l of all) {
			const p = pairs.get(l.id);
			if (p) {
				const off = vertical ? p.dy : p.dx;
				rows.push({ p, residual: off - carried });
				carried += vertical ? p.el.h - p.geo.h : p.el.w - p.geo.w;
			} else if (missingIds.has(l.id)) carried -= (vertical ? l.h : l.w) + L.gap;
		}
		for (const r of rows) if (Math.abs(r.residual) < 1.5 && Math.abs(vertical ? r.p.dy : r.p.dx) >= 1.5) driftExplained.add(r.p.layer.id);
		if (rows.length < 3) continue;
		const steps = rows.slice(1).map((r, i) => r.residual - rows[i].residual);
		const k = steps.reduce((a, b) => a + b, 0) / steps.length;
		if (Math.abs(k) >= 1.5 && steps.every((s) => Math.abs(s - k) <= 1.5)) {
			driftK.push(k);
			for (const r of rows) driftExplained.add(r.p.layer.id);
		}
		}
		if (driftK.length) {
			const k = driftK.reduce((a, b) => a + b, 0) / driftK.length;
			const el = pairs.get(container.id)?.el;
			const what = runs.length > 1 ? (vertical ? "row gap" : "column gap") : "gap";
			layout.push(`Gap: children of Figma «${container.name}» (${L.mode} auto layout${runs.length > 1 ? ", wrapping" : ""}, gap ${L.gap}) drift ${r1(k)}px more per item${el ? ` in \`${el.selector}\`` : ""} — the page's ${what} is about ${r1(L.gap + k)}px; set it to ${L.gap}px.`);
			gapContainers.add(container.id);
		}
	}

	const reportGeometry = (layer: DiagLayer, dx: number, dy: number) => {
		if (Math.abs(dx) < 1.5 && Math.abs(dy) < 1.5) return false;
		if ([...driftExplained].some((id) => id === layer.id || isDescendant(layer, id, byId))) return false;
		const pd = parentDelta(layer);
		return !(pd && Math.abs(pd.dx - dx) < 1.5 && Math.abs(pd.dy - dy) < 1.5);
	};
	const families = new Set(layers.map((l) => l.props?.text?.family).filter(Boolean).map((f) => fontKey(f!)));
	const fontsBroken = elements.some((e) => e.text && e.renderedFonts?.[0] && families.size && ![...families].some((k) => fontKey(e.renderedFonts![0]) === k || fontKey(e.renderedFonts![0]).startsWith(k)));
	// backdrop-filter silently stops working when something next to it (in a shared stacking
	// context) uses mix-blend-mode: that context becomes an isolated group with nothing to blur
	const byIndex = new Map(elements.map((e) => [e.i, e]));
	const ancestors = (e: DomElement) => { const out: DomElement[] = []; for (let p = e.parent !== undefined ? byIndex.get(e.parent) : undefined; p; p = p.parent !== undefined ? byIndex.get(p.parent) : undefined) out.push(p); return out; };
	for (const b of elements.filter((e) => e.style.backdropFilter)) {
		const up = ancestors(b);
		const blenders = elements.filter((e) => e !== b && e.style.mixBlendMode && !ancestors(e).includes(b) && up.some((a) => ancestors(e).includes(a)));
		if (blenders.length) layout.push(`backdrop-filter on \`${b.selector}\` is switched off by mix-blend-mode on \`${blenders[0].selector}\` (${blenders[0].style.mixBlendMode})${blenders.length > 1 ? ` and ${blenders.length - 1} more` : ""}: a blend mode isolates the shared container, so the glass has nothing behind it to blur. Remove the blend mode (bake the colour) or wrap the blended element in its own \`isolation: isolate\` box away from the glass.`);
	}

	const rotated = new Set([...pairs.values()].filter((p) => Math.abs((p.geo.props?.rotation ? -p.geo.props.rotation : 0) - (p.el.style.rotation ?? 0)) >= 1).map((p) => p.geo.id));
	const order = new Map(layers.map((l, i) => [l.id, i]));
	const pairByEl = new Map([...pairs.values()].map((p) => [p.el.i, p]));
	const issues = new Map<string, string[]>();
	for (const p of pairs.values()) {
		const insideRotation = [...rotated].some((id) => id !== p.geo.id && isDescendant(p.layer, id, byId));
		const list = pairIssues(p, layers, { geometry: reportGeometry(p.layer, p.dx, p.dy), fontsBroken, insideRotation });
		// Stacking: covered by an element whose layer Figma paints earlier (below)
		const cover = p.el.coveredBy !== undefined ? pairByEl.get(p.el.coveredBy) : undefined;
		if (cover && cover.layer.depth > 0 && (order.get(cover.layer.id) ?? 0) < (order.get(p.layer.id) ?? 0) && !isDescendant(p.layer, cover.layer.id, byId))
			list.push(`Stacking: \`${p.el.selector}\` is drawn under \`${cover.el.selector}\`, but in Figma «${p.layer.name}» is above «${cover.layer.name}» — raise it (z-index, or move it later in the DOM).`);
		if (list.length) issues.set(p.layer.id, list);
	}
	// A styled run with a type issue explains the base text's geometry (width/position change with the run)
	for (const [id, list] of [...issues]) {
		if (!id.includes("#")) continue;
		const base = id.split("#")[0];
		if (!list.some((i) => /^(font-|Font|letter-spacing)/.test(i))) continue;
		const kept = (issues.get(base) || []).filter((i) => !/^(Position|Text width|Text box height|width on)/.test(i));
		kept.length ? issues.set(base, kept) : issues.delete(base);
	}
	// A container's size follows its children: drop it when a child already has a size/padding issue or its gap is off
	for (const [id, list] of issues) {
		const l = byId.get(id)!;
		if (!l.props?.layout) continue;
		const p = pairs.get(id);
		if (!p || !list.some((i) => i.startsWith("Size"))) continue;
		// Per axis: only a box that hugs its content changes size with its children; a fixed or
		// filling box is sized from outside, so a wrong size there is its own mistake
		const explainedAxis = (axis: "w" | "h") => {
			const d = axis === "w" ? p.el.w - p.geo.w : p.el.h - p.geo.h;
			if (Math.abs(d) < 1.5) return true;
			const how = l.props?.sizing?.[axis];
			if (how === "FILL" || how === "FIXED") return false;
			if (gapContainers.has(id)) return true;
			if (d < 0 && missing.some((m) => isDescendant(m, id, byId) && (axis === "w" ? m.w : m.h) >= -d * 0.5)) return true;
			return [...issues.entries()].some(([cid, cl]) => {
				if (cid === id || !isDescendant(byId.get(cid)!, id, byId) || !cl.some((i) => /^(Size|padding)/.test(i))) return false;
				const q = pairs.get(cid); if (!q) return true;
				const dc = axis === "w" ? q.el.w - q.geo.w : q.el.h - q.geo.h;
				return Math.sign(dc) === Math.sign(d) && Math.abs(dc) >= Math.abs(d) * 0.5;
			});
		};
		if (explainedAxis("w") && explainedAxis("h")) { const kept = list.filter((i) => !i.startsWith("Size")); kept.length ? issues.set(id, kept) : issues.delete(id); }
	}
	// Sizes nobody can see: a box without paint shows its size only through its children (reported
	// on their own), and a filling box grew because its parent did. The exception is a filling box
	// that grew while its parent did not: the flex item refused to shrink (min-width: auto) and
	// pushes its siblings out.
	for (const [id, list] of [...issues]) {
		const p = pairs.get(id);
		if (!p || !list.some((i) => i.startsWith("Size"))) continue;
		const G = p.geo.props || {};
		const painted = !!(G.fill || G.stroke || G.shadow || G.gradient || G.image || G.innerShadow);
		let pp: PairInfo | undefined;
		for (let a = p.geo.parent ? byId.get(p.geo.parent) : undefined; a && !pp; a = a.parent ? byId.get(a.parent) : undefined) pp = pairs.get(a.id);
		const invisible = (axis: "w" | "h") => {
			const d = axis === "w" ? p.el.w - p.geo.w : p.el.h - p.geo.h;
			if (Math.abs(d) < 1.5) return true;
			const fill = G.sizing?.[axis] === "FILL";
			const pd = pp ? (axis === "w" ? pp.el.w - pp.geo.w : pp.el.h - pp.geo.h) : 0;
			if (fill && Math.sign(pd) === Math.sign(d) && Math.abs(pd) >= Math.abs(d) - 1.5) return true;
			return !painted && !(fill && d >= 4);
		};
		if (invisible("w") && invisible("h")) { const kept = list.filter((i) => !i.startsWith("Size")); kept.length ? issues.set(id, kept) : issues.delete(id); }
	}
	return { pairs, gapContainers, figmaTexts, fontsBroken, reportGeometry, issues, layout, missing, elements };
}

function isDescendant(l: DiagLayer, ancestorId: string, byId: Map<string, DiagLayer>): boolean {
	for (let p = l.parent ? byId.get(l.parent) : undefined; p; p = p.parent ? byId.get(p.parent) : undefined) if (p.id === ancestorId) return true;
	return false;
}

/** Explains one pixel hotspot, reusing the audit for the layer under it. */
export function diagnoseHotspot(spot: DiagHotspot, layers: DiagLayer[], elements: DomElement[], audit?: Audit): void {
	audit ??= auditPairs(layers, elements);
	const cx = spot.x + spot.width / 2, cy = spot.y + spot.height / 2;
	const area: Box = { x: spot.x, y: spot.y, w: spot.width, h: spot.height };
	const { layer, viaShadow } = pickLayer(layers, cx, cy);
	const issues: string[] = [];
	if (!layer) {
		if (spot.newColor) issues.push(`Extra content: the page draws ${spot.newColor} at ${fmtBox(area)} where the Figma frame is empty.`);
		spot.issues = issues; spot.advice = issues.join(" ");
		return;
	}
	const P = layer.props || {};
	spot.figma = { name: layer.name, type: layer.type, box: fmtBox(layer), ...P };
	const pair = audit.pairs.get(layer.id);
	// Another element that legitimately moved (gap/size/missing sibling) now covers this spot
	const movedHere = [...audit.pairs.values()].find((q) => q !== pair && (Math.abs(q.dx) >= 1.5 || Math.abs(q.dy) >= 1.5) && !audit.reportGeometry(q.layer, q.dx, q.dy)
		&& cx >= q.el.x && cx <= q.el.x + q.el.w && cy >= q.el.y && cy <= q.el.y + q.el.h);
	const missingIds = new Set(audit.missing.map((m) => m.id));
	const el = pair?.el ?? (missingIds.has(layer.id) ? undefined : matchElementWith(layer, elements, area, audit.figmaTexts));
	const name = displayName(layer, layers);
	// Explained elsewhere: the element moved with a parent/gap drift that has its own instruction,
	// or it is text whose properties all match (pixel noise from glyph rendering).
	if (pair && (Math.abs(pair.dx) >= 1.5 || Math.abs(pair.dy) >= 1.5) && !audit.reportGeometry(layer, pair.dx, pair.dy)) {
		spot.element = { selector: pair.el.selector, box: fmtBox(pair.el) };
		spot.issues = ["Moved together with its container — see the Gap/Position instruction for the container."];
		spot.advice = spot.issues[0]; spot.minor = true;
		return;
	}
	const textClean = !!P.text && !!pair && !audit.issues.has(layer.id);
	// Pixels already explained by a property issue: on this layer, one of its styled runs, an ancestor,
	// or an element right next to the spot (outside strokes, wrapped lines, focus rings)
	const hasIssues = (id: string) => audit.issues.has(id) || [...audit.issues.keys()].some((k) => k.startsWith(id + "#"));
	const near = (b: Box, m: number) => cx >= b.x - m && cx <= b.x + b.w + m && cy >= b.y - m && cy <= b.y + b.h + m;
	const explained = (!!pair && hasIssues(layer.id))
		|| layers.some((a) => a.depth > 0 && hasIssues(a.id) && isDescendant(layer, a.id, new Map(layers.map((l) => [l.id, l]))) && !!audit.pairs.get(a.id) && near(audit.pairs.get(a.id)!.el, 0))
		|| [...audit.pairs.values()].some((q) => q.layer.depth > 0 && hasIssues(q.layer.id) && near(q.el, 6) && !near(q.el, -Math.min(q.el.w, q.el.h) / 2));
	if (el) spot.element = { selector: el.selector, box: fmtBox(el), ...(el.text ? { text: el.text } : {}), ...(el.renderedFonts?.length ? { renderedFont: el.renderedFonts.join(", ") } : {}) };

	// Colour that exists only on one side: something was added or lost here
	if (spot.newColor && !viaShadow && !textClean && !explained && !movedHere) {
		const host = el ? ` inside/over \`${el.selector}\`` : "";
		issues.push(`Extra content: the page draws ${spot.newColor} at ${fmtBox(area)}${host} — Figma has nothing of that colour here (pseudo-element, badge, border, leftover element?).`);
	}
	if (spot.lostColor && !viaShadow && !textClean && !explained) {
		const missingHere = audit.missing.filter((m) => iou(m, area) > 0 || (cx >= m.x && cx <= m.x + m.w && cy >= m.y && cy <= m.y + m.h));
		let target = missingHere.sort((a, b) => a.w * a.h - b.w * b.h)[0];
		// Report the whole missing block (a list row), not each of its children
		while (target?.parent && missingIds.has(target.parent)) target = layers.find((l) => l.id === target!.parent)!;
		if (target && iconHost(target, new Map(layers.map((l) => [l.id, l])), audit)) { spot.minor = true; spot.issues = []; spot.advice = "Icon detail: drawn by its icon element; the pixel difference is rendering."; return; }
		if (target) issues.push(`Missing: Figma ${displayName(target, layers)} (${fmtBox(target)}) is not in the page — add it.`);
		else issues.push(`Missing colour ${spot.lostColor} at ${fmtBox(area)} over ${name} — part of it (icon, text, fill) is not drawn.`);
	}
	if (!el && !issues.length) {
		let top: DiagLayer | undefined = missingIds.has(layer.id) ? layer : undefined;
		while (top?.parent && missingIds.has(top.parent)) top = layers.find((l) => l.id === top!.parent);
		if (iconHost(top ?? layer, new Map(layers.map((l) => [l.id, l])), audit)) { spot.minor = true; spot.issues = []; spot.advice = "Icon detail: drawn by its icon element; the pixel difference is rendering."; return; }
		issues.push(top ? `Missing: Figma ${displayName(top, layers)} (${fmtBox(top)}) is not in the page — add it.` : `No page element matches Figma ${name} (${fmtBox(layer)}) — it is missing, renamed or placed elsewhere.`);
	}
	if (el && pair) issues.push(...(audit.issues.get(layer.id) || []));
	else if (el) {
		const geo = geometryLayer(layer, el, layers), d = delta(layer, el, geo);
		issues.push(...pairIssues({ layer, el, geo, ...d }, layers, { geometry: audit.reportGeometry(layer, d.dx, d.dy) }));
	}
	if (viaShadow && P.shadow && el && !el.style.boxShadow) issues.push(`Missing shadow on \`${el.selector}\`: box-shadow: ${shadowCss(P.shadow)};`);

	if (!issues.length && explained) { spot.minor = true; spot.issues = []; spot.advice = "Explained by a property issue listed for this or a nearby element."; return; }
	if (!issues.length && movedHere) {
		spot.minor = true; spot.issues = []; spot.advice = `\`${movedHere.el.selector}\` moved here as a consequence of another instruction (gap, size or a missing sibling).`;
		return;
	}
	if (!issues.length) {
		const off = spot.likelyOffset;
		if (textClean) { spot.minor = true; spot.issues = []; spot.advice = "Text matches the design; the pixel difference is glyph rendering."; return; }
		if (spot.kind === "shift" && el && P.text) spot.minor = true; // text box in place; glyph metrics differ
		else if (audit.fontsBroken && elements.some((e) => e.allText && iou(e, area) > 0 && e.w * e.h < 400 * 400)) spot.minor = true; // the font finding explains it
		else if (spot.kind === "shift" && off && Math.max(Math.abs(off.dx), Math.abs(off.dy)) <= 1) spot.minor = true;
		else if (spot.kind === "shift" && off && el?.allText && Math.max(Math.abs(off.dx), Math.abs(off.dy)) <= 2) spot.minor = true; // text metrics inside a hugging box
		else if (spot.kind === "shift" && off) issues.push(`${name} looks right but is offset — move it by ${off.dx}, ${off.dy} px.`);
		else if (spot.kind === "detail") spot.minor = true;
		else if (el && dist(fromHex(spot.figmaColor), fromHex(spot.renderColor)) < 16) spot.minor = true; // matched element, average colour nearly equal
		else issues.push(`Colour differs over ${name}: Figma ${spot.figmaColor}, page ${spot.renderColor} — check fill, opacity, blur and blend of this layer and what is behind it.`);
	}
	spot.issues = [...new Set(issues)];
	spot.advice = spot.issues.join(" ");
}

/**
 * Thin or small details (ring arcs, badges, icons) may not form a hotspot. Layers whose own
 * box differs a lot, with nothing else explaining it, get a pixel-based instruction.
 */
const VECTOR_TYPES = new Set(["VECTOR", "BOOLEAN_OPERATION", "STAR", "POLYGON", "ELLIPSE", "LINE", "RECTANGLE"]);

/**
 * A vector inside an icon is drawn by the element its nearest paired ancestor
 * renders as (an <img>, an inline <svg>, a small leaf box), not by an element of
 * its own: it isn't missing just because nothing pairs with it.
 */
function iconHost(layer: DiagLayer, byId: Map<string, DiagLayer>, audit: Audit): { el: DomElement } | undefined {
	if (!VECTOR_TYPES.has(layer.type)) return undefined;
	const inside = (l: Box, el: Box) => l.x >= el.x - 2 && l.y >= el.y - 2 && l.x + l.w <= el.x + el.w + 2 && l.y + l.h <= el.y + el.h + 2;
	let icon: DiagLayer | undefined;
	for (let a = layer.parent ? byId.get(layer.parent) : undefined; a; a = a.parent ? byId.get(a.parent) : undefined) {
		const q = audit.pairs.get(a.id);
		if (q && inside(layer, q.el) && q.el.w <= 64 && q.el.h <= 64 && Math.abs(q.dx) < 1.5 && Math.abs(q.dy) < 1.5) return q;
		if (a.w <= 64 && a.h <= 64) icon = a;
		if (q || a.w > 64 || a.h > 64) break;
	}
	// The icon box itself is not paired: an unpaired small element in its place draws it
	if (!icon) return undefined;
	const el = audit.elements?.find((e) => e.i >= 0 && e.w <= 64 && e.h <= 64 && iou(e, icon!) > 0.5 && inside(layer, e));
	return el ? { el } : undefined;
}

export function scanLayers(audit: Audit, layers: DiagLayer[], diffs: Map<string, { mean: number; strong: number; count: number; peak?: number }>, spots: DiagHotspot[] = []): void {
	const byId = new Map(layers.map((l) => [l.id, l]));
	const textLayers = layers.filter((t) => t.props?.text);
	const hasText = (l: DiagLayer) => !!l.props?.allText || textLayers.some((t) => iou(t, l) > 0 && t.x >= l.x - 1 && t.y >= l.y - 1 && t.x + t.w <= l.x + l.w + 1 && t.y + t.h <= l.y + l.h + 1);
	const overlapShare = (a: Box, b: Box) => {
		const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)), iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
		return (ix * iy) / Math.max(1, a.w * a.h);
	};
	// Areas already explained: elements with property issues, hotspots that carry an instruction
	const explainedBoxes: Box[] = [
		...[...audit.issues.keys()].map((id) => audit.pairs.get(id)?.el).filter(Boolean) as Box[],
		...spots.filter((sp) => !sp.minor && sp.issues?.length).map((sp) => ({ x: sp.x, y: sp.y, w: sp.width, h: sp.height })),
	];
	const movedWithAncestor = (l: DiagLayer) => { for (let a = l.parent ? byId.get(l.parent) : undefined; a; a = a.parent ? byId.get(a.parent) : undefined) { const q = audit.pairs.get(a.id); if (q && (Math.abs(q.dx) >= 1.5 || Math.abs(q.dy) >= 1.5)) return true; } return false; };
	for (const l of layers) {
		const m = diffs.get(l.id);
		if (!m || l.depth === 0 || l.props?.text || l.w * l.h > 60000) continue;
		const isMissing = audit.missing.includes(l);
		if (l.type === "LINE" && !isMissing) continue; // 1px lines straddle pixel rows: antialiasing noise
		// Thin details (rings, strokes) change a small share of their box strongly; text adds antialiasing noise
		const flagged = isMissing ? m.mean > 8 || (m.peak ?? 0) > 12 || (m.strong > 0.02 && m.count > 60)
			: hasText(l) ? m.strong > 0.25 && m.count > 80 : (m.strong > 0.04 && m.count > 40) || m.mean > 20;
		if (!flagged || audit.issues.has(l.id) || audit.gapContainers.has(l.id)) continue;
		if (movedWithAncestor(l) || explainedBoxes.some((b) => overlapShare(l, b) > 0.1 || overlapShare(b, l) > 0.5)) continue;
		if (audit.fontsBroken && hasText(l)) continue;
		if ([...audit.gapContainers].some((g) => isDescendant(l, g, byId))) continue;
		const d = m.mean;
		// skip when an ancestor or a descendant already has an instruction, or it moved with something explained
		const related = [...audit.issues.keys()].some((k) => { const o = byId.get(k); return o && (isDescendant(l, k, byId) || isDescendant(o, l.id, byId)); });
		const p = audit.pairs.get(l.id);
		if (related || (p && (Math.abs(p.dx) >= 1.5 || Math.abs(p.dy) >= 1.5))) continue;
		if (isMissing) {
			let top = l; const ids = new Set(audit.missing.map((x) => x.id));
			while (top.parent && ids.has(top.parent)) top = byId.get(top.parent)!;
			if (audit.issues.has(top.id)) continue;
			// Only an element that renders no other layer can be "drawing" this one
			// An element covering the layer that stayed in place probably draws it too (one div for ring track + progress);
			// an element that only moved into this spot (a list row after a missing one) does not
			const host = [...audit.pairs.values()].find((q) => q.layer.depth > 0 && iou(q.el, top) > 0.7 && Math.abs(q.dx) < 1.5 && Math.abs(q.dy) < 1.5) ?? iconHost(top, byId, audit);
			// Redrawn by another element (one div for track + progress): only when clearly different
			if (host && !(m.mean > 12 || (m.strong > 0.05 && m.count > 60))) continue;
			const arc = top.props?.arc ? ` Figma draws an arc of ${top.props.arc.sweep}° (${Math.round((Math.abs(top.props.arc.sweep) / 360) * 100)}% of the circle)${top.props.arc.inner ? `, inner radius ${Math.round(top.props.arc.inner * 100)}%` : ""}.` : "";
			audit.issues.set(top.id, [host
				? `Looks different: Figma ${displayName(top, layers)} (${fmtBox(top)}) is probably drawn by \`${host.el.selector}\`, which differs by ${Math.round(m.mean)}/255 there.${arc}${arc ? " Check the progress value / arc length." : ""}`
				: `Missing: Figma ${displayName(top, layers)} (${fmtBox(top)}) is not in the page — add it.${arc}`]);
			continue;
		}
		const extra = l.props?.arc ? ` Figma draws an arc of ${l.props.arc.sweep}° (${Math.round((Math.abs(l.props.arc.sweep) / 360) * 100)}% of the circle)${l.props.arc.inner ? `, inner radius ${Math.round(l.props.arc.inner * 100)}%` : ""} — check the arc length/progress value.` : " Compare it in figma.png vs render.png (shape, icon, image or what covers it).";
		const list = [`Looks different: Figma ${displayName(l, layers)} (${fmtBox(l)}) differs by ${Math.round(d)}/255 on average${p ? ` in \`${p.el.selector}\`` : ""}.${extra}`];
		audit.issues.set(l.id, list);
	}
}

/** Page-wide problems that explain many hotspots at once. */
export function globalFindings(layers: DiagLayer[], elements: DomElement[], consoleErrors: string[] = [], failedRequests: string[] = []): string[] {
	const out: string[] = [];
	const families = new Set(layers.map((l) => l.props?.text?.family).filter(Boolean).map((f) => fontKey(f!)));
	const fallback = new Map<string, number>();
	let declaredElsewhere = 0, notLoaded = 0;
	for (const e of elements) {
		const f = e.renderedFonts?.[0];
		if (!f || !e.text) continue;
		if (families.size && ![...families].some((k) => fontKey(f) === k || fontKey(f).startsWith(k))) {
			fallback.set(f, (fallback.get(f) || 0) + 1);
			const decl = e.style.fontFamily.toLowerCase();
			if ([...families].some((k) => decl.includes(k))) notLoaded++; else declaredElsewhere++;
		}
	}
	if (fallback.size) {
		const design = [...new Set(layers.map((l) => l.props?.text?.family).filter(Boolean))].join(", ");
		const list = [...fallback.entries()].sort((a, b) => b[1] - a[1]).map(([f, n]) => `${f} for ${n} text element${n === 1 ? "" : "s"}`).join(", ");
		const fix = notLoaded && !declaredElsewhere
			? `The CSS asks for ${design} but the font is not available to the page — load the font files with @font-face (or Google Fonts).`
			: !notLoaded ? `Those elements set another font-family in CSS — use ${design} there.`
			: `Some elements set another font-family (use ${design}); for the others the font is not loaded — add @font-face.`;
		out.push(`Fonts: the design uses ${design}, but Chrome drew ${list}. Fix this first — text sizes and positions cannot match until the right font renders. ${fix}`);
	}
	if (failedRequests.length) out.push(`Failed to load: ${failedRequests.slice(0, 5).join("; ")}.`);
	if (consoleErrors.length) out.push(`Page errors: ${consoleErrors.slice(0, 3).join(" | ")}.`);
	return out;
}

const PRIORITY: Array<[RegExp, number]> = [
	[/^(Missing:|Extra content|No page element|Missing colour)/, 1],
	[/^Gap:/, 1],
	[/^backdrop-filter on .* is switched off/, 1],
	[/^Stacking:/, 2],
	[/^Size: .* needs min-(width|height): 0/, 2], // an overflowing flex item pushes everything after it
	[/^(rotation|width on)/, 4],
	[/^Text differs/, 2],
	[/^(Font|font-|line-height|letter-spacing)/, 3],
	[/^(color|background|Gradient|Colour)/, 4],
	[/^(Size|Position|Text box height|«.*» (\(.*\) )?looks right)/, 5],
	[/^(Missing shadow|Extra shadow|border-radius|opacity)/, 6],
	[/^Looks different/, 7],
	[/^Text width/, 9],
];
const rank = (issue: string) => PRIORITY.find(([re]) => re.test(issue))?.[1] ?? 8;

/** Ordered, de-duplicated instructions: global findings, then audit + hotspots by importance. */
/** Return false to leave an issue out of the todo (known, accepted differences). */
export type TodoFilter = (issue: string, layerId?: string) => boolean;

export function buildTodo(global: string[], spots: DiagHotspot[], max = 12, audit?: Audit, layers: DiagLayer[] = [], keep?: TodoFilter): string[] {
	const out: string[] = [...new Set(global)];
	const fontIssue = global.some((g) => g.startsWith("Fonts:"));
	const items: Array<{ line: string; r: number; order: number; key: string; n: number; label: string; issue: string }> = [];
	const seen = new Set<string>();
	// The same fix on sibling elements (li#r1, li#r2 …) becomes one line
	const generic = (issue: string) => issue.replace(/`([^`]+)`/g, (_, s: string) => "`" + s.split(" > ").map((seg) => {
		const m = /^([a-z0-9-]+)(?:#[\w-]+)?((?:\.[\w-]+)?)/i.exec(seg);
		return m ? m[1] + m[2] : seg;
	}).join(" > ") + "`");
	const add = (labelIn: string, issue: string, layerId?: string) => {
		let label = labelIn;
		if (keep && !keep(issue, layerId)) return;
		if (fontIssue && issue.startsWith("Font fallback")) return;
		if (seen.has(issue)) return;
		seen.add(issue);
		if (issue.startsWith("Missing:")) label = ""; // the instruction names the missing layer itself
		const key = generic(issue);
		const same = items.find((i) => i.key === key);
		if (same) { same.n++; return; }
		items.push({ line: "", r: rank(issue), order: items.length, key, n: 1, label, issue });
	};
	for (const g of audit?.layout || []) add("", g);
	if (audit) for (const [id, list] of audit.issues) {
		const p = audit.pairs.get(id), l = p?.layer ?? layers.find((x) => x.id === id);
		for (const i of list) add((/^(Position|Size|padding)/.test(i) && p ? p.geo.name : l?.name) || "", i, id);
	}
	for (const s of spots) if (!s.minor) for (const i of s.issues || []) add(s.layer?.name || "", i, s.layer?.id);
	// Text that is consistently a few % narrower/wider with matching settings = another font version: one note
	const widths = items.filter((i) => i.issue.startsWith("Text width"));
	if (widths.length) {
		for (const w of widths) items.splice(items.indexOf(w), 1);
		const pcts = widths.map((w) => Math.abs(parseFloat(/\((-?[\d.]+)%\)/.exec(w.issue)?.[1] || "0")));
		items.push({ line: "", r: 9, order: 1e9, key: "text-width", n: 1, label: "", issue: `Text width: ${widths.length} text element${widths.length > 1 ? "s render" : " renders"} ${Math.min(...pcts)}–${Math.max(...pcts)}% narrower/wider than in Figma although size, weight and spacing match — the font file is a different version from Figma's. Use the same version if exact widths matter; otherwise ignore.` });
	}
	items.sort((a, b) => a.r - b.r || a.order - b.order);
	for (const it of items) {
		if (out.length >= max) break;
		const text = it.n > 1 ? generic(it.issue).replace(/\.$/, "") + ` — on ${it.n} similar elements.` : it.issue;
		out.push((it.label ? `[${it.label}] ` : "") + text);
	}
	return out;
}
