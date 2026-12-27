// Test-only stand-in for a Supabase project: real PostgreSQL plus the small
// part of the Auth and REST APIs that the dashboard and the worker use.
// It listens on 127.0.0.1 only and must never be exposed to a network.
//
//   node server.mjs [--port 54321]
//
// Prints one JSON line when ready: {"url": "...", "key": "..."}
import EmbeddedPostgres from 'embedded-postgres'
import pg from 'pg'
import http from 'node:http'
import net from 'node:net'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : fallback
}
const KEY = 'sb_publishable_local_test_key'
const JWT_SECRET = crypto.randomBytes(32)
const TOKEN_SECONDS = Number(arg('token-seconds', '3600'))

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address()
    s.close(() => resolve(port))
  })
})

// --- PostgreSQL ------------------------------------------------------------

fs.mkdirSync(path.join(here, '.data'), { recursive: true })
const dataDir = fs.mkdtempSync(path.join(here, '.data', 'pg-'))
const pgPort = await freePort()
const cluster = new EmbeddedPostgres({
  databaseDir: dataDir, port: pgPort, user: 'supabase_admin', password: 'local', persistent: false,
  initdbFlags: ['--encoding=UTF8', '--locale=C'],
  postgresFlags: ['-c', 'fsync=off', '-c', 'synchronous_commit=off', '-c', 'full_page_writes=off',
    '-c', 'listen_addresses=127.0.0.1', '-c', 'max_connections=60'],
  onLog: () => {}, onError: () => {},
})
await cluster.initialise()
await cluster.start()
const connection = { host: '127.0.0.1', port: pgPort, user: 'supabase_admin', password: 'local', database: 'postgres' }
// Return timestamps, dates and numbers the way PostgREST does (JSON), never as JS objects.
const pool = new pg.Pool({ ...connection, max: 40 })
pool.on('error', () => {})

await pool.query(fs.readFileSync(path.join(here, 'bootstrap.sql'), 'utf8'))
const migrations = path.join(here, '..', '..', 'supabase', 'migrations')
for (const file of fs.readdirSync(migrations).filter((f) => f.endsWith('.sql')).sort()) {
  const client = await pool.connect()
  try {
    await client.query('begin; set local role postgres')
    await client.query(fs.readFileSync(path.join(migrations, file), 'utf8'))
    await client.query('commit')
  } catch (error) {
    console.error(`Migration ${file} failed: ${error.message} (position ${error.position ?? '?'}; ${error.where ?? ''})`)
    process.exit(1)
  } finally {
    client.release(true)
  }
}

const columnTypes = new Map()
for (const row of (await pool.query(`
  select c.relname, a.attname, format_type(a.atttypid, null) as type
  from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('r', 'v') and a.attnum > 0 and not a.attisdropped`)).rows) {
  if (!columnTypes.has(row.relname)) columnTypes.set(row.relname, new Map())
  columnTypes.get(row.relname).set(row.attname, row.type)
}
const functions = new Map((await pool.query(`
  select p.proname as name, p.proargnames as names, p.prorettype = 'void'::regtype as is_void,
    array(select format_type(t, null) from unnest(p.proargtypes) with ordinality as x (t, n) order by n) as types
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'`)).rows.map((f) => [f.name, f]))

// --- Auth ------------------------------------------------------------------

const b64 = (value) => Buffer.from(value).toString('base64url')
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex')
const refreshTokens = new Map()

