import { QueryCache, QueryClient, keepPreviousData, onlineManager, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useSyncExternalStore } from 'react'
import { toast } from 'sonner'
import { pollingInterval } from './polling'
import { supabase } from './supabase'
import { URGENT, urgentFirst } from './task-groups'
import { TASK_STATUSES } from './types'
import type { Attempt, AuditLog, Overview, PollingSettings, Project, Question, QueueOverview, Settings, Task, TaskStatus, TaskSummary, Template,
  WaitReason, Worker, WorkerCommand } from './types'

// --- Synchronisation state shown in the header -------------------------------

export interface SyncState { lastSync: number | null; failing: boolean }
let sync: SyncState = { lastSync: null, failing: false }
const listeners = new Set<() => void>()
const setSync = (next: SyncState) => { sync = next; listeners.forEach((notify) => notify()) }
const subscribe = (notify: () => void) => { listeners.add(notify); return () => { listeners.delete(notify) } }
export const useSyncState = () => useSyncExternalStore(subscribe, () => sync)

onlineManager.setOnline(navigator.onLine) // it assumes a connection until the first change

export const queryClient = new QueryClient({
  queryCache: new QueryCache({
    onSuccess: () => setSync({ lastSync: Date.now(), failing: false }),
    onError: () => setSync({ ...sync, failing: true }),
  }),
  defaultOptions: {
    queries: {
      staleTime: 2_000,
      gcTime: 10 * 60_000,
      retry: 1,
      // React Query pauses interval polling while the tab is hidden, and this
      // refreshes everything on screen the moment it becomes visible again.
      refetchIntervalInBackground: false,
      refetchOnWindowFocus: 'always',
      refetchOnReconnect: 'always',
    },
    // Never hold a command back and send it later: the owner decides anew.
    mutations: { retry: 0, networkMode: 'always' },
  },
})

export function resetSession() {
  queryClient.clear()
  setSync({ lastSync: null, failing: false })
}

// --- Requests ------------------------------------------------------------------

export class RequestError extends Error {
  constructor(message: string, readonly code: string | undefined) { super(message) }
}

type Result = { data: unknown; error: { message: string; code?: string } | null; count?: number | null }

async function unwrap<T>(request: PromiseLike<Result>): Promise<T> {
  const { data, error } = await request
  if (error) throw new RequestError(error.message, error.code)
  return data as T
}

export const rpc = <T>(name: string, args: Record<string, unknown> = {}) => unwrap<T>(supabase.rpc(name, args))

/** Without a Postgres or PostgREST code the request never got an answer. */
export const unanswered = (error: unknown) => !(error instanceof RequestError) || !error.code

function usePolling(kind: keyof PollingSettings) {
  const settings = useSettings().data?.polling
  return (query: { state: { fetchFailureCount: number; errorUpdateCount: number; status: string } }) =>
    pollingInterval(kind, settings, query.state.status === 'error' ? Math.max(1, query.state.errorUpdateCount) : 0)
}

// --- Reads: only the columns each screen needs --------------------------------------

const PROJECT_COLUMNS = 'id,worker_id,name,description,status,local_path,git_url,default_model,default_effort,default_permission_profile,'
  + 'instructions,default_timeout_minutes,default_max_attempts,retry_backoff_seconds,test_command,run_tests,git_checkpoint,git_commit,'
  + 'auto_resume_interrupted,max_concurrency'
const WORKER_COLUMNS = 'id,name,status,status_reason,max_concurrency,usage_limited_until,hostname,os,worker_version,claude_version,'
  + 'last_heartbeat_at,cpu_percent,ram_percent,ram_total_mb,disk_free_gb,disk_total_gb,allowed_paths,created_at'
const SUMMARY_COLUMNS = 'id,title,status,project_id,queue_id,position,priority,category,tags,scheduled_at,next_attempt_at,started_at,'
  + 'finished_at,progress,failure_class,failure_reason,cancel_requested_at,run_now,created_at,attempt_count,model,effort'
