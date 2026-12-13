/**
 * Compute Sync - schema bootstrap + derived stat refreshers
 *
 * Idempotent table creation (wallet_stats, diamond_upgrades), the DiamondCut
 * data parser, and the incremental / bulk wallet_stats + provider_stats
 * recompute helpers.
 *
 * Split out of compute.ts (2026-06-17). Behavior is byte-for-byte identical to
 * the original inline code.
 */

import type { Env } from "../types";
import {
	probeWalletStatsSchema,
	dropWalletStatsTable,
	createWalletStatsTable,
	upsertWalletStats,
	clearWalletStats,
	insertAllWalletStats,
	countWalletStats,
	upsertProviderStats,
	createDiamondUpgradesTable,
	getWalletStatsAges,
	setSyncState,
} from "../db/sync";
import { getSyncStateValue } from "../db/ops";

// Decode DiamondCut((address,uint8,bytes4[])[],address,bytes) event data.
// Head: [0-32] offset to FacetCut[], [32-64] init address, [64-96] offset to init calldata.
// FacetCut[] data: length word, then per-element offsets relative to the word
// after the length; each struct is (facetAddress, action, rel offset to bytes4[]),
// selectors left-aligned in their 32-byte slots.
// Actions per EIP-2535: 0=Add, 1=Replace, 2=Remove.
const CUT_ACTIONS = ["add", "replace", "remove"] as const;

export function parseDiamondCutData(
	data: string,
): Array<{ facet: string; action: "add" | "replace" | "remove"; selectors: string[] }> {
	try {
		const hex = data.startsWith("0x") ? data.slice(2) : data;
		if (hex.length < 192) return [];
		const word = (pos: number): string => hex.slice(pos, pos + 64);

		const cutsBase = parseInt(word(0), 16) * 2;
		const cutCount = parseInt(word(cutsBase), 16);
		if (!(cutCount >= 0 && cutCount <= 256)) return [];

		const changes: Array<{
			facet: string;
			action: "add" | "replace" | "remove";
			selectors: string[];
		}> = [];
		const elemsBase = cutsBase + 64;
		for (let i = 0; i < cutCount; i++) {
			const structBase = elemsBase + parseInt(word(elemsBase + i * 64), 16) * 2;
			const facet = `0x${word(structBase).slice(24)}`;
			const action = CUT_ACTIONS[parseInt(word(structBase + 64), 16)];
			if (!action) return [];

			const selsBase = structBase + parseInt(word(structBase + 128), 16) * 2;
			const selCount = parseInt(word(selsBase), 16);
			if (
				!(selCount >= 0 && selCount <= 1024) ||
				selsBase + 64 + selCount * 64 > hex.length
			)
				return [];
			const selectors: string[] = [];
			for (let s = 0; s < selCount; s++) {
				selectors.push(`0x${word(selsBase + 64 + s * 64).slice(0, 8)}`);
			}
			changes.push({ facet, action, selectors });
		}
		return changes;
	} catch {
		return [];
	}
}

export async function ensureWalletStatsSchema(env: Env): Promise<void> {
	try {
		await probeWalletStatsSchema(env.DB);
	} catch {
		await dropWalletStatsTable(env.DB);
		await createWalletStatsTable(env.DB);
		console.log("[sync] Recreated wallet_stats with canonical schema");
	}
}

/**
 * A wallet with at least this many sessions is recounted at most once per
 * BIG_WALLET_REFRESH_SECS. A recount reads every session the wallet ever opened,
 * and one consumer wallet on the network opens a session most minutes with more
 * than 300k behind it: recounting it on every tick that touched it read about
 * 3 billion rows a week (measured 2026-12-13), the largest reader on the database.
 */
export const BIG_WALLET_SESSIONS = 2000;
export const BIG_WALLET_REFRESH_SECS = 900;
/** sync_state key: the big wallets a tick touched and held back, as a JSON array. */
export const WALLET_STATS_PENDING_KEY = "wallet_stats_pending";

/**
 * Recount the stats of every wallet a tick touched, and of every big wallet an
 * earlier tick held back. A wallet below BIG_WALLET_SESSIONS, or one with no
 * stats row yet, is recounted at once, as before. A big wallet recounted less
 * than BIG_WALLET_REFRESH_SECS ago is held: it joins the pending list and is
 * recounted by the first tick after its window, whether or not that tick touched
 * it, so its last change lands within one window of happening. Call it on every
 * tick, with an empty list when nothing changed, so the pending list drains.
 * Fails open: an unreadable age or pending list recounts the wallets it has.
 */
export async function refreshWalletStats(
	env: Env,
	wallets: string[],
	now: number = Math.floor(Date.now() / 1000),
): Promise<void> {
	// A failed read means the list is unknown: hold nothing and write nothing this
	// tick, so a stored list is never overwritten. A value that is not a JSON list
	// is replaced by this tick's list.
	let pending: string[] = [];
	let readFailed = false;
	let unreadable = false;
	let raw: string | undefined;
	try {
		raw = (await getSyncStateValue(env.DB, WALLET_STATS_PENDING_KEY))?.value;
	} catch {
		readFailed = true;
	}
	if (raw) {
		try {
			const parsed: unknown = JSON.parse(raw);
			if (Array.isArray(parsed)) {
				pending = parsed.filter((w): w is string => typeof w === "string" && w !== "");
			} else unreadable = true;
		} catch {
			unreadable = true;
		}
	}
	const all = [...new Set([...wallets, ...pending])];
	if (!all.length) return;

	const ages = new Map<string, { total: number; updatedAt: number | null }>();
	if (!readFailed) {
		try {
			for (const r of await getWalletStatsAges(env.DB, all)) {
				ages.set(r.wallet, {
					total: Number(r.total_sessions) || 0,
					updatedAt: r.updated_at,
				});
			}
		} catch {}
	}

	const held: string[] = [];
	for (const w of all) {
		const age = ages.get(w);
		if (
			age &&
			age.total >= BIG_WALLET_SESSIONS &&
			age.updatedAt !== null &&
			now - age.updatedAt < BIG_WALLET_REFRESH_SECS
		) {
			held.push(w);
			continue;
		}
		try {
			await upsertWalletStats(env.DB, now, w);
		} catch {}
	}

	held.sort();
	const unchanged =
		held.length === pending.length && held.every((w) => pending.includes(w));
	if (!readFailed && (!unchanged || unreadable)) {
		try {
			await setSyncState(env.DB, WALLET_STATS_PENDING_KEY, JSON.stringify(held));
		} catch {}
	}
}

export async function rebuildAllWalletStats(env: Env): Promise<void> {
	const now = Math.floor(Date.now() / 1000);
	try {
		await clearWalletStats(env.DB);
		await insertAllWalletStats(env.DB, now);
		const count = await countWalletStats(env.DB);
		console.log(`[sync] Rebuilt wallet_stats for ${count?.c || 0} wallets (bulk SQL)`);
	} catch (e) {
		console.error("[sync] rebuildAllWalletStats failed:", e);
	}
}

export async function refreshProviderStats(
	env: Env,
	pairs: Array<{ provider: string; model_id: string }>,
): Promise<void> {
	for (const { provider, model_id } of pairs) {
		try {
			await upsertProviderStats(
				env.DB,
				Math.floor(Date.now() / 1000),
				provider,
				model_id,
			);
		} catch {}
	}
}

export async function ensureDiamondUpgradesTable(env: Env): Promise<void> {
	try {
		await createDiamondUpgradesTable(env.DB);
	} catch {}
}
