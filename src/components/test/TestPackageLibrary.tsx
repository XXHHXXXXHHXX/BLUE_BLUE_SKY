'use client';

import React, { useState, useEffect } from 'react';
import {
  Modal,
  Button,
  Table,
  Space,
  Tag,
  Upload,
  Input,
  Form,
  Popconfirm,
  message,
  Descriptions,
  Empty,
  Row,
  Col,
} from 'antd';
import {
  PlusOutlined,
  DeleteOutlined,
  DatabaseOutlined,
  UploadOutlined,
  SearchOutlined,
  DownloadOutlined,
  EditOutlined,
  SettingOutlined,
  MinusCircleOutlined,
} from '@ant-design/icons';
import type { UploadFile } from 'antd/es/upload';
import {
  useTestPackageStore,
  formatFileSize,
  type TestPackage,
} from '../../stores/testPackageStore';
import useMaximizableModal from '../../hooks/useMaximizableModal';
import PackageFileEditor from './PackageFileEditor';

interface TestPackageLibraryProps {
  visible: boolean;
  onClose: () => void;
}

/** 内置模板的输出格式示例（展开行展示，方便直接复制） */
const BUILTIN_TEMPLATES: Record<string, string> = {
  'demo-power-test': `{"score": 8500}`,
  'demo-multi-score': `{"scores": {"CPU性能": 9850, "内存带宽": 7900, "IO吞吐": 5920}}`,
};