const sign = (user) => {
  const now = Math.floor(Date.now() / 1000)
  const body = `${b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64(JSON.stringify({
    sub: user.id, email: user.email, role: 'authenticated', aud: 'authenticated', iat: now, exp: now + TOKEN_SECONDS,
    session_id: crypto.randomUUID(),
  }))}`
  return `${body}.${crypto.createHmac('sha256', JWT_SECRET).update(body).digest('base64url')}`
}
const verify = (token) => {
  const [head, body, signature] = token.split('.')
  const expected = crypto.createHmac('sha256', JWT_SECRET).update(`${head}.${body}`).digest('base64url')
  if (!signature || signature.length !== expected.length
    || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) throw httpError(401, 'PGRST301', 'JWT invalid')
  const claims = JSON.parse(Buffer.from(body, 'base64url'))
  if (claims.exp < Date.now() / 1000) throw httpError(401, 'PGRST303', 'JWT expired')
  return claims
}
const publicUser = (user) => ({
  id: user.id, aud: 'authenticated', role: 'authenticated', email: user.email,
  app_metadata: { provider: 'email' }, user_metadata: {}, identities: [], created_at: user.created_at,
})
const session = (user) => {
  const refresh = crypto.randomBytes(16).toString('hex')
  refreshTokens.set(refresh, user.id)
  return {
    access_token: sign(user), token_type: 'bearer', expires_in: TOKEN_SECONDS,
    expires_at: Math.floor(Date.now() / 1000) + TOKEN_SECONDS, refresh_token: refresh, user: publicUser(user),
  }
}
const httpError = (status, code, message, extra = {}) => Object.assign(new Error(message), { status, code, ...extra })
const bearer = (req) => (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')

async function handleAuth(req, url, body) {
  const route = url.pathname.slice('/auth/v1'.length)
  if (route === '/token') {
    let user
    if (url.searchParams.get('grant_type') === 'password') {
      user = (await pool.query('select * from auth.users where email = lower($1) and encrypted_password = $2',
        [body.email, hash(body.password ?? '')])).rows[0]
      if (!user) throw httpError(400, 'invalid_credentials', 'Invalid login credentials')
    } else {
      const id = refreshTokens.get(body.refresh_token)
      user = id && (await pool.query('select * from auth.users where id = $1', [id])).rows[0]
      if (!user) throw httpError(400, 'refresh_token_not_found', 'Invalid Refresh Token')
    }
    return [200, session(user)]
  }
  if (route === '/signup') throw httpError(422, 'signup_disabled', 'Signups not allowed for this instance')
  if (route === '/recover') return [200, {}]
  if (route === '/logout') return [204, null]
  if (route === '/user') {
    const claims = verify(bearer(req))
    if (req.method === 'PUT' && body.password) {
      await pool.query('update auth.users set encrypted_password = $2 where id = $1', [claims.sub, hash(body.password)])
    }
    const user = (await pool.query('select * from auth.users where id = $1', [claims.sub])).rows[0]
    if (!user) throw httpError(403, 'user_not_found', 'User not found')
    return [200, publicUser(user)]
  }
  throw httpError(404, 'not_found', `No such auth route: ${route}`)
}

// --- REST (PostgREST subset) -------------------------------------------------

const ident = (name) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw httpError(400, 'PGRST100', `Unsupported identifier: ${name}`)
  return `"${name}"`
}
const splitList = (text) => {
  const out = []
  let current = ''; let depth = 0; let quoted = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quoted) { if (ch === '\\') { current += text[i += 1] } else if (ch === '"') quoted = false; else current += ch; continue }
    if (ch === '"') { quoted = true; continue }
    if (ch === '(' || ch === '{') depth += 1
    if (ch === ')' || ch === '}') depth -= 1
    if (ch === ',' && depth === 0) { out.push(current); current = '' } else current += ch
  }
  if (current !== '' || out.length) out.push(current)
  return out
}
const OPS = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' }

function condition(table, column, expression, params) {
  const type = columnTypes.get(table)?.get(column)
  if (!type) throw httpError(400, '42703', `column ${table}.${column} does not exist`)
  const [, not, op, value] = expression.match(/^(not\.)?([a-z]+)\.([\s\S]*)$/) ?? []
  const bind = (v, cast = type) => { params.push(v); return `$${params.length}::text::${cast}` }
  let sql
  if (OPS[op]) sql = `${ident(column)} ${OPS[op]} ${bind(value)}`
  else if (op === 'is') sql = `${ident(column)} is ${{ null: 'null', true: 'true', false: 'false' }[value]}`
  else if (op === 'in') { params.push(splitList(value.slice(1, -1))); sql = `${ident(column)} = any ($${params.length}::text[]::${type}[])` }
  else if (op === 'ilike' || op === 'like') sql = `${ident(column)} ${op} ${bind(value.replaceAll('*', '%'), 'text')}`
  else if (op === 'cs') sql = `${ident(column)} @> ${bind(value)}`
  else throw httpError(400, 'PGRST100', `Unsupported operator: ${expression}`)
  return not ? `not (${sql})` : sql
}

