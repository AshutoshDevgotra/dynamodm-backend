import { Router, Response } from 'express';
import { authenticate, AuthRequest } from '../../middleware/auth';
import { KnowledgeBase } from '../../models/KnowledgeBase';
import { getLlmConfigStatus, runKnowledgeBaseAgent } from '../../services/aiAgent';
import { AppError } from '../../middleware/errorHandler';

const router = Router();
router.use(authenticate);

const normalizeFacts = (raw: unknown) =>
  Array.isArray(raw)
    ? raw
        .map((item: any) => ({
          title: String(item?.title || '').trim(),
          content: String(item?.content || '').trim(),
        }))
        .filter((f) => f.title && f.content)
        .slice(0, 100)
    : [];

const normalizeProducts = (raw: unknown) =>
  Array.isArray(raw)
    ? raw
        .map((item: any) => ({
          title: String(item?.title || '').trim(),
          description: String(item?.description || '').trim(),
          priceInr: item?.priceInr !== undefined && item?.priceInr !== null ? String(item.priceInr).trim() : '',
          productUrl: String(item?.productUrl || '').trim(),
          tags: Array.isArray(item?.tags)
            ? item.tags.map((t: unknown) => String(t).trim()).filter(Boolean)
            : typeof item?.tags === 'string'
            ? item.tags.split(',').map((t: string) => t.trim()).filter(Boolean)
            : [],
        }))
        .filter((p) => p.title && p.productUrl)
        .slice(0, 200)
    : [];

// GET /api/knowledge-base
router.get('/', async (req: AuthRequest, res: Response): Promise<void> => {
  const kb = await KnowledgeBase.findOne({ userId: req.user!.id }).lean();
  res.json({
    success: true,
    data: {
      knowledgeBase: kb || {
        aiReplyEnabled: false,
        systemPrompt: 'Reply briefly, warmly, and helpfully in English or Hinglish matching the customer message.',
        facts: [],
        products: [],
      },
      llm: getLlmConfigStatus(),
    },
  });
});

// POST /api/knowledge-base
router.post('/', async (req: AuthRequest, res: Response): Promise<void> => {
  const body = req.body || {};
  const aiReplyEnabled = Boolean(body.aiReplyEnabled);
  const systemPrompt =
    typeof body.systemPrompt === 'string' && body.systemPrompt.trim()
      ? body.systemPrompt.trim()
      : 'Reply briefly, warmly, and helpfully in English or Hinglish matching the customer message.';
  const facts = normalizeFacts(body.facts);
  const products = normalizeProducts(body.products);

  const knowledgeBase = await KnowledgeBase.findOneAndUpdate(
    { userId: req.user!.id },
    { $set: { aiReplyEnabled, systemPrompt, facts, products } },
    { upsert: true, new: true }
  ).lean();

  res.json({
    success: true,
    data: {
      knowledgeBase,
      llm: getLlmConfigStatus(),
    },
  });
});

// POST /api/knowledge-base/test
router.post('/test', async (req: AuthRequest, res: Response): Promise<void> => {
  const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
  if (!message) throw new AppError('Test message is required.', 400);

  const saved = await KnowledgeBase.findOne({ userId: req.user!.id }).lean();
  const facts = Array.isArray(req.body?.facts) ? normalizeFacts(req.body.facts) : saved?.facts || [];
  const products = Array.isArray(req.body?.products) ? normalizeProducts(req.body.products) : saved?.products || [];
  const systemPrompt =
    typeof req.body?.systemPrompt === 'string' && req.body.systemPrompt.trim()
      ? req.body.systemPrompt.trim()
      : saved?.systemPrompt || 'Reply briefly, warmly, and helpfully in English or Hinglish matching the customer message.';

  const result = await runKnowledgeBaseAgent({
    systemPrompt,
    facts,
    products,
    message,
  });

  res.json({
    success: true,
    data: {
      replyText: result.replyText,
      matchedProduct: result.matchedProductUrl
        ? { title: result.matchedProductTitle || 'View Product', productUrl: result.matchedProductUrl }
        : null,
      provider: result.provider,
    },
  });
});

export default router;
