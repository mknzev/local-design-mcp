import { compareImages, layerAt, toPageUrl, type Layer } from "../src/core/compare-render";
import { createImage, decodePng, encodePng, type Rgba } from "../src/core/png";

function rect(img: Rgba, x: number, y: number, w: number, h: number, c: number[]) {
	for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) img.data.set([...c, 255], (yy * img.width + xx) * 4);
}
const screen = () => createImage(120, 100, [30, 30, 60, 255]);

describe("png codec", () => {
	it("round-trips RGBA pixels", () => {
		const img = screen();
		rect(img, 10, 10, 5, 5, [200, 100, 50]);
		const back = decodePng(encodePng(img));
		expect(back.width).toBe(120);
		expect(Buffer.from(back.data).equals(Buffer.from(img.data))).toBe(true);
	});
});

describe("compareImages", () => {
	const layers: Layer[] = [
		{ id: "1:1", name: "Card", type: "FRAME", x: 0, y: 0, w: 120, h: 100, depth: 1 },
		{ id: "1:2", name: "Button", type: "FRAME", x: 40, y: 40, w: 30, h: 20, depth: 2, parent: "1:1" },
		{ id: "1:9", name: "Backdrop", type: "RECTANGLE", x: 0, y: 0, w: 120, h: 100, depth: 1 },
	];

	it("reports a perfect match", () => {
		const a = screen(), b = screen();
		const res = compareImages(a, b, { layers });
		expect(res.meanDiff).toBe(0);
		expect(res.hotspots).toEqual([]);
	});

	it("names the layer and the offset of a misplaced element", () => {
		const ref = screen(), got = screen();
		rect(ref, 40, 40, 30, 20, [240, 240, 255]);
		rect(got, 44, 43, 30, 20, [240, 240, 255]); // rendered 4px right, 3px down
		const res = compareImages(ref, got, { layers, threshold: 20 });
		expect(res.hotspots.length).toBeGreaterThan(0);
		const top = res.hotspots[0];
		expect(top.layer).toMatchObject({ id: "1:2", name: "Button", path: "Card › Button" });
		expect(top.likelyOffset).toMatchObject({ dx: -4, dy: -3 });
		expect(top.kind).toBe("shift");
	});

	it("reports colours on both sides when an area is simply a different colour", () => {
		const ref = screen(), got = screen();
		rect(ref, 0, 80, 120, 20, [120, 60, 150]);
		rect(got, 0, 80, 120, 20, [90, 60, 120]);
		const res = compareImages(ref, got, { threshold: 10 });
		expect(res.hotspots[0]).toMatchObject({ figmaColor: "#783C96", renderColor: "#5A3C78" });
		expect(res.hotspots[0].likelyOffset).toBeUndefined();
		expect(res.hotspots[0].kind).toBe("color");
		expect(res.bands[res.bands.length - 1].meanDiff).toBeGreaterThan(res.bands[0].meanDiff);
	});

	it("compares the overlap when sizes differ", () => {
		const res = compareImages(screen(), createImage(100, 100, [30, 30, 60, 255]));
		expect(res.sizeMismatch).toMatch(/120×100px vs render 100×100px/);
		expect(res.width).toBe(100);
	});

	it("picks the smallest layer under a point", () => {
		expect(layerAt(layers, 50, 50)?.id).toBe("1:2");
		expect(layerAt(layers, 5, 5)?.id).toBe("1:1");
	});
});

describe("toPageUrl", () => {
	it("keeps URLs and turns paths into file URLs", () => {
		expect(toPageUrl("http://localhost:3000/?state=open")).toBe("http://localhost:3000/?state=open");
		expect(toPageUrl(__filename)).toMatch(/^file:\/\/.*compare-render\.test\.ts$/);
		expect(() => toPageUrl("/nope/missing.html")).toThrow(/File not found/);
	});
});
