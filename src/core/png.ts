/**
 * Minimal PNG codec (8-bit, non-interlaced) on top of node:zlib.
 * Enough for Figma exports and Chrome screenshots; avoids an image dependency.
 */

import { deflateSync, inflateSync } from "zlib";

export interface Rgba {
	width: number;
	height: number;
	/** width * height * 4 bytes, RGBA */
	data: Uint8Array;
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function paeth(a: number, b: number, c: number): number {
	const p = a + b - c;
	const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
	return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

export function decodePng(buf: Uint8Array): Rgba {
	const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
	if (!b.subarray(0, 8).equals(SIGNATURE)) throw new Error("Not a PNG file");
	let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
	let palette: Buffer | null = null, trns: Buffer | null = null;
	const idat: Buffer[] = [];
	for (let o = 8; o < b.length; ) {
		const len = b.readUInt32BE(o);
		const type = b.toString("latin1", o + 4, o + 8);
		const body = b.subarray(o + 8, o + 8 + len);
		if (type === "IHDR") {
			width = body.readUInt32BE(0); height = body.readUInt32BE(4);
			bitDepth = body[8]; colorType = body[9]; interlace = body[12];
		} else if (type === "PLTE") palette = body;
		else if (type === "tRNS") trns = body;
		else if (type === "IDAT") idat.push(body);
		else if (type === "IEND") break;
		o += 12 + len;
	}
	if (bitDepth !== 8) throw new Error(`PNG bit depth ${bitDepth} is not supported (8-bit only)`);
	if (interlace) throw new Error("Interlaced PNG is not supported");
	const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[colorType];
	if (!channels) throw new Error(`PNG color type ${colorType} is not supported`);
	const raw = inflateSync(Buffer.concat(idat));
	const stride = width * channels;
	const px = new Uint8Array(height * stride);
	for (let y = 0; y < height; y++) {
		const f = raw[y * (stride + 1)];
		const src = y * (stride + 1) + 1, dst = y * stride;
		for (let x = 0; x < stride; x++) {
			const v = raw[src + x];
			const a = x >= channels ? px[dst + x - channels] : 0;
			const up = y ? px[dst - stride + x] : 0;
			const c = y && x >= channels ? px[dst - stride + x - channels] : 0;
			px[dst + x] = (f === 0 ? v : f === 1 ? v + a : f === 2 ? v + up : f === 3 ? v + ((a + up) >> 1) : v + paeth(a, up, c)) & 255;
		}
	}
	const out = new Uint8Array(width * height * 4);
	for (let i = 0, j = 0; i < width * height; i++, j += channels) {
		let r: number, g: number, bl: number, al = 255;
		if (colorType === 6) { r = px[j]; g = px[j + 1]; bl = px[j + 2]; al = px[j + 3]; }
		else if (colorType === 2) { r = px[j]; g = px[j + 1]; bl = px[j + 2]; }
		else if (colorType === 0) { r = g = bl = px[j]; }
		else if (colorType === 4) { r = g = bl = px[j]; al = px[j + 1]; }
		else {
			const k = px[j];
			if (!palette) throw new Error("Palette PNG without PLTE");
			r = palette[k * 3]; g = palette[k * 3 + 1]; bl = palette[k * 3 + 2];
			al = trns && k < trns.length ? trns[k] : 255;
		}
		out[i * 4] = r; out[i * 4 + 1] = g; out[i * 4 + 2] = bl; out[i * 4 + 3] = al;
	}
	return { width, height, data: out };
}

const CRC_TABLE = (() => {
	const t = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		t[n] = c >>> 0;
	}
	return t;
})();
function crc32(buf: Buffer): number {
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 255] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, body: Buffer): Buffer {
	const len = Buffer.alloc(4); len.writeUInt32BE(body.length);
	const tb = Buffer.concat([Buffer.from(type, "latin1"), body]);
	const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(tb));
	return Buffer.concat([len, tb, crc]);
}

export function encodePng(img: Rgba): Buffer {
	const { width, height, data } = img;
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
	const raw = Buffer.alloc(height * (width * 4 + 1));
	for (let y = 0; y < height; y++) {
		raw[y * (width * 4 + 1)] = 0;
		Buffer.from(data.buffer, data.byteOffset + y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1);
	}
	return Buffer.concat([SIGNATURE, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

export function createImage(width: number, height: number, fill = [0, 0, 0, 255]): Rgba {
	const data = new Uint8Array(width * height * 4);
	for (let i = 0; i < data.length; i += 4) data.set(fill, i);
	return { width, height, data };
}

/** Copies src into dst at (x, y), clipping at the edges. */
export function blit(dst: Rgba, src: Rgba, x: number, y: number): void {
	for (let sy = 0; sy < src.height; sy++) {
		const dy = y + sy;
		if (dy < 0 || dy >= dst.height) continue;
		for (let sx = 0; sx < src.width; sx++) {
			const dx = x + sx;
			if (dx < 0 || dx >= dst.width) continue;
			const s = (sy * src.width + sx) * 4, d = (dy * dst.width + dx) * 4;
			dst.data[d] = src.data[s]; dst.data[d + 1] = src.data[s + 1]; dst.data[d + 2] = src.data[s + 2]; dst.data[d + 3] = src.data[s + 3];
		}
	}
}

/** Box-filter downscale by an integer-free factor (keeps it simple and readable). */
export function resize(src: Rgba, width: number, height: number): Rgba {
	const out = createImage(width, height);
	const fx = src.width / width, fy = src.height / height;
	for (let y = 0; y < height; y++) {
		const y0 = Math.floor(y * fy), y1 = Math.max(y0 + 1, Math.floor((y + 1) * fy));
		for (let x = 0; x < width; x++) {
			const x0 = Math.floor(x * fx), x1 = Math.max(x0 + 1, Math.floor((x + 1) * fx));
			let r = 0, g = 0, b = 0, a = 0, n = 0;
			for (let yy = y0; yy < y1 && yy < src.height; yy++) {
				for (let xx = x0; xx < x1 && xx < src.width; xx++) {
					const i = (yy * src.width + xx) * 4;
					r += src.data[i]; g += src.data[i + 1]; b += src.data[i + 2]; a += src.data[i + 3]; n++;
				}
			}
			const o = (y * width + x) * 4;
			out.data[o] = r / n; out.data[o + 1] = g / n; out.data[o + 2] = b / n; out.data[o + 3] = a / n;
		}
	}
	return out;
}
