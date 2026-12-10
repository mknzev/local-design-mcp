/**
 * Dense text spec for a deep component tree: one line per layer.
 *
 * The JSON tree repeats a lot (a token per corner, the alias and the resolved colour,
 * Figma defaults on every node). For writing code an agent needs sizes, layout,
 * colours/tokens, type and content — this format carries exactly that at roughly a
 * tenth of the size, and less than a screenshot of the same frame.
 */

type Node = Record<string, any>;

const hex2 = (c: number) => Math.round(Math.max(0, Math.min(1, c)) * 255).toString(16).padStart(2, "0");
const num = (v: number) => {
	const r = Math.round((v ?? 0) * 100) / 100;
	return String(r === 0 ? 0 : r);
};
const hex = (c: { r: number; g: number; b: number }) => "#" + hex2(c.r) + hex2(c.g) + hex2(c.b);

function tokenName(b: any): string | null {
	if (Array.isArray(b)) b = b[0];
	return b && typeof b === "object" && typeof b.name === "string" ? b.name : null;
}

/** Token name → the value it resolves to in this tree ("a | b" when modes differ between layers). */
export type TokenValues = Record<string, string>;

function noteToken(tokens: TokenValues | undefined, name: string, value: string) {
	if (!tokens) return;
	const seen = tokens[name];
	if (seen === undefined) tokens[name] = value;
	else if (!seen.split(" | ").includes(value)) tokens[name] = seen + " | " + value;
}

/** "$token", "#rrggbb", "#rrggbb/0.5", "linear(#a@0 #b@1)", "image" — for the topmost visible paint. */
export function paintSpec(paints: any, bound?: any, tokens?: TokenValues): string | null {
	if (!Array.isArray(paints)) return null;
	const list = paints.filter((p) => p && p.visible !== false);
	if (!list.length) return null;
	const p = list[list.length - 1];
	const tok = tokenName(bound);
	let s: string;
	if (p.type === "SOLID") {
		s = tok ? "$" + tok : hex(p.color);
		if (tok) noteToken(tokens, tok, hex(p.color) + ((p.color?.a ?? 1) < 1 ? "/" + num(p.color.a) : ""));
		const alpha = (p.opacity ?? 1) * (p.color?.a ?? 1);
		if (alpha < 1) s += "/" + num(alpha);
	} else if (typeof p.type === "string" && p.type.startsWith("GRADIENT_")) {
		s = p.type.slice(9).toLowerCase() + "(" + (p.gradientStops || []).map((g: any) => hex(g.color) + (g.color.a < 1 ? "/" + num(g.color.a) : "") + "@" + num(g.position)).join(" ") + ")";
	} else if (p.type === "IMAGE") {
		s = "image" + (p.file ? ":" + p.file : "") + (p.scaleMode ? "/" + String(p.scaleMode).toLowerCase() : "");
	} else s = String(p.type).toLowerCase();
	return list.length > 1 ? `${s}+${list.length - 1}more` : s;
}

function effectSpec(e: any): string | null {
	if (!e || e.visible === false) return null;
	const c = e.color ? hex(e.color) + "/" + num(e.color.a ?? 1) : "";
	if (e.type === "DROP_SHADOW" || e.type === "INNER_SHADOW")
		return `${e.type === "INNER_SHADOW" ? "inset " : ""}${num(e.offset?.x)} ${num(e.offset?.y)} ${num(e.radius)} ${num(e.spread)} ${c}`;
	if (e.type === "LAYER_BLUR") return `blur(${num(e.radius)})`;
	if (e.type === "BACKGROUND_BLUR") return `backdrop-blur(${num(e.radius)})`;
	return String(e.type).toLowerCase();
}

const withToken = (v: any, bound: any) => {
	const t = tokenName(bound);
	return t ? `${num(v)}($${t})` : num(v);
};

/** Icon / vector art: exported (svg, svgFile), shared with an identical icon (svgRef) or not exported (svgMissing). */
const isArt = (n: Node) => !!(n.svg || n.svgFile || n.svgRef || n.svgMissing);

export interface SpecOptions {
	/** Prefix every line with the layer id (#id), to target children in later calls. */
	ids?: boolean;
}

function kindOf(n: Node): string {
	if (n.type === "TEXT") return "T";
	if (n.type === "INSTANCE") return "I";
	if (n.type === "COMPONENT") return "C";
	if (isArt(n) || n.type === "VECTOR" || n.type === "BOOLEAN_OPERATION" || n.type === "STAR" || n.type === "POLYGON" || n.type === "LINE") return "V";
	if (n.type === "RECTANGLE") return "R";
	if (n.type === "ELLIPSE") return "E";
	if (n.type === "GROUP") return "G";
	return "F";
}

