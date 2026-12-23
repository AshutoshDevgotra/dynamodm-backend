import { Automation, IAutomation } from '../models/AutomationRule';
import { CreatorAccount } from '../models/CreatorAccount';
import { Lead } from '../models/Lead';
import { DMLog } from '../models/DMLog';
import { AnalyticsEvent } from '../models/AnalyticsEvent';
import { DMJob } from '../models/DMJob';
import { KnowledgeBase } from '../models/KnowledgeBase';
import { runKnowledgeBaseAgent } from '../services/aiAgent';
import { logger } from '../utils/logger';
import { decryptToken } from '../modules/oauth/instagram';
import { checkFollowerRelationship, publicReplyToComment } from '../lib/instagram';
import crypto from 'crypto';
import { assertUsageAvailable } from '../utils/usage';
import { bypassesCoolingPeriod } from '../config/access';
import { GoogleGenAI } from '@google/genai';

const AUTOMATION_COOLDOWN_MINUTES = Math.max(1, Number(process.env.AUTOMATION_COOLDOWN_MINUTES || 5));

interface CommentEvent {
  from: { id: string; username?: string };
  text: string;
  id: string;
  media?: { id: string };
  triggerType?: 'COMMENT' | 'LIVE_COMMENT' | 'STORY_REPLY';
}

export interface DMMessage {
  sender: { id: string };
  recipient: { id: string };
  timestamp: number;
  message?: {
    mid: string;
    text?: string;
    is_echo?: boolean;
    quick_reply?: { payload?: string };
    attachments?: Array<{ type?: string; payload?: { url?: string } }>;
    reply_to?: { story?: { id?: string; url?: string } };
  };
  postback?: { title?: string; payload: string };
}

export function extractStoryReplyId(message?: DMMessage['message']): string | undefined {
  const replyStory = message?.reply_to?.story;
  const attachmentStory = (message?.attachments || []).find((attachment) =>
    attachment.type === 'story_reply' || attachment.type === 'story'
  );
  const storyId = replyStory?.id || replyStory?.url || attachmentStory?.payload?.url;
  return storyId ? String(storyId) : undefined;
}

type FollowButton = { type: 'web_url' | 'postback'; title: string; url?: string; payload?: string };

export const FOLLOW_PROMPT_MESSAGE = 'Please follow us first, then tap "Already followed" and we will send your link. 🙏';
export const FOLLOW_RETRY_MESSAGE = "We can't see your follow yet — it can take a moment to update. Please follow us, then tap 'Already followed' again.";

/** Detects when a follower taps/replies "Already followed" or "Followed" as a DM text/quick-reply. */
export function isAlreadyFollowedReply(text: string): boolean {
  const normalized = String(text || '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return false;
  return (
    /\balready\s+followed\b/.test(normalized) ||
    /^(?:i\s+(?:have\s+|'ve\s+)?followed(?:\s+you)?|followed(?:\s+you)?|done)$/.test(normalized)
  );
}

/** Follow gate decision: resource is delivered only when no gate, or follow is verified. Missing token = fail closed. */
export function followGateAllowsDelivery(input: { hasFollowStep: boolean; hasAccessToken: boolean; followsCreator?: boolean }): boolean {
  if (!input.hasFollowStep) return true;
  if (!input.hasAccessToken) return false;
  return input.followsCreator === true;
}

function followButtons(ruleId: string, igUsername: string): FollowButton[] {
  return [
    { type: 'web_url', title: 'Follow us', url: `https://www.instagram.com/${igUsername}/` },
    { type: 'postback', title: 'Already followed', payload: `FOLLOW_CHECK:${ruleId}` },
  ];
}

function resolvePrimaryButtons(rule: IAutomation): FollowButton[] | undefined {
  if (rule.primaryDm?.buttons?.length) {
    const valid: FollowButton[] = [];
    for (const b of rule.primaryDm.buttons) {
      const title = b?.title?.trim().substring(0, 20);
      if (!title) continue;
      const url = b?.url?.trim();
      if (b.type === 'postback' || !url) {
        valid.push({ type: 'postback', title, payload: (b.payload || `CTA_TEXT:${title}`).trim().substring(0, 1000) });
      } else {
        valid.push({ type: 'web_url', title, url });
      }
      if (valid.length >= 3) break;
    }
    if (valid.length > 0) return valid;
  }
  if (rule.primaryDm?.buttonLabel?.trim()) {
    const title = rule.primaryDm.buttonLabel.trim().substring(0, 20);
    const url = rule.primaryDm.buttonUrl?.trim();
    if (url) return [{ type: 'web_url', title, url }];
    return [{ type: 'postback', title, payload: `CTA_TEXT:${title}` }];
  }
  const legacyCta = (rule as any).ctaLink?.trim();
  if (legacyCta) {
    const label = (rule.primaryDm?.buttonLabel?.trim() || 'Open Link').substring(0, 20);
    return [{ type: 'web_url', title: label, url: legacyCta }];
  }
  return undefined;
}

interface WebhookPayload {
  object: string;
  entry: Array<{
    id: string;
    changes?: Array<{
      value: {
        from?: { id: string; username?: string };
        text?: string;
        id?: string;
        media?: { id: string };
        reply_to?: { story?: { id?: string; url?: string } };
        attachments?: Array<{ type?: string; payload?: { url?: string } }>;
        item?: string;
        verb?: string;
      };
      field: string;
    }>;
    messaging?: DMMessage[];
  }>;
}

/**
 * Instagram comments can contain non-breaking spaces, zero-width characters,
 * composed/decomposed Unicode, and punctuation around the word. Normalize
 * those variations so a human-visible trigger word reliably matches.
 */
function normalizeTriggerText(value: unknown): string {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .toLocaleLowerCase('en-US')
    .trim()
    .replace(/\s+/g, ' ');
}

export function commentMatchesTrigger(text: string, trigger: { keywords?: string[]; anyComment?: boolean }): boolean {
  if (trigger?.anyComment) return true;
  return matchesKeyword(text, trigger?.keywords || []);
}

export function matchesKeyword(text: string, keywords: string[]): boolean {
  if (!keywords || keywords.length === 0) return true; // match all
  const normalizedText = normalizeTriggerText(text);
  return keywords
    .flatMap(keyword => normalizeTriggerText(keyword).split(','))
    .map(keyword => keyword.trim())
    .filter(Boolean)
    .some(keyword => normalizedText.includes(keyword));
}

async function aiMatchesComment(text: string, instruction?: string): Promise<boolean> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || !instruction?.trim()) return false;
  try {
    const ai = new GoogleGenAI({ apiKey });
    const result = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: `Return only YES or NO. Does this Instagram comment match the creator's automation intent?\nIntent: ${instruction}\nComment: ${text}`,
    });
    return /^yes\b/i.test((result.text ?? '').trim());
  } catch (error) {
    logger.warn('AI comment fallback failed; skipping unmatched comment.');
    return false;
  }
}

