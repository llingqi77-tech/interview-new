import type { InterviewFormat, RoleCard } from '../types.ts';

/**
 * 个人陈述顺序。
 * panel：只有候选人自我介绍。
 * lgd：真人（用户）先开始，然后才是 AI 候选人。
 */
export function buildOpeningOrder(
  cards: readonly Pick<RoleCard, 'id'>[],
  format: InterviewFormat,
  _random: () => number = Math.random,
): string[] {
  if (format === 'panel') return ['user'];
  const order = cards.map((card) => card.id).filter((id) => id.length > 0);
  return ['user', ...order];
}
