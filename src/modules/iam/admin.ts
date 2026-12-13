import { Router, Response } from 'express';
import Razorpay from 'razorpay';
import { authenticate, AuthRequest } from '../../middleware/auth';
import { User } from '../../models/User';
import { Subscription } from '../../models/Subscription';
import { Payment } from '../../models/Payment';
import { CreatorAccount } from '../../models/CreatorAccount';
import { Automation } from '../../models/AutomationRule';
import { Lead } from '../../models/Lead';
import { DMLog } from '../../models/DMLog';

const getRazorpayClient = (): Razorpay | null => {
  const keyId = process.env.RAZORPAY_KEY_ID?.trim();
  const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim();
  if (!keyId || !keySecret) return null;
  return new Razorpay({ key_id: keyId, key_secret: keySecret });
};

const router = Router();
const ADMIN_EMAIL = 'ashutoshdevgotra@gmail.com';
router.use(authenticate, (req: AuthRequest, res: Response, next) => {
  if (req.user?.role?.toUpperCase() !== 'ADMIN' || req.user.email.toLowerCase() !== ADMIN_EMAIL) {
    res.status(403).json({ success: false, message: 'Admin dashboard access is restricted.' });
    return;
  }
  next();
});

router.get('/metrics', async (_req: AuthRequest, res: Response): Promise<void> => {
  const [totalUsers, totalCreators, activeSubscriptions, totalRevenue, totalDMs, totalLeads] = await Promise.all([
    User.countDocuments(), User.countDocuments({ role: 'CREATOR' }), Subscription.countDocuments({ status: 'active', plan: { $ne: 'free' } }),
    Payment.aggregate([{ $match: { status: 'captured' } }, { $group: { _id: null, total: { $sum: '$amount' } } }]), DMLog.countDocuments({ status: 'sent' }), Lead.countDocuments(),
  ]);
  res.json({ success: true, data: { totalUsers, totalCreators, activeSubscriptions, totalRevenue: totalRevenue[0]?.total || 0, totalDMs, totalLeads } });
});

router.get('/users', async (req: AuthRequest, res: Response): Promise<void> => {
  const page = Math.max(1, parseInt(req.query.page as string) || 1); const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 20)); const search = req.query.search as string | undefined;
  const query: Record<string, unknown> = {}; if (search) { const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); query.$or = [{ name: new RegExp(escaped, 'i') }, { email: new RegExp(escaped, 'i') }]; }
  const [users, total] = await Promise.all([User.find(query).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit), User.countDocuments(query)]);
  res.json({ success: true, data: { users, pagination: { page, limit, total } } });
});

