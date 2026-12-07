import { useCallback, useEffect, useState } from 'react';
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
import { PlusOutlined, ReloadOutlined, MinusCircleOutlined } from '@ant-design/icons';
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
  { value: 'wb', label: 'Wildberries' },
  { value: 'ozon', label: 'Ozon' },
  { value: 'yandex', label: 'Yandex Market' },
  { value: 'proxy_api', label: 'ProxyAPI' },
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

// Default credential keys per kind — pre-seeded into the "Ключи доступа" rows so
// the keys the adapters expect (wb:token, ozon:client_id/api_key, …) are filled
// in correctly. The user can still edit / add extra key-value pairs.
const FIELD_DEFS: Record<string, FieldDef[]> = {
  proxy_api: [
    { key: 'email', label: 'Email (proxyAPI)' },
    { key: 'password', label: 'Пароль (proxyAPI)', password: true },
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

/** connector_id is derived from kind — wb/ozon/yandex map to themselves; proxy_api has no MP. */
function connectorForKind(kind: string | undefined): string | null {
  if (kind === 'wb' || kind === 'ozon' || kind === 'yandex') return kind;
  return null;
}

function daysLeft(expiresAt: string | null): number | null {
  if (!expiresAt) return null;
  const ms = new Date(expiresAt).getTime() - Date.now();
  if (isNaN(ms)) return null;
  return Math.ceil(ms / 86_400_000);
}

interface AccessPair {
  branch?: string;
  type?: string;
}
interface CredPair {
  key?: string;
  value?: string;
}

export default function TokensPage() {
  const [tokens, setTokens] = useState<TokenRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<TokenRow | null>(null);
  const [form] = Form.useForm();
  const { message } = AntdApp.useApp();
  const kind = Form.useWatch('kind', form) as string | undefined;
  // Watch the first "Доступ" row's type so Ozon credential keys follow the
  // chosen access_type (api_key vs client_credentials).
  const firstAccessType = Form.useWatch(['access', 0, 'type'], form) as string | undefined;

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
    form.setFieldsValue({
      kind: 'wb',
      access: [{ branch: '', type: 'api_key' }],
      creds: [],
    });
    setOpen(true);
  };

  const openEdit = (t: TokenRow) => {
    setEditing(t);
    form.resetFields();
    form.setFieldsValue({
      kind: t.kind,
      label: t.label,
      access: [{ branch: t.access_branch ?? '', type: t.access_type ?? 'api_key' }],
      expires_at: t.expires_at ? dayjs(t.expires_at) : null,
      creds: [],
    });
    setOpen(true);
  };

  // Seed default credential key rows for the chosen kind. Only re-seeds while the
  // creds list is pristine (all values empty) so we never wipe what the user typed.
  useEffect(() => {
    if (!open) return;
    const defs = kind === 'ozon' ? ozonFields(firstAccessType ?? 'api_key') : FIELD_DEFS[kind ?? ''] ?? [];
    if (defs.length === 0) return;
    const current = (form.getFieldValue('creds') as CredPair[] | undefined) ?? [];
    const pristine = current.length === 0 || current.every((c) => !c.value);
    if (pristine) {
      form.setFieldValue('creds', defs.map((d) => ({ key: d.key, value: '' })));
    }
  }, [kind, firstAccessType, open, form]);

  const onSubmit = async () => {
    const v = (await form.validateFields()) as {
      kind: string;
      label: string;
      access?: AccessPair[];
      creds?: CredPair[];
      expires_at?: Dayjs;
    };
    const connectorId = connectorForKind(v.kind);
    const expiresAt = v.expires_at ? v.expires_at.toISOString() : null;

    // Build the credentials JSON object from the key/value rows (skip empties).
    const credentials: Record<string, string> = {};
    for (const c of v.creds ?? []) {
      if (c.key && c.value) credentials[c.key] = c.value;
    }

    // Each non-empty "Доступ" row becomes its own token (the schema stores one
    // access_branch per row, so multiple branches = multiple tokens, exactly the
    // "MULTIPLE per MP for different access_branch" pattern from the migration).
    const accessRows = (v.access ?? []).filter((a) => a && a.branch);

    try {
      if (editing) {
        const patch: Record<string, unknown> = {
          kind: v.kind,
          connector_id: connectorId,
          label: v.label,
          access_branch: accessRows[0]?.branch ?? null,
          access_type: accessRows[0]?.type ?? null,
          expires_at: expiresAt,
        };
        // On edit, credentials are optional — omit when no value was filled so the
        // stored (encrypted) payload is preserved.
        if (Object.keys(credentials).length > 0) patch.credentials = credentials;
        await api.patch(`/admin/tokens/${editing.id}`, patch);
        message.success('Токен обновлён');
      } else {
        const rows: AccessPair[] =
          accessRows.length > 0 ? accessRows : [{ branch: undefined, type: undefined }];
        const results = await Promise.allSettled(
          rows.map((a) =>
            api.post('/admin/tokens', {
              kind: v.kind,
              connector_id: connectorId,
              label: v.label,
              access_branch: a.branch ?? null,
              access_type: a.type ?? null,
              expires_at: expiresAt,
              credentials,
            }),
          ),
        );
        const ok = results.filter((r) => r.status === 'fulfilled').length;
        const fail = results.length - ok;
        if (fail === 0) message.success(rows.length > 1 ? `Создано токенов: ${rows.length}` : 'Токен создан');
        else if (ok === 0) message.error('Ошибка создания');
        else message.warning(`Создано: ${ok}, ошибок: ${fail}`);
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

  const valuePlaceholder = editing ? 'оставьте пустым, чтобы не менять' : 'Value';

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
        width={560}
        destroyOnClose
      >
        <Form layout="vertical" form={form} onFinish={() => void onSubmit()}>
          {/* Тип токена — connector_id выводится автоматически из kind (не поле). */}
          <Form.Item label="Тип токена" name="kind" rules={[{ required: true, message: 'Выберите тип' }]}>
            <Select options={KIND_OPTIONS} disabled={!!editing} />
          </Form.Item>

          <Form.Item label="Название" name="label" rules={[{ required: true, message: 'Введите название' }]}>
            <Input placeholder="Напр. WB статистика (основной)" />
          </Form.Item>

          {/* Доступ (Ветка и Тип) — динамические строки. Каждая строка = отдельный токен. */}
          <Form.List name="access">
            {(fields, { add, remove }) => (
              <>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                  <Text>
                    Доступ (Ветка и Тип)
                    {!editing && (
                      <Text type="secondary" style={{ fontSize: 12 }}>
                        {' '}· каждая строка — отдельный токен
                      </Text>
                    )}
                  </Text>
                  {!editing && (
                    <Button
                      type="text"
                      size="small"
                      icon={<PlusOutlined />}
                      onClick={() => add({ type: 'api_key' })}
                    />
                  )}
                </div>
                {fields.map(({ key, name }) => (
                  <Space key={key} align="baseline" style={{ display: 'flex', marginBottom: 8, flexWrap: 'wrap' }}>
                    <Form.Item name={[name, 'branch']} noStyle>
                      <Input placeholder="Ветка (statistics/fbo...)" style={{ width: 200 }} />
                    </Form.Item>
                    <Form.Item name={[name, 'type']} noStyle>
                      <Select options={ACCESS_TYPE_OPTIONS} style={{ width: 170 }} allowClear />
                    </Form.Item>
                    {!editing && (
                      <MinusCircleOutlined
                        onClick={() => remove(name)}
                        style={{ color: '#dc3545', fontSize: 16, padding: '12px 0' }}
                      />
                    )}
                  </Space>
                ))}
              </>
            )}
          </Form.List>

          <Form.Item label="Дата истечения" name="expires_at" style={{ marginTop: 8 }}>
            <DatePicker showTime style={{ width: '100%' }} />
          </Form.Item>

          {/* Ключи доступа (Header Key / Value) — динамические строки, предзаполнены по типу. */}
          <Form.List name="creds">
            {(fields, { add, remove }) => (
              <>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                  <Text>Ключи доступа (Header Key / Value)</Text>
                  <Button type="text" size="small" icon={<PlusOutlined />} onClick={() => add({ key: '', value: '' })} />
                </div>
                {fields.map(({ key, name }) => (
                  <Space key={key} align="baseline" style={{ display: 'flex', marginBottom: 8, flexWrap: 'wrap' }}>
                    <Form.Item name={[name, 'key']} noStyle>
                      <Input placeholder="Key (напр. Authorization)" style={{ width: 180 }} />
                    </Form.Item>
                    <Form.Item name={[name, 'value']} noStyle>
                      <Input.Password placeholder={valuePlaceholder} style={{ width: 200 }} />
                    </Form.Item>
                    <MinusCircleOutlined
                      onClick={() => remove(name)}
                      style={{ color: '#dc3545', fontSize: 16, padding: '12px 0' }}
                    />
                  </Space>
                ))}
              </>
            )}
          </Form.List>
        </Form>
      </Modal>
    </>
  );
}
