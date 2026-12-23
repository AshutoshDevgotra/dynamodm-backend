import { commentMatchesTrigger, extractStoryReplyId, matchesKeyword } from './ruleEngine';

describe('extractStoryReplyId', () => {
  it('supports the reply_to story payload used by Instagram messaging webhooks', () => {
    expect(extractStoryReplyId({ mid: 'mid-123', reply_to: { story: { id: 'story-123' } } })).toBe('story-123');
  });

  it('supports story reply attachment payloads', () => {
    expect(extractStoryReplyId({ mid: 'mid-456', attachments: [{ type: 'story_reply', payload: { url: 'story-url' } }] })).toBe('story-url');
  });
});

describe('matchesKeyword', () => {
  it('matches case-insensitively with surrounding punctuation and whitespace', () => {
    expect(matchesKeyword('  ✨ FREE\u00A0GUIDE!!!  ', ['free guide'])).toBe(true);
  });

  it('matches comma-separated keywords supplied as one legacy value', () => {
    expect(matchesKeyword('Send me the guide', ['SIP, GUIDE'])).toBe(true);
  });

  it('ignores zero-width characters in comments', () => {
    expect(matchesKeyword('I want the G\u200Buide', ['guide'])).toBe(true);
  });

  it('does not match an unrelated keyword', () => {
    expect(matchesKeyword('I want the checklist', ['guide'])).toBe(false);
  });
});

import { followGateAllowsDelivery, FOLLOW_RETRY_MESSAGE, isAlreadyFollowedReply } from './ruleEngine';

describe('isAlreadyFollowedReply', () => {
  it('matches "Already followed" and common follow-confirmation text replies', () => {
    expect(isAlreadyFollowedReply('Already followed')).toBe(true);
    expect(isAlreadyFollowedReply('already followed!')).toBe(true);
    expect(isAlreadyFollowedReply('I already followed')).toBe(true);
    expect(isAlreadyFollowedReply('Followed')).toBe(true);
    expect(isAlreadyFollowedReply('I followed you')).toBe(true);
    expect(isAlreadyFollowedReply('Done!')).toBe(true);
  });

  it('does not match unrelated messages', () => {
    expect(isAlreadyFollowedReply('Send me the link')).toBe(false);
    expect(isAlreadyFollowedReply('price please')).toBe(false);
    expect(isAlreadyFollowedReply('')).toBe(false);
  });
});

describe('followGateAllowsDelivery', () => {
  it('allows delivery when there is no follow gate', () => {
    expect(followGateAllowsDelivery({ hasFollowStep: false, hasAccessToken: false })).toBe(true);
  });
  it('withholds resource from non-followers (button tap alone does not unlock)', () => {
    expect(followGateAllowsDelivery({ hasFollowStep: true, hasAccessToken: true, followsCreator: false })).toBe(false);
  });
  it('fails closed when access token is missing', () => {
    expect(followGateAllowsDelivery({ hasFollowStep: true, hasAccessToken: false, followsCreator: true })).toBe(false);
  });
  it('allows delivery only after verified follow', () => {
    expect(followGateAllowsDelivery({ hasFollowStep: true, hasAccessToken: true, followsCreator: true })).toBe(true);
  });
  it('retry copy does not accuse the user', () => {
    expect(FOLLOW_RETRY_MESSAGE).not.toMatch(/you have not followed/i);
    expect(FOLLOW_RETRY_MESSAGE).toMatch(/can't see your follow yet/i);
  });
});

describe('commentMatchesTrigger (any comment)', () => {
  it('fires for any comment when anyComment is on, even without trigger word', () => {
    expect(commentMatchesTrigger('nice reel!', { keywords: ['GUIDE'], anyComment: true })).toBe(true);
    expect(commentMatchesTrigger('🔥🔥', { keywords: [], anyComment: true })).toBe(true);
  });
  it('keeps exact keyword behaviour when anyComment is off', () => {
    expect(commentMatchesTrigger('nice reel!', { keywords: ['GUIDE'], anyComment: false })).toBe(false);
    expect(commentMatchesTrigger('GUIDE please', { keywords: ['GUIDE'] })).toBe(true);
  });
});
