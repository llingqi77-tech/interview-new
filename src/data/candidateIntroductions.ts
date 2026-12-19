import type { RoleCard } from '../types.ts';

/** Product-approved scripts. Only the INTRO stage reads these texts. */
export const CANDIDATE_INTRODUCTIONS = [
  {
    name: '顾南', school: '理工类强校', major: '工业工程',
    text: '大家好，我是顾南，来自理工类强校工业工程专业。我有一段为期 6 个月的实习，主要参与流程优化与项目落地工作。在校期间，我参与学科竞赛，擅长数据分析、逻辑拆解，习惯用工程思维梳理问题，注重方案落地，期待和大家交流。',
  },
  {
    name: '罗一鸣', school: '211 院校', major: '社会学',
    text: '大家好，我是罗一鸣，211 院校社会学专业。我有一段暑期实习，负责调研、用户访谈和资料整理。在校期间我参与社会调研项目，擅长洞察用户需求、梳理信息，沟通和文本归纳能力较强，愿意倾听不同观点，配合团队推进讨论。',
  },
  {
    name: '白露', school: '财经类强校', major: '工商管理',
    text: '大家好，我是白露，来自财经类强校工商管理专业。我有一段实习经历，实习转正评估为 A，负责业务协调与数据复盘。在校参与商赛，熟悉基础商业逻辑，擅长统筹分工、对齐目标，做事细心，能够配合团队推进任务。',
  },
] as const;

/** Keep the displayed identity consistent with the script; discussion behavior stays on the role. */
export function withCandidateIntroductionPresets(roles: RoleCard[]): RoleCard[] {
  return roles.map((role, index): RoleCard => {
    const preset = CANDIDATE_INTRODUCTIONS[index];
    if (!preset) return role;
    return {...role, name:preset.name, background:{
      education:role.background?.education ?? '本科',
      internship:role.background?.internship ?? '相关岗位实习',
      school:preset.school, major:preset.major,
    }};
  });
}
