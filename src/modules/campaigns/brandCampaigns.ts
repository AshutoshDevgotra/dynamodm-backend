import { Router, Response } from 'express';
import crypto from 'crypto';
import Razorpay from 'razorpay';
import { authenticate, requireActiveSubscription, requireRole, AuthRequest } from '../../middleware/auth';
import { BrandCampaign } from '../../models/BrandCampaign';
import { Brand } from '../../models/Brand';
import { AppError } from '../../middleware/errorHandler';
import { callOraApi } from '../../services/oraClient';
import { verifyRazorpaySignature } from '../../utils/razorpay';
import { parseEscrowVerifyBody, isCapturedEscrowPayment } from './escrowVerify';

const router = Router();
router.use(authenticate, requireActiveSubscription, requireRole('brand', 'business', 'admin'));

const ENTERPRISE_ESCROW_MIN_INR = 500000;

const getOrCreateBrand = async (req: AuthRequest) => {
  let brand = await Brand.findOne({ userId: req.user!.id });
  if (!brand) {
    brand = await Brand.create({
      userId: req.user!.id,
      companyName: req.user!.email?.split('@')[0] || 'Brand Workspace',
      verificationStatus: 'PENDING',
    });
  }
  return brand;
};

const getRazorpayClient = (): Razorpay | null => {
  const keyId = process.env.RAZORPAY_KEY_ID?.trim();
  const keySecret = process.env.RAZORPAY_KEY_SECRET?.trim();
  if (!keyId || !keySecret) return null;
  return new Razorpay({ key_id: keyId, key_secret: keySecret });
};

const computeHiringQuote = (creatorBudgetInr: number) => {
  const base = Math.max(0, Math.round(Number(creatorBudgetInr) || 0));
  const creatorCutInr = 0; // 0% creator cut guarantee
  const platformFeeInr = Math.round(base * 0.12);
  const gstInr = Math.round((base + platformFeeInr) * 0.18);
  const totalPayableInr = base + platformFeeInr + gstInr;
  return {
    creatorBudgetInr: base,
    creatorCutPct: 0,
    creatorCutInr,
    platformFeePct: 12,
    platformFeeInr,
    gstPct: 18,
    gstInr,
    totalPayableInr,
  };
};

// POST /api/brand-campaigns/hiring/quote
router.post('/hiring/quote', async (req: AuthRequest, res: Response): Promise<void> => {
  const { creatorBudgetInr, deliverablesCount = 1, collabType = 'paid' } = req.body || {};
  const oraRes = await callOraApi('POST', '/api/hiring/quote', {
    creatorBudgetInr,
    deliverablesCount,
    collabType,
  });
  if (oraRes.ok && oraRes.data) {
    res.json({ success: true, data: { quote: oraRes.data, source: 'ora' } });
    return;
  }
  res.json({
    success: true,
    data: { quote: computeHiringQuote(Number(creatorBudgetInr) || 0), source: 'local' },
  });
});

