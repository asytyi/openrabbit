export type ReviewMode = 'summary' | 'inline' | 'both';
export type LLMProvider = 'openai-compatible' | 'groq' | 'openrouter';
export type ReviewLanguage = 'en' | 'ru';
export type ToneMode = 'balanced' | 'direct' | 'supportive';
export type ReviewLens = 'default' | 'security' | 'socratic' | 'performance' | 'scope-guard';
export interface LLMConfig {
  apiKey: string;
  apiUrl: string;
  model: string;
  signal?: AbortSignal;
}
export type ReviewCommentType = 'bug' | 'scope-drift' | 'reuse' | 'security' | 'question' | 'suggestion' | 'style';
export interface ReviewSummary {
  verdict?: string;
  primaryGoal?: string;
  overview?: string;
  scopeAssessment?: string;
  riskAssessment?: string;
  reuseNotes: string[];
  actionItems: string[];
}
export interface ReviewComment {
  path: string;
  line: number;
  body: string;
  type?: ReviewCommentType;
  fix?: string;
  suggestion?: string;
  existingThreadId?: number;
}
export interface ReviewResponse {
  summary: ReviewSummary;
  comments: ReviewComment[];
  separatePrSuggestions: string[];
  requestedFiles?: string[];
}
export interface ReviewScope {
  baseBranchPattern: string | readonly string[];
  requester?: string;
  repositoryId?: number;
  organization?: string;
}
export interface ReviewContext {
  owner: string;
  repo: string;
  pullNumber: number;
  githubToken: string;
  scope?: ReviewScope;
  hosted?: {
    marker: string;
    signal: AbortSignal;
    summaryReview?: { id: number; botLogin: string };
    reportOperation?: (operation: string) => void;
    progress?: {
      start: () => Promise<void>;
      update: (message: string) => Promise<void>;
      remove: () => Promise<void>;
    };
  };
  llmProvider?: LLMProvider;
  llmApiUrl: string;
  llmApiKey: string;
  llmModel: string;
  reviewMode: ReviewMode;
  reviewLanguage?: ReviewLanguage;
  toneMode: ToneMode;
  reviewLens: ReviewLens;
  debiasedMode: boolean;
}
