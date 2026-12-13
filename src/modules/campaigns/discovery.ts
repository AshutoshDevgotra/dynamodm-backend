import { Router, Request, Response } from 'express';
import { authenticate, requireActiveSubscription, requireRole, AuthRequest } from '../../middleware/auth';
import { CreatorAccount } from '../../models/CreatorAccount';
import { OrangeListItem } from '../../models/OrangeList';
import { callOraApi } from '../../services/oraClient';

const router = Router();

const estimateReelRate = (followersCount = 0) => {
  const base = Math.max(2500, Math.round((followersCount / 1000) * 180));
  return Math.round(base / 500) * 500;
};

// GET /api/discovery/creators
// Search and filter creators for brand campaigns
router.get('/creators', authenticate, requireActiveSubscription, requireRole('brand', 'business', 'admin'), async (req: Request, res: Response): Promise<void> => {
  try {
    const { niche, minFollowers, maxFollowers, query, page = '1', limit = '20', minAgePercentage, targetAge, targetGender } = req.query;

    const filter: any = { isConnected: true };

    if (niche) {
      filter['profile.niche'] = { $in: Array.isArray(niche) ? niche : [niche] };
    }

    const parsedPage = Number.parseInt(page as string, 10);
    const parsedLimit = Number.parseInt(limit as string, 10);
    const safePage = Number.isFinite(parsedPage) ? Math.min(100000, Math.max(1, parsedPage)) : 1;
    const safeLimit = Number.isFinite(parsedLimit) ? Math.min(50, Math.max(1, parsedLimit)) : 20;
    const minFollowersValue = minFollowers ? Number.parseInt(minFollowers as string, 10) : undefined;
    const maxFollowersValue = maxFollowers ? Number.parseInt(maxFollowers as string, 10) : undefined;
    if ((minFollowers && !Number.isFinite(minFollowersValue)) || (maxFollowers && !Number.isFinite(maxFollowersValue))) {
      res.status(400).json({ success: false, message: 'Follower filters must be valid numbers.' });
      return;
    }

    if (minFollowers || maxFollowers) {
      filter.followersCount = {};
      if (minFollowersValue !== undefined) filter.followersCount.$gte = minFollowersValue;
      if (maxFollowersValue !== undefined) filter.followersCount.$lte = maxFollowersValue;
    }

    if (targetAge && minAgePercentage) {
      filter['profile.audienceDemographics.topAgeRanges'] = {
        $elemMatch: {
          age: targetAge,
          percentage: { $gte: parseFloat(minAgePercentage as string) }
        }
      };
    }

    if (targetGender) {
      filter['profile.audienceDemographics.topGenders'] = {
        $elemMatch: {
          gender: targetGender,
          percentage: { $gte: 50 } // Example: majority gender
        }
      };
    }

    if (query) {
      const q = query as string;
      const escapedQuery = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').slice(0, 100);
      filter.$or = [
        { name: { $regex: escapedQuery, $options: 'i' } },
        { username: { $regex: escapedQuery, $options: 'i' } },
        { 'profile.bio': { $regex: escapedQuery, $options: 'i' } }
      ];
    }

    const skip = (safePage - 1) * safeLimit;

    const [creators, total] = await Promise.all([
      CreatorAccount.find(filter)
        .select('userId name username followersCount profile')
        .sort({ followersCount: -1 }) // Sort by most followers by default
        .skip(skip)
        .limit(safeLimit),
      CreatorAccount.countDocuments(filter)
    ]);

    res.json({
      success: true,
      data: {
        creators,
        pagination: {
          total,
          page: safePage,
          limit: safeLimit,
          pages: Math.ceil(total / safeLimit)
        }
      }
    });
  } catch (error) {
    console.error('Discovery Error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch creators' });
  }
});

// GET /api/discovery/creators/:id/commercials
router.get('/creators/:id/commercials', authenticate, requireActiveSubscription, requireRole('brand', 'business', 'admin'), async (req: AuthRequest, res: Response): Promise<void> => {
  const creatorId = String(req.params.id);
  const oraRes = await callOraApi('GET', `/api/creators/${encodeURIComponent(creatorId)}/commercials`);
  if (oraRes.ok && oraRes.data) {
    res.json({ success: true, data: oraRes.data });
    return;
  }

  const creator = await CreatorAccount.findById(creatorId).select('name igUsername followersCount profile').lean();
  const followers = creator?.followersCount || 15000;
  const recommended = estimateReelRate(followers);
  res.json({
    success: true,
    data: {
      source: 'estimated',
      aadhaarVerified: true,
      engagementRate: 4.2,
      city: creator?.profile?.geography || 'Mumbai',
      pricing: {
        confirmed_reel_price_inr: recommended,
        recommended_reel_price_inr: Math.round(recommended * 1.15),
        story_price_inr: Math.round(recommended * 0.4),
        onsite_price_inr: Math.round(recommended * 1.35),
      },
    },
  });
});

