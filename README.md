# mp-service

Унифицированная платформа для сбора, агрегации и аналитики данных с маркетплейсов
(WB / Ozon / Yandex) с веб-интерфейсом.

**Архитектура:** модульный монолит — **один процесс Node.js**, несколько модулей.
PostgreSQL — единственный источник истины (write), SQLite — read-only реплики
для быстрого чтения в API и фронтенде.

---

## Стек

| Компонент | Технология |
|-----------|------------|
| Runtime | Node.js 20 LTS |
| Язык | TypeScript (strict, ESM) |
| Backend | Fastify 4.28 + helmet, rate-limit, jwt, swagger, static, cors |
| Frontend | React 18 + Vite 5, Ant Design 5, Recharts, Zustand, React Router 6 |
| DB Primary | pg 8.11 (без ORM) |
| DB Replica | better-sqlite3 11 (readonly) |
| Migrations | SQL-файлы + таблица `migrations` |
| Queue | pg + `FOR UPDATE SKIP LOCKED` |
| Workers | workerpool 9 (threads, для CPU-задач) |
| Scheduler | node-cron 3 (динамический, из БД) |
| HTTP Client | axios 1.7 |
| Metrics | prom-client 15 |
| Logging | pino 9 |
| Validation | zod 3.23 |
| Security | bcryptjs, AES-256-GCM (node:crypto), JWT + Refresh |
| Backup | pg_dump (child_process) |
| Google | googleapis 140 |
| Process Manager | PM2 (`instances: 1`, `exec_mode: fork`) |
| Deployment | Git → Amvera, volume `/data/mp-service` |

**Не используется:** ORM (Prisma/Drizzle/TypeORM), PgBouncer, S3, Docker.

---

## Структура проекта

```
mp-service/
├── package.json
├── tsconfig.json
├── .env.example
├── pm2.config.cjs
├── amvera.json
├── start.sh
├── README.md
├── src/
│   ├── config/                  # zod-валидация env
│   ├── database/
│   │   ├── PostgresManager.ts   # pg.Pool
│   │   ├── SqliteReplicaManager.ts
│   │   ├── migrate.ts           # npm run migrate
│   │   └── migrations/
│   │       ├── 001_users_roles.sql
│   │       ├── 002_security.sql
│   │       ├── 003_system.sql
│   │       ├── 004_outbox.sql
│   │       ├── 005_aggregations.sql
│   │       └── 006_mp_tables.sql
│   ├── security/
│   │   ├── CryptoService.ts     # AES-256-GCM
│   │   ├── AuthService.ts       # bcrypt + JWT + API keys
│   │   ├── RbacMiddleware.ts    # requireAuth / rbac({permission,roles})
│   │   └── seedAdmin.ts         # npm run seed:admin
│   ├── replication/
│   │   ├── OutboxRepository.ts  # write Postgres + outbox в одной транзакции
│   │   └── ReplicationService.ts # drain outbox → SQLite + fullRefresh
│   ├── core/
│   │   ├── logger/              # Pino
│   │   ├── queue/
│   │   │   ├── QueueService.ts  # FOR UPDATE SKIP LOCKED
│   │   │   ├── WorkerPool.ts    # workerpool
│   │   │   ├── TaskRegistry.ts  # регистрация обработчиков
│   │   │   └── worker.cjs       # точка входа воркера
│   │   ├── scheduler/SchedulerService.ts  # node-cron из БД
│   │   ├── metrics/             # prom-client
│   │   ├── backup/BackupService.ts        # pg_dump
│   │   ├── google/GoogleSheetsService.ts
│   │   ├── AggregatorService.ts           # agg_sales / agg_stocks / agg_finance
│   │   └── TableRegistryService.ts        # реестр таблиц для CRUD
│   ├── api/
│   │   ├── gateway/
│   │   │   ├── createApp.ts     # Fastify factory
│   │   │   ├── plugins.ts       # helmet / rate-limit / cors / swagger
│   │   │   └── staticServe.ts   # раздача dist/frontend + SPA fallback
│   │   ├── auth/routes.ts       # /api/v1/auth/{login,refresh,me,logout}
│   │   ├── health/routes.ts     # /api/v1/health, /health/ready
│   │   ├── metrics/routes.ts    # /api/v1/metrics (Prometheus)
│   │   ├── crud/BaseCrudController.ts  # /api/v1/crud/:table ...
│   │   ├── seller/routes.ts     # /api/v1/seller/{kpis,dynamics,finance,reports,...}
│   │   ├── admin/
│   │   │   ├── usersRoutes.ts        # /api/v1/admin/users, /roles, /api-keys, /audit
│   │   │   └── schedulesRoutes.ts    # /api/v1/admin/schedules ...
│   │   ├── wb/adapter.ts        # WB адаптер
│   │   ├── ozon/adapter.ts      # Ozon адаптер
│   │   ├── yandex/adapter.ts    # Yandex адаптер
│   │   └── mp/
│   │       ├── httpClient.ts           # axios + прокси + ретраи
│   │       ├── MpCredentialsLoader.ts  # расшифровка токенов в память
│   │       └── MpRepository.ts         # upsert + outbox
│   ├── frontend/                # React SPA (отдельный package.json)
│   │   ├── package.json
│   │   ├── vite.config.ts
│   │   ├── tsconfig.json
│   │   ├── index.html
│   │   └── src/
│   │       ├── main.tsx, App.tsx, router.tsx
│   │       ├── store/auth.ts            # Zustand
│   │       ├── api/client.ts            # axios + JWT interceptor + refresh
│   │       ├── components/{Layout,PrivateRoute}.tsx
│   │       └── pages/{Login,Dashboard,DataTable,Users,Settings,Reports}Page.tsx
│   ├── shared/types.ts
│   └── index.ts                 # точка входа процесса
└── tests/
```

