import { useCallback, useEffect, useState } from 'react';
import {
  Card,
  Tabs,
  Form,
  Input,
  Button,
  Table,
  Tag,
  Space,
  Switch,
  Typography,
  App as AntdApp,
  Alert,
  Select,
  Popconfirm,
  Tooltip,
  Upload,
} from 'antd';
import type { UploadProps } from 'antd';
import {
  ThunderboltOutlined,
  UploadOutlined,
  DeleteOutlined,
  PlusOutlined,
} from '@ant-design/icons';
import api from '../api/client';

const { Title, Text } = Typography;

interface ScheduleRow {
  id: string;
  task_name: string;
  cron_expression: string;
  is_active: boolean;
  last_run_at: string | null;
  last_status: string | null;
  last_error: string | null;
}

interface AuditRow {
  id: string;
  user_id: string | null;
  table_name: string;
  record_id: string;
  operation: string;
  created_at: string;
}

export default function SettingsPage() {
  const { message } = AntdApp.useApp();
  const [schedules, setSchedules] = useState<ScheduleRow[]>([]);
  const [audit, setAudit] = useState<AuditRow[]>([]);

  const loadSchedules = useCallback(async () => {
    try {
      const r = await api.get<{ data: ScheduleRow[] }>('/admin/schedules');
      setSchedules(r.data.data);
    } catch {
      message.error('Не удалось загрузить расписание');
    }
  }, [message]);

  const loadAudit = useCallback(async () => {
    try {
      const r = await api.get<{ data: AuditRow[] }>('/admin/audit?limit=100');
      setAudit(r.data.data);
    } catch {
      message.error('Не удалось загрузить аудит-лог');
    }
  }, [message]);

  useEffect(() => {
    void loadSchedules();
    void loadAudit();
  }, [loadSchedules, loadAudit]);

  const updateSchedule = async (s: ScheduleRow, cron: string) => {
    try {
      await api.put(`/admin/schedules/${encodeURIComponent(s.task_name)}`, {
        cron_expression: cron,
        is_active: s.is_active,
      });
      message.success('Расписание обновлено');
      void loadSchedules();
    } catch (err: unknown) {
      const msg = (err as { response?: { data?: { error?: string } } }).response?.data?.error ?? 'Ошибка';
      message.error(msg);
    }
  };

  const toggleSchedule = async (s: ScheduleRow, active: boolean) => {
    try {
      await api.patch(`/admin/schedules/${encodeURIComponent(s.task_name)}/toggle`, { is_active: active });
      void loadSchedules();
    } catch {
      message.error('Ошибка переключения');
    }
  };

  const runNow = async (s: ScheduleRow) => {
    try {
      const r = await api.post(`/admin/schedules/${encodeURIComponent(s.task_name)}/run`);
      message.success(`Запущено (job ${r.data.job_id})`);
      // The worker mirrors the result onto the schedule within seconds; refresh shortly.
      setTimeout(() => void loadSchedules(), 4000);
    } catch {
      message.error('Не удалось запустить');
    }
  };

  return (
    <>
      <Title level={3}>Настройки</Title>
      <Tabs
        items={[
          {
            key: 'schedules',
            label: 'Расписание задач',
            children: (
              <Card>
                <Table
                  rowKey="task_name"
                  dataSource={schedules}
                  pagination={false}
                  columns={[
                    { title: 'Задача', dataIndex: 'task_name', key: 'task_name' },
                    {
                      title: 'Cron',
                      dataIndex: 'cron_expression',
                      key: 'cron_expression',
                      render: (v: string, row: ScheduleRow) => (
                        <Input
                          style={{ width: 180 }}
                          defaultValue={v}
                          onBlur={(e) => {
                            if (e.target.value !== v) void updateSchedule(row, e.target.value);
                          }}
                        />
                      ),
                    },
                    {
                      title: 'Активно',
                      dataIndex: 'is_active',
                      key: 'is_active',
                      render: (v: boolean, row: ScheduleRow) => (
                        <Switch checked={v} onChange={(c) => void toggleSchedule(row, c)} />
                      ),
                    },
                    {
                      title: 'Последний запуск',
                      dataIndex: 'last_run_at',
                      key: 'last_run_at',
                      render: (v: string | null) =>
                        v ? (
                          <Text>{new Date(v).toLocaleString()}</Text>
                        ) : (
                          <Text type="secondary">—</Text>
                        ),
                    },
                    {
                      title: 'Результат',
                      key: 'result',
                      render: (_: unknown, row: ScheduleRow) => {
                        if (!row.last_status) return <Text type="secondary">—</Text>;
                        if (row.last_status === 'DONE')
                          return (
                            <Tooltip title="Успешно">
                              <span style={{ fontSize: 18 }}>✅</span>
                            </Tooltip>
                          );
                        if (row.last_status === 'FAILED')
                          return (
                            <Tooltip title={row.last_error || 'Ошибка выполнения'}>
                              <span style={{ fontSize: 18 }}>❌</span>
                            </Tooltip>
                          );
                        if (row.last_status === 'QUEUED')
                          return (
                            <Tooltip title="В очереди">
                              <span style={{ fontSize: 18 }}>⏳</span>
                            </Tooltip>
                          );
                        return <Tag>{row.last_status}</Tag>;
                      },
                    },
                    {
                      title: 'Действия',
                      key: 'actions',
                      render: (_: unknown, row: ScheduleRow) => (
                        <Button size="small" icon={<ThunderboltOutlined />} onClick={() => void runNow(row)}>
                          Запустить сейчас
                        </Button>
                      ),
                    },
                  ]}
                />
              </Card>
            ),
          },
          {
            key: 'gsheets',
            label: 'Google Таблицы',
            children: <GoogleSheetsSection />,
          },
          {
            key: 'audit',
            label: 'Аудит-лог',
            children: (
              <Card>
                <Table
                  rowKey="id"
                  dataSource={audit}
                  size="small"
                  pagination={{ pageSize: 20 }}
                  columns={[
                    { title: 'Время', dataIndex: 'created_at', key: 'created_at', render: (v: string) => new Date(v).toLocaleString() },
                    { title: 'Пользователь', dataIndex: 'user_id', key: 'user_id' },
                    { title: 'Таблица', dataIndex: 'table_name', key: 'table_name' },
                    { title: 'Запись', dataIndex: 'record_id', key: 'record_id', ellipsis: true },
                    {
                      title: 'Операция',
                      dataIndex: 'operation',
                      key: 'operation',
                      render: (o: string) => {
                        const color = o === 'DELETE' ? 'red' : o === 'UPDATE' ? 'orange' : 'green';
                        return <Tag color={color}>{o}</Tag>;
                      },
                    },
                  ]}
                />
              </Card>
            ),
          },
        ]}
      />
    </>
  );
}

