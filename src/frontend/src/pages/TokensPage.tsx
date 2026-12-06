import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Card,
  Table,
  Button,
  Modal,
  Form,
  Input,
  Select,
  Space,
  Tag,
  Typography,
  DatePicker,
  App as AntdApp,
  Popconfirm,
} from 'antd';
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import dayjs, { type Dayjs } from 'dayjs';
import api from '../api/client';

const { Title, Text } = Typography;

interface TokenRow {
  id: string;
  kind: string;
  connector_id: string | null;
  label: string;
  access_branch: string | null;
  access_type: string | null;
  expires_at: string | null;
  is_valid: boolean;
  last_checked_at: string | null;
  is_temporary: boolean;
  updated_at: string;
}

const KIND_OPTIONS = [
  { value: 'proxy_api', label: 'ProxyAPI' },
  { value: 'wb', label: 'Wildberries' },
  { value: 'ozon', label: 'Ozon' },
  { value: 'yandex', label: 'Yandex Market' },
];

const CONNECTOR_OPTIONS = [
  { value: '', label: '(proxyAPI — нет МП)' },
  { value: 'wb', label: 'wb' },
  { value: 'ozon', label: 'ozon' },
  { value: 'yandex', label: 'yandex' },
];

const ACCESS_TYPE_OPTIONS = [
  { value: 'api_key', label: 'api_key' },
  { value: 'client_credentials', label: 'client_credentials' },
  { value: 'bearer', label: 'bearer' },
];

interface FieldDef {
  key: string;
  label: string;
  password?: boolean;
}

const FIELD_DEFS: Record<string, FieldDef[]> = {
  proxy_api: [
    { key: 'email', label: 'Email (для входа в proxyAPI)' },
    { key: 'password', label: 'Пароль (для входа в proxyAPI)', password: true },
  ],
  wb: [{ key: 'token', label: 'Токен WB', password: true }],
  yandex: [
    { key: 'token', label: 'Токен Yandex', password: true },
    { key: 'campaign_id', label: 'Campaign ID' },
  ],
};

function ozonFields(accessType: string): FieldDef[] {
  if (accessType === 'client_credentials') {
    return [
      { key: 'client_id', label: 'Client ID' },
      { key: 'client_secret', label: 'Client Secret', password: true },
    ];
  }
  return [
    { key: 'client_id', label: 'Client ID' },
    { key: 'api_key', label: 'API Key', password: true },
  ];
}

function daysLeft(expiresAt: string | null): number | null {
  if (!expiresAt) return null;
  const ms = new Date(expiresAt).getTime() - Date.now();
  if (isNaN(ms)) return null;
  return Math.ceil(ms / 86_400_000);
}

