import { OpenAICompatibleClient } from './openai-compatible.js';
import type { LLMConfig, LLMProvider, ReviewResponse } from '../types.js';

export interface LLMClient {
  complete(prompt: string): Promise<ReviewResponse>;
}

export function createLLMClient(provider: LLMProvider | undefined, config: LLMConfig): LLMClient {
  if (!provider || provider === 'openai-compatible') {
    return new OpenAICompatibleClient(config);
  }
  if (provider === 'groq' || provider === 'openrouter') {
    return new OpenAICompatibleClient(config, true);
  }
  throw new Error(`Unsupported provider ${provider}`);
}
