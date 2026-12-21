import { AppError } from '../middleware/errorHandler';
import nodemailer from 'nodemailer';
import { logger } from '../utils/logger';
import fs from 'fs';
import path from 'path';

interface SubscriptionEmailData {
  to: string;
  name: string;
  plan: string;
  dmLimit: number;
  amount: number;
  nextBillingDate: string;
}

/** Send branded subscription success email. */
export async function sendSubscriptionSuccessEmail(data: SubscriptionEmailData): Promise<void> {
  const host = process.env.SMTP_HOST?.trim();
  const user = process.env.SMTP_USER?.trim();
  const pass = process.env.SMTP_PASS?.trim();
  const from = (process.env.EMAIL_FROM || process.env.RESEND_FROM_EMAIL)?.trim();
  
  if (!host || !user || !pass || !from) {
    const error = new Error('SMTP is not configured for subscription success emails.');
    logger.error(error.message);
    throw error;
  }

  const port = Number(process.env.SMTP_PORT || 465);
  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: process.env.SMTP_SECURE === 'true' || port === 465,
    auth: { user, pass },
  });

  // Read HTML template
  const templatePath = path.join(__dirname, '../templates/subscription-success-email.html');
  let htmlTemplate: string;
  
  try {
    htmlTemplate = fs.readFileSync(templatePath, 'utf-8');
  } catch (error) {
    logger.error('Failed to read subscription email template', error);
    throw new AppError('Email template not found', 500);
  }

  // Replace variables in template
  const html = htmlTemplate
    .replace(/{{name}}/g, data.name)
    .replace(/{{plan}}/g, data.plan)
    .replace(/{{dmLimit}}/g, data.dmLimit.toString())
    .replace(/{{amount}}/g, data.amount.toString())
    .replace(/{{nextBillingDate}}/g, data.nextBillingDate);

  // Plain text version
  const text = `
Welcome to OrangeFlow, ${data.name}!

Your ${data.plan} subscription is now active! 🎉

Subscription Details:
- Plan: ${data.plan}
- Auto DMs: ${data.dmLimit}/month
- Next billing: ${data.nextBillingDate}
- Amount: ₹${data.amount}/month

Get started in 3 simple steps:
1. Connect Your Instagram - Link your Instagram Professional account in 2 minutes.
2. Create Your First Automation - Set a keyword like "GUIDE" and add your message with a link.
3. Post & Watch It Work - Create a reel asking followers to comment your keyword.

Go to your dashboard: https://orangeflow.in/creator

Need help? Email us at support@orangeflow.in

Thanks for choosing OrangeFlow!

---
OrangeFlow - Instagram Growth & Automation Platform
https://orangeflow.in
  `.trim();

  try {
    await transporter.sendMail({
      from,
      to: data.to,
      subject: `Welcome to OrangeFlow! Your ${data.plan} plan is active 🎉`,
      text,
      html,
    });
    
    logger.info(`Subscription success email sent to ${data.to}`);
  } catch (error: any) {
    logger.error('Subscription email delivery failed', {
      host,
      port,
      from,
      to: data.to,
      error: error?.message,
    });
    throw error;
  }
}

export interface AdminSubscriptionAlertData {
  customerName: string;
  customerEmail: string;
  plan: string;
  status: string;
  amount: number;
  paymentId?: string;
  subscriptionId?: string;
  nextBillingDate: string;
  source: 'verify-subscription' | 'verify-order' | 'razorpay-webhook';
}

const DEFAULT_ADMIN_NOTIFICATION_EMAIL = 'ashutoshdevgotra@gmail.com';