router.patch('/users/:id/suspend', async (req: AuthRequest, res: Response): Promise<void> => { const user = await User.findByIdAndUpdate(req.params.id, { isActive: false }, { new: true }); if (!user) { res.status(404).json({ success: false, message: 'User not found.' }); return; } res.json({ success: true, message: 'User suspended.', data: { user } }); });
router.patch('/users/:id/activate', async (req: AuthRequest, res: Response): Promise<void> => { const user = await User.findByIdAndUpdate(req.params.id, { isActive: true }, { new: true }); if (!user) { res.status(404).json({ success: false, message: 'User not found.' }); return; } res.json({ success: true, message: 'User activated.', data: { user } }); });
router.get('/subscriptions', async (req: AuthRequest, res: Response): Promise<void> => {
  const page = Math.max(1, parseInt(req.query.page as string) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit as string) || 50));
  const paidOnly = req.query.paidOnly !== 'false';
  const statusFilter = typeof req.query.status === 'string' ? req.query.status.trim() : 'active';
  const planFilter = typeof req.query.plan === 'string' ? req.query.plan.trim() : '';
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  const includeRazorpay = req.query.includeRazorpay !== 'false';

  const query: Record<string, unknown> = {};
  if (paidOnly) {
    query.plan = planFilter && planFilter !== 'all' ? planFilter : { $ne: 'free' };
  } else if (planFilter && planFilter !== 'all') {
    query.plan = planFilter;
  }

  if (statusFilter && statusFilter !== 'all') {
    query.status = statusFilter === 'active' ? { $in: ['active', 'trialing'] } : statusFilter;
  }

  if (search) {
    const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const matchedUsers = await User.find({
      $or: [{ name: new RegExp(escaped, 'i') }, { email: new RegExp(escaped, 'i') }],
    }).select('_id').lean();
    query.userId = { $in: matchedUsers.map((u) => u._id) };
  }

  const [subs, total, activePaidCount, totalPaidSubscriptions, revenueAgg] = await Promise.all([
    Subscription.find(query)
      .populate('userId', 'name email role isActive isHouseOfOrange createdAt')
      .sort({ updatedAt: -1, createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    Subscription.countDocuments(query),
    Subscription.countDocuments({ status: { $in: ['active', 'trialing'] }, plan: { $ne: 'free' } }),
    Subscription.countDocuments({ plan: { $ne: 'free' } }),
    Payment.aggregate([
      { $match: { status: 'captured' } },
      { $group: { _id: null, totalPaise: { $sum: '$amount' }, count: { $sum: 1 } } },
    ]),
  ]);

  const userIds = subs
    .map((s: any) => s.userId?._id || s.userId)
    .filter(Boolean);

  const [creatorAccounts, allPayments] = await Promise.all([
    userIds.length
      ? CreatorAccount.find({ userId: { $in: userIds } })
          .select('userId igUserId igUsername followersCount isConnected')
          .sort({ isConnected: -1, updatedAt: -1 })
          .lean()
      : Promise.resolve([]),
    userIds.length
      ? Payment.find({ userId: { $in: userIds } })
          .select('-razorpaySignature')
          .sort({ createdAt: -1 })
          .lean()
      : Promise.resolve([]),
  ]);

  const igByUserId = new Map<string, any>();
  for (const acc of creatorAccounts as any[]) {
    const uid = String(acc.userId);
    if (!igByUserId.has(uid)) igByUserId.set(uid, acc);
  }

  const paymentsByUserId = new Map<string, any[]>();
  for (const pay of allPayments as any[]) {
    const uid = String(pay.userId);
    const list = paymentsByUserId.get(uid) || [];
    list.push(pay);
    paymentsByUserId.set(uid, list);
  }

  const razorpayClient = includeRazorpay ? getRazorpayClient() : null;

  const enriched = await Promise.all(
    (subs as any[]).map(async (sub) => {
      const uid = String(sub.userId?._id || sub.userId || '');
      const userPayments = paymentsByUserId.get(uid) || [];
      const capturedPayments = userPayments.filter((p) => p.status === 'captured');
      const totalPaidPaise = capturedPayments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
      const latestPayment = capturedPayments[0] || userPayments[0] || null;

      let razorpayData: Record<string, unknown> | null = null;
      if (razorpayClient) {
        const paymentId = sub.providerPaymentId || latestPayment?.razorpayPaymentId || latestPayment?.providerPaymentId;
        try {
          if (sub.razorpaySubscriptionId) {
            const rzSub = await (razorpayClient as any).subscriptions.fetch(sub.razorpaySubscriptionId);
            razorpayData = {
              source: 'subscription',
              id: rzSub.id,
              status: rzSub.status,
              planId: rzSub.plan_id,
              customerId: rzSub.customer_id,
              paidCount: rzSub.paid_count,
              remainingCount: rzSub.remaining_count,
              totalCount: rzSub.total_count,
              chargeAt: rzSub.charge_at ? new Date(rzSub.charge_at * 1000).toISOString() : null,
              currentStart: rzSub.current_start ? new Date(rzSub.current_start * 1000).toISOString() : null,
              currentEnd: rzSub.current_end ? new Date(rzSub.current_end * 1000).toISOString() : null,
              endedAt: rzSub.ended_at ? new Date(rzSub.ended_at * 1000).toISOString() : null,
              shortUrl: rzSub.short_url || null,
              paymentMethod: rzSub.payment_method || null,
            };
          } else if (paymentId) {
            const rzPay = await (razorpayClient as any).payments.fetch(paymentId);
            razorpayData = {
              source: 'payment',
              id: rzPay.id,
              status: rzPay.status,
              method: rzPay.method,
              amountPaise: rzPay.amount,
              currency: rzPay.currency,
              email: rzPay.email || null,
              contact: rzPay.contact || null,
              vpa: rzPay.vpa || null,
              bank: rzPay.bank || null,
              wallet: rzPay.wallet || null,
              card: rzPay.card
                ? {
                    last4: rzPay.card.last4,
                    network: rzPay.card.network,
                    type: rzPay.card.type,
                    issuer: rzPay.card.issuer,
                  }
                : null,
              feePaise: rzPay.fee ?? null,
              taxPaise: rzPay.tax ?? null,
              captured: Boolean(rzPay.captured),
              createdAt: rzPay.created_at ? new Date(rzPay.created_at * 1000).toISOString() : null,
            };
          }
        } catch (err: any) {
          razorpayData = {
            error: err?.error?.description || err?.message || 'Unable to fetch Razorpay details',
          };
        }
      }

      return {
        ...sub,
        instagram: igByUserId.get(uid) || null,
        paymentSummary: {
          totalPaidPaise,
          capturedCount: capturedPayments.length,
          totalTransactions: userPayments.length,
          latestPayment: latestPayment
            ? {
                _id: latestPayment._id,
                amount: latestPayment.amount,
                currency: latestPayment.currency,
                status: latestPayment.status,
                method: latestPayment.method,
                razorpayPaymentId: latestPayment.razorpayPaymentId || latestPayment.providerPaymentId,
                razorpayOrderId: latestPayment.razorpayOrderId || latestPayment.providerOrderId,
                invoiceUrl: latestPayment.invoiceUrl,
                createdAt: latestPayment.createdAt,
              }
            : null,
        },
        razorpay: razorpayData,
      };
    })
  );

  res.json({
    success: true,
    data: {
      subscriptions: enriched,
      summary: {
        activePaidCount,
        totalPaidSubscriptions,
        totalCapturedRevenuePaise: revenueAgg[0]?.totalPaise || 0,
        capturedPaymentsCount: revenueAgg[0]?.count || 0,
        razorpayConfigured: Boolean(razorpayClient),
      },
      pagination: { page, limit, total },
    },
  });
});
router.get('/revenue', async (_req: AuthRequest, res: Response): Promise<void> => { const monthly = await Payment.aggregate([{ $match: { status: 'captured' } }, { $group: { _id: { month: { $month: '$createdAt' }, year: { $year: '$createdAt' } }, revenue: { $sum: '$amount' }, count: { $sum: 1 } } }, { $sort: { '_id.year': -1, '_id.month': -1 } }, { $limit: 12 }]); res.json({ success: true, data: { monthly } }); });
router.get('/billing-overview', async (_req: AuthRequest, res: Response): Promise<void> => {
  const [capturedPayments, subscriptions, planBreakdown, recentPayments] = await Promise.all([
    Payment.aggregate([{ $match: { status: 'captured' } }, { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } }]),
    Subscription.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    Subscription.aggregate([{ $group: { _id: '$plan', count: { $sum: 1 } } }]),
    Payment.find({}).select('-razorpaySignature').populate('userId', 'name email role status isActive createdAt').sort({ createdAt: -1 }).limit(100).lean(),
  ]);
  res.json({ success: true, data: { capturedPayments: { totalPaise: capturedPayments[0]?.total || 0, count: capturedPayments[0]?.count || 0 }, subscriptions, planBreakdown, recentPayments } });
});
export default router;
