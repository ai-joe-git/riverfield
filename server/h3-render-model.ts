import type { ApiWorkflow } from "./registry.ts";

/** The Flash alternative has its own checkpoint format and learned sigma schedule. */
export function wireHyperFlowAlternative(graph: ApiWorkflow): void {
  const shift = graph.h3_w6_shift;
  const unet = graph["1"];
  if (!shift || typeof unet?.inputs.unet_name !== "string" ||
      !unet.inputs.unet_name.includes("_hyperflow_flash_")) return;

  const sigmas = Object.values(graph).find(node => node.class_type === "BetaSamplingScheduler");
  if (!sigmas) return;
  unet.class_type = "HyperFlowINT8Loader";
  unet.inputs = { unet_name: unet.inputs.unet_name, patcher: "legacy" };
  sigmas.class_type = "HyperFlowSigmas";
  sigmas.inputs = { steps: sigmas.inputs.steps, model: sigmas.inputs.model };

  for (const node of Object.values(graph)) {
    for (const [field, value] of Object.entries(node.inputs)) {
      if (Array.isArray(value) && value[0] === "h3_w6_shift" && value[1] === 0)
        node.inputs[field] = shift.inputs.model;
    }
  }
  delete graph.h3_w6_shift;
}
