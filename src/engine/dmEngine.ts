import { DMLog } from '../models/DMLog';
import { Automation } from '../models/AutomationRule';
import { AnalyticsEvent } from '../models/AnalyticsEvent';
import { CreatorAccount } from '../models/CreatorAccount';
import { decryptToken } from '../modules/oauth/instagram';
import { isInstagramSessionInvalidated, privateReplyToComment, sendDM } from '../lib/instagram';
import { logger } from '../utils/logger';

interface DMJobData {
  dmLogId: string;
  creatorId: string;
  igUserId: string;
  recipientId: string;
  commentId?: string;
  message: string;
  buttons?: { type: 'web_url' | 'postback'; title: string; url?: string; payload?: string }[];
  ctaLink?: string;
  attachmentUrl?: string;
  automationRuleId: string;
}

export async function sendInstagramDM(data: DMJobData): Promise<void> {
  const { dmLogId, creatorId, igUserId, recipientId, commentId, message, ctaLink, buttons, attachmentUrl, automationRuleId } = data;

  logger.info(`📤 sendInstagramDM called`, {
    dmLogId, creatorId, igUserId, recipientId, automationRuleId,
    messagePreview: message.slice(0, 100),
  });

  // Resolve the Instagram account: for AI agent fallback replies there is no
  // AutomationRule document, so look up the creator's connected account directly.
  const isAiAgentReply = automationRuleId === 'ai_agent';
  let account: any = null;
  if (isAiAgentReply) {
    account = await CreatorAccount.findOne({
      userId: creatorId,
      isConnected: true,
      ...(igUserId ? { igUserId } : {}),
    }).select('+igAccessToken');
  } else {
    const automation = await Automation.findById(automationRuleId).select('instagramAccountId instagramUserId');
    if (!automation?.instagramAccountId) {
      logger.error(`❌ Automation ${automationRuleId} has no Instagram account binding`);
      throw new Error('Automation not bound to an Instagram account.');
    }

    // Use the automation's specific Instagram account, not just any connected account
    account = await CreatorAccount.findOne({
      _id: automation.instagramAccountId,
      userId: creatorId,
      isConnected: true,
      igUserId: automation.instagramUserId || igUserId,
    }).select('+igAccessToken');
  }

  if (!account?.igAccessToken || !(account.igUserId || igUserId)) {
    logger.error(`❌ Instagram account not found or not connected for creator ${creatorId}`);
    const reconnectError = new Error('Automation Instagram account not connected or token missing.');
    (reconnectError as any).requiresReconnect = true;
    throw reconnectError;
  }

  const senderIgUserId = account.igUserId || igUserId;
  const accessToken = decryptToken(account.igAccessToken);
  logger.info(`🔑 Token decrypted for Instagram account ${account.igUsername || account.igUserId}`);

  // Only append ctaLink as plain text when there are no interactive buttons.
  // When buttons are present the URL lives inside the button payload —
  // appending it to the message body causes Instagram to send plain text
  // instead of the button template.
  let messageText = message;
  if (ctaLink && !buttons?.length) messageText += `\n\n${ctaLink}`;

  logger.info(`📡 Sending DM via Instagram API`, {
    igUserId: account.igUserId,
    recipientId,
    messageLength: messageText.length,
  });

  try {
    if (commentId) {
      try {
        await privateReplyToComment(senderIgUserId, commentId, messageText, accessToken, buttons, attachmentUrl);
      } catch (error) {
        if (!buttons?.length || isInstagramSessionInvalidated(error)) throw error;
        // If private reply by commentId with template fails, attempt direct sendDM to recipientId
        let sentDirect = false;
        if (recipientId) {
          try {
            await sendDM(senderIgUserId, recipientId, messageText, accessToken, buttons, attachmentUrl);
            sentDirect = true;
            logger.info('Private reply failed with template, but direct sendDM with buttons succeeded', { recipientId });
          } catch (directErr) {
            logger.warn('Direct sendDM with buttons also failed', { recipientId, error: (directErr as Error)?.message });
          }
        }
        if (!sentDirect) {
          logger.warn('Interactive reply with buttons failed; sending the plain-text fallback with link.', {
            commentId,
            recipientId,
            error: (error as Error)?.message,
          });
          const buttonLinks = buttons
            .filter((button) => button.type === 'web_url' && button.url)
            .map((button) => `👉 ${button.title}: ${button.url}`)
            .join('\n');
          await privateReplyToComment(
            senderIgUserId,
            commentId,
            buttonLinks ? `${messageText}\n\n${buttonLinks}` : messageText,
            accessToken,
          );
        }
      }
    } else {
      try {
        await sendDM(senderIgUserId, recipientId, messageText, accessToken, buttons, attachmentUrl);
      } catch (error) {
        if (!buttons?.length || isInstagramSessionInvalidated(error)) throw error;
        logger.warn('Interactive DM with buttons failed; sending plain-text fallback.', {
          recipientId,
          error: (error as Error)?.message,
        });
        const buttonLinks = buttons
          .filter((button) => button.type === 'web_url' && button.url)
          .map((button) => `👉 ${button.title}: ${button.url}`)
          .join('\n');
        await sendDM(
          senderIgUserId,
          recipientId,
          buttonLinks ? `${messageText}\n\n${buttonLinks}` : messageText,
          accessToken,
        );
      }
    }

    logger.info(`✅ DM sent successfully to ${recipientId}`);

    await DMLog.findByIdAndUpdate(dmLogId, { status: 'sent', sentAt: new Date() });
    if (!isAiAgentReply) {
      await Automation.findByIdAndUpdate(automationRuleId, { $inc: { 'stats.dmSentCount': 1 } });
    }

    await AnalyticsEvent.create({
      creatorId, eventType: 'dm_sent',
      ...(isAiAgentReply ? {} : { automationRuleId }),
      metadata: { recipientId, ...(isAiAgentReply ? { source: 'ai_agent' } : {}) },
      timestamp: new Date(),
    });

    logger.info(`✅ DM successfully sent to ${recipientId}`);
  } catch (err: unknown) {
    const error = err as any;
    const errorMessage = error?.message || 'Unknown error';
    const httpStatus = error?.status;

    if (isInstagramSessionInvalidated(error)) {
      await CreatorAccount.findOneAndUpdate(
        { userId: creatorId },
        {
          $set: {
            isConnected: false,
            reconnectRequired: true,
            reconnectReason: 'Instagram session expired or was invalidated. Reconnect your Instagram account to resume automations.',
          },
          $unset: { igAccessToken: '', igTokenExpiresAt: '' },
        },
      );
      logger.warn('Instagram session invalidated; reconnect is required.', { creatorId });
      error.requiresReconnect = true;
    }

    logger.error(`❌ DM send failed`, {
      recipientId,
      httpStatus,
      errorMessage,
    });

    await DMLog.findByIdAndUpdate(dmLogId, {
      status: 'failed',
      errorMessage: `[${httpStatus}] ${errorMessage}`,
      $inc: { retryCount: 1 },
    });

    await AnalyticsEvent.create({
      creatorId, eventType: 'dm_failed',
      automationRuleId,
      metadata: { recipientId, error: errorMessage },
      timestamp: new Date(),
    });

    throw err; // MongoDB worker records the failure and schedules a retry
  }
}

