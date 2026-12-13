'use client';

/** 用例包必填环境变量填写区。
 *
 * 用例包在上传时可声明 requiredEnvVars（如 SCORE_MODE/BENCH_CPUS），run.sh 读取它们，
 * 缺失会导致脚本失败。本组件根据所选用例包动态渲染这些变量名的输入框，
 * 供各执行面板（用例测试 / 单目标寻优 / 多目标寻优 / 因子挖掘）复用。
 */
import React from 'react';
import { Input, Space } from 'antd';
import { ExclamationCircleOutlined } from '@ant-design/icons';
import type { TestPackage } from '../../stores/testPackageStore';

export interface RequiredEnvVarsFieldProps {
  /** 当前选中的用例包 ID */
  packageId?: string | null;
  /** 用例包列表（用于查 requiredEnvVars） */
  packages: TestPackage[];
  /** 变量名 → 值 */
  values: Record<string, string>;
  onChange: (next: Record<string, string>) => void;
  disabled?: boolean;
}

/** 返回该用例包声明的必填环境变量名列表（无则空数组） */
export function requiredEnvKeysOf(packageId: string | null | undefined, packages: TestPackage[]): string[] {
  if (!packageId) return [];
  const pkg = packages.find((p) => p.id === packageId);
  return pkg?.requiredEnvVars?.filter((k) => k.trim()) ?? [];
}

/** 返回该用例包声明的环境变量默认值（无则空对象） */
export function requiredEnvDefaultsOf(
  packageId: string | null | undefined,
  packages: TestPackage[],
): Record<string, string> {
  if (!packageId) return {};
  const pkg = packages.find((p) => p.id === packageId);
  return pkg?.envVarDefaults ?? {};
}

/** 取某个变量最终生效的值：用户填写值优先，未填写时回退用例包默认值 */
export function effectiveEnvValue(
  packageId: string | null | undefined,
  packages: TestPackage[],
  values: Record<string, string>,
  key: string,
): string {
  const typed = values[key]?.trim();
  if (typed) return typed;
  return requiredEnvDefaultsOf(packageId, packages)[key]?.trim() ?? '';
}

/** 校验必填环境变量是否都已填写；返回缺失的变量名（全部已填返回 null）
 *  用例包给了默认值时视为已填写，用户可覆盖 */
export function firstMissingRequiredEnv(
  packageId: string | null | undefined,
  packages: TestPackage[],
  values: Record<string, string>,
): string | null {
  for (const key of requiredEnvKeysOf(packageId, packages)) {
    if (!effectiveEnvValue(packageId, packages, values, key)) return key;
  }
  return null;
}

/** 把已填写（或使用默认值）的必填环境变量转成 { key, value } 列表，便于合并进 job.config.envVars */
export function requiredEnvEntries(
  packageId: string | null | undefined,
  packages: TestPackage[],
  values: Record<string, string>,
): Array<{ key: string; value: string }> {
  return requiredEnvKeysOf(packageId, packages)
    .map((key) => ({ key, value: effectiveEnvValue(packageId, packages, values, key) }))
    .filter((e) => e.value);
}

export default function RequiredEnvVarsField({
  packageId,
  packages,
  values,
  onChange,
  disabled,
}: RequiredEnvVarsFieldProps) {
  const keys = requiredEnvKeysOf(packageId, packages);
  if (keys.length === 0) return null;
  const defaults = requiredEnvDefaultsOf(packageId, packages);
  return (
    <div style={{ padding: 8, background: '#fffbe6', border: '1px solid #ffe58f', borderRadius: 4, marginBottom: 8 }}>
      <div style={{ fontWeight: 500, marginBottom: 8, fontSize: 12 }}>
        <ExclamationCircleOutlined /> 用例包要求配置以下环境变量（可留空使用默认值）：
      </div>
      {keys.map((key) => {
        const defaultValue = defaults[key]?.trim();
        return (
          <div key={key} style={{ marginBottom: 6 }}>
            <Space size="small" style={{ width: '100%' }}>
              <span style={{ width: 120, fontSize: 12 }}>{key}:</span>
              <Input
                size="small"
                placeholder={defaultValue ? `默认: ${defaultValue}` : `请填写 ${key}`}
                value={values[key] ?? ''}
                onChange={(e) => onChange({ ...values, [key]: e.target.value })}
                disabled={disabled}
                style={{ flex: 1 }}
              />
            </Space>
          </div>
        );
      })}
    </div>
  );
}
