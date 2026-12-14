// The pages that are not a workspace: Explore (home), Apps (the store), Library and the VRAM map.
import { el, icon, masonry, api } from "./util.js";
import { t } from "./i18n.js";
import { apps, byId, CATEGORIES, HERO, START_HERE, hosted, tagline, iconOf, fitOf, categoryOf, studioOf, menuGroups, primaryDirectorEntry, layoutOf } from "./catalog.js";
import { exampleItem, thumb, hoverPlay, optionTile } from "./media.js";
import { feed, feedView, hooks } from "./feed.js";
import { pickOption, recreate } from "./workspace.js";
import { flags, flagButton } from "./flags.js";
import { productionGeneration, uniqueDeliveries } from "./library-model.js";

const go = (hash) => () => { location.hash = hash; };
const appTag = (a) => (a.status === "draft" ? el("span", { class: "tag dark" }, t("tag.draft")) : null);
const ratingTag = (a) => (a.rating ? el("span", { class: "tag red", title: a.rating_note || "" }, a.rating) : null);

function exampleTile(a, list) {
  const item = exampleItem(a);
  const node = el("div", { class: "m-item", role: "button", tabindex: "0", "aria-label": a.name },
    thumb(item, { play: "hover" }),
    flagButton(flags.key(a.id), { mini: true }),
    el("div", { class: "cap" }, el("span", {}, a.name), ratingTag(a), el("span", { class: "tag dark" }, t(`nav.${studioOf(a) === "apps" ? "apps" : studioOf(a)}`))));
  const open = () => hooks.open?.(list.map(exampleItem), item.key);
  node.addEventListener("click", open);
  node.addEventListener("keydown", (e) => { if (e.key === "Enter") open(); });
  return node;
}