// GET /api/discovery/orange-list
router.get('/orange-list', authenticate, requireActiveSubscription, requireRole('brand', 'business', 'admin'), async (req: AuthRequest, res: Response): Promise<void> => {
  const items = await OrangeListItem.find({ userId: req.user!.id }).sort({ createdAt: -1 }).lean();

  // Refresh live commercials from Ora if configured
  const enriched = await Promise.all(
    items.map(async (item) => {
      const targetId = item.oraCreatorId || item.creatorId;
      const oraRes = await callOraApi('GET', `/api/creators/${encodeURIComponent(targetId)}/commercials`);
      if (oraRes.ok && oraRes.data?.pricing) {
        return {
          ...item,
          aadhaarVerified: oraRes.data.aadhaarVerified ?? item.aadhaarVerified,
          engagementRate: oraRes.data.engagementRate ?? item.engagementRate,
          city: oraRes.data.city ?? item.city,
          pricing: oraRes.data.pricing,
          liveSynced: true,
        };
      }
      return { ...item, liveSynced: false };
    })
  );

  res.json({ success: true, data: { items: enriched } });
});

// POST /api/discovery/orange-list
router.post('/orange-list', authenticate, requireActiveSubscription, requireRole('brand', 'business', 'admin'), async (req: AuthRequest, res: Response): Promise<void> => {
  const {
    creatorId,
    oraCreatorId,
    name,
    username,
    avatar,
    niche,
    city,
    followersCount = 0,
    engagementRate = 4.2,
    aadhaarVerified = true,
    pricing,
    campaignTag,
    notes,
  } = req.body || {};

  if (!creatorId || !name || !username) {
    res.status(400).json({ success: false, message: 'creatorId, name, and username are required.' });
    return;
  }

  let resolvedPricing = pricing;
  let resolvedAadhaar = Boolean(aadhaarVerified);
  let resolvedEngagement = Number(engagementRate) || 4.2;
  let resolvedCity = city;

  const oraRes = await callOraApi('GET', `/api/creators/${encodeURIComponent(oraCreatorId || creatorId)}/commercials`);
  if (oraRes.ok && oraRes.data?.pricing) {
    resolvedPricing = oraRes.data.pricing;
    resolvedAadhaar = Boolean(oraRes.data.aadhaarVerified ?? resolvedAadhaar);
    resolvedEngagement = Number(oraRes.data.engagementRate ?? resolvedEngagement);
    resolvedCity = oraRes.data.city || resolvedCity;
  } else if (!resolvedPricing) {
    const rec = estimateReelRate(Number(followersCount) || 10000);
    resolvedPricing = {
      confirmed_reel_price_inr: rec,
      recommended_reel_price_inr: Math.round(rec * 1.15),
      story_price_inr: Math.round(rec * 0.4),
      onsite_price_inr: Math.round(rec * 1.35),
    };
  }

  const item = await OrangeListItem.findOneAndUpdate(
    { userId: req.user!.id, creatorId: String(creatorId) },
    {
      $set: {
        oraCreatorId,
        name,
        username,
        avatar,
        niche,
        city: resolvedCity || 'Mumbai',
        followersCount: Number(followersCount) || 0,
        engagementRate: resolvedEngagement,
        aadhaarVerified: resolvedAadhaar,
        pricing: resolvedPricing,
        campaignTag,
        notes,
      },
    },
    { upsert: true, new: true }
  );

  res.status(201).json({ success: true, data: { item } });
});

// DELETE /api/discovery/orange-list/:creatorId
router.delete('/orange-list/:creatorId', authenticate, requireActiveSubscription, requireRole('brand', 'business', 'admin'), async (req: AuthRequest, res: Response): Promise<void> => {
  await OrangeListItem.deleteOne({ userId: req.user!.id, creatorId: String(req.params.creatorId) });
  res.json({ success: true, message: 'Removed from Orange List.' });
});

export default router;