const SETTINGS_COLUMNS = 'permission_profile,timeout_minutes,max_turns,max_attempts,retry_backoff_seconds,run_tests,'
  + 'git_checkpoint,session_mode,resume_session_id'
const TASK_COLUMNS = `${SUMMARY_COLUMNS},${SETTINGS_COLUMNS},prompt,current_attempt_id,claude_session_id,result_summary,keep_logs,updated_at`
const TEMPLATE_COLUMNS = 'id,name,description,prompt,category,tags,model,effort,permission_profile,recurrence_enabled,recurrence_kind,'
  + 'recurrence_interval_hours,recurrence_time,recurrence_weekdays,project_id,queue_id,next_run_at'
const QUESTION_COLUMNS = 'id,task_id,attempt_number,position,header,question,options,multi_select,status,choices,answer,created_at,answered_at,'
  + 'task_title,task_status,project_name,queue_id,queue_name,total,continued_at'
const ATTEMPT_COLUMNS = 'id,task_id,worker_id,attempt_number,status,model,effort,permission_profile,claude_session_id,exit_code,duration_ms,'
  + 'num_turns,cost_usd,failure_class,failure_reason,git_info,test_result,lease_expires_at,started_at,finished_at'

const RARELY_CHANGES = 5 * 60_000

export const useSettings = () => useQuery({
  queryKey: ['settings'], staleTime: RARELY_CHANGES, refetchOnWindowFocus: true,
  queryFn: () => unwrap<Settings>(supabase.from('user_settings').select('owner_id,timezone,theme,global_instructions,quiet_hours_enabled,'
    + 'quiet_hours_start,quiet_hours_end,log_retention_days,max_cloud_log_kb,usage_limit_retry_minutes,polling').single()),
})

export const useTimezone = () => useSettings().data?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone

export const useProjects = () => useQuery({
  queryKey: ['projects'], staleTime: RARELY_CHANGES, refetchOnWindowFocus: true,
  queryFn: () => unwrap<Project[]>(supabase.from('projects').select(PROJECT_COLUMNS).order('name')),
})

export const useOverview = () => useQuery({
  queryKey: ['overview'], refetchInterval: usePolling('overview'), queryFn: () => rpc<Overview>('dashboard_overview'),
})

export const useWorkers = () => useQuery({
  queryKey: ['workers'], refetchInterval: usePolling('lists'),
  queryFn: () => unwrap<Worker[]>(supabase.from('workers').select(WORKER_COLUMNS).order('name')),
})

export const useQueues = (archived = false) => useQuery({
  queryKey: ['queues', { archived }], refetchInterval: usePolling('lists'), placeholderData: keepPreviousData,
  queryFn: () => {
    const request = supabase.from('queue_overview').select('*').order('updated_at', { ascending: false }).limit(100)
    return unwrap<QueueOverview[]>(archived ? request.eq('status', 'archived') : request.neq('status', 'archived'))
  },
})

/** Only the names, for lists of tasks. Archived queues are included. */
export const useQueueNames = () => useQuery({
  queryKey: ['queue-names'], staleTime: RARELY_CHANGES, refetchOnWindowFocus: true,
  queryFn: () => unwrap<{ id: string; name: string }[]>(supabase.from('queues').select('id,name')),
})

export const useQueue = (id: string) => useQuery({
  queryKey: ['queue', id], refetchInterval: usePolling('task'),
  queryFn: () => unwrap<QueueOverview | null>(supabase.from('queue_overview').select('*').eq('id', id).maybeSingle()),
})

export const useQueueTasks = (id: string) => useQuery({
  queryKey: ['queue-tasks', id], refetchInterval: usePolling('task'),
  queryFn: () => unwrap<TaskSummary[]>(supabase.from('tasks').select(SUMMARY_COLUMNS).eq('queue_id', id).order('position').limit(500)),
})

