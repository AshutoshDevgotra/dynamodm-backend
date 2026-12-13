import dotenv from 'dotenv';
dotenv.config();

import app from './app';
import { connectDB } from './config/database';
import { logger } from './utils/logger';
import { startWorker } from './workers/dmWorker';

const PORT = Number(process.env.PORT) || 3000;

async function bootstrap() {
  try {
    if (!process.env.JWT_SECRET?.trim()) {
      logger.warn('JWT_SECRET not configured — using temporary fallback secret for local preview');
      process.env.JWT_SECRET = 'ai-studio-dev-jwt-secret';
    }
    if (process.env.NODE_ENV === 'production') {
      const missingProd = ['ENCRYPTION_KEY', 'RAZORPAY_WEBHOOK_SECRET'].filter((name) => !process.env[name]?.trim());
      if (missingProd.length) {
        logger.warn(`Production secrets missing (${missingProd.join(', ')}) — some features may be unavailable`);
      } else if (!/^[a-f0-9]{64}$/i.test(process.env.ENCRYPTION_KEY!.trim())) {
        logger.warn('ENCRYPTION_KEY should be 64 hex characters in production.');
      }
    }
    await connectDB();
    startWorker();
    app.listen(PORT, '0.0.0.0', () => {
      logger.info(`🚀 DynamoDM API server running on http://0.0.0.0:${PORT}`);
      logger.info(`📌 Environment: ${process.env.NODE_ENV || 'development'}`);
    });
  } catch (err) {
    logger.error('Failed to start server:', err);
    process.exit(1);
  }
}

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled rejection:', reason);
});

process.on('uncaughtException', (err) => {
  logger.error('Uncaught exception:', err);
  process.exit(1);
});

bootstrap();
