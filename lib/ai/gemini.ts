import { GoogleGenAI } from '@google/genai';
import { type GeminiRuntimeConfig } from '../config.js';
import { redactString } from '../logger.js';
import { isRetryableHttpStatus, RetryableUpstreamError, withTransientRetry } from '../retry.js';

export interface GenerateReplyInput {
  userMessage: string;
  systemInstruction?: string;
  model?: string;
  timeoutMs?: number;
}

export interface GenerateReplyOutput {
  replyText: string;
  model: string;
  latencyMs: number;
}

export interface GeminiTextGenerator {
  generateReply: (input: GenerateReplyInput) => Promise<GenerateReplyOutput>;
}

export class GeminiGenerationError extends Error {
  public readonly code: string;
  public readonly statusCode?: number;

  constructor(message: string, code = 'GEMINI_GENERATION_FAILED', statusCode?: number) {
    super(message);
    this.name = 'GeminiGenerationError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

function extractHttpStatus(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const candidate = err as { status?: unknown; statusCode?: unknown };
  if (typeof candidate.status === 'number') return candidate.status;
  if (typeof candidate.statusCode === 'number') return candidate.statusCode;
  return undefined;
}

function isAbortOrTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === 'AbortError' || err.name === 'TimeoutError' || /timeout|timed out/i.test(err.message);
}

/**
 * Server-side Gemini client using the official `@google/genai` SDK
 * (`Interactions API`, `store: false` for patient privacy) with bounded timeouts and retries.
 */
export class SdkGeminiTextGenerator implements GeminiTextGenerator {
  private readonly config: GeminiRuntimeConfig;
  private readonly client: GoogleGenAI;

  constructor(config: GeminiRuntimeConfig) {
    this.config = config;
    this.client = new GoogleGenAI({
      apiKey: config.apiKey,
      httpOptions: {
        timeout: config.timeoutMs,
      },
    });
  }

  public async generateReply(input: GenerateReplyInput): Promise<GenerateReplyOutput> {
    const startedAt = Date.now();
    const model = input.model?.trim() || this.config.model;
    const systemInstruction = input.systemInstruction?.trim() || this.config.systemInstruction;
    const timeoutMs = input.timeoutMs ?? this.config.timeoutMs;
    const trimmedPrompt = input.userMessage.trim();

    if (!trimmedPrompt) {
      throw new GeminiGenerationError('Cannot generate AI reply for empty text input', 'EMPTY_INPUT');
    }

    try {
      const replyText = await withTransientRetry(
        async () => {
          const interaction = await this.client.interactions.create(
            {
              model,
              input: trimmedPrompt.slice(0, 2000),
              system_instruction: systemInstruction,
              store: false,
              generation_config: {
                temperature: 0.4,
                max_output_tokens: 300,
              },
            },
            {
              signal: AbortSignal.timeout(timeoutMs),
              timeout: timeoutMs,
              maxRetries: 0,
            }
          );

          const text = interaction.output_text?.trim();
          if (!text) {
            throw new GeminiGenerationError('Gemini returned an empty response', 'GEMINI_EMPTY_RESPONSE', 502);
          }
          return text;
        },
        {
          maxAttempts: this.config.maxRetries + 1,
          baseDelayMs: 150,
          maxDelayMs: 800,
          shouldRetry: (err) => {
            if (isAbortOrTimeoutError(err)) return true;
            const status = extractHttpStatus(err);
            if (status !== undefined) {
              return isRetryableHttpStatus(status);
            }
            if (err instanceof GeminiGenerationError && err.code === 'GEMINI_EMPTY_RESPONSE') {
              return false;
            }
            return err instanceof RetryableUpstreamError || err instanceof TypeError;
          },
        }
      );

      return {
        replyText,
        model,
        latencyMs: Date.now() - startedAt,
      };
    } catch (err) {
      if (err instanceof GeminiGenerationError) {
        throw err;
      }
      const status = extractHttpStatus(err);
      const safeMsg = err instanceof Error ? redactString(err.message) : 'Gemini request failed';
      throw new GeminiGenerationError(
        safeMsg,
        isAbortOrTimeoutError(err) ? 'GEMINI_TIMEOUT' : 'GEMINI_UPSTREAM_ERROR',
        status
      );
    }
  }
}

export function createGeminiTextGenerator(config: GeminiRuntimeConfig | null): GeminiTextGenerator | null {
  if (!config) return null;
  return new SdkGeminiTextGenerator(config);
}