function where(table, url, params) {
  const parts = []
  for (const [key, value] of url.searchParams) {
    if (['select', 'order', 'limit', 'offset', 'columns', 'on_conflict'].includes(key)) continue
    if (key === 'or') {
      parts.push(`(${splitList(value.slice(1, -1)).map((item) => {
        const dot = item.indexOf('.')
        return condition(table, item.slice(0, dot), item.slice(dot + 1), params)
      }).join(' or ')})`)
    } else parts.push(condition(table, key, value, params))
  }
  return parts.length ? ` where ${parts.join(' and ')}` : ''
}

async function handleRest(client, req, url, body) {
  const name = url.pathname.slice('/rest/v1/'.length)
  if (name.startsWith('rpc/')) {
    const fn = functions.get(name.slice(4))
    if (!fn) throw httpError(404, 'PGRST202', `Could not find the function public.${name.slice(4)}`)
    const params = []; const args = []
    for (const [key, value] of Object.entries(body ?? {})) {
      const index = (fn.names ?? []).indexOf(key)
      if (index < 0) throw httpError(404, 'PGRST202', `Could not find the function public.${fn.name} with parameter ${key}`)
      const type = fn.types[index]
      params.push(/^jsonb?$/.test(type) ? JSON.stringify(value) : value)
      args.push(`${ident(key)} := $${params.length}::${type}`)
    }
    const result = await client.query(`select to_json(public.${ident(fn.name)}(${args.join(', ')})) as value`, params)
    return fn.is_void ? [204, null] : [200, result.rows[0].value]
  }

  if (!columnTypes.has(name)) throw httpError(404, 'PGRST205', `Could not find the table public.${name}`)
  const table = `public.${ident(name)}`
  const select = (url.searchParams.get('select') ?? '*').split(',')
    .map((c) => (c.trim() === '*' ? '*' : ident(c.trim()))).join(', ')
  const prefer = String(req.headers.prefer ?? '')
  const single = String(req.headers.accept ?? '').includes('vnd.pgrst.object')
  const params = []
  let sql; let status = 200; let total = null; let changes = ''

  if (req.method === 'GET' || req.method === 'HEAD') {
    const filter = where(name, url, params)
    if (prefer.includes('count=exact')) {
      total = Number((await client.query(`select count(*) as n from ${table}${filter}`, params)).rows[0].n)
    }
    const order = url.searchParams.get('order')
    sql = `select ${select} from ${table}${filter}`
    if (order) {
      sql += ` order by ${order.split(',').map((o) => {
        const [column, ...flags] = o.split('.')
        return `${ident(column)} ${flags.includes('desc') ? 'desc' : 'asc'}${flags.includes('nullsfirst') ? ' nulls first' : flags.includes('nullslast') ? ' nulls last' : ''}`
      }).join(', ')}`
    }
    sql += ` limit ${Math.min(Number(url.searchParams.get('limit') ?? 1000), 1000)} offset ${Number(url.searchParams.get('offset') ?? 0)}`
  } else {
    const wantRows = prefer.includes('return=representation')
    const returning = wantRows ? ` returning ${select}` : ''
    if (req.method === 'POST') {
      const rows = Array.isArray(body) ? body : [body]
      const columns = [...new Set(rows.flatMap(Object.keys))].map(ident).join(', ')
      params.push(JSON.stringify(rows))
      sql = `insert into ${table} (${columns}) select ${columns} from json_populate_recordset(null::${table}, $1::json)${returning}`
      status = 201
    } else if (req.method === 'PATCH') {
      params.push(JSON.stringify(body))
      const columns = Object.keys(body).map(ident)
      sql = `update ${table} set ${columns.map((c) => `${c} = (select ${c} from json_populate_record(null::${table}, $1::json))`).join(', ')}${where(name, url, params)}${returning}`
      status = wantRows ? 200 : 204
    } else if (req.method === 'DELETE') {
      sql = `delete from ${table}${where(name, url, params)}${returning}`
      status = wantRows ? 200 : 204
    } else throw httpError(405, 'PGRST105', 'Method not allowed')
    if (!wantRows) { await client.query(sql, params); return [status, null] }
    changes = `with changed as (${sql}) `
    sql = 'select * from changed'
  }
  const rows = (await client.query(`${changes}select coalesce(json_agg(r), '[]'::json) as value from (${sql}) r`, params)).rows[0].value
  const headers = { 'content-range': `${rows.length ? `0-${rows.length - 1}` : '*'}/${total ?? '*'}` }
  if (single) {
    if (rows.length !== 1) {
      throw httpError(406, 'PGRST116', 'Cannot coerce the result to a single JSON object', { details: `The result contains ${rows.length} rows` })
    }
    return [status, rows[0], headers]
  }
  return [status, rows, headers]
}