export interface TaskFilter {
  statuses?: readonly TaskStatus[]; project?: string; search?: string; page: number; order?: 'created_at' | 'finished_at'
  /** Only without statuses: running tasks and those that need attention come before all others. */
  urgentFirst?: boolean
}
type TaskMatch = Pick<TaskFilter, 'statuses' | 'project' | 'search'>
export const PAGE_SIZE = 30

/** PostgREST reserves these characters inside or=(...) filters. */
const searchPattern = (text: string) => `"*${text.replace(/[\\"*%]/g, ' ').trim()}*"`

function selectTasks(columns: string, filter: TaskMatch) {
  let request = supabase.from('tasks').select(columns)
  if (filter.statuses?.length) request = request.in('status', filter.statuses)
  if (filter.project) request = request.eq('project_id', filter.project)
  if (filter.search?.trim()) {
    const pattern = searchPattern(filter.search)
    request = request.or(`title.ilike.${pattern},prompt.ilike.${pattern},category.ilike.${pattern}`)
  }
  return request
}

/** Every match, not just one page. The server may return fewer rows at once than asked for. */
export async function findTaskIds(filter: TaskMatch) {
  const ids: string[] = []
  for (;;) {
    const rows = await unwrap<{ id: string }[]>(selectTasks('id', filter).order('id').range(ids.length, ids.length + 999))
    if (!rows.length) return ids
    ids.push(...rows.map((row) => row.id))
  }
}

const findUrgent = async (filter: TaskMatch) => urgentFirst(await unwrap<TaskSummary[]>(
  selectTasks(SUMMARY_COLUMNS, { ...filter, statuses: URGENT }).order('started_at', { ascending: false, nullsFirst: false }).limit(1000)))

/** Running tasks, then those that need attention, each with the latest first. */
export const useUrgentTasks = () => useQuery({ queryKey: ['urgent'], refetchInterval: usePolling('overview'), queryFn: () => findUrgent({}) })

export const useTasks = (filter: TaskFilter) => useQuery({
  queryKey: ['tasks', filter], refetchInterval: usePolling('lists'), placeholderData: keepPreviousData,
  queryFn: async () => {
    // One extra row tells whether there is a next page, without counting.
    const [from, to] = [filter.page * PAGE_SIZE, (filter.page + 1) * PAGE_SIZE]
    const urgent = filter.urgentFirst ? await findUrgent(filter) : []
    // The other tasks continue where the urgent ones end, on whichever page that is.
    const others = to < urgent.length ? [] : await unwrap<TaskSummary[]>(
      selectTasks(SUMMARY_COLUMNS, filter.urgentFirst ? { ...filter, statuses: TASK_STATUSES.filter((s) => !URGENT.includes(s)) } : filter)
        .order(filter.order ?? 'created_at', { ascending: false, nullsFirst: false }).range(Math.max(0, from - urgent.length), to - urgent.length))
    // A task that ended between the two requests is in both.
    const rows = [...urgent.slice(from, to + 1), ...others.filter((task) => !urgent.some((u) => u.id === task.id))]
    return { rows: rows.slice(0, PAGE_SIZE), more: rows.length > PAGE_SIZE }
  },
})

export const useUpcoming = () => useQuery({
  queryKey: ['upcoming'], refetchInterval: usePolling('lists'),
  queryFn: () => unwrap<TaskSummary[]>(supabase.from('tasks').select(SUMMARY_COLUMNS).in('status', ['scheduled', 'retry_wait'])
    .order('scheduled_at', { ascending: true, nullsFirst: false }).limit(100)),
})

export const useTask = (id: string | undefined) => useQuery({
  queryKey: ['task', id], enabled: Boolean(id), refetchInterval: usePolling('task'),
  queryFn: () => unwrap<Task | null>(supabase.from('tasks').select(TASK_COLUMNS).eq('id', id!).maybeSingle()),
})

