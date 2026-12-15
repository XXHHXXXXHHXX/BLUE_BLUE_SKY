'use client';

import React, { useCallback, useMemo, useState } from 'react';
import { type NodeProps } from '@xyflow/react';
import { Slider, Button, message, Tooltip, Modal, Input } from 'antd';
import NodeIcon from './NodeIcon';
import { getNodeDisplayLabel } from '../../../utils/formatters';
import type { ControlConfig, ControlOption, ControlOptionItem, ViewParamDef } from '../../../types/topology';
import { useBMCSessionStore } from '../../../stores/bmcSessionStore';
import { executeControlCommand, executeCustomControlCommand } from '../../../services/backendApi';
import { extractCommandParams } from '../../../utils/commandParams';

/** 生成步进点标记：0~100 步进 25 → {0,25,50,75,100} */
function buildSliderMarks(min: number, max: number, step: number, unit: string): Record<number, React.ReactNode> {
  const marks: Record<number, React.ReactNode> = {};
  if (step <= 0 || max <= min) {
    marks[min] = `${min}${unit}`;
    marks[max] = `${max}${unit}`;
    return marks;
  }
  const count = Math.max(1, Math.round((max - min) / step));
  for (let i = 0; i <= count; i++) {
    const v = min + i * step;
    if (v <= max + 1e-9) {
      marks[Math.round(v * 100) / 100] = `${Math.round(v * 100) / 100}${unit}`;
    }
  }
  return marks;
}

/** 判断选项是否为成对形态（label + value） */
function isPairOption(opt: ControlOptionItem): opt is ControlOption {
  return typeof opt === 'object' && opt !== null && 'label' in opt && 'value' in opt;
}

/** 获取选项的 UI 显示文本：成对显示 label，数字带单位，字符串原样 */
function getOptionLabel(opt: ControlOptionItem, unit: string): string {
  if (isPairOption(opt)) return opt.label;
  return typeof opt === 'number' ? `${opt}${unit}` : String(opt);
}

/** 获取选项的实际下发值：成对取 value，简单形态取自身 */
function getOptionValue(opt: ControlOptionItem): number | string {
  return isPairOption(opt) ? opt.value : opt;
}

/** 获取选项专属命令模板：成对形态且配置了 shell 时返回，否则返回 undefined（回退全局命令） */
function getOptionShell(opt: ControlOptionItem): string | undefined {
  if (isPairOption(opt) && typeof opt.shell === 'string' && opt.shell.trim()) {
    return opt.shell.trim();
  }
  return undefined;
}