/** Send an instant alert email to the OrangeFlow admin when a user buys/activates a subscription. */
export async function sendAdminSubscriptionAlertEmail(data: AdminSubscriptionAlertData): Promise<void> {
  const host = process.env.SMTP_HOST?.trim();
  const user = process.env.SMTP_USER?.trim();
  const pass = process.env.SMTP_PASS?.trim();
  const from = (process.env.EMAIL_FROM || process.env.RESEND_FROM_EMAIL)?.trim();
  const adminTo = process.env.ADMIN_NOTIFICATION_EMAIL?.trim() || DEFAULT_ADMIN_NOTIFICATION_EMAIL;

  if (!host || !user || !pass || !from) {
    logger.warn('SMTP is not configured; skipping admin subscription alert email.');
    return;
  }

  const port = Number(process.env.SMTP_PORT || 465);
  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: process.env.SMTP_SECURE === 'true' || port === 465,
    auth: { user, pass },
  });

  const subject = `New OrangeFlow Subscription: ${data.customerName} (${data.plan}) — ₹${data.amount}`;
  const text = [
    `New subscription activated on OrangeFlow!`,
    ``,
    `Customer: ${data.customerName}`,
    `Email: ${data.customerEmail}`,
    `Plan: ${data.plan}`,
    `Status: ${data.status}`,
    `Amount: ₹${data.amount}`,
    data.paymentId ? `Payment ID: ${data.paymentId}` : null,
    data.subscriptionId ? `Subscription ID: ${data.subscriptionId}` : null,
    `Next Billing Date: ${data.nextBillingDate}`,
    `Source: ${data.source}`,
    ``,
    `View all paid subscriptions: https://www.orangeflow.in/admin/subscriptions`,
  ]
    .filter(Boolean)
    .join('\n');

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; color: #141210; max-width: 560px; margin: 0 auto; padding: 24px; background: #FAF8F5; border-radius: 16px; border: 1px solid rgba(20,18,16,0.08);">
      <h2 style="margin: 0 0 8px; color: #FF5A1F;">New Subscription Activated</h2>
      <p style="margin: 0 0 20px; color: #6B6864; font-size: 14px;">A customer just purchased or activated a plan on OrangeFlow.</p>
      <table style="width: 100%; border-collapse: collapse; background: #FFFFFF; border-radius: 12px; overflow: hidden; font-size: 14px;">
        <tr><td style="padding: 10px 14px; color: #6B6864;">Customer</td><td style="padding: 10px 14px; font-weight: 700;">${data.customerName}</td></tr>
        <tr style="border-top: 1px solid #F3F4F6;"><td style="padding: 10px 14px; color: #6B6864;">Email</td><td style="padding: 10px 14px;">${data.customerEmail}</td></tr>
        <tr style="border-top: 1px solid #F3F4F6;"><td style="padding: 10px 14px; color: #6B6864;">Plan</td><td style="padding: 10px 14px; font-weight: 700;">${data.plan} (${data.status})</td></tr>
        <tr style="border-top: 1px solid #F3F4F6;"><td style="padding: 10px 14px; color: #6B6864;">Amount</td><td style="padding: 10px 14px; font-weight: 700; color: #047857;">₹${data.amount}</td></tr>
        ${data.paymentId ? `<tr style="border-top: 1px solid #F3F4F6;"><td style="padding: 10px 14px; color: #6B6864;">Payment ID</td><td style="padding: 10px 14px; font-family: monospace;">${data.paymentId}</td></tr>` : ''}
        ${data.subscriptionId ? `<tr style="border-top: 1px solid #F3F4F6;"><td style="padding: 10px 14px; color: #6B6864;">Subscription ID</td><td style="padding: 10px 14px; font-family: monospace;">${data.subscriptionId}</td></tr>` : ''}
        <tr style="border-top: 1px solid #F3F4F6;"><td style="padding: 10px 14px; color: #6B6864;">Next Billing</td><td style="padding: 10px 14px;">${data.nextBillingDate}</td></tr>
      </table>
      <p style="margin: 20px 0 0;">
        <a href="https://www.orangeflow.in/admin/subscriptions" style="display: inline-block; background: #FF5A1F; color: #FFFFFF; text-decoration: none; font-weight: 600; padding: 10px 20px; border-radius: 999px; font-size: 13px;">Open Admin Subscriptions →</a>
      </p>
    </div>
  `;

  try {
    await transporter.sendMail({ from, to: adminTo, subject, text, html });
    logger.info(`Admin subscription alert sent to ${adminTo} for ${data.customerEmail} (${data.plan})`);
  } catch (error: any) {
    logger.error('Admin subscription alert email failed', { to: adminTo, error: error?.message });
  }
}