export const useAttempts = (taskId: string, revision: string) => useQuery({
  // The revision changes with the task, so finished attempts are not polled.
  queryKey: ['attempts', taskId, revision], placeholderData: keepPreviousData, staleTime: RARELY_CHANGES, refetchOnWindowFocus: true,
  queryFn: () => unwrap<Attempt[]>(supabase.from('task_attempts').select(ATTEMPT_COLUMNS).eq('task_id', taskId)
    .order('attempt_number', { ascending: false }).limit(20)),
})

/** What Claude waits for, the latest first. The navigation, all lists of tasks and the Questions page share this one request. */
export const useOpenQuestions = () => useQuery({
  queryKey: ['questions', 'open'], refetchInterval: usePolling('overview'),
  queryFn: () => unwrap<Question[]>(supabase.from('question_overview').select(QUESTION_COLUMNS).eq('status', 'open')
    .order('created_at', { ascending: false }).order('task_id').order('position').limit(300)),
})

/** The same at the moment of a click. */
export const isAsking = (taskId: string) => queryClient.getQueryData<Question[]>(['questions', 'open'])?.some((q) => q.task_id === taskId) ?? false

export const useAnsweredQuestions = (page: number) => useQuery({
  queryKey: ['questions', 'answered', page], refetchInterval: usePolling('lists'), placeholderData: keepPreviousData,
  queryFn: async () => {
    const rows = await unwrap<Question[]>(supabase.from('question_overview').select(QUESTION_COLUMNS).eq('status', 'answered')
      .order('answered_at', { ascending: false }).order('id').range(page * PAGE_SIZE, (page + 1) * PAGE_SIZE))
    return { rows: rows.slice(0, PAGE_SIZE), more: rows.length > PAGE_SIZE }
  },
})

/** Every question of one task, the latest attempt first. The revision changes with the task, so this is not polled. */
export const useTaskQuestions = (taskId: string, revision: string) => useQuery({
  queryKey: ['questions', taskId, revision], placeholderData: keepPreviousData,
  queryFn: () => unwrap<Question[]>(supabase.from('question_overview').select(QUESTION_COLUMNS).eq('task_id', taskId)
    .order('attempt_number', { ascending: false }).order('position').limit(300)),
})

export const useWaitReasons = (taskId: string, enabled: boolean) => useQuery({
  queryKey: ['wait', taskId], enabled, refetchInterval: usePolling('task'),
  queryFn: () => rpc<WaitReason[]>('get_task_wait_reasons', { p_task_id: taskId }),
})

export const useCancelCommand = (taskId: string, enabled: boolean) => useQuery({
  queryKey: ['command', taskId], enabled, refetchInterval: usePolling('task'),
  queryFn: () => unwrap<WorkerCommand[]>(supabase.from('worker_commands')
    .select('id,command,status,task_id,result_message,created_at,delivered_at,acknowledged_at')
    .eq('task_id', taskId).order('created_at', { ascending: false }).limit(1)).then((rows) => rows[0] ?? null),
})

export const useDependencies = (taskId: string | undefined) => useQuery({
  queryKey: ['dependencies', taskId], enabled: Boolean(taskId),
  queryFn: async () => {
    const links = await unwrap<{ id: string; depends_on_task_id: string }[]>(
      supabase.from('task_dependencies').select('id,depends_on_task_id').eq('task_id', taskId!))
    if (!links.length) return []
    const tasks = await unwrap<Pick<TaskSummary, 'id' | 'title' | 'status'>[]>(
      supabase.from('tasks').select('id,title,status').in('id', links.map((l) => l.depends_on_task_id)))
    // An archived task is not returned, but its link can still be removed.
    return links.map((link) => {
      const task = tasks.find((t) => t.id === link.depends_on_task_id)
      return { linkId: link.id, id: link.depends_on_task_id, title: task?.title ?? 'Archived task', status: task?.status }
    })
  },
})

