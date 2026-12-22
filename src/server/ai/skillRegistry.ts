/** AI Skill 注册中心
 *
 * Skill = 一个目录，内含 SKILL.md（YAML frontmatter: name / description，正文为具体指令），
 * 遵循 Agent Skills 标准（https://agentskills.io）。放在 `.data/skills/<name>/SKILL.md`。
 *
 * 与「插件」的区别：插件是一组可执行工具；skill 是一段按需加载的「专长说明」。
 * 运行时只把已启用 skill 的 name + description 注入 system prompt（不占上下文），
 * 模型判断任务匹配时才调用 readSkill 工具读取全文——AI 自主决定是否使用。
 *
 * 状态：`.data/ai-skill-state.json` 记录被禁用的 skill（默认全部启用，只记例外）。
 */
import fs from 'fs';
import path from 'path';
import { loadSkillsFromDir, type Skill } from '@earendil-works/pi-coding-agent';

export const SKILLS_DIR = path.join(process.cwd(), '.data', 'skills');
const DATA_DIR = path.join(process.cwd(), '.data');
const STATE_FILE = path.join(DATA_DIR, 'ai-skill-state.json');

interface SkillState {
  disabled: string[];
}

export interface SkillSummary {
  name: string;
  description: string;
  /** SKILL.md 绝对路径（仅供管理面板展示参考） */
  filePath: string;
  enabled: boolean;
  /** 校验/加载告警 */
  error?: string;
}

function loadState(): SkillState {
  try {
    if (!fs.existsSync(STATE_FILE)) return { disabled: [] };
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
    return { disabled: Array.isArray(raw?.disabled) ? raw.disabled.filter((v: unknown) => typeof v === 'string') : [] };
  } catch {
    return { disabled: [] };
  }
}

function saveState(state: SkillState) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${STATE_FILE}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, STATE_FILE);
}

/** 发现 `.data/skills` 下全部 skill（每次调用重新扫描，新增文件即时可见） */
function discoverSkills(): { skills: Skill[]; diagnostics: Array<{ message?: string }> } {
  if (!fs.existsSync(SKILLS_DIR)) {
    try {
      fs.mkdirSync(SKILLS_DIR, { recursive: true });
    } catch {
      /* 只读环境忽略 */
    }
    return { skills: [], diagnostics: [] };
  }
  const res = loadSkillsFromDir({ dir: SKILLS_DIR, source: 'bluesky' });
  return { skills: res.skills, diagnostics: (res.diagnostics || []) as Array<{ message?: string }> };
}

/** 管理面板用：全部 skill + 启停状态 */
export function listSkills(): { skills: SkillSummary[]; diagnostics: string[] } {
  const { skills, diagnostics } = discoverSkills();
  const disabled = new Set(loadState().disabled);
  return {
    skills: skills
      .map((s) => ({
        name: s.name,
        description: s.description,
        filePath: s.filePath,
        enabled: !disabled.has(s.name),
      }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    diagnostics: diagnostics.map((d) => String(d?.message || d)).filter(Boolean),
  };
}

/** 启用/禁用某个 skill（按 name） */
export function setSkillEnabled(name: string, enabled: boolean): ReturnType<typeof listSkills> {
  const state = loadState();
  const set = new Set(state.disabled);
  if (enabled) set.delete(name);
  else set.add(name);
  saveState({ disabled: Array.from(set) });
  return listSkills();
}

/** 运行时就绪的已启用 skill（用于注入 system prompt） */
export function getEnabledSkills(): Skill[] {
  const { skills } = discoverSkills();
  const disabled = new Set(loadState().disabled);
  return skills.filter((s) => !disabled.has(s.name));
}

/** 读取某 skill 的 SKILL.md 全文（readSkill 工具用）；找不到返回 null */
export function readSkillContent(name: string): { name: string; description: string; content: string } | null {
  const { skills } = discoverSkills();
  const target = skills.find((s) => s.name === name);
  if (!target) return null;
  try {
    let content = fs.readFileSync(target.filePath, 'utf-8');
    // 去掉 frontmatter（模型已知 name/description，正文才是指令）
    content = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
    // 单文件上限，避免把超大 skill 灌进上下文
    const MAX = 60_000;
    if (content.length > MAX) content = content.slice(0, MAX) + '\n\n…（skill 内容过长，已截断）';
    return { name: target.name, description: target.description, content };
  } catch {
    return null;
  }
}

/** 组装注入 system prompt 的 skill 清单（只放 name+description，正文按需 readSkill 读取）
 *
 * 用 readSkill 工具加载全文，而不是默认的 read/bash（蓝天文件工具受工作区沙箱限制，
 * skill 目录在沙箱外，只能用专门的 readSkill 工具读）。
 */
export function formatSkillsForSystemPrompt(skills: Skill[]): string {
  if (!skills.length) return '';
  const lines = [
    '',
    '',
    '你还可以使用以下「技能（skill）」。技能是针对特定任务的详细操作指南：当用户任务与某技能的描述匹配时，',
    '先调用 readSkill 工具（参数 name 为技能名）读取该技能的完整指令，再严格按其中的步骤执行；不匹配则不要加载。',
    '',
    '<available_skills>',
  ];
  for (const s of skills) {
    lines.push('  <skill>');
    lines.push(`    <name>${escapeXml(s.name)}</name>`);
    lines.push(`    <description>${escapeXml(s.description)}</description>`);
    lines.push('  </skill>');
  }
  lines.push('</available_skills>');
  return lines.join('\n');
}

function escapeXml(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
