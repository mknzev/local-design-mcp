import { auditPairs, buildTodo, diagnoseHotspot, globalFindings, textSimilarity, type DiagLayer } from "../src/core/compare-diagnose";
import type { DomElement } from "../src/core/cdp-render";

const style = (o: Partial<DomElement["style"]> = {}): DomElement["style"] => ({
	color: "rgb(17, 24, 39)", background: "rgba(0, 0, 0, 0)", fontFamily: "Inter, sans-serif", fontSize: "16px", fontWeight: "400",
	lineHeight: "20px", letterSpacing: "normal", borderRadius: "0px", opacity: "1", ...o,
});
let n = 0;
const el = (selector: string, x: number, y: number, w: number, h: number, o: Partial<DomElement> = {}, s: Partial<DomElement["style"]> = {}): DomElement =>
	({ i: n++, selector, tag: selector.split(/[.#> ]/)[0] || "div", x, y, w, h, depth: 1, style: style(s), ...o });
const root: DiagLayer = { id: "0", name: "Screen", type: "FRAME", x: 0, y: 0, w: 390, h: 700, depth: 0, props: { fill: "#F3F4F8" } };
const body = el("body", 0, 0, 390, 700, {}, { background: "rgb(243, 244, 248)" });

describe("auditPairs: property checks", () => {
	const card: DiagLayer = { id: "1", name: "Card", type: "FRAME", x: 24, y: 126, w: 342, h: 156, depth: 1, parent: "0",
		props: { fill: "#FFFFFF", radius: 20, shadow: { x: 0, y: 8, blur: 24, spread: 0, color: "#141428", alpha: 0.12 } } };
	const amount: DiagLayer = { id: "2", name: "Amount", type: "TEXT", x: 44, y: 168, w: 165, h: 40, depth: 2, parent: "1",
		props: { fill: "#111827", text: { chars: "$ 4,280.50", family: "Inter", style: "Semi Bold", weight: 600, size: 32, lineHeight: 40, letterSpacing: -0.6, autoResize: "WIDTH_AND_HEIGHT" } } };

	it("reports radius, shadow and font-size with target values", () => {
		const els = [body,
			el("section.card", 24, 126, 342, 156, {}, { background: "rgb(255, 255, 255)", borderRadius: "6px" }),
			el("p.amount", 44, 168, 165, 40, { text: "$ 4,280.50", textBox: { x: 44, y: 168, w: 165, h: 40 }, renderedFonts: ["Inter"] }, { fontSize: "28px", fontWeight: "600", lineHeight: "40px", letterSpacing: "-0.6px" })];
		const audit = auditPairs([root, card, amount], els);
		const todo = buildTodo([], [], 12, audit, [root, card, amount]);
		expect(todo.some((t) => t.startsWith("Text width"))).toBe(false); // size differs, so it is not a font-version note
		expect(todo).toEqual(expect.arrayContaining([
			"[Amount] font-size on `p.amount`: 28px → 32px.",
			"[Card] border-radius on `section.card`: 6px → 20px.",
			"[Card] Missing shadow on `section.card`: box-shadow: 0px 8px 24px rgba(20,20,40,0.12);",
		]));
	});

	it("explains a font fallback once, first", () => {
		const els = [body, el("section.card", 24, 126, 342, 156, {}, { background: "rgb(255, 255, 255)", borderRadius: "20px", boxShadow: "x" }),
			el("p.amount", 44, 168, 150, 40, { text: "$ 4,280.50", textBox: { x: 44, y: 168, w: 150, h: 40 }, renderedFonts: ["Times"] }, { fontSize: "32px", fontWeight: "600", lineHeight: "40px", letterSpacing: "-0.6px" })];
		const layers = [root, card, amount];
		const g = globalFindings(layers, els);
		expect(g[0]).toMatch(/^Fonts: the design uses Inter, but Chrome drew Times for 1 text element\. .*load the font files with @font-face/);
		const todo = buildTodo(g, [], 12, auditPairs(layers, els), layers);
		expect(todo[0]).toBe(g[0]);
		expect(todo.some((t) => /Text width|Position/.test(t))).toBe(false); // consequences of the font are not listed
	});
});

describe("auditPairs: layout", () => {
	const list: DiagLayer = { id: "L", name: "List", type: "FRAME", x: 24, y: 356, w: 342, h: 212, depth: 1, parent: "0", props: { layout: { mode: "vertical", gap: 10, padding: [0, 0, 0, 0] }, allText: "A B C" } };
	const rows = ["A", "B", "C"].map((t, i): DiagLayer => ({ id: "r" + i, name: "Row " + t, type: "FRAME", x: 24, y: 356 + i * 74, w: 342, h: 64, depth: 2, parent: "L", props: { fill: "#FFFFFF", allText: t } }));

	it("turns children drifting by k, 2k into one gap instruction", () => {
		const els = [body, el("ul.list", 24, 356, 342, 228, { allText: "A B C" }), ...rows.map((r, i) => el(`li#r${i}`, 24, 356 + i * 82, 342, 64, { allText: r.props!.allText }, { background: "rgb(255, 255, 255)" }))];
		const layers = [root, list, ...rows];
		const todo = buildTodo([], [], 12, auditPairs(layers, els), layers);
		expect(todo).toEqual(["Gap: children of Figma «List» (vertical auto layout, gap 10) drift 8px more per item in `ul.list` — the page's gap is about 18px; set it to 10px."]);
	});

	it("names a missing block once and does not blame the siblings that moved up", () => {
		const els = [body, el("ul.list", 24, 356, 342, 138, { allText: "A C" }),
			el("li#r0", 24, 356, 342, 64, { allText: "A" }, { background: "rgb(255, 255, 255)" }),
			el("li#r2", 24, 430, 342, 64, { allText: "C" }, { background: "rgb(255, 255, 255)" })];
		const layers = [root, list, ...rows];
		const audit = auditPairs(layers, els);
		expect(audit.missing.map((m) => m.name)).toEqual(["Row B"]);
		const spot: any = { kind: "color", x: 30, y: 440, width: 40, height: 20, figmaColor: "#FFFFFF", renderColor: "#FFFFFF", lostColor: "#18A848" };
		diagnoseHotspot(spot, layers, els, audit);
		const todo = buildTodo([], [spot], 12, audit, layers);
		expect(todo).toEqual(["Missing: Figma «Row B» (342×64 at 24,430) is not in the page — add it."]);
	});

	it("reads chip padding from the text inside a padded element", () => {
		const chip: DiagLayer = { id: "c", name: "Chip", type: "FRAME", x: 24, y: 306, w: 62, h: 32, depth: 1, parent: "0", props: { fill: "#E5E7EF", radius: 16, layout: { mode: "horizontal", gap: 0, padding: [7, 14, 7, 14] }, allText: "Food" } };
		const label: DiagLayer = { id: "t", name: "Label", type: "TEXT", x: 38, y: 313, w: 34, h: 18, depth: 2, parent: "c", props: { fill: "#111827", text: { chars: "Food", family: "Inter", style: "Medium", weight: 500, size: 14, lineHeight: 18, letterSpacing: 0, autoResize: "WIDTH_AND_HEIGHT" } } };
		const els = [body, el("span.chip", 24, 306, 74, 32, { text: "Food", allText: "Food", textBox: { x: 44, y: 313, w: 34, h: 18 }, renderedFonts: ["Inter"] }, { background: "rgb(229, 231, 239)", borderRadius: "16px", fontSize: "14px", fontWeight: "500", lineHeight: "18px" })];
		const layers = [root, chip, label];
		const todo = buildTodo([], [], 12, auditPairs(layers, els), layers);
		expect(todo[0]).toBe("[Chip] padding-left/right on `span.chip`: 20px → 14px (Figma auto layout padding 7 14 7 14).");
		expect(todo.some((t) => t.startsWith("[Chip] Size"))).toBe(false); // explained by the padding
	});
});

describe("todo grouping and hotspots", () => {
	it("merges the same fix on sibling elements", () => {
		const metas = [0, 1, 2].map((i): DiagLayer => ({ id: "m" + i, name: "Meta", type: "TEXT", x: 90, y: 390 + i * 74, w: 69, h: 18, depth: 1, parent: "0",
			props: { fill: "#6B7280", text: { chars: "Meta " + i, family: "Inter", style: "Regular", weight: 400, size: 13, lineHeight: 18, letterSpacing: 0, autoResize: "WIDTH_AND_HEIGHT" } } }));
		const els = [body, ...metas.map((m, i) => el(`li#r${i} > span.m`, 90, 390 + i * 74, 69, 18, { text: "Meta " + i, textBox: { x: 90, y: 390 + i * 74, w: 69, h: 18 }, renderedFonts: ["Inter"] }, { color: "rgb(107, 114, 128)", fontSize: "13px", lineHeight: "18px", opacity: "0.45" }))];
		const layers = [root, ...metas];
		expect(buildTodo([], [], 12, auditPairs(layers, els), layers)).toEqual(["[Meta] opacity on `li > span.m`: 0.45 → 1 — on 3 similar elements."]);
	});

	it("calls an unknown colour inside an element extra content", () => {
		const avatar: DiagLayer = { id: "a", name: "Avatar", type: "ELLIPSE", x: 318, y: 38, w: 48, h: 48, depth: 1, parent: "0", props: { fill: "#7C5CFF" } };
		const els = [body, el("div.avatar", 318, 38, 48, 48, {}, { background: "rgb(124, 92, 255)", borderRadius: "24px" })];
		const spot: any = { kind: "color", x: 352, y: 40, width: 16, height: 16, figmaColor: "#9A88F0", renderColor: "#C46C9A", newColor: "#E84848" };
		diagnoseHotspot(spot, [root, avatar], els);
		expect(spot.issues[0]).toMatch(/^Extra content: the page draws #E84848 at 16×16 at 352,40 inside\/over `div.avatar`/);
	});

	it("measures container text similarity by shared words", () => {
		expect(textSimilarity("Coffee Lab Today", "coffee lab today")).toBe(1);
		expect(textSimilarity("A B C", "A C")).toBeCloseTo(2 / 3);
	});
});

describe("auditPairs: strokes, effects, rotation, text styling, stacking", () => {
	const audit = (layers: DiagLayer[], els: DomElement[]) => buildTodo([], [], 20, auditPairs([root, ...layers], [body, ...els]), [root, ...layers]);

	it("checks borders, inner shadows, backdrop blur and rotation", () => {
		const glass: DiagLayer = { id: "g", name: "Glass", type: "FRAME", x: 16, y: 400, w: 358, h: 300, depth: 1, parent: "0",
			props: { fill: "#FFFFFF", fillOpacity: 0.08, radius: 28, stroke: { color: "#FFFFFF", opacity: 0.18, weight: 1, align: "INSIDE" }, innerShadow: { x: 0, y: 1, blur: 0, spread: 0, color: "#FFFFFF", alpha: 0.12 }, backgroundBlur: 40 } };
		const cover: DiagLayer = { id: "c", name: "Cover", type: "FRAME", x: 74, y: 130, w: 220, h: 220, depth: 1, parent: "0", props: { fill: "#FF8A3D", radius: 28, rotation: -6 } };
		const todo = audit([glass, cover], [
			el("section.glass", 16, 400, 358, 300, {}, { background: "rgba(255, 255, 255, 0.08)", borderRadius: "28px", backdropFilter: "blur(40px)" }),
			el("div.cover", 74, 130, 220, 220, {}, { background: "rgb(255, 138, 61)", borderRadius: "28px" }),
		]);
		expect(todo).toEqual(expect.arrayContaining([
			"[Glass] Missing border on `section.glass`: border: 1px solid rgba(255,255,255,0.18) (Figma stroke 1px inside).",
			"[Glass] Missing inner shadow on `section.glass`: box-shadow: inset 0px 1px 0px rgba(255,255,255,0.12);",
			"[Glass] backdrop-filter on `section.glass`: blur(40px) → blur(20px) (Figma radius 40 / 2).",
			"[Cover] rotation on `div.cover`: none → transform: rotate(6deg) (Figma -6° is counter-clockwise; CSS turns clockwise).",
		]));
	});

	it("warns when a blend mode next to the glass switches its blur off", () => {
		const glass: DiagLayer = { id: "g", name: "Glass", type: "FRAME", x: 16, y: 400, w: 358, h: 300, depth: 1, parent: "0", props: { backgroundBlur: 40 } };
		const stage = el("div#stage", 0, 0, 390, 700);
		const g = el("section.glass", 16, 400, 358, 300, { parent: stage.i }, { backdropFilter: "blur(20px)" });
		const shine = el("i.shine", 16, 399, 358, 2, { parent: stage.i }, { mixBlendMode: "overlay" });
		const todo = buildTodo([], [], 20, auditPairs([root, glass], [body, stage, g, shine]), [root, glass]);
		expect(todo[0]).toMatch(/^backdrop-filter on `section.glass` is switched off by mix-blend-mode on `i.shine` \(overlay\)/);
	});

	it("checks text-transform, decoration and alignment of fixed-width text", () => {
		const t = (id: string, chars: string, extra: object): DiagLayer => ({ id, name: id, type: "TEXT", x: 24, y: 40 + Number(id.slice(1)) * 40, w: 342, h: 20, depth: 1, parent: "0",
			props: { fill: "#111827", text: { chars, family: "Inter", style: "Regular", weight: 400, size: 15, lineHeight: 20, letterSpacing: 0, autoResize: "HEIGHT", align: "LEFT", ...extra } } });
		const e = (id: string, chars: string, s: object) => el(`p.${id}`, 24, 40 + Number(id.slice(1)) * 40, 342, 20, { text: chars, textBox: { x: 24, y: 40 + Number(id.slice(1)) * 40, w: 120, h: 20 }, renderedFonts: ["Inter"] }, { fontSize: "15px", lineHeight: "20px", textAlign: "left", ...s });
		const todo = audit([t("t1", "Now playing", { textCase: "UPPER" }), t("t2", "Privacy", { decoration: "UNDERLINE" }), t("t3", "Lead", {})],
			[e("t1", "Now playing", {}), e("t2", "Privacy", {}), e("t3", "Lead", { textAlign: "center" })]);
		expect(todo).toEqual(expect.arrayContaining([
			"[t1] text-transform on `p.t1`: none → uppercase.",
			"[t2] text-decoration on `p.t2`: none → underline.",
			"[t3] text-align on `p.t3`: center → left.",
		]));
	});

	it("treats a background-coloured div as a Figma line and flags stacking order", () => {
		const line: DiagLayer = { id: "l", name: "Divider", type: "LINE", x: 24, y: 385.5, w: 342, h: 1, depth: 1, parent: "0", props: { stroke: { color: "#E2E8F0", opacity: 1, weight: 1, align: "CENTER" } } };
		const card: DiagLayer = { id: "k", name: "Card", type: "FRAME", x: 24, y: 100, w: 200, h: 200, depth: 1, parent: "0", props: { fill: "#FFFFFF" } };
		const badge: DiagLayer = { id: "b", name: "Badge", type: "FRAME", x: 180, y: 90, w: 52, h: 22, depth: 1, parent: "0", props: { fill: "#FF3B5C" } };
		const cardEl = el("div.card", 24, 100, 200, 200, {}, { background: "rgb(255, 255, 255)" });
		const todo = audit([line, card, badge], [
			el("div.divider", 24, 385.5, 342, 1, {}, { background: "rgb(226, 232, 240)" }), cardEl,
			el("div.badge", 180, 90, 52, 22, { coveredBy: cardEl.i }, { background: "rgb(255, 59, 92)" }),
		]);
		expect(todo.some((x) => x.includes("Divider"))).toBe(false);
		expect(todo).toContain("[Badge] Stacking: `div.badge` is drawn under `div.card`, but in Figma «Badge» is above «Card» — raise it (z-index, or move it later in the DOM).");
	});
});

describe("auditPairs: pairing and sizes found in a real screen", () => {
	const frame: DiagLayer = { id: "F", name: "Screen", type: "FRAME", x: 0, y: 0, w: 1000, h: 600, depth: 0, props: { fill: "#D1D1D1", layout: { mode: "horizontal", gap: 0, padding: [0, 0, 0, 0] } } };
	const pageBody = { ...el("body", 0, 0, 1000, 600, {}, { background: "rgb(209, 209, 209)" }), i: -1 };

	it("tells a full-screen overlay from the page by its colour", () => {
		const overlay: DiagLayer = { id: "O", name: "overlay", type: "RECTANGLE", x: 0, y: 0, w: 1000, h: 600, depth: 1, parent: "F", props: { fill: "#000000", opacity: 0.4 } };
		const els = [pageBody, el("div.root", 0, 0, 1000, 600, {}, { background: "rgb(209, 209, 209)" }), el("div.overlay", 0, 0, 1000, 600, {}, { background: "rgba(0, 0, 0, 0.4)" })];
		const audit = auditPairs([frame, overlay], els);
		expect(audit.pairs.get("O")!.el.selector).toBe("div.overlay");
		expect(audit.pairs.get("F")!.el.selector).not.toBe("div.overlay");
		expect([...audit.issues.values()].flat().some((i) => /background on/.test(i))).toBe(false);
	});

	it("compares a stretched name with its own text box, not with the row around it", () => {
		const row: DiagLayer = { id: "R", name: "box", type: "FRAME", x: 10, y: 10, w: 248, h: 20, depth: 1, parent: "F", props: { layout: { mode: "horizontal", gap: 8, padding: [0, 0, 0, 0] } } };
		const name: DiagLayer = { id: "N", name: "#Name", type: "TEXT", x: 10, y: 10, w: 121, h: 20, depth: 2, parent: "R", props: { fill: "#111827", text: { chars: "Ирина Петрова", family: "Inter", style: "Medium", weight: 500, size: 14, lineHeight: 20, autoResize: "NONE" } } };
		const els = [pageBody, el("div.row", 10, 10, 248, 20),
			el("span.nm", 10, 10, 122, 20, { text: "Ирина Петрова", textBox: { x: 10, y: 10, w: 100, h: 20 }, renderedFonts: ["Inter"] }, { fontSize: "14px", fontWeight: "500", lineHeight: "20px", color: "rgb(17, 24, 39)" })];
		const audit = auditPairs([frame, row, name], els);
		expect(audit.pairs.get("N")!.geo.id).toBe("N");
		expect([...audit.issues.values()].flat().some((i) => /248/.test(i))).toBe(false);
	});

	it("reports a filling panel that grew with its content (min-width: auto), first", () => {
		const area: DiagLayer = { id: "A", name: "Inbox area", type: "FRAME", x: 200, y: 0, w: 800, h: 600, depth: 1, parent: "F", props: { layout: { mode: "horizontal", gap: 0, padding: [0, 0, 0, 0] }, sizing: { w: "FILL", h: "FILL" }, allText: "Чат" } };
		const conv: DiagLayer = { id: "C", name: "Conversation", type: "FRAME", x: 200, y: 0, w: 500, h: 600, depth: 2, parent: "A", props: { fill: "#FDFDFD", layout: { mode: "vertical", gap: 0, padding: [0, 0, 0, 0] }, sizing: { w: "FILL", h: "FILL" }, allText: "Чат" } };
		const det: DiagLayer = { id: "D", name: "Details", type: "FRAME", x: 700, y: 0, w: 300, h: 600, depth: 2, parent: "A", props: { fill: "#FFFFFF" } };
		const els = [pageBody, el("div.inbox", 200, 0, 823, 600, { allText: "Чат" }), el("div.conv", 200, 0, 523, 600, { allText: "Чат" }, { background: "rgb(253, 253, 253)" }), el("div.det", 723, 0, 300, 600, {}, { background: "rgb(255, 255, 255)" })];
		const layers = [frame, area, conv, det];
		const todo = buildTodo([], [], 12, auditPairs(layers, els), layers);
		expect(todo[0]).toMatch(/^\[Inbox area\] Size: `div.inbox` is 823×600; Figma «Inbox area» is 800×600\. .*min-width: 0/);
		expect(todo.some((t) => t.startsWith("[Details] Position"))).toBe(false); // pushed by its sibling
	});

	it("does not report a gap for space-between children of a box that is wider", () => {
		const head: DiagLayer = { id: "H", name: "head", type: "FRAME", x: 0, y: 0, w: 500, h: 56, depth: 1, parent: "F", props: { layout: { mode: "horizontal", gap: 0, padding: [0, 12, 0, 12], between: true }, sizing: { w: "FILL", h: "FIXED" }, fill: "#FFFFFF" } };
		const kids = [0, 1, 2].map((i): DiagLayer => ({ id: "k" + i, name: "k" + i, type: "FRAME", x: 12 + i * 200, y: 12, w: 76, h: 32, depth: 2, parent: "H", props: { fill: "#EEEEEE" } }));
		const els = [pageBody, el("div.head", 0, 0, 530, 56, {}, { background: "rgb(255, 255, 255)" }), ...kids.map((k, i) => el(`div.k${i}`, 12 + i * 215, 12, 76, 32, {}, { background: "rgb(238, 238, 238)" }))];
		const layers = [frame, head, ...kids];
		const todo = buildTodo([], [], 12, auditPairs(layers, els), layers);
		expect(todo.some((t) => t.startsWith("Gap:"))).toBe(false);
		expect(todo.some((t) => /Position/.test(t))).toBe(false);
		expect(todo.some((t) => t.startsWith("[head] Size"))).toBe(true);
	});

	it("does not report the size of a box nobody can see", () => {
		const menu: DiagLayer = { id: "M", name: "menu", type: "FRAME", x: 0, y: 0, w: 200, h: 600, depth: 1, parent: "F", props: { layout: { mode: "vertical", gap: 2, padding: [8, 8, 8, 8] }, sizing: { w: "FIXED", h: "FILL" } } };
		const els = [pageBody, el("div.menu", 0, 0, 200, 420)];
		const layers = [frame, menu];
		expect(buildTodo([], [], 12, auditPairs(layers, els), layers)).toEqual([]);
	});
});
