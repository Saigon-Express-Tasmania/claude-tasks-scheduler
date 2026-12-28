export const TASK_STATUSES = ['draft', 'scheduled', 'queued', 'running', 'retry_wait', 'blocked', 'completed', 'failed', 'cancelled',
  'interrupted', 'skipped'] as const
export type FailureClass = 'transient' | 'rate_limited' | 'authentication_required' | 'permission_required' | 'validation_failed' | 'permanent' | 'interrupted'
export type TaskStatus = (typeof TASK_STATUSES)[number]
export type QueueStatus = 'draft' | 'active' | 'paused' | 'stopped' | 'completed' | 'archived'
export type WorkerStatus = 'active' | 'paused' | 'disabled' | 'revoked'
export type PermissionProfile = 'restricted' | 'automatic' | 'trusted'
export type GitCheckpoint = 'off' | 'record' | 'branch'
export type FailurePolicy = 'stop' | 'retry' | 'skip' | 'continue' | 'pause'

export interface Worker {
  id: string; name: string; status: WorkerStatus; status_reason: string | null; max_concurrency: number
  usage_limited_until: string | null; hostname: string | null; os: string | null; worker_version: string | null
  claude_version: string | null; last_heartbeat_at: string | null; cpu_percent: number | null; ram_percent: number | null
  ram_total_mb: number | null; disk_free_gb: number | null; disk_total_gb: number | null; allowed_paths: string[]; created_at: string
}

export interface Project {
  id: string; worker_id: string; name: string; description: string; status: 'active' | 'archived'; local_path: string
  git_url: string | null; default_model: string | null; default_effort: string | null; default_permission_profile: PermissionProfile
  instructions: string; default_timeout_minutes: number; default_max_attempts: number; retry_backoff_seconds: number
  test_command: string | null; run_tests: boolean; git_checkpoint: GitCheckpoint; git_commit: boolean
  auto_resume_interrupted: boolean; max_concurrency: number
}

export interface QueueOverview {
  id: string; project_id: string; name: string; description: string; status: QueueStatus; pause_reason: string | null
  resume_at: string | null; scheduled_at: string | null; failure_policy: FailurePolicy; max_concurrency: number
  window_start: string | null; window_end: string | null; started_at: string | null; completed_at: string | null
  updated_at: string; project_name: string; worker_id: string; worker_name: string
  total: number; drafts: number; pending: number; running: number; completed: number; failed: number; closed: number
}

export interface TaskSummary {
  id: string; title: string; status: TaskStatus; project_id: string; queue_id: string | null; position: number; priority: number
  category: string; tags: string[]; scheduled_at: string | null; next_attempt_at: string | null; started_at: string | null
  finished_at: string | null; progress: string | null; failure_class: FailureClass | null; failure_reason: string | null
  cancel_requested_at: string | null; run_now: boolean; created_at: string; attempt_count: number; model: string | null; effort: string | null
}

export interface TaskSettings {
  model: string | null; effort: string | null; permission_profile: PermissionProfile | null; timeout_minutes: number | null
  max_turns: number | null; max_attempts: number | null; retry_backoff_seconds: number | null; run_tests: boolean | null
  git_checkpoint: GitCheckpoint | null; session_mode: 'fresh' | 'continue_previous' | 'resume'; resume_session_id: string | null
}

export interface Task extends TaskSummary, TaskSettings {
  prompt: string; current_attempt_id: string | null; claude_session_id: string | null
  result_summary: string | null; keep_logs: boolean; updated_at: string
}

/** Asked by Claude when it cannot go on without you. */
export interface Question {
  id: string; task_id: string; attempt_number: number; position: number; header: string; question: string
  options: { label: string; description: string }[]; multi_select: boolean; status: 'open' | 'answered' | 'closed'
  choices: string[]; answer: string; created_at: string; answered_at: string | null
  task_title: string; task_status: TaskStatus; project_name: string; queue_id: string | null; queue_name: string | null
  /** How many Claude asked at once. */
  total: number
  /** When a machine picked the task up again, and with it the answers. */
  continued_at: string | null
}