export function nodeLine(n: Node, parentAuto: boolean, tokens?: TokenValues, svgFiles?: Map<string, string>, opts: SpecOptions = {}): string {
	const B = n.boundVariables || {};
	const kind = kindOf(n);
	// A text layer named after its content does not need the name twice
	const chars = typeof n.characters === "string" ? n.characters : "";
	const nameRepeatsText = n.type === "TEXT" && chars && chars.startsWith(String(n.name ?? "").replace(/…$/, ""));
	const out: string[] = [`${opts.ids ? "#" + n.id + " " : ""}${kind}${nameRepeatsText ? "" : ` "${n.name}"`} ${num(n.width)}x${num(n.height)}`];

	const abs = n.layoutPositioning === "ABSOLUTE";
	if ((!parentAuto || abs) && n.x !== undefined) out.push(`@${num(n.x)},${num(n.y)}${abs ? " abs" : ""}`);
	if (n.rotation) out.push(`rot${num(n.rotation)}`);

	if (n.layoutMode && n.layoutMode !== "NONE") {
		const pad = [n.paddingTop, n.paddingRight, n.paddingBottom, n.paddingLeft].map((v) => num(v ?? 0));
		const padS = pad.every((v) => v === pad[0]) ? pad[0] : pad[0] === pad[2] && pad[1] === pad[3] ? `${pad[0]},${pad[1]}` : pad.join(",");
		const between = n.primaryAxisAlignItems === "SPACE_BETWEEN";
		const main = between ? "between" : String(n.primaryAxisAlignItems || "MIN").toLowerCase();
		const cross = String(n.counterAxisAlignItems || "MIN").toLowerCase();
		const dir = n.layoutMode === "VERTICAL" ? "col" : n.layoutMode === "GRID" ? "grid" : "row";
		out.push(`${dir}${n.layoutWrap === "WRAP" ? " wrap" : ""}${between ? "" : " gap" + withToken(n.itemSpacing ?? 0, B.itemSpacing)}${padS !== "0" ? " p" + padS : ""}${main !== "min" || cross !== "min" ? ` ${main}/${cross}` : ""}`);
	}
	const sz = (s?: string) => (s === "FILL" ? "fill" : s === "HUG" ? "hug" : null);
	const w = sz(n.layoutSizingHorizontal), h = sz(n.layoutSizingVertical);
	if (w || h) out.push([w && "w:" + w, h && "h:" + h].filter(Boolean).join(" "));
	if (n.minWidth || n.maxWidth) out.push(`w[${n.minWidth ?? ""}..${n.maxWidth ?? ""}]`);

	if (n.type !== "TEXT" && !isArt(n)) {
		const bg = paintSpec(n.fills, B.fills, tokens);
		if (bg) out.push("bg " + bg);
	}
	if (!isArt(n) && n.type !== "VECTOR" && Array.isArray(n.strokes) && n.strokes.some((s: any) => s && s.visible !== false)) {
		const sw = n.strokeWeights && typeof n.strokeWeights === "object"
			? ["top", "right", "bottom", "left"].map((k) => num(n.strokeWeights[k] ?? 0)).join(",")
			: num(typeof n.strokeWeight === "number" ? n.strokeWeight : 1);
		const align = n.strokeAlign && n.strokeAlign !== "INSIDE" ? " " + String(n.strokeAlign).toLowerCase() : "";
		out.push(`border ${sw} ${paintSpec(n.strokes, B.strokes, tokens)}${align}${n.dashPattern?.length ? " dashed" : ""}`);
	}
	const corners = [n.topLeftRadius, n.topRightRadius, n.bottomRightRadius, n.bottomLeftRadius];
	if (typeof n.cornerRadius === "number" && n.cornerRadius) out.push(`r${withToken(n.cornerRadius, B.topLeftRadius)}`);
	else if (corners.some((v) => typeof v === "number" && v)) out.push(`r${corners.map((v) => num(v ?? 0)).join(",")}`);
	if (typeof n.opacity === "number" && n.opacity < 1) out.push(`op${num(n.opacity)}`);
	if (n.clipsContent && kind !== "I" && kind !== "V") out.push("clip");
	const fx = Array.isArray(n.effects) ? n.effects.map(effectSpec).filter(Boolean) : [];
	if (fx.length) out.push(`fx[${fx.join("; ")}]`);
	if (n.blendMode && !["NORMAL", "PASS_THROUGH"].includes(n.blendMode)) out.push("blend:" + String(n.blendMode).toLowerCase());

	if (n.type === "TEXT") {
		const lh = n.lineHeight?.unit === "PIXELS" ? num(n.lineHeight.value) : n.lineHeight?.unit === "PERCENT" ? num(n.lineHeight.value) + "%" : "auto";
		const ls = n.letterSpacing?.value ? ` ls${num(n.letterSpacing.value)}${n.letterSpacing.unit === "PERCENT" ? "%" : ""}` : "";
		const al = n.textAlignHorizontal && n.textAlignHorizontal !== "LEFT" ? " " + String(n.textAlignHorizontal).toLowerCase() : "";
		const tc = n.textCase && n.textCase !== "ORIGINAL" ? " " + String(n.textCase).toLowerCase() : "";
		const td = n.textDecoration && n.textDecoration !== "NONE" ? " " + String(n.textDecoration).toLowerCase() : "";
		out.push(`${n.fontFamily ?? "?"} ${num(n.fontSize)}/${lh} ${n.fontWeight ?? n.fontStyle ?? ""}${ls}${al}${tc}${td} ${paintSpec(n.fills, B.fills, tokens) ?? ""}`.replace(/\s+/g, " ").trim());
		if (n.textTruncation === "ENDING") out.push(`ellipsis${n.maxLines ? "×" + n.maxLines : ""}`);
		out.push(`«${chars.replace(/\n/g, "⏎")}»`);
		if (Array.isArray(n.styledSegments) && n.styledSegments.length > 1) {
			out.push("runs[" + n.styledSegments.map((s: any) => `«${s.characters}» ${s.fontSize ?? ""} ${s.fontWeight ?? s.fontStyle ?? ""} ${paintSpec(s.fills) ?? ""}`.replace(/\s+/g, " ").trim()).join(" | ") + "]");
		}
	}
	if (n.type === "INSTANCE" && n.mainComponent) {
		const mc = n.mainComponent;
		const props = n.componentProperties
			? Object.entries(n.componentProperties)
				.filter(([, v]: any) => v && v.type !== "INSTANCE_SWAP")
				.map(([k, v]: any) => `${k.replace(/#.*$/, "")}=${v.value}`)
			: [];
		out.push(`of ${mc.componentSetName ?? mc.name}${props.length ? "{" + props.join(",") + "}" : ""}`);
	}
	if (n.svgFile) out.push(`svg:${n.svgFile}`);
	else if (n.svg) out.push("svg#" + n.id);
	else if (n.svgRef) out.push(svgFiles?.has(n.svgRef) ? `svg:${svgFiles.get(n.svgRef)}` : "svg#" + n.svgRef);
	else if (n.svgMissing) out.push(`svg?#${n.id}`);
	if (n.glyphIcon) out.push("glyph");
	if (n.visible === false) out.push("hidden");
	return out.join(" ");
}

