'use client';

/** 统一 Markdown 渲染器
 *
 * 为什么要单独抽出来：
 * 1. `react-markdown` 默认只解析 CommonMark，**不认 GFM 表格**（`| a | b |` + `|---|---|`），
 *    模型经常用表格给参数对照，未开启时整段会被当普通文本，用户看到一堆 `|---|`。
 *    → 统一挂 `remark-gfm`。
 * 2. 模型偶尔会把表头和数据分隔行写在同一行（如 `| 参数 | 取值 | 作用 | |---|---|---|`），
 *    这不是合法的 GFM 表格，插件也不会解析。→ 渲染前做一次轻量规范化，把它拆成两行。
 * 3. 之前每个渲染点各写一份 `ReactMarkdown` 配置，样式/行为容易漂移；这里统一。
 */
import { memo } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

/** 表格分隔行：允许 `|---|`、`| :--: |` 等 */
const SEPARATOR_CELL = /^:?-{2,}:?$/;

function cellsOf(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

function isSeparatorRow(line: string): boolean {
  const cells = cellsOf(line);
  return cells.length > 0 && cells.every((c) => SEPARATOR_CELL.test(c));
}

/** 是否是表格行（以 | 开头，且至少有两列） */
function isTableRow(line: string): boolean {
  const t = line.trim();
  return t.startsWith('|') && (t.match(/\|/g) || []).length >= 2;
}

/** 表头与分隔行挤在同一行时拆开：`| a | b | |---|---|` → 两行 */
function splitCombinedHeader(line: string): string[] {
  const trimmed = line.trim();
  if (isSeparatorRow(trimmed)) return [line];
  const match = trimmed.match(/^(.*?\|)\s*(\|[\s:|-]*\|)$/);
  if (!match) return [line];
  const [header, sep] = [match[1].trim(), match[2].trim()];
  // 前半段必须是「像表头」的行（至少两列且不是分隔行），后半段必须是合法分隔行
  if (!isSeparatorRow(sep) || isSeparatorRow(header) || cellsOf(header).length < 2) return [line];
  return [header, sep];
}

/** 一个表格块（连续的表行）做规范化：拆同行表头 + 补缺失分隔行 */
function normalizeTableBlock(block: string[]): string[] {
  const expanded: string[] = [];
  for (const line of block) expanded.push(...splitCombinedHeader(line));

  // 第一行是表头，第二行必须是分隔行；缺了就按表头列数补一条
  if (expanded.length >= 2 && !isSeparatorRow(expanded[1])) {
    const cols = Math.max(2, cellsOf(expanded[0]).length);
    expanded.splice(1, 0, '|' + Array(cols).fill('---').join(' | ') + '|');
  }
  return expanded;
}

/** 渲染前预处理：把模型常见的非标准表格写法修成合法 GFM 表格 */
export function prepareMarkdown(source: string): string {
  if (!source || !source.includes('|')) return source;
  const lines = source.split('\n');
  const out: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    // 收集连续的表行作为一块，块内统一切割，避免在表格中间插错分隔行
    if (!isTableRow(lines[i])) {
      out.push(lines[i]);
      continue;
    }
    const block: string[] = [];
    while (i < lines.length && isTableRow(lines[i])) {
      block.push(lines[i]);
      i++;
    }
    i--;
    out.push(...normalizeTableBlock(block));
  }
  return out.join('\n');
}

export interface MarkdownProps {
  content: string;
  className?: string;
  style?: React.CSSProperties;
}

/** 内层渲染器：用 memo 按 props 记忆化。
 *
 * 为什么必须 memo：页面里任何一次重渲染（流式输出、研究轮询、live store 更新）
 * 若让 react-markdown 重新生成 VDOM，历史消息里的**文本节点会被替换成新节点**；
 * 用户正在这些文本上拖选时，浏览器记录选区的锚点节点消失 → 选区回退到容器开头，
 * 表现为「我明明选的是下面几行，一瞬间上面一大片全被选中」。
 * memo 保证 content/className/style 不变时**不重渲染**，文本节点原封不动，选区稳定。 */
const MarkdownInner: React.FC<MarkdownProps> = ({ content, className, style }) => (
  <div className={className ?? 'ai-markdown'} style={style}>
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        p: ({ children }) => <p style={{ margin: '0 0 8px' }}>{children}</p>,
        ul: ({ children }) => <ul style={{ paddingLeft: 20, margin: '0 0 8px' }}>{children}</ul>,
        ol: ({ children }) => <ol style={{ paddingLeft: 20, margin: '0 0 8px' }}>{children}</ol>,
        li: ({ children }) => <li style={{ marginBottom: 4 }}>{children}</li>,
        h1: ({ children }) => <h1 style={{ fontSize: 18, margin: '0 0 8px' }}>{children}</h1>,
        h2: ({ children }) => <h2 style={{ fontSize: 16, margin: '0 0 8px' }}>{children}</h2>,
        h3: ({ children }) => <h3 style={{ fontSize: 14, margin: '0 0 8px' }}>{children}</h3>,
        h4: ({ children }) => <h4 style={{ fontSize: 13, margin: '0 0 8px' }}>{children}</h4>,
        table: ({ children }) => (
          <div style={{ overflowX: 'auto', marginBottom: 8 }}>
            <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 12 }}>{children}</table>
          </div>
        ),
        th: ({ children }) => (
          <th style={{ border: '1px solid #d9d9d9', padding: '4px 8px', background: '#f5f5f5', textAlign: 'left' }}>
            {children}
          </th>
        ),
        td: ({ children }) => <td style={{ border: '1px solid #d9d9d9', padding: '4px 8px' }}>{children}</td>,
        pre: ({ children }) => (
          <pre
            style={{
              background: '#f5f5f5',
              padding: 8,
              borderRadius: 4,
              overflow: 'auto',
              fontSize: 12,
              marginBottom: 8,
            }}
          >
            {children}
          </pre>
        ),
        code: ({ children }) => (
          <code style={{ background: '#f5f5f5', padding: '2px 4px', borderRadius: 3, fontSize: 12 }}>{children}</code>
        ),
        a: ({ children, href }) => (
          <a href={href} target="_blank" rel="noopener noreferrer" style={{ color: '#1890ff' }}>
            {children}
          </a>
        ),
        blockquote: ({ children }) => (
          <blockquote style={{ borderLeft: '4px solid #d9d9d9', paddingLeft: 12, margin: '0 0 8px', color: '#595959' }}>
            {children}
          </blockquote>
        ),
        hr: () => <hr style={{ border: 'none', borderTop: '1px solid #f0f0f0', margin: '8px 0' }} />,
      }}
    >
      {prepareMarkdown(content)}
    </ReactMarkdown>
  </div>
);

/** 记忆化：content/className/style 不变时跳过重渲染，保住 DOM 文本节点与用户选区 */
const Markdown = memo(MarkdownInner);

export default Markdown;
