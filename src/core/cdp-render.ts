/**
 * Headless Chrome over the DevTools protocol, for figma_compare_render.
 *
 * Gives an exact viewport (no minimum window width), a screenshot, every
 * visible DOM element with its box and key computed styles, the fonts Chrome
 * actually used for each text element (font fallback is the most common
 * reason a page cannot match a design), console errors and failed requests.
 */

import { spawn } from "child_process";
import * as path from "path";
import WebSocket from "ws";
import { decodePng, type Rgba } from "./png.js";

export interface DomElement {
	i: number;
	selector: string;
	tag: string;
	x: number;
	y: number;
	w: number;
	h: number;
	depth: number;
	text?: string;
	/** All text inside the element (descendants included), trimmed — used to match containers */
	allText?: string;
	/** Box of the element's own text (Range over its text nodes), when it has text */
	textBox?: { x: number; y: number; w: number; h: number };
	/** Fonts Chrome used to draw this element's own text (platform names) */
	renderedFonts?: string[];
	style: {
		/** Flex/grid container: computed main-axis gap in px. */
		gap?: number;
		flexDirection?: string;
		color: string;
		background: string;
		backgroundImage?: string;
		fontFamily: string;
		fontSize: string;
		fontWeight: string;
		lineHeight: string;
		letterSpacing: string;
		borderRadius: string;
		boxShadow?: string;
		opacity: string;
		border?: string;
		outline?: string;
		backdropFilter?: string;
		filter?: string;
		rotation?: number;
		textTransform?: string;
		textDecoration?: string;
		textAlign?: string;
		overflow?: string;
		inline?: boolean;
		mixBlendMode?: string;
	};
	/** Index (i) of the nearest recorded ancestor element */
	parent?: number;
	/** Index of an unrelated element drawn on top of this element's centre (stacking order) */
	coveredBy?: number;
}

export interface CdpRender {
	image: Rgba;
	/** Animations running on the page: target box, timing and keyframes (read at the end state) */
	animations?: Array<{ name: string; selector: string; x: number; y: number; w: number; h: number; delay: number; duration: number; iterations: number; easing: string; props: Record<string, { from: string; to: string; easings: string[] }> }>;
	/** Screenshots with every CSS/Web animation paused at these times (seconds since load) */
	frames?: Array<{ t: number; image: Rgba; animations: number }>;
	elements: DomElement[];
	/** Computed style of <body> (page background etc.) */
	bodyStyle: DomElement["style"];
	consoleErrors: string[];
	failedRequests: string[];
}

export const CHROME_FLAGS = [
	"--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", "--no-default-browser-check", "--mute-audio",
	// A throwaway render, not a browser session: no self-update (macOS flags Chrome's updater
	// touching Chrome.app as "<parent app> was prevented from modifying apps"), no background
	// services, no keychain prompts.
	"--disable-component-update", "--disable-background-networking", "--disable-sync", "--no-service-autorun",
	"--disable-default-apps", "--disable-extensions", "--use-mock-keychain", "--password-store=basic",
	"--allow-file-access-from-files",
];

