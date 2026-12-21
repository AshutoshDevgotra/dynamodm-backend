export type PaidPlan = 'starter' | 'pro' | 'premium' | 'enterprise';
export type CheckoutPlan = Exclude<PaidPlan, 'enterprise'>;
export type PlanId = 'free' | PaidPlan;

export interface PlanConfig {
  monthlyPriceInr: number | null;
  razorpayPeriod: 'monthly' | 'weekly' | 'yearly';
  razorpayInterval: number;
  publicName: string;
  publicDescription: string;
  automationLimit: number;
  leadsLimit: number;
  dmsLimit: number;
  analyticsRetentionDays: number;
  selfServeCheckout: boolean;
  instagramAccountsLimit: number;
}

export const PLANS: Record<PlanId, PlanConfig> = {
  free: { monthlyPriceInr: 0, razorpayPeriod: 'monthly', razorpayInterval: 1, publicName: '7-Day Trial', publicDescription: 'Try OrangeFlow free for 7 days — no free-forever plan.', automationLimit: 1, leadsLimit: 10, dmsLimit: -1, analyticsRetentionDays: 7, selfServeCheckout: false, instagramAccountsLimit: 1 },
  // Publicly shown as Basic. Intro offer: ₹99 for month 1, then ₹499/month.
  starter: { monthlyPriceInr: 499, razorpayPeriod: 'monthly', razorpayInterval: 1, publicName: 'Basic', publicDescription: '₹99 for the first month, then ₹499/month.', automationLimit: 3, leadsLimit: -1, dmsLimit: -1, analyticsRetentionDays: 30, selfServeCheckout: true, instagramAccountsLimit: 5 },
  pro: { monthlyPriceInr: 499, razorpayPeriod: 'monthly', razorpayInterval: 1, publicName: 'Pro', publicDescription: 'Tailored solutions for growing teams.', automationLimit: 10, leadsLimit: 5000, dmsLimit: 10000, analyticsRetentionDays: 30, selfServeCheckout: false, instagramAccountsLimit: 5 },
  premium: { monthlyPriceInr: 999, razorpayPeriod: 'monthly', razorpayInterval: 1, publicName: 'Premium', publicDescription: 'For power creators who want everything.', automationLimit: -1, leadsLimit: -1, dmsLimit: -1, analyticsRetentionDays: 365, selfServeCheckout: false, instagramAccountsLimit: 5 },
  enterprise: { monthlyPriceInr: null, razorpayPeriod: 'monthly', razorpayInterval: 1, publicName: 'Enterprise', publicDescription: 'Tailored solutions for growing teams.', automationLimit: -1, leadsLimit: -1, dmsLimit: -1, analyticsRetentionDays: 365, selfServeCheckout: false, instagramAccountsLimit: 5 },
};

export const paidPlans = ['starter', 'pro', 'premium', 'enterprise'] as const;
export const isPaidPlan = (plan: string): plan is PaidPlan => paidPlans.includes(plan as PaidPlan);
