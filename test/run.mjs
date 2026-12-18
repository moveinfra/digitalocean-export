// End-to-end: CLI against the fake API. Asserts secrets never leak without --show-values.
import { start, APP_ID } from './fake-api.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import assert from 'node:assert/strict';
const srv = await start();
const env = { ...process.env, DIGITALOCEAN_API_URL: `http://127.0.0.1:${srv.address().port}`, DIGITALOCEAN_TOKEN: 'test-token', HOME: '/nonexistent', XDG_CONFIG_HOME: '/nonexistent' };
delete env.DIGITALOCEAN_ACCESS_TOKEN;
const run = async (...a) => (await promisify(execFile)('node', ['cli.mjs', ...a], { env, encoding: 'utf8' })).stdout;
const out = new URL('./out/', import.meta.url).pathname;
rmSync(out, { recursive: true, force: true });
const allFiles = (dir) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((d) => d.isFile() && !d.parentPath.includes('.terraform') && !d.name.startsWith('.terraform')).map((d) => [d.name, readFileSync(`${d.parentPath}/${d.name}`, 'utf8')]);
const SECRETS = ['FAKE0secret0value0for0tests', 'hunter2', 'FAKE0dbpass0for0tests0only', 'abcdef0123456789', 'EV[1:'];
try {
  // Projects: both pages of /v2/apps, team name from /v2/account
  const projects = await run('projects');
  assert.match(projects, new RegExp(`${APP_ID}\\s+shop\\s+\\(Acme\\)`));
  assert.match(projects, /landing/, 'second page of apps missing');

  // No token: a clear message
  await assert.rejects(promisify(execFile)('node', ['cli.mjs', 'projects'], { env: { ...env, DIGITALOCEAN_TOKEN: '' } }), /No DigitalOcean token/);

  // Export by name (by id is tested with --show-values below)
  await run('export', 'shop', '--out', out);
  const md = readFileSync(out + 'inventory.md', 'utf8');
  const json = readFileSync(out + 'inventory.json', 'utf8');
  const compose = readFileSync(out + 'docker-compose.yml', 'utf8');
  for (const [n, f] of allFiles(out)) for (const s of SECRETS) assert.ok(!f.includes(s), `${s} leaked into ${n}`);
  assert.match(md, /`NODE_ENV` \| `production`/);
  assert.match(md, /`PORT` \| `8080`/);
  assert.match(md, /`DATABASE_URL` \| `\$\{\{db\.DATABASE_URL\}\}`/);
  assert.match(md, /`PUBLIC_URL` \| `\$\{\{shared\.APP_URL\}\}`/);
  assert.match(md, /`STRIPE_SECRET_KEY` \| hidden/);
  assert.match(md, /\| web \| App built from Git, apps-s-1vcpu-1gb \| acme\/shop \| ACTIVE \| shop\.example\.com<br>shop-x7k2p\.ondigitalocean\.app/);
  assert.match(md, /\| db \| PostgreSQL database \(managed by DigitalOcean App Platform\), db-s-1vcpu-2gb, 2 nodes/);
  assert.match(md, /\| cache \| Redis \(managed by DigitalOcean App Platform\)/);
  assert.match(md, /\| docs \| Static site/);
  assert.match(md, /\| nightly-report \| Cron job/);
  assert.match(md, /Schedule: `0 3 \* \* \*`/);
  assert.match(md, /Job \(PRE_DEPLOY\): runs once before every deploy/);
  assert.match(md, /DNS to change: shop\.example\.com/);
  assert.match(md, /Dev database/);
  assert.ok(!md.includes('unrelated'), 'a cluster the app does not use should not be listed');
  const inv = JSON.parse(json);
  assert.equal(inv.format, 'moveinfra.inventory/v1');
  assert.equal(inv.environments[0].services.find((s) => s.name === 'db').managed, true);
  assert.equal(inv.environments[0].sharedVariables.LOG_LEVEL, 'info');
  assert.match(compose, /image: postgres:16/);
  assert.match(compose, /image: valkey\/valkey:8/);
  assert.match(compose, /image: acme\/shop-worker:1\.4\.2/);
  assert.match(compose, /DATABASE_URL: postgresql:\/\/\$\{DB_POSTGRES_USER\}:\$\{DB_POSTGRES_PASSWORD\}@db:5432\/\$\{DB_POSTGRES_DB\}/);
  assert.match(compose, /REDIS_URL: redis:\/\/cache:6379/);
  assert.match(compose, /replicas: 2/);
  assert.match(compose, /restart: "no"/);
  const dotenv = readFileSync(out + '.env.example', 'utf8');
  for (const k of ['STRIPE_SECRET_KEY', 'PAYMENT_API_KEY', 'ADMIN', 'DB_POSTGRES_PASSWORD']) assert.match(dotenv, new RegExp('^' + k + '=$', 'm'));

  // Terraform: resources, import blocks, secrets as variables
  const tfDir = out + 'terraform/';
  const tf = ['versions.tf', 'main.tf', 'imports.tf', 'variables.tf', 'NOTES.md'].map((f) => readFileSync(tfDir + f, 'utf8')).join('\n');
  assert.match(tf, /source\s+= "digitalocean\/digitalocean"/);
  assert.match(tf, /resource "digitalocean_app" "shop"/);
  assert.match(tf, /resource "digitalocean_database_cluster" "shop_pg"/);
  assert.match(tf, /resource "digitalocean_database_cluster" "shop_cache"/);
  assert.ok(!tf.includes('"unrelated"'));
  assert.match(tf, /to = digitalocean_app\.shop\n\s+id = "4f6c71e2-1e90-4762-9fee-6cc4a0a9f2cf"/);
  assert.match(tf, /to = digitalocean_database_cluster\.shop_pg\n\s+id = "9cc10173-e9ea-4176-9dbc-a4cee4c4ff30"/);
  assert.match(tf, /value = "\$\$\{db\.DATABASE_URL\}"/);
  assert.match(tf, /value = var\.web_stripe_secret_key\n\s+scope = "RUN_TIME"\n\s+type\s+= "SECRET"/);
  assert.match(tf, /value = var\.web_payment_api_key/);
  assert.match(tf, /value = var\.web_admin/);
  assert.match(tf, /cluster_name = digitalocean_database_cluster\.shop_pg\.name/);
  assert.match(tf, /kind\s+= "PRE_DEPLOY"/);
  assert.match(tf, /static_site \{\n\s+name\s+= "docs"/);
  assert.match(tf, /worker \{\n\s+name\s+= "queue"/);
  assert.match(tf, /registry_type = "DOCKER_HUB"/);
  assert.match(tf, /prefix = "\/docs"/);
  assert.match(tf, /node_count\s+= 2/);
  assert.match(tf, /job schedule \(0 3 \* \* \*\)/);
  let tfBin = true;
  try { await promisify(execFile)('terraform', ['version']); } catch { tfBin = false; }
  if (tfBin && !process.env.SKIP_TF_VALIDATE) {
    await promisify(execFile)('terraform', ['init', '-backend=false', '-input=false'], { cwd: tfDir });
    const v = await promisify(execFile)('terraform', ['validate', '-json'], { cwd: tfDir }).catch((e) => e);
    assert.equal(JSON.parse(v.stdout).valid, true, v.stdout);
    console.log('terraform validate: ok');
  } else console.log('terraform validate: skipped (terraform not installed)');

  // --show-values: GENERAL values in the files and tfvars; SECRET (encrypted) values still hidden
  await run('export', APP_ID, '--out', out + 'withvalues', '--show-values');
  const wj = readFileSync(out + 'withvalues/inventory.json', 'utf8');
  assert.ok(wj.includes('FAKE0secret0value0for0tests'), '--show-values should include values');
  assert.ok(wj.includes('hunter2'));
  assert.ok(!wj.includes('EV[1:'), 'encrypted SECRET values are never shown');
  assert.ok(!wj.includes('FAKE0dbpass0for0tests0only'), 'database credentials are never read into the files');
  const tfvars = readFileSync(out + 'withvalues/terraform/terraform.tfvars', 'utf8');
  assert.match(tfvars, /web_payment_api_key = "FAKE0secret0value0for0tests"/);
  assert.match(tfvars, /web_stripe_secret_key = ""/);
  console.log('all checks passed');
} finally {
  srv.close();
}