export default function TokensPage() {
  const [tokens, setTokens] = useState<TokenRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<TokenRow | null>(null);
  const [form] = Form.useForm();
  const { message } = AntdApp.useApp();
  const kind = Form.useWatch('kind', form) as string | undefined;
  const accessType = Form.useWatch('access_type', form) as string | undefined;

  const fields = useMemo<FieldDef[]>(() => {
    if (kind === 'ozon') return ozonFields(accessType ?? 'api_key');
    return FIELD_DEFS[kind ?? ''] ?? [];
  }, [kind, accessType]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await api.get<{ data: TokenRow[] }>('/admin/tokens');
      setTokens(r.data.data);
    } catch {
      message.error('Не удалось загрузить токены');
    } finally {
      setLoading(false);
    }
  }, [message]);

  useEffect(() => {
    void load();
  }, [load]);

  const onCheck = async () => {
    setLoading(true);
    try {
      const r = await api.post<{ data: TokenRow[] }>('/admin/tokens/check');
      setTokens(r.data.data);
      message.success('Проверка выполнена');
    } catch {
      message.error('Ошибка проверки');
    } finally {
      setLoading(false);
    }
  };

  const openCreate = () => {
    setEditing(null);
    form.resetFields();
    form.setFieldsValue({ kind: 'wb', connector_id: 'wb', access_type: 'api_key' });
    setOpen(true);
  };

  const openEdit = (t: TokenRow) => {
    setEditing(t);
    form.resetFields();
    form.setFieldsValue({
      kind: t.kind,
      connector_id: t.connector_id ?? '',
      label: t.label,
      access_branch: t.access_branch ?? '',
      access_type: t.access_type ?? '',
      expires_at: t.expires_at ? dayjs(t.expires_at) : null,
    });
    setOpen(true);
  };

  const onSubmit = async () => {
    const v = (await form.validateFields()) as Record<string, unknown>;
    const activeFields = v.kind === 'ozon' ? ozonFields((v.access_type as string) ?? 'api_key') : FIELD_DEFS[v.kind as string] ?? [];
    const creds: Record<string, string> = {};
    for (const f of activeFields) {
      const val = v[f.key];
      if (typeof val === 'string' && val) creds[f.key] = val;
    }
    const expiresAt = v.expires_at ? (v.expires_at as Dayjs).toISOString() : null;
    const payload: Record<string, unknown> = {
      kind: v.kind,
      connector_id: (v.connector_id as string) || null,
      label: v.label,
      access_branch: (v.access_branch as string) || null,
      access_type: (v.access_type as string) || null,
      expires_at: expiresAt,
      credentials: creds,
    };
    try {
      if (editing) {
        // On edit, credentials are optional — omit when no field was filled so
        // the stored payload is preserved.
        if (Object.keys(creds).length === 0) delete payload.credentials;
        await api.patch(`/admin/tokens/${editing.id}`, payload);
        message.success('Токен обновлён');
      } else {
        await api.post('/admin/tokens', payload);
        message.success('Токен создан');
      }
      setOpen(false);
      void load();
    } catch (err: unknown) {
      const status = (err as { response?: { status?: number } }).response?.status;
      message.error(status === 403 ? 'Нет доступа' : 'Ошибка сохранения');
    }
  };

  const onDelete = async (t: TokenRow) => {
    try {
      await api.delete(`/admin/tokens/${t.id}`);
      message.success('Удалено');
      void load();
    } catch {
      message.error('Ошибка удаления');
    }
  };

  const columns = [
    { title: 'Тип', dataIndex: 'kind', key: 'kind', render: (k: string) => KIND_OPTIONS.find((o) => o.value === k)?.label ?? k },
    { title: 'МП', dataIndex: 'connector_id', key: 'connector_id', render: (c: string | null) => c ?? '—' },
    { title: 'Название', dataIndex: 'label', key: 'label' },
    { title: 'Ветка', dataIndex: 'access_branch', key: 'access_branch', render: (b: string | null) => b ?? '—' },
    { title: 'Тип доступа', dataIndex: 'access_type', key: 'access_type', render: (t: string | null) => t ?? '—' },
    {
      title: 'Истекает',
      dataIndex: 'expires_at',
      key: 'expires_at',
      render: (e: string | null) => {
        if (!e) return <Tag>бессрочно</Tag>;
        const d = daysLeft(e);
        const red = d !== null && d < 7;
        return (
          <Space direction="vertical" size={0}>
            <Text type={red ? 'danger' : undefined}>{new Date(e).toLocaleDateString('ru-RU')}</Text>
            <Text type={red ? 'danger' : 'secondary'} style={{ fontSize: 12 }}>
              {d === null ? '' : d < 0 ? `просрочен ${-d} дн` : `осталось ${d} дн`}
            </Text>
          </Space>
        );
      },
    },
    {
      title: 'Статус',
      dataIndex: 'is_valid',
      key: 'is_valid',
      render: (v: boolean) => <Tag color={v ? 'green' : 'red'}>{v ? 'валиден' : 'невалиден'}</Tag>,
    },
    {
      title: 'Действия',
      key: 'actions',
      render: (_: unknown, t: TokenRow) => (
        <Space>
          <Button size="small" onClick={() => openEdit(t)}>
            Изменить
          </Button>
          <Popconfirm title="Удалить токен?" onConfirm={() => void onDelete(t)}>
            <Button size="small" danger>
              Удалить
            </Button>
          </Popconfirm>
        </Space>
      ),
    },
  ];

  const placeholderIfEditing = editing ? 'оставьте пустым, чтобы не менять' : '';

  return (
    <>
      <Title level={3}>Токены</Title>
      <Card
        extra={
          <Space>
            <Button icon={<ReloadOutlined />} onClick={() => void onCheck()} loading={loading}>
              Проверить
            </Button>
            <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
              Добавить
            </Button>
          </Space>
        }
      >
        <Table
          rowKey="id"
          loading={loading}
          dataSource={tokens}
          pagination={false}
          columns={columns}
          size="middle"
        />
      </Card>

      <Modal
        title={editing ? 'Изменить токен' : 'Новый токен'}
        open={open}
        onCancel={() => setOpen(false)}
        onOk={() => form.submit()}
        okText="Сохранить"
        cancelText="Отмена"
        width={520}
      >
        <Form layout="vertical" form={form} onFinish={() => void onSubmit()}>
          <Form.Item label="Тип токена" name="kind" rules={[{ required: true }]}>
            <Select options={KIND_OPTIONS} disabled={!!editing} />
          </Form.Item>
          <Form.Item label="Маркетплейс (connector_id)" name="connector_id">
            <Select options={CONNECTOR_OPTIONS} />
          </Form.Item>
          <Form.Item label="Название" name="label" rules={[{ required: true }]}>
            <Input placeholder="Напр. WB статистика (основной)" />
          </Form.Item>
          <Form.Item label="Ветка доступа (access_branch)" name="access_branch">
            <Input placeholder="statistics / suppliers / fbo / fbs" />
          </Form.Item>
          <Form.Item label="Тип доступа (access_type)" name="access_type">
            <Select allowClear options={ACCESS_TYPE_OPTIONS} />
          </Form.Item>
          <Form.Item label="Дата протухания" name="expires_at">
            <DatePicker showTime style={{ width: '100%' }} />
          </Form.Item>
          {fields.map((f) => (
            <Form.Item key={f.key} label={f.label} name={f.key}>
              {f.password ? (
                <Input.Password placeholder={placeholderIfEditing} />
              ) : (
                <Input placeholder={placeholderIfEditing} />
              )}
            </Form.Item>
          ))}
        </Form>
      </Modal>
    </>
  );
}
