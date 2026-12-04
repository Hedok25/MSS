import { useCallback, useEffect, useState } from 'react';
import { Card, Col, Row, Statistic, Typography, Tag, Spin, Segmented, message } from 'antd';
import {
  ResponsiveContainer,
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
  Legend,
  BarChart,
  Bar,
} from 'recharts';
import api from '../api/client';

const { Title, Text } = Typography;

interface Kpis {
  days: number;
  orders: number;
  revenue: number;
  units: number;
  avg_check: number;
}

interface DynamicsRow {
  date: string;
  marketplace: string;
  orders: number;
  revenue: number;
}

interface FinanceRow {
  marketplace: string;
  revenue: number;
  commission: number;
  logistics: number;
  returns: number;
  net_profit: number;
}

interface HealthState {
  status: string;
  components?: unknown;
}

const MARKET_COLORS: Record<string, string> = {
  wb: '#fa541c',
  ozon: '#0050b3',
  yandex: '#531dab',
};

export default function DashboardPage() {
  const [range, setRange] = useState<number>(30);
  const [kpis, setKpis] = useState<Kpis | null>(null);
  const [dynamics, setDynamics] = useState<DynamicsRow[]>([]);
  const [finance, setFinance] = useState<FinanceRow[]>([]);
  const [health, setHealth] = useState<HealthState | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [k, d, f] = await Promise.all([
        api.get<Kpis>(`/seller/kpis?days=${range}`).then((r) => r.data),
        api.get<{ data: DynamicsRow[] }>(`/seller/sales/dynamics?days=${range}`).then((r) => r.data.data),
        api.get<{ data: FinanceRow[] }>(`/seller/finance?days=${range}`).then((r) => r.data.data),
      ]);
      setKpis(k);
      setDynamics(d);
      setFinance(f);
    } catch {
      message.error('Не удалось загрузить данные дашборда');
    } finally {
      setLoading(false);
    }
  }, [range]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    let active = true;
    const fetchHealth = async () => {
      try {
        const r = await api.get<HealthState>('/health/ready');
        if (active) setHealth(r.data);
      } catch {
        if (active) setHealth({ status: 'down' });
      }
    };
    void fetchHealth();
    const id = setInterval(() => void fetchHealth(), 30_000);
    return () => {
      active = false;
      clearInterval(id);
    };
  }, []);

  // Pivot dynamics by date for the multi-series line chart.
  const pivot = (() => {
    const byDate: Record<string, Record<string, number>> = {};
    for (const r of dynamics) {
      byDate[r.date] = byDate[r.date] ?? { wb: 0, ozon: 0, yandex: 0 };
      byDate[r.date][r.marketplace] = (byDate[r.date][r.marketplace] ?? 0) + Number(r.orders);
    }
    return Object.entries(byDate)
      .map(([date, mps]) => ({ date, ...mps }))
      .sort((a, b) => a.date.localeCompare(b.date));
  })();

  return (
    <>
      <Title level={3}>Дашборд</Title>
      <Segmented
        options={[
          { label: 'Сегодня', value: 1 },
          { label: 'Неделя', value: 7 },
          { label: 'Месяц', value: 30 },
        ]}
        value={range}
        onChange={(v) => setRange(Number(v))}
        style={{ marginBottom: 16 }}
      />

      <Row gutter={[16, 16]}>
        <Col xs={24} sm={12} lg={6}>
          <Card><Statistic title="Выручка" value={kpis?.revenue ?? 0} precision={2} suffix="₽" loading={loading} /></Card>
        </Col>
        <Col xs={24} sm={12} lg={6}>
          <Card><Statistic title="Заказы" value={kpis?.orders ?? 0} loading={loading} /></Card>
        </Col>
        <Col xs={24} sm={12} lg={6}>
          <Card><Statistic title="Товары" value={kpis?.units ?? 0} loading={loading} /></Card>
        </Col>
        <Col xs={24} sm={12} lg={6}>
          <Card><Statistic title="Средний чек" value={kpis?.avg_check ?? 0} precision={2} suffix="₽" loading={loading} /></Card>
        </Col>
      </Row>

      <Card title="Динамика заказов" style={{ marginTop: 16 }}>
        {loading ? (
          <Spin />
        ) : (
          <ResponsiveContainer width="100%" height={300}>
            <LineChart data={pivot}>
              <CartesianGrid strokeDasharray="3 3" />
              <XAxis dataKey="date" />
              <YAxis />
              <Tooltip />
              <Legend />
              <Line type="monotone" dataKey="wb" stroke={MARKET_COLORS.wb} dot={false} />
              <Line type="monotone" dataKey="ozon" stroke={MARKET_COLORS.ozon} dot={false} />
              <Line type="monotone" dataKey="yandex" stroke={MARKET_COLORS.yandex} dot={false} />
            </LineChart>
          </ResponsiveContainer>
        )}
      </Card>

      <Card title="Финансы по маркетплейсам" style={{ marginTop: 16 }}>
        <ResponsiveContainer width="100%" height={300}>
          <BarChart data={finance}>
            <CartesianGrid strokeDasharray="3 3" />
            <XAxis dataKey="marketplace" />
            <YAxis />
            <Tooltip />
            <Legend />
            <Bar dataKey="revenue" name="Выручка" fill="#1677ff" />
            <Bar dataKey="net_profit" name="Чистая прибыль" fill="#52c41a" />
            <Bar dataKey="commission" name="Комиссия" fill="#faad14" />
          </BarChart>
        </ResponsiveContainer>
      </Card>

      <Card title="Статус системы" style={{ marginTop: 16 }}>
        <Tag color={health?.status === 'ready' ? 'green' : 'red'}>
          {health?.status ?? '—'}
        </Tag>
        <Text type="secondary"> Health-check обновляется автоматически каждые 30 секунд.</Text>
      </Card>
    </>
  );
}
