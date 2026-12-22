import mongoose, { Document, Schema } from 'mongoose';

export interface IKnowledgeFact {
  title: string;
  content: string;
}

export interface IKnowledgeProduct {
  title: string;
  description: string;
  priceInr?: string;
  productUrl: string;
  tags?: string[];
}

export interface IKnowledgeBase extends Document {
  userId: mongoose.Types.ObjectId;
  aiReplyEnabled: boolean;
  systemPrompt: string;
  facts: IKnowledgeFact[];
  products: IKnowledgeProduct[];
  updatedAt: Date;
  createdAt: Date;
}

const KnowledgeBaseSchema = new Schema<IKnowledgeBase>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true, index: true },
    aiReplyEnabled: { type: Boolean, default: false },
    systemPrompt: {
      type: String,
      default: 'Reply briefly, warmly, and helpfully in English or Hinglish matching the customer message.',
    },
    facts: [
      {
        _id: false,
        title: { type: String, required: true, trim: true },
        content: { type: String, required: true, trim: true },
      },
    ],
    products: [
      {
        _id: false,
        title: { type: String, required: true, trim: true },
        description: { type: String, default: '', trim: true },
        priceInr: { type: String, trim: true },
        productUrl: { type: String, required: true, trim: true },
        tags: [{ type: String, trim: true }],
      },
    ],
  },
  { timestamps: true }
);

export const KnowledgeBase = mongoose.model<IKnowledgeBase>('KnowledgeBase', KnowledgeBaseSchema);
