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
} from 'antd';
import { SaveOutlined, ThunderboltOutlined } from '@ant-design/icons';
import api from '../api/client';

const { Title, Text } = Typography;

interface SecretRow {
  key_name: string;
  updated_at: string;
  updated_by: string | null;
}

interface ScheduleRow {
  id: string;
  task_name: string;
  cron_expression: string;
  is_active: boolean;
  last_run_at: string | null;
  last_status: string | null;
}

interface AuditRow {
  id: string;
  user_id: string | null;
  table_name: string;
  record_id: string;
  operation: string;
  created_at: string;
}

const SECRET_FIELDS = [
  { key: 'wb:token', label: 'WB API Token' },
  { key: 'ozon:client_id', label: 'Ozon Client-Id' },
  { key: 'ozon:api_key', label: 'Ozon Api-Key' },
  { key: 'yandex:campaign_id', label: 'Yandex Campaign Id' },
  { key: 'yandex:token', label: 'Yandex Token' },
];

export default function SettingsPage() {
  const { message } = AntdApp.useApp();
  const [secrets, setSecrets] = useState<SecretRow[]>([]);
  const [schedules, setSchedules] = useState<ScheduleRow[]>([]);
  const [audit, setAudit] = useState<AuditRow[]>([]);
  const [tokenForm] = Form.useForm();
  const [savingKey, setSavingKey] = useState<string | null>(null);

  const loadSecrets = useCallback(async () => {
    try {
      const r = await api.get<{ data: SecretRow[] }>('/seller/secrets');
      setSecrets(r.data.data);
    } catch {
      message.error('Не удалось загрузить секреты');
    }
  }, [message]);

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
    void loadSecrets();
    void loadSchedules();
    void loadAudit();
  }, [loadSecrets, loadSchedules, loadAudit]);

  const saveSecret = async (key: string, value: string) => {
    setSavingKey(key);
    try {
      await api.put(`/seller/secrets/${encodeURIComponent(key)}`, { value });
      message.success(`Сохранено: ${key}`);
      void loadSecrets();
    } catch {
      message.error('Ошибка сохранения секрета');
    } finally {
      setSavingKey(null);
    }
  };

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
            key: 'tokens',
            label: 'Токены МП',
            children: (
              <Card>
                <Text type="secondary">
                  Токены шифруются (AES-256-GCM) и сохраняются в БД. После первого сохранения
                  переменные окружения игнорируются.
                </Text>
                <Space direction="vertical" size="middle" style={{ display: 'flex', marginTop: 16 }}>
                  {SECRET_FIELDS.map(({ key, label }) => {
                    const meta = secrets.find((s) => s.key_name === key);
                    return (
                      <Form
                        key={key}
                        layout="inline"
                        onFinish={(v) => saveSecret(key, v.value as string)}
                      >
                        <Form.Item label={label} name="value" style={{ flex: 1, minWidth: 280 }}>
                          <Input.Password placeholder={meta ? '•••••••• (сохранено)' : 'Введите значение'} />
                        </Form.Item>
                        <Form.Item>
                          <Button
                            type="primary"
                            htmlType="submit"
                            icon={<SaveOutlined />}
                            loading={savingKey === key}
                          >
                            Сохранить
                          </Button>
                        </Form.Item>
                        {meta && (
                          <Text type="secondary">
                            Обновлено: {new Date(meta.updated_at).toLocaleString()}
                          </Text>
                        )}
                      </Form>
                    );
                  })}
                </Space>
              </Card>
            ),
          },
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
                        <Input.Group compact style={{ display: 'flex' }}>
                          <Input
                            style={{ width: 180 }}
                            defaultValue={v}
                            onBlur={(e) => {
                              if (e.target.value !== v) void updateSchedule(row, e.target.value);
                            }}
                          />
                        </Input.Group>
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
                      key: 'last',
                      render: (_: unknown, row: ScheduleRow) =>
                        row.last_run_at ? (
                          <Space>
                            <Text>{new Date(row.last_run_at).toLocaleString()}</Text>
                            {row.last_status && <Tag>{row.last_status}</Tag>}
                          </Space>
                        ) : (
                          <Text type="secondary">—</Text>
                        ),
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
