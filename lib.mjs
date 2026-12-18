// Read a DigitalOcean App Platform app (and the managed database clusters it uses) through the
// DigitalOcean API v2 and turn it into an inventory you can read, diff, or use as the starting point
// of a move to another host.
// Read-only: every call below is a GET. Nothing is created, changed or deleted on DigitalOcean.

import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { classify, dbImage, maskVars, block, ref, secret, tfName, HIDDEN } from 'paas-export-core';
import { createRequire } from 'node:module';
const VERSION = createRequire(import.meta.url)('./package.json').version;

export const API = (process.env.DIGITALOCEAN_API_URL || 'https://api.digitalocean.com').replace(/\/+$/, '');

// Token lookup, same names as doctl and the Terraform provider:
//   DIGITALOCEAN_TOKEN, DIGITALOCEAN_ACCESS_TOKEN, then the access token `doctl auth init` saved.
export function doctlToken() {
  const files = [
    `${homedir()}/Library/Application Support/doctl/config.yaml`,
    `${process.env.XDG_CONFIG_HOME || `${homedir()}/.config`}/doctl/config.yaml`,
  ];
  for (const f of files) {
    if (!existsSync(f)) continue;
    try {
      const text = readFileSync(f, 'utf8');
      const context = text.match(/^context:\s*["']?([^"'\s]+)/m)?.[1];
      if (context && context !== 'default') {
        // auth-contexts:
        //   <name>: <token>
        const section = text.split(/^auth-contexts:\s*$/m)[1] || '';
        const t = section.match(new RegExp(`^\\s+["']?${context.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']?:\\s*["']?([^"'\\s]+)`, 'm'))?.[1];
        if (t) return t;
      }
      const t = text.match(/^access-token:\s*["']?([^"'\s]+)/m)?.[1];
      if (t) return t;
    } catch {}
  }
  return null;
}

export function token() {
  const t = process.env.DIGITALOCEAN_TOKEN || process.env.DIGITALOCEAN_ACCESS_TOKEN || doctlToken();
  if (!t) throw new Error('No DigitalOcean token. Set DIGITALOCEAN_TOKEN (a read-only personal access token from cloud.digitalocean.com/account/api/tokens), or run `doctl auth init`.');
  return t;
}

export async function get(path) {
  const url = path.startsWith('http') ? path : `${API}${path}`;
  const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'digitalocean-export', authorization: `Bearer ${token()}` } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`DigitalOcean API ${path.replace(/^https?:\/\/[^/]+/, '')}: ${body.message || body.id || `HTTP ${res.status}`}`);
  return body;
}

// Pagination: ?page=&per_page=, next page in links.pages.next.
export async function getAll(path, key) {
  const out = [];
  let url = `${path}${path.includes('?') ? '&' : '?'}per_page=200&page=1`;
  for (let i = 0; url && i < 100; i++) {
    const body = await get(url);
    out.push(...(body[key] || []));
    const next = body.links?.pages?.next;
    // Follow the next link on this API host, so a test API URL keeps working.
    url = next ? `${new URL(next).pathname.replace(/^.*?(\/v2\/)/, '/v2/')}${new URL(next).search}` : null;
  }
  return out;
}

async function teamName() {
  return get('/v2/account').then((b) => b.account?.team?.name || null).catch(() => null);
}

export async function listProjects() {
  const [apps, team] = await Promise.all([getAll('/v2/apps', 'apps'), teamName()]);
  return apps.map((a) => ({ id: a.id, name: a.spec?.name, workspace: team, region: a.region?.slug || a.spec?.region || null, updatedAt: a.updated_at || null }));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function findApp(idOrName) {
  if (!idOrName) throw new Error('app id or name is required (list them with the projects command)');
  if (UUID.test(idOrName)) return (await get(`/v2/apps/${encodeURIComponent(idOrName)}`)).app;
  const apps = await getAll('/v2/apps', 'apps');
  const hit = apps.find((a) => a.spec?.name === idOrName || a.id === idOrName);
  if (!hit) throw new Error(`No app "${idOrName}" visible to this token`);
  return (await get(`/v2/apps/${encodeURIComponent(hit.id)}`)).app;
}

// ---------------------------------------------------------------- variables
// Bindable variables: ${APP_URL} (app-wide or app-level env), ${db.DATABASE_URL} (another component),
// ${_self.PRIVATE_DOMAIN} (this component). Canonical form: ${{shared.KEY}}, ${{db.DATABASE_URL}}, ${{KEY}}.
export function canonical(v) {
  if (typeof v !== 'string') return v;
  return v.replace(/\$\{([A-Za-z_][A-Za-z0-9_-]*)(?:\.([A-Za-z_][A-Za-z0-9_]*))?\}/g, (m, a, b) => {
    if (!b) return `\${{shared.${a}}}`;
    const key = b === 'PRIVATE_DOMAIN' ? 'PRIVATE_HOST' : b;
    return a === '_self' ? `\${{${key}}}` : `\${{${a}.${key}}}`;
  });
}

// SECRET envs come back encrypted (EV[...]), so they are hidden even with showValues.
function envVars(envs, showValues) {
  const raw = {};
  const secrets = new Set();
  for (const e of envs || []) {
    if (!e.key) continue;
    raw[e.key] = canonical(e.value ?? '');
    if (e.type === 'SECRET') secrets.add(e.key);
  }
  const out = maskVars(raw, showValues);
  for (const k of secrets) out[k] = HIDDEN;
  return out;
}

// ---------------------------------------------------------------- inventory
const ENGINE_KIND = { PG: 'postgres', MYSQL: 'mysql', REDIS: 'redis', VALKEY: 'redis', MONGODB: 'mongodb', KAFKA: 'other', OPENSEARCH: 'other' };
const CLUSTER_ENGINE = { pg: 'PG', advanced_pg: 'PG', mysql: 'MYSQL', advanced_mysql: 'MYSQL', redis: 'REDIS', valkey: 'VALKEY', mongodb: 'MONGODB', kafka: 'KAFKA', opensearch: 'OPENSEARCH' };
const DB_PORT = { postgres: 5432, mysql: 3306, redis: 6379, mongodb: 27017 };

// Variables DigitalOcean binds for a database component (${db.DATABASE_URL}, ${db.PASSWORD}...), written so
// the compose draft can wire the app to a database container. Credentials are not read.
function dbVariables(kind) {
  const p = DB_PORT[kind];
  const common = (user, pass, db, url) => ({
    DATABASE_URL: url, HOSTNAME: '${{PRIVATE_HOST}}', PORT: String(p),
    ...(user ? { USERNAME: `\${{${user}}}`, PASSWORD: `\${{${pass}}}` } : {}), ...(db ? { DATABASE: `\${{${db}}}` } : {}),
  });
  if (kind === 'postgres') return { POSTGRES_USER: HIDDEN, POSTGRES_PASSWORD: HIDDEN, POSTGRES_DB: HIDDEN, ...common('POSTGRES_USER', 'POSTGRES_PASSWORD', 'POSTGRES_DB', 'postgresql://${{POSTGRES_USER}}:${{POSTGRES_PASSWORD}}@${{PRIVATE_HOST}}:5432/${{POSTGRES_DB}}') };
  if (kind === 'mysql') return { MYSQL_USER: HIDDEN, MYSQL_PASSWORD: HIDDEN, MYSQL_DATABASE: HIDDEN, MYSQL_ROOT_PASSWORD: HIDDEN, ...common('MYSQL_USER', 'MYSQL_PASSWORD', 'MYSQL_DATABASE', 'mysql://${{MYSQL_USER}}:${{MYSQL_PASSWORD}}@${{PRIVATE_HOST}}:3306/${{MYSQL_DATABASE}}') };
  if (kind === 'mongodb') return { MONGO_INITDB_ROOT_USERNAME: HIDDEN, MONGO_INITDB_ROOT_PASSWORD: HIDDEN, ...common('MONGO_INITDB_ROOT_USERNAME', 'MONGO_INITDB_ROOT_PASSWORD', null, 'mongodb://${{MONGO_INITDB_ROOT_USERNAME}}:${{MONGO_INITDB_ROOT_PASSWORD}}@${{PRIVATE_HOST}}:27017') };
  if (kind === 'redis') return common(null, null, null, 'redis://${{PRIVATE_HOST}}:6379');
  return {};
}

function source(c) {
  const img = c.image;
  let image = null;
  const notes = [];
  if (img?.repository) {
    const tag = img.digest ? `@${img.digest}` : `:${img.tag || 'latest'}`;
    if (img.registry_type === 'GHCR') image = `ghcr.io/${[img.registry, img.repository].filter(Boolean).join('/')}${tag}`;
    else if (img.registry_type === 'DOCR') {
      image = `registry.digitalocean.com/${[img.registry, img.repository].filter(Boolean).join('/')}${tag}`;
      if (!img.registry) notes.push('Image is in the DigitalOcean Container Registry; the registry name is not in the app spec, so check the image path.');
    } else image = `${[img.registry, img.repository].filter(Boolean).join('/')}${tag}`;
  }
  const g = c.github || c.gitlab || c.bitbucket;
  const repo = g?.repo || c.git?.repo_clone_url || null;
  const host = c.github ? 'GitHub' : c.gitlab ? 'GitLab' : c.bitbucket ? 'Bitbucket' : c.git ? 'Git' : null;
  if (host && host !== 'Git') notes.push(`Deploys from ${host}${g.deploy_on_push ? ' on every push' : ''}.`);
  return {
    src: { repo, branch: g?.branch || c.git?.branch || null, image, rootDirectory: c.source_dir && c.source_dir !== '/' ? c.source_dir.replace(/^\//, '') : null, dockerfilePath: c.dockerfile_path || null, configFile: null },
    notes,
  };
}

// The component that serves "/" gets the app's default and custom domains.
function rootComponent(spec) {
  const rule = (spec.ingress?.rules || []).find((r) => (r.match?.path?.prefix ?? '/') === '/' && r.component?.name);
  if (rule) return rule.component.name;
  const withRoute = [...(spec.services || []), ...(spec.static_sites || []), ...(spec.functions || [])].find((c) => (c.routes || []).some((r) => r.path === '/'));
  return withRoute?.name || spec.services?.[0]?.name || spec.static_sites?.[0]?.name || null;
}

export async function inventory(idOrName, { environment, showValues = false } = {}) {
  const app = await findApp(idOrName);
  const spec = app.spec || {};
  if (environment && ![spec.name, app.id, 'production'].includes(environment)) {
    throw new Error(`DigitalOcean apps have one environment; "${environment}" is not it. Leave --env out.`);
  }
  const notes = [];
  const team = await teamName();
  const specDbs = spec.databases || [];
  let clusters = [];
  if (specDbs.some((d) => d.cluster_name)) {
    clusters = await getAll('/v2/databases', 'databases').catch((e) => { notes.push(`Managed database clusters could not be read (${e.message}); the token needs database:read.`); return []; });
  }
  const region = app.region?.slug || spec.region || null;
  const phase = app.active_deployment?.phase || (app.in_progress_deployment ? 'DEPLOYING' : 'NEVER_DEPLOYED');
  const lastDeployAt = app.active_deployment?.created_at || app.last_deployment_created_at || null;
  const root = rootComponent(spec);
  const defaultHost = (app.default_ingress || '').replace(/^https?:\/\//, '').replace(/\/.*$/, '') || null;
  const customDomains = (spec.domains || []).filter((d) => d.type !== 'DEFAULT' && d.domain);
  if (app.in_progress_deployment) notes.push(`A deployment was in progress during the export (phase ${app.in_progress_deployment.phase}).`);

  const services = [];
  const component = (c, type) => {
    const { src, notes: n } = source(c);
    const job = type === 'job';
    const cron = job ? c.schedule?.cron || null : null;
    const cl = classify({ image: src.image, cronSchedule: cron, repo: src.repo });
    const kind = type === 'static_site' ? 'static-site' : type === 'function' ? 'function' : cl.kind;
    const svcNotes = [...n];
    if (job) {
      const when = { PRE_DEPLOY: 'before every deploy', POST_DEPLOY: 'after every deploy', FAILED_DEPLOY: 'after a failed deploy', UNSPECIFIED: 'after every deploy', SCHEDULED: `on a schedule${cron ? ` (${cron}${c.schedule?.time_zone ? ', ' + c.schedule.time_zone : ''})` : ''}` }[c.kind || 'UNSPECIFIED'] || c.kind;
      svcNotes.push(`Job (${c.kind || 'UNSPECIFIED'}): runs once ${when}, not a long-running process. In the compose draft, run it with \`docker compose run --rm ${c.name}\` instead of keeping it up.`);
    }
    if (type === 'worker') svcNotes.push('Worker: no public port.');
    if (c.autoscaling) svcNotes.push(`Autoscaling: ${c.autoscaling.min_instance_count} to ${c.autoscaling.max_instance_count} instances${c.autoscaling.metrics?.cpu?.percent ? ` at ${c.autoscaling.metrics.cpu.percent}% CPU` : ''}.`);
    if (type === 'static_site' && c.output_dir) svcNotes.push(`Build output directory: ${c.output_dir}.`);
    if (c.internal_ports?.length) svcNotes.push(`Internal ports: ${c.internal_ports.join(', ')}.`);
    if (c.log_destinations?.length) svcNotes.push(`Logs are forwarded to: ${c.log_destinations.map((d) => d.name).join(', ')}.`);
    if (c.envs?.some((e) => e.scope === 'BUILD_TIME')) svcNotes.push(`Build-time only variables: ${c.envs.filter((e) => e.scope === 'BUILD_TIME').map((e) => e.key).join(', ')}.`);
    const port = type === 'service' ? c.http_port || 8080 : null;
    const isRoot = c.name === root && ['service', 'static_site', 'function'].includes(type);
    services.push({
      id: `${app.id}/${c.name}`,
      name: c.name,
      kind,
      componentType: type,
      managed: false,
      plan: c.instance_size_slug || null,
      suggestedImage: cl.image || null,
      source: src,
      build: { builder: c.dockerfile_path ? 'Dockerfile' : c.environment_slug ? `buildpack (${c.environment_slug})` : src.image ? 'none (prebuilt image)' : 'buildpack', buildCommand: c.build_command || null },
      run: {
        startCommand: c.run_command || null, preDeployCommand: null, cronSchedule: cron,
        replicas: c.instance_count ?? c.autoscaling?.min_instance_count ?? 1, region, sleepWhenIdle: false,
        healthcheckPath: c.health_check?.http_path || c.liveness_health_check?.http_path || null, restart: null, restartMaxRetries: null,
      },
      status: phase,
      lastDeployAt,
      domains: {
        platform: isRoot && defaultHost ? [{ domain: defaultHost, port }] : [],
        custom: isRoot ? customDomains.map((d) => ({ domain: d.domain, port, type: d.type || 'UNSPECIFIED' })) : [],
        tcp: [],
      },
      volumes: [],
      variables: envVars(c.envs, showValues),
      notes: svcNotes,
      fromTemplate: false,
    });
  };
  for (const c of spec.services || []) component(c, 'service');
  for (const c of spec.workers || []) component(c, 'worker');
  for (const c of spec.jobs || []) component(c, 'job');
  for (const c of spec.static_sites || []) component(c, 'static_site');
  for (const c of spec.functions || []) component(c, 'function');

  for (const d of specDbs) {
    const cl = d.cluster_name ? clusters.find((x) => x.name === d.cluster_name) : null;
    const engine = d.engine && d.engine !== 'UNSET' ? d.engine : cl ? CLUSTER_ENGINE[cl.engine] : 'PG';
    const kind = ENGINE_KIND[engine] || 'other';
    const version = d.version || cl?.version || null;
    const image = engine === 'VALKEY' ? `valkey/valkey${version ? ':' + String(version).match(/^\d+/)?.[0] : ''}` : dbImage(kind, version);
    const svcNotes = [];
    if (d.production || d.cluster_name) {
      if (cl) svcNotes.push(`Managed cluster "${cl.name}" (${cl.engine} ${cl.version}, ${cl.num_nodes} node${cl.num_nodes === 1 ? '' : 's'}, ${cl.size}${cl.storage_size_mib ? `, ${Math.round(cl.storage_size_mib / 1024)} GiB storage` : ''}). Used size is not in the API; check it in the control panel before planning the copy.`);
      else if (d.cluster_name) svcNotes.push(`Managed cluster "${d.cluster_name}" was not found in /v2/databases.`);
    } else svcNotes.push('Dev database: part of the app, PostgreSQL only, no backups by DigitalOcean.');
    if (d.db_name || d.db_user) svcNotes.push(`App connects as user ${d.db_user || 'n/a'} to database ${d.db_name || 'n/a'}.`);
    if (['postgres', 'mysql', 'mongodb', 'redis'].includes(kind)) svcNotes.push('Variables listed here are the names DigitalOcean binds for this database (`${' + d.name + '.DATABASE_URL}` and others), written for the compose draft; credentials are not read.');
    else svcNotes.push(`${engine} has no plain container image in the compose draft; plan this one by hand.`);
    services.push({
      id: cl?.id || `${app.id}/${d.name}`,
      name: d.name,
      kind,
      componentType: 'database',
      managed: true,
      plan: cl ? `${cl.size}, ${cl.num_nodes} node${cl.num_nodes === 1 ? '' : 's'}` : d.production ? null : 'dev database',
      suggestedImage: image,
      source: { repo: null, branch: null, image, rootDirectory: null, dockerfilePath: null, configFile: null },
      build: { builder: null, buildCommand: null },
      run: { startCommand: null, preDeployCommand: null, cronSchedule: null, replicas: cl?.num_nodes || 1, region: cl?.region || region, sleepWhenIdle: false, healthcheckPath: null, restart: null, restartMaxRetries: null },
      status: cl?.status ? cl.status.toUpperCase() : phase,
      lastDeployAt: null,
      domains: { platform: [], custom: [], tcp: [] },
      volumes: [],
      variables: dbVariables(kind),
      notes: svcNotes,
      fromTemplate: false,
      ...(cl ? { cluster: { id: cl.id, name: cl.name, engine: cl.engine, version: cl.version, size: cl.size, region: cl.region, numNodes: cl.num_nodes, storageSizeMiB: cl.storage_size_mib ?? null, tags: cl.tags || [], privateNetworkUuid: cl.private_network_uuid || null, maintenanceWindow: cl.maintenance_window ? { day: cl.maintenance_window.day, hour: cl.maintenance_window.hour } : null, storageAutoscale: cl.storage_autoscale || null } } : {}),
    });
  }

  if ((spec.envs || []).length) notes.push('App-level variables (listed as shared variables) apply to every component on DigitalOcean; the compose draft does not copy them into each service, add them where needed.');
  if (spec.ingress?.rules?.length > 1) notes.push(`Ingress has ${spec.ingress.rules.length} routing rules (paths to components); the compose draft has no router, put a reverse proxy in front.`);
  if (spec.egress?.type === 'DEDICATED_IP') notes.push(`The app uses dedicated egress IPs${(app.dedicated_ips || []).length ? ` (${app.dedicated_ips.map((x) => x.ip).join(', ')})` : ''}; firewalls that allowlist them need the new host's addresses.`);
  if (spec.vpc?.id) notes.push(`The app is attached to VPC ${spec.vpc.id}.`);
  notes.push('Runtime logs, deployment history, alerts destinations and metrics are not exported.');

  const result = {
    exportedAt: new Date().toISOString(),
    project: { id: app.id, name: spec.name, description: null, workspace: team, createdAt: app.created_at || null, updatedAt: app.updated_at || null, region, tier: app.tier_slug || null, liveUrl: app.live_url || null, projectId: app.project_id || null },
    valuesShown: showValues,
    notes,
    environments: [{ id: app.id, name: 'production', sharedVariables: envVars(spec.envs, showValues), buckets: [], services }],
  };
  // Raw spec for the Terraform writer; a symbol key, so it is not written to inventory.json.
  Object.defineProperty(result, RAW, { value: { app, spec, clusters }, enumerable: false });
  return result;
}

const RAW = Symbol('digitalocean-app');

// ---------------------------------------------------------------- Terraform
// digitalocean/digitalocean: digitalocean_app with its full spec, plus digitalocean_database_cluster for
// the managed clusters the app uses. Import IDs: app id, database cluster id.
const compact = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && !(Array.isArray(v) && !v.length)));
const opt = (v) => (v === undefined || v === null || v === '' ? undefined : v);

export function terraform(inv, { showValues = inv.valuesShown } = {}) {
  const raw = inv[RAW];
  if (!raw) throw new Error('terraform() needs the inventory returned by inventory() in this process.');
  const { app, spec, clusters } = raw;
  const notes = [];
  const R = [];
  const used = new Set();
  const secretName = (base) => { let n = tfName(base); while (used.has(n)) n += '_2'; used.add(n); return n; };

  const envBlocks = (envs, owner) => (envs || []).filter((e) => e.key).map((e) => {
    let value = e.value;
    if (e.type === 'SECRET') value = secret(secretName(`${owner}_${e.key}`), '');
    else if (value !== undefined && maskVars({ [e.key]: canonical(value) }, false)[e.key] === HIDDEN) value = secret(secretName(`${owner}_${e.key}`), showValues ? value : '');
    return block(compact({ key: e.key, value: opt(value), scope: opt(e.scope), type: opt(e.type) }));
  });
  if ([spec, ...['services', 'workers', 'jobs', 'static_sites', 'functions'].flatMap((k) => spec[k] || [])].some((c) => (c.envs || []).some((e) => e.type === 'SECRET'))) {
    notes.push('SECRET variables come back from the API encrypted (EV[...]). Their variables are empty: fill in the real values, or the EV[...] strings from `doctl apps spec get <app>`, which DigitalOcean accepts as they are.');
  }

  const cors = (c) => c && block(compact({
    allow_origins: c.allow_origins?.length ? block(compact({ exact: opt(c.allow_origins[0].exact), prefix: opt(c.allow_origins[0].prefix), regex: opt(c.allow_origins[0].regex) })) : undefined,
    allow_methods: c.allow_methods, allow_headers: c.allow_headers, expose_headers: c.expose_headers, max_age: opt(c.max_age), allow_credentials: c.allow_credentials,
  }));
  const corsNote = (c, where) => { if (c?.allow_origins?.length > 1) notes.push(`${where}: CORS has ${c.allow_origins.length} allowed origins; the provider block takes one, only the first is written.`); };
  const sources = (c, owner) => compact({
    git: c.git ? block(compact({ repo_clone_url: c.git.repo_clone_url, branch: c.git.branch })) : undefined,
    github: c.github ? block(compact({ repo: c.github.repo, branch: c.github.branch, deploy_on_push: c.github.deploy_on_push })) : undefined,
    gitlab: c.gitlab ? block(compact({ repo: c.gitlab.repo, branch: c.gitlab.branch, deploy_on_push: c.gitlab.deploy_on_push })) : undefined,
    bitbucket: c.bitbucket ? block(compact({ repo: c.bitbucket.repo, branch: c.bitbucket.branch, deploy_on_push: c.bitbucket.deploy_on_push })) : undefined,
    image: c.image && owner !== null ? block(compact({
      registry_type: c.image.registry_type, registry: opt(c.image.registry), repository: c.image.repository, tag: opt(c.image.tag), digest: opt(c.image.digest),
      registry_credentials: c.image.registry_credentials ? secret(secretName(`${owner}_registry_credentials`), showValues && !/^EV\[/.test(c.image.registry_credentials) ? c.image.registry_credentials : '') : undefined,
      deploy_on_push: c.image.deploy_on_push ? block(compact({ enabled: c.image.deploy_on_push.enabled })) : undefined,
    })) : undefined,
  });
  const logDest = (list, owner) => (list || []).map((d) => {
    const s = (field, v) => secret(secretName(`${owner}_${d.name}_${field}`), showValues && v && !/^EV\[/.test(v) ? v : '');
    return block(compact({
      name: d.name,
      papertrail: d.papertrail ? block({ endpoint: d.papertrail.endpoint }) : undefined,
      datadog: d.datadog ? block(compact({ api_key: s('api_key', d.datadog.api_key), endpoint: opt(d.datadog.endpoint) })) : undefined,
      logtail: d.logtail ? block({ token: s('token', d.logtail.token) }) : undefined,
      open_search: d.open_search ? block(compact({
        endpoint: opt(d.open_search.endpoint), cluster_name: opt(d.open_search.cluster_name), index_name: opt(d.open_search.index_name),
        basic_auth: d.open_search.basic_auth ? block(compact({ user: opt(d.open_search.basic_auth.user), password: d.open_search.basic_auth.password !== undefined ? s('password', d.open_search.basic_auth.password) : undefined })) : undefined,
      })) : undefined,
    }));
  });
  const alerts = (list, where) => (list || []).flatMap((a) => {
    if (a.operator === undefined || a.value === undefined || !a.window) { notes.push(`${where}: alert ${a.rule} lacks operator, value or window, which the provider requires; not written.`); return []; }
    return [block(compact({ rule: a.rule, operator: a.operator, value: a.value, window: a.window, disabled: a.disabled }))];
  });
  const health = (h) => h && block(compact({ http_path: opt(h.http_path), port: h.port, initial_delay_seconds: h.initial_delay_seconds, period_seconds: h.period_seconds, timeout_seconds: h.timeout_seconds, success_threshold: h.success_threshold, failure_threshold: h.failure_threshold }));
  const autoscaling = (a, where) => {
    if (!a) return undefined;
    if (a.metrics?.requests_per_second || a.metrics?.request_duration) notes.push(`${where}: request-based autoscaling metrics have no attribute in the provider; only CPU is written.`);
    return block(compact({ min_instance_count: a.min_instance_count, max_instance_count: a.max_instance_count, metrics: block(compact({ cpu: a.metrics?.cpu ? block({ percent: a.metrics.cpu.percent ?? 80 }) : undefined })) }));
  };
  const routes = (rs) => (rs || []).map((r) => block(compact({ path: opt(r.path), preserve_path_prefix: r.preserve_path_prefix })));
  const base = (c, owner) => compact({
    name: c.name, ...sources(c, owner),
    dockerfile_path: opt(c.dockerfile_path), build_command: opt(c.build_command), run_command: opt(c.run_command), source_dir: opt(c.source_dir), environment_slug: opt(c.environment_slug),
    env: envBlocks(c.envs, owner), log_destination: logDest(c.log_destinations, owner),
  });
  const instance = (c) => compact({ instance_size_slug: opt(c.instance_size_slug), instance_count: c.autoscaling ? undefined : c.instance_count });

  const service = (spec.services || []).map((c) => {
    if (c.protocol && c.protocol !== 'HTTP') notes.push(`${c.name}: protocol ${c.protocol} has no attribute in the provider.`);
    corsNote(c.cors, c.name);
    return block(compact({
      ...base(c, c.name), ...instance(c), http_port: c.http_port, internal_ports: c.internal_ports,
      health_check: health(c.health_check), liveness_health_check: health(c.liveness_health_check), autoscaling: autoscaling(c.autoscaling, c.name),
      cors: cors(c.cors), routes: routes(c.routes),
      termination: c.termination ? block(compact({ drain_seconds: c.termination.drain_seconds, grace_period_seconds: c.termination.grace_period_seconds })) : undefined,
      alert: alerts(c.alerts, c.name),
    }));
  });
  const worker = (spec.workers || []).map((c) => block(compact({
    ...base(c, c.name), ...instance(c), autoscaling: autoscaling(c.autoscaling, c.name), liveness_health_check: health(c.liveness_health_check),
    termination: c.termination ? block(compact({ grace_period_seconds: c.termination.grace_period_seconds })) : undefined, alert: alerts(c.alerts, c.name),
  })));
  const job = (spec.jobs || []).map((c) => {
    if (c.schedule) notes.push(`${c.name}: the job schedule (${c.schedule.cron || 'see the app spec'}) has no attribute in this provider version; set it in the control panel or the app spec.`);
    return block(compact({
      ...base(c, c.name), ...instance(c), kind: c.kind && c.kind !== 'SCHEDULED' ? c.kind : undefined,
      termination: c.termination ? block(compact({ grace_period_seconds: c.termination.grace_period_seconds })) : undefined, alert: alerts(c.alerts, c.name),
    }));
  });
  const static_site = (spec.static_sites || []).map((c) => {
    corsNote(c.cors, c.name);
    return block(compact({
      ...base(c, c.name), index_document: opt(c.index_document), error_document: opt(c.error_document), catchall_document: opt(c.catchall_document), output_dir: opt(c.output_dir),
      cors: cors(c.cors), routes: routes(c.routes),
    }));
  });
  const fn = (spec.functions || []).map((c) => {
    corsNote(c.cors, c.name);
    return block(compact({
      name: c.name, source_dir: opt(c.source_dir), ...sources(c, null), env: envBlocks(c.envs, c.name), log_destination: logDest(c.log_destinations, c.name),
      cors: cors(c.cors), routes: routes(c.routes), alert: alerts(c.alerts, c.name),
    }));
  });

  // Managed clusters the app uses.
  const clusterRes = {};
  for (const d of spec.databases || []) {
    const cl = d.cluster_name && clusters.find((x) => x.name === d.cluster_name);
    if (!cl || clusterRes[cl.id]) continue;
    const name = tfName(cl.name);
    clusterRes[cl.id] = `digitalocean_database_cluster.${name}`;
    if (cl.engine === 'redis' || cl.engine === 'valkey') notes.push(`${cl.name}: eviction_policy is read by a separate endpoint and not exported; plan may show it.`);
    if (/mysql/.test(cl.engine)) notes.push(`${cl.name}: sql_mode is read by a separate endpoint and not exported; plan may show it.`);
    R.push({
      type: 'digitalocean_database_cluster', name: cl.name, importId: cl.id,
      comment: `Managed ${cl.engine} cluster used by the app as "${d.name}". Firewall rules, users, databases and connection pools are separate resources, not exported.`,
      body: compact({
        name: cl.name, engine: cl.engine, version: opt(cl.version), size: cl.size, region: cl.region, node_count: cl.num_nodes,
        tags: cl.tags, private_network_uuid: opt(cl.private_network_uuid),
        storage_size_mib: cl.storage_size_mib !== undefined && cl.storage_size_mib !== null ? String(cl.storage_size_mib) : undefined,
        maintenance_window: cl.maintenance_window?.day ? block({ day: cl.maintenance_window.day, hour: cl.maintenance_window.hour }) : undefined,
        storage_autoscale: cl.storage_autoscale ? block(compact({ enabled: !!cl.storage_autoscale.enabled, threshold_percent: cl.storage_autoscale.threshold_percent, increment_gib: cl.storage_autoscale.increment_gib })) : undefined,
      }),
    });
  }
  const database = (spec.databases || []).map((d) => {
    const cl = d.cluster_name && clusters.find((x) => x.name === d.cluster_name);
    return block(compact({
      name: d.name, engine: opt(d.engine === 'UNSET' ? undefined : d.engine), version: opt(d.version), production: d.production,
      cluster_name: cl ? ref(`${clusterRes[cl.id]}.name`) : opt(d.cluster_name), db_name: opt(d.db_name), db_user: opt(d.db_user),
    }));
  });

  const ing = spec.ingress;
  if (ing?.custom_error_page_url) notes.push(`Ingress custom_error_page_url (${ing.custom_error_page_url}) has no attribute in the provider.`);
  const ingress = ing?.rules?.length ? block({
    rule: ing.rules.map((r, i) => {
      corsNote(r.cors, `ingress rule ${i + 1}`);
      return block(compact({
        match: r.match ? block(compact({ path: r.match.path ? block(compact({ prefix: r.match.path.prefix })) : undefined, authority: r.match.authority ? block(compact({ exact: r.match.authority.exact })) : undefined })) : undefined,
        component: r.component ? block(compact({ name: r.component.name, preserve_path_prefix: r.component.preserve_path_prefix === undefined ? undefined : String(r.component.preserve_path_prefix) === 'true', rewrite: opt(r.component.rewrite) })) : undefined,
        redirect: r.redirect ? block(compact({ uri: opt(r.redirect.uri), authority: opt(r.redirect.authority), port: r.redirect.port, scheme: opt(r.redirect.scheme), redirect_code: r.redirect.redirect_code })) : undefined,
        cors: cors(r.cors),
      }));
    }),
  }) : undefined;

  for (const d of spec.domains || []) if (d.minimum_tls_version) notes.push(`${d.domain}: minimum_tls_version ${d.minimum_tls_version} has no attribute in the provider.`);
  const appAlerts = (spec.alerts || []).map((a) => block(compact({ rule: a.rule, disabled: a.disabled })));
  if (appAlerts.length) notes.push('Alert destinations (emails, Slack) are set through a separate API and are not exported.');

  R.unshift({
    type: 'digitalocean_app', name: spec.name, importId: app.id,
    comment: `App ${spec.name} in ${inv.project.region || 'n/a'}${app.live_url ? `, live at ${app.live_url}` : ''}. DNS for custom domains stays wherever it is hosted today.`,
    body: {
      spec: block(compact({
        name: spec.name, region: opt(spec.region),
        disable_edge_cache: spec.disable_edge_cache, disable_email_obfuscation: spec.disable_email_obfuscation, enhanced_threat_control_enabled: spec.enhanced_threat_control_enabled,
        features: spec.features,
        domain: (spec.domains || []).map((d) => block(compact({ name: d.domain, type: opt(d.type), wildcard: d.wildcard, zone: opt(d.zone) }))),
        env: envBlocks(spec.envs, 'app'),
        alert: appAlerts,
        service, worker, job, static_site, function: fn, database,
        ingress,
        egress: spec.egress?.type ? block({ type: spec.egress.type }) : undefined,
        maintenance: spec.maintenance ? block(compact({ enabled: spec.maintenance.enabled, archive: spec.maintenance.archive, offline_page_url: opt(spec.maintenance.offline_page_url) })) : undefined,
        vpc: spec.vpc?.id ? block({ id: spec.vpc.id }) : undefined,
      })),
    },
  });
  for (const d of spec.databases || []) if (d.cluster_name && !clusters.some((x) => x.name === d.cluster_name)) notes.push(`${d.name}: cluster "${d.cluster_name}" was not readable; no digitalocean_database_cluster resource written.`);
  if ((spec.databases || []).some((d) => !d.cluster_name)) notes.push('Dev databases are part of the app spec; there is no separate resource for them.');
  return {
    provider: { name: 'digitalocean', source: 'digitalocean/digitalocean', version: '~> 2.0', tokenEnv: 'DIGITALOCEAN_TOKEN', config: {} },
    resources: R,
    notes: [...new Set(notes)],
  };
}

export default {
  platform: 'digitalocean', title: 'DigitalOcean App Platform', tool: 'digitalocean-export', version: VERSION, projectNoun: 'app',
  auth: 'DIGITALOCEAN_TOKEN or DIGITALOCEAN_ACCESS_TOKEN (cloud.digitalocean.com/account/api/tokens, read scope is enough), or `doctl auth init`.',
  listProjects, inventory, terraform,
};