const ControlNode: React.FC<NodeProps> = (props) => {
  const data = props.data as {
    label?: string;
    displayAlias?: string;
    customIcon?: string;
    customIconUrl?: string;
    nodeType?: string;
    controlConfig?: ControlConfig;
  };

  // 设计模式（_mode === 'design'）只做静态展示；监控模式渲染交互控件
  const isDesignMode = (props.data as Record<string, unknown>)?._mode === 'design';

  const controlConfig = useMemo(() => data.controlConfig || {
    purpose: '',
    controlShell: '',
    mode: 'range' as const,
    rangeMin: 0,
    rangeMax: 100,
    rangeStep: 1,
    rangeUnit: '%',
    options: [],
    params: [],
    buttons: [],
  }, [data.controlConfig]);

  const command = controlConfig.controlShell?.trim();
  const mode = controlConfig.mode;
  const unit = controlConfig.rangeUnit || '';

  // 响应式订阅 BMC 会话（订阅稳定引用，避免每次渲染返回新对象导致循环渲染）
  const sessions = useBMCSessionStore((s) => s.sessions);
  const connectedSessionId = useBMCSessionStore((s) => s.connectedSessionId);
  const bmcConfig = useMemo(() => {
    const session = sessions.find((s) => s.id === connectedSessionId);
    if (!session) return null;
    const { id: _id, name: _name, ...config } = session;
    return config;
  }, [sessions, connectedSessionId]);
  const [sending, setSending] = useState(false);
  const [lastSent, setLastSent] = useState<{ value: number | string; time: string } | null>(null);

  // 自定义参数模式：用户填写的参数值（key 为参数名）
  const [paramValues, setParamValues] = useState<Record<string, string>>({});
  const params = useMemo(() => controlConfig.params || [], [controlConfig]);
  const buttons = useMemo(() => controlConfig.buttons || [], [controlConfig]);

  /** 某个命令模板实际需要的参数：只包含命令里出现、且有对应输入框的参数。
   *  这样专属命令按钮只校验自己命令用到的参数，不会被全局命令的参数拖住 */
  const getRequiredParams = useCallback(
    (shell: string): ViewParamDef[] => {
      const names = extractCommandParams(shell || '');
      if (names.length === 0) return [];
      const byName = new Map(params.map((p) => [p.name, p]));
      return names
        .map((name) => byName.get(name))
        .filter((p): p is ViewParamDef => !!p);
    },
    [params],
  );

  /** 校验某个命令模板所需的参数是否已填齐，返回缺失参数名（无缺失返回 null） */
  const getMissingParams = useCallback(
    (shell: string): string | null => {
      const missing = getRequiredParams(shell).filter(
        (p) => !paramValues[p.name] || !paramValues[p.name].trim(),
      );
      return missing.length > 0 ? missing.map((p) => p.label || p.name).join('、') : null;
    },
    [getRequiredParams, paramValues],
  );

  /** 选项展示：数字带单位，字符串忽略单位 */
  const formatOption = useCallback((v: number | string) => {
    return typeof v === 'number' ? `${v}${unit}` : v;
  }, [unit]);

  /** 真正下发指定值到 BMC（确认通过后调用）。shell 传入时用选项专属命令，否则用全局命令 */
  const doSend = useCallback(
    async (value: number | string, shell?: string) => {
      const finalShell = shell || command;
      if (!finalShell) {
        message.warning('控制命令未配置');
        return;
      }
      if (!bmcConfig) {
        message.warning('未连接 BMC，请先在监控配置中连接 BMC');
        return;
      }
      setSending(true);
      try {
        const result = await executeControlCommand(bmcConfig, finalShell, value);
        if (result.success) {
          message.success(`已下发 ${formatOption(value)}`);
          setLastSent({ value, time: new Date().toLocaleTimeString() });
        } else {
          message.error(result.message || '命令下发失败');
        }
      } finally {
        setSending(false);
      }
    },
    [command, bmcConfig, formatOption],
  );

  /** 下发自定义参数命令到 BMC（确认通过后调用）。
   * shell 传入时用专属按钮命令，否则用全局控制命令 */
  const doSendCustom = useCallback(
    async (shell: string) => {
      const finalShell = shell || command;
      if (!finalShell) {
        message.warning('控制命令未配置');
        return;
      }
      if (!bmcConfig) {
        message.warning('未连接 BMC，请先在监控配置中连接 BMC');
        return;
      }
      setSending(true);
      try {
        const result = await executeCustomControlCommand(bmcConfig, finalShell, paramValues);
        if (result.success) {
          message.success('命令已下发');
          setLastSent({ value: '自定义参数', time: new Date().toLocaleTimeString() });
        } else {
          message.error(result.message || '命令下发失败');
        }
      } finally {
        setSending(false);
      }
    },
    [command, bmcConfig, paramValues],
  );

  /** 自定义参数模式：点击时先弹确认框，确认后才下发 */
  const handleSendCustom = useCallback(
    (shell: string) => {
      const finalShell = shell || command;
      if (!finalShell) {
        message.warning('控制命令未配置');
        return;
      }
      if (!bmcConfig) {
        message.warning('未连接 BMC，请先在监控配置中连接 BMC');
        return;
      }
      // 只校验当前这条命令实际用到的参数，未用到的输入框不影响按钮可用性
      const missing = getMissingParams(finalShell);
      if (missing) {
        message.warning(`请填写参数：${missing}`);
        return;
      }
      Modal.confirm({
        title: '确认下发控制命令',
        content: (
          <div>
            确定要下发<b>自定义参数</b>控制命令到当前 BMC 吗？
            {finalShell !== command && (
              <div style={{ fontSize: 12, color: '#8c8c8c', marginTop: 4 }}>
                使用专属命令：{finalShell}
              </div>
            )}
          </div>
        ),
        okText: '确认下发',
        cancelText: '取消',
        onOk: () => doSendCustom(finalShell),
      });
    },
    [command, bmcConfig, getMissingParams, doSendCustom],
  );

  /** 点击控制时先弹确认框，确认后才下发，避免误操作 */
  const handleSend = useCallback(
    (value: number | string, shell?: string) => {
      const finalShell = shell || command;
      if (!finalShell) {
        message.warning('控制命令未配置');
        return;
      }
      if (!bmcConfig) {
        message.warning('未连接 BMC，请先在监控配置中连接 BMC');
        return;
      }
      Modal.confirm({
        title: '确认下发控制命令',
        content: (
          <div>
            确定要下发 <b>{formatOption(value)}</b> 到当前 BMC 吗？
            {finalShell !== command && (
              <div style={{ fontSize: 12, color: '#8c8c8c', marginTop: 4 }}>
                使用选项专属命令：{finalShell}
              </div>
            )}
          </div>
        ),
        okText: '确认下发',
        cancelText: '取消',
        onOk: () => doSend(value, shell),
      });
    },
    [command, bmcConfig, formatOption, doSend],
  );

  // 范围式参数
  const rangeMin = controlConfig.rangeMin ?? 0;
  const rangeMax = controlConfig.rangeMax ?? 100;
  const rangeStep = controlConfig.rangeStep && controlConfig.rangeStep > 0 ? controlConfig.rangeStep : 1;
  const options = controlConfig.options || [];

  // 控制用途（自定义描述，监控页卡片显示；未配置则不显示）
  const purpose = controlConfig.purpose?.trim();

  return (
    <div className="hardware-node control-node">
      <div className="node-content">
        <div className="node-icon-area">
          <NodeIcon
            nodeType="control"
            customIcon={data.customIcon as string | undefined}
            customIconUrl={data.customIconUrl as string | undefined}
          />
        </div>
        <div className="node-info">
          <div className="node-header">
            <span>{getNodeDisplayLabel(data)}</span>
          </div>
          <div className="node-body">
            {purpose && (
              <div>
                用途：{purpose}
              </div>
            )}
          </div>
        </div>
      </div>

      {!isDesignMode && (
        <div className="control-node-interactive nodrag nopan" style={{ marginTop: 8, borderTop: '1px dashed #d3adf7', paddingTop: 8 }}>
          {mode === 'custom' ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '0 8px' }}>
              {params.length === 0 ? (
                <div style={{ fontSize: 12, color: '#8c8c8c' }}>未配置控制参数</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {params.map((p) => (
                    <div key={p.name} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span
                        style={{
                          flex: '0 0 64px',
                          fontSize: 12,
                          color: '#595959',
                          textAlign: 'right',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {p.label || p.name}
                      </span>
                      <Input
                        size="small"
                        style={{ flex: 1, minWidth: 0 }}
                        type={p.encrypted ? 'password' : 'text'}
                        placeholder={p.encrypted ? '••••••' : `请输入${p.label || p.name}`}
                        value={paramValues[p.name] || ''}
                        onChange={(e) =>
                          setParamValues((prev) => ({ ...prev, [p.name]: e.target.value }))
                        }
                      />
                    </div>
                  ))}
                </div>
              )}

              {command && (
                <Button
                  size="small"
                  type="primary"
                  loading={sending}
                  disabled={getMissingParams(command) !== null}
                  onClick={() => handleSendCustom(command)}
                  style={{ borderColor: '#d3adf7' }}
                >
                  下发
                </Button>
              )}

              {buttons.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {buttons.map((btn, idx) => (
                    <Button
                      key={idx}
                      size="small"
                      type="default"
                      loading={sending}
                      // 专属命令按钮只校验自己命令里的参数，与全局命令的参数输入互不影响
                      disabled={getMissingParams(btn.shell || command) !== null}
                      onClick={() => handleSendCustom(btn.shell)}
                      style={{ borderColor: '#d3adf7' }}
                    >
                      {btn.label}
                    </Button>
                  ))}
                </div>
              )}

              {lastSent && (
                <div style={{ fontSize: 11, color: '#8c8c8c', textAlign: 'center' }}>
                  最近下发：{formatOption(lastSent.value)}（{lastSent.time}）
                </div>
              )}
            </div>
          ) : mode === 'range' ? (
            <div style={{ padding: '0 8px' }}>
              <Slider
                min={rangeMin}
                max={rangeMax}
                step={rangeStep}
                marks={buildSliderMarks(rangeMin, rangeMax, rangeStep, unit)}
                defaultValue={rangeMin}
                disabled={sending}
                onAfterChange={(v) => {
                  if (typeof v === 'number') handleSend(v);
                }}
              />
              {lastSent && (
                <div style={{ fontSize: 11, color: '#8c8c8c', textAlign: 'center', marginTop: -6 }}>
                  最近下发：{formatOption(lastSent.value)}（{lastSent.time}）
                </div>
              )}
            </div>
          ) : (
            <div style={{ padding: '0 8px' }}>
              {options.length === 0 ? (
                <div style={{ fontSize: 12, color: '#8c8c8c' }}>未配置固定选项</div>
              ) : (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                  {options.map((opt, idx) => {
                    const label = getOptionLabel(opt, unit);
                    const value = getOptionValue(opt);
                    const optShell = getOptionShell(opt);
                    return (
                      <Tooltip key={idx} title={optShell ? `下发 ${formatOption(value)}（专属命令）` : `下发 ${formatOption(value)}`}>
                        <Button
                          size="small"
                          type={lastSent?.value === value ? 'primary' : 'default'}
                          loading={sending}
                          onClick={() => handleSend(value, optShell)}
                          style={{ borderColor: '#d3adf7' }}
                        >
                          {label}
                        </Button>
                      </Tooltip>
                    );
                  })}
                </div>
              )}
            </div>
          )}
          {!bmcConfig && (
            <div style={{ fontSize: 11, color: '#fa8c16', textAlign: 'center', marginTop: 6 }}>
              未连接 BMC，下发不可用
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default ControlNode;
