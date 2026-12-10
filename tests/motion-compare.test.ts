import { animationsToCss, easingCss, presetLabel, springToLinear, type AnimNode } from "../src/core/motion-css";
import { decodeGif, frameAt } from "../src/core/gif";
import { compareMotionSpecs } from "../src/core/compare-render";

const GIF = "R0lGODlhBAACAIEAAP8AAAAA/wAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQECgAAACwAAAAABAACAAAICQABAAgQQCDBgAAh+QQFFAABACwAAAAAAgACAIEAAP8AAAAAAAAAAAAIBgABCAQQEAA7";

describe("gif decoder", () => {
	it("composes frames and keeps their timing", () => {
		const frames = decodeGif(Buffer.from(GIF, "base64"));
		expect(frames.map((f) => [f.time, f.delay])).toEqual([[0, 0.1], [0.1, 0.2]]);
		const px = (i: number, k: number) => Array.from(frames[i].image.data.slice(k * 4, k * 4 + 3));
		expect(px(0, 0)).toEqual([255, 0, 0]);
		expect(px(0, 2)).toEqual([0, 0, 255]);
		expect(px(1, 0)).toEqual([0, 0, 255]); // second frame only repaints the changed corner
		expect(frameAt(frames, 0.15)).toBe(frames[1]);
	});
});

describe("Figma Motion → CSS", () => {
	const node = (o: Partial<AnimNode>): AnimNode => ({ id: "1:1", name: "Glass panel", type: "FRAME", width: 358, height: 300, animationStyles: [], keyframeTracks: [], timelines: [{ duration: 2 }], ...o });

	it("turns presets into independent property animations with delays and easing", () => {
		const out = animationsToCss([node({ animationStyles: [
			{ kind: "preset", name: "motion.preset_name.position", duration: 0.6, timelineOffset: 0.2, props: { type: "slide_in", direction: "bottom", distance: 48, easing: { type: "CUSTOM_CUBIC_BEZIER", css: "cubic-bezier(0.2, 0.8, 0.2, 1)" } } },
			{ kind: "preset", name: "motion.preset_name.opacity", duration: 0.5, props: { type: "fadeIn" } },
		] })]);
		expect(out.css).toContain("0% { translate: 0px 48px; }");
		expect(out.css).toContain("anim-glass-panel-position-0 0.6s cubic-bezier(0.2, 0.8, 0.2, 1) 0.2s both");
		expect(out.css).toContain("0% { opacity: 0; }");
		expect(out.specs[0].anims.map((a) => [a.prop, a.delay, a.duration])).toEqual([["translate", 0.2, 0.6], ["opacity", 0, 0.5]]);
	});

	it("puts Figma's into-keyframe easing on the CSS keyframe that starts the segment", () => {
		const out = animationsToCss([node({ name: "Play", keyframeTracks: [{ target: { property: "SCALE_XY" }, keyframes: [
			{ time: 0.6, value: { x: 1, y: 1 } }, { time: 1, value: { x: 1.08, y: 1.08 }, easing: { css: "cubic-bezier(0, 0, 0.58, 1)" } },
		] }] })]);
		expect(out.css).toContain("0% { scale: 1 1; animation-timing-function: cubic-bezier(0, 0, 0.58, 1); }");
		expect(out.css).toContain("anim-play-scale 0.4s linear 0.6s both");
	});

	it("samples springs into linear() and reads preset names", () => {
		expect(springToLinear(0.7)).toMatch(/^linear\(0, .* 1\)$/);
		expect(easingCss({ type: "BOUNCY", bounce: 0.694 })).toMatch(/^linear\(/);
		expect(presetLabel("motion.preset_name.text_stagger")).toBe("Text stagger");
	});
});

describe("animation definitions vs the page", () => {
	const specs = [{ nodeId: "1:1", name: "Glass panel", anims: [
		{ prop: "translate", delay: 0, duration: 0.6, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)", from: "0px 48px", to: "0px 0px", keyframes: 2 },
		{ prop: "opacity", delay: 0, duration: 0.5, easing: "cubic-bezier(0, 0, 0.58, 1)", from: "0", to: "1", keyframes: 2 },
	] }];
	const layers = [{ id: "1:1", name: "Glass panel", x: 16, y: 400, w: 358, h: 300 }];
	const page = (o: any = {}) => ({ name: "a", selector: "section.glass", x: 16, y: 400, w: 358, h: 300, delay: 0, duration: 0.6, iterations: 1, easing: "linear",
		props: { translate: { from: "0px 48px", to: "0px", easings: ["cubic-bezier(0.2, 0.8, 0.2, 1)"] } }, ...o });

	it("accepts a matching definition (with shortened values)", () => {
		const res = compareMotionSpecs(specs, layers, [page(), page({ duration: 0.5, props: { opacity: { from: "0", to: "1", easings: ["cubic-bezier(0, 0, 0.58, 1)"] } } })]);
		expect(res.issues.size).toBe(0);
		expect(res.extra).toEqual([]);
	});

	it("names wrong duration, delay, easing and values", () => {
		const res = compareMotionSpecs(specs, layers, [page({ duration: 1.2, delay: 0.3, props: { translate: { from: "0px -48px", to: "0px", easings: ["linear"] } } })]);
		expect(res.issues.get("Glass panel")).toEqual([
			"animation-delay on `section.glass` (translate): 0.3s → 0s.",
			"animation-duration on `section.glass` (translate): 1.2s → 0.6s.",
			"translate values on `section.glass`: 0px -48px → 0px; Figma 0px 48px → 0px 0px.",
			"easing on `section.glass` (translate): linear → cubic-bezier(0.2, 0.8, 0.2, 1).",
			"«Glass panel»: Figma animates opacity (0 → 1) — `section.glass` does not.",
		]);
	});

	it("reports missing and extra animations", () => {
		const res = compareMotionSpecs(specs, layers, [page({ selector: "div.badge", x: 300, y: 100, w: 40, h: 20 })]);
		expect(res.issues.get("Glass panel")![0]).toMatch(/^Missing animation: Figma animates «Glass panel»/);
		expect(res.extra[0]).toMatch(/^Extra animation «a» on `div.badge`/);
	});
});