/** Runs in the page: visible elements with boxes and computed styles; marks text elements for font lookup. */
export const PROBE_SCRIPT = `(() => {
  const out = []; let t = 0; const index = new Map();
  const sel = (el) => {
    const parts = [];
    for (let e = el; e && e.nodeType === 1 && e !== document.body && parts.length < 3; e = e.parentElement) {
      let s = e.tagName.toLowerCase();
      if (e.id) { parts.unshift(s + '#' + e.id); break; }
      const cls = [...e.classList].slice(0, 2);
      if (cls.length) s += '.' + cls.join('.');
      parts.unshift(s);
    }
    return parts.join(' > ') || el.tagName.toLowerCase();
  };
  // Chrome reports CSS Color 4 values as written (oklch(), lab(), color(display-p3 …)).
  // The diagnosis compares sRGB, so let Chrome itself convert them: paint one pixel and read it back.
  const cv = document.createElement('canvas'); cv.width = cv.height = 1;
  const cx = cv.getContext('2d', { willReadFrequently: true });
  const toSrgb = (c) => {
    try {
      cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1);
      const d = cx.getImageData(0, 0, 1, 1).data;
      return d[3] === 255 ? 'rgb(' + d[0] + ', ' + d[1] + ', ' + d[2] + ')' : 'rgba(' + d[0] + ', ' + d[1] + ', ' + d[2] + ', ' + Math.round(d[3] / 255 * 1000) / 1000 + ')';
    } catch (e) { return c; }
  };
  const srgb = (v) => typeof v === 'string' ? v.replace(/\\b(?:oklch|oklab|lab|lch|hwb|color)\\((?:[^()]|\\([^()]*\\))*\\)/g, toSrgb) : v;
  const skip = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'TITLE', 'NOSCRIPT', 'BR', 'HEAD']);
  for (const el of document.body ? document.body.querySelectorAll('*') : []) {
    if (out.length >= 2500) break;
    if (skip.has(el.tagName)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none') continue;
    let text = '';
    for (const n of el.childNodes) if (n.nodeType === 3) text += n.textContent;
    text = text.replace(/\\s+/g, ' ').trim();
    const all = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    let depth = 0; for (let e = el; e && e !== document.body; e = e.parentElement) depth++;
    const rec = { i: out.length, selector: sel(el), tag: el.tagName.toLowerCase(), x: r.x, y: r.y, w: r.width, h: r.height, depth,
      style: { color: srgb(cs.color), background: srgb(cs.backgroundColor), fontFamily: cs.fontFamily, fontSize: cs.fontSize, fontWeight: cs.fontWeight,
        lineHeight: cs.lineHeight, letterSpacing: cs.letterSpacing, borderRadius: cs.borderTopLeftRadius, opacity: cs.opacity } };
    if (all) rec.allText = all;
    if (cs.backgroundImage !== 'none') rec.style.backgroundImage = srgb(cs.backgroundImage).slice(0, 200);
    if (cs.boxShadow !== 'none') rec.style.boxShadow = srgb(cs.boxShadow).slice(0, 200);
    if (parseFloat(cs.borderTopWidth) > 0 && cs.borderTopStyle !== 'none') rec.style.border = cs.borderTopWidth + ' ' + cs.borderTopStyle + ' ' + srgb(cs.borderTopColor);
    if (parseFloat(cs.outlineWidth) > 0 && cs.outlineStyle !== 'none') rec.style.outline = cs.outlineWidth + ' ' + cs.outlineStyle + ' ' + srgb(cs.outlineColor);
    const bf = cs.backdropFilter || cs.webkitBackdropFilter; if (bf && bf !== 'none') rec.style.backdropFilter = bf;
    if (cs.filter !== 'none') rec.style.filter = cs.filter;
    if (cs.transform && cs.transform !== 'none') { const m = /matrix\\(([^)]+)\\)/.exec(cs.transform); if (m) { const [a, b] = m[1].split(',').map(Number); const deg = Math.round(Math.atan2(b, a) * 1800 / Math.PI) / 10; if (deg) rec.style.rotation = deg; } }
    if (cs.textTransform !== 'none') rec.style.textTransform = cs.textTransform;
    if (cs.textDecorationLine !== 'none') rec.style.textDecoration = cs.textDecorationLine;
    if (text) rec.style.textAlign = cs.textAlign;
    if (cs.overflow !== 'visible') rec.style.overflow = cs.overflow;
    if (/flex|grid/.test(cs.display)) {
      const row = cs.display.includes('grid') ? false : !cs.flexDirection.startsWith('column');
      const g = parseFloat(row ? cs.columnGap : cs.rowGap);
      if (!isNaN(g)) rec.style.gap = g;
      rec.style.flexDirection = row ? 'row' : 'column';
    }
    if (cs.display.startsWith('inline') && cs.display !== 'inline-block' && cs.display !== 'inline-flex' && cs.display !== 'inline-grid') rec.style.inline = true;
    if (cs.mixBlendMode !== 'normal') rec.style.mixBlendMode = cs.mixBlendMode;
    for (const pseudo of ['::before', '::after']) { const ps = getComputedStyle(el, pseudo); if (ps.content !== 'none' && ps.mixBlendMode !== 'normal') rec.style.mixBlendMode = ps.mixBlendMode + ' (' + pseudo + ')'; }
    for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) if (index.has(a)) { rec.parent = index.get(a); break; }
    index.set(el, out.length);
    if (text) {
      const range = document.createRange(); let tb = null;
      for (const n of el.childNodes) if (n.nodeType === 3 && n.textContent.trim()) {
        range.selectNodeContents(n); const b = range.getBoundingClientRect();
        tb = tb ? { x: Math.min(tb.x, b.x), y: Math.min(tb.y, b.y), r: Math.max(tb.r, b.right), b: Math.max(tb.b, b.bottom) } : { x: b.x, y: b.y, r: b.right, b: b.bottom };
      }
      if (tb) rec.textBox = { x: tb.x, y: tb.y, w: tb.r - tb.x, h: tb.b - tb.y };
    }
    if (text) { rec.text = text.slice(0, 80); if (t < 300) { el.setAttribute('data-cmp-t', String(t)); rec.t = t++; } }
    out.push(rec);
  }
  // What is drawn on top of each element's centre? (z-order checks)
  const els = [...index.keys()];
  for (const el of els) {
    const rec = out[index.get(el)];
    if (rec.w * rec.h > 160000) continue;
    const top = document.elementFromPoint(rec.x + rec.w / 2, rec.y + rec.h / 2);
    if (!top || top === el || el.contains(top) || top.contains(el)) continue;
    for (let t = top; t && t !== document.body; t = t.parentElement) if (index.has(t) && !t.contains(el)) { rec.coveredBy = index.get(t); break; }
  }
  const bs = getComputedStyle(document.body || document.documentElement);
  let bg = srgb(bs.backgroundColor);
  if (/rgba\\(0, 0, 0, 0\\)|transparent/.test(bg)) bg = srgb(getComputedStyle(document.documentElement).backgroundColor);
  const body = { color: srgb(bs.color), background: bg, fontFamily: bs.fontFamily, fontSize: bs.fontSize, fontWeight: bs.fontWeight,
    lineHeight: bs.lineHeight, letterSpacing: bs.letterSpacing, borderRadius: '0px', opacity: bs.opacity };
  const bi = bs.backgroundImage !== 'none' ? bs.backgroundImage : getComputedStyle(document.documentElement).backgroundImage;
  if (bi && bi !== 'none') body.backgroundImage = bi.slice(0, 200);
  return { elements: out, body };
})()`;

