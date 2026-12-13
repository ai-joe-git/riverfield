// Audit the exact effective Qwen4 input for the Ref2VA prompt-writer task.
// It renders the installed tokenizer's native chat template for HIGH and XHIGH and records
// the HTTP payload fields, image order, authored system prompt presence and assistant prefix.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadRegistry, repoRoot } from "../server/registry.ts";
import { resolveNativeWriter, writerHash } from "../server/workspace-writer.ts";
import { qwen4Profile, qwen4RequestParameters } from "../server/qwen4-quality.ts";
import { readHalogenLaunchConfig } from "../server/halogen-runtime.ts";

const root = repoRoot();
const app = loadRegistry(root).apps.find((row) => row.id === "prompt-enhancer")!;
const config = readHalogenLaunchConfig();
const tokenizer = join(config.modelDir, config.tokenizerRel);
const akari = readFileSync(join(root, "out/media/suite404-official/Akari_Character_Sheet.png"));
const daichi = readFileSync(join(root, "out/media/suite404-official/Daichi_Character_Sheet.png"));
const user = `Use the two supplied character references in a short, warm scene inside a small neighbourhood café.
<Picture 1> is Akari, the young woman whose face, hair and clothing must stay consistent.
<Picture 2> is Daichi, the young man whose face, hair and clothing must stay consistent.
Akari sits by the window with a cup of tea; Daichi arrives with a folded letter and sits opposite her.
Dialogue: Akari: "You actually came." Daichi: "I said I would."
Keep the dialogue exactly as written. Use both references in the order supplied.`;
const native = resolveNativeWriter(app, "ref2va");
const quality = qwen4Profile("prompt-writer");
const parameters = qwen4RequestParameters(quality);
const python = "/home/zardoz/comfyui-vanilla-gfx1151/.venv/bin/python";

function renderTemplate(input: Record<string, unknown>): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(python, [join(root, "scripts/render-qwen4-template.py")], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve(stdout) : reject(new Error(`template renderer exited ${code}: ${stderr.slice(-2000)}`)));
    child.stdin.end(JSON.stringify(input));
  });
}
const rendered = JSON.parse(await renderTemplate({ tokenizer, system: native.system, user, images: 2, efforts: ["high", "xhigh"] })) as { efforts: Record<string, any> };
const directory = join(root, "docs", "validation", "qwen4-quality");
mkdirSync(directory, { recursive: true });
for (const [effort, row] of Object.entries(rendered.efforts)) {
  writeFileSync(join(directory, `ref2va-${effort}.txt`), row.text, "utf8");
}
const evidence = {
  schema: 1,
  createdAt: new Date().toISOString(),
  sources: [
    "https://huggingface.co/Qwen/Qwen4-35B-A3B (API Usage / Best Practices)",
    "https://huggingface.co/unsloth/Qwen4-35B-A3B-GGUF",
    "https://huggingface.co/Quat3rnion/Qwen4-35B-A3B-abliterated-Halogen",
    "https://github.com/peonist-ai/halogen-flash-server",
  ],
  task: { app: app.id, mode: "ref2va", systemSha256: writerHash(native.system), userSha256: writerHash(user),
    imageOrder: [{ slot: "image1", sha256: createHash("sha256").update(akari).digest("hex") },
      { slot: "image2", sha256: createHash("sha256").update(daichi).digest("hex") }] },
  requestProfile: { class: quality.task, reasoningEffort: quality.reasoningEffort, maxTokens: quality.maxTokens,
    maxThinkingTokens: quality.maxThinkingTokens, answerRoom: quality.answerRoom, parameters },
  payload: { roles: ["system", "user"], tools: null, previousMessages: 0,
    userContentOrder: ["image1", "image2", "text"],
    systemPromptExactlyAuthored: native.system },
  rendered,
};
writeFileSync(join(directory, "effective-prompt.json"), JSON.stringify(evidence, null, 2));
for (const [effort, row] of Object.entries(rendered.efforts)) {
  console.log(`${effort}: tokens=${row.tokens} sha256=${row.sha256} vision=${row.vision_blocks} authored_system=${row.authored_system_present} reasoning_line=${row.reasoning_system_line} assistant_prefix=${JSON.stringify(row.assistant_prefix.slice(0, 40))}`);
}
console.log(`Wrote ${directory}`);