// ------------------------------------------------------------------ Explore
export function exploreView() {
  const withEx = apps.filter((a) => a.example?.full);
  const hero = HERO.map((id) => byId.get(id)).filter((a) => a?.example?.full).slice(0, 12);
  for (const a of withEx) if (hero.length < 12 && !hero.includes(a) && a.example.type === "video") hero.push(a);

  const row = el("div", { class: "hero-row" }, ...hero.map((a) => {
    const item = exampleItem(a);
    const card = el("div", { class: "hero-card", role: "link", tabindex: "0", onclick: go(`#/app/${a.id}`), onkeydown: (e) => { if (e.key === "Enter") location.hash = `#/app/${a.id}`; } },
      thumb(item, { play: "visible", useFull: item.type === "video" }),
      el("div", { class: "txt" },
        el("div", { style: { display: "flex", gap: "6px", flexWrap: "wrap" } }, el("span", { class: "tag" }, a.name), ratingTag(a), appTag(a)),
        el("h3", { class: "display" }, tagline(a)),
        el("p", {}, a.summary)));
    return card;
  }));
  const scroll = (d) => () => row.scrollBy({ left: d * row.clientWidth * 0.66, behavior: "smooth" });
  const prevBtn = el("button", { class: "hero-nav prev", type: "button", "aria-label": t("act.prev"), onclick: scroll(-1), hidden: true }, icon("chevL"));
  const nextBtn = el("button", { class: "hero-nav next", type: "button", "aria-label": t("act.next"), onclick: scroll(1) }, icon("chevR"));
  const arrows = () => {
    prevBtn.hidden = row.scrollLeft < 8;
    nextBtn.hidden = row.scrollLeft + row.clientWidth > row.scrollWidth - 8;
  };
  row.addEventListener("scroll", arrows, { passive: true });
  requestAnimationFrame(arrows);

  // the same apps the top bar's menu lists for that studio
  const count = (studio) => menuGroups(studio).reduce((n, g) => n + g.apps.length, 0);
  const tiles = [
    ["image", "image", "#/image", count("image")], ["video", "video", "#/video", count("video")], ["audio", "audio", "#/audio", count("audio")],
    ["apps", "layers", "#/apps", apps.length], ["library", "film", "#/library", null], ["vram", "chip", "#/vram", null],
  ].map(([key, ic, hash, n]) => el("a", { class: "tile6", href: hash },
    el("span", { class: "ic" }, icon(ic)),
    el("span", { class: "t" }, t(`tile.${key}.t`), n ? el("span", { class: "tag ghost" }, t("explore.apps", { n })) : null),
    el("p", {}, t(`tile.${key}.d`))));

  const grid = el("div");
  if (withEx.length) masonry(grid, withEx.map((a) => exampleTile(a, withEx)), { min: 250 });

  // apps with a gallery select (the effects) get a wall of their options, each playing its lab example
  const walls = apps.flatMap((a) => a.inputs.filter((i) => i.gallery && Object.keys(a.example?.options?.[i.id] || {}).length).map((inp) => {
    const shots = a.example.options[inp.id];
    return [
      el("div", { class: "sec-head" },
        el("div", {}, el("h2", { class: "display" }, a.name), el("p", {}, t("explore.gallery.sub"))),
        el("a", { class: "pill-link", href: `#/app/${a.id}` }, t("apps.try"), icon("chevR"))),
      el("div", { class: "fx-wall" }, ...(inp.options || []).filter((o) => shots[String(o.value)]).map((o) =>
        optionTile(o, shots[String(o.value)], { play: "visible", onPick: () => pickOption(a, inp.id, o.value), flagKey: flags.key(a.id, inp.id, o.value) }))),
    ];
  })).flat();

  // hosted demo: five apps one click away from a live run (their lab example goes into the form)
  const starters = hosted ? START_HERE.map((id) => byId.get(id)).filter((a) => a?.example?.full) : [];
  const start = starters.length ? [
    el("div", { class: "sec-head", style: { marginTop: "6px" } },
      el("div", {}, el("h2", { class: "display" }, t("start.title")), el("p", {}, t("start.sub")))),
    el("div", { class: "start5" }, ...starters.map((a) => {
      const item = exampleItem(a);
      const gpu = (item.gpu || "").split(",")[0].replace("NVIDIA ", "").replace(" 80GB HBM3", "");
      return el("button", { class: "start-card", type: "button", onclick: () => recreate(item) },
        thumb(item, { play: "hover" }),
        el("span", { class: "nm" }, a.name),
        el("span", { class: "dim" }, item.seconds ? t("start.secs", { s: Math.round(item.seconds), gpu: gpu || "GPU" }) : tagline(a)));
    })),
  ] : [];

  const node = el("div", { class: "page" },
    ...start,
    hero.length ? el("div", { class: "sec-head", style: { marginTop: "6px" } },
      el("div", {}, el("h2", { class: "display" }, t("explore.featured")), el("p", {}, t("explore.featured.sub", { n: apps.length })))) : null,
    hero.length ? el("div", { class: "hero-wrap" }, row, prevBtn, nextBtn) : null,
    el("section", { class: "promo" },
      el("div", { class: "promo-lead" },
        el("h2", { class: "display" }, t("explore.lead.a"), " ", el("em", {}, t("explore.lead.b"))),
        el("p", {}, t("explore.lead.text")),
        el("div", { class: "row" },
          el("a", { class: "btn lime", href: "#/image" }, icon("spark"), t("explore.start")),
          el("a", { class: "btn ghost", href: "#/apps" }, t("explore.browse")))),
      el("div", { class: "tiles6" }, ...tiles)),
    ...walls,
    el("div", { class: "sec-head" },
      el("div", {}, el("h2", { class: "display" }, t("explore.made")), el("p", {}, t("explore.made.sub"))),
      el("a", { class: "pill-link", href: "#/apps" }, t("explore.seeall"), icon("ext"))),
    withEx.length ? grid : el("div", { class: "empty" }, t("explore.noex"), el("pre", { class: "code", style: { display: "inline-block", marginTop: "10px" } }, "modal run --detach lab/lab_modal.py --showcase")),
    el("div", { class: "sec-head" }, el("h2", { class: "display" }, t("explore.how"))),
    el("div", { class: "how" }, ...[1, 2, 3].map((n) => el("div", {}, el("span", { class: "n" }, `0${n}`), el("h3", {}, t(`how.${n}.t`)), el("p", {}, t(`how.${n}.d`))))));
  return { node, active: "explore", dispose: () => grid._ro?.disconnect() };
}

// ------------------------------------------------------------------ Apps
let appsCat = "all";
let appsQuery = "";

function appCard(a) {
  const item = exampleItem(a);
  const media = item ? thumb(item, { play: "hover" }) : el("div", { class: "media" }, el("span", { class: "placeholder" }, icon(iconOf(a))));
  const fit = fitOf(a);
  media.append(el("div", { class: "badges" },
    ratingTag(a),
    a.status === "draft" ? el("span", { class: "tag dark" }, t("tag.draft")) : null,
    fit && fit[1] === "big" ? el("span", { class: "tag violet" }, "48 GB") : null));
  const card = el("a", { class: "app-card", href: `#/app/${a.id}` }, media,
    el("h3", {}, a.name), el("p", {}, a.summary),
    el("span", { class: "btn white small" }, icon("play"), t("apps.try")));
  hoverPlay(card, media._video);
  return card;
}

