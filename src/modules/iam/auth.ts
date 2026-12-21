import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';


import { User, IUser } from '../../models/User';
import { PendingSignup } from '../../models/PendingSignup';
import { Subscription } from '../../models/Subscription';
import { hasUnlimitedAccess } from '../../config/access';
import { Brand } from '../../models/Brand';
import { CreatorAccount } from '../../models/CreatorAccount';
import { Automation } from '../../models/AutomationRule';
import { Campaign } from '../../models/Campaign';
import { BrandCampaign } from '../../models/BrandCampaign';
import { Lead } from '../../models/Lead';
import { DMLog } from '../../models/DMLog';
import { DMJob } from '../../models/DMJob';
import { AnalyticsEvent } from '../../models/AnalyticsEvent';
import { Link } from '../../models/Link';
import { Product } from '../../models/Product';
import { Payment } from '../../models/Payment';
import { Transaction } from '../../models/Transaction';
import { generateToken, authenticate, AuthRequest } from '../../middleware/auth';
import { authLimiter, internalBridgeLimiter } from '../../middleware/rateLimiter';
import { getJwtSecret } from '../../config/secrets';
import { OAUTH_NONCE_COOKIE, createOAuthNonce, setOAuthNonceCookie, clearOAuthNonceCookie, oauthNonceMatches } from '../../utils/oauthState';
import { logger } from '../../utils/logger';
import { AppError } from '../../middleware/errorHandler';
import { getFrontendUrl } from '../../config/frontend';
import { connectDB } from '../../config/database';
import { sendOtpEmail } from '../../lib/email';

