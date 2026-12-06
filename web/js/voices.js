// Voices: the imported LibriVox character voices, one page for casting.
//  - 3,713 one-clip voices cut from LibriVox full-cast dramas (CC0 drama clips,
//    CC BY LibriTTS-R/VCTK), each with a transcript and machine-read labels.
//  - Click a row to hear it, read the transcript and download the WAV for an app's
//    reference-audio slot.
// Source: /api/voices (local, out/voices only).
import { el, icon, debounce, api, toast } from "./util.js";
import { primeMedia, setValue } from "./workspace.js";

const PAGE = 80;
const state = { query: "", gender: "", age: "", delivery: "acted", licence: "", accent: "", limit: PAGE };

// The dataset tags accents in `style` (and sometimes only in the description).
const ACCENTS = [
  ["Scottish", ["scottish"]], ["Irish", ["irish"]], ["Cockney", ["cockney"]], ["Welsh", ["welsh"]],
  ["Canadian", ["canadian"]], ["South African", ["south african"]], ["Australian", ["australian"]],
  ["New Zealand", ["new zealand"]], ["Indian", ["indian"]], ["French", ["french"]],
  ["German", ["german"]], ["Foreign / other", ["foreign"]],
  ["British", ["british", "english"]], ["American", ["american", "southern"]],
];
const accentOf = (v) => {
  const text = `${(v.style ?? []).join(" ")} ${v.description ?? ""}`.toLowerCase();
  return ACCENTS.find(([, words]) => words.some((w) => text.includes(w)))?.[0] ?? "";
};
let library = null;
let player = null;          // one <audio> for the whole page
let playing = null;         // the row currently playing

// Every app that takes an audio input can receive the clip; the clone app also gets its transcript.
let audioApps = null;
function appsWithAudio() {
  audioApps ??= api("/api/apps").then((d) => (d.apps ?? []).filter((a) => (a.inputs ?? []).some((i) => i.type === "audio")))
    .catch(() => []);
  return audioApps;
}

async function useIn(appId, v) {
  try {
    const app = (await appsWithAudio()).find((a) => a.id === appId);
    const slot = app?.inputs.find((i) => i.type === "audio");
    if (!slot) return toast("That app has no audio input", { error: true });
    if (!await primeMedia(appId, slot.id, v.url, v.file)) return;
    const said = app.inputs.find((i) => i.type === "textarea" && /transcript|ref_text/.test(i.id));
    if (said && v.transcript) setValue(appId, said.id, v.transcript);
    location.hash = `#/app/${appId}`;
    toast(said && v.transcript ? "Voice and transcript loaded" : "Reference voice loaded");
  } catch {
    toast("Could not load that voice", { error: true });
  }
}

const copy = (text, label = "Copied") =>
  navigator.clipboard?.writeText(text).then(() => toast(label), () => toast("Clipboard refused", { error: true }));

const title = (v) => v.character || v.description?.split(",")[0] || v.id;
const tags = (v) => [...(v.style ?? []), v.gender, v.age].filter(Boolean).slice(0, 4);

function stop() {
  if (player) player.pause();
  playing?.setAttribute("aria-pressed", "false");
  playing = null;
}

function play(v, button) {
  if (playing === button) return stop();
  stop();
  player ??= new Audio();
  player.src = v.url;
  player.play().then(() => {
    playing = button;
    button.setAttribute("aria-pressed", "true");
  }, () => toast("Cannot play this clip", { error: true }));
  player.onended = stop;
}

function row(v) {
  const button = el("button", { class: "btn ghost", type: "button", "aria-pressed": "false",
    "aria-label": `Play ${title(v)}`, style: { padding: "6px 8px", flex: "0 0 auto" } }, icon("play"));
  button.addEventListener("click", (e) => { e.stopPropagation(); play(v, button); });
  const node = el("div", { class: "m-item", role: "button", tabindex: "0", "aria-label": title(v),
    style: { display: "grid", gridTemplateColumns: "auto 1fr", gap: "10px", alignItems: "center", padding: "10px 12px" } },
    button,
    el("div", { style: { display: "grid", gap: "2px", minWidth: "0" } },
      el("span", { style: { fontWeight: "600", fontSize: "13.5px" } }, title(v)),
      el("span", { class: "dim", style: { fontSize: "12px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
        v.description || v.transcript || ""),
      el("span", { class: "dim", style: { fontSize: "11.5px", display: "flex", gap: "6px", flexWrap: "wrap" } },
        `${v.duration_s?.toFixed(1) ?? "?"} s`, ...tags(v).map((t) => el("span", { class: "tag" }, t)))));
  const open = () => openVoice(v);
  node.addEventListener("click", open);
  node.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } });
  return node;
}