---

## Безопасность

- **Пароли** — bcrypt (`BCRYPT_ROUNDS=12`), в БД только `password_hash`.
- **JWT** — Access (15m) + Refresh (30d). Хеш refresh-токена хранится в
  `refresh_tokens`, отзыв через `revoked=true`. Refresh — single-use.
- **Токены МП** — AES-256-GCM в `encrypted_secrets` (`iv`, `auth_tag` отдельно).
  В память расшифровываются один раз при старте; ENV используется только для
  первого бэкап-миграции в БД.
- **API-ключи** — opaque `mp_<hex>`, в БД только SHA-256-хеш.
- **RBAC** — 4 роли (OWNER / MANAGER / WAREHOUSE / ANALYST) с JSONB-правами.
  MANAGER ограничивается `user_shop_access` до конкретных МП.
- **SQLite-реплики** не содержат `password_hash`, `token_hash`, `key_hash`,
  `encrypted_value` — список редиректится в `ReplicationService`.

---

## Развёртывание на Amvera

### 1. Подготовка окружения

```bash
cp .env.example .env

# Сгенерировать ключи
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"   # ENCRYPTION_KEY
node -e "console.log(require('crypto').randomBytes(48).toString('base64'))" # JWT_SECRET
node -e "console.log(require('crypto').randomBytes(48).toString('base64'))" # JWT_REFRESH_SECRET
```

Заполнить в `.env`: PostgreSQL-доступы, `ADMIN_EMAIL` / `ADMIN_PASSWORD`,
(опционально) токены МП — после первого старта они мигрируют в
`encrypted_secrets` и ENV можно очистить.

### 2. Локальная сборка

```bash
npm ci
npm run build:frontend   # React → dist/frontend
npm run build            # TS → dist/
npm run migrate          # применить миграции PG
node dist/security/seedAdmin.js   # создать OWNER + мигрировать секреты
node dist/index.js       # запуск
```

Открыть `http://localhost:3000` — раздаётся собранный фронтенд.
Swagger: `http://localhost:3000/api/v1/docs`.

### 3. Деплой на Amvera

1. Запушить репозиторий в Git, подключить к Amvera как Node.js-проект.
2. `amvera.json` уже настроен: сборка `npm ci && npm run build:all`,
   старт `node dist/index.js`, volume `/data/mp-service`, healthcheck
   `/api/v1/health`.
3. В переменные окружения Amvera внести всё из `.env.example`
   (с реальными значениями). `SQLITE_DIR`, `BACKUP_DIR`,
   `GOOGLE_SERVICE_ACCOUNT_PATH` уже указывают на volume.
4. При первом старте:
   - применятся миграции (`applyMigrations()` в `src/index.ts`);
   - создастся OWNER из `ADMIN_EMAIL` / `ADMIN_PASSWORD`;
   - токены МП из ENV зашифруются и сохранятся в БД;
   - SQLite-реплики наполнятся через `fullRefresh()`;
   - поднимутся scheduler, worker pool и Fastify.

### 4. Google Service Account

Положить JSON-ключ в `/data/mp-service/google/service-account.json` на volume.
Создать таблицу `KPIs` в целевом Google Sheet, дать сервисному аккаунту права
редактора. Указать `GOOGLE_SPREADSHEET_ID`.

---

## API

