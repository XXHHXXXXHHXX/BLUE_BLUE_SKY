/** Skill 读取插件
 *
 * 让 AI 能按需加载 skill 的完整指令。system prompt 里只注入 skill 的 name+description
 * （见 skillRegistry.formatSkillsForSystemPrompt），模型判断任务匹配时才调 readSkill 读全文。
 *
 * readSkill 是服务端工具：skill 文件在 `.data/skills`（不在分析工作区沙箱内），
 * 不能用受沙箱限制的 readFile 读，所以单独提供一个只读 skill 目录的工具。
 */
import { z } from 'zod';
import type { AiPlugin } from './pluginTypes';
import { getEnabledSkills, readSkillContent, readSkillFile } from './skillRegistry';

export const skillPlugin: AiPlugin = {
  id: 'core.skill',
  name: '技能库',
  description: '按需加载已启用 skill 的详细指令（系统提示里已列出技能名与描述）',
  source: 'builtin',
  promptHint:
    '当用户任务与 system prompt 里 <available_skills> 中某个技能的 description 匹配时，' +
    '先调用 readSkill（参数 name=技能名）读取该技能全文，再严格遵循其中步骤；不匹配就不要加载。' +
    '若技能正文提到 references/ 等子文件，用 readSkill（name + file=相对路径）按需读取，不要一次性全读。',
  tools: [
    {
      name: 'readSkill',
      description:
        '读取指定技能（skill）的完整指令文本；或读取该技能目录内的某个子文件（如 references/03-cpu.md）。' +
        '技能名见 system prompt 的 <available_skills> 列表。不传 file 读 SKILL.md 正文，返回里会附带该技能可读的文件清单。',
      inputSchema: z.object({
        name: z.string().describe('技能名（available_skills 里的 name）'),
        file: z
          .string()
          .optional()
          .describe('可选：技能目录内的相对文件路径，如 "references/03-cpu.md"。不传则读取技能主文件 SKILL.md。'),
      }),
      execute: async (args) => {
        const name = String(args.name || '').trim();
        const file = typeof args.file === 'string' ? args.file.trim() : '';
        if (!name) return { error: '缺少 name' };
        // 只允许读取「已启用」的技能，禁用的一律不暴露
        const enabled = new Set(getEnabledSkills().map((s) => s.name));
        if (!enabled.has(name)) {
          return {
            error: `技能「${name}」不存在或已禁用`,
            available: [...enabled],
          };
        }
        if (file) {
          const sub = readSkillFile(name, file);
          if (!sub) {
            const skill = readSkillContent(name);
            return { error: `技能「${name}」下没有文件「${file}」`, availableFiles: skill?.files || [] };
          }
          return sub;
        }
        const skill = readSkillContent(name);
        if (!skill) return { error: `读取技能「${name}」失败` };
        return skill;
      },
    },
  ],
};
