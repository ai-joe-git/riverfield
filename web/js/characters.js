// Characters: every named character the studio knows, in one library organised by series.
//  - MiniMax-H3 classification corpus: which characters and real actors H3 renders (good /
//    on the fence / not usable), with the clip and a prompt scaffold.
//  - South Park show assets: character models and location models, reference use only.
// Sources: /api/known-characters and /api/south-park (both local, out/ only).
import { el, icon, masonry, debounce, api, toast } from "./util.js";

const STATUS_LABEL = { good: "renders", onthefence: "on the fence", bad: "not usable", asset: "show asset" };
const STATUS_CLASS = { good: "lime", onthefence: "", bad: "dark", asset: "violet" };
const FILTERS = [["good", "H3 renders"], ["onthefence", "On the fence"], ["bad", "Not usable"], ["asset", "Show assets"], ["all", "All"]];

let library = null;   // merged once per page session
const PAGE = 150;                    // cards drawn at once; "Show more" grows it
const state = { status: "good", query: "", franchise: "", limit: PAGE };

const initials = (name) => name.split(/\s+/).slice(0, 2).map((w) => w[0] || "").join("").toUpperCase();
const copy = (text, label = "Copied") =>
  navigator.clipboard?.writeText(text).then(() => toast(label), () => toast("Clipboard refused", { error: true }));

/** The Director scaffold for a show asset (the H3 corpus carries its own). */
function assetPrompt(asset, kind) {
  const style = "2D cut-out animation, flat colours, thick black outlines, simple shapes, no gradients";
  if (kind === "location") {
    return `environment: <Environment 1> is ${asset.name} from South Park — ${style}.\n` +
      `integrated_multimodal_description: [Shot 1] <style> <shot size> set in <Environment 1>; <action of the characters>; <camera move>.\n` +
      `overall_soundscape: <ambience and action sound>.\nnon_diegetic_music: N/A`;
  }
  return `subject: <Subject 1> is ${asset.name} from South Park — ${style}.\n` +
    `integrated_multimodal_description: [Shot 1] <style> <shot size> of <Subject 1> <action>; <camera move>; <set>.\n` +
    `overall_soundscape: <ambience and action sound>.\nnon_diegetic_music: N/A`;
}

function statusBadge(status) {
  return el("span", { class: `tag ${STATUS_CLASS[status] ?? ""}`.trim() }, STATUS_LABEL[status] ?? status);
}

function tile(entry, open) {
  const art = entry.poster
    ? el("img", { src: entry.poster, alt: entry.name, loading: "lazy", decoding: "async",
      style: { width: "100%", display: "block", aspectRatio: "16 / 9", objectFit: entry.kind === "location" ? "cover" : "contain", background: "#15151a" } })
    : el("div", { style: { width: "100%", aspectRatio: "16 / 9", display: "grid", placeItems: "center",
      background: "linear-gradient(135deg,#1b1b1f,#26262c)", color: "#8a8a95", fontWeight: "700", letterSpacing: "2px" } },
      initials(entry.name));
  const node = el("div", { class: "m-item", role: "button", tabindex: "0", "aria-label": `${entry.name}, ${entry.franchise}` },
    art,
    el("div", { class: "cap", style: { padding: "9px 11px 11px", display: "grid", gap: "2px" } },
      el("span", { style: { fontWeight: "600", fontSize: "13.5px" } }, entry.name),
      el("span", { class: "dim", style: { fontSize: "12px" } }, entry.actor || entry.kind),
      el("span", { style: { display: "flex", gap: "6px", alignItems: "center", fontSize: "11.5px", opacity: ".85", flexWrap: "wrap" } },
        el("span", {}, entry.franchise), statusBadge(entry.status))));
  const go = () => open(entry);
  node.addEventListener("click", go);
  node.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go(); } });
  return node;
}

