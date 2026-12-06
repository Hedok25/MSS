import { useEffect, useMemo } from 'react';
import { Layout as AntdLayout, Menu, theme, Avatar, Dropdown, Space, Typography } from 'antd';
import {
  DashboardOutlined,
  KeyOutlined,
  TableOutlined,
  TeamOutlined,
  SettingOutlined,
  FileTextOutlined,
  LogoutOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { Link, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../store/auth';
import { useMeta } from '../store/meta';

const { Header, Sider, Content } = AntdLayout;
const { Text } = Typography;

/**
 * App shell — sidebar with the canonical sections + a header with the current
 * user's avatar and a logout dropdown. Menu items are filtered by role so
 * MANAGERs never see the Users & Roles link, etc.
 */
export default function Layout() {
  const location = useLocation();
  const navigate = useNavigate();
  const { user, logout } = useAuth();
  const { projectName, load: loadMeta } = useMeta();
  const { token: { colorBgContainer } } = theme.useToken();

  useEffect(() => {
    void loadMeta();
  }, [loadMeta]);

  const items = useMemo(() => {
    const base = [
      { key: '/', icon: <DashboardOutlined />, label: <Link to="/">Дашборд</Link> },
      { key: '/data', icon: <TableOutlined />, label: <Link to="/data">Данные МП</Link> },
      { key: '/reports', icon: <FileTextOutlined />, label: <Link to="/reports">Отчёты</Link> },
    ];
    const tokensItem = {
      key: '/tokens',
      icon: <KeyOutlined />,
      label: <Link to="/tokens">Токены</Link>,
    };
    const admin = [
      { key: '/users', icon: <TeamOutlined />, label: <Link to="/users">Пользователи</Link> },
      { key: '/settings', icon: <SettingOutlined />, label: <Link to="/settings">Настройки</Link> },
    ];
    const tokenRoles = ['OWNER', 'ADMIN', 'DIRECTOR'];
    const showTokens = !!user && tokenRoles.includes(user.role);
    const showAdmin = user?.role === 'OWNER';
    return [...base, ...(showTokens ? [tokensItem] : []), ...(showAdmin ? admin : [])];
  }, [user?.role]);

  const selected = useMemo(() => {
    const path = location.pathname;
    // Highlight the matching top-level segment.
    const match = items.find((i) => i.key !== '/' && path.startsWith(i.key));
    return match ? [match.key] : ['/'];
  }, [location.pathname, items]);

  return (
    <AntdLayout style={{ minHeight: '100vh' }}>
      <Sider
        breakpoint="lg"
        collapsedWidth={0}
        style={{ background: '#001529' }}
      >
        <div style={{ color: '#fff', textAlign: 'center', padding: '16px 0', fontWeight: 600 }}>
          {projectName}
        </div>
        <Menu
          theme="dark"
          mode="inline"
          selectedKeys={selected}
          items={items}
          style={{ background: 'transparent' }}
        />
      </Sider>
      <AntdLayout>
        <Header style={{ background: colorBgContainer, padding: '0 16px', display: 'flex', justifyContent: 'flex-end', alignItems: 'center' }}>
          <Dropdown
            menu={{
              items: [
                {
                  key: 'logout',
                  icon: <LogoutOutlined />,
                  label: 'Выйти',
                  onClick: () => {
                    logout();
                    navigate('/login');
                  },
                },
              ],
            }}
          >
            <Space style={{ cursor: 'pointer' }}>
              <Avatar icon={<UserOutlined />} />
              <Text>{user?.email || 'пользователь'} · {user?.role}</Text>
            </Space>
          </Dropdown>
        </Header>
        <Content style={{ margin: 16 }}>
          <Outlet />
        </Content>
      </AntdLayout>
    </AntdLayout>
  );
}