export function appsView(studio = "") {
  // A studio scope (from the phone menu) narrows the store to that studio's apps.
  const inStudio = (a) => !studio || (studio === "image" || studio === "audio" || studio === "3d" ? a.section === studio && studioOf(a) !== "video" : studioOf(a) === studio);
  const body = el("div");
  const search = el("input", { type: "search", placeholder: t("apps.search"), value: appsQuery, "aria-label": t("apps.search") });
  const pills = el("div", { class: "pills", role: "group" });
  const cats = [...CATEGORIES.map((c) => c.id), ...(apps.some((a) => categoryOf(a.id) === "more") ? ["more"] : [])];
  const draw = () => {
    pills.replaceChildren(...["all", ...cats].map((c) => el("button", { type: "button", "aria-pressed": String(appsCat === c),
      onclick: () => { appsCat = c; draw(); } }, c === "all" ? t("apps.all") : t(`cat.${c}.t`))));
    const q = appsQuery.trim().toLowerCase();
    const match = (a) => primaryDirectorEntry(a) && inStudio(a) && (!q || [a.name, a.summary, a.higgsfield_feature, a.id].filter(Boolean).join(" ").toLowerCase().includes(q));
    const sections = (appsCat === "all" ? cats : [appsCat]).map((c) => {
      const list = (c === "more" ? apps.filter((a) => categoryOf(a.id) === "more") : (CATEGORIES.find((x) => x.id === c)?.apps || []).map((id) => byId.get(id)).filter(Boolean)).filter(match);
      if (!list.length) return null;
      return el("section", {},
        el("div", { class: "sec-head" },
          el("div", {}, el("h2", { class: "display" }, t(`cat.${c}.t`)), t(`cat.${c}.d`) ? el("p", {}, t(`cat.${c}.d`)) : null),
          appsCat === "all" ? el("button", { class: "more", type: "button", style: { background: "none", border: 0, cursor: "pointer" }, onclick: () => { appsCat = c; draw(); window.scrollTo({ top: 0 }); } },
            t("apps.seeall"), icon("chevR")) : null),
        el("div", { class: "app-row" }, ...list.map(appCard)));
    }).filter(Boolean);
    // A studio scope opens on its Directors: that is the app you come for.
    if (studio) {
      const directors = apps.filter((a) => primaryDirectorEntry(a) && inStudio(a) && layoutOf(a) === "director" && match(a));
      if (directors.length) sections.unshift(el("section", {},
        el("div", { class: "sec-head" }, el("div", {}, el("h2", { class: "display" }, "Directors"),
          el("p", {}, "Long-form timelines with their own panel."))),
        el("div", { class: "app-row" }, ...directors.map(appCard))));
    }
    body.replaceChildren(...(sections.length ? sections : [el("div", { class: "empty" }, t("apps.none", { q: appsQuery }))]));
  };
  search.addEventListener("input", () => { appsQuery = search.value; draw(); });
  draw();
  const STUDIO_LABEL = { image: "Image", video: "Video", audio: "Audio", "3d": "3D" };
  const STUDIO_ICON = { image: "image", video: "video", audio: "audio", "3d": "box" };
  const scopedCount = apps.filter((a) => primaryDirectorEntry(a) && inStudio(a)).length;
  const node = el("div", { class: "page" },
    el("header", { class: "apps-head" },
      el("span", { class: "ic" }, icon(studio ? STUDIO_ICON[studio] : "grid")),
      studio
        ? el("h1", { class: "display" }, `${STUDIO_LABEL[studio]} apps`)
        : el("h1", { class: "display" }, t("apps.title.a"), " ", el("em", {}, t("apps.title.b"))),
      studio
        ? el("p", {}, `${scopedCount} apps in this studio, directors included. `, el("a", { href: "#/apps", style: { color: "var(--accent)" } }, "See all apps"))
        : el("p", {}, t("apps.sub")),
      el("div", { class: "apps-bar" }, el("label", { class: "search" }, icon("search"), search), pills)),
    body);
  return { node, active: "apps" };
}

// ------------------------------------------------------------------ Library
// A production-first library: finished films are the primary objects, independent generations
// remain first-class, and every internal Studio artifact stays reachable inside its production.
let libTab = "all";
let libApp = "";
let libFlagged = false;              // the lab tab: only examples marked mediocre
let libIncludeProduction = false;    // generations: include internal Studio renders
let libSeq = 0;
let libRefreshTimer = null;
let libPollTimer = null;
let libSignature = "";
let libDraw = () => {};
const libSnapshots = new Map();
const productionSnapshot = (id) => {
  const hit = libSnapshots.get(id);
  if (hit && Date.now() - hit.at < 30000) return hit.promise;
  const promise = api(`/api/productions/${encodeURIComponent(id)}`).catch((error) => { libSnapshots.delete(id); throw error; });
  libSnapshots.set(id, { at: Date.now(), promise });
  return promise;
};

const pad2 = (value) => String(value).padStart(2, "0");
const assetUrl = (productionId, assetId, width = 480) =>
  `/api/productions/${encodeURIComponent(productionId)}/media?assetId=${encodeURIComponent(assetId)}${width ? `&w=${width}` : ""}`;
const candidateUrl = (productionId, candidateId, index = 0) =>
  `/api/productions/${encodeURIComponent(productionId)}/media?candidateId=${encodeURIComponent(candidateId)}&index=${index}`;
const dateLabel = (value) => value ? new Date(value).toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
const secondsLabel = (value) => Number.isFinite(Number(value)) ? `${Number(value).toFixed(1)}s` : "—";
const resolutionLabel = (row) => row.resolution?.width && row.resolution?.height ? `${row.resolution.width}×${row.resolution.height}` : "—";
const deliveryName = (row) => `${(row.productionTitle || row.title || "episode").replace(/[^a-z0-9_-]+/gi, "-")}.mp4`;