export async function processWebhookEvent(payload: WebhookPayload): Promise<void> {
  const isInstagram = payload.object === 'instagram';
  logger.info(`🔄 Processing webhook event — object: ${payload.object}`);

  for (const entry of payload.entry) {
    const entryId = entry.id;
    const query = { igUserId: entryId, isConnected: true };

    const creatorAccount = await CreatorAccount.findOne(query).select('+igAccessToken');
    if (!creatorAccount) continue;

    const creatorId = creatorAccount.userId.toString();

    // Process comment changes
    if (entry.changes) {
      for (const change of entry.changes) {
        if (['comments', 'feed', 'live_comments', 'live_comment', 'story_replies', 'story_reply', 'messages'].includes(change.field)) {
          const commentData = (change.value as any).message || change.value;
          const storyId = extractStoryReplyId(commentData);
          if ((!commentData.verb || commentData.verb === 'add') && commentData.from && commentData.text) {
            const mediaId = commentData.media?.id || (commentData as any).media_id;
            const mediaProductType = String((commentData.media as any)?.media_product_type || (commentData.media as any)?.product_type || '').toUpperCase();
            const triggerType = change.field.startsWith('live_') || mediaProductType === 'LIVE'
              ? 'LIVE_COMMENT'
              : change.field.startsWith('story_') || Boolean(storyId)
              ? 'STORY_REPLY'
              : 'COMMENT';
            const comment: CommentEvent = {
              from: commentData.from,
              text: commentData.text,
              id: commentData.id || '',
              media: storyId ? { id: storyId } : mediaId ? { id: mediaId } : undefined,
              triggerType,
            };
            await handleComment(creatorId, creatorAccount.igUserId!, comment, creatorAccount.igAccessToken, creatorAccount.igUsername);
          }
        }
      }
    }

    // Process messaging changes
    if (entry.messaging) {
      for (const msg of entry.messaging) {
        const postbackPayload = msg.postback?.payload || msg.message?.quick_reply?.payload;
        if (postbackPayload) {
          logger.info(`📩 Instagram postback/quick_reply received from ${msg.sender.id}`, {
            payload: postbackPayload,
            title: msg.postback?.title || msg.message?.text || '',
          });
          const normalizedMsg: DMMessage = msg.postback?.payload
            ? msg
            : { ...msg, postback: { title: msg.message?.text || '', payload: postbackPayload } };
          await handleFollowPostback(creatorId, creatorAccount.igUserId!, normalizedMsg, creatorAccount.igAccessToken, creatorAccount.igUsername);
          continue;
        }
        if (!msg.message || msg.message.is_echo || !msg.message.text) continue;
        const storyId = extractStoryReplyId(msg.message);
        if (storyId) {
          await handleComment(creatorId, creatorAccount.igUserId!, {
            from: { id: msg.sender.id },
            text: msg.message.text,
            id: msg.message.mid || crypto.randomBytes(8).toString('hex'),
            media: { id: String(storyId) },
            triggerType: 'STORY_REPLY',
          }, creatorAccount.igAccessToken, creatorAccount.igUsername);
          continue;
        }
        await handleDM(creatorId, creatorAccount.igUserId!, msg, creatorAccount.igAccessToken, creatorAccount.igUsername);
      }
    }
  }
}

