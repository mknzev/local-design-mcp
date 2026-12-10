/**
 * CSS color helpers for fills and strokes.
 *
 * figma.util.solidPaint reads hex, rgb(), hsl(), oklch(), oklab() and
 * color(display-p3 …), but not CIE lab() or lch(). Those are converted here to
 * the same color written as oklab(), following the CSS Color 4 conversions
 * (Lab is D50, OKLab is D65, joined by the Bradford adaptation).
 */

type Vec3 = [number, number, number];

const multiply = (m: number[][], v: Vec3): Vec3 => [
	m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
	m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
	m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
];

const D50_WHITE: Vec3 = [0.3457 / 0.3585, 1, (1 - 0.3457 - 0.3585) / 0.3585];

const D50_TO_D65 = [
	[0.955473421488075, -0.02309845494876471, 0.06325924320057072],
	[-0.0283697093338637, 1.0099953980813041, 0.021041441191917323],
	[0.012314014864481998, -0.020507649298898964, 1.330365926242124],
];

const XYZ_TO_LMS = [
	[0.819022437996703, 0.3619062600528904, -0.1288737815209879],
	[0.0329836539323885, 0.9292868615863434, 0.0361446663506424],
	[0.0481771893596242, 0.2642395317527308, 0.6335478284694309],
];

const LMS_TO_OKLAB = [
	[0.210454268309314, 0.7936177747023054, -0.0040720430116193],
	[1.9779985324311684, -2.42859224204858, 0.450593709617411],
	[0.0259040424655478, 0.7827717124575296, -0.8086757660377304],
];

/** CIE Lab (D50) to OKLab. */
export function labToOklab(L: number, a: number, b: number): Vec3 {
	const kappa = 24389 / 27;
	const epsilon = 216 / 24389;
	const f1 = (L + 16) / 116;
	const f0 = a / 500 + f1;
	const f2 = f1 - b / 200;
	const xyzD50: Vec3 = [
		(f0 ** 3 > epsilon ? f0 ** 3 : (116 * f0 - 16) / kappa) * D50_WHITE[0],
		(L > kappa * epsilon ? f1 ** 3 : L / kappa) * D50_WHITE[1],
		(f2 ** 3 > epsilon ? f2 ** 3 : (116 * f2 - 16) / kappa) * D50_WHITE[2],
	];
	const lms = multiply(XYZ_TO_LMS, multiply(D50_TO_D65, xyzD50)).map(Math.cbrt) as Vec3;
	return multiply(LMS_TO_OKLAB, lms);
}

/** Reads one channel: a number, a percentage of `percentScale`, or `none` (0). */
function channel(token: string, percentScale: number): number {
	const t = token.trim().toLowerCase();
	if (t === "none") return 0;
	const value = t.endsWith("%") ? (Number.parseFloat(t) / 100) * percentScale : Number.parseFloat(t);
	if (!Number.isFinite(value)) throw new Error(`Can't read color channel "${token}"`);
	return value;
}

function hue(token: string): number {
	const t = token.trim().toLowerCase();
	if (t === "none") return 0;
	const m = /^(-?\d*\.?\d+)(deg|rad|grad|turn)?$/.exec(t);
	if (!m) throw new Error(`Can't read hue "${token}"`);
	const n = Number(m[1]);
	switch (m[2]) {
		case "rad":
			return (n * 180) / Math.PI;
		case "grad":
			return n * 0.9;
		case "turn":
			return n * 360;
		default:
			return n;
	}
}

const round = (n: number) => Number(n.toFixed(6)) + 0; // + 0 turns -0 into 0

/**
 * Rewrites lab() and lch() as the same color in oklab(), keeping any alpha.
 * Other colors come back unchanged.
 */
export function normalizeCssColor(color: string): string {
	const m = /^\s*(lab|lch)\(\s*([^)]*?)\s*\)\s*$/i.exec(color);
	if (!m) return color;
	const [channels, alpha] = m[2].split("/");
	const parts = channels.trim().split(/[\s,]+/).filter(Boolean);
	if (parts.length !== 3) throw new Error(`${m[1]}() needs three values, got "${color}"`);
	const L = channel(parts[0], 100);
	let a: number;
	let b: number;
	if (m[1].toLowerCase() === "lab") {
		a = channel(parts[1], 125);
		b = channel(parts[2], 125);
	} else {
		const c = channel(parts[1], 150);
		const h = (hue(parts[2]) * Math.PI) / 180;
		a = c * Math.cos(h);
		b = c * Math.sin(h);
	}
	const [ol, oa, ob] = labToOklab(L, a, b).map(round);
	return `oklab(${ol} ${oa} ${ob}${alpha !== undefined ? ` / ${alpha.trim()}` : ""})`;
}
