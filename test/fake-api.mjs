// Fake DigitalOcean API v2 with a typical App Platform app, for tests. Shapes follow the API reference
// (docs.digitalocean.com/reference/api/digitalocean/): GET /v2/apps, /v2/apps/{id}, /v2/databases, /v2/account.
import { createServer } from 'node:http';

export const APP_ID = '4f6c71e2-1e90-4762-9fee-6cc4a0a9f2cf';
const OTHER_ID = '9a1b2c3d-0000-4000-8000-000000000002';

const spec = {
  name: 'shop',
  region: 'fra',
  features: ['buildpack-stack=ubuntu-22'],
  domains: [
    { domain: 'shop.example.com', type: 'PRIMARY', zone: 'example.com', minimum_tls_version: '1.3' },
  ],
  envs: [
    { key: 'SENTRY_DSN', value: 'https://abcdef0123456789@sentry.io/1', scope: 'RUN_TIME', type: 'GENERAL' },
    { key: 'LOG_LEVEL', value: 'info', scope: 'RUN_AND_BUILD_TIME', type: 'GENERAL' },
  ],
  alerts: [{ rule: 'DEPLOYMENT_FAILED' }, { rule: 'DOMAIN_FAILED' }],
  services: [{
    name: 'web',
    github: { repo: 'acme/shop', branch: 'main', deploy_on_push: true },
    environment_slug: 'node-js',
    build_command: 'npm run build',
    run_command: 'node dist/server.js',
    http_port: 8080,
    instance_size_slug: 'apps-s-1vcpu-1gb',
    instance_count: 2,
    health_check: { http_path: '/healthz', initial_delay_seconds: 10, period_seconds: 10 },
    envs: [
      { key: 'DATABASE_URL', value: '${db.DATABASE_URL}', scope: 'RUN_TIME', type: 'GENERAL' },
      { key: 'REDIS_URL', value: '${cache.DATABASE_URL}', scope: 'RUN_TIME', type: 'GENERAL' },
      { key: 'STRIPE_SECRET_KEY', value: 'EV[1:zqiRIeaaYK/NqctZDYzy6t0pTrtRDez8:wqGpZRrsKN5nPhWQrS479cfBiXT0WQ==]', scope: 'RUN_TIME', type: 'SECRET' },
      { key: 'PAYMENT_API_KEY', value: 'FAKE0secret0value0for0tests', scope: 'RUN_TIME', type: 'GENERAL' },
      { key: 'ADMIN', value: 'hunter2', scope: 'RUN_TIME', type: 'GENERAL' },
      { key: 'NODE_ENV', value: 'production', scope: 'RUN_AND_BUILD_TIME', type: 'GENERAL' },
      { key: 'PORT', value: '8080', scope: 'RUN_TIME', type: 'GENERAL' },
      { key: 'SELF_URL', value: '${_self.PRIVATE_URL}', scope: 'RUN_TIME', type: 'GENERAL' },
      { key: 'PUBLIC_URL', value: '${APP_URL}', scope: 'RUN_TIME', type: 'GENERAL' },
    ],
  }],
  workers: [{
    name: 'queue',
    image: { registry_type: 'DOCKER_HUB', registry: 'acme', repository: 'shop-worker', tag: '1.4.2' },
    run_command: 'node worker.js',
    instance_size_slug: 'apps-s-1vcpu-0.5gb',
    instance_count: 1,
    envs: [
      { key: 'DATABASE_URL', value: '${db.DATABASE_URL}', scope: 'RUN_TIME', type: 'GENERAL' },
      { key: 'QUEUE_TOKEN', value: 'EV[1:abc:def==]', scope: 'RUN_TIME', type: 'SECRET' },
    ],
  }],
  jobs: [
    { name: 'migrate', kind: 'PRE_DEPLOY', github: { repo: 'acme/shop', branch: 'main', deploy_on_push: true }, run_command: 'npx prisma migrate deploy', instance_size_slug: 'apps-s-1vcpu-0.5gb', instance_count: 1, envs: [{ key: 'DATABASE_URL', value: '${db.DATABASE_URL}', scope: 'RUN_TIME', type: 'GENERAL' }] },
    { name: 'nightly-report', kind: 'SCHEDULED', schedule: { cron: '0 3 * * *', time_zone: 'UTC' }, github: { repo: 'acme/shop', branch: 'main', deploy_on_push: true }, source_dir: '/jobs', run_command: 'node report.js', instance_size_slug: 'apps-s-1vcpu-0.5gb', instance_count: 1 },
  ],
  static_sites: [{
    name: 'docs', github: { repo: 'acme/shop-docs', branch: 'main', deploy_on_push: true }, build_command: 'npm run build', output_dir: 'dist', environment_slug: 'node-js', catchall_document: 'index.html',
  }],
  databases: [
    { name: 'db', engine: 'PG', version: '16', production: true, cluster_name: 'shop-pg', db_name: 'shop', db_user: 'shop' },
    { name: 'cache', engine: 'VALKEY', version: '8', production: true, cluster_name: 'shop-cache' },
    { name: 'scratch', engine: 'PG', version: '16' },
  ],
  ingress: { rules: [
    { match: { path: { prefix: '/docs' } }, component: { name: 'docs' } },
    { match: { path: { prefix: '/' } }, component: { name: 'web' } },
  ] },
};

const deployment = { id: '3aa4d20e-5527-4c00-b496-601fbd22520a', cause: 'app spec updated', phase: 'ACTIVE', created_at: '2026-12-10T10:00:00Z', updated_at: '2026-12-10T10:04:00Z', phase_last_updated_at: '2026-12-10T10:04:00Z', spec };

