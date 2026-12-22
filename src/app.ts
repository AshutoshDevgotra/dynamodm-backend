import 'express-async-errors';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import morgan from 'morgan';
import cookieParser from 'cookie-parser';

import { globalLimiter } from './middleware/rateLimiter';
import { errorHandler, notFound } from './middleware/errorHandler';

import authRoutes from './modules/iam/auth';
import instagramOAuthRoutes from './modules/oauth/instagram';
import instagramWebhookRoutes from './modules/webhooks/instagram';
import automationRoutes from './modules/automations/automations';
import leadsRoutes from './modules/automations/leads';
import analyticsRoutes from './modules/analytics/analytics';
import paymentsRoutes from './modules/iam/payments';
import adminRoutes from './modules/iam/admin';
import creatorsRoutes from './modules/storefront/creators';
import linksRoutes from './modules/storefront/links';
import productsRoutes from './modules/storefront/products';
import storefrontPagesRoutes from './modules/storefront/pages';
import discoveryRoutes from './modules/campaigns/discovery';
import aiMatchingRoutes from './modules/campaigns/aiMatching';
import brandCampaignsRoutes from './modules/campaigns/brandCampaigns';
import paymentRoutes from './modules/payments/razorpay';
import academyRoutes from './modules/academy/academy';
import knowledgeBaseRoutes from './modules/ai/knowledgeBase';
import { CANONICAL_FRONTEND_URL } from './config/frontend';

const app = express();

// Render / reverse-proxy deployments set X-Forwarded-* headers.
app.set('trust proxy', 1);

// ─── Security ──────────────────────────────────────────────────────────────────
app.use(helmet({ referrerPolicy: { policy: 'no-referrer' } }));
const frontendOrigins = [process.env.FRONTEND_URL, process.env.CLIENT_URL]
  .filter((origin): origin is string => Boolean(origin?.trim()))
  .flatMap((origin) => origin.split(','))
  .map((origin) => origin.trim())
  .filter(Boolean);

if (process.env.NODE_ENV === 'production') {
  frontendOrigins.push(CANONICAL_FRONTEND_URL);
}

if (process.env.NODE_ENV !== 'production') {
  frontendOrigins.push('http://localhost:3000', 'http://localhost:3001');
}

app.use(cors({
  origin: frontendOrigins,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
}));

// ─── Parsing ───────────────────────────────────────────────────────────────────
app.use(express.json({
  limit: '256kb',
  verify: (req: any, _res, buf) => {
    req.rawBody = buf.toString('utf8');
  }
}));
app.use(express.urlencoded({ extended: true, limit: '64kb' }));
app.use(cookieParser());

// ─── Logging ───────────────────────────────────────────────────────────────────
if (process.env.NODE_ENV !== 'test') {
  // Do not write OAuth codes, signed states, or other query-string secrets to
  // access logs. Operational fields remain available for troubleshooting.
  app.use(morgan(':remote-addr :method :status :res[content-length] - :response-time ms'));
}

// ─── Rate Limiting ─────────────────────────────────────────────────────────────
// Skip global rate limiter for Instagram webhook
app.use((req, res, next) => {
  // Webhooks are protected by their signature, and authentication endpoints
  // have their own failed-attempt limiter. Keeping them out of the broad
  // request bucket prevents normal app polling from blocking signup/login or
  // Instagram connection.
  if (req.path === '/api/webhooks/instagram' || req.path.startsWith('/api/auth')) return next();
  return globalLimiter(req, res, next);
});

// ─── Health Check ──────────────────────────────────────────────────────────────
app.get('/', (_req, res) => res.json({ success: true, status: 'ok', timestamp: new Date().toISOString() }));
app.get('/health', (_req, res) => res.json({ status: 'ok', timestamp: new Date().toISOString() }));

// ─── API Routes ────────────────────────────────────────────────────────────────
app.use('/api/auth', authRoutes);
app.use('/api/instagram', instagramOAuthRoutes);
app.use('/api/webhooks/instagram', instagramWebhookRoutes);
app.use('/api/automations', automationRoutes);
app.use('/api/leads', leadsRoutes);
app.use('/api/analytics', analyticsRoutes);
app.use('/api/payments', paymentsRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/creators', creatorsRoutes);
app.use('/api/links', linksRoutes);
app.use('/api/products', productsRoutes);
app.use(storefrontPagesRoutes);
app.use('/api/discovery', discoveryRoutes);
app.use('/api/discovery', aiMatchingRoutes); // Merges routes
app.use('/api/brand-campaigns', brandCampaignsRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/academy', academyRoutes);
app.use('/api/knowledge-base', knowledgeBaseRoutes);

// ─── Error Handling ────────────────────────────────────────────────────────────
app.use(notFound);
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  const msg = String(err?.message || '');
  if (
    err?.name === 'MongooseError' ||
    err?.name === 'MongoNetworkError' ||
    err?.name === 'MongoServerSelectionError' ||
    msg.includes('buffering timed out') ||
    msg.includes('Client must be connected')
  ) {
    console.warn('[AI Studio] Database offline — returning mock empty response');
    if (req.method === 'GET') {
      return res.json(req.path.endsWith('s') || req.path.endsWith('s/') ? [] : {});
    }
    return res.status(503).json({ error: 'Service temporarily unavailable (database offline)' });
  }
  return next(err);
});
app.use(errorHandler);

export default app;