// ---------------------------------------------------------------------------
// Google Sheets configuration tab (Task 5): service accounts (file upload),
// sheets and ranges — add + delete. creds JSON is encrypted server-side and
// never returned by GET. If no service account exists, a warning is shown.
// ---------------------------------------------------------------------------

interface GsAccountRow {
  id: string;
  unique_key: string;
  name: string;
  is_active: boolean;
  updated_at: string;
}
interface GsSheetRow {
  id: string;
  unique_key: string;
  spreadsheet_id: string;
  sheet_id: number | null;
  sheet_name: string;
  name: string;
  account_key: string;
  updated_at: string;
}
interface GsRangeRow {
  id: string;
  unique_key: string;
  range: string;
  name: string;
  sheet_key: string;
  updated_at: string;
}

function GoogleSheetsSection() {
  const { message } = AntdApp.useApp();
  const [accounts, setAccounts] = useState<GsAccountRow[]>([]);
  const [sheets, setSheets] = useState<GsSheetRow[]>([]);
  const [ranges, setRanges] = useState<GsRangeRow[]>([]);
  const [saForm] = Form.useForm();
  const [sheetForm] = Form.useForm();
  const [rangeForm] = Form.useForm();
  const [credsJson, setCredsJson] = useState<string | null>(null);
  const [credsFileName, setCredsFileName] = useState('');
  const [savingSa, setSavingSa] = useState(false);
  const [savingSheet, setSavingSheet] = useState(false);
  const [savingRange, setSavingRange] = useState(false);

  const load = useCallback(async () => {
    try {
      const [a, s, r] = await Promise.all([
        api.get<{ data: GsAccountRow[] }>('/admin/gsheets/service-accounts'),
        api.get<{ data: GsSheetRow[] }>('/admin/gsheets/sheets'),
        api.get<{ data: GsRangeRow[] }>('/admin/gsheets/ranges'),
      ]);
      setAccounts(a.data.data);
      setSheets(s.data.data);
      setRanges(r.data.data);
    } catch {
      message.error('Не удалось загрузить настройки Google Таблиц');
    }
  }, [message]);

  useEffect(() => {
    void load();
  }, [load]);

  // ---- service accounts ----
  const uploadProps: UploadProps = {
    accept: '.json,application/json',
    showUploadList: false,
    beforeUpload: (file) => {
      const reader = new FileReader();
      reader.onload = () => {
        const text = String(reader.result ?? '');
        setCredsJson(text);
        setCredsFileName(file.name);
        saForm.setFieldValue('name', file.name.replace(/\.json$/i, ''));
      };
      reader.onerror = () => message.error('Не удалось прочитать файл');
      reader.readAsText(file);
      return false; // prevent antd auto-upload — we send the JSON via PUT
    },
  };

  const saveAccount = async (v: { key: string; name: string }) => {
    if (!credsJson) {
      message.error('Выберите файл сервисного аккаунта (.json)');
      return;
    }
    setSavingSa(true);
    try {
      await api.put(`/admin/gsheets/service-accounts/${encodeURIComponent(v.key)}`, {
        name: v.name,
        creds_json: credsJson,
        is_active: true,
      });
      message.success('Сервисный аккаунт сохранён');
      saForm.resetFields();
      setCredsJson(null);
      setCredsFileName('');
      void load();
    } catch {
      message.error('Ошибка сохранения сервисного аккаунта');
    } finally {
      setSavingSa(false);
    }
  };

  const deleteAccount = async (key: string) => {
    try {
      await api.delete(`/admin/gsheets/service-accounts/${encodeURIComponent(key)}`);
      message.success('Сервисный аккаунт удалён');
      void load();
    } catch {
      message.error('Ошибка удаления');
    }
  };

  // ---- sheets ----
  const saveSheet = async (v: {
    key: string;
    account_key: string;
    spreadsheet_id: string;
    sheet_name: string;
    name: string;
  }) => {
    setSavingSheet(true);
    try {
      await api.put(`/admin/gsheets/sheets/${encodeURIComponent(v.key)}`, {
        account_key: v.account_key,
        spreadsheet_id: v.spreadsheet_id,
        sheet_name: v.sheet_name,
        name: v.name,
      });
      message.success('Лист добавлен');
      sheetForm.resetFields();
      void load();
    } catch {
      message.error('Ошибка сохранения листа');
    } finally {
      setSavingSheet(false);
    }
  };

  const deleteSheet = async (key: string) => {
    try {
      await api.delete(`/admin/gsheets/sheets/${encodeURIComponent(key)}`);
      message.success('Лист удалён');
      void load();
    } catch {
      message.error('Ошибка удаления');
    }
  };

  // ---- ranges ----
  const saveRange = async (v: { key: string; sheet_key: string; range: string; name: string }) => {
    setSavingRange(true);
    try {
      await api.put(`/admin/gsheets/ranges/${encodeURIComponent(v.key)}`, {
        sheet_key: v.sheet_key,
        range: v.range,
        name: v.name,
      });
      message.success('Диапазон добавлен');
      rangeForm.resetFields();
      void load();
    } catch {
      message.error('Ошибка сохранения диапазона');
    } finally {
      setSavingRange(false);
    }
  };

  const deleteRange = async (key: string) => {
    try {
      await api.delete(`/admin/gsheets/ranges/${encodeURIComponent(key)}`);
      message.success('Диапазон удалён');
      void load();
    } catch {
      message.error('Ошибка удаления');
    }
  };

  const noAccounts = accounts.length === 0;

  return (
    <Space direction="vertical" size="large" style={{ display: 'flex' }}>
      {/* ---- Service accounts ---- */}
      <Card title="Сервисные аккаунты" size="small">
        {noAccounts && (
          <Alert
            type="warning"
            showIcon
            message="Сервисный аккаунт не загружен"
            description="Загрузите JSON-ключ сервисного аккаунта Google, чтобы включить запись в таблицы. Без него cron-задачи записи в Google Таблицы будут пропускаться."
            style={{ marginBottom: 16 }}
          />
        )}
        <Form form={saForm} layout="inline" onFinish={saveAccount} style={{ marginBottom: 16, flexWrap: 'wrap', gap: 8 }}>
          <Form.Item name="key" label="Key" rules={[{ required: true, message: 'Введите key' }]}>
            <Input placeholder="например, default" style={{ width: 160 }} />
          </Form.Item>
          <Form.Item name="name" label="Название" rules={[{ required: true, message: 'Введите название' }]}>
            <Input placeholder="для себя" style={{ width: 220 }} />
          </Form.Item>
          <Form.Item label="Файл">
            <Upload {...uploadProps}>
              <Button icon={<UploadOutlined />}>{credsFileName || 'Выбрать .json'}</Button>
            </Upload>
          </Form.Item>
          <Form.Item>
            <Button type="primary" htmlType="submit" icon={<PlusOutlined />} loading={savingSa}>
              Добавить
            </Button>
          </Form.Item>
        </Form>
        {!noAccounts && (
          <Table
            rowKey="unique_key"
            size="small"
            pagination={false}
            dataSource={accounts}
            columns={[
              { title: 'Key', dataIndex: 'unique_key', key: 'unique_key' },
              { title: 'Название', dataIndex: 'name', key: 'name' },
              {
                title: 'Обновлён',
                dataIndex: 'updated_at',
                key: 'updated_at',
                render: (v: string) => new Date(v).toLocaleString(),
              },
              {
                title: '',
                key: 'actions',
                width: 80,
                render: (_: unknown, row: GsAccountRow) => (
                  <Popconfirm
                    title="Удалить сервисный аккаунт?"
                    description="Связанные листы и диапазоны будут удалены каскадно."
                    onConfirm={() => void deleteAccount(row.unique_key)}
                  >
                    <Button danger size="small" icon={<DeleteOutlined />} />
                  </Popconfirm>
                ),
              },
            ]}
          />
        )}
      </Card>

      {/* ---- Sheets ---- */}
      <Card title="Листы" size="small">
        {noAccounts ? (
          <Text type="secondary">Сначала добавьте сервисный аккаунт выше.</Text>
        ) : (
          <>
            <Form
              form={sheetForm}
              layout="inline"
              onFinish={saveSheet}
              style={{ marginBottom: 16, flexWrap: 'wrap', gap: 8 }}
            >
              <Form.Item name="key" label="Key" rules={[{ required: true }]}>
                <Input placeholder="например, proxyapi_logs" style={{ width: 180 }} />
              </Form.Item>
              <Form.Item name="account_key" label="Аккаунт" rules={[{ required: true }]}>
                <Select style={{ width: 160 }} placeholder="выбрать">
                  {accounts.map((a) => (
                    <Select.Option key={a.unique_key} value={a.unique_key}>
                      {a.unique_key}
                    </Select.Option>
                  ))}
                </Select>
              </Form.Item>
              <Form.Item name="spreadsheet_id" label="Spreadsheet ID" rules={[{ required: true }]}>
                <Input style={{ width: 220 }} />
              </Form.Item>
              <Form.Item name="sheet_name" label="Лист (tab)" rules={[{ required: true }]}>
                <Input style={{ width: 160 }} placeholder="Logs" />
              </Form.Item>
              <Form.Item name="name" label="Название" rules={[{ required: true }]}>
                <Input style={{ width: 180 }} placeholder="для себя" />
              </Form.Item>
              <Form.Item>
                <Button type="primary" htmlType="submit" icon={<PlusOutlined />} loading={savingSheet}>
                  Добавить
                </Button>
              </Form.Item>
            </Form>
            <Table
              rowKey="unique_key"
              size="small"
              pagination={false}
              dataSource={sheets}
              columns={[
                { title: 'Key', dataIndex: 'unique_key', key: 'unique_key' },
                { title: 'Spreadsheet', dataIndex: 'spreadsheet_id', key: 'spreadsheet_id', ellipsis: true },
                { title: 'Лист', dataIndex: 'sheet_name', key: 'sheet_name' },
                { title: 'Аккаунт', dataIndex: 'account_key', key: 'account_key' },
                { title: 'Название', dataIndex: 'name', key: 'name' },
                {
                  title: '',
                  key: 'actions',
                  width: 80,
                  render: (_: unknown, row: GsSheetRow) => (
                    <Popconfirm
                      title="Удалить лист?"
                      description="Связанные диапазоны будут удалены каскадно."
                      onConfirm={() => void deleteSheet(row.unique_key)}
                    >
                      <Button danger size="small" icon={<DeleteOutlined />} />
                    </Popconfirm>
                  ),
                },
              ]}
            />
          </>
        )}
      </Card>

      {/* ---- Ranges ---- */}
      <Card title="Диапазоны" size="small">
        {sheets.length === 0 ? (
          <Text type="secondary">Сначала добавьте лист выше.</Text>
        ) : (
          <>
            <Form
              form={rangeForm}
              layout="inline"
              onFinish={saveRange}
              style={{ marginBottom: 16, flexWrap: 'wrap', gap: 8 }}
            >
              <Form.Item name="key" label="Key" rules={[{ required: true }]}>
                <Input placeholder="например, logs_all" style={{ width: 180 }} />
              </Form.Item>
              <Form.Item name="sheet_key" label="Лист" rules={[{ required: true }]}>
                <Select style={{ width: 180 }} placeholder="выбрать">
                  {sheets.map((s) => (
                    <Select.Option key={s.unique_key} value={s.unique_key}>
                      {s.unique_key}
                    </Select.Option>
                  ))}
                </Select>
              </Form.Item>
              <Form.Item name="range" label="Диапазон" rules={[{ required: true }]}>
                <Input style={{ width: 180 }} placeholder="A1:Z501" />
              </Form.Item>
              <Form.Item name="name" label="Название" rules={[{ required: true }]}>
                <Input style={{ width: 200 }} placeholder="для себя" />
              </Form.Item>
              <Form.Item>
                <Button type="primary" htmlType="submit" icon={<PlusOutlined />} loading={savingRange}>
                  Добавить
                </Button>
              </Form.Item>
            </Form>
            <Table
              rowKey="unique_key"
              size="small"
              pagination={false}
              dataSource={ranges}
              columns={[
                { title: 'Key', dataIndex: 'unique_key', key: 'unique_key' },
                { title: 'Диапазон', dataIndex: 'range', key: 'range' },
                { title: 'Лист', dataIndex: 'sheet_key', key: 'sheet_key' },
                { title: 'Название', dataIndex: 'name', key: 'name' },
                {
                  title: '',
                  key: 'actions',
                  width: 80,
                  render: (_: unknown, row: GsRangeRow) => (
                    <Popconfirm
                      title="Удалить диапазон?"
                      onConfirm={() => void deleteRange(row.unique_key)}
                    >
                      <Button danger size="small" icon={<DeleteOutlined />} />
                    </Popconfirm>
                  ),
                },
              ]}
            />
          </>
        )}
      </Card>
    </Space>
  );
}
