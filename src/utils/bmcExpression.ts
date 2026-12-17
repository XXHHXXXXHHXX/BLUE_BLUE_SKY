/** BMC Sensor 表达式求值（监控页与设计页共用）
 *
 * 字段映射里可以写简单二元运算，如 "CPU0 PWR/POWER2"、"CPU0 PWR + CPU1 PWR"。
 * 求值前把 sensors 一次性建成「规范化名称 → 数值」查找表：字段映射按
 * 「每节点 × 每字段」求值，逐次线性扫描 sensors 会在轮询时重复上千次。
 */

/** 求值所需的最小 sensor 形状（与 BMC 接口返回兼容） */
export interface SensorLike {
  sensorName: string;
  value: number | null;
}

export type SensorLookup = Map<string, number | null>;

/** 建立规范化（小写 + 去首尾空白）名称到数值的查找表；同名取第一条 */
export function buildSensorLookup(sensors: SensorLike[]): SensorLookup {
  const lookup: SensorLookup = new Map();
  for (const s of sensors) {
    const key = (s.sensorName || '').toLowerCase().trim();
    if (!key || lookup.has(key)) continue;
    lookup.set(key, s.value == null ? null : Number(s.value));
  }
  return lookup;
}

/** 解析并计算表达式；sensor 不存在、值为 null、除数为 0 或结果非法时返回 null */
export function evaluateBmcExpression(expression: string, lookup: SensorLookup): number | null {
  const trimmed = (expression || '').trim();
  if (!trimmed) return null;

  // 二元运算表达式：左侧 运算符 右侧
  const match = trimmed.match(/^(.+?)\s*([+\-*/])\s*(.+)$/);
  if (match) {
    const [, leftExpr, op, rightExpr] = match;
    const leftVal = lookup.get(leftExpr.toLowerCase().trim());
    const rightVal = lookup.get(rightExpr.toLowerCase().trim());

    if (leftVal == null || rightVal == null) return null;

    switch (op) {
      case '+': return leftVal + rightVal;
      case '-': return leftVal - rightVal;
      case '*': return leftVal * rightVal;
      case '/': return rightVal !== 0 ? leftVal / rightVal : null;
    }
  }

  // 无运算符，按 sensor 名称直接取值
  const num = lookup.get(trimmed.toLowerCase());
  return num === undefined || num === null || Number.isNaN(num) ? null : num;
}