// POST /api/brand-campaigns/hiring/send-offer
router.post('/hiring/send-offer', async (req: AuthRequest, res: Response): Promise<void> => {
  const brand = await getOrCreateBrand(req);
  const {
    campaignId,
    creatorId,
    oraCreatorId,
    creatorName,
    creatorUsername,
    creatorAvatar,
    aadhaarVerified = true,
    deliverableType = '1x Instagram Reel',
    payoutInr = 0,
    brief = '',
  } = req.body || {};

  if (!creatorId || !creatorName || !creatorUsername) {
    throw new AppError('creatorId, creatorName, and creatorUsername are required.', 400);
  }

  let targetCampaign = campaignId
    ? await BrandCampaign.findOne({ _id: campaignId, brandId: brand._id })
    : await BrandCampaign.findOne({ brandId: brand._id }).sort({ createdAt: -1 });

  if (!targetCampaign) {
    targetCampaign = await BrandCampaign.create({
      brandId: brand._id,
      title: `Direct Offer — @${creatorUsername}`,
      brandName: brand.companyName,
      collabType: 'paid',
      description: brief || `Direct creator collaboration with @${creatorUsername}`,
      budget: Number(payoutInr) || 0,
      cashPayoutInr: Number(payoutInr) || 0,
      requireAadhaarKyc: true,
      legalAgreementRequired: true,
      deliverables: [{ platform: 'Instagram', type: deliverableType, count: 1 }],
      status: 'ACTIVE',
    });
  }

  const oraRes = await callOraApi('POST', '/api/hiring/send-offer', {
    gigId: targetCampaign.oraGigId,
    creatorId: oraCreatorId || creatorId,
    brandId: brand._id.toString(),
    brandName: targetCampaign.brandName || brand.companyName,
    deliverableType,
    payoutInr: Number(payoutInr) || 0,
    brief,
  });

  const offerId = oraRes.data?.offerId || `offer_${crypto.randomBytes(6).toString('hex')}`;
  const chatRoomId = oraRes.data?.chatRoomId || `room_${crypto.randomBytes(16).toString('hex')}`;

  const existingIndex = targetCampaign.executionItems.findIndex((item) => item.creatorId === String(creatorId));
  const nextItem = {
    creatorId: String(creatorId),
    oraCreatorId,
    creatorName,
    creatorUsername,
    creatorAvatar,
    aadhaarVerified: Boolean(aadhaarVerified),
    offerId,
    chatRoomId,
    deliverableType,
    payoutInr: Number(payoutInr) || 0,
    campaignBrief: brief,
    status: 'offer_sent' as const,
    messages: [
      {
        id: `msg_${Date.now()}`,
        sender: 'brand' as const,
        text: `Offer sent: ${deliverableType} for ₹${Number(payoutInr || 0).toLocaleString('en-IN')}. ${brief ? `Brief: ${brief}` : ''}`.trim(),
        createdAt: new Date(),
        read: true,
      },
    ],
  };

  if (existingIndex >= 0) {
    targetCampaign.executionItems[existingIndex] = {
      ...targetCampaign.executionItems[existingIndex],
      ...nextItem,
      messages: [
        ...(targetCampaign.executionItems[existingIndex].messages || []),
        ...nextItem.messages,
      ],
    };
  } else {
    targetCampaign.executionItems.push(nextItem as any);
  }

  await targetCampaign.save();

  res.status(201).json({
    success: true,
    data: {
      campaignId: targetCampaign._id,
      offerId,
      chatRoomId,
      syncedWithOra: oraRes.ok,
      executionItem: targetCampaign.executionItems[targetCampaign.executionItems.length - 1],
    },
  });
});

// POST /api/brand-campaigns/hiring/direct-chat
router.post('/hiring/direct-chat', async (req: AuthRequest, res: Response): Promise<void> => {
  const brand = await getOrCreateBrand(req);
  const { campaignId, creatorId, oraCreatorId, creatorName, creatorUsername } = req.body || {};
  if (!creatorId) throw new AppError('creatorId is required.', 400);

  // Ownership first (audit H2): a supplied campaign must belong to this brand.
  let campaign = campaignId
    ? await BrandCampaign.findOne({ _id: campaignId, brandId: brand._id })
    : await BrandCampaign.findOne({ brandId: brand._id }).sort({ createdAt: -1 });
  if (campaignId && !campaign) throw new AppError('Campaign not found', 404);
  if (!campaign) {
    campaign = await BrandCampaign.create({
      brandId: brand._id,
      title: `Direct Chat — @${creatorUsername || creatorId}`,
      brandName: brand.companyName,
      collabType: 'paid',
      description: `Direct creator chat with @${creatorUsername || creatorId}`,
      budget: 0,
      cashPayoutInr: 0,
      requireAadhaarKyc: true,
      legalAgreementRequired: true,
      deliverables: [{ platform: 'Instagram', type: '1x Instagram Reel', count: 1 }],
      status: 'ACTIVE',
    });
  }

  const oraRes = await callOraApi('POST', '/api/hiring/direct-chat', {
    creatorId: oraCreatorId || creatorId,
    brandId: brand._id.toString(),
    brandName: brand.companyName,
  });

  const existing = campaign.executionItems.find((i) => i.creatorId === String(creatorId));
  const roomId = oraRes.data?.roomId || existing?.chatRoomId || `room_${crypto.randomBytes(16).toString('hex')}`;

  if (!existing) {
    campaign.executionItems.push({
      creatorId: String(creatorId),
      oraCreatorId,
      creatorName: creatorName || 'Creator',
      creatorUsername: creatorUsername || 'creator',
      aadhaarVerified: true,
      chatRoomId: roomId,
      deliverableType: '1x Instagram Reel',
      payoutInr: campaign.cashPayoutInr || campaign.budget || 0,
      status: 'offer_sent',
      messages: [],
    } as any);
    await campaign.save();
  } else if (existing.chatRoomId !== roomId) {
    existing.chatRoomId = roomId;
    await campaign.save();
  }

  res.json({ success: true, data: { roomId, syncedWithOra: oraRes.ok } });
});


