/**
 * Deep Component Extraction MCP Tool
 *
 * Provides unlimited-depth component tree extraction via the Desktop Bridge
 * Plugin API. Returns full visual properties, resolved design token names,
 * instance references (mainComponent), prototype reactions, and annotations
 * at every level of the tree.
 *
 * This complements figma_get_component_for_development (REST API, depth 4)
 * with deeper, richer data when the Desktop Bridge plugin is connected.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve as resolvePath } from "node:path";
import { createChildLogger } from "./logger.js";
import { collectWebHints, compactDeepTree, countImageFills, writeDeepAssets } from "./deep-export.js";
import { deepTreeToSpec, SPEC_LEGEND } from "./deep-spec.js";

const logger = createChildLogger({ component: "deep-component-tools" });

function svgNote(data: any, limitSuffix: string): string | null {
	if (data._svgAborted === "network") {
		return `SVG export stopped after Figma could not reach its servers (library icons need the network)${data._svgSkipped ? `; ${data._svgSkipped} vector node(s) have no svg` : ""} — retry when online, or pass exportSvg: false.`;
	}
	if (data._svgAborted === "time") {
		return `SVG export hit its 15 s budget; ${data._svgSkipped || 0} icon(s) have no svg — in the spec they are marked svg?#id: fetch each with nodeId = that id (or JSON: nodes with svgMissing).`;
	}
	return data._svgSkipped ? `${data._svgSkipped} more vector nodes were not exported ${limitSuffix}` : null;
}

export function registerDeepComponentTools(
	server: McpServer,
	getDesktopConnector: () => Promise<any>,
	options: { isRemoteMode?: boolean } = {},
): void {
	server.registerTool(
		"figma_get_component_for_development_deep",
		{
			description:
				"Get a deeply nested component tree with full visual properties, resolved design token names, instance references, prototype interactions, and annotations at every level. Uses the Desktop Bridge Plugin API for unlimited depth traversal — essential for complex components like data tables, nested menus, date pickers, and compound form fields where the standard depth-4 REST API tool misses deeper structure. Returns boundVariables resolved to actual token names (not just IDs), mainComponent references for INSTANCE nodes, and reactions for interaction states. Geometry for layout: every node below the root has x/y relative to its parent (use them for layers outside auto layout), plus rotation, arcData for ring/pie ellipses (with startDeg/sweepDeg for CSS conic-gradient), dashPattern, strokeAlign and constraints. Icons and other pure vector art (including icon-font glyphs such as SF Symbols, flagged glyphIcon) come back as ready SVG markup in `svg` (their VECTOR children are not listed, as they carry no path data); `svgOffset` is where the SVG's top-left sits relative to the node box when they differ (effects, paths smaller than the box). Pass exportSvg: false to skip that. Pass assetsDir to save every image fill (original bytes, deduplicated by hash — works for layers clipped out of view, apply the paint's imageTransform/scaleMode yourself) and every SVG as files; the tree then references them as `file` / `svgFile`. `webHints` lists constructs that need care in CSS (blend modes next to background blur, clipped blurred layers, glyph icons, blur radius mapping). Output is compacted by default (nulls, empty objects and Figma defaults removed). Pass css: true to also get Figma's generated CSS for the node and up to 40 layers. Pass format: 'spec' for a dense one-line-per-layer text spec (sizes, flex layout, tokens, type, content) — about 10x smaller than the JSON and smaller than a screenshot; prefer it for writing code and for briefing subagents. It comes with `tokens` (each colour token's value, so no colour sampling is needed); repeated icons share one SVG; icons not exported in the call are marked svg?#id so each can be fetched alone (ids: true puts the id on every line). Requires Desktop Bridge plugin. For simpler components (depth ≤ 4), use figma_get_component_for_development instead.",
			inputSchema: z.object({
				nodeId: z
					.string()
					.describe("Component node ID to extract (e.g., '695:313')"),
				depth: z
					.preprocess(
						(v) => (typeof v === "string" ? Number(v) : v),
						z.number().optional().default(10),
					)
					.describe(
						"Maximum tree depth to traverse (default: 10). Pass 0 (or a negative value) for UNLIMITED depth — traverses the entire subtree. Unlimited/large results can be big; target a specific child node if the payload is unwieldy.",
					),
				css: z
					.boolean()
					.optional()
					.describe("Also return Figma's generated CSS (as Dev Mode shows it) for the node and up to 40 of its layers."),
				exportSvg: z.preprocess(
					(v) => (v === "false" ? false : v === "true" ? true : v),
					z.boolean().optional().default(true),
				).describe("Export icons and other pure vector art (vectors, or frames/groups/instances made only of vectors, up to 512px) as SVG markup in `svg` (default: true). Up to 200 per call."),
				assetsDir: z
					.string()
					.optional()
					.describe("Local Mode only: directory to write assets into (created if missing). Image fills go to images/<hash>.<ext>, SVGs to svg/<name>-<id>.svg; the tree then points at them via `file` and `svgFile` (relative to this directory)."),
				format: z
					.enum(["json", "spec"])
					.optional()
					.describe('"json" (default): the full tree. "spec": one line per layer, about 10x smaller — enough to write the code; pass to subagents instead of screenshots. Colour tokens come with their values in `tokens`.'),
				ids: z.preprocess(
					(v) => (v === "false" ? false : v === "true" ? true : v),
					z.boolean().optional().default(false),
				).describe('format "spec" only: prefix every line with the layer id (#id), to target children in later calls (e.g. one icon at a time). Icons that were not exported always carry their id as svg?#id.'),
				fileKey: z
					.string()
					.optional()
					.describe("Read from this connected file instead of the active one (see figma_list_open_files). Use it when several files are open, e.g. from parallel sessions."),
				outFile: z
					.string()
					.optional()
					.describe('Local Mode only: write the result to this file (absolute path, folders created) and return a short summary instead of the body. With format "spec" the file is plain text (legend, the spec, tokens, icon markup) that an agent or developer without Figma access can read — put it in the repo or worktree next to the task.'),
				compact: z.preprocess(
					(v) => (v === "false" ? false : v === "true" ? true : v),
					z.boolean().optional().default(true),
				).describe("Drop nulls, empty objects and Figma defaults (visible: true, blendMode: NORMAL, opacity: 1) and round float noise (default: true)."),
			}),
		},
		async ({ nodeId, depth = 10, css = false, exportSvg = true, assetsDir, compact = true, format = "json", ids = false, fileKey, outFile }) => {
			try {
				// depth <= 0 => unlimited (no clamp); positive values pass through as-is.
				const unlimited = depth <= 0;
				const effectiveDepth = unlimited ? 0 : Math.max(depth, 1);
				const depthLabel: number | string = unlimited
					? "unlimited"
					: effectiveDepth;
				logger.info({ nodeId, depth: depthLabel }, "Deep component extraction");

				if (outFile && options.isRemoteMode) {
					throw new Error("outFile writes a file and is a Local Mode option — Cloud Mode has no filesystem.");
				}
				if (assetsDir && options.isRemoteMode) {
					throw new Error("assetsDir writes files and is a Local Mode option — Cloud Mode has no filesystem. Omit it; SVG stays inline in `svg`.");
				}
				const connector = await getDesktopConnector();
				const result = await connector.deepGetComponent(nodeId, effectiveDepth, { exportSvg, exportImages: !!assetsDir, fileKey });

				if (!result || result.success === false) {
					throw new Error(result?.error || "Failed to extract component");
				}

				let data = result.data || result;
				const imageFills = countImageFills(data);
				const imagesSkipped = data._imagesSkipped || 0;
				const assets = assetsDir ? writeDeepAssets(data, assetsDir) : null;
				const webHints = collectWebHints(data);
				if (compact || format === "spec") data = compactDeepTree(data);

				if (format === "spec") {
					const { spec, svgs, tokens } = deepTreeToSpec(data, { ids });
					const notes = [
						assets ? `Assets saved to ${assets.dir} (svg:/image: paths are relative to it).` : null,
						!assets && imageFills ? `${imageFills} image fill(s) — pass assetsDir to save them as files.` : null,
						imagesSkipped ? `${imagesSkipped} image(s) were too large to transfer — target a child node.` : null,
						svgNote(data, "(200 per call)."),
						data._svgDeduped ? `${data._svgDeduped} repeated icon(s) share the markup of the first identical one.` : null,
					].filter(Boolean);
					if (outFile) {
						const text = specFileText({ nodeId, spec, tokens, svgs, webHints, notes });
						const written = writeOutFile(outFile, text);
						return {
							content: [{
								type: "text" as const,
								text: JSON.stringify({
									nodeId,
									outFile: written,
									layers: spec.split("\n").length,
									sizeKB: Math.round(Buffer.byteLength(text) / 1024),
									...(notes.length ? { notes } : {}),
									next: "Read the file (or hand its path to whoever writes the code); it holds the legend, the spec, token values and icon markup.",
								}),
							}],
						};
					}
					return {
						content: [{
							type: "text" as const,
							text: JSON.stringify({
								nodeId,
								legend: SPEC_LEGEND,
								spec,
								...(Object.keys(tokens).length ? { tokens } : {}),
								...(Object.keys(svgs).length ? { svgs } : {}),
								...(webHints.length ? { webHints } : {}),
								...(notes.length ? { notes } : {}),
							}),
						}],
					};
				}

				// Measure response size and warn if large
				const responseJson = JSON.stringify(data);
				const sizeKB = Math.round(responseJson.length / 1024);

				let cssByNode: Record<string, unknown> | undefined;
				if (css) {
					const r = await connector.executeCodeViaUI(
						`const root = await figma.getNodeByIdAsync(${JSON.stringify(nodeId)});
if (!root) return { error: "not found" };
const out = {}; const queue = [root];
while (queue.length && Object.keys(out).length < 40) {
  const n = queue.shift();
  if (typeof n.getCSSAsync === "function") { try { out[n.id] = { name: n.name, css: await n.getCSSAsync() }; } catch (e) {} }
  if ("children" in n) queue.push(...n.children);
}
return out;`,
						30000,
						fileKey,
					);
					const v = r && typeof r === "object" && "result" in r ? r.result : r;
					if (v && typeof v === "object" && !v.error) cssByNode = v;
				}

				const response: any = {
					nodeId,
					component: data,
					...(webHints.length ? { webHints } : {}),
					...(cssByNode ? { css: cssByNode } : {}),
					metadata: {
						purpose: "deep_component_development",
						treeDepth: depthLabel,
						responseSizeKB: sizeKB,
						variablesResolved: data._variableMapSize || 0,
						svgExported: data._svgExported || 0,
						imageFills,
						...(assets ? { assets: { dir: assets.dir, images: assets.images.length, svgs: assets.svgs.length, imagesSkipped } } : {}),
						note: [
							`Deep component tree extracted via Plugin API (depth ${depthLabel}).`,
							"boundVariables are resolved to token names, collections, and codeSyntax.",
							"INSTANCE nodes include mainComponent references (key, name, component set).",
							assets ? `Assets saved to ${assets.dir} (paths in the tree are relative to it).` : "x/y are relative to the parent; vector art is in `svg`.",
							!assets && imageFills ? `${imageFills} image fill(s) found — pass assetsDir to save them as files.` : null,
							imagesSkipped ? `${imagesSkipped} image(s) were too large to transfer in one call — target a child node.` : null,
							svgNote(data, "(200 per call) — target a child node for them."),
							"Use this data to generate production-quality, token-aware, accessible code.",
							sizeKB > 200
								? "Response is large — consider targeting a specific child node for deeper analysis."
								: null,
						]
							.filter(Boolean)
							.join(" "),
					},
				};

				if (outFile) {
					const written = writeOutFile(outFile, JSON.stringify(response, null, 1));
					return {
						content: [{
							type: "text" as const,
							text: JSON.stringify({ nodeId, outFile: written, sizeKB, note: response.metadata.note }),
						}],
					};
				}
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify(response),
						},
					],
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				logger.error({ error }, "Deep component extraction failed");

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: "deep_component_failed",
								message: `Cannot extract deep component. ${message}`,
								hint: "This tool requires the Desktop Bridge plugin to be running in Figma. For REST API fallback (depth 4), use figma_get_component_for_development.",
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// -----------------------------------------------------------------------
	// Tool: figma_analyze_component_set
	// -----------------------------------------------------------------------
	server.registerTool(
		"figma_analyze_component_set",
		{
			description:
				"Analyze a Figma COMPONENT_SET to extract variant state machine and cross-variant diffs for code generation. Returns: (1) variant axes (size, state) with all values, (2) CSS pseudo-class mappings for interaction states (hover→:hover, focus→:focus-visible, disabled→:disabled, error→[aria-invalid]), (3) visual diff from default state per variant (only changed properties — fill/stroke as token or hex, gradient, image and paint opacity, stroke weight, text color, opacity, effects, corner radius, size, child layers, visibility, the variant's own fill/stroke/opacity/radius (`variantFill`, `variantStroke`, `variantOpacity`, `variantRadius`), auto-layout (`layout`) and swapped spacing/size tokens (`tokens`), plus `layers`: changes to nested layers keyed by layer path such as 'Icons/Radio › Icon' — instance swaps, size, free position, rotation, vector shape, label text and typography), (4) component property definitions mapped to code props (BOOLEAN→boolean, TEXT→string, INSTANCE_SWAP→slot/ReactNode), and (5) slots — Figma SLOT properties (name, preferredValues = the components a slot accepts, and limitViolations) to implement as named slots / children props (React {children} or named ReactNode; Web Components <slot name>). Use this on the parent COMPONENT_SET node, not individual variants. Requires Desktop Bridge plugin.",
			inputSchema: z.object({
				nodeId: z
					.string()
					.describe(
						"COMPONENT_SET node ID (the parent of all variants, e.g., '214:274')",
					),
			}),
		},
		async ({ nodeId }) => {
			try {
				logger.info({ nodeId }, "Analyzing component set");

				const connector = await getDesktopConnector();
				const result = await connector.analyzeComponentSet(nodeId);

				if (!result || result.success === false) {
					throw new Error(result?.error || "Failed to analyze component set");
				}

				const data = result.data || result;

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								nodeId,
								analysis: data,
								metadata: {
									purpose: "variant_state_machine",
									note: "Use cssMapping to implement interaction states as CSS pseudo-classes/attributes. diffFromDefault shows only what changes per variant — apply as style overrides. componentProps maps to your component's TypeScript interface.",
								},
							}),
						},
					],
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				logger.error({ error }, "Component set analysis failed");

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: "analyze_component_set_failed",
								message: `Cannot analyze component set. ${message}`,
								hint: "This tool requires the Desktop Bridge plugin and a COMPONENT_SET node ID (not an individual variant). Use figma_search_components to find component sets.",
							}),
						},
					],
					isError: true,
				};
			}
		},
	);
}

/** Plain-text spec file: readable without Figma or JSON tooling. */
export function specFileText(p: {
	nodeId: string;
	spec: string;
	tokens: Record<string, unknown>;
	svgs: Record<string, string>;
	webHints: unknown[];
	notes: unknown[];
}): string {
	const parts = [
		`# Figma spec · node ${p.nodeId}`,
		"",
		"## How to read",
		SPEC_LEGEND,
		"",
		"## Layers",
		p.spec,
	];
	const tokens = Object.entries(p.tokens);
	if (tokens.length) parts.push("", "## Token values", ...tokens.map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`));
	const svgs = Object.entries(p.svgs);
	if (svgs.length) parts.push("", "## Icons (svg#id)", ...svgs.map(([k, v]) => `${k}: ${v}`));
	if (p.webHints.length) parts.push("", "## Web hints", ...p.webHints.map((h) => `- ${typeof h === "string" ? h : JSON.stringify(h)}`));
	if (p.notes.length) parts.push("", "## Notes", ...p.notes.map((n) => `- ${n}`));
	return parts.join("\n") + "\n";
}

function writeOutFile(path: string, text: string): string {
	if (!isAbsolute(path)) throw new Error(`outFile must be an absolute path, got "${path}".`);
	const full = resolvePath(path);
	mkdirSync(dirname(full), { recursive: true });
	writeFileSync(full, text);
	return full;
}
