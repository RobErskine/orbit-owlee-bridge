// How the bridge decides that two Owlee issues are the same bug.
//
// Owlee already groups repeat events into one issue. It splits one bug into two issues when the
// stack changes, for example when a deploy renames minified functions (SHOPEXAMPLECOM-2 and -3
// share the message "adsbygoogle.push() error: No slot size for availableWidth=0" but have the
// culprits `fp` and `gp`). So the bridge compares the error message within one app, with the
// parts that change between occurrences taken out.

export function titleKey(title: string): string {
	return title
		.toLowerCase()
		.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "#") // uuids
		.replace(/\b[0-9a-f]*\d[0-9a-f]*\b/g, (word) => (word.length >= 6 ? "#" : word)) // hashes and long hex ids
		.replace(/\d+/g, "#") // numbers: sizes, ids, line numbers, ports
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 300);
}

/** Orbit ticket identifiers in a pull request's title, body or branch, such as `SHOP-12`. */
export function ticketIdentifiers(...texts: (string | null | undefined)[]): string[] {
	const found = new Set<string>();
	for (const text of texts) {
		for (const match of (text ?? "").matchAll(/\b([a-z][a-z0-9]{0,9})-(\d{1,6})\b/gi)) {
			found.add(`${match[1].toUpperCase()}-${match[2]}`);
		}
	}
	return [...found];
}

/** The Owlee app slug of a short id: `DOCSEXAMPLECOM-4` → `docsexamplecom`. */
export function appSlug(shortId: string): string {
	return shortId.replace(/-\d+$/, "").toLowerCase();
}
