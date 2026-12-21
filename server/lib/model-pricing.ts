/**
 * Estimated provider cost. These are approximate public list prices in USD per
 * million tokens. They are used only to estimate cost in the runtime usage
 * ledger; the provider invoice is the source of truth. Unknown models report 0.
 */
interface ModelRate {
  inputPerMillion: number;
  outputPerMillion: number;
}

const RATES: Record<string, ModelRate> = {
  'gpt-4o': { inputPerMillion: 2.5, outputPerMillion: 10 },
  'gpt-4o-mini': { inputPerMillion: 0.15, outputPerMillion: 0.6 },
  'gpt-4.1': { inputPerMillion: 2, outputPerMillion: 8 },
  'gpt-4.1-mini': { inputPerMillion: 0.4, outputPerMillion: 1.6 },
  o3: { inputPerMillion: 2, outputPerMillion: 8 },
  'o4-mini': { inputPerMillion: 1.1, outputPerMillion: 4.4 },
  'claude-sonnet-4-20250514': { inputPerMillion: 3, outputPerMillion: 15 },
  'claude-opus-4-20250514': { inputPerMillion: 15, outputPerMillion: 75 },
  'claude-3-7-sonnet-20250219': { inputPerMillion: 3, outputPerMillion: 15 },
  'claude-3-5-haiku-20241022': { inputPerMillion: 0.8, outputPerMillion: 4 },
  'gemini-2.5-pro': { inputPerMillion: 1.25, outputPerMillion: 10 },
  'gemini-2.5-flash': { inputPerMillion: 0.3, outputPerMillion: 2.5 },
  'gemini-2.0-flash': { inputPerMillion: 0.1, outputPerMillion: 0.4 },
  'deepseek-chat': { inputPerMillion: 0.27, outputPerMillion: 1.1 },
  'deepseek-reasoner': { inputPerMillion: 0.55, outputPerMillion: 2.19 },
  'grok-3': { inputPerMillion: 3, outputPerMillion: 15 },
  'grok-3-mini': { inputPerMillion: 0.3, outputPerMillion: 0.5 },
  'mistral-large-latest': { inputPerMillion: 2, outputPerMillion: 6 },
  'mistral-small-latest': { inputPerMillion: 0.2, outputPerMillion: 0.6 },
};

export function estimateProviderCostUsd(model: string | null | undefined, inputTokens: number, outputTokens: number): number {
  if (!model) return 0;
  const rate = RATES[model] ?? RATES[model.toLowerCase()];
  if (!rate) return 0;
  const input = (Math.max(0, inputTokens) / 1_000_000) * rate.inputPerMillion;
  const output = (Math.max(0, outputTokens) / 1_000_000) * rate.outputPerMillion;
  return Number((input + output).toFixed(8));
}

export function pricedModels(): string[] {
  return Object.keys(RATES);
}
