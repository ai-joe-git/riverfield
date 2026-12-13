import assert from "node:assert/strict";
import test from "node:test";
import {
  FPS, MAX_STRETCH, SEVERE_LOW, allocateWindows, auditWindow, auditWindows, detectLanguage,
  framesForContent, marksSilence, pacingBlock, pacingBrief, snapLength, spokenText, windowBudget,
} from "../server/pacing.ts";

test("a native 175-frame window has a natural speech band, not a magic word count", () => {
  const budget = windowBudget(175);
  assert.equal(budget.seconds, 7.292);
  assert.equal(budget.unit, "word");
  assert.ok(budget.min >= 12 && budget.min <= 14, `min ${budget.min}`);
  assert.ok(budget.comfortable >= 18 && budget.comfortable <= 22, `comfortable ${budget.comfortable}`);
  assert.ok(budget.max >= 32 && budget.max <= 34, `max ${budget.max}`);
  // A longer window scales the band; the rate itself never changes with duration.
  const long = windowBudget(288);
  assert.ok(long.min > budget.min && long.max > budget.max);
});

test("CJK windows are measured in characters at their own rate", () => {
  const ja = windowBudget(175, { language: "ja" });
  assert.equal(ja.unit, "char");
  assert.ok(ja.min >= 22 && ja.min <= 26, `min ${ja.min}`);
  assert.ok(ja.max >= 60 && ja.max <= 68, `max ${ja.max}`);
});

test("language detection follows the script, then common words", () => {
  assert.equal(detectLanguage("彼女は窓の外を見ている"), "ja");
  assert.equal(detectLanguage("她在窗边看着雨"), "zh");
  assert.equal(detectLanguage("Она смотрит в окно"), "ru");
  assert.equal(detectLanguage("Elle regarde par la fenêtre avec une tasse"), "fr");
  assert.equal(detectLanguage("Ella mira por la ventana con una taza"), "es");
  assert.equal(detectLanguage("Sie schaut aus dem Fenster und nicht weg"), "de");
  assert.equal(detectLanguage("She looks out the window with the cup"), "en");
});

test("spokenText reads native dialogue, Dialogue blocks and quoted lines only", () => {
  const prompt = [
    "integrated_multimodal_description: [Shot 1] A woman waits.",
    'She (S1) says: <d>[English] I get off at the next station.</d>',
    "Dialogue:",
    "He answers quietly.",
    'The man (S2) whispers "Not yet."',
    "overall_soundscape: Rain on glass.",
  ].join("\n");
  const spoken = spokenText(prompt);
  assert.match(spoken, /I get off at the next station/);
  assert.match(spoken, /He answers quietly/);
  assert.match(spoken, /Not yet/);
  assert.doesNotMatch(spoken, /A woman waits/);
  assert.doesNotMatch(spoken, /Rain on glass/);
});

test("a long delivery description does not hide the quoted line", () => {
  const line = 'Cartman enthusiastically says in his distinctive high-pitched nasal American voice: "Guys, I found the greatest show ever made."';
  const spoken = spokenText(line);
  assert.match(spoken, /greatest show ever made/);
  const audit = auditWindow(line, 175);
  assert.equal(audit.count, 8);
  assert.equal(audit.level, "sparse", "8 words in 7.3 s is light, not broken");
});

test("intentional silence is recognised and never counted as a defect", () => {
  for (const marker of ["[no dialogue]", "[silence]", "wordless", "without dialogue", "Dialogue: none"])
    assert.equal(marksSilence(`A slow push over the empty street. ${marker}`), true);
  assert.equal(marksSilence("She says: <d>[English] Hello.</d>"), false);
  const audit = auditWindow("A slow push over the empty street. [no dialogue]", 175);
  assert.equal(audit.level, "silent");
  assert.equal(audit.severe, false);
});

test("a short line is not stretched over a long window", () => {
  const short = framesForContent('She says: <d>[English] It is late.</d>');
  assert.ok(short < 175, `a 4-word line needs ${short} frames, not a full scene`);
  assert.ok(short >= 5 && (short - 5) % 17 === 0, "always a native legal length");
});

test("a full dialogue window is at least a native scene", () => {
  const line = Array.from({ length: 24 }, (_, i) => `word${i}`).join(" ");
  const frames = framesForContent(`She says: <d>[English] ${line}.</d>`);
  assert.ok(frames >= 175, `24 words at a natural rate need ${frames} frames`);
  assert.ok((frames - 5) % 17 === 0);
});

test("a wordless action prompt is sized by its staged beats, not by dialogue", () => {
  const one = framesForContent("A hand reaches for the glass.");
  const several = framesForContent("A hand reaches for the glass. The glass tips. It falls. It shatters on the floor. Shards slide outward.");
  assert.ok(one >= 5 && one <= 175, `one beat ${one}`);
  assert.ok(several > one, "more staged action needs more time");
});

