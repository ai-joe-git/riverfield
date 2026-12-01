// Known characters: the imported MiniMax-H3 corpus that says which named characters and real
// actors H3 actually renders, with the face still, the clip and a Director-ready prompt scaffold.
// Data and media come from /api/known-characters (out/known-characters, never committed).
import { el, icon, masonry, debounce, api, toast } from "./util.js";

const STATUS_LABEL = { good: "renders", onthefence: "on the fence", bad: "not usable" };
const STATUS_CLASS = { good: "lime", onthefence: "", bad: "dark" };
const mediaUrl = (rel) => `/api/known-characters/${rel}`;

let index = null;   // one fetch per page session
const state = { status: "good", query: "", franchise: "" };

const initials = (name) => name.split(/\s+/).slice(0, 2).map((w) => w[0] || "").join("").toUpperCase();

function statusBadge(status) {
  return el("span", { class: `tag ${STATUS_CLASS[status] ?? ""}`.trim() }, STATUS_LABEL[status] ?? status);
}

function copy(text, label = "Copied") {
  navigator.clipboard?.writeText(text).then(() => toast(label), () => toast("Clipboard refused", { error: true }));
}

/** One character: face still, name, actor, franchise, status. */
function tile(entry, open) {
  const poster = entry.media?.[0]?.poster;
  const art = poster
    ? el("img", { src: mediaUrl(poster), alt: entry.name, loading: "lazy", decoding: "async",
      style: { width: "100%", display: "block", aspectRatio: "16 / 9", objectFit: "cover", background: "#111" } })
    : el("div", { style: { width: "100%", aspectRatio: "16 / 9", display: "grid", placeItems: "center",
      background: "linear-gradient(135deg,#1b1b1f,#26262c)", color: "#8a8a95", fontWeight: "700", letterSpacing: "2px" } },
      initials(entry.name));
  const node = el("div", { class: "m-item", role: "button", tabindex: "0", "aria-label": `${entry.name}, ${entry.actor}` },
    art,
    el("div", { class: "cap", style: { padding: "9px 11px 11px", display: "grid", gap: "2px" } },
      el("span", { style: { fontWeight: "600", fontSize: "13.5px" } }, entry.name),
      el("span", { class: "dim", style: { fontSize: "12px" } }, entry.actor),
      el("span", { style: { display: "flex", gap: "6px", alignItems: "center", fontSize: "11.5px", opacity: ".85" } },
        el("span", {}, entry.franchise), statusBadge(entry.status))));
  node.addEventListener("click", () => open(entry));
  node.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(entry); } });
  return node;
}

/** The detail dialog: the clip, the metadata and the prompt the Director expects. */
function openEntry(entry) {
  const media = entry.media?.[0];
  const dialog = el("dialog", { style: { maxWidth: "min(980px, 94vw)", width: "100%", padding: "0", border: "0",
    borderRadius: "14px", background: "#101014", color: "inherit", overflow: "hidden" } });
  const close = () => dialog.close();

  const head = el("div", { style: { display: "flex", justifyContent: "space-between", gap: "12px", alignItems: "flex-start", padding: "16px 18px 8px" } },
    el("div", { style: { display: "grid", gap: "3px" } },
      el("div", { style: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" } },
        el("h3", { style: { margin: "0", fontSize: "19px" } }, entry.name), statusBadge(entry.status)),
      el("div", { class: "dim", style: { fontSize: "13px" } },
        entry.actor === entry.name ? entry.franchise : `${entry.actor} · ${entry.franchise}`,
        entry.added ? ` · added ${entry.added}` : "")),
    el("button", { class: "btn ghost", type: "button", onclick: close, "aria-label": "Close" }, icon("x")));

  const stage = media
    ? el("video", { src: mediaUrl(media.clip), poster: media.poster ? mediaUrl(media.poster) : undefined,
      controls: "true", loop: "true", playsinline: "true", preload: "metadata",
      style: { width: "100%", display: "block", background: "#000", maxHeight: "58vh" } })
    : el("div", { style: { padding: "28px 18px", textAlign: "center", color: "#8a8a95" } },
        "No clip imported for this character — it is on the list so a prompt never promises it.");

  const prompt = el("pre", { style: { margin: "0", padding: "12px 14px", background: "#15151a", borderRadius: "10px",
    fontSize: "12.5px", lineHeight: "1.5", whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: "30vh", overflow: "auto" } },
    entry.prompt || "");

  const actions = el("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap", padding: "6px 18px 18px" } },
    el("button", { class: "btn lime", type: "button", onclick: () => copy(entry.prompt || "", "Prompt copied") }, icon("file"), "Copy prompt"),
    media ? el("a", { class: "btn ghost", href: mediaUrl(media.clip), target: "_blank", rel: "noreferrer" }, icon("video"), "Open clip") : null,
    el("button", { class: "btn ghost", type: "button", onclick: close }, "Close"));

  const body = el("div", { style: { display: "grid", gap: "12px" } }, stage,
    el("div", { style: { display: "grid", gap: "6px", padding: "0 18px" } },
      el("div", { class: "dim", style: { fontSize: "11px", textTransform: "uppercase", letterSpacing: "1px" } }, "Director prompt scaffold"), prompt),
    actions);
  dialog.append(head, body);
  dialog.addEventListener("close", () => dialog.remove());
  dialog.addEventListener("click", (e) => { if (e.target === dialog) close(); });
  document.body.append(dialog);
  dialog.showModal();
}