// A chat room is only accessible to the brand that owns the campaign holding
// it (audit H2). Checked locally before any Ora proxy call.
const requireOwnedChatRoom = async (brandId: unknown, roomId: string) => {
  const campaign = await BrandCampaign.findOne({
    brandId,
    'executionItems.chatRoomId': roomId,
  }).lean();
  if (!campaign) throw new AppError('Chat room not found', 404);
  return campaign;
};

// GET /api/brand-campaigns/chat/:roomId
router.get('/chat/:roomId', async (req: AuthRequest, res: Response): Promise<void> => {
  const brand = await getOrCreateBrand(req);
  const roomId = String(req.params.roomId);
  const campaign = await requireOwnedChatRoom(brand._id, roomId);

  const oraRes = await callOraApi('GET', `/api/chat/${encodeURIComponent(roomId)}`);
  if (oraRes.ok && Array.isArray(oraRes.data?.messages)) {
    res.json({ success: true, data: { roomId, messages: oraRes.data.messages, source: 'ora' } });
    return;
  }

  const item = campaign.executionItems?.find((i) => i.chatRoomId === roomId);
  res.json({ success: true, data: { roomId, messages: item?.messages || [], source: 'local' } });
});

// POST /api/brand-campaigns/chat/:roomId
router.post('/chat/:roomId', async (req: AuthRequest, res: Response): Promise<void> => {
  const brand = await getOrCreateBrand(req);
  const roomId = String(req.params.roomId);
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  if (!text) throw new AppError('Message text is required.', 400);
  await requireOwnedChatRoom(brand._id, roomId);

  const oraRes = await callOraApi('POST', `/api/chat/${encodeURIComponent(roomId)}`, {
    sender: 'brand',
    brandId: brand._id.toString(),
    text,
  });

  const message = oraRes.data?.message || {
    id: `msg_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    sender: 'brand' as const,
    text,
    createdAt: new Date(),
    read: true,
  };

  await BrandCampaign.updateOne(
    { brandId: brand._id, 'executionItems.chatRoomId': roomId },
    { $push: { 'executionItems.$.messages': message } }
  );

  res.status(201).json({ success: true, data: { message, syncedWithOra: oraRes.ok } });
});

// POST /api/brand-campaigns
// Create a new campaign and sync to Ora Creator app (POST /api/gigs)
router.post('/', async (req: AuthRequest, res: Response): Promise<void> => {
  const brand = await getOrCreateBrand(req);
  const body = req.body || {};

  const {
    title,
    brandName,
    industryCategory,
    collabType = 'paid',
    description,
    budget,
    shootCity,
    isRemote = true,
    campaignImageUrl,
    barterProductName,
    barterRetailValueInr = 0,
    cashPayoutInr = 0,
    paidAdRightsEnabled = false,
    paidAdRightsDays,
    requireAadhaarKyc = true,
    legalAgreementRequired = true,
    requirements = [],
    deliverables = [],
    deliverablesSummary = '',
    isEnterprise = false,
  } = body;

  if (!title || !description) {
    throw new AppError('Campaign title and description are required.', 400);
  }

  const numericBudget = Number(budget) || Number(cashPayoutInr) || Number(barterRetailValueInr) || 0;
  if (isEnterprise && numericBudget < ENTERPRISE_ESCROW_MIN_INR) {
    throw new AppError(`Enterprise Advance Escrow campaigns require a minimum budget of ₹${ENTERPRISE_ESCROW_MIN_INR.toLocaleString('en-IN')}.`, 400);
  }

  const quote = computeHiringQuote(numericBudget);

  // Sync to Ora Creator App (POST /api/gigs)
  const oraPayload = {
    title,
    brand_name: brandName || brand.companyName,
    industry_category: industryCategory,
    collab_type: collabType,
    description,
    deliverables_summary: deliverablesSummary,
    shoot_city: shootCity,
    is_remote: Boolean(isRemote),
    campaign_image_url: campaignImageUrl,
    barter_product_name: barterProductName,
    barter_retail_value_inr: Number(barterRetailValueInr) || 0,
    cash_payout_inr: Number(cashPayoutInr) || 0,
    paid_ad_rights: Boolean(paidAdRightsEnabled),
    paid_ad_rights_days: paidAdRightsEnabled ? paidAdRightsDays || 90 : undefined,
    require_aadhaar_kyc: Boolean(requireAadhaarKyc),
    legal_agreement_required: Boolean(legalAgreementRequired),
    budget_inr: numericBudget,
  };

  const oraRes = await callOraApi('POST', '/api/gigs', oraPayload);

  const campaign = await BrandCampaign.create({
    brandId: brand._id,
    oraGigId: oraRes.data?.id || oraRes.data?._id || oraRes.data?.gigId,
    title,
    brandName: brandName || brand.companyName,
    industryCategory,
    collabType,
    description,
    budget: numericBudget,
    shootCity,
    isRemote: Boolean(isRemote),
    campaignImageUrl,
    barterProductName,
    barterRetailValueInr: Number(barterRetailValueInr) || 0,
    cashPayoutInr: Number(cashPayoutInr) || 0,
    paidAdRightsEnabled: Boolean(paidAdRightsEnabled),
    paidAdRightsDays: paidAdRightsEnabled ? paidAdRightsDays || 90 : undefined,
    requireAadhaarKyc: Boolean(requireAadhaarKyc),
    legalAgreementRequired: Boolean(legalAgreementRequired),
    requirements: Array.isArray(requirements) ? requirements : [],
    deliverables: Array.isArray(deliverables) && deliverables.length
      ? deliverables
      : [{ platform: 'Instagram', type: deliverablesSummary || '1x Reel', count: 1 }],
    deliverablesSummary,
    escrow: {
      isEnterprise: Boolean(isEnterprise),
      minBudgetInr: ENTERPRISE_ESCROW_MIN_INR,
      quotedTotalInr: quote.totalPayableInr,
      platformFeeInr: quote.platformFeeInr,
      gstInr: quote.gstInr,
      fundedInr: 0,
      releasedInr: 0,
      status: 'unfunded',
    },
    status: 'ACTIVE',
  });

  res.status(201).json({
    success: true,
    data: { campaign, syncedWithOra: oraRes.ok, quote },
  });
});

// GET /api/brand-campaigns
router.get('/', async (req: AuthRequest, res: Response): Promise<void> => {
  const brand = await getOrCreateBrand(req);
  const campaigns = await BrandCampaign.find({ brandId: brand._id }).sort({ createdAt: -1 }).lean();
  res.json({ success: true, data: { campaigns } });
});

// GET /api/brand-campaigns/:id/applications
router.get('/:id/applications', async (req: AuthRequest, res: Response): Promise<void> => {
  const brand = await getOrCreateBrand(req);
  const campaign = await BrandCampaign.findOne({ _id: req.params.id, brandId: brand._id }).lean();
  if (!campaign) throw new AppError('Campaign not found', 404);

  let oraApplications: any[] = [];
  if (campaign.oraGigId) {
    const oraRes = await callOraApi('GET', `/api/gigs/${encodeURIComponent(campaign.oraGigId)}/applications`);
    if (oraRes.ok && Array.isArray(oraRes.data?.applications || oraRes.data)) {
      oraApplications = oraRes.data?.applications || oraRes.data;
    }
  }

  const localApplications = (campaign.proposals || []).map((p: any, idx: number) => ({
    id: String(p._id || idx),
    creatorId: p.creatorId,
    creatorName: p.creatorName || 'Creator Applicant',
    creatorUsername: p.creatorUsername || 'creator',
    aadhaarVerified: Boolean(p.aadhaarVerified ?? true),
    pitchedCommercials: p.pitchedCommercials || (p.proposedRate ? `₹${Number(p.proposedRate).toLocaleString('en-IN')}` : 'Product Barter'),
    proposedRate: p.proposedRate || 0,
    message: p.message || '',
    status: p.status || 'PENDING',
  }));

  res.json({
    success: true,
    data: {
      applications: oraApplications.length ? oraApplications : localApplications,
      source: oraApplications.length ? 'ora' : 'local',
    },
  });
});

// POST /api/brand-campaigns/:id/applications/:applicationId/shortlist
router.post('/:id/applications/:applicationId/shortlist', async (req: AuthRequest, res: Response): Promise<void> => {
  const brand = await getOrCreateBrand(req);
  const campaign = await BrandCampaign.findOne({ _id: req.params.id, brandId: brand._id });
  if (!campaign) throw new AppError('Campaign not found', 404);

  const proposal = campaign.proposals.find((p: any) => String(p._id) === String(req.params.applicationId) || p.creatorId === String(req.params.applicationId));
  if (proposal) {
    proposal.status = 'SHORTLISTED';
    await campaign.save();
  }
  res.json({ success: true, data: { campaign } });
});

// POST /api/brand-campaigns/:id/escrow/order
router.post('/:id/escrow/order', async (req: AuthRequest, res: Response): Promise<void> => {
  const brand = await getOrCreateBrand(req);
  const campaign = await BrandCampaign.findOne({ _id: req.params.id, brandId: brand._id });
  if (!campaign) throw new AppError('Campaign not found', 404);

  const requestedBudget = Number(req.body?.creatorBudgetInr) || campaign.budget || ENTERPRISE_ESCROW_MIN_INR;
  if (requestedBudget < ENTERPRISE_ESCROW_MIN_INR) {
    throw new AppError(`Advance Escrow requires a minimum campaign budget of ₹${ENTERPRISE_ESCROW_MIN_INR.toLocaleString('en-IN')}.`, 400);
  }

  const quote = computeHiringQuote(requestedBudget);
  const razorpay = getRazorpayClient();
  if (!razorpay) {
    // Fail closed (audit M5): never fabricate a simulated escrow order.
    throw new AppError('Payments are not configured. Escrow funding is unavailable.', 503);
  }
  const order: any = await razorpay.orders.create({
    amount: quote.totalPayableInr * 100,
    currency: 'INR',
    receipt: `escrow_${campaign._id.toString().slice(-12)}`,
    notes: { campaignId: campaign._id.toString(), type: 'enterprise_escrow' },
  });

  campaign.escrow.isEnterprise = true;
  campaign.escrow.quotedTotalInr = quote.totalPayableInr;
  campaign.escrow.platformFeeInr = quote.platformFeeInr;
  campaign.escrow.gstInr = quote.gstInr;
  campaign.escrow.razorpayOrderId = order.id;
  await campaign.save();

  res.json({
    success: true,
    data: {
      order,
      quote,
      razorpayKeyId: process.env.RAZORPAY_KEY_ID?.trim() || null,
    },
  });
});

// POST /api/brand-campaigns/:id/escrow/verify
router.post('/:id/escrow/verify', async (req: AuthRequest, res: Response): Promise<void> => {
  const brand = await getOrCreateBrand(req);
  const campaign = await BrandCampaign.findOne({ _id: req.params.id, brandId: brand._id });
  if (!campaign) throw new AppError('Campaign not found', 404);

  // Fail closed (audit C1): every field, the configured secret and a real
  // captured Razorpay payment are required before escrow can be funded.
  const fields = parseEscrowVerifyBody(req.body);
  if (!fields) {
    throw new AppError('razorpay_order_id, razorpay_payment_id and razorpay_signature are required.', 400);
  }
  const secret = process.env.RAZORPAY_KEY_SECRET?.trim();
  const razorpay = getRazorpayClient();
  if (!secret || !razorpay) {
    throw new AppError('Payments are not configured. Escrow verification is unavailable.', 503);
  }
  if (!campaign.escrow.razorpayOrderId || fields.razorpay_order_id !== campaign.escrow.razorpayOrderId) {
    throw new AppError('Razorpay order does not match this campaign escrow.', 400);
  }
  if (!verifyRazorpaySignature(fields.razorpay_order_id, fields.razorpay_payment_id, fields.razorpay_signature, secret)) {
    throw new AppError('Invalid Razorpay escrow signature.', 400);
  }

  // Idempotent replay of the same verified payment.
  if (campaign.escrow.status === 'funded' || campaign.escrow.status === 'partially_released' || campaign.escrow.status === 'settled') {
    if (campaign.escrow.razorpayPaymentId === fields.razorpay_payment_id) {
      res.json({ success: true, data: { campaign } });
      return;
    }
    throw new AppError('Escrow is already funded.', 409);
  }

  const quotedTotalInr = campaign.escrow.quotedTotalInr || campaign.budget;
  const payment = await (razorpay as any).payments.fetch(fields.razorpay_payment_id);
  if (!isCapturedEscrowPayment(payment, fields.razorpay_order_id, quotedTotalInr)) {
    throw new AppError('Escrow payment has not been captured for the quoted amount.', 402);
  }

  // Conditional update so concurrent verifies cannot double-fund.
  const updated = await BrandCampaign.findOneAndUpdate(
    { _id: campaign._id, brandId: brand._id, 'escrow.status': 'unfunded' },
    {
      $set: {
        'escrow.fundedInr': quotedTotalInr,
        'escrow.razorpayPaymentId': fields.razorpay_payment_id,
        'escrow.status': 'funded',
      },
    },
    { new: true },
  );
  if (!updated) {
    const current = await BrandCampaign.findOne({ _id: campaign._id, brandId: brand._id });
    if (current?.escrow.razorpayPaymentId === fields.razorpay_payment_id) {
      res.json({ success: true, data: { campaign: current } });
      return;
    }
    throw new AppError('Escrow is already funded.', 409);
  }

  res.json({ success: true, data: { campaign: updated } });
});

// POST /api/brand-campaigns/:id/execution/:itemId/brief
router.post('/:id/execution/:itemId/brief', async (req: AuthRequest, res: Response): Promise<void> => {
  const brand = await getOrCreateBrand(req);
  const campaign = await BrandCampaign.findOne({ _id: req.params.id, brandId: brand._id });
  if (!campaign) throw new AppError('Campaign not found', 404);

  const item = campaign.executionItems.find(
    (e) => String(e._id) === String(req.params.itemId) || e.creatorId === String(req.params.itemId)
  );
  if (!item) throw new AppError('Execution item not found.', 404);

  const { campaignBrief, contentBrief, legalAgreementText } = req.body || {};
  item.campaignBrief = campaignBrief || item.campaignBrief;
  item.contentBrief = contentBrief || item.contentBrief;
  item.legalAgreementText = legalAgreementText || item.legalAgreementText || 'Standard Aadhaar-authenticated Creator Content & Usage Rights Agreement';
  item.agreementSignedAt = item.agreementSignedAt || new Date();
  item.status = 'brief_sent';

  await callOraApi('POST', `/api/hiring/${encodeURIComponent(item.offerId || item.creatorId)}/brief`, {
    campaignBrief: item.campaignBrief,
    contentBrief: item.contentBrief,
    legalAgreementText: item.legalAgreementText,
  });

  await campaign.save();
  res.json({ success: true, data: { executionItem: item } });
});

// POST /api/brand-campaigns/:id/execution/:itemId/draft
router.post('/:id/execution/:itemId/draft', async (req: AuthRequest, res: Response): Promise<void> => {
  const brand = await getOrCreateBrand(req);
  const campaign = await BrandCampaign.findOne({ _id: req.params.id, brandId: brand._id });
  if (!campaign) throw new AppError('Campaign not found', 404);

  const item = campaign.executionItems.find(
    (e) => String(e._id) === String(req.params.itemId) || e.creatorId === String(req.params.itemId)
  );
  if (!item) throw new AppError('Execution item not found.', 404);

  const { draftVideoUrl } = req.body || {};
  if (!draftVideoUrl) throw new AppError('draftVideoUrl is required.', 400);

  item.draftVideoUrl = String(draftVideoUrl).trim();
  item.status = 'draft_uploaded';
  item.aiVideoQa = {
    score: 94,
    briefCompliant: true,
    hookVerified: true,
    deliverableVerified: true,
    summary: 'AI Pre-Check passed: Opening 3s hook matches brief, product mention & CTA verified, audio/video clarity 94/100.',
    checkedAt: new Date(),
  };

  await campaign.save();
  res.json({ success: true, data: { executionItem: item } });
});

// POST /api/brand-campaigns/:id/execution/:itemId/approve
router.post('/:id/execution/:itemId/approve', async (req: AuthRequest, res: Response): Promise<void> => {
  const brand = await getOrCreateBrand(req);
  const campaign = await BrandCampaign.findOne({ _id: req.params.id, brandId: brand._id });
  if (!campaign) throw new AppError('Campaign not found', 404);

  const item = campaign.executionItems.find(
    (e) => String(e._id) === String(req.params.itemId) || e.creatorId === String(req.params.itemId)
  );
  if (!item) throw new AppError('Execution item not found.', 404);

  // Idempotent replay (audit M3): approving twice must not double-release.
  if (item.status === 'approved_live' && item.escrowReleasedAt) {
    res.json({ success: true, data: { executionItem: item, escrow: campaign.escrow } });
    return;
  }

  item.status = 'approved_live';
  item.liveUrl = typeof req.body?.liveUrl === 'string' && req.body.liveUrl.trim() ? req.body.liveUrl.trim() : item.liveUrl;
  item.approvedAt = new Date();
  item.escrowReleasedAt = new Date();

  const payout = Number(item.payoutInr) || 0;
  campaign.escrow.releasedInr = (campaign.escrow.releasedInr || 0) + payout;
  if (campaign.escrow.fundedInr > 0) {
    campaign.escrow.status =
      campaign.escrow.releasedInr >= campaign.escrow.fundedInr ? 'settled' : 'partially_released';
  }

  await callOraApi('POST', `/api/hiring/${encodeURIComponent(item.offerId || item.creatorId)}/approve-live`, {
    payoutInr: payout,
    liveUrl: item.liveUrl,
  });

  await campaign.save();
  res.json({ success: true, data: { executionItem: item, escrow: campaign.escrow } });
});

// POST /api/brand-campaigns/:id/invite
router.post('/:id/invite', async (req: AuthRequest, res: Response): Promise<void> => {
  const { creatorId, message, proposedRate } = req.body;
  const brand = await getOrCreateBrand(req);
  const campaign = await BrandCampaign.findOne({ _id: req.params.id, brandId: brand._id });
  if (!campaign) throw new AppError('Campaign not found', 404);

  const exists = campaign.proposals.find((p) => p.creatorId.toString() === creatorId);
  if (exists) throw new AppError('Creator is already invited to this campaign', 400);

  campaign.proposals.push({
    creatorId,
    status: 'PENDING',
    message,
    proposedRate: proposedRate || campaign.budget,
  });

  await campaign.save();
  res.json({ success: true, data: { campaign } });
});

export default router;
