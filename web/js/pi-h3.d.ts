export const PI_H3_VERSION: string;
export const PI_H3_ADAPTERS: { 2: string; 4: string };
export const PI_H3_LEGACY_ADAPTERS: Record<string, string>;
export const PI_H3_PROFILES: {
  build: { megapixels: number; steps: number; adapter: string };
  production: { megapixels: number; steps: number; adapter: string };
};

export type PiH3GraphAudit = {
  version: string;
  adapters: { twoStep?: string; fourStep?: string; extra: Array<{ node: string; name: string }> };
  scheduler?: { node: string; inputs: Record<string, unknown> };
  shifts?: { node: string; inputs: Record<string, unknown> };
  issues: string[];
};

export function piH3AdapterForSteps(steps: unknown): string;
export function migratePiH3AdapterName(value: unknown): unknown;
export function migratePiH3AdapterNames<T>(value: T, depth?: number): T;
export function migratePiH3AdapterNamesInPlace<T>(value: T, depth?: number): T;
export function piH3GraphAudit(graph: unknown): PiH3GraphAudit;
export function piH3PipelineMetadata(
  app: { id?: string; inputs?: Array<{ id: string; options?: Array<{ value: unknown }> }> },
  values?: Record<string, unknown>,
): {
  name: string;
  version: string;
  adapters: { two_step: string; four_step: string };
  selected_adapter: string;
  steps: number;
} | null;
