import mongoose, { Document, Schema } from 'mongoose';

export type CollabType =
  | 'paid'
  | 'barter'
  | 'barter_plus_paid'
  | 'onsite_store_visit'
  | 'product_shoot';

export interface IExecutionItem {
  _id?: mongoose.Types.ObjectId;
  creatorId: string;
  oraCreatorId?: string;
  creatorName: string;
  creatorUsername: string;
  creatorAvatar?: string;
  aadhaarVerified: boolean;
  offerId?: string;
  chatRoomId?: string;
  deliverableType: string;
  payoutInr: number;
  campaignBrief?: string;
  contentBrief?: string;
  legalAgreementText?: string;
  agreementSignedAt?: Date;
  draftVideoUrl?: string;
  aiVideoQa?: {
    score: number;
    briefCompliant: boolean;
    hookVerified: boolean;
    deliverableVerified: boolean;
    summary: string;
    checkedAt?: Date;
  };
  liveUrl?: string;
  status: 'offer_sent' | 'brief_sent' | 'draft_uploaded' | 'approved_live' | 'rejected';
  approvedAt?: Date;
  escrowReleasedAt?: Date;
  messages?: {
    id: string;
    sender: 'brand' | 'creator';
    text: string;
    createdAt: Date;
    read: boolean;
  }[];
}

export interface IBrandCampaign extends Document {
  brandId: mongoose.Types.ObjectId;
  oraGigId?: string;
  title: string;
  brandName?: string;
  industryCategory?: string;
  collabType: CollabType;
  description: string;
  budget: number;
  currency: string;
  shootCity?: string;
  isRemote?: boolean;
  campaignImageUrl?: string;
  barterProductName?: string;
  barterRetailValueInr?: number;
  cashPayoutInr?: number;
  paidAdRightsEnabled?: boolean;
  paidAdRightsDays?: 30 | 90 | 180 | 365;
  requireAadhaarKyc: boolean;
  legalAgreementRequired: boolean;
  requirements: string[];
  deliverables: { platform: string; type: string; count: number }[];
  deliverablesSummary?: string;
  escrow: {
    isEnterprise: boolean;
    minBudgetInr: number;
    quotedTotalInr: number;
    platformFeeInr: number;
    gstInr: number;
    fundedInr: number;
    releasedInr: number;
    razorpayOrderId?: string;
    razorpayPaymentId?: string;
    status: 'unfunded' | 'funded' | 'partially_released' | 'settled';
  };
  status: 'DRAFT' | 'ACTIVE' | 'COMPLETED' | 'CANCELLED';
  proposals: {
    creatorId: string;
    creatorName?: string;
    creatorUsername?: string;
    aadhaarVerified?: boolean;
    status: 'PENDING' | 'SHORTLISTED' | 'ACCEPTED' | 'REJECTED' | 'COMPLETED';
    proposedRate?: number;
    pitchedCommercials?: string;
    message?: string;
  }[];
  executionItems: IExecutionItem[];
  createdAt: Date;
  updatedAt: Date;
}

const BrandCampaignSchema = new Schema<IBrandCampaign>(
  {
    brandId: { type: Schema.Types.ObjectId, ref: 'Brand', required: true, index: true },
    oraGigId: { type: String, index: true },
    title: { type: String, required: true },
    brandName: { type: String },
    industryCategory: { type: String },
    collabType: {
      type: String,
      enum: ['paid', 'barter', 'barter_plus_paid', 'onsite_store_visit', 'product_shoot'],
      default: 'paid',
    },
    description: { type: String, required: true },
    budget: { type: Number, required: true, default: 0 },
    currency: { type: String, default: 'INR' },
    shootCity: { type: String },
    isRemote: { type: Boolean, default: true },
    campaignImageUrl: { type: String },
    barterProductName: { type: String },
    barterRetailValueInr: { type: Number, default: 0 },
    cashPayoutInr: { type: Number, default: 0 },
    paidAdRightsEnabled: { type: Boolean, default: false },
    paidAdRightsDays: { type: Number, enum: [30, 90, 180, 365] },
    requireAadhaarKyc: { type: Boolean, default: true },
    legalAgreementRequired: { type: Boolean, default: true },
    requirements: [{ type: String }],
    deliverables: [
      {
        platform: { type: String, required: true },
        type: { type: String, required: true },
        count: { type: Number, required: true, default: 1 },
      },
    ],
    deliverablesSummary: { type: String },
    escrow: {
      isEnterprise: { type: Boolean, default: false },
      minBudgetInr: { type: Number, default: 500000 },
      quotedTotalInr: { type: Number, default: 0 },
      platformFeeInr: { type: Number, default: 0 },
      gstInr: { type: Number, default: 0 },
      fundedInr: { type: Number, default: 0 },
      releasedInr: { type: Number, default: 0 },
      razorpayOrderId: { type: String },
      razorpayPaymentId: { type: String },
      status: {
        type: String,
        enum: ['unfunded', 'funded', 'partially_released', 'settled'],
        default: 'unfunded',
      },
    },
    status: { type: String, enum: ['DRAFT', 'ACTIVE', 'COMPLETED', 'CANCELLED'], default: 'ACTIVE' },
    proposals: [
      {
        creatorId: { type: String },
        creatorName: { type: String },
        creatorUsername: { type: String },
        aadhaarVerified: { type: Boolean, default: false },
        status: {
          type: String,
          enum: ['PENDING', 'SHORTLISTED', 'ACCEPTED', 'REJECTED', 'COMPLETED'],
          default: 'PENDING',
        },
        proposedRate: { type: Number },
        pitchedCommercials: { type: String },
        message: { type: String },
      },
    ],
    executionItems: [
      {
        creatorId: { type: String, required: true },
        oraCreatorId: { type: String },
        creatorName: { type: String, required: true },
        creatorUsername: { type: String, required: true },
        creatorAvatar: { type: String },
        aadhaarVerified: { type: Boolean, default: false },
        offerId: { type: String },
        chatRoomId: { type: String },
        deliverableType: { type: String, default: '1x Instagram Reel' },
        payoutInr: { type: Number, default: 0 },
        campaignBrief: { type: String },
        contentBrief: { type: String },
        legalAgreementText: { type: String },
        agreementSignedAt: { type: Date },
        draftVideoUrl: { type: String },
        aiVideoQa: {
          score: { type: Number },
          briefCompliant: { type: Boolean },
          hookVerified: { type: Boolean },
          deliverableVerified: { type: Boolean },
          summary: { type: String },
          checkedAt: { type: Date },
        },
        liveUrl: { type: String },
        status: {
          type: String,
          enum: ['offer_sent', 'brief_sent', 'draft_uploaded', 'approved_live', 'rejected'],
          default: 'offer_sent',
        },
        approvedAt: { type: Date },
        escrowReleasedAt: { type: Date },
        messages: [
          {
            id: { type: String },
            sender: { type: String, enum: ['brand', 'creator'] },
            text: { type: String },
            createdAt: { type: Date, default: Date.now },
            read: { type: Boolean, default: false },
          },
        ],
      },
    ],
  },
  { timestamps: true }
);

export const BrandCampaign = mongoose.model<IBrandCampaign>('BrandCampaign', BrandCampaignSchema);
