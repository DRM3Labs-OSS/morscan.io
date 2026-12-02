/**
 * Subnet metadata enters the database from two doors: the on-chain
 * subnetsMetadata read (parseSubnetMetadata) and the Morpheus Dashboard's
 * Goldsky list (goldskyRow). Both accept a logo or website only when
 * `new URL(u).protocol` is `https:`; anything else is stored as empty. The
 * Goldsky door also takes a subnet id and an admin only in their on-chain form.
 */

import { describe, expect, it } from "vitest";
import { goldskyRow } from "../../src/sync/builder-discovery";
import { parseSubnetMetadata } from "../../src/sync/builder-parsers-decode";
import { httpsUrl } from "../../src/utils/https-url";
import { encode, uint, utf8 } from "./_helpers";

/** ABI-encode four dynamic strings, the subnetsMetadata return layout. */
function metadata(name: string, description: string, url: string, logo: string): string {
	const parts = [name, description, url, logo].map(utf8);
	const offsets: string[] = [];
	const tail: string[] = [];
	let at = 4 * 32;
	for (const p of parts) {
		offsets.push(uint(at));
		tail.push(p.lenWord, p.dataHex);
		at += 32 + p.dataHex.length / 2;
	}
	return encode(...offsets, ...tail);
}

describe("httpsUrl", () => {
	it("keeps an https URL as written, trimmed", () => {
		expect(httpsUrl(" https://mor.org/logo.png ")).toBe("https://mor.org/logo.png");
	});
	it.each([
		"http://mor.org",
		"Http://www.example.ai",
		"javascript:alert(1)",
		"data:image/png;base64,AAAA",
		"ipfs://bafy",
		'x" onerror="alert(1)',
		"",
		undefined,
	])("refuses %s", (u) => {
		expect(httpsUrl(u)).toBe("");
	});
});

describe("parseSubnetMetadata (on-chain door)", () => {
	it("keeps https url and logo", () => {
		expect(
			parseSubnetMetadata(metadata("N", "D", "https://mor.org", "https://mor.org/l.png")),
		).toEqual({ name: "N", description: "D", url: "https://mor.org", logo: "https://mor.org/l.png" });
	});

	it("stores a logo that is not https, or a javascript: website, as empty", () => {
		const r = parseSubnetMetadata(
			metadata("N", "D", "javascript:alert(1)", 'x" onerror="alert(1)'),
		);
		expect(r).toEqual({ name: "N", description: "D", url: "", logo: "" });
	});

	it("drops an http website", () => {
		expect(parseSubnetMetadata(metadata("N", "", "http://mor.org", "")).url).toBe("");
	});
});

describe("goldskyRow (Dashboard door)", () => {
	const id = `0x${"ab".repeat(32)}`;
	const admin = `0x${"cd".repeat(20)}`;
	const base = { id, name: "S", admin, website: "https://s.example", image: "https://s.example/i.png" };

	it("maps a project and keeps https website and image", () => {
		const r = goldskyRow(base);
		expect(r?.subnetId).toBe(id);
		expect(r?.admin).toBe(admin);
		expect(r?.website).toBe("https://s.example");
		expect(r?.image).toBe("https://s.example/i.png");
	});

	it("stores a website or image that is not https as empty", () => {
		const r = goldskyRow({ ...base, website: "javascript:alert(1)", image: "http://s.example/i.png" });
		expect(r?.website).toBe("");
		expect(r?.image).toBe("");
	});

	it("skips a project whose id is not a bytes32", () => {
		expect(goldskyRow({ ...base, id: "0x';alert(1);'" })).toBeNull();
		expect(goldskyRow({ ...base, id: "" })).toBeNull();
	});

	it("leaves the admin empty when it is not an address", () => {
		expect(goldskyRow({ ...base, admin: `${admin}<img src=x onerror=alert(1)>` })?.admin).toBe("");
	});
});
