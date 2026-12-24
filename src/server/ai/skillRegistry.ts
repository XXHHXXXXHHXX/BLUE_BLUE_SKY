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

/** 用户运行时新增的 skill 目录（.data 下，随部署数据走） */
export const SKILLS_DIR = path.join(process.cwd(), '.data', 'skills');
/** 随仓库发布的默认 skill 目录（版本可控，构建后仍在，不受 .data 软链/清空影响） */
export const BUNDLED_SKILLS_DIR = path.join(process.cwd(), 'skills');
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

/** 发现全部 skill（每次调用重新扫描，新增文件即时可见）
 *
 * 扫描两处并合并：仓库自带 `skills/`（默认发布）+ `.data/skills/`（用户运行时新增）。
 * 同名 skill 以后者（用户目录）优先，便于用户覆盖默认技能。
 */
function discoverSkills(): { skills: Skill[]; diagnostics: Array<{ message?: string }> } {
  if (!fs.existsSync(SKILLS_DIR)) {
    try {
      fs.mkdirSync(SKILLS_DIR, { recursive: true });
    } catch {
      /* 只读环境忽略 */
    }
  }
  const byName = new Map<string, Skill>();
  const diagnostics: Array<{ message?: string }> = [];
  // 先放默认（仓库 skills/），再放用户（.data/skills/）覆盖同名
  for (const dir of [BUNDLED_SKILLS_DIR, SKILLS_DIR]) {
    if (!fs.existsSync(dir)) continue;
    const res = loadSkillsFromDir({ dir, source: dir === BUNDLED_SKILLS_DIR ? 'bundled' : 'user' });
    for (const s of res.skills) byName.set(s.name, s);
    for (const d of res.diagnostics || []) diagnostics.push(d as { message?: string });
  }
  return { skills: [...byName.values()], diagnostics };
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
export function readSkillContent(
  name: string,
): { name: string; description: string; content: string; files: string[] } | null {
  const { skills } = discoverSkills();
  const target = skills.find((s) => s.name === name);
  if (!target) return null;
  try {
    let content = fs.readFileSync(target.filePath, 'utf-8');
    // 去掉 frontmatter（模型已知 name/description，正文才是指令）
    content = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
    content = clipSkillText(content);
    // 列出技能目录内的可读取文件，让模型知道有 references 等子文件可进一步 readSkill(file=...)
    const files = listSkillFiles(target.baseDir);
    return { name: target.name, description: target.description, content, files };
  } catch {
    return null;
  }
}

/** 单文件上限，避免把超大 skill 灌进上下文 */
const MAX_SKILL_BYTES = 60_000;
function clipSkillText(text: string): string {
  if (text.length > MAX_SKILL_BYTES) return text.slice(0, MAX_SKILL_BYTES) + '\n\n…（内容过长，已截断）';
  return text;
}

/** 列出技能目录内的相对文件路径（供模型知道有哪些 references 可读），最多 100 个 */
function listSkillFiles(baseDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 3 || out.length >= 100) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= 100) return;
      const full = path.join(dir, e.name);
      const lower = e.name.toLowerCase();
      if (e.isDirectory()) walk(full, depth + 1);
      else if (lower.endsWith('.md') || lower.endsWith('.json') || lower.endsWith('.yaml') || lower.endsWith('.yml') || lower.endsWith('.txt'))
        out.push(path.relative(baseDir, full).replace(/\\/g, '/'));
    }
  };
  walk(baseDir, 0);
  return out.filter((f) => f !== 'SKILL.md').sort();
}

/** 读取技能目录内的一个子文件（如 references/03-cpu.md）；带路径越界保护，找不到返回 null */
export function readSkillFile(
  name: string,
  relFile: string,
): { name: string; file: string; content: string } | null {
  const { skills } = discoverSkills();
  const target = skills.find((s) => s.name === name);
  if (!target) return null;
  const base = path.resolve(target.baseDir);
  const raw = String(relFile || '').replace(/\\/g, '/').trim();
  if (!raw || raw.includes('\0')) return null;
  const abs = path.resolve(base, raw.replace(/^\/+/, ''));
  // 越界保护：必须仍在技能目录内
  if (abs !== base && !abs.startsWith(base + path.sep)) return null;
  try {
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
    if (fs.statSync(abs).size > 2 * 1024 * 1024) return { name, file: raw, content: '（文件过大 >2MB，拒绝读取）' };
    const content = clipSkillText(fs.readFileSync(abs, 'utf-8'));
    return { name, file: raw, content };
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
