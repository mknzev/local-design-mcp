
const { JSDOM } = require('jsdom');
const axeCore = require('axe-core');
const html = "<img src=\"photo.jpg\">";
const fullHtml = html.includes('<html') ? html : '<!DOCTYPE html><html lang="en"><head><title>Test</title></head><body>' + html + '</body></html>';
const dom = new JSDOM(fullHtml, { runScripts: 'dangerously', pretendToBeVisual: true, url: 'http://localhost' });
const s = dom.window.document.createElement('script');
s.textContent = axeCore.source;
dom.window.document.head.appendChild(s);
dom.window.axe.run(dom.window.document, { rules: { 'color-contrast': { enabled: false }, 'color-contrast-enhanced': { enabled: false }, 'link-in-text-block': { enabled: false } } }).then(results => {
	dom.window.close();
	console.log(JSON.stringify({ violations: results.violations.map(v => ({ id: v.id, impact: v.impact, nodes: v.nodes.length })), passes: results.passes.length }));
}).catch(err => { dom.window.close(); console.log(JSON.stringify({ error: err.message })); });
