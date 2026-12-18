import type { ActivityInput } from './schema';

export const CAMPAIGN_PLATFORMS = ['INSTAGRAM', 'YOUTUBE', 'FACEBOOK', 'GOOGLE_REVIEW', 'X'] as const;
export type CampaignPlatform = (typeof CAMPAIGN_PLATFORMS)[number];

const YOUTUBE_PATHS = /^\/(watch$|shorts\/|live\/|playlist$|channel\/|c\/|user\/|@)/i;
/** Facebook paths that can bounce a visitor to another site or to a login page. */
const FACEBOOK_BLOCKED = /^\/(l\.php|flx|login|dialog|sharer|plugins|logout)/i;
/** X (Twitter): only a profile or a post. /i/…, /intent/…, /share … can redirect, so they are refused. */
const X_PATH = /^\/(?!(i|intent|share|login|logout|home|search|explore|settings|hashtag)(\/|$))[A-Za-z0-9_]{1,15}(\/status\/\d{1,25})?\/?$/i;

/**
 * Recognises the platform of a campaign link, or null when the link is not allowed.
 * These links are redirect targets of /c/:code, so only known hosts are accepted and
 * paths that work as redirectors (youtube.com/redirect, google.com/url …) are refused.
 */
export function detectPlatform(link: string): CampaignPlatform | null {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase().replace(/^(www|m|web)\./, '');
  const path = url.pathname;
  const hasPath = path.length > 1;

  switch (host) {
    case 'instagram.com':
    case 'instagr.am':
      return 'INSTAGRAM';
    case 'youtube.com':
      return YOUTUBE_PATHS.test(path) ? 'YOUTUBE' : null;
    case 'youtu.be':
      return hasPath ? 'YOUTUBE' : null;
    case 'facebook.com':
      return hasPath && !FACEBOOK_BLOCKED.test(path) ? 'FACEBOOK' : null;
    case 'fb.watch':
      return hasPath ? 'FACEBOOK' : null;
    case 'x.com':
    case 'twitter.com':
    case 'mobile.twitter.com':
    case 'mobile.x.com':
      return X_PATH.test(path) ? 'X' : null;
    case 'g.page':
    case 'maps.app.goo.gl':
      return hasPath ? 'GOOGLE_REVIEW' : null;
    case 'maps.google.com':
      return path === '/' || /^\/maps(\/|$)/.test(path) ? 'GOOGLE_REVIEW' : null;
    case 'search.google.com':
      return path === '/local/writereview' ? 'GOOGLE_REVIEW' : null;
    case 'google.com':
    case 'google.co.in':
      return /^\/maps(\/|$)/.test(path) ? 'GOOGLE_REVIEW' : null;
    default:
      return null;
  }
}

/** Platform of an already stored campaign (older rows are always Instagram). */
export function platformOf(link: string): CampaignPlatform {
  return detectPlatform(link) ?? 'INSTAGRAM';
}

/**
 * Google does not allow paid reviews (they are treated as fake reviews and removed),
 * so review campaigns never carry a reward or a budget.
 */
export const isRewardFree = (platform: CampaignPlatform): boolean => platform === 'GOOGLE_REVIEW';

export const NO_REVIEW_REWARD_MESSAGE =
  'Google does not allow paid reviews, so a Google review campaign cannot have a reward, budget or custom activities';

const DEFAULT_ACTIVITY: Record<CampaignPlatform, { title: string; instructions: string }> = {
  INSTAGRAM: {
    title: 'Engage with the reel',
    instructions: 'Open the reel, like / comment / share as the creator asks, then upload a screenshot as proof.',
  },
  YOUTUBE: {
    title: 'Watch the video',
    instructions: 'Open the video on YouTube, watch it, then upload a screenshot as proof.',
  },
  FACEBOOK: {
    title: 'Open the Facebook post',
    instructions: 'Open the post on Facebook, view it, then upload a screenshot as proof.',
  },
  X: {
    title: 'Open the post on X',
    instructions: 'Open the post on X (Twitter), like / repost / reply as the creator asks, then upload a screenshot as proof.',
  },
  GOOGLE_REVIEW: {
    title: 'Write a Google review',
    instructions:
      'Only review a place you have really used. Write your own honest opinion, good or bad, then upload a screenshot. No reward is paid for reviews.',
  },
};

/**
 * Paid task on Google campaigns that is NOT a review: the user visits the place and sends a photo.
 * The reward is for the visit only, so no one is paid to write a review.
 */
export function googleVisitActivity(rewardPaise: number): ActivityInput {
  return {
    type: 'CUSTOM',
    title: 'Visit the place and send a photo',
    instructions:
      'Go to the place and send a photo taken there (the name board or inside). You are paid for the visit. Writing a review is your free choice and is not paid.',
    rewardPaise,
    requiresEvidence: true,
    maxPerUser: 1,
  };
}

/** The single activity used by the simple campaign form. */
export function defaultActivity(platform: CampaignPlatform, rewardPaise: number): ActivityInput {
  return {
    type: 'CUSTOM',
    ...DEFAULT_ACTIVITY[platform],
    rewardPaise: isRewardFree(platform) ? 0 : rewardPaise,
    requiresEvidence: true,
    maxPerUser: 1,
  };
}