class Cdp {
	private id = 0;
	private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
	private listeners: Array<(method: string, params: any, sessionId?: string) => void> = [];
	constructor(private ws: WebSocket) {
		ws.on("message", (raw) => {
			const msg = JSON.parse(String(raw));
			if (msg.id && this.pending.has(msg.id)) {
				const p = this.pending.get(msg.id)!; this.pending.delete(msg.id);
				msg.error ? p.reject(new Error(`${msg.error.message}${msg.error.data ? `: ${msg.error.data}` : ""}`)) : p.resolve(msg.result);
			} else if (msg.method) {
				for (const l of this.listeners) l(msg.method, msg.params, msg.sessionId);
			}
		});
	}
	send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
		const id = ++this.id;
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
		});
	}
	on(l: (method: string, params: any, sessionId?: string) => void) { this.listeners.push(l); }
	waitFor(method: string, sessionId: string, timeoutMs: number): Promise<any> {
		return new Promise((resolve) => {
			const timer = setTimeout(() => resolve(null), timeoutMs);
			this.on((m, p, s) => { if (m === method && s === sessionId) { clearTimeout(timer); resolve(p); } });
		});
	}
}

const withTimeout = <T>(p: Promise<T>, ms: number, what: string): Promise<T> =>
	Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`${what} timed out after ${ms / 1000}s`)), ms))]);