async function handleComment(creatorId: string, igUserId: string, comment: CommentEvent, encryptedAccessToken?: string, igUsername?: string): Promise<void> {
  await AnalyticsEvent.create({
    creatorId,
    eventType: 'comment_received',
    metadata: { commentId: comment.id, from: comment.from, text: comment.text },
    timestamp: new Date(),
  });

  const eventTriggerType = comment.triggerType || 'COMMENT';
  const ruleTriggerTypes = eventTriggerType === 'COMMENT' ? ['COMMENT', 'KEYWORD'] : [eventTriggerType];
  const rules = await Automation.find({ creatorId, instagramUserId: igUserId, isActive: true, 'trigger.type': { $in: ruleTriggerTypes } });
  logger.info(`🔍 Found ${rules.length} active COMMENT automation(s) for creator ${creatorId}`);

  for (const rule of rules) {
    // Normalise postId comparison — Meta can return numeric strings
    const rulePostId = rule.trigger.postId ? String(rule.trigger.postId) : null;
    const commentPostId = comment.media?.id ? String(comment.media.id) : null;
    if (eventTriggerType === 'COMMENT' && (!rulePostId || !commentPostId || rulePostId !== commentPostId)) {
      logger.info(`⏭️ Skipping rule ${rule._id} — postId mismatch (rule: ${rulePostId}, comment: ${commentPostId})`);
      continue;
    }

    const excluded = rule.excludedKeywords || [];
    if (excluded.some((keyword) => matchesKeyword(comment.text, [keyword]))) continue;
    const keywordMatch = commentMatchesTrigger(comment.text, rule.trigger);
    const aiMatch = !keywordMatch && rule.aiFallback?.enabled
      ? await aiMatchesComment(comment.text, rule.aiFallback.instruction)
      : false;
    if (!keywordMatch && !aiMatch) {
      logger.info(`⏭️ Skipping rule ${rule._id} — keyword not matched (keywords: ${rule.trigger.keywords}, text: "${comment.text}")`);
      continue;
    }

    logger.info(`✅ Rule ${rule._id} matched for comment from ${comment.from.id}`);

    const jobId = crypto.createHash('sha256').update(`${creatorId}:${rule._id}:${comment.id}`).digest('hex');
    if (comment.id && await DMJob.exists({ jobId: { $in: [jobId, `${jobId}:opening`, `${jobId}:follow-request`, `${jobId}:pre:0`] } })) {
      logger.info(`Skipping duplicate comment event ${comment.id}`);
      continue;
    }

    // One-time per Instagram user ID per automation rule (prevents repeat triggers
    // when the same user posts multiple comments, including catch-all/anything rules).
    const alreadyTriggeredForUser = await DMLog.exists({
      creatorId,
      automationRuleId: rule._id,
      instagramUserId: comment.from.id,
      status: { $in: ['queued', 'sent'] },
    });
    if (alreadyTriggeredForUser && !bypassesCoolingPeriod(comment.from.id)) {
      logger.info(`⏭️ Skipping rule ${rule._id} — user ${comment.from.id} already received this automation once`);
      continue;
    }

    if (eventTriggerType !== 'STORY_REPLY' && rule.publicReply?.enabled && (rule.publicReply.messages?.length || rule.publicReply.message) && comment.id && encryptedAccessToken) {
      try {
        const publicMessages = rule.publicReply.messages?.length ? rule.publicReply.messages : [rule.publicReply.message!];
        // Strictly alternate public replies across consecutive comments (atomic round-robin).
        const updatedRule = await Automation.findByIdAndUpdate(
          rule._id,
          { $inc: { 'publicReply.cursor': 1 } },
          { new: false, select: 'publicReply.cursor' },
        );
        const cursor = Math.max(0, Number(updatedRule?.publicReply?.cursor) || 0);
        const index = cursor % publicMessages.length;
        await publicReplyToComment(comment.id, publicMessages[index], decryptToken(encryptedAccessToken));
        logger.info(`✅ Public reply variant #${index + 1}/${publicMessages.length} sent for comment ${comment.id}`);
      } catch (publicReplyError: any) {
        logger.error('Public Instagram comment reply failed', publicReplyError?.message || publicReplyError);
      }
    }

    const sendDmStep = rule.flow.find(step => step.type === 'SEND_DM' && step.role !== 'PRE_DM');
    const followStep = rule.flow.find(step => step.type === 'CHECK_FOLLOW');
    if (!sendDmStep || !sendDmStep.content) {
      logger.warn(`⚠️ Rule ${rule._id} has no SEND_DM step with content — skipping`);
      continue;
    }

    if (followStep) {
      const followsCreator = encryptedAccessToken
        ? await checkFollowerRelationship(igUserId, comment.from.id, decryptToken(encryptedAccessToken))
        : false;
      if (!followGateAllowsDelivery({ hasFollowStep: true, hasAccessToken: Boolean(encryptedAccessToken), followsCreator })) {
        // Gate: queue ONLY the follow prompt. The resource DM is delivered
        // from handleFollowPostback after follow status is re-verified.
        await queueCommentDM({
          creatorId,
          igUserId,
          recipientId: comment.from.id,
          commentId: eventTriggerType === 'STORY_REPLY' ? undefined : comment.id,
          rule,
          message: FOLLOW_PROMPT_MESSAGE,
          username: comment.from.username,
          commentText: comment.text,
          postId: comment.media?.id,
          jobId: `${jobId}:follow-request`,
          buttons: igUsername ? followButtons(rule._id.toString(), igUsername) : undefined,
        });
        logger.info(`Follow gate: prompt sent to ${comment.from.id}; resource withheld until follow is verified`);
        continue;
      }
    }

    for (const [index, preDm] of (rule.preDms || []).entries()) {
      await queueCommentDM({ creatorId, igUserId, recipientId: comment.from.id, commentId: eventTriggerType === 'STORY_REPLY' ? undefined : comment.id, rule, message: preDm.message, username: comment.from.username, commentText: comment.text, postId: comment.media?.id, jobId: `${jobId}:pre:${index}` });
    }
    if (rule.preDms?.some((item) => item.type === 'EMAIL')) {
      logger.info(`📧 Email collection requested before primary DM for ${comment.from.id}`);
      continue;
    }

    if (rule.openingMessage?.enabled) {
      const openingText = (rule.openingMessage.message || "Hey! Tap below and I'll send the link right over 👇").trim();
      const openingButtonTitle = (rule.openingMessage.buttonTitle || 'Send me').trim().slice(0, 20);
      await queueCommentDM({
        creatorId,
        igUserId,
        recipientId: comment.from.id,
        commentId: eventTriggerType === 'STORY_REPLY' ? undefined : comment.id,
        rule,
        message: openingText,
        username: comment.from.username,
        commentText: comment.text,
        postId: comment.media?.id,
        jobId: `${jobId}:opening`,
        buttons: [
          {
            type: 'postback',
            title: openingButtonTitle,
            payload: `OPENING_RESOURCE:${rule._id.toString()}`,
          },
        ],
      });
      await AnalyticsEvent.create({
        creatorId,
        eventType: 'automation_triggered',
        automationRuleId: rule._id,
        metadata: { keywords: rule.trigger.keywords, commentText: comment.text, step: 'opening_message' },
        timestamp: new Date(),
      });
      logger.info(`💬 Opening engagement DM queued for ${comment.from.id} (rule ${rule._id})`);
      continue;
    }

    const existingLead = await Lead.exists({ creatorId, instagramUserId: comment.from.id });
    if (!existingLead) await assertUsageAvailable(creatorId, 'leads');
    await assertUsageAvailable(creatorId, 'dms');
    const lead = await Lead.findOneAndUpdate(
      { creatorId, instagramUserId: comment.from.id },
      {
        $set: {
          automationRuleId: rule._id,
          source: eventTriggerType === 'STORY_REPLY' ? 'story_mention' : 'comment',
          commentText: comment.text,
          ...(comment.media?.id ? { postId: comment.media.id } : {}),
          ...(comment.from.username ? { username: comment.from.username } : {}),
        },
        $setOnInsert: {
          creatorId, instagramUserId: comment.from.id,
        },
      },
      { upsert: true, new: true }
    );

    const dmLog = await DMLog.create({
      creatorId, leadId: lead._id, automationRuleId: rule._id,
      instagramUserId: comment.from.id, instagramUsername: comment.from.username,
      messageText: sendDmStep.content, status: 'queued',
    });

    await DMJob.create({
      jobId,
      dmLogId: dmLog._id.toString(),
      creatorId, igUserId,
      recipientId: comment.from.id,
      commentId: eventTriggerType === 'STORY_REPLY' ? undefined : comment.id,
      message: sendDmStep.content,
      attachmentUrl: sendDmStep.attachment,
      buttons: resolvePrimaryButtons(rule),
      automationRuleId: rule._id.toString(),
      nextAttemptAt: new Date(Date.now() + (rule.delaySeconds || sendDmStep.delaySeconds || 0) * 1000),
    });

    await DMLog.findByIdAndUpdate(dmLog._id, { jobId });
    logger.info(`📤 DM job ${jobId} queued for ${comment.from.id} (rule ${rule._id})`);

    await AnalyticsEvent.create({
      creatorId, eventType: 'automation_triggered',
      automationRuleId: rule._id, leadId: lead._id,
      metadata: { keywords: rule.trigger.keywords, commentText: comment.text },
      timestamp: new Date(),
    });
  }
}

