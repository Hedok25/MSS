import { useEffect, useState } from 'react';
import { Card, Form, Input, Button, Typography, App as AntdApp } from 'antd';
import { LockOutlined, MailOutlined } from '@ant-design/icons';
import { useNavigate, useLocation } from 'react-router-dom';
import api from '../api/client';
import { useAuth } from '../store/auth';
import { useMeta } from '../store/meta';

const { Title } = Typography;

export default function LoginPage() {
  const [loading, setLoading] = useState(false);
  const { setTokens, setUser } = useAuth();
  const { projectName, load: loadMeta } = useMeta();
  const nav = useNavigate();
  const loc = useLocation();
  const { message } = AntdApp.useApp();

  useEffect(() => {
    void loadMeta();
  }, [loadMeta]);

  const onFinish = async (values: { email: string; password: string }) => {
    setLoading(true);
    try {
      const res = await api.post('/auth/login', values);
      setTokens(res.data.access_token, res.data.refresh_token);
      setUser(res.data.user);
      const to = (loc.state as { from?: { pathname?: string } })?.from?.pathname ?? '/';
      nav(to, { replace: true });
    } catch (err: unknown) {
      const status = (err as { response?: { status?: number } }).response?.status;
      message.error(status === 401 ? 'Неверный email или пароль' : 'Ошибка входа');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#f0f2f5' }}>
      <Card style={{ width: 380 }}>
        <Title level={3} style={{ textAlign: 'center', marginBottom: 24 }}>{projectName}</Title>
        <Form layout="vertical" onFinish={onFinish} initialValues={{ email: '', password: '' }}>
          <Form.Item label="Email" name="email" rules={[{ required: true, type: 'email', message: 'Введите корректный email' }]}>
            <Input prefix={<MailOutlined />} placeholder="admin@example.com" autoComplete="username" />
          </Form.Item>
          <Form.Item label="Пароль" name="password" rules={[{ required: true, message: 'Введите пароль' }]}>
            <Input.Password prefix={<LockOutlined />} placeholder="••••••••" autoComplete="current-password" />
          </Form.Item>
          <Button type="primary" htmlType="submit" block loading={loading}>Войти</Button>
        </Form>
      </Card>
    </div>
  );
}
