const base = process.env.WORKER_URL;
const token = process.env.SYNC_TOKEN;
if (!base || !token) {
  console.error('Set WORKER_URL and SYNC_TOKEN first.');
  process.exit(1);
}
const res = await fetch(`${base.replace(/\/$/, '')}/api/admin/backfill`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}` }
});
const body = await res.text();
console.log(body);
if (!res.ok) process.exit(1);
