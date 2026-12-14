// Pure Library presentation rules, kept outside the DOM so they can be regression-tested.
// A generation entry belongs to a production when the History record carries an explicit
// production scope or a Studio request key. Filenames and app names are never used.
export function productionGeneration(entry) {
  return Boolean(
    entry?.production?.productionId
    || (typeof entry?.lineage?.production === "string" && entry.lineage.production)
    || entry?.lineage?.productions?.length
    || /^run:studio-/.test(String(entry?.requestKey || ""))
  );
}

/** One row per delivered episode. A later delivery replaces an older row for the same episode. */
export function uniqueDeliveries(episodes) {
  const byEpisode = new Map();
  for (const row of episodes || []) {
    if (row?.exists === false) continue;
    const key = `${row.productionId || ""}:${row.episodeId || row.studioId || ""}`;
    const previous = byEpisode.get(key);
    if (!previous || Date.parse(row.deliveredAt || 0) >= Date.parse(previous.deliveredAt || 0)) byEpisode.set(key, row);
  }
  return [...byEpisode.values()].sort((a, b) => Date.parse(b.deliveredAt || 0) - Date.parse(a.deliveredAt || 0));
}