/** One finished production deliverable: the film itself is the card. */
function episodeCard(row, { featured = false } = {}) {
  const video = el("video", { class: "lib-episode-video", src: row.url, poster: row.posterUrl || null,
    controls: true, preload: "metadata", playsinline: true });
  const play = el("button", { class: "btn small lime", type: "button", disabled: row.exists === false,
    onclick: () => { if (video.paused) video.play().catch(() => {}); else video.pause(); } }, icon("play"), t("lib.play"));
  const label = row.seasonNumber && row.episodeNumber
    ? `S${pad2(row.seasonNumber)}E${pad2(row.episodeNumber)} · ${row.episodeTitle || row.title}`
    : (row.episodeTitle || row.title);
  return el("article", { class: `lib-episode-card${featured ? " featured" : ""}` },
    el("div", { class: "lib-episode-media" }, video,
      el("div", { class: "lib-episode-badges" },
        el("span", { class: "tag lime" }, t("lib.completed")),
        row.technicalValidation === "passed" ? el("span", { class: "tag dark" }, t("lib.technical")) : null,
        row.audio ? el("span", { class: "tag dark" }, t("lib.nativeaudio")) : null,
        row.exists === false ? el("span", { class: "tag red" }, t("lib.unavailable")) : null)),
    el("div", { class: "lib-episode-body" },
      el("div", { class: "lib-episode-kicker" }, el("span", {}, row.productionTitle || row.productionId),
        row.seasonNumber && row.episodeNumber ? el("span", {}, `Season ${row.seasonNumber} · Episode ${row.episodeNumber}`) : null),
      el("h3", { class: "display" }, label),
      el("div", { class: "lib-episode-meta" },
        el("span", {}, secondsLabel(row.duration)),
        el("span", {}, resolutionLabel(row)),
        row.fps ? el("span", {}, `${Number(row.fps).toFixed(2).replace(/\.?0+$/, "")} fps`) : null,
        el("span", {}, row.mediaType === "video" ? "Video" : (row.mediaType || "Media")),
        row.deliveredAt ? el("span", {}, dateLabel(row.deliveredAt)) : null),
      el("p", { class: "help lib-review-note" }, row.artisticReview === "performed"
        ? t("lib.artistic")
        : t("lib.artisticnot")),
      el("div", { class: "lib-episode-actions" }, play,
        el("a", { class: "btn small ghost", href: row.downloadUrl || row.url, download: deliveryName(row) }, icon("download"), t("lib.download")),
        el("a", { class: "btn small ghost", href: `#/productions/${encodeURIComponent(row.productionId)}?tab=studio` }, icon("film"), t("lib.openproduction")))));
}

/** The gallery options marked mediocre, as a wall (the lab tab's filter). */
function flaggedOptions() {
  return apps.flatMap((a) => a.inputs.filter((i) => i.gallery && a.example?.options?.[i.id]).flatMap((inp) => {
    const shots = a.example.options[inp.id];
    const list = (inp.options || []).filter((o) => shots[String(o.value)] && flags.is(flags.key(a.id, inp.id, o.value)));
    return list.length ? [el("div", { class: "sec-head" }, el("div", {}, el("h3", { class: "display" }, `${a.name} · ${inp.label}`))),
      el("div", { class: "fx-wall" }, ...list.map((o) => optionTile(o, shots[String(o.value)], { play: "visible", onPick: () => pickOption(a, inp.id, o.value), flagKey: flags.key(a.id, inp.id, o.value) })))] : [];
  }));
}

