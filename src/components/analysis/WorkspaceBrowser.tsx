'use client';

/** AI 工作目录浏览器
 *
 * 显示当前分析节点的工作区内容，可点开文件看内容，也可刷新。
 * 让用户直观看到「AI 现在的工作目录」以及 AI 往里面写了什么。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Empty, Input, Modal, Popconfirm, Spin, Table, Tag, Tooltip, Typography, message } from 'antd';
import {
  ArrowUpOutlined,
  DeleteOutlined,
  DownloadOutlined,
  EditOutlined,
  FileAddOutlined,
  FileOutlined,
  FolderOutlined,
  ReloadOutlined,
  SaveOutlined,
  UploadOutlined,
} from '@ant-design/icons';

const { Text } = Typography;

interface Entry {
  name: string;
  path: string;
  type: 'file' | 'dir';
  size?: number;
}

interface WorkspaceBrowserProps {
  treeId: string;
  nodeId: string;
  /** 每次对话结束后递增，触发刷新 */
  refreshKey: number;
  /** 带着某份数据的上下文回到对话区提问 */
  onAsk?: (text: string) => void;
}

function humanSize(n?: number): string {
  if (n === undefined) return '';
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}K`;
  return `${(n / 1024 / 1024).toFixed(1)}M`;
}

const BINARY_EXT = /\.(png|jpe?g|gif|webp|bmp|ico|pdf|zip|gz|tgz|7z|rar|xlsx?|docx?|pptx?|bin|exe|dll|so|woff2?|ttf|otf|mp4|mp3|wav)$/i;

function isBinary(name: string): boolean {
  return BINARY_EXT.test(name);
}

const WorkspaceBrowser: React.FC<WorkspaceBrowserProps> = ({ treeId, nodeId, refreshKey, onAsk }) => {
  const [dir, setDir] = useState('');
  const [entries, setEntries] = useState<Entry[]>([]);
  const [loading, setLoading] = useState(false);
  const [file, setFile] = useState<{ path: string; content: string } | null>(null);
  const [tick, setTick] = useState(0);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [newName, setNewName] = useState<string | null>(null);
  const uploadRef = useRef<HTMLInputElement | null>(null);
  const uploadDirRef = useRef<HTMLInputElement | null>(null);
  const [uploading, setUploading] = useState(false);
  const [profiling, setProfiling] = useState(false);
  const [profile, setProfile] = useState<{
    file: string;
    rows: number;
    columns: number;
    profiles: Array<{
      name: string;
      type: string;
      nonNull: number;
      missingRate: number;
      unique: number;
      min?: number;
      max?: number;
      mean?: number;
      median?: number;
      std?: number;
      skew?: number;
      topValues?: Array<{ value: string; count: number }>;
    }>;
    correlations?: Array<{ a: string; b: string; r: number }>;
    suggestions: string[];
    warnings: string[];
  } | null>(null);

  const load = useCallback(async () => {
    if (!treeId || !nodeId) return;
    setLoading(true);
    try {
      const res = await fetch(
        `/api/ai/analysis-workspace?treeId=${encodeURIComponent(treeId)}&nodeId=${encodeURIComponent(nodeId)}&path=${encodeURIComponent(dir)}`,
      );
      const data = (await res.json()) as { entries?: Entry[] };
      // 服务端报错（500 等无 entries）时不要清空已有列表，保留上一次快照
      if (!res.ok) return;
      setEntries(data.entries || []);
    } catch {
      // 网络异常（服务重启/断网）：保留旧列表，避免面板闪空
    } finally {
      setLoading(false);
    }
  }, [treeId, nodeId, dir]);

  useEffect(() => { void load(); }, [load, refreshKey, tick]);
  useEffect(() => {
    setDir('');
    setFile(null);
    setEditing(false);
    setNewName(null);
    setProfile(null);
  }, [treeId, nodeId]);

  const openEntry = async (e: Entry) => {
    if (e.type === 'dir') {
      setFile(null);
      setEditing(false);
      setDir(e.path);
      return;
    }
    if (isBinary(e.name)) {
      message.info('二进制文件不支持预览，可直接下载查看');
      return;
    }
    try {
      const res = await fetch(
        `/api/ai/analysis-workspace?treeId=${encodeURIComponent(treeId)}&nodeId=${encodeURIComponent(nodeId)}&file=${encodeURIComponent(e.path)}`,
      );
      const data = (await res.json()) as { content?: string; message?: string };
      if (data.content !== undefined) { setFile({ path: e.path, content: data.content }); setEditing(false); }
      else if (data.message) message.error(data.message);
    } catch (err) {
      message.error((err as Error)?.message || '打开文件失败：服务可能正在重启');
    }
  };

  const startEdit = () => {
    if (!file) return;
    setDraft(file.content);
    setEditing(true);
  };

  const saveFile = async () => {
    if (!file) return;
    setSaving(true);
    try {
      const res = await fetch('/api/ai/analysis-workspace', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ treeId, nodeId, path: file.path, content: draft }),
      });
      const data = (await res.json()) as { success?: boolean; message?: string };
      if (data.success) {
        setFile({ path: file.path, content: draft });
        setEditing(false);
        message.success('已保存');
        setTick((t) => t + 1);
      } else message.error(data.message || '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const createFile = async () => {
    const name = (newName || '').trim();
    if (!name) { setNewName(null); return; }
    const rel = [dir, name].filter(Boolean).join('/');
    try {
      const res = await fetch('/api/ai/analysis-workspace', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ treeId, nodeId, path: rel, content: '' }),
      });
      const data = (await res.json()) as { success?: boolean; message?: string };
      if (data.success) {
        setNewName(null);
        setTick((t) => t + 1);
        message.success('已创建');
      } else message.error(data.message || '创建失败');
    } catch (err) {
      message.error((err as Error)?.message || '创建失败：服务可能正在重启');
    }
  };

  const deleteFile = async (e: Entry) => {
    try {
      const res = await fetch(
        `/api/ai/analysis-workspace?treeId=${encodeURIComponent(treeId)}&nodeId=${encodeURIComponent(nodeId)}&file=${encodeURIComponent(e.path)}`,
        { method: 'DELETE' },
      );
      const data = (await res.json()) as { success?: boolean; message?: string };
      if (data.success) { setTick((t) => t + 1); message.success('已删除'); }
      else message.error(data.message || '删除失败');
    } catch (err) {
      message.error((err as Error)?.message || '删除失败：服务可能正在重启');
    }
  };

  /** 查看 AI 眼中的数据形状（与 profileData 同一套逻辑） */
  const openProfile = async (rel: string) => {
    setProfiling(true);
    try {
      const res = await fetch(
        `/api/ai/analysis-workspace?treeId=${encodeURIComponent(treeId)}&nodeId=${encodeURIComponent(nodeId)}&profile=${encodeURIComponent(rel)}`,
      );
      const data = (await res.json()) as { success?: boolean; profile?: typeof profile; message?: string };
      if (data.success && data.profile) setProfile(data.profile);
      else message.error(data.message || '剖析失败');
    } catch (err) {
      message.error((err as Error)?.message || '剖析失败：服务可能正在重启');
    } finally {
      setProfiling(false);
    }
  };

  /** 上传文件/目录到当前目录。
   *  - 普通上传（multiple）：任意类型、多选，平铺进当前目录；
   *  - 目录上传（webkitdirectory）：保留目录内相对结构，落到当前目录下的同名子目录。
   *  不限制文件类型与数量；单文件大小由后端上限约束（200MB）。 */
  const uploadFiles = async (files: FileList | null, keepStructure = false) => {
    if (!files || files.length === 0) return;
    setUploading(true);
    const list = Array.from(files);
    let okCount = 0;
    try {
      for (const f of list) {
        const form = new FormData();
        form.append('treeId', treeId);
        form.append('nodeId', nodeId);
        form.append('path', dir);
        form.append('file', f);
        if (keepStructure) {
          // 目录上传：保留完整相对路径（含最外层目录名），落到当前目录下的同名子目录。
          // 例：上传 data/ 内有 a/b.csv → 落到 <当前目录>/data/a/b.csv
          const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
          form.append('relpath', rel.split('/').filter(Boolean).join('/'));
        }
        const res = await fetch('/api/ai/analysis-workspace', { method: 'POST', body: form });
        const data = (await res.json()) as { success?: boolean; message?: string };
        if (!data.success) {
          message.error(`${f.name}：${data.message || '上传失败'}`);
          break;
        }
        okCount += 1;
      }
      setTick((t) => t + 1);
      if (okCount > 0) message.success(`已上传 ${okCount} 个文件到工作目录，AI 可直接读取`);
    } finally {
      setUploading(false);
      if (uploadRef.current) uploadRef.current.value = '';
      if (uploadDirRef.current) uploadDirRef.current.value = '';
    }
  };

  const goUp = () => {
    const parts = dir.split('/').filter(Boolean);
    parts.pop();
    setFile(null);
    setEditing(false);
    setDir(parts.join('/'));
  };

  return (
    <div className="ef-workspace">
      <div className="ef-workspace-bar">
        <Text className="ef-workspace-path" ellipsis title={dir || '/'}>
          <FolderOutlined /> /{dir}
        </Text>
        <span>
          {dir && (
            <Tooltip title="上一级">
              <Button size="small" type="text" icon={<ArrowUpOutlined />} onClick={goUp} />
            </Tooltip>
          )}
          <Tooltip title="在此目录新建文本文件，喂给 AI 做分析">
            <Button size="small" type="text" icon={<FileAddOutlined />} onClick={() => setNewName('')} />
          </Tooltip>
          <Tooltip title="上传文件到此目录（任意类型、可多选，供 AI 分析）">
            <Button
              size="small"
              type="text"
              icon={<UploadOutlined />}
              loading={uploading}
              onClick={() => uploadRef.current?.click()}
            />
          </Tooltip>
          <Tooltip title="上传整个目录到此目录（保留子目录结构，任意文件）">
            <Button
              size="small"
              type="text"
              icon={<FolderOutlined />}
              loading={uploading}
              onClick={() => uploadDirRef.current?.click()}
            />
          </Tooltip>
          <input
            ref={uploadRef}
            type="file"
            multiple
            style={{ display: 'none' }}
            onChange={(e) => void uploadFiles(e.target.files, false)}
          />
          <input
            ref={uploadDirRef}
            type="file"
            multiple
            // @ts-expect-error webkitdirectory 非标准但主流浏览器支持
            webkitdirectory=""
            directory=""
            style={{ display: 'none' }}
            onChange={(e) => void uploadFiles(e.target.files, true)}
          />
          <Tooltip title="刷新">
            <Button size="small" type="text" icon={<ReloadOutlined />} onClick={() => setTick((t) => t + 1)} />
          </Tooltip>
        </span>
      </div>

      {newName !== null && (
        <div className="ef-workspace-new">
          <Input
            size="small"
            autoFocus
            placeholder="文件名，如 notes.txt"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onPressEnter={createFile}
          />
          <Button size="small" type="primary" onClick={createFile}>创建</Button>
          <Button size="small" onClick={() => setNewName(null)}>取消</Button>
        </div>
      )}

      {file ? (
        <div className="ef-workspace-file">
          <div className="ef-workspace-file-head">
            <Tag>{file.path}</Tag>
            <span>
              {editing ? (
                <>
                  <Button size="small" type="primary" icon={<SaveOutlined />} loading={saving} onClick={saveFile}>保存</Button>
                  <Button size="small" onClick={() => setEditing(false)}>取消</Button>
                </>
              ) : (
                <Button size="small" icon={<EditOutlined />} onClick={startEdit}>编辑</Button>
              )}
              <Button size="small" type="text" onClick={() => { setFile(null); setEditing(false); }}>返回</Button>
            </span>
          </div>
          {editing ? (
            <Input.TextArea
              className="ef-workspace-editor"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              autoSize={{ minRows: 8 }}
            />
          ) : (
            <pre className="ef-workspace-pre">{file.content || '（空文件）'}</pre>
          )}
        </div>
      ) : loading ? (
        <div style={{ padding: 24, textAlign: 'center' }}><Spin /></div>
      ) : entries.length === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="工作目录为空，AI 会在这里产出文件" />
      ) : (
        <ul className="ef-workspace-list">
          {entries.map((e) => (
            <li key={e.path}>
              <span className="ef-workspace-icon" onClick={() => openEntry(e)}>
                {e.type === 'dir' ? <FolderOutlined /> : <FileOutlined />}
              </span>
              <span className="ef-workspace-name" onClick={() => openEntry(e)}>{e.name}</span>
              <span className="ef-workspace-size">{humanSize(e.size)}</span>
              {e.type === 'file' && /\.csv$/i.test(e.name) && (
                <Tooltip title="查看 AI 眼中的数据形状">
                  <Button
                    size="small"
                    type="text"
                    loading={profiling}
                    onClick={() => void openProfile(e.path)}
                  >
                    剖析
                  </Button>
                </Tooltip>
              )}
              {e.type === 'file' && onAsk && (
                <Tooltip title="用这份数据向 AI 提问">
                  <Button
                    size="small"
                    type="text"
                    onClick={() => onAsk(`请分析工作目录里的 ${e.path}，先剖析数据再画图。`)}
                  >
                    问AI
                  </Button>
                </Tooltip>
              )}
              {e.type === 'file' && (
                <Tooltip title="下载">
                  <Button
                    size="small"
                    type="text"
                    icon={<DownloadOutlined />}
                    onClick={() => {
                      const url = `/api/ai/analysis-workspace?treeId=${encodeURIComponent(treeId)}&nodeId=${encodeURIComponent(nodeId)}&file=${encodeURIComponent(e.path)}&download=1`;
                      const a = document.createElement('a');
                      a.href = url;
                      a.download = e.name;
                      a.click();
                    }}
                  />
                </Tooltip>
              )}
              {e.type === 'file' && (
                <Popconfirm
                  title="删除这个文件？"
                  description="不可恢复，AI 之后也读不到它。"
                  okText="删除"
                  okButtonProps={{ danger: true }}
                  cancelText="取消"
                  onConfirm={() => deleteFile(e)}
                >
                  <Button size="small" type="text" danger icon={<DeleteOutlined />} />
                </Popconfirm>
              )}
            </li>
          ))}
        </ul>
      )}

      <Modal
        title={profile ? `数据剖析 · ${profile.file}` : '数据剖析'}
        open={Boolean(profile)}
        onCancel={() => setProfile(null)}
        footer={
          profile && onAsk ? (
            <Button
              type="primary"
              onClick={() => {
                onAsk(`请基于 ${profile.file} 做一次分析并画图：先剖析数据，再选合适的图展示结论。`);
                setProfile(null);
              }}
            >
              用这份数据提问
            </Button>
          ) : null
        }
        width={820}
      >
        {profile && (
          <div className="ef-profile">
            <div className="ef-profile-summary">
              <Tag color="blue">{profile.rows} 行</Tag>
              <Tag color="blue">{profile.columns} 列</Tag>
            </div>
            <Table
              size="small"
              rowKey="name"
              pagination={false}
              scroll={{ x: 'max-content', y: 320 }}
              dataSource={profile.profiles}
              columns={[
                { title: '列名', dataIndex: 'name', ellipsis: true },
                { title: '类型', dataIndex: 'type', width: 90 },
                { title: '缺失率', width: 90, render: (_: unknown, r: (typeof profile.profiles)[number]) => `${r.missingRate.toFixed(1)}%` },
                { title: '唯一值', dataIndex: 'unique', width: 80 },
                {
                  title: '统计 / 分布',
                  render: (_: unknown, r: (typeof profile.profiles)[number]) => {
                    if (r.type === 'number') {
                      return `min ${r.min?.toFixed(3)}｜median ${r.median?.toFixed(3)}｜mean ${r.mean?.toFixed(3)}｜max ${r.max?.toFixed(3)}｜skew ${r.skew?.toFixed(2)}`;
                    }
                    if (r.topValues?.length) {
                      return r.topValues.slice(0, 4).map((v) => `${v.value}×${v.count}`).join('，');
                    }
                    return '-';
                  },
                },
              ]}
            />
            {profile.correlations && profile.correlations.length > 0 && (
              <div className="ef-profile-section">
                <Text strong>相关关系</Text>
                <ul>
                  {profile.correlations.slice(0, 8).map((c, i) => (
                    <li key={i}>{c.a} ↔ {c.b}：r = {c.r.toFixed(3)}</li>
                  ))}
                </ul>
              </div>
            )}
            {profile.warnings.length > 0 && (
              <div className="ef-profile-section">
                <Text strong>画图注意</Text>
                <ul>{profile.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
              </div>
            )}
            {profile.suggestions.length > 0 && (
              <div className="ef-profile-section">
                <Text strong>选图建议</Text>
                <ul>{profile.suggestions.map((s, i) => <li key={i}>{s}</li>)}</ul>
              </div>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
};

export default WorkspaceBrowser;
