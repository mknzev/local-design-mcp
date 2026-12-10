/**
 * Post-processing for figma_get_component_for_development_deep.
 *
 * - compactDeepTree: drops nulls, empty objects and Figma defaults, rounds float noise.
 * - collectWebHints: flags Figma constructs that do not translate 1:1 to CSS
 *   (blend modes next to background blur, clipped blurred layers, glyph icons, blur radius).
 * - writeDeepAssets: saves image fills and SVG markup as files and points the tree at them.
 */

import * as fs from "fs";
import * as path from "path";

type Node = Record<string, any>;

const DEFAULTS: Record<string, unknown> = { blendMode: "NORMAL", visible: true };

function roundNoise(v: number): number {
	if (Number.isInteger(v)) return v;
	const r = Math.round(v * 10000) / 10000;
	return r === 0 ? 0 : r; // also turns -0 into 0
}

/** Removes empty/default values recursively. Never drops `visible: false` or explicit zeros. */
export function compactDeepTree<T>(value: T): T {
	if (Array.isArray(value)) return value.map((v) => compactDeepTree(v)) as unknown as T;
	if (typeof value === "number") return roundNoise(value) as unknown as T;
	if (!value || typeof value !== "object") return value;
	const out: Node = {};
	for (const [key, raw] of Object.entries(value as Node)) {
		if (raw === null || raw === undefined) continue;
		if (key in DEFAULTS && raw === DEFAULTS[key]) continue;
		if (key === "opacity" && raw === 1) continue;
		const v = compactDeepTree(raw);
		if (v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0) continue;
		if (Array.isArray(v) && v.length === 0 && key !== "children") continue;
		out[key] = v;
	}
	return out as T;
}

const NORMAL_BLENDS = new Set([undefined, "NORMAL", "PASS_THROUGH"]);

function blendModesOf(n: Node): string[] {
	const modes = new Set<string>();
	if (!NORMAL_BLENDS.has(n.blendMode)) modes.add(n.blendMode);
	for (const list of [n.fills, n.strokes, n.effects]) {
		if (!Array.isArray(list)) continue;
		for (const p of list) if (p && p.visible !== false && !NORMAL_BLENDS.has(p.blendMode)) modes.add(p.blendMode);
	}
	return [...modes];
}

const hasEffect = (n: Node, type: string) =>
	Array.isArray(n.effects) && n.effects.some((e: any) => e && e.type === type && e.visible !== false);

export interface WebHint {
	kind: string;
	message: string;
	nodes: string[];
}

/** Finds design constructs that need care when rebuilt with HTML/CSS. */
export function collectWebHints(root: Node): WebHint[] {
	const hits = new Map<string, Set<string>>();
	const hit = (kind: string, id: string) => {
		if (!hits.has(kind)) hits.set(kind, new Set());
		hits.get(kind)!.add(id);
	};
	let blurSeen = false;

	const walk = (n: Node, insideBackdrop: boolean) => {
		if (!n || n._hidden) return;
		const label = `${n.id} (${n.name})`;
		const modes = blendModesOf(n);
		if (modes.length) hit(insideBackdrop || hasEffect(n, "BACKGROUND_BLUR") ? "blend-in-backdrop" : "blend", label);
		if (hasEffect(n, "LAYER_BLUR") || hasEffect(n, "BACKGROUND_BLUR")) blurSeen = true;
		if (n.glyphIcon) hit("glyph", label);
		if (n.clipsContent && Array.isArray(n.children) && typeof n.width === "number") {
			for (const c of n.children) {
				if (!c || c._hidden || !hasEffect(c, "LAYER_BLUR")) continue;
				const x = c.x ?? 0, y = c.y ?? 0, w = c.width ?? 0, h = c.height ?? 0;
				if (x < 0 || y < 0 || x + w > n.width || y + h > n.height) hit("clipped-blur", `${c.id} (${c.name}) in ${label}`);
			}
		}
		const backdrop = insideBackdrop || hasEffect(n, "BACKGROUND_BLUR");
		for (const c of n.children || []) walk(c, backdrop);
	};
	walk(root, false);

	const text: Record<string, string> = {
		"blend-in-backdrop":
			"Blend modes (e.g. OVERLAY) inside or next to a background-blur layer. In CSS, mix-blend-mode only blends within the nearest isolated group, and a backdrop-filter element is one — the result turns flat (often pure white). Also, any mix-blend-mode descendant isolates its stacking context, which silently disables backdrop-filter on siblings. Bake the blended colour (measure it from a Figma render) or keep blended layers in an `isolation: isolate` wrapper away from the glass.",
		blend: "Non-normal blend modes. CSS mix-blend-mode blends with what is painted below inside the same stacking context only; compare with a Figma render.",
		"clipped-blur":
			"Blurred layers placed partly outside a frame that clips content: only the blur that bleeds inside the frame is visible. Rebuild with overflow: hidden on the container, not by moving the layer inside.",
		glyph: "Icons drawn as font glyphs (e.g. SF Symbols in the private-use area). The font is not available on the web; use the exported `svg` instead of the text.",
	};
	const hints: WebHint[] = [...hits.entries()].map(([kind, ids]) => ({ kind, message: text[kind], nodes: [...ids].slice(0, 8) }));
	if (blurSeen) {
		hints.push({ kind: "blur-radius", message: "Figma blur radius r corresponds to CSS blur(r / 2) (LAYER_BLUR → filter, BACKGROUND_BLUR → backdrop-filter).", nodes: [] });
	}
	return hints;
}