const router = Router();
const publicEmailDomains = new Set(['gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'icloud.com', 'aol.com']);
const allowedRoles = new Set(['CREATOR', 'BRAND']);
const ADMIN_EMAIL = 'ashutoshdevgotra@gmail.com';
const googleCallbackUrl = () => (process.env.GOOGLE_CALLBACK_URL?.trim() || 'https://api.v1.orangeflow.in/api/auth/google/callback');
const isAdminEmail = (email: string) => email.trim().toLowerCase() === ADMIN_EMAIL;

const normalizeRegistration = (body: Record<string, unknown>) => {
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const requestedRole = typeof body.role === 'string' ? body.role.trim().toUpperCase() : 'CREATOR';
  if (!name || !email || !password) throw new AppError('Name, email, and password are required.', 400);
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new AppError('Please provide a valid email address.', 400);
  if (password.length < 8) throw new AppError('Password must be at least 8 characters.', 400);
  if (/\s/.test(password)) throw new AppError('Password cannot contain spaces.', 400);
  if (!allowedRoles.has(requestedRole)) throw new AppError('Invalid registration role.', 400);
  return { name, email, password, role: requestedRole as 'CREATOR' | 'BRAND' };
};

const safeUser = (user: IUser) => ({ id: user._id, name: user.name, email: user.email, role: user.role, avatar: user.avatar, isHouseOfOrange: user.isHouseOfOrange });
const createOtp = () => String(crypto.randomInt(100000, 1000000));
const hashOtp = (otp: string) => crypto.createHash('sha256').update(otp).digest('hex');
const otpHashMatches = (code: string, storedHash?: string): boolean => {
  if (!storedHash) return false;
  const a = Buffer.from(hashOtp(code));
  const b = Buffer.from(storedHash);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

const createTrialDates = () => {
  const now = new Date();
  const trialEnd = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
  return { now, trialEnd };
};

const createSignupRecords = async (data: { name: string; email: string; password?: string; role: 'CREATOR' | 'BRAND'; googleId?: string; avatar?: string }) => {
  const user = await User.create({ ...data, isVerified: Boolean(data.googleId) });
  const { now, trialEnd } = createTrialDates();
  await Subscription.create({
    userId: user._id,
    plan: 'free',
    status: 'trialing',
    startedAt: now,
    trialEnd,
    currentPeriodStart: now,
    currentPeriodEnd: trialEnd,
  });
  if (data.role === 'BRAND') {
    const domain = data.email.split('@')[1];
    await Brand.create({
      userId: user._id,
      companyName: data.name,
      verificationStatus: domain && !publicEmailDomains.has(domain) ? 'VERIFIED' : 'PENDING',
    });
  }
  return user;
};

router.post('/register', authLimiter, async (req: Request, res: Response): Promise<void> => {
  const data = normalizeRegistration(req.body);
  try {
    const existingUser = await User.findOne({ email: data.email }).select('_id');
    if (existingUser) throw new AppError('Email already registered.', 409);
    const otp = createOtp();
    const pending = await PendingSignup.findOneAndUpdate(
      { email: data.email },
      {
        ...data,
        password: await bcrypt.hash(data.password, 12),
        verificationCodeHash: hashOtp(otp),
        verificationCodeExpiry: new Date(Date.now() + 10 * 60 * 1000),
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      },
      { upsert: true, new: true, runValidators: true, setDefaultsOnInsert: true },
    );
    await sendOtpEmail(pending.email, otp, 'verify');
    res.status(202).json({ success: true, message: 'Verification code sent to your email.', data: { email: pending.email } });
  } catch (error: any) {
    if (error?.code === 11000) throw new AppError('Email already registered.', 409);
    throw error;
  }
});

router.post('/login', authLimiter, async (req: Request, res: Response): Promise<void> => {
  const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (!email || !password) throw new AppError('Email and password are required.', 400);

  const user = await User.findOne({ email }).select('+password');
  if (!user || !user.password) throw new AppError('Invalid credentials.', 401);
  if (!user.isActive) throw new AppError('Account suspended. Contact support.', 403);
  if (!user.isVerified) {
    const otp = createOtp();
    user.verificationCodeHash = hashOtp(otp);
    user.verificationCodeExpiry = new Date(Date.now() + 10 * 60 * 1000);
    await user.save({ validateBeforeSave: false });
    await sendOtpEmail(user.email, otp, 'verify');
    throw new AppError('Please verify your email. A new code has been sent.', 403);
  }

  const passwordMatch = await user.comparePassword(password);
  if (!passwordMatch) throw new AppError('Invalid credentials.', 401);

  if (isAdminEmail(user.email) && user.role !== 'ADMIN') {
    user.role = 'ADMIN';
    await user.save({ validateBeforeSave: false });
  }

  const token = generateToken({ id: user._id.toString(), role: user.role, email: user.email });
  res.json({ success: true, data: { token, user: safeUser(user) } });
});

router.post('/verify-email', authLimiter, async (req: Request, res: Response): Promise<void> => {
  const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const code = typeof req.body.code === 'string' ? req.body.code.trim() : '';
  if (!email || !/^\d{6}$/.test(code)) throw new AppError('Email and a 6-digit code are required.', 400);
  const pending = await PendingSignup.findOne({ email }).select('+password +verificationCodeHash +verificationCodeExpiry');
  if (pending) {
    if (pending.verificationCodeExpiry.getTime() < Date.now() || !otpHashMatches(code, pending.verificationCodeHash)) throw new AppError('Invalid or expired verification code.', 400);
    try {
      const user = await createSignupRecords({ name: pending.name, email: pending.email, password: pending.password, role: pending.role });
      await PendingSignup.deleteOne({ _id: pending._id });
      const token = generateToken({ id: user._id.toString(), role: user.role, email: user.email });
      res.status(201).json({ success: true, message: 'Email verified successfully.', data: { token, user: safeUser(user) } });
      return;
    } catch (error: any) {
      if (error?.code === 11000) throw new AppError('Email already registered.', 409);
      throw error;
    }
  }
  const user = await User.findOne({ email }).select('+verificationCodeHash +verificationCodeExpiry +password');
  if (!user || !user.verificationCodeHash || !user.verificationCodeExpiry || user.verificationCodeExpiry.getTime() < Date.now() || !otpHashMatches(code, user.verificationCodeHash)) throw new AppError('Invalid or expired verification code.', 400);
  user.isVerified = true;
  user.verificationCodeHash = undefined;
  user.verificationCodeExpiry = undefined;
  await user.save({ validateBeforeSave: false });
  const token = generateToken({ id: user._id.toString(), role: user.role, email: user.email });
  res.json({ success: true, message: 'Email verified successfully.', data: { token, user: safeUser(user) } });
});

router.post('/resend-verification', authLimiter, async (req: Request, res: Response): Promise<void> => {
  const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const pending = await PendingSignup.findOne({ email }).select('+verificationCodeHash +verificationCodeExpiry');
  if (pending) {
    const otp = createOtp();
    pending.verificationCodeHash = hashOtp(otp);
    pending.verificationCodeExpiry = new Date(Date.now() + 10 * 60 * 1000);
    pending.expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await pending.save({ validateBeforeSave: false });
    await sendOtpEmail(pending.email, otp, 'verify');
    res.json({ success: true, message: 'A new verification code has been sent.' });
    return;
  }
  const user = await User.findOne({ email });
  if (user && !user.isVerified) {
    const otp = createOtp();
    user.verificationCodeHash = hashOtp(otp);
    user.verificationCodeExpiry = new Date(Date.now() + 10 * 60 * 1000);
    await user.save({ validateBeforeSave: false });
    await sendOtpEmail(user.email, otp, 'verify');
  }
  res.json({ success: true, message: 'If the account needs verification, a new code has been sent.' });
});

router.post('/forgot-password', authLimiter, async (req: Request, res: Response): Promise<void> => {
  const email = typeof req.body.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (!/^\S+@\S+\.\S+$/.test(email)) throw new AppError('Please provide a valid email address.', 400);
  const user = await User.findOne({ email });
  if (!user) { res.json({ success: true, message: 'If that email is registered, a reset code has been sent.' }); return; }
  const otp = createOtp();
  user.resetPasswordToken = hashOtp(otp);
  user.resetPasswordExpiry = new Date(Date.now() + 10 * 60 * 1000);
  await user.save({ validateBeforeSave: false });
  await sendOtpEmail(user.email, otp, 'reset');
  res.json({ success: true, message: 'If that email is registered, a reset code has been sent.' });
});

router.post('/reset-password', authLimiter, async (req: Request, res: Response): Promise<void> => {
  const { token, code, email: rawEmail, password, confirmPassword } = req.body;
  const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
  const resetCode = typeof code === 'string' ? code.trim() : typeof token === 'string' ? token.trim() : '';
  if (!/^\S+@\S+\.\S+$/.test(email) || !/^\d{6}$/.test(resetCode)) throw new AppError('A valid email and 6-digit reset code are required.', 400);
  if (typeof password !== 'string' || password.length < 8) throw new AppError('Password must be at least 8 characters.', 400);
  if (/\s/.test(password)) throw new AppError('Password cannot contain spaces.', 400);
  if (typeof confirmPassword !== 'string' || password !== confirmPassword) throw new AppError('Passwords do not match.', 400);
  const hashed = hashOtp(resetCode);
  const user = await User.findOne({ email, resetPasswordToken: hashed, resetPasswordExpiry: { $gt: Date.now() } }).select('+resetPasswordToken +resetPasswordExpiry +password');
  if (!user) throw new AppError('Invalid or expired reset code.', 400);
  user.password = password; user.resetPasswordToken = undefined; user.resetPasswordExpiry = undefined; await user.save();
  res.json({ success: true, message: 'Password reset successfully.' });
});

router.get('/me', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const user = await User.findById(req.user!.id);
  if (!user) throw new AppError('User not found.', 404);
  const subscription = await Subscription.findOne({ userId: req.user!.id });
  const unlimitedAccess = hasUnlimitedAccess(req.user);
  const subscriptionData = subscription ? {
    plan: unlimitedAccess ? 'enterprise' : subscription.plan,
    status: unlimitedAccess ? 'active' : subscription.currentPeriodEnd && subscription.currentPeriodEnd.getTime() <= Date.now() && ['active', 'trialing'].includes(subscription.status) ? (subscription.cancelAtPeriodEnd ? 'cancelled' : 'expired') : subscription.status,
    currentPeriodEnd: subscription.currentPeriodEnd || null,
    isUnlimited: unlimitedAccess,
  } : unlimitedAccess ? { plan: 'enterprise', status: 'active', currentPeriodEnd: null, isUnlimited: true } : null;
  res.json({ success: true, data: { user: safeUser(user), subscription: subscriptionData } });
});

router.put('/me', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const updates: Record<string, string> = {};
  if (typeof req.body.name === 'string') updates.name = req.body.name.trim();
  if (typeof req.body.avatar === 'string') {
    const avatar = req.body.avatar.trim();
    if (avatar && !/^https?:\/\//i.test(avatar)) throw new AppError('Avatar must be an http(s) URL.', 400);
    updates.avatar = avatar;
  }
  const user = await User.findByIdAndUpdate(req.user!.id, updates, { new: true, runValidators: true });
  if (!user) throw new AppError('User not found.', 404);
  res.json({ success: true, data: { user: safeUser(user) } });
});

// Permanently delete the authenticated user's account and all data owned by it.
// This is intentionally self-service: the user id always comes from the verified token.
router.delete('/me', authenticate, async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user!.id;
  const creatorAccount = await CreatorAccount.findOne({ userId }).select('_id');
  const brand = await Brand.findOne({ userId }).select('_id');
  const creatorAccountId = creatorAccount?._id;
  const brandId = brand?._id;

  // Remove records that contain the user's personal or account-specific data. Keep
  // this list explicit so a newly-added model cannot be deleted accidentally.
  await Promise.all([
    Subscription.deleteMany({ userId }),
    Payment.deleteMany({ userId }),
    Brand.deleteMany({ userId }),
    CreatorAccount.deleteMany({ userId }),
    Campaign.deleteMany({ creatorId: userId }),
    Lead.deleteMany({ creatorId: userId }),
    DMLog.deleteMany({ creatorId: userId }),
    AnalyticsEvent.deleteMany({ creatorId: userId }),
    DMJob.deleteMany({ creatorId: userId }),
    ...(creatorAccountId ? [
      Automation.deleteMany({ creatorId: creatorAccountId }),
      Link.deleteMany({ creatorId: creatorAccountId }),
      Product.deleteMany({ creatorId: creatorAccountId }),
      Transaction.deleteMany({ creatorId: creatorAccountId }),
      // A creator's proposal is their account data; the brand campaign remains.
      BrandCampaign.updateMany(
        { 'proposals.creatorId': creatorAccountId },
        { $pull: { proposals: { creatorId: creatorAccountId } } },
      ),
    ] : []),
    ...(brandId ? [
      BrandCampaign.deleteMany({ brandId }),
      Transaction.deleteMany({ brandId }),
    ] : []),
  ]);

  const deletedUser = await User.deleteOne({ _id: userId });
  if (deletedUser.deletedCount !== 1) throw new AppError('User not found.', 404);

  res.clearCookie('token');
  res.status(204).send();
});

router.post('/logout', (_req: Request, res: Response): void => { res.clearCookie('token'); res.json({ success: true, message: 'Logged out successfully.' }); });

router.get('/google', (req: Request, res: Response): void => {
  // Preserve a safe internal destination and selected plan through OAuth.
  const plan = typeof req.query.plan === 'string' ? req.query.plan : '';
  const requestedRedirect = typeof req.query.redirect === 'string' ? req.query.redirect : '';
  const safeRedirect = requestedRedirect.startsWith('/') && !requestedRedirect.startsWith('//') ? requestedRedirect : '';
  const nonce = createOAuthNonce();
  setOAuthNonceCookie(res, OAUTH_NONCE_COOKIE.google, nonce);
  const state = jwt.sign(
    { purpose: 'google_oauth', nonce, plan: plan || undefined, redirect: safeRedirect || undefined },
    getJwtSecret(),
    { expiresIn: '10m' },
  );
  const params = new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID as string, redirect_uri: googleCallbackUrl(), response_type: 'code', scope: 'profile email', access_type: 'offline', prompt: 'select_account', state });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params}`);
});

router.get('/google/callback', async (req: Request, res: Response): Promise<void> => {
  const { code, state: oauthState } = req.query as { code: string; state?: string };
  if (!code) throw new AppError('No authorization code received.', 400);

  // Verify state and its browser binding before exchanging the code or
  // creating/linking any account (audit H4).
  let stateData: { purpose?: string; nonce?: string; plan?: string; redirect?: string };
  try {
    stateData = jwt.verify(oauthState || '', getJwtSecret()) as typeof stateData;
    if (stateData.purpose !== 'google_oauth') throw new Error('Invalid OAuth state');
  } catch {
    throw new AppError('Invalid or expired OAuth state.', 401);
  }
  if (!oauthNonceMatches(req, OAUTH_NONCE_COOKIE.google, stateData.nonce)) {
    throw new AppError('OAuth state does not match this browser.', 401);
  }
  clearOAuthNonceCookie(res, OAUTH_NONCE_COOKIE.google);

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ code, client_id: process.env.GOOGLE_CLIENT_ID!, client_secret: process.env.GOOGLE_CLIENT_SECRET!, redirect_uri: googleCallbackUrl(), grant_type: 'authorization_code' }) });
  if (!tokenRes.ok) {
    const googleError = await tokenRes.text();
    console.error('Google OAuth token exchange failed', { status: tokenRes.status, response: googleError, redirectUri: googleCallbackUrl() });
    throw new AppError('Google authentication failed.', 401);
  }
  const tokenData = await tokenRes.json() as { access_token: string };
  const profileRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', { headers: { Authorization: `Bearer ${tokenData.access_token}` } });
  if (!profileRes.ok) throw new AppError('Unable to load Google profile.', 401);
  const profile = await profileRes.json() as { id: string; email: string; email_verified?: boolean; name: string; picture: string };
  if (!profile.email) throw new AppError('Google profile has no email address.', 401);
  await connectDB();
  const profileEmail = profile.email.toLowerCase();
  const userByGoogleId = await User.findOne({ googleId: profile.id });
  const userByEmail = userByGoogleId?.email === profileEmail ? userByGoogleId : await User.findOne({ email: profileEmail });
  if (userByGoogleId && userByEmail && String(userByGoogleId._id) !== String(userByEmail._id)) {
    throw new AppError('This Google account is linked to a different user.', 409);
  }
  // Never link/create by email unless Google says the email is verified.
  if (!userByGoogleId && profile.email_verified !== true) {
    throw new AppError('Your Google email address is not verified.', 401);
  }
  const existingUser = userByGoogleId || userByEmail;
  const user = existingUser || await createSignupRecords({ name: profile.name, email: profileEmail, googleId: profile.id, avatar: profile.picture, role: 'CREATOR' });
  if (existingUser && (!existingUser.googleId || !existingUser.isVerified)) {
    existingUser.googleId = existingUser.googleId || profile.id;
    existingUser.isVerified = true;
    if (!existingUser.avatar) existingUser.avatar = profile.picture;
    await existingUser.save({ validateBeforeSave: false });
  }
  if (isAdminEmail(user.email) && user.role !== 'ADMIN') {
    user.role = 'ADMIN';
    await user.save({ validateBeforeSave: false });
  }
  const token = generateToken({ id: user._id.toString(), role: user.role, email: user.email });
  const clientUrl = getFrontendUrl();

  const requestedRedirect = stateData.redirect && stateData.redirect.startsWith('/') && !stateData.redirect.startsWith('//')
    ? stateData.redirect
    : '';

  const destination = requestedRedirect || (user.role === 'BRAND' ? '/brand/dashboard' : user.role === 'ADMIN' ? '/admin' : '/creator');
  // Put the access token in the URL fragment. Fragments are not sent in HTTP
  // requests or referrer headers, unlike query-string tokens.
  const fragment = new URLSearchParams({
    token,
    ...(requestedRedirect ? {} : (stateData.plan ? { plan: stateData.plan } : {})),
  }).toString();
  res.redirect(`${clientUrl}${destination}#${fragment}`);
});