function openVoice(v) {
  const dialog = el("dialog", { style: { maxWidth: "min(820px, 95vw)", width: "100%", padding: "0", border: "0",
    borderRadius: "14px", background: "#101014", color: "inherit", overflow: "hidden" } });
  const close = () => dialog.close();
  const audio = el("audio", { src: v.url, controls: "true", preload: "metadata", style: { width: "100%", display: "block" } });
  const picker = el("select", { "aria-label": "Use this voice in", style: { minWidth: "210px" } });
  appsWithAudio().then((apps) => {
    for (const a of apps) picker.append(el("option", { value: a.id, selected: a.id === "tts-omni-clone" ? "selected" : null }, a.name));
  });
  dialog.append(
    el("div", { style: { display: "flex", justifyContent: "space-between", gap: "12px", alignItems: "flex-start", padding: "16px 18px 8px" } },
      el("div", { style: { display: "grid", gap: "3px", minWidth: "0" } },
        el("h3", { style: { margin: "0", fontSize: "19px", overflowWrap: "anywhere" } }, title(v)),
        el("div", { class: "dim", style: { fontSize: "13px" } },
          [v.reader && `read by ${v.reader}`, v.book, v.license].filter(Boolean).join(" · "))),
      el("button", { class: "btn ghost", type: "button", onclick: close, "aria-label": "Close" }, icon("x"))),
    audio,
    el("div", { style: { display: "grid", gap: "10px", padding: "12px 18px" } },
      el("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap" } },
        ...tags(v).map((t) => el("span", { class: "tag" }, t)),
        v.pitch_hz ? el("span", { class: "tag" }, `${Math.round(v.pitch_hz)} Hz`) : null),
      v.transcript ? el("div", { style: { display: "grid", gap: "4px" } },
        el("div", { class: "dim", style: { fontSize: "11px", textTransform: "uppercase", letterSpacing: "1px" } }, "Transcript"),
        el("div", { style: { fontSize: "13px", lineHeight: "1.5" } }, v.transcript)) : null,
      el("div", { class: "dim", style: { fontSize: "12px" } },
        "Pick an app: the clone app also receives the transcript. ",
        "The reader is a LibriVox volunteer: use it for a character, never to pass a synthetic voice off as them.")),
    el("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap", padding: "6px 18px 18px" } },
      el("button", { class: "btn lime", type: "button", onclick: () => { close(); useIn(picker.value, v); } },
        icon("audio"), "Use in…"),
      picker,
      el("a", { class: "btn ghost", href: v.url, download: v.file }, icon("download"), "Download WAV"),
      el("button", { class: "btn ghost", type: "button", onclick: () => copy(v.url, "Link copied") }, icon("copy"), "Copy link"),
      v.transcript ? el("button", { class: "btn ghost", type: "button", onclick: () => copy(v.transcript, "Transcript copied") }, icon("file"), "Copy transcript") : null,
      el("button", { class: "btn ghost", type: "button", onclick: close }, "Close")));
  dialog.addEventListener("close", () => { audio.pause(); dialog.remove(); });
  dialog.addEventListener("click", (e) => { if (e.target === dialog) close(); });
  document.body.append(dialog);
  dialog.showModal();
}

function select(label, value, options, onChange) {
  const node = el("select", { "aria-label": label, style: { minWidth: "150px" } },
    el("option", { value: "" }, `All ${label.toLowerCase()}`),
    ...options.map(([id, text]) => el("option", { value: id, selected: value === id ? "selected" : null }, text)));
  node.addEventListener("change", () => onChange(node.value));
  return node;
}

