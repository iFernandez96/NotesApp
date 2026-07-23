/**
 * OpenAI calls (Responses API). Only ever invoked from the background worker.
 */
import { callCodex, extractJson } from './codex';
import type { AiDraft } from './messages';
import type { Settings } from './types';

const API_URL = 'https://api.openai.com/v1/responses';
const MODELS_URL = 'https://api.openai.com/v1/models';

const DRAFT_SCHEMA = {
  type: 'object',
  properties: {
    term: { type: 'string', description: 'The command, flag, or concept being defined' },
    definition: {
      type: 'string',
      description: 'Plain, terse explanation. 1-3 sentences. No fluff.',
    },
    example: {
      type: 'string',
      description: 'One realistic runnable shell example, or empty string if not applicable',
    },
    tags: {
      type: 'array',
      items: { type: 'string' },
      description: '1-3 lowercase topic tags like networking, bash, permissions',
    },
  },
  required: ['term', 'definition', 'example', 'tags'],
  additionalProperties: false,
} as const;

const SYSTEM = `You are a terse Linux reference for a cybersecurity student.
Explain commands, flags, and concepts precisely and briefly, like a good man page
crossed with a knowledgeable mentor. Prefer concrete examples over theory.
Never pad with pleasantries.`;

async function callOpenAI(settings: Settings, input: string, json: boolean): Promise<string> {
  if (!settings.openaiKey) {
    throw new Error('No OpenAI key set. Add one in Settings.');
  }
  const body: Record<string, unknown> = {
    model: settings.model,
    instructions: SYSTEM,
    input,
  };
  if (json) {
    body.text = {
      format: { type: 'json_schema', name: 'note_draft', schema: DRAFT_SCHEMA, strict: true },
    };
  }
  const res = await fetch(API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${settings.openaiKey}`,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const detail = await res.json().catch(() => null);
    const msg = detail?.error?.message ?? `${res.status} ${res.statusText}`;
    throw new Error(`OpenAI: ${msg}`);
  }
  const data = await res.json();
  const text = extractOutputText(data);
  if (!text) throw new Error('OpenAI returned an empty response');
  return text;
}

/** Pull the assistant text out of a Responses API payload. */
function extractOutputText(data: any): string {
  if (typeof data.output_text === 'string' && data.output_text) return data.output_text;
  const parts: string[] = [];
  for (const item of data.output ?? []) {
    if (item.type !== 'message') continue;
    for (const chunk of item.content ?? []) {
      if (chunk.type === 'output_text' && chunk.text) parts.push(chunk.text);
    }
  }
  return parts.join('');
}

/**
 * Codex returns free text, so we can't lean on json_schema. Spell the shape out
 * in the prompt and append it to the same SYSTEM instructions the API path uses,
 * then dig the JSON back out of whatever prose Codex wrapped around it.
 */
const JSON_INSTRUCTION = `Respond with ONLY a JSON object, no prose and no code fences, shaped exactly:
{"term": string, "definition": string, "example": string, "tags": string[]}
- term: the command, flag, or concept being defined
- definition: plain, terse explanation, 1-3 sentences
- example: one realistic runnable shell example, or "" if not applicable
- tags: 1-3 lowercase topic tags`;

async function draft(settings: Settings, input: string): Promise<AiDraft> {
  if (settings.authMode === 'codex') {
    const prompt = `${SYSTEM}\n\n${input}\n\n${JSON_INSTRUCTION}`;
    return JSON.parse(extractJson(await callCodex(settings, prompt))) as AiDraft;
  }
  return JSON.parse(await callOpenAI(settings, input, true)) as AiDraft;
}

async function ask(settings: Settings, input: string): Promise<string> {
  if (settings.authMode === 'codex') {
    return callCodex(settings, `${SYSTEM}\n\n${input}`);
  }
  return callOpenAI(settings, input, false);
}

export async function explainSelection(
  settings: Settings,
  text: string,
  pageTitle: string,
): Promise<AiDraft> {
  const input = `I highlighted this while reading a page titled "${pageTitle}":\n\n${text}\n\nExplain it as a note I can study later. If it is a command or flag, use that as the term.`;
  return draft(settings, input);
}

export async function autofillTerm(settings: Settings, term: string): Promise<AiDraft> {
  const input = `Write a study note for the Linux/networking term: ${term}`;
  return draft(settings, input);
}

export async function askQuestion(settings: Settings, question: string): Promise<string> {
  return ask(settings, question);
}

/** Model ids that make no sense as a text-generation model for this app. */
const NON_CHAT = /embedding|whisper|tts|audio|realtime|transcribe|image|dall-e|moderation|search|codex|davinci|babbage|guard/i;

/**
 * List the chat-capable models the key can use, best-first. Used to populate
 * the model picker in Settings instead of a blind text field.
 */
export async function listModels(settings: Settings): Promise<string[]> {
  if (!settings.openaiKey) {
    throw new Error('No OpenAI key set. Add one in Settings.');
  }
  const res = await fetch(MODELS_URL, {
    headers: { Authorization: `Bearer ${settings.openaiKey}` },
  });
  if (!res.ok) {
    const detail = await res.json().catch(() => null);
    const msg = detail?.error?.message ?? `${res.status} ${res.statusText}`;
    throw new Error(`OpenAI: ${msg}`);
  }
  const data = await res.json();
  const ids: string[] = (data.data ?? [])
    .map((m: { id?: string }) => m.id)
    .filter((id: unknown): id is string => typeof id === 'string')
    .filter((id: string) => (id.startsWith('gpt') || /^(o\d|chatgpt)/.test(id)) && !NON_CHAT.test(id));
  return ids.sort();
}
