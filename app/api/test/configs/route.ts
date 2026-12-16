/** 测试配置模板 API - 服务器端存储 */
import { NextRequest, NextResponse } from 'next/server';
import {
  loadConfigs,
  saveConfigs,
  loadGroups,
  saveGroups,
  migrateConfigs,
  type SavedTestConfigData,
  type ConfigGroupData,
} from '../../../../src/server/storage/configStore';

/** GET /api/test/configs - 获取配置模板列表 */
export async function GET(request: NextRequest) {
  migrateConfigs();
  const { searchParams } = new URL(request.url);
  const configType = searchParams.get('configType');

  const configs = loadConfigs();
  const groups = loadGroups();

  if (configType) {
    return NextResponse.json({
      success: true,
      configs: configs.filter((c) => c.configType === configType),
      groups: groups.filter((g) => g.configType === configType),
    });
  }

  return NextResponse.json({ success: true, configs, groups });
}

/** POST /api/test/configs - 保存配置模板 */
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();

    // 创建分组
    if (body.action === 'createGroup') {
      const { name, configType } = body as { name?: string; configType?: 'iteration' | 'monitor' };
      if (!name || !name.trim()) {
        return NextResponse.json({ success: false, message: '分组名称不能为空' }, { status: 400 });
      }
      const groups = loadGroups();
      const newGroup: ConfigGroupData = {
        id: `group-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name: name.trim(),
        configType: configType || 'iteration',
        createdAt: new Date().toISOString(),
      };
      groups.push(newGroup);
      saveGroups(groups);
      return NextResponse.json({ success: true, group: newGroup });
    }

    const { name, description, configType, iterationParams, adjustmentCommands, monitorCommands, envVars, groupId } = body;

    if (!name || !iterationParams) {
      return NextResponse.json({ success: false, message: '缺少必要参数' }, { status: 400 });
    }

    migrateConfigs();
    const configs = loadConfigs();
    const newConfig: SavedTestConfigData = {
      id: `config-${Date.now()}`,
      createdAt: new Date().toISOString(),
      name,
      description,
      configType: configType || 'iteration',
      groupId: groupId ?? null,
      iterationParams: iterationParams || [],
      adjustmentCommands: adjustmentCommands || [],
      monitorCommands: monitorCommands || [],
      envVars: envVars || [],
    };

    configs.unshift(newConfig);
    saveConfigs(configs);

    return NextResponse.json({ success: true, config: newConfig });
  } catch (error) {
    const msg = error instanceof Error ? error.message : '保存失败';
    console.error('[Configs API] Save error:', msg);
    return NextResponse.json({ success: false, message: msg }, { status: 500 });
  }
}

/** PATCH /api/test/configs - 重命名配置 / 批量分组 / 重命名分组 */
export async function PATCH(request: NextRequest) {
  try {
    const body = await request.json();
    const { id, name, ids, groupId, groupName } = body as {
      id?: string;
      name?: string;
      ids?: string[];
      groupId?: string | null;
      groupName?: string;
    };

    // 重命名分组
    if (groupId && groupName !== undefined) {
      const groups = loadGroups();
      const group = groups.find((g) => g.id === groupId);
      if (!group) {
        return NextResponse.json({ success: false, message: '分组不存在' }, { status: 404 });
      }
      if (!groupName.trim()) {
        return NextResponse.json({ success: false, message: '分组名称不能为空' }, { status: 400 });
      }
      group.name = groupName.trim();
      saveGroups(groups);
      return NextResponse.json({ success: true, group });
    }

    // 批量设置配置所属分组（ids + groupId，groupId 为 null 表示移出分组）
    if (Array.isArray(ids)) {
      const configs = loadConfigs();
      const idSet = new Set(ids);
      let updated = 0;
      for (const config of configs) {
        if (idSet.has(config.id)) {
          config.groupId = groupId ?? null;
          updated++;
        }
      }
      saveConfigs(configs);
      return NextResponse.json({ success: true, updated });
    }

    // 重命名配置
    if (id && name !== undefined) {
      const configs = loadConfigs();
      const config = configs.find((c) => c.id === id);
      if (!config) {
        return NextResponse.json({ success: false, message: '配置不存在' }, { status: 404 });
      }
      if (!name.trim()) {
        return NextResponse.json({ success: false, message: '配置名称不能为空' }, { status: 400 });
      }
      config.name = name.trim();
      saveConfigs(configs);
      return NextResponse.json({ success: true, config });
    }

    return NextResponse.json({ success: false, message: '缺少必要参数' }, { status: 400 });
  } catch (error) {
    const msg = error instanceof Error ? error.message : '更新失败';
    console.error('[Configs API] Patch error:', msg);
    return NextResponse.json({ success: false, message: msg }, { status: 500 });
  }
}

/** DELETE /api/test/configs - 删除配置模板；带 groupId 时删除分组（组内配置变为未分组） */
export async function DELETE(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const id = searchParams.get('id');
  const groupId = searchParams.get('groupId');

  // 删除分组：组内配置解绑，配置本身保留
  if (groupId) {
    const groups = loadGroups();
    const idx = groups.findIndex((g) => g.id === groupId);
    if (idx === -1) {
      return NextResponse.json({ success: false, message: '分组不存在' }, { status: 404 });
    }
    groups.splice(idx, 1);
    saveGroups(groups);

    const configs = loadConfigs();
    let unbound = 0;
    for (const config of configs) {
      if (config.groupId === groupId) {
        config.groupId = null;
        unbound++;
      }
    }
    if (unbound > 0) saveConfigs(configs);

    return NextResponse.json({ success: true, message: '已删除分组', unbound });
  }

  if (!id) {
    return NextResponse.json({ success: false, message: '缺少配置ID' }, { status: 400 });
  }

  migrateConfigs();
  const configs = loadConfigs();
  const idx = configs.findIndex((c) => c.id === id);
  if (idx === -1) {
    return NextResponse.json({ success: false, message: '配置不存在' }, { status: 404 });
  }

  configs.splice(idx, 1);
  saveConfigs(configs);

  return NextResponse.json({ success: true, message: '已删除' });
}