export async function renderWithCdp(chrome: string, url: string, width: number, height: number, scale: number, waitMs: number, workDir: string, opts: { times?: number[] } = {}): Promise<CdpRender> {
	const proc = spawn(chrome, [...CHROME_FLAGS, "--remote-debugging-port=0", `--user-data-dir=${path.join(workDir, "chrome-profile")}`, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
	let ws: WebSocket | undefined;
	try {
		const wsUrl = await withTimeout(new Promise<string>((resolve, reject) => {
			let buf = "";
			proc.stderr!.on("data", (d) => { buf += d; const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf); if (m) resolve(m[1]); });
			proc.on("exit", (code) => reject(new Error(`Chrome exited (${code}) before DevTools was ready: ${buf.slice(-300)}`)));
			proc.on("error", reject);
		}), 20000, "Starting Chrome");
		ws = new WebSocket(wsUrl, { perMessageDeflate: false });
		await withTimeout(new Promise((res, rej) => { ws!.once("open", res); ws!.once("error", rej); }), 10000, "Connecting to Chrome");
		const cdp = new Cdp(ws);

		const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
		const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
		const consoleErrors: string[] = [];
		const failedRequests: string[] = [];
		const requests = new Map<string, string>();
		cdp.on((method, p, s) => {
			if (s !== sessionId) return;
			if (method === "Runtime.consoleAPICalled" && p.type === "error") consoleErrors.push(p.args.map((a: any) => a.value ?? a.description ?? "").join(" ").slice(0, 300));
			if (method === "Runtime.exceptionThrown") consoleErrors.push((p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || "").slice(0, 300));
			if (method === "Network.requestWillBeSent") requests.set(p.requestId, p.request.url);
			if (method === "Network.loadingFailed" && !p.canceled) failedRequests.push(`${requests.get(p.requestId) || p.requestId} (${p.errorText})`);
			if (method === "Network.responseReceived" && p.response.status >= 400) failedRequests.push(`${p.response.url} (HTTP ${p.response.status})`);
		});
		await Promise.all(["Page.enable", "Runtime.enable", "Network.enable"].map((m) => cdp.send(m, {}, sessionId)));
		await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile: false }, sessionId);
		const loaded = cdp.waitFor("Page.loadEventFired", sessionId, 30000);
		const nav = await cdp.send("Page.navigate", { url }, sessionId);
		if (nav.errorText) throw new Error(`Could not open ${url}: ${nav.errorText}`);
		await loaded;
		await withTimeout(cdp.send("Runtime.evaluate", { expression: `document.fonts.ready.then(() => new Promise(r => setTimeout(r, ${Math.max(0, waitMs)})))`, awaitPromise: true }, sessionId), waitMs + 15000, "Waiting for fonts");

		// Animation frames first: pause every CSS animation/transition and seek it to t
		let frames: CdpRender["frames"];
		let animationsInfo: CdpRender["animations"];
		if (opts.times?.length) {
			frames = [];
			for (const t of opts.times) {
				const seek = await cdp.send("Runtime.evaluate", { expression: `(() => { const list = document.getAnimations(); for (const a of list) { a.pause(); a.currentTime = ${t * 1000}; } return list.length; })()`, returnByValue: true }, sessionId);
				await cdp.send("Runtime.evaluate", { expression: "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))", awaitPromise: true }, sessionId);
				const fs = await cdp.send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width, height, scale: 1 } }, sessionId);
				frames.push({ t, image: decodePng(Buffer.from(fs.data, "base64")), animations: seek.result?.value ?? 0 });
			}
			// What is animated on the page (target boxes are measured at rest, below)
			const list = await cdp.send("Runtime.evaluate", { returnByValue: true, expression: `(() => document.getAnimations().slice(0, 60).map((a) => {
				const t = a.effect && a.effect.target; const tm = a.effect ? a.effect.getTiming() : {};
				const kf = a.effect && a.effect.getKeyframes ? a.effect.getKeyframes() : [];
				const props = {};
				for (const k of kf) for (const [p, v] of Object.entries(k)) { if (['offset', 'computedOffset', 'easing', 'composite'].includes(p)) continue; const e = props[p] || (props[p] = { from: String(v), to: String(v), easings: [] }); e.to = String(v); e.easings.push(k.easing); }
				let sel = ''; for (let e = t; e && e.nodeType === 1 && e !== document.body && sel.split(' > ').length < 3; e = e.parentElement) sel = e.tagName.toLowerCase() + (e.id ? '#' + e.id : e.classList.length ? '.' + [...e.classList].slice(0, 2).join('.') : '') + (sel ? ' > ' + sel : '');
				if (t) t.setAttribute('data-cmp-anim', '1');
				return { name: a.animationName || a.id || 'animation', selector: sel, delay: (tm.delay || 0) / 1000, duration: (typeof tm.duration === 'number' ? tm.duration : 0) / 1000, iterations: tm.iterations, easing: tm.easing || 'linear', props };
			}))()` }, sessionId);
			animationsInfo = list.result?.value || [];
			// Rest state (end of every animation) for the regular comparison
			await cdp.send("Runtime.evaluate", { expression: "(() => { for (const a of document.getAnimations()) { try { a.finish(); } catch (e) { a.currentTime = 1e9; } } })()" }, sessionId);
			await cdp.send("Runtime.evaluate", { expression: "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))", awaitPromise: true }, sessionId);
			// Target boxes at rest (translate/scale back to their end values)
			const boxes = await cdp.send("Runtime.evaluate", { returnByValue: true, expression: "document.getAnimations().slice(0, 60).map((a) => { const t = a.effect && a.effect.target; if (!t) return null; const r = t.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; })" }, sessionId);
			(boxes.result?.value || []).forEach((b: number[] | null, i: number) => { if (b && animationsInfo![i]) Object.assign(animationsInfo![i], { x: b[0], y: b[1], w: b[2], h: b[3] }); });
		}
		const shot = await cdp.send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width, height, scale: 1 } }, sessionId);
		const image = decodePng(Buffer.from(shot.data, "base64"));

		const probe = await cdp.send("Runtime.evaluate", { expression: PROBE_SCRIPT, returnByValue: true }, sessionId);
		const elements: (DomElement & { t?: number })[] = probe.result?.value?.elements || [];
		const bodyStyle = probe.result?.value?.body;

		// Which fonts did Chrome really draw each text with?
		try {
			await cdp.send("DOM.enable", {}, sessionId);
			await cdp.send("CSS.enable", {}, sessionId);
			const { root } = await cdp.send("DOM.getDocument", { depth: 0 }, sessionId);
			const { nodeIds } = await cdp.send("DOM.querySelectorAll", { nodeId: root.nodeId, selector: "[data-cmp-t]" }, sessionId);
			const byT = new Map(elements.filter((e) => e.t !== undefined).map((e) => [e.t!, e]));
			await Promise.all((nodeIds as number[]).map(async (nodeId, k) => {
				const r = await cdp.send("CSS.getPlatformFontsForNode", { nodeId }, sessionId).catch(() => null);
				const el = byT.get(k);
				if (r && el) el.renderedFonts = (r.fonts || []).sort((a: any, b: any) => b.glyphCount - a.glyphCount).map((f: any) => f.familyName);
			}));
		} catch { /* font info is a bonus */ }
		for (const e of elements) delete e.t;

		await cdp.send("Browser.close").catch(() => {});
		return { image, frames, animations: animationsInfo, elements, bodyStyle, consoleErrors: [...new Set(consoleErrors)].slice(0, 10), failedRequests: [...new Set(failedRequests)].slice(0, 10) };
	} finally {
		try { ws?.close(); } catch { /* ignore */ }
		// Wait for Chrome to really exit so its profile folder can be removed
		if (proc.exitCode === null && proc.signalCode === null) {
			await new Promise<void>((resolve) => {
				const t = setTimeout(() => { proc.kill("SIGKILL"); resolve(); }, 3000);
				proc.once("exit", () => { clearTimeout(t); resolve(); });
			});
		}
	}
}