/**
 * Indented one-line-per-layer spec. Exported icons are one line each (their vector
 * children carry no extra information); inline SVG markup is returned separately.
 */
export function deepTreeToSpec(root: Node, opts: SpecOptions = {}): { spec: string; svgs: Record<string, string>; tokens: TokenValues } {
	const lines: string[] = [];
	const svgs: Record<string, string> = {};
	const tokens: TokenValues = {};
	// Icons shared via svgRef point at the file the first copy was saved to
	const svgFiles = new Map<string, string>();
	const index = (n: Node) => {
		if (n.svgFile) svgFiles.set(n.id, n.svgFile);
		for (const c of n.children || []) index(c);
	};
	index(root);
	const walk = (n: Node, depth: number, parentAuto: boolean) => {
		lines.push("  ".repeat(depth) + nodeLine(n, parentAuto, tokens, svgFiles, opts));
		if (n.svg && !n.svgFile) svgs[n.id] = n.svg;
		if (isArt(n)) return;
		const auto = !!n.layoutMode && n.layoutMode !== "NONE";
		for (const c of n.children || []) walk(c, depth + 1, auto);
	};
	walk(root, 0, false);
	return { spec: lines.join("\n"), svgs, tokens };
}

export const SPEC_LEGEND =
	"One line per layer, indented by nesting. Kind: F frame, I instance, C component, T text, V vector/icon, R rect, E ellipse, G group. " +
	"WxH = size. @x,y = position relative to the parent, given only outside auto layout (abs = absolutely positioned inside auto layout). " +
	"row/col = flex direction; gapN; pN padding (one value = all sides, two = vertical,horizontal, four = T,R,B,L); main/cross = justify/align (between = space-between). " +
	"w:fill / w:hug / h:… = sizing (no mark = fixed size). bg = background, border width colour, rN = radius, opN = opacity, fx[x y blur spread colour] = shadows, clip = overflow hidden. " +
	"$name = design token (variable); a number before ($name) is its value; `tokens` lists what each colour token resolves to here. Text: family size/lineHeight weight colour «content» (⏎ = line break). " +
	"`of X{prop=value}` = instance of component X. svg:path = icon saved to a file; svg#id = its markup in `svgs` (identical icons share one); " +
	"svg?#id = icon not exported in this call — fetch it alone with nodeId = that id. #id at a line start = layer id (ids: true).";
