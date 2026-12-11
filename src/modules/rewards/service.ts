import type { ActivityType, RewardRule } from '@prisma/client';
import { prisma } from '../../lib/prisma';
import { ApiError } from '../../utils/ApiError';
import { toNum } from '../../utils/response';
import { writeAudit, type AuditContext } from '../audit/service';
import type { UpdateRewardRuleBody } from './schema';

export function rewardRuleDTO(r: RewardRule) {
  return {
    id: r.id,
    activityType: r.activityType,
    defaultRewardPaise: toNum(r.defaultRewardPaise),
    minRewardPaise: toNum(r.minRewardPaise),
    maxRewardPaise: toNum(r.maxRewardPaise),
    requiresEvidence: r.requiresEvidence,
    isEnabled: r.isEnabled,
    updatedAt: r.updatedAt,
  };
}

export async function listRules() {
  const rows = await prisma.rewardRule.findMany({ orderBy: { activityType: 'asc' } });
  return rows.map(rewardRuleDTO);
}

export async function getRuleMap(): Promise<Map<ActivityType, RewardRule>> {
  const rows = await prisma.rewardRule.findMany();
  return new Map(rows.map((r) => [r.activityType, r]));
}

export interface ActivityRewardInput {
  type: ActivityType;
  rewardPaise: number;
  requiresEvidence?: boolean;
}

/**
 * Validates activity rewards against reward rules (pure; rules passed in).
 * Returns per-activity resolved `requiresEvidence` (rule default when not provided).
 */
export function validateActivitiesAgainstRules(activities: ActivityRewardInput[], rules: Map<ActivityType, RewardRule>): boolean[] {
  const errors: { path: string; message: string }[] = [];
  const resolved = activities.map((a, i) => {
    const rule = rules.get(a.type);
    if (!rule) {
      errors.push({ path: `activities.${i}.type`, message: `No reward rule configured for ${a.type}` });
      return a.requiresEvidence ?? true;
    }
    if (!rule.isEnabled) errors.push({ path: `activities.${i}.type`, message: `${a.type} activities are currently disabled` });
    const reward = BigInt(a.rewardPaise);
    if (reward < rule.minRewardPaise || reward > rule.maxRewardPaise) {
      errors.push({
        path: `activities.${i}.rewardPaise`,
        message: `Reward for ${a.type} must be between ${rule.minRewardPaise} and ${rule.maxRewardPaise} paise`,
      });
    }
    // If the rule requires evidence, the campaign cannot opt out of it.
    return rule.requiresEvidence ? true : (a.requiresEvidence ?? rule.requiresEvidence);
  });
  if (errors.length) throw ApiError.validation('Activity rewards do not satisfy reward rules', errors);
  return resolved;
}

export async function updateRule(type: ActivityType, body: UpdateRewardRuleBody, actor: AuditContext) {
  const before = await prisma.rewardRule.findUnique({ where: { activityType: type } });
  const data = {
    defaultRewardPaise: BigInt(body.defaultRewardPaise),
    minRewardPaise: BigInt(body.minRewardPaise),
    maxRewardPaise: BigInt(body.maxRewardPaise),
    requiresEvidence: body.requiresEvidence,
    isEnabled: body.isEnabled,
  };
  const after = await prisma.rewardRule.upsert({ where: { activityType: type }, create: { activityType: type, ...data }, update: data });
  await writeAudit(actor, {
    action: 'REWARD_RULE_UPDATED',
    entityType: 'REWARD_RULE',
    entityId: after.id,
    before: before ? rewardRuleDTO(before) : null,
    after: rewardRuleDTO(after),
  });
  return rewardRuleDTO(after);
}
