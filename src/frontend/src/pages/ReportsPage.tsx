import { useCallback, useEffect, useState } from 'react';
import { Card, Table, Button, Space, Tag, Typography, App as AntdApp, Statistic, Row, Col } from 'antd';
import { PlayCircleOutlined } from '@ant-design/icons';
import api from '../api/client';

const { Title, Text } = Typography;

interface ReportItem {
  id: string;
  name: string;
  schedule: string;
  format: string;
}

interface QueueStats {
  pending: number;
  running: number;
  failed: number;
  done: number;
}

export default function ReportsPage() {
  const { message } = AntdApp.useApp();
  const [reports] = useState<ReportItem[]>([
    { id: 'sales:30', name: 'Продажи за 30 дней', schedule: 'agg:sales', format: 'sheet' },
    { id: 'stocks:today', name: 'Остатки на сегодня', schedule: 'agg:stocks', format: 'sheet' },
    { id: 'finance:30', name: 'Финансы за 30 дней', schedule: 'agg:finance', format: 'sheet' },
  ]);
  const [stats, setStats] = useState<QueueStats | null>(null);

  const loadStats = useCallback(async () => {
    try {
      const r = await api.get<QueueStats>('/admin/queue/stats');
      setStats(r.data);
    } catch {
      /* not authorized or transient */
    }
  }, []);

  useEffect(() => {
    void loadStats();
    const id = setInterval(() => void loadStats(), 5000);
    return () => clearInterval(id);
  }, [loadStats]);

  const run = async (r: ReportItem) => {
    try {
      const res = await api.post(`/admin/schedules/${encodeURIComponent(r.schedule)}/run`);
      message.success(`Отчёт запущен (job ${res.data.job_id})`);
    } catch {
      message.error('Не удалось запустить отчёт');
    }
  };

  return (
    <>
      <Title level={3}>Отчёты</Title>
      <Row gutter={[16, 16]} style={{ marginBottom: 16 }}>
        <Col xs={12} sm={6}><Card><Statistic title="В очереди" value={stats?.pending ?? 0} /></Card></Col>
        <Col xs={12} sm={6}><Card><Statistic title="Выполняется" value={stats?.running ?? 0} /></Card></Col>
        <Col xs={12} sm={6}><Card><Statistic title="Готово" value={stats?.done ?? 0} /></Card></Col>
        <Col xs={12} sm={6}><Card><Statistic title="Ошибок" value={stats?.failed ?? 0} valueStyle={{ color: (stats?.failed ?? 0) > 0 ? '#cf1322' : undefined }} /></Card></Col>
      </Row>

      <Card title="Доступные отчёты">
        <Table
          rowKey="id"
          dataSource={reports}
          pagination={false}
          columns={[
            { title: 'Отчёт', dataIndex: 'name', key: 'name' },
            { title: 'Расписание', dataIndex: 'schedule', key: 'schedule', render: (s: string) => <Tag color="blue">{s}</Tag> },
            { title: 'Формат', dataIndex: 'format', key: 'format', render: (f: string) => <Tag>{f}</Tag> },
            {
              title: 'Действия',
              key: 'actions',
              render: (_: unknown, r: ReportItem) => (
                <Space>
                  <Button type="primary" icon={<PlayCircleOutlined />} onClick={() => void run(r)}>
                    Запустить сейчас
                  </Button>
                </Space>
              ),
            },
          ]}
        />
        <Text type="secondary" style={{ display: 'block', marginTop: 12 }}>
          Результаты выгружаются в Google Sheets, если настроен GOOGLE_SPREADSHEET_ID. Статус очереди
          обновляется каждые 5 секунд.
        </Text>
      </Card>
    </>
  );
}