export interface GitInfo {
  before?: { branch: string | null; commit: string | null; dirty_files: number }
  after?: { branch: string | null; commit: string | null; dirty_files: number } | null
  task_branch?: string; task_commit?: string; checkpoint_commit?: string; commit_skipped?: string; error?: string
  changed_count?: number; changed_files?: string[]; diff_stat?: string
}

export interface Attempt {
  id: string; task_id: string; worker_id: string; attempt_number: number; status: string; model: string | null; effort: string | null
  permission_profile: string | null; claude_session_id: string | null; exit_code: number | null; duration_ms: number | null
  num_turns: number | null; cost_usd: number | null; failure_class: FailureClass | null; failure_reason: string | null
  git_info: GitInfo | null; test_result: { command: string; passed: boolean; exit_code: number | null; duration_ms: number; output_tail: string } | null
  lease_expires_at: string; started_at: string; finished_at: string | null
}

export interface LogChunk { id: string; seq: number; kind: 'output' | 'important'; content: string; created_at: string }

export interface WorkerCommand {
  id: string; command: string; status: 'pending' | 'delivered' | 'acknowledged' | 'failed'; task_id: string | null
  result_message: string | null; created_at: string; delivered_at: string | null; acknowledged_at: string | null
}

export interface Template {
  id: string; name: string; description: string; prompt: string; category: string; tags: string[]; model: string | null
  effort: string | null; permission_profile: PermissionProfile | null; recurrence_enabled: boolean
  recurrence_kind: 'interval' | 'daily' | 'weekly' | null; recurrence_interval_hours: number | null; recurrence_time: string | null
  recurrence_weekdays: number[] | null; project_id: string | null; queue_id: string | null; next_run_at: string | null
}

export interface AuditLog {
  id: string; action: string; entity_type: string; entity_id: string | null; actor_type?: string
  details: Record<string, unknown>; created_at: string
}

export interface PollingSettings { overview?: number; lists?: number; task?: number; logs?: number }

export interface Settings {
  owner_id: string; timezone: string; theme: 'dark' | 'light' | 'system'; global_instructions: string; quiet_hours_enabled: boolean
  quiet_hours_start: string; quiet_hours_end: string; log_retention_days: number; max_cloud_log_kb: number
  usage_limit_retry_minutes: number[]; polling: PollingSettings
}

export interface WaitReason {
  code: string; until?: string | null; title?: string; status?: string; reason?: string | null; task_id?: string
  start?: string; end?: string; since?: string | null
}

export interface Overview {
  server_time: string
  counts: Partial<Record<TaskStatus, number>>
  completed_24h: number
  workers: (Pick<Worker, 'id' | 'name' | 'status' | 'status_reason' | 'last_heartbeat_at' | 'usage_limited_until' | 'max_concurrency'
    | 'cpu_percent' | 'ram_percent' | 'disk_free_gb'> & { running: number })[]
  running: { id: string; title: string; started_at: string; progress: string | null; cancel_requested_at: string | null; project_name: string
    queue_name: string | null; worker_name: string; lease_expires_at: string | null; model: string | null }[]
  attention: { id: string; title: string; status: TaskStatus; failure_class: FailureClass | null; failure_reason: string | null
    finished_at: string | null; project_name: string }[]
  upcoming: { id: string; title: string; kind: 'task' | 'queue' | 'recurring'; due_at: string; project_name: string }[]
  queues: (Pick<QueueOverview, 'id' | 'name' | 'status' | 'pause_reason' | 'resume_at' | 'scheduled_at' | 'project_name' | 'total' | 'drafts'
    | 'pending' | 'running' | 'completed' | 'failed' | 'closed'>)[]
  activity: AuditLog[]
}
