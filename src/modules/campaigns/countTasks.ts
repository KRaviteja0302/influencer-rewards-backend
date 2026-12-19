import { CONFIG_DEFAULTS, getConfig } from '../../services/systemConfig';
import type { ActivityInput } from './schema';
import { ApiError } from '../../utils/ApiError';
import { getFees, platformFeeOn } from './fees';
import type { CampaignPlatform } from './platform';

/**
 * Count-based campaigns: the influencer picks a task and how many people (e.g. 100 likes).
 * One link = `size` people for the app's price per link (e.g. 50 likes = ₹20); up to `maxPacks` times. The platform fee is
 * taken out first and the rest is shared by the users, so a campaign never pays out more than its price.
 */
export const COUNT_TASKS = ['INSTAGRAM_LIKE', 'YOUTUBE_SHORT', 'YOUTUBE_LONG'] as const;
export type CountTask = (typeof COUNT_TASKS)[number];
export type CountTaskSetting = (typeof CONFIG_DEFAULTS)['campaign.countTasks'][CountTask];

export const TASK_PLATFORM: Record<CountTask, CampaignPlatform> = {
  INSTAGRAM_LIKE: 'INSTAGRAM',
  YOUTUBE_SHORT: 'YOUTUBE',
  YOUTUBE_LONG: 'YOUTUBE',
};

/** Shown to the influencer: task name and what the count means. */
export const TASK_LABELS: Record<CountTask, { name: string; unit: string }> = {
  INSTAGRAM_LIKE: { name: 'Likes', unit: 'likes' },
  YOUTUBE_SHORT: { name: 'Short video', unit: 'people' },
  YOUTUBE_LONG: { name: 'Long video', unit: 'people' },
};

/** The price is always the app's "Price per link" (campaign.feesPaise), so there is only one price to change. */
export async function getCountTasks(): Promise<Record<CountTask, CountTaskSetting>> {
  const [saved, fees] = await Promise.all([getConfig('campaign.countTasks'), getFees()]);
  const all = { ...CONFIG_DEFAULTS['campaign.countTasks'], ...saved };
  const out = {} as Record<CountTask, CountTaskSetting>;
  for (const t of COUNT_TASKS) out[t] = { ...all[t], pricePaise: fees[TASK_PLATFORM[t]] ?? 0 };
  return out;
}

/** Tasks switched on for this app. When any are on, the influencer must choose one with a count. */
export function enabledTasksFor(platform: CampaignPlatform, tasks: Record<CountTask, CountTaskSetting>): CountTask[] {
  return COUNT_TASKS.filter((t) => TASK_PLATFORM[t] === platform && tasks[t].enabled);
}

/** Counts the influencer can choose: 50, 100, 150 … (size × 1 … size × maxPacks). */
export function allowedCounts(s: CountTaskSetting): number[] {
  return Array.from({ length: s.maxPacks }, (_, i) => s.size * (i + 1));
}

/** Price for `count` people, or null when the count is not one of the allowed counts. */
export function countPricePaise(s: CountTaskSetting, count: number): number | null {
  if (count % s.size !== 0) return null;
  const packs = count / s.size;
  if (packs < 1 || packs > s.maxPacks) return null;
  return packs * s.pricePaise;
}

/** Platform fee inside the price for `count` people. A fixed fee is per link. */
export function countPlatformFee(s: CountTaskSetting, count: number, pricePaise: number, f: { type: 'FIXED' | 'PERCENT'; value: number }): number {
  return Number(platformFeeOn(BigInt(pricePaise), f.type === 'FIXED' ? { type: 'FIXED', value: Math.round((f.value * count) / s.size) } : f));
}

/** Price, platform fee and each user's share for `count` people. */
export async function countDeal(s: CountTaskSetting, count: number) {
  // A re-send after the admin changed the size pays the same share of a link.
  const pricePaise = countPricePaise(s, count) ?? Math.ceil((count * s.pricePaise) / s.size);
  const platformFeePaise = countPlatformFee(s, count, pricePaise, await getConfig('campaign.platformFee'));
  const rewardPaise = Math.floor((pricePaise - platformFeePaise) / count);
  if (rewardPaise < 1) throw ApiError.conflict('This cannot be posted right now because its price is set too low. Please contact support.', { reason: 'PRICE_TOO_LOW' });
  return { pricePaise, platformFeePaise, rewardPaise };
}

/** What each user does. `rewardPaise` is the user's share of the price. */
export function countTaskActivity(task: CountTask, s: CountTaskSetting, rewardPaise: number): ActivityInput {
  const m = s.watchMinutes ?? 15;
  const text: Record<CountTask, { title: string; instructions: string }> = {
    INSTAGRAM_LIKE: {
      title: 'Like the post',
      instructions: 'Open the post and like it. Then send a screenshot that shows your like.',
    },
    YOUTUBE_SHORT: {
      title: 'Watch the Short and comment',
      instructions: 'Open the Short, watch it fully and write a comment. Then send a screenshot that shows your comment.',
    },
    YOUTUBE_LONG: {
      title: `Like, comment and watch ${m} minutes`,
      instructions: `Open the video, like it, write a comment and watch at least ${m} minutes. Then send a screenshot that shows your like, your comment and the video time at ${m}:00 or later.`,
    },
  };
  return { type: 'CUSTOM', ...text[task], rewardPaise, requiresEvidence: true, maxPerUser: 1 };
}

/** "100 likes", "50 people (Short video)". */
export function targetLabel(task: string, count: number): string {
  const l = TASK_LABELS[task as CountTask];
  if (!l) return `${count}`;
  return task === 'INSTAGRAM_LIKE' ? `${count} likes` : `${count} people (${l.name})`;
}
