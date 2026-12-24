/** 迭代组合规划（纯函数）
 *
 * 本地 run.sh 迭代与火眼模式迭代共用同一套语义：
 *  - 参数按 range（含 start>end 递减）或 custom 取值，做笛卡尔积
 *  - 调整命令里的 `{{参数名}}` 占位符按本轮取值替换
 *  - 轮次标签为 `参数名=值, ...`
 */

export interface IterationPlanParam {
  name: string;
  mode: 'range' | 'custom';
  start: number;
  end: number;
  step: number;
  values: string[];
}

/** 生成笛卡尔积迭代组合（支持从高到低和自定义列表） */
export function generateIterations<T extends IterationPlanParam>(
  params: T[],
): Array<Record<string, string>> {
  if (params.length === 0) return [];

  const valuesList = params.map((p) => {
    if (p.mode === 'custom') {
      return p.values.filter((v) => v.trim() !== '');
    }
    const values: string[] = [];
    if (p.step <= 0 || p.start === p.end) return values;
    if (p.start < p.end) {
      const count = Math.floor((p.end - p.start) / p.step) + 1;
      for (let i = 0; i < count; i++) {
        values.push(String(p.start + i * p.step));
      }
    } else {
      const count = Math.floor((p.start - p.end) / p.step) + 1;
      for (let i = 0; i < count; i++) {
        values.push(String(p.start - i * p.step));
      }
    }
    return values;
  });

  const result: Array<Record<string, string>> = [];
  function cartesian(index: number, current: Record<string, string>) {
    if (index === params.length) {
      result.push({ ...current });
      return;
    }
    for (const val of valuesList[index]) {
      current[params[index].name] = val;
      cartesian(index + 1, current);
    }
  }
  cartesian(0, {});
  return result;
}

/** 把命令里的 {{参数名}} 占位符替换成本轮取值 */
export function applyIterationValues(
  command: string,
  paramNames: string[],
  values: Record<string, string>,
): string {
  let replaced = command;
  for (const name of paramNames) {
    replaced = replaced.replaceAll(`{{${name}}}`, String(values[name] ?? ''));
  }
  return replaced;
}

/** 轮次标签：参数名=值，按参数声明顺序 */
export function buildIterationLabel(
  paramNames: string[],
  values: Record<string, string>,
): string {
  return paramNames.map((name) => `${name}=${values[name]}`).join(', ');
}
