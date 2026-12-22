import { logger } from '../utils/logger';
import type { IKnowledgeFact, IKnowledgeProduct } from '../models/KnowledgeBase';

export interface ConversationTurn {
  role: 'user' | 'assistant';
  text: string;
}

export interface AgentReplyResult {
  replyText: string;
  matchedProductUrl: string | null;
  matchedProductTitle: string | null;
  provider: 'gemini' | 'groq' | 'none';
}

/** Future integration placeholder: Shopify / Website product catalog sync. */
export interface ShopifySyncProvider {
  syncProducts(workspaceId: string, storeUrl: string): Promise<IKnowledgeProduct[]>;
}

/** Future integration placeholder: Vision model image-to-product matching. */
export interface VisionProductMatcher {
  matchImageToProduct(imageUrl: string, products: IKnowledgeProduct[]): Promise<IKnowledgeProduct | null>;
}

export function getLlmConfigStatus() {
  const geminiConfigured = Boolean(process.env.GEMINI_API_KEY?.trim());
  const groqConfigured = Boolean(process.env.GROQ_API_KEY?.trim());
  const activeProvider: 'gemini' | 'groq' | 'none' = geminiConfigured
    ? 'gemini'
    : groqConfigured
    ? 'groq'
    : 'none';
  return {
    geminiConfigured,
    groqConfigured,
    activeProvider,
    model: activeProvider === 'gemini' ? 'gemini-2.5-flash' : activeProvider === 'groq' ? 'llama-3.1-8b-instant' : null,
  };
}

function buildAgentPrompt(input: {
  systemPrompt: string;
  facts: IKnowledgeFact[];
  products: IKnowledgeProduct[];
  history: ConversationTurn[];
  message: string;
}): string {
  const factsText = input.facts.length
    ? input.facts.map((f, i) => `${i + 1}. ${f.title}: ${f.content}`).join('\n')
    : 'None provided.';

  const productsText = input.products.length
    ? input.products
        .map(
          (p, i) =>
            `${i + 1}. ${p.title}${p.priceInr ? ` (₹${p.priceInr})` : ''} — ${p.description || 'No description'} | URL: ${p.productUrl}${p.tags?.length ? ` | Tags: ${p.tags.join(', ')}` : ''}`
        )
        .join('\n')
    : 'None provided.';

  const historyText = input.history.length
    ? input.history.map((h) => `${h.role === 'user' ? 'Customer' : 'Brand'}: ${h.text}`).join('\n')
    : 'No prior messages.';

  return [
    'You are the official Instagram DM sales & support assistant for this brand.',
    `Brand instructions: ${input.systemPrompt || 'Reply briefly, warmly, and helpfully in English or Hinglish matching the customer message.'}`,
    '',
    'STRICT RULES:',
    '- ONLY use facts and products from the Knowledge Base below.',
    '- NEVER invent prices, URLs, discounts, policies, or order statuses.',
    '- Match the customer language (English or Hinglish) and keep replies concise (1-3 short sentences).',
    '- If the customer asks about a product/recommendation that matches the catalog, pick the best product and return its EXACT productUrl and title.',
    '- If nothing matches or you are unsure, politely let them know a team member will follow up.',
    '- Respond ONLY with valid JSON matching this exact shape (no markdown code fences):',
    '{"replyText":"...","matchedProductUrl":"https://..."|null,"matchedProductTitle":"..."|null}',
    '',
    'KNOWLEDGE BASE FACTS:',
    factsText,
    '',
    'PRODUCT CATALOG:',
    productsText,
    '',
    'RECENT CONVERSATION:',
    historyText,
    '',
    `CUSTOMER MESSAGE: ${input.message}`,
  ].join('\n');
}

function parseAgentJson(rawText: string, products: IKnowledgeProduct[]): Omit<AgentReplyResult, 'provider'> {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  const jsonSlice = start >= 0 && end > start ? cleaned.slice(start, end + 1) : cleaned;

  const parsed = JSON.parse(jsonSlice) as {
    replyText?: unknown;
    matchedProductUrl?: unknown;
    matchedProductTitle?: unknown;
  };

  const replyText = typeof parsed.replyText === 'string' && parsed.replyText.trim()
    ? parsed.replyText.trim()
    : 'Thanks for reaching out! Our team will get back to you shortly.';

  const candidateUrl = typeof parsed.matchedProductUrl === 'string' ? parsed.matchedProductUrl.trim() : '';
  const validProduct = candidateUrl
    ? products.find((p) => p.productUrl.trim() === candidateUrl)
    : undefined;

  return {
    replyText,
    matchedProductUrl: validProduct ? validProduct.productUrl.trim() : null,
    matchedProductTitle: validProduct
      ? (typeof parsed.matchedProductTitle === 'string' && parsed.matchedProductTitle.trim()
          ? parsed.matchedProductTitle.trim()
          : validProduct.title)
      : null,
  };
}

export async function runKnowledgeBaseAgent(input: {
  systemPrompt: string;
  facts: IKnowledgeFact[];
  products: IKnowledgeProduct[];
  history?: ConversationTurn[];
  message: string;
}): Promise<AgentReplyResult> {
  const prompt = buildAgentPrompt({
    systemPrompt: input.systemPrompt,
    facts: input.facts || [],
    products: input.products || [],
    history: input.history || [],
    message: input.message,
  });

  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  if (geminiKey) {
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(geminiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: {
              temperature: 0.3,
              responseMimeType: 'application/json',
            },
          }),
        }
      );
      if (!res.ok) {
        throw new Error(`Gemini API ${res.status}: ${await res.text()}`);
      }
      const data = (await res.json()) as any;
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (typeof text === 'string' && text.trim()) {
        return { ...parseAgentJson(text, input.products || []), provider: 'gemini' };
      }
    } catch (err: any) {
      logger.warn('AI Agent Gemini call failed, checking Groq fallback', { error: err?.message });
    }
  }

  const groqKey = process.env.GROQ_API_KEY?.trim();
  if (groqKey) {
    try {
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${groqKey}`,
        },
        body: JSON.stringify({
          model: 'llama-3.1-8b-instant',
          temperature: 0.3,
          response_format: { type: 'json_object' },
          messages: [{ role: 'user', content: prompt }],
        }),
      });
      if (!res.ok) {
        throw new Error(`Groq API ${res.status}: ${await res.text()}`);
      }
      const data = (await res.json()) as any;
      const text = data?.choices?.[0]?.message?.content;
      if (typeof text === 'string' && text.trim()) {
        return { ...parseAgentJson(text, input.products || []), provider: 'groq' };
      }
    } catch (err: any) {
      logger.warn('AI Agent Groq fallback failed', { error: err?.message });
    }
  }

  return {
    replyText: 'AI agent is not configured yet. Please add GEMINI_API_KEY (or GROQ_API_KEY) on the server.',
    matchedProductUrl: null,
    matchedProductTitle: null,
    provider: 'none',
  };
}
