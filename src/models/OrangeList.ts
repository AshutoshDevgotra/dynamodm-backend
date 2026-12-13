import mongoose, { Document, Schema } from 'mongoose';

export interface IOrangeListItem extends Document {
  userId: mongoose.Types.ObjectId;
  creatorId: string;
  oraCreatorId?: string;
  name: string;
  username: string;
  avatar?: string;
  niche?: string;
  city?: string;
  followersCount: number;
  engagementRate?: number;
  aadhaarVerified: boolean;
  pricing?: {
    confirmed_reel_price_inr?: number;
    recommended_reel_price_inr?: number;
    story_price_inr?: number;
    onsite_price_inr?: number;
  };
  campaignTag?: string;
  notes?: string;
  createdAt: Date;
  updatedAt: Date;
}

const OrangeListSchema = new Schema<IOrangeListItem>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    creatorId: { type: String, required: true },
    oraCreatorId: { type: String },
    name: { type: String, required: true },
    username: { type: String, required: true },
    avatar: { type: String },
    niche: { type: String },
    city: { type: String },
    followersCount: { type: Number, default: 0 },
    engagementRate: { type: Number, default: 0 },
    aadhaarVerified: { type: Boolean, default: false },
    pricing: {
      confirmed_reel_price_inr: { type: Number },
      recommended_reel_price_inr: { type: Number },
      story_price_inr: { type: Number },
      onsite_price_inr: { type: Number },
    },
    campaignTag: { type: String },
    notes: { type: String },
  },
  { timestamps: true }
);

OrangeListSchema.index({ userId: 1, creatorId: 1 }, { unique: true });

export const OrangeListItem = mongoose.model<IOrangeListItem>('OrangeListItem', OrangeListSchema);
