'use client';

/** AI 工作目录浏览器
 *
 * 显示当前分析节点的工作区内容，可点开文件看内容，也可刷新。
 * 让用户直观看到「AI 现在的工作目录」以及 AI 往里面写了什么。
 */
import React, { useCallback, useEffect, useState } from 'react';
import { Button, Empty, Spin, Tag, Typography } from 'antd';
import { FileOutlined, FolderOutlined, ReloadOutlined, ArrowUpOutlined } from '@ant-design/icons';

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
}

function humanSize(n?: number): string {
  if (n === undefined) return '';
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}K`;
  return `${(n / 1024 / 1024).toFixed(1)}M`;
}

const WorkspaceBrowser: React.FC<WorkspaceBrowserProps> = ({ treeId, nodeId, refreshKey }) => {
  const [dir, setDir] = useState('');
  const [entries, setEntries] = useState<Entry[]>([]);
  const [loading, setLoading] = useState(false);
  const [file, setFile] = useState<{ path: string; content: string } | null>(null);
  const [tick, setTick] = useState(0);

  const load = useCallback(async () => {
    if (!treeId || !nodeId) return;
    setLoading(true);
    try {
      const res = await fetch(
        `/api/ai/analysis-workspace?treeId=${encodeURIComponent(treeId)}&nodeId=${encodeURIComponent(nodeId)}&path=${encodeURIComponent(dir)}`,
      );
      const data = (await res.json()) as { entries?: Entry[] };
      setEntries(data.entries || []);
    } finally {
      setLoading(false);
    }
  }, [treeId, nodeId, dir]);

  useEffect(() => { void load(); }, [load, refreshKey, tick]);
  useEffect(() => { setDir(''); setFile(null); }, [nodeId]);

  const openEntry = async (e: Entry) => {
    if (e.type === 'dir') {
      setFile(null);
      setDir(e.path);
      return;
    }
    const res = await fetch(
      `/api/ai/analysis-workspace?treeId=${encodeURIComponent(treeId)}&nodeId=${encodeURIComponent(nodeId)}&file=${encodeURIComponent(e.path)}`,
    );
    const data = (await res.json()) as { content?: string; message?: string };
    if (data.content !== undefined) setFile({ path: e.path, content: data.content });
  };

  const goUp = () => {
    const parts = dir.split('/').filter(Boolean);
    parts.pop();
    setFile(null);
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
            <Button size="small" type="text" icon={<ArrowUpOutlined />} onClick={goUp} />
          )}
          <Button size="small" type="text" icon={<ReloadOutlined />} onClick={() => setTick((t) => t + 1)} />
        </span>
      </div>

      {file ? (
        <div className="ef-workspace-file">
          <div className="ef-workspace-file-head">
            <Tag>{file.path}</Tag>
            <Button size="small" type="text" onClick={() => setFile(null)}>返回</Button>
          </div>
          <pre className="ef-workspace-pre">{file.content}</pre>
        </div>
      ) : loading ? (
        <div style={{ padding: 24, textAlign: 'center' }}><Spin /></div>
      ) : entries.length === 0 ? (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="工作目录为空，AI 会在这里产出文件" />
      ) : (
        <ul className="ef-workspace-list">
          {entries.map((e) => (
            <li key={e.path} onClick={() => openEntry(e)}>
              <span className="ef-workspace-icon">
                {e.type === 'dir' ? <FolderOutlined /> : <FileOutlined />}
              </span>
              <span className="ef-workspace-name">{e.name}</span>
              <span className="ef-workspace-size">{humanSize(e.size)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

export default WorkspaceBrowser;