function controls(onChange) {
  const rows = library?.voices ?? [];
  const count = (key) => rows.reduce((m, v) => m.set(v[key], (m.get(v[key]) ?? 0) + 1), new Map());
  const gender = count("gender"), age = count("age"), delivery = count("delivery"), licence = count("license");
  const accents = ACCENTS.map(([name]) => [name, rows.filter((v) => accentOf(v) === name).length]).filter(([, n]) => n);
  const withCount = (map) => [...map].filter(([k]) => k).sort((a, b) => b[1] - a[1]).map(([k, n]) => [k, `${k} · ${n}`]);
  const search = el("input", { type: "search", placeholder: "Character, reader, book, style, transcript…",
    value: state.query, "aria-label": "Search voices", style: { minWidth: "260px", flex: "1 1 260px" } });
  search.addEventListener("input", debounce(() => { state.query = search.value.trim(); onChange(); }, 160));
  return el("div", { style: { display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap", marginBottom: "16px" } },
    search,
    select("Gender", state.gender, withCount(gender), (v) => { state.gender = v; onChange(); }),
    select("Age", state.age, withCount(age), (v) => { state.age = v; onChange(); }),
    select("Delivery", state.delivery, withCount(delivery), (v) => { state.delivery = v; onChange(); }),
    select("Accent", state.accent, accents.map(([n, c]) => [n, `${n} · ${c}`]), (v) => { state.accent = v; onChange(); }),
    select("Licence", state.licence, withCount(licence), (v) => { state.licence = v; onChange(); }));
}

export function voicesView() {
  const head = el("div", { class: "sec-head", style: { marginTop: "6px" } });
  const controlsHost = el("div");
  const results = el("div");
  let lastKey = "";

  const draw = () => {
    if (!library) return;
    const key = `${state.gender}|${state.age}|${state.delivery}|${state.licence}|${state.accent}|${state.query}`;
    if (key !== lastKey) { lastKey = key; state.limit = PAGE; }
    stop();
    const needle = state.query.toLowerCase();
    const rows = library.voices.filter((v) =>
      (!state.gender || v.gender === state.gender) &&
      (!state.age || v.age === state.age) &&
      (!state.delivery || v.delivery === state.delivery) &&
      (!state.licence || v.license === state.licence) &&
      (!state.accent || accentOf(v) === state.accent) &&
      (!needle || `${title(v)} ${v.description} ${v.transcript} ${v.reader} ${v.book} ${(v.style ?? []).join(" ")}`
        .toLowerCase().includes(needle)));
    if (!rows.length) {
      results.replaceChildren(el("div", { class: "empty" }, "Nothing matches. Clear the search or pick another filter."));
      return;
    }
    const shown = rows.slice(0, state.limit);
    const rest = rows.length - shown.length;
    const grid = el("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(420px, 1fr))", gap: "8px" } },
      ...shown.map(row));
    results.replaceChildren(
      el("div", { class: "dim", style: { margin: "0 0 10px", fontSize: "12.5px" } }, `${shown.length} of ${rows.length} voices`),
      grid,
      rest > 0 ? el("button", { class: "btn ghost", type: "button", style: { marginTop: "14px" },
        onclick: () => { state.limit += PAGE; draw(); } },
        icon("plus"), `Show ${Math.min(PAGE, rest)} more · ${rest} left`) : null);
  };

  api("/api/voices").then((data) => {
    library = data;
    head.replaceChildren(el("div", {},
      el("h2", { class: "display", style: { fontSize: "34px" } }, "Voices"),
      el("p", {}, `${data.count} clips · `, el("span", { class: "dim" },
        "LibriVox character voices, one 5–30 s clip each with its transcript. Listen, then download the WAV for an app's reference-audio slot."))));
    controlsHost.replaceChildren(controls(draw));
    draw();
  }, () => {
    head.replaceChildren(el("div", {},
      el("h2", { class: "display", style: { fontSize: "34px" } }, "Voices"),
      el("p", {}, "No voice library is imported yet. Run ",
        el("code", {}, "python3 scripts/import-librivox-voices.py --download"), " on this machine, then reload.")));
  });

  return { node: el("div", { class: "page" }, head, controlsHost, results), active: "voices", dispose: stop };
}
