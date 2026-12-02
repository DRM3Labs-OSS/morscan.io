/**
 * Builder subnet metadata (logo, website, name) is written by whoever
 * administers the subnet on chain, so the builder pages treat it as untrusted:
 * a logo or website is accepted only over https, `img` and `a` elements that
 * carry it are built with the DOM (the logo's retry is an addEventListener,
 * never an inline handler), and a value that lands in an attribute string goes
 * through escAttr, which escapes both quote characters.
 *
 * The kit is read from src/ui/partials/subnet-safe.html and run against a
 * small fake DOM that records every attribute, so the assertions run the
 * SHIPPED code.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const root = (p: string) => fileURLToPath(new URL(`../../${p}`, import.meta.url));
const read = (p: string) => readFileSync(root(p), "utf8");

class FakeEl {
	tagName: string;
	attrs = new Map<string, string>();
	listeners: Record<string, Array<() => void>> = {};
	textContent = "";
	removed = false;
	replacedWith: FakeEl | null = null;
	constructor(tag: string) {
		this.tagName = tag.toUpperCase();
	}
	setAttribute(n: string, v: unknown) {
		this.attrs.set(n.toLowerCase(), String(v));
	}
	getAttribute(n: string) {
		return this.attrs.get(n) ?? null;
	}
	getAttributeNames() {
		return [...this.attrs.keys()];
	}
	addEventListener(t: string, fn: () => void) {
		this.listeners[t] = this.listeners[t] || [];
		this.listeners[t].push(fn);
	}
	remove() {
		this.removed = true;
	}
	replaceWith(el: FakeEl) {
		this.replacedWith = el;
	}
	fire(t: string) {
		for (const fn of this.listeners[t] || []) fn.call(this);
	}
}

interface Kit {
	escAttr(s: unknown): string;
	httpsUrl(u: unknown): string;
	logoImg(
		url: unknown,
		cls: string,
		retries: number,
		delayMs: number,
		giveUp?: (img: FakeEl) => void,
	): FakeEl | null;
	extLink(url: unknown, text: string, cls?: string): FakeEl | null;
	addrLink(base: string, addr: unknown): FakeEl | null;
}

function loadKit(): Kit {
	const m = read("src/ui/partials/subnet-safe.html").match(
		/<script id="subnet-safe">([\s\S]*?)<\/script>/,
	);
	if (!m) throw new Error("subnet-safe script not found");
	const win: Record<string, unknown> = {};
	const doc = { createElement: (t: string) => new FakeEl(t) };
	new Function("window", "document", m[1])(win, doc);
	return win.MorscanSafe as Kit;
}

const kit = loadKit();
const QUOTED_LOGO = 'https://cdn.example/logo.png" onerror="alert(1)" x="';

describe("escAttr", () => {
	it("escapes both quotes and the markup characters", () => {
		expect(kit.escAttr(`a"b'c<d>e&f`)).toBe("a&quot;b&#39;c&lt;d&gt;e&amp;f");
	});
	it("turns null and undefined into an empty string", () => {
		expect(kit.escAttr(null)).toBe("");
		expect(kit.escAttr(undefined)).toBe("");
	});
});

describe("httpsUrl", () => {
	it("accepts an https URL as written", () => {
		expect(kit.httpsUrl(" https://mor.org/x.png ")).toBe("https://mor.org/x.png");
	});
	it.each([
		"http://mor.org",
		"Http://www.example.ai",
		"javascript:alert(1)",
		"JaVaScRiPt:alert(1)",
		"data:image/svg+xml,<svg onload=alert(1)>",
		"ipfs://bafy",
		'x" onerror="alert(1)',
		"//mor.org/x.png",
		"",
		null,
	])("refuses %s", (u) => {
		expect(kit.httpsUrl(u)).toBe("");
	});
});

describe("logoImg", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("a subnet logo that holds a quote adds no attribute", () => {
		const img = kit.logoImg(QUOTED_LOGO, "subnet-logo", 3, 1000);
		expect(img).not.toBeNull();
		expect(img?.getAttributeNames().sort()).toEqual(
			["alt", "class", "decoding", "loading", "src"].sort(),
		);
		expect(img?.getAttribute("src")).toBe(QUOTED_LOGO);
		expect(img?.getAttribute("class")).toBe("subnet-logo");
	});

	it("builds nothing for a logo that is not https", () => {
		expect(kit.logoImg('x" onerror="alert(1)', "subnet-logo", 3, 1000)).toBeNull();
		expect(kit.logoImg("http://cdn.example/logo.png", "subnet-logo", 3, 1000)).toBeNull();
	});

	it("retries through addEventListener with a growing delay, then removes itself", () => {
		const img = kit.logoImg("https://cdn.example/l.png", "subnet-logo", 3, 1000) as FakeEl;
		expect(img.listeners.error).toHaveLength(1);
		const seen: string[] = [];
		let prev = img.getAttribute("src");
		for (const wait of [1000, 2000, 3000]) {
			img.fire("error");
			vi.advanceTimersByTime(wait - 1);
			expect(img.getAttribute("src")).toBe(prev);
			vi.advanceTimersByTime(1);
			prev = img.getAttribute("src");
			seen.push(prev as string);
		}
		expect(seen).toEqual([
			"https://cdn.example/l.png?r=1",
			"https://cdn.example/l.png?r=2",
			"https://cdn.example/l.png?r=3",
		]);
		expect(img.removed).toBe(false);
		img.fire("error");
		expect(img.removed).toBe(true);
	});

	it("appends the retry counter with & when the URL has a query, and calls giveUp", () => {
		const gaveUp: FakeEl[] = [];
		const img = kit.logoImg("https://cdn.example/l.png?v=2", "p", 1, 600, (el) =>
			gaveUp.push(el),
		) as FakeEl;
		img.fire("error");
		vi.advanceTimersByTime(600);
		expect(img.getAttribute("src")).toBe("https://cdn.example/l.png?v=2&r=1");
		img.fire("error");
		expect(gaveUp).toEqual([img]);
		expect(img.removed).toBe(false);
	});
});

describe("extLink and addrLink", () => {
	it("builds a website link only for https, with the text as text", () => {
		expect(kit.extLink("javascript:alert(1)", "x")).toBeNull();
		expect(kit.extLink("http://mor.org", "x")).toBeNull();
		const a = kit.extLink('https://mor.org/"><img src=x onerror=alert(1)>', "<b>site</b>", "lnk") as FakeEl;
		expect(a.getAttributeNames().sort()).toEqual(["class", "href", "rel", "target"]);
		expect(a.getAttribute("href")).toBe('https://mor.org/"><img src=x onerror=alert(1)>');
		expect(a.getAttribute("rel")).toBe("noopener");
		expect(a.textContent).toBe("<b>site</b>");
	});

	it("links an address to the explorer and refuses anything else", () => {
		const base = "https://basescan.org/address/";
		const addr = "0x58a17ebde659f734f45aeeb31682f9e11d2690c6";
		const a = kit.addrLink(base, addr) as FakeEl;
		expect(a.getAttribute("href")).toBe(base + addr);
		expect(a.textContent).toBe(addr);
		expect(kit.addrLink(base, `${addr}" onclick="alert(1)`)).toBeNull();
		expect(kit.addrLink(base, "")).toBeNull();
	});
});

describe("the builder pages use the kit", () => {
	const pages = ["src/ui/pages/builder.html", "src/ui/pages/builder-subnet.html"];

	it.each(pages)("%s builds no logo or link from a string", (p) => {
		const src = read(p);
		expect(src).toContain("window.MorscanSafe");
		expect(src).not.toMatch(/onerror=/);
		expect(src).not.toMatch(/data-src=/);
		expect(src).not.toMatch(/escHtml\(s\.metadata(Logo|Url)\)/);
		expect(src).not.toMatch(/\$\{(s\.admin|s\.claimAdmin)\}/);
		// escHtml (textContent then innerHTML) leaves quotes alone: never inside an attribute.
		expect(src).not.toMatch(/="[^"]*' \+ escHtml\(/);
	});

	it("both builder page handlers load the kit before the page script", () => {
		const h = read("src/handlers/ui/builder.ts");
		expect(h).toMatch(/import subnetSafe from "\.\.\/\.\.\/ui\/partials\/subnet-safe\.html"/);
		expect(h.match(/subnetSafe as string/g)?.length).toBe(2);
	});
});