/** Build the owned artifact groups from an existing production snapshot. No filename inference. */
function artifactData(snapshot) {
  const productionId = snapshot.production.id;
  const assets = Object.values(snapshot.assets || {});
  const candidates = Object.values(snapshot.candidates || {});
  const runs = Object.values(snapshot.productionRuns || {}).filter((run) => run.studio);
  const references = assets.filter((asset) => ["characters", "environments", "props", "references"].includes(asset.category));
  const acceptedRefs = references.filter((asset) => asset.lineage?.qa?.status !== "rejected");
  const rejectedRefs = references.filter((asset) => asset.lineage?.qa?.status === "rejected");
  const approved = new Set(runs.flatMap((run) => (run.scenePlan || []).filter((scene) => scene.status === "approved" && scene.candidateId).map((scene) => scene.candidateId)));
  const clips = candidates.filter((candidate) => approved.has(candidate.id) && candidate.outputs?.some((output) => output.type === "video"));
  const otherClips = candidates.filter((candidate) => !approved.has(candidate.id) && candidate.outputs?.some((output) => output.type === "video"));
  const scenes = runs.flatMap((run) => run.studio?.scenes || []);
  const prompts = scenes.flatMap((scene) => scene.prompts || []);
  const receipts = runs.flatMap((run) => run.studio?.intelligence || []);
  const jobs = runs.flatMap((run) => run.jobs || []);
  const accepted = acceptedRefs.length + clips.length;
  const inspectable = rejectedRefs.length + otherClips.length;
  const media = (type, url, label, extra = "") => el("figure", { class: "lib-artifact" },
    type === "video" ? el("video", { src: url, controls: true, preload: "metadata", playsinline: true }) : el("img", { src: url, alt: label, loading: "lazy" }),
    el("figcaption", {}, label, extra ? el("small", {}, extra) : null));
  const group = (title, total, nodes) => {
    if (!total) return null;
    return el("section", { class: "lib-artifact-group" },
      el("h4", {}, `${title} · ${total}`),
      el("div", { class: "lib-artifact-grid" }, ...nodes),
      total > nodes.length ? el("a", { class: "more", href: `#/productions/${encodeURIComponent(productionId)}?tab=assets` },
        `${total - nodes.length} more · open all production assets`, icon("chevR")) : null);
  };

  const acceptedRefNodes = acceptedRefs.slice(0, 24).map((asset) => media("image", assetUrl(productionId, asset.id), asset.label, asset.category));
  const clipNodes = clips.slice(0, 24).map((candidate) => {
    const index = candidate.outputs.findIndex((output) => output.type === "video");
    return media("video", candidateUrl(productionId, candidate.id, index), candidate.label, `${candidate.outputs[index]?.frameCount || "?"} frames`);
  });
  const rejected = [
    ...rejectedRefs.map((asset) => ({ type: "image", url: assetUrl(productionId, asset.id), label: asset.label, extra: "rejected reference" })),
    ...otherClips.map((candidate) => ({ type: "video", url: candidateUrl(productionId, candidate.id, candidate.outputs.findIndex((output) => output.type === "video")),
      label: candidate.label, extra: "alternate / rejected" })),
  ];
  const rejectedNodes = rejected.slice(0, 24).map((row) => media(row.type, row.url, row.label, row.extra));
  const promptNodes = prompts.map((prompt, index) => el("details", { class: "lib-prompt" },
    el("summary", {}, `Native prompt ${index + 1}`), el("pre", { class: "prod-prompt" }, prompt)));
  const receiptNodes = receipts.filter((receipt) => receipt.task === "h3_prompt").map((receipt, index) => el("details", { class: "lib-prompt" },
    el("summary", {}, `Prompt receipt ${index + 1} · ${receipt.backend || "comfyui"} · ${receipt.model || ""}`),
    el("pre", { class: "prod-prompt" }, JSON.stringify({ systemSha256: receipt.systemSha256, userSha256: receipt.userSha256,
      references: receipt.references, requestParameters: receipt.requestParameters }, null, 2))));
  const jobRows = jobs.map((job) => `${job.kind} · ${job.status} · ${job.jobId || "(pre-admission)"} · ${job.requestKey}`);

  return { accepted, inspectable, nodes: [
    group(t("lib.refs"), acceptedRefs.length, acceptedRefNodes), group(t("lib.clips"), clips.length, clipNodes),
    group(t("lib.rejected"), rejected.length, rejectedNodes),
    prompts.length ? el("section", { class: "lib-artifact-group" }, el("h4", {}, `${t("lib.prompts")} · ${prompts.length}`), ...promptNodes) : null,
    receipts.length ? el("section", { class: "lib-artifact-group" }, el("h4", {}, `${t("lib.receipts")} · ${receipts.length}`), ...receiptNodes) : null,
    jobs.length ? el("section", { class: "lib-artifact-group" }, el("h4", {}, `${t("lib.jobs")} · ${jobs.length}`),
      el("pre", { class: "prod-prompt" }, jobRows.join("\n"))) : null,
    el("a", { class: "more", href: `#/productions/${encodeURIComponent(productionId)}?tab=assets` }, "Open all production artifacts", icon("chevR")),
  ].filter(Boolean) };
}

function productionArtifacts(source) {
  if (!source) return null;
  const isSnapshot = Boolean(source.production?.id && source.assets && source.candidates && source.productionRuns);
  const details = el("details", { class: "lib-artifacts" });
  if (isSnapshot) {
    const data = artifactData(source);
    details.append(el("summary", {}, `${t("lib.artifacts")} · ${data.accepted} ${t("lib.accepted")} · ${data.inspectable} ${t("lib.inspectable")}`), ...data.nodes);
    return details;
  }
  details.append(el("summary", {}, `${t("lib.artifacts")} · ${Number(source.assets || 0)} assets · ${Number(source.candidates || 0)} candidates`));
  let loaded = false;
  details.addEventListener("toggle", async () => {
    if (!details.open || loaded) return;
    loaded = true;
    const waiting = el("div", { class: "empty" }, "Loading production artifacts…");
    details.append(waiting);
    try {
      const snapshot = await productionSnapshot(source.id);
      const data = artifactData(snapshot);
      details.replaceChildren(el("summary", {}, `${t("lib.artifacts")} · ${data.accepted} ${t("lib.accepted")} · ${data.inspectable} ${t("lib.inspectable")}`), ...data.nodes);
      details.open = true;
    } catch (error) {
      waiting.textContent = error.message;
    }
  });
  return details;
}

