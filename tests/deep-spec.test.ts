import { deepTreeToSpec, nodeLine, paintSpec } from "../src/core/deep-spec";

const bubble = {
	id: "1:2", name: "box", type: "FRAME", width: 280, height: 56,
	layoutMode: "HORIZONTAL", paddingTop: 8, paddingRight: 12, paddingBottom: 8, paddingLeft: 12, itemSpacing: 0,
	layoutSizingHorizontal: "FIXED", layoutSizingVertical: "HUG",
	fills: [{ type: "SOLID", color: { r: 0.96, g: 0.96, b: 0.96 } }],
	cornerRadius: 16,
	boundVariables: { fills: [{ name: "muted" }], topLeftRadius: { name: "radius/2xl" } },
	children: [{
		id: "1:3", name: "Завершили поездку вручну", type: "TEXT", width: 256, height: 40, x: 12, y: 8,
		layoutSizingHorizontal: "FILL", layoutSizingVertical: "HUG",
		fills: [{ type: "SOLID", color: { r: 0.01, g: 0.01, b: 0.01 } }],
		boundVariables: { fills: [{ name: "foreground" }] },
		characters: "Завершили поездку вручную.\nПроверяем.", fontFamily: "Geist", fontSize: 14, fontWeight: 400,
		lineHeight: { unit: "PIXELS", value: 20 },
	}],
};

describe("deep spec", () => {
	it("writes one dense line per layer with tokens, layout and text", () => {
		const { spec } = deepTreeToSpec(bubble);
		expect(spec).toBe(
			'F "box" 280x56 row gap0 p8,12 h:hug bg $muted r16($radius/2xl)\n' +
			"  T 256x40 w:fill h:hug Geist 14/20 400 $foreground «Завершили поездку вручную.⏎Проверяем.»",
		);
	});

	it("collapses exported icons and returns their svg once", () => {
		const icon = { id: "9:1", name: "icon/smile", type: "INSTANCE", width: 16, height: 16, svg: "<svg/>", mainComponent: { name: "icon/smile" }, children: [{ id: "9:2", type: "VECTOR", name: "Vector" }] };
		const { spec, svgs } = deepTreeToSpec({ id: "0:1", name: "Root", type: "FRAME", width: 100, height: 40, children: [icon] });
		expect(spec.split("\n")).toHaveLength(2);
		expect(spec).toContain("svg#9:1");
		expect(svgs["9:1"]).toBe("<svg/>");
	});

	it("gives positions only outside auto layout and marks absolute children", () => {
		expect(nodeLine({ type: "RECTANGLE", name: "r", width: 10, height: 10, x: 4, y: 5 }, false)).toContain("@4,5");
		expect(nodeLine({ type: "RECTANGLE", name: "r", width: 10, height: 10, x: 4, y: 5 }, true)).not.toContain("@");
		expect(nodeLine({ type: "RECTANGLE", name: "r", width: 10, height: 10, x: 4, y: 5, layoutPositioning: "ABSOLUTE" }, true)).toContain("@4,5 abs");
	});

	it("formats paints", () => {
		expect(paintSpec([{ type: "SOLID", color: { r: 1, g: 0, b: 0 }, opacity: 0.5 }])).toBe("#ff0000/0.5");
		expect(paintSpec([{ type: "SOLID", color: { r: 1, g: 0, b: 0 }, visible: false }])).toBeNull();
		expect(paintSpec([{ type: "GRADIENT_LINEAR", gradientStops: [{ color: { r: 0, g: 0, b: 0, a: 1 }, position: 0 }, { color: { r: 1, g: 1, b: 1, a: 1 }, position: 1 }] }])).toBe("linear(#000000@0 #ffffff@1)");
	});
});