async function queueCommentDM(input: {
  creatorId: string;
  igUserId: string;
  recipientId: string;
  commentId?: string;
  rule: IAutomation;
  message: string;
  username?: string;
  commentText: string;
  postId?: string;
  jobId: string;
  buttons?: FollowButton[];
  attachmentUrl?: string;
}): Promise<void> {
  const { creatorId, igUserId, recipientId, commentId, rule, message, username, commentText, postId, jobId, buttons, attachmentUrl } = input;
  const existingLead = await Lead.exists({ creatorId, instagramUserId: recipientId });
  if (!existingLead) await assertUsageAvailable(creatorId, 'leads');
  await assertUsageAvailable(creatorId, 'dms');
  const lead = await Lead.findOneAndUpdate(
    { creatorId, instagramUserId: recipientId },
    {
      $set: {
        automationRuleId: rule._id,
        source: 'comment',
        commentText,
        ...(postId ? { postId } : {}),
        ...(username ? { username } : {}),
      },
      $setOnInsert: { creatorId, instagramUserId: recipientId },
    },
    { upsert: true, new: true }
  );
  const dmLog = await DMLog.create({
    creatorId, leadId: lead._id, automationRuleId: rule._id,
    instagramUserId: recipientId, instagramUsername: username,
    messageText: message, status: 'queued',
  });
  await DMJob.create({
    jobId, dmLogId: dmLog._id.toString(), creatorId, igUserId,
    recipientId, commentId, message, ...(attachmentUrl ? { attachmentUrl } : {}), buttons, automationRuleId: rule._id.toString(), nextAttemptAt: new Date(),
  });
  await DMLog.findByIdAndUpdate(dmLog._id, { jobId });
}