function productionCard(item, snapshot, deliveries, studios) {
  const latest = [...studios].sort((a, b) => String(b.deliveredAt || b.studioId).localeCompare(String(a.deliveredAt || a.studioId)))[0];
  const card = el("article", { class: "lib-production-card" },
    el("header", { class: "lib-production-head" },
      el("div", {}, el("span", { class: "tag dark" }, icon("film"), "PRODUCTION"),
        el("h2", { class: "display" }, item.title),
        (() => {
          const summary = item.logline || item.description || item.style || "Persistent production";
          return el("p", {}, summary.length > 240 ? `${summary.slice(0, 240)}…` : summary);
        })()),
      el("div", { class: "row" },
        el("a", { class: "btn small ghost", href: `#/productions/${encodeURIComponent(item.id)}` }, "Open production"))));
  if (deliveries.length) {
    card.append(el("div", { class: "lib-production-deliveries" }, ...deliveries.map((row) => episodeCard(row, { featured: true }))));
  } else if (latest) {
    const progress = latest.progress || {};
    const blocker = el("p", { class: "lib-blocker help" }, `${latest.status} · ${latest.stage || ""}`);
    const resume = el("button", { class: "btn small ghost", type: "button", onclick: async () => {
      try { await api(`/api/studio/${encodeURIComponent(latest.studioId)}/control`, { method: "POST",
        headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "resume" }) }); libDraw(); }
      catch (error) { blocker.textContent = error.message; }
    } }, icon("play"), "Resume");
    card.append(el("div", { class: "lib-production-active" },
      el("div", { class: "row" }, el("span", { class: `tag ${latest.status === "completed" ? "lime" : "dark"}` }, latest.status),
        el("span", { class: "tag dark" }, `${progress.completedScenes || 0}/${progress.scenesTotal || 0} clips`)),
      el("div", { class: "prod-progress wide" }, el("i", { style: { width: `${progress.percent || 0}%` } })),
      blocker, el("div", { class: "row" }, resume,
        el("a", { class: "btn small ghost", href: `#/productions/${encodeURIComponent(item.id)}?tab=studio` }, "Open Studio"))));
    if (["needs_attention", "paused"].includes(latest.status)) {
      api(`/api/studio/${encodeURIComponent(latest.studioId)}`).then((status) => {
        const message = status.error || status.activeBlockers?.[0];
        if (message) blocker.textContent = message;
      }).catch(() => {});
    }
  } else {
    card.append(el("p", { class: "help" }, "No autonomous studio run yet."));
  }
  const artifacts = productionArtifacts(snapshot ?? item);
  if (artifacts) card.append(artifacts);
  return card;
}

