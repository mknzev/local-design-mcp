/**
 * Fixes from a live tool run against Figma Desktop: lab()/lch() fills, the
 * sRGB-family color note, clone placement and set_layout child order.
 */

import { labToOklab, normalizeCssColor } from "../src/core/css-color";
import { layoutScript } from "../src/core/layout-tools";
import { CLONE_NODE_BODY, CSS_PAINT_BODY, registerWriteTools } from "../src/core/write-tools";

type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;

function mockServer() {
	const tools: Record<string, Handler> = {};
	return {
		tool: jest.fn((name: string, _d: string, _s: unknown, h: Handler) => { tools[name] = h; }),
		registerTool: jest.fn((name: string, _config: unknown, h: Handler) => { tools[name] = h; }),
		tools,
	};
}

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const runScript = (script: string, figma: unknown) => new AsyncFunction("figma", script)(figma);
const withP = (payload: unknown, body: string) => `const P = ${JSON.stringify(payload)};\n${body}`;

describe("lab() and lch() colors", () => {
	it("converts Lab white and black exactly", () => {
		expect(normalizeCssColor("lab(100 0 0)")).toBe("oklab(1 0 0)");
		expect(normalizeCssColor("lab(0 0 0)")).toBe("oklab(0 0 0)");
	});

	it("matches Figma's own rendering of the converted color", () => {
		// Figma rendered the converted value as rgb(209, 81, 185).
		expect(normalizeCssColor("lab(55 60 -30)")).toBe("oklab(0.637439 0.181761 -0.083001)");
	});

	it("reads lch(), percentages, hue units and alpha", () => {
		expect(normalizeCssColor("lch(70 70 50)")).toBe("oklab(0.751379 0.118889 0.118377)");
		expect(normalizeCssColor("LCH(70% 46.667% 0.13889turn / 50%)")).toMatch(/^oklab\(0\.7513\d* 0\.118\d* 0\.118\d* \/ 50%\)$/);
		expect(normalizeCssColor("lab(50% 40% -20%)")).toBe(normalizeCssColor("lab(50 50 -25)"));
	});

	it("leaves other colors alone and rejects broken ones", () => {
		for (const c of ["#fff", "oklch(60% 0.2 250)", "color(display-p3 1 0 0)", "hsl(200 70% 55%)"]) expect(normalizeCssColor(c)).toBe(c);
		expect(() => normalizeCssColor("lab(50 10)")).toThrow(/three values/);
		expect(() => normalizeCssColor("lch(50 10 abc)")).toThrow(/hue/);
	});

	it("sends the converted color to Figma from figma_set_fills", async () => {
		const server = mockServer();
		const c = { setNodeFills: jest.fn(), executeCodeViaUI: jest.fn().mockResolvedValue({ success: true, result: { node: { id: "1:1" }, colorSpaces: ["OKLAB"] } }) };
		registerWriteTools(server as any, async () => c);
		await server.tools.figma_set_fills({ nodeId: "1:1", fills: [{ type: "SOLID", color: "lab(55 60 -30)" }] });
		expect(c.executeCodeViaUI.mock.calls[0][0]).toContain('"color":"oklab(0.637439 0.181761 -0.083001)"');
		expect(c.setNodeFills).not.toHaveBeenCalled();
	});
});

describe("color space note", () => {
	const paint = (space: string) => ({ type: "SOLID", color: { r: 0.2, g: 0.6, b: 0.8, sourceColor: { space } }, opacity: 1 });
	const figmaFor = (space: string) => {
		const node: any = { id: "1:1", name: "R", type: "RECTANGLE", fills: [] };
		return { getNodeByIdAsync: async () => node, root: { documentColorProfile: "SRGB" }, util: { solidPaint: () => paint(space) }, variables: {} };
	};

	it("doesn't call hsl() a wide-gamut color", async () => {
		const out = await runScript(withP({ nodeId: "1:1", target: "fills", paints: [{ color: "hsl(200 70% 55%)" }] }, CSS_PAINT_BODY), figmaFor("HSL"));
		expect(out.colorSpaces).toEqual(["HSL"]);
		expect(out.note).toBeUndefined();
	});

	it("still notes clamping for Display P3 in an sRGB file", async () => {
		const out = await runScript(withP({ nodeId: "1:1", target: "fills", paints: [{ color: "color(display-p3 1 0 0)" }] }, CSS_PAINT_BODY), figmaFor("DISPLAY_P3"));
		expect(out.note).toMatch(/clamped to sRGB/);
	});
});

