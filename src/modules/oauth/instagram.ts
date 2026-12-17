import { Router, Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import axios from 'axios';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import { authenticate, requireActiveSubscription, AuthRequest } from '../../middleware/auth';
import { CreatorAccount } from '../../models/CreatorAccount';
import { AppError } from '../../middleware/errorHandler';
import { logger } from '../../utils/logger';
import {
  exchangeCodeForToken,
  exchangeToLongLivedToken,
  getProfile,
  getMedia,
} from '../../lib/instagram';
import {
  buildInstagramBusinessLoginUrl,
  getInstagramCallbackUrl,
  getOrangeFlowInstagramAppId,
  getOrangeFlowInstagramAppSecret,
  INSTAGRAM_REQUIRED_SCOPES,
} from '../../config/instagram';
import { getFrontendUrl } from '../../config/frontend';
import { getJwtSecret, getEncryptionKey } from '../../config/secrets';
import { OAUTH_NONCE_COOKIE, createOAuthNonce, setOAuthNonceCookie, clearOAuthNonceCookie, oauthNonceMatches } from '../../utils/oauthState';

import { PLANS } from '../../config/plans';
import { hasUnlimitedAccess } from '../../config/access';

const requireInstagramAccess = async (req: AuthRequest, res: Response, next: NextFunction): Promise<void> => {
  if (req.user?.isHouseOfOrange === true) { next(); return; }
  await requireActiveSubscription(req, res, next);
};

// Re-run the same authentication and subscription guards used at OAuth start.
// The browser does not send its bearer token to the callback, so use a short-lived
// internal token to resolve the current user and membership rather than trusting state.
async function getCallbackAccess(userId: string): Promise<AuthRequest> {
  const request: AuthRequest = {
    headers: { authorization: `Bearer ${jwt.sign({ id: userId }, getJwtSecret(), { expiresIn: '1m' })}` },
  };
  let status = 403;
  let message = 'Access denied.';
  const response: any = {
    status(code: number) { status = code; return this; },
    json(body: any) { message = body?.message || message; return this; },
  };
  let authenticated = false;
  await authenticate(request, response, () => { authenticated = true; });
  if (!authenticated) throw new AppError(message, status);
  let authorized = false;
  await requireInstagramAccess(request, response, () => { authorized = true; });
  if (!authorized) throw new AppError(message, status);
  return request;
}

function accountLimit(request: AuthRequest): number {
  if (request.user.role?.toUpperCase() === 'ADMIN' && hasUnlimitedAccess(request.user)) return -1;
  if (request.user.isHouseOfOrange === true) return 5;
  if (hasUnlimitedAccess(request.user)) return -1;
  return request.subscription?.features?.instagramAccountsLimit
    ?? PLANS[request.subscription?.plan as keyof typeof PLANS]?.instagramAccountsLimit
    ?? PLANS.free.instagramAccountsLimit;
}

function selectedAccountId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !mongoose.isValidObjectId(value)) {
    throw new AppError('Invalid Instagram account ID.', 400);
  }
  return value;
}

const router = Router();
const INSTAGRAM_API = 'https://graph.instagram.com/v23.0';
const STATUS_REFRESH_TTL_MS = 15 * 60 * 1000;
const POSTS_CACHE_TTL_MS = 60 * 1000;
const statusRefreshTimestamps = new Map<string, number>();
const postsCache = new Map<string, { posts: any[]; expiresAt: number }>();

function clearUserPostsCache(userId: string): void {
  const prefix = `${userId}:`;
  for (const key of postsCache.keys()) {
    if (key.startsWith(prefix)) postsCache.delete(key);
  }
}

const ALGO = 'aes-256-gcm';
// Resolved lazily per call (audit C3): no known fallback key, and a malformed
// ENCRYPTION_KEY fails cleanly instead of producing a short buffer at import.
const encryptionKey = () => getEncryptionKey();