const STATUS = { 42501: 403, 23505: 409, 23503: 409, P0002: 400, P0001: 400, '40001': 500 }

async function withUser(req, run) {
  const token = bearer(req)
  const claims = token && token !== KEY ? verify(token) : null
  const role = claims ? 'authenticated' : 'anon'
  const client = await pool.connect()
  try {
    await client.query('begin')
    await client.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims ?? { role })])
    await client.query(`set local role ${role}`)
    const result = await run(client)
    await client.query('commit')
    return result
  } catch (error) {
    await client.query('rollback').catch(() => {})
    if (error.status) throw error
    // PostgREST: SQLSTATE PTxyz becomes HTTP status xyz.
    const custom = /^PT(\d{3})$/.exec(error.code ?? '')
    const status = custom ? Number(custom[1]) : error.code === '42501' && role === 'anon' ? 401 : STATUS[error.code] ?? 400
    throw httpError(status, error.code, error.message, { details: error.detail ?? null, hint: error.hint ?? null })
  } finally {
    client.release()
  }
}

// --- HTTP server ---------------------------------------------------------------

const fault = { mode: null, match: '', count: 0 }
const stats = { requests: 0 }

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const send = (status, value, headers = {}) => {
    res.writeHead(status, {
      'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': '*, authorization',
      'access-control-allow-methods': '*', 'access-control-expose-headers': 'content-range', ...headers,
    })
    res.end(value === null || value === undefined ? undefined : JSON.stringify(value))
  }
  if (req.method === 'OPTIONS') return send(204, null)
  try {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const text = Buffer.concat(chunks).toString('utf8')
    const body = text ? JSON.parse(text) : {}

    if (url.pathname === '/__test/sql') {
      const result = await pool.query(body.sql, body.params ?? [])
      return send(200, (Array.isArray(result) ? result.at(-1) : result).rows)
    }
    if (url.pathname === '/__test/user') {
      const row = (await pool.query('insert into auth.users (email, encrypted_password) values (lower($1), $2) returning id',
        [body.email, hash(body.password)])).rows[0]
      return send(200, row)
    }
    if (url.pathname === '/__test/fault') { Object.assign(fault, { mode: null, match: '', count: 1e9 }, body); return send(200, fault) }
    if (url.pathname === '/__test/stats') return send(200, stats)

    stats.requests += 1
    // Faults hit the system under test, not the test's own assertions.
    const faulty = fault.mode && fault.count > 0 && url.pathname.includes(fault.match) && !req.headers['x-test-client']
    if (faulty) {
      fault.count -= 1
      if (fault.mode === 'down') return req.socket.destroy()
      if (fault.mode === 'error') return send(503, { message: 'Service unavailable' })
    }
    if (req.headers.apikey !== KEY) throw httpError(401, 'no_api_key', 'Invalid API key')
    const [status, value, headers] = url.pathname.startsWith('/auth/v1/')
      ? await handleAuth(req, url, body)
      : url.pathname.startsWith('/rest/v1/')
        ? await withUser(req, (client) => handleRest(client, req, url, body))
        : [404, { message: 'Not found' }]
    // The request was processed, but the client never learns about it.
    if (faulty && fault.mode === 'lose_response') return req.socket.destroy()
    return send(status, value, headers)
  } catch (error) {
    return send(error.status ?? 500, {
      code: error.code ?? 'internal', message: error.message, details: error.details ?? null, hint: error.hint ?? null,
      error_code: error.code, msg: error.message,
    })
  }
})

let stopping = false
async function stop() {
  if (stopping) return
  stopping = true
  server.close()
  server.closeAllConnections()
  await pool.end().catch(() => {})
  await cluster.stop().catch(() => {})
  fs.rmSync(dataDir, { recursive: true, force: true })
  process.exit(0)
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
// Do not outlive the test runner that started this process.
if (arg('exit-with-stdin', '') === 'yes') process.stdin.resume().on('end', stop).on('close', stop)

server.listen(Number(arg('port', '0')), '127.0.0.1', () => {
  console.log(JSON.stringify({ url: `http://127.0.0.1:${server.address().port}`, key: KEY }))
})
