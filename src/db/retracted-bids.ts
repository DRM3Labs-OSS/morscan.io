/**
 * The retracted-bid list for /mor/v1/all, read again only when it can have
 * changed.
 *
 * Returns exactly what
 *   SELECT b.*, m.name as model_name, m.tags as model_tags FROM bids b
 *   LEFT JOIN models m ON b.model_id = m.model_id
 *   WHERE b.deleted_at > 0 ORDER BY b.deleted_at DESC
 * returns, without reading every retracted bid on every build.
 *
 * How the bid rows are known to be unchanged. Bids are written in two ways
 * only: an INSERT OR REPLACE (a posted bid, a discovered bid), which takes a
 * rowid above every rowid in the table, and an UPDATE that sets deleted_at on
 * bids whose deleted_at is 0, which takes bids out of the live set. Nothing
 * deletes a bid. So the retracted rows are the same while the newest rowid and
 * the number of live bids are the same. The caller passes the live count it
 * has already read; this module reads the newest rowid (one row) before the
 * list, so a write between the two reads only makes the next build read again.
 * A list older than RETRACTED_MAX_AGE_MS is read again whatever the token says,
 * which bounds any write made outside the worker.
 *
 * The model name and tags are joined here from one read of `models`, on every
 * build, so a renamed model shows at once, as with the SQL join.
 */

/** A retracted bid row: every bids column, then model_name and model_tags. */
export type RetractedBidRow = Record<string, unknown>;

/** The longest a stored retracted list is served before it is read again. */
export const RETRACTED_MAX_AGE_MS = 15 * 60_000;

interface Stored {
	token: string;
	readAt: number;
	bids: Record<string, unknown>[];
}

let stored: Stored | null = null;

/** Forget the stored list (tests, and an operator who edits bids by hand). */
export function resetRetractedBidsCache(): void {
	stored = null;
}

/** The retracted bids, newest deletion first, joined with model name and tags. */
export async function getRetractedBidsCached(
	db: D1Database,
	liveBidCount: number,
	nowMs: number = Date.now(),
): Promise<RetractedBidRow[]> {
	const [top, models] = await Promise.all([
		db.prepare("SELECT MAX(rowid) AS r FROM bids").first<{ r: number | null }>(),
		db
			.prepare("SELECT model_id, name, tags FROM models")
			.all<{ model_id: string | null; name: unknown; tags: unknown }>(),
	]);
	const token = `${top?.r ?? 0}:${liveBidCount}`;
	if (
		!stored ||
		stored.token !== token ||
		nowMs - stored.readAt >= RETRACTED_MAX_AGE_MS
	) {
		const r = await db
			.prepare("SELECT * FROM bids WHERE deleted_at > 0 ORDER BY deleted_at DESC")
			.all<Record<string, unknown>>();
		stored = { token, readAt: nowMs, bids: r.results ?? [] };
	}

	const byId = new Map<string, { name: unknown; tags: unknown }>();
	for (const m of models.results ?? []) {
		if (m.model_id !== null) byId.set(m.model_id, { name: m.name, tags: m.tags });
	}
	return stored.bids.map((b) => {
		const id = b.model_id;
		const m = typeof id === "string" ? byId.get(id) : undefined;
		return { ...b, model_name: m ? m.name : null, model_tags: m ? m.tags : null };
	});
}