describe("figma_clone_node placement", () => {
	// clone() in Figma puts the copy on the current page.
	function setup(parentProps: Record<string, unknown>) {
		const page: any = { id: "0:1", name: "Page 1", type: "PAGE", children: [] };
		const parent: any = { id: "7:81", name: "Section", children: [], ...parentProps };
		parent.insertChild = (i: number, n: any) => {
			if (n.parent) n.parent.children.splice(n.parent.children.indexOf(n), 1);
			parent.children.splice(i, 0, n);
			n.parent = parent;
		};
		const make = (id: string, extra = {}) => ({ id, name: "Card", type: "FRAME", x: 40, y: 40, parent, absoluteTransform: [[1, 0, 1080], [0, 1, 218]], ...extra });
		const original: any = make("7:82");
		const other: any = make("7:83");
		parent.children.push(original, other);
		original.clone = () => {
			const copy: any = { id: "7:95", name: "Card", type: "FRAME", x: 40, y: 40, parent: page };
			page.children.push(copy);
			return copy;
		};
		return { page, parent, original, figma: { getNodeByIdAsync: async () => original } };
	}

	it("puts the copy right after the original, offset by 20px", async () => {
		const { parent, figma } = setup({ type: "SECTION" });
		const out = await runScript(withP({ nodeId: "7:82" }, CLONE_NODE_BODY), figma);
		expect(parent.children.map((n: any) => n.id)).toEqual(["7:82", "7:95", "7:83"]);
		expect(out).toEqual({ node: { id: "7:95", name: "Card", x: 60, y: 60 }, parent: { id: "7:81", name: "Section" } });
	});

	it("takes the next auto layout slot without an offset", async () => {
		const { figma } = setup({ type: "FRAME", layoutMode: "VERTICAL" });
		const out = await runScript(withP({ nodeId: "7:82" }, CLONE_NODE_BODY), figma);
		expect(out.node).toMatchObject({ x: 40, y: 40 });
	});

	it("falls back to the page beside the original inside an instance", async () => {
		const { page, figma } = setup({ type: "INSTANCE" });
		const out = await runScript(withP({ nodeId: "7:82" }, CLONE_NODE_BODY), figma);
		expect(page.children.map((n: any) => n.id)).toEqual(["7:95"]);
		expect(out.node).toMatchObject({ x: 1100, y: 238 });
		expect(out.note).toMatch(/INSTANCE/);
	});
});

describe("figma_set_layout child order", () => {
	it("lists children in layer order with their index", async () => {
		const kids = ["Eyebrow", "Title", "Dot"].map((name, i) => ({ id: `7:${i}`, name }));
		const frame: any = { id: "7:82", name: "Card", type: "FRAME", layoutMode: "VERTICAL", children: kids, itemSpacing: 0, layoutWrap: "NO_WRAP" };
		kids.forEach((k: any) => { k.parent = frame; });
		const out = await runScript(
			layoutScript({ nodeId: "7:82", children: [{ nodeId: "7:2" }, { nodeId: "7:0" }] }),
			{ getNodeByIdAsync: async (id: string) => (id === "7:82" ? frame : kids.find((k) => k.id === id)) },
		);
		expect(out.children).toEqual([
			{ nodeId: "7:0", name: "Eyebrow", index: 0 },
			{ nodeId: "7:2", name: "Dot", index: 2 },
		]);
	});
});

describe("variable tools surface plugin failures", () => {
	// The plugin answers a refused command with { success: false, error }.
	const refused = { success: false, error: "in addMode: Limited to 1 modes only" };

	it.each([
		["figma_create_variable_collection", "createVariableCollection", { name: "Tokens", additionalModes: ["Light"] }],
		["figma_add_mode", "addMode", { collectionId: "VariableCollectionId:8:109", modeName: "Light" }],
		["figma_rename_mode", "renameMode", { collectionId: "c", modeId: "8:0", newName: "Dark" }],
		["figma_rename_variable", "renameVariable", { variableId: "v", newName: "x" }],
		["figma_delete_variable", "deleteVariable", { variableId: "v" }],
		["figma_delete_variable_collection", "deleteVariableCollection", { collectionId: "c" }],
		["figma_update_variable", "updateVariable", { variableId: "v", modeId: "8:0", value: "#fff" }],
	])("%s reports the error instead of success", async (tool, method, args) => {
		const server = mockServer();
		const c: any = { [method]: jest.fn().mockResolvedValue(refused) };
		registerWriteTools(server as any, async () => c);
		const res = await server.tools[tool](args);
		expect(res.isError).toBe(true);
		expect(JSON.parse(res.content[0].text).error).toBe(refused.error);
	});
});