function openEntry(entry) {
  const dialog = el("dialog", { style: { maxWidth: "min(1000px, 95vw)", width: "100%", padding: "0", border: "0",
    borderRadius: "14px", background: "#101014", color: "inherit", overflow: "hidden" } });
  const close = () => dialog.close();
  const head = el("div", { style: { display: "flex", justifyContent: "space-between", gap: "12px", alignItems: "flex-start", padding: "16px 18px 8px" } },
    el("div", { style: { display: "grid", gap: "3px", minWidth: "0" } },
      el("div", { style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" } },
        el("h3", { style: { margin: "0", fontSize: "19px", overflowWrap: "anywhere" } }, entry.name), statusBadge(entry.status)),
      el("div", { class: "dim", style: { fontSize: "13px" } },
        [entry.actor, entry.franchise, entry.added ? `added ${entry.added}` : ""].filter(Boolean).join(" · "))),
    el("button", { class: "btn ghost", type: "button", onclick: close, "aria-label": "Close" }, icon("x")));

  const stage = entry.clip
    ? el("video", { src: entry.clip, poster: entry.poster || undefined, controls: "true", loop: "true", playsinline: "true",
      preload: "metadata", style: { width: "100%", display: "block", background: "#000", maxHeight: "58vh" } })
    : entry.full
      ? el("div", { style: { display: "grid", placeItems: "center", background: "#08080b", padding: "8px" } },
          el("img", { src: entry.full, alt: entry.name, style: { maxWidth: "100%", maxHeight: "60vh", objectFit: "contain" } }))
      : el("div", { style: { padding: "28px 18px", textAlign: "center", color: "#8a8a95" } },
          "No picture imported for this character — it is listed so a prompt never promises it.");

  const prompt = el("pre", { style: { margin: "0", padding: "12px 14px", background: "#15151a", borderRadius: "10px",
    fontSize: "12.5px", lineHeight: "1.5", whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: "28vh", overflow: "auto" } },
    entry.prompt || "");
  const body = el("div", { style: { display: "grid", gap: "12px" } }, stage,
    el("div", { style: { display: "grid", gap: "6px", padding: "0 18px" } },
      el("div", { class: "dim", style: { fontSize: "11px", textTransform: "uppercase", letterSpacing: "1px" } }, "Director prompt scaffold"), prompt),
    el("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap", padding: "6px 18px 18px" } },
      el("button", { class: "btn lime", type: "button", onclick: () => copy(entry.prompt || "", "Prompt copied") }, icon("file"), "Copy prompt"),
      entry.clip ? el("a", { class: "btn ghost", href: entry.clip, target: "_blank", rel: "noreferrer" }, icon("video"), "Open clip") : null,
      entry.full ? el("a", { class: "btn ghost", href: entry.full, target: "_blank", rel: "noreferrer" }, icon("image"), "Open full size") : null,
      el("button", { class: "btn ghost", type: "button", onclick: close }, "Close")));
  dialog.append(head, body);
  dialog.addEventListener("close", () => dialog.remove());
  dialog.addEventListener("click", (e) => { if (e.target === dialog) close(); });
  document.body.append(dialog);
  dialog.showModal();
}

/** Both sources become one row shape: poster/clip/full are ready-to-use URLs. */
function merge(h3, sp) {
  const rows = [];
  for (const c of h3?.characters ?? []) {
    rows.push({
      id: `h3:${c.id}`, name: c.name, actor: c.actor, franchise: c.franchise, status: c.status,
      kind: "character", added: c.added, prompt: c.prompt,
      poster: c.media?.[0]?.poster ? `/api/known-characters/${c.media[0].poster}` : null,
      clip: c.media?.[0]?.clip ? `/api/known-characters/${c.media[0].clip}` : null,
      full: null,
    });
  }
  for (const a of sp?.assets ?? []) {
    const location = a.folder === "location-models";
    rows.push({
      id: `sp:${a.id}`, name: a.name, actor: location ? "Location model" : "Character model",
      franchise: "South Park", status: "asset", kind: location ? "location" : "character", added: null,
      prompt: assetPrompt(a, location ? "location" : "character"),
      poster: a.thumb ? `/api/south-park/${a.thumb}` : null,
      clip: null,
      full: a.file ? `/api/south-park/${a.file}` : null,
    });
  }
  return rows;
}

