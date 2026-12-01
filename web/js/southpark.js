// South Park show assets: the imported character models and location models, organised as a
// reference library for episode work. Data and pictures come from /api/south-park
// (out/south-park, local only; the wiki asks for reference use, not training).
import { el, icon, masonry, debounce, api, toast } from "./util.js";

const CATEGORIES = [["all", "All"], ["character-models", "Characters"], ["location-models", "Locations"]];
const mediaUrl = (rel) => `/api/south-park/${rel}`;

let index = null;
const state = { folder: "all", query: "" };

const copy = (text, label = "Copied") =>
  navigator.clipboard?.writeText(text).then(() => toast(label), () => toast("Clipboard refused", { error: true }));

/** The Director scaffold for one asset: a character subject or an environment. */
function scaffold(asset) {
  if (asset.folder === "location-models") {
    return `environment: <Environment 1> is ${asset.name} from South Park — 2D cut-out animation, flat colours, thick black outlines, simple shapes, no gradients.\n` +
      `integrated_multimodal_description: [Shot 1] <style> <shot size> set in <Environment 1>; <action of the characters>; <camera move>.\n` +
      `overall_soundscape: <ambience and action sound>.\nnon_diegetic_music: N/A`;
  }
  return `subject: <Subject 1> is ${asset.name} from South Park — 2D cut-out animation, flat colours, thick black outlines, simple shapes, no gradients.\n` +
    `integrated_multimodal_description: [Shot 1] <style> <shot size> of <Subject 1> <action>; <camera move>; <set>.\n` +
    `overall_soundscape: <ambience and action sound>.\nnon_diegetic_music: N/A`;
}

function tile(asset, open) {
  const thumb = asset.thumb ? mediaUrl(asset.thumb) : mediaUrl(asset.file);
  const node = el("div", { class: "m-item", role: "button", tabindex: "0", "aria-label": asset.name },
    el("img", { src: thumb, alt: asset.name, loading: "lazy", decoding: "async",
      style: { width: "100%", display: "block", aspectRatio: "4 / 3", objectFit: "contain", background: "#15151a" } }),
    el("div", { class: "cap", style: { padding: "8px 10px 10px", display: "grid", gap: "2px" } },
      el("span", { style: { fontWeight: "600", fontSize: "13px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, asset.name),
      el("span", { class: "dim", style: { fontSize: "11.5px" } },
        asset.folder === "location-models" ? "Location" : "Character",
        asset.width ? ` · ${asset.width}×${asset.height}` : "")));
  const go = () => open(asset);
  node.addEventListener("click", go);
  node.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go(); } });
  return node;
}

function openAsset(asset) {
  const dialog = el("dialog", { style: { maxWidth: "min(1100px, 96vw)", width: "100%", padding: "0", border: "0",
    borderRadius: "14px", background: "#101014", color: "inherit", overflow: "hidden" } });
  const close = () => dialog.close();
  const head = el("div", { style: { display: "flex", justifyContent: "space-between", gap: "12px", alignItems: "flex-start", padding: "16px 18px 8px" } },
    el("div", { style: { display: "grid", gap: "3px", minWidth: "0" } },
      el("h3", { style: { margin: "0", fontSize: "19px", overflowWrap: "anywhere" } }, asset.name),
      el("div", { class: "dim", style: { fontSize: "13px" } },
        asset.folder === "location-models" ? "Location model" : "Character model",
        asset.width ? ` · ${asset.width}×${asset.height}` : "", asset.bytes ? ` · ${(asset.bytes / 1e6).toFixed(2)} MB` : "")),
    el("button", { class: "btn ghost", type: "button", onclick: close, "aria-label": "Close" }, icon("x")));
  const stage = el("div", { style: { display: "grid", placeItems: "center", background: "#08080b", padding: "8px" } },
    el("img", { src: mediaUrl(asset.file), alt: asset.name,
      style: { maxWidth: "100%", maxHeight: "62vh", imageRendering: "auto", objectFit: "contain" } }));
  const prompt = el("pre", { style: { margin: "0", padding: "12px 14px", background: "#15151a", borderRadius: "10px",
    fontSize: "12.5px", lineHeight: "1.5", whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: "26vh", overflow: "auto" } },
    scaffold(asset));
  const body = el("div", { style: { display: "grid", gap: "12px" } }, stage,
    el("div", { style: { display: "grid", gap: "6px", padding: "0 18px" } },
      el("div", { class: "dim", style: { fontSize: "11px", textTransform: "uppercase", letterSpacing: "1px" } }, "Director prompt scaffold"), prompt),
    el("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap", padding: "6px 18px 18px" } },
      el("button", { class: "btn lime", type: "button", onclick: () => copy(scaffold(asset), "Prompt copied") }, icon("file"), "Copy prompt"),
      el("a", { class: "btn ghost", href: mediaUrl(asset.file), target: "_blank", rel: "noreferrer" }, icon("image"), "Open full size"),
      el("button", { class: "btn ghost", type: "button", onclick: close }, "Close")));
  dialog.append(head, body);
  dialog.addEventListener("close", () => dialog.remove());
  dialog.addEventListener("click", (e) => { if (e.target === dialog) close(); });
  document.body.append(dialog);
  dialog.showModal();
}

