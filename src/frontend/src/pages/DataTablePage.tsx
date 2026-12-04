import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Card,
  Table,
  type TableColumnsType,
  Select,
  Input,
  Space,
  Button,
  Popconfirm,
  Typography,
  Tag,
  App as AntdApp,
} from 'antd';
import { DeleteOutlined, EditOutlined, ReloadOutlined } from '@ant-design/icons';
import api from '../api/client';
import { useAuth } from '../store/auth';

const { Title, Text } = Typography;

interface RegistryItem {
  table_name: string;
  marketplace: string | null;
  branch: string;
  unique_keys: string[];
  config: { requiredRoles?: string[] };
}

interface RowData {
  id: string;
  [k: string]: unknown;
}

interface ListResponse {
  data: RowData[];
  total: number;
  page: number;
  pageSize: number;
}

const PAGE_SIZE = 50;

export default function DataTablePage() {
  const { user } = useAuth();
  const [registry, setRegistry] = useState<RegistryItem[]>([]);
  const [table, setTable] = useState<string | undefined>();
  const [data, setData] = useState<RowData[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [q, setQ] = useState('');
  const [loading, setLoading] = useState(false);
  const { message } = AntdApp.useApp();

  const canWrite = user?.role === 'OWNER' || user?.permissions.write === true;

  const loadRegistry = useCallback(async () => {
    try {
      const r = await api.get<{ data: RegistryItem[] }>('/crud');
      const visible = r.data.data.filter((t) => {
        if (!t.config.requiredRoles || t.config.requiredRoles.length === 0) return true;
        return user && t.config.requiredRoles.includes(user.role);
      });
      setRegistry(visible);
      if (!table && visible.length > 0) setTable(visible[0]!.table_name);
    } catch {
      message.error('Не удалось загрузить список таблиц');
    }
  }, [user, table, message]);

  const loadTable = useCallback(async () => {
    if (!table) return;
    setLoading(true);
    try {
      const r = await api.get<ListResponse>(`/crud/${table}`, {
        params: { page, pageSize: PAGE_SIZE, q: q || undefined },
      });
      setData(r.data.data);
      setTotal(r.data.total);
    } catch {
      message.error('Не удалось загрузить данные');
    } finally {
      setLoading(false);
    }
  }, [table, page, q, message]);

  useEffect(() => {
    void loadRegistry();
  }, [loadRegistry]);

  useEffect(() => {
    void loadTable();
  }, [loadTable]);

  const columns = useMemo<TableColumnsType<RowData>>(() => {
    if (data.length === 0) return [];
    const sample = data[0]!;
    const cols: TableColumnsType<RowData> = Object.keys(sample)
      .filter((k) => k !== 'body')
      .slice(0, 6)
      .map((k) => ({
        title: k,
        dataIndex: k,
        key: k,
        ellipsis: true,
        render: (v: unknown) =>
          typeof v === 'object' && v !== null ? <Text code>{JSON.stringify(v).slice(0, 80)}</Text> : String(v ?? ''),
      }));
    if (canWrite) {
      cols.push({
        title: 'Действия',
        key: '__actions',
        render: (_, record) => (
          <Space>
            <Button size="small" icon={<EditOutlined />} disabled>Изменить</Button>
            <Popconfirm
              title="Удалить запись?"
              onConfirm={async () => {
                try {
                  await api.delete(`/crud/${table}/${record.id}`);
                  message.success('Удалено');
                  void loadTable();
                } catch {
                  message.error('Ошибка удаления');
                }
              }}
            >
              <Button size="small" danger icon={<DeleteOutlined />}>Удалить</Button>
            </Popconfirm>
          </Space>
        ),
      });
    }
    return cols;
  }, [data, canWrite, table, message, loadTable]);

  return (
    <>
      <Title level={3}>Данные маркетплейсов</Title>
      <Card>
        <Space style={{ marginBottom: 16, width: '100%', flexWrap: 'wrap' }}>
          <Select
            style={{ minWidth: 240 }}
            placeholder="Выберите таблицу"
            value={table}
            onChange={(v) => {
              setTable(v);
              setPage(1);
            }}
            options={registry.map((t) => ({
              value: t.table_name,
              label: (
                <Space>
                  <Text>{t.table_name}</Text>
                  {t.marketplace && <Tag color="blue">{t.marketplace}</Tag>}
                </Space>
              ),
            }))}
          />
          <Input.Search
            allowClear
            placeholder="Поиск по данным…"
            style={{ width: 260 }}
            onSearch={(v) => {
              setQ(v);
              setPage(1);
            }}
          />
          <Button icon={<ReloadOutlined />} onClick={() => void loadTable()}>Обновить</Button>
        </Space>
        <Table
          rowKey="id"
          loading={loading}
          dataSource={data}
          columns={columns}
          pagination={{
            current: page,
            pageSize: PAGE_SIZE,
            total,
            onChange: (p) => setPage(p),
            showSizeChanger: false,
          }}
          scroll={{ x: 'max-content' }}
        />
      </Card>
    </>
  );
}