/** The filters are built once: rebuilding them per keystroke stole the caret from the search box. */
function controls(onChange) {
  const counts = (index?.characters ?? []).reduce((acc, c) => ({ ...acc, [c.status]: (acc[c.status] ?? 0) + 1 }), {});
  const pills = [];
  const pillRow = el("div", { class: "pills" },
    ...[["good", "Renders"], ["onthefence", "On the fence"], ["bad", "Not usable"], ["all", "All"]].map(([id, label]) => {
      const button = el("button", { type: "button", onclick: () => { state.status = id; onChange(); } },
        id === "all" ? label : `${label} · ${counts[id] ?? 0}`);
      pills.push([id, button]);
      return button;
    }));
  const search = el("input", { type: "search", placeholder: "Character, actor or franchise…", value: state.query,
    "aria-label": "Search characters", style: { minWidth: "240px", flex: "1 1 240px" } });
  search.addEventListener("input", debounce(() => { state.query = search.value.trim(); onChange(); }, 160));
  const franchises = [...(index?.characters ?? []).reduce((m, c) => m.set(c.franchise, (m.get(c.franchise) ?? 0) + 1), new Map())]
    .sort((a, b) => b[1] - a[1]).slice(0, 120);
  const select = el("select", { "aria-label": "Franchise", style: { minWidth: "180px" } },
    el("option", { value: "" }, "All franchises"),
    ...franchises.map(([name, n]) => el("option", { value: name, selected: state.franchise === name ? "selected" : null }, `${name} · ${n}`)));
  select.addEventListener("change", () => { state.franchise = select.value; onChange(); });
  const node = el("div", { style: { display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap", marginBottom: "16px" } }, pillRow, search, select);
  const sync = () => { for (const [id, button] of pills) button.setAttribute("aria-pressed", String(state.status === id)); };
  return { node, sync };
}

export function charactersView() {
  const head = el("div", { class: "sec-head", style: { marginTop: "6px" } });
  const controlsHost = el("div");
  const results = el("div");
  let syncPills = () => {};

  const draw = () => {
    if (!index) return;
    syncPills();
    const needle = state.query.toLowerCase();
    const rows = index.characters.filter((c) =>
      (state.status === "all" || c.status === state.status) &&
      (!state.franchise || c.franchise === state.franchise) &&
      (!needle || `${c.name} ${c.actor} ${c.franchise}`.toLowerCase().includes(needle)));
    const withClip = rows.filter((c) => c.media?.length).length;
    if (!rows.length) {
      results.replaceChildren(el("div", { class: "empty" }, "Nothing matches. Clear the search or pick another status."));
      return;
    }
    const grid = el("div");
    masonry(grid, rows.map((c) => tile(c, openEntry)), { min: 232 });
    results.replaceChildren(
      el("div", { class: "dim", style: { margin: "0 0 10px", fontSize: "12.5px" } }, `${rows.length} shown · ${withClip} with a clip`),
      grid);
  };

  api("/api/known-characters").then((data) => {
    index = data;
    head.replaceChildren(el("div", {},
      el("h2", { class: "display", style: { fontSize: "34px" } }, "Known characters"),
      el("p", {}, `${index.characters.length} characters classified on MiniMax H3 · ${index.imported} with an imported clip · `,
        el("span", { class: "dim" }, "face still, clip and prompt scaffold per character"))));
    const built = controls(draw);
    syncPills = built.sync;
    controlsHost.replaceChildren(built.node);
    draw();
  }).catch(() => {
    head.replaceChildren(el("div", {}, el("h2", { class: "display", style: { fontSize: "34px" } }, "Known characters"),
      el("p", {}, "The corpus is not imported yet. Run ",
        el("code", {}, "scripts/import-known-characters.py"), " on this machine, then reload this page.")));
    controlsHost.replaceChildren();
    results.replaceChildren();
  });

  return {
    node: el("div", { class: "page" }, head, controlsHost, results),
    active: "characters",
    dispose: () => {},
  };
}
