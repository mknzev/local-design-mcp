/**
 * CSS text for DTCG values that are stored as structures: durations and
 * dimensions as { value, unit } and easings as a cubicBezier [x1, y1, x2, y2].
 * Without this, CSS-based outputs printed the JSON ({"value":180,"unit":"ms"}),
 * which no browser can read.
 */
export function cssStructuredLiteral(value: unknown, type: string): string | undefined {
	if (
		type === "cubicBezier" &&
		Array.isArray(value) &&
		value.length === 4 &&
		value.every((n) => typeof n === "number")
	) {
		return `cubic-bezier(${value.join(", ")})`;
	}
	if (value && typeof value === "object" && !Array.isArray(value)) {
		const v = value as { value?: unknown; unit?: unknown };
		if (typeof v.value === "number" && typeof v.unit === "string") return `${v.value}${v.unit}`;
	}
	return undefined;
}