async function queuePrimaryAfterEmail(input: {
  creatorId: string;
  igUserId: string;
  recipientId: string;
  rule: IAutomation;
}): Promise<void> {
  const { creatorId, igUserId, recipientId, rule } = input;
  const sendDmStep = rule.flow.find((step) => step.type === 'SEND_DM' && step.role !== 'PRE_DM');
  if (!sendDmStep?.content) {
    logger.warn(`Email automation ${rule._id} has no primary SEND_DM step`);
    return;
  }

  const lead = await Lead.findOne({ creatorId, instagramUserId: recipientId, automationRuleId: rule._id });
  if (!lead) {
    logger.warn(`Email automation ${rule._id} has no lead for Instagram user ${recipientId}`);
    return;
  }

  // Keep this idempotent across repeated email replies. The primary DM should
  // be sent once for an email-gated automation, not once per webhook message.
  const jobId = crypto.createHash('sha256').update(`${creatorId}:${rule._id}:email:${recipientId}`).digest('hex');
  if (await DMJob.exists({ jobId })) {
    logger.info(`Skipping duplicate email continuation for Instagram user ${recipientId}`);
    return;
  }
  await assertUsageAvailable(creatorId, 'dms');
  const dmLog = await DMLog.create({
    creatorId,
    leadId: lead._id,
    automationRuleId: rule._id,
    instagramUserId: recipientId,
    instagramUsername: lead.username,
    messageText: sendDmStep.content,
    status: 'queued',
  });
  await DMJob.create({
    jobId,
    dmLogId: dmLog._id.toString(),
    creatorId,
    igUserId,
    recipientId,
    message: sendDmStep.content,
    attachmentUrl: sendDmStep.attachment,
    buttons: resolvePrimaryButtons(rule),
    automationRuleId: rule._id.toString(),
    nextAttemptAt: new Date(),
  });
  await DMLog.findByIdAndUpdate(dmLog._id, { jobId });
  await AnalyticsEvent.create({
    creatorId,
    eventType: 'automation_triggered',
    automationRuleId: rule._id,
    leadId: lead._id,
    metadata: { emailCaptured: true },
    timestamp: new Date(),
  });
}

