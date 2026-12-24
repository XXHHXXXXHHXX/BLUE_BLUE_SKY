/** Skill 注册中心单测（node:test，零依赖）：临时目录造 skill，验证发现/启停/注入/读取 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// skillRegistry 用 process.cwd()/.data 定位，测试里切到一个临时工作目录
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'skillreg-'));
process.chdir(tmpRoot);

const mod = await import('../src/server/ai/skillRegistry.ts');
const { listSkills, setSkillEnabled, getEnabledSkills, readSkillContent, readSkillFile, formatSkillsForSystemPrompt, SKILLS_DIR } = mod;

function writeSkill(name, description, body) {
  const dir = path.join(SKILLS_DIR, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: "${description}"\n---\n\n${body}`);
}

test('发现 skill：读取 name/description，默认全部启用', () => {
  writeSkill('figure-guide', '画图前先剖析数据再选图', '# 正文\n先 profileData 再选图。');
  const { skills } = listSkills();
  const s = skills.find((x) => x.name === 'figure-guide');
  assert.ok(s, '应发现 figure-guide');
  assert.equal(s.enabled, true);
  assert.match(s.description, /剖析数据/);
});

test('禁用后不再出现在 getEnabledSkills、readSkillContent 读正文', () => {
  writeSkill('tmp-skill', '临时技能', '# 指令\n做某事');
  setSkillEnabled('tmp-skill', false);
  const enabledNames = getEnabledSkills().map((s) => s.name);
  assert.ok(!enabledNames.includes('tmp-skill'), '禁用后不应在启用列表里');
  // 重新启用
  setSkillEnabled('tmp-skill', true);
  assert.ok(getEnabledSkills().map((s) => s.name).includes('tmp-skill'));
});

test('readSkillContent 去掉 frontmatter、返回正文', () => {
  writeSkill('body-skill', '读正文', '# 步骤一\n做 A；步骤二：做 B。');
  const c = readSkillContent('body-skill');
  assert.ok(c);
  assert.ok(!c.content.includes('---'), 'frontmatter 应被剥离');
  assert.match(c.content, /步骤一/);
});

test('readSkillContent 不存在返回 null', () => {
  assert.equal(readSkillContent('nope'), null);
});

test('formatSkillsForSystemPrompt：含 available_skills 与 readSkill 提示、转义', () => {
  writeSkill('xss-skill', '包含 <特殊> 字符', 'body');
  const txt = formatSkillsForSystemPrompt(getEnabledSkills());
  assert.match(txt, /<available_skills>/);
  assert.match(txt, /readSkill/);
  assert.match(txt, /&lt;特殊&gt;/, 'XML 应转义');
});

test('空技能列表返回空串', () => {
  // 清空 skills 目录
  for (const d of fs.readdirSync(SKILLS_DIR)) fs.rmSync(path.join(SKILLS_DIR, d), { recursive: true, force: true });
  assert.equal(formatSkillsForSystemPrompt(getEnabledSkills()), '');
});

test('readSkillContent 返回 files 清单（列出 references 子文件，排除 SKILL.md）', () => {
  const dir = path.join(SKILLS_DIR, 'with-refs');
  fs.mkdirSync(path.join(dir, 'references'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: with-refs\ndescription: "带引用"\n---\n正文');
  fs.writeFileSync(path.join(dir, 'references', 'a.md'), '# A');
  fs.writeFileSync(path.join(dir, 'references', 'b.md'), '# B');
  const c = readSkillContent('with-refs');
  assert.ok(c);
  assert.ok(c.files.includes('references/a.md'));
  assert.ok(c.files.includes('references/b.md'));
  assert.ok(!c.files.includes('SKILL.md'));
});

test('readSkillFile 读取子文件内容', () => {
  const dir = path.join(SKILLS_DIR, 'fr');
  fs.mkdirSync(path.join(dir, 'references'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: fr\ndescription: "x"\n---\n正文');
  fs.writeFileSync(path.join(dir, 'references', 'cpu.md'), '# CPU 章节\nUSE 方法');
  const sub = readSkillFile('fr', 'references/cpu.md');
  assert.ok(sub);
  assert.equal(sub.file, 'references/cpu.md');
  assert.match(sub.content, /USE 方法/);
});

test('readSkillFile 越界保护：../ 不能读到技能目录外', () => {
  const dir = path.join(SKILLS_DIR, 'escape');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: escape\ndescription: "x"\n---\n正文');
  // 技能目录外造一个文件
  fs.writeFileSync(path.join(SKILLS_DIR, 'secret.txt'), 'SECRET');
  assert.equal(readSkillFile('escape', '../../secret.txt'), null, '应拒绝越界');
  assert.equal(readSkillFile('escape', '../secret.txt'), null, '应拒绝越界');
  assert.equal(readSkillFile('escape', 'nonexistent.md'), null);
});