function controls(onChange) {
  const counts = (index?.assets ?? []).reduce((acc, a) => ({ ...acc, [a.folder]: (acc[a.folder] ?? 0) + 1 }), {});
  const pills = [];
  const row = el("div", { class: "pills" }, ...CATEGORIES.map(([id, label]) => {
    const button = el("button", { type: "button", onclick: () => { state.folder = id; onChange(); } },
      id === "all" ? `${label} · ${(index?.assets ?? []).length}` : `${label} · ${counts[id] ?? 0}`);
    pills.push([id, button]);
    return button;
  }));
  const search = el("input", { type: "search", placeholder: "Character or location name…", value: state.query,
    "aria-label": "Search South Park assets", style: { minWidth: "240px", flex: "1 1 240px" } });
  search.addEventListener("input", debounce(() => { state.query = search.value.trim(); onChange(); }, 160));
  const node = el("div", { style: { display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap", marginBottom: "16px" } }, row, search);
  return { node, sync: () => { for (const [id, b] of pills) b.setAttribute("aria-pressed", String(state.folder === id)); } };
}

export function southParkView() {
  const head = el("div", { class: "sec-head", style: { marginTop: "6px" } });
  const controlsHost = el("div");
  const results = el("div");
  let syncPills = () => {};

  const draw = () => {
    if (!index) return;
    syncPills();
    const needle = state.query.toLowerCase();
    const rows = index.assets.filter((a) =>
      (state.folder === "all" || a.folder === state.folder) &&
      (!needle || a.name.toLowerCase().includes(needle)));
    if (!rows.length) {
      results.replaceChildren(el("div", { class: "empty" }, "Nothing matches. Clear the search or pick another category."));
      return;
    }
    const grid = el("div");
    masonry(grid, rows.map((a) => tile(a, openAsset)), { min: 196 });
    results.replaceChildren(
      el("div", { class: "dim", style: { margin: "0 0 10px", fontSize: "12.5px" } }, `${rows.length} shown`), grid);
  };

  api("/api/south-park").then((data) => {
    index = data;
    const counts = (index.assets ?? []).reduce((acc, a) => ({ ...acc, [a.folder]: (acc[a.folder] ?? 0) + 1 }), {});
    head.replaceChildren(el("div", {},
      el("h2", { class: "display", style: { fontSize: "34px" } }, "South Park assets"),
      el("p", {}, `${counts["character-models"] ?? 0} character models · ${counts["location-models"] ?? 0} location models · `,
        el("span", { class: "dim" }, "from southpark.wiki.gg, reference use only"))));
    const built = controls(draw);
    syncPills = built.sync;
    controlsHost.replaceChildren(built.node);
    draw();
  }).catch(() => {
    head.replaceChildren(el("div", {}, el("h2", { class: "display", style: { fontSize: "34px" } }, "South Park assets"),
      el("p", {}, "The library is not imported yet. Run ",
        el("code", {}, "scripts/import-southpark-assets.py"), " on this machine, then reload this page.")));
  });

  return { node: el("div", { class: "page" }, head, controlsHost, results), active: "southpark", dispose: () => {} };
}
