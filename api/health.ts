import type { VercelRequest, VercelResponse } from '@vercel/node'

/**
 * GET /api/health → { ok, version, checks: { supabase, "cloudflare-r2" } }, each "ok" | "degraded" | "fail".
 *
 * Read by App Control Tower (budhap-dev/AppControlTower) every few minutes. It answers only
 * whether each service works, never why not: no error text, keys or bucket names leave here.
 * If HEALTH_TOKEN is set, callers must send it as the x-health-token header.
 */
type Verdict = 'ok' | 'degraded' | 'fail'

const SLOW_MS = 3000
const TIMEOUT_MS = 6000

async function timed(check: () => Promise<void>): Promise<Verdict> {
  const started = Date.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      check(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), TIMEOUT_MS)
      }),
    ])
    return Date.now() - started > SLOW_MS ? 'degraded' : 'ok'
  } catch {
    return 'fail'
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Auth answers its health route, and a query reaches the database. The query asks for no rows (limit=0) but runs in
 * Postgres, which is what keeps a free Supabase project from pausing after a week without activity: the REST root and
 * the auth health route are answered without touching the database. Postgres answering "permission denied" (42501)
 * proves it is up just as well, so the public key needs no read access to the table.
 */
async function supabase(url: string, key: string): Promise<void> {
  const headers = { apikey: key }
  const [auth, db] = await Promise.all([
    fetch(`${url}/auth/v1/health`, { headers }),
    fetch(`${url}/rest/v1/site_settings?select=*&limit=0`, { headers }),
  ])
  // Postgres replies with rows (2xx) or an error carrying a Postgres code; a gateway error (bad key, paused project) has none.
  const body = (await db.json().catch(() => null)) as { code?: unknown } | null
  if (!auth.ok || db.status >= 500 || !(db.ok || typeof body?.code === 'string')) throw new Error('supabase')
}

/**
 * Asks the bucket for an object that never exists. "Not found" proves the credentials and the
 * bucket are both good, using no more than the Object Read permission the uploads already need.
 */
async function r2(env: NodeJS.ProcessEnv): Promise<void> {
  const { S3Client, HeadObjectCommand } = await import('@aws-sdk/client-s3')
  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${env.R2_ACCOUNT_ID!.trim()}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: env.R2_ACCESS_KEY_ID!.trim(), secretAccessKey: env.R2_SECRET_ACCESS_KEY!.trim() },
  })
  try {
    await client.send(new HeadObjectCommand({ Bucket: env.R2_BUCKET!.trim(), Key: 'health-check/never-exists' }))
  } catch (err) {
    if ((err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return
    throw err
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse): Promise<void> {
  res.setHeader('Cache-Control', 'no-store')
  const expected = process.env.HEALTH_TOKEN
  if (expected && req.headers['x-health-token'] !== expected) {
    res.status(401).json({ ok: false })
    return
  }

  const env = process.env
  const url = env.VITE_SUPABASE_URL?.trim()
  const key = env.VITE_SUPABASE_ANON_KEY?.trim()
  const r2Configured = Boolean(env.R2_ACCOUNT_ID && env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY && env.R2_BUCKET)

  const [supabaseVerdict, r2Verdict] = await Promise.all([
    url && key ? timed(() => supabase(url, key)) : Promise.resolve<Verdict>('fail'),
    // Photographs are optional here: with the bucket unconfigured there is nothing to report.
    r2Configured ? timed(() => r2(env)) : Promise.resolve(undefined),
  ])
  const checks: Record<string, Verdict> = { supabase: supabaseVerdict }
  if (r2Verdict) checks['cloudflare-r2'] = r2Verdict

  res.status(200).json({
    ok: Object.values(checks).every((v) => v !== 'fail'),
    version: env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ?? null,
    checks,
  })
}