const TestPackageLibrary: React.FC<TestPackageLibraryProps> = ({
  visible,
  onClose,
}) => {
  const {
    packages,
    isLoading,
    addPackage,
    removePackage,
    searchPackages,
    downloadPackage,
    fetchPackages,
    updatePackageEnvVars,
  } = useTestPackageStore();
  const [searchKeyword, setSearchKeyword] = useState('');
  const [uploadForm] = Form.useForm();
  const [fileList, setFileList] = useState<UploadFile[]>([]);
  const [isUploading, setIsUploading] = useState(false);
  const [showUploadForm, setShowUploadForm] = useState(false);
  /** 正在在线编辑的包（null 表示编辑器关闭） */
  const [editingPackage, setEditingPackage] = useState<{ id: string; name: string } | null>(null);
  /** 正在配置环境变量的包（null 表示弹窗关闭） */
  const [envConfigPackage, setEnvConfigPackage] = useState<TestPackage | null>(null);
  const [envConfigForm] = Form.useForm();
  const [envConfigSaving, setEnvConfigSaving] = useState(false);

  const mainModal = useMaximizableModal({ minWidth: 1200, minPageSize: 5, maxPageSize: 25 });

  // 组件挂载时预加载，避免第一次打开弹窗时空白
  useEffect(() => {
    fetchPackages();
  }, [fetchPackages]);

  // 打开弹窗时刷新数据
  useEffect(() => {
    if (visible) {
      fetchPackages();
    }
  }, [visible, fetchPackages]);

  const displayedPackages = searchKeyword ? searchPackages(searchKeyword) : packages;

  const handleUpload = async () => {
    const values = await uploadForm.validateFields();
    const file = fileList[0]?.originFileObj;

    if (!file) {
      message.error('请选择文件');
      return;
    }

    const requiredEnvVars: string[] = values.requiredEnvVars
      ? values.requiredEnvVars.split(',').map((s: string) => s.trim()).filter(Boolean)
      : [];
    // 默认值按「KEY=value」每行一条解析，只保留已声明的必填变量
    const envVarDefaults: Record<string, string> = {};
    for (const line of String(values.envVarDefaults || '').split('\n')) {
      const idx = line.indexOf('=');
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim();
      const value = line.slice(idx + 1).trim();
      if (key && value && requiredEnvVars.includes(key)) envVarDefaults[key] = value;
    }

    setIsUploading(true);
    try {
      await addPackage({
        name: values.name,
        description: values.description || '',
        filename: file.name,
        size: formatFileSize(file.size),
        file,
        requiredEnvVars,
        envVarDefaults,
      });

      message.success('用例包上传成功');
      uploadForm.resetFields();
      setFileList([]);
      setShowUploadForm(false);
    } catch (error) {
      message.error('上传失败');
    } finally {
      setIsUploading(false);
    }
  };

  /** 打开某个包的动态环境变量配置：把 requiredEnvVars/envVarDefaults 展平成表单字段 */
  const openEnvConfig = (pkg: TestPackage) => {
    const entries = (pkg.requiredEnvVars || []).map((key) => ({
      key,
      defaultValue: pkg.envVarDefaults?.[key] || '',
    }));
    envConfigForm.setFieldsValue({ entries });
    setEnvConfigPackage(pkg);
  };

  const handleSaveEnvConfig = async () => {
    if (!envConfigPackage) return;
    const values = await envConfigForm.validateFields();
    const entries = (values.entries || []) as Array<{ key?: string; defaultValue?: string }>;
    const requiredEnvVars: string[] = [];
    const envVarDefaults: Record<string, string> = {};
    for (const entry of entries) {
      const key = entry.key?.trim();
      if (!key || requiredEnvVars.includes(key)) continue;
      requiredEnvVars.push(key);
      if (entry.defaultValue?.trim()) envVarDefaults[key] = entry.defaultValue;
    }
    setEnvConfigSaving(true);
    try {
      await updatePackageEnvVars(envConfigPackage.id, requiredEnvVars, envVarDefaults);
      message.success('环境变量配置已更新');
      setEnvConfigPackage(null);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '保存失败');
    } finally {
      setEnvConfigSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await removePackage(id);
      message.success('已删除');
    } catch {
      message.error('删除失败');
    }
  };

  const handleDownload = async (id: string, name: string) => {
    try {
      await downloadPackage(id);
      message.success(`已开始下载: ${name}`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : '下载失败';
      message.error(`下载失败: ${msg}`);
    }
  };

  const columns = [
    {
      title: '名称',
      dataIndex: 'name',
      key: 'name',
      render: (text: string, record: TestPackage) => (
        <Space>
          <span>{text}</span>
          {record.builtin && <Tag color="blue">内置</Tag>}
        </Space>
      ),
    },
    {
      title: '描述',
      dataIndex: 'description',
      key: 'description',
      ellipsis: true,
    },
    {
      title: '文件名',
      dataIndex: 'filename',
      key: 'filename',
    },
    {
      title: '大小',
      dataIndex: 'size',
      key: 'size',
      width: 100,
    },
    {
      title: '更新时间',
      dataIndex: 'updatedAt',
      key: 'updatedAt',
      width: 120,
    },
    {
      title: '操作',
      key: 'action',
      width: 180,
      render: (_: unknown, record: TestPackage) => (
        <Space>
          <Button
            type="text"
            icon={<DownloadOutlined />}
            size="small"
            onClick={() => handleDownload(record.id, record.name)}
            title="下载"
          />
          {!record.builtin && /\.zip$/i.test(record.filename) && (
            <Button
              type="text"
              icon={<EditOutlined />}
              size="small"
              onClick={() => setEditingPackage({ id: record.id, name: record.name })}
              title="在线编辑包内文件"
            />
          )}
          {!record.builtin && (
            <Button
              type="text"
              icon={<SettingOutlined />}
              size="small"
              onClick={() => openEnvConfig(record)}
              title="配置环境变量与默认值"
            />
          )}
          {!record.builtin && (
            <Popconfirm
              title="确定删除？"
              onConfirm={() => handleDelete(record.id)}
            >
              <Button type="text" danger icon={<DeleteOutlined />} size="small" title="删除" />
            </Popconfirm>
          )}
        </Space>
      ),
    },
  ];

  return (
    <>
      <Modal
      title={mainModal.renderTitle(
        <Space>
          <DatabaseOutlined />
          <span>用例包库管理</span>
        </Space>
      )}
      open={visible}
      onCancel={onClose}
      width={mainModal.width}
      style={mainModal.style}
      styles={{ body: mainModal.bodyStyle }}
      footer={[
        <Button key="close" onClick={onClose}>
          关闭
        </Button>,
      ]}
    >
      <Space direction="vertical" style={{ width: '100%' }} size="large">
        {/* 上传区域 */}
        <div style={{ background: '#f5f5f5', padding: 16, borderRadius: 8 }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: showUploadForm ? 16 : 0 }}>
            <h4 style={{ margin: 0 }}>
              <DatabaseOutlined /> 用例包列表
            </h4>
            <Button
              type="primary"
              icon={<PlusOutlined />}
              onClick={() => setShowUploadForm(!showUploadForm)}
              size="small"
            >
              {showUploadForm ? '取消上传' : '上传新包'}
            </Button>
          </div>

          {showUploadForm && (
            <Form form={uploadForm} layout="inline" size="small" style={{ marginTop: 12 }}>
              <Form.Item
                name="name"
                label="名称"
                rules={[{ required: true, message: '请输入名称' }]}
                style={{ flex: 1 }}
              >
                <Input placeholder="例如：功耗压力测试包" />
              </Form.Item>
              <Form.Item name="description" label="描述" style={{ flex: 1 }}>
                <Input placeholder="简要描述测试包用途" />
              </Form.Item>
              <Form.Item name="requiredEnvVars" label="必填环境变量" style={{ flex: 1 }}>
                <Input placeholder="多个用逗号分隔，如: SERVER_IP,PORT" />
              </Form.Item>
              <Form.Item name="envVarDefaults" label="变量默认值" style={{ flex: 1 }}>
                <Input.TextArea
                  autoSize={{ minRows: 1, maxRows: 3 }}
                  placeholder="每行一条：KEY=默认值"
                />
              </Form.Item>
              <Form.Item label="文件" required>
                <Upload
                  fileList={fileList}
                  onChange={({ fileList }) => setFileList(fileList.slice(-1))}
                  beforeUpload={() => false}
                  accept=".zip,.tar,.tar.gz"
                >
                  <Button icon={<UploadOutlined />} size="small">
                    选择文件
                  </Button>
                </Upload>
              </Form.Item>
              <Form.Item>
                <Button
                  type="primary"
                  icon={<PlusOutlined />}
                  onClick={handleUpload}
                  loading={isUploading}
                  disabled={fileList.length === 0}
                  size="small"
                >
                  上传
                </Button>
              </Form.Item>
            </Form>
          )}
        </div>

        {/* 搜索和列表 */}
        <div>
          <div style={{ marginBottom: 16 }}>
            <Input
              prefix={<SearchOutlined />}
              placeholder="搜索用例包"
              value={searchKeyword}
              onChange={(e) => setSearchKeyword(e.target.value)}
              allowClear
            />
          </div>

          {displayedPackages.length === 0 && !isLoading ? (
            <Empty description="暂无例包" />
          ) : (
            <Table
              columns={columns}
              dataSource={displayedPackages}
              rowKey="id"
              size="small"
              pagination={{ pageSize: mainModal.pageSize }}
              loading={isLoading}
              scroll={mainModal.tableScroll}
              expandable={{
                expandedRowRender: (record) => (
                  <Space direction="vertical" style={{ width: '100%' }} size="small">
                    <Descriptions size="small" bordered column={2}>
                      <Descriptions.Item label="ID">{record.id}</Descriptions.Item>
                      <Descriptions.Item label="创建时间">{record.createdAt}</Descriptions.Item>
                      <Descriptions.Item label="文件名">{record.filename}</Descriptions.Item>
                      <Descriptions.Item label="文件大小">{record.size}</Descriptions.Item>
                      <Descriptions.Item label="描述" span={2}>
                        {record.description || '无'}
                      </Descriptions.Item>
                      <Descriptions.Item label="必填环境变量" span={2}>
                        {record.requiredEnvVars && record.requiredEnvVars.length > 0 ? (
                          <Space size={[4, 4]} wrap>
                            {record.requiredEnvVars.map((key) => (
                              <Tag key={key}>
                                {key}
                                {record.envVarDefaults?.[key] ? ` = ${record.envVarDefaults[key]}` : ''}
                              </Tag>
                            ))}
                          </Space>
                        ) : '无'}
                      </Descriptions.Item>
                    </Descriptions>
                    {BUILTIN_TEMPLATES[record.id] && (
                      <div>
                        <div style={{ fontWeight: 600, marginBottom: 4, fontSize: 12 }}>
                          输出格式示例（run.sh 最后一行）：
                        </div>
                        <pre
                          style={{
                            background: '#1e1e1e',
                            color: '#d4d4d4',
                            padding: 8,
                            borderRadius: 4,
                            fontSize: 11,
                            margin: 0,
                            whiteSpace: 'pre-wrap',
                          }}
                        >
                          {BUILTIN_TEMPLATES[record.id]}
                        </pre>
                      </div>
                    )}
                  </Space>
                ),
              }}
            />
          )}
        </div>
      </Space>
      </Modal>

      <PackageFileEditor
        visible={!!editingPackage}
        packageId={editingPackage?.id ?? null}
        packageName={editingPackage?.name ?? ''}
        onClose={() => setEditingPackage(null)}
        onChanged={() => fetchPackages()}
      />

      <Modal
        title={`环境变量配置 - ${envConfigPackage?.name ?? ''}`}
        open={!!envConfigPackage}
        onCancel={() => setEnvConfigPackage(null)}
        onOk={handleSaveEnvConfig}
        confirmLoading={envConfigSaving}
        okText="保存"
        cancelText="取消"
        destroyOnClose
      >
        <div style={{ color: '#666', fontSize: 12, marginBottom: 12 }}>
          声明用例包运行所需的环境变量及默认值。运行时可在执行面板中覆盖默认值；未覆盖时使用这里的默认值。
        </div>
        <Form form={envConfigForm} layout="vertical" preserve={false}>
          <Form.List name="entries">
            {(fields, { add, remove }) => (
              <>
                {fields.length === 0 && (
                  <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无环境变量，点击下方按钮添加" />
                )}
                {fields.map((field) => (
                  <Row key={field.key} gutter={8} style={{ marginBottom: 8 }}>
                    <Col span={9}>
                      <Form.Item
                        {...field}
                        name={[field.name, 'key']}
                        rules={[{ required: true, message: '请输入变量名' }]}
                        style={{ marginBottom: 0 }}
                      >
                        <Input placeholder="变量名，如 BENCH_CPUS" />
                      </Form.Item>
                    </Col>
                    <Col span={12}>
                      <Form.Item {...field} name={[field.name, 'defaultValue']} style={{ marginBottom: 0 }}>
                        <Input placeholder="默认值（可留空）" />
                      </Form.Item>
                    </Col>
                    <Col span={3}>
                      <Button
                        type="text"
                        danger
                        icon={<MinusCircleOutlined />}
                        onClick={() => remove(field.name)}
                      />
                    </Col>
                  </Row>
                ))}
                <Button type="dashed" onClick={() => add({ key: '', defaultValue: '' })} block icon={<PlusOutlined />}>
                  添加环境变量
                </Button>
              </>
            )}
          </Form.List>
        </Form>
      </Modal>
    </>
  );
};

export default TestPackageLibrary;
