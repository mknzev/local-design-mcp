/**
 * Figma Motion → CSS.
 *
 * Turns the output of figma_get_animations (presets and manual keyframe tracks)
 * into CSS @keyframes and animation declarations an agent can paste. The things
 * that are easy to get wrong by hand are handled here:
 * - translate / scale / rotate become independent CSS properties, so several
 *   animations on one layer do not overwrite each other's `transform`;
 * - Figma puts a keyframe's easing on the segment *into* it, CSS on the segment
 *   *after* it — easings are shifted one keyframe back;
 * - preset delay + timeline offset become animation-delay, and fill-mode both
 *   keeps the first/last value before and after;
 * - spring easings (GENTLE, QUICK, BOUNCY, SLOW, custom springs) have no CSS
 *   keyword and are sampled into a CSS linear() curve.
 */

export interface AnimEasing { type?: string; bezier?: { x1: number; y1: number; x2: number; y2: number }; css?: string; bounce?: number }
export interface AnimTrack { target: { property?: string; paint?: { collection: string; index: number }; effect?: unknown }; baseValue?: unknown; keyframes: Array<{ time: number; value: any; easing?: AnimEasing }> }
export interface AnimStyle { kind: string; name: string; duration?: number; timelineOffset?: number; props?: Record<string, any>; entries?: AnimStyle[] }
export interface AnimNode { id: string; name: string; type: string; width?: number; height?: number; animationStyles: AnimStyle[]; keyframeTracks: AnimTrack[]; timelines?: Array<{ duration: number }> }