async function retryFollowCheckAndDeliver(params: {
  creatorId: string;
  igUserId: string;
  recipientId: string;
  rule: IAutomation;
  encryptedAccessToken: string;
  igUsername?: string;
  commentText?: string;
}): Promise<boolean> {
  const { creatorId, igUserId, recipientId, rule, encryptedAccessToken, igUsername, commentText = '' } = params;
  const sendDmStep = rule.flow.find(step => step.type === 'SEND_DM' && step.role !== 'PRE_DM');
  if (!sendDmStep?.content) {
    logger.warn(`⚠️ Follow check for rule ${rule._id} skipped — no primary SEND_DM step with content`);
    return false;
  }

  const accessToken = decryptToken(encryptedAccessToken);
  // Instagram can take a few seconds to expose a newly-created follow. Retry the
  // status check briefly so the confirmation button does not report a false
  // negative immediately after the user follows.
  let followsCreator = false;
  const maxAttempts = 5;
  for (let attempt = 0; attempt < maxAttempts && !followsCreator; attempt += 1) {
    followsCreator = await checkFollowerRelationship(igUserId, recipientId, accessToken);
    logger.info(`🔎 Follow check attempt ${attempt + 1}/${maxAttempts} for ${recipientId} (rule ${rule._id}): ${followsCreator}`);
    if (!followsCreator && attempt < maxAttempts - 1) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  if (followsCreator && rule.preDms?.some((item) => item.type === 'EMAIL')) {
    for (const [index, preDm] of rule.preDms.entries()) {
      await queueCommentDM({
        creatorId,
        igUserId,
        recipientId,
        rule,
        message: preDm.message,
        commentText,
        jobId: `${crypto.randomBytes(16).toString('hex')}:pre:${index}`,
      });
    }
    logger.info(`📧 Email collection requested after follow confirmation for ${recipientId}`);
    return true;
  }

  const primaryButtons = resolvePrimaryButtons(rule);
  const jobId = crypto.randomBytes(16).toString('hex');
  await queueCommentDM({
    creatorId,
    igUserId,
    recipientId,
    rule,
    message: followsCreator ? sendDmStep.content : FOLLOW_RETRY_MESSAGE,
    ...(followsCreator && sendDmStep.attachment ? { attachmentUrl: sendDmStep.attachment } : {}),
    commentText,
    jobId,
    buttons: followsCreator
      ? primaryButtons
      : igUsername
        ? followButtons(rule._id.toString(), igUsername)
        : undefined,
  });
  logger.info(`${followsCreator ? '✅ Follow confirmed; primary DM' : '⏭️ Follow still missing; reminder sent'} for ${recipientId}`);
  return followsCreator;
}

async function handleFollowPostback(
  creatorId: string,
  igUserId: string,
  msg: DMMessage,
  encryptedAccessToken?: string,
  igUsername?: string,
): Promise<void> {
  const openingMatch = msg.postback?.payload.match(/^OPENING_RESOURCE:([a-f0-9]{24})$/i);
  if (openingMatch) {
    const rule = await Automation.findOne({ _id: openingMatch[1], creatorId, instagramUserId: igUserId, isActive: true });
    if (!rule) return;
    const sendDmStep = rule.flow.find((step) => step.type === 'SEND_DM' && step.role !== 'PRE_DM');
    if (!sendDmStep?.content) return;

    const openingFollowStep = rule.flow.find((step) => step.type === 'CHECK_FOLLOW');
    if (openingFollowStep) {
      const followsCreator = encryptedAccessToken
        ? await checkFollowerRelationship(igUserId, msg.sender.id, decryptToken(encryptedAccessToken))
        : false;
      if (!followGateAllowsDelivery({ hasFollowStep: true, hasAccessToken: Boolean(encryptedAccessToken), followsCreator })) {
        await queueCommentDM({
          creatorId, igUserId, recipientId: msg.sender.id, rule,
          message: FOLLOW_PROMPT_MESSAGE, commentText: msg.postback?.title || '',
          jobId: crypto.randomBytes(16).toString('hex'),
          buttons: igUsername ? followButtons(rule._id.toString(), igUsername) : undefined,
        });
        logger.info(`Follow gate: opening-button resource withheld for ${msg.sender.id} until follow is verified`);
        return;
      }
    }

    await queueCommentDM({
      creatorId,
      igUserId,
      recipientId: msg.sender.id,
      rule,
      message: sendDmStep.content,
      attachmentUrl: sendDmStep.attachment,
      commentText: msg.postback?.title || '',
      jobId: crypto.randomBytes(16).toString('hex'),
      buttons: resolvePrimaryButtons(rule),
    });
    logger.info(`✅ Opening button "${msg.postback?.title || ''}" tapped; primary DM queued for ${msg.sender.id}`);
    return;
  }

  if (msg.postback?.payload?.startsWith('CTA_TEXT:')) {
    logger.info(`📩 CTA text button tapped by ${msg.sender.id}: "${msg.postback?.title || msg.postback.payload.slice(9)}"`);
    return;
  }

  const match = msg.postback?.payload.match(/^FOLLOW_CHECK:([a-f0-9]{24})$/i);
  if (!match) {
    logger.warn(`⚠️ Unrecognized postback payload from ${msg.sender.id}: "${msg.postback?.payload}"`);
    return;
  }
  if (!encryptedAccessToken) {
    logger.warn(`⚠️ Follow check skipped for ${msg.sender.id} — missing access token for creator ${creatorId}`);
    return;
  }

  const rule = await Automation.findOne({ _id: match[1], creatorId, instagramUserId: igUserId, isActive: true });
  if (!rule) {
    logger.warn(`⚠️ Follow check skipped for ${msg.sender.id} — active rule ${match[1]} not found for igUserId ${igUserId}`);
    return;
  }

  await retryFollowCheckAndDeliver({
    creatorId,
    igUserId,
    recipientId: msg.sender.id,
    rule,
    encryptedAccessToken,
    igUsername,
    commentText: msg.postback?.title || '',
  });
}

async function handleDM(creatorId: string, igUserId: string, msg: DMMessage, encryptedAccessToken?: string, igUsername?: string): Promise<void> {
  const fromId = msg.sender.id;
  const messageText = msg.message?.text!;
  const messageId = msg.message?.mid || crypto.randomBytes(8).toString('hex');

  await AnalyticsEvent.create({
    creatorId,
    eventType: 'dm_received',
    metadata: { messageId, from: fromId, text: messageText },
    timestamp: new Date(),
  });

  // Retry follow-check when a user replies "Already followed" / "Followed" as text
  // (e.g. if they typed it or Instagram delivered the button tap as a message instead of a postback).
  if (encryptedAccessToken && isAlreadyFollowedReply(messageText)) {
    const recentFollowLog = await DMLog.findOne({
      creatorId,
      instagramUserId: fromId,
      status: { $in: ['queued', 'sent'] },
      messageText: { $in: [FOLLOW_PROMPT_MESSAGE, FOLLOW_RETRY_MESSAGE] },
    }).sort({ createdAt: -1 }).select('automationRuleId');

    let pendingFollowRule = recentFollowLog?.automationRuleId
      ? await Automation.findOne({ _id: recentFollowLog.automationRuleId, creatorId, instagramUserId: igUserId, isActive: true })
      : null;

    if (!pendingFollowRule) {
      const lead = await Lead.findOne({ creatorId, instagramUserId: fromId }).select('automationRuleId');
      if (lead?.automationRuleId) {
        pendingFollowRule = await Automation.findOne({ _id: lead.automationRuleId, creatorId, instagramUserId: igUserId, isActive: true });
      }
    }

    if (pendingFollowRule?.flow.some((step) => step.type === 'CHECK_FOLLOW')) {
      const sendDmStep = pendingFollowRule.flow.find((step) => step.type === 'SEND_DM' && step.role !== 'PRE_DM');
      const alreadyDelivered = sendDmStep?.content
        ? await DMLog.exists({
            creatorId,
            automationRuleId: pendingFollowRule._id,
            instagramUserId: fromId,
            messageText: sendDmStep.content,
            status: { $in: ['queued', 'sent'] },
          })
        : false;
      if (!alreadyDelivered) {
        await retryFollowCheckAndDeliver({
          creatorId,
          igUserId,
          recipientId: fromId,
          rule: pendingFollowRule,
          encryptedAccessToken,
          igUsername,
          commentText: messageText,
        });
        return;
      }
    }
  }

  // Email-collection flows ask the recipient to reply with an address. Save a
  // valid reply to the creator's lead even when it is not itself an automation
  // keyword, so the request is useful rather than just cosmetic.
  const emailMatch = String(messageText || '').match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0]?.toLowerCase();
  if (emailMatch) {
    const existingLead = await Lead.exists({ creatorId, instagramUserId: fromId });
    if (!existingLead) await assertUsageAvailable(creatorId, 'leads');
    const lead = await Lead.findOneAndUpdate(
      { creatorId, instagramUserId: fromId },
      { $set: { email: emailMatch }, $setOnInsert: { creatorId, instagramUserId: fromId, username: 'Unknown', source: 'manual' } },
      { upsert: true, new: true, setDefaultsOnInsert: true },
    );
    let pendingRule = lead?.automationRuleId
      ? await Automation.findOne({ _id: lead.automationRuleId, creatorId, instagramUserId: igUserId, isActive: true })
      : null;
    // Recover conversations created before the lead was linked to its rule.
    // The email pre-DM already has the automationRuleId in DMLog.
    if (!pendingRule) {
      const recentEmailDm = await DMLog.findOne({
        creatorId,
        instagramUserId: fromId,
        status: 'sent',
        createdAt: { $gte: new Date(Date.now() - AUTOMATION_COOLDOWN_MINUTES * 60 * 1000) },
      }).sort({ createdAt: -1 }).select('automationRuleId');
      if (recentEmailDm?.automationRuleId) {
        pendingRule = await Automation.findOne({ _id: recentEmailDm.automationRuleId, creatorId, instagramUserId: igUserId, isActive: true });
      }
    }
    if (pendingRule?.preDms?.some((item) => item.type === 'EMAIL')) {
      await queuePrimaryAfterEmail({ creatorId, igUserId, recipientId: fromId, rule: pendingRule });
      return;
    }
    logger.info(`No pending email automation found for Instagram user ${fromId}`);
  }

  const rules = await Automation.find({ creatorId, instagramUserId: igUserId, isActive: true, 'trigger.type': 'DM' });
  logger.info(`🔍 Found ${rules.length} active DM automation(s) for creator ${creatorId}`);

  let matchedRule = false;
  for (const rule of rules) {
    if (!matchesKeyword(messageText, rule.trigger.keywords)) {
      logger.info(`⏭️ Skipping rule ${rule._id} — keyword not matched`);
      continue;
    }
    matchedRule = true;

      const recentDM = await DMLog.exists({
        creatorId,
        automationRuleId: rule._id,
        instagramUserId: fromId,
        status: { $in: ['queued', 'sent'] },
        createdAt: { $gte: new Date(Date.now() - AUTOMATION_COOLDOWN_MINUTES * 60 * 1000) },
      });
      if (recentDM && !bypassesCoolingPeriod(fromId)) {
        logger.info(`⏭️ Skipping rule ${rule._id} — user ${fromId} is in cooldown`);
        continue;
    }

    const sendDmStep = rule.flow.find(step => step.type === 'SEND_DM');
    if (!sendDmStep || !sendDmStep.content) {
      logger.warn(`⚠️ Rule ${rule._id} has no SEND_DM step with content — skipping`);
      continue;
    }

    let messageToSend = sendDmStep.content;
    const followStep = rule.flow.find(step => step.type === 'CHECK_FOLLOW');
    let followsCreator = !followStep;
    if (followStep) {
      followsCreator = encryptedAccessToken
        ? await checkFollowerRelationship(igUserId, fromId, decryptToken(encryptedAccessToken))
        : false;
      if (!followGateAllowsDelivery({ hasFollowStep: true, hasAccessToken: Boolean(encryptedAccessToken), followsCreator })) {
        followsCreator = false;
        messageToSend = FOLLOW_PROMPT_MESSAGE;
      }
    }

    const existingLead = await Lead.exists({ creatorId, instagramUserId: fromId });
    if (!existingLead) await assertUsageAvailable(creatorId, 'leads');
    await assertUsageAvailable(creatorId, 'dms');
    const lead = await Lead.findOneAndUpdate(
      { creatorId, instagramUserId: fromId },
      {
        $set: {
          automationRuleId: rule._id,
          commentText: messageText,
        },
        $setOnInsert: {
          creatorId, instagramUserId: fromId,
          username: 'Unknown', source: 'dm',
        },
      },
      { upsert: true, new: true }
    );

    const dmLog = await DMLog.create({
      creatorId, leadId: lead._id, automationRuleId: rule._id,
      instagramUserId: fromId, instagramUsername: 'Unknown',
      messageText: messageToSend, status: 'queued',
    });

      const primaryButtons = resolvePrimaryButtons(rule);

      const jobId = crypto.createHash('sha256').update(`${creatorId}:${rule._id}:${messageId}`).digest('hex');
      await DMJob.create({
        jobId,
        dmLogId: dmLog._id.toString(),
        creatorId, igUserId,
        recipientId: fromId,
        message: messageToSend,
        buttons: !followsCreator && igUsername ? followButtons(rule._id.toString(), igUsername) : primaryButtons,
        ...(followsCreator && sendDmStep.attachment ? { attachmentUrl: sendDmStep.attachment } : {}),
        automationRuleId: rule._id.toString(),
        nextAttemptAt: new Date(),
      });

      await DMLog.findByIdAndUpdate(dmLog._id, { jobId });
      logger.info(`📤 DM job ${jobId} queued for ${fromId} (rule ${rule._id})`);

    await AnalyticsEvent.create({
      creatorId, eventType: 'automation_triggered',
      automationRuleId: rule._id, leadId: lead._id,
      metadata: { keywords: rule.trigger.keywords, messageText },
      timestamp: new Date(),
    });
  }

  // AI Knowledge Base Fallback: only runs when NO keyword rule matched AND aiReplyEnabled === true
  if (!matchedRule && messageText.trim()) {
    const kb = await KnowledgeBase.findOne({ userId: creatorId, aiReplyEnabled: true }).lean();
    if (!kb) return;

    const recentLogs = await DMLog.find({
      creatorId,
      instagramUserId: fromId,
      status: { $in: ['queued', 'sent'] },
    })
      .sort({ createdAt: -1 })
      .limit(8)
      .select('messageText source')
      .lean();

    const history = recentLogs.reverse().map((log) => ({
      role: 'assistant' as const,
      text: log.messageText,
    }));

    const aiResult = await runKnowledgeBaseAgent({
      systemPrompt: kb.systemPrompt,
      facts: kb.facts || [],
      products: kb.products || [],
      history,
      message: messageText,
    });

    if (!aiResult.replyText || aiResult.provider === 'none') return;

    const buttons = aiResult.matchedProductUrl
      ? [
          {
            type: 'web_url' as const,
            title: (aiResult.matchedProductTitle || 'View Product').trim().slice(0, 20),
            url: aiResult.matchedProductUrl,
          },
        ]
      : undefined;

    const dmLog = await DMLog.create({
      creatorId,
      source: 'ai_agent',
      instagramUserId: fromId,
      instagramUsername: 'Unknown',
      messageText: aiResult.replyText,
      status: 'queued',
    });

    const jobId = crypto.createHash('sha256').update(`${creatorId}:ai_agent:${messageId}`).digest('hex');
    await DMJob.create({
      jobId,
      dmLogId: dmLog._id.toString(),
      creatorId,
      igUserId,
      recipientId: fromId,
      message: aiResult.replyText,
      buttons,
      automationRuleId: 'ai_agent',
      nextAttemptAt: new Date(),
    });

    await DMLog.findByIdAndUpdate(dmLog._id, { jobId });
    logger.info(`🤖 AI Agent (${aiResult.provider}) reply queued for ${fromId}${aiResult.matchedProductUrl ? ` with product button` : ''}`);
  }
}
