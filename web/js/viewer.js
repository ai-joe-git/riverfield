// The viewer: one result large, with what made it (prompt, settings, inputs, timings) and what
// to do next (recreate, download, compare, delete). Arrow keys move through the list it came from.
import { el, icon, fmtSeconds, toast } from "./util.js";
import { t, ago } from "./i18n.js";
import { byId, promptInput, resolveApp, isRetiredApp } from "./catalog.js";
import { fullMedia, thumb, downloadName, inputTile } from "./media.js";
import { hooks, feed, deleteButton, renderProduction } from "./feed.js";
import { flags, flagButton } from "./flags.js";

function optionLabel(inp, v) {
  if (Array.isArray(v)) return v.map((x) => optionLabel(inp, x)).join(inp.multiple?.ordered ? " → " : ", ");
  const o = (inp.options || []).find((x) => String(x.value) === String(v));
  return o ? o.label : String(v ?? "");
}

export function openViewer(items, startKey) {
  if (!items.length) return;
  let i = Math.max(0, items.findIndex((x) => x.key === startKey || x.id === startKey));
  let out = 0;
  const stage = el("div", { class: "stage" });
  const aside = el("aside");
  const modal = el("div", { class: "modal", role: "dialog", "aria-modal": "true" }, stage, aside);
  const prevFocus = document.activeElement;
  const close = () => {
    modal.remove();
    document.removeEventListener("keydown", onKey, true);
    document.body.style.overflow = "";
    prevFocus?.focus?.({ preventScroll: true });
  };
  const go = (d) => { i = (i + d + items.length) % items.length; out = 0; draw(); };
  const onKey = (e) => {
    if (e.target.closest?.("input, textarea")) return;
    if (e.key === "Escape") { e.stopPropagation(); close(); }
    else if (e.key === "ArrowRight" && items.length > 1) go(1);
    else if (e.key === "ArrowLeft" && items.length > 1) go(-1);
  };
  modal.addEventListener("click", (e) => { if (e.target === stage) close(); });

  function draw() {
    const item = items[i];
    // A parked engine still reopens: Recreate loads its timeline and references into the DWD app.
    const app = resolveApp(item.app);
    const retired = isRetiredApp(item.app);
    const output = item.outputs[out] || { type: item.type, url: item.full };
    // Inline geometry on purpose: an older ".modal .close { left }" rule used to fight the
    // stylesheet and the control ended up invisible over the media.
    // Absolute inside the stage on purpose: fixed put the cross over the side panel's own
    // controls. The stage is position:relative, so the control sits on the media's corner.
    const overlay = { position: "absolute", zIndex: "1000", width: "46px", height: "46px", borderRadius: "50%",
      display: "grid", placeItems: "center", background: "rgba(12, 14, 18, .92)", color: "#fff",
      border: "1px solid rgba(255, 255, 255, .38)", cursor: "pointer", boxShadow: "0 6px 24px rgba(0, 0, 0, .55)",
      backdropFilter: "blur(6px)" };
    const side = { position: "absolute", top: "50%", transform: "translateY(-50%)", zIndex: "4", width: "46px", height: "46px",
      borderRadius: "50%", display: "grid", placeItems: "center", background: "rgba(12, 14, 18, .82)", color: "#fff",
      border: "1px solid rgba(255, 255, 255, .3)", cursor: "pointer" };
    stage.replaceChildren(...[
      el("button", { class: "round close", type: "button", title: t("act.close"), "aria-label": t("act.close"),
        style: { ...overlay, top: "12px", left: "12px", right: "auto" }, onclick: close }, icon("x")),
      items.length > 1 ? el("button", { class: "round navb prev", type: "button", "aria-label": t("act.prev"),
        style: { ...side, left: "12px", top: "calc(50% + 34px)" }, onclick: () => go(-1) }, icon("chevL")) : null,
      fullMedia(output.type, output.url, { poster: item.poster }),
      items.length > 1 ? el("button", { class: "round navb next", type: "button", "aria-label": t("act.next"),
        style: { ...side, right: "12px", top: "calc(50% + 34px)" }, onclick: () => go(1) }, icon("chevR")) : null,
      item.outputs.length > 1 ? el("div", { class: "tabs", style: { position: "absolute", bottom: "14px", left: "50%", transform: "translateX(-50%)" } },
        ...item.outputs.map((o, k) => el("button", { type: "button", "aria-selected": String(k === out), onclick: () => { out = k; draw(); } },
          o.type === "video" ? t("view.video") : o.type === "text" ? t("view.text") : /last/i.test(o.name || "") ? t("view.lastframe") : `${k + 1}`))) : null].filter(Boolean));

    const pi = app ? promptInput(app) : null;
    const prompt = pi ? String(item.values?.[pi.id] ?? "") : "";
    const labels = Object.fromEntries((app?.inputs || []).map((x) => [x.id, x]));
    const settings = Object.entries(item.values || {}).filter(([k, v]) => labels[k] && !labels[k].hidden && labels[k] !== pi && labels[k].type !== "seed" && v !== "" && v !== null && v !== undefined && !(Array.isArray(v) && !v.length));
    // An image run can carry an empty render object ({}), not null: it has no profile, width or
    // upscale, and reading render.upscale.toUpperCase() threw before the side panel was drawn.
    const render = item.render && Object.keys(item.render).length ? item.render : null;
    const renderRows = render ? [
      [t("view.profile"), render.profile === "build" ? "Build & Test" : render.profile === "production" ? "Production" : "Legacy"],
      render.generation?.width ? [t("view.native"), `${render.generation.width} × ${render.generation.height} · ${Number(render.generation.megapixels).toFixed(2)} MP`] : null,
      render.output ? [t("view.final"), `${render.output.width} × ${render.output.height} · ${Number(render.output.megapixels).toFixed(2)} MP`] : null,
      render.upscale ? [t("view.upscale"), render.upscale === "off" ? t("view.upscale.off") : `${render.upscale.toUpperCase()} · ${render.upscale_linear_factor}× linear · ${render.upscale_pixel_area_factor}× pixels`] : null,
      item.timings?.nodes?.length ? [t("view.timings"), `${item.timings.nodes.length} nodes · ${fmtSeconds((item.timings.totalMs ?? 0) / 1000)}`] : null,
      item.lineage?.preview ? [t("view.lineage.preview"), item.lineage.preview] : null,
    ].filter(Boolean) : [];
    const stats = [
      item.seconds ? [icon("clock"), t("view.gpu", { s: fmtSeconds(item.seconds) })] : null,
      item.total && (!item.seconds || item.total - item.seconds > 2) ? [item.seconds ? null : icon("clock"), t("view.total", { s: fmtSeconds(item.total) })] : null,
      item.gpu ? [icon("chip"), item.gpu.split(",")[0]] : null,
      item.peak ? [t("view.peak", { gb: item.peak })] : null,
      item.seed !== null && item.seed !== undefined ? [icon("dice"), String(item.seed)] : null,
    ].filter(Boolean);
    const url = output.url;
    const lastFrame = item.outputs.find((o) => o.type === "image" && /last/i.test(o.name || ""));
    const canPromote = Boolean(byId.get(item.app)?.renderProfile?.supported) && item.status === "succeeded" && (item.render?.profile ?? "legacy") !== "production" && item.outputs.some((o) => o.type === "video");
    aside.replaceChildren(...[
      el("div", { class: "approw" }, app ? thumb({ ...item, kind: "example", card: app.example?.card || item.card, poster: app.example?.poster, type: app.example?.type || item.type }, { play: "none" }) : null,
        el("div", {}, el("b", {}, app?.name ?? item.app), el("small", {}, item.kind === "example" ? t("view.example") : ago(item.created)),
          retired && app ? el("small", { class: "dim" }, ` · recreated with ${app.name}`) : null)),
      prompt ? el("div", { style: { display: "grid", gap: "6px" } },
        el("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center" } }, el("small", { class: "dim" }, t("view.prompt")),
          el("button", { class: "btn small ghost", type: "button", onclick: () => navigator.clipboard?.writeText(prompt).then(() => toast(t("toast.copied"))) }, icon("copy"), t("act.copy"))),
        el("div", { class: "prompt" }, prompt)) : null,
      stats.length ? el("div", { class: "statline" }, ...stats.map((s) => el("span", {}, ...s))) : null,
      renderRows.length ? el("div", { style: { display: "grid", gap: "8px" } }, el("small", { class: "dim" }, t("view.render")),
        el("dl", { class: "vals" }, ...renderRows.flatMap(([k, v]) => [el("dt", {}, k), el("dd", {}, String(v))]))) : null,
      settings.length ? el("div", { style: { display: "grid", gap: "8px" } }, el("small", { class: "dim" }, t("view.settings")),
        el("dl", { class: "vals" }, ...settings.flatMap(([k, v]) => [el("dt", {}, labels[k].label),
          el("dd", {}, labels[k].type === "select" ? optionLabel(labels[k], v) : labels[k].type === "toggle" ? (v === true || v === "true" ? "✓" : "—") : String(v))]))) : null,
      item.inputs.length ? el("div", { style: { display: "grid", gap: "8px" } }, el("small", { class: "dim" }, t("view.inputs")),
        el("div", { class: "ins-row" }, ...item.inputs.map((x) => el("figure", {},
          inputTile(x, { href: x.file }), el("figcaption", {}, x.label))))) : null,
      (item.render?.referenceManifest || []).length ? el("div", { style: { display: "grid", gap: "8px" } },
        el("small", { class: "dim" }, t("view.references")),
        el("div", { class: "ins-row" }, ...(item.render.referenceManifest || []).map((picture) => {
          const production = item.lineage?.production;
          const href = production && picture.assetId ? `/api/productions/${encodeURIComponent(production)}/media?assetId=${encodeURIComponent(picture.assetId)}&w=320` : undefined;
          return el("figure", {}, href ? el("img", { src: href, alt: picture.label, loading: "lazy" }) : null,
            el("figcaption", {}, `Picture ${picture.picture} · ${picture.label} (${picture.kind})`));
        }))) : null,
      el("div", { class: "acts", style: { flexWrap: "wrap" } },
        canPromote ? el("button", { class: "btn lime", type: "button", title: t("act.production.hint"),
          onclick: () => renderProduction(item).then(() => close()).catch((err) => toast(err.message, { error: true })) }, icon("spark"), t("act.production")) : null,
        app ? el("button", { class: canPromote ? "btn ghost" : "btn lime", type: "button", onclick: () => { close(); hooks.recreate?.(item); } }, icon("redo"), t("act.recreate")) : null,
        url ? el("a", { class: "btn ghost", href: url, download: downloadName(item, url) }, icon("download"), t("act.download")) : null,
        url && output.type !== "audio" && hooks.useIn ? el("button", { class: "btn ghost", type: "button", onclick: (ev) => hooks.useIn(ev.currentTarget, { ...item, full: url, type: output.type }, close) }, icon("send"), t("act.usein")) : null,
        lastFrame && hooks.useIn ? el("button", { class: "btn ghost", type: "button", onclick: (ev) => hooks.useIn(ev.currentTarget, { ...item, full: lastFrame.url, type: "image" }, close) }, icon("send"), t("act.uselast")) : null,
        el("button", { class: "btn ghost", type: "button", onclick: () => { close(); hooks.compare?.({ ...item, full: url, type: output.type }); } }, icon("compare"), t("act.compare")),
        item.kind === "example" && app ? flagButton(flags.key(app.id)) : null,
        el("button", { class: "btn ghost", type: "button", onclick: close }, icon("x"), t("act.close")),
        item.kind === "history" ? deleteButton(async () => {
          await feed.remove(item.id);
          items.splice(i, 1);
          if (!items.length) close(); else { i = Math.min(i, items.length - 1); draw(); }
        }, "btn ghost danger") : app ? el("a", { class: "btn ghost", href: `#/app/${app.id}`, onclick: close }, icon("ext"), t("act.open")) : null)].filter(Boolean));
  }

  // Append first: one bad metadata field must never leave the click doing nothing.
  document.body.append(modal);
  try { draw(); }
  catch (error) { console.error("viewer:", error); stage.replaceChildren(el("div", { class: "empty" }, "This run's metadata could not be read.")); }
  document.body.style.overflow = "hidden";
  document.addEventListener("keydown", onKey, true);
  modal.querySelector(".close")?.focus({ preventScroll: true });
  return close;
}
