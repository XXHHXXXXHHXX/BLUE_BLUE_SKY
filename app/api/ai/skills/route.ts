/** AI Skill 管理 API：列表 / 启停
 *
 * Skill 是「按需加载的专长说明」，放在 `.data/skills/<name>/SKILL.md`（Agent Skills 标准）。
 * 注册中心每次请求重新扫描目录，改完文件刷新即生效（无需 reload）。
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

import { NextRequest, NextResponse } from 'next/server';
import { listSkills, setSkillEnabled, SKILLS_DIR, BUNDLED_SKILLS_DIR } from '../../../../src/server/ai/skillRegistry';

export async function GET() {
  try {
    const { skills, diagnostics } = listSkills();
    return NextResponse.json({
      success: true,
      skills,
      skillsDir: SKILLS_DIR,
      bundledSkillsDir: BUNDLED_SKILLS_DIR,
      diagnostics,
      enabledCount: skills.filter((s) => s.enabled).length,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : '读取技能失败';
    console.error('[AI Skills API] GET Error:', msg);
    return NextResponse.json({ success: false, message: msg }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = (await request.json()) as { name?: string; enabled?: boolean };
    if (!body.name || typeof body.enabled !== 'boolean') {
      return NextResponse.json({ success: false, message: '缺少 name 或 enabled' }, { status: 400 });
    }
    const { skills, diagnostics } = setSkillEnabled(body.name, body.enabled);
    return NextResponse.json({
      success: true,
      skills,
      diagnostics,
      enabledCount: skills.filter((s) => s.enabled).length,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : '更新技能失败';
    console.error('[AI Skills API] POST Error:', msg);
    return NextResponse.json({ success: false, message: msg }, { status: 500 });
  }
}