function librarySections(episodes, studios, productions, snapshots) {
  if (libTab === "all") {
    const finished = el("section", { class: "lib-section" },
      el("div", { class: "sec-head" }, el("div", {}, el("h2", { class: "display" }, t("lib.finished")),
        el("p", {}, t("lib.finished.sub")))),
      episodes.length ? el("div", { class: "lib-episode-grid" }, ...episodes.map((row) => episodeCard(row, { featured: true })))
        : el("div", { class: "empty" }, t("lib.noepisodes")));
    const independent = el("section", { class: "lib-section" },
      el("div", { class: "sec-head" }, el("div", {}, el("h2", { class: "display" }, t("lib.independent")),
        el("p", {}, t("lib.independent.sub"))),
        el("button", { class: "pill-link", type: "button", onclick: () => { libTab = "generations"; libDraw(); } }, t("lib.generations"), icon("chevR"))));
    const host = el("div"); independent.append(host);
    const dispose = feedView(host, { filter: (entry) => !productionGeneration(entry), limit: 12,
      empty: () => el("div", { class: "empty" }, t("lib.empty"), " ", el("a", { class: "more", href: "#/image" }, t("explore.start"), icon("chevR"))) });
    return { nodes: [finished, independent], dispose };
  }
  if (libTab === "productions") {
    const lastDelivery = (id) => Math.max(0, ...episodes.filter((row) => row.productionId === id).map((row) => Date.parse(row.deliveredAt || 0) || 0));
    const ordered = [...productions].sort((a, b) => {
      const aDelivered = lastDelivery(a.id), bDelivered = lastDelivery(b.id);
      if (Boolean(aDelivered) !== Boolean(bDelivered)) return aDelivered ? -1 : 1;
      if (aDelivered && bDelivered && aDelivered !== bDelivered) return bDelivered - aDelivered;
      const aActive = studios.some((row) => row.productionId === a.id && ["running", "prepared", "queued", "needs_attention"].includes(row.status));
      const bActive = studios.some((row) => row.productionId === b.id && ["running", "prepared", "queued", "needs_attention"].includes(row.status));
      if (aActive !== bActive) return aActive ? -1 : 1;
      return String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""));
    });
    const cards = ordered.map((item) => productionCard(item, snapshots[item.id], episodes.filter((row) => row.productionId === item.id),
      studios.filter((row) => row.productionId === item.id)));
    const firstDelivered = ordered.find((item) => episodes.some((row) => row.productionId === item.id));
    if (firstDelivered) void productionSnapshot(firstDelivered.id).catch(() => {});
    return { nodes: [cards.length ? el("div", { class: "lib-production-list" }, ...cards)
      : el("div", { class: "empty" }, t("lib.noproductions"), " ", el("a", { class: "more", href: "#/productions" }, t("lib.openproductions"), icon("chevR")))], dispose: null };
  }
  if (libTab === "generations") {
    const used = [...new Set(feed.list().map((e) => e.app))].map((id) => byId.get(id)).filter(Boolean);
    const filter = el("div", { class: "pills" }, ...(used.length > 1 ? [["", t("lib.allapps")], ...used.map((a) => [a.id, a.name])] : [])
      .map(([id, label]) => el("button", { type: "button", "aria-pressed": String(libApp === id), onclick: () => { libApp = id; libDraw(); } }, label)),
      el("button", { type: "button", "aria-pressed": String(libIncludeProduction), onclick: () => { libIncludeProduction = !libIncludeProduction; libDraw(); } },
        icon("layers"), libIncludeProduction ? t("lib.prodgen.on") : t("lib.prodgen.off")));
    const host = el("div");
    const dispose = feedView(host, { app: libApp || null, filter: (entry) => libIncludeProduction || !productionGeneration(entry),
      empty: () => el("div", { class: "empty" }, t("lib.empty"), " ", el("a", { class: "more", href: "#/image" }, t("explore.start"), icon("chevR"))) });
    return { nodes: [filter, host], dispose };
  }
  const n = flags.count();
  const filter = el("div", { class: "pills" }, ...(n || libFlagged ? [[false, t("lib.allex")], [true, t("lib.flagged", { n })]].map(([on, label]) =>
    el("button", { type: "button", "aria-pressed": String(libFlagged === on), onclick: () => { libFlagged = on; libDraw(); } }, label)) : []));
  const withEx = apps.filter((a) => a.example?.full && (!libFlagged || flags.is(flags.key(a.id))));
  const grid = el("div"); masonry(grid, withEx.map((a) => exampleTile(a, withEx)), { min: 250 });
  const walls = libFlagged ? flaggedOptions() : [];
  return { nodes: [filter, ...(withEx.length || walls.length ? [grid, ...walls] : [el("div", { class: "empty" }, t(libFlagged ? "lib.noflag" : "explore.noex"))])], dispose: null };
}

export function libraryView() {
  let disposed = false;
  let disposeFeed = null;
  const tabs = el("div", { class: "tabs", role: "tablist" });
  const lab = el("button", { class: "pill-link lib-lab-link", type: "button", onclick: () => { libTab = "lab"; draw(); } }, icon("check"), t("lib.lab"));
  const body = el("div", { class: "lib-body", style: { display: "flex", flexDirection: "column", minHeight: "40vh" } });
  const draw = async () => {
    const seq = ++libSeq;
    disposeFeed?.(); disposeFeed = null;
    clearTimeout(libRefreshTimer); clearTimeout(libPollTimer);
    tabs.replaceChildren(...[["all", "film"], ["productions", "layers"], ["generations", "clock"]].map(([id, ic]) =>
      el("button", { type: "button", role: "tab", "aria-selected": String(libTab === id),
        onclick: () => { libTab = id; draw(); } }, icon(ic), t(`lib.${id}`))));
    lab.setAttribute("aria-pressed", String(libTab === "lab"));
    body.replaceChildren(el("div", { class: "empty" }, "Loading library…"));
    try {
      if (libTab === "lab") {
        const section = librarySections([], [], [], {});
        body.replaceChildren(...section.nodes);
        return;
      }
      const needEpisodes = libTab === "all" || libTab === "productions";
      const needStudios = libTab === "productions";
      const needProductions = libTab === "productions";
      const [episodeData, studioData, productionData] = await Promise.all([
        needEpisodes ? api("/api/library/episodes") : Promise.resolve({ episodes: [] }),
        needStudios ? api("/api/studio") : Promise.resolve({ studios: [] }),
        needProductions ? api("/api/productions") : Promise.resolve({ productions: [] }),
      ]);
      if (disposed || seq !== libSeq) return;
      const episodes = uniqueDeliveries(episodeData.episodes || []);
      const studios = studioData.studios || [];
      const productions = productionData.productions || [];
      const section = librarySections(episodes, studios, productions, {});
      disposeFeed = section.dispose;
      body.replaceChildren(...section.nodes);
      libSignature = JSON.stringify({
        episodes: episodes.map((row) => [row.studioId, row.deliveredAt, row.duration]),
        studios: studios.map((row) => [row.studioId, row.status, row.progress?.completedScenes, row.progress?.scenesTotal, row.stage]),
      });
      const schedulePoll = () => {
        clearTimeout(libPollTimer);
        libPollTimer = setTimeout(async () => {
          if (disposed || !["all", "productions"].includes(libTab)) return;
          try {
            const [nextEpisodes, nextStudios] = await Promise.all([
              api("/api/library/episodes"),
              libTab === "productions" ? api("/api/studio") : Promise.resolve({ studios: [] }),
            ]);
            const signature = JSON.stringify({
              episodes: uniqueDeliveries(nextEpisodes.episodes || []).map((row) => [row.studioId, row.deliveredAt, row.duration]),
              studios: (nextStudios.studios || []).map((row) => [row.studioId, row.status, row.progress?.completedScenes, row.progress?.scenesTotal, row.stage]),
            });
            if (signature !== libSignature) draw(); else schedulePoll();
          } catch { schedulePoll(); }
        }, 10000);
      };
      schedulePoll();
    } catch (error) {
      if (!disposed && seq === libSeq) body.replaceChildren(el("div", { class: "empty" }, error.message));
    }
  };
  libDraw = draw;
  draw();
  feed.load().catch(() => {});
  const offFlags = flags.on(() => { if (libTab === "lab") draw(); });
  const node = el("div", { class: "page library-page" },
    el("div", { class: "sec-head", style: { marginTop: "6px" } },
      el("div", {}, el("h2", { class: "display", style: { fontSize: "34px" } }, t("lib.title")), el("p", {}, t("lib.sub"))),
      lab),
    tabs,
    body);
  return { node, active: "library", dispose: () => { disposed = true; disposeFeed?.(); offFlags(); clearTimeout(libRefreshTimer); clearTimeout(libPollTimer); } };
}