function controls(onChange) {
  const counts = (library ?? []).reduce((acc, e) => ({ ...acc, [e.status]: (acc[e.status] ?? 0) + 1 }), {});
  const pills = [];
  const row = el("div", { class: "pills" }, ...FILTERS.map(([id, label]) => {
    const button = el("button", { type: "button", onclick: () => { state.status = id; onChange(); } },
      id === "all" ? `${label} · ${(library ?? []).length}` : `${label} · ${counts[id] ?? 0}`);
    pills.push([id, button]);
    return button;
  }));
  const search = el("input", { type: "search", placeholder: "Character, actor or series…", value: state.query,
    "aria-label": "Search characters", style: { minWidth: "240px", flex: "1 1 240px" } });
  search.addEventListener("input", debounce(() => { state.query = search.value.trim(); onChange(); }, 160));
  // the series selector is the organiser: every franchise with its count, busiest first
  const franchises = [...(library ?? []).reduce((m, e) => m.set(e.franchise, (m.get(e.franchise) ?? 0) + 1), new Map())]
    .sort((a, b) => b[1] - a[1]).slice(0, 200);
  const select = el("select", { "aria-label": "Series", style: { minWidth: "200px" } },
    el("option", { value: "" }, "All series"),
    ...franchises.map(([name, n]) => el("option", { value: name, selected: state.franchise === name ? "selected" : null }, `${name} · ${n}`)));
  select.addEventListener("change", () => { state.franchise = select.value; onChange(); });
  const node = el("div", { style: { display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap", marginBottom: "16px" } }, row, search, select);
  const sync = () => { for (const [id, button] of pills) button.setAttribute("aria-pressed", String(state.status === id)); };
  return { node, sync };
}

export function charactersView() {
  const head = el("div", { class: "sec-head", style: { marginTop: "6px" } });
  const controlsHost = el("div");
  const results = el("div");
  let syncPills = () => {};

  let lastKey = "";
  const draw = () => {
    if (!library) return;
    syncPills();
    const key = `${state.status}|${state.franchise}|${state.query}`;
    if (key !== lastKey) { lastKey = key; state.limit = PAGE; }
    const needle = state.query.toLowerCase();
    const rows = library.filter((e) =>
      (state.status === "all" || e.status === state.status) &&
      (!state.franchise || e.franchise === state.franchise) &&
      (!needle || `${e.name} ${e.actor} ${e.franchise}`.toLowerCase().includes(needle)));
    if (!rows.length) {
      results.replaceChildren(el("div", { class: "empty" }, "Nothing matches. Clear the search or pick another status."));
      return;
    }
    // Draw a page at a time: thousands of cards at once are what made the page heavy.
    const shown = rows.slice(0, state.limit);
    const rest = rows.length - shown.length;
    const grid = el("div");
    masonry(grid, shown.map((e) => tile(e, openEntry)), { min: 232 });
    results.replaceChildren(
      el("div", { class: "dim", style: { margin: "0 0 10px", fontSize: "12.5px" } },
        `${shown.length} of ${rows.length} · ${state.franchise || "all series"}${state.status === "all" ? "" : ` · ${STATUS_LABEL[state.status]}`}`),
      grid,
      rest > 0 ? el("button", { class: "btn ghost", type: "button", style: { marginTop: "14px" },
        onclick: () => { state.limit += PAGE; draw(); } },
        icon("plus"), `Show ${Math.min(PAGE, rest)} more · ${rest} left`) : null);
  };

  Promise.allSettled([api("/api/known-characters"), api("/api/south-park")]).then(([h3, sp]) => {
    const known = h3.status === "fulfilled" ? h3.value : null;
    const show = sp.status === "fulfilled" ? sp.value : null;
    library = merge(known, show);
    if (!known && !show) {
      head.replaceChildren(el("div", {}, el("h2", { class: "display", style: { fontSize: "34px" } }, "Characters"),
        el("p", {}, "No library is imported yet. Run ",
          el("code", {}, "scripts/import-known-characters.py"), " and ",
          el("code", {}, "scripts/import-southpark-assets.py"), " on this machine, then reload.")));
      return;
    }
    const series = new Set(library.map((e) => e.franchise)).size;
    head.replaceChildren(el("div", {},
      el("h2", { class: "display", style: { fontSize: "34px" } }, "Characters"),
      el("p", {}, `${library.length} entries across ${series} series · `,
        el("span", { class: "dim" }, "H3 classification corpus and South Park show assets, face still, clip or plate and a prompt scaffold"))));
    const built = controls(draw);
    syncPills = built.sync;
    controlsHost.replaceChildren(built.node);
    draw();
  });

  return { node: el("div", { class: "page" }, head, controlsHost, results), active: "characters", dispose: () => {} };
}