export const useTemplates = () => useQuery({
  queryKey: ['templates'], staleTime: 60_000, refetchOnWindowFocus: true,
  queryFn: () => unwrap<Template[]>(supabase.from('prompt_templates').select(TEMPLATE_COLUMNS).order('name').limit(300)),
})

export const useWorkerHistory = (workerId: string) => useQuery({
  queryKey: ['worker-history', workerId], refetchInterval: usePolling('lists'),
  queryFn: async () => {
    const [attempts, commands] = await Promise.all([
      unwrap<Pick<Attempt, 'id' | 'task_id' | 'attempt_number' | 'status' | 'started_at' | 'duration_ms' | 'failure_class'>[]>(
        supabase.from('task_attempts').select('id,task_id,attempt_number,status,started_at,duration_ms,failure_class')
          .eq('worker_id', workerId).order('started_at', { ascending: false }).limit(25)),
      unwrap<WorkerCommand[]>(supabase.from('worker_commands')
        .select('id,command,status,task_id,result_message,created_at,delivered_at,acknowledged_at')
        .eq('worker_id', workerId).order('created_at', { ascending: false }).limit(15)),
    ])
    const ids = [...new Set(attempts.map((a) => a.task_id))]
    const titles = ids.length ? await unwrap<{ id: string; title: string }[]>(supabase.from('tasks').select('id,title').in('id', ids)) : []
    return { commands, attempts: attempts.map((a) => ({ ...a, title: titles.find((t) => t.id === a.task_id)?.title ?? 'Task' })) }
  },
})

export const useAuditLog = (page: number) => useQuery({
  queryKey: ['audit', page], placeholderData: keepPreviousData, refetchInterval: usePolling('lists'),
  queryFn: async () => {
    const rows = await unwrap<AuditLog[]>(supabase.from('audit_logs').select('id,action,entity_type,entity_id,actor_type,details,created_at')
      .order('created_at', { ascending: false }).range(page * PAGE_SIZE, (page + 1) * PAGE_SIZE))
    return { rows: rows.slice(0, PAGE_SIZE), more: rows.length > PAGE_SIZE }
  },
})

// --- Changes --------------------------------------------------------------------------

/** Runs a change, reports honestly what happened, then refreshes what is on screen. Changes with the same scope run one after another. */
export function useAction<A = void, R = unknown>(run: (args: A) => Promise<R>, success?: string | ((result: R, args: A) => string), scope?: string) {
  const client = useQueryClient()
  return useMutation<R, Error, A>({
    scope: scope ? { id: scope } : undefined,
    mutationFn: (args) => {
      if (!navigator.onLine) throw new RequestError('You are offline. Nothing was sent.', 'offline')
      return run(args)
    },
    onSuccess: (result, args) => {
      if (success) toast.success(typeof success === 'function' ? success(result, args) : success)
    },
    onError: (error) => {
      toast.error(unanswered(error)
        ? 'No answer from the server, so this may or may not have gone through. Check the current status before you try again.'
        : error.message, { duration: 8000 })
    },
    onSettled: () => client.invalidateQueries(),
  })
}

export const insertRow = <T>(table: string, values: object, columns = 'id') =>
  unwrap<T>(supabase.from(table).insert(values).select(columns).single())
export const updateRow = async (table: string, id: string, values: object, idColumn = 'id') => {
  const rows = await unwrap<object[]>(supabase.from(table).update(values).eq(idColumn, id).select(idColumn))
  if (!rows.length) throw new RequestError('This record no longer exists.', 'missing')
}
export const deleteRow = async (table: string, id: string) => {
  const rows = await unwrap<object[]>(supabase.from(table).delete().eq('id', id).select('id')).catch((error) => {
    // Foreign key: archived tasks are kept, and the page cannot see them.
    if (error instanceof RequestError && error.code === '23503') throw new RequestError('This cannot be deleted, because tasks still use it. They may be archived.', error.code)
    throw error
  })
  if (!rows.length) throw new RequestError('This record cannot be deleted.', 'missing')
}
export { unwrap }