// ------------------------------------------------------------------ VRAM map
export function vramView(gpu) {
  const list = apps.filter((a) => a.vram).sort((a, b) => b.vram.largest_phase_gb - a.vram.largest_phase_gb);
  const max = Math.max(48, ...list.map((a) => Math.max(a.vram.whole_gb, a.example?.peak_vram_gb || 0))) * 1.04;
  const pct = (gb) => `${Math.min(100, (gb / max) * 100)}%`;
  const rows = list.map((a) => {
    const fit = fitOf(a);
    const peak = a.example?.peak_vram_gb;
    return el("a", { class: "vrow", href: `#/app/${a.id}` },
      el("div", { class: "nm" }, el("b", {}, a.name), el("small", {}, `${a.pack} · ${a.vram.whole_gb} GB`)),
      el("div", { class: "vbar", title: `${t("vram.whole")} ${a.vram.whole_gb} GB · ${t("vram.phase")} ${a.vram.largest_phase_gb} GB${peak ? ` · ${t("vram.measured")} ${peak} GB` : ""}` },
        el("i", { class: "whole", style: { width: pct(a.vram.whole_gb) } }),
        el("i", { style: { width: pct(a.vram.largest_phase_gb) } }),
        peak ? el("b", { style: { left: pct(peak) } }) : null,
        el("u", { style: { left: pct(24) } }), el("u", { style: { left: pct(48) } })),
      el("span", { class: `fit ${fit?.[1] || ""}` }, fit ? t(fit[0]) : ""));
  });
  const live = gpu?.device?.vram_total_gb ? el("div", { class: "card", style: { marginBottom: "14px" } },
    el("h3", {}, icon("bolt"), t("vram.live", { name: gpu.device.name || "GPU", used: gpu.device.vram_used_gb, total: gpu.device.vram_total_gb })),
    el("div", { class: "vbar" }, el("i", { style: { width: `${(gpu.device.vram_used_gb / gpu.device.vram_total_gb) * 100}%` } }))) : null;
  const node = el("div", { class: "page" },
    el("div", { class: "sec-head", style: { marginTop: "6px" } }, el("div", {}, el("h2", { class: "display", style: { fontSize: "34px" } }, t("vram.title")), el("p", { style: { maxWidth: "80ch" } }, t("vram.sub")))),
    live,
    el("div", { class: "legend", style: { margin: "0 0 12px" } },
      el("span", {}, el("i", { style: { background: "rgba(255,255,255,.14)" } }), t("vram.whole")),
      el("span", {}, el("i", { style: { background: "var(--accent)" } }), t("vram.phase")),
      el("span", {}, el("i", { style: { background: "var(--pink)", width: "3px" } }), t("vram.measured"))),
    el("div", { class: "vrow", style: { background: "transparent", border: 0, cursor: "default", padding: "0 12px" } }, el("span"),
      el("div", { class: "vscale" }, el("span", { style: { left: pct(24) } }, "24 GB"), el("span", { style: { left: pct(48) } }, "48 GB")), el("span")),
    el("div", { class: "vtable" }, ...rows));
  return { node, active: "vram" };
}