function imageExtension(bytes: Buffer): string {
	if (bytes[0] === 0x89 && bytes[1] === 0x50) return "png";
	if (bytes[0] === 0xff && bytes[1] === 0xd8) return "jpg";
	if (bytes[0] === 0x47 && bytes[1] === 0x49) return "gif";
	if (bytes.slice(0, 4).toString() === "RIFF") return "webp";
	return "bin";
}

const slug = (s: string) => s.normalize("NFKD").replace(/[^\w-]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase().slice(0, 40) || "node";

export interface WrittenAssets {
	dir: string;
	images: Array<{ hash: string; file: string; bytes: number }>;
	svgs: Array<{ id: string; file: string }>;
}

/**
 * Writes `_images` ({hash: base64}) and every node's `svg` into `dir`, then
 * replaces them in the tree: image paints get `file`, nodes get `svgFile`.
 * Paths in the tree are relative to `dir`.
 */
export function writeDeepAssets(root: Node, dir: string, fsImpl: Pick<typeof fs, "mkdirSync" | "writeFileSync"> = fs): WrittenAssets {
	const abs = path.resolve(dir);
	fsImpl.mkdirSync(path.join(abs, "svg"), { recursive: true });
	const written: WrittenAssets = { dir: abs, images: [], svgs: [] };

	const files = new Map<string, string>();
	for (const [hash, b64] of Object.entries((root._images || {}) as Record<string, string>)) {
		const bytes = Buffer.from(b64, "base64");
		const file = `images/${hash}.${imageExtension(bytes)}`;
		fsImpl.mkdirSync(path.join(abs, "images"), { recursive: true });
		fsImpl.writeFileSync(path.join(abs, file), bytes);
		files.set(hash, file);
		written.images.push({ hash, file, bytes: bytes.length });
	}
	delete root._images;

	const used = new Set<string>();
	const walk = (n: Node) => {
		if (!n || typeof n !== "object") return;
		for (const list of [n.fills, n.strokes]) {
			if (!Array.isArray(list)) continue;
			for (const p of list) if (p && p.type === "IMAGE" && files.has(p.imageHash)) p.file = files.get(p.imageHash);
		}
		if (typeof n.svg === "string") {
			let name = `${slug(n.name || "")}-${String(n.id).replace(/[^\w]+/g, "_")}`;
			while (used.has(name)) name += "_";
			used.add(name);
			const file = `svg/${name}.svg`;
			fsImpl.writeFileSync(path.join(abs, file), n.svg);
			written.svgs.push({ id: n.id, file });
			n.svgFile = file;
			delete n.svg;
		}
		for (const c of n.children || []) walk(c);
	};
	walk(root);
	// Repeated icons (svgRef → id of the first identical one) use that one's file
	const fileById = new Map(written.svgs.map((s) => [s.id, s.file]));
	const link = (n: Node) => {
		if (!n || typeof n !== "object") return;
		if (n.svgRef && fileById.has(n.svgRef)) n.svgFile = fileById.get(n.svgRef);
		for (const c of n.children || []) link(c);
	};
	link(root);
	return written;
}

/** Counts image paints in the tree (used to suggest assetsDir). */
export function countImageFills(root: Node): number {
	let count = 0;
	const walk = (n: Node) => {
		for (const p of n?.fills || []) if (p && p.type === "IMAGE" && p.visible !== false) count++;
		for (const c of n?.children || []) walk(c);
	};
	walk(root);
	return count;
}