const app = {
  id: APP_ID, owner_uuid: 'ff36cbc6fd350fe12577f5123133bb5ba01a2419', spec,
  default_ingress: 'https://shop-x7k2p.ondigitalocean.app', created_at: '2025-03-01T00:00:00Z', updated_at: '2026-12-10T10:04:00Z',
  active_deployment: deployment, last_deployment_created_at: '2026-12-10T10:00:00Z',
  live_url: 'https://shop.example.com', live_url_base: 'https://shop.example.com', live_domain: 'shop.example.com', tier_slug: 'basic',
  region: { slug: 'fra', label: 'Frankfurt', flag: 'germany', continent: 'Europe', data_centers: ['fra1'] },
  project_id: '88b72d1a-b78a-4d9f-9090-b53c4399073f',
  domains: [{ id: '0831f444-a1a7-11ed-828c-ef59494480b5', phase: 'ACTIVE', spec: spec.domains[0], rotate_validation_records: false, certificate_expires_at: '2027-01-29T23:59:59Z' }],
};
const other = { id: OTHER_ID, spec: { name: 'landing', region: 'ams', static_sites: [{ name: 'landing', github: { repo: 'acme/landing', branch: 'main' } }] }, created_at: '2025-05-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z', region: { slug: 'ams' } };

const conn = (host, port, user, scheme) => ({ uri: `${scheme}://${user}:FAKE0dbpass0for0tests0only@${host}:${port}/defaultdb?sslmode=require`, database: 'defaultdb', host, port, user, password: 'FAKE0dbpass0for0tests0only', ssl: true });
const databases = [
  { id: '9cc10173-e9ea-4176-9dbc-a4cee4c4ff30', name: 'shop-pg', engine: 'pg', version: '16', semantic_version: '16.4', num_nodes: 2, size: 'db-s-1vcpu-2gb', region: 'fra1', status: 'online', created_at: '2025-03-01T00:00:00Z',
    private_network_uuid: 'd455e75d-4858-4eec-8c95-da2f0a5f93a7', tags: ['production'], db_names: ['defaultdb', 'shop'], storage_size_mib: 61440,
    connection: conn('shop-pg-do-user-1-0.db.ondigitalocean.com', 25060, 'doadmin', 'postgresql'), private_connection: conn('private-shop-pg-do-user-1-0.db.ondigitalocean.com', 25060, 'doadmin', 'postgresql'),
    users: [{ name: 'doadmin', role: 'primary', password: 'FAKE0dbpass0for0tests0only' }, { name: 'shop', role: 'normal', password: 'FAKE0dbpass0for0tests0only' }],
    maintenance_window: { day: 'saturday', hour: '08:45:12', pending: false, description: [] }, project_id: '88b72d1a-b78a-4d9f-9090-b53c4399073f' },
  { id: '7f3e2b1a-1111-4222-8333-944455556666', name: 'shop-cache', engine: 'valkey', version: '8', num_nodes: 1, size: 'db-s-1vcpu-1gb', region: 'fra1', status: 'online', created_at: '2025-03-01T00:00:00Z',
    private_network_uuid: 'd455e75d-4858-4eec-8c95-da2f0a5f93a7', tags: null, db_names: null,
    connection: conn('shop-cache-do-user-1-0.db.ondigitalocean.com', 25061, 'default', 'rediss'), users: [{ name: 'default', role: 'primary', password: 'FAKE0dbpass0for0tests0only' }],
    maintenance_window: { day: 'sunday', hour: '02:00:00', pending: false, description: [] } },
  { id: '00000000-aaaa-4bbb-8ccc-dddddddddddd', name: 'unrelated', engine: 'mysql', version: '8', num_nodes: 1, size: 'db-s-1vcpu-1gb', region: 'nyc3', status: 'online', created_at: '2025-03-01T00:00:00Z' },
];

export function start(port = 0) {
  return new Promise((res) => {
    const srv = createServer((req, rsp) => {
      const base = `http://127.0.0.1:${srv.address().port}`;
      const u = new URL(req.url, base);
      const send = (code, body) => { rsp.statusCode = code; rsp.setHeader('content-type', 'application/json'); rsp.end(JSON.stringify(body)); };
      if (req.method !== 'GET') return send(405, { id: 'method_not_allowed', message: 'read-only fake' });
      if (!/^Bearer \S+/.test(req.headers.authorization || '')) return send(401, { id: 'unauthorized', message: 'Unable to authenticate you' });
      const page = Number(u.searchParams.get('page') || 1);
      if (u.pathname === '/v2/account') return send(200, { account: { email: 'ops@example.com', uuid: 'x', status: 'active', team: { uuid: 't1', name: 'Acme' } } });
      if (u.pathname === '/v2/apps') {
        // Two pages, to exercise links.pages.next.
        if (page === 1) return send(200, { apps: [app], links: { pages: { last: `https://api.digitalocean.com/v2/apps?page=2&per_page=1`, next: `https://api.digitalocean.com/v2/apps?page=2&per_page=1` } }, meta: { total: 2 } });
        return send(200, { apps: [other], links: { pages: { first: `https://api.digitalocean.com/v2/apps?page=1&per_page=1`, prev: `https://api.digitalocean.com/v2/apps?page=1&per_page=1` } }, meta: { total: 2 } });
      }
      const m = u.pathname.match(/^\/v2\/apps\/([^/]+)$/);
      if (m) {
        const a = [app, other].find((x) => x.id === m[1]);
        return a ? send(200, { app: a }) : send(404, { id: 'not_found', message: 'app not found' });
      }
      if (u.pathname === '/v2/databases') return send(200, { databases });
      send(404, { id: 'not_found', message: `no route ${u.pathname}` });
    }).listen(port, () => res(srv));
  });
}