function encryptToken(token: string): string {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv(ALGO, encryptionKey(), iv);
  let encrypted = cipher.update(token, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');
  return `${iv.toString('hex')}:${authTag}:${encrypted}`;
}

export function decryptToken(encrypted: string): string {
  const [ivHex, authTagHex, data] = encrypted.split(':');
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  const decipher = crypto.createDecipheriv(ALGO, encryptionKey(), iv);
  decipher.setAuthTag(authTag);
  let decrypted = decipher.update(data, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}

async function subscribeInstagramWebhooks(instagramUserId: string, accessToken: string): Promise<void> {
  await axios.post(`${INSTAGRAM_API}/${instagramUserId}/subscribed_apps`, null, {
    params: {
      subscribed_fields: 'comments,messages,messaging_postbacks',
      access_token: accessToken,
    },
  });
  logger.info(`✅ Subscribed Instagram account ${instagramUserId} to comment, live-comment, story-reply, and message webhooks`);
}

const MOBILE_REDIRECT_HTTPS_HOSTS = new Set(
  ['orangeflow.in', 'www.orangeflow.in', 'houseoforange.in', 'www.houseoforange.in',
    ...(process.env.MOBILE_REDIRECT_ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean)],
);

// Allowlist only (audit M7): the app scheme, our own https hosts, and Expo
// dev schemes outside production. Never an arbitrary https URL.
const isSafeMobileRedirect = (value: unknown): value is string => {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (/[\r\n]/.test(trimmed)) return false;
  let url: URL;
  try { url = new URL(trimmed); } catch { return false; }
  if (url.protocol === 'orangecreator:') return true;
  if ((url.protocol === 'exp:' || url.protocol === 'exps:') && process.env.NODE_ENV !== 'production') return true;
  return url.protocol === 'https:' && MOBILE_REDIRECT_HTTPS_HOSTS.has(url.hostname.toLowerCase());
};

router.get('/login', authenticate, requireInstagramAccess, async (req: AuthRequest, res: Response): Promise<void> => {
  const token = req.headers.authorization?.startsWith('Bearer ')
    ? req.headers.authorization.slice(7).trim()
    : '';
  if (!token) throw new AppError('A valid session is required to connect Instagram.', 401);
  const mobileRedirect = isSafeMobileRedirect(req.query.mobileRedirect)
    ? req.query.mobileRedirect.trim()
    : undefined;
  // The Instagram identity is only known at callback time; checking here would
  // prevent an account already at its limit from reconnecting an existing identity.
  const redirectUri = getInstagramCallbackUrl();
  logger.info('Starting Instagram OAuth flow', { redirectUri, hasMobileRedirect: Boolean(mobileRedirect) });
  // Bind the flow to this browser (audit H4): nonce in state + HttpOnly cookie.
  const nonce = createOAuthNonce();
  setOAuthNonceCookie(res, OAUTH_NONCE_COOKIE.instagram, nonce);
  const authUrl = buildInstagramBusinessLoginUrl({
    clientId: getOrangeFlowInstagramAppId(),
    redirectUri,
    state: jwt.sign(
      {
        sub: req.user!.id,
        purpose: 'instagram_oauth',
        wasHouseOfOrange: req.user!.isHouseOfOrange === true,
        ...(mobileRedirect ? { mobileRedirect } : {}),
        nonce,
      },
      getJwtSecret(),
      { expiresIn: '10m' },
    ),
  });

  res.json({ success: true, data: { authUrl } });
});

router.get('/profile/lookup', authenticate, requireInstagramAccess, async (req: AuthRequest, res: Response): Promise<void> => {
  const raw = typeof req.query.handle === 'string' ? req.query.handle : typeof req.query.url === 'string' ? req.query.url : '';
  const requestedUserId = typeof req.query.userId === 'string' ? req.query.userId.trim() : '';
  const username = raw.replace(/^https?:\/\/(www\.)?instagram\.com\//i, '').replace(/^@/, '').split(/[/?#]/)[0].trim().toLowerCase();
  if (!requestedUserId && (!username || !/^[a-z0-9._]{1,30}$/.test(username))) throw new AppError('Enter a valid Instagram handle, profile URL, or numeric user ID.', 400);
  if (requestedUserId && !/^\d{5,30}$/.test(requestedUserId)) throw new AppError('Instagram user ID must be numeric.', 400);

  const account = await CreatorAccount.findOne({ userId: req.user!.id, isConnected: true }).select('+igAccessToken');
  if (!account?.igAccessToken || !account.igUserId) throw new AppError('Connect an Instagram professional account before searching.', 409);
  const accessToken = decryptToken(account.igAccessToken);
  try {
    let profile: any;
    if (requestedUserId === account.igUserId || username === account.igUsername?.toLowerCase()) {
      profile = await getProfile(account.igUserId, accessToken);
    } else if (requestedUserId) {
      const response = await axios.get(`https://graph.instagram.com/v23.0/${requestedUserId}`, {
        params: {
          fields: 'user_id,username,name,profile_picture_url,followers_count,media_count,biography,account_type',
          access_token: accessToken,
        },
      });
      profile = response.data;
    } else {
      const response = await axios.get(`https://graph.facebook.com/v23.0/${account.igUserId}`, {
        params: {
          fields: `business_discovery.username(${username}){username,name,profile_picture_url,followers_count,media_count,biography}`,
          access_token: accessToken,
        },
      });
      profile = response.data?.business_discovery;
    }
    if (!profile) throw new AppError('Instagram profile was not found or is not available through Meta.', 404);
    res.json({ success: true, data: { profile: { ...profile, userId: profile.user_id || profile.id || requestedUserId, webUrl: profile.username ? `https://www.instagram.com/${profile.username}/` : null, isCurrentAccount: (profile.user_id || profile.id) === account.igUserId || profile.username?.toLowerCase() === account.igUsername?.toLowerCase() } } });
  } catch (error: any) {
    if (error instanceof AppError) throw error;
    logger.error('Instagram profile lookup failed:', error?.response?.data || error?.message || error);
    throw new AppError(error?.response?.data?.error?.message || 'Unable to search Instagram through Meta.', 502);
  }
});

router.get('/callback', async (req: Request, res: Response): Promise<void> => {
  const { code, state } = req.query as { code: string; state: string };
  if (!code) {
    res.status(400).send('No authorization code received.');
    return;
  }

  let userId = '';
  let wasHouseOfOrange = false;
  let mobileRedirect: string | undefined;
  try {
    const decoded = jwt.verify(state, getJwtSecret()) as { sub?: string; purpose?: string; wasHouseOfOrange?: boolean; mobileRedirect?: string; nonce?: string };
    if (decoded.purpose !== 'instagram_oauth' || !decoded.sub) throw new Error('Invalid OAuth state');
    if (!oauthNonceMatches(req, OAUTH_NONCE_COOKIE.instagram, decoded.nonce)) {
      throw new Error('OAuth state does not match this browser');
    }
    clearOAuthNonceCookie(res, OAUTH_NONCE_COOKIE.instagram);
    userId = decoded.sub;
    wasHouseOfOrange = decoded.wasHouseOfOrange === true;
    if (isSafeMobileRedirect(decoded.mobileRedirect)) {
      mobileRedirect = decoded.mobileRedirect;
    }
  } catch (err) {
    res.status(401).send('Access denied. Invalid or missing session token in state.');
    return;
  }

  try {
    const callbackRequest = await getCallbackAccess(userId);
    if (wasHouseOfOrange && callbackRequest.user.isHouseOfOrange !== true) {
      throw new AppError('House of Orange membership is no longer active.', 403);
    }
    const appId = getOrangeFlowInstagramAppId();
    const appSecret = getOrangeFlowInstagramAppSecret();
    const shortLivedRes = await exchangeCodeForToken(
      code,
      appId,
      appSecret,
      getInstagramCallbackUrl()
    );

    const { access_token: shortToken, user_id: igUserId } = shortLivedRes;
    logger.info(`✅ Got short-lived token for IG user ${igUserId}`);

    const longLivedRes = await exchangeToLongLivedToken(
      shortToken,
      appSecret
    );

    const { access_token: longToken, expires_in } = longLivedRes;
    logger.info(`✅ Exchanged to long-lived token (expires in ${expires_in}s)`);

    const igProfile = await getProfile(igUserId, longToken);
    const instagramUserId = igProfile.user_id || igUserId;
    logger.info(`✅ Fetched IG profile: @${igProfile.username} (${instagramUserId})`);

    // Revalidate immediately before modifying any account, including records owned
    // by other users, since access or limits may have changed during OAuth.
    const currentRequest = await getCallbackAccess(userId);
    if (wasHouseOfOrange && currentRequest.user.isHouseOfOrange !== true) {
      throw new AppError('House of Orange membership is no longer active.', 403);
    }
    const limit = accountLimit(currentRequest);
    if (limit !== -1) {
      const [existing, connectedCount] = await Promise.all([
        CreatorAccount.findOne({ userId, igUserId: instagramUserId, isConnected: true }),
        CreatorAccount.countDocuments({ userId, isConnected: true }),
      ]);
      if (!existing && connectedCount >= limit) {
        throw new AppError(`Your plan allows ${limit} connected Instagram account${limit === 1 ? '' : 's'}. Upgrade to connect more.`, 403);
      }
    }

    await CreatorAccount.updateMany(
      { igUserId: instagramUserId, userId: { $ne: new mongoose.Types.ObjectId(userId) } },
      {
        $set: { isConnected: false, scopes: [] },
        $unset: {
          igUserId: '',
          igUsername: '',
          igAccessToken: '',
          igTokenExpiresAt: '',
          name: '',
          profilePic: '',
          followersCount: '',
        },
      }
    );
    logger.info(`✅ Cleared duplicate CreatorAccounts for IG ${instagramUserId} (kept userId ${userId})`);

    const encryptedToken = encryptToken(longToken);
    const tokenExpiry = new Date(Date.now() + (expires_in || 60 * 60 * 24 * 60) * 1000);

    const updatePayload = {
      userId,
      igUserId: instagramUserId,
      igUsername: igProfile.username,
      igAccessToken: encryptedToken,
      igTokenExpiresAt: tokenExpiry,
      name: igProfile.username,
      profilePic: igProfile.profile_picture_url,
      followersCount: igProfile.followers_count,
      isConnected: true,
      reconnectRequired: false,
      reconnectReason: '',
      scopes: [...INSTAGRAM_REQUIRED_SCOPES],
    };

    try {
      await subscribeInstagramWebhooks(instagramUserId, longToken);
    } catch (subscriptionError: any) {
      logger.error('Failed to subscribe Instagram account to webhooks', subscriptionError?.response?.data || subscriptionError);
    }

    await CreatorAccount.findOneAndUpdate(
      { userId, igUserId: instagramUserId },
      { $set: updatePayload },
      { upsert: true, new: true }
    );
    clearUserPostsCache(userId);
    statusRefreshTimestamps.set(instagramUserId, Date.now());

    logger.info(`✅ OAuth complete for IG user ${igUserId}`);

    if (mobileRedirect) {
      const separator = mobileRedirect.includes('?') ? '&' : '?';
      res.redirect(
        302,
        `${mobileRedirect}${separator}connected=true&igUserId=${encodeURIComponent(instagramUserId)}&igUsername=${encodeURIComponent(igProfile.username || '')}`
      );
      return;
    }

    const frontendUrl = getFrontendUrl();
    // Complete the OAuth flow with a server-side redirect. This works in the
    // same browser tab and does not depend on callback-page JavaScript running.
    res.redirect(302, `${frontendUrl}/creator`);
  } catch (error: any) {
    logger.error('Instagram OAuth callback error:', error);
    res.status(error instanceof AppError ? error.statusCode : 400).send(`Authentication failed: ${error instanceof AppError ? error.message : 'Please try connecting Instagram again.'}`);
  }
});

router.get('/status', authenticate, requireInstagramAccess, async (req: AuthRequest, res: Response): Promise<void> => {
  const accounts = await CreatorAccount.find({ userId: req.user!.id }).sort({ updatedAt: -1 }).select('+igAccessToken').lean();
  const account = accounts.find((candidate) => candidate.isConnected) || accounts[0];
  const forceRefresh = req.query.refresh === 'true';

  if (account?.isConnected && account.igAccessToken && account.igUserId) {
    const lastRefresh = statusRefreshTimestamps.get(account.igUserId) || 0;
    const isStale = Date.now() - lastRefresh > STATUS_REFRESH_TTL_MS;
    const refreshStatus = async () => {
      try {
        const accessToken = decryptToken(account.igAccessToken!);
        const profile = await getProfile(account.igUserId!, accessToken);
        const instagramUserId = profile.user_id || account.igUserId!;
        if (instagramUserId !== account.igUserId) {
          await CreatorAccount.updateOne({ _id: account._id }, { $set: { igUserId: instagramUserId } });
          account.igUserId = instagramUserId;
        }
        await subscribeInstagramWebhooks(instagramUserId, accessToken);
        statusRefreshTimestamps.set(instagramUserId, Date.now());
      } catch (subscriptionError: any) {
        logger.warn('Instagram webhook subscription refresh failed', subscriptionError?.response?.data || subscriptionError?.message || subscriptionError);
      }
    };

    if (forceRefresh) {
      await refreshStatus();
    } else if (isStale) {
      statusRefreshTimestamps.set(account.igUserId, Date.now());
      void refreshStatus();
    }
  }

  const serializeAccount = (candidate: any) => {
    const data = candidate && candidate.toObject ? candidate.toObject() : { ...candidate };
    delete data.igAccessToken;
    if (data.igUsername) data.webUrl = `https://www.instagram.com/${data.igUsername}/`;
    return data;
  };

  const accountData = account ? serializeAccount(account) : null;
  const serializedAccounts = accounts.map(serializeAccount);
  res.json({
    success: true,
    data: {
      isConnected: Boolean(account?.isConnected),
      account: accountData,
      accounts: serializedAccounts,
    },
  });
});

router.get('/posts', authenticate, requireInstagramAccess, async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const accountId = selectedAccountId(req.query.instagramAccountId);
    const forceRefresh = req.query.refresh === 'true';
    const account = await CreatorAccount.findOne({ userId: req.user!.id, isConnected: true, ...(accountId ? { _id: accountId } : {}) }).select('+igAccessToken');
    if (!account || !account.igAccessToken || !account.igUserId) {
      if (accountId) throw new AppError('Connected Instagram account not found.', 404);
      res.json({ success: true, data: { posts: [] } });
      return;
    }

    const cacheKey = `${req.user!.id}:${account.igUserId}`;
    if (!forceRefresh) {
      const cached = postsCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        res.json({ success: true, data: { posts: cached.posts } });
        return;
      }
    }

    const token = decryptToken(account.igAccessToken);
    let instagramUserId = account.igUserId;
    if (forceRefresh) {
      const profile = await getProfile(account.igUserId, token);
      instagramUserId = profile.user_id || account.igUserId;
      if (instagramUserId !== account.igUserId) {
        await CreatorAccount.updateOne(
          { _id: account._id },
          { $set: { igUserId: instagramUserId } },
        );
        logger.info(`Migrated stored Instagram user ID for @${profile.username}`);
      }
    }

    const posts = await getMedia(instagramUserId, token, 30);
    if (postsCache.size > 500) postsCache.clear();
    postsCache.set(cacheKey, { posts, expiresAt: Date.now() + POSTS_CACHE_TTL_MS });

    res.json({ success: true, data: { posts } });
  } catch (err: any) {
    if (err instanceof AppError) throw err;
    logger.error('Failed to fetch Instagram posts:', err?.message || err);
    throw new AppError('Unable to fetch Instagram posts.', 502);
  }
});

router.delete('/disconnect', authenticate, requireInstagramAccess, async (req: AuthRequest, res: Response): Promise<void> => {
  const accountId = selectedAccountId(req.query.instagramAccountId ?? req.body?.instagramAccountId);
  const account = await CreatorAccount.findOneAndUpdate(
    { userId: req.user!.id, isConnected: true, ...(accountId ? { _id: accountId } : {}) },
    {
      $set: { isConnected: false, scopes: [] },
      $unset: {
        igUserId: '',
        igUsername: '',
        igAccessToken: '',
        igTokenExpiresAt: '',
        name: '',
        profilePic: '',
        followersCount: '',
        reconnectRequired: '',
        reconnectReason: '',
      },
    }
  );
  if (accountId && !account) throw new AppError('Connected Instagram account not found.', 404);
  clearUserPostsCache(req.user!.id);
  res.json({ success: true, message: 'Instagram account disconnected.' });
});

export default router;
