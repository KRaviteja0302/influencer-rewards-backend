import type { ActivityInput } from './schema';

export const CAMPAIGN_PLATFORMS = ['INSTAGRAM', 'YOUTUBE', 'FACEBOOK', 'GOOGLE_REVIEW', 'X'] as const;
export type BuiltinPlatform = (typeof CAMPAIGN_PLATFORMS)[number];
/** A built-in app, or the key of an app the admin added in the panel (e.g. SNAPCHAT). */
export type CampaignPlatform = BuiltinPlatform | (string & {});
/** Campaign whose app was removed by the admin. */
export const OTHER_PLATFORM = 'OTHER';

export const isBuiltin = (p: string): p is BuiltinPlatform => (CAMPAIGN_PLATFORMS as readonly string[]).includes(p);

const BUILTIN_NAMES: Record<BuiltinPlatform, string> = {
  INSTAGRAM: 'Instagram',
  YOUTUBE: 'YouTube',
  FACEBOOK: 'Facebook',
  GOOGLE_REVIEW: 'Google review',
  X: 'X (Twitter)',
};

/** App added by the admin in the panel. Stored in system config `campaign.customPlatforms`. */
export interface CustomPlatform {
  key: string;
  name: string;
  domains: string[];
  enabled: boolean;
  feePaise: number;
  rewardPaise: number;
  instructions?: string;
}

// Kept in memory so links can be checked without a database call; refreshed when the admin saves.
let customPlatforms: CustomPlatform[] = [];
export function setCustomPlatforms(list: CustomPlatform[]) {
  customPlatforms = list;
}
export const getCustomPlatforms = (): CustomPlatform[] => customPlatforms;
export const findCustom = (key: string): CustomPlatform | undefined => customPlatforms.find((c) => c.key === key);

export function platformName(p: string): string {
  if (isBuiltin(p)) return BUILTIN_NAMES[p];
  return findCustom(p)?.name ?? 'Link';
}

/**
 * Links of admin-added apps: only on the saved websites, and never a link that carries another
 * address (…?url=https://…, /redirect, /out …), because the campaign link sends users there.
 */
const CUSTOM_BLOCKED_PATH = /(^|\/)(redirect|redir|url|out|away|exit|go|link|l\.php|r)(\/|\.php|$)/i;
function detectCustom(url: URL, host: string): string | null {
  const rest = decodeURIComponent(`${url.pathname}${url.search}`).toLowerCase();
  if (rest.includes('http:') || rest.includes('https:') || rest.includes('//') || CUSTOM_BLOCKED_PATH.test(url.pathname)) return null;
  for (const c of customPlatforms) {
    if (c.domains.some((d) => host === d || host.endsWith(`.${d}`))) return c.key;
  }
  return null;
}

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
      try {
        return detectCustom(url, host);
      } catch {
        return null; // bad % encoding
      }
  }
}

/** Platform of an already stored campaign. Old Instagram rows always match; a removed app shows as OTHER. */
export function platformOf(link: string): CampaignPlatform {
  return detectPlatform(link) ?? OTHER_PLATFORM;
}

/**
 * Google does not allow paid reviews (they are treated as fake reviews and removed),
 * so review campaigns never carry a reward or a budget.
 */
export const isRewardFree = (platform: CampaignPlatform): boolean => platform === 'GOOGLE_REVIEW';

export const NO_REVIEW_REWARD_MESSAGE =
  'Google does not allow paid reviews, so a Google review campaign cannot have a reward, budget or custom activities';

const DEFAULT_ACTIVITY: Record<BuiltinPlatform, { title: string; instructions: string }> = {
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
    ...(isBuiltin(platform)
      ? DEFAULT_ACTIVITY[platform]
      : {
          title: `Open the link on ${platformName(platform)}`,
          instructions:
            findCustom(platform)?.instructions ||
            `Open the link on ${platformName(platform)}, do what the creator asks, then upload a screenshot as proof.`,
        }),
    rewardPaise: isRewardFree(platform) ? 0 : rewardPaise,
    requiresEvidence: true,
    maxPerUser: 1,
  };
}