describe("token export: motion values and single-mode selector", () => {
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	const { format } = require("../src/core/tokens/formatters");
	const motion = (modes: string[]) => ({
		sets: [{
			name: "Motion",
			modes,
			tokens: [
				{ path: ["motion", "fast"], type: "duration", values: Object.fromEntries(modes.map((m) => [m, { literal: { value: 180, unit: "ms" } }])) },
				{ path: ["motion", "ease"], type: "cubicBezier", values: Object.fromEntries(modes.map((m) => [m, { literal: [0.2, 0, 0, 1] }])) },
			],
		}],
	});
	const out = (fmt: string, modes = ["Dark"]) => format(motion(modes), { target: { format: fmt } }).files.map((f: any) => f.content).join("\n");

	it.each(["css-vars", "scss", "tailwind-v4", "tailwind-v3"])("%s writes durations and easings as CSS", (fmt) => {
		const text = out(fmt);
		expect(text).toContain("180ms");
		expect(text).toContain("cubic-bezier(0.2, 0, 0, 1)");
		expect(text).not.toContain('"unit"');
		expect(text).not.toContain("[0.2,0,0,1]");
	});

	it("puts a collection's only mode in :root, whatever its name", () => {
		expect(out("css-vars", ["Dark"])).toMatch(/^:root \{/m);
		expect(out("css-vars", ["Dark"])).not.toContain(".dark");
	});

	it("keeps per-mode selectors for multi-mode collections", () => {
		const text = out("css-vars", ["Light", "Dark"]);
		expect(text).toMatch(/^:root \{/m);
		expect(text).toMatch(/^\.dark \{/m);
	});
});

describe("Figma REST rate limits", () => {
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	const { FigmaAPI } = require("../src/core/figma-api");
	const realFetch = global.fetch;
	afterEach(() => { global.fetch = realFetch; FigmaAPI.REQUEST_TIMEOUT_MS = 45000; });
	const res429 = (retryAfter: string) => new Response(JSON.stringify({ status: 429, err: "Rate limit exceeded" }), {
		status: 429,
		headers: { "retry-after": retryAfter, "x-figma-rate-limit-type": "low", "x-figma-plan-tier": "starter" },
	});

	it("fails at once with the wait Figma asks for when it is long", async () => {
		const fetchMock = jest.fn().mockResolvedValue(res429("3600"));
		global.fetch = fetchMock as any;
		const api = new FigmaAPI({ accessToken: "figd_test" });
		const started = Date.now();
		await expect(api.getFile("abc", { version: "1" })).rejects.toThrow(/wait 60 min.*plan tier: starter, limit: low/);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(Date.now() - started).toBeLessThan(1000);
	});

	it("still retries a short Retry-After", async () => {
		const fetchMock = jest.fn()
			.mockResolvedValueOnce(res429("0.01"))
			.mockResolvedValueOnce(new Response(JSON.stringify({ name: "F" }), { status: 200 }));
		global.fetch = fetchMock as any;
		const api = new FigmaAPI({ accessToken: "figd_test" });
		await expect(api.getFile("abc")).resolves.toEqual({ name: "F" });
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("gives up on a request Figma never answers", async () => {
		FigmaAPI.REQUEST_TIMEOUT_MS = 50;
		global.fetch = ((_: string, init: any) => new Promise((_r, reject) => {
			init.signal.addEventListener("abort", () => reject(init.signal.reason));
		})) as any;
		const api = new FigmaAPI({ accessToken: "figd_test" });
		await expect(api.getFile("abc")).rejects.toThrow(/did not answer within 0.05s/);
	});
});

// ---------------------------------------------------------------------------
// Second live run (all tools)
// ---------------------------------------------------------------------------

/** Pull one `else if (msg.type === 'X')` handler out of code.js as a function. */
function pluginHandler(type: string) {
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	const src: string = require("fs").readFileSync(require("path").join(__dirname, "../figma-desktop-bridge/code.js"), "utf8");
	const start = src.indexOf(`else if (msg.type === '${type}')`);
	if (start === -1) throw new Error(`${type} handler not found`);
	// Handlers are separated by "// ====" comment banners; cut at the next one
	// and back up to the handler's closing brace.
	const banner = src.indexOf("// ====", start);
	const block = src.slice(start, src.lastIndexOf("}", banner) + 1);
	return new Function("figma", "msg", `return (async () => { if (false) {} ${block} })();`);
}

describe("plugin handlers", () => {
	it("lists annotation categories with their labels", async () => {
		const posted: any[] = [];
		// label/color are getters in Figma (not own keys), so model them as such.
		const cat = (id: string, label: string, color: string) => Object.create({ get label() { return label; }, get color() { return color; }, get isPreset() { return true; } }, { id: { value: id, enumerable: true } });
		const figma = { annotations: { getAnnotationCategoriesAsync: async () => [cat("1:0", "Development", "green")] }, ui: { postMessage: (m: any) => posted.push(m) } };
		await pluginHandler("GET_ANNOTATION_CATEGORIES")(figma, { type: "GET_ANNOTATION_CATEGORIES", requestId: "r" });
		expect(posted[0].data.categories).toEqual([{ id: "1:0", name: "Development", label: "Development", color: "green", isPreset: true }]);
	});

	it("refuses to delete a variable twice", async () => {
		const posted: any[] = [];
		// Figma still returns a deleted variable by id; it's just not listed anymore.
		const variable = { id: "VariableID:1:1", name: "flag/beta", remote: false, remove: jest.fn() };
		const figma = { variables: { getVariableByIdAsync: async () => variable, getLocalVariablesAsync: async () => [] }, ui: { postMessage: (m: any) => posted.push(m) } };
		await pluginHandler("DELETE_VARIABLE")(figma, { type: "DELETE_VARIABLE", requestId: "r", variableId: "VariableID:1:1" });
		expect(posted[0].success).toBe(false);
		expect(posted[0].error).toMatch(/already deleted/);
		expect(variable.remove).not.toHaveBeenCalled();
	});

	it("refuses to delete a collection twice", async () => {
		const posted: any[] = [];
		const collection = { id: "VariableCollectionId:1:1", name: "Temp", remote: false, variableIds: [], remove: jest.fn() };
		const figma = { variables: { getVariableCollectionByIdAsync: async () => collection, getLocalVariableCollectionsAsync: async () => [] }, ui: { postMessage: (m: any) => posted.push(m) } };
		await pluginHandler("DELETE_VARIABLE_COLLECTION")(figma, { type: "DELETE_VARIABLE_COLLECTION", requestId: "r", collectionId: collection.id });
		expect(posted[0].error).toMatch(/already deleted/);
		expect(collection.remove).not.toHaveBeenCalled();
	});
});

describe("figma_batch_update_variables aliases", () => {
	it("writes a 'VariableID:…' value as an alias", async () => {
		const server = mockServer();
		const c = { executeCodeViaUI: jest.fn().mockResolvedValue({ success: true, result: { results: [] } }) };
		registerWriteTools(server as any, async () => c);
		await server.tools.figma_batch_update_variables({ updates: [{ variableId: "VariableID:10:195", modeId: "10:2", value: "VariableID:9:110" }] });
		const script = c.executeCodeViaUI.mock.calls[0][0];
		const set = jest.fn();
		const figma = { variables: { getVariableByIdAsync: async () => ({ name: "broken/ref", resolvedType: "COLOR", setValueForMode: set }) } };
		await runScript(script, figma);
		expect(set).toHaveBeenCalledWith("10:2", { type: "VARIABLE_ALIAS", id: "VariableID:9:110" });
	});
});

describe("token import", () => {
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	const { applyImportMappings, collectInputFiles } = require("../src/core/tokens-tools");
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	const { canonicalizeTokenValueForComparison } = require("../src/core/tokens");
	const tok = (path: string[], values: Record<string, unknown>) => ({ path, type: "color", values });

	it("maps a lone mode onto the collection's only Figma mode", () => {
		const doc: any = { sets: [{ name: "Tokens", modes: ["Default"], tokens: [tok(["color", "text"], { Default: { literal: "#EEF5EF" } })] }] };
		const figma: any = { sets: [{ name: "Tokens", modes: ["Dark"], tokens: [] }] };
		const notes = applyImportMappings(doc, figma, {});
		expect(doc.sets[0].modes).toEqual(["Dark"]);
		expect(doc.sets[0].tokens[0].values).toEqual({ Dark: { literal: "#EEF5EF" } });
		expect(notes[0]).toMatch(/mapped onto its only Figma mode/);
	});

	it("applies collectionMapping, modeMapping and prefix", () => {
		const doc: any = { sets: [{ name: "primitives", modes: ["light", "dark"], tokens: [tok(["ds-color", "primary"], { light: { literal: "#fff" }, dark: { literal: "#000" } })] }] };
		applyImportMappings(doc, { sets: [] } as any, { collectionMapping: { PRIMITIVES: "Primitive Tokens" }, modeMapping: { light: "Light", dark: "Dark" }, prefix: "ds-" });
		expect(doc.sets[0]).toMatchObject({ name: "Primitive Tokens", modes: ["Light", "Dark"] });
		expect(doc.sets[0].tokens[0]).toMatchObject({ path: ["color", "primary"], values: { Light: { literal: "#fff" }, Dark: { literal: "#000" } } });
	});

	it("compares string and structured durations as equal", () => {
		expect(canonicalizeTokenValueForComparison({ literal: "220ms" })).toEqual(canonicalizeTokenValueForComparison({ literal: { value: 220, unit: "ms" } }));
		expect(canonicalizeTokenValueForComparison({ literal: "0.22s" })).toEqual({ literal: 220 });
	});

	it("reads token files given by path", () => {
		const fs = require("fs");
		const os = require("os");
		const path = require("path");
		const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tok-")), "tokens.json");
		fs.writeFileSync(file, '{"a":{"$type":"color","$value":"#fff"}}');
		expect(collectInputFiles({ files: [file, { path: "inline.json", content: "{}" }] }, null)).toEqual([
			{ path: file, content: '{"a":{"$type":"color","$value":"#fff"}}' },
			{ path: "inline.json", content: "{}" },
		]);
		expect(() => collectInputFiles({ files: ["/nope/tokens.json"] }, null)).toThrow(/not found/);
	});
});

describe("design system extraction", () => {
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	const { extractProps } = require("../src/core/extraction/component-inventory");
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	const { generateStoryScaffold } = require("../src/core/extraction/scaffolder");

	it("reads a one-line Props type named in the signature", () => {
		const src = `type Props = { variant?: "primary" | "ghost"; size?: "md" | "lg"; disabled?: boolean; children: React.ReactNode };\nexport function Button({ variant = "primary", size = "md", disabled, children }: Props) { return null; }`;
		expect(extractProps(src, "Button").map((p: any) => [p.name, p.required])).toEqual([["variant", false], ["size", false], ["disabled", false], ["children", true]]);
	});

	it("keeps nested types inside one member", () => {
		const src = `interface CardProps {\n  onClick?: (e: { x: number; y: number }) => void;\n  title: string\n}\nexport const Card = ({ title }: CardProps) => null;`;
		expect(extractProps(src, "Card").map((p: any) => p.name)).toEqual(["onClick", "title"]);
	});

	it("writes variant stories from the default and type union, with children", () => {
		const story = generateStoryScaffold({
			name: "Button",
			framework: "react",
			props: [{ name: "variant", required: false, type: '"primary" | "ghost"', defaultValue: '"primary"' }, { name: "children", required: true, type: "React.ReactNode" }],
			observedProps: { variant: ["ghost"] },
		});
		expect(story).toContain("export const Default: Story = { args: { children: 'Button' } };");
		expect(story).toContain(`args: { variant: "primary", children: 'Button' }`);
		expect(story).toContain(`args: { variant: "ghost", children: 'Button' }`);
	});
});

describe("FigJam and Slides refusals", () => {
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	const { registerFigJamTools } = require("../src/core/figjam-tools");
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	const { registerSlidesTools } = require("../src/core/slides-tools");

	it("reports a wrong-file refusal as an error", async () => {
		const server = mockServer();
		const refuse = jest.fn().mockResolvedValue({ success: false, error: "CREATE_STICKY is only available in FigJam files" });
		registerFigJamTools(server as any, async () => ({ createSticky: refuse }));
		const res = await server.tools.figjam_create_sticky({ text: "x" });
		expect(res.isError).toBe(true);
		expect(JSON.parse(res.content[0].text).error).toMatch(/only available in FigJam/);
	});

	it("doesn't call a design file an empty presentation", async () => {
		const server = mockServer();
		registerSlidesTools(server as any, async () => ({ listSlides: jest.fn().mockResolvedValue({ success: false, error: "LIST_SLIDES is only available in Slides files" }) }));
		const res = await server.tools.figma_list_slides({});
		expect(res.isError).toBe(true);
	});
});

describe("parity tolerance", () => {
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	const { numericClose } = require("../src/core/diff/property-compare");
	it("treats a 1px font size difference as a mismatch", () => {
		expect(numericClose(15, 16)).toBe(false);
		expect(numericClose(15, 15.3)).toBe(true);
	});
});

describe("figma_get_component_for_development_deep geometry", () => {
	const at = (x: number, y: number) => [[1, 0, x], [0, 1, y]];
	function tree() {
		const root: any = { id: "1:1", name: "Kit", type: "FRAME", visible: true, width: 800, height: 600, absoluteTransform: at(100, 50), x: 100, y: 50, fills: [], effects: [] };
		const ring: any = { id: "1:2", name: "Ring", type: "ELLIPSE", visible: true, width: 100, height: 100, absoluteTransform: at(130, 113), rotation: 0,
			arcData: { startingAngle: -Math.PI / 2, endingAngle: -Math.PI / 2 + 2 * Math.PI * 0.44, innerRadius: 0.9 },
			strokes: [{ type: "SOLID", color: { r: 0, g: 0, b: 0 } }], strokeAlign: "INSIDE", dashPattern: [1, 2.2], parent: root };
		const vec: any = { id: "1:4", name: "Vector", type: "VECTOR", visible: true, width: 20, height: 20, absoluteTransform: at(122, 72) };
		const icon: any = { id: "1:3", name: "Pin", type: "FRAME", visible: true, width: 24, height: 24, absoluteTransform: at(120, 70), children: [vec], parent: root,
			exportAsync: jest.fn(async () => '<svg width="24" height="24"><path d="M0 0h24"/></svg>') };
		vec.parent = icon;
		root.children = [ring, icon];
		return { root, icon };
	}
	async function run(exportSvg?: boolean) {
		const { root, icon } = tree();
		const posted: any[] = [];
		const figma = { mixed: Symbol("mixed"), getNodeByIdAsync: async () => root, variables: { getLocalVariablesAsync: async () => [], getLocalVariableCollectionsAsync: async () => [] }, ui: { postMessage: (m: any) => posted.push(m) } };
		await pluginHandler("DEEP_GET_COMPONENT")(figma, { type: "DEEP_GET_COMPONENT", requestId: "r", nodeId: "1:1", depth: 10, exportSvg });
		return { data: posted[0].data, icon };
	}

	it("returns positions, arcs and dashes", async () => {
		const { data } = await run();
		const ring = data.children[0];
		expect(data.x).toBeUndefined(); // the root has no parent offset
		expect([ring.x, ring.y]).toEqual([30, 63]);
		expect(ring.arcData).toMatchObject({ innerRadius: 0.9, startDeg: 0, sweepDeg: 158.4 });
		expect(ring.dashPattern).toEqual([1, 2.2]);
		expect(ring.strokeAlign).toBe("INSIDE");
	});

	it("exports vector-only frames as SVG instead of listing their vectors", async () => {
		const { data } = await run();
		const icon = data.children[1];
		expect(icon.svg).toMatch(/^<svg/);
		expect(icon.children).toBeUndefined();
		expect([icon.x, icon.y]).toEqual([20, 20]);
		expect(data._svgExported).toBe(1);
	});

	it("skips SVG export when asked", async () => {
		const { data, icon } = await run(false);
		expect(data.children[1].svg).toBeUndefined();
		expect(data.children[1].children[0]).toMatchObject({ type: "VECTOR", x: 2, y: 2 });
		expect(icon.exportAsync).not.toHaveBeenCalled();
	});
});

// ---------------------------------------------------------------------------
// Design-to-code round (weather app): assets, glyph icons, web hints, compact output
// ---------------------------------------------------------------------------
import { collectWebHints, compactDeepTree, writeDeepAssets } from "../src/core/deep-export";
import { registerDeepComponentTools } from "../src/core/deep-component-tools";

describe("deep extraction post-processing", () => {
	it("drops nulls, empty objects and defaults but keeps meaningful values", () => {
		const out = compactDeepTree({
			id: "1:1", minWidth: null, opacity: 1, visible: true, children: [],
			fills: [{ type: "SOLID", visible: true, blendMode: "NORMAL", opacity: 1, boundVariables: {}, color: { r: 6.123e-17, g: 0.123456789, b: 1 } },
				{ type: "SOLID", visible: false, opacity: 0, color: { r: -0.00001, g: 0, b: 0 } }],
		});
		expect(out).toEqual({
			id: "1:1", children: [],
			fills: [{ type: "SOLID", color: { r: 0, g: 0.1235, b: 1 } }, { type: "SOLID", visible: false, opacity: 0, color: { r: 0, g: 0, b: 0 } }],
		});
	});

	it("flags blend modes next to background blur, clipped blurs and glyph icons", () => {
		const hints = collectWebHints({
			id: "1:1", name: "Sheet", width: 390, height: 300, clipsContent: true,
			effects: [{ type: "BACKGROUND_BLUR", radius: 50 }],
			children: [
				{ id: "1:2", name: "Separator", strokes: [{ type: "SOLID", blendMode: "OVERLAY" }] },
				{ id: "1:3", name: "Glow", x: 48, y: -33, width: 286, height: 32, effects: [{ type: "LAYER_BLUR", radius: 60 }] },
				{ id: "1:4", name: "Map", glyphIcon: true },
			],
		});
		expect(hints.map((h) => h.kind).sort()).toEqual(["blend-in-backdrop", "blur-radius", "clipped-blur", "glyph"]);
		expect(hints.find((h) => h.kind === "clipped-blur")!.nodes[0]).toMatch(/1:3 \(Glow\) in 1:1 \(Sheet\)/);
	});

	it("writes image fills and SVGs as files and points the tree at them", () => {
		const dir = require("fs").mkdtempSync(require("path").join(require("os").tmpdir(), "deep-assets-"));
		const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString("base64");
		const tree: any = {
			id: "1:1", name: "Home", _images: { abc: png },
			children: [
				{ id: "1:2", name: "Photo", fills: [{ type: "IMAGE", imageHash: "abc" }] },
				{ id: "1:3", name: "Map / pin", svg: "<svg/>" },
			],
		};
		const res = writeDeepAssets(tree, dir);
		expect(tree._images).toBeUndefined();
		expect(tree.children[0].fills[0].file).toBe("images/abc.png");
		expect(tree.children[1]).toMatchObject({ svgFile: "svg/map-pin-1_3.svg" });
		expect(tree.children[1].svg).toBeUndefined();
		expect(require("fs").readFileSync(require("path").join(dir, "svg/map-pin-1_3.svg"), "utf8")).toBe("<svg/>");
		expect(res.images).toEqual([{ hash: "abc", file: "images/abc.png", bytes: 7 }]);
	});
});

describe("deep extraction plugin: glyphs, svg offset, image bytes", () => {
	const at = (x: number, y: number) => [[1, 0, x], [0, 1, y]];
	async function run(msg: Record<string, unknown>) {
		const glyph: any = { id: "2:2", name: "Symbol", type: "TEXT", visible: true, characters: "\u{1003AB}", width: 44, height: 44, absoluteTransform: at(10, 10),
			absoluteBoundingBox: { x: 10, y: 10, width: 44, height: 44 }, absoluteRenderBounds: { x: 18, y: 14, width: 26, height: 30 },
			exportAsync: jest.fn(async () => "<svg/>") };
		const photo: any = { id: "2:3", name: "Photo", type: "RECTANGLE", visible: true, width: 10, height: 10, absoluteTransform: at(0, 0),
			fills: [{ type: "IMAGE", imageHash: "h1", visible: true }] };
		const root: any = { id: "2:1", name: "Screen", type: "FRAME", visible: true, width: 390, height: 844, absoluteTransform: at(0, 0), children: [glyph, photo] };
		glyph.parent = root; photo.parent = root;
		const posted: any[] = [];
		const figma = {
			mixed: Symbol("mixed"), getNodeByIdAsync: async () => root,
			getImageByHash: () => ({ getBytesAsync: async () => new Uint8Array([0x89, 0x50]) }), base64Encode: () => "iVA=",
			variables: { getLocalVariablesAsync: async () => [], getLocalVariableCollectionsAsync: async () => [] },
			ui: { postMessage: (m: any) => posted.push(m) },
		};
		await pluginHandler("DEEP_GET_COMPONENT")(figma, { type: "DEEP_GET_COMPONENT", requestId: "r", nodeId: "2:1", depth: 10, ...msg });
		return posted[0].data;
	}

	it("exports icon-font glyphs as SVG with their offset from the box", async () => {
		const data = await run({});
		expect(data.children[0]).toMatchObject({ svg: "<svg/>", glyphIcon: true, svgOffset: { x: 8, y: 4 } });
		expect(data._images).toBeUndefined();
	});

	it("returns image bytes by hash when asked", async () => {
		const data = await run({ exportImages: true });
		expect(data._images).toEqual({ h1: "iVA=" });
	});
});

describe("deep extraction plugin: repeated icons and failed exports", () => {
	const at = (x: number, y: number) => [[1, 0, x], [0, 1, y]];
	const vector = (id: string, colour = { r: 0, g: 0, b: 0 }) => ({ id, name: "Vector", type: "VECTOR", visible: true, width: 12, height: 12, absoluteTransform: at(0, 0), strokes: [{ type: "SOLID", color: colour, visible: true }], strokeWeight: 1 });
	function icon(id: string, mainId: string, exportAsync: jest.Mock, colour?: any) {
		const v: any = vector(id + ";v", colour);
		const n: any = { id, name: "mail", type: "INSTANCE", visible: true, width: 12, height: 12, absoluteTransform: at(0, 0), children: [v], exportAsync,
			getMainComponentAsync: async () => ({ id: mainId, name: "mail" }) };
		v.parent = n;
		return n;
	}
	async function run(children: any[]) {
		const root: any = { id: "3:1", name: "List", type: "FRAME", visible: true, width: 300, height: 300, absoluteTransform: at(0, 0), children };
		for (const c of children) c.parent = root;
		const posted: any[] = [];
		const figma = {
			mixed: Symbol("mixed"), getNodeByIdAsync: async () => root,
			variables: { getLocalVariablesAsync: async () => [], getLocalVariableCollectionsAsync: async () => [] },
			ui: { postMessage: (m: any) => posted.push(m) },
		};
		await pluginHandler("DEEP_GET_COMPONENT")(figma, { type: "DEEP_GET_COMPONENT", requestId: "r", nodeId: "3:1", depth: 10 });
		return posted[0].data;
	}

	it("exports one SVG per component, size and colours and points the copies at it", async () => {
		const exp = jest.fn(async () => "<svg/>");
		const red = { r: 1, g: 0, b: 0 };
		const data = await run([icon("3:2", "c1", exp), icon("3:3", "c1", exp), icon("3:4", "c1", exp, red), icon("3:5", "c2", exp)]);
		expect(exp).toHaveBeenCalledTimes(3);
		expect(data.children[1]).toMatchObject({ svgRef: "3:2" });
		expect(data.children[1].svg).toBeUndefined();
		expect(data.children[2].svg).toBe("<svg/>"); // other colour, own export
		expect(data._svgDeduped).toBe(1);
	});

	it("builds plain stroked icons from vector geometry without asking Figma to export", async () => {
		const exp = jest.fn(async () => "<svg/>");
		const n: any = icon("3:2", "c1", exp);
		Object.assign(n.children[0], {
			vectorPaths: [{ windingRule: "NONE", data: "M 0 0 L 0 3.0000001192092896 L 2 4" }],
			relativeTransform: [[1, 0, 6], [0, 1, 3]], strokeAlign: "CENTER", strokeCap: "ROUND", strokeJoin: "ROUND", fills: [],
		});
		const data = await run([n]);
		expect(exp).not.toHaveBeenCalled();
		expect(data.children[0].svg).toContain('<path d="M 0 0 L 0 3 L 2 4" fill="none" stroke="#000000" stroke-width="1" stroke-linecap="round" stroke-linejoin="round" transform="matrix(1 0 0 1 6 3)"/>');
		expect(data.children[0].svg).toContain('viewBox="0 0 12 12"');
		expect(data.children[0].svgOffset).toBeUndefined();
		expect(data._svgFromGeometry).toBe(1);
	});

	it("positions vectors inside a group in the group's parent space", async () => {
		const exp = jest.fn(async () => "<svg/>");
		const n: any = icon("3:2", "c1", exp);
		const v = Object.assign(n.children[0], { vectorPaths: [{ windingRule: "NONE", data: "M 0 0 L 1 1" }], relativeTransform: [[1, 0, 4], [0, 1, 5]], strokeAlign: "CENTER", fills: [] });
		const group: any = { id: "3:2;g", name: "g", type: "GROUP", visible: true, width: 8, height: 8, relativeTransform: [[1, 0, 2], [0, 1, 2]], children: [v], fills: [], strokes: [] };
		n.children = [group];
		const data = await run([n]);
		expect(exp).not.toHaveBeenCalled();
		expect(data.children[0].svg).toContain('transform="matrix(1 0 0 1 4 5)"');
	});

	it("leaves gradients and outside strokes to Figma's exporter", async () => {
		const exp = jest.fn(async () => "<svg/>");
		const n: any = icon("3:2", "c1", exp);
		Object.assign(n.children[0], { vectorPaths: [{ windingRule: "NONZERO", data: "M 0 0 L 1 1 Z" }], relativeTransform: [[1, 0, 0], [0, 1, 0]], strokeAlign: "OUTSIDE", fills: [] });
		const data = await run([n]);
		expect(exp).toHaveBeenCalledTimes(1);
		expect(data._svgFromGeometry).toBeUndefined();
	});

	it("stops after a network failure and marks the remaining icons without walking their vectors", async () => {
		const fail = jest.fn(async () => { throw new Error("Unable to establish connection to Figma after 10 seconds"); });
		const data = await run([icon("3:2", "c1", fail), icon("3:3", "c2", fail), icon("3:4", "c3", fail)]);
		expect(fail).toHaveBeenCalledTimes(1);
		expect(data._svgAborted).toBe("network");
		expect(data.children[1]).toMatchObject({ svgMissing: true, childCount: 1 });
		expect(data.children[1].children).toBeUndefined();
		expect(data.children[0]).toMatchObject({ svgMissing: true });
		expect(data.children[0].children).toBeUndefined();
		expect(data._svgSkipped).toBe(3);
	});
});

describe("figma_get_component_for_development_deep options", () => {
	const tree = () => ({ id: "1:1", name: "Screen", type: "FRAME", visible: true, minWidth: null, _images: { h: "iVA=" },
		children: [{ id: "1:2", name: "Photo", type: "RECTANGLE", fills: [{ type: "IMAGE", imageHash: "h", visible: true, blendMode: "NORMAL" }] }] });

	it("saves assets when assetsDir is given and compacts the tree", async () => {
		const server = mockServer();
		const connector = { deepGetComponent: jest.fn(async () => ({ success: true, data: tree() })) };
		registerDeepComponentTools(server as any, async () => connector);
		const dir = require("fs").mkdtempSync(require("path").join(require("os").tmpdir(), "deep-tool-"));
		const res = await server.tools["figma_get_component_for_development_deep"]({ nodeId: "1:1", assetsDir: dir });
		const body = JSON.parse(res.content[0].text);
		expect(connector.deepGetComponent).toHaveBeenCalledWith("1:1", 10, { exportSvg: true, exportImages: true });
		expect(body.component.children[0].fills[0]).toEqual({ type: "IMAGE", imageHash: "h", file: "images/h.png" });
		expect(body.component.minWidth).toBeUndefined();
		expect(body.metadata.assets).toMatchObject({ images: 1, svgs: 0 });
	});

	it("refuses assetsDir in Cloud Mode", async () => {
		const server = mockServer();
		registerDeepComponentTools(server as any, async () => ({ deepGetComponent: jest.fn() }), { isRemoteMode: true });
		const res = await server.tools["figma_get_component_for_development_deep"]({ nodeId: "1:1", assetsDir: "/tmp/x" });
		expect(res.isError).toBe(true);
		expect(res.content[0].text).toMatch(/Local Mode option/);
	});
});
