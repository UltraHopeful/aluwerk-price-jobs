// ALUWERK price jobs, hosted on Render.
//
// One job today: fetch NALCO's newest IE07 price circular PDF and hand it to the CRM's
// /ingest/nalco endpoint, which parses it and writes the rate.
//
// NALCO's site serves an incomplete TLS chain, so certificate checks are turned off for
// nalcoindia.com only. Every other host is refused before a socket is opened, and the
// agent is never used for anything but that host.
//
// Called by the ALUWERK CRM Worker cron (10:33 and 14:03 IST) with the shared run token.
import http from 'node:http'
import https from 'node:https'
import crypto from 'node:crypto'

const CRM = process.env.CRM_API_URL
const TOKEN = process.env.CRM_INGEST_TOKEN
const RUN_TOKEN = process.env.RUN_TOKEN || ''
const PORT = Number(process.env.PORT || 10000)
const PAGE = 'https://nalcoindia.com/domestic/current-price/'
const NALCO = 'nalcoindia.com'

const agent = new https.Agent({ rejectUnauthorized: false })
const get = (url) => new Promise((res, rej) => {
  const u = new URL(url)
  if (u.hostname !== NALCO) return rej(new Error('Refusing host ' + u.hostname))
  https.get(url, { agent, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; AluwerkCRM/1.0)' } }, (r) => {
    if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) return res(get(new URL(r.headers.location, url).href))
    if (r.statusCode !== 200) return rej(new Error(`HTTP ${r.statusCode} for ${url}`))
    const chunks = []
    r.on('data', (c) => chunks.push(c))
    r.on('end', () => res(Buffer.concat(chunks)))
  }).on('error', rej)
})

// Price circulars look like Ingot-24-12-2026.pdf. Spec sheets (INGOT-Specification, Sow-Ingot,
// T-Ingot) are not prices and do not match.
const latestCircular = async () => {
  const html = (await get(PAGE)).toString('latin1')
  const links = [...new Set([...html.matchAll(/https?:\/\/nalcoindia\.com\/wp-content\/uploads\/[^"'\s>]+\.pdf/gi)].map((m) => m[0]))]
  const cand = links.filter((u) => /\/Ingot-\d{1,2}-\d{1,2}-\d{2,4}[^/]*\.pdf$/i.test(u))
  const key = (u) => { const m = u.match(/Ingot-(\d{1,2})-(\d{1,2})-(\d{2,4})/i); const y = +m[3] < 100 ? 2000 + +m[3] : +m[3]; return y * 10000 + +m[2] * 100 + +m[1] }
  cand.sort((a, b) => key(b) - key(a))
  if (!cand.length) throw new Error('Ingot price PDF link not found on NALCO page')
  return cand[0]
}

const run = async ({ dry }) => {
  const url = await latestCircular()
  if (dry) return { ok: true, dry: true, url }
  if (!CRM || !TOKEN) throw new Error('Missing CRM_API_URL or CRM_INGEST_TOKEN')
  const pdf = await get(url)
  if (pdf.subarray(0, 5).toString() !== '%PDF-') throw new Error('Downloaded file is not a PDF')
  const r = await fetch(CRM.replace(/\/$/, '') + '/ingest/nalco', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
    body: JSON.stringify({ url, data: pdf.toString('base64') })
  })
  const text = await r.text()
  return { ok: r.ok, status: r.status, url, bytes: pdf.length, crm: text.slice(0, 1000) }
}

const authed = (req) => {
  if (!RUN_TOKEN) return false
  const a = Buffer.from(String(req.headers['x-run-token'] || ''))
  const b = Buffer.from(RUN_TOKEN)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

http.createServer(async (req, res) => {
  const u = new URL(req.url || '/', 'http://localhost')
  const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
  if (u.pathname === '/health') return send(200, { ok: true })
  if (u.pathname !== '/nalco-rate') return send(404, { error: 'Not found' })
  if (!authed(req)) return send(401, { error: 'Not allowed' })
  try {
    return send(200, await run({ dry: u.searchParams.get('dry') === '1' }))
  } catch (e) {
    return send(502, { ok: false, error: String(e?.message || e) })
  }
}).listen(PORT, () => console.log('price-jobs listening on ' + PORT))