| Метод | Путь | Доступ | Описание |
|-------|------|--------|----------|
| POST | `/api/v1/auth/login` | public | JWT-пара |
| POST | `/api/v1/auth/refresh` | public | ротация refresh |
| GET  | `/api/v1/auth/me` | auth | профиль + права |
| POST | `/api/v1/auth/logout` | auth | отзыв refresh |
| GET  | `/api/v1/health` | public | liveness |
| GET  | `/api/v1/health/ready` | public | readiness + компоненты |
| GET  | `/api/v1/metrics` | public | Prometheus |
| GET  | `/api/v1/crud` | auth | список таблиц |
| GET  | `/api/v1/crud/:table` | auth | список (SQLite, фильтр/пагинация) |
| GET  | `/api/v1/crud/:table/:id` | auth | одна запись |
| POST | `/api/v1/crud/:table` | write | создать |
| PUT  | `/api/v1/crud/:table/:id` | write | обновить |
| DELETE | `/api/v1/crud/:table/:id` | write | удалить |
| GET  | `/api/v1/seller/kpis` | auth | KPI-карточки |
| GET  | `/api/v1/seller/sales/dynamics` | auth | ряд для графика |
| GET  | `/api/v1/seller/finance` | auth | финансы по МП |
| GET  | `/api/v1/seller/reports` | auth | список отчётов |
| GET  | `/api/v1/seller/secrets` | OWNER | метаданные секретов |
| PUT  | `/api/v1/seller/secrets/:key_name` | OWNER | сохранить секрет |
| GET  | `/api/v1/admin/users` | OWNER | список сотрудников |
| POST | `/api/v1/admin/users` | OWNER | создать |
| PATCH | `/api/v1/admin/users/:id` | OWNER | роль/активность |
| POST/DELETE | `/api/v1/admin/users/:id/access[/:marketplace]` | OWNER | доступ к МП |
| GET  | `/api/v1/admin/roles` | OWNER | роли + права |
| POST | `/api/v1/admin/api-keys` | OWNER | выпустить API-ключ |
| GET  | `/api/v1/admin/audit` | OWNER | аудит-лог |
| GET  | `/api/v1/admin/schedules` | manage_schedules | список расписаний |
| PUT  | `/api/v1/admin/schedules/:task_name` | manage_schedules | изменить cron |
| PATCH | `/api/v1/admin/schedules/:task_name/toggle` | manage_schedules | вкл/выкл |
| POST | `/api/v1/admin/schedules/:task_name/run` | manage_schedules | ручной запуск |
| GET  | `/api/v1/admin/queue/stats` | manage_schedules | глубина очереди |

---

## Порядок инициализации (см. `src/index.ts`)

1. Config & Logger
2. Migrations (PG)
3. Decrypt secrets + bootstrap OWNER
4. `tableRegistry.load()` + `sqliteReplicas.openAll()` + `replicationService.fullRefresh()`
5. `replicationService.start()`
6. `schedulerService.start()` (читает cron из БД)
7. `registerTasks()` + `workerPool.start()`
8. `createApp({...}).listen()`

## Graceful shutdown (SIGINT/SIGTERM)

1. `app.close()` — перестать принимать HTTP
2. `schedulerService.stop()`
3. `workerPool.stop()` — досидеть текущие задачи
4. `replicationService.stop()` — досидеть outbox
5. `postgres.end()` + `sqliteReplicas.closeAll()`
6. `process.exit(0)`

---

## Фоновые задачи (сидятся в `schedules`)

| task_name | cron по умолчанию | обработчик |
|-----------|-------------------|------------|
| `mp:wb:fetch` | `*/15 * * * *` | `wbAdapter.fetchAndSave()` |
| `mp:ozon:fetch` | `*/15 * * * *` | `ozonAdapter.fetchAndSave()` |
| `mp:yandex:fetch` | `*/15 * * * *` | `yandexAdapter.fetchAndSave()` |
| `agg:sales` | `0 1 * * *` | `aggregatorService.aggregateSales(30)` |
| `agg:stocks` | `0 2 * * *` | `aggregatorService.aggregateStocks()` |
| `agg:finance` | `0 3 * * *` | `aggregatorService.aggregateFinance(30)` |
| `replication:refresh` | `0 */6 * * *` | `replicationService.fullRefresh()` |
| `backup:daily` | `0 4 * * *` | `backupService.backup()` |
| `google:sync` | (по триггеру) | `googleSheetsService.syncKpis(30)` |
| `queue:release-stuck` | (внутренний) | `queueService.releaseStuckTasks()` |

Cron-выражения и флаг `is_active` редактируются из админки без перезагрузки.

---

## Известные допущения и что нужно доработать под прод

- **Адаптеры МП** используют реальные эндпоинты, но JSON-поля агрегаторов
  (`body->>'totalPrice'`, `body->>'commission'` и т.д.) зависят от фактической
  схемы ответа конкретного МП — подкорректируйте extractors в
  `AggregatorService.ts` под свою номенклатуру полей.
- **Ozon stocks** требует списка offer-id; в адаптере сделан упрощённый вызов
  `/v2/product/info/list` — для прод нужно использовать пагинацию по складам.
- **better-sqlite3** компилируется нативно; на Amvera нужен `node-gyp` /
  `python3` в образе (`npm ci --ignore-scripts` требует повторного ребилда).
- Тесты в `tests/` оставлены как каталог-заглушка — добавьте `vitest` + тесты
  RBAC (403 для менеджера на DELETE), миграций и outbox-репликации.

---

## Команды

```bash
npm run build:all      # сборка frontend + backend
npm run migrate        # миграции PG
npm run seed:admin     # создать OWNER / мигрировать секреты из ENV
npm start              # node dist/index.js
npm run dev            # tsx watch (локальная разработка)
```