const r = (n: number, d = 3) => Math.round(n * 10 ** d) / 10 ** d;
const slug = (s: string) => s.normalize("NFKD").replace(/[^\w-]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase().slice(0, 40) || "layer";

/** Readable preset name from Figma's i18n key ("motion.preset_name.text_stagger" → "Text stagger"). */
export function presetLabel(name: string): string {
	const m = /^motion\.preset_name\.(.+)$/.exec(name || "");
	if (!m) return name;
	const words = m[1].replace(/_/g, " ");
	return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Damped spring sampled into CSS linear(). bounce 0 = critically damped, 1 = no damping. */
export function springToLinear(bounce = 0.3, samples = 40): string {
	const zeta = Math.max(0.05, Math.min(1, 1 - bounce));
	// Choose the natural frequency so the motion settles (envelope < 0.1%) by the end
	const w = Math.log(1000) / zeta;
	const pts: number[] = [];
	for (let i = 0; i <= samples; i++) {
		const t = i / samples;
		let x: number;
		if (zeta >= 1) x = 1 - (1 + w * t) * Math.exp(-w * t);
		else {
			const wd = w * Math.sqrt(1 - zeta * zeta);
			x = 1 - Math.exp(-zeta * w * t) * (Math.cos(wd * t) + ((zeta * w) / wd) * Math.sin(wd * t));
		}
		pts.push(i === samples ? 1 : r(x, 4));
	}
	return `linear(${pts.join(", ")})`;
}

const NAMED_BEZIER: Record<string, string> = {
	EASE_IN: "cubic-bezier(0.42, 0, 1, 1)", EASE_OUT: "cubic-bezier(0, 0, 0.58, 1)", EASE_IN_AND_OUT: "cubic-bezier(0.42, 0, 0.58, 1)",
	EASE_IN_BACK: "cubic-bezier(0.3, -0.05, 0.7, -0.5)", EASE_OUT_BACK: "cubic-bezier(0.45, 1.45, 0.8, 1)", EASE_IN_AND_OUT_BACK: "cubic-bezier(0.7, -0.4, 0.4, 1.4)",
	LINEAR: "linear", HOLD: "steps(1, end)",
};
const SPRING_BOUNCE: Record<string, number> = { GENTLE: 0.15, QUICK: 0.2, BOUNCY: 0.7, SLOW: 0.1 };

export function easingCss(e?: AnimEasing): string {
	if (!e) return "ease";
	if (e.css) return e.css;
	if (e.bezier) return `cubic-bezier(${[e.bezier.x1, e.bezier.y1, e.bezier.x2, e.bezier.y2].map((v) => r(v)).join(", ")})`;
	if (e.type && NAMED_BEZIER[e.type]) return NAMED_BEZIER[e.type];
	if (e.type === "CUSTOM_SPRING" || (e.type && e.type in SPRING_BOUNCE) || e.bounce !== undefined) return springToLinear(e.bounce ?? SPRING_BOUNCE[e.type!] ?? 0.3);
	return "ease";
}

interface CssAnim { name: string; prop: string; frames: Array<{ pct: number; value: string; easing?: string }>; duration: number; delay: number; easing?: string }

const DIRS: Record<string, [number, number]> = { left: [-1, 0], right: [1, 0], top: [0, -1], bottom: [0, 1], top_left: [-1, -1], top_right: [1, -1], bottom_left: [-1, 1], bottom_right: [1, 1] };

/** One preset application → CSS animations. Returns notes for parts CSS cannot express. */
function presetAnims(cls: string, s: AnimStyle, node: AnimNode, notes: string[], idx: number): CssAnim[] {
	const p = s.props || {};
	const label = presetLabel(s.name);
	const duration = s.duration ?? p.duration ?? 0.5;
	const delay = (s.timelineOffset ?? 0) + (p.delay ?? 0);
	const easing = easingCss(p.easing);
	const two = (prop: string, from: string, to: string): CssAnim => ({ name: `${cls}-${slug(label)}-${idx}`, prop, frames: [{ pct: 0, value: from }, { pct: 100, value: to }], duration, delay, easing });
	switch (label.toLowerCase()) {
		case "position": {
			if (p.type === "custom") {
				const ax = p.axis || "xy";
				const sx = ax.includes("x") ? p.startX ?? 0 : 0, sy = ax.includes("y") ? p.startY ?? 0 : 0, ex = ax.includes("x") ? p.endX ?? 0 : 0, ey = ax.includes("y") ? p.endY ?? 0 : 0;
				return [two("translate", `${sx}px ${sy}px`, `${ex}px ${ey}px`)];
			}
			const [dx, dy] = DIRS[p.direction || "left"] || [-1, 0], d = p.distance ?? 200;
			const off = `${dx * d}px ${dy * d}px`;
			return [p.type === "slide_out" ? two("translate", "0px 0px", off) : two("translate", off, "0px 0px")];
		}
		case "opacity": {
			const amt = (p.amount ?? 0) / 100;
			if (p.type === "fadeOut") return [two("opacity", "1", String(amt))];
			if (p.type === "custom") return [two("opacity", String((p.startFrame ?? 0) / 100), String((p.endFrame ?? 100) / 100))];
			return [two("opacity", String(amt), "1")];
		}
		case "scale": {
			const a = (p.amount ?? 120) / 100;
			if (p.type === "scaleOut") return [two("scale", "1", String(a))];
			if (p.type === "custom") {
				const ws = (p.wStartWithDivider ?? p.wStartWithoutDivider ?? 100) / 100, we = (p.wEndWithDivider ?? p.wEndWithoutDivider ?? 100) / 100;
				const hs = (p.hStartWithDivider ?? p.hStartWithoutDivider ?? 100) / 100, he = (p.hEndWithoutDivider ?? 100) / 100;
				return [two("scale", `${ws} ${hs}`, `${we} ${he}`)];
			}
			return [two("scale", String(a), "1")];
		}
		case "rotation": {
			// Figma: "rotate in, counter-clockwise" starts at +amount in its clockwise-positive screen space — same sign as CSS rotate()
			const amt = p.amount ?? 180;
			const signIn = p.direction === "counterClockwise" ? 1 : -1;
			if (p.type === "custom") return [two("rotate", `${p.start ?? 0}deg`, `${p.end ?? 0}deg`)];
			if (p.type === "rotateOut") return [two("rotate", "0deg", `${-signIn * amt}deg`)];
			return [two("rotate", `${signIn * amt}deg`, "0deg")];
		}
		case "size": {
			if (!node.width || !node.height) { notes.push(`${node.name}: Size preset needs the layer size; animate width/height by hand.`); return []; }
			const W = node.width, H = node.height;
			if (p.type === "custom") return [two("width", `${W + (p.startWidth ?? 0)}px`, `${W + (p.endWidth ?? 0)}px`), two("height", `${H + (p.startHeight ?? 0)}px`, `${H + (p.endHeight ?? 0)}px`)];
			const a = p.amount ?? 50;
			const small = (v: number) => `${Math.max(0, v - a)}px`;
			return p.type === "resize_out"
				? [two("width", small(W), `${W}px`), two("height", small(H), `${H}px`)]
				: [two("width", `${W}px`, small(W)), two("height", `${H}px`, small(H))];
		}
		case "path":
			notes.push(`${node.name}: Path (trim) animation — draw it with an SVG stroke-dasharray/stroke-dashoffset animation on the path.`);
			return [];
		case "text stagger":
			notes.push(`${node.name}: Text stagger — split the text into spans (characters/words) and give each an increasing animation-delay; not generated.`);
			return [];
		default:
			notes.push(`${node.name}: animation style «${label}» is not converted.`);
			return [];
	}
}

const PROP_MAP: Record<string, { css: string; fmt: (v: any) => string }> = {
	OPACITY: { css: "opacity", fmt: (v) => String(r(v)) },
	TRANSLATION_X: { css: "translate", fmt: (v) => `${r(v)}px 0px` },
	TRANSLATION_Y: { css: "translate", fmt: (v) => `0px ${r(v)}px` },
	TRANSLATION_XY: { css: "translate", fmt: (v) => `${r(v.x)}px ${r(v.y)}px` },
	ROTATION: { css: "rotate", fmt: (v) => `${r(-v)}deg` }, // Figma rotation is counter-clockwise, CSS clockwise
	SCALE_X: { css: "scale", fmt: (v) => `${r(v)} 1` },
	SCALE_Y: { css: "scale", fmt: (v) => `1 ${r(v)}` },
	SCALE_XY: { css: "scale", fmt: (v) => `${r(v.x)} ${r(v.y)}` },
	WIDTH: { css: "width", fmt: (v) => `${r(v)}px` },
	HEIGHT: { css: "height", fmt: (v) => `${r(v)}px` },
	CORNER_RADIUS: { css: "border-radius", fmt: (v) => `${r(v)}px` },
	STROKE_WEIGHT: { css: "border-width", fmt: (v) => `${r(v)}px` },
	STACK_SPACING: { css: "gap", fmt: (v) => `${r(v)}px` },
	STACK_PADDING_LEFT: { css: "padding-left", fmt: (v) => `${r(v)}px` },
	STACK_PADDING_RIGHT: { css: "padding-right", fmt: (v) => `${r(v)}px` },
	STACK_PADDING_TOP: { css: "padding-top", fmt: (v) => `${r(v)}px` },
	STACK_PADDING_BOTTOM: { css: "padding-bottom", fmt: (v) => `${r(v)}px` },
};
const color = (v: any) => `rgba(${Math.round(v.r * 255)}, ${Math.round(v.g * 255)}, ${Math.round(v.b * 255)}, ${r(v.a ?? 1)})`;

function trackAnim(cls: string, t: AnimTrack, node: AnimNode, notes: string[]): CssAnim | null {
	let css: string, fmt: (v: any) => string;
	if (t.target.property && PROP_MAP[t.target.property]) ({ css, fmt } = PROP_MAP[t.target.property]);
	else if (t.target.paint) { css = t.target.paint.collection === "strokes" ? "border-color" : node.type === "TEXT" ? "color" : "background-color"; fmt = color; }
	else { notes.push(`${node.name}: keyframes on ${t.target.property ?? "an effect"} are not converted (no direct CSS property).`); return null; }
	const kf = [...t.keyframes].sort((a, b) => a.time - b.time);
	if (!kf.length) return null;
	const t0 = kf[0].time, t1 = kf[kf.length - 1].time, span = Math.max(t1 - t0, 0.001);
	if (t.baseValue !== undefined && kf.length && JSON.stringify(t.baseValue) !== JSON.stringify(kf[kf.length - 1].value) && JSON.stringify(t.baseValue) !== JSON.stringify(kf[0].value)) {
		notes.push(`${node.name}: ${t.target.property ?? "paint"} rests at ${JSON.stringify(t.baseValue)} outside its keyframes; the CSS holds the first/last keyframe value instead (fill-mode both).`);
	}
	return {
		name: `${cls}-${slug(css)}`, prop: css, duration: span, delay: t0,
		// Figma's keyframe easing describes the segment that ENDS at it; CSS puts it on the keyframe that STARTS the segment
		frames: kf.map((k, i) => ({ pct: r(((k.time - t0) / span) * 100, 2), value: fmt(k.value), easing: kf[i + 1] ? easingCss(kf[i + 1].easing) : undefined })),
	};
}

export interface MotionSpec { prop: string; delay: number; duration: number; easing: string; from: string; to: string; keyframes: number }
export interface MotionCss { css: string; layers: Array<{ nodeId: string; name: string; className: string; animations: string[] }>; specs: Array<{ nodeId: string; name: string; anims: MotionSpec[] }>; notes: string[]; timeline?: number }

export function animationsToCss(nodes: AnimNode[], opts: { prefix?: string } = {}): MotionCss {
	const notes: string[] = [];
	const blocks: string[] = [];
	const layers: MotionCss["layers"] = [];
	const specs: MotionCss["specs"] = [];
	const used = new Set<string>();
	let timeline: number | undefined;
	for (const node of nodes) {
		let cls = `${opts.prefix ?? "anim"}-${slug(node.name)}`;
		while (used.has(cls)) cls += "-2";
		used.add(cls);
		timeline = timeline ?? node.timelines?.[0]?.duration;
		const anims: CssAnim[] = [];
		node.animationStyles.forEach((s, i) => {
			const list = s.kind === "custom" && s.entries?.length ? s.entries.map((e) => ({ ...e, timelineOffset: (s.timelineOffset ?? 0) + (e.timelineOffset ?? 0) })) : [s];
			list.forEach((e, j) => anims.push(...presetAnims(cls, e, node, notes, i * 10 + j)));
		});
		for (const t of node.keyframeTracks) { const a = trackAnim(cls, t, node, notes); if (a) anims.push(a); }
		if (!anims.length) continue;
		const props = anims.map((a) => a.prop);
		for (const p of new Set(props)) if (props.filter((x) => x === p).length > 1) notes.push(`${node.name}: several animations drive ${p}; in CSS the later one wins while both run — merge them into one @keyframes if they overlap in time.`);
		for (const a of anims) {
			blocks.push(`@keyframes ${a.name} {\n${a.frames.map((f) => `  ${f.pct}% { ${a.prop}: ${f.value};${f.easing ? ` animation-timing-function: ${f.easing};` : ""} }`).join("\n")}\n}`);
		}
		const decl = anims.map((a) => `${a.name} ${r(a.duration)}s ${a.easing ?? "linear"} ${r(a.delay)}s both`).join(",\n    ");
		const origin = anims.some((a) => a.prop === "rotate" || a.prop === "scale") ? "\n  transform-origin: center; /* Figma animates rotation and scale around the layer's centre */" : "";
		blocks.push(`.${cls} {\n  animation:\n    ${decl};${origin}\n}`);
		layers.push({ nodeId: node.id, name: node.name, className: cls, animations: anims.map((a) => a.name) });
		specs.push({ nodeId: node.id, name: node.name, anims: anims.map((a) => ({ prop: a.prop, delay: r(a.delay), duration: r(a.duration), easing: a.easing ?? (a.frames.length > 2 ? "per keyframe" : a.frames[0]?.easing ?? "linear"), from: a.frames[0].value, to: a.frames[a.frames.length - 1].value, keyframes: a.frames.length })) });
	}
	if (timeline) notes.push(`The Figma timeline is ${timeline}s and plays once from load. To replay, toggle the classes or restart with element.getAnimations().forEach(a => { a.currentTime = 0; a.play(); }).`);
	notes.push("Respect reduced motion: wrap these in @media (prefers-reduced-motion: no-preference) or shorten them there.");
	return { css: blocks.join("\n\n"), layers, specs, notes: [...new Set(notes)], timeline };
}
