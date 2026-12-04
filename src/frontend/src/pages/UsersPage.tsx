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
  App as AntdApp,
  Popconfirm,
} from 'antd';
import { PlusOutlined } from '@ant-design/icons';
import api from '../api/client';

const { Title } = Typography;

interface UserRow {
  id: string;
  email: string;
  role_name: 'OWNER' | 'MANAGER' | 'WAREHOUSE' | 'ANALYST';
  is_active: boolean;
  created_at: string;
  shop_access: string[];
}

const ROLES = ['OWNER', 'MANAGER', 'WAREHOUSE', 'ANALYST'] as const;
const MPS = ['wb', 'ozon', 'yandex'] as const;

export default function UsersPage() {
  const [users, setUsers] = useState<UserRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const [form] = Form.useForm();
  const { message } = AntdApp.useApp();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await api.get<{ data: UserRow[] }>('/admin/users');
      setUsers(r.data.data);
    } catch {
      message.error('Не удалось загрузить пользователей');
    } finally {
      setLoading(false);
    }
  }, [message]);

  useEffect(() => {
    void load();
  }, [load]);

  const onCreate = async (values: { email: string; password: string; role: string; marketplaces?: string[] }) => {
    try {
      await api.post('/admin/users', values);
      message.success('Пользователь создан');
      setOpen(false);
      form.resetFields();
      void load();
    } catch (err: unknown) {
      const status = (err as { response?: { status?: number; data?: { error?: string } } }).response?.status;
      message.error(status === 409 ? 'Email уже существует' : 'Ошибка создания');
    }
  };

  const toggleActive = async (u: UserRow) => {
    await api.patch(`/admin/users/${u.id}`, { is_active: !u.is_active });
    message.success(u.is_active ? 'Деактивирован' : 'Активирован');
    void load();
  };

  return (
    <>
      <Title level={3}>Пользователи и роли</Title>
      <Card
        extra={<Button type="primary" icon={<PlusOutlined />} onClick={() => setOpen(true)}>Добавить</Button>}
      >
        <Table
          rowKey="id"
          loading={loading}
          dataSource={users}
          pagination={false}
          columns={[
            { title: 'Email', dataIndex: 'email', key: 'email' },
            {
              title: 'Роль',
              dataIndex: 'role_name',
              key: 'role_name',
              render: (r: string) => <Tag color={r === 'OWNER' ? 'gold' : 'blue'}>{r}</Tag>,
            },
            {
              title: 'Доступ к МП',
              dataIndex: 'shop_access',
              key: 'shop_access',
              render: (mps: string[]) =>
                mps.length === 0 ? <Tag>все</Tag> : mps.map((m) => <Tag key={m}>{m}</Tag>),
            },
            {
              title: 'Активен',
              dataIndex: 'is_active',
              key: 'is_active',
              render: (v: boolean) => <Tag color={v ? 'green' : 'red'}>{v ? 'да' : 'нет'}</Tag>,
            },
            {
              title: 'Действия',
              key: 'actions',
              render: (_: unknown, u: UserRow) => (
                <Space>
                  <Popconfirm
                    title={u.is_active ? 'Деактивировать?' : 'Активировать?'}
                    onConfirm={() => void toggleActive(u)}
                  >
                    <Button size="small">{u.is_active ? 'Деактивировать' : 'Активировать'}</Button>
                  </Popconfirm>
                </Space>
              ),
            },
          ]}
        />
      </Card>

      <Modal
        title="Новый пользователь"
        open={open}
        onCancel={() => setOpen(false)}
        onOk={() => form.submit()}
        okText="Создать"
        cancelText="Отмена"
      >
        <Form layout="vertical" form={form} onFinish={onCreate} initialValues={{ role: 'MANAGER', marketplaces: [] }}>
          <Form.Item label="Email" name="email" rules={[{ required: true, type: 'email' }]}>
            <Input />
          </Form.Item>
          <Form.Item label="Пароль" name="password" rules={[{ required: true, min: 8 }]}>
            <Input.Password />
          </Form.Item>
          <Form.Item label="Роль" name="role" rules={[{ required: true }]}>
            <Select options={ROLES.map((r) => ({ value: r, label: r }))} />
          </Form.Item>
          <Form.Item label="Доступ к маркетплейсам" name="marketplaces">
            <Select
              mode="multiple"
              options={MPS.map((m) => ({ value: m, label: m }))}
              placeholder="Оставьте пустым для полного доступа"
            />
          </Form.Item>
        </Form>
      </Modal>
    </>
  );
}