test("auditWindow distinguishes sparse, stretched, overfull and healthy windows", () => {
  const healthy = auditWindow('She says: <d>[English] ' + Array(25).fill("word").join(" ") + "</d>", 175);
  assert.equal(healthy.level, "ok");
  const severe = auditWindow('She says: <d>[English] Hi.</d>', 175);
  assert.equal(severe.level, "stretched");
  assert.equal(severe.severe, true);
  assert.ok(severe.count < Math.floor(severe.budget.min * SEVERE_LOW) + 1);
  const sparse = auditWindow('She says: <d>[English] ' + Array(9).fill("word").join(" ") + "</d>", 175);
  assert.equal(sparse.level, "sparse");
  assert.equal(sparse.severe, false);
  const dense = auditWindow('She says: <d>[English] ' + Array(80).fill("word").join(" ") + "</d>", 175);
  assert.equal(dense.level, "overfull");
  assert.equal(dense.severe, true);
  const visual = auditWindow("[Shot 1] The camera tracks the empty corridor.", 175);
  assert.equal(visual.level, "sparse");
  assert.equal(visual.severe, false, "a visual scene without speech is not broken");
});

test("auditWindows reports the plan-level verdict", () => {
  const good = auditWindows([
    { start: 0, end: 175, prompt: 'She says: <d>[English] ' + Array(24).fill("word").join(" ") + "</d>" },
    { start: 175, end: 350, prompt: "A wordless insert. [no dialogue]" },
  ]);
  assert.equal(good.level, "ok");
  assert.deepEqual(good.issues, []);
  const bad = auditWindows([{ start: 0, end: 175, prompt: 'She says: <d>[English] Hi.</d>' }]);
  assert.equal(bad.level, "fail");
  assert.equal(bad.issues[0].level, "stretched");
});

test("content-sized windows stay contiguous and legal", () => {
  const prompts = ["A short beat.", 'She says: <d>[English] ' + Array(20).fill("word").join(" ") + "</d>"];
  const allocation = allocateWindows(prompts);
  assert.equal(allocation.windows.length, 2);
  assert.equal(allocation.windows[0].start, 0);
  assert.equal(allocation.windows[0].end, allocation.windows[1].start);
  for (const window of allocation.windows) assert.ok(window.length >= 5 && (window.length - 5) % 17 === 0);
  assert.equal(allocation.windows[1].length, snapLength(framesForContent(prompts[1])));
});

test("a requested total is met with content, never by padding thin prompts", () => {
  const thin = allocateWindows(["One.", "Two.", "Three.", "Four."], { totalSeconds: 30 });
  assert.ok(thin.plannedFrames < 30 * FPS, "a thin plan does not become 30 s of slow motion");
  assert.ok(thin.shortfallSeconds > 5, `shortfall ${thin.shortfallSeconds}s`);
  assert.ok(thin.note && /Add scenes|cannot fill/.test(thin.note));
  assert.ok(thin.scale <= MAX_STRETCH);
});

test("rich prompts reach the requested total without exceeding the stretch cap", () => {
  const rich = "She says: <d>[English] " + Array(16).fill("word").join(" ") + "</d>";
  const allocation = allocateWindows(Array(4).fill(rich), { totalSeconds: 30 });
  assert.equal(allocation.windows.length, 4);
  assert.ok(allocation.scale >= 1 && allocation.scale <= MAX_STRETCH);
  assert.ok(Math.abs(allocation.plannedFrames / FPS - 30) < 1.2, `${allocation.plannedFrames / FPS}s`);
});

test("content longer than the requested total is not compressed", () => {
  const long = "She says: <d>[English] " + Array(30).fill("word").join(" ") + "</d>";
  const allocation = allocateWindows(Array(4).fill(long), { totalSeconds: 20 });
  assert.equal(allocation.scale, 1);
  assert.ok(allocation.overrunSeconds > 10);
  assert.ok(allocation.plannedFrames > 20 * FPS);
});

test("pacingBrief states the window's own budget", () => {
  const brief = pacingBrief(175, { language: "fr" });
  assert.match(brief, /7\.29 s/);
  assert.match(brief, /no fewer than 1[34]/);
  assert.match(brief, /\[no dialogue\]/);
});

test("the generated directive names the failure and the 1.0x rule", () => {
  const block = pacingBlock();
  assert.match(block, /PACING IS PART OF THE PROMPT/);
  assert.match(block, /1\.0x/);
  assert.match(block, /slow motion/);
  assert.match(block, /\[no dialogue\]/);
  assert.equal(block.split("<!-- RIVERFIELD PACING").length, 2, "one generated block, one marker");
});

test("a dense Ref2VA window is not mistaken for a shortfall by the visual cap", () => {
  // A real native H3 prompt carries reference definitions and staged action in one long block.
  const staged = Array.from({ length: 24 }, (_, i) => `At beat ${i + 1} the camera tracks a new action.`).join(" ");
  const dense = `subject_definitions: <Subject 1> is Daichi in <Picture 1>. summary: ${staged} <Subject 1> says: <d>[English] ${Array(20).fill("word").join(" ")}</d> overall_soundscape: room tone. non_diegetic_music: N/A.`;
  const frames = framesForContent(dense);
  assert.ok(frames >= 11 * FPS, `a dense window needs at least 11 s, got ${frames / FPS}s`);
  const allocation = allocateWindows([dense, dense], { totalSeconds: 22.5 });
  assert.ok(allocation.plannedFrames / FPS >= 21.5,
    `a dense two-window scene must reach its 22.5 s target, got ${(allocation.plannedFrames / FPS).toFixed(2)}s`);
  assert.ok(allocation.shortfallSeconds < 1.5);
});
