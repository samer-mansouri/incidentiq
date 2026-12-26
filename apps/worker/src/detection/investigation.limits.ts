export const STRATEGIES = ['rules', 'causal', 'llm_basic', 'llm_rag', 'llm_causal', 'agent', 'agent_memory'] as const;
export type Strategy = (typeof STRATEGIES)[number];

function bounded(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  return raw && Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback;
}

/** What one investigation may use. The engine applies its own ceilings on top of these. */
export function investigationLimits(env: NodeJS.ProcessEnv = process.env) {
  const strategy = STRATEGIES.find((s) => s === env.INVESTIGATION_STRATEGY) ?? 'agent_memory';
  return {
    strategy,
    max_query_rewrites: 1,
    max_input_tokens: Math.trunc(bounded(env.INVESTIGATION_MAX_INPUT_TOKENS, 9000, 1000, 12_000)),
    max_output_tokens: Math.trunc(bounded(env.INVESTIGATION_MAX_OUTPUT_TOKENS, 1800, 256, 4000)),
    max_tool_calls: Math.trunc(bounded(env.INVESTIGATION_MAX_TOOL_CALLS, 24, 0, 30)),
    max_generations: Math.trunc(bounded(env.INVESTIGATION_MAX_GENERATIONS, 3, 0, 8)),
    max_cost_usd: bounded(env.INVESTIGATION_MAX_COST_USD, 0.03, 0, 0.25),
  };
}