// Legacy Instagram login used a static OAuth state and never created a
// session; retired in favour of the authenticated /api/instagram/login flow
// (audit H4).
router.get('/instagram', (_req: Request, res: Response): void => {
  res.status(410).json({ success: false, message: 'This Instagram login flow has been retired. Connect Instagram from your dashboard.' });
});

router.get('/instagram/callback', (_req: Request, res: Response): void => {
  res.status(410).json({ success: false, message: 'This Instagram login flow has been retired. Connect Instagram from your dashboard.' });
});

/**
 * Server-to-server SSO bridge for Orange Creator (mobile-authenticated creators).
 * Exchanges a trusted Orange Creator user identity for an Orange Flow JWT.
 */
router.post('/internal-bridge', internalBridgeLimiter, async (req: Request, res: Response): Promise<void> => {
  const configuredSecret =
    process.env.ORANGEFLOW_INTERNAL_SECRET?.trim() ||
    process.env.INTERNAL_SERVICE_SECRET?.trim() ||
    '';
  if (!configuredSecret || (process.env.NODE_ENV === 'production' && configuredSecret.length < 32)) {
    throw new AppError('Internal bridge secret is not configured on Orange Flow.', 503);
  }
  const allowedIps = (process.env.INTERNAL_BRIDGE_ALLOWED_IPS || '').split(',').map((ip) => ip.trim()).filter(Boolean);
  if (allowedIps.length && !allowedIps.includes(req.ip || '')) {
    throw new AppError('Internal bridge is not available from this address.', 403);
  }

  const providedSecret = typeof req.headers['x-service-secret'] === 'string'
    ? req.headers['x-service-secret'].trim()
    : '';
  const providedBuf = Buffer.from(providedSecret);
  const configuredBuf = Buffer.from(configuredSecret);
  if (providedBuf.length !== configuredBuf.length || !crypto.timingSafeEqual(providedBuf, configuredBuf)) {
    throw new AppError('Invalid internal service secret.', 401);
  }

  const rawEmail = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const rawPhone = typeof req.body?.phone === 'string' ? req.body.phone.replace(/\D/g, '') : '';
  const rawExternalId = typeof req.body?.externalUserId === 'string' ? req.body.externalUserId.trim() : '';
  const rawName = typeof req.body?.name === 'string' ? req.body.name.trim() : '';

  if (!rawEmail && !rawPhone && !rawExternalId) {
    throw new AppError('At least one of phone, email, or externalUserId is required.', 400);
  }

  const resolvedEmail =
    rawEmail ||
    (rawPhone
      ? `creator+${rawPhone}@orangecreator.internal`
      : `creator+${rawExternalId.replace(/[^a-zA-Z0-9._-]/g, '')}@orangecreator.internal`);
  const resolvedName = rawName || (rawPhone ? `Creator ${rawPhone.slice(-4)}` : 'Orange Creator');

  let user = await User.findOne({ email: resolvedEmail });
  if (!user) {
    user = await User.create({
      email: resolvedEmail,
      name: resolvedName,
      role: 'CREATOR',
      isVerified: true,
      isActive: true,
    });
    const { now, trialEnd } = createTrialDates();
    await Subscription.create({
      userId: user._id,
      plan: 'free',
      status: 'trialing',
      startedAt: now,
      trialEnd,
      currentPeriodStart: now,
      currentPeriodEnd: trialEnd,
    });
  } else {
    const existingSub = await Subscription.findOne({ userId: user._id });
    if (!existingSub) {
      const { now, trialEnd } = createTrialDates();
      await Subscription.create({
        userId: user._id,
        plan: 'free',
        status: 'trialing',
        startedAt: now,
        trialEnd,
        currentPeriodStart: now,
        currentPeriodEnd: trialEnd,
      });
    }
  }

  // The bridge is for mobile-authenticated creators only (audit H3): never
  // mint tokens for privileged or brand accounts through it.
  if (user.role?.toUpperCase() !== 'CREATOR' || isAdminEmail(user.email)) {
    logger.warn('Internal bridge refused token for non-creator account', { userId: user._id.toString(), role: user.role });
    throw new AppError('Internal bridge can only sign in creator accounts.', 403);
  }
  if (!user.isActive) throw new AppError('Account suspended. Contact support.', 403);

  const token = generateToken({
    id: user._id.toString(),
    role: user.role,
    email: user.email,
  });
  logger.info('Internal bridge issued token', { userId: user._id.toString() });

  res.json({
    success: true,
    data: {
      token,
      user: safeUser(user),
    },
  });
});

export default router;
